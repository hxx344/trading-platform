// On-demand ASTER public partial book depth & mark price stream (`<symbol>@depth10@100ms/<symbol>@markPrice@1s`)
// with automatic fallback to `<symbol>@depth10@500ms` if the 100ms combined stream fails or yields no depth frames.
// Shares the same 30s application-layer LIST_SUBSCRIPTIONS keepalive and 95s silence detection verified in stream.ts,
// connects only while active running unwind tasks exist, and clears its cache immediately on any close/error/malformed frame.
import { ADL_SYMBOL } from '../adl-contracts.ts';
import { cmp, decimal, isZero, type Sign } from '../decimal.ts';
import { isRecord } from '../live/http.ts';
import type { SocketLike } from '../service/stream.ts';
import type { AsterDepth } from './trading.ts';

export const DEPTH_STREAM_BASE = 'wss://fstream.asterdex.com/ws/';
export const COMBINED_STREAM_BASE = 'wss://fstream.asterdex.com/stream?streams=';
const MAX_DEPTH_MESSAGE = 64 * 1024;
const MAX_DEPTH_LEVELS = 100;
const KEEPALIVE_MS = 30_000;
const SILENT_MS = 95_000;
const RECONNECT_MS = (23 * 60 + 50) * 60_000;
const OPEN_TIMEOUT_MS = 10_000;
const FIRST_DEPTH_TIMEOUT_MS = 5_000;
const CLOSE_GRACE_MS = 3_000;
const RETRY_INITIAL_MS = 500;
const RETRY_MAX_MS = 30_000;
const STABLE_MS = 30_000;

export interface AsterMarkPrice {
  symbol: string;
  markPrice: string;
  venueTime: number;
  receivedAt: number;
}

export interface DepthSnapshotEntry {
  depth: AsterDepth;
  version: number;
}

export interface MarkSnapshotEntry {
  mark: AsterMarkPrice;
  version: number;
}

export type DepthFrameResult =
  | { kind: 'control'; odd: boolean }
  | { kind: 'depth'; depth: AsterDepth }
  | { kind: 'mark'; mark: AsterMarkPrice }
  | { kind: 'invalid'; reason: string };

export interface AsterDepthStreamOptions {
  heartbeatMs?: number;
  silentMs?: number;
  reconnectMs?: number;
  openTimeoutMs?: number;
  firstDepthTimeoutMs?: number;
  closeGraceMs?: number;
  retryInitialMs?: number;
  retryMaxMs?: number;
  stableMs?: number;
  connect?: (url: string) => SocketLike;
  now?: () => number;
  log?: (line: string) => void;
}

export interface AsterDepthStream {
  syncSymbols(symbols: Iterable<string>): void;
  latest(symbol: string, maxAgeMs: number): DepthSnapshotEntry | null;
  latestMark(symbol: string, maxAgeMs: number): MarkSnapshotEntry | null;
  subscribe(listener: (symbol: string, entry: DepthSnapshotEntry) => void): () => void;
  subscribeMark(listener: (symbol: string, entry: MarkSnapshotEntry) => void): () => void;
  close(): void;
}

const clip = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max) : '';

function parseDecimalText(value: unknown, sign: Sign): string | null {
  const textual = typeof value === 'number' && Number.isFinite(value) && !/e/i.test(String(value)) ? String(value) : value;
  if (typeof textual !== 'string') return null;
  try {
    return decimal(textual, sign);
  } catch {
    return null;
  }
}

function parseNonNegInt(value: unknown): number | null {
  const parsed = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function parseBookSide(raw: unknown, label: string): { ok: true; levels: [string, string][] } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length > MAX_DEPTH_LEVELS) {
    return { ok: false, reason: `盘口${label}档位无效` };
  }
  const levels: [string, string][] = [];
  for (const item of raw) {
    if (!Array.isArray(item) || item.length < 2) return { ok: false, reason: `盘口${label}档位格式错误` };
    const price = parseDecimalText(item[0], 'positive');
    const qty = parseDecimalText(item[1], 'nonnegative');
    if (price === null || qty === null) return { ok: false, reason: `盘口${label}价格或数量无效` };
    if (!isZero(qty)) levels.push([price, qty]);
  }
  return { ok: true, levels };
}

/** Validates and normalizes one incoming WebSocket frame from ASTER combined or raw depth/mark streams. */
export function parseDepthStreamFrame(symbol: string, data: unknown, receivedAt: number): DepthFrameResult {
  if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_DEPTH_MESSAGE) {
    return { kind: 'invalid', reason: '盘口推送消息无效或超长' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return { kind: 'invalid', reason: '盘口推送消息不是有效 JSON' };
  }
  if (!isRecord(parsed)) {
    return { kind: 'invalid', reason: '盘口推送消息格式不是对象' };
  }
  if (parsed.e === undefined && !('stream' in parsed) && !('data' in parsed) && ['id', 'result', 'error', 'code'].some(key => key in parsed)) {
    const odd = typeof parsed.id !== 'number' || 'error' in parsed || 'code' in parsed;
    return { kind: 'control', odd };
  }

  let payload: Record<string, unknown> = parsed;
  if ('stream' in parsed || 'data' in parsed) {
    if (typeof parsed.stream !== 'string' || !isRecord(parsed.data)) {
      return { kind: 'invalid', reason: '盘口合并流合约或载荷无效' };
    }
    const prefix = `${symbol.toLowerCase()}@`;
    if (!parsed.stream.toLowerCase().startsWith(prefix)) {
      return { kind: 'invalid', reason: '盘口合并流合约与订阅不一致' };
    }
    payload = parsed.data;
  }

  if (payload.e === 'markPriceUpdate') {
    if (typeof payload.s !== 'string' || payload.s.toUpperCase() !== symbol.toUpperCase()) {
      return { kind: 'invalid', reason: '标记价推送合约与订阅不一致' };
    }
    const markPrice = parseDecimalText(payload.p, 'positive');
    if (markPrice === null) return { kind: 'invalid', reason: '标记价推送价格无效' };
    const venueTime = parseNonNegInt(payload.E ?? 0);
    if (venueTime === null) return { kind: 'invalid', reason: '标记价推送时间无效' };
    return {
      kind: 'mark',
      mark: { symbol, markPrice, venueTime, receivedAt },
    };
  }

  if (payload.e !== undefined && payload.e !== 'depthUpdate') {
    return { kind: 'invalid', reason: '盘口推送事件类型无效' };
  }
  if (payload.s !== undefined) {
    if (typeof payload.s !== 'string' || payload.s.toUpperCase() !== symbol.toUpperCase()) {
      return { kind: 'invalid', reason: '盘口推送合约与订阅不一致' };
    }
  }
  const bidsParsed = parseBookSide(payload.b ?? payload.bids, '买盘');
  if (!bidsParsed.ok) return { kind: 'invalid', reason: bidsParsed.reason };
  const asksParsed = parseBookSide(payload.a ?? payload.asks, '卖盘');
  if (!asksParsed.ok) return { kind: 'invalid', reason: asksParsed.reason };

  bidsParsed.levels.sort((x, y) => cmp(y[0], x[0]));
  asksParsed.levels.sort((x, y) => cmp(x[0], y[0]));

  const rawSeq = payload.u ?? payload.lastUpdateId;
  let lastUpdateId: number | null = null;
  if (rawSeq !== undefined && rawSeq !== null) {
    lastUpdateId = parseNonNegInt(rawSeq);
    if (lastUpdateId === null) return { kind: 'invalid', reason: '盘口深度序号无效' };
  }
  const venueTime = parseNonNegInt(payload.T ?? payload.E ?? 0);
  if (venueTime === null) return { kind: 'invalid', reason: '盘口交易所时间无效' };

  return {
    kind: 'depth',
    depth: {
      symbol,
      bids: bidsParsed.levels,
      asks: asksParsed.levels,
      lastUpdateId,
      venueTime,
      receivedAt,
    },
  };
}

interface SymbolSubscription {
  symbol: string;
  stopped: boolean;
  connected: boolean;
  latest: DepthSnapshotEntry | null;
  latestMark: MarkSnapshotEntry | null;
  fallbackLegacy: boolean;
  fastFailuresWithoutDepth: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryResolve: (() => void) | null;
  endSession: (() => void) | null;
}

/** Creates an on-demand public depth & mark price WebSocket manager keyed by contract symbol. */
export function createAsterDepthStream({
  heartbeatMs = KEEPALIVE_MS,
  silentMs = SILENT_MS,
  reconnectMs = RECONNECT_MS,
  openTimeoutMs = OPEN_TIMEOUT_MS,
  firstDepthTimeoutMs = FIRST_DEPTH_TIMEOUT_MS,
  closeGraceMs = CLOSE_GRACE_MS,
  retryInitialMs = RETRY_INITIAL_MS,
  retryMaxMs = RETRY_MAX_MS,
  stableMs = STABLE_MS,
  connect = url => new WebSocket(url) as unknown as SocketLike,
  now = Date.now,
  log = line => process.stderr.write(`${line}\n`),
}: AsterDepthStreamOptions = {}): AsterDepthStream {
  let closed = false;
  let versionSeq = 0;
  let markVersionSeq = 0;
  const subs = new Map<string, SymbolSubscription>();
  const listeners = new Set<(symbol: string, entry: DepthSnapshotEntry) => void>();
  const markListeners = new Set<(symbol: string, entry: MarkSnapshotEntry) => void>();

  const clearCache = (sub: SymbolSubscription) => {
    sub.connected = false;
    sub.latest = null;
    sub.latestMark = null;
  };

  const stopSub = (sub: SymbolSubscription) => {
    if (sub.stopped) return;
    sub.stopped = true;
    clearCache(sub);
    if (sub.retryTimer) {
      clearTimeout(sub.retryTimer);
      sub.retryTimer = null;
    }
    const wakeRetry = sub.retryResolve;
    sub.retryResolve = null;
    wakeRetry?.();
    sub.endSession?.();
  };

  const waitRetry = (sub: SymbolSubscription, ms: number) => new Promise<void>(resolve => {
    if (closed || sub.stopped) { resolve(); return; }
    const finish = () => {
      sub.retryTimer = null;
      sub.retryResolve = null;
      resolve();
    };
    sub.retryResolve = finish;
    sub.retryTimer = setTimeout(finish, ms);
  });

  function runSession(sub: SymbolSubscription, opened: { at: number | null }, sessionState: { gotDepth: boolean }): Promise<void> {
    return new Promise((resolve, reject) => {
      const encoded = encodeURIComponent(sub.symbol.toLowerCase());
      const isCombined = !sub.fallbackLegacy;
      const url = isCombined
        ? `${COMBINED_STREAM_BASE}${encoded}@depth10@100ms/${encoded}@markPrice@1s`
        : `${DEPTH_STREAM_BASE}${encoded}@depth10@500ms`;
      let socket: SocketLike;
      try {
        socket = connect(url);
      } catch (error) {
        reject(error instanceof Error ? error : new Error('无法创建盘口推送连接'));
        return;
      }

      let openedAt: number | null = null;
      let ended = false;
      let lastInbound = 0;
      let lastDepthAt = 0;
      let lastBeat = 0;
      let beats = 0;
      let answered = false;
      let hasDepthFrame = false;
      let hasMarkFrame = false;
      let oddAnswer = false;
      let errorText: string | null = null;
      let prevLastUpdateId: number | null = null;
      let prevMarkVenueTime: number | null = null;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let firstDepthTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (error?: Error) => {
        if (ended) return;
        ended = true;
        clearInterval(timer);
        clearTimeout(openTimer);
        clearTimeout(firstDepthTimer);
        clearTimeout(graceTimer);
        if (sub.endSession === stopNow) sub.endSession = null;
        clearCache(sub);
        try { socket.close(); } catch { /* already closed */ }
        if (error) reject(error);
        else resolve();
      };
      const stopNow = () => finish();
      sub.endSession = stopNow;

      const lost = (what: string, detail: string[] = []): Error => {
        const parts = [...detail, ...(openedAt === null ? [] : [`已连接 ${Math.round((now() - openedAt) / 1000)} 秒`])];
        return new Error(parts.length ? `${what}（${parts.join('，')}）` : what);
      };

      const openTimer = setTimeout(() => finish(new Error('连接超时')), openTimeoutMs);
      const checkMs = Math.max(10, Math.min(1_000, Math.floor(Math.min(heartbeatMs, silentMs) / 4)));
      const timer = setInterval(() => {
        if (closed || sub.stopped) return finish();
        if (openedAt === null) return;
        if (now() - openedAt >= reconnectMs) return finish();
        if ((answered || hasDepthFrame || hasMarkFrame) && now() - lastInbound >= silentMs) {
          return finish(lost('连接无响应', [`${Math.round((now() - lastInbound) / 1000)} 秒没有收到消息`]));
        }
        if (hasDepthFrame && now() - lastDepthAt >= silentMs) {
          return finish(lost('盘口深度无响应', [`${Math.round((now() - lastDepthAt) / 1000)} 秒没有收到深度推送`]));
        }
        if (now() - lastBeat >= heartbeatMs) {
          lastBeat = now();
          beats += 1;
          try {
            socket.send(JSON.stringify({ method: 'LIST_SUBSCRIPTIONS', id: beats }));
          } catch {
            return finish(lost('保活发送失败'));
          }
        }
      }, checkMs);

      socket.addEventListener('open', () => {
        if (ended || closed || sub.stopped) return;
        clearTimeout(openTimer);
        opened.at = openedAt = lastInbound = lastBeat = now();
        sub.connected = true;
        if (isCombined && firstDepthTimeoutMs > 0) {
          firstDepthTimer = setTimeout(() => {
            if (ended || closed || sub.stopped || hasDepthFrame) return;
            sub.fallbackLegacy = true;
            log(`盘口推送 ${sub.symbol} 100ms 合并流首帧深度超时，回退 500ms 盘口流`);
            finish(new Error('100ms 合并流首帧深度超时，回退 500ms 盘口流'));
          }, firstDepthTimeoutMs);
        }
      });

      socket.addEventListener('close', ({ code, reason }) => {
        clearCache(sub);
        const detail = [
          ...(typeof code === 'number' ? [`代码 ${code}${clip(reason, 60) ? ` ${clip(reason, 60)}` : ''}`] : []),
          ...(errorText ? [errorText] : []),
        ];
        finish(lost(errorText !== null ? '连接出错' : '连接被关闭', detail));
      });

      socket.addEventListener('error', ({ message }) => {
        clearCache(sub);
        if (ended || errorText !== null) return;
        errorText = clip(message, 80);
        graceTimer = setTimeout(() => finish(lost('连接出错', errorText ? [errorText] : [])), closeGraceMs);
      });

      socket.addEventListener('message', ({ data }) => {
        if (ended || closed || sub.stopped) return;
        lastInbound = now();
        const parsed = parseDepthStreamFrame(sub.symbol, data, lastInbound);
        if (parsed.kind === 'invalid') {
          clearCache(sub);
          return finish(new Error(parsed.reason));
        }
        if (parsed.kind === 'control') {
          answered = true;
          if (parsed.odd && !oddAnswer) {
            oddAnswer = true;
            log(`盘口推送 ${sub.symbol} 保活应答格式不同：${clip(data, 120)}`);
          }
          return;
        }
        if (parsed.kind === 'mark') {
          hasMarkFrame = true;
          if (parsed.mark.venueTime > 0) {
            if (prevMarkVenueTime !== null && parsed.mark.venueTime < prevMarkVenueTime) return;
            prevMarkVenueTime = parsed.mark.venueTime;
          }
          if (!sub.connected) return;
          const entry: MarkSnapshotEntry = { mark: parsed.mark, version: ++markVersionSeq };
          sub.latestMark = entry;
          for (const listener of markListeners) {
            try { listener(sub.symbol, entry); } catch { /* keep stream isolation */ }
          }
          return;
        }
        hasDepthFrame = true;
        sessionState.gotDepth = true;
        lastDepthAt = lastInbound;
        clearTimeout(firstDepthTimer);
        if (parsed.depth.lastUpdateId !== null) {
          if (prevLastUpdateId !== null && parsed.depth.lastUpdateId < prevLastUpdateId) return;
          prevLastUpdateId = parsed.depth.lastUpdateId;
        }
        if (!sub.connected) return;
        const entry: DepthSnapshotEntry = { depth: parsed.depth, version: ++versionSeq };
        sub.latest = entry;
        for (const listener of listeners) {
          try { listener(sub.symbol, entry); } catch { /* keep stream isolation */ }
        }
      });
    });
  }

  async function runSymbolLoop(sub: SymbolSubscription): Promise<void> {
    let retry = retryInitialMs;
    while (!closed && !sub.stopped) {
      const opened: { at: number | null } = { at: null };
      const sessionState = { gotDepth: false };
      const wasCombined = !sub.fallbackLegacy;
      try {
        await runSession(sub, opened, sessionState);
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 160) : '未知错误';
        if (!closed && !sub.stopped) log(`盘口推送 ${sub.symbol} 断开：${reason}`);
      }
      clearCache(sub);
      if (closed || sub.stopped) return;
      if (sessionState.gotDepth) {
        sub.fastFailuresWithoutDepth = 0;
      } else if (wasCombined) {
        if (sub.fallbackLegacy) {
          retry = retryInitialMs;
        } else {
          sub.fastFailuresWithoutDepth += 1;
          if (sub.fastFailuresWithoutDepth >= 2) {
            sub.fallbackLegacy = true;
            retry = retryInitialMs;
            log(`盘口推送 ${sub.symbol} 100ms 合并流连续失败，自动回退 500ms 盘口流`);
          }
        }
      }
      if (opened.at !== null && now() - opened.at >= stableMs && sessionState.gotDepth) retry = retryInitialMs;
      await waitRetry(sub, retry);
      retry = Math.min(retry * 2, retryMaxMs);
    }
  }

  return {
    syncSymbols(symbols: Iterable<string>): void {
      if (closed) return;
      const wanted = new Set<string>();
      for (const sym of symbols) {
        if (typeof sym === 'string' && ADL_SYMBOL.test(sym)) wanted.add(sym);
      }
      for (const [sym, sub] of subs) {
        if (!wanted.has(sym)) {
          stopSub(sub);
          subs.delete(sym);
        }
      }
      for (const sym of wanted) {
        if (subs.has(sym)) continue;
        const sub: SymbolSubscription = {
          symbol: sym,
          stopped: false,
          connected: false,
          latest: null,
          latestMark: null,
          fallbackLegacy: false,
          fastFailuresWithoutDepth: 0,
          retryTimer: null,
          retryResolve: null,
          endSession: null,
        };
        subs.set(sym, sub);
        void runSymbolLoop(sub);
      }
    },

    latest(symbol: string, maxAgeMs: number): DepthSnapshotEntry | null {
      if (closed) return null;
      const sub = subs.get(symbol);
      if (!sub || sub.stopped || !sub.connected || !sub.latest) return null;
      if (now() - sub.latest.depth.receivedAt > maxAgeMs) return null;
      return sub.latest;
    },

    latestMark(symbol: string, maxAgeMs: number): MarkSnapshotEntry | null {
      if (closed) return null;
      const sub = subs.get(symbol);
      if (!sub || sub.stopped || !sub.connected || !sub.latestMark) return null;
      if (now() - sub.latestMark.mark.receivedAt > maxAgeMs) return null;
      return sub.latestMark;
    },

    subscribe(listener: (symbol: string, entry: DepthSnapshotEntry) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    subscribeMark(listener: (symbol: string, entry: MarkSnapshotEntry) => void): () => void {
      markListeners.add(listener);
      return () => { markListeners.delete(listener); };
    },

    close(): void {
      if (closed) return;
      closed = true;
      for (const sub of subs.values()) stopSub(sub);
      subs.clear();
      listeners.clear();
      markListeners.clear();
    },
  };
}
