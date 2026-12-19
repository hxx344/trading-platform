// DEX 价差模块账户资产、持仓、成交、资金费与盈亏汇总（docs/dexspread.md 第 14 节）：
// 覆盖完整账户解析、Entropy/Lighter 历史解析与有界翻页、401 重试、SQLite 快照隔离与清理、
// 引擎刷新冷却与在途失效（L089/L207）、隐私脱敏与只读令牌隔离（D4）。全部使用替身应答，不连外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import type { DexAccountsState } from '../src/dex/keys.ts';
import { accountCurve, sampleEquity, sampleExtrema } from '../src/varlighter/account-curves.ts';
import { createAccountCurveReader } from '../src/varlighter/account-curve-cache.ts';
import { routePage, varLighterViews } from '../src/dex/host.ts';

test('权益采样保留同桶的回撤和峰值，低点数仍保留缺口，盈亏按自身读数采样', () => {
  const minute = 60_000;
  const values = [100, 50, 180, 110, 105, 99, 107, 100];
  const list = values.map((equity, i) => ({ t: i * 5 * minute, equity }));
  assert.deepEqual(sampleEquity(list, 4).map(p => p.equity), [100, 50, 180, 100]);
  assert.deepEqual(sampleEquity(list, 1), [list.at(-1)]);
  assert.deepEqual(sampleEquity(list, 0), []);
  const pnl = list.map(p => ({ at: p.t, pnlUsd: p.equity - 100 }));
  assert.deepEqual(sampleExtrema(pnl, 4, p => p.at, p => p.pnlUsd).map(p => p.pnlUsd), [0, -50, 80, 0]);
  const slow = list.filter((_, i) => i !== 3 && i !== 4);
  for (const series of [[slow], [list, slow], [slow, slow]]) {
    const curve = accountCurve(series, 3 * minute, 5 * minute);
    assert.equal(curve.coverage.gaps, 1);
    assert.deepEqual(curve.coverage.lastGap, { from: 10 * minute, to: 25 * minute });
    const [first, last] = sampleEquity(curve.points, 2);
    assert.equal(first?.t, 0);
    assert.ok(last && last.gapBefore! > 10 * minute && last.gapBefore! < 25 * minute);
  }
});
import { readTokenAllows, readTokenScope } from '../src/read-token.ts';
import {
  ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS, ACCOUNT_SNAPSHOT_GAP_MS, ACCOUNT_STALE_MS, SETTINGS_KEY, createVarLighterEngine,
} from '../src/varlighter/engine.ts';
import { DEFAULT_GLOBAL } from '../src/varlighter/strategy.ts';
import {
  fetchAccount, fetchAccountHistory, fetchPositions, parseEntropyAccount, parseEntropyFunding, parseEntropyTrades,
  parseLighterAccount, parseLighterFunding, parseLighterPnl, parseLighterTrades,
} from '../src/varlighter/accounts.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import { accountHashOf, createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';

const T0 = Date.parse('2026-11-27T15:00:00Z');
const ACCOUNT = 987654, RH_ACCOUNT = 876543;
const ADDRESS = '0x00000000000000000000000000000000000000ab';
const LIGHTER_KEY = 'ab'.repeat(40), ENTROPY_KEY = '0x' + '11'.repeat(32);
const AUTH_SECRET = 'lighter-secret-auth-token-998877';

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const silent = (): SocketLike => { const s: SocketLike = { readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { s.readyState = 3; } }; return s; };

test('零点权益摘要与全量合计的同轮规则一致，覆盖同刻、30 秒连锁合并、错开时间与空场所', t => {
  const store = openVarLighterStore(':memory:');
  t.after(() => store.close());
  const cases: number[][][] = [[[]], [[0]], [[0, 1]], [[0, 300], []], [[0, 600, 1200], [241, 841, 1441]],
    [[0, 300], [0, 300]], [[0, 300, 600], [26, 327, 620], [48, 350, 648]], [[0, 300], [180, 480]], [[0, 300], [181, 481]]];
  let seed = 41;
  const random = () => (seed = (seed * 48271) % 2147483647);
  for (let n = 0; n < 32; n++) cases.push(Array.from({ length: 2 + n % 2 }, () => Array.from({ length: 6 }, () => random() % 1500)));
  for (const [n, series] of cases.entries()) {
    const scopes = series.map((_, i) => ({ venue: ['rh', 'entropy', 'lighter'][i]!, hash: String(n) }));
    const points = series.map((list, i) => [...new Set(list)].sort((a, b) => a - b).map(time => {
      const at = T0 + time * 1000, equity = i + 1, scope = scopes[i]!;
      store.addAccountSnapshot({ venue: scope.venue, accountHash: scope.hash, at, equity, collateral: 100, available: 100, unrealizedPnl: 0, positions: 0 });
      return { t: at, equity };
    }));
    for (const since of [T0 - 1, T0 + 50_000]) {
      const actual = createAccountCurveReader(store, ACCOUNT_STALE_MS, ACCOUNT_SNAPSHOT_GAP_MS)(scopes, since, 0);
      const expected = accountCurve(points.map(rows => rows.filter(row => row.t >= since)), ACCOUNT_STALE_MS, ACCOUNT_SNAPSHOT_GAP_MS);
      assert.equal(actual.complete, expected.coverage.samples >= 2, `case ${n} cutoff ${since}`);
    }
  }
});

test('25,908 行权益：零点冷读只取索引摘要、300 点冷读两列，10 秒轮询复用结果并随换号、窗口、补录与清理失效', t => {
  const dir = makeTempDir('dex-equity-'), file = path.join(dir, 'varlighter.sqlite');
  const store = openVarLighterStore(file), state: DexAccountsState = { accounts: { lighter: { accountIndex: 31 }, rh: { accountIndex: 32 }, entropy: { address: ADDRESS } }, problem: null };
  let clock = T0;
  const engine = createVarLighterEngine({ store, accounts: () => state, now: () => clock, connect: silent, fetchImpl: async () => { throw new Error('离线用例'); } });
  t.after(() => { engine.close(); removeTempDir(dir); });
  const indices = ['lighter', 'rh', 'entropy'] as const;
  const since = T0 - 30 * 86_400_000, start = since + 8 * 60_000;
  const put = (venue: typeof indices[number], at: number, equity: number) => store.addAccountSnapshot({ venue, accountHash: accountHashOf(venue, state.accounts)!, at, equity, collateral: 100, available: 100, unrealizedPnl: 0, positions: 0 });
  store.writeLiveTransaction(() => {
    for (const [n, venue] of indices.entries()) for (let i = 0; i < 8636; i++) put(venue, start + i * 300_000 + n * 5_000, 100 + Math.sin(i));
  });
  const wide = t.mock.method(store, 'accountSnapshots'), points = t.mock.method(store, 'accountEquityPoints');
  const bounds = t.mock.method(store, 'accountEquityBounds'), rounds = t.mock.method(store, 'accountCompleteRounds');
  const view = (max: number) => engine.views.accounts({ points: max, trades: 0, funding: 0, live: false });
  const timing = (name: string, work: () => void) => { const before = performance.now(); work(); t.diagnostic(`${name}: ${(performance.now() - before).toFixed(3)} ms`); };
  timing('25,908 行冷读 points=0', () => { const result = view(0); assert.ok(result.equityComplete); assert.equal(result.equityCoverage, undefined); assert.deepEqual(result.equityCurve, []); });
  assert.equal(bounds.mock.callCount(), 3); assert.equal(points.mock.callCount(), 0);
  assert.equal(rounds.mock.callCount(), 1);
  assert.deepEqual(rounds.mock.calls.map(call => call.result?.length), [2]);
  timing('25,908 行冷读 points=300', () => {
    const result = view(300); assert.ok(result.equityComplete); assert.equal(result.equityCoverage!.samples, 8636);
    assert.ok(result.equityCurve.length <= 300);
  });
  const projected = points.mock.calls.flatMap(call => call.result ?? []);
  assert.equal(projected.length, 25_908); assert.deepEqual(Object.keys(projected[0]!).sort(), ['equity', 't']);
  timing('模拟 20 次十秒轮询（points=0 和 300 交替）', () => {
    for (let n = 0; n < 20; n++) { clock += 10_000; assert.ok(view(n % 2 ? 300 : 0).equityComplete); }
  });
  assert.deepEqual([points.mock.callCount(), bounds.mock.callCount(), wide.mock.callCount()], [3, 3, 0]);
  // 同一时刻重复写不改变结果；其他账户的写入也不清空当前账户的展示结果。
  put('lighter', start, 900);
  store.addAccountSnapshot({ venue: 'lighter', accountHash: 'different', at: clock, equity: 50, collateral: 50, available: 50, unrealizedPnl: 0, positions: 0 });
  view(300); assert.equal(points.mock.callCount(), 3);
  put('lighter', start + 60_000, 9999);
  assert.ok(view(300).venues.find(v => v.venue === 'lighter')!.equityCurve.some(p => p.equity === 9999));
  assert.equal(points.mock.callCount(), 6);
  clock = T0 + 8 * 60_000 + 1;
  assert.equal(view(300).venues.find(v => v.venue === 'lighter')!.equityCoverage!.from, start + 60_000);
  assert.equal(points.mock.callCount(), 9);
  state.accounts.rh = { accountIndex: 99 };
  assert.equal(view(0).equityComplete, false);
  assert.deepEqual(view(300).venues.find(v => v.venue === 'rh')!.equityCurve, []);
  state.accounts.rh = { accountIndex: 32 }; assert.ok(view(0).equityComplete);
  const raw = new DatabaseSync(file);
  try { raw.prepare('DELETE FROM account_snapshots WHERE venue=? AND account_hash=?').run('rh', accountHashOf('rh', state.accounts)!); }
  finally { raw.close(); }
  assert.equal(view(300).equityComplete, false, '另一连接的实际变更使旧图失效');
  store.pruneAccountSnapshots(clock + 30 * 86_400_000);
  assert.equal(view(300).venues.find(v => v.venue === 'lighter')!.equityCurve.length, 0);
  assert.equal(wide.mock.callCount(), 0);
});

test('完整账户解析：Lighter 权益/杠杆/强平价/资产与异常可选字段回退', () => {
  const lighter = parseLighterAccount({
    code: 200,
    accounts: [{
      account_index: ACCOUNT,
      collateral: '300.25',
      available_balance: '250.50',
      total_asset_value: '312.80',
      assets: [
        { symbol: 'USDC', balance: '300.25', locked_balance: '12.5' },
        { asset_id: 2, balance: '0', locked_balance: '0' },
      ],
      positions: [
        {
          market_id: 0, symbol: 'ETH', sign: 1, position: '0.1', avg_entry_price: '3400', position_value: '352.5',
          unrealized_pnl: '12.55', realized_pnl: '3.2', initial_margin_fraction: '10.00', liquidation_price: '0', margin_mode: 0, allocated_margin: '35.25',
        },
        { market_id: 1, symbol: 'BTC', sign: -1, position: '0', position_value: '0' },
      ],
    }],
  }, ACCOUNT);
  assert.deepEqual(lighter, {
    collateral: 300.25, available: 250.5, equity: 312.8, marginUsed: 312.8 - 250.5, unrealizedPnl: 12.55,
    assets: [{ symbol: 'USDC', balance: 300.25, locked: 12.5 }],
    positions: [{
      symbol: 'ETH', size: 0.1, valueUsd: 352.5, entryPrice: 3400, unrealizedPnl: 12.55, realizedPnl: 3.2,
      liquidationPrice: null, leverage: 10, marginMode: 'cross', marketId: 0,
    }],
  });

  // 防御修复：空仓挂单/锁仓与全仓 allocated_margin:"0" 不得遮蔽真实占用；allocated_margin 更大时取较大值。
  const emptyWithOpenOrders = parseLighterAccount({
    code: 200,
    accounts: [{
      account_index: ACCOUNT,
      collateral: '500',
      available_balance: '100',
      total_asset_value: '500',
      positions: [],
    }],
  }, ACCOUNT);
  assert.equal(emptyWithOpenOrders.marginUsed, 400, '空仓但挂单占满可用余额时 marginUsed 必须反映 equity - available');

  const crossZeroAlloc = parseLighterAccount({
    code: 200,
    accounts: [{
      account_index: ACCOUNT,
      collateral: '1000',
      available_balance: '150',
      total_asset_value: '1000',
      positions: [{
        market_id: 0, symbol: 'NVDA', sign: 1, position: '5', avg_entry_price: '100', position_value: '500',
        unrealized_pnl: '0', initial_margin_fraction: '10', liquidation_price: '80', margin_mode: 0, allocated_margin: '0',
      }],
    }],
  }, ACCOUNT);
  assert.equal(crossZeroAlloc.marginUsed, 850, '全仓 allocated_margin:"0" 不得覆盖 equity - available');

  const allocHigher = parseLighterAccount({
    code: 200,
    accounts: [{
      account_index: ACCOUNT,
      collateral: '300',
      available_balance: '280',
      total_asset_value: '300',
      positions: [{
        market_id: 0, symbol: 'ETH', sign: 1, position: '0.1', avg_entry_price: '3400', position_value: '340',
        unrealized_pnl: '0', initial_margin_fraction: '10', liquidation_price: '0', margin_mode: 1, allocated_margin: '35.25',
      }],
    }],
  }, ACCOUNT);
  assert.equal(allocHigher.marginUsed, 35.25, 'allocated_margin 大于 derivedMargin 时取 allocated_margin');

  // 可选字段坏值不拖垮持仓读取，保守降级为 null。
  const degraded = parseLighterAccount({
    code: 200,
    accounts: [{
      account_index: 1, collateral: '100', available_balance: '90', total_asset_value: 'bad',
      positions: [{ market_id: -1, symbol: 'NVDA', sign: -1, position: '1', position_value: '-180', unrealized_pnl: 'bad', initial_margin_fraction: '0', liquidation_price: '250', margin_mode: 9 }],
    }],
  }, 1);
  assert.equal(degraded.equity, 100);
  assert.equal(degraded.unrealizedPnl, null);
  assert.equal(degraded.marginUsed, null);
  assert.equal(degraded.positions[0]!.leverage, null);
  assert.equal(degraded.positions[0]!.liquidationPrice, 250);
  assert.equal(degraded.positions[0]!.marginMode, null);

  const entropy = parseEntropyAccount({
    marginSummary: { accountValue: '512.40', totalMarginUsed: '18.20' },
    withdrawable: '480.10',
    assetPositions: [{
      type: 'oneWay',
      position: { coin: 'io:NVDA', szi: '-0.2', positionValue: '36.40', entryPx: '183.5', unrealizedPnl: '0.3', liquidationPx: '240', leverage: { type: 'isolated', value: 5 } },
    }],
  });
  assert.deepEqual(entropy, {
    collateral: 512.4, available: 480.1, equity: 512.4, marginUsed: 18.2, unrealizedPnl: 0.3, assets: [],
    positions: [{
      symbol: 'io:NVDA', size: -0.2, valueUsd: 36.4, entryPrice: 183.5, unrealizedPnl: 0.3, realizedPnl: null,
      liquidationPrice: 240, leverage: 5, marginMode: 'isolated', marketId: null,
    }],
  });
});

test('成交与资金费解析：Entropy 仅保留 io:、非 USDC 手续费置空；Lighter 身份与角色核对', () => {
  const fills = parseEntropyTrades([
    { tid: 1, coin: 'io:NVDA', px: '180.5', sz: '0.5', side: 'A', dir: 'Open Short', crossed: true, fee: '0.04', feeToken: 'USDC', closedPnl: '0', time: T0 },
    { tid: 2, coin: 'io:AAPL', px: '220', sz: '0.2', side: 'B', dir: 'Close Short', crossed: false, fee: '0.001', feeToken: 'HYPE', closedPnl: '1.2', time: T0 + 1000 },
    { tid: 3, coin: 'BTC', px: '98000', sz: '0.1', side: 'B', crossed: true, fee: '2', feeToken: 'USDC', closedPnl: '5', time: T0 + 2000 },
    { tid: 4, coin: 'xyz:NVDA', px: '180', sz: '0.1', side: 'B', crossed: true, fee: '0.1', feeToken: 'USDC', closedPnl: '0', time: T0 + 3000 },
  ]);
  assert.equal(fills.length, 2);
  assert.deepEqual(fills[0], {
    id: 'entropy:1', venue: 'entropy', symbol: 'io:NVDA', side: 'sell', dir: 'Open Short', role: 'taker',
    price: 180.5, qty: 0.5, notionalUsd: 90.25, feeUsd: 0.04, realizedPnlUsd: 0, at: T0,
  });
  assert.equal(fills[1]!.role, 'maker');
  assert.equal(fills[1]!.feeUsd, null, '非 USDC 手续费不误当 USDC');
  assert.throws(() => parseEntropyTrades({ bad: true }), /格式无效/);

  const eFunding = parseEntropyFunding([
    { time: T0, hash: '0x1', delta: { type: 'funding', coin: 'io:NVDA', usdc: '0.025', szi: '-0.5', fundingRate: '0.0001' } },
    { time: T0, hash: '0x2', delta: { type: 'funding', coin: 'BTC', usdc: '-1.5', szi: '0.1', fundingRate: '0.0001' } },
  ]);
  assert.equal(eFunding.length, 1);
  assert.deepEqual(eFunding[0], { id: 'entropy-f:0x1:io:NVDA:1795791600000', venue: 'entropy', symbol: 'io:NVDA', side: 'short', positionSize: -0.5, rate: 0.0001, amountUsd: 0.025, at: T0 });

  const names = new Map([[0, 'ETH'], [110, 'NVDA']]);
  const lTrades = parseLighterTrades({
    code: 200,
    next_cursor: 'c1',
    trades: [
      { trade_id: 10, market_id: 0, size: '0.2', price: '3500', usd_amount: '700', bid_account_id: ACCOUNT, ask_account_id: 22, is_maker_ask: true, taker_fee: '0', maker_fee: '0', timestamp: Math.floor(T0 / 1000), bid_account_pnl: '-1.25', ask_account_pnl: '9' },
      { trade_id: 11, market_id: 110, size: '1', price: '180', bid_account_id: 33, ask_account_id: ACCOUNT, is_maker_ask: true, taker_fee: '50', maker_fee: '20', timestamp: T0 + 1000, bid_account_pnl: '7', ask_account_pnl: '0.5' },
      { trade_id: 12, market_id: 0, size: '1', price: '3500', bid_account_id: 99, ask_account_id: 88, is_maker_ask: false, timestamp: T0 + 2000 },
    ],
  }, ACCOUNT, names, 'lighter');
  assert.equal(lTrades.truncated, true);
  assert.equal(lTrades.trades.length, 2, '非本账户成交被跳过');
  assert.deepEqual([lTrades.trades[0]!.symbol, lTrades.trades[0]!.side, lTrades.trades[0]!.role, lTrades.trades[0]!.feeUsd, lTrades.trades[0]!.at], ['ETH', 'buy', 'taker', 0, T0]);
  assert.deepEqual([lTrades.trades[1]!.symbol, lTrades.trades[1]!.side, lTrades.trades[1]!.role, lTrades.trades[1]!.feeUsd], ['NVDA', 'sell', 'maker', null]);
  assert.deepEqual(lTrades.trades.map(trade => trade.realizedPnlUsd), [-1.25, 0.5], '已实现盈亏取本账户一侧：买入取 bid_account_pnl，卖出取 ask_account_pnl');

  const lFunding = parseLighterFunding({
    code: 200,
    position_fundings: [{ funding_id: 5, market_id: 0, timestamp: Math.floor(T0 / 1000), position_side: 'long', position_size: '0.2', rate: '0.0001', change: '-0.07' }],
  }, names, 'rh');
  assert.equal(lFunding.truncated, false);
  assert.deepEqual(lFunding.funding[0], { id: 'rh-f:5', venue: 'rh', symbol: 'ETH', side: 'long', positionSize: 0.2, rate: 0.0001, amountUsd: -0.07, at: T0 });

  const lPnl = parseLighterPnl({ code: 200, pnl: [{ timestamp: Math.floor((T0 + 86_400_000) / 1000), trade_pnl: '4.5' }, { timestamp: Math.floor(T0 / 1000), trade_pnl: '-1.2' }] });
  assert.deepEqual(lPnl, [{ at: T0, pnlUsd: -1.2, equityUsd: null }, { at: T0 + 86_400_000, pnlUsd: 4.5, equityUsd: null }]);
});

test('合成账单经历史入口保留主网与 RH 未知金额，Entropy 净额只计完整成交', async () => {
  const signalFor = () => new AbortController().signal;
  for (const venue of ['lighter', 'rh'] as const) {
    const accountIndex = venue === 'lighter' ? ACCOUNT : RH_ACCOUNT;
    const trade = { size: '1', price: '100', market_id: 1, timestamp: T0, bid_account_id: accountIndex, ask_account_id: 1 };
    const rows = [
      { ...trade, trade_id: 'open', is_maker_ask: false, maker_fee: '0', bid_account_pnl: '0' },
      { ...trade, trade_id: 'sell', bid_account_id: 1, ask_account_id: accountIndex, is_maker_ask: false, taker_fee: '5', ask_account_pnl: '-2', bid_account_pnl: '99' },
      { ...trade, trade_id: 'buy', bid_account_pnl: '3', ask_account_pnl: '-88', taker_fee: '0', maker_fee: '5' },
      { ...trade, trade_id: 'both-zero', maker_fee: '0', taker_fee: '0' },
      { ...trade, trade_id: 'one-unknown', maker_fee: '0' },
    ];
    const history = await fetchAccountHistory({ venue, accounts: { [venue]: { accountIndex } }, now: T0, signalFor,
      authToken: async () => 'fixture', fetchImpl: async url => {
        switch (new URL(String(url)).pathname.split('/').at(-1)) {
          case 'trades': return json({ code: 200, trades: rows });
          case 'positionFunding': return json({ code: 200, position_fundings: [{ timestamp: T0, market_id: 1, change: '-0.25' }] });
          case 'pnl': return json({ code: 200, pnl: [{ timestamp: T0, trade_pnl: '7' }] });
          default: throw new Error('unexpected fixture route');
        }
      } });
    assert.deepEqual(history.trades.map(tr => [tr.id, tr.side, tr.realizedPnlUsd, tr.feeUsd]), [
      [venue + ':open', 'buy', 0, 0], [venue + ':sell', 'sell', -2, null], [venue + ':buy', 'buy', 3, null],
      [venue + ':both-zero', 'buy', null, 0], [venue + ':one-unknown', 'buy', null, null],
    ]);
    assert.deepEqual(history.summary, { tradeCount: 5, volumeUsd: 500, realizedPnlUsd: null, feeUsd: null, fundingUsd: -0.25 });
    assert.equal(history.pnlSeries[0]?.pnlUsd, 7, '场所独立提供的曲线仍可展示');
  }
  for (const [closedPnl, feeToken, expected] of [['3', 'USDC', 2.5], ['3', 'HYPE', null], ['3', undefined, null], [undefined, 'USDC', null]] as const) {
    const history = await fetchAccountHistory({ venue: 'entropy', accounts: { entropy: { address: ADDRESS } }, now: T0, signalFor,
      fetchImpl: async (_url, init) => json(JSON.parse(String(init?.body)).type === 'userFillsByTime'
        ? [{ tid: 1, coin: 'io:TEST', px: '100', sz: '0.5', side: 'A', dir: 'Close Long', closedPnl, fee: '0.25', feeToken, time: T0 }]
        : [{ time: T0, delta: { type: 'funding', coin: 'io:TEST', usdc: '-0.25' } }]) });
    assert.deepEqual([history.trades.length, history.summary.volumeUsd, history.summary.fundingUsd], [1, 50, -0.25]);
    assert.equal(history.summary.realizedPnlUsd, closedPnl === undefined ? null : 3);
    assert.equal(history.summary.feeUsd, feeToken === 'USDC' ? 0.25 : null);
    if (expected === null) { assert.match(history.pnlError!, /不完整/); assert.deepEqual(history.pnlSeries, []); }
    else { assert.equal(history.pnlError, null); assert.equal(history.pnlSeries.at(-1)?.pnlUsd, expected); }
  }
});

test('history 拉取：Entropy 满页翻页与不前进截断（L093）；Lighter 无鉴权不发请求、401 刷新重试', async () => {
  const signalFor = () => new AbortController().signal;
  // Entropy：第一页 2000 条（含主盘 BTC）且时间推进，第二页 1 条且 funding 失败（部分失败不丢成交，pnlSeries 置空）。
  let fillPage = 0;
  const entropyFetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string; startTime: number };
    if (body.type === 'userFillsByTime') {
      fillPage++;
      if (fillPage === 1) {
        return json([
          { tid: 1, coin: 'io:NVDA', px: '100', sz: '1', side: 'B', crossed: true, fee: '0.05', feeToken: 'USDC', closedPnl: '0', time: T0 - 5000 },
          ...Array.from({ length: 1999 }, (_, i) => ({ tid: 100 + i, coin: 'BTC', px: '90000', sz: '0.01', side: 'B', crossed: true, fee: '0.1', feeToken: 'USDC', closedPnl: '0', time: T0 - 4000 })),
        ]);
      }
      return json([{ tid: 2, coin: 'io:NVDA', px: '102', sz: '1', side: 'A', crossed: true, fee: '0.05', feeToken: 'USDC', closedPnl: '2.0', time: T0 - 1000 }]);
    }
    return json({}, 500);
  }) as unknown as typeof fetch;

  const partial = await fetchAccountHistory({ fetchImpl: entropyFetch, signalFor, venue: 'entropy', accounts: { entropy: { address: ADDRESS } }, now: T0 });
  assert.equal(partial.trades.length, 2);
  assert.equal(partial.tradesTruncated, false);
  assert.equal(partial.fundingError, 'HTTP 500');
  assert.equal(partial.pnlError, 'HTTP 500');
  assert.deepEqual(partial.pnlSeries, []);
  assert.deepEqual(partial.summary, { tradeCount: 2, volumeUsd: 202, feeUsd: 0.1, realizedPnlUsd: 2, fundingUsd: null });

  // P2-15：满页（2000 条）无论服务端返回最新 2000 降序还是最早 2000 升序，时间窗口二分均无损覆盖且不误判截断。
  for (const mode of ['newest_desc', 'oldest_asc'] as const) {
    const allFills = Array.from({ length: 2_600 }, (_, i) => ({
      tid: i + 1,
      coin: i === 0 || i === 1_300 || i === 2_599 ? 'io:NVDA' : 'BTC',
      px: '100',
      sz: '0.2',
      side: i % 2 === 0 ? 'B' : 'A',
      crossed: true,
      fee: '0',
      feeToken: 'USDC',
      closedPnl: '0',
      time: T0 - 25 * 86_400_000 + i * 800_000,
    }));
    const windows: [number, number][] = [];
    const bisectFetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { type: string; startTime: number; endTime: number };
      if (body.type === 'userFillsByTime') {
        windows.push([body.startTime, body.endTime]);
        const inWin = allFills.filter(f => f.time >= body.startTime && f.time <= body.endTime);
        const page = mode === 'newest_desc' ? [...inWin].reverse().slice(0, 2000) : inWin.slice(0, 2000);
        return json(page);
      }
      return json([]);
    }) as unknown as typeof fetch;
    const bisected = await fetchAccountHistory({ fetchImpl: bisectFetch, signalFor, venue: 'entropy', accounts: { entropy: { address: ADDRESS } }, now: T0 });
    assert.equal(bisected.tradesTruncated, false, `${mode}: 二分后 2600 条全覆盖不应标截断`);
    assert.equal(bisected.trades.length, 3, `${mode}: 早期/中期/晚期 3 笔 io:NVDA 成交均不得丢失`);
    assert.ok(windows.length >= 3, `${mode}: 满页必须触发时间窗口二分`);
  }

  // Lighter /trades 必须携带 sort_dir=desc，且若服务端异常按升序返回时保守保持 tradesTruncated=true（不误判完整）。
  const seenLighterUrls: string[] = [];
  const ascLighterFetch = (async (url: string) => {
    seenLighterUrls.push(url);
    if (url.includes('/trades')) {
      return json({
        code: 200,
        next_cursor: 'page2',
        trades: [
          { trade_id: 1, market_id: 0, size: '1', price: '100', bid_account_id: ACCOUNT, ask_account_id: 1, is_maker_ask: false, taker_fee: '0', maker_fee: '0', timestamp: T0 - 40 * 86_400_000 },
          { trade_id: 2, market_id: 0, size: '1', price: '100', bid_account_id: ACCOUNT, ask_account_id: 1, is_maker_ask: false, taker_fee: '0', maker_fee: '0', timestamp: T0 - 1_000 },
        ],
      });
    }
    if (url.includes('/positionFunding')) {
      return json({
        code: 200,
        next_cursor: 'page2',
        position_fundings: [
          { funding_id: 1, market_id: 0, timestamp: T0 - 1_000, position_side: 'long', position_size: '1', rate: '0.0001', change: '0.1' },
          { funding_id: 2, market_id: 0, timestamp: T0 - 40 * 86_400_000, position_side: 'long', position_size: '1', rate: '0.0001', change: '0.1' },
        ],
      });
    }
    return json({ code: 200, pnl: [] });
  }) as unknown as typeof fetch;
  const lighterSortCheck = await fetchAccountHistory({
    fetchImpl: ascLighterFetch, signalFor, venue: 'lighter', accounts: { lighter: { accountIndex: ACCOUNT } }, now: T0,
    authToken: async () => 'tok',
  });
  assert.ok(seenLighterUrls.some(u => u.includes('/trades') && u.includes('sort_dir=desc')), 'Lighter /trades 必须显式传 sort_dir=desc');
  assert.equal(lighterSortCheck.tradesTruncated, true, '升序回包即使含早于 cutoff 的条目也不得误清除 tradesTruncated');
  assert.equal(lighterSortCheck.fundingTruncated, false, '确认严格降序且末条早于 cutoff 时方可清除 fundingTruncated');

  // 满页且时间戳不前进：判定截断（L093）。
  const stuckFetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string; startTime: number };
    if (body.type === 'userFillsByTime') {
      return json(Array.from({ length: 2000 }, (_, i) => ({ tid: i, coin: 'io:NVDA', px: '100', sz: '0.1', side: 'B', crossed: true, fee: '0', feeToken: 'USDC', closedPnl: '0', time: body.startTime })));
    }
    return json([]);
  }) as unknown as typeof fetch;
  const stuck = await fetchAccountHistory({ fetchImpl: stuckFetch, signalFor, venue: 'entropy', accounts: { entropy: { address: ADDRESS } }, now: T0 });
  assert.equal(stuck.tradesTruncated, true);

  // Lighter：没有 authToken 时不发任何请求。
  let calls = 0;
  const noAuth = await fetchAccountHistory({ fetchImpl: (async () => { calls++; return json({}); }) as unknown as typeof fetch, signalFor, venue: 'lighter', accounts: { lighter: { accountIndex: ACCOUNT } }, now: T0 });
  assert.equal(calls, 0);
  assert.equal(noAuth.authRequired, true);

  // Lighter：401 时调用 authToken(true) 刷新并重试一次；错误中长数字与地址脱敏。
  const tokensSeen: string[] = [];
  let tokenVersion = 1;
  const lighterFetch = (async (url: string, init: RequestInit) => {
    const auth = (init.headers as Record<string, string>).authorization;
    tokensSeen.push(auth);
    if (auth === 'token-v1') return json({}, 401);
    if (url.includes('/trades')) return json({ code: 200, next_cursor: 'more', trades: [{ trade_id: 1, market_id: 0, size: '0.5', price: '100', usd_amount: '50', bid_account_id: ACCOUNT, ask_account_id: 1, bid_account_pnl: '3', is_maker_ask: false, taker_fee: '0', maker_fee: '0', timestamp: T0 }] });
    if (url.includes('/positionFunding')) return new Response('denied account ' + ACCOUNT, { status: 500 });
    return json({ code: 200, pnl: [{ timestamp: Math.floor(T0 / 1000), trade_pnl: '3.5' }] });
  }) as unknown as typeof fetch;
  const res = await fetchAccountHistory({
    fetchImpl: lighterFetch, signalFor, venue: 'lighter', accounts: { lighter: { accountIndex: ACCOUNT } }, now: T0,
    marketNames: new Map([[0, 'ETH']]),
    authToken: async force => { if (force) tokenVersion = 2; return `token-v${tokenVersion}`; },
  });
  assert.ok(tokensSeen.includes('token-v1') && tokensSeen.includes('token-v2'));
  assert.equal(res.trades.length, 1);
  assert.equal(res.trades[0]!.symbol, 'ETH');
  assert.equal(res.tradesTruncated, true);
  assert.deepEqual([res.trades[0]!.realizedPnlUsd, res.summary.feeUsd, res.summary.realizedPnlUsd], [3, null, null]);
  assert.equal(res.pnlSeries.length, 1);
  assert.ok(res.fundingError && !res.fundingError.includes(String(ACCOUNT)));
});

test('账户视图只汇总完整来源：Entropy 成交或资金费分页截断，保留原始样本；完整乱序回包恢复累计净额', async t => {
  let fillsCut = false, fundingCut = false;
  const early = T0 - 60_000, late = T0 - 1_000;
  const trade = { coin: 'io:TEST', px: '100', sz: '1', side: 'A', fee: '1', feeToken: 'USDC', closedPnl: '6' };
  const funding = { delta: { type: 'funding', coin: 'io:TEST', usdc: '-2' } };
  const engine = createVarLighterEngine({
    store: openVarLighterStore(':memory:'), now: () => T0, connect: silent,
    accounts: () => ({ accounts: { entropy: { address: ADDRESS } }, problem: null }),
    fetchImpl: async (_url, init) => {
      const { type } = JSON.parse(String(init.body));
      if (type === 'userFillsByTime') {
        const first = { ...trade, tid: 1, time: early };
        if (fillsCut) return json(Array(2000).fill(first)); // 翻页重复同一条，游标停止前进
        return json([{ ...trade, tid: 2, time: late }, first, first]);
      }
      assert.equal(type, 'userFunding');
      const first = { ...funding, hash: 'first', time: early };
      if (fundingCut) return json(Array(500).fill(first));
      return json([{ ...funding, hash: 'last', time: late }, first, first]);
    },
  });
  t.after(() => engine.close());
  const views = varLighterViews({ engine, error: null });
  for (const [truncateFills, truncateFunding] of [[true, false], [false, true], [true, true], [false, false]]) {
    fillsCut = truncateFills; fundingCut = truncateFunding;
    await engine.refreshAccountHistory(() => new AbortController().signal);
    const response = await routePage(views, { method: 'GET', path: 'accounts', query: [] }, () => {});
    assert.equal(response.status, 200);
    const view = response.body as ReturnType<typeof engine.views.accounts>;
    const venue = view.venues.find(row => row.venue === 'entropy')!;
    assert.deepEqual([venue.tradesTruncated, venue.fundingTruncated], [fillsCut, fundingCut]);
    assert.deepEqual(view.trades.map(row => [row.at, row.realizedPnlUsd, row.feeUsd]), (fillsCut ? [early] : [late, early]).map(at => [at, 6, 1]));
    assert.deepEqual(view.funding.map(row => [row.at, row.amountUsd]), (fundingCut ? [early] : [late, early]).map(at => [at, -2]));
    assert.deepEqual(venue.summary, { tradeCount: fillsCut ? 1 : 2, volumeUsd: fillsCut ? 100 : 200,
      feeUsd: fillsCut ? null : 2, realizedPnlUsd: fillsCut ? null : 12, fundingUsd: fundingCut ? null : -4 });
    assert.deepEqual([view.totals.feeUsd30d, view.totals.realizedPnlUsd30d, view.totals.fundingUsd30d],
      [venue.summary.feeUsd, venue.summary.realizedPnlUsd, venue.summary.fundingUsd]);
    assert.deepEqual(view.totals.realizedVenues, fillsCut ? [] : ['entropy']);
    assert.deepEqual(view.totals.fundingVenues, fundingCut ? [] : ['entropy']);
    if (fillsCut || fundingCut) {
      const sources = [fillsCut && '成交', fundingCut && '资金费'].filter(Boolean).join('、');
      assert.ok(venue.pnlError?.includes(sources));
      assert.deepEqual(venue.pnlCurve, []);
    } else {
      assert.equal(venue.pnlError, null);
      assert.deepEqual(venue.pnlCurve.map(row => [row.at, row.pnlUsd]), [[early, 3], [late, 6]]);
    }
  }
});

test('账户明细在所选场所内取最近 200 条，独立的分页截断仍保留已读记录', async t => {
  const scalpAddress = '0x' + '22'.repeat(20);
  let truncateFills = true;
  const engine = createVarLighterEngine({
    store: openVarLighterStore(':memory:'), now: () => T0, connect: silent,
    accounts: () => ({ accounts: { entropy: { address: ADDRESS }, entropy_scalp: { address: scalpAddress } }, problem: null }),
    fetchImpl: async (_url, init) => {
      const { user, type } = JSON.parse(String(init.body));
      const busy = user === scalpAddress, times = busy ? Array.from({ length: 201 }, (_, i) => T0 - 1_000 + i) : [T0 - 60_000];
      const coin = busy ? 'io:BUSY' : 'io:QUIET';
      if (type === 'userFillsByTime') {
        const rows = times.map((time, tid) => ({ time, tid, coin, px: '100', sz: '1', side: 'B', fee: '1', feeToken: 'USDC', closedPnl: '6' }));
        return json(!busy && truncateFills ? Array(2000).fill(rows[0]) : rows);
      }
      assert.equal(type, 'userFunding');
      return json(times.map(time => ({ time, hash: String(time), delta: { type: 'funding', coin, usdc: '-2' } })));
    },
  });
  t.after(() => engine.close());
  const views = varLighterViews({ engine, error: null });
  const page = async (query: [string, string][]) => {
    const response = await routePage(views, { method: 'GET', path: 'accounts', query }, () => {});
    assert.equal(response.status, 200);
    return response.body as ReturnType<typeof engine.views.accounts>;
  };
  for (const cut of [true, false]) {
    truncateFills = cut;
    await engine.refreshAccountHistory(() => new AbortController().signal);
    const all = await page([]), quiet = await page([['venue', 'entropy']]);
    assert.deepEqual([all.trades.length, all.funding.length], [200, 200]);
    assert.ok([...all.trades, ...all.funding].every(row => row.venue === 'entropy_scalp'));
    assert.deepEqual(quiet.trades.map(row => [row.venue, row.at, row.realizedPnlUsd]), [['entropy', T0 - 60_000, 6]]);
    assert.deepEqual(quiet.funding.map(row => [row.venue, row.at, row.amountUsd]), [['entropy', T0 - 60_000, -2]]);
    const venue = quiet.venues.find(row => row.venue === 'entropy')!;
    assert.deepEqual([venue.tradesTruncated, venue.fundingTruncated, venue.summary.realizedPnlUsd, venue.summary.fundingUsd], [cut, false, cut ? null : 6, -2]);
    assert.deepEqual(venue.pnlCurve.map(row => row.pnlUsd), cut ? [] : [3]);
    assert.deepEqual(quiet.totals, all.totals);
    const busy = await page([['venue', 'entropy_scalp'], ['trades', '1'], ['funding', '0']]);
    assert.deepEqual([busy.trades.map(row => row.at), busy.funding], [[T0 - 800], []]);
  }
});

test('SQLite 账户快照：写入、按 account_hash 隔离与 30 天清理', t => {
  const dir = makeTempDir('dex-acc-store-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { store.close(); removeTempDir(dir); });
  store.addAccountSnapshot({ venue: 'lighter', accountHash: 'h1', at: T0 - 40 * 86_400_000, equity: 100, collateral: 100, available: 90, unrealizedPnl: 0, positions: 0 });
  store.addAccountSnapshot({ venue: 'lighter', accountHash: 'h1', at: T0 - 3_600_000, equity: 120, collateral: 118, available: 95, unrealizedPnl: 2, positions: 1 });
  store.addAccountSnapshot({ venue: 'lighter', accountHash: 'h1', at: T0 - 3_600_000, equity: 999, collateral: 999, available: 999, unrealizedPnl: 0, positions: 0 });
  store.addAccountSnapshot({ venue: 'lighter', accountHash: 'h2', at: T0 - 1_800_000, equity: 500, collateral: 500, available: 500, unrealizedPnl: 0, positions: 0 });
  assert.deepEqual(store.accountSnapshots('lighter', 'h1', T0 - 50 * 86_400_000).map(r => r.equity), [100, 120], '同时间戳保留先写入且按账户哈希隔离');
  store.pruneAccountSnapshots(T0);
  assert.deepEqual(store.accountSnapshots('lighter', 'h1', 0).map(r => r.equity), [120], '清理 30 天前快照');
  assert.deepEqual(store.accountSnapshots('lighter', 'h2', 0).map(r => r.equity), [500]);
});

test('引擎与接口：汇总完整性、凭据切换使在途读取失效（L089）、手动刷新冷却、脱敏与只读令牌拒绝', async t => {
  const dir = makeTempDir('dex-acc-engine-');
  let clock = T0;
  let releaseLighter!: () => void;
  let holdLighter = false;
  const envState: DexAccountsState = { accounts: { rh: { accountIndex: RH_ACCOUNT } }, problem: null };
  const liveKeys = createLiveKeysStore(dir);
  liveKeys.set('lighter', { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY });
  liveKeys.set('entropy', { address: ADDRESS, privateKey: ENTROPY_KEY });

  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.includes('mainnet.zklighter') && url.includes('/account')) {
      if (holdLighter) await new Promise<void>(resolve => { releaseLighter = resolve; });
      return json({ code: 200, accounts: [{ account_index: ACCOUNT, collateral: '300', available_balance: '250', total_asset_value: '305', positions: [{ market_id: 0, symbol: 'ETH', sign: 1, position: '0.1', position_value: '350', avg_entry_price: '3450', unrealized_pnl: '5' }] }] });
    }
    if (url.includes('api.rh.lighter.xyz') && url.includes('/account')) {
      return json({ code: 200, accounts: [{ account_index: RH_ACCOUNT, collateral: '80', available_balance: '80', positions: [] }] });
    }
    if (url.includes('mainnet.zklighter') && url.includes('/trades')) return json({ code: 200, trades: [] });
    if (url.includes('mainnet.zklighter') && url.includes('/positionFunding')) return json({ code: 200, position_fundings: [] });
    if (url.includes('mainnet.zklighter') && url.includes('/pnl')) return json({ code: 200, pnl: [] });
    if (url.includes('hyperliquid.xyz/info')) {
      const body = JSON.parse(String(init.body)) as { type: string };
      if (body.type === 'clearinghouseState') return json({ marginSummary: { accountValue: '200', totalMarginUsed: '20' }, withdrawable: '180', assetPositions: [{ type: 'oneWay', position: { coin: 'io:NVDA', szi: '-0.5', positionValue: '90', unrealizedPnl: '-2' } }] });
      if (body.type === 'userAbstraction') return json('default');
      if (body.type === 'userFillsByTime') return json([{ tid: 9, coin: 'io:NVDA', px: '180', sz: '0.5', side: 'A', dir: 'Open Short', crossed: true, fee: '0.04', feeToken: 'USDC', closedPnl: '0', time: clock - 1000 }]);
      if (body.type === 'userFunding') return json([{ time: clock - 500, hash: '0x9', delta: { type: 'funding', coin: 'io:NVDA', usdc: '0.02', szi: '-0.5', fundingRate: '0.0001' } }]);
    }
    return json({}, 404);
  }) as unknown as typeof fetch;

  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  store.saveLive({
    id: 'live-slice-1', symbol: 'lighter:NVDA|entropy:NVDA', direction: 'a_rich', ratio: 1, state: 'closed', step: 'settle',
    openedAt: clock - 10_000, updatedAt: clock - 5_000, closedAt: clock - 5_000,
    a: { venue: 'lighter', symbol: 'NVDA', side: 'sell', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 179, feesUsd: 0.05, estimated: false },
    b: { venue: 'entropy', symbol: 'io:NVDA', side: 'buy', qty: 1, entryQuote: 179.5, exitQty: 1, exitQuote: 179.8, feesUsd: 0.04, estimated: false },
    plan: { qty: 1, limit: 179.9 }, pending: null, tries: 0, retryAt: 0, closeReason: 'revert', singleLeg: false, netUsd: 1.21, note: '',
  });
  const engine = createVarLighterEngine({
    store, fetchImpl, connect: silent, now: () => clock,
    accounts: () => envState, liveKeys, signerProblem: () => null,
    lighterAuth: async venue => venue === 'lighter' ? AUTH_SECRET : null,
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  const signalFor = () => new AbortController().signal;

  await engine.refreshAccounts(signalFor);
  await engine.refreshAccountHistory(signalFor);
  clock += ACCOUNT_SNAPSHOT_GAP_MS;
  await engine.refreshAccounts(signalFor);

  const view = engine.views.accounts();
  assert.equal(view.totals.configured, 3);
  assert.equal(view.totals.fresh, 3);
  assert.equal(view.totals.complete, true);
  assert.equal(view.totals.equityUsd, 305 + 80 + 200);
  assert.equal(view.totals.positionsCount, 2);
  assert.equal(view.totals.fundingUsd30d, 0.02);
  assert.equal(view.totals.realizedPnlUsd30d, 0);
  assert.equal(view.equityComplete, true);
  assert.equal(view.equityCurve.length, 2);
  assert.equal(view.venues.find(item => item.venue === 'rh')!.authRequired, true, 'RH 仅有只读账户');
  assert.equal('livePositions' in view, false, 'AccountsView 不传输未被前端使用的 livePositions');

  // D4 隐私检查：输出不含任何账户编号、地址、私钥或鉴权令牌。
  const serialized = JSON.stringify(view);
  for (const secret of [String(ACCOUNT), String(RH_ACCOUNT), ADDRESS.slice(2), LIGHTER_KEY.slice(0, 16), ENTROPY_KEY.slice(2, 18), AUTH_SECRET]) {
    assert.equal(serialized.toLowerCase().includes(secret.toLowerCase()), false, `应答不得包含 ${secret}`);
  }

  // 只读令牌按 portfolio 范围放行账户资产只读查询，仍拒绝 refresh 与未知参数。
  assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/accounts')), true);
  assert.equal(readTokenScope(new URL('http://localhost/api/varlighter/accounts?trades=50&funding=50&points=0&live=0')), 'portfolio');
  assert.equal(readTokenScope(new URL('http://localhost/api/varlighter/accounts?venue=entropy&trades=1')), 'portfolio');
  assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/accounts?extra=1')), false);
  assert.equal(readTokenAllows(new URL('http://localhost/api/varlighter/accounts/refresh')), false);

  // host 路由、裁剪查询参数与手动刷新冷却检查（不阻塞、10 秒内拒重复触发）。
  const views = varLighterViews({ engine, error: null });
  assert.equal((await routePage(views, { method: 'GET', path: 'accounts', query: [] }, () => {})).status, 200);
  assert.equal(view.liveTrades.length, 1);
  const entropySummaryFull = view.venues.find(item => item.venue === 'entropy')!.summary;
  const sliced0 = await routePage(views, { method: 'GET', path: 'accounts', query: [['trades', '0'], ['funding', '0'], ['points', '0'], ['live', '0']] }, () => {});
  assert.equal(sliced0.status, 200);
  const sliced0Body = sliced0.body as ReturnType<typeof engine.views.accounts>;
  assert.equal(sliced0Body.trades.length, 0);
  assert.equal(sliced0Body.funding.length, 0);
  assert.deepEqual(sliced0Body.equityCurve, []);
  assert.equal(sliced0Body.equityComplete, true, 'points=0 不改变完整曲线判定');
  assert.ok(sliced0Body.venues.every(v => v.equityCurve.length === 0 && v.pnlCurve.length === 0));
  assert.deepEqual(sliced0Body.liveTrades, []);
  assert.equal(sliced0Body.totals.liveTrades, 1, 'live=0 不改变 totals.liveTrades');
  assert.equal(sliced0Body.totals.fundingUsd30d, 0.02, '裁剪条数不影响 totals 汇总');
  assert.deepEqual(sliced0Body.venues.find(item => item.venue === 'entropy')!.summary, entropySummaryFull, 'trades=0/funding=0 不改变 venues[].summary');

  const sliced1 = await routePage(views, { method: 'GET', path: 'accounts', query: [['points', '1'], ['funding', '1'], ['live', '1']] }, () => {});
  assert.equal(sliced1.status, 200);
  const sliced1Body = sliced1.body as ReturnType<typeof engine.views.accounts>;
  assert.equal(sliced1Body.equityCurve.length, 1);
  assert.equal(sliced1Body.funding.length, 1);
  assert.equal(sliced1Body.liveTrades.length, 1);
  assert.ok(Number.isFinite(sliced1Body.equityCurve[0]!.equity));

  for (const badQuery of [[['venue', 'unknown']], [['trades', '-1']], [['trades', '201']], [['funding', 'abc']], [['points', '301']], [['live', '2']], [['extra', '1']]] as [string, string][][]) {
    assert.equal((await routePage(views, { method: 'GET', path: 'accounts', query: badQuery }, () => {})).status, 400, JSON.stringify(badQuery));
  }

  const r1 = await routePage(views, { method: 'POST', path: 'accounts/refresh', query: [], body: {} }, () => {});
  assert.equal(r1.status, 200);
  assert.equal((r1.body as { triggered: boolean }).triggered, true);
  const r2 = await routePage(views, { method: 'POST', path: 'accounts/refresh', query: [], body: {} }, () => {});
  assert.equal((r2.body as { triggered: boolean; cooldownMs: number }).triggered, false);
  assert.ok((r2.body as { cooldownMs: number }).cooldownMs > 0);
  clock += ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS + 1;
  // 等上一次后台刷新收尾后测试 L089 在途失效。
  await new Promise(resolve => setTimeout(resolve, 20));

  holdLighter = true;
  const inflight = engine.refreshAccounts(signalFor);
  await new Promise(resolve => setImmediate(resolve));
  liveKeys.remove('lighter');
  releaseLighter();
  await inflight;
  assert.equal(engine.views.accounts().venues.find(item => item.venue === 'lighter')!.configured, false, '移除凭据后迟到的旧读取被丢弃（L089）');
  assert.equal(engine.views.accounts().venues.find(item => item.venue === 'lighter')!.at, null);

  // 过期检测。
  clock += ACCOUNT_STALE_MS + 1;
  assert.equal(engine.views.accounts().totals.complete, false);
});

test('L049：慢应答时账户资产与历史时间戳均记录请求发起时刻', async t => {
  const dir = makeTempDir('dex-acc-l049-');
  let clock = T0;
  const historyFetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string };
    clock += 30_000;
    if (body.type === 'clearinghouseState') {
      return json({ marginSummary: { accountValue: '150', totalMarginUsed: '0' }, withdrawable: '150', assetPositions: [] });
    }
    if (body.type === 'userAbstraction') return json('default');
    return json([]);
  }) as unknown as typeof fetch;
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const engine = createVarLighterEngine({
    store, fetchImpl: historyFetch, connect: silent, now: () => clock,
    accounts: () => ({ accounts: { entropy: { address: ADDRESS } }, problem: null }),
    signerProblem: () => null,
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  const signalFor = () => new AbortController().signal;

  const accStart = clock;
  await engine.refreshAccounts(signalFor);
  const histStart = clock;
  await engine.refreshAccountHistory(signalFor);

  const view = engine.views.accounts();
  const entropy = view.venues.find(item => item.venue === 'entropy')!;
  assert.equal(entropy.at, accStart);
  assert.equal(entropy.historyAt, histStart);
  assert.equal(view.equityCurve.length, 1);
  assert.equal(view.equityCurve[0]!.t, accStart);
});

test('并发竞争与下采样：每场所序号防止旧读取/旧失败覆盖，换密钥不影响无关场所，pnlCurve 限 300 点', async t => {
  const dir = makeTempDir('dex-acc-race-');
  let clock = T0;
  let releaseOldLighter!: () => void;
  let holdFirstLighter = true;
  let releaseOldHistory!: () => void;
  let holdFirstHistory = true;
  let entropyHold = false;
  let releaseEntropy!: () => void;
  let lighterCall = 0;
  let entropyHistCall = 0;

  const liveKeys = createLiveKeysStore(dir);
  liveKeys.set('lighter', { accountIndex: ACCOUNT, apiKeyIndex: 5, privateKey: LIGHTER_KEY });
  liveKeys.set('entropy', { address: ADDRESS, privateKey: ENTROPY_KEY });

  const manyFills = Array.from({ length: 450 }, (_, index) => ({
    tid: index + 1,
    coin: 'io:NVDA',
    px: '100',
    sz: '0.1',
    side: 'B',
    dir: 'Open Long',
    crossed: true,
    fee: '0.01',
    feeToken: 'USDC',
    closedPnl: '0.05',
    time: T0 - (450 - index) * 10_000,
  }));

  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.includes('mainnet.zklighter') && url.includes('/account')) {
      lighterCall++;
      const callNo = lighterCall;
      if (callNo === 1 && holdFirstLighter) {
        await new Promise<void>(resolve => { releaseOldLighter = resolve; });
        return new Response('slow boom ' + ACCOUNT, { status: 500 });
      }
      return json({ code: 200, accounts: [{ account_index: ACCOUNT, collateral: '500', available_balance: '480', total_asset_value: '510', positions: [] }] });
    }
    if (url.includes('mainnet.zklighter')) return json({ code: 200, trades: [], position_fundings: [], pnl: [] });
    if (url.includes('hyperliquid.xyz/info')) {
      const body = JSON.parse(String(init.body)) as { type: string };
      if (body.type === 'clearinghouseState') {
        if (entropyHold) await new Promise<void>(resolve => { releaseEntropy = resolve; });
        return json({ marginSummary: { accountValue: '250', totalMarginUsed: '0' }, withdrawable: '250', assetPositions: [] });
      }
      if (body.type === 'userAbstraction') return json('default');
      if (body.type === 'userFillsByTime') {
        entropyHistCall++;
        const callNo = entropyHistCall;
        if (callNo === 1 && holdFirstHistory) {
          await new Promise<void>(resolve => { releaseOldHistory = resolve; });
          return json([{ tid: 9999, coin: 'io:NVDA', px: '100', sz: '1', side: 'B', crossed: true, fee: '0', feeToken: 'USDC', closedPnl: '99', time: T0 - 1000 }]);
        }
        return json(manyFills);
      }
      return json([]);
    }
    return json({}, 404);
  }) as unknown as typeof fetch;

  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const engine = createVarLighterEngine({
    store, fetchImpl, connect: silent, now: () => clock,
    accounts: () => ({ accounts: { rh: { accountIndex: RH_ACCOUNT } }, problem: null }),
    liveKeys, signerProblem: () => null,
    lighterAuth: async () => AUTH_SECRET,
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  const signalFor = () => new AbortController().signal;

  // 1. 先发起旧的账户与历史请求（在途挂起），接着推进时钟发起新请求并完成，最后放行旧请求（带失败或旧数据）。
  const oldAcc = engine.refreshAccounts(signalFor);
  const oldHist = engine.refreshAccountHistory(signalFor);
  await new Promise(resolve => setImmediate(resolve));
  holdFirstLighter = false;
  holdFirstHistory = false;
  clock += 5_000;
  await engine.refreshAccounts(signalFor);
  await engine.refreshAccountHistory(signalFor);

  releaseOldLighter();
  releaseOldHistory();
  await Promise.all([oldAcc, oldHist]);

  const afterRace = engine.views.accounts();
  const lighterView = afterRace.venues.find(item => item.venue === 'lighter')!;
  const entropyView = afterRace.venues.find(item => item.venue === 'entropy')!;
  assert.equal(lighterView.equity, 510, '新读取结果不被迟到的旧失败覆盖');
  assert.equal(lighterView.error, null, '迟到的旧 500 不覆写新成功状态');
  assert.equal(entropyView.summary.tradeCount, 450, '新历史不被迟到的旧响应覆盖');
  assert.ok(entropyView.pnlCurve.length <= 300 && entropyView.pnlCurve.length > 2, 'Entropy pnlCurve 限制在 300 点内');

  // 2. 在 entropy 读取在途期间更换/移除 lighter 凭据（有 RH keys.env 回退路径不受影响），entropy 读取不被连带丢弃。
  entropyHold = true;
  const inflightEntropy = engine.refreshAccounts(signalFor);
  await new Promise(resolve => setImmediate(resolve));
  engine.views.liveKeysRemove({ venue: 'lighter' });
  entropyHold = false;
  releaseEntropy();
  await inflightEntropy;
  const afterKeyRemoval = engine.views.accounts();
  assert.equal(afterKeyRemoval.venues.find(item => item.venue === 'lighter')!.configured, false);
  assert.equal(afterKeyRemoval.venues.find(item => item.venue === 'entropy')!.equity, 250, '移除 lighter 凭据不丢弃无关场所 entropy 的在途读取');
});

test('账户资产视图：Entropy 统一账户从现货账本汇总权益、可用余额与现货明细，写入快照且不泄露地址', async t => {
  const dir = makeTempDir('dex-acc-unified-');
  let clock = T0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.includes('hyperliquid.xyz/info')) {
      const body = JSON.parse(String(init.body)) as { type: string };
      if (body.type === 'clearinghouseState') {
        return json({
          marginSummary: { accountValue: '0.0', totalMarginUsed: '20' },
          withdrawable: '0.0',
          assetPositions: [{ type: 'oneWay', position: { coin: 'io:NVDA', szi: '-0.5', positionValue: '90', unrealizedPnl: '-2' } }],
        });
      }
      if (body.type === 'userAbstraction') return json('unifiedAccount');
      if (body.type === 'spotClearinghouseState') {
        return json({
          balances: [
            { coin: 'USDC', token: 0, total: '1000.10', hold: '140.35' },
            { coin: 'HYPE', token: 150, total: '0.5', hold: '0' },
          ],
        });
      }
      if (body.type === 'userFillsByTime' || body.type === 'userFunding') return json([]);
    }
    return json({}, 404);
  }) as unknown as typeof fetch;

  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  const engine = createVarLighterEngine({
    store, fetchImpl, connect: silent, now: () => clock,
    accounts: () => ({ accounts: { entropy: { address: ADDRESS } }, problem: null }),
    signerProblem: () => null,
  });
  t.after(() => { engine.close(); removeTempDir(dir); });
  const signalFor = () => new AbortController().signal;

  await engine.refreshAccounts(signalFor);
  clock += ACCOUNT_SNAPSHOT_GAP_MS;
  await engine.refreshAccounts(signalFor);

  const view = engine.views.accounts();
  const entropy = view.venues.find(item => item.venue === 'entropy')!;
  assert.equal(entropy.configured, true);
  assert.equal(entropy.error, null);
  assert.equal(entropy.equity, 1000.1);
  assert.equal(entropy.collateral, 1000.1);
  assert.equal(entropy.available, 859.75);
  assert.equal(entropy.marginUsed, 20);
  assert.equal(entropy.positionsCount, 1);
  assert.deepEqual(entropy.assets, [{ symbol: 'USDC', balance: 1000.1, locked: 140.35 }, { symbol: 'HYPE', balance: 0.5, locked: 0 }]);
  assert.equal(view.equityCurve.length, 2);
  assert.deepEqual(view.equityCurve.map(point => point.equity), [1000.1, 1000.1]);
  assert.equal(JSON.stringify(view).toLowerCase().includes(ADDRESS.slice(2).toLowerCase()), false, '账户资产视图不得泄露钱包地址');
});

test('Entropy 剥头皮专用账户独立拉取 io 余额与历史，仅使用 entropy_scalp 地址', async () => {
  const scalpAddr = '0x00000000000000000000000000000000000000cd';
  const bodies: { type: string; user: string; dex?: string }[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string; user: string; dex?: string };
    bodies.push(body);
    if (body.type === 'clearinghouseState') {
      return json({
        marginSummary: { accountValue: '420.5', totalMarginUsed: '35' },
        withdrawable: '385.5',
        assetPositions: [{ type: 'oneWay', position: { coin: 'io:NVDA', szi: '1.2', positionValue: '160', unrealizedPnl: '2.5' } }],
      });
    }
    if (body.type === 'userAbstraction') return json('default');
    if (body.type === 'userFillsByTime') {
      return json([
        { tid: 10, coin: 'io:NVDA', px: '130', sz: '0.5', side: 'B', crossed: true, fee: '0.02', feeToken: 'USDC', closedPnl: '1.5', time: T0 - 5_000 },
        { tid: 11, coin: 'xyz:NVDA', px: '130', sz: '0.5', side: 'B', crossed: true, fee: '0.02', feeToken: 'USDC', closedPnl: '0', time: T0 - 4_000 },
      ]);
    }
    if (body.type === 'userFunding') {
      return json([{ time: T0 - 3_000, hash: '0x1', delta: { type: 'funding', coin: 'io:NVDA', usdc: '0.12', szi: '1.2' } }]);
    }
    return json({}, 404);
  }) as unknown as typeof fetch;

  const snap = await fetchAccount(fetchImpl, new AbortController().signal, 'entropy_scalp', {
    entropy: { address: ADDRESS },
    entropy_scalp: { address: scalpAddr },
  });
  assert.equal(snap.equity, 420.5);
  assert.equal(snap.available, 385.5);
  assert.equal(snap.accountMode, 'default');
  assert.deepEqual(snap.positions.map(p => p.symbol), ['io:NVDA']);
  assert.ok(bodies.every(b => b.user === scalpAddr), '仅查询 entropy_scalp 地址，不混用主账户地址');
  assert.equal(bodies.find(b => b.type === 'clearinghouseState')?.dex, 'io');

  const hist = await fetchAccountHistory({
    fetchImpl,
    signalFor: () => new AbortController().signal,
    venue: 'entropy_scalp',
    accounts: { entropy: { address: ADDRESS }, entropy_scalp: { address: scalpAddr } },
    now: T0,
  });
  assert.equal(hist.trades.length, 1);
  assert.equal(hist.trades[0]!.venue, 'entropy_scalp');
  assert.equal(hist.funding.length, 1);
  assert.equal(hist.funding[0]!.venue, 'entropy_scalp');
});

test('同一主地址同时配置 entropy 与 entropy_scalp 时，accountsView 全维度去重；非统一 io + xyz 同地址各自独立汇总', async t => {
  // 1. entropy_scalp 与主 entropy 同址 -> 权益、保证金、浮盈、持仓、成交、资金费全部只计一次
  const dir1 = makeTempDir('dex-acc-dedup-');
  const sameFetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string; dex?: string };
    if (body.type === 'userAbstraction') return json('disabled');
    if (body.type === 'clearinghouseState') {
      return json({
        marginSummary: { accountValue: '512.40', totalMarginUsed: '20' },
        withdrawable: '492.40',
        assetPositions: [{ type: 'oneWay', position: { coin: 'io:NVDA', szi: '-0.5', positionValue: '90', unrealizedPnl: '-2' } }],
      });
    }
    if (body.type === 'userFillsByTime') {
      return json([{ tid: 10, coin: 'io:NVDA', px: '180', sz: '0.5', side: 'B', crossed: true, fee: '0.04', feeToken: 'USDC', closedPnl: '1.5', time: T0 - 5_000 }]);
    }
    if (body.type === 'userFunding') {
      return json([{ time: T0 - 3_000, hash: '0x1', delta: { type: 'funding', coin: 'io:NVDA', usdc: '0.12', szi: '-0.5' } }]);
    }
    return json({}, 404);
  }) as unknown as typeof fetch;

  const store1 = openVarLighterStore(path.join(dir1, 'v.sqlite'));
  const eng1 = createVarLighterEngine({
    store: store1, fetchImpl: sameFetch, connect: silent, now: () => T0,
    accounts: () => ({ accounts: { entropy: { address: ADDRESS }, entropy_scalp: { address: ADDRESS.toUpperCase() } }, problem: null }),
    signerProblem: () => null,
  });
  t.after(() => { eng1.close(); removeTempDir(dir1); });
  await eng1.refreshAccounts(() => new AbortController().signal);
  await eng1.refreshAccountHistory(() => new AbortController().signal);
  const v1 = eng1.views.accounts();
  assert.equal(v1.venues.find(v => v.venue === 'entropy_scalp')?.sharedMarginWith, 'entropy');
  assert.equal(v1.positions.length, 1);
  assert.equal(v1.trades.length, 1);
  assert.equal(v1.funding.length, 1);
  const scalp = eng1.views.accounts({ venue: 'entropy_scalp' });
  assert.deepEqual([scalp.trades.map(row => row.venue), scalp.funding.map(row => row.venue)], [['entropy_scalp'], ['entropy_scalp']]);
  assert.deepEqual(scalp.totals, v1.totals);
  assert.equal(v1.totals.equityUsd, 512.4);
  assert.equal(v1.totals.marginUsedUsd, 20);
  assert.equal(v1.totals.unrealizedPnlUsd, -2);
  assert.equal(v1.totals.positionsCount, 1);
  assert.equal(v1.totals.positionsNotionalUsd, 90);
  assert.equal(v1.totals.tradeCount30d, 1);
  assert.equal(v1.totals.volumeUsd30d, 90);
  assert.equal(v1.totals.feeUsd30d, 0.04);
  assert.equal(v1.totals.realizedPnlUsd30d, 1.5);
  assert.equal(v1.totals.fundingUsd30d, 0.12);

  // 2. 同一非统一主钱包同时启用 io (entropy) 与 xyz -> 各自读写各自净值与持仓，不共享去重，总额为两者之和
  const dir2 = makeTempDir('dex-acc-nonuni-');
  const store2 = openVarLighterStore(path.join(dir2, 'v.sqlite'));
  store2.setState(SETTINGS_KEY, { revision: 1, global: DEFAULT_GLOBAL, symbols: {}, confirmed: [], combos: ['xyz|entropy'], pairs: [] }, T0);
  const sepFetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string; dex?: string };
    if (body.type === 'userAbstraction') return json('disabled');
    if (body.type === 'clearinghouseState') {
      if (body.dex === 'xyz') {
        return json({
          marginSummary: { accountValue: '200', totalMarginUsed: '15' },
          withdrawable: '185',
          assetPositions: [{ type: 'oneWay', position: { coin: 'xyz:NVDA', szi: '0.5', positionValue: '90', unrealizedPnl: '1' } }],
        });
      }
      return json({
        marginSummary: { accountValue: '300', totalMarginUsed: '25' },
        withdrawable: '275',
        assetPositions: [{ type: 'oneWay', position: { coin: 'io:NVDA', szi: '-0.5', positionValue: '90', unrealizedPnl: '-0.5' } }],
      });
    }
    if (body.type === 'userFillsByTime' || body.type === 'userFunding') return json([]);
    return json({}, 404);
  }) as unknown as typeof fetch;
  const eng2 = createVarLighterEngine({
    store: store2, fetchImpl: sepFetch, connect: silent, now: () => T0,
    accounts: () => ({ accounts: { entropy: { address: ADDRESS } }, problem: null }),
    signerProblem: () => null,
  });
  t.after(() => { eng2.close(); removeTempDir(dir2); });
  await eng2.refreshAccounts(() => new AbortController().signal);
  await eng2.refreshAccountHistory(() => new AbortController().signal);
  const v2 = eng2.views.accounts();
  const entView = v2.venues.find(v => v.venue === 'entropy')!;
  const xyzView = v2.venues.find(v => v.venue === 'xyz')!;
  assert.equal(entView.accountMode, 'disabled');
  assert.equal(xyzView.accountMode, 'disabled');
  assert.equal(entView.sharedMarginWith, undefined);
  assert.equal(xyzView.sharedMarginWith, undefined);
  assert.equal(v2.totals.equityUsd, 500);
  assert.equal(v2.totals.marginUsedUsd, 40);
  assert.equal(v2.totals.positionsCount, 2);
});

test('阶段 2：配置独立 xyz 账户且均为 unifiedAccount 时不去重不标 sharedMarginWith，独立求和与曲线隔离', async t => {
  const dir = makeTempDir('dex-acc-xyz-sep-');
  const store = openVarLighterStore(path.join(dir, 'v.sqlite'));
  const MAIN = '0x' + 'aa'.repeat(20);
  const XYZ_SEP = '0x' + 'cc'.repeat(20);
  store.setState(SETTINGS_KEY, { revision: 1, global: DEFAULT_GLOBAL, symbols: {}, confirmed: [], combos: ['xyz|entropy'], pairs: [] }, T0);
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string; user?: string; dex?: string };
    const u = (body.user ?? '').toLowerCase();
    if (body.type === 'userAbstraction') return json('unifiedAccount');
    if (body.type === 'spotClearinghouseState') {
      return json({ balances: [{ coin: 'USDC', token: 0, total: u === XYZ_SEP ? '400' : '600', hold: u === XYZ_SEP ? '50' : '100' }] });
    }
    if (body.type === 'clearinghouseState') {
      return json({
        marginSummary: { accountValue: '0', totalMarginUsed: u === XYZ_SEP ? '50' : '100' },
        withdrawable: u === XYZ_SEP ? '350' : '500',
        assetPositions: [{ type: 'oneWay', position: { coin: u === XYZ_SEP ? 'xyz:NVDA' : 'io:NVDA', szi: '1', positionValue: u === XYZ_SEP ? '180' : '180', unrealizedPnl: '0' } }],
      });
    }
    return json([]);
  }) as unknown as typeof fetch;
  const eng = createVarLighterEngine({
    store, now: () => T0, fetchImpl,
    connect: () => ({ readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }) as unknown as SocketLike,
    accounts: () => ({ accounts: { entropy: { address: MAIN }, xyz: { address: XYZ_SEP } }, problem: null }),
    signerProblem: () => null,
  });
  t.after(() => { eng.close(); removeTempDir(dir); });
  await eng.refreshAccounts(() => new AbortController().signal);
  const v = eng.views.accounts();
  const entView = v.venues.find(x => x.venue === 'entropy')!;
  const xyzView = v.venues.find(x => x.venue === 'xyz')!;
  assert.equal(entView.configured, true);
  assert.equal(xyzView.configured, true);
  assert.equal(entView.sharedMarginWith, undefined, '不同地址统一账户不得标记 sharedMarginWith');
  assert.equal(xyzView.sharedMarginWith, undefined, '不同地址统一账户不得标记 sharedMarginWith');
  assert.equal(v.totals.equityUsd, 1000, '独立 xyz 与主 entropy 统一账户应累加而非去重');
  assert.equal(v.totals.marginUsedUsd, 150);
  assert.equal(v.totals.positionsCount, 2);
});

test('R3 修复回归：keys.env 含异址 xyz 而 liveKeys 仅配 entropy 时不分裂；xyz 禁止与 scalp 同址且立即可见', async t => {
  const dir = makeTempDir('dex-acc-xyz-r3-');
  const store = openVarLighterStore(path.join(dir, 'v.sqlite'));
  const MAIN_A = '0x' + '11'.repeat(20);
  const ENV_XYZ_B = '0x' + '22'.repeat(20);
  const SCALP_C = '0x' + '33'.repeat(20);
  const PK_A = '0x' + '44'.repeat(32);
  const PK_C = '0x' + '55'.repeat(32);
  const liveKeys = createLiveKeysStore(dir);
  liveKeys.set('entropy', { address: MAIN_A, privateKey: PK_A });
  store.setState(SETTINGS_KEY, { revision: 1, global: DEFAULT_GLOBAL, symbols: {}, confirmed: [], combos: ['xyz|entropy'], pairs: [] }, T0);

  const fetchedUsers: { dex?: string; user?: string }[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string; user?: string; dex?: string };
    if (body.type === 'clearinghouseState') {
      fetchedUsers.push({ dex: body.dex, user: body.user?.toLowerCase() });
      return json({ marginSummary: { accountValue: '0', totalMarginUsed: '50' }, withdrawable: '450', assetPositions: [] });
    }
    if (body.type === 'userAbstraction') return json('unifiedAccount');
    if (body.type === 'spotClearinghouseState') return json({ balances: [{ coin: 'USDC', token: 0, total: '500', hold: '50' }] });
    return json([]);
  }) as unknown as typeof fetch;

  const eng = createVarLighterEngine({
    store, now: () => T0, fetchImpl, liveKeys,
    connect: () => ({ readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }) as unknown as SocketLike,
    accounts: () => ({ accounts: { entropy: { address: MAIN_A }, xyz: { address: ENV_XYZ_B } }, problem: null }),
    signerProblem: () => null,
  });
  t.after(() => { eng.close(); removeTempDir(dir); });

  // 1) liveKeys 仅配 entropy 未配 xyz 时，不继承 keys.env 里的异址 xyz（P1-5）
  await eng.refreshAccounts(() => new AbortController().signal);
  const xyzFetch = fetchedUsers.find(item => item.dex === 'xyz');
  assert.equal(xyzFetch?.user, MAIN_A, 'xyz 必须一致回退到 liveKeys.entropy 地址，不拉取旧 keys.env 异址');
  const accView = eng.views.accounts();
  const xyzCard = accView.venues.find(x => x.venue === 'xyz')!;
  assert.equal(xyzCard.hasTradingKey, true);
  assert.equal(xyzCard.sharedMarginWith, 'entropy');
  assert.equal(eng.views.arb().hlSharedMargin, true);

  // 2) setLiveKeys 禁止 xyz 与 entropy_scalp 使用同一地址（P1-6）
  liveKeys.set('entropy_scalp', { address: SCALP_C, privateKey: PK_C });
  assert.throws(
    () => eng.views.liveKeys({ venue: 'xyz', address: SCALP_C, privateKey: PK_A }),
    /不能与剥头皮专用账户相同/,
  );

  // 3) 独立录入 liveKeys.xyz 且尚未开启 xyz 组合、未首轮刷新前，accountsView 立即包含 xyz 卡片（P2-5）
  const dir2 = makeTempDir('dex-acc-xyz-shown-');
  const store2 = openVarLighterStore(path.join(dir2, 'v.sqlite'));
  const keys2 = createLiveKeysStore(dir2);
  keys2.set('xyz', { address: ENV_XYZ_B, privateKey: PK_A });
  const eng2 = createVarLighterEngine({
    store: store2, now: () => T0, fetchImpl, liveKeys: keys2,
    connect: () => ({ readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }) as unknown as SocketLike,
    signerProblem: () => null,
  });
  t.after(() => { eng2.close(); removeTempDir(dir2); });
  const viewBeforeRefresh = eng2.views.accounts();
  assert.ok(viewBeforeRefresh.venues.some(v => v.venue === 'xyz' && v.configured), '未首轮刷新前已录入的 xyz 凭据立即可见');
});

test('外部平仓现读 fetchPositions：Entropy / XYZ 只发 1 个 clearinghouseState（账户与 dex 同 fetchAccount），持仓与 fetchAccount 完全一致', async () => {
  const main = '0x' + '1'.repeat(40), xyzAddr = '0x' + '2'.repeat(40), scalp = '0x' + '3'.repeat(40);
  const bodies: { type: string; user: string; dex?: string }[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { type: string; user: string; dex?: string };
    bodies.push(body);
    if (body.type === 'clearinghouseState') {
      return json({
        marginSummary: { accountValue: '420.5', totalMarginUsed: '35' },
        withdrawable: '385.5',
        assetPositions: [{ type: 'oneWay', position: { coin: `${body.dex}:NVDA`, szi: '-1.2', positionValue: '160', unrealizedPnl: '2.5' } }],
      });
    }
    if (body.type === 'userAbstraction') return json('default');
    return json({}, 404);
  }) as unknown as typeof fetch;
  const signal = new AbortController().signal;
  for (const [venue, accounts, user] of [
    ['entropy', { entropy: { address: main } }, main],
    ['xyz', { entropy: { address: main }, xyz: { address: xyzAddr } }, xyzAddr],
    ['xyz', { entropy: { address: main } }, main],
    ['entropy_scalp', { entropy: { address: main }, entropy_scalp: { address: scalp } }, scalp],
  ] as const) {
    bodies.length = 0;
    const light = await fetchPositions(fetchImpl, signal, venue, accounts);
    assert.deepEqual(bodies.map(b => [b.type, b.user, b.dex]), [['clearinghouseState', user, venue === 'xyz' ? 'xyz' : 'io']], `${venue} 只发 1 个请求`);
    const full = await fetchAccount(fetchImpl, signal, venue, accounts);
    assert.deepEqual(light.positions, full.positions, `${venue} 持仓与 fetchAccount 一致`);
    assert.equal(light.positions.length, 1);
  }
});
