import assert from 'node:assert/strict';
import test from 'node:test';
import { ACCOUNT_STALE_MS, createVarLighterEngine, VarLighterError } from '../src/varlighter/engine.ts';
import { createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const hour = 3_600_000;
const midnight = Date.parse('2026-12-31T16:00:00Z');
const cutoff = midnight + 6 * hour;
const pairKey = 'binance:NVDAUSDT|entropy:NVDA';
const offline = {
  connect: () => { throw new Error('读视图不应建立行情连接'); },
  fetchImpl: async () => { throw new Error('读视图不应发起网络请求'); },
  signerProblem: () => null,
};

test('剥头皮日报按北京时间日界取窗，与滚动小时缓存隔离，保留两端成交和零点汇总', () => withTempDir('dex-engine-reports-', dir => {
  const store = openVarLighterStore(':memory:');
  const engine = createVarLighterEngine({ ...offline, store, liveKeys: createLiveKeysStore(dir), now: () => cutoff });
  try {
    const start = midnight - hour;
    for (const [closedAt, netUsd] of [[start - 1, 4], [start, 3], [cutoff - hour, -2], [cutoff, 1], [cutoff + 1, 5]]) {
      store.upsertScalpTrade({
        id: String(closedAt), pairKey, symbol: 'NVDA', entropySymbol: 'io:NVDA', side: 'buy',
        openedAt: closedAt - 1000, closedAt, qty: 1, entryPrice: 100, exitPrice: 100 + netUsd,
        notionalUsd: 100, grossUsd: netUsd, feesUsd: 0, grossFeesUsd: 0, rebateUsd: 0,
        netBeforeRebateUsd: netUsd, netBeforeRebateBps: netUsd * 100, netUsd, netBps: netUsd * 100,
        estimated: false, reason: 'flip',
      });
    }
    const { scalpProfit, scalpTelemetry } = engine.views;
    const rolling = scalpProfit('1', '0', pairKey);
    const daily = scalpProfit('1', '0', pairKey, cutoff);
    assert.deepEqual([rolling.from, rolling.to, rolling.tradesTotal, rolling.summary.netUsd], [cutoff - hour, cutoff, 2, -1]);
    assert.deepEqual([daily.from, daily.to, daily.tradesTotal, daily.summary.netUsd], [start, cutoff, 3, 2]);
    assert.deepEqual(daily.points, []);
    assert.equal(scalpProfit('1', '0', pairKey), rolling);
    assert.equal(scalpProfit('1', '4', pairKey, cutoff).points.at(-1)?.cumNetUsd, 2);
    assert.equal(scalpTelemetry('1', '0', pairKey).from, cutoff - hour);
    assert.equal(scalpTelemetry('1', '0', pairKey, cutoff).from, start);
    assert.throws(() => scalpTelemetry('0'), { code: 'invalid_params', status: 400 });
    assert.throws(() => scalpProfit('1', '0', 'NVDA'), { code: 'invalid_params', status: 400 });
  } finally { engine.close(); }
}));

test('总览保持原有凭据读取次数，日报只复用剥头皮缓存，双边待核量包含已成交的在途部分', t => withTempDir('dex-engine-summary-', dir => {
  const store = openVarLighterStore(':memory:');
  const liveKeys = createLiveKeysStore(dir);
  let now = cutoff;
  const key = 'rh:NVDA|xyz:NVDA';
  store.setState('doubleMakerState', {
    nextClientId: 20,
    pairs: { [key]: {
      symbol: 'NVDA', phase: 'attention', closeAnchored: true, closeAnchorHlBase: 2, closeAnchorLtBase: -2,
      settledHlBase: -1, settledLtBase: 0, lastHlMidPx: 102, lastLtMidPx: 100,
      orders: [{ clientId: 19, status: 'unknown', leg: 'lighter', side: 'buy', filledQty: 0.5 }],
    } },
  }, now);
  const engine = createVarLighterEngine({ ...offline, store, liveKeys, now: () => now });
  try {
    const reads = t.mock.method(liveKeys, 'read');
    const { overviewSummary, reportSummary, scalp } = engine.views;
    const overview = overviewSummary();
    assert.equal(reads.mock.callCount(), 2, '包含下单测速视图的现有读取');
    assert.deepEqual(overview.doubleMaker, {
      config: { enabled: undefined }, activeOrderCount: 1, pendingCount: 1, attentionCount: 1, positionCount: 1,
      positions: [{
        pairKey: key, symbol: 'NVDA', hlVenue: 'xyz', lighterVenue: 'rh', hlQty: 1, lighterQty: -1.5,
        hlNotionalUsd: 102, lighterNotionalUsd: 150, phase: 'attention', unhedged: true,
      }],
    });
    const cold = reportSummary();
    assert.equal(cold.scalp?.stats, null);
    assert.deepEqual(cold.doubleMaker, overview.doubleMaker);
    engine.doubleMaker.updateConfig({ enabled: false });
    assert.equal(overviewSummary().doubleMaker.config.enabled, false);
    assert.equal(reportSummary().doubleMaker.config.enabled, false);
    const stats = scalp({ touch: false }).stats;
    assert.equal(stats.at, cutoff);
    now += 10_000;
    assert.deepEqual(scalp({ touch: false }).stats, stats);
    now++;
    assert.deepEqual(reportSummary().scalp?.stats, stats);
    assert.equal(scalp({ touch: false }).stats.at, now);
    now -= 5000;
    assert.equal(scalp({ touch: false }).stats.at, now);
  } finally { engine.close(); }
}));

test('账户视图按当前账户取快照，报价缺失时按绝对持仓估价，换号不沿用旧资产', async () => {
  let accountIndex = 501, now = cutoff, requests = 0;
  const engine = createVarLighterEngine({
    ...offline, store: openVarLighterStore(':memory:'), now: () => now,
    accounts: () => ({ accounts: { lighter: { accountIndex } }, problem: null }),
    fetchImpl: async () => {
      requests++;
      return Response.json({ code: 200, accounts: [{
        account_index: accountIndex, collateral: '100', available_balance: '80', total_asset_value: '109',
        positions: [{ market_id: 1, symbol: 'ETH', sign: -1, position: '0.5', position_value: '1200', avg_entry_price: '2418', unrealized_pnl: '9' }],
      }] });
    },
  });
  try {
    await engine.refreshAccounts(() => new AbortController().signal);
    const { accounts, scalpProfit, scalpTelemetry } = engine.views;
    const current = accounts();
    assert.equal(current.totals.equityUsd, 109);
    assert.equal(current.positions[0]?.side, 'short');
    assert.equal(current.positions[0]?.markPrice, 2400);
    assert.equal(current.positions[0]?.markEstimated, true);
    now += ACCOUNT_STALE_MS;
    assert.equal(accounts().totals.complete, true);
    now++;
    assert.deepEqual(accounts().totals.staleVenues, ['lighter']);
    accountIndex++;
    const next = accounts();
    assert.equal(next.totals.equityUsd, null);
    assert.deepEqual(next.positions, []);
    assert.deepEqual(next.equityCurve, []);
    assert.equal(requests, 1);
    assert.throws(() => accounts({ live: 'true' }), { code: 'invalid_params', status: 400 });
    for (const read of [scalpProfit, scalpTelemetry]) {
      assert.throws(() => read('bad'), error => error instanceof VarLighterError && error.code === 'unavailable' && error.status === 503);
    }
  } finally { engine.close(); }
});
