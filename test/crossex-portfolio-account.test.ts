import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AccountDataError, adlPositions, adlTerminalSnapshot, alreadyCaptured, completeOpenOrderList, createClient,
  makerBase, ReadFailure, readVeto, TerminalOpenOrdersError, tightenAccountAvailable, verifiedAssets,
} from '../src/crossex/client.ts';
import { requireOwned, requirePlan } from '../src/crossex/guards.ts';
import { EWY, koreaView } from '../src/crossex/korea.ts';
import { emptyEvidence, flat, type Ledger } from '../src/crossex/ledger.ts';
import type { Market, Quote } from '../src/crossex/market.ts';
import { legacyKoruPair, legacyKoruSymbol, pairKey, setOwnedSymbol } from '../src/crossex/pair.ts';
import { computePairPricing, pairWaitRisk } from '../src/crossex/pair-pricing.ts';
import { portfolioClient, portfolioConflictView, projectAccount, type PortfolioAccountContext } from '../src/crossex/portfolio-account.ts';
import { markSharedPositions } from '../src/crossex/portfolio-cost.ts';
import { checkMarketHedge, koruWaitRisk, makerReservation, pricePlan } from '../src/crossex/pricing.ts';
import type { PrivatePush } from '../src/crossex/private-stream.ts';
import { computeRebalanceMetrics, DEFAULT_REBALANCE_CONFIG } from '../src/crossex/rebalance.ts';
import type { Account, CrossExClient, Intent, Order, PairConfig, Plan, ReadBatch } from '../src/crossex/types.ts';

const g = legacyKoruSymbol('GATE'), b = legacyKoruSymbol('BINANCE'), o = legacyKoruSymbol('OKX');
const x = 'GATE_FUTURE_BTC_USDT', y = 'BINANCE_FUTURE_BTC_USDT';
const koru = legacyKoruPair('BINANCE');
const btc: PairConfig = { id: 'btc', ratio: '1', ratioMode: 'qty',
  legA: { venue: 'GATE', symbol: x, side: 'LONG' }, legB: { venue: 'BINANCE', symbol: y, side: 'SHORT' } };
const plan: Plan = { action: 'open', short: 'BINANCE', qty: '10', slice: '5', intervalSec: 10,
  gateLeverage: '10', shortLeverage: '10', capital: '10000', feeBps: '5', dividend: '0',
  mode: 'maker', spreadBps: '0', slippageBps: '10' };
const uid = '19';
const now = Date.now() - 5;

function ledger(pair: PairConfig, a = '0', b = '0'): Ledger {
  const s: Ledger = {
    ...emptyEvidence(), binding: { uid, fingerprint: 'fake' }, bindingVersion: 'bound', leverage: null,
    notice: null, owned: flat(), inBatch: false, pendingAt: null, activePair: pair, job: null,
  };
  setOwnedSymbol(s, pair.legA.symbol, a);
  setOwnedSymbol(s, pair.legB.symbol, b);
  return s;
}

function snapshot(extra: Partial<Account> = {}): Account {
  return { uid, at: now, positions: flat(), equity: '200', available: '100', initialMargin: '50', maintenanceMargin: '10',
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' }, openBlocked: null, openOrders: [], risks: {}, ...extra };
}

function scope(self: Ledger, peers: Ledger[], cost = '0') {
  const seen: Account[] = [];
  const ctx: PortfolioAccountContext = {
    self: () => self, peers: () => peers, availableDebit: () => cost, observe: a => seen.push(a),
  };
  return { ctx, seen };
}

const intent: Intent = { venue: 'GATE', symbol: x, reduceOnly: false, side: 'BUY', text: 'cx-m-peer',
  qty: '10', price: '100', tif: 'POC', orderType: 'LIMIT' };
const live: Order = { ...intent, id: '721', status: 'OPEN', at: now, terminal: false, filled: '0', average: null };
function working() {
  const s = ledger(btc);
  s.job = { id: 'other', plan: { ...plan, pair: btc }, pending: intent, lastOrders: [], status: 'running',
    message: '', nextAt: null, done: '0', batches: 0, createdAt: now, updatedAt: now, validUntil: now + 60_000 };
  s.inBatch = true;
  s.pendingId = live.id;
  s.pendingAt = now;
  return s;
}

test('单组快照保持原引用。共享腿按已核实份额扣减，全户风险字段、原始快照和不属于本组的零头不动', () => {
  const self = ledger(koru, '4', '-4');
  const peers = [ledger(legacyKoruPair('OKX'), '6', '-6'), ledger(btc, '0.03', '-0.03')];
  const { ctx, seen } = scope(self, peers, '50.01');
  const detail = { qty: '10', notional: '50', markPrice: '5', unrealizedPnl: '9', fundingFee: '1' };
  const raw = snapshot({ positions: { GATE: '10', BINANCE: '-4', OKX: '-6' },
    positionsBySymbol: { [g]: '10', [b]: '-4', [o]: '-6', [x]: '0.03', [y]: '-0.03' },
    positionDetails: { GATE: detail, OKX: { qty: '-6' } }, positionDetailsBySymbol: { [g]: detail, [x]: { qty: '0.03' } },
    positionMaxLeverage: { GATE: '5' }, positionVersion: 'position-id', openBlocked: '风控收紧' });
  const original = structuredClone(raw);
  assert.equal(projectAccount(raw, scope(self, []).ctx), raw);
  const a = projectAccount(raw, ctx);
  requireOwned(self, a, now);
  assert.equal(seen[0], raw);
  assert.deepEqual(raw, original);
  assert.deepEqual(a.peerPositionsBySymbol, { [g]: '6', [o]: '-6', [x]: '0.03', [y]: '-0.03' });
  assert.equal(a.available, '49.99');
  assert.equal(a.initialMargin, '50');
  assert.equal(a.maintenanceMargin, '10');
  assert.equal(a.openBlocked, '风控收紧');
  assert.equal(a.positionMaxLeverage?.GATE, '5');
  assert.equal(a.positionVersion, raw.positionVersion);
  assert.deepEqual(a.positionDetails?.GATE, { qty: '4', notional: '20', markPrice: '5' });
  assert.deepEqual(a.positionDetailsBySymbol?.[g], a.positionDetails?.GATE);
  assert.equal(a.positionDetails?.OKX, undefined);
  assert.equal(a.positionDetailsBySymbol?.[x], undefined);
  assert.throws(() => requirePlan(self, a, { ...plan, action: 'close', qty: '5' }, now), /超出本模块可平/);
  requirePlan(self, a, { ...plan, action: 'close', qty: '4' }, now);
});

test('共用 Binance 空腿的另一组已退出，剩余 KORU/EWY 不得用合仓盈亏和费用触发止盈', () => {
  const pair: PairConfig = { id: 'korea', ratio: '3', ratioMode: 'notional', legA: koru.legB,
    legB: { ...koru.legA, symbol: EWY } };
  const self = ledger(pair, '-4', '12'), peer = ledger(koru, '6', '-6');
  self.costs = { binding: self.bindingVersion, legs: { [b]: { qty: '-4', value: '36', at: now } },
    realizedByCoin: {}, feesByCoin: {} };
  markSharedPositions([self, peer]);
  setOwnedSymbol(peer, b, '0');
  setOwnedSymbol(peer, g, '0');
  markSharedPositions([self, peer]);
  const detail = { qty: '-4', entryPrice: '15', markPrice: '10', unrealizedPnl: '20', tradingFee: '1', fundingFee: '2' };
  const ewy = { qty: '12', markPrice: '10', unrealizedPnl: '0', tradingFee: '0', fundingFee: '0' };
  const raw = snapshot({ positions: { ...flat(), BINANCE: '-4' }, positionsBySymbol: { [b]: '-4', [EWY]: '12' },
    positionDetails: { BINANCE: detail }, positionDetailsBySymbol: { [b]: detail, [EWY]: ewy } });
  const market = { gate: quote('BINANCE'), short: { ...quote('GATE'), symbol: EWY } };
  assert.equal(koreaView(market, now, raw, '-4', '12')?.net?.toFixed(), '21');
  const projected = projectAccount(raw, scope(self, []).ctx);
  assert.deepEqual(projected.positionDetails?.BINANCE, { qty: '-4', markPrice: '10', entryPrice: '9', unrealizedPnl: '-4' });
  assert.deepEqual(projected.positionDetailsBySymbol?.[b], projected.positionDetails?.BINANCE);
  assert.deepEqual(projected.positionDetailsBySymbol?.[EWY], ewy);
  assert.equal(koreaView(market, now, projected, '-4', '12')?.net, null);
  delete self.costs;
  const legacy = projectAccount({ ...raw, positionsBySymbol: undefined }, scope(self, []).ctx);
  assert.deepEqual(legacy.positionDetails?.BINANCE, { qty: '-4', markPrice: '10' });
  assert.equal(raw.positionDetails?.BINANCE?.unrealizedPnl, '20');
});

test('共享合约总量不足、反向、超额、账户代次不符和未知仓位都不能作为清洁现场', () => {
  const self = ledger(koru, '4', '-4');
  const peer = ledger(legacyKoruPair('OKX'), '6', '-6');
  const { ctx } = scope(self, [peer]);
  const raw = (qty: string) => snapshot({ positions: { GATE: qty, BINANCE: '-4', OKX: '-6' } });
  for (const qty of ['-10', '0', '4', '6', '9.9999999999999999999999999', '10.0000000000000000000000001']) {
    assert.throws(() => projectAccount(raw(qty), ctx), AccountDataError, qty);
  }
  const foreign = { ...raw('10'), positionsBySymbol: { [x]: '0.001' } };
  assert.throws(() => requireOwned(self, projectAccount(foreign, ctx), now), /外部仓位/);
  assert.throws(() => projectAccount({ ...raw('10'), uid: '20' }, ctx), /身份/);
  peer.bindingVersion = 'rebound';
  assert.throws(() => projectAccount(raw('10'), ctx), /代次/);
});

test('只排除其他组完整原号活单，跨合约同号、重号、退量或身份冲突一律拦截，陌生单仍可见', () => {
  const self = ledger(koru), peer = working(), { ctx } = scope(self, [peer]);
  const project = (...orders: Order[]) => projectAccount(snapshot({ openOrders: orders }), ctx);
  const external = { ...live, id: '724', text: 'other' };
  assert.deepEqual(project(live, external).openOrders, [external]);
  assert.throws(() => requireOwned(self, project(live, external), now), /挂单/);
  for (const extra of [
    { symbol: g }, { id: '722' }, { text: 'other' }, { venue: 'OKX' }, { qty: '9' }, { price: '99' },
    { side: 'SELL' }, { reduceOnly: true }, { tif: undefined }, { orderType: 'MARKET' },
    { terminal: true }, { filled: '2' }, { at: now - 3000 },
  ] as Partial<Order>[]) assert.throws(() => project({ ...live, ...extra }), AccountDataError);
  assert.throws(() => project(live, live), AccountDataError);
  peer.pendingFill = '2';
  assert.throws(() => project(live), AccountDataError);
  peer.pendingConflict = true;
  assert.throws(() => project(), AccountDataError);
});

test('互不相交的 Maker 在途仓位只容许未入账余量，不根据持仓给其他组记账', () => {
  const peer = working(), self = ledger(koru), { ctx } = scope(self, [peer]);
  setOwnedSymbol(peer, x, '4');
  peer.job!.makerFilled = '4';
  const project = (qty: string) => projectAccount(snapshot({ positionsBySymbol: { [x]: qty } }), ctx);
  for (const qty of ['4', '5.25', '10']) requireOwned(self, project(qty), now);
  for (const qty of ['3', '10.01', '-10']) assert.throws(() => project(qty), AccountDataError);
  assert.equal(peer.ownedBySymbol![x], '4');
  peer.pendingId = null;
  assert.throws(() => project('6'), AccountDataError);
});

test('减仓在途最多排除该组自己的份额，其他组的同向仓不能补足超量减仓', () => {
  const peer = working(), other = ledger(btc, '12', '-12');
  const ctx = scope(ledger(koru), [peer, other]).ctx;
  peer.job!.pending = { ...intent, side: 'SELL', reduceOnly: true };
  setOwnedSymbol(peer, x, '4');
  const project = (qty: string) => projectAccount(snapshot({ positionsBySymbol: { [x]: qty, [y]: '-12' } }), ctx);
  assert.throws(() => project('12'), AccountDataError);
  peer.job!.makerFilled = '6';
  requireOwned(ctx.self(), project('12'), now);
  assert.throws(() => project('11'), AccountDataError);
  setOwnedSymbol(other, g, '1');
  assert.throws(() => project('12'), AccountDataError);
});

test('普通与 ADL 读取在预留增减时都取两端的较高额，负预留不增加可用额', async () => {
  const { ctx } = scope(ledger(koru), [ledger(btc)]);
  for (const [start, end] of [['20', '0'], ['0', '20'], ['-20', '0'], ['0', '-20']]) {
    let current = start;
    const raw = {
      async account() { current = end; return snapshot(); },
      async adlAccount() { current = end; return { account: snapshot(), positions: {} }; },
    } as unknown as CrossExClient;
    const api = portfolioClient(raw, { ...ctx, availableDebit: () => current });
    for (const adl of [false, true]) {
      current = start;
      const result = adl ? api.adlAccount!().then(a => a.account) : api.account();
      if (+start < 0 || +end < 0) await assert.rejects(result, AccountDataError);
      else assert.equal((await result).available, '80');
    }
  }
});

function position(symbol: string, qty: string, id: string) {
  return { symbol, position_qty: qty, user_id: uid, position_side: 'NONE', margin_mode: 'CROSS',
    position_id: id, create_time: String(now - 1000), update_time: String(now), leverage: '10', max_leverage: '20' };
}
const order = { user_id: uid, exchange_type: 'GATE', business_type: 'FUTURE', attribute: 'COMMON',
  position_side: 'NONE', symbol: x, order_id: live.id, text: intent.text, type: 'LIMIT', side: 'BUY',
  time_in_force: 'POC', qty: '10', price: '100', state: 'OPEN', reduce_only: 'false', executed_qty: '0', update_time: String(now) };
const funds = {
  user_id: uid, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
  initial_margin: '50', maintenance_margin: '10', maintenance_margin_rate: '20', initial_margin_rate: '4',
  available_margin: '100', margin_balance: '200', assets: [{ coin: 'USDT', user_id: uid, exchange_type: 'CROSSEX', price: '1',
    equity: '200', futures_initial_margin: '50', futures_maintenance_margin: '10', borrowing_initial_margin: '0',
    borrowing_maintenance_margin: '0', liability: '0' }],
};

function fixture(ctx: PortfolioAccountContext, replies: Record<string, unknown> = {}) {
  const defaults: Record<string, unknown> = {
    positions: [position(g, '4', '91'), position(b, '-4', '92'), position(x, '2', '93')],
    accounts: funds, open_orders: [order], 'positions/leverage': { [g]: '10', [b]: '10', [o]: '10', [x]: '10', [y]: '10' },
  };
  const raw = createClient({ key: 'test-key', secret: 'test-secret' }, async url => {
    const path = new URL(String(url)).pathname.split('crossex/')[1];
    const value = replies[path] ?? defaults[path];
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : Response.json(value);
  }, undefined, uid, undefined, () => [g, b, o, x, y]);
  return portfolioClient(raw, ctx);
}

test('CX-PEER-ORDER 挂单异常仅定位唯一关联组，同号多义、换组及局部读取不提供错误归属', async () => {
  const self = ledger(koru, '4', '-4'), peer = working(), peers = [peer], { ctx, seen } = scope(self, peers);
  const blocked = async (replies: Record<string, unknown> = {}) => {
    try { await fixture(ctx, replies).account(); }
    catch (error) {
      assert.ok(error instanceof AccountDataError);
      assert.match(error.message, /组合委托身份或成交证据冲突/);
      assert.doesNotMatch(JSON.stringify(error), /cx-m-peer|721|equity|fingerprint/);
      return error;
    }
    assert.fail('冲突时不得返回分组账户');
  };
  const wrong = { open_orders: [{ ...order, qty: '9' }] };
  const issue = await blocked(wrong);
  const view = portfolioConflictView(issue, koru, uid, Date.now());
  assert.deepEqual(view, { reason: 'order', peerKey: pairKey(btc), pairKey: pairKey(koru),
    at: seen[0].at, equity: '200', qtyA: '4', qtyB: '-4' });
  assert.equal(portfolioConflictView(issue, koru, '99', Date.now()), undefined);
  assert.equal(seen[0].openOrders.length, 1);
  peers[0] = working();
  assert.equal(portfolioConflictView(issue, koru, uid, Date.now()), undefined);
  // 本组另一合约历史单与他组活单同号，不能只指向后者。
  self.job = { ...working().job!, plan, pending: null, lastOrders: [{ ...live, symbol: g, text: 'local' }] };
  const duplicate = await blocked();
  const ambiguous = portfolioConflictView(duplicate, koru, uid, Date.now());
  assert.equal(ambiguous?.reason, 'ambiguous');
  assert.equal(ambiguous?.peerKey, undefined);
  self.job = null;
  peers[0].inBatch = false;
  assert.equal(portfolioConflictView(await blocked(), koru, uid, Date.now())?.reason, 'pending');
  peers[0].pendingConflict = true;
  const partial = await blocked({ accounts: new Response('', { status: 502 }) });
  assert.equal(portfolioConflictView(partial, koru, uid, Date.now()), undefined);
  peers[0] = working();
  const ok = await fixture(ctx).account();
  assert.equal(ok.positionsBySymbol?.[x], '0');
  assert.equal(ok.openOrders.length, 0);
});

test('CX-PEER-AMBIGUOUS 第三组历史原号或同页挂单重叠不指向单组，顺序不影响结果', async () => {
  const self = ledger(koru, '4', '-4'), peer = working();
  const third = ledger(legacyKoruPair('OKX'), '2', '-2');
  const historical = { ...live, symbol: g, text: 'cx-m-elsewhere', terminal: true, status: 'CANCELLED' };
  third.job = { ...peer.job!, plan: { ...plan, short: 'OKX' }, status: 'stopped', pending: null, lastOrders: [historical] };
  const shared = { ...order, symbol: g, text: historical.text };
  const other = { ...order, order_id: '722' };
  const check = async (peers: Ledger[], rows: typeof order[]) => {
    const { ctx } = scope(self, peers);
    await assert.rejects(fixture(ctx, { open_orders: rows }).account(), error => {
      assert.ok(error instanceof AccountDataError);
      const view = portfolioConflictView(error, koru, uid, Date.now());
      assert.equal(view?.reason, 'ambiguous');
      assert.equal(view?.peerKey, undefined);
      return true;
    });
  };
  await check([peer, third], [shared]);
  await check([third, peer], [{ ...shared, order_id: '723', text: intent.text }]);
  await check([peer], [order, other]);
  await check([peer], [other, order]);
});

test('真实解析路径保留本组合约的身份时间、列表完整性和采证，ADL 核实不受其他组仓位与活单干扰', async () => {
  const peer = working(), self = ledger(koru, '4', '-4'), { ctx, seen } = scope(self, [peer], '20');
  const api = fixture(ctx);
  const watch: ReadBatch = { uid, record() {}, capture() {}, openOrdersDone() {} };
  const a = await api.account(watch, { plan, owned: self.owned });
  requireOwned(self, a, a.at);
  assert.ok(alreadyCaptured(watch, a.openOrders));
  assert.ok(completeOpenOrderList(a.openOrders));
  assert.ok(verifiedAssets(a));
  assert.equal(a.available, '80');
  assert.equal(seen[0].openOrders.length, 1);
  assert.equal(seen[0].positionsBySymbol?.[x], '2');
  assert.equal(makerBase(a)?.positionUpdates.GATE, now);
  assert.deepEqual(makerBase(a)?.positions.GATE, ['91', String(now - 1000)]);
  assert.equal(makerBase(a)?.positionsBySymbol[x], undefined);
  assert.notEqual(a.positionVersion, seen[0].positionVersion);
  const again = await fixture(ctx, { positions: [position(g, '4', '91'), position(b, '-4', '92'), position(x, '5', '94')] }).account();
  assert.equal(again.positionVersion, a.positionVersion);
  const adl = await api.adlAccount!({ skipLeverage: true });
  requireOwned(self, adl.account, adl.account.at);
  assert.equal(adl.positions[g].updated, now);
  assert.deepEqual(adlPositions(tightenAccountAvailable(a, '1'), uid, [g, b])[g], adl.positions[g]);
});

test('持仓或挂单缺页、未知订单属性、资产部分失败和同轮终态冲突均保留否决证据', async () => {
  const self = ledger(koru, '4', '-4'), { ctx } = scope(self, [working()], '20');
  const expected = { plan, owned: self.owned };
  for (const [key, rows] of Object.entries({ open_orders: [order], positions: [position(g, '4', '91'), position(b, '-4', '92')] })) {
    const api = fixture(ctx, { [key]: Response.json(rows, { headers: { 'X-Pagination-Total': '9' } }) });
    await assert.rejects(api.account(), AccountDataError);
  }
  for (const patch of [{ user_id: undefined }, { attribute: 'ADL' }, { time_in_force: 'RPI' }, { reason: 'bad' }]) {
    await assert.rejects(fixture(ctx, { open_orders: [{ ...order, ...patch }] }).account(), AccountDataError);
  }
  const partial = fixture(ctx, { 'positions/leverage': new Error('offline') });
  await assert.rejects(partial.account(undefined, expected), (err: unknown) => {
    assert.ok(err instanceof ReadFailure && err.transient);
    const veto = readVeto(err)!;
    assert.equal(veto.available, '80');
    assert.equal(veto.peerPositionsBySymbol?.[x], '2');
    assert.equal(veto.positions?.GATE?.[0], '91');
    return true;
  });
  const old = { ...order, symbol: g, order_id: '717', text: 'cx-m-old', state: 'CANCELLED' };
  const terminal = fixture(ctx, { open_orders: [order, old] });
  for (const adl of [true, false]) {
    await assert.rejects(adl ? terminal.adlAccount!({ allowStaleOpen: true }) : terminal.account(undefined, expected),
      (err: unknown) => {
        assert.ok(err instanceof TerminalOpenOrdersError);
        assert.equal(err.riskSnapshot?.available, '80');
        assert.ok(completeOpenOrderList(err.openOrders));
        assert.deepEqual(err.openOrders.map(o => o.id), ['717']);
        assert.equal(err.riskSnapshot?.positionsBySymbol?.[x], '0');
        if (adl) assert.equal(adlTerminalSnapshot(err)?.account, err.riskSnapshot);
        return true;
      });
  }
});

test('Maker 私有推送只省略可证实的其他组合事件，保留未知同号、全户资产及共享仓更新时间', async () => {
  const self = ledger(koru, '4', '-4'), peer = working();
  const { ctx } = scope(self, [peer, ledger(legacyKoruPair('OKX'), '6', '-6')]);
  let push!: PrivatePush;
  const api = portfolioClient({ openMaker(notify: PrivatePush) { push = notify; return Promise.resolve({}); } } as unknown as CrossExClient, ctx);
  const rows: Record<string, unknown>[] = [];
  await api.openMaker!((_, row) => rows.push(row), () => {});
  push('order', order, now);
  push('position', position(x, '2', '93'), now);
  assert.equal(rows.length, 0);
  push('order', { ...order, symbol: g }, now);
  push('asset', funds.assets[0], now);
  push('position', { ...position(g, '10', '91'), position_value: '50' }, now);
  push('position', position(g, '4', '91'), now);
  push('position', { ...position(g, '10', '91'), margin_mode: 'ISOLATED' }, now);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].symbol, g);
  assert.equal(rows[1], funds.assets[0]);
  assert.deepEqual(rows[2], { ...position(g, '4', '91'), position_value: '20' });
  assert.equal(rows[3].position_qty, '');
  assert.equal(rows[4].position_qty, '');
  peer.job!.pending = null;
  peer.job!.lastOrders = [{ ...live, status: 'FILLED', filled: '10', average: '99', terminal: true }];
  const settled = { ...order, state: 'FILLED', executed_qty: '10', executed_avg_price: '99' };
  const trade = { ...order, transaction_id: '52', create_time: String(now), price: '99', qty: '4' };
  push('order', settled, now);
  push('usertrades', trade, now);
  assert.equal(rows.length, 5);
  push('order', { ...settled, executed_avg_price: '98' }, now);
  push('usertrades', { ...trade, price: '101' }, now);
  push('usertrades', { ...trade, create_time: undefined }, now);
  assert.equal(rows.length, 8);
});

function quote(venue: 'GATE' | 'BINANCE'): Quote {
  return { venue, symbol: legacyKoruSymbol(venue), at: now, ruleAt: now, capacityAt: now, markAt: now,
    bid: '10', ask: '10.01', mark: '10', bids: [['10', '1000']], asks: [['10.01', '1000']],
    error: null, capacity: null, capacityError: null, funding: null, nextFunding: null,
    rule: { step: '1', min: '1', minNotional: null, tick: '0.01', maxLimit: '100', maxMarket: '100', defaultLeverage: '10',
      tiers: [{ min: '0', max: '1000', leverage: '10', maintenance: '0.01', deduction: '0' },
        { min: '1000', max: '2000', leverage: '5', maintenance: '0.02', deduction: '10' }] } };
}
test('通用双腿、KORU、Maker 预留、市价对冲、部分读取和调仓按全户合约总量核算档位', () => {
  const m: Market = { gate: quote('GATE'), short: quote('BINANCE') };
  const peer = ledger(koru, '95', '-95'), self = ledger(koru);
  const a = projectAccount(snapshot({ positions: peer.owned }), scope(self, [peer]).ctx);
  assert.equal(pricePlan(m, plan, now, a).gate?.tier, 2);
  assert.match(pricePlan(m, plan, now, a).errors.join(' '), /档位/);
  assert.equal(computePairPricing(m, plan, a, {}, now).short?.tier, 2);
  assert.match(koruWaitRisk(m, plan, null, '0', '0', a) ?? '', /档位/);
  assert.match(pairWaitRisk(m, plan, null, {}, '0', a) ?? '', /档位/);
  assert.equal(makerReservation(m.gate, plan, a, '10', '10'), null);
  assert.match(checkMarketHedge(m, plan, now, '10', a).join(' '), /档位/);
  assert.match(checkMarketHedge(m, { ...plan, action: 'close' }, now, '1', a).join(' '), /可平/);
  const reb = computeRebalanceMetrics({ pair: { ...koru, ratioMode: 'notional' },
    account: a, owned: { ...flat(), GATE: '8', BINANCE: '-2' }, market: m, now, config: DEFAULT_REBALANCE_CONFIG });
  assert.equal(reb.legBNotionalUsd, '20.00');
  assert.equal(reb.tierHeadroomUsd, '10.00');
});
