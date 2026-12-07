// Flashbots MEV-Share SSE 事件流解析与 mev_sendBundle 同块 N Backrun 提交客户端（Phase 1 A2，L206）。
// 关键保障：
// 1) 订阅 https://mev-share.flashbots.net SSE 流，仅筛选触及 Curve apxUSD/USDC 或 apyUSD/apxUSD 池的受保护交易提示；
// 2) 通过 mev_sendBundle 提交 [pendingTxHash, signedBackrunRawTx]（canRevert=false），前置砸盘不成立时零 Gas 自动丢弃；
// 3) 全链路严守 L206（使用 anySignal，严禁 AbortSignal.any），支持断线指数退避重连、单事件字节上限保护与 stop() 零泄漏清理；
// 4) 所有 URL/错误文本均经脱敏处理，严禁在日志或返回值暴露私钥或凭据。
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { addressOf } from '../aster/eip712.ts';
import { isAddress, isHex, lower, toQuantity, type Hex } from '../mev/codec.ts';
import { APYX_CONTRACTS, CURVE_TOKEN_EXCHANGE_TOPIC } from './contracts.ts';
import { createKeepAliveFetch } from './http-pool.ts';
import type { FetchImpl } from './rpc.ts';
import {
  DEFAULT_MEV_SHARE_RPC_URL,
  DEFAULT_MEV_SHARE_SSE_URL,
  sanitizeEndpointLabel,
  sanitizeFlashLoopError,
  validBuilderUrl,
} from './flash-loop-types.ts';
import { signFlashbotsBody, type BuilderSubmissionDisposition } from './flash-loop-builder.ts';

export const DEFAULT_MEV_SHARE_BACKOFF_MS = [1_000, 2_000, 4_000, 10_000, 30_000] as const;
export const DEFAULT_MEV_SHARE_SUBMIT_TIMEOUT_MS = 2_500;
export const DEFAULT_MEV_SHARE_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_MEV_SHARE_IDLE_TIMEOUT_MS = 60_000;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const MAX_MEV_SHARE_RESPONSE_BYTES = 128 * 1024;
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;
const AMBIGUOUS_MEV_SHARE_ERROR_RE = /already\s+known|nonce\s+too\s+low|already\s+submitted|duplicate|rate\s*limit|too\s+many\s+requests|temporar(?:ily|y)|timeout|timed\s+out|busy|overload|try\s+again|internal\s+error|service\s+unavailable/i;

async function readErrorBodyTextLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      if (take > 0) {
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(merged).trim();
}

export const DEFAULT_MEV_SHARE_WATCH_POOLS = [
  lower(APYX_CONTRACTS.curveApxUsdc),
  lower(APYX_CONTRACTS.curveApyApx),
] as const;

export interface MevShareHintLog {
  address: string;
  topics: string[];
  data: string | null;
}

export interface MevShareHintTx {
  to: string | null;
  functionSelector: string | null;
  callData: string | null;
}

export interface MevShareHintEvent {
  /** 待同块 Backrun 的目标受保护交易哈希（32 字节 hex）。 */
  hash: Hex;
  /** 命中的监听池地址列表（去重小写）。 */
  matchedPools: string[];
  /** 是否在日志中命中 Curve TokenExchange topic0。 */
  hasCurveSwapTopic: boolean;
  logs: MevShareHintLog[];
  txs: MevShareHintTx[];
  mevGasPrice: string | null;
  gasUsed: string | null;
  receivedAt: number;
}

export type MevShareStreamState = 'stopped' | 'connecting' | 'connected' | 'reconnecting';

export interface MevShareStreamStatus {
  state: MevShareStreamState;
  endpointLabel: string;
  connected: boolean;
  reconnectAttempts: number;
  eventsReceived: number;
  hintsMatched: number;
  lastEventAt: number | null;
  lastError: string | null;
}

export interface MevShareStreamOptions {
  /** MEV-Share SSE 源地址（默认 https://mev-share.flashbots.net）。 */
  sseUrl?: string;
  /** 监听的目标池/合约地址列表（默认 Curve apxUSD/USDC + apyUSD/apxUSD）。 */
  watchAddresses?: readonly string[];
  onHint: (hint: MevShareHintEvent) => void | Promise<void>;
  onStatusChange?: (status: MevShareStreamStatus) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  fetchImpl?: FetchImpl;
  reconnectBackoffMs?: readonly number[];
  /** 仅用于初始建连与响应头超时（毫秒，默认 10_000ms）；建连成功后立即清除，绝不中断长连接 SSE 正文流。 */
  connectTimeoutMs?: number;
  /** 可选独立 SSE 空闲看门狗超时（毫秒，默认 60_000ms，传 0 关闭）；任何字节（含 `:ping` 心跳注释）均重置。 */
  idleTimeoutMs?: number;
  now?: () => number;
}

export interface MevShareStream {
  start(): void;
  stop(): void;
  getStatus(): MevShareStreamStatus;
  isRunning(): boolean;
}

/** 解析单条 MEV-Share SSE data JSON 并按目标池地址集合过滤。 */
export function parseMevShareHintPayload(
  rawJson: string,
  watchAddresses: ReadonlySet<string>,
  receivedAt: number,
): MevShareHintEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.hash !== 'string' || !HASH32_RE.test(obj.hash)) return null;
  const hash = obj.hash.toLowerCase() as Hex;

  const matchedSet = new Set<string>();
  let hasCurveSwapTopic = false;
  const logs: MevShareHintLog[] = [];
  if (Array.isArray(obj.logs)) {
    for (const entry of obj.logs) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.address !== 'string' || !isAddress(rec.address)) continue;
      const addr = lower(rec.address);
      const topics = Array.isArray(rec.topics)
        ? rec.topics.filter((t): t is string => typeof t === 'string').map(t => t.toLowerCase())
        : [];
      const data = typeof rec.data === 'string' && isHex(rec.data) ? rec.data.toLowerCase() : null;
      logs.push({ address: addr, topics, data });
      if (watchAddresses.has(addr)) {
        matchedSet.add(addr);
        if (topics[0] === CURVE_TOKEN_EXCHANGE_TOPIC) hasCurveSwapTopic = true;
      }
    }
  }

  const txs: MevShareHintTx[] = [];
  if (Array.isArray(obj.txs)) {
    for (const entry of obj.txs) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const to = typeof rec.to === 'string' && isAddress(rec.to) ? lower(rec.to) : null;
      const functionSelector = typeof rec.functionSelector === 'string' && /^0x[0-9a-fA-F]{8}$/.test(rec.functionSelector)
        ? rec.functionSelector.toLowerCase()
        : null;
      const callData = typeof rec.callData === 'string' && isHex(rec.callData) ? rec.callData.toLowerCase() : null;
      txs.push({ to, functionSelector, callData });
      if (to && watchAddresses.has(to)) {
        matchedSet.add(to);
      }
    }
  }

  if (matchedSet.size === 0) return null;

  return {
    hash,
    matchedPools: [...matchedSet],
    hasCurveSwapTopic,
    logs,
    txs,
    mevGasPrice: typeof obj.mevGasPrice === 'string' ? obj.mevGasPrice : null,
    gasUsed: typeof obj.gasUsed === 'string' ? obj.gasUsed : null,
    receivedAt,
  };
}

function validSseHttpsUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > 512) return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
  return parsed.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(parsed.hostname);
}

/**
 * 创建 Flashbots MEV-Share SSE 流客户端（支持指数退避断线重连与 L206 严格信号取消）。
 */
export function createMevShareStream(options: MevShareStreamOptions): MevShareStream {
  const sseUrl = (options.sseUrl ?? DEFAULT_MEV_SHARE_SSE_URL).trim();
  if (!validSseHttpsUrl(sseUrl)) {
    throw new TypeError('无效的 MEV-Share SSE URL（仅允许 https://）');
  }
  const endpointLabel = sanitizeEndpointLabel(sseUrl);
  const now = options.now ?? Date.now;
  const fetchImpl: FetchImpl = createKeepAliveFetch(options.fetchImpl);
  const backoffSchedule = options.reconnectBackoffMs && options.reconnectBackoffMs.length > 0
    ? options.reconnectBackoffMs
    : DEFAULT_MEV_SHARE_BACKOFF_MS;
  const connectTimeoutMs = Math.max(200, Math.floor(options.connectTimeoutMs ?? DEFAULT_MEV_SHARE_CONNECT_TIMEOUT_MS));
  const idleTimeoutMs = options.idleTimeoutMs === 0
    ? 0
    : Math.max(200, Math.floor(options.idleTimeoutMs ?? DEFAULT_MEV_SHARE_IDLE_TIMEOUT_MS));

  const watchSet = new Set<string>();
  const rawAddresses = options.watchAddresses && options.watchAddresses.length > 0
    ? options.watchAddresses
    : DEFAULT_MEV_SHARE_WATCH_POOLS;
  for (const addr of rawAddresses) {
    if (isAddress(addr)) watchSet.add(lower(addr));
  }

  let running = false;
  let stopController: AbortController | null = null;
  let activeStreamController: AbortController | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  let state: MevShareStreamState = 'stopped';
  let connected = false;
  let reconnectAttempts = 0;
  let eventsReceived = 0;
  let hintsMatched = 0;
  let lastEventAt: number | null = null;
  let lastError: string | null = null;

  function snapshotStatus(): MevShareStreamStatus {
    return {
      state,
      endpointLabel,
      connected,
      reconnectAttempts,
      eventsReceived,
      hintsMatched,
      lastEventAt,
      lastError,
    };
  }

  function emitStatus(): void {
    try {
      options.onStatusChange?.(snapshotStatus());
    } catch {
      // ignore status callback error
    }
  }

  function log(level: 'info' | 'warn' | 'error', message: string): void {
    try {
      options.log?.(level, message);
    } catch {
      // ignore logger error
    }
  }

  function setState(next: MevShareStreamState, err?: string | null): void {
    const changed = state !== next || (err !== undefined && lastError !== err);
    state = next;
    if (err !== undefined) lastError = err;
    if (changed) emitStatus();
  }

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function dispatchEventBlock(block: string): void {
    if (!running) return;
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith(':')) continue; // SSE 心跳注释
      if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    if (!payload) return;

    eventsReceived += 1;
    const ts = now();
    lastEventAt = ts;
    const hint = parseMevShareHintPayload(payload, watchSet, ts);
    if (!hint) return;
    hintsMatched += 1;
    emitStatus();
    try {
      const maybePromise = options.onHint(hint);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        void (maybePromise as Promise<void>).catch(err => {
          log('warn', `MEV-Share onHint 异步处理异常：${sanitizeFlashLoopError(err)}`);
        });
      }
    } catch (err) {
      log('warn', `MEV-Share onHint 处理异常：${sanitizeFlashLoopError(err)}`);
    }
  }

  function scheduleReconnect(reason: string): void {
    connected = false;
    if (!running) return;
    clearReconnectTimer();
    const clean = sanitizeFlashLoopError(reason);
    const delayIdx = Math.min(reconnectAttempts, backoffSchedule.length - 1);
    const delayMs = backoffSchedule[delayIdx]!;
    reconnectAttempts += 1;
    setState('reconnecting', clean);
    log('warn', `MEV-Share(${endpointLabel}) 断开：${clean}，将在 ${delayMs}ms 后第 ${reconnectAttempts} 次重连`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectLoop();
    }, delayMs);
    reconnectTimer.unref?.();
  }

  async function connectLoop(): Promise<void> {
    if (!running || !stopController) return;
    const stopSig = stopController.signal;
    if (stopSig.aborted) return;

    setState('connecting');
    // P2 #6 (L206)：建连超时仅约束初始 fetch 响应头阶段；建连成功后立即 clearTimeout，绝不误杀健康的 SSE 长连接流！
    const streamController = new AbortController();
    activeStreamController = streamController;
    const onStop = (): void => {
      streamController.abort(stopSig.reason ?? new DOMException('MevShareStream stopped', 'AbortError'));
    };
    stopSig.addEventListener('abort', onStop, { once: true });

    let connectTimedOut = false;
    let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      connectTimer = null;
      connectTimedOut = true;
      streamController.abort(new DOMException(`MEV-Share SSE 建连超过 ${connectTimeoutMs}ms`, 'TimeoutError'));
    }, connectTimeoutMs);
    connectTimer.unref?.();

    let res: Response;
    try {
      res = await fetchImpl(sseUrl, {
        method: 'GET',
        headers: { accept: 'text/event-stream', 'cache-control': 'no-cache' },
        signal: streamController.signal,
        redirect: 'error',
      });
    } catch (err) {
      stopSig.removeEventListener('abort', onStop);
      if (activeStreamController === streamController) activeStreamController = null;
      if (!running || stopSig.aborted) return;
      const reason = connectTimedOut
        ? `MEV-Share SSE 建连超时（>${connectTimeoutMs}ms）`
        : (err instanceof Error ? err.message : '连接失败');
      scheduleReconnect(reason);
      return;
    } finally {
      if (connectTimer !== null) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    }

    if (!running || stopSig.aborted) {
      stopSig.removeEventListener('abort', onStop);
      if (activeStreamController === streamController) activeStreamController = null;
      await res.body?.cancel().catch(() => undefined);
      return;
    }
    if (!res.ok || !res.body) {
      stopSig.removeEventListener('abort', onStop);
      if (activeStreamController === streamController) activeStreamController = null;
      await res.body?.cancel().catch(() => undefined);
      scheduleReconnect(`HTTP ${res.status}`);
      return;
    }

    connected = true;
    reconnectAttempts = 0;
    setState('connected', null);

    const reader = res.body.getReader();
    activeReader = reader;
    const decoder = new TextDecoder();
    let buffer = '';
    let idleTimedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearIdleTimer = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdleTimer = (): void => {
      clearIdleTimer();
      if (idleTimeoutMs <= 0 || !running || stopSig.aborted) return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        idleTimedOut = true;
        streamController.abort(new DOMException(`MEV-Share SSE 空闲超过 ${idleTimeoutMs}ms`, 'TimeoutError'));
        void reader.cancel().catch(() => undefined);
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const onAbortReader = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    stopSig.addEventListener('abort', onAbortReader, { once: true });

    try {
      resetIdleTimer();
      while (running && !stopSig.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER_BYTES) {
          throw new Error('MEV-Share SSE 单事件缓冲区超出 256KB 上限');
        }
        // 支持 \n\n 与 \r\n\r\n 分隔符
        let sepMatch = /\r?\n\r?\n/.exec(buffer);
        while (sepMatch) {
          const block = buffer.slice(0, sepMatch.index);
          buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
          if (block.trim().length > 0) {
            dispatchEventBlock(block);
          }
          sepMatch = /\r?\n\r?\n/.exec(buffer);
        }
      }
      if (running && !stopSig.aborted) {
        scheduleReconnect(idleTimedOut ? `MEV-Share SSE 空闲超时（>${idleTimeoutMs}ms）` : 'MEV-Share SSE 流已关闭');
      }
    } catch (err) {
      if (running && !stopSig.aborted) {
        const reason = idleTimedOut
          ? `MEV-Share SSE 空闲超时（>${idleTimeoutMs}ms）`
          : (err instanceof Error ? err.message : 'SSE 读取异常');
        scheduleReconnect(reason);
      }
    } finally {
      clearIdleTimer();
      stopSig.removeEventListener('abort', onStop);
      stopSig.removeEventListener('abort', onAbortReader);
      if (activeStreamController === streamController) activeStreamController = null;
      if (activeReader === reader) activeReader = null;
      await reader.cancel().catch(() => undefined);
      connected = false;
    }
  }

  function start(): void {
    if (running) return;
    running = true;
    stopController = new AbortController();
    reconnectAttempts = 0;
    lastError = null;
    void connectLoop();
  }

  function stop(): void {
    if (!running && state === 'stopped') return;
    running = false;
    connected = false;
    clearReconnectTimer();
    const reader = activeReader;
    activeReader = null;
    if (reader) void reader.cancel().catch(() => undefined);
    const streamCtrl = activeStreamController;
    activeStreamController = null;
    streamCtrl?.abort(new DOMException('MevShareStream stopped', 'AbortError'));
    const ctrl = stopController;
    stopController = null;
    ctrl?.abort(new DOMException('MevShareStream stopped', 'AbortError'));
    setState('stopped');
  }

  return {
    start,
    stop,
    getStatus: snapshotStatus,
    isRunning: () => running,
  };
}

// ============================================================================
// mev_sendBundle 同块 N Backrun 构造与提交
// ============================================================================

export interface MevShareBackrunParams {
  /** 待跟单的目标受保护交易哈希（来自 MEV-Share SSE 提示）。 */
  targetTxHash: Hex;
  /** 本方已签名的循环贷 Backrun 交易字节（canRevert=false）。 */
  backrunRawTx: Hex;
  /** 本方本地计算出的 Backrun 交易哈希（32 字节 hex）。 */
  backrunTxHash: Hex;
  /** 目标打包区块号 N（同块或 N+1）。 */
  targetBlockNumber: number;
  /** 可选最大区块号（默认等于 targetBlockNumber，最大跨度 5 块）。 */
  maxBlockNumber?: number;
  /** 向目标交易发送方返还的 MEV 返佣比例（0–99%，默认 50% 提升竞标胜率）。 */
  refundPercent?: number;
  /** 可选自定义 MEV-Share RPC 端点（默认 https://relay.flashbots.net）。 */
  relayUrl?: string;
  /** 独立 Flashbots 身份私钥（严禁复用 Operator 交易私钥）。 */
  identityPrivateKey: string;
  timeoutMs?: number;
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  now?: () => number;
}

export interface MevShareBundlePayload {
  version: 'v0.1';
  inclusion: {
    block: string;
    maxBlock?: string;
  };
  body: [
    { hash: Hex },
    { tx: Hex; canRevert: false },
  ];
  validity?: {
    refund: Array<{ bodyIdx: 0; percent: number }>;
  };
}

export interface MevShareBundleSubmitResult {
  ok: boolean;
  disposition: BuilderSubmissionDisposition;
  endpointLabel: string;
  targetTxHash: Hex;
  backrunTxHash: Hex;
  targetBlockNumber: number;
  maxBlockNumber: number;
  bundleHash: string | null;
  httpStatus: number | null;
  latencyMs: number;
  notSent: boolean;
  error: string | null;
}

/** 构造标准 Flashbots MEV-Share v0.1 mev_sendBundle 参数对象。 */
export function buildMevShareBackrunPayload(params: {
  targetTxHash: Hex;
  backrunRawTx: Hex;
  targetBlockNumber: number;
  maxBlockNumber?: number;
  refundPercent?: number;
}): MevShareBundlePayload {
  if (!HASH32_RE.test(params.targetTxHash)) {
    throw new TypeError('targetTxHash 须为 32 字节十六进制交易哈希');
  }
  if (!isHex(params.backrunRawTx) || params.backrunRawTx.length < 10) {
    throw new TypeError('backrunRawTx 须为有效的已签名十六进制交易');
  }
  if (!Number.isSafeInteger(params.targetBlockNumber) || params.targetBlockNumber < 1) {
    throw new RangeError('targetBlockNumber 须为正整数');
  }
  const maxBlock = params.maxBlockNumber ?? params.targetBlockNumber;
  if (!Number.isSafeInteger(maxBlock) || maxBlock < params.targetBlockNumber || maxBlock - params.targetBlockNumber > 5) {
    throw new RangeError('maxBlockNumber 须介于 targetBlockNumber 与 targetBlockNumber + 5 之间');
  }
  const refundPercent = params.refundPercent ?? 50;
  if (!Number.isSafeInteger(refundPercent) || refundPercent < 0 || refundPercent > 99) {
    throw new RangeError('refundPercent 须为 0 至 99 的整数');
  }

  const payload: MevShareBundlePayload = {
    version: 'v0.1',
    inclusion: {
      block: toQuantity(params.targetBlockNumber),
      ...(maxBlock > params.targetBlockNumber ? { maxBlock: toQuantity(maxBlock) } : {}),
    },
    body: [
      { hash: params.targetTxHash.toLowerCase() as Hex },
      { tx: params.backrunRawTx.toLowerCase() as Hex, canRevert: false },
    ],
  };
  if (refundPercent > 0) {
    payload.validity = {
      refund: [{ bodyIdx: 0, percent: refundPercent }],
    };
  }
  return payload;
}

/**
 * 向 Flashbots MEV-Share Relay 提交 mev_sendBundle 同块 N Backrun 捆绑包。
 * 使用 X-Flashbots-Signature 鉴权；失败/不确定返回保守 disposition='unknown'（严守 L213）。
 */
export async function submitMevShareBackrunBundle(params: MevShareBackrunParams): Promise<MevShareBundleSubmitResult> {
  const now = params.now ?? Date.now;
  const startedAt = now();
  const relayUrl = (params.relayUrl ?? DEFAULT_MEV_SHARE_RPC_URL).trim();
  const endpointLabel = sanitizeEndpointLabel(relayUrl);
  const maxBlockNumber = params.maxBlockNumber ?? params.targetBlockNumber;

  const failLocal = (error: string): MevShareBundleSubmitResult => ({
    ok: false,
    disposition: 'rejected',
    endpointLabel,
    targetTxHash: params.targetTxHash.toLowerCase() as Hex,
    backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
    targetBlockNumber: params.targetBlockNumber,
    maxBlockNumber,
    bundleHash: null,
    httpStatus: null,
    latencyMs: Math.max(0, now() - startedAt),
    notSent: true,
    error,
  });

  if (!validBuilderUrl(relayUrl)) {
    return failLocal('MEV-Share Relay 端点须为纯净源站 https://<host>');
  }
  if (!HASH32_RE.test(params.backrunTxHash)) {
    return failLocal('backrunTxHash 格式无效');
  }
  try {
    addressOf(params.identityPrivateKey);
  } catch {
    return failLocal('identityPrivateKey 格式无效');
  }

  let payload: MevShareBundlePayload;
  try {
    payload = buildMevShareBackrunPayload({
      targetTxHash: params.targetTxHash,
      backrunRawTx: params.backrunRawTx,
      targetBlockNumber: params.targetBlockNumber,
      maxBlockNumber,
      refundPercent: params.refundPercent,
    });
  } catch (err) {
    return failLocal(err instanceof Error ? err.message : 'mev_sendBundle 参数无效');
  }

  const fetchImpl: FetchImpl = createKeepAliveFetch(params.fetchImpl);
  const timeoutMs = params.timeoutMs ?? DEFAULT_MEV_SHARE_SUBMIT_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    const bodyJson = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'mev_sendBundle',
      params: [payload],
    });
    const sigHeader = signFlashbotsBody(bodyJson, params.identityPrivateKey).headerValue;
    const res = await fetchImpl(relayUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'X-Flashbots-Signature': sigHeader,
      },
      body: bodyJson,
      signal,
      redirect: 'error',
    });

    const httpStatus = res.status;
    if (!res.ok) {
      let detail = `HTTP ${httpStatus}`;
      try {
        const rawErrText = await readErrorBodyTextLimited(res, 16 * 1024);
        if (rawErrText) {
          let extracted = '';
          try {
            const errBody = JSON.parse(rawErrText) as { error?: { message?: unknown } | string; message?: unknown };
            if (errBody?.error && typeof errBody.error === 'object' && typeof errBody.error.message === 'string') {
              extracted = errBody.error.message.trim();
            } else if (typeof errBody?.error === 'string') {
              extracted = errBody.error.trim();
            } else if (typeof errBody?.message === 'string') {
              extracted = errBody.message.trim();
            }
          } catch {
            extracted = rawErrText.slice(0, 240);
          }
          if (extracted) detail = `HTTP ${httpStatus}: ${extracted}`;
        }
      } catch {
        await res.body?.cancel().catch(() => undefined);
      }
      // P2-5：HTTP 4xx 若命中不确定错误（already known / nonce too low / rate limit 等）保守判 unknown
      const isDet = httpStatus >= 400
        && httpStatus < 500
        && httpStatus !== 408
        && httpStatus !== 429
        && !AMBIGUOUS_MEV_SHARE_ERROR_RE.test(detail);
      return {
        ok: false,
        disposition: isDet ? 'rejected' : 'unknown',
        endpointLabel,
        targetTxHash: payload.body[0].hash,
        backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
        targetBlockNumber: params.targetBlockNumber,
        maxBlockNumber,
        bundleHash: null,
        httpStatus,
        latencyMs: Math.max(0, now() - startedAt),
        notSent: false,
        error: sanitizeFlashLoopError(detail),
      };
    }

    const body = await readJsonResponse(res, { maxBytes: MAX_MEV_SHARE_RESPONSE_BYTES, signal }) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('MEV-Share JSON-RPC 应答格式无效');
    }
    if (body.error && typeof body.error === 'object') {
      const errObj = body.error as { code?: unknown; message?: unknown };
      const msg = typeof errObj.message === 'string' ? errObj.message : 'MEV-Share 拒绝捆绑包';
      const isDet = (errObj.code === -32600 || errObj.code === -32601 || errObj.code === -32602)
        && !AMBIGUOUS_MEV_SHARE_ERROR_RE.test(msg);
      return {
        ok: false,
        disposition: isDet ? 'rejected' : 'unknown',
        endpointLabel,
        targetTxHash: payload.body[0].hash,
        backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
        targetBlockNumber: params.targetBlockNumber,
        maxBlockNumber,
        bundleHash: null,
        httpStatus,
        latencyMs: Math.max(0, now() - startedAt),
        notSent: false,
        error: sanitizeFlashLoopError(msg),
      };
    }

    // P2-5：JSON-RPC 应答缺少 result（undefined / null）不可误判 accepted，保守判 unknown
    if (body.result === undefined || body.result === null) {
      return {
        ok: false,
        disposition: 'unknown',
        endpointLabel,
        targetTxHash: payload.body[0].hash,
        backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
        targetBlockNumber: params.targetBlockNumber,
        maxBlockNumber,
        bundleHash: null,
        httpStatus,
        latencyMs: Math.max(0, now() - startedAt),
        notSent: false,
        error: 'MEV-Share JSON-RPC 应答缺少 result 字段，无法确认是否受理',
      };
    }

    let bundleHash: string | null = null;
    if (typeof body.result === 'string' && body.result.trim()) {
      bundleHash = body.result.trim();
    } else if (body.result && typeof body.result === 'object' && !Array.isArray(body.result)) {
      const rec = body.result as Record<string, unknown>;
      if (typeof rec.bundleHash === 'string' && rec.bundleHash.trim()) bundleHash = rec.bundleHash.trim();
      else if (typeof rec.smart === 'string' && rec.smart.trim()) bundleHash = rec.smart.trim();
    }

    return {
      ok: true,
      disposition: 'accepted',
      endpointLabel,
      targetTxHash: payload.body[0].hash,
      backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
      targetBlockNumber: params.targetBlockNumber,
      maxBlockNumber,
      bundleHash,
      httpStatus,
      latencyMs: Math.max(0, now() - startedAt),
      notSent: false,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      disposition: 'unknown',
      endpointLabel,
      targetTxHash: payload.body[0].hash,
      backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
      targetBlockNumber: params.targetBlockNumber,
      maxBlockNumber,
      bundleHash: null,
      httpStatus: null,
      latencyMs: Math.max(0, now() - startedAt),
      notSent: false,
      error: sanitizeFlashLoopError(err),
    };
  }
}
