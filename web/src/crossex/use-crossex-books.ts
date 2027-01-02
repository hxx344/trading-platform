import { useEffect, useRef, useState } from 'react';
import { sameSpec } from '../../../src/crossex/book-spec.ts';
import type { Book, BookChange, BookFrame, BookSpec, Market, Quote } from '../../../src/crossex/market.ts';
import { legacyKoruSymbol } from '../../../src/crossex/pair.ts';
import { isTradingVenue, type ShortVenue } from '../../../src/crossex/types.ts';
import { crossReadClock } from './crossex-display.ts';

export type BookTiming = { serverAt: number; startedAt: number; receivedAt: number };

// 服务端在读取后生成 state.now。只有实际观测的时间能跨请求、断线与切组保留。
// REST、试算与账户仍按请求起点计算本轮时效，推送按独立的服务端时间判定。
export function bookTimes(timing: BookTiming, previousOffset: number, local: number) {
  const offset = Math.max(previousOffset, timing.serverAt - timing.receivedAt);
  const streamTime = local + offset;
  const time = Math.max(streamTime, timing.serverAt + Math.max(0, local - timing.startedAt));
  return { offset, streamTime, time };
}

function isPositiveBookDecimal(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const len = text.length;
  if (len === 0 || len > 85) return false;
  let dotIdx = -1;
  let nonZero = false;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 46) {
      if (dotIdx !== -1 || i === 0 || i === len - 1 || i > 36 || len - 1 - i > 48) return false;
      dotIdx = i;
    } else if (code >= 48 && code <= 57) {
      if (code > 48) nonZero = true;
    } else {
      return false;
    }
  }
  if (dotIdx === -1 && len > 36) return false;
  return nonZero;
}

function validSide(side: unknown): side is [string, string][] {
  if (!Array.isArray(side) || side.length > 100) return false;
  for (let i = 0; i < side.length; i++) {
    const level = side[i];
    if (!Array.isArray(level) || level.length !== 2 || !isPositiveBookDecimal(level[0]) || !isPositiveBookDecimal(level[1])) {
      return false;
    }
  }
  return true;
}

export function validBook(book: Book | null): boolean {
  if (book === null) return true;
  if (!Number.isSafeInteger(book.at) || !validSide(book.bids) || !validSide(book.asks)) return false;
  return (book.bids.length > 0) === (book.asks.length > 0);
}

function isDecimalIdUpTo20(id: unknown): id is string {
  if (typeof id !== 'string') return false;
  const len = id.length;
  if (len === 0 || len > 20) return false;
  for (let i = 0; i < len; i++) {
    const code = id.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function compareUintDecimalIds(a: string, b: string): number {
  let ia = 0;
  while (ia < a.length - 1 && a.charCodeAt(ia) === 48) ia++;
  let ib = 0;
  while (ib < b.length - 1 && b.charCodeAt(ib) === 48) ib++;
  const lenA = a.length - ia;
  const lenB = b.length - ib;
  if (lenA !== lenB) return lenA - lenB;
  for (let k = 0; k < lenA; k++) {
    const diff = a.charCodeAt(ia + k) - b.charCodeAt(ib + k);
    if (diff !== 0) return diff;
  }
  return 0;
}

// Deribit、Aster 的 REST 和 WS 使用同一原生序号。记录本轮起点，避免断流重置后
// 上一轮仍在缓存的快照以较大序号抢占新盘，或以相同序号参与回退。
type SeenChange = BookChange & { epochAt?: number };

export function newestChange(now: number, ...observations: (SeenChange | undefined)[]) {
  let newest: SeenChange | undefined;
  for (let i = 0; i < observations.length; i++) {
    const c = observations[i];
    if (!c || !isDecimalIdUpTo20(c.id) || !Number.isSafeInteger(c.at) || c.at <= 0 || c.at > now + 1000) continue;
    if (!newest) {
      newest = c;
      continue;
    }
    if (c.at < (newest.epochAt ?? 0) || c.at <= newest.at - 6000) continue;
    if (c.at >= newest.at + 6000) {
      newest = { ...c, epochAt: c.at };
      continue;
    }
    const idCmp = compareUintDecimalIds(c.id, newest.id);
    if (idCmp > 0 || (idCmp === 0 && (c.empty !== newest.empty ? c.empty : c.at > newest.at))) {
      newest = newest.epochAt ? { ...c, epochAt: newest.epochAt } : c;
    }
  }
  return newest;
}

export function displayBook(ws: Book | null, rest: Quote | null, times: number | ReturnType<typeof bookTimes>,
  withdrawn = 0, spec?: BookSpec, previousRest?: BookSpec, seen?: SeenChange) {
  const now = typeof times === 'number' ? times : times.time;
  const streamTime = typeof times === 'number' ? times : times.streamTime;
  const recent = previousRest && now - previousRest.at < 30_000 ? previousRest : undefined;
  const expected = rest?.bookSpec ?? recent;
  const nativeSpec = rest?.venue && (rest.venue === 'LIGHTER' || rest.venue === 'ASTER' || !isTradingVenue(rest.venue));
  const validSpec = (s?: BookSpec) => s?.native && s.at <= streamTime + 1000 && now - s.at < 30_000;
  if ((ws?.native && expected?.native && ws.native !== expected.native)
    || (nativeSpec && ws && (!validSpec(spec) || ws.native !== spec?.native))
    || (nativeSpec && recent && expected && !sameSpec(recent, expected))
    || (spec && expected && !sameSpec(spec, expected) && now - spec.at < 30_000)) {
    return { book: null, source: '规格待确认', at: undefined };
  }
  if (nativeSpec && (!validSpec(rest?.bookSpec) || rest?.halted)) {
    return { book: null, source: rest?.halted ? '暂停交易' : '规格不可用', at: rest?.withdrawnAt };
  }
  const invalidAt = Math.max(withdrawn, rest?.withdrawnAt ?? 0, rest?.bookSpec?.validAfter ?? 0, ws && !ws.bids.length ? ws.at : 0);
  const latest = newestChange(streamTime, seen, ws?.change, rest?.change);
  const fresh = (book: Book, time: number) => (!latest || (!latest.empty && book.change?.id === latest.id
    && book.change.at >= (latest.epochAt ?? 0)))
    && validBook(book)
    && book.at > 0 && book.at <= streamTime + 1000 && time - book.at < 6000
    && book.bids.length > 0 && book.asks.length > 0;
  // 原生 REST 有源时刻时可取更新的同合约快照。请求时间不能抢占仍有效的 WS。
  const allowRest = !nativeSpec || validSpec(rest?.bookSpec);
  if (rest && (rest.venue === 'HYPERLIQUID' || (nativeSpec && allowRest && !rest.bookTimeSource))
    && ws && fresh(ws, streamTime) && rest.at > Math.max(invalidAt, ws.at) && fresh(rest, now) && ws.native) {
    return { book: rest, source: 'REST 更新', at: rest.at };
  }
  if (ws && ws.at > invalidAt && fresh(ws, streamTime)) return { book: ws, source: 'WS', at: ws.at };
  if (rest && allowRest && rest.at > invalidAt && fresh(rest, now)) return { book: rest, source: ws?.bids.length ? 'WS 过期 · REST' : 'REST 回退', at: rest.at };
  if (invalidAt && streamTime - invalidAt < 6000) return { book: null, source: '深度无效', at: invalidAt };
  const at = ws?.at || rest?.at;
  return { book: null, source: at ? '已过期' : '无数据', at };
}

// 普通盘空侧只撤普通盘。面值与小数张规格属于合约，变化时也要撤销含 RPI 盘。
export function rememberWithdrawals(memory: Record<string, number>, quote: Quote, now: number) {
  const symbol = quote.symbol;
  if (!symbol) return;
  const remember = (key: string, at = 0) => {
    if (Number.isSafeInteger(at) && at > (memory[key] ?? 0) && at <= now + 1000) memory[key] = at;
  };
  remember(symbol, quote.withdrawnAt);
  remember(symbol, quote.bookSpec?.validAfter);
  if (quote.venue === 'GATE') remember('RPI:' + symbol, quote.bookSpec?.validAfter);
}

function sameLevels(a: [string, string][], b: [string, string][]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false;
  }
  return true;
}

function sameBook(a: Book | null, b: Book | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.at === b.at
    && a.native === b.native
    && a.change?.id === b.change?.id
    && a.change?.at === b.change?.at
    && a.change?.empty === b.change?.empty
    && sameLevels(a.bids, b.bids)
    && sameLevels(a.asks, b.asks);
}

function sameSpecEntry(a?: BookSpec, b?: BookSpec): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.at === b.at && a.validAfter === b.validAfter && sameSpec(a, b);
}

function sameChangeEntry(a?: BookChange, b?: BookChange): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.at === b.at && a.empty === b.empty;
}

function sameBookFrame(prev: BookFrame | null, next: BookFrame): boolean {
  if (!prev) return false;
  return prev.short === next.short
    && prev.legASymbol === next.legASymbol
    && prev.legBSymbol === next.legBSymbol
    && sameBook(prev.gate, next.gate)
    && sameBook(prev.rpi, next.rpi)
    && sameBook(prev.hedge, next.hedge)
    && (prev.withdrawn?.gate ?? 0) === (next.withdrawn?.gate ?? 0)
    && (prev.withdrawn?.rpi ?? 0) === (next.withdrawn?.rpi ?? 0)
    && (prev.withdrawn?.hedge ?? 0) === (next.withdrawn?.hedge ?? 0)
    && sameSpecEntry(prev.specs?.gate, next.specs?.gate)
    && sameSpecEntry(prev.specs?.hedge, next.specs?.hedge)
    && sameChangeEntry(prev.changes?.gate, next.changes?.gate)
    && sameChangeEntry(prev.changes?.hedge, next.changes?.hedge);
}

// 独立于状态与预览。仅同一订阅因标签隐藏暂停时保留展示帧，仍由 displayBook 校验时效与撤盘。
export function useCrossExBooks(
  short: ShortVenue,
  timing: BookTiming,
  enabled: boolean,
  market: Market | null,
  pair?: { legASymbol: string; legBSymbol: string },
) {
  const pairId = pair ? `${pair.legASymbol}|${pair.legBSymbol}` : `legacy:${short}`;
  const [received, setReceived] = useState<BookFrame | null>(null);
  const receivedRef = useRef<BookFrame | null>(null);
  // 断线只清快照，不能撤回校时或空盘证据，否则较早到达的 REST 会重新生效。
  const clockOffset = useRef(-Infinity);
  const withdrawn = useRef<Record<string, number>>({});
  const changes = useRef<Record<string, SeenChange | undefined>>({});
  const knownSpecs = useRef<Record<string, BookSpec>>({});
  const restSpecs = useRef<Record<string, BookSpec>>({});
  const legA = pair?.legASymbol ?? legacyKoruSymbol('GATE');
  const legB = pair?.legBSymbol ?? legacyKoruSymbol(short);
  const buckets = { gate: legA, hedge: legB, rpi: 'RPI:' + (legA.startsWith('GATE_') ? legA : legB) };
  const [status, setStatus] = useState('连接中');
  useEffect(() => {
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    function clearFrame() {
      receivedRef.current = null;
      setReceived(null);
    }
    function close() {
      clearTimeout(timer);
      source?.close();
      source = undefined;
    }
    function retry() {
      close();
      clearFrame();
      setStatus('重连中');
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15_000);
    }
    function connect(resume = false) {
      close();
      if (!resume) clearFrame();
      if (!enabled || document.hidden || !navigator.onLine) { setStatus('已暂停'); return; }
      setStatus('连接中');
      const qs = new URLSearchParams({ short });
      if (pair) {
        qs.set('legA', pair.legASymbol);
        qs.set('legB', pair.legBSymbol);
      }
      const current = source = new EventSource('/api/crossex/books?' + qs.toString());
      // 仅对握手建立前的连接阶段施加 8s 超时；连接存活（readyState === OPEN）的低频静默期由 displayBook 6s 时效门控，不主动断开重连闪烁。
      timer = setTimeout(() => {
        if (source === current && current.readyState !== EventSource.OPEN) retry();
      }, 8000);
      current.onopen = () => {
        if (source !== current) return;
        clearTimeout(timer);
        delay = 1000;
        setStatus(prev => (prev ? '' : prev));
      };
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
          const prevOffset = clockOffset.current;
          const local = crossReadClock();
          const nextOffset = frame.now - local;
          clockOffset.current = Math.max(prevOffset, nextOffset);
          const clockJumped = nextOffset > prevOffset + 500;
          for (const key of ['gate', 'rpi', 'hedge'] as const) {
            const book = frame[key];
            const bucket = buckets[key];
            const spec = key === 'rpi' ? undefined : frame.specs?.[key];
            if (spec && Number.isSafeInteger(spec.at) && spec.at <= frame.now + 1000 && spec.at >= (knownSpecs.current[bucket]?.at ?? 0)) {
              knownSpecs.current[bucket] = spec;
            }
            if (key !== 'rpi') {
              changes.current[bucket] = newestChange(local + clockOffset.current, changes.current[bucket], frame.changes?.[key], book?.change);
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
          delay = 1000;
          setStatus(prev => (prev ? '' : prev));
          if (clockJumped || !sameBookFrame(receivedRef.current, frame)) {
            receivedRef.current = frame;
            setReceived(frame);
          }
        } catch { retry(); }
      };
    }
    function handleEnvChange() {
      if (!enabled || document.hidden || !navigator.onLine) {
        close();
        if (!enabled || !navigator.onLine) clearFrame();
        setStatus('已暂停');
        return;
      }
      delay = 1000;
      if (!source) connect(true);
    }
    connect();
    document.addEventListener('visibilitychange', handleEnvChange);
    window.addEventListener('offline', handleEnvChange);
    window.addEventListener('online', handleEnvChange);
    return () => {
      close();
      document.removeEventListener('visibilitychange', handleEnvChange);
      window.removeEventListener('offline', handleEnvChange);
      window.removeEventListener('online', handleEnvChange);
    };
  }, [short, enabled, pairId]);
  const times = bookTimes(timing, clockOffset.current, crossReadClock());
  clockOffset.current = times.offset;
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
    if (quote.bookSpec && quote.bookSpec.at >= (restSpecs.current[quote.symbol]?.at ?? 0)) {
      restSpecs.current[quote.symbol] = quote.bookSpec;
    }
    changes.current[quote.symbol] = newestChange(times.streamTime, changes.current[quote.symbol], quote.change);
    rememberWithdrawals(withdrawn.current, quote, times.streamTime);
  }
  return { frame, changes: changes.current, times, status, specs: knownSpecs.current, restSpecs: restSpecs.current, withdrawn: {
    gate: withdrawn.current[buckets.gate] ?? 0,
    hedge: withdrawn.current[buckets.hedge] ?? 0,
    rpi: withdrawn.current[buckets.rpi] ?? 0,
  } };
}
