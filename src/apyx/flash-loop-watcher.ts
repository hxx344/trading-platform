// 以太坊低延迟区块头与 Curve Swap 日志监听器：Node 24 原生 WebSocket eth_subscribe(["newHeads"] + ["logs"]) + 指数退避重连 + HTTP 轮询无缝兜底（S1，L206）。
// 关键保障：
// 1) WS newHeads 完整透传区块头（number/hash/parentHash/timestamp/baseFeePerGasWei），彻底消除冗余 eth_blockNumber 与 eth_getBlockByNumber；
// 2) 新块号单调去重，且允许同高不同 blockHash 的 1 块短重组重新触发评估（R10）；
// 3) 可选订阅 Curve apxUSD/USDC 与 apyUSD/apxUSD 的 TokenExchange 日志事件，实现亚秒级大额砸盘毫秒触发；
// 4) WS 断线/异常时按 1s -> 2s -> 4s -> 10s -> 30s 指数退避自动重连，期间立即开启短间隔 HTTP 轮询不漏块；
// 5) stop() 彻底摘除全部监听器、关闭 WebSocket、清空心跳/重连/轮询计时器并中止在途请求，严守 L206 零泄漏。
import { anySignal } from '../any-signal.mjs';
import { isAddress, lower, quantity } from '../mev/codec.ts';
import { APYX_CONTRACTS, CURVE_TOKEN_EXCHANGE_TOPIC, ETH_MAINNET_CHAIN_ID, MAX_RPC_HEAD_JUMP_BLOCKS, vaultHeadIsCurrent } from './contracts.ts';
import { decodeInt256, decodeUint256 } from './abi.ts';
import { sanitizeEndpointLabel, sanitizeFlashLoopError, validWsRpcUrl } from './flash-loop-types.ts';

export const DEFAULT_RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 10_000, 30_000] as const;
export const DEFAULT_HTTP_POLL_FALLBACK_MS = 2_500;
export const DEFAULT_WS_HEARTBEAT_MS = 25_000;
export const DEFAULT_WS_STALE_MS = 45_000;
export const DEFAULT_WS_HEAD_STALE_MS = 45_000;
export const DEFAULT_WS_CONNECT_TIMEOUT_MS = 10_000;

export const DEFAULT_WATCH_SWAP_POOLS = [
  lower(APYX_CONTRACTS.curveApxUsdc),
  lower(APYX_CONTRACTS.curveApyApx),
] as const;

export type BlockHeadWatcherState = 'stopped' | 'connecting' | 'ws_connected' | 'http_fallback';

export interface BlockHeadInfo {
  number: number;
  hash: string | null;
  parentHash: string | null;
  /** 区块时间戳（毫秒）。 */
  timestamp: number | null;
  baseFeePerGasWei: bigint | null;
}

export interface CurveSwapLogEvent {
  poolAddress: string;
  blockNumber: number | null;
  blockHash: string | null;
  transactionHash: string | null;
  logIndex: number | null;
  removed: boolean;
  buyer: string;
  soldId: number;
  tokensSoldRaw: bigint;
  boughtId: number;
  tokensBoughtRaw: bigint;
  receivedAt: number;
}

export interface BlockHeadWatcherStatus {
  state: BlockHeadWatcherState;
  wsConfigured: boolean;
  wsConnected: boolean;
  logsSubscribed?: boolean;
  fallbackPolling: boolean;
  lastBlockNumber: number | null;
  lastBlockAt: number | null;
  /** 最近一次通过 WS newHeads 订阅实际收到新区块头（或短重组新哈希）的时间戳，独立于心跳 ping/pong。 */
  lastBlockReceivedAt?: number | null;
  /** 因 newHeads 订阅静默断流（心跳存活但无新块推送）触发的强制重连次数。 */
  headStallReconnects?: number;
  lastHead?: BlockHeadInfo | null;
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
  readLatestBlock: (signal?: AbortSignal) => Promise<number | BlockHeadInfo | null>;
  onNewBlock: (blockNumber: number, receivedAt: number, source: 'ws' | 'http', head?: BlockHeadInfo) => void | Promise<void>;
  /** 可选：监听 Curve TokenExchange 大额砸盘事件（传入时在 WS open 自动增订 eth_subscribe(["logs", ...])）。 */
  onSwapLog?: (event: CurveSwapLogEvent) => void | Promise<void>;
  /** 可选：自定义监听的 Curve 池地址列表（默认监听 apxUSD/USDC 与 apyUSD/apxUSD 双池）。 */
  watchSwapPools?: readonly string[];
  /** 是否转发 log.removed === true 的重组撤销日志（默认 false，直接过滤防误触发）。 */
  includeRemovedLogs?: boolean;
  onStatusChange?: (status: BlockHeadWatcherStatus) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  WebSocketImpl?: WebSocketConstructor;
  reconnectBackoffMs?: readonly number[];
  heartbeatMs?: number;
  staleWsMs?: number;
  /** newHeads 订阅静默断流阈值（毫秒，默认 45_000ms）：仅在 WS newHeads 推送新块时刷新，不受 ping/pong 心跳掩盖。 */
  staleHeadMs?: number;
  connectTimeoutMs?: number;
  /** 期望的链 ID（默认以太坊主网 1n）；WS 建连后首帧强制执行 eth_chainId 校验，不匹配即断开并降级 HTTP。 */
  expectedChainId?: bigint;
  /** 返回已通过主网校验的 HTTP 区块锚点，用于限制 WS 推送块高上界、防误配他链或虚高块号污染水位。 */
  getHttpAnchor?: () => { blockNumber: number; observedAtMs: number } | null;
  /** WS 块高允许领先 HTTP 锚点（加时间推移预算）的最大块数（默认 16）。 */
  maxWsAheadBlocks?: number;
  now?: () => number;
}

export interface BlockHeadWatcher {
  start(): void;
  stop(): void;
  getStatus(): BlockHeadWatcherStatus;
  isRunning(): boolean;
  /** 多 RPC 共识自愈或截止块异常清理后同步下调 watcher 内部高水位，防止单调护栏永久丢弃真实新块。 */
  resetHighWatermark(newHeight: number | null, observedAtMs?: number): void;
}

const WS_OPEN = 1;
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;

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

function parseOptionalHexQuantity(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try {
    return quantity(value);
  } catch {
    return null;
  }
}

function parseOptionalHash32(value: unknown): string | null {
  return typeof value === 'string' && HASH32_RE.test(value) ? value.toLowerCase() : null;
}

function parseBlockHead(raw: unknown): BlockHeadInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const num = parseHexBlockNumber(obj.number);
  if (num === null) return null;
  const tsSec = parseOptionalHexQuantity(obj.timestamp);
  const tsMs = tsSec !== null && tsSec > 0n && tsSec <= BigInt(Number.MAX_SAFE_INTEGER) / 1000n
    ? Number(tsSec) * 1000
    : null;
  const baseFee = parseOptionalHexQuantity(obj.baseFeePerGas);
  return {
    number: num,
    hash: parseOptionalHash32(obj.hash),
    parentHash: parseOptionalHash32(obj.parentHash),
    timestamp: tsMs,
    baseFeePerGasWei: baseFee,
  };
}

/** 严格解析 Curve StableSwap-NG TokenExchange 日志，异常或截断返回 null。 */
export function decodeCurveSwapWsLog(raw: unknown, receivedAt: number): CurveSwapLogEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.address !== 'string' || !isAddress(obj.address)) return null;
  if (!Array.isArray(obj.topics) || obj.topics.length !== 2) return null;
  const [t0, t1] = obj.topics;
  if (typeof t0 !== 'string' || t0.toLowerCase() !== CURVE_TOKEN_EXCHANGE_TOPIC) return null;
  if (typeof t1 !== 'string' || !HASH32_RE.test(t1)) return null;
  if (typeof obj.data !== 'string' || !/^0x[0-9a-fA-F]{256}$/.test(obj.data)) return null;
  try {
    const buyer = `0x${t1.slice(26).toLowerCase()}`;
    const soldIdBig = decodeInt256(obj.data, 0);
    const tokensSoldRaw = decodeUint256(obj.data, 1);
    const boughtIdBig = decodeInt256(obj.data, 2);
    const tokensBoughtRaw = decodeUint256(obj.data, 3);
    if (soldIdBig < 0n || soldIdBig > 16n || boughtIdBig < 0n || boughtIdBig > 16n) return null;
    const blockNum = parseHexBlockNumber(obj.blockNumber);
    const logIdxBig = parseOptionalHexQuantity(obj.logIndex);
    return {
      poolAddress: lower(obj.address),
      blockNumber: blockNum,
      blockHash: parseOptionalHash32(obj.blockHash),
      transactionHash: parseOptionalHash32(obj.transactionHash),
      logIndex: logIdxBig !== null && logIdxBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(logIdxBig) : null,
      removed: obj.removed === true,
      buyer,
      soldId: Number(soldIdBig),
      tokensSoldRaw,
      boughtId: Number(boughtIdBig),
      tokensBoughtRaw,
      receivedAt,
    };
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
  const staleHeadMs = Math.max(100, Math.floor(options.staleHeadMs ?? DEFAULT_WS_HEAD_STALE_MS));
  const connectTimeoutMs = Math.max(200, Math.floor(options.connectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS));
  const expectedChainId = options.expectedChainId ?? ETH_MAINNET_CHAIN_ID;
  const maxWsAheadBlocks = Math.max(2, Math.floor(options.maxWsAheadBlocks ?? 16));
  const includeRemovedLogs = options.includeRemovedLogs === true;

  const swapPools: string[] = [];
  if (options.onSwapLog) {
    const rawPools = options.watchSwapPools && options.watchSwapPools.length > 0
      ? options.watchSwapPools
      : DEFAULT_WATCH_SWAP_POOLS;
    const seen = new Set<string>();
    for (const p of rawPools) {
      if (isAddress(p)) {
        const norm = lower(p);
        if (!seen.has(norm)) {
          seen.add(norm);
          swapPools.push(norm);
        }
      }
    }
  }
  const wantSwapLogs = Boolean(options.onSwapLog && swapPools.length > 0);

  let running = false;
  let stopController: AbortController | null = null;
  let state: BlockHeadWatcherState = 'stopped';
  let wsConnected = false;
  let logsSubscribed = false;
  let fallbackPolling = false;
  let lastBlockNumber: number | null = null;
  let lastBlockHash: string | null = null;
  let lastBlockAt: number | null = null;
  let lastBlockReceivedAt: number | null = null;
  let headStallReconnects = 0;
  let lastHead: BlockHeadInfo | null = null;
  let lastSource: 'ws' | 'http' | null = null;
  let reconnectAttempts = 0;
  let lastError: string | null = null;

  let activeSocket: WebSocketLike | null = null;
  let detachSocketListeners: (() => void) | null = null;
  let subscriptionId: string | null = null;
  let logsSubscriptionId: string | null = null;
  let nextRpcId = 1;
  let chainVerified = false;
  let chainIdReqId: number | null = null;
  let subReqId: number | null = null;
  let logsSubReqId: number | null = null;
  let pingReqId: number | null = null;
  let lastHttpAnchor: { blockNumber: number; observedAtMs: number } | null = null;
  let lastWsActivityAt = 0;
  let lastWsHeadReceivedAt = 0;

  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let headWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackInFlight = false;

  function snapshotStatus(): BlockHeadWatcherStatus {
    return {
      state,
      wsConfigured: wsUrl !== null,
      wsConnected,
      logsSubscribed,
      fallbackPolling,
      lastBlockNumber,
      lastBlockAt,
      lastBlockReceivedAt,
      headStallReconnects,
      lastHead,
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

  function resolveHttpAnchor(): { blockNumber: number; observedAtMs: number } | null {
    const ext = options.getHttpAnchor?.() ?? null;
    const local = lastHttpAnchor;
    const extValid = ext && Number.isSafeInteger(ext.blockNumber) && ext.blockNumber > 0 && Number.isFinite(ext.observedAtMs)
      ? ext
      : null;
    const localValid = local && Number.isSafeInteger(local.blockNumber) && local.blockNumber > 0 && Number.isFinite(local.observedAtMs)
      ? local
      : null;
    if (extValid && localValid) {
      return extValid.observedAtMs >= localValid.observedAtMs ? extValid : localValid;
    }
    return extValid ?? localValid;
  }

  function validateWsBlock(blockNumber: number, head: BlockHeadInfo | undefined, receivedAt: number): string | null {
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
      return `WebSocket(${wsLabel}) 推送非法区块号 ${String(blockNumber)}`;
    }
    if (head !== undefined) {
      if (head.timestamp === null || head.timestamp === undefined) {
        return `WebSocket(${wsLabel}) 区块 #${blockNumber} 缺失或无效时间戳`;
      }
      if (!vaultHeadIsCurrent(blockNumber, head.timestamp, receivedAt, 0)) {
        return `WebSocket(${wsLabel}) 区块 #${blockNumber} 时间戳异常（滞后或超前于当前时间）`;
      }
    }
    const anchor = resolveHttpAnchor();
    if (anchor) {
      const elapsedBlocks = Math.ceil(Math.max(0, receivedAt - anchor.observedAtMs) / 12_000);
      const maxAllowed = anchor.blockNumber + elapsedBlocks + maxWsAheadBlocks;
      if (blockNumber > maxAllowed) {
        return `WebSocket(${wsLabel}) 区块 #${blockNumber} 远高于已校验 HTTP 锚点 #${anchor.blockNumber}（上限 #${maxAllowed}），疑似异链或虚高块号`;
      }
    } else if (lastBlockNumber !== null) {
      const elapsedBlocks = Math.ceil(Math.max(0, receivedAt - (lastBlockAt ?? receivedAt)) / 12_000);
      const maxAllowed = lastBlockNumber + elapsedBlocks + MAX_RPC_HEAD_JUMP_BLOCKS;
      if (blockNumber > maxAllowed) {
        return `WebSocket(${wsLabel}) 区块 #${blockNumber} 相对上次高度 #${lastBlockNumber} 跳变过大（上限 #${maxAllowed}），疑似虚高块号`;
      }
    }
    return null;
  }

  function emitBlock(blockNumber: number, source: 'ws' | 'http', head?: BlockHeadInfo, receivedAtOverride?: number): boolean {
    if (!running) return false;
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) return false;
    if (lastBlockNumber !== null) {
      if (blockNumber < lastBlockNumber) return false;
      if (blockNumber === lastBlockNumber) {
        // R10 + P2-2：允许同高度不同 blockHash 的 1 块重组，以及原 lastBlockHash===null（心跳/HTTP 兜底仅回报块高）时
        // 由携带完整 hash 的 newHeads 补全 lastHead/lastBlockHash 并停掉 HTTP 兜底；无 hash 心跳绝不清空已有 lastBlockHash
        if (!head?.hash || (lastBlockHash !== null && head.hash === lastBlockHash)) return false;
      }
    }
    const receivedAt = receivedAtOverride ?? now();
    const resolvedHead: BlockHeadInfo = head ?? {
      number: blockNumber,
      hash: null,
      parentHash: null,
      timestamp: null,
      baseFeePerGasWei: null,
    };
    lastBlockNumber = blockNumber;
    lastBlockHash = resolvedHead.hash;
    lastBlockAt = receivedAt;
    lastHead = resolvedHead;
    lastSource = source;
    emitStatus();
    try {
      const maybePromise = options.onNewBlock(blockNumber, receivedAt, source, resolvedHead);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch(err => {
          log('warn', `onNewBlock 异步处理异常：${sanitizeFlashLoopError(err)}`);
        });
      }
    } catch (err) {
      log('warn', `onNewBlock 处理异常：${sanitizeFlashLoopError(err)}`);
    }
    return true;
  }

  function emitSwapLog(event: CurveSwapLogEvent): void {
    if (!running || !options.onSwapLog) return;
    if (event.removed && !includeRemovedLogs) return;
    try {
      const maybePromise = options.onSwapLog(event);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch(err => {
          log('warn', `onSwapLog 异步处理异常：${sanitizeFlashLoopError(err)}`);
        });
      }
    } catch (err) {
      log('warn', `onSwapLog 处理异常：${sanitizeFlashLoopError(err)}`);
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
      const res = await options.readLatestBlock(signal);
      if (running && res !== null) {
        const receivedAt = now();
        if (typeof res === 'number') {
          if (Number.isSafeInteger(res) && res > 0) {
            const rejectReason = validateWsBlock(res, undefined, receivedAt);
            if (rejectReason) {
              log('warn', `HTTP 兜底轮询裸块号 #${res} 未通过跳变校验：${rejectReason}`);
            } else {
              // 裸块号不含区块时间戳，不得用当前本地时间覆写已验证 HTTP 锚点（防陈旧快照持续续期误杀主网 WS）
              emitBlock(res, 'http', undefined, receivedAt);
            }
          }
        } else {
          // P1-D11（L223）：对象分支强制校验非空时间戳、seenHeight 与 maxHeight，严禁空时间戳或跳变高块覆写 lastHttpAnchor / lastBlockNumber
          if (!Number.isSafeInteger(res.number) || res.number <= 0) {
            log('warn', `HTTP 兜底轮询返回非法区块号 ${String(res.number)}，已忽略`);
          } else if (res.timestamp === null || res.timestamp === undefined || !Number.isFinite(res.timestamp)) {
            log('warn', `HTTP 兜底轮询区块 #${res.number} 缺失有效时间戳，已拒绝`);
          } else {
            const anchor = resolveHttpAnchor();
            const seenHeight = Math.max(anchor?.blockNumber ?? 0, lastBlockNumber ?? 0);
            const maxAnchor = anchor
              ? anchor.blockNumber + Math.ceil(Math.max(0, receivedAt - anchor.observedAtMs) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
              : undefined;
            const maxLast = lastBlockNumber !== null
              ? lastBlockNumber + Math.ceil(Math.max(0, receivedAt - (lastBlockAt ?? receivedAt)) / 12_000) + MAX_RPC_HEAD_JUMP_BLOCKS
              : undefined;
            const maxHeight = maxAnchor !== undefined && maxLast !== undefined
              ? Math.min(maxAnchor, maxLast)
              : (maxAnchor ?? maxLast);
            if (!vaultHeadIsCurrent(res.number, res.timestamp, receivedAt, seenHeight, maxHeight)) {
              log('warn', `HTTP 兜底轮询区块 #${res.number} 时间戳异常、滞后或跳变超限（seen=#${seenHeight}${maxHeight !== undefined ? `, max=#${maxHeight}` : ''}），已拒绝`);
            } else {
              lastHttpAnchor = { blockNumber: res.number, observedAtMs: receivedAt };
              emitBlock(res.number, 'http', res, receivedAt);
            }
          }
        }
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
    headWatchdogTimer = clearTimer(headWatchdogTimer);
    const detach = detachSocketListeners;
    detachSocketListeners = null;
    detach?.();
    const sock = activeSocket;
    activeSocket = null;
    subscriptionId = null;
    logsSubscriptionId = null;
    chainVerified = false;
    chainIdReqId = null;
    subReqId = null;
    logsSubReqId = null;
    pingReqId = null;
    wsConnected = false;
    logsSubscribed = false;
    if (closeSocket && sock) {
      try { sock.close(1000, 'closing'); } catch { /* ignore */ }
    }
  }

  function triggerHeadStallReconnect(sock: WebSocketLike, elapsedMs: number): void {
    headStallReconnects += 1;
    handleSocketLoss(
      sock,
      `WebSocket(${wsLabel}) newHeads 订阅超过 ${staleHeadMs}ms 未推送新块（距上次新块 ${elapsedMs}ms，心跳响应不掩盖订阅静默死亡），强制重连并重新订阅`,
    );
  }

  function armHeadWatchdog(sock: WebSocketLike): void {
    headWatchdogTimer = clearTimer(headWatchdogTimer);
    if (!running || activeSocket !== sock) return;
    const elapsed = Math.max(0, now() - lastWsHeadReceivedAt);
    const waitMs = Math.max(50, staleHeadMs - elapsed);
    headWatchdogTimer = setTimeout(() => {
      headWatchdogTimer = null;
      if (!running || activeSocket !== sock) return;
      const sinceLastHead = now() - lastWsHeadReceivedAt;
      if (sinceLastHead >= staleHeadMs) {
        triggerHeadStallReconnect(sock, sinceLastHead);
        return;
      }
      armHeadWatchdog(sock);
    }, waitMs);
    headWatchdogTimer.unref?.();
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
      const sinceLastHead = now() - lastWsHeadReceivedAt;
      if (sinceLastHead > staleHeadMs) {
        triggerHeadStallReconnect(sock, sinceLastHead);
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
      // 建连后首帧强制校验 eth_chainId，通过前不置 wsConnected、不取消建连超时、不订阅 newHeads/logs
      chainVerified = false;
      lastWsActivityAt = now();
      chainIdReqId = nextRpcId++;
      try {
        sock.send(JSON.stringify({ jsonrpc: '2.0', id: chainIdReqId, method: 'eth_chainId', params: [] }));
      } catch (err) {
        handleSocketLoss(sock, `发送 eth_chainId 失败：${sanitizeFlashLoopError(err)}`);
      }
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

      // 0) 建连后首帧 eth_chainId 校验回执
      if (chainIdReqId !== null && msg.id === chainIdReqId) {
        chainIdReqId = null;
        if (msg.error) {
          const errText = typeof (msg.error as { message?: unknown }).message === 'string'
            ? (msg.error as { message: string }).message
            : 'eth_chainId 返回错误';
          handleSocketLoss(sock, `WebSocket(${wsLabel}) eth_chainId 校验失败：${errText}`);
          return;
        }
        const cid = parseOptionalHexQuantity(msg.result);
        if (cid === null || cid !== expectedChainId) {
          const actualLabel = typeof msg.result === 'string' ? msg.result : String(msg.result);
          handleSocketLoss(
            sock,
            `WebSocket(${wsLabel}) eth_chainId 不匹配（实际 ${actualLabel}，预期 0x${expectedChainId.toString(16)}），已断开并降级 HTTP`,
          );
          return;
        }
        chainVerified = true;
        connectTimer = clearTimer(connectTimer);
        wsConnected = true;
        const verifiedAt = now();
        lastWsActivityAt = verifiedAt;
        lastWsHeadReceivedAt = verifiedAt;
        subReqId = nextRpcId++;
        try {
          sock.send(JSON.stringify({ jsonrpc: '2.0', id: subReqId, method: 'eth_subscribe', params: ['newHeads'] }));
          if (wantSwapLogs) {
            logsSubReqId = nextRpcId++;
            sock.send(JSON.stringify({
              jsonrpc: '2.0',
              id: logsSubReqId,
              method: 'eth_subscribe',
              params: ['logs', { address: swapPools, topics: [CURVE_TOKEN_EXCHANGE_TOPIC] }],
            }));
          }
        } catch (err) {
          handleSocketLoss(sock, `发送 eth_subscribe 失败：${sanitizeFlashLoopError(err)}`);
          return;
        }
        setState('ws_connected', null);
        scheduleHeartbeat(sock);
        armHeadWatchdog(sock);
        return;
      }

      if (!chainVerified) return;

      // 1) newHeads 订阅回执
      if (subReqId !== null && msg.id === subReqId) {
        if (msg.error) {
          const errText = typeof (msg.error as { message?: unknown }).message === 'string'
            ? (msg.error as { message: string }).message
            : 'eth_subscribe(newHeads) 遭节点拒绝';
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

      // 1b) Curve TokenExchange logs 订阅回执（降级容错：若节点不支持 logs 订阅，不打断 newHeads）
      if (logsSubReqId !== null && msg.id === logsSubReqId) {
        if (msg.error) {
          logsSubscribed = false;
          const errText = typeof (msg.error as { message?: unknown }).message === 'string'
            ? (msg.error as { message: string }).message
            : 'eth_subscribe(logs) 遭节点拒绝';
          log('warn', `WebSocket(${wsLabel}) Curve Swap 日志订阅降级：${sanitizeFlashLoopError(errText)}`);
          emitStatus();
          return;
        }
        if (typeof msg.result === 'string' && msg.result.length > 0) {
          logsSubscriptionId = msg.result;
          logsSubscribed = true;
          emitStatus();
        }
        return;
      }

      // 2) 心跳 eth_blockNumber 应答（仅作 WS 传输探针与虚高跳变断连校验，不推进无时间戳块高水位、不刷新 lastWsHeadReceivedAt）
      if (pingReqId !== null && msg.id === pingReqId) {
        const num = parseHexBlockNumber(msg.result);
        if (num !== null) {
          const receivedAt = now();
          const rejectReason = validateWsBlock(num, undefined, receivedAt);
          if (rejectReason) {
            handleSocketLoss(sock, rejectReason);
            return;
          }
        }
        const sinceLastHead = now() - lastWsHeadReceivedAt;
        if (sinceLastHead > staleHeadMs) {
          triggerHeadStallReconnect(sock, sinceLastHead);
        }
        return;
      }

      // 3) eth_subscription 实时推送（newHeads 或 Curve TokenExchange logs）
      if (msg.method === 'eth_subscription' && msg.params && typeof msg.params === 'object') {
        const paramsObj = msg.params as { subscription?: unknown; result?: unknown };
        const subId = typeof paramsObj.subscription === 'string' ? paramsObj.subscription : null;

        // 3a) Curve TokenExchange 日志事件
        if (logsSubscriptionId && subId === logsSubscriptionId) {
          const receivedAt = now();
          const swapEv = decodeCurveSwapWsLog(paramsObj.result, receivedAt);
          if (swapEv) {
            if (swapEv.blockNumber !== null) {
              const rejectReason = validateWsBlock(swapEv.blockNumber, undefined, receivedAt);
              if (rejectReason) {
                handleSocketLoss(sock, rejectReason);
                return;
              }
            }
            emitSwapLog(swapEv);
          }
          return;
        }

        // 3b) newHeads 完整区块头透传
        if (subscriptionId && subId && subId !== subscriptionId) {
          return;
        }
        const head = parseBlockHead(paramsObj.result);
        if (head !== null) {
          const receivedAt = now();
          const rejectReason = validateWsBlock(head.number, head, receivedAt);
          if (rejectReason) {
            handleSocketLoss(sock, rejectReason);
            return;
          }
          const accepted = emitBlock(head.number, 'ws', head, receivedAt);
          if (accepted) {
            lastWsHeadReceivedAt = receivedAt;
            lastBlockReceivedAt = receivedAt;
            armHeadWatchdog(sock);
            reconnectAttempts = 0;
            lastError = null;
            // 收到 WS 新块后暂停 HTTP 兜底轮询
            stopFallbackPolling();
            if (state !== 'ws_connected') setState('ws_connected', null);
            else emitStatus();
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
        handleSocketLoss(sock, `WebSocket(${wsLabel}) 建连或 eth_chainId 校验超过 ${connectTimeoutMs}ms`);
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
    headWatchdogTimer = clearTimer(headWatchdogTimer);
    fallbackTimer = clearTimer(fallbackTimer);
    fallbackPolling = false;
    teardownSocket(true);
    const ctrl = stopController;
    stopController = null;
    ctrl?.abort(new DOMException('BlockHeadWatcher stopped', 'AbortError'));
    setState('stopped');
  }

  function resetHighWatermark(newHeight: number | null, observedAtMs?: number): void {
    const t = observedAtMs ?? now();
    if (newHeight === null) {
      lastBlockNumber = null;
      lastBlockHash = null;
      lastBlockAt = null;
      lastHead = null;
      lastHttpAnchor = null;
      emitStatus();
      return;
    }
    if (!Number.isSafeInteger(newHeight) || newHeight <= 0) return;
    let changed = false;
    if (lastBlockNumber !== null && lastBlockNumber - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
      lastBlockNumber = newHeight;
      lastBlockHash = null;
      lastBlockAt = t;
      lastHead = null;
      changed = true;
    }
    if (lastHttpAnchor !== null && lastHttpAnchor.blockNumber - newHeight > MAX_RPC_HEAD_JUMP_BLOCKS) {
      lastHttpAnchor = { blockNumber: newHeight, observedAtMs: t };
      changed = true;
    }
    if (changed) emitStatus();
  }

  return {
    start,
    stop,
    getStatus: snapshotStatus,
    isRunning: () => running,
    resetHighWatermark,
  };
}
