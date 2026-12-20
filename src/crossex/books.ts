// 只读页面行情。交易服务不持有这些订阅或快照。
import { isObject } from '../contracts.ts';
import type { ModuleSse } from '../module-routes.ts';
import { needsBookSpec, sameSpec } from './book-spec.ts';
import { bybitUpdate, InvalidBybitDepth, type BybitBook } from './bybit-book.ts';
import { bookDepth, bybitNative, GATE_SIZE_HEADERS, loadBookMultiplier, marketLoader, publicAdapter, type Book, type BookChange, type BookFrame, type BookSpec } from './market.ts';
import { isMarketSupportedVenue, legacyKoruSymbol, parseSymbolInfo } from './pair.ts';
import type { MarketSupportedVenue, ShortVenue } from './types.ts';

type Source = MarketSupportedVenue | 'RPI';
const gateChannel = (source: Source) => source === 'RPI' ? 'futures.rpi_order_book' : 'futures.order_book';
const urlOf = (source: Source, targetSymbol: string) => {
  const info = parseSymbolInfo(targetSymbol);
  const nativeBn = info ? `${info.base}${info.quote}`.toLowerCase() : 'koruusdt';
  if (source === 'BINANCE') return `wss://fstream.binance.com/public/stream?streams=${nativeBn}@depth20@100ms`;
  if (source === 'OKX') return 'wss://ws.okx.com/ws/v5/public';
  if (source === 'BYBIT') return 'wss://stream.bybit.com/v5/public/linear';
  if (source === 'HYPERLIQUID') return 'wss://api.hyperliquid.xyz/ws';
  const settle = info?.quote.toLowerCase() ?? 'usdt';
  return `wss://fx-ws.gateio.ws/v4/ws/${settle}`;
};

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
export function parseBook(source: Exclude<Source, 'BYBIT'>, raw: unknown, multiplier: string, targetSymbol?: string, native?: string) {
  if (typeof raw !== 'string' || raw.length > 65536) return null;
  const resolved = targetSymbol ?? legacyKoruSymbol(source === 'RPI' ? 'GATE' : source === 'BINANCE' || source === 'OKX' ? source : 'GATE');
  const info = parseSymbolInfo(resolved);
  const base = info?.base ?? 'KORU';
  const quote = info?.quote ?? 'USDT';
  const bnUpper = `${base}${quote}`;
  const bnStream = `${bnUpper.toLowerCase()}@depth20@100ms`;
  const okxInst = native ?? (quote === 'USDC' ? null : `${base}-${quote}-SWAP`);
  const gateContract = `${base}_${quote}`;
  try {
    const msg: unknown = JSON.parse(raw, (_key, value, context?: { source?: string }) =>
      typeof value === 'number' ? context?.source : value);
    if (!isObject(msg) || msg.error != null) return null;
    if (source === 'BINANCE') {
      const d = msg.data;
      if (msg.stream !== bnStream || !isObject(d) || d.e !== 'depthUpdate' || d.s !== bnUpper
        || (d.ps !== undefined && d.ps !== bnUpper) || (d.st !== undefined && d.st !== '1')) return null;
      return snapshot(d.T, d.u, d.b, d.a, 20, '1');
    }
    if (source === 'OKX') {
      if (!okxInst || !isObject(msg.arg) || msg.arg.channel !== 'books5' || msg.arg.instId !== okxInst
        || (msg.action !== undefined && msg.action !== 'snapshot') || !Array.isArray(msg.data) || msg.data.length !== 1) return null;
      const d = msg.data[0];
      if (!isObject(d) || (d.instId !== undefined && d.instId !== okxInst)) return null;
      return snapshot(d.ts, d.seqId, d.bids, d.asks, 5, multiplier);
    }
    if (source === 'HYPERLIQUID') {
      if (msg.channel !== 'l2Book' || !isObject(msg.data)) return null;
      const d = msg.data;
      if (!native || d.coin !== native) return null;
      const levels = d.levels;
      const norm = (side: unknown) => Array.isArray(side) ? side.map(lvl => isObject(lvl) ? [lvl.px, lvl.sz] : []) : [];
      const ts = String(d.time ?? '');
      const pair = Array.isArray(levels) && levels.length === 2 ? levels : [];
      return snapshot(ts, ts, norm(pair[0]), norm(pair[1]), 20, '1');
    }
    const d = msg.result;
    if (msg.channel !== gateChannel(source) || msg.event !== 'all' || !isObject(d)
      || d.contract !== gateContract || d.l !== '100') return null;
    return snapshot(d.t, d.id, d.bids, d.asks, 100, multiplier);
  } catch { return null; }
}

type SocketFactory = (url: string, headers?: Record<string, string>) => WebSocket;
type Spec = BookSpec;
type SpecState = { spec: Spec | null; high?: number; refreshAt: number; changedAt: number; latestAt: number };

// 失效时撤销原盘，恢复时再撤销整段未知规格期间产生的帧。只有首次直接成功不设界限。
function updateSpec(state: SpecState, next: Spec | null, now: number) {
  const previous = state.spec;
  if (next && next.at < (state.high ?? 0)) {
    if (previous && sameSpec(previous, next) && now - previous.at < 30_000) return;
    next = null;
  }
  if (next) state.high = next.at;
  const recovered = !previous && state.changedAt > 0;
  if (!next || recovered || (previous && (!sameSpec(previous, next) || now - previous.at >= 30_000))) {
    state.changedAt = Math.max(now, state.latestAt, state.changedAt);
  }
  state.spec = next;
}

function subscribe(source: Source, targetSymbol: string, socket: SocketFactory, meta: SpecState, initialWithdrawn = 0) {
  const info = parseSymbolInfo(targetSymbol);
  const base = info?.base ?? 'KORU';
  const quote = info?.quote ?? 'USDT';
  const adapter = source === 'RPI' ? undefined : publicAdapter(source);
  const dynamic = !!adapter || source === 'HYPERLIQUID' || (source === 'OKX' && quote === 'USDC');
  const gateContract = `${base}_${quote}`;
  const bybitSymbol = bybitNative(base, quote);
  const bybitTopic = `orderbook.50.${bybitSymbol}`;
  let ws: WebSocket | undefined, book: Book | null = null;
  let change: BookChange | undefined;
  let lastSequence = -1n, lastUpdate = -1n, lastAt = initialWithdrawn, withdrawn = initialWithdrawn;
  let subscribed: string | undefined, connectedSpec: Spec | undefined;
  let deadline = 0, retry = 1000, retryAt = 0;
  function disconnect() {
    book = null;
    subscribed = undefined;
    const previous = ws;
    ws = undefined;
    retryAt = Date.now() + retry;
    retry = Math.min(retry * 2, 30_000);
    if (previous) {
      previous.onopen = previous.onclose = previous.onmessage = previous.onerror = null;
      try { previous.close(); } catch { /* ignore already closed or broken socket */ }
    }
  }
  function connect(now: number) {
    const native = subscribed = dynamic ? meta.spec?.native : undefined;
    if (dynamic && !native) return;
    deadline = now + 8000;
    let first = true;
    let bybit: BybitBook | undefined;
    const headers = source === 'GATE' || source === 'RPI' ? GATE_SIZE_HEADERS : undefined;
    const spec = connectedSpec = meta.spec ?? undefined;
    const update = adapter?.stream(spec!);
    const current = ws = socket(adapter ? adapter.url(native!) : urlOf(source, targetSymbol), headers);
    current.onclose = current.onerror = () => { if (ws === current) disconnect(); };
    current.onopen = () => {
      if (ws !== current) return;
      try {
        if (adapter) adapter.open(current, native!);
        else if (source === 'OKX') current.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'books5', instId: native ?? `${base}-${quote}-SWAP` }] }));
        else if (source === 'BYBIT') current.send(JSON.stringify({ op: 'subscribe', args: [bybitTopic] }));
        else if (source === 'HYPERLIQUID') {
          current.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2Book', coin: native } }));
        } else if (source !== 'BINANCE') current.send(JSON.stringify({
          time: Math.floor(Date.now() / 1000), channel: gateChannel(source), event: 'subscribe', payload: [gateContract, '100', '0'],
        }));
      } catch { disconnect(); }
    };
    current.onmessage = event => {
      if (current !== ws) return;
      const multiplier = meta.spec;
      const received = Date.now();
      if (!multiplier || received - multiplier.at >= 30_000 || (dynamic && multiplier.native !== native)) return;
      let next: BybitBook | { book: Book; sequence: bigint } | null;
      if (update) {
        if (!sameSpec(spec!, multiplier)) return;
        try {
          next = update(event.data, received, current);
        } catch {
          // 序列缺口或校验失败时整本作废，下一连接必须重新取快照。
          withdrawn = Math.max(withdrawn, received + 1000, lastAt);
          return disconnect();
        }
      } else if (source === 'BYBIT') {
        try {
          next = bybitUpdate(event.data, bybitSymbol, bybit, received);
        } catch (error) {
          // 不再接续坏增量。保留撤盘界限，防止断开后回填更早的 REST。
          withdrawn = Math.max(withdrawn, received, lastAt, error instanceof InvalidBybitDepth ? error.at : 0);
          return disconnect();
        }
      } else {
        next = parseBook(source, event.data, multiplier.value, targetSymbol, native);
      }
      if (!next) return;
      if (next.book.at > received + 1000 || received - next.book.at >= 6000 || next.book.at < lastAt
        || next.book.at <= meta.changedAt || next.book.at <= withdrawn) return;
      // 短断线后第一张全量快照可能与断线前同序，只作本连接基线，不重发或续期旧盘。
      if (first && received - lastAt < 6000 && 'update' in next && next.sequence === lastSequence && next.update === lastUpdate) {
        bybit = next;
        first = false;
        return;
      }
      const reset = 'update' in next && next.update === 1n && next.book.at > lastAt;
      if (!reset && next.sequence <= lastSequence && (!first || received - lastAt < 6000 || next.book.at <= lastAt)) return;
      if ('update' in next) {
        bybit = next;
        lastUpdate = next.update;
      }
      first = false;
      lastAt = next.book.at;
      meta.latestAt = Math.max(meta.latestAt, lastAt);
      lastSequence = next.sequence;
      change = next.book.change;
      book = native ? { ...next.book, native } : next.book;
      if (book.bids.length) {
        retry = 1000;
        deadline = received + 15_000;
      } else withdrawn = Math.max(withdrawn, book.at);
    };
  }
  return {
    get change() { return change; },
    get withdrawn() { return Math.max(withdrawn, meta.changedAt); },
    read(now: number) {
      if (meta.spec && now - meta.spec.at >= 30_000) updateSpec(meta, null, now);
      if (ws && dynamic && (subscribed !== meta.spec?.native
        || (adapter && connectedSpec && meta.spec && !sameSpec(connectedSpec, meta.spec)))) {
        disconnect();
        lastSequence = -1n;
        change = undefined;
        retryAt = now;
      }
      if (ws && now >= deadline) disconnect();
      if (!ws && now >= retryAt) {
        try { connect(now); } catch { disconnect(); }
      }
      if (!meta.spec || (book && book.at <= meta.changedAt)) {
        book = null;
        return null;
      }
      return book;
    },
    disconnect,
  };
}

export interface BookStream {
  start(short: ShortVenue, stream: ModuleSse, pair?: { legASymbol: string; legBSymbol: string }): void;
  stop(): void;
}

const isSupportedWsVenue = (v: string): v is MarketSupportedVenue => isMarketSupportedVenue(v);

const nativeSocket: SocketFactory = (url, headers) => headers ? new WebSocket(url, { headers }) : new WebSocket(url);

export function createBookStream(socket: SocketFactory = nativeSocket, fetchImpl = fetch): BookStream {
  const clients = new Map<ModuleSse, { short: ShortVenue; legA: string; legB: string; key: string; remove(): void; blocked: number }>();
  const load = marketLoader(fetchImpl);
  const feeds = new Map<string, ReturnType<typeof subscribe>>();
  const specs = new Map<string, SpecState>();
  const withdrawnHistory = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | undefined, stopped = false;

  const feedKey = (source: Source, sym: string) => `${source}:${sym}`;

  function read(source: Source, targetSymbol: string, now: number) {
    const venue = source === 'RPI' ? 'GATE' : source;
    const specKey = `${venue}:${targetSymbol}`;
    let meta = specs.get(specKey);
    if (!meta) {
      meta = (venue === 'BINANCE' || venue === 'BYBIT')
        ? { spec: { value: '1', at: Infinity }, refreshAt: Infinity, changedAt: 0, latestAt: 0 }
        : { spec: null, refreshAt: 0, changedAt: 0, latestAt: 0 };
      specs.set(specKey, meta);
    }
    if (needsBookSpec(venue) && now >= meta.refreshAt) {
      meta.refreshAt = now + 15_000;
      const current = meta;
      void loadBookMultiplier(venue, fetchImpl, targetSymbol, load).then(value => {
        const done = Date.now();
        // Gate 普通盘与 RPI 共用规格。异步更新时即设撤销界限，防止下一次 publish 前旧帧按新乘数换算。
        updateSpec(current, done - value.at >= 30_000 ? null : value, done);
        current.refreshAt = Math.max(done + 1000, Math.min(done + 15_000, value.at + 15_000));
      }, () => {
        const done = Date.now();
        updateSpec(current, null, done);
        current.refreshAt = done + 3000;
      });
    }
    const key = feedKey(source, targetSymbol);
    let feed = feeds.get(key);
    if (!feed) {
      feed = subscribe(source, targetSymbol, socket, meta, withdrawnHistory.get(key) ?? 0);
      feeds.set(key, feed);
    }
    return feed.read(now);
  }
  function rememberWithdrawn(key: string, atMs: number) {
    if (atMs <= 0) return;
    const prev = withdrawnHistory.get(key) ?? 0;
    const next = Math.max(prev, atMs);
    withdrawnHistory.delete(key);
    withdrawnHistory.set(key, next);
    while (withdrawnHistory.size > 256) {
      const oldest = withdrawnHistory.keys().next().value;
      if (oldest === undefined) break;
      withdrawnHistory.delete(oldest);
    }
  }
  function prune() {
    const needed = new Set<string>();
    for (const client of clients.values()) {
      const pA = parseSymbolInfo(client.legA);
      const pB = parseSymbolInfo(client.legB);
      const rpiTarget = pA?.venue === 'GATE' ? client.legA : pB?.venue === 'GATE' ? client.legB : null;
      if (pA && isSupportedWsVenue(pA.venue)) {
        needed.add(feedKey(pA.venue, client.legA));
      }
      if (pB && isSupportedWsVenue(pB.venue)) {
        needed.add(feedKey(pB.venue, client.legB));
      }
      if (rpiTarget) needed.add(feedKey('RPI', rpiTarget));
    }
    for (const [key, feed] of feeds) {
      if (needed.has(key)) continue;
      rememberWithdrawn(key, feed.withdrawn);
      feed.disconnect();
      feeds.delete(key);
      const specKey = key.startsWith('RPI:') ? 'GATE:' + key.slice(4) : key;
      if (![...needed].some(k => k === specKey || (specKey.startsWith('GATE:') && k === 'RPI:' + specKey.slice(5)))) {
        specs.delete(specKey);
      }
    }
    if (!clients.size) { clearInterval(timer); timer = undefined; }
  }
  // 每 200ms 每组最多序列化一帧。慢客户端跳过中间值，持续阻塞则断开。
  function publish() {
    const now = Date.now(), frames = new Map<string, string>();
    for (const [stream, client] of clients) {
      if (stream.closed || stream.signal.aborted) { client.remove(); continue; }
      if (stream.needsDrain || stream.pendingBytes > 128 * 1024) {
        if (++client.blocked >= 25) { client.remove(); stream.destroy(); }
        continue;
      }
      client.blocked = 0;
      let frame = frames.get(client.key);
      if (!frame) {
        const pA = parseSymbolInfo(client.legA);
        const pB = parseSymbolInfo(client.legB);
        const rpiTarget = pA?.venue === 'GATE' ? client.legA : pB?.venue === 'GATE' ? client.legB : null;
        const gateBook = pA && isSupportedWsVenue(pA.venue) ? read(pA.venue, client.legA, now) : null;
        const rpiBook = rpiTarget ? read('RPI', rpiTarget, now) : null;
        const hedgeBook = pB && isSupportedWsVenue(pB.venue) ? read(pB.venue, client.legB, now) : null;
        const data: BookFrame = {
          now, short: client.short,
          legASymbol: client.legA, legBSymbol: client.legB,
          gate: gateBook, rpi: rpiBook, hedge: hedgeBook,
          changes: {
            gate: pA ? feeds.get(feedKey(pA.venue, client.legA))?.change : undefined,
            hedge: pB ? feeds.get(feedKey(pB.venue, client.legB))?.change : undefined,
          },
          specs: {
            gate: pA && isSupportedWsVenue(pA.venue) && pA.venue !== 'BINANCE' && pA.venue !== 'BYBIT'
              ? specs.get(feedKey(pA.venue, client.legA))?.spec ?? undefined : undefined,
            hedge: pB && isSupportedWsVenue(pB.venue) && pB.venue !== 'BINANCE' && pB.venue !== 'BYBIT'
              ? specs.get(feedKey(pB.venue, client.legB))?.spec ?? undefined : undefined,
          },
          withdrawn: {
            gate: pA && isSupportedWsVenue(pA.venue) ? feeds.get(feedKey(pA.venue, client.legA))?.withdrawn ?? 0 : 0,
            rpi: rpiTarget ? feeds.get(feedKey('RPI', rpiTarget))?.withdrawn ?? 0 : 0,
            hedge: pB && isSupportedWsVenue(pB.venue) ? feeds.get(feedKey(pB.venue, client.legB))?.withdrawn ?? 0 : 0,
          },
        };
        frame = 'data: ' + JSON.stringify(data) + '\n\n';
        frames.set(client.key, frame);
      }
      try { stream.write(frame); } catch { client.remove(); stream.destroy(); }
    }
  }
  return {
    start(short, stream, pair) {
      if (stream.closed || stream.signal.aborted) return;
      if (stopped || clients.size >= 32) { stream.end(); return; }
      const legA = pair?.legASymbol ?? legacyKoruSymbol('GATE');
      const legB = pair?.legBSymbol ?? legacyKoruSymbol(short);
      const key = `${short}|${legA}|${legB}`;
      function remove() {
        stream.signal.removeEventListener('abort', remove);
        clients.delete(stream);
        prune();
      }
      clients.set(stream, { short, legA, legB, key, remove, blocked: 0 });
      stream.signal.addEventListener('abort', remove, { once: true });
      if (!timer) {
        timer = setInterval(publish, 200);
        publish();
      }
    },
    stop() {
      stopped = true;
      for (const [stream, client] of clients) { client.remove(); stream.end(); }
      withdrawnHistory.clear();
    },
  };
}
