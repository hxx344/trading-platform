import assert from 'node:assert/strict';
import test from 'node:test';
import { readTokenScope } from '../src/read-token.ts';
import { symbolStats } from '../src/varlighter/stats.ts';
import { dexAnalysis } from '../tools/mcp/dex-analysis.ts';
import { handle } from '../tools/mcp/readonly.ts';

const symbol = 'lighter:BTC|entropy:BTC', other = 'lighter:ETH|entropy:ETH';
const secret = 'private-note-DO-NOT-EXPORT';
const refused = (status: number) => Object.assign(new Error(secret), { status });
async function run(view: Parameters<typeof dexAnalysis>[0], args: Parameters<typeof dexAnalysis>[1], read: (url: URL) => unknown) {
  const result = await dexAnalysis(view, args, async path => {
    const url = new URL(path, 'http://local');
    assert.equal(url.origin, 'http://local');
    assert.equal(readTokenScope(url), 'portfolio');
    return read(url);
  });
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /private-note|DO-NOT-EXPORT|accountHash|clientId|paperId/);
  assert.ok(Buffer.byteLength(text) < 12 * 1024);
  return JSON.parse(text);
}

test('spread_history 采用真实 symbolStats 的原始样本统计，区分分位数、走势时间格和断档', async () => {
  const to = Date.now(), hours = 168, from = to - hours * 3_600_000;
  const samples = Array.from({ length: 181 }, (_, i) => ({
    t: to - (180 - i) * 60_000, regime: 'all' as const, ratio: 1,
    aBid0: 100 + Math.sin(i / 3), aAsk0: 100.01 + Math.sin(i / 3), bBid0: 100, bAsk0: 100.01,
    aBid1k: null, aAsk1k: null, bBid1k: null, bAsk1k: null,
    aBid100k: null, aAsk100k: null, bBid100k: null, bAsk100k: null,
  }));
  const [all] = symbolStats('crypto', samples, 15);
  const result = await run('spread_history', { symbol, hours }, url => {
    assert.equal(url.pathname, '/api/varlighter/symbol');
    assert.deepEqual(Object.fromEntries(url.searchParams), { symbol, hours: '168', points: '48' });
    return {
      key: symbol, from, to, hours, samples: samples.length, bucket: '1k', effective: { entryBps: 15 },
      points: [{ t: to - 600_000, mid: 500 }, { t: to, mid: 500, gapBefore: true }],
      stats: [{ ...all, note: secret }, { regime: secret }], trades: [{ id: secret }], latest: { note: secret },
    };
  });
  assert.equal(result.all.samples, 181);
  assert.equal(result.all.midBps.p95, all.p95);
  assert.ok(result.all.halfLifeMin > 0);
  assert.equal(result.all.halfLifeMin, all.halfLifeMin);
  assert.equal(result.all.crossingsPerDay, all.crossingsPerDay);
  assert.equal(result.coverage.lastSample.at, to);
  assert.equal(result.coverage.markedGaps, 1);
  assert.equal(result.coverage.missingStats, false);
});

test('spread_history 默认 24h，超限只重试一次，缺样本或配对不符不补零', async () => {
  const calls: string[] = [];
  const result = await run('spread_history', { symbol: 'rh:AAPL' }, url => {
    assert.equal(url.searchParams.get('hours'), '24');
    assert.equal(url.searchParams.get('symbol'), 'var:AAPL|rh:AAPL');
    calls.push(url.searchParams.get('points')!);
    if (calls.length === 1) throw refused(413);
    return { key: 'var:AAPL|rh:AAPL', hours: 24, points: [], samples: 0, stats: [{ regime: 'all', samples: 0 }] };
  });
  assert.deepEqual(calls, ['48', '0']);
  assert.equal(result.all.midBps.median, null);
  assert.equal(result.all.halfLifeMin, null);
  assert.equal(result.coverage.lastSample.stale, true);
  assert.equal(result.coverage.markedGaps, null);
  assert.equal(result.coverage.missingStats, true);
  assert.ok((await run('spread_history', { symbol }, () => ({ key: other, hours: 24 }))).unavailable);
});

test('execution_quality 独立筛选最近已结束与有成交持仓，剔除估价滑点、未发单及逆序延迟', async () => {
  const now = Date.now(), state = 'closed';
  const position = {
    symbol, state, closedAt: now - 5_000, a: { qty: 1, feesUsd: .3 }, b: { qty: 1, feesUsd: .2 },
    paperId: secret, accountHash: secret, closeReason: 'revert',
    orders: [
      { role: 'openA', leg: 'b', filledQty: 1, avgPrice: 10, slippageBps: -2, sentAt: 100, confirmAt: 150, clientId: secret },
      { role: 'openB', leg: 'a', filledQty: 1, avgPrice: 11, slippageBps: 4, sentAt: 170, confirmAt: 300, status: secret },
      { role: 'closeA', filledQty: 1, avgPrice: null, slippageBps: 200, sentAt: 400, confirmAt: 100 },
      { role: 'closeB', filledQty: 0, avgPrice: null, slippageBps: null, sentAt: 450, confirmAt: 500 },
    ],
  };
  const result = await run('execution_quality', { symbol, limit: 2 }, url => {
    assert.equal(url.pathname, '/api/varlighter/live');
    return {
      now, trades: [
        { ...position, symbol: other }, { ...position, state: 'open' },
        { symbol, state, closedAt: now, closeReason: 'not_filled', note: '第一腿没有成交 ' + secret, orders: [{ notSent: true, status: secret }] },
        position,
      ],
      tradedMore: [{ ...position, closedAt: now - 10_000, openMode: 'parallel_ioc', a: { qty: 1 }, orders: position.orders.slice(0, 2) }],
      events: [{ message: secret }],
    };
  });
  assert.equal(result.mode, 'live');
  assert.equal(result.closed.n, 2);
  assert.equal(result.closed.notFilled, 1);
  assert.equal(result.closed.notSentOrders, 1);
  assert.equal(result.closed.sentUnfilledOrders, 1);
  assert.equal(result.closed.recentFailures[0].reason, '第一腿没有成交');
  assert.equal(result.traded.n, 2);
  assert.deepEqual(result.traded.estimatedFeesUsd, { knownPositions: 1, missing: 1, subtotal: .5 });
  assert.deepEqual(result.traded.adverseSlippageBps, { n: 4, missing: 1, mean: 1, p50: -2, p95: 4 });
  assert.equal(result.traded.sentToConfirmedMs.missing, 1);
  assert.equal(result.traded.hedgeSentToConfirmedMs.mean, 130);
  assert.equal(result.traded.sequentialFirstToHedgeConfirmedMs.n, 1);
  assert.equal(result.traded.sequentialFirstToHedgeConfirmedMs.mean, 150);
});

test('execution_quality 同笔成交分配至多笔平仓和反手时按单计权，费用仍按切片求和', async () => {
  const order = { venue: 'lighter', leg: 'b', clientId: 'acct-8102abcd', sentAt: 100, confirmAt: 140,
    filledQty: .5, avgPrice: 11, slippageBps: 10, role: 'closeB' };
  const position = { symbol, state: 'closed', a: { qty: 1, feesUsd: .3 }, b: { qty: 1, feesUsd: .2 } };
  const result = await run('execution_quality', {}, () => ({ now: Date.now(), trades: [
    { ...position, orders: [order] },
    { ...position, orders: [{ ...order, role: 'openB', filledQty: .2 },
      { ...order, clientId: 'acct-8102abce', slippageBps: 0, confirmAt: 260 }] },
  ] }));
  const { traded } = result;
  assert.equal(traded.observedFilledOrders, 2);
  assert.equal(traded.duplicateRows, 1);
  assert.equal(traded.unidentifiedRows, 0);
  assert.deepEqual(traded.adverseSlippageBps, { n: 2, missing: 0, mean: 5, p50: 0, p95: 10 });
  assert.equal(traded.hedgeSentToConfirmedMs.n, 1);
  assert.equal(traded.sentToConfirmedMs.mean, 100);
  assert.equal(traded.estimatedFeesUsd.subtotal, 1);
  assert.doesNotMatch(JSON.stringify(result), /acct-8102/);
});

test('execution_quality 区分缺少窗口、实盘老记录缺少逐单证据和真实零费用', async () => {
  assert.ok((await run('execution_quality', {}, () => ({}))).unavailable);
  const result = await run('execution_quality', {}, () => ({
    now: Date.now() + 86_400_000,
    trades: [{ symbol, state: 'closed', a: { qty: 1, feesUsd: 0 }, b: { qty: 1, feesUsd: 0 } }],
  }));
  assert.equal(result.traded.estimatedFeesUsd.subtotal, 0);
  assert.equal(result.closed.notSentOrders, null);
  assert.equal(result.closed.sentUnfilledOrders, null);
  assert.equal(result.traded.missingOrders, 1);
  assert.equal(result.traded.adverseSlippageBps.mean, null);
  assert.equal(result.traded.hedgeSentToConfirmedMs.mean, null);
  assert.equal(result.asOf.stale, true);
});

test('diagnose 区分引擎首个拦截条件和过去受阻，保留时效与启用条件，禁止自由文本透传', async () => {
  const now = Date.now();
  const row = {
    key: symbol, enabled: false, arb: true, sampleAt: now - 70_000, entryBps: 10, entryBpsCheap: 15, directions: ['a_cheap', secret],
    gate: { blocker: '预期净利不足', reached: true, deviation: 11, expectedNetBps: 0, attention: false, last: { at: now - 100_000, reason: '实盘已停止：' + secret } },
  };
  const result = await run('diagnose', { symbol }, url => {
    assert.equal(url.pathname, '/api/varlighter/state');
    return { now, rows: [{ key: other, gate: { blocker: secret } }, row], settings: { global: { minNetBps: 3 } }, trading: { on: true, pairs: [symbol] } };
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.blocker, '预期净利不足');
  assert.equal(result.expectedNetBps, 0);
  assert.equal(result.minNetBps, 3);
  assert.equal(result.entryCheapBps, 15);
  assert.deepEqual(result.directions, ['a_cheap']);
  assert.equal(result.liveSelected, true);
  assert.equal(result.lastBlocked.reason, '实盘已停止');
  assert.equal(result.sample.stale, true);
  assert.equal((await run('diagnose', { symbol }, () => ({ rows: [{ key: symbol }] }))).status, 'unknown');
  assert.equal((await run('diagnose', { symbol }, () => ({ rows: [{ key: symbol, gate: { blocker: null, reached: false } }] }))).status, 'waiting');
  assert.ok((await run('diagnose', { symbol }, () => ({ rows: [{ key: other }] }))).unavailable);
});

test('diagnose 总览超限后限制单配对读取，不猜测开仓原因', async () => {
  const result = await run('diagnose', { symbol }, url => {
    if (url.pathname === '/api/varlighter/state') throw refused(413);
    assert.equal(url.pathname, '/api/varlighter/symbol');
    assert.deepEqual(Object.fromEntries(url.searchParams), { symbol, hours: '1', points: '0' });
    return { key: symbol, effective: { enabled: false, entryBps: 18, note: secret } };
  });
  assert.ok(result.unavailable);
  assert.equal(result.entryBps, 18);
  assert.equal(result.blocker, undefined);
});

test('授权失效与限流向上传递，异常不触发越权降级', async () => {
  for (const view of ['spread_history', 'diagnose', 'execution_quality'] as const) {
    for (const status of [401, 403, 429]) {
      let calls = 0;
      const error = refused(status);
      await assert.rejects(run(view, { symbol }, () => { calls++; throw error; }), e => e === error);
      assert.equal(calls, 1);
    }
  }
});

test('MCP 入口核验 portfolio 与各视图参数，越权或非法输入不读取数据', async () => {
  let calls = 0;
  async function call(args: Record<string, unknown>, scope: 'public' | 'portfolio' = 'portfolio') {
    const response = await handle({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'varlighter', arguments: args } },
      async () => { calls++; return { trades: [] }; }, async () => [scope]);
    return response?.result as { isError?: boolean; content: { text: string }[] };
  }
  for (const view of ['spread_history', 'diagnose', 'execution_quality']) {
    assert.equal((await call({ view, symbol }, 'public')).isError, true);
    assert.equal((await call({ view, symbol: 'BTC' })).isError, true);
  }
  for (const args of [
    { view: 'spread_history' }, { view: 'spread_history', symbol, hours: 337 }, { view: 'spread_history', symbol, limit: 2 },
    { view: 'diagnose' }, { view: 'diagnose', symbol, hours: 1 },
    { view: 'execution_quality', limit: 51 }, { view: 'execution_quality', limit: 0 }, { view: 'execution_quality', hours: 1 },
  ]) assert.equal((await call(args)).isError, true);
  assert.equal(calls, 0);
  const result = await call({ view: 'execution_quality', limit: 50 });
  assert.equal(JSON.parse(result.content[0].text).mode, 'live');
  assert.equal(calls, 1);
});
