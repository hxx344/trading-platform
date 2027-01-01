import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ResolvedAccountCredentials } from '../src/exdiv-arb/bitget-koru/accounts.ts';
import { createBinanceClient, createBitgetClient, createOkxClient } from '../src/exdiv-arb/bitget-koru/clients.ts';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { executeSingleOrder, observeTaskPending, reconcileUncertainOrder, type OrderRunnerDeps } from '../src/exdiv-arb/bitget-koru/order-runner.ts';
import { openBitgetKoruStore } from '../src/exdiv-arb/bitget-koru/store.ts';
import { KORU_SYMBOL, type BitgetKoruJob, type BitgetKoruVenue } from '../src/exdiv-arb/bitget-koru/types.ts';
import type { FetchLike } from '../src/live/http.ts';
import { createBitgetUtaPositionLookup } from '../src/live/bitget.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

function fixture(t: TestContext, venue: BitgetKoruVenue = 'bitget') {
  const h = createFakeBitgetKoruHarness();
  const dir = mkdtempSync(join(tmpdir(), 'exdiv-orders-'));
  const store = openBitgetKoruStore(dir, h.now);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const requests: string[] = [];
  const stop = new AbortController();
  const mock = { fetch: h.fetch };
  const fetchImpl: FetchLike = async (url, init) => {
    requests.push(`${init.method} ${new URL(url).pathname}`);
    return mock.fetch(url, init);
  };
  const client = { bitget: createBitgetClient, binance: createBinanceClient, okx: createOkxClient }[venue]({ fetchImpl, now: h.now });
  const account: ResolvedAccountCredentials = {
    venue, uid: '100001', uidMasked: '***001', accountId: 'a', mainUid: null, label: 'test',
    source: 'dedicated', credentialVersion: 1, posMode: 'one-way', accountMode: venue === 'binance' ? 'standard' : 'cross',
    credentials: { apiKey: 'okx-key-1', apiSecret: 'fake-api-secret', passphrase: 'fake-passphrase' },
    apiKeyMasked: '***',
  };
  const deps: OrderRunnerDeps = {
    store, now: h.now, getClient: () => client, onLedgerBlocked: (_, reason) => assert.fail(reason),
    settleTimeoutMs: 500, l039MissWindowMs: 120_000, l234WindowMs: 500, chaseWaitMs: 0, maxChaseAttempts: 1,
  };
  const job: BitgetKoruJob = {
    id: 'job', requestId: 'request', action: 'open', status: 'running', stopRequested: false, message: null,
    targetKoruShares: '10', targetKoruUsd: 1000, counterVenue: venue === 'okx' ? 'okx' : 'binance',
    l084Exempt: false, orders: [], createdAt: h.now(), updatedAt: h.now(),
  };
  const execute = (onMakerUpdate?: Parameters<typeof executeSingleOrder>[1]['onMakerUpdate'], orderType: 'post_only' | 'ioc' = 'post_only') => executeSingleOrder(deps, {
    onMakerUpdate,
    job, jobHex12: '123456789abc', role: venue === 'bitget' ? 'bk' : 'ok', account, seq: 1, attempt: 0,
    symbol: KORU_SYMBOL, side: venue === 'bitget' ? 'buy' : 'sell', orderType, reduceOnly: false,
    price: '100', qty: '10', signal: stop.signal, checkLedgerBlocked: () => false,
  });
  const read = () => store.getOrder(job.orders[0]!.clOrdId)!;
  const reconcile = () => reconcileUncertainOrder(deps, store.getJob(job.id)!, read(), account, AbortSignal.timeout(5000));
  const owned = () => store.getAccountPosition(venue, account.uid)?.ownedQtyBySymbol[KORU_SYMBOL] ?? '0';
  return { h, store, mock, stop, requests, execute, read, reconcile, owned, job, deps, account, dir, fetchImpl };
}

test('OKX 换版人工核单在单双向列表滞后下可重启核清，真实冲突仅登记交接', async t => {
  for (const [posMode, orderType, scenario] of [
    ['one-way', 'post_only', '列表滞后'], ['hedge', 'ioc', '列表滞后'],
    ['hedge', 'post_only', '方向冲突'], ['one-way', 'ioc', '旧回执冲突'],
  ] as const) {
    await t.test(`${posMode} ${orderType} ${scenario}`, async t => {
      const f = fixture(t, 'okx');
      const cfg = f.h.venues.okxByApiKey.get('okx-key-1')!;
      cfg.uid = f.account.uid = `73${process.pid}02`;
      cfg.posMode = f.account.posMode = posMode;
      const accountId = f.account.accountId = 'okx-test';
      const create = () => createBitgetKoruEngine({
        dataDir: f.dir, store: f.store, fetch: f.fetchImpl, now: f.h.now, handoffMinGapMs: 2,
      });
      let engine = create();
      const restart = () => { engine.close(); engine = create(); };
      const account = () => engine.stateView().accounts.okx[0]!;
      const reconcile = (requestId: string) => engine.reconcile({}, { requestId });
      const keep = setInterval(() => {}, 1000);
      try {
        await engine.addOkxAccount({ source: 'dedicated', accountId, ...f.account.credentials }, { requestId: 'create' });
        f.h.behavior.fillsEmptyWhenFilled = { okx: true };
        assert.equal((await f.execute(undefined, orderType)).status, 'uncertain');
        f.store.upsertJob({ ...f.job, status: 'attention' });
        f.h.behavior.fillsEmptyWhenFilled = {};
        const order = f.read();
        if (scenario === '旧回执冲突') f.store.recordOrderProgress({ ...order, receiptConflict: '受理回执与原号冲突' });
        await engine.rotateOkxAccountCredentials({
          accountId, ...f.account.credentials, apiSecret: 'rotated', pendingReviewId: account().pendingReviewId,
        }, { requestId: 'rotate' });
        const before = f.requests.length;
        const remote = f.h.orders[0]!;
        if (scenario !== '旧回执冲突') {
          remote.lingerInPendingChecks = 1;
          assert.match((await reconcile('incomplete')).job.message!, /缺少客户号或持仓方向/);
          assert.ok(!f.read().ownerConflict);
          f.mock.fetch = async (url, init) => {
            const res = await f.h.fetch(url, init);
            if (new URL(url).pathname !== '/api/v5/trade/orders-pending') return res;
            const body = await res.json() as { data: Record<string, unknown>[] };
            for (const row of body.data) row.posSide = scenario === '方向冲突' ? 'long' : remote.positionSide;
            return Response.json(body);
          };
          remote.lingerInPendingChecks = 1;
          const lag = await reconcile('pending');
          assert.match(lag.job.message!, scenario === '方向冲突' ? /归属冲突/ : /仍见挂单/);
          assert.equal(!!f.read().ownerConflict, scenario === '方向冲突');
          assert.equal(f.owned(), '0');
        }
        restart();
        await engine.tickAuto();
        if (scenario === '列表滞后') {
          const [a, b] = await Promise.all([reconcile('settle'), reconcile('settle')]);
          assert.equal(a.job.id, b.job.id);
          assert.equal(a.job.status, 'completed', a.job.message!);
          restart();
          await reconcile('again');
          assert.equal(f.owned(), '10');
          assert.equal(f.read().bookedFilledQty, '10');
          assert.equal(f.store.listUnresolvedOrders().length, 0);
        } else {
          assert.match((await reconcile('conflict')).job.message!, /登记原单冲突/);
          const scope = account().conflictReview!;
          assert.deepEqual(scope.orders, [order.clOrdId]);
          const input = { mode: 'record_conflict', accountId, confirmed: true, conflictReviewId: scope.id };
          await assert.rejects(engine.handoff({ ...input, confirmed: false }, { requestId: 'no-confirm' }), /核对冲突/);
          restart();
          await assert.rejects(engine.handoff(input, { requestId: 'expired' }), /原号已变化/);
          input.conflictReviewId = account().conflictReview!.id;
          const record = () => engine.handoff(input, { requestId: 'takeover' });
          const [a, b] = await Promise.all([record(), record()]);
          assert.equal(a.job.id, b.job.id);
          assert.match(a.job.message!, /保留未决与隔离/);
          restart();
          assert.equal((await record()).job.id, a.job.id);
          assert.equal(f.read().conflictHandoffId, a.job.id);
          assert.equal(account().conflictReview, undefined);
          assert.match((await reconcile('blocked')).job.message!, /已登记人工接管/);
          await assert.rejects(engine.handoff({ mode: 'flat_confirm', accountId }, { requestId: 'flat' }), /未决委托/);
          assert.equal(f.owned(), '0');
          assert.equal(f.store.listUnresolvedOrders().length, 1);
        }
        assert.equal(f.h.placedRequests.length, 1);
        assert.ok(f.requests.slice(before).every(p => p.startsWith('GET ')));
      } finally { clearInterval(keep); engine.close(); }
    });
  }
});

test('四腿换版核单先保留缺字段挂单的更高成交下界和异主反证，重启不能按低报结清', async t => {
  for (const [venue, scenario, conflict] of [
    ['okx', '缺持仓方向', false], ['okx', '缺方向但买卖相反', true],
    ['okx', '首条缺项后见同客户号异交易所号', true], ['okx', '重复行末条更高', false],
    ['okx', '缺价格', false], ['okx', '后续策略单不可读', false], ['okx', '缺客户号', false],
    ['binance', '缺客户号', false], ['binance', '缺客户号且买卖相反', true],
  ] as const) {
    await t.test(`${venue} ${scenario}`, async t => {
      const f = fixture(t, venue);
      const okx = venue === 'okx';
      const cfg = okx ? f.h.venues.okxByApiKey.get('okx-key-1')! : f.h.venues.binance;
      cfg.uid = f.account.uid = `74${process.pid}02`;
      const accountId = f.account.accountId = okx ? 'okx-test' : 'binance-dedicated';
      const create = () => createBitgetKoruEngine({ dataDir: f.dir, store: f.store, fetch: f.fetchImpl, now: f.h.now, handoffMinGapMs: 2 });
      let engine = create();
      const keep = setInterval(() => {}, 1000);
      try {
        const input = { source: 'dedicated', accountId, ...f.account.credentials };
        if (okx) await engine.addOkxAccount(input, { requestId: 'create' });
        else await engine.configureBinanceAccount(input, { requestId: 'create' });
        f.h.behavior.placeMode = () => ({ fillQty: '2' });
        f.h.behavior.fillsEmptyWhenFilled = { [venue]: true };
        assert.equal((await f.execute()).status, 'uncertain');
        f.store.upsertJob({ ...f.job, status: 'attention' });
        f.h.behavior.fillsEmptyWhenFilled = {};
        const { accounts } = engine.stateView();
        const rotate = { ...input, apiSecret: 'rotated', pendingReviewId: (okx ? accounts.okx[0]! : accounts.binance).pendingReviewId };
        if (okx) await engine.rotateOkxAccountCredentials(rotate, { requestId: 'rotate' });
        else await engine.configureBinanceAccount(rotate, { requestId: 'rotate' });
        const before = f.requests.length;
        f.h.orders[0]!.lingerInPendingChecks = 1;
        f.mock.fetch = async (url, init) => {
          const res = await f.h.fetch(url, init);
          const path = new URL(url).pathname;
          if (scenario === '后续策略单不可读' && path.endsWith('/orders-algo-pending')) {
            return Response.json({ code: '50001', msg: 'unavailable', data: [] }, { status: 500 });
          }
          if (!path.endsWith(okx ? '/orders-pending' : '/openOrders')) return res;
          type Rows = Record<string, unknown>[];
          const body = await res.json() as Rows | { data: Rows };
          const rows = Array.isArray(body) ? body : body.data;
          const row = rows[0]!;
          row[okx ? 'accFillSz' : 'executedQty'] = '3';
          if (scenario.includes('缺客户号')) delete row[okx ? 'clOrdId' : 'clientOrderId'];
          if (scenario.includes('买卖相反')) row.side = 'buy';
          if (scenario.includes('缺价格')) delete row.px;
          if (scenario.includes('首条')) rows.push({ ...row, ordId: '999998' });
          if (scenario.includes('重复行')) rows.unshift({ ...row, accFillSz: '2' });
          return Response.json(body);
        };
        const first = await engine.reconcile({}, { requestId: 'first' });
        assert.equal(first.job.status, 'attention', first.job.message!);
        assert.equal(f.read().filledQty, '3', first.job.message!);
        assert.equal(!!f.read().ownerConflict, conflict, first.job.message!);
        f.mock.fetch = f.h.fetch;
        engine.close();
        engine = create();
        await engine.tickAuto();
        const result = await engine.reconcile({}, { requestId: 'second' });
        assert.match(result.job.message!, conflict ? /登记原单冲突/ : /低于已见成交量/);
        assert.equal(f.read().filledQty, '3');
        assert.equal(f.read().bookedFilledQty, '0');
        assert.equal(f.owned(), '0');
        assert.equal(f.store.listUnresolvedOrders().length, 1);
        assert.equal(f.h.placedRequests.length, 1);
        assert.ok(f.requests.slice(before).every(p => p.startsWith('GET ')));
      } finally { clearInterval(keep); engine.close(); }
    });
  }
});

test('四腿换版复核先保存普通挂单整页反证，解析、翻页或策略单失败后重启仍拒绝低报', async t => {
  for (const [source, fault] of [
    ['binance', '缺价格'], ['binance', '缺持仓方向'], ['binance', '策略单断线'], ['binance', '多行反向'],
    ['bitget', '缺数量'], ['bitget', '缺价格'], ['bitget', '超长页'], ['bitget', '多行反向'],
    ['uta', '缺价格'], ['uta', '多行反向'], ['uta', '续页断线'], ['uta', '策略单断线'],
  ] as const) {
    await t.test(`${source} ${fault}`, async t => {
      const bn = source === 'binance', uta = source === 'uta';
      const venue = bn ? 'binance' : 'bitget';
      const f = fixture(t, venue);
      const cfg = f.h.venues[venue];
      cfg.uid = f.account.uid = `75${process.pid}03`;
      f.account.accountId = venue + '-dedicated';
      if (uta) {
        cfg.uta = true;
        f.account.credentials.bitgetUtaUid = cfg.uid;
      }
      const create = () => createBitgetKoruEngine({ dataDir: f.dir, store: f.store, fetch: f.fetchImpl, now: f.h.now, handoffMinGapMs: 2 });
      let engine = create();
      const keep = setInterval(() => {}, 1000);
      try {
        const configure = bn ? engine.configureBinanceAccount : engine.configureBitgetAccount;
        const input = { source: 'dedicated', ...f.account.credentials };
        await configure(input, { requestId: 'create' });
        f.h.behavior.placeMode = () => ({ fillQty: '2' });
        f.h.behavior.fillsEmptyWhenFilled = { [venue]: true };
        assert.equal((await f.execute()).status, 'uncertain');
        f.store.upsertJob({ ...f.job, status: 'attention' });
        f.h.behavior.fillsEmptyWhenFilled = {};
        const pendingReviewId = engine.stateView().accounts[venue].pendingReviewId;
        await configure({ ...input, apiSecret: 'rotated', pendingReviewId }, { requestId: 'rotate' });
        const before = f.requests.length;
        const { clOrdId, ordId, symbol, price, qty, side } = f.h.orders[0]!;
        const total = bn ? 'executedQty' : uta ? 'cumExecQty' : 'baseVolume';
        const row: Record<string, unknown> = { orderId: ordId, symbol, price, side, [total]: '3',
          ...(bn ? { clientOrderId: clOrdId, type: 'LIMIT', timeInForce: 'GTX', origQty: qty, positionSide: 'BOTH', reduceOnly: false }
            : { clientOid: clOrdId, orderType: 'limit', marginMode: 'crossed', ...(uta
              ? { category: 'USDT-FUTURES', qty, timeInForce: 'post_only', reduceOnly: 'no', posSide: 'long',
                  orderStatus: 'partially_filled', holdMode: 'one_way_mode' }
              : { size: qty, force: 'post_only', reduceOnly: 'NO', posSide: 'net' }) }) };
        if (fault === '缺价格') delete row.price;
        if (fault === '缺持仓方向') delete row.positionSide;
        if (fault === '缺数量') delete row.size;
        const conflict = fault === '多行反向';
        const rows = conflict ? [null, row, { ...row, [total]: '4', side: bn ? 'buy' : 'sell', price: undefined }]
          : fault === '超长页' ? [...Array(100).fill(null), row] : [row];
        let persistedBeforeFailure = false;
        f.mock.fetch = async (url, init) => {
          const { pathname, searchParams } = new URL(url);
          if ((fault === '策略单断线' && pathname.endsWith(bn ? '/openAlgoOrders' : '/unfilled-strategy-orders'))
            || (fault === '续页断线' && searchParams.get('cursor') === 'next')) {
            persistedBeforeFailure = f.read().filledQty === '3';
            throw new Error('offline');
          }
          if (bn && pathname.endsWith('/openOrders')) return Response.json(rows);
          if (uta && pathname.endsWith('/unfilled-orders')) {
            return Response.json({ code: '00000', data: { list: rows, cursor: fault === '续页断线' ? 'next' : '' } });
          }
          if (source === 'bitget' && pathname.endsWith('/orders-pending')) {
            return Response.json({ code: '00000', data: { entrustedList: rows, endId: '' } });
          }
          return f.h.fetch(url, init);
        };
        const first = await engine.reconcile({}, { requestId: 'first' });
        assert.equal(first.job.status, 'attention', first.job.message!);
        if (fault.endsWith('断线')) assert.ok(persistedBeforeFailure, first.job.message!);
        assert.equal(f.read().filledQty, conflict ? '4' : '3', first.job.message!);
        assert.equal(!!f.read().ownerConflict, conflict, first.job.message!);
        f.mock.fetch = f.h.fetch;
        engine.close();
        engine = create();
        await engine.tickAuto();
        const result = await engine.reconcile({}, { requestId: 'second' });
        assert.match(result.job.message!, conflict ? /登记原单冲突/ : /低于已见成交量/);
        assert.equal(f.read().filledQty, conflict ? '4' : '3');
        assert.equal(f.read().bookedFilledQty, '0');
        assert.equal(f.owned(), '0');
        assert.equal(f.store.listUnresolvedOrders().length, 1);
        assert.equal(f.h.placedRequests.length, 1);
        assert.ok(f.requests.slice(before).every(p => p.startsWith('GET ')));
      } finally { clearInterval(keep); engine.close(); }
    });
  }
});

test('四腿挂单留证写入异常原样上抛，未带留证回调的 Binance 仍并行查询', async t => {
  for (const source of ['bitget', 'uta', 'okx', 'binance'] as const) {
    const venue = source === 'uta' ? 'bitget' : source;
    const f = fixture(t, venue);
    const cfg = venue === 'okx' ? f.h.venues.okxByApiKey.get('okx-key-1')! : f.h.venues[venue];
    if (source === 'uta') {
      cfg.uta = true;
      f.account.credentials.bitgetUtaUid = cfg.uid;
    }
    cfg.pendingOrders = [{ symbol: KORU_SYMBOL, ordId: '991', clOrdId: 'sample', price: '100', qty: '10',
      side: 'sell', reduceOnly: false, orderType: venue === 'okx' ? 'post_only' : venue === 'bitget' ? 'limit' : 'LIMIT',
      tif: venue === 'binance' ? 'GTX' : 'post_only' }];
    const client = f.deps.getClient(venue);
    const error = new Error('写入下界失败');
    let identitySeen = false;
    await assert.rejects(client.readPendingOrders(f.account.credentials, AbortSignal.timeout(5000), undefined,
      () => { identitySeen = true; }, () => { throw error; }), err => err === error);
    assert.equal(identitySeen, false);
    assert.ok(!f.requests.some(p => /openAlgoOrders|unfilled-strategy-orders|orders-algo-pending|orders-plan-pending/.test(p)));
    if (venue !== 'binance') continue;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    f.mock.fetch = async (url, init) => {
      if (new URL(url).pathname.endsWith('/openOrders')) await blocked;
      return f.h.fetch(url, init);
    };
    const request = client.readPendingOrders(f.account.credentials, AbortSignal.timeout(5000));
    await new Promise(resolve => setImmediate(resolve));
    const parallel = f.requests.some(p => p.endsWith('/openAlgoOrders'));
    release();
    assert.equal((await request).orders.length, 1);
    assert.ok(parallel);
  }
});

test('换版人工核单先核对合约与方向，不能折股的正成交重启后继续隔离', async t => {
  for (const [source, scenario, expected] of [
    ['okx', '缺合约反向', '异主'], ['okx', '缺合约正成交', '未折股'], ['okx', '缺合约零成交', '核清'],
    ['okx', '规格失效', '未折股'], ['okx', '规格失效反向', '异主'],
    ['okx', '同客户号异合约', '异主'], ['okx', '仅交易所号相同', '核清'],
    ['binance', '同客户号异合约', '异主'], ['binance', '缺合约正成交', '未折股'],
    ['binance', '仅交易所号相同', '核清'], ['bitget', '同客户号异合约', '异主'],
    ['uta', '同客户号异合约', '异主'], ['uta', '仅交易所号相同', '核清'],
  ] as const) {
    await t.test(`${source} ${scenario}`, async t => {
      const venue = source === 'uta' ? 'bitget' : source;
      const f = fixture(t, venue);
      const cfg = venue === 'okx' ? f.h.venues.okxByApiKey.get('okx-key-1')! : f.h.venues[venue];
      cfg.uid = f.account.uid = `76${process.pid}03`;
      const accountId = f.account.accountId = venue === 'okx' ? 'okx-test' : venue + '-dedicated';
      if (source === 'uta') {
        cfg.uta = true;
        f.account.credentials.bitgetUtaUid = cfg.uid;
      }
      const create = () => createBitgetKoruEngine({ dataDir: f.dir, store: f.store, fetch: f.fetchImpl, now: f.h.now, handoffMinGapMs: 2 });
      let engine = create();
      const keep = setInterval(() => {}, 1000);
      try {
        const configure = venue === 'binance' ? engine.configureBinanceAccount : engine.configureBitgetAccount;
        const input = { source: 'dedicated', accountId, ...f.account.credentials };
        await (venue === 'okx' ? engine.addOkxAccount : configure)(input, { requestId: 'create' });
        f.h.behavior.placeMode = () => ({ fillQty: '2' });
        f.h.behavior.fillsEmptyWhenFilled = { [venue]: true };
        assert.equal((await f.execute()).status, 'uncertain');
        f.store.upsertJob({ ...f.job, status: 'attention' });
        f.h.behavior.fillsEmptyWhenFilled = {};
        const { accounts } = engine.stateView();
        const pendingReviewId = (venue === 'okx' ? accounts.okx[0]! : accounts[venue]).pendingReviewId;
        await (venue === 'okx' ? engine.rotateOkxAccountCredentials : configure)(
          { ...input, apiSecret: 'rotated', pendingReviewId }, { requestId: 'rotate' });
        const before = f.requests.length;
        const order = f.h.orders[0]!;
        const unrelated = scenario === '仅交易所号相同';
        const foreign = unrelated || scenario === '同客户号异合约';
        const clientId = unrelated ? 'unrelated' : order.clOrdId;
        const side = scenario.endsWith('反向') || unrelated ? (order.side === 'buy' ? 'sell' : 'buy') : order.side;
        const total = scenario === '缺合约零成交' || scenario === '缺合约反向' ? '0' : '3';
        const symbol = foreign ? 'BTCUSDT' : undefined;
        let served = false, failedSpec = false, directionSaved = false;
        f.mock.fetch = async (url, init) => {
          const path = new URL(url).pathname;
          if (served && scenario.startsWith('规格失效') && path.endsWith('/public/instruments')) {
            failedSpec = true;
            directionSaved = !!f.read().ownerConflict;
            return Response.json({ code: '50001', data: [] }, { status: 500 });
          }
          if (served) return f.h.fetch(url, init);
          if (path.endsWith('/api/v5/trade/orders-pending')) {
            served = true;
            if (scenario.startsWith('规格失效')) f.h.advance(301_000);
            const instId = scenario.startsWith('缺合约') ? undefined : foreign ? 'BTC-USDT-SWAP' : 'KORU-USDT-SWAP';
            return Response.json({ code: '0', data: [{ instId, ordId: order.ordId, clOrdId: clientId, side, posSide: 'net',
              reduceOnly: false, ordType: 'post_only', sz: '10', px: '100', accFillSz: total }] });
          }
          if (path.endsWith('/openOrders')) {
            served = true;
            return Response.json([{ symbol, orderId: order.ordId, clientOrderId: clientId, side, positionSide: 'BOTH',
              reduceOnly: false, type: 'LIMIT', timeInForce: 'GTX', origQty: '10', price: '100', executedQty: total }]);
          }
          if (path.endsWith('/orders-pending') || path.endsWith('/unfilled-orders')) {
            served = true;
            const row = { symbol, orderId: order.ordId, clientOid: clientId, side, posSide: 'net', orderType: 'limit', price: '100' };
            const data = source === 'uta' ? { list: [{ ...row, category: 'USDT-FUTURES', qty: '10', timeInForce: 'post_only',
              reduceOnly: 'no', cumExecQty: total, holdMode: 'one_way_mode', marginMode: 'crossed', orderStatus: 'partially_filled' }] }
              : { entrustedList: [{ ...row, size: '10', force: 'post_only', reduceOnly: 'NO', baseVolume: total }] };
            return Response.json({ code: '00000', data });
          }
          return f.h.fetch(url, init);
        };
        const first = await engine.reconcile({}, { requestId: 'first' });
        assert.ok(served, first.job.message!);
        if (scenario.startsWith('规格失效')) assert.ok(failedSpec);
        if (scenario === '规格失效反向') assert.ok(directionSaved);
        assert.equal(!!f.read().ownerConflict, expected === '异主', first.job.message!);
        if (expected === '未折股') assert.match(f.read().receiptConflict!, /缺少原合约或有效折股规格/);
        if (expected !== '核清' || !unrelated) assert.equal(first.job.status, 'attention', first.job.message!);
        assert.equal(f.read().filledQty, '2');
        f.mock.fetch = f.h.fetch;
        engine.close();
        engine = create();
        await engine.tickAuto();
        const result = await engine.reconcile({}, { requestId: 'second' });
        if (expected === '核清') assert.equal(result.job.status, 'completed', result.job.message!);
        else assert.match(result.job.message!, /登记原单冲突/);
        assert.equal(f.read().bookedFilledQty, expected === '核清' ? '2' : '0');
        assert.equal(f.owned(), expected === '核清' ? '2' : '0');
        assert.equal(f.store.listUnresolvedOrders().length, expected === '核清' ? 0 : 1);
        assert.equal(f.h.placedRequests.length, 1);
        assert.ok(f.requests.slice(before).every(p => p.startsWith('GET ')));
      } finally { clearInterval(keep); engine.close(); }
    });
  }
});

for (const [venue, path, cumulative] of [
  ['bitget', '/api/v2/mix/order/detail', 'baseVolume'],
  ['binance', '/fapi/v1/order', 'executedQty'],
  ['okx', '/api/v5/trade/order', 'accFillSz'],
] as const) {
  test(`${venue} refuses a terminal order with missing cumulative quantity, then books only verified fills`, async t => {
    const f = fixture(t, venue);
    f.mock.fetch = async (url, init) => {
      const reply = await f.h.fetch(url, init);
      if (new URL(url).pathname !== path || init.method !== 'GET') return reply;
      type Detail = Record<string, unknown>;
      const body = await reply.json() as Detail & { data: Detail & { 0: Detail } };
      const detail = venue === 'okx' ? body.data[0] : venue === 'bitget' ? body.data : body;
      delete detail[cumulative];
      return Response.json(body);
    };
    assert.equal((await f.execute()).status, 'uncertain');
    assert.equal(f.owned(), '0');
    assert.equal(f.store.listUnresolvedOrders().length, 1);
    f.mock.fetch = f.h.fetch;
    assert.equal((await f.reconcile()).status, 'settled');
    assert.equal(f.owned(), '10');
    assert.equal(f.read().bookedFilledQty, '10');
    assert.equal(f.h.placedRequests.length, 1);
  });

  test(`${venue} rejects a terminal overfill even when fill rows would agree`, async t => {
    const f = fixture(t, venue);
    f.h.behavior.placeMode = () => ({ fillQty: '11' });
    assert.equal((await f.execute()).status, 'uncertain');
    assert.equal(f.owned(), '0');
    assert.equal((await f.reconcile()).status, 'error');
    assert.equal(f.h.placedRequests.length, 1);
  });
}

test('stop after send preserves the response, cancels by original ID and persists the partial fill before cancellation', async t => {
  const f = fixture(t);
  f.h.behavior.placeMode = () => ({ fillQty: '2', stayLive: true });
  let firstFill: string | undefined;
  let signalAborted: boolean | undefined;
  f.mock.fetch = async (url, init) => {
    if (url.includes('/place-order')) {
      f.stop.abort();
      signalAborted = init.signal?.aborted;
    }
    if (url.includes('/cancel-order')) {
      firstFill = f.read().filledQty;
      f.h.behavior.fillsRegressQty = { bitget: '0' };
    }
    return f.h.fetch(url, init);
  };
  assert.equal((await f.execute()).status, 'uncertain');
  assert.equal(signalAborted, false);
  assert.equal(firstFill, '2');
  assert.equal(f.read().filledQty, '2');
  assert.equal(f.read().remoteOrdId, f.h.orders[0]!.ordId);
  assert.equal(f.read().bookedFilledQty, '0');
  assert.equal(f.h.orders[0]!.status, 'canceled');
  assert.equal((await f.reconcile()).status, 'error');
  f.h.behavior.fillsRegressQty = undefined;
  assert.equal((await f.reconcile()).status, 'settled');
  assert.equal(f.owned(), '2');
  assert.equal(f.requests.filter(r => r.endsWith('/cancel-order')).length, 1);
  assert.equal(f.h.placedRequests.length, 1);
});

test('stop refuses unsent work, but a lost post-send response is still checked by clOrdId and canceled', async t => {
  const a = fixture(t);
  a.stop.abort();
  assert.equal((await a.execute()).status, 'not_sent');
  assert.equal(a.h.placedRequests.length, 0);

  const f = fixture(t);
  f.h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  f.mock.fetch = async (url, init) => {
    const result = await f.h.fetch(url, init);
    if (url.includes('/place-order')) {
      f.stop.abort();
      throw new Error('lost reply');
    }
    return result;
  };
  assert.equal((await f.execute()).status, 'settled');
  assert.equal(f.h.orders[0]!.status, 'canceled');
  assert.equal(f.read().bookedFilledQty, '0');
  assert.equal(f.h.placedRequests.length, 1);
});

test('stop cancels an acknowledged order even if the first detail lookup fails, without booking on the cancel receipt', async t => {
  const f = fixture(t);
  f.h.behavior.onPlaceHook = () => f.stop.abort();
  f.h.behavior.placeMode = () => ({ fillQty: '3', stayLive: true });
  f.h.behavior.queryMode = () => 'error_500';
  assert.equal((await f.execute()).status, 'uncertain');
  assert.equal(f.h.orders[0]!.status, 'canceled');
  assert.equal(f.owned(), '0');
  f.h.behavior.queryMode = undefined;
  assert.equal((await f.reconcile()).status, 'settled');
  assert.equal(f.owned(), '3');
  assert.equal(f.h.placedRequests.length, 1);
});

test('a success envelope with an empty detail cannot advance the clean-miss counter', async t => {
  const f = fixture(t);
  f.h.behavior.placeMode = () => 'timeout_5xx';
  assert.equal((await f.execute()).status, 'uncertain');
  f.h.advance(125_000);
  await f.reconcile();
  await f.reconcile();
  assert.equal(f.read().consecutiveMisses, 2);
  f.mock.fetch = async (url, init) => url.includes('/detail') ? Response.json({ code: '00000', data: null }) : f.h.fetch(url, init);
  assert.equal((await f.reconcile()).status, 'error');
  assert.equal(f.read().consecutiveMisses, 0);
  assert.equal(f.read().status, 'uncertain');
});

test('reconcile cancels a still-working original order and settles only the final verified fill', async t => {
  const f = fixture(t);
  f.h.behavior.placeMode = () => ({ fillQty: '3', stayLive: true });
  f.h.behavior.queryMode = () => 'error_500';
  let cancels = 0;
  // 首查与及时撤余都失败，重核仍须按原号撤掉滞留单。
  f.mock.fetch = async (url, init) => url.includes('/cancel-order') && ++cancels === 1
    ? Response.json({ code: '50001' }, { status: 500 }) : f.h.fetch(url, init);
  assert.equal((await f.execute()).status, 'uncertain');
  assert.equal(cancels, 1);
  assert.equal(f.h.orders[0]!.status, 'partially_filled');
  // 查单仍然 500，但撤单通道已恢复。撤余回执本身不结算任何仓位。
  assert.equal((await f.reconcile()).status, 'error');
  assert.equal(f.h.orders[0]!.status, 'canceled');
  assert.equal(cancels, 2);
  assert.equal(f.read().status, 'uncertain');
  assert.equal(f.owned(), '0');
  f.h.behavior.queryMode = undefined;
  assert.equal((await f.reconcile()).status, 'settled');
  assert.equal(f.h.orders[0]!.status, 'canceled');
  assert.equal(f.owned(), '3');
  assert.equal(f.h.placedRequests.length, 1);
});

test('reconcile never discards accepted evidence without a venue ID or with a conflicting fill', async t => {
  for (const noId of [true, false]) {
    const f = fixture(t);
    f.mock.fetch = async (url, init) => {
      // 查无后原号撤余也没有补回交易所号，验证仅持有客户端号的恢复路径。
      if (url.includes('/cancel-order')) return Response.json({ code: '50001' }, { status: 500 });
      const response = await f.h.fetch(url, init);
      if (!noId || !url.includes('/place-order')) return response;
      return Response.json({ code: '00000', data: { clientOid: f.h.orders[0]!.clOrdId } });
    };
    f.h.behavior.queryMode = () => 'not_found';
    assert.equal((await f.execute()).status, 'uncertain');
    assert.ok(f.read().acceptedAt);
    if (noId) assert.equal(f.read().remoteOrdId, null);
    f.h.advance(125_000);
    for (let i = 0; i < 3; i++) await f.reconcile();
    assert.equal(f.requests.filter(r => r.endsWith('/cancel-order')).length, 4);
    assert.equal(f.read().status, 'uncertain');
    assert.equal(f.read().consecutiveMisses, 0);
    assert.equal(f.owned(), '0');
    assert.equal(f.h.placedRequests.length, 1);
    if (!noId) assert.equal(Object.keys(f.read().fillsByTradeId).length, 1);
  }
});

for (const filled of [false, true]) {
  test(`L039 四腿查无跨窗迟到：${filled ? '实际成交按原号入账' : '确实未创建须等窗后复查'}`, async t => {
    const f = fixture(t);
    f.h.behavior.placeMode = () => filled ? 'fill' : 'timeout_5xx';
    f.mock.fetch = async (url, init) => {
      const response = await f.h.fetch(url, init);
      return url.includes('/place-order') ? Response.json({ code: '50001' }, { status: 503 }) : response;
    };
    assert.equal((await f.execute()).status, 'uncertain');
    f.h.venues.bitget.positions = [];
    f.h.behavior.queryMode = () => 'not_found';
    for (let i = 0; i < 2; i++) assert.equal((await f.reconcile()).status, 'still_working');
    f.h.advance(119_000);
    f.h.behavior.queryMode = () => { f.h.advance(2_000); return 'not_found'; };
    assert.equal((await f.reconcile()).status, 'still_working');
    assert.equal(f.read().status, 'uncertain');
    assert.equal(f.store.listUnresolvedOrders().length, 1);
    assert.equal(f.owned(), '0');
    f.h.behavior.queryMode = () => 'normal';
    assert.equal((await f.reconcile()).status, filled ? 'settled' : 'cleared');
    assert.equal(f.owned(), filled ? '10' : '0');
    assert.equal(f.read().bookedFilledQty, filled ? '10' : '0');
    assert.equal(f.h.placedRequests.length, 1);
  });
}

function parallelMakerFixture(t: TestContext) {
  const f = fixture(t);
  f.job.id = 'bgj-123456789abc';
  f.job.parallel = {
    makerVenue: 'bitget', maxDeviationUsd: 2500, resumeDeviationUsd: 500, effectiveLimitUsd: null, deviationUsd: null,
    koru: { completed: 0, total: 1, nextAt: null, pauseReason: null },
    hynix: { completed: 0, total: 1, nextAt: null, pauseReason: null },
  };
  return f;
}

for (const mutation of ['price', 'size'] as const) {
  test(`并行 Maker 同号详情冲突撤余前已清零待核，拒收冲突回报（${mutation}）`, async t => {
    const f = parallelMakerFixture(t);
    let inject = false;
    const captures: Array<{ row: ReturnType<typeof f.read>; body: Record<string, unknown> }> = [];
    f.mock.fetch = async (url, init) => {
      if (url.includes('/cancel-order')) {
        if (inject) captures.push({ row: f.read(), body: JSON.parse(String(init.body)) });
        return Response.json({ code: '43004', msg: 'Order not found', data: null }, { status: 400 });
      }
      const response = await f.h.fetch(url, init);
      if (url.includes('/place-order')) return Response.json({ code: '50001' }, { status: 503 });
      if (!inject || !url.includes('/order/detail')) return response;
      const body = await response.json() as { data: Record<string, unknown> };
      Object.assign(body.data, { orderId: '995', [mutation]: mutation === 'price' ? '101' : '11', state: 'canceled' });
      return Response.json(body);
    };
    f.h.behavior.queryMode = () => 'not_found';
    assert.equal((await f.execute()).status, 'uncertain');
    f.h.advance(125_000);
    for (let i = 0; i < 2; i++) assert.equal((await f.reconcile()).status, 'still_working');
    assert.equal(f.read().consecutiveMisses, 2);
    f.h.behavior.queryMode = () => 'normal';
    inject = true;
    assert.equal((await f.reconcile()).status, 'error');
    assert.equal(captures.length, 1);
    const { row, body } = captures[0]!;
    assert.equal(row.consecutiveMisses, 0, '撤余中断时数据库不能留着旧的两空');
    assert.equal(row.status, 'uncertain');
    assert.match(row.lastError ?? '', /冲突/);
    assert.deepEqual([row.remoteOrdId, row.filledQty, row.bookedFilledQty, row.qty, row.price], [null, '0', '0', '10', '100']);
    assert.deepEqual([body.clientOid, body.orderId], [row.clOrdId, undefined]);
    assert.equal(f.owned(), '0');
    inject = false;
    assert.equal((await f.reconcile()).status, 'settled');
    assert.equal(f.owned(), '10');
    assert.equal(f.h.placedRequests.length, 1);
  });
}

for (const result of ['already_closed', 'timeout', 'filled'] as const) {
  test(`并行 Maker 原号核查首读失败必须重置连续查无（${result}）`, async t => {
    const f = parallelMakerFixture(t);
    // 首次发单丢回执。发单现场及前两次人工核单都只能按原客户号查询和尝试撤余。
    f.h.behavior.placeMode = () => result === 'filled' ? 'fill' : 'timeout_5xx';
    f.h.behavior.queryMode = () => 'not_found';
    let third = false, persistedAtCancel: number | null = null;
    f.mock.fetch = async (url, init) => {
      if (url.includes('/cancel-order')) {
        if (third) {
          persistedAtCancel = f.read().consecutiveMisses;
          if (result === 'timeout') throw new DOMException('timeout', 'TimeoutError');
        }
        return Response.json({ code: '43004', msg: 'Order not found', data: null }, { status: 400 });
      }
      const response = await f.h.fetch(url, init);
      return url.includes('/place-order') ? Response.json({ code: '50001' }, { status: 503 }) : response;
    };
    assert.equal((await f.execute()).status, 'uncertain');
    assert.equal(f.read().acceptedAt, undefined);
    f.h.advance(125_000);
    for (let i = 0; i < 2; i++) assert.equal((await f.reconcile()).status, 'still_working');
    assert.equal(f.read().consecutiveMisses, 2);
    assert.equal(f.requests.filter(r => r.endsWith('/cancel-order')).length, 3);
    third = true;
    const before = f.requests.filter(r => r.endsWith('/order/detail')).length;
    let queries = 0;
    f.h.behavior.queryMode = () => ++queries === 1 ? 'error_500' : result === 'filled' ? 'normal' : 'not_found';
    const outcome = await f.reconcile();
    assert.equal(f.requests.filter(r => r.endsWith('/order/detail')).length - before, 2, '兜底撤余后仍须核查同一个原号');
    assert.equal(outcome.status, result === 'filled' ? 'settled' : 'error');
    assert.equal(persistedAtCancel, 0, '先持久化重置，撤余在途重启不能复用先前两空');
    assert.equal(f.read().consecutiveMisses, 0);
    assert.equal(f.owned(), result === 'filled' ? '10' : '0');
    if (result !== 'filled') {
      assert.equal(f.read().status, 'uncertain');
      assert.equal(f.store.listUnresolvedOrders().length, 1);
      third = false;
      for (let i = 1; i <= 3; i++) {
        assert.equal((await f.reconcile()).status, i === 3 ? 'cleared' : 'still_working');
      }
    }
    assert.equal(f.h.placedRequests.length, 1);
  });
}

test('L039 cannot clear a miss against a mismatched position or an active pending order', async t => {
  const f = fixture(t);
  f.h.behavior.placeMode = () => 'timeout_5xx';
  assert.equal((await f.execute()).status, 'uncertain');
  f.h.advance(125_000);
  f.h.venues.bitget.positions = [{ symbol: KORU_SYMBOL, signedQty: '-1' }];
  for (let i = 0; i < 3; i++) await f.reconcile();
  assert.equal(f.read().status, 'uncertain');
  assert.equal(f.read().consecutiveMisses, 0);
  f.h.venues.bitget.positions = [];
  f.h.venues.bitget.pendingOrders = [{ symbol: KORU_SYMBOL, ordId: '888', clOrdId: f.read().clOrdId, side: 'buy', price: '100', qty: '10', reduceOnly: false }];
  for (let i = 0; i < 3; i++) await f.reconcile();
  assert.equal(f.read().remoteOrdId, '888');
  f.h.venues.bitget.pendingOrders = [];
  for (let i = 0; i < 3; i++) await f.reconcile();
  assert.equal(f.read().status, 'uncertain');
});

test('detail and per-trade identity, side and size must agree with the submitted intention', async t => {
  for (const mutation of ['side', 'size', 'reduceOnly', 'fillSide', 'fillPrice', 'duplicateFee'] as const) {
    const f = fixture(t);
    f.mock.fetch = async (url, init) => {
      const response = await f.h.fetch(url, init);
      if (!url.includes('/detail') && !url.includes('/fills')) return response;
      const body = await response.json() as { data: Record<string, unknown> & { fillList: Record<string, unknown>[] } };
      if (url.includes('/detail')) {
        if (mutation === 'side') body.data.side = 'sell';
        if (mutation === 'size') Object.assign(body.data, { size: '11', state: 'canceled' });
        if (mutation === 'reduceOnly') body.data.reduceOnly = 'YES';
      } else {
        const fill = body.data.fillList[0];
        if (mutation === 'fillSide') fill.side = 'sell';
        if (mutation === 'fillPrice') fill.price = '101';
        if (mutation === 'duplicateFee') body.data.fillList.push({ ...fill, feeDetail: [{ feeCoin: 'USDT', totalFee: '-8' }] });
      }
      return Response.json(body);
    };
    assert.equal((await f.execute()).status, 'uncertain', mutation);
    assert.equal(f.owned(), '0');
    assert.equal(f.read().bookedFilledQty, '0');
  }
});

for (const failure of ['error_500', 'not_found'] as const) {
  test('急停丢失交易所号且首查 ' + failure + ' 时用原客户端号撤余，恢复后只入账实成量', async t => {
    const f = fixture(t);
    f.h.behavior.placeMode = () => ({ fillQty: '2', stayLive: true });
    f.h.behavior.queryMode = () => failure;
    f.mock.fetch = async (url, init) => {
      const result = await f.h.fetch(url, init);
      if (url.includes('/place-order')) {
        f.stop.abort();
        throw new Error('lost reply');
      }
      return result;
    };
    assert.equal((await f.execute()).status, 'uncertain');
    assert.equal(f.h.orders[0]!.status, 'canceled');
    assert.equal(f.read().remoteOrdId, f.h.orders[0]!.ordId);
    assert.ok(f.read().acceptedAt);
    assert.equal(f.owned(), '0');
    f.h.behavior.queryMode = undefined;
    assert.equal((await f.reconcile()).status, 'settled');
    assert.equal(f.owned(), '2');
    assert.equal(f.h.placedRequests.length, 1);
  });
}

test('Bitget 逐笔手续费缺失、币种不明或与详情冲突不能结清', async t => {
  for (const entries of [[], [{ feeCoin: 'USDT' }], [{ totalFee: '-0.2' }], [{ feeCoin: 'USDT', totalFee: '-9' }]]) {
    const f = fixture(t);
    f.h.behavior.bitgetFeeDetailOverride = entries;
    const result = await f.execute();
    assert.equal(result.status, 'uncertain');
    assert.equal(f.owned(), '0');
    assert.equal(f.read().bookedFee, '0');
    assert.equal(f.read().filledQty, '10');
  }
});

test('Bitget 空 fee 不能掩盖有效 totalFee，两项明确但相互冲突须待核', async t => {
  for (const fee of ['', '-9', '-0.2']) {
    const f = fixture(t);
    f.mock.fetch = async (url, init) => {
      const res = await f.h.fetch(url, init);
      if (!url.includes('/order/detail')) return res;
      const body = await res.json() as { data: Record<string, unknown> };
      body.data.fee = fee;
      body.data.totalFee = '-0.2';
      return Response.json(body);
    };
    if (fee !== '-0.2') f.h.behavior.bitgetFeeDetailOverride = [{ feeCoin: 'USDT', totalFee: '-9' }];
    const result = await f.execute();
    assert.equal(result.status, fee === '-0.2' ? 'settled' : 'uncertain');
    assert.equal(f.read().bookedFee, fee === '-0.2' ? '-0.2' : '0');
  }
});

test('L234 挂单首次读到同号累计 3，不能被 canceled 0、空逐笔及后续空列表释放', async t => {
  const f = fixture(t, 'binance');
  f.h.behavior.placeMode = () => ({ fillQty: '0', linger: 1 });
  let lists = 0;
  f.mock.fetch = async (url, init) => {
    const res = await f.h.fetch(url, init);
    if (!new URL(url).pathname.endsWith('/openOrders')) return res;
    lists++;
    const orders = await res.json() as Record<string, unknown>[];
    return Response.json(orders.map(o => ({ ...o, executedQty: '3', status: 'PARTIALLY_FILLED' })));
  };
  const result = await f.execute();
  assert.equal(result.status, 'attention');
  assert.equal(lists, 1);
  assert.equal(f.read().status, 'uncertain');
  assert.equal(f.read().filledQty, '3');
  assert.equal(f.read().bookedFilledQty, '0');
  assert.equal(f.owned(), '0');
  assert.equal((await f.reconcile()).status, 'error');
  assert.equal(f.store.listUnresolvedOrders().length, 1);
  assert.equal(f.h.placedRequests.length, 1);
});

for (const terminal of [false, true]) {
  test(`并发挂单证据在${terminal ? '终态' : '部成'}逐笔读取中从 2 升至 3，拒绝按过时证据入账或对冲`, async t => {
    const f = fixture(t, 'binance');
    f.h.behavior.placeMode = () => ({ fillQty: '2', stayLive: !terminal });
    f.mock.fetch = async (url, init) => {
      const res = await f.h.fetch(url, init);
      if (new URL(url).pathname.endsWith('/userTrades')) {
        const o = f.read();
        observeTaskPending(f.deps, f.account, f.job, [{
          ...o, ordId: o.remoteOrdId!, orderType: 'limit', tif: 'post_only', filledQty: '3', isAlgo: false,
        }]);
        assert.equal(f.read().filledQty, '3');
      }
      return res;
    };
    let updates = 0;
    const result = await f.execute(async () => { updates++; return 'keep'; });
    assert.equal(updates, 0);
    assert.equal(result.status, 'uncertain');
    assert.equal(f.read().filledQty, '3');
    assert.equal(f.read().bookedFilledQty, '0');
    assert.equal(f.owned(), '0');
    assert.equal(f.h.orders[0].status, 'canceled');
    assert.equal(f.h.placedRequests.length, 1);
  });
}

for (const missing of [false, true]) {
  test(`Maker 增量回调耗尽总期限仍在独立预算内按原号撤余，${missing ? '撤后查无待核' : '核实末笔'}，不续发`, async t => {
    const f = fixture(t, 'binance');
    f.deps.settleTimeoutMs = 30;
    f.deps.l234WindowMs = 50;
    f.h.behavior.placeMode = () => ({ fillQty: '2', stayLive: true });
    const events: string[] = [];
    f.deps.onHedgeFailure = () => { events.push('stop'); };
    f.mock.fetch = async (url, init) => {
      const u = new URL(url);
      if (init.method === 'DELETE') {
        const o = f.h.orders[0];
        events.push('cancel-' + u.searchParams.get('orderId'));
        assert.equal(init.signal?.aborted, false);
        f.h.appendFill(o, '1', o.price);
        if (missing) f.h.behavior.queryMode = () => 'not_found';
      } else if (init.method === 'GET' && u.pathname.endsWith('/order')) events.push('query');
      else if (u.pathname.endsWith('/userTrades')) events.push('fills');
      return f.h.fetch(url, init);
    };
    const result = await f.execute(async (o, terminal, budget) => {
      events.push('update-' + terminal + '-' + o.bookedFilledQty);
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1500);
        budget.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return 'keep';
    });
    const maker = f.h.orders[0];
    assert.deepEqual(events, ['query', 'fills', 'update-false-2', 'stop', 'cancel-' + maker.ordId, 'query', ...missing ? [] : ['fills']]);
    assert.equal(maker.status, 'canceled');
    assert.equal(result.status, missing ? 'uncertain' : 'attention');
    assert.equal(f.read().filledQty, '3');
    assert.equal(f.read().bookedFilledQty, missing ? '2' : '3');
    assert.equal(f.owned(), missing ? '2' : '3');
    assert.equal(f.h.placedRequests.length, 1);
  });
}

test('L039 挂单先返回就保存经典同号反证和邻单成交下界，持仓失败不清空也不入账', async t => {
  const f = fixture(t);
  f.h.behavior.placeMode = () => 'timeout_5xx';
  assert.equal((await f.execute()).status, 'uncertain');
  const a = f.read();
  const b = { ...a, clOrdId: 'neighbor-order', symbol: 'SKHYNIXUSDT' as const, side: 'sell' as const,
    remoteOrdId: '889', filledQty: '1' };
  f.store.recordOrderProgress(b, f.job);
  f.h.advance(125_000);
  await f.reconcile();
  await f.reconcile();
  const client = f.deps.getClient('bitget');
  let started!: () => void, finish!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  client.readPendingOrders = async () => {
    started();
    return { orders: [
      { ...a, ordId: '888', orderType: 'limit', tif: 'gtc', filledQty: '2', isAlgo: false },
      { ...b, ordId: b.remoteOrdId, orderType: 'limit', tif: 'post_only', filledQty: '3', isAlgo: false },
    ], algos: [] };
  };
  client.readPositions = async () => {
    await release;
    throw new Error('模拟持仓读取失败');
  };
  const third = f.reconcile();
  await Promise.race([pending, third]);
  await new Promise(resolve => setImmediate(resolve));
  const before = [f.read(), f.store.getOrder(b.clOrdId)!];
  finish();
  assert.equal((await third).status, 'error');
  for (const [first, second] of [before, [f.read(), f.store.getOrder(b.clOrdId)!]]) {
    assert.equal(first.remoteOrdId, '888');
    assert.equal(first.filledQty, '2');
    assert.equal(second.filledQty, '3');
    assert.equal(first.bookedFilledQty, '0');
    assert.equal(second.bookedFilledQty, '0');
  }
  assert.equal(f.read().consecutiveMisses, 0);
  assert.equal(f.owned(), '0');
  assert.equal(f.h.placedRequests.length, 1);
});

async function blockStaleArchive(t: TestContext, unrelated: boolean) {
  const f = fixture(t);
  const creds = f.account.credentials;
  f.h.venues.bitget.uta = true;
  f.h.venues.bitget.uid = creds.bitgetUtaUid = f.account.uid;
  f.h.behavior.placeMode = () => 'timeout_5xx';
  assert.equal((await f.execute()).status, 'uncertain');
  f.h.advance(125_000);
  await f.reconcile();
  await f.reconcile();
  const client = f.deps.getClient('bitget');
  const read = createBitgetUtaPositionLookup({ now: f.h.now, monotonic: f.h.now,
    fetchImpl: async (url, init) => {
      if (unrelated && new URL(url).pathname === '/api/v3/position/current-position' && !f.h.venues.bitget.positions?.length) {
        return Response.json({ code: '00000', requestTime: f.h.now(), data: { list: [{
          category: 'USDT-FUTURES', symbol: 'ETHUSDT', total: '3', holdMode: 'one_way_mode', marginCoin: 'USDT',
          posSide: 'short', marginMode: 'crossed',
        }] } });
      }
      return f.h.fetch(url, init);
    },
  });
  client.readUtaPositions = (account, signal) =>
    read({ ...creds, passphrase: creds.passphrase! }, account.uid, signal, () => {});
  let observed = false;
  f.mock.fetch = async (url, init) => {
    if (new URL(url).pathname === '/api/v3/trade/unfilled-strategy-orders') {
      await new Promise(resolve => setImmediate(resolve));
      f.h.advance(10);
      f.h.venues.bitget.positions = [{ symbol: KORU_SYMBOL, signedQty: '2' }];
      const result = await client.readUtaPositions!(f.account, AbortSignal.timeout(5000));
      observed = result.rows.length === 1;
    }
    return f.h.fetch(url, init);
  };
  const result = await f.reconcile();
  assert.ok(observed);
  assert.equal(result.status, 'error');
  assert.match(result.message, /空仓回报时间未晚于/);
  assert.equal(f.read().consecutiveMisses, 0);
  assert.equal(f.store.listUnresolvedOrders()[0]?.clOrdId, f.read().clOrdId);
  assert.equal(f.h.placedRequests.length, 1);
}

test('L039 Bitget UTA 显式空列表后策略单等待期间出现实仓，禁止归档原号', async t => {
  await blockStaleArchive(t, false);
});

test('L039 Bitget UTA 只见无关合约后又收到原单合约实仓，禁止归档原号', async t => {
  await blockStaleArchive(t, true);
});

test('L039 Bitget UTA 查无归档前挂单尚未读完时空仓证据失效，保留原单待核', async t => {
  const f = fixture(t);
  f.account.credentials.bitgetUtaUid = f.account.uid;
  f.h.venues.bitget.uta = true;
  f.h.venues.bitget.uid = f.account.uid;
  f.h.behavior.placeMode = () => 'timeout_5xx';
  assert.equal((await f.execute()).status, 'uncertain');
  f.h.advance(125_000);
  await f.reconcile();
  await f.reconcile();
  const client = f.deps.getClient('bitget');
  let valid = true, attempts = 0;
  client.readUtaPositions = async () => ({
    rows: [], confirm() {
      attempts++;
      if (!valid) throw new Error('空仓复核已失效');
    },
  });
  client.readPendingOrders = async () => {
    await new Promise(resolve => setImmediate(resolve));
    valid = false;
    return { orders: [], algos: [] };
  };
  assert.equal((await f.reconcile()).status, 'error');
  assert.equal(attempts, 1);
  assert.equal(f.read().consecutiveMisses, 0);
  assert.equal(f.store.listUnresolvedOrders()[0]?.clOrdId, f.read().clOrdId);
  assert.equal(f.h.placedRequests.length, 1);
});

test('L039 Bitget UTA 人工核单等待挂单时取消，不能按查无归档或触发撤单', async t => {
  const f = fixture(t);
  f.account.credentials.bitgetUtaUid = f.account.uid;
  f.h.venues.bitget.uta = true;
  f.h.venues.bitget.uid = f.account.uid;
  f.h.behavior.placeMode = () => 'timeout_5xx';
  assert.equal((await f.execute()).status, 'uncertain');
  f.h.advance(125_000);
  await f.reconcile();
  await f.reconcile();
  const client = f.deps.getClient('bitget');
  const controller = new AbortController();
  client.readPendingOrders = async () => {
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    return { orders: [], algos: [] };
  };
  const order = f.read();
  const result = await reconcileUncertainOrder(f.deps, f.store.getJob(f.job.id)!, order, f.account, controller.signal);
  assert.equal(controller.signal.aborted, true);
  assert.equal(result.status, 'error');
  assert.equal(f.store.listUnresolvedOrders()[0]?.clOrdId, order.clOrdId);
  assert.equal(f.read().consecutiveMisses, 0);
  assert.equal(f.requests.some(r => r.includes('/cancel-order')), false);
  assert.equal(f.h.placedRequests.length, 1);
});

test('L039 挂单读取结束后旧分页回调失效，即使持仓请求尚未结束也不能冻结或改写邻单', async t => {
  const f = fixture(t);
  f.account.credentials.bitgetUtaUid = f.account.uid;
  f.h.venues.bitget.uta = true;
  f.h.venues.bitget.uid = f.account.uid;
  f.h.behavior.placeMode = () => 'timeout_5xx';
  assert.equal((await f.execute()).status, 'uncertain');
  const b = { ...f.read(), clOrdId: 'neighbor-order', remoteOrdId: '987' };
  f.store.recordOrderProgress(b, f.job);
  f.h.advance(125_000);
  await f.reconcile();
  await f.reconcile();
  const client = f.deps.getClient('bitget');
  let started!: () => void, finish!: () => void, fire!: () => void;
  const pending = new Promise<void>(resolve => { started = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  client.readPendingOrders = async (_credentials, _sig, _mode, onRow) => {
    fire = () => onRow!({ category: 'USDT-FUTURES', symbol: b.symbol, ordId: b.remoteOrdId, clOrdId: 'different' });
    started();
    return { orders: [], algos: [] };
  };
  client.readPositions = async () => { await release; return []; };
  const third = f.reconcile();
  await Promise.race([pending, third]);
  await new Promise(resolve => setImmediate(resolve));
  finish();
  fire();
  assert.equal((await third).status, 'cleared');
  assert.deepEqual(f.store.getOrder(b.clOrdId), b);
  const updated = { ...b, filledQty: '3', bookedFilledQty: '3' };
  f.store.recordOrderProgress(updated);
  fire();
  assert.deepEqual(f.store.getOrder(b.clOrdId), updated);
});
