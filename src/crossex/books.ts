// 只读页面行情。交易服务不持有这些订阅或快照。
import { isObject } from '../contracts.ts';
import type { ModuleSse } from '../module-routes.ts';
import { bookDepth, loadBookMultiplier, type Book, type BookFrame } from './market.ts';
import type { ShortVenue, Venue } from './types.ts';

type Source = Venue | 'RPI';
const binanceStream = 'koruusdt@depth20@100ms';
const gateChannel = (source: Source) => source === 'RPI' ? 'futures.rpi_order_book' : 'futures.order_book';
const instrument = { channel: 'books5', instId: 'KORU-USDT-SWAP' };
const url = (source: Source) => source === 'BINANCE' ? 'wss://fstream.binance.com/public/stream?streams=' + binanceStream
  : source === 'OKX' ? 'wss://ws.okx.com/ws/v5/public' : 'wss://fx-ws.gateio.ws/v4/ws/usdt';

function snapshot(at: unknown, id: unknown, bids: unknown, asks: unknown, limit: number, multiplier: string) {
  if (typeof at !== 'string' || !/^\d{13}$/.test(at) || typeof id !== 'string' || !/^\d{1,20}$/.test(id)) return null;
  // 同标的的新全量帧已取代旧深度。空侧或坏档位也须推进序号，双空数组仅作失效标记。
  let book: Book = { at: Number(at), bids: [], asks: [] };
  if (Array.isArray(bids) && bids.length <= limit && Array.isArray(asks) && asks.length <= limit) {
    try { book = { at: Number(at), ...bookDepth(bids, asks, multiplier) }; }
    catch { /* 保留失效时刻，禁止旧深度回填 */ }
  }
  return { sequence: BigInt(id), book };
}

// 仅接收有界全量快照。币安的增量频道也叫 depthUpdate，必须核实外层 stream。
export function parseBook(source: Source, raw: unknown, multiplier: string) {
  if (typeof raw !== 'string' || raw.length > 65536) return null;
  try {
    const msg: unknown = JSON.parse(raw, (_key, value, context?: { source?: string }) =>
      typeof value === 'number' ? context?.source : value);
    if (!isObject(msg) || msg.error != null) return null;
    if (source === 'BINANCE') {
      const d = msg.data;
      if (msg.stream !== binanceStream || !isObject(d) || d.e !== 'depthUpdate' || d.s !== 'KORUUSDT'
        || (d.st !== undefined && d.st !== '1')) return null;
      return snapshot(d.T, d.u, d.b, d.a, 20, '1');
    }
    if (source === 'OKX') {
      if (!isObject(msg.arg) || msg.arg.channel !== instrument.channel || msg.arg.instId !== instrument.instId
        || (msg.action !== undefined && msg.action !== 'snapshot') || !Array.isArray(msg.data) || msg.data.length !== 1) return null;
      const d = msg.data[0];
      if (!isObject(d) || (d.instId !== undefined && d.instId !== instrument.instId)) return null;
      return snapshot(d.ts, d.seqId, d.bids, d.asks, 5, multiplier);
    }
    const d = msg.result;
    if (msg.channel !== gateChannel(source) || msg.event !== 'all' || !isObject(d)
      || d.contract !== 'KORU_USDT' || d.l !== '100') return null;
    return snapshot(d.t, d.id, d.bids, d.asks, 100, multiplier);
  } catch { return null; }
}

type SocketFactory = (url: string) => WebSocket;
type Spec = { at: number; value: string };
function subscribe(source: Source, socket: SocketFactory, spec: () => Spec | null) {
  let ws: WebSocket | undefined, book: Book | null = null;
  let lastSequence = -1n, lastAt = 0, lastMultiplier = '', withdrawn = 0;
  let deadline = 0, retry = 1000, retryAt = 0;
  function disconnect() {
    if (book?.bids.length) book = null;
    const previous = ws;
    ws = undefined;
    retryAt = Date.now() + retry;
    retry = Math.min(retry * 2, 30_000);
    if (previous) {
      previous.onopen = previous.onclose = previous.onmessage = previous.onerror = null;
      previous.close();
    }
  }
  function connect(now: number) {
    deadline = now + 8000;
    let first = true;
    const current = ws = socket(url(source));
    current.onclose = current.onerror = () => { if (ws === current) disconnect(); };
    current.onopen = () => {
      if (ws !== current) return;
      try {
        if (source === 'OKX') current.send(JSON.stringify({ op: 'subscribe', args: [instrument] }));
        else if (source !== 'BINANCE') current.send(JSON.stringify({
          time: Math.floor(Date.now() / 1000), channel: gateChannel(source), event: 'subscribe', payload: ['KORU_USDT', '100', '0'],
        }));
      } catch { disconnect(); }
    };
    current.onmessage = event => {
      if (current !== ws) return;
      const multiplier = spec();
      const received = Date.now();
      if (!multiplier || received - multiplier.at >= 30_000) return;
      const next = parseBook(source, event.data, multiplier.value);
      if (!next || next.book.at > received + 1000 || received - next.book.at >= 6000 || next.book.at < lastAt) return;
      // 维护后序号可能重置，安静盘口重连后的初始全量快照也可能沿用原序号。
      // 只在重连首包、旧快照已失效且有更新源时间时重新建立基准。
      if (next.sequence <= lastSequence && (!first || received - lastAt < 6000 || next.book.at <= lastAt)) return;
      first = false;
      lastMultiplier = multiplier.value;
      lastAt = next.book.at;
      lastSequence = next.sequence;
      book = next.book;
      if (book.bids.length) {
        retry = 1000;
        deadline = received + 15_000;
      } else withdrawn = book.at;
    };
  }
  return {
    get withdrawn() { return withdrawn; },
    read(now: number) {
      if (ws && now >= deadline) disconnect();
      if (!ws && now >= retryAt) {
        try { connect(now); } catch { disconnect(); }
      }
      const multiplier = spec();
      if (!multiplier || multiplier.value !== lastMultiplier || now - multiplier.at >= 30_000) {
        book = null;
        return null;
      }
      return book;
    },
    disconnect,
  };
}

export interface BookStream {
  start(short: ShortVenue, stream: ModuleSse): void;
  stop(): void;
}

export function createBookStream(socket: SocketFactory = url => new WebSocket(url), fetchImpl = fetch): BookStream {
  const clients = new Map<ModuleSse, { short: ShortVenue; remove(): void; blocked: number }>();
  const feeds = new Map<Source, ReturnType<typeof subscribe>>();
  const specs = new Map<Venue, { spec: Spec | null; refreshAt: number }>();
  let timer: ReturnType<typeof setInterval> | undefined, stopped = false;

  function read(source: Source, now: number) {
    const venue = source === 'RPI' ? 'GATE' : source;
    let meta = specs.get(venue);
    if (!meta) {
      meta = venue === 'BINANCE' ? { spec: { value: '1', at: Infinity }, refreshAt: Infinity } : { spec: null, refreshAt: 0 };
      specs.set(venue, meta);
    }
    if (venue !== 'BINANCE' && now >= meta.refreshAt) {
      meta.refreshAt = now + 15_000;
      const current = meta;
      void loadBookMultiplier(venue, fetchImpl).then(value => {
        current.spec = value;
        const done = Date.now();
        current.refreshAt = Math.max(done + 1000, Math.min(done + 15_000, value.at + 15_000));
      }, () => {
        current.spec = null;
        current.refreshAt = Date.now() + 3000;
      });
    }
    let feed = feeds.get(source);
    if (!feed) {
      feed = subscribe(source, socket, () => meta.spec);
      feeds.set(source, feed);
    }
    return feed.read(now);
  }
  function prune() {
    const needed = new Set(Array.from(clients.values(), c => c.short));
    for (const [source, feed] of feeds) {
      if (needed.size && (source === 'GATE' || source === 'RPI' || needed.has(source))) continue;
      feed.disconnect();
      feeds.delete(source);
      specs.delete(source === 'RPI' ? 'GATE' : source);
    }
    if (!clients.size) { clearInterval(timer); timer = undefined; }
  }
  // 每 200ms 每组最多序列化一帧。慢客户端跳过中间值，持续阻塞则断开。
  function publish() {
    const now = Date.now(), frames = new Map<ShortVenue, string>();
    const gate = read('GATE', now), rpi = read('RPI', now);
    for (const [stream, client] of clients) {
      if (stream.closed || stream.signal.aborted) { client.remove(); continue; }
      if (stream.needsDrain || stream.pendingBytes > 128 * 1024) {
        if (++client.blocked >= 25) { client.remove(); stream.destroy(); }
        continue;
      }
      client.blocked = 0;
      const { short } = client;
      let frame = frames.get(short);
      if (!frame) {
        const data: BookFrame = {
          now, short, gate, rpi, hedge: read(short, now),
          withdrawn: {
            gate: feeds.get('GATE')!.withdrawn, rpi: feeds.get('RPI')!.withdrawn, hedge: feeds.get(short)!.withdrawn,
          },
        };
        frame = 'data: ' + JSON.stringify(data) + '\n\n';
        frames.set(short, frame);
      }
      try { stream.write(frame); } catch { client.remove(); stream.destroy(); }
    }
  }
  return {
    start(short, stream) {
      if (stream.closed || stream.signal.aborted) return;
      if (stopped || clients.size >= 32) { stream.end(); return; }
      function remove() {
        stream.signal.removeEventListener('abort', remove);
        clients.delete(stream);
        prune();
      }
      clients.set(stream, { short, remove, blocked: 0 });
      stream.signal.addEventListener('abort', remove, { once: true });
      if (!timer) {
        timer = setInterval(publish, 200);
        publish();
      }
    },
    stop() {
      stopped = true;
      for (const [stream, client] of clients) { client.remove(); stream.end(); }
    },
  };
}
