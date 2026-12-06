import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsterClient, RequestBudget } from '../src/aster/client.ts';
import { AsterTradingConnector } from '../src/aster/trading.ts';
import { createAsterUnwind, type UnwindTaskOrdersView } from '../src/aster/unwind.ts';
import { openUnwindStore, type UnwindOrderRecord, type UnwindTaskRecord } from '../src/aster/unwind-store.ts';
import type { UnwindLeg, UnwindOrderState, UnwindTaskStatus } from '../src/aster/unwind-contracts.ts';
import { ContractError } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { createReadTokens } from '../src/read-token.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';
import { CREDENTIALS, LONG, MAIN, NOW, SHORT } from './aster-fake.ts';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tp-unwind-orders-'));
  const venueCalls: string[] = [];
  const fetchImpl = async (url: string) => { venueCalls.push(url); throw new Error('逐笔委托读取不得联系交易所'); };
  const client = new AsterClient({ budget: new RequestBudget({ limitPerMinute: 600, adlReserve: 100 }), fetchImpl: fetchImpl as never });
  const trading = new AsterTradingConnector({ client, credentials: id => CREDENTIALS.get(id)! });
  const engine = createAsterUnwind({
    dir,
    trading,
    pairs: () => [{ id: 'xau', enabled: true, mainAccountId: MAIN.user, long: LONG.user, short: SHORT.user }],
    positionsView: () => ({ available: true, refreshMs: 15_000, maxAgeMs: 45_000, checkedAt: NOW, pairs: [] }),
    hasOpenAdl: () => false,
    isWriterActive: () => true,
    assertWriter: () => undefined,
    notify: () => undefined,
    now: () => NOW,
    log: () => undefined,
  });
  const store = openUnwindStore(dir);
  return {
    dir, engine, store, venueCalls,
    cleanup() { engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function taskRecord(id: string, status: UnwindTaskStatus, sellQty: string, buyQty: string, at = NOW - 60_000): UnwindTaskRecord {
  const leg = (accountId: string, pairSide: 'long' | 'short', positionSide: 'LONG' | 'SHORT', filledQty: string) => ({
    accountId, pairSide, positionSide, initialQty: '10', targetQty: '10', actualQty: '0', filledAtActualQty: '0',
    filledQty, filledNotional: '0', missingFillPrice: false, missingFillCount: 0, pauseReason: null,
  });
  return {
    id, pairId: 'xau', symbol: 'XAGUSD1', quoteAsset: 'USD1', tickSize: '0.01', quantityStep: '0.01', minQuantity: '0.01',
    maxQuantity: '100000', minNotional: '5', minPrice: '0.01', maxPrice: '2000', status,
    config: { mode: 'flatten', timeInForce: 'GTX', markGuard: true, targetQty: null, clipQty: '1', maxImbalanceQty: '2', improveTicks: 0, skewTicks: 2, minGapTicks: 1, intervalMs: 3000 },
    sellLong: leg(LONG.user, 'long', 'LONG', sellQty), buyShort: leg(SHORT.user, 'short', 'SHORT', buyQty),
    market: null, reason: null, consecutiveGtxMisses: 0, lastSceneAt: at, createdAt: at, updatedAt: at, closedAt: at,
  };
}

function orderRecord(taskId: string, clientOrderId: string, leg: UnwindLeg, opts: {
  at: number; filled?: string; avg?: string | null; state?: UnwindOrderState; settled?: boolean; quantity?: string;
}): UnwindOrderRecord {
  return {
    clientOrderId, taskId, leg, accountId: leg === 'sellLong' ? LONG.user : SHORT.user, symbol: 'XAGUSD1',
    side: leg === 'sellLong' ? 'sell' : 'buy', positionSide: leg === 'sellLong' ? 'LONG' : 'SHORT', timeInForce: 'GTX',
    price: leg === 'sellLong' ? '44.10' : '44.02', quantity: opts.quantity ?? '1', orderId: `9${clientOrderId.length}${opts.at % 1000}`,
    filledQuantity: opts.filled ?? '0', averagePrice: opts.avg === undefined ? (opts.filled && opts.filled !== '0' ? '44.05' : null) : opts.avg,
    state: opts.state ?? 'canceled', settled: opts.settled ?? true, cancels: 1, cancelNotSentSince: null, queries: 0, unknownMissingReads: 0,
    note: null, preparedAt: opts.at, sentAt: opts.at + 5, createdAt: opts.at, updatedAt: opts.at + 10,
  };
}

const readAll = (engine: ReturnType<typeof setup>['engine'], taskId: string, limit: string) => {
  const pages: UnwindTaskOrdersView[] = [];
  let cursor: string | null = null;
  do {
    const page = engine.views.taskOrders(taskId, { cursor, limit });
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor && pages.length < 50);
  return pages;
};

test('拆单逐笔委托分页：超过一页、同时间按 rowid、无重复无漏项、不串任务，翻页期间新增委托不进入固定上界', () => {
  const ctx = setup();
  try {
    const taskId = randomUUID(), otherId = randomUUID();
    const ids: string[] = [];
    ctx.store.tx(() => {
      ctx.store.insertTask(taskRecord(taskId, 'completed', '60', '60'));
      ctx.store.insertTask(taskRecord(otherId, 'canceled', '0', '0', NOW - 120_000));
      for (let i = 0; i < 120; i++) {
        const id = `unw-page-${String(i).padStart(3, '0')}`;
        ids.push(id);
        // Four orders share each timestamp so ties must be broken by rowid.
        ctx.store.insertOrder(orderRecord(taskId, id, i % 2 ? 'buyShort' : 'sellLong', { at: NOW - 100_000 + Math.floor(i / 4), filled: '1', state: 'filled' }));
        if (i % 10 === 0) ctx.store.insertOrder(orderRecord(otherId, `unw-other-${i}`, 'sellLong', { at: NOW - 100_000 + Math.floor(i / 4) }));
      }
    });
    const first = ctx.engine.views.taskOrders(taskId, { cursor: null, limit: '50' });
    assert.equal(first.orders.length, 50);
    assert.equal(first.total, 120);
    assert.ok(first.nextCursor);
    // A late insert for the same task while paging stays outside this listing.
    ctx.store.insertOrder(orderRecord(taskId, 'unw-late', 'sellLong', { at: NOW - 100_000 + 10, filled: '1', state: 'filled' }));
    const rest = (() => {
      const pages: UnwindTaskOrdersView[] = [];
      let cursor: string | null = first.nextCursor;
      while (cursor) { const page = ctx.engine.views.taskOrders(taskId, { cursor, limit: '50' }); pages.push(page); cursor = page.nextCursor; }
      return pages;
    })();
    assert.deepEqual(rest.map(p => p.orders.length), [50, 20]);
    assert.ok(rest.every(p => p.total === 120));
    const seen = [first, ...rest].flatMap(p => p.orders.map(o => o.clientOrderId));
    assert.equal(new Set(seen).size, 120);
    assert.deepEqual([...seen].sort(), [...ids].sort());
    // Newest first; ties keep insertion (rowid) order.
    const expected = [...ids].map((id, i) => ({ id, at: Math.floor(i / 4), i })).sort((a, b) => b.at - a.at || a.i - b.i).map(x => x.id);
    assert.deepEqual(seen, expected);
    assert.equal(first.legTotals!.sellLong.filledQty, '60');
    assert.equal(first.legTotals!.buyShort.filledQty, '60');
    // A fresh listing includes the late order.
    const fresh = readAll(ctx.engine, taskId, '100');
    assert.equal(fresh[0]!.total, 121);
    assert.equal(fresh.flatMap(p => p.orders).length, 121);
    assert.equal(readAll(ctx.engine, otherId, '100')[0]!.total, 12);
    assert.equal(ctx.venueCalls.length, 0);
  } finally { ctx.cleanup(); }
});

test('拆单逐笔委托：部分成交后取消、缺均价与未结清按原记录显示，逐笔合计与任务汇总对不上时不修正', () => {
  const ctx = setup();
  try {
    const taskId = randomUUID();
    ctx.store.tx(() => {
      ctx.store.insertTask(taskRecord(taskId, 'canceled', '0.5', '1'));
      ctx.store.insertOrder(orderRecord(taskId, 'unw-partial-sell', 'sellLong', { at: NOW - 50_000, filled: '0.4', avg: '44.1', state: 'canceled' }));
      ctx.store.insertOrder(orderRecord(taskId, 'unw-missing-sell', 'sellLong', { at: NOW - 49_000, filled: '0', state: 'expired' }));
      ctx.store.insertOrder(orderRecord(taskId, 'unw-buy-full', 'buyShort', { at: NOW - 48_000, filled: '0.7', avg: '44', state: 'filled', quantity: '0.7' }));
      ctx.store.insertOrder(orderRecord(taskId, 'unw-buy-noprice', 'buyShort', { at: NOW - 47_000, filled: '0.3', avg: null, state: 'unknown', settled: false }));
    });
    const view = ctx.engine.views.taskOrders(taskId, { cursor: null, limit: null });
    assert.equal(view.final, true);
    assert.equal(view.task.status, 'canceled');
    assert.equal(view.nextCursor, null);
    assert.equal(view.limit, 50);
    const partial = view.orders.find(o => o.clientOrderId === 'unw-partial-sell')!;
    assert.deepEqual([partial.state, partial.filledQuantity, partial.quantity, partial.averagePrice, partial.settled],
      ['canceled', '0.4', '1', '44.1', true]);
    const noPrice = view.orders.find(o => o.clientOrderId === 'unw-buy-noprice')!;
    assert.deepEqual([noPrice.averagePrice, noPrice.settled, noPrice.state, noPrice.fillReportAt, noPrice.exhausted], [null, false, 'unknown', null, null]);
    assert.deepEqual(view.legTotals, {
      sellLong: { orders: 2, filledOrders: 1, filledQty: '0.4', unsettledOrders: 0, missingPriceOrders: 0 },
      buyShort: { orders: 2, filledOrders: 2, filledQty: '1', unsettledOrders: 1, missingPriceOrders: 1 },
    });
    assert.equal(view.task.sellLong.filledQty, '0.5');
    assert.equal(view.task.buyShort.filledQty, '1');
    const text = JSON.stringify(view);
    assert.ok(!text.includes(LONG.user) && !text.includes(SHORT.user) && !text.includes(MAIN.user));
    assert.equal(partial.account, `***${LONG.user.slice(-4)}`);
    assert.equal(ctx.venueCalls.length, 0);
  } finally { ctx.cleanup(); }
});

test('拆单逐笔委托：任务不存在或超过保留期被清理时返回不可用，翻页参数越界拒绝', () => {
  const ctx = setup();
  try {
    const unavailable = (id: string) => assert.throws(() => ctx.engine.views.taskOrders(id, { cursor: null, limit: null }),
      (error: unknown) => error instanceof ContractError && error.status === 404 && error.code === 'unwind_task_unavailable' && /不可用/.test(error.message));
    unavailable(randomUUID());
    const oldId = randomUUID();
    const old = taskRecord(oldId, 'completed', '1', '1', NOW - 100 * 86_400_000);
    ctx.store.tx(() => {
      ctx.store.insertTask(old);
      ctx.store.insertOrder(orderRecord(oldId, 'unw-old', 'sellLong', { at: old.createdAt, filled: '1', state: 'filled' }));
    });
    assert.equal(ctx.engine.views.taskOrders(oldId, { cursor: null, limit: null }).total, 1);
    ctx.store.prune(NOW - 90 * 86_400_000);
    unavailable(oldId);
    const liveId = randomUUID();
    ctx.store.insertTask(taskRecord(liveId, 'completed', '0', '0'));
    const empty = ctx.engine.views.taskOrders(liveId, { cursor: null, limit: null });
    assert.deepEqual([empty.total, empty.orders.length, empty.legTotals!.sellLong.orders], [0, 0, 0]);
    for (const limit of ['0', '101', 'abc', '-1']) {
      assert.throws(() => ctx.engine.views.taskOrders(liveId, { cursor: null, limit }), (e: unknown) => e instanceof ContractError && e.status === 400);
    }
    for (const cursor of ['', 'x', '1-2', '1-2-3-4', '99999999999999999-1-1']) {
      assert.throws(() => ctx.engine.views.taskOrders(liveId, { cursor, limit: null }), (e: unknown) => e instanceof ContractError && e.status === 400);
    }
    assert.throws(() => ctx.engine.views.taskOrders('not-a-task', { cursor: null, limit: null }), (e: unknown) => e instanceof ContractError && e.status === 400);
    assert.equal(ctx.venueCalls.length, 0);
  } finally { ctx.cleanup(); }
});

test('拆单逐笔委托 HTTP：未登录拒绝、只读令牌拒绝、登录会话可读且账户打码，不存在返回不可用', async () => {
  const ctx = setup();
  const harness = createHarness();
  const executor = createExecutor({ store: harness.store, connectors: [], environment: 'simulated', now: () => NOW });
  executor.acquire();
  const readTokens = createReadTokens({ dir: ctx.dir });
  const issued = readTokens.generate({ name: 'mcp', scopes: ['public', 'system', 'portfolio'] });
  const cookieValue = 'test_cookie_value_1234567890';
  const server = createExecutorServer({ executor, accessToken: 'access_tok_12345', session: cookieValue, readTokens, views: { asterUnwind: ctx.engine.views } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const cookie = `pa_executor_session_${port}=${cookieValue}`;
  try {
    const taskId = randomUUID();
    ctx.store.tx(() => {
      ctx.store.insertTask(taskRecord(taskId, 'completed', '1', '1'));
      ctx.store.insertOrder(orderRecord(taskId, 'unw-http-sell', 'sellLong', { at: NOW - 10_000, filled: '1', state: 'filled' }));
      ctx.store.insertOrder(orderRecord(taskId, 'unw-http-buy', 'buyShort', { at: NOW - 9_000, filled: '1', state: 'filled' }));
    });
    const path = `${base}/api/aster/unwind/${taskId}/orders?limit=1`;
    assert.equal((await fetch(path)).status, 401);
    assert.equal((await fetch(path, { headers: { authorization: `Bearer ${issued.token}` } })).status, 403);
    const okRes = await fetch(path, { headers: { cookie } });
    assert.equal(okRes.status, 200);
    const raw = await okRes.text();
    assert.ok(!raw.includes(LONG.user) && !raw.includes(SHORT.user) && !raw.includes(MAIN.user));
    const page = JSON.parse(raw) as UnwindTaskOrdersView;
    assert.deepEqual([page.total, page.orders.length, page.orders[0]!.clientOrderId], [2, 1, 'unw-http-buy']);
    const next = await fetch(`${base}/api/aster/unwind/${taskId}/orders?limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`, { headers: { cookie } });
    const second = await next.json() as UnwindTaskOrdersView;
    assert.deepEqual([second.orders[0]!.clientOrderId, second.nextCursor], ['unw-http-sell', null]);
    const missing = await fetch(`${base}/api/aster/unwind/${randomUUID()}/orders`, { headers: { cookie } });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { code: string }).code, 'unwind_task_unavailable');
    const badLimit = await fetch(`${base}/api/aster/unwind/${taskId}/orders?limit=500`, { headers: { cookie } });
    assert.equal(badLimit.status, 400);
    assert.equal((await fetch(path, { method: 'POST', headers: { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' }, body: '{}' })).status >= 400, true);
    assert.equal(ctx.venueCalls.length, 0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    ctx.cleanup();
  }
});
