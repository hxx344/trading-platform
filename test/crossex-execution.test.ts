import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../src/contracts.ts';
import { AccountDataError, adlPositions, createClient, OrderEvidence, OrderRejected, ReadFailure, TerminalOpenOrdersError } from '../src/crossex/client.ts';
import { readCredentials, saveCredentials } from '../src/crossex/credentials.ts';
import { digest, emptyEvidence, flat, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair, ownedSymbolMap, pairKey, PAIR_PRESETS } from '../src/crossex/pair.ts';
import {
  adlReduction, armAdl, evaluateAdlRestart, selectAdlTier, ADL_MAX_BATCHES, ADL_MAX_MERGED_EVENTS,
  ADL_MAX_PARTIAL_FILLS, ADL_MAX_PENDING_RECOVERIES, ADL_MAX_RECOVERIES_PER_PROGRESS,
  ADL_MAX_STALE_OPEN_RETRIES, ADL_MAX_TOTAL_MS, ADL_MAX_TRANSIENT_RETRIES, ADL_MAX_ZERO_FILLS,
  ADL_RESTART_MAX_GAP_MS, ADL_TIERS,
} from '../src/crossex/adl.ts';
import { rebalanceAbsentAfter } from '../src/crossex/rebalance.ts';
import type { AdlOrder, AdlSnapshot } from '../src/crossex/types.ts';
import type { Quote } from '../src/crossex/market.ts';
import { crossExModule } from '../src/crossex/module.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, Control, CrossExClient, EvidenceWatch, Intent, Order, Plan, ReadWatch, Trade, Venue } from '../src/crossex/types.ts';
import type { ModuleRequest } from '../src/module-routes.ts';
import { koruPositionHistory, mockCrossExClock } from './crossex-positions-fixture.ts';

const plan: Plan = {
  action: 'open', short: 'BINANCE', qty: '45', slice: '15', intervalSec: 15,
  spreadBps: '-50', slippageBps: '5', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
};
const credentials = { key: 'fictional-key', secret: 'fictional-secret' };
const subject = 'fixture-session';

// ADL 场景先用真实解析的 KORU 成交建立原仓，再按各场景注入仓位滞后、换号或缺行。
function adlTrades(t: TestContext, a: Account, clock: { v: number }) {
  mockCrossExClock(t, () => clock.v);
  const positions = koruPositionHistory();
  const original: AdlSnapshot['positions'] = {};
  return {
    original,
    rows: positions.rows,
    update: positions.fill,
    fill(order: Order) {
      const venue = order.venue;
      assert.ok(venue === 'GATE' || venue === 'BINANCE');
      const before = a.positions[venue];
      a.positions[venue] = String(Number(before) + Number(order.filled) * (order.side === 'BUY' ? 1 : -1));
      positions.fill(venue, before, a.positions[venue], order.at);
    },
    async read(account = structuredClone({ ...a, at: clock.v })) {
      account.positionsBySymbol = ownedSymbolMap(account.positions);
      const result = await positions.read(account);
      if (!Object.keys(original).length && account.positions.GATE !== '0' && account.positions.BINANCE !== '0') {
        Object.assign(original, adlPositions(result, result.uid, Object.keys(account.positionsBySymbol)));
      }
      return result;
    },
  };
}

async function fixture(t: TestContext, extraOpts: Partial<ServiceOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-'));
  const a: Account = {
    uid: '42', at: 0, available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
    leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, openBlocked: null,
  };
  const orders: Order[] = [];
  const positions = koruPositionHistory();
  const flags = {
    now: Date.now(), unknown: false, missing: false, externalLock: false, locked: false, setCalls: 0, setting: 'ok',
    seen: 0, delayed: false, rejectHedge: false, gateFill: '', shortBid: '10.01', stale: false, expired: false,
    accountAge: 0, markAge: 0, bookAge: 0, ruleAge: 0, capacityAge: 0, dispatchDelay: 0, onAccount: undefined as (() => Promise<void>) | undefined,
    shortCapacity: null as string | null, cancelMaker: undefined as ((order: Order) => void) | undefined,
    onPause: undefined as ((ms: number) => void) | undefined,
    onBeforePlace: undefined as ((intent: Intent) => Promise<void>) | undefined,
    onPlace: undefined as (() => Promise<void>) | undefined,
    onSetLeverage: undefined as (() => Promise<void>) | undefined,
    absent: false, hideHistory: false, proofCount: 0, readFailed: false,
    onHistory: undefined as (() => Promise<void>) | undefined,
    onMarket: undefined as (() => Promise<void>) | undefined,
    trades: [] as Trade[],
    onProof: undefined as ((watch?: EvidenceWatch) => void) | undefined,
    writer: undefined as (() => void) | undefined,
    reads: {} as Partial<Pick<CrossExClient, 'lookup' | 'history' | 'account' | 'historyPage' | 'fundingPage'>>,
    lookup: undefined as ((order: Order) => Order) | undefined,
    syncNonFatalHedge: false,
    zero: undefined as ((intent: Intent) => Pick<Order, 'status' | 'rejection'> | undefined) | undefined,
    adl: {} as Partial<Pick<CrossExClient, 'adlOrders' | 'adlDetail' | 'adlAccount' | 'adlRank'>>,
  };
  mockCrossExClock(t, () => flags.now);
  const quote = (venue: Venue): Quote => {
    const bid = venue === 'GATE' ? '9.99' : flags.shortBid, ask = venue === 'GATE' ? '10' : '10.02';
    return {
      venue, at: flags.now - (flags.stale ? 9000 : flags.bookAge), bid, ask, bids: [[bid, '10000']], asks: [[ask, '10000']],
      mark: '10', markAt: flags.now - flags.markAge, capacity: venue === 'GATE' ? null : flags.shortCapacity, capacityAt: flags.now - flags.capacityAge, capacityError: null,
      funding: '0', nextFunding: flags.now + 90000, ruleAt: flags.now - flags.ruleAge, error: null,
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
      ...flags.adl,
      async account(watch) {
        if (flags.reads.account) return flags.reads.account(watch);
        flags.seen++;
        if (flags.readFailed) throw new Error('offline');
        await flags.onAccount?.();
        const account = structuredClone({ ...a, positions: flags.delayed ? flat() : a.positions, at: flags.now - flags.accountAge });
        return account.positionVersion || account.uid !== '42' ? account : positions.read(account);
      },
      async history(watch) {
        if (flags.reads.history) return flags.reads.history(watch);
        await flags.onHistory?.();
        return { orders: flags.hideHistory ? [] : orders, trades: flags.trades };
      },
      ...(flags.reads.historyPage ? { historyPage: flags.reads.historyPage } : {}),
      ...(flags.reads.fundingPage ? { fundingPage: flags.reads.fundingPage } : {}),
      async place(intent: Intent) {
        flags.now += flags.dispatchDelay;
        try { guard!(); }
        catch (error) {
          if (flags.dispatchDelay) throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出');
          throw error;
        }
        assert.ok(flags.locked);
        await flags.onBeforePlace?.(intent);
        if (flags.absent) throw new Error('request never arrived');
        if (intent.venue !== 'GATE' && flags.syncNonFatalHedge) {
          throw new OrderRejected('目标价位流动性不足，FOK/IOC 未成交', false);
        }
        if (intent.venue !== 'GATE' && flags.rejectHedge) throw new OrderRejected('交易所拒绝');
        // 零成交从下单时生效，查单、历史与实仓必须一致。
        const zero = flags.zero?.(intent);
        const filled = zero ? '0' : intent.venue === 'GATE' && flags.gateFill ? flags.gateFill : intent.qty;
        const order: Order = {
          ...intent, id: String(orders.length + 1), at: flags.now, terminal: true, filled,
          average: filled === '0' ? null : (intent.price || '10'),
          status: filled === intent.qty ? 'FILLED' : 'CANCELLED', ...zero,
        };
        orders.push(order);
        const lv = intent.venue as 'GATE' | 'BINANCE' | 'OKX';
        const before = a.positions[lv];
        a.positions[lv] = String(Number(before) + Number(filled) * (intent.side === 'BUY' ? 1 : -1));
        positions.fill(lv, before, a.positions[lv], order.at);
        await flags.onPlace?.();
        if (flags.unknown) throw new Error('connection lost');
        return order.id;
      },
      async lookup(intent, id, watch) {
        if (flags.reads.lookup) return flags.reads.lookup(intent, id, watch);
        const order = orders.find(o => o.text === intent.text);
        return flags.missing || !order ? null : flags.lookup?.(order) ?? order;
      },
      ...(flags.cancelMaker ? { async cancel(_intent: Intent, id: string) {
        guard!();
        flags.cancelMaker!(orders.find(o => o.id === id)!);
      } } : {}),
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
        await flags.onSetLeverage?.();
        if (flags.setting === 'reject') throw new OrderRejected('拒绝调整');
        if (flags.setting === 'lost') throw new Error('lost');
        a.leverage[venue as 'GATE' | 'BINANCE' | 'OKX'] = leverage;
      },
    }),
    ...extraOpts,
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
    return send('start', { previewId, ...(partial.mode ? { mode: partial.mode } : {}),
      ...(partial.makerLeg ? { makerLeg: partial.makerLeg } : {}) });
  };
  const tick = async (ms = 0) => { flags.now += ms; await service.tick(); };
  const setup = async (value: typeof credentials | null) =>
    send('setup', { credentials: value, bindingVersion: (await read()).bindingVersion });
  // 投影后的 Order 不保留原始核零状态。用与查单相同的终态回放历史，供拒单反证核对。
  function zeroFok(zero: NonNullable<typeof flags.zero>) {
    flags.zero = zero;
    flags.reads.history = privateReads({
      history_orders: () => orders.map(o => ({
        user_id: a.uid, symbol: o.venue + '_FUTURE_KORU_USDT', text: o.text, order_id: o.id,
        side: o.side, type: 'LIMIT', time_in_force: 'FOK', position_side: 'NONE', reduce_only: String(o.reduceOnly),
        state: o.status, price: o.price, qty: o.qty, executed_qty: o.filled, executed_avg_price: o.average ?? '0',
        update_time: String(o.at),
      })),
      history_trades: [],
    }).history;
  }
  await setup(credentials);
  return {
    a, send, read, flags, orders, positions, zeroFok, dir, tick, start, control, setup, get service() { return service; },
    setBookCurrent(current: boolean) { opts.market!.isBookCurrent = () => current; },
    adlMarket() {
      opts.market!.readPair = async p => ({
        gate: { ...quote(p.legA.venue), symbol: p.legA.symbol },
        short: { ...quote(p.legB.venue), symbol: p.legB.symbol },
      });
    },
    restart(overrides: Partial<ServiceOptions> = {}) {
      service.close();
      assert.equal(flags.locked, false);
      service = openCrossEx({ ...opts, ...overrides });
    },
  };
}

test('CX-FIXTURE-CLOCK 同一用例多次建夹具只切换活动时钟，下一用例恢复原时钟', async t => {
  const original = Date.now;
  await t.test('重复建夹具', async st => {
    const first = await fixture(st);
    const installed = Date.now;
    first.flags.now += 1000;
    assert.equal(Date.now(), first.flags.now);
    const second = await fixture(st);
    second.flags.now += 2000;
    first.flags.now += 5000;
    assert.equal(Date.now(), second.flags.now);
    assert.equal(Date.now, installed);
  });
  await t.test('后续用例', () => {
    assert.equal(Date.now, original);
  });
});

test('暂停编辑双 FOK 校验持仓、剩余保证金与读取期间急停，保存不会续单或延长授权', async t => {
  const f = await fixture(t);
  f.a.available = '100000.1234567890123456789012345';
  await f.start();
  await f.tick();
  await f.control('pause');
  const state = await f.read();
  const body = { action: 'edit-plan', jobId: state.job!.id, uid: '42', revision: state.revision,
    bindingVersion: state.bindingVersion, remaining: '30', qty: '51', slice: '12', intervalSec: 33,
    spreadBps: '-50', slippageBps: '5' };
  f.a.positions.GATE = '16';
  await assert.rejects(f.send('control', body), /外部仓位/);
  f.a.positions.GATE = '15';
  f.a.available = '1';
  await assert.rejects(f.send('control', body), /保证金/);
  f.a.available = '100000';
  await f.tick(60000);
  await f.send('control', body);
  const next = (await f.read()).job!;
  assert.equal(next.status, 'paused');
  assert.equal(next.validUntil, state.job!.validUntil);
  assert.equal(next.plan.capital, '100000.1234567890123456789012345');
  assert.equal(f.orders.length, 2);
  await f.control('resume');
  await f.tick();
  assert.equal((await f.read()).job!.done, '27');
  await f.control('pause');
  const paused2 = await f.read();
  const body2 = { ...body, revision: paused2.revision, remaining: '24', qty: '63' };
  f.flags.onAccount = async () => { f.service.preemptInFlight(); };
  await assert.rejects(f.send('control', body2), /正在停止/);
  f.flags.onAccount = undefined;
  const haltedJob = (await f.read()).job!;
  assert.equal(haltedJob.status, 'stopped');
  assert.equal(haltedJob.stopRequested, true);
  assert.deepEqual(haltedJob.plan, paused2.job!.plan);
});

test('CrossEx 真实账本分时开仓、暂停、重启、原号重放与只减平仓，停止后不得平外部仓', async t => {
  const f = await fixture(t, { autoResume: false });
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

test('CrossEx 首腿后的风险档变化、滞后空仓、明确拒绝、部分成交都留痕并停止后续批次；价差暂不足则进入待补对冲等待并禁止开新批', async t => {
  for (const reason of ['tier', 'delay', 'refused', 'partial']) {
    const f = await fixture(t, { autoResume: false });
    f.flags.onPlace = async () => {
      if (reason === 'tier') f.a.risks.BINANCE = [{ min: '0', max: '1000000', leverage: '5', maintenance: '0.01', deduction: '0' }];
      if (reason === 'delay') f.flags.delayed = true;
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
  // 价差暂不足：保持 running + pendingHedge 等待，绝不开第二批；价差恢复后自动补对冲并继续
  const fp = await fixture(t);
  fp.flags.onPlace = async () => { if (fp.orders.length === 1) fp.flags.shortBid = '8'; };
  await fp.start({ qty: '30', slice: '15' });
  await fp.tick();
  await fp.tick(16000);
  const waiting = await fp.read();
  assert.equal(fp.orders.length, 1);
  assert.equal(waiting.owned.GATE, '15');
  assert.equal(waiting.job!.status, 'running');
  assert.ok(waiting.job!.pendingHedge);
  assert.equal(waiting.job!.pendingHedge!.lastKind, 'spread');
  fp.flags.shortBid = '10.01';
  await fp.tick(2000);
  const hedged = await fp.read();
  assert.equal(fp.orders.length, 2);
  assert.equal(hedged.owned.BINANCE, '-15');
  assert.equal(hedged.job!.pendingHedge, null);
  assert.equal(hedged.job!.done, '15');
  assert.equal(hedged.job!.status, 'running');
});

for (const change of ['原仓', '同量换仓', '缺少原仓身份'] as const) {
  test('双 FOK 首腿成交后等待价差，再次核仓只允许原仓补空 ' + change, async t => {
    const f = await fixture(t);
    f.flags.onPlace = async () => { if (f.orders.length === 1) f.flags.shortBid = '8'; };
    await f.start({ qty: '30', slice: '15' });
    await f.tick();
    const prior = await f.read();
    assert.equal(prior.job!.pendingHedge!.lastKind, 'spread');
    assert.ok(prior.account!.positionVersion);
    assert.equal(f.orders.length, 1);
    f.flags.now += 2000;
    if (change === '同量换仓') {
      f.positions.fill('GATE', '15', '0', f.flags.now);
      f.positions.fill('GATE', '0', '15', f.flags.now);
    } else if (change === '缺少原仓身份') delete f.positions.rows.GATE;
    const snapshot = await f.read();
    assert.deepEqual(snapshot.account!.positions, prior.account!.positions);
    if (change === '缺少原仓身份') assert.equal(snapshot.account!.positionVersion, undefined);
    else {
      assert.ok(snapshot.account!.positionVersion);
      assert.equal(snapshot.account!.positionVersion === prior.account!.positionVersion, change === '原仓');
    }
    f.flags.shortBid = '10.01';
    await f.tick();
    const after = await f.read();
    if (change === '原仓') {
      assert.equal(f.orders.length, 2);
      assert.deepEqual(after.owned, { GATE: '15', BINANCE: '-15', OKX: '0' });
      assert.equal(after.job!.done, '15');
    } else {
      assert.equal(f.orders.length, 1, after.job!.message);
      assert.deepEqual(after.owned, prior.owned);
      assert.equal(after.job!.done, '0');
      assert.equal(after.job!.status, 'review');
      assert.match(after.job!.message, /GATE 持仓编号或创建时间/);
    }
  });
}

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
  assert.match((await f.read()).job!.message, /自动复查/);
  f.flags.stale = false;
  await f.tick(14999);
  assert.equal(f.orders.length, 2);
  await f.tick(1);
  assert.equal(f.orders.length, 4);
  assert.equal((await f.read()).job!.done, '30');
});

test('KORU 分批开仓相同进度共享复查上限，人工续行与真实配对进度才重计', async t => {
  const f = await fixture(t, { autoResume: false });
  await f.start({ intervalSec: 1 });
  const expiry = (await f.read()).job!.validUntil;
  for (const [i, seconds] of [1, 2, 4, 8, 15, 30, 30, 30].entries()) {
    f.flags.stale = !(i % 2);
    if (!f.flags.stale) f.flags.onAccount = async () => { throw new ReadFailure('offline', false, true); };
    await f.tick();
    f.flags.onAccount = undefined;
    const job = (await f.read()).job!;
    assert.equal(job.status, 'running', job.message);
    assert.equal(job.nextAt, f.flags.now + seconds * 1000);
    assert.equal(job.validUntil, expiry);
    assert.equal(job.openRetry?.attempts, i + 1);
    f.flags.now = job.nextAt!;
  }
  f.flags.stale = true;
  await f.tick();
  assert.match((await f.read()).job!.message, /复查已达上限/);
  f.flags.stale = false;
  await f.tick(60_000);
  assert.equal(f.orders.length, 0);
  await f.control('resume');
  for (let i = 1; i <= 3; i++) {
    f.flags.stale = true;
    await f.tick(1000);
    assert.match((await f.read()).job!.message, /1\/8/);
    f.flags.stale = false;
    await f.tick(1000);
    assert.equal((await f.read()).job!.done, String(i * 15));
  }
  assert.equal((await f.read()).job!.status, 'completed');
  assert.equal(f.orders.length, 6);
});

test('KORU 分批开仓复查期间的人工控制、抢占、重启和风控变化均禁止恢复下单', async t => {
  for (const action of ['pause', 'stop', 'kill', 'restart', 'expire', 'margin', 'foreign', 'auth', 'unknown'] as const) {
    const f = await fixture(t, { autoResume: false });
    await f.start();
    f.flags.stale = true;
    await f.tick();
    assert.match((await f.read()).job!.message, /自动复查/);
    f.flags.stale = action === 'margin';
    if (action === 'pause' || action === 'stop') await f.control(action);
    if (action === 'kill') f.service.preemptInFlight();
    if (action === 'restart') f.restart();
    if (action === 'expire') f.flags.now += 86_400_000;
    if (action === 'margin') f.a.available = '0';
    if (action === 'foreign') f.a.positions.GATE = '1';
    if (action === 'auth' || action === 'unknown') f.flags.onAccount = async () => {
      throw new ReadFailure('读取超时或连接异常', action === 'auth');
    };
    await f.tick(15000);
    f.flags.onAccount = undefined;
    await f.tick(60_000);
    assert.equal(f.orders.length, 0, action);
    assert.equal((await f.read()).job!.status, action === 'stop' || action === 'kill' ? 'stopped' : 'paused', action);
  }
});

test('KORU 分批开仓仅原号核实的 FOK 零成或明确流动性拒绝重算，未知写入与不明终态不重发', async t => {
  for (const mode of ['zero', 'liquidity', 'unclassified', 'noAck', 'missing', 'single']) {
    let reserved = 0;
    const f = await fixture(t, { checkL205(input) {
      if (input.reserve) { reserved++; return () => { reserved--; }; }
    } });
    await f.start({ intervalSec: 1, ...(mode === 'single' ? { qty: '15' } : {}) });
    f.flags.gateFill = '0';
    f.flags.missing = mode === 'missing';
    f.flags.unknown = mode === 'noAck';
    if (mode !== 'unclassified') f.flags.lookup = o => ({ ...o, confirmedFokMiss: true });
    if (mode === 'liquidity') f.flags.onBeforePlace = async () => { throw new OrderRejected('流动性不足', false, true); };
    await f.tick();
    const wait = (await f.read()).job!;
    assert.equal(wait.done, '0');
    assert.equal(wait.batches, 0);
    const allowed = mode === 'zero' || mode === 'liquidity';
    assert.equal(wait.status, allowed ? 'running' : mode === 'missing' ? 'review' : 'paused', mode + wait.message);
    if (mode !== 'missing') assert.equal(reserved, 0);
    f.flags.gateFill = '';
    f.flags.unknown = false;
    f.flags.onBeforePlace = f.flags.lookup = undefined;
    const before = f.orders.length;
    await f.tick(1000);
    assert.equal(f.orders.length, before + (allowed ? 2 : 0), mode);
    assert.equal((await f.read()).job!.done, allowed ? '15' : '0');
    assert.equal(new Set(f.orders.map(o => o.text)).size, f.orders.length);
  }
});

test('KORU 分批开仓双 FOK 查单超时仅重查同一受理号，核不清保持待核', async t => {
  for (const fail of [1, 3]) {
    const f = await fixture(t);
    await f.start();
    const ids: string[] = [];
    f.flags.reads.lookup = async (intent, id) => {
      const o = f.orders.find(x => x.text === intent.text)!;
      if (intent.venue === 'GATE') {
        ids.push(id!);
        if (ids.length <= fail) throw new ReadFailure('offline', false, true);
      }
      return o;
    };
    await f.tick();
    const job = (await f.read()).job!;
    assert.deepEqual(ids, Array(Math.min(fail + 1, 3)).fill('1'));
    assert.equal(job.status, fail === 1 ? 'running' : 'review');
    assert.match(job.pushChecks?.[0]?.reason ?? '', /Gate FOK 原号核对.*读取超时/);
    assert.match(job.pushChecks![0].result, fail === 1 ? /第 2 次查询核实原号终态/ : /原号复查中止/);
    assert.doesNotMatch(JSON.stringify(job.pushChecks), /offline/);
    assert.equal(f.orders.length, fail === 1 ? 2 : 1);
    assert.equal(job.pending?.text, fail === 1 ? undefined : f.orders[0].text);
  }
});

test('KORU 批前复查授权到期与 FOK 超时后原号矛盾均记录最终中止原因', async t => {
  const generic = await fixture(t);
  await generic.start({ mode: 'maker', makerLeg: 'B' });
  generic.flags.stale = true;
  await generic.tick();
  await generic.tick(86_400_000);
  const expired = (await generic.read()).job!;
  assert.equal(expired.status, 'paused');
  assert.match(expired.pushChecks![0].result, /中止.*24 小时/);
  assert.equal(generic.orders.length, 0);

  const f = await fixture(t);
  await f.start();
  let reads = 0;
  f.flags.reads.lookup = async () => {
    if (++reads === 1) throw new ReadFailure('private-test-data', false, true);
    return { ...f.orders[0], id: '99' };
  };
  await f.tick();
  const job = (await f.read()).job!;
  assert.equal(job.status, 'review');
  assert.match(job.pushChecks![0].reason, /Gate FOK 原号核对.*超时/);
  assert.match(job.pushChecks![0].result, /复查中止/);
  assert.equal(f.orders.length, 1);
  assert.ok(job.pending);
});

test('KORU 分批开仓空腿 Maker 仅明确受理且触价或本地正常撤余可以续单', async t => {
  for (const cause of ['touch', 'display', 'noAck', 'local', 'early', 'cancelError', 'mixed']) {
    const f = await fixture(t);
    await f.start({ mode: 'maker', makerLeg: 'B' });
    f.flags.stale = cause === 'mixed';
    if (cause === 'mixed') f.flags.shortCapacity = '1';
    f.flags.unknown = cause === 'noAck';
    let cancels = 0;
    f.flags.cancelMaker = o => {
      cancels++;
      Object.assign(o, { terminal: true, status: 'CANCELLED', makerZero: 'cancel', at: f.flags.now });
      if (cause === 'cancelError') throw new Error('timeout');
    };
    f.flags.onPlace = async () => {
      const o = f.orders.at(-1)!;
      Object.assign(o, { average: null, filled: '0', status: 'REJECT', makerZero: 'touch' });
      f.a.positions.BINANCE = '0';
      if (cause === 'display') { delete o.makerZero; o.rejection = '触及盘口对侧，Post-Only 挂单未挂出'; }
      if (cause === 'early') Object.assign(o, { status: 'CANCELLED', makerZero: 'cancel' });
      if (cause === 'local' || cause === 'cancelError') Object.assign(o, { status: 'OPEN', terminal: false, makerZero: undefined });
    };
    await f.tick();
    const job = (await f.read()).job!;
    const allowed = cause === 'touch' || cause === 'local';
    assert.equal(job.status, allowed ? 'running' : 'paused', cause + job.message);
    if (cause === 'local') assert.equal(cancels, 1);
    if (cause === 'touch') assert.equal(job.openRetry?.attempts, 1);
    assert.equal(job.done, '0');
    f.flags.onPlace = undefined;
    f.flags.unknown = f.flags.stale = false;
    f.flags.shortCapacity = null;
    const before = f.orders.length;
    await f.tick(15000);
    assert.equal(f.orders.length, before + (allowed ? 2 : 0), cause);
  }
});

test('KORU 分批开仓切到空腿 Maker 也按原间隔复查旧盘，核清后只对冲一批', async t => {
  const f = await fixture(t);
  await f.start({ mode: 'maker', makerLeg: 'B' });
  f.flags.stale = true;
  await f.tick();
  assert.match((await f.read()).job!.message, /自动复查/);
  assert.equal(f.orders.length, 0);
  f.flags.stale = false;
  await f.tick(15000);
  assert.deepEqual(f.orders.map(o => o.venue), ['BINANCE', 'GATE']);
  assert.equal((await f.read()).job!.done, '15');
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
  for (const symbol of ['', 'bad', null, [], 'ASTER_FUTURE_BTC_USDT', 'ASTER_FUTURE_牛来_USDT']) {
    await assert.rejects(f.send('leverage', { ...config, symbol }), /合约或账户身份无效/);
  }
  assert.equal(f.flags.setCalls, 0);
  f.flags.setting = 'reject';
  await assert.rejects(f.send('leverage', config, 'lev-rej'), /拒绝/);
  assert.equal(f.service.status('leverage', 'lev-rej', subject).state, 'rejected');
  assert.equal((await f.read()).pendingLeverage, null);
  assert.match((await f.read()).notice!, /拒绝/);
  await assert.rejects(f.send('leverage', config, 'lev-rej'), /拒绝/);
  assert.equal(f.flags.setCalls, 1);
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

test('资金费按组只读查询，拒绝错误绑定、只读令牌和查询期间变更', async t => {
  const f = await fixture(t);
  await f.start({ qty: '15', slice: '15' });
  await f.tick();
  const s = await f.read();
  const key = pairKey(legacyKoruPair('BINANCE'));
  const route = crossExModule(f.service).http!.routes.find(r => r.path === '/api/crossex/funding-history')!;
  const get = (access = 'session', bindingVersion = s.bindingVersion, days = '7') => route.handle({
    access, sessionId: subject, method: 'GET', url: new URL('http://localhost/api/crossex/funding-history?' +
      new URLSearchParams({ pairKey: key, bindingVersion, days })),
  } as ModuleRequest);
  let calls = 0;
  f.flags.reads.fundingPage = async () => {
    calls++;
    return { rows: [], headers: { limit: null, offset: null, total: null, headerInvalid: false, hasContentRange: false } };
  };
  await assert.rejects(async () => get('read-token'), /仅限/);
  await assert.rejects(async () => get('session', s.bindingVersion, '0'), /参数/);
  await assert.rejects(async () => get('session', 'old'), /变化/);
  assert.equal(calls, 0);
  const count = f.orders.length;
  const response = await get();
  assert.equal('status' in response && response.status, 200);
  assert.equal(calls, 1);
  assert.equal(f.orders.length, count);
  const read = f.flags.reads.fundingPage;
  f.flags.reads.fundingPage = async (...args) => {
    const result = await read(...args);
    await f.start({ qty: '15', slice: '15' });
    return result;
  };
  await assert.rejects(async () => get(), /变化/);
});

test('历史资金费在原单待核时仍可看已入账金额，不认领、不写账或重发', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.unknown = f.flags.hideHistory = f.flags.missing = true;
  await f.tick();
  const before = await f.read(), pair = legacyKoruPair('BINANCE');
  assert.ok(before.job?.pending);
  const at = f.flags.now - 100;
  f.flags.reads.fundingPage = async (_from, _to, _page, symbol) => {
    const rows = symbol ? [] : [{ user_id: '42', id: '11', statement_type: 'FUNDING_FEE', change: '0.25', coin: 'USDT',
      symbol: pair.legA.symbol, exchange_type: 'GATE', business_id: '11_' + at, create_time: String(at + 10) }];
    return { rows, headers: { total: rows.length, limit: 1000, offset: 0, headerInvalid: false, hasContentRange: false } };
  };
  const result = await f.service.fundingHistory(pairKey(pair), before.bindingVersion, 7);
  assert.equal(result.ownershipPending, true);
  assert.deepEqual(result.total, {});
  assert.equal(result.unassigned, 1);
  assert.equal(result.periods[0]?.verified, false);
  assert.deepEqual(result.periods[0]?.a, { USDT: '0.25' });
  assert.equal(f.orders.length, 1);
  const after = await f.read();
  assert.equal(after.job?.pending?.text, before.job.pending.text);
  assert.equal(after.revision, before.revision);
});

test('历史资金费补查受总时限约束，主账单超时和同 UID 换绑均不返回旧结果', async t => {
  const f = await fixture(t);
  await f.start({ qty: '15', slice: '15' });
  await f.tick();
  const { bindingVersion } = await f.read(), pair = legacyKoruPair('BINANCE');
  const read = () => f.service.fundingHistory(pairKey(pair), bindingVersion, 7);
  let mode = 'partial', calls = 0;
  f.flags.reads.fundingPage = async (_, to, page, symbol) => {
    assert.equal(symbol, undefined);
    calls++;
    if (mode === 'rotate') await f.setup({ key: 'new-fixture-key', secret: 'new-fixture-secret' });
    else f.flags.now += mode === 'partial' ? 3400 : 18000;
    const rows = [{ user_id: '42', id: String(page), statement_type: 'FUNDING_FEE', change: '0.25', coin: 'USDT',
      symbol: pair.legA.symbol, exchange_type: 'GATE', business_id: '11_' + (to - 100), create_time: String(to - 1) }];
    return { rows, headers: { total: 5, limit: 1, offset: page - 1, headerInvalid: false, hasContentRange: false } };
  };
  const partial = await read();
  assert.equal(partial.complete, false);
  assert.equal(partial.positionsIncomplete, true);
  assert.deepEqual(partial.total, {});
  assert.equal(partial.unassigned, 4);
  assert.equal(calls, 4);
  assert.deepEqual(partial.periods[0]?.net, { USDT: '1' });
  mode = 'timeout';
  await assert.rejects(read(), /账单查询超时/);
  mode = 'rotate';
  await assert.rejects(read(), /变化/);
  assert.notEqual((await f.read()).bindingVersion, bindingVersion);
  assert.equal(calls, 6);
});

test('资金费查询区分账单异常、网络和鉴权，错误信息不带上游内容', async t => {
  const f = await fixture(t);
  await f.start({ qty: '15', slice: '15' });
  await f.tick();
  const { bindingVersion } = await f.read();
  const read = () => f.service.fundingHistory(pairKey(legacyKoruPair('BINANCE')), bindingVersion, 30);
  for (const [error, message] of [
    [new ReadFailure('private', false, true), /暂时不可用/],
    [new ReadFailure('private', true), /鉴权/],
    [new ReadFailure('private', false, false, undefined, 'http'), /拒绝/],
  ] as const) {
    f.flags.reads.fundingPage = async () => { throw error; };
    await assert.rejects(read(), e => e instanceof ContractError && message.test(e.message) && !e.message.includes('private'));
  }
  f.flags.reads.fundingPage = async () => ({ rows: [{ user_id: '42', id: 'private' }],
    headers: { total: 1, offset: 0, limit: 1000, hasContentRange: false, headerInvalid: false } });
  await assert.rejects(read(), e => e instanceof ContractError && /流水/.test(e.message) && !e.message.includes('private'));
  assert.equal(f.orders.length, 2);
});

test('资金费翻窗经真实组合账本核对已平双腿，保留原任务和订单', async t => {
  const f = await fixture(t);
  const pair = legacyKoruPair('BINANCE'), legs = [pair.legA, pair.legB];
  const start = f.flags.now;
  await f.start({ qty: '15', slice: '15' });
  await f.tick();
  const at = f.flags.now + 1000;
  f.flags.now += 3000;
  await f.start({ action: 'close', qty: '15', slice: '15' });
  await f.tick();
  assert.deepEqual(f.a.positions, flat());
  const closed = f.flags.now;
  const before = await f.read();
  f.flags.reads.fundingPage = async (_from, to, page, symbol) => {
    assert.equal(page, 1);
    assert.equal(to, symbol ? closed : at + 500);
    const rows = symbol ? legs.flatMap((l, i) => l.symbol === symbol ? [{
      user_id: '42', symbol, position_id: String(i + 11), position_side: l.side,
      closed_type: 'COMPLETE_CLOSED', create_time: String(start), update_time: String(closed), closed_qty: '15',
    }] : []) : legs.map((l, i) => ({
      user_id: '42', symbol: l.symbol, exchange_type: l.venue, id: String(i + 1), business_id: (i + 11) + '_' + at,
      statement_type: 'FUNDING_FEE', coin: 'USDT', change: i ? '0.08' : '-0.03', create_time: String(at + 100 + i),
    }));
    return { rows, headers: { total: rows.length, limit: 1000, offset: 0, headerInvalid: false, hasContentRange: false } };
  };
  const result = await f.service.fundingHistory(pairKey(pair), before.bindingVersion, 7, at + 500);
  assert.deepEqual(result.total, { USDT: '0.05' });
  assert.equal(result.periods.length, 1);
  assert.equal(result.periods[0]!.verified, true);
  assert.equal(f.orders.length, 4);
  assert.equal((await f.read()).revision, before.revision);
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
  const change = { uid: '42', venue: 'BINANCE', expectedPosition: '-151.8', revision: state.revision,
    positionVersion: state.account!.positionVersion, expectedLeverage: '5', leverage: '20' };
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
  await assert.rejects(f.send('leverage', change, 'lev-before-send'), /发送前检查/);
  assert.equal(f.service.status('leverage', 'lev-before-send', subject).state, 'rejected');
  assert.equal(f.flags.setCalls, 0);
  assert.equal((await f.read()).pendingLeverage, null);
  f.flags.markAge = 0;
  f.flags.setting = 'reject';
  await assert.rejects(f.send('leverage', { ...change, revision: (await f.read()).revision }, 'lev-exchange-reject'), /拒绝调整/);
  assert.equal(f.service.status('leverage', 'lev-exchange-reject', subject).state, 'rejected');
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
  assert.ok(change.positionVersion && current.account!.positionVersion);
  assert.notEqual(current.account!.positionVersion, change.positionVersion);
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
      const settle = { uid: '42', pendingRequestId: 'pending', observed: '5', revision: (await f.read()).revision,
        positionVersion: change.positionVersion };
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
    await assert.rejects(f.send('leverage', config, 'busy'), /其他操作正在处理中，本次未派发/);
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
  await assert.rejects(f.send('leverage', config, 'busy'), /其他操作正在处理中，本次未派发/);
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
      assert.deepEqual(delays, [3000, 3000, 60_000, 60_000]);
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

test('CrossEx 仅 GET /api/crossex/state 与 /api/crossex/local-history 向只读令牌提供纯本地投影（0 外网），其余路由限页面会话，实盘须经版本化交易入口', async t => {
  const f = await fixture(t);
  for (const route of crossExModule(f.service).http!.routes) {
    if (route.method === 'GET' && route.path === '/api/crossex/state') {
      const reply = await route.handle({
        access: 'read-token', method: 'GET', url: new URL('http://localhost/api/crossex/state'),
        signal: new AbortController().signal, guardReply() {}, params: [], readJson: async () => ({}),
      });
      assert.ok('status' in reply && reply.status === 200);
      const body = reply.body as Record<string, unknown>;
      assert.equal(body.localOnly, true);
      assert.equal('sessionScope' in body, false);
      assert.equal('fingerprint' in body, false);
      continue;
    }
    if (route.method === 'GET' && route.path === '/api/crossex/local-history') {
      const reply = await route.handle({
        access: 'read-token', method: 'GET', url: new URL('http://localhost/api/crossex/local-history?view=failures&limit=20&page=1'),
        signal: new AbortController().signal, guardReply() {}, params: [], readJson: async () => ({}),
      });
      assert.ok('status' in reply && reply.status === 200);
      const body = reply.body as Record<string, unknown>;
      assert.equal(body.source, 'local_ledger');
      assert.equal(body.complete, false);
      assert.equal('sessionScope' in body, false);
      assert.equal('fingerprint' in body, false);
      await assert.rejects(async () => route.handle({
        access: 'read-token', method: 'GET', url: new URL('http://localhost/api/crossex/local-history?limit=999'),
        signal: new AbortController().signal, guardReply() {}, params: [], readJson: async () => ({}),
      }), (err: unknown) => err instanceof ContractError && err.status === 400);
      await assert.rejects(async () => route.handle({
        access: 'read-token', method: 'GET', url: new URL('http://localhost/api/crossex/local-history?pair=BYBIT_FUTURE_NOPE_USDT:LONG|BINANCE_FUTURE_NOPE_USDT:SHORT|qty:1'),
        signal: new AbortController().signal, guardReply() {}, params: [], readJson: async () => ({}),
      }), (err: unknown) => err instanceof ContractError && err.status === 404);
      continue;
    }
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
    } else if (route.method === 'POST' && !String(route.path).endsWith('/preview') && !String(route.path).endsWith('/balance-preview') && !String(route.path).endsWith('/rebalance-preview')) {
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

async function unresolved(t: TestContext, options?: Partial<ServiceOptions>) {
  const f = await fixture(t, options);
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
    assert.equal(held.owned[order.venue as 'GATE' | 'BINANCE' | 'OKX'], '0');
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
  const first = await f.read();
  assert.equal(first.pendingFill, '2');
  assert.equal(first.pendingConflict, false);
  f.flags.reads.history = privateReads({ history_orders: [], history_trades: [exchangeFill(order, '4', '13', '22')] }).history;
  const state = await f.read();
  assert.equal(state.pendingId, '11');
  assert.equal(state.pendingFill, '2');
  assert.equal(state.pendingConflict, true);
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
    assert.equal(state.job?.status, mode === 'full' ? 'completed' : 'paused');
    assert.equal(f.orders.length, mode === 'full' ? 2 : 1);
    if (mode === 'refused') {
      await f.control('resume');
      assert.equal((await f.read()).job?.status, 'running');
    }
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
  const started = performance.now();
  try {
    await f.tick();
    assert.ok(performance.now() - started < 10000);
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
    const f = await fixture(t, { autoResume: false });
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

test('CrossEx 空闲按 60 秒休眠，新命令受理与停机均立即唤醒调度', async t => {
  const f = await fixture(t);
  const delays: number[] = [];
  const paused = signal();
  const secondPause = signal();
  const run = f.service.run({
    stopped: () => false,
    notReady: () => null,
    pause: ms => {
      delays.push(ms);
      if (delays.length === 1) paused.release();
      if (delays.length === 2) secondPause.release();
      return new Promise<void>(() => {});
    },
  });
  await paused.ready;
  assert.deepEqual(delays, [60_000]);
  await f.start();
  await secondPause.ready;
  assert.equal(f.orders.length, 2);
  assert.deepEqual(delays, [60_000, 15_000]);
  f.service.beginStop();
  await run;
});

test('CrossEx POST 迟到返回不同受理号且已知零成交时落盘冲突，阻断零成交结清', async t => {
  const f = await fixture(t);
  f.flags.gateFill = '0';
  f.flags.onPlace = async () => {
    f.orders[0].id = '11';
    f.orders[0].terminal = false;
    f.orders[0].status = 'OPEN';
    const during = await f.read();
    assert.equal(during.pendingId, '11');
    assert.equal(during.pendingFill, '0');
    assert.equal(during.pendingConflict, false);
    f.flags.hideHistory = true;
    f.orders[0].id = '22';
  };
  await f.start();
  await f.tick();
  const held = await f.read();
  assert.equal(held.job?.status, 'review');
  assert.equal(held.pendingId, '11');
  assert.equal(held.pendingFill, '0');
  assert.equal(held.pendingConflict, true);
  f.flags.lookup = o => ({ ...o, id: '11', filled: '0', average: null, status: 'CANCELLED', terminal: true, at: f.flags.now });
  await assert.rejects(f.control('reconcile'), /不符/);
  f.restart();
  await f.tick();
  const after = await f.read();
  assert.equal(after.pendingConflict, true);
  assert.ok(after.job?.pending);
  assert.equal(after.job?.status, 'review');
});

test('CrossEx 成交后持仓快照短暂滞后自动退避重试成功，外部异常仓位立即中止不重试', async t => {
  const f = await fixture(t);
  let lagReads = 0;
  let laggedPositions = flat();
  let marketReads = 0;
  const pauses: number[] = [];
  f.flags.onPause = ms => { pauses.push(ms); };
  f.flags.onMarket = async () => { marketReads++; };
  f.flags.onPlace = async () => {
    laggedPositions = f.orders.length === 1 ? flat() : { GATE: '15', BINANCE: '0', OKX: '0' };
    lagReads = f.orders.length === 1 ? 4 : 2;
  };
  f.flags.reads.account = async () => {
    f.flags.seen++;
    const positions = lagReads > 0 ? (lagReads--, structuredClone(laggedPositions)) : structuredClone(f.a.positions);
    return f.positions.read(structuredClone({ ...f.a, positions, at: f.flags.now }));
  };
  await f.start({ qty: '15' });
  marketReads = 0;
  await f.tick();
  const done = await f.read();
  assert.equal(done.job?.status, 'completed');
  assert.equal(f.orders.length, 2);
  assert.deepEqual(done.owned, { GATE: '15', BINANCE: '-15', OKX: '0' });
  assert.deepEqual(pauses, [250, 500, 750, 1000, 250, 500]);
  // 首腿等待 2500ms > 2000ms 时顺手重读一次对冲行情（1 批前 + 1 初读 + 1 重读 + 1 done.read）
  assert.equal(marketReads, 4);

  const f2 = await fixture(t);
  const pauses2: number[] = [];
  f2.flags.onPause = ms => { pauses2.push(ms); };
  f2.flags.onPlace = async () => { f2.a.positions.OKX = '1'; };
  await f2.start({ qty: '15' });
  await f2.tick();
  const bad = await f2.read();
  assert.equal(bad.job?.status, 'review');
  assert.equal(f2.orders.length, 1);
  assert.deepEqual(pauses2, []);
  assert.match(bad.job!.message, /外部仓位/);
});

test('CrossEx 存在未决委托且挂单含冲突记录时，同 UID 换钥仍成功并保留冲突证据', async t => {
  const nextCreds = { key: 'rotated-conflict-key', secret: 'rotated-conflict-secret' };
  const makeCandidate = (openOrders: unknown[]) => createClient(nextCreds, async input => {
    const name = new URL(String(input)).pathname.split('/crossex/')[1];
    const table: Record<string, unknown> = {
      accounts: {
        user_id: '42', account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE',
        margin_balance: '1000', available_margin: '1000',
        initial_margin: '0', maintenance_margin: '0', initial_margin_rate: '0', maintenance_margin_rate: '0',
      },
      positions: [],
      'positions/leverage': { GATE_FUTURE_KORU_USDT: '25', BINANCE_FUTURE_KORU_USDT: '20', OKX_FUTURE_KORU_USDT: '12' },
      open_orders: openOrders,
    };
    return Response.json(table[name]);
  });

  const { f, raw } = await unresolved(t);
  const before = await f.read();
  f.flags.reads.account = makeCandidate([
    { ...raw('0', 100), state: 'OPEN', order_id: '11' },
    { ...raw('0', 100), state: 'OPEN', order_id: '22', side: 'SELL' },
  ]).account;
  await f.send('setup', { bindingVersion: before.bindingVersion, credentials: nextCreds });
  f.flags.reads = {};
  assert.deepEqual(readCredentials(f.dir), nextCreds);
  const after = await f.read();
  assert.notEqual(after.bindingVersion, before.bindingVersion);
  assert.equal(after.pendingId, '11');
  assert.equal(after.absentAfter, null);

  const { f: f2, raw: raw2 } = await unresolved(t);
  const before2 = await f2.read();
  f2.flags.reads.account = makeCandidate([
    { ...raw2('0', 100), state: 'OPEN', order_id: '11' },
    { ...raw2('0', 100), state: 'OPEN', order_id: '22' },
  ]).account;
  await f2.send('setup', { bindingVersion: before2.bindingVersion, credentials: nextCreds });
  f2.flags.reads = {};
  assert.deepEqual(readCredentials(f2.dir), nextCreds);
  const after2 = await f2.read();
  assert.equal(after2.pendingConflict, true);
  assert.equal(after2.absentAfter, null);
});

test('CrossEx state 支持 history=0 跳过历史查询，有未决或待核对时强制拉取历史，路由校验非法参数', async t => {
  const f = await fixture(t);
  let historyCalls = 0;
  f.flags.onHistory = async () => { historyCalls++; };
  const idle = await f.service.state('BINANCE', subject, { history: false });
  assert.equal(historyCalls, 0);
  assert.equal(idle.historyLoaded, false);
  assert.deepEqual(idle.orders, []);
  assert.deepEqual(idle.trades, []);

  const route = crossExModule(f.service).http!.routes.find(r => r.path === '/api/crossex/state')!;
  const req = (query: string): ModuleRequest => ({
    access: 'session', sessionId: subject, method: 'GET',
    url: new URL('http://localhost/api/crossex/state' + query),
    signal: new AbortController().signal, guardReply() {}, params: [],
    readJson: async () => ({}),
  });
  const res0 = await route.handle(req('?short=BINANCE&history=0'));
  assert.ok('body' in res0 && res0.status === 200);
  assert.equal((res0.body as { historyLoaded?: boolean }).historyLoaded, false);
  assert.equal(historyCalls, 0);
  const res1 = await route.handle(req('?short=BINANCE&history=1'));
  assert.ok('body' in res1 && res1.status === 200);
  assert.equal((res1.body as { historyLoaded?: boolean }).historyLoaded, true);
  assert.equal(historyCalls, 1);
  await assert.rejects(async () => route.handle(req('?short=BINANCE&history=2')), /仅支持 0 或 1/);

  let accountCalls = 0;
  const gate = signal();
  f.flags.onAccount = async () => { accountCalls++; await gate.ready; };
  const p1 = f.service.state('BINANCE', 'session-a', { history: false });
  const p2 = f.service.state('BINANCE', 'session-b', { history: false });
  await immediate();
  gate.release();
  const [s1, s2] = await Promise.all([p1, p2]);
  assert.equal(accountCalls, 1);
  assert.notEqual(s1.sessionScope, s2.sessionScope);
  f.flags.onAccount = undefined;

  f.flags.unknown = f.flags.missing = true;
  await f.start();
  await f.tick();
  const callsBefore = historyCalls;
  const review = await f.service.state('BINANCE', subject, { history: false });
  assert.equal(review.job?.status, 'review');
  assert.equal(review.historyLoaded, true);
  assert.equal(review.pendingId, f.orders[0].id);
  assert.ok(historyCalls > callsBefore);
  const callsAfterDiscovery = historyCalls;
  const review2 = await f.service.state('BINANCE', subject, { history: false });
  assert.equal(review2.historyLoaded, true);
  assert.equal(historyCalls, callsAfterDiscovery + 1);
});

test('CrossEx 重启恢复将 .hold 冲突落盘后清理残留 .hold 标记文件', async t => {
  const { f, order, trade } = await unresolved(t);
  const holdPath = join(f.dir, 'crossex-koru-' + digest(order.text) + '.hold');
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    f.flags.trades = [trade('99', '2', 100)];
    await f.read();
    assert.equal(existsSync(holdPath), true);
  } finally {
    db.exec('ROLLBACK');
    db.close();
  }
  f.flags.trades = [];
  f.restart();
  assert.equal(existsSync(holdPath), false);
  const restored = await f.read();
  assert.equal(restored.pendingConflict, true);
  assert.equal(restored.absentAfter, null);
  f.restart();
  assert.equal((await f.read()).pendingConflict, true);
  assert.equal(existsSync(holdPath), false);
});

test('CrossEx setLeverage 在途拒单期间 status/seal/同号 command 保持未知与处理中，拒单后单调收敛为 rejected 且不重发', async t => {
  const f = await fixture(t);
  const version = (await f.read()).bindingVersion;
  const config = { venue: 'BINANCE', leverage: '18', expectedLeverage: '20', uid: '42' };
  const entered = signal(), release = signal();
  f.flags.setting = 'reject';
  f.flags.onSetLeverage = async () => { entered.release(); await release.ready; };
  const inflight = f.send('leverage', config, 'lev-inflight');
  await entered.ready;
  try {
    assert.equal(f.service.status('leverage', 'lev-inflight', subject).state, 'unknown');
    assert.equal(f.service.status('leverage', 'lev-inflight', 'other').state, 'unknown');
    assert.equal(f.service.status('setup', 'lev-inflight', subject).state, 'unknown');
    assert.throws(() => f.service.seal({ operation: 'leverage', requestId: 'lev-inflight', confirm: true }, subject), /原请求仍在处理中，暂不能封存/);
    assert.throws(() => f.service.seal({ operation: 'leverage', requestId: 'lev-inflight', confirm: true }, 'other'), /不可核对其他会话或操作/);
    assert.throws(() => f.service.seal({ operation: 'setup', requestId: 'lev-inflight', confirm: true }, subject), /不可核对其他会话或操作/);
    await assert.rejects(
      f.send('leverage', config, 'lev-inflight'),
      (e: unknown) => e instanceof ContractError && e.status === 503 && e.code === 'busy' && /仍在处理中/.test(e.message),
    );
    await assert.rejects(
      f.send('leverage', { ...config, leverage: '16' }, 'lev-inflight'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'request_reused' && /请求编号已被其他操作使用/.test(e.message),
    );
    await assert.rejects(
      f.service.command('leverage', { ...config, confirm: true, requestId: 'lev-inflight' }, 'other'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'request_reused',
    );
    await assert.rejects(
      f.send('setup', { credentials: null, bindingVersion: version }, 'lev-inflight'),
      (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'request_reused',
    );
    await assert.rejects(f.send('leverage', config, 'lev-other'), /其他操作正在处理中，本次未派发/);
    assert.equal(f.service.status('leverage', 'lev-other', subject).state, 'rejected');
  } finally {
    f.flags.onSetLeverage = undefined;
    release.release();
    await assert.rejects(inflight, /拒绝调整/);
  }
  assert.equal(f.service.status('leverage', 'lev-inflight', subject).state, 'rejected');
  assert.equal(f.service.seal({ operation: 'leverage', requestId: 'lev-inflight', confirm: true }, subject).state, 'rejected');
  assert.equal((await f.read()).pendingLeverage, null);
  await assert.rejects(f.send('leverage', config, 'lev-inflight'), /拒绝调整/);
  assert.equal(f.flags.setCalls, 1);
  f.restart();
  assert.equal(f.service.status('leverage', 'lev-inflight', subject).state, 'rejected');
  await assert.rejects(f.send('leverage', config, 'lev-inflight'), /拒绝调整/);
  assert.equal(f.flags.setCalls, 1);
});

test('CrossEx historyLoaded 与 historyError 反映真实加载结果：失败、账户锁缺失、未配置与版本变化均不伪报已加载', async t => {
  const f = await fixture(t);
  const gate = signal();
  let historyCalls = 0;
  f.flags.reads.history = async () => { historyCalls++; await gate.ready; throw new Error('history offline'); };
  const p1 = f.service.state('BINANCE', 'session-a', { history: true });
  const p2 = f.service.state('BINANCE', 'session-b', { history: true });
  await immediate();
  gate.release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(historyCalls, 1);
  for (const r of [r1, r2]) {
    assert.equal(r.historyLoaded, false);
    assert.ok(r.historyError);
    assert.equal(r.accountError, null);
    assert.ok(r.account);
    assert.deepEqual(r.orders, []);
    assert.deepEqual(r.trades, []);
  }
  f.flags.reads = {};

  const { jobId } = await f.start();
  let marketStep = 0;
  f.flags.onMarket = async () => {
    const step = marketStep++;
    if (step === 0) await f.send('control', { jobId, action: 'pause' });
    else if (step === 1) await f.send('control', { jobId, action: 'stop' });
  };
  const changed = await f.service.state('BINANCE', subject, { history: true });
  f.flags.onMarket = undefined;
  assert.equal(changed.account, null);
  assert.deepEqual(changed.orders, []);
  assert.deepEqual(changed.trades, []);
  assert.equal(changed.historyLoaded, false);
  assert.match(changed.historyError!, /等待最新现场/);
  assert.equal(changed.accountError, changed.historyError);

  f.flags.externalLock = true;
  f.restart();
  const lockWithHistory = await f.service.state('BINANCE', subject, { history: true });
  assert.equal(lockWithHistory.account, null);
  assert.match(lockWithHistory.accountError!, /账户锁/);
  assert.equal(lockWithHistory.historyLoaded, false);
  assert.equal(lockWithHistory.historyError, lockWithHistory.accountError);

  const lockNoHistory = await f.service.state('BINANCE', subject, { history: false });
  assert.equal(lockNoHistory.account, null);
  assert.match(lockNoHistory.accountError!, /账户锁/);
  assert.equal(lockNoHistory.historyLoaded, false);
  assert.equal(lockNoHistory.historyError, null);

  f.flags.externalLock = false;
  await f.setup(credentials);
  await f.setup(null);
  const unconfigured = await f.service.state('BINANCE', subject, { history: true });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.account, null);
  assert.equal(unconfigured.accountError, null);
  assert.equal(unconfigured.historyLoaded, false);
  assert.equal(unconfigured.historyError, null);
});

test('CrossEx review 60 秒休眠期间 state 遇 SQLITE_BUSY 触发 saveEvidence 失败立即唤醒进入 3 秒恢复', { timeout: 5000 }, async t => {
  const { f, trade } = await unresolved(t, { autoResume: false });
  const delays: number[] = [];
  const sleeping = signal(), woken = signal(), releaseRecovery = signal(), recovered = signal();
  const run = f.service.run({
    stopped: () => false,
    notReady: () => null,
    pause: async ms => {
      delays.push(ms);
      if (delays.length === 1) {
        sleeping.release();
        await new Promise<void>(() => {});
      } else if (delays.length === 2) {
        woken.release();
        await releaseRecovery.ready;
      } else if (delays.length === 3) {
        recovered.release();
        await new Promise<void>(() => {});
      }
    },
  });
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    await sleeping.ready;
    assert.deepEqual(delays, [60_000]);
    db.exec('BEGIN IMMEDIATE');
    f.flags.trades = [trade('77', '2', 100)];
    const locked = await f.read();
    assert.equal(locked.pendingFill, '2');
    assert.match(locked.notice!, /暂不可写/);
    await woken.ready;
    assert.deepEqual(delays, [60_000, 3000]);
    // 二次失败时已处于 unsaved 态，不重复紧循环唤醒 3 秒退避。
    f.flags.trades = [trade('78', '1', 101)];
    assert.equal((await f.read()).pendingFill, '3');
    await immediate();
    assert.deepEqual(delays, [60_000, 3000]);
    db.exec('ROLLBACK');
    f.flags.trades = [];
    releaseRecovery.release();
    await recovered.ready;
    assert.deepEqual(delays, [60_000, 3000, 60_000]);
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
    f.service.beginStop();
    releaseRecovery.release();
    await run;
  }
  f.restart();
  const persisted = await f.read();
  assert.equal(persisted.pendingFill, '3');
  assert.equal(persisted.job?.status, 'review');
});

test('CrossEx pruneCmds 与 pruneExecs 在墙钟回拨及第 64 次 rejectAccepted 时保留活跃记录并裁剪旧记录', async t => {
  // 1) 墙钟大幅回拨 + 活跃 leverage.requestId + 当次 result.requestId
  const f = await fixture(t);
  f.flags.now = 2_000_000_000_000;
  f.flags.setting = 'lost';
  const levConfig = { venue: 'BINANCE', leverage: '18', expectedLeverage: '20', uid: '42' };
  await f.send('leverage', levConfig, 'active-lev'); // commit #2
  const pad1 = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    pad1.exec('BEGIN IMMEDIATE');
    const ins = pad1.prepare('INSERT INTO commands VALUES(?,?,?,?,?,?,?)');
    for (let i = 0; i < 505; i++) ins.run('old-' + i, 'start', digest(subject), 'sealed', 2_000_000_000_000, null, '原请求已封存，不得派发');
    pad1.exec('COMMIT');
  } finally { pad1.close(); }
  for (let i = 505; i < 510; i++) {
    f.service.seal({ operation: 'start', requestId: 'old-' + i, confirm: true }, subject);
  }
  f.flags.now = 1_500_000_000_000;
  for (let i = 0; i < 5; i++) {
    f.service.seal({ operation: 'start', requestId: 'after-rollback-' + i, confirm: true }, subject);
  }
  let version = (await f.service.state('BINANCE', subject, { history: false })).bindingVersion;
  for (let i = 1; i <= 62; i++) {
    await f.send('setup', { credentials, bindingVersion: version }, 'rot-' + i);
    version = (await f.service.state('BINANCE', subject, { history: false })).bindingVersion;
  }
  const db1 = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    assert.equal(Number(db1.prepare('SELECT COUNT(*) AS c FROM commands').get()!.c), 501);
    assert.ok(db1.prepare('SELECT 1 FROM commands WHERE requestId=?').get('active-lev'));
    assert.ok(db1.prepare('SELECT 1 FROM commands WHERE requestId=?').get('rot-62'));
    assert.ok(db1.prepare('SELECT 1 FROM commands WHERE requestId=?').get('after-rollback-0'));
    assert.ok(db1.prepare('SELECT 1 FROM commands WHERE requestId=?').get('after-rollback-4'));
    assert.equal(db1.prepare('SELECT 1 FROM commands WHERE requestId=?').get('old-0'), undefined);
  } finally { db1.close(); }
  assert.equal(f.service.status('leverage', 'active-lev', subject).state, 'accepted');
  assert.equal(f.service.status('setup', 'rot-62', subject).state, 'accepted');
  assert.equal(f.service.status('start', 'after-rollback-0', subject).state, 'rejected');
  assert.equal(f.service.status('start', 'old-0', subject).state, 'unknown');

  // 2) rejectAccepted 命中第 64 次提交时保留当次刚覆写为拒绝的 requestId
  const f2 = await fixture(t);
  const { jobId: prepJobId } = await f2.start(); // commit #2
  for (let i = 0; i < 29; i++) {
    await f2.send('control', { jobId: prepJobId, action: 'pause' });
    const rev = (await f2.service.state('BINANCE', subject, { history: false })).revision;
    await f2.send('control', { jobId: prepJobId, action: 'resume', uid: '42', revision: rev, remaining: '45' });
  }
  await f2.send('control', { jobId: prepJobId, action: 'pause' }); // commit #61
  await f2.send('control', { jobId: prepJobId, action: 'stop' }); // commit #62
  const entered = signal(), release = signal();
  f2.flags.setting = 'reject';
  f2.flags.onSetLeverage = async () => { entered.release(); await release.ready; };
  const rej64 = f2.send('leverage', levConfig, 'lev-reject-64'); // accept 为第 63 次提交
  await entered.ready;
  const pad2 = new DatabaseSync(join(f2.dir, 'crossex-koru.sqlite'));
  try {
    pad2.exec('BEGIN IMMEDIATE');
    const ins = pad2.prepare('INSERT INTO commands VALUES(?,?,?,?,?,?,?)');
    for (let i = 0; i < 515; i++) ins.run('pad-' + i, 'start', digest(subject), 'sealed', f2.flags.now, null, '原请求已封存，不得派发');
    pad2.exec('COMMIT');
  } finally { pad2.close(); }
  for (let i = 515; i < 520; i++) {
    f2.service.seal({ operation: 'start', requestId: 'pad-' + i, confirm: true }, subject);
  }
  f2.flags.onSetLeverage = undefined;
  release.release();
  await assert.rejects(rej64, /拒绝调整/); // rejectAccepted 为第 64 次提交
  const db2 = new DatabaseSync(join(f2.dir, 'crossex-koru.sqlite'));
  try {
    assert.equal(Number(db2.prepare('SELECT COUNT(*) AS c FROM commands').get()!.c), 501);
    const row = db2.prepare('SELECT rejection FROM commands WHERE requestId=?').get('lev-reject-64');
    assert.ok(row && typeof row.rejection === 'string' && /拒绝调整/.test(row.rejection));
    assert.equal(db2.prepare('SELECT 1 FROM commands WHERE requestId=?').get('pad-0'), undefined);
    assert.ok(db2.prepare('SELECT 1 FROM commands WHERE requestId=?').get('pad-519'));
  } finally { db2.close(); }
  assert.equal(f2.service.status('leverage', 'lev-reject-64', subject).state, 'rejected');
  await assert.rejects(f2.send('leverage', levConfig, 'lev-reject-64'), /拒绝调整/);
  assert.equal(f2.flags.setCalls, 1);

  // 3) pruneExecs 保留活跃 job.id 与最新 5000 条执行记录，裁剪更旧执行记录
  const f3 = await fixture(t);
  const { jobId } = await f3.start({ qty: '45', slice: '15' });
  await f3.tick();
  await f3.control('pause');
  const db3 = new DatabaseSync(join(f3.dir, 'crossex-koru.sqlite'));
  try {
    db3.exec('BEGIN IMMEDIATE');
    const ins = db3.prepare('INSERT INTO executions VALUES(?,?,?)');
    for (let i = 0; i < 5050; i++) ins.run('retired-' + i, 'retired-job', '{}');
    db3.exec('COMMIT');
  } finally { db3.close(); }
  f3.restart();
  for (let i = 0; i < 32; i++) {
    const rev = (await f3.service.state('BINANCE', subject, { history: false })).revision;
    await f3.send('control', { jobId, action: 'resume', uid: '42', revision: rev, remaining: '30' });
    await f3.send('control', { jobId, action: 'pause' });
  }
  const db3Check = new DatabaseSync(join(f3.dir, 'crossex-koru.sqlite'));
  try {
    assert.equal(Number(db3Check.prepare('SELECT COUNT(*) AS c FROM executions').get()!.c), 5002);
    assert.equal(Number(db3Check.prepare('SELECT COUNT(*) AS c FROM executions WHERE jobId=?').get(jobId!)!.c), 2);
    assert.equal(db3Check.prepare('SELECT 1 FROM executions WHERE text=?').get('retired-0'), undefined);
    assert.equal(db3Check.prepare('SELECT 1 FROM executions WHERE text=?').get('retired-49'), undefined);
    assert.ok(db3Check.prepare('SELECT 1 FROM executions WHERE text=?').get('retired-50'));
    assert.ok(db3Check.prepare('SELECT 1 FROM executions WHERE text=?').get('retired-5049'));
  } finally { db3Check.close(); }
});

test('CrossEx verifyReconcile 单事务原子回滚：commands 插入失败时 inBatch 与 job.status 保持不变', async t => {
  const f = await fixture(t);
  // 首批先核实双腿身份。第二批只滞后空腿数量，全空快照会另行触发换仓撤权。
  await f.start({ qty: '45', slice: '7.5' });
  await f.tick();
  assert.deepEqual((await f.read()).owned, { GATE: '7.5', BINANCE: '-7.5', OKX: '0' });
  f.flags.onPlace = async () => {
    if (f.orders.length !== 3) return;
    const lagging = await f.positions.read(structuredClone({ ...f.a, at: f.flags.now }));
    f.flags.reads.account = async () => lagging;
  };
  await f.tick(15000);
  f.flags.onPlace = undefined;
  delete f.flags.reads.account;
  const before = await f.read();
  assert.equal(before.job?.status, 'review');
  assert.equal(before.job?.pending, null);
  assert.deepEqual(before.owned, { GATE: '15', BINANCE: '-15', OKX: '0' });

  const readLedger = () => {
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try { return JSON.parse(String(db.prepare('SELECT payload FROM ledger WHERE id=1').get()!.payload)) as { inBatch: boolean; job: { status: string } }; }
    finally { db.close(); }
  };
  const baseline = readLedger();
  assert.equal(baseline.inBatch, true);

  const blocker = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    // 只拦截受理回执及该注入错误的回退记录。若提前被业务拒绝，不能冒充回滚成功。
    blocker.exec(`CREATE TRIGGER block_reconcile BEFORE INSERT ON commands
      WHEN NEW.requestId = 'reconcile-fail' AND (NEW.receipt IS NOT NULL OR NEW.rejection = 'CrossEx inject_reconcile_fail')
      BEGIN SELECT RAISE(ABORT, 'CrossEx inject_reconcile_fail'); END`);
    await assert.rejects(f.send('control', { jobId: before.job!.id, action: 'reconcile' }, 'reconcile-fail'), /CrossEx inject_reconcile_fail/);
  } finally {
    blocker.exec('DROP TRIGGER IF EXISTS block_reconcile');
    blocker.close();
  }
  assert.equal(f.service.status('control', 'reconcile-fail', subject).state, 'unknown');
  const afterFail = await f.read();
  assert.equal(afterFail.job?.status, 'review');
  assert.equal(afterFail.revision, before.revision);
  assert.deepEqual(afterFail.owned, before.owned);
  assert.ok(f.service.busy().length > 0);
  const persisted = readLedger();
  assert.equal(persisted.inBatch, true);
  assert.equal(persisted.job.status, 'review');
  assert.deepEqual(persisted, baseline);

  f.restart();
  assert.equal((await f.read()).job?.status, 'review');
  assert.equal(readLedger().inBatch, true);
  await f.send('control', { jobId: before.job!.id, action: 'reconcile' }, 'reconcile-ok');
  assert.equal((await f.read()).job?.status, 'paused');
  assert.equal(readLedger().inBatch, false);
});

test('CrossEx waitOwned 失败路径：首腿与对冲后 deadline 截断、过期/挂单/UID 变化立即中止、对冲后持续滞后转 review', async t => {
  // 1) 首腿 deadline (started + 8500) 截断不越窗
  const f1 = await fixture(t);
  const pauses1: number[] = [];
  let started1 = 0;
  f1.flags.onPause = ms => { pauses1.push(ms); };
  f1.flags.onPlace = async () => { started1 = f1.flags.now; f1.flags.now += 7500; f1.flags.delayed = true; };
  await f1.start({ qty: '15' });
  await f1.tick();
  assert.deepEqual(pauses1, [250, 500]);
  assert.ok(f1.flags.now <= started1 + 8500);
  assert.equal(f1.orders.length, 1);
  assert.equal((await f1.read()).job?.status, 'review');

  // 2) 对冲后 deadline (now + 3000) 截断不越窗
  const f2 = await fixture(t);
  const pauses2: number[] = [];
  let postHedgeReads = 0, hedgeBase = 0;
  f2.flags.onPause = ms => { pauses2.push(ms); };
  f2.flags.onPlace = async () => { if (f2.orders.length === 2) { postHedgeReads = 1; hedgeBase = f2.flags.now; } };
  f2.flags.reads.account = async () => {
    if (postHedgeReads > 0) {
      if (postHedgeReads === 2) f2.flags.now += 2100;
      postHedgeReads++;
      return f2.positions.read(structuredClone({ ...f2.a, positions: { GATE: '15', BINANCE: '0', OKX: '0' }, at: f2.flags.now }));
    }
    return f2.positions.read(structuredClone({ ...f2.a, at: f2.flags.now }));
  };
  await f2.start({ qty: '15' });
  await f2.tick();
  assert.deepEqual(pauses2, [250, 500]);
  assert.ok(f2.flags.now <= hedgeBase + 3000);
  assert.equal(f2.orders.length, 2);
  f2.flags.reads = {};
  const s2 = await f2.read();
  assert.equal(s2.job?.status, 'review');
  assert.deepEqual(s2.owned, { GATE: '15', BINANCE: '-15', OKX: '0' });

  // 3) 账户过期 (>= 6000ms) / 存在挂单 / UID 变化立即中止不重试
  for (const mode of ['stale', 'openOrder', 'uid'] as const) {
    const f3 = await fixture(t);
    const pauses3: number[] = [];
    f3.flags.onPause = ms => { pauses3.push(ms); };
    f3.flags.onPlace = async () => {
      f3.flags.delayed = true;
      if (mode === 'stale') f3.flags.accountAge = 6000;
      if (mode === 'openOrder') f3.a.openOrders = [{ ...f3.orders[0], terminal: false, status: 'OPEN' }];
      if (mode === 'uid') f3.a.uid = '99';
    };
    await f3.start({ qty: '15' });
    await f3.tick();
    assert.deepEqual(pauses3, [], mode);
    assert.equal(f3.orders.length, 1, mode);
    f3.flags.accountAge = 0;
    f3.a.openOrders = [];
    f3.a.uid = '42';
    const s3 = await f3.read();
    assert.equal(s3.job?.status, 'review', mode);
    assert.match(s3.job!.message, mode === 'stale' ? /过期/ : mode === 'openOrder' ? /挂单/ : /账户身份/, mode);
  }

  // 4) 对冲后持仓持续滞后耗尽退避最终转 review
  const f4 = await fixture(t);
  const pauses4: number[] = [];
  let lagPost = false;
  f4.flags.onPause = ms => { pauses4.push(ms); };
  f4.flags.onPlace = async () => { if (f4.orders.length === 2) lagPost = true; };
  f4.flags.reads.account = async () => f4.positions.read(structuredClone({
    ...f4.a, positions: lagPost ? { GATE: '15', BINANCE: '0', OKX: '0' } : f4.a.positions, at: f4.flags.now,
  }));
  await f4.start({ qty: '15' });
  await f4.tick();
  assert.deepEqual(pauses4, [250, 500, 750]);
  assert.equal(f4.orders.length, 2);
  f4.flags.reads = {};
  const s4 = await f4.read();
  assert.equal(s4.job?.status, 'review');
  assert.match(s4.job!.message, /实际持仓/);
  assert.deepEqual(s4.owned, { GATE: '15', BINANCE: '-15', OKX: '0' });
});

test('CrossEx Gate 首腿明确拒单并发 stop，解除 inBatch 且保持 stopped 不误覆写为 paused 或 review', async t => {
  for (const secondBatch of [false, true]) {
    const f = await fixture(t);
    await f.start({ qty: '45', slice: '15' });
    if (secondBatch) {
      await f.tick();
      assert.equal(f.orders.length, 2);
    }
    f.flags.onBeforePlace = async () => {
      f.flags.onBeforePlace = undefined;
      await f.control('stop');
      throw new OrderRejected('首腿明确拒绝');
    };
    await f.tick(secondBatch ? 15_000 : 0);
    assert.equal(f.orders.length, secondBatch ? 2 : 0);
    const after = await f.read();
    assert.equal(after.job?.status, 'stopped');
    assert.equal(after.job?.pending, null);
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try {
      const ledger = JSON.parse(String(db.prepare('SELECT payload FROM ledger WHERE id=1').get()!.payload)) as { inBatch: boolean; job: { status: string } };
      assert.equal(ledger.inBatch, false);
      assert.equal(ledger.job.status, 'stopped');
    } finally { db.close(); }
    if (!secondBatch) assert.deepEqual(f.service.busy(), []);
    else assert.deepEqual(after.owned, { GATE: '15', BINANCE: '-15', OKX: '0' });
    f.restart();
    assert.equal((await f.read()).job?.status, 'stopped');
    await assert.rejects(f.control('resume'));
  }
});

test('CrossEx 调杠杆优先调用单腿 readQuote 跳过对腿、容量与资金费', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-lev-quote-'));
  let now = Date.now();
  const a: Account = {
    uid: '42', at: now, available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
    leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, openBlocked: null,
  };
  let readCalls = 0;
  const quoteCalls: Array<{ venue: Venue; opts: unknown }> = [];
  const makeQuote = (venue: Venue): Quote => ({
    venue, at: now, bid: '9.99', ask: '10', bids: [['9.99', '10000']], asks: [['10', '10000']],
    mark: '10', markAt: now, capacity: null, capacityAt: 0, capacityError: null,
    funding: null, nextFunding: null, ruleAt: now, error: null,
    rule: {
      min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
      defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }],
    },
  });
  const service = openCrossEx({
    dir, now: () => now, assertWriter() {},
    holdLocks: async () => ({ release() {} }),
    market: {
      async read(short) { readCalls++; return { gate: makeQuote('GATE'), short: makeQuote(short) }; },
      async readQuote(venue, opts) { quoteCalls.push({ venue, opts }); return makeQuote(venue); },
    },
    clientFactory: () => ({
      async account() { return structuredClone({ ...a, at: now }); },
      async history() { return { orders: [], trades: [] }; },
      async place() { throw new Error('unused'); },
      async lookup() { return null; },
      async proveMissing() {},
      async setLeverage(venue, leverage) { a.leverage[venue as 'GATE' | 'BINANCE' | 'OKX'] = leverage; },
    }),
  });
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const v0 = (await service.state('BINANCE', subject, { history: false })).bindingVersion;
  await service.command('setup', { confirm: true, requestId: 'bind', bindingVersion: v0, credentials }, subject);
  const s0 = await service.state('BINANCE', subject, { history: false });
  readCalls = 0;
  await service.command('leverage', {
    confirm: true, requestId: 'lev-bn', uid: '42', venue: 'BINANCE', leverage: '20', expectedLeverage: '5',
    revision: s0.revision, expectedPosition: '0',
  }, subject);
  assert.equal(readCalls, 0);
  assert.deepEqual(quoteCalls, [{ venue: 'BINANCE', opts: { fresh: true, capacity: false, funding: false } }]);
  assert.equal(a.leverage.BINANCE, '20');
});

test('CrossEx 未决杠杆期间运行或暂停只减平仓任务时，调度按任务间隔休眠不空转，完成后自动回读结清', async t => {
  const f = await fixture(t);
  f.a.leverage = { GATE: '5', BINANCE: '5', OKX: '5' };
  await f.start({ qty: '45', slice: '45', gateLeverage: '5', shortLeverage: '5' });
  await f.tick();
  const opened = await f.read();
  assert.equal(opened.job?.status, 'completed');
  f.flags.setting = 'lost';
  await f.send('leverage', {
    uid: '42', venue: 'BINANCE', expectedPosition: '-45', revision: opened.revision, expectedLeverage: '5', leverage: '20',
    positionVersion: opened.account!.positionVersion,
  }, 'pending-run');
  await f.start({ action: 'close', qty: '45', slice: '15', intervalSec: 15, gateLeverage: '5', shortLeverage: '5' });
  const delays: number[] = [];
  let stopped = false;
  await f.service.run({
    stopped: () => stopped,
    notReady: () => null,
    pause: async ms => {
      delays.push(ms);
      if (delays.length === 1) {
        await f.control('pause');
      } else if (delays.length === 2) {
        await f.control('resume');
      } else if (delays.length === 3) {
        f.flags.now += ms;
      } else if (delays.length === 4) {
        f.a.leverage.BINANCE = '20';
        f.flags.now += ms;
      } else {
        stopped = true;
      }
    },
  });
  assert.deepEqual(delays, [15_000, 60_000, 15_000, 30_000, 60_000]);
  const state = await f.read();
  assert.deepEqual(state.owned, flat());
  assert.equal(state.job?.status, 'completed');
  assert.equal(state.pendingLeverage, null);
});

test('CrossEx state 透传历史截断标记，并在未加载、失败、并发合并与并发变更失效时正确重置', async t => {
  const f = await fixture(t);

  // 1. Concurrent coalescing (inflightStates) shares one history read and preserves truncation flags
  let historyCalls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  f.flags.reads.history = async () => {
    historyCalls++;
    await firstGate;
    return { orders: [], trades: [], ordersTruncated: true, tradesTruncated: true };
  };
  const p1 = f.service.state('BINANCE', subject, { history: true });
  const p2 = f.service.state('BINANCE', subject, { history: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(historyCalls, 1);
  releaseFirst();
  const [loaded1, loaded2] = await Promise.all([p1, p2]);
  assert.equal(loaded1.historyLoaded, true);
  assert.equal(loaded1.ordersTruncated, true);
  assert.equal(loaded1.tradesTruncated, true);
  assert.equal(loaded2.ordersTruncated, true);
  assert.equal(loaded2.tradesTruncated, true);

  // 2. history: false resets truncation flags to false
  const skipped = await f.service.state('BINANCE', subject, { history: false });
  assert.equal(skipped.historyLoaded, false);
  assert.equal(skipped.ordersTruncated, false);
  assert.equal(skipped.tradesTruncated, false);

  // 3. history() failure resets truncation flags to false
  f.flags.reads.history = async () => { throw new Error('CrossEx 历史读取超时'); };
  const failed = await f.service.state('BINANCE', subject, { history: true });
  assert.equal(failed.historyLoaded, false);
  assert.equal(failed.ordersTruncated, false);
  assert.equal(failed.tradesTruncated, false);
  assert.match(failed.historyError!, /超时/);

  // 4. Single mid-read revision bump triggers one retry and adopts fresh truncation flags
  let revAttempt = 0;
  f.flags.reads.history = async () => {
    revAttempt++;
    if (revAttempt === 1) {
      const s = await f.service.state('BINANCE', subject, { history: false });
      await f.send('leverage', {
        uid: '42', venue: 'BINANCE', expectedPosition: '0', revision: s.revision, expectedLeverage: '20', leverage: '15',
      }, 'rev-bump-1');
      return { orders: [], trades: [], ordersTruncated: true, tradesTruncated: true };
    }
    return { orders: [], trades: [], ordersTruncated: false, tradesTruncated: false };
  };
  const retried = await f.service.state('BINANCE', subject, { history: true });
  assert.equal(revAttempt, 2);
  assert.equal(retried.historyLoaded, true);
  assert.equal(retried.ordersTruncated, false);
  assert.equal(retried.tradesTruncated, false);

  // 5. Persistent mid-read revision bump exhausts retry and resets truncation flags to false
  let bumpIdx = 0;
  f.flags.reads.history = async () => {
    bumpIdx++;
    const s = await f.service.state('BINANCE', subject, { history: false });
    const nextLev = bumpIdx % 2 === 1 ? '10' : '15';
    const curLev = bumpIdx % 2 === 1 ? '15' : '10';
    await f.send('leverage', {
      uid: '42', venue: 'BINANCE', expectedPosition: '0', revision: s.revision, expectedLeverage: curLev, leverage: nextLev,
    }, 'rev-bump-loop-' + bumpIdx);
    return { orders: [], trades: [], ordersTruncated: true, tradesTruncated: true };
  };
  const invalidated = await f.service.state('BINANCE', subject, { history: true });
  assert.equal(bumpIdx, 2);
  assert.equal(invalidated.historyLoaded, false);
  assert.equal(invalidated.ordersTruncated, false);
  assert.equal(invalidated.tradesTruncated, false);
  assert.match(invalidated.historyError!, /正在变化/);

  // 6. Outer privateView error (e.g. clientFactory throws before account/history settle) resets flags to false
  const dir = mkdtempSync(join(tmpdir(), 'tp-cross-outer-'));
  const tNow = 1_797_512_500_000;
  const q = (venue: Venue): Quote => ({
    venue, at: tNow, bid: '9.99', ask: '10', bids: [['9.99', '10000']], asks: [['10', '10000']],
    mark: '10', markAt: tNow, capacity: null, capacityAt: tNow, capacityError: null,
    funding: '0', nextFunding: tNow + 90_000, ruleAt: tNow, error: null,
    rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
      defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
  });
  const svc = openCrossEx({
    dir, now: () => tNow, assertWriter() {},
    holdLocks: async () => ({ release() {} }),
    market: { read: async short => ({ gate: q('GATE'), short: q(short) }) },
    clientFactory: () => { throw new Error('客户端初始化失败'); },
  });
  t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
  saveCredentials(dir, credentials);
  const outerErr = await svc.state('BINANCE', subject, { history: true });
  assert.equal(outerErr.historyLoaded, false);
  assert.equal(outerErr.ordersTruncated, false);
  assert.equal(outerErr.tradesTruncated, false);
  assert.match(outerErr.historyError!, /账户锁/);
});

test('CrossEx 已有归属配对持仓继续开仓、等待价差、重启恢复、部分平仓与带仓调杠杆后再开仓全平', async t => {
  const f = await fixture(t);
  // 1. 空仓首次开仓 30 股
  await f.start({ qty: '30', slice: '15' });
  await f.tick();
  await f.tick(15000);
  const firstDone = await f.read();
  assert.equal(firstDone.job?.status, 'completed');
  assert.equal(firstDone.job?.startOwned, undefined);
  assert.deepEqual(firstDone.owned, { GATE: '30', BINANCE: '-30', OKX: '0' });

  // 2. 不平仓直接发起第二轮分时开仓 30 股，先等待价差，价差达标后执行首批、暂停重启恢复至完成
  await f.start({ qty: '30', slice: '15', spreadBps: '50' });
  const waiting = await f.read();
  assert.equal(waiting.job?.startOwned, '30');
  await f.tick();
  assert.equal(f.orders.length, 4);
  assert.match((await f.read()).job!.message, /价差/);

  f.flags.shortBid = '10.1';
  await f.tick(15000);
  const mid = await f.read();
  assert.equal(mid.job?.done, '15');
  assert.equal(mid.job?.startOwned, '30');
  assert.deepEqual(mid.owned, { GATE: '45', BINANCE: '-45', OKX: '0' });

  await f.control('pause');
  f.restart();
  assert.equal((await f.read()).job?.status, 'paused');
  assert.equal((await f.read()).job?.startOwned, '30');
  await f.control('resume');
  await f.tick(15000);
  const secondDone = await f.read();
  assert.equal(secondDone.job?.status, 'completed');
  assert.equal(secondDone.job?.done, '30');
  assert.equal(secondDone.job?.startOwned, '30');
  assert.deepEqual(secondDone.owned, { GATE: '60', BINANCE: '-60', OKX: '0' });

  // 3. 部分平仓 20 股
  await f.start({ action: 'close', qty: '20', slice: '20', spreadBps: '-150' });
  await f.tick();
  const partialClose = await f.read();
  assert.equal(partialClose.job?.status, 'completed');
  assert.equal(partialClose.job?.startOwned, undefined);
  assert.deepEqual(partialClose.owned, { GATE: '40', BINANCE: '-40', OKX: '0' });

  // 4. 带仓调 Binance 杠杆 20× -> 10×，按新杠杆继续开仓 20 股，再全部平仓
  await f.send('leverage', {
    uid: '42', venue: 'BINANCE', leverage: '10', expectedLeverage: '20', expectedPosition: '-40', revision: partialClose.revision,
    positionVersion: partialClose.account!.positionVersion,
  }, 'lev-add-open');
  assert.equal(f.a.leverage.BINANCE, '10');
  await f.start({ qty: '20', slice: '20', shortLeverage: '10', spreadBps: '-50' });
  await f.tick();
  const thirdDone = await f.read();
  assert.equal(thirdDone.job?.status, 'completed');
  assert.equal(thirdDone.job?.startOwned, '40');
  assert.deepEqual(thirdDone.owned, { GATE: '60', BINANCE: '-60', OKX: '0' });

  await f.start({ action: 'close', qty: '60', slice: '60', shortLeverage: '10', spreadBps: '-150' });
  await f.tick();
  assert.deepEqual((await f.read()).owned, flat());
  assert.deepEqual(f.service.busy(), []);
});

test('CrossEx 已有持仓继续开仓拦截异空腿、外部仓、未决杠杆与残腿，查无归档仍须全空，旧版无 startOwned 任务可恢复', async t => {
  const f = await fixture(t);
  await f.start({ qty: '15', slice: '15' });
  await f.tick();
  assert.deepEqual((await f.read()).owned, { GATE: '15', BINANCE: '-15', OKX: '0' });

  // 异空腿 OKX 开仓被拦截
  await assert.rejects(f.service.preview({ ...plan, short: 'OKX', shortLeverage: '12', qty: '15', slice: '15' }, subject), /两腿持仓不匹配/);

  // 外部仓位被拦截
  f.a.positions.GATE = '16';
  await assert.rejects(f.service.preview({ ...plan, qty: '15', slice: '15' }, subject), /外部仓位/);
  f.a.positions.GATE = '15';

  // 未决杠杆期间禁止继续开仓，但仍允许只减平仓预览
  const beforeLev = await f.read();
  f.flags.setting = 'lost';
  await f.send('leverage', {
    uid: '42', venue: 'BINANCE', leverage: '10', expectedLeverage: '20', expectedPosition: '-15', revision: beforeLev.revision,
    positionVersion: beforeLev.account!.positionVersion,
  }, 'pend-lev');
  await assert.rejects(f.service.preview({ ...plan, qty: '15', slice: '15' }, subject), /杠杆变更结果待核对/);
  const closePreview = await f.service.preview({ ...plan, action: 'close', qty: '15', slice: '15' }, subject);
  assert.equal(closePreview.plan.action, 'close');
  f.flags.now += 120_000;
  const settledState = await f.read();
  await f.send('settle-leverage', {
    pendingRequestId: 'pend-lev', uid: '42', observed: '20', revision: settledState.revision,
    positionVersion: settledState.account!.positionVersion,
  }, 'settle-pend-lev');

  // 持有已有仓位时加开出现未决委托（即使查无创建记录），因非全空仓仍禁止 archive-missing
  const fAbsent = await fixture(t);
  await fAbsent.start({ qty: '15', slice: '15' });
  await fAbsent.tick();
  await fAbsent.start({ qty: '15', slice: '15' });
  fAbsent.flags.absent = true;
  await fAbsent.tick();
  const absentRev = await fAbsent.read();
  assert.equal(absentRev.job?.status, 'review');
  assert.ok(absentRev.job?.pending);
  fAbsent.flags.now += 120_000;
  await assert.rejects(
    fAbsent.send('control', { jobId: absentRev.job!.id, action: 'archive-missing', pendingText: absentRev.job!.pending!.text }),
    /全部空仓/,
  );

  // 继续开仓时对冲腿拒单留下残腿：进入 review，禁止再开仓
  await f.start({ qty: '15', slice: '15' });
  f.flags.rejectHedge = true;
  await f.tick();
  const rev = await f.read();
  assert.equal(rev.job?.status, 'review');
  assert.deepEqual(rev.owned, { GATE: '30', BINANCE: '-15', OKX: '0' });
  await assert.rejects(f.service.preview({ ...plan, qty: '15', slice: '15' }, subject), /当前任务/);

  // 旧版账本无 startOwned 字段的暂停开仓任务跨重启可按默认 0 恢复完成
  const legacy = await fixture(t);
  await legacy.start({ qty: '30', slice: '15' });
  await legacy.tick();
  await legacy.control('pause');
  legacy.service.close();
  const db = new DatabaseSync(join(legacy.dir, 'crossex-koru.sqlite'));
  try {
    const saved = JSON.parse(String(db.prepare('SELECT payload FROM ledger WHERE id=1').get()!.payload));
    delete saved.job.startOwned;
    db.prepare('UPDATE ledger SET payload=? WHERE id=1').run(JSON.stringify(saved));
  } finally { db.close(); }
  legacy.restart();
  assert.equal((await legacy.read()).job?.startOwned, undefined);
  await legacy.control('resume');
  await legacy.tick(15000);
  const doneLegacy = await legacy.read();
  assert.equal(doneLegacy.job?.status, 'completed');
  assert.deepEqual(doneLegacy.owned, { GATE: '30', BINANCE: '-30', OKX: '0' });
});

test('CrossEx 对冲 FOK 拒单与价差不足自动等待补对冲：退避、零私密轮询、10次封顶、致命拒单、暂停/停止/重启与 24h 超时边界', async t => {
  // 1. 盘口价差暂不足期间：零 account() 私有查询、零 revision 写入；价差恢复后按 koru-h- 自动补单并跑完后续批次
  const f = await fixture(t);
  f.flags.onPlace = async () => { if (f.orders.length === 1) f.flags.shortBid = '9.0'; };
  await f.start({ qty: '30', slice: '15', spreadBps: '-10', slippageBps: '10' });
  await f.tick();
  const s1 = await f.read();
  assert.equal(s1.job!.status, 'running');
  assert.ok(s1.job!.pendingHedge);
  const seenBeforeWait = f.flags.seen;
  const revBeforeWait = s1.revision;
  for (let i = 0; i < 4; i++) await f.tick(2000);
  assert.equal(f.flags.seen, seenBeforeWait, '价差不足等待期间不应查询私有账户');
  assert.equal((await f.read()).revision, revBeforeWait, '稳态等待价差不应刷写账本 revision');
  assert.equal(f.orders.length, 1);
  // 价差回归但首次 FOK 0-fill REJECT（非致命）-> 指数退避后第二次自动成交
  f.flags.shortBid = '10.01';
  f.zeroFok(order => order.venue === 'BINANCE'
    ? { status: 'REJECT', rejection: '目标价位流动性不足，FOK/IOC 未成交' } : undefined);
  await f.tick(2000);
  f.flags.zero = undefined;
  const afterRej = await f.read();
  assert.equal(afterRej.job!.status, 'running', afterRej.job!.message);
  assert.equal(afterRej.job!.pendingHedge!.consecutiveRejects, 1);
  assert.equal(afterRej.job!.pendingHedge!.attempts, 1);
  // 退避 2s 内不发单，满 2s 后发新单成交并完成剩余第 2 批
  await f.tick(1999);
  assert.equal(f.orders.length, 2);
  await f.tick(1);
  assert.equal(f.orders.length, 3);
  assert.match(f.orders[2].text, /^koru-h-[0-9a-f-]+-[0-9a-f]{16}$/);
  assert.equal((await f.read()).job!.pendingHedge, null);
  assert.equal((await f.read()).job!.done, '15');
  await f.tick(15000);
  const finished = await f.read();
  assert.equal(finished.job!.status, 'completed');
  assert.deepEqual(finished.owned, { GATE: '30', BINANCE: '-30', OKX: '0' });

  // 2. 致命终态拒单（如保证金不足）立即转 review，不继续退避重试
  const fFatal = await fixture(t);
  fFatal.zeroFok(order => order.venue === 'BINANCE'
    ? { status: 'REJECT', rejection: '可用保证金不足，委托被拒' } : undefined);
  await fFatal.start({ qty: '15', slice: '15' });
  await fFatal.tick();
  const fatalState = await fFatal.read();
  assert.equal(fatalState.job!.status, 'review');
  assert.match(fatalState.job!.message, /可用保证金不足/);
  assert.ok(fatalState.job!.pendingHedge);

  // 3. 连续 10 次非致命 FOK 0-fill 后封顶转 review，防止死循环
  const fCap = await fixture(t);
  fCap.zeroFok(order => order.venue === 'BINANCE'
    ? { status: 'REJECT', rejection: '目标价位流动性不足，FOK/IOC 未成交' } : undefined);
  await fCap.start({ qty: '15', slice: '15' });
  await fCap.tick(); // attempt 1
  for (let i = 0; i < 9; i++) await fCap.tick(30_000);
  const capped = await fCap.read();
  assert.equal(capped.job!.status, 'review');
  assert.equal(capped.job!.pendingHedge!.consecutiveRejects, 10);
  assert.match(capped.job!.message, /连续 10 次/);

  // 4. 24 小时授权到期转 review 保留 pendingHedge；暂停、重启不自动下单；停止转 review 且禁止 resume-hedge
  const fCtrl = await fixture(t);
  fCtrl.flags.onPlace = async () => { if (fCtrl.orders.length === 1) fCtrl.flags.shortBid = '9.0'; };
  await fCtrl.start({ qty: '15', slice: '15' });
  await fCtrl.tick();
  await fCtrl.control('pause');
  const paused = await fCtrl.read();
  assert.equal(paused.job!.status, 'paused');
  assert.ok(paused.job!.pendingHedge);
  await fCtrl.tick(60_000);
  assert.equal(fCtrl.orders.length, 1);
  // 恢复补对冲后测试 24h 到期
  await fCtrl.send('control', {
    jobId: paused.job!.id, action: 'resume-hedge', uid: '42', residualQty: '15', revision: paused.revision,
  });
  await fCtrl.tick(86_400_001);
  const expired = await fCtrl.read();
  assert.equal(expired.job!.status, 'review');
  assert.match(expired.job!.message, /24 小时/);
  assert.ok(expired.job!.pendingHedge);
  // 恢复后重启必须回到 review，绝不自动补单
  await fCtrl.send('control', {
    jobId: expired.job!.id, action: 'resume-hedge', uid: '42', residualQty: '15', revision: expired.revision,
  });
  fCtrl.restart();
  fCtrl.flags.shortBid = '10.01';
  await fCtrl.tick(10_000);
  assert.equal((await fCtrl.read()).job!.status, 'review');
  assert.equal(fCtrl.orders.length, 1);
  // 恢复后再 stop：转 review 且 stopRequested=true，禁止再 resume-hedge
  const beforeStop = await fCtrl.read();
  await fCtrl.send('control', {
    jobId: beforeStop.job!.id, action: 'resume-hedge', uid: '42', residualQty: '15', revision: beforeStop.revision,
  });
  await fCtrl.control('stop');
  const stopped = await fCtrl.read();
  assert.equal(stopped.job!.status, 'review');
  assert.equal(stopped.job!.stopRequested, true);
  await assert.rejects(
    fCtrl.send('control', { jobId: stopped.job!.id, action: 'resume-hedge', uid: '42', residualQty: '15', revision: stopped.revision }),
    /不能继续等价差补对冲/,
  );
});

test('CrossEx 旧版 v0.313.1 残腿现场（175.8 / -174.8，无 pendingHedge）支持继续等价差补对冲与双腿一键平衡（reduce 与 hedge）', async t => {
  const seedLegacyStuck = async (f: Awaited<ReturnType<typeof fixture>>) => {
    await f.start({ qty: '100', slice: '1', spreadBps: '-10', slippageBps: '10' });
    f.service.close();
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try {
      const saved = JSON.parse(String(db.prepare('SELECT payload FROM ledger WHERE id=1').get()!.payload));
      saved.inBatch = true;
      saved.owned = { GATE: '175.8', BINANCE: '-174.8', OKX: '0' };
      saved.job.status = 'review';
      saved.job.done = '23';
      saved.job.startOwned = '151.8';
      saved.job.batches = 23;
      saved.job.pending = null;
      delete saved.job.pendingHedge;
      saved.job.lastOrders = [
        { id: '2', text: 'koru-old-2', venue: 'BINANCE', side: 'SELL', qty: '1', price: '10.005', reduceOnly: false, status: 'REJECT', terminal: true, filled: '0', average: null, at: f.flags.now },
        { id: '1', text: 'koru-old-1', venue: 'GATE', side: 'BUY', qty: '1', price: '10.000', reduceOnly: false, status: 'FILLED', terminal: true, filled: '1', average: '10.000', at: f.flags.now },
      ];
      db.prepare('UPDATE ledger SET payload=? WHERE id=1').run(JSON.stringify(saved));
    } finally { db.close(); }
    f.a.positions = { GATE: '175.8', BINANCE: '-174.8', OKX: '0' };
    f.positions.fill('GATE', '0', '175.8', f.flags.now);
    f.positions.fill('BINANCE', '0', '-174.8', f.flags.now);
    f.restart();
  };

  // A. 继续等价差补对冲（自动从 lastOrders 推断 Gate 均价 10.000）-> 补齐 1 股，done 23 -> 24 并续跑
  const fResume = await fixture(t);
  await seedLegacyStuck(fResume);
  const stA = await fResume.read();
  assert.equal(stA.job!.pendingHedge, undefined);
  await fResume.send('control', {
    jobId: stA.job!.id, action: 'resume-hedge', uid: '42', residualQty: '1', revision: stA.revision,
  });
  await fResume.tick();
  const afterA = await fResume.read();
  assert.deepEqual(afterA.owned, { GATE: '175.8', BINANCE: '-175.8', OKX: '0' });
  assert.equal(afterA.job!.done, '24');
  assert.equal(afterA.job!.batches, 24);
  assert.equal(afterA.job!.pendingHedge, null);
  assert.equal(afterA.job!.status, 'running');

  // B. 一键平衡默认只减平仓（reduce：卖 Gate 1 股 reduceOnly=true，即使账户禁止开仓/可用为负也成功）-> 174.8/-174.8，paused 可继续
  const fRed = await fixture(t);
  await seedLegacyStuck(fRed);
  fRed.a.openBlocked = '禁止开仓';
  fRed.a.available = '-10';
  const bpRed = await fRed.service.balancePreview({ strategy: 'reduce', slippageBps: '10' }, subject);
  assert.equal(bpRed.venue, 'GATE');
  assert.equal(bpRed.side, 'SELL');
  assert.equal(bpRed.qty, '1');
  assert.equal(bpRed.reduceOnly, true);
  const resRed = await fRed.send('balance', { previewId: bpRed.previewId }, 'bal-red-1');
  assert.match(resRed.message, /一键平衡并核实持仓/);
  const afterRed = await fRed.read();
  assert.deepEqual(afterRed.owned, { GATE: '174.8', BINANCE: '-174.8', OKX: '0' });
  assert.equal(afterRed.job!.done, '23');
  assert.equal(afterRed.job!.status, 'paused');
  assert.match(fRed.orders[0].text, /^koru-br-/);
  // 同请求号重放返回缓存受理回执且不重复下单
  await fRed.send('balance', { previewId: bpRed.previewId }, 'bal-red-1');
  assert.equal(fRed.orders.length, 1);

  // C. 一键平衡补齐缺失腿（hedge：卖 Binance 1 股 reduceOnly=false）-> 175.8/-175.8，done 23 -> 24，paused 可继续
  const fHdg = await fixture(t);
  await seedLegacyStuck(fHdg);
  const bpHdg = await fHdg.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, subject);
  assert.equal(bpHdg.venue, 'BINANCE');
  assert.equal(bpHdg.side, 'SELL');
  assert.equal(bpHdg.qty, '1');
  assert.equal(bpHdg.reduceOnly, false);
  await fHdg.send('balance', { previewId: bpHdg.previewId }, 'bal-hdg-1');
  const afterHdg = await fHdg.read();
  assert.deepEqual(afterHdg.owned, { GATE: '175.8', BINANCE: '-175.8', OKX: '0' });
  assert.equal(afterHdg.job!.done, '24');
  assert.equal(afterHdg.job!.status, 'paused');
  assert.match(fHdg.orders[0].text, /^koru-bh-/);
});

test('CrossEx 一键平衡边界：平仓残腿、FOK 0成交可重试、同步拒绝清除 pending、失联保留原号与价格漂移拦截', async t => {
  // 1. 平仓任务残腿（Gate 已卖 10，Binance 仍空 10）-> reduce 买平 Binance 推进 done；同步拒绝经 rejectAccepted 清理 pending
  const f = await fixture(t);
  await f.start({ qty: '15', slice: '15' });
  await f.tick();
  await f.start({ action: 'close', qty: '15', slice: '15', spreadBps: '-50' });
  f.flags.rejectHedge = true;
  await f.tick();
  assert.equal((await f.read()).job!.status, 'review');
  assert.deepEqual((await f.read()).owned, { GATE: '0', BINANCE: '-15', OKX: '0' });

  // 同步拒绝 -> rejectAccepted 清除 pending，不污染账本，可继续重试
  const bp1 = await f.service.balancePreview({ strategy: 'reduce', slippageBps: '10' }, subject);
  assert.equal(bp1.venue, 'BINANCE');
  assert.equal(bp1.side, 'BUY');
  assert.equal(bp1.reduceOnly, true);
  await assert.rejects(f.send('balance', { previewId: bp1.previewId }, 'bal-sync-rej'), /交易所拒绝/);
  assert.equal((await f.read()).job!.pending, null);
  assert.equal(f.service.status('balance', 'bal-sync-rej', subject).state, 'rejected');

  // FOK 0-fill -> 回到 review，仓位不变，可再次预览
  f.flags.rejectHedge = false;
  const bp2 = await f.service.balancePreview({ strategy: 'reduce', slippageBps: '10' }, subject);
  f.zeroFok(order => order.text.startsWith('koru-br-')
    ? { status: 'CANCELLED', rejection: '目标价位流动性不足，FOK/IOC 未成交' } : undefined);
  const zeroRes = await f.send('balance', { previewId: bp2.previewId }, 'bal-zero-1');
  f.flags.zero = undefined;
  assert.equal(f.orders.at(-1)!.filled, '0');
  assert.match(zeroRes.message, /FOK 未成交/);
  assert.equal((await f.read()).job!.pending, null);
  assert.deepEqual((await f.read()).owned, { GATE: '0', BINANCE: '-15', OKX: '0' });

  // 失联 POST -> 保留 pending 原号并在 review，reconcile 后结清完成（completed）
  const bp3 = await f.service.balancePreview({ strategy: 'reduce', slippageBps: '10' }, subject);
  f.flags.unknown = true;
  f.flags.missing = true;
  const lostRes = await f.send('balance', { previewId: bp3.previewId }, 'bal-lost-1');
  assert.match(lostRes.message, /未确认|待核对/);
  const lostState = await f.read();
  assert.equal(lostState.job!.status, 'review');
  assert.ok(lostState.job!.pending?.text.startsWith('koru-br-'));
  f.flags.unknown = false;
  f.flags.missing = false;
  await f.control('reconcile');
  const settled = await f.read();
  assert.equal(settled.job!.status, 'completed');
  assert.equal(settled.job!.done, '15');
  assert.deepEqual(settled.owned, flat());

  // 2. 价格漂移拦截、有利价收紧保护价、预览过期、hedge 杠杆漂移拦截
  const fDrift = await fixture(t);
  fDrift.flags.onPlace = async () => { if (fDrift.orders.length === 1) fDrift.flags.shortBid = '9.0'; };
  await fDrift.start({ qty: '15', slice: '15', spreadBps: '-10', slippageBps: '10' });
  await fDrift.tick();
  await fDrift.control('pause');
  fDrift.flags.shortBid = '10.01';
  // 2a. 价格向不利方向漂移超出预览保护价 -> 拒绝（Binance SELL limitPrice ~ 10.000，盘口骤跌到 9.50）
  const bpDrift = await fDrift.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, subject);
  fDrift.flags.shortBid = '9.50';
  await assert.rejects(fDrift.send('balance', { previewId: bpDrift.previewId }, 'bal-drift-1'), /超出预览保护价/);
  assert.equal(fDrift.orders.length, 1);

  // 2b. 预览 30 秒过期拦截
  fDrift.flags.shortBid = '10.01';
  const bpExp = await fDrift.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, subject);
  fDrift.flags.now += 31_000;
  await assert.rejects(fDrift.send('balance', { previewId: bpExp.previewId }, 'bal-exp-1'), /预览失效/);

  // 2c. hedge 策略下预览后目标腿杠杆漂移 -> 拦截
  const bpLev = await fDrift.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, subject);
  fDrift.a.leverage.BINANCE = '10';
  await assert.rejects(fDrift.send('balance', { previewId: bpLev.previewId }, 'bal-lev-1'), /目标腿杠杆已变化/);
  fDrift.a.leverage.BINANCE = '20';

  // 2d. 盘口向有利方向移动（shortBid 从 10.01 涨到 10.20）-> 实际发单保护价应按安全方向收紧至不低于 freshPricing.limitPrice
  const bpTight = await fDrift.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, subject);
  fDrift.flags.shortBid = '10.20';
  await fDrift.send('balance', { previewId: bpTight.previewId }, 'bal-tight-1');
  const sentOrder = fDrift.orders.at(-1)!;
  assert.equal(sentOrder.venue, 'BINANCE');
  assert.ok(Number(sentOrder.price) > Number(bpTight.limitPrice), '有利行情应向安全方向收紧限价');
});

test('CrossEx 一键平衡落盘后跨过盘口、规则、标记价或增仓容量截止时零发单，明确未发即释放配额', async t => {
  let reserved = 0;
  const checkL205: ServiceOptions['checkL205'] = input => {
    if (!input.reserve) return;
    reserved++;
    return () => { reserved--; };
  };
  const residual = async () => {
    const f = await fixture(t, { checkL205 });
    f.flags.onPlace = async () => { if (f.orders.length === 1) f.flags.shortBid = '9.0'; };
    await f.start({ qty: '15', slice: '15', spreadBps: '-10', slippageBps: '10' });
    await f.tick();
    await f.control('pause');
    f.flags.shortBid = '10.01';
    return f;
  };
  const cases = [
    ['hedge', 'bookAge', 5900], ['hedge', 'ruleAge', 29_900], ['hedge', 'markAge', 11_900], ['hedge', 'capacityAge', 5900],
    ['reduce', 'bookAge', 5900], ['reduce', 'ruleAge', 29_900], ['reduce', 'markAge', 11_900],
  ] as const;
  for (const [strategy, field, age] of cases) {
    const label = `${strategy}/${field}`, f = await residual();
    const { previewId } = await f.service.balancePreview({ strategy, slippageBps: '10' }, subject);
    f.flags[field] = age;
    f.flags.dispatchDelay = 150;
    await assert.rejects(f.send('balance', { previewId }, 'bal-expired'), /请求未发出/, label);
    assert.equal(f.orders.length, 1, label);
    assert.equal(f.service.status('balance', 'bal-expired', subject).state, 'rejected', label);
    assert.equal((await f.read()).job!.pending, null, label);
    assert.equal(reserved, 0, label);

    f.flags.dispatchDelay = 50;
    const retry = await f.service.balancePreview({ strategy, slippageBps: '10' }, subject);
    await f.send('balance', { previewId: retry.previewId }, 'bal-fresh');
    assert.equal(f.orders.length, 2, label + ' 有效期内只发一次');
    assert.equal(reserved, 0, label);
  }

  // 只减平仓不依赖开仓容量，容量过期不能挡住减险。
  const f = await residual();
  const { previewId } = await f.service.balancePreview({ strategy: 'reduce', slippageBps: '10' }, subject);
  f.flags.capacityAge = 60_000;
  f.flags.dispatchDelay = 150;
  await f.send('balance', { previewId });
  assert.equal(f.orders.length, 2);
});

test('CrossEx 一键平衡临发时合约规格已变化则零发单', async t => {
  const f = await fixture(t);
  f.flags.onPlace = async () => { if (f.orders.length === 1) f.flags.shortBid = '9.0'; };
  await f.start({ qty: '15', slice: '15', spreadBps: '-10', slippageBps: '10' });
  await f.tick();
  await f.control('pause');
  f.flags.shortBid = '10.01';
  const { previewId } = await f.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, subject);
  f.setBookCurrent(false);
  f.flags.dispatchDelay = 1;
  await assert.rejects(f.send('balance', { previewId }), /请求未发出/);
  assert.equal(f.orders.length, 1);
  assert.equal((await f.read()).job!.pending, null);
});

test('CrossEx R3 复核回归：L205 配额不泄漏、postHedge 读失败不撕裂状态、同步 422 流动性拒单走退避、连续 10 次盘口故障封顶', async t => {
  // 1. L205 配额上限仅够 1 批（$160）：首腿成交进 pendingHedge 即释放配额，多次补对冲重试与 balance hedge 零成重试均不泄漏自锁
  let activeReserved = 0;
  let maxObservedReserved = 0;
  const QUOTA_CAP = 160;
  const checkL205: ServiceOptions['checkL205'] = input => {
    if (input.reserve && input.notionalUsd) {
      if (activeReserved + input.notionalUsd > QUOTA_CAP) {
        throw new ContractError(409, 'l205_quota_exceeded', 'L205 配额超限');
      }
      activeReserved += input.notionalUsd;
      maxObservedReserved = Math.max(maxObservedReserved, activeReserved);
      let released = false;
      return () => {
        if (!released) { released = true; activeReserved -= input.notionalUsd!; }
      };
    }
  };
  const fL205 = await fixture(t, { checkL205 });
  fL205.flags.onPlace = async () => { if (fL205.orders.length === 1) fL205.flags.shortBid = '9.0'; };
  await fL205.start({ qty: '15', slice: '15', spreadBps: '-10', slippageBps: '10' });
  await fL205.tick();
  assert.equal(activeReserved, 0, '首腿成交转入 pendingHedge 后无在途委托，应立即释放 L205 预留配额');

  // 同步 422 非致命流动性拒单（OrderRejected fatal=false）走统一退避重试，且不占额外 L205 配额
  fL205.flags.shortBid = '10.01';
  fL205.flags.syncNonFatalHedge = true;
  await fL205.tick(2000);
  const afterSyncRej = await fL205.read();
  assert.equal(afterSyncRej.job!.status, 'running');
  assert.equal(afterSyncRej.job!.pending, null);
  assert.equal(afterSyncRej.job!.pendingHedge!.consecutiveRejects, 1);
  assert.equal(activeReserved, 0);

  // 退避 2s 后关闭同步拒单，自动补对冲成交完成
  fL205.flags.syncNonFatalHedge = false;
  await fL205.tick(2000);
  const doneL205 = await fL205.read();
  assert.equal(doneL205.job!.status, 'completed');
  assert.equal(activeReserved, 0);
  assert.ok(maxObservedReserved <= QUOTA_CAP);

  // balance strategy=hedge FOK 0-fill 后立即释放 L205 配额，二次重试不再被自己幽灵占额锁死
  const fBalQuota = await fixture(t, { checkL205 });
  fBalQuota.flags.onPlace = async () => { if (fBalQuota.orders.length === 1) fBalQuota.flags.shortBid = '9.0'; };
  await fBalQuota.start({ qty: '15', slice: '15', spreadBps: '-10', slippageBps: '10' });
  await fBalQuota.tick();
  await fBalQuota.control('pause');
  fBalQuota.flags.shortBid = '10.01';
  fBalQuota.zeroFok(order => order.text.startsWith('koru-bh-')
    ? { status: 'CANCELLED', rejection: '目标价位流动性不足，FOK/IOC 未成交' } : undefined);
  const bpQ1 = await fBalQuota.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, subject);
  await fBalQuota.send('balance', { previewId: bpQ1.previewId }, 'bal-q-1');
  fBalQuota.flags.zero = undefined;
  assert.equal(fBalQuota.orders.at(-1)!.filled, '0');
  assert.equal(activeReserved, 0, 'balance hedge FOK 零成后应立即释放 L205 配额');
  const bpQ2 = await fBalQuota.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, subject);
  await fBalQuota.send('balance', { previewId: bpQ2.previewId }, 'bal-q-2');
  assert.equal((await fBalQuota.read()).job!.status, 'completed');
  assert.equal(activeReserved, 0);

  // 2. postHedge 复读持仓瞬时失败：不能归类为 transientQuoteError 造成 pendingHedge=null & inBatch=true 撕裂，应明确转 review
  const fPost = await fixture(t);
  fPost.flags.onPlace = async () => { if (fPost.orders.length === 1) fPost.flags.shortBid = '9.0'; };
  await fPost.start({ qty: '15', slice: '15', spreadBps: '-10', slippageBps: '10' });
  await fPost.tick();
  fPost.flags.shortBid = '10.01';
  let postFailOnce = true;
  fPost.flags.onPlace = async () => {
    if (postFailOnce && fPost.orders.length === 2) {
      postFailOnce = false;
      fPost.flags.readFailed = true;
    }
  };
  await fPost.tick(2000);
  fPost.flags.readFailed = false;
  const postReview = await fPost.read();
  assert.equal(postReview.job!.status, 'review');
  assert.match(postReview.job!.message, /持仓复核暂失败/);
  await fPost.control('reconcile');
  assert.equal((await fPost.read()).job!.status, 'completed');

  // 3. 等待补对冲期间连续 10 次盘口不可用（过期）-> 封顶转 review
  const fStale = await fixture(t);
  fStale.flags.onPlace = async () => { if (fStale.orders.length === 1) fStale.flags.shortBid = '9.0'; };
  await fStale.start({ qty: '15', slice: '15', spreadBps: '-10', slippageBps: '10' });
  await fStale.tick();
  fStale.flags.stale = true;
  for (let i = 0; i < 9; i++) {
    await fStale.tick(2000);
    assert.equal((await fStale.read()).job!.status, 'running');
  }
  await fStale.tick(2000);
  const staleReview = await fStale.read();
  assert.equal(staleReview.job!.status, 'review');
  assert.match(staleReview.job!.message, /连续多次盘口不可用/);
});

test('CrossEx 双 FOK 冲突解困：异号实仓偏差拦截 resolve-conflict、合法终态结清解锁待补残腿，外部全平满 120 秒可 handoff-conflict', async t => {
  // 1. Dual-ID conflict where real position reflects phantom fill on another ID -> resolve-conflict rejects, handoff-conflict escapes after flattening + 120s
  const f = await fixture(t);
  f.flags.gateFill = '0';
  f.flags.onPlace = async () => {
    f.orders[0].id = '11';
    f.orders[0].terminal = false;
    f.orders[0].status = 'OPEN';
    await f.read();
    f.flags.hideHistory = true;
    f.orders[0].id = '22';
  };
  await f.start();
  await f.tick();
  const held = await f.read();
  assert.equal(held.pendingConflict, true);
  assert.ok(held.job?.pending);
  assert.ok(held.conflictHandoffAfter);
  const text = held.job!.pending!.text;
  const lastLen = held.job!.lastOrders.length;

  // Suppose phantom order 22 actually filled 15 shares on Gate while lookup(11) says 0 fill -> projected 0 != actual 15 -> rejected!
  f.a.positions = { GATE: '15', BINANCE: '0', OKX: '0' };
  f.flags.lookup = o => ({ ...o, id: '11', filled: '0', average: null, status: 'CANCELLED', terminal: true, at: f.flags.now });
  await assert.rejects(f.send('control', {
    jobId: held.job!.id, action: 'resolve-conflict',
    slot: 'pending', pendingText: text, uid: '42', revision: held.revision,
    expectedGate: '15', expectedBinance: '0', expectedOkx: '0',
  }), /预期持仓不符/);

  // External flattening + 120s cooldown -> handoff-conflict permanently stops without writing fake order
  f.a.positions = flat();
  f.flags.now = held.conflictHandoffAfter! + 1000;
  await f.send('control', { jobId: held.job!.id, action: 'handoff-conflict', uid: '42', revision: held.revision, pendingText: text });
  const stopped = await f.read();
  assert.equal(stopped.job!.status, 'stopped');
  assert.equal(stopped.job!.pending, null);
  assert.equal(stopped.pendingConflict, false);
  assert.deepEqual(stopped.owned, flat());
  assert.equal(stopped.job!.lastOrders.length, lastLen);

  // 2. 实仓和原号均确认成交 15，仍须核对首报与终态均价。
  async function gateConflict(firstAverage: string) {
    const f2 = await fixture(t);
    f2.flags.gateFill = '15';
    f2.flags.onPlace = async () => {
      f2.orders[0].id = '31';
      f2.orders[0].average = firstAverage;
      f2.orders[0].terminal = false;
      f2.orders[0].status = 'OPEN';
      await f2.read();
      f2.flags.hideHistory = true;
      f2.orders[0].id = '32';
    };
    await f2.start();
    await f2.tick();
    const held2 = await f2.read();
    assert.equal(held2.pendingConflict, true);
    const text2 = held2.job!.pending!.text;
    f2.a.positions = { GATE: '15', BINANCE: '0', OKX: '0' };
    f2.flags.lookup = o => ({ ...o, id: '31', filled: '15', average: '10', status: 'FILLED', terminal: true, at: f2.flags.now });
    return { f2, held2, text2 };
  }
  const resolve = ({ f2, held2, text2 }: Awaited<ReturnType<typeof gateConflict>>) => f2.send('control', {
    jobId: held2.job!.id, action: 'resolve-conflict',
    slot: 'pending', pendingText: text2, uid: '42', revision: held2.revision,
    positionVersion: held2.account!.positionVersion,
    expectedGate: '15', expectedBinance: '0', expectedOkx: '0',
  });
  const disputed = await gateConflict('10.005');
  await assert.rejects(resolve(disputed), (e: unknown) =>
    e instanceof ContractError && e.status === 409 && /同一累计成交量的均价冲突/.test(e.message));
  const unresolved = await disputed.f2.read();
  assert.equal(unresolved.pendingConflict, true);
  assert.equal(unresolved.job!.pending?.text, disputed.text2);
  assert.equal(unresolved.job!.pendingHedge, undefined);
  assert.deepEqual(unresolved.owned, flat());
  assert.equal(disputed.f2.orders.length, 1);

  const matched = await gateConflict('10');
  await resolve(matched);
  const settled2 = await matched.f2.read();
  assert.equal(settled2.job!.pending, null);
  assert.equal(settled2.pendingConflict, false);
  assert.equal(settled2.job!.status, 'review');
  assert.deepEqual(settled2.owned, { GATE: '15', BINANCE: '0', OKX: '0' });
  assert.equal(settled2.job!.pendingHedge?.gateFilled, '15');
  assert.equal(settled2.job!.pendingHedge?.gateAvgPrice, '10');
});

test('CrossEx 开仓补查从执行账本读取超过展示上限的当前任务，重启、并发和换任务不串单', async t => {
  const f = await fixture(t);
  await f.start({ qty: '165' });
  const running = await f.read();
  const get = (refresh = false) => f.service.openingHistory(running.job!.id, running.bindingVersion, 1, refresh);
  await assert.rejects(get(), /任务或账户已变化/);
  for (let i = 0; i < 11; i++) await f.tick(15000);
  f.restart();
  const state = await f.read();
  assert.equal(state.job?.status, 'completed');
  assert.ok(state.job.lastOrders.length < 22);
  let calls = 0;
  f.flags.reads.historyPage = (async (kind, venue, page, symbol) => {
    calls++;
    assert.equal(kind, 'trades');
    assert.equal(page, 1);
    assert.equal(symbol, venue + '_FUTURE_KORU_USDT');
    const rows = f.orders.filter(o => o.venue === venue).map(o => ({
      venue, id: o.id, orderId: o.id, qty: o.filled, price: venue === 'GATE' ? '10' : '10.01',
      side: o.side, at: o.at, fee: venue === 'GATE' ? '-0.01' : '0.03', feeCoin: 'USDT',
    }));
    return { rows, rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  const [a, b] = await Promise.all([get(), get()]);
  assert.deepEqual(a, b);
  assert.equal(a.issue, null);
  assert.equal(a.coveredOrders, 22);
  assert.equal(a.summary?.totalCostUsdt, '-1.43');
  assert.equal((await get()).tradeCount, 22);
  assert.equal(calls, 2);
  assert.equal((await f.read()).revision, state.revision);
  await get(true);
  assert.equal(calls, 4);
  await assert.rejects(f.service.openingHistory(state.job.id, 'stale', 1, false), /任务或账户/);
  await f.start({ qty: '15' });
  await assert.rejects(get(), /任务或账户/);
  await f.tick();
  const newer = await f.read();
  const next = () => f.service.openingHistory(newer.job!.id, newer.bindingVersion, 1, false);
  assert.equal((await next()).tradeCount, 2);
  saveCredentials(f.dir, { key: 'other', secret: 'other' });
  await assert.rejects(next());
  assert.equal(calls, 6);
});

test('CrossEx 开仓补查缓存独立于全部成交的普通过期', async t => {
  const f = await fixture(t);
  await f.start({ qty: '15' });
  await f.tick();
  const state = await f.read();
  let calls = 0;
  const get = () => f.service.openingHistory(state.job!.id, state.bindingVersion, 1, false);
  f.flags.reads.historyPage = async () => {
    calls++;
    return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  };
  await f.service.history();
  f.flags.now += 10 * 60_000 + 1;
  await get();
  await f.service.history();
  const before = calls;
  await get();
  assert.equal(calls, before);
});

test('CrossEx 开仓补查鉴权失败清除结果，在途凭据失效停止继续翻页', async t => {
  const f = await fixture(t);
  await f.start({ qty: '15' });
  await f.tick();
  const state = await f.read();
  const get = () => f.service.openingHistory(state.job!.id, state.bindingVersion, 1, false);
  f.flags.reads.historyPage = async () => { throw new ReadFailure('fixture-private-error', true); };
  await assert.rejects(get(), /鉴权失败/);
  f.flags.reads.historyPage = async () => { throw new Error('fixture-private-error'); };
  await assert.rejects(get(), error => error instanceof ContractError && !error.message.includes('fixture-private-error'));
  let calls = 0;
  f.flags.reads.historyPage = (async (_, venue) => {
    if (++calls === 2) saveCredentials(f.dir, null);
    const rows = Array.from({ length: 100 }, (__, i) => tradeRow(venue, 'other' + i, f.flags.now));
    return { rows, rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  await assert.rejects(get(), /凭据/);
  assert.equal(calls, 2);
  assert.equal(f.orders.length, 2);
});

function emptyHeaders(patch: Partial<{ total: number | null; offset: number | null; limit: number | null; headerInvalid: boolean; hasContentRange: boolean }> = {}) {
  return { total: null, offset: null, limit: null, headerInvalid: false, hasContentRange: false, ...patch };
}

function tradeRow(venue: Venue, id: string, at: number, side: 'BUY' | 'SELL' = 'BUY', extra: Partial<Trade> = {}): Trade {
  return { id, venue, side, qty: '1', price: '10', at, fee: '0.01', feeCoin: 'USDT', ...extra };
}

function orderRow(venue: Venue, id: string, at: number, side: 'BUY' | 'SELL' = 'BUY', extra: Partial<Order> = {}): Order {
  return {
    id, venue, side, qty: '1', price: '10', reduceOnly: false, text: `cx-${venue}-${id}`,
    status: 'FILLED', terminal: true, filled: '1', average: '10', at, fee: '0.01', feeCoin: 'USDT', ...extra,
  };
}

test('CrossEx GET /api/crossex/history 参数校验、未配置、连接版本冲突与会话鉴权', async t => {
  const f = await fixture(t);
  const route = crossExModule(f.service).http!.routes.find(r => r.method === 'GET' && r.path === '/api/crossex/history')!;
  const call = (qs = '', access: 'session' | 'read-token' = 'session') => Promise.resolve().then(() => route.handle(
    access === 'session'
      ? {
          access: 'session', sessionId: subject, method: 'GET', url: new URL('http://localhost/api/crossex/history' + qs),
          signal: new AbortController().signal, guardReply() {}, params: [], readJson: async () => ({}),
        }
      : {
          access: 'read-token', method: 'GET', url: new URL('http://localhost/api/crossex/history' + qs),
          signal: new AbortController().signal, guardReply() {}, params: [], readJson: async () => ({}),
        },
  ));
  await assert.rejects(call('', 'read-token'), (err: unknown) => err instanceof ContractError && err.status === 403);
  for (const bad of ['?view=bad', '?venue=BITGET', '?page=0', '?page=10001', '?page=abc', '?pageSize=30', '?refresh=2', '?loadMore=2', '?refresh=1&loadMore=1', '?bindingVersion=%20']) {
    await assert.rejects(call(bad), (err: unknown) => err instanceof ContractError && err.status === 400, bad);
  }
  await assert.rejects(call('?bindingVersion=stale-v'), (err: unknown) => err instanceof ContractError && err.status === 409);

  // Unconfigured service returns 409
  const dir2 = mkdtempSync(join(tmpdir(), 'tp-crossex-empty-'));
  const unconfigured = openCrossEx({ dir: dir2, assertWriter() {}, holdLocks: async () => ({ release() {} }) });
  t.after(() => { unconfigured.close(); rmSync(dir2, { recursive: true, force: true }); });
  await assert.rejects(unconfigured.history({}, subject), (err: unknown) => err instanceof ContractError && err.status === 409);
});

test('CrossEx history 同号逐笔先到，缺失的两所委托依次补齐时未配对行与原始逐笔保持独立', async t => {
  const f = await fixture(t);
  const at = f.flags.now;
  const loaded = new Set<Venue>();
  f.flags.reads.historyPage = (async (kind, venue, _page, symbol) => {
    const rows: (Trade | Order)[] = [];
    if (venue === 'GATE' || venue === 'BINANCE') {
      if (kind === 'orders' && !loaded.has(venue)) throw new Error('offline');
      const gate = venue === 'GATE', side = gate ? 'BUY' : 'SELL';
      const data = { symbol, qty: gate ? '2' : '4', price: gate ? '10' : '11', fee: gate ? '0.1' : '0.2', feeCoin: gate ? 'USDT' : 'GT' };
      rows.push(kind === 'trades' ? tradeRow(venue, '9001', at, side, { ...data, orderId: '42' })
        : orderRow(venue, '42', at, side, { ...data, filled: data.qty, average: data.price }));
    }
    return { rows, rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  for (const venue of [null, 'GATE', 'BINANCE'] as const) {
    if (venue) loaded.add(venue);
    const page = await f.service.history({ view: 'unmatched', loadMore: !!venue }, subject);
    assert.equal(page.complete, loaded.size === 2);
    assert.equal(page.counts.unmatched, 2);
    const rows = page.unmatched.toSorted((a, b) => a.venue.localeCompare(b.venue));
    assert.deepEqual(rows.map(r => [r.orderId, r.venue, r.symbol, r.side, r.qty, r.vwap, r.fee.byCoin]), [
      ['42', 'BINANCE', 'BINANCE_FUTURE_KORU_USDT', 'SELL', '4', '11', { GT: '0.2' }],
      ['42', 'GATE', 'GATE_FUTURE_KORU_USDT', 'BUY', '2', '10', { USDT: '0.1' }],
    ]);
    const raw = await f.service.history({ view: 'trades' }, subject);
    assert.deepEqual(raw.trades.map(r => [r.venue, r.id, r.orderId]).sort(), [['BINANCE', '9001', '42'], ['GATE', '9001', '42']]);
  }
});

test('CrossEx history 多页编排：批次上限续拉、跨页重叠去重、异常停止顺序、单流容错、刷新保旧与缓存隔离', async t => {
  const f = await fixture(t);
  const baseAt = f.flags.now;
  let calls = 0;
  let mode: 'batch' | 'overlap' | 'no-progress' | 'filter-mismatch' | 'bad-header' | 'partial-err' | 'all-err' | 'auth-err' | 'time-budget' | 'memory-cap' = 'batch';
  let timeStep = 0;
  const seenCalls: string[] = [];

  f.flags.reads.historyPage = (async (kind: 'orders' | 'trades', venue: Venue, page: number) => {
    calls++;
    seenCalls.push(`${venue}:${kind}:${page}`);
    if (mode === 'auth-err') throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true);
    if (mode === 'all-err') throw new Error('CrossEx 查询失败，请检查账户与权限');
    if (mode === 'time-budget') {
      timeStep++;
      if (timeStep === 2) f.flags.now += 15_000;
      const rows = Array.from({ length: 100 }, (_, i) =>
        kind === 'trades' ? tradeRow(venue, `${page}-${i}`, baseAt - (page * 100 + i)) : orderRow(venue, `${page}-${i}`, baseAt - (page * 100 + i)));
      return { rows, rawCount: 100, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    if (mode === 'memory-cap') {
      if (kind === 'trades' && venue === 'GATE') {
        const rows = Array.from({ length: 100 }, (_, i) => tradeRow(venue, `g-${page}-${i}`, baseAt - (page * 100 + i)));
        return { rows, rawCount: 100, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
      }
      return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    if (mode === 'overlap') {
      if (kind === 'trades' && venue === 'GATE') {
        if (page === 1) {
          return { rows: Array.from({ length: 100 }, (_, i) => tradeRow('GATE', `ov-${i}`, baseAt - i)), rawCount: 100, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
        }
        // 50 overlapping + 20 new (<100 => complete with overlapDetected=true)
        return { rows: Array.from({ length: 70 }, (_, i) => tradeRow('GATE', `ov-${50 + i}`, baseAt - (50 + i))), rawCount: 70, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
      }
      return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    if (mode === 'no-progress') {
      if (kind === 'trades' && venue === 'GATE') {
        const rows = Array.from({ length: 100 }, (_, i) => tradeRow('GATE', `np-${i}`, baseAt - i));
        return { rows, rawCount: 100, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
      }
      return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    if (mode === 'filter-mismatch') {
      if (kind === 'orders' && venue === 'GATE') {
        return { rows: [orderRow('GATE', 'fm-1', baseAt)], rawCount: 2, foreignVenueCount: 1, nonKoruCount: 0, headers: emptyHeaders() };
      }
      return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    if (mode === 'bad-header') {
      if (kind === 'trades' && venue === 'BINANCE') {
        return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders({ total: 10 }) };
      }
      if (kind === 'trades' && venue === 'OKX') {
        return { rows: [tradeRow('OKX', 'bh-1', baseAt)], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders({ hasContentRange: true }) };
      }
      if (kind === 'trades' && venue === 'GATE') {
        return { rows: [tradeRow('GATE', 'bh-g1', baseAt)], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders({ offset: 100 }) };
      }
      if (kind === 'orders' && venue === 'GATE') {
        return { rows: Array.from({ length: 50 }, (_, i) => orderRow('GATE', `bh-o-${i}`, baseAt - i)), rawCount: 50, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders({ limit: 50 }) };
      }
      if (kind === 'orders' && venue === 'BINANCE') {
        return { rows: [orderRow('BINANCE', 'bh-b1', baseAt)], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders({ total: 0 }) };
      }
      if (kind === 'orders' && venue === 'OKX') {
        return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders({ headerInvalid: true }) };
      }
      return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    if (mode === 'partial-err') {
      if (kind === 'trades' && venue === 'OKX') throw new Error('CrossEx 读取超时或连接异常');
      if (kind === 'trades' && venue === 'GATE') {
        return { rows: [tradeRow('GATE', 'pe-1', baseAt)], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
      }
      return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    // Default 'batch': GATE trades has 620 rows (pages 1..7), BINANCE trades has 1 matched pair leg
    if (kind === 'trades' && venue === 'GATE') {
      if (page <= 6) {
        return { rows: Array.from({ length: 100 }, (_, i) => tradeRow('GATE', `bt-${page}-${i}`, baseAt - (page * 100 + i))), rawCount: 100, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders({ total: 620, offset: (page - 1) * 100, limit: 100 }) };
      }
      return { rows: Array.from({ length: 20 }, (_, i) => tradeRow('GATE', `bt-7-${i}`, baseAt - (700 + i))), rawCount: 20, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders({ total: 620, offset: 600, limit: 100 }) };
    }
    if (kind === 'orders' && venue === 'GATE' && page === 1) {
      return { rows: [orderRow('GATE', 'ord-g1', baseAt - 10, 'BUY', { text: 'koru-11111111-1111-1111-1111-111111111111' })], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    if (kind === 'orders' && venue === 'BINANCE' && page === 1) {
      return { rows: [orderRow('BINANCE', 'ord-b1', baseAt - 5, 'SELL', { text: 'koru-22222222-2222-2222-2222-222222222222' })], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];

  // Single-flight coalescing on cold start + fresh account cache sets openOrdersIncluded=true
  await f.read(); // populates latestAccountCache
  const [r1, r2] = await Promise.all([
    f.service.history({ page: 1, pageSize: 50 }, subject),
    f.service.history({ page: 999, pageSize: 50 }, subject),
  ]);
  assert.equal(r1.openOrdersIncluded, true);
  assert.equal(r1.totalItems, 500);
  assert.equal(r1.page, 1);
  assert.equal(r2.page, 10); // clamped
  assert.equal(r1.canLoadMore, true);
  assert.equal(r1.complete, false);
  const gateStream = r1.streams.find(s => s.venue === 'GATE' && s.kind === 'trades')!;
  assert.equal(gateStream.loadedPages, 5);
  assert.equal(gateStream.truncatedReason, 'page-limit');
  assert.equal(gateStream.hasMore, true);
  assert.equal(seenCalls.filter(c => c === 'GATE:trades:1').length, 1); // coalesced!

  // loadMore continues pages 6..7 and completes!
  const more = await f.service.history({ loadMore: true, pageSize: 100 }, subject);
  assert.equal(more.totalItems, 620);
  assert.equal(more.complete, true);
  assert.equal(more.canLoadMore, false);
  // Venue filter for pairs keeps GATE showing all pairs and filters short venue
  const gatePairs = await f.service.history({ view: 'pairs', venue: 'GATE' }, subject);
  const bnPairs = await f.service.history({ view: 'pairs', venue: 'BINANCE' }, subject);
  const okxPairs = await f.service.history({ view: 'pairs', venue: 'OKX' }, subject);
  assert.equal(gatePairs.counts.pairs, 1);
  assert.equal(bnPairs.counts.pairs, 1);
  assert.equal(okxPairs.counts.pairs, 0);

  // Stale cache after 61s still serves without auto-refetching
  const callsBeforeFlip = calls;
  f.flags.now += 61_000;
  const staleFlip = await f.service.history({ page: 2, pageSize: 50 }, subject);
  assert.equal(staleFlip.stale, true);
  assert.equal(staleFlip.openOrdersIncluded, true);
  assert.equal(calls, callsBeforeFlip);

  // refresh=1 all-stream non-auth failure preserves previous cache & loadedAt
  const prevLoadedAt = staleFlip.loadedAt;
  mode = 'all-err';
  await assert.rejects(f.service.history({ refresh: true }, subject), (e: unknown) => e instanceof ContractError && e.status === 502 && e.code === 'history_refresh_failed');
  const retained = await f.service.history({ page: 1 }, subject);
  assert.equal(retained.loadedAt, prevLoadedAt);
  assert.equal(retained.totalItems, 620);

  // Idle eviction (>10m) + loadMore=1 from page=5 sets resetFromStart=true AND resets page to 1
  f.flags.now += 10 * 60_000 + 1000;
  mode = 'overlap';
  const reset = await f.service.history({ loadMore: true, page: 5 }, subject);
  assert.equal(reset.resetFromStart, true);
  assert.equal(reset.page, 1);
  assert.equal(reset.overlapDetected, true);
  assert.equal(reset.totalItems, 120);
  assert.equal(reset.complete, true);

  // no-progress
  mode = 'no-progress';
  const np = await f.service.history({ refresh: true }, subject);
  assert.equal(np.streams.find(s => s.venue === 'GATE' && s.kind === 'trades')!.truncatedReason, 'no-progress');

  // filter-mismatch
  mode = 'filter-mismatch';
  const fm = await f.service.history({ refresh: true }, subject);
  assert.equal(fm.streams.find(s => s.venue === 'GATE' && s.kind === 'orders')!.truncatedReason, 'filter-mismatch');

  // pagination-mismatch (empty total>offset, Content-Range, badOffset, badLimit, totalTooSmall, headerInvalid)
  mode = 'bad-header';
  const bh = await f.service.history({ refresh: true }, subject);
  for (const [venue, kind] of [['BINANCE', 'trades'], ['OKX', 'trades'], ['GATE', 'trades'], ['GATE', 'orders'], ['BINANCE', 'orders'], ['OKX', 'orders']] as const) {
    assert.equal(bh.streams.find(s => s.venue === venue && s.kind === kind)!.truncatedReason, 'pagination-mismatch', `${venue}:${kind}`);
  }

  // partial error preserves healthy streams; after >60s, loadMore all-fail rejects 502 & keeps loadedAt, partial retry preserves original loadedAt (L049)
  mode = 'partial-err';
  const pe = await f.service.history({ refresh: true }, subject);
  const peLoadedAt = pe.loadedAt;
  assert.equal(pe.totalItems, 1);
  assert.equal(pe.canLoadMore, true);
  assert.equal(pe.streams.find(s => s.venue === 'OKX' && s.kind === 'trades')!.truncatedReason, 'error');
  f.flags.now += 61_000;
  mode = 'all-err';
  await assert.rejects(
    f.service.history({ loadMore: true }, subject),
    (e: unknown) => e instanceof ContractError && e.status === 502 && e.code === 'history_load_more_failed',
  );
  const afterLoadMoreFail = await f.service.history({ page: 1 }, subject);
  assert.equal(afterLoadMoreFail.loadedAt, peLoadedAt);
  assert.equal(afterLoadMoreFail.stale, true);
  mode = 'overlap';
  const retried = await f.service.history({ loadMore: true }, subject);
  assert.equal(retried.streams.find(s => s.venue === 'OKX' && s.kind === 'trades')!.complete, true);
  assert.equal(retried.loadedAt, peLoadedAt);
  assert.equal(retried.stale, true);

  // time-budget: trades run before orders so trades still make progress even when budget expires
  mode = 'time-budget';
  timeStep = 0;
  const tb = await f.service.history({ refresh: true }, subject);
  assert.ok(tb.streams.some(s => s.truncatedReason === 'time-budget' && s.hasMore));
  assert.ok(tb.streams.filter(s => s.kind === 'trades').some(s => s.loadedPages >= 1));

  // auth failure aborts, clears cache (next non-refresh read hits historyPage again), returns 502 (not 401!)
  mode = 'auth-err';
  await assert.rejects(f.service.history({ refresh: true }, subject), (e: unknown) => e instanceof ContractError && e.status === 502 && e.code === 'crossex_auth_failed');
  mode = 'overlap';
  const callsAfterAuthErr = calls;
  await f.service.history({ page: 1 }, subject);
  assert.ok(calls > callsAfterAuthErr);

  // Same-UID key rotation invalidates cache
  const rotatedVer = (await f.read()).bindingVersion;
  await f.send('setup', { bindingVersion: rotatedVer, credentials: { key: 'new-key', secret: 'new-secret' } });
  const callsAfterRotate = calls;
  await f.service.history({ page: 1 }, subject);
  assert.ok(calls > callsAfterRotate);

  // Stale in-flight authError from previous binding must NOT wipe the new binding's cache
  let releaseOldAuth!: () => void;
  let oldCallStarted!: () => void;
  const oldAuthGate = new Promise<void>(r => { releaseOldAuth = r; });
  const oldStarted = new Promise<void>(r => { oldCallStarted = r; });
  f.flags.reads.historyPage = (async (kind: 'orders' | 'trades', venue: Venue, page: number) => {
    if (kind === 'trades' && venue === 'GATE') {
      oldCallStarted();
      await oldAuthGate;
      throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true);
    }
    return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  const staleAuthReq = f.service.history({ refresh: true }, subject);
  await oldStarted;
  const verBeforeSecondRotate = (await f.read()).bindingVersion;
  await f.send('setup', { bindingVersion: verBeforeSecondRotate, credentials: { key: 'new-key-2', secret: 'new-secret-2' } });
  let newCalls = 0;
  f.flags.reads.historyPage = (async () => {
    newCalls++;
    return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  await f.service.history({ page: 1 }, subject);
  const newCallsAfterLoad = newCalls;
  releaseOldAuth();
  await assert.rejects(staleAuthReq, /已变化|重试/);
  await f.service.history({ page: 1 }, subject);
  assert.equal(newCalls, newCallsAfterLoad); // new binding cache survived!

  // Mode separation: concurrent refresh=1 failure does NOT fail loadMore=1 with history_refresh_failed
  let releaseRefreshErr!: () => void;
  let refreshStarted!: () => void;
  const refreshGate = new Promise<void>(r => { releaseRefreshErr = r; });
  const refreshBegin = new Promise<void>(r => { refreshStarted = r; });
  let phase: 'seed' | 'fail' = 'seed';
  let failBudget = 6;
  f.flags.reads.historyPage = (async (kind: 'orders' | 'trades', venue: Venue) => {
    if (phase === 'seed') {
      if (kind === 'trades' && venue === 'OKX') throw new Error('CrossEx 读取超时或连接异常');
      if (kind === 'trades' && venue === 'GATE') return { rows: [tradeRow('GATE', 'ms-1', baseAt)], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
      return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    if (phase === 'fail' && failBudget > 0) {
      failBudget--;
      refreshStarted();
      await refreshGate;
      throw new Error('CrossEx 读取超时或连接异常');
    }
    return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  await f.service.history({ refresh: true }, subject);
  phase = 'fail';
  const inflightRefresh = f.service.history({ refresh: true }, subject);
  await refreshBegin;
  const queuedLoadMore = f.service.history({ loadMore: true }, subject);
  releaseRefreshErr();
  await assert.rejects(inflightRefresh, (e: unknown) => e instanceof ContractError && e.code === 'history_refresh_failed');
  // queuedLoadMore waited for refresh to settle, then succeeded with remaining calls
  const loadMoreRes = await queuedLoadMore;
  assert.equal(loadMoreRes.complete, true);

  // memory-cap stops without exceeding 10,000 rows per kind (3 venues = 15,000 -> cap at 10,000)
  f.flags.reads.historyPage = (async (kind: 'orders' | 'trades', venue: Venue, page: number) => {
    if (kind !== 'trades') return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    const rows = Array.from({ length: 100 }, (_, i) => tradeRow(venue, `mc-${page}-${i}`, baseAt - (page * 100 + i)));
    return { rows, rawCount: 100, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  let capRes = await f.service.history({ refresh: true }, subject);
  for (let i = 0; i < 12 && capRes.canLoadMore; i++) {
    capRes = await f.service.history({ loadMore: true }, subject);
  }
  assert.ok(capRes.totalItems <= 10_000);
  assert.ok(capRes.streams.some(s => s.kind === 'trades' && s.truncatedReason === 'memory-cap'));

  // Zero-request loadMore settling to memory-cap when two streams reach 10,000 and third previously errored must NOT throw 502
  let okxCapCalls = 0;
  f.flags.reads.historyPage = (async (kind: 'orders' | 'trades', venue: Venue, page: number) => {
    if (kind !== 'trades') return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    if (venue === 'OKX') {
      okxCapCalls++;
      throw new Error('CrossEx 读取超时或连接异常');
    }
    const rows = Array.from({ length: 100 }, (_, i) => tradeRow(venue, `mc2-${page}-${i}`, baseAt - (page * 100 + i)));
    return { rows, rawCount: 100, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  let capErrRes = await f.service.history({ refresh: true }, subject);
  for (let i = 0; i < 12 && capErrRes.totalItems < 10_000; i++) {
    capErrRes = await f.service.history({ loadMore: true }, subject);
  }
  assert.equal(capErrRes.totalItems, 10_000);
  assert.equal(capErrRes.streams.find(s => s.venue === 'OKX' && s.kind === 'trades')!.truncatedReason, 'error');
  assert.equal(capErrRes.canLoadMore, true);
  okxCapCalls = 0;
  const settledCapRes = await f.service.history({ loadMore: true }, subject);
  assert.equal(okxCapCalls, 0);
  assert.equal(settledCapRes.canLoadMore, false);
  const okxSettled = settledCapRes.streams.find(s => s.venue === 'OKX' && s.kind === 'trades')!;
  assert.equal(okxSettled.hasMore, false);
  assert.equal(okxSettled.truncatedReason, 'memory-cap');

  // Non-blocking isolation: browsing history while a pending order is unresolved must NOT mutate pending evidence
  f.flags.unknown = true;
  f.flags.missing = true;
  f.flags.hideHistory = true;
  await f.start();
  await f.tick();
  const stateBefore = await f.read();
  assert.ok(stateBefore.job?.pending);
  let histHits = 0;
  f.flags.reads.historyPage = (async (kind: 'orders' | 'trades', venue: Venue) => {
    histHits++;
    if (kind === 'trades' && venue === 'GATE') {
      return { rows: [tradeRow('GATE', 'iso-t1', baseAt, 'BUY', { orderId: 'phantom-999' })], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
    }
    return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  const isoRes = await f.service.history({ refresh: true }, subject);
  assert.ok(histHits > 0);
  assert.equal(isoRes.totalItems, 1);
  const stateAfter = await f.read();
  assert.equal(stateAfter.pendingId, stateBefore.pendingId);
  assert.equal(stateAfter.pendingFill, stateBefore.pendingFill);
  assert.equal(stateAfter.pendingPositive, stateBefore.pendingPositive);
  assert.equal(stateAfter.pendingConflict, stateBefore.pendingConflict);

  // beginStop() cancels/rejects in-flight history browsing
  let releaseStopGate!: () => void;
  let stopGateStarted!: () => void;
  const stopGate = new Promise<void>(r => { releaseStopGate = r; });
  const stopStarted = new Promise<void>(r => { stopGateStarted = r; });
  f.flags.reads.historyPage = (async () => {
    stopGateStarted();
    await stopGate;
    return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: emptyHeaders() };
  }) as CrossExClient['historyPage'];
  const reqDuringStop = f.service.history({ refresh: true }, subject);
  await stopStarted;
  f.service.beginStop();
  releaseStopGate();
  await assert.rejects(reqDuringStop, /已变化|停止/);
});

async function realClientFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-real-'));
  const state = {
    expired: false,
    locked: false,
    postCalls: 0,
    markAge: 0, onReserve: () => {},
    positions: { GATE: '0', BINANCE: '0', OKX: '0' } as Record<Venue, string>,
    gateIdentity: undefined as { position_id: string; create_time: string; update_time: string } | undefined,
    openOrders: [] as unknown[],
    historyOrders: [] as unknown[],
    historyTrades: [] as unknown[],
    onPost: undefined as ((body: Record<string, unknown>) => Promise<Response | undefined>) | undefined,
    onDetail: undefined as ((key: string) => Promise<Response | undefined> | Response | undefined) | undefined,
    onHistoryTrades: undefined as (() => Promise<unknown[]> | unknown[]) | undefined,
    onOpenOrders: undefined as (() => Promise<unknown[]> | unknown[]) | undefined,
  };
  const quote = (venue: Venue): Quote => {
    const nowMs = Date.now();
    const bid = venue === 'GATE' ? '9.99' : '10.01', ask = venue === 'GATE' ? '10' : '10.02';
    return {
      venue, at: nowMs, bid, ask, bids: [[bid, '10000']], asks: [[ask, '10000']],
      mark: '10', markAt: nowMs - state.markAge, capacity: null, capacityAt: nowMs, capacityError: null,
      funding: '0', nextFunding: nowMs + 90000, ruleAt: nowMs, error: null,
      rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    };
  };
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.split('/crossex/')[1] ?? '';
    if (method === 'GET' && path === 'accounts') {
      return Response.json({
        user_id: '42', account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
        margin_balance: '100000', available_margin: '100000', initial_margin: '0', maintenance_margin: '0',
        initial_margin_rate: '0', maintenance_margin_rate: '0',
      });
    }
    if (method === 'GET' && path === 'positions') {
      const rows = (['GATE', 'BINANCE', 'OKX'] as const)
        .filter(v => state.positions[v] !== '0')
        .map(v => ({
          user_id: '42', symbol: v + '_FUTURE_KORU_USDT', position_side: 'NONE',
          position_qty: state.positions[v], margin_mode: 'CROSS',
          ...(v === 'GATE' && state.gateIdentity),
          leverage: v === 'GATE' ? '25' : v === 'BINANCE' ? '20' : '12',
        }));
      return Response.json(rows);
    }
    if (method === 'GET' && path === 'positions/leverage') {
      return Response.json({ GATE_FUTURE_KORU_USDT: '25', BINANCE_FUTURE_KORU_USDT: '20', OKX_FUTURE_KORU_USDT: '12' });
    }
    if (method === 'GET' && path === 'open_orders') {
      return Response.json(state.onOpenOrders ? await state.onOpenOrders() : state.openOrders);
    }
    if (method === 'GET' && path === 'history_orders') {
      const textFilter = url.searchParams.get('text');
      const rows = textFilter
        ? state.historyOrders.filter(r => typeof r === 'object' && r !== null && (r as Record<string, unknown>).text === textFilter)
        : state.historyOrders;
      return Response.json(rows);
    }
    if (method === 'GET' && path === 'history_trades') {
      return Response.json(state.onHistoryTrades ? await state.onHistoryTrades() : state.historyTrades);
    }
    if (method === 'POST' && path === 'orders') {
      state.postCalls++;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const custom = await state.onPost?.(body);
      if (custom) return custom;
      return Response.json({ text: body.text, order_id: String(state.postCalls) });
    }
    if (method === 'GET' && path.startsWith('orders/')) {
      const key = path.slice('orders/'.length);
      const custom = await state.onDetail?.(key);
      if (custom) return custom;
      return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });
    }
    throw new Error('unexpected request: ' + method + ' ' + path);
  };
  const opts: ServiceOptions = {
    dir, now: () => Date.now(),
    async pause() {},
    assertWriter() { if (state.expired) throw new Error('lost lease'); },
    holdLocks: async accounts => {
      assert.deepEqual(accounts, [{ venue: 'gate-crossex', accountId: '42' }]);
      if (state.locked) throw new Error('locked');
      state.locked = true;
      return { release() { state.locked = false; } };
    },
    market: { async read(short) { return { gate: quote('GATE'), short: quote(short) }; } },
    clientFactory: (creds, _fetch, guard, expectedUid) => createClient(creds, fakeFetch, guard, expectedUid),
    checkL205(input) { if (input.reserve) state.onReserve(); },
  };
  let service = openCrossEx(opts);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const send = (op: Operation, params: object, requestId = String(randomUUID())) =>
    service.command(op, { ...params, confirm: true, requestId }, subject);
  const read = () => service.state('BINANCE');
  const start = async (partial: Partial<Plan> = {}) => {
    const { previewId } = await service.preview({ ...plan, qty: '15', slice: '15', ...partial }, subject);
    return send('start', { previewId });
  };
  const control = async (action: Control) => {
    const cur = await read(), job = cur.job!;
    const extra = action === 'resume' ? { uid: '42', revision: cur.revision, remaining: String(Number(job.plan.qty) - Number(job.done)) } : {};
    return send('control', { jobId: job.id, action, ...extra });
  };
  await send('setup', { credentials, bindingVersion: (await read()).bindingVersion });
  return {
    dir, state, read, start, send, control,
    tick: async () => { await service.tick(); },
    restart() { service.close(); assert.equal(state.locked, false); service = openCrossEx(opts); },
  };
}

test('KORU 分批开仓双 FOK 真实临发守卫遇报价过期时不发送且等待新盘', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await realClientFixture(t);
  await f.start({ qty: '30', intervalSec: 1 });
  f.state.markAge = 11950;
  f.state.onReserve = () => { t.mock.timers.tick(100); };
  await f.tick();
  const s = await f.read();
  assert.equal(f.state.postCalls, 0);
  assert.equal(s.job!.pending, null);
  assert.match(s.job!.message, /自动复查/);
  f.state.markAge = 0;
  f.state.onPost = async () => Response.json({ label: 'TRADE_ORDER_FOK_FAILED' }, { status: 400 });
  t.mock.timers.tick(1000);
  await f.tick();
  assert.equal(f.state.postCalls, 1);
  assert.equal((await f.read()).job!.openRetry?.attempts, 2);
});

test('KORU 分批开仓并行历史无 text 成交与同步拒单相遇时保留原号', async t => {
  const f = await realClientFixture(t);
  await f.start({ qty: '30', intervalSec: 1 });
  const postEntered = signal(), releasePost = signal();
  let text = '';
  f.state.onPost = async body => {
    text = String(body.text);
    postEntered.release();
    await releasePost.ready;
    return Response.json({ label: 'TRADE_ORDER_FOK_FAILED' }, { status: 400 });
  };
  const tick = f.tick();
  await postEntered.ready;
  f.state.historyTrades = [{
    user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id: '99',
    transaction_id: '501', qty: '3', price: '10', create_time: String(Date.now()), text: '',
  }];
  await f.read();
  f.state.historyTrades = [];
  releasePost.release();
  await tick;
  const job = (await f.read()).job!;
  assert.equal(job.pending?.text, text);
  assert.equal(job.status, 'review');
  assert.equal(job.done, '0');
  await f.tick();
  assert.equal(f.state.postCalls, 1);
});

test('CrossEx 双 FOK 真实接线：回号前已结束读取的无 text 成交阻断矛盾 0/1 终态清未决，仅新鲜足量终态可结清', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const badFill of ['0', '1'] as const) for (const textField of [undefined, ''] as const) {
    const f = await realClientFixture(t);
    await f.start();
    const postEntered = signal(), releasePost = signal();
    let gateText = '', gatePrice = '';
    let detailRow: Record<string, unknown> | null = null;

    f.state.onPost = async body => {
      gateText = String(body.text);
      gatePrice = String(body.price);
      postEntered.release();
      await releasePost.ready;
      return Response.json({ text: gateText, order_id: '11' });
    };
    f.state.onDetail = key => {
      if (detailRow && (key === '11' || key === gateText)) return Response.json(detailRow);
      return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });
    };

    const ticking = f.tick();
    await postEntered.ready;

    // Completed private read BEFORE POST returns order_id=11 sees textless positive fill (order_id=11, tx=101, qty=3)
    t.mock.timers.tick(1);
    const tradeAt = Date.now();
    f.state.historyTrades = [{
      user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id: '11',
      transaction_id: '101', qty: '3', price: '10', create_time: String(tradeAt),
      ...(textField !== undefined ? { text: textField } : {}),
    }];
    const beforeAck = await f.read();
    assert.equal(beforeAck.accountError, null);
    assert.equal(beforeAck.historyError, null);
    assert.equal(beforeAck.pendingId, null);
    assert.equal(beforeAck.pendingFill, '0');
    assert.equal(beforeAck.pendingPositive, false);
    assert.equal(beforeAck.pendingConflict, false);
    assert.equal(beforeAck.job?.pending?.text, gateText);

    // Clear history_trades so subsequent steps prove retention came from persisted candidate, not re-reading history
    f.state.historyTrades = [];
    const mkTerminal = (filled: string, at: number) => ({
      user_id: '42', order_id: '11', text: gateText, symbol: 'GATE_FUTURE_KORU_USDT',
      type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
      qty: '15', price: gatePrice, executed_qty: filled, executed_avg_price: filled === '0' ? '' : '10',
      state: 'CANCELLED', update_time: String(at),
    });
    t.mock.timers.tick(100);
    detailRow = mkTerminal(badFill, Date.now());
    releasePost.release();
    await ticking;

    // Contradictory 0 or 1 fill MUST NOT clear pending or write wrong owned qty
    const held = await f.read();
    assert.equal(held.job?.status, 'review');
    assert.equal(held.job?.pending?.text, gateText);
    assert.equal(held.pendingId, '11');
    assert.equal(held.pendingFill, '3');
    assert.equal(held.pendingPositive, true);
    assert.equal(held.pendingConflict, false);
    assert.equal(held.owned.GATE, '0');
    assert.equal(f.state.postCalls, 1);

    // Stale terminal with filled=3 but update_time < tradeAt is still rejected; original-id reconcile entry preserved
    detailRow = mkTerminal('3', tradeAt - 1);
    await assert.rejects(f.control('reconcile'), /委托身份/);
    const afterStale = await f.read();
    assert.equal(afterStale.job?.pending?.text, gateText);
    assert.equal(afterStale.owned.GATE, '0');
    assert.equal(f.state.postCalls, 1);

    // Fresh terminal with filled >= 3 settles the pending order accurately (remaining residual keeps review without resending)
    t.mock.timers.tick(100);
    detailRow = mkTerminal('3', Date.now());
    f.state.positions.GATE = '3';
    f.state.gateIdentity = { position_id: '301', create_time: String(tradeAt), update_time: String(detailRow.update_time) };
    await assert.rejects(f.control('reconcile'), /残腿/);
    const settled = await f.read();
    assert.equal(settled.job?.pending, null);
    assert.equal(settled.pendingFill, '0');
    assert.equal(settled.owned.GATE, '3');
    assert.equal(f.state.postCalls, 1);
  }
});

test('CrossEx 双 FOK 真实接线：回号先于读取结束、回号前重启去重、候选超限与落盘失败闭环拦截', async t => {
  // 1. POST binds order_id=11 BEFORE an already-started read finishes -> settle waits and merges textless trade
  {
    const f = await realClientFixture(t);
    await f.start();
    const postEntered = signal(), releasePost = signal();
    const tradesEntered = signal(), releaseTrades = signal();
    const detailEntered = signal();
    let gateText = '', gatePrice = '';
    const tradeAt = Date.now();

    f.state.onPost = async body => {
      gateText = String(body.text);
      gatePrice = String(body.price);
      postEntered.release();
      await releasePost.ready;
      return Response.json({ text: gateText, order_id: '11' });
    };
    f.state.onDetail = key => {
      if (key === '11') {
        detailEntered.release();
        return Response.json({
          user_id: '42', order_id: '11', text: gateText, symbol: 'GATE_FUTURE_KORU_USDT',
          type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
          qty: '15', price: gatePrice, executed_qty: '0', executed_avg_price: '',
          state: 'CANCELLED', update_time: String(tradeAt + 100),
        });
      }
      return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });
    };

    const ticking = f.tick();
    await postEntered.ready;

    let holdOnce = true;
    f.state.onHistoryTrades = async () => {
      if (holdOnce) {
        holdOnce = false;
        tradesEntered.release();
        await releaseTrades.ready;
        return [{
          user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id: '11',
          transaction_id: '101', qty: '3', price: '10', create_time: String(tradeAt),
        }];
      }
      return [];
    };
    const reading = f.read();
    await tradesEntered.ready;
    releasePost.release();
    await detailEntered.ready;
    await immediate();
    releaseTrades.release();
    await Promise.all([ticking, reading]);

    const held = await f.read();
    assert.equal(held.job?.status, 'review');
    assert.equal(held.job?.pending?.text, gateText);
    assert.equal(held.pendingId, '11');
    assert.equal(held.pendingFill, '3');
    assert.equal(held.owned.GATE, '0');
    assert.equal(f.state.postCalls, 1);
  }

  // 2. Completed reads + duplicate trade dedup + POST disconnect + restart -> lookup binds ID and enforces deduped floor
  {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await realClientFixture(t);
    await f.start();
    const postEntered = signal(), releasePost = signal();
    let gateText = '', gatePrice = '';
    f.state.onPost = async body => {
      gateText = String(body.text);
      gatePrice = String(body.price);
      postEntered.release();
      await releasePost.ready;
      throw new Error('network lost');
    };
    const ticking = f.tick();
    await postEntered.ready;

    const tradeAt = Date.now();
    const tx101 = {
      user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id: '11',
      transaction_id: '101', qty: '3', price: '10', create_time: String(tradeAt), text: '',
    };
    f.state.historyTrades = [tx101];
    await f.read();
    t.mock.timers.tick(50);
    const tx102 = { ...tx101, transaction_id: '102', qty: '2', create_time: String(Date.now()) };
    f.state.historyTrades = [tx101, tx102]; // duplicate tx101 + new tx102 -> deduped floor must be 5, not 8
    await f.read();
    f.state.historyTrades = [];

    releasePost.release();
    await ticking;

    // Restart while order_id is still unbound
    f.restart();
    const afterRestart = await f.read();
    assert.equal(afterRestart.pendingId, null);
    assert.equal(afterRestart.pendingFill, '0');
    assert.equal(afterRestart.job?.pending?.text, gateText);

    // Lookup returns order_id=11 with CANCELLED/4 (< 5) -> rejected, floor 5 persisted
    t.mock.timers.tick(50);
    const terminalAt = String(Date.now());
    let detailFill = '4';
    f.state.onDetail = key => {
      if (key === gateText || key === '11') {
        return Response.json({
          user_id: '42', order_id: '11', text: gateText, symbol: 'GATE_FUTURE_KORU_USDT',
          type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
          qty: '15', price: gatePrice, executed_qty: detailFill, executed_avg_price: '10',
          state: 'CANCELLED', update_time: terminalAt,
        });
      }
      return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });
    };
    await f.tick();
    const held = await f.read();
    assert.equal(held.job?.pending?.text, gateText);
    assert.equal(held.pendingId, '11');
    assert.equal(held.pendingFill, '5');
    assert.equal(held.owned.GATE, '0');
    assert.equal(f.state.postCalls, 1);

    // Fresh terminal with filled=5 settles cleanly
    detailFill = '5';
    f.state.positions.GATE = '5';
    f.state.gateIdentity = { position_id: '302', create_time: tx101.create_time, update_time: terminalAt };
    await assert.rejects(f.control('reconcile'), /残腿/);
    const settled = await f.read();
    assert.equal(settled.job?.pending, null);
    assert.equal(settled.owned.GATE, '5');
    assert.equal(f.state.postCalls, 1);
    t.mock.timers.reset();
  }

  // 3. Candidate overflow (>2048 unique textless candidates across completed reads) fails closed across restart
  {
    const f = await realClientFixture(t);
    await f.start();
    const postEntered = signal(), releasePost = signal();
    let gateText = '', gatePrice = '';
    const tradeAt = Date.now();

    f.state.onPost = async body => {
      gateText = String(body.text);
      gatePrice = String(body.price);
      postEntered.release();
      await releasePost.ready;
      return Response.json({ text: gateText, order_id: '2049' });
    };
    f.state.onDetail = key => key === '2049' ? Response.json({
      user_id: '42', order_id: '2049', text: gateText, symbol: 'GATE_FUTURE_KORU_USDT',
      type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
      qty: '15', price: gatePrice, executed_qty: '0', executed_avg_price: '',
      state: 'CANCELLED', update_time: String(tradeAt + 100),
    }) : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });

    const ticking = f.tick();
    await postEntered.ready;

    // 21 pages of 100 distinct textless trades (2100 > MAX_ALIASES=2048)
    for (let page = 0; page < 21; page++) {
      f.state.historyTrades = Array.from({ length: 100 }, (_, i) => {
        const n = page * 100 + i + 1;
        return {
          user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id: String(n),
          transaction_id: String(10000 + n), qty: '0.1', price: '10', create_time: String(tradeAt), text: '',
        };
      });
      await f.read();
    }
    f.state.historyTrades = [];
    releasePost.release();
    await ticking;

    const held = await f.read();
    assert.equal(held.job?.status, 'review');
    assert.equal(held.job?.pending?.text, gateText);
    assert.equal(held.pendingId, '2049');
    assert.equal(held.pendingConflict, true);
    assert.equal(held.absentAfter, null);
    assert.equal(held.owned.GATE, '0');
    assert.equal(f.state.postCalls, 1);

    f.restart();
    await f.tick();
    const afterRestart = await f.read();
    assert.equal(afterRestart.pendingConflict, true);
    assert.equal(afterRestart.job?.pending?.text, gateText);
    assert.equal(f.state.postCalls, 1);
  }

  // 4. SQLITE_BUSY during saveEvidence of textless FOK candidate creates .hold, blocks settlement, and persists conflict on restart
  {
    const f = await realClientFixture(t);
    await f.start();
    const postEntered = signal(), releasePost = signal();
    let gateText = '', gatePrice = '';
    const tradeAt = Date.now();

    f.state.onPost = async body => {
      gateText = String(body.text);
      gatePrice = String(body.price);
      postEntered.release();
      await releasePost.ready;
      return Response.json({ text: gateText, order_id: '11' });
    };
    f.state.onDetail = key => key === '11' || key === gateText ? Response.json({
      user_id: '42', order_id: '11', text: gateText, symbol: 'GATE_FUTURE_KORU_USDT',
      type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
      qty: '15', price: gatePrice, executed_qty: '0', executed_avg_price: '',
      state: 'CANCELLED', update_time: String(tradeAt + 100),
    }) : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });

    const ticking = f.tick();
    await postEntered.ready;

    const locker = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try {
      locker.exec('BEGIN IMMEDIATE');
      f.state.historyTrades = [{
        user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id: '11',
        transaction_id: '101', qty: '3', price: '10', create_time: String(tradeAt), text: '',
      }];
      const blocked = await f.read();
      assert.match(blocked.notice ?? '', /暂不可写/);
      assert.equal(existsSync(join(f.dir, 'crossex-koru-' + digest(gateText) + '.hold')), true);
      f.state.historyTrades = [];
      releasePost.release();
      await ticking;
    } finally {
      if (locker.isTransaction) locker.exec('ROLLBACK');
      locker.close();
    }

    // Crash/restart before recovery: .hold fences the intent with pendingConflict=true and blocks 0-fill settlement
    f.restart();
    await f.tick();
    const afterRestart = await f.read();
    assert.equal(afterRestart.job?.status, 'review');
    assert.equal(afterRestart.job?.pending?.text, gateText);
    assert.equal(afterRestart.pendingConflict, true);
    assert.equal(afterRestart.owned.GATE, '0');
    assert.equal(f.state.postCalls, 1);
  }
});

test('CrossEx 双 FOK 真实接线：异 UID/异号/矛盾身份隔离、越界成交冲突及拒单清除未绑定候选', async t => {
  // 1. Foreign UID, other order_id, contradictory identity rows do not get credited to this intent
  {
    const f = await realClientFixture(t);
    await f.start();
    const postEntered = signal(), releasePost = signal();
    let gateText = '', gatePrice = '';
    const tradeAt = Date.now();

    f.state.onPost = async body => {
      gateText = String(body.text);
      gatePrice = String(body.price);
      postEntered.release();
      await releasePost.ready;
      return Response.json({ text: gateText, order_id: '11' });
    };
    f.state.onDetail = key => key === '11' ? Response.json({
      user_id: '42', order_id: '11', text: gateText, symbol: 'GATE_FUTURE_KORU_USDT',
      type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
      qty: '15', price: gatePrice, executed_qty: '0', executed_avg_price: '',
      state: 'CANCELLED', update_time: String(tradeAt + 100),
    }) : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });

    const ticking = f.tick();
    await postEntered.ready;

    const base = { symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', qty: '3', price: '10', create_time: String(tradeAt) };
    f.state.historyTrades = [
      { ...base, user_id: '77', order_id: '11', transaction_id: '301', text: '' },
      { ...base, user_id: '42', order_id: '99', transaction_id: '302', text: '' },
      { ...base, user_id: '42', order_id: '11', transaction_id: '303', side: 'SELL', text: '' },
      { ...base, user_id: '42', order_id: '11', transaction_id: '304', symbol: 'BINANCE_FUTURE_KORU_USDT', text: '' },
      { ...base, user_id: '42', order_id: '11', transaction_id: '305', reduce_only: 'true', text: '' },
      { ...base, user_id: '42', order_id: '11', transaction_id: '306', text: 'other-order' },
    ];
    await f.read();
    f.state.historyTrades = [];
    releasePost.release();
    await ticking;

    const settled = await f.read();
    assert.equal(settled.job?.pending, null);
    assert.equal(settled.job?.status, 'paused');
    assert.equal(settled.pendingFill, '0');
    assert.equal(settled.pendingConflict, false);
    assert.equal(settled.owned.GATE, '0');
    assert.equal(f.state.postCalls, 1);
  }

  // 2. Matching-identity oversized textless trade before bind persists conflict and blocks 0-fill settlement
  {
    const f = await realClientFixture(t);
    await f.start();
    const postEntered = signal(), releasePost = signal();
    let gateText = '', gatePrice = '';
    const tradeAt = Date.now();

    f.state.onPost = async body => {
      gateText = String(body.text);
      gatePrice = String(body.price);
      postEntered.release();
      await releasePost.ready;
      return Response.json({ text: gateText, order_id: '11' });
    };
    f.state.onDetail = key => key === '11' ? Response.json({
      user_id: '42', order_id: '11', text: gateText, symbol: 'GATE_FUTURE_KORU_USDT',
      type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
      qty: '15', price: gatePrice, executed_qty: '0', executed_avg_price: '',
      state: 'CANCELLED', update_time: String(tradeAt + 100),
    }) : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });

    const ticking = f.tick();
    await postEntered.ready;

    f.state.historyTrades = [{
      user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id: '11',
      transaction_id: '401', qty: '16', price: '10', create_time: String(tradeAt), text: '',
    }];
    await f.read();
    f.state.historyTrades = [];
    releasePost.release();
    await ticking;

    const held = await f.read();
    assert.equal(held.job?.status, 'review');
    assert.equal(held.job?.pending?.text, gateText);
    assert.equal(held.pendingId, '11');
    assert.equal(held.pendingConflict, true);
    assert.equal(held.pendingPositive, true);
    assert.equal(held.pendingFill, '0');
    assert.equal(held.owned.GATE, '0');
    assert.equal(f.state.postCalls, 1);
  }

  // 3. Explicit OrderRejected clears unbound pendingAliases so a subsequent order never inherits stale candidates
  {
    const f = await realClientFixture(t);
    await f.start();
    const postEntered = signal(), releasePost = signal();
    const tradeAt = Date.now();
    let attempt = 0, secondText = '', secondPrice = '';

    f.state.onPost = async body => {
      attempt++;
      if (attempt === 1) {
        postEntered.release();
        await releasePost.ready;
        return Response.json({ label: 'TRADE_ORDER_FOK_FAILED', message: 'fok failed' }, { status: 400 });
      }
      secondText = String(body.text);
      secondPrice = String(body.price);
      return Response.json({ text: secondText, order_id: '99' });
    };
    f.state.onDetail = key => key === '99' ? Response.json({
      user_id: '42', order_id: '99', text: secondText, symbol: 'GATE_FUTURE_KORU_USDT',
      type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'BUY',
      qty: '15', price: secondPrice, executed_qty: '0', executed_avg_price: '',
      state: 'CANCELLED', update_time: String(tradeAt + 200),
    }) : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR', message: 'not found' }, { status: 404 });

    const firstTick = f.tick();
    await postEntered.ready;
    f.state.historyTrades = [{
      user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY', order_id: '99',
      transaction_id: '501', qty: '3', price: '10', create_time: String(tradeAt), text: '',
    }];
    await f.read();
    f.state.historyTrades = [];
    releasePost.release();
    await firstTick;

    assert.equal((await f.read()).job?.pending, null);
    await f.control('resume');
    await f.tick();
    const second = await f.read();
    assert.equal(second.job?.pending, null);
    assert.equal(second.job?.status, 'paused');
    assert.equal(second.pendingFill, '0');
    assert.equal(second.owned.GATE, '0');
    assert.equal(f.state.postCalls, 2);
  }
});

test('P1-1 acquireRecoveryLock 去除窄门禁：双 FOK 自动核对/reconcile/archive-missing/handoff 与 settle-leverage/refreshLeverage 在旧写者释放锁后可自动重取同 UID 锁，持锁中与非恢复写仍 fail-closed', async t => {
  // 1. 双 FOK 未决单重启时旧写者短暂持锁 -> 旧写者退出后 automaticCheck (tick) 自动重取同 UID 锁并结清
  {
    const f = await fixture(t);
    f.flags.unknown = true;
    f.flags.missing = true;
    await f.start();
    await f.tick();
    assert.equal((await f.read()).job?.status, 'review');
    assert.ok((await f.read()).job?.pending);

    f.flags.externalLock = true;
    f.restart();
    // 启动 ready 未取得锁
    assert.equal(f.flags.locked, false);
    assert.match((await f.read()).accountError!, /账户锁/);
    // 旧写者退出，automaticCheck 首次 tick 重取同 UID 锁并结清双 FOK 未决单
    f.flags.externalLock = false;
    f.flags.unknown = false;
    f.flags.missing = false;
    await f.tick();
    assert.equal(f.flags.locked, true);
    const after = await f.read();
    assert.equal(after.job?.pending, null);
    assert.equal(after.owned.GATE, '15');
  }

  // 2. 双 FOK 未决单启动持锁导致 automaticCheck 失败 -> 持锁中 reconcile/archive-missing 均 fail-closed -> 释放锁后 archive-missing 与 handoff 均能重取锁成功
  {
    const f = await fixture(t);
    f.flags.absent = true;
    await f.start();
    await f.tick();
    const pendingText = (await f.read()).job!.pending!.text;
    const jobId = (await f.read()).job!.id;

    f.flags.externalLock = true;
    f.restart();
    await f.tick(); // automaticCheck 因旧写者持锁失败
    assert.equal(f.flags.locked, false);
    // 持锁期间 archive-missing / reconcile / handoff 均须 fail-closed
    await assert.rejects(f.send('control', { jobId, action: 'reconcile' }), /账户锁/);
    await assert.rejects(f.send('control', { jobId, action: 'archive-missing', pendingText }), /账户锁/);
    await assert.rejects(f.send('control', { jobId, action: 'handoff' }), /账户锁/);

    // 旧写者释放锁且满足 120s 缺席窗口：archive-missing 自行重取同 UID 锁并成功归档
    f.flags.externalLock = false;
    f.flags.now += 125_000;
    await f.send('control', { jobId, action: 'archive-missing', pendingText });
    assert.equal(f.flags.locked, true);
    assert.equal((await f.read()).job?.pending, null);
  }

  // 3. handoff 在无锁状态下（旧写者退出后）重取同 UID 锁并完成人工交接；但 resume/start 永不静默重取锁
  {
    const f = await fixture(t);
    f.flags.rejectHedge = true;
    await f.start();
    await f.tick();
    const jobId = (await f.read()).job!.id;
    assert.equal((await f.read()).job?.pending, null);
    assert.equal((await f.read()).owned.GATE, '15');
    // 模拟操作员已在 CrossEx 外部将残腿平清
    f.a.positions.GATE = '0';
    f.a.positions.BINANCE = '0';
    f.flags.externalLock = true;
    f.restart();
    await f.tick();
    assert.equal(f.flags.locked, false);

    // 旧写者释放锁：先验证非恢复写命令不会静默重取锁
    f.flags.externalLock = false;
    await assert.rejects(
      f.send('control', { jobId, action: 'resume-hedge', uid: '42', residualQty: '15', revision: (await f.read()).revision }),
      /账户锁/,
    );
    assert.equal(f.flags.locked, false, 'resume-hedge 绝不可静默重取账户锁');
    // 满足 handoff 10 秒冷却后重取同 UID 锁并完成人工交接
    f.flags.now += 15_000;
    await f.send('control', { jobId, action: 'handoff' });
    assert.equal(f.flags.locked, true);
    assert.equal((await f.read()).job?.status, 'stopped');
  }

  // 4. pendingLeverage 在启动锁竞争释放后：settle-leverage 与后台 tick(refreshLeverage) 均可重取同 UID 锁完成回读核销；非恢复写 leverage/start 不自动重取锁
  {
    const f = await fixture(t);
    f.flags.setting = 'lost';
    await f.send('leverage', { venue: 'BINANCE', leverage: '18', expectedLeverage: '20', uid: '42' }, 'lev-lock-1');
    assert.equal((await f.read()).pendingLeverage?.target, '18');
    f.a.leverage.BINANCE = '18';

    // 4a. tick(refreshLeverage) 在锁释放后自动重取锁并核销
    f.flags.externalLock = true;
    f.restart();
    await f.tick(31_000);
    assert.equal(f.flags.locked, false);
    assert.equal((await f.read()).pendingLeverage?.target, '18');
    f.flags.externalLock = false;
    await f.tick(3_500);
    assert.equal(f.flags.locked, true);
    assert.equal((await f.read()).pendingLeverage, null);

    // 4b. settle-leverage 在锁释放后手动重取锁核销
    f.a.leverage.BINANCE = '20';
    f.flags.setting = 'lost';
    await f.send('leverage', { venue: 'BINANCE', leverage: '15', expectedLeverage: '20', uid: '42' }, 'lev-lock-2');
    f.a.leverage.BINANCE = '15';
    f.flags.externalLock = true;
    f.restart();
    assert.equal(f.flags.locked, false);
    // 持锁期间 settle-leverage fail-closed
    await assert.rejects(
      f.send('settle-leverage', { pendingRequestId: 'lev-lock-2', uid: '42', observed: '15' }),
      /账户锁/,
    );
    f.flags.externalLock = false;
    f.flags.now += 125_000;
    await f.send('settle-leverage', { pendingRequestId: 'lev-lock-2', uid: '42', observed: '15' });
    assert.equal(f.flags.locked, true);
    assert.equal((await f.read()).pendingLeverage, null);
  }
});

async function adlFixture(t: TestContext, arm = true, batch = false, mode: Pick<Plan, 'mode' | 'makerLeg'> = {}) {
  const alerts: string[] = [], checks: string[] = [];
  const f = await fixture(t, { notifyOnce: (_, text) => { alerts.push(text); },
    checkL205(input) { checks.push(input.action); } });
  await f.start({ qty: batch ? '30' : '15', ...mode });
  await f.tick();
  assert.equal(f.orders.length, 2);
  f.adlMarket();
  const pair = legacyKoruPair('BINANCE'), a = pair.legA.symbol, b = pair.legB.symbol;
  const events: AdlOrder[] = [];
  const snapshot = async (): Promise<AdlSnapshot> => {
    const account = structuredClone({ ...f.a, at: f.flags.now });
    return {
      account: account.positionVersion ? account : await f.positions.read(account),
      positions: { [a]: { identity: '1', updated: f.flags.now }, [b]: { identity: '2', updated: f.flags.now } },
    };
  };
  f.flags.adl.adlAccount = snapshot;
  f.flags.adl.adlOrders = async () => events;
  f.flags.adl.adlDetail = async () => events[0]!;
  f.flags.adl.adlRank = async symbol => ({ symbol, highest: true, exchange: symbol === a ? '1' : '4', internal: '5' });
  await f.service.pollAdl();
  const current = await f.read();
  const config = { config: { adl: true, pair: pairKey(pair), positionVersion: current.account!.positionVersion },
    bindingVersion: current.bindingVersion, revision: current.revision };
  if (arm) await f.send('rebalance-config', config);
  const hit = (short = false, qty = 4) => {
    f.flags.now += 1000;
    events.push({ id: String(777 + events.length), symbol: short ? b : a, side: short ? 'BUY' : 'SELL',
      created: f.flags.now - 50, at: f.flags.now, filled: String(qty) });
    const venue = short ? 'BINANCE' : 'GATE';
    const before = f.a.positions[venue];
    f.a.positions[venue] = String(Number(before) + (short ? qty : -qty));
    f.positions.fill(venue, before, f.a.positions[venue], f.flags.now);
  };
  return { f, a, b, config, alerts, events, snapshot, checks, hit };
}

async function idleAdlFixture(t: TestContext, action?: 'pause' | 'stop') {
  const ctx = await adlFixture(t, false, !!action);
  const { f, config } = ctx;
  if (action) await f.control(action);
  const before = await f.read();
  const enable = { ...config, config: { ...config.config, restoreIdle: true }, revision: before.revision };
  await f.send('rebalance-config', enable);
  f.flags.now += 95_000;
  return { ...ctx, job: before.job };
}

test('ADL 空闲保护超 30 秒及跨日重启重新双读，重复重启和已结事件不产生新委托，后续新事件仍只减', async t => {
  for (const action of [undefined, 'pause', 'stop'] as const) {
    const { f, snapshot, hit, job, events } = await idleAdlFixture(t, action);
    const day = 86_400_000;
    f.flags.now += 2 * day;
    let reads = 0;
    const windows: [number, number][] = [];
    f.flags.adl.adlOrders = async (from, to) => {
      windows.push([from, to]);
      return events.filter(e => e.created >= from && e.created <= to);
    };
    f.flags.adl.adlAccount = async () => { reads++; return snapshot(); };
    f.restart();
    await Promise.all([f.service.pollAdl(), f.tick()]);
    const restored = await f.read();
    assert.equal(reads, 2);
    assert.ok(windows.length >= 4);
    assert.ok(windows[0]![0] <= f.flags.now - 2 * day - 95_000);
    for (const [i, [from, to]] of windows.entries()) {
      assert.ok(to - from <= day);
      if (i) assert.ok(from <= windows[i - 1]![1]);
    }
    assert.equal(restored.adl?.enabled, true, action);
    assert.match(restored.adl!.restartNote!, /已恢复自动只减/);
    assert.deepEqual(restored.job, job);
    assert.equal(f.orders.length, 2);
    hit(false);
    await f.service.pollAdl();
    await f.tick();
    const done = await f.read();
    assert.equal(done.adl?.incident?.status, 'done');
    assert.equal(f.orders.length, 3);
    assert.deepEqual([f.orders[2]!.qty, f.orders[2]!.reduceOnly], ['4', true]);
    f.flags.now += 75_000;
    f.restart();
    await f.service.pollAdl();
    await f.tick();
    const again = await f.read();
    assert.equal(again.adl?.enabled, true);
    assert.deepEqual(again.adl?.incident, done.adl?.incident);
    assert.deepEqual(again.job, done.job);
    assert.equal(f.orders.length, 3);
  }
});

test('ADL 空闲重启遇停机成交、迟到旧单、历史中断、锁冲突、持仓变化或停用时不恢复不追单', async t => {
  for (const scenario of ['offline', 'second-history', 'late', 'history', 'identity', 'missing', 'backward',
    'stale', 'cached', 'version', 'position', 'open-order', 'uid', 'lock', 'credentials', 'disabled', 'l205', 'rollback', 'manual']) {
    const { f, hit, a, b, snapshot, events, config } = await idleAdlFixture(t);
    let reads = 0, histories = 0;
    if (scenario === 'offline') hit();
    if (scenario === 'manual') {
      const s = await f.read();
      await f.send('rebalance-config', { bindingVersion: s.bindingVersion, revision: s.revision,
        config: { adl: false, pair: config.config.pair } });
    }
    if (scenario === 'lock') f.flags.externalLock = true;
    if (scenario === 'rollback') f.flags.now -= 96_000;
    f.flags.adl.adlOrders = async () => {
      histories++;
      if (scenario === 'history' && histories === 2) throw new AccountDataError('truncated');
      if (scenario === 'second-history' && histories === 2) {
        const at = f.flags.now - 1;
        events.push({ id: '999', symbol: a, side: 'SELL', created: at, at, filled: '4' });
      }
      return events;
    };
    f.flags.adl.adlAccount = async () => {
      const s = await snapshot();
      if (scenario === 'cached') s.account.at -= 2000;
      if (++reads === 2) {
        if (scenario === 'version') s.account.positionVersion = 'another';
        if (scenario === 'identity') s.positions[b]!.identity = 'other';
        if (scenario === 'missing') delete s.positions[a];
        if (scenario === 'backward') s.positions[b]!.updated -= 301;
        if (scenario === 'stale') s.account.at -= 10_000;
        if (scenario === 'position') s.account.positions.BINANCE = '-14';
        if (scenario === 'open-order') s.account.openOrders = f.orders.slice(1);
        if (scenario === 'uid') s.account.uid = '43';
        if (scenario === 'credentials') saveCredentials(f.dir, { ...credentials, key: 'changed-fixture' });
      }
      return s;
    };
    const boot = f.flags.now;
    f.restart(scenario === 'disabled' ? { autoResume: false } : scenario === 'l205'
      ? { checkL205() { throw new Error('blocked'); } } : {});
    await f.tick();
    if (scenario === 'late') {
      assert.equal((await f.read()).adl?.enabled, true);
      events.push({ id: '998', symbol: a, side: 'SELL', created: boot - 50, at: boot, filled: '4' });
      f.a.positions.GATE = '11';
    }
    await f.service.pollAdl();
    await f.tick();
    const state = await f.read();
    assert.equal(state.adl?.enabled, false, scenario);
    if (['offline', 'second-history', 'late'].includes(scenario)) assert.equal(state.adl?.incident?.status, 'review', scenario);
    assert.equal(f.orders.length, 2, scenario);
    assert.equal(state.owned.GATE, '15');
  }
});

test('ADL 空闲重启逐窗口双向核对原号，缺单或异量停用，任务前和已移出窗口的旧单不干扰', async t => {
  for (const mode of ['missing-first', 'missing-second', 'empty', 'changed', 'prior-job', 'window-edge']) {
    const { f, hit, events, job } = await idleAdlFixture(t);
    hit();
    await f.service.pollAdl();
    await f.tick();
    assert.equal((await f.read()).adl?.incident?.status, 'done');
    const fill = events[0]!;
    f.flags.now = mode === 'window-edge' ? fill.created + 86_400_000 : f.flags.now + 61_000;
    let calls = 0;
    f.flags.adl.adlOrders = async (from, to) => {
      calls++;
      if (mode === 'empty' || (mode === 'missing-first' && calls === 1) || (mode === 'missing-second' && calls === 2)) return [];
      if (mode === 'changed') return [{ ...fill, filled: '5' }];
      const rows = events.filter(o => o.created >= from && o.created <= to);
      if (mode === 'prior-job') rows.push({ ...fill, id: '776', created: job!.createdAt - 2, at: job!.createdAt - 1 });
      return rows;
    };
    f.restart();
    await f.tick();
    const a = (await f.read()).adl!;
    assert.equal(a.enabled, mode === 'prior-job' || mode === 'window-edge', mode);
    if (!a.enabled) assert.match(a.restartNote!, /原号缺失或不符/);
    assert.equal(a.incident?.status, 'done');
    assert.equal(f.orders.length, 3);
  }
});

test('ADL 空闲监测只在本次历史包含窗口内全部已知原号时推进重启补查起点', async t => {
  const day = 86_400_000;
  for (const complete of [false, true]) {
    const { f, hit, events } = await idleAdlFixture(t);
    hit();
    await f.service.pollAdl();
    await f.tick();
    assert.equal((await f.read()).adl?.incident?.status, 'done');
    f.flags.now += day / 2;
    const checkpoint = f.flags.now;
    f.flags.adl.adlOrders = async () => complete ? events : [];
    await f.service.pollAdl();
    f.flags.now += day + 1000;
    let start: number | undefined;
    f.flags.adl.adlOrders = async from => { start ??= from; return []; };
    f.restart();
    await f.tick();
    const a = (await f.read()).adl!;
    assert.equal(a.enabled, complete);
    if (complete) assert.equal(start, checkpoint);
    else {
      assert.ok(start !== undefined && start <= events[0]!.created);
      assert.match(a.restartNote!, /原号缺失或不符/);
    }
    assert.equal(f.orders.length, 3);
  }
});

test('ADL 空闲重启的历史截止不跨过末次回包，连续重启补查间隙成交并保留人工提示', async t => {
  for (const phase of ['arm', 'restore']) {
    const { f, a, config, events, alerts, snapshot } = await adlFixture(t, false);
    let reads = 0;
    f.flags.adl.adlOrders = async (from, to) => events.filter(e => from <= e.created && e.created <= to);
    f.flags.adl.adlAccount = async () => {
      const result = await snapshot();
      if (++reads === (phase === 'arm' ? 1 : 3)) {
        const at = f.flags.now + 10;
        events.push({ id: '983', symbol: a, side: 'SELL', created: at, at, filled: '4' });
        f.flags.now += 20;
      }
      return result;
    };
    await f.send('rebalance-config', { ...config, config: { ...config.config, restoreIdle: true } });
    if (phase === 'restore') {
      f.flags.now += 80_000;
      f.restart();
      await f.tick();
      assert.equal((await f.read()).adl?.enabled, true);
    }
    f.flags.now += 2 * 86_400_000;
    f.restart();
    await f.service.pollAdl();
    const a2 = (await f.read()).adl!;
    assert.equal(a2.enabled, false, phase);
    assert.match(a2.restartNote!, /停机期间发现新的 ADL 成交.*人工核对/);
    assert.equal(alerts.filter(message => message.includes('停机期间发现新的 ADL 成交')).length, 1);
    assert.equal(f.orders.length, 2);
  }
});

test('ADL 空闲授权急停和停用写入被锁，未及恢复就重启也不允许旧授权生效', async t => {
  for (const action of ['kill', 'disable']) {
    const { f, config } = await idleAdlFixture(t);
    const state = await f.read();
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try {
      db.exec('BEGIN IMMEDIATE');
      if (action === 'kill') f.service.preemptInFlight();
      else await assert.rejects(f.send('rebalance-config', { bindingVersion: state.bindingVersion, revision: state.revision,
        config: { adl: false, pair: config.config.pair } }));
    } finally { db.exec('ROLLBACK'); db.close(); }
    f.restart();
    await f.tick();
    const a = (await f.read()).adl!;
    assert.equal(a.enabled, false, action);
    assert.match(a.restartNote!, /停止保护时账本写入失败/);
    assert.equal(f.orders.length, 2);
  }
});

test('ADL 空闲重新确认时保留人工待核提示，重启不得静默恢复', async t => {
  const { f, config, events, a } = await adlFixture(t, false);
  f.flags.now += 1000;
  events.push({ id: '984', symbol: a, side: 'SELL', created: f.flags.now, at: f.flags.now, filled: '4' });
  await f.service.pollAdl();
  const before = await f.read();
  assert.equal(before.adl?.incident?.status, 'review');
  await f.send('rebalance-config', { ...config, revision: before.revision, config: { ...config.config, restoreIdle: true } });
  assert.match((await f.read()).adl!.restartNote!, /本次授权不跨重启/);
  f.restart();
  await f.tick();
  const after = (await f.read()).adl!;
  assert.equal(after.enabled, false);
  assert.match(after.restartNote!, /上次 ADL 仍需人工核对/);
  assert.deepEqual(after.incident, before.adl!.incident);
  assert.equal(f.orders.length, 2);
});

test('ADL 空闲复核中未生效，可停用或急停，迟到的成功回包及下次重启不能复活授权', async t => {
  for (const action of ['disable', 'kill']) {
    const { f, config, snapshot } = await idleAdlFixture(t);
    let entered!: () => void, release!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    f.flags.adl.adlAccount = async () => { entered(); await wait; return snapshot(); };
    f.restart();
    await reading;
    const before = await f.read();
    assert.equal(before.adl?.enabled, false);
    assert.equal(before.adl?.canArm, false);
    assert.equal(before.adl?.restoring, true);
    if (action === 'kill') f.service.preemptInFlight();
    else await f.send('rebalance-config', { bindingVersion: before.bindingVersion, revision: before.revision,
      config: { adl: false, pair: config.config.pair } });
    release();
    await f.tick();
    assert.equal((await f.read()).adl?.enabled, false);
    f.restart();
    await f.tick();
    assert.equal((await f.read()).adl?.enabled, false);
    assert.equal(f.orders.length, 2);
  }
});

test('ADL 空闲复核的旧版确认和异常参数不扩大权限，旧时段有漏单也须拒绝', async t => {
  {
    const { f, config } = await adlFixture(t, false);
    for (const restoreIdle of [false, 'true', 1, null]) {
      await assert.rejects(f.send('rebalance-config', { ...config, config: { ...config.config, restoreIdle } }), /状态已变化/);
    }
    await f.send('rebalance-config', config);
    f.restart();
    await f.tick();
    const a = (await f.read()).adl!;
    assert.equal(a.enabled, false);
    assert.match(a.restartNote!, /旧授权/);
  }
  {
    const { f, hit, events } = await idleAdlFixture(t);
    hit();
    f.a.positions.GATE = '15';
    f.flags.now += 2 * 86_400_000;
    f.flags.adl.adlOrders = async (from, to) => events.filter(e => from <= e.created && e.created <= to);
    f.restart();
    await f.service.pollAdl();
    assert.equal((await f.read()).adl?.enabled, false);
    assert.equal(f.orders.length, 2);
  }
});

test('ADL 空闲恢复许可不能放宽进行中事件的重启间隔或次数', async t => {
  for (const gap of [30_000, 30_001]) {
    const { f, hit } = await idleAdlFixture(t);
    hit();
    await f.service.pollAdl();
    f.flags.now += gap;
    f.restart();
    await f.tick();
    const a = (await f.read()).adl!;
    if (gap === 30_000) {
      assert.equal(a.incident?.status, 'done');
      assert.equal(f.orders.length, 3);
    } else {
      assert.equal(a.enabled, false);
      assert.equal(a.incident?.stopReason, 'restart-limit');
      assert.equal(f.orders.length, 2);
    }
  }
  const { f, hit } = await idleAdlFixture(t);
  hit();
  await f.service.pollAdl();
  for (let i = 1; i <= 3; i++) {
    f.restart();
    const a = (await f.read()).adl!;
    assert.equal(a.enabled, i <= 2);
    if (i === 3) assert.equal(a.incident?.stopReason, 'restart-limit');
  }
  assert.equal(f.orders.length, 2);
});

test('ADL 抢占空腿 Maker 下一批读数或零成交收尾时保留已授权的只减，短重启也不续开', async t => {
  for (const scenario of ['read', 'restart', 'zero']) {
    const { f, hit, config } = await adlFixture(t, false, true, { mode: 'maker', makerLeg: 'B' });
    await f.send('rebalance-config', { ...config, config: { ...config.config, restoreIdle: true } });
    assert.equal(f.orders[0]!.venue, 'BINANCE');
    const interrupt = async () => {
      f.flags.onAccount = f.flags.onPlace = undefined;
      hit();
      await f.service.pollAdl();
    };
    if (scenario === 'zero') {
      f.flags.onPlace = async () => {
        Object.assign(f.orders.at(-1)!, { filled: '0', average: null, status: 'CANCELLED' });
        f.a.positions.BINANCE = '-15';
        await interrupt();
      };
    } else f.flags.onAccount = interrupt;
    await f.tick(16_000);
    const interrupted = await f.read();
    assert.equal(interrupted.adl?.incident?.status, 'checking');
    assert.equal(interrupted.job?.status, 'stopped');
    assert.equal(interrupted.job?.stopRequested, undefined);
    assert.equal(interrupted.job?.autoResume, undefined);
    const before = scenario === 'zero' ? 3 : 2;
    assert.equal(f.orders.length, before);
    if (scenario === 'restart') f.restart();
    await f.tick(1000);
    await f.tick(60_000);
    const result = await f.read();
    assert.equal(result.adl?.incident?.status, 'done', JSON.stringify(result.adl));
    assert.deepEqual(result.owned, { GATE: '11', BINANCE: '-11', OKX: '0' });
    assert.equal(result.job?.status, 'stopped');
    assert.equal(f.orders.length, before + 1);
    assert.equal(f.orders[before]!.reduceOnly, true);
    f.restart();
    await f.tick();
    assert.equal((await f.read()).adl?.enabled, false);
    assert.equal(f.orders.length, before + 1);
  }
});

test('ADL 暂停或停止分批开仓后撤销旧授权，重新授权仅减对侧，跨批和重启都不续开', async t => {
  for (const action of ['pause', 'stop'] as const) {
    const { f, config, hit, a, b } = await adlFixture(t, true, true);
    const stopped = action === 'stop';
    const initial = (await f.read()).job!;
    assert.ok(initial.autoResume);
    await f.control(action);
    const inactive = await f.read();
    assert.equal(inactive.adl?.enabled, false);
    assert.equal(inactive.adl?.canArm, true);
    assert.equal(inactive.job?.status, stopped ? 'stopped' : 'paused');
    assert.equal(Boolean(inactive.job?.stopRequested), stopped);
    assert.equal(inactive.job?.autoResume, undefined);
    await assert.rejects(f.send('rebalance-config', config), /状态已变化/);
    await f.send('rebalance-config', { ...config, revision: inactive.revision });
    await f.tick(20_000);
    assert.equal((await f.read()).adl?.enabled, true);
    assert.equal(f.orders.length, 2);
    hit(stopped);
    await f.service.pollAdl();
    assert.equal((await f.read()).adl?.incident?.status, 'checking');
    if (stopped) f.restart();
    await f.tick(1000);
    const result = await f.read();
    assert.equal(result.adl?.incident?.status, 'done', JSON.stringify(result.adl));
    assert.deepEqual(result.owned, { GATE: '11', BINANCE: '-11', OKX: '0' });
    const order = f.orders[2]!;
    assert.deepEqual([order.symbol, order.side, order.qty, order.orderType, order.tif, order.reduceOnly],
      [stopped ? a : b, stopped ? 'SELL' : 'BUY', '4', 'LIMIT', 'IOC', true]);
    assert.ok(Number(order.price) > 0);
    assert.deepEqual(result.job, inactive.job);
    f.restart();
    await f.tick(60_000);
    const after = await f.read();
    assert.deepEqual(after.job, inactive.job);
    assert.equal(after.autoRecovering, false);
    assert.equal(after.adl?.enabled, false);
    if (stopped) await assert.rejects(f.control('resume'), /当前状态不能执行/);
    assert.equal(f.orders.length, 3);
  }
});

test('ADL 自动恢复期间点暂停会撤销原授权，核清后可重新开启且不唤醒下一批', async t => {
  const { f, config } = await adlFixture(t, true, true);
  f.a.positions.BINANCE = '-14';
  await f.tick(16_000);
  f.a.positions.BINANCE = '-15';
  const recovering = await f.read();
  assert.equal(recovering.autoRecovering, true, recovering.job?.message);
  assert.equal(recovering.adl?.enabled, true);
  await f.control('pause');
  await f.service.pollAdl();
  const paused = await f.read();
  assert.equal(paused.job?.status, 'paused');
  assert.equal(paused.adl?.enabled, false);
  assert.equal(paused.adl?.canArm, true);
  await f.send('rebalance-config', { ...config, revision: paused.revision });
  await f.tick(60_000);
  assert.equal((await f.read()).job?.autoResume, undefined);
  assert.equal(f.orders.length, 2);
});

test('ADL 暂停后再停止仍撤权，停止后保护单回执丢失仅按原号核清，不补开', async t => {
  const { f, config, hit } = await adlFixture(t, false, true);
  const arm = async () => f.send('rebalance-config', { ...config, revision: (await f.read()).revision });
  await f.control('pause');
  await arm();
  await f.control('stop');
  assert.equal((await f.read()).adl?.enabled, false);
  await arm();
  f.flags.unknown = true;
  hit();
  await f.service.pollAdl();
  await f.tick();
  const pending = await f.read();
  assert.equal(pending.adl?.incident?.status, 'pending');
  assert.equal(pending.rebalance?.pending?.clientOrderId, f.orders[2]!.text);
  f.restart();
  await f.tick(3000);
  await f.tick(60_000);
  const result = await f.read();
  assert.equal(result.adl?.incident?.status, 'done');
  assert.equal(result.adl?.incident?.reduced, '4');
  assert.equal(result.rebalance?.pending, null);
  assert.equal(result.job?.status, 'stopped');
  assert.equal(result.job?.stopRequested, true);
  assert.equal(result.job?.autoResume, undefined);
  assert.equal(f.orders.length, 3);
});

test('ADL 暂停与停止后授权复读实仓、挂单和身份，拒绝过期监测与确认期间的变化', async t => {
  for (const action of ['pause', 'stop'] as const) {
    const { f, config, snapshot, a } = await adlFixture(t, false, true);
    await f.control(action);
    const arm = async () => f.send('rebalance-config', { ...config, revision: (await f.read()).revision });
    f.a.openOrders = f.orders.slice(1);
    assert.equal((await f.read()).adl?.canArm, false);
    await assert.rejects(arm(), /仍有挂单/);
    f.a.openOrders = [];
    f.a.positions.BINANCE = '-14';
    assert.equal((await f.read()).adl?.canArm, false);
    await assert.rejects(arm(), /实际持仓/);
    f.a.positions.BINANCE = '-15';
    assert.equal((await f.read()).adl?.canArm, true);
    f.flags.adl.adlAccount = async () => {
      const s = await snapshot();
      delete s.positions[a];
      return s;
    };
    await assert.rejects(arm(), /持仓身份/);
    f.flags.adl.adlAccount = snapshot;
    f.a.positionVersion = 'changed';
    await assert.rejects(arm(), /状态已变化/);
    f.flags.now += 10_000;
    await assert.rejects(arm(), /监测尚未就绪/);
    assert.equal((await f.read()).adl?.enabled, false);
    assert.equal(f.orders.length, 2);
  }
});

test('ADL 停止后只接受新授权，末批达标可开启，待核、在途、自动恢复和暂停停止平仓不放行', async t => {
  const { f, snapshot, hit, config } = await adlFixture(t, false, true);
  const readLedger = () => {
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'), { readOnly: true });
    try { return JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger; }
    finally { db.close(); }
  };
  const base = readLedger(), snap = await snapshot();
  base.job!.status = 'paused';
  assert.ok(base.job!.autoResume);
  assert.throws(() => armAdl(base, snap, f.flags.now), /核清/);
  delete base.job!.autoResume;
  for (const change of [
    (s: Ledger) => { s.inBatch = true; },
    (s: Ledger) => { s.job!.pending = f.orders[0]!; },
    (s: Ledger) => { s.job!.ioc = f.orders[1]!; },
    (s: Ledger) => { s.iocEvidence = { ...emptyEvidence(), pendingIdentityConflict: true }; },
    (s: Ledger) => { s.job!.hedgeCheck = { beforeA: '0', beforeB: '0', maxA: '15', targetB: '15' }; },
    (s: Ledger) => { s.job!.status = 'review'; },
    (s: Ledger) => { s.job!.stopRequested = true; },
    (s: Ledger) => { s.job!.plan.action = 'close'; },
    (s: Ledger) => { s.job!.plan.action = 'close'; s.job!.status = 'stopped'; s.job!.stopRequested = true; },
    (s: Ledger) => { s.owned.BINANCE = '-14'; },
  ]) {
    const s = structuredClone(base);
    change(s);
    assert.throws(() => armAdl(s, snap, f.flags.now), /核清/);
    assert.equal(s.adl?.arm, undefined);
  }
  base.job!.status = 'completed';
  base.job!.done = base.job!.plan.qty;
  base.job!.stopRequested = true;
  armAdl(base, snap, f.flags.now);
  assert.equal(base.adl?.arm?.afterStop, true);
  assert.equal(base.job!.stopRequested, true);
  await f.control('stop');
  await f.send('rebalance-config', { ...config, revision: (await f.read()).revision });
  hit();
  await f.service.pollAdl();
  const checking = readLedger();
  assert.equal(evaluateAdlRestart(checking, f.flags.now, true).action, 'resume');
  delete checking.adl!.arm!.afterStop;
  assert.equal(evaluateAdlRestart(checking, f.flags.now, true).action, 'disarm');
  checking.job!.status = 'review';
  delete checking.job!.stopRequested;
  assert.equal(evaluateAdlRestart(checking, f.flags.now, true).action, 'disarm');
});

test('ADL 两层最高档不交易，核实多腿或空腿 ADL 后只减另一腿，重复推送和重启不重复下单', async t => {
  for (const short of [false, true]) {
    const { f, a, b, alerts, checks, hit, config } = await adlFixture(t, true, short);
    await assert.rejects(f.send('rebalance-config', config), /状态已变化/);
    assert.equal((await f.read()).adl?.ranks.length, 2);
    assert.equal(f.orders.length, 2);
    hit(short);
    await Promise.all([f.service.pollAdl(), f.service.pollAdl()]);
    assert.equal((await f.read()).adl?.incident?.status, 'checking');
    await f.tick();
    const state = await f.read();
    assert.equal(state.adl?.incident?.status, 'done', JSON.stringify(state.adl));
    assert.equal(state.adl?.incident?.reduced, '4');
    assert.ok(alerts.some(msg => msg.includes('已核实对侧')));
    assert.ok(checks.includes('close'));
    const order = f.orders[2]!;
    assert.deepEqual([order.symbol, order.side, order.orderType, order.tif, order.reduceOnly, order.qty],
      [short ? a : b, short ? 'SELL' : 'BUY', 'LIMIT', 'IOC', true, '4']);
    assert.ok(Number(order.price) > 0);
    assert.equal(state.adl?.incident?.orderType, 'LIMIT');
    assert.equal(state.adl?.incident?.tier, 1);
    assert.equal(state.adl?.incident?.limitPrice, order.price);
    assert.equal(state.adl?.incident?.batches, 1);
    assert.equal(state.adl?.incident?.maxBatches, ADL_MAX_BATCHES);
    assert.deepEqual(state.owned, { GATE: '11', BINANCE: '-11', OKX: '0' });
    assert.notEqual(state.job?.status, 'running');
    await f.service.pollAdl();
    f.restart();
    await f.tick(3000);
    await f.service.pollAdl();
    assert.equal((await f.read()).adl?.enabled, false);
    assert.equal(f.orders.length, 3);
  }
});

test('ADL 单腿排名失败不影响另一腿和成交监测，原因限频记入日志且不带未知错误原文', async t => {
  const lines: string[] = [];
  const f = await fixture(t, { log: line => { lines.push(line); } });
  await f.start({ qty: '15' });
  await f.tick();
  const pair = legacyKoruPair('BINANCE'), a = pair.legA.symbol, b = pair.legB.symbol;
  let failure: Error | undefined = new ReadFailure('排名接口返回 HTTP 400');
  f.flags.adl.adlOrders = async () => [];
  f.flags.adl.adlRank = async symbol => {
    if (symbol === a && failure) throw failure;
    return symbol === a ? null : { symbol, highest: false, exchange: '2', internal: '3' };
  };
  const poll = async () => {
    f.flags.now += 15_000;
    await f.service.pollAdl();
    return (await f.read()).adl!;
  };
  let adl = await poll();
  assert.deepEqual(adl.rankErrors, [{ symbol: a, message: '排名接口返回 HTTP 400' }]);
  assert.deepEqual(adl.ranks.map(r => r.symbol), [b]);
  assert.equal(adl.checkedAt, f.flags.now);
  await poll();
  assert.deepEqual(lines, ['CrossEx ADL 排名查询失败：' + a + '，排名接口返回 HTTP 400']);
  failure = new Error('secret upstream text');
  adl = await poll();
  assert.equal(adl.rankErrors[0]?.message, '读取异常');
  assert.equal(lines.length, 2);
  assert.equal(JSON.stringify([adl, lines]).includes('secret'), false);
  failure = undefined;
  adl = await poll();
  assert.deepEqual([adl.rankErrors, adl.ranks.length], [[], 1]);
  assert.match(lines[2]!, /读取恢复/);
  await poll();
  assert.equal(lines.length, 3);
  failure = new ReadFailure('排名接口返回 HTTP 400');
  await poll();
  assert.equal(lines.length, 3);
  f.flags.now += 1_800_000;
  await poll();
  assert.equal(lines.length, 4);
  assert.equal(f.orders.length, 2);
});

test('ADL 最高档排名加密观察，慢排名不阻断下一轮历史核查', async t => {
  const { f, hit, a } = await adlFixture(t);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  f.flags.adl.adlRank = async symbol => {
    calls++;
    await wait;
    return { symbol, highest: true, exchange: symbol === a ? '1' : '4', internal: '5' };
  };
  f.flags.now += 6000;
  const ranks = f.service.pollAdl();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(f.orders.length, 2);
  hit(); f.flags.now += 2000;
  const history = f.service.pollAdl();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal((await f.read()).adl?.incident?.status, 'checking');
  release();
  await Promise.all([ranks, history]);
  assert.equal(calls, 2);
  await f.tick();
  assert.equal((await f.read()).adl?.incident?.status, 'done');
});

test('ADL 未授权、挂单、旧仓、换仓、零仓缺行、错原号、双侧异常、过期盘口和并发急停都不发送', async t => {
  for (const failure of ['disabled', 'open', 'stale', 'replaced', 'missing', 'detail', 'both', 'book', 'kill', 'drift', 'side', 'history']) {
    const { f, hit, events, snapshot, a, b } = await adlFixture(t, failure !== 'disabled');
    hit(false, 4);
    if (failure === 'both') hit(true);
    if (failure === 'side') events[0]!.side = 'BUY';
    if (failure === 'drift') f.a.positions.BINANCE = '-16';
    if (failure === 'open') f.a.openOrders = f.orders.slice(1);
    if (failure === 'book') f.flags.stale = true;
    if (failure === 'detail') f.flags.adl.adlDetail = async () => ({ ...events[0]!, id: '88' });
    if (failure === 'kill') f.flags.onPause = () => { f.service.preemptInFlight(); };
    f.flags.adl.adlAccount = async () => {
      const s = await snapshot();
      if (failure === 'stale') s.positions[a]!.updated = events[0]!.at - 1;
      if (failure === 'replaced') s.positions[b]!.identity = '99';
      if (failure === 'missing') delete s.positions[a];
      return s;
    };
    await f.service.pollAdl();
    if (failure === 'history') f.flags.adl.adlOrders = async () => [];
    for (let i = 0; i < 4; i++) await f.tick(3000);
    const state = await f.read();
    if (failure === 'book') {
      // 瞬时过期盘口先保持等待恢复，绝不发单；超过 90s 准入窗口后硬停撤权。
      assert.equal(state.adl?.incident?.status, 'checking', failure);
      assert.equal(state.adl?.enabled, true, failure);
      assert.equal(f.orders.length, 2, failure);
      await f.tick(95_000);
      const expired = await f.read();
      assert.equal(expired.adl?.incident?.status, 'review', failure);
      assert.equal(expired.adl?.enabled, false, failure);
      assert.equal(f.orders.length, 2, failure);
      assert.equal(expired.owned.GATE, '15', failure);
    } else {
      assert.equal(state.adl?.incident?.status, 'review', failure);
      assert.equal(state.adl?.enabled, false, failure);
      assert.equal(f.orders.length, 2, failure);
      assert.equal(state.owned.GATE, '15', failure);
    }
  }
});

test('ADL 保护单回执丢失，短时重启按原号核清续跑，部分成交自动续批，拒绝不重发', async t => {
  for (const mode of ['unknown', 'partial', 'reject']) {
    const { f, hit } = await adlFixture(t);
    const prev = await f.read();
    hit(mode === 'partial');
    f.flags.unknown = mode === 'unknown';
    f.flags.gateFill = mode === 'partial' ? '1' : '';
    f.flags.rejectHedge = mode === 'reject';
    await f.service.pollAdl();
    await f.tick();
    const before = await f.read();
    await assert.rejects(f.send('rebalance-config', { bindingVersion: prev.bindingVersion, revision: prev.revision,
      activePair: prev.ownedPair, config: { enabled: true, mode: 'interval' } }), /状态已变化|不能切换|请先核清原单/);
    assert.equal((await f.read()).rebalance?.config.enabled, false);
    if (mode === 'unknown') {
      assert.equal(before.adl?.incident?.status, 'pending');
      assert.equal(before.rebalance?.pending?.clientOrderId, f.orders[2]!.text);
      f.restart();
    }
    if (mode === 'partial') {
      // 第一批部分成交 1/4 后保留授权并进入等待实仓/退避续减，放开成交量后续发 3 完成。
      assert.equal(before.adl?.incident?.status, 'checking');
      assert.equal(before.adl?.enabled, true);
      f.flags.gateFill = '';
    }
    await f.tick(3000);
    await f.service.pollAdl();
    await f.tick(60000);
    const state = await f.read();
    assert.equal(state.rebalance?.pending, null, mode);
    if (mode === 'reject') {
      assert.equal(state.adl?.incident?.status, 'review', mode);
      assert.equal(f.orders.length, 2, mode);
      assert.equal(state.adl?.incident?.reduced, '0', mode);
    } else if (mode === 'unknown') {
      // 短时重启（3s <= 30s）：核清第 1 批（已成 4）且不重复发单。
      assert.equal(state.adl?.incident?.status, 'done', mode);
      assert.equal(f.orders.length, 3, mode);
      assert.equal(state.adl?.incident?.reduced, '4', mode);
    } else {
      assert.equal(state.adl?.incident?.status, 'done', mode);
      assert.equal(f.orders.length, 4, mode);
      assert.equal(state.adl?.incident?.reduced, '4', mode);
    }
    assert.deepEqual(state.owned, f.a.positions);
  }
});

test('ADL 名义 1:3 只减本次缺口，保持既有偏差；不同步标记、价格越界或零头不发送', () => {
  const p = PAIR_PRESETS[2]!, a = p.legA.symbol, b = p.legB.symbol;
  const now = Date.now();
  const state = (amount: string, other: string): Ledger => ({
    ...emptyEvidence(), binding: null, bindingVersion: 'fixture', notice: null, leverage: null, job: null, inBatch: false,
    pendingAt: null, owned: { ...flat(), BINANCE: '-' + amount }, ownedBySymbol: { [b]: other },
  });
  const quote = (leg: typeof p.legA, mark: string, bid: string, ask: string): Quote => ({
    ...leg, at: now, markAt: now, ruleAt: now, mark, ask, bid,
    asks: [[ask, '20']], bids: [[bid, '20']], error: null, capacity: null, capacityError: null, capacityAt: 0,
    funding: null, nextFunding: null, rule: { min: '0.1', step: '0.1', tick: '0.01', maxLimit: '50', maxMarket: '20',
      defaultLeverage: '5', tiers: [], minNotional: '5' },
  });
  const quotes = { gate: quote(p.legA, '10', '9.99', '10.01'), short: quote(p.legB, '100', '100', '101') };
  const feed = { read: async () => quotes };
  const account: Account = { uid: '5', at: now, positions: flat(), openOrders: [], leverage: flat(), equity: '10',
    available: '10', initialMargin: '0', risks: {}, openBlocked: null };
  const calc = (other: string, filled = '4') => adlReduction(p, state('100', other), state(String(100 - Number(filled)), other),
    { id: '77', symbol: a, side: 'BUY', filled, created: now, at: now }, account, quotes, feed, now, false);
  assert.deepEqual(calc('30'), { target: p.legB, side: 'SELL', qty: '1.2', price: '99.95', tier: 1, best: '100', worst: '100', exact: true, moreBatches: false, remainingAfter: '0', depthShrunk: false });
  assert.equal(calc('32').qty, '1.2');
  assert.equal(calc('29.19').qty, '0.3');
  assert.throws(() => calc('28.8'));
  assert.throws(() => calc('30', '0.2'));
  const reverse = adlReduction(p, state('100', '30'), state('100', '29'),
    { id: '78', symbol: b, side: 'SELL', filled: '1', created: now, at: now }, account, quotes, feed, now, false);
  assert.equal(reverse.qty, '3.3');
  assert.equal(reverse.side, 'BUY');
  assert.equal(reverse.price, '10.02');
  assert.equal(reverse.tier, 1);
  quotes.gate.markAt -= 2001;
  assert.throws(() => calc('30'));
  quotes.gate.markAt = now;
  // 安全深度 1 < 目标 1.2 且 >= min 0.1 -> 按 85% 安全深度缩批至 0.8（留 0.4）；低于 min -> 报深度等待回补；1/2 档不足时 0ms 自动升 3 档（50 bp）放行
  quotes.short.bids = [['100', '1'], ['99.49', '10']];
  assert.deepEqual(calc('30'), { target: p.legB, side: 'SELL', qty: '0.8', price: '99.95', tier: 1, best: '100', worst: '100', exact: false, moreBatches: true, remainingAfter: '0.4', depthShrunk: true });
  quotes.short.bids = [['100', '0.05'], ['99.49', '10']];
  assert.throws(() => calc('30'), /深度/);
  quotes.short.bids = [['100', '0.05'], ['99.50', '10']];
  const tier3 = calc('30');
  assert.equal(tier3.worst, '99.5');
  assert.equal(tier3.tier, 3);
  assert.equal(tier3.price, '99.36');
  // 点差 > 100 bp 熔断
  quotes.short.bids = [['100', '20']];
  quotes.short.ask = '101.1';
  quotes.short.asks = [['101.1', '20']];
  assert.throws(() => calc('30'), /点差/);
  quotes.short.ask = '101';
  quotes.short.asks = [['101', '20']];
  // 最优价偏离标记价 > 100 bp 熔断
  quotes.short.mark = '101.2';
  assert.throws(() => calc('30'), /偏离标记价/);
  quotes.short.mark = '100';
  // maxLimit 无效/为 0 拒绝并报不支持限价只减
  quotes.short.rule!.maxLimit = '0';
  assert.throws(() => calc('30'), /不支持限价只减/);
  quotes.short.rule!.maxLimit = '50';
  // 防碎收缩：totalStep = 1.2，maxLimit = 1.0，min = 0.4 -> 收缩首批为 0.8，留 0.4 >= min
  quotes.short.rule!.maxLimit = '1';
  quotes.short.rule!.min = '0.4';
  const shrunk = calc('30');
  assert.equal(shrunk.qty, '0.8');
  assert.equal(shrunk.moreBatches, true);
  assert.equal(shrunk.remainingAfter, '0.4');
  // 单批名义上限约束
  quotes.short.rule!.maxLimit = '50';
  quotes.short.rule!.min = '0.1';
  const capped = adlReduction(p, state('100', '30'), state('96', '30'),
    { id: '77', symbol: a, side: 'BUY', filled: '4', created: now, at: now }, account, quotes, feed, now, false,
    { maxBatchNotionalUsd: '50' });
  assert.equal(capped.qty, '0.5');
  assert.equal(capped.moreBatches, true);
  assert.equal(capped.remainingAfter, '0.7');
  // 单步长名义额超过上限 -> notional-cap 熔断
  assert.throws(() => adlReduction(p, state('100', '30'), state('96', '30'),
    { id: '77', symbol: a, side: 'BUY', filled: '4', created: now, at: now }, account, quotes, feed, now, false,
    { maxBatchNotionalUsd: '5' }), /名义/);
});

test('ADL 先到的换仓、第二原号、更新回退与成交冲突不能被后到的旧值覆盖', async t => {
  for (const failure of ['id', 'time', 'second', 'detail', 'previous', 'lag', 'lag-regression']) {
    const { f, hit, snapshot, b, a, events } = await adlFixture(t);
    if (failure === 'previous') {
      hit();
      await f.service.pollAdl();
      await f.tick();
      assert.equal((await f.read()).adl?.incident?.status, 'done');
      events.shift();
    }
    hit();
    events[0]!.id = '999';
    await f.service.pollAdl();
    let reads = 0;
    f.flags.adl.adlAccount = async () => {
      const s = await snapshot();
      reads++;
      if (failure === 'id' && reads === 1) s.positions[b]!.identity = 'replaced';
      if (failure === 'time' && reads === 2) s.positions[b]!.updated -= 500;
      if (failure === 'previous') s.positions[b]!.updated = events[0]!.at - 1500;
      if (failure.startsWith('lag') && reads === 1) {
        s.positions[a]!.updated -= 500;
        s.account.positions.GATE = '15';
      }
      if (failure === 'lag-regression' && reads > 1) s.positions[b]!.updated = events[0]!.at - 600 + reads * 100;
      return s;
    };
    if (failure === 'second') f.flags.adl.adlOrders = async () => [...events,
      { ...events[0]!, id: '823', symbol: b, side: 'BUY' }];
    if (failure === 'detail') f.flags.adl.adlDetail = async () => ({ ...events[0]!, filled: '5' });
    await f.tick();
    if (failure.startsWith('lag')) assert.equal((await f.read()).adl?.incident?.status, 'checking');
    f.flags.adl.adlOrders = async () => events;
    f.flags.adl.adlDetail = async () => events[0]!;
    await f.tick(2500);
    const state = await f.read();
    assert.equal(state.adl?.incident?.status, failure === 'lag' ? 'done' : 'review', failure);
    assert.equal(f.orders.length, ['lag', 'previous'].includes(failure) ? 3 : 2, failure);
  }
});

test('ADL 核仓授权读在途监测失效不能开启；不完整历史会暂停分批任务并撤销授权', async t => {
  const { f, config, snapshot } = await adlFixture(t, false, true);
  f.flags.adl.adlAccount = async () => {
    f.flags.adl.adlOrders = async () => { throw new Error('offline'); };
    await f.service.pollAdl();
    return snapshot();
  };
  await assert.rejects(f.send('rebalance-config', config), /监测尚未就绪/);
  f.flags.adl.adlOrders = async () => [];
  f.flags.adl.adlAccount = snapshot;
  await f.service.pollAdl();
  await f.send('rebalance-config', config);
  f.flags.adl.adlOrders = async () => { throw new AccountDataError('partial page'); };
  await f.service.pollAdl();
  const state = await f.read();
  assert.equal(state.adl?.enabled, false);
  assert.equal(state.adl?.checkedAt, null);
  assert.equal(state.job?.status, 'paused');
  await f.tick(16000);
  assert.equal(f.orders.length, 2);
});

test('ADL 在首腿已成、旧账户快照返回前到达，禁止本批迟建的对冲客户端继续开仓', async t => {
  const { f, hit } = await adlFixture(t, true, true);
  let interrupted = false;
  f.flags.reads.account = async () => {
    const snapshot = await f.positions.read(structuredClone({ ...f.a, at: f.flags.now }));
    if (!interrupted && f.orders.length === 3) {
      interrupted = true;
      hit(false, 15);
      await f.service.pollAdl();
    }
    return snapshot;
  };
  await f.tick(16000);
  assert.equal(interrupted, true);
  assert.equal(f.orders.length, 3);
  assert.equal(f.orders.at(-1)?.venue, 'GATE');
  assert.notEqual((await f.read()).job?.status, 'running');
});

test('ADL 证据缺页打断已暂停的在途批次，旧快照不能再开对冲腿', async t => {
  const { f } = await adlFixture(t, true, true);
  const jobId = (await f.read()).job!.id;
  let interrupted = false;
  f.flags.reads.account = async () => {
    const snapshot = await f.positions.read(structuredClone({ ...f.a, at: f.flags.now }));
    if (!interrupted && f.orders.length === 3) {
      await f.send('control', { jobId, action: 'pause' });
      f.flags.adl.adlOrders = async () => { throw new AccountDataError('partial page'); };
      await f.service.pollAdl();
      interrupted = true;
    }
    return snapshot;
  };
  await f.tick(16000);
  assert.equal(interrupted, true);
  assert.equal(f.orders.length, 3);
  assert.equal(f.orders.at(-1)?.venue, 'GATE');
  assert.notEqual((await f.read()).job?.status, 'running');
});

test('ADL 指数口径切换立即撤销旧标记价授权，未重新开启前不减仓', async t => {
  const { f, snapshot, events } = await adlFixture(t, false);
  const pair = PAIR_PRESETS[2]!, a = pair.legA.symbol, b = pair.legB.symbol;
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  const s = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
  s.activePair = s.job!.plan.pair = pair;
  s.owned = { ...flat(), BINANCE: '-100' };
  s.ownedBySymbol = { [a]: '-100', [b]: '30' };
  db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(s));
  db.close();
  f.restart();
  f.a.positions = { ...s.owned };
  f.a.positionsBySymbol = { ...s.ownedBySymbol };
  f.a.positionVersion = 'pair-v1';
  f.flags.adl.adlAccount = async () => ({ ...(await snapshot()), positions: {
    [a]: { identity: '1', updated: f.flags.now }, [b]: { identity: '2', updated: f.flags.now },
  } });
  await f.read();
  await f.service.pollAdl();
  const prev = await f.read();
  await f.send('rebalance-config', { bindingVersion: prev.bindingVersion, revision: prev.revision,
    config: { adl: true, pair: pairKey(pair), positionVersion: f.a.positionVersion } });
  assert.equal((await f.read()).adl?.enabled, true);
  await f.send('rebalance-config', { config: { indexTarget: true } });
  assert.equal((await f.read()).adl?.enabled, false);
  f.flags.now += 100;
  events.push({ id: '809', symbol: a, at: f.flags.now, created: f.flags.now, side: 'BUY', filled: '4' });
  f.a.positions.BINANCE = f.a.positionsBySymbol[a] = '-96';
  await f.service.pollAdl();
  await f.tick();
  assert.equal((await f.read()).adl?.incident?.status, 'review');
  assert.equal(f.orders.length, 2);
});

test('ADL 整腿清零时，双读显式零仓并验证保护单成交后的零仓才完成', async t => {
  const { f, hit } = await adlFixture(t);
  hit(false, 15);
  await f.service.pollAdl();
  await f.tick();
  const state = await f.read();
  assert.equal(state.adl?.incident?.status, 'done');
  assert.equal(state.adl?.enabled, false);
  assert.deepEqual(state.owned, flat());
  assert.equal(f.orders[2]?.orderType, 'LIMIT');
  assert.ok(Number(f.orders[2]?.price) > 0);
  assert.equal(f.orders[2]?.reduceOnly, true);
  assert.equal(f.orders[2]?.qty, '15');
});

test('ADL 超单笔市价限额自动拆批连续减仓，每批 L054 核实实仓且首单跨过 60 秒窗口仍完成', async t => {
  const pair = legacyKoruPair('BINANCE');
  const dir2 = mkdtempSync(join(tmpdir(), 'tp-crossex-adl-batch-'));
  const a2: Account = {
    uid: '42', at: 1_700_000_000_000, equity: '100000', available: '100000', initialMargin: '0',
    positions: flat(), openOrders: [], leverage: { GATE: '25', BINANCE: '20', OKX: '20' }, risks: {}, openBlocked: null,
  };
  const nowRef = { v: 1_700_000_000_000 };
  const trades = adlTrades(t, a2, nowRef);
  const orders2: Order[] = [];
  const events2: AdlOrder[] = [];
  const maxMarketRef = { v: '10', min: '1', step: '0.5', spreadAsk: '10.02', mark: '10', depthQty: '10000', secondPrice: '' };
  let rejectCode: string | null = null;
  let unknownAtBatch = 0;
  let killAtBatch = 0;
  let secondAdlAtBatch = 0;
  let openOrderAtBatch = 0;
  let replacePosAtBatch = 0;
  let delayMsAtBatch = 0;
  let batchSent = 0;
  let partialFillAtBatch = 0;
  let lagCount = 0;
  let adlAccountReads = 0;
  let svc2!: ReturnType<typeof openCrossEx>;
  const makeQuote = (venue: Venue, sym: string): Quote => {
    const bid = '10', ask = maxMarketRef.spreadAsk;
    const levels: [string, string][] = maxMarketRef.secondPrice
      ? [[bid, '2'], [maxMarketRef.secondPrice, '50']]
      : [[bid, maxMarketRef.depthQty]];
    const askLevels: [string, string][] = [[ask, maxMarketRef.depthQty]];
    return {
      venue, symbol: sym, at: nowRef.v, bid, ask, bids: levels, asks: askLevels,
      mark: maxMarketRef.mark, markAt: nowRef.v, capacity: null, capacityAt: nowRef.v, capacityError: null,
      funding: '0', nextFunding: nowRef.v + 90_000, ruleAt: nowRef.v, error: null,
      rule: { min: maxMarketRef.min, minNotional: '5', step: maxMarketRef.step, maxLimit: orders2.length >= 2 ? maxMarketRef.v : '50000',
        maxMarket: maxMarketRef.v, tick: '0.01', defaultLeverage: '5',
        tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    };
  };
  const adlSnap = async (): Promise<AdlSnapshot> => {
    adlAccountReads++;
    if (lagCount > 0) {
      lagCount--;
      return {
        account: await trades.read(),
        positions: {
          [pair.legA.symbol]: { ...trades.original[pair.legA.symbol], updated: nowRef.v - 10_000 },
          [pair.legB.symbol]: { ...trades.original[pair.legB.symbol], updated: nowRef.v },
        },
      };
    }
    return {
      account: await trades.read(),
      positions: {
        [pair.legA.symbol]: { ...trades.original[pair.legA.symbol], updated: nowRef.v },
        [pair.legB.symbol]: { identity: replacePosAtBatch && batchSent >= replacePosAtBatch ? 'replaced' : trades.original[pair.legB.symbol].identity, updated: nowRef.v },
      },
    };
  };
  const opts2: ServiceOptions = {
    dir: dir2, now: () => nowRef.v,
    async pause(ms) { nowRef.v += ms; },
    assertWriter() {},
    holdLocks: async () => ({ release() {} }),
    market: {
      async read(short) { return { gate: makeQuote('GATE', pair.legA.symbol), short: makeQuote(short, pair.legB.symbol) }; },
      async readPair(p) { return { gate: makeQuote(p.legA.venue, p.legA.symbol), short: makeQuote(p.legB.venue, p.legB.symbol) }; },
    },
    clientFactory: (_c, _f, guard) => ({
      adlAccount: adlSnap,
      adlOrders: async () => events2,
      adlDetail: async () => events2[0]!,
      adlRank: async symbol => ({ symbol, highest: false, exchange: '2', internal: '2' }),
      async account() { return trades.read(); },
      async history() { return { orders: orders2, trades: [] }; },
      async place(intent) {
        guard!();
        if (intent.text.startsWith('cx-reb-adl-')) {
          batchSent++;
          assert.equal(intent.orderType, 'LIMIT');
          assert.equal(intent.tif, 'IOC');
          assert.equal(intent.reduceOnly, true);
          assert.ok(Number(intent.price) > 0);
          if (rejectCode) throw new OrderRejected('当前合约或账户禁止市价委托，委托已拒绝', true, false, rejectCode);
          if (secondAdlAtBatch === batchSent) {
            events2.push({ id: '9999', symbol: pair.legB.symbol, side: 'BUY', created: nowRef.v, at: nowRef.v, filled: '1' });
            await svc2.pollAdl();
          }
          if (openOrderAtBatch === batchSent) a2.openOrders = [orders2[0]!];
          if (killAtBatch === batchSent) svc2.preemptInFlight();
          if (delayMsAtBatch && batchSent === 1) nowRef.v += delayMsAtBatch;
          const filled = partialFillAtBatch === batchSent ? '2' : intent.qty;
          const order: Order = {
            ...intent, id: String(orders2.length + 1), at: nowRef.v, terminal: true, filled,
            average: filled === '0' ? null : '10', status: filled === intent.qty ? 'FILLED' : 'CANCELLED',
          };
          orders2.push(order);
          trades.fill(order);
          if (unknownAtBatch === batchSent) throw new Error('timeout');
          return order.id;
        }
        const order: Order = {
          ...intent, id: String(orders2.length + 1), at: nowRef.v, terminal: true, filled: intent.qty,
          average: intent.price || '10', status: 'FILLED',
        };
        orders2.push(order);
        trades.fill(order);
        return order.id;
      },
      async lookup(intent) {
        const found = orders2.find(o => o.text === intent.text);
        if (!found) return null;
        // 模拟 Gate CrossEx 市价单回显参考价
        return found.orderType === 'MARKET' ? { ...found, price: '10.01' } : found;
      },
      async proveMissing() { throw new Error('unexpected proveMissing'); },
      async setLeverage() {},
    }),
  };
  svc2 = openCrossEx(opts2);
  t.after(() => { svc2.close(); rmSync(dir2, { recursive: true, force: true }); });
  const send2 = (op: Operation, params: object) => svc2.command(op, { ...params, confirm: true, requestId: randomUUID() }, subject);
  await send2('setup', { credentials, bindingVersion: (await svc2.state('BINANCE')).bindingVersion });
  const { previewId } = await svc2.preview({ ...plan, qty: '25', slice: '25' }, subject);
  await send2('start', { previewId });
  await svc2.tick();
  await svc2.pollAdl();
  const st0 = await svc2.state('BINANCE');
  await send2('rebalance-config', { bindingVersion: st0.bindingVersion, revision: st0.revision,
    config: { adl: true, pair: pairKey(pair), positionVersion: st0.account!.positionVersion } });
  // 首单准入 58s，拆 3 批：10 / 10 / 5（每批 L054 实仓核对）
  nowRef.v += 1000;
  events2.push({ id: '900', symbol: pair.legA.symbol, side: 'SELL', created: nowRef.v - 10, at: nowRef.v, filled: '25' });
  a2.positions.GATE = '0';
  nowRef.v += 58_000;
  await svc2.pollAdl();
  await svc2.tick();
  const st1 = await svc2.state('BINANCE');
  assert.equal(st1.adl?.incident?.status, 'done', JSON.stringify(st1.adl));
  assert.equal(st1.adl?.incident?.reduced, '25');
  assert.equal(st1.adl?.incident?.requested, '25');
  assert.equal(st1.adl?.incident?.batches, 3);
  assert.equal(st1.adl?.incident?.maxBatches, ADL_MAX_BATCHES);
  assert.deepEqual(orders2.slice(2).map(o => [o.orderType, o.reduceOnly, o.tif, o.qty]), [
    ['LIMIT', true, 'IOC', '10'],
    ['LIMIT', true, 'IOC', '10'],
    ['LIMIT', true, 'IOC', '5'],
  ]);
  assert.deepEqual(st1.owned, flat());
  assert.ok(adlAccountReads >= 5 && adlAccountReads <= 6, 'Path B 批间流水线减少重复核仓读: ' + adlAccountReads);

  // 场景 helper：新建独立实例运行失败注入
  const runScenario = async (name: string, setupFn: (ctx: {
    nowRef: { v: number }; maxMarketRef: typeof maxMarketRef;
    setReject: (c: string | null) => void; setUnknown: (b: number) => void;
    setKill: (b: number) => void; setSecondAdl: (b: number) => void;
    setOpenOrder: (b: number) => void; setReplace: (b: number) => void;
    setDelay: (ms: number) => void; setPartial: (b: number) => void;
    setZeroFill: (b: number) => void; setAsyncReject: (code: string | null) => void;
    setBeforeSendSpread: (on: boolean) => void; setPostFail: (on: boolean) => void;
    setBatch2Lag: (on: boolean) => void;
    handoff: () => Promise<void>;
    a: Account; events: AdlOrder[]; orders: Order[];
    restart: () => void; read: () => ReturnType<typeof svc2.state>;
    poll: () => Promise<void>; tick: (ms?: number) => Promise<void>;
    reconcile: () => Promise<void>; dir: string;
  }) => Promise<void>) => {
    const d = mkdtempSync(join(tmpdir(), 'tp-crossex-adl-' + name + '-'));
    const acct: Account = {
      uid: '42', at: 1_700_000_000_000, equity: '100000', available: '100000', initialMargin: '0',
      positions: flat(), openOrders: [], leverage: { GATE: '25', BINANCE: '20', OKX: '20' }, risks: {}, openBlocked: null,
    };
    const nr = { v: 1_700_000_000_000 };
    const trades = adlTrades(t, acct, nr);
    const mm = { v: '10', min: '1', step: '0.5', spreadAsk: '10.02', mark: '10', depthQty: '10000', secondPrice: '' };
    const ords: Order[] = [], evs: AdlOrder[] = [];
    let rej: string | null = null, unk = 0, kill = 0, snd = 0, oo = 0, rep = 0, dly = 0, part = 0, sent = 0;
    let zeroAt = 0, asyncRej: string | null = null, beforeSendSpread = false, postFail = false, batch2Lag = false;
    let lastShortQuote: Quote | undefined, adlReads = 0;
    let svc!: ReturnType<typeof openCrossEx>;
    const o: ServiceOptions = {
      dir: d, now: () => nr.v, async pause(ms) { nr.v += ms; }, assertWriter() {},
      holdLocks: async () => ({ release() {} }),
      market: {
        async read(short) {
          const mk = (v: Venue, s: string): Quote => ({
            venue: v, symbol: s, at: nr.v, bid: '10', ask: mm.spreadAsk,
            bids: mm.secondPrice ? [['10', mm.depthQty], [mm.secondPrice, '50']] : [['10', mm.depthQty]],
            asks: mm.secondPrice ? [['10.02', mm.depthQty], [mm.secondPrice, '50']] : [[mm.spreadAsk, mm.depthQty]], mark: mm.mark, markAt: nr.v,
            capacity: null, capacityAt: nr.v, capacityError: null, funding: '0', nextFunding: nr.v + 90_000,
            ruleAt: nr.v, error: null,
            rule: { min: mm.min, minNotional: '5', step: mm.step, maxLimit: ords.length >= 2 ? mm.v : '50000', maxMarket: mm.v,
              tick: '0.01', defaultLeverage: '5',
              tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
          });
          return { gate: mk('GATE', pair.legA.symbol), short: mk(short, pair.legB.symbol) };
        },
        async readPair(p) {
          const mk = (v: Venue, s: string): Quote => ({
            venue: v, symbol: s, at: nr.v, bid: '10', ask: mm.spreadAsk,
            bids: mm.secondPrice ? [['10', mm.depthQty], [mm.secondPrice, '50']] : [['10', mm.depthQty]],
            asks: mm.secondPrice ? [['10.02', mm.depthQty], [mm.secondPrice, '50']] : [[mm.spreadAsk, mm.depthQty]], mark: mm.mark, markAt: nr.v,
            capacity: null, capacityAt: nr.v, capacityError: null, funding: '0', nextFunding: nr.v + 90_000,
            ruleAt: nr.v, error: null,
            rule: { min: mm.min, minNotional: '5', step: mm.step, maxLimit: ords.length >= 2 ? mm.v : '50000', maxMarket: mm.v,
              tick: '0.01', defaultLeverage: '5',
              tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
          });
          const shortQ = mk(p.legB.venue, p.legB.symbol);
          lastShortQuote = shortQ;
          return { gate: mk(p.legA.venue, p.legA.symbol), short: shortQ };
        },
      },
      clientFactory: (_c, _f, guard) => ({
        adlAccount: async () => {
          adlReads++;
          if (postFail && sent >= 1) throw new Error('post read failed');
          const staleLegB = batch2Lag && sent >= 1 && adlReads >= 3;
          return {
            account: await trades.read(),
            positions: {
              [pair.legA.symbol]: { ...trades.original[pair.legA.symbol], updated: nr.v },
              [pair.legB.symbol]: { identity: rep && sent >= rep ? 'replaced' : trades.original[pair.legB.symbol].identity, updated: staleLegB ? nr.v - 500 : nr.v },
            },
          };
        },
        adlOrders: async () => evs,
        adlDetail: async () => evs[0]!,
        adlRank: async symbol => ({ symbol, highest: false, exchange: '2', internal: '2' }),
        async account() { return trades.read(); },
        async history() { return { orders: ords, trades: [] }; },
        async place(intent) {
          if (beforeSendSpread && intent.text.startsWith('cx-reb-adl-') && lastShortQuote) {
            lastShortQuote.ask = '10.2';
            lastShortQuote.asks = [['10.2', '10000']];
            try { guard!(); }
            catch { throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出'); }
          }
          guard!();
          if (intent.text.startsWith('cx-reb-adl-')) {
            sent++;
            assert.equal(intent.orderType, 'LIMIT');
            assert.ok(Number(intent.price) > 0);
            assert.equal(intent.reduceOnly, true);
            if (rej) throw new OrderRejected('当前合约或账户禁止市价委托，委托已拒绝', true, false, rej);
            if (snd === sent) {
              evs.push({ id: '9998', symbol: pair.legB.symbol, side: 'BUY', created: nr.v, at: nr.v, filled: '1' });
              await svc.pollAdl();
            }
            if (oo === sent) acct.openOrders = [ords[0]!];
            if (kill === sent) svc.preemptInFlight();
            if (dly && sent === 1) nr.v += dly;
            const filled = (zeroAt === sent || asyncRej) ? '0' : part === sent ? '2' : intent.qty;
            const order: Order = {
              ...intent, id: String(ords.length + 1), at: nr.v, terminal: true, filled,
              average: filled === '0' ? null : '10',
              status: asyncRej ? 'REJECT' : filled === intent.qty ? 'FILLED' : 'CANCELLED',
              ...(asyncRej ? { rejectionCode: asyncRej } : {}),
            };
            ords.push(order);
            trades.fill(order);
            if (unk === sent) throw new Error('timeout');
            return order.id;
          }
          const order: Order = {
            ...intent, id: String(ords.length + 1), at: nr.v, terminal: true, filled: intent.qty,
            average: intent.price || '10', status: 'FILLED',
          };
          ords.push(order);
          trades.fill(order);
          return order.id;
        },
        async lookup(intent) {
          const found = ords.find(x => x.text === intent.text);
          if (!found) return null;
          return found.orderType === 'MARKET' ? { ...found, price: '10.01' } : found;
        },
        async proveMissing() { throw new Error('unexpected proveMissing'); },
        async setLeverage() {},
      }),
    };
    svc = openCrossEx(o);
    t.after(() => { svc.close(); rmSync(d, { recursive: true, force: true }); });
    const sndCmd = (op: Operation, params: object) => svc.command(op, { ...params, confirm: true, requestId: randomUUID() }, subject);
    await sndCmd('setup', { credentials, bindingVersion: (await svc.state('BINANCE')).bindingVersion });
    const { previewId: pid } = await svc.preview({ ...plan, qty: '25', slice: '25' }, subject);
    await sndCmd('start', { previewId: pid });
    await svc.tick();
    await svc.pollAdl();
    const s0 = await svc.state('BINANCE');
    await sndCmd('rebalance-config', { bindingVersion: s0.bindingVersion, revision: s0.revision,
      config: { adl: true, pair: pairKey(pair), positionVersion: s0.account!.positionVersion } });
    await setupFn({
      nowRef: nr, maxMarketRef: mm, a: acct, events: evs, orders: ords, dir: d,
      setReject: c => { rej = c; }, setUnknown: n => { unk = n; }, setKill: n => { kill = n; },
      setSecondAdl: n => { snd = n; }, setOpenOrder: n => { oo = n; }, setReplace: n => { rep = n; },
      setDelay: ms => { dly = ms; }, setPartial: n => { part = n; },
      setZeroFill: n => { zeroAt = n; }, setAsyncReject: c => { asyncRej = c; },
      setBeforeSendSpread: on => { beforeSendSpread = on; }, setPostFail: on => { postFail = on; },
      setBatch2Lag: on => { batch2Lag = on; },
      handoff: async () => {
        const cur = await svc.state('BINANCE');
        await sndCmd('control', { action: 'handoff-conflict', jobId: 'rebalance',
          pendingText: cur.rebalance!.pending!.clientOrderId, uid: '42', revision: cur.revision });
      },
      restart: () => { svc.close(); svc = openCrossEx(o); },
      read: () => svc.state('BINANCE'),
      poll: () => svc.pollAdl(),
      tick: async (ms = 0) => { nr.v += ms; await svc.tick(); },
      reconcile: async () => { await sndCmd('control', { action: 'reconcile-rebalance', jobId: 'rebalance' }); },
    });
  };

  // 1) maxMarket=0 与 RISK_CHECK_MARKET_FORBIDDEN 均 fail-closed，绝不发限价单
  await runScenario('no-maxmarket', async ctx => {
    ctx.maxMarketRef.v = '0';
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '901', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '10' });
    ctx.a.positions.GATE = '15';
    await ctx.poll();
    await ctx.tick();
    const s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'unsupported');
    assert.equal(s.adl?.enabled, false);
    assert.equal(ctx.orders.length, 2);
  });
  await runScenario('market-forbidden', async ctx => {
    ctx.setReject('RISK_CHECK_MARKET_FORBIDDEN');
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '902', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '10' });
    ctx.a.positions.GATE = '15';
    await ctx.poll();
    await ctx.tick();
    const s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'unsupported');
    assert.equal(s.adl?.enabled, false);
    assert.equal(ctx.orders.length, 2);
  });

  // 2) 点差 / 偏离标记价 / 深度冲击：连续耗尽恢复预算（20 次）才硬停，且保持原熔断原因
  for (const kind of ['spread', 'mark-dev', 'depth'] as const) {
    await runScenario(kind, async ctx => {
      if (kind === 'spread') ctx.maxMarketRef.spreadAsk = '10.2';
      if (kind === 'mark-dev') { ctx.maxMarketRef.mark = '10.2'; ctx.maxMarketRef.spreadAsk = '10.02'; }
      if (kind === 'depth') { ctx.maxMarketRef.depthQty = '0.5'; ctx.maxMarketRef.secondPrice = '10.1'; }
      ctx.nowRef.v += 1000;
      ctx.events.push({ id: '903', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '10' });
      ctx.a.positions.GATE = '15';
      await ctx.poll();
      await ctx.tick();
      let s = await ctx.read();
      assert.equal(s.adl?.incident?.status, 'checking', kind);
      assert.equal(s.adl?.enabled, true, kind);
      assert.equal(s.adl?.incident?.phase, 'waiting-book', kind);
      for (let i = 0; i < ADL_MAX_TRANSIENT_RETRIES + 2; i++) {
        const cur = await ctx.read();
        if (cur.adl?.incident?.status !== 'checking') break;
        const wait = Math.max(0, (cur.adl.incident.nextRetryAt ?? ctx.nowRef.v) - ctx.nowRef.v);
        await ctx.tick(wait);
      }
      s = await ctx.read();
      assert.equal(s.adl?.incident?.status, 'review', kind);
      assert.equal(s.adl?.incident?.stopReason, kind, kind);
      assert.equal(s.adl?.enabled, false, kind);
      assert.equal(ctx.orders.length, 2, kind);
    });
  }

  // 3) 达最大批数（maxLimit=0.125, min=0.125, step=0.125, filled=13 -> 停在 100 批 = 12.5）
  await runScenario('max-batches', async ctx => {
    ctx.maxMarketRef.v = '0.125';
    ctx.maxMarketRef.min = '0.125';
    ctx.maxMarketRef.step = '0.125';
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '904', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '13' });
    ctx.a.positions.GATE = '12';
    await ctx.poll();
    await ctx.tick();
    const s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'max-batches');
    assert.equal(s.adl?.incident?.batches, ADL_MAX_BATCHES);
    assert.equal(s.adl?.incident?.reduced, '12.5');
    assert.equal(ctx.orders.length, 2 + ADL_MAX_BATCHES);
    assert.equal(s.adl?.enabled, false);
  });

  // 4) 第 2 批前超时 / 部分成交续批 / 双侧二次 ADL / 外部挂单 / 换仓 / 急停
  await runScenario('timeout', async ctx => {
    ctx.setDelay(ADL_MAX_TOTAL_MS + 1000);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '905', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '25' });
    ctx.a.positions.GATE = '0';
    await ctx.poll();
    await ctx.tick();
    const s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'timeout');
    assert.equal(s.adl?.incident?.reduced, '10');
    assert.equal(s.adl?.incident?.batches, 1);
    assert.equal(ctx.orders.length, 3);
  });
  await runScenario('partial', async ctx => {
    ctx.setPartial(1);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '906', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '25' });
    ctx.a.positions.GATE = '0';
    await ctx.poll();
    await ctx.tick();
    let s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'checking');
    assert.equal(s.adl?.incident?.reduced, '2');
    assert.equal(s.adl?.incident?.batches, 1);
    await ctx.tick(500);
    s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'done');
    assert.equal(s.adl?.incident?.reduced, '25');
    assert.equal(s.adl?.incident?.batches, 4);
    assert.equal(ctx.orders.length, 6);
  });
  for (const kind of ['second-adl', 'open-order', 'replace', 'kill'] as const) {
    await runScenario(kind, async ctx => {
      if (kind === 'second-adl') ctx.setSecondAdl(1);
      if (kind === 'open-order') ctx.setOpenOrder(1);
      if (kind === 'replace') ctx.setReplace(1);
      if (kind === 'kill') ctx.setKill(1);
      ctx.nowRef.v += 1000;
      ctx.events.push({ id: '907', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '25' });
      ctx.a.positions.GATE = '0';
      await ctx.poll();
      await ctx.tick();
      const s = await ctx.read();
      assert.equal(s.adl?.enabled, false, kind);
      assert.equal(ctx.orders.length, 3, kind);
      assert.notEqual(s.adl?.incident?.status, 'done', kind);
      assert.equal(s.adl?.incident?.reduced, '10', kind);
      assert.equal(s.adl?.incident?.batches, 1, kind);
      assert.doesNotMatch(s.adl?.incident?.message ?? '', /正在复核双腿实仓/, kind);
      if (kind === 'second-adl') {
        assert.match(s.adl?.incident?.message ?? '', /双侧 ADL/, kind);
        assert.equal(s.adl?.incident?.stopReason, 'double-adl', kind);
      } else {
        assert.equal(s.adl?.incident?.stopReason, kind === 'kill' ? 'manual-reconcile' : 'conflict', kind);
      }
    });
  }

  // 4b) 零成交自动续批、异步 RISK_CHECK_MARKET_FORBIDDEN、临发前盘口突变重试、post 核仓失败撤权、第 2 批 updated 回退硬停、端到端防碎、120s 冲突交接清 currentBatchQty
  await runScenario('zero-fill', async ctx => {
    ctx.setZeroFill(1);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '910', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '25' });
    ctx.a.positions.GATE = '0';
    await ctx.poll();
    await ctx.tick();
    let s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'checking');
    assert.equal(s.adl?.incident?.reduced, '0');
    assert.equal(s.adl?.incident?.batches, 1);
    await ctx.tick(1000);
    s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'done');
    assert.equal(s.adl?.incident?.reduced, '25');
    assert.equal(s.adl?.incident?.batches, 4);
    assert.equal(ctx.orders.length, 6);
  });
  await runScenario('async-reject-forbidden', async ctx => {
    ctx.setAsyncReject('RISK_CHECK_MARKET_FORBIDDEN');
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '911', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '10' });
    ctx.a.positions.GATE = '15';
    await ctx.poll();
    await ctx.tick();
    const s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'unsupported');
    assert.match(s.adl?.incident?.message ?? '', /已停批请人工核对/);
    assert.equal(s.adl?.enabled, false);
    assert.equal(ctx.orders.length, 3);
  });
  await runScenario('before-send-spread', async ctx => {
    ctx.setBeforeSendSpread(true);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '912', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '10' });
    ctx.a.positions.GATE = '15';
    await ctx.poll();
    await ctx.tick();
    // 第一次临发点差突变 -> 撤销未发意图并保留授权短退避，恢复正常后自动发单完成。
    let s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'checking');
    assert.equal(s.adl?.enabled, true);
    assert.equal(ctx.orders.length, 2);
    ctx.setBeforeSendSpread(false);
    await ctx.tick(1000);
    s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'done', JSON.stringify(s.adl?.incident));
    assert.equal(s.adl?.incident?.reduced, '10');
    assert.equal(ctx.orders.length, 3);
  });
  await runScenario('post-check-fail', async ctx => {
    ctx.setPostFail(true);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '913', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '25' });
    ctx.a.positions.GATE = '0';
    await ctx.poll();
    await ctx.tick();
    const s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'conflict');
    assert.doesNotMatch(s.adl?.incident?.message ?? '', /正在复核双腿实仓/);
    assert.equal(s.adl?.enabled, false);
    assert.equal(ctx.orders.length, 3);
  });
  await runScenario('batch2-lag-no-retry', async ctx => {
    ctx.setBatch2Lag(true);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '914', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '25' });
    ctx.a.positions.GATE = '0';
    await ctx.poll();
    await ctx.tick();
    const s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.reduced, '10');
    assert.equal(s.adl?.incident?.batches, 1);
    assert.equal(s.adl?.enabled, false);
    assert.equal(ctx.orders.length, 3);
  });
  await runScenario('anti-dust-e2e', async ctx => {
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '915', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '10.5' });
    ctx.a.positions.GATE = '14.5';
    await ctx.poll();
    await ctx.tick();
    const s = await ctx.read();
    assert.equal(s.adl?.incident?.status, 'done');
    assert.equal(s.adl?.incident?.batches, 2);
    assert.deepEqual(ctx.orders.slice(2).map(o => o.qty), ['9.5', '1']);
  });
  await runScenario('handoff-conflict', async ctx => {
    ctx.setUnknown(1);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '916', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '10' });
    ctx.a.positions.GATE = '15';
    await ctx.poll();
    await ctx.tick();
    const db = new DatabaseSync(join(ctx.dir, 'crossex-koru.sqlite'));
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
    raw.rebalance!.pending!.conflict = true;
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
    db.close();
    ctx.a.positions = flat();
    ctx.restart();
    ctx.nowRef.v += 125_000;
    await ctx.handoff();
    const after = await ctx.read();
    assert.equal(after.adl?.incident?.status, 'done');
    assert.equal(after.adl?.incident?.currentBatchQty, undefined);
    assert.equal(after.adl?.enabled, false);
  });

  // 4c) 非 USDT 计价币缺汇率时 adlReduction fail-closed 报 stale-mark
  {
    const hlPair = {
      id: 'hl-test',
      legA: { venue: 'GATE' as const, symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' as const },
      legB: { venue: 'HYPERLIQUID' as const, symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'SHORT' as const },
      ratioMode: 'qty' as const, ratio: '1',
    };
    const tNow = Date.now();
    const mk = (leg: { venue: Venue; symbol: string; side: 'LONG' | 'SHORT' }, mark: string): Quote => ({
      ...leg, at: tNow, markAt: tNow, ruleAt: tNow, mark, bid: mark, ask: String(Number(mark) + 1),
      bids: [[mark, '10']], asks: [[String(Number(mark) + 1), '10']], error: null,
      capacity: null, capacityError: null, capacityAt: 0, funding: null, nextFunding: null,
      rule: { min: '0.1', step: '0.1', tick: '0.01', maxLimit: '50', maxMarket: '20', defaultLeverage: '5', tiers: [], minNotional: '5' },
    });
    const st = (aQty: string, bQty: string): Ledger => ({
      ...emptyEvidence(), binding: null, bindingVersion: 'fixture', notice: null, leverage: null, job: null, inBatch: false,
      pendingAt: null, owned: flat(), ownedBySymbol: { [hlPair.legA.symbol]: aQty, [hlPair.legB.symbol]: bQty },
    });
    const acct: Account = { uid: '5', at: tNow, positions: flat(), openOrders: [], leverage: flat(), equity: '10',
      available: '10', initialMargin: '0', risks: {}, openBlocked: null };
    assert.throws(() => adlReduction(hlPair, st('5', '-5'), st('3', '-5'),
      { id: '917', symbol: hlPair.legA.symbol, side: 'SELL', filled: '2', created: tNow, at: tNow },
      acct, { gate: mk(hlPair.legA, '2000'), short: mk(hlPair.legB, '2000') }, { read: async () => { throw new Error('unused'); } }, tNow, false),
    /汇率/);
  }

  // 5) 第 2 批回执丢失 + 短时重启（<=30s）：核清第 2 批后自动续发第 3 批至 done，禁止查无归档
  await runScenario('batch2-unknown-restart', async ctx => {
    ctx.setUnknown(2);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '908', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '25' });
    ctx.a.positions.GATE = '0';
    await ctx.poll();
    await ctx.tick();
    const pendingState = await ctx.read();
    assert.equal(pendingState.adl?.incident?.status, 'pending');
    assert.equal(pendingState.adl?.incident?.reduced, '10');
    assert.equal(pendingState.adl?.incident?.batches, 1);
    assert.equal(pendingState.adl?.incident?.currentBatchQty, '10');
    assert.equal(ctx.orders.length, 4);
    const db = new DatabaseSync(join(ctx.dir, 'crossex-koru.sqlite'));
    const rawLedger = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
    db.close();
    assert.equal(rebalanceAbsentAfter(rawLedger), null);
    ctx.restart();
    await ctx.tick(3000);
    await ctx.poll();
    const after = await ctx.read();
    assert.equal(after.rebalance?.pending, null);
    assert.equal(after.adl?.incident?.status, 'done');
    assert.equal(after.adl?.incident?.reduced, '25');
    assert.equal(after.adl?.incident?.batches, 3);
    assert.equal(ctx.orders.length, 5);
  });
  // 5b) 超时重启（>30s）：只按原号核清第 2 批并转人工，绝不自动续发第 3 批
  await runScenario('batch2-unknown-long-restart', async ctx => {
    ctx.setUnknown(2);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '918', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '25' });
    ctx.a.positions.GATE = '0';
    await ctx.poll();
    await ctx.tick();
    ctx.nowRef.v += ADL_RESTART_MAX_GAP_MS + 1000;
    ctx.restart();
    await ctx.tick(3000);
    const after = await ctx.read();
    assert.equal(after.adl?.enabled, false);
    assert.equal(after.rebalance?.pending, null);
    assert.equal(after.adl?.incident?.status, 'review');
    assert.equal(after.adl?.incident?.reduced, '20');
    assert.equal(after.adl?.incident?.batches, 2);
    assert.equal(after.adl?.incident?.stopReason, 'restart-limit');
    assert.equal(ctx.orders.length, 4);
  });

  // 6) 兼容旧 SQLite 账本（缺 adlBatch / orderType / batchesDone 字段）重启核清
  await runScenario('legacy-ledger', async ctx => {
    ctx.setUnknown(1);
    ctx.nowRef.v += 1000;
    ctx.events.push({ id: '909', symbol: pair.legA.symbol, side: 'SELL', created: ctx.nowRef.v - 10, at: ctx.nowRef.v, filled: '10' });
    ctx.a.positions.GATE = '15';
    await ctx.poll();
    await ctx.tick();
    const db = new DatabaseSync(join(ctx.dir, 'crossex-koru.sqlite'));
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
    delete raw.rebalance!.pending!.adlBatch;
    delete raw.adl!.batchesDone;
    delete raw.adl!.reducedTotal;
    delete raw.adl!.incident!.orderType;
    delete raw.adl!.incident!.batches;
    delete raw.adl!.incident!.maxBatches;
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
    db.close();
    ctx.restart();
    await ctx.reconcile();
    const after = await ctx.read();
    assert.equal(after.rebalance?.pending, null);
    assert.equal(after.adl?.incident?.status, 'review');
    assert.equal(after.adl?.incident?.reduced, '10');
    assert.equal(after.adl?.incident?.batches, 1);
    assert.equal(after.adl?.enabled, false);
  });
});

test('ADL 高韧性改造：瞬时抖动恢复、自适应缩批防碎、全批次 L054 滞后、零/部成上限、pending 快查续跑、同侧合并、重启矩阵与双侧硬停', async t => {
  const pair = legacyKoruPair('BINANCE');
  const aSym = pair.legA.symbol, bSym = pair.legB.symbol;
  async function mkResilient(name: string, opts: { autoResume?: boolean } = {}) {
    const notices = new Map<string, string>();
    const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-adl-res-' + name + '-'));
    const acct: Account = {
      uid: '42', at: 1_700_000_000_000, equity: '100000', available: '100000', initialMargin: '0',
      positions: flat(), openOrders: [], leverage: { GATE: '25', BINANCE: '20', OKX: '20' }, risks: {}, openBlocked: null,
    };
    const nr = { v: 1_700_000_000_000 };
    const trades = adlTrades(t, acct, nr);
    const orders: Order[] = [];
    const events: AdlOrder[] = [];
    const q = { bid: '10', ask: '10.02', mark: '10', markAtDelta: 0, gateMarkAtDelta: 0, depthQty: '10000',
      secondPrice: '', min: '1', step: '0.5', maxMarket: '10', bookUnavailable: false, marketAtDelta: 0 };
    const hooks = {
      adlDetailErr: null as Error | null,
      adlDetailErrLeft: 0,
      adlOrdersErr: null as Error | null,
      adlOrdersErrLeft: 0,
      adlAccountErr: null as Error | null,
      adlAccountErrLeft: 0,
      staleLegA: false,
      staleLegALeft: 0,
      hitUpdated: 0,
      lagLegBAt: 0,
      lagLegBLeft: 0,
      lagLegBPrevQty: null as string | null,
      lagLegBPrevTime: 0,
      lastSnapAt: 0,
      delayBeforeGuard: 0,
      unknownOnce: false,
      unknownBatch: 0,
      detailHook: undefined as ((id: string) => Promise<void>) | undefined,
      snapshotHook: undefined as (() => Promise<void>) | undefined,
      replaced: false,
      unknownLeft: 0,
      lookupNotReadyLeft: 0,
      forceConflictOnLookup: false,
      partialFill: '' as string,
      partialLeft: 0,
      zeroFillLeft: 0,
      onBatch1Placed: null as (() => Promise<void> | void) | null,
      onBatch1Pending: null as (() => Promise<void> | void) | null,
      doubleReadFast: false,
      doubleReadFastLeft: 0,
      batchSent: 0,
      lookupCount: 0,
    };
    let svc!: ReturnType<typeof openCrossEx>;
    const makeQ = (v: Venue, s: string): Quote => {
      const levels: [string, string][] = q.secondPrice
        ? [[q.bid, q.depthQty], [q.secondPrice, '50']]
        : [[q.bid, q.depthQty]];
      const askLevels: [string, string][] = q.secondPrice
        ? [[q.ask, q.depthQty], [q.secondPrice, '50']]
        : [[q.ask, q.depthQty]];
      return {
        venue: v, symbol: s, at: nr.v - q.marketAtDelta, bid: q.bid, ask: q.ask,
        bids: levels, asks: askLevels, mark: q.mark,
        markAt: nr.v - (v === 'GATE' ? q.gateMarkAtDelta : q.markAtDelta),
        capacity: null, capacityAt: nr.v, capacityError: null, funding: '0', nextFunding: nr.v + 90_000,
        ruleAt: nr.v, error: null, ...(q.bookUnavailable ? { bookUnavailable: true as const } : {}),
        rule: { min: q.min, minNotional: '5', step: q.step, maxLimit: orders.length >= 2 ? q.maxMarket : '50000', maxMarket: q.maxMarket,
          tick: '0.01', defaultLeverage: '5',
          tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
      };
    };
    const svcOpts: ServiceOptions = {
      dir, now: () => nr.v, async pause(ms) { nr.v += ms; }, assertWriter() {}, autoResume: opts.autoResume,
      notifyOnce(key, text) { if (!notices.has(key)) notices.set(key, text); },
      holdLocks: async () => ({ release() {} }),
      market: {
        async read(short) { return { gate: makeQ('GATE', aSym), short: makeQ(short, bSym) }; },
        async readPair(p) { return { gate: makeQ(p.legA.venue, p.legA.symbol), short: makeQ(p.legB.venue, p.legB.symbol) }; },
      },
      clientFactory: (_c, _f, guard) => ({
        async adlAccount(): Promise<AdlSnapshot> {
          await hooks.snapshotHook?.();
          if (hooks.adlAccountErr && hooks.adlAccountErrLeft > 0) {
            hooks.adlAccountErrLeft--;
            throw hooks.adlAccountErr;
          }
          if (hooks.doubleReadFast && hooks.doubleReadFastLeft > 0) {
            hooks.doubleReadFastLeft--;
            return {
              account: await trades.read(structuredClone({ ...acct, at: hooks.lastSnapAt || nr.v })),
              positions: { [aSym]: { identity: trades.original[aSym].identity, updated: nr.v }, [bSym]: { identity: trades.original[bSym].identity, updated: nr.v } },
            };
          }
          const clone = structuredClone({ ...acct, at: nr.v });
          let legAUpd = hooks.hitUpdated || trades.rows.GATE?.updated || nr.v;
          let legBUpd = trades.rows.BINANCE?.updated ?? nr.v;
          if (hooks.staleLegA && hooks.staleLegALeft > 0) {
            hooks.staleLegALeft--;
            const priorEv = events[0];
            legAUpd = priorEv ? priorEv.at - 100 : nr.v - 100;
            clone.positions.GATE = '25';
          }
          if (hooks.lagLegBAt > 0 && hooks.batchSent >= hooks.lagLegBAt && hooks.lagLegBLeft > 0) {
            hooks.lagLegBLeft--;
            legBUpd = hooks.lagLegBPrevTime;
            if (hooks.lagLegBPrevQty !== null) clone.positions.BINANCE = hooks.lagLegBPrevQty;
          }
          hooks.lastSnapAt = nr.v;
          return { account: await trades.read(clone), positions: {
            [aSym]: { identity: hooks.replaced ? '3' : trades.original[aSym].identity, updated: legAUpd },
            [bSym]: { identity: trades.original[bSym].identity, updated: legBUpd },
          } };
        },
        async adlOrders() {
          if (hooks.adlOrdersErr && hooks.adlOrdersErrLeft > 0) {
            hooks.adlOrdersErrLeft--;
            throw hooks.adlOrdersErr;
          }
          return events;
        },
        async adlDetail(id) {
          await hooks.detailHook?.(id);
          if (hooks.adlDetailErr && hooks.adlDetailErrLeft > 0) {
            hooks.adlDetailErrLeft--;
            throw hooks.adlDetailErr;
          }
          const found = events.find(e => e.id === id);
          if (!found) throw new Error('missing adl detail ' + id);
          return found;
        },
        async adlRank(symbol) { return { symbol, highest: false, exchange: '2', internal: '2' }; },
        async account() { return trades.read(); },
        async history() {
          return {
            orders: hooks.lookupNotReadyLeft > 0
              ? orders.map((o, i) => i === orders.length - 1 && o.text.startsWith('cx-reb-adl-')
                ? { ...o, terminal: false, filled: '0', average: null, status: 'OPEN' } : o)
              : orders,
            trades: [],
          };
        },
        async place(intent) {
          if (hooks.delayBeforeGuard && intent.text.startsWith('cx-reb-adl-')) {
            nr.v += hooks.delayBeforeGuard;
            hooks.delayBeforeGuard = 0;
            try { guard!(); }
            catch { throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出'); }
          } else guard!();
          if (intent.text.startsWith('cx-reb-adl-')) {
            hooks.batchSent++;
            assert.equal(intent.orderType, 'LIMIT');
            assert.equal(intent.reduceOnly, true);
            assert.ok(Number(intent.price) > 0);
            const prevB = acct.positions.BINANCE;
            let filled = intent.qty;
            if (hooks.zeroFillLeft > 0) { hooks.zeroFillLeft--; filled = '0'; }
            else if (hooks.partialLeft > 0) { hooks.partialLeft--; filled = hooks.partialFill || '2'; }
            const order: Order = {
              ...intent, id: String(orders.length + 1), at: nr.v, terminal: true, filled,
              average: filled === '0' ? null : '10', status: filled === intent.qty ? 'FILLED' : 'CANCELLED',
            };
            orders.push(order);
            if (hooks.batchSent === 1 && hooks.onBatch1Placed) {
              const fn = hooks.onBatch1Placed; hooks.onBatch1Placed = null; await fn();
            }
            if (hooks.lagLegBAt === hooks.batchSent) {
              hooks.lagLegBPrevQty = prevB;
              hooks.lagLegBPrevTime = hooks.lastSnapAt;
              nr.v += 10;
              order.at = nr.v;
            }
            trades.fill(order);
            if (hooks.unknownOnce || hooks.unknownLeft > 0 || hooks.unknownBatch === hooks.batchSent) {
              hooks.unknownOnce = false;
              if (hooks.unknownLeft > 0) hooks.unknownLeft--;
              if (hooks.batchSent === 1 && hooks.onBatch1Pending) {
                const fn = hooks.onBatch1Pending; hooks.onBatch1Pending = null; await fn();
              }
              throw new Error('timeout');
            }
            return order.id;
          }
          const order: Order = { ...intent, id: String(orders.length + 1), at: nr.v, terminal: true, filled: intent.qty, average: intent.price || '10', status: 'FILLED' };
          orders.push(order);
          trades.fill(order);
          return order.id;
        },
        async lookup(intent) {
          hooks.lookupCount++;
          const found = orders.find(o => o.text === intent.text);
          if (!found) return null;
          if (hooks.forceConflictOnLookup) return { ...found, qty: '999' };
          if (hooks.lookupNotReadyLeft > 0) {
            hooks.lookupNotReadyLeft--;
            return { ...found, terminal: false, filled: '0', average: null, status: 'OPEN' };
          }
          return found.orderType === 'MARKET' ? { ...found, price: '10.01' } : found;
        },
        async proveMissing() { throw new Error('unexpected proveMissing'); },
        async setLeverage() {},
      }),
    };
    svc = openCrossEx(svcOpts);
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
    const cmd = (op: Operation, params: object) => svc.command(op, { ...params, confirm: true, requestId: randomUUID() }, subject);
    await cmd('setup', { credentials, bindingVersion: (await svc.state('BINANCE')).bindingVersion });
    const { previewId } = await svc.preview({ ...plan, qty: '25', slice: '25' }, subject);
    await cmd('start', { previewId });
    await svc.tick();
    await svc.pollAdl();
    const s0 = await svc.state('BINANCE');
    await cmd('rebalance-config', { bindingVersion: s0.bindingVersion, revision: s0.revision,
      config: { adl: true, pair: pairKey(pair), positionVersion: s0.account!.positionVersion } });
    const pushAdl = (id: string, filled: number, legB = false) => {
      nr.v += 1000;
      events.push({ id, symbol: legB ? bSym : aSym, side: legB ? 'BUY' : 'SELL', created: nr.v - 10, at: nr.v, filled: String(filled) });
      const lv = legB ? 'BINANCE' : 'GATE';
      const before = acct.positions[lv];
      acct.positions[lv] = String(Number(before) + (legB ? filled : -filled));
      trades.update(lv, before, acct.positions[lv], nr.v);
    };
    const drive = async (maxSteps = 45, stepMs = 500) => {
      for (let i = 0; i < maxSteps; i++) {
        const st = await svc.state('BINANCE');
        if (st.adl?.incident?.status === 'done' || st.adl?.incident?.status === 'review') return st;
        nr.v += stepMs;
        await svc.tick();
      }
      return svc.state('BINANCE');
    };
    return { dir, nr, q, hooks, acct, orders, events, pushAdl, drive, cmd, notices,
      read: () => svc.state('BINANCE'),
      poll: () => svc.pollAdl(),
      tick: async (ms = 0) => { nr.v += ms; await svc.tick(); },
      restart: (nextAutoResume?: boolean) => {
        svc.close();
        svc = openCrossEx({ ...svcOpts, ...(nextAutoResume !== undefined ? { autoResume: nextAutoResume } : {}) });
      },
      kill: () => svc.preemptInFlight(),
    };
  }

  for (const restart of [false, true]) {
    const x = await mkResilient('reverse-age-' + restart);
    x.pushAdl('older', 3);
    const older = x.events.pop()!;
    x.nr.v += 88_900;
    x.pushAdl('newer', 4);
    await x.poll();
    x.events.push(older);
    await x.poll();
    assert.equal((await x.read()).adl?.incident?.at, older.at);
    if (restart) {
      x.nr.v += 101;
      x.restart();
      const boot = (await x.read()).adl!;
      assert.equal(boot.enabled, false);
      assert.equal(boot.incident?.stopReason, 'timeout');
      assert.match(boot.incident!.message, /重启后已超出 ADL 首单/);
    }
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.enabled, false);
    assert.equal(s.adl?.incident?.stopReason, 'timeout');
    assert.equal(x.hooks.batchSent, 0);
  }
  for (const maxMarket of ['10', '4', 'delayed']) {
    const x = await mkResilient('post-over-window-' + maxMarket);
    if (maxMarket === 'delayed') x.hooks.delayBeforeGuard = 100;
    else x.q.maxMarket = maxMarket;
    x.pushAdl('older', 3);
    const older = x.events.pop()!;
    // P2-4 合并提交后直接复用本轮双读快照，省去额外 160ms 重读，故基准偏移调整 +160ms 以保持在 89_900ms 压线测试 90s 窗
    x.nr.v += 88_740;
    x.pushAdl('newer', 4);
    await x.poll();
    x.events.push(older);
    await x.poll();
    x.hooks.onBatch1Placed = () => { x.nr.v += 200; };
    await x.tick();
    const s = await x.drive();
    if (maxMarket === 'delayed') {
      assert.equal(x.hooks.delayBeforeGuard, 0);
      assert.equal(x.nr.v - older.at, 90_000);
      assert.equal(x.hooks.batchSent, 0);
      assert.equal(s.rebalance?.pending, null);
      assert.equal(s.adl?.incident?.stopReason, 'timeout');
      assert.equal(s.adl?.enabled, false);
      continue;
    }
    assert.equal(x.orders[2]!.at - older.at, 89_900);
    assert.ok(x.nr.v - older.at >= 90_100);
    assert.equal(s.adl?.incident?.status, 'done');
    assert.deepEqual(x.orders.slice(2).map(o => o.qty), maxMarket === '10' ? ['7'] : ['4', '3']);
    assert.deepEqual(s.owned, { GATE: '18', BINANCE: '-18', OKX: '0' });
  }
  {
    const x = await mkResilient('manual-stale');
    const s = await x.read();
    await x.cmd('rebalance-config', { bindingVersion: s.bindingVersion, revision: s.revision,
      config: { adl: false, pair: pairKey(pair) } });
    x.pushAdl('711', 7); x.pushAdl('712', 4);
    x.acct.positions.GATE = '25';
    await x.poll(); await x.poll();
    const a = (await x.read()).adl!;
    assert.equal(a.incident?.status, 'review');
    assert.equal(a.incident?.qty, '11');
    assert.match(a.incident!.message, /同侧共 2 笔/);
    assert.equal(a.exposure, undefined);
    assert.equal(a.capacity, undefined);
    assert.equal([...x.notices.values()].filter(v => v.includes('减仓 11，同侧共 2 笔')).length, 1);
    assert.equal(x.hooks.batchSent, 0);
  }
  for (const phase of ['detail', 'first', 'second', 'post', 'identity', 'unexpected']) {
    const x = await mkResilient('overlap-' + phase);
    x.pushAdl('401', 3);
    await x.poll();
    let reads = 0;
    const add = async () => {
      x.hooks.detailHook = x.hooks.snapshotHook = undefined;
      x.pushAdl('402', 4);
      await x.poll();
      if (phase === 'identity') x.hooks.replaced = true;
      if (phase === 'unexpected') x.acct.positions.GATE = '17';
    };
    if (phase === 'detail') x.hooks.detailHook = add;
    else x.hooks.snapshotHook = async () => {
      if (++reads === (phase === 'first' ? 1 : phase === 'post' ? 3 : 2)) await add();
    };
    const s = await x.drive();
    if (phase === 'identity' || phase === 'unexpected') {
      assert.equal(s.adl?.incident?.status, 'review', phase);
      assert.equal(x.hooks.batchSent, 0);
    } else {
      assert.equal(s.adl?.incident?.status, 'done', phase);
      assert.equal(s.adl?.incident?.reduced, '7');
      assert.deepEqual(x.orders.slice(2).map(o => o.qty), phase === 'post' ? ['3', '4'] : ['7']);
      assert.deepEqual(s.owned, { GATE: '18', BINANCE: '-18', OKX: '0' });
    }
  }
  for (const phase of ['stale', 'backward']) {
    const x = await mkResilient('overlap-first-' + phase);
    const beforeArm = x.nr.v - 1;
    x.pushAdl('406', 3);
    await x.poll();
    x.hooks.snapshotHook = async () => {
      x.hooks.snapshotHook = undefined;
      x.pushAdl('407', 4);
      await x.poll();
      if (phase === 'stale') {
        x.hooks.staleLegA = true;
        x.hooks.staleLegALeft = 1;
      } else {
        x.hooks.hitUpdated = beforeArm;
        x.acct.positions.GATE = '25';
      }
    };
    await x.tick(500);
    assert.equal(x.hooks.batchSent, 0);
    const first = (await x.read()).adl!;
    if (phase === 'stale') {
      assert.equal(first.incident?.phase, 'waiting-lag');
      assert.equal((await x.drive()).adl?.incident?.status, 'done');
      assert.deepEqual(x.orders.slice(2).map(o => o.qty), ['7']);
    } else {
      assert.equal(first.incident?.status, 'review');
      assert.equal(first.enabled, false);
    }
  }
  for (const phase of ['lag', 'wrong-qty', 'fresh-old', 'stale-hit']) {
    const x = await mkResilient('overlap-post-' + phase);
    x.hooks.lagLegBAt = 1;
    x.hooks.lagLegBLeft = 1;
    x.pushAdl('411', 3);
    await x.poll();
    x.hooks.snapshotHook = async () => {
      if (x.hooks.batchSent !== 1) return;
      x.hooks.snapshotHook = undefined;
      x.pushAdl('412', 4);
      await x.poll();
      if (phase === 'wrong-qty') x.hooks.lagLegBPrevQty = '-24';
      if (phase === 'fresh-old') x.hooks.lagLegBPrevTime = x.nr.v;
      if (phase === 'stale-hit') x.hooks.hitUpdated = x.nr.v - 1;
    };
    await x.tick(500);
    const first = (await x.read()).adl!;
    assert.deepEqual(x.orders.slice(2).map(o => o.qty), ['3']);
    if (phase === 'lag') {
      assert.equal(first.incident?.phase, 'waiting-lag');
      const s = await x.drive();
      assert.equal(s.adl?.incident?.status, 'done');
      assert.deepEqual(x.orders.slice(2).map(o => o.qty), ['3', '4']);
      assert.deepEqual(s.owned, { GATE: '18', BINANCE: '-18', OKX: '0' });
    } else {
      assert.equal(first.incident?.status, 'review', phase);
      assert.equal(first.enabled, false);
    }
  }
  {
    const x = await mkResilient('detail-bounds');
    for (let i = 1; i <= 5; i++) x.pushAdl('5' + i, 1);
    let active = 0, peak = 0;
    const ids: string[] = [];
    x.hooks.detailHook = async id => {
      ids.push(id);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (id === '51') throw new ReadFailure('timeout', false, true);
      if (id === '55') throw new AccountDataError('原号冲突');
    };
    await x.poll(); await x.tick();
    assert.equal(peak, 5);
    assert.deepEqual(ids, ['51', '52', '53', '54', '55']);
    assert.equal((await x.read()).adl?.incident?.status, 'review');
    assert.equal(x.hooks.batchSent, 0);
  }
  // REST 在同一页首次发现同侧多笔。按最早事件计时，乱序、重读不重扣。
  {
    const x = await mkResilient('initial-group');
    const capacities = (await x.read()).adl?.capacity;
    assert.deepEqual(capacities?.map(c => [c.symbol, c.qty, c.batches]), [[aSym, '10', '3'], [bSym, '10', '3']]);
    x.q.marketAtDelta = 3000;
    assert.deepEqual((await x.read()).adl?.capacity, []);
    x.q.marketAtDelta = 0;
    x.pushAdl('101', 3);
    const at = x.nr.v;
    x.pushAdl('102', 4);
    x.events.reverse();
    let active = 0, peak = 0;
    x.hooks.detailHook = async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
    };
    await x.poll();
    const exposure = (await x.read()).adl?.exposure;
    assert.equal(exposure?.symbol, bSym);
    assert.equal(exposure?.qty, '7');
    assert.equal(exposure?.usd, '70');
    await x.tick(); await x.poll(); await x.tick();
    const s = await x.read();
    assert.equal(peak, 2);
    assert.equal(s.adl?.incident?.at, at);
    assert.equal(s.adl?.incident?.mergedEvents, 2);
    assert.equal(s.adl?.incident?.status, 'done');
    assert.equal(s.adl?.incident?.discoveredAt, at + 1000);
    assert.equal(s.adl?.incident?.firstSentAt, at + 1160);
    assert.equal(s.adl?.incident?.completedAt, at + 1160);
    assert.equal(s.adl?.incident?.slippageBps, '-19.9601');
    assert.equal(s.adl?.exposure?.qty, '0');
    assert.deepEqual(x.orders.slice(2).map(o => o.qty), ['7']);
    assert.deepEqual(s.owned, { GATE: '18', BINANCE: '-18', OKX: '0' });
  }
  {
    const x = await mkResilient('signed-sell-slippage');
    x.q.bid = '10.01';
    x.pushAdl('106', 15, true);
    await x.poll();
    assert.equal((await x.read()).adl?.exposure?.symbol, aSym);
    x.hooks.onBatch1Placed = () => { x.q.bid = '10'; };
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.incident?.batches, 2);
    assert.equal(s.adl?.incident?.slippageBps, '6.6622');
    assert.equal(s.adl?.exposure?.qty, '0');
  }
  for (const problem of ['double', 'repeat', 'limit', 'expired', 'detail']) {
    const x = await mkResilient('initial-group-' + problem);
    x.pushAdl('101', 1);
    if (problem === 'expired') x.nr.v += 90_000;
    x.pushAdl(problem === 'repeat' ? '101' : '102', 2, problem === 'double');
    if (problem === 'limit') for (let i = 0; i < ADL_MAX_MERGED_EVENTS; i++) x.pushAdl('extra' + i, 1);
    if (problem === 'detail') x.hooks.detailHook = async id => {
      if (id === '101') throw new ReadFailure('timeout', false, true);
      throw new AccountDataError('原号冲突');
    };
    await x.poll(); await x.tick();
    const incident = (await x.read()).adl?.incident;
    assert.equal(incident?.status, 'review', problem);
    if (problem === 'double' || problem === 'repeat') assert.match(incident!.message, /仅展示首笔，另有 1 笔待核/);
    assert.equal(x.hooks.batchSent, 0, problem);
  }
  {
    const x = await mkResilient('independent-recovery');
    const before = await x.read();
    await x.cmd('rebalance-config', { bindingVersion: before.bindingVersion, revision: before.revision,
      activePair: pair, config: { enabled: true, mode: 'interval' } });
    await x.tick();
    x.hooks.unknownOnce = true;
    x.pushAdl('103', 5);
    await x.poll(); await x.tick();
    assert.equal((await x.read()).adl?.incident?.status, 'pending');
    const lookups = x.hooks.lookupCount;
    await x.tick();
    assert.equal(x.hooks.lookupCount, lookups + 1);
    assert.equal((await x.read()).adl?.incident?.status, 'done');
    assert.equal(x.hooks.batchSent, 1);
    assert.ok([...x.notices.keys()].some(k => k.endsWith('-103-pending-0')));
    assert.ok([...x.notices.keys()].some(k => k.endsWith('-103-done')));
  }
  {
    const x = await mkResilient('immediate-conflict');
    x.hooks.forceConflictOnLookup = true;
    x.pushAdl('104', 5);
    await x.poll(); await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.enabled, false);
    assert.equal(s.adl?.incident?.stopReason, 'conflict');
    assert.equal(s.adl?.incident?.phase, undefined);
    assert.equal(s.rebalance?.pending?.conflict, true);
    assert.equal(s.rebalance?.pending?.clientOrderId, x.orders[2]!.text);
    assert.ok([...x.notices.keys()].some(k => k.endsWith('-104-manual')));
    await x.tick(300_000);
    assert.equal(x.hooks.batchSent, 1);
  }
  for (const qty of [12.5, 13]) {
    const x = await mkResilient('last-receipt-' + qty);
    x.q.maxMarket = x.q.min = x.q.step = '0.125';
    x.hooks.unknownBatch = ADL_MAX_BATCHES;
    x.pushAdl('105', qty);
    await x.poll(); await x.tick();
    assert.equal((await x.read()).adl?.incident?.status, 'pending');
    await x.tick(); await x.tick(1000);
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, qty === 12.5 ? 'done' : 'review');
    assert.equal(s.adl?.incident?.stopReason, qty === 12.5 ? undefined : 'max-batches');
    assert.equal(s.adl?.enabled, qty === 12.5);
    assert.equal(x.hooks.batchSent, ADL_MAX_BATCHES);
    assert.deepEqual(s.owned, x.acct.positions);
  }

  // 1) 瞬时点差/偏离/真空/过期标记价/两腿不同步恢复续减
  {
    const x = await mkResilient('transient-recover');
    x.q.ask = '10.2';
    x.pushAdl('t1', 10);
    await x.poll();
    await x.tick();
    assert.equal((await x.read()).adl?.incident?.status, 'checking');
    assert.equal((await x.read()).adl?.incident?.phase, 'waiting-book');
    x.q.ask = '10.02'; x.q.mark = '10.3';
    await x.tick(500);
    assert.equal((await x.read()).adl?.incident?.phase, 'waiting-book');
    x.q.mark = '10'; x.q.bookUnavailable = true;
    await x.tick(1000);
    x.q.bookUnavailable = false; x.q.gateMarkAtDelta = 5000;
    await x.tick(1000);
    x.q.gateMarkAtDelta = 0; x.q.markAtDelta = 15_000;
    await x.tick(1000);
    x.q.markAtDelta = 0;
    const done = await x.drive();
    assert.equal(done.adl?.incident?.status, 'done');
    assert.equal(done.adl?.incident?.reduced, '10');
    assert.equal(x.orders.length, 3);
  }

  // 2) 自适应深度 85% 缩批与防碎边界（6*85%->5+5；min=2.5 防碎 7.5+2.5；1.2/1.5 等待防碎）
  {
    const x = await mkResilient('adaptive-depth');
    x.q.depthQty = '6'; x.q.secondPrice = '10.1';
    x.pushAdl('d1', 10);
    await x.poll();
    await x.tick();
    const done = await x.read();
    assert.equal(done.adl?.incident?.status, 'done');
    assert.deepEqual(x.orders.slice(2).map(o => o.qty), ['5', '5']);
  }
  {
    const x = await mkResilient('adaptive-antidust');
    x.q.min = '2.5'; x.q.depthQty = '9.5'; x.q.secondPrice = '10.1';
    x.pushAdl('d2', 10);
    await x.poll();
    await x.tick();
    const done = await x.read();
    assert.equal(done.adl?.incident?.status, 'done');
    assert.deepEqual(x.orders.slice(2).map(o => o.qty), ['7.5', '2.5']);
  }
  {
    const x = await mkResilient('adaptive-dust-wait');
    x.q.min = '1'; x.q.step = '0.1'; x.q.depthQty = '1.2'; x.q.secondPrice = '10.1';
    x.pushAdl('d3', 1.5);
    await x.poll();
    await x.tick();
    assert.equal((await x.read()).adl?.incident?.status, 'checking');
    assert.equal(x.orders.length, 2);
    x.q.depthQty = '10'; x.q.secondPrice = '';
    const done = await x.drive();
    assert.equal(done.adl?.incident?.status, 'done');
    assert.deepEqual(x.orders.slice(2).map(o => o.qty), ['1.5']);
  }

  // 3) 第 2 批真实 PositionLag（单调未推进，返回上一批持仓）自动退避恢复；瞬时 ReadFailure(502) 自动恢复，auth 失败立即硬停
  {
    const x = await mkResilient('batch2-lag-recover');
    x.hooks.lagLegBAt = 1;
    x.hooks.lagLegBLeft = 2;
    x.pushAdl('l1', 25);
    await x.poll();
    await x.tick();
    const st1 = await x.read();
    assert.equal(st1.adl?.incident?.status, 'checking');
    assert.equal(st1.adl?.enabled, true);
    const done = await x.drive(20, 2000);
    assert.equal(done.adl?.incident?.status, 'done');
    assert.equal(done.adl?.incident?.reduced, '25');
    assert.equal(x.orders.length, 5);
  }
  {
    const x = await mkResilient('transient-read');
    x.pushAdl('tr1', 10);
    await x.poll();
    x.hooks.adlDetailErr = new ReadFailure('timeout', false, true);
    x.hooks.adlDetailErrLeft = 1;
    x.hooks.adlOrdersErr = new ReadFailure('502', false, true);
    x.hooks.adlOrdersErrLeft = 1;
    x.hooks.adlAccountErr = new ReadFailure('503', false, true);
    x.hooks.adlAccountErrLeft = 1;
    const done = await x.drive(20, 2000);
    assert.equal(done.adl?.incident?.status, 'done');
    assert.equal(done.adl?.incident?.reduced, '10');
  }
  {
    const x = await mkResilient('auth-hard-stop');
    x.hooks.adlAccountErr = new ReadFailure('401', true, false);
    x.hooks.adlAccountErrLeft = 3;
    x.pushAdl('au1', 10);
    await x.poll();
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.enabled, false);
    assert.equal(x.orders.length, 2);
  }

  // 4) 零成交与部分成交超上限硬停
  {
    const x = await mkResilient('zero-fill-exhaust');
    x.hooks.zeroFillLeft = ADL_MAX_ZERO_FILLS + 2;
    x.pushAdl('z1', 10);
    await x.poll();
    const s = await x.drive(30, 5000);
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'zero-fill');
    assert.equal(s.adl?.enabled, false);
    assert.equal(x.orders.length, 2 + ADL_MAX_ZERO_FILLS);
  }
  {
    const x = await mkResilient('partial-exhaust');
    x.hooks.partialFill = '0.5';
    x.hooks.partialLeft = ADL_MAX_PARTIAL_FILLS + 2;
    x.pushAdl('p1', 25);
    await x.poll();
    const s = await x.drive(ADL_MAX_PARTIAL_FILLS + 10, 500);
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'partial');
    assert.equal(s.adl?.enabled, false);
    assert.equal(x.orders.length, 2 + ADL_MAX_PARTIAL_FILLS);
  }

  // 5) pending 原单无重启后台快查（<5s，不等 30s）核清终态并自动续跑；冲突证据立即撤权
  {
    const x = await mkResilient('pending-fast-resume');
    x.hooks.unknownOnce = true;
    x.hooks.lookupNotReadyLeft = 4; // 第一次 inline 3 次均未终态 -> 进入后台快查
    x.pushAdl('pf1', 25);
    await x.poll();
    await x.tick();
    assert.equal((await x.read()).adl?.incident?.status, 'pending');
    assert.equal((await x.read()).adl?.enabled, true);
    // 推进 2s（远小于普通调仓的 30s 退避！）即可触发后台快查并自动续发后续批次至 done
    await x.tick(2000);
    await x.tick(2000);
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'done', JSON.stringify({ adl: s.adl, pending: s.rebalance?.pending, lookups: x.hooks.lookupCount, left: x.hooks.lookupNotReadyLeft }));
    assert.equal(s.adl?.incident?.reduced, '25');
    assert.equal(x.orders.length, 5);
  }
  {
    const x = await mkResilient('pending-conflict-stop');
    x.hooks.unknownOnce = true;
    x.hooks.lookupNotReadyLeft = 3;
    x.pushAdl('pc1', 25);
    await x.poll();
    await x.tick();
    assert.equal((await x.read()).adl?.incident?.status, 'pending');
    x.hooks.forceConflictOnLookup = true;
    await x.tick(1000);
    const s = await x.read();
    assert.equal(s.adl?.enabled, false);
    assert.equal(s.rebalance?.pending?.conflict, true);
    assert.equal(x.orders.length, 3);
  }

  // 6) 连续同侧二次 ADL 在 pending 期间排队、核清原单后去重合并续减（绝不双扣 owned）
  {
    const x = await mkResilient('same-side-merge-pending');
    x.hooks.unknownOnce = true;
    x.hooks.lookupNotReadyLeft = 3;
    x.hooks.onBatch1Pending = async () => {
      x.pushAdl('m2', 5, false);
      await x.poll();
    };
    x.pushAdl('m1', 10, false);
    await x.poll();
    await x.tick();
    const mid = await x.read();
    assert.equal(mid.adl?.enabled, true);
    assert.equal(mid.adl?.incident?.status, 'pending');
    assert.equal(mid.adl?.incident?.mergedEvents, 2);
    const done = await x.drive(20, 2000);
    assert.equal(done.adl?.incident?.status, 'done');
    assert.equal(done.adl?.incident?.reduced, '15');
    assert.equal(done.adl?.incident?.requested, '15');
    assert.equal(done.adl?.incident?.mergedEvents, 2);
    assert.deepEqual(done.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.deepEqual(done.owned, x.acct.positions);
    assert.equal(x.orders.length, 4);
  }
  {
    const x = await mkResilient('same-side-merge-cap');
    x.q.ask = '10.2'; // 保持等待，注入超限同侧事件
    x.pushAdl('mc0', 1, false);
    await x.poll();
    await x.tick();
    for (let i = 1; i <= ADL_MAX_MERGED_EVENTS; i++) {
      x.pushAdl('mc' + i, 0.2, false);
      await x.poll();
    }
    const s = await x.read();
    assert.equal(s.adl?.enabled, false);
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'conflict');
    assert.equal(x.orders.length, 2);
  }

  // 7) 重启续接上限（第 3 次重启必停）与 autoResume:false 必停
  {
    const x = await mkResilient('restart-limit');
    x.q.ask = '10.2';
    x.pushAdl('rl1', 10);
    await x.poll();
    await x.tick();
    x.restart();
    await x.tick(500);
    assert.equal((await x.read()).adl?.enabled, true);
    x.restart();
    await x.tick(500);
    assert.equal((await x.read()).adl?.enabled, true);
    x.restart();
    const s = await x.read();
    assert.equal(s.adl?.enabled, false);
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'restart-limit');
  }
  {
    const x = await mkResilient('restart-disabled');
    x.q.ask = '10.2';
    x.pushAdl('rd1', 10);
    await x.poll();
    await x.tick();
    x.restart(false);
    const s = await x.read();
    assert.equal(s.adl?.enabled, false);
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'restart-limit');
  }
});

test('ADL R3 首审修复回归：异步 fatal 拒单硬停、pending 撤权清恢复态、preSendRetry 后合并守恒、双向滞后对称、旧版账本兼容与重启时钟回退/非市价拦截', async t => {
  const pair = legacyKoruPair('BINANCE');
  const aSym = pair.legA.symbol, bSym = pair.legB.symbol;
  async function mkFix(name: string, startQty = '25') {
    const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-adl-r3fix-' + name + '-'));
    const acct: Account = {
      uid: '42', at: 1_700_000_000_000, equity: '100000', available: '100000', initialMargin: '0',
      positions: flat(), openOrders: [], leverage: { GATE: '25', BINANCE: '20', OKX: '20' }, risks: {}, openBlocked: null,
    };
    const nr = { v: 1_700_000_000_000 };
    const trades = adlTrades(t, acct, nr);
    const orders: Order[] = [];
    const events: AdlOrder[] = [];
    const hooks = {
      maxMarket: '60',
      ask: '10.02',
      unknownLeft: 0,
      lookupNotReadyLeft: 0,
      asyncReject: null as null | { status: 'REJECT' | 'FAIL'; rejection?: string; rejectionCode?: string },
      beforeSendSpreadOnce: false,
      onBatch1Settled: null as (() => Promise<void> | void) | null,
      onBatch1Pending: null as (() => Promise<void> | void) | null,
      forceHitUpdatedTargetLagLeft: 0,
      lastBatch1BaseB: '',
      lastSnapAt: 0,
      batchSent: 0,
      lastShortQ: null as Quote | null,
    };
    let svc!: ReturnType<typeof openCrossEx>;
    const makeQ = (v: Venue, s: string): Quote => ({
      venue: v, symbol: s, at: nr.v, bid: '10', ask: hooks.ask,
      bids: [['10', '10000']], asks: [[hooks.ask, '10000']], mark: '10', markAt: nr.v,
      capacity: null, capacityAt: nr.v, capacityError: null, funding: '0', nextFunding: nr.v + 90_000,
      ruleAt: nr.v, error: null,
      rule: { min: '1', minNotional: '5', step: '1', maxLimit: orders.length >= 2 ? hooks.maxMarket : '100000', maxMarket: hooks.maxMarket,
        tick: '0.01', defaultLeverage: '5',
        tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    });
    const svcOpts: ServiceOptions = {
      dir, now: () => nr.v, async pause(ms) { nr.v += ms; }, assertWriter() {},
      holdLocks: async () => ({ release() {} }),
      market: {
        async read(short) { return { gate: makeQ('GATE', aSym), short: makeQ(short, bSym) }; },
        async readPair(p) {
          const sq = makeQ(p.legB.venue, p.legB.symbol);
          hooks.lastShortQ = sq;
          return { gate: makeQ(p.legA.venue, p.legA.symbol), short: sq };
        },
      },
      clientFactory: (_c, _f, guard) => ({
        async adlAccount(): Promise<AdlSnapshot> {
          if (hooks.forceHitUpdatedTargetLagLeft > 0) {
            hooks.forceHitUpdatedTargetLagLeft--;
            const clone = structuredClone({ ...acct, at: nr.v });
            clone.positions.BINANCE = hooks.lastBatch1BaseB;
            return {
              account: await trades.read(clone),
              positions: {
                [aSym]: { ...trades.original[aSym], updated: nr.v },
                [bSym]: { ...trades.original[bSym], updated: hooks.lastSnapAt },
              },
            };
          }
          hooks.lastSnapAt = nr.v;
          return {
            account: await trades.read(),
            positions: { [aSym]: { ...trades.original[aSym], updated: nr.v }, [bSym]: { ...trades.original[bSym], updated: nr.v } },
          };
        },
        async adlOrders() { return events; },
        async adlDetail(id) {
          const ev = events.find(e => e.id === id);
          if (!ev) throw new Error('missing ' + id);
          return ev;
        },
        async adlRank(symbol) { return { symbol, highest: false, exchange: '2', internal: '2' }; },
        async account() { return trades.read(); },
        async history() {
          return {
            orders: hooks.lookupNotReadyLeft > 0
              ? orders.map((o, i) => i === orders.length - 1 && o.text.startsWith('cx-reb-adl-')
                ? { ...o, terminal: false, filled: '0', average: null, status: 'OPEN' } : o)
              : orders,
            trades: [],
          };
        },
        async place(intent) {
          if (hooks.beforeSendSpreadOnce && intent.text.startsWith('cx-reb-adl-') && hooks.lastShortQ) {
            hooks.beforeSendSpreadOnce = false;
            hooks.lastShortQ.ask = '10.2';
            hooks.lastShortQ.asks = [['10.2', '10000']];
            try { guard!(); }
            catch { throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出'); }
          }
          guard!();
          if (intent.text.startsWith('cx-reb-adl-')) {
            hooks.batchSent++;
            if (hooks.batchSent === 1) hooks.lastBatch1BaseB = acct.positions.BINANCE;
            if (hooks.asyncReject) {
              const r = hooks.asyncReject;
              const o: Order = { ...intent, id: String(orders.length + 1), at: nr.v, terminal: true,
                filled: '0', average: null, status: r.status,
                ...(r.rejection ? { rejection: r.rejection } : {}),
                ...(r.rejectionCode ? { rejectionCode: r.rejectionCode } : {}) };
              orders.push(o);
              throw new Error('timeout');
            }
            const o: Order = { ...intent, id: String(orders.length + 1), at: nr.v, terminal: true,
              filled: intent.qty, average: '10', status: 'FILLED' };
            orders.push(o);
            nr.v += 10;
            o.at = nr.v;
            trades.fill(o);
            if (hooks.unknownLeft > 0) {
              hooks.unknownLeft--;
              if (hooks.batchSent === 1 && hooks.onBatch1Pending) {
                const fn = hooks.onBatch1Pending; hooks.onBatch1Pending = null; await fn();
              }
              throw new Error('timeout');
            }
            if (hooks.batchSent === 1 && hooks.onBatch1Settled) {
              const fn = hooks.onBatch1Settled; hooks.onBatch1Settled = null; await fn();
            }
            return o.id;
          }
          const o: Order = { ...intent, id: String(orders.length + 1), at: nr.v, terminal: true,
            filled: intent.qty, average: intent.price || '10', status: 'FILLED' };
          orders.push(o);
          trades.fill(o);
          return o.id;
        },
        async lookup(intent) {
          const found = orders.find(o => o.text === intent.text);
          if (!found) return null;
          if (hooks.lookupNotReadyLeft > 0) {
            hooks.lookupNotReadyLeft--;
            return { ...found, terminal: false, filled: '0', average: null, status: 'OPEN' };
          }
          return found.orderType === 'MARKET' ? { ...found, price: '10.01' } : found;
        },
        async proveMissing() { throw new Error('unexpected proveMissing'); },
        async setLeverage() {},
      }),
    };
    svc = openCrossEx(svcOpts);
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
    const cmd = (op: Operation, params: object) => svc.command(op, { ...params, confirm: true, requestId: randomUUID() }, subject);
    await cmd('setup', { credentials, bindingVersion: (await svc.state('BINANCE')).bindingVersion });
    const { previewId } = await svc.preview({ ...plan, qty: startQty, slice: startQty }, subject);
    await cmd('start', { previewId });
    await svc.tick();
    await svc.pollAdl();
    const s0 = await svc.state('BINANCE');
    await cmd('rebalance-config', { bindingVersion: s0.bindingVersion, revision: s0.revision,
      config: { adl: true, pair: pairKey(pair), positionVersion: s0.account!.positionVersion } });
    const pushAdl = (id: string, filled: number) => {
      nr.v += 1000;
      events.push({ id, symbol: aSym, side: 'SELL', created: nr.v - 10, at: nr.v, filled: String(filled) });
      acct.positions.GATE = String(Number(acct.positions.GATE) - filled);
    };
    const drive = async (maxSteps = 20, stepMs = 1000) => {
      for (let i = 0; i < maxSteps; i++) {
        const st = await svc.state('BINANCE');
        if (st.adl?.incident?.status === 'done' || st.adl?.incident?.status === 'review') return st;
        nr.v += stepMs;
        await svc.tick();
      }
      return svc.state('BINANCE');
    };
    return { dir, nr, hooks, acct, orders, events, cmd, pushAdl, drive,
      read: () => svc.state('BINANCE'),
      poll: () => svc.pollAdl(),
      tick: async (ms = 0) => { nr.v += ms; await svc.tick(); },
      restart: () => { svc.close(); svc = openCrossEx(svcOpts); },
      kill: () => svc.preemptInFlight(),
    };
  }

  // P1-1: 异步 lookup 返回非 RISK_CHECK_MARKET_FORBIDDEN fatal 拒单或未知原因 FAIL，必须立即硬停撤权（绝不重试 6 次）
  for (const mode of [
    { name: 'async-reduce-only', status: 'REJECT' as const, rejection: '只减平仓数量、方向或价格不符，委托已拒绝', rejectionCode: 'TRADE_REDUCE_ONLY_ERROR' },
    { name: 'async-fail-empty', status: 'FAIL' as const },
  ]) {
    const x = await mkFix(mode.name);
    x.hooks.asyncReject = { status: mode.status, rejection: mode.rejection, rejectionCode: mode.rejectionCode };
    x.pushAdl('f1', 10);
    await x.poll();
    await x.tick();
    assert.equal((await x.read()).adl?.incident?.status, 'pending');
    await x.tick(1000);
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'review', mode.name);
    assert.equal(s.adl?.incident?.stopReason, 'rejected', mode.name);
    assert.equal(s.adl?.enabled, false, mode.name);
    assert.equal(s.adl?.incident?.phase, undefined, mode.name);
    assert.equal(s.adl?.incident?.nextRetryAt, undefined, mode.name);
    assert.match(s.adl?.incident?.message ?? '', /已停批请人工核对/, mode.name);
    assert.equal(x.orders.length, 3, mode.name);
  }

  // P1-2 + P2-3: pending 态后台快查同步 retryCount/maxRetries；用户停用/急停立即清除 phase/nextRetryAt/lastRetryReason 与旧恢复文案
  for (const stopAction of ['disable', 'kill'] as const) {
    const x = await mkFix('pending-disarm-' + stopAction);
    x.hooks.unknownLeft = 1;
    x.hooks.lookupNotReadyLeft = 4;
    x.pushAdl('pd1', 20);
    await x.poll();
    await x.tick();
    await x.tick(1000);
    const mid = await x.read();
    assert.equal(mid.adl?.incident?.status, 'pending', stopAction);
    assert.equal(mid.adl?.incident?.phase, 'reconciling-pending', stopAction);
    assert.equal(mid.adl?.incident?.retryCount, 1, stopAction);
    assert.equal(mid.adl?.incident?.maxRetries, ADL_MAX_PENDING_RECOVERIES, stopAction);
    assert.ok(mid.adl?.incident?.nextRetryAt !== undefined, stopAction);
    if (stopAction === 'disable') {
      await x.cmd('rebalance-config', { bindingVersion: mid.bindingVersion, revision: mid.revision,
        config: { adl: false, pair: pairKey(pair) } });
    } else {
      x.kill();
    }
    const stopped = await x.read();
    assert.equal(stopped.adl?.enabled, false, stopAction);
    assert.equal(stopped.adl?.incident?.phase, undefined, stopAction);
    assert.equal(stopped.adl?.incident?.nextRetryAt, undefined, stopAction);
    assert.equal(stopped.adl?.incident?.lastRetryReason, undefined, stopAction);
    assert.doesNotMatch(stopped.adl?.incident?.message ?? '', /快查/, stopAction);
  }

  // P1-3 + P2-1: 首批 preSendRetry 后合并 e2、进第 2 批再合并 e3，initialHitPrior 守恒为 100 且 requested 准确刷新为 75
  {
    const x = await mkFix('presend-merge-baseline', '100');
    x.hooks.beforeSendSpreadOnce = true;
    x.hooks.onBatch1Settled = async () => {
      x.pushAdl('e3', 5);
      await x.poll();
    };
    x.pushAdl('e1', 60);
    await x.poll();
    await x.tick();
    assert.equal((await x.read()).adl?.incident?.status, 'checking');
    x.pushAdl('e2', 10);
    await x.poll();
    const done = await x.drive(25, 1000);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '75');
    assert.equal(done.adl?.incident?.requested, '75');
    assert.equal(done.adl?.incident?.mergedEvents, 3);
    assert.deepEqual(done.owned, { GATE: '25', BINANCE: '-25', OKX: '0' });
    assert.deepEqual(done.owned, x.acct.positions);
    const db = new DatabaseSync(join(x.dir, 'crossex-koru.sqlite'));
    const ledger = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
    db.close();
    assert.equal(ledger.adl?.initialHitPrior, '100');
  }

  // P2-2: postCheckRequired + queuedEvents 时，受击腿先更新而对侧腿短暂滞后，对称走 PositionLag 恢复至 done
  {
    const x = await mkFix('symmetric-target-lag', '25');
    x.hooks.maxMarket = '10';
    x.hooks.unknownLeft = 1;
    x.hooks.lookupNotReadyLeft = 3;
    x.hooks.onBatch1Pending = async () => {
      x.hooks.forceHitUpdatedTargetLagLeft = 1;
      x.pushAdl('sl2', 5);
      await x.poll();
    };
    x.pushAdl('sl1', 10);
    await x.poll();
    await x.tick();
    const done = await x.drive(25, 1000);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '15');
    assert.equal(done.adl?.incident?.requested, '15');
    assert.deepEqual(done.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  }

  // P2-6: v0.356.0 旧账本（缺 recovery/appliedEventIds/mergedEvents）短重启续跑无双扣；时钟回退与非市价 pending 必硬停撤权
  {
    const x = await mkFix('legacy-v0356-restart', '25');
    x.hooks.maxMarket = '10';
    x.hooks.unknownLeft = 1;
    x.pushAdl('lv1', 25);
    await x.poll();
    await x.tick();
    const db = new DatabaseSync(join(x.dir, 'crossex-koru.sqlite'));
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
    delete raw.adl!.recovery;
    delete raw.adl!.appliedEventIds;
    delete raw.adl!.mergedEvents;
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
    db.close();
    x.restart();
    const done = await x.drive(20, 1000);
    assert.equal(done.adl?.incident?.status, 'done');
    assert.equal(done.adl?.incident?.reduced, '25');
    assert.deepEqual(done.owned, flat());
  }
  {
    const x = await mkFix('restart-clock-rollback', '25');
    x.hooks.unknownLeft = 1;
    x.pushAdl('cr1', 10);
    await x.poll();
    await x.tick();
    x.nr.v -= 5000;
    x.restart();
    const s = await x.read();
    assert.equal(s.adl?.enabled, false);
    assert.equal(s.adl?.incident?.stopReason, 'restart-limit');
    assert.equal(s.adl?.incident?.phase, undefined);
  }
  {
    // 非 IOC / 非只减 pending 重启必须硬停撤权；旧版 MARKET/IOC pending 重启则平滑兼容续跑
    const x = await mkFix('restart-invalid-tif-pending', '25');
    x.hooks.unknownLeft = 1;
    x.pushAdl('nm1', 10);
    await x.poll();
    await x.tick();
    const db = new DatabaseSync(join(x.dir, 'crossex-koru.sqlite'));
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
    raw.rebalance!.pending!.intent.tif = 'FOK';
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
    db.close();
    x.restart();
    const s = await x.read();
    assert.equal(s.adl?.enabled, false);
    assert.equal(s.adl?.incident?.stopReason, 'conflict');
    assert.equal(s.adl?.incident?.phase, undefined);
  }
  {
    const x = await mkFix('restart-legacy-market-pending', '25');
    x.hooks.maxMarket = '10';
    x.hooks.unknownLeft = 1;
    x.pushAdl('lm1', 15);
    await x.poll();
    await x.tick();
    const db = new DatabaseSync(join(x.dir, 'crossex-koru.sqlite'));
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload)) as Ledger;
    raw.rebalance!.pending!.intent.orderType = 'MARKET';
    raw.rebalance!.pending!.intent.price = '';
    x.orders[2]!.orderType = 'MARKET';
    x.orders[2]!.price = '';
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
    db.close();
    x.restart();
    const done = await x.drive(20, 1000);
    assert.equal(done.adl?.incident?.status, 'done');
    assert.equal(done.adl?.incident?.reduced, '15');
  }
});

test('ADL 极速减仓与保护限价 R3 专项：3 档保护限价与零等待升档/回落、全平缺行双读、时钟偏移、L234 陈旧挂单与外部挂单隔离、非 fatal 拒单升档、进度重置预算与 Path B 管线', async t => {
  const pair = legacyKoruPair('BINANCE');
  const aSym = pair.legA.symbol, bSym = pair.legB.symbol;

  // 1) selectAdlTier 与 adlReduction 3 档保护限价（12/25/50bp 冲击、10k/20k/30k USD 名义、5/8/15bp 缓冲、闪崩封顶与自动升档）
  assert.equal(selectAdlTier(), 1);
  assert.equal(selectAdlTier({ zeroFillStreak: 1 }), 2);
  assert.equal(selectAdlTier({ partialStreak: 2 }), 2);
  assert.equal(selectAdlTier({ elapsedFraction: 0.4 }), 2);
  assert.equal(selectAdlTier({ zeroFillStreak: 3 }), 3);
  assert.equal(selectAdlTier({ partialStreak: 4 }), 3);
  assert.equal(selectAdlTier({ elapsedFraction: 0.7 }), 3);
  assert.equal(selectAdlTier({ batchesDone: ADL_MAX_BATCHES - 15 }), 3);
  {
    const now = 1_700_000_000_000;
    const rule = {
      min: '1', minNotional: '5', step: '1', maxLimit: '50000', maxMarket: '50000', tick: '0.01', defaultLeverage: '10',
      tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }],
    };
    const mkQuote = (venue: Venue, sym: string, asks: [string, string][]): Quote => ({
      venue, symbol: sym, at: now, bid: '10', ask: asks[0]![0],
      bids: [['10', '10000']], asks, mark: '10', markAt: now,
      capacity: null, capacityAt: now, capacityError: null, funding: '0', nextFunding: now + 90_000,
      ruleAt: now, error: null, rule,
    });
    const account: Account = {
      uid: '42', at: now, equity: '100000', available: '100000', initialMargin: '0',
      positions: { GATE: '0', BINANCE: '-20', OKX: '0' }, openOrders: [],
      leverage: { GATE: '25', BINANCE: '20', OKX: '20' }, risks: {}, openBlocked: null,
    };
    const ev: AdlOrder = { id: 't1', symbol: aSym, side: 'SELL', created: now - 10, at: now, filled: '20' };
    const mkLedger = (gateQty: string): Ledger => ({
      ...emptyEvidence(), binding: null, bindingVersion: 'fixture', notice: null, leverage: null, job: null,
      inBatch: false, pendingAt: null, owned: { GATE: gateQty, BINANCE: '-20', OKX: '0' },
    });
    const before = mkLedger('20');
    const after = mkLedger('0');
    // 一档深度足够：1 档（5bp 缓冲，买入向下取整防越界封顶 => 10.02）
    const p1 = adlReduction(pair, before, after, ev, account, {
      gate: mkQuote('GATE', aSym, [['10.01', '100']]),
      short: mkQuote('BINANCE', bSym, [['10.01', '100']]),
    }, {} as never, now, false, { startTier: 1 });
    assert.equal(p1.tier, 1);
    assert.equal(p1.price, '10.02');
    assert.equal(p1.qty, '20');

    // 一档（12bp 冲击内）深度不足（仅 0.5 股 < min=1），二档（25bp 内，10.03）足够 -> 同轮零等待自动升至 2 档！
    const p2 = adlReduction(pair, before, after, ev, account, {
      gate: mkQuote('GATE', aSym, [['10.01', '100']]),
      short: mkQuote('BINANCE', bSym, [['10.01', '0.5'], ['10.03', '100']]),
    }, {} as never, now, false, { startTier: 1 });
    assert.equal(p2.tier, 2);
    assert.equal(p2.qty, '20');
    assert.equal(p2.price, '10.04'); // worstFilled=10.03 + tick=10.04 (within bestCap 10.01*1.0035=10.045)

    // 一二档深度均不足（仅 0.5 股），三档（50bp 内，10.05）足够 -> 同轮自动升至 3 档，受 bestCap (65bp) 与 markCap (100bp) 封顶！
    const p3 = adlReduction(pair, before, after, ev, account, {
      gate: mkQuote('GATE', aSym, [['10.01', '100']]),
      short: mkQuote('BINANCE', bSym, [['10.01', '0.5'], ['10.05', '100']]),
    }, {} as never, now, false, { startTier: 1 });
    assert.equal(p3.tier, 3);
    assert.equal(p3.qty, '20');
    assert.equal(p3.price, '10.06'); // floor(10.05 * 1.0015 = 10.065075, 0.01) = 10.06 <= min(10.01*1.0065=10.075, 10*1.01=10.10)
    assert.ok(Number(p3.price) <= 10.10 && Number(p3.price) <= 10.01 * (1 + Number(ADL_TIERS[3].maxLimitFromBestBps) / 10_000));
  }

  // 辅助工装：可观测调用时序、缺行零仓、时钟偏移、L234 挂单、非 fatal 拒单、readPair 故障与 Path B 管线
  async function mkOpt(name: string, startQty = '25', opts?: { useRealClient?: boolean; onTimeTick?: (ms: number) => void }) {
    const dir = mkdtempSync(join(tmpdir(), 'tp-crossex-adl-opt-' + name + '-'));
    const baseNow = opts?.useRealClient ? Date.now() : 1_700_000_000_000;
    const acct: Account = {
      uid: '42', at: baseNow, equity: '100000', available: '100000', initialMargin: '0',
      positions: flat(), openOrders: [], leverage: { GATE: '25', BINANCE: '20', OKX: '20' }, risks: {}, openBlocked: null,
    };
    const nr = { v: baseNow };
    const trades = adlTrades(t, acct, nr);
    const orders: Order[] = [];
    const events: AdlOrder[] = [];
    const trace: string[] = [];
    const hooks = {
      maxLimit: '50000',
      ask: '10.01',
      omitZeroRows: false,
      omitNonZeroLegB: false,
      reopenLegAAfterClose: false,
      reopenLegAIdentity: false,
      clockSkewMs: 0,
      staleOpenMode: 'none' as 'none' | 'return' | 'throw',
      staleOpenLeft: 0,
      staleTruncateOpen: false,
      staleForeignUntracked: false,
      staleSwapLegA: false,
      staleBackdateLegA: false,
      foreignOpenOrder: false,
      rejectLeft: 0,
      rejectFatal: false,
      readPairErrLeft: 0,
      readPairErrFactory: null as (() => Error) | null,
      onAdlOrdersCall: null as ((count: number) => void) | null,
      onAdlBatchFilled: null as ((batchIdx: number) => void) | null,
      adlOrdersCalls: 0,
      adlAccountCalls: 0,
      adlDetailCalls: 0,
      lastPlacedTiers: [] as number[],
      lastPlacedPrices: [] as string[],
      skipLeverageSeen: [] as boolean[],
    };
    // L234 的挂单滞留只在 adlAccount 中注入，普通账户与其共享开仓原号及创建时刻。
    const opened: typeof trades.rows = {};
    const realClient = opts?.useRealClient ? createClient(
      { key: 'test-key', secret: 'test-secret' },
      async input => {
        const url = String(input);
        if (url.includes('/accounts')) {
          return Response.json({
            user_id: '42', account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
            margin_balance: '100000', initial_margin: '100', maintenance_margin: '50',
            initial_margin_rate: '5', maintenance_margin_rate: '10', available_margin: '99900',
          });
        }
        if (url.includes('/positions/leverage')) {
          return Response.json({ [aSym]: '25', [bSym]: '20' });
        }
        if (url.includes('/positions')) {
          const upd = String(nr.v + hooks.clockSkewMs);
          const rowsOut: Record<string, unknown>[] = [];
          if (!hooks.omitZeroRows || Number(acct.positions.GATE) !== 0) {
            rowsOut.push({
              user_id: '42', symbol: aSym, position_id: hooks.staleSwapLegA ? '999' : opened.GATE!.id,
              position_qty: acct.positions.GATE, position_side: 'NONE', margin_mode: 'CROSS', leverage: '25',
              isolated_margin: '0', create_time: String(opened.GATE!.created), update_time: hooks.staleBackdateLegA ? String(opened.GATE!.created) : upd,
            });
          }
          if (!hooks.omitNonZeroLegB && (!hooks.omitZeroRows || Number(acct.positions.BINANCE) !== 0)) {
            rowsOut.push({
              user_id: '42', symbol: bSym, position_id: opened.BINANCE!.id,
              position_qty: acct.positions.BINANCE, position_side: 'NONE', margin_mode: 'CROSS', leverage: '20',
              isolated_margin: '0', create_time: String(opened.BINANCE!.created), update_time: upd,
            });
          }
          return Response.json(rowsOut);
        }
        if (url.includes('/open_orders')) {
          const lastAdlBatch = [...orders].reverse().find(o => o.text.startsWith('cx-reb-adl-'));
          const list: Record<string, unknown>[] = [];
          if (hooks.foreignOpenOrder && lastAdlBatch) {
            list.push({
              user_id: '42', symbol: bSym, exchange_type: 'BINANCE', business_type: 'FUTURE',
              order_id: '999999', text: 'external-manual-1', client_order_id: 'external-manual-1',
              side: lastAdlBatch.side, type: 'LIMIT', time_in_force: 'IOC', reduce_only: 'true',
              position_side: 'NONE', attribute: 'COMMON', qty: lastAdlBatch.qty, price: lastAdlBatch.price || '10',
              state: 'OPEN', executed_qty: '0', executed_avg_price: '0',
              create_time: String(lastAdlBatch.at), update_time: String(lastAdlBatch.at),
            });
          } else if (hooks.staleOpenLeft > 0 && lastAdlBatch) {
            hooks.staleOpenLeft--;
            const isTerm = hooks.staleOpenMode === 'throw';
            list.push({
              user_id: '42', symbol: bSym, exchange_type: 'BINANCE', business_type: 'FUTURE',
              order_id: lastAdlBatch.id, text: lastAdlBatch.text, client_order_id: lastAdlBatch.text,
              side: lastAdlBatch.side, type: lastAdlBatch.orderType ?? 'LIMIT', time_in_force: lastAdlBatch.tif ?? 'IOC',
              reduce_only: 'true', position_side: 'NONE', attribute: 'COMMON', qty: lastAdlBatch.qty,
              price: lastAdlBatch.price || '10', state: isTerm ? 'FILLED' : 'OPEN',
              executed_qty: isTerm ? lastAdlBatch.filled : '0',
              executed_avg_price: isTerm ? (lastAdlBatch.average ?? '10') : '0',
              create_time: String(lastAdlBatch.at), update_time: String(lastAdlBatch.at),
            });
            if (hooks.staleForeignUntracked) {
              list.push({
                user_id: '42', symbol: 'BYBIT_FUTURE_ETH_USDT', exchange_type: 'BYBIT', business_type: 'FUTURE',
                order_id: '888888', text: 'ext-untracked', client_order_id: 'ext-untracked',
                side: 'BUY', type: 'LIMIT', time_in_force: 'IOC', reduce_only: 'true',
                position_side: 'NONE', attribute: 'COMMON', qty: '1', price: '10',
                state: 'OPEN', executed_qty: '0', executed_avg_price: '0',
                create_time: String(lastAdlBatch.at), update_time: String(lastAdlBatch.at),
              });
            }
          }
          const headers = hooks.staleTruncateOpen && list.length ? { 'x-pagination-total': '5' } : undefined;
          return Response.json(list, { headers });
        }
        throw new Error('unexpected url: ' + url);
      },
      undefined,
      '42',
      undefined,
      () => [aSym, bSym],
    ) : null;
    let svc!: ReturnType<typeof openCrossEx>;
    const makeQ = (v: Venue, s: string): Quote => ({
      venue: v, symbol: s, at: nr.v, bid: '10', ask: hooks.ask,
      bids: [['10', '10000']], asks: [[hooks.ask, '10000']], mark: '10', markAt: nr.v,
      capacity: null, capacityAt: nr.v, capacityError: null, funding: '0', nextFunding: nr.v + 90_000,
      ruleAt: nr.v, error: null,
      rule: { min: '1', minNotional: '5', step: '1', maxLimit: orders.length >= 2 ? hooks.maxLimit : '50000', maxMarket: hooks.maxLimit,
        tick: '0.01', defaultLeverage: '5',
        tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    });
    const svcOpts: ServiceOptions = {
      dir, now: () => nr.v, async pause(ms) { nr.v += ms; opts?.onTimeTick?.(ms); }, assertWriter() {},
      holdLocks: async () => ({ release() {} }),
      market: {
        async read(short) { return { gate: makeQ('GATE', aSym), short: makeQ(short, bSym) }; },
        async readPair(p) {
          if (hooks.readPairErrLeft > 0) {
            hooks.readPairErrLeft--;
            throw hooks.readPairErrFactory ? hooks.readPairErrFactory() : new ReadFailure('502', false, true);
          }
          return { gate: makeQ(p.legA.venue, p.legA.symbol), short: makeQ(p.legB.venue, p.legB.symbol) };
        },
        async readAdlPair(p) {
          if (hooks.readPairErrLeft > 0) {
            hooks.readPairErrLeft--;
            throw hooks.readPairErrFactory ? hooks.readPairErrFactory() : new ReadFailure('502', false, true);
          }
          return { gate: makeQ(p.legA.venue, p.legA.symbol), short: makeQ(p.legB.venue, p.legB.symbol) };
        },
      },
      clientFactory: (_c, _f, guard) => ({
        async adlAccount(accOpts): Promise<AdlSnapshot> {
          hooks.adlAccountCalls++;
          hooks.skipLeverageSeen.push(Boolean(accOpts?.skipLeverage));
          trace.push('adlAccount');
          if (realClient) return realClient.adlAccount!(accOpts);
          const clone = structuredClone({ ...acct, at: nr.v });
          const lastAdlBatch = [...orders].reverse().find(o => o.text.startsWith('cx-reb-adl-'));
          if (hooks.foreignOpenOrder && lastAdlBatch) {
            const foreign: Order = { ...lastAdlBatch, id: '999999', text: 'external-manual-1', status: 'OPEN', terminal: false, filled: '0', average: null };
            if (accOpts?.allowStaleOpen) clone.openOrders = [foreign];
            else throw new TerminalOpenOrdersError('42', [foreign]);
          }
          const positions: AdlSnapshot['positions'] = {};
          const upd = nr.v + hooks.clockSkewMs;
          if (!hooks.omitZeroRows || Number(clone.positions.GATE) !== 0) {
            positions[aSym] = { ...trades.original[aSym], updated: upd };
          } else if (hooks.reopenLegAAfterClose && hooks.adlAccountCalls > 3) {
            clone.positions.GATE = '2';
            positions[aSym] = { identity: hooks.reopenLegAIdentity ? '99' : trades.original[aSym].identity, updated: upd };
          }
          if (!hooks.omitNonZeroLegB && (!hooks.omitZeroRows || Number(clone.positions.BINANCE) !== 0)) {
            positions[bSym] = { ...trades.original[bSym], updated: upd };
          }
          return { account: await trades.read(clone), positions };
        },
        async adlOrders() {
          hooks.adlOrdersCalls++;
          trace.push('adlOrders');
          hooks.onAdlOrdersCall?.(hooks.adlOrdersCalls);
          return events;
        },
        async adlDetail(id) {
          hooks.adlDetailCalls++;
          trace.push('adlDetail');
          const ev = events.find(e => e.id === id);
          if (!ev) throw new Error('missing ' + id);
          return ev;
        },
        async adlRank(symbol) { return { symbol, highest: false, exchange: '2', internal: '2' }; },
        async account() { return trades.read(); },
        async history() { return { orders, trades: [] }; },
        async place(intent) {
          guard!();
          if (intent.text.startsWith('cx-reb-adl-')) {
            const cur = (await svc.state('BINANCE')).adl?.incident;
            if (cur?.tier) hooks.lastPlacedTiers.push(cur.tier);
            hooks.lastPlacedPrices.push(intent.price);
            if (hooks.rejectLeft > 0) {
              hooks.rejectLeft--;
              throw new OrderRejected(hooks.rejectFatal ? '保证金不足' : 'IOC 流动性不足', hooks.rejectFatal, !hooks.rejectFatal);
            }
          }
          const o: Order = { ...intent, id: String(orders.length + 1), at: nr.v, terminal: true,
            filled: intent.qty, average: intent.price || '10', status: 'FILLED' };
          orders.push(o);
          nr.v += 5;
          opts?.onTimeTick?.(5);
          o.at = nr.v;
          trades.fill(o);
          if (intent.text.startsWith('cx-reb-adl-')) {
            hooks.onAdlBatchFilled?.(orders.filter(x => x.text.startsWith('cx-reb-adl-')).length);
          }
          return o.id;
        },
        async lookup(intent) { return orders.find(o => o.text === intent.text) ?? null; },
        async proveMissing() { throw new Error('unexpected proveMissing'); },
        async setLeverage() {},
      }),
    };
    svc = openCrossEx(svcOpts);
    t.after(() => { svc.close(); rmSync(dir, { recursive: true, force: true }); });
    const cmd = (op: Operation, params: object) => svc.command(op, { ...params, confirm: true, requestId: randomUUID() }, subject);
    await cmd('setup', { credentials, bindingVersion: (await svc.state('BINANCE')).bindingVersion });
    const { previewId } = await svc.preview({ ...plan, qty: startQty, slice: startQty }, subject);
    await cmd('start', { previewId });
    await svc.tick();
    await svc.pollAdl();
    const s0 = await svc.state('BINANCE');
    Object.assign(opened, trades.rows);
    const pv = s0.account!.positionVersion;
    if (realClient) assert.equal((await realClient.adlAccount!()).account.positionVersion, pv);
    await cmd('rebalance-config', { bindingVersion: s0.bindingVersion, revision: s0.revision,
      config: { adl: true, pair: pairKey(pair), positionVersion: pv } });
    const pushAdl = (id: string, filled: number, atOffset = 0, side: 'SELL' | 'BUY' = 'SELL', sym = aSym) => {
      nr.v += 1000;
      opts?.onTimeTick?.(1000);
      events.push({ id, symbol: sym, side, created: nr.v - 10 + atOffset, at: nr.v + atOffset, filled: String(filled) });
      if (sym === aSym) acct.positions.GATE = String(Number(acct.positions.GATE) - filled);
      else acct.positions.BINANCE = String(Number(acct.positions.BINANCE) + filled);
    };
    const drive = async (maxSteps = 40, stepMs = 1500) => {
      for (let i = 0; i < maxSteps; i++) {
        const st = await svc.state('BINANCE');
        if (st.adl?.incident?.status === 'done' || st.adl?.incident?.status === 'review') return st;
        nr.v += stepMs;
        opts?.onTimeTick?.(stepMs);
        await svc.tick();
      }
      return svc.state('BINANCE');
    };
    return { nr, hooks, acct, orders, events, trace, pushAdl, drive,
      read: () => svc.state('BINANCE'),
      poll: () => svc.pollAdl(),
      tick: async (ms = 0) => { nr.v += ms; opts?.onTimeTick?.(ms); await svc.tick(); },
    };
  }

  // 2) 全平缺行双读防误判（expectedZero && observedZero 正常完成；非零腿缺行或已清零腿新开仓必须硬停 conflict）
  {
    const x = await mkOpt('absent-zero-ok', '20');
    x.hooks.omitZeroRows = true;
    x.pushAdl('az1', 20);
    await x.poll();
    const done = await x.drive(15, 1000);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '20');
    assert.deepEqual(done.owned, flat());
    assert.ok(x.hooks.skipLeverageSeen.some(v => v === true));
  }
  {
    const x = await mkOpt('absent-nonzero-stop', '20');
    x.hooks.omitNonZeroLegB = true;
    x.pushAdl('an1', 10);
    await x.poll();
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'conflict');
    assert.equal(s.adl?.enabled, false);
    assert.equal(x.orders.length, 2);
  }
  {
    const x = await mkOpt('reopened-closed-stop', '20');
    x.hooks.maxLimit = '10';
    x.hooks.omitZeroRows = true;
    x.hooks.reopenLegAAfterClose = true;
    x.hooks.reopenLegAIdentity = true;
    x.pushAdl('rc1', 20);
    await x.poll();
    const s = await x.drive(15, 1000);
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'conflict');
    assert.equal(s.adl?.enabled, false);
  }

  // 3) 时钟偏移容忍边界：+500ms 零重试直通，+1500ms 超过 1000ms 硬停 conflict
  {
    const x = await mkOpt('skew-500-ok', '10');
    x.hooks.clockSkewMs = 500;
    x.pushAdl('sk1', 10, 500);
    await x.poll();
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'done', JSON.stringify(s.adl?.incident));
    assert.equal(s.adl?.incident?.reduced, '10');
  }
  {
    const x = await mkOpt('skew-1500-stop', '10');
    x.hooks.clockSkewMs = 1500;
    x.pushAdl('sk2', 10);
    await x.poll();
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'conflict');
    assert.equal(s.adl?.enabled, false);
  }

  // 4) L234 陈旧已结清保护单挂单短重试恢复（真实 client 返回列表与 TerminalOpenOrdersError 两条路径）vs 截断/外部/换号 0 重试硬停（P0-1）
  await t.test('L234 真实客户端挂单滞留重试与截断/外部/换号硬停', async st => {
    st.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const tickDate = (ms: number) => st.mock.timers.tick(ms);
    for (const mode of ['return', 'throw'] as const) {
      const x = await mkOpt('stale-open-' + mode, '20', { useRealClient: true, onTimeTick: tickDate });
      x.hooks.maxLimit = '10';
      x.hooks.staleOpenMode = mode;
      x.hooks.staleOpenLeft = 2;
      x.pushAdl('so-' + mode, 20);
      await x.poll();
      const done = await x.drive(25, 1500);
      assert.equal(done.adl?.incident?.status, 'done', mode + ': ' + JSON.stringify(done.adl?.incident));
      assert.equal(done.adl?.incident?.reduced, '20');
    }
    {
      const x = await mkOpt('stale-open-exhaust', '20', { useRealClient: true, onTimeTick: tickDate });
      x.hooks.maxLimit = '10';
      x.hooks.staleOpenMode = 'return';
      x.hooks.staleOpenLeft = ADL_MAX_STALE_OPEN_RETRIES + 5;
      x.pushAdl('soe1', 20);
      await x.poll();
      const s = await x.drive(35, 400);
      assert.equal(s.adl?.incident?.status, 'review');
      assert.equal(s.adl?.incident?.stopReason, 'lag-timeout');
      assert.equal(s.adl?.enabled, false);
    }
    for (const bad of ['truncate', 'untracked', 'swap-pos', 'closed-time'] as const) {
      const x = await mkOpt('stale-term-' + bad, '20', { useRealClient: true, onTimeTick: tickDate });
      x.hooks.maxLimit = '10';
      x.hooks.staleOpenMode = 'throw';
      x.hooks.staleOpenLeft = 2;
      if (bad === 'truncate') x.hooks.staleTruncateOpen = true;
      if (bad === 'untracked') x.hooks.staleForeignUntracked = true;
      if (bad === 'swap-pos') x.hooks.onAdlBatchFilled = () => { x.hooks.staleSwapLegA = true; };
      if (bad === 'closed-time') {
        x.hooks.omitZeroRows = true;
        x.hooks.onAdlBatchFilled = () => { x.hooks.omitZeroRows = false; x.hooks.staleBackdateLegA = true; };
      }
      x.pushAdl('stb-' + bad, 20);
      await x.poll();
      await x.tick();
      const s = await x.read();
      assert.equal(s.adl?.incident?.status, 'review', bad + ': ' + JSON.stringify(s.adl?.incident));
      assert.equal(s.adl?.incident?.stopReason, 'conflict', bad);
      assert.equal(s.adl?.enabled, false, bad);
      assert.equal(x.orders.length, 3, bad + ': 须 0 重试立即硬停');
    }
  });
  {
    const x = await mkOpt('foreign-open-hard-stop', '20');
    x.hooks.maxLimit = '10';
    x.hooks.foreignOpenOrder = true;
    x.pushAdl('fo1', 20);
    await x.poll();
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'conflict');
    assert.equal(s.adl?.enabled, false);
    assert.equal(x.orders.length, 3); // 第 1 批成交后遇外部挂单，0 次重试立即硬停
  }

  // 5) 非 fatal IOC 拒单短退避升档（1档 -> 2档 -> 3档）且满成后逐级回落 1 档（P2-2: 3 -> 2 -> 1）；fatal 拒单 0 次重试立即硬停
  {
    const x = await mkOpt('nonfatal-reject-escalate', '20');
    x.hooks.maxLimit = '10';
    x.hooks.rejectLeft = 1;
    x.hooks.rejectFatal = false;
    x.pushAdl('nf1', 20);
    await x.poll();
    await x.tick();
    const mid = await x.read();
    assert.equal(mid.adl?.enabled, true);
    assert.equal(mid.adl?.incident?.status, 'checking');
    const done = await x.drive(20, 1500);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '20');
    assert.deepEqual(x.hooks.lastPlacedTiers, [1, 2, 1]);
  }
  {
    // 连续 3 次非 fatal 拒单升至 3 档，随后 3 批满成依次按 3 -> 2 -> 1 逐级回落 1 档
    const x = await mkOpt('tier3-step-down-one', '30');
    x.hooks.maxLimit = '10';
    x.hooks.rejectLeft = 3;
    x.hooks.rejectFatal = false;
    x.pushAdl('nf3', 30);
    await x.poll();
    const done = await x.drive(30, 1500);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '30');
    assert.deepEqual(x.hooks.lastPlacedTiers, [1, 2, 2, 3, 2, 1]);
  }
  {
    const x = await mkOpt('fatal-reject-stop', '20');
    x.hooks.rejectLeft = 1;
    x.hooks.rejectFatal = true;
    x.pushAdl('fr1', 20);
    await x.poll();
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'rejected');
    assert.equal(s.adl?.enabled, false);
  }

  // 6) readPair 瞬时故障恢复 & 进度重置恢复预算；ContractError / 401 / AccountDataError / 编程错误 0 重试硬停（P1-4）
  {
    const x = await mkOpt('progress-reset-budget', '20');
    x.hooks.maxLimit = '10';
    x.hooks.readPairErrLeft = 20;
    // 第 1 批成交后立刻注入第 2 批前的 20 次行情瞬时失败（累计 40 > 30，但单进 20 < 30）
    x.hooks.onAdlBatchFilled = idx => { if (idx === 1) x.hooks.readPairErrLeft = 20; };
    x.pushAdl('pb1', 20);
    await x.poll();
    const done = await x.drive(55, 4000);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '20');
    assert.equal(x.hooks.readPairErrLeft, 0);
  }
  {
    const x = await mkOpt('progress-budget-exhaust', '10');
    x.hooks.readPairErrLeft = ADL_MAX_RECOVERIES_PER_PROGRESS + 5;
    x.pushAdl('pbe1', 10);
    await x.poll();
    const s = await x.drive(220, 400);
    assert.equal(s.adl?.incident?.status, 'review');
    assert.equal(s.adl?.incident?.stopReason, 'book');
    assert.equal(s.adl?.enabled, false);
  }
  for (const [label, factory] of [
    ['contract', () => new ContractError(409, 'precondition_failed', 'bad quote')],
    ['auth', () => new ReadFailure('401', true, false)],
    ['account-data', () => new AccountDataError('corrupt')],
    ['bug-typeerror', () => new TypeError('cannot read property of undefined')],
  ] as const) {
    const x = await mkOpt('quote-failclosed-' + label, '10');
    x.hooks.readPairErrLeft = 5;
    x.hooks.readPairErrFactory = factory;
    x.pushAdl('qf-' + label, 10);
    await x.poll();
    await x.tick();
    const s = await x.read();
    assert.equal(s.adl?.incident?.status, 'review', label);
    assert.equal(s.adl?.incident?.stopReason, 'conflict', label);
    assert.equal(s.adl?.enabled, false, label);
    assert.equal(x.hooks.readPairErrLeft, 4, label + ': 非瞬态错误必须 0 重试立即硬停');
  }
  {
    const x = await mkOpt('quote-fetch-typeerror-retry', '10');
    x.hooks.readPairErrLeft = 2;
    x.hooks.readPairErrFactory = () => new TypeError('fetch failed');
    x.pushAdl('qft1', 10);
    await x.poll();
    const done = await x.drive(10, 500);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '10');
  }

  // 7) Path B 稳态连续减仓管线：第 2/3 批严格 adlOrders 先于 adlAccount、无额外 adlDetail 且单次核仓；
  //    Path B 抢先于 poll/WS 读到新同侧 ADL 自动交由 observe 合并（P1-1），读到双侧 ADL 立即撤权
  {
    const x = await mkOpt('path-b-steady', '30');
    x.hooks.maxLimit = '10';
    x.pushAdl('pb-s1', 30);
    await x.poll();
    x.trace.length = 0;
    x.hooks.adlAccountCalls = 0;
    x.hooks.adlDetailCalls = 0;
    const done = await x.drive(10, 500);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '30');
    assert.equal(x.hooks.adlDetailCalls, 1); // 仅首批查原单详情，第 2/3 批稳态零 adlDetail
    // 首批 2 次核仓 + 第 2/3 批 Path B 各 1 次核仓 + 终局核仓 <= 5（远低于旧版每批双读 >= 7）
    assert.ok(x.hooks.adlAccountCalls <= 5, `expected Path B <=5 adlAccount calls, got ${x.hooks.adlAccountCalls}: ${x.trace.join(',')}`);
    // 稳态批次必须先 adlOrders 后 adlAccount（L091）
    const secondOrdersIdx = x.trace.indexOf('adlOrders', x.trace.indexOf('adlOrders') + 1);
    assert.ok(secondOrdersIdx > 0 && x.trace[secondOrdersIdx + 1] === 'adlAccount', x.trace.join(','));
  }
  {
    const x = await mkOpt('path-b-unpolled-merge', '35');
    x.hooks.maxLimit = '10';
    let injected = false;
    x.hooks.onAdlOrdersCall = count => {
      // 不调用 x.poll()：第 2 批 Path B 抢先从 adlOrders 读到新同侧 ADL，须自动委托 observe 合并而非误杀撤权
      if (!injected && count >= 3) {
        injected = true;
        x.pushAdl('pb-m2', 5);
      }
    };
    x.pushAdl('pb-m1', 20);
    await x.poll();
    const done = await x.drive(20, 1000);
    assert.equal(done.adl?.incident?.status, 'done', JSON.stringify(done.adl?.incident));
    assert.equal(done.adl?.incident?.reduced, '25');
    assert.equal(done.adl?.incident?.mergedEvents, 2);
    assert.deepEqual(done.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  }
  {
    const x = await mkOpt('path-b-unpolled-double-side', '35');
    x.hooks.maxLimit = '10';
    let injected = false;
    x.hooks.onAdlOrdersCall = count => {
      // Path B 抢先从 adlOrders 读到对侧（双侧）ADL，必须立即撤权转 double-adl review
      if (!injected && count >= 3) {
        injected = true;
        x.pushAdl('pb-dbl', 5, 0, 'BUY', bSym);
      }
    };
    x.pushAdl('pb-d1', 20);
    await x.poll();
    const s = await x.drive(10, 500);
    assert.equal(s.adl?.incident?.status, 'review', JSON.stringify(s.adl?.incident));
    assert.equal(s.adl?.incident?.stopReason, 'double-adl');
    assert.equal(s.adl?.enabled, false);
  }

  // 8) verifyIdleAdl 与 +1000ms 时钟偏移对齐（P1-3）：+500ms 授权后短重启正常恢复，停机末段 +400ms 新 ADL 拦截拒绝恢复
  {
    const { f, a, config, events, snapshot } = await adlFixture(t, false);
    const snapWithSkew = async () => {
      const s = await snapshot();
      for (const sym of Object.keys(s.positions)) s.positions[sym]!.updated = f.flags.now + 500;
      return s;
    };
    f.flags.adl.adlAccount = snapWithSkew;
    f.flags.adl.adlOrders = async (from, to) => events.filter(o => o.created >= from && o.created <= to);
    await f.send('rebalance-config', { ...config, config: { ...config.config, restoreIdle: true } });
    // 仅过 100ms 即重启（arm.positions[].updated 仍超前 started 400ms <= 1000ms），须正常复核恢复
    f.flags.now += 100;
    f.restart();
    await f.tick();
    assert.equal((await f.read()).adl?.enabled, true, '+500ms 时钟偏移授权后短重启应恢复');
    // 再次重启，停机末段存在交易所超前 +400ms 的新 ADL 成交，必须被 [secondFrom, checked+1000] 捕获并拒绝恢复
    f.flags.now += 60_000;
    const skewedAt = f.flags.now + 700; // checked = started + 300 -> skewedAt = checked + 400
    events.push({ id: '991', symbol: a, side: 'SELL', created: skewedAt, at: skewedAt, filled: '2' });
    f.restart();
    await f.tick();
    const s2 = (await f.read()).adl!;
    assert.equal(s2.enabled, false);
    assert.match(s2.restartNote!, /停机期间发现新的 ADL 成交/);
  }
});
