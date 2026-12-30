import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRoute } from '../src/route-parse.ts';
import { tabHref } from '../src/workspace-nav.ts';
import { catalogEntryPath, entrySymbols, isRetryableCatalogError, resolveEntry } from '../src/crossex/crossex-entry.ts';
import { ApiError } from '../src/api.ts';
import { entryDraft, activePairOfDraft, DEFAULT_DRAFT, STATE_PATH } from '../src/crossex/crossex-form.ts';
import { prepareCrossExImport } from '../src/monitor-perpetual/crossex-import.ts';
import { prepareNativeSpreadImport } from '../src/native-spread/native-spread-form.ts';
import { spreadPair, recordSpread } from '../src/crossex/spread-series.ts';
import { isTradingPair, parsePairConfig } from '../../src/crossex/pair.ts';
import { discoverMarkets, parseMessage } from '../../src/vendor/perpetual-exchanges.mjs';
import { createPerpetualChangedPatch, mergePerpetualQuote, withMarketMetadata } from '../../src/vendor/perpetual-stream.mjs';
import { createPerpetualSnapshotAccumulator } from '../src/monitor-perpetual/perpetual-feed.ts';

const now = 1_800_000_000_000;
const options = { now, staleAfterMs: 10_000, priceMode: 'book', opportunityKind: 'spread' };
function leg(exchange, symbol, extra = {}) {
  return { exchange, symbol, base: 'BTC', rawBase: 'BTC', quoteCurrency: 'USDT', multiplier: 1, assetClass: 'crypto',
    identitySource: 'fixture', bid: 99, ask: 100, mark: 100, bidAskAt: now, receivedAt: now, markAt: now,
    fundingAt: now, fundingRate: 0.001, fundingIntervalHours: 8, ...extra };
}
const long = leg('binance', 'BTCUSDT'), short = leg('bybit', 'BTCUSDT');
const row = { base: 'BTC', long, short };
function prepare(overrides = {}, controls = {}) {
  return prepareCrossExImport({ ...row, ...overrides }, { ...options, ...controls });
}
const live = items => ({ items, stale: false, error: null });

function streamQuote(market, ...messages) {
  let quote;
  for (const message of messages) {
    const [update] = parseMessage(market.exchange, message, [market], now);
    quote = withMarketMetadata(mergePerpetualQuote(quote, update, now), market);
  }
  return quote;
}

test('PEPE 排行从真实目录格式和行情帧双向带入两种预填，禁止错倍率、过期和目录缺失', async () => {
  const s = '1000PEPEUSDT', instId = 'PEPE-USDT-SWAP', settle = now + 3_600_000;
  const [binance] = await discoverMarkets('binance', { now, fetchImpl: async url => Response.json(url.endsWith('fundingInfo') ? [] : {
    symbols: [{ symbol: s, baseAsset: '1000PEPE', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT',
      marginAsset: 'USDT', underlyingType: 'COIN', underlyingSubType: ['Meme'], deliveryDate: 4133404800000 }],
  }) });
  const [okx] = await discoverMarkets('okx', { now, fetchImpl: async () => Response.json({ code: '0', data: [{
    instId, state: 'live', instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', ctValCcy: 'PEPE', ctVal: '10000000',
    ctMult: '1', instCategory: '1', ruleType: 'normal', expTime: '',
  }] }) });
  const bn = streamQuote(binance,
    { e: 'bookTicker', s, b: '0.0099999', a: '0.01', B: '2500', A: '2000', T: now },
    { e: 'markPriceUpdate', s, E: now, p: '0.01', r: '0.00001', T: settle });
  const ok = streamQuote(okx,
    { arg: { channel: 'tickers' }, data: [{ instId, bidPx: '0.0000101', askPx: '0.0000102', bidSz: '0.2', askSz: '1', ts: now }] },
    { arg: { channel: 'funding-rate' }, data: [{ instId, fundingTime: settle, nextFundingTime: settle + 28_800_000, fundingRate: '0.0001', ts: now }] });
  assert.deepEqual([bn.ask, bn.askSize, ok.bidSize], [0.00001, 2000000, 2000000]);
  const opts = { ...options, connected: true, opportunityKind: 'funding' };
  for (const [long, short, ratio] of [[bn, ok, '1000'], [ok, bn, '0.001']]) {
    const selected = { long, short, base: 'PEPE' };
    const native = prepareNativeSpreadImport(selected, opts);
    assert.equal(native.href, '#/native-spread/PEPEUSDT/' + long.exchange + '/' + short.exchange, native.reason);
    const link = prepareCrossExImport(selected, opts);
    assert.ok(link.href, link.reason);
    const legs = entrySymbols(parseRoute(link.href).contracts);
    assert.deepEqual(legs.map(l => l.base), [long.rawBase, short.rawBase]);
    const items = legs.map(leg => ({ ...leg, supportCross: true }));
    const pair = resolveEntry(legs, live(items));
    assert.deepEqual([pair.legA.side, pair.legB.side, pair.ratioMode, pair.ratio], ['LONG', 'SHORT', 'qty', ratio]);
    assert.equal(entryDraft(pair).amount, '');
    assert.deepEqual(parsePairConfig(pair), pair);
    assert.throws(() => resolveEntry(legs, live(items.slice(1))));
    assert.throws(() => resolveEntry(legs, live([items[0], ...items])));
    assert.throws(() => resolveEntry(legs, live([{ ...items[0], supportCross: false }, items[1]])));
    assert.throws(() => parsePairConfig({ ...pair, ratio: '1' }));
    const { history, reverse } = spreadPair(pair);
    const book = q => ({ at: now, bids: [[String(q.bid * q.multiplier), '1']], asks: [[String(q.ask * q.multiplier), '1']] });
    const point = recordSpread({ gap: true, rows: [] }, book(long), book(short), reverse, false, false, history).last;
    assert.ok(Math.abs(point.open - (short.bid / long.ask - 1) * 10000) < 1e-6);
    assert.equal(history.base, 'PEPE');
  }
  for (const change of [{ symbol: 'PEPEUSDT' }, { symbol: 'PEPEUSDT', rawBase: 'PEPE', multiplier: 1 }, { multiplier: 1 }, { rawBase: 'PEPE' }, { rawBase: undefined }, { identityVerified: false }, { assetClass: 'equity' },
    { settlementCurrency: 'USDC' }, { delisting: true }, { reduceOnly: true }, { bidAskAt: now - 11000 }, { fundingAt: now - 301000 }]) {
    const selected = { base: 'PEPE', long: { ...bn, ...change }, short: ok };
    assert.ok(prepareNativeSpreadImport(selected, opts).reason, JSON.stringify(change));
    assert.ok(prepareCrossExImport(selected, opts).reason, JSON.stringify(change));
  }
  assert.equal(entrySymbols('BINANCE_FUTURE_1000PEPE_USDT/OKX_FUTURE_SHIB_USDT'), null);
});

test('Hyperliquid 主盘从价差和资金费双向带入 CrossEx', async () => {
  const names = ['PUMP', 'INIT', 'BTC', 'HYPE', 'PURR', 'kPEPE', 'xyz:INIT'];
  const markets = await discoverMarkets('hyperliquid', {
    fetchImpl: async () => Response.json({ universe: names.map(name => ({ name })) }), now,
  });
  assert.equal(markets.length, names.length - 1);
  for (const market of markets) {
    const { base, symbol: coin } = market;
    const hl = streamQuote(market,
      { channel: 'bbo', data: { coin, time: now, bbo: [{ px: '99', sz: '1' }, { px: '100', sz: '2' }] } },
      { channel: 'activeAssetCtx', data: { coin, ctx: { markPx: '100', funding: '-0.0001' } } });
    const peer = leg('binance', base + 'USDT', { base, rawBase: base });
    if (coin === 'kPEPE') {
      assert.equal(prepare({ base, long: peer, short: hl }).reason, '未核对的 PEPE 合约组合');
      continue;
    }
    assert.equal(hl.quoteCurrency, ['HYPE', 'PURR'].includes(coin) ? 'USDC' : 'USDT');
    const okx = leg('okx', base + '-USDT-SWAP', { base, rawBase: base });
    const bybit = leg('bybit', base + 'USDT', { base, rawBase: base });
    const symbol = 'HYPERLIQUID_FUTURE_' + base + '_USDC';
    for (const controls of [{}, { opportunityKind: 'funding' }, { opportunityKind: 'funding', priceMode: 'mark' }]) {
      const forward = prepare({ base, long: okx, short: hl }, controls);
      const reverse = prepare({ base, long: hl, short: bybit }, controls);
      if (coin === 'PURR') {
        // The same ticker on OKX and Bybit is a share.
        assert.equal(forward.href, null);
        assert.equal(reverse.href, null);
        assert.equal(prepare({ base, long: peer, short: hl }, controls).href, '#/crossex/BINANCE_FUTURE_PURR_USDT/' + symbol);
        continue;
      }
      assert.deepEqual(forward, { href: '#/crossex/OKX_FUTURE_' + base + '_USDT/' + symbol, reason: null, marketOnly: false });
      assert.deepEqual(reverse, { href: '#/crossex/' + symbol + '/BYBIT_FUTURE_' + base + '_USDT', reason: null, marketOnly: false });
    }
    assert.equal(hl.settlementCurrency, 'USDC');
    for (const change of [{ settlementCurrency: undefined }, { settlementCurrency: 'USDT' }, { symbol: 'xyz:' + coin },
      { rawBase: 'WRONG' }, { counterCurrency: 'USD' }, { contractKind: 'quanto' }]) {
      const bad = withMarketMetadata(hl, { ...market, ...change });
      assert.equal(prepare({ base, long: peer, short: bad }).href, null, JSON.stringify(change));
    }
  }
});

test('Kraken 原生 XBT 和多抵押合约的目录证据保留至报价', async () => {
  const [market] = await discoverMarkets('kraken', { now, fetchImpl: async () => Response.json({
    result: 'success', instruments: [{ type: 'flexible_futures', tradeable: true, isExpired: false, tradfi: false,
      quote: 'USD', contractSize: 1, base: 'XBT', symbol: 'PF_XBTUSD', category: 'Layer 1' }],
  }) });
  const quote = streamQuote(market, { feed: 'ticker', tag: 'perpetual', product_id: market.symbol, pair: 'XBT:USD',
    time: now, bid: 99, ask: 100, bid_size: 1, ask_size: 2 });
  assert.deepEqual([quote.rawBase, quote.base, quote.settlementCurrency, quote.counterCurrency, quote.collateralCurrency,
    quote.contractKind], ['XBT', 'BTC', 'USD', 'USD', 'MULTI', 'linear']);
  assert.equal(prepare({ short: quote }).href, '#/crossex/BINANCE_FUTURE_BTC_USDT/KRAKEN_FUTURE_BTC_USD');
});

test('同一 SSE 窗口内换约且价格相同，新合约不能继承旧盘口、标记价和资金费时间', () => {
  const key = 'hyperliquid:INIT';
  const market = { exchange: 'hyperliquid', symbol: 'INIT', base: 'INIT', rawBase: 'INIT', quoteCurrency: 'USDT',
    assetClass: 'crypto', identitySource: 'fixture' };
  const book = { ...market, bid: 99, ask: 100, mark: 100, fundingRate: 0.001, fundingIntervalHours: 1 };
  const quote = (settlementCurrency, sourceTime, receivedAt) => withMarketMetadata(
    mergePerpetualQuote(undefined, { ...book, sourceTime }, receivedAt), { ...market, settlementCurrency });
  const first = quote('USDT', now, now);
  const next = quote('USDC', now - 400_000, now + 1000);
  const meta = { schemaVersion: 1, monitorId: 'perpetual', generatedAt: now, staleAfterMs: 10_000, streamId: 'test', exchanges: [] };
  const consume = createPerpetualSnapshotAccumulator();
  consume(JSON.parse(JSON.stringify({ ...meta, quotes: [first], sequence: 0 })));
  const patch = createPerpetualChangedPatch({ ...meta, generatedAt: now + 1000, baseSequence: 0, sequence: 1 },
    new Map([[key, next]]), new Map([[key, first]]), [key]);
  const [received] = consume(JSON.parse(JSON.stringify(patch))).quotes;
  const okx = leg('okx', 'INIT-USDT-SWAP', { base: 'INIT', rawBase: 'INIT' });
  for (const priceMode of ['book', 'mark']) {
    assert.equal(prepare({ base: 'INIT', long: okx, short: received }, { now: now + 1000, priceMode }).reason, '空腿报价无效或已过期');
  }
  assert.deepEqual(received, JSON.parse(JSON.stringify(next)));
});

test('结算证据随 SSE 增量撤回与恢复，目录刷新不能续鲜', () => {
  const market = { exchange: 'hyperliquid', symbol: 'BTC', base: 'BTC', rawBase: 'BTC', quoteCurrency: 'USDT',
    assetClass: 'crypto', identitySource: 'fixture', settlementCurrency: 'USDC' };
  const key = 'hyperliquid:BTC';
  const initial = withMarketMetadata(leg('hyperliquid', 'BTC'), market);
  const previous = new Map([[key, initial]]);
  const consume = createPerpetualSnapshotAccumulator();
  const meta = { schemaVersion: 1, monitorId: 'perpetual', generatedAt: now, staleAfterMs: 10_000, streamId: 'test', exchanges: [] };
  consume({ ...meta, quotes: [initial], sequence: 0 });
  let quote = initial, sequence = 0;
  for (const settlementCurrency of [undefined, 'USDT', 'USDC']) {
    quote = withMarketMetadata(quote, { ...market, settlementCurrency }, now + 11_000);
    const patch = createPerpetualChangedPatch({ ...meta, baseSequence: sequence, sequence: ++sequence }, new Map([[key, quote]]), previous, [key]);
    const [received] = consume(JSON.parse(JSON.stringify(patch))).quotes;
    assert.equal(received.settlementCurrency ?? null, settlementCurrency ?? null);
    assert.equal(received.bidAskAt, now);
    assert.equal(received.receivedAt, now);
    assert.equal(!!prepare({ short: received }).href, settlementCurrency === 'USDC');
  }
  assert.equal(prepare({ long: quote, short }, { now: now + 11_000 }).reason, '多腿报价无效或已过期');
});

test('CrossEx 方向随行，原生账户独立，标签只记合约；新草稿不带金额', () => {
  assert.deepEqual(parseRoute('#/crossex'), { page: 'crossex' });
  assert.equal(entryDraft(), DEFAULT_DRAFT);
  for (const reversed of [false, true]) {
    const selection = prepare(reversed ? { long: short, short: long } : {}, { connected: false });
    const route = parseRoute(selection.href);
    assert.equal(tabHref(route), selection.href);
    const legs = entrySymbols(route.contracts);
    const pair = resolveEntry(legs, live([...legs].reverse()));
    assert.equal(pair.legA.venue, reversed ? 'BYBIT' : 'BINANCE');
    assert.equal(pair.legB.venue, reversed ? 'BINANCE' : 'BYBIT');
    assert.equal(pair.legA.side, 'LONG');
    assert.equal(pair.legB.side, 'SHORT');
    assert.equal(pair.ratioMode, 'qty');
    assert.equal(pair.ratio, '1');
    assert.equal(entryDraft(pair).amount, '');
    assert.equal(entryDraft(pair).qty, '');
    assert.equal(isTradingPair(pair), true);
  }
});

test('Gate 多 OKX 空 KORU 股份保留方向和旧预设，未核实股票和同名币拒绝', () => {
  const stock = { base: 'EQUITY:KORU', rawBase: 'KORU', assetClass: 'equity' };
  const input = { base: stock.base, long: leg('gate', 'KORU_USDT', stock), short: leg('okx', 'KORU-USDT-SWAP', stock) };
  const { href } = prepare(input);
  assert.equal(href, '#/crossex/GATE_FUTURE_KORU_USDT/OKX_FUTURE_KORU_USDT');
  const legs = entrySymbols(parseRoute(href).contracts);
  const draft = entryDraft(resolveEntry(legs, live(legs)));
  assert.equal(draft.short, 'OKX');
  assert.match(STATE_PATH(draft.short, false, activePairOfDraft(draft)), /pair=gate-okx-koru-1x/);
  assert.equal(prepare({ ...input, short: { ...input.short, assetClass: 'crypto' } }).href, null);
  assert.equal(prepare({ long: { ...long, assetClass: 'equity' }, short: { ...short, assetClass: 'equity' } }).href, null);
});

test('按原合约与结算币映射，Bybit USDC、HL 主盘与只读行情分别核对', () => {
  const usdc = leg('bybit', 'BTCPERP', { quoteCurrency: 'USDC', settlementCurrency: 'USDC' });
  const hl = leg('hyperliquid', 'BTC', { settlementCurrency: 'USDC' });
  const selected = prepare({ long: usdc, short: hl });
  assert.equal(selected.href, '#/crossex/BYBIT_FUTURE_BTC_USDC/HYPERLIQUID_FUTURE_BTC_USDC');
  assert.equal(selected.marketOnly, false);
  const legs = entrySymbols(parseRoute(selected.href).contracts);
  for (const tag of [undefined, 'xyz', 'io']) assert.throws(() => resolveEntry(legs, live([legs[0], { ...legs[1], tag }])));
  assert.equal(isTradingPair(resolveEntry(legs, live([legs[0], { ...legs[1], tag: '' }]))), true);
  for (const other of [
    leg('kraken', 'PF_XBTUSD', { quoteCurrency: 'USD', settlementCurrency: 'USD', collateralCurrency: 'MULTI' }),
    leg('deribit', 'BTC_USDC-PERPETUAL', { quoteCurrency: 'USDC' }),
  ]) {
    const result = prepare({ short: other });
    assert.equal(result.marketOnly, true);
    const symbols = entrySymbols(parseRoute(result.href).contracts);
    assert.equal(isTradingPair(resolveEntry(symbols, live(symbols))), false);
  }
});

test('MAGMA 多 Bybit 空 Aster 及反向从价差和资金费带入，按在售目录恢复 Maker 空草稿', () => {
  const meta = { base: 'MAGMA', rawBase: 'MAGMA', settlementCurrency: 'USDT' };
  const a = leg('aster', 'MAGMAUSDT', meta), b = leg('bybit', 'MAGMAUSDT', meta);
  for (const [long, short] of [[b, a], [a, b]]) for (const opportunityKind of ['spread', 'funding']) {
    const input = { base: 'MAGMA', long, short };
    const selection = prepare(input, { opportunityKind });
    assert.equal(selection.marketOnly, false);
    const symbols = [long, short].map(l => l.exchange.toUpperCase() + '_FUTURE_MAGMA_USDT');
    assert.equal(selection.href, '#/crossex/' + symbols.join('/'));
    const legs = entrySymbols(parseRoute(selection.href).contracts);
    assert.throws(() => resolveEntry(legs, live([legs[0]])), /在售目录/);
    const pair = resolveEntry(legs, live([...legs].reverse()));
    assert.equal(isTradingPair(pair), true);
    assert.deepEqual([pair.legA.symbol, pair.legB.symbol], symbols);
    const draft = entryDraft(pair);
    assert.deepEqual([draft.mode, draft.amount, draft.qty], ['maker', '', '']);
    assert.equal(prepare({ ...input, [long === a ? 'long' : 'short']: { ...a, settlementCurrency: 'USDC' } }).href, null);
  }
});

test('Lighter AVNT 原生行情不能证明 CrossEx 在售，区分缺项、重复、错币与恢复', () => {
  const meta = { base: 'AVNT', rawBase: 'AVNT', quoteCurrency: 'USDC', settlementCurrency: 'USDC' };
  const lighter = leg('lighter', 'AVNT', meta), bybit = leg('bybit', 'AVNTPERP', meta);
  for (const [long, short] of [[lighter, bybit], [bybit, lighter]]) {
    const selection = prepare({ base: 'AVNT', long, short });
    const legs = entrySymbols(parseRoute(selection.href).contracts);
    const [a, b] = legs;
    const missing = legs.find(x => x.venue === 'LIGHTER');
    const other = legs.find(x => x.venue === 'BYBIT');
    assert.equal(missing.symbol, 'LIGHTER_FUTURE_AVNT_USDC');
    assert.equal(selection.href, '#/crossex/' + a.symbol + '/' + b.symbol);
    const alternate = { ...missing, symbol: 'HYPERLIQUID_FUTURE_AVNT_USDC', venue: 'HYPERLIQUID', tag: '' };
    assert.throws(() => resolveEntry(legs, live([other, alternate])), /在售目录未收录 Lighter AVNT\/USDC/);
    assert.throws(() => resolveEntry(legs, live([other, missing, missing])), /多条 Lighter AVNT\/USDC/);
    assert.throws(() => resolveEntry(legs, live([other, { ...missing, quote: 'USDT' }])), /合约身份不符/);
    const pair = resolveEntry(legs, live([other, missing]));
    assert.deepEqual([pair.legA.symbol, pair.legB.symbol, pair.legA.side, pair.legB.side], [a.symbol, b.symbol, 'LONG', 'SHORT']);
  }
});

test('Lighter USDC 从价差入口双向选择 Bybit，确认在售合约后默认 Maker 且不携带数量', () => {
  const meta = { base: 'TRUMP', rawBase: 'TRUMP', quoteCurrency: 'USDC', settlementCurrency: 'USDC' };
  const lighter = leg('lighter', 'TRUMP', meta);
  const bybit = leg('bybit', 'TRUMPPERP', meta);
  for (const reverse of [false, true]) {
    const input = { base: 'TRUMP', long: reverse ? bybit : lighter, short: reverse ? lighter : bybit };
    const selection = prepare(input);
    const symbols = ['LIGHTER_FUTURE_TRUMP_USDC', 'BYBIT_FUTURE_TRUMP_USDC'];
    if (reverse) symbols.reverse();
    assert.equal(selection.href, '#/crossex/' + symbols.join('/'));
    assert.equal(selection.marketOnly, false);
    const legs = entrySymbols(parseRoute(selection.href).contracts);
    assert.throws(() => resolveEntry(legs, live([legs[0]])), /在售目录/);
    const pair = resolveEntry(legs, live([...legs].reverse()));
    assert.equal(isTradingPair(pair), true);
    assert.deepEqual([pair.legA.symbol, pair.legA.side, pair.legB.symbol, pair.legB.side],
      [symbols[0], 'LONG', symbols[1], 'SHORT']);
    const draft = entryDraft(pair);
    assert.deepEqual([draft.mode, draft.amount, draft.qty], ['maker', '', '']);
    const wrong = { ...lighter, settlementCurrency: 'USDT' };
    assert.equal(prepare({ ...input, ...(reverse ? { short: wrong } : { long: wrong }) }).href, null);
  }
});

test('拒绝过期、未来、资料不全、倍率或不匹配合约，资金费榜复查费率', () => {
  for (const invalid of [
    { bidAskAt: now - 10001 }, { bidAskAt: now + 5001 }, { receivedAt: now - 10001 }, { bid: null },
    { multiplier: 1000 }, { identitySource: '' }, { contractKind: 'quanto' }, { comparable: false }, { delisting: true },
    { delistingAt: now + 1 }, { rawBase: 'ETH' }, { symbol: 'ETHUSDT' }, { base: 'ETH' }, { exchange: 'binance' },
    { exchange: 'variational' }, { settlementCurrency: 'USDC' }, { quoteCurrency: 'USDC' },
    { exchange: 'okx', symbol: 'BTC-USDC-SWAP', quoteCurrency: 'USDC' },
    { exchange: 'hl-xyz', symbol: 'xyz:BTC' },
  ]) assert.equal(prepare({ short: { ...short, ...invalid } }).href, null, JSON.stringify(invalid));
  assert.equal(prepare({}, { now: now + 10001 }).href, null);
  assert.equal(prepare({ long: { ...long, markAt: now - 10001 } }, { priceMode: 'mark' }).href, null);
  assert.equal(prepare({ short: { ...short, fundingAt: now - 300001 } }, { opportunityKind: 'funding' }).href, null);
  assert.ok(prepare({}, { opportunityKind: 'funding' }).href);
});

test('跨所地址禁止夹带参数，目录陈旧、缺失、重复或身份冲突不回落', () => {
  const { href } = prepare();
  for (const extra of ['?amount=1000', '/open', '/']) assert.equal(parseRoute(href + extra).page, 'overview');
  assert.equal(entrySymbols('GATE_FUTURE_ETH_USDT/BYBIT_FUTURE_BTC_USDT'), null);
  assert.equal(entrySymbols('GATE_FUTURE_ETH_USDT/GATE_FUTURE_ETH_USDC'), null);
  const legs = entrySymbols(parseRoute(href).contracts);
  for (const catalog of [{ ...live(legs), stale: true }, live([legs[0]]), live([...legs, legs[0]]),
    live([legs[0], { ...legs[1], quote: 'USDC' }]), live([legs[0], { ...legs[1], venue: 'GATE' }])]) {
    assert.throws(() => resolveEntry(legs, catalog));
  }
});

test('监控行和直链一致拒绝同名异物、股票币种冲突、倍率和别名', () => {
  for (const [exchange, base, symbol, quoteCurrency = 'USDT'] of [
    ['gate', 'EDGE', 'EDGE_USDT'], ['lighter', 'AI', 'AI', 'USDC'], ['aster', 'AI', 'AIUSDT'],
    ['aster', 'MEME', 'MEMEUSDT'], ['kraken', 'KORU', 'PF_KORUUSD', 'USD'],
    ['bybit', '1000PEPE', '1000PEPEUSDT'], ['okx', 'LUNA', 'LUNA-USDT-SWAP'],
  ]) {
    const fields = { rawBase: base, base };
    const input = { base, long: leg('binance', base + 'USDT', fields), short: leg(exchange, symbol, { ...fields, quoteCurrency }) };
    assert.equal(prepare(input).href, null, symbol);
    const a = 'BINANCE_FUTURE_' + base + '_USDT', b = exchange.toUpperCase() + '_FUTURE_' + base + '_' + quoteCurrency;
    assert.equal(entrySymbols(a + '/' + b), null, symbol);
    assert.equal(entrySymbols(b + '/' + a), null, symbol);
  }
  assert.ok(entrySymbols('BINANCE_FUTURE_EDGE_USDT/BYBIT_FUTURE_EDGE_USDT'));
  assert.equal(entrySymbols('BINANCE_FUTURE_BTC_USD/BYBIT_FUTURE_BTC_USDT'), null);
});

test('CrossEx 深链目录查询路径与瞬态重试错误判定', () => {
  const pepe = entrySymbols('BINANCE_FUTURE_1000PEPE_USDT/OKX_FUTURE_PEPE_USDT');
  assert.ok(pepe);
  assert.equal(
    catalogEntryPath(pepe),
    '/api/crossex/catalog?symbols=BINANCE_FUTURE_1000PEPE_USDT%2COKX_FUTURE_PEPE_USDT',
  );
  for (const retryable of [
    new ApiError('暂不可用', 503, 'catalog_unavailable'),
    new ApiError('内部错误', 500, 'internal'),
    new ApiError('网关超时', 504, 'catalog_timeout'),
    new ApiError('限频', 429),
    new ApiError('请求超时', 408),
    new DOMException('数据读取超时，稍后自动重试', 'TimeoutError'),
    new TypeError('Failed to fetch'),
    new Error('响应无法解析，稍后自动重试'),
  ]) {
    assert.equal(isRetryableCatalogError(retryable), true, String(retryable));
  }
  for (const terminal of [
    new ApiError('参数无效', 400, 'invalid_param'),
    new ApiError('未登录', 401, 'unauthorized'),
    new ApiError('无权限', 403, 'read_only'),
    new ApiError('未启用', 404, 'not_configured'),
    new ApiError('冲突', 409, 'conflict'),
    new DOMException('已取消', 'AbortError'),
    null,
    undefined,
    'error',
  ]) {
    assert.equal(isRetryableCatalogError(terminal), false, String(terminal));
  }
});
