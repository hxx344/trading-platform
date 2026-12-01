import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMarketIdentity, discoverMarkets, parseMessage } from '../../src/vendor/perpetual-exchanges.mjs';
import { createPerpetualRankingSelector, defaultPerpetualFilters, rankBestPerpetualSpreads, rankPerpetualSpreads } from '../../src/vendor/perpetual-spreads.ts';
import { createPerpetualChangedPatch, mergePerpetualQuote } from '../../src/vendor/perpetual-stream.mjs';

const now = 1_800_000_000_000;
const filters = { ...defaultPerpetualFilters, applyNumericThresholds: false };
const quote = (exchange, mid, extra = {}) => ({
  exchange, symbol: exchange === 'entropy' ? 'io:SOXL' : 'SOXLUSDT', base: 'EQUITY:SOXL',
  quoteCurrency: 'USDT', comparable: true, bid: mid - 0.01, ask: mid + 0.01, mark: mid,
  bidAskAt: now, markAt: now, receivedAt: now, fundingRate: 0.0001, fundingIntervalHours: 8, fundingAt: now,
  ...extra,
});
const snapshot = quotes => ({
  status: 'live', staleAfterMs: 30_000,
  exchanges: quotes.map(q => ({ id: q.exchange, kind: q.exchange === 'entropy' ? 'dex' : 'cex', status: 'live' })), quotes,
});

test('新鲜的拆股倍差或换口径只隔离受影响的组合，复核依据和排名同步更新', () => {
  const select = createPerpetualRankingSelector();
  const bybit = quote('bybit', 100, { equityIndex: 100, equityIndexAt: now });
  const gate = quote('gate', 101);
  const entropy = quote('entropy', 200, { equityIndex: 200, equityIndexAt: now });
  const data = snapshot([bybit, gate, entropy]);
  for (const sortBy of ['gross', 'net', 'funding']) {
    const rows = select(data, { ...filters, sortBy }, now);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(({ long, short }) => long.exchange !== 'entropy' && short.exchange !== 'entropy'));
    assert.deepEqual(rows, rankPerpetualSpreads(data, { ...filters, sortBy }, now));
    assert.equal(rankBestPerpetualSpreads(data, { ...filters, sortBy }, now).length, 1);
    assert.equal(select.equityReviews().length, 2);
    assert.match(select.equityReviews().join(' '), /bybit\/SOXLUSDT、entropy\/io:SOXL.*2.00 倍.*指数相差 2.00 倍/);
  }
  assert.deepEqual(select(snapshot([bybit, entropy]), { ...filters, priceMode: 'mark' }, now), []);
  const different = quote('entropy', 807, { equityIndex: 806, equityIndexAt: now });
  assert.deepEqual(select(snapshot([bybit, different]), filters, now), []);
  assert.match(select.equityReviews()[0], /8.07 倍/);
  const returned = quote('entropy', 105, { bidAskAt: now + 1, receivedAt: now + 1, equityIndex: 100, equityIndexAt: now + 1 });
  assert.equal(select(snapshot([bybit, returned]), filters, now + 1).length, 2);
  assert.deepEqual(select.equityReviews(), []);
});

test('真实盘口价差可保留；变价前的指数、相差过久或已失效的报价不能解除隔离', () => {
  const select = createPerpetualRankingSelector(), a = quote('bybit', 100, { equityIndex: 100, equityIndexAt: now });
  const b = quote('entropy', 200, { equityIndex: 101, equityIndexAt: now - 1 });
  assert.deepEqual(select(snapshot([a, b]), filters, now), []);
  assert.match(select.equityReviews()[0], /缺少变价后同步/);
  const aligned = { ...b, equityIndexAt: now };
  assert.equal(select(snapshot([a, aligned]), filters, now).length, 2, '盘口约差一倍，两个独立指数对当前报价的确认相符');
  assert.deepEqual(select.equityReviews(), []);
  assert.equal(select(snapshot([a, quote('gate', 112)]), filters, now).length, 2, '合法的 12% 波动保留');
  assert.equal(select(snapshot([a, quote('gate', 500, { bid: 99, ask: 901 })]), filters, now).length, 2, '宽盘口的中间价不能独立认定口径漂移');
  assert.equal(select(snapshot([a, quote('gate', 200, { mark: 100 })]), filters, now).length, 2, '未提供指数的合约使用同一时刻的标记价作为第二依据');
  assert.deepEqual(select(snapshot([a, quote('gate', 200, { ask: null })]), filters, now), [], '单边但可成交的倍差亦不能绕过');
  assert.deepEqual(select(snapshot([a, quote('entropy', 200, { bidAskAt: now - 5_001 })]), filters, now), []);
  assert.deepEqual(select.equityReviews(), [], '不把两腿不同步当作单位证据');
  assert.deepEqual(select(snapshot([a, b]), filters, now + 30_001), []);
  assert.deepEqual(select.equityReviews(), [], '过期走原有新鲜度筛选');
});

test('跨计价币先用本轮有效汇率折算，汇率缺失或失效不提供单位异常证据', () => {
  const select = createPerpetualRankingSelector();
  const data = snapshot([quote('bybit', 100), quote('entropy', 200, { quoteCurrency: 'USDC' })]);
  const options = { ...filters, crossCurrency: true };
  const fx = { baseCurrency: 'USDT', staleAfterMs: 60_000, rates: { USDC: { at: now, bid: 0.5, ask: 0.5 } } };
  assert.equal(select(data, options, now, undefined, fx).length, 2);
  assert.deepEqual(select.equityReviews(), []);
  assert.deepEqual(select(data, options, now, undefined, null), []);
  assert.deepEqual(select.equityReviews(), []);
  assert.deepEqual(select(data, options, now, undefined, { ...fx, rates: { USDC: { at: now, bid: 1, ask: 1 } } }), []);
  assert.equal(select.equityReviews().length, 1);
});

test('按目录隔离标的变化，即使原股票被平台重新分类为普通合约，也保留待复核原因', async () => {
  const changed = classifyMarketIdentity('bybit', 'SOXL', { symbol: 'SOXLUSDT', symbolType: '', underlyingTicker: 'SOXS', marketRegion: 'US' });
  assert.equal(changed.comparable, false);
  assert.match(changed.contractUnit, /underlyingTicker=SOXS.*已核对的标的为 SOXL/);
  const restored = classifyMarketIdentity('bybit', 'SOXL', { symbol: 'SOXLUSDT', symbolType: 'ETF', underlyingTicker: 'SOXL', marketRegion: 'US' });
  assert.equal(restored.base, 'EQUITY:SOXL'); assert.equal(restored.comparable, true);
  const rh = await discoverMarkets('rh-lighter', { fetchImpl: async () => Response.json({ code: 200, order_book_details: [
    { symbol: 'NVDA', market_id: 1, status: 'active', market_type: 'perp', funding_premium_multiplier: 50, multiplier: 10, quote_multiplier: 1 },
  ] }) });
  assert.equal(rh[0].comparable, false);
  assert.match(rh[0].contractUnit, /乘数 10/);
});

test('真实消息解析、稀疏更新及增量帧保留股票指数和独立的时间戳', () => {
  const market = { exchange: 'bybit', symbol: 'SOXLUSDT', base: 'EQUITY:SOXL', quoteCurrency: 'USDT' };
  const parse = (at, fields) => parseMessage('bybit', { topic: 'tickers.SOXLUSDT', ts: at, data: { symbol: market.symbol, ...fields } }, [market], at)[0];
  const first = mergePerpetualQuote(undefined, parse(now, { bid1Price: '99', bid1Size: '1', ask1Price: '101', ask1Size: '1', indexPrice: '100' }), now);
  const next = mergePerpetualQuote(first, parse(now + 1, { indexPrice: '50' }), now + 1);
  assert.deepEqual([next.equityIndex, next.equityIndexAt, next.bidAskAt], [50, now + 1, now]);
  const key = 'bybit:SOXLUSDT';
  const frame = createPerpetualChangedPatch({}, new Map([[key, next]]), new Map([[key, first]]), [key]);
  assert.equal(frame.patches[0][1].equityIndex, 50);
  assert.equal(frame.patches[0][1].equityIndexAt, now + 1);
  const later = mergePerpetualQuote(next, parse(now + 100, { markPrice: '52' }), now + 100);
  assert.equal(later.equityIndexAt, now + 1, '其他价格更新不能刷新上次指数');
  const entropy = parseMessage('entropy', { channel: 'activeAssetCtx', data: { coin: 'io:SOXL', ctx: { oraclePx: '51', markPx: '50' } } },
    [{ ...market, exchange: 'entropy', symbol: 'io:SOXL' }], now);
  assert.equal(entropy[0].equityIndex, 51);
});
