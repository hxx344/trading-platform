import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openLedger } from '../src/crossex/ledger.ts';
import type { Account, Job, Order } from '../src/crossex/types.ts';
import { units } from '../src/decimal.ts';
import type { BitgetKoruOrderRecord } from '../src/exdiv-arb/bitget-koru/types.ts';
import { closedCapital } from '../src/service/analytics/capital.ts';
import { collectExecutionQuality } from '../src/service/analytics/execution-quality.ts';
import { formatAnalyticsExport } from '../src/service/analytics/export.ts';
import { collectPnlAttribution } from '../src/service/analytics/pnl-attribution.ts';
import { computePortfolioMetrics } from '../src/service/analytics/portfolio-metrics.ts';
import { DAY_MS as D, windowBounds, type AnalyticsOverviewReport } from '../src/service/analytics/types.ts';
import { openAnalytics } from '../src/service/analytics/wiring.ts';

const end = Date.parse('2026-12-24T12:00:00+08:00');
const start = Date.parse('2026-12-17T00:00:00+08:00');
const now = () => end;
const account = 'binance:mainnet:personal-key';
const symbol = 'GATE_FUTURE_KORU_USDT';

test('北京日界与同一次截止点传入组合、短线、外部套利和原油', async () => {
  assert.deepEqual(windowBounds('7d', end), { windowStartMs: start, windowEndMs: end });
  assert.equal(computePortfolioMetrics({ range: '7d', nowMs: end, history: null, strategyRealizedNetPnlUsd: null, strategyRealizedPartial: true }).windowStartMs, start);
  const seen: number[] = [];
  const views = openAnalytics({ now, dexForward: { page: async request => {
    if (request.path.startsWith('scalp/')) seen.push(request.reportAt!);
    return { status: 200, body: { summary: {}, from: start, to: end } };
  } } as NonNullable<Parameters<typeof openAnalytics>[0]['dexForward']>,
    oilPnl: { read: () => assert.fail(), analytics: (_r, since, at) => {
      assert.equal(since, start);
      seen.push(at);
      return { keys: [], body: null };
    } },
  });
  try {
    const report = await views.views.overview('7d', new AbortController().signal);
    assert.equal(report.windowStartMs, start);
    assert.deepEqual(seen, [end, end, end]);
  } finally { views.close(); }
  let at = 0;
  const result = await collectPnlAttribution({ now, externalArb: async (_range, asOf) => { at = asOf; throw new Error('offline'); },
    dex: { readLive: async () => null, readMaker: async () => null,
      readScalpProfit: async () => ({ summary: { trades: 1 }, from: start + 1 }) } }, '7d');
  assert.equal(at, end);
  assert.equal(result.modules.find(m => m.module === 'dex-scalp')!.dataQuality, 'partial');
});

test('已平本金按重叠持有期加权，排除模拟、未平与重复，不把短持仓整年化成实际收益', async () => {
  const trade = { id: 'a', mode: 'live', status: 'closed', apxQtyRaw: '100', apxSoldRaw: '100', hedgedStrcQty: '2', unwoundStrcQty: '2', entryUsdcRaw: '100000000', openedAt: start - D,
    closedAt: start + D, realizedPnlUsd: 8, hedgeFeeUsd: 1 };
  const items = [trade, { ...trade, id: 'b', openedAt: start, closedAt: start + 2 * D, realizedPnlUsd: -4 },
    { ...trade, mode: 'observe' }, { ...trade, status: 'open' }];
  const calc = closedCapital(items, false, end)!;
  assert.deepEqual(calc, { trades: 2, principalUsd: 200, capitalDays: 400, averageUsd: 133.33,
    peakUsd: 200, dailyPer10k: 100, returnPct: 2, simpleAnnualPct: 365, netUsd: 4, realizedDrawdownUsd: 4 });
  assert.equal(closedCapital([{ ...trade, apxSoldRaw: '20' }], false, end), undefined);
  assert.equal(closedCapital([{ ...trade, unwoundStrcQty: '0' }], false, end), undefined);
  const loop = { ...trade, createdAt: start, equityUsdc: 20, realizedPnlUsdc: 2,
    collateralApyRaw: '1000', closedCollateralApyRaw: '1000', hedgeQty: '2', unwoundHedgeQty: '2', borrowSharesRaw: '0' };
  assert.equal(closedCapital([loop], true, end)?.netUsd, 2);
  assert.equal(closedCapital([{ ...loop, borrowSharesRaw: '1' }], true, end), undefined);
  assert.equal(closedCapital([{ ...loop, closedCollateralApyRaw: '990' }], true, end), undefined);
  assert.equal(closedCapital([...items, trade], false, end), undefined);
  assert.equal(closedCapital([{ ...trade, closedAt: end + 1 }], false, end), undefined);
  assert.equal(closedCapital([{ ...trade, entryUsdcRaw: '0' }], false, end), undefined);
  const apyx = (extra: object) => collectPnlAttribution({ now, apyxExec: {
    state: () => ({}), history: () => ({ items: [{ ...trade, ...extra }] }),
  } }, '7d').then(r => r.modules.find(m => m.module === 'apyx-exec')!);
  assert.equal((await apyx({})).efficiency?.dailyPer10k, 400);
  assert.equal((await apyx({ hedgeFeeUsd: null })).efficiency, undefined);
});

function dbFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs(id TEXT, status TEXT, created_at INTEGER, json TEXT); CREATE TABLE operations(id TEXT, job_id TEXT, leg INTEGER, venue TEXT, client_order_id TEXT, state TEXT, settled INTEGER, json TEXT)');
  function book(id: string, contract: string, qty: string, px: string, close = false, at = end - 100,
    baseline = '0', gold = false, owner = account, extra = {}) {
    const side = contract === 'SKHYUSDT' ? 'short' : 'long';
    const action = close ? 'close' : 'open';
    const leg = { index: 0, reduceOnly: close, venue: 'binance', symbol: contract, side, baseline, accountKey: owner,
      orderSide: (side === 'long') !== close ? 'buy' : 'sell', instrument: { contractSize: '2', settleAsset: 'USDT' } };
    const legs = gold ? [leg, { ...leg, index: 1, symbol: 'XAUUSDT' }] : [leg];
    db.prepare("INSERT INTO jobs VALUES(?, 'completed', ?, ?)").run(id, at, JSON.stringify({ id, status: 'completed', action, legs }));
    const clientOrderId = 'pa1-' + id.replace(/-/g, '').slice(0, 24) + '-0';
    db.prepare("INSERT INTO operations VALUES(?, ?, 0, 'binance', ?, 'filled', 1, ?)").run(id, id, clientOrderId,
      JSON.stringify({ id, jobId: id, leg: 0, venue: 'binance', clientOrderId, request: { clientOrderId, symbol: contract,
        side: leg.orderSide, positionSide: side, quantity: qty, type: 'market', reduceOnly: close },
        state: 'filled', filledQuantity: qty, averagePrice: px, lastCheckedAt: at, ...extra }));
  }
  return { db, book };
}

test('跨日开仓重放成本、合约乘数、部分平空与外部调平，不泄漏账户或重复计入净额', async t => {
  const { db, book } = dbFixture();
  t.after(() => db.close());
  book('one', 'SKHYUSDT', '2', '12', false, start - D);
  book('two', 'SKHYUSDT', '2', '16', false, start, '2');
  book('three', 'SKHYUSDT', '3', '11', true, end - 200, '4');
  book('sim', 'SKHYUSDT', '100', '9', false, end - 120, '0', false, 'binance:simulated:test');
  const read = () => collectPnlAttribution({ now, storeDb: db, hynixEnabled: true }, '7d');
  const report = await read(), row = report.modules.find(m => m.module === 'hynix')!;
  assert.equal(row.grossPnlUsd, 18);
  assert.equal(row.turnoverUsd, 130);
  assert.equal(row.balances?.[0]?.held, '1');
  assert.equal(row.balances?.[0]?.cost, 14);
  assert.equal(row.netPnlUsd, null);
  assert.equal(report.totals.netPnlUsd, null);
  assert.doesNotMatch(JSON.stringify(report), /personal-key/);
  book('external', 'SKHYUSDT', '1', '10', true, end - 1, '3');
  assert.equal((await read()).modules.find(m => m.module === 'hynix')!.grossPnlUsd, null);
});

test('CL 同账户按原油、金油、外部三份核对，缺仓与过期不推断外部，导出仅含别名', async t => {
  const { db, book } = dbFixture();
  t.after(() => db.close());
  book('oil', 'CLUSDT', '5', '60');
  book('gold', 'CLUSDT', '2', '63', false, end - 50, '5', true);
  const read = (quantity: string, receivedAt = end) => collectPnlAttribution({ now, storeDb: db, oilEnabled: true,
    goldoilEnabled: true, oilSnapshot: () => ({ keys: [account], body: {
      start, totals: { realized: '50', fee: '-1', funding: '1' },
      accounts: [{ venue: 'binance', positions: { receivedAt, rows: [{ symbol: 'CLUSDT', side: 'long', quantity }] } }],
    } }) }, '7d');
  const report = await read('10');
  const line = report.sharedHoldings![0]!;
  assert.deepEqual([line.actual, line.oil, line.goldoil, line.external], ['10', '5', '2', '3']);
  assert.equal(report.modules.find(m => m.module === 'oil')!.netPnlUsd, null);
  assert.equal((await read('10', end - 1000)).sharedHoldings![0]!.external, null);
  assert.equal((await read('6')).sharedHoldings![0]!.external, null);
  assert.equal((await read('10', end - 120001)).sharedHoldings![0]!.actual, null);
  const overview = { attribution: report, generatedAt: end, range: '7d', windowStartMs: start, windowEndMs: end } as AnalyticsOverviewReport;
  const csv = formatAnalyticsExport(overview, 'positions', 'csv');
  assert.match(csv.body, /oil-shared/);
  assert.doesNotMatch(csv.body, /personal-key/);
  assert.match(formatAnalyticsExport(overview, 'attribution', 'json').body, /capital_days/);
});

function order(id: string, close: boolean, at: number, price: string): Order {
  return { id, text: 'local-' + id, venue: 'GATE', side: close ? 'SELL' : 'BUY', reduceOnly: close,
    price, average: price, at, status: 'FILLED', terminal: true, filled: '1', qty: '1', fee: '0.1', feeCoin: 'USDT' };
}

test('CrossEx 跨任务回放隔离绑定，执行读模型不暴露新增字段，返佣保留符号', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-cross-book-'));
  const db = openLedger(dir, () => {}, undefined, now);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const first = order('1', false, start - 1, '50');
  const second = { ...order('2', true, end, '55'), fee: '-0.2' };
  db.update(s => { s.job = { id: 'first' } as Job; s.owned.GATE = '1'; }, undefined, first);
  db.update(s => { s.job = { id: 'second' } as Job; s.owned.GATE = '0'; }, undefined, second);
  assert.deepEqual(db.currentExecutions(10), [second]);
  assert.deepEqual(db.recentExecutions(10).rows.map(r => r.order), [first, second]);
  const read = () => collectPnlAttribution({ now, crossExState: () => ({ configured: true }),
    crossOrders: () => ({ ...db.performanceOrders(), account: undefined }) }, '7d');
  const cx = (await read()).modules.find(m => m.module === 'crossex')!;
  assert.deepEqual([cx.grossPnlUsd, cx.afterFeesUsd, cx.feesUsd, cx.netPnlUsd], [5, 5.2, -0.2, null]);
  db.update(s => { s.bindingVersion = 'another-binding'; });
  assert.equal(db.performanceOrders().orders.length, 0);
});

test('CrossEx 最新仓位和保证金须逐合约一致，缺手续费、未决、缺期初都不计算扣费额', async () => {
  const account = { at: end, positionsBySymbol: { [symbol]: '1' },
    positionDetailsBySymbol: { [symbol]: { qty: '1', unrealizedPnl: '2.5', initialMargin: '7' } } } as unknown as Account;
  const read = async (pending: boolean, gap: boolean, qty: string) => (await collectPnlAttribution({
    now, crossExState: () => ({ configured: true }),
    crossOrders: () => ({ account, owned: { [symbol]: qty }, orders: [{ ...order('1', false, end, '50'), fee: undefined }], gap, pending }),
  }, '7d')).modules.find(m => m.module === 'crossex')!;
  const cx = await read(false, false, '1');
  assert.deepEqual([cx.feesUsd, cx.unrealizedUsd, cx.marginUsd], [null, 2.5, 7]);
  assert.equal((await read(true, false, '1')).marginUsd, undefined);
  assert.equal((await read(false, true, '1')).turnoverUsd, undefined);
  assert.equal((await read(false, false, '2')).marginUsd, undefined);
  account.at -= 90_001;
  assert.equal((await read(false, false, '1')).unrealizedUsd, undefined);
});

test('Bitget 四腿按独立库逐笔核对成交量、成交额和费用，累计对不上拒绝出数', async () => {
  const orders = [false, true].map((close, i) => {
    const price = close ? '55' : '50', side = close ? 'sell' : 'buy', id = String(i + 1);
    return { uid: 'private-uid', venue: 'bitget', remoteOrdId: id, status: 'filled', side, reduceOnly: close,
      qty: '1', filledQty: '1', bookedFilledQty: '1', symbol: 'KORUUSDT', fee: '-0.2', bookedFee: '-0.2',
      bookedQuoteUnits: String(units(price) * units('1')), fillsByTradeId: {
        [id]: { tradeId: id, ordId: id, symbol: 'KORUUSDT', side, qty: '1', price, fee: '-0.2', feeCcy: 'USDT', ts: end - 100 + i },
      } } as BitgetKoruOrderRecord;
  });
  const read = async () => (await collectPnlAttribution({ now, bitgetOrders: () => ({ orders, gap: false }) }, '7d'))
    .modules.find(m => m.module === 'exdiv-bitget-koru')!;
  const row = await read();
  assert.deepEqual([row.grossPnlUsd, row.turnoverUsd, row.feesUsd, row.afterFeesUsd], [5, 105, 0.4, 4.6]);
  assert.doesNotMatch(JSON.stringify(row), /private-uid/);
  orders[0]!.bookedFilledQty = '0.9';
  assert.equal((await read()).grossPnlUsd, null);
});

test('旧账户往返与同步失败的原油账单均不能因期末相符归给策略', async t => {
  const { db, book } = dbFixture();
  t.after(() => db.close());
  book('1245aabb-380c-46ee-893a-710203040506', 'CLUSDT', '5', '60');
  for (const [error, through] of [['offline', end], [null, end - 100], [null, end]] as const) {
    const report = await collectPnlAttribution({ now, storeDb: db, oilEnabled: true, oilSnapshot: () => ({
      keys: [account], body: { start, totals: { realized: '50', fee: '-1', funding: '1' },
        accounts: [{ venue: 'binance', ledger: { error, start, coveredUntil: through, syncedAt: end },
          symbols: [{ symbol: 'CLUSDT', realized: '50', fee: '-1', funding: '1.25' }],
          positions: { receivedAt: end, rows: [{ symbol: 'CLUSDT', side: 'long', quantity: '5' }] } }] },
    }) }, '7d');
    const oil = report.modules.find(m => m.module === 'oil')!;
    assert.equal(report.sharedHoldings![0]!.external, '0');
    assert.deepEqual(oil.balances![0]!.references, ['1245aabb / 1']);
    const stmt = report.oilSettlements![0]!;
    assert.equal(stmt.through, through - 1);
    assert.equal(stmt.unassigned, error || through === end - 100 ? null : '50.25');
    assert.equal(stmt.feeCost, error || through === end - 100 ? null : '1');
    if (stmt.unassigned) {
      Object.assign(stmt, { realized: '-2.123456789', feeCost: '-0.01', funding: '-1', unassigned: '-3.113456789' });
      const csv = formatAnalyticsExport({ attribution: report, generatedAt: end, range: '7d' } as AnalyticsOverviewReport,
        'positions', 'csv').body;
      assert.match(csv, /,-2\.123456789,-0\.01,-1,-3\.113456789,/);
    }
    assert.equal(oil.netPnlUsd, null);
    assert.equal(oil.grossPnlUsd, null);
    assert.equal(report.totals.netPnlUsd, null);
  }
});

test('原单不符、成交超量及拒单带成交均拒绝定价', async t => {
  const { db, book } = dbFixture();
  t.after(() => db.close());
  book('one', 'SKHYUSDT', '2', '12');
  const run = async () => (await collectPnlAttribution({ now, storeDb: db, hynixEnabled: true }, '7d'))
    .modules.find(m => m.module === 'hynix')!.turnoverUsd;
  assert.equal(await run(), 48);
  for (const json of ["'$.request.symbol','OTHER'", "'$.request.quantity','1'", "'$.request.side','buy'",
    "'$.venue','bybit'", "'$.request.clientOrderId','other'", "'$.request.reduceOnly',true"]) {
    db.exec('SAVEPOINT before_change');
    db.exec('UPDATE operations SET json=json_set(json,' + json + ')');
    assert.equal(await run(), undefined);
    db.exec('ROLLBACK TO before_change; RELEASE before_change');
  }
  db.exec("UPDATE operations SET state='rejected', json=json_set(json,'$.state','rejected')");
  assert.equal(await run(), undefined);
});

test('跨零点的 DEX 回包按总览截止时间筛选，遥测晚开始或尾页都提示不完整', async () => {
  const at = Date.parse('2026-12-24T23:59:59.990+08:00');
  const trades = [at, at + 20].map(closedAt => ({ mode: 'live', id: String(closedAt), closedAt, netUsd: 1, grossUsd: 2,
    feesUsd: 1, orders: [{ sentAt: closedAt, filledQty: 1, qty: 1 }] }));
  const dex = {
    readLive: async () => ({ trades }),
    readMaker: async () => ({ trades, recentOrders: trades.map(t => ({ createdAt: t.closedAt, mode: 'live', status: 'filled' })) }),
    readScalpProfit: async () => ({ summary: { trades: 0 } }),
    readScalpTelemetry: async () => ({ summary: { sent: 300, filled: 300, totalMs: { p50: 105 } },
      ordersShown: 1, ordersTotal: 300, telemetrySince: at - D, orders: [{ totalMs: 900 }] }),
  };
  for (const range of ['7d','all'] as const) {
    const pnl = await collectPnlAttribution({ now: () => at, dex }, range);
    const exec = await collectExecutionQuality({ now: () => at, dex }, range);
    for (const key of ['dex-live','dex-maker']) {
      assert.equal(pnl.modules.find(m => m.module === key)!.netPnlUsd, 1);
      assert.equal(exec.modules.find(m => m.module === key)!.orderCount, 1);
    }
    const scalp = exec.modules.find(m => m.module === 'dex-scalp')!;
    assert.equal(scalp.dataQuality, 'partial');
    assert.equal(scalp.latencyP50Ms, 105);
    assert.match(scalp.notes.join(' '), /仅有最近/);
  }
});

test('DEX 仅有截止后的记录时禁用累计回填，跨界保留已发送委托但不提前计算结果', async () => {
  const read = (sentAt: number) => collectExecutionQuality({ now, dex: {
    readLive: async () => ({ trades: [{ id: 'late', closedAt: end + 1, netUsd: 10,
      orders: [{ sentAt, filledQty: 1, confirmAt: end + 1 }] }],
      outcomes: { total: { traded: 1, singleLeg: 1 } } }),
    readMaker: async () => ({ mode: 'live', recentOrders: [{ createdAt: sentAt, doneAt: end + 1, hedgeAt: end + 2,
      status: 'filled', filledQty: 1, hedgeSlipBps: 22 }], funnel: { placed: 1, submitted: 1, filledNormal: 1 }, hedgeSlipDist: { avgBps: 22 } }),
    readScalpTelemetry: async () => ({}),
  } }, 'all');
  for (const before of [true, false]) {
    const report = await read(before ? end - 10 : end + 1);
    for (const key of ['dex-live', 'dex-maker']) {
      const row = report.modules.find(m => m.module === key)!;
      assert.equal(row.orderCount, before ? 1 : 0);
      assert.notEqual(row.fillRate, 1);
      assert.equal(row.latencyP50Ms, null);
      assert.equal(row.avgSlippageBps, null);
      assert.equal(row.residualLegRate, null);
    }
  }
});

test('Maker 按挂单、成交和对冲各自时间统计，已挂未成交仍在分母', async () => {
  const maker = { mode: 'live', createdAt: end - 10, restingAt: end - 9, doneAt: end - 2, hedgeAt: end,
    status: 'filled', filledQty: 2, qty: 2, hedgeSlipBps: 4 };
  for (const range of ['7d', 'all'] as const) {
    const report = await collectExecutionQuality({ now, dex: {
      readLive: async () => ({}), readScalpTelemetry: async () => ({}),
      readMaker: async () => ({ mode: 'live', recentOrders: [
        maker, { ...maker, doneAt: end + 1, hedgeAt: end + 2, hedgeSlipBps: 90 },
        { ...maker, restingAt: end + 1, doneAt: end + 2, hedgeAt: end + 3 },
      ] }),
    } }, range);
    const row = report.modules.find(m => m.module === 'dex-maker')!;
    assert.deepEqual([row.orderCount, row.fillRate, report.summary.fillRate], [3, 0.5, 0.5]);
    assert.equal(row.avgSlippageBps, 4);
    assert.equal(row.latencyP50Ms, 2);
    const lateHedge = await collectExecutionQuality({ now, dex: {
      readLive: async () => ({}), readScalpTelemetry: async () => ({}),
      readMaker: async () => ({ mode: 'live', recentOrders: [{ ...maker, doneAt: end, hedgeAt: end + 1 }] }),
    } }, range);
    assert.equal(lateHedge.summary.fillRate, 1);
    assert.equal(lateHedge.summary.avgSlippageBps, null);
    assert.equal(lateHedge.summary.latencyP50Ms, null);
  }
});
