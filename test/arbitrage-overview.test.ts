import assert from 'node:assert/strict';
import test from 'node:test';
import { PAIR_PRESETS, pairKey } from '../src/crossex/pair.ts';
import type { Job, PortfolioRow, State } from '../src/crossex/types.ts';
import { summarizeNativePortfolio, type NativeAccountPortfolioView } from '../src/dual-leg/native-portfolio.ts';
import type { OilJob } from '../web/src/dual-leg/oil-types.ts';
import { crossRows, nativeRows, type NativeSnapshot } from '../web/src/arbitrage/overview.ts';

const pair = PAIR_PRESETS[2]; // A is short and the two underlyings differ.
const row = {
  pair, key: pairKey(pair), ownedA: '-12', ownedB: '7', job: {
    id: 'job', plan: { pair, action: 'open', qty: '12' }, status: 'completed', done: '12', updatedAt: 1000,
  },
} as PortfolioRow;
const cross = (overrides: Partial<PortfolioRow> = {}) =>
  ({ configured: true, portfolio: { pairs: [{ ...row, ...overrides }] } }) as State;

test('CrossEx preserves A-short ownership and non-unit ratios without handing off ticket data', () => {
  const [position] = crossRows(cross(), 'positions', 1000);
  assert.deepEqual(position.selection, { channel: 'crossex', pair });
  assert.match(position.detail, /A -12 KORU · B 7 EWY/);
  assert.match(position.title, /空.*多.*1:3/);
  assert.deepEqual(crossRows(cross(), 'tasks', 1000), []);
  assert.equal(crossRows(cross(), 'history', 1000)[0].id, 'job');
  assert.equal(crossRows(cross({ key: 'wrong' }), 'positions', 1000)[0].selection, undefined);
  assert.equal(crossRows(cross({ dividendOwned: true }), 'positions', 1000)[0].selection, undefined);
  assert.deepEqual(crossRows({ ...cross(), configured: false }, 'positions', 1000), []);
});

test('CrossEx pending tasks are never presented as settled and foreign plans cannot be opened', () => {
  const job = { ...row.job!, pending: { text: 'unresolved' } } as Job;
  assert.deepEqual(crossRows(cross({ job }), 'history', 1000), []);
  assert.equal(crossRows(cross({ job }), 'tasks', 1000)[0].attention, true);
  const foreign = { ...job, plan: { ...job.plan, pair: PAIR_PRESETS[0] } };
  assert.equal(crossRows(cross({ job: foreign }), 'tasks', 1000)[0].selection, undefined);
  assert.equal(crossRows(cross({ job: null, pendingLeverage: true }), 'tasks', 1000)[0].status, '杠杆未决');
  const legacy = { configured: true, job } as State;
  assert.equal(crossRows(legacy, 'tasks', 1000)[0].status, '未决');
  const incomplete = { ...legacy, job: { ...job, plan: {} as Job['plan'] } };
  assert.equal(crossRows(incomplete, 'tasks', 1000)[0].selection, undefined);
});

test('CrossEx legacy account falls back to unconfirmed holdings once the account expires', () => {
  const state = { configured: true, owned: { GATE: '7', BINANCE: '0', OKX: '0' },
    account: { at: 1000, positions: { GATE: '6', BINANCE: '0', OKX: '0' } } } as State;
  const [live] = crossRows(state, 'positions', 1000);
  assert.equal(live.detail, '净数量 6');
  assert.equal(live.selection, undefined);
  const [expired] = crossRows(state, 'positions', 7000);
  assert.equal(expired.detail, '账本数量 7');
  assert.equal(expired.attention, true);
});

const nativePair = { symbol: 'SOLUSDT', longVenue: 'okx', shortVenue: 'binance' } as const;
const legs = [
  { venue: 'binance', symbol: nativePair.symbol, side: 'short', filledQuantity: '1', plannedQuantity: '2' },
  { venue: 'okx', symbol: nativePair.symbol, side: 'long', filledQuantity: '1', plannedQuantity: '2' },
];
const job = { id: 'j', market: 'native', status: 'attention', nativeOrderPending: true, action: 'open', legs } as OilJob;
const native: NativeSnapshot = {
  error: null, venues: ['okx', 'binance'], jobs: [job], rules: [{
    id: 'r', ticket: { ...nativePair, action: 'open', quantity: '2', slippageBps: 1 },
    phase: 'waiting', paused: 'open', held: '1', stopping: false, positionVerified: true,
  }],
};

test('native navigation extracts only confirmed sides, never a rule, pending order or single leg', () => {
  const [rule, task] = nativeRows(native, 'tasks');
  assert.equal(rule.status, '开仓已暂停');
  assert.deepEqual(rule.selection, { channel: 'native-spread', pair: nativePair });
  assert.deepEqual(task.selection, rule.selection);
  assert.equal(task.attention, true);
  assert.deepEqual(nativeRows(native, 'history'), []);
  const single = { ...job, legs: [job.legs[0]], status: 'completed', nativeOrderPending: undefined };
  assert.equal(nativeRows({ ...native, jobs: [single] }, 'history')[0].selection, undefined);
});

test('native expired leg and unmatched position have no default destination', () => {
  const slot = <T>(data: T) => ({ data, receivedAt: 99_000, error: null, failedAt: null });
  const accounts = native.venues.map((venue, i): NativeAccountPortfolioView => ({
    venue, accountMode: 'standard', accountId: 'x', balance: slot(null),
    positions: slot([{
      symbol: nativePair.symbol, side: i ? 'short' : 'long', quantity: i ? '1' : '3', contracts: i ? '1' : '3',
      contractSize: '1', entryPrice: null, markPrice: null, notional: null, unrealizedPnl: null,
      quoteCurrency: 'USDT', marginMode: 'cross',
    }]),
  }));
  const portfolio = summarizeNativePortfolio(accounts, [], native.venues, 100_000);
  const live = nativeRows({ ...native, portfolio }, 'positions');
  assert.deepEqual(live[0].selection, { channel: 'native-spread', pair: nativePair });
  assert.equal(live[1].selection, undefined);
  portfolio.accounts[1].positions.receivedAt = 1000;
  const [stale] = nativeRows({ ...native, portfolio }, 'positions');
  assert.equal(stale.selection, undefined);
  assert.equal(stale.status, '持仓待核');
});

test('timed close reports filled quantity, and a partial acknowledgement cannot move an order to history', () => {
  const rule = native.rules[0];
  const closing = { ...rule, ticket: { ...rule.ticket, action: 'close' as const, automation: {
    timed: { totalQuantity: '4', maxQuantity: '1', intervalSec: 60, spreadPercent: '0' },
  } } };
  const active = { ...job, acknowledgedAt: 1234, nativeOrderPending: undefined };
  const snapshot = { ...native, jobs: [active], rules: [closing] };
  assert.deepEqual(nativeRows(snapshot, 'history'), []);
  assert.match(nativeRows(snapshot, 'tasks')[0].detail, /分时平仓 · 已成交 3\/4 SOL/);
  const cleared = { ...active, locked: false, strategyPending: false };
  assert.equal(nativeRows({ ...snapshot, jobs: [cleared] }, 'history')[0].status, '已人工确认');
});
