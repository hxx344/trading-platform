import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyEvidence, flat, type ExecutionRecord, type Ledger } from '../src/crossex/ledger.ts';
import { legacyKoruPair, pairKey } from '../src/crossex/pair.ts';
import { holdingIncome, recentFeeSamples } from '../src/crossex/portfolio-income.ts';
import { FEE_SAMPLE_TTL, type Account, type Order, type PortfolioRow } from '../src/crossex/types.ts';

const pair = legacyKoruPair('BINANCE'), now = 1800000000000, from = now - 120000;
const a = pair.legA.symbol, b = pair.legB.symbol;
function fill(rowid: number, patch: Partial<Order> = {}, jobId = 'open'): ExecutionRecord {
  return { rowid, jobId, order: {
    id: String(rowid), text: 'test-' + rowid, venue: 'GATE', side: 'BUY', reduceOnly: false,
    qty: '3', filled: '3', status: 'FILLED', terminal: true, average: '100', price: '100', tif: 'POC',
    at: from + rowid, fee: '0.03', feeCoin: 'USDT', ...patch,
  } };
}

test('实收费率按绑定、合约、角色和原单时间取近 24 小时一笔，区分零费、返佣、部分成交', () => {
  const records = [
    fill(1, { at: now, fee: '3' }), fill(2), fill(3, { tif: 'RPI', fee: '-0.06' }),
    fill(4, { at: from + 10, qty: '6', status: 'CANCELLED', fee: '0.09' }),
    fill(5, { at: from + 6, fee: '0.6' }), fill(6, { fee: '0', tif: 'IOC' }),
    fill(7, { venue: 'BINANCE', tif: 'FOK' }),
    fill(8, { at: now, symbol: 'GATE_FUTURE_BTC_USDT' }),
    fill(9, { at: now, feeCoin: 'USDC' }), fill(10, { at: now, fee: undefined }),
    fill(11, { at: now + 1 }), fill(12, { at: now - FEE_SAMPLE_TTL, tif: 'IOC', venue: 'BINANCE' }),
    fill(13, { terminal: false }), fill(14, { executedAmount: '230' }),
  ];
  const groups = new Map([['primary', records]]);
  const seen = recentFeeSamples(groups, 1, pair, now);
  assert.deepEqual(seen.map(v => [v.symbol, v.role, Number(v.bps)]).sort(), [
    [a, 'maker', 3], [a, 'rpi', -2], [a, 'taker', 0], [b, 'taker', 1],
  ].sort());
  assert.equal(seen.find(e => e.role === 'maker')?.at, from + 10);
  assert.deepEqual(recentFeeSamples(groups, undefined, pair, now), []);
  assert.deepEqual(recentFeeSamples(groups, 1, pair, now + FEE_SAMPLE_TTL + 1), []);
});

function fixture() {
  const positions = { ...flat(), GATE: '2', BINANCE: '-2' };
  const identities: Record<string, [string, string]> = { [a]: ['1', String(from)], [b]: ['2', String(from + 1)] };
  const account: Account = { uid: '19', at: now, equity: '100', available: '100', initialMargin: '0',
    positions, leverage: flat(), openOrders: [], risks: {}, openBlocked: null,
    assetPrices: { USDT: '1', USDC: '0.9' },
    positionDetails: { GATE: { qty: '2', markPrice: '102', fundingFee: '-0.2' },
      BINANCE: { qty: '-2', markPrice: '101', fundingFee: '0.3' } } };
  const state: Ledger = { ...emptyEvidence(), binding: { uid: '19', fingerprint: 'test' }, bindingVersion: 'test',
    bindingExecFloor: 0, owned: positions, activePair: pair, pendingAt: null, inBatch: false, notice: null,
    leverage: null, job: null };
  const row: PortfolioRow = { pair, key: pairKey(pair), ownedA: '2', ownedB: '-2', saved: true,
    pending: false, pendingLeverage: false, residual: false, revision: 7, job: null, notice: null, adl: false,
    rebalance: false, reservedUsd: '0', at: now, spreadBps: '0', exposureUsd: '406', pnlUsd: '2',
    realizedByCoin: { USDT: '111' }, feesByCoin: { USDT: '17' } };
  const records = [
    fill(1, { at: from - 100, fee: '60' }, 'earlier'),
    fill(2, { at: from - 10, reduceOnly: true, side: 'SELL' }, 'earlier'),
    fill(3), fill(4, { venue: 'BINANCE', side: 'SELL', fee: '-0.01', feeCoin: 'USDC' }),
    fill(5, { reduceOnly: true, side: 'SELL', qty: '1', filled: '1', average: '103' }, 'exit'),
    fill(6, { reduceOnly: true, venue: 'BINANCE', qty: '1', filled: '1', average: '99' }, 'exit'),
  ];
  const groups = new Map([['primary', records]]);
  const read = () => holdingIncome(row, state, 'primary', account, groups, identities);
  return { records, identities, account, row, state, groups, read };
}

test('双腿本轮毛盈亏含已平部分，仅减本轮实收，资金费正收负付，旧轮与累计账本不相加', () => {
  assert.deepEqual(fixture().read(), { at: now, fundingUsd: '0.1',
    cycle: { from, grossUsd: '6', feesUsd: '0.081' } });
});

test('当前资金费与交易期间不明时不合成综合净收益，缺币种、换仓、异组、缺单与截断均降级', () => {
  for (const edit of [
    f => { f.identities[a]![1] = String(now - 1); },
    f => { f.records[3]!.jobId = 'other'; },
    f => { f.records[3]!.order.feeCoin = undefined; },
    f => { f.records[3]!.order.feeCoin = 'UNKNOWN'; },
    f => { f.records[3]!.order.fee = undefined; },
    f => { f.records[3]!.order.terminal = false; },
    f => { f.records[3]!.order.side = 'BUY'; },
    f => { f.records[3]!.order.at = now + 1; },
    f => { f.records.pop(); },
    f => { f.records.splice(0, 2); },
    f => { f.groups.set('other', [fill(7)]); },
    f => { f.state.bindingExecFloor = 4; },
  ] as ((f: ReturnType<typeof fixture>) => void)[]) {
    const context = fixture();
    edit(context);
    assert.equal(context.read()?.cycle, undefined);
  }
});

test('共享腿、实仓归属冲突、缺资金费、未决和旧账户均不归属在仓净额', () => {
  for (const edit of [
    f => { f.row.pending = true; },
    f => { f.row.pendingLeverage = true; },
    f => { f.row.residual = true; },
    f => { f.account.uid = '20'; },
    f => { f.account.positionDetails!.BINANCE!.qty = '-1'; },
    f => { f.account.positionDetails!.GATE!.fundingFee = undefined; },
    f => { f.account.assetPrices!.USDT = '0'; },
    f => { f.state.sharedSymbols = [b]; },
    f => { f.account.peerPositionsBySymbol = { [a]: '2' }; },
  ] as ((f: ReturnType<typeof fixture>) => void)[]) {
    const context = fixture();
    edit(context);
    assert.equal(context.read(), undefined);
  }
});
