// CrossEx 任务遇到熔断：做完当前批次和对冲后暂停，残腿恢复与平仓照常，解除后不自行续批。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { OrderRejected } from '../src/crossex/client.ts';
import { D } from '../src/crossex/guards.ts';
import { flat } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { PAIR_PRESETS } from '../src/crossex/pair.ts';
import { openCrossEx, type CrossExL205CheckInput, type Operation } from '../src/crossex/service.ts';
import type { Account, Intent, LegacyVenue, Order, Plan, Venue } from '../src/crossex/types.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';
import type { OpenGate } from '../src/service/loss-breaker.ts';
import { koruPositionHistory, mockCrossExClock, withPositionEvidence } from './crossex-positions-fixture.ts';
import { makeTempDir } from './helpers/temp-dir.ts';

const OPEN = { code: 'loss_breaker_open', message: '当日亏损熔断已触发，已暂停新开仓' } as const;
// CrossEx 命令入口把所有拒绝统一记为 precondition_failed，只保留原因文本。
const refused = (error: unknown) => error instanceof ContractError && error.status === 409 && error.message === OPEN.message;
const REFUSED = new OrderRejected('交易所拒绝');
const plan: Plan = {
  action: 'open', short: 'BINANCE', qty: '45', slice: '15', intervalSec: 5,
  spreadBps: '-50', slippageBps: '5', capital: '100000', gateLeverage: '10', shortLeverage: '10', feeBps: '5', dividend: '0',
};

function executorDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE jobs (id TEXT PRIMARY KEY, final INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
    CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
  `);
  return db;
}

async function fixture(t: TestContext) {
  const dir = makeTempDir('tp-breaker-cx-');
  const positions = koruPositionHistory();
  const a: Account = {
    uid: '42', at: 0, available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' }, openBlocked: null,
  };
  const orders: Order[] = [], notices: string[] = [], keys = new Set<string>(), checks: CrossExL205CheckInput[] = [];
  const flags = {
    now: Date.now(), shortBid: '10.01', block: null as ReturnType<OpenGate>,
    place: (_: Intent): string | Error | undefined => undefined,
    onPlaced: (_: Order) => {},
  };
  mockCrossExClock(t, () => flags.now);
  const quote = (venue: Venue): Quote => {
    const bid = venue === 'GATE' ? '9.99' : flags.shortBid, ask = venue === 'GATE' ? '10' : '10.02';
    return {
      venue, at: flags.now, bid, ask, bids: [[bid, '10000']], asks: [[ask, '10000']],
      mark: '10', markAt: flags.now, capacity: null, capacityAt: flags.now, capacityError: null,
      funding: '0', nextFunding: flags.now + 90000, ruleAt: flags.now, error: null,
      rule: { supportRpi: true, min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    };
  };
  const db = executorDb();
  const l205 = wireL205Arbiter({
    executorDb: () => db, oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => undefined, apyx: () => undefined,
    exdivArb: () => undefined, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
  }, { dir, now: () => flags.now, log() {}, openGate: () => flags.block });
  const service = openCrossEx({
    dir, now: () => flags.now, assertWriter() {},
    async pause(ms) { flags.now += ms; },
    holdLocks: async () => ({ release() {} }),
    market: { async read(short) { return { gate: quote('GATE'), short: quote(short) }; } },
    checkL205(input) { checks.push(input); return l205.crossExCheck(input); },
    notifyOnce: (key, text) => { if (!keys.has(key)) { keys.add(key); notices.push(text); } },
    clientFactory: (_credentials, _fetch, guard) => ({
      async account() {
        return positions.read(structuredClone({ ...a, at: flags.now }));
      },
      async history() { return { orders: [], trades: [] }; },
      async subscribe() { return () => {}; },
      async place(intent) {
        guard!();
        const outcome = flags.place(intent);
        if (outcome instanceof Error) throw outcome;
        const filled = outcome ?? intent.qty;
        const order: Order = { ...intent, id: String(orders.length + 1), at: flags.now, terminal: true, filled,
          average: filled === '0' ? null : intent.price || flags.shortBid, status: filled === intent.qty ? 'FILLED' : 'CANCELLED' };
        orders.push(order);
        const v = intent.venue as LegacyVenue;
        const before = a.positions[v];
        a.positions[v] = new D(before).plus(new D(filled).times(intent.side === 'BUY' ? 1 : -1)).toFixed();
        positions.fill(v, before, a.positions[v], order.at);
        flags.onPlaced(order);
        return order.id;
      },
      async lookup(intent) { return orders.find(o => o.text === intent.text) ?? null; },
      async cancel() { assert.fail('不应撤单'); },
      async proveMissing() { assert.fail('不应归档'); },
      async setLeverage() { assert.fail('不应调杠杆'); },
    }),
  });
  t.after(() => { service.close(); l205.close(); db.close(); });
  const command = (op: Operation, params: object) => service.command(op, { requestId: randomUUID(), confirm: true, ...params }, 'session');
  const state = () => service.state('BINANCE');
  await command('setup', { bindingVersion: (await state()).bindingVersion, credentials: { key: 'fictional-key', secret: 'fictional-secret' } });
  const job = async () => (await state()).job!;
  return {
    a, flags, orders, notices, checks, service, command, state, job,
    async start(changes: Partial<Plan> = {}) {
      const view = await service.preview({ ...plan, ...changes }, 'session');
      return command('start', { previewId: view.previewId, ...(changes.mode ? { mode: changes.mode } : {}) });
    },
    async resume() {
      const { revision, job: current } = await state();
      return command('control', { jobId: current!.id, action: 'resume', uid: '42', revision,
        remaining: new D(current!.plan.qty).minus(current!.done).toFixed(), ...(current!.plan.mode ? { mode: current!.plan.mode } : {}) });
    },
    async run(seconds: number, until?: () => Promise<boolean>) {
      for (let i = 0; i < seconds; i++) {
        flags.now += 1000;
        await service.tick();
        if (await until?.()) return;
      }
      if (until) assert.fail('未在时限内到达预期状态：' + JSON.stringify(await job()));
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const status = (f: Fixture, value: string) => async () => (await f.job()).status === value;
const firstLegs = (f: Fixture) => f.orders.filter(o => o.venue === 'GATE' && !o.reduceOnly).length;

for (const mode of ['fok', 'rpi'] as const) {
  test(`${mode} 分批开仓首腿成交后触发熔断：本批对冲做完，下一批首腿不发并转暂停，不反复恢复`, async t => {
    const f = await fixture(t);
    f.flags.onPlaced = o => { if (o.venue === 'GATE') f.flags.block = OPEN; };
    await f.start({ mode });
    await f.run(60, async () => (await f.job()).status === 'paused' && !(await f.job()).autoResume);
    assert.deepEqual(f.a.positions, { GATE: '15', BINANCE: '-15', OKX: '0' }, '本批两腿配平');
    assert.equal(firstLegs(f), 1);
    const paused = await f.job();
    assert.equal(paused.done, '15');
    assert.match(paused.message, /当日亏损熔断/);

    const { length } = f.orders, noticed = f.notices.length, checks = f.checks.length;
    await f.run(600);
    // 任务确认、状态转暂停、熔断终止自动恢复是三个不同事件，分别只报一次。
    assert.equal(noticed, 3);
    assert.match(f.notices[0]!, /^【CrossEx 开仓】已确认/);
    assert.match(f.notices[1]!, /^【CrossEx 开仓】已暂停/);
    assert.match(f.notices[2]!, /^【CrossEx 分批任务】当日亏损熔断.*已停止自动恢复/);
    assert.equal(f.notices.filter(text => text.includes('当日亏损熔断')).length, 1);
    assert.deepEqual([f.orders.length, f.notices.length, f.checks.length], [length, noticed, checks], '熔断期间不反复恢复、不刷通知');
    await assert.rejects(f.resume(), refused);

    f.flags.block = null;
    await f.run(300);
    assert.equal(f.orders.length, length, '解除后不自行续批，须人工继续');
    f.flags.onPlaced = () => {};
    await f.resume();
    await f.run(120, status(f, 'completed'));
    assert.deepEqual(f.a.positions, { GATE: '45', BINANCE: '-45', OKX: '0' });
  });

  test(`${mode} 对冲被拒留下残腿时熔断不挡自动补齐，配平后才暂停`, async t => {
    const f = await fixture(t);
    let failures = 0;
    f.flags.onPlaced = o => { if (o.venue === 'GATE') f.flags.block = OPEN; };
    f.flags.place = i => i.venue === 'BINANCE' && !failures++ ? (mode === 'rpi' ? '0' : REFUSED) : undefined;
    await f.start({ mode });
    await f.run(120, async () => (await f.job()).status === 'paused' && !(await f.job()).autoResume);
    assert.deepEqual(f.a.positions, { GATE: '15', BINANCE: '-15', OKX: '0' });
    const repair = f.orders.filter(o => o.text.startsWith('koru-bh-'));
    assert.deepEqual(repair.map(o => [o.venue, o.side, o.qty, o.reduceOnly]), [['BINANCE', 'SELL', '15', false]], '补缺腿，不用减仓代替');
    assert.equal(firstLegs(f), 1);
    assert.match((await f.job()).message, /当日亏损熔断/);
    assert.ok(f.checks.some(c => c.purpose === 'hedge' && c.reserve === true));
  });
}

test('等价差补对冲和手动一键平衡在熔断期间照常', async t => {
  const f = await fixture(t);
  f.flags.onPlaced = o => { if (o.venue === 'GATE') { f.flags.block = OPEN; f.flags.shortBid = '9.5'; } };
  await f.start({ spreadBps: '0' });
  await f.service.tick();
  assert.ok((await f.job()).pendingHedge);
  await f.command('control', { jobId: (await f.job()).id, action: 'pause' });
  const paused = await f.state();
  await f.command('control', { jobId: paused.job!.id, action: 'resume-hedge', uid: '42', residualQty: '15', revision: paused.revision, mode: 'fok' });
  f.flags.shortBid = '10.01';
  await f.run(60, async () => f.a.positions.BINANCE === '-15');
  assert.equal(firstLegs(f), 1);

  const m = await fixture(t);
  m.flags.onPlaced = o => { if (o.venue === 'GATE') { m.flags.block = OPEN; m.flags.shortBid = '9.5'; } };
  await m.start({ spreadBps: '0' });
  await m.service.tick();
  await m.command('control', { jobId: (await m.job()).id, action: 'pause' });
  m.flags.shortBid = '10.01';
  const view = await m.service.balancePreview({ strategy: 'hedge', slippageBps: '5' }, 'session');
  await m.command('balance', { previewId: view.previewId });
  await m.run(5);
  assert.deepEqual(m.a.positions, { GATE: '15', BINANCE: '-15', OKX: '0' });
});

test('熔断期间拒绝新的开仓任务且不发单，平仓任务照常做完', async t => {
  const f = await fixture(t);
  await f.start();
  await f.run(60, status(f, 'completed'));
  f.flags.block = OPEN;
  const { length } = f.orders;
  await assert.rejects(f.start(), refused);
  assert.equal(f.orders.length, length);
  await f.start({ action: 'close', spreadBps: '-100' });
  await f.run(120, status(f, 'completed'));
  assert.ok(f.orders.slice(length).every(o => o.reduceOnly));
  assert.deepEqual(f.a.positions, { GATE: '0', BINANCE: '0', OKX: '0' });
});

/** 名义组合走通用分批执行，也支持人工修复单腿。 */
async function koreaFixture(t: TestContext, presetId = 'bn-koru-gate-ewy-3x') {
  const pair = PAIR_PRESETS.find(p => p.id === presetId)!;
  const koru = pair.legA.symbol, ewy = pair.legB.symbol;
  const dir = makeTempDir('tp-breaker-ewy-');
  // 常规交易时段，调仓只在此时段放行。
  const flags = { now: Date.parse('2026-12-21T17:00:00Z'), ewy: '50', block: null as ReturnType<OpenGate>, onPlaced: (_: Order) => {} };
  const positions: Record<string, string> = { [koru]: '0', [ewy]: '0' }, orders: Order[] = [], notices: string[] = [];
  const identities: Record<string, [string, string]> = {}, updates: Record<string, number> = {};
  const quote = (venue: Venue, symbol: string, mark: string): Quote => {
    const bid = new D(mark).minus('0.01').toFixed(), ask = new D(mark).plus('0.01').toFixed();
    return {
      venue, symbol, quoteCoin: 'USDT', at: flags.now, bid, ask, bids: [[bid, '5000']], asks: [[ask, '5000']], mark, markAt: flags.now,
      funding: '0.0001', nextFunding: flags.now + 3_600_000, ruleAt: flags.now, capacity: '1000000', capacityAt: flags.now, capacityError: null, error: null,
      rule: { supportRpi: true, supportCross: true, step: '0.1', tick: '0.01', min: '0.1', minNotional: '5', maxLimit: '10000', maxMarket: '5000', defaultLeverage: '20',
        tiers: [{ min: '0', max: '200000', maintenance: '0.01', deduction: '0', leverage: '25' }] },
    };
  };
  const readPair = async () => ({ gate: quote(pair.legA.venue, koru, '100'), short: quote(pair.legB.venue, ewy, flags.ewy) });
  const db = executorDb();
  const l205 = wireL205Arbiter({
    executorDb: () => db, oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => undefined, apyx: () => undefined,
    exdivArb: () => undefined, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
  }, { dir, now: () => flags.now, log() {}, openGate: () => flags.block });
  const service = openCrossEx({
    dir, now: () => flags.now, assertWriter() {}, async pause(ms) { flags.now += ms; }, holdLocks: async () => ({ release() {} }),
    market: { read: readPair, readPair }, checkL205: l205.crossExCheck,
    notifyOnce: (_key, text) => { notices.push(text); },
    clientFactory: () => ({
      async account() {
        return withPositionEvidence({ uid: '1001', at: flags.now, equity: '50000', initialMargin: '1000', maintenanceMargin: '200', initialMarginRate: '5', maintenanceMarginRate: '20',
          available: '40000', leverage: { GATE: '20', BINANCE: '20', OKX: '20' }, leverageBySymbol: { [koru]: '20', [ewy]: '20' },
          positions: { GATE: '0', BINANCE: positions[koru]!, OKX: '0' }, positionsBySymbol: { ...positions }, assetPrices: { USDT: '1' }, assetCoins: ['USDT'],
          openOrders: [], risks: {}, risksBySymbol: {}, openBlocked: null }, identities, updates);
      },
      async history() { return { orders: [], trades: [] }; },
      async place(intent) {
        const order: Order = { ...intent, id: String(9000 + orders.length), at: flags.now, terminal: true, filled: intent.qty, average: intent.price, status: 'FILLED' };
        orders.push(order);
        const symbol = intent.symbol!, before = positions[symbol];
        positions[symbol] = new D(before).plus(new D(intent.qty).times(intent.side === 'BUY' ? 1 : -1)).toFixed();
        if (positions[symbol] === '0') delete identities[symbol];
        else if (before === '0') identities[symbol] = [String(8000 + orders.length), String(order.at)];
        updates[symbol] = order.at;
        flags.onPlaced(order);
        return order.id;
      },
      async lookup(intent) { return orders.find(o => o.text === intent.text) ?? null; },
      async proveMissing() { assert.fail('不应归档'); },
      async setLeverage() { assert.fail('不应调杠杆'); },
    }),
  });
  t.after(() => { service.close(); l205.close(); db.close(); });
  const command = (op: Operation, params: object) => service.command(op, { requestId: randomUUID(), confirm: true, ...params }, 'session');
  await command('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion, credentials: { key: 'fictional-key', secret: 'fictional-secret' } });
  const view = await service.preview({
    mode: 'fok', action: 'open', short: 'BINANCE', pair, qty: '20', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '20', capital: '100000',
    gateLeverage: '20', shortLeverage: '20', legALeverage: '20', legBLeverage: '20', feeBps: '5', dividend: '0',
  }, 'session');
  await command('start', { previewId: view.previewId, mode: 'fok' });
  return { pair, koru, ewy, flags, positions, orders, notices, service, command, async job() { return (await service.state('BINANCE')).job!; },
    async run(seconds: number) { for (let i = 0; i < seconds; i++) { flags.now += 1000; await service.tick(); } } };
}

test('通用分批开仓首腿成交后触发熔断：对冲做完，下一批不发并转暂停', async t => {
  const f = await koreaFixture(t);
  f.flags.onPlaced = () => { f.flags.block = OPEN; };
  await f.run(200);
  assert.deepEqual(f.positions, { [f.koru]: '-10', [f.ewy]: '59.8' });
  assert.equal(f.orders.length, 2);
  const job = await f.job();
  assert.equal(job.status, 'paused');
  assert.match(job.message, /当日亏损熔断/);
});

test('调仓：熔断拦加仓调平，人工修复单腿和只减照常', async t => {
  const f = await koreaFixture(t);
  await f.run(200);
  assert.equal((await f.job()).status, 'completed');
  f.flags.block = OPEN;
  f.flags.ewy = '40';
  const { length } = f.orders;
  const rebalance = async (extra: object) => {
    const view = await f.service.rebalancePreview({ pair: f.pair, ...extra }, 'session');
    return { metrics: view.metrics, result: f.command('rebalance', { previewId: view.previewId }) };
  };
  const add = await rebalance({});
  assert.equal(add.metrics.reduceOnly, false);
  await assert.rejects(add.result, refused);
  assert.equal(f.orders.length, length);

  const hedge = await rebalance({ repair: 'hedge' });
  assert.equal(hedge.metrics.reduceOnly, false);
  await hedge.result;
  assert.equal(f.orders.length, length + 1);
  assert.deepEqual([f.orders.at(-1)!.symbol, f.orders.at(-1)!.side], [f.ewy, 'BUY']);

  f.flags.ewy = '60';
  const reduce = await rebalance({});
  assert.equal(reduce.metrics.reduceOnly, true);
  await reduce.result;
  assert.equal(f.orders.at(-1)!.reduceOnly, true);
});
test('CrossEx：自动调仓持续熔断只记录等待，不生成 pending 或重复告警', async t => {
  const f = await koreaFixture(t);
  await f.run(200);
  assert.equal((await f.job()).status, 'completed');
  const configured = await f.service.state('BINANCE');
  await f.command('rebalance-config', {
    activePair: configured.activePair, bindingVersion: configured.bindingVersion, revision: configured.revision,
    config: { enabled: true, mode: 'interval', intervalMin: 5 },
  });
  f.flags.block = OPEN;
  f.flags.ewy = '40';
  const sent = f.orders.length;

  await f.run(31);
  const first = await f.service.state('BINANCE');
  assert.equal(first.rebalance?.pending, null);
  assert.equal(first.rebalance?.lastResult?.status, 'skipped');
  assert.match(first.rebalance?.lastResult?.message ?? '', /当日亏损熔断.*未生成调仓委托/);
  assert.equal(f.orders.length, sent);
  const notices = f.notices.length;
  const at = first.rebalance?.lastResult?.at;

  await f.run(360);
  const later = await f.service.state('BINANCE');
  assert.equal(later.rebalance?.pending, null);
  assert.equal(later.rebalance?.lastResult?.at, at, '原因未变化时不重复更新记录');
  assert.equal(f.notices.length, notices, '跨过原 5 分钟周期后仍不重复告警');
  assert.equal(f.orders.length, sent);
});

test('CrossEx：普通组合自动调仓遇到熔断也写明等待原因，不生成委托', async t => {
  const f = await koreaFixture(t, 'bn-koru-okx-ewy-3x');
  await f.run(200);
  assert.equal((await f.job()).status, 'completed', (await f.job()).message);
  const configured = await f.service.state('BINANCE');
  await f.command('rebalance-config', { activePair: configured.activePair, bindingVersion: configured.bindingVersion, revision: configured.revision,
    config: { enabled: true, mode: 'interval', intervalMin: 5 } });
  f.flags.block = OPEN;
  f.flags.ewy = '40';
  const sent = f.orders.length;
  await f.run(31);
  const { rebalance } = await f.service.state('BINANCE');
  assert.match(rebalance?.lastResult?.message ?? '', /当日亏损熔断.*未生成调仓委托/, JSON.stringify(rebalance));
  assert.deepEqual([rebalance?.pending, f.orders.length], [null, sent]);
});
