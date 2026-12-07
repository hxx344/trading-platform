// 通用以太坊主网 Flashbots MEV-Share SSE 事件流（支持动态热更新监听池地址）与 mev_sendBundle 同块 Backrun 提交客户端（L206/L213）。
import { anySignal } from '../any-signal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { addressOf } from '../aster/eip712.ts';
import { isAddress, isHex, lower, toQuantity, type Hex } from '../mev/codec.ts';
import { createKeepAliveFetch, createKeepAlivePool, type EthFetchImpl, type KeepAliveHttpPool } from './http-pool.ts';
import {
  DEFAULT_MEV_SHARE_RPC_URL,
  DEFAULT_MEV_SHARE_SSE_URL,
  sanitizeEndpointLabel,
  sanitizeEthError,
  validBuilderUrl,
} from './endpoints.ts';
import { signFlashbotsBody, type BuilderSubmissionDisposition } from './builder-client.ts';

export const DEFAULT_MEV_SHARE_BACKOFF_MS = [1_000, 2_000, 4_000, 10_000, 30_000] as const;
export const DEFAULT_MEV_SHARE_SUBMIT_TIMEOUT_MS = 2_500;
export const DEFAULT_MEV_SHARE_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_MEV_SHARE_IDLE_TIMEOUT_MS = 60_000;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const MAX_MEV_SHARE_RESPONSE_BYTES = 128 * 1024;
const UNCERTAIN_MEV_SHARE_ERR_RE = /\b(timeout|timed out|deadline|rate limit|too many requests|temporarily unavailable|try again|overloaded|internal error|service unavailable|bad gateway|gateway timeout|econnreset|socket|connection)\b/i;
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;

/** 常见主流 DEX Swap / Sync 日志 topic0，供 MEV-Share / WS 过滤快速识别大额兑换。 */
export const DEX_SWAP_TOPICS = {
  uniV2Swap: '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822',
  uniV2Sync: '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e06c203a9fbbbafeb',
  uniV3Swap: '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67',
  /** Uniswap v4 PoolManager Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee) */
  uniV4Swap: '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f',
  /** Curve TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought) */
  curveStableExchange: '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140',
  /** Curve TwoCrypto/TriCrypto TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought) */
  curveCryptoExchange: '0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72c18467c3c34cc98',
  /** Balancer v2 Vault Swap(bytes32 indexed poolId, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut) */
  balancerV2Swap: '0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b',
} as const;

export const ALL_DEX_SWAP_TOPIC_SET: ReadonlySet<string> = new Set(Object.values(DEX_SWAP_TOPICS));

export interface EthMevShareHintLog {
  address: string;
  topics: string[];
  data: string | null;
}

export interface EthMevShareHintTx {
  to: string | null;
  functionSelector: string | null;
  callData: string | null;
}

export interface EthMevShareHintEvent {
  hash: Hex;
  matchedAddresses: string[];
  matchedPoolIds: string[];
  hasSwapTopic: boolean;
  logs: EthMevShareHintLog[];
  txs: EthMevShareHintTx[];
  mevGasPrice: string | null;
  gasUsed: string | null;
  receivedAt: number;
}

export type EthMevShareStreamState = 'stopped' | 'connecting' | 'connected' | 'reconnecting';

export interface EthMevShareStreamStatus {
  state: EthMevShareStreamState;
  endpointLabel: string;
  connected: boolean;
  watchedCount: number;
  reconnectAttempts: number;
  eventsReceived: number;
  hintsMatched: number;
  lastEventAt: number | null;
  lastError: string | null;
}

export interface EthMevShareStreamOptions {
  sseUrl?: string;
  watchAddresses?: readonly string[];
  watchPoolIds?: readonly string[];
  onHint: (hint: EthMevShareHintEvent) => void | Promise<void>;
  onStatusChange?: (status: EthMevShareStreamStatus) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  fetchImpl?: EthFetchImpl;
  reconnectBackoffMs?: readonly number[];
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  now?: () => number;
}

export interface EthMevShareStream {
  start(): void;
  stop(): void;
  setWatchTargets(addresses: readonly string[], poolIds?: readonly string[]): void;
  getStatus(): EthMevShareStreamStatus;
  isRunning(): boolean;
}

export function parseEthMevShareHintPayload(
  rawJson: string,
  watchAddresses: ReadonlySet<string>,
  watchPoolIds: ReadonlySet<string>,
  receivedAt: number,
): EthMevShareHintEvent | null {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.hash !== 'string' || !HASH32_RE.test(obj.hash)) return null;
  const hash = obj.hash.toLowerCase() as Hex;

  const matchedAddr = new Set<string>();
  const matchedIds = new Set<string>();
  let hasSwapTopic = false;
  const logs: EthMevShareHintLog[] = [];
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
      const t0 = topics[0] ?? '';
      if (ALL_DEX_SWAP_TOPIC_SET.has(t0)) hasSwapTopic = true;
      if (watchAddresses.has(addr)) matchedAddr.add(addr);
      // Uni v4 PoolManager / Balancer v2 Vault 以 topics[1] 为 bytes32 poolId
      if (topics[1] && watchPoolIds.has(topics[1])) {
        matchedIds.add(topics[1]);
        matchedAddr.add(addr);
      }
    }
  }

  const txs: EthMevShareHintTx[] = [];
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
      if (to && watchAddresses.has(to)) matchedAddr.add(to);
    }
  }

  if (matchedAddr.size === 0 && matchedIds.size === 0) return null;

  return {
    hash,
    matchedAddresses: [...matchedAddr],
    matchedPoolIds: [...matchedIds],
    hasSwapTopic,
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

/** 创建可动态更新监听池集合的 Flashbots MEV-Share SSE 流客户端（严守 L206）。 */
export function createEthMevShareStream(options: EthMevShareStreamOptions): EthMevShareStream {
  const sseUrl = (options.sseUrl ?? DEFAULT_MEV_SHARE_SSE_URL).trim();
  if (!validSseHttpsUrl(sseUrl)) throw new TypeError('无效的 MEV-Share SSE URL（仅允许 https://）');
  const endpointLabel = sanitizeEndpointLabel(sseUrl);
  const now = options.now ?? Date.now;
  let ownPool: KeepAliveHttpPool | null = options.fetchImpl && options.fetchImpl !== fetch ? null : createKeepAlivePool();
  const fetchImpl: EthFetchImpl = (url, init) => {
    if (options.fetchImpl && options.fetchImpl !== fetch) return options.fetchImpl(url, init);
    if (!ownPool) ownPool = createKeepAlivePool();
    return ownPool.fetch(url, init);
  };
  const backoffSchedule = options.reconnectBackoffMs && options.reconnectBackoffMs.length > 0
    ? options.reconnectBackoffMs
    : DEFAULT_MEV_SHARE_BACKOFF_MS;
  const connectTimeoutMs = Math.max(200, Math.floor(options.connectTimeoutMs ?? DEFAULT_MEV_SHARE_CONNECT_TIMEOUT_MS));
  const idleTimeoutMs = options.idleTimeoutMs === 0
    ? 0
    : Math.max(200, Math.floor(options.idleTimeoutMs ?? DEFAULT_MEV_SHARE_IDLE_TIMEOUT_MS));

  let watchAddresses = new Set<string>();
  let watchPoolIds = new Set<string>();
  const applyTargets = (addresses: readonly string[] = [], poolIds: readonly string[] = []) => {
    const nextAddr = new Set<string>();
    for (const addr of addresses) if (isAddress(addr)) nextAddr.add(lower(addr));
    const nextIds = new Set<string>();
    for (const id of poolIds) if (HASH32_RE.test(id)) nextIds.add(id.toLowerCase());
    watchAddresses = nextAddr;
    watchPoolIds = nextIds;
  };
  applyTargets(options.watchAddresses, options.watchPoolIds);

  let running = false;
  let stopController: AbortController | null = null;
  let activeStreamController: AbortController | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  let state: EthMevShareStreamState = 'stopped';
  let connected = false;
  let reconnectAttempts = 0;
  let eventsReceived = 0;
  let hintsMatched = 0;
  let lastEventAt: number | null = null;
  let lastError: string | null = null;

  const snapshotStatus = (): EthMevShareStreamStatus => ({
    state,
    endpointLabel,
    connected,
    watchedCount: watchAddresses.size + watchPoolIds.size,
    reconnectAttempts,
    eventsReceived,
    hintsMatched,
    lastEventAt,
    lastError,
  });
  const emitStatus = () => { try { options.onStatusChange?.(snapshotStatus()); } catch { /* ignore */ } };
  const log = (level: 'info' | 'warn' | 'error', message: string) => { try { options.log?.(level, message); } catch { /* ignore */ } };
  const setState = (next: EthMevShareStreamState, err?: string | null) => {
    const changed = state !== next || (err !== undefined && lastError !== err);
    state = next;
    if (err !== undefined) lastError = err;
    if (changed) emitStatus();
  };
  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  };

  function dispatchEventBlock(block: string): void {
    if (!running) return;
    const dataLines: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (rawLine.startsWith(':')) continue;
      if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    const payload = dataLines.join('\n').trim();
    if (!payload) return;
    eventsReceived += 1;
    const ts = now();
    lastEventAt = ts;
    const hint = parseEthMevShareHintPayload(payload, watchAddresses, watchPoolIds, ts);
    if (!hint) return;
    hintsMatched += 1;
    emitStatus();
    try {
      const maybe = options.onHint(hint);
      if (maybe && typeof (maybe as Promise<void>).catch === 'function') {
        void (maybe as Promise<void>).catch(err => log('warn', `MEV-Share onHint 异步异常：${sanitizeEthError(err)}`));
      }
    } catch (err) {
      log('warn', `MEV-Share onHint 异常：${sanitizeEthError(err)}`);
    }
  }

  function scheduleReconnect(reason: string): void {
    connected = false;
    if (!running) return;
    clearReconnectTimer();
    const clean = sanitizeEthError(reason);
    const delayMs = backoffSchedule[Math.min(reconnectAttempts, backoffSchedule.length - 1)]!;
    reconnectAttempts += 1;
    setState('reconnecting', clean);
    log('warn', `MEV-Share(${endpointLabel}) 断开：${clean}，${delayMs}ms 后第 ${reconnectAttempts} 次重连`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; void connectLoop(); }, delayMs);
    reconnectTimer.unref?.();
  }

  async function connectLoop(): Promise<void> {
    if (!running || !stopController) return;
    const stopSig = stopController.signal;
    if (stopSig.aborted) return;

    setState('connecting');
    const streamController = new AbortController();
    activeStreamController = streamController;
    const onStop = () => streamController.abort(stopSig.reason ?? new DOMException('MevShareStream stopped', 'AbortError'));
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
      scheduleReconnect(connectTimedOut ? `MEV-Share SSE 建连超时（>${connectTimeoutMs}ms）` : (err instanceof Error ? err.message : '连接失败'));
      return;
    } finally {
      if (connectTimer !== null) { clearTimeout(connectTimer); connectTimer = null; }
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

    const clearIdleTimer = () => { if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null; } };
    const resetIdleTimer = () => {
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
    const onAbortReader = () => { void reader.cancel().catch(() => undefined); };
    stopSig.addEventListener('abort', onAbortReader, { once: true });

    try {
      resetIdleTimer();
      while (running && !stopSig.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER_BYTES) throw new Error('MEV-Share SSE 单事件缓冲区超出 256KB 上限');
        let sepMatch = /\r?\n\r?\n/.exec(buffer);
        while (sepMatch) {
          const block = buffer.slice(0, sepMatch.index);
          buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
          if (block.trim().length > 0) dispatchEventBlock(block);
          sepMatch = /\r?\n\r?\n/.exec(buffer);
        }
      }
      if (running && !stopSig.aborted) {
        scheduleReconnect(idleTimedOut ? `MEV-Share SSE 空闲超时（>${idleTimeoutMs}ms）` : 'MEV-Share SSE 流已关闭');
      }
    } catch (err) {
      if (running && !stopSig.aborted) {
        scheduleReconnect(idleTimedOut ? `MEV-Share SSE 空闲超时（>${idleTimeoutMs}ms）` : (err instanceof Error ? err.message : 'SSE 读取异常'));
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

  return {
    start() {
      if (running) return;
      running = true;
      stopController = new AbortController();
      reconnectAttempts = 0;
      lastError = null;
      void connectLoop();
    },
    stop() {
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
      const pool = ownPool;
      ownPool = null;
      if (pool) void pool.close();
      setState('stopped');
    },
    setWatchTargets(addresses, poolIds = []) {
      applyTargets(addresses, poolIds);
      emitStatus();
    },
    getStatus: snapshotStatus,
    isRunning: () => running,
  };
}

export interface MevShareBackrunParams {
  targetTxHash: Hex;
  backrunRawTx: Hex;
  backrunTxHash: Hex;
  targetBlockNumber: number;
  maxBlockNumber?: number;
  refundPercent?: number;
  relayUrl?: string;
  identityPrivateKey: string;
  timeoutMs?: number;
  fetchImpl?: EthFetchImpl;
  signal?: AbortSignal;
  now?: () => number;
}

export interface MevShareBundlePayload {
  version: 'v0.1';
  inclusion: { block: string; maxBlock?: string };
  /** 严守反夹击不变量：目标交易恒在索引 0，本方 Backrun 恒在索引 1 且 canRevert=false。 */
  body: [{ hash: Hex }, { tx: Hex; canRevert: false }];
  validity?: { refund: Array<{ bodyIdx: 0; percent: number }> };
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

export function buildMevShareBackrunPayload(params: {
  targetTxHash: Hex;
  backrunRawTx: Hex;
  targetBlockNumber: number;
  maxBlockNumber?: number;
  refundPercent?: number;
}): MevShareBundlePayload {
  if (!HASH32_RE.test(params.targetTxHash)) throw new TypeError('targetTxHash 须为 32 字节十六进制交易哈希');
  if (!isHex(params.backrunRawTx) || params.backrunRawTx.length < 10) throw new TypeError('backrunRawTx 须为有效的已签名十六进制交易');
  if (!Number.isSafeInteger(params.targetBlockNumber) || params.targetBlockNumber < 1) throw new RangeError('targetBlockNumber 须为正整数');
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
  if (refundPercent > 0) payload.validity = { refund: [{ bodyIdx: 0, percent: refundPercent }] };
  return payload;
}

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

  if (!validBuilderUrl(relayUrl)) return failLocal('MEV-Share Relay 端点须为纯净源站 https://<host>');
  if (!HASH32_RE.test(params.backrunTxHash)) return failLocal('backrunTxHash 格式无效');
  try { addressOf(params.identityPrivateKey); } catch { return failLocal('identityPrivateKey 格式无效'); }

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

  const fetchImpl = createKeepAliveFetch(params.fetchImpl);
  const timeoutMs = params.timeoutMs ?? DEFAULT_MEV_SHARE_SUBMIT_TIMEOUT_MS;
  const signal = anySignal([params.signal], timeoutMs);

  try {
    const bodyJson = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'mev_sendBundle', params: [payload] });
    const sigHeader = signFlashbotsBody(bodyJson, params.identityPrivateKey).headerValue;
    const res = await fetchImpl(relayUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'X-Flashbots-Signature': sigHeader },
      body: bodyJson,
      signal,
      redirect: 'error',
    });

    const httpStatus = res.status;
    if (!res.ok) {
      let detail = `HTTP ${httpStatus}`;
      try {
        const errBody = await readJsonResponse(res, { maxBytes: 16 * 1024, signal }) as { error?: { message?: unknown } };
        if (typeof errBody?.error?.message === 'string' && errBody.error.message.trim()) detail = `HTTP ${httpStatus}: ${errBody.error.message.trim()}`;
      } catch { await res.body?.cancel().catch(() => undefined); }
      const isDet = httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429
        && !UNCERTAIN_MEV_SHARE_ERR_RE.test(detail);
      return {
        ok: false, disposition: isDet ? 'rejected' : 'unknown', endpointLabel,
        targetTxHash: payload.body[0].hash, backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
        targetBlockNumber: params.targetBlockNumber, maxBlockNumber, bundleHash: null, httpStatus,
        latencyMs: Math.max(0, now() - startedAt), notSent: false, error: sanitizeEthError(detail),
      };
    }

    const body = await readJsonResponse(res, { maxBytes: MAX_MEV_SHARE_RESPONSE_BYTES, signal }) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('MEV-Share JSON-RPC 应答格式无效');
    if (body.error && typeof body.error === 'object') {
      const errObj = body.error as { code?: unknown; message?: unknown };
      const msg = typeof errObj.message === 'string' ? errObj.message : 'MEV-Share 拒绝捆绑包';
      const isDet = (errObj.code === -32600 || errObj.code === -32601 || errObj.code === -32602)
        && !UNCERTAIN_MEV_SHARE_ERR_RE.test(msg);
      return {
        ok: false, disposition: isDet ? 'rejected' : 'unknown', endpointLabel,
        targetTxHash: payload.body[0].hash, backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
        targetBlockNumber: params.targetBlockNumber, maxBlockNumber, bundleHash: null, httpStatus,
        latencyMs: Math.max(0, now() - startedAt), notSent: false, error: sanitizeEthError(msg),
      };
    }
    if (body.result === undefined || body.result === null) {
      return {
        ok: false, disposition: 'unknown', endpointLabel,
        targetTxHash: payload.body[0].hash, backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
        targetBlockNumber: params.targetBlockNumber, maxBlockNumber, bundleHash: null, httpStatus,
        latencyMs: Math.max(0, now() - startedAt), notSent: false, error: 'MEV-Share 应答缺少 result 字段',
      };
    }

    let bundleHash: string | null = null;
    if (typeof body.result === 'string' && body.result.trim()) bundleHash = body.result.trim();
    else if (body.result && typeof body.result === 'object' && !Array.isArray(body.result)) {
      const rec = body.result as Record<string, unknown>;
      if (typeof rec.bundleHash === 'string' && rec.bundleHash.trim()) bundleHash = rec.bundleHash.trim();
      else if (typeof rec.smart === 'string' && rec.smart.trim()) bundleHash = rec.smart.trim();
    }

    return {
      ok: true, disposition: 'accepted', endpointLabel,
      targetTxHash: payload.body[0].hash, backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
      targetBlockNumber: params.targetBlockNumber, maxBlockNumber, bundleHash, httpStatus,
      latencyMs: Math.max(0, now() - startedAt), notSent: false, error: null,
    };
  } catch (err) {
    return {
      ok: false, disposition: 'unknown', endpointLabel,
      targetTxHash: payload.body[0].hash, backrunTxHash: params.backrunTxHash.toLowerCase() as Hex,
      targetBlockNumber: params.targetBlockNumber, maxBlockNumber, bundleHash: null, httpStatus: null,
      latencyMs: Math.max(0, now() - startedAt), notSent: false, error: sanitizeEthError(err),
    };
  }
}
