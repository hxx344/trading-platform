import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capYtExitWindow, evaluateCapYtExit, EXIT_BUCKET_MS } from '../../src/cap-yt/exit.ts';
import { buildExitPlot } from '../src/cap-yt/cap-yt-exit-plot.ts';
import { parseCapYtHistory } from '../src/cap-yt/cap-yt-form.ts';

const now = Date.UTC(2026, 11, 23, 18);
const day = 86_400_000;
const full = { extraShare: 1, costRate: 0 };
const none = { extraShare: 0, costRate: 0 };

function snapshot() {
  return {
    generatedAt: now, staleAfterMs: 180_000,
    assetStatus: { positionsStatus: 'ok', evmWalletCount: 1 }, storage: { degraded: false },
    sources: Object.fromEntries(['cap', 'price', 'rpc', 'asset', 'positions', 'pendle'].map(k => [k, { ok: true, at: now }])),
    wallets: [{ onchainYt: 10_000, eligibleYt: 10_000 }],
    position: { totalOnchainYt: 10_000, totalEligibleYt: 10_000, dailyAccrualCapNow: 60, accruedCap: 120 },
    campaign: { asOf: new Date(now - 900_000).toISOString(), startAt: now - 28 * day, maturityAt: now + 84 * day,
      dailyEmissionCap: 132_000, ytTotal: 22_000_000, remainingCapPool: 11_088_000, cumulativeCapAllocated: 3_912_000 },
    market: { ytPriceUsd: .0267, capPriceUsd: .08, impliedApyPct: 12.46, underlyingApyPct: 3.86 },
    hedge: { totalHedgedCap: 100, positions: [], weightedEntryPriceUsd: .09 },
    settlement: { confirmedCap: 100, matchedCap: 100 },
  };
}

test('实际空单优先匹配累计含外推，旧开仓价和浮盈不影响继续持有；超额最多覆盖一窗新增', () => {
  const s = snapshot();
  const w = capYtExitWindow(s);
  const decay = 10000 * (1.1246 ** (-83 / 365) - 1.1246 ** (-84 / 365));
  assert.ok(Math.abs(w.burn - (decay - 9500 * (1.0386 ** (1 / 365) - 1))) < 1e-9);
  assert.equal(w.rewards, 60);
  assert.equal(w.sample.existingShare, 0);
  const v = evaluateCapYtExit(w, full);
  assert.equal(v.existingK, 0);
  assert.equal(v.existingDelta, -w.burn);
  assert.ok(Math.abs(v.scenarioDelta - (4.8 - w.burn)) < 1e-10);
  assert.equal(v.breakEvenPrice, w.burn / 60);
  assert.equal(v.extraNeeded, w.burn / .08);
  s.hedge.weightedEntryPriceUsd = .50;
  s.hedge.totalHedgedCap = 120;
  assert.deepEqual(capYtExitWindow(s), w);
  s.hedge.totalHedgedCap = 135;
  const partial = capYtExitWindow(s);
  assert.equal(partial.sample.existingShare, .25);
  const half = evaluateCapYtExit(partial, { extraShare: .5, costRate: .1 });
  assert.equal(half.share, .625);
  assert.ok(Math.abs(half.scenarioDelta - (37.5 * .072 - w.burn)) < 1e-10);
  assert.ok(Math.abs(half.extraNeeded - (w.burn / .072 - 15)) < 1e-10);
  s.hedge.totalHedgedCap = 500;
  const capped = evaluateCapYtExit(capYtExitWindow(s), none);
  assert.equal(capped.existingK, v.scenarioK);
  assert.equal(capped.extraNeeded, 0);
});

test('K 跟随价格、全网规模和释放速率；临到期截断，负净衰减没有无穷倍数', () => {
  const s = snapshot();
  const k = () => capYtExitWindow(s).sample.fullK;
  const initial = k();
  s.market.capPriceUsd /= 2;
  assert.equal(k(), initial / 2);
  s.campaign.ytTotal *= 2;
  assert.equal(k(), initial / 4);
  assert.equal(evaluateCapYtExit(capYtExitWindow(s), full).extraNeeded, null);
  s.campaign.ytTotal = 66e6;
  s.campaign.dailyEmissionCap = 220_000;
  assert.ok(Math.abs(k() - initial * 5 / 18) < 1e-12);
  s.campaign.maturityAt = now + day / 4;
  s.wallets[0].eligibleYt = 5_000;
  s.position.totalEligibleYt = 5_000;
  const end = capYtExitWindow(s);
  assert.equal(end.days, .25);
  assert.ok(Math.abs(end.rewards - 55000 / 13200) < 1e-10);
  s.campaign.remainingCapPool = 1_000;
  assert.equal(capYtExitWindow(s).rewards, 1 / 13.2);
  s.market.underlyingApyPct = 25;
  const covered = evaluateCapYtExit(capYtExitWindow(s), none);
  assert.equal(covered.existingK, null);
  assert.ok(covered.existingDelta > 0);
  assert.match(capYtExitWindow(s, s.campaign.maturityAt), /到期/);
});

test('退出条件失效撤下评估，含过期小时、持仓 TTL、折算量和不完整钱包', () => {
  assert.equal(typeof capYtExitWindow(snapshot(), now + 90_000), 'string');
  for (const mutate of [
    s => { s.campaign.asOf = new Date(now - 4_000_000).toISOString(); },
    s => { s.hedge.positions = [{ markDependentQty: true }]; },
    s => { s.storage.degraded = true; },
    s => { s.market.underlyingApyPct = null; },
    s => { s.market.impliedApyPct = NaN; },
    s => { s.position.dailyAccrualCapNow = null; },
    s => { s.wallets = []; },
    s => { s.settlement = null; },
    s => { s.assetStatus.positionsStatus = 'unavailable'; },
    ...Object.keys(snapshot().sources).map(key => s => { s.sources[key].ok = false; }),
  ]) {
    const s = snapshot();
    mutate(s);
    assert.equal(typeof capYtExitWindow(s), 'string');
  }
});

test('退出历史缺字段兼容旧版，错误序列在读层拦截', () => {
  const history = { from: now - day, to: now, campaignPoints: [], localSamples: [] };
  assert.equal(parseCapYtHistory(history).exitSamples, undefined);
  for (const exitSamples of [{}, 'wrong', null]) {
    assert.throws(() => parseCapYtHistory({ ...history, exitSamples }), /退出历史序列/);
  }
});

test('历史按当时空单份额重算，同桶用当前点，缺桶不连线也不误报穿越', () => {
  const p = capYtExitWindow(snapshot()).sample;
  const prev = { ...p, at: now - EXIT_BUCKET_MS, fullK: .9, existingShare: .3 };
  const high = { ...p, fullK: 2 };
  const points = [{ ...prev, at: now - EXIT_BUCKET_MS * 4 }, prev, { ...prev, at: now }];
  const chart = buildExitPlot(points, high, now, 24, full);
  assert.equal(chart.hoverRows.length, 3);
  assert.equal(chart.rows[1].existingK, null);
  assert.equal(chart.rows.at(-1).scenarioK, 2);
  assert.equal(chart.rows.at(-1).existingK, 0);
  assert.equal(chart.rows[0].existingK, .27);
  assert.deepEqual(chart.crossing, { at: now, above: true });
  assert.equal(buildExitPlot([points[0]], high, now, 24, full).crossing, null);
  assert.equal(buildExitPlot(points, high, now, 24, none).crossing, null);
  assert.equal(buildExitPlot([prev], null, now, 24, full).hoverRows.length, 1);
});
