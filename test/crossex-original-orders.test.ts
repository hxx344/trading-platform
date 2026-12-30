import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createClient } from '../src/crossex/client.ts';
import { saveCredentials } from '../src/crossex/credentials.ts';
import { capturePush, privateReads, validateReport, watchEvidence } from '../src/crossex/evidence.ts';
import { unknownIocHandoffAfter, verifyHandoffConflict, type Runtime } from '../src/crossex/execution.ts';
import { digest, emptyEvidence, flat, ledgerStore, openLedger, type Ledger } from '../src/crossex/ledger.ts';
import { pairKey } from '../src/crossex/pair.ts';
import { conflictAccount } from '../src/crossex/portfolio-handoff.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, Intent, Order, PairConfig } from '../src/crossex/types.ts';

const uid = '456789', start = 1_800_000_000_000, batch = '11111111-1111-4111-8111-111111111111';
const credentials = { key: 'fixture-key', secret: 'fixture-secret' };
const pair: PairConfig = { id: 'custom', ratioMode: 'qty', ratio: '1',
  legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
  legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT' } };
const other: PairConfig = { ...pair, legB: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'SHORT' } };
const peerOwned = { [other.legA.symbol]: '10', [other.legB.symbol]: '-10' };
const maker: Intent = { text: 'cx-m-' + batch, venue: 'GATE', symbol: pair.legA.symbol, price: '11',
  side: 'BUY', tif: 'POC', qty: '10000', reduceOnly: false };
const first: Order = { ...maker, id: '11', status: 'CANCELLED', terminal: true, filled: '3000', average: '10', at: start };
const ioc: Intent = { text: 'cx-i-' + batch + '-1234567890abcdef', venue: 'BINANCE', symbol: pair.legB.symbol,
  price: '9', side: 'SELL', tif: 'IOC', qty: '3000', reduceOnly: false };
const trade = { user_id: uid, symbol: maker.symbol, side: maker.side, order_id: first.id, text: maker.text,
  transaction_id: '20', create_time: String(start + 1), price: '10', qty: first.filled };
const terminal = { user_id: uid, order_id: first.id, text: first.text, symbol: maker.symbol, side: maker.side,
  type: 'LIMIT', time_in_force: maker.tif, reduce_only: 'false', position_side: 'NONE', position_mode: 'SINGLE',
  attribute: 'COMMON', exchange_type: 'GATE', business_type: 'FUTURE', qty: first.qty, price: first.price,
  executed_qty: first.filled, executed_avg_price: first.average, executed_amount: '30000',
  state: first.status, update_time: String(start) };

function original(pending: Intent = ioc): Ledger {
  const known = pending === ioc;
  return { ...emptyEvidence(), binding: { uid, fingerprint: digest(JSON.stringify([credentials.key, credentials.secret])) },
    bindingVersion: 'version', owned: flat(), ownedBySymbol: known ? { [pair.legA.symbol]: first.filled } : {},
    inBatch: true, pendingAt: start, notice: null, leverage: null, activePair: pair,
    job: { id: 'original', status: 'review', message: '', done: known ? first.filled : '0', batches: 0, nextAt: null,
      createdAt: start - 10000, updatedAt: start, validUntil: start + 86_400_000, pending, lastOrders: known ? [first] : [],
      plan: { pair, mode: 'maker', action: 'open', short: 'BINANCE', qty: '20000', slice: '10000',
        intervalSec: 1, spreadBps: '-20', slippageBps: '20', capital: '150000',
        gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0' } } };
}

function isolated(t: TestContext, pending: Intent = ioc) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-original-'));
  saveCredentials(dir, credentials);
  const store = ledgerStore();
  const open = () => openLedger(dir, () => {}, undefined, () => Date.now(), undefined, store);
  const book = open();
  book.update(s => Object.assign(s, original(pending)), undefined, pending === ioc ? first : undefined);
  let finish = () => book.close();
  t.after(() => { finish(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, book, store, reopen() {
    finish();
    const next = open();
    finish = () => next.close();
    return next;
  }, closeWith(fn: () => void) { finish(); finish = fn; } };
}

function emptyAccount(): Account {
  return { uid, at: Date.now(), positions: flat(), positionsBySymbol: {}, positionVersion: 'flat', openOrders: [],
    available: '10000', equity: '10000', initialMargin: '0', leverage: flat(), risks: {}, openBlocked: null };
}

function service(t: TestContext, mode = 'ok', multi = false) {
  const f = isolated(t), urls: URL[] = [];
  if (multi) {
    f.book.update(s => Object.assign(s, original(), { inBatch: false, pendingAt: null, activePair: other, ownedBySymbol: peerOwned,
      job: { ...original().job!, id: 'peer', status: 'completed', plan: { ...original().job!.plan, pair: other },
        done: '10', lastOrders: [], pending: null } }));
    const target = openLedger(f.dir, () => {}, undefined, Date.now, undefined, f.store, digest(pairKey(pair)), pair);
    try { target.update(s => Object.assign(s, original())); }
    finally { target.close(); }
  }
  let release!: () => void, startPage!: () => void;
  const page = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { startPage = resolve; });
  let accounts = 0, queries = 0, sends = 0, proofs = 0;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    urls.push(url);
    if (init?.method !== 'GET') { sends++; throw new Error('unexpected write'); }
    const path = url.pathname.split('/crossex/')[1];
    if (url.searchParams.get('symbol') && url.searchParams.has('page') && !url.searchParams.has('from') &&
        !url.searchParams.has('text') && path?.startsWith('history_')) {
      const unrelated = mode === 'unrelated';
      if (path !== 'history_trades' || url.searchParams.get('symbol') !== (unrelated ? maker.symbol : ioc.symbol)) return Response.json([]);
      startPage();
      await page;
      if (mode === 'failure' || mode === 'early-failure') throw new Error('history unavailable');
      return Response.json([unrelated ? { ...trade, order_id: '78', text: 'cx-other' } : { ...trade, order_id: '78', text: ioc.text,
        side: ioc.side, symbol: ioc.symbol, exchange_type: ioc.venue, business_type: 'FUTURE' }]);
    }
    if (path === 'accounts') return Response.json({ user_id: uid, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE',
      maintenance_margin: '0', initial_margin: '0', initial_margin_rate: '0', maintenance_margin_rate: '0',
      margin_balance: '100000', available_margin: '100000' });
    if (path === 'open_orders') return Response.json([]);
    if (path === 'positions') return Response.json(Object.entries(peerOwned).map(([symbol, position_qty], i) => ({
      user_id: uid, symbol, position_side: 'NONE', position_qty, margin_mode: 'CROSS',
      ...(mode !== 'missing-all' && !(mode === 'missing-one' && i === 0) && {
        position_id: mode === 'bad-id' && i === 1 ? ' ' : mode === 'no-id' && i === 1 ? undefined
          : String((accounts === 2 && mode === 'replace' ? 9 : 5) + i),
        create_time: mode === 'no-time' && i === 1 ? undefined : String(start),
      }),
    })));
    if (path === 'orders/' + ioc.text) {
      if (mode === 'timeout') throw new Error('timeout');
      if (mode === 'auth') return Response.json({}, { status: 401 });
      return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
    }
    if (path === 'history_orders') {
      if (url.searchParams.has('from')) proofs++;
      else queries++;
      if (mode === 'order' && queries === 3) return Response.json([{ ...terminal, text: ioc.text,
        order_id: '50', exchange_type: ioc.venue, symbol: ioc.symbol, time_in_force: 'IOC', price: ioc.price,
        qty: ioc.qty, executed_qty: '0', executed_amount: '0', executed_avg_price: '0', side: ioc.side, state: 'OPEN' }]);
      return Response.json([]);
    }
    if (path === 'history_trades') {
      if (mode === 'truncated' && proofs === 2) return Response.json([], { headers: { 'x-pagination-total': '1' } });
      if (mode === 'trade' && proofs === 2) return Response.json([{ ...trade, order_id: '55', symbol: ioc.symbol,
        text: ioc.text, side: ioc.side, qty: '10', exchange_type: ioc.venue, business_type: 'FUTURE' }]);
      return Response.json([]);
    }
    throw new Error('unexpected endpoint ' + path);
  };
  const options: ServiceOptions = { dir: f.dir, assertWriter() {}, autoResume: false,
    holdLocks: async () => ({ release() {} }), now: () => Date.now(),
    market: { read: async () => assert.fail() },
    pause: async ms => {
      if (mode === 'early-failure') {
        release();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      t.mock.timers.tick(mode === 'short' ? ms - 1 : ms);
    },
    clientFactory: (creds, _, guard, expected) => {
      const api = createClient(creds, fetchMock, guard, expected);
      const readAccount = api.account;
      api.account = async (watch, _, options) => {
        accounts++;
        assert.ok(options?.requireComplete);
        if (multi) return readAccount(watch, _, { ...options, skipLeverage: true });
        const account = emptyAccount();
        if (mode === 'no-version') delete account.positionVersion;
        if (accounts === 2) {
          if (mode === 'uid') account.uid = '9999';
          if (mode === 'stale') account.at -= 6000;
          if (mode === 'position') account.positionsBySymbol![pair.legA.symbol] = '1';
          if (mode === 'version') account.positionVersion = 'changed';
          if (mode === 'order-list') account.openOrders.push(first);
          if (mode === 'key') saveCredentials(f.dir, { ...credentials, secret: 'changed' });
          if (mode === 'counter') watch!.record([{ orderId: '77', positive: true, filled: '4' }]);
        }
        return account;
      };
      return api;
    } };
  let svc: ReturnType<typeof openCrossEx>;
  f.closeWith(() => svc.close());
  svc = openCrossEx(options);
  const state = () => svc.readonlyStateForPair(pairKey(pair))!;
  const before = state();
  const body = { action: 'handoff-conflict', unknownIoc: true, jobId: 'original', uid, revision: before.revision,
    bindingVersion: before.bindingVersion, pendingText: ioc.text, portfolioKey: pairKey(pair),
    version: before.portfolio!.handoffVersion, confirm: true, requestId: 'unknown-handoff' };
  const send = (fields: Record<string, unknown> = {}) => svc.command('control', { ...body, ...fields }, 'test');
  const resume = () => svc.command('control', { requestId: 'resume-original', action: 'resume', confirm: true,
    jobId: 'original', uid, portfolioKey: pairKey(pair), revision: state().revision, remaining: '17000', mode: 'maker' }, 'test');
  return { state, send, urls, resume, stats: () => ({ queries, proofs, accounts, sends }),
    history: () => svc.history(), started, release,
    restart() { svc.close(); svc = openCrossEx(options); } };
}

test('结果未知的通用 IOC 人工全平交接，三次明确查无与两轮完整历史核仓，超 24 小时仍不推断零成交', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 200000 });
  for (const elapsed of [200_000, 86_400_000, 172_800_000]) {
    t.mock.timers.setTime(start + elapsed);
    const f = service(t);
    assert.equal(f.state().unknownIocHandoffAfter, start + 120_000);
    assert.equal(f.state().absentAfter, null);
    assert.equal(f.state().conflictHandoffAfter, null);
    const result = await f.send();
    assert.match(result.message, /成交结果仍未知/);
    assert.deepEqual(f.stats(), { queries: 3, proofs: 2, accounts: 2, sends: 0 });
    for (const url of f.urls) {
      if (url.pathname.endsWith('history_orders')) assert.equal(url.searchParams.get('text'), ioc.text);
      if (url.searchParams.has('from')) {
        assert.equal(Number(url.searchParams.get('from')), start - 120000);
        assert.equal(Number(url.searchParams.get('to')), start + 120000);
      }
    }
    f.restart();
    const s = f.state();
    assert.equal(s.job!.pending, null);
    assert.equal(s.job!.stopRequested, true);
    assert.equal(s.job!.status, 'stopped');
    assert.equal(s.job!.autoResume, undefined);
    assert.deepEqual(s.job!.lastOrders, [first]);
    assert.equal(s.job!.done, '3000');
    assert.equal(s.job!.unknownIocHandoff?.intent.text, ioc.text);
    assert.equal(s.job!.unknownIocHandoff!.second - s.job!.unknownIocHandoff!.first, 3000);
    assert.equal(s.inBatch, false);
    assert.ok(Object.values(s.ownedBySymbol!).every(q => q === '0'));
    assert.deepEqual(await f.send(), result);
    await assert.rejects(f.send({ unknownIoc: false }), /编号/);
    await assert.rejects(f.resume(), /当前状态不能执行/);
    assert.equal(f.stats().accounts, 2);
  }
});

test('IOC 人工交接不接受超时、未满观察期、错号、错户、缺页、迟到受理或成交、核仓变化与旧授权', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 119999 });
  const early = service(t);
  await assert.rejects(early.send(), /120 秒/);
  assert.deepEqual(early.urls, []);
  t.mock.timers.tick(200001);
  for (const [key, patch] of Object.entries({
    old: { unknownIoc: undefined, bindingVersion: undefined }, binding: { bindingVersion: 'other' },
    uid: { uid: '999' }, revision: { revision: -1 }, version: { version: -1 }, text: { pendingText: maker.text },
  })) await assert.rejects(early.send({ ...patch, requestId: 'bad-' + key }));
  assert.deepEqual(early.urls, []);
  for (const mode of ['timeout', 'auth', 'truncated', 'order', 'trade', 'counter', 'key', 'short', 'uid',
    'stale', 'position', 'version', 'order-list']) {
    const f = service(t, mode);
    await assert.rejects(f.send(), Error, mode);
    const s = f.state();
    assert.equal(s.job!.pending?.text, ioc.text, mode);
    assert.equal(s.inBatch, true, mode);
    assert.equal(f.stats().sends, 0, mode);
    if (mode === 'order' || mode === 'trade' || mode === 'counter') {
      f.restart();
      assert.ok(f.state().pendingId, mode);
      assert.equal(f.state().unknownIocHandoffAfter, null, mode);
    }
  }
});

test('IOC 严格区分在途槽、交易所号、逐笔与候选，双读后并行读取的新证据仍可阻止交接', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 200000 });
  const base = original();
  for (const item of [
    { pendingId: '5' }, { pendingPositive: true }, { pendingConflict: true }, { orderEvidence: true },
    { pendingVetoId: '5' }, { pendingReads: 1 }, { pendingAliases: [{ orderId: '77', at: start }] },
    { pendingTrades: { 'trade-1': { filled: '0.1' } } }, { pendingOrderRegressed: true },
    { job: { ...base.job!, ioc } }, { job: { ...base.job!, pending: { ...ioc, side: 'BUY' } } },
    { job: { ...base.job!, pending: { ...ioc, orderType: 'MARKET' } } },
    { job: { ...base.job!, pending: { ...ioc, text: 'cx-br-' + batch + '-1234567890abcdef' } } },
  ] satisfies Partial<Ledger>[]) assert.equal(unknownIocHandoffAfter({ ...base, ...item }), null);
  const { book } = isolated(t);
  const reads = privateReads(book), read = reads.begin()!;
  const runtime = { book, reads, now: () => Date.now(), pause: async (ms: number) => t.mock.timers.tick(ms),
    client: () => ({ lookup: async () => null, proveMissing: async () => {}, account: async () => emptyAccount() }),
  } as unknown as Runtime;
  const { change } = await verifyHandoffConflict(runtime, { uid, unknownIoc: true, pendingText: ioc.text,
    revision: book.revision, bindingVersion: book.state.bindingVersion });
  const committing = reads.settleJob('original', () => book.update(change));
  read.watch.capture({ ...trade, text: ioc.text, symbol: ioc.symbol, order_id: '78', side: ioc.side }, true);
  read.finish();
  await assert.rejects(committing, /变化/);
  assert.equal(book.state.job!.pending?.text, ioc.text);
  assert.equal(book.state.pendingId, '78');
});

test('单批未决 IOC 交接仅释放本组，其他组读取在途的同号反证必须在提交前否决', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 200000 });
  for (const late of [false, true]) {
    const { book, dir, store } = isolated(t);
    const peer = openLedger(dir, () => {}, undefined, () => Date.now(), undefined, store, digest(pairKey(other)), other);
    try {
      const owned = peerOwned;
      peer.update(s => Object.assign(s, original(), { inBatch: false, pendingAt: null, activePair: other, ownedBySymbol: owned,
        job: { ...original().job!, id: 'peer', status: 'completed', plan: { ...original().job!.plan, pair: other },
          done: '10', lastOrders: [], pending: null } }));
      const reads = privateReads(book, Date.now, undefined, () => [peer]);
      const peerReads = privateReads(peer, Date.now, undefined, () => [book]);
      const read = peerReads.begin()!;
      const runtime = { book, reads, now: () => Date.now(), pause: async (ms: number) => t.mock.timers.tick(ms),
        client: () => ({ lookup: async () => null, proveMissing: async () => {} }),
        conflictAccount: async () => conflictAccount({ ...emptyAccount(), positionsBySymbol: { ...owned } },
          new Map([['primary', book.state], ['peer', peer.state]]), 'primary', Date.now()),
      } as unknown as Runtime;
      const { change } = await verifyHandoffConflict(runtime, { uid, unknownIoc: true, pendingText: ioc.text,
        revision: book.revision, bindingVersion: book.state.bindingVersion });
      const committing = reads.settleJob('original', () => book.update(change));
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(book.state.job?.pending?.text, ioc.text);
      if (late) read.watch.capture({ ...trade, text: ioc.text, symbol: ioc.symbol, order_id: '78', side: ioc.side }, true);
      read.finish();
      if (late) {
        await assert.rejects(committing, /变化/);
        assert.equal(book.state.pendingId, null);
        assert.equal(book.state.pendingVetoId, '78');
        assert.equal(book.state.job?.pending?.text, ioc.text);
      } else {
        await committing;
        assert.equal(book.state.job?.status, 'stopped');
        assert.deepEqual(book.state.ownedBySymbol, {});
      }
      assert.deepEqual(peer.state.ownedBySymbol, owned);
    } finally { peer.close(); }
  }
});

test('单批 IOC 在 running 时同户别组已见活单或逐笔，转待核并重启仍不可交接', t => {
  for (const fill of [false, true]) {
    const f = isolated(t);
    f.book.update(s => { s.job!.status = 'running'; });
    const peer = openLedger(f.dir, () => {}, undefined, Date.now, undefined, f.store, digest(pairKey(other)), other);
    try {
      privateReads(f.book);
      const read = privateReads(peer, Date.now, undefined, () => [f.book]).begin()!;
      const row = { user_id: uid, order_id: '78', text: ioc.text, symbol: ioc.symbol, side: ioc.side };
      read.watch.capture(fill ? { ...trade, ...row, qty: '2' } : { ...row, state: 'OPEN', executed_qty: '0' }, fill);
      read.finish();
      assert.equal(f.book.state.pendingId, null);
      assert.equal(f.book.state.pendingVetoId, '78');
      f.book.update(s => { s.job!.status = 'review'; });
    } finally { peer.close(); }
    const { state } = f.reopen();
    assert.equal(unknownIocHandoffAfter(state), null);
    assert.equal(state.pendingFill, fill ? '2' : '0');
    assert.equal(state.job!.done, first.filled);
  }
});

test('IOC 交接提交等在途历史分页，本组和同绑定跨组迟到逐笔可否决，失败保留原号，无关行可交接', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 200000 });
  for (const multi of [false, true]) for (const mode of ['late', 'failure', 'unrelated']) {
    const f = service(t, mode, multi);
    const history = f.history();
    await f.started;
    let finished = false;
    const handoff = f.send().then(() => true, () => false).finally(() => { finished = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    const wasWaiting = !finished && f.stats().accounts === 2 && f.state().job!.pending?.text === ioc.text;
    f.release();
    await history;
    const accepted = await handoff;
    assert.ok(wasWaiting, mode);
    assert.equal(accepted, mode === 'unrelated');
    f.restart();
    if (mode === 'unrelated') assert.equal(f.state().job!.status, 'stopped');
    else {
      assert.equal(f.state().job!.pending?.text, ioc.text);
      if (mode === 'late') assert.equal(f.state().unknownIocHandoffAfter, null);
    }
  }
});

test('IOC 交接等待分页至多 6 秒，第二轮核仓前已失败也拒绝，普通结算不等分页', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start + 200000 });
  for (const mode of ['early-failure', 'late']) {
    const f = service(t, mode);
    const history = f.history();
    await f.started;
    const rejected = assert.rejects(f.send(), mode === 'late' ? /私有读取尚未结束/ : /变化/);
    if (mode === 'late') {
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(6000);
    }
    await rejected;
    f.release();
    await history;
    assert.equal(f.stats().accounts, 2);
    assert.equal(f.state().job!.pending?.text, ioc.text);
    assert.equal(f.state().job!.unknownIocHandoff, undefined);
  }
  const { book } = isolated(t, maker);
  book.historyPages.pending.add(new Promise<void>(() => {}));
  const reads = privateReads(book);
  assert.equal(await reads.settleJob('original', () => true), true);
  assert.equal(await reads.settle(maker.text, () => true), true);
});

test('IOC 交接投影前逐腿核对共享及同伴仓位身份，缺一、全缺、坏号和同量换号均拒绝，全户全空可无版本', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 200000 });
  await service(t, 'no-version').send();
  await service(t, 'complete', true).send();
  for (const mode of ['missing-all', 'missing-one', 'bad-id', 'no-id', 'no-time', 'replace']) {
    const f = service(t, mode, true);
    await assert.rejects(f.send(), /变化|持仓/, mode);
    assert.equal(f.state().job!.pending?.text, ioc.text);
  }
});

test('部分撤单仅差 1 毫秒也拒绝早前累计金额、坏值及同量均价冲突，重启与空均价不能抹去反证', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 1000 });
  for (const mode of ['amount', 'bad-amount', 'bad-avg', 'avg-gap']) {
    const f = isolated(t, maker);
    capturePush(f.book, trade, true);
    if (mode === 'avg-gap') {
      capturePush(f.book, [{ ...terminal, state: 'PARTIALLY_FILLED', update_time: String(start - 3),
        executed_avg_price: '9', executed_amount: '27000' },
      { ...terminal, state: 'PARTIALLY_FILLED', update_time: String(start - 1),
        executed_avg_price: '', executed_amount: undefined }], false);
    } else capturePush(f.book, { ...terminal, executed_amount: mode === 'amount' ? '29999' : mode === 'bad-amount' ? 'bad' : '30000',
      executed_avg_price: mode === 'bad-avg' ? 'bad' : '10' }, false);
    const book = f.reopen();
    const api = createClient(credentials, async () => Response.json(terminal), undefined, uid);
    const order = (await api.lookup(maker, first.id, watchEvidence(book)))!;
    assert.throws(() => validateReport(book, order), /回执时间/, mode);
  }
});

function partialRow(qty: number, avg: number, offset: number) {
  return { ...terminal, state: 'PARTIALLY_FILLED', update_time: String(start + offset),
    executed_qty: String(qty), executed_avg_price: String(avg), executed_amount: String(qty * avg) };
}

async function replayPartial(t: TestContext, fills: [number, number, number][], reports: object[], options?: {
  mutate?: (s: Ledger) => void; ordinary?: boolean;
}) {
  const f = isolated(t, maker);
  const trades = fills.map(([qty, price, offset], index) => ({ ...trade, transaction_id: String(index + 30),
    qty: String(qty), price: String(price), create_time: String(start + offset) }));
  // 到达顺序与成交时间相反，重复同一笔不改变核对结果。
  trades.reverse();
  capturePush(f.book, [...trades, ...trades], true);
  for (const row of reports) capturePush(f.book, row, false);
  if (options?.mutate) f.book.update(options.mutate);
  const book = f.reopen();
  const api = createClient(credentials, async () => Response.json({ ...terminal,
    update_time: String(start + (options?.ordinary ? 1 : 0)) }), undefined, uid);
  const order = (await api.lookup(maker, first.id, watchEvidence(book)))!;
  return () => validateReport(book, order);
}

for (const [size, price] of [[2900, 11], [1500, 9]]) {
  test(`部分撤单早末笔 1 毫秒，重启后拒绝较早 ${size}@${price} 与同号逐笔金额矛盾`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start + 1000 });
    const validate = await replayPartial(t, [[size, 10, -6], [3000 - size, 10, 1]], [partialRow(size, price, -3)]);
    assert.throws(validate, /回执时间/);
  });
}

test('部分撤单逐段比对金额，1500@10 与多段递增均可核清，终态先到也不能遗漏更早回报', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 1000 });
  const two: [number, number, number][] = [[1500, 10, -6], [1500, 10, 1]];
  assert.doesNotThrow(await replayPartial(t, two, [partialRow(1500, 10, -3)]));
  const three: [number, number, number][] = [[1000, 9, -9], [1000, 11, -6], [1000, 10, 1]];
  const middle = partialRow(2000, 10, -3);
  const early = partialRow(1000, 9, -8);
  assert.doesNotThrow(await replayPartial(t, three, [terminal, middle, early, early]));
  assert.throws(await replayPartial(t, three, [terminal, middle, partialRow(1000, 10, -8)]), /回执时间/);
  // 常规核实时序不借用、也不受 1 毫秒特例的逐段检验影响。
  assert.doesNotThrow(await replayPartial(t, two, [partialRow(1500, 9, -3)], { ordinary: true }));
});

test('部分撤单不拆同毫秒逐笔组、不猜中间量，不接受回报时间倒退及较早缺量缺价', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 1000 });
  const tied: [number, number, number][] = [[750, 10, -6], [750, 10, -6], [1500, 10, 1]];
  assert.doesNotThrow(await replayPartial(t, tied, [partialRow(1500, 10, -3)]));
  assert.throws(await replayPartial(t, tied, [partialRow(750, 10, -3)]), /回执时间/);
  const fills: [number, number, number][] = [[1000, 10, -9], [1000, 10, -6], [1000, 10, 1]];
  const row = partialRow(1000, 10, -8);
  for (const [name, reports] of Object.entries({
    split: [partialRow(1500, 10, -3)],
    reverse: [partialRow(2000, 10, -4), row, partialRow(1000, 10, -3)],
    zero: [row, { ...partialRow(0, 0, -7), state: 'OPEN' }],
    simultaneous: [partialRow(1000, 10, -6), partialRow(2000, 10, -6)],
    premature: [partialRow(1000, 10, -10), row],
    quantity: [{ ...row, executed_qty: undefined, executed_amount: undefined, executed_avg_price: undefined }],
    price: [{ ...row, executed_amount: undefined, executed_avg_price: undefined }],
    time: [{ ...row, update_time: undefined }],
  })) assert.throws(await replayPartial(t, fills, [terminal, ...reports]), /回执时间/, name);
});

test('部分撤单跨重启拒绝旧版无时间记录、丢失的中间量和损坏的逐笔或金额', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 1000 });
  for (const mode of ['old', 'missing', 'amount', 'time', 'trade']) {
    const validate = await replayPartial(t, [[1500, 10, -6], [1500, 10, 1]], [partialRow(1500, 10, -3)], {
      mutate(s) {
        if (mode === 'old') s.pendingPartialAmounts = { 1500: '15000' };
        if (mode === 'missing') delete s.pendingPartialAmounts;
        if (mode === 'amount') s.pendingPartialAmounts![1500] = { amount: '15000.0001', firstAt: start - 3, lastAt: start - 3 };
        if (mode === 'time') s.pendingPartialAmounts![1500] = { amount: '15000', firstAt: start - 3, lastAt: start - 4 };
        if (mode === 'trade') s.pendingTrades['trade-30']!.at = start - 5.5;
      },
    });
    assert.throws(validate, /回执时间/, mode);
  }
});

test('部分撤单原号与去重逐笔的价量金额精确相符，重启后仍仅可信查单可使用 1 毫秒差', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 1000 });
  for (const mode of ['valid', 'old-ledger', 'open', 'amount', 'error', 'avg', 'limit']) {
    const f = isolated(t, maker);
    const rows = [{ ...trade, transaction_id: '19', price: '9', qty: '1500', create_time: String(start) },
      { ...trade, price: mode === 'limit' ? '11.00001' : '11', qty: '1500', ...(mode === 'error' && { error: 'broken' }) }];
    capturePush(f.book, [...rows, ...rows], true);
    if (mode === 'open') capturePush(f.book, { ...terminal, state: 'OPEN', executed_qty: undefined, update_time: String(start + 1) }, false);
    if (mode === 'old-ledger') f.book.update(s => { delete s.pendingNonTradeUpdate; });
    const book = f.reopen();
    const api = createClient(credentials, async () => Response.json({ ...terminal,
      ...(mode === 'amount' && { executed_amount: '30000.000000000000000001' }),
      ...(mode === 'avg' && { executed_avg_price: '10.00000000000000001' }) }), undefined, uid);
    const order = (await api.lookup(maker, first.id, watchEvidence(book)))!;
    assert.throws(() => validateReport(book, { ...order }));
    if (mode === 'valid') {
      assert.doesNotThrow(() => validateReport(book, order));
      const read = privateReads(book).begin()!;
      assert.throws(() => validateReport(book, order));
      read.finish();
      assert.doesNotThrow(() => validateReport(book, order));
    } else assert.throws(() => validateReport(book, order), Error, mode);
  }
});

test('零成挂单缺均价，同毫秒其他委托的均价不污染本单，相同原号的真均价冲突仍拒绝', t => {
  const { book } = isolated(t, maker);
  const rows = [{ ...terminal, order_id: '55', text: 'other', executed_avg_price: '8' },
    { ...terminal, order_id: '66', text: 'other2', executed_avg_price: '9' },
    { ...terminal, state: 'OPEN', executed_qty: '0', executed_avg_price: '', executed_amount: undefined }];
  const read = privateReads(book).begin()!;
  read.watch.capture(rows, false);
  read.finish();
  const active: Order = { ...first, status: 'OPEN', terminal: false, filled: '0', average: null };
  assert.equal(book.state.pendingOrderAvg, null);
  assert.equal(book.state.pendingOrderRegressed, false);
  assert.doesNotThrow(() => validateReport(book, active));
  capturePush(book, [{ ...terminal, state: 'PARTIALLY_FILLED' },
    { ...terminal, state: 'PARTIALLY_FILLED', executed_avg_price: '10.1' }], false);
  assert.equal(book.state.pendingOrderRegressed, true);
  assert.throws(() => validateReport(book, { ...first, status: 'PARTIALLY_FILLED', terminal: false }), /均价冲突/);
});
