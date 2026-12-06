// Lighter 行情流的一档来源（docs/dexspread.md 第 20 节）：订阅了盘口的市场取已同步盘口的最优价，其余与盘口不可用时取 market_stats。
// 订阅了盘口的市场另订 ticker：它的撮合时间比盘口晚时一档先用 ticker 的（第 28 节）。
// 行情都是假的：WebSocket 由测试替换，不连任何外部服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { BOOK_TOP_SILENT_MS, LighterStream, TICKER_AHEAD_MS, TOP_MAX_AGE_MS, type SocketLike } from '../src/varlighter/feeds.ts';

const T0 = Date.parse('2026-11-23T15:00:00Z');

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

function harness(depth: number[] = [1]) {
  const state = { clock: T0 };
  const sockets: FakeSocket[] = [], tops: number[] = [];
  const stream = new LighterStream({ venue: 'lighter', connect: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, now: () => state.clock, onTop: id => tops.push(id) });
  stream.setDepthMarkets(new Map(depth.map(id => [id, String(id)])));
  stream.start();
  sockets[0].open();
  const socket = () => sockets.at(-1)!;
  const stats = (type: 'subscribed' | 'update', items: Record<number, Record<string, string>>) =>
    socket().push({ type: `${type}/market_stats`, channel: 'market_stats:all', market_stats: Object.fromEntries(Object.entries(items).map(([id, item]) => [id, { market_id: Number(id), ...item }])) });
  const book = (type: 'subscribed' | 'update', value: Record<string, unknown>, id = 1) => socket().push({ type: `${type}/order_book`, channel: `order_book:${id}`, order_book: value });
  const level = (price: string, size = '5') => ({ price, size });
  const top = (id = 1, at = state.clock) => { const point = stream.topAt(id, at); return point ? [point.bid, point.ask] : null; };
  return { state, sockets, tops, stream, socket, stats, book, level, top };
}

test('订阅了盘口的市场一档取盘口的最优价：比 market_stats 先变，market_stats 后到的旧价不覆盖，标记价与资金费仍取 market_stats', () => {
  const h = harness();
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100', index_price: '100', current_funding_rate: '0.0012' }, 2: { best_bid_price: '49.9', best_ask_price: '50.1' } });
    assert.deepEqual(h.top(), [99.9, 100.1], '盘口快照到之前用 market_stats 的');
    h.tops.length = 0;
    h.state.clock += 200;
    h.book('subscribed', { code: 0, bids: [h.level('99.95'), h.level('99.9')], asks: [h.level('100.05'), h.level('100.1')], nonce: 1 });
    assert.deepEqual(h.top(), [99.95, 100.05], '盘口同步后取盘口的最优价');
    assert.deepEqual(h.tops, [1], '盘口的一档变了就通知');
    assert.deepEqual(h.top(1, T0 + 100), [99.9, 100.1], '之前的时刻仍是当时的一档');
    const point = h.stream.topAt(1, h.state.clock)!;
    assert.deepEqual([point.mark, point.index], [100, 100], '标记价与指数价沿用 market_stats 的');
    assert.ok(Math.abs(point.funding! - 0.000012) < 1e-12);

    // market_stats 晚到的旧买卖价不覆盖盘口的；它带的标记价照常更新，不算一档变化。
    h.state.clock += 500;
    h.stats('update', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100.2' } });
    assert.deepEqual(h.top(), [99.95, 100.05]);
    assert.equal(h.stream.topAt(1, h.state.clock)!.mark, 100.2);
    assert.deepEqual(h.tops, [1], '买卖价没变不通知');

    // 最优档被删掉：这一侧重扫出新的最优；另一侧来了更优的档。
    h.state.clock += 100;
    h.book('update', { bids: [h.level('99.95', '0')], asks: [h.level('100.02')], begin_nonce: 1, nonce: 2 });
    assert.deepEqual(h.top(), [99.9, 100.02]);
    assert.deepEqual(h.tops, [1, 1]);
    // 不在最优的档变化、最优档只改数量：一档不变，不通知也不多记。
    h.book('update', { bids: [h.level('99.5'), h.level('99.9', '9')], asks: [h.level('100.3')], begin_nonce: 2, nonce: 3 });
    assert.deepEqual(h.top(), [99.9, 100.02]);
    assert.deepEqual(h.tops, [1, 1]);

    // 没订阅盘口的市场照旧跟 market_stats。
    h.stats('update', { 2: { best_bid_price: '50.0' } });
    assert.deepEqual(h.top(2), [50, 50.1]);
    assert.deepEqual(h.tops, [1, 1, 2]);

    // 定期重订阅 market_stats 的快照：确认当前一档，仍是盘口的。
    h.state.clock += 60_000;
    h.book('update', { bids: [], asks: [], begin_nonce: 3, nonce: 4 });
    h.stats('subscribed', { 1: { best_bid_price: '99.8', best_ask_price: '100.2', mark_price: '100.2' } });
    assert.deepEqual(h.top(), [99.9, 100.02]);
    assert.equal(h.stream.topAt(1, h.state.clock)!.at, h.state.clock, '快照确认了这一刻的一档');
  } finally { h.stream.close(); }
});

test('一档变价时刻与确认时刻分开：同价确认和标记价更新不重置变价时刻', () => {
  const h = harness();
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100' } });
    assert.equal(h.stream.topChangedAt?.(1, h.state.clock), T0);
    h.state.clock += 1_000;
    h.stats('update', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100.2' } });
    assert.deepEqual([h.stream.topAt(1, h.state.clock)?.at, h.stream.topChangedAt?.(1, h.state.clock)], [T0 + 1_000, T0], '同价 stats 续确认但不续静默期');
    h.state.clock += 1_000;
    h.book('subscribed', { code: 0, bids: [h.level('100')], asks: [h.level('100.2')], nonce: 1 });
    assert.equal(h.stream.topChangedAt?.(1, h.state.clock), T0 + 2_000);
    h.state.clock += 1_000;
    h.book('update', { bids: [h.level('99.8')], asks: [], begin_nonce: 1, nonce: 2 });
    assert.deepEqual([h.stream.topAt(1, h.state.clock)?.at, h.stream.topChangedAt?.(1, h.state.clock)], [T0 + 3_000, T0 + 2_000], '非最优档变化只确认，不算一档变价');
  } finally { h.stream.close(); }
});
test('盘口不可用时一档退回 market_stats：增量断档重订、快照倒挂、一侧为空、退订；恢复后再取盘口', () => {
  const h = harness();
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100' } });
    h.state.clock += 6_000;
    h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1 });
    assert.deepEqual(h.top(), [99.95, 100.05]);
    h.tops.length = 0;

    // 增量断档：盘口作废重订，一档马上退回 market_stats 最近报的。
    h.state.clock += 100;
    h.book('update', { bids: [h.level('99.97')], asks: [], begin_nonce: 5, nonce: 6 });
    assert.deepEqual(h.top(), [99.9, 100.1]);
    assert.deepEqual(h.tops, [1], '退回也是一次一档变化');
    assert.equal(h.stream.depth(1), null);
    // 期间 market_stats 的更新照常生效。
    h.stats('update', { 1: { best_bid_price: '99.92' } });
    assert.deepEqual(h.top(), [99.92, 100.1]);

    // 倒挂或一侧为空的快照不采用。
    h.book('subscribed', { code: 0, bids: [h.level('100.2')], asks: [h.level('100.1')], nonce: 10 });
    assert.deepEqual(h.top(), [99.92, 100.1], '倒挂的盘口不当一档');
    h.book('update', { bids: [h.level('100.2', '0')], asks: [], begin_nonce: 10, nonce: 11 });
    assert.deepEqual(h.top(), [99.92, 100.1], '买盘空了也不用');
    h.book('update', { bids: [h.level('99.96')], asks: [], begin_nonce: 11, nonce: 12 });
    assert.deepEqual(h.top(), [99.96, 100.1], '两侧都有、不倒挂了就取盘口的');

    // 盘口后来倒挂（漏了增量的迹象）：退回 market_stats。
    h.book('update', { bids: [h.level('100.4')], asks: [], begin_nonce: 12, nonce: 13 });
    assert.deepEqual(h.top(), [99.92, 100.1]);

    // 退订：退回 market_stats，之后的盘口消息不再影响一档。
    h.book('update', { bids: [h.level('100.4', '0')], asks: [], begin_nonce: 13, nonce: 14 });
    assert.deepEqual(h.top(), [99.96, 100.1]);
    h.stream.setDepthMarkets(new Map());
    assert.deepEqual(h.top(), [99.92, 100.1]);
    h.book('update', { bids: [h.level('99.99')], asks: [], begin_nonce: 14, nonce: 15 });
    assert.deepEqual(h.top(), [99.92, 100.1]);
  } finally { h.stream.close(); }
});

test('盘口快照先于 market_stats 快照到：区间开启时补记盘口的一档；断线后不沿用断线前的盘口', () => {
  const h = harness();
  try {
    h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1 });
    assert.equal(h.top(), null, '还没有 market_stats 快照，区间没开');
    assert.deepEqual(h.tops, []);
    h.state.clock += 300;
    assert.equal(h.stream.healthySince(), null);
    h.stats('subscribed', {});
    assert.deepEqual(h.top(), [99.95, 100.05], '区间一开就用已同步的盘口');
    assert.equal(h.stream.healthySince(), h.state.clock, '空快照使本次连接已同步的盘口生效，从此时起计');
    h.stats('update', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100' } });
    assert.equal(h.stream.topAt(1, h.state.clock)!.mark, 100);
    assert.equal(h.top(1, T0), null, '区间开启前的时刻没有一档');

    // 断线重连：新连接的 market_stats 快照先到，盘口快照还没到时用 market_stats 的。
    h.state.clock += 1_000;
    h.socket().onclose?.({});
    assert.equal(h.top(), null);
    (h.stream as unknown as { retry: ReturnType<typeof setTimeout> | null }).retry && clearTimeout((h.stream as unknown as { retry: ReturnType<typeof setTimeout> }).retry);
    (h.stream as unknown as { retry: null }).retry = null;
    h.stream.start();
    h.socket().open();
    h.state.clock += 500;
    h.stats('subscribed', { 1: { best_bid_price: '99.7', best_ask_price: '100.3', mark_price: '100' } });
    assert.deepEqual(h.top(), [99.7, 100.3], '不沿用断线前的盘口一档');
    h.book('subscribed', { code: 0, bids: [h.level('99.8')], asks: [h.level('100.2')], nonce: 1 });
    assert.deepEqual(h.top(), [99.8, 100.2]);
  } finally { h.stream.close(); }
});

test('盘口长时间没有消息而 market_stats 报了不同的买卖价：作废重订并退回 market_stats；没超时或两边一致时不动', () => {
  const h = harness();
  const resent = () => h.socket().sent.filter(item => String(item.channel).startsWith('order_book')).map(item => `${item.type} ${item.channel}`);
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100' } });
    h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1 });
    h.socket().sent.length = 0;

    // 盘口刚有过消息：market_stats 不同是它晚到，不动。
    h.state.clock += BOOK_TOP_SILENT_MS;
    h.stats('update', { 1: { best_bid_price: '99.8', best_ask_price: '100.2' } });
    assert.deepEqual([h.top(), resent()], [[99.95, 100.05], []]);

    // 超过时限、market_stats 与盘口一致：盘口只是没变化，不动。
    h.state.clock += 1;
    h.stats('update', { 1: { best_bid_price: '99.95', best_ask_price: '100.05' } });
    assert.deepEqual([h.top(), resent()], [[99.95, 100.05], []]);
    // 两边一致时，只带标记价的更新也不触发。
    h.stats('update', { 1: { mark_price: '100.1' } });
    assert.deepEqual(resent(), []);

    // 超过时限、market_stats 报了不同的买卖价：盘口订阅没跟上，重订并退回。
    h.tops.length = 0;
    h.stats('update', { 1: { best_bid_price: '99.6', best_ask_price: '99.8' } });
    assert.deepEqual(resent(), ['unsubscribe order_book/1', 'subscribe order_book/1']);
    assert.deepEqual(h.top(), [99.6, 99.8]);
    assert.deepEqual(h.tops, [1], '退回只通知一次');
    assert.equal(h.stream.depthError(1), '盘口没有跟上一档的变化，重新订阅');

    // 新快照到了恢复取盘口。
    h.book('subscribed', { code: 0, bids: [h.level('99.62')], asks: [h.level('99.78')], nonce: 9 });
    assert.deepEqual(h.top(), [99.62, 99.78]);

    // 新快照仍与同一组 stats 价不同：沉默时限内不反复重订，再次超过时限要继续核对，不能永久豁免。
    h.socket().sent.length = 0;
    h.stats('update', { 1: { best_bid_price: '99.6', best_ask_price: '99.8' } });
    assert.deepEqual([h.top(), resent()], [[99.62, 99.78], []]);
    h.state.clock += BOOK_TOP_SILENT_MS + 1;
    h.stats('update', { 1: { mark_price: '99.7' } });
    assert.deepEqual(resent(), ['unsubscribe order_book/1', 'subscribe order_book/1']);
    assert.deepEqual(h.top(), [99.6, 99.8]);

    // 两边恢复一致会清掉核对记录；之后再次错位、盘口又沉默时仍会重订。
    h.book('subscribed', { code: 0, bids: [h.level('99.6')], asks: [h.level('99.8')], nonce: 10 });
    h.socket().sent.length = 0;
    h.stats('update', { 1: { best_bid_price: '99.6', best_ask_price: '99.8' } });
    h.state.clock += 100;
    h.book('update', { bids: [h.level('99.62')], asks: [h.level('99.78')], begin_nonce: 10, nonce: 11 });
    h.state.clock += BOOK_TOP_SILENT_MS + 10_000;
    h.stats('update', { 1: { best_bid_price: '99.5', best_ask_price: '99.8' } });
    assert.deepEqual(resent(), ['unsubscribe order_book/1', 'subscribe order_book/1']);
    assert.deepEqual(h.top(), [99.5, 99.8]);
  } finally { h.stream.close(); }
});

test('盘口卡住而 market_stats 的买卖价只变过一次、之后只有标记价在动：过了时限照样作废重订，不把旧盘口当成新的', () => {
  const h = harness();
  const resent = () => h.socket().sent.filter(item => String(item.channel).startsWith('order_book')).map(item => `${item.type} ${item.channel}`);
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100' } });
    h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1 });
    h.socket().sent.length = 0;
    // 盘口最后一条消息之后 5 秒 market_stats 的买卖价变了：还在时限内，当它晚到，仍用盘口的。
    h.state.clock += 5_000;
    h.stats('update', { 1: { best_bid_price: '99.4', best_ask_price: '99.6' } });
    assert.deepEqual([h.top(), resent()], [[99.95, 100.05], []]);
    // 之后盘口一直没有消息，market_stats 只推标记价。
    h.state.clock += BOOK_TOP_SILENT_MS - 5_000;
    h.stats('update', { 1: { mark_price: '99.5' } });
    assert.deepEqual([h.top(), resent()], [[99.95, 100.05], []], '刚到时限还不动');
    h.state.clock += 1;
    h.stats('update', { 1: { mark_price: '99.51' } });
    assert.deepEqual(resent(), ['unsubscribe order_book/1', 'subscribe order_book/1']);
    assert.deepEqual(h.top(), [99.4, 99.6], '退回 market_stats 最近报的买卖价');
    assert.equal(h.stream.topAt(1, h.state.clock)!.mark, 99.51);
  } finally { h.stream.close(); }
});

test('market_stats 有条目但买卖价无效：盘口作废后退回无效价，立即清掉旧一档', () => {
  for (const [name, quoted] of [
    ['零价', { best_bid_price: '0', best_ask_price: '0' }],
    ['缺一侧', { best_bid_price: '99.9' }],
    ['倒挂', { best_bid_price: '100.2', best_ask_price: '100.1' }],
  ] as const) {
    const h = harness();
    try {
      h.stats('subscribed', { 1: quoted });
      h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1 });
      assert.deepEqual(h.top(), [99.95, 100.05], name);
      h.state.clock += 100;
      h.book('update', { bids: [h.level('99.97')], asks: [], begin_nonce: 5, nonce: 6 });
      assert.equal(h.top(), null, `${name}：作废盘口后不能继续取旧价`);
    } finally { h.stream.close(); }
  }
});
test('market_stats 没报过的市场：盘口作废后没有一档可用，不留着盘口的旧价', () => {
  const h = harness();
  try {
    h.stats('subscribed', { 2: { best_bid_price: '49.9', best_ask_price: '50.1' } });
    h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1 });
    assert.deepEqual(h.top(), [99.95, 100.05], '只有盘口时用盘口的');
    h.state.clock += 100;
    h.book('update', { bids: [h.level('99.97')], asks: [], begin_nonce: 5, nonce: 6 });
    assert.equal(h.top(), null, '增量断档作废后，没有 market_stats 的价可退');
    assert.deepEqual(h.top(2), [49.9, 50.1]);
    h.book('subscribed', { code: 0, bids: [h.level('99.96')], asks: [h.level('100.04')], nonce: 9 });
    assert.deepEqual(h.top(), [99.96, 100.04], '新快照到了再用盘口的');
  } finally { h.stream.close(); }
});

test('stats 仅更新单边不能给另一侧续期，两边重新确认后不回填旧时刻', () => {
  const h = harness();
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99', best_ask_price: '101' } });
    h.state.clock += TOP_MAX_AGE_MS + 1;
    const bidAt = h.state.clock;
    h.stats('update', { 1: { best_bid_price: '99.5' } });
    assert.equal(h.stream.topAt(1, bidAt), null, '卖价仍然过期');
    h.state.clock += 10;
    const askAt = h.state.clock;
    h.stats('update', { 1: { best_ask_price: '101' } });
    assert.equal(h.stream.topAt(1, bidAt + 5), null);
    assert.deepEqual([h.top(), h.stream.topAt(1, askAt)?.at], [[99.5, 101], bidAt]);
    h.state.clock += 10;
    h.stats('update', { 1: { best_bid_price: '99.5' } });
    assert.deepEqual([h.stream.topAt(1, askAt)?.at, h.stream.topAt(1, h.state.clock)?.at], [bidAt, askAt]);
  } finally { h.stream.close(); }
});

test('ticker 在两次定时检查之间过期又报同价，按实际回落与再变化时刻计算静默', () => {
  const h = harness(), ticker = tickerOf(h);
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99', best_ask_price: '101' } });
    h.book('subscribed', { nonce: 1, last_updated_at: 1_000, bids: [h.level('99')], asks: [h.level('101')] });
    h.state.clock += 10;
    ticker('99.5', '100.5', 2_000);
    const until = h.state.clock + TICKER_AHEAD_MS;
    h.state.clock = until + 5;
    ticker('99.5', '100.5', 3_000);
    assert.deepEqual([h.top(1, until + 1), h.stream.topChangedAt(1, until + 1)], [[99, 101], until + 1]);
    assert.deepEqual([h.top(), h.stream.topChangedAt(1, h.state.clock)], [[99.5, 100.5], until + 5]);
  } finally { h.stream.close(); }
});

test('同价盘口恢复以本次深度为一档确认；重放 stats 和标记价变化不能给盘口一档续期', () => {
  const h = harness(), stats = { 1: { best_bid_price: '99', best_ask_price: '101' } };
  const book = (bid: string, ask: string) => h.book('subscribed', { nonce: 1, bids: [h.level(bid)], asks: [h.level(ask)] });
  try {
    h.stats('subscribed', stats);
    book('100', '100.5');
    h.state.clock += 40_000;
    h.book('update', { bids: [], asks: [], begin_nonce: 5, nonce: 6 });
    assert.equal(h.stream.topAt(1, h.state.clock)?.at, T0);
    h.tops.length = 0;
    h.state.clock += 1_000; book('99', '101');
    const recoveredAt = h.state.clock;
    assert.deepEqual([h.stream.depth(1)?.at, h.stream.topAt(1, recoveredAt)?.at, h.tops], [recoveredAt, recoveredAt, []]);
    assert.equal(h.stream.topAt(1, recoveredAt - 1)?.at, T0);
    h.state.clock += 12_000;
    h.stats('subscribed', stats);
    h.stats('update', { 1: { mark_price: '100.01' } });
    const current = h.stream.topAt(1, h.state.clock)!;
    assert.deepEqual([h.stream.depth(1)?.at, current.at, current.mark, h.tops], [recoveredAt, recoveredAt, 100.01, []]);
    const metaAt = h.state.clock;
    const events = (h.stream as unknown as { top: Map<number, unknown[]> }).top.get(1)!;
    const eventCount = events.length;
    for (let n = 1; n <= 20; n++) {
      h.state.clock += 5;
      h.book('update', { bids: [h.level('99', String(n))], asks: [], begin_nonce: n, nonce: n + 1 });
    }
    assert.equal(h.stream.topAt(1, metaAt + 37)?.at, metaAt + 35, '回看只采信目标时刻之前已收到的同价深度');
    assert.deepEqual([h.stream.topAt(1, h.state.clock)?.at, h.tops], [h.state.clock, []]);
    assert.equal(events.length, eventCount, '同价增量只保留确认时刻');
    const bookAt = h.state.clock;
    h.state.clock += TOP_MAX_AGE_MS + 1; h.stats('subscribed', stats);
    assert.deepEqual([h.stream.topAt(1, h.state.clock)?.at, h.stream.depth(1)?.at, h.tops], [h.state.clock, bookAt, []], '盘口一档过期后采用有效的 stats 报价；深度仍按自己的接收时间');
    h.stats('update', { 1: { best_bid_price: '98' } });
    assert.match(h.stream.depthError(1)!, /没有跟上一档/, '切到 stats 后仍检查深度错位');
  } finally { h.stream.close(); }
});

test('失效后无可用 stats 时保存断档前的一档，直到收到新快照才结束空窗', () => {
  const h = harness();
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99', best_ask_price: '101' } });
    h.state.clock += 78_000;
    h.book('subscribed', { nonce: 1, bids: [h.level('100.5')], asks: [h.level('100.6')] });
    const validAt = h.state.clock;
    h.state.clock += 2_000;
    h.book('update', { bids: [], asks: [], begin_nonce: 9, nonce: 10 });
    const lostAt = h.state.clock;
    assert.deepEqual(h.top(1, validAt), [100.5, 100.6], '迟到报价可对齐断档前的样本');
    assert.equal(h.top(1, lostAt), null);
    h.state.clock += 1_000;
    h.book('subscribed', { nonce: 11, bids: [h.level('100.7')], asks: [h.level('100.8')] });
    assert.equal(h.top(1, lostAt + 999), null, '新快照不会回填过去的空窗');
    assert.deepEqual(h.top(), [100.7, 100.8]);
    assert.deepEqual(h.top(1, validAt), [100.5, 100.6]);
  } finally { h.stream.close(); }
});

// ---- ticker 一档（docs/dexspread.md 第 28 节） ----
const tickerOf = (h: ReturnType<typeof harness>) => (bid: string, ask: string, updatedAt: number | null, id = 1, type: 'subscribed' | 'update' = 'update') =>
  h.socket().push({ type: `${type}/ticker`, channel: `ticker:${id}`, ticker: { s: 'X', b: { price: bid, size: '1' }, a: { price: ask, size: '1' }, ...(updatedAt === null ? {} : { last_updated_at: updatedAt }) } });

test('ticker 的撮合时间比盘口晚时一档先用 ticker 的：后到的旧盘口批次不把一档改回去，盘口追上后以盘口为准', () => {
  const h = harness();
  const ticker = tickerOf(h);
  try {
    assert.deepEqual(h.sockets[0].sent.map(item => `${item.type} ${item.channel}`), ['subscribe market_stats/all', 'subscribe order_book/1', 'subscribe ticker/1']);
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100' } });
    h.state.clock += 100;
    h.book('subscribed', { code: 0, bids: [h.level('99.95'), h.level('99.9')], asks: [h.level('100.05'), h.level('100.1')], nonce: 1, last_updated_at: 1_000 });
    assert.deepEqual(h.top(), [99.95, 100.05]);
    h.tops.length = 0;

    // ticker 先到：盘口这一批还没推，一档立即变。
    h.state.clock += 10;
    const tickerAt = h.state.clock;
    ticker('99.96', '100.05', 2_000);
    assert.deepEqual(h.top(), [99.96, 100.05], 'ticker 的撮合时间更晚，先用它的');
    assert.deepEqual(h.tops, [1], 'ticker 带来的变价照常通知');
    assert.equal(h.stream.topChangedAt?.(1, h.state.clock), tickerAt);
    assert.deepEqual(h.top(1, tickerAt - 1), [99.95, 100.05], '之前的时刻仍是盘口当时的一档');
    assert.equal(h.stream.topAt(1, h.state.clock)!.mark, 100, '标记价沿用 market_stats 的');

    // 撮合时间更早的盘口批次后到：一档不改回去，也不通知。
    h.state.clock += 30;
    h.book('update', { bids: [h.level('99.97')], asks: [], begin_nonce: 1, nonce: 2, last_updated_at: 1_500 });
    assert.deepEqual(h.top(), [99.96, 100.05], '旧批次不覆盖 ticker');
    assert.deepEqual(h.tops, [1]);
    assert.equal(h.stream.depth(1)?.bid, 99.97, '深度仍按盘口自己的状态算');

    // 盘口追上同一撮合时间：同价，只续确认时刻。
    h.state.clock += 20;
    h.book('update', { bids: [h.level('99.97', '0'), h.level('99.96')], asks: [], begin_nonce: 2, nonce: 3, last_updated_at: 2_000 });
    assert.deepEqual(h.top(), [99.96, 100.05]);
    assert.deepEqual(h.tops, [1], '同价不通知');
    assert.deepEqual([h.stream.topAt(1, h.state.clock)!.at, h.stream.topChangedAt?.(1, h.state.clock)], [h.state.clock, tickerAt], '盘口确认续的是确认时刻，不是变价时刻');

    // 盘口的撮合时间超过 ticker：以盘口为准；之后撮合时间更早的 ticker 不用。
    h.state.clock += 50;
    h.book('update', { bids: [h.level('99.96', '0')], asks: [], begin_nonce: 3, nonce: 4, last_updated_at: 3_000 });
    assert.deepEqual(h.top(), [99.95, 100.05], '盘口更新，取盘口的');
    assert.deepEqual(h.tops, [1, 1]);
    ticker('99.99', '100.01', 2_500);
    assert.deepEqual(h.top(), [99.95, 100.05], '比盘口早的 ticker 不用');
    ticker('99.98', '100.02', 1_000);
    ticker('99.97', '100.03', 3_500);
    assert.deepEqual(h.top(), [99.97, 100.03]);
    ticker('99.98', '100.02', 3_200);
    assert.deepEqual(h.top(), [99.97, 100.03], '撮合时间倒退的 ticker 不收');
    assert.deepEqual(h.tops, [1, 1, 1]);

    // 盘口重订不动 ticker 的订阅；盘口作废期间 ticker 也不用，退回 market_stats。
    h.state.clock += 6_000;
    h.sockets[0].sent.length = 0;
    h.book('update', { bids: [], asks: [], begin_nonce: 99, nonce: 100, last_updated_at: 4_000 });
    assert.deepEqual(h.sockets[0].sent.map(item => `${item.type} ${item.channel}`), ['unsubscribe order_book/1', 'subscribe order_book/1'], '只重订盘口');
    assert.deepEqual(h.top(), [99.9, 100.1], '盘口作废，退回 market_stats 的');
    ticker('99.99', '100.01', 5_000);
    assert.deepEqual(h.top(), [99.9, 100.1], '盘口未同步时不用 ticker');
    // 新快照的撮合时间比已有的 ticker 早：仍先用 ticker 的。
    h.book('subscribed', { code: 0, bids: [h.level('99.98')], asks: [h.level('100.02')], nonce: 200, last_updated_at: 4_500 });
    assert.deepEqual(h.top(), [99.99, 100.01]);
  } finally { h.stream.close(); }
});

test('ticker 无效或盘口消息不带撮合时间时只用盘口：倒挂、缺价、缺撮合时间的 ticker 作废已有的，退订与断线清空', () => {
  const h = harness();
  const ticker = tickerOf(h);
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1' }, 2: { best_bid_price: '49.9', best_ask_price: '50.1' } });
    // 盘口消息不带 last_updated_at：没法比先后，不拿 ticker 抢先。
    h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1 });
    ticker('99.97', '100.03', 9_000);
    assert.deepEqual(h.top(), [99.95, 100.05], '盘口不带撮合时间时照旧只用盘口');
    h.state.clock += 10;
    h.book('update', { bids: [h.level('99.5')], asks: [], begin_nonce: 1, nonce: 2, last_updated_at: 1_000 });
    assert.deepEqual(h.top(), [99.97, 100.03], '盘口带上撮合时间后才比较');
    h.tops.length = 0;

    // 倒挂的 ticker：作废已有的，回到盘口的一档。
    h.state.clock += 10;
    ticker('100.2', '100.1', 9_500);
    assert.deepEqual(h.top(), [99.95, 100.05], '倒挂的 ticker 不用，连同之前那条一起作废');
    assert.deepEqual(h.tops, [1]);
    ticker('99.96', '100.04', 9_600);
    assert.deepEqual(h.top(), [99.96, 100.04]);
    ticker('99.96', '', 9_700);
    assert.deepEqual(h.top(), [99.95, 100.05], '缺价作废');
    ticker('99.96', '100.04', null);
    assert.deepEqual(h.top(), [99.95, 100.05], '缺撮合时间作废');
    h.socket().push({ type: 'update/ticker', channel: 'ticker:1', last_updated_at: 9_800, ticker: { b: { price: '99.96' }, a: { price: '100.04' } } });
    assert.deepEqual(h.top(), [99.96, 100.04], '撮合时间只在消息外层时也认');

    // 没订阅盘口的市场不收 ticker。
    ticker('50.0', '50.05', 9_900, 2);
    assert.deepEqual(h.top(2), [49.9, 50.1]);

    // 换订阅：退订 ticker 并清掉它的一档。
    h.sockets[0].sent.length = 0;
    h.stream.setDepthMarkets(new Map([[2, '2']]));
    assert.deepEqual(h.sockets[0].sent.map(item => `${item.type} ${item.channel}`), ['unsubscribe order_book/1', 'unsubscribe ticker/1', 'subscribe order_book/2', 'subscribe ticker/2']);
    ticker('99.99', '100.01', 9_950);
    assert.deepEqual(h.top(), [99.9, 100.1], '退订后迟到的 ticker 不用，一档退回 market_stats 的');
    h.stream.setDepthMarkets(new Map([[1, '1']]));
    h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1, last_updated_at: 1_000 });
    assert.deepEqual(h.top(), [99.95, 100.05], '重新订阅后不沿用退订前的 ticker');

    // 断线：ticker 的一档随盘口一起清空。
    ticker('99.97', '100.03', 9_990);
    assert.deepEqual(h.top(), [99.97, 100.03]);
    const before = h.state.clock;
    h.state.clock += 1_000;
    h.sockets[0].onclose?.({});
    h.state.clock += 10_000;
    assert.equal(h.top(), null, '断线后没有一档');
    assert.deepEqual(h.top(1, before), [99.97, 100.03], '断线前的时刻仍可回看');
  } finally { h.stream.close(); }
});

test('ticker 压过盘口最多 1 秒：到期后由 market_stats 或下一条盘口消息改回盘口的一档，撮合时间异常偏大的 ticker 不会一直挡住后面的', () => {
  const h = harness();
  const ticker = tickerOf(h);
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100' } });
    h.state.clock += 100;
    h.book('subscribed', { code: 0, bids: [h.level('99.95'), h.level('99.9')], asks: [h.level('100.05')], nonce: 1, last_updated_at: 1_000 });
    h.tops.length = 0;
    h.state.clock += 10;
    ticker('99.96', '100.05', 2_000);
    assert.deepEqual(h.top(), [99.96, 100.05]);

    // ticker 抢先期间 market_stats 只改标记价：买卖价不动，不多通知。
    h.state.clock += 200;
    h.stats('update', { 1: { mark_price: '100.2' } });
    assert.deepEqual(h.top(), [99.96, 100.05]);
    assert.equal(h.stream.topAt(1, h.state.clock)!.mark, 100.2);
    assert.deepEqual(h.tops, [1]);

    // 盘口一直没追上（如那一批净变化为空）：ticker 收到满 1 秒后，下一条 market_stats 把一档改回盘口的。
    h.state.clock += TICKER_AHEAD_MS - 200;
    h.stats('update', { 1: { mark_price: '100.25' } });
    assert.deepEqual(h.top(), [99.96, 100.05], '刚好 1 秒仍有效');
    h.state.clock += 1;
    h.stats('update', { 1: { mark_price: '100.3' } });
    assert.deepEqual(h.top(), [99.95, 100.05], '过期后回到盘口的一档');
    assert.equal(h.stream.topAt(1, h.state.clock)!.mark, 100.3);
    assert.deepEqual(h.tops, [1, 1]);

    // 下一条盘口消息也一样：撮合时间仍比 ticker 早，但 ticker 已过期。
    ticker('99.97', '100.05', 3_000);
    assert.deepEqual(h.top(), [99.97, 100.05]);
    h.state.clock += TICKER_AHEAD_MS + 1;
    h.book('update', { bids: [h.level('99.5')], asks: [], begin_nonce: 1, nonce: 2, last_updated_at: 2_500 });
    assert.deepEqual(h.top(), [99.95, 100.05]);

    // 撮合时间异常偏大的一条：有效期内挡住撮合时间更早的，过期后正常的 ticker 照收。
    ticker('99.98', '100.05', 8_000_000_000_000_000);
    assert.deepEqual(h.top(), [99.98, 100.05]);
    ticker('99.96', '100.05', 4_000);
    assert.deepEqual(h.top(), [99.98, 100.05]);
    h.state.clock += TICKER_AHEAD_MS + 1;
    ticker('99.96', '100.05', 4_000);
    assert.deepEqual(h.top(), [99.96, 100.05]);
    assert.equal(h.tops.length, 6);
  } finally { h.stream.close(); }
});

test('ticker 过期时盘口刚被判定卡住并重订：一档退回 market_stats 的，不拿作废盘口的旧价盖回去；没有任何消息时由定时检查改回盘口的', () => {
  const h = harness();
  const ticker = tickerOf(h);
  try {
    h.stats('subscribed', { 1: { best_bid_price: '99.9', best_ask_price: '100.1', mark_price: '100' } });
    h.book('subscribed', { code: 0, bids: [h.level('99.95')], asks: [h.level('100.05')], nonce: 1, last_updated_at: 1_000 });
    assert.deepEqual(h.top(), [99.95, 100.05]);

    // 盘口卡住 20 秒，ticker 还在推；ticker 过期后第一条 market_stats 与盘口对不上。
    h.state.clock += BOOK_TOP_SILENT_MS + 5_000;
    ticker('99.8', '99.9', 2_000);
    assert.deepEqual(h.top(), [99.8, 99.9]);
    h.state.clock += TICKER_AHEAD_MS + 500;
    h.sockets[0].sent.length = 0;
    h.stats('update', { 1: { best_bid_price: '99.8', best_ask_price: '99.9' } });
    assert.deepEqual(h.sockets[0].sent.map(item => `${item.type} ${item.channel}`), ['unsubscribe order_book/1', 'subscribe order_book/1'], '盘口重订');
    assert.deepEqual(h.top(), [99.8, 99.9], '退回 market_stats 的，不是作废盘口的 99.95 / 100.05');
    h.state.clock += 1_000;
    h.stats('update', { 1: { mark_price: '99.85' } });
    assert.deepEqual(h.top(), [99.8, 99.9], '之后只带标记价的 market_stats 也不把旧盘口价确认回来');

    // 新快照到了以后：ticker 抢先，之后盘口与 market_stats 都没有消息，定时检查到期改回盘口的。
    h.book('subscribed', { code: 0, bids: [h.level('99.8')], asks: [h.level('99.9')], nonce: 10, last_updated_at: 3_000 });
    ticker('99.82', '99.9', 4_000);
    assert.deepEqual(h.top(), [99.82, 99.9]);
    const tick = () => (h.stream as unknown as { tick(): void }).tick();
    h.state.clock += TICKER_AHEAD_MS;
    tick();
    assert.deepEqual(h.top(), [99.82, 99.9], '刚好 1 秒仍有效');
    h.state.clock += 1;
    h.tops.length = 0;
    tick();
    assert.deepEqual(h.top(), [99.8, 99.9], '到期由定时检查改回盘口的一档');
    assert.deepEqual(h.tops, [1]);
  } finally { h.stream.close(); }
});
