import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CONNECT_TIMEOUT_MS, type SocketLike } from '../src/varlighter/feeds.ts';
import { hostArcusFeed, hostBinanceFeed } from '../src/varlighter/recorder.ts';
import { TICK_SEQ, createTickWriter, openTickReader, openTickStore } from '../src/varlighter/tick-store.ts';

const T0 = Date.parse('2026-12-01T12:00:00Z');
const pairs = ['rh:NVDA|lighter:NVDA', 'lighter:NVDA|entropy:NVDA'].map(pair => ({ pair, bases: [{ symbol: 'NVDA', mark: 100 }] }));
const sources = [{
  name: 'binance', host: hostBinanceFeed, leg: 'binance:NVDAUSDT', quantity: 3,
  catalog: { symbols: [{ symbol: 'NVDAUSDT', status: 'TRADING', contractType: 'TRADIFI_PERPETUAL', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT' }] },
  quote: (bid: number, src: number) => ({ e: 'bookTicker', s: 'NVDAUSDT', b: String(bid), a: String(bid + 1), B: '3', A: '4', T: src }),
}, {
  name: 'arcus', host: hostArcusFeed, leg: 'arcus:NVDA-USD', quantity: null,
  catalog: { markets: [{ marketDisplayName: 'NVDA-USD', baseAsset: 'NVDA', quoteAsset: 'USD', type: 'PERPETUAL', status: 'ONLINE' }] },
  quote: (bid: number, _src: number) => ({ type: 'channel_data', channel: 'bbo', id: 'NVDA-USD', contents: { bestBid: { price: String(bid) }, bestAsk: { price: String(bid + 1) } } }),
}] as const;

class Socket implements SocketLike {
  readyState = 0;
  onopen: SocketLike['onopen'] = null;
  onclose: SocketLike['onclose'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onerror: SocketLike['onerror'] = null;
  frames: string[] = [];
  send(data: string) { this.frames.push(data); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

for (const source of sources) test(`${source.name} 参考录制契约：目录与握手重试、共用合约、游标、断线、停录与迟到回调`, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dex-reference-')), file = path.join(dir, 'ticks.sqlite');
  const db = openTickStore(file), writer = createTickWriter(db, () => {}), reader = openTickReader(file);
  const sockets: Socket[] = [];
  let mono = 0, wall = T0, src = T0 - 100, attempts = 0, enabledInCatalog = true;
  const startFeed = () => source.host({
    now: () => wall, monoNow: () => mono, log() {},
    connect: () => { const ws = new Socket(); sockets.push(ws); return ws; },
    fetchImpl: async () => ++attempts === 1 ? new Response('unavailable', { status: 503 }) : Response.json(enabledInCatalog ? source.catalog : source.name === 'arcus' ? { markets: [] } : { symbols: [] }),
  }, writer.recordingStream(), (refs, at) => db.saveSourceRefs(source.name, refs, at));
  let feed = startFeed();
  t.after(() => { feed.close(); reader.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  const after = (key = 0) => reader.ticksAfter(source.leg, key, 50);
  function openNext() { const ws = sockets.at(-1)!; ws.open(); assert.equal(ws.frames.length, 1); return ws; }
  feed.setPairs(pairs); await turn();
  assert.match(feed.status().error ?? '', /503/);
  mono = 59_999; feed.tick(); assert.equal(attempts, 1);
  mono++; feed.tick(); await turn();
  assert.equal(attempts, 2); assert.equal(sockets.length, 1);
  mono += CONNECT_TIMEOUT_MS + 1; feed.tick();
  assert.equal(sockets[0].readyState, 3, '握手超时释放旧连接');
  mono += 1_000; feed.tick(); assert.equal(sockets.length, 2);
  let ws = openNext();
  ws.push(source.quote(100, src)); feed.tick();
  assert.deepEqual(pairs.map(p => reader.refOf(p.pair, source.name)), [source.leg, source.leg]);
  assert.deepEqual(after().map(r => [r.bid, r.bidQty]), [[null, null], [100, source.quantity]]);
  const old = after().at(-1)!.k;
  // 同一来源时刻、随后来源和接收时钟都回拨。按收到顺序保留不同价；缺少来源时刻的协议不补造。
  ws.push(source.quote(101, src)); wall -= 5; src -= 10; ws.push(source.quote(102, src)); feed.tick();
  const changed = after(old);
  assert.deepEqual(changed.map(r => [r.k, r.bid, r.src]), [
    [old + 1, 101, source.name === 'binance' ? T0 - 100 : undefined],
    [old + 2, 102, source.name === 'binance' ? src : undefined],
  ]);
  feed.setPairs([pairs[0]]);
  assert.equal(feed.status().symbols, 1); assert.equal(ws.frames.length, 1);
  // 退避期间没有维护 tick。配对刷新可以直接重连，首条报价在下一次 flush 之前到达。
  ws.onclose?.({}); mono += 1_000; wall += 100;
  feed.setPairs(pairs); ws = openNext(); ws.push(source.quote(102, src)); feed.tick();
  assert.deepEqual(after(changed.at(-1)!.k).map(r => r.bid), [null, 102], '断线后同价首条之前要有断点');
  const last = after().at(-1)!.k;
  // 静默超时并重新订阅。在彻底停用和恢复后再次收到相同的价格。
  mono += 90_001; wall += 90_001; feed.tick();
  assert.equal(ws.readyState, 3);
  mono += 1_000; wall += 1_000; feed.tick(); ws = openNext();
  ws.push(source.quote(102, wall)); // 报价仍在缓冲区，同毫秒停用、启用时也不能复用游标。
  const resumeMs = wall;
  feed.setPairs([]); assert.equal(ws.readyState, 3);
  wall -= 5; mono += 1_000;
  feed.setPairs(pairs); ws = openNext(); ws.push(source.quote(102, wall)); feed.tick();
  assert.deepEqual(after(last).map(r => r.bid), [null, 102, null, 102]);
  const resumed = after().at(-1)!.k;
  assert.equal(resumed, resumeMs * TICK_SEQ + 2);
  feed.close();
  feed = startFeed(); feed.setPairs(pairs); await turn(); ws = openNext();
  ws.push(source.quote(102, wall)); feed.tick();
  assert.deepEqual(after(resumed).map(r => [r.k, r.bid]), [[resumed + 1, null], [resumed + 2, 102]]);
  // 目录到期移除合约后停止，下一次目录刷新恢复后重新核价。
  enabledInCatalog = false; mono += 600_001; wall += 600_001; feed.tick(); await turn();
  assert.equal(feed.status().symbols, 0);
  enabledInCatalog = true; mono += 600_001; wall += 600_001; feed.tick(); await turn();
  ws = openNext(); ws.push(source.quote(101, wall)); feed.tick();
  assert.equal(feed.status().matched, 2);
  const late = ws.onmessage!, beforeClose = after();
  feed.close(); feed.tick(); feed.setPairs(pairs);
  late({ data: JSON.stringify(source.quote(99, wall)) });
  assert.deepEqual(after(), beforeClose);
});
