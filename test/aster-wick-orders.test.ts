// Read-only order evidence for closed aster-wick positions (docs/aster-wick.md section 12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { asterWickHttp } from '../src/aster-wick/http.ts';
import { positionOrdersView, type WickOrderDetailRow, type WickPositionOrdersView } from '../src/aster-wick/order-detail.ts';
import { openWickStore, type WickStore } from '../src/aster-wick/store.ts';
import type { WickHedgeRecord, WickOrderRecord, WickPositionRecord } from '../src/aster-wick/types.ts';
import type { AsterWickViews } from '../src/service/aster-wick.ts';

const POS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const OPEN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const T0 = 1_700_000_000_000;

const withStore = async (fn: (store: WickStore) => Promise<void> | void) => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-aster-wick-detail-'));
  const store = openWickStore(dir, () => T0);
  try { await fn(store); } finally {
    store.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows WAL handle lag */ }
  }
};

function position(id: string, over: Partial<WickPositionRecord> = {}): WickPositionRecord {
  return {
    id, mode: 'live', symbol: 'ALGOUSDT', direction: 'long_aster', status: 'closed',
    asterQty: '140', asterAvgPrice: '0.2', asterNotional: '28', asterCloseNotional: '28.14', binanceNotional: '28.14', binanceCloseNotional: '28',
    asterClosedQty: '140', asterCloseAvgPrice: '0.201', binanceQty: '140', binanceAvgPrice: '0.201', binanceClosedQty: '140', binanceCloseAvgPrice: '0.2',
    residualQty: '0', entrySpreadBps: 50, exitSpreadBps: 5, realizedPnlUsd: '0.1', feesUsd: '0.02', netPnlUsd: '0.08',
    openedAt: T0, hedgedAt: T0 + 100, unwindingAt: T0 + 60_000, closedAt: T0 + 120_000, attentionReason: null, updatedAt: T0 + 120_000,
    ...over,
  };
}

function order(id: string, over: Partial<WickOrderRecord> = {}): WickOrderRecord {
  return {
    clientOrderId: id, exchangeOrderId: `ex-${id}`, mode: 'live', symbol: 'ALGOUSDT', role: 'catch', tier: 1, side: 'buy',
    price: '0.2', qty: '100', filledQty: '100', accountedQty: '100', accountedNotional: '20', accountedAt: T0 + 10, reportAt: T0 + 10,
    statusAt: T0 + 10, orderType: 'GTX', avgPrice: '0.2', anchorPrice: '0.21', targetBps: 80, status: 'filled', positionId: POS,
    createdAt: T0, updatedAt: T0 + 10, closedAt: T0 + 10,
    ...over,
  };
}

function hedge(id: string, over: Partial<WickHedgeRecord> = {}): WickHedgeRecord {
  return {
    clientOrderId: id, positionId: POS, mode: 'live', role: 'hedge', attempt: 1, symbol: 'ALGOUSDT', side: 'sell', orderType: 'LIMIT_IOC',
    limitPrice: '0.2', qty: '140', filledQty: '140', avgPrice: '0.201', accountedNotional: '28.14', feeUsd: '0.0113', status: 'filled',
    remoteId: `bn-${id}`, sentAt: T0 + 20, ackAt: T0 + 40, fillTriggerAt: T0 + 15, error: null,
    ...over,
  };
}

const views = (store: WickStore): AsterWickViews => ({
  setup: async () => undefined,
  positionOrders: (id: string, query: Parameters<AsterWickViews['positionOrders']>[1]) => positionOrdersView(store, id, query),
} as unknown as AsterWickViews);

async function callOrders(target: AsterWickViews | undefined, id: string, query: string, access: 'session' | 'read-token' = 'session') {
  const http = asterWickHttp(target);
  const path = `/api/aster-wick/positions/${id}/orders`;
  const route = http.routes.find(r => r.method === 'GET' && r.path instanceof RegExp && r.path.test(path))!;
  assert.ok(route, '委托明细路由须登记');
  const m = (route.path as RegExp).exec(path)!;
  return await route.handle({
    url: new URL(`http://x${path}?${query}`), method: 'GET', params: m.slice(1), signal: new AbortController().signal,
    ...(access === 'session' ? { access: 'session' as const, sessionId: 'sess-1' } : { access: 'read-token' as const }),
    readJson: async () => undefined, guardReply: () => undefined,
  }) as { status: number; body: WickPositionOrdersView };
}

test('委托明细按 (下单时间, 原编号) 分页：同刻多笔无重复无漏项，不串仓位或模式', async () => withStore(async store => {
  store.upsertPosition(position(POS, { asterQty: '500', asterClosedQty: '100' }));
  store.upsertPosition(position(OTHER));
  const ids = ['wk-c1-a', 'wk-c1-b', 'wk-c1-c', 'wk-c2-d', 'wk-c3-e'];
  ids.forEach((id, i) => store.upsertOrder(order(id, { createdAt: T0 + (i < 3 ? 0 : i) })));
  store.upsertOrder(order('wk-u0-f', { role: 'unwind', tier: 0, side: 'sell', createdAt: T0 + 50 }));
  store.upsertOrder(order('wk-c1-shadow', { mode: 'shadow' }));
  store.upsertOrder(order('wk-c1-other', { positionId: OTHER }));
  const target = views(store);

  const seen: string[] = [];
  let after: string | null = null;
  let pages = 0;
  do {
    const qs = new URLSearchParams({ leg: 'aster', limit: '2' });
    if (after) qs.set('after', after);
    const res = await callOrders(target, POS, qs.toString());
    assert.equal(res.status, 200);
    assert.ok(res.body.items.length <= 2);
    seen.push(...res.body.items.map(r => r.clientOrderId));
    after = res.body.nextAfter;
    if (++pages === 1) store.upsertOrder(order('wk-c9-late', { createdAt: T0 + 40 }));
  } while (after && pages < 10);
  assert.deepEqual(seen, [...ids, 'wk-c9-late', 'wk-u0-f'], '翻页期间追加的委托按位置出现，既不重复也不漏');
  assert.equal(new Set(seen).size, seen.length);

  const one = await callOrders(target, POS, 'leg=aster&limit=100');
  const catchTotal = one.body.totals.find(t => t.role === 'catch')!;
  assert.equal(catchTotal.count, 6, '影子模式与其他仓位的委托不计入');
  assert.equal(catchTotal.accountedQty, '600');
  assert.equal(catchTotal.positionQty, '500');
  assert.equal(catchTotal.matches, false);
  assert.ok(one.body.gaps.some(g => g.includes('600') && g.includes('500')), '对不上时如实给出两个数');
}));

test('多次接针与部分成交：逐单数量与记账进度，合计与仓位汇总对平', async () => withStore(async store => {
  store.upsertPosition(position(POS));
  store.upsertOrder(order('wk-c1-a'));
  store.upsertOrder(order('wk-c2-b', {
    tier: 2, createdAt: T0 + 5, filledQty: '40', accountedQty: '40', accountedNotional: '7.96', avgPrice: '0.199', status: 'canceled', closedAt: T0 + 30,
  }));
  store.upsertOrder(order('wk-c3-c', { tier: 3, createdAt: T0 + 6, filledQty: '0', accountedQty: '0', accountedNotional: '0', avgPrice: null, status: 'canceled', closedAt: T0 + 30 }));
  store.upsertOrder(order('wk-u0-d', {
    role: 'unwind', tier: 0, side: 'sell', createdAt: T0 + 60_000, qty: '140', filledQty: '140', accountedQty: '100', accountedNotional: '20.1', avgPrice: '0.201',
  }));
  store.insertHedge(hedge('wh-h1-a'));
  store.insertHedge(hedge('wh-u1-b', { role: 'unwind', side: 'buy', sentAt: T0 + 60_100, avgPrice: '0.2', accountedNotional: '28', feeUsd: '0.0112' }));

  const aster = positionOrdersView(store, POS, { leg: 'aster', after: null, limit: 20, mode: 'live' });
  const byId = new Map(aster.items.map(r => [r.clientOrderId, r] as const));
  assert.equal(byId.get('wk-c2-b')!.tier, 2, '历史 T2 委托只读明细须完整兼容保留');
  assert.equal(byId.get('wk-c3-c')!.tier, 3, '历史 T3 委托只读明细须完整兼容保留');
  assert.equal(byId.get('wk-c2-b')!.filledNotional, '7.96');
  assert.equal(byId.get('wk-c2-b')!.accounting, 'complete');
  assert.equal(byId.get('wk-c2-b')!.terminal, true);
  assert.equal(byId.get('wk-c3-c')!.filledNotional, '0', '零成交是确定的 0，不是未知');
  assert.equal(byId.get('wk-c3-c')!.feeSource, 'no_fill');
  assert.equal(byId.get('wk-u0-d')!.accounting, 'partial');
  assert.equal(byId.get('wk-c1-a')!.feeUsd, null);
  assert.equal(byId.get('wk-c1-a')!.feeSource, 'not_recorded');
  const [catchTotal, unwindTotal] = aster.totals;
  assert.deepEqual([catchTotal!.role, catchTotal!.filledQty, catchTotal!.accountedQty, catchTotal!.positionQty, catchTotal!.matches], ['catch', '140', '140', '140', true]);
  assert.equal(catchTotal!.filledNotional, '27.96');
  assert.deepEqual([unwindTotal!.role, unwindTotal!.comparedQty, unwindTotal!.positionQty, unwindTotal!.matches], ['unwind', '100', '140', false]);
  assert.ok(aster.gaps.some(g => g.includes('记账未完成')));

  const bn = positionOrdersView(store, POS, { leg: 'binance', after: null, limit: 20, mode: null });
  assert.deepEqual(bn.items.map(r => [r.role, r.venueOrderId, r.feeSource, r.accounting]), [
    ['hedge', 'bn-wh-h1-a', 'estimated', 'complete'], ['unwind', 'bn-wh-u1-b', 'estimated', 'complete'],
  ]);
  assert.ok(bn.totals.every(t => t.matches));
  assert.deepEqual(bn.gaps, []);
}));

test('缺费用与均价证据显示未知，不补零；未确认终态不算结清', async () => withStore(async store => {
  store.upsertPosition(position(POS));
  store.upsertOrder(order('wk-c1-legacy', { filledQty: '140', accountedQty: '140', accountedNotional: null, avgPrice: null, needsStatusCheck: true }));
  store.insertHedge(hedge('wh-h1-nofee', { avgPrice: null, feeUsd: null, accountedNotional: null, status: 'unknown', ackAt: null }));
  store.insertHedge(hedge('wh-h2-zero', { sentAt: T0 + 30, filledQty: '0', avgPrice: null, feeUsd: null, accountedNotional: '0', status: 'canceled' }));

  const aster = positionOrdersView(store, POS, { leg: 'aster', after: null, limit: 20, mode: null });
  const legacy = aster.items[0]!;
  assert.equal(legacy.filledNotional, null);
  assert.equal(legacy.accountedNotional, null);
  assert.equal(legacy.accounting, 'unknown');
  assert.equal(legacy.terminal, false, '待查的旧终态不能显示为已结清');
  assert.equal(aster.totals[0]!.filledNotional, null, '有一笔缺证时合计金额为未知');

  const bn = positionOrdersView(store, POS, { leg: 'binance', after: null, limit: 20, mode: null });
  const [nofee, zero] = bn.items as [WickOrderDetailRow, WickOrderDetailRow];
  assert.deepEqual([nofee.feeUsd, nofee.feeSource, nofee.filledNotional, nofee.accounting, nofee.terminal], [null, 'missing', null, 'unknown', false]);
  assert.deepEqual([zero.feeUsd, zero.feeSource, zero.filledNotional, zero.accounting, zero.terminal], [null, 'no_fill', '0', 'complete', true]);
  assert.ok(bn.gaps.some(g => g.includes('缺费用证据')));
  assert.ok(bn.gaps.some(g => g.includes('未确认终态')));
}));

test('仓位不存在、模式不符或未结束时明确返回不可用；参数越界拒绝', async () => withStore(async store => {
  store.upsertPosition(position(POS));
  store.upsertPosition(position(OPEN, { status: 'hedged', closedAt: null }));
  const target = views(store);
  const rejects = async (id: string, query: string, status: number, code: string) => {
    await assert.rejects(() => callOrders(target, id, query), (err: unknown) => err instanceof ContractError && err.status === status && err.code === code, `${id}?${query}`);
  };
  await rejects('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'leg=aster', 404, 'position_unavailable');
  await rejects(POS, 'leg=aster&mode=shadow', 404, 'position_unavailable');
  await rejects(OPEN, 'leg=binance', 409, 'position_open');
  await rejects(POS, 'leg=both', 400, 'invalid_leg');
  await rejects(POS, 'leg=aster&limit=101', 400, 'invalid_limit');
  await rejects(POS, 'leg=aster&after=bad', 400, 'invalid_cursor');
  const empty = await callOrders(target, POS, 'leg=binance&mode=live');
  assert.deepEqual(empty.body.items, []);
  assert.equal(empty.body.nextAfter, null);
}));

test('委托明细只对登录会话开放：只读令牌拒绝且不触达数据', async () => withStore(async store => {
  store.upsertPosition(position(POS));
  let touched = false;
  const target = { setup: async () => undefined, positionOrders: () => { touched = true; return {}; } } as unknown as AsterWickViews;
  await assert.rejects(
    () => callOrders(target, POS, 'leg=aster', 'read-token'),
    (err: unknown) => err instanceof ContractError && err.status === 403 && err.code === 'read_token_forbidden',
  );
  await assert.rejects(() => callOrders(undefined, POS, 'leg=aster', 'read-token'), (err: unknown) => err instanceof ContractError && err.status === 403);
  assert.equal(touched, false);
  assert.equal((await callOrders(undefined, POS, 'leg=aster')).status, 404, '未启用模块时登录会话得到未启用');
}));
