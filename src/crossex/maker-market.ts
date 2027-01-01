// 独立执行行情。CrossEx 的 Gate、OKX 快照保留原生张数，按执行器自己的规格换算。
// 页面盘口和增量帧不进入此路径。
import { isRecord } from '../live/http.ts';
import Decimal from '../vendor/decimal.mjs';
import { needsBookSpec, sameSpec } from './book-spec.ts';
import { bookDepth, InvalidOpenProtection, type Book, type Market, type MarketFeed, type Quote } from './market.ts';
import { isLegacyKoruPair, legacyKoruSymbol, parseSymbolInfo, resolvePair, splitOpenPlan } from './pair.ts';
import { freshHedgeQuote } from './pricing.ts';
import { koruTicker } from './koru-ticker.ts';
import { isTradingVenue, usesQueuePricing, type LegacyVenue, type Plan, type Venue } from './types.ts';

const endpoint = 'wss://api.gateio.ws/ws/crossex/public';
const DEFAULT_SYMBOLS = ['GATE_FUTURE_KORU_USDT', 'BINANCE_FUTURE_KORU_USDT', 'OKX_FUTURE_KORU_USDT'];
export class MarketMoved extends Error {}

function checkProtection(fresh: Quote, prior: Quote, expected: string) {
  const specMismatch = (prior.bookSpec || fresh.bookSpec)
    ? (!prior.bookSpec || !fresh.bookSpec || !sameSpec(prior.bookSpec, fresh.bookSpec))
    : false;
  if (prior.error || (prior.capacityError && !prior.capacityUnavailable) || prior.symbol !== expected || fresh.symbol !== expected ||
      prior.venue !== fresh.venue || !prior.rule || JSON.stringify(prior.rule) !== JSON.stringify(fresh.rule) ||
      specMismatch) {
    throw new InvalidOpenProtection('回退盘口与本轮保护数据不一致，请核对合约和开仓限制');
  }
}

// A WS depth can expire while protection is in flight. REST supplies the book,
// but a more permissive second response cannot erase the first limit or renew it.
function restrictFallback(fresh: Quote, prior: Quote, expected: string): Quote {
  checkProtection(fresh, prior, expected);
  if (prior.capacity === null || (fresh.capacity !== null && new Decimal(fresh.capacity).lt(prior.capacity))) return fresh;
  return { ...fresh, capacity: prior.capacity, capacityAt: Math.min(prior.capacityAt, fresh.capacityAt) };
}

function channelsFor(symbols: readonly string[]): Map<string, string[]> {
  const unique = [...new Set(symbols)].filter(symbol => isTradingVenue(parseSymbolInfo(symbol)?.venue));
  if (!unique.length) return new Map();
  const map = new Map<string, string[]>([['mark_price', unique]]);
  for (const symbol of unique) {
    const channel = symbol.startsWith('OKX_') ? 'order_book_5' : symbol.startsWith('BYBIT_') ? 'order_book_1' : 'order_book_20';
    if (!map.has(channel)) map.set(channel, []);
    map.get(channel)!.push(symbol);
  }
  return map;
}
export type ExecutionPrices = ReturnType<typeof executionPrices>;
export function executionPrices(
  socket: (url: string) => WebSocket = url => new WebSocket(url),
  symbols: readonly string[] = DEFAULT_SYMBOLS,
) {
  const byChannel = channelsFor(symbols);
  const books = new Map<string, Book>(), marks = new Map<string, { mark: string; markAt: number }>();
  const pushed = new WeakMap<Quote, Book>();
  let isBookCurrent: MarketFeed['isBookCurrent'];
  const listeners = new Set<(event: Venue | 'disconnect') => void>();
  const tickerListeners = new Set<() => void>();
  const ticker = koruTicker(socket, () => {
    for (const listener of tickerListeners) listener();
  });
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
    if (!byChannel.size || closed || ws || Date.now() < retry) return;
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
        if (msg.event === 'subscribe') {
          if (isRecord(msg.result) && msg.result.status === 'failed') disconnect();
          return;
        }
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
          const valid = (side: unknown) => Array.isArray(side) && side.length <= (venue === 'OKX' ? 5 : venue === 'BYBIT' ? 1 : 20) &&
            side.every(entry => Array.isArray(entry) && entry.length === 2 && entry.every(v => typeof v === 'string'));
          if (!valid(row.b) || !valid(row.a)) return disconnect();
          books.set(row.s, { at, ...bookDepth(row.b, row.a, '1') });
          emit(venue);
        }
      } catch { disconnect(); }
    };
  }
  const expired = (at: number, now: number, ttl: number) =>
    !Number.isSafeInteger(at) || at <= 0 || at > now + 1000 || now - at >= ttl;
  function currentSpec(q: Quote) {
    if (!needsBookSpec(q.venue)) return true;
    return !!q.bookSpec && !expired(q.bookSpec.at, Date.now(), 30_000) && (isBookCurrent?.(q) ?? true);
  }
  function quote(q: Quote | undefined, opening: boolean): Quote | undefined {
    if (!q || !q.rule || q.error) return;
    const key = keyOf(q);
    const depth = books.get(key), mark = marks.get(key), now = Date.now();
    if (!depth || !mark || expired(depth.at, now, 1000) || expired(mark.markAt, now, 12_000) ||
        expired(q.ruleAt, now, 30_000) || (opening && (q.capacityError || expired(q.capacityAt, now, 6000)))) return;
    if (!currentSpec({ ...q, at: depth.at, markAt: mark.markAt })) return;
    const { bids, asks } = q.bookSpec && q.bookSpec.value !== '1'
      ? bookDepth(depth.bids, depth.asks, q.bookSpec.value) : depth;
    // Aster 的执行频道与原生盘口均以基础币报量。换规后不能用旧步长的快照。
    if (q.venue === 'ASTER' && (!q.bookSpec?.aster || [...bids, ...asks].some(([px, qty]) =>
      !new Decimal(px).mod(q.rule!.tick).isZero() || !new Decimal(qty).mod(q.rule!.step).isZero()))) return;
    const current = { ...q, at: depth.at, bids, asks, ...mark, bid: bids[0][0], ask: asks[0][0] };
    pushed.set(current, depth);
    return current;
  }
  function latest(q: Quote, opening: boolean) {
    const live = quote(q, opening);
    if (live && live.at >= q.at) return live;
    if (q.bookUnavailable) return q; // Preserve the failed quote for preflight. It cannot pass pricing.
    if (!currentSpec(q)) throw new Error('CrossEx 执行盘口已失效');
    if (pushed.has(q)) throw new MarketMoved('CrossEx 执行盘口已失效');
    return q;
  }
  connect();
  return {
    close() { closed = true; listeners.clear(); tickerListeners.clear(); ticker.close(); disconnect(); },
    adverseAt(plan: Plan, price: string, depthAt: number) {
      const latestDepth = books.get('BINANCE_FUTURE_KORU_USDT')?.at ?? 0;
      return ticker.adverseAt(plan, price, Math.max(depthAt, latestDepth));
    },
    onTicker(listener: () => void) {
      tickerListeners.add(listener);
      return () => { tickerListeners.delete(listener); };
    },
    onUpdate(listener: (event: Venue | 'disconnect') => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    // Generic makers already obtained a full, fresh REST book for both legs.
    // Seed only the protection fields used by quote(). Depth and marks still
    // have to arrive independently on this connection, with their own clocks.
    track(feed: MarketFeed, plan: Plan, market: Market) {
      const pair = resolvePair(plan);
      if (closed || market.gate.venue !== pair.legA.venue || market.short.venue !== pair.legB.venue ||
          keyOf(market.gate) !== pair.legA.symbol || keyOf(market.short) !== pair.legB.symbol) {
        throw new InvalidOpenProtection('跟踪盘口与本批合约不一致');
      }
      generation++;
      isBookCurrent = feed.isBookCurrent;
      protection = market;
      connect();
    },
    snapshot(plan: Plan, maxBookAgeMs = 1000): Market | undefined {
      const opening = plan.action === 'open';
      const pair = resolvePair(plan);
      const gate = quote(protection?.gate, opening), short = quote(protection?.short, opening);
      if (!gate || !short || keyOf(gate) !== pair.legA.symbol || keyOf(short) !== pair.legB.symbol) return undefined;
      if (maxBookAgeMs < 1000) {
        const now = Date.now();
        if (expired(gate.at, now, maxBookAgeMs) || expired(short.at, now, maxBookAgeMs)) return undefined;
      }
      return { gate, short };
    },
    needsProtection(plan: Plan): boolean {
      const opening = plan.action === 'open';
      const pair = resolvePair(plan);
      return !protection || keyOf(protection.gate) !== pair.legA.symbol || keyOf(protection.short) !== pair.legB.symbol || [protection.gate, protection.short].some(q =>
        !q.rule || !!q.error || Date.now() - q.ruleAt >= 15_000 || (opening && (!!q.capacityError || Date.now() - q.capacityAt >= 2500)));
    },
    // Refresh only protection metadata (rules, specs, opening capacity) in place
    // while keeping independent live WS depth and mark streams intact.
    async refreshProtection(feed: MarketFeed, plan: Plan, active?: () => boolean): Promise<boolean> {
      const opening = plan.action === 'open';
      const pair = resolvePair(plan);
      if (closed || isLegacyKoruPair(pair) || !feed.protectionPair || !protection ||
          keyOf(protection.gate) !== pair.legA.symbol || keyOf(protection.short) !== pair.legB.symbol) {
        return false;
      }
      const ticket = ++generation;
      isBookCurrent = feed.isBookCurrent;
      connect();
      const refreshed = await feed.protectionPair(pair, opening);
      if (closed || ticket !== generation || active?.() === false) return false;
      if (refreshed.gate.capacityUnavailable || refreshed.short.capacityUnavailable) return false;
      if (refreshed.gate.error || refreshed.short.error ||
          (opening && (refreshed.gate.capacityError || refreshed.short.capacityError))) {
        throw new InvalidOpenProtection('保护数据刷新返回异常，请核对合约和开仓限制');
      }
      checkProtection(refreshed.gate, protection.gate, pair.legA.symbol);
      checkProtection(refreshed.short, protection.short, pair.legB.symbol);
      for (const q of [refreshed.gate, refreshed.short]) {
        const key = keyOf(q);
        const depth = books.get(key), mark = marks.get(key);
        if (!depth || !mark) return false;
        if (isBookCurrent?.({ ...q, at: depth.at, markAt: mark.markAt }) === false) {
          throw new InvalidOpenProtection('主盘规格已撤销，请重新核对');
        }
      }
      if (active?.() === false) return false;
      protection = refreshed;
      return true;
    },
    latest(m: Market, plan: Plan) {
      const opening = plan.action === 'open';
      return { gate: latest(m.gate, opening), short: latest(m.short, opening) };
    },
    guard(...quotes: Quote[]) {
      for (const q of quotes) {
        if (!currentSpec(q)) throw new Error('CrossEx 执行盘口已变化');
        if (!pushed.has(q)) continue;
        const key = keyOf(q);
        const depth = books.get(key), mark = marks.get(key);
        if (depth !== pushed.get(q) || mark?.mark !== q.mark || expired(q.at, Date.now(), 1000)) {
          throw new MarketMoved('CrossEx 执行盘口已变化');
        }
      }
    },
    async read(feed: MarketFeed, plan: Plan, initial = false, forceProtection = false): Promise<Market> {
      const ticket = ++generation;
      isBookCurrent = feed.isBookCurrent;
      connect();
      if (usesQueuePricing(plan)) ticker.ensure();
      const opening = plan.action === 'open';
      const pair = resolvePair(plan);
      // 下一批到期时若 WS 已无可用盘口，直接并行读取完整新快照（含规则和容量），
      // 避免先串行等待 protection 再请求同一组数据。执行前 latest / guard 仍校验新帧。
      const coldBatch = initial && opening && protection && usesQueuePricing(plan) &&
        [pair.legA.symbol, pair.legB.symbol].some(key => {
          const depth = books.get(key), mark = marks.get(key), now = Date.now();
          return !depth || !mark || now - depth.at >= 1000 || now - mark.markAt >= 12_000;
        });
      if (initial) protection = undefined;
      const protectFn = isLegacyKoruPair(pair) && feed.protection
        ? () => feed.protection!(plan.short, opening)
        : feed.protectionPair ? () => feed.protectionPair!(pair, opening) : undefined;
      let refreshed: Market | undefined;
      if (protectFn && !coldBatch) {
        if (forceProtection || !protection || keyOf(protection.gate) !== pair.legA.symbol || keyOf(protection.short) !== pair.legB.symbol || [protection.gate, protection.short].some(q =>
          !q.rule || !!q.error || Date.now() - q.ruleAt >= 15_000 || (opening && (!!q.capacityError || Date.now() - q.capacityAt >= 2500)))) {
          refreshed = await protectFn().catch(error => {
            if (error instanceof InvalidOpenProtection && splitOpenPlan(plan)) throw error;
            return undefined;
          });
        }
        // A partial protection read can veto a cached quote, never refresh its TTL.
        const partial = refreshed?.gate.capacityUnavailable || refreshed?.short.capacityUnavailable;
        if (refreshed && !partial && ticket === generation) protection = refreshed;
        if (refreshed && ticket !== generation && splitOpenPlan(plan)) {
          throw new InvalidOpenProtection('保护数据刷新期间已变更，请核对开仓限制');
        }
        const gate = quote(protection?.gate, opening), short = quote(protection?.short, opening);
        if (gate && short && keyOf(gate) === pair.legA.symbol && keyOf(short) === pair.legB.symbol) {
          if (partial && refreshed && splitOpenPlan(plan)) {
            checkProtection(gate, refreshed.gate, pair.legA.symbol);
            checkProtection(short, refreshed.short, pair.legB.symbol);
          }
          return { gate, short };
        }
      } else if (!forceProtection) {
        const gate = quote(protection?.gate, opening), short = quote(protection?.short, opening);
        if (gate && short && keyOf(gate) === pair.legA.symbol && keyOf(short) === pair.legB.symbol) return { gate, short };
      }
      const full = (!isLegacyKoruPair(pair) && feed.readPair)
        ? await feed.readPair(pair, true)
        : await feed.read(plan.short, true);
      const snapshot = refreshed && splitOpenPlan(plan) ? {
        gate: restrictFallback(full.gate, refreshed.gate, pair.legA.symbol),
        short: restrictFallback(full.short, refreshed.short, pair.legB.symbol),
      } : full;
      if (ticket === generation && !snapshot.gate.error && !snapshot.short.error &&
          (!opening || (!snapshot.gate.capacityError && !snapshot.short.capacityError))) {
        protection = snapshot;
      }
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
      const now = Date.now();
      if (!gate?.rule || !mark || !currentSpec({ ...gate, at: mark.markAt, markAt: mark.markAt }) || !short?.rule || short.venue !== 'BINANCE' ||
          expired(gate.ruleAt, now, 30_000) || expired(mark.markAt, now, 12_000)) return;
      return { gate: { ...gate, ...mark }, short };
    },
  };
}
