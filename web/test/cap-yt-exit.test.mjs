import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capYtExitWindow, evaluateCapYtExit, exitAllocationTiming, EXIT_BUCKET_MS } from '../../src/cap-yt/exit.ts';
import { buildExitPlot } from '../src/cap-yt/cap-yt-exit-plot.ts';
import { currentSale, defaultSaleInputs, projectSale, saleStress } from '../src/cap-yt/cap-yt-sale.ts';
import { buildCapYtSnapshot, CAP_YT_CASH_MAX_AGE_MS } from '../../src/cap-yt/model.ts';
import { CAP_YT_CAMPAIGN as campaign } from '../../src/cap-yt/contracts.ts';
import { capYtDisplayAt, parseCapYtHistory } from '../src/cap-yt/cap-yt-form.ts';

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
    market: { totalTvlUsd: 20e6, ytPriceUsd: .0267, capPriceUsd: .08, impliedApyPct: 12.46, underlyingApyPct: 3.86 },
    hedge: { totalHedgedCap: 100, positions: [], weightedEntryPriceUsd: .09 },
    settlement: { confirmedCap: 100, matchedCap: 100 },
  };
}

function portfolio() {
  const s = snapshot();
  Object.assign(s.campaign, { expansionThresholdUsd: 65e6, currentPoolCap: 15e6, expandedPoolCap: 25e6 });
  Object.assign(s.settlement, { missingCosts: 0, missingClaims: 0, netCostUsd: 275, claimedYieldUsd: 25 });
  s.position.totalCostUsd = 300;
  s.hedge.positions = [{ qty: 100, entryPriceUsd: .09 }];
  s.hedge.lockedCapValueUsd = 9;
  return s;
}

function project(s, options = {}) {
  const w = capYtExitWindow(s);
  assert.notEqual(typeof w, 'string');
  return projectSale(s, w, { ...defaultSaleInputs, ...options });
}
const targets = (p, yt) => ({ mode: 'custom', endPrice: String(p), endMillions: String(yt) });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, actual + ' vs ' + expected);

function stress(s, options = {}) {
  return saleStress(s, capYtExitWindow(s), { ...defaultSaleInputs, ...options });
}

test('临界条件逐格对照原逐日模型的未舍入到期差额，含末段、补空、负成本和卖出损耗', () => {
  const s = portfolio();
  s.campaign.maturityAt -= day / 3;
  s.saleReference = { at: now - 4 * day, capPriceUsd: .1, ytTotal: 20e6 };
  const fees = { endTvlMillions: '96', extraPct: '43', carryPct: '-9', salePct: '1.5' };
  const r = stress(s, { ...targets(.13, 80), ...fees });
  assert.equal(r.price, .08);
  assert.equal(r.total, 22e6);
  assert.equal(r.limit, 220e6);
  assert.equal(r.rows.length, 6);
  assert.ok(r.expansion > 0 && r.expansion < 84);
  assert.notEqual(r.base, stress(s).base);
  const at = (price, size) => project(s, { ...targets(price, size / 1e6), ...fees }).last.delta;
  close(r.base, at(.08, 22e6));
  for (const { size, values, boundary } of r.rows) {
    assert.equal(values.length, 4);
    for (const [i, p] of [.08, .064, .048, .032].entries()) close(values[i], at(p, size));
    assert.equal(boundary.direction, 1);
    assert.ok(at(boundary.price - .00001, size) < 0);
    close(at(boundary.price, size), 0);
    assert.ok(at(boundary.price + .00001, size) > 0);
  }
  s.settlement.cash = null;
  s.hedge.positions[0].entryPriceUsd = null;
  assert.deepEqual(stress(s, fees).rows, r.rows);
  assert.equal(typeof stress(s, { salePct: '100' }), 'string');
  assert.equal(typeof stress(s, { carryPct: '' }), 'string');
  s.campaign.remainingCapPool = null;
  assert.equal(typeof stress(s), 'string');
});

test('单调高 YT 不触发扩容，各临界点两侧与逐日曲线一致', () => {
  const s = portfolio();
  s.market.capPriceUsd = .06578;
  const r = stress(s);
  assert.deepEqual(r.crossings.map(c => c.ahead), [false]);
  assert.equal(r.expansion, null);
  assert.equal(project(s, targets(.06578, 90)).expansion, null);
  const at = size => project(s, targets(.06578, size / 1e6)).last.delta;
  for (const { size, ahead } of r.crossings) {
    close(at(size), 0);
    assert.equal(at(size - 100) > 0, !ahead);
    assert.equal(at(size + 100) > 0, ahead);
  }
  s.campaign.currentPoolCap = 25e6;
  assert.equal(stress(s).expansion, null);
  assert.equal(stress(s).crossings.length, 1);
});

test('池耗尽与反向敞口不虚报下跌损失，采样无交点与零敞口各自保留', () => {
  const s = portfolio();
  s.campaign.currentPoolCap = 25e6;
  s.campaign.remainingCapPool = 0;
  s.hedge.totalHedgedCap = s.position.accruedCap;
  const flat = stress(s);
  assert.deepEqual(flat.rows[0].boundary, { price: null, direction: 0 });
  assert.ok(flat.base < 0 && flat.crossings.length === 0);
  s.hedge.totalHedgedCap = 5000;
  const reversed = stress(s).rows[0];
  assert.equal(reversed.boundary.direction, -1);
  close(project(s, targets(reversed.boundary.price, 22)).last.delta, 0);
  assert.ok(reversed.values[0] < 0 && reversed.values[3] > 0);
  s.market.ytPriceUsd = .001;
  assert.ok(stress(s).base > 0 && stress(s).crossings.length === 0);
  s.hedge.totalHedgedCap = 0;
  assert.deepEqual(stress(s).rows[0].boundary, { price: null, direction: 1 });
});

test('真实快照到卖出曲线不以五位展示报价、六位空单均价反算，临到期舍零仍可评估', () => {
  function build(remaining, capPriceUsd, count) {
    const at = campaign.maturityMs - remaining;
    const asOf = new Date(at).toISOString();
    return buildCapYtSnapshot({
      now: at, staleAfterMs: 180000, assetEnabled: true, assetImported: true, positionsStatus: 'ok', positionsError: null,
      campaign: { asOf, startMs: campaign.startMs, maturityMs: campaign.maturityMs, capTotal: 15e6, ytTotal: 22e6,
        holders: 500, cumulativeCapAllocated: 14.8e6 }, onchainTotalSupply: 23e6,
      market: { capPriceUsd, impliedApy: .1246, underlyingApy: .0386, ytPriceUsd: 1 - 1.1246 ** (-remaining / day / 365) },
      wallets: [{ walletId: 'a', asOf, eligibleYt: 1e6, onchainYt: 1e6, accruedCap: 200000, costUsd: 10000, autoClaimedYieldUsd: 400 }],
      autoHedges: [], manualHedges: Array.from({ length: count }, (_, i) => ({
        id: String(i), venue: 'test', qty: count === 1 ? 200000 : 1e6, entryPriceUsd: i ? .050001 : .05, updatedAt: at,
      })), funding: [], storage: { degraded: false },
      sources: Object.fromEntries(['cap','price','rpc','asset','positions','pendle'].map(k => [k, { ok: true, at }])),
    });
  }
  const s = build(day, .03626, 1), r = project(s);
  assert.equal(s.market.ytPriceUsd, .00032);
  close(r.today.proceeds, 1e6 * (1 - 1.1246 ** (-1/365)));
  assert.equal(r.best.time, s.generatedAt);
  assert.ok(r.last.delta < -1.6);
  const tiny = build(5 * 60000, .03547, 2);
  assert.equal(tiny.market.ytPriceUsd, 0);
  assert.ok(project(tiny).today.proceeds > 1);
  close(project(tiny).today.hedgePnl, 29061);
  const stale = capYtExitWindow(tiny, tiny.generatedAt + 180001);
  assert.equal(typeof stale, 'string');
});

test('逐日卖出从实时报价起步，底息、外推、旧空盈亏各一次，最后一段按实际长度归零', () => {
  const s = portfolio();
  s.campaign.maturityAt = now + 2.25 * day;
  const r = project(s);
  assert.deepEqual(r.rows.map(v => v.time), [now, now + day, now + 2 * day, now + 2.25 * day]);
  close(r.today.net, 267 + 120 * .08 + 100 * (.09 - .08) - 275);
  close(r.rows[1].proceeds, 267 * (1 - 1.1246 ** (-1.25 / 365)) / (1 - 1.1246 ** (-2.25 / 365)));
  close(r.last.rewards, 60 * 2.25);
  close(r.last.proceeds, 0);
  close(r.last.net, 9500 * (1.0386 ** (2.25 / 365) - 1) + 255 * .08 + 1 - 275);
  assert.equal(r.best, r.today);
  s.campaign.maturityAt = now + 5000;
  assert.equal(project(s).rows.length, 2);
});

test('最高点比较所有日期，可在中途、到期、现在或全亏中出现，显示到分相同取最早', () => {
  const s = portfolio();
  assert.equal(project(s).best.time, s.campaign.maturityAt);
  s.settlement.netCostUsd = 5_000;
  const r = project(s, targets(.015, 32));
  assert.ok(r.best.time > now && r.best.time < s.campaign.maturityAt);
  assert.equal(r.best.value, Math.max(...r.rows.map(v => v.value)));
  assert.ok(r.best.value < 0);
  s.market.capPriceUsd = .001;
  assert.equal(project(s).best.time, now);
  s.market.ytPriceUsd = 1e-8;
  s.campaign.maturityAt = now + 1;
  const tied = project(s);
  assert.equal(tied.best.value, tied.last.value);
  assert.equal(tied.best.time, now);
});

test('逐日卖出按每一段的合格份额积分，不用到期规模重算前期，扩容前不提前放量并封顶', () => {
  const s = portfolio();
  const r = project(s, targets(.08, 44));
  close(r.last.rewards, 60 * 84 * Math.log(2));
  close(r.rows[42].rewards, 60 * 84 * Math.log(1.5));
  const expanded = project(s, { ...targets(.08, 44), endTvlMillions: '110' });
  close(expanded.expansion, 42);
  close(expanded.rows[42].rewards, r.rows[42].rewards);
  close(expanded.last.rewards, r.rows[42].rewards + (25e6 - 3_912_000 - 42 * 132_000) / 42 * 84 * 10_000 / 22e6 * Math.log(44 / 33));
  const fixed = project(s, { endTvlMillions: '98' });
  close(fixed.last.rewards, (25e6 - 3_912_000) * 10_000 / 22e6);
  assert.equal(project(s, { endTvlMillions: '65' }).expansion, null);
  assert.equal(project(s, { endTvlMillions: '-1' }).includes('TVL'), true);
  s.market.totalTvlUsd = null;
  assert.match(project(s, { endTvlMillions: '100' }), /等待当前 Total TVL/);
  s.campaign.remainingCapPool = 66_000;
  close(project(s).last.rewards, 30);
});

test('存量超额先抵未来累计，按每天末价格补空，计资金成本和卖出损耗，币价恒定时补空不凭空增益', () => {
  const s = portfolio();
  s.hedge.positions[0].qty = s.hedge.totalHedgedCap = 210;
  s.hedge.lockedCapValueUsd = 210 * .09;
  s.campaign.maturityAt = now + 3 * day;
  const r = project(s, { ...targets(.02, 22), extraPct: '50', carryPct: '36.5', salePct: '1' });
  assert.deepEqual(r.rows.map(v => v.extraQty), [0, 0, 15, 45]);
  close(r.today.proceeds, 267 * .99);
  close(r.last.hedgePnl, 210 * (.09 - .02) + 15 * (.04 - .02));
  close(r.last.carry, (210 * (.07 + .05) + 225 * .03) * .001);
  close(r.last.net, r.last.interest + r.last.capValue + r.last.hedgePnl - r.last.carry - 275);
  close(project(s, { extraPct: '100' }).last.net, project(s).last.net);
  assert.ok(project(s, { carryPct: '-20' }).last.net > project(s).last.net);
});

test('缺少开仓均价、投入或底息只比较与现在的差额，超额空单和未对冲 CAP 仍随价格重估', () => {
  const s = portfolio(), opts = targets(.15, 30);
  const r = project(s, opts);
  for (const change of [v => v.hedge.positions.push({ qty: 1, entryPriceUsd: null }),
    v => v.settlement.missingCosts++, v => v.settlement.missingClaims++, v => { v.settlement.netCostUsd = null; }]) {
    const other = structuredClone(s);
    change(other);
    const relative = project(other, opts);
    assert.equal(relative.today.value, 0);
    assert.equal(relative.last.net, null);
    close(relative.last.delta, r.last.net - r.today.net);
    close(relative.last.delta, r.last.delta);
  }
  s.hedge.totalHedgedCap = 0;
  s.hedge.positions = [];
  close(project(s, opts).last.delta - r.last.delta, 100 * (.15 - .08));
});

test('实测变幅只走一次，刷新锚定新值，参考不足时持平，拒绝不合法的输入和零隐含 APY', () => {
  const s = portfolio();
  s.saleReference = { at: now - 6 * day, capPriceUsd: .1, ytTotal: 20e6 };
  const r = project(s);
  close(r.last.price, .064);
  close(r.last.total, 24.2e6);
  close(r.rows[42].total, 23.1e6);
  s.market.capPriceUsd = .05;
  close(project(s).last.price, .025);
  close(project(s, { mode: 'flat' }).last.price, .05);
  s.saleReference.at = now - 3_600_000;
  close(project(s).last.price, .05);
  for (const bad of [targets(0, 33), targets(.1, .001), { salePct: '100' }, { extraPct: '-1' }, { carryPct: '' }]) {
    assert.equal(typeof project(s, bad), 'string');
  }
  s.market.impliedApyPct = 0;
  assert.equal(typeof project(s), 'string');
});

test('已核实空单历史净收支只进净投入一次，流水先过期时仅给相对差额', () => {
  const s = portfolio();
  s.funding = [];
  s.scenarios = [];
  const base = project(s);
  Object.assign(s.settlement, { cash: { at: now - CAP_YT_CASH_MAX_AGE_MS + 10, netUsd: 60 }, netCostUsd: 215 });
  const r = project(s);
  close(r.today.net - base.today.net, 60);
  close(r.last.net - base.last.net, 60);
  close(r.best.delta, base.best.delta);
  const expired = capYtDisplayAt(s, now + 1000);
  assert.equal(expired.settlement.cash, null);
  const relative = project(expired);
  assert.equal(relative.last.net, null);
  assert.ok(relative.missing.includes('Binance 空单历史流水'));
  close(relative.last.delta, base.last.delta);
});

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

test('官方晚发只从应更新的整点算延迟，逐日卖出与覆盖率继续按现价测算', () => {
  const s = portfolio();
  const minute = 60_000;
  const reference = project(s);
  s.campaign.asOf = new Date(now - 60 * minute).toISOString();
  assert.equal(exitAllocationTiming(s).delayMs, 0);
  assert.equal(exitAllocationTiming(s, now + minute).delayMs, minute);
  assert.equal(exitAllocationTiming(s, now + s.staleAfterMs).canSample, true);
  assert.equal(exitAllocationTiming(s, now + s.staleAfterMs + 1).canSample, false);
  for (const age of [86 * minute, day + 86 * minute]) {
    s.campaign.asOf = new Date(now - age).toISOString();
    assert.deepEqual(exitAllocationTiming(s), { asOf: now - age, delayMs: age - 60 * minute, canSample: false });
    assert.deepEqual(project(s).today, reference.today);
    assert.equal(capYtExitWindow(s).rewards, 60);
  }
  s.market.ytPriceUsd *= 2;
  close(project(s).today.proceeds, reference.today.proceeds * 2);
  s.sources.cap.at = now - s.staleAfterMs - 1;
  assert.match(capYtExitWindow(s), /快照暂不可用/);
});

test('退出条件失效撤下评估，含无效快照、持仓 TTL、折算量和不完整钱包', () => {
  assert.equal(typeof capYtExitWindow(snapshot(), now + 90_000), 'string');
  for (const mutate of [
    s => { s.campaign.asOf = null; },
    s => { s.campaign.asOf = new Date(now + 1).toISOString(); },
    s => { s.campaign.asOf = new Date(s.campaign.startAt - 1).toISOString(); },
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

test('现在卖出只用官方已分配量与配对入场金额，扣全额剩余净投入，复用逐日卖出的损耗', () => {
  const amt = 1_200_050.37416439, price = 35000.25 / amt;
  const s = buildCapYtSnapshot({
    now, staleAfterMs: 180000, assetEnabled: true, assetImported: true, positionsStatus: 'ok', positionsError: null,
    campaign: { ...campaign, asOf: snapshot().campaign.asOf, capTotal: 15e6, ytTotal: 22e6, holders: 500, cumulativeCapAllocated: 4e6 },
    onchainTotalSupply: 23e6, market: { ...snapshot().market, impliedApy: .1246, underlyingApy: .0386, ytPriceUsd: price },
    wallets: [{ walletId: 'a', asOf: snapshot().campaign.asOf, eligibleYt: amt, onchainYt: amt, accruedCap: 110000.51,
      costUsd: 40000, autoClaimedYieldUsd: 1120.177123 }],
    autoHedges: [{ id: 'a', source: 'asset', venue: 'Binance', symbol: 'CAPUSDT', qty: 99000, entryPriceUsd: .0982256234567,
      markPriceUsd: .10, notionalUsd: 10000, unrealizedPnlUsd: -100, updatedAt: now }],
    manualHedges: [], funding: [], storage: { degraded: false },
    capCash: { cash: { at: now, from: campaign.startMs, fundingUsd: 81.246, feesUsd: -7.885, realizedUsd: 1200.734,
      netUsd: 1274.095, trades: 20, fundingEvents: 12, bnbEstimated: false }, issue: null },
    sources: snapshot().sources,
  });
  const calc = (loss = '0', at = now) => currentSale(s, at, loss);
  const v = calc();
  assert.equal(v.cost.toFixed(6), '0.023686');
  assert.equal(v.locked.toFixed(2), '7118.86');
  close(v.proceeds, 35000.25);
  assert.equal(s.settlement.lockedPnlUsd, -23993.25);
  assert.equal(s.settlement.costPerCapUsd, .34186867);
  assert.ok(s.position.accruedCap > s.settlement.confirmedCap);
  // 同一组头寸持有至到期，按完整余池计入新增奖励，历史净收支只抵扣一次。
  const h = s.settlement.hold;
  const total = 110000.51 + (15e6 - 4e6) * amt / 22e6;
  const income = amt * (1.0386 ** ((campaign.maturityMs - now) / day / 365) - 1) * .95;
  const net = 40000 - 1120.177123 - income - 1274.095;
  const entry = 99000 * .0982256234567;
  const cents = x => Number(x.toFixed(2));
  assert.equal(cents(h.totalCap), cents(total));
  assert.equal(cents(h.addedCap), cents(total - s.settlement.confirmedCap));
  assert.equal(cents(h.totalCap), s.position.expectedTotalCap);
  assert.equal(h.matchedCap, 99000);
  assert.equal(h.matchedValueUsd, cents(entry));
  assert.equal(h.futureYieldUsd, cents(income));
  assert.equal(h.netCostUsd, cents(net));
  close(h.costPerCapUsd, net / total);
  close(h.remainingCostPerCapUsd, (net - entry) / (total - 99000));
  assert.equal(h.matchedPnlUsd, cents(entry - (net + 1274.095) * 99000 / total + 1274.095));
  assert.equal(h.recoverySurplusUsd, cents(entry - net));
  assert.equal(h.netPnlUsd, cents(entry + (total - 99000) * .08 - net));
  assert.equal(h.netPnlUsd, s.scenarios[0].hedgedNetPnlUsd);
  const noShort = capYtDisplayAt(s, now + 90000).settlement.hold;
  assert.equal(noShort.totalCap, h.totalCap);
  assert.equal(noShort.addedCap, h.addedCap);
  assert.equal(noShort.matchedCap, null);
  assert.equal(noShort.matchedValueUsd, null);
  assert.equal(noShort.futureYieldUsd, h.futureYieldUsd);
  assert.equal(noShort.netCostUsd, null);
  assert.equal(noShort.matchedPnlUsd, null);
  const noPendle = capYtDisplayAt({ ...s, sources: { ...s.sources, pendle: { ok: false, at: now } } }, now).settlement.hold;
  assert.equal(noPendle.totalCap, h.totalCap);
  assert.equal(noPendle.matchedValueUsd, h.matchedValueUsd);
  assert.equal(noPendle.futureYieldUsd, null);
  assert.equal(noPendle.costPerCapUsd, null);
  assert.equal(noPendle.netPnlUsd, null);
  const noPrice = capYtDisplayAt({ ...s, sources: { ...s.sources, price: { ok: false, at: now } } }, now);
  assert.equal(noPrice.settlement.hold.netPnlUsd, null);
  assert.equal(noPrice.settlement.hold.totalCap, h.totalCap);
  close(calc('1.5').locked, v.locked - .015 * v.proceeds);
  close(calc('1.5').proceeds, project(s, { salePct: '1.5' }).today.proceeds);
  for (const loss of ['', 'abc', '-1', '100', 'Infinity']) assert.equal(typeof calc(loss), 'string');
  s.sources.price.ok = false;
  s.exitMarket.impliedApyPct = s.exitMarket.underlyingApyPct = s.exitMarket.capPriceUsd = null;
  assert.deepEqual(calc(), v);
  for (const invalid of [null, 'bad', new Date(now + 1).toISOString(), new Date(s.campaign.startAt - 1).toISOString()]) {
    s.campaign.asOf = invalid;
    assert.match(calc('0', now + 2), /快照暂不可用/);
  }
  s.campaign.asOf = new Date(now - 7_200_000).toISOString();
  assert.deepEqual(calc(), v, '晚发时沿用已确认分配量，不把外推奖励计入现在卖出');
  for (const key of ['rpc', 'pendle', 'asset', 'cap']) {
    s.sources[key].ok = false;
    assert.equal(typeof calc(), 'string');
    s.sources[key].ok = true;
  }
  assert.equal(calc('0', now + 90000).locked, null);
  assert.equal(typeof calc('0', s.campaign.maturityAt), 'string');
  s.settlement.cash.at = now - CAP_YT_CASH_MAX_AGE_MS - 1;
  assert.equal(calc().cost, null);
  s.settlement.cash.at = now;
  s.settlement.matchedCap = .01;
  s.settlement.matchedValueUsd = 0;
  s.saleBasis.matchedValue = .00097;
  close(calc().locked, .00097 - v.remaining);
  s.settlement.matchedCap = 0;
  s.saleBasis.matchedValue = .00001 * .0982256234567;
  close(calc().locked, s.saleBasis.matchedValue - v.remaining);
  s.saleBasis.matchedValue = 0;
  assert.equal(calc().locked, null);
  assert.equal(calc().cost, v.cost);
  s.saleBasis.confirmed = 0;
  assert.equal(calc().cost, null);
  s.settlement.missingClaims = 1;
  assert.equal(calc().remaining, null);
  assert.equal(calc().proceeds, v.proceeds);
});
