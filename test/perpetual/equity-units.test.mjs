import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMarketIdentity, discoverMarkets, parseMessage } from '../../src/vendor/perpetual-exchanges.mjs';
import { createPerpetualRankingSelector, defaultPerpetualFilters, rankBestPerpetualSpreads, rankPerpetualSpreads } from '../../src/vendor/perpetual-spreads.ts';
import { createPerpetualChangedPatch, createPerpetualDelta, mergePerpetualQuote } from '../../src/vendor/perpetual-stream.mjs';
import { createPerpetualSnapshotAccumulator } from '../../web/src/monitor-perpetual/perpetual-feed.ts';

const now = 1_800_000_000_000;
const filters = { ...defaultPerpetualFilters, applyNumericThresholds: false };
function quote(exchange, mid, extra = {}) {
  const q = {
    exchange, symbol: exchange === 'entropy' ? 'io:SOXL' : 'SOXLUSDT', base: 'EQUITY:SOXL',
    quoteCurrency: 'USDT', comparable: true, bid: mid - 0.01, ask: mid + 0.01, mark: mid,
    bidAskAt: now, markAt: now, receivedAt: now, fundingRate: 0.0001, fundingIntervalHours: 8, fundingAt: now, ...extra,
  };
  // Build the synthetic leg's field observations through the same sparse ticker decoder and merger as live quotes.
  const packets = new Map(), market = { ...q, exchange: 'bybit' };
  for (const [at, fields] of [
    [q.bidAt ?? q.bidAskAt, { bid1Price: q.bid, bid1Size: 1 }], [q.askAt ?? q.bidAskAt, { ask1Price: q.ask, ask1Size: 1 }],
    [q.markAt, { markPrice: q.mark }], [q.equityIndexAt, { indexPrice: q.equityIndex }],
  ]) if (at !== undefined) packets.set(at, { ...packets.get(at), ...fields });
  let current;
  for (const [at, fields] of [...packets].sort(([a], [b]) => a - b)) {
    const [delta] = parseMessage('bybit', { topic: 'tickers.' + q.symbol, ts: at, data: { symbol: q.symbol, ...fields } }, [market], at);
    current = mergePerpetualQuote(current, delta, at);
  }
  return current?.equityEvidence ? { ...q, equityEvidence: current.equityEvidence } : q;
}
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
  const aligned = quote('entropy', 200, { equityIndex: 101, equityIndexAt: now });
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

test('稀疏盘口在指数之后才形成：旧指数不放行，重新确认后仍保留真实大价差', () => {
  const market = { exchange: 'bybit', symbol: 'SOXLUSDT', base: 'EQUITY:SOXL', quoteCurrency: 'USDT' };
  const update = (previous, offset, fields) => {
    const at = now + offset;
    const [delta] = parseMessage('bybit', { topic: 'tickers.SOXLUSDT', ts: at, data: { symbol: market.symbol, ...fields } }, [market], at);
    return mergePerpetualQuote(previous, delta, at);
  };
  const peer = quote('gate', 100, { bid: 99, ask: 101, bidAt: now, askAt: now, equityIndex: 100, equityIndexAt: now + 1_200, receivedAt: now + 1_200 });
  const start = update(undefined, 0, { bid1Price: '99', bid1Size: '1', ask1Price: '101', ask1Size: '1', indexPrice: '100' });
  const bidChanged = update(start, 1_000, { bid1Price: '49', bid1Size: '1' });
  const indexChanged = update(bidChanged, 1_200, { indexPrice: '100' });
  const newBook = update(indexChanged, 1_500, { ask1Price: '51', ask1Size: '1' });
  assert.deepEqual([newBook.bidAt, newBook.bidAskAt, newBook.equityIndexAt, newBook.askAt], [now + 1_000, now + 1_000, now + 1_200, now + 1_500]);
  const select = createPerpetualRankingSelector();
  assert.deepEqual(select(snapshot([newBook, peer]), filters, now + 1_500), []);
  assert.match(select.equityReviews()[0], /缺少变价后同步/);
  const confirmed = update(newBook, 1_600, { indexPrice: '100' });
  let ranked = select(snapshot([confirmed, peer]), filters, now + 1_600);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].spreadPercent, (99 / 51 - 1) * 100);
  assert.deepEqual(select.equityReviews(), []);

  const askOnly = update(confirmed, 1_700, { bid1Price: '0', bid1Size: '0' });
  ranked = select(snapshot([askOnly, peer]), filters, now + 1_700);
  assert.equal(ranked.length, 1, '只有卖一用于比较，清空买一无需再确认卖一');
  assert.equal(ranked[0].spreadPercent, (99 / 51 - 1) * 100);
  const askChanged = update(askOnly, 1_800, { ask1Price: '50', ask1Size: '1' });
  assert.deepEqual(select(snapshot([askChanged, peer]), filters, now + 1_800), [], '单边报价须核对实际采用的一边');

  const legacy = { ...newBook, bidAt: undefined, askAt: undefined, equityEvidence: undefined };
  assert.deepEqual(select(snapshot([legacy, peer]), filters, now + 1_500), [], '仅有较老 bidAskAt 的旧快照不能证明指数晚于两边');
});

test('标记价排名以盘口中间价复核时，两腿所有参与的买卖价须在同一个五秒窗口内', () => {
  const left = quote('bybit', 100, { mark: 50, bidAt: now + 1_000, askAt: now + 1_200, bidAskAt: now + 1_000, receivedAt: now + 1_200 });
  const right = quote('gate', 100, { mark: 100, markAt: now + 5_000, bidAt: now + 6_000, askAt: now + 6_100, bidAskAt: now + 6_000, receivedAt: now + 6_100 });
  const select = createPerpetualRankingSelector(), options = { ...filters, priceMode: 'mark' };
  assert.deepEqual(select(snapshot([left, right]), options, now + 6_100), [], '两边较老的价格刚好相差五秒，但最晚的卖一超出');
  const synchronized = quote('bybit', 100, { ...left, bidAt: now + 1_101, bidAskAt: now + 1_101 });
  assert.equal(select(snapshot([synchronized, right]), options, now + 6_100).length, 2);
});

test('无新行情时，独立参考价进入允许的时钟偏差窗口后增量排行也恢复', () => {
  for (const priceMode of ['book', 'mark']) {
    const primaryAt = now + 2_000, referenceAt = now + 6_000;
    const pair = ['bybit', 'gate'].map((exchange, i) => priceMode === 'book'
      ? quote(exchange, i ? 200 : 100, { bidAt: primaryAt, askAt: primaryAt, bidAskAt: primaryAt, equityIndex: 100, equityIndexAt: referenceAt, receivedAt: referenceAt })
      : quote(exchange, 100, { bidAt: primaryAt, bidAskAt: primaryAt, askAt: referenceAt, mark: i ? 200 : 100, markAt: primaryAt, receivedAt: referenceAt }));
    const data = snapshot(pair), select = createPerpetualRankingSelector(), options = { ...filters, priceMode };
    for (const [at, count] of [[now, 0], [now + 999, 0], [now + 1_000, 2]]) {
      const expected = rankPerpetualSpreads(data, options, at);
      assert.equal(expected.length, count, priceMode);
      assert.deepEqual(select(data, options, at), expected);
      assert.equal(select.equityReviews().length, count ? 0 : 1);
    }
  }
});

test('同一五秒帧内的股票参考和两边盘口同价重确认，浏览器增量排名始终与完整快照一致', () => {
  for (const ref of ['equityIndex', 'mark']) {
    const market = { exchange: 'bybit', symbol: 'SOXLUSDT', base: 'EQUITY:SOXL', quoteCurrency: 'USDT' };
    const reference = ref === 'mark' ? { markPrice: '100' } : { indexPrice: '100' };
    const update = (previous, offset, fields) => {
      const at = now + offset;
      const [delta] = parseMessage('bybit', { topic: 'tickers.SOXLUSDT', ts: at, data: { symbol: market.symbol, ...fields } }, [market], at);
      return mergePerpetualQuote(previous, delta, at);
    };
    let current = update(undefined, 0, { bid1Price: '99', bid1Size: '1', ask1Price: '101', ask1Size: '1', ...reference });
    let peer = quote('gate', 100, { bidAt: now, askAt: now });
    const key = 'bybit:SOXLUSDT', baseline = new Map([[key, current], ['gate:SOXLUSDT', peer]]);
    const previousDelta = new Map(baseline), applyPatch = createPerpetualSnapshotAccumulator(), applyDelta = createPerpetualSnapshotAccumulator();
    const patchRanking = createPerpetualRankingSelector(), deltaRanking = createPerpetualRankingSelector();
    let sequence = 0;
    const full = generatedAt => ({ ...snapshot([current, peer]), generatedAt, schemaVersion: 1, monitorId: 'perpetual', streamId: 'equity-test', sequence });
    applyPatch(full(now)); applyDelta(full(now));
    const compare = (offset, count, reviewCount, changedKeys) => {
      const at = now + offset; sequence++;
      const data = full(at), quotes = new Map(data.quotes.map(q => [q.exchange + ':' + q.symbol, q]));
      const frame = createPerpetualChangedPatch(data, quotes, baseline, changedKeys);
      const patched = applyPatch({ ...frame, baseSequence: sequence - 1 });
      const materializedDelta = applyDelta(createPerpetualDelta(data, previousDelta));
      const expected = rankPerpetualSpreads(data, filters, at);
      assert.equal(expected.length, count, ref + ' full @' + offset);
      assert.deepEqual(patchRanking(patched, filters, at), expected, ref + ' patch @' + offset);
      assert.deepEqual(deltaRanking(materializedDelta, filters, at), expected, ref + ' delta @' + offset);
      assert.equal(patchRanking.equityReviews().length, reviewCount);
      assert.deepEqual(deltaRanking.equityReviews(), patchRanking.equityReviews());
    };
    const largeBook = { bid1Price: '199', bid1Size: '1', ask1Price: '201', ask1Size: '1', ...reference };
    for (const [offset, fields, count] of [
      [1_000, largeBook, 2],
      [1_200, { bid1Price: '199', bid1Size: '1' }, 0],
      [1_300, reference, 2],
      [1_400, { ask1Price: '201', ask1Size: '1' }, 0],
      [1_500, reference, 2],
    ]) {
      current = update(current, offset, fields);
      compare(offset, count, count ? 0 : 1, [key]);
    }
    compare(32_000, 0, 0, []);
    const renewedAt = now + 32_001;
    current = update(current, 32_001, largeBook);
    peer = quote('gate', 100, { bidAt: renewedAt, askAt: renewedAt, bidAskAt: renewedAt, markAt: renewedAt, receivedAt: renewedAt });
    compare(32_001, 2, 0, [key, 'gate:SOXLUSDT']);
  }
  for (const base of ['BTC', 'EQUITY:SOXL']) {
    const prior = quote('gate', 100, { base, bidAt: now, askAt: now });
    const next = { ...structuredClone(prior), receivedAt: now + 100, fundingAt: now + 100 };
    if (base === 'BTC') Object.assign(next, { markAt: now + 100, bidAt: now + 100, askAt: now + 100, bidAskAt: now + 100 });
    const key = 'gate:SOXLUSDT', previous = new Map([[key, prior]]), data = snapshot([next]);
    assert.deepEqual(createPerpetualChangedPatch(data, new Map([[key, next]]), previous, [key]).patches, [], '其它标的、仅资金费确认沿用原节流');
    assert.deepEqual(createPerpetualDelta(data, previous).updates, []);
  }
  const key = 'gate:SOXLUSDT', former = quote('gate', 100), ordinary = quote('gate', 100, { base: 'SOXL' });
  const previous = new Map([[key, former]]);
  const patch = q => createPerpetualChangedPatch(snapshot([q]), new Map([[key, q]]), previous, [key]).patches;
  assert.equal(patch(ordinary)[0][1].equityEvidence, null);
  assert.deepEqual(patch({ ...ordinary, receivedAt: now + 100 }), [], '退出每股组后的无关确认仍受节流');
});

test('Binance 时钟领先时按场所各字段的源顺序复核，迟到及缺少时间的消息不能放行旧依据', () => {
  const market = { exchange: 'binance', symbol: 'SOXLUSDT', base: 'EQUITY:SOXL', quoteCurrency: 'USDT' };
  const peer = quote('gate', 100, { bidAt: now, askAt: now, equityIndex: 100, equityIndexAt: now + 1_300, receivedAt: now + 1_300 });
  const book = (source, bid, ask) => ({ e: 'bookTicker', s: market.symbol, T: now + source, b: String(bid), a: String(ask), B: '1', A: '1' });
  const index = (source, value = 100) => ({ e: 'markPriceUpdate', s: market.symbol, E: source === null ? undefined : now + source, i: String(value) });
  const merge = (prev, message, receivedAt) => mergePerpetualQuote(prev, parseMessage('binance', message, [market], receivedAt)[0], receivedAt);
  let current = merge(merge(undefined, book(0, 99, 101), now), index(0), now), sequence = 0;
  const wire = value => JSON.parse(JSON.stringify(value));
  const full = at => ({ ...snapshot([current, peer]), generatedAt: at, schemaVersion: 1, monitorId: 'perpetual', streamId: 'equity-source-order', sequence });
  const key = 'binance:SOXLUSDT', baseline = new Map([[key, current]]), apply = createPerpetualSnapshotAccumulator(), select = createPerpetualRankingSelector();
  apply(wire(full(now)));
  const step = (message, received, count) => {
    const at = now + received;
    current = merge(current, message, at); sequence++;
    const data = full(at), frame = createPerpetualChangedPatch(data, new Map([[key, current]]), baseline, [key]);
    const expected = rankPerpetualSpreads(data, filters, at);
    assert.equal(expected.length, count, 'full @' + received);
    assert.deepEqual(select(apply(wire({ ...frame, baseSequence: sequence - 1 })), filters, at), wire(expected), 'patch @' + received);
    assert.equal(select.equityReviews().length, count ? 0 : 1);
    return current;
  };
  step(book(1_700, 199, 201), 1_200, 0);
  const oldIndex = step(index(1_500), 1_300, 0);
  assert.equal(oldIndex.bidAt, now + 1_200);
  assert.equal(oldIndex.equityIndexAt, now + 1_300, '新鲜度仍使用本机收到时间的上界');
  assert.strictEqual(step(book(1_600, 99, 101), 1_400, 0), oldIndex, '迟到的旧盘口不能覆盖当前盘口');
  const confirmed = step(index(1_800), 1_450, 2);
  assert.strictEqual(step(index(1_600, 200), 1_500, 2), confirmed, '迟到的旧指数不能覆盖新指数');
  const unknown = step(index(null, 200), 1_600, 0);
  assert.strictEqual(step(index(1_750), 1_650, 0), unknown, '来源缺失以后仍拒绝比最后已知源时间早的同字段更新');
  assert.equal(step(index(1_800), 1_675, 0).equityIndex, 200, '精确重放同一毫秒的旧快照也不能覆盖无时钟报价或恢复证明');
  step(index(1_900), 1_700, 2);
  step(index(2_300), 1_770, 2);
  step(book(2_200, 195, 205), 1_800, 2);
  step(book(2_400, 195, 205), 1_900, 0);
  step(index(2_350), 1_900, 0);
  step(index(2_450), 1_900, 2); // Only the original source stamp changes on this frame.
  const legacy = { ...current };
  delete legacy.equityEvidence;
  assert.deepEqual(rankPerpetualSpreads(snapshot([legacy, peer]), filters, now + 1_900), [], '旧快照的整条消息时间不能代替三个字段的依据');
  assert.equal(rankPerpetualSpreads(snapshot([{ ...legacy, bid: 99, ask: 101 }, peer]), filters, now + 1_900).length, 2, '旧快照的普通价差继续可用');
});

// Exercise the venue wire protocol, the collector and both materialized browser stream formats at every step.
function replayVenue(market) {
  const peer = quote('bybit', 100, { bidAt: now, askAt: now, equityIndex: 100, equityIndexAt: now });
  if (market.exchange === 'bybit') peer.exchange = 'gate';
  const markets = [market], context = {}, key = market.exchange + ':' + market.symbol;
  const baseline = new Map(), deltaBaseline = new Map(), applyPatch = createPerpetualSnapshotAccumulator(), applyDelta = createPerpetualSnapshotAccumulator();
  const selectPatch = createPerpetualRankingSelector(), selectDelta = createPerpetualRankingSelector();
  const wire = value => JSON.parse(JSON.stringify(value));
  let current, sequence = 0;
  const full = (at, quotes) => ({ ...snapshot(quotes), generatedAt: at, schemaVersion: 1, monitorId: 'perpetual', streamId: 'venue-order', sequence });
  const initial = full(now, [peer]);
  applyPatch(wire(initial)); applyDelta(wire(initial)); deltaBaseline.set(peer.exchange + ':' + peer.symbol, peer);
  return (message, received, count) => {
    const at = now + received;
    for (const update of parseMessage(market.exchange, message, markets, at, context)) current = mergePerpetualQuote(current, update, at);
    sequence++;
    const data = full(at, [peer, current]);
    const patch = createPerpetualChangedPatch(data, new Map([[key, current]]), baseline, [key]);
    const expected = rankPerpetualSpreads(data, filters, at);
    assert.equal(expected.length, count, market.exchange + ' full @' + received);
    // Funding schedule confirmations keep their ordinary 5-second pacing on sparse stock patches.
    const ranked = rows => wire(rows.map(({ long, short, ...values }) => ({ ...values, legs: [long, short].map(q =>
      [q.exchange, q.symbol, q.bid, q.ask, q.mark, q.equityIndex, q.bidAt, q.askAt, q.markAt, q.equityIndexAt, q.equityEvidence]) })));
    assert.deepEqual(ranked(selectPatch(applyPatch(wire({ ...patch, baseSequence: sequence - 1 })), filters, at)), ranked(expected), market.exchange + ' patch @' + received);
    assert.deepEqual(selectDelta(applyDelta(wire(createPerpetualDelta(data, deltaBaseline))), filters, at), wire(expected), market.exchange + ' delta @' + received);
    assert.equal(selectPatch.equityReviews().length, count ? 0 : 1);
    assert.deepEqual(selectDelta.equityReviews(), selectPatch.equityReviews());
    return current;
  };
}

for (const exchange of ['lighter', 'rh-lighter']) test(exchange + ' 实际微秒盘口、毫秒统计的重叠、确定乱序及两种抵达顺序', () => {
  const market = { id: exchange + ':SOXL', exchange, symbol: 'SOXL', base: 'EQUITY:SOXL', marketId: 7, quoteCurrency: 'USDT' };
  const step = replayVenue(market);
  const book = (ms, us, bid, ask) => ({ channel: 'ticker:7', type: 'update/ticker', timestamp: now + ms + 100,
    ticker: { s: market.symbol, last_updated_at: String((now + ms) * 1_000 + us), b: { price: bid, size: 1 }, a: { price: ask, size: 1 } } });
  const stats = (ms, bid, ask) => ({ channel: 'market_stats:7', type: 'update/market_stats', timestamp: now + ms,
    market_stats: { market_id: 7, symbol: market.symbol, index_price: '100', ...(bid === undefined ? {} : { best_bid_price: bid, best_ask_price: ask }) } });
  step(stats(0, 99, 101), 0, 2);
  const newest = step(book(1_000, 900, 199, 201), 1_100, 0);
  assert.equal(newest.bidAt, now + 1_000, '内层盘口微秒优先于较新的外层消息时间');
  assert.strictEqual(step(book(1_000, 400, 99, 101), 1_101, 0), newest, '同一毫秒内早 500 微秒的盘口不能回写');
  step(stats(1_000), 1_102, 0);
  step(stats(1_001), 1_103, 2);
  step(stats(1_010, 199, 201), 1_110, 2);
  step(book(2_000, 900, 99, 101), 2_100, 2);
  const ambiguous = step(stats(2_000, 199, 201), 2_101, 0);
  assert.equal(ambiguous.bid, 99, '保留用于显示的近价，小价差快捷路径也须等歧义解除');
  step(book(2_000, 950, 199, 201), 2_102, 0);
  step(stats(2_001, 99, 101), 2_103, 2);
  step(stats(3_000, 99, 101), 3_100, 2);
  step(book(3_000, 400, 199, 201), 3_101, 0);
  step(book(3_000, 200, 99, 101), 3_102, 0);
  step(stats(3_001, 199, 201), 3_103, 2);
  const malformed = book(4_000, 0, 299, 301);
  malformed.ticker.last_updated_at += '.5';
  step(malformed, 4_100, 0);
  step(stats(4_001), 4_101, 0);
  step(stats(4_102, 299, 301), 4_102, 2);
  const [crypto] = parseMessage(exchange, book(1_000, 400, 99, 101), [{ ...market, base: 'BTC' }], now + 1_100, {});
  assert.equal(Object.hasOwn(crypto, 'equitySourceUs'), false);
  assert.equal(crypto.sourceTime, now + (exchange === 'lighter' ? 1_100 : 1_000), '非股票保留原渠道的毫秒口径');
});

test('Bybit 同毫秒的分帧和同一市场行只为实际采纳的字段提供证明', () => {
  const market = { exchange: 'bybit', symbol: 'SOXLUSDT', base: 'EQUITY:SOXL', quoteCurrency: 'USDT' }, step = replayVenue(market);
  const packet = (ms, fields) => ({ topic: 'tickers.' + market.symbol, ts: now + ms, data: { symbol: market.symbol, ...fields } });
  const bbo = { bid1Price: '199', bid1Size: '1', ask1Price: '201', ask1Size: '1' }, ref = { indexPrice: '100' };
  step(packet(0, { ...bbo, bid1Price: '99', ask1Price: '101', ...ref }), 0, 2);
  step(packet(1_000, bbo), 1_000, 0);
  step(packet(1_000, { ...bbo, ...ref }), 1_001, 0);
  step(packet(1_001, { ...bbo, ...ref }), 1_002, 2);
  step(packet(1_001, { ...bbo, indexPrice: '200' }), 1_003, 0);
  step(packet(1_002, ref), 1_004, 2);
});

test('Gate 秒级回退代表整秒，缺少源时刻和重叠的毫秒不能作顺序证明', () => {
  const market = { exchange: 'gate', symbol: 'SOXL_USDT', base: 'EQUITY:SOXL', quoteCurrency: 'USDT' }, step = replayVenue(market);
  const book = (ms, b, a) => ({ channel: 'futures.book_ticker', event: 'update', result: { s: market.symbol, t: now + ms, b, B: 1, a, A: 1 } });
  const ref = (time, time_ms) => ({ channel: 'futures.tickers', event: 'update', time, time_ms, result: [{ contract: market.symbol, index_price: 100 }] });
  step(book(0, 99, 101), 0, 2);
  step(book(1_500, 199, 201), 1_510, 0);
  step(ref((now + 1_000) / 1000), 1_520, 0);
  step(ref(undefined, now + 1_600), 1_610, 0); // Same-value overlap cannot strengthen the original reference's proof.
  step(ref((now + 2_000) / 1000), 2_010, 2);
  step(ref(undefined), 2_020, 0);
  step(ref((now + 2_000) / 1000), 2_030, 0);
  step(ref((now + 3_000) / 1000), 3_010, 2);
});

test('按目录隔离标的变化，即使原股票被平台重新分类为普通合约，也保留待复核原因', async () => {
  const changed = classifyMarketIdentity('bybit', 'SOXL', { symbol: 'SOXLUSDT', symbolType: '', underlyingTicker: 'SOXS', marketRegion: 'US' });
  assert.equal(changed.comparable, false);
  assert.match(changed.contractUnit, /underlyingTicker=SOXS.*已核对的标的为 SOXL/);
  const restored = classifyMarketIdentity('bybit', 'SOXL', { symbol: 'SOXLUSDT', symbolType: 'ETF', underlyingTicker: 'SOXL', marketRegion: 'US' });
  assert.equal(restored.base, 'EQUITY:SOXL'); assert.equal(restored.comparable, true);
  const symbols = ['NVDA', 'SOXL', 'BTC', 'OPENAI', 'UNKNOWN'];
  const rh = await discoverMarkets('rh-lighter', { fetchImpl: async () => Response.json({ code: 200, order_book_details: symbols.map((symbol, market_id) =>
    ({ symbol, market_id, status: 'active', market_type: 'perp', funding_premium_multiplier: 50, multiplier: 10, quote_multiplier: 1 })) }) });
  for (const item of rh.slice(0, 2)) {
    assert.equal(item.comparable, false, item.symbol);
    assert.match(item.contractUnit, /每股口径待复核.*乘数 10/);
  }
  assert.deepEqual(rh.slice(2).map(item => [item.base, item.comparable, item.contractUnit]), [
    ['BTC', true, '每枚'], ['RH-LIGHTER:OPENAI:PREIPO', false, '平台独立 Pre-IPO 规格'], ['RH-LIGHTER:UNKNOWN:CONTRACT', false, 'rh-Lighter 独立合约规格'],
  ]);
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
