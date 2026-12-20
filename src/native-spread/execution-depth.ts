import { checkQuoteFresh, parseQuote, reject, type OrderSide, type Quote, type Venue } from '../contracts.ts';
import { cmp, decimal, fromUnits, units } from '../decimal.ts';
import { exchange, type FetchLike } from '../live/http.ts';
import { isNativeSymbol } from '../live/native-symbol-rules.ts';
import { list, millis, record } from '../live/values.ts';

type Source = 'binance' | 'bybit';
type Level = readonly [string, string];
interface Stamp { seq: number; at: number }
interface Frame extends Stamp { bids: Level[]; asks: Level[]; update: number; bidAt: number; askAt: number }
interface Stream {
  key: string; socket?: WebSocket; frame?: Frame; quote?: Quote; latest?: Quote; invalidations: number;
  floor?: Stamp & { withdrawn: boolean };
  touched: number; opened: number; retryAt: number; generation: number; lastPing: number;
}
const MAX_AGE = 1_000;
function invalid(): never { return reject('quote_incomplete', '执行深度不完整，等待新快照', 409); }
function sequence(value: unknown): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : invalid();
}

function levels(raw: unknown, bids: boolean, previous?: Level[]): Level[] {
  const side = new Map(previous), changed = new Set<string>();
  let last: string | undefined;
  for (const entry of list(raw, '深度', previous ? 100 : 50)) {
    if (!Array.isArray(entry) || entry.length !== 2) invalid();
    const price = decimal(entry[0], 'positive'), size = decimal(entry[1], previous ? 'nonnegative' : 'positive');
    if (changed.has(price) || (!previous && last && (bids ? cmp(price, last) >= 0 : cmp(price, last) <= 0))) invalid();
    changed.add(price);
    last = price;
    if (size !== '0') side.set(price, size);
    else if (!side.delete(price)) invalid();
  }
  if (!side.size || side.size > 50) invalid();
  return previous ? [...side].sort(([a], [b]) => bids ? cmp(b, a) : cmp(a, b)) : [...side];
}

/** One connection owns each incremental book. REST never seeds or patches it. */
export function depthFrame(venue: Source, symbol: string, raw: unknown, ws: boolean, previous?: Frame, identified?: (stamp: Stamp) => void): Frame | null {
  const msg = record(raw, '执行盘口');
  const bn = venue === 'binance';
  if (!bn && ws && !msg.topic && (msg.op === 'pong' || msg.op === 'ping' || msg.op === 'subscribe') && msg.success !== false) return null;
  if (!bn && (ws ? msg.topic !== 'orderbook.50.' + symbol : msg.retCode !== 0)) invalid();
  const data = bn ? msg : record(ws ? msg.data : msg.result, 'Bybit 深度');
  if ((!bn || ws) && data.s !== symbol) invalid();
  if (ws && (bn ? data.e !== 'depthUpdate' : msg.type !== 'snapshot' && msg.type !== 'delta')) invalid();
  const delta = ws && !bn && msg.type === 'delta';
  const at = millis(bn ? data.E ?? data.T : ws ? msg.ts : data.ts, '深度时间');
  const update = sequence(bn && !ws ? data.lastUpdateId : data.u);
  const seq = bn ? update : sequence(data.seq);
  identified?.({ at, seq });
  if (previous && (at < previous.at || seq <= previous.seq || update <= previous.update)) invalid();
  if (delta && (!previous || update !== previous.update + 1 || update === 1)) invalid();
  const bids = levels(bn && !ws ? data.bids : data.b, true, delta ? previous?.bids : undefined);
  const asks = levels(bn && !ws ? data.asks : data.a, false, delta ? previous?.asks : undefined);
  if (delta && !(data.b as unknown[]).length && !(data.a as unknown[]).length) invalid();
  if (cmp(bids[0]![0], asks[0]![0]) >= 0) invalid();
  return { bids, asks, at, update, seq,
    bidAt: delta && !(data.b as unknown[]).length ? previous!.bidAt : at,
    askAt: delta && !(data.a as unknown[]).length ? previous!.askAt : at };
}

export function consumeLevels(side: readonly Level[], quantity: string) {
  const total = units(quantity);
  let left = total, cost = 0n;
  for (const [price, size] of side) {
    const available = units(size), take = left < available ? left : available;
    cost += units(price) * take;
    left -= take;
    if (left === 0n && total > 0n) return { worst: price, vwap: fromUnits(cost / total) };
  }
  return reject('price_moved', '执行盘口不足以覆盖整批数量，未发送', 409);
}

export type NativeDepth = ReturnType<typeof createNativeDepth>;
export function createNativeDepth({ now = Date.now, fetchImpl = fetch, socket = url => new WebSocket(url) }: {
  now?: () => number; fetchImpl?: FetchLike; socket?: (url: string) => WebSocket;
} = {}) {
  let onQuote: ((symbol: string) => void) | undefined;
  let generation = 0, closed = false, sweepTimer: NodeJS.Timeout | undefined;
  const streams = new Map<string, Stream>();
  const evidence = new WeakMap<Quote, { frame: Frame; current(): boolean }>();
  function drop(s: Stream) {
    const old = s.socket;
    if (s.floor) s.floor.withdrawn = true;
    s.frame = s.quote = s.socket = s.latest = undefined;
    s.invalidations++;
    s.retryAt = now() + 3_000;
    try { old?.close(); } catch { /* already detached */ }
  }
  function sweepIdle() {
    const at = now();
    for (const [key, s] of streams) {
      if (at < s.touched) { drop(s); s.touched = at; continue; }
      if (at - s.touched > 45_000) { drop(s); streams.delete(key); continue; }
      if (!s.socket) continue;
      if (at - (s.quote?.receivedAt ?? s.opened) > 10_000) { drop(s); continue; }
      if (s.key.startsWith('bybit:') && at - s.lastPing >= 15_000) {
        try { s.socket.send('{"op":"ping"}'); s.lastPing = at; } catch { drop(s); }
      }
    }
    if (!streams.size) { clearInterval(sweepTimer); sweepTimer = undefined; }
  }
  function publish(venue: Source, symbol: string, frame: Frame, epoch: number, current: () => boolean) {
    const receivedAt = now();
    const quote = parseQuote({ venue, symbol, bid: frame.bids[0]![0], ask: frame.asks[0]![0], sourceTime: Math.min(frame.bidAt, frame.askAt),
      receivedAt, sequence: frame.seq, connectionGeneration: epoch, complete: true }, venue, symbol);
    checkQuoteFresh(quote, receivedAt, MAX_AGE, 500);
    evidence.set(quote, { frame, current });
    return quote;
  }
  // Keep the last exchange clock across disconnects. A known empty or
  // incomplete update revokes outstanding reads, including the REST-only path.
  function observe(s: Stream, venue: Source, symbol: string, raw: unknown, ws: boolean) {
    let stamp: Stamp | undefined;
    const floor = s.floor;
    try {
      const frame = depthFrame(venue, symbol, raw, ws, ws ? s.frame : undefined, value => { stamp = value; });
      if (!frame) return null;
      if (frame.at > now() + 500) invalid();
      if (floor && frame.seq === floor.seq && s.latest) {
        const other = evidence.get(s.latest)!.frame;
        const same = (a: Level[], b: Level[]) => a.length === b.length && a.every(([p,q], i) => p === b[i]![0] && q === b[i]![1]);
        if (!same(frame.bids, other.bids) || !same(frame.asks, other.asks)) invalid();
      }
      if (floor && (frame.at < floor.at || frame.seq < floor.seq || (floor.withdrawn && frame.seq === floor.seq))) {
        if (s.latest && frame.at <= floor.at && frame.seq <= floor.seq) {
          // A slow WS subscription can start behind REST. Keep its valid
          // sequence chain private until it catches up, without publishing it.
          if (ws) s.frame = frame;
          return null;
        }
        invalid();
      }
      s.floor = { at: frame.at, seq: frame.seq, withdrawn: false };
      return frame;
    } catch (error) {
      // Event time and update sequence can disagree. A later sequence
      // revokes the book even if the exchange clock steps backwards.
      if (stamp && (!floor || stamp.at > floor.at || stamp.seq >= floor.seq)) {
        const at = stamp.at <= now() + 500 ? stamp.at : 0;
        s.floor = { at: Math.max(at, floor?.at ?? 0), seq: Math.max(stamp.seq, floor?.seq ?? 0), withdrawn: true };
        drop(s);
      }
      throw error;
    }
  }
  function connect(s: Stream, venue: Source, symbol: string) {
    const binance = venue === 'binance';
    try {
      const ws = socket(binance ? 'wss://fstream.binance.com/public/ws/' + symbol.toLowerCase() + '@depth20@100ms' : 'wss://stream.bybit.com/v5/public/linear');
      s.socket = ws;
      s.opened = s.lastPing = now();
      s.generation = ++generation;
      const active = () => !closed && s.socket === ws;
      const fail = () => { if (active()) drop(s); };
      ws.addEventListener('close', fail);
      ws.addEventListener('error', fail);
      if (!binance) ws.addEventListener('open', () => {
        if (active()) try { ws.send(JSON.stringify({ op: 'subscribe', args: ['orderbook.50.' + symbol] })); } catch { fail(); }
      });
      ws.addEventListener('message', event => {
        if (!active()) return;
        try {
          if (typeof event.data !== 'string' || event.data.length > 65536) invalid();
          const frame = observe(s, venue, symbol, JSON.parse(event.data), true);
          if (!frame) return;
          const next = publish(venue, symbol, frame, s.generation, active);
          s.frame = frame;
          s.latest = s.quote = next;
          onQuote?.(symbol);
        } catch { fail(); }
      });
    } catch { drop(s); }
  }
  async function read(venue: Venue, symbol: string, signal: AbortSignal): Promise<Quote> {
    signal.throwIfAborted();
    if (closed || !isNativeSymbol(symbol) || (venue !== 'binance' && venue !== 'bybit')) return invalid();
    const key = venue + ':' + symbol, at = now();
    let s = streams.get(key);
    if (!s) {
      if (streams.size >= 256) return invalid();
      s = { key, touched: at, retryAt: 0, generation: 0, opened: 0, lastPing: 0, invalidations: 0 };
      streams.set(key, s);
      sweepTimer ??= setInterval(sweepIdle, 5_000).unref();
    }
    s.touched = at;
    if (!s.socket && at >= s.retryAt && [...streams.values()].filter(item => item.socket).length < 32) connect(s, venue, symbol);
    if (s.quote && s.quote === s.latest && at >= s.quote.receivedAt && at - Math.min(s.quote.receivedAt, s.quote.sourceTime!) <= MAX_AGE) return s.quote;
    const url = venue === 'binance' ? 'https://fapi.binance.com/fapi/v1/depth?limit=20&symbol=' + symbol
      : 'https://api.bybit.com/v5/market/orderbook?category=linear&limit=50&symbol=' + symbol;
    const invalidations = s.invalidations;
    const reply = await exchange(fetchImpl, 2500, { method: 'GET', url, maxBytes: 65536 }, { signal });
    signal.throwIfAborted();
    if (closed || reply.status !== 200) return invalid();
    const current = () => !closed && s.invalidations === invalidations;
    if (!current()) return invalid();
    const frame = observe(s, venue, symbol, reply.data, false);
    if (!frame) {
      if (!s.latest) return invalid();
      verify(s.latest);
      return s.latest;
    }
    const book = publish(venue, symbol, frame, 0, current);
    s.latest = book;
    return book;
  }
  function latest(book: Quote): Quote {
    const item = evidence.get(book);
    if (!item) return book;
    if (!item.current()) invalid();
    const q = streams.get(book.venue + ':' + book.symbol)?.latest;
    if (!q || q === book) return book;
    verify(q);
    return q;
  }
  function verify(book: Quote) {
    const item = evidence.get(book);
    if (!item) return;
    if (closed || !item.current()) invalid();
    checkQuoteFresh(book, now(), MAX_AGE, 500);
  }
  return {
    listen(callback?: (symbol: string) => void) { onQuote = callback; },
    hot(symbol: string) {
      const at = now();
      return ['binance', 'bybit'].every(venue => {
        const stream = streams.get(venue + ':' + symbol);
        const q = stream?.quote;
        return q && q === stream?.latest && at >= q.receivedAt && at - Math.min(q.sourceTime!, q.receivedAt) <= MAX_AGE / 2;
      });
    },
    read, verify, latest, owns: (book: Quote) => evidence.has(book),
    sweep(book: Quote, side: OrderSide, quantity: string) {
      const item = evidence.get(book);
      if (!item) return;
      verify(book);
      return { ...consumeLevels(side === 'buy' ? item.frame.asks : item.frame.bids, quantity),
        source: book.connectionGeneration ? 'ws' : 'rest', at: book.sourceTime!, receivedAt: book.receivedAt };
    },
    close() { closed = true; onQuote = undefined; clearInterval(sweepTimer); for (const s of streams.values()) drop(s); streams.clear(); },
  };
}
