import { book } from './reference-observe.ts';
import type { ReferenceFill, ReferenceSample } from './reference-types.ts';

const SYMBOLS = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
const COINS = new Set(SYMBOLS.flatMap(s => [`xyz:${s}`, `io:${s}`]));
const TTL_MS = 2_000;
type Row = Record<string, unknown>;
const record = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : null;
const id = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const coin = (v: unknown): v is string => typeof v === 'string' && /^(xyz|io):[A-Za-z0-9._-]{1,32}$/.test(v);
const pairKey = (s: string) => `xyz:${s}|entropy:${s}`;
const decimal = (v: unknown) => typeof v === 'string' && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(v) ? Number(v) : NaN;

function fill(f: Row): ReferenceFill | null {
  const price = decimal(f.px), qty = decimal(f.sz), pos = decimal(f.startPosition);
  const feeUsd = decimal(f.fee), realizedPnlUsd = decimal(f.closedPnl);
  if (!coin(f.coin) || !id(f.oid) || !id(f.tid) || !id(f.time) || !f.time || (f.side !== 'A' && f.side !== 'B')
    || ![price, qty, pos, feeUsd, realizedPnlUsd].every(Number.isFinite) || price <= 0 || qty <= 0
    || (feeUsd !== 0 && f.feeToken !== 'USDC')) return null;
  return { coin: f.coin, at: f.time, oid: f.oid, tid: f.tid, price, qty, pos, side: f.side === 'B' ? 'buy' : 'sell',
    feeUsd, realizedPnlUsd, reduceOnly: null };
}

// book 的价格与数量均为 1e8 倍整数，累加到恰好 1000 美元，最后一档只取所需部分。
function depth(levels: NonNullable<ReturnType<typeof book>>['bids']) {
  let remaining = 1_000n * 100_000_000n ** 2n, qty = 0n;
  for (const { price, size } of levels) {
    if (price * size >= remaining) {
      if (!qty) return Number(price) / 1e8;
      return 1_000 * 1e8 / (Number(qty) + Number(remaining) / Number(price));
    }
    qty += size;
    remaining -= price * size;
  }
  return null;
}

type Leg = { at: number; received: number; bid: number; ask: number; bid1k: number; ask1k: number };

/** 单连接只读采集。采样、断点、成交均保留本机收到消息的时刻，重连不能复用之前的半幅盘口。 */
export function startStream(reference: string, emit: (row: Row) => void, onStuck?: () => void): () => void {
  if (!/^0x[0-9a-fA-F]{40}$/.test(reference)) throw new Error('公开地址无效');
  const own = (v: unknown) => typeof v === 'string' && v.toLowerCase() === reference.toLowerCase();
  const seen = new Set<string>();
  const lastSample = new Map<string, number>(), lastGap = new Map<string, number>(), newest = new Map<string, number>();
  let stopped = false, retryMs = 1_000, active: WebSocket | null = null;
  let pulse: NodeJS.Timeout | undefined, retry: NodeJS.Timeout | undefined;

  function gap(s: string, reason: string, now: number, aAt: number | null = null, bAt: number | null = null) {
    const last = lastGap.get(s);
    if (last !== undefined && now >= last && now - last < 1_000) return;
    lastGap.set(s, now);
    emit({ kind: 'gap', observedAt: now, symbol: s ? pairKey(s) : null, reason, aAt, bAt,
      aLagMs: aAt === null ? null : now - aAt, bLagMs: bAt === null ? null : now - bAt,
      skewMs: aAt === null || bAt === null ? null : Math.abs(aAt - bAt) });
  }

  function disconnect(reason: string) {
    const ws = active;
    active = null;
    clearInterval(pulse);
    try { ws?.close(); } catch { /* 连接可能尚未建立。 */ }
    emit({ kind: 'disconnect', observedAt: Date.now(), reason });
    if (!stopped) {
      if (ws && onStuck) setTimeout(() => {
        if (!stopped && ws.readyState !== WebSocket.CLOSED) onStuck();
      }, 5000).unref();
      retry = setTimeout(connect, retryMs);
      retryMs = Math.min(30_000, retryMs * 2);
    }
  }

  function connect() {
    if (stopped) return;
    let ws: WebSocket;
    try { active = ws = new WebSocket('wss://api.hyperliquid.xyz/ws'); }
    catch { disconnect('connection'); return; }
    const pending = new Map<string, Leg>(), times = new Map<string, number>();
    let started = Date.now();
    let opened = false, confirmed = false, firstFills = true, lastBook = started, lastPing = started;

    function update(row: Row, now: number) {
      const key = row.coin;
      if (typeof key !== 'string' || !COINS.has(key)) return;
      const symbol = key.slice(key.indexOf(':') + 1), xyz = 'xyz:' + symbol, io = 'io:' + symbol;
      const at = id(row.time) && row.time ? row.time : null;
      const prev = newest.get(key);
      function reject(reason: string) {
        pending.delete(xyz);
        pending.delete(io);
        gap(symbol, reason, now, key === xyz ? at : times.get(xyz) ?? null, key === io ? at : times.get(io) ?? null);
      }
      if (!at || at > now) return reject(at ? 'future' : 'timestamp');
      if (prev !== undefined && at < prev) return reject('reversed');
      if (prev === at) return;
      newest.set(key, at);
      times.set(key, at);
      if (now - at >= TTL_MS) return reject('stale');
      const snapshot = book(row, key);
      if (!snapshot) return reject('invalidBook');
      lastBook = now;
      const bid1k = depth(snapshot.bids), ask1k = depth(snapshot.asks);
      if (!bid1k || !ask1k) return reject('depth');
      pending.set(key, { at, received: now, bid: Number(snapshot.bids[0].price) / 1e8, ask: Number(snapshot.asks[0].price) / 1e8, bid1k, ask1k });
      const a = pending.get(xyz), b = pending.get(io);
      if (!a || !b) return;
      // 本地时钟可能在两条消息之间回拨，合帧时重新核对较早收到的一腿。
      if (Math.max(a.at, b.at, a.received, b.received) > now) return reject('future');
      if (now - Math.min(a.at, b.at) >= TTL_MS) return reject('stale');
      if (Math.abs(a.at - b.at) > 1_000) return reject('skew');
      if (now - (lastSample.get(symbol) ?? -Infinity) < 1_000) return;
      lastSample.set(symbol, now);
      pending.delete(xyz);
      pending.delete(io);
      const sample: ReferenceSample = {
        symbol: pairKey(symbol), ratio: 1, t: now, receivedAt: now, decisionAt: now,
        aAt: a.at, aDepthAt: a.at, aIndex: null, aBid0: a.bid, aAsk0: a.ask, aBid1k: a.bid1k, aAsk1k: a.ask1k,
        bAt: b.at, bDepthAt: b.at, bIndex: null, bBid0: b.bid, bAsk0: b.ask, bBid1k: b.bid1k, bAsk1k: b.ask1k,
      };
      emit({ kind: 'sample', observedAt: now, aReceivedAt: a.received, bReceivedAt: b.received, ...sample });
    }

    ws.onopen = () => {
      if (ws !== active) return;
      opened = true;
      started = lastBook = lastPing = Date.now();
      const subscriptions = [{ type: 'userFills', user: reference, aggregateByTime: false }, { type: 'orderUpdates', user: reference },
        ...Array.from(COINS, coin => ({ type: 'l2Book', coin }))];
      try { for (const subscription of subscriptions) ws.send(JSON.stringify({ method: 'subscribe', subscription })); }
      catch { disconnect('subscribe'); return; }
      emit({ kind: 'connect', observedAt: lastBook });
    };
    ws.onmessage = event => {
      if (ws !== active || !opened) return;
      const now = Date.now();
      let msg: Row | null = null;
      try { if (typeof event.data === 'string' && event.data.length <= 4_194_304) msg = record(JSON.parse(event.data)); }
      catch { /* 帧内容不进入日志。 */ }
      if (!msg) { pending.clear(); gap('', 'invalidFrame', now); return; }
      const data = record(msg.data);
      if (msg.channel === 'l2Book') {
        if (!data || !coin(data.coin)) { pending.clear(); gap('', 'invalidBook', now); return; }
        update(data, now);
      }
      if (msg.channel === 'error') gap('', 'subscription', now);
      if (msg.channel === 'subscriptionResponse') {
        const sub = record(data?.subscription);
        if (sub?.type === 'userFills' && own(sub.user)) confirmed = true;
      }
      if (msg.channel === 'userFills') {
        if (!data || typeof data.user !== 'string') { gap('', 'invalidFill', now); return; }
        if (!own(data.user)) return;
        if (!Array.isArray(data.fills)) { gap('', 'invalidFill', now); return; }
        if (data.isSnapshot !== undefined && typeof data.isSnapshot !== 'boolean') { gap('', 'invalidFill', now); return; }
        confirmed = true;
        const isSnapshot = data.isSnapshot ?? firstFills;
        firstFills = false;
        for (const item of data.fills) {
          const raw = record(item);
          if (!raw || typeof raw.coin !== 'string' || !raw.coin || (raw.user !== undefined && !own(raw.user))) {
            gap('', 'invalidFill', now); continue;
          }
          if (!/^(xyz|io):/.test(raw.coin)) continue;
          const f = fill(raw);
          if (!f) { gap('', 'invalidFill', now); continue; }
          const key = `${f.coin}:${f.at}:${f.tid}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (seen.size > 20_000) seen.delete(seen.values().next().value!);
          emit({ kind: 'fill', observedAt: now, isSnapshot, ...f });
        }
      }
      if (msg.channel === 'orderUpdates' && Array.isArray(msg.data)) for (const item of msg.data) {
        const update = record(item), order = record(update?.order);
        if (!update || !order || !coin(order.coin) || !id(order.oid) || !id(update.statusTimestamp)
          || (update.user !== undefined && !own(update.user)) || (order.user !== undefined && !own(order.user))) continue;
        emit({ kind: 'order', observedAt: now, coin: order.coin, oid: order.oid, at: update.statusTimestamp,
          reduceOnly: typeof order.reduceOnly === 'boolean' ? order.reduceOnly : null });
      }
    };
    ws.onclose = () => { if (active === ws) disconnect('closed'); };
    ws.onerror = () => { if (active === ws) disconnect('error'); };
    pulse = setInterval(() => {
      if (active !== ws) return;
      const now = Date.now();
      if (now < lastBook || now - lastBook >= 20_000 || (!confirmed && now - started >= 30_000)) return disconnect('timeout');
      if (!opened) return;
      if (confirmed && now - started >= 60_000) retryMs = 1_000;
      if (now - lastPing >= 15_000) {
        try { ws.send('{"method":"ping"}'); } catch { disconnect('ping'); return; }
        lastPing = now;
      }
      if (now - started < TTL_MS) return;
      for (const s of SYMBOLS) {
        const a = times.get('xyz:' + s) ?? null, b = times.get('io:' + s) ?? null;
        if (!a || !b || now - Math.min(a, b) >= TTL_MS) gap(s, !a || !b ? 'missingLeg' : 'stale', now, a, b);
      }
    }, 1_000);
  }

  connect();
  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(retry);
    if (active) disconnect('stop');
  };
}
