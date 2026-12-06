// 以太坊低延迟区块头监听器：Node 24 原生 WebSocket eth_subscribe(["newHeads"]) + 指数退避重连 + HTTP 轮询无缝兜底（L206）。
// 关键保障：
// 1) 新块号单调去重，WS 推送毫秒级触发 onNewBlock；
// 2) WS 断线/异常时按 1s -> 2s -> 4s -> 10s -> 30s 指数退避自动重连，期间立即开启短间隔 HTTP 轮询不漏块；
// 3) 收到 WS 新块后自动暂停 HTTP 兜底轮询；
// 4) stop() 彻底摘除全部监听器、关闭 WebSocket、清空心跳/重连/轮询计时器并中止在途请求，严守 L206 零泄漏。
import { anySignal } from '../any-signal.mjs';
import { quantity } from '../mev/codec.ts';
import { sanitizeEndpointLabel, sanitizeFlashLoopError, validWsRpcUrl } from './flash-loop-types.ts';

export const DEFAULT_RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 10_000, 30_000] as const;
export const DEFAULT_HTTP_POLL_FALLBACK_MS = 2_500;
export const DEFAULT_WS_HEARTBEAT_MS = 25_000;
export const DEFAULT_WS_STALE_MS = 45_000;
export const DEFAULT_WS_CONNECT_TIMEOUT_MS = 10_000;

export type BlockHeadWatcherState = 'stopped' | 'connecting' | 'ws_connected' | 'http_fallback';

export interface BlockHeadWatcherStatus {
  state: BlockHeadWatcherState;
  wsConfigured: boolean;
  wsConnected: boolean;
  fallbackPolling: boolean;
  lastBlockNumber: number | null;
  lastBlockAt: number | null;
  lastSource: 'ws' | 'http' | null;
  reconnectAttempts: number;
  lastError: string | null;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface BlockHeadWatcherOptions {
  wsUrl?: string | null;
  httpPollFallbackMs?: number;
  readLatestBlock: (signal?: AbortSignal) => Promise<number | null>;
  onNewBlock: (blockNumber: number, receivedAt: number, source: 'ws' | 'http') => void | Promise<void>;
  onStatusChange?: (status: BlockHeadWatcherStatus) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  WebSocketImpl?: WebSocketConstructor;
  reconnectBackoffMs?: readonly number[];
  heartbeatMs?: number;
  staleWsMs?: number;
  connectTimeoutMs?: number;
  now?: () => number;
}

export interface BlockHeadWatcher {
  start(): void;
  stop(): void;
  getStatus(): BlockHeadWatcherStatus;
  isRunning(): boolean;
}

const WS_OPEN = 1;

function decodeWsMessageData(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (data instanceof Uint8Array) return Buffer.from(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return null;
}

function parseHexBlockNumber(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  try {
    const big = quantity(value);
    if (big <= 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(big);
  } catch {
    return null;
  }
}

export function createBlockHeadWatcher(options: BlockHeadWatcherOptions): BlockHeadWatcher {
  const rawWsUrl = typeof options.wsUrl === 'string' ? options.wsUrl.trim() : '';
  if (rawWsUrl.length > 0 && !validWsRpcUrl(rawWsUrl)) {
    throw new TypeError('无效的 WebSocket RPC URL');
  }
  const wsUrl = rawWsUrl.length > 0 ? rawWsUrl : null;
  const wsLabel = wsUrl ? sanitizeEndpointLabel(wsUrl) : null;
  const now = options.now ?? Date.now;
  const httpPollFallbackMs = Math.max(50, Math.floor(options.httpPollFallbackMs ?? DEFAULT_HTTP_POLL_FALLBACK_MS));
  const backoffSchedule = options.reconnectBackoffMs && options.reconnectBackoffMs.length > 0
    ? options.reconnectBackoffMs
    : DEFAULT_RECONNECT_BACKOFF_MS;
  const heartbeatMs = Math.max(100, Math.floor(options.heartbeatMs ?? DEFAULT_WS_HEARTBEAT_MS));
  const staleWsMs = Math.max(heartbeatMs + 100, Math.floor(options.staleWsMs ?? DEFAULT_WS_STALE_MS));
  const connectTimeoutMs = Math.max(200, Math.floor(options.connectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS));

  let running = false;
  let stopController: AbortController | null = null;
  let state: BlockHeadWatcherState = 'stopped';
  let wsConnected = false;
  let fallbackPolling = false;
  let lastBlockNumber: number | null = null;
  let lastBlockAt: number | null = null;
  let lastSource: 'ws' | 'http' | null = null;
  let reconnectAttempts = 0;
  let lastError: string | null = null;

  let activeSocket: WebSocketLike | null = null;
  let detachSocketListeners: (() => void) | null = null;
  let subscriptionId: string | null = null;
  let nextRpcId = 1;
  let subReqId: number | null = null;
  let pingReqId: number | null = null;
  let lastWsActivityAt = 0;

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackInFlight = false;

  function snapshotStatus(): BlockHeadWatcherStatus {
    return {
      state,
      wsConfigured: wsUrl !== null,
      wsConnected,
      fallbackPolling,
      lastBlockNumber,
      lastBlockAt,
      lastSource,
      reconnectAttempts,
      lastError,
    };
  }

  function emitStatus(): void {
    try {
      options.onStatusChange?.(snapshotStatus());
    } catch {
      // 状态回调错误不中断监听循环
    }
  }

  function setState(next: BlockHeadWatcherState, errorMsg?: string | null): void {
    const changed = state !== next || (errorMsg !== undefined && lastError !== errorMsg);
    state = next;
    if (errorMsg !== undefined) lastError = errorMsg;
    if (changed) emitStatus();
  }

  function log(level: 'info' | 'warn' | 'error', message: string): void {
    try {
      options.log?.(level, message);
    } catch {
      // ignore logger failure
    }
  }

  function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
    if (timer !== null) clearTimeout(timer);
    return null;
  }

  function emitBlock(blockNumber: number, source: 'ws' | 'http'): void {
    if (!running) return;
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) return;
    if (lastBlockNumber !== null && blockNumber <= lastBlockNumber) return;
    const receivedAt = now();
    lastBlockNumber = blockNumber;
    lastBlockAt = receivedAt;
    lastSource = source;
    emitStatus();
    try {
      const maybePromise = options.onNewBlock(blockNumber, receivedAt, source);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch(err => {
          log('warn', `onNewBlock 异步处理异常：${sanitizeFlashLoopError(err)}`);
        });
      }
    } catch (err) {
      log('warn', `onNewBlock 处理异常：${sanitizeFlashLoopError(err)}`);
    }
  }

  function stopFallbackPolling(): void {
    fallbackTimer = clearTimer(fallbackTimer);
    if (fallbackPolling) {
      fallbackPolling = false;
      emitStatus();
    }
  }

  function scheduleNextFallbackPoll(): void {
    if (!running || !fallbackPolling) return;
    fallbackTimer = clearTimer(fallbackTimer);
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      void runFallbackPoll();
    }, httpPollFallbackMs);
    fallbackTimer.unref?.();
  }

  async function runFallbackPoll(): Promise<void> {
    if (!running || !fallbackPolling || fallbackInFlight) return;
    fallbackInFlight = true;
    const signal = anySignal([stopController?.signal], Math.max(1_500, httpPollFallbackMs * 2));
    try {
      const blockNumber = await options.readLatestBlock(signal);
      if (running && blockNumber !== null) {
        emitBlock(blockNumber, 'http');
      }
    } catch (err) {
      if (running && !stopController?.signal.aborted) {
        const msg = sanitizeFlashLoopError(err);
        lastError = msg;
        log('warn', `HTTP 兜底轮询最新块高失败：${msg}`);
        emitStatus();
      }
    } finally {
      fallbackInFlight = false;
      if (running && fallbackPolling) {
        scheduleNextFallbackPoll();
      }
    }
  }

  function startFallbackPolling(): void {
    if (!running) return;
    if (!fallbackPolling) {
      fallbackPolling = true;
      if (!wsConnected) state = 'http_fallback';
      emitStatus();
      void runFallbackPoll();
    }
  }

  function teardownSocket(closeSocket: boolean): void {
    connectTimer = clearTimer(connectTimer);
    heartbeatTimer = clearTimer(heartbeatTimer);
    const detach = detachSocketListeners;
    detachSocketListeners = null;
    detach?.();
    const sock = activeSocket;
    activeSocket = null;
    subscriptionId = null;
    subReqId = null;
    pingReqId = null;
    wsConnected = false;
    if (closeSocket && sock) {
      try { sock.close(1000, 'closing'); } catch { /* ignore */ }
    }
  }

  function scheduleHeartbeat(sock: WebSocketLike): void {
    heartbeatTimer = clearTimer(heartbeatTimer);
    if (!running || activeSocket !== sock) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      if (!running || activeSocket !== sock) return;
      if (now() - lastWsActivityAt > staleWsMs) {
        handleSocketLoss(sock, `WebSocket(${wsLabel}) 超过 ${staleWsMs}ms 无心跳响应，触发重连`);
        return;
      }
      if (sock.readyState === WS_OPEN) {
        pingReqId = nextRpcId++;
        try {
          sock.send(JSON.stringify({ jsonrpc: '2.0', id: pingReqId, method: 'eth_blockNumber', params: [] }));
        } catch (err) {
          handleSocketLoss(sock, `WebSocket 心跳发送失败：${sanitizeFlashLoopError(err)}`);
          return;
        }
      }
      scheduleHeartbeat(sock);
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function scheduleReconnect(): void {
    if (!running || !wsUrl) return;
    reconnectTimer = clearTimer(reconnectTimer);
    const delayIdx = Math.min(reconnectAttempts, backoffSchedule.length - 1);
    const delayMs = backoffSchedule[delayIdx]!;
    reconnectAttempts += 1;
    emitStatus();
    log('info', `WebSocket(${wsLabel}) 将在 ${delayMs}ms 后发起第 ${reconnectAttempts} 次重连`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWs();
    }, delayMs);
    reconnectTimer.unref?.();
  }

  function handleSocketLoss(sock: WebSocketLike, reason: string): void {
    if (activeSocket !== sock) return;
    teardownSocket(true);
    if (!running) return;
    const cleanReason = sanitizeFlashLoopError(reason);
    lastError = cleanReason;
    log('warn', cleanReason);
    startFallbackPolling();
    scheduleReconnect();
  }

  function connectWs(): void {
    if (!running || !wsUrl) return;
    const WsCtor = options.WebSocketImpl
      ?? (globalThis as unknown as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!WsCtor) {
      const msg = '当前运行时缺少全局 WebSocket，降级为 HTTP 轮询';
      log('warn', msg);
      lastError = msg;
      startFallbackPolling();
      return;
    }

    teardownSocket(true);
    setState(fallbackPolling ? 'http_fallback' : 'connecting');

    let sock: WebSocketLike;
    try {
      sock = new WsCtor(wsUrl);
    } catch (err) {
      const msg = `创建 WebSocket(${wsLabel}) 失败：${sanitizeFlashLoopError(err)}`;
      lastError = msg;
      log('warn', msg);
      startFallbackPolling();
      scheduleReconnect();
      return;
    }

    activeSocket = sock;
    lastWsActivityAt = now();

    const onOpen = (): void => {
      if (!running || activeSocket !== sock) return;
      connectTimer = clearTimer(connectTimer);
      wsConnected = true;
      lastWsActivityAt = now();
      subReqId = nextRpcId++;
      try {
        sock.send(JSON.stringify({ jsonrpc: '2.0', id: subReqId, method: 'eth_subscribe', params: ['newHeads'] }));
      } catch (err) {
        handleSocketLoss(sock, `发送 eth_subscribe 失败：${sanitizeFlashLoopError(err)}`);
        return;
      }
      setState('ws_connected', null);
      scheduleHeartbeat(sock);
    };

    const onMessage = (rawEvent: unknown): void => {
      if (!running || activeSocket !== sock) return;
      lastWsActivityAt = now();
      const rawData = rawEvent && typeof rawEvent === 'object' && 'data' in rawEvent
        ? (rawEvent as { data: unknown }).data
        : rawEvent;
      const text = decodeWsMessageData(rawData);
      if (!text) return;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      // 1) 订阅回执
      if (subReqId !== null && msg.id === subReqId) {
        if (msg.error) {
          const errText = typeof (msg.error as { message?: unknown }).message === 'string'
            ? (msg.error as { message: string }).message
            : 'eth_subscribe 遭节点拒绝';
          handleSocketLoss(sock, `WebSocket(${wsLabel}) 订阅失败：${errText}`);
          return;
        }
        if (typeof msg.result === 'string' && msg.result.length > 0) {
          subscriptionId = msg.result;
          reconnectAttempts = 0;
          lastError = null;
          setState('ws_connected', null);
        }
        return;
      }

      // 2) 心跳 eth_blockNumber 应答
      if (pingReqId !== null && msg.id === pingReqId) {
        const num = parseHexBlockNumber(msg.result);
        if (num !== null) emitBlock(num, 'ws');
        return;
      }

      // 3) newHeads 实时推送
      if (msg.method === 'eth_subscription' && msg.params && typeof msg.params === 'object') {
        const paramsObj = msg.params as { subscription?: unknown; result?: unknown };
        if (subscriptionId && typeof paramsObj.subscription === 'string' && paramsObj.subscription !== subscriptionId) {
          return;
        }
        const header = paramsObj.result;
        if (header && typeof header === 'object') {
          const blockNum = parseHexBlockNumber((header as { number?: unknown }).number);
          if (blockNum !== null) {
            reconnectAttempts = 0;
            lastError = null;
            // 收到 WS 新块后暂停 HTTP 兜底轮询
            stopFallbackPolling();
            if (state !== 'ws_connected') setState('ws_connected', null);
            emitBlock(blockNum, 'ws');
          }
        }
      }
    };

    const onError = (rawEvent: unknown): void => {
      if (!running || activeSocket !== sock) return;
      const errDetail = rawEvent && typeof rawEvent === 'object' && 'message' in rawEvent
        ? String((rawEvent as { message: unknown }).message)
        : `WebSocket(${wsLabel}) 连接错误`;
      handleSocketLoss(sock, errDetail);
    };

    const onClose = (rawEvent: unknown): void => {
      if (!running || activeSocket !== sock) return;
      const code = rawEvent && typeof rawEvent === 'object' && 'code' in rawEvent
        ? Number((rawEvent as { code: unknown }).code)
        : 0;
      handleSocketLoss(sock, `WebSocket(${wsLabel}) 连接关闭${code ? ` (code=${code})` : ''}`);
    };

    sock.addEventListener('open', onOpen);
    sock.addEventListener('message', onMessage);
    sock.addEventListener('error', onError);
    sock.addEventListener('close', onClose);
    detachSocketListeners = () => {
      sock.removeEventListener('open', onOpen);
      sock.removeEventListener('message', onMessage);
      sock.removeEventListener('error', onError);
      sock.removeEventListener('close', onClose);
    };

    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (running && activeSocket === sock && !wsConnected) {
        handleSocketLoss(sock, `WebSocket(${wsLabel}) 建连超过 ${connectTimeoutMs}ms`);
      }
    }, connectTimeoutMs);
    connectTimer.unref?.();
  }

  function start(): void {
    if (running) return;
    running = true;
    stopController = new AbortController();
    reconnectAttempts = 0;
    lastError = null;
    if (wsUrl) {
      connectWs();
    } else {
      startFallbackPolling();
    }
  }

  function stop(): void {
    if (!running && state === 'stopped') return;
    running = false;
    reconnectTimer = clearTimer(reconnectTimer);
    connectTimer = clearTimer(connectTimer);
    heartbeatTimer = clearTimer(heartbeatTimer);
    fallbackTimer = clearTimer(fallbackTimer);
    fallbackPolling = false;
    teardownSocket(true);
    const ctrl = stopController;
    stopController = null;
    ctrl?.abort(new DOMException('BlockHeadWatcher stopped', 'AbortError'));
    setState('stopped');
  }

  return {
    start,
    stop,
    getStatus: snapshotStatus,
    isRunning: () => running,
  };
}
