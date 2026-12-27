// 以太坊节点低延迟双传输订阅（Unix IPC socket 直连本地 Reth/Geth 或 WebSocket）+ HTTP 兜底 + IPC JSON-RPC 客户端（L206）。
// 支持：
// 1) newHeads 完整区块头推送（含同高短重组重新触发）；
// 2) logs 动态订阅（支持 setLogFilter 热重订，供池子目录刷新后按 Swap/Sync 增量更新状态）；
// 3) newPendingTransactions（带完整交易对象，供本地 Reth 节点同块 Mempool Backrun）；
// 4) createIpcRpc(ipcPath)：兼容 RpcClient 接口的 Unix socket / 命名管道 JSON-RPC 客户端。
import { createConnection, type Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { anySignal } from '../any-signal.mjs';
import { isAddress, lower, quantity, type Hex } from '../mev/codec.ts';
import { RpcError, RpcTransportError, type RpcCall, type RpcClient, type RpcOutcome } from '../mev/rpc.ts';
import { sanitizeEndpointLabel, sanitizeEthError, validEthWsUrl, validIpcPath } from './endpoints.ts';

export const DEFAULT_NODE_BACKOFF_MS = [1_000, 2_000, 4_000, 10_000, 30_000] as const;
export const DEFAULT_NODE_HEARTBEAT_MS = 25_000;
export const DEFAULT_NODE_STALE_MS = 45_000;
export const DEFAULT_NODE_HEAD_STALE_MS = 45_000;
export const DEFAULT_NODE_CONNECT_TIMEOUT_MS = 10_000;
const MAX_IPC_BUFFER_BYTES = 16 * 1024 * 1024;
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;

export interface EthBlockHead {
  number: number;
  hash: string | null;
  parentHash: string | null;
  /** 区块时间戳（Unix 秒）。 */
  timestampSec: number | null;
  baseFeePerGasWei: bigint | null;
}

export interface EthLogEvent {
  address: string;
  topics: string[];
  data: Hex;
  blockNumber: number | null;
  blockHash: string | null;
  transactionHash: string | null;
  logIndex: number | null;
  removed: boolean;
  receivedAt: number;
}

export interface EthPendingTxEvent {
  hash: Hex;
  from: string;
  to: string | null;
  input: Hex;
  value: bigint;
  nonce: bigint;
  gas: bigint;
  gasPrice: bigint | null;
  maxFeePerGas: bigint | null;
  maxPriorityFeePerGas: bigint | null;
  type: number;
  raw?: Hex;
  receivedAt: number;
}

export interface EthLogFilter {
  address?: readonly string[];
  topics?: readonly (string | readonly string[] | null)[];
}

export type EthNodeTransportKind = 'ipc' | 'ws' | 'http';
export type EthNodeStreamState = 'stopped' | 'connecting' | 'connected' | 'http_fallback';

export interface EthNodeStreamStatus {
  transport: EthNodeTransportKind;
  state: EthNodeStreamState;
  endpointLabel: string;
  connected: boolean;
  logsSubscribed: boolean;
  pendingTxSubscribed: boolean;
  lastBlockNumber: number | null;
  lastBlockAt: number | null;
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

export interface EthNodeStreamOptions {
  /** 本机 Reth / Geth Unix IPC 路径（优先于 wsUrl）。 */
  ipcPath?: string | null;
  /** WebSocket RPC URL（wss:// 或本机/私网 ws://）。 */
  wsUrl?: string | null;
  logFilter?: EthLogFilter | null;
  /** 是否订阅本地节点的全量 pending 交易（eth_subscribe ["newPendingTransactions", true]）。 */
  subscribePendingTx?: boolean;
  onNewHead: (head: EthBlockHead, receivedAt: number, source: EthNodeTransportKind) => void | Promise<void>;
  onLog?: (event: EthLogEvent) => void | Promise<void>;
  onPendingTx?: (tx: EthPendingTxEvent) => void | Promise<void>;
  onStatusChange?: (status: EthNodeStreamStatus) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  WebSocketImpl?: WebSocketConstructor;
  connectIpc?: (path: string) => Socket;
  reconnectBackoffMs?: readonly number[];
  heartbeatMs?: number;
  staleMs?: number;
  staleHeadMs?: number;
  connectTimeoutMs?: number;
  now?: () => number;
}

export interface EthNodeStream {
  start(): void;
  stop(): void;
  setLogFilter(filter: EthLogFilter | null): void;
  setPendingTxEnabled(enabled: boolean): void;
  getStatus(): EthNodeStreamStatus;
  isRunning(): boolean;
}

function parseHexQuantity(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try { return quantity(value); } catch { return null; }
}

function parseSafeNumber(value: unknown): number | null {
  const big = parseHexQuantity(value);
  if (big === null || big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(big);
}

function parseHash32(value: unknown): string | null {
  return typeof value === 'string' && HASH32_RE.test(value) ? value.toLowerCase() : null;
}

export function parseEthBlockHead(raw: unknown): EthBlockHead | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const num = parseSafeNumber(obj.number);
  if (num === null || num <= 0) return null;
  return {
    number: num,
    hash: parseHash32(obj.hash),
    parentHash: parseHash32(obj.parentHash),
    timestampSec: parseSafeNumber(obj.timestamp),
    baseFeePerGasWei: parseHexQuantity(obj.baseFeePerGas),
  };
}

export function parseEthLogEvent(raw: unknown, receivedAt: number): EthLogEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.address !== 'string' || !isAddress(obj.address)) return null;
  const topics = Array.isArray(obj.topics)
    ? obj.topics.filter((t): t is string => typeof t === 'string').map(t => t.toLowerCase())
    : [];
  const data = typeof obj.data === 'string' && /^0x[0-9a-fA-F]*$/.test(obj.data) ? obj.data.toLowerCase() : '0x';
  return {
    address: lower(obj.address),
    topics,
    data,
    blockNumber: parseSafeNumber(obj.blockNumber),
    blockHash: parseHash32(obj.blockHash),
    transactionHash: parseHash32(obj.transactionHash),
    logIndex: parseSafeNumber(obj.logIndex),
    removed: obj.removed === true,
    receivedAt,
  };
}

export function parseEthPendingTxEvent(raw: unknown, receivedAt: number): EthPendingTxEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const hash = parseHash32(obj.hash);
  if (!hash || typeof obj.from !== 'string' || !isAddress(obj.from)) return null;
  const to = typeof obj.to === 'string' && isAddress(obj.to) ? lower(obj.to) : null;
  const inputRaw = typeof obj.input === 'string' ? obj.input : typeof obj.data === 'string' ? obj.data : '0x';
  if (!/^0x[0-9a-fA-F]*$/.test(inputRaw)) return null;
  const value = parseHexQuantity(obj.value) ?? 0n;
  const nonce = parseHexQuantity(obj.nonce) ?? 0n;
  const gas = parseHexQuantity(obj.gas) ?? 0n;
  const type = parseSafeNumber(obj.type) ?? 0;
  return {
    hash,
    from: lower(obj.from),
    to,
    input: inputRaw.toLowerCase(),
    value,
    nonce,
    gas,
    gasPrice: parseHexQuantity(obj.gasPrice),
    maxFeePerGas: parseHexQuantity(obj.maxFeePerGas),
    maxPriorityFeePerGas: parseHexQuantity(obj.maxPriorityFeePerGas),
    type,
    receivedAt,
  };
}

interface TransportHandle {
  send(payload: string): void;
  close(): void;
  isOpen(): boolean;
}

/** 创建支持 Reth Unix IPC 或 WebSocket 的通用以太坊订阅流（严守 L206）。 */
export function createEthNodeStream(options: EthNodeStreamOptions): EthNodeStream {
  const ipcPath = typeof options.ipcPath === 'string' && options.ipcPath.trim() ? options.ipcPath.trim() : null;
  if (ipcPath && !validIpcPath(ipcPath)) throw new TypeError('无效的 IPC 路径');
  const wsUrl = !ipcPath && typeof options.wsUrl === 'string' && options.wsUrl.trim() ? options.wsUrl.trim() : null;
  if (wsUrl && !validEthWsUrl(wsUrl)) throw new TypeError('无效的 WebSocket RPC URL');

  const transport: EthNodeTransportKind = ipcPath ? 'ipc' : wsUrl ? 'ws' : 'http';
  const endpointLabel = ipcPath ? sanitizeEndpointLabel(ipcPath) : wsUrl ? sanitizeEndpointLabel(wsUrl) : 'http-polling';
  const now = options.now ?? Date.now;
  const backoffSchedule = options.reconnectBackoffMs?.length ? options.reconnectBackoffMs : DEFAULT_NODE_BACKOFF_MS;
  const heartbeatMs = Math.max(100, Math.floor(options.heartbeatMs ?? DEFAULT_NODE_HEARTBEAT_MS));
  const staleMs = Math.max(heartbeatMs + 100, Math.floor(options.staleMs ?? DEFAULT_NODE_STALE_MS));
  const staleHeadMs = Math.max(100, Math.floor(options.staleHeadMs ?? DEFAULT_NODE_HEAD_STALE_MS));
  const connectTimeoutMs = Math.max(200, Math.floor(options.connectTimeoutMs ?? DEFAULT_NODE_CONNECT_TIMEOUT_MS));

  let running = false;
  let state: EthNodeStreamState = 'stopped';
  let connected = false;
  let logsSubscribed = false;
  let pendingTxSubscribed = false;
  let currentFilter: EthLogFilter | null = options.logFilter ?? null;
  let wantPendingTx = Boolean(options.subscribePendingTx && options.onPendingTx);

  let lastBlockNumber: number | null = null;
  let lastBlockHash: string | null = null;
  let lastBlockAt: number | null = null;
  let lastActivityAt = 0;
  let lastHeadAt = 0;
  let reconnectAttempts = 0;
  let lastError: string | null = null;

  let activeHandle: TransportHandle | null = null;
  let nextRpcId = 1;
  let headsSubReqId: number | null = null;
  let headsSubId: string | null = null;
  let logsSubReqId: number | null = null;
  let logsSubId: string | null = null;
  let pendingSubReqId: number | null = null;
  let pendingSubId: string | null = null;
  let pingReqId: number | null = null;
  const staleSubReqIds = new Set<number>();

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let headWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

  const clearT = (timer: ReturnType<typeof setTimeout> | null): null => { if (timer !== null) clearTimeout(timer); return null; };
  const snapshot = (): EthNodeStreamStatus => ({
    transport, state, endpointLabel, connected, logsSubscribed, pendingTxSubscribed,
    lastBlockNumber, lastBlockAt, reconnectAttempts, lastError,
  });
  const emitStatus = () => { try { options.onStatusChange?.(snapshot()); } catch { /* ignore */ } };
  const log = (level: 'info' | 'warn' | 'error', msg: string) => { try { options.log?.(level, msg); } catch { /* ignore */ } };
  const setState = (next: EthNodeStreamState, err?: string | null) => {
    const changed = state !== next || (err !== undefined && lastError !== err);
    state = next;
    if (err !== undefined) lastError = err;
    if (changed) emitStatus();
  };

  function teardown(closeTransport: boolean): void {
    connectTimer = clearT(connectTimer);
    heartbeatTimer = clearT(heartbeatTimer);
    headWatchdogTimer = clearT(headWatchdogTimer);
    const handle = activeHandle;
    activeHandle = null;
    headsSubReqId = logsSubReqId = pendingSubReqId = pingReqId = null;
    headsSubId = logsSubId = pendingSubId = null;
    staleSubReqIds.clear();
    connected = false;
    logsSubscribed = false;
    pendingTxSubscribed = false;
    if (closeTransport && handle) {
      try { handle.close(); } catch { /* ignore */ }
    }
  }

  function sendJson(handle: TransportHandle, payload: unknown): boolean {
    if (!handle.isOpen()) return false;
    try { handle.send(JSON.stringify(payload) + (transport === 'ipc' ? '\n' : '')); return true; }
    catch (err) { handleLoss(handle, `发送订阅指令失败：${sanitizeEthError(err)}`); return false; }
  }

  function sendLogSubscribe(handle: TransportHandle): boolean {
    if (!options.onLog || !currentFilter) return true;
    const filterObj: Record<string, unknown> = {};
    if (currentFilter.address?.length) filterObj.address = currentFilter.address.map(lower);
    if (currentFilter.topics?.length) filterObj.topics = currentFilter.topics;
    if (!Object.keys(filterObj).length) return true;
    logsSubReqId = nextRpcId++;
    return sendJson(handle, { jsonrpc: '2.0', id: logsSubReqId, method: 'eth_subscribe', params: ['logs', filterObj] });
  }

  function sendPendingSubscribe(handle: TransportHandle): boolean {
    if (!wantPendingTx || !options.onPendingTx) return true;
    pendingSubReqId = nextRpcId++;
    return sendJson(handle, { jsonrpc: '2.0', id: pendingSubReqId, method: 'eth_subscribe', params: ['newPendingTransactions', true] });
  }

  function armWatchdogs(handle: TransportHandle): void {
    headWatchdogTimer = clearT(headWatchdogTimer);
    heartbeatTimer = clearT(heartbeatTimer);
    if (!running || activeHandle !== handle) return;

    const waitHead = Math.max(50, staleHeadMs - Math.max(0, now() - lastHeadAt));
    headWatchdogTimer = setTimeout(() => {
      headWatchdogTimer = null;
      if (!running || activeHandle !== handle) return;
      if (now() - lastHeadAt >= staleHeadMs) {
        handleLoss(handle, `${transport.toUpperCase()}(${endpointLabel}) newHeads 超过 ${staleHeadMs}ms 未推新块，强制重连`);
      } else {
        armWatchdogs(handle);
      }
    }, waitHead);
    headWatchdogTimer.unref?.();

    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      if (!running || activeHandle !== handle) return;
      if (now() - lastActivityAt > staleMs) {
        handleLoss(handle, `${transport.toUpperCase()}(${endpointLabel}) 超过 ${staleMs}ms 无响应，触发重连`);
        return;
      }
      if (handle.isOpen()) {
        pingReqId = nextRpcId++;
        sendJson(handle, { jsonrpc: '2.0', id: pingReqId, method: 'eth_blockNumber', params: [] });
      }
      armWatchdogs(handle);
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function scheduleReconnect(): void {
    if (!running || transport === 'http') return;
    reconnectTimer = clearT(reconnectTimer);
    const delayMs = backoffSchedule[Math.min(reconnectAttempts, backoffSchedule.length - 1)]!;
    reconnectAttempts += 1;
    emitStatus();
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, delayMs);
    reconnectTimer.unref?.();
  }

  function handleLoss(handle: TransportHandle, reason: string): void {
    if (activeHandle !== handle) return;
    teardown(true);
    if (!running) return;
    const clean = sanitizeEthError(reason);
    log('warn', clean);
    setState('http_fallback', clean);
    scheduleReconnect();
  }

  function handleMessage(handle: TransportHandle, text: string): void {
    if (!running || activeHandle !== handle) return;
    lastActivityAt = now();
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch { return; }

    if (typeof msg.id === 'number' && staleSubReqIds.delete(msg.id)) {
      if (typeof msg.result === 'string' && msg.result) {
        sendJson(handle, { jsonrpc: '2.0', id: nextRpcId++, method: 'eth_unsubscribe', params: [msg.result] });
      }
      return;
    }

    if (headsSubReqId !== null && msg.id === headsSubReqId) {
      headsSubReqId = null;
      if (msg.error) { handleLoss(handle, `eth_subscribe(newHeads) 失败`); return; }
      if (typeof msg.result === 'string' && msg.result) {
        headsSubId = msg.result;
        reconnectAttempts = 0;
        setState('connected', null);
      }
      return;
    }
    if (logsSubReqId !== null && msg.id === logsSubReqId) {
      logsSubReqId = null;
      if (msg.error) { logsSubscribed = false; emitStatus(); return; }
      if (typeof msg.result === 'string' && msg.result) {
        if (!currentFilter || !options.onLog) {
          sendJson(handle, { jsonrpc: '2.0', id: nextRpcId++, method: 'eth_unsubscribe', params: [msg.result] });
          logsSubscribed = false;
        } else {
          logsSubId = msg.result;
          logsSubscribed = true;
        }
        emitStatus();
      }
      return;
    }
    if (pendingSubReqId !== null && msg.id === pendingSubReqId) {
      pendingSubReqId = null;
      if (msg.error) { pendingTxSubscribed = false; emitStatus(); return; }
      if (typeof msg.result === 'string' && msg.result) {
        if (!wantPendingTx || !options.onPendingTx) {
          sendJson(handle, { jsonrpc: '2.0', id: nextRpcId++, method: 'eth_unsubscribe', params: [msg.result] });
          pendingTxSubscribed = false;
        } else {
          pendingSubId = msg.result;
          pendingTxSubscribed = true;
        }
        emitStatus();
      }
      return;
    }
    if (pingReqId !== null && msg.id === pingReqId) {
      pingReqId = null;
      return;
    }

    if (msg.method === 'eth_subscription' && msg.params && typeof msg.params === 'object') {
      const p = msg.params as { subscription?: unknown; result?: unknown };
      const subId = typeof p.subscription === 'string' ? p.subscription : null;
      if (logsSubId && subId === logsSubId && options.onLog) {
        const ev = parseEthLogEvent(p.result, now());
        if (ev) {
          try {
            const maybe = options.onLog(ev);
            if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
              void (maybe as Promise<void>).catch(err => log('warn', `onLog 异常：${sanitizeEthError(err)}`));
            }
          } catch (err) { log('warn', `onLog 异常：${sanitizeEthError(err)}`); }
        }
        return;
      }
      if (pendingSubId && subId === pendingSubId && options.onPendingTx) {
        const tx = parseEthPendingTxEvent(p.result, now());
        if (tx) {
          try {
            const maybe = options.onPendingTx(tx);
            if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
              void (maybe as Promise<void>).catch(err => log('warn', `onPendingTx 异常：${sanitizeEthError(err)}`));
            }
          } catch (err) { log('warn', `onPendingTx 异常：${sanitizeEthError(err)}`); }
        }
        return;
      }
      if (!headsSubId || subId !== headsSubId) return;
      const head = parseEthBlockHead(p.result);
      if (!head) return;
      if (lastBlockNumber !== null) {
        if (head.number < lastBlockNumber) return;
        if (head.number === lastBlockNumber && (!head.hash || !lastBlockHash || head.hash === lastBlockHash)) return;
      }
      const receivedAt = now();
      lastBlockNumber = head.number;
      lastBlockHash = head.hash;
      lastBlockAt = receivedAt;
      lastHeadAt = receivedAt;
      reconnectAttempts = 0;
      armWatchdogs(handle);
      if (state !== 'connected') setState('connected', null); else emitStatus();
      try {
        const maybe = options.onNewHead(head, receivedAt, transport);
        if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
          void (maybe as Promise<void>).catch(err => log('warn', `onNewHead 异常：${sanitizeEthError(err)}`));
        }
      } catch (err) { log('warn', `onNewHead 异常：${sanitizeEthError(err)}`); }
    }
  }

  function onConnected(handle: TransportHandle): void {
    if (!running || activeHandle !== handle) return;
    connectTimer = clearT(connectTimer);
    connected = true;
    // 重连至新会话或切换节点后重置区块高水位，防止前次脏分叉高块号永久静默后续规范链推送（L223）。
    lastBlockNumber = null;
    lastBlockHash = null;
    const at = now();
    lastActivityAt = at;
    lastHeadAt = at;
    headsSubReqId = nextRpcId++;
    let ok = sendJson(handle, { jsonrpc: '2.0', id: headsSubReqId, method: 'eth_subscribe', params: ['newHeads'] });
    if (!ok || activeHandle !== handle) {
      if (activeHandle === handle) handleLoss(handle, '发送订阅指令失败：连接未就绪或已关闭');
      return;
    }
    ok = sendLogSubscribe(handle);
    if (!ok || activeHandle !== handle) {
      if (activeHandle === handle) handleLoss(handle, '发送订阅指令失败：连接未就绪或已关闭');
      return;
    }
    ok = sendPendingSubscribe(handle);
    if (!ok || activeHandle !== handle) {
      if (activeHandle === handle) handleLoss(handle, '发送订阅指令失败：连接未就绪或已关闭');
      return;
    }
    setState('connected', null);
    armWatchdogs(handle);
  }

  function connect(): void {
    if (!running) return;
    if (transport === 'http') { setState('http_fallback', null); return; }
    teardown(true);
    setState('connecting');

    if (ipcPath) {
      let socket: Socket;
      try { socket = (options.connectIpc ?? (p => createConnection(p)))(ipcPath); }
      catch (err) { setState('http_fallback', sanitizeEthError(err)); scheduleReconnect(); return; }
      let buffer = '';
      const decoder = new StringDecoder('utf8');
      const handle: TransportHandle = {
        send: data => { socket.write(data); },
        close: () => { socket.destroy(); },
        isOpen: () => !socket.destroyed && socket.writable,
      };
      activeHandle = handle;
      socket.on('connect', () => onConnected(handle));
      socket.on('data', chunk => {
        if (!running || activeHandle !== handle) return;
        buffer += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
        if (buffer.length > MAX_IPC_BUFFER_BYTES) { handleLoss(handle, 'IPC 缓冲区超出上限'); return; }
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) handleMessage(handle, line);
          idx = buffer.indexOf('\n');
        }
      });
      socket.on('error', err => handleLoss(handle, `IPC 连接错误：${sanitizeEthError(err)}`));
      socket.on('close', () => handleLoss(handle, 'IPC 连接关闭'));
      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (running && activeHandle === handle && !connected) handleLoss(handle, `IPC 建连超时（>${connectTimeoutMs}ms）`);
      }, connectTimeoutMs);
      connectTimer.unref?.();
      return;
    }

    if (wsUrl) {
      let sock: WebSocketLike;
      if (options.WebSocketImpl) {
        try { sock = new options.WebSocketImpl(wsUrl); }
        catch (err) { setState('http_fallback', sanitizeEthError(err)); scheduleReconnect(); return; }
      } else if (typeof globalThis.WebSocket === 'function') {
        try { sock = new globalThis.WebSocket(wsUrl); }
        catch (err) { setState('http_fallback', sanitizeEthError(err)); scheduleReconnect(); return; }
      } else {
        setState('http_fallback', '运行时缺少 WebSocket，降级为 HTTP 轮询');
        return;
      }
      const handle: TransportHandle = {
        send: data => sock.send(data),
        close: () => { try { sock.close(1000, 'closing'); } catch { /* ignore */ } },
        isOpen: () => sock.readyState === 1,
      };
      activeHandle = handle;
      const onOpen = () => onConnected(handle);
      const onMessage = (ev: unknown) => {
        const raw = ev && typeof ev === 'object' && 'data' in ev ? (ev as { data: unknown }).data : ev;
        const text = typeof raw === 'string' ? raw
          : raw instanceof Uint8Array ? Buffer.from(raw).toString('utf8')
          : raw instanceof ArrayBuffer ? Buffer.from(raw).toString('utf8') : null;
        if (text) handleMessage(handle, text);
      };
      const onError = () => handleLoss(handle, `WebSocket(${endpointLabel}) 连接错误`);
      const onClose = () => handleLoss(handle, `WebSocket(${endpointLabel}) 连接关闭`);
      sock.addEventListener('open', onOpen);
      sock.addEventListener('message', onMessage);
      sock.addEventListener('error', onError);
      sock.addEventListener('close', onClose);
      const origClose = handle.close;
      handle.close = () => {
        sock.removeEventListener('open', onOpen);
        sock.removeEventListener('message', onMessage);
        sock.removeEventListener('error', onError);
        sock.removeEventListener('close', onClose);
        origClose();
      };
      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (running && activeHandle === handle && !connected) handleLoss(handle, `WebSocket(${endpointLabel}) 建连超时`);
      }, connectTimeoutMs);
      connectTimer.unref?.();
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      reconnectAttempts = 0;
      lastError = null;
      connect();
    },
    stop() {
      if (!running && state === 'stopped') return;
      running = false;
      reconnectTimer = clearT(reconnectTimer);
      teardown(true);
      setState('stopped');
    },
    setLogFilter(filter) {
      currentFilter = filter;
      const handle = activeHandle;
      if (!running || !connected || !handle) return;
      if (logsSubReqId !== null) {
        staleSubReqIds.add(logsSubReqId);
        logsSubReqId = null;
      }
      if (logsSubId) {
        sendJson(handle, { jsonrpc: '2.0', id: nextRpcId++, method: 'eth_unsubscribe', params: [logsSubId] });
        logsSubId = null;
      }
      logsSubscribed = false;
      sendLogSubscribe(handle);
      emitStatus();
    },
    setPendingTxEnabled(enabled) {
      const next = Boolean(enabled && options.onPendingTx);
      if (next === wantPendingTx) return;
      wantPendingTx = next;
      const handle = activeHandle;
      if (!running || !connected || !handle) return;
      if (!next) {
        if (pendingSubReqId !== null) {
          staleSubReqIds.add(pendingSubReqId);
          pendingSubReqId = null;
        }
        if (pendingSubId) {
          sendJson(handle, { jsonrpc: '2.0', id: nextRpcId++, method: 'eth_unsubscribe', params: [pendingSubId] });
          pendingSubId = null;
        }
        pendingTxSubscribed = false;
        emitStatus();
      } else if (!pendingSubId && pendingSubReqId === null) {
        sendPendingSubscribe(handle);
      }
    },
    getStatus: snapshot,
    isRunning: () => running,
  };
}

export interface IpcRpcOptions {
  ipcPath: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  connectIpc?: (path: string) => Socket;
}

/** 直连本机 Reth / Geth Unix IPC 的零依赖 RpcClient（兼容 request 与 batch，严守 L206）。 */
export function createIpcRpc({ ipcPath, timeoutMs = 4_000, maxBytes = 8 * 1024 * 1024, signal: stop, connectIpc }: IpcRpcOptions): RpcClient {
  if (!validIpcPath(ipcPath)) throw new TypeError('无效的 IPC 路径');
  let nextId = 1;

  function outcomeOf(entry: unknown): RpcOutcome {
    if (!entry || typeof entry !== 'object') throw new RpcTransportError('IPC 应答格式无效');
    const { error, result } = entry as { error?: { code?: unknown; message?: unknown; data?: unknown }; result?: unknown };
    if (error && typeof error === 'object') {
      return { ok: false, error: new RpcError(typeof error.code === 'number' ? error.code : 0, typeof error.message === 'string' ? error.message : 'IPC RPC 错误', error.data) };
    }
    if (result === undefined) throw new RpcTransportError('IPC 应答缺少 result 与 error');
    return { ok: true, result };
  }

  function sendOneShot(payload: unknown, timeout: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const sig = anySignal([stop], timeout);
      if (sig.aborted) { reject(new RpcTransportError(stop?.aborted ? 'IPC 请求已取消' : `IPC 请求超过 ${timeout} 毫秒`)); return; }
      let done = false;
      let socket: Socket;
      try { socket = (connectIpc ?? (p => createConnection(p)))(ipcPath); }
      catch (err) { reject(new RpcTransportError(`IPC 连接失败：${sanitizeEthError(err)}`)); return; }
      let buffer = '';
      const decoder = new StringDecoder('utf8');
      const finish = (err: Error | null, value?: unknown) => {
        if (done) return;
        done = true;
        sig.removeEventListener('abort', onAbort);
        socket.destroy();
        if (err) reject(err); else resolve(value);
      };
      const onAbort = () => finish(new RpcTransportError(stop?.aborted ? 'IPC 请求已取消' : `IPC 请求超过 ${timeout} 毫秒`));
      sig.addEventListener('abort', onAbort, { once: true });
      socket.on('connect', () => {
        try { socket.write(JSON.stringify(payload) + '\n'); }
        catch (err) { finish(new RpcTransportError(`IPC 写入失败：${sanitizeEthError(err)}`)); }
      });
      socket.on('data', chunk => {
        buffer += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
        if (Buffer.byteLength(buffer, 'utf8') > maxBytes) { finish(new RpcTransportError('IPC 应答超过大小上限')); return; }
        const nl = buffer.indexOf('\n');
        if (nl !== -1) {
          const line = buffer.slice(0, nl).trim();
          try { finish(null, JSON.parse(line)); }
          catch { finish(new RpcTransportError('IPC 应答不是有效的 JSON')); }
        }
      });
      socket.on('error', err => finish(new RpcTransportError(`IPC 连接失败：${sanitizeEthError(err)}`)));
      socket.on('end', () => {
        buffer += decoder.end();
        if (!done && buffer.trim()) {
          try { finish(null, JSON.parse(buffer.trim())); }
          catch { finish(new RpcTransportError('IPC 应答不完整')); }
        } else {
          finish(new RpcTransportError('IPC 连接在返回应答前关闭'));
        }
      });
    });
  }

  return {
    async request(method: string, params: readonly unknown[], timeout = timeoutMs): Promise<unknown> {
      const id = nextId++;
      const answer = await sendOneShot({ jsonrpc: '2.0', id, method, params }, timeout);
      if (!answer || typeof answer !== 'object' || (answer as { id?: unknown }).id !== id) throw new RpcTransportError('IPC 应答编号对不上');
      const res = outcomeOf(answer);
      if (!res.ok) throw res.error;
      return res.result;
    },
    async batch(calls: readonly RpcCall[], timeout = timeoutMs): Promise<RpcOutcome[]> {
      if (!calls.length) return [];
      const first = nextId;
      nextId += calls.length;
      const answer = await sendOneShot(calls.map((c, i) => ({ jsonrpc: '2.0', id: first + i, method: c.method, params: c.params })), timeout);
      if (!Array.isArray(answer)) {
        const single = outcomeOf(answer);
        throw new RpcTransportError(single.ok ? 'IPC 批量应答不是数组' : `IPC 拒绝批量请求：${single.error.message}`);
      }
      const byId = new Map<number, unknown>();
      for (const entry of answer) if (entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'number') byId.set((entry as { id: number }).id, entry);
      return calls.map((_, i) => {
        if (!byId.has(first + i)) throw new RpcTransportError('IPC 批量应答缺项');
        return outcomeOf(byId.get(first + i));
      });
    },
  };
}
