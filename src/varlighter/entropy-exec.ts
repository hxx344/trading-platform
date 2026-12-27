// Hyperliquid（Entropy io / XYZ / HL 主盘永续）专用常驻 WebSocket 下单通道与泛化 ALO 挂撤单执行器（docs/dexspread.md §55.3 / §66.5 M2）。
// 独立于行情 HyperliquidStream，避免被 l2Book 队头阻塞；严格遵守 L039/L084/L206/L207/L212：
// - 只有 socket.send() 之前就未就绪时才返回 unavailable（允许调用方安全改走 HTTP）；
// - 一旦经 socket.send() 发出后断线、超时或回包不可读，一律返回 unknown，绝不重发；
// - 泛化支持主盘（dex = null，asset = market.id）与 HIP-3 子盘（dex = 'io' | 'xyz'，hip3Asset）；
// - 不使用 AbortSignal.any，每次等待显式挂/摘监听器；错误与状态全文脱敏。
import { warmSecp256k1 } from '../aster/eip712.ts';
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import { ENTROPY_ENDPOINTS, type Connect, type FetchLike, type SocketLike } from './feeds.ts';
import { cancelByCloidAction, hip3Asset, iocOrderAction, signL1Action } from './hyperliquid.ts';
import { createLatencyWindow, type LatencyDist } from './latency-window.ts';
import type { EntropyKey } from './livekeys.ts';
import {
  makerSlowCoinOf,
  makerSlowDexOf,
  type MakerSlowVenue,
} from './maker-types.ts';
import type { MarketSpec } from './model.ts';
import {
  ALO_REJECT_TEXT,
  IOC_MISS_TEXT,
  cloidOf,
  inspectUnknownOid,
  verifyEntropyAgent,
  type AloPlaceOutcome,
  type CancelOutcome,
  type OrderOutcome,
  type OrderStatusInspect,
  type OrderSubmitTransport,
  type ResolveOutcome,
  type VenueOrder,
} from './orders.ts';

export interface EntropyExecStatus {
  connected: boolean;
  connectedAt: number | null;
  lastMessageAt: number | null;
  reconnects: number;
  wsSendHits: number;
  wsSendFallbacks: number;
  wsSendDisabledUntil: number | null;
  lastError: string | null;
  /** 下单连接上 ping 到 pong 的往返毫秒（最近一小时，每 15 秒一个样本，docs/dexspread.md 第 55 节）；旧服务没有。 */
  pingRttMs?: LatencyDist;
  lastPingRttMs?: number | null;
}

export type EntropyWsPostResult =
  | { kind: 'unavailable' }
  | { kind: 'notSent'; reason: string }
  | { kind: 'action'; payload: unknown }
  | { kind: 'error'; message: string }
  | { kind: 'unknown'; reason: string };

export interface EntropyExecOptions {
  connect: Connect;
  now?: () => number;
  /** 量 ping 往返用的单调时钟；不给时用 now，再不给用 performance.now。 */
  monoNow?: () => number;
  url?: string;
  log?: (line: string) => void;
  /** 收到有效 pong 往返样本时的旁路回调（仅观测，异常不抛入连接）。 */
  onPingRtt?: (at: number, rttMs: number) => void;
}

const PING_MS = 15_000;
const SILENCE_MS = 45_000;
const CONNECT_TIMEOUT_MS = 15_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const DEFAULT_BREAKER_MS = 5 * 60_000;
const PING_RTT_WINDOW_MS = 60 * 60_000;
const PING_RTT_SAMPLES = 512;
const EXCHANGE_URL = 'https://api.hyperliquid.xyz/exchange';
const RESPONSE_LIMIT = 256 * 1024;
const RATE_LIMIT_TEXT = /too many.*requests|rate\s*limit/i;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const cleanText = (text: string): string =>
  redactClientAddresses(redactDiagnostic(text)).replace(/0x[0-9a-fA-F]{8,}/g, '0x…').replace(/[0-9a-fA-F]{24,}/g, '…').replace(/\d{5,}/g, '…').slice(0, 160);
const numberOf = (value: unknown): number | null => {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(num) ? num : null;
};
const elapsedMs = (start: number, end: number) => Math.max(0, Math.round(end - start));

interface PendingPost {
  resolve: (result: EntropyWsPostResult) => void;
}

export class EntropyExecStream {
  private socket: SocketLike | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private attempt = 0;
  private connectingMono: number | null = null;
  private lastPingMono: number | null = null;
  private lastMessageMono: number | null = null;
  private wsSendDisabledUntilMono: number | null = null;
  private pingSentMono: number | null = null;
  private lastPingRttMs: number | null = null;
  private readonly pingRtt = createLatencyWindow(PING_RTT_WINDOW_MS, PING_RTT_SAMPLES);
  private postId = 0;
  private readonly pending = new Map<number, PendingPost>();
  private state: EntropyExecStatus = {
    connected: false,
    connectedAt: null,
    lastMessageAt: null,
    reconnects: 0,
    wsSendHits: 0,
    wsSendFallbacks: 0,
    wsSendDisabledUntil: null,
    lastError: null,
  };

  private readonly options: EntropyExecOptions;
  constructor(options: EntropyExecOptions) {
    this.options = options;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private mono(): number {
    if (this.options.monoNow) return this.options.monoNow();
    if (this.options.now && this.options.now !== Date.now) return this.options.now();
    return performance.now();
  }

  status(): EntropyExecStatus {
    return { ...this.state, pingRttMs: this.pingRtt.view(this.mono()), lastPingRttMs: this.lastPingRttMs };
  }

  isReady(): boolean {
    if (this.closed || !this.state.connected || this.socket?.readyState !== 1) return false;
    if (this.wsSendDisabledUntilMono === null) return true;
    if (this.mono() >= this.wsSendDisabledUntilMono) {
      this.wsSendDisabledUntilMono = null;
      this.state.wsSendDisabledUntil = null;
      return true;
    }
    return false;
  }

  noteHttpFallback(): void {
    this.state.wsSendFallbacks++;
  }

  tripCircuitBreaker(durationMs = DEFAULT_BREAKER_MS, reason?: string): void {
    const duration = Math.max(1_000, durationMs);
    const monoUntil = this.mono() + duration;
    this.wsSendDisabledUntilMono = this.wsSendDisabledUntilMono !== null ? Math.max(this.wsSendDisabledUntilMono, monoUntil) : monoUntil;
    const until = this.now() + duration;
    this.state.wsSendDisabledUntil = this.state.wsSendDisabledUntil !== null ? Math.max(this.state.wsSendDisabledUntil, until) : until;
    if (reason) this.state.lastError = cleanText(reason);
  }

  start(): void {
    if (this.socket || this.closed) return;
    let socket: SocketLike;
    try {
      socket = this.options.connect(this.options.url ?? ENTROPY_ENDPOINTS.stream);
    } catch (error) {
      this.failConnect(error);
      return;
    }
    this.socket = socket;
    this.connectingMono = this.mono();
    socket.onopen = () => {
      if (this.socket !== socket || this.closed) return;
      const wall = this.now();
      const mono = this.mono();
      this.state.connected = true;
      this.state.connectedAt = wall;
      this.state.lastMessageAt = wall;
      this.lastMessageMono = mono;
      this.attempt = 0;
      this.lastPingMono = mono;
    };
    socket.onmessage = event => {
      if (this.socket !== socket || this.closed) return;
      try {
        this.receive(event.data);
      } catch (error) {
        this.state.lastError = cleanText(error instanceof Error ? error.message : String(error));
      }
    };
    socket.onerror = event => {
      if (this.socket !== socket || this.closed) return;
      const raw = isRecord(event) && typeof event.message === 'string' ? event.message : 'WebSocket 错误';
      this.state.lastError = cleanText(raw);
    };
    socket.onclose = () => {
      if (this.socket === socket) this.drop('连接关闭');
    };
    this.tickTimer = setInterval(() => this.tick(), 1_000);
    this.tickTimer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.drop(null);
  }

  async postAction(payload: unknown, signal: AbortSignal, beforeSend?: () => void, onDispatched?: () => void): Promise<EntropyWsPostResult> {
    if (signal.aborted) return { kind: 'notSent', reason: '请求超时或被中止' };
    if (!this.isReady()) return { kind: 'unavailable' };
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return { kind: 'unavailable' };
    const id = ++this.postId;
    let frame: string;
    try { frame = JSON.stringify({ method: 'post', id, request: { type: 'action', payload } }); }
    catch (error) { return { kind: 'notSent', reason: cleanText(error instanceof Error ? error.message : String(error)) }; }
    return new Promise<EntropyWsPostResult>(resolve => {
      let settled = false, sendAttempted = false;
      const finish = (result: EntropyWsPostResult) => {
        if (settled) return;
        settled = true;
        if (this.pending.get(id) === entry) this.pending.delete(id);
        signal.removeEventListener('abort', onAbort);
        resolve(!sendAttempted && result.kind === 'unknown' ? { kind: 'notSent', reason: result.reason } : result);
      };
      const onAbort = () => {
        finish({ kind: 'unknown', reason: '请求超时或被中止' });
      };
      const entry: PendingPost = {
        resolve: finish,
      };
      this.pending.set(id, entry);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        signal.throwIfAborted();
        if (settled) return;
        beforeSend?.();
        signal.throwIfAborted();
        if (settled) return;
        sendAttempted = true;
        socket.send(frame);
      } catch (error) {
        const reason = cleanText(error instanceof Error ? error.message : String(error));
        // 一旦进入 socket.send，抛错也不能排除帧已入底层缓冲区。
        finish(sendAttempted ? { kind: 'unknown', reason: `WS 发送异常：${reason}` } : { kind: 'notSent', reason });
        return;
      }
      notifyDispatched(onDispatched);
      if (signal.aborted) onAbort();
    });
  }

  private send(payload: unknown): void {
    if (this.socket?.readyState !== 1) return;
    try {
      this.socket.send(JSON.stringify(payload));
    } catch (error) {
      this.drop(`WS 发送异常：${cleanText(error instanceof Error ? error.message : String(error))}`);
    }
  }

  private tick(): void {
    if (this.closed) return;
    const mono = this.mono();
    if (this.state.connected && this.lastMessageMono !== null) {
      if (mono < this.lastMessageMono) this.lastMessageMono = mono;
      else if (mono - this.lastMessageMono > SILENCE_MS) {
        this.drop('长时间没有消息');
        return;
      }
    }
    if (!this.state.connected && this.socket && this.connectingMono !== null) {
      if (mono < this.connectingMono) this.connectingMono = mono;
      else if (mono - this.connectingMono > CONNECT_TIMEOUT_MS) {
        this.drop('连接超时');
        return;
      }
    }
    if (this.state.connected) {
      if (this.lastPingMono !== null && mono < this.lastPingMono) this.lastPingMono = mono;
      if (this.lastPingMono === null || mono - this.lastPingMono >= PING_MS) {
        this.lastPingMono = mono;
        this.pingSentMono = mono;
        this.send({ method: 'ping' });
      }
    }
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string') return;
    const time = this.now();
    this.state.lastMessageAt = time;
    this.lastMessageMono = this.mono();
    const parsed = JSON.parse(data) as unknown;
    if (!isRecord(parsed)) return;
    const channel = parsed.channel;
    if (channel === 'pong') {
      if (this.pingSentMono !== null) {
        const mono = this.mono(), rtt = mono - this.pingSentMono;
        this.pingSentMono = null;
        if (rtt >= 0) {
          this.lastPingRttMs = Math.round(rtt * 10) / 10;
          this.pingRtt.add(mono, rtt);
          if (this.options.onPingRtt) {
            try { this.options.onPingRtt(time, rtt); } catch { /* 观测回调绝不抛入连接 */ }
          }
        }
      }
      return;
    }
    if (channel === 'error') {
      const msg = typeof parsed.data === 'string' ? parsed.data : JSON.stringify(parsed.data ?? '');
      this.state.lastError = cleanText(msg);
      if (/unknown\s*method|unsupported|invalid\s*request/i.test(msg)) {
        this.tripCircuitBreaker(DEFAULT_BREAKER_MS, msg);
      }
      return;
    }
    if (channel !== 'post') return;
    const payload = isRecord(parsed.data) ? parsed.data : null;
    const id = payload && typeof payload.id === 'number' ? payload.id : null;
    if (id === null) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    const response = isRecord(payload?.response) ? payload.response : null;
    if (!response) {
      entry.resolve({ kind: 'unknown', reason: 'WS 应答格式无效' });
      return;
    }
    if (response.type === 'action') {
      this.state.wsSendHits++;
      entry.resolve({ kind: 'action', payload: response.payload });
      return;
    }
    if (response.type === 'error') {
      entry.resolve({ kind: 'error', message: cleanText(typeof response.payload === 'string' ? response.payload : JSON.stringify(response.payload ?? '')) });
      return;
    }
    entry.resolve({ kind: 'unknown', reason: 'WS 应答类型未知' });
  }

  private drop(reason: string | null): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try { socket.close(); } catch { /* 已关闭 */ }
    }
    this.state.connected = false;
    this.connectingMono = null;
    this.lastPingMono = null;
    this.lastMessageMono = null;
    this.pingSentMono = null;
    if (reason) {
      this.state.lastError = cleanText(reason);
      this.state.reconnects++;
    }
    // 断线后仍在途的请求绝不回退重发（L039/L212），全部按结果未知唤醒。
    for (const entry of [...this.pending.values()]) {
      entry.resolve({ kind: 'unknown', reason: reason ? `WS 连接断开（${cleanText(reason)}）` : 'WS 连接已关闭' });
    }
    this.pending.clear();
    if (!this.closed && reason !== null) this.scheduleReconnect();
  }

  private failConnect(error: unknown): void {
    this.state.lastError = cleanText(error instanceof Error ? error.message : String(error));
    this.state.reconnects++;
    if (!this.closed) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.retryTimer || this.closed) return;
    const delay = Math.min(RETRY_MIN_MS * 2 ** Math.min(this.attempt++, 10), RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.start();
    }, delay);
    this.retryTimer.unref?.();
  }
}

export const HyperliquidExecStream = EntropyExecStream;
export type HyperliquidExecStream = EntropyExecStream;

/** 泛化的 Hyperliquid 慢腿交易接口：同时兼容 orders.ts 的 VenueTrader 与 createHyperliquidAloTrader。 */
export interface HyperliquidAloTrader {
  placeAlo(order: VenueOrder, signalFor: () => AbortSignal): Promise<AloPlaceOutcome>;
  cancelByCloid(order: Pick<VenueOrder, 'market' | 'clientId' | 'beforeSend'>, signalFor: () => AbortSignal): Promise<CancelOutcome>;
  queryOrderStatus(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderStatusInspect>;
  place?(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderOutcome>;
  resolve?(order: VenueOrder, sentAt: number, signalFor: () => AbortSignal): Promise<ResolveOutcome>;
  warm?(signalFor: () => AbortSignal): Promise<void>;
}

export interface CreateHyperliquidAloTraderOptions {
  key: EntropyKey;
  /** 慢腿场所：entropy (io) / xyz / hl (hl-main 主盘永续)。 */
  venue: MakerSlowVenue;
  fetchImpl: FetchLike;
  now: () => number;
  monoNow?: () => number;
  nextNonce?: () => number;
  execStream?: EntropyExecStream | null;
  verifyAgent?: (key: EntropyKey, signal: AbortSignal) => Promise<() => void>;
  exchangeUrl?: string;
  infoUrl?: string;
}

function notifyDispatched(callback?: () => void): void {
  if (!callback) return;
  try { callback(); } catch { /* 观测回调绝不抛入发包主链路 */ }
}

async function callJson(fetchImpl: FetchLike, url: string, init: RequestInit, onDispatched?: () => void): Promise<{ status: number; body: unknown }> {
  const responsePromise = fetchImpl(url, init);
  notifyDispatched(onDispatched);
  const response = await responsePromise;
  try {
    const body = await readJsonResponse(response, { maxBytes: RESPONSE_LIMIT, ...(init.signal ? { signal: init.signal } : {}) });
    return { status: response.status, body };
  } catch (error) {
    if (error instanceof ExchangeResponseError) {
      if (error.code === 'invalid_data') return { status: response.status, body: null };
      if (error.code === 'response_limit') throw new Error('响应过大');
    }
    throw error;
  }
}

const jsonPost = (body: unknown, signal: AbortSignal): RequestInit => ({
  method: 'POST',
  headers: { accept: 'application/json', 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal,
});

const hasOrderLiveTrace = (body: unknown): boolean => {
  if (!isRecord(body)) return false;
  if (body.status === 'ok') return true;
  const response = isRecord(body.response) ? body.response : null;
  const data = response && isRecord(response.data) ? response.data : null;
  const statuses = data && Array.isArray(data.statuses) ? data.statuses as unknown[] : null;
  if (!statuses) return false;
  return statuses.some(item => item === 'success' || (isRecord(item) && (item.filled !== undefined || item.resting !== undefined)));
};

/**
 * 泛化 Hyperliquid 实盘 ALO/IOC/撤单/查单连接器：
 * - `venue = 'hl' | 'hl-main'`：主盘永续，`asset = market.id`（无需 `perpDexs` 子盘映射），`coin = symbol`；
 * - `venue = 'entropy' | 'xyz'`：HIP-3 子盘，动态解析 `perpDexs` 计算 `hip3Asset(dexIdx, market.id)`，`coin = io:SYM / xyz:SYM`。
 */
export function createHyperliquidAloTrader(options: CreateHyperliquidAloTraderOptions): HyperliquidAloTrader {
  const {
    key,
    venue,
    fetchImpl,
    now,
    monoNow,
    nextNonce,
    execStream = null,
    exchangeUrl = EXCHANGE_URL,
    infoUrl = ENTROPY_ENDPOINTS.info,
  } = options;
  const verifyAgent = options.verifyAgent ?? ((k: EntropyKey, signal: AbortSignal) => verifyEntropyAgent(k, fetchImpl, signal, now));
  const dex = makerSlowDexOf(venue);
  const dexIndices = new Map<string, number>();
  let dexesInFlight: Promise<Map<string, number>> | null = null;
  let lastNonce = 0;

  async function resolveAssetId(market: MarketSpec, signal: AbortSignal): Promise<number> {
    if (dex === null) {
      if (!Number.isSafeInteger(market.id) || market.id < 0) throw new RangeError('HL 主盘资产序号无效');
      return market.id;
    }
    const cached = dexIndices.get(dex);
    if (cached !== undefined) return hip3Asset(cached, market.id);
    while (dexesInFlight) {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
      const pending = dexesInFlight;
      await new Promise<void>(resolve => {
        const doneWait = () => {
          signal.removeEventListener('abort', doneWait);
          resolve();
        };
        signal.addEventListener('abort', doneWait, { once: true });
        void pending.then(doneWait, doneWait);
      });
      const hit = dexIndices.get(dex);
      if (hit !== undefined) return hip3Asset(hit, market.id);
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
      if (dexesInFlight === pending) break;
    }
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
    const loading = (async () => {
      const { status, body } = await callJson(fetchImpl, infoUrl, jsonPost({ type: 'perpDexs' }, signal));
      if (status === 200 && Array.isArray(body)) {
        for (let i = 1; i < body.length; i++) {
          const item = body[i];
          if (isRecord(item) && typeof item.name === 'string') dexIndices.set(item.name, i);
        }
      }
      if (!dexIndices.has(dex)) throw new Error(`读不到 ${dex.toUpperCase()} 所在盘的序号`);
      return dexIndices;
    })();
    dexesInFlight = loading;
    try {
      return hip3Asset((await loading).get(dex)!, market.id);
    } finally {
      if (dexesInFlight === loading) dexesInFlight = null;
    }
  }

  type ActionTimings = { prepMs: number; httpMs: number; totalMs: number };
  type L1SendResult =
    | { kind: 'notSent'; error: unknown; prepMs?: number; totalMs?: number }
    | { kind: 'response'; body: unknown; httpStatus: number | null; sendAt: number; ackAt: number; timings?: ActionTimings; submitTransport?: OrderSubmitTransport }
    | { kind: 'wsError'; message: string; sendAt: number; ackAt: number; timings?: ActionTimings; submitTransport: 'ws' }
    | { kind: 'transportError'; reason: string; sendAt?: number; prepMs?: number; totalMs?: number; submitTransport?: OrderSubmitTransport };

  const isHttpOk = (httpStatus: number | null) => httpStatus === null || httpStatus === 200;
  const isHttpClientReject = (httpStatus: number | null) =>
    httpStatus === null || httpStatus === 200 || httpStatus === 400 || httpStatus === 422 || httpStatus === 429;
  const reasonOf = (err: unknown) => cleanText(err instanceof Error ? err.message : String(err));

  async function sendL1Action(
    market: MarketSpec,
    buildAction: (asset: number) => Parameters<typeof signL1Action>[0],
    signalFor: () => AbortSignal,
    extraBeforeSend?: () => void,
    opts?: { skipAgentVerify?: boolean; onDispatched?: () => void },
  ): Promise<L1SendResult> {
    const t0 = monoNow ? monoNow() : 0;
    const includeTransport = Boolean(monoNow || execStream);
    let payload: { action: unknown; nonce: number; signature: unknown; vaultAddress: string | null };
    let sendSignal: AbortSignal;
    let requireAgent: () => void;
    try {
      const asset = await resolveAssetId(market, signalFor());
      requireAgent = opts?.skipAgentVerify ? () => {} : await verifyAgent(key, signalFor());
      const action = buildAction(asset);
      const nonce = nextNonce ? nextNonce() : (lastNonce = Math.max(lastNonce + 1, now()));
      const vault = key.master !== undefined ? key.address : undefined;
      payload = { action, nonce, signature: signL1Action(action, nonce, key.privateKey, true, vault), vaultAddress: vault ?? null };
      sendSignal = signalFor();
    } catch (error) {
      if (!monoNow) return { kind: 'notSent', error };
      const totalMs = elapsedMs(t0, monoNow());
      return { kind: 'notSent', error, prepMs: totalMs, totalMs };
    }
    let tSendStart: number | null = null;
    let sendWallAt: number | null = null;
    const beforeSend = () => {
      sendSignal.throwIfAborted();
      requireAgent();
      extraBeforeSend?.();
      requireAgent();
      sendSignal.throwIfAborted();
      if (monoNow) tSendStart = monoNow();
      sendWallAt = now();
    };
    if (execStream && execStream.isReady()) {
      const tPreWs = monoNow ? monoNow() : 0;
      const wsRes = await execStream.postAction(payload, sendSignal, beforeSend, opts?.onDispatched);
      if (wsRes.kind === 'notSent') {
        if (!monoNow) return { kind: 'notSent', error: wsRes.reason };
        const totalMs = elapsedMs(t0, monoNow());
        return { kind: 'notSent', error: wsRes.reason, prepMs: totalMs, totalMs };
      }
      if (wsRes.kind !== 'unavailable') {
        const tWsEnd = monoNow ? monoNow() : 0;
        const ackAt = now();
        const sendAt = sendWallAt ?? ackAt;
        const sendStart = tSendStart ?? tPreWs;
        const prepMs = monoNow ? elapsedMs(t0, sendStart) : 0;
        const totalMs = monoNow ? elapsedMs(t0, tWsEnd) : 0;
        const timings = monoNow ? { prepMs, httpMs: elapsedMs(sendStart, tWsEnd), totalMs } : undefined;
        if (wsRes.kind === 'action') {
          return { kind: 'response', body: wsRes.payload, httpStatus: null, sendAt, ackAt, timings, submitTransport: 'ws' };
        }
        if (wsRes.kind === 'error') {
          if (/unknown\s*method|unsupported|invalid\s*request/i.test(wsRes.message)) {
            execStream.tripCircuitBreaker(DEFAULT_BREAKER_MS, wsRes.message);
          }
          return { kind: 'wsError', message: wsRes.message, sendAt, ackAt, timings, submitTransport: 'ws' };
        }
        return {
          kind: 'transportError',
          reason: wsRes.reason,
          sendAt,
          ...(monoNow ? { prepMs, totalMs } : {}),
          submitTransport: 'ws',
        };
      }
    }
    tSendStart = null;
    sendWallAt = null;
    let request: RequestInit;
    try {
      request = {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: sendSignal,
      };
      beforeSend();
    } catch (error) {
      if (!monoNow) return { kind: 'notSent', error };
      const totalMs = elapsedMs(t0, monoNow());
      return { kind: 'notSent', error, prepMs: totalMs, totalMs };
    }
    const sendStart = tSendStart ?? (monoNow ? monoNow() : 0);
    const sendAt = sendWallAt ?? now();
    const prepMs = monoNow ? elapsedMs(t0, sendStart) : 0;
    let answer: { status: number; body: unknown };
    try {
      const response = callJson(fetchImpl, exchangeUrl, request, opts?.onDispatched);
      execStream?.noteHttpFallback();
      answer = await response;
    } catch (error) {
      return {
        kind: 'transportError',
        reason: `请求没有应答：${reasonOf(error)}`,
        sendAt,
        ...(monoNow ? { prepMs, totalMs: elapsedMs(t0, monoNow()) } : {}),
        ...(includeTransport ? { submitTransport: 'http' } : {}),
      };
    }
    const tHttpEnd = monoNow ? monoNow() : 0;
    const ackAt = now();
    const timings = monoNow ? { prepMs, httpMs: elapsedMs(sendStart, tHttpEnd), totalMs: elapsedMs(t0, tHttpEnd) } : undefined;
    return {
      kind: 'response',
      body: answer.body,
      httpStatus: answer.status,
      sendAt,
      ackAt,
      timings,
      ...(includeTransport ? { submitTransport: 'http' } : {}),
    };
  }

  async function placeAlo(order: VenueOrder, signalFor: () => AbortSignal): Promise<AloPlaceOutcome> {
    const sent = await sendL1Action(
      order.market,
      asset => iocOrderAction([{
        asset,
        isBuy: order.side === 'buy',
        price: order.limit,
        size: order.qty,
        reduceOnly: order.reduceOnly,
        cloid: cloidOf(order.clientId),
      }], 'Alo'),
      signalFor,
      order.beforeSend,
      { onDispatched: order.onDispatched },
    );
    if (sent.kind === 'notSent') {
      return {
        kind: 'rejected',
        note: `没有发出：${reasonOf(sent.error)}`,
        notSent: true,
        ...(sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : {}),
      };
    }
    if (sent.kind === 'transportError') {
      return {
        kind: 'unknown',
        reason: sent.reason,
        ...(sent.sendAt !== undefined ? { sendAt: sent.sendAt } : {}),
        ...(sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : {}),
        ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
      };
    }
    const commonMeta = {
      sendAt: sent.sendAt,
      ackAt: sent.ackAt,
      ...(sent.timings ?? {}),
      ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
    };
    const unknownMeta = {
      sendAt: sent.sendAt,
      ...(sent.timings ? { prepMs: sent.timings.prepMs, totalMs: sent.timings.totalMs } : {}),
      ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
    };
    if (sent.kind === 'wsError') {
      if (/unknown\s*method|unsupported|invalid\s*request/i.test(sent.message)) {
        return { kind: 'unknown', reason: `WS 下单不被支持（${sent.message}）`, ...unknownMeta };
      }
      if (/^\s*(400|422|429)\b/.test(sent.message)) {
        return {
          kind: 'rejected',
          note: `交易所没有受理（WS ${cleanText(sent.message)}）`,
          rateLimited: /^\s*429\b/.test(sent.message),
          ...commonMeta,
        };
      }
      return { kind: 'unknown', reason: `WS 下单返回错误（${sent.message}）`, ...unknownMeta };
    }
    const body = sent.body;
    if (isRecord(body)) {
      if (body.status === 'err') {
        if (isHttpClientReject(sent.httpStatus) && !hasOrderLiveTrace(body)) {
          const rawResp = typeof body.response === 'string' ? body.response : '未说明原因';
          const rateLimited = sent.httpStatus === 429 || RATE_LIMIT_TEXT.test(rawResp);
          return { kind: 'rejected', note: `交易所拒绝：${cleanText(rawResp)}`, ...(rateLimited ? { rateLimited: true } : {}), ...commonMeta };
        }
      } else if (isHttpOk(sent.httpStatus) && body.status === 'ok') {
        const response = isRecord(body.response) ? body.response : null;
        const data = response && isRecord(response.data) ? response.data : null;
        const typeOk = !response || response.type === undefined || response.type === 'order';
        const statuses = typeOk && data && Array.isArray(data.statuses) ? data.statuses as unknown[] : null;
        if (statuses && statuses.length === 1 && isRecord(statuses[0])) {
          const item = statuses[0];
          const hasError = typeof item.error === 'string';
          const hasResting = item.resting !== undefined;
          const hasFilled = item.filled !== undefined;
          const contradictory = (hasError && (hasResting || hasFilled)) || (hasResting && hasFilled);
          if (!contradictory) {
            if (hasError) {
              const errorText = item.error as string;
              const rateLimited = RATE_LIMIT_TEXT.test(errorText);
              return {
                kind: 'rejected',
                note: `未挂入簿：${cleanText(errorText)}`,
                aloRejected: ALO_REJECT_TEXT.test(errorText),
                ...(rateLimited ? { rateLimited: true } : {}),
                ...commonMeta,
              };
            }
            if (isRecord(item.resting)) {
              return { kind: 'resting', oid: numberOf(item.resting.oid), note: '已挂入簿', ...commonMeta };
            }
            if (isRecord(item.filled)) {
              const size = numberOf(item.filled.totalSz), price = numberOf(item.filled.avgPx);
              if (size !== null && size >= 0) {
                return {
                  kind: 'filled',
                  filledQty: size,
                  avgPrice: price !== null && price > 0 ? price : null,
                  oid: numberOf(item.filled.oid),
                  note: '即时成交',
                  ...commonMeta,
                };
              }
            }
          }
        }
      }
    }
    if ((sent.httpStatus === 400 || sent.httpStatus === 422 || sent.httpStatus === 429) && !hasOrderLiveTrace(body)) {
      return {
        kind: 'rejected',
        note: `交易所没有受理（HTTP ${sent.httpStatus}）`,
        rateLimited: sent.httpStatus === 429,
        ...commonMeta,
      };
    }
    const reason = sent.httpStatus !== null ? `应答读不懂（HTTP ${sent.httpStatus}）` : 'WS 下单应答读不懂';
    return { kind: 'unknown', reason, ...unknownMeta };
  }

  async function cancelByCloid(
    order: Pick<VenueOrder, 'market' | 'clientId' | 'beforeSend'>,
    signalFor: () => AbortSignal,
  ): Promise<CancelOutcome> {
    // L084：撤单属纯减险操作，跳过 /info verifyAgent 门禁，仍严格执行 order.beforeSend 凭据与信号守卫。
    const sent = await sendL1Action(
      order.market,
      asset => cancelByCloidAction(asset, cloidOf(order.clientId)),
      signalFor,
      order.beforeSend,
      { skipAgentVerify: true },
    );
    if (sent.kind === 'notSent') {
      return {
        kind: 'rejected',
        note: `撤单没有发出：${reasonOf(sent.error)}`,
        notSent: true,
        ...(sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : {}),
      };
    }
    if (sent.kind === 'transportError') {
      return {
        kind: 'unknown',
        reason: sent.reason,
        ...(sent.sendAt !== undefined ? { sendAt: sent.sendAt } : {}),
        ...(sent.totalMs !== undefined ? { prepMs: sent.prepMs, totalMs: sent.totalMs } : {}),
        ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
      };
    }
    const commonMeta = {
      sendAt: sent.sendAt,
      ackAt: sent.ackAt,
      ...(sent.timings ?? {}),
      ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
    };
    const unknownMeta = {
      sendAt: sent.sendAt,
      ...(sent.timings ? { prepMs: sent.timings.prepMs, totalMs: sent.timings.totalMs } : {}),
      ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}),
    };
    if (sent.kind === 'wsError') {
      if (/unknown\s*method|unsupported|invalid\s*request/i.test(sent.message)) {
        return { kind: 'unknown', reason: `WS 撤单不被支持（${sent.message}）`, ...unknownMeta };
      }
      if (/^\s*(400|422|429)\b/.test(sent.message)) {
        return {
          kind: 'rejected',
          note: `撤单未受理（WS ${cleanText(sent.message)}）`,
          rateLimited: /^\s*429\b/.test(sent.message),
          ...commonMeta,
        };
      }
      return { kind: 'unknown', reason: `WS 撤单返回错误（${sent.message}）`, ...unknownMeta };
    }
    const body = sent.body;
    if (isRecord(body)) {
      if (body.status === 'err') {
        if (isHttpClientReject(sent.httpStatus) && !hasOrderLiveTrace(body)) {
          const rawResp = typeof body.response === 'string' ? body.response : '未说明原因';
          const rateLimited = sent.httpStatus === 429 || RATE_LIMIT_TEXT.test(rawResp);
          return { kind: 'rejected', note: `撤单被拒绝：${cleanText(rawResp)}`, ...(rateLimited ? { rateLimited: true } : {}), ...commonMeta };
        }
      } else if (isHttpOk(sent.httpStatus) && body.status === 'ok') {
        const response = isRecord(body.response) ? body.response : null;
        const data = response && isRecord(response.data) ? response.data : null;
        const typeOk = !response || response.type === undefined || response.type === 'cancel';
        const statuses = typeOk && data && Array.isArray(data.statuses) ? data.statuses as unknown[] : null;
        if (statuses && statuses.length === 1) {
          const item = statuses[0];
          if (item === 'success') return { kind: 'canceled', note: '已撤单', ...commonMeta };
          if (isRecord(item) && typeof item.error === 'string' && item.success === undefined) {
            const rateLimited = RATE_LIMIT_TEXT.test(item.error);
            return { kind: 'rejected', note: `撤单失败：${cleanText(item.error)}`, ...(rateLimited ? { rateLimited: true } : {}), ...commonMeta };
          }
        }
      }
    }
    if ((sent.httpStatus === 400 || sent.httpStatus === 422 || sent.httpStatus === 429) && !hasOrderLiveTrace(body)) {
      return {
        kind: 'rejected',
        note: `撤单未受理（HTTP ${sent.httpStatus}）`,
        rateLimited: sent.httpStatus === 429,
        ...commonMeta,
      };
    }
    const reason = sent.httpStatus !== null ? `撤单应答读不懂（HTTP ${sent.httpStatus}）` : 'WS 撤单应答读不懂';
    return { kind: 'unknown', reason, ...unknownMeta };
  }

  async function queryOrderStatus(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderStatusInspect> {
    const expectedCoin = makerSlowCoinOf(venue, order.market.symbol, order.market.coin);
    const cloid = cloidOf(order.clientId);
    let answer: { status: number; body: unknown };
    try {
      answer = await callJson(fetchImpl, infoUrl, jsonPost({ type: 'orderStatus', user: key.address, oid: cloid }, signalFor()));
    } catch (error) {
      return { kind: 'unknown', reason: `查单失败：${reasonOf(error)}` };
    }
    const body = answer.body;
    if (answer.status !== 200 || !isRecord(body)) return { kind: 'unknown', reason: `查单应答读不懂（HTTP ${answer.status}）` };
    if (body.status === 'unknownOid') return inspectUnknownOid(body);
    const wrapper = isRecord(body.order) ? body.order : null;
    const inner = wrapper && isRecord(wrapper.order) ? wrapper.order : null;
    if (body.status !== 'order' || !wrapper || !inner) return { kind: 'unknown', reason: '查单应答读不懂' };
    const original = numberOf(inner.origSz), remaining = numberOf(inner.sz);
    if (
      order.verifyIdentity
      && (
        typeof inner.cloid !== 'string'
        || inner.cloid.toLowerCase() !== cloid.toLowerCase()
        || inner.coin !== expectedCoin
        || inner.side !== (order.side === 'buy' ? 'B' : 'A')
        || original === null
        || Math.abs(original - order.qty) > 1e-9
      )
    ) {
      return { kind: 'unknown', reason: '查单应答与原订单标的、自编号或委托不符', conflict: true };
    }
    if (original === null || original <= 0 || remaining === null || remaining < 0 || remaining > original) {
      return { kind: 'unknown', reason: '查单应答缺少合法数量', conflict: true };
    }
    const status = typeof wrapper.status === 'string' ? wrapper.status : '';
    const filledQty = Math.max(0, original - remaining);
    if ((/^filled$/i.test(status) && remaining > 0) || (/(?:^rejected|[A-Za-z]+Rejected)$/.test(status) && filledQty > 0)) {
      return { kind: 'unknown', reason: `查单应答状态（${cleanText(status)}）与剩余/已成数量矛盾`, conflict: true };
    }
    const terminalCanceled = /^(?:canceled|[A-Za-z]+Canceled|scheduledCancel)$/.test(status);
    const terminalDone = /^(?:filled|canceled|rejected|scheduledCancel|[A-Za-z]+(?:Canceled|Rejected))$/.test(status);
    const working = !terminalDone;
    const rawPlaceAt = numberOf(inner.timestamp);
    const rawStatusAt = numberOf(wrapper.statusTimestamp);
    return {
      kind: 'order',
      status,
      working,
      terminalCanceled,
      filledQty,
      origQty: original,
      oid: numberOf(inner.oid),
      placeChainAt: rawPlaceAt !== null && rawPlaceAt > 0 ? rawPlaceAt : null,
      statusChainAt: rawStatusAt !== null && rawStatusAt > 0 ? rawStatusAt : null,
      note: `查单结果：${cleanText(status || '未知')}`,
    };
  }

  async function place(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderOutcome> {
    const sent = await sendL1Action(
      order.market,
      asset => iocOrderAction([{
        asset,
        isBuy: order.side === 'buy',
        price: order.limit,
        size: order.qty,
        reduceOnly: order.reduceOnly,
        cloid: cloidOf(order.clientId),
      }], 'Ioc'),
      signalFor,
      order.beforeSend,
      { onDispatched: order.onDispatched },
    );
    if (sent.kind === 'notSent') {
      return { kind: 'done', filledQty: 0, avgPrice: null, note: `没有发出：${reasonOf(sent.error)}`, notSent: true };
    }
    if (sent.kind === 'transportError') {
      return { kind: 'unknown', reason: sent.reason, ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}) };
    }
    if (sent.kind === 'wsError') {
      if (/unknown\s*method|unsupported|invalid\s*request/i.test(sent.message)) {
        return { kind: 'unknown', reason: `WS 下单不被支持（${sent.message}）`, submitTransport: 'ws' };
      }
      if (/^\s*(400|422|429)\b/.test(sent.message)) {
        return { kind: 'done', filledQty: 0, avgPrice: null, note: `交易所没有受理（WS ${cleanText(sent.message)}）`, rejected: true, ackAt: sent.ackAt, confirmAt: sent.ackAt, confirmSource: 'sync', submitTransport: 'ws' };
      }
      return { kind: 'unknown', reason: `WS 下单返回错误（${sent.message}）`, submitTransport: 'ws' };
    }
    const body = sent.body;
    const meta = { ackAt: sent.ackAt, confirmAt: sent.ackAt, confirmSource: 'sync' as const, ...(sent.timings ?? {}), ...(sent.submitTransport ? { submitTransport: sent.submitTransport } : {}) };
    if (isRecord(body)) {
      if (body.status === 'err' && isHttpClientReject(sent.httpStatus) && !hasOrderLiveTrace(body)) {
        return { kind: 'done', filledQty: 0, avgPrice: null, note: `交易所拒绝：${cleanText(typeof body.response === 'string' ? body.response : '未说明原因')}`, rejected: true, ...meta };
      }
      if (isHttpOk(sent.httpStatus) && body.status === 'ok') {
        const response = isRecord(body.response) ? body.response : null;
        const data = response && isRecord(response.data) ? response.data : null;
        const statuses = (!response || response.type === undefined || response.type === 'order') && data && Array.isArray(data.statuses) ? data.statuses as unknown[] : null;
        if (statuses && statuses.length === 1 && isRecord(statuses[0])) {
          const item = statuses[0];
          const hasErr = typeof item.error === 'string';
          const hasFill = item.filled !== undefined;
          const hasRest = item.resting !== undefined;
          if (!((hasErr && (hasFill || hasRest)) || (hasFill && hasRest))) {
            if (hasErr) {
              const errText = item.error as string;
              return IOC_MISS_TEXT.test(errText)
                ? { kind: 'done', filledQty: 0, avgPrice: null, note: `未成交：${cleanText(errText)}`, iocMiss: true, ...meta }
                : { kind: 'done', filledQty: 0, avgPrice: null, note: `未成交：${cleanText(errText)}`, rejected: true, ...meta };
            }
            if (isRecord(item.filled)) {
              const sz = numberOf(item.filled.totalSz), px = numberOf(item.filled.avgPx);
              if (sz !== null && sz >= 0) {
                return { kind: 'done', filledQty: sz, avgPrice: px !== null && px > 0 ? px : null, note: '已成交', ...meta };
              }
            }
          }
        }
      }
    }
    return { kind: 'unknown', reason: sent.httpStatus !== null ? `应答读不懂（HTTP ${sent.httpStatus}）` : 'WS 下单应答读不懂' };
  }

  async function resolve(order: VenueOrder, _sentAt: number, signalFor: () => AbortSignal): Promise<ResolveOutcome> {
    const inspected = await queryOrderStatus({ ...order, verifyIdentity: true }, signalFor);
    if (inspected.kind === 'absent') return inspected;
    if (inspected.kind === 'unknown') {
      return { kind: 'unknown', reason: inspected.reason, ...(inspected.conflict ? { conflict: true } : {}) };
    }
    if (inspected.working) return {
      kind: 'unknown', reason: '这笔单还挂着', active: true,
      ...(inspected.filledQty > 0 ? { observedFilledQty: inspected.filledQty } : {}),
    };
    return { kind: 'done', filledQty: inspected.filledQty, avgPrice: null, note: inspected.note, confirmAt: now(), confirmSource: 'rest' };
  }

  return {
    async warm(signalFor) {
      warmSecp256k1();
      if (dex !== null) {
        try { await resolveAssetId({ id: 0 } as MarketSpec, signalFor()); } catch { /* 预热失败留待下单再取 */ }
      }
    },
    placeAlo,
    cancelByCloid,
    queryOrderStatus,
    place,
    resolve,
  };
}
