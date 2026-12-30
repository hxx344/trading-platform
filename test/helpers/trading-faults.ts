import type { Harness } from '../harness.ts';

// Deliberately inject at the exchange, feed or persistence boundary. Never stub the executor's decision.
export const tradingFaults = {
  timeout(h: Harness) { h.binance.inject({ operation: 'place', mode: 'hang-after-apply' }); },
  lateVisibility(h: Harness, times = 1) { h.binance.inject({ operation: 'query', mode: 'not-found', times }); },
  failedHedge(h: Harness) { h.bybit.inject({ operation: 'place', mode: 'reject' }); },
  ageBook(h: Harness) { h.bybit.setBook('CLUSDT', { ageMs: 10_001 }); },
  fillBeforeCancel(h: Harness, jobId: string, amount: string) {
    h.binance.fillResting(h.ex.jobView(jobId).legs[0].operation!.clientOrderId, amount);
  },
  takeover(h: Harness) { h.clock.now += 61_000; return h.restart().acquire(); },
  interruptSending(h: Harness) {
    h.store.db.exec(`CREATE TEMP TRIGGER interrupt_mark_sending BEFORE UPDATE ON operations
      WHEN NEW.state='sending' BEGIN SELECT RAISE(ABORT, '模拟发送标记写入失败'); END;`);
  },
  bybitFrame(type: string, u: number, ts: number, b: string[][], a: string[][], seq = u * 27) {
    return JSON.stringify({ topic: 'orderbook.50.BTWUSDT', type, ts, data: { s: 'BTWUSDT', u, seq, b, a } });
  },
};
