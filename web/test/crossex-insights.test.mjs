import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyKoruPair, pairKey } from '../../src/crossex/pair.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT } from '../../src/crossex/pepe.ts';
import { entryBasisView, flatFundingRate, holdingResult, holdingView, orderImpact, tradeResult } from '../src/crossex/desk-insights.ts';
import { ACCOUNT_FEE_TTL } from '../../src/crossex/types.ts';
import { feeRates, previewFees, rateLabel } from '../src/crossex/entry-costs.ts';
import { fundingGeneration, watchFundingWindow } from '../src/crossex/funding-window.ts';

const pair = legacyKoruPair('BINANCE'), now = 123000;
const row = { pair, key: pairKey(pair), ownedA: '2', ownedB: '-2', pnlUsd: '1',
  realizedByCoin: { USDT: '8' }, feesByCoin: { USDT: '1', USDC: '-0.1' } };
const account = { at: now, assetPrices: { USDC: '0.9' }, available: '142.34',
  positions: { GATE: '2', BINANCE: '-2', OKX: '0' }, positionDetails: {
    GATE: { qty: '2', fundingFee: '-0.2', initialMargin: '2' },
    BINANCE: { qty: '-2', fundingFee: '0.1', initialMargin: '3' },
  } };
const quote = { venue: 'GATE', markAt: now, mark: '100', funding: '0.001', nextFunding: now + 300000 };
const market = { gate: quote, short: { ...quote, venue: 'BINANCE', funding: '0.002' } };
const state = { account, activePair: pair, market, owned: account.positions };

test('历史账单首次待核时发出的共享查询不能因回包与核清同时发生而获得归属', () => {
  const first = watchFundingWindow('7d', true), second = watchFundingWindow('7d', true);
  const other = watchFundingWindow('30d', false), independent = fundingGeneration('30d');
  const issued = fundingGeneration('7d');
  assert.equal(issued, undefined);
  first();
  const ready = watchFundingWindow('7d', false);
  assert.equal(fundingGeneration('7d'), undefined, '另一入口仍待核');
  second();
  const refreshed = fundingGeneration('7d');
  assert.notEqual(refreshed, issued, '核清后仅新请求取得代次');
  const review = watchFundingWindow('7d', true);
  assert.equal(fundingGeneration('7d'), undefined);
  review();
  assert.notEqual(fundingGeneration('7d'), refreshed, '待核前的缓存和在途应答一并失效');
  assert.equal(fundingGeneration('30d'), independent);
  ready();
  other();
  assert.equal(fundingGeneration('7d'), undefined);
  assert.equal(fundingGeneration('30d'), undefined);
  const reopen = watchFundingWindow('30d', false);
  assert.notEqual(fundingGeneration('30d'), independent);
  reopen();
});

test('列表与详情按同一轮毛利、手续费与资金费合计，不混入累计账本或下期预估', () => {
  const holding = { at: now, fundingUsd: '-0.1', cycle: { from: 50000, grossUsd: '3', feesUsd: '-0.05' } };
  const current = { ...row, holding };
  assert.equal(holdingResult(state, current, now).net.toFixed(), '2.95');
  assert.equal(holdingResult(state, { ...current, realizedByCoin: null }, now).net.toFixed(), '2.95');
  assert.equal(holdingResult(state, current, now + 6000), null);
  assert.equal(holdingResult(state, { ...current, pending: true }, now), null);
  assert.equal(holdingResult(state, { ...current, holding: { ...holding, at: now - 1 } }, now), null);
  for (const cycle of [undefined, { from: 1, grossUsd: '3' }, { ...holding.cycle, from: now + 1 }]) {
    const incomplete = holdingResult(state, { ...current, holding: { ...holding, cycle } }, now);
    assert.equal(incomplete.net, null);
    assert.equal(incomplete.funding.toFixed(), '-0.1');
  }
});

test('预览按真实挂单腿与角色逐腿选取实收，未命中显示委托假设，过期换绑和缺汇率不沿用', () => {
  const plan = { mode: 'maker', makerLeg: 'B', action: 'open', pair, short: 'BINANCE', feeBps: '7.5' };
  const pricing = { next: '10', nextB: '12', shortLimit: '100', open: { gateVwap: '90', shortVwap: '101' } };
  const feeSamples = { bindingVersion: 'bound', entries: [
    { symbol: pair.legA.symbol, role: 'taker', coin: 'USDT', at: now, bps: '2' },
    { symbol: pair.legB.symbol, role: 'maker', coin: 'USDT', at: now, bps: '-1' },
    { symbol: pair.legA.symbol, role: 'maker', coin: 'USDC', at: now, bps: '1' },
    { symbol: pair.legB.symbol, role: 'taker', coin: 'USDT', at: now + 1, bps: '1' },
  ] };
  const snapshot = { ...state, configured: true, bindingVersion: 'bound', feeSamples };
  const preview = previewFees(snapshot, pair, plan, pricing, account, now);
  assert.equal(preview.total.toFixed(), '0.06');
  assert.equal(preview.note, null);
  assert.deepEqual(preview.rates.map(r => [r.role, r.source]), [['taker', '实收'], ['maker', '实收']]);
  const values = rates => rates.map(r => [r.source, r.bps.toFixed()]);
  const fallback = [['假设', '7.5'], ['假设', '7.5']];
  assert.deepEqual(values(feeRates(snapshot, pair, { ...plan, makerLeg: 'A' }, now)), fallback);
  assert.deepEqual(values(feeRates(snapshot, pair, { ...plan, mode: 'rpi' }, now)), [['实收', '2'], ['假设', '7.5']]);
  assert.deepEqual(values(feeRates(snapshot, pair, plan, now, { maker: '0', taker: '', rpi: '' })), [['实收', '2'], ['模拟', '0']]);
  assert.deepEqual(values(feeRates({ ...snapshot, bindingVersion: 'new' }, pair, plan, now)), fallback);
  assert.deepEqual(values(feeRates(snapshot, pair, plan, now + 6000)), fallback);
  const next = now + 86400000;
  assert.deepEqual(values(feeRates({ ...snapshot, account: { ...account, at: next } }, pair, plan, next)), fallback);
  assert.equal(previewFees(snapshot, pair, plan, pricing, { ...account, assetPrices: { USDT: '0' } }, now).total, null);
  assert.equal(plan.feeBps, '7.5');
});

test('标准状态按合约、角色和绑定选费率，零费率与返佣有效，实收偏差逐腿计时，模拟隔离', () => {
  const at = 1700000000000, bindingVersion = 'account-v1';
  const plan = { mode: 'maker', makerLeg: 'A', feeBps: '7.5' };
  const a = pair.legA.symbol, b = pair.legB.symbol;
  const accountFees = { bindingVersion, at: at - 1000, entries: [
    { symbol: a, role: 'maker', bps: '1', source: 'default' },
    { symbol: a, role: 'maker', bps: '0', source: 'special' },
    { symbol: b, role: 'taker', bps: '-0.01234567890123', source: 'default' },
    { symbol: b, role: 'taker', bps: '', source: 'special' },
    { symbol: b, role: 'rpi', bps: '4', source: 'special' },
    { symbol: a, role: 'rpi', bps: ' ', source: 'default' },
    { symbol: a, role: 'taker', bps: '10001', source: 'special' },
  ] };
  const feeSamples = { bindingVersion, entries: [
    { symbol: a, role: 'maker', bps: '0.2', coin: 'USDT', at: at - 3000 },
    { symbol: a, role: 'rpi', bps: '-0.3', coin: 'USDT', at: at - 5000 },
  ] };
  const snapshot = { configured: true, bindingVersion, account: { at }, accountFees, feeSamples };
  const read = (change = {}, mode = plan, custom) => feeRates({ ...snapshot, ...change }, pair, mode, at, custom);
  const values = rates => rates.map(r => [r.source, r.bps?.toFixed()]);
  const original = structuredClone(snapshot);
  const [first, second] = read();
  assert.deepEqual(values([first, second]), [['合约特例', '0'], ['场所默认', '-0.01234567890123']]);
  assert.equal(first.at, at - 1000);
  assert.equal(first.sampleAt, at - 3000);
  assert.equal(first.deviation.toFixed(), '0.2');
  assert.match(rateLabel(first), /Maker 合约特例 0 bp.*实收偏差 \+0.2 bp/);
  assert.equal(second.deviation, null);
  assert.deepEqual(values(read({}, { ...plan, mode: 'rpi' }))[0], ['实收', '-0.3']);
  assert.deepEqual(values(read({ feeSamples: undefined }, { ...plan, mode: 'rpi' }))[0], ['假设', '7.5']);
  assert.deepEqual(values(read({}, { ...plan, mode: 'rpi', makerLeg: 'B' })), [['假设', '7.5'], ['合约特例', '4']]);
  assert.deepEqual(values(read({}, plan, { maker: '-1', taker: '0' })), [['模拟', '-1'], ['模拟', '0']]);
  assert.equal(read({}, plan, { maker: 'oops' })[0].bps, null);
  assert.equal(read({}, plan, { maker: ' ' })[0].source, '合约特例');
  assert.deepEqual(snapshot, original);
  for (const change of [{ at: at - ACCOUNT_FEE_TTL }, { at: at + 1 }, { bindingVersion: 'old' }]) {
    assert.deepEqual(values(read({ accountFees: { ...accountFees, ...change } })), [['实收', '0.2'], ['假设', '7.5']]);
  }
  for (const change of [{ bindingVersion: 'old' }, { accountError: '待核' }, { account: { at: at - 6000 } }]) {
    assert.deepEqual(values(read(change)), [['假设', '7.5'], ['假设', '7.5']]);
  }
});

test('同向数量配对缺少吃单均价时解释为何不合计手续费，不用保护限价替代', () => {
  const same = { ...pair, legB: { ...pair.legB, side: pair.legA.side } };
  const pricing = { next: '10', nextB: '10', gateLimit: '100', shortLimit: '99', open: null, close: null };
  for (const action of ['open', 'close']) {
    const plan = { mode: 'maker', makerLeg: 'A', action, pair: same, short: 'BINANCE', feeBps: '7.5' };
    const fees = previewFees(state, same, plan, pricing, account, now);
    assert.equal(fees.total, null);
    assert.match(fees.note, /同向数量配对.*缺少吃单均价/);
    assert.equal(fees.rates[1].bps.toFixed(), '7.5');
  }
});

test('组合净额减手续费含返佣，缺凭证、无汇率和未决不臆算，未混入持仓累计资金费', () => {
  assert.equal(tradeResult(row, account).net.toFixed(), '8.09');
  assert.equal(tradeResult(row, { ...account, assetPrices: {} }).net, null);
  assert.equal(tradeResult({ ...row, feesByCoin: null }, account).net, null);
  assert.equal(tradeResult({ ...row, pending: true }, account), null);
  assert.equal(tradeResult({ ...row, realizedByCoin: {}, feesByCoin: {} }, account).net.toFixed(), '1');
});

test('下期资金费按方向和时点，错期、共享、旧价与账户切换均降级', () => {
  const view = holdingView(state, row, now);
  assert.equal(view.im.toFixed(), '5');
  assert.equal(view.paid.toFixed(), '-0.1');
  assert.equal(view.next.toFixed(), '0.2');
  const short = { ...market.short, nextFunding: quote.nextFunding + 60001 };
  const separate = holdingView({ ...state, market: { ...market, short } }, row, now);
  assert.equal(separate.separate, true);
  assert.equal(separate.next, null);
  assert.equal(separate.b.next.value.toFixed(), '0.4');
  assert.equal(holdingView({ ...state, account: { ...account, peerPositionsBySymbol: { [pair.legA.symbol]: '1' } } }, row, now).paid, null);
  assert.equal(holdingView({ ...state, market: { ...market, gate: { ...quote, markAt: now - 12000 } } }, row, now).next, null);
  assert.equal(holdingView(state, row, now + 6000), null);
  assert.equal(holdingView({ ...state, activePair: legacyKoruPair('OKX') }, row, now), null);
  assert.equal(holdingView(state, { ...row, ownedB: '-1' }, now), null);
});

test('PEPE 配对的 OKX 分钟报价参与下期测算，到期只撤预估，不影响在仓资金费', () => {
  const pair = { id: 'pepe', ratioMode: 'qty', ratio: '1000',
    legA: { venue: 'BINANCE', symbol: BN_PEPE_CONTRACT, side: 'LONG' },
    legB: { venue: 'OKX', symbol: OK_PEPE_CONTRACT, side: 'SHORT' } };
  const owned = { [BN_PEPE_CONTRACT]: '2000000', [OK_PEPE_CONTRACT]: '-2000000000' };
  const account = { ...state.account, positionsBySymbol: owned, positionDetailsBySymbol: {
    [BN_PEPE_CONTRACT]: { qty: owned[BN_PEPE_CONTRACT], fundingFee: '0.0761' },
    [OK_PEPE_CONTRACT]: { qty: owned[OK_PEPE_CONTRACT], fundingFee: '0.0011' },
  } };
  const current = { ...row, pair, key: pairKey(pair), ownedA: owned[BN_PEPE_CONTRACT], ownedB: owned[OK_PEPE_CONTRACT] };
  const gate = { ...quote, ...pair.legA, mark: '0.00375', funding: '-0.0002', intervalHours: 8, fundingAt: now };
  const short = { ...quote, ...pair.legB, mark: '0.00000375', funding: '0.00004', intervalHours: 8, fundingAt: now - 55_000 };
  const read = update => holdingView({ ...state, activePair: pair, account, ownedBySymbol: owned,
    market: { gate, short: { ...short, ...update } } }, current, now);
  assert.equal(read({}).next.toFixed(), '1.8');
  assert.ok(read({}).annual.gt(0));
  for (const update of [{ fundingAt: now - 120_000 }, { nextFunding: now }, { funding: null }]) {
    const view = read(update);
    assert.equal(view.next, null);
    assert.equal(view.annual, null);
    assert.equal(view.paid.toFixed(), '0.0772');
  }
});

test('本组在仓累计净收付与下期净年化分开，按实仓各自周期、方向和换汇折算', () => {
  const gate = { ...market.gate, intervalHours: 8, fundingAt: now };
  const short = { ...market.short, mark: '110', intervalHours: 4, fundingAt: now,
    intervalUntil: now + 1000, nextFunding: now + 720000 };
  const read = (overrides = {}) => holdingView({ ...state, market: { gate, short: { ...short, ...overrides } } }, row, now);
  const view = read();
  assert.equal(view.paid.toFixed(), '-0.1');
  assert.equal(view.next, null);
  assert.equal(view.annual.toFixed(), '3.723');
  assert.equal(view.marginAnnual.toFixed(), '148.92');
  const negative = read({ funding: '-0.001' });
  assert.equal(negative.annual.toFixed(), '-3.504');
  assert.equal(negative.marginAnnual.toFixed(), '-140.16');
  const zero = read({ funding: '0.001', mark: '100', intervalHours: 8 });
  assert.equal(zero.annual.toFixed(), '0');
  assert.equal(zero.marginAnnual.toFixed(), '0');
  const early = { ...short, intervalHours: 1 / 12, nextFunding: gate.nextFunding, fundingAt: now - 1 };
  for (const at of [now, short.intervalUntil, short.intervalUntil + 1]) {
    const crossed = holdingView({ ...state, market: { gate, short: early } }, row, at);
    assert.equal(crossed.b.next, null);
    assert.equal(crossed.next, null);
    assert.equal(crossed.annual, null);
    assert.equal(crossed.marginAnnual, null);
    assert.equal(crossed.paid.toFixed(), '-0.1');
  }
  assert.equal(read({ intervalHours: undefined, nextFunding: gate.nextFunding }).next.toFixed(), '0.24');
  for (const stale of [{ intervalUntil: now }, { intervalHours: 0 }, { intervalHours: undefined },
    { fundingAt: now - 20000 }, { fundingAt: now - 15000, nextFunding: now + 14400000 }, { nextFunding: now },
    { funding: null }, { symbol: 'BINANCE_FUTURE_OTHER_USDT' }]) {
    const unavailable = read(stale);
    assert.equal(unavailable.annual, null);
    assert.equal(unavailable.marginAnnual, null);
    assert.equal(unavailable.paid.toFixed(), '-0.1');
  }
  const residual = holdingView({ ...state, market: { gate, short } }, { ...row, residual: true }, now);
  assert.equal(residual.annual, null);
  assert.equal(residual.marginAnnual, null);
  const legB = { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_KORU_USDC', side: 'SHORT' };
  const custom = { ...pair, legB, ratioMode: 'notional', ratio: '3' };
  const positions = { ...account.positions, BINANCE: '0' };
  const positionsBySymbol = { [legB.symbol]: '-4' };
  const customState = { ...state, activePair: custom, owned: positions, ownedBySymbol: positionsBySymbol,
    market: { gate: { ...gate, symbol: pair.legA.symbol }, short: { ...short, ...legB, mark: '100' } },
    account: { ...account, positions, positionsBySymbol, positionDetailsBySymbol: {
      [legB.symbol]: { qty: '-4', fundingFee: '1', initialMargin: '20' },
    } } };
  const customRow = { ...row, pair: custom, key: pairKey(custom), ownedB: '-4' };
  const held = holdingView(customState, customRow, now);
  assert.equal(held.paid.toFixed(), '0.7');
  assert.equal(held.annual.toFixed(), '30.441');
  assert.equal(held.im.toFixed(), '20'); // 2 USDT + 20 USDC × 0.9
  assert.equal(held.marginAnnual.toFixed(), '304.41');
  assert.equal(flatFundingRate(customState, custom, now), null);
  customState.account.assetPrices = {};
  assert.equal(holdingView(customState, customRow, now).annual, null);
  assert.equal(holdingView(customState, customRow, now).marginAnnual, null);
  assert.equal(holdingView(customState, customRow, now).paid, null);
  const empty = { GATE: '0', BINANCE: '0', OKX: '0' };
  const flat = { ...customState, owned: empty, ownedBySymbol: {}, account: { ...account, positions: empty } };
  assert.equal(flatFundingRate(flat, custom, now).toFixed(), '51.465');
});

test('杠杆年化只用两腿独占且为正的实仓初始保证金，缺证不套用全户金额、预留或杠杆倍数', () => {
  const current = { ...row, reservedUsd: '12' };
  const snapshot = { ...state, ownedPair: pair, market: {
    gate: { ...market.gate, intervalHours: 8, fundingAt: now },
    short: { ...market.short, intervalHours: 8, fundingAt: now },
  } };
  const read = (overrides = {}) => holdingView({ ...snapshot, account: {
    ...account, initialMargin: '1000', leverage: { GATE: '3', BINANCE: '7' }, ...overrides,
  } }, current, now);
  // 两腿下期净收 0.2 USD，每年 1095 期，主腿名义 200 USD，实际占用 2 + 3 USD。
  assert.equal(read().annual.toFixed(), '1.095');
  assert.equal(read().marginAnnual.toFixed(), '43.8');
  for (const change of [{ ownedPair: { ...pair, ratio: '2' } }, { pendingLeverage: { venue: 'GATE' } }]) {
    assert.equal(holdingView({ ...snapshot, ...change }, current, now).marginAnnual, null);
  }
  const details = account.positionDetails;
  for (const change of [
    { peerPositionsBySymbol: { [pair.legA.symbol]: '1' } },
    { positionDetails: { GATE: details.GATE } },
    { positionDetails: { ...details, GATE: { ...details.GATE, qty: '3' } } },
    { positionDetails: { ...details, GATE: { ...details.GATE, initialMargin: '0' } } },
    ...[undefined, '0', '-1', 'bad'].map(initialMargin => ({
      positionDetails: { ...details, BINANCE: { ...details.BINANCE, initialMargin } },
    })),
  ]) {
    const value = read(change);
    assert.equal(value.annual.toFixed(), '1.095');
    assert.equal(value.marginAnnual, null);
  }
  for (const change of [{ pending: true }, { pendingLeverage: true }, { job: { status: 'review' } }]) {
    assert.equal(holdingView(snapshot, { ...current, ...change }, now), null);
  }
});

test('下单前后按首批带符号数量，开仓预留计整笔，减仓不预报保证金释放', () => {
  const plan = { pair, short: 'BINANCE', action: 'open', qty: '5' };
  const pricing = { next: '1.5', requiredMargin: '15.5' };
  const view = orderImpact(plan, pricing, account);
  assert.deepEqual(view.rows.map(r => r.after.toFixed()), ['3.5', '-3.5']);
  assert.equal(view.buffer.toFixed(), '126.84');
  const close = { ...plan, action: 'close' };
  const reduce = orderImpact(close, pricing, account);
  assert.deepEqual(reduce.rows.map(r => r.after.toFixed()), ['0.5', '-0.5']);
  assert.equal(reduce.buffer, null);
  assert.equal(orderImpact(close, { next: '2.1' }, account), null);
});

test('开仓均价与实际价差视图覆盖正常、负价差、PEPE 精度、跨币种、非价差、陈旧账户与全部降级原因', () => {
  assert.equal(entryBasisView({ ...row, ownedA: '0', ownedB: '0' }, true), null);

  const ok = entryBasisView({
    ...row,
    entryBasis: { avgPriceA: '100.1234567', avgPriceB: '100.3734567', spreadBps: '24.96918' },
  }, true);
  assert.equal(ok.available, true);
  assert.equal(ok.avgPriceA, '100.123457');
  assert.equal(ok.avgPriceB, '100.373457');
  assert.equal(ok.avgPairText, '100.123457 / 100.373457');
  assert.equal(ok.spreadText, '+24.97 bp');
  assert.equal(ok.spreadCompact, '+24.97 bp');
  assert.equal(ok.spreadTone, 'cx-up');
  assert.equal(ok.note, null);

  const neg = entryBasisView({
    ...row,
    entryBasis: { avgPriceA: '100.5', avgPriceB: '100', spreadBps: '-49.75124378' },
  }, true);
  assert.equal(neg.spreadText, '-49.75 bp');
  assert.equal(neg.spreadTone, 'cx-down');

  const zero = entryBasisView({
    ...row,
    entryBasis: { avgPriceA: '100', avgPriceB: '100', spreadBps: '0' },
  }, true);
  assert.equal(zero.spreadText, '0 bp');
  assert.equal(zero.spreadTone, '');

  const pepePair = {
    id: 'pepe', ratioMode: 'qty', ratio: '1000',
    legA: { venue: 'BINANCE', symbol: BN_PEPE_CONTRACT, side: 'LONG' },
    legB: { venue: 'OKX', symbol: OK_PEPE_CONTRACT, side: 'SHORT' },
  };
  const pepe = entryBasisView({
    ...row, pair: pepePair, key: pairKey(pepePair), ownedA: '3', ownedB: '-3000',
    entryBasis: { avgPriceA: '0.008123456', avgPriceB: '0.000008135456', spreadBps: '14.77204185' },
  }, true);
  assert.equal(pepe.avgPriceA, '0.008123456');
  assert.equal(pepe.avgPriceB, '0.000008135456');
  assert.equal(pepe.spreadText, '+14.77 bp');

  const flokiPair = {
    id: 'floki', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_FLOKI_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_FLOKI_USDT', side: 'SHORT' },
  };
  const floki = entryBasisView({
    ...row, pair: flokiPair, key: pairKey(flokiPair),
    entryBasis: { avgPriceA: '0.00001588', avgPriceB: '0.00001592', spreadBps: '25.18891688' },
  }, true);
  assert.equal(floki.avgPriceA, '0.00001588');
  assert.equal(floki.avgPriceB, '0.00001592');
  assert.equal(floki.spreadText, '+25.19 bp');

  const subDime = entryBasisView({
    ...row, pair: flokiPair, key: pairKey(flokiPair),
    entryBasis: { avgPriceA: '0.05123456', avgPriceB: '0.05134567', spreadBps: '21.68653351' },
  }, true);
  assert.equal(subDime.avgPriceA, '0.05123456');
  assert.equal(subDime.avgPriceB, '0.05134567');

  const crossPair = {
    id: 'cross', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG' },
    legB: { venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_ETH_USDC', side: 'SHORT' },
  };
  const cross = entryBasisView({
    ...row, pair: crossPair, key: pairKey(crossPair),
    entryBasis: { avgPriceA: '3200.5', avgPriceB: '3205.25', spreadBps: null, spreadUnavailableReason: 'cross-quote' },
  }, true);
  assert.equal(cross.available, true);
  assert.equal(cross.crossQuote, true);
  assert.equal(cross.avgPriceA, '3,200.5 USDT');
  assert.equal(cross.avgPriceB, '3,205.25 USDC');
  assert.equal(cross.avgPairText, '3,200.5 USDT / 3,205.25 USDC');
  assert.equal(cross.spreadText, '—');
  assert.equal(cross.spreadCompact, null);
  assert.match(cross.note, /跨计价币/);

  const nonSpread = entryBasisView({
    ...row,
    entryBasis: { avgPriceA: '100', avgPriceB: '50', spreadBps: null, spreadUnavailableReason: 'non-spread-pair' },
  }, true);
  assert.equal(nonSpread.available, true);
  assert.equal(nonSpread.spreadText, '—');
  assert.equal(nonSpread.spreadCompact, null);
  assert.match(nonSpread.note, /非等量同标的/);

  const stale = entryBasisView({
    ...row,
    entryBasis: { avgPriceA: '100', avgPriceB: '101', spreadBps: '100' },
  }, false);
  assert.equal(stale.available, false);
  assert.equal(stale.avgPairText, null);
  assert.equal(stale.spreadCompact, null);
  assert.equal(stale.note, '账户待刷新');

  for (const [reason, expected] of [
    ['unverified', /待核实实仓或未决委托/],
    ['missing-basis', /缺少完整成本或均价凭证/],
    ['history-truncated', /本地成交记录已截断/],
    ['repair-adjusted', /含单腿修复或调仓调整/],
  ]) {
    const degraded = entryBasisView({ ...row, entryBasis: null, entryBasisUnavailableReason: reason }, true);
    assert.equal(degraded.available, false);
    assert.equal(degraded.avgPriceA, '—');
    assert.equal(degraded.avgPriceB, '—');
    assert.equal(degraded.avgPairText, null);
    assert.equal(degraded.spreadText, '—');
    assert.equal(degraded.spreadCompact, null);
    assert.match(degraded.note, expected);
  }
  assert.match(entryBasisView({ ...row }, true).note, /暂无已核实开仓均价/);
});
