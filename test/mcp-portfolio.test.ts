import assert from 'node:assert/strict';
import { test } from 'node:test';
import { portfolioAnalysis } from '../tools/mcp/portfolio.ts';
import type { Get } from '../tools/mcp/readonly.ts';

const now = Date.now(), generatedAt = new Date(now).toISOString();
const btc = {
  symbol: 'BTCUSDT', instrumentId: 'BTCUSDT', quantity: '2', quantityUnit: 'BTC', side: 'long',
  notional: '200.00000000000000001', notionalCurrency: 'USDT', unrealizedPnl: '0.31', pnlCurrency: 'BTC',
  markPrice: '100', liquidationPrice: '95', priceCurrency: 'USDT', id: 'secret', cycle: { evidence: 'secret' },
};
const scope = (positions: unknown[], status = 'live', id = 'um') => ({ id, positions, status, fetchedAt: generatedAt });
const account = (scopes: unknown[], accountId = 'acct-12345678') => ({ accountId, configured: true, scopes, name: 'secret' });
const assets = (...accounts: unknown[]) => ({ schemaVersion: 1, generatedAt, exchanges: [{ id: 'binance', accounts }] });
const arb = {
  now, summary: { openNotionalUsd: 55555 }, guardian: {
    enabled: true, triggerPct: 75, activeVenues: [
      { venue: 'entropy', status: 'triggered', usagePct: 70, poolKey: 'secret', snapshotAt: now },
      { venue: 'xyz', status: 'normal', usagePct: 80, snapshotAt: now - 180_001 },
    ],
  },
};
const cross = {
  now, localOnly: true, configured: true, accountId: 'acct-12345679', pendingId: 'secret', pendingConflict: true,
  job: { status: 'review', message: 'secret', pendingHedge: { gateFilled: '2.1', hedgedQty: '1.9', lastReason: 'secret' } },
  activePair: { legA: { symbol: 'A', side: 'LONG' }, legB: { symbol: 'B', side: 'SHORT' }, ratioMode: 'qty', ratio: '2' },
  ownedBySymbol: { A: '1', B: '-1' },
};
const mock = (data: unknown, margin: unknown = arb, ledger: unknown = cross): Get => async path =>
  path.startsWith('/api/asset/positions?') ? data : path === '/api/varlighter/arb' ? margin : path === '/api/crossex/state' ? ledger : assert.fail(path);
// Test helpers read untyped tool JSON, as a local client would.
const read = async (view: Parameters<typeof portfolioAnalysis>[0], get: Get, args = {}) =>
  JSON.parse(JSON.stringify(await portfolioAnalysis(view, args, get)));

test('portfolio counts only fresh configured scopes, keeps signed decimals, currencies and account aliases separate', async () => {
  const data = assets(account([scope([btc, { ...btc, side: 'short', notional: '-50', unrealizedPnl: '-0.11' }]),
    scope([{ ...btc, notionalCurrency: 'USD', unrealizedPnl: null, pnlCurrency: 'USD' }], 'live', 'cm')]),
  account([scope([])], 'acct-12345679'), account([scope([btc])], 'secret'));
  const paths: string[] = [];
  const out = await read('portfolio_summary', async path => { paths.push(path); return data; }, { exchange: 'binance', wait: true });
  assert.deepEqual(paths, ['/api/asset/positions?exchange=binance&wait=1']);
  assert.equal(out.coverage.livePositions, 3);
  assert.equal(out.coverage.complete, false);
  assert.equal(out.byAccount[1].live.positions, 0);
  assert.deepEqual(out.byExchange[0].live.netNotional, [
    { currency: 'USDT', value: '150.00000000000000001' }, { currency: 'USD', value: btc.notional },
  ]);
  assert.deepEqual(out.byAccount[0].live.unrealizedPnl, [{ currency: 'BTC', value: '0.2' }, { currency: 'USD', value: null }]);
  assert.doesNotMatch(JSON.stringify(out), /secret/);
});

test('missing, stale, truncated and unsupported positions do not confirm a flat account', async () => {
  const out = await read('portfolio_summary', mock(assets(account([
    scope([], 'unsupported'), scope([btc], 'error', 'cm'), { ...scope([], 'live', 'options'), positionsTotal: 1 },
    { ...scope([btc], 'live', 'pm-um'), fetchedAt: new Date(now - 90_000).toISOString() },
  ]))));
  assert.equal(out.coverage.livePositions, null);
  assert.equal(out.byExchange[0].live, null);
  assert.deepEqual(out.scopes.map((s: {status: string}) => s.status), ['unsupported', 'error', 'incomplete', 'stale']);
});

test('risk uses Guardian hysteresis and CrossEx ledger independently of manual / simulated positions', async () => {
  const data = assets(account([scope([btc])]));
  const out = await read('risk_summary', mock(data));
  assert.equal(out.risks.guardian.venues[0].tight, true);
  assert.equal(out.risks.guardian.venues[1].tight, null);
  assert.equal(out.risks.crossEx.pendingHedge.residualQty, '0.2');
  assert.equal(out.risks.crossEx.pair.imbalance, 'quantity');
  assert.deepEqual(out.risks.crossEx.alerts, ['pendingOrder', 'conflict', 'review', 'pendingHedge']);
  assert.equal(out.liquidation[0].distancePct, 5);
  assert.doesNotMatch(JSON.stringify(out), /secret|55555/);
  const unknown = await read('risk_summary', mock(data, {}, { ...cross, ownedBySymbol: { A: '1' } }));
  assert.equal(unknown.risks.guardian, null);
  assert.equal(unknown.risks.crossEx.pair.imbalance, null);
});

test('CrossEx non-target contracts cannot report matched, unknown quantities stay incomplete', async () => {
  const ledger = { ...cross, job: null, pendingConflict: false, pendingId: null };
  for (const [qty, expected] of [['-1', 'non_target'], ['0.00', 'matched'], ['invalid', null]]) {
    const out = await read('risk_summary', mock(assets(), arb, { ...ledger, ownedBySymbol: { A: '1', B: '-2', secret: qty } }));
    assert.equal(out.risks.crossEx.pair.imbalance, expected);
    assert.equal(out.risks.crossEx.incomplete, expected === null);
    assert.deepEqual(out.risks.crossEx.alerts, expected === 'non_target' ? ['nonTargetPosition'] : []);
    assert.doesNotMatch(JSON.stringify(out), /secret/);
  }
});

test('Guardian compares fresh same-pool observations only, keeps a valid baseline across gaps without extending TTL', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  let patch: Record<string, unknown> = {};
  const get: Get = path => mock(assets(account([scope([])])), { now: Date.now(), guardian: {
    enabled: true, triggerPct: 75, activeVenues: [{ venue: 'entropy', status: 'normal', usagePct: 50, snapshotAt: Date.now(), ...patch }],
  } })(path);
  const run = () => read('platform_changes', get);
  assert.equal((await run()).baseline, 'initial');
  t.mock.timers.tick(1000);
  for (patch of [{ snapshotAt: now - 180_001 }, { error: 'secret' }, { status: 'stale' }, { usagePct: null }]) {
    const out = await run();
    assert.equal(out.riskChanges.guardian, null);
    assert.equal(out.risks.guardian.incomplete, true);
    assert.doesNotMatch(JSON.stringify(out), /secret/);
  }
  patch = { snapshotAt: now - 1, usagePct: 60 };
  assert.equal((await run()).unavailable, 'older_source');
  patch = { usagePct: 80, status: 'triggered' };
  const compared = await run();
  assert.equal(compared.guardianPreviousAt, now);
  assert.equal(compared.riskChanges.guardian[0].before.venues[0].usagePct, 50);
  assert.equal(compared.riskChanges.guardian[0].after.venues[0].tight, true);
  patch = { sharedWith: 'xyz' };
  assert.equal((await run()).riskChanges.guardian, null);
  t.mock.timers.tick(300_000);
  patch = { status: 'stale' };
  assert.equal((await run()).riskChanges.guardian, null);
  t.mock.timers.tick(300_000);
  patch = { sharedWith: 'xyz', usagePct: 60 };
  const expired = await run();
  assert.equal(expired.guardianPreviousAt, null);
  assert.equal(expired.riskChanges.guardian, null);
});

test('changes compare like scopes only, skip missing data, isolate connection and query, invalidate after 401', async () => {
  let first = true, fail = 0;
  const get: Get = async path => {
    if (fail && path === '/api/varlighter/arb') throw Object.assign(new Error('secret'), { status: fail });
    return mock(assets(account([scope([first ? btc : { ...btc, quantity: '1', unrealizedPnl: '1' }]),
      scope(first ? [btc] : [], first ? 'live' : 'error', 'cm')])), arb, first ? cross : { ...cross, job: null })(path);
  };
  assert.equal((await read('platform_changes', get)).baseline, 'initial');
  first = false;
  assert.equal((await read('platform_changes', get, { wait: true })).baseline, 'initial');
  assert.equal((await read('platform_changes', p => get(p))).baseline, 'initial');
  fail = 429;
  const out = await read('platform_changes', get);
  assert.equal(out.positionChanges.length, 1);
  assert.equal(out.positionChanges[0].deltaPnl.value, '0.69');
  assert.equal(out.coverageChanges[0].after, 'error');
  assert.equal(out.riskChanges.guardian, null);
  assert.equal(out.riskChanges.crossEx.length, 1);
  assert.equal(out.sources[1].error, 429);
  assert.doesNotMatch(JSON.stringify(out), /secret/);
  fail = 401;
  await assert.rejects(read('platform_changes', get), { status: 401 });
  fail = 0;
  assert.equal((await read('platform_changes', get)).baseline, 'initial');
});

test('late older reads do not replace the last completed comparison', async () => {
  let release!: (data: unknown) => void;
  const pending = new Promise<unknown>(resolve => { release = resolve; });
  let delayed = true;
  const current = mock(assets(account([scope([])])));
  const get: Get = path => delayed && path.includes('positions') ? pending : current(path);
  const older = read('platform_changes', get);
  delayed = false;
  assert.equal((await read('platform_changes', get)).baseline, 'initial');
  release(assets(account([scope([btc])])));
  assert.equal((await older).unavailable, 'superseded');
  assert.deepEqual((await read('platform_changes', get)).positionChanges, []);
});

test('older source timestamps cannot replace a fresh baseline, comparisons expire at 10 minutes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  let old = false;
  const get: Get = path => mock(assets(account([{ ...scope(old ? [] : [btc]),
    fetchedAt: new Date(now - (old ? 1000 : 0)).toISOString() }])))(path);
  assert.equal((await read('platform_changes', get)).baseline, 'initial');
  old = true;
  assert.equal((await read('platform_changes', get)).unavailable, 'older_source');
  old = false;
  assert.deepEqual((await read('platform_changes', get)).positionChanges, []);
  t.mock.timers.tick(600_000);
  const expired = await read('platform_changes', get);
  assert.equal(expired.baseline, 'expired');
  assert.equal(expired.coverage.livePositions, null);
});

test('large results stay complete JSON and retain totals before trimming', async () => {
  const rows = Array.from({ length: 1500 }, (_, i) => ({ ...btc, instrumentId: 'BTC-' + i }));
  const out = await read('portfolio_summary', mock(assets(account([scope(rows)]))));
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 90 * 1024);
  assert.equal(out.totals.positions, 1500);
  assert.equal(out.byExchange[0].live.positions, 1500);
  assert.ok(out.positions.length < 1500);
});

test('CrossEx account changes and stale evidence do not imply resolution, access loss drops prior comparisons', async () => {
  let ledger = cross, refuse = false;
  const get: Get = async path => {
    if (refuse && path.endsWith('/state')) throw Object.assign(new Error('secret'), { status: 403 });
    return mock(assets(account([scope([btc])])), arb, ledger)(path);
  };
  await read('platform_changes', get);
  ledger = { ...cross, accountId: 'acct-22345679' };
  assert.equal((await read('platform_changes', get)).riskChanges.crossEx, null);
  ledger = { ...ledger, now: now + 60_000 };
  const future = await read('platform_changes', get);
  assert.equal(future.risks.crossEx.current, false);
  assert.equal(future.riskChanges.crossEx, null);
  ledger = cross;
  assert.equal((await read('platform_changes', get)).baseline, 'compared');
  refuse = true;
  assert.equal((await read('platform_changes', get)).unavailable, 'forbidden');
  refuse = false;
  assert.equal((await read('platform_changes', get)).baseline, 'initial');
});
