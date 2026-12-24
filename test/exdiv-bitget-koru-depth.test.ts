import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sub } from '../src/decimal.ts';
import { createBitgetKoruEngine } from '../src/exdiv-arb/bitget-koru/engine.ts';
import { BitgetKoruError, KORU_SYMBOL, type BitgetKoruPreview } from '../src/exdiv-arb/bitget-koru/types.ts';
import type { FetchLike } from '../src/live/http.ts';
import { createFakeBitgetKoruHarness } from './helpers/fake-bitget-koru.ts';

// 两所中价均为 99.99，目标为 100 股。Bitget 卖一只够 1 股，余下 99 股仍在 25 bp 内。
const targetKoruUsd = 9_999;
const cost = 10_019.80;
const depthCost = (qty: number) => Math.min(qty, 1) * 100 + Math.max(qty - 1, 0) * 100.20;
let seq = 0;

async function fixture(t: TestContext, cap = 11_000) {
  const dir = mkdtempSync(join(tmpdir(), 'bk-depth-'));
  const h = createFakeBitgetKoruHarness();
  const key = `${process.pid}-${++seq}`;
  h.venues.bitget.uid = `depth-bg-${key}`;
  h.venues.binance.uid = `depth-bn-${key}`;
  h.behavior.bookPrices = { KORUUSDT: { bid: '99.98', ask: '100.00', mark: '99.99', index: '99.99' } };
  const book = { thin: true, thinOnReserve: false, nextAsk: '' };
  // 逐笔回报也使用这两档价格，避免用替身默认的一档成交掩盖账本或额度错误。
  h.behavior.placeMode = (venue, body) => venue === 'bitget' && body.side === 'buy'
    ? { fillQty: '0', stayLive: true } : 'fill';
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const res = await h.fetch(url, init);
    if (book.nextAsk && init.method === 'POST' && u.pathname.endsWith('/fapi/v1/order')) {
      // Binance 已实成、回执还未交付。只在这时改变对冲侧行情，价差本身保持不变。
      h.behavior.bookPrices = { KORUUSDT: { bid: (Number(book.nextAsk) - 0.10).toFixed(2), ask: book.nextAsk } };
    }
    if (u.pathname.endsWith('/mix/market/merge-depth') && u.searchParams.get('symbol') === KORU_SYMBOL && book.thin) {
      const payload = await res.json() as { data: { asks: string[][] } };
      payload.data.asks = [['100.00', '1'], ['100.20', '99']];
      return Response.json(payload);
    }
    if (u.pathname.endsWith('/mix/order/place-order')) {
      const o = h.orders.at(-1);
      if (o?.venue === 'bitget' && o.side === 'buy' && o.status === 'live') {
        if (book.thin && Number(o.qty) > 1) {
          h.appendFill(o, '1', '100');
          h.appendFill(o, sub(o.qty, '1'), '100.20');
        } else h.appendFill(o, o.qty, '100');
      }
    }
    return res;
  };
  const quotas: { module: number; bg: number; bn: number }[] = [];
  const atSend: number[] = [];
  let covered = 0;
  h.behavior.onPlaceHook = () => { atSend.push(covered); };
  const engine = createBitgetKoruEngine({
    dataDir: dir, now: h.now, fetch, maxChaseAttempts: 1, chaseWaitMs: 0,
    reserveL205QuotaGroup: p => {
      const value = (venue: string) => Number(p.legs.find(l => l.venue === venue && l.symbol === KORU_SYMBOL)?.notionalUsd);
      const q = { module: Number(p.moduleNotionalUsd), bg: value('bitget'), bn: value('binance') };
      quotas.push(q);
      covered = Math.min(q.module, q.bg);
      if (book.thinOnReserve) book.thin = true;
      return { blocked: false };
    },
    releaseL205Quota: () => { covered = 0; },
  });
  const keep = setInterval(() => {}, 1000);
  t.after(async () => {
    try {
      engine.beginStop();
      await engine.settled();
      engine.close();
    } finally {
      clearInterval(keep);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await engine.configureBitgetAccount({ source: 'dedicated', apiKey: 'fake-bg-key', apiSecret: 'fake-bg-secret',
    passphrase: 'fake-bg-pass' }, { requestId: 'depth-bg' });
  await engine.configureBinanceAccount({ source: 'dedicated', accountMode: 'standard', apiKey: 'fake-bn-key',
    apiSecret: 'fake-bn-secret' }, { requestId: 'depth-bn' });
  await engine.saveConfig({
    counterVenue: 'binance', makerVenue: 'binance', hynixRatio: 0, sliceIntervalSec: 0, maxSlippageBps: 25,
    caps: { bitgetPerContractUsd: cap }, fees: { bitgetTakerBps: 6, binanceMakerBps: 0 },
    dividendTerms: { inSettlementQueue: true, snapshotTimeUtc8: '2026-12-29 05:00', basis: 'announced', expectedDividendPct: 8 },
  }, { requestId: 'depth-config' });
  await engine.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'depth-confirm' });
  const refresh = () => engine.refreshMarket({ force: true });
  await refresh();
  const prepare = async (sliceUsd = 11_000, close = false, target = targetKoruUsd) => {
    const params = close ? { fullClose: true, sliceUsd } : { targetKoruUsd: target, sliceUsd };
    const pre: BitgetKoruPreview = await (close ? engine.previewClose(params) : engine.previewOpen(params));
    const payload = { ...params, previewId: pre.previewId, requestDigest: pre.requestDigest,
      expectedTermsRevision: pre.expectedTermsRevision, expectedTermsHash: pre.requiresTermsHash ?? undefined };
    const execute = () => close ? engine.executeClose(payload, { requestId: 'depth-close' })
      : engine.executeOpen(payload, { requestId: 'depth-open' });
    return { pre, execute };
  };
  return { h, engine, book, quotas, atSend, prepare, refresh };
}

test('纯 KORU 卖一名义恰好等于硬帽，扫至卖二后越帽，拒绝确认且两所零发单', async t => {
  const f = await fixture(t, 10_000);
  const { pre, execute } = await f.prepare(10_000);
  assert.equal(pre.totalKoruShares, '100');
  assert.equal(pre.ok, false);
  assert.match(pre.blockers.join('；'), /硬帽/);
  await assert.rejects(execute, (e: unknown) => e instanceof BitgetKoruError && ['gate_blocked', 'preview_stale'].includes(e.code));
  assert.equal(f.h.placedRequests.length, 0);
  assert.equal(f.quotas.length, 0);
});

test('两档成本进入预览、IM、费用与 L205 单侧预留，按两笔成交核清，降低硬帽后仍可只减', async t => {
  const f = await fixture(t);
  const { pre, execute } = await f.prepare();
  assert.equal(pre.ok, true, pre.blockers.join('；'));
  assert.equal(pre.totalKoruShares, '100');
  const market = pre.legs.find(l => l.venue === 'bitget')!;
  assert.equal(market.orderType, 'market');
  assert.equal(Number(market.limitPrice), 100);
  assert.equal(market.notionalUsd, cost);
  assert.equal(pre.totalKoruUsd, cost);
  assert.equal(market.estimatedFeeUsd, 6.01);
  assert.equal(pre.estimatedFeeUsd, 6.01);
  assert.ok(pre.projectedRisk.bitgetKoruNotionalUsd >= cost);
  assert.ok(pre.projectedRisk.bitgetImUsd >= 133.60); // 离线首档 75 倍，按分取整。
  const { job } = await execute();
  assert.equal(job.status, 'completed', job.message ?? '');
  assert.equal(f.quotas.length, 1);
  const q = f.quotas[0];
  assert.equal(q.module, Math.max(q.bg, q.bn));
  assert.ok(q.bg >= cost && q.bn >= 10_000 && q.module < 11_000);
  assert.deepEqual(f.atSend, [q.bg, q.bg]);
  const hedge = job.orders.find(o => o.venue === 'bitget')!;
  assert.equal(hedge.bookedFilledQty, '100');
  assert.equal(Number(hedge.avgPx), 100.198);
  assert.equal(Object.keys(hedge.fillsByTradeId).length, 2);

  await f.engine.saveConfig({ caps: { bitgetPerContractUsd: 9_000 } }, { requestId: 'depth-lower-cap' });
  f.h.venues.bitget.availableUsd = 0;
  await f.refresh();
  const close = await f.prepare(11_000, true);
  assert.equal(close.pre.ok, true, close.pre.blockers.join('；'));
  const result = await close.execute();
  assert.equal(result.job.status, 'completed', result.job.message ?? '');
  assert.ok(result.job.orders.every(o => o.reduceOnly));
  assert.equal(f.quotas.length, 1);
  assert.deepEqual(f.h.venues.bitget.positions, []);
  assert.deepEqual(f.h.venues.binance.positions, []);
});

test('可用保证金只够第一档估算的 IM 和费用时，市价腿不能放行', async t => {
  const f = await fixture(t);
  // 一档估算 133.33 + 6.00，已知两档至少 133.60 + 6.01，另须覆盖允许滑点。
  f.h.venues.bitget.availableUsd = 139.50;
  await f.refresh();
  const { pre } = await f.prepare();
  assert.equal(pre.ok, false);
  assert.match(pre.blockers.join('；'), /可用保证金不足/);
  assert.equal(f.h.placedRequests.length, 0);
});

test('硬帽足够但扫档成本超过单批额，必须安全拆分或在挂单前拒绝', async t => {
  const f = await fixture(t);
  const { pre, execute } = await f.prepare(10_000);
  if (!pre.ok) {
    assert.match(pre.blockers.join('；'), /单批|分批|上限/);
    assert.equal(f.h.placedRequests.length, 0);
    return;
  }
  const { job } = await execute();
  if (!f.h.orders.length) {
    assert.notEqual(job.status, 'completed');
    assert.match(job.message ?? '', /单批|分批|上限/);
    return;
  }
  for (const o of f.h.orders) {
    const leg = pre.legs.find(l => l.venue === o.venue)!;
    assert.ok(depthCost(Number(o.qty)) <= 10_000, `${o.venue} 单笔 ${o.qty} 股越额`);
    assert.ok(Number(leg.budgetPrice) * Number(o.qty) <= 10_000);
  }
  assert.equal(job.status, 'completed', job.message ?? '');
  assert.equal(f.h.orders.filter(o => o.venue === 'bitget').reduce((sum, o) => sum + Number(o.filledQty), 0), 100);
});

test('预览后卖一价不变、深度变贵，旧摘要失效且未发单', async t => {
  const f = await fixture(t);
  f.book.thin = false;
  await f.refresh();
  const { pre, execute } = await f.prepare();
  assert.equal(pre.ok, true, pre.blockers.join('；'));
  assert.equal(pre.totalKoruUsd, 10_000);
  f.book.thin = true;
  await f.refresh();
  const updated = await f.prepare();
  assert.equal(updated.pre.ok, true, updated.pre.blockers.join('；'));
  assert.notEqual(pre.requestDigest, updated.pre.requestDigest);
  await assert.rejects(execute, (e: unknown) => e instanceof BitgetKoruError && e.code === 'preview_stale');
  assert.equal(f.h.placedRequests.length, 0);
});

test('确认并预留后卖一缩量，挂单前须覆盖最新对冲成本，不能按原较低额度继续发单', async t => {
  const f = await fixture(t);
  f.book.thin = false;
  f.book.thinOnReserve = true;
  await f.refresh();
  const { pre, execute } = await f.prepare();
  assert.equal(pre.ok, true, pre.blockers.join('；'));
  assert.equal(pre.totalKoruUsd, 10_000);
  const { job } = await execute();
  assert.equal(f.book.thin, true);
  assert.ok(f.quotas.length > 0);
  if (!f.h.orders.length) {
    assert.notEqual(job.status, 'completed');
    assert.equal(f.h.placedRequests.length, 0);
    return;
  }
  assert.ok(f.atSend.every(amount => amount >= cost), '确认后对冲变贵，挂单和对冲均须有足够预留');
});

for (const [bid, ask, budget, qty, nextAsk, inside] of [
  ['100.00', '100.10', '100.35', '24.98', '100.11', true],
  ['100.00', '100.10', '100.35', '24.98', '100.35', true],
  ['100.00', '100.10', '100.35', '24.98', '100.36', false],
  ['103.90', '104.00', '104.26', '24.05', '104.26', true],
  ['103.90', '104.00', '104.26', '24.05', '104.27', false],
] as const) {
  test(`BN 挂空成交后 BG 卖一从 ${ask} 到 ${nextAsk}，${inside ? '已预留两腿滑点且完成对冲' : '超过 25bp 停发并留残腿'}`, async t => {
    const f = await fixture(t);
    f.book.thin = false;
    f.book.nextAsk = nextAsk;
    f.h.behavior.placeMode = () => 'fill';
    f.h.behavior.bookPrices = { KORUUSDT: { bid, ask } };
    await f.refresh();
    const { pre, execute } = await f.prepare(5000, false, 2500);
    assert.equal(pre.ok, true, pre.blockers.join('；'));
    assert.equal(pre.totalKoruShares, qty);
    assert.ok(pre.legs.every(l => Number(l.limitPrice) === Number(ask) && Number(l.budgetPrice) === Number(budget)));
    const { job, state } = await execute();
    assert.equal(f.quotas.length, 1);
    for (const amount of [f.quotas[0].bg, f.quotas[0].bn]) {
      assert.ok(amount >= Number(qty) * Number(budget) - 1e-8 && amount <= 5000);
    }
    assert.equal(job.status, inside ? 'completed' : 'attention', job.message ?? '');
    assert.equal(state.exposure.balanced, inside);
    assert.equal(f.h.placedRequests.length, inside ? 2 : 1);
    if (inside) {
      assert.equal(job.orders[1].orderType, 'market');
      assert.equal(job.orders[1].bookedFilledQty, qty);
      assert.equal(Number(job.orders[1].avgPx), Number(nextAsk));
    } else assert.match(job.message ?? '', /滑点|预留/);
  });
}
