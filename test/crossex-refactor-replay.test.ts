import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { autoResumeAt, grantAutoResume, runAutoResume } from '../src/crossex/auto-resume.ts';
import { createClient, OrderRejected } from '../src/crossex/client.ts';
import { capturePush, checkLateRouterEvidence, privateReads } from '../src/crossex/evidence.ts';
import { markRestart, type Runtime } from '../src/crossex/execution.ts';
import { executeAcceptedGenericBalance, executePairBatch, reconcileGenericPending } from '../src/crossex/generic-exec.ts';
import { requirePairBalanceReady } from '../src/crossex/guards.ts';
import { emptyEvidence, flat, ledgerStore, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { ownedQtyFor, setOwnedSymbol } from '../src/crossex/pair.ts';
import { pricePairBalance } from '../src/crossex/pair-pricing.ts';
import { projectAccount } from '../src/crossex/portfolio-account.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';
import { portfolioRisk, positionEpoch, positionSeen, positionSegment, positionStateEpoch } from '../src/crossex/portfolio-risk.ts';
import { executionConfirmation } from '../src/crossex/service-command.ts';
import { prepareJobTransition } from '../src/crossex/service-control.ts';
import type { Account, Intent, LegSpec, Order, PairConfig } from '../src/crossex/types.ts';

const pair: PairConfig = {
  id: 'custom', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' },
};
const a = pair.legA.symbol, b = pair.legB.symbol;
const shared: PairConfig = { ...pair, legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'SHORT' } };
const uid = '1001';

function quote(leg: LegSpec, at: number): Quote {
  const bid = leg === pair.legA ? '100' : '101', ask = leg === pair.legA ? '100.01' : '101.01';
  return {
    symbol: leg.symbol, venue: leg.venue, quoteCoin: 'USDT', at, bid, ask, bids: [[bid, '100']], asks: [[ask, '100']],
    mark: bid, markAt: at, funding: '0', nextFunding: at + 3600_000, capacity: null, capacityAt: at,
    capacityError: null, error: null, ruleAt: at,
    rule: { step: '1', min: '1', tick: '0.01', minNotional: '5', maxLimit: '100', maxMarket: '100',
      supportRpi: true, supportCross: true, defaultLeverage: '5',
      tiers: [{ min: '0', max: '1000000', leverage: '20', maintenance: '0.01', deduction: '0' }] },
  };
}

// 交易所独立保存实仓和原单。重启仅重开本地账本，不重置交易所或重建任务进度。
function replay(t: TestContext, mode: 'maker' | 'rpi' = 'maker') {
  const dir = mkdtempSync(join(tmpdir(), 'cx-refactor-'));
  let at = 1_800_000_000_000;
  const now = () => at;
  let store = ledgerStore(), book = openLedger(dir, () => {}, undefined, now, undefined, store);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  book.update(s => {
    s.binding = { uid, fingerprint: 'fixture' };
    s.activePair = pair;
    s.job = {
      id: randomUUID(), status: 'running', message: '', done: '0', batches: 0, nextAt: at, createdAt: at,
      updatedAt: at, validUntil: at + 86_400_000, pending: null, lastOrders: [],
      plan: { pair, mode, action: 'open', short: 'BINANCE', qty: '12', slice: '6', intervalSec: 2,
        spreadBps: '0', slippageBps: '10', capital: '10000', gateLeverage: '5', shortLeverage: '5',
        feeBps: '5', dividend: '0' },
    };
    grantAutoResume(s.job);
  });
  const peer = structuredClone(book.state);
  peer.activePair = shared;
  peer.job!.id = randomUUID();
  peer.job!.plan.pair = shared;
  const positions: Record<string, string> = { [a]: '0', [b]: '0' };
  const identities: Record<string, [string, string]> = {};
  const orders = new Map<string, Order>();
  const sends: Intent[] = [], cancels: [string, string][] = [], queries: string[] = [];
  const atSend: { pending: Intent | null; done: string; settled: string[] }[] = [];
  const hedgeFills: string[] = [];
  const fault = { timeout: false, hideFirst: false, hideHedge: false, hideCancelled: false };
  let missingAfterCancel = false;
  const rawAccount = (): Account => ({
    uid, at, equity: '50000', initialMargin: '100', available: '40000', leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
    positions: flat(), positionsBySymbol: { ...positions }, leverageBySymbol: { [a]: '5', [b]: '5' },
    assetPrices: { USDT: '1' }, assetCoins: ['USDT'], openOrders: [], risks: {}, openBlocked: null, positionVersion: 'v1',
  });
  const scope = { self: () => book.state, peers: () => [peer], observe(_account: Account) {}, availableDebit: () => '0' };
  const account = () => projectAccount(rawAccount(), scope);
  const read = async () => ({ gate: quote(pair.legA, at), short: quote(pair.legB, at) });
  function report(i: Intent, id: string, filled: string, terminal: boolean) {
    const delta = Number(filled) - Number(orders.get(i.text)?.filled ?? 0);
    positions[i.symbol!] = String(Number(positions[i.symbol!]) + (i.side === 'BUY' ? delta : -delta));
    orders.set(i.text, { ...i, id, at, filled, average: filled === '0' ? null : i.price, terminal,
      status: !terminal ? 'OPEN' : filled === i.qty ? 'FILLED' : 'CANCELLED' });
  }
  const receivedVia: ('WS' | 'REST')[] = [];
  function receive(i: Intent) {
    sends.push(i);
    const job = book.state.job!;
    atSend.push({ pending: job.pending, done: job.done, settled: book.currentExecutions(10).map(o => o.text) });
    const id = String(100 + sends.length);
    if (i.tif === 'POC' || i.tif === 'RPI') report(i, id, '2', false);
    else {
      report(i, id, hedgeFills.shift() ?? i.qty, true);
      if (fault.timeout) throw new Error('成交后回执丢失');
    }
    return id;
  }
  const runtime = (transport?: 'WS' | 'REST'): Runtime => ({
    book, now, reads: privateReads(book, now), market: { read, readPair: read },
    link: {
      job: book.state.job!.id, binding: book.state.bindingVersion, version: 1, reconnects: 0, lastGroup: [], close() {},
      ws: { uid, alive: true, close() {}, request: () => undefined },
      prices: {
        read, latest: m => m, guard() {}, track() {}, close() {}, snapshot: () => undefined,
        onUpdate: () => () => {}, onTicker: () => () => {}, adverseAt: () => 0,
        needsProtection: () => false, refreshProtection: async () => false,
        hedge: () => undefined, reservation: () => undefined,
      },
    },
    pause: async ms => { at += ms; }, stopping: () => false, checkL205BeforeOpen: () => () => {},
    async cancelMaker(i, id) {
      cancels.push([i.text, id]);
      // 首次查到 2，撤单时再成 2，撤单确认后的首次查询暂时查无。
      report(i, id, '4', true);
      missingAfterCancel = true;
    },
    client: guard => ({
      async account() { return projectAccount(await withPositionEvidence(rawAccount(), identities), scope); },
      async place(i, watch, ws) {
        if (!transport) {
          // 自定义适配器未将守卫错误分类为明确未发，执行器须按结果未知处理。
          guard!();
          return receive(i);
        }
        // 复用生产客户端的拒绝分类，仅替换网络。WS 不可写时由客户端回退 REST。
        const ack = async (via: 'WS' | 'REST') => {
          receivedVia.push(via);
          const order_id = receive(i);
          if (fault.timeout) throw new Error('交易所收单后断线');
          return { text: i.text, order_id };
        };
        const api = createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json(await ack('REST')), guard, uid);
        return api.place(i, watch, ws && {
          ...ws,
          request(_channel, _payload, beforeSend) {
            if (transport === 'REST') return;
            beforeSend();
            return ack('WS').then(payload => ({ result: { code: '100000' }, payload }));
          },
        });
      },
      async lookup(i) {
        queries.push(i.text);
        if (missingAfterCancel) { missingAfterCancel = false; return null; }
        const order = orders.get(i.text);
        if (fault.hideFirst && i.tif === 'POC') return null;
        if (fault.hideHedge && i.tif === 'IOC') return null;
        if (fault.hideCancelled && order?.status === 'CANCELLED') return null;
        return order ?? null;
      },
      async history() { return { orders: [], trades: [] }; },
      async proveMissing() { assert.fail(); }, async setLeverage() { assert.fail(); },
    }),
  });
  function restart() {
    book.close();
    store = ledgerStore();
    book = openLedger(dir, () => {}, undefined, now, undefined, store);
    markRestart(book, at);
  }
  async function resume(observed?: Runtime) {
    const due = autoResumeAt(book.state);
    assert.ok(due, book.state.job!.message);
    at = Math.max(at, due);
    await runAutoResume({ runtime: observed ?? runtime(), lock: async () => {}, checkLock() {}, guardL205() {} });
  }
  function progress() {
    const job = book.state.job!;
    return [job.status, job.done, job.batches, ownedQtyFor(book.state, a), ownedQtyFor(book.state, b)];
  }
  return { get book() { return book; }, get job() { return book.state.job!; }, get store() { return store; },
    runtime, restart, resume, progress, now, account, rawAccount, scope, peer, positions, identities, orders, sends, receivedVia, atSend, cancels, queries, hedgeFills, fault };
}

function observedRuntime(r: ReturnType<typeof replay>, transport: 'WS' | 'REST') {
  const runtime = r.runtime(transport), risk = portfolioRisk(r.store, r.now);
  r.scope.observe = account => risk.observe('primary', account);
  runtime.positionEpoch = symbol => positionEpoch(r.store, symbol);
  runtime.positionSeen = symbol => positionSeen(r.store, symbol);
  runtime.positionStateEpoch = symbol => positionStateEpoch(r.store, symbol);
  runtime.positionSegment = symbol => positionSegment(r.store, symbol);
  runtime.latestAccount = risk.latest;
  return { runtime, risk };
}

async function afterFlat(t: TestContext, transport: 'WS' | 'REST') {
  const r = replay(t), { runtime, risk } = observedRuntime(r, transport);
  r.positions[a] = '4';
  r.identities[a] = ['701', '1700000000000'];
  await runtime.client().account();
  r.positions[a] = '0';
  await runtime.client().account();
  return { r, runtime, risk };
}

type SourcePosition = [string, string];
async function reopened(t: TestContext, transport: 'WS' | 'REST', first: SourcePosition, current: SourcePosition,
  intermediate?: SourcePosition | 'flat') {
  const { r, runtime, risk } = await afterFlat(t, transport);
  const client = runtime.client;
  let observed = false;
  runtime.client = guard => {
    const api = client(guard), read = api.account;
    api.account = async (...args) => {
      if (!observed && r.sends.length === 1) {
        observed = true;
        assert.equal(r.job.genericRepair?.first?.filled, '4');
        risk.observe('peer', await withPositionEvidence(r.rawAccount(), { [a]: first }));
        if (intermediate) {
          const raw = r.rawAccount();
          if (intermediate === 'flat') raw.positionsBySymbol![a] = '0';
          risk.observe('peer', await withPositionEvidence(raw, { [a]: intermediate === 'flat' ? first : intermediate }));
        }
        await runtime.pause(20);
        assert.ok(r.now() > risk.latest()!.at);
        assert.ok(Number(current[1]) <= r.job.genericRepair!.first!.at);
        r.identities[a] = current;
      }
      return read(...args);
    };
    return api;
  };
  await executePairBatch(runtime);
  assert.ok(observed);
  return r;
}

test('CX-POS-SEGMENT 全平后首个非空仍为旧仓号，后续换仓不得对冲或重启补单', async t => {
  for (const transport of ['WS', 'REST'] as const) await t.test(transport, async t => {
    const r = await reopened(t, transport, ['701', '1700000000000'], ['731', '1800000000000']);
    assert.deepEqual(r.sends.map(o => [o.side, o.qty]), [['BUY', '6']], r.job.message);
    assert.deepEqual(r.receivedVia, [transport]);
    assert.deepEqual(r.progress(), ['review', '4', 0, '4', '0']);
    assert.equal(r.job.autoResume, undefined);
    assert.equal(r.job.genericRepair?.positions?.a, null);
    assert.equal(r.job.pending, null);
    assert.match(r.job.message, /持仓身份/);
    r.restart();
    assert.equal(autoResumeAt(r.book.state), null);
    await reconcileGenericPending(r.runtime());
    assert.deepEqual(r.book.currentExecutions(10).map(o => [o.text, o.filled]), [[r.sends[0].text, '4']]);
    assert.equal(r.sends.length, 1);
  });
});

test('CX-POS-SEGMENT 直接新开或合法沿用旧号均可对冲，首报不全、换号、丢字段或再次过零则停发', async t => {
  const old: SourcePosition = ['701', '1700000000000'], next: SourcePosition = ['731', '1800000000000'];
  for (const identity of [old, next]) {
    const r = await reopened(t, 'WS', identity, identity);
    assert.deepEqual(r.sends.map(o => [o.side, o.qty]), [['BUY', '6'], ['SELL', '4']], r.job.message);
    assert.deepEqual(r.progress(), ['running', '4', 1, '4', '-4']);
    assert.ok(r.job.autoResume);
    assert.equal(r.job.pending, null);
  }
  const conflicts: [SourcePosition, (SourcePosition | 'flat')?][] = [
    [['733', next[1]]], [[next[0], old[1]]], [[next[0], '']], [['', next[1]]], [['', '']],
    [next, [next[0], '']], [next, ['', next[1]]], [next, 'flat'],
  ];
  for (const [first, intermediate] of conflicts) {
    const r = await reopened(t, 'REST', first, next, intermediate);
    assert.equal(r.sends.length, 1, JSON.stringify({ first, intermediate }));
    assert.equal(r.job.autoResume, undefined);
    assert.equal(r.job.genericRepair?.positions?.a, null);
    assert.match(r.job.message, /持仓身份/);
  }
});

test('CX-POS-SEGMENT 全平后开仓撤余未决，重启按原号记账且不凭当前仓号补单', async t => {
  const { r, runtime, risk } = await afterFlat(t, 'WS');
  r.fault.hideCancelled = true;
  await executePairBatch(runtime);
  const [first] = r.sends;
  assert.equal(r.job.pending?.text, first.text);
  assert.deepEqual(r.progress(), ['review', '0', 0, '0', '0']);
  assert.equal(r.positions[a], '4');
  risk.observe('peer', await withPositionEvidence(r.rawAccount(), r.identities));
  r.identities[a] = ['731', '1800000000000'];
  await runtime.client().account();
  assert.notEqual(positionSegment(r.store, a)?.epoch, positionEpoch(r.store, a));
  const queries = r.queries.length;
  r.restart();
  assert.equal(positionSegment(r.store, a), undefined);
  r.fault.hideCancelled = false;
  await r.resume(observedRuntime(r, 'WS').runtime);
  // 最后一次撤单后首先查无，再按同一原号核清终态。
  assert.deepEqual(r.queries.slice(queries), [first.text, first.text]);
  assert.deepEqual(r.book.currentExecutions(10).map(o => [o.text, o.filled]), [[first.text, '4']]);
  assert.deepEqual(r.progress(), ['review', '4', 0, '4', '0']);
  assert.equal(r.job.genericRepair?.positions?.a, null);
  assert.equal(r.job.pending, null);
  assert.equal(r.job.autoResume, undefined);
  assert.deepEqual(r.receivedVia, ['WS']);
});

// 由真实查单解析器核实撤余原号及逐笔，区分成交、建仓与撤余终态的时刻。
async function timedOpening(t: TestContext, created: number, times: number[], mode: 'normal' | 'late' | 'missing-id' = 'normal') {
  const r = replay(t), runtime = r.runtime(), client = runtime.client, start = r.now();
  r.identities[a] = [mode === 'missing-id' ? '' : '71', String(start + created)];
  r.hedgeFills.push('0');
  runtime.client = guard => {
    const api = client(guard), lookup = api.lookup;
    api.lookup = async (i, id, watch) => {
      if (i.symbol !== a) return lookup(i, id, watch);
      const o = r.orders.get(i.text)!;
      const base = { user_id: uid, symbol: a, text: i.text, order_id: o.id, side: i.side, exchange_type: i.venue };
      if (!o.terminal) {
        await runtime.pause(500);
        r.positions[a] = '4';
        Object.assign(o, { terminal: true, status: 'CANCELLED', filled: '4', at: start + 400 });
        if (mode !== 'late') capturePush(r.book, times.map((at, n) => ({ ...base, transaction_id: String(81 + n),
          create_time: String(start + at), qty: String(4 / times.length), price: i.price })), true);
      }
      const detail = { ...base, type: 'LIMIT', time_in_force: i.tif, reduce_only: 'false', position_side: 'NONE',
        position_mode: 'SINGLE', attribute: 'COMMON', business_type: 'FUTURE', qty: i.qty, price: i.price,
        executed_qty: o.filled, executed_avg_price: o.average, executed_amount: String(4 * Number(o.average)),
        state: o.status, update_time: String(o.at) };
      return createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json(detail), undefined, uid)
        .lookup(i, id, watch);
    };
    return api;
  };
  await executePairBatch(runtime);
  assert.equal(r.job.genericRepair?.first?.at, start + 400, r.job.message);
  if (mode === 'late') {
    assert.equal(r.sends.length, 2);
    const first = r.job.genericRepair!.first!;
    checkLateRouterEvidence(r.book, { user_id: uid, symbol: a, text: first.text, order_id: first.id, side: first.side,
      exchange_type: first.venue, transaction_id: '81', create_time: String(start + times[0]), qty: '4',
      price: first.price }, true, r.now());
    assert.ok(r.job.autoResume);
  }
  assert.equal(r.book.state.hedgeVeto?.trades?.[r.sends[0].text]['trade-81'].at, start + times[0]);
  assert.equal(r.job.done, '4');
  assert.equal(r.job.pending, null);
  r.restart();
  if (autoResumeAt(r.book.state) !== null) await r.resume();
  return r;
}

test('CX-POS-FILL-TIME 完整逐笔早于新仓即拒绝首轮及重启后补单，不能以撤余时间追认', async t => {
  for (const times of [[200], [350, 200]]) {
    const original = await timedOpening(t, 200, times);
    assert.deepEqual(original.sends.map(o => o.qty), ['6', '4', '4'], original.job.message);
    assert.equal(original.positions[b], '-4');
    const replaced = await timedOpening(t, 300, times);
    assert.deepEqual(replaced.sends.map(o => o.qty), ['6'], replaced.job.message);
    assert.equal(replaced.job.autoResume, undefined);
    assert.equal(replaced.job.genericRepair?.hedged, '0');
    assert.equal(replaced.positions[b], '0');
  }
  const missing = await timedOpening(t, 300, [200], 'missing-id');
  assert.deepEqual(missing.sends.map(o => o.qty), ['6']);
  assert.equal(missing.job.autoResume, undefined);
  const late = await timedOpening(t, 300, [200], 'late');
  assert.deepEqual(late.sends.map(o => o.qty), ['6', '4']);
  assert.equal(late.job.autoResume, undefined);
  assert.equal(late.job.genericRepair?.hedged, '0');
});

test('CX-POS-SKEW 可信撤余查单早逐笔一毫秒仍可核实新仓，超过逐笔则拒绝', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_500 });
  for (const created of [401, 402]) {
    const r = await timedOpening(t, created, [401]);
    assert.deepEqual(r.sends.map(o => o.qty), created === 401 ? ['6', '4', '4'] : ['6'], r.job.message);
    assert.equal(r.positions[b], created === 401 ? '-4' : '0');
    if (created === 402) assert.equal(r.job.autoResume, undefined);
  }
});

test('CX-POS-REVOKE 暂停或停止后只对原持仓及时减险，同量换号不得发送首轮只减单', async t => {
  for (const action of ['pause', 'stop'] as const) for (const replace of [false, true]) {
    const r = replay(t), runtime = r.runtime(), client = runtime.client;
    Object.assign(r.positions, { [a]: '12', [b]: '-12' });
    r.book.update(s => {
      setOwnedSymbol(s, a, '12');
      setOwnedSymbol(s, b, '-12');
      Object.assign(s.job!.plan, { action: 'close', spreadBps: '-300' });
    });
    runtime.client = guard => {
      const api = client(guard), read = api.account;
      api.account = async (...args) => {
        if (r.sends.length === 1 && r.job.autoResume) {
          prepareJobTransition({ book: r.book, now: r.now, body: {}, s: r.book.state, job: r.job,
            working: true, confirmation: executionConfirmation({}), assertNotPreempted() {}, guardL205Open() {},
            accept(receipt, change) { r.book.update(s => change(s, r.now())); return receipt; },
          }, action, assert.fail, assert.fail).apply();
          runtime.stopMaker!();
          if (replace) r.identities[b] = ['799', String(r.now())];
        }
        return read(...args);
      };
      return api;
    };
    await executePairBatch(runtime);
    assert.equal(r.job.autoResume, undefined, r.job.message);
    assert.equal(r.cancels.length, 1);
    assert.equal(r.job.done, '4');
    assert.equal(r.job.pending, null);
    assert.deepEqual(r.sends.map(o => [o.side, o.qty, o.reduceOnly]),
      replace ? [['SELL', '6', true]] : [['SELL', '6', true], ['BUY', '4', true]], r.job.message);
    if (replace) assert.match(r.job.message, /持仓身份/);
    r.restart();
    assert.equal(autoResumeAt(r.book.state), null);
    assert.equal(ownedQtyFor(r.book.state, b), replace ? '-12' : '-8');
  }
});

function firstGuard(t: TestContext, transport?: 'WS' | 'REST', current = false) {
  const r = replay(t), runtime = r.runtime(transport);
  // 同标的的 6 份 ETH 按两腿较高的标记价 101 预留 606 美元。
  const quota: (number | null | 'released')[] = [], checks: (string | null)[] = [];
  runtime.checkL205BeforeOpen = (_plan, usd, reserve) => {
    if (!reserve) return;
    quota.push(usd);
    return () => { quota.push('released'); };
  };
  // 只让首腿 A 的盘口在落盘后失效，记录预检、临发检查与模拟交易所收单的顺序。
  runtime.market.isBookCurrent = q => {
    if (q.symbol !== a || r.sends.length) return true;
    checks.push(r.job.pending?.text ?? null);
    return current || !r.job.pending;
  };
  return { r, runtime, quota, checks };
}

test('CX-POS-INITIAL 首腿意图落盘后空腿曾出现持仓，WS 和 REST 临发都撤权并释放预扣', async t => {
  for (const transport of ['WS', 'REST'] as const) {
    const { r, runtime, quota } = firstGuard(t, transport, true);
    const client = runtime.client;
    let pending = '';
    runtime.positionEpoch = () => 0;
    runtime.positionSeen = () => true; // 上一计划已平，新旧仓号相同
    runtime.positionStateEpoch = symbol => symbol === b && pending ? 4 : 2;
    runtime.client = guard => {
      const api = client(guard), place = api.place;
      api.place = (...args) => {
        pending ||= r.job.pending!.text;
        return place(...args);
      };
      return api;
    };
    await executePairBatch(runtime);
    assert.match(pending, /^cx-m-/);
    assert.deepEqual(r.receivedVia, []);
    assert.deepEqual(r.sends, []);
    assert.deepEqual(r.progress(), ['paused', '0', 0, '0', '0'], r.job.message);
    assert.match(r.job.message, /持仓身份/);
    assert.equal(r.job.autoResume, undefined);
    assert.equal(r.job.pending, null);
    assert.equal(r.job.genericRepair, undefined);
    assert.equal(r.book.state.inBatch, false);
    assert.deepEqual(quota, [606, 'released']);
    r.restart();
    assert.equal(autoResumeAt(r.book.state), null);
  }
});

test('首腿意图落盘后临发盘口失效，WS 和 REST 明确未发时暂停并释放本批预扣', async t => {
  for (const transport of ['WS', 'REST'] as const) {
    const { r, runtime, quota, checks } = firstGuard(t, transport);
    await executePairBatch(runtime);
    assert.deepEqual(r.progress(), ['paused', '0', 0, '0', '0'], r.job.message);
    assert.match(r.job.message, transport === 'WS' ? /临发校验失效，委托未发送/ : /发送前检查未通过，请求未发出/);
    assert.equal(checks.length, 2);
    assert.equal(checks[0], null);
    assert.match(checks[1] ?? '', /^cx-m-/);
    assert.deepEqual(quota, [606, 'released']);
    assert.equal(r.job.pending, null);
    assert.equal(r.job.genericRepair, undefined);
    assert.equal(r.book.state.pendingAt, null);
    assert.equal(r.book.state.inBatch, false);
    r.restart();
    assert.equal(r.job.pending, null);
    assert.equal(r.job.status, 'paused');
    assert.deepEqual(r.receivedVia, []);
    assert.deepEqual(r.sends, []);
    assert.deepEqual(r.atSend, []);
    assert.equal(r.orders.size, 0);
    assert.deepEqual(r.queries, []);
    assert.deepEqual(r.book.currentExecutions(10), []);
  }
});

test('首腿临发盘口仍有效，WS 和 REST 均在意图落盘后收单并只对冲实际成交量', async t => {
  for (const transport of ['WS', 'REST'] as const) {
    const { r, runtime, quota, checks } = firstGuard(t, transport, true);
    await executePairBatch(runtime);
    assert.deepEqual(r.progress(), ['running', '4', 1, '4', '-4'], r.job.message);
    assert.deepEqual(r.sends.map(i => [i.symbol, i.qty]), [[a, '6'], [b, '4']]);
    assert.deepEqual(r.receivedVia, [transport, transport]);
    assert.deepEqual(checks, [null, r.sends[0].text]);
    assert.deepEqual(r.atSend.map(s => s.pending), r.sends);
    assert.deepEqual(quota, [606, 'released']);
  }
});

test('WS 和 REST 首腿收单后断线且持续查无，保留 606 美元预扣，重启只查原号不重发', async t => {
  for (const transport of ['WS', 'REST'] as const) {
    const { r, runtime, quota, checks } = firstGuard(t, transport, true);
    r.fault.timeout = r.fault.hideFirst = true;
    await executePairBatch(runtime);
    const [first] = r.sends;
    assert.ok(first);
    assert.match(first.text, /^cx-m-/);
    assert.deepEqual(checks, [null, first.text]);
    assert.deepEqual(r.atSend, [{ pending: first, done: '0', settled: [] }]);
    assert.equal(r.orders.get(first.text)?.filled, '2');
    assert.equal(r.positions[a], '2');
    function assertUnresolved() {
      assert.deepEqual(r.receivedVia, [transport]);
      assert.deepEqual(r.sends, [first]);
      assert.deepEqual(r.cancels, []);
      assert.deepEqual(quota, [606]);
      assert.deepEqual(r.job.pending, first);
      assert.equal(r.book.state.pendingId, null);
      assert.equal(r.job.genericRepair?.batch, first.text.slice(5));
      assert.deepEqual(r.progress(), ['review', '0', 0, '0', '0'], r.job.message);
      assert.deepEqual(r.book.currentExecutions(10), []);
      assert.ok(r.queries.length && r.queries.every(text => text === first.text));
    }
    assertUnresolved();
    const previous = r.queries.length;
    r.restart();
    assertUnresolved();
    // 连接已恢复，交易所仍未返回原号。后续若误发，替身会正常收单。
    r.fault.timeout = false;
    const restored = r.runtime(transport);
    restored.checkL205BeforeOpen = runtime.checkL205BeforeOpen;
    assert.equal(autoResumeAt(r.book.state), r.now());
    await runAutoResume({
      runtime: restored, lock: async () => {}, checkLock() {},
      guardL205: (_short, usd, reserve) => restored.checkL205BeforeOpen!(r.job.plan, usd, reserve),
    });
    assert.ok(r.queries.length > previous);
    assertUnresolved();
  }
});

// 仅覆盖自定义适配器直接抛出未分类异常的保守处理。生产客户端的明确未发另测。
test('首腿意图落盘后临发盘口失效，模拟交易所收单为零，重启仍能核对原号', async t => {
  const { r, runtime, quota, checks } = firstGuard(t);
  await executePairBatch(runtime);
  assert.equal(r.sends.length, 0);
  assert.equal(r.orders.size, 0);
  assert.deepEqual(r.atSend, []);
  const pending = r.job.pending;
  assert.ok(pending);
  assert.match(pending.text, /^cx-m-/);
  assert.deepEqual(checks, [null, pending.text]);
  assert.deepEqual(r.progress(), ['review', '0', 0, '0', '0']);
  assert.deepEqual(quota, [606]);
  const batch = pending.text.slice(5);
  assert.equal(r.job.genericRepair?.batch, batch);
  assert.ok(r.queries.length && r.queries.every(text => text === pending.text));
  r.restart();
  assert.deepEqual(r.job.pending, pending);
  assert.deepEqual(r.book.currentExecutions(10), []);
  const previous = r.queries.length;
  await r.resume();
  assert.ok(r.queries.length > previous && r.queries.slice(previous).every(text => text === pending.text));
  assert.deepEqual(r.job.pending, pending);
  assert.equal(r.job.genericRepair?.batch, batch);
  assert.deepEqual(r.progress(), ['review', '0', 0, '0', '0']);
  assert.equal(r.sends.length, 0);
  assert.deepEqual(r.cancels, []);
  assert.deepEqual(r.book.currentExecutions(10), []);
});

for (const mode of ['maker', 'rpi'] as const) {
  test(`通用 ${mode === 'maker' ? 'Maker' : 'RPI'} 撤余时又成交 2，查无后只按原号累计量对冲，重启不重复记账`, async t => {
    const r = replay(t, mode);
    await executePairBatch(r.runtime());
    assert.deepEqual(r.progress(), ['running', '4', 1, '4', '-4'], r.job.message);
    const [first, hedge] = r.sends;
    assert.deepEqual(r.sends.map(i => [i.symbol, i.side, i.tif, i.qty, i.reduceOnly]), [
      [a, 'BUY', mode === 'maker' ? 'POC' : 'RPI', '6', false], [b, 'SELL', 'IOC', '4', false],
    ]);
    assert.deepEqual(r.cancels, [[first.text, '101']]);
    assert.deepEqual(r.queries, [first.text, first.text, first.text, hedge.text]);
    assert.deepEqual(r.atSend, [
      { pending: first, done: '0', settled: [] },
      { pending: hedge, done: '4', settled: [first.text] },
    ]);
    assert.ok(first.text.startsWith(mode === 'maker' ? 'cx-m-' : 'cx-r-'));
    assert.ok(hedge.text.startsWith('cx-i-' + first.text.slice(5) + '-'));
    r.restart();
    await reconcileGenericPending(r.runtime());
    assert.deepEqual(r.progress(), ['paused', '4', 1, '4', '-4']);
    assert.deepEqual(r.book.currentExecutions(10).map(o => [o.text, o.filled]), [[first.text, '4'], [hedge.text, '4']]);
    assert.equal(r.sends.length, 2);
  });
}

async function recoverCancelled(t: TestContext, withPeer: boolean) {
  const r = replay(t);
  if (withPeer) {
    r.peer.ownedBySymbol = { [a]: '9', [shared.legB.symbol]: '-9' };
    Object.assign(r.positions, r.peer.ownedBySymbol);
  }
  r.fault.hideCancelled = true;
  await executePairBatch(r.runtime());
  assert.deepEqual(r.progress(), ['review', '0', 0, '0', '0'], r.job.message);
  const [first] = r.sends;
  assert.equal(r.sends.length, 1);
  assert.equal(r.positions[a], withPeer ? '13' : '4');
  assert.equal(r.job.pending?.text, first.text);
  assert.deepEqual(r.book.currentExecutions(10), []);
  assert.deepEqual(r.cancels, Array(3).fill([first.text, '101']));
  r.restart();
  r.fault.hideCancelled = false;
  await r.resume();
  return { r, first };
}

test('撤余后持续查无，实仓已增加也不发对冲，重启核清迟到终态才补齐一次', async t => {
  const { r, first } = await recoverCancelled(t, true);
  assert.deepEqual(r.sends.map(i => [i.tif, i.qty]), [['POC', '6'], ['IOC', '4']], r.job.message);
  assert.deepEqual(r.progress(), ['review', '4', 1, '4', '-4']);
  assert.equal(r.job.pending, null);
  await r.resume();
  assert.deepEqual(r.progress(), ['running', '4', 1, '4', '-4']);
  assert.deepEqual(r.book.currentExecutions(10).map(o => o.text), [first.text, r.sends[1].text]);
  assert.equal(r.sends.length, 2);
  assert.equal(r.positions[a], '13');
});

test('CX-POS-REPAIR 空仓首腿重启才核清原号时仅记成交，交接后可手动只减', async t => {
  const { r, first } = await recoverCancelled(t, false);
  assert.deepEqual(r.progress(), ['review', '4', 0, '4', '0']);
  assert.equal(r.job.pending, null);
  assert.match(r.job.message, /持仓身份/);
  assert.equal(r.job.genericRepair?.first?.text, first.text);
  assert.equal(r.job.genericRepair?.positions?.a, null);
  assert.equal(r.job.autoResume, undefined);
  r.restart();
  assert.equal(autoResumeAt(r.book.state), null);
  await reconcileGenericPending(r.runtime());
  assert.deepEqual(r.book.currentExecutions(10).map(o => [o.text, o.filled]), [[first.text, '4']]);
  assert.equal(r.sends.length, 1);
  const { view, intent, before } = confirmManualReduce(r, '4');
  const outcome = await executeAcceptedGenericBalance(r.runtime(), view, intent, before, () => {});
  assert.equal(outcome.status, 'done', outcome.message);
  assert.deepEqual(r.sends, [first, intent]);
  assert.deepEqual(r.progress(), ['paused', '0', 0, '0', '0']);
  assert.equal(r.job.autoResume, undefined);
});

test('两批同量同价，第二批对冲已成但回执丢失，跨重启只查该批原号并仅推进一次', async t => {
  const r = replay(t);
  await executePairBatch(r.runtime());
  assert.deepEqual(r.progress(), ['running', '4', 1, '4', '-4'], r.job.message);
  await r.runtime().pause(r.job.nextAt! - r.now());
  r.fault.timeout = r.fault.hideHedge = true;
  await executePairBatch(r.runtime());
  assert.deepEqual(r.progress(), ['review', '8', 1, '8', '-4'], r.job.message);
  const [first, hedge, next, pending] = r.sends;
  assert.notEqual(first.text, next.text);
  assert.notEqual(hedge.text, pending.text);
  assert.deepEqual([next.qty, next.price, pending.qty, pending.price], [first.qty, first.price, hedge.qty, hedge.price]);
  assert.ok(pending.text.startsWith('cx-i-' + next.text.slice(5) + '-'));
  assert.equal(r.job.pending?.text, pending.text);
  assert.equal(r.positions[b], '-8');
  r.restart();
  const queries = r.queries.length;
  await r.resume();
  assert.equal(r.job.pending?.text, pending.text);
  assert.deepEqual(r.progress(), ['review', '8', 1, '8', '-4']);
  assert.deepEqual(r.queries.slice(queries), [pending.text, pending.text, pending.text]);
  assert.deepEqual(r.book.currentExecutions(10).map(o => o.text), [first.text, hedge.text, next.text]);
  r.fault.hideHedge = false;
  await r.resume();
  assert.deepEqual(r.progress(), ['running', '8', 2, '8', '-8'], r.job.message);
  r.restart();
  await reconcileGenericPending(r.runtime());
  assert.equal(r.job.pending, null);
  assert.deepEqual(r.progress(), ['paused', '8', 2, '8', '-8']);
  assert.deepEqual(r.book.currentExecutions(10).map(o => o.text), [first.text, hedge.text, next.text, pending.text]);
  assert.equal(r.sends.length, 4);
});

test('同 UID 共享腿在补差退避及重启时让行，分片只补净缺口，配平才释放', async t => {
  const r = replay(t);
  r.hedgeFills.push('2', '1');
  await executePairBatch(r.runtime());
  assert.deepEqual(r.progress(), ['review', '4', 1, '4', '-2'], r.job.message);
  await r.resume();
  assert.deepEqual(r.progress(), ['review', '4', 1, '4', '-3'], r.job.message);
  assert.equal(autoResumeAt(r.book.state), r.now() + 250);
  assert.equal(r.job.genericRepair?.slices, 2);
  r.restart();
  assert.equal(r.job.genericRepair?.slices, 2);
  assert.equal(autoResumeAt(r.book.state), r.now() + 250);
  const risk = portfolioRisk(r.store, r.now);
  assert.equal(risk.enter('peer', r.peer), false);
  assert.equal(risk.enter('primary', r.book.state), true);
  try { await r.resume(); } finally { risk.leave('primary'); }
  assert.deepEqual(r.sends.map(i => [i.symbol, i.qty, i.tif, i.reduceOnly]), [
    [a, '6', 'POC', false], [b, '4', 'IOC', false], [b, '2', 'IOC', false], [b, '1', 'IOC', false],
  ], r.job.message);
  assert.deepEqual(r.book.currentExecutions(10).map(o => o.filled), ['4', '2', '1', '1']);
  assert.deepEqual(r.progress(), ['review', '4', 1, '4', '-4']);
  assert.equal(risk.enter('peer', r.peer), true);
});

test('上批首腿迟到回报不串入本批，本批反证撤权，核清在途二腿也不能自动续跑', async t => {
  const r = replay(t);
  await executePairBatch(r.runtime());
  assert.deepEqual(r.progress(), ['running', '4', 1, '4', '-4'], r.job.message);
  await r.runtime().pause(r.job.nextAt! - r.now());
  r.fault.hideHedge = true;
  await executePairBatch(r.runtime());
  assert.deepEqual(r.progress(), ['review', '8', 1, '8', '-4'], r.job.message);
  const [prior, , current, pending] = r.sends;
  function late(i: Intent) {
    const o = r.orders.get(i.text)!;
    checkLateRouterEvidence(r.book, {
      user_id: uid, symbol: o.symbol, exchange_type: o.venue, order_id: o.id, text: o.text,
      business_type: 'FUTURE', attribute: 'COMMON', position_side: 'NONE', side: o.side, type: 'LIMIT',
      time_in_force: o.tif, reduce_only: 'false', state: 'FILLED', price: o.price, qty: o.qty,
      executed_qty: o.qty, executed_avg_price: o.price, update_time: String(r.now()),
    }, false, r.now());
  }
  late(prior);
  assert.ok(r.job.autoResume?.generic);
  assert.equal(r.book.hedgeDisputed(prior.text), false);
  late(current);
  assert.equal(r.book.hedgeDisputed(current.text), true);
  assert.equal(r.job.autoResume, undefined);
  assert.equal(r.job.pending?.text, pending.text);
  r.restart();
  assert.equal(r.book.state.pendingId, r.orders.get(pending.text)?.id);
  assert.equal(autoResumeAt(r.book.state), null);
  r.fault.hideHedge = false;
  await assert.rejects(reconcileGenericPending(r.runtime()), /首腿原号/);
  assert.deepEqual(r.progress(), ['review', '8', 2, '8', '-8']);
  assert.equal(r.job.pending, null);
  assert.equal(autoResumeAt(r.book.state), null);
  assert.deepEqual(r.book.currentExecutions(10).map(o => o.filled), ['4', '4', '4', '4']);
  assert.equal(r.sends.length, 4);
});

async function prepareManualReduce(t: TestContext) {
  const r = replay(t);
  const c = shared.legB.symbol;
  r.peer.ownedBySymbol = { [a]: '9', [c]: '-9' };
  Object.assign(r.positions, r.peer.ownedBySymbol);
  r.hedgeFills.push('2');
  await executePairBatch(r.runtime());
  assert.deepEqual(r.progress(), ['review', '4', 1, '4', '-2'], r.job.message);
  assert.equal(r.positions[a], '13');
  const risk = portfolioRisk(r.store, r.now);
  assert.equal(risk.enter('peer', r.peer), false);
  r.book.update(s => grantAutoResume(s.job!, false));
  assert.equal(risk.enter('peer', r.peer), true);
  risk.leave('peer');
  r.restart();
  assert.equal(autoResumeAt(r.book.state), null);
  return { r, c, ...confirmManualReduce(r, '2') };
}

function confirmManualReduce(r: ReturnType<typeof replay>, qty: string) {
  const account = r.account();
  const info = requirePairBalanceReady(r.book.state, account, r.now(), 'reduce', pair);
  const spec = info.reduceOrder;
  assert.deepEqual([spec.symbol, spec.side, spec.qty, spec.reduceOnly], [a, 'SELL', qty, true]);
  const bp = pricePairBalance(quote(pair.legA, r.now()), {
    ...spec, leg: info.excessLeg, strategy: 'reduce', slippageBps: '10', feeBps: '5',
  }, r.now(), account);
  assert.deepEqual(bp.errors, []);
  assert.equal(bp.qty, qty);
  const view = {
    ...spec, strategy: 'reduce', pair, previewId: randomUUID(), expiresAt: r.now() + 30_000, revision: r.book.revision,
    qty: bp.qty, tif: 'FOK', limitPrice: bp.limitPrice!, worstPrice: bp.worstPrice!, slippageBps: '10',
    estimatedNotional: bp.estimatedNotional!, requiredMargin: bp.requiredMargin, shortVenue: 'BINANCE',
    residualSide: info.residualSide, residualVenue: info.excessLeg.venue, residualQty: info.residualQty, account,
  } as const;
  const intent: Intent = { ...spec, qty: bp.qty, price: view.limitPrice, tif: 'FOK', orderType: 'LIMIT', text: 'cx-br-' + randomUUID() };
  const before = r.book.state.ownedBySymbol!;
  r.book.update(s => {
    Object.assign(s, emptyEvidence());
    s.job!.pending = intent;
    s.pendingAt = r.now();
    s.inBatch = true;
  });
  return { view, intent, before };
}

test('撤销自动修复后手动只减本组多出的 2，保留共享多腿的另组 9，不复用自动补差授权', async t => {
  const { r, c, view, intent, before } = await prepareManualReduce(t);
  const outcome = await executeAcceptedGenericBalance(r.runtime(), view, intent, before, () => {});
  assert.equal(outcome.status, 'done', outcome.message);
  assert.deepEqual(r.progress(), ['paused', '2', 1, '2', '-2'], r.job.message);
  assert.deepEqual(r.positions, { [a]: '11', [b]: '-2', [c]: '-9' });
  assert.deepEqual(r.sends.slice(2), [intent]);
  assert.equal(r.job.genericRepair, undefined);
  assert.equal(autoResumeAt(r.book.state), null);
  assert.throws(() => requirePairBalanceReady(r.book.state, r.account(), r.now(), 'reduce', pair), /已平衡/);
});

test('手动只减同步拒绝时，已绑定受理号或窗口内无号候选保留原号，仅过期候选允许按拒绝处理', async t => {
  for (const source of ['bound', 'candidate', 'old']) {
    const { r, view, intent, before } = await prepareManualReduce(t);
    const runtime = r.runtime(), client = runtime.client();
    let rejected = 0;
    runtime.client = () => ({
      ...client,
      async place(_intent, watch) {
        const fact = { orderId: '81', at: r.now() - (source === 'old' ? 120_001 : 0) };
        if (source === 'bound') watch!.record([fact]);
        else watch!.record([], [fact]);
        throw new OrderRejected('同步拒绝');
      },
    });
    const outcome = await executeAcceptedGenericBalance(runtime, view, intent, before, () => {}, () => { rejected++; });
    assert.equal(outcome.status, source === 'old' ? 'rejected' : 'pending', source);
    assert.equal(rejected, source === 'old' ? 1 : 0, source);
    if (source !== 'old') {
      assert.equal(r.job.pending?.text, intent.text);
      assert.equal(r.job.status, 'review');
      assert.match(outcome.message, /保留原号/);
    }
    assert.deepEqual(r.book.state.ownedBySymbol, before);
  }
});
