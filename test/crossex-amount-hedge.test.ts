import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { collectEvidence, evidenceRows } from '../src/crossex/client.ts';
import { capturePush, privateReads } from '../src/crossex/evidence.ts';
import { markRestart } from '../src/crossex/execution.ts';
import { executePairBatch, reconcileGenericPending, repairGenericResidual } from '../src/crossex/generic-exec.ts';
import { parsePlan } from '../src/crossex/guards.ts';
import { digest, flat, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { ownedQtyFor } from '../src/crossex/pair.ts';
import type { Order } from '../src/crossex/types.ts';

const a = 'BYBIT_FUTURE_MAGMA_USDT', b = 'BINANCE_FUTURE_MAGMA_USDT';
const uid = '1001';
type Fill = [id: string, qty: string, price: string];
type Scenario = {
  mode?: 'maker' | 'fok';
  average: string;
  executedAmount?: string;
  filled?: string;
  trades: Fill[];
  late?: Fill[];
  projected?: boolean;
  lostLookup?: boolean;
  legacy?: { stage: 'dispatch' | 'restart' | 'repair'; price: string };
};

// 普通 1:1 名义组合，B 标记价 0.5、数量步长 1。只统计通过临发守卫的真实请求。
async function replay(t: TestContext, scenario: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-amount-'));
  const open = () => openLedger(dir, () => {});
  let book = open(), clock = 1_800_000_000_000;
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const mode = scenario.mode ?? 'maker';
  const plan = parsePlan({
    pair: { id: 'magma', ratioMode: 'notional', ratio: '1',
      legA: { venue: 'BYBIT', symbol: a, side: 'LONG' }, legB: { venue: 'BINANCE', symbol: b, side: 'SHORT' } },
    mode, action: 'open', short: 'BINANCE', qty: scenario.legacy ? '200' : '100', slice: '100', intervalSec: 60,
    spreadBps: '-200', slippageBps: '200', capital: '5000', gateLeverage: '10', shortLeverage: '10',
    feeBps: '5', dividend: '0',
  });
  book.update(s => {
    s.binding = { uid, fingerprint: 'fp' };
    s.activePair = plan.pair;
    s.job = { id: 'amount', plan, status: 'running', done: '0', batches: 0, message: '', pending: null, lastOrders: [],
      nextAt: clock, createdAt: clock, updatedAt: clock, validUntil: clock + 86_400_000 };
    if (scenario.legacy) s.job.autoResume = { generic: true, attempts: 0, until: s.job.validUntil };
  });
  const sent: Order[] = [];
  const now = () => clock;
  const quote = (venue: Quote['venue'], symbol: string): Quote => ({
    venue, symbol, quoteCoin: 'USDT', at: clock, mark: '0.5', markAt: clock, bid: '0.5', ask: '0.5001',
    bids: [['0.5', '5000']], asks: [['0.5001', '5000']], funding: '0.0001', nextFunding: clock + 3600000,
    ruleAt: clock, capacity: null, capacityAt: clock, capacityError: null, error: null,
    rule: { min: '1', step: '1', tick: '0.0001', minNotional: '5', maxLimit: '10000', maxMarket: '10000',
      defaultLeverage: '10', supportRpi: false, supportCross: true,
      tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }] },
  });
  let reads = privateReads(book, now);
  function observe(fills: Fill[], history: boolean) {
    const first = sent[0];
    const rows = fills.map(([transaction_id, qty, price]) => ({
      user_id: uid, symbol: a, exchange_type: first.venue, text: first.text, order_id: first.id, side: first.side,
      transaction_id, qty, price, create_time: String(first.at - 1),
    }));
    if (!history) return capturePush(book, rows, true);
    const read = reads.begin()!;
    try { read.watch.capture(rows, true); } finally { read.finish(); }
  }
  let delivered = false, restarted = false;
  // 回放升级前已入账的首腿，旧库保留了完整逐笔，但执行记录没有争议标记。
  function loadOldTrades(price: string) {
    const first = sent[0];
    book.update(s => {
      s.hedgeVeto!.trades = { [first.text]: { 'trade-81': { filled: first.filled, tradePrice: price, at: first.at } } };
      if (scenario.legacy?.stage === 'restart') s.inBatch = true;
    });
  }
  const read = async () => {
    if (sent.length === 1 && scenario.legacy?.stage === 'dispatch' && !delivered) {
      delivered = true;
      loadOldTrades(scenario.legacy.price);
    }
    if (sent.length === 1 && scenario.late && !delivered) {
      delivered = true;
      observe(scenario.late, true);
    }
    return { gate: quote('BYBIT', a), short: quote('BINANCE', b) };
  };
  const runtime = (): Parameters<typeof executePairBatch>[0] => ({
    book, now, reads, market: { read, readPair: read }, stopping: () => false, pause: async ms => { clock += ms; },
    cancelMaker: async () => {}, checkL205BeforeOpen: () => () => {},
    client: guard => ({
      async account() {
        const second = sent.find(o => o.symbol === b && o.filled !== '0');
        const ids = sent.filter(o => o.filled !== '0').map(o => [o.symbol, [o.id, String(o.at)]]).sort();
        return { uid, at: clock, equity: '5000', initialMargin: '100', available: '4000', leverage: flat(), positions: flat(),
          leverageBySymbol: { [a]: '10', [b]: '10' }, positionsBySymbol: { [a]: sent[0]?.filled ?? '0', [b]: second ? '-' + second.filled : '0' },
          positionVersion: ids.length ? digest(JSON.stringify(ids)) : undefined,
          assetPrices: { USDT: '1' }, openOrders: [], risks: {}, openBlocked: null };
      },
      async place(intent) {
        guard!();
        const id = String(71 + sent.length);
        const miss = scenario.legacy && scenario.legacy.stage !== 'dispatch' && sent.length === 1;
        const filled = miss ? '0' : sent.length ? intent.qty : scenario.filled ?? intent.qty;
        sent.push({ ...intent, id, at: ++clock, terminal: true, status: filled === intent.qty ? 'FILLED' : 'CANCELLED', filled,
          average: miss ? null : sent.length ? '0.5' : scenario.average, executedAmount: sent.length ? undefined : scenario.executedAmount });
        if (sent.length === 1) observe(scenario.trades, mode === 'fok');
        return id;
      },
      async lookup(intent, _id, watch) {
        if (scenario.lostLookup && !restarted) return null;
        const order = sent.find(o => o.text === intent.text);
        if (watch && order && !scenario.projected) collectEvidence(watch, evidenceRows({
          user_id: uid, symbol: order.symbol, exchange_type: order.venue, text: order.text, order_id: order.id,
          type: 'LIMIT', time_in_force: order.tif ?? 'FOK', side: order.side, reduce_only: String(order.reduceOnly),
          position_side: 'NONE', position_mode: 'SINGLE', attribute: 'COMMON', business_type: 'FUTURE',
          price: order.price, qty: order.qty, update_time: String(order.at), state: order.status,
          executed_qty: order.filled, executed_avg_price: order.average, executed_amount: order.executedAmount,
        }, false), 'detail');
        return order ?? null;
      },
      async history() { return { orders: [], trades: [] }; },
      async proveMissing() {}, async setLeverage() {},
    }),
  });
  await executePairBatch(runtime());
  if (scenario.late || scenario.legacy?.stage === 'dispatch') assert.ok(delivered, book.state.job!.message);
  if (scenario.legacy && scenario.legacy.stage !== 'dispatch') {
    assert.deepEqual(sent.map(o => o.filled), ['100', '0'], book.state.job!.message);
    assert.equal(book.state.job!.genericRepair?.first?.text, sent[0].text);
    loadOldTrades(scenario.legacy.price);
  }
  book.close();
  book = open();
  restarted = true;
  reads = privateReads(book, now);
  return { book, sent, now, recheck: () => reconcileGenericPending(runtime()), history: (fills: Fill[]) => observe(fills, true),
    repair: () => repairGenericResidual(runtime(), () => {}, false, 3) };
}

const full: Fill = ['81', '100', '0.5'];
const history: Fill[] = [['81', '50', '0.5001'], ['82', '50', '0.5003']];

async function pending(t: TestContext, scenario: Scenario) {
  const { book, sent, recheck } = await replay(t, scenario);
  const job = book.state.job!;
  assert.deepEqual(sent.map(o => o.qty), ['100'], job.message);
  assert.equal(job.status, 'review');
  assert.equal(job.pending?.text, sent[0].text);
  assert.equal(book.evidence.pendingId, sent[0].id);
  assert.equal(book.evidence.pendingFill, sent[0].filled);
  assert.equal(book.evidence.pendingConflict, true);
  assert.equal(book.evidence.pendingIdentityConflict, false);
  await assert.rejects(recheck(), /冲突|不符/);
  assert.equal(book.state.job!.pending?.text, sent[0].text);
  assert.equal(book.state.job!.done, '0');
  assert.equal(ownedQtyFor(book.state, a), '0');
  assert.equal(ownedQtyFor(book.state, b), '0');
  assert.deepEqual(book.currentExecutions(5), []);
  assert.equal(sent.length, 1);
}

test('CX-FILL-AMOUNT 普通 Maker 满成逐笔与原号均价冲突时禁止发出 98 份对冲，重启保留原单', async t => {
  await pending(t, { average: '0.49', trades: [full] });
});

test('CX-FILL-AMOUNT 双 FOK 历史逐笔加权金额与原号冲突时禁止发出 101 份对冲', async t => {
  await pending(t, { mode: 'fok', average: '0.505', trades: history });
});

test('CX-FILL-AMOUNT 普通时序部分撤余按已成数量核对逐笔，均价矛盾不发 49 份对冲', async t => {
  await pending(t, { average: '0.49', filled: '50', trades: [['81', '50', '0.5']] });
});

test('CX-FILL-AMOUNT 逐笔均价一致但已报累计金额矛盾，保留原号且不发对冲', async t => {
  await pending(t, { average: '0.5', executedAmount: '49.99', trades: [full] });
});

test('CX-FILL-AMOUNT 适配器仅返回解析后终态时，部分撤余的金额冲突也须随原号落盘', async t => {
  await pending(t, { projected: true, average: '0.5', filled: '50', executedAmount: '24.5', trades: [['81', '50', '0.5']] });
});

test('CX-FILL-AMOUNT 首腿结清后迟到逐笔补齐才出现冲突，保留原账和争议且不发对冲', async t => {
  const seen: Fill = ['81', '40', '0.5'];
  const { book, sent } = await replay(t, { average: '0.49', trades: [seen], late: [seen, ['82', '60', '0.5']] });
  assert.deepEqual(sent.map(o => o.qty), ['100'], book.state.job!.message);
  assert.equal(book.state.job!.status, 'review');
  assert.equal(book.state.job!.done, '100');
  assert.equal(ownedQtyFor(book.state, a), '100');
  assert.equal(ownedQtyFor(book.state, b), '0');
  assert.equal(book.hedgeDisputed(sent[0].text), true);
  assert.deepEqual(book.currentExecutions(5).map(o => [o.text, o.id, o.filled, o.average]), [[sent[0].text, '71', '100', '0.49']]);
});

test('CX-FILL-AMOUNT 双 FOK 原单暂时查无，重启后历史补齐且金额矛盾时只查不重发', async t => {
  const f = await replay(t, { mode: 'fok', average: '0.505', trades: [history[0]], lostLookup: true });
  assert.equal(f.book.evidence.pendingFill, '50');
  assert.equal(f.book.evidence.pendingConflict, false);
  assert.equal(f.book.state.job!.pending?.text, f.sent[0].text);
  f.history(history);
  assert.equal(f.book.evidence.pendingFill, '100');
  await assert.rejects(f.recheck(), /冲突|不符/);
  assert.equal(f.book.evidence.pendingConflict, true);
  assert.equal(f.book.evidence.pendingId, f.sent[0].id);
  assert.equal(f.book.state.job!.pending?.text, f.sent[0].text);
  assert.deepEqual(f.book.currentExecutions(5), []);
  assert.equal(f.sent.length, 1);
});

test('完整一致、迟到重复、部分撤余与未覆盖累计量的逐笔都只按原号结算一次', async t => {
  for (const scenario of [
    { average: '0.5', executedAmount: '50', trades: [full, full] },
    { mode: 'fok', average: '0.5002', executedAmount: '50.02', trades: [...history, ...history] },
    { average: '0.5', trades: [], late: [full, full] },
    { average: '0.5', filled: '50', trades: [['81', '50', '0.5']] },
    { average: '0.49', trades: [['81', '50', '0.5'], ['81', '50', '0.5']] },
  ] satisfies Scenario[]) {
    const { book, sent } = await replay(t, scenario);
    const hedge = scenario.filled ?? (scenario.average === '0.49' ? '98' : '100');
    assert.deepEqual(sent.map(o => o.qty), ['100', hedge], book.state.job!.message);
    assert.equal(sent[1].tif ?? 'FOK', scenario.mode === 'fok' ? 'FOK' : 'IOC');
    assert.equal(ownedQtyFor(book.state, b), '-' + hedge);
    assert.deepEqual(book.currentExecutions(5).map(o => o.filled), [scenario.filled ?? '100', hedge]);
    assert.equal(book.hedgeDisputed(sent[0].text), false);
  }
});

test('CX-FILL-AMOUNT 旧账本已结首腿含完整矛盾逐笔，重启无新回报也不能恢复授权', async t => {
  for (const price of ['0.49', '0.5']) {
    const f = await replay(t, { average: '0.5', trades: [], legacy: { stage: 'restart', price } });
    assert.equal(f.book.hedgeDisputed(f.sent[0].text), false);
    markRestart(f.book, f.now());
    if (price === '0.49') {
      assert.equal(f.book.state.job!.autoResume, undefined);
      assert.match(f.book.state.job!.message, /首腿原号.*冲突/);
      await assert.rejects(f.recheck(), /首腿原号.*冲突/);
    } else {
      assert.equal(f.book.state.job!.autoResume?.generic, true);
      await f.recheck();
    }
    assert.equal(f.book.state.job!.status, 'review');
    assert.equal(f.book.state.job!.genericRepair!.first!.text, f.sent[0].text);
    assert.equal(f.sent.length, 2);
    assert.deepEqual(f.book.currentExecutions(5).map(o => o.filled), ['100', '0']);
  }
});

test('CX-FILL-AMOUNT 旧账本无新回报时补差仍核对已存逐笔，矛盾停发，一致只补实际缺口', async t => {
  for (const price of ['0.5', '0.49']) {
    const f = await replay(t, { average: '0.5', trades: [], legacy: { stage: 'repair', price } });
    assert.equal(f.book.hedgeDisputed(f.sent[0].text), false);
    const result = await f.repair();
    const consistent = price === '0.5';
    assert.deepEqual(f.sent.map(o => o.filled), consistent ? ['100', '0', '100'] : ['100', '0']);
    assert.equal(result, consistent ? 'hedged' : undefined);
    assert.equal(ownedQtyFor(f.book.state, b), consistent ? '-100' : '0');
    assert.equal(f.book.state.job!.genericRepair!.hedged, consistent ? '100' : '0');
  }
});

test('CX-FILL-AMOUNT 首轮对冲临发重验本批已结原号的存量逐笔，不依赖争议标记', async t => {
  for (const price of ['0.5', '0.49']) {
    const f = await replay(t, { average: '0.5', trades: [], legacy: { stage: 'dispatch', price } });
    assert.deepEqual(f.sent.map(o => o.qty), price === '0.5' ? ['100', '100'] : ['100']);
    assert.equal(f.book.state.job!.status, price === '0.5' ? 'running' : 'review');
    assert.equal(f.book.state.job!.done, '100');
  }
});
