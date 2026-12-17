import { useEffect, useState } from 'react';
import type { Book, BookFrame, Quote } from '../../src/crossex/market.ts';
import type { ShortVenue } from '../../src/crossex/types.ts';

function validBook(book: Book | null) {
  const positive = (text: string) => typeof text === 'string' && /^\d{1,36}(?:\.\d{1,48})?$/.test(text) && Number(text) > 0;
  return book === null || (Number.isSafeInteger(book.at) && [book.bids, book.asks].every(side =>
    Array.isArray(side) && side.length > 0 && side.length <= 100 && side.every(level =>
      Array.isArray(level) && level.length === 2 && positive(level[0]) && positive(level[1]))));
}

export function displayBook(ws: Book | null, rest: Quote | null, now: number) {
  const fresh = (book: Book) => book.at > 0 && book.at <= now + 1000 && now - book.at < 6000
    && book.bids.length > 0 && book.asks.length > 0;
  if (ws && fresh(ws)) return { book: ws, source: 'WS', at: ws.at };
  if (rest && fresh(rest)) return { book: rest, source: ws ? 'WS 过期 · REST' : 'REST 回退', at: rest.at };
  const at = ws?.at || rest?.at;
  return { book: null, source: at ? '已过期' : '无数据', at };
}

// 独立于状态与预览。SSE 每帧都是完整视图，重连和切腿都从空值开始。
export function useCrossExBooks(short: ShortVenue, now: number, enabled: boolean) {
  const [received, setReceived] = useState<{ frame: BookFrame; offset: number } | null>(null);
  const [status, setStatus] = useState('连接中');
  useEffect(() => {
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000, offset = -Infinity;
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
      const current = source = new EventSource('/api/crossex/books?short=' + short);
      timer = setTimeout(retry, 8000);
      current.onerror = () => { if (source === current) retry(); };
      current.onmessage = event => {
        if (source !== current) return;
        try {
          const frame: BookFrame = JSON.parse(event.data);
          if (frame.short !== short || !Number.isSafeInteger(frame.now)
            || ![frame.gate, frame.rpi, frame.hedge].every(validBook)) return;
          // 缓冲的旧帧不能把行情时钟拨回。页面时钟也会在推送停滞时继续推进。
          offset = Math.max(offset, frame.now - Date.now());
          clearTimeout(timer);
          timer = setTimeout(retry, 6000);
          delay = 1000;
          setStatus('');
          setReceived({ frame, offset });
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
  }, [short, enabled]);
  if (enabled && received?.frame.short === short) {
    return { frame: received.frame, time: Math.max(now, Date.now() + received.offset), status };
  }
  return { frame: null, time: now, status };
}
