// 资金费组合的真实持仓对照（src/fundingbook/holdings.ts、/api/fundingbook/holdings）：只读、身份不合并、未知不当零。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareHoldings, HOLDINGS_STALE_MS, type HoldingsView } from '../src/fundingbook/holdings.ts';
import { fundingBookHttp } from '../src/fundingbook/http.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/fundingbook/model.ts';
import type { StateView } from '../src/fundingbook/views.ts';
import type { HubPositions, Position, PositionsScope } from '../src/asset/positions-types.ts';
import type { ModuleRequest } from '../src/module-routes.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { readTokenScope } from '../src/read-token.ts';

const NOW = Date.parse('2026-12-07T08:00:00.000Z');
const fresh = new Date(NOW - 5_000).toISOString();
const old = new Date(NOW - HOLDINGS_STALE_MS - 1_000).toISOString();

const settings: Settings = {
  ...DEFAULT_SETTINGS, enabled: true, bases: ['BTC', 'ETH'],
  accounts: [
    { id: 'binance-1', venue: 'binance', mmrPct: 1, maxLeverage: 10, takerBps: 5 },
    { id: 'bybit-1', venue: 'bybit', mmrPct: 1, maxLeverage: 10, takerBps: 5.5 },
    { id: 'okx-1', venue: 'okx', mmrPct: 1, maxLeverage: 10, takerBps: 5 },
    { id: 'okx-2', venue: 'okx', mmrPct: 1, maxLeverage: 10, takerBps: 5 },
    { id: 'bitget-1', venue: 'bitget', mmrPct: 1, maxLeverage: 10, takerBps: 6 },
  ],
};
const roundAccount = (id: string, venue: string, positions: { base: string; qty: number }[]) => ({
  id, venue, equityBefore: 1000, equity: 1000, gross: 0, sigma: 0, mm: 0, required: 0, distance: null,
  positions: positions.map(item => ({ base: item.base, symbol: `${item.base}USDT`, notional: item.qty * 100, qty: item.qty, price: 100, adjustedApr: 0.01, shortApr: 0.01 })),
});
function stateView(): StateView {
  return {
    running: true, settings, venues: [] as unknown as StateView['venues'], collect: { done: 0, total: 0, errors: [] }, roundError: null,
    recovery: { settings: null, book: null }, solving: false, lastRoundAt: NOW - 60_000, nextRoundAt: NOW + 60_000,
    legs: ['binance', 'bybit', 'okx', 'bitget'].flatMap(venue => ['BTC', 'ETH'].map(base => ({ venue, base, symbol: `${base}USDT`, price: 100, currentApr: 0, shortApr: 0, longApr: 0, adjustedApr: 0, settlements: 10, coverageDays: 30, note: null }))),
    risk: { bases: ['BTC', 'ETH'], vol: [0.03, 0.04], corr: [[1, 0.8], [0.8, 1]], samples: [720, 720] },
    round: {
      id: 7, at: NOW - 60_000, capital: 5000, gross: 0, stepCount: 0, expectedApr: 0, optimisticApr: 0, horizonDays: 90, safetySigma: 5,
      income: 0, cost: 0, required: 0, lambda: 0, applied: true, bases: [], steps: [],
      accounts: [roundAccount('binance-1', 'binance', [{ base: 'BTC', qty: -0.5 }]), roundAccount('bybit-1', 'bybit', [{ base: 'BTC', qty: 0.5 }]),
        roundAccount('okx-1', 'okx', []), roundAccount('okx-2', 'okx', [{ base: 'ETH', qty: 2 }])],
    },
    rounds: [],
    book: { startedAt: NOW - 86_400_000, initialCapital: 5000, equity: 5000, funding: 0, fees: 0, realized: 0,
      accounts: [{ id: 'binance-1', cash: 1000, equity: 1000, funding: 0, fees: 0, realized: 0, positions: [{ base: 'BTC', symbol: 'BTCUSDT', qty: -0.4, entry: 100, price: 100, notional: -40, unrealized: 0 }] }] },
    checkedAt: NOW,
  };
}
function pos(symbol: string, side: Position['side'], quantity: string, quantityUnit: string, contractSize: string | null = '1'): Position {
  return { id: `${symbol}-${side}`, symbol, instrumentId: symbol, side, quantity, quantityUnit, contractSize, entryPrice: null, markPrice: null, notional: null,
    unrealizedPnl: null, leverage: null, liquidationPrice: null, priceCurrency: null, notionalCurrency: null, pnlCurrency: null, marginMode: null, sourceUpdatedAt: null };
}
const scope = (id: string, status: PositionsScope['status'], fetchedAt: string | null, positions: Position[] = []): PositionsScope =>
  ({ id, label: id, status, refreshing: false, fetchedAt, error: status === 'error' ? '读取失败' : null, positions });
function snapshot(overrides: Partial<Record<'binance' | 'bybit' | 'okx' | 'aster', HubPositions['exchanges'][number]['accounts']>> = {}): HubPositions {
  return { schemaVersion: 1, generatedAt: new Date(NOW).toISOString(), exchanges: [
    { id: 'binance', name: 'Binance', accounts: overrides.binance ?? [{ id: 'default', name: '默认账号', configured: true, revision: 'r1',
      scopes: [scope('um', 'live', fresh, [pos('BTCUSDT', 'short', '0.3', 'BTC')]), scope('cm', 'live', fresh), scope('options', 'live', fresh)] }] },
    { id: 'bybit', name: 'Bybit', accounts: overrides.bybit ?? [{ id: 'default', name: '默认账号', configured: true, revision: 'r2',
      scopes: [scope('linear-usdt', 'live', fresh, [pos('BTCUSDT', 'long', '0.3', 'BTC')]), scope('inverse', 'live', fresh)] }] },
    { id: 'okx', name: 'OKX', accounts: overrides.okx ?? [{ id: 'default', name: '默认账号', configured: true, revision: 'r3',
      scopes: [scope('SWAP', 'live', fresh, [pos('ETH-USDT-SWAP', 'long', '15', '张（ETH/张）', '0.1')]), scope('OPTION', 'unsupported', null)] }] },
    { id: 'aster', name: 'Aster', accounts: overrides.aster ?? [{ id: 'default', name: '默认账号', configured: false, revision: null, scopes: [scope('perpetual', 'unconfigured', null)] }] },
  ] };
}
const row = (view: HoldingsView, venue: string, base: string) => view.rows.find(item => item.venue === venue && item.base === base)!;

test('完整读取：按场所、账户、标的对齐，OKX 按合约乘数折成基础币，规划与模拟盘分列', () => {
  const view = compareHoldings(stateView(), { data: snapshot() }, NOW);
  assert.deepEqual([view.real.mode, view.plan.mode, view.paper.mode], ['live-readonly', 'simulated', 'simulated']);
  assert.deepEqual([view.real.source, view.plan.source, view.paper.source], ['asset-positions', 'fundingbook-round', 'fundingbook-paper']);
  const btc = row(view, 'binance', 'BTC');
  assert.deepEqual(btc.real.map(cell => [cell.accountKey, cell.completeness, cell.qty]), [['binance:default', 'complete', -0.3]]);
  assert.deepEqual(btc.targets, [{ account: 'binance-1', qty: -0.5 }]);
  assert.deepEqual(btc.paper, [{ account: 'binance-1', qty: -0.4 }]);
  assert.equal(btc.pairing!.diff!.toFixed(6), (-0.2).toFixed(6));
  assert.equal(btc.pairing!.basis, 'inferred');
  assert.equal(btc.real[0]!.oldestAt, fresh);
  // 读取成功且确实没有持仓：空仓为 0。
  assert.equal(row(view, 'binance', 'ETH').real[0]!.qty, 0);
  assert.equal(row(view, 'okx', 'ETH').real[0]!.qty, 1.5);
  assert.equal(view.plan.roundId, 7);
});

test('权益、可用保证金、维持保证金与合约规格是未知（null），不是 0', () => {
  const view = compareHoldings(stateView(), { data: snapshot() }, NOW);
  assert.deepEqual([...view.unknownFields], ['equity', 'availableMargin', 'maintenanceMargin', 'contractSpec']);
  for (const account of view.real.accounts) assert.deepEqual([account.equity, account.availableMargin, account.maintenanceMargin], [null, null, null]);
});

test('账户读取失败时持仓是未知而不是空仓', () => {
  const view = compareHoldings(stateView(), { data: snapshot({ binance: [{ id: 'default', name: '默认账号', configured: true, revision: 'r1',
    scopes: [scope('um', 'error', null), scope('cm', 'error', null), scope('options', 'error', null)] }] }) }, NOW);
  const cell = row(view, 'binance', 'BTC').real[0]!;
  assert.deepEqual([cell.completeness, cell.qty], ['failed', null]);
  assert.match(cell.reason!, /读取失败/);
  assert.equal(row(view, 'binance', 'BTC').pairing!.diff, null);
  assert.equal(row(view, 'binance', 'ETH').real[0]!.qty, null);
});

test('快照超过有效期标过期，部分范围失败标不完整，数量都为未知', () => {
  const stale = compareHoldings(stateView(), { data: snapshot({ bybit: [{ id: 'default', name: '默认账号', configured: true, revision: 'r2',
    scopes: [scope('linear-usdt', 'live', old, [pos('BTCUSDT', 'long', '0.3', 'BTC')]), scope('inverse', 'live', fresh)] }] }) }, NOW);
  const staleCell = row(stale, 'bybit', 'BTC').real[0]!;
  assert.deepEqual([staleCell.completeness, staleCell.qty, staleCell.oldestAt], ['stale', null, old]);
  assert.equal(stale.real.accounts.find(item => item.key === 'bybit:default')!.scopes[0]!.stale, true);
  const partial = compareHoldings(stateView(), { data: snapshot({ bybit: [{ id: 'default', name: '默认账号', configured: true, revision: 'r2',
    scopes: [scope('linear-usdt', 'live', fresh, [pos('BTCUSDT', 'long', '0.3', 'BTC')]), scope('inverse', 'error', null)] }] }) }, NOW);
  const partialCell = row(partial, 'bybit', 'BTC').real[0]!;
  assert.deepEqual([partialCell.completeness, partialCell.qty], ['partial', null]);
  assert.match(partialCell.reason!, /不完整/);
});

test('同一场所同一标的的不同账户各占一格，不合并，也不计算差额', () => {
  const two = (id: string, quantity: string) => ({ id, name: id === 'default' ? '默认账号' : '子账号', configured: true, revision: id,
    scopes: [scope('um', 'live', fresh, [pos('BTCUSDT', 'long', quantity, 'BTC')])] });
  const view = compareHoldings(stateView(), { data: snapshot({ binance: [two('default', '1'), two('sub', '2')] }) }, NOW);
  const btc = row(view, 'binance', 'BTC');
  assert.deepEqual(btc.real.map(cell => [cell.accountKey, cell.qty]), [['binance:default', 1], ['binance:sub', 2]]);
  assert.equal(btc.pairing, null);
  assert.match(btc.pairingNote!, /多个真实账户/);
  // 两个规划账户在同一场所时同样不对齐。
  assert.equal(row(view, 'okx', 'ETH').pairing, null);
  assert.deepEqual(row(view, 'okx', 'ETH').targets, [{ account: 'okx-1', qty: 0 }, { account: 'okx-2', qty: 2 }]);
});

test('符号、合约类型或乘数对不上的持仓标为未匹配，同名标的的数量变为未知', () => {
  const view = compareHoldings(stateView(), { data: snapshot({
    binance: [{ id: 'default', name: '默认账号', configured: true, revision: 'r1', scopes: [
      scope('um', 'live', fresh, [pos('BTCUSDC', 'long', '1', 'BTC'), pos('DOGEUSDT', 'long', '100', 'DOGE')]),
      scope('cm', 'live', fresh, [pos('ETHUSD_PERP', 'short', '3', 'contracts')])] }],
    okx: [{ id: 'default', name: '默认账号', configured: true, revision: 'r3', scopes: [scope('SWAP', 'live', fresh, [pos('BTC-USDT-SWAP', 'long', '5', '张（USD/张）', '100')])] }],
    aster: [{ id: 'default', name: '默认账号', configured: true, revision: 'r4', scopes: [scope('perpetual', 'live', fresh, [pos('BTCUSDT', 'long', '1', 'BTC')])] }],
  }) }, NOW);
  const reasons = Object.fromEntries(view.unmatched.map(item => [`${item.exchange}:${item.symbol}`, [item.base, item.reason]]));
  assert.deepEqual(reasons, {
    'binance:BTCUSDC': ['BTC', '合约代码对不上资金费组合的标的'],
    'binance:DOGEUSDT': [null, '合约代码对不上资金费组合的标的'],
    'binance:ETHUSD_PERP': ['ETH', '不是资金费组合使用的 USDT 永续'],
    'okx:BTC-USDT-SWAP': ['BTC', '合约乘数未知'],
  });
  for (const [venue, base] of [['binance', 'BTC'], ['binance', 'ETH'], ['okx', 'BTC']] as const) {
    const cell = row(view, venue, base).real[0]!;
    assert.equal(cell.qty, null, `${venue} ${base}`);
    assert.match(cell.reason!, /对不上的同名持仓/);
  }
  // 不对应场所的来源即使出现在快照里也不进对照。
  assert.equal(view.real.accounts.some(item => item.exchange === 'aster'), false);
});

test('资金费组合有、资产持仓读不到的场所，以及整份快照读不到时，真实持仓为未知', () => {
  const view = compareHoldings(stateView(), { data: snapshot() }, NOW);
  assert.deepEqual(row(view, 'bitget', 'BTC').real, []);
  assert.match(row(view, 'bitget', 'BTC').realNote!, /没有这个场所/);
  const down = compareHoldings(stateView(), { error: '资产持仓暂不可用，请稍后重试' }, NOW);
  assert.equal(down.real.available, false);
  for (const item of down.rows) { assert.deepEqual(item.real, []); assert.equal(item.realNote, '资产持仓暂不可用，请稍后重试'); }
});

test('对照不改规划与模拟盘的输入；没有本轮规划时目标为未知', () => {
  const state = stateView(), before = structuredClone(state), data = snapshot(), dataBefore = structuredClone(data);
  compareHoldings(state, { data }, NOW);
  assert.deepEqual(state, before);
  assert.deepEqual(data, dataBefore);
  const idle = compareHoldings({ ...stateView(), round: null, book: null, roundError: '缺少风险样本' }, { data: snapshot() }, NOW);
  assert.deepEqual(row(idle, 'binance', 'BTC').targets, [{ account: 'binance-1', qty: null }]);
  assert.deepEqual(row(idle, 'binance', 'BTC').paper, []);
  assert.equal(idle.plan.note, '缺少风险样本');
});

test('账户其它范围完整、但这一场所用到的 USDT 永续范围没有成功读取时，数量是未知而不是 0', () => {
  const view = compareHoldings(stateView(), { data: snapshot({
    bybit: [{ id: 'default', name: '默认账号', configured: true, revision: 'r2', scopes: [scope('linear-usdt', 'unsupported', null), scope('inverse', 'live', fresh)] }],
    okx: [{ id: 'default', name: '默认账号', configured: true, revision: 'r3', scopes: [scope('OPTION', 'unsupported', null)] }],
  }) }, NOW);
  for (const venue of ['bybit', 'okx']) {
    const cell = row(view, venue, 'BTC').real[0]!;
    assert.deepEqual([cell.completeness, cell.qty], ['complete', null], venue);
    assert.match(cell.reason!, /USDT 永续范围/);
  }
  assert.equal(row(view, 'bybit', 'BTC').pairing!.diff, null);
});

test('标的不在本轮规划里（没进风险模型或没有可用的腿）时目标是未知而不是 0', () => {
  const state = { ...stateView(), risk: { bases: ['BTC'], vol: [0.03], corr: [[1]], samples: [720] } };
  state.legs = state.legs.map(leg => leg.venue === 'bybit' && leg.base === 'BTC' ? { ...leg, note: '短窗口历史不足' } : leg);
  const view = compareHoldings(state, { data: snapshot() }, NOW);
  assert.deepEqual(row(view, 'binance', 'ETH').targets, [{ account: 'binance-1', qty: null }]);
  assert.match(row(view, 'binance', 'ETH').targetNote!, /不含这个标的/);
  assert.equal(row(view, 'binance', 'ETH').pairing!.diff, null);
  // 腿不可用、但本轮仍给了目标的，按本轮目标显示。
  assert.deepEqual(row(view, 'bybit', 'BTC').targets, [{ account: 'bybit-1', qty: 0.5 }]);
  assert.equal(row(view, 'bybit', 'BTC').targetNote, null);
  // 进了模型、腿可用、本轮没给仓位：目标确实是 0。
  assert.deepEqual(row(view, 'okx', 'BTC').targets, [{ account: 'okx-1', qty: 0 }, { account: 'okx-2', qty: 0 }]);
});

test('按交易所读取时某一家整次失败：只有这一场所的真实持仓为未知', () => {
  const data = snapshot();
  const view = compareHoldings(stateView(), { data: { ...data, exchanges: data.exchanges.filter(item => item.id !== 'okx') }, failedExchanges: ['okx'] }, NOW);
  assert.deepEqual(row(view, 'okx', 'ETH').real, []);
  assert.match(row(view, 'okx', 'ETH').realNote!, /读取失败/);
  assert.equal(row(view, 'binance', 'BTC').real[0]!.qty, -0.3);
});

function request(access: 'session' | 'read-token', path = '/api/fundingbook/holdings'): ModuleRequest {
  const base = { url: new URL(path, 'http://x'), method: 'GET', params: [], signal: new AbortController().signal,
    readJson: async () => assert.fail('GET 不读正文'), guardReply: () => {} };
  return (access === 'session' ? { ...base, access, sessionId: 's' } : { ...base, access }) as ModuleRequest;
}

test('/api/fundingbook/holdings：只读、只按 Binance/Bybit/OKX 各读一次持仓（不等待）、不发其他请求；只读令牌被拒', async t => {
  const calls: string[] = [];
  const views = {
    state: () => { calls.push('state'); return stateView(); },
    settings: () => assert.fail('不保存参数'), plan: () => assert.fail('不触发规划'), reset: () => assert.fail('不重置模拟盘'), round: () => assert.fail('不读轮次'),
    failure: () => ({ status: 500, body: { code: 'internal', message: 'x' }, internal: false }),
  };
  const reads: unknown[] = [];
  let fetched = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { fetched++; throw new Error('不应联网'); }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  const http = registerModuleHttp([fundingBookHttp(views, { positions: async options => {
    reads.push({ exchange: options.exchange, wait: options.wait });
    const all = snapshot();
    return { ...all, exchanges: all.exchanges.filter(item => item.id === options.exchange) };
  }, now: () => NOW })]);
  const route = http.match('GET', '/api/fundingbook/holdings')!;

  const denied = await route.handle(request('read-token'));
  assert.deepEqual(denied, { status: 403, body: { code: 'read_only', message: '真实持仓对照只对登录会话开放' } });
  assert.deepEqual([calls, reads], [[], []]);
  assert.equal(readTokenScope(new URL('/api/fundingbook/holdings', 'http://x')), null);

  const reply = await route.handle(request('session')) as { status: number; body: HoldingsView };
  assert.equal(reply.status, 200);
  assert.equal(row(reply.body, 'binance', 'BTC').real[0]!.qty, -0.3);
  // 只按交易所读 Binance、Bybit、OKX，各一次，都不等待；不带 exchange 的全量读取（会驱动 Aster、Variational 等刷新）为零。
  assert.deepEqual([calls, reads, fetched], [['state'], [{ exchange: 'binance', wait: false }, { exchange: 'bybit', wait: false }, { exchange: 'okx', wait: false }], 0]);
  // 账户标识只有别名与稳定编号，不含凭据摘要与持仓编号。
  const text = JSON.stringify(reply.body);
  assert.equal(text.includes('"revision"'), false);
  assert.equal(text.includes('BTCUSDT-short'), false);
});

test('/api/fundingbook/holdings：资产账本未启用或读取抛错时仍应答，真实持仓标为不可用', async () => {
  const views = { state: () => stateView(), settings: () => ({}), plan: () => ({}), reset: () => ({}), round: () => ({}),
    failure: () => ({ status: 500, body: { code: 'internal', message: 'x' }, internal: false }) };
  const none = await registerModuleHttp([fundingBookHttp(views)]).match('GET', '/api/fundingbook/holdings')!.handle(request('session')) as { status: number; body: HoldingsView };
  assert.deepEqual([none.status, none.body.real.available, none.body.real.error], [200, false, '资产账本未启用，读不到真实持仓']);
  const broken = await registerModuleHttp([fundingBookHttp(views, { positions: async () => { throw new Error('boom'); } })]).match('GET', '/api/fundingbook/holdings')!.handle(request('session')) as { status: number; body: HoldingsView };
  assert.deepEqual([broken.status, broken.body.real.available, broken.body.real.error], [200, false, '资产持仓暂不可用，请稍后重试']);
  const one = await registerModuleHttp([fundingBookHttp(views, { positions: async options => {
    if (options.exchange === 'bybit') throw new Error('boom');
    const all = snapshot();
    return { ...all, exchanges: all.exchanges.filter(item => item.id === options.exchange) };
  }, now: () => NOW })]).match('GET', '/api/fundingbook/holdings')!.handle(request('session')) as { status: number; body: HoldingsView };
  assert.equal(one.body.real.available, true);
  assert.match(row(one.body, 'bybit', 'BTC').realNote!, /读取失败/);
  assert.equal(row(one.body, 'binance', 'BTC').real[0]!.qty, -0.3);
});
