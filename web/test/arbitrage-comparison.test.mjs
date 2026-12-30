import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSymbolInfo } from '../../src/crossex/pair.ts';
import { D, walkBook } from '../../src/crossex/pair-pricing.ts';
import { lighterOrderIssue } from '../../src/crossex/lighter-rules.ts';
import { nativeEstimate } from '../src/arbitrage/comparison-native.ts';
import { catalogPair, crossEstimate } from '../src/arbitrage/comparison-cross.ts';
import { commonMinimum, comparisonSkew } from '../src/arbitrage/comparison-depth.ts';
import { comparisonIssue, mapSelection } from '../src/arbitrage/comparison-mapping.ts';

const now = 1_795_000_000_000;
const native = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit' };
const mapped = { native, contracts: 'BINANCE_FUTURE_BTC_USDT/BYBIT_FUTURE_BTC_USDT' };
const reverse = (pair) => ({ ...pair, legA: pair.legB, legB: pair.legA });
const row = (r) => { if ('error' in r) assert.fail(r.error); return r; };
const levels = (a, b) => [[a, '1'], [b, '2']];
const asks = levels('99', '101'), bids = levels('103', '101');

function catalog(input = mapped) {
  return { stale: false, updatedAt: now, items: input.contracts.split('/').map(symbol => ({
    ...parseSymbolInfo(symbol), tag: '', step: '0.1', tick: '0.01', min: '0.1', supportCross: true,
  })) };
}

function crossData(input = mapped) {
  const directory = catalog(input);
  const pair = catalogPair(input, directory, now);
  function quote(symbol, long) {
    const { venue, quote } = parseSymbolInfo(symbol);
    return { symbol, venue, quoteCoin: quote, at: now, markAt: now, mark: '100',
      bids: long ? levels('98', '97') : bids, asks: long ? asks : levels('104', '105'),
      capacityAt: now, capacity: null, ruleAt: now,
      rule: { min: '0.1', tick: '0.01', step: '0.1', minNotional: null, maxLimit: '100000',
        tiers: [{ min: '0', max: '1000000', leverage: '100', maintenance: '0.01', deduction: '0' }] } };
  }
  const gate = quote(pair.legA.symbol, true), short = quote(pair.legB.symbol, false);
  const state = {
    now, activePair: pair, configured: true, sessionScope: 'a'.repeat(64), bindingVersion: 'one',
    market: { gate, short }, account: { uid: 'mock', at: now, available: '100',
      leverageBySymbol: { [pair.legA.symbol]: '5', [pair.legB.symbol]: '5' } },
    accountFees: { at: now, bindingVersion: 'one',
      entries: [gate, short].map(q => ({ symbol: q.symbol, role: 'taker', source: 'special', bps: '3' })) },
  };
  const estimate = (qty = '2') => crossEstimate(input, directory, state.activePair, state,
    { a: state.market.gate, b: state.market.short, time: now }, qty, false);
  return { directory, pair, state, gate, short, estimate };
}

function addLimits(cross) {
  for (const q of [cross.gate, cross.short]) {
    const { venue, base } = parseSymbolInfo(q.symbol);
    const spec = { value: '1', at: now, step: q.rule.step, tick: q.rule.tick };
    if (venue === 'LIGHTER') {
      q.bookSpec = { ...spec, native: base + ':1',
        lighter: { minQuote: '1', maxQuote: '10000000', maxBase: '100000', maxPrice: '100000', reduceOnly: false } };
    } else if (venue === 'HYPERLIQUID') {
      q.bookSpec = { ...spec, native: base };
      q.rule.hlMaxNotional = '5000000';
    } else if (venue === 'ASTER') {
      q.bookSpec = { ...spec, native: base + 'USDT', aster: { minQty: '0.1', maxQty: '5', minQuote: '1',
        minPrice: '0.01', maxPrice: '10000', up: '1.1', down: '0.9' } };
    }
  }
  cross.state.account.assetPrices = { USDC: '1' };
}

function nativeData() {
  const leg = (long) => {
    const data = long ? { bids: levels('98', '97'), asks } : { bids, asks: levels('104', '105') };
    const convert = (levels) => levels.map(([price, quantity]) => ({ price, quantity }));
    return { venue: long ? 'binance' : 'bybit', venueSymbol: 'BTCUSDT', side: long ? 'long' : 'short',
      settleAsset: 'USDT', bound: true, depthKind: 'clob', quoteTime: now, quoteStale: false,
      bid: data.bids[0][0], ask: data.asks[0][0], topBids: convert(data.bids), topAsks: convert(data.asks),
      takerFee: { basis: 'public', percent: 0.05, checkedAt: now },
      spec: { catalogVersion: 'A', settleAsset: 'USDT', minQuantity: '0.1', quantityStep: '0.1', contractSize: '1',
        maxMarketQuantity: '50', maxQuantity: '100', minNotional: '1', tickSize: '0.01' } };
  };
  const data = { ...native, base: 'BTC', fetchedAt: now, long: leg(true), short: leg(false),
    pair: { crossSettlement: false, execOpenSpreadBps: 999 } };
  const portfolio = { now, readEveryMs: 1000, timeoutMs: 3000, legs: [],
    accounts: ['binance', 'bybit'].map((venue, i) => ({
      venue, accountId: 'mock', accountMode: 'mock', positions: { receivedAt: now, data: [] },
      balance: { receivedAt: now, data: { available: i ? '155' : '330', currency: 'USDT' } },
    })) };
  const estimate = (qty = '2') => nativeEstimate(native, data, portfolio, qty, now);
  return { data, portfolio, estimate };
}

test('the long leg is not necessarily A and only the exact native market round-trips', () => {
  const { pair } = crossData();
  assert.deepEqual(mapSelection({ channel: 'native-spread', pair: native, quantity: '1000' }), mapped);
  assert.deepEqual(mapSelection({ channel: 'crossex', pair: reverse(pair) }), mapped);
  const invalid = [
    { ...pair, ratio: '2' }, { ...pair, ratioMode: 'notional' },
    { ...pair, legB: { ...pair.legB, symbol: 'BYBIT_FUTURE_BTC_USDC' } },
    { ...pair, legB: { ...pair.legB, symbol: 'BYBIT_FUTURE_BTC_USDT', side: 'LONG' } },
    { ...pair, legB: { ...pair.legB, symbol: 'BYBIT_FUTURE_ETH_USDT' } },
  ];
  for (const pair of invalid) assert.ok('error' in mapSelection({ channel: 'crossex', pair }));
  for (const longVenue of ['variational', 'hl-xyz', 'rh-lighter', 'bitget']) {
    assert.ok('error' in mapSelection({ channel: 'native-spread', pair: { ...native, longVenue } }));
  }
  assert.ok('error' in mapSelection({ channel: 'native-spread', pair: { ...native, symbol: 'AIUSDT', longVenue: 'aster' } }));
});

test('P1-D1 双向区分 Hyperliquid 报价币和结算币，跨币不试算，保留同币 HYPE 与合法切换', () => {
  for (const [base, other, reason] of [
    ['BTC', 'lighter', '报价币不同'], ['BTC', 'binance', '结算币不同'], ['HYPE', 'lighter', null],
  ]) for (const reverseLegs of [false, true]) {
    const { data } = nativeData();
    const pair = { symbol: base + 'USDT', longVenue: reverseLegs ? other : 'hyperliquid',
      shortVenue: reverseLegs ? 'hyperliquid' : other };
    Object.assign(data, pair, { base });
    for (const detail of [data.long, data.short]) {
      const venue = pair[detail.side + 'Venue'];
      const settleAsset = venue === 'binance' ? 'USDT' : 'USDC';
      Object.assign(detail, { venue, venueSymbol: venue === 'binance' ? pair.symbol : base, settleAsset });
      detail.spec.settleAsset = settleAsset;
    }
    data.pair.crossSettlement = data.long.settleAsset !== data.short.settleAsset;
    const mapping = mapSelection({ channel: 'native-spread', pair });
    assert.deepEqual(mapping.native, pair);
    const cross = crossData(mapping);
    assert.deepEqual(mapSelection({ channel: 'crossex', pair: reverse(cross.pair) }), mapping);
    addLimits(cross);
    const columns = [nativeEstimate(pair, data, null, '2', now), cross.estimate()];
    for (const column of columns) {
      if (reason) {
        assert.deepEqual(Object.keys(column), ['error']);
        assert.match(column.error, new RegExp(reason + '.*缺少同步汇率'));
      } else assert.equal(row(column).spread, '200');
    }
  }
  // Unit exceptions do not themselves establish listing or equity identity.
  assert.equal(comparisonIssue(['HYPERLIQUID', 'LIGHTER'].map(v => parseSymbolInfo(v + '_FUTURE_PURR_USDC'))), undefined);
});

test('P1-D2 按逐档金额和步长求最小量、可开量及两通道交集，跳过跨档断层且无交集时不推荐', () => {
  const n = nativeData();
  n.data.short.spec.minNotional = '154';
  const under = row(n.estimate('1.5'));
  assert.equal(under.spread, undefined);
  assert.equal(under.minimum, '1.6');
  assert.equal(under.capacity, undefined);
  assert.match(under.capacitySource, /不足最小开仓量/);
  assert.ok(row(n.estimate('1.6')).spread);
  // 1 is valid, (1, 2) is not, and [2, 3] is valid again. The account permits at most 1.5.
  n.data.short.spec.minNotional = '100';
  n.data.short.topBids[1].price = '50';
  const gap = row(n.estimate('1.5'));
  assert.equal(gap.minimum, '1');
  assert.equal(gap.capacity, '1');
  assert.equal(gap.spread, undefined);
  assert.ok(row(n.estimate(gap.capacity)).spread);
  assert.ok(row(n.estimate('2')).spread);
  const c = crossData();
  c.directory.items[0].step = c.gate.rule.step = '0.3';
  assert.equal(commonMinimum(gap, row(c.estimate())), '2.1');
  c.gate.rule.maxLimit = '1.8';
  assert.equal(commonMinimum(row(c.estimate()), gap), undefined);
  n.data.long.spec.quantityStep = n.data.short.spec.quantityStep = '0.000000000001';
  n.data.short.spec.minNotional = '154';
  assert.equal(row(n.estimate()).minimum, undefined);
});

test('P1-D4 Lighter 只减、单笔名义及价格步长限制，Hyperliquid 和 Aster 限价保护均约束可开量', () => {
  for (const reverseLegs of [false, true]) {
    const pair = { symbol: 'HYPEUSDT', longVenue: reverseLegs ? 'lighter' : 'hyperliquid',
      shortVenue: reverseLegs ? 'hyperliquid' : 'lighter' };
    const cross = crossData(mapSelection({ channel: 'native-spread', pair }));
    addLimits(cross);
    const lighter = reverseLegs ? cross.gate : cross.short;
    const limits = lighter.bookSpec.lighter;
    assert.ok(row(cross.estimate()).capacity);
    limits.reduceOnly = true;
    assert.match(cross.estimate().error, /仅允许减仓/);
    limits.reduceOnly = false;
    limits.maxQuote = '151';
    const limited = row(cross.estimate('1.5'));
    assert.equal(limited.capacity, '1.4');
    assert.equal(limited.spread, undefined);
    assert.match(limited.issue, /单笔名义上限/);
    assert.ok(row(cross.estimate(limited.capacity)).spread);
    limits.maxPrice = '90';
    assert.equal(row(cross.estimate()).capacity, undefined);
    limits.maxPrice = '120';
    lighter.bookSpec.step = '0.2';
    assert.match(cross.estimate().error, /交易规格待核/);
    lighter.bookSpec.step = '0.1';
    delete lighter.bookSpec.lighter;
    assert.match(cross.estimate().error, /单笔限额/);
  }
  const main = crossData(mapSelection({ channel: 'native-spread',
    pair: { symbol: 'HYPEUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter' } }));
  addLimits(main);
  main.gate.asks = [['100', '60000']];
  main.short.bids = [['103', '60000']];
  const capped = row(main.estimate('50000.1'));
  assert.match(capped.issue, /Hyperliquid 超过单笔/);
  assert.equal(capped.spread, undefined);
  const aster = crossData(mapSelection({ channel: 'native-spread', pair: { ...native, longVenue: 'aster' } }));
  addLimits(aster);
  aster.gate.bookSpec.aster.up = '1';
  const band = row(aster.estimate('1.1'));
  assert.match(band.issue, /标记价保护/);
  assert.equal(band.capacity, '1');
  aster.gate.markAt = now - 12000;
  assert.match(aster.estimate().error, /标记价/);
});

test('P2-D5 四个盘口按最早和最晚时刻核对，任意腿相差超过两秒仅供单独查看', () => {
  const n = nativeData(), c = crossData();
  n.data.long.quoteTime = now - 3900;
  n.data.short.quoteTime = now - 1900;
  c.gate.at = now - 1000;
  c.short.at = now - 2000;
  const a = row(n.estimate()), b = row(c.estimate());
  assert.equal(a.longAt, now - 3900);
  assert.equal(b.shortAt, now - 2000);
  assert.equal(comparisonSkew(a, b), true);
  c.gate.at = now - 1900;
  assert.equal(comparisonSkew(a, row(c.estimate())), false);
});

test('P2-D6 末档名义达标仍按实际扫盘金额核对原生最低额与 Lighter 上限，价格步长冲突时停算', () => {
  const quantity = new D('1.5');
  const n = nativeData();
  const buy = walkBook(n.data.long.topAsks.map(({ price, quantity }) => [price, quantity]), quantity);
  assert.equal(buy.last.times(quantity).toFixed(), '151.5');
  assert.equal(buy.value.toFixed(), '149.5');
  assert.ok(row(n.estimate('1.5')).spread);
  n.data.long.spec.minNotional = '150';
  const under = row(n.estimate('1.5'));
  assert.equal(under.spread, undefined);
  assert.equal(under.minimum, '1.6');
  assert.ok(row(n.estimate(under.minimum)).spread);

  const cross = crossData(mapSelection({ channel: 'native-spread',
    pair: { symbol: 'HYPEUSDT', longVenue: 'hyperliquid', shortVenue: 'lighter' } }));
  addLimits(cross);
  const { short, estimate } = cross;
  const sell = walkBook(short.bids, quantity);
  assert.equal(sell.last.times(quantity).toFixed(), '151.5');
  assert.equal(sell.value.toFixed(), '153.5');
  assert.ok(row(estimate('1.5')).spread);
  short.bookSpec.lighter.maxQuote = '152';
  assert.equal(lighterOrderIssue(short, '1.5', sell.last.toFixed(), false), undefined);
  const over = row(estimate('1.5'));
  assert.equal(over.spread, undefined);
  assert.match(over.issue, /成交金额超过单笔名义上限/);
  assert.equal(over.capacity, '1.4');
  assert.ok(row(estimate(over.capacity)).spread);
  short.bookSpec.tick = '0.1';
  assert.notEqual(short.bookSpec.tick, short.rule.tick);
  assert.match(estimate('1.4').error, /交易规格待核/);
  short.bookSpec.tick = short.rule.tick;
  assert.ok(row(estimate('1.4')).spread);
});

test('native depth is walked in base quantity, fee is percent and balances stay separate', () => {
  const { portfolio, estimate } = nativeData();
  const r = row(estimate());
  assert.deepEqual(r.prices, ['100', '102']);
  assert.equal(r.spread, '200');
  assert.equal(r.fees, '0.202');
  assert.equal(r.margin, '404');
  assert.match(r.marginSource, /假设 1×/);
  assert.equal(r.capacity, '1.5');
  assert.match(r.capacitySource, /多假设 1× \/ 空假设 1×/);
  assert.equal(r.depth, '3');
  assert.equal(Number(r.utilization).toFixed(5), '0.49505');
  portfolio.legs.push({ accountMode: 'mock', accountId: 'mock', venue: 'binance',
    venueSymbol: 'BTCUSDT', symbol: 'BTCUSDT', side: 'long', leverage: '3' });
  assert.match(row(estimate()).capacitySource, /多持仓 3× \/ 空假设 1×/);
  portfolio.accounts[1].balance.receivedAt = now - 5001;
  assert.equal(row(estimate()).capacity, undefined);
});

test('native rejects stale or crossed books, identity and face value drift, and never prices partial fills', () => {
  const { estimate } = nativeData();
  for (const qty of ['3.1', '2.05', '-1', '1e2', '0', '']) assert.equal(row(estimate(qty)).spread, undefined);
  for (const patch of [{ venueSymbol: 'ETHUSDT' }, { settleAsset: 'USDC' }, { quoteTime: now - 6001 },
    { quoteTime: now - 2001 }, { quoteStale: true }, { bid: '102' }, { depthKind: 'olp_tiers' }]) {
    const bad = nativeData();
    Object.assign(bad.data.long, patch);
    assert.ok('error' in bad.estimate());
  }
  const bad = nativeData();
  bad.data.short.spec.contractSize = '1000';
  assert.ok('error' in bad.estimate());
});

test('CrossEx uses ordinary depth in actual direction, account bps, reserved IM and one shared budget', () => {
  const { state, estimate, gate, short, pair } = crossData();
  const r = row(estimate());
  assert.deepEqual(r.prices, ['100', '102']);
  assert.equal(r.spread, '200');
  assert.equal(r.fees, '0.1212');
  assert.equal(r.margin, '80.3');
  assert.equal(r.capacity, '2.3');
  state.activePair = reverse(pair);
  state.market = { gate: short, short: gate };
  assert.deepEqual(estimate(), r);
  gate.capacity = '100';
  assert.equal(row(estimate()).capacity, '0.9');
  gate.capacityAt = now - 6000;
  assert.equal(row(estimate()).capacity, undefined);
  state.account.at = now - 6000;
  const stale = row(estimate());
  assert.equal(stale.margin, undefined);
  assert.match(stale.feeSource, /假设/);
});

test('CrossEx removes invalid catalog, book, account scope and stale capacity evidence', () => {
  const { estimate, directory, state, short } = crossData();
  assert.equal(row(estimate('3.1')).spread, undefined);
  assert.equal(row(estimate('1.05')).spread, undefined);
  short.withdrawnAt = now;
  assert.ok('error' in estimate());
  delete short.withdrawnAt;
  short.at = now - 2001;
  assert.ok('error' in estimate());
  short.at = now;
  state.sessionScope = '';
  assert.ok('error' in estimate());
  state.sessionScope = 'a'.repeat(64);
  directory.updatedAt = now - 600_000;
  assert.ok('error' in estimate());
  directory.updatedAt = now;
  directory.items.pop();
  assert.match(estimate().error, /在售目录未收录/);
});

test('an unbound public book never supplies account capacity or a fabricated native fee', () => {
  const { estimate, data } = nativeData();
  data.long.bound = false;
  data.long.takerFee = { basis: 'missing', percent: null, checkedAt: null };
  const n = row(estimate());
  assert.equal(n.spread, '200');
  assert.equal(n.capacity, undefined);
  assert.equal(n.fees, undefined);
  assert.match(n.feeSource, /缺有效/);
  const unbound = crossData();
  unbound.state.account = null;
  unbound.state.configured = false;
  const c = row(unbound.estimate());
  assert.equal(c.capacity, undefined);
  assert.match(c.feeSource, /假设/);
  assert.match(c.marginSource, /假设/);
});

test('CrossEx tracks peer risk and never subtracts reserved margin from a gross notional quota', () => {
  const { gate, state, estimate } = crossData();
  state.portfolio = { pairs: [], limits: { maxTotalUsd: '500', maxPairUsd: '0' }, reservedUsd: '0', exposureUsd: '200' };
  assert.equal(row(estimate()).capacity, '1.4');
  state.portfolio.reservedUsd = '10';
  const reserved = row(estimate());
  assert.equal(reserved.capacity, undefined);
  assert.match(reserved.capacitySource, /预留/);
  state.portfolio.limits.maxTotalUsd = '0';
  state.account.peerPositionsBySymbol = { [gate.symbol]: '8' };
  gate.rule.tiers[0].max = '901';
  assert.equal(row(estimate()).capacity, '1');
});

test('1000PEPE packs convert once, with the same result when A is the OKX short', () => {
  const pepe = mapSelection({ channel: 'native-spread', pair: { ...native, symbol: 'PEPEUSDT', shortVenue: 'okx' } });
  if ('error' in pepe) assert.fail(pepe.error);
  const { pair, gate, short, state, estimate } = crossData(pepe);
  assert.equal(pair.ratio, '1000');
  short.bookSpec = { native: 'PEPE-USDT-SWAP', at: now, value: '1000' };
  short.bids = [['0.103', '1000'], ['0.101', '2000']];
  short.asks = [['0.104', '2000']];
  short.mark = '0.1';
  assert.equal(row(estimate('2000')).spread, '200');
  state.activePair = { ...reverse(pair), ratio: '0.001' };
  state.market = { gate: short, short: gate };
  assert.equal(row(estimate('2000')).spread, '200');
  state.activePair.ratio = '1';
  assert.ok('error' in estimate('2000'));
});

test('native details already use PEPE base units, while quantity limits remain in exchange lots', () => {
  const { data } = nativeData();
  const pair = { ...native, symbol: 'PEPEUSDT', shortVenue: 'okx' };
  Object.assign(data, pair, { base: 'PEPE' });
  data.long.venueSymbol = '1000PEPEUSDT';
  Object.assign(data.short, { venue: 'okx', venueSymbol: 'PEPE-USDT-SWAP' });
  for (const leg of [data.long, data.short]) {
    leg.spec.contractSize = '1000';
    for (const level of [...leg.topBids, ...leg.topAsks]) {
      level.quantity = String(Number(level.quantity) * 1000);
      level.price = String(Number(level.price) / 1000);
    }
    leg.bid = leg.topBids[0].price;
    leg.ask = leg.topAsks[0].price;
  }
  const result = row(nativeEstimate(pair, data, null, '2000', now));
  assert.equal(result.step, '100');
  assert.equal(result.spread, '200');
  assert.deepEqual(result.prices, ['0.1', '0.102']);
});
