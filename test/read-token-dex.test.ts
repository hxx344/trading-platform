import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { localDexForward, openVarLighter, varLighterViews, type VarLighterOptions } from '../src/dex/host.ts';
import { BENCH_CLIENT_ID_BASE, ORDER_BENCH_HISTORY_KEY, ORDER_BENCH_PENDING_KEY, ORDER_BENCH_RUNTIME_KEY } from '../src/varlighter/order-bench.ts';
import { cloidOf } from '../src/varlighter/orders.ts';
import { openVarLighterStore, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { openTickStore, TICK_SEQ, type TickRow } from '../src/varlighter/tick-store.ts';
import type { AccountsView, EntropyCostView, MakerTelemetryView, MakerView, SignalsView, TicksView } from '../src/varlighter/views.ts';
import { assertMasked, moduleReader } from './module-read-fixture.ts';

const now = Date.UTC(2026, 10, 28), pair = 'lighter:NVDA|entropy:NVDA';
const addr = '0x' + 'f2'.repeat(20), hash = '0x' + 'ca'.repeat(32);
const host = 'fixture.dex.example.invalid', ip = '192.0.2.48';
const fixtureDir = () => mkdtempSync(join(tmpdir(), 'tp-read-dex-'));
async function dexReader(t: TestContext, dir: string, options: VarLighterOptions) {
  const calls: string[] = [];
  const holder = openVarLighter(dir, {
    ...options, now: () => now,
    fetchImpl: async (url, init) => {
      calls.push(String(init?.body ?? url));
      if (!options.fetchImpl) throw new Error('unexpected fixture transport');
      return options.fetchImpl(url, init);
    },
    connect: () => { calls.push('WS'); throw new Error('unexpected fixture socket'); },
  }, () => {});
  const engine = holder.engine;
  assert.ok(engine, holder.error ?? '引擎启动失败');
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const reader = await moduleReader(t, { varlighter: localDexForward(varLighterViews(holder), () => {}) }, ['portfolio']);
  return { ...reader, engine, calls };
}

test('DEX 录制库的非空 tick 字节分页和信号原因经会话、令牌和 MCP 读取', async t => {
  const dir = fixtureDir(), file = join(dir, 'ticks.sqlite'), store = openTickStore(file);
  const count = 12_000;
  try {
    const ticks = Array.from({ length: count }, (_, i): TickRow =>
      ['lighter:NVDA', (now + i) * TICK_SEQ, 151.12345, 151.54321, 3.125, 4.625, now + i - 1]);
    store.appendTicks(ticks);
    store.appendSignals((['blocked', 'unsent'] as const).map((outcome, i) => ({
      t: now + i, pair, direction: 'longA', outcome,
      reason: i ? '深度不足' : `账户 ${addr} https://${host}/read ${ip}`,
      deviation: 1.25, baseline: 1, entryBps: 12, aBid: 151, aAsk: 152, bBid: 153, bAsk: 154,
    })));
  } finally { store.close(); }
  const r = await dexReader(t, dir, { tickStoreFile: file }), pub = r.issue(['public']);
  const ticks = '/api/varlighter/ticks?symbol=' + encodeURIComponent(pair) + '&leg=a&limit=20000';
  const first = await r.read(ticks, r.token, { 'accept-encoding': 'gzip' });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-encoding'), 'gzip');
  const page = await first.json() as TicksView;
  assert.ok(page.rows.length > 0 && page.rows.length < count && page.next !== null);
  assert.deepEqual(page.rows[0], [now, 151.12345, 151.54321, 3.125, 4.625, now - 1]);
  const firstTick = await r.tool<TicksView>('varlighter', { view: 'ticks', symbol: pair, leg: 'a', limit: 1 });
  assert.deepEqual(firstTick.rows, page.rows.slice(0, 1));
  const originalTicks = await (await r.page(ticks.replace('limit=20000', 'limit=1'))).json() as TicksView;
  assert.deepEqual(firstTick.rows, originalTicks.rows);
  const next = await (await r.read(ticks + '&after=' + page.next)).json() as TicksView;
  assert.equal(next.rows[0]![0], now + page.rows.length);
  assert.equal(next.rows.length + page.rows.length, count);
  assert.equal(next.next, null);
  const signals = '/api/varlighter/signals?limit=1';
  const session = await (await r.page(signals)).json() as SignalsView;
  const view = await r.tool<SignalsView>('varlighter', { view: 'signals', limit: 1 });
  assertMasked(session, view, [addr, host, ip]);
  assert.equal(view.rows[0]!.deviation, 1.25);
  assert.equal(view.rows[0]!.outcome, 'blocked');
  assert.equal(view.next, session.rows[0]!.id);
  const rest = await (await r.read(signals + '&after=' + view.next)).json() as SignalsView;
  assert.equal(rest.rows[0]!.outcome, 'unsent');
  assert.equal(rest.rows[0]!.reason, '深度不足');
  assert.ok(rest.rows[0]!.id > session.rows[0]!.id);
  assert.equal((await r.read(signals, pub)).status, 403);
  r.revoke();
  assert.equal((await r.read(ticks)).status, 401);
  assert.deepEqual(r.calls, []);
});

test('损坏的逐笔库经真实 HTTP 返回同一 503，保留文件内容并阻止无范围读取', async t => {
  const dir = fixtureDir(), file = join(dir, 'ticks.sqlite');
  const bytes = Buffer.from('offline fixture ' + addr);
  writeFileSync(file, bytes);
  const r = await dexReader(t, dir, { tickStoreFile: file });
  const pub = r.issue(['public']);
  for (const path of ['/api/varlighter/signals', '/api/varlighter/ticks?symbol=' + encodeURIComponent(pair)]) {
    assert.equal((await r.read(path, pub)).status, 403);
    const session = await r.page(path), token = await r.read(path);
    assert.equal(session.status, 503);
    assert.equal(token.status, 503);
    const body = await token.json() as { code: string; message: string };
    assert.equal(body.code, 'ticks_unavailable');
    assert.deepEqual(body, await session.json());
    assert.ok(!JSON.stringify(body).includes(addr));
  }
  assert.deepEqual(r.calls, []);
  assert.deepEqual(readFileSync(file), bytes);
});

test('Entropy 双账户的实际成交、资金费、预期返佣和失败状态经过只读 HTTP 与 MCP', async t => {
  const dir = fixtureDir(), other = '0x' + '34'.repeat(20);
  const tid = 7123689451, oid = 8654321701, clientId = BENCH_CLIENT_ID_BASE + 3;
  const cloid = cloidOf(clientId), scalpCloid = '0x' + 'a9'.repeat(16), fingerprint = 'cc71bfe6dc9affe2';
  const persisted = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  try {
    const pending = { clientId, venue: 'entropy', symbol: 'NVDA', accountHash: fingerprint, coin: 'io:NVDA', marketId: 1, qty: 1, limit: 100, sentAt: now, status: 'unknown', filledQty: null };
    persisted.setState(ORDER_BENCH_RUNTIME_KEY, { lastClientId: clientId }, now);
    persisted.setState(ORDER_BENCH_PENDING_KEY, [pending], now);
    persisted.setState(ORDER_BENCH_HISTORY_KEY, [{ id: 'fixture-run', venue: 'entropy', symbol: 'NVDA', method: 'far_alo_cancel', status: 'aborted', summary: {},
      error: '第 1 笔测速单结果未知，请按自编号 ' + clientId + ' 核对交易所',
      probes: [{ seq: 1, clientId, cloid, oid, totalMs: 17, qty: 1, limit: 100, sentAt: now, classification: 'unknown' }] }], now);
  } finally { persisted.close(); }
  const account = { entropy: { address: addr }, entropy_scalp: { address: other } };
  const r = await dexReader(t, dir, {
    accounts: () => ({ accounts: account, problem: null }),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { type: string; user?: string };
      const scalp = body.user === other;
      if (body.type === 'userFunding') return Response.json([{ hash, time: now - 500, delta: { type: 'funding', coin: 'io:NVDA', usdc: scalp ? '1.25' : '-0.5', szi: '1' } }]);
      if (body.type === 'userFillsByTime') {
        const fill = { time: now - 1000, coin: 'io:NVDA', side: 'B', sz: '0.5', px: '100', crossed: true, feeToken: 'USDC' };
        return Response.json(scalp ? [
          { ...fill, tid: tid + 1, oid: oid + 1, fee: '0.01', cloid },
          { ...fill, time: now - 2000, tid: tid + 3, oid: oid + 2, fee: '0.01', cloid: scalpCloid },
        ] : [
          { ...fill, tid, oid, fee: '0.005', cloid },
          { ...fill, time: now - 2000, tid: tid + 2, oid, fee: '0.005' },
        ]);
      }
      if (body.type === 'userFees' && scalp) throw new Error('offline https://' + host + '/rates');
      if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0' });
      if (body.type === 'allMids') return Response.json({ HYPE: '66' });
      return Response.json({});
    },
  });
  r.engine.views.accountsRefresh();
  await r.engine.views.entropyCostSync();
  for (let i = 0; i < 50 && r.engine.views.accounts().refreshing; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(r.engine.views.accounts().refreshing, false);
  const before = [...r.calls];
  assert.ok(before.some(call => call.includes('userFunding') && call.includes(other)));
  const page = await (await r.page('/api/varlighter/accounts')).json() as AccountsView;
  const accounts = await r.tool<AccountsView>('varlighter', { view: 'accounts', trades: 5, funding: 5 });
  const tradeIds = [tid, tid + 1, tid + 2, tid + 3].map(String);
  assertMasked(page, accounts, [hash, ...tradeIds]);
  assert.deepEqual(accounts.funding.map(row => [row.venue, row.amountUsd]).sort(), [['entropy', -0.5], ['entropy_scalp', 1.25]]);
  assert.deepEqual(accounts.trades.map(row => row.venue).sort(), ['entropy', 'entropy', 'entropy_scalp', 'entropy_scalp']);
  type TokenCost = Omit<EntropyCostView, 'fills'> & {
    fills: (Omit<EntropyCostView['fills'][number], 'tid' | 'oid'> & { tid: string; oid: string })[];
  };
  const costPath = '/api/varlighter/entropy-cost?from=0';
  const cost = await (await r.page(costPath)).json() as EntropyCostView;
  const httpCost = await (await r.read(costPath)).json() as TokenCost;
  const all = await r.tool<TokenCost>('varlighter', { view: 'entropy_cost', from: 0 });
  assertMasked(cost, httpCost, [host, cloid, scalpCloid, ...tradeIds, String(oid), String(oid + 1), String(oid + 2)]);
  assert.deepEqual(all, httpCost);
  const benchPath = '/api/varlighter/order-bench';
  type TokenBench = { history: { error: string; probes: { seq: number; totalMs: number; clientId: string; cloid: string; oid: string }[] }[];
    pending: { status: string; clientId: string; accountHash: string }[]; legacy: { firstClientId: string; lastClientId: string; knownHighWater: string } };
  const sessionBench = await (await r.page(benchPath)).json();
  const httpBench = await (await r.read(benchPath)).json() as TokenBench;
  const bench = await r.tool<TokenBench>('varlighter', { view: 'order_bench' });
  const markers = [String(clientId), String(clientId - 2), String(clientId - 1), cloid, String(oid), fingerprint];
  assertMasked(sessionBench, httpBench, markers);
  assert.deepEqual(bench, httpBench);
  const probe = bench.history[0]!.probes[0]!, orderAlias = probe.clientId;
  assert.match(orderAlias, /^acct-[a-f0-9]{8}$/);
  assert.deepEqual([probe.seq, probe.totalMs], [1, 17]);
  assert.equal(probe.cloid, orderAlias);
  assert.match(probe.oid, /^acct-[a-f0-9]{8}$/);
  assert.notEqual(probe.oid, orderAlias);
  assert.equal(bench.pending[0]!.clientId, orderAlias);
  assert.equal(bench.pending[0]!.status, 'unknown');
  assert.match(bench.pending[0]!.accountHash, /^acct-[a-f0-9]{8}$/);
  assert.equal(bench.legacy.knownHighWater, orderAlias);
  assert.notEqual(bench.legacy.firstClientId, bench.legacy.lastClientId);
  assert.ok(bench.history[0]!.error.includes(orderAlias));
  const primary = all.fills.find(fill => fill.account === 'entropy' && fill.cloid === orderAlias);
  assert.ok(primary);
  assert.equal(probe.oid, primary.oid, 'order-bench 探针 oid 与 entropy-cost 成交 oid 应映射为同一别名');
  await t.test('同一场所单的两笔成交只有一笔带客户号，仍能按场所号归单', () => {
    const otherFill = all.fills.find(fill => fill.account === 'entropy' && fill.cloid === null);
    assert.ok(otherFill);
    assert.equal(otherFill.oid, primary.oid);
    assert.notEqual(otherFill.tid, primary.tid);
  });
  await t.test('另一账户复用客户号时，两笔成交保留各自的场所号', () => {
    const otherOrder = all.fills.find(fill => fill.account === 'entropy_scalp' && fill.cloid === orderAlias);
    assert.ok(otherOrder);
    assert.notEqual(otherOrder.oid, primary.oid);
    assert.notEqual(otherOrder.oid, orderAlias);
    assert.notEqual(primary.oid, orderAlias);
  });
  for (const fill of all.fills) {
    assert.match(fill.tid, /^acct-[a-f0-9]{8}$/);
    assert.match(fill.oid, /^acct-[a-f0-9]{8}$/);
    assert.ok(accounts.trades.some(trade => trade.id === fill.account + ':' + fill.tid));
  }
  assert.equal(all.summary.fills, 4);
  assert.equal(all.byAccount?.entropy?.summary.usdcFeeUsd, 0.01);
  assert.equal(all.byAccount?.entropy_scalp?.summary.usdcFeeUsd, 0.02);
  assert.ok(Math.abs(all.summary.expectedTier3RebateUsd! - 0.039) < 1e-8);
  assert.ok(all.byAccount?.entropy_scalp?.sync.error);
  const one = await r.tool<TokenCost>('varlighter', { view: 'entropy_cost', account: 'entropy_scalp' });
  assert.deepEqual(one.fills, all.fills.filter(fill => fill.account === 'entropy_scalp'));
  assert.deepEqual(one.fills.map(fill => fill.feeUsd), [0.01, 0.01]);
  assert.deepEqual(r.calls, before);
});

test('预测挂单视图与遥测经只读令牌读取、无外网请求且执行权限与脱敏校验', async t => {
  const dir = fixtureDir();
  const s = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  try {
    s.upsertMakerOrder({
      id: 'mo-read-1', sessionId: 'mk-read', mode: 'observe', pairKey: pair, symbol: 'NVDA', side: 'buy', role: 'open',
      strictness: 'strict', qty: 1.5, quotePrice: 181.9, predFairE: 182.0, refMicroB: 182.05, refLighterMid: 182.2, queueAheadSz: 2,
      status: 'canceled', cancelReason: `故障 ${addr} https://${host}/x ${ip}`, touched: true,
      simPlaceMs: 550, simCancelMs: 500, simNotifyMs: 250, simHedgeMs: 320,
      createdAt: now - 5_000, restingAt: now - 4_000, cancelReqAt: now - 3_000, doneAt: now - 2_500,
      fillPrice: null, hedgeExpectedPx: 182.2, hedgePrice: null, hedgeAt: null, hedgeSlipBps: null, cancelTotalMs: 500,
      markout1sBps: null, markout3sBps: null, markout10sBps: null, markoutL1sBps: null, markoutL3sBps: null, markoutL10sBps: null,
      note: '测试挂单',
    });
  } finally { s.close(); }

  const r = await dexReader(t, dir, {});
  const pub = r.issue(['public']);
  assert.equal((await r.read('/api/varlighter/maker', pub)).status, 403);
  assert.equal((await r.read('/api/varlighter/maker/telemetry', pub)).status, 403);

  const pageMaker = await (await r.page('/api/varlighter/maker')).json() as MakerView;
  const tokMaker = await (await r.read('/api/varlighter/maker')).json() as MakerView;
  assert.equal(tokMaker.mode, 'observe');
  assertMasked(pageMaker, tokMaker, [addr, host, ip]);

  const pageTel = await (await r.page('/api/varlighter/maker/telemetry?hours=24&limit=10')).json() as MakerTelemetryView;
  const tokTel = await (await r.read('/api/varlighter/maker/telemetry?hours=24&limit=10')).json() as MakerTelemetryView;
  assert.equal(tokTel.ordersTotal, 1);
  assert.equal(tokTel.funnel.touchWithoutFill, 1);
  assertMasked(pageTel, tokTel, [addr, host, ip]);
  assert.deepEqual(r.calls, [], '只读读取不允许触发任何外部行情/交易所请求');
});
