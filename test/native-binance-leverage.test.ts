import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { VenueError, type BinanceLeverage, type OrderRequest } from '../src/connector.ts';
import { createExecutor } from '../src/executor.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { SIM_ACCOUNTS, SIM_BINDINGS } from '../src/simulation.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';

const symbol = 'BTCUSDT';
const opening = { symbol, longVenue: 'bybit', shortVenue: 'binance', quantity: '0.01', action: 'open', slippageBps: 10 } as const;
const lead = { ...opening, longVenue: 'binance', shortVenue: 'bybit' } as const;
const confirm = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });
const limit = () => new VenueError('rejected', 'Binance -2027', { reasonCode: 'binance_position_limit' });

function setup(h: Harness) {
  const state = {
    config: { leverage: 50, maxNotional: '1500', isolated: false, markPrice: '100000' },
    tiers: [{ leverage: 50, cap: '1500' }, { leverage: 20, cap: '2500' }, { leverage: 10, cap: '5000' },
      { leverage: 5, cap: '10000' }, { leverage: 3, cap: '20000' }],
    reads: 0, tierReads: 0, changes: [] as number[], orders: [] as OrderRequest[],
    reject: (_index: number): VenueError | null => null,
    preSend: () => {}, onTiers: () => {}, apply: true, loseResponse: false,
  };
  const api: BinanceLeverage = {
    async read() { state.reads++; return { ...state.config }; },
    async tiers() { state.tierReads++; state.onTiers(); return state.tiers; },
    async lower(binding, contract, previous, target, { beforeSend }) {
      state.preSend();
      try { beforeSend(); } catch { throw new VenueError('not-sent', '发送前已停止'); }
      const pending = h.store.db.prepare("SELECT json_extract(json,'$.binanceAdjustment.target') AS target FROM jobs WHERE final=0 AND json_extract(json,'$.binanceAdjustment.state')='pending'").get();
      assert.equal(pending?.target, target);
      assert.equal(binding.accountId, SIM_ACCOUNTS.binance);
      assert.equal(contract, symbol);
      assert.ok(previous.leverage > target);
      state.changes.push(target);
      if (state.apply) state.config = { ...state.config, leverage: target, maxNotional: state.tiers.find(tier => tier.leverage === target)!.cap };
      if (state.loseResponse) throw new VenueError('uncertain', '调档回执丢失');
    },
  };
  Object.assign(h.binance, { binanceLeverage: api });
  const send = h.binance.place.bind(h.binance);
  h.binance.place = async (binding, order, opts) => {
    state.orders.push(order);
    const error = state.reject(state.orders.length);
    if (error) { opts.beforeSend(); throw error; }
    return send(binding, order, opts);
  };
  return Object.assign(state, { api });
}
async function fixture(run: (h: Harness, state: ReturnType<typeof setup>) => Promise<void>) {
  const h = createHarness({ nativeSpread: true, budgets: { callTimeoutMs: 1000 } });
  try { bindAccounts(h.ex); await run(h, setup(h)); } finally { h.ex.close(); h.dispose(); }
}
async function start(h: Harness, ticket: object = opening) {
  return h.ex.confirm(confirm((await h.ex.nativePreview(ticket, SESSION)).id), SESSION).job.id;
}

test('额度足够时预览不写，确认后不读取额外档位也不升杠杆', () => fixture(async (h, state) => {
  const id = await start(h);
  assert.equal(state.reads, 0);
  assert.equal((await settle(h, id)).status, 'completed');
  assert.equal(state.reads, 1);
  assert.deepEqual([state.tierReads, state.changes], [0, []]);
}));

test('按双向持仓总额和标记价降到能容纳计划的最高档，调档回执丢失后先回读再开首腿', () => fixture(async (h, state) => {
  h.binance.setPositionMode(SIM_ACCOUNTS.binance, symbol, 'hedge');
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.01');
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.005');
  state.config.markPrice = '100001';
  state.loseResponse = true;
  const id = await start(h);
  await h.ex.tickJobs();
  assert.deepEqual(state.changes, [10]);
  assert.equal(h.bybit.arrived.place, 0);
  const result = await settle(h, id);
  assert.equal(result.status, 'completed');
  assert.deepEqual(state.changes, [10]);
  assert.ok(result.events.some(event => event.type === 'binance-leverage-verified'));
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'short'), '0.015');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'long'), '0.01');
}));

for (const which of ['首腿', '对冲腿']) {
  test(`Binance ${which}明确 -2027，自动调档核仓后以新号继续，双腿各成交一次`, () => fixture(async (h, state) => {
    state.reject = i => i === 1 ? limit() : null;
    const result = await settle(h, await start(h, which === '首腿' ? lead : opening));
    assert.equal(result.status, 'completed', result.reason ?? '');
    assert.equal(result.locked, false);
    assert.deepEqual(state.changes, [20]);
    assert.deepEqual(state.orders.map(order => order.quantity), ['0.01', '0.01']);
    assert.notEqual(state.orders[0]!.clientOrderId, state.orders[1]!.clientOrderId);
    assert.deepEqual(result.legs.map(item => item.filledQuantity), ['0.01', '0.01']);
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 1]);
  }));
}

test('部分对冲后 -2027，调档期间重启仅续补净差，不重发上次调档或首腿', () => fixture(async (h, state) => {
  state.reject = i => i === 2 ? limit() : null;
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.006' });
  const id = await start(h);
  for (let i = 0; i < 4; i++) await h.ex.tickJobs();
  assert.deepEqual(state.changes, [20]);
  assert.deepEqual(state.orders.map(order => order.quantity), ['0.01', '0.004']);
  h.ex.close();
  assert.ok(h.restart().acquire());
  const result = await settle(h, id);
  assert.equal(result.status, 'completed', result.reason ?? '');
  assert.deepEqual(state.orders.map(order => order.quantity), ['0.01', '0.004', '0.004']);
  assert.deepEqual(state.changes, [20]);
  assert.deepEqual(result.legs.map(item => item.filledQuantity), ['0.01', '0.01']);
  assert.equal(h.bybit.arrived.place, 1);
}));

async function startTimed(h: Harness) {
  const plan = await h.ex.nativePreview({ ...lead, quantity: '0', automation: { timed: {
    totalQuantity: '0.01', maxQuantity: '0.01', intervalSec: 1, spreadPercent: '0.5', maxLegUsdt: '1500',
  } } }, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  return plan.id;
}

function pauseTimed(h: Harness, mode: 'all' | 'open') {
  const { id, revision } = h.ex.nativeState().rules[0]!;
  h.ex.pauseNative({ mode, rules: [{ id, revision }], requestId: randomUUID() }, SESSION);
}

for (const when of ['onTiers', 'preSend'] as const) {
  test('首腿调档因主动暂停明确未发出，保留继续入口 · ' + when, () => fixture(async (h, state) => {
    await startTimed(h);
    state.config.maxNotional = '500';
    const mode = when === 'onTiers' ? 'open' : 'all';
    state[when] = () => pauseTimed(h, mode);
    await h.ex.tickNative();
    const result = await settle(h, h.ex.nativeState().jobs[0]!.id);
    await h.ex.tickNative();
    const rule = h.ex.nativeState().rules[0]!;
    assert.deepEqual([state.tierReads, state.changes, state.orders.length, h.bybit.arrived.place], [1, [], 0, 0]);
    assert.equal(result.events.some(e => e.type === 'binance-leverage-requested'), when === 'preSend');
    assert.deepEqual([result.status, result.endCode, result.locked], ['failed', 'native_pre_send', false]);
    assert.deepEqual([rule.phase, rule.paused, rule.held, rule.completed], ['waiting', mode, '0', 0]);
    assert.ok(h.ex.previewNativeControl({ id: rule.id, revision: rule.revision, action: 'resume' }, SESSION).previewId);
  }));
}

for (const failure of ['额度不足', 'rejected', 'uncertain'] as const) {
  test('首腿调档时主动暂停不能掩盖真实失败 · ' + failure, () => fixture(async (h, state) => {
    await startTimed(h);
    state.config.maxNotional = '500';
    if (failure === '额度不足') {
      state.tiers = [];
      state.onTiers = () => pauseTimed(h, 'all');
    } else {
      state.api.lower = async (_binding, _symbol, _previous, target, { beforeSend }) => {
        beforeSend();
        state.changes.push(target);
        pauseTimed(h, 'all');
        throw new VenueError(failure, '调档拒绝或结果未决');
      };
    }
    await h.ex.tickNative();
    const id = h.ex.nativeState().jobs[0]!.id;
    await h.ex.tickJobs();
    if (failure === 'uncertain') {
      assert.equal(h.ex.jobView(id).locked, true);
      h.advance(61_000);
    }
    const result = await settle(h, id);
    await h.ex.tickNative();
    assert.equal(result.nativeRulePaused, true);
    assert.notEqual(result.endCode, 'native_pre_send');
    assert.equal(result.status, failure === 'uncertain' ? 'attention' : 'failed');
    assert.deepEqual([state.changes, state.orders.length, h.bybit.arrived.place], [failure === '额度不足' ? [] : [20], 0, 0]);
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'review');
  }));
}

test('自动规则首腿 -2027 后 FOK 零成交仍按空批次处理', () => fixture(async (h, state) => {
  state.reject = i => i === 1 ? limit() : null;
  h.bybit.instruments.get(symbol)!.minQuantity = '0.002';
  await startTimed(h);
  await h.ex.tickNative();
  const id = h.ex.nativeState().jobs[0]!.id;
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0' });
  const result = await settle(h, id);
  assert.equal(result.endCode, 'lead_unfilled');
  assert.deepEqual(state.orders.map(order => order.timeInForce), ['fok', 'fok']);
  await h.ex.tickNative();
  assert.notEqual(h.ex.nativeState().rules[0]!.phase, 'review');
}));

for (const scenario of ['新规则', '旧规则额度不足', '旧规则额度足够']) {
  test('重启只沿用确认时的调档权限，' + scenario, () => fixture(async (h, state) => {
    const ruleId = await startTimed(h);
    if (scenario !== '旧规则额度足够') state.config.maxNotional = '500';
    if (scenario !== '新规则') {
      h.store.db.prepare(`UPDATE native_spread_rules SET json=json_remove(json,
        '$.principals[0].binanceAutoLower', '$.principals[0].binanceOpposite') WHERE id=?`).run(ruleId);
    }
    h.ex.close();
    assert.ok(h.restart().acquire());
    await h.ex.tickNative();
    const result = await settle(h, h.ex.nativeState().jobs[0]!.id);
    const refused = scenario === '旧规则额度不足';
    assert.equal(result.status, refused ? 'failed' : 'completed', result.reason ?? '');
    assert.deepEqual(state.changes, scenario === '新规则' ? [20] : []);
    assert.equal(state.orders.length, refused ? 0 : 1);
    assert.equal(h.bybit.arrived.place, refused ? 0 : 1);
  }));
}

test('分时规则确认后新增反向仓，重新预览不能把外部仓纳入调档授权', () => fixture(async (h, state) => {
  h.binance.setPositionMode(SIM_ACCOUNTS.binance, symbol, 'hedge');
  await startTimed(h);
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.01');
  await h.ex.tickNative();
  const rule = h.ex.nativeState().rules[0]!;
  assert.equal(rule.phase, 'review', rule.note);
  assert.match(rule.note, /反向持仓/);
  assert.deepEqual([h.ex.nativeState().jobs.length, state.orders.length, state.changes.length], [0, 0, 0]);
}));

test('分时首腿 -2027 调档核实后价格越界，按空批继续等价差', () => fixture(async (h, state) => {
  state.reject = i => i === 1 ? limit() : null;
  await startTimed(h);
  await h.ex.tickNative();
  const id = h.ex.nativeState().jobs[0]!.id;
  await h.ex.tickJobs();
  await h.ex.tickJobs();
  assert.deepEqual(state.changes, [20]);
  h.binance.setBook(symbol, { bid: '104999', ask: '105000' });
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).endCode, 'price_moved');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'waiting');
  assert.deepEqual([h.ex.nativeState().rules[0]!.held, state.orders.length, h.bybit.arrived.place], ['0', 1, 0]);
}));

for (const available of ['105', '104.99']) {
  test('对冲拒单后按新卖一重算档位和保证金，可用 ' + available, () => fixture(async (h, state) => {
    state.reject = i => i === 1 ? limit() : null;
    state.config.maxNotional = '1000';
    state.tiers = [{ leverage: 20, cap: '1020' }, { leverage: 10, cap: '2000' }];
    const balance = h.binance.accountBalance.bind(h.binance);
    h.binance.accountBalance = async (...args) => ({ ...await balance(...args), available });
    const id = await start(h);
    await h.ex.tickJobs();
    await h.ex.tickJobs();
    h.binance.setBook(symbol, { bid: '104999', ask: '105000' });
    const result = await settle(h, id);
    const enough = available === '105';
    assert.deepEqual(state.changes, enough ? [10] : []);
    assert.equal(result.status, enough ? 'completed' : 'attention', result.reason ?? '');
    assert.equal(state.orders.length, enough ? 2 : 1);
    assert.equal(h.bybit.arrived.place, 1);
  }));
}

for (const [markPrice, available, enough] of [
  ['100000', '80', true], ['100000', '79.999999999999999999', false],
  ['100000.000000000000000001', '80', false], ['100000.000000000000000001', '80.000000000000000001', true],
] as const) {
  test(`双向仓位只补原仓保证金增量并向上取整，标记 ${markPrice}、可用 ${available}`, () => fixture(async (h, state) => {
    h.binance.setPositionMode(SIM_ACCOUNTS.binance, symbol, 'hedge');
    for (const side of ['long', 'short'] as const) h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, side, '0.005');
    state.config.markPrice = markPrice;
    const balance = h.binance.accountBalance.bind(h.binance);
    h.binance.accountBalance = async (...args) => ({ ...await balance(...args), available });
    const result = await settle(h, await start(h));
    assert.equal(result.status, enough ? 'completed' : 'failed', result.reason ?? '');
    assert.deepEqual(state.changes, enough ? [20] : []);
    assert.equal(h.bybit.arrived.place, enough ? 1 : 0);
  }));
}

test('Maker 首腿撤单期间又成交，先核撤再降档，仅对冲最终净差', () => fixture(async (h, state) => {
  const maker = new SimulatedVenue('okx', () => h.clock.now);
  maker.listInstrument(h.bybit.instruments.get(symbol)!, { bid: '99992', ask: '99993' });
  maker.openAccount('OK01', { [symbol]: 'one-way' });
  h.ex.close();
  h.ex = createExecutor({ store: h.store, connectors: [maker, h.binance], now: () => h.clock.now, nativeRules: createNativeRules });
  assert.ok(h.ex.acquire());
  h.ex.registerAccount({ ...SIM_BINDINGS[1], accountId: 'OK01', venue: 'okx', accountMode: 'cross' });
  state.reject = i => i === 1 ? limit() : null;
  const id = await start(h, { ...opening, longVenue: 'okx', firstLegMaker: true });
  await h.ex.tickJobs();
  const first = [...maker.orders.values()][0]!.request.clientOrderId;
  maker.fillResting(first, '0.005');
  const cancel = maker.cancel.bind(maker);
  maker.cancel = (...args) => {
    assert.deepEqual(state.changes, []);
    maker.fillResting(first, '0.002');
    return cancel(...args);
  };
  const result = await settle(h, id);
  assert.deepEqual(state.changes, [20]);
  assert.deepEqual([maker.arrived.place, maker.arrived.cancel], [1, 1]);
  assert.deepEqual(state.orders.map(order => order.quantity), ['0.005', '0.007']);
  assert.deepEqual(result.legs.map(leg => leg.filledQuantity), ['0.007', '0.007']);
  assert.equal(result.locked, false, result.reason ?? '');
}));

for (const failure of ['无更高额度', '可用保证金不足', '逐仓已有仓位', '反向持仓变化']) {
  test(`预检${failure}时两所均不发单，不改杠杆`, () => fixture(async (h, state) => {
    state.config.maxNotional = '500';
    if (failure === '无更高额度') state.tiers = [];
    if (failure === '可用保证金不足') {
      const balance = h.binance.accountBalance.bind(h.binance);
      h.binance.accountBalance = async (...args) => ({ ...await balance(...args), available: '0' });
    }
    if (failure === '逐仓已有仓位') {
      state.config.isolated = true;
      h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.01');
    }
    if (failure === '反向持仓变化') h.binance.setPositionMode(SIM_ACCOUNTS.binance, symbol, 'hedge');
    const id = await start(h);
    if (failure === '反向持仓变化') h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.01');
    const result = await settle(h, id);
    assert.equal(result.status, 'failed', result.reason ?? '');
    assert.deepEqual([h.bybit.arrived.place, state.orders.length, state.changes.length], [0, 0, 0]);
  }));
}

test('调档未经回读证实，重启后不补写也不发送委托', () => fixture(async (h, state) => {
  state.config.maxNotional = '500';
  state.apply = false;
  const id = await start(h);
  await h.ex.tickJobs();
  h.ex.close();
  h.restart().acquire();
  await h.ex.tickJobs();
  assert.ok(h.ex.jobView(id).locked);
  h.advance(61_000);
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).status, 'attention');
  assert.deepEqual(state.changes, [20]);
  assert.deepEqual([h.bybit.arrived.place, state.orders.length], [0, 0]);
}));

test('调档回读成功后首腿仓位被外部修改，禁止自动补发', () => fixture(async (h, state) => {
  state.reject = i => i === 1 ? limit() : null;
  const id = await start(h);
  for (let i = 0; i < 3; i++) await h.ex.tickJobs();
  assert.deepEqual(state.changes, [20]);
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'long', '0');
  await h.ex.tickJobs();
  h.advance(61_000);
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).status, 'attention');
  assert.equal(state.orders.length, 1);
}));

test('调档后重新检查首腿限价，价格越界不发单', () => fixture(async (h, state) => {
  state.config.maxNotional = '500';
  const id = await start(h);
  await h.ex.tickJobs();
  h.bybit.setBook(symbol, { bid: '105000', ask: '105001' });
  assert.equal((await settle(h, id)).endCode, 'price_moved');
  assert.deepEqual([h.bybit.arrived.place, state.orders.length], [0, 0]);
}));

test('调档前请求停止，写入守卫拒绝，禁止补发', () => fixture(async (h, state) => {
  state.reject = () => limit();
  const id = await start(h);
  state.preSend = () => h.ex.requestStop(id, randomUUID(), SESSION);
  await h.ex.tickJobs(); await h.ex.tickJobs(); await h.ex.tickJobs();
  assert.deepEqual([state.orders.length, state.changes.length], [1, 0]);
  assert.equal(h.ex.jobView(id).stopRequested, true);
  assert.equal(h.ex.jobView(id).status, 'attention');
}));

test('查询杠杆档位期间出现外部持仓，调档写入本身也被挡住', () => fixture(async (h, state) => {
  state.config.maxNotional = '500';
  state.onTiers = () => h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.002');
  const result = await settle(h, await start(h));
  assert.equal(result.status, 'failed');
  assert.match(result.reason!, /调档前持仓已变化/);
  assert.deepEqual([h.bybit.arrived.place, state.orders.length, state.changes.length], [0, 0, 0]);
}));

test('调档意图写库失败时不发调档或委托', () => fixture(async (h, state) => {
  state.config.maxNotional = '500';
  const id = await start(h);
  h.store.db.exec("CREATE TRIGGER fail_tier BEFORE INSERT ON events WHEN NEW.type='binance-leverage-requested' BEGIN SELECT RAISE(ABORT,'tier write failed'); END;");
  await h.ex.tickJobs();
  assert.match(h.ex.jobView(id).reason!, /tier write failed/);
  assert.deepEqual([h.bybit.arrived.place, state.orders.length, state.changes.length], [0, 0, 0]);
  assert.equal(h.store.db.prepare("SELECT 1 FROM jobs WHERE json_extract(json,'$.binanceAdjustment') IS NOT NULL").get(), undefined);
}));

test('回读时持仓档位已经收紧，继续降低至有效档位后才发首腿', () => fixture(async (h, state) => {
  state.config.maxNotional = '500';
  const id = await start(h);
  await h.ex.tickJobs();
  state.config.maxNotional = '800';
  await h.ex.tickJobs();
  assert.deepEqual(state.changes, [20, 10]);
  assert.equal(h.bybit.arrived.place, 0);
  assert.equal((await settle(h, id)).status, 'completed');
}));

test('只有确切的拒单码允许降档，文案同名和其他拒单仍终止', () => fixture(async (h, state) => {
  state.reject = () => new VenueError('rejected', 'Binance -2027');
  const result = await settle(h, await start(h));
  assert.equal(result.status, 'attention');
  assert.deepEqual([state.orders.length, state.changes.length], [1, 0]);
}));

test('连续触及 -2027 只尝试三次调档，保持单边敞口锁', () => fixture(async (h, state) => {
  state.reject = () => limit();
  const result = await settle(h, await start(h));
  assert.equal(result.status, 'attention');
  assert.match(result.reason ?? '', /调档上限/);
  assert.ok(result.locked);
  assert.deepEqual(state.changes, [20, 10, 5]);
  assert.equal(state.orders.length, 4);
}));

test('平仓不检查或改动杠杆，-2027 也不触发开仓补发', () => fixture(async (h, state) => {
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'long', '0.01');
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.01');
  state.reject = () => limit();
  const result = await settle(h, await start(h, { ...opening, action: 'close' }));
  assert.equal(result.status, 'attention');
  assert.deepEqual([state.reads, state.orders.length, state.changes.length], [0, 1, 0]);
}));
