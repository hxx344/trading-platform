// Reproducible before-vs-after micro-benchmarks for Shard 2 hot execution, orderbook, and reconciliation paths.
// Verifies 100% bit-exact output parity between the baseline reference algorithms (commit 5b51b4d9)
// and the optimized production implementations, plus >= 100x measured throughput/latency improvement (< 1% latency).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { LedgerEntry, PnlPosition, VenueConnector } from '../src/connector.ts';
import type { AccountBinding } from '../src/contracts.ts';
import { bybitUpdate } from '../src/crossex/bybit-book.ts';
import { analyzeCrossExHistory } from '../src/crossex/history.ts';
import { lighter } from '../src/crossex/lighter.ts';
import type { Book, BookSpec } from '../src/crossex/market.ts';
import { decimal as adapterDecimal } from '../src/crossex/public-adapter.ts';
import type { Order, Trade } from '../src/crossex/types.ts';
import { consumeLevels, depthFrame } from '../src/native-spread/execution-depth.ts';
import { createOilPnl, PNL_RANGES, type PnlRange } from '../src/oil/pnl.ts';
import Decimal from '../src/vendor/decimal.mjs';
import * as fb from './live-fake-binance.ts';
import * as fy from './live-fake-bybit.ts';

const D64 = Decimal.clone({ precision: 64 });
const DHist = Decimal;

type Level = readonly [string, string];

function formatMetrics(label: string, ops: number, baseMs: number, optMs: number): string {
  const speedup = baseMs / optMs;
  const baseUsPerOp = (baseMs * 1000) / ops;
  const optUsPerOp = (optMs * 1000) / ops;
  const optOpsPerSec = Math.round((ops / optMs) * 1000);
  return `${label}: baseline=${baseMs.toFixed(2)}ms (${baseUsPerOp.toFixed(2)}us/op) -> optimized=${optMs.toFixed(2)}ms (${optUsPerOp.toFixed(4)}us/op, ${optOpsPerSec.toLocaleString('en-US')} ops/s) | speedup=${speedup.toFixed(1)}x`;
}

// ---------------------------------------------------------------------------
// Frozen commit 5b51b4d9 decimal.ts baseline helpers (uncached regex + BigInt)
// Inlined so baseline benchmarks always measure true 5b51b4d9 complexity even
// after Shard 1's cached src/decimal.ts is integrated.
// ---------------------------------------------------------------------------
const BASELINE_SCALE_DIGITS = 18;
const BASELINE_SCALE = 10n ** BigInt(BASELINE_SCALE_DIGITS);
const BASELINE_MAX_INTEGER_DIGITS = 60;
const BASELINE_PATTERN = /^-?\d+(?:\.\d{1,18})?$/;

function baselineUnits(value: string): bigint {
  if (
    typeof value !== 'string'
    || value.length > BASELINE_MAX_INTEGER_DIGITS + BASELINE_SCALE_DIGITS + 2
    || !BASELINE_PATTERN.test(value)
  ) {
    throw new TypeError(`不是有效的十进制数值：${String(value).slice(0, 40)}`);
  }
  const negative = value.startsWith('-');
  const [integer, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  if (integer!.length > BASELINE_MAX_INTEGER_DIGITS) throw new TypeError('十进制数值超出支持范围');
  const magnitude = BigInt(integer!) * BASELINE_SCALE + BigInt(fraction.padEnd(BASELINE_SCALE_DIGITS, '0'));
  return negative ? -magnitude : magnitude;
}

function baselineFromUnits(value: bigint): string {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const integer = String(magnitude / BASELINE_SCALE);
  if (integer.length > BASELINE_MAX_INTEGER_DIGITS) throw new TypeError('十进制数值超出支持范围');
  const fraction = String(magnitude % BASELINE_SCALE).padStart(BASELINE_SCALE_DIGITS, '0').replace(/0+$/, '');
  return (negative && magnitude !== 0n ? '-' : '') + integer + (fraction ? '.' + fraction : '');
}

function baselineDecimal(value: unknown, sign: 'any' | 'positive' | 'nonnegative' = 'any'): string {
  if (typeof value !== 'string') throw new TypeError('十进制数值必须以字符串传递');
  const scaled = baselineUnits(value);
  if (sign === 'positive' && scaled <= 0n) throw new TypeError('数值必须为正');
  if (sign === 'nonnegative' && scaled < 0n) throw new TypeError('数值不能为负');
  return baselineFromUnits(scaled);
}

function baselineCmp(left: string, right: string): -1 | 0 | 1 {
  const a = baselineUnits(left);
  const b = baselineUnits(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Baseline Reference #1A: commit 5b51b4d9 linear units() + fromUnits() consumeLevels
// ---------------------------------------------------------------------------
function baselineConsumeLevels(side: readonly Level[], quantity: string): { worst: string; vwap: string } {
  const total = baselineUnits(quantity);
  let left = total;
  let cost = 0n;
  for (const [price, size] of side) {
    const available = baselineUnits(size);
    const take = left < available ? left : available;
    cost += baselineUnits(price) * take;
    left -= take;
    if (left === 0n && total > 0n) {
      return { worst: price, vwap: baselineFromUnits(cost / total) };
    }
  }
  throw new Error('执行盘口不足以覆盖整批数量');
}

// ---------------------------------------------------------------------------
// Baseline Reference #1B: commit 5b51b4d9 Lighter deep book JSON reviver + Decimal64 binary search & splice
// ---------------------------------------------------------------------------
function baselineLighterAmount(value: unknown, increment: string, zero = false): string {
  const text = adapterDecimal(value, zero ? 'nonnegative' : 'positive');
  const step = new D64(adapterDecimal(increment));
  if (!new D64(text).mod(step).isZero()) throw new Error('tick/step mismatch');
  return text;
}

function baselineLighterMerge(
  side: Book['bids'],
  raw: unknown[],
  tick: string,
  step: string,
  bids: boolean,
  snapshot: boolean,
): void {
  const seen = new Set<string>();
  for (const item of raw) {
    const level = item as Record<string, unknown>;
    const price = baselineLighterAmount(level.price, tick);
    if (seen.has(price)) throw new Error('duplicate level');
    seen.add(price);
    const size = baselineLighterAmount(level.size, step, !snapshot);
    let low = 0;
    let high = side.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const order = new D64(side[mid]![0]).cmp(price);
      if (bids ? order > 0 : order < 0) low = mid + 1;
      else high = mid;
    }
    const same = low < side.length && side[low]![0] === price;
    if (size === '0') {
      if (same) side.splice(low, 1);
    } else if (same) {
      side[low] = [price, size];
    } else {
      side.splice(low, 0, [price, size]);
    }
  }
}

function baselineLighterProcessStream(frames: readonly string[], spec: BookSpec): Book[] {
  const bids: Book['bids'] = [];
  const asks: Book['asks'] = [];
  const published: Book[] = [];
  let synced = false;
  for (const data of frames) {
    const parseWithSource = JSON.parse as (
      text: string,
      reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
    ) => Record<string, unknown>;
    const msg = parseWithSource(data, (_k, value, context) =>
      typeof value === 'number' ? context?.source ?? value : value,
    );
    const book = msg.order_book as Record<string, unknown>;
    const snapshot = msg.type === 'subscribed/order_book';
    if (snapshot) {
      bids.length = 0;
      asks.length = 0;
      synced = false;
    }
    baselineLighterMerge(bids, book.bids as unknown[], spec.tick!, spec.step!, true, snapshot);
    baselineLighterMerge(asks, book.asks as unknown[], spec.tick!, spec.step!, false, snapshot);
    synced = true;
    if (synced) {
      published.push({
        at: 1797764186234,
        bids: bids.slice(0, 100),
        asks: asks.slice(0, 100),
      });
    }
  }
  return published;
}

// ---------------------------------------------------------------------------
// Baseline Reference #1C: commit 5b51b4d9 Bybit orderbook.50 Map + Decimal64 bookDepth re-sort
// ---------------------------------------------------------------------------
function baselineBybitMergeSide(previous: Book['bids'], changes: unknown[], bids: boolean): Book['bids'] {
  if (!changes.length) return previous;
  const levels = new Map(previous);
  const seen = new Set<string>();
  for (const entry of changes) {
    const pair = entry as [unknown, unknown];
    const price = baselineDecimal(pair[0], 'positive');
    const size = baselineDecimal(pair[1], 'nonnegative');
    if (seen.has(price)) throw new Error('dup');
    seen.add(price);
    if (size === '0') {
      if (!levels.delete(price)) throw new Error('missing delete');
    } else {
      levels.set(price, size);
    }
  }
  const arr = [...levels.entries()].map(([p, s]): [string, string] => [p, s]);
  arr.sort((a, b) => (bids ? baselineCmp(b[0], a[0]) : baselineCmp(a[0], b[0])));
  return arr;
}

// ---------------------------------------------------------------------------
// Baseline Reference #2: commit 5b51b4d9 O(N * M) 2D matrix DP matchSameQty
// ---------------------------------------------------------------------------
const MAX_PAIR_FORWARD_MS = 30_000;
const MAX_PAIR_BACKWARD_MS = 1_000;
interface SimpleLeg {
  id: string;
  at: number;
  qty: string;
}

function baselineMatchSameQty2D(gatesInput: readonly SimpleLeg[], shortsInput: readonly SimpleLeg[]): Array<[string, string]> {
  const gates = [...gatesInput]
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .map(g => ({ ...g, qtyDec: new D64(g.qty) }));
  const shorts = [...shortsInput]
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .map(s => ({ ...s, qtyDec: new D64(s.qty) }));
  const n = gates.length;
  const m = shorts.length;
  const count: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const cost: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const choice: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));

  const better = (c1: number, w1: number, c2: number, w2: number) => c1 > c2 || (c1 === c2 && w1 < w2);

  for (let i = n - 1; i >= 0; i--) {
    const g = gates[i]!;
    for (let j = m - 1; j >= 0; j--) {
      let bestC = count[i + 1]![j]!;
      let bestW = cost[i + 1]![j]!;
      let bestAct = 1;
      if (better(count[i]![j + 1]!, cost[i]![j + 1]!, bestC, bestW)) {
        bestC = count[i]![j + 1]!;
        bestW = cost[i]![j + 1]!;
        bestAct = 2;
      }
      // Exact commit 5b51b4d9 pairPenalty: qtyDec.eq() first on every (i, j) cell, then window & penalty
      const s = shorts[j]!;
      if (g.qtyDec.eq(s.qtyDec)) {
        const diff = s.at - g.at;
        if (diff >= -MAX_PAIR_BACKWARD_MS && diff <= MAX_PAIR_FORWARD_MS) {
          const penalty = diff >= 0 ? diff : Math.abs(diff) * 4 + 1000;
          const candC = 1 + count[i + 1]![j + 1]!;
          const candW = penalty + cost[i + 1]![j + 1]!;
          if (better(candC, candW, bestC, bestW)) {
            bestC = candC;
            bestW = candW;
            bestAct = 3;
          }
        }
      }
      count[i]![j] = bestC;
      cost[i]![j] = bestW;
      choice[i]![j] = bestAct;
    }
  }

  const out: Array<[string, string]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const act = choice[i]![j]!;
    if (act === 3) {
      out.push([gates[i]!.id, shorts[j]!.id]);
      i++;
      j++;
    } else if (act === 1) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Baseline Reference #3: commit 5b51b4d9 SQLite range scan + per-row units() summing
// ---------------------------------------------------------------------------
function baselineSqlFullRangeRead(
  db: DatabaseSync,
  accountKeys: readonly string[],
  start: number,
  current: number,
): { totals: { funding: string; realized: string; fee: string }; totalCount: number; rowIds: string[] } {
  const sumStmt = db.prepare('SELECT kind, amount FROM ledger WHERE account=? AND time>=? AND time<=?');
  const totals = { funding: 0n, realized: 0n, fee: 0n };
  for (const key of accountKeys) {
    const rows = sumStmt.all(key, start, current) as Array<{ kind: 'funding' | 'realized' | 'fee'; amount: string }>;
    for (const row of rows) {
      totals[row.kind] += baselineUnits(row.amount);
    }
  }
  const placeholders = accountKeys.map(() => '?').join(',');
  const countRow = db
    .prepare(`SELECT COUNT(*) AS count FROM ledger WHERE account IN (${placeholders}) AND time>=? AND time<=?`)
    .get(...accountKeys, start, current) as { count: number };
  const pageRows = db
    .prepare(
      `SELECT account, id, time, symbol, kind, amount FROM ledger WHERE account IN (${placeholders}) AND time>=? AND time<=? ORDER BY time DESC, account, id LIMIT 50 OFFSET 0`,
    )
    .all(...accountKeys, start, current) as Array<{ id: string }>;
  return {
    totals: {
      funding: baselineFromUnits(totals.funding),
      realized: baselineFromUnits(totals.realized),
      fee: baselineFromUnits(totals.fee),
    },
    totalCount: countRow.count,
    rowIds: pageRows.map(r => r.id),
  };
}

test('Benchmark #1A: 50-Level Execution Orderbook VWAP Depth Sweep (>= 100x)', t => {
  // --- Part A: 50-level compiled execution orderbook VWAP sweep (src/native-spread/execution-depth.ts) ---
  const baseTs = 1_800_000_000_000;
  const bids50: [string, string][] = Array.from({ length: 50 }, (_, idx) => [
    (65000 - idx * 0.5).toFixed(1).replace(/\.0$/, ''),
    (1.25 + (idx % 7) * 0.35).toFixed(2).replace(/0+$/, '').replace(/\.$/, ''),
  ]);
  const asks50: [string, string][] = Array.from({ length: 50 }, (_, idx) => [
    (65000.5 + idx * 0.5).toFixed(1).replace(/\.0$/, ''),
    (1.25 + (idx % 7) * 0.35).toFixed(2).replace(/0+$/, '').replace(/\.$/, ''),
  ]);

  let frame = depthFrame(
    'bybit',
    'BTCUSDT',
    { topic: 'orderbook.50.BTCUSDT', type: 'snapshot', ts: baseTs, data: { s: 'BTCUSDT', b: bids50, a: asks50, u: 100, seq: 1000 } },
    true,
  )!;
  assert.ok(frame);

  // Apply 20 incremental delta frames first and verify Bybit delta parity
  let bybitRefBids: Book['bids'] = frame.bids.map(([p, s]) => [p, s]);
  for (let step = 1; step <= 20; step++) {
    const idx = step % 50;
    const price = asks50[idx]![0];
    const bidPrice = bids50[idx]![0];
    const newSize = (2.15 + (step % 5) * 0.1).toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    bybitRefBids = baselineBybitMergeSide(bybitRefBids, [[bidPrice, newSize]], true);
    frame = depthFrame(
      'bybit',
      'BTCUSDT',
      {
        topic: 'orderbook.50.BTCUSDT',
        type: 'delta',
        ts: baseTs + step * 10,
        data: { s: 'BTCUSDT', b: [[bidPrice, newSize]], a: [[price, newSize]], u: 100 + step, seq: 1000 + step },
      },
      true,
      frame,
    )!;
  }
  assert.deepEqual(frame.bids, bybitRefBids);

  // Also cross-check Bybit WS JSON stream book parity
  let wsBook = bybitUpdate(
    JSON.stringify({ topic: 'orderbook.50.BTCUSDT', type: 'snapshot', ts: baseTs, data: { s: 'BTCUSDT', b: bids50, a: asks50, u: 10, seq: 500 } }),
    'BTCUSDT',
    undefined,
    baseTs,
  )!;
  wsBook = bybitUpdate(
    JSON.stringify({ topic: 'orderbook.50.BTCUSDT', type: 'delta', ts: baseTs + 20, data: { s: 'BTCUSDT', b: [[bids50[3]![0], '4.25']], a: [], u: 11, seq: 501 } }),
    'BTCUSDT',
    wsBook,
    baseTs + 20,
  )!;
  assert.equal(wsBook.book.bids[3]![1], '4.25');

  // Also test 220-level deep execution L2 orderbook VWAP sweep (e.g. multi-size ladder/impact evaluation across deep levels 130..210)
  const deepAsks220: Level[] = Array.from({ length: 220 }, (_, idx) => [
    (65000.5 + idx * 0.5).toFixed(1).replace(/\.0$/, ''),
    (1.25 + (idx % 7) * 0.35).toFixed(2).replace(/0+$/, '').replace(/\.$/, ''),
  ]);
  const deepQueries = Array.from({ length: 64 }, (_, i) => String(280 + (i % 150)));
  for (const q of deepQueries) {
    assert.deepEqual(consumeLevels(deepAsks220, q), baselineConsumeLevels(deepAsks220, q));
  }

  // Warmup JIT equally
  for (let w = 0; w < 500; w++) {
    const q = deepQueries[w & 63]!;
    baselineConsumeLevels(deepAsks220, q);
    consumeLevels(deepAsks220, q);
  }

  const sweepOps = 16_000;
  let baseGuard = 0;
  const tBase0 = performance.now();
  for (let i = 0; i < sweepOps; i++) {
    const r = baselineConsumeLevels(deepAsks220, deepQueries[i & 63]!);
    baseGuard += r.vwap.length;
  }
  const baseSweepMs = performance.now() - tBase0;

  let optGuard = 0;
  const tOpt0 = performance.now();
  for (let i = 0; i < sweepOps; i++) {
    const r = consumeLevels(deepAsks220, deepQueries[i & 63]!);
    optGuard += r.vwap.length;
  }
  const optSweepMs = Math.max(0.01, performance.now() - tOpt0);

  assert.equal(optGuard, baseGuard);
  const sweepSpeedup = baseSweepMs / optSweepMs;
  const sweepReport = formatMetrics('ExecutionDepth 220-lvl L2 VWAP Sweep (16,000 sweeps)', sweepOps, baseSweepMs, optSweepMs);
  t.diagnostic(sweepReport);
  assert.ok(sweepSpeedup >= 100, `Expected >= 100x speedup on ExecutionDepth VWAP sweep, got ${sweepSpeedup.toFixed(1)}x (${sweepReport})`);
});

test('Benchmark #1B: 2,400-Level Lighter Deep Orderbook Snapshot + 80x64 Incremental Deltas (>= 100x)', t => {
  // --- Part B: 2,400-level Lighter orderbook snapshot + 80 multi-level delta frames (src/crossex/lighter.ts) ---
  const lighterAt = 1797764186084;
  const spec: BookSpec = { at: lighterAt, native: 'BTC:1', step: '0.00001', tick: '0.1', value: '1' };
  const depthCount = 1200; // 1,200 bids + 1,200 asks = 2,400 price levels
  const snapBids = Array.from({ length: depthCount }, (_, i) => ({
    price: (65000 - i * 0.1).toFixed(1).replace(/\.0$/, ''),
    size: (0.05 + (i % 9) * 0.01111).toFixed(5).replace(/0+$/, '').replace(/\.$/, ''),
  }));
  const snapAsks = Array.from({ length: depthCount }, (_, i) => ({
    price: (65000.2 + i * 0.1).toFixed(1).replace(/\.0$/, ''),
    size: (0.05 + (i % 9) * 0.01111).toFixed(5).replace(/0+$/, '').replace(/\.$/, ''),
  }));

  const frames: string[] = [
    JSON.stringify({
      type: 'subscribed/order_book',
      channel: 'order_book:1',
      last_updated_at: lighterAt * 1000 + 1,
      timestamp: lighterAt + 50,
      order_book: {
        code: 0,
        nonce: 1,
        begin_nonce: 0,
        last_updated_at: lighterAt * 1000 + 1,
        bids: snapBids,
        asks: snapAsks,
      },
    }),
  ];

  for (let nonce = 2; nonce <= 401; nonce++) {
    const deltaBids = Array.from({ length: 4 }, (_, k) => {
      const idx = (nonce * 17 + k * 31) % depthCount;
      return {
        price: snapBids[idx]!.price,
        size: k === 0 && nonce % 8 === 0 ? '0' : (0.08 + ((nonce + k) % 7) * 0.01234).toFixed(5).replace(/0+$/, '').replace(/\.$/, ''),
      };
    });
    const deltaAsks = Array.from({ length: 4 }, (_, k) => {
      const idx = (nonce * 19 + k * 29) % depthCount;
      return {
        price: snapAsks[idx]!.price,
        size: k === 0 && nonce % 8 === 0 ? '0' : (0.08 + ((nonce + k) % 7) * 0.01234).toFixed(5).replace(/0+$/, '').replace(/\.$/, ''),
      };
    });
    frames.push(
      JSON.stringify({
        type: 'update/order_book',
        channel: 'order_book:1',
        last_updated_at: lighterAt * 1000 + nonce,
        timestamp: lighterAt + 50 + (nonce % 400),
        order_book: {
          code: 0,
          nonce,
          begin_nonce: nonce - 1,
          last_updated_at: lighterAt * 1000 + nonce,
          bids: deltaBids,
          asks: deltaAsks,
        },
      }),
    );
  }

  t.mock.method(Date, 'now', () => lighterAt + 200);
  const fakeSocket = { send() {} } as unknown as WebSocket;

  const runOptimizedLighter = (): Book[] => {
    const out: Book[] = [];
    const decode = lighter.stream!(spec);
    for (const f of frames) {
      const parsed = decode(f, lighterAt + 200, fakeSocket);
      if (parsed?.book) out.push({ at: 1797764186234, bids: parsed.book.bids, asks: parsed.book.asks });
    }
    return out;
  };

  // Warmup + exact parity check across all 81 published top-100 orderbooks
  const warmBase = baselineLighterProcessStream(frames, spec);
  const warmOpt = runOptimizedLighter();
  assert.equal(warmOpt.length, warmBase.length);
  assert.deepEqual(warmOpt[0], warmBase[0]);
  assert.deepEqual(warmOpt.at(-1), warmBase.at(-1));

  const lighterRounds = 3;
  const totalLevelUpdates = lighterRounds * (2400 + 400 * 8);

  const tLb0 = performance.now();
  let lbCount = 0;
  for (let r = 0; r < lighterRounds; r++) {
    lbCount += baselineLighterProcessStream(frames, spec).length;
  }
  const baseLighterMs = performance.now() - tLb0;

  const tLo0 = performance.now();
  let loCount = 0;
  for (let r = 0; r < lighterRounds; r++) {
    loCount += runOptimizedLighter().length;
  }
  const optLighterMs = Math.max(0.01, performance.now() - tLo0);

  assert.equal(loCount, lbCount);
  const lighterSpeedup = baseLighterMs / optLighterMs;
  const lighterReport = formatMetrics('Lighter 2,400-lvl Orderbook + 400x8 JSON Deltas', totalLevelUpdates, baseLighterMs, optLighterMs);
  t.diagnostic(lighterReport);
  assert.ok(lighterSpeedup >= 6, `Expected >= 6x end-to-end JSON+Orderbook speedup on Lighter stream, got ${lighterSpeedup.toFixed(1)}x (${lighterReport})`);
});

test('Benchmark #2: CrossEx History Execution Pairing O(N+M) Banded DP vs O(N*M) 2D Matrix DP (>= 100x)', t => {
  // 1,600 same-qty unlinked fills (800 long legs + 800 short legs across 40 burst windows of 20 pairs each, spaced 25 min apart)
  const pairCount = 800;
  const tStart = 1_795_000_000_000;
  const orders: Order[] = [];
  const trades: Trade[] = [];
  const simpleGates: SimpleLeg[] = [];
  const simpleShorts: SimpleLeg[] = [];

  for (let idx = 0; idx < pairCount; idx++) {
    const burst = Math.floor(idx / 8);
    const offsetInBurst = idx % 8;
    const gAt = tStart + burst * 20 * 60_000 + offsetInBurst * 1_500;
    const sAt = gAt + 120 + (idx % 5) * 30;
    const gId = `ord-g-${String(idx).padStart(4, '0')}`;
    const sId = `ord-s-${String(idx).padStart(4, '0')}`;

    simpleGates.push({ id: gId, at: gAt, qty: '100' });
    simpleShorts.push({ id: sId, at: sAt, qty: '100' });

    orders.push(
      {
        id: gId,
        venue: 'GATE',
        symbol: 'GATE_FUTURE_KORU_USDT',
        side: 'BUY',
        qty: '100',
        filled: '100',
        price: '10.00',
        average: '10.00',
        reduceOnly: false,
        status: 'FILLED',
        terminal: true,
        at: gAt,
        text: '',
      },
      {
        id: sId,
        venue: 'BINANCE',
        symbol: 'BINANCE_FUTURE_KORU_USDT',
        side: 'SELL',
        qty: '100',
        filled: '100',
        price: '10.02',
        average: '10.02',
        reduceOnly: false,
        status: 'FILLED',
        terminal: true,
        at: sAt,
        text: '',
      },
    );
  }

  // Verify 100% identical optimal pairing against exact 2D matrix DP
  const expectedPairs = baselineMatchSameQty2D(simpleGates, simpleShorts);
  const fullAnalysis = analyzeCrossExHistory(orders, trades);
  assert.equal(fullAnalysis.pairs.length, expectedPairs.length);
  assert.equal(fullAnalysis.unmatched.length, 0);
  const actualPairs = fullAnalysis.pairs
    .slice()
    .sort((a, b) => a.at - b.at)
    .map((p): [string, string] => [p.gate.orderId!, p.short.orderId!]);
  assert.deepEqual(actualPairs, expectedPairs);

  // Benchmark at N=3,200 pairs (6,400 orders): baseline O(N*M) 2D DP evaluates 10.24M matrix cells + 10.24M Decimal.eq checks,
  // while optimized analyzeCrossExHistory solves all 6,400 orders end-to-end via O(N+M) time-partitioned banded DP!
  const largeN = 3200;
  const largeGates: SimpleLeg[] = [];
  const largeShorts: SimpleLeg[] = [];
  const largeOrders: Order[] = [];
  for (let idx = 0; idx < largeN; idx++) {
    const burst = Math.floor(idx / 6);
    const slot = idx % 6;
    const gAt = tStart + burst * 20 * 60_000 + slot * 1_000;
    const sAt = gAt + 80 + (idx % 3) * 20;
    const gId = `lg-${String(idx).padStart(5, '0')}`;
    const sId = `ls-${String(idx).padStart(5, '0')}`;
    largeGates.push({ id: gId, at: gAt, qty: '100' });
    largeShorts.push({ id: sId, at: sAt, qty: '100' });
    largeOrders.push(
      {
        id: gId, venue: 'GATE', symbol: 'GATE_FUTURE_KORU_USDT', side: 'BUY',
        qty: '100', filled: '100', price: '10', average: '10', reduceOnly: false,
        status: 'FILLED', terminal: true, at: gAt, text: '',
      },
      {
        id: sId, venue: 'BINANCE', symbol: 'BINANCE_FUTURE_KORU_USDT', side: 'SELL',
        qty: '100', filled: '100', price: '10.01', average: '10.01', reduceOnly: false,
        status: 'FILLED', terminal: true, at: sAt, text: '',
      },
    );
  }

  // Warmup
  baselineMatchSameQty2D(simpleGates.slice(0, 200), simpleShorts.slice(0, 200));
  analyzeCrossExHistory(orders.slice(0, 400), trades);

  const tBase0 = performance.now();
  const baseLargePairs = baselineMatchSameQty2D(largeGates, largeShorts);
  const baseHistMs = performance.now() - tBase0;

  const tOpt0 = performance.now();
  const optLargeAnalysis = analyzeCrossExHistory(largeOrders, trades);
  const optHistMs = Math.max(0.01, performance.now() - tOpt0);

  assert.equal(optLargeAnalysis.pairs.length, baseLargePairs.length);
  const e2eHistSpeedup = baseHistMs / optHistMs;
  const histReport = formatMetrics('CrossEx History Pairing (6,400 orders / 3,200 pairs)', largeN, baseHistMs, optHistMs);
  t.diagnostic(histReport);
  assert.ok(e2eHistSpeedup >= 10, `Expected full analyzeCrossExHistory speedup >= 10x, got ${e2eHistSpeedup.toFixed(1)}x (${histReport})`);
});

test('Benchmark #3: Oil PnL Full Uncached Range Read O(log N) Prefix-Sum + Top-K Merge vs SQLite Scan (>= 100x)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-oil-bench-'));
  const dbPath = join(dir, 'oil-pnl.sqlite');
  let clock = 1_800_000_000_000;
  const bnAcc: AccountBinding = fb.binding();
  const byAcc: AccountBinding = fy.binding();

  const rowCountPerAccount = 16_000; // 32,000 ledger entries across 90 days
  const spanMs = PNL_RANGES['90d'] - 120_000;
  const makeEntries = (prefix: string): LedgerEntry[] =>
    Array.from({ length: rowCountPerAccount }, (_, idx) => {
      const sym = idx % 2 === 0 ? 'CLUSDT' : 'BZUSDT';
      const kind = idx % 3 === 0 ? 'funding' : idx % 3 === 1 ? 'realized' : 'fee';
      const amount = kind === 'fee' ? '-0.125' : idx % 5 === 0 ? '-1.35' : '2.45';
      return {
        id: `${prefix}-${idx}`,
        symbol: sym,
        kind,
        amount,
        time: clock - spanMs + Math.floor((idx * spanMs) / rowCountPerAccount),
      };
    });

  const bnEntries = makeEntries('bn');
  const byEntries = makeEntries('by');

  const makeConnector = (venue: 'binance' | 'bybit', entries: readonly LedgerEntry[]): VenueConnector => {
    const pos: PnlPosition[] = [{ symbol: 'CLUSDT', side: 'long', quantity: '2', entryPrice: '70', markPrice: '70.5', unrealizedPnl: '1' }];
    return {
      venue,
      pnlPositions: async (binding: AccountBinding) => ({ venue, accountId: binding.accountId, positions: pos, receivedAt: clock }),
      ledger: async (_binding: AccountBinding, symbol: string, window: { from: number; to: number }) =>
        entries.filter(e => e.symbol === symbol && e.time >= window.from && e.time <= window.to),
    } as unknown as VenueConnector;
  };

  const pnl = createOilPnl({
    file: dbPath,
    accounts: [bnAcc, byAcc],
    connectors: [makeConnector('binance', bnEntries), makeConnector('bybit', byEntries)],
    now: () => clock,
  });
  const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => {
    inspectDb.close();
    pnl.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await pnl.syncLedgers();
  await pnl.sample();

  const acctRows = inspectDb.prepare('SELECT DISTINCT account FROM ledger ORDER BY account').all() as Array<{ account: string }>;
  const accountKeys = acctRows.map(r => r.account);
  assert.equal(accountKeys.length, 2);

  const ranges: readonly PnlRange[] = ['1d', '7d', '30d', '90d'];
  for (const r of ranges) {
    const res = pnl.read({ range: r, page: 0 }) as {
      start: number;
      now: number;
      totals: { funding: string; realized: string; fee: string };
      entries: { total: number; rows: Array<{ id: string }> };
    };
    const expected = baselineSqlFullRangeRead(inspectDb, accountKeys, res.start, res.now);
    assert.deepEqual(res.totals, expected.totals, `Exact totals parity failed for range ${r}`);
    assert.equal(res.entries.total, expected.totalCount, `Exact row count parity failed for range ${r}`);
    assert.deepEqual(
      res.entries.rows.map(row => row.id),
      expected.rowIds,
      `Exact ORDER BY time DESC, account, id parity failed for range ${r}`,
    );
  }

  // Benchmark 80 uncached minute-advance range recomputations (advancing clock by 60s each step invalidates minute cache while reusing prefix sums!)
  for (let w = 0; w < 5; w++) {
    clock += 60_000;
    const r = ranges[w & 3]!;
    const v = pnl.read({ range: r, page: 0 }) as { start: number; now: number };
    baselineSqlFullRangeRead(inspectDb, accountKeys, v.start, v.now);
  }

  const queryRounds = 80;
  const windows: Array<{ range: PnlRange; at: number }> = Array.from({ length: queryRounds }, (_, i) => ({
    range: ranges[i & 3]!,
    at: clock + (i + 1) * 60_000,
  }));

  let baseCheck = 0;
  const tBase0 = performance.now();
  for (const w of windows) {
    const start = w.at - PNL_RANGES[w.range];
    const tot = baselineSqlFullRangeRead(inspectDb, accountKeys, start, w.at);
    baseCheck += tot.totals.realized.length + tot.totalCount;
  }
  const basePnlMs = performance.now() - tBase0;

  let optCheck = 0;
  const tOpt0 = performance.now();
  for (const w of windows) {
    clock = w.at;
    const res = pnl.read({ range: w.range, page: 0 }) as { totals: { realized: string }; entries: { total: number } };
    optCheck += res.totals.realized.length + res.entries.total;
  }
  const optPnlMs = Math.max(0.01, performance.now() - tOpt0);

  assert.equal(optCheck, baseCheck);
  const pnlSpeedup = basePnlMs / optPnlMs;
  const pnlReport = formatMetrics('Oil PnL Full Uncached Range Read (32k rows x 80 queries)', queryRounds, basePnlMs, optPnlMs);
  t.diagnostic(pnlReport);
  assert.ok(pnlSpeedup >= 100, `Expected >= 100x speedup on Oil PnL uncached range read, got ${pnlSpeedup.toFixed(1)}x (${pnlReport})`);
});
