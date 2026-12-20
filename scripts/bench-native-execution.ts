/** Windows/CI offline replay. Run the same script on the two commits being compared. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { bindAccounts, createHarness, SESSION, settle } from '../test/harness.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';

const command = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });
const timings: number[][] = [];
const ticket = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', quantity: '0.01', slippageBps: 20 };
const h = createHarness({ nativeSpread: true, budgets: { callTimeoutMs: 2000 } });
bindAccounts(h.ex);
const shutdown = new AbortController();
const pause = async (ms: number, signal?: AbortSignal) => {
  const stop = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
  try { await wait(ms, undefined, { signal: stop }); } catch (e) { if (!stop.aborted) throw e; }
};
const loop = h.ex.nativeLoop({ stopped: () => shutdown.signal.aborted, pause });
let lead = 0, hedge = 0, ack = 0;
const place = h.binance.place.bind(h.binance), cover = h.bybit.place.bind(h.bybit);
h.binance.place = async (...args) => {
  lead = performance.now();
  const result = await place(...args);
  ack = performance.now();
  return result;
};
h.bybit.place = (...args) => { hedge = performance.now(); return cover(...args); };
try {
  // The production jobs pass sleeps 1000 ms after a round. Sample 20 equally spaced
  // arrival phases, alternating open and reduce-only close on identical static books.
  for (let i = 0; i < 20; i++) {
    const plan = await h.ex.nativePreview({ ...ticket, action: i % 2 ? 'close' : 'open' }, SESSION);
    await h.ex.tickJobs();
    const done = new AbortController();
    const timer = async () => {
      while (!shutdown.signal.aborted) { await pause(1000, done.signal); if (done.signal.aborted) return; await h.ex.tickJobs(); }
    };
    const pass = timer();
    try {
      await wait(25 + ((i * 7) % 20) * 50);
      lead = hedge = ack = 0;
      const job = h.ex.confirm(command(plan.id), SESSION).job;
      const start = performance.now();
      while (!hedge && performance.now() - start < 5000) await wait(2);
      assert.ok(lead >= start && hedge >= ack && ack >= lead);
      timings.push([lead - start, hedge - ack, hedge - start]);
    } finally { done.abort(); await pass; }
    await h.ex.tickJobs();
    assert.equal(h.ex.nativeState().jobs[0]!.status, 'completed');
    h.advance(1000);
  }
} finally { shutdown.abort(); await loop; h.ex.close(); h.dispose(); }

for (const [index, label] of ['accepted_to_place', 'lead_report_to_hedge', 'accepted_to_hedge'].entries()) {
  const series = timings.map(t => t[index]!).sort((a, b) => a - b);
  console.log(label, { n: series.length, p50_ms: series[9]!.toFixed(2), p95_ms: series[18]!.toFixed(2) });
}

// Synthetic size and prices. The first seven books still clear the threshold,
// the remaining three breach the threshold or individual slippage protection.
let completed = 0, missed = 0, unsafe = 0;
for (const nextBid of ['100.19','100.18','100.17','100.16','100.15','100.14','100.13','99.99','99.98','99.6']) {
  const f = createHarness({ nativeSpread: true });
  try {
    bindAccounts(f.ex);
    const symbol = 'REPLAYUSDT';
    for (const venue of [f.binance, f.bybit]) {
      const long = venue === f.binance;
      venue.listInstrument({ ...venue.instruments.get('BTCUSDT')!, symbol, quantityStep: long ? '1' : '10', minQuantity: long ? '1' : '10', maxQuantity: '1000', maxMarketQuantity: '1000' },
        long ? { bid: '99.99', ask: '100' } : { bid: '100.2', ask: '100.21' });
      venue.setPositionMode(long ? SIM_ACCOUNTS.binance : SIM_ACCOUNTS.bybit, symbol, 'one-way');
    }
    const plan = await f.ex.nativePreview({ ...ticket, symbol, action: 'open', quantity: '0', automation: { timed: {
      totalQuantity: '10', maxQuantity: '10', intervalSec: 1, spreadPercent: '0', maxLegUsdt: '1500',
    } } }, SESSION);
    f.ex.startNative(command(plan.id), SESSION);
    await f.ex.tickNative();
    const job = f.ex.nativeState().jobs[0]!;
    f.bybit.setBook(symbol, { bid: nextBid });
    const result = await settle(f, job.id);
    if (result.status === 'completed') completed++;
    if (Number(nextBid) >= 100 && result.status !== 'completed') missed++;
    if (Number(nextBid) < 100 && f.binance.arrived.place || result.legs[0]!.filledBarrels !== result.legs[1]!.filledBarrels) unsafe++;
  } finally { f.ex.close(); f.dispose(); }
}
console.log('synthetic_replay', { eligible: 7, completed, missed, unsafe });
assert.equal(unsafe, 0);
