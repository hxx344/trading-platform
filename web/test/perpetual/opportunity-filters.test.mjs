import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CAPITAL_ASSUMPTIONS } from '../../../src/vendor/capital-metrics.mjs';
import { perpetualSpreadKey } from '../../../src/vendor/perpetual-spreads.ts';
import { prepareCrossExImport } from '../../src/monitor-perpetual/crossex-import.ts';
import { breakEvenLimitHours, filterOpportunities, opportunityFilterCount } from '../../src/monitor-perpetual/perpetual-opportunity-filters.ts';
import { defaultScannerPreferences, parseScannerPreferences } from '../../src/monitor-perpetual/perpetual-scanner.ts';

const now = 1_800_000_000_000;
const options = { connected: true, priceMode: 'book', opportunityKind: 'funding', now, staleAfterMs: 10_000 };
const context = { options, fx: null, budget: { takerOverrides: { bybit: 0.055 }, slippagePercent: 0.1 }, crossExAvailable: true, capital: DEFAULT_CAPITAL_ASSUMPTIONS,
  varMetaByKey: new Map(), varRestAt: now, varStaleAfterMs: 30_000 };
const leg = (exchange, symbol, rate = 0) => ({
  exchange, symbol, base: 'BTC', quoteCurrency: 'USDT', multiplier: 1,
  assetClass: 'crypto', identitySource: 'fixture', identityVerified: true,
  bid: 100, ask: 100, mark: 100, receivedAt: now, bidAskAt: now, markAt: now,
  fundingRate: rate, fundingIntervalHours: 8, fundingAt: now, nextFundingAt: now + 3_600_000,
});
const pair = { base: 'BTC', long: leg('gate', 'BTC_USDT'), short: leg('bybit', 'BTCUSDT', .00125),
  buyPrice: 100, sellPrice: 100, netSpreadPercent: -2.625 };
const defaults = defaultScannerPreferences.opportunity;
const select = (rows, filters, overrides = {}) => filterOpportunities(rows, { ...defaults, ...filters }, { ...context, ...overrides });

test('旧筛选默认不限，非法项独立回退，回本、方向与入口可一起保存', () => {
  const read = opportunity => parseScannerPreferences(JSON.stringify({ version: 6, opportunity })).opportunity;
  assert.deepEqual(read(), defaults);
  assert.deepEqual(read({ entry: 'other', longExchange: 'a/b', breakEvenDays: '0', shortExchange: 1 }), defaults);
  const filters = { entry: 'either', breakEvenDays: 'custom', customDays: '.5', longExchange: 'rh-lighter', shortExchange: 'gate' };
  assert.deepEqual(read(filters), filters);
  assert.equal(opportunityFilterCount(read(filters)), 4);
  assert.equal(breakEvenLimitHours(filters), 12);
  const rows = [pair];
  assert.equal(select(rows, {}), rows);
  for (const customDays of ['', '0', '-1', 'abc', '2e4', 'Infinity']) {
    assert.deepEqual(select(rows, { breakEvenDays: 'custom', customDays }), []);
  }
});

test('资金费按分批一挂一吃筛选，比较未舍入小时数，忽略收敛收益和整笔滑点', () => {
  // 0.14% / 0.125% × 8 = 8.96h. A rounded 9.0h cannot be used for selection.
  const rows = [pair, { ...pair, netSpreadPercent: 5, short: { ...pair.short, fundingRate: 0 } },
    { ...pair, short: { ...pair.short, fundingRate: -0.1 } },
    { ...pair, short: { ...pair.short, fundingAt: now - 300_001 } },
    { ...pair, long: { ...pair.long, bidAskAt: now - 5_001 } }];
  const filter = { breakEvenDays: 'custom', customDays: '0.3734' };
  assert.deepEqual(select(rows, filter), [pair]);
  assert.deepEqual(select(rows, { ...filter, customDays: '0.3733' }), []);
  assert.deepEqual(select(rows, filter, { budget: { takerOverrides: {} } }), []);
  assert.deepEqual(select(rows, filter, { options: { ...options, priceMode: 'mark' } }), []);
  const budget = { ...context.budget, slippagePercent: 10, makerOverrides: { gate: 0, bybit: 0.5 } };
  assert.deepEqual(select(rows, { ...filter, customDays: '0.30' }, { budget }), [pair]);
  const cross = { ...pair, crossCurrency: true, short: { ...pair.short, quoteCurrency: 'USDC' } };
  assert.deepEqual(select([cross], { breakEvenDays: '7' }), []);
  const fx = { baseCurrency: 'USDT', staleAfterMs: 60_000, rates: { USDC: { bid: 0.9999, ask: 1.0001, at: now } } };
  assert.deepEqual(select([cross], { breakEvenDays: '7' }, { fx }), [cross]);
  assert.deepEqual(select([cross], filter, { fx }), []);
});

test('分批回本恰好 72 小时通过 3 天上限，真实略超时排除', () => {
  const book = { bid: 9.998, ask: 10.002 };
  const exact = { ...pair, long: { ...pair.long, ...book }, short: { ...leg('binance', 'BTCUSDT', 0.0002), ...book } };
  const longer = { ...exact, short: { ...exact.short, fundingRate: 0.000199999999 } };
  // 0.14% in fees + 0.04% crossing, divided by 0.02% per eight hours.
  for (const filters of [{ breakEvenDays: '3' }, { breakEvenDays: 'custom', customDays: '3.00' }]) {
    assert.deepEqual(select([longer, exact], filters), [exact]);
  }
});

test('价格套利回本使用净价差与名义加权资金费，比较未舍入的小时数，不依赖深度核验', () => {
  const prices = (rows, filters) => select(rows, filters, { options: { ...options, opportunityKind: 'spread' } });
  const covered = { ...pair, netSpreadPercent: 0 };
  const over = { ...pair, netSpreadPercent: -2.62501 };
  const never = { ...pair, short: { ...pair.short, fundingRate: 0 } };
  const stale = { ...pair, short: { ...pair.short, fundingAt: now - 301_000 } };
  const rows = [covered, pair, over, never, stale, { ...pair, netSpreadPercent: null },
    { ...covered, long: { ...pair.long, bidAskAt: now - 10_001 } }, { ...covered, crossCurrency: true }];
  assert.deepEqual(prices(rows, { breakEvenDays: '3' }), [covered]);
  assert.deepEqual(prices(rows, { breakEvenDays: '7' }), [covered, pair]);
  assert.deepEqual(prices(rows, { breakEvenDays: '14' }), [covered, pair, over]);
  assert.deepEqual(prices(rows, { breakEvenDays: 'custom', customDays: '7.01' }), [covered, pair, over]);
  const weighted = { ...pair, sellPrice: 101, netSpreadPercent: -2.64 };
  assert.deepEqual(prices([weighted], { breakEvenDays: '7' }), [weighted]);
});

test('原生和 CrossEx 各自校验，任一取并集，行情入口、过期、只减仓和身份不符不得通过', () => {
  const market = { ...pair, long: { ...leg('kraken', 'PF_XBTUSD'), quoteCurrency: 'USD' } };
  assert.equal(prepareCrossExImport(market, options).marketOnly, true);
  const rows = [pair, market, ...[{ reduceOnly: true }, { identityVerified: false }, { bidAskAt: now - 12_000 },
    { fundingAt: now - 301_000 }, { delisting: true }].map(patch => ({ ...pair, long: { ...pair.long, ...patch } }))];
  for (const entry of ['native', 'crossex', 'either']) {
    assert.deepEqual(select(rows, { entry }), [pair]);
    assert.deepEqual(select(rows, { entry }, { options: { ...options, connected: false } }), entry === 'native' ? [] : [pair]);
    assert.deepEqual(select(rows, { entry }, { crossExAvailable: false }), entry === 'crossex' ? [] : [pair]);
  }
  const noFunding = { ...pair, short: { ...pair.short, fundingAt: null } };
  assert.deepEqual(select([noFunding], { entry: 'either' }, { options: { ...options, opportunityKind: 'spread' } }), [noFunding]);
  const reverse = { ...pair, long: pair.short, short: pair.long };
  assert.deepEqual(select([reverse, pair], { longExchange: 'gate', shortExchange: 'bybit', entry: 'either', breakEvenDays: '7' }), [pair]);
  assert.deepEqual(select([pair, reverse], { shortExchange: 'gate' }), [reverse]);
});

test('Variational 原生入口按方向和 REST 时效校验，点差回本不能证明分批挂吃满足上限', () => {
  for (const varSide of ['long', 'short']) {
    const ext = pair.short;
    const row = { ...pair, [varSide]: leg('variational', 'BTC'), [varSide === 'long' ? 'short' : 'long']: ext };
    const meta = { varItem: { symbol: 'BTC', category: 'crypto', contractType: 'perpetual', marketStatus: 'open', quoteStale: false },
      varSide, extQuote: ext, extVenue: ext.exchange, extSymbol: ext.symbol, payback: { hours: 12, complete: true } };
    const varMetaByKey = new Map([[perpetualSpreadKey(row), meta]]);
    const filters = { entry: 'native', [varSide + 'Exchange']: 'variational', breakEvenDays: '3' };
    assert.deepEqual(select([row], { ...filters, breakEvenDays: 'all' }, { varMetaByKey }), [row]);
    assert.deepEqual(select([row], filters, { varMetaByKey }), []);
    assert.deepEqual(select([row], { ...filters, breakEvenDays: 'all' }, { varMetaByKey, varRestAt: now - 30_001 }), []);
    assert.deepEqual(select([row], { entry: 'crossex' }, { varMetaByKey }), []);
    meta.payback.complete = false;
    assert.deepEqual(select([row], filters, { varMetaByKey }), []);
    assert.deepEqual(select([row], { entry: 'either' }, { varMetaByKey }), [row]);
  }
});
