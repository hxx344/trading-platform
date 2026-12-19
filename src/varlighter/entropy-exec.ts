// Entropy（Hyperliquid）专用常驻 WebSocket 下单通道（独立于行情 HyperliquidStream，避免被 l2Book 队头阻塞）。
// 严格遵守 L039/L212/L206/L207：
// - 只有 socket.send() 之前就未就绪时才返回 unavailable（允许调用方安全改走 HTTP）；
// - 一旦经 socket.send() 发出后断线、超时或回包不可读，一律返回 unknown，绝不重发；
// - 不使用 AbortSignal.any，每次等待显式挂/摘监听器；错误与状态全文脱敏。
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';
import { ENTROPY_ENDPOINTS, type Connect, type SocketLike } from './feeds.ts';
import { createLatencyWindow, type LatencyDist } from './latency-window.ts';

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

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const cleanText = (text: string): string =>
  redactClientAddresses(redactDiagnostic(text)).replace(/0x[0-9a-fA-F]{8,}/g, '0x…').replace(/[0-9a-fA-F]{24,}/g, '…').replace(/\d{5,}/g, '…').slice(0, 160);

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

  async postAction(payload: unknown, signal: AbortSignal, beforeSend?: () => void): Promise<EntropyWsPostResult> {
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
