import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TICKER_SYMBOLS,
  MAX_CUSTOM_TICKER_SYMBOLS,
  TICKER_MAX_FUTURE_MS,
  TICKER_TAPE_CONFIG_PATH,
  TICKER_TAPE_PATH,
  defaultTickerTapeConfig,
  defaultTickerTapeConfigFields,
  formatTickerSecondary,
  formatTickerValue,
  isTickerItemStale,
  normalizeTickerSymbolInput,
  parseTickerSymbolList,
  parseTickerTapeConfig,
  parseTickerTapeConfigView,
  parseTickerTapeView,
  resolveTickerHref,
  tickerSpeedBand,
  tickerValueUnitLabel,
} from '../../src/ticker-tape.ts';
import {
  addDraftSymbol,
  buildSavePayload,
  draftFromConfig,
  filterAvailableSymbols,
  isDraftDirty,
  moveDraftSymbol,
  removeDraftSymbol,
  toggleDraftSection,
} from '../src/ticker-tape-form.ts';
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

  const full = new Set(['monitor', 'perpetual', 'oil', 'goldoil', 'hynix', 'options', 'var-screener']);
  assert.equal(resolveTickerHref({ targetPage: 'oil', href: '#/oil' }, full), '#/oil');
  assert.equal(resolveTickerHref({ targetPage: 'options', href: '#/options/iv' }, full), '#/options/iv');
  assert.equal(resolveTickerHref({ source: 'perpetual', targetPage: 'monitor', href: '#/monitor' }, full), '#/perpetual');
  assert.equal(resolveTickerHref({ source: 'perpetual', targetPage: 'monitor', href: '#/monitor' }, new Set(['perpetual'])), '#/perpetual');
  assert.equal(resolveTickerHref({ source: 'perpetual', targetPage: 'monitor', href: '#/monitor' }, new Set(['monitor'])), '#/monitor');
  assert.equal(resolveTickerHref({ source: 'perpetual', targetPage: 'monitor', href: '#/monitor' }, new Set()), null);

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
  assert.equal(TICKER_TAPE_CONFIG_PATH, '/api/ticker-tape/config');
});

test('parseTickerTapeView 扩展字段与 parseTickerTapeConfigView 严格校验', () => {
  const extended = parseTickerTapeView(sampleView({
    speed: 'fast',
    configRevision: 3,
    items: [sampleItem({ fromPosition: true })],
  }));
  assert.equal(extended.speed, 'fast');
  assert.equal(extended.configRevision, 3);
  assert.equal(extended.items[0].fromPosition, true);

  for (const bad of [
    sampleView({ speed: 'turbo' }),
    sampleView({ configRevision: -1 }),
    sampleView({ configRevision: 1.5 }),
    sampleView({ items: [sampleItem({ fromPosition: 'yes' })] }),
  ]) {
    assert.throws(() => parseTickerTapeView(bad));
  }

  assert.equal(normalizeTickerSymbolInput('  brk.b '), 'BRK.B');
  assert.equal(normalizeTickerSymbolInput('bad sym!'), null);
  assert.deepEqual(parseTickerSymbolList(['btc', 'ETH', 'btc']), ['BTC', 'ETH']);
  assert.throws(() => parseTickerSymbolList(['BAD!']));

  const cfg = defaultTickerTapeConfig();
  assert.deepEqual(parseTickerTapeConfig(cfg), cfg);

  const view = {
    schemaVersion: 1,
    config: cfg,
    defaults: defaultTickerTapeConfigFields(),
    sectionsAvailable: { perpetual: true, oil: true, goldoil: false, hynix: false, anthropic: false, optionsIv: true },
    detectedPositions: { symbols: ['NVDA', 'BTC'], unmappedCount: 1, sourcesReady: true },
    availableSymbols: [
      { symbol: 'BTC', category: 'perp', venueCount: 6 },
      { symbol: 'NVDA', category: 'equity', venueCount: 2 },
    ],
    storageError: null,
  };
  assert.deepEqual(parseTickerTapeConfigView(view), view);
  assert.throws(() => parseTickerTapeConfigView({ ...view, detectedPositions: { symbols: ['BAD!'], unmappedCount: 0, sourcesReady: true } }));
  assert.throws(() => parseTickerTapeConfigView({ ...view, availableSymbols: [{ symbol: 'BTC', category: 'spot', venueCount: 1 }] }));
});

test('ticker-tape-form 纯草稿逻辑：脏检查、板块切换、增删排序、筛选与提交载荷', () => {
  const baseCfg = defaultTickerTapeConfig();
  const d0 = draftFromConfig(baseCfg);
  assert.equal(isDraftDirty(d0, baseCfg), false);

  const d1 = toggleDraftSection(d0, 'oil');
  assert.equal(d1.sections.oil, false);
  assert.equal(isDraftDirty(d1, baseCfg), true);

  const badAdd = addDraftSymbol(d1, 'bad symbol');
  assert.ok(badAdd.error);
  assert.deepEqual(badAdd.draft.symbols, d1.symbols);

  const dupAdd = addDraftSymbol(d1, 'btc');
  assert.ok(dupAdd.error?.includes('BTC'));

  const okAdd = addDraftSymbol(d1, ' nvda ');
  assert.equal(okAdd.error, null);
  assert.equal(okAdd.draft.symbols.at(-1), 'NVDA');

  const movedUp = moveDraftSymbol(okAdd.draft, okAdd.draft.symbols.length - 1, -1);
  assert.equal(movedUp.symbols.at(-2), 'NVDA');
  assert.deepEqual(moveDraftSymbol(movedUp, 0, -1).symbols, movedUp.symbols);

  const removed = removeDraftSymbol(movedUp, 'NVDA');
  assert.ok(!removed.symbols.includes('NVDA'));

  // 达到 24 个上限拒绝继续添加
  const fullDraft = { ...d0, symbols: Array.from({ length: MAX_CUSTOM_TICKER_SYMBOLS }, (_, i) => `S${i}`) };
  assert.ok(addDraftSymbol(fullDraft, 'EXTRA').error?.includes(String(MAX_CUSTOM_TICKER_SYMBOLS)));

  const catalog = [
    { symbol: 'BTC', category: 'perp', venueCount: 8 },
    { symbol: 'HYPE', category: 'perp', venueCount: 4 },
    { symbol: 'NVDA', category: 'equity', venueCount: 2 },
    { symbol: 'NVDL', category: 'equity', venueCount: 1 },
  ];
  assert.deepEqual(filterAvailableSymbols(catalog, 'nv', ['BTC'], 10).map(i => i.symbol), ['NVDA', 'NVDL']);
  assert.deepEqual(filterAvailableSymbols(catalog, '', ['BTC', 'HYPE'], 1).map(i => i.symbol), ['NVDA']);

  const payload = buildSavePayload(okAdd.draft, 5);
  assert.equal(payload.expectedRevision, 5);
  assert.equal(payload.sections.oil, false);
  assert.equal(payload.symbols.at(-1), 'NVDA');
});
