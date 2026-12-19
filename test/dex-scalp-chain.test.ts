// 剥头皮订单的上链时刻（docs/dexspread.md 第 65 节）：应答解析、同步一轮的取舍、落库与读出、汇总。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountHashOf } from '../src/varlighter/entropy-cost.ts';
import { cloidOf } from '../src/varlighter/orders.ts';
import {
  SCALP_CHAIN_AFTER_MS, SCALP_CHAIN_BEFORE_MS, SCALP_CHAIN_FILL_WAIT_MS, SCALP_CHAIN_MAX_TRIES, SCALP_CHAIN_QUERY_MAX, SCALP_CHAIN_RETRY_MS, SCALP_CHAIN_SETTLE_MS,
  SCALP_CHAIN_BACKOFF_MS, SCALP_CHAIN_POLL_MS,
  chainTiming, createScalpChainSchedule, fetchOrderStatus, parseOrderChainTime, syncScalpChain,
} from '../src/varlighter/scalp-chain.ts';
import { SCALP_TELEMETRY_RETENTION_DAYS, summarizeScalpOrders, type StoredScalpOrder } from '../src/varlighter/scalp-telemetry.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';

const T0 = Date.UTC(2026, 11, 6, 12, 0, 0);
const PAIR = 'binance:NVDAUSDT|entropy:NVDA';
const ADDR = `0x${'a'.repeat(40)}`;
const RETENTION = SCALP_TELEMETRY_RETENTION_DAYS * 86_400_000;

const answer = (cloid: string, status: string, extra: { statusTimestamp?: unknown; timestamp?: unknown } = { statusTimestamp: T0 }) => ({
  status: 'order',
  order: { order: { coin: 'io:NVDA', side: 'B', limitPx: '180', sz: '0.0', oid: 7, origSz: '1.0', cloid, ...('timestamp' in extra ? { timestamp: extra.timestamp } : {}) }, status, ...('statusTimestamp' in extra ? { statusTimestamp: extra.statusTimestamp } : {}) },
});

test('查单应答解析：终态取 statusTimestamp，缺了退回 timestamp；查无、还挂着、没有时刻不给时刻；自编号不符与读不懂按失败', () => {
  const cloid = cloidOf(42);
  assert.deepEqual(parseOrderChainTime(answer(cloid, 'iocCancelRejected', { statusTimestamp: T0 + 500, timestamp: T0 + 400 }), cloid), { kind: 'found', at: T0 + 500, status: 'iocCancelRejected' });
  assert.deepEqual(parseOrderChainTime(answer(cloid.toUpperCase().replace('0X', '0x'), 'filled', { statusTimestamp: T0 + 9 }), cloid), { kind: 'found', at: T0 + 9, status: 'filled' }, '自编号不分大小写');
  assert.deepEqual(parseOrderChainTime(answer(cloid, 'filled', { timestamp: T0 + 400 }), cloid), { kind: 'found', at: T0 + 400, status: 'filled' });
  assert.deepEqual(parseOrderChainTime(answer(cloid, 'filled', { statusTimestamp: 'x', timestamp: 0 }), cloid), { kind: 'none', status: 'no_time' });
  assert.deepEqual(parseOrderChainTime(answer(cloid, 'filled', { statusTimestamp: 1.5 }), cloid), { kind: 'none', status: 'no_time' }, '不是整数毫秒不采用');
  assert.deepEqual(parseOrderChainTime({ status: 'unknownOid' }, cloid), { kind: 'none', status: 'unknownOid' });
  assert.deepEqual(parseOrderChainTime(answer(cloid, 'open'), cloid), { kind: 'none', status: 'open' });
  assert.deepEqual(parseOrderChainTime(answer(cloid, 'triggered'), cloid), { kind: 'none', status: 'triggered' });
  assert.equal(parseOrderChainTime(answer(cloidOf(43), 'filled'), cloid).kind, 'bad');
  assert.equal(parseOrderChainTime(answer(cloid, 'filled <script>'), cloid).kind, 'found');
  assert.equal((parseOrderChainTime(answer(cloid, 'filled <script>'), cloid) as { status: string }).status, 'filledscript', '状态文字只留字母数字下划线');
  for (const body of [null, 'x', [], {}, { status: 'order' }, { status: 'order', order: { status: 'filled' } }, { status: 'order', order: { order: { cloid }, status: 5 } }, { status: 'other', order: answer(cloid, 'filled').order }]) {
    assert.equal(parseOrderChainTime(body, cloid).kind, 'bad', JSON.stringify(body));
  }
});

test('单笔延时：没有上链时刻都是 null；应答时刻缺失只给发单到上链', () => {
  assert.deepEqual(chainTiming({ sentAt: 1000, ackAt: 1800, chainAt: 1550 }), { sendToChainMs: 550, chainToAckMs: 250 });
  assert.deepEqual(chainTiming({ sentAt: 1000, ackAt: null, chainAt: 1550 }), { sendToChainMs: 550, chainToAckMs: null });
  assert.deepEqual(chainTiming({ sentAt: 1000, ackAt: 1800, chainAt: null }), { sendToChainMs: null, chainToAckMs: null });
  assert.deepEqual(chainTiming({ sentAt: 1000, ackAt: 1800 }), { sendToChainMs: null, chainToAckMs: null });
});

test('查单请求：只带地址与自编号，POST 到 info；HTTP 非 200 抛错', async () => {
  const calls: { url: string; body: unknown }[] = [];
  const ok = async (url: string, init: RequestInit) => { calls.push({ url, body: JSON.parse(String(init.body)) }); return new Response(JSON.stringify({ status: 'unknownOid' }), { status: 200 }); };
  assert.deepEqual(await fetchOrderStatus(ok, ADDR, cloidOf(5), new AbortController().signal), { status: 'unknownOid' });
  assert.deepEqual(calls, [{ url: 'https://api.hyperliquid.xyz/info', body: { type: 'orderStatus', user: ADDR, oid: cloidOf(5) } }]);
  await assert.rejects(fetchOrderStatus(async () => new Response('slow down', { status: 429 }), ADDR, cloidOf(5), new AbortController().signal), /HTTP 429/);
});

const order = (clientId: number, sentAt: number, filledQty: number, over: Partial<StoredScalpOrder> = {}): StoredScalpOrder => ({
  clientId, pairKey: PAIR, role: 'open', side: 'buy', qty: 1, filledQty, expectedPrice: 180, limitPrice: 180.05, avgPrice: filledQty > 0 ? 180.02 : null,
  slippageBps: filledQty > 0 ? 1 : null, leadMoveBps: 4, signalAt: sentAt - 3, sentAt, ackAt: sentAt + 760, confirmAt: sentAt + 760, confirmSource: 'sync',
  status: filledQty > 0 ? '已成交' : 'Order could not immediately match', prepMs: 3, httpMs: 757, totalMs: 760, submitTransport: 'ws', iocMiss: filledQty <= 0, ...over,
});
const fill = (accountHash: string, tid: number, cloid: string, time: number) => ({
  accountHash, tid, oid: tid, cloid, time, coin: 'io:NVDA', side: 'B', dir: 'Open Long', crossed: true, px: 180, sz: 1, notionalUsd: 180,
  feeUsd: 0.015, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: null, livePositionId: null, livePurpose: null, assumedFeeBps: null, catalogFeeBps: null,
  deployerFeeScale: null, growthMode: null, hlCrossRate: null, hlReferralDiscount: null, hlStakingDiscount: null, hypePriceUsd: null, recordedAt: T0,
});

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'tp-scalp-chain-'));
  const store = openVarLighterStore(join(dir, 'varlighter.sqlite'));
  const hash = accountHashOf(ADDR);
  const state = { now: T0, asked: [] as string[], reply: (cloid: string): unknown => ({ status: 'unknownOid', cloid }) };
  const run = (stopped?: () => boolean) => syncScalpChain({
    store, accountHash: hash, now: () => state.now, retentionMs: RETENTION, stopped,
    readStatus: async cloid => { state.asked.push(cloid); const value = state.reply(cloid); if (value instanceof Error) throw value; return value; },
  });
  const chainOf = (clientId: number) => {
    const row = store.scalpOrdersRecent(0, Number.MAX_SAFE_INTEGER, null, 200).find(item => item.clientId === clientId);
    return row ? { chainAt: row.chainAt, chainSource: row.chainSource } : null;
  };
  const close = () => { store.close(); rmSync(dir, { recursive: true, force: true }); };
  return { store, hash, state, run, chainOf, close };
}

test('同步一轮：成交明细优先且不发请求；没成交的才查单；刚发出的与等成交明细的先不动', async () => {
  const h = harness();
  try {
    const sent = T0 - 60_000;
    h.store.upsertScalpOrder(order(1, sent, 1));                               // 成交，成交明细已同步
    h.store.upsertScalpOrder(order(2, sent + 1_000, 1));                       // 成交，成交明细还没同步，发单不到 10 分钟
    h.store.upsertScalpOrder(order(3, sent + 2_000, 0));                       // 没成交
    h.store.upsertScalpOrder(order(4, T0 - SCALP_CHAIN_SETTLE_MS + 1, 0));     // 刚发出
    h.store.upsertScalpOrder(order(5, T0 - SCALP_CHAIN_FILL_WAIT_MS - 1, 1));  // 成交，过了等待期仍对不上成交明细
    h.store.upsertEntropyFills([fill(h.hash, 1, cloidOf(1), sent + 540), fill(h.hash, 2, cloidOf(1), sent + 900)] as Parameters<typeof h.store.upsertEntropyFills>[0]);
    h.state.reply = cloid => cloid === cloidOf(3)
      ? answer(cloid, 'iocCancelRejected', { statusTimestamp: sent + 2_000 + 610 })
      : answer(cloid, 'filled', { statusTimestamp: T0 - SCALP_CHAIN_FILL_WAIT_MS - 1 + 500 });
    const round = await h.run();
    assert.deepEqual(round, { todo: 4, written: 3, queried: 2, failed: null });
    assert.deepEqual(h.state.asked.sort(), [cloidOf(3), cloidOf(5)].sort(), '只对没成交的与过了等待期的发请求');
    assert.deepEqual(h.chainOf(1), { chainAt: sent + 540, chainSource: 'fill' }, '同一自编号取最早一条成交');
    assert.deepEqual(h.chainOf(2), { chainAt: null, chainSource: null });
    assert.deepEqual(h.chainOf(3), { chainAt: sent + 2_000 + 610, chainSource: 'status' });
    assert.deepEqual(h.chainOf(4), { chainAt: null, chainSource: null });
    assert.deepEqual(h.chainOf(5), { chainAt: T0 - SCALP_CHAIN_FILL_WAIT_MS - 1 + 500, chainSource: 'status' });
    // 第二轮：只剩等成交明细的那一笔，不发请求；成交明细到了就补上。
    h.state.asked.length = 0;
    assert.deepEqual(await h.run(), { todo: 1, written: 0, queried: 0, failed: null });
    h.store.upsertEntropyFills([fill(h.hash, 3, cloidOf(2), sent + 1_000 + 520)] as Parameters<typeof h.store.upsertEntropyFills>[0]);
    assert.deepEqual(await h.run(), { todo: 1, written: 1, queried: 0, failed: null });
    assert.deepEqual(h.chainOf(2), { chainAt: sent + 1_000 + 520, chainSource: 'fill' });
    assert.deepEqual(h.state.asked, []);
    h.state.now = T0 + SCALP_CHAIN_SETTLE_MS;
    h.state.reply = cloid => answer(cloid, 'iocCancelRejected', { statusTimestamp: T0 - SCALP_CHAIN_SETTLE_MS + 1 + 480 });
    assert.deepEqual(await h.run(), { todo: 1, written: 1, queried: 1, failed: null }, '过了落库等待后轮到刚发出的那一笔');
    assert.deepEqual(await h.run(), { todo: 0, written: 0, queried: 0, failed: null });
  } finally { h.close(); }
});

test('同步一轮：一轮的查单笔数有上限、新的在前；别的账户的成交明细不算', async () => {
  const h = harness();
  try {
    for (let i = 1; i <= SCALP_CHAIN_QUERY_MAX + 3; i++) h.store.upsertScalpOrder(order(i, T0 - 3_600_000 + i * 1_000, 0));
    h.store.upsertEntropyFills([fill(accountHashOf(`0x${'b'.repeat(40)}`), 9, cloidOf(8), T0 - 3_600_000 + 8_500)] as Parameters<typeof h.store.upsertEntropyFills>[0]);
    h.state.reply = cloid => answer(cloid, 'iocCancelRejected', { statusTimestamp: T0 - 3_600_000 + Number(BigInt(cloid)) * 1_000 + 600 });
    const first = await h.run();
    assert.deepEqual(first, { todo: SCALP_CHAIN_QUERY_MAX + 3, written: SCALP_CHAIN_QUERY_MAX, queried: SCALP_CHAIN_QUERY_MAX, failed: null });
    assert.deepEqual(h.state.asked, [8, 7, 6, 5, 4].map(cloidOf));
    assert.equal(h.chainOf(8)!.chainSource, 'status');
    assert.deepEqual(await h.run(), { todo: 3, written: 3, queried: 3, failed: null });
    assert.deepEqual(await h.run(), { todo: 0, written: 0, queried: 0, failed: null });
  } finally { h.close(); }
});

test('同步一轮：请求失败就停下且不计次数，已查到的照常写入；应答读不懂只算这一笔、继续查下一笔；停服时不再发', async () => {
  const h = harness();
  try {
    for (let i = 1; i <= 3; i++) h.store.upsertScalpOrder(order(i, T0 - 600_000 + i * 1_000, 0));
    h.state.reply = cloid => cloid === cloidOf(3) ? answer(cloid, 'iocCancelRejected', { statusTimestamp: T0 - 600_000 + 3_500 }) : new Error('HTTP 429');
    assert.deepEqual(await h.run(), { todo: 3, written: 1, queried: 1, failed: 'HTTP 429' });
    assert.deepEqual(h.state.asked, [cloidOf(3), cloidOf(2)], '失败后不再查下一笔');
    assert.deepEqual(h.store.scalpChainTodo(0, T0, T0, SCALP_CHAIN_MAX_TRIES, 10).map(item => [item.clientId, item.tries]), [[2, 0], [1, 0]], '失败不计次数，下一轮马上可以再查');
    h.state.asked.length = 0;
    h.state.reply = cloid => answer(cloidOf(99), 'filled');
    h.store.upsertScalpOrder(order(4, T0 - 600_000 + 4_000, 0));
    assert.deepEqual(await h.run(() => true), { todo: 3, written: 0, queried: 0, failed: null });
    assert.deepEqual(h.state.asked, []);
    h.state.reply = cloid => cloid === cloidOf(2) ? answer(cloidOf(99), 'filled') : cloid === cloidOf(4) ? { status: 'weird' } : answer(cloid, 'iocCancelRejected', { statusTimestamp: T0 - 600_000 + 1_600 });
    assert.deepEqual(await h.run(), { todo: 3, written: 3, queried: 3, failed: null }, '读不懂的两笔不挡住后面的');
    assert.equal(h.chainOf(1)!.chainAt, T0 - 600_000 + 1_600);
    assert.deepEqual(h.store.scalpChainTodo(0, T0, T0, SCALP_CHAIN_MAX_TRIES, 10).map(item => [item.clientId, item.tries]), [[4, 1], [2, 1]], '读不懂计一次，有上限');
  } finally { h.close(); }
});

test('同步一轮：查无与还挂着计一次、隔够时间再查、满次数不再查；范围之外的时刻不采用也不再查', async () => {
  const h = harness();
  try {
    const sent = T0 - 3_600_000;
    h.store.upsertScalpOrder(order(1, sent, 0));
    h.store.upsertScalpOrder(order(2, sent + 1_000, 0));
    h.store.upsertScalpOrder(order(3, sent + 2_000, 0));
    h.store.upsertScalpOrder(order(4, sent + 3_000, 1));
    h.store.upsertEntropyFills([fill(h.hash, 1, cloidOf(4), sent + 3_000 + SCALP_CHAIN_AFTER_MS + 1)] as Parameters<typeof h.store.upsertEntropyFills>[0]);
    h.state.reply = cloid => cloid === cloidOf(1) ? { status: 'unknownOid' }
      : cloid === cloidOf(2) ? answer(cloid, 'open')
      : answer(cloid, 'iocCancelRejected', { statusTimestamp: sent + 2_000 - SCALP_CHAIN_BEFORE_MS - 1 });
    assert.deepEqual(await h.run(), { todo: 4, written: 4, queried: 3, failed: null });
    for (const id of [1, 2, 3, 4]) assert.deepEqual(h.chainOf(id), { chainAt: null, chainSource: id === 4 ? 'fill' : 'status' });
    h.state.asked.length = 0;
    assert.deepEqual(await h.run(), { todo: 0, written: 0, queried: 0, failed: null }, '没到重试间隔');
    for (let tries = 2; tries <= SCALP_CHAIN_MAX_TRIES; tries++) {
      h.state.now += SCALP_CHAIN_RETRY_MS;
      assert.deepEqual(await h.run(), { todo: 2, written: 2, queried: 2, failed: null }, `第 ${tries} 次`);
    }
    assert.deepEqual(h.state.asked.sort(), [1, 2, 1, 2].map(cloidOf).sort(), '范围之外的两笔没有再查');
    h.state.now += SCALP_CHAIN_RETRY_MS * 10;
    assert.deepEqual(await h.run(), { todo: 0, written: 0, queried: 0, failed: null }, '满次数后不再查');
    // 边界上的时刻采用。
    h.store.upsertScalpOrder(order(5, h.state.now - 60_000, 0));
    h.store.upsertScalpOrder(order(6, h.state.now - 61_000, 0));
    h.state.reply = cloid => answer(cloid, 'iocCancelRejected', { statusTimestamp: cloid === cloidOf(5) ? h.state.now - 60_000 - SCALP_CHAIN_BEFORE_MS : h.state.now - 61_000 + SCALP_CHAIN_AFTER_MS });
    assert.deepEqual(await h.run(), { todo: 2, written: 2, queried: 2, failed: null });
    assert.equal(h.chainOf(5)!.chainAt, h.state.now - 60_000 - SCALP_CHAIN_BEFORE_MS);
    assert.equal(h.chainOf(6)!.chainAt, h.state.now - 61_000 + SCALP_CHAIN_AFTER_MS);
  } finally { h.close(); }
});

test('库：订单结果后到整行覆盖不冲掉上链时刻；保留期之外的不查；订单清掉后上链时刻行随后清', async () => {
  const h = harness();
  try {
    const old = T0 - RETENTION - 1_000;
    h.store.upsertScalpOrder(order(1, T0 - 60_000, 0));
    h.store.upsertScalpOrder(order(2, old, 0));
    h.state.reply = cloid => answer(cloid, 'iocCancelRejected', { statusTimestamp: T0 - 60_000 + 590 });
    assert.deepEqual(await h.run(), { todo: 1, written: 1, queried: 1, failed: null });
    h.store.upsertScalpOrder(order(1, T0 - 60_000, 0, { confirmAt: T0 - 50_000, status: '查单结果：iocCancelRejected' }));
    assert.deepEqual(h.chainOf(1), { chainAt: T0 - 60_000 + 590, chainSource: 'status' });
    const rows = h.store.scalpOrderSummaryRows(0, T0, null, 10);
    assert.deepEqual(rows.map(row => [row.sentAt, row.ackAt, row.chainAt]), [[T0 - 60_000, T0 - 60_000 + 760, T0 - 60_000 + 590], [old, old + 760, null]]);
    assert.equal(h.store.pruneScalpChain(100), 0);
    h.store.saveScalpChain([{ clientId: 2, chainAt: null, source: 'status', status: 'unknownOid', tries: 1, checkedAt: T0 }]);
    assert.equal(h.store.pruneScalpOrders(T0, 100), 1, '过了保留期的订单被清');
    assert.equal(h.store.pruneScalpChain(100), 1, '它的上链时刻行随后清');
    assert.deepEqual(h.chainOf(1), { chainAt: T0 - 60_000 + 590, chainSource: 'status' });
  } finally { h.close(); }
});

test('汇总：发单到上链、上链到应答按成交与零成交分组，覆盖数如实', () => {
  const row = (filledQty: number, sentAt: number, ackAt: number | null, chainAt: number | null) => ({
    role: 'open', filledQty, slippageBps: null, sentAt, confirmAt: sentAt + 800, prepMs: 3, httpMs: 750, totalMs: 760, iocMiss: filledQty <= 0, status: filledQty > 0 ? '已成交' : 'Order could not immediately match', ackAt, chainAt,
  });
  const summary = summarizeScalpOrders([
    row(1, 1_000, 1_760, 1_500), row(1, 2_000, 2_800, 2_560), row(1, 3_000, 3_700, null),
    row(0, 4_000, 4_900, 4_650), row(0, 5_000, null, 5_700), row(0, 6_000, 6_800, null), row(0, 7_000, 7_800, null),
  ], false);
  assert.deepEqual(summary.chain.coverage, { filled: { n: 2, of: 3 }, miss: { n: 2, of: 4 } });
  assert.deepEqual(summary.chain.sendToChainMs.filled, { n: 2, min: 500, p50: 560, p90: 560, max: 560 });
  assert.deepEqual(summary.chain.sendToChainMs.miss, { n: 2, min: 650, p50: 700, p90: 700, max: 700 });
  assert.deepEqual(summary.chain.sendToChainMs.all, { n: 4, min: 500, p50: 650, p90: 700, max: 700 });
  assert.deepEqual(summary.chain.chainToAckMs.filled, { n: 2, min: 240, p50: 260, p90: 260, max: 260 });
  assert.deepEqual(summary.chain.chainToAckMs.miss, { n: 1, min: 250, p50: 250, p90: 250, max: 250 }, '没有应答时刻的那笔只进发单到上链');
  const empty = summarizeScalpOrders([], false).chain;
  assert.deepEqual(empty.coverage, { filled: { n: 0, of: 0 }, miss: { n: 0, of: 0 } });
  assert.equal(empty.sendToChainMs.all.n, 0);
  // 旧调用方不带这两列时按没有上链时刻算。
  const legacy = summarizeScalpOrders([{ role: 'open', filledQty: 1, slippageBps: null, sentAt: 1, confirmAt: 2, prepMs: null, httpMs: null, totalMs: null, iocMiss: false, status: '' }], false).chain;
  assert.deepEqual(legacy.coverage.filled, { n: 0, of: 1 });
});

test('引擎主循环：升级后自动补查已有订单，遥测视图给出上链时刻与分布；查单只带地址与自编号', async () => {
  const { createVarLighterEngine } = await import('../src/varlighter/engine.ts');
  const { createLiveKeysStore } = await import('../src/varlighter/livekeys.ts');
  const { routePage, varLighterViews } = await import('../src/dex/host.ts');
  const dir = mkdtempSync(join(tmpdir(), 'tp-scalp-chain-engine-'));
  const file = join(dir, 'varlighter.sqlite');
  let clock = T0;
  const scalpAddr = `0x${'ab'.repeat(20)}`;
  try {
    const keys = createLiveKeysStore(dir);
    keys.set('entropy_scalp', { address: scalpAddr, privateKey: `0x${'11'.repeat(32)}` });
    const seed = openVarLighterStore(file);
    seed.upsertScalpOrder(order(1, T0 - 120_000, 1));
    seed.upsertScalpOrder(order(2, T0 - 110_000, 0));
    seed.upsertScalpOrder(order(3, T0 - 100_000, 0));
    seed.upsertEntropyFills([fill(accountHashOf(scalpAddr), 1, cloidOf(1), T0 - 120_000 + 530)] as Parameters<typeof seed.upsertEntropyFills>[0]);
    seed.close();
    const store = openVarLighterStore(file);
    const statusCalls: Record<string, unknown>[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      if (body.type !== 'orderStatus') return Response.json({});
      statusCalls.push(body);
      return Response.json(body.oid === cloidOf(2) ? answer(cloidOf(2), 'iocCancelRejected', { statusTimestamp: T0 - 110_000 + 640 }) : { status: 'unknownOid' });
    }) as typeof fetch;
    const engine = createVarLighterEngine({
      store, liveKeys: keys, now: () => clock, monoNow: () => clock, fetchImpl,
      connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => {} }),
    });
    const views = varLighterViews({ engine, error: null });
    let stop = false;
    clock += SCALP_CHAIN_FILL_WAIT_MS; // 过了引擎启动后的首轮等待
    const loop = engine.loop({ stopped: () => stop, pause: () => new Promise(resolve => setTimeout(resolve, 10)) });
    try {
      for (let i = 0; i < 300 && statusCalls.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepEqual(statusCalls.map(call => call.oid).sort(), [cloidOf(2), cloidOf(3)].sort(), '成交的那笔用成交明细，不发请求');
      for (const call of statusCalls) assert.deepEqual(call, { type: 'orderStatus', user: scalpAddr, oid: call.oid });
      clock += 11_000;
      const res = await routePage(views, { method: 'GET', path: 'scalp/telemetry', query: [['hours', '1']], noFetch: true }, () => {});
      assert.equal(res.status, 200);
      const view = res.body as { summary: { chain: { coverage: unknown; sendToChainMs: { filled: { p50: number | null }; miss: { p50: number | null } } } }; orders: { clientId: number; chainAt: number | null; chainSource: string | null; sendToChainMs: number | null; chainToAckMs: number | null }[] };
      assert.deepEqual(view.summary.chain.coverage, { filled: { n: 1, of: 1 }, miss: { n: 1, of: 2 } });
      assert.equal(view.summary.chain.sendToChainMs.filled.p50, 530);
      assert.equal(view.summary.chain.sendToChainMs.miss.p50, 640);
      const byId = new Map(view.orders.map(item => [item.clientId, item]));
      assert.deepEqual([byId.get(1)!.chainSource, byId.get(1)!.sendToChainMs, byId.get(1)!.chainToAckMs], ['fill', 530, 230]);
      assert.deepEqual([byId.get(2)!.chainSource, byId.get(2)!.sendToChainMs, byId.get(2)!.chainToAckMs], ['status', 640, 120]);
      assert.deepEqual([byId.get(3)!.chainAt, byId.get(3)!.sendToChainMs], [null, null]);
      const before = statusCalls.length;
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(statusCalls.length, before, '没到重试间隔，不再发请求');
    } finally { stop = true; await loop; }
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('调度：平时 30 秒一轮；没有积压推后、新订单提前；请求失败的退避不被新订单提前；时钟回拨后退避作废', () => {
  let clock = T0;
  const s = createScalpChainSchedule(() => clock);
  assert.equal(s.due(clock), false);
  clock += SCALP_CHAIN_POLL_MS;
  assert.equal(s.due(clock), true, '启动后一个周期跑第一轮');
  s.started(clock);
  assert.equal(s.due(clock + SCALP_CHAIN_POLL_MS - 1), false);
  assert.equal(s.due(clock + SCALP_CHAIN_POLL_MS), true);
  s.idle();
  assert.equal(s.due(clock + SCALP_CHAIN_BACKOFF_MS - 1), false, '没有积压：5 分钟后再看');
  s.orderRecorded();
  assert.equal(s.due(clock + SCALP_CHAIN_SETTLE_MS + 4_999), false);
  assert.equal(s.due(clock + SCALP_CHAIN_SETTLE_MS + 5_000), true, '新订单落库后约 15 秒');
  clock += SCALP_CHAIN_SETTLE_MS + 5_000;
  s.started(clock);
  s.failed();
  s.orderRecorded();
  assert.equal(s.due(clock + SCALP_CHAIN_POLL_MS), false, '失败的退避期内，新订单与到点都不跑');
  assert.equal(s.due(clock + SCALP_CHAIN_BACKOFF_MS - 1), false);
  assert.equal(s.due(clock + SCALP_CHAIN_BACKOFF_MS), true);
  s.failed();
  clock -= 3_600_000;
  assert.equal(s.due(clock), true, 'P3：时钟回拨超退避窗口时 due() 自身即重置 next，不依赖外部先调 started()');
  s.started(clock);
  assert.equal(s.due(clock + SCALP_CHAIN_POLL_MS), true, '时钟回拨一小时：退避作废，不会卡一小时');
});
