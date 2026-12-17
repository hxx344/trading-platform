import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createClient, OrderEvidence, OrderRejected } from '../src/crossex/client.ts';
import { readCredentials, saveCredentials } from '../src/crossex/credentials.ts';
import { flat } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { crossExModule } from '../src/crossex/module.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, Control, CrossExClient, EvidenceWatch, Intent, Order, Plan, ReadWatch, Trade, Venue } from '../src/crossex/types.ts';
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
    uid: '42', at: 0, available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
    leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, openBlocked: null,
  };
  const orders: Order[] = [];
  const flags = {
    now: Date.now(), unknown: false, missing: false, externalLock: false, locked: false, setCalls: 0, setting: 'ok',
    seen: 0, delayed: false, rejectHedge: false, gateFill: '', shortBid: '10.01', stale: false, expired: false,
    accountAge: 0, markAge: 0, dispatchDelay: 0, onAccount: undefined as (() => Promise<void>) | undefined,
    onPause: undefined as ((ms: number) => void) | undefined,
    onPlace: undefined as (() => Promise<void>) | undefined,
    absent: false, hideHistory: false, proofCount: 0, readFailed: false,
    onHistory: undefined as (() => Promise<void>) | undefined,
    onMarket: undefined as (() => Promise<void>) | undefined,
    trades: [] as Trade[],
    onProof: undefined as ((watch?: EvidenceWatch) => void) | undefined,
    writer: undefined as (() => void) | undefined,
    reads: {} as Partial<Pick<CrossExClient, 'lookup' | 'history' | 'account'>>,
    lookup: undefined as ((order: Order) => Order) | undefined,
  };
  const quote = (venue: Venue): Quote => {
    const bid = venue === 'GATE' ? '9.99' : flags.shortBid, ask = venue === 'GATE' ? '10' : '10.02';
    return {
      venue, at: flags.now - (flags.stale ? 9000 : 0), bid, ask, bids: [[bid, '10000']], asks: [[ask, '10000']],
      mark: '10', markAt: flags.now - flags.markAge, capacity: null, capacityAt: flags.now, capacityError: null,
      funding: '0', nextFunding: flags.now + 90000, ruleAt: flags.now, error: null,
      rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    };
  };
  const opts: ServiceOptions = {
    dir, now: () => flags.now,
    async pause(ms) { flags.now += ms; flags.onPause?.(ms); },
    assertWriter() { if (flags.expired) throw new Error('lost lease'); flags.writer?.(); },
    holdLocks: async accounts => {
      assert.deepEqual(accounts, [{ venue: 'gate-crossex', accountId: a.uid }]);
      if (flags.externalLock || flags.locked) throw new Error('locked');
      flags.locked = true;
      return { release() { flags.locked = false; } };
    },
    market: { async read(short) { await flags.onMarket?.(); return { gate: quote('GATE'), short: quote(short) }; } },
    clientFactory: (_credentials, _fetch, guard) => ({
      async account(watch) {
        if (flags.reads.account) return flags.reads.account(watch);
        flags.seen++;
        if (flags.readFailed) throw new Error('offline');
        await flags.onAccount?.();
        return structuredClone({ ...a, positions: flags.delayed ? flat() : a.positions, at: flags.now - flags.accountAge });
      },
      async history(watch) {
        if (flags.reads.history) return flags.reads.history(watch);
        await flags.onHistory?.();
        return { orders: flags.hideHistory ? [] : orders, trades: flags.trades };
      },
      async place(intent: Intent) {
        guard!();
        assert.ok(flags.locked);
        if (flags.absent) throw new Error('request never arrived');
        if (intent.venue !== 'GATE' && flags.rejectHedge) throw new OrderRejected('交易所拒绝');
        const filled = intent.venue === 'GATE' && flags.gateFill ? flags.gateFill : intent.qty;
        const order: Order = {
          ...intent, id: String(orders.length + 1), at: flags.now, terminal: true, filled, average: filled === '0' ? null : intent.price,
          status: filled === intent.qty ? 'FILLED' : 'CANCELLED',
        };
        orders.push(order);
        a.positions[intent.venue] = String(Number(a.positions[intent.venue]) + Number(filled) * (intent.side === 'BUY' ? 1 : -1));
        await flags.onPlace?.();
        if (flags.unknown) throw new Error('connection lost');
        return order.id;
      },
      async lookup(intent, id, watch) {
        if (flags.reads.lookup) return flags.reads.lookup(intent, id, watch);
        const order = orders.find(o => o.text === intent.text);
        return flags.missing || !order ? null : flags.lookup?.(order) ?? order;
      },
      async proveMissing(_intent, _at, watch) {
        flags.proofCount++;
        if (!flags.absent) throw new Error('替身无未成交证明');
        flags.onProof?.(watch);
      },
      async setLeverage(venue, leverage) {
        flags.now += flags.dispatchDelay;
        try { guard!(); }
        catch { throw new OrderRejected('发送前检查未通过'); }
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
    const state = await read(), job = state.job!;
    const extra = action === 'resume' ? { uid: '42', revision: state.revision, remaining: String(Number(job.plan.qty) - Number(job.done)) } : {};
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

const heldPair = { GATE: '151.8', BINANCE: '-151.8', OKX: '0' };
const openPair = { qty: '151.8', slice: '151.8', gateLeverage: '5', shortLeverage: '5' };
async function holding(t: TestContext) {
  const f = await fixture(t);
  f.a.leverage = { GATE: '5', BINANCE: '5', OKX: '5' };
  await f.start(openPair);
  await f.tick();
  const state = await f.read();
  assert.deepEqual(state.owned, heldPair);
  assert.equal(state.job?.status, 'completed');
  f.a.available = '502.69';
  const change = { uid: '42', venue: 'BINANCE', expectedPosition: '-151.8', revision: state.revision, expectedLeverage: '5', leverage: '20' };
  return { f, change };
}

test('CrossEx 配对持仓只调 Binance 5→20 倍，写后回读，不动其他腿、订单或归属，调低需补足增量 IM', async t => {
  const { f, change } = await holding(t);
  await assert.rejects(f.setup(null), /归属持仓/);
  const before = f.flags.seen;
  f.flags.onAccount = async () => {
    if (f.flags.setCalls === 1) {
      f.a.initialMargin = '381.777';
      f.a.available = '730.39';
    }
  };
  const receipt = await f.send('leverage', change, 'raise');
  assert.match(receipt.message, /BINANCE.*已核实为 20 倍/);
  assert.equal(f.flags.seen - before, 2);
  f.flags.onAccount = undefined;
  await f.send('leverage', change, 'raise');
  assert.equal(f.flags.setCalls, 1);
  const state = await f.read();
  assert.equal(state.pendingLeverage, null);
  assert.equal(state.leverageBlocked, null);
  assert.deepEqual(state.account?.leverage, { GATE: '5', BINANCE: '20', OKX: '5' });
  assert.equal(state.account?.initialMargin, '381.777');
  assert.equal(state.account?.available, '730.39');
  assert.deepEqual(state.account?.positions, heldPair);
  assert.deepEqual(state.owned, heldPair);
  const lower = { ...change, revision: state.revision, expectedLeverage: '20', leverage: '5' };
  f.a.available = '227.69';
  await assert.rejects(f.send('leverage', lower), /可用保证金不足/);
  assert.equal(f.flags.setCalls, 1);
  f.a.available = '227.7';
  await f.send('leverage', lower);
  assert.equal(f.flags.setCalls, 2);
  assert.equal(f.a.leverage.BINANCE, '5');
  assert.equal(f.orders.length, 2);
});

test('CrossEx 带仓拒绝旧页面、账户与持仓不符、挂单、旧倍数、专属档超限和过期；临发重验标记价', async t => {
  const { f, change } = await holding(t);
  await assert.rejects(f.send('leverage', { ...change, revision: undefined, expectedPosition: undefined }), /重新确认杠杆/);
  await assert.rejects(f.send('leverage', { ...change, expectedPosition: '151.8' }), /重新确认杠杆/);
  await assert.rejects(f.send('leverage', { ...change, uid: '43' }), /身份/);
  await assert.rejects(f.send('leverage', { ...change, expectedLeverage: '6' }), /当前杠杆/);
  f.a.positions.OKX = '0.1';
  assert.match((await f.read()).leverageBlocked!, /实际持仓/);
  await assert.rejects(f.send('leverage', change), /外部仓位/);
  f.a.positions.OKX = '0';
  f.a.openOrders = [{ ...f.orders[0], status: 'OPEN', terminal: false, filled: '0' }];
  await assert.rejects(f.send('leverage', change), /挂单/);
  f.a.openOrders = [];
  f.a.risks.BINANCE = [
    { min: '0', max: '1500', leverage: '25', maintenance: '0.01', deduction: '0' },
    { min: '1500', max: '5000', leverage: '10', maintenance: '0.02', deduction: '15' },
  ];
  await assert.rejects(f.send('leverage', change), /风险档位上限/);
  f.a.risks = {};
  f.flags.accountAge = 6000;
  await assert.rejects(f.send('leverage', change), /账户现场已过期/);
  f.flags.accountAge = 0;
  f.flags.markAge = 12000;
  await assert.rejects(f.send('leverage', change), /标记价/);
  f.flags.markAge = 11999;
  f.flags.dispatchDelay = 1;
  const refused = await f.send('leverage', change);
  assert.match(refused.message, /发送前检查/);
  assert.equal(f.flags.setCalls, 0);
  assert.equal((await f.read()).pendingLeverage, null);
  f.flags.markAge = 0;
  f.flags.setting = 'reject';
  await f.send('leverage', { ...change, revision: (await f.read()).revision });
  assert.equal((await f.read()).pendingLeverage, null);
  assert.equal(f.flags.setCalls, 1);
  assert.equal(f.a.leverage.BINANCE, '5');
});

test('CrossEx 即使公开上限足够也须遵守持仓上限，同量换仓使调倍和双读确认失效', async t => {
  const { f, change } = await holding(t);
  f.a.positionMaxLeverage = { BINANCE: '10' };
  await assert.rejects(f.send('leverage', change), /风险档位上限/);
  f.a.positionMaxLeverage.BINANCE = '20';
  f.a.positionVersion = 'a'.repeat(64);
  await assert.rejects(f.send('leverage', change), /重新确认杠杆/);
  await assert.rejects(f.send('leverage', { ...change, positionVersion: 'b'.repeat(64) }), /重新确认杠杆/);
  assert.equal(f.flags.setCalls, 0);
  f.flags.setting = 'lost';
  const original = { ...change, positionVersion: f.a.positionVersion };
  await f.send('leverage', original, 'pending');
  await assert.rejects(f.send('leverage', { ...original, positionVersion: 'b'.repeat(64) }, 'pending'), /请求编号/);
  f.flags.now += 120000;
  const settle = { uid: '42', pendingRequestId: 'pending', observed: '5', revision: (await f.read()).revision,
    positionVersion: f.a.positionVersion };
  f.flags.onPause = () => { f.a.positionVersion = 'b'.repeat(64); };
  await assert.rejects(f.send('settle-leverage', settle), /重新核对|重新确认/);
  assert.equal((await f.read()).pendingLeverage?.requestId, 'pending');
  await f.send('settle-leverage', { ...settle, positionVersion: f.a.positionVersion });
  assert.equal((await f.read()).pendingLeverage, null);
  assert.equal(f.flags.setCalls, 1);
});

test('CrossEx 调杠杆禁止执行中、暂停和待核对，平后再开同量同倍数也不得沿用旧确认', async t => {
  const { f, change } = await holding(t);
  await f.start({ ...openPair, action: 'close' });
  await assert.rejects(f.send('leverage', change), /当前任务/);
  await f.control('pause');
  await assert.rejects(f.send('leverage', change), /当前任务/);
  await f.control('resume');
  await f.tick();
  f.a.available = '100000';
  await f.start(openPair);
  await f.tick();
  const current = await f.read();
  assert.deepEqual(current.owned, heldPair);
  await assert.rejects(f.send('leverage', change), /重新确认杠杆/);
  await f.start({ ...openPair, action: 'close' });
  f.flags.rejectHedge = true;
  await f.tick();
  const review = await f.read();
  assert.equal(review.job?.status, 'review');
  assert.match(review.leverageBlocked!, /残腿/);
  await assert.rejects(f.send('leverage', { ...change, revision: review.revision }), /当前任务/);
  assert.equal(f.flags.setCalls, 0);
});

test('CrossEx 带仓杠杆回执丢失跨重启只回读，实际倍数变动不挡只减平仓，未决不允许加仓和解绑', async t => {
  const { f, change } = await holding(t);
  f.flags.setting = 'lost';
  await f.send('leverage', change, 'original');
  f.restart();
  await f.tick();
  await f.send('leverage', change, 'original');
  await assert.rejects(f.send('leverage', change), /杠杆变更/);
  await assert.rejects(f.setup(null), /杠杆变更/);
  f.a.leverage.BINANCE = '10';
  f.a.available = '-1';
  f.a.openBlocked = '禁止开仓';
  const preview = await f.service.preview({ ...plan, ...openPair, action: 'close' }, subject);
  assert.equal(preview.plan.shortLeverage, '10');
  await f.send('start', { previewId: preview.previewId });
  f.a.leverage.BINANCE = '20';
  await f.tick(30_000);
  assert.equal(f.orders.length, 4);
  assert.ok(f.orders.slice(2).every(o => o.reduceOnly));
  const closed = await f.read();
  assert.deepEqual(closed.owned, flat());
  assert.equal(closed.pendingLeverage?.requestId, 'original');
  await assert.rejects(f.start(), /杠杆变更/);
  await assert.rejects(f.setup(null), /杠杆变更/);
  await f.tick();
  assert.equal((await f.read()).pendingLeverage, null);
  assert.equal(f.flags.setCalls, 1);
});

test('CrossEx 只减首腿成交后杠杆读数冲突，保留残腿和原号，交接后再核实杠杆', async t => {
  const { f, change } = await holding(t);
  f.flags.setting = 'lost';
  await f.send('leverage', change, 'pending');
  await f.start({ ...openPair, action: 'close' });
  f.flags.onAccount = async () => {
    if (f.orders.length === 3) throw new Error('持仓与实时杠杆不一致，请重新核对');
  };
  await f.tick();
  f.flags.onAccount = undefined;
  f.a.leverage.BINANCE = '20';
  await f.tick(30000);
  const state = await f.read();
  assert.equal(state.job?.status, 'review');
  assert.deepEqual(state.owned, { ...heldPair, GATE: '0' });
  assert.equal(state.pendingLeverage?.requestId, 'pending');
  assert.equal(f.orders.length, 3);
  assert.ok(f.orders[2].reduceOnly);
  await assert.rejects(f.control('handoff'), /全部平仓/);
  f.a.positions = flat();
  await f.control('handoff');
  assert.equal((await f.read()).pendingLeverage?.requestId, 'pending');
  await f.tick();
  assert.equal((await f.read()).pendingLeverage, null);
  assert.equal(f.flags.setCalls, 1);
  assert.equal(f.orders.length, 3);
});

test('CrossEx 带仓未决自动核实要求同仓同 UID，非目标结果仅在等待期后双读一致才可结清', async t => {
  for (const auto of [true, false]) {
    const { f, change } = await holding(t);
    f.flags.setting = 'lost';
    await f.send('leverage', change, 'pending');
    f.restart();
    f.a.leverage.BINANCE = '20';
    f.a.uid = 'other';
    await f.tick();
    f.a.uid = '42';
    f.a.positions.GATE = '0';
    await f.tick(30_000);
    assert.equal((await f.read()).pendingLeverage?.requestId, 'pending');
    f.a.positions.GATE = '151.8';
    if (auto) await f.tick(30_000);
    else {
      f.a.leverage.BINANCE = '5';
      const settle = { uid: '42', pendingRequestId: 'pending', observed: '5', revision: (await f.read()).revision };
      f.flags.now += 89_999;
      await assert.rejects(f.send('settle-leverage', settle), /120 秒/);
      f.flags.now++;
      await assert.rejects(f.send('settle-leverage', { ...settle, revision: change.revision }), /重新确认杠杆/);
      for (const change of ['仓位', '倍数']) {
        f.flags.onPause = () => {
          if (change === '仓位') f.a.positions.OKX = '-1';
          else f.a.leverage.BINANCE = '6';
        };
        await assert.rejects(f.send('settle-leverage', settle), /实际持仓|实际杠杆/);
        f.a.positions.OKX = '0';
        f.a.leverage.BINANCE = '5';
        assert.equal((await f.read()).pendingLeverage?.requestId, 'pending');
      }
      f.flags.onPause = undefined;
      await f.send('settle-leverage', settle);
    }
    const state = await f.read();
    assert.equal(state.pendingLeverage, null);
    assert.deepEqual(state.owned, heldPair);
    assert.equal(f.flags.setCalls, 1);
  }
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
      ...order, terminal: false, status: filled === '0' ? 'OPEN' : 'PARTIALLY_FILLED', filled,
      average: filled === '0' ? null : order.price, at: at + 100 * reads++,
    });
    await f.start();
    await f.tick();
    assert.equal(reads, 3);
    f.restart();
    f.flags.lookup = order => ({ ...order, status: 'CANCELLED', filled, average: filled === '0' ? null : order.price, at: at + 199 });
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

test('CrossEx 私有读取已完成但行情仍在途时不拦结清，丢弃较早空仓后有限重读与新账本对齐', async t => {
  const f = await fixture(t);
  await f.start({ qty: '15' });
  let rereads = 0;
  f.flags.onHistory = async () => { rereads++; };
  f.flags.onMarket = async () => {
    f.flags.onMarket = undefined;
    await new Promise<void>(resolve => setImmediate(resolve));
    await f.tick();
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
      f.flags.hideHistory = true;
      const state = await f.read();
      assert.equal(state.job!.status, during ? 'review' : 'paused');
      assert.equal(Boolean(state.job!.pending), during);
      if (during) {
        assert.equal(state.pendingId, f.orders[0].id);
        assert.equal(state.absentAfter, null);
      }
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
  await assert.rejects(f.send('control', { jobId, action: 'resume', uid: '42', revision: (await f.read()).revision, remaining: '15' }), /剩余股数/);
  await assert.rejects(f.send('control', { jobId, action: 'resume', uid: '43', revision: (await f.read()).revision, remaining: '45' }), /剩余股数/);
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

// Keep signing and parsing on the production client. Only the transport is a fixture.
function privateReads(paths: Record<string, unknown>) {
  return createClient(credentials, async input => {
    const name = new URL(String(input)).pathname.split('/crossex/')[1];
    const value = paths[name];
    if (value === undefined || value instanceof Error) throw new Error('read failed');
    return Response.json(typeof value === 'function' ? await value() : value);
  }, undefined, '42');
}

async function unresolved(t: TestContext) {
  const f = await fixture(t);
  f.flags.unknown = f.flags.missing = f.flags.hideHistory = true;
  await f.start();
  await f.tick();
  const order = f.orders[0], base = f.flags.now;
  const raw = (filled: string, at: number) => ({
    text: order.text, order_id: order.id, user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT',
    state: 'CANCELLED', side: 'BUY', type: 'LIMIT', position_side: 'NONE', reduce_only: 'false',
    time_in_force: 'FOK', qty: order.qty, price: order.price, executed_qty: filled,
    executed_avg_price: filled === '0' ? '0' : '10', update_time: String(base + at),
  });
  const report = (row: object) => {
    f.flags.reads.lookup = privateReads({ ['orders/' + order.id]: row, ['orders/' + order.text]: row }).lookup;
  };
  const trade = (id: string, qty: string, at: number): Trade => ({
    venue: 'GATE', side: 'BUY', orderId: order.id, text: order.text, id, qty, price: '10', at: base + at,
  });
  return { f, raw, report, trade, order, base };
}

test('CrossEx 同号矛盾末次成交的数量和时间跨重启分别保留，正金额缺量禁止后续零成交结清', async t => {
  for (const signal of ['last_executed_qty', 'last_executed_amount', 'last_executed_price']) {
    const { f, raw, report } = await unresolved(t);
    report({ ...raw('0', 200), [signal]: '2' });
    await assert.rejects(f.control('reconcile'));
    const initial = await f.read();
    assert.equal(initial.pendingFill, signal === 'last_executed_qty' ? '2' : '0');
    assert.equal(initial.pendingPositive, true);
    assert.equal(initial.pendingConflict, false);
    report(raw('0', 100));
    f.restart();
    await f.tick();
    assert.ok((await f.read()).job?.pending);
    report(raw('0', 300));
    await assert.rejects(f.control('reconcile'), /不符/);
    report(raw('2', 299));
    await assert.rejects(f.control('reconcile'), /不符/);
    assert.equal((await f.read()).owned.GATE, '0');
    report(raw('2', 301));
    f.a.positions.GATE = '2';
    await assert.rejects(f.control('reconcile'), /残腿/);
    const final = await f.read();
    assert.equal(final.job?.pending, null);
    assert.equal(final.owned.GATE, '2');
    assert.equal(f.orders.length, 1);
  }
});

test('CrossEx 旧回报中更高累计量仍须保留，较新小量不能销账，身份冲突不能污染委托', async t => {
  const { f, raw, report, order } = await unresolved(t);
  report({ ...raw('12', 9999), user_id: '9' });
  await assert.rejects(f.control('reconcile'));
  assert.ok((await f.read()).absentAfter);
  report({ ...raw('12', 9999), side: 'SELL', order_id: '7' });
  await assert.rejects(f.control('reconcile'));
  const conflict = await f.read();
  assert.equal(conflict.pendingId, null);
  assert.equal(conflict.pendingFill, '0');
  assert.equal(conflict.absentAfter, null);
  report({ ...raw('2', 200), state: 'PARTIALLY_FILLED' });
  await assert.rejects(f.control('reconcile'));
  report(raw('3', 100));
  await assert.rejects(f.control('reconcile'), /不符/);
  f.restart();
  report(raw('2', 300));
  await f.tick();
  const held = await f.read();
  assert.equal(held.pendingId, order.id);
  assert.equal(held.pendingFill, '3');
  assert.equal(held.owned.GATE, '0');
  report(raw('3', 301));
  f.a.positions.GATE = '3';
  await assert.rejects(f.control('reconcile'), /残腿/);
  assert.equal((await f.read()).owned.GATE, '3');
});

test('CrossEx 历史或账户单路失败、同页坏行时保留真实原号证据，重启后的查无不能归档', async t => {
  for (const path of ['history_orders', 'history_trades', 'open_orders']) {
    const { f, raw, order, base } = await unresolved(t);
    const partial = { ...raw('2', 100), state: 'PARTIALLY_FILLED' };
    const client = privateReads({
      [path]: [null, path === 'history_trades' ? {
        transaction_id: '991', qty: '2', price: '10', text: order.text, user_id: '42',
        symbol: partial.symbol, order_id: order.id, side: 'BUY', create_time: String(base + 100),
      } : partial],
    });
    f.flags.reads = path === 'open_orders' ? { account: client.account } : { history: client.history };
    const state = await f.read();
    assert.ok(path === 'open_orders' ? state.accountError : state.historyError);
    assert.equal(state.pendingId, order.id);
    assert.equal(state.pendingFill, '2');
    assert.equal(state.owned.GATE, '0');
    f.flags.reads = {};
    f.flags.absent = true;
    f.a.positions = flat();
    f.restart();
    await f.tick(121_000);
    const after = await f.read();
    assert.equal(after.absentAfter, null);
    assert.equal(after.pendingFill, '2');
    await assert.rejects(f.send('control', { action: 'archive-missing', pendingText: order.text, jobId: after.job!.id }), /受理证据/);
  }
});

test('CrossEx 同 UID 换钥保留迟到的同原号证据，旧任务的读取不能污染下一任务', async t => {
  const { f, order } = await unresolved(t);
  let prior!: ReadWatch;
  f.flags.reads.history = async watch => {
    prior = watch!;
    return { orders: [], trades: [] };
  };
  const state = await f.read();
  f.flags.reads = {};
  await f.send('setup', { bindingVersion: state.bindingVersion, credentials: { key: 'replaced', secret: 'secret' } });
  prior.record([{ orderId: order.id, at: order.at, filled: '2' }]);
  assert.equal((await f.read()).pendingFill, '2');
  f.flags.missing = false;
  await assert.rejects(f.control('reconcile'), /残腿/);
  f.a.positions = flat();
  f.flags.now += 11_000;
  await f.control('handoff');
  f.flags.missing = true;
  await f.start();
  await f.tick();
  prior.record([{ orderId: order.id, at: f.flags.now, filled: '12' }]);
  assert.equal((await f.read()).pendingFill, '0');
  assert.ok((await f.read()).absentAfter);
});

test('CrossEx 同一未决逐笔成交跨窗口与重启去重累加，累计字段取大值，早于明细的终态被拒', async t => {
  const { f, trade, raw, report } = await unresolved(t);
  f.flags.trades = [trade('1', '2', 100)];
  assert.equal((await f.read()).pendingFill, '2');
  f.restart();
  await f.tick();
  f.flags.trades = [trade('2', '3', 300)];
  assert.equal((await f.read()).pendingFill, '5');
  f.flags.trades = [trade('1', '2', 100), trade('2', '3', 300)];
  assert.equal((await f.read()).pendingFill, '5');
  f.flags.trades = [];
  report(raw('6', 299));
  await assert.rejects(f.control('reconcile'), /不符/);
  assert.equal((await f.read()).pendingFill, '6');
  report(raw('5', 400));
  await assert.rejects(f.control('reconcile'), /不符/);
  report(raw('6', 401));
  f.a.positions.GATE = '6';
  await assert.rejects(f.control('reconcile'), /残腿/);
  assert.equal((await f.read()).owned.GATE, '6');
});

test('CrossEx 同一成交号矛盾、逐笔合计或末次数量超过委托时禁止结清，不显示超委托的下限', async t => {
  for (const mode of ['qty', 'price', 'time', 'excess', 'last']) {
    const { f, trade, raw, report, order } = await unresolved(t);
    if (mode === 'last') {
      report({ ...raw('0', 200), last_executed_qty: '16' });
      await assert.rejects(f.control('reconcile'));
    } else {
      f.flags.trades = [trade('1', '10', 100)];
      await f.read();
      f.flags.trades = [mode === 'qty' ? trade('1', '11', 100)
        : mode === 'time' ? trade('1', '10', 101) : mode === 'excess' ? trade('2', '6', 200)
          : { ...trade('1', '10', 100), price: '9.99' }];
      await f.read();
    }
    f.flags.trades = [];
    report(raw(order.qty, 500));
    f.restart();
    await f.tick();
    const held = await f.read();
    assert.equal(held.pendingConflict, true, mode);
    assert.ok(held.job?.pending);
    assert.ok(Number(held.pendingFill) <= Number(order.qty));
    assert.equal(held.owned.GATE, '0');
    assert.equal(held.absentAfter, null);
  }
});

test('CrossEx 归档双读后至受理前出现反证，同步复核保留未决委托', async t => {
  const { f, order } = await unresolved(t);
  f.a.positions = flat();
  f.flags.absent = true;
  f.flags.now += 121_000;
  f.flags.onProof = watch => {
    if (f.flags.proofCount === 2) f.flags.writer = () => {
      f.flags.writer = undefined;
      watch!.record([{ orderId: order.id, filled: '2' }]);
    };
  };
  const { job } = await f.read();
  await assert.rejects(f.send('control', {
    jobId: job!.id, action: 'archive-missing', pendingText: order.text,
  }), /归档前出现新证据/);
  const after = await f.read();
  assert.equal(after.job?.pending?.text, order.text);
  assert.equal(after.pendingFill, '2');
  assert.equal(after.absentAfter, null);
});

test('CrossEx 读到成交时写锁未释放，恢复前不得归档或结清，恢复后先保存证据且重启不丢', async t => {
  for (const interrupt of [false, true]) {
    const { f, order, trade, raw, report } = await unresolved(t);
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    f.a.positions = flat();
    f.flags.absent = true;
    f.flags.now += 121_000;
    const { job } = await f.read();
    const archive = () => f.send('control', { action: 'archive-missing', jobId: job!.id, pendingText: order.text });
    try {
      db.exec('BEGIN IMMEDIATE');
      f.flags.trades = [trade('99', '2', 100)];
      const locked = await f.read();
      assert.equal(locked.pendingFill, '2');
      assert.match(locked.notice!, /暂不可写/);
      assert.equal(locked.absentAfter, null);
      f.flags.trades = [trade('100', '1', 101)];
      assert.equal((await f.read()).pendingFill, '3');
    } finally {
      db.exec('ROLLBACK');
      db.close();
    }
    f.flags.trades = [];
    await assert.rejects(archive(), /账本故障/);
    await assert.rejects(f.control('reconcile'), /账本故障/);
    if (interrupt) f.restart();
    await f.tick();
    const restored = await f.read();
    assert.equal(restored.job?.status, 'review');
    assert.equal(restored.absentAfter, null);
    if (interrupt) assert.equal(restored.pendingConflict, true);
    else assert.equal(restored.pendingFill, '3');
    f.restart();
    report(raw('0', 500));
    await f.tick();
    assert.ok((await f.read()).job?.pending);
    await assert.rejects(archive(), /受理证据/);
    assert.equal(f.orders.length, 1);
  }
});

test('CrossEx POST 在途已见成交时，迟到的拒绝或另一受理编号不能覆盖原号或清除未决', async t => {
  for (const reject of [true, false]) {
    const f = await fixture(t);
    f.flags.gateFill = '2';
    f.flags.onPlace = async () => {
      f.orders[0].id = '11';
      const during = await f.read();
      assert.equal(during.pendingId, '11');
      assert.equal(during.pendingFill, '2');
      f.flags.hideHistory = true;
      if (reject) throw new OrderRejected('迟到拒绝');
      f.orders[0].id = '22';
    };
    await f.start();
    await f.tick();
    f.flags.missing = true;
    f.restart();
    await f.tick();
    const state = await f.read();
    assert.equal(state.job?.status, 'review');
    assert.equal(state.job?.pending?.text, f.orders[0].text);
    assert.equal(state.pendingId, '11');
    assert.equal(state.pendingFill, '2');
    assert.equal(state.owned.GATE, '0');
    assert.equal(state.absentAfter, null);
    assert.equal(f.orders.length, 1);
  }
});

test('CrossEx 继续执行绑定确切暂停代次，同毫秒再暂停后原号重放仅查回执，迟到新号不能重新授权', async t => {
  const f = await fixture(t);
  const { jobId } = await f.start();
  await f.control('pause');
  const original = await f.read();
  const resume = { action: 'resume', jobId, revision: original.revision, uid: '42', remaining: '45' };
  const accepted = await f.send('control', resume, 'accepted-resume');
  await f.control('pause');
  const paused = await f.read();
  assert.equal(paused.job!.updatedAt, original.job!.updatedAt);
  assert.notEqual(paused.revision, original.revision);
  assert.deepEqual(await f.send('control', resume, 'accepted-resume'), accepted);
  f.flags.now += 10_000;
  await assert.rejects(f.send('control', resume, 'late-resume'), /暂停后任务已变化/);
  assert.equal(f.service.status('control', 'late-resume', subject).state, 'rejected');
  await f.tick();
  const after = await f.read();
  assert.equal(after.job?.status, 'paused');
  assert.equal(after.job?.validUntil, paused.job?.validUntil);
  assert.equal(f.orders.length, 0);
  await f.control('resume');
  assert.equal((await f.read()).job!.status, 'running');
});

test('CrossEx 登录会话隔离原号，摘要稳定且不含原会话，失效表单不能在新登录写入或封存', async t => {
  const f = await fixture(t);
  const first = await f.service.state('BINANCE', subject);
  const second = await f.service.state('BINANCE', 'login-b');
  assert.notEqual(first.sessionScope, second.sessionScope);
  assert.equal(first.sessionScope, (await f.service.state('OKX', subject)).sessionScope);
  assert.match(first.sessionScope, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(first).includes(subject));
  const seal = { operation: 'setup', requestId: 'older', confirm: true, sessionScope: first.sessionScope };
  assert.throws(() => f.service.seal(seal, 'login-b'), /会话已变化/);
  const body = { confirm: true, requestId: 'older', credentials: null, bindingVersion: first.bindingVersion, sessionScope: first.sessionScope };
  await assert.rejects(f.service.command('setup', body, 'login-b'), /会话已变化/);
  assert.equal(f.service.status('setup', 'older', 'login-b').state, 'unknown');
  assert.equal((await f.read()).configured, true);
  await f.send('setup', body, 'older');
  assert.equal(f.service.status('setup', 'older', subject).state, 'accepted');
  assert.equal(f.service.status('setup', 'older', 'login-b').state, 'unknown');
});

test('CrossEx POST 未回号且同页同原号出现两个候选委托号，不取错量，不因其一撤单解除未决', async t => {
  const { f, order, base, report, raw } = await unresolved(t);
  const history_trades = ['1234', '5678'].map((order_id, i) => ({
    text: order.text, user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id,
    transaction_id: String(i + 1), create_time: String(base + i), price: '10', qty: '0.1',
  }));
  f.flags.reads.history = privateReads({ history_orders: [], history_trades }).history;
  const before = await f.read();
  assert.equal(before.pendingConflict, true);
  assert.equal(before.pendingPositive, true);
  assert.equal(before.pendingId, null);
  assert.equal(before.pendingFill, '0');
  f.flags.reads = {};
  f.a.positions = flat();
  report({ ...raw('0', 200), order_id: '1234' });
  f.restart();
  await f.tick();
  const after = await f.read();
  assert.equal(after.pendingConflict, true);
  assert.equal(after.job?.pending?.text, order.text);
  assert.equal(after.job?.status, 'review');
  assert.equal(after.absentAfter, null);
  assert.equal(after.owned.GATE, '0');
  assert.equal(f.orders.length, 1);
});

function exchangeFill(order: Order, transaction_id: string, qty: string, order_id = order.id) {
  return {
    transaction_id, qty, order_id, user_id: '42', text: order.text, side: order.side, price: order.price,
    symbol: order.venue + '_FUTURE_KORU_USDT', create_time: String(order.at),
  };
}
const immediate = () => new Promise<void>(resolve => setImmediate(resolve));
function signal() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test('CrossEx 原始或已解析的同单成交超量、买卖越价均保留冲突，先正常后矛盾不能用较小终态解锁', async t => {
  for (const raw of [false, true]) for (const mode of ['over', 'buy', 'sell', 'repeat']) {
    const f = await fixture(t);
    f.flags.hideHistory = true;
    f.flags.onPlace = async () => {
      if (mode !== 'sell' || f.orders.length === 2) f.flags.unknown = f.flags.missing = true;
    };
    await f.start();
    await f.tick();
    const order = f.orders.at(-1)!;
    const apply = (qty: string, price: string) => {
      if (raw) f.flags.reads.history = privateReads({
        history_trades: [{ ...exchangeFill(order, '7', qty), price }], history_orders: [],
      }).history;
      else f.flags.trades = [{
        venue: order.venue, id: '7', orderId: order.id, text: order.text, side: order.side, qty, price, at: order.at,
      }];
    };
    if (mode === 'repeat') {
      apply('2', order.price);
      assert.equal((await f.read()).pendingFill, '2');
    }
    apply(mode === 'buy' || mode === 'sell' ? '1' : '16', mode === 'buy' ? '10.01' : mode === 'sell' ? '9.99' : order.price);
    const seen = await f.read();
    assert.equal(seen.pendingConflict, true, mode);
    assert.equal(seen.pendingPositive, true);
    const filled = mode === 'repeat' ? '2' : '0';
    assert.equal(seen.pendingFill, filled);
    f.flags.reads = {};
    f.flags.trades = [];
    f.flags.missing = false;
    f.flags.lookup = o => ({ ...o, filled, status: 'CANCELLED', at: f.flags.now });
    f.restart();
    await f.tick();
    const held = await f.read();
    assert.equal(held.job?.status, 'review');
    assert.equal(held.job?.pending?.text, order.text);
    assert.equal(held.absentAfter, null);
    assert.equal(held.owned[order.venue], '0');
  }
});

test('CrossEx 同页坏行和空原号不遮蔽仅凭订单号关联的成交，顺序不改合计和时间下限', async t => {
  for (const reverse of [false, true]) for (const raw of [false, true]) {
    const { f, order, trade } = await unresolved(t);
    const text = reverse ? '' : undefined;
    const both = [exchangeFill(order, '1', '2'), { ...exchangeFill(order, '2', '3'), text }];
    if (raw) f.flags.reads.history = privateReads({
      history_orders: [], history_trades: [null, ...(reverse ? both : both.reverse())],
    }).history;
    else {
      f.flags.trades = [trade('1', '2', 0), { ...trade('2', '3', 1), text }];
      if (!reverse) f.flags.trades.reverse();
    }
    const seen = await f.read();
    if (raw) assert.ok(seen.historyError);
    assert.equal(seen.pendingId, order.id);
    assert.equal(seen.pendingFill, '5');
    assert.equal(seen.pendingConflict, false);
  }
});

test('CrossEx 同批异路先成交后订单或先订单后成交，坏行、兄弟失败仍关联，可信双编号不先到先占', async t => {
  for (const lateOrders of [false, true]) for (const conflict of [false, true]) {
    const { f, order, raw } = await unresolved(t);
    const orders = async () => {
      if (lateOrders) await immediate();
      return [null, { ...raw('0', 0), order_id: '11' }];
    };
    const fills = async () => {
      if (!lateOrders) await immediate();
      return [null, {
        ...exchangeFill(order, '9', '2', conflict ? '22' : '11'), text: conflict ? order.text : '',
      }];
    };
    const api = privateReads({ open_orders: orders, history_trades: fills });
    f.flags.reads = { account: api.account, history: api.history };
    const state = await f.read();
    assert.ok(state.historyError && state.accountError);
    assert.equal(state.pendingId, conflict ? null : '11');
    assert.equal(state.pendingFill, conflict ? '0' : '2');
    assert.equal(state.pendingPositive, true);
    assert.equal(state.pendingConflict, conflict);
    f.flags.reads = {};
    f.flags.missing = false;
    f.flags.lookup = o => ({ ...o, id: '11', filled: '0', at: f.flags.now, status: 'CANCELLED' });
    f.restart();
    await f.tick();
    assert.ok((await f.read()).job?.pending);
  }
});

test('CrossEx 同批跨接口有可信原号时，异方向、场所和已绑定的其他编号只能阻止查无', async t => {
  const { f, raw, order } = await unresolved(t);
  f.flags.reads.history = privateReads({
    history_orders: [{ ...raw('0', 1), order_id: '11' }],
    history_trades: [{ ...exchangeFill(order, '1', '2', '11'), text: undefined },
      { ...exchangeFill(order, '2', '12', '22'), side: 'SELL' },
      { ...exchangeFill(order, '3', '14', '33'), symbol: 'OKX_FUTURE_KORU_USDT' }],
  }).history;
  assert.equal((await f.read()).pendingFill, '2');
  f.flags.reads.history = privateReads({ history_orders: [], history_trades: [exchangeFill(order, '4', '13', '22')] }).history;
  const state = await f.read();
  assert.equal(state.pendingId, '11');
  assert.equal(state.pendingFill, '2');
  assert.equal(state.pendingConflict, false);
  assert.equal(state.absentAfter, null);
});

test('CrossEx 私有读取开始时尚无未决，派发后迟到的同任务原始或已解析成交仍阻止归档', async t => {
  for (const raw of [false, true]) {
    const f = await fixture(t);
    f.flags.unknown = f.flags.hideHistory = f.flags.missing = true;
    await f.start();
    const entered = signal(), release = signal();
    const wait = async () => { entered.release(); await release.ready; };
    if (raw) f.flags.reads.history = privateReads({ history_trades: async () => {
      await wait();
      return [null, exchangeFill(f.orders[0], '1', '2')];
    } }).history;
    else f.flags.reads.history = async () => {
      await wait();
      const o = f.orders[0];
      return { orders: [], trades: [{ id: '1', orderId: o.id, text: o.text, venue: o.venue, side: o.side, qty: '2', price: o.price, at: o.at }] };
    };
    const read = f.read();
    await entered.ready;
    await f.tick();
    f.flags.reads = {};
    release.release();
    const state = await read;
    assert.equal(state.pendingFill, '2');
    assert.equal(state.pendingId, f.orders[0].id);
    f.flags.absent = true;
    f.a.positions = flat();
    f.restart();
    await f.tick(121_000);
    await assert.rejects(f.send('control', {
      action: 'archive-missing', pendingText: f.orders[0].text, jobId: state.job!.id,
    }), /受理证据/);
    assert.equal((await f.read()).pendingFill, '2');
  }
});

test('CrossEx 终态和明确拒绝等待同任务既有读取后同步核对，等待期间可停发且不追新轮询', async t => {
  for (const reject of [false, true]) {
    const f = await fixture(t);
    const { jobId } = await f.start();
    const entered = signal(), release = signal(), placed = signal();
    let reads = 0;
    f.flags.reads.history = async () => {
      reads++;
      entered.release();
      await release.ready;
      return { orders: [{ ...f.orders[0], filled: '2' }], trades: [] };
    };
    f.flags.onPlace = async () => {
      placed.release();
      if (reject) throw new OrderRejected('明确拒绝');
    };
    f.flags.lookup = o => ({ ...o, status: 'CANCELLED', filled: '0', average: null });
    const read = f.read();
    await entered.ready;
    const execution = f.tick();
    await placed.ready;
    await immediate();
    const attempt = await f.read();
    assert.equal(reads, 1);
    assert.ok(attempt.accountError);
    assert.ok(attempt.job?.pending);
    await f.send('control', { jobId, action: reject ? 'pause' : 'stop' });
    f.flags.hideHistory = true;
    f.flags.reads = {};
    release.release();
    await Promise.all([execution, read]);
    const held = await f.read();
    assert.equal(held.job?.status, 'review');
    assert.equal(held.pendingFill, '2');
    assert.ok(held.job?.pending);
    assert.equal(f.orders.length, 1);
  }
});

test('CrossEx 归档完成双读后仍等既有私有请求，迟到的唯一成交阻止归档', async t => {
  const { f, order, trade } = await unresolved(t);
  f.a.positions = flat();
  f.flags.absent = true;
  f.flags.now += 121_000;
  const { job } = await f.read();
  const entered = signal(), release = signal(), checked = signal();
  f.flags.reads.history = async () => {
    entered.release();
    await release.ready;
    return { orders: [], trades: [trade('81', '2', 0)] };
  };
  const previous = f.read();
  await entered.ready;
  f.flags.onProof = () => { if (f.flags.proofCount === 2) checked.release(); };
  const archive = f.send('control', { jobId: job!.id, action: 'archive-missing', pendingText: order.text });
  await checked.ready;
  await immediate();
  f.flags.reads = {};
  release.release();
  await assert.rejects(archive, /归档前出现新证据/);
  await previous;
  const after = await f.read();
  assert.equal(after.pendingFill, '2');
  assert.equal(after.job?.pending?.text, order.text);
});

test('CrossEx 1.32 秒的普通私有历史读取仍可双腿全成，真实零成交与明确拒绝均可正常结束', async t => {
  for (const mode of ['full', 'zero', 'refused']) {
    const f = await fixture(t);
    const entered = signal();
    if (mode !== 'full') f.flags.gateFill = '0';
    if (mode === 'refused') f.flags.onPlace = async () => { throw new OrderRejected('明确拒绝'); };
    await f.start({ qty: '15' });
    f.flags.hideHistory = true;
    f.flags.reads.history = privateReads({
      history_orders: async () => {
        entered.release();
        if (mode === 'full') await new Promise(resolve => setTimeout(resolve, 1320));
        else await immediate();
        return [];
      }, history_trades: [],
    }).history;
    const read = f.read();
    await entered.ready;
    f.flags.reads = {};
    await Promise.all([read, f.tick()]);
    const state = await f.read();
    assert.equal(state.job?.pending, null);
    if (mode === 'refused') {
      assert.equal(state.job?.status, 'review');
      await f.control('reconcile');
    }
    assert.equal((await f.read()).job?.status, mode === 'full' ? 'completed' : 'paused');
    assert.equal(f.orders.length, mode === 'full' ? 2 : 1);
  }
});

test('CrossEx 页面私有读取始终未返回时有界退出，保留未决委托不发第二腿', { timeout: 12000 }, async t => {
  const f = await fixture(t);
  await f.start({ qty: '15' });
  const entered = signal(), release = signal();
  f.flags.onHistory = async () => { entered.release(); await release.ready; };
  const read = f.read();
  await entered.ready;
  f.flags.onHistory = undefined;
  const started = Date.now();
  try {
    await f.tick();
    assert.ok(Date.now() - started < 10000);
    const state = await f.read();
    assert.equal(state.job?.status, 'review');
    assert.ok(state.job?.pending);
    assert.match(state.job!.message, /私有读取尚未结束/);
    assert.equal(f.orders.length, 1);
  } finally {
    release.release();
    await read;
  }
});

test('CrossEx 已收到原始挂单和历史时，慢余额请求不延迟当前批次结清', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.start({ qty: '15' });
  const entered = signal(), release = signal();
  const slow = privateReads({
    open_orders: [], history_orders: [], history_trades: [], positions: [], 'positions/leverage': {},
    accounts: async () => { entered.release(); await release.ready; return {}; },
  });
  f.flags.reads = { account: slow.account, history: slow.history };
  const reading = f.read();
  await entered.ready;
  f.flags.reads = {};
  try {
    await f.tick();
    assert.equal(f.orders.length, 2);
    assert.equal((await f.read()).job?.status, 'completed');
  } finally {
    release.release();
    await reading;
  }
});

test('CrossEx 已采集原始列表不再用缺失身份字段的解析结果认单，纯解析适配器仍独立取证', async t => {
  for (const rawLists of [true, false]) {
    const { f, raw, trade, order } = await unresolved(t);
    const valid = { ...raw('0', 100), order_id: '11' };
    const alien = { ...valid, order_id: '22', time_in_force: 'IOC' };
    const ignored = { ...exchangeFill(order, '91', '8', '33'), reduce_only: 'true' };
    const observed = { ...exchangeFill(order, '92', '9', '44'), position_side: 'LONG' };
    if (rawLists) {
      const api = privateReads({
        accounts: { user_id: '42', account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', margin_balance: '1000',
          available_margin: '1000', initial_margin: '0', maintenance_margin: '0', initial_margin_rate: '0', maintenance_margin_rate: '0' },
        positions: [], 'positions/leverage': { GATE_FUTURE_KORU_USDT: '25', BINANCE_FUTURE_KORU_USDT: '20', OKX_FUTURE_KORU_USDT: '12' },
        open_orders: [{ ...alien, state: 'OPEN', order_id: '55' }],
        history_orders: [alien, valid], history_trades: [ignored, observed, exchangeFill(order, '93', '2', '11')],
      });
      f.flags.reads = { account: api.account, history: api.history };
    } else {
      f.flags.reads.history = async () => ({
        orders: [{ ...order, id: '11', status: 'CANCELLED', filled: '0', average: null }],
        trades: [{ ...trade('93', '2', 0), orderId: '11', text: '' }],
      });
    }
    const state = await f.read();
    assert.equal(state.historyError, null);
    assert.equal(state.accountError, null);
    assert.equal(state.pendingConflict, false);
    assert.equal(state.pendingId, '11');
    assert.equal(state.pendingFill, '2');
  }
});

test('CrossEx 归档双读虽成功，等私有读取后第二份空仓已过期或时间倒退仍保留原号', async t => {
  for (const delay of [4800, -1251]) {
    const { f, order } = await unresolved(t);
    f.a.positions = flat();
    f.flags.absent = true;
    f.flags.now += 121_000;
    const { job } = await f.read();
    const entered = signal(), release = signal(), checked = signal();
    f.flags.reads.history = async () => {
      entered.release();
      await release.ready;
      return { orders: [], trades: [] };
    };
    const reading = f.read();
    await entered.ready;
    f.flags.onProof = () => {
      if (f.flags.proofCount === 2) {
        f.flags.now += 1250;
        f.flags.accountAge = 1250;
        checked.release();
      }
    };
    const archive = f.send('control', { jobId: job!.id, action: 'archive-missing', pendingText: order.text });
    await checked.ready;
    await immediate();
    f.flags.now += delay;
    f.flags.reads = {};
    release.release();
    await assert.rejects(archive, /空仓读数/);
    await reading;
    assert.equal((await f.read()).job?.pending?.text, order.text);
  }
});

test('CrossEx 未回齐的匹配读取跨重启保留约束，另一完整读取不能提前解除，无关记录不影响查无', async t => {
  for (const mode of ['ambiguous', 'linked', 'overlap', 'unrelated']) {
    const { f, order, trade, raw } = await unresolved(t);
    const arrived = signal();
    f.flags.reads.account = () => new Promise<never>(() => {});
    f.flags.reads.history = privateReads({
      history_orders: [],
      history_trades: () => {
        arrived.release();
        return mode === 'unrelated' ? [{ ...exchangeFill(order, '1', '2', '11'), text: 'other' }]
          : [exchangeFill(order, '1', '2', '11'), mode === 'ambiguous' ? exchangeFill(order, '2', '3', '22')
            : { ...exchangeFill(order, '2', '3', '11'), text: '' }];
      },
    }).history;
    // Simulated process interruption: the old read never returns or runs its finalizer.
    void f.read();
    await arrived.ready;
    await immediate();
    f.flags.reads = {};
    if (mode === 'overlap') {
      f.flags.trades = [{ ...trade('9', '0.5', 0), orderId: '11' }];
      await f.read();
      f.flags.trades = [];
    }
    f.restart();
    if (mode === 'unrelated') {
      assert.ok((await f.read()).absentAfter);
      continue;
    }
    const lower = { ...raw('1', 100), order_id: '11' };
    f.flags.reads.lookup = privateReads({ 'orders/11': lower, ['orders/' + order.text]: lower }).lookup;
    f.a.positions.GATE = '1';
    await f.tick();
    const state = await f.read();
    assert.equal(state.pendingConflict, true, mode);
    assert.equal(state.job?.pending?.text, order.text);
    assert.equal(state.owned.GATE, '0');
    assert.equal(state.absentAfter, null);
  }
});

for (const source of ['history', 'POST', 'unrelated']) {
  test('CrossEx 首次绑定订单号同步核对其他在途读取的无原号成交，重启不丢下限 ' + source, async t => {
    const f = await fixture(t);
    f.flags.missing = f.flags.hideHistory = true;
    f.flags.unknown = source !== 'POST';
    f.flags.onPlace = async () => {
      const order = f.orders[0], arrived = signal();
      order.id = '11';
      // A returns fills before the order ID is known. Its sibling never returns before restart.
      const early = exchangeFill(order, '101', '3', source === 'unrelated' ? '99' : '11');
      f.flags.reads.account = () => new Promise<never>(() => {});
      f.flags.reads.history = privateReads({
        history_orders: [],
        history_trades: () => {
          arrived.release();
          return [{ ...early, text: source === 'POST' ? undefined : '' },
            { ...exchangeFill(order, '103', '5'), text: '', user_id: '77' }];
        },
      }).history;
      void f.read();
      if (source === 'history') void f.read(); // overlapping copies of transaction 101
      await arrived.ready;
      await immediate();
      f.flags.reads = {};
    };
    await f.start();
    await f.tick();
    const order = f.orders[0];
    if (source !== 'POST') {
      f.flags.reads.history = privateReads({ history_orders: [], history_trades: [exchangeFill(order, '102', '1')] }).history;
    }
    const bound = await f.read();
    assert.equal(bound.pendingId, '11');
    assert.equal(bound.pendingFill, source === 'POST' ? '3' : source === 'history' ? '4' : '1');
    f.flags.reads = {};
    f.flags.missing = false;
    f.flags.lookup = o => ({ ...o, filled: '1', status: 'CANCELLED', at: f.flags.now });
    f.a.positions.GATE = '1';
    f.restart();
    await f.tick();
    const state = await f.read();
    assert.equal(state.pendingConflict, false);
    assert.equal(state.pendingFill, source === 'unrelated' ? '0' : bound.pendingFill);
    assert.equal(state.job?.pending?.text, source === 'unrelated' ? undefined : order.text);
    assert.equal(state.owned.GATE, source === 'unrelated' ? '1' : '0');
    assert.equal(f.orders.length, 1);
  });
}
