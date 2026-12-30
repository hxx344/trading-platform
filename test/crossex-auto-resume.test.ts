import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createClient, OrderRejected } from '../src/crossex/client.ts';
import { D } from '../src/crossex/guards.ts';
import { aster, bybit, magma, magmaFeed } from './crossex-aster-fixture.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';
import { digest, flat, ledgerStore, openLedger, type Book, type Ledger } from '../src/crossex/ledger.ts';
import { koruDispatchGuard } from '../src/crossex/koru-basis.ts';
import type { Quote } from '../src/crossex/market.ts';
import { logCheck } from '../src/crossex/open-retry.ts';
import { canAutoResume, legacyKoruPair, legacyKoruSymbol, PAIR_PRESETS, pairKey } from '../src/crossex/pair.ts';
import { projectAccount } from '../src/crossex/portfolio-account.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, Intent, Job, LegacyVenue, Order, Plan, Venue } from '../src/crossex/types.ts';

const plan: Plan = {
  action: 'open', short: 'BINANCE', qty: '45', slice: '15', intervalSec: 5,
  spreadBps: '-50', slippageBps: '5', capital: '100000', gateLeverage: '10', shortLeverage: '10', feeBps: '5', dividend: '0',
};
const REFUSED = new OrderRejected('交易所拒绝');

async function fixture(t: TestContext, extra: Partial<ServiceOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-cx-resume-'));
  const a: Account = {
    uid: '42', at: 0, available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' }, openBlocked: null,
  };
  const orders: Order[] = [], notices: string[] = [], noticeKeys = new Set<string>();
  const transitions: { text: string; category?: string }[] = [];
  let sent = 0, locked = false;
  const flags = {
    now: Date.now(), shortBid: '10.01', hidden: false, lost: false, limited: 0,
    identities: {} as Record<string, [string, string]>,
    place: (_: Intent): string | Error | Promise<string> | undefined => undefined,
    lookup: async (order: Order): Promise<Order | null> => order,
    beforeAccount: () => {},
    accountResult: (snapshot: Account, _complete: boolean) => snapshot,
    beforeHistory: async () => {},
    onPlaced: (_: Order) => {},
    beforePlace: async (_: Intent) => {},
  };
  t.mock.method(Date, 'now', () => flags.now);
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
  const opts: ServiceOptions = {
    dir, now: () => flags.now, assertWriter() {},
    async pause(ms) { flags.now += ms; },
    holdLocks: async () => { assert.equal(locked, false); locked = true; return { release() { locked = false; } }; },
    market: { async read(short) { return { gate: quote('GATE'), short: quote(short) }; } },
    notifyOnce: (key, text, category) => {
      if (noticeKeys.has(key)) return;
      noticeKeys.add(key);
      if (key.includes('cx-task-')) transitions.push({ text, category });
      else notices.push(text);
    },
    clientFactory: (_credentials, _fetch, guard) => ({
      readBackoff: () => flags.limited,
      async account(_watch, _expected, options) {
        flags.beforeAccount();
        const snapshot = await withPositionEvidence(structuredClone({ ...a, at: flags.now }), flags.identities);
        return flags.accountResult(snapshot, !!options?.requireComplete);
      },
      async history() { await flags.beforeHistory(); return { orders: [], trades: [] }; },
      async subscribe() { return () => {}; },
      async place(intent) {
        await flags.beforePlace(intent);
        try { guard!(); }
        catch { throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出'); }
        assert.ok(locked);
        sent++;
        const outcome = await flags.place(intent);
        if (outcome instanceof Error) throw outcome;
        const filled = outcome ?? intent.qty;
        const order: Order = { ...intent, id: String(sent), at: flags.now, terminal: true, filled,
          average: filled === '0' ? null : intent.price || flags.shortBid, status: filled === intent.qty ? 'FILLED' : 'CANCELLED' };
        orders.push(order);
        const v = intent.venue as LegacyVenue;
        a.positions[v] = new D(a.positions[v]).plus(new D(filled).times(intent.side === 'BUY' ? 1 : -1)).toFixed();
        flags.onPlaced(order);
        if (flags.lost) throw new Error('connection lost');
        return order.id;
      },
      async lookup(intent) {
        const order = orders.find(o => o.text === intent.text);
        return flags.hidden || !order ? null : flags.lookup(order);
      },
      async cancel() { assert.fail('不应撤单'); },
      async proveMissing() { assert.fail('不应归档'); },
      async setLeverage() { assert.fail('不应调杠杆'); },
    }),
    ...extra,
  };
  let service = openCrossEx(opts);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const command = (op: Operation, params: object) =>
    service.command(op, { requestId: randomUUID(), confirm: true, ...params }, 'session');
  const state = () => service.state('BINANCE');
  await command('setup', { bindingVersion: (await state()).bindingVersion, credentials: { key: 'fictional-key', secret: 'fictional-secret' } });
  const job = async () => (await state()).job!;
  return {
    a, flags, orders, notices, transitions, state, job, command,
    get sent() { return sent; },
    get service() { return service; },
    ledger() {
      const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'), { readOnly: true });
      try { return JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger; }
      finally { db.close(); }
    },
    restart(edit?: (s: Ledger) => void, editPeer?: (s: Ledger) => void) {
      service.close();
      if (edit || editPeer) {
        const store = ledgerStore();
        const book = openLedger(dir, () => {}, undefined, Date.now, undefined, store);
        if (edit) book.update(edit);
        if (editPeer) {
          const pair = legacyKoruPair('OKX');
          const peer = openLedger(dir, () => {}, undefined, Date.now, undefined, store, digest(pairKey(pair)), pair);
          peer.update(editPeer);
          peer.close();
        }
        book.close();
      }
      service = openCrossEx(opts);
    },
    async start(changes: Partial<Plan> = {}) {
      const view = await service.preview({ ...plan, ...changes }, 'session');
      await command('start', { previewId: view.previewId, ...(changes.mode ? { mode: changes.mode } : {}),
        ...(changes.makerLeg ? { makerLeg: changes.makerLeg } : {}) });
    },
    async control(action: string, fields: object = {}) {
      return command('control', { jobId: (await job()).id, action, ...fields });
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

test('Aster 启动及继续保留容量和规格复查，预览维持完整读取，停牌拒绝授权', async t => {
  const { feed, native } = magmaFeed();
  const scopes: Array<string | undefined> = [];
  const readPair = feed.readPair!;
  feed.readPair = (...args) => {
    if (args[1]) scopes.push(args[3]);
    return readPair(...args);
  };
  const f = await fixture(t, { market: feed });
  f.a.leverageBySymbol = { [aster]: '2', [bybit]: '2' };
  await f.start({ pair: magma, mode: 'maker', makerLeg: 'A', gateLeverage: '2', shortLeverage: '2' });
  assert.deepEqual(scopes, [undefined, 'withCapacity']);
  await f.control('pause');
  const resume = () => f.control('resume', { mode: 'maker', makerLeg: 'A', uid: f.a.uid, remaining: plan.qty,
    revision: f.service.readonlyState().revision });
  await resume();
  assert.equal(scopes.at(-1), 'withCapacity');
  assert.equal((await f.job()).status, 'running');
  await f.control('pause');
  native.status = 'HALT';
  await assert.rejects(resume(), /Aster 交易规格或行情不可用/);
  assert.equal((await f.job()).status, 'paused');
  assert.equal(f.sent, 0);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const status = (f: Fixture, value: string) => async () => (await f.job()).status === value;
const net = (f: Fixture) => new D(f.a.positions.GATE).plus(f.a.positions.BINANCE).toFixed();
const texts = (f: Fixture, prefix: string) => f.orders.filter(o => o.text.startsWith(prefix));

for (const late of ['正常', '核清', '重启', '仓位异常']) test('双 FOK 连续三笔未知拒单停止续跑，第三笔回执' + late, async t => {
  const f = await fixture(t);
  f.flags.place = () => '0';
  f.flags.onPlaced = o => {
    o.status = 'REJECT';
    if (late !== '正常' && f.sent === 3) f.flags.hidden = true;
  };
  await f.start();
  if (late !== '正常') {
    await f.run(60, async () => f.sent === 3 && (await f.job()).status === 'review');
    assert.equal((await f.job()).unknownRejects?.count, 2);
    if (late === '重启') f.restart();
    if (late === '仓位异常') f.a.positions.GATE = '1';
    f.flags.hidden = false;
  }
  await f.run(60);
  const job = await f.job();
  assert.equal(f.sent, 3, job.message);
  assert.equal(job.status, late === '仓位异常' ? 'review' : 'paused', job.message);
  f.restart(s => { assert.equal(s.inBatch, late === '仓位异常'); });
  assert.match(job.message, /连续 3 笔 REJECT/);
  assert.equal(job.autoResume, undefined);
  assert.equal(job.nextAt, null);
  assert.equal(net(f), late === '仓位异常' ? '1' : '0');
});

test('分批开仓对冲被拒后自动补齐缺失腿并续跑到完成，无需人工命令', async t => {
  const f = await fixture(t);
  let refused = 0;
  f.flags.place = i => i.text.startsWith('koru-h-') && !refused++ ? REFUSED : undefined;
  await f.start();
  await f.service.tick();
  assert.equal((await f.job()).status, 'review');
  assert.equal(net(f), '15');
  await f.run(60, status(f, 'completed'));
  const [repair, ...more] = texts(f, 'koru-bh-');
  assert.equal(more.length, 0);
  assert.deepEqual([repair.venue, repair.side, repair.qty, repair.tif, repair.reduceOnly], ['BINANCE', 'SELL', '15', 'FOK', false]);
  assert.ok(new D(repair.price).gte(new D('10.01').times('0.9995').minus('0.001')), repair.price);
  assert.deepEqual(f.a.positions, { GATE: '45', BINANCE: '-45', OKX: '0' });
  assert.equal((await f.job()).done, '45');
  assert.equal(texts(f, 'koru-br-').length, 0);
  assert.equal(new Set(f.orders.map(o => o.text)).size, f.orders.length);
  assert.ok(f.transitions.some(n => n.category === 'crossex-fault' && n.text.includes('待核对')));
  assert.ok(f.transitions.some(n => n.category === 'crossex-progress' && n.text.includes('已恢复')));
  assert.ok(f.transitions.some(n => n.category === 'crossex-progress' && n.text.includes('已完成')));
  assert.deepEqual(f.notices, []);
});

test('补齐至少 3 次且单腿持续满 3 秒仍不成交后只减仓平掉多出的一腿，盘口恢复后继续计划', async t => {
  const f = await fixture(t);
  let blocked = true;
  f.flags.place = i => i.venue === 'BINANCE' && !i.reduceOnly && blocked ? '0' : undefined;
  f.flags.onPlaced = o => { if (o.text.startsWith('koru-br-')) blocked = false; };
  await f.start();
  await f.run(400, status(f, 'completed'));
  assert.equal(texts(f, 'koru-bh-').filter(o => o.filled === '0').length, 4);
  const [reduce, ...more] = texts(f, 'koru-br-');
  assert.equal(more.length, 0);
  assert.deepEqual([reduce.venue, reduce.side, reduce.qty, reduce.reduceOnly], ['GATE', 'SELL', '15', true]);
  assert.deepEqual(f.a.positions, { GATE: '45', BINANCE: '-45', OKX: '0' });
});

test('对冲腿一直无法成交时最多减仓 3 次，停在两腿配平并通知人工', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' && !i.reduceOnly ? REFUSED : undefined;
  await f.start();
  await f.run(2000, async () => !(await f.job()).autoResume);
  const job = await f.job();
  assert.equal(job.status, 'paused');
  assert.match(job.message, /连续 3 次补齐失败并减仓，已停止自动恢复/);
  assert.equal(texts(f, 'koru-br-').length, 3);
  assert.equal(net(f), '0');
  assert.equal(f.notices.filter(n => /已停止自动恢复/.test(n)).length, 1);
  const { sent } = f;
  await f.run(600);
  assert.equal(f.sent, sent);
});

test('平仓出现单腿只发只减仓委托，不反向补仓', async t => {
  const f = await fixture(t);
  await f.start();
  await f.run(60, status(f, 'completed'));
  const before = f.orders.length;
  let refused = 0;
  f.flags.place = i => i.venue === 'BINANCE' && refused++ < 7 ? REFUSED : undefined;
  await f.start({ action: 'close', qty: '30', spreadBps: '-100' });
  await f.run(600, status(f, 'completed'));
  assert.ok(texts(f, 'koru-br-').length > 0);
  assert.ok(f.orders.slice(before).every(o => o.reduceOnly));
  assert.equal(texts(f, 'koru-bh-').length, 0);
  assert.deepEqual(f.a.positions, { GATE: '15', BINANCE: '-15', OKX: '0' });
});

test('双 FOK 平仓对冲拒单，重启后仅能只减首腿委托时的原空仓', async t => {
  const f = await fixture(t);
  await f.start();
  await f.run(60, status(f, 'completed'));
  const key = 'BINANCE_FUTURE_KORU_USDT';
  f.flags.identities[key] = ['11', '1600000000000'];
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  await f.start({ action: 'close', qty: '30', spreadBps: '-100' });
  await f.service.tick();
  assert.equal(net(f), '-15');
  const { sent } = f;
  f.flags.place = () => undefined;
  f.flags.identities[key] = ['121', '1600000000000'];
  f.restart();
  await f.service.tick();
  assert.equal(f.sent, sent);
  assert.match((await f.job()).message, /BINANCE 持仓编号或创建时间/);
  assert.equal(net(f), '-15');
  assert.equal(texts(f, 'koru-br-').length, 0);
  assert.equal(texts(f, 'koru-bh-').length, 0);
});

test('双 FOK 开仓对冲被拒，核仓时缺失身份或重启后更换 Gate 多仓均不得回退新仓', async t => {
  for (const missing of [true, false]) {
    const f = await fixture(t);
    const key = 'GATE_FUTURE_KORU_USDT';
    // 首腿核仓先通过，才能真正发出对冲并收到交易所拒单。
    f.flags.onPlaced = o => {
      if (o.venue === 'GATE') f.flags.identities[key] = ['10', String(o.at)];
    };
    f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
    await f.start();
    await f.service.tick();
    assert.equal(net(f), '15');
    assert.equal(f.sent, 2);
    assert.ok(f.ledger().koruRefusals?.some(r => r.intent.text.startsWith('koru-h-')));
    // 拒单后首次核仓缺证时，下一次才看到同量新仓，不能借新身份回退。
    const replacement: [string, string] = ['121', String(f.flags.now)];
    f.flags.identities[key] = missing ? ['', ''] : replacement;
    if (missing) f.flags.accountResult = snapshot => {
      f.flags.identities[key] = replacement;
      return snapshot;
    };
    f.restart();
    await f.run(5);
    assert.equal(f.sent, 2);
    if (missing) assert.ok(f.ledger().job!.pushChecks?.some(c => /GATE 持仓编号或创建时间缺失/.test(c.reason)));
    assert.equal(texts(f, 'koru-br-').length, 0);
    assert.match((await f.job()).message, /GATE 持仓编号或创建时间/);
    assert.equal(net(f), '15');
  }
});

const ruleMessage = '委托价格或数量不符合合约规则，委托已拒绝';
const lotCode = 'TRADE_ORDER_LOT_SIZE_ERROR';
const replyClient = (body: object, status = 200) => createClient({ key: 'test-key', secret: 'test-secret' },
  async () => Response.json(body, { status }), undefined, '42');
const ruleRefusal = (intent: Intent) => replyClient({ label: lotCode }, 422).place(intent);
const ruleLookup = (reason: unknown, state = 'REJECT') => (o: Order) => replyClient({
  user_id: '42', order_id: o.id, text: o.text, symbol: 'BINANCE_FUTURE_KORU_USDT',
  type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'true', position_side: 'NONE', side: o.side,
  qty: o.qty, price: o.price, executed_qty: '0', executed_avg_price: '0', state, reason, update_time: String(o.at),
}).lookup(o, o.id);

async function closeResidual(t: TestContext) {
  const f = await fixture(t);
  await f.start({ qty: '20', slice: '10' });
  await f.run(60, status(f, 'completed'));
  f.flags.place = i => i.tif === 'IOC' ? '9.8' : undefined;
  await f.start({ action: 'close', mode: 'maker', qty: '20', slice: '10', spreadBps: '-100' });
  await f.service.tick();
  assert.equal(net(f), '-0.2');
  assert.equal((await f.job()).status, 'review');
  f.flags.place = ruleRefusal;
  return f;
}

async function retryAtDeadline(f: Fixture) {
  const { sent } = f;
  const due = (await f.job()).autoResume!.nextAt!;
  assert.ok(due > f.flags.now);
  f.flags.now = due - 1;
  await f.service.tick();
  assert.equal(f.sent, sent);
  f.flags.now = due;
  await f.service.tick();
}

test('普通 Maker 平仓剩余 0.2 股，规则拒绝第 12 次后等待 600 毫秒再只减仓，核清后续跑', async t => {
  const f = await closeResidual(t);
  const attempts: Intent[] = [];
  f.flags.beforePlace = async i => { attempts.push(i); };
  const start = f.flags.now;
  for (let n = 1; n <= 12; n++) {
    if (n === 1) await f.service.tick();
    else await retryAtDeadline(f);
    const job = await f.job();
    assert.equal(job.autoResume!.attempts, n);
    assert.equal(job.pending, null);
    assert.equal(job.autoResume!.nextAt! - f.flags.now, [0, 100, 250, 500][n] ?? 600);
  }
  assert.match((await f.job()).message, /数量步长.*0\.6 秒后自动恢复（12\/40）/);
  f.flags.place = () => undefined;
  await retryAtDeadline(f);
  assert.equal(f.flags.now - start, 6250);
  assert.equal(attempts.length, 13);
  assert.equal(new Set(attempts.map(i => i.text)).size, 13);
  for (const i of attempts) {
    assert.deepEqual([i.venue, i.side, i.qty, i.tif, i.reduceOnly], ['BINANCE', 'BUY', '0.2', 'FOK', true]);
  }
  assert.equal(net(f), '0');
  assert.equal((await f.job()).done, '10');
  await f.run(60, status(f, 'completed'));
  assert.deepEqual(f.a.positions, flat());
});

test('平仓单腿原号查到零成交拒绝才按规则快查，只有相同文案不加速', async t => {
  const f = await closeResidual(t);
  const rules = [
    ['TRADE_ORDER_AMOUNT_MIN_ERROR', '金额低于'], ['TRADE_ORDER_QUANTITY_MIN_ERROR', '数量低于'],
    ['TRADE_ORDER_QUANTITY_MAX_ERROR', '数量超过'], ['TRADE_ORDER_TICK_SIZE_ERROR', '最小变动单位'],
    ['TRADE_INVALID_ORDER_QTY', '数量无效'], ['TRADE_INVALID_LIMIT_PRICE', '限价无效'],
  ];
  f.flags.place = () => '0';
  for (const [index, [code, detail]] of rules.entries()) {
    f.flags.lookup = ruleLookup(index % 2 ? JSON.stringify({ label: code }) : code, index % 2 ? 'FAIL' : 'REJECT');
    if (!index) await f.service.tick();
    else await retryAtDeadline(f);
    const job = await f.job();
    assert.equal(job.pending, null);
    assert.ok(job.message.includes(detail), job.message);
    assert.equal(job.autoResume!.nextAt! - f.flags.now, [100, 250, 500][index] ?? 600);
  }
  f.flags.place = () => new OrderRejected(ruleMessage);
  await retryAtDeadline(f);
  assert.match((await f.job()).message, /8 秒后自动恢复（7\/40）/);
  f.flags.place = () => '0';
  f.flags.lookup = ruleLookup(lotCode + ': other');
  await retryAtDeadline(f);
  assert.match((await f.job()).message, /15 秒后自动恢复（8\/40）/);
  f.flags.lookup = ruleLookup({ label: lotCode, error: 'other' });
  await retryAtDeadline(f);
  assert.match((await f.job()).message, /30 秒后自动恢复（9\/40）/);
  for (const status of [401, 403, 400]) {
    f.flags.place = i => replyClient({ label: lotCode, message: 'private' }, status).place(i);
    await retryAtDeadline(f);
    const message = (await f.job()).message;
    assert.doesNotMatch(message, /private/);
    assert.ok(message.includes(status === 400 ? '0.6 秒后自动恢复' : '30 秒后自动恢复'), message);
  }
  assert.equal(net(f), '-0.2');
});

test('平仓规则快查服从限频，重新核仓不符时不发单且恢复常规退避，暂停后重启不唤醒', async t => {
  const f = await closeResidual(t);
  await f.service.tick();
  await retryAtDeadline(f);
  await retryAtDeadline(f);
  f.flags.place = i => { f.flags.limited = 5000; return ruleRefusal(i); };
  await retryAtDeadline(f);
  assert.match((await f.job()).message, /5 秒后自动恢复（4\/40）/);
  const { sent } = f;
  f.flags.limited = 0;
  f.a.positions.BINANCE = '-10';
  await retryAtDeadline(f);
  assert.equal(f.sent, sent);
  assert.match((await f.job()).message, /2 秒后自动恢复（5\/40）/);
  f.a.positions.BINANCE = '-10.2';
  f.flags.place = ruleRefusal;
  await retryAtDeadline(f);
  assert.equal(f.sent, sent + 1);
  assert.match((await f.job()).message, /0\.6 秒后自动恢复（6\/40）/);
  await f.control('pause');
  f.restart();
  await f.run(10);
  assert.equal(f.sent, sent + 1);
  assert.equal((await f.job()).autoResume, undefined);
});

test('平仓规则快查等候中或临发前新增限频，按剩余时长等待并计入 40 次上限', async t => {
  const f = await closeResidual(t);
  await f.service.tick();
  for (let i = 1; i < 4; i++) await retryAtDeadline(f);
  const { sent } = f;
  f.flags.limited = 4500;
  await retryAtDeadline(f);
  assert.equal(f.sent, sent);
  assert.match((await f.job()).message, /接口限频。4\.5 秒后自动恢复（5\/40）/);
  f.flags.limited = 0;
  f.flags.beforePlace = async () => { f.flags.limited = 3000; };
  await retryAtDeadline(f);
  assert.equal(f.sent, sent);
  assert.equal((await f.job()).pending, null);
  assert.match((await f.job()).message, /接口限频。3 秒后自动恢复（6\/40）/);
  for (let i = 6; i <= 40; i++) await retryAtDeadline(f);
  assert.equal((await f.job()).autoResume, undefined);
  assert.equal(f.sent, sent);
});

test('规则快查后只减仓回执丢失，改按未决间隔查原号，重启也不重复减仓', async t => {
  const f = await closeResidual(t);
  await f.service.tick();
  for (let i = 0; i < 3; i++) await retryAtDeadline(f);
  f.flags.lost = f.flags.hidden = true;
  f.flags.place = () => undefined;
  await retryAtDeadline(f);
  const { sent } = f, pending = (await f.job()).pending!;
  assert.equal(pending.text, texts(f, 'koru-br-')[0].text);
  assert.match((await f.job()).message, /2 秒后自动恢复（5\/40）/);
  await retryAtDeadline(f);
  assert.equal((await f.job()).pending!.text, pending.text);
  assert.equal(f.sent, sent);
  f.restart();
  f.flags.lost = f.flags.hidden = false;
  await f.run(60, status(f, 'completed'));
  assert.equal(texts(f, 'koru-br-').length, 1);
  assert.deepEqual(f.a.positions, flat());
});

test('持续平仓规则拒绝在同一进度最多尝试 40 次，保留残腿并通知人工', async t => {
  const f = await closeResidual(t);
  const { sent } = f, start = f.flags.now;
  await f.service.tick();
  for (let i = 1; i <= 40; i++) await retryAtDeadline(f);
  assert.equal(f.flags.now - start, 23050);
  assert.equal(f.sent - sent, 40);
  assert.equal((await f.job()).autoResume, undefined);
  assert.match((await f.job()).message, /40 次仍未通过，已停止自动恢复/);
  assert.equal(f.notices.filter(n => n.includes('数量步长')).length, 1);
  assert.equal(f.notices.filter(n => n.includes('已停止自动恢复')).length, 1);
  await f.run(10);
  assert.equal(f.sent - sent, 40);
  assert.equal(net(f), '-0.2');
});

test('开仓任务补齐失败后的只减仓遇到相同规则拒绝仍按原间隔退避', async t => {
  const f = await fixture(t);
  const attempts: Intent[] = [];
  f.flags.place = i => {
    if (i.venue === 'GATE' && !i.reduceOnly) return undefined;
    attempts.push(i);
    return ruleRefusal(i);
  };
  await f.start();
  await f.service.tick();
  await f.service.tick();
  for (let i = 1; i < 7; i++) await retryAtDeadline(f);
  assert.equal(attempts.at(-1)!.reduceOnly, true);
  assert.match((await f.job()).message, /8 秒后自动恢复（7\/40）/);
  assert.equal(net(f), '15');
});

test('重启前运行中的分批任务按原号核清后自动续跑，未决委托不重发', async t => {
  for (const when of ['between', 'pending'] as const) {
    const f = await fixture(t);
    await f.start();
    if (when === 'between') await f.run(1);
    else {
      // 空仓首成交创建持仓，后续增仓沿用其编号和创建时间。
      f.flags.onPlaced = order => {
        if (new D(order.filled).gt(0)) {
          f.flags.identities[legacyKoruSymbol(order.venue as LegacyVenue)] ??= [order.id, String(order.at)];
        }
      };
      f.flags.lost = f.flags.hidden = true;
      await f.service.tick();
      assert.ok((await f.job()).pending);
    }
    const before = f.orders.length;
    f.restart();
    assert.match((await f.job()).message, /正在自动核对/);
    f.flags.lost = f.flags.hidden = false;
    await f.run(120, status(f, 'completed'));
    assert.deepEqual(f.a.positions, { GATE: '45', BINANCE: '-45', OKX: '0' }, when);
    assert.ok(f.orders.length > before);
    assert.equal(new Set(f.orders.map(o => o.text)).size, f.orders.length);
    assert.equal(f.sent, f.orders.length);
  }
});

test('升级前已暂停的任务、单批任务和关闭自动续跑的服务重启后都不续跑', async t => {
  const single = await fixture(t);
  single.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  await single.start({ qty: '15' });
  await single.run(300);
  assert.equal((await single.job()).autoResume, undefined);
  assert.equal((await single.job()).status, 'review');
  assert.equal(single.orders.length, 1);

  const off = await fixture(t, { autoResume: false });
  await off.start();
  await off.run(1);
  off.restart();
  await off.run(300);
  assert.equal((await off.job()).status, 'paused');
  assert.equal(off.orders.length, 2);

  const paused = await fixture(t);
  await paused.start();
  await paused.run(1);
  await paused.control('pause');
  paused.restart();
  await paused.run(300);
  assert.equal((await paused.job()).status, 'paused');
  assert.equal(paused.orders.length, 2);
});

test('自动恢复期间暂停、停止、急停、重连账户后不再下单，重启也不唤醒', async t => {
  for (const action of ['pause', 'stop', 'kill', 'setup'] as const) {
    const f = await fixture(t);
    f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
    await f.start();
    await f.service.tick();
    assert.ok((await f.job()).autoResume, action);
    assert.equal((await f.job()).status, 'review');
    if (action === 'pause') assert.match((await f.control('pause')).message, /已停止自动恢复/);
    if (action === 'stop') {
      await assert.rejects(f.control('stop'), /当前状态/);
      await f.control('pause');
    }
    if (action === 'kill') f.service.preemptInFlight();
    if (action === 'setup') await f.command('setup', {
      bindingVersion: (await f.state()).bindingVersion, credentials: { key: 'next-key', secret: 'next-secret' },
    });
    assert.equal((await f.job()).autoResume, undefined, action);
    f.flags.place = () => undefined;
    const { sent } = f;
    await f.run(300);
    f.restart();
    await f.run(300);
    assert.equal(f.sent, sent, action);
    assert.equal(net(f), '15');
  }
});

test('自动补齐发出前收到暂停，在发送边界拦下', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.text.startsWith('koru-h-') ? REFUSED : undefined;
  await f.start();
  await f.service.tick();
  let paused = 0;
  f.flags.beforePlace = async i => {
    if (!i.text.startsWith('koru-bh-')) return;
    assert.equal((await f.job()).pending!.text, i.text);
    paused++;
    await f.control('pause');
  };
  await f.run(120);
  const job = await f.job();
  assert.equal(paused, 1);
  assert.equal(job.autoResume, undefined);
  assert.equal(job.pending, null);
  assert.equal(texts(f, 'koru-bh-').length, 0);
  assert.equal(net(f), '15');
});

test('自动补齐回执丢失时保留原号，只查不重发，达上限后转人工', async t => {
  const f = await fixture(t);
  f.flags.place = i => {
    if (i.text.startsWith('koru-h-')) return REFUSED;
    if (i.text.startsWith('koru-bh-')) f.flags.lost = f.flags.hidden = true;
    return undefined;
  };
  await f.start();
  await f.run(10, async () => Boolean((await f.job()).pending));
  const { text } = (await f.job()).pending!;
  const { sent } = f;
  await f.run(16_000, async () => !(await f.job()).autoResume);
  assert.equal(f.sent, sent);
  const job = await f.job();
  assert.equal(job.pending!.text, text);
  assert.equal(job.status, 'review');
  assert.match(job.message, /40 次仍未通过，已停止自动恢复/);

  // 同一场景若原号稍后可查，则按成交入账并续跑。
  const g = await fixture(t);
  g.flags.onPlaced = o => {
    if (o.text.startsWith('koru-bh-')) g.flags.identities[legacyKoruSymbol('BINANCE')] = [o.id, String(o.at)];
  };
  g.flags.place = i => {
    if (i.text.startsWith('koru-bh-')) g.flags.lost = g.flags.hidden = true;
    return i.text.startsWith('koru-h-') && !g.orders.some(o => o.text.startsWith('koru-bh-')) ? REFUSED : undefined;
  };
  await g.start();
  await g.run(10, async () => Boolean((await g.job()).pending));
  g.flags.lost = g.flags.hidden = false;
  await g.run(200, status(g, 'completed'));
  assert.equal(texts(g, 'koru-bh-').length, 1);
  assert.deepEqual(g.a.positions, { GATE: '45', BINANCE: '-45', OKX: '0' });
});

test('实仓与归属不符时不下单，恢复一致后才续跑；授权满 24 小时转人工', async t => {
  const f = await fixture(t);
  await f.start();
  await f.run(1);
  f.a.positions.GATE = '20';
  await f.run(600);
  assert.equal(f.orders.length, 2);
  assert.equal(f.notices.filter(n => /已自动恢复 \d+ 次仍未通过，系统会继续重试/.test(n)).length, 1);
  assert.match((await f.job()).message, /秒后自动恢复（\d+\/40）/);
  f.a.positions.GATE = '15';
  await f.run(500, status(f, 'completed'));
  assert.deepEqual(f.a.positions, { GATE: '45', BINANCE: '-45', OKX: '0' });

  const e = await fixture(t);
  e.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  await e.start();
  await e.service.tick();
  e.flags.now += 86_400_000;
  e.flags.place = () => undefined;
  await e.run(60);
  assert.equal(e.orders.length, 1);
  assert.match((await e.job()).message, /24 小时.*已停止自动恢复/);
});

test('L205 不允许开仓时改为只减仓，不绕过仲裁补齐', async t => {
  let blocked = false;
  const f = await fixture(t, { checkL205() { if (blocked) throw new Error('L205 占用'); } });
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  f.flags.onPlaced = () => { blocked = true; };
  await f.start();
  await f.run(200, async () => texts(f, 'koru-br-').length > 0);
  assert.equal(texts(f, 'koru-bh-').length, 0);
  assert.equal(net(f), '0');
});

test('等价差补对冲满 60 秒改按滑点上限补齐；用户选择继续等价差时一直等待', async t => {
  const f = await fixture(t);
  f.flags.onPlaced = o => { if (o.text.startsWith('koru-f-')) f.flags.shortBid = '9.5'; };
  await f.start({ spreadBps: '0' });
  await f.service.tick();
  assert.equal((await f.job()).pendingHedge!.lastKind, 'spread');
  await f.run(55);
  assert.equal(f.orders.length, 1);
  await f.run(15, async () => net(f) === '0');
  assert.equal(texts(f, 'koru-bh-').length, 1);

  const m = await fixture(t);
  m.flags.onPlaced = o => { if (o.text.startsWith('koru-f-')) m.flags.shortBid = '9.5'; };
  await m.start({ spreadBps: '0' });
  await m.service.tick();
  await m.control('pause');
  const paused = await m.state();
  await m.control('resume-hedge', { uid: '42', residualQty: '15', revision: paused.revision, mode: 'fok' });
  await m.run(300);
  assert.equal(m.orders.length, 1);
  m.restart();
  await m.run(300);
  assert.equal(m.orders.length, 1, '重启后仍按用户选择等价差');
  assert.equal((await m.job()).status, 'running');
  m.flags.onPlaced = () => {};
  m.flags.shortBid = '10.01';
  await m.run(120, status(m, 'completed'));
  assert.equal(texts(m, 'koru-b').length, 0);
});

test('CX-KORU-STOP-BASIS 暂停或停止只核在途原批，首次建空可核清，已换仓不放行下一批', async t => {
  for (const action of ['pause', 'stop']) for (const change of [false, true]) {
    await t.test(action + (change ? ' 换仓' : ' 原仓'), async t => {
      const f = await fixture(t);
      f.flags.place = async intent => {
        if (intent.venue === 'GATE') await f.control(action);
        return intent.qty;
      };
      f.flags.onPlaced = order => {
        if (order.venue === 'BINANCE' && change) {
          f.flags.identities[legacyKoruSymbol('GATE')] = ['9521', String(order.at)];
        }
      };
      await f.start();
      await f.service.tick();
      const { job, owned } = f.ledger();
      assert.deepEqual(f.orders.map(o => [o.venue, o.side, o.filled]), [['GATE', 'BUY', '15'], ['BINANCE', 'SELL', '15']], job!.message);
      assert.equal(job!.pending, null);
      assert.equal(job!.done, '15');
      assert.deepEqual(owned, { GATE: '15', BINANCE: '-15', OKX: '0' });
      assert.equal(job!.status, change ? 'review' : action === 'pause' ? 'paused' : 'stopped', job!.message);
      if (change) assert.match(job!.message, /GATE 持仓编号/);
      else {
        assert.ok(job!.koruPlanBasis?.gate);
        assert.ok(job!.koruPlanBasis.short);
      }
      assert.equal(job!.autoResume, undefined);
      f.restart();
      await f.run(20);
      assert.equal(f.sent, 2);
      assert.equal(f.ledger().job!.autoResume, undefined);
    });
  }
});

test('CX-KORU-MANUAL-RESUME 旧账本手动补空保留确认时两腿身份，配平后核实原仓才续批', async t => {
  for (const scene of ['同仓', '换空腿后重启', '成交后换首腿', '缺号']) await t.test(scene, async t => {
    const f = await fixture(t);
    await f.start({ qty: '100', slice: '1', spreadBps: '-10', slippageBps: '10' });
    f.a.positions = { GATE: '175.8', BINANCE: '-174.8', OKX: '0' };
    f.restart(s => {
      s.inBatch = true;
      s.owned = { ...f.a.positions };
      delete s.ownedBySymbol;
      const job = s.job!;
      job.status = 'review';
      job.startOwned = '151.8';
      job.done = '23';
      job.batches = 23;
      delete job.pendingHedge;
      job.lastOrders = [
        { id: '102', text: 'koru-old-2', venue: 'BINANCE', side: 'SELL', qty: '1', price: '10.005',
          reduceOnly: false, status: 'REJECT', terminal: true, filled: '0', average: null, at: f.flags.now },
        { id: '101', text: 'koru-old-1', venue: 'GATE', side: 'BUY', qty: '1', price: '10.000',
          reduceOnly: false, status: 'FILLED', terminal: true, filled: '1', average: '10.000', at: f.flags.now },
      ];
    });
    const s = await f.state();
    assert.equal(s.job!.pendingHedge, undefined);
    const resume = () => f.control('resume-hedge', { uid: '42', residualQty: '1', revision: s.revision });
    if (scene === '缺号') {
      f.flags.identities[legacyKoruSymbol('BINANCE')] = ['', ''];
      await assert.rejects(resume(), /BINANCE 持仓编号/);
      assert.equal(f.sent, 0);
      return;
    }
    await resume();
    const intent = f.ledger().job!.pendingHedge!;
    assert.equal(intent.manual, true);
    if (scene === '换空腿后重启') {
      f.flags.identities[legacyKoruSymbol('BINANCE')] = ['9521', String(f.flags.now)];
      f.restart();
      await f.run(8);
      assert.equal(f.sent, 0);
      assert.equal(f.ledger().job!.done, '23');
      assert.equal(f.ledger().job!.autoResume, undefined);
      return;
    }
    if (scene === '成交后换首腿') f.flags.onPlaced = order => {
      f.flags.identities[legacyKoruSymbol('GATE')] = ['9521', String(order.at)];
    };
    await f.service.tick();
    const { job, owned } = f.ledger();
    assert.deepEqual(f.orders.map(o => [o.side, o.qty, o.reduceOnly]), [['SELL', '1', false]], job!.message);
    assert.ok(f.orders[0].text.startsWith('koru-h-' + intent.batchId + '-'));
    assert.deepEqual(owned, { GATE: '175.8', BINANCE: '-175.8', OKX: '0' });
    assert.equal(job!.done, '24');
    assert.equal(job!.batches, 24);
    assert.equal(job!.pendingHedge, null);
    assert.equal(job!.status, scene === '同仓' ? 'running' : 'review', job!.message);
    assert.equal(job!.autoResume?.koruBasis, undefined);
    assert.equal(job!.autoResume?.restoreClose, undefined);
    if (scene !== '同仓') {
      assert.equal(job!.autoResume, undefined);
      f.restart();
      await f.run(10);
      assert.equal(f.sent, 1);
    }
  });
});

async function pausedResidual(t: TestContext, action = 'pause') {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  f.flags.onPlaced = o => { f.flags.identities[legacyKoruSymbol(o.venue as LegacyVenue)] = [o.id, String(o.at)]; };
  await f.start({ mode: 'fok' });
  await f.service.tick();
  const job = f.ledger().job!;
  assert.equal(job.status, 'review', job.message);
  assert.ok(job.autoResume?.koruBasis?.gate);
  if (action === 'pause') await f.control(action);
  else {
    const s = f.service.readonlyState();
    await f.command('portfolio', { action, bindingVersion: s.bindingVersion, version: s.portfolio!.version });
  }
  f.flags.place = () => undefined;
  const resume = async () => f.control('resume-hedge', { uid: '42', residualQty: '15', mode: 'fok', revision: (await f.state()).revision });
  return { f, resume, prior: job.autoResume.koruBasis };
}

test('CX-KORU-PLAN-TRUNC 暂停和人工补对冲期间截断列表先见异号，重启不得误认原仓或续发', async t => {
  for (const manual of [false, true]) for (const change of [true, false]) {
    await t.test((manual ? '人工补空迟到' : '暂停原批') + (change ? '异号' : '同仓'), async t => {
      const { f, resume } = await pausedResidual(t);
      if (manual) {
        await resume();
        f.flags.hidden = true;
        await f.service.tick();
        assert.equal(f.ledger().job!.pending?.text, f.orders[1].text);
      }
      const symbol = legacyKoruSymbol(manual ? 'BINANCE' : 'GATE');
      const [id, created] = f.flags.identities[symbol], sent = f.sent;
      const api = createClient({ key: 'fixture', secret: 'fixture' }, async url => {
        const path = new URL(String(url)).pathname.split('crossex/')[1];
        if (path === 'positions') return Response.json([{
          symbol, user_id: '42', position_qty: manual ? '-15' : '15', margin_mode: 'CROSS', position_side: 'NONE',
          position_id: change ? '9521' : id, create_time: created, update_time: String(f.flags.now),
        }], { headers: { 'x-pagination-total': '2' } });
        if (path === 'positions/leverage') return Response.json({ [symbol]: '10' });
        if (path === 'accounts') return Response.json({ user_id: '42', account_mode: 'CROSS_EXCHANGE',
          position_mode: 'SINGLE', exchange_type: 'CROSSEX', initial_margin: '0', maintenance_margin: '0',
          maintenance_margin_rate: '0', initial_margin_rate: '0', available_margin: '100000', margin_balance: '100000' });
        return Response.json([]);
      }, undefined, '42', undefined, () => [symbol]);
      const error = await api.account(undefined, undefined, { requireComplete: true }).catch(e => e);
      assert.ok(error instanceof Error);
      let observed = false;
      f.flags.beforeAccount = () => { observed = true; throw error; };
      await f.state();
      assert.ok(observed);
      const prior = f.ledger();
      assert.equal(prior.owned.BINANCE, '0');
      assert.equal(prior.job!.autoResume?.koruBasis, undefined);
      if (manual) {
        assert.equal(prior.job!.koruPlanBasis!.firstShort?.text, f.orders[1].text);
        assert.equal(prior.job!.koruPlanBasis!.short, undefined);
      } else assert.equal(prior.job!.koruPlanBasis!.positionVeto?.GATE === null, change);
      f.flags.beforeAccount = () => {};
      f.flags.onPlaced = () => {};
      f.flags.hidden = false;
      f.restart();
      if (manual) {
        await f.run(40);
        const { job } = f.ledger();
        assert.equal(job!.pending, null);
        assert.equal(job!.done, change ? '15' : '45', job!.message);
        assert.equal(f.sent, sent + (change ? 0 : 4));
        if (change) assert.equal(job!.autoResume, undefined);
      } else {
        const result = await resume().then(() => '', e => String(e));
        await f.service.tick();
        assert.equal(f.sent, sent + Number(!change), result);
        if (change) assert.match(result, /持仓编号|持仓归属/);
        assert.equal(f.ledger().job!.done, change ? '0' : '15');
      }
    });
  }
});

test('CX-KORU-PAUSE-RECOVERY 待核暂停只撤权，换号重启和旧号回流都不能补空，同仓须明确确认', async t => {
  for (const action of ['pause', 'pause-opens', 'halt']) for (const scene of ['换仓', '同仓', '旧号回流']) {
    await t.test(action + ' ' + scene, async t => {
      const { f, resume, prior } = await pausedResidual(t, action);
      const { sent } = f, gate = legacyKoruSymbol('GATE'), original = f.flags.identities[gate];
      assert.equal(f.ledger().job!.autoResume, undefined);
      if (scene !== '同仓') f.flags.identities[gate] = ['989', original[1]];
      if (scene === '旧号回流') {
        await f.state();
        f.flags.identities[gate] = original;
      }
      f.restart();
      await f.run(6);
      assert.equal(f.sent, sent);
      assert.equal(f.ledger().job!.autoResume, undefined);
      if (scene === '同仓') {
        assert.deepEqual(f.ledger().job!.koruPlanBasis, prior);
        await resume();
        await f.service.tick();
        assert.equal(f.sent, sent + 1);
        assert.deepEqual(f.orders.map(o => [o.venue, o.side, o.qty]), [['GATE', 'BUY', '15'], ['BINANCE', 'SELL', '15']]);
        assert.equal(f.ledger().job!.done, '15');
      } else {
        const error = await resume().then(() => '', e => String(e));
        await f.service.tick();
        assert.equal(f.sent, sent, JSON.stringify(f.orders.map(o => [o.venue, o.side, o.qty])));
        assert.match(error, /持仓编号|持仓归属/);
        const after = f.ledger();
        assert.equal(after.inBatch, true);
        assert.equal(after.job!.autoResume, undefined);
        assert.equal(after.job!.done, '0');
        assert.equal(after.job!.koruPlanBasis?.text, prior.text);
        assert.deepEqual(after.owned, { GATE: '15', BINANCE: '0', OKX: '0' });
      }
    });
  }
});

test('CX-KORU-PLAN-LATE 暂停或停止的原批迟到核空只认首见仓号，核清后不自动续发', async t => {
  for (const action of ['pause', 'stop']) for (const change of [false, true]) {
    await t.test(action + (change ? ' 换仓' : ' 同仓'), async t => {
      const f = await fixture(t);
      f.flags.place = async i => {
        if (i.venue === 'GATE') await f.control(action);
        return i.qty;
      };
      f.flags.onPlaced = o => {
        f.flags.identities[legacyKoruSymbol(o.venue as LegacyVenue)] = [o.id, String(o.at)];
        if (o.venue === 'BINANCE') f.flags.hidden = true;
      };
      await f.start({ mode: 'fok' });
      await f.service.tick();
      const short = f.orders[1];
      assert.equal(f.ledger().job!.pending?.text, short.text);
      await f.state();
      assert.equal(f.ledger().owned.BINANCE, '0');
      if (change) f.flags.identities[legacyKoruSymbol('BINANCE')] = ['991', String(short.at)];
      f.flags.hidden = false;
      f.restart();
      await f.run(10);
      const { job, owned, inBatch } = f.ledger();
      assert.equal(job!.pending, null);
      assert.equal(job!.done, '15');
      assert.equal(job!.autoResume, undefined);
      assert.equal(f.sent, 2);
      assert.equal(owned.BINANCE, '-15');
      assert.equal(inBatch, change, job!.message);
      assert.equal(job!.status, change ? 'review' : action === 'pause' ? 'paused' : 'stopped');
      assert.equal(Boolean(job!.koruPlanBasis?.short), !change, job!.message);
      if (change) {
        f.flags.identities[legacyKoruSymbol('BINANCE')] = [short.id, String(short.at)];
        f.restart();
        await f.run(10);
        assert.equal(f.ledger().inBatch, true);
        assert.equal(f.sent, 2);
      } else if (action === 'pause') {
        f.flags.onPlaced = () => {};
        f.flags.place = () => undefined;
        await f.control('resume', { uid: '42', remaining: '30', mode: 'fok', revision: (await f.state()).revision });
        await f.run(30, status(f, 'completed'));
        assert.equal(f.sent, 6);
      }
    });
  }
});

test('CX-KORU-PLAN-LATE 人工继续等价差后首次空腿数量滞后或原号迟到，同仓核清后仅续剩余批次', async t => {
  for (const scene of ['数量滞后', '原号迟到', '异号', '错批', '缺仓号']) await t.test(scene, async t => {
    const { f, resume } = await pausedResidual(t);
    await resume();
    const short = legacyKoruSymbol('BINANCE');
    f.flags.onPlaced = o => {
      f.flags.identities[short] = scene === '缺仓号' ? ['', ''] : [o.id, String(o.at)];
      if (scene === '数量滞后') f.a.positions.BINANCE = '-4';
      else f.flags.hidden = true;
    };
    await f.service.tick();
    const order = f.orders[1], { sent } = f;
    assert.equal(order.filled, '15');
    await f.state();
    const prior = f.ledger();
    assert.equal(prior.inBatch, true);
    assert.equal(prior.job!.koruPlanBasis!.firstShort?.text, order.text);
    assert.equal(prior.job!.koruPlanBasis!.short, undefined);
    assert.equal(prior.job!.pending?.text, scene === '数量滞后' ? undefined : order.text);
    assert.equal(prior.job!.autoResume?.koruBasis, undefined);
    f.flags.onPlaced = () => {};
    f.flags.hidden = false;
    f.a.positions.BINANCE = '-15';
    if (scene === '异号') f.flags.identities[short] = ['998', String(order.at)];
    if (scene === '缺仓号') f.flags.identities[short] = [order.id, String(order.at)];
    f.restart(scene === '错批' ? s => { s.job!.koruPlanBasis!.manualBatch = randomUUID(); } : undefined);
    await f.run(40);
    const { job } = f.ledger();
    assert.equal(job!.pending, null);
    assert.equal(f.orders.filter(o => o.text === order.text).length, 1);
    const cleared = scene === '原号迟到' || scene === '数量滞后';
    assert.equal(job!.done, cleared ? '45' : '15', job!.message);
    assert.equal(f.sent, sent + (cleared ? 4 : 0));
    if (!cleared) assert.equal(job!.autoResume, undefined);
    else assert.equal(job!.status, 'completed');
  });
});

test('RPI 分批任务对冲失败后同样自动补齐并续跑', async t => {
  const f = await fixture(t);
  let refused = 0;
  f.flags.place = i => i.tif === 'IOC' && !refused++ ? '0' : undefined;
  await f.start({ mode: 'rpi', qty: '20', slice: '10' });
  await f.run(200, status(f, 'completed'));
  assert.equal(texts(f, 'koru-bh-').length, 1);
  assert.deepEqual(f.a.positions, { GATE: '20', BINANCE: '-20', OKX: '0' });
});

test('CX-KORU-PLAN-GATE 空腿在途见 Gate 换仓，旧号回流后重启不能结批或恢复剩余计划', async t => {
  for (const manual of [false, true]) for (const changed of [false, true]) {
    await t.test((manual ? '人工继续' : '普通暂停') + (changed ? ' 换仓' : ' 同仓'), async t => {
      const f = manual ? await pausedResidual(t).then(async ({ f, resume }) => { await resume(); return f; }) : await fixture(t);
      if (!manual) {
        f.flags.place = async i => {
          if (i.venue === 'GATE') await f.control('pause');
          return i.qty;
        };
        await f.start({ mode: 'fok' });
      }
      f.flags.onPlaced = o => {
        f.flags.identities[legacyKoruSymbol(o.venue as LegacyVenue)] = [o.id, String(o.at)];
        if (o.venue === 'BINANCE') f.flags.hidden = true;
      };
      await f.service.tick();
      const gate = legacyKoruSymbol('GATE'), original = f.flags.identities[gate], { sent } = f;
      const short = f.orders[1];
      assert.equal(f.ledger().job!.pending?.text, short.text);
      if (changed) f.flags.identities[gate] = ['989', original[1]];
      await f.state();
      assert.equal(f.ledger().owned.BINANCE, '0');
      f.flags.identities[gate] = original;
      f.flags.hidden = false;
      f.flags.place = () => undefined;
      f.flags.onPlaced = () => {};
      if (changed) await assert.rejects(f.control('reconcile'), /GATE 持仓编号/);
      else await f.control('reconcile');
      const checked = f.ledger();
      assert.equal(checked.job!.pending, null);
      assert.equal(checked.job!.done, '15');
      assert.equal(checked.inBatch, changed);
      if (!changed && manual && checked.job!.autoResume) await f.control('pause');
      f.restart();
      await f.run(8);
      const resume = async () => f.control('resume', { uid: '42', remaining: '30', mode: 'fok', revision: (await f.state()).revision });
      const error = await resume().then(() => '', e => String(e));
      await f.run(30);
      const after = f.ledger();
      assert.equal(f.sent, sent + (changed ? 0 : 4), after.job!.message);
      assert.equal(after.inBatch, changed);
      assert.equal(after.job!.done, changed ? '15' : '45');
      assert.equal(f.orders.filter(o => o.text === short.text).length, 1);
      if (changed) {
        assert.match(error, /当前状态/);
        assert.equal(after.job!.status, 'review');
        assert.equal(after.job!.autoResume, undefined);
      } else assert.equal(after.job!.status, 'completed');
    });
  }
});

test('CX-KORU-PAUSE-HEDGE 自动补空发出后暂停，迟到原号只核原仓，换号或缺证均不得结批续发', async t => {
  for (const mode of ['fok', 'rpi'] as const) for (const scene of ['未暂停', '同仓', '换号', '缺标记']) {
    await t.test(mode + ' ' + scene, async t => {
      const f = await fixture(t), symbol = legacyKoruSymbol('BINANCE');
      f.flags.place = i => i.venue === 'BINANCE' && !i.text.startsWith('koru-bh-') ?
        (mode === 'rpi' ? '0' : REFUSED) : undefined;
      f.flags.onPlaced = o => {
        if (!o.text.startsWith('koru-bh-')) return;
        f.flags.identities[symbol] = [o.id, String(o.at)];
        f.flags.hidden = f.flags.lost = true;
      };
      await f.start({ mode, qty: '20', slice: '10' });
      await f.run(10, async () => texts(f, 'koru-bh-').length === 1);
      const [repair] = texts(f, 'koru-bh-'), { sent } = f;
      assert.equal(repair.filled, '10');
      assert.equal(f.ledger().job!.autoResume!.koruHedge, repair.text);
      // 暂停确认时全户仓量仍滞后，首次非空读数在撤权后、查明原单前才到达。
      f.a.positions.BINANCE = '0';
      if (scene === '缺标记') f.restart(s => { delete s.job!.autoResume!.koruHedge; });
      if (scene !== '未暂停') await f.control('pause');
      f.a.positions.BINANCE = '-4';
      await f.state();
      const seen = f.ledger();
      assert.equal(seen.job!.pending?.text, repair.text);
      assert.equal(seen.owned.BINANCE, '0');
      if (scene !== '未暂停') assert.equal(seen.job!.autoResume, undefined);
      f.flags.place = () => undefined;
      f.flags.onPlaced = () => {};
      f.flags.hidden = f.flags.lost = false;
      f.a.positions.BINANCE = '-10';
      if (scene === '换号') f.flags.identities[symbol] = ['982', String(repair.at)];
      f.restart();
      await f.run(30);
      const after = f.ledger(), job = after.job!;
      assert.equal(job.pending, null);
      assert.equal(texts(f, 'koru-bh-').length, 1);
      if (scene === '未暂停') {
        assert.equal(job.status, 'completed', job.message);
        assert.equal(job.done, '20');
        assert.equal(f.sent, sent + 2);
        return;
      }
      const same = scene === '同仓';
      assert.equal(job.autoResume, undefined);
      assert.equal(job.done, '10');
      assert.deepEqual(after.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
      assert.equal(f.sent, sent);
      assert.equal(after.inBatch, !same, job.message);
      assert.equal(job.status, same ? 'paused' : 'review', job.message);
      assert.equal(Boolean(job.koruPlanBasis?.short), same);
      if (scene !== '缺标记') assert.equal(seen.job!.koruPlanBasis!.firstShort?.text, repair.text);
      f.flags.identities[symbol] = [repair.id, String(repair.at)];
      f.restart();
      await f.run(10);
      assert.equal(f.ledger().inBatch, !same);
      assert.equal(f.ledger().job!.autoResume, undefined);
      assert.equal(f.sent, sent);
    });
  }
});

test('CX-KORU-SHORT-REPAIR 首次自动补空 FOK 按原号跨重启核实，RPI 和双 FOK 均不重复入账', async t => {
  for (const mode of ['rpi', 'fok'] as const) for (const scene of ['同步', '迟到', '缺自动原号', '批次不符', '新仓']) {
    await t.test(mode + ' ' + scene, async t => {
      const f = await fixture(t);
      let first = true;
      f.flags.place = intent => {
        if (intent.venue !== 'BINANCE' || !first) return;
        first = false;
        return mode === 'rpi' ? '0' : REFUSED;
      };
      f.flags.onPlaced = order => {
        if (!order.text.startsWith('koru-bh-')) return;
        f.flags.identities[legacyKoruSymbol('BINANCE')] = [order.id, String(order.at + (scene === '新仓' ? 1 : 0))];
        if (scene !== '同步') f.flags.hidden = f.flags.lost = true;
      };
      await f.start({ mode, qty: '20', slice: '10' });
      await f.run(10, async () => texts(f, 'koru-bh-').length === 1);
      const [repair] = texts(f, 'koru-bh-');
      assert.equal(repair.tif, 'FOK');
      assert.equal(repair.filled, '10');
      const { sent } = f;
      if (scene !== '同步') {
        const prior = f.ledger();
        assert.equal(prior.job!.pending!.text, repair.text);
        assert.equal(prior.job!.autoResume!.koruHedge, repair.text);
        assert.equal(prior.pendingAt, repair.at);
        assert.equal(prior.owned.BINANCE, '0');
        f.restart(s => {
          if (scene === '缺自动原号') delete s.job!.autoResume!.koruHedge;
          if (scene === '批次不符') s.job!.pendingHedge!.batchId = randomUUID();
        });
        await f.run(4);
        assert.equal(f.ledger().job!.pending?.text, repair.text);
        assert.equal(f.sent, sent);
        f.flags.hidden = f.flags.lost = false;
        f.restart();
        await f.run(30, async () => !f.ledger().job!.pending);
      }
      const recovered = f.ledger().job!;
      const valid = scene === '同步' || scene === '迟到';
      assert.equal(recovered.done, '10');
      assert.equal(!!recovered.autoResume?.koruBasis?.short, valid, recovered.message);
      f.restart();
      await f.run(30);
      const { job, owned } = f.ledger();
      assert.equal(job!.done, valid ? '20' : '10', job!.message);
      assert.equal(f.sent, sent + (valid ? 2 : 0));
      assert.equal(texts(f, 'koru-bh-').length, 1);
      assert.equal(texts(f, 'koru-br-').length, 0);
      assert.deepEqual(owned, valid ? { GATE: '20', BINANCE: '-20', OKX: '0' } : { GATE: '10', BINANCE: '-10', OKX: '0' });
    });
  }
});

test('普通 Maker 恢复只有汇总账户、无逐币审计和推送时不能自动补齐', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.tif === 'IOC' ? '0' : undefined;
  await f.start({ mode: 'maker', qty: '20', slice: '10' });
  await f.run(2);
  assert.equal(texts(f, 'koru-bh-').length, 0);
  assert.equal((await f.job()).status, 'review');
  assert.deepEqual(f.a.positions, { GATE: '10', BINANCE: '0', OKX: '0' });
});

test('降级期间用户重新继续又暂停的任务，再次升级后不唤醒；授权未变时照常续跑', async t => {
  for (const touched of [true, false]) {
    const f = await fixture(t);
    await f.start();
    await f.run(1);
    f.restart(s => {
      s.job!.status = 'paused';
      s.job!.nextAt = null;
      if (touched) s.job!.validUntil += 5000;
    });
    assert.ok((await f.job()).autoResume);
    assert.equal((await f.state()).autoRecovering, !touched);
    if (!touched) await f.run(60, status(f, 'completed'));
    else {
      await f.run(300);
      assert.equal(f.orders.length, 2);
      assert.equal((await f.job()).status, 'paused');
      assert.equal((await f.job()).autoResume?.attempts, 0);
      assert.deepEqual(f.notices, []);
    }
  }
});

test('委托身份冲突、ADL 待核时服务端不自动处理，页面状态同步为需人工处理', async t => {
  for (const kind of ['identity', 'adl', 'none'] as const) {
    const f = await fixture(t);
    f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
    await f.start();
    await f.service.tick();
    f.restart(s => {
      if (kind === 'identity') s.pendingIdentityConflict = true;
      if (kind === 'adl') s.adl = { seen: [], incident: { id: 'a', at: f.flags.now, status: 'checking', message: 'ADL 待核' } } as unknown as Ledger['adl'];
    });
    assert.equal((await f.state()).autoRecovering, kind === 'none', kind);
    f.flags.place = () => undefined;
    await f.run(30);
    assert.equal(f.orders.length > 1, kind === 'none', kind);
  }
});

test('开仓任务空腿多于多腿、空腿挂单模式出现单腿时不下单，直接通知人工', async t => {
  const f = await fixture(t);
  await f.start();
  await f.run(1);
  f.a.positions.BINANCE = '-20';
  f.restart(s => { s.owned.BINANCE = '-20'; });
  await f.run(60, async () => !(await f.job()).autoResume);
  assert.match((await f.job()).message, /空腿多于多腿.*已停止自动恢复/);
  assert.equal(f.orders.length, 2);
  assert.equal(f.notices.length, 1);

  const g = await fixture(t);
  g.flags.place = i => i.venue === 'GATE' ? REFUSED : undefined;
  await g.start({ mode: 'maker', makerLeg: 'B', qty: '20', slice: '10' });
  await g.run(120, async () => !(await g.job()).autoResume);
  assert.match((await g.job()).message, /存在单腿.*已停止自动恢复/);
  assert.equal(texts(g, 'koru-b').length, 0);
  assert.equal(g.notices.length, 1);
});

test('除息、KORU/EWY 名义组合和单批计划不授予自动续跑', () => {
  assert.equal(canAutoResume(plan), true);
  assert.equal(canAutoResume({ ...plan, qty: plan.slice }), false);
  assert.equal(canAutoResume({ ...plan, dividendMandate: {} as NonNullable<Plan['dividendMandate']> }), false);
  const korea = PAIR_PRESETS.find(p => p.legB.symbol.includes('EWY') && p.legA.venue === 'BINANCE' && p.ratio === '3');
  assert.ok(korea);
  assert.equal(canAutoResume({ ...plan, pair: korea }), false);
});

test('残腿首次立即补齐，后续快速重试，新残腿不继承旧退避', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  await f.start();
  await f.service.tick();
  const found = f.flags.now;
  const tries: number[] = [];
  f.flags.beforePlace = async i => { if (i.text.startsWith('koru-bh-')) tries.push(f.flags.now - found); };
  await f.service.tick();
  assert.deepEqual(tries, [0]);
  for (let i = 0; i < 50; i++) { f.flags.now += 10; await f.service.tick(); }
  assert.deepEqual(tries, [0, 100, 350]);

  const g = await fixture(t);
  let reject = true;
  g.flags.place = i => i.text.startsWith('koru-h-') && reject ? REFUSED : undefined;
  await g.start();
  await g.service.tick();
  g.a.openBlocked = '保证金率不足';
  for (let i = 0; i < 40; i++) { g.flags.now += 1000; await g.service.tick(); }
  assert.ok((await g.job()).autoResume!.attempts > 3);
  g.a.openBlocked = null;
  await g.run(60, async () => net(g) === '0');
  await g.run(60, async () => net(g) === '15');
  const { sent } = g, at = g.flags.now;
  reject = false;
  await g.service.tick();
  assert.equal(g.sent, sent + 1);
  assert.equal(g.flags.now, at);
  assert.equal(net(g), '0');
});

test('零头低于补齐腿最小委托量时直接减仓，不空等补齐失败', async t => {
  const f = await fixture(t);
  let dust = true;
  f.flags.place = i => {
    if (i.tif !== 'IOC' || !dust) return undefined;
    dust = false;
    return '9.6';
  };
  await f.start({ mode: 'maker', qty: '20', slice: '10' });
  await f.service.tick();
  assert.equal(net(f), '0.4');
  await f.service.tick();
  assert.equal(net(f), '0');
  assert.equal(texts(f, 'koru-bh-').length, 0);
  assert.deepEqual(texts(f, 'koru-br-').map(o => [o.venue, o.side, o.qty, o.reduceOnly]), [['GATE', 'SELL', '0.4', true]]);
  assert.equal(f.ledger().job!.autoResume!.lastReductionAt, undefined);
  assert.equal(f.ledger().job!.autoResume!.nextAt, f.flags.now);
  await f.run(120, status(f, 'completed'));
  assert.equal(net(f), '0');
});

test('CX-RETRY-TINY 零头只减连续四次未成交也不算补齐失败，第五次成交不加重开冷却', async t => {
  for (const kind of ['拒单', '核零', '迟到核零', '临发拦截']) await t.test(kind, async t => {
    const f = await fixture(t);
    const reasons: string[] = [];
    f.flags.beforePlace = async i => {
      if (!i.text.startsWith('koru-br-')) return;
      reasons.push(f.ledger().job!.autoResume!.koruReduction!.reason);
      if (kind === '临发拦截' && reasons.length <= 4) f.flags.now += 7_000;
    };
    f.flags.place = i => {
      if (i.tif === 'IOC') return '9.6';
      if (i.reduceOnly && reasons.length <= 4) return kind === '拒单' ? REFUSED : '0';
    };
    f.flags.onPlaced = o => {
      if (kind === '迟到核零' && o.filled === '0') f.flags.hidden = f.flags.lost = true;
    };
    await f.start({ mode: 'maker', qty: '30', slice: '10', intervalSec: 1 });
    await f.service.tick();
    const { sent } = f;
    for (let i = 0; i < 5; i++) {
      f.flags.now += 2_000;
      f.flags.hidden = f.flags.lost = false;
      if (i) f.restart();
      await f.service.tick();
    }
    assert.deepEqual(reasons, Array(5).fill('dust'));
    assert.equal(f.sent - sent, kind === '临发拦截' ? 1 : 5);
    const auto = f.ledger().job!.autoResume!;
    assert.equal(auto.attempts, 5);
    assert.equal(auto.reduces, 1);
    assert.equal(auto.lastReductionAt, undefined);
    assert.equal(auto.nextAt, f.flags.now);
    assert.equal(texts(f, 'koru-br-').at(-1)!.filled, '0.4');
    assert.equal(net(f), '0');
  });
});

test('补齐连续失败减仓后隔开再开仓，短时故障不会几秒内用完减仓次数', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' && !i.reduceOnly ? REFUSED : undefined;
  await f.start();
  await f.run(60, async () => texts(f, 'koru-br-').length === 1);
  const opened = f.orders.length, reducedAt = f.flags.now;
  await f.run(14);
  assert.equal(f.orders.length, opened);
  await f.run(60, async () => f.orders.length > opened);
  assert.ok(f.flags.now - reducedAt >= 15_000);
  await f.run(10);
  assert.equal((await f.job()).autoResume!.reduces, 2);
});

test('CX-RETRY-PROGRESS 开仓 IOC 同步和重启后核清的零头均计入同进度三次只减，第二次等满 30 秒', async t => {
  for (const mode of ['rpi', 'maker'] as const) for (const late of [false, true]) {
    await t.test(mode + (late ? ' 迟到' : ' 同步'), async t => {
      const f = await fixture(t);
      f.flags.place = i => i.venue !== 'BINANCE' ? undefined
        : i.tif === 'IOC' && !f.orders.some(o => o.tif === 'IOC') ? '9.6' : REFUSED;
      f.flags.onPlaced = o => {
        if (o.tif === 'IOC') f.flags.identities[legacyKoruSymbol('BINANCE')] ??= [o.id, String(o.at)];
        if (late && o.tif === 'IOC') f.flags.lost = f.flags.hidden = true;
      };
      await f.start({ mode, qty: '30', slice: '10', intervalSec: 1 });
      await f.service.tick();
      if (late) {
        assert.equal(f.ledger().job!.ioc!.text, f.orders.at(-1)!.text);
        f.flags.lost = f.flags.hidden = false;
        f.restart();
      }
      await f.run(10, async () => texts(f, 'koru-br-').length === 1);
      const first = f.ledger().job!.autoResume!;
      if (late) f.restart();
      await f.run(20, async () => texts(f, 'koru-br-').length === 2);
      const second = f.ledger().job!.autoResume!;
      if (late) f.restart();
      const { sent } = f;
      await f.run(29);
      const blocked = f.sent === sent;
      await f.run(110);
      const job = f.ledger().job!;
      assert.deepEqual(texts(f, 'koru-br-').map(o => o.qty), ['0.4', '10', '10']);
      assert.deepEqual([first.done, first.reduces, first.lastReductionAt], ['9.6', 1, undefined]);
      assert.equal(second.reduces, 2);
      assert.equal(second.nextAt, texts(f, 'koru-br-')[1].at + 30_000);
      assert.ok(blocked);
      assert.equal(job.done, '9.6');
      assert.equal(job.autoResume, undefined);
      assert.match(job.message, /连续 3 次补齐失败并减仓/);
      assert.deepEqual(f.a.positions, { GATE: '9.6', BINANCE: '-9.6', OKX: '0' });
    });
  }
});

test('CX-RETRY-PROGRESS 迟到核清后按新缺口补齐，同一缺口只减核零和反复重启保留尝试窗口', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.tif === 'IOC' ? '6' : i.venue === 'BINANCE' ? REFUSED
    : i.reduceOnly && !texts(f, 'koru-br-').length ? '0' : undefined;
  f.flags.onPlaced = o => {
    if (o.tif === 'IOC') f.flags.identities[legacyKoruSymbol('BINANCE')] ??= [o.id, String(o.at)];
    if (o.tif === 'IOC' || o.filled === '0') f.flags.hidden = f.flags.lost = true;
  };
  await f.start({ mode: 'rpi', qty: '30', slice: '10', intervalSec: 1 });
  await f.service.tick();
  const ioc = f.ledger().job!.ioc!;
  const { sent } = f;
  f.restart();
  await f.run(2);
  assert.equal(f.ledger().job!.ioc!.text, ioc.text);
  assert.equal(f.sent, sent);
  f.flags.hidden = f.flags.lost = false;
  f.restart();
  await f.service.tick();
  const first = f.ledger().job!.autoResume!;
  assert.deepEqual([first.done, first.residual, first.residualAt, first.attempts, first.tries], ['6', '10/-6', f.flags.now, 1, 1]);
  await f.run(10, async () => texts(f, 'koru-br-').length === 1);
  const zero = texts(f, 'koru-br-')[0];
  assert.ok(zero.at - first.residualAt! >= 3000);
  const pending = f.ledger().job!.autoResume!;
  assert.equal(pending.koruReduction!.text, zero.text);
  assert.equal(pending.tries, 3);
  f.restart();
  await f.service.tick();
  assert.equal(f.ledger().job!.pending!.text, zero.text);
  assert.equal(texts(f, 'koru-br-').length, 1);
  f.flags.hidden = f.flags.lost = false;
  f.restart();
  await f.service.tick();
  assert.deepEqual(texts(f, 'koru-br-').map(o => o.filled), ['0', '4']);
  const settled = f.ledger().job!.autoResume!;
  assert.equal(settled.reduces, 1);
  assert.equal(settled.attempts, pending.attempts + 2);
  assert.equal(settled.tries, 0);
  assert.equal(settled.residualAt, undefined);
  assert.equal(settled.nextAt, f.flags.now + 15_000);
  assert.equal(net(f), '0');
});

test('CX-RETRY-LATE-ZERO 自动补空同步或跨重启核零均按原号计一次，连续三次后只减', async t => {
  for (const late of [false, true]) await t.test(late ? '迟到' : '同步', async t => {
    const f = await fixture(t);
    f.flags.place = i => i.text.startsWith('koru-h-') ? REFUSED : i.text.startsWith('koru-bh-') ? '0' : undefined;
    f.flags.onPlaced = o => {
      if (late && o.text.startsWith('koru-bh-')) f.flags.hidden = f.flags.lost = true;
    };
    await f.start({ intervalSec: 1 });
    await f.service.tick();
    const tries = [];
    for (let i = 0; i < 7 && !texts(f, 'koru-br-').length; i++) {
      f.flags.now += 2_000;
      if (late) f.restart();
      f.flags.hidden = f.flags.lost = false;
      await f.service.tick();
      if (texts(f, 'koru-br-').length) break;
      const job = f.ledger().job!;
      tries.push(job.autoResume!.tries);
      if (late) {
        assert.equal(job.autoResume!.koruHedge, job.pending!.text);
        const { sent } = f;
        f.restart();
        await f.service.tick();
        const still = f.ledger().job!;
        assert.equal(still.pending!.text, job.pending!.text);
        assert.equal(still.autoResume!.tries, job.autoResume!.tries);
        assert.equal(f.sent, sent);
      }
    }
    assert.deepEqual(tries, late ? [0, 1, 2] : [1, 2, 3]);
    const hedges = texts(f, 'koru-bh-');
    assert.equal(new Set(hedges.map(o => o.text)).size, 3);
    assert.deepEqual(hedges.map(o => o.filled), ['0', '0', '0']);
    assert.deepEqual(texts(f, 'koru-br-').map(o => o.filled), ['15']);
    assert.equal(f.ledger().job!.autoResume!.koruHedge, undefined);
    assert.equal(f.ledger().job!.autoResume!.reduces, 1);
    assert.equal(net(f), '0');
  });
});

async function rollback(t: TestContext, lost: boolean, failPost = false) {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  f.flags.onPlaced = o => {
    if (!o.text.startsWith('koru-br-')) return;
    f.flags.hidden = f.flags.lost = lost;
    if (failPost) f.flags.beforeAccount = () => {
      f.flags.beforeAccount = () => {};
      throw new Error('核仓中断');
    };
  };
  await f.start({ qty: '45', slice: '15', intervalSec: 1 });
  await f.run(30, async () => texts(f, 'koru-br-').length > 0);
  const order = texts(f, 'koru-br-')[0];
  assert.deepEqual([order.venue, order.side, order.filled, order.reduceOnly], ['GATE', 'SELL', '15', true]);
  assert.equal(net(f), '0');
  const job = f.ledger().job!;
  assert.equal(job.pending?.text, lost ? order.text : undefined);
  assert.equal(job.autoResume!.reduces, 1);
  if (lost) {
    assert.deepEqual(job.autoResume!.koruReduction, {
      text: order.text, batch: job.autoResume!.koruBasis!.text, reason: 'exhausted',
    });
    assert.equal(job.autoResume!.lastReductionAt, undefined);
  }
  f.flags.hidden = f.flags.lost = false;
  f.flags.onPlaced = () => {};
  f.flags.place = i => i.text.startsWith('koru-h-') ? REFUSED : undefined;
  return { f, order };
}

test('CX-RETRY-LEGACY 旧版或错批只减先核清原号，缺少预扣依据后撤销续开并交人工', async t => {
  for (const manual of [false, true]) await t.test(manual ? '错批人工核单' : '旧版重启核单', async t => {
    const { f, order } = await rollback(t, true);
    const { sent } = f;
    f.flags.hidden = true;
    f.restart(s => {
      const auto = s.job!.autoResume!;
      if (manual) auto.koruReduction!.batch = 'koru-f-' + randomUUID();
      else {
        delete auto.koruReduction;
        delete auto.koruBasis;
      }
    });
    await f.service.tick();
    assert.equal(f.ledger().job!.pending?.text, order.text);
    assert.equal(f.ledger().owned.GATE, '15');
    assert.equal(f.sent, sent);
    f.flags.hidden = false;
    f.restart();
    if (manual) await f.control('reconcile');
    else await f.service.tick();
    const settled = f.ledger();
    assert.equal(settled.job!.pending, null);
    assert.equal(settled.job!.lastOrders[0].text, order.text);
    assert.equal(settled.owned.GATE, '0');
    assert.equal(settled.job!.autoResume, undefined);
    assert.match(settled.job!.pushChecks![0].reason, /只减.*预扣/);
    f.restart();
    await f.run(60);
    assert.equal(f.sent, sent);
    assert.equal(f.ledger().job!.autoResume, undefined);
    assert.equal(texts(f, 'koru-br-').length, 1);
  });
});

test('CX-RETRY-LEGACY 旧版只减已入账但核仓中断，重启核实配平后也不能绕过缺证保护', async t => {
  const { f, order } = await rollback(t, false, true);
  const { sent } = f;
  f.restart(s => {
    assert.ok(s.inBatch);
    assert.equal(s.job!.pending, null);
    assert.equal(s.job!.lastOrders[0].text, order.text);
    assert.equal(s.owned.GATE, '0');
    const auto = s.job!.autoResume!;
    assert.deepEqual([auto.tries, auto.reduces], [3, 1]);
    delete auto.koruBasis;
    delete auto.koruReduction;
    delete auto.lastReductionAt;
    // 此处只缺少只减预扣依据，仍可检查所有拒单原号。缺失拒单索引的旧账单独回放。
    assert.ok(s.koruRefusals?.length);
    auto.nextAt = f.flags.now + 60_000;
  });
  await f.service.tick();
  const checked = f.ledger();
  assert.equal(checked.inBatch, false);
  assert.equal(checked.job!.lastOrders[0].text, order.text);
  assert.equal(checked.job!.autoResume, undefined);
  assert.match(checked.job!.message, /已停止自动恢复，请人工核对/);
  assert.match(checked.job!.pushChecks![0].reason, /只减.*预扣/);
  f.restart();
  await f.run(90);
  assert.equal(f.sent, sent);
  assert.equal(net(f), '0');
});

async function legacyReduction(t: TestContext, lost: boolean) {
  const { f, order } = await rollback(t, lost, !lost);
  const { sent } = f;
  f.restart(s => {
    const auto = s.job!.autoResume!;
    assert.deepEqual([auto.tries, auto.reduces], [3, 1]);
    delete auto.koruBasis;
    delete auto.koruReduction;
    delete auto.lastReductionAt;
    delete s.koruRefusals;
  });
  const preview = async () => {
    const state = await f.state();
    return { action: 'handoff', jobId: state.job!.id, bindingVersion: state.bindingVersion, revision: state.revision,
      version: state.portfolio!.handoffVersion!, portfolioKey: pairKey(state.activePair!) };
  };
  if (lost) {
    assert.equal((await f.state()).flatKoruHandoff, undefined);
    assert.equal(f.ledger().job!.pending?.text, order.text);
    f.flags.now += 10000;
    await assert.rejects(f.command('control', await preview()), /在途委托/);
    assert.equal(f.ledger().owned.GATE, '15');
  }
  await f.service.tick();
  f.restart();
  return { f, order, sent, preview };
}

test('CX-FLAT-HANDOFF 旧版只减原号核清且本账已平，重启只停发，显式双读交接才终止', async t => {
  for (const lost of [true, false]) await t.test(lost ? '只减回执丢失' : '只减已入账，核仓中断', async t => {
    const { f, order, sent, preview } = await legacyReduction(t, lost);
    await f.run(90);
    const s = f.ledger();
    assert.equal(s.koruHistoryMissing, true);
    assert.equal(s.inBatch, true);
    assert.equal(s.job!.status, 'review');
    assert.equal(s.job!.autoResume, undefined);
    assert.equal(s.job!.pending, null);
    assert.equal(s.job!.lastOrders[0].text, order.text);
    assert.deepEqual(s.owned, flat());
    assert.deepEqual(f.a.positions, flat());
    assert.equal(f.sent, sent);
    await assert.rejects(f.control('reconcile'), /拒单原号记录缺失/);
    const state = await f.state();
    assert.equal(state.flatKoruHandoff, true);
    await assert.rejects(f.control('handoff'), /在途委托/);
    const body = await preview();
    await assert.rejects(f.command('portfolio', { action: 'handoff-flat', version: body.version, bindingVersion: body.bindingVersion }));
    for (const patch of [{ revision: body.revision - 1 }, { bindingVersion: 'other' }, { version: body.version + 1 },
      { jobId: 'other' }, { portfolioKey: 'other' }, { confirm: false }, { flatKoruHandoff: true }]) {
      await assert.rejects(f.command('control', { ...body, ...patch }));
    }
    const request = { ...body, requestId: randomUUID() };
    const first = f.flags.now, reads: number[] = [];
    f.flags.accountResult = (a, complete) => { assert.ok(complete); reads.push(a.at); return a; };
    const receipt = await f.command('control', request);
    assert.deepEqual(await f.command('control', request), receipt);
    assert.deepEqual(reads, [first, first + 3000]);
    f.flags.accountResult = a => a;
    const closed = f.ledger();
    assert.equal(closed.inBatch, false);
    assert.equal(closed.koruHistoryMissing, undefined);
    assert.equal(closed.reservation, undefined);
    assert.equal(closed.job!.status, 'stopped');
    assert.equal(closed.job!.stopRequested, true);
    assert.equal(closed.job!.autoResume, undefined);
    assert.match(closed.job!.message, new RegExp('拒单原号记录缺失.*' + first + ' / ' + (first + 3000)));
    assert.deepEqual(closed.job!.lastOrders, s.job!.lastOrders);
    assert.deepEqual(closed.job!.pushChecks, s.job!.pushChecks);
    assert.equal(closed.job!.done, s.job!.done);
    assert.deepEqual(closed.costs, s.costs);
    f.restart();
    await f.run(90);
    assert.equal((await f.state()).flatKoruHandoff, undefined);
    await assert.rejects(f.command('control', await preview()));
    assert.equal(f.ledger().job!.status, 'stopped');
    assert.equal(texts(f, 'koru-br-').length, 1);
    assert.equal(f.sent, sent);
  });
});

test('CX-FLAT-HANDOFF 未等满、同户私读在途、异户、滞后或不完整账户、挂单、非平和版本变化都保留待核', async t => {
  const { f, sent, order, preview } = await legacyReduction(t, false);
  const body = await preview();
  const apply = () => f.command('control', body);
  f.flags.now += 9999;
  await assert.rejects(apply(), /10 秒/);
  f.flags.now++;
  let start!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<void>(resolve => { finish = resolve; });
  f.flags.beforeHistory = async () => { start(); await pending; };
  const reading = f.state();
  await started;
  try { await assert.rejects(apply(), /在途委托/); }
  finally { finish(); await reading; }
  const before = f.ledger();
  for (const second of [
    (a: Account) => ({ ...a, uid: '99' }),
    (a: Account) => ({ ...a, at: a.at - 1 }),
    (a: Account) => ({ ...a, at: a.at - 6000 }),
    (a: Account) => structuredClone(a), // 没有完整挂单列表凭证
    (a: Account) => ({ ...a, openOrders: [{ ...order, status: 'OPEN', terminal: false }] }),
    (a: Account) => ({ ...a, positions: { ...a.positions, GATE: '0.000001' } }),
    (a: Account) => ({ ...a, positionsBySymbol: { BINANCE_FUTURE_ETH_USDT: '-0.000001' } }),
    (a: Account) => ({ ...a, positionVersion: 'changed' }),
    () => { throw new Error('第二次回读失败'); },
  ]) {
    let reads = 0;
    f.flags.accountResult = a => ++reads === 2 ? second(a) : a;
    await assert.rejects(apply());
    assert.equal(reads, 2);
    assert.deepEqual(f.ledger(), before);
  }
  assert.equal(f.sent, sent);
});

test('CX-FLAT-HANDOFF 反证和共享组合占仓阻断，另一组合无仓且已停时保留其任务与修订', async t => {
  const { f, sent, preview } = await legacyReduction(t, false);
  const source = f.ledger();
  const request = async () => {
    f.flags.now += 10000;
    return f.command('control', await preview());
  };
  for (const patch of [{ pendingPositive: true }, { pendingConflict: true }, { pendingIdentityConflict: true },
    { koruRefusals: [] }, { koruHistoryMissing: undefined }]) {
    f.restart(s => { Object.assign(s, structuredClone(source), patch); });
    assert.equal((await f.state()).flatKoruHandoff, undefined);
    await assert.rejects(request());
    assert.equal(f.ledger().inBatch, true);
  }
  f.restart(s => { Object.assign(s, source); delete s.koruRefusals; }, peer => {
    peer.job = { ...source.job!, id: randomUUID(), plan: { ...plan, short: 'OKX' }, lastOrders: [],
      status: 'stopped', done: '1', stopRequested: true };
    peer.owned = { ...flat(), GATE: '1', OKX: '-1' };
  });
  await assert.rejects(request(), /全户实仓/);
  f.restart(undefined, peer => { peer.owned = flat(); peer.ownedBySymbol = {}; });
  const other = async () => (await f.state()).portfolio!.pairs.find(r => r.pair.legB.venue === 'OKX')!;
  const old = await other();
  assert.ok(old.job?.id);
  await request();
  const current = await other();
  assert.deepEqual(current.job, old.job);
  assert.equal(current.revision, old.revision);
  assert.equal(f.ledger().job!.status, 'stopped');
  assert.equal(f.sent, sent);
});

async function nextOpening(f: Fixture) {
  await f.run(45, async () => texts(f, 'koru-f-').length === 2);
  return texts(f, 'koru-f-')[1].at;
}

test('CX-KORU-RETRY 只减回执丢失重启后须等满冷却再开仓，新批拒单仍先补齐', async t => {
  const { f, order } = await rollback(t, true);
  const { sent } = f;
  f.restart();
  await f.service.tick();
  assert.equal(f.sent, sent);
  const settledAt = f.flags.now;
  const job = f.ledger().job!;
  assert.equal(job.pending, null);
  assert.equal(job.lastOrders[0].text, order.text);
  const opened = await nextOpening(f);
  assert.equal(opened - settledAt, 16_000, '只减发单至重开 ' + (opened - order.at) + 'ms');
  assert.equal(job.autoResume!.koruReduction, undefined);
  assert.equal(job.autoResume!.lastReductionAt, settledAt);
  assert.equal(job.autoResume!.tries, 0);
  assert.equal(job.autoResume!.residual, undefined);
  assert.equal(job.autoResume!.residualAt, undefined);
  assert.equal(job.autoResume!.reduces, 1);
  await f.service.tick();
  assert.equal(texts(f, 'koru-br-').length, 1);
  assert.equal(texts(f, 'koru-bh-').length, 1);
  assert.equal(f.ledger().job!.done, '15');
  assert.deepEqual(f.a.positions, { GATE: '15', BINANCE: '-15', OKX: '0' });
});

test('KORU 只减原号跨轮核清后冷却，下一批不沿用旧的三次补齐失败', async t => {
  const { f, order } = await rollback(t, true);
  f.flags.now += 10_000;
  await f.service.tick();
  const settledAt = f.flags.now;
  assert.equal(f.ledger().job!.lastOrders[0].text, order.text);
  const opened = await nextOpening(f);
  t.diagnostic('只减发单至重开 ' + (opened - order.at) + 'ms');
  await f.run(8, async () => f.orders.at(-1)!.text.startsWith('koru-b'));
  assert.deepEqual(f.orders.slice(-2).map(o => o.text.slice(0, 7)), ['koru-f-', 'koru-bh']);
  assert.ok(opened - settledAt >= 16_000, '只减发单至重开 ' + (opened - order.at) + 'ms');
  assert.equal(texts(f, 'koru-br-').length, 1);
});

test('KORU 只减入账后核仓中断，重启保留原号和冷却，核实配平后清理残腿', async t => {
  const { f, order } = await rollback(t, false, true);
  const interrupted = f.ledger();
  assert.equal(interrupted.inBatch, true);
  assert.equal(interrupted.job!.status, 'review');
  assert.equal(interrupted.job!.lastOrders[0].text, order.text);
  assert.equal(interrupted.job!.autoResume!.residual, '15/0');
  assert.equal(interrupted.job!.autoResume!.tries, 3);
  f.restart();
  f.flags.beforeAccount = () => { f.flags.beforeAccount = () => {}; throw new Error('仍未核实'); };
  await f.service.tick();
  assert.equal(f.ledger().job!.autoResume!.residualAt, interrupted.job!.autoResume!.residualAt);
  assert.equal(f.ledger().job!.autoResume!.tries, 3);
  f.restart();
  await f.service.tick();
  assert.equal(f.ledger().job!.autoResume!.tries, 0);
  const opened = await nextOpening(f);
  assert.ok(opened - order.at >= 16_000, '只减发单至重开 ' + (opened - order.at) + 'ms');
  assert.equal(interrupted.job!.autoResume!.lastReductionAt, order.at);
  assert.equal(texts(f, 'koru-br-').length, 1);
});

test('KORU 相同进度连续只减等待 15 秒和 30 秒，第二笔人工核单与重启不能重置次数', async t => {
  const { f, order } = await rollback(t, false);
  assert.equal(f.ledger().job!.autoResume!.lastReductionAt, order.at);
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  f.flags.onPlaced = o => {
    if (o.text.startsWith('koru-br-')) f.flags.hidden = f.flags.lost = true;
  };
  assert.equal(await nextOpening(f) - order.at, 16_000);
  await f.run(20, async () => texts(f, 'koru-br-').length === 2);
  const second = texts(f, 'koru-br-')[1];
  f.flags.hidden = f.flags.lost = false;
  assert.equal(f.ledger().job!.pending!.text, second.text);
  await f.control('reconcile');
  const a = f.ledger().job!.autoResume!;
  assert.equal(a.reduces, 2);
  assert.equal(a.lastReductionAt, f.flags.now);
  assert.equal(a.nextAt, f.flags.now + 30_000);
  assert.equal(a.tries, 0);
  assert.equal(a.residualAt, undefined);
  const { sent } = f;
  f.restart();
  f.flags.now += 29_999;
  await f.service.tick();
  assert.equal(f.sent, sent);
  f.flags.now++;
  await f.service.tick();
  assert.equal(f.ledger().job!.status, 'running');
  assert.equal(f.ledger().job!.autoResume!.reduces, 2);
  assert.equal(f.sent, sent);
});

test('接口返回 429 后按要求等待，不随快速重试继续请求', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  f.flags.limited = 5000;
  await f.start();
  await f.service.tick();
  const before = f.sent;
  await f.service.tick();
  assert.equal(f.sent, before);
  assert.match((await f.job()).message, /接口限频，5 秒后自动恢复/);
  // 仍在限频时也只推迟首次，不会一直等下去。
  f.flags.now += 5000;
  await f.service.tick();
  const { sent } = f, at = f.flags.now;
  assert.equal(sent, before + 1);
  f.flags.now += 4900;
  await f.service.tick();
  assert.equal(f.sent, sent);
  f.flags.limited = 0;
  f.flags.now = at + 5000;
  await f.service.tick();
  assert.equal(f.sent, sent + 1);
});

test('首次限频等待期间人工暂停后不再自动恢复', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  f.flags.limited = 5000;
  await f.start();
  await f.service.tick();
  await f.service.tick();
  const { sent } = f;
  await f.control('pause');
  f.flags.limited = 0;
  await f.run(60);
  assert.equal(f.sent, sent);
  assert.equal((await f.job()).autoResume, undefined);
});

test('同一原因的复查记录合并计数，不挤掉其他原因', () => {
  const job = {} as Job;
  logCheck(job, 1, '甲', '未通过');
  logCheck(job, 2, '乙', '未通过');
  for (let i = 0; i < 100; i++) logCheck(job, 3 + i, '甲', '通过');
  assert.deepEqual(job.pushChecks, [{ at: 102, reason: '甲', result: '通过', count: 101 }, { at: 2, reason: '乙', result: '未通过' }]);
});

test('CX-KORU-WAIT 双 FOK 空仓首成交等价差时保存原仓，换仓不得补空，同仓可只减', async t => {
  for (const changed of [true, false]) await t.test(changed ? '换仓补空' : '原仓回退', async t => {
    const f = await fixture(t);
    const key = 'GATE_FUTURE_KORU_USDT';
    f.flags.onPlaced = o => { if (o.text.startsWith('koru-f-')) f.flags.shortBid = '9.5'; };
    await f.start({ spreadBps: '0' });
    await f.service.tick();
    const waiting = f.ledger().job!;
    assert.equal(waiting.pendingHedge!.lastKind, 'spread');
    if (changed) f.flags.identities[key] = ['1001', '1600000000000'];
    else f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
    await f.run(75);
    assert.equal(texts(f, 'koru-bh-').length, 0);
    assert.equal(texts(f, 'koru-br-').length, changed ? 0 : 1);
    assert.equal(net(f), changed ? '15' : '0');
    assert.ok(waiting.autoResume?.koruBasis?.gate);
    if (changed) {
      assert.equal(f.sent, 1);
      assert.equal(f.ledger().job!.autoResume, undefined);
      delete f.flags.identities[key];
      f.restart();
      await f.run(4);
      assert.equal(f.sent, 1);
    }
  });
});

test('双 FOK 对冲零成后续发须核对原多仓和原空仓，换号停发且重启不重新授权', async t => {
  for (const action of ['open', 'close'] as const) for (const changed of [true, false]) {
    await t.test(action + (changed ? ' 换号' : ' 同仓'), async t => {
      const f = await fixture(t);
      await f.start({ qty: '45' });
      await f.run(60, status(f, 'completed'));
      const previous = f.sent;
      f.flags.place = i => i.text.startsWith('koru-h-') ? '0' : undefined;
      await f.start({ action, qty: '30', spreadBps: '-100' });
      await f.service.tick();
      assert.equal(f.sent, previous + 2);
      assert.equal(f.orders.at(-1)!.filled, '0');
      const key = action === 'open' ? 'GATE_FUTURE_KORU_USDT' : 'BINANCE_FUTURE_KORU_USDT';
      if (changed) f.flags.identities[key] = ['9521', '1600000000000'];
      f.flags.place = () => undefined;
      await f.run(4);
      assert.equal(f.sent, previous + (changed ? 2 : 3));
      assert.equal(net(f), changed ? (action === 'open' ? '15' : '-15') : '0');
      if (!changed) return;
      assert.equal(f.ledger().job!.autoResume, undefined);
      delete f.flags.identities[key];
      f.restart();
      await f.run(4);
      assert.equal(f.sent, previous + 2);
    });
  }
});

test('平仓只减入账后剩余空仓已换号，即使配平也不得继续下一批', async t => {
  for (const restart of [false, true]) await t.test(restart ? '跨重启核仓' : '当轮核仓', async t => {
    const f = await fixture(t);
    await f.start();
    await f.run(60, status(f, 'completed'));
    f.flags.place = i => i.text.startsWith('koru-h-') ? REFUSED : undefined;
    const key = 'BINANCE_FUTURE_KORU_USDT';
    f.flags.onPlaced = o => {
      if (!o.text.startsWith('koru-br-')) return;
      f.flags.identities[key] = ['9521', '1600000000000'];
      if (restart) f.flags.beforeAccount = () => { throw new Error('offline'); };
    };
    await f.start({ action: 'close', qty: '30', spreadBps: '-100' });
    await f.run(10, async () => texts(f, 'koru-br-').length === 1);
    assert.equal(net(f), '0');
    assert.equal(f.ledger().job!.done, '15');
    const { sent } = f;
    if (restart) {
      f.flags.beforeAccount = () => {};
      f.restart();
    }
    await f.run(10);
    assert.equal(f.sent, sent);
    assert.equal(f.ledger().job!.autoResume, undefined);
    assert.equal(f.ledger().owned.BINANCE, '-30');
  });
});

test('CX-KORU-BOTH 双 FOK 重启后原多仓依据缺失时不得补空', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  await f.start();
  await f.service.tick();
  assert.equal(net(f), '15');
  const { sent } = f;
  f.flags.place = () => undefined;
  f.restart(s => { delete s.job!.autoResume!.koruBasis!.gate; });
  await f.service.tick();
  assert.equal(f.sent, sent);
  assert.equal(net(f), '15');
});

test('CX-KORU-GUARD 对冲和补空意图落盘后复核全户，换号撤权，数量不同只阻止当次发送', async t => {
  for (const path of ['koru-h-', 'koru-bh-']) for (const issue of ['换号', '数量', '同仓']) {
    await t.test(path + issue, async t => {
      const f = await fixture(t);
      f.flags.place = i => i.text.startsWith('koru-h-') ? (path === 'koru-h-' ? '0' : REFUSED) : undefined;
      await f.start();
      await f.service.tick();
      assert.equal(net(f), '15');
      const { sent } = f;
      const key = 'GATE_FUTURE_KORU_USDT';
      let checked = 0;
      f.flags.place = () => undefined;
      f.flags.beforePlace = async i => {
        if (!i.text.startsWith(path)) return;
        assert.equal(f.ledger().job!.pending!.text, i.text);
        if (issue === '换号') f.flags.identities[key] = ['9521', '1600000000000'];
        if (issue === '数量') f.a.positions.GATE = '14';
        await f.state();
        if (issue === '换号') {
          delete f.flags.identities[key];
          await f.state();
        }
        checked++;
      };
      await f.run(3, async () => checked > 0);
      f.flags.beforePlace = async () => {};
      assert.equal(f.sent, sent + (issue === '同仓' ? 1 : 0));
      assert.equal(f.ledger().job!.pending, null);
      if (issue === '同仓') return assert.equal(net(f), '0');
      f.a.positions.GATE = '15';
      if (issue === '换号') {
        assert.equal(f.ledger().job!.autoResume, undefined);
        assert.equal(f.ledger().job!.status, 'review');
        f.restart();
        await f.run(10);
        assert.equal(f.sent, sent);
      } else {
        assert.ok(f.ledger().job!.autoResume);
        await f.run(10, async () => net(f) === '0');
        assert.equal(f.sent, sent + 1);
      }
    });
  }
});

test('CX-KORU-GUARD-AUTO 自动补空临发或在途见 Gate 换号即撤权，旧号回流只核已发原单', async t => {
  for (const sent of [false, true]) await t.test(sent ? '已发待核' : '临发拦截', async t => {
    const f = await fixture(t), symbol = legacyKoruSymbol('GATE');
    f.flags.place = i => i.text.startsWith('koru-h-') ? REFUSED : undefined;
    f.flags.onPlaced = o => {
      f.flags.identities[legacyKoruSymbol(o.venue as LegacyVenue)] = [o.id, String(o.at)];
      if (o.text.startsWith('koru-bh-')) f.flags.hidden = f.flags.lost = true;
    };
    await f.start({ mode: 'fok' });
    await f.service.tick();
    const before = f.sent, original = f.flags.identities[symbol], gate = f.ledger().job!.autoResume!.koruBasis!.text;
    let text = '';
    const replace = async () => {
      f.flags.identities[symbol] = ['989', original[1]];
      await f.state();
      f.flags.identities[symbol] = original;
      await f.state();
    };
    f.flags.beforePlace = async i => {
      if (!i.text.startsWith('koru-bh-')) return;
      text = i.text;
      if (!sent) await replace();
    };
    await f.run(3, async () => !!text);
    if (sent) await replace();
    const held = f.ledger().job!;
    assert.equal(held.autoResume, undefined);
    assert.equal(held.koruPlanBasis?.text, gate);
    assert.equal(held.koruPlanBasis?.positionVeto?.GATE, null);
    assert.equal(held.pending?.text, sent ? text : undefined);
    if (sent) assert.equal(held.koruPlanBasis?.pausedHedge?.text, text);
    f.flags.hidden = f.flags.lost = false;
    f.restart();
    await f.run(10);
    if (!sent) await assert.rejects(f.control('resume-hedge', {
      uid: '42', residualQty: '15', mode: 'fok', revision: (await f.state()).revision,
    }), /持仓编号|持仓归属/);
    const after = f.ledger();
    assert.equal(after.job!.pending, null);
    assert.equal(after.job!.done, sent ? '15' : '0');
    assert.equal(after.job!.autoResume, undefined);
    assert.equal(after.job!.status, 'review');
    assert.equal(after.inBatch, true);
    assert.equal(f.sent, before + Number(sent));
  });
});

test('双 FOK 正常归零后新仓使用新编号，首读与次批加仓都不误撤权', async t => {
  const f = await fixture(t);
  await f.start({ qty: '30' });
  await f.run(30, status(f, 'completed'));
  await f.start({ qty: '30', action: 'close', spreadBps: '-100' });
  await f.run(30, status(f, 'completed'));
  assert.deepEqual(f.a.positions, flat());
  f.flags.identities[legacyKoruSymbol('GATE')] = ['9521', String(f.flags.now)];
  f.flags.identities[legacyKoruSymbol('BINANCE')] = ['9522', String(f.flags.now)];
  const { sent } = f;
  await f.start({ qty: '30' });
  await f.run(30, status(f, 'completed'));
  assert.equal(f.sent, sent + 4);
  assert.deepEqual(f.ledger().owned, { GATE: '30', BINANCE: '-30', OKX: '0' });
});

test('KORU 临发按全户核实共享腿总量，其他合约换号不撤销本批授权', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  await f.start();
  await f.service.tick();
  const state = f.ledger();
  const peer = { ...state, job: null, inBatch: false, activePair: legacyKoruPair('OKX'),
    owned: { GATE: '6', BINANCE: '0', OKX: '-6' }, ownedBySymbol: undefined };
  const full = (qty: string, at = f.flags.now, id = '42') => withPositionEvidence({
    ...f.a, at, positions: { GATE: qty, BINANCE: '0', OKX: '-6' },
  }, { [legacyKoruSymbol('OKX')]: [id, '1600000000000'] });
  let latest = await full('21');
  const account = projectAccount(latest, { self: () => state, peers: () => [peer], observe() {}, availableDebit: () => '0' });
  assert.equal(account.positions.GATE, '15');
  let otherEpoch = 0;
  const check = koruDispatchGuard({
    book: { state } as Book, latestAccount: () => latest,
    positionEpoch: symbol => symbol === legacyKoruSymbol('OKX') ? otherEpoch : 0,
  }, reason => assert.fail(reason));
  check(account);
  latest = await full('21', f.flags.now, '43');
  otherEpoch++;
  check(account);
  latest = await full('20');
  assert.throws(() => check(account), /持仓/);
  latest = await full('21', f.flags.now - 1);
  assert.throws(() => check(account), /持仓/);
});

test('CX-RETRY-BOOKED 旧版只减已入账仍有累计量和次数，错批或缺预扣不能在核仓后续开', async t => {
  for (const wrong of [true, false]) await t.test(wrong ? '错批' : '缺预扣', async t => {
    const { f, order } = await rollback(t, false, true);
    const { sent } = f;
    f.restart(s => {
      const job = s.job!, auto = job.autoResume!, basis = auto.koruBasis!;
      assert.ok(s.inBatch && s.koruRefusals?.length);
      assert.deepEqual([job.pending, job.lastOrders[0].text, auto.tries, auto.reduces, basis.reduced],
        [null, order.text, 3, 1, '15']);
      // 旧结算已更新持仓和累计量，但没有核实这张只减的预扣和冷却。
      delete basis.bookedReduction;
      delete auto.lastReductionAt;
      if (wrong) auto.koruReduction = { text: order.text, batch: 'koru-f-' + randomUUID(), reason: 'exhausted' };
    });
    await f.service.tick();
    const checked = f.ledger();
    await f.run(3);
    assert.equal(f.sent, sent, '只减后不得再次买开');
    assert.equal(checked.inBatch, false);
    assert.equal(checked.job!.status, 'paused');
    assert.equal(checked.job!.autoResume, undefined);
    assert.match(checked.job!.pushChecks![0].reason, /只减.*预扣/);
    assert.equal(checked.job!.lastOrders[0].text, order.text);
    f.restart();
    await f.run(60);
    assert.equal(f.sent, sent);
    assert.equal(net(f), '0');
  });
});

test('CX-RETRY-LEGACY-ZERO 旧版第三笔自动补空未标记原号，重启仅查原号，核零后不再卖开', async t => {
  for (const mode of ['rpi', 'fok'] as const) for (const phase of ['在途', '已核零', '计次齐全']) {
    await t.test(mode + ' ' + phase, async t => {
      const f = await fixture(t);
      let attempts = 0;
      f.flags.place = i => {
        if (i.tif === 'IOC') return '6';
        if (i.text.startsWith('koru-h-')) return REFUSED;
        if (i.text.startsWith('koru-bh-')) return ++attempts < 3 ? REFUSED : attempts === 3 ? '0' : undefined;
      };
      f.flags.onPlaced = o => {
        if (phase === '在途' && o.filled === '0') f.flags.hidden = f.flags.lost = true;
      };
      await f.start({ mode, qty: '30', slice: '10', intervalSec: 1 });
      await f.service.tick();
      for (let n = 0; n < 10 && attempts < 3; n++) {
        f.flags.now += 2_000;
        await f.service.tick();
      }
      const { sent } = f, zero = texts(f, 'koru-bh-')[0];
      assert.equal(attempts, 3);
      f.restart(s => {
        const job = s.job!, auto = job.autoResume!;
        assert.ok(zero.at - auto.residualAt! >= 3000);
        if (phase !== '在途') {
          assert.equal(job.pending, null);
          assert.equal(job.lastOrders[0].text, zero.text);
          assert.equal(auto.tries, 3);
          if (phase === '计次齐全') {
            assert.equal(auto.koruBasis!.bookedHedgeZero!.text, zero.text);
            return;
          }
          auto.tries = 2;
          delete auto.koruBasis!.bookedHedgeZero;
          return;
        }
        assert.equal(job.pending!.text, zero.text);
        assert.equal(auto.koruHedge, zero.text);
        assert.equal(auto.tries, 2);
        assert.equal(s.koruRefusals!.filter(r => r.intent.text.startsWith('koru-bh-')).length, 2);
        delete auto.koruHedge;
      });
      if (phase === '在途') {
        await f.service.tick();
        assert.equal(f.ledger().job!.pending!.text, zero.text);
        assert.equal(f.sent, sent);
        f.flags.hidden = f.flags.lost = false;
        f.restart();
      }
      await f.service.tick();
      const checked = f.ledger(), job = checked.job!;
      if (phase === '计次齐全') {
        assert.equal(attempts, 3);
        assert.equal(f.sent, sent + 1);
        assert.deepEqual(texts(f, 'koru-br-').map(o => o.filled), [mode === 'rpi' ? '4' : '10']);
        assert.equal(job.autoResume!.nextAt, f.flags.now + 15_000);
        assert.deepEqual(checked.owned, mode === 'rpi' ? { GATE: '6', BINANCE: '-6', OKX: '0' } : flat());
        return;
      }
      assert.equal(f.sent, sent, '第三笔原号核零后不得再发第四笔补空');
      assert.equal(job.pending, null);
      assert.deepEqual([job.lastOrders[0].text, job.lastOrders[0].filled], [zero.text, '0']);
      assert.equal(job.autoResume, undefined);
      assert.equal(job.status, 'review');
      assert.match(job.message, /补齐.*人工核对/);
      assert.ok(checked.inBatch && checked.koruRefusals?.some(r => r.intent.text === zero.text));
      assert.deepEqual(checked.owned, { GATE: '10', BINANCE: mode === 'rpi' ? '-6' : '0', OKX: '0' });
      f.restart();
      await f.run(60);
      assert.equal(f.sent, sent);
      assert.deepEqual(f.a.positions, checked.owned);
      const { previewId } = await f.service.balancePreview({ strategy: 'reduce', slippageBps: '10' }, 'session');
      await f.command('balance', { previewId });
      assert.equal(f.sent, sent + 1);
      assert.deepEqual(texts(f, 'koru-br-').map(o => [o.reduceOnly, o.filled]), [[true, mode === 'rpi' ? '4' : '10']]);
      assert.equal(net(f), '0');
      assert.equal(f.ledger().job!.autoResume, undefined);
    });
  }
});

test('CX-RETRY-BOOKED 核满冷却或人工重新确认后，首腿发出前重启仍可使用有效授权', async t => {
  for (const fresh of [false, true]) await t.test(fresh ? '重新确认' : '等满冷却', async t => {
    const { f, order } = await rollback(t, false);
    if (fresh) {
      await f.control('pause');
      await f.control('resume', { mode: 'fok', uid: '42', remaining: '45', revision: (await f.state()).revision });
    } else {
      f.flags.now = order.at + 15_000;
      await f.service.tick();
    }
    const job = f.ledger().job!;
    assert.equal(job.status, 'running');
    assert.equal(job.lastOrders[0].text, order.text);
    f.restart();
    await f.service.tick();
    assert.equal(f.ledger().job!.status, 'running');
    assert.equal(f.ledger().job!.autoResume!.reduces, fresh ? 0 : 1);
    assert.equal(await nextOpening(f) - order.at, fresh ? 1000 : 16_000);
  });
});

test('CX-RETRY-NEXT-REJECT 只减冷却结束后新批 Gate 同步拒单，重启复核不把上批原号当作缺证', async t => {
  for (const kind of ['流动性', '保证金', '人工重授']) await t.test(kind, async t => {
    const { f, order } = await rollback(t, false);
    const { sent } = f, prior = f.ledger().job!.autoResume!.koruBasis!.text;
    const manual = kind === '人工重授', miss = kind === '流动性';
    if (manual) {
      await f.control('pause');
      await f.control('resume', { mode: 'fok', uid: '42', remaining: '45', revision: (await f.state()).revision });
    } else {
      f.flags.now = order.at + 14_999;
      await f.service.tick();
      assert.equal(f.sent, sent);
      f.flags.now++;
      await f.service.tick();
      assert.equal(f.ledger().job!.status, 'running');
      assert.equal(f.sent, sent);
    }
    const label = miss ? 'TRADE_ORDER_FOK_FAILED' : 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR';
    const rejected: string[] = [];
    const api = createClient({ key: 'fictional-key', secret: 'fictional-secret' }, async (_, init) => {
      rejected.push(JSON.parse(String(init!.body)).text);
      return Response.json({ label }, { status: 422 });
    }, () => {}, '42');
    f.flags.place = i => api.place(i);
    f.flags.now += 1000;
    await f.service.tick();
    const failed = f.ledger(), job = failed.job!;
    assert.equal(f.sent, sent + 1);
    assert.equal(job.status, miss ? 'running' : 'paused', job.message);
    assert.match(job.message, miss ? /流动性不足/ : /可用保证金不足/);
    assert.deepEqual(rejected, [job.autoResume!.koruBasis!.text]);
    assert.notEqual(rejected[0], prior);
    assert.equal(job.lastOrders[0].text, order.text);
    assert.equal(job.pending, null);
    assert.equal(failed.inBatch, false);
    assert.deepEqual(failed.owned, flat());
    f.flags.place = () => undefined;
    if (miss) f.restart();
    if (manual) {
      await f.control('reconcile');
      assert.ok(f.ledger().job!.autoResume, f.ledger().job!.message);
    }
    if (kind === '保证金') {
      f.a.openBlocked = '账户保证金不足';
      await f.run(30);
      assert.equal(f.sent, sent + 1);
      assert.ok(f.ledger().job!.autoResume);
      f.a.openBlocked = null;
    }
    await f.run(120, async () => f.sent > sent + 1 || !f.ledger().job!.autoResume);
    const resumed = f.ledger().job!;
    assert.ok(resumed.autoResume, resumed.message);
    assert.equal(resumed.autoResume.reduces, manual ? 0 : 1);
    assert.equal(resumed.done, '15');
    assert.equal(f.sent, sent + 3);
    assert.notEqual(texts(f, 'koru-f-')[1].text, rejected[0]);
    assert.equal(texts(f, 'koru-br-').length, 1);
    assert.deepEqual(f.a.positions, { GATE: '15', BINANCE: '-15', OKX: '0' });
  });
});

test('CX-RETRY-NEXT-REJECT 新批拒单后不重置已有份额与同一进度的减仓次数', async t => {
  const f = await fixture(t);
  f.flags.place = i => i.venue === 'BINANCE' && f.a.positions.GATE === '30' ? REFUSED : undefined;
  await f.start({ intervalSec: 1 });
  await f.run(45, async () => texts(f, 'koru-br-').length === 1);
  const first = texts(f, 'koru-br-')[0], shares = { GATE: '15', BINANCE: '-15', OKX: '0' };
  assert.deepEqual(f.ledger().owned, shares);
  assert.equal(f.ledger().job!.autoResume!.koruReleasedReduction, undefined);
  f.flags.now = first.at + 15_000;
  await f.service.tick();
  const released = f.ledger().job!.autoResume!.koruReleasedReduction!;
  assert.deepEqual([released.text, released.done, released.reduces], [first.text, '15', 1]);
  f.flags.place = () => REFUSED;
  await f.run(1);
  assert.equal(f.ledger().job!.status, 'paused');
  f.restart();
  f.flags.place = i => i.venue === 'BINANCE' ? REFUSED : undefined;
  await f.run(60, async () => texts(f, 'koru-br-').length === 2);
  const second = texts(f, 'koru-br-')[1], checked = f.ledger();
  assert.deepEqual(checked.owned, shares);
  assert.deepEqual(f.a.positions, shares);
  assert.equal(checked.job!.done, '15');
  assert.equal(checked.job!.autoResume!.reduces, 2);
  assert.equal(checked.job!.autoResume!.nextAt, second.at + 30_000);
  const { sent } = f;
  f.restart();
  f.flags.now = second.at + 29_999;
  await f.service.tick();
  assert.equal(f.sent, sent);
  f.flags.place = () => undefined;
  await f.run(30, status(f, 'completed'));
  assert.deepEqual(f.a.positions, { GATE: '45', BINANCE: '-45', OKX: '0' });
});

test('CX-RETRY-NEXT-REJECT 仅换批号不能证明上笔已核清，缺证、撤权或新单未决都不续发', async t => {
  for (const kind of ['旧账缺证', '进度错配', '原号未终态', '提前重开', '暂停', '新单待核']) await t.test(kind, async t => {
    const { f, order } = await rollback(t, false);
    f.flags.now = order.at + 15_000;
    await f.service.tick();
    if (kind === '新单待核') f.flags.lost = f.flags.hidden = true;
    else if (kind === '提前重开') f.flags.place = () => new OrderRejected('流动性不足', false, true);
    else f.flags.place = () => REFUSED;
    await f.run(1);
    const { sent } = f, next = f.ledger().job!.autoResume!.koruBasis!.text;
    if (kind === '暂停') await f.control('pause');
    // 流动性拒单仍在运行，重启会立即核仓。时钟回拨后不能提前放行同一笔冷却。
    if (kind === '提前重开') {
      assert.equal(f.ledger().job!.status, 'running');
      f.flags.now = order.at + 12_000;
    }
    f.restart(s => {
      const auto = s.job!.autoResume;
      assert.equal(s.job!.lastOrders[0].text, order.text);
      if (kind === '旧账缺证') delete auto!.koruReleasedReduction;
      if (kind === '进度错配') auto!.koruReleasedReduction!.done = '15';
      if (kind === '原号未终态') s.job!.lastOrders[0].terminal = false;
    });
    f.flags.place = () => undefined;
    await f.service.tick();
    await f.run(60);
    assert.equal(f.sent, sent);
    const job = f.ledger().job!;
    if (kind === '新单待核') {
      assert.equal(job.pending!.text, next);
      assert.equal(job.status, 'review');
      assert.equal(job.done, '0');
      assert.deepEqual(f.ledger().owned, flat());
    } else {
      assert.equal(job.autoResume, undefined);
      assert.equal(job.pending, null);
      if (kind !== '暂停') assert.match(job.message, /只减.*预扣/);
    }
  });
});
