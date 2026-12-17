import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { OrderEvidence, OrderRejected } from '../src/crossex/client.ts';
import { readCredentials, saveCredentials } from '../src/crossex/credentials.ts';
import { flat } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { crossExModule } from '../src/crossex/module.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, Control, Intent, Order, Plan, Trade, Venue } from '../src/crossex/types.ts';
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
    accountAge: 0, onAccount: undefined as (() => Promise<void>) | undefined,
    onPause: undefined as ((ms: number) => void) | undefined,
    onPlace: undefined as (() => Promise<void>) | undefined,
    absent: false, hideHistory: false, proofCount: 0, readFailed: false,
    onHistory: undefined as (() => Promise<void>) | undefined,
    onMarket: undefined as (() => Promise<void>) | undefined,
    trades: [] as Trade[],
    onProof: undefined as (() => void) | undefined,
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
    async pause(ms) { flags.now += ms; flags.onPause?.(ms); },
    assertWriter() { if (flags.expired) throw new Error('lost lease'); },
    holdLocks: async accounts => {
      assert.deepEqual(accounts, [{ venue: 'gate-crossex', accountId: a.uid }]);
      if (flags.externalLock || flags.locked) throw new Error('locked');
      flags.locked = true;
      return { release() { flags.locked = false; } };
    },
    market: { async read(short) { await flags.onMarket?.(); return { gate: quote('GATE'), short: quote(short) }; } },
    clientFactory: (_credentials, _fetch, guard) => ({
      async account() {
        flags.seen++;
        if (flags.readFailed) throw new Error('offline');
        await flags.onAccount?.();
        return structuredClone({ ...a, positions: flags.delayed ? flat() : a.positions, at: flags.now - flags.accountAge });
      },
      async history() { await flags.onHistory?.(); return { orders: flags.hideHistory ? [] : orders, trades: flags.trades }; },
      async place(intent: Intent) {
        guard!();
        assert.ok(flags.locked);
        if (flags.absent) throw new Error('request never arrived');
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
      async proveMissing() {
        flags.proofCount++;
        if (!flags.absent) throw new Error('替身无未成交证明');
        flags.onProof?.();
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
  const control = async (action: Control) => {
    const job = (await read()).job!;
    const extra = action === 'resume' ? { uid: '42', remaining: String(Number(job.plan.qty) - Number(job.done)) } : {};
    return send('control', { jobId: job.id, action, ...extra });
  };
  const start = async (partial: Partial<Plan> = {}) => {
    const { previewId } = await service.preview({ ...plan, ...partial }, subject);
    return send('start', { previewId });
  };
  const tick = async (ms = 0) => { flags.now += ms; await service.tick(); };
  const setup = async (value: typeof credentials | null) =>
    send('setup', { credentials: value, bindingVersion: (await read()).bindingVersion });
  await setup(credentials);
  return {
    a, send, read, flags, orders, dir, tick, start, control, setup, get service() { return service; },
    restart() { service.close(); assert.equal(flags.locked, false); service = openCrossEx(opts); },
  };
}

test('CrossEx 真实账本分时开仓、暂停、重启、原号重放与只减平仓，停止后不得平外部仓', async t => {
  const f = await fixture(t);
  const { previewId } = await f.service.preview(plan, subject);
  const start = await f.send('start', { previewId }, 'same');
  assert.deepEqual(await f.send('start', { previewId }, 'same'), start);
  assert.equal(f.service.status('start', 'same', subject).state, 'accepted');
  assert.equal(f.service.status('start', 'same', 'elsewhere').state, 'unknown');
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
  const at = f.flags.now;
  await f.control('handoff');
  assert.ok(f.flags.now - at >= 3000);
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
  await assert.rejects(f.setup(credentials), /同一 UID/);
  f.a.uid = '42';
  await f.setup(credentials);
  f.flags.externalLock = true;
  f.restart();
  await f.tick();
  assert.match((await f.read()).accountError!, /账户锁/);
  await f.control('stop');
  await assert.rejects(f.start(), /账户锁/);
  assert.equal(f.orders.length, 0);
  f.flags.externalLock = false;
  await f.setup(credentials);
  assert.ok(f.flags.locked);
  await f.setup(null);
  assert.equal(f.flags.locked, false);
});

test('CrossEx 杠杆只能逐腿修改，拒绝与结果未知区分，原号重试不再次提交，回读后放行', async t => {
  const f = await fixture(t);
  const config = { venue: 'BINANCE', leverage: '18', expectedLeverage: '20', uid: '42' };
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

test('CrossEx 换钥与解绑须匹配读到的连接版本，旧页和迟到请求不能覆盖同 UID 新密钥或其他账户', async t => {
  const f = await fixture(t);
  const rotated = { key: 'rotated-key', secret: 'rotated-secret' };
  const version = async () => (await f.read()).bindingVersion;
  const initial = await version();
  assert.ok(initial);
  await assert.rejects(f.send('setup', { credentials: null }));
  assert.equal(await version(), initial);
  const rotate = { credentials: rotated, bindingVersion: initial };
  const applied = await f.send('setup', rotate, 'rotate');
  const changed = await version();
  assert.notEqual(changed, initial);
  await assert.rejects(f.send('setup', { credentials, bindingVersion: initial }), /连接版本/);
  await assert.rejects(f.send('setup', { credentials: null, bindingVersion: initial }), /连接版本/);
  assert.deepEqual(readCredentials(f.dir), rotated);
  assert.equal(await version(), changed);
  f.restart();
  assert.equal(await version(), changed);
  const remove = { credentials: null, bindingVersion: changed };
  const removed = await f.send('setup', remove, 'disconnect');
  const unbound = await version();
  assert.notEqual(unbound, changed);
  assert.equal(readCredentials(f.dir), null);
  await assert.rejects(f.send('setup', { credentials, bindingVersion: changed }), /连接版本/);
  f.a.uid = '43';
  await f.send('setup', { credentials, bindingVersion: unbound });
  const current = await version();
  assert.notEqual(current, unbound);
  await assert.rejects(f.send('setup', remove), /连接版本/);
  await assert.rejects(f.send('setup', { credentials: rotated, bindingVersion: unbound }), /连接版本/);
  // 原号重放必须先查回执，不应因版本过期重新执行或报错。
  assert.deepEqual(await f.send('setup', rotate, 'rotate'), applied);
  assert.deepEqual(await f.send('setup', remove, 'disconnect'), removed);
  assert.equal((await f.read()).account?.uid, '43');
  assert.equal(await version(), current);
  assert.deepEqual(readCredentials(f.dir), credentials);
  assert.ok(f.flags.locked);
});

test('CrossEx 未决杠杆跨重启保持原号，禁止解绑或换号重发，同 UID 换钥不能绕过待核实状态', async t => {
  const f = await fixture(t);
  const config = { uid: '42', venue: 'BINANCE', leverage: '18', expectedLeverage: '20' };
  const pending = { venue: 'BINANCE', target: '18', requestId: 'lost', requestedAt: f.flags.now };
  f.flags.setting = 'lost';
  const receipt = await f.send('leverage', config, 'lost');
  assert.deepEqual((await f.read()).pendingLeverage, pending);
  f.restart();
  await f.tick();
  await assert.rejects(f.setup(null), /杠杆变更/);
  await assert.rejects(f.send('leverage', config, 'duplicate'), /杠杆变更/);
  await assert.rejects(f.send('leverage', { ...config, venue: 'GATE' }), /杠杆变更/);
  await assert.rejects(f.send('leverage', { ...config, leverage: '16' }), /杠杆变更/);
  assert.deepEqual(await f.send('leverage', config, 'lost'), receipt);
  await f.setup({ key: 'new-key', secret: 'new-secret' });
  assert.deepEqual((await f.read()).pendingLeverage, pending);
  await assert.rejects(f.send('leverage', config), /杠杆变更/);
  await assert.rejects(f.start(), /杠杆变更/);
  assert.equal(f.flags.setCalls, 1);
  assert.ok(f.service.busy().length);
  f.a.leverage.BINANCE = '18';
  await f.tick(30_000);
  assert.equal((await f.read()).pendingLeverage, null);
  assert.equal(f.flags.setCalls, 1);
});

test('CrossEx 未决杠杆须满 120 秒并双读新鲜空仓和指定倍数，第二次现场变化不得结清', async t => {
  const f = await fixture(t);
  f.flags.setting = 'lost';
  await f.send('leverage', { uid: '42', venue: 'BINANCE', leverage: '18', expectedLeverage: '20' }, 'unconfirmed');
  const pending = (await f.read()).pendingLeverage;
  const params = { pendingRequestId: 'unconfirmed', uid: '42', observed: '20' };
  const settle = (extra = {}) => f.send('settle-leverage', { ...params, ...extra });
  f.flags.now += 119_999;
  await assert.rejects(settle());
  f.flags.now++;
  await assert.rejects(f.service.command('settle-leverage', { ...params, confirm: false, requestId: randomUUID() }, subject));
  await assert.rejects(settle({ uid: '43' }));
  await assert.rejects(settle({ pendingRequestId: 'other' }));
  await assert.rejects(settle({ observed: '19' }));
  f.flags.accountAge = 6001;
  await assert.rejects(settle());
  f.flags.accountAge = 0;
  for (const change of ['仓位', '杠杆', '过期', '同一现场']) {
    let paused = false;
    f.flags.onPause = ms => {
      assert.ok(ms >= 3000);
      paused = true;
      if (change === '仓位') f.a.positions.OKX = '1';
      if (change === '杠杆') f.a.leverage.BINANCE = '19';
      if (change === '过期') f.flags.accountAge = 6001;
      if (change === '同一现场') f.flags.accountAge = ms;
    };
    await assert.rejects(settle());
    assert.ok(paused, change);
    f.flags.onPause = undefined;
    f.a.positions.OKX = '0';
    f.a.leverage.BINANCE = '20';
    f.flags.accountAge = 0;
    assert.deepEqual((await f.read()).pendingLeverage, pending);
  }
  const { now, seen } = f.flags;
  const receipt = await f.send('settle-leverage', params, 'settle');
  assert.ok(f.flags.seen - seen >= 2);
  assert.ok(f.flags.now - now >= 3000);
  assert.equal((await f.read()).pendingLeverage, null);
  assert.deepEqual(await f.send('settle-leverage', params, 'settle'), receipt);
  assert.equal(f.flags.setCalls, 1);
  await f.setup(null);
  assert.equal((await f.read()).configured, false);
});

test('CrossEx 并发时同号保持未知并禁止封存，异号忙拒绝持久化，重启后都不能二次派发', async t => {
  const f = await fixture(t);
  const params = { credentials: { key: 'next-key', secret: 'next-secret' }, bindingVersion: (await f.read()).bindingVersion };
  let entered!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  f.flags.onAccount = async () => { entered(); await wait; };
  const first = f.send('setup', params, 'active');
  await reading;
  const active = { operation: 'setup', confirm: true, requestId: 'active' };
  const config = { uid: '42', venue: 'BINANCE', leverage: '18', expectedLeverage: '20' };
  try {
    assert.equal(f.service.status('setup', 'active', subject).state, 'unknown');
    assert.equal(f.service.status('setup', 'active', 'other').state, 'unknown');
    assert.throws(() => f.service.seal(active, subject), /仍在处理/);
    await assert.rejects(f.send('setup', params, 'active'), /仍在处理/);
    assert.equal(f.service.status('setup', 'active', subject).state, 'unknown');
    await assert.rejects(f.send('leverage', config, 'busy'), /未派发/);
    assert.equal(f.service.status('leverage', 'busy', subject).state, 'rejected');
    assert.equal(f.service.status('leverage', 'busy', 'other').state, 'unknown');
  } finally {
    f.flags.onAccount = undefined;
    release();
    await first;
  }
  const result = await first;
  f.restart();
  assert.equal(f.service.seal(active, subject).state, 'accepted');
  assert.deepEqual(await f.send('setup', params, 'active'), result);
  assert.equal(f.service.status('leverage', 'busy', subject).state, 'rejected');
  await assert.rejects(f.send('leverage', config, 'busy'));
  assert.equal(f.flags.setCalls, 0);
  await f.send('leverage', config);
  assert.equal(f.flags.setCalls, 1);
});

test('CrossEx 原号未到达先封存，拒绝跨会话或操作核对，重启后迟到请求不能发送', async t => {
  const f = await fixture(t);
  const seal = { operation: 'leverage', requestId: 'late', confirm: true };
  const params = { uid: '42', venue: 'BINANCE', leverage: '18', expectedLeverage: '20' };
  assert.throws(() => f.service.seal({ ...seal, confirm: false }, subject));
  assert.equal(f.service.status('leverage', 'late', subject).state, 'unknown');
  assert.equal(f.service.seal(seal, subject).state, 'rejected');
  assert.equal(f.service.seal(seal, subject).state, 'rejected');
  assert.throws(() => f.service.seal(seal, 'other'));
  assert.throws(() => f.service.seal({ ...seal, operation: 'setup' }, subject));
  f.restart();
  assert.equal(f.service.status('leverage', 'late', subject).state, 'rejected');
  await assert.rejects(f.send('leverage', params, 'late'), /已封存/);
  assert.equal(f.flags.setCalls, 0);
  const receipt = await f.send('leverage', params, 'valid');
  assert.equal(f.service.seal({ ...seal, requestId: 'valid' }, subject).state, 'accepted');
  assert.throws(() => f.service.seal({ ...seal, requestId: 'valid' }, 'other'));
  assert.throws(() => f.service.seal({ ...seal, requestId: 'valid', operation: 'setup' }, subject));
  assert.equal(f.flags.setCalls, 1);
  assert.ok(receipt.message);
});

test('CrossEx 原号持续查无必须独立确认，超时、查询失败、二读延迟或外部仓均保锁，成功后不重发', async t => {
  const f = await fixture(t);
  f.flags.absent = true;
  await f.start();
  await f.tick();
  const state = await f.read();
  const intent = state.job!.pending!;
  const details = { jobId: state.job!.id, action: 'archive-missing', pendingText: intent.text };
  const archive = () => f.send('control', details);
  await assert.rejects(archive(), /等待期/);
  f.flags.now = state.absentAfter!;
  await assert.rejects(f.control('reconcile'), /未确认/);
  await assert.rejects(f.send('control', { ...details, pendingText: 'other' }));
  assert.equal(f.flags.proofCount, 0);
  f.flags.onProof = () => { if (f.flags.proofCount === 2) throw new Error('network failure'); };
  await assert.rejects(archive(), /完整证明/);
  assert.equal(f.flags.proofCount, 2);
  f.flags.onProof = undefined;
  f.flags.onPause = () => { f.a.positions.OKX = '3'; };
  await assert.rejects(archive(), /全部空仓/);
  f.a.positions.OKX = '0';
  f.flags.onPause = () => { f.flags.accountAge = 6000; };
  await assert.rejects(archive(), /过期/);
  f.flags.accountAge = 0;
  f.flags.onPause = () => { f.a.uid = '44'; };
  await assert.rejects(archive(), /专用账户/);
  f.a.uid = '42';
  f.flags.onPause = undefined;
  const valid = f.flags.now;
  f.flags.now += 86_400_000;
  await assert.rejects(archive(), /窗口/);
  f.flags.now = valid;
  const before = f.flags.proofCount;
  const receipt = await f.send('control', details, 'archive');
  assert.ok(receipt.message.includes(intent.text));
  assert.equal(f.flags.proofCount, before + 2);
  f.restart();
  assert.deepEqual(await f.send('control', details, 'archive'), receipt);
  assert.equal((await f.read()).job!.status, 'stopped');
  await assert.rejects(f.control('resume'));
  await f.tick(15000);
  assert.equal(f.orders.length, 0);
});

test('CrossEx 受理号、原号查询反证或页面已见成交均阻断查无归档，重启不丢反证', async t => {
  for (const evidence of ['id', 'response', 'history']) {
    const f = await fixture(t);
    f.flags.missing = true;
    f.flags.absent = evidence === 'response';
    f.flags.unknown = evidence === 'history';
    await f.start();
    await f.tick();
    const state = await f.read();
    const details = { jobId: state.job!.id, action: 'archive-missing', pendingText: state.job!.pending!.text };
    f.flags.now += 121_000;
    if (evidence === 'response') {
      f.flags.onProof = () => { throw new OrderEvidence(); };
      await assert.rejects(f.send('control', details), /完整证明/);
    }
    f.flags.absent = f.flags.hideHistory = true;
    f.flags.onProof = undefined;
    f.a.positions = flat();
    f.restart();
    await f.tick();
    assert.equal((await f.read()).absentAfter, null);
    await assert.rejects(f.send('control', details), /受理证据/);
    assert.ok((await f.read()).job!.pending);
  }
});

test('CrossEx 只有原号成交明细时也保留已知下限，历史重复读取不重复计量或误判查无', async t => {
  const f = await fixture(t);
  f.flags.missing = f.flags.absent = true;
  await f.start();
  await f.tick();
  const job = (await f.read()).job!;
  const text = job.pending!.text;
  f.flags.trades = ['1', '2'].map(id => ({
    id, orderId: '987', text, venue: 'GATE', side: 'BUY', qty: '0.1', price: '10', at: f.flags.now,
  }));
  for (let i = 0; i < 2; i++) {
    const state = await f.read();
    assert.equal(state.pendingId, '987');
    assert.equal(state.pendingFill, '0.2');
    assert.equal(state.owned.GATE, '0');
  }
  f.flags.trades = [];
  f.restart();
  await f.tick(121_000);
  await assert.rejects(f.send('control', { jobId: job.id, action: 'archive-missing', pendingText: text }), /受理证据/);
});

test('CrossEx 保证金按腿预留，首腿发出前复核新余额，1120 不足时两腿零 POST', async t => {
  const f = await fixture(t);
  f.flags.shortBid = '9.8';
  const order = { qty: '1000', slice: '1000', spreadBps: '-500', slippageBps: '0', feeBps: '7.5' };
  f.a.available = '1120';
  await assert.rejects(f.start(order), /保证金不足/);
  f.a.available = '1129.85';
  await f.start(order);
  f.a.available = '1120';
  await f.tick();
  assert.equal(f.orders.length, 0);
  assert.match((await f.read()).job!.message, /保证金不足/);
});

test('CrossEx 非终态同量回报推进时间，重启拒绝更旧的撤单，未决展示原号与最低已成量', async t => {
  for (const filled of ['0', '2']) {
    const f = await fixture(t);
    f.flags.hideHistory = true;
    const at = f.flags.now;
    let reads = 0;
    f.flags.lookup = order => ({
      ...order, terminal: false, status: filled === '0' ? 'OPEN' : 'PARTIALLY_FILLED', filled, at: at + 100 * reads++,
    });
    await f.start();
    await f.tick();
    assert.equal(reads, 3);
    f.restart();
    f.flags.lookup = order => ({ ...order, status: 'CANCELLED', filled, at: at + 199 });
    await f.tick();
    const state = await f.read();
    assert.equal(state.pendingId, f.orders[0].id);
    assert.equal(state.pendingFill, filled);
    assert.equal(state.job!.status, 'review');
    assert.equal(state.owned.GATE, '0');
    await assert.rejects(f.control('reconcile'), /不符/);
    assert.equal(f.orders.length, 1);
  }
});

test('CrossEx 历史读取期间任务变化须丢弃较早空仓，有限重读与新账本对齐', async t => {
  const f = await fixture(t);
  await f.start({ qty: '15' });
  let rereads = 0;
  f.flags.onHistory = async () => {
    if (++rereads === 1) {
      await Promise.resolve();
      await f.tick();
    }
  };
  const state = await f.read();
  assert.equal(rereads, 2);
  assert.equal(state.job!.status, 'completed');
  assert.equal(state.account!.positions.GATE, '15');
  assert.deepEqual(state.account!.positions, state.owned);
  f.flags.onMarket = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    f.flags.now += 6000;
  };
  const stale = await f.read();
  assert.equal(stale.account, null);
  assert.match(stale.accountError!, /过期/);
});

test('CrossEx 写锁连续失败不退出调度，限速重试后保守暂停或保留在途，绝不自动续发', async t => {
  for (const during of [false, true]) {
    const f = await fixture(t);
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try {
      await f.start();
      const lock = () => { db.exec('BEGIN IMMEDIATE'); };
      if (during) f.flags.onPlace = async () => lock();
      else lock();
      const delays: number[] = [];
      await f.service.run({
        stopped: () => delays.length >= 4, notReady: () => null,
        pause: async ms => {
          delays.push(ms);
          if (delays.length === 2) db.exec('ROLLBACK');
        },
      });
      assert.deepEqual(delays, [3000, 3000, 500, 500]);
      const state = await f.read();
      assert.equal(state.job!.status, during ? 'review' : 'paused');
      assert.equal(Boolean(state.job!.pending), during);
      assert.equal(f.orders.length, Number(during));
    } finally { db.close(); }
  }
});

test('CrossEx 原号摘要不依赖字段顺序，旧杠杆和旧恢复确认均拒绝，读取失败不妨碍停止', async t => {
  const f = await fixture(t);
  const params = { uid: '42', venue: 'BINANCE', expectedLeverage: '5', leverage: '18' };
  await assert.rejects(f.send('leverage', params), /杠杆已变化/);
  assert.equal(f.flags.setCalls, 0);
  const rotated = { credentials, bindingVersion: (await f.read()).bindingVersion };
  const receipt = await f.send('setup', rotated, 'key-order');
  assert.deepEqual(await f.send('setup', {
    bindingVersion: rotated.bindingVersion, credentials: { secret: credentials.secret, key: credentials.key },
  }, 'key-order'), receipt);
  const { jobId } = await f.start();
  await f.control('pause');
  await assert.rejects(f.send('control', { jobId, action: 'resume', uid: '42', remaining: '15' }), /剩余股数/);
  await assert.rejects(f.send('control', { jobId, action: 'resume', uid: '43', remaining: '45' }), /剩余股数/);
  f.flags.accountAge = 6001;
  await assert.rejects(f.control('resume'), /过期/);
  f.flags.readFailed = true;
  await assert.rejects(f.control('resume'));
  assert.equal((await f.read()).job!.status, 'paused');
  await f.control('stop');
  assert.equal((await f.read()).job!.status, 'stopped');
  assert.equal(f.orders.length, 0);
});

test('CrossEx 全部路由仅限页面会话，实盘操作须经版本化交易入口，关闭模块不挂服务', async t => {
  const f = await fixture(t);
  for (const route of crossExModule(f.service).http!.routes) {
    await assert.rejects(async () => route.handle({ access: 'read-token' } as ModuleRequest), /仅限/);
    if (route.path === '/api/crossex/seal') {
      const reply = await route.handle({
        access: 'session', sessionId: subject, method: 'POST', url: new URL('http://localhost' + route.path),
        signal: new AbortController().signal, guardReply() {}, params: [],
        readJson: async () => ({ confirm: true, operation: 'start', requestId: 'unseen' }),
      });
      assert.ok('status' in reply);
      assert.equal(reply.status, 200);
      assert.equal(f.service.status('start', 'unseen', subject).state, 'rejected');
    } else if (route.method === 'POST' && !String(route.path).endsWith('/preview')) {
      await assert.rejects(async () => route.handle({ access: 'session', sessionId: subject } as ModuleRequest), /原编号/);
    }
  }
  assert.equal(crossExModule().http!.enabled(), false);
  assert.equal(crossExModule().run, undefined);
  const retired = f.service;
  f.restart();
  assert.equal(retired.status('start', 'unseen', subject).state, 'unavailable');
  assert.equal(f.service.status('start', 'unseen', subject).state, 'rejected');
});
