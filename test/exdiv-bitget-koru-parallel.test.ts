import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ResolvedAccountCredentials } from '../src/exdiv-arb/bitget-koru/accounts.ts';
import { createBinanceClient } from '../src/exdiv-arb/bitget-koru/clients.ts';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { executeSingleOrder, type OrderRunnerDeps } from '../src/exdiv-arb/bitget-koru/order-runner.ts';
import { openBitgetKoruStore } from '../src/exdiv-arb/bitget-koru/store.ts';
import { ALL_SYMBOLS, KORU_SYMBOL, SKHYNIX_SYMBOL, type BinanceAccountMode, type BitgetKoruJob } from '../src/exdiv-arb/bitget-koru/types.ts';
import type { FetchLike } from '../src/live/http.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

type Maker = 'binance' | 'bitget';
const opposite = (venue: Maker): Maker => venue === 'bitget' ? 'binance' : 'bitget';
let id = 0;

async function fixture(t: TestContext, maker: Maker, mode: BinanceAccountMode, ratio: number, wait = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'bk-paired-'));
  const h = createFakeBitgetKoruHarness();
  const key = `${process.pid}-${++id}`;
  h.venues.bitget.uid = `paired-bg-${key}`;
  h.venues.binance.uid = `paired-bn-${key}`;
  h.venues.binance.uta = mode === 'portfolio-margin';
  h.venues.binance.posMode = mode === 'portfolio-margin' ? 'hedge' : 'one-way';
  const net = { fetch: h.fetch };
  const paths: string[] = [];
  const fetch: FetchLike = (url, init) => {
    paths.push(`${init.method} ${new URL(url).pathname}`);
    return net.fetch(url, init);
  };
  const create = () => {
    const store = openBitgetKoruStore(dir, h.now);
    const engine = createBitgetKoruEngine({
      dataDir: dir, store, now: h.now, fetch, chaseWaitMs: wait, maxChaseAttempts: 1, handoffMinGapMs: 2,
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
  await engine.configureBitgetAccount({
    source: 'dedicated', apiKey: 'fake-bg-key', apiSecret: 'fake-bg-secret', passphrase: 'fake-bg-pass',
  }, { requestId: 'setup-bg' });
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
    const request = { requestId: `paired-${action}`, sessionId: 'offline' };
    return {
      pre,
      execute: () => open ? context.engine.executeOpen(payload, request) : context.engine.executeClose(payload, request),
    };
  };
  return { h, paths, prepare, net, restart, get engine() { return context.engine; }, get store() { return context.store; } };
}

for (const maker of ['binance', 'bitget'] as const) {
  const hedge = opposite(maker);
  for (const mode of ['standard', 'portfolio-margin'] as const) {
    test(`${maker} 挂单，${mode} 三合约开平保持持仓方向，按原委托等股市价对冲`, async t => {
      const { h, prepare, paths, store } = await fixture(t, maker, mode, 1.5);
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
    accountId: 'paired-barrier', venue: 'binance', source: 'dedicated', label: 'offline',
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

test('挂单列表先于 KORU 回执时按同任务完整身份识别，海力士可以先完成第二批', async t => {
  const { engine, h, net, store } = await fixture(t, 'binance', 'standard', 1.5, 200);
  const params = { targetKoruUsd: 2400, sliceUsd: 1300, intervalSec: 0 };
  const pre = await engine.previewOpen(params);
  assert.equal(pre.sliceCount, 2);
  let release!: () => void;
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const timeout = setTimeout(release, 6000);
  t.after(() => clearTimeout(timeout));
  let second = false, earlyId: string | null | undefined;
  h.behavior.placeMode = (venue, body, n) => venue === 'binance' && body.symbol === KORU_SYMBOL && n === 1
    ? { fillQty: '0', stayLive: true } : 'fill';
  net.fetch = async (url, init) => {
    const res = await h.fetch(url, init);
    if (init.method !== 'POST' || !url.includes('/fapi/v1/order')) return res;
    const maker = h.orders[0];
    if (String(init.body).includes('KORUUSDT') && maker.status === 'live') {
      await proceed;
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
  assert.equal(result.job.status, 'completed', result.job.message ?? '');
  assert.equal(h.orders.length, 12);
  assert.equal(result.state.exposure.balanced, true);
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
