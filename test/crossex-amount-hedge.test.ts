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
import { withPositionEvidence } from './crossex-positions-fixture.ts';

const a = 'BYBIT_FUTURE_MAGMA_USDT', b = 'BINANCE_FUTURE_MAGMA_USDT';
const uid = '1001';
type Fill = [id: string, qty: string | undefined, price: string | undefined];
type Progress = [filled: string, average: string, offset?: number];
type FullFrame = { average: string; qty?: string; last?: string; amount?: string; time?: 'missing' | 'invalid' };
type Scenario = {
  mode?: 'maker' | 'fok';
  average: string;
  markA?: string;
  // 舍入链回放使用十位的合法逐笔，与通常的四位盘口分开。
  fineTrades?: boolean;
  executedAmount?: string;
  filled?: string;
  trades: Fill[];
  late?: Fill[];
  progress?: Progress[];
  lateProgress?: Progress[];
  fullFrames?: FullFrame[];
  oldTerminal?: 'only' | 'mixed';
  legacyAverages?: { echo?: Progress };
  amountReport?: { at: 'pending' | 'settled' | 'last'; value?: string; average?: string; progress?: string; lastOnly?: string };
  missingPosition?: boolean;
  projected?: boolean;
  lostLookup?: boolean;
  legacy?: { stage: 'dispatch' | 'restart' | 'repair'; price: string } | { stage: 'resume' };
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
  // 逐笔在终态前 1ms 成交，重启后才读到逐笔时仍使用同一建仓时刻。
  const firstFillAt = (o: Order) => o.at - 1;
  const hasTrade = scenario.trades.length || scenario.late?.length || scenario.legacy?.stage === 'resume';
  const now = () => clock;
  const quote = (venue: Quote['venue'], symbol: string): Quote => ({
    venue, symbol, quoteCoin: 'USDT', at: clock, mark: symbol === a ? scenario.markA ?? '0.5' : '0.5', markAt: clock, bid: '0.5', ask: '0.5001',
    bids: [['0.5', '5000']], asks: [['0.5001', '5000']], funding: '0.0001', nextFunding: clock + 3600000,
    ruleAt: clock, capacity: null, capacityAt: clock, capacityError: null, error: null,
    rule: { min: '1', step: '1', tick: scenario.fineTrades && symbol === a ? '0.0000000001' : '0.0001', minNotional: '5', maxLimit: '10000', maxMarket: '10000',
      defaultLeverage: '10', supportRpi: false, supportCross: true,
      tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }] },
  });
  let reads = privateReads(book, now);
  // 旧版只落下逐段精确金额、时间范围和最新委托均价。
  function saveLegacyAverages() {
    book.update(s => { delete s.pendingAverages; delete s.pendingAverageChecks; });
    const first = sent[0];
    assert.deepEqual(book.evidence.pendingPartialAmounts?.['40'],
      { amount: '20', firstAt: first.at - 1, lastAt: first.at - 1 });
  }
  function observe(fills: Fill[], history: boolean) {
    const first = sent[0];
    const rows = fills.map(([transaction_id, qty, price]) => ({
      user_id: uid, symbol: a, exchange_type: first.venue, text: first.text, order_id: first.id, side: first.side,
      transaction_id, qty, price, create_time: String(firstFillAt(first)),
    }));
    if (!history) return capturePush(book, rows, true);
    const read = reads.begin()!;
    try { read.watch.capture(rows, true); } finally { read.finish(); }
  }
  function progress([executed_qty, executed_avg_price, offset]: Progress) {
    const first = sent[0], read = reads.begin()!;
    try {
      read.watch.capture({ user_id: uid, symbol: a, exchange_type: first.venue, text: first.text, order_id: first.id,
        side: first.side, state: 'PARTIALLY_FILLED', executed_qty, executed_avg_price,
        update_time: offset === undefined ? undefined : String(first.at + offset) }, false);
    } finally { read.finish(); }
  }
  function fullFrame({ average, qty, last, amount, time }: FullFrame) {
    const first = sent[0], read = reads.begin()!;
    try {
      read.watch.capture({ user_id: uid, symbol: a, exchange_type: first.venue, text: first.text, order_id: first.id,
        side: first.side, state: 'FILLED', executed_qty: qty, last_executed_qty: last, executed_avg_price: average,
        executed_amount: amount, update_time: time === 'missing' ? undefined : time === 'invalid' ? 'bad' : String(first.at) }, false);
    } finally { read.finish(); }
  }
  function report(at: NonNullable<Scenario['amountReport']>['at']) {
    if (scenario.amountReport?.at !== at) return;
    const first = sent[0];
    const read = reads.begin()!;
    try {
      const { value, average, progress, lastOnly } = scenario.amountReport;
      const row = { user_id: uid, symbol: a, exchange_type: first.venue, text: first.text, order_id: first.id,
        side: first.side, state: progress ? 'PARTIALLY_FILLED' : first.status, executed_qty: progress ?? first.filled,
        executed_avg_price: average ?? first.average, executed_amount: value, update_time: String(first.at - (progress ? 1 : 0)) };
      read.watch.capture(row, false);
      if (lastOnly) read.watch.capture({ ...row, executed_qty: undefined, last_executed_qty: lastOnly,
        executed_avg_price: first.average, update_time: String(first.at) }, false);
    } finally { read.finish(); }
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
    if (sent.length === 1 && (scenario.late || scenario.lateProgress) && !delivered) {
      delivered = true;
      report('settled');
      scenario.lateProgress?.forEach(progress);
      if (scenario.late) observe(scenario.late, true);
      report('last');
    }
    return { gate: quote('BYBIT', a), short: quote('BINANCE', b) };
  };
  const runtime = (): Parameters<typeof executePairBatch>[0] => ({
    book, now, reads, market: { read, readPair: read }, stopping: () => false, pause: async ms => { clock += ms; },
    cancelMaker: async () => {}, checkL205BeforeOpen: () => () => {},
    client: guard => ({
      async account() {
        const second = sent.find(o => o.symbol === b && o.filled !== '0');
        const ids = sent.filter(o => o.filled !== '0').map((o): [string, [string, string]] =>
          [o.symbol!, [o.id, String(o === sent[0] && hasTrade ? firstFillAt(o) : o.at)]]).sort();
        const account = { uid, at: clock, equity: '5000', initialMargin: '100', available: '4000', leverage: flat(), positions: flat(),
          leverageBySymbol: { [a]: '10', [b]: '10' }, positionsBySymbol: { [a]: sent[0]?.filled ?? '0', [b]: second ? '-' + second.filled : '0' },
          positionVersion: ids.length ? digest(JSON.stringify(ids)) : undefined,
          assetPrices: { USDT: '1' }, openOrders: [], risks: {}, openBlocked: null };
        // 首建仓先核实原仓。重启后补差时才模拟只剩同一份版本摘要。
        return restarted && scenario.missingPosition ? account : withPositionEvidence(account, Object.fromEntries(ids));
      },
      async place(intent) {
        guard!();
        const id = String(71 + sent.length);
        const miss = scenario.legacy && scenario.legacy.stage !== 'dispatch' && sent.length === 1;
        const filled = miss ? '0' : sent.length ? intent.qty : scenario.filled ?? intent.qty;
        sent.push({ ...intent, id, at: ++clock, terminal: true, status: filled === intent.qty ? 'FILLED' : 'CANCELLED', filled,
          average: miss ? null : sent.length ? '0.5' : scenario.average, executedAmount: sent.length ? undefined : scenario.executedAmount });
        if (sent.length === 1) {
          observe(scenario.trades, mode === 'fok');
          scenario.progress?.forEach(progress);
          scenario.fullFrames?.forEach(fullFrame);
          if (scenario.legacyAverages && !scenario.lostLookup) {
            saveLegacyAverages();
            if (scenario.legacyAverages.echo) progress(scenario.legacyAverages.echo);
          }
          report('pending');
        }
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
  if (scenario.legacyAverages && scenario.lostLookup) saveLegacyAverages();
  if (scenario.oldTerminal) {
    assert.equal(book.evidence.pendingHedgeTerminal?.average, '0.5');
    book.update(s => {
      delete s.pendingAverageChecks;
      if (scenario.oldTerminal === 'only') delete s.pendingAverages;
      else s.pendingAverages = { 100: '0.499999995' };
    });
  }
  if (scenario.late || scenario.lateProgress || scenario.legacy?.stage === 'dispatch') assert.ok(delivered, book.state.job!.message);
  if (scenario.legacy && scenario.legacy.stage !== 'dispatch') {
    assert.deepEqual(sent.map(o => o.filled), ['100', '0'], book.state.job!.message);
    assert.equal(book.state.job!.genericRepair?.first?.text, sent[0].text);
    if (scenario.legacy.stage !== 'resume') loadOldTrades(scenario.legacy.price);
  }
  book.close();
  book = open();
  restarted = true;
  reads = privateReads(book, now);
  return { book, sent, now, progress, fullFrame, recheck: () => reconcileGenericPending(runtime()), history: (fills: Fill[]) => observe(fills, true),
    repair: () => repairGenericResidual(runtime(), () => {}, false, 3) };
}

const full: Fill = ['81', '100', '0.5'];
const history: Fill[] = [['81', '50', '0.5001'], ['82', '50', '0.5003']];

test('CX-AMOUNT-TERMINAL 普通 Maker 与 FOK 满成省略累计量仍按全部均价核单，两序及合法舍入对照', async t => {
  for (const mode of ['maker', 'fok'] as const) for (const reverse of [false, true]) {
    for (const average of ['0.4999999949', '0.4999999951']) await t.test([mode, reverse, average].join(' '), async t => {
      const frames: FullFrame[] = [{ average: '0.499999995', qty: '100' }, { average: '0.5' }];
      const { book, sent } = await replay(t, { mode, average, trades: [], fullFrames: reverse ? frames.reverse() : frames });
      const disputed = average === '0.4999999949';
      assert.deepEqual(sent.map(o => o.qty), disputed ? ['100'] : ['100', '99'], book.state.job!.message);
      assert.equal(ownedQtyFor(book.state, a), disputed ? '0' : '100');
      assert.equal(ownedQtyFor(book.state, b), disputed ? '0' : '-99');
      if (disputed) {
        assert.equal(book.state.job!.status, 'review');
        assert.equal(book.state.job!.pending?.text, sent[0].text);
        assert.deepEqual(book.currentExecutions(3), []);
      } else assert.equal(book.state.job!.status, 'completed');
    });
  }
});

test('CX-AMOUNT-TERMINAL 缺时标或只报末笔量的满成均价交接后仍约束迟到逐笔和补差', async t => {
  for (const frame of [
    { average: '0.5', time: 'missing' }, { average: '0.5', time: 'invalid', last: '4' },
    { average: '0.5', last: '4', amount: '49.9999995' },
  ] satisfies FullFrame[]) await t.test(JSON.stringify(frame), async t => {
    const f = await replay(t, { average: '0.499999995', markA: '0.499999995', trades: [], legacy: { stage: 'resume' },
      fullFrames: [{ average: '0.499999995', qty: '100' }, frame] });
    const first = f.sent[0];
    assert.equal(f.book.hedgeDisputed(first.text), false);
    f.history([['81', '100', '0.4999999949']]);
    assert.equal(f.book.hedgeDisputed(first.text), true);
    assert.equal(await f.repair(), undefined);
    assert.deepEqual(f.sent.map(o => o.filled), ['100', '0']);
    assert.equal(f.book.currentExecutions(3)[0].average, '0.499999995');
  });
});

test('CX-AMOUNT-TERMINAL 旧库单独或混合保存的满成均价重启后不能被补金额的回报覆盖', async t => {
  for (const oldTerminal of ['only', 'mixed'] as const) await t.test(oldTerminal, async t => {
    const f = await replay(t, { average: '0.4999999949', trades: [], mode: 'fok', lostLookup: true, oldTerminal,
      fullFrames: [{ average: '0.5', time: 'missing' }, { average: '0.499999995', qty: '100' }] });
    assert.equal(f.book.evidence.pendingConflict, false);
    assert.equal(f.book.evidence.pendingHedgeTerminal?.average, '0.5');
    assert.deepEqual(f.book.currentExecutions(3), []);
    f.fullFrame({ average: '0.499999995', qty: '100', amount: '49.99999949' });
    await assert.rejects(f.recheck(), /冲突|不符/);
    assert.equal(f.book.evidence.pendingConflict, true);
    assert.equal(f.book.state.job!.pending?.text, f.sent[0].text);
    assert.deepEqual(f.book.currentExecutions(3), []);
    assert.equal(f.sent.length, 1);
  });
});

test('CX-AMOUNT-LEGACY 旧库中间累计金额可证的改价在部分撤余前后都阻止对冲，同价及合法舍入仍入账一次', async t => {
  for (const late of [false, true]) for (const avg of ['0.49', '0.5', '0.499999999']) {
    await t.test((late ? '结清后' : '核单前') + avg, async t => {
      const echo: Progress = ['40', avg, -1];
      const { sent, book } = await replay(t, { average: '0.49', filled: '50', trades: [],
        progress: [['40', '0.5', -1], ['50', '0.49', 0]], legacyAverages: late ? {} : { echo },
        lateProgress: late ? [echo] : undefined });
      const disputed = avg === '0.49';
      assert.deepEqual(sent.map(o => o.qty), disputed ? ['100'] : ['100', '49'], book.state.job!.message);
      assert.equal(ownedQtyFor(book.state, a), disputed && !late ? '0' : '50');
      assert.equal(ownedQtyFor(book.state, b), disputed ? '0' : '-49');
      if (late) assert.equal(book.hedgeDisputed(sent[0].text), disputed);
      else if (disputed) {
        assert.equal(book.evidence.pendingConflict, true);
        assert.equal(book.state.job!.pending?.text, sent[0].text);
        assert.deepEqual(book.currentExecutions(3), []);
      }
    });
  }
});

test('CX-AMOUNT-LEGACY 旧库待核原号重启后仍能识别早前累计量改价，不入账或重发', async t => {
  const f = await replay(t, { average: '0.49', filled: '50', trades: [], lostLookup: true, legacyAverages: {},
    progress: [['40', '0.5', -1], ['50', '0.49', 0]] });
  assert.equal(f.book.evidence.pendingAverages, undefined);
  assert.equal(f.book.evidence.pendingOrderAvg, '0.49');
  assert.equal(f.book.evidence.pendingConflict, false);
  f.progress(['40', '0.49', -1]);
  assert.equal(f.book.evidence.pendingConflict, true);
  await assert.rejects(f.recheck(), /冲突|不符/);
  assert.deepEqual(f.book.currentExecutions(3), []);
  assert.equal(f.book.state.job?.pending?.text, f.sent[0].text);
  assert.equal(f.sent.length, 1);
});

test('CX-AMOUNT-ROUND-CHAIN 同量均价的相邻舍入不传递，乱序到达仍阻止按争议价对冲', async t => {
  const a = '0.5', b = '0.499999995', c = '0.4999999949';
  for (const [first, next] of [[a, b], [b, a], [a, c], [c, a], [b, c], [c, b]]) {
    await t.test(first + ' → ' + next, async t => {
      const last = [a, b, c].find(v => v !== first && v !== next)!;
      const { sent, book } = await replay(t, { average: last, filled: '50', trades: [['81', '50', c]],
        progress: [['50', first], ['50', next]] });
      assert.deepEqual(sent.map(o => o.qty), ['100'], book.state.job!.message);
      assert.equal(book.evidence.pendingConflict, true);
      assert.equal(book.state.job!.pending?.text, sent[0].text);
      assert.deepEqual(book.currentExecutions(3), []);
    });
  }
});

test('CX-AMOUNT-ROUND-CHAIN 已结清的同量低精度均价仍约束迟到逐笔，正常舍入按原号继续', async t => {
  for (const late of [false, true]) for (const price of ['0.4999999949', '0.4999999951']) {
    await t.test((late ? '结清后' : '核单前') + price, async t => {
      const echo: Progress = ['50', '0.5'];
      const { sent, book } = await replay(t, { average: '0.499999995', fineTrades: true, filled: '50', trades: [],
        ...(late ? { lateProgress: [echo] } : { progress: [echo] }), late: [['81', '50', price]] });
      const disputed = price === '0.4999999949';
      assert.equal(sent.length, disputed ? 1 : 2, book.state.job!.message);
      assert.equal(book.hedgeDisputed(sent[0].text), disputed);
      assert.equal(book.currentExecutions(3)[0].average, '0.499999995');
      assert.equal(ownedQtyFor(book.state, a), '50');
      assert.equal(ownedQtyFor(book.state, b), disputed ? '0' : '-' + sent[1].qty);
    });
  }
});

test('CX-AMOUNT-ROUND-CHAIN 结清后重启仍按旧库中间均价和本批结算量的各精度约束补差', async t => {
  for (const stage of ['progress', 'trade']) for (const price of ['0.4999999949', '0.4999999951']) {
    await t.test(stage + ' ' + price, async t => {
      // 100 乘首腿均价后不到 50，步长向下取 99。补差现场的双腿标记也须给出 99。
      const f = await replay(t, { average: '0.499999995', markA: '0.499999995', trades: [], legacy: { stage: 'resume' },
        fineTrades: true, ...(stage === 'progress'
          ? { legacyAverages: {}, progress: [['40', '0.5', -1], ['50', '0.49', 0]] }
          : { lateProgress: [['100', '0.5']] }) });
      const first = f.sent[0];
      if (stage === 'progress') {
        f.progress(['40', '0.499999995']);
        f.progress(['40', price]);
      } else f.history([['81', '100', price]]);
      const disputed = price === '0.4999999949';
      assert.equal(f.book.hedgeDisputed(first.text), disputed);
      assert.equal(await f.repair(), disputed ? undefined : 'hedged');
      assert.deepEqual(f.sent.map(o => o.qty), disputed ? ['100', '99'] : ['100', '99', '99'], f.book.state.job!.message);
      assert.equal(f.book.currentExecutions(3)[0].average, '0.499999995');
      assert.equal(ownedQtyFor(f.book.state, a), '100');
    });
  }
});

test('CX-AMOUNT-UNTIMED 普通部分撤余核对缺时标的累计均价，仍允许正常增量和舍入', async t => {
  for (const [qty, avg] of [['50', '0.5'], ['40', '0.5'], ['50', '0.490000001']]) {
    await t.test(qty + ' @ ' + avg, async t => {
      const { sent, book } = await replay(t, { average: '0.49', trades: [], filled: '50', progress: [[qty, avg]] });
      const disputed = qty === '50' && avg === '0.5';
      assert.deepEqual(sent.map(o => o.qty), disputed ? ['100'] : ['100', '49'], book.state.job!.message);
      assert.equal(book.evidence.pendingConflict, disputed);
      assert.equal(ownedQtyFor(book.state, a), disputed ? '0' : '50');
      assert.equal(ownedQtyFor(book.state, b), disputed ? '0' : '-49');
      if (disputed) assert.equal(book.state.job!.pending?.text, sent[0].text);
    });
  }
});

test('CX-AMOUNT-REORDER 普通挂单进度前进后旧累计量改价仍停发，重复回声不影响正常对冲', async t => {
  for (const late of [false, true]) for (const average of ['0.49', '0.5']) {
    await t.test((late ? '结清后' : '核单前') + average, async t => {
      const progress: Progress[] = [['40', '0.5', -1], ['50', '0.49', 0]];
      const echo: Progress = ['40', average, -1];
      const { sent, book } = await replay(t, { average: '0.49', filled: '50', trades: [],
        progress: late ? progress : [...progress, echo], lateProgress: late ? [echo] : undefined });
      const disputed = average === '0.49';
      assert.deepEqual(sent.map(o => o.qty), disputed ? ['100'] : ['100', '49'], book.state.job!.message);
      assert.equal(ownedQtyFor(book.state, a), disputed && !late ? '0' : '50');
      assert.equal(ownedQtyFor(book.state, b), disputed ? '0' : '-49');
      if (late) assert.equal(book.hedgeDisputed(sent[0].text), disputed);
      else if (disputed) {
        assert.equal(book.evidence.pendingConflict, true);
        assert.equal(book.state.job!.pending?.text, sent[0].text);
      }
    });
  }
});

test('CX-AMOUNT-REORDER 原号暂时查无时无时间均价不授予入账，重启仍能识别旧进度冲突', async t => {
  const f = await replay(t, { mode: 'fok', average: '0.49', trades: [], lostLookup: true,
    progress: [['40', '0.5'], ['80', '0.49']] });
  assert.equal(f.book.evidence.pendingUpdate, 0);
  assert.equal(f.book.evidence.pendingOrderUpdate, 0);
  assert.equal(f.book.evidence.pendingOrderAvg, null);
  assert.equal(f.book.evidence.pendingConflict, false);
  assert.deepEqual(f.book.currentExecutions(5), []);
  f.progress(['40', '0.49', -1]);
  assert.equal(f.book.evidence.pendingConflict, true);
  await assert.rejects(f.recheck(), /冲突|不符/);
  assert.equal(f.book.state.job!.pending?.text, f.sent[0].text);
  assert.deepEqual(f.book.currentExecutions(5), []);
  assert.equal(f.sent.length, 1);
});

test('CX-AMOUNT-REORDER 本批已结清的中间进度跨重启只否决改价，不把回声计作新成交', async t => {
  for (const late of [false, true]) for (const avg of ['0.48', '0.49']) {
    const original: Progress = ['40', '0.49', -1];
    const f = await replay(t, { average: '0.5', trades: [], legacy: { stage: 'resume' },
      ...(late ? { lateProgress: [original] } : { progress: [original] }) });
    const first = f.sent[0];
    assert.equal(f.book.evidence.pendingAverages, undefined);
    assert.equal(f.book.state.hedgeVeto?.progressAverages?.[first.text]?.['40'], '0.49');
    f.progress(['40', avg]);
    const disputed = avg === '0.48';
    assert.equal(f.book.hedgeDisputed(first.text), disputed);
    assert.equal(await f.repair(), disputed ? undefined : 'hedged');
    assert.deepEqual(f.sent.map(o => o.filled), disputed ? ['100', '0'] : ['100', '0', '100']);
    assert.equal(ownedQtyFor(f.book.state, a), '100');
    assert.equal(ownedQtyFor(f.book.state, b), disputed ? '0' : '-100');
  }
});

test('CX-AMOUNT-AVG 普通部分撤余同量均价冲突不对冲，正常增量和舍入仍按原号结清', async t => {
  for (const [progress, average, disputed] of [
    ['50', '0.5', true], ['40', '0.489', false], ['50', '0.490000001', false],
  ] as const) await t.test(progress + ' @ ' + average, async t => {
    const { book, sent } = await replay(t, { average: '0.49', filled: '50', trades: [],
      amountReport: { at: 'pending', progress, average } });
    assert.deepEqual(sent.map(o => o.qty), disputed ? ['100'] : ['100', '49'], book.state.job!.message);
    assert.equal(book.evidence.pendingConflict, disputed);
    assert.equal(ownedQtyFor(book.state, a), disputed ? '0' : '50');
    assert.equal(ownedQtyFor(book.state, b), disputed ? '0' : '-49');
    if (disputed) assert.equal(book.state.job!.pending?.text, sent[0].text);
  });
  // 40 @ 0.49 后再成交 40 @ 0.5，末笔量恰等于上次累计量，不能与新均价拼成旧进度。
  const { book, sent } = await replay(t, { average: '0.495', filled: '80', trades: [],
    amountReport: { at: 'pending', progress: '40', average: '0.49', lastOnly: '40' } });
  assert.deepEqual(sent.map(o => o.qty), ['100', '79'], book.state.job!.message);
  assert.equal(ownedQtyFor(book.state, a), '80');
});

test('CX-AMOUNT-AVG 同量均价可互相舍入时仍须按较高精度核对迟到逐笔', async t => {
  for (const at of ['pending', 'settled', 'last'] as const) await t.test(at, async t => {
    for (const price of ['0.49', '0.490000001']) {
      const { sent, book } = await replay(t, { average: '0.49', fineTrades: true, trades: [], late: [['81', '100', price]],
        amountReport: { at, average: '0.490000001' } });
      const disputed = price === '0.49';
      assert.deepEqual(sent.map(o => o.qty), disputed ? ['100'] : ['100', '98'], book.state.job!.message);
      assert.equal(book.hedgeDisputed(sent[0].text), disputed);
      assert.equal(book.currentExecutions(3)[0].average, '0.49');
    }
  });
});

test('CX-AMOUNT-AVG 高精度均价跨重启只否决矛盾逐笔，补差数量仍按原号结算价计算', async t => {
  for (const price of ['0.5', '0.499999999']) {
    const f = await replay(t, { average: '0.5', trades: [], late: [], legacy: { stage: 'resume' },
      fineTrades: true, amountReport: { at: 'settled', average: '0.499999999' } });
    const first = f.sent[0];
    assert.equal(f.book.state.hedgeVeto?.preciseAverages?.[first.text], '0.499999999');
    assert.equal(f.book.state.job!.genericRepair!.first!.average, '0.5');
    f.history([['81', '100', price]]);
    const disputed = price === '0.5';
    assert.equal(f.book.hedgeDisputed(first.text), disputed);
    assert.equal(await f.repair(), disputed ? undefined : 'hedged');
    assert.deepEqual(f.sent.map(o => o.filled), disputed ? ['100', '0'] : ['100', '0', '100']);
    assert.equal(f.book.currentExecutions(3)[0].average, '0.5');
  }
});

test('CX-FILL-EARLY 原始累计额与同一行的满成均价已经矛盾时，不等末笔也不入账，重启仍阻断', async t => {
  for (const trades of [[], [['81', '40', '0.5'] as Fill]]) {
    await pending(t, { average: '0.5', trades, amountReport: { at: 'pending', value: '49.99' } });
  }
  await pending(t, { average: '0.499999995', markA: '0.499999995', trades: [],
    fullFrames: [{ average: '0.499999995', qty: '100' }, { average: '0.5', last: '4', amount: '49.99999949' }] });
});

test('CX-AMOUNT-ORDER 核清前后先报的累计金额须与迟到末笔核对，真实冲突不得补发对冲', async t => {
  for (const at of ['pending', 'settled', 'last'] as const) await t.test(at, async t => {
    const first: Fill = ['81', '40', '0.5'], last: Fill = ['82', '60', '0.5'];
    // 两种金额都能给出 0.5 的常规回报，唯有完整逐笔能否决前者。
    for (const value of ['49.99999999', '50']) {
      const { book, sent } = await replay(t, { average: '0.5', trades: [first], late: [last, first, last],
        amountReport: { at, value } });
      const disputed = value !== '50';
      assert.deepEqual(sent.map(o => o.qty), disputed ? ['100'] : ['100', '100'], book.state.job!.message);
      assert.equal(book.state.job!.status, disputed ? 'review' : 'completed');
      assert.equal(book.hedgeDisputed(sent[0].text), disputed);
      assert.equal(ownedQtyFor(book.state, a), '100');
      assert.equal(ownedQtyFor(book.state, b), disputed ? '0' : '-100');
      assert.deepEqual(book.currentExecutions(5).map(o => o.text), sent.map(o => o.text));
    }
  });
});

test('CX-AMOUNT-FIXTURE 补差须核实真实持仓身份，仅有版本摘要不允许发单', async t => {
  for (const missingPosition of [true, false]) {
    const f = await replay(t, { average: '0.5', trades: [], legacy: { stage: 'repair', price: '0.5' }, missingPosition });
    if (missingPosition) await assert.rejects(f.repair(), /持仓身份/);
    else assert.equal(await f.repair(), 'hedged');
    assert.deepEqual(f.sent.map(o => o.filled), missingPosition ? ['100', '0'] : ['100', '0', '100']);
    assert.equal(ownedQtyFor(f.book.state, b), missingPosition ? '0' : '-100');
  }
});

test('CX-AMOUNT-ORDER 同一成交号数量和价格分开跨结清回报，补齐后才否决矛盾均价', async t => {
  const qty: Fill = ['81', '100', undefined], price: Fill = ['81', undefined, '0.5'];
  for (const [first, second] of [[qty, price], [price, qty]]) {
    for (const average of ['0.49', '0.5']) {
      const { sent, book } = await replay(t, { average, trades: [first], late: [second, second] });
      assert.deepEqual(sent.map(o => o.qty), average === '0.49' ? ['100'] : ['100', '100'], book.state.job!.message);
      assert.equal(book.hedgeDisputed(sent[0].text), average === '0.49');
      assert.equal(ownedQtyFor(book.state, a), '100');
    }
  }
  const { sent } = await replay(t, { average: '0.49', trades: [qty], late: [['82', undefined, '0.5']] });
  assert.deepEqual(sent.map(o => o.qty), ['100', '98']);
});

test('CX-AMOUNT-FLOOR 已见逐笔金额超出终态可解释上限，不得按偏低均价发出 98 份对冲', async t => {
  const trade: Fill = ['81', '99', '0.5'];
  for (const executedAmount of ['49', undefined]) {
    await pending(t, { average: '0.49', executedAmount, trades: [trade, trade] });
  }
  const partial: Fill = ['81', '50', '0.5'];
  const { sent, book } = await replay(t, { average: '0.49', executedAmount: '49', trades: [partial, partial] });
  assert.deepEqual(sent.map(o => o.qty), ['100', '98'], book.state.job!.message);
  assert.equal(ownedQtyFor(book.state, b), '-98');
});

test('CX-AMOUNT-ORDER 核清前后已报金额跨重启保留，末笔补齐后只允许无争议的补差', async t => {
  for (const at of ['pending', 'settled'] as const) for (const value of ['49.99999999', '50']) {
    const f = await replay(t, { average: '0.5', trades: [], late: [], legacy: { stage: 'resume' },
      amountReport: { at, value } });
    const first = f.sent[0];
    assert.equal(f.book.state.hedgeVeto?.amounts?.[first.text], value);
    assert.equal(f.book.state.job!.genericRepair!.first!.executedAmount, undefined);
    f.history([full, full]);
    const disputed = value !== '50';
    assert.equal(f.book.hedgeDisputed(first.text), disputed);
    if (disputed) assert.equal(f.book.state.job!.autoResume, undefined);
    assert.equal(await f.repair(), disputed ? undefined : 'hedged');
    assert.deepEqual(f.sent.map(o => o.filled), disputed ? ['100', '0'] : ['100', '0', '100']);
  }
});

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
