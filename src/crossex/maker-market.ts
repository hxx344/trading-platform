// Dedicated CrossEx execution feed. CrossEx [price, qty] is in base units.
// Never borrow a browser book, a native contract multiplier or a delta frame.
import { isRecord } from '../live/http.ts';
import { bookDepth, type Book, type Market, type MarketFeed, type Quote } from './market.ts';
import { isLegacyKoruPair, legacyKoruSymbol, parseSymbolInfo, resolvePair } from './pair.ts';
import { freshHedgeQuote } from './pricing.ts';
import type { LegacyVenue, Plan, Venue } from './types.ts';

const endpoint = 'wss://api.gateio.ws/ws/crossex/public';
const DEFAULT_SYMBOLS = ['GATE_FUTURE_KORU_USDT', 'BINANCE_FUTURE_KORU_USDT', 'OKX_FUTURE_KORU_USDT'];
function channelsFor(symbols: readonly string[]): Map<string, string[]> {
  const unique = [...new Set(symbols)];
  const depth20 = unique.filter(s => !s.startsWith('OKX_'));
  const depth5 = unique.filter(s => s.startsWith('OKX_'));
  const map = new Map<string, string[]>();
  map.set('mark_price', unique);
  if (depth20.length) map.set('order_book_20', depth20);
  if (depth5.length) map.set('order_book_5', depth5);
  return map;
}
export type ExecutionPrices = ReturnType<typeof executionPrices>;
export function executionPrices(
  socket: (url: string) => WebSocket = url => new WebSocket(url),
  symbols: readonly string[] = DEFAULT_SYMBOLS,
) {
  const byChannel = channelsFor(symbols);
  const books = new Map<string, Book>(), marks = new Map<string, { mark: string; markAt: number }>();
  const pushed = new WeakSet<Quote>();
  const listeners = new Set<(event: Venue | 'disconnect') => void>();
  const keyOf = (q: Pick<Quote, 'venue' | 'symbol'>) => q.symbol ?? legacyKoruSymbol(q.venue as LegacyVenue);
  let ws: WebSocket | undefined, heartbeat: ReturnType<typeof setInterval> | undefined;
  let protection: Market | undefined;
  let generation = 0;
  let retry = 0, until = 0, closed = false;
  function emit(event: Venue | 'disconnect') {
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* keep execution feed alive */ }
    }
  }
  function disconnect() {
    const old = ws;
    ws = undefined;
    books.clear();
    marks.clear();
    clearInterval(heartbeat);
    retry = Date.now() + 5000;
    if (old) {
      old.onopen = old.onclose = old.onmessage = old.onerror = null;
      try { old.close(); } catch { /* already disconnected */ }
      if (!closed) emit('disconnect');
    }
  }
  function connect() {
    if (closed || ws || Date.now() < retry) return;
    let current: WebSocket;
    try { current = ws = socket(endpoint); } catch { disconnect(); return; }
    until = Date.now() + 8000;
    heartbeat = setInterval(() => {
      if (Date.now() >= until) return disconnect();
      try { current.send('ping'); } catch { disconnect(); }
    }, 5000);
    current.onclose = current.onerror = () => { if (current === ws) disconnect(); };
    current.onopen = () => {
      if (current !== ws) return;
      try {
        for (const [channel, payload] of byChannel) {
          current.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel, event: 'subscribe', payload }));
        }
      } catch { disconnect(); }
    };
    current.onmessage = event => {
      if (current !== ws) return;
      try {
        if (event.data === 'pong') { until = Date.now() + 15_000; return; }
        if (typeof event.data !== 'string' || event.data.length > 65536) return disconnect();
        const msg: unknown = JSON.parse(event.data);
        if (!isRecord(msg) || msg.error != null || typeof msg.channel !== 'string') return disconnect();
        if (msg.event === 'subscribe') return;
        const row = msg.result;
        if (msg.event !== 'update' || !isRecord(row) || typeof row.s !== 'string' ||
            !byChannel.get(msg.channel)?.includes(row.s)) return disconnect();
        const parsedSym = parseSymbolInfo(row.s);
        if (!parsedSym) return disconnect();
        const venue = parsedSym.venue;
        const mark = msg.channel === 'mark_price';
        const at = mark ? msg.time_ms : row.ts;
        if (typeof at !== 'number' || !Number.isSafeInteger(at) || at > Date.now() + 1000) return disconnect();
        until = Date.now() + 15_000;
        if (mark) {
          if (at < (marks.get(row.s)?.markAt ?? 0)) return;
          if (typeof row.mp !== 'string' || !/^\d{1,18}(?:\.\d{1,24})?$/.test(row.mp) || !(Number(row.mp) > 0)) return disconnect();
          marks.set(row.s, { mark: row.mp, markAt: at });
          emit(venue);
        } else {
          if (at < (books.get(row.s)?.at ?? 0)) return;
          const valid = (side: unknown) => Array.isArray(side) && side.length <= (venue === 'OKX' ? 5 : 20) &&
            side.every(entry => Array.isArray(entry) && entry.length === 2 && entry.every(v => typeof v === 'string'));
          if (!valid(row.b) || !valid(row.a)) return disconnect();
          books.set(row.s, { at, ...bookDepth(row.b, row.a, '1') });
          emit(venue);
        }
      } catch { disconnect(); }
    };
  }
  function quote(q: Quote | undefined, opening: boolean): Quote | undefined {
    if (!q || !q.rule || q.error) return;
    const key = keyOf(q);
    const depth = books.get(key), mark = marks.get(key), now = Date.now();
    if (!depth || !mark || now - depth.at >= 1000 || now - mark.markAt >= 12_000 ||
        now - q.ruleAt >= 30_000 || (opening && (q.capacityError || now - q.capacityAt >= 6000))) return;
    const current = { ...q, ...depth, ...mark, bid: depth.bids[0][0], ask: depth.asks[0][0] };
    pushed.add(current);
    return current;
  }
  function latest(q: Quote, opening: boolean) {
    const live = quote(q, opening);
    if (live && live.at >= q.at) return live;
    if (pushed.has(q)) throw new Error('CrossEx 执行盘口已失效');
    return q;
  }
  connect();
  return {
    close() { closed = true; listeners.clear(); disconnect(); },
    onUpdate(listener: (event: Venue | 'disconnect') => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot(plan: Plan, maxBookAgeMs = 1000): Market | undefined {
      const opening = plan.action === 'open';
      const pair = resolvePair(plan);
      const gate = quote(protection?.gate, opening), short = quote(protection?.short, opening);
      if (!gate || !short || keyOf(gate) !== pair.legA.symbol || keyOf(short) !== pair.legB.symbol) return undefined;
      if (maxBookAgeMs < 1000) {
        const now = Date.now();
        if (now - gate.at >= maxBookAgeMs || now - short.at >= maxBookAgeMs) return undefined;
      }
      return { gate, short };
    },
    needsProtection(plan: Plan): boolean {
      const opening = plan.action === 'open';
      const pair = resolvePair(plan);
      return !protection || keyOf(protection.gate) !== pair.legA.symbol || keyOf(protection.short) !== pair.legB.symbol || [protection.gate, protection.short].some(q =>
        Date.now() - q.ruleAt >= 15_000 || (opening && Date.now() - q.capacityAt >= 2500));
    },
    latest(m: Market, plan: Plan) {
      const opening = plan.action === 'open';
      return { gate: latest(m.gate, opening), short: latest(m.short, opening) };
    },
    guard(...quotes: Quote[]) {
      for (const q of quotes) {
        if (!pushed.has(q)) continue;
        const key = keyOf(q);
        const depth = books.get(key), mark = marks.get(key);
        if (depth?.bids !== q.bids || mark?.mark !== q.mark || Date.now() - q.at >= 1000) {
          throw new Error('CrossEx 执行盘口已变化');
        }
      }
    },
    async read(feed: MarketFeed, plan: Plan, initial = false, forceProtection = false): Promise<Market> {
      const ticket = ++generation;
      connect();
      const opening = plan.action === 'open';
      const pair = resolvePair(plan);
      if (initial) protection = undefined;
      const protectFn = isLegacyKoruPair(pair) && feed.protection
        ? () => feed.protection!(plan.short, opening)
        : feed.protectionPair ? () => feed.protectionPair!(pair, opening) : undefined;
      if (protectFn) {
        if (forceProtection || !protection || keyOf(protection.gate) !== pair.legA.symbol || keyOf(protection.short) !== pair.legB.symbol || [protection.gate, protection.short].some(q =>
          Date.now() - q.ruleAt >= 15_000 || (opening && Date.now() - q.capacityAt >= 2500))) {
          const next = await protectFn().catch(() => undefined);
          if (next && ticket === generation) protection = next;
        }
        const gate = quote(protection?.gate, opening), short = quote(protection?.short, opening);
        if (gate && short && keyOf(gate) === pair.legA.symbol && keyOf(short) === pair.legB.symbol) return { gate, short };
      } else if (!forceProtection) {
        const gate = quote(protection?.gate, opening), short = quote(protection?.short, opening);
        if (gate && short && keyOf(gate) === pair.legA.symbol && keyOf(short) === pair.legB.symbol) return { gate, short };
      }
      const snapshot = (!isLegacyKoruPair(pair) && feed.readPair)
        ? await feed.readPair(pair, true)
        : await feed.read(plan.short, true);
      if (ticket === generation) protection = snapshot;
      return snapshot;
    },
    hedge(plan: Plan) {
      const q = quote(protection?.short, plan.action === 'open');
      return q && freshHedgeQuote(q, plan, Date.now()) ? q : undefined;
    },
    // A filled maker no longer needs Gate depth to hedge. Its live mark
    // and risk tiers still affect the amount reserved for that leg.
    reservation() {
      const gate = protection?.gate;
      const gateKey = gate ? keyOf(gate) : 'GATE_FUTURE_KORU_USDT';
      const mark = marks.get(gateKey);
      const short = quote(protection?.short, true);
      if (!gate?.rule || !mark || !short?.rule || short.venue !== 'BINANCE' ||
          Date.now() - gate.ruleAt >= 30_000 || Date.now() - mark.markAt >= 12_000) return;
      return { gate: { ...gate, ...mark }, short };
    },
  };
}
