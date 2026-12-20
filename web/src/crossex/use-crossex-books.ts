import { useEffect, useRef, useState } from 'react';
import { sameSpec } from '../../../src/crossex/book-spec.ts';
import type { Book, BookFrame, BookSpec, Market, Quote } from '../../../src/crossex/market.ts';
import { legacyKoruSymbol } from '../../../src/crossex/pair.ts';
import type { ShortVenue } from '../../../src/crossex/types.ts';

function validBook(book: Book | null) {
  const positive = (text: string) => typeof text === 'string' && /^\d{1,36}(?:\.\d{1,48})?$/.test(text) && Number(text) > 0;
  return book === null || (Number.isSafeInteger(book.at) && [book.bids, book.asks].every(side =>
    Array.isArray(side) && side.length <= 100 && side.every(level =>
      Array.isArray(level) && level.length === 2 && positive(level[0]) && positive(level[1])))
    && !!book.bids.length === !!book.asks.length);
}

export function displayBook(ws: Book | null, rest: Quote | null, now: number, withdrawn = 0, spec?: BookSpec) {
  if ((ws?.native && rest?.bookSpec?.native && ws.native !== rest.bookSpec.native)
    || (spec && rest?.bookSpec && !sameSpec(spec, rest.bookSpec) && now - spec.at < 30_000)) {
    return { book: null, source: '规格待确认', at: undefined };
  }
  const invalidAt = Math.max(withdrawn, rest?.withdrawnAt ?? 0, rest?.bookSpec?.validAfter ?? 0, ws && !ws.bids.length ? ws.at : 0);
  const fresh = (book: Book) => book.at > 0 && book.at <= now + 1000 && now - book.at < 6000
    && book.bids.length > 0 && book.asks.length > 0;
  // Hyperliquid 可能长时间不推同一盘口。REST 也是同一 coin 的 20 档全量，可按源时间取新。
  if (rest?.venue === 'HYPERLIQUID' && ws && fresh(ws) && rest.at > Math.max(invalidAt, ws.at) && fresh(rest) && ws.native) {
    return { book: rest, source: 'REST 更新', at: rest.at };
  }
  if (ws && ws.at > invalidAt && fresh(ws)) return { book: ws, source: 'WS', at: ws.at };
  if (rest && rest.at > invalidAt && fresh(rest)) return { book: rest, source: ws?.bids.length ? 'WS 过期 · REST' : 'REST 回退', at: rest.at };
  if (invalidAt && now - invalidAt < 6000) return { book: null, source: '深度无效', at: invalidAt };
  const at = ws?.at || rest?.at;
  return { book: null, source: at ? '已过期' : '无数据', at };
}

// 独立于状态与预览。SSE 每帧都是完整视图，重连和切腿都从空值开始。
export function useCrossExBooks(
  short: ShortVenue,
  now: number,
  enabled: boolean,
  market: Market | null,
  pair?: { legASymbol: string; legBSymbol: string },
) {
  const pairId = pair ? `${pair.legASymbol}|${pair.legBSymbol}` : `legacy:${short}`;
  const [received, setReceived] = useState<BookFrame | null>(null);
  // 断线只清快照，不能撤回校时或空盘证据，否则较早到达的 REST 会重新生效。
  const clockOffset = useRef(-Infinity);
  const withdrawn = useRef<Record<string, number>>({});
  const knownSpecs = useRef<Record<string, BookSpec>>({});
  const legA = pair?.legASymbol ?? legacyKoruSymbol('GATE');
  const legB = pair?.legBSymbol ?? legacyKoruSymbol(short);
  const buckets = { gate: legA, hedge: legB, rpi: 'RPI:' + (legA.startsWith('GATE_') ? legA : legB) };
  const [status, setStatus] = useState('连接中');
  useEffect(() => {
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    function close() {
      clearTimeout(timer);
      source?.close();
      source = undefined;
    }
    function retry() {
      close();
      setReceived(null);
      setStatus('重连中');
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15_000);
    }
    function connect() {
      close();
      setReceived(null);
      if (!enabled || document.hidden || !navigator.onLine) { setStatus('已暂停'); return; }
      setStatus('连接中');
      const qs = new URLSearchParams({ short });
      if (pair) {
        qs.set('legA', pair.legASymbol);
        qs.set('legB', pair.legBSymbol);
      }
      const current = source = new EventSource('/api/crossex/books?' + qs.toString());
      timer = setTimeout(retry, 8000);
      current.onerror = () => { if (source === current) retry(); };
      current.onmessage = event => {
        if (source !== current) return;
        try {
          const frame: BookFrame = JSON.parse(event.data);
          const matchPair = pair
            ? frame.legASymbol === pair.legASymbol && frame.legBSymbol === pair.legBSymbol
            : frame.short === short && (
              !frame.legASymbol || (
                frame.legASymbol === legacyKoruSymbol('GATE')
                && frame.legBSymbol === legacyKoruSymbol(short)
              )
            );
          if (!matchPair || !Number.isSafeInteger(frame.now)
            || ![frame.gate, frame.rpi, frame.hedge].every(validBook)) return;
          // 缓冲的旧帧不能把行情时钟拨回。页面时钟也会在推送停滞时继续推进。
          clockOffset.current = Math.max(clockOffset.current, frame.now - Date.now());
          for (const key of ['gate', 'rpi', 'hedge'] as const) {
            const book = frame[key];
            const bucket = buckets[key];
            const spec = key === 'rpi' ? undefined : frame.specs?.[key];
            if (spec && Number.isSafeInteger(spec.at) && spec.at <= frame.now + 1000 && spec.at >= (knownSpecs.current[bucket]?.at ?? 0)) {
              knownSpecs.current[bucket] = spec;
            }
            const at = frame.withdrawn?.[key];
            if (Number.isSafeInteger(at) && at <= frame.now + 1000) {
              withdrawn.current[bucket] = Math.max(withdrawn.current[bucket] ?? 0, at);
            }
            if (book && !book.bids.length && book.at <= frame.now + 1000) {
              withdrawn.current[bucket] = Math.max(withdrawn.current[bucket] ?? 0, book.at);
            }
          }
          clearTimeout(timer);
          timer = setTimeout(retry, 6000);
          delay = 1000;
          setStatus('');
          setReceived(frame);
        } catch { retry(); }
      };
    }
    connect();
    document.addEventListener('visibilitychange', connect);
    window.addEventListener('offline', connect);
    window.addEventListener('online', connect);
    return () => {
      close();
      document.removeEventListener('visibilitychange', connect);
      window.removeEventListener('offline', connect);
      window.removeEventListener('online', connect);
    };
  }, [short, enabled, pairId]);
  const local = Date.now();
  clockOffset.current = Math.max(clockOffset.current, now - local);
  const frame = enabled && received && (pair
    ? received.legASymbol === pair.legASymbol && received.legBSymbol === pair.legBSymbol
    : received.short === short && (
      !received.legASymbol || (
        received.legASymbol === legacyKoruSymbol('GATE')
        && received.legBSymbol === legacyKoruSymbol(short)
      )
    )) ? received : null;
  for (const key of ['gate', 'short'] as const) {
    const quote = market?.[key];
    if (!quote?.symbol || quote.symbol !== (key === 'gate' ? legA : legB)) continue;
    const at = Math.max(quote.withdrawnAt ?? 0, quote.bookSpec?.validAfter ?? 0);
    if (Number.isSafeInteger(at) && at <= local + clockOffset.current + 1000) {
      withdrawn.current[quote.symbol] = Math.max(withdrawn.current[quote.symbol] ?? 0, at);
    }
  }
  return { frame, time: local + clockOffset.current, status, specs: knownSpecs.current, withdrawn: {
    gate: withdrawn.current[buckets.gate] ?? 0,
    hedge: withdrawn.current[buckets.hedge] ?? 0,
    rpi: withdrawn.current[buckets.rpi] ?? 0,
  } };
}
