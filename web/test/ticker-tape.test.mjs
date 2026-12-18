import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TICKER_MAX_FUTURE_MS,
  TICKER_TAPE_PATH,
  formatTickerSecondary,
  formatTickerValue,
  isTickerItemStale,
  parseTickerTapeView,
  resolveTickerHref,
  tickerSpeedBand,
  tickerValueUnitLabel,
} from '../../src/ticker-tape.ts';
import { isTickerTapeKey } from '../src/use-live-resource.ts';

function sampleItem(overrides = {}) {
  return {
    id: 'perp:BTC',
    symbol: 'BTC',
    category: 'perp',
    venue: 'Binance',
    source: 'perpetual',
    value: 92450.5,
    valueUnit: 'usd',
    secondary: { label: '年化', value: 10.95, unit: 'pct_annual', signed: true },
    direction: 'up',
    updatedAt: 1_760_000_000_000,
    staleAfterMs: 30_000,
    stale: false,
    targetPage: 'monitor',
    href: '#/monitor',
    ...overrides,
  };
}

function sampleView(overrides = {}) {
  return {
    schemaVersion: 1,
    latestUpdatedAt: 1_760_000_000_000,
    activeSources: ['perpetual'],
    liveCount: 1,
    staleCount: 0,
    items: [sampleItem()],
    ...overrides,
  };
}

test('parseTickerTapeView 接受合法响应并拒绝畸形字段与危险链接', () => {
  const parsed = parseTickerTapeView(sampleView());
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].symbol, 'BTC');
  assert.equal(parsed.items[0].secondary?.unit, 'pct_annual');

  const empty = parseTickerTapeView({
    schemaVersion: 1,
    latestUpdatedAt: null,
    activeSources: [],
    liveCount: 0,
    staleCount: 0,
    items: [],
  });
  assert.equal(empty.items.length, 0);
  assert.equal(empty.latestUpdatedAt, null);

  for (const bad of [
    null,
    { ...sampleView(), schemaVersion: 2 },
    { ...sampleView(), latestUpdatedAt: 0 },
    { ...sampleView(), activeSources: ['unknown'] },
    { ...sampleView(), liveCount: -1 },
    { ...sampleView(), staleCount: 1.5 },
    { ...sampleView(), items: [sampleItem({ value: 0 })] },
    { ...sampleView(), items: [sampleItem({ value: Number.NaN })] },
    { ...sampleView(), items: [sampleItem({ updatedAt: -1 })] },
    { ...sampleView(), items: [sampleItem({ staleAfterMs: 0 })] },
    { ...sampleView(), items: [sampleItem({ href: 'javascript:alert(1)' })] },
    { ...sampleView(), items: [sampleItem({ href: 'https://example.com' })] },
    { ...sampleView(), items: [sampleItem({ targetPage: 'unknown' })] },
    { ...sampleView(), items: [sampleItem({ category: 'bond' })] },
    { ...sampleView(), items: [sampleItem({ secondary: { label: '溢价', value: 1, unit: 'bad', signed: true } })] },
  ]) {
    assert.throws(() => parseTickerTapeView(bad));
  }
});

test('isTickerItemStale 本地时钟二次复核过期、服务端陈旧与时钟超前（L049）', () => {
  const base = 1_760_000_000_000;
  const item = sampleItem({ updatedAt: base, staleAfterMs: 30_000, stale: false });
  assert.equal(isTickerItemStale(item, base + 30_000), false);
  assert.equal(isTickerItemStale(item, base + 30_001), true);
  assert.equal(isTickerItemStale(item, base - TICKER_MAX_FUTURE_MS), false);
  assert.equal(isTickerItemStale(item, base - TICKER_MAX_FUTURE_MS - 1), true);
  assert.equal(isTickerItemStale({ ...item, stale: true }, base), true);
});

test('formatTickerValue 与 formatTickerSecondary 覆盖各量级、单位与正负号', () => {
  assert.equal(formatTickerValue(105_432.9, 'usd'), '$105,433');
  assert.equal(formatTickerValue(68_420.55, 'usd'), '$68,420.6');
  assert.equal(formatTickerValue(145.25, 'usd'), '$145.25');
  assert.equal(formatTickerValue(2.3456, 'usd'), '$2.346');
  assert.equal(formatTickerValue(0.15234, 'usd'), '$0.1523');
  assert.equal(formatTickerValue(0.0045123, 'usd'), '$0.004512');
  assert.equal(formatTickerValue(74.35, 'usdt_bbl'), '$74.35');
  assert.equal(formatTickerValue(2648.5, 'usdt_oz'), '$2,648.50');
  assert.equal(formatTickerValue(56.42, 'vol_pts'), '56.4%');
  assert.equal(formatTickerValue(Number.NaN, 'usd'), '--');

  assert.equal(formatTickerSecondary(null), null);
  assert.equal(formatTickerSecondary({ label: '年化', value: 12.34, unit: 'pct_annual', signed: true }), '年化 +12.3%');
  assert.equal(formatTickerSecondary({ label: '年化', value: -5.67, unit: 'pct_annual', signed: true }), '年化 -5.7%');
  assert.equal(formatTickerSecondary({ label: '溢价', value: 0, unit: 'pct', signed: true }), '溢价 0.00%');
  assert.equal(formatTickerSecondary({ label: '24h', value: -1.25, unit: 'pts', signed: true }), '24h -1.3pt');
  assert.equal(formatTickerSecondary({ label: 'BZ-CL', value: 3.82, unit: 'usdt_bbl', signed: true }), 'BZ-CL +$3.82');
  assert.equal(formatTickerSecondary({ label: '金油比', value: 37.55, unit: 'bbl_per_oz', signed: false }), '金油比 37.55');

  assert.equal(tickerValueUnitLabel('usd'), 'USD');
  assert.equal(tickerValueUnitLabel('usdt_bbl'), 'USDT/桶');
  assert.equal(tickerValueUnitLabel('usdt_oz'), 'USDT/盎司');
  assert.match(tickerValueUnitLabel('vol_pts'), /DVOL/);
});

test('tickerSpeedBand、resolveTickerHref 与 isTickerTapeKey', () => {
  assert.equal(tickerSpeedBand(6), 'xs');
  assert.equal(tickerSpeedBand(10), 'sm');
  assert.equal(tickerSpeedBand(14), 'md');
  assert.equal(tickerSpeedBand(18), 'lg');
  assert.equal(tickerSpeedBand(19), 'xl');

  const full = new Set(['monitor', 'oil', 'goldoil', 'hynix', 'options', 'var-screener']);
  assert.equal(resolveTickerHref({ targetPage: 'oil', href: '#/oil' }, full), '#/oil');
  assert.equal(resolveTickerHref({ targetPage: 'options', href: '#/options/iv' }, full), '#/options/iv');

  const monitorOnly = new Set(['monitor']);
  assert.equal(resolveTickerHref({ targetPage: 'oil', href: '#/oil' }, monitorOnly), '#/monitor');
  assert.equal(resolveTickerHref({ targetPage: 'goldoil', href: '#/goldoil' }, monitorOnly), '#/monitor');
  assert.equal(resolveTickerHref({ targetPage: 'hynix', href: '#/hynix' }, monitorOnly), '#/monitor');
  assert.equal(resolveTickerHref({ targetPage: 'options', href: '#/options/iv' }, monitorOnly), null);
  assert.equal(resolveTickerHref({ targetPage: 'var-screener', href: '#/var-screener' }, monitorOnly), null);

  assert.equal(resolveTickerHref({ targetPage: 'oil', href: '#/oil' }, new Set()), null);
  assert.equal(isTickerTapeKey(TICKER_TAPE_PATH), true);
  assert.equal(isTickerTapeKey('/api/ticker-tape?a=1'), false);
  assert.equal(isTickerTapeKey('/api/shell'), false);
});
