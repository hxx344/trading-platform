import assert from 'node:assert/strict';
import test from 'node:test';
import { BinanceBookFeed, type WsLike } from '../src/cex-wick/binance-feed.ts';
import type { LiveBookTick } from '../src/cex-wick/types.ts';

class FakeSocket implements WsLike {
  readyState = 0;
  sent: string[] = [];
  private listeners = new Map<string, Set<(ev: unknown) => void>>();

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    for (const cb of this.listeners.get('close') ?? []) cb({});
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const cb of this.listeners.get('open') ?? []) cb({});
  }

  emitMsg(payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const cb of this.listeners.get('message') ?? []) cb({ data });
  }
}

test('BinanceBookFeed getBookAfter returns first fresh quote at or after trigger+delay for Day-1 shadow fidelity', () => {
  let wall = 10_000;
  let mono = 1_000;
  const ticks: LiveBookTick[] = [];
  const feed = new BinanceBookFeed({
    now: () => wall,
    monoNow: () => mono,
    onTick: tick => ticks.push(tick),
  });

  // t=10_000: trigger quote mid=100.05
  feed.ingestPayload({ stream: 'ethusdt@bookTicker', data: { u: 1, s: 'ETHUSDT', b: '100.0', B: '5', a: '100.1', A: '5', T: 9999 } });

  // t=10_050: earlier than trigger + 75ms delay
  wall = 10_050;
  mono = 1_050;
  feed.ingestPayload({ stream: 'ethusdt@bookTicker', data: { u: 2, s: 'ETHUSDT', b: '99.8', B: '5', a: '99.9', A: '5', T: 10049 } });

  // t=10_080: first quote after 75ms delay (triggerAt=10_000 + 75ms = 10_075)
  wall = 10_080;
  mono = 1_080;
  feed.ingestPayload({ stream: 'ethusdt@bookTicker', data: { u: 3, s: 'ETHUSDT', b: '99.2', B: '5', a: '99.3', A: '5', T: 10079 } });

  assert.equal(ticks.length, 3);
  const delayed = feed.getBookAfter('ETHUSDT', 10_075, 5_000);
  assert.ok(delayed);
  assert.equal(delayed.receivedAt, 10_080);
  assert.equal(delayed.bid, '99.2');

  // t=10_120: later quote updates latest delayed quote cleanly
  wall = 10_120;
  mono = 1_120;
  feed.ingestPayload({ stream: 'ethusdt@bookTicker', data: { u: 4, s: 'ETHUSDT', b: '99.0', B: '5', a: '99.1', A: '5', T: 10119 } });
  const refreshed = feed.getBookAfter('ETHUSDT', 10_075, 5_000);
  assert.ok(refreshed);
  assert.equal(refreshed.receivedAt, 10_120);
  assert.equal(refreshed.bid, '99');

  // If no quote arrived >= target timestamp, return null cleanly
  assert.equal(feed.getBookAfter('ETHUSDT', 10_500, 5_000), null);

  // If maxAgeMs expired relative to current wall clock, return null cleanly
  wall = 20_000;
  mono = 11_000;
  assert.equal(feed.getBookAfter('ETHUSDT', 10_075, 1_000), null);
});

test('BinanceBookFeed setOnTick forwards live ticks and tracks momentum crash ranges', () => {
  let wall = 100_000;
  let mono = 10_000;
  const sockets: FakeSocket[] = [];
  const feed = new BinanceBookFeed({
    now: () => wall,
    monoNow: () => mono,
    wsFactory: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });

  let latestMid = '';
  let crash60 = 0;
  feed.setOnTick((tick, momentum) => {
    latestMid = tick.mid;
    crash60 = momentum.range60sBps;
  });

  feed.setSymbols(['BTCUSDT']);
  feed.start();
  assert.equal(sockets.length, 1);
  sockets[0]!.emitOpen();

  sockets[0]!.emitMsg({ data: { u: 10, s: 'BTCUSDT', b: '50000', B: '1', a: '50010', A: '1', T: wall } });
  wall += 200;
  mono += 200;
  sockets[0]!.emitMsg({ data: { u: 11, s: 'BTCUSDT', b: '49000', B: '1', a: '49010', A: '1', T: wall } });

  assert.equal(latestMid, '49005');
  assert.ok(crash60 > 150);
  assert.equal(feed.health().connected, true);
  feed.stop();
  assert.equal(feed.health().connected, false);
});
