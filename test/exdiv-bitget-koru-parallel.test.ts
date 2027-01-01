import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ResolvedAccountCredentials } from '../src/exdiv-arb/bitget-koru/accounts.ts';
import { createBinanceClient } from '../src/exdiv-arb/bitget-koru/clients.ts';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { executeSingleOrder, type OrderRunnerDeps } from '../src/exdiv-arb/bitget-koru/order-runner.ts';
import { openBitgetKoruStore } from '../src/exdiv-arb/bitget-koru/store.ts';
import { ALL_SYMBOLS, EXDIV_BITGET_KORU_ACCOUNTS_FILE, KORU_SYMBOL, SKHY_SYMBOL, SKHYNIX_SYMBOL, type BinanceAccountMode, type BitgetKoruJob,
  type BitgetKoruSymbol, type ContractRule } from '../src/exdiv-arb/bitget-koru/types.ts';
import type { FetchLike } from '../src/live/http.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

type Maker = 'binance' | 'bitget';
const opposite = (venue: Maker): Maker => venue === 'bitget' ? 'binance' : 'bitget';
let id = 0;

async function fixture(t: TestContext, maker: Maker, mode: BinanceAccountMode, ratio: number, wait = 0, attempts = 1, nativeUta = false) {
  const dir = mkdtempSync(join(tmpdir(), 'bk-paired-'));
  const h = createFakeBitgetKoruHarness();
  const key = `${process.pid}-${++id}`;
  h.venues.bitget.uid = `paired-bg-${key}`;
  h.venues.binance.uid = `paired-bn-${key}`;
  h.venues.binance.uta = mode === 'portfolio-margin';
  h.venues.binance.posMode = mode === 'portfolio-margin' ? 'hedge' : 'one-way';
  const access = { available: true, writer: true, account: {
    uid: h.venues.bitget.uid, apiKey: 'offline-native', apiSecret: 'offline-secret', passphrase: 'offline-pass',
    uta: true as const, credentialVersion: 1,
  } };
  if (nativeUta) h.venues.bitget.uta = true;
  const net = { fetch: h.fetch };
  const paths: string[] = [];
  const alerts: string[] = [];
  const fetch: FetchLike = (url, init) => {
    paths.push(`${init.method} ${new URL(url).pathname}`);
    return net.fetch(url, init);
  };
  const create = () => {
    const store = openBitgetKoruStore(dir, h.now);
    const engine = createBitgetKoruEngine({
      dataDir: dir, store, now: h.now, fetch, chaseWaitMs: wait, maxChaseAttempts: attempts, handoffMinGapMs: 2,
      assertWriter: () => { if (!access.writer) throw new Error('writer lost'); },
      notify: nativeUta ? (_category, body) => { alerts.push(body); } : undefined,
      nativeBitget: nativeUta ? { load: () => access.available ? access.account : null } : null,
    });
    return { store, engine };
  };
  let context = create();
  const close = async () => {
    context.engine.beginStop();
    await context.engine.settled();
    context.engine.close();
    context.store.close();
  };
  // 引擎用 unref 定时器等待复核。本文件单独运行时也要等到所有断言与清理完毕。
  const keep = setInterval(() => {}, 1000);
  t.after(async () => {
    try { await close(); } finally { clearInterval(keep); rmSync(dir, { recursive: true, force: true }); }
  });
  const restart = async () => {
    await close();
    context = create();
    await context.engine.refreshMarket({ force: true });
  };
  const { engine } = context;
  if (nativeUta) {
    const { source, importId } = engine.stateView().accounts.trading.find(a => a.venue === 'bitget')!;
    await engine.configureBitgetAccount({ source, importId }, { requestId: 'setup-native' });
  } else {
    await engine.configureBitgetAccount({
      source: 'dedicated', apiKey: 'fake-bg-key', apiSecret: 'fake-bg-secret', passphrase: 'fake-bg-pass',
    }, { requestId: 'setup-bg' });
  }
  await engine.configureBinanceAccount({
    source: 'dedicated', accountMode: mode, apiKey: 'fake-bn-key', apiSecret: 'fake-bn-secret',
  }, { requestId: 'setup-bn' });
  await engine.saveConfig({
    counterVenue: 'binance', ...(maker === 'bitget' ? { makerVenue: maker } : {}),
    hynixRatio: ratio, hynixSplitMode: 'split_50_50', sliceIntervalSec: 0,
    dividendTerms: {
      inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8,
    },
  }, { requestId: 'configure' });
  await engine.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'confirm' });
  await engine.refreshMarket({ force: true });

  const prepare = async (action: 'open' | 'close') => {
    const e = context.engine;
    const open = action === 'open';
    const params = open ? { targetKoruUsd: 1001 } : { fullClose: true };
    const pre = await (open ? e.previewOpen(params) : e.previewClose(params));
    assert.equal(pre.ok, true, pre.blockers.join('，'));
    assert.equal(pre.parallel?.makerVenue, maker);
    assert.equal(pre.totalKoruShares, '10');
    const payload = { ...params, previewId: pre.previewId, requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision, expectedTermsHash: pre.requiresTermsHash ?? undefined };
    const request = { requestId: `paired-${action}-${pre.previewId}`, sessionId: 'offline' };
    return {
      pre,
      execute: () => open ? context.engine.executeOpen(payload, request) : context.engine.executeClose(payload, request),
    };
  };
  return { h, paths, prepare, net, restart, access, alerts, dir, get engine() { return context.engine; }, get store() { return context.store; } };
}

for (const maker of ['binance', 'bitget'] as const) {
  const hedge = opposite(maker);
  for (const mode of ['standard', 'portfolio-margin'] as const) {
    test(`${maker} 挂单，${mode} 三合约开平保持持仓方向，按原委托等股市价对冲`, async t => {
      const { h, prepare, paths, store } = await fixture(t, maker, mode, 1.5);
      assert.equal(paths.includes('GET /fapi/v1/symbolConfig'), mode === 'standard');
      for (const action of ['open', 'close'] as const) {
        const close = action === 'close';
        const { pre, execute } = await prepare(action);
        assert.equal(pre.legs.length, 6);
        const start = h.placedRequests.length;
        const { job, state } = await execute();
        assert.equal(job.status, 'completed', job.message ?? '');
        assert.equal(state.exposure.balanced, true);
        assert.equal(job.orders.length, 6);
        assert.equal(new Set(job.orders.map(o => o.clOrdId)).size, 6);
        for (const sym of ALL_SYMBOLS) {
          // 同一毫秒落盘的订单可能按原号排序，先后关系要从实际请求核对。
          const sent = h.orders.slice(start).filter(o => o.symbol === sym);
          const [first, second] = sent.map(o => job.orders.find(r => r.clOrdId === o.clOrdId)!);
          assert.deepEqual([first.venue, first.orderType, second.venue, second.orderType], [maker, 'post_only', hedge, 'market']);
          assert.equal(second.makerClOrdId, first.clOrdId);
          assert.equal(second.qty, first.bookedFilledQty);
          assert.equal(second.bookedFilledQty, first.qty);
          for (const o of [first, second]) {
            const leg = pre.legs.find(l => l.symbol === sym && l.venue === o.venue)!;
            const long = (sym === KORU_SYMBOL) === (o.venue === 'bitget');
            assert.deepEqual([o.side, o.reduceOnly, o.orderType, o.qty], [long !== close ? 'buy' : 'sell', close, leg.orderType, leg.shares]);
            assert.equal(o.status, 'filled');
            const wire = h.placedRequests.slice(start).find(r => r.venue === o.venue && r.body.symbol === sym)!.body;
            if (o.orderType === 'market') {
              assert.equal(wire.type ?? wire.orderType, o.venue === 'bitget' ? 'market' : 'MARKET');
              assert.equal('price' in wire || 'timeInForce' in wire || 'force' in wire, false);
            } else assert.equal(wire.timeInForce ?? wire.force, o.venue === 'bitget' ? 'post_only' : 'GTX');
            if (o.venue === 'bitget') assert.equal(wire.reduceOnly, close ? 'YES' : 'NO');
            else if (mode === 'portfolio-margin') {
              assert.equal(wire.positionSide, long ? 'LONG' : 'SHORT');
              assert.equal('reduceOnly' in wire, false);
            } else assert.equal(wire.reduceOnly, String(close));
          }
        }
        const replay = await execute();
        assert.equal(replay.job.id, job.id);
        assert.equal(h.placedRequests.length, start + 6);
        assert.equal(store.listUnresolvedOrders().length, 0);
      }
      const path = mode === 'portfolio-margin' ? '/papi/v1/um' : '/fapi/v1';
      assert.ok(paths.includes('POST ' + path + '/order'));
      assert.ok(paths.includes('GET ' + path + '/userTrades'));
      assert.deepEqual(h.venues.bitget.positions, []);
      assert.deepEqual(h.venues.binance.positions, []);
    });
  }

  test(`${maker} 挂单部成即对冲，撤单前末笔按新成交价入账且只补新增量`, async t => {
    const { h, prepare, net, store } = await fixture(t, maker, 'standard', 0);
    const events: string[] = [];
    h.behavior.placeMode = v => v === maker ? { fillQty: '4', stayLive: true } : 'fill';
    h.behavior.onPlaceHook = (venue, body) => {
      if (venue === hedge) events.push(`${h.orders[0].status}:${body.quantity ?? body.size}`);
    };
    net.fetch = async (url, init) => {
      if (init.method === 'DELETE' || url.includes('/mix/order/cancel-order')) {
        events.push('cancel');
        h.appendFill(h.orders[0], '6', maker === 'binance' ? '100.2' : '99.9');
      }
      return h.fetch(url, init);
    };
    const { execute } = await prepare('open');
    const result = await execute();
    assert.equal(result.job.status, 'completed', result.job.message ?? '');
    assert.deepEqual(events, ['partially_filled:4', 'cancel', 'filled:6']);
    const [lead, one, two] = h.orders.map(o => result.job.orders.find(r => r.clOrdId === o.clOrdId)!);
    assert.equal(Object.keys(lead.fillsByTradeId).length, 2);
    assert.deepEqual([lead.bookedFilledQty, one.qty, two.qty], ['10', '4', '6']);
    assert.deepEqual([one.makerClOrdId, two.makerClOrdId], [lead.clOrdId, lead.clOrdId]);
    assert.notEqual(one.clOrdId, two.clOrdId);
    const pos = store.getAccountPosition(maker, h.venues[maker].uid)!;
    assert.equal(pos.ownedQtyBySymbol.KORUUSDT, '10');
    assert.equal(pos.avgPxBySymbol.KORUUSDT, maker === 'binance' ? '100.16' : '99.94');
    assert.equal(pos.feesUsd, maker === 'binance' ? 0.20032 : 0.19988);
    assert.equal(result.state.exposure.balanced, true);
    assert.equal((await execute()).job.id, result.job.id);
    assert.equal(h.placedRequests.length, 3);
  });

  test(`${hedge} 已成交市价对冲丢回执，重启后按原号核清不重发`, async t => {
    const f = await fixture(t, maker, 'portfolio-margin', 0);
    const { h, prepare, net } = f;
    const lookups: string[] = [];
    const marketPath = hedge === 'bitget' ? '/api/v2/mix/order/place-order' : '/papi/v1/um/order';
    net.fetch = async (url, init) => {
      const response = await h.fetch(url, init);
      if (init.method === 'POST' && new URL(url).pathname === marketPath) throw new Error('模拟交易所实成后回执丢失');
      return response;
    };
    let visible = false;
    h.behavior.queryMode = (venue, original) => {
      if (venue !== hedge) return 'normal';
      lookups.push(original);
      return visible ? 'normal' : 'not_found';
    };
    const { execute } = await prepare('open');
    const lost = await execute();
    assert.equal(lost.job.status, 'attention', lost.job.message ?? '');
    assert.equal(h.orders.length, 2);
    const [lead, market] = h.orders;
    assert.equal(market.status, 'filled');
    assert.equal(market.orderType, 'market');
    assert.equal(f.store.getOrder(market.clOrdId)?.makerClOrdId, lead.clOrdId);
    assert.equal(f.store.getOrder(market.clOrdId)?.bookedFilledQty, '0');
    const unresolved = f.store.listUnresolvedOrders();
    assert.ok(unresolved.some(o => o.clOrdId === market.clOrdId));
    f.store.db.exec("CREATE TRIGGER failed_start BEFORE INSERT ON jobs WHEN NEW.action='reconcile' BEGIN SELECT RAISE(ABORT,'failed_start'); END");
    await assert.rejects(f.engine.reconcile({}, { requestId: 'pending-write-error' }), /failed_start/);
    f.store.db.exec('DROP TRIGGER failed_start');
    assert.deepEqual(f.store.listUnresolvedOrders(), unresolved);
    assert.equal(h.placedRequests.length, 2);
    h.advance(130_000);
    await f.restart();
    for (let n = 0; n < 3; n++) {
      const rec = await f.engine.reconcile({}, { requestId: 'missing-' + n });
      assert.equal(rec.job.status, 'attention', rec.job.message ?? '');
      assert.ok(f.engine.l205Claims().some(c => c.venue === hedge && c.attention && c.inFlight && c.symbols.includes(KORU_SYMBOL)));
      assert.equal(f.store.listUnresolvedOrders()[0]?.clOrdId, market.clOrdId);
    }
    assert.equal((await execute()).job.id, lost.job.id);
    assert.equal(h.placedRequests.length, 2);
    assert.ok(lookups.length >= 3 && lookups.every(id => id === market.clOrdId));
    visible = true;
    for (let n = 0; n < 2; n++) {
      const rec = await f.engine.reconcile({}, { requestId: 'found-' + n });
      assert.equal(rec.job.status, 'completed', rec.job.message ?? '');
      assert.equal(rec.state.exposure.koruBitgetLongShares, '10');
      assert.equal(rec.state.exposure.koruCounterShortShares, '10');
      assert.equal(f.store.getOrder(market.clOrdId)?.bookedFilledQty, '10');
    }
    assert.equal(f.store.listUnresolvedOrders().length, 0);
    assert.equal(h.placedRequests.length, 2);
  });
}

test('逐笔读取时 Maker 又成交，重新核清终态后只对冲一次完整成交量', async t => {
  const { h, prepare, net, store } = await fixture(t, 'binance', 'standard', 0);
  h.behavior.placeMode = venue => venue === 'binance' ? { fillQty: '4', stayLive: true } : 'fill';
  let reads = 0;
  net.fetch = async (url, init) => {
    if (url.includes('/userTrades?') && reads++ === 0) h.appendFill(h.orders[0], '6', '100.2');
    return h.fetch(url, init);
  };
  const { job, state } = await (await prepare('open')).execute();
  assert.equal(job.status, 'completed', job.message ?? '');
  assert.ok(reads >= 2);
  assert.deepEqual(h.orders.map(o => [o.venue, o.orderType, o.qty]), [['binance', 'post_only', '10'], ['bitget', 'market', '10']]);
  assert.equal(store.getOrder(h.orders[0].clOrdId)?.avgPx, '100.16');
  assert.equal(store.getOrder(h.orders[1].clOrdId)?.makerClOrdId, h.orders[0].clOrdId);
  assert.equal(state.exposure.balanced, true);
});

test('双向只减平仓部分成交后，市价未足额不得重发或盲平余仓', async t => {
  const { h, prepare, store } = await fixture(t, 'binance', 'portfolio-margin', 0);
  const opened = await (await prepare('open')).execute();
  assert.equal(opened.job.status, 'completed', opened.job.message ?? '');
  h.behavior.placeMode = venue => venue === 'binance' ? { fillQty: '4', stayLive: true } : { fillQty: '3' };
  const { execute } = await prepare('close');
  const result = await execute();
  assert.equal(result.job.status, 'attention', result.job.message ?? '');
  assert.deepEqual(h.orders.slice(2).map(o => [o.venue, o.status, o.qty, o.filledQty]),
    [['binance', 'canceled', '10', '4'], ['bitget', 'canceled', '4', '3']]);
  assert.equal(result.state.exposure.koruBitgetLongShares, '7');
  assert.equal(result.state.exposure.koruCounterShortShares, '6');
  assert.equal(result.state.exposure.balanced, false);
  assert.equal(store.getAccountPosition('binance', h.venues.binance.uid)?.reductionPending, true);
  assert.equal((await execute()).job.id, result.job.id);
  assert.equal(h.placedRequests.length, 4);
});

test('L234 清理 KORU 屏障时保留同一账户并发入账的海力士仓位、费用与屏障', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bk-barrier-'));
  const h = createFakeBitgetKoruHarness();
  const store = openBitgetKoruStore(dir, h.now);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const account: ResolvedAccountCredentials = {
    accountId: 'paired-barrier', venue: 'binance', source: 'dedicated', credentialVersion: 1, label: 'offline',
    uid: `paired-barrier-${process.pid}`, mainUid: null, accountMode: 'standard', posMode: 'one-way',
    credentials: { apiKey: 'fake-barrier', apiSecret: 'fake-secret' }, apiKeyMasked: '***', uidMasked: '***',
  };
  const gates = [0, 1].map(() => {
    let start!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const release = new Promise<void>(resolve => { finish = resolve; });
    return { start, finish, started, release };
  });
  let read = 0;
  const client = createBinanceClient({ now: h.now, fetchImpl: async (url, init) => {
    const response = await h.fetch(url, init);
    if (url.includes('/openOrders?')) {
      const gate = gates[read++];
      gate.start();
      await gate.release;
    }
    return response;
  } });
  const deps: OrderRunnerDeps = {
    store, now: h.now, getClient: () => client, onLedgerBlocked: (_, reason) => assert.fail(reason),
    settleTimeoutMs: 5000, l234WindowMs: 10_000, l039MissWindowMs: 120_000, chaseWaitMs: 0, maxChaseAttempts: 1,
  };
  const job: BitgetKoruJob = {
    id: 'pair', requestId: 'req', action: 'open', status: 'running', message: null, stopRequested: false,
    targetKoruShares: '10', targetKoruUsd: 1000, counterVenue: 'binance', l084Exempt: false,
    orders: [], createdAt: h.now(), updatedAt: h.now(),
  };
  const send = (seq: number) => executeSingleOrder(deps, {
    job, jobHex12: 'abcdef987654', account, seq, attempt: 0, orderType: 'post_only', reduceOnly: false,
    role: seq ? 'os' : 'ok', symbol: seq ? SKHYNIX_SYMBOL : KORU_SYMBOL, side: seq ? 'buy' : 'sell',
    qty: seq ? '5' : '10', price: seq ? '150' : '100', signal: AbortSignal.timeout(10_000), checkLedgerBlocked: () => false,
  });
  const position = () => store.getAccountPosition('binance', account.uid)!;
  const running: ReturnType<typeof send>[] = [];
  try {
    for (const [i, gate] of gates.entries()) {
      const order = send(i);
      running.push(order);
      await Promise.race([gate.started, order.then(r => assert.fail(r.message ?? '未触发挂单读取'))]);
    }
    const both = position();
    assert.equal(Object.keys(both.settledOrderBarriers).length, 2);
    assert.equal(both.ownedQtyBySymbol.KORUUSDT, '10');
    assert.equal(both.ownedQtyBySymbol.SKHYNIXUSDT, '5');
    assert.equal(both.feesUsd, 0.35);
    gates[0].finish();
    assert.equal((await running[0]).status, 'settled');
    assert.deepEqual(Object.keys(position().settledOrderBarriers), [job.orders[1].clOrdId]);
    assert.deepEqual(position().ownedQtyBySymbol, both.ownedQtyBySymbol);
    assert.equal(position().feesUsd, both.feesUsd);
    gates[1].finish();
    assert.equal((await running[1]).status, 'settled');
    assert.deepEqual(position().settledOrderBarriers, {});
    assert.deepEqual(position().avgPxBySymbol, both.avgPxBySymbol);
    assert.equal(position().revision, both.revision);
  } finally {
    for (const gate of gates) gate.finish();
    await Promise.allSettled(running);
  }
});

test('Binance 挂单存续时 Bitget 对侧深度不足，立即按原号撤余，不发送无成交的对冲', async t => {
  const { h, prepare, net, store } = await fixture(t, 'binance', 'standard', 0, 5_000);
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  let depleted = 0;
  const canceled: string[] = [];
  net.fetch = async (url, init) => {
    const path = new URL(url);
    if (init.method === 'DELETE') canceled.push(path.searchParams.get('orderId')!);
    const res = await h.fetch(url, init);
    if (h.orders[0]?.status === 'live' && path.pathname.endsWith('/merge-depth') && path.searchParams.get('symbol') === KORU_SYMBOL) {
      depleted++;
      const payload = await res.json() as { data: { asks: string[][] } };
      payload.data.asks = [['100.10', '0.01']];
      return Response.json(payload);
    }
    return res;
  };
  const { execute } = await prepare('open');
  const result = await execute();
  assert.ok(depleted > 0);
  assert.match(result.job.message ?? '', /深度不足/);
  assert.equal(result.job.status === 'completed', false);
  assert.deepEqual(canceled, [h.orders[0].ordId]);
  assert.equal(h.orders[0].status, 'canceled');
  assert.equal(h.placedRequests.length, 1);
  assert.equal(store.listUnresolvedOrders().length, 0);
});

test('重启持锁查撤两组未决 Maker，及时入账原单末笔，保留人工核清且不自动续发', async t => {
  const f = await fixture(t, 'binance', 'standard', 1.5);
  const { h, net } = f;
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  h.behavior.queryMode = () => 'error_500';
  net.fetch = async (url, init) => {
    if (init.method === 'DELETE') throw new Error('模拟撤单请求中断');
    return h.fetch(url, init);
  };
  const broken = await (await f.prepare('open')).execute();
  assert.equal(broken.job.status, 'attention');
  assert.equal(f.store.listUnresolvedOrders().length, 2);
  assert.ok(h.orders.every(o => o.status === 'live'));
  h.appendFill(h.orders.find(o => o.symbol === KORU_SYMBOL)!, '3', '100.10');
  await f.restart();
  h.behavior.queryMode = undefined;
  net.fetch = h.fetch;
  await f.engine.tickAuto();
  await f.engine.tickAuto();
  assert.equal(h.orders.length, 2);
  assert.ok(h.orders.every(o => o.status === 'canceled'));
  assert.equal(f.store.listUnresolvedOrders().length, 0);
  assert.equal(f.engine.stateView().exposure.koruCounterShortShares, '3');
  assert.equal(f.engine.stateView().exposure.koruBitgetLongShares, '0');
  assert.equal(f.store.getJob(broken.job.id)?.status, 'attention');
  assert.ok(f.engine.l205Claims().some(c => c.venue === 'binance' && c.attention));
});

async function delayedKoruAck(t: TestContext, reply: 'normal' | 'different-id' | 'rejected') {
  const { engine, h, net, store } = await fixture(t, 'binance', 'standard', 1.5, 200, 3);
  const params = { targetKoruUsd: 2400, sliceUsd: 1300, intervalSec: 0 };
  const pre = await engine.previewOpen(params);
  assert.equal(pre.ok, true, pre.blockers.join('，'));
  assert.equal(pre.sliceCount, 2);
  let release!: () => void;
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const timeout = setTimeout(release, 6000);
  t.after(() => clearTimeout(timeout));
  let second = false, earlyId: string | null | undefined;
  const cancels: string[] = [], details: string[] = [], trades: string[] = [];
  h.behavior.placeMode = (venue, body) => venue === 'binance' && body.symbol === KORU_SYMBOL
    && !h.orders.some(o => o.symbol === KORU_SYMBOL)
    ? { fillQty: '0', stayLive: true } : 'fill';
  net.fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (searchParams.get('symbol') === KORU_SYMBOL && pathname.startsWith('/fapi/v1/')) {
      const id = searchParams.get('orderId') ?? '';
      if (init.method === 'DELETE') {
        cancels.push(id);
        // 交易所已经开始撮合原单。撤单到达前的末笔只能通过原号重新核对。
        if (cancels.length === 1 && reply !== 'normal') h.appendFill(h.orders[0], '3', '100.10');
      } else if (cancels.length && pathname.endsWith('/order')) details.push(id);
      else if (cancels.length && pathname.endsWith('/userTrades')) trades.push(id);
    }
    const res = await h.fetch(url, init);
    if (init.method !== 'POST' || !url.includes('/fapi/v1/order')) return res;
    const maker = h.orders[0];
    if (String(init.body).includes('KORUUSDT') && maker.status === 'live') {
      await proceed;
      if (reply === 'different-id') {
        const ack = await res.json() as Record<string, unknown>;
        return Response.json({ ...ack, orderId: '987654321' });
      }
      if (reply === 'rejected') {
        // 单独的 -5022 是允许追价的 Post-Only 拒绝，此处与已核实的活单矛盾。
        return Response.json({ code: -5022, msg: 'Due to the order could not be executed as maker' }, { status: 400 });
      }
      h.appendFill(maker, maker.qty, maker.price);
    } else if (!second && h.orders.filter(o => o.symbol === SKHYNIX_SYMBOL && o.venue === 'binance').length === 2) {
      second = maker.status === 'live';
      earlyId = store.getOrder(maker.clOrdId)?.remoteOrdId;
      release();
    }
    return res;
  };
  const result = await engine.executeOpen({ ...params, previewId: pre.previewId, requestDigest: pre.requestDigest },
    { requestId: 'independent' });
  assert.equal(second, true, result.job.message ?? '');
  assert.equal(earlyId, h.orders[0].ordId);
  return { result, h, store, cancels, details, trades };
}

test('挂单列表先于 KORU 回执时按同任务完整身份识别，海力士可以先完成第二批', async t => {
  const { result, h } = await delayedKoruAck(t, 'normal');
  assert.equal(result.job.status, 'completed', result.job.message ?? '');
  assert.equal(h.orders.length, 12);
  assert.equal(result.state.exposure.balanced, true);
});

for (const reply of ['different-id', 'rejected'] as const) {
  test(`挂单列表先于 KORU 回执，${reply === 'different-id' ? '异号受理' : '迟到拒绝'}时按已证原号撤余，保留末笔与冲突待核`, async t => {
    const { result, h, store, cancels, details, trades } = await delayedKoruAck(t, reply);
    const original = h.orders[0];
    assert.equal(original.symbol, KORU_SYMBOL);
    assert.deepEqual(cancels, [original.ordId]);
    assert.ok(details.length && details.every(id => id === original.ordId));
    assert.ok(trades.length && trades.every(id => id === original.ordId));
    assert.equal(original.status, 'canceled');
    assert.equal(original.filledQty, '3');
    assert.equal(result.job.status, 'attention', result.job.message ?? '');
    const pending = store.listUnresolvedOrders().filter(o => o.symbol === KORU_SYMBOL);
    assert.equal(pending.length, 1);
    const order = pending[0];
    assert.equal(order.clOrdId, original.clOrdId);
    assert.equal(order.remoteOrdId, original.ordId);
    assert.equal(order.status, 'uncertain');
    assert.equal(order.filledQty, '3');
    assert.match(order.lastError ?? '', /冲突|矛盾|不一致/);
    assert.equal(h.placedRequests.filter(r => r.body.symbol === KORU_SYMBOL).length, 1);
    assert.deepEqual(result.job.orders.filter(o => o.symbol === KORU_SYMBOL).map(o => o.clOrdId), [original.clOrdId]);
  });
}

async function pendingMakerFloor(t: TestContext) {
  const f = await fixture(t, 'binance', 'standard', 0);
  const { h, net } = f;
  let afterAck = false, canceled = false, lateZero = false;
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  h.behavior.fillsEmptyWhenFilled = { binance: true };
  net.fetch = async (url, init) => {
    const res = await h.fetch(url, init);
    const maker = h.orders[0];
    if (!maker) return res;
    const path = new URL(url).pathname;
    if (path.endsWith('/openOrders') && maker.status === 'live') {
      const known = f.store.getOrder(maker.clOrdId);
      if (known?.remoteOrdId === maker.ordId && known.acceptedAt != null) {
        afterAck = true;
        const rows = await res.json() as Record<string, unknown>[];
        return Response.json(rows.map(o => o.clientOrderId === maker.clOrdId
          ? { ...o, status: 'PARTIALLY_FILLED', executedQty: '3', avgPrice: maker.price } : o));
      }
    }
    if (path === '/fapi/v1/order' && init.method === 'DELETE') {
      canceled = true;
      return Response.json({ symbol: maker.symbol, orderId: maker.ordId, clientOrderId: maker.clOrdId });
    }
    if (canceled && path === '/fapi/v1/order' && init.method === 'GET') {
      lateZero = maker.status === 'canceled' && maker.filledQty === '0';
    }
    return res;
  };
  const { job } = await (await f.prepare('open')).execute();
  assert.ok(afterAck && canceled && lateZero, job.message ?? '');
  assert.equal(job.status, 'attention', job.message ?? '');
  const evidence = () => {
    const [o] = f.store.listUnresolvedOrders();
    assert.equal(o.clOrdId, h.orders[0].clOrdId);
    assert.equal(o.remoteOrdId, h.orders[0].ordId);
    assert.equal(o.status, 'uncertain');
    assert.equal(o.filledQty, '3');
    assert.equal(o.bookedFilledQty, '0');
    assert.equal(f.engine.stateView().exposure.koruCounterShortShares, '0');
    assert.equal(h.placedRequests.length, 1);
  };
  evidence();
  return { f, evidence };
}

test('受理后挂单列表已见部成 3 股，撤单不带量且详情回退至零，重启仍保留原号及未核成交下界', async t => {
  const { f, evidence } = await pendingMakerFloor(t);
  await f.restart();
  await f.engine.tickAuto();
  evidence();
});

test('四腿同户重存不升版本，旧版本错位只准人工按原号和逐笔复核，不撤余不重发不重复入账', async t => {
  const { f, evidence } = await pendingMakerFloor(t);
  const { h, paths } = f;
  const original = f.engine.stateView().accounts.binance.pendingReviewId;
  assert.ok(original);
  const save = (requestId: string, extra = {}) => f.engine.configureBinanceAccount({
    source: 'dedicated', accountMode: 'standard', apiKey: 'fake-bn-key', apiSecret: 'fake-bn-secret', ...extra,
  }, { requestId });
  await Promise.all([save('same'), save('same')]);
  assert.equal(f.engine.stateView().accounts.binance.pendingReviewId, original);
  await f.restart();
  const review = (requestId: string) => f.engine.reconcile({}, { requestId });
  assert.match((await review('original')).job.message!, /低于已见成交量/);
  evidence();
  const pendingReviewId = f.engine.stateView().accounts.binance.pendingReviewId;
  assert.ok(pendingReviewId);
  const rotate = { apiSecret: 'replacement' };
  await assert.rejects(save('no-confirm', rotate), /确认同户/);
  await assert.rejects(save('old-confirm', { ...rotate, pendingReviewId: original }), /确认同户/);
  h.venues.binance.posMode = 'hedge';
  await assert.rejects(save('mode', { ...rotate, pendingReviewId }), /持仓模式/);
  h.venues.binance.posMode = 'one-way';
  assert.equal(f.engine.stateView().accounts.binance.pendingReviewId, pendingReviewId);
  await save('rotate', { ...rotate, pendingReviewId });
  assert.notEqual(f.engine.stateView().accounts.binance.pendingReviewId, pendingReviewId);
  const first = paths.length;
  await f.restart();
  await f.engine.tickAuto();
  assert.ok(!paths.slice(first).some(s => s === 'GET /fapi/v1/order'));
  const uid = h.venues.binance.uid;
  h.venues.binance.uid = 'different';
  assert.match((await review('other')).job.message!, /UID/);
  h.venues.binance.uid = uid;
  h.behavior.queryMode = () => 'not_found';
  assert.match((await review('missing')).job.message!, /原号查无/);
  h.behavior.queryMode = undefined;
  assert.match((await review('regressed')).job.message!, /低于已见成交量/);
  evidence();
  const maker = h.orders[0];
  maker.status = 'live';
  h.appendFill(maker, '3', maker.price);
  assert.match((await review('working')).job.message!, /仍在簿/);
  maker.status = 'canceled';
  assert.match((await review('unverified')).job.message!, /成交明细/);
  evidence();
  h.behavior.fillsEmptyWhenFilled = {};
  const fetch = f.net.fetch;
  f.net.fetch = async (url, init) => {
    const res = await fetch(url, init);
    if (new URL(url).pathname === '/fapi/v1/userTrades') {
      const path = join(f.dir, EXDIV_BITGET_KORU_ACCOUNTS_FILE);
      const file = JSON.parse(readFileSync(path, 'utf8'));
      file.binance.credentialVersion++;
      file.binance.apiSecret = 'rotated-again';
      writeFileSync(path, JSON.stringify(file));
    }
    return res;
  };
  assert.match((await review('changed')).job.message!, /凭据版本已变化/);
  evidence();
  f.net.fetch = fetch;
  await f.restart();
  const [a, b] = await Promise.all([review('settle'), review('settle')]);
  assert.equal(a.job.id, b.job.id);
  assert.match(a.job.message!, /同户换密钥只读核清原单/);
  assert.equal(a.job.status, 'completed', a.job.message!);
  await f.restart();
  await f.engine.tickAuto();
  await review('again');
  assert.equal(f.store.getOrder(maker.clOrdId)?.binding?.version, 1);
  assert.equal(f.store.getOrder(maker.clOrdId)?.bookedFilledQty, '3');
  assert.equal(f.store.listUnresolvedOrders().length, 0);
  assert.equal(f.engine.stateView().exposure.koruCounterShortShares, '3');
  assert.equal(h.placedRequests.length, 1);
  assert.ok(paths.slice(first).every(p => !p.startsWith('DELETE ') && !p.startsWith('POST ')));
});

test('两侧较低可用保证金收紧偏离上限，不足共同最小量拒绝开仓，零倍数仅执行 KORU', async t => {
  const { engine, h } = await fixture(t, 'binance', 'standard', 1.5);
  await engine.saveConfig({ maxDeviationUsd: 20_000, resumeDeviationUsd: 3000 }, { requestId: 'more' });
  for (const venue of ['binance', 'bitget'] as const) {
    h.venues[venue].availableUsd = 300;
    await engine.refreshMarket({ force: true });
    const pre = await engine.previewOpen({ targetKoruUsd: 1000 });
    assert.equal(pre.ok, true, pre.blockers.join(' '));
    assert.ok(Math.abs(pre.parallel!.effectiveLimitUsd! - 4000) < 1e-6);
    h.venues[venue].availableUsd = 25000;
  }
  await engine.saveConfig({ maxDeviationUsd: 0.1, resumeDeviationUsd: 0 }, { requestId: 'tiny' });
  const invalid = await engine.previewOpen({ targetKoruUsd: 1000 });
  assert.match(invalid.blockers.join(' '), /共同最小/);
  await engine.saveConfig({ hynixRatio: 0 }, { requestId: 'pure' });
  const pre = await engine.previewOpen({ targetKoruUsd: 1000 });
  assert.equal(pre.parallel?.effectiveLimitUsd, null);
  assert.equal(pre.parallel?.deviationUsd, null);
  const result = await engine.executeOpen({ targetKoruUsd: 1000, previewId: pre.previewId, requestDigest: pre.requestDigest },
    { requestId: 'pure-open' });
  assert.equal(result.job.status, 'completed', result.job.message ?? '');
  assert.deepEqual(h.orders.map(o => o.symbol), [KORU_SYMBOL, KORU_SYMBOL]);
});

function binanceControls({ net, h }: Awaited<ReturnType<typeof fixture>>) {
  const controls: Partial<Record<BitgetKoruSymbol, ContractRule['positionControlSide']>> = {};
  net.fetch = async (url, init) => {
    const response = await h.fetch(url, init);
    if (new URL(url).pathname !== '/fapi/v1/exchangeInfo') return response;
    const info = await response.json() as { symbols: { symbol: BitgetKoruSymbol; filters: Record<string, unknown>[] }[] };
    for (const row of info.symbols) {
      const positionControlSide = controls[row.symbol];
      if (positionControlSide) row.filters.push({ filterType: 'POSITION_RISK_CONTROL', positionControlSide });
    }
    return Response.json(info);
  };
  return controls;
}

for (const [maker, mode] of [['binance', 'standard'], ['bitget', 'portfolio-margin']] as const) {
  test(`POSITION_RISK_CONTROL 在 ${maker} 挂单时逐合约拦截币安新增方向，NONE 和反向限制不误拦`, async t => {
    const f = await fixture(t, maker, mode, 1.5);
    const sides = binanceControls(f);
    for (const sym of ALL_SYMBOLS) {
      const restricted = sym === KORU_SYMBOL ? 'SHORT' : 'LONG';
      for (const side of [restricted, 'BOTH', 'NONE', restricted === 'LONG' ? 'SHORT' : 'LONG'] as const) {
        sides[sym] = side;
        await f.engine.refreshMarket({ force: true });
        const pre = await f.engine.previewOpen({ targetKoruUsd: 1001 });
        const blocked = side === restricted || side === 'BOTH';
        assert.equal(pre.ok, !blocked, `${sym} ${side} ${pre.blockers.join('，')}`);
        if (blocked) assert.ok(pre.blockers.some(b => b.includes(sym)), pre.blockers.join('，'));
      }
      sides[sym] = 'NONE';
    }
    assert.equal(f.h.placedRequests.length, 0);
  });

  test(`POSITION_RISK_CONTROL 从 NONE 转为 BOTH，${mode} 三个合约仍可配对只减`, async t => {
    const f = await fixture(t, maker, mode, 1.5);
    const sides = binanceControls(f);
    for (const sym of ALL_SYMBOLS) sides[sym] = 'NONE';
    await f.engine.refreshMarket({ force: true });
    const opened = await (await f.prepare('open')).execute();
    assert.equal(opened.job.status, 'completed', opened.job.message ?? '');
    for (const sym of ALL_SYMBOLS) sides[sym] = 'BOTH';
    await f.engine.refreshMarket({ force: true });
    const closed = await (await f.prepare('close')).execute();
    assert.equal(closed.job.status, 'completed', closed.job.message ?? '');
    assert.equal(closed.job.orders.length, 6);
    assert.ok(closed.job.orders.every(o => o.reduceOnly && o.status === 'filled'));
    assert.deepEqual(f.h.venues.bitget.positions, []);
    assert.deepEqual(f.h.venues.binance.positions, []);
  });

  test(`POSITION_RISK_CONTROL 在 ${maker} 挂单存续时转为 SHORT，立即撤余并禁止追价`, async t => {
    const f = await fixture(t, maker, mode, 0, 3000, 3);
    const sides = binanceControls(f);
    sides[KORU_SYMBOL] = 'NONE';
    await f.engine.refreshMarket({ force: true });
    f.h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
    f.h.behavior.onPlaceHook = () => { sides[KORU_SYMBOL] = 'SHORT'; };
    const events: string[] = [];
    const fetch = f.net.fetch;
    f.net.fetch = async (url, init) => {
      const path = new URL(url);
      if (f.h.orders[0]?.status === 'live' && path.pathname.endsWith('/exchangeInfo')) events.push('refresh');
      if (init.method === 'DELETE' || path.pathname.endsWith('/cancel-order')) {
        const id = init.method === 'DELETE' ? path.searchParams.get('orderId') : JSON.parse(String(init.body)).orderId;
        events.push(`cancel-${id}`);
      }
      return fetch(url, init);
    };
    const { job } = await (await f.prepare('open')).execute();
    assert.match(job.message ?? '', /规格|限制|SHORT/);
    assert.notEqual(job.status, 'completed');
    assert.equal(f.h.placedRequests.length, 1);
    const original = f.h.orders[0];
    assert.equal(events[0], 'refresh');
    assert.deepEqual(events.filter(e => e.startsWith('cancel-')), [`cancel-${original.ordId}`]);
    assert.equal(original.status, 'canceled');
    assert.equal(f.store.listUnresolvedOrders().length, 0);
  });
}

test('Binance MARKET 最低名义按标记价逐批校验，买一达标不能替代标记价', async t => {
  const { h, engine, net } = await fixture(t, 'bitget', 'standard', 0);
  // 0.11 股拆成 0.05 和 0.06 股，首批买一折算为 5 USD，标记价仅为 4.95 USD。
  const params = { targetKoruUsd: 11.1, sliceUsd: 6.1 };
  const book = { bid: '100.00', ask: '100.10', mark: '100' };
  h.behavior.bookPrices = { [KORU_SYMBOL]: book };
  await engine.refreshMarket({ force: true });
  const allowed = await engine.previewOpen(params);
  assert.equal(allowed.ok, true, allowed.blockers.join('，'));
  assert.equal(allowed.totalKoruShares, '0.11');
  assert.equal(allowed.sliceCount, 2);
  book.mark = '99';
  await engine.refreshMarket({ force: true });
  const blocked = await engine.previewOpen(params);
  assert.equal(blocked.ok, false);
  assert.match(blocked.blockers.join('，'), /标记价|名义|最小/);
  net.fetch = async (url, init) => {
    const response = await h.fetch(url, init);
    const path = new URL(url);
    if (path.pathname !== '/fapi/v1/premiumIndex' || path.searchParams.get('symbol') !== KORU_SYMBOL) return response;
    const premium = await response.json() as Record<string, unknown>;
    delete premium.markPrice;
    return Response.json(premium);
  };
  await engine.refreshMarket({ force: true });
  const missing = await engine.previewOpen({ targetKoruUsd: 1001 });
  assert.equal(missing.ok, false);
  assert.match(missing.blockers.join('，'), /标记价/);
  assert.equal(h.placedRequests.length, 0);
});

test('Binance MARKET 最低名义在挂单后因标记价下跌不再满足，保持 Bitget 原单累计后只发增量', async t => {
  const { h, prepare, net, store, engine } = await fixture(t, 'bitget', 'standard', 0, 3000);
  const book = { bid: '100.00', ask: '100.10', mark: '100' };
  h.behavior.bookPrices = { [KORU_SYMBOL]: book };
  await engine.refreshMarket({ force: true });
  const hedges: [string, string, unknown, unknown][] = [];
  h.behavior.placeMode = venue => venue === 'bitget' ? { fillQty: '0.05', stayLive: true } : 'fill';
  h.behavior.onPlaceHook = (venue, body) => {
    if (venue === 'bitget') book.mark = '99';
    if (venue === 'binance') hedges.push([h.orders[0].status, h.orders[0].filledQty, body.type, body.quantity]);
  };
  net.fetch = async (url, init) => {
    const maker = h.orders[0];
    if (maker?.status === 'partially_filled' && new URL(url).pathname.endsWith('/mix/order/detail')) {
      const booked = store.getOrder(maker.clOrdId)?.bookedFilledQty;
      if (booked === '0.05') h.appendFill(maker, '0.01', '100');
      if (booked === '0.06') h.appendFill(maker, '9.94', '100');
    }
    return h.fetch(url, init);
  };
  const { job, state } = await (await prepare('open')).execute();
  assert.equal(job.status, 'completed', job.message ?? '');
  assert.deepEqual(hedges, [['partially_filled', '0.06', 'MARKET', '0.06'], ['filled', '10', 'MARKET', '9.94']]);
  assert.equal(h.placedRequests.length, 3);
  assert.equal(state.exposure.balanced, true);
});

test('Binance MARKET 最低名义在 Bitget 部成后仍不足，撤余核清 0.05 股残腿待核，不上取整', async t => {
  const { h, prepare, engine, store } = await fixture(t, 'bitget', 'portfolio-margin', 0);
  h.behavior.bookPrices = { [KORU_SYMBOL]: { bid: '100.00', ask: '100.10', mark: '99' } };
  await engine.refreshMarket({ force: true });
  h.behavior.placeMode = venue => venue === 'bitget' ? { fillQty: '0.05', stayLive: true } : 'fill';
  const { execute } = await prepare('open');
  const { job, state } = await execute();
  assert.equal(job.status, 'attention', job.message ?? '');
  assert.equal(h.orders[0].status, 'canceled');
  assert.equal(store.getOrder(h.orders[0].clOrdId)?.bookedFilledQty, '0.05');
  assert.equal(state.exposure.koruBitgetLongShares, '0.05');
  assert.equal(state.exposure.koruCounterShortShares, '0');
  assert.match(job.message ?? '', /市价尾差|最小|最低|名义|标记价/);
  assert.equal((await execute()).job.id, job.id);
  assert.equal(h.placedRequests.length, 1);
});

async function pairedPosition(t: TestContext) {
  const f = await fixture(t, 'binance', 'standard', 1.5);
  const { engine, h } = f;
  await engine.saveConfig({ maxDeviationUsd: 2500, resumeDeviationUsd: 500 }, { requestId: 'set-limit' });
  const params = { targetKoruUsd: 2250 };
  const pre = await engine.previewOpen(params);
  assert.equal(pre.ok, true, pre.blockers.join('，'));
  const opened = await engine.executeOpen({ ...params, previewId: pre.previewId, requestDigest: pre.requestDigest },
    { requestId: 'seed-paired' });
  assert.equal(opened.job.status, 'completed', opened.job.message ?? '');
  assert.equal(opened.state.exposure.balanced, true);
  assert.equal(h.orders.length, 6);
  assert.ok(ALL_SYMBOLS.every(sym => h.orders.some(o => o.symbol === sym && o.venue === 'binance' && o.status === 'filled')));
  return f;
}

test('2250 USD 配平后任一侧或双侧可用保证金为零，禁止新增，配对只减沿用配置偏离上限', async t => {
  const { h, engine } = await pairedPosition(t);
  for (const [bg, bn] of [[0, 35000], [25000, 0], [0, 0]]) {
    h.venues.bitget.availableUsd = bg;
    h.venues.binance.availableUsd = bn;
    await engine.refreshMarket({ force: true });
    const add = await engine.previewOpen({ targetKoruUsd: 2250 });
    assert.equal(add.ok, false);
    assert.match(add.blockers.join('，'), /保证金|偏离上限|共同最小/);
    const close = await engine.previewClose({ fullClose: true });
    assert.equal(close.ok, true, close.blockers.join('，'));
    assert.equal(close.parallel?.effectiveLimitUsd, 2500);
    assert.equal(close.legs.length, 6);
    assert.ok(close.legs.every(l => l.reduceOnly));
    assert.equal(h.placedRequests.length, 6);
    if (bg || bn) continue;
    const result = await engine.executeClose({ fullClose: true, previewId: close.previewId, requestDigest: close.requestDigest },
      { requestId: 'reduce-without-margin' });
    assert.equal(result.job.status, 'completed', result.job.message ?? '');
    assert.equal(result.job.parallel?.effectiveLimitUsd, 2500);
    assert.ok(result.job.orders.every(o => o.reduceOnly && o.status === 'filled'));
    assert.deepEqual(h.venues.bitget.positions, []);
    assert.deepEqual(h.venues.binance.positions, []);
  }
});

test('零倍数不忽略已有护盾，明确要求恢复正倍数，恢复后按偏离上限分量只减', async t => {
  const { h, engine } = await pairedPosition(t);
  const limit = 1200;
  await engine.saveConfig({ hynixRatio: 0, maxDeviationUsd: limit, resumeDeviationUsd: 500 }, { requestId: 'zero-with-shield' });
  const blocked = await engine.previewClose({ fullClose: true });
  assert.equal(blocked.ok, false);
  const message = blocked.blockers.join('，');
  assert.match(message, /护盾|海力士/);
  assert.match(message, /恢复|设置|设为|调整|调回|改为/);
  assert.match(message, /倍数/);
  assert.match(message, /正数|正.{0,4}倍数|大于\s*0|非零|>\s*0/);
  assert.equal(h.placedRequests.length, 6);

  await engine.saveConfig({ hynixRatio: 1.5 }, { requestId: 'restore-ratio' });
  const pre = await engine.previewClose({ fullClose: true });
  assert.equal(pre.ok, true, pre.blockers.join('，'));
  assert.equal(pre.parallel?.effectiveLimitUsd, limit);
  // 替身逐单即时实成，按每笔 Binance 挂单发送前的实际剩余仓推算该笔满成后的偏离。
  const worst: number[] = [];
  h.behavior.onPlaceHook = (venue, body) => {
    if (venue !== 'binance') return;
    const positions = h.venues.binance.positions!;
    const value = positions.reduce((d, p) => d - Number(p.signedQty) * Number(p.markPx) / (p.symbol === KORU_SYMBOL ? 1 : 1.5), 0);
    const mark = positions.find(p => p.symbol === body.symbol)?.markPx;
    const change = Number(body.quantity) * Number(mark) * (body.symbol === KORU_SYMBOL ? -1 : 1 / 1.5);
    worst.push(Math.abs(value + change));
  };
  const result = await engine.executeClose({ fullClose: true, previewId: pre.previewId, requestDigest: pre.requestDigest },
    { requestId: 'close-with-restored-ratio' });
  assert.equal(result.job.status, 'completed', result.job.message ?? '');
  assert.equal(result.job.parallel?.effectiveLimitUsd, limit);
  assert.ok(worst.length > 3 && worst.every(d => d <= limit + 1e-8), JSON.stringify(worst));
  assert.ok(result.job.orders.every(o => o.reduceOnly));
  assert.deepEqual(h.venues.bitget.positions, []);
  assert.deepEqual(h.venues.binance.positions, []);
});

test('挂单已受理但首次写盘失败时按客户号撤余，保留意图与全局锁停', async t => {
  const { prepare, h, store } = await fixture(t, 'binance', 'standard', 0);
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  const persist = store.recordOrderProgress;
  let failOnce = true;
  store.recordOrderProgress = (...args) => {
    if (failOnce) { failOnce = false; throw new Error('模拟写盘失败'); }
    persist(...args);
  };
  const result = await (await prepare('open')).execute();
  assert.equal(result.state.ledgerBlocked, true);
  assert.equal(result.job.status, 'attention');
  assert.equal(h.orders.length, 1);
  assert.equal(h.orders[0].status, 'canceled');
  assert.equal(store.listUnresolvedOrders()[0].clOrdId, h.orders[0].clOrdId);
});

test('拒单先到、追价核仓才看见同一张真实挂单时，按原号查撤核余并保留冲突，不挂第二张', async t => {
  const f = await fixture(t, 'binance', 'standard', 0, 20, 3);
  const { h, engine, net, store } = f;
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  let rejects = 0;
  const cancels: string[] = [];
  net.fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const response = await h.fetch(url, init);
    if (pathname === '/fapi/v1/order') {
      if (init.method === 'POST' && rejects++ === 0) return Response.json({ code: -5022, msg: 'post only rejected' }, { status: 400 });
      if (init.method === 'DELETE') cancels.push(searchParams.get('orderId') ?? '');
    }
    return response;
  };
  const input = { targetKoruUsd: 2500, sliceUsd: 5000 };
  const pre = await engine.previewOpen(input);
  assert.equal(pre.ok, true, pre.blockers.join());
  const { job } = await engine.executeOpen({ ...input, previewId: pre.previewId, requestDigest: pre.requestDigest },
    { requestId: 'reject-before-live' });
  assert.equal(h.orders.length, 1, job.message ?? '');
  assert.equal(rejects, 1);
  const original = h.orders[0];
  assert.equal(original.status, 'canceled', job.message ?? '');
  assert.deepEqual(cancels, [original.ordId]);
  assert.equal(job.status, 'attention');
  const [pending] = store.listUnresolvedOrders();
  assert.equal(pending.remoteOrdId, original.ordId);
  assert.equal(pending.clOrdId, original.clOrdId);
  assert.equal(pending.status, 'uncertain');
  assert.match(pending.lastError ?? '', /冲突/);
  await f.restart();
  await f.engine.tickAuto();
  assert.equal(f.store.listUnresolvedOrders().length, 1);
  assert.equal(h.placedRequests.length, 1);
  assert.equal(cancels.length, 1);
});

test('海力士 L234 才出现已拒 KORU 原单，仅查撤一次且入账最后 3 股，冲突仍待核', async t => {
  const f = await fixture(t, 'binance', 'standard', 1.5, 500, 3);
  const { h, net, store } = f;
  h.behavior.placeMode = (venue, b) => venue === 'binance' && b.symbol === KORU_SYMBOL ? { fillQty: '0', stayLive: true } : 'fill';
  let exposed = false;
  const cancels: string[] = [];
  net.fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const original = h.orders.find(o => o.symbol === KORU_SYMBOL);
    if (original && pathname === '/fapi/v1/order' && init.method === 'DELETE') {
      cancels.push(searchParams.get('orderId') ?? '');
      h.appendFill(original, '3', original.price);
    }
    const res = await h.fetch(url, init);
    if (pathname === '/fapi/v1/order' && init.method === 'POST' && new URLSearchParams(String(init.body)).get('symbol') === KORU_SYMBOL) {
      return Response.json({ code: -5022, msg: 'post only rejected' }, { status: 400 });
    }
    if (original && pathname.endsWith('/openOrders')) {
      // 海力士对冲已经完成，BN 原单终态已入账且 L234 屏障仍在。
      const hedge = h.orders.find(o => o.venue === 'bitget' && o.symbol !== KORU_SYMBOL);
      const lead = h.orders.find(o => o.venue === 'binance' && o.symbol !== KORU_SYMBOL);
      if (!exposed && hedge && lead && store.getOrder(hedge.clOrdId)?.status === 'filled'
        && store.getOrder(original.clOrdId)?.status === 'rejected'
        && store.getAccountPosition('binance', h.venues.binance.uid)?.settledOrderBarriers[lead.clOrdId]) {
        exposed = true;
        return res;
      }
      return Response.json([]);
    }
    return res;
  };
  const { job, state } = await (await f.prepare('open')).execute();
  const [maker, extra] = h.orders.filter(o => o.symbol === KORU_SYMBOL);
  assert.equal(exposed, true, job.message ?? '');
  assert.equal(extra, undefined);
  assert.deepEqual(cancels, [maker.ordId]);
  assert.equal(maker.status, 'canceled');
  assert.equal(job.status, 'attention');
  const o = store.getOrder(maker.clOrdId)!;
  assert.equal(o.status, 'uncertain');
  assert.equal(o.bookedFilledQty, '3');
  assert.equal(state.exposure.koruCounterShortShares, '3');
  assert.match(o.receiptConflict ?? '', /冲突/);
});

test('拒单后挂单列表仅客户号相同而数量不符，不按客户号撤余或继续追价', async t => {
  const { h, net, prepare, paths } = await fixture(t, 'binance', 'standard', 0, 0, 3);
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  net.fetch = async (url, init) => {
    const { pathname } = new URL(url);
    const res = await h.fetch(url, init);
    if (pathname === '/fapi/v1/order' && init.method === 'POST') {
      return Response.json({ code: -5022, msg: 'post only rejected' }, { status: 400 });
    }
    if (pathname.endsWith('/openOrders') && h.orders.length) {
      const rows = await res.json() as Record<string, unknown>[];
      return Response.json(rows.map(o => ({ ...o, origQty: '20' })));
    }
    return res;
  };
  const { job } = await (await prepare('open')).execute();
  assert.notEqual(job.status, 'completed');
  assert.equal(h.orders.length, 1);
  assert.equal(h.orders[0].status, 'live');
  assert.equal(paths.includes('DELETE /fapi/v1/order'), false);
});

test('导入 UTA 的凭据版本或密钥在预览后变化，旧预览零发单', async t => {
  const f = await fixture(t, 'bitget', 'standard', 0, 0, 1, true);
  for (const change of [
    () => { f.access.account.credentialVersion++; },
    () => { f.access.account.passphrase += '-changed'; },
  ]) {
    const { execute } = await f.prepare('open');
    change();
    await assert.rejects(execute, { code: 'preview_stale' });
    assert.match((await f.engine.previewOpen({ targetKoruUsd: 1001 })).blockers.join(), /快照过期|缓存陈旧/);
    await f.engine.refreshMarket({ force: true });
    assert.equal(f.h.orders.length, 0);
  }
});

test('BN 成交后 UTA 同 UID 凭据版本变化，停增且不以新凭据发出对冲', async t => {
  const f = await fixture(t, 'binance', 'standard', 0, 0, 1, true);
  f.net.fetch = async (url, init) => {
    const res = await f.h.fetch(url, init);
    if (new URL(url).pathname === '/fapi/v1/order' && init.method === 'POST') f.access.account.credentialVersion++;
    return res;
  };
  const { job, state } = await (await f.prepare('open')).execute();
  assert.equal(job.status, 'attention', job.message ?? '');
  assert.match(job.message ?? '', /L207/);
  assert.deepEqual(f.h.orders.map(o => o.venue), ['binance']);
  assert.equal(state.exposure.koruCounterShortShares, '10');
});

test('UTA 挂单后凭据版本不符禁撤，重启无凭据或失租保留接管，恢复原身份才查撤一次', async t => {
  const f = await fixture(t, 'bitget', 'standard', 0, 0, 1, true);
  f.h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  f.net.fetch = async (url, init) => {
    if (new URL(url).pathname === '/api/v3/account/financial-records') {
      return Response.json({ code: '00000', data: { list: [] } });
    }
    const res = await f.h.fetch(url, init);
    if (new URL(url).pathname === '/api/v3/trade/place-order') f.access.account.credentialVersion = 2;
    return res;
  };
  const { job } = await (await f.prepare('open')).execute();
  const [original] = f.h.orders;
  const assertPending = () => {
    assert.equal(f.h.orders.length, 1);
    assert.equal(f.h.placedRequests.length, 1);
    assert.equal(original.status, 'live');
    assert.equal(f.paths.includes('POST /api/v3/trade/cancel-order'), false);
    assert.equal(f.store.listUnresolvedOrders()[0]?.clOrdId, original.clOrdId);
    assert.ok(f.engine.l205Claims().some(c => c.uid === f.access.account.uid && c.inFlight && c.attention));
  };
  assert.equal(job.status, 'attention', job.message ?? '');
  assertPending();
  f.access.available = false;
  await f.restart();
  f.paths.length = 0;
  const monitor = async () => {
    await f.engine.tickAuto();
    assertPending();
    const view = f.engine.stateView();
    assert.equal(view.market.refreshedAt, f.h.now());
    assert.equal(view.market.stale, false);
    assert.equal(view.accounts.binance.updatedAt, f.h.now());
    assert.equal(view.desk?.history.at(-1)?.t, f.h.now());
    assert.equal(f.paths.includes('GET /api/v3/trade/order-info'), false);
    return view.desk?.statement;
  };
  const snap = Date.parse('2026-12-29T05:00:00+08:00');
  f.h.setNow(snap - 3_610_000);
  assert.equal(await monitor(), null);
  // 另一版本同 UID 可读流水但不授权接管原单，连续两轮保持行情、可用账户和风险监测。
  f.access.available = true;
  for (let i = 0; i < 2; i++) {
    f.h.advance(65_000);
    const bill = await monitor();
    assert.equal(bill?.checked, f.h.now());
    assert.equal(bill?.funding, 0);
  }
  assert.ok(f.alerts.some(msg => msg.includes('距离快照不足 60 分钟')));
  // 尚未到下一次流水刷新时失去原户，旧账单立即失效，不能跳过同轮独立告警。
  f.access.available = false;
  f.h.behavior.fundingRateOverride = { 'bitget:KORUUSDT': { rate: 0.0001, intervalHours: 4 } };
  f.h.advance(10_000);
  assert.equal(await monitor(), null);
  assert.ok(f.alerts.some(msg => msg.includes('周期变更')));
  f.h.setNow(snap - 290_000);
  assert.equal(await monitor(), null);
  assert.ok(f.alerts.some(msg => msg.includes('距离快照不足 5 分钟')));
  // 即使离开流水窗口再重启，也不能从磁盘复活已失效的旧账单。
  f.h.setNow(snap + 86_410_000);
  await f.restart();
  await f.engine.tickAuto();
  assertPending();
  assert.equal(f.engine.stateView().desk?.statement, null);
  f.access.available = true;
  f.h.advance(10_000);
  await monitor();
  f.access.account.credentialVersion = 1;
  f.access.writer = false;
  const prior = f.engine.stateView().market.refreshedAt;
  f.h.advance(10_000);
  await assert.rejects(() => f.engine.tickAuto(), /writer lost/);
  assert.equal(f.engine.stateView().market.refreshedAt, prior);
  assertPending();
  f.access.writer = true;
  await f.engine.tickAuto();
  await f.engine.tickAuto();
  assert.equal(f.h.orders.length, 1);
  assert.equal(original.status, 'canceled');
  assert.equal(f.paths.filter(p => p === 'POST /api/v3/trade/cancel-order').length, 1);
  assert.equal(f.store.getOrder(original.clOrdId)?.bookedFilledQty, '0');
});

test('UTA 发单后首次写盘失败，兜底按客户号查到异主时记冲突且不撤', async t => {
  const f = await fixture(t, 'bitget', 'standard', 0, 0, 1, true);
  f.h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  f.h.behavior.queryMismatchClOrdId = { bitget: true };
  const persist = f.store.recordOrderProgress;
  f.store.recordOrderProgress = () => {
    f.store.recordOrderProgress = persist;
    throw new Error('模拟写盘失败');
  };
  const { job, state } = await (await f.prepare('open')).execute();
  assert.equal(state.ledgerBlocked, true);
  assert.equal(job.status, 'attention');
  assert.equal(f.h.orders.length, 1);
  assert.equal(f.h.orders[0].status, 'live');
  assert.equal(f.store.getOrder(f.h.orders[0].clOrdId)?.ownerConflict, true);
  assert.ok(f.paths.includes('GET /api/v3/trade/order-info'));
  assert.equal(f.paths.includes('POST /api/v3/trade/cancel-order'), false);
});

test('人工核单时首笔 L234 看见另一未决原单部成，下笔详情报零不能覆盖刚保存的下界', async t => {
  const f = await fixture(t, 'binance', 'standard', 1.5);
  const { h, net, store } = f;
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  h.behavior.queryMode = () => 'error_500';
  net.fetch = async (url, init) => {
    if (init.method === 'DELETE') throw new Error('模拟撤单请求中断');
    return h.fetch(url, init);
  };
  await (await f.prepare('open')).execute();
  const orders = store.listUnresolvedOrders();
  assert.equal(orders.length, 2);
  const second = orders[1]!;
  h.behavior.queryMode = undefined;
  let exposed = false;
  net.fetch = async (url, init) => {
    const res = await h.fetch(url, init);
    if (new URL(url).pathname.endsWith('/openOrders') && !exposed) {
      const rows = await res.json() as Record<string, unknown>[];
      exposed = rows.some(o => o.clientOrderId === second.clOrdId);
      return Response.json(rows.map(o => o.clientOrderId === second.clOrdId
        ? { ...o, status: 'PARTIALLY_FILLED', executedQty: '3', avgPrice: second.price } : o));
    }
    return res;
  };
  const result = await f.engine.reconcile({}, { requestId: 'manual-review-two' });
  assert.ok(exposed);
  const persisted = store.getOrder(second.clOrdId)!;
  assert.equal(persisted.filledQty, '3');
  assert.equal(persisted.bookedFilledQty, '0');
  assert.equal(persisted.status, 'uncertain');
  assert.equal(result.job.status, 'attention');
});

test('重启接管时首笔 L234 才收到另一合约已拒挂单，持锁查撤同任务原单且不补发', async t => {
  const f = await fixture(t, 'binance', 'standard', 1.5);
  const { h, net } = f;
  h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  h.behavior.queryMode = () => 'error_500';
  net.fetch = async (url, init) => {
    if (init.method === 'DELETE') throw new Error('模拟撤单请求中断');
    const res = await h.fetch(url, init);
    const { pathname } = new URL(url);
    if (pathname.endsWith('/openOrders')) return Response.json([]);
    if (pathname === '/fapi/v1/order' && init.method === 'POST' && new URLSearchParams(String(init.body)).get('symbol') === KORU_SYMBOL) {
      await new Promise(resolve => setTimeout(resolve, 20));
      return Response.json({ code: -5022, msg: 'post only rejected' }, { status: 400 });
    }
    return res;
  };
  const result = await (await f.prepare('open')).execute();
  const lead = h.orders.find(o => o.symbol === KORU_SYMBOL)!;
  assert.equal(result.job.status, 'attention');
  assert.equal(f.store.listUnresolvedOrders().length, 1);
  assert.equal(f.store.getOrder(lead.clOrdId)?.status, 'rejected');
  await f.restart();
  h.behavior.queryMode = undefined;
  net.fetch = h.fetch;
  await f.engine.tickAuto();
  assert.equal(h.orders.length, 2);
  assert.ok(h.orders.every(o => o.status === 'canceled'));
  const pending = f.store.listUnresolvedOrders();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].clOrdId, lead.clOrdId);
  assert.match(pending[0].receiptConflict ?? '', /冲突/);
});

for (const maker of ['bitget', 'binance'] as const) {
  test('#291 ' + maker + ' 挂单，零仓按经典合约实际杠杆、账户上限和整组复查拦截首单', async t => {
    const { h, net, engine, prepare } = await fixture(t, maker, 'standard', 0);
    const bn = h.venues.binance;
    h.behavior.balanceMmOverride = { binance: '0', bitget: '0' };
    bn.availableUsd = 100;
    bn.classicLeverage = 5;
    const preview = async () => {
      await engine.refreshMarket({ force: true });
      return engine.previewOpen({ targetKoruUsd: 1001 });
    };
    const originalFetch = net.fetch;
    let reads = 0;
    net.fetch = async (url, init) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/leverageBracket')) {
        return Response.json([{ symbol: u.searchParams.get('symbol'),
          brackets: [{ notionalCap: 200000, initialLeverage: 20, maintMarginRatio: 0.01 }] }]);
      }
      if (u.pathname.endsWith('/symbolConfig')) reads++;
      return originalFetch(url, init);
    };
    const denied = await preview();
    assert.match(denied.blockers.join(), /binance.*可用保证金不足，新增 IM 约 \$20[01]/);
    assert.ok(denied.projectedRisk.counterImUsd >= 200);
    const { capitalPlan, plan } = engine.previewPlan!({ targetUsd: 1001 });
    assert.equal(capitalPlan.legsBreakdown.find(l => l.venue === 'binance')?.maxLeverage, 5);
    assert.ok((plan.maximumInput ?? 0) < 1001);
    bn.classicLeverage = 20;
    assert.ok((await preview()).ok);
    const stale = await prepare('open');
    bn.classicLeverage = 5;
    await assert.rejects(stale.execute, /保证金不足/);
    bn.classicLeverage = 20;
    bn.maxNotionalValue = 900;
    assert.match((await preview()).blockers.join(), /当前杠杆可开上限 900 USD/);
    bn.maxNotionalValue = 200000;
    await preview();
    const first = await prepare('open');
    const wrapped = net.fetch;
    reads = 0;
    net.fetch = async (url, init) => {
      if (new URL(url).pathname.endsWith('/symbolConfig') && reads === 1) bn.classicLeverage = 5;
      return wrapped(url, init);
    };
    const failed = await first.execute();
    assert.match(failed.job.message ?? '', /保证金不足/);
    assert.equal(h.placedRequests.length, 0);
    net.fetch = wrapped;
    bn.availableUsd = 300;
    await preview();
    const opened = await (await prepare('open')).execute();
    assert.equal(opened.job.status, 'completed', opened.job.message ?? '');
    assert.equal(h.orders.length, 2);
    bn.maxNotionalValue = 1500;
    assert.match((await preview()).blockers.join(), /当前杠杆可开上限 1500 USD/);
    bn.availableUsd = 0;
    net.fetch = async (url, init) => new URL(url).pathname.endsWith('/symbolConfig')
      ? Response.json({ code: -1001 }, { status: 500 }) : wrapped(url, init);
    assert.match((await preview()).blockers.join(), /binance.*杠杆或分档未核实/);
    const closed = await (await prepare('close')).execute();
    assert.equal(closed.job.status, 'completed', closed.job.message ?? '');
    assert.ok(closed.job.orders.every(o => o.reduceOnly));
  });
}

test('#291 Bitget 经典杠杆不可读、逐仓、档位缺失和已过期快照不授权增仓', async t => {
  const { h, net, engine } = await fixture(t, 'binance', 'standard', 0);
  const bg = h.venues.bitget;
  bg.availableUsd = 100;
  bg.classicLeverage = 5;
  const check = async (expected: RegExp) => {
    await engine.refreshMarket({ force: true });
    const p = await engine.previewOpen({ targetKoruUsd: 1001 });
    assert.equal(p.ok, false);
    assert.match(p.blockers.join(), expected);
  };
  await check(/bitget.*可用保证金不足/);
  bg.classicLeverage = 0;
  await check(/杠杆或分档未核实/);
  bg.classicLeverage = 50;
  bg.marginMode = 'isolated';
  await check(/杠杆或分档未核实/);
  bg.marginMode = 'cross';
  h.behavior.tiersUnavailable = { bitget: true };
  await check(/杠杆或分档未核实/);
  h.behavior.tiersUnavailable = {};
  net.fetch = async (url, init) => new URL(url).pathname.endsWith('/symbolConfig')
    ? Response.json([{ symbol: KORU_SYMBOL, leverage: 20, marginType: 'CROSSED' }]) : h.fetch(url, init);
  await check(/binance.*杠杆或分档未核实/);
  net.fetch = h.fetch;
  await engine.refreshMarket({ force: true });
  h.advance(60_000);
  assert.match((await engine.previewOpen({ targetKoruUsd: 1001 })).blockers.join(), /快照过期|缓存陈旧/);
  assert.equal(h.orders.length, 0);
});

test('#291 挂单实成后对冲账户降杠杆，保留原号和已记成交，禁止增发市价', async t => {
  const { h, prepare, store } = await fixture(t, 'bitget', 'standard', 0);
  h.venues.binance.availableUsd = 100;
  h.behavior.onPlaceHook = venue => {
    if (venue === 'bitget') h.venues.binance.classicLeverage = 5;
  };
  const { job } = await (await prepare('open')).execute();
  assert.equal(job.status, 'attention');
  assert.match(job.message ?? '', /保证金不足/);
  assert.equal(h.placedRequests.length, 1);
  assert.equal(store.getOrder(h.orders[0].clOrdId)?.bookedFilledQty, '10');
});

test('#290 核单首次 SQLite 写入失败后同一进程按原请求重试，多户持仓与只减不受遗留锁阻塞', async t => {
  const { h, engine, prepare, store } = await fixture(t, 'bitget', 'standard', 0);
  assert.equal((await (await prepare('open')).execute()).job.status, 'completed');
  const positions = store.listAccountPositions();
  assert.equal(positions.length, 2);
  for (const p of positions) store.saveAccountPosition({ ...p, status: 'attention', attentionReason: '待核' });
  const before = store.listAccountPositions();
  const orders = h.orders.map(o => store.getOrder(o.clOrdId));
  const retry = () => engine.reconcile({}, { requestId: 'same-reconcile' });
  store.db.exec("CREATE TRIGGER fail_rec BEFORE INSERT ON jobs WHEN NEW.action='reconcile' BEGIN SELECT RAISE(ABORT,'reconcile-write-failed'); END");
  const attempts = await Promise.allSettled([retry(), retry()]);
  for (const result of attempts) {
    assert.equal(result.status, 'rejected');
    assert.match(String(result.reason), /reconcile-write-failed/);
  }
  assert.deepEqual(store.listAccountPositions(), before);
  assert.deepEqual(h.orders.map(o => store.getOrder(o.clOrdId)), orders);
  assert.equal(store.listJobs().filter(j => j.action === 'reconcile').length, 0);
  store.db.exec('DROP TRIGGER fail_rec');
  const [one, two] = await Promise.all([retry(), retry()]);
  assert.equal(one.job.status, 'completed', one.job.message ?? '');
  assert.equal(one.job.id, two.job.id);
  assert.equal((await retry()).job.id, one.job.id);
  assert.equal(store.listJobs().filter(j => j.action === 'reconcile').length, 1);
  assert.equal(h.placedRequests.length, 2);
  const result = await (await prepare('close')).execute();
  assert.equal(result.job.status, 'completed', result.job.message ?? '');
  assert.equal(h.placedRequests.length, 4);
  assert.ok(result.job.orders.every(o => o.reduceOnly));
});

test('#291 经典账户挂单被拒后降杠杆，不按旧预算追价', async t => {
  const { h, prepare } = await fixture(t, 'binance', 'standard', 0, 0, 2);
  h.venues.binance.availableUsd = 100;
  h.behavior.placeMode = () => {
    h.venues.binance.classicLeverage = 5;
    return 'post_only_reject';
  };
  const { job } = await (await prepare('open')).execute();
  assert.match(job.message ?? '', /保证金不足/);
  assert.equal(h.placedRequests.length, 1);
});

test('#291 经典账户从已有仓位跨档，低杠杆通过，高杠杆或断档禁止增仓', async t => {
  const { h, net, engine, prepare } = await fixture(t, 'binance', 'standard', 0);
  const initial = await (await prepare('open')).execute();
  assert.equal(initial.job.status, 'completed');
  let floor = 1500;
  net.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/leverageBracket')) return Response.json([{ symbol: u.searchParams.get('symbol'), brackets: [
      { notionalCap: 1500, notionalFloor: 0, initialLeverage: 20, maintMarginRatio: 0.01 },
      { notionalCap: 2500, notionalFloor: floor, initialLeverage: 5, maintMarginRatio: 0.05 },
    ] }]);
    return h.fetch(url, init);
  };
  await engine.refreshMarket({ force: true });
  const blocked = await engine.previewOpen({ targetKoruUsd: 1001 });
  assert.match(blocked.blockers.join(), /当前杠杆可开上限 1500 USD/);
  h.venues.binance.classicLeverage = 5;
  await engine.refreshMarket({ force: true });
  const permitted = await prepare('open');
  assert.ok(permitted.pre.projectedRisk.counterImUsd >= 400);
  floor = 1800;
  await engine.refreshMarket({ force: true });
  const gap = await engine.previewOpen({ targetKoruUsd: 1001 });
  assert.match(gap.blockers.join(), /杠杆或分档未核实/);
  assert.equal(h.placedRequests.length, 2);
});

test('#290 交接构造任务读取配置失败后仍可重试，锁随本次操作释放', async t => {
  const { store, engine, h } = await fixture(t, 'binance', 'standard', 0);
  const handoff = () => engine.handoff({ mode: 'flat_confirm' }, { requestId: 'handoff-init' });
  const original = store.getConfig;
  store.getConfig = () => { throw new Error('startup read failed'); };
  try { await assert.rejects(handoff, /startup read failed/); }
  finally { store.getConfig = original; }
  assert.equal((await handoff()).job.status, 'completed');
  assert.equal(h.placedRequests.length, 0);
});

test('#291 经典私有档位在预览后失效或追价前不可读，不能沿用旧档位', async t => {
  const { h, engine, prepare } = await fixture(t, 'binance', 'standard', 0, 0, 2);
  const first = await prepare('open');
  h.behavior.tiersUnavailable = { binance: true };
  await assert.rejects(first.execute, /binance.*杠杆或分档未核实/);
  assert.equal(h.placedRequests.length, 0);
  h.behavior.tiersUnavailable = {};
  await engine.refreshMarket({ force: true });
  h.behavior.placeMode = () => {
    h.behavior.tiersUnavailable = { binance: true };
    return 'post_only_reject';
  };
  const { job } = await (await prepare('open')).execute();
  assert.match(job.message ?? '', /binance.*杠杆或分档未核实/);
  assert.equal(h.placedRequests.length, 1);
});

test('#291 实仓逐仓反证逐合约阻断两所经典全仓增仓，仍允许只减', async t => {
  const { h, engine, prepare } = await fixture(t, 'bitget', 'standard', 0);
  assert.equal((await (await prepare('open')).execute()).job.status, 'completed');
  for (const venue of ['bitget', 'binance'] as const) {
    const pos = h.venues[venue].positions![0];
    pos.marginMode = 'isolated';
    await engine.refreshMarket({ force: true });
    const p = await engine.previewOpen({ targetKoruUsd: 1001 });
    assert.equal(p.ok, false);
    assert.match(p.blockers.join(), new RegExp(venue + '.*杠杆或分档未核实'));
    pos.marginMode = 'cross';
  }
  h.behavior.tiersUnavailable = { binance: true };
  await engine.refreshMarket({ force: true });
  const close = await (await prepare('close')).execute();
  assert.equal(close.job.status, 'completed', close.job.message ?? '');
  assert.ok(close.job.orders.every(o => o.reduceOnly));
});

test('#291 两组实成后同账户并发市价共用一笔可用保证金，未回执的先占用', async t => {
  const { h, prepare, net, store } = await fixture(t, 'bitget', 'standard', 1.5);
  const bn = h.venues.binance;
  bn.availableUsd = 250;
  h.behavior.onPlaceHook = venue => { if (venue === 'bitget') bn.classicLeverage = 5; };
  let attempts = 0;
  net.fetch = async (url, init) => {
    if (new URL(url).pathname === '/fapi/v1/order' && init.method === 'POST') {
      attempts++;
      if (attempts === 1) await new Promise(resolve => setTimeout(resolve, 100));
    }
    return h.fetch(url, init);
  };
  const { job } = await (await prepare('open')).execute();
  assert.equal(attempts, 1);
  assert.equal(job.status, 'attention');
  assert.match(job.message ?? '', /保证金不足/);
  assert.equal(h.orders.filter(o => o.venue === 'bitget').length, 2);
  for (const o of h.orders) {
    assert.ok(Number(o.filledQty) > 0);
    assert.equal(store.getOrder(o.clOrdId)?.bookedFilledQty, o.filledQty);
  }
});

for (const [refreshed, drop, improve] of [[false, false], [true, false], [true, true], [true, true, true]]) test(improve
  ? '#291 余额仍滞后时杠杆从 5 升至 10，不释放前笔已占用的额度'
  : drop
  ? '#291 首轮 520 后实成时可用额降到 250，下一次读取仍为 250 不能重新授权'
  : refreshed ? '#291 首组独立核仓读到新实仓和未扣减的旧余额，任务累计额度不重置'
  : '#291 读取余额后首笔市价已入账，第二组临发前仍扣除本轮新增占用', async t => {
  const { h, prepare, net, store } = await fixture(t, 'bitget', 'standard', 1.5);
  const bn = h.venues.binance;
  bn.availableUsd = drop ? 520 : 250;
  h.behavior.onPlaceHook = venue => {
    if (venue === 'bitget') { bn.classicLeverage = 5; bn.availableUsd = 250; }
  };
  let seen = false, readAfterFill = false;
  net.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/fapi/v3/account' && bn.positions?.some(p => p.symbol === KORU_SYMBOL)) readAfterFill = true;
    if (improve && u.pathname.endsWith('/symbolConfig') && bn.positions?.some(p => p.symbol === KORU_SYMBOL)) {
      bn.classicLeverage = 10;
    }
    // 先让两组共享同轮余额，再延迟首组入账后的独立核仓，第二组只持有入账前的余额。
    if (!refreshed && u.pathname.endsWith('/symbolConfig') && h.orders.some(o => o.venue === 'binance'
      && store.getOrder(o.clOrdId)?.bookedFilledQty === '10')) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (bn.classicLeverage === 5 && u.pathname === '/fapi/v1/depth' && u.searchParams.get('symbol') === SKHYNIX_SYMBOL) {
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        const first = h.orders.find(o => o.venue === 'binance' && o.symbol === KORU_SYMBOL);
        if (first && store.getOrder(first.clOrdId)?.bookedFilledQty === '10') { seen = true; break; }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      if (refreshed) await new Promise(resolve => setTimeout(resolve, 100));
    }
    return h.fetch(url, init);
  };
  const { job } = await (await prepare('open')).execute();
  assert.ok(seen);
  if (refreshed) assert.ok(readAfterFill);
  if (improve) assert.equal(bn.classicLeverage, 10);
  assert.equal(job.status, 'attention');
  assert.match(job.message ?? '', /保证金不足/);
  assert.equal(h.orders.filter(o => o.venue === 'binance').length, 1);
  assert.equal(h.orders.filter(o => o.venue === 'bitget').length, 2);
});

test('#291 正常扣减后不向最新余额重复收取已成交费用，存量归属和外仓不占任务新增额度', async t => {
  const { h, prepare, engine } = await fixture(t, 'bitget', 'standard', 1.5);
  const bn = h.venues.binance;
  assert.equal((await (await prepare('open')).execute()).job.status, 'completed');
  const existing = bn.positions!.find(p => p.symbol === KORU_SYMBOL)!;
  assert.equal(existing.signedQty, '-10');
  existing.signedQty = '-15';
  bn.classicLeverage = 5;
  bn.availableUsd = 520;
  await engine.refreshMarket({ force: true });
  const start = h.orders.length;
  h.behavior.onPlaceHook = (venue, body) => {
    if (venue !== 'binance') return;
    bn.availableUsd! -= body.symbol === KORU_SYMBOL ? 201 : 151;
  };
  const { job } = await (await prepare('open')).execute();
  assert.equal(job.status, 'completed', job.message ?? '');
  assert.equal(h.orders.length - start, 6);
  assert.equal(bn.availableUsd, 17);
});

test('#291 首笔市价已发未回执，第二组不能按后来的高杠杆释放其在途占用', async t => {
  const { h, prepare, net, store } = await fixture(t, 'bitget', 'standard', 1.5);
  const bn = h.venues.binance;
  bn.availableUsd = 520;
  h.behavior.onPlaceHook = venue => {
    if (venue === 'bitget') { bn.classicLeverage = 5; bn.availableUsd = 250; }
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const timer = setTimeout(release, 3000);
  t.after(() => clearTimeout(timer));
  let markets = 0, observed = false;
  net.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const reply = await h.fetch(url, init);
    if (path.endsWith('/place-order') && init.method === 'POST' && String(init.body).includes(SKHYNIX_SYMBOL)) {
      await gate;
    } else if (path === '/fapi/v1/order' && init.method === 'POST' && ++markets === 1) {
      bn.classicLeverage = 10;
      release();
      await new Promise(resolve => setTimeout(resolve, 150));
    } else if (markets === 1 && path.endsWith('/symbolConfig')) {
      const first = h.orders.find(o => o.venue === 'binance')!;
      if (bn.classicLeverage === 10 && store.getOrder(first.clOrdId)?.bookedFilledQty === '0') observed = true;
    }
    return reply;
  };
  const { job } = await (await prepare('open')).execute();
  assert.ok(observed, job.message ?? '第二组须在首笔回执前重新核验杠杆');
  assert.equal(markets, 1);
  assert.equal(job.status, 'attention');
  assert.match(job.message ?? '', /保证金不足/);
  assert.equal(h.orders.filter(o => o.venue === 'bitget').length, 2);
});
