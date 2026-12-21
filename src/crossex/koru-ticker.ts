import { isRecord } from '../live/http.ts';
import Decimal from '../vendor/decimal.mjs';
import { usesQueuePricing, type Plan } from './types.ts';

// 只否决不利挂价，不提供可交易深度和对冲价。
const KORU_TICKER_URL = 'wss://fstream.binance.com/public/ws/koruusdt@bookTicker';
const D = Decimal.clone({ precision: 120 });
const ttl = 500;
const value = (v: unknown): v is string =>
  typeof v === 'string' && /^\d{1,18}(?:\.\d{1,18})?$/.test(v) && Number(v) > 0;
const stamp = (v: unknown, now: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > now - ttl && v <= now + 100;

export function koruTicker(socket: (url: string) => WebSocket, notify: () => void) {
  let current: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last: { at: number; bid: string; ask: string } | undefined;
  let seq = 0, latestAt = 0, closed = false;

  function reset() {
    clearTimeout(timer);
    const old = current;
    current = last = undefined;
    if (old) {
      old.onmessage = old.onerror = old.onclose = null;
      try { old.close(); } catch { /* already disconnected */ }
    }
    if (!closed) timer = setTimeout(start, 5000);
  }
  function start() {
    if (closed || current) return;
    clearTimeout(timer);
    let ws: WebSocket;
    try { ws = current = socket(KORU_TICKER_URL); } catch { reset(); return; }
    timer = setTimeout(reset, 30_000);
    ws.onclose = ws.onerror = () => { if (ws === current) reset(); };
    ws.onmessage = ({ data }) => {
      if (ws !== current || typeof data !== 'string' || data.length > 2048) return;
      let f: unknown;
      try { f = JSON.parse(data); } catch { return; }
      const now = Date.now();
      if (!isRecord(f) || f.e !== 'bookTicker' || f.s !== 'KORUUSDT' ||
          typeof f.u !== 'number' || !Number.isSafeInteger(f.u) || f.u <= seq ||
          !stamp(f.T, now) || !stamp(f.E, now) || f.T < latestAt || f.E < f.T ||
          !value(f.b) || !value(f.a) || !value(f.B) || !value(f.A) || new Decimal(f.b).gte(f.a)) return;
      clearTimeout(timer);
      timer = setTimeout(reset, 30_000);
      seq = f.u;
      latestAt = f.T;
      last = { at: f.T, bid: f.b, ask: f.a };
      notify();
    };
  }
  return {
    ensure() { if (!current && !timer) start(); },
    close() { closed = true; reset(); },
    adverseAt(plan: Plan, price: string, depthAt: number): number | undefined {
      if (!last || !usesQueuePricing(plan) || !stamp(last.at, Date.now()) || last.at < depthAt) return;
      const ratio = new D(plan.spreadBps).div(10000).plus(1);
      const adverse = plan.action === 'open'
        ? new D(price).times(ratio).gt(last.bid)
        : new D(last.ask).times(ratio).gt(price);
      return adverse ? last.at : undefined;
    },
  };
}
