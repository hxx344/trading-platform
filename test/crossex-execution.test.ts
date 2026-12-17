import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OrderRejected } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { flat } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { crossExModule } from '../src/crossex/module.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, Control, Intent, Order, Plan, Venue } from '../src/crossex/types.ts';
import type { ModuleRequest } from '../src/module-routes.ts';

const plan: Plan = {
  action: 'open', short: 'BINANCE', qty: '45', slice: '15', intervalSec: 15,
  spreadBps: '-50', slippageBps: '5', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
};
const credentials = { key: 'fictional-key', secret: 'fictional-secret' };
const subject = 'fixture-session';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-'));
  const a: Account = {
    uid: '42', at: 0, available: '100000', equity: '100000', positions: flat(), openOrders: [], risks: {},
    leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, openBlocked: null,
  };
  const orders: Order[] = [];
  const flags = {
    now: Date.now(), unknown: false, missing: false, externalLock: false, locked: false, setCalls: 0, setting: 'ok',
    seen: 0, delayed: false, rejectHedge: false, gateFill: '', shortBid: '10.01', stale: false, expired: false,
    onPlace: undefined as (() => Promise<void>) | undefined,
    lookup: undefined as ((order: Order) => Order) | undefined,
  };
  const quote = (venue: Venue): Quote => {
    const bid = venue === 'GATE' ? '9.99' : flags.shortBid, ask = venue === 'GATE' ? '10' : '10.02';
    return {
      venue, at: flags.now - (flags.stale ? 9000 : 0), bid, ask, bids: [[bid, '10000']], asks: [[ask, '10000']],
      mark: '10', markAt: flags.now, capacity: null, capacityAt: flags.now, capacityError: null,
      funding: '0', nextFunding: flags.now + 90000, ruleAt: flags.now, error: null,
      rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    };
  };
  const opts: ServiceOptions = {
    dir, now: () => flags.now,
    assertWriter() { if (flags.expired) throw new Error('lost lease'); },
    holdLocks: async accounts => {
      assert.deepEqual(accounts, [{ venue: 'gate-crossex', accountId: '42' }]);
      if (flags.externalLock || flags.locked) throw new Error('locked');
      flags.locked = true;
      return { release() { flags.locked = false; } };
    },
    market: { async read(short) { return { gate: quote('GATE'), short: quote(short) }; } },
    clientFactory: (_credentials, _fetch, guard) => ({
      async account() {
        flags.seen++;
        return structuredClone({ ...a, positions: flags.delayed ? flat() : a.positions, at: flags.now });
      },
      async history() { return { orders, trades: [] }; },
      async place(intent: Intent) {
        guard!();
        assert.ok(flags.locked);
        if (intent.venue !== 'GATE' && flags.rejectHedge) throw new OrderRejected('交易所拒绝');
        const filled = intent.venue === 'GATE' && flags.gateFill ? flags.gateFill : intent.qty;
        const order: Order = {
          ...intent, id: String(orders.length + 1), at: flags.now, terminal: true, filled, average: intent.price,
          status: filled === intent.qty ? 'FILLED' : 'CANCELLED',
        };
        orders.push(order);
        a.positions[intent.venue] = String(Number(a.positions[intent.venue]) + Number(filled) * (intent.side === 'BUY' ? 1 : -1));
        await flags.onPlace?.();
        if (flags.unknown) throw new Error('connection lost');
        return order.id;
      },
      async lookup(intent) {
        const order = orders.find(o => o.text === intent.text);
        return flags.missing || !order ? null : flags.lookup?.(order) ?? order;
      },
      async setLeverage(venue, leverage) {
        guard!();
        flags.setCalls++;
        if (flags.setting === 'reject') throw new OrderRejected('拒绝调整');
        if (flags.setting === 'lost') throw new Error('lost');
        a.leverage[venue] = leverage;
      },
    }),
  };
  let service = openCrossEx(opts);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  function send(op: Operation, params: object, requestId = String(randomUUID())) {
    return service.command(op, { ...params, confirm: true, requestId }, subject);
  }
  const read = () => service.state('BINANCE');
  const control = async (action: Control) => send('control', { jobId: (await read()).job!.id, action });
  const start = async (partial: Partial<Plan> = {}) => {
    const { previewId } = await service.preview({ ...plan, ...partial }, subject);
    return send('start', { previewId });
  };
  const tick = async (ms = 0) => { flags.now += ms; await service.tick(); };
  await send('setup', { credentials });
  return {
    a, send, read, flags, orders, dir, tick, start, control, get service() { return service; },
    restart() { service.close(); assert.equal(flags.locked, false); service = openCrossEx(opts); },
  };
}

test('CrossEx 真实账本分时开仓、暂停、重启、原号重放与只减平仓，停止后不得平外部仓', async t => {
  const f = await fixture(t);
  const { previewId } = await f.service.preview(plan, subject);
  const start = await f.send('start', { previewId }, 'same');
  assert.deepEqual(await f.send('start', { previewId }, 'same'), start);
  assert.equal(f.service.status('start', 'same', subject).state, 'accepted');
  assert.equal(f.service.status('start', 'same', 'elsewhere').state, 'unavailable');
  await assert.rejects(f.send('start', { previewId: 'other' }, 'same'), /请求编号/);
  assert.ok(f.service.busy().length);
  await Promise.all([f.tick(), f.tick()]);
  await f.tick(14999);
  assert.equal(f.orders.length, 2);
  await f.tick(1);
  assert.equal((await f.read()).job!.done, '30');
  f.restart();
  await f.tick(15000);
  assert.equal((await f.read()).job!.status, 'paused');
  assert.deepEqual(await f.send('start', { previewId }, 'same'), start);
  await f.control('resume');
  await f.tick();
  assert.equal((await f.read()).job!.status, 'completed');
  assert.equal(new Set(f.orders.map(o => o.text)).size, 6);
  f.a.positions.GATE = '46';
  await assert.rejects(f.start({ action: 'close' }), /外部仓位/);
  f.a.positions.GATE = '45';
  f.a.available = '-1';
  f.a.openBlocked = '禁止开仓';
  await f.start({ action: 'close', slice: '12' });
  for (let i = 0; i < 4; i++) await f.tick(15000);
  assert.deepEqual((await f.read()).owned, flat());
  assert.deepEqual(f.orders.slice(6).map(o => o.qty), ['12', '12', '12', '12', '12', '12', '9', '9']);
  assert.ok(f.orders.slice(6).every(o => o.reduceOnly && o.side === (o.venue === 'GATE' ? 'SELL' : 'BUY')));
  assert.deepEqual(f.service.busy(), []);
});

test('CrossEx 首腿 POST 断开且查无时保锁，恢复只记确认成交，不补发，空快照不能抹账', async t => {
  const f = await fixture(t);
  f.flags.unknown = f.flags.missing = true;
  await f.start();
  await f.tick();
  const pending = (await f.read()).job!.pending;
  assert.equal(pending?.text, f.orders[0].text);
  await assert.rejects(f.control('handoff'), /在途/);
  f.restart();
  f.flags.missing = false;
  f.flags.delayed = true;
  await f.tick();
  assert.equal((await f.read()).owned.GATE, '15');
  assert.equal((await f.read()).job!.status, 'review');
  await assert.rejects(f.control('reconcile'), /实际持仓/);
  await assert.rejects(f.control('handoff'), /10 秒/);
  assert.equal((await f.read()).owned.GATE, '15');
  f.flags.delayed = false;
  f.flags.now += 11_000;
  await assert.rejects(f.control('handoff'), /全部平仓/);
  f.a.positions.GATE = '0';
  const before = f.flags.seen;
  const handoff = f.control('handoff');
  await new Promise(resolve => setTimeout(resolve, 100));
  f.flags.now += 3001;
  await handoff;
  assert.ok(f.flags.seen - before >= 3);
  assert.equal((await f.read()).job!.status, 'stopped');
  assert.deepEqual((await f.read()).owned, flat());
  assert.equal(f.orders.length, 1);
});

test('CrossEx 首腿后的风险档变化、滞后空仓、保护价不足、明确拒绝、部分成交都留痕并停止后续批次', async t => {
  for (const reason of ['tier', 'delay', 'price', 'refused', 'partial']) {
    const f = await fixture(t);
    f.flags.onPlace = async () => {
      if (reason === 'tier') f.a.risks.BINANCE = [{ min: '0', max: '1000000', leverage: '5', maintenance: '0.01', deduction: '0' }];
      if (reason === 'delay') f.flags.delayed = true;
      if (reason === 'price') f.flags.shortBid = '8';
      if (reason === 'refused') f.flags.rejectHedge = true;
    };
    if (reason === 'partial') f.flags.gateFill = '3';
    await f.start();
    await f.tick();
    await f.tick(16000);
    const state = await f.read();
    assert.equal(f.orders.length, 1, reason);
    assert.equal(state.owned.GATE, reason === 'partial' ? '3' : '15', reason);
    assert.equal(state.job!.status, 'review', reason);
    assert.ok(f.service.busy().length);
    if (reason === 'delay') await assert.rejects(f.control('reconcile'), /实际持仓/);
  }
});

test('CrossEx 先看到部分成交再收到零成交撤单时，重启也不能抛弃已有证据', async t => {
  const f = await fixture(t);
  let first = true;
  f.flags.lookup = order => {
    if (first) {
      first = false;
      return { ...order, filled: '4', terminal: false, status: 'PARTIALLY_FILLED' };
    }
    return { ...order, filled: '0', average: null, status: 'CANCELLED' };
  };
  await f.start();
  await f.tick();
  f.restart();
  await f.tick();
  assert.equal((await f.read()).job!.status, 'review');
  assert.ok((await f.read()).job!.pending);
  assert.equal(f.orders.length, 1);
});

test('CrossEx 暂停和停止只拦新批次，已成首腿仍在原保护价内对冲，停后可单独平掉已成交部分', async t => {
  const f = await fixture(t);
  f.flags.onPlace = async () => { f.flags.onPlace = undefined; await f.control('stop'); };
  await f.start();
  await f.tick();
  await f.tick(20000);
  assert.equal(f.orders.length, 2);
  assert.equal((await f.read()).job!.status, 'stopped');
  await f.start({ action: 'close', qty: '15' });
  await f.tick();
  assert.deepEqual(f.a.positions, flat());
});

test('CrossEx 等价差 24 小时后首次达标不得发单，恢复后获得新的时限，过期盘口拦首腿', async t => {
  const f = await fixture(t);
  f.flags.shortBid = '9.8';
  await f.start();
  await f.tick();
  assert.match((await f.read()).job!.message, /等待最低价差/);
  f.flags.shortBid = '10.01';
  await f.tick(86_400_000);
  assert.equal((await f.read()).job!.status, 'paused');
  assert.equal(f.orders.length, 0);
  await f.control('resume');
  await f.tick();
  assert.equal(f.orders.length, 2);
  f.flags.stale = true;
  await f.tick(15000);
  assert.equal(f.orders.length, 2);
  assert.equal((await f.read()).job!.status, 'paused');
});

test('CrossEx 凭据撤销、账户锁被其他实例持有和换 UID 都不能续发，停用释放锁', async t => {
  const f = await fixture(t);
  await f.start();
  saveCredentials(f.dir, null);
  await f.tick();
  assert.equal((await f.read()).job!.status, 'paused');
  f.a.uid = '43';
  await assert.rejects(f.send('setup', { credentials }), /同一 UID/);
  f.a.uid = '42';
  await f.send('setup', { credentials });
  f.flags.externalLock = true;
  f.restart();
  await f.tick();
  assert.match((await f.read()).accountError!, /账户锁/);
  await f.control('stop');
  await assert.rejects(f.start(), /账户锁/);
  assert.equal(f.orders.length, 0);
  f.flags.externalLock = false;
  await f.send('setup', { credentials });
  assert.ok(f.flags.locked);
  await f.send('setup', { credentials: null });
  assert.equal(f.flags.locked, false);
});

test('CrossEx 杠杆只能逐腿修改，拒绝与结果未知区分，原号重试不再次提交，回读后放行', async t => {
  const f = await fixture(t);
  const config = { venue: 'BINANCE', leverage: '18', uid: '42' };
  f.flags.setting = 'reject';
  await f.send('leverage', config);
  assert.match((await f.read()).notice!, /拒绝/);
  f.flags.setting = 'lost';
  await f.send('leverage', config, 'request');
  await f.send('leverage', config, 'request');
  assert.equal(f.flags.setCalls, 2);
  await assert.rejects(f.start(), /杠杆变更/);
  f.a.leverage.BINANCE = '18';
  await f.tick();
  await f.start({ shortLeverage: '18' });
  await f.tick();
  assert.equal(f.orders.length, 2);
  await assert.rejects(f.send('leverage', config), /当前任务/);
});

test('CrossEx 全部路由仅限页面会话，实盘操作须经版本化交易入口，关闭模块不挂服务', async t => {
  const f = await fixture(t);
  for (const route of crossExModule(f.service).http!.routes) {
    await assert.rejects(async () => route.handle({ access: 'read-token' } as ModuleRequest), /仅限/);
    if (route.method === 'POST' && !String(route.path).endsWith('/preview')) {
      await assert.rejects(async () => route.handle({ access: 'session', sessionId: subject } as ModuleRequest), /原编号/);
    }
  }
  assert.equal(crossExModule().http!.enabled(), false);
  assert.equal(crossExModule().run, undefined);
});
