import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { defaultAccountPositionRecord, openBitgetKoruStore } from '../src/exdiv-arb/bitget-koru/store.ts';
import { bitgetSign } from '../src/live/bitget-signing.ts';
import { ALL_SYMBOLS, KORU_SYMBOL, SKHYNIX_SYMBOL } from '../src/exdiv-arb/bitget-koru/types.ts';
import type { FetchLike } from '../src/live/http.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

type Maker = 'binance' | 'bitget';
let seq = 0;
async function fixture(t: TestContext, makerVenue: Maker, hynixRatio = 1.5, chaseWaitMs = 0) {
  const h = createFakeBitgetKoruHarness();
  const key = `${process.pid}-${++seq}`;
  const dir = mkdtempSync(join(tmpdir(), 'bk-uta-parallel-'));
  const bg = h.venues.bitget;
  bg.uid = `uta-bg-${key}`;
  bg.uta = true;
  h.venues.binance.uid = `uta-bn-${key}`;
  const net = { fetch: h.fetch };
  const calls: string[] = [];
  const fetch: FetchLike = (url, init) => {
    const path = new URL(url);
    if (path.hostname === 'api.bitget.com') calls.push(path.pathname);
    return net.fetch(url, init);
  };
  const create = () => {
    const store = openBitgetKoruStore(dir, h.now);
    const engine = createBitgetKoruEngine({ dataDir: dir, now: h.now, monotonic: h.now, store, fetch, chaseWaitMs, maxChaseAttempts: 1, handoffMinGapMs: 5 });
    return { store, engine };
  };
  let ctx = create();
  const close = async () => {
    ctx.engine.beginStop();
    await ctx.engine.settled();
    ctx.engine.close();
    ctx.store.close();
  };
  const keep = setInterval(() => {}, 1_000);
  t.after(async () => {
    try { await close(); } finally { clearInterval(keep); rmSync(dir, { recursive: true, force: true }); }
  });
  const restart = async () => {
    await close();
    ctx = create();
    await ctx.engine.refreshMarket({ force: true });
    await ctx.engine.tickAuto();
  };
  const { engine } = ctx;
  await engine.configureBitgetAccount({ source: 'dedicated', apiKey: 'fake-bg-key', apiSecret: 'fake-bg-secret',
    passphrase: 'fake-bg-pass' }, { requestId: 'uta-bg' });
  await engine.configureBinanceAccount({ source: 'dedicated', accountMode: 'standard', apiKey: 'fake-bn-key',
    apiSecret: 'fake-bn-secret' }, { requestId: 'uta-bn' });
  await engine.saveConfig({
    counterVenue: 'binance', makerVenue, hynixRatio, hynixSplitMode: 'split_50_50', sliceIntervalSec: 0,
    dividendTerms: { inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8 },
  }, { requestId: 'uta-config' });
  await engine.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'uta-confirm' });
  await engine.refreshMarket({ force: true });

  const prepare = async (close = false, sliceUsd = 5000, targetKoruUsd = 1001) => {
    const params = close ? { fullClose: true, sliceUsd } : { targetKoruUsd, sliceUsd };
    const pre = await (close ? ctx.engine.previewClose(params) : ctx.engine.previewOpen(params));
    assert.equal(pre.ok, true, pre.blockers.join('；'));
    assert.equal(pre.parallel?.makerVenue, makerVenue);
    const payload = { ...params, previewId: pre.previewId, requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision, expectedTermsHash: pre.requiresTermsHash ?? undefined };
    const execute = () => close ? ctx.engine.executeClose(payload, { requestId: 'uta-close' })
      : ctx.engine.executeOpen(payload, { requestId: 'uta-open' });
    return { pre, execute };
  };
  return { h, bg, calls, net, prepare, restart, get engine() { return ctx.engine; }, get store() { return ctx.store; } };
}

test('Bitget UTA 四腿开仓复核只认后读的同户零资产证据，非零或过期时两组均不发单', async t => {
  const f = await fixture(t, 'bitget');
  const positionPath = '/api/v3/position/current-position', assetsPath = '/api/v3/account/assets';
  const responses: string[] = [];
  let imr = '0', age = 0;
  let positions: unknown = {};
  f.net.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === positionPath || path === assetsPath) {
      responses.push(path);
      const followUp = path === assetsPath && responses.at(-2) === positionPath;
      if (path === positionPath || followUp) {
        const headers = new Headers(init.headers);
        const query = path === positionPath ? 'category=USDT-FUTURES' : '';
        assert.equal(init.method, 'GET');
        assert.equal(new URL(url).searchParams.toString(), query);
        assert.equal(init.body, undefined);
        assert.equal(headers.get('ACCESS-TIMESTAMP'), String(f.h.now()));
        assert.equal(headers.get('ACCESS-SIGN'), bitgetSign('fake-bg-secret', String(f.h.now()), 'GET', path, query, ''));
      }
      const data = path === positionPath ? positions : {
        effEquity: '30000', imr: followUp ? imr : '0', mmr: '0', unrealisedPnl: '0', positionValue: '0',
      };
      return Response.json({ code: '00000', requestTime: f.h.now() - (followUp ? age : 0), data });
    }
    return f.h.fetch(url, init);
  };
  const preview = async () => {
    responses.length = 0;
    f.h.advance(100);
    await f.engine.refreshMarket({ force: true });
    return f.engine.previewOpen({ targetKoruUsd: 1001 });
  };
  const pre = await preview();
  assert.equal(pre.ok, true, pre.blockers.join());
  assert.deepEqual(responses.slice(-3), [assetsPath, positionPath, assetsPath]);
  positions = { list: null };
  imr = '0.0001';
  assert.equal((await preview()).ok, false);
  assert.deepEqual(responses.slice(-3), [assetsPath, positionPath, assetsPath]);
  imr = '0';
  age = 100;
  assert.equal((await preview()).ok, false);
  age = 0;
  assert.equal((await preview()).ok, true);
  positions = { list: [] };
  assert.equal((await preview()).ok, true);
  assert.deepEqual(responses.slice(-2), [assetsPath, positionPath]);
  const { execute } = await f.prepare();
  positions = {};
  imr = '0.00001';
  responses.length = 0;
  await assert.rejects(execute(), /锁内账户快照读取失败/);
  assert.deepEqual(responses.slice(-3), [assetsPath, positionPath, assetsPath]);
  assert.equal(f.store.listUnresolvedOrders().length, 0);
  assert.equal(f.store.listActiveJobs().length, 0);
  assert.equal(f.h.placedRequests.length, 0);
});

async function handoffCases(t: TestContext, cases: string[]) {
  for (const reason of cases) {
    const f = await fixture(t, 'bitget');
    const rec = f.store.listPoolAccounts('bitget')[0]!;
    const multi = reason.endsWith('multi'), explicit = reason.startsWith('list');
    if (multi) {
      // 先核对 Bitget 再核对对手户，在后一个账户的等待期间变更前一个账户。
      const list = f.store.listPoolAccounts.bind(f.store);
      t.mock.method(f.store, 'listPoolAccounts', (venue?: Parameters<typeof list>[0]) => list(venue).reverse());
    }
    const owned = defaultAccountPositionRecord('bitget', rec.uid, rec.accountId, rec.kind, f.h.now());
    owned.ownedQtyBySymbol[KORU_SYMBOL] = '2';
    owned.status = 'attention';
    owned.attentionReason = '只减后实仓未收敛，请先按原号核对';
    owned.reductionPending = true;
    f.store.saveAccountPosition(owned);
    const before = f.store.listAccountPositions();
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const sent = new Promise<void>(resolve => { started = resolve; });
    const concurrent = reason === 'position' || (explicit && !reason.endsWith('clean'));
    let pendingIdle = concurrent;
    let inHandoff = false, plans = 0, proofs = 0;
    let idle: Promise<unknown> | undefined;
    f.net.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      const ok = (data: unknown) => Response.json({ code: '00000', requestTime: f.h.now(), data });
      if (path === '/api/v3/position/current-position') {
        if (pendingIdle) {
          pendingIdle = false;
          started();
          await gate;
          f.bg.positions = [{ symbol: KORU_SYMBOL, signedQty: '2' }];
          return f.h.fetch(url, init);
        }
        if (reason.startsWith('list-other') || reason === 'list-zero') {
          return ok({ list: [{ category: 'USDT-FUTURES', marginCoin: 'USDT', holdMode: 'one_way_mode',
            marginMode: 'crossed', posSide: 'long', symbol: reason === 'list-zero' ? KORU_SYMBOL : 'ETHUSDT',
            total: reason === 'list-zero' ? '0' : '3' }] });
        }
        return ok(explicit ? { list: [] } : {});
      }
      if (inHandoff && path === '/api/v3/account/assets') {
        proofs++;
        return ok({ effEquity: '30000', positionValue: '0', imr: '0', mmr: '0', unrealisedPnl: '0' });
      }
      if (inHandoff && path === '/api/v3/trade/unfilled-strategy-orders' && ++plans === 2) {
        await new Promise(resolve => setImmediate(resolve));
        if (concurrent && !multi) {
          f.h.advance(10);
          release();
          await idle;
        } else if (reason === 'binding') f.store.upsertPoolAccount({ ...rec, uta: undefined });
      }
      if (multi && plans === 2 && new URL(url).hostname.includes('binance')) {
        if (reason === 'multi') f.store.upsertPoolAccount({ ...rec, uta: undefined });
        else {
          f.h.advance(10);
          release();
          await idle;
        }
      }
      return f.h.fetch(url, init);
    };
    if (pendingIdle) {
      idle = f.engine.refreshMarket({ force: true });
      await sent;
      await new Promise(resolve => setImmediate(resolve));
    }
    inHandoff = true;
    const handoff = f.engine.handoff({ mode: 'flat_confirm', accountId: multi ? undefined : rec.accountId }, { requestId: 'uta-handoff-' + reason });
    if (reason.endsWith('clean')) {
      assert.equal((await handoff).job.status, 'completed');
      assert.equal(f.store.getAccountPosition('bitget', rec.uid)?.status, 'flat');
    } else {
      await assert.rejects(handoff, multi ? /交接核验失效，未变更归属/ : /未变更归属/, reason);
      assert.equal(proofs, explicit ? 0 : 2);
      assert.equal(plans, 2);
      assert.deepEqual(f.store.getAccountPosition('bitget', rec.uid), owned);
      assert.deepEqual(f.store.listAccountPositions(), before);
    }
    assert.equal(f.h.placedRequests.length, 0);
  }
}

test('Bitget UTA 四腿交接等待第二次挂单时收到实仓或换绑，保留原归属', { timeout: 15000 }, async t => {
  await handoffCases(t, ['position', 'binding', 'multi', 'clean', 'list', 'list-multi', 'list-clean']);
});

test('UTA-FILTER 四腿只见无关合约或目标零仓时仍复核并发实仓，原归属整批保留', async t => {
  await handoffCases(t, ['list-other-clean', 'list-other', 'list-other-multi', 'list-zero']);
});

for (const maker of ['binance', 'bitget'] as const) {
  test(`Bitget UTA 由 ${maker} 挂单，三合约开平同股反向，V3 只减、逐笔和委托类型与预览一致`, async t => {
    const f = await fixture(t, maker);
    // 让平仓后的空列表有严格晚于开仓实仓的交易所时间。相同毫秒的反例单独验证。
    f.net.fetch = (url, init) => {
      if (new URL(url).pathname === '/api/v3/position/current-position') f.h.advance(1);
      return f.h.fetch(url, init);
    };
    for (const close of [false, true]) {
      const { pre, execute } = await f.prepare(close);
      assert.equal(pre.legs.length, 6);
      f.calls.length = 0;
      const { job, state } = await execute();
      assert.equal(job.status, 'completed', job.message ?? '');
      assert.equal(job.orders.length, 6);
      assert.ok(state.exposure.balanced);
      for (const symbol of ALL_SYMBOLS) {
        const bg = job.orders.find(o => o.symbol === symbol && o.venue === 'bitget')!;
        const bn = job.orders.find(o => o.symbol === symbol && o.venue === 'binance')!;
        const body = f.h.placedRequests.find(r => r.venue === 'bitget' && r.body.clientOid === bg.clOrdId)!.body;
        const market = maker === 'binance';
        assert.equal(bg.orderType, market ? 'market' : 'post_only');
        assert.equal(bn.orderType, market ? 'post_only' : 'market');
        assert.equal((market ? bg : bn).makerClOrdId, (market ? bn : bg).clOrdId);
        assert.equal(bg.side, (symbol === KORU_SYMBOL) !== close ? 'buy' : 'sell');
        assert.notEqual(bg.side, bn.side);
        assert.equal(bg.bookedFilledQty, bn.bookedFilledQty);
        assert.equal(bg.bookedFilledQty, pre.legs.find(l => l.venue === 'bitget' && l.symbol === symbol)!.shares);
        assert.equal(bg.reduceOnly, close);
        assert.equal(bn.reduceOnly, close);
        assert.equal(Object.keys(bg.fillsByTradeId).length, 1);
        assert.equal(body.category, 'USDT-FUTURES');
        assert.equal(body.marginMode, 'crossed');
        assert.equal(body.qty, bg.qty);
        assert.equal(body.reduceOnly, close ? 'yes' : 'no');
        assert.equal(body.orderType, market ? 'market' : 'limit');
        assert.equal(body.timeInForce, market ? undefined : 'post_only');
        assert.equal('price' in body, !market);
      }
      for (const path of ['place-order', 'order-info', 'fills', 'unfilled-orders']) assert.ok(f.calls.includes('/api/v3/trade/' + path));
      assert.ok(!f.calls.some(p => p.startsWith('/api/v2/mix/order/')));
      assert.equal(f.store.listUnresolvedOrders().length, 0);
    }
    assert.deepEqual(f.bg.positions, []);
    assert.deepEqual(f.h.venues.binance.positions, []);
  });

  test(`Bitget UTA ${maker} 挂单先成交 4 股，撤前末笔 6 股分别市价对冲并按原号核清`, async t => {
    const { h, net, prepare } = await fixture(t, maker, 0);
    h.behavior.placeMode = venue => venue === maker ? { fillQty: '4', stayLive: true } : 'fill';
    const events: string[] = [];
    h.behavior.onPlaceHook = (venue, body) => {
      if (venue !== maker) events.push(`${h.orders[0].status}:${body.qty ?? body.quantity}`);
    };
    net.fetch = async (url, init) => {
      const path = new URL(url);
      if (init.method === 'DELETE' || path.pathname === '/api/v3/trade/cancel-order') {
        const id = maker === 'bitget' ? JSON.parse(String(init.body)).orderId : path.searchParams.get('orderId');
        events.push('cancel:' + id);
        h.appendFill(h.orders[0], '6', maker === 'bitget' ? '99.90' : '100.20');
      }
      return h.fetch(url, init);
    };
    const { job, state } = await (await prepare()).execute();
    assert.equal(job.status, 'completed', job.message ?? '');
    assert.deepEqual(events, ['partially_filled:4', 'cancel:' + h.orders[0].ordId, 'filled:6']);
    assert.equal(job.orders.length, 3);
    const lead = job.orders.find(o => o.clOrdId === h.orders[0].clOrdId)!;
    assert.equal(Object.keys(lead.fillsByTradeId).length, 2);
    assert.equal(lead.bookedFilledQty, '10');
    assert.deepEqual(job.orders.filter(o => o.makerClOrdId === lead.clOrdId).map(o => o.bookedFilledQty).sort(), ['4', '6']);
    assert.equal(state.exposure.balanced, true);
  });
}

async function tierFixture(t: TestContext) {
  const f = await fixture(t, 'binance');
  f.h.behavior.bookPrices = { KORUUSDT: { bid: '99.95', ask: '100.05', index: '100', mark: '100' } };
  f.bg.positions = [{ symbol: KORU_SYMBOL, signedQty: '4' }];
  f.bg.utaLeverage = '25';
  f.net.fetch = async (url, init) => {
    const path = new URL(url);
    if (path.pathname === '/api/v3/position/current-position') f.h.advance(1);
    if (path.pathname === '/api/v3/market/position-tier' && path.searchParams.get('symbol') === KORU_SYMBOL) {
      return Response.json({ code: '00000', data: [
        { tier: '1', minTierValue: '0', maxTierValue: '500', leverage: '50', mmr: '0.005' },
        { tier: '2', minTierValue: '500', maxTierValue: '1200', leverage: '5', mmr: '0.04' },
      ] });
    }
    return f.h.fetch(url, init);
  };
  await f.engine.refreshMarket({ force: true });
  return f;
}

test('Bitget UTA 预览按外仓和实际杠杆拒绝跨档，5× 可开，升至 25× 后仍可只减模块归属', async t => {
  const f = await tierFixture(t);
  const blocked = await f.engine.previewOpen({ targetKoruUsd: 700 });
  assert.equal(blocked.ok, false);
  assert.match(blocked.blockers.join(), /KORUUSDT 超出统一账户已核实档位（当前杠杆可开上限 500 USD）/);
  assert.equal(f.h.placedRequests.length, 0);
  f.bg.utaLeverage = '5';
  await f.engine.refreshMarket({ force: true });
  const open = await f.prepare(false, 5000, 700);
  const leg = open.pre.legs.find(l => l.venue === 'bitget' && l.symbol === KORU_SYMBOL)!;
  assert.equal(leg.shares, '7');
  assert.equal(Number(leg.budgetPrice), 100.30);
  const { job } = await open.execute();
  assert.equal(job.status, 'completed', job.message ?? '');
  assert.equal(f.bg.positions!.find(p => p.symbol === KORU_SYMBOL)?.signedQty, '11');
  f.bg.utaLeverage = '25';
  await f.engine.refreshMarket({ force: true });
  const close = await (await f.prepare(true)).execute();
  assert.equal(close.job.status, 'completed', close.job.message ?? '');
  assert.ok(close.job.orders.every(o => o.reduceOnly));
  assert.deepEqual(f.bg.positions, [{ symbol: KORU_SYMBOL, signedQty: '4' }]);
  assert.deepEqual(f.h.venues.binance.positions, []);
  assert.ok(!f.calls.includes('/api/v3/account/set-leverage'));
});

for (const target of [700, 400]) {
  test(`Bitget UTA 已有 400 USD，新增 ${target} USD，首批复核实际杠杆从 5× 变成 25× 时两组零发单`, async t => {
    const f = await tierFixture(t);
    f.bg.utaLeverage = '5';
    await f.engine.refreshMarket({ force: true });
    const { execute } = await f.prepare(false, 5000, target);
    let settings = 0;
    const fetch = f.net.fetch;
    f.net.fetch = (url, init) => {
      // 首次在锁内核对预览时仍为 5×。第二次在首批整组复核时才收紧。
      if (new URL(url).pathname === '/api/v3/account/settings' && ++settings === 2) f.bg.utaLeverage = '25';
      return fetch(url, init);
    };
    const { job } = await execute();
    assert.ok(settings >= 2);
    assert.match(job.message ?? '', /KORUUSDT 超出统一账户已核实档位（当前杠杆可开上限 500 USD）/);
    assert.notEqual(job.status, 'completed');
    assert.equal(f.h.placedRequests.length, 0);
    assert.equal(f.h.orders.length, 0);
  });
}

for (const reason of ['settings', 'tier', 'margin'] as const) {
  const issue = reason === 'tier' ? '首档不支持当前杠杆' : '每组单独可开、两组总额不足';
  test(`Bitget UTA 首批 ${reason} 变化后${issue}，两所零发单`, async t => {
    const f = await fixture(t, 'binance');
    // KORU ≈ 1001 USD、海力士 ≈ 1500 USD。10× 时两组分别需要约 100 和 150，合计 250。
    // 可用额 180 时两组独立检查都会通过，同时不会触发偏离额度缩量。
    if (reason === 'margin') f.bg.utaLeverage = '10';
    else f.h.behavior.bitgetBalanceOverride = { imr: '24820' };
    await f.engine.refreshMarket({ force: true });
    const { execute } = await f.prepare();
    f.calls.length = 0;
    // 锁内核对预览时仍是原值，直到首批整组校验才变更。
    let reads = 0;
    const endpoint = reason === 'margin' ? '/api/v3/account/assets' : '/api/v3/account/settings';
    if (reason === 'tier') f.bg.utaTierLeverage = '10';
    f.net.fetch = (url, init) => {
      if (new URL(url).pathname === endpoint && ++reads === 2) {
        if (reason === 'settings') f.bg.utaLeverage = '10';
        if (reason === 'margin') f.h.behavior.bitgetBalanceOverride = { imr: '24820' };
      }
      return f.h.fetch(url, init);
    };
    const result = await execute();
    assert.equal(f.h.placedRequests.length, 0, result.job.message ?? '');
    assert.notEqual(result.job.status, 'completed');
    assert.match(result.job.message ?? '', reason === 'tier' ? /当前杠杆可开上限 0 USD/ : /保证金不足/);
    assert.ok(reads >= 2);
    assert.ok(f.calls.filter(p => p === '/api/v3/market/position-tier').length >= ALL_SYMBOLS.length);
  });
}

test('Bitget UTA 市价委托采用 V3 单笔数量上限，不能按经典大单上限直接发 10 股', async t => {
  const f = await fixture(t, 'binance', 0);
  f.bg.utaMarketMaxQty = '4';
  await f.engine.refreshMarket({ force: true });
  const { pre, execute } = await f.prepare();
  assert.equal(pre.sliceCount, 3);
  const { job } = await execute();
  assert.equal(job.status, 'completed', job.message ?? '');
  const markets = f.h.orders.filter(o => o.venue === 'bitget');
  assert.equal(markets.length, 3);
  assert.ok(markets.every(o => o.orderType === 'market' && Number(o.qty) <= 4));
  assert.equal(markets.reduce((n, o) => n + Number(o.filledQty), 0), 10);
  assert.ok(f.calls.includes('/api/v3/market/instruments'));
});

// 冻结原单跨过自动恢复、错误和查无。只有人工复核拿到原号完整详情后方可撤余。
async function verifyOwnerFreeze(f: Awaited<ReturnType<typeof fixture>>, beforeAck = false) {
  const { h, calls } = f;
  const maker = h.orders.find(o => o.venue === 'bitget' && o.symbol === KORU_SYMBOL)!;
  const issued = h.placedRequests.length;
  const check = () => {
    const local = f.store.getOrder(maker.clOrdId)!;
    assert.equal(local.ownerConflict, true);
    assert.equal(local.status, 'uncertain');
    assert.equal(local.remoteOrdId, beforeAck ? null : maker.ordId);
    assert.equal(maker.status, 'live');
    assert.equal(calls.includes('/api/v3/trade/cancel-order'), false);
    assert.equal(h.placedRequests.length, issued);
  };
  check();
  f.net.fetch = h.fetch;
  h.behavior.queryMode = () => 'not_found';
  h.advance(130_000);
  await f.restart();
  check();
  for (const mode of ['not_found', 'error_500'] as const) {
    h.behavior.queryMode = venue => venue === 'bitget' ? mode : 'normal';
    const result = await f.engine.reconcile({}, { requestId: 'uta-unconfirmed-' + mode });
    assert.equal(result.job.status, 'attention');
    check();
  }
  h.behavior.queryMode = undefined;
  await f.engine.reconcile({}, { requestId: 'uta-manual-verified' });
  assert.equal(maker.status, 'canceled');
  assert.equal(calls.filter(p => p === '/api/v3/trade/cancel-order').length, 1);
  assert.equal(h.placedRequests.length, issued);
}

for (const conflict of [false, true]) {
  test(`Bitget UTA 海力士第二批发出前 KORU 先见挂单后到回执，${conflict ? '详情异主冻结到重启后' : '按原号继续'}`, async t => {
    const f = await fixture(t, 'bitget', 1.5, 200);
    const { h } = f;
    const { pre, execute } = await f.prepare(false, 1300, 2400);
    assert.equal(pre.sliceCount, 2);
    let release!: () => void;
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const timeout = setTimeout(release, 6000);
    t.after(() => clearTimeout(timeout));
    let earlyId: string | null | undefined;
    h.behavior.placeMode = (venue, body) => venue === 'bitget' && body.symbol === KORU_SYMBOL
      && !h.orders.some(o => o.symbol === KORU_SYMBOL) ? { fillQty: '0', stayLive: true } : 'fill';
    f.net.fetch = async (url, init) => {
      const res = await h.fetch(url, init);
      const maker = h.orders.find(o => o.venue === 'bitget' && o.symbol === KORU_SYMBOL);
      if (!maker) return res;
      const path = new URL(url).pathname;
      if (conflict && path === '/api/v3/trade/order-info') {
        const ack = await res.json() as { data: { orderId: string; clientOid: string } };
        if (ack.data.orderId === maker.ordId) ack.data.clientOid = 'manual-1';
        return Response.json(ack);
      }
      if (path !== '/api/v3/trade/place-order' || maker.status !== 'live') return res;
      if (JSON.parse(String(init.body)).clientOid === maker.clOrdId) {
        await proceed;
        if (!conflict) h.appendFill(maker, maker.qty, maker.price);
      } else if (h.orders.filter(o => o.venue === 'bitget' && o.symbol === SKHYNIX_SYMBOL).length === 2) {
        earlyId = f.store.getOrder(maker.clOrdId)?.remoteOrdId;
        release();
      }
      return res;
    };
    const { job, state } = await execute();
    const koru = h.orders.filter(o => o.symbol === KORU_SYMBOL);
    assert.equal(earlyId, koru[0].ordId, job.message ?? '');
    if (conflict) {
      assert.equal(job.status, 'attention');
      assert.equal(koru.length, 1);
      await verifyOwnerFreeze(f);
    } else {
      assert.equal(job.status, 'completed', job.message ?? '');
      assert.equal(h.orders.length, 12);
      assert.equal(state.exposure.balanced, true);
    }
  });
}

test('Bitget UTA 回执前活单列表出现同客户号异合约，不能认领异单或被迟到回执解冻', async t => {
  const f = await fixture(t, 'bitget');
  const { h } = f;
  h.behavior.placeMode = (venue, body) => venue === 'bitget' && body.symbol === KORU_SYMBOL
    ? { fillQty: '0', stayLive: true } : 'fill';
  let release!: () => void;
  const proceed = new Promise<void>(resolve => { release = resolve; });
  const timeout = setTimeout(release, 6000);
  t.after(() => clearTimeout(timeout));
  let beforeAck = false;
  f.net.fetch = async (url, init) => {
    const res = await h.fetch(url, init);
    const path = new URL(url).pathname;
    const maker = h.orders.find(o => o.venue === 'bitget' && o.symbol === KORU_SYMBOL);
    if (!maker) return res;
    if (path === '/api/v3/trade/place-order' && JSON.parse(String(init.body)).clientOid === maker.clOrdId) {
      await proceed;
      beforeAck = f.store.getOrder(maker.clOrdId)?.ownerConflict === true;
    }
    if (path !== '/api/v3/trade/unfilled-orders') return res;
    const ack = await res.json() as { data: { list: { clientOid: string; symbol: string; orderId: string }[] } };
    const row = ack.data.list.find(r => r.clientOid === maker.clOrdId);
    if (row) {
      row.symbol = SKHYNIX_SYMBOL;
      row.orderId = '987654321';
      setImmediate(release);
    }
    return Response.json(ack);
  };
  const { job } = await (await f.prepare(false, 1300, 2400)).execute();
  assert.equal(beforeAck, true, job.message ?? '');
  assert.equal(job.status, 'attention');
  assert.equal(h.orders.filter(o => o.symbol === KORU_SYMBOL).length, 1);
  await verifyOwnerFreeze(f, true);
});

for (const source of ['order-info', 'unfilled-orders'] as const) {
  test(`Bitget UTA 首次详情正常，${source} 后报同号异主，不能用首笔证据撤余`, async t => {
    const f = await fixture(t, 'bitget', 0, 2500);
    f.h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
    let details = 0, changed = false;
    f.net.fetch = async (url, init) => {
      const res = await f.h.fetch(url, init);
      const path = new URL(url).pathname;
      if (path === '/api/v3/trade/order-info') details++;
      if (path !== '/api/v3/trade/' + source || details < (source === 'order-info' ? 2 : 1)) return res;
      const ack = await res.json() as { data: { clientOid: string; list: { clientOid: string }[] } };
      const row = source === 'order-info' ? ack.data : ack.data.list[0];
      if (row) {
        changed = true;
        row.clientOid = 'manual-1';
      }
      return Response.json(ack);
    };
    const { job } = await (await f.prepare()).execute();
    assert.equal(changed, true, job.message ?? '');
    assert.equal(job.status, 'attention');
    assert.equal(f.h.orders.length, 1);
    await verifyOwnerFreeze(f);
  });
}

test('Bitget UTA 两组首单同时缺少逐笔时保留两张原单，不得按累计量对冲或续批', async t => {
  const f = await fixture(t, 'bitget');
  f.h.behavior.fillsEmptyWhenFilled = { bitget: true };
  const { job } = await (await f.prepare(false, 1300, 2400)).execute();
  assert.equal(job.status, 'attention');
  const orders = f.h.orders;
  assert.equal(orders.length, 2);
  assert.ok(orders.every(o => o.venue === 'bitget' && o.orderType === 'post_only' && o.status === 'filled'));
  assert.deepEqual(orders.map(o => o.symbol).sort(), [KORU_SYMBOL, SKHYNIX_SYMBOL]);
  assert.deepEqual(f.store.listUnresolvedOrders().map(o => o.clOrdId).sort(), orders.map(o => o.clOrdId).sort());
  f.h.behavior.fillsEmptyWhenFilled = {};
  await f.restart();
  for (const order of orders) assert.equal(f.store.getOrder(order.clOrdId)?.bookedFilledQty, order.filledQty);
  assert.equal(f.h.placedRequests.length, 2);
});

test('Bitget UTA 重启接管时首次发现委托归属冲突，已落盘的受理回执不能授权撤余', async t => {
  const f = await fixture(t, 'bitget', 0);
  f.h.behavior.placeMode = () => ({ fillQty: '0', stayLive: true });
  f.net.fetch = async (url, init) => {
    if (/\/api\/v3\/trade\/(order-info|cancel-order)/.test(url)) throw new Error('模拟受理后断网');
    return f.h.fetch(url, init);
  };
  const { job } = await (await f.prepare()).execute();
  assert.equal(job.status, 'attention');
  const maker = f.h.orders[0];
  assert.equal(maker.status, 'live');
  const local = f.store.getOrder(maker.clOrdId)!;
  assert.equal(local.remoteOrdId, maker.ordId);
  assert.ok(!local.ownerConflict);
  f.calls.length = 0;
  f.net.fetch = f.h.fetch;
  f.h.behavior.queryMismatchClOrdId = { bitget: true };
  await f.restart();
  assert.ok(f.calls.includes('/api/v3/trade/order-info'));
  f.h.behavior.queryMismatchClOrdId = {};
  await verifyOwnerFreeze(f);
});

test('Bitget UTA 市价对冲丢回执时，按原客户号与逐笔确认，不补发第二张市价单', async t => {
  const f = await fixture(t, 'binance', 0);
  const refs: string[] = [];
  f.net.fetch = async (url, init) => {
    const path = new URL(url);
    const res = await f.h.fetch(url, init);
    if (path.pathname === '/api/v3/trade/place-order') throw new Error('模拟市价单 ACK 丢失');
    if (path.pathname === '/api/v3/trade/order-info') refs.push(path.searchParams.get('clientOid') ?? '');
    return res;
  };
  const { job, state } = await (await f.prepare()).execute();
  const market = f.h.orders[1];
  assert.equal(market.orderType, 'market');
  assert.equal(refs[0], market.clOrdId);
  assert.equal(f.h.placedRequests.length, 2);
  assert.equal(job.status, 'completed', job.message ?? '');
  assert.equal(state.exposure.balanced, true);
  const local = f.store.getOrder(market.clOrdId)!;
  assert.equal(local.remoteOrdId, market.ordId);
  assert.equal(local.bookedFilledQty, '10');
  assert.equal(Object.keys(local.fillsByTradeId).length, 1);
});
