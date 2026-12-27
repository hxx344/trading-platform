// Lighter（主网、RH）私有订单 WebSocket（account_all_orders）：主路径实时接收成交通知，减少查单等待；
// 断线、鉴权失效或超时无结果时无缝回退到 orders.ts 的 REST 查单（docs/dexspread.md 第 19 节）。
// 严格脱敏：任何错误文案、日志与视图状态均不带 auth token、私钥与账户索引（L207）；不使用 AbortSignal.any（L206）。
import { LIGHTER_ENDPOINTS, type Connect, type SocketLike } from './feeds.ts';
import type { LighterSigner } from './lighter-signer.ts';
import { AUTH_RENEW_MS, AUTH_TTL_SEC, isLighterClientRejectCode, lighterFinal, lighterQuantityConflict, scrub, type OrderOutcome } from './orders.ts';

export type LighterPrivateVenue = 'lighter' | 'rh';

export interface LighterPrivateStatus {
  venue: LighterPrivateVenue;
  connected: boolean;
  subscribed: boolean;
  connectedAt: number | null;
  lastMessageAt: number | null;
  reconnects: number;
  wsHits: number;
  restFallbacks: number;
  wsSendHits?: number;
  wsSendFallbacks?: number;
  wsSendDisabledUntil?: number | null;
  lastError: string | null;
}

export type LighterWsSendResult =
  | { kind: 'unavailable' }
  | { kind: 'notSent'; reason: string }
  | { kind: 'accepted' }
  | { kind: 'rejected'; code: number; message: string }
  | { kind: 'unknown'; reason: string };

export interface PrivateOrderEvent {
  clientId: number;
  marketId: number | null;
  ownerAccountIndex: number | null;
  isAsk: boolean | null;
  initialBaseAmount: number | null;
  outcome: Extract<OrderOutcome, { kind: 'done' }> & { confirmAt: number; confirmSource: 'ws' };
  confirmAt: number;
}

/** 私有流实时委托快照（覆盖 open/in-progress 挂单态与终态，供 Post-Only 挂单确认与撤单路由提取 orderIndex）。 */
export interface LighterLiveOrderEvent {
  clientId: number;
  orderIndex: number | null;
  marketId: number | null;
  ownerAccountIndex: number | null;
  isAsk: boolean | null;
  status: string;
  working: boolean;
  terminalCanceled: boolean;
  filledQty: number;
  origQty: number | null;
  avgPrice: number | null;
  confirmAt: number;
}

export interface LighterLiveOrderWaiter {
  cancel(): void;
  wait(waitMs: number, signalFor: () => AbortSignal): Promise<LighterLiveOrderEvent | null>;
}

export interface LighterOrderWaiter {
  cancel(): void;
  wait(waitMs: number, signalFor: () => AbortSignal): Promise<PrivateOrderEvent | null>;
}

export interface LighterPrivateOptions {
  venue: LighterPrivateVenue;
  accountIndex: number;
  connect: Connect;
  signer: () => Promise<LighterSigner>;
  now?: () => number;
  monoNow?: () => number;
  url?: string;
  log?: (line: string) => void;
}

const PING_MS = 25_000;
const SILENCE_MS = 60_000;
const CONNECT_TIMEOUT_MS = 15_000;
const SUBSCRIBE_TIMEOUT_MS = 15_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const RECENT_MAX = 200;
const WS_SEND_BREAKER_MS = 5 * 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const numberOf = (value: unknown): number | null => {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(number) ? number : null;
};

export function lighterPrivateUrl(venue: LighterPrivateVenue): string {
  const url = new URL(LIGHTER_ENDPOINTS[venue].stream);
  url.searchParams.delete('readonly');
  return url.toString();
}

interface PendingWait {
  clientId: number;
  event: PrivateOrderEvent | null;
  wake: (() => void) | null;
  settled: boolean;
}

interface PendingLiveWait {
  clientId: number;
  event: LighterLiveOrderEvent | null;
  wake: (() => void) | null;
  settled: boolean;
}

interface PendingTx {
  resolve: (result: LighterWsSendResult) => void;
}

export class LighterPrivateStream {
  private socket: SocketLike | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private attempt = 0;
  private connectingAt: number | null = null;
  private subscribeRequestedAt: number | null = null;
  private lastPingAt: number | null = null;
  private lastMessageMono: number | null = null;
  private subscribedAt: number | null = null;
  private wsSendDisabledUntilMono: number | null = null;
  private auth: { token: string; at: number } | null = null;
  private authPromise: Promise<string> | null = null;
  private txSeq = 0;
  private readonly recent = new Map<number, PrivateOrderEvent>();
  private readonly liveRecent = new Map<number, LighterLiveOrderEvent>();
  private readonly waiters = new Map<number, PendingWait>();
  private readonly liveWaiters = new Map<number, PendingLiveWait>();
  private readonly pendingTxs = new Map<string, PendingTx>();
  private state: Omit<LighterPrivateStatus, 'venue'> = {
    connected: false,
    subscribed: false,
    connectedAt: null,
    lastMessageAt: null,
    reconnects: 0,
    wsHits: 0,
    restFallbacks: 0,
    wsSendHits: 0,
    wsSendFallbacks: 0,
    wsSendDisabledUntil: null,
    lastError: null,
  };

  private readonly options: LighterPrivateOptions;
  constructor(options: LighterPrivateOptions) {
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

  get venue(): LighterPrivateVenue {
    return this.options.venue;
  }

  isSubscribed(): boolean {
    return !this.closed && this.state.connected && this.state.subscribed;
  }

  canSendTx(): boolean {
    if (!this.isSubscribed() || this.socket?.readyState !== 1) return false;
    if (this.wsSendDisabledUntilMono === null) return true;
    const mono = this.mono();
    if (mono >= this.wsSendDisabledUntilMono) {
      this.wsSendDisabledUntilMono = null;
      this.state.wsSendDisabledUntil = null;
      return true;
    }
    return false;
  }

  status(): LighterPrivateStatus {
    return { venue: this.options.venue, ...this.state };
  }

  noteRestFallback(): void {
    this.state.restFallbacks++;
  }

  noteWsSendFallback(): void {
    this.state.wsSendFallbacks = (this.state.wsSendFallbacks ?? 0) + 1;
  }

  tripWsSendBreaker(durationMs = WS_SEND_BREAKER_MS, reason?: string): void {
    const duration = Math.max(1_000, durationMs);
    const monoUntil = this.mono() + duration;
    this.wsSendDisabledUntilMono = this.wsSendDisabledUntilMono !== null ? Math.max(this.wsSendDisabledUntilMono, monoUntil) : monoUntil;
    const wallUntil = this.now() + duration;
    this.state.wsSendDisabledUntil = this.state.wsSendDisabledUntil != null ? Math.max(this.state.wsSendDisabledUntil, wallUntil) : wallUntil;
    if (reason) this.state.lastError = this.cleanText(reason);
  }

  getRecent(clientId: number): PrivateOrderEvent | null {
    return this.recent.get(clientId) ?? null;
  }

  getLiveOrder(clientId: number): LighterLiveOrderEvent | null {
    return this.liveRecent.get(clientId) ?? null;
  }

  start(): void {
    if (this.socket || this.closed) return;
    let socket: SocketLike;
    try {
      socket = this.options.connect(this.options.url ?? lighterPrivateUrl(this.options.venue));
    } catch (error) {
      this.failConnect(error);
      return;
    }
    this.socket = socket;
    this.connectingAt = this.mono();
    this.state.subscribed = false;
    socket.onopen = () => {
      if (this.socket !== socket || this.closed) return;
      const wall = this.now();
      const mono = this.mono();
      this.state.connected = true;
      this.state.connectedAt = wall;
      this.state.lastMessageAt = wall;
      this.lastMessageMono = mono;
      this.subscribeRequestedAt = mono;
      this.attempt = 0;
      void this.subscribeSocket(socket);
    };
    socket.onmessage = event => {
      if (this.socket !== socket || this.closed) return;
      try {
        this.receive(event.data);
      } catch (error) {
        this.state.lastError = this.cleanError(error);
      }
    };
    socket.onerror = event => {
      if (this.socket !== socket || this.closed) return;
      const raw = isRecord(event) && typeof event.message === 'string' ? event.message : 'WebSocket 错误';
      this.state.lastError = this.cleanText(raw);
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
    this.auth = null;
  }

  /** 发单前提前登记 waiter，仅接收发单后到达的 WS 推送，不命中发单前已存在的 recent 历史事件（L093/L212）。 */
  prepareWait(clientId: number): LighterOrderWaiter {
    const entry: PendingWait = { clientId, event: null, wake: null, settled: false };
    this.waiters.set(clientId, entry);

    const cancel = () => {
      entry.settled = true;
      if (this.waiters.get(clientId) === entry) this.waiters.delete(clientId);
      const wake = entry.wake;
      entry.wake = null;
      wake?.();
    };

    const wait = async (waitMs: number, signalFor: () => AbortSignal): Promise<PrivateOrderEvent | null> => {
      const early = entry.event;
      if (early) {
        cancel();
        this.state.wsHits++;
        return early;
      }
      if (!this.isSubscribed() || waitMs <= 0 || this.closed) {
        cancel();
        return null;
      }
      let hit: PrivateOrderEvent | null = null;
      try {
        const signal = signalFor();
        if (signal.aborted) return null;
        await new Promise<void>(resolve => {
          let done = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            signal.removeEventListener('abort', finish);
            entry.wake = null;
            resolve();
          };
          entry.wake = finish;
          signal.addEventListener('abort', finish, { once: true });
          timer = setTimeout(finish, waitMs);
          timer.unref?.();
          // 注册瞬间可能已被回调唤醒，立即再核对一遍。
          if (entry.event || entry.settled || !this.isSubscribed() || signal.aborted) finish();
        });
        hit = entry.event ?? null;
      } finally {
        cancel();
      }
      if (hit) {
        this.state.wsHits++;
        return hit;
      }
      return null;
    };

    return { cancel, wait };
  }

  /** 发单前登记实时状态 waiter（可捕获 open 挂入簿、canceled-post-only 或 filled 任一更新）。 */
  prepareLiveWait(clientId: number): LighterLiveOrderWaiter {
    const entry: PendingLiveWait = { clientId, event: null, wake: null, settled: false };
    this.liveWaiters.set(clientId, entry);

    const cancel = () => {
      entry.settled = true;
      if (this.liveWaiters.get(clientId) === entry) this.liveWaiters.delete(clientId);
      const wake = entry.wake;
      entry.wake = null;
      wake?.();
    };

    const wait = async (waitMs: number, signalFor: () => AbortSignal): Promise<LighterLiveOrderEvent | null> => {
      const early = entry.event;
      if (early) {
        cancel();
        this.state.wsHits++;
        return early;
      }
      if (!this.isSubscribed() || waitMs <= 0 || this.closed) {
        cancel();
        return null;
      }
      let hit: LighterLiveOrderEvent | null = null;
      try {
        const signal = signalFor();
        if (signal.aborted) return null;
        await new Promise<void>(resolve => {
          let done = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            signal.removeEventListener('abort', finish);
            entry.wake = null;
            resolve();
          };
          entry.wake = finish;
          signal.addEventListener('abort', finish, { once: true });
          timer = setTimeout(finish, waitMs);
          timer.unref?.();
          if (entry.event || entry.settled || !this.isSubscribed() || signal.aborted) finish();
        });
        hit = entry.event ?? null;
      } finally {
        cancel();
      }
      if (hit) {
        this.state.wsHits++;
        return hit;
      }
      return null;
    };

    return { cancel, wait };
  }

  /** 通过已鉴权私有 WS 提交签名交易；本地取消不回退，尝试发送后的异常一律 unknown（L039/L212）。 */
  async sendTx(txType: number, txInfo: string, signal: AbortSignal, beforeSend?: () => void, onDispatched?: () => void): Promise<LighterWsSendResult> {
    if (signal.aborted) return { kind: 'notSent', reason: 'WS 发单超时或被中止' };
    if (!this.canSendTx()) return { kind: 'unavailable' };
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return { kind: 'unavailable' };
    if (typeof txInfo !== 'string' || !Number.isSafeInteger(txType) || txType < 0) return { kind: 'unavailable' };
    const trimmed = txInfo.trim();
    // Lighter WS jsonapi/sendtx 要求 data.tx_info 为 JSON 对象（区别于 REST form 的 JSON 字符串）；发送前校验避免发错格式。
    if (!trimmed.startsWith('{')) return { kind: 'unavailable' };
    let parsedTxInfo: unknown;
    try {
      parsedTxInfo = JSON.parse(trimmed);
    } catch {
      return { kind: 'unavailable' };
    }
    if (!isRecord(parsedTxInfo)) return { kind: 'unavailable' };
    const id = `tx-${++this.txSeq}`;
    const frame = `{"type":"jsonapi/sendtx","data":{"id":${JSON.stringify(id)},"tx_type":${txType},"tx_info":${trimmed}}}`;
    return new Promise<LighterWsSendResult>(resolve => {
      let settled = false, sendAttempted = false;
      const finish = (result: LighterWsSendResult) => {
        if (settled) return;
        settled = true;
        if (this.pendingTxs.get(id) === entry) this.pendingTxs.delete(id);
        signal.removeEventListener('abort', onAbort);
        resolve(!sendAttempted && result.kind === 'unknown' ? { kind: 'notSent', reason: result.reason } : result);
      };
      const onAbort = () => {
        finish({ kind: 'unknown', reason: 'WS 发单超时或被中止' });
      };
      const entry: PendingTx = { resolve: finish };
      this.pendingTxs.set(id, entry);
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
        const reason = this.cleanError(error);
        finish(sendAttempted ? { kind: 'unknown', reason: `WS 发单异常：${reason}` } : { kind: 'notSent', reason });
        return;
      }
      if (onDispatched) { try { onDispatched(); } catch { /* 观测回调绝不抛入发包主链路 */ } }
      if (signal.aborted) onAbort();
    });
  }

  private maskSecrets(text: string): string {
    let masked = text;
    if (this.auth?.token) masked = masked.replaceAll(this.auth.token, '…');
    const accountText = String(this.options.accountIndex);
    if (accountText.length >= 3) masked = masked.replace(new RegExp(`\\b${accountText}\\b`, 'g'), '…');
    return masked;
  }

  private cleanText(text: string): string {
    return scrub(this.maskSecrets(text));
  }

  private cleanError(error: unknown): string {
    return this.cleanText(error instanceof Error ? error.message : String(error));
  }

  private async getToken(forceRefresh = false): Promise<string> {
    const mono = this.mono();
    if (!forceRefresh && this.auth) {
      const elapsed = mono - this.auth.at;
      if (elapsed >= 0 && elapsed < AUTH_RENEW_MS) return this.auth.token;
    }
    if (this.authPromise) return this.authPromise;
    const job = (async () => {
      const token = (await this.options.signer()).createAuthToken(Math.floor(this.now() / 1000) + AUTH_TTL_SEC);
      if (!this.closed) this.auth = { token, at: this.mono() };
      return token;
    })();
    this.authPromise = job;
    try {
      return await job;
    } finally {
      if (this.authPromise === job) this.authPromise = null;
    }
  }

  private async subscribeSocket(socket: SocketLike, forceRefresh = false): Promise<void> {
    try {
      const authElapsed = this.auth ? this.mono() - this.auth.at : -1;
      const token = !forceRefresh && this.auth && authElapsed >= 0 && authElapsed < AUTH_RENEW_MS
        ? this.auth.token
        : await this.getToken(forceRefresh);
      if (this.socket !== socket || this.closed || socket.readyState !== 1) return;
      const mono = this.mono();
      this.subscribedAt = mono;
      this.subscribeRequestedAt ??= mono;
      socket.send(JSON.stringify({
        type: 'subscribe',
        channel: `account_all_orders/${this.options.accountIndex}`,
        auth: token,
      }));
    } catch (error) {
      if (this.socket === socket && !this.closed) {
        const text = `私有流订阅失败：${this.cleanError(error)}`;
        this.state.lastError = text;
        this.options.log?.(`varlighter: ${text}`);
        this.drop(text);
      }
    }
  }

  private wakeWaitersForFallback(): void {
    for (const waiter of [...this.waiters.values()]) {
      waiter.settled = true;
      const wake = waiter.wake;
      waiter.wake = null;
      wake?.();
    }
    this.waiters.clear();
    for (const waiter of [...this.liveWaiters.values()]) {
      waiter.settled = true;
      const wake = waiter.wake;
      waiter.wake = null;
      wake?.();
    }
    this.liveWaiters.clear();
  }

  private send(payload: unknown): void {
    if (this.socket?.readyState !== 1) return;
    try {
      this.socket.send(JSON.stringify(payload));
    } catch (error) {
      this.drop(`私有流发送异常：${this.cleanError(error)}`);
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
    if (!this.state.connected && this.socket && this.connectingAt !== null) {
      if (mono < this.connectingAt) this.connectingAt = mono;
      else if (mono - this.connectingAt > CONNECT_TIMEOUT_MS) {
        this.drop('连接超时');
        return;
      }
    }
    if (this.state.connected && !this.state.subscribed && this.subscribeRequestedAt !== null) {
      if (mono < this.subscribeRequestedAt) this.subscribeRequestedAt = mono;
      else if (mono - this.subscribeRequestedAt > SUBSCRIBE_TIMEOUT_MS) {
        this.drop('私有流订阅超时，准备重连');
        return;
      }
    }
    if (this.state.connected) {
      if (this.lastPingAt !== null && mono < this.lastPingAt) this.lastPingAt = mono;
      if (this.lastPingAt === null || mono - this.lastPingAt >= PING_MS) {
        this.lastPingAt = mono;
        this.send({ type: 'ping' });
      }
    }
    if (this.state.connected && this.state.subscribed && this.subscribedAt !== null) {
      const subElapsed = mono - this.subscribedAt;
      if (subElapsed < 0 || subElapsed >= AUTH_RENEW_MS) {
        this.state.subscribed = false;
        this.subscribedAt = mono;
        this.subscribeRequestedAt = mono;
        // 50m 鉴权续订切换订阅窗口时立即唤醒在途 waiter 回退 REST，避免无谓等待超时。
        this.wakeWaitersForFallback();
        const socket = this.socket;
        if (socket) {
          this.send({ type: 'unsubscribe', channel: `account_all_orders/${this.options.accountIndex}` });
          if (this.socket === socket) void this.subscribeSocket(socket, true);
        }
      }
    }
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string') return;
    const time = this.now();
    const mono = this.mono();
    this.state.lastMessageAt = time;
    this.lastMessageMono = mono;
    const parsed = JSON.parse(data) as unknown;
    if (!isRecord(parsed)) return;
    const type = parsed.type;
    if (type === 'ping') {
      this.send({ type: 'pong' });
      return;
    }
    if (type === 'pong' || type === 'connected') return;
    // 优先匹配 jsonapi/sendtx 的关联回包，避免单笔拒单/协议错进入全局 error 分支误断私有订阅。
    const resId = typeof parsed.id === 'string'
      ? parsed.id
      : isRecord(parsed.data) && typeof parsed.data.id === 'string'
        ? parsed.data.id
        : null;
    if (resId !== null && this.pendingTxs.has(resId)) {
      const entry = this.pendingTxs.get(resId)!;
      this.pendingTxs.delete(resId);
      const dataObj = isRecord(parsed.data) ? parsed.data : null;
      const errObj = isRecord(parsed.error) ? parsed.error : dataObj && isRecord(dataObj.error) ? dataObj.error : null;
      const hasRawError = errObj !== null || parsed.error !== undefined || (dataObj !== null && dataObj.error !== undefined);
      const code = errObj && typeof errObj.code === 'number' ? errObj.code
        : typeof parsed.code === 'number' ? parsed.code
          : dataObj && typeof dataObj.code === 'number' ? dataObj.code
            : null;
      if (code === 200 && !hasRawError) {
        this.state.wsSendHits = (this.state.wsSendHits ?? 0) + 1;
        entry.resolve({ kind: 'accepted' });
        return;
      }
      const rawMsg = errObj && typeof errObj.message === 'string' ? errObj.message
        : typeof parsed.message === 'string' ? parsed.message
          : dataObj && typeof dataObj.message === 'string' ? dataObj.message
            : typeof parsed.error === 'string' ? parsed.error
              : dataObj && typeof dataObj.error === 'string' ? dataObj.error
                : '';
      const cleanMsg = this.cleanText(rawMsg);
      if (/unknown type|unsupported|invalid type/i.test(rawMsg)) {
        this.tripWsSendBreaker(WS_SEND_BREAKER_MS, `WS 下单不被支持（${cleanMsg || 'unknown type'}）`);
        entry.resolve({ kind: 'unknown', reason: cleanMsg || 'WS 下单不被支持' });
        return;
      }
      const hasTxHash = (typeof parsed.tx_hash === 'string' && parsed.tx_hash.trim() !== '')
        || (dataObj !== null && typeof dataObj.tx_hash === 'string' && dataObj.tx_hash.trim() !== '');
      if (code !== null && isLighterClientRejectCode(code) && !hasTxHash) {
        entry.resolve({ kind: 'rejected', code, message: cleanMsg });
        return;
      }
      entry.resolve({ kind: 'unknown', reason: cleanMsg || `WS 下单应答读不懂（code ${code ?? '未知'}）` });
      return;
    }
    if (type === 'error' || parsed.error !== undefined) {
      const masked = this.maskSecrets(JSON.stringify(parsed));
      this.state.lastError = scrub(masked);
      if (/auth|token|unauthoriz|expired|forbidden/i.test(masked)) {
        this.auth = null;
        this.state.subscribed = false;
        this.drop('私有流鉴权失败，准备重连');
      } else if (!this.state.subscribed) {
        this.drop('私有流订阅失败，准备重连');
      }
      return;
    }
    if (type === 'subscribed/account_all_orders' || type === 'update/account_all_orders') {
      const channel = typeof parsed.channel === 'string' ? parsed.channel : '';
      if (channel !== `account_all_orders:${this.options.accountIndex}` && channel !== `account_all_orders/${this.options.accountIndex}`) return;
      if (type === 'subscribed/account_all_orders') {
        this.state.subscribed = true;
        this.subscribedAt = mono;
        this.subscribeRequestedAt = null;
        this.state.lastError = null;
      }
      const rawOrders = parsed.orders;
      const groups = Array.isArray(rawOrders) ? [['', rawOrders]] : isRecord(rawOrders) ? Object.entries(rawOrders) : [];
      // 先整帧按 client_order_index 聚合计数（含非终态与身份不符行），同帧重号一律不采信 WS、唤醒 waiter 回退 REST 触发 conflict 保护（L093/L212/§93）。
      const counts = new Map<number, number>();
      for (const [, group] of groups) {
        if (!Array.isArray(group)) continue;
        for (const row of group) {
          if (!isRecord(row)) continue;
          const clientId = numberOf(row.client_order_index);
          if (clientId === null || !Number.isSafeInteger(clientId) || clientId <= 0) continue;
          counts.set(clientId, (counts.get(clientId) ?? 0) + 1);
        }
      }
      for (const [clientId, count] of counts) {
        if (count <= 1) continue;
        this.recent.delete(clientId);
        this.liveRecent.delete(clientId);
        const waiter = this.waiters.get(clientId);
        if (waiter) {
          waiter.event = null;
          waiter.settled = true;
          this.waiters.delete(clientId);
          const wake = waiter.wake;
          waiter.wake = null;
          wake?.();
        }
        const liveWaiter = this.liveWaiters.get(clientId);
        if (liveWaiter) {
          liveWaiter.event = null;
          liveWaiter.settled = true;
          this.liveWaiters.delete(clientId);
          const wake = liveWaiter.wake;
          liveWaiter.wake = null;
          wake?.();
        }
      }
      for (const [key, group] of groups) {
        if (!Array.isArray(group)) continue;
        for (const row of group) {
          if (!isRecord(row) || typeof row.status !== 'string' || !row.status.trim()) continue;
          const clientId = numberOf(row.client_order_index);
          if (clientId === null || !Number.isSafeInteger(clientId) || clientId <= 0) continue;
          if ((counts.get(clientId) ?? 0) > 1) continue;
          const groupMarket = numberOf(key), rowMarket = numberOf(row.market_index);
          if (groupMarket !== null && rowMarket !== null && rowMarket !== groupMarket) continue;
          const ownerAccountIndex = numberOf(row.owner_account_index);
          if (row.owner_account_index !== undefined && ownerAccountIndex !== this.options.accountIndex) continue;
          const isAsk = typeof row.is_ask === 'boolean' ? row.is_ask : null;
          const initialBaseAmount = numberOf(row.initial_base_amount);
          const filled = numberOf(row.filled_base_amount);
          const quote = numberOf(row.filled_quote_amount);
          if (filled === null || filled < 0 || lighterQuantityConflict(row.status, filled, quote, initialBaseAmount)) continue;
          const avgPrice = filled > 0 && quote !== null && quote > 0 ? quote / filled : null;
          const rawOrderIndex = numberOf(row.order_index ?? row.order_id);
          const orderIndex = rawOrderIndex !== null && Number.isSafeInteger(rawOrderIndex) && rawOrderIndex >= 0 ? rawOrderIndex : null;
          const isTerminal = lighterFinal(row.status) || row.status === 'rejected';
          const terminalCanceled = row.status.startsWith('canceled');
          const liveEvent: LighterLiveOrderEvent = {
            clientId,
            orderIndex,
            marketId: rowMarket ?? groupMarket,
            ownerAccountIndex,
            isAsk,
            status: row.status,
            working: !isTerminal,
            terminalCanceled,
            filledQty: filled,
            origQty: initialBaseAmount,
            avgPrice,
            confirmAt: time,
          };
          this.recordLiveRecent(liveEvent);
          const liveWaiter = this.liveWaiters.get(clientId);
          if (liveWaiter) {
            liveWaiter.event = liveEvent;
            liveWaiter.settled = true;
            this.liveWaiters.delete(clientId);
            const wake = liveWaiter.wake;
            liveWaiter.wake = null;
            wake?.();
          }
          if (!lighterFinal(row.status)) continue;
          const event: PrivateOrderEvent = {
            clientId,
            marketId: rowMarket ?? groupMarket,
            ownerAccountIndex,
            isAsk,
            initialBaseAmount,
            confirmAt: time,
            outcome: {
              kind: 'done',
              filledQty: filled,
              avgPrice,
              note: row.status === 'filled' ? '已成交' : `交易所撤销：${scrub(row.status)}`,
              confirmAt: time,
              confirmSource: 'ws',
            },
          };
          this.recordRecent(event);
          const waiter = this.waiters.get(clientId);
          if (waiter) {
            waiter.event = event;
            waiter.settled = true;
            this.waiters.delete(clientId);
            const wake = waiter.wake;
            waiter.wake = null;
            wake?.();
          }
        }
      }
    }
  }

  private recordRecent(event: PrivateOrderEvent): void {
    if (this.recent.has(event.clientId)) this.recent.delete(event.clientId);
    this.recent.set(event.clientId, event);
    while (this.recent.size > RECENT_MAX) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }

  private recordLiveRecent(event: LighterLiveOrderEvent): void {
    if (this.liveRecent.has(event.clientId)) this.liveRecent.delete(event.clientId);
    this.liveRecent.set(event.clientId, event);
    while (this.liveRecent.size > RECENT_MAX) {
      const oldest = this.liveRecent.keys().next().value;
      if (oldest === undefined) break;
      this.liveRecent.delete(oldest);
    }
  }

  private drop(reason: string | null): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try {
        socket.close();
      } catch {
        /* 已关闭 */
      }
    }
    this.state.connected = false;
    this.state.subscribed = false;
    this.connectingAt = null;
    this.subscribeRequestedAt = null;
    this.lastPingAt = null;
    this.lastMessageMono = null;
    this.subscribedAt = null;
    if (reason) {
      this.state.lastError = this.cleanText(reason);
      this.state.reconnects++;
    }
    // 断线时立刻唤醒在等 WS 的下单线程，转入快速 REST 查单而不空等超时；发送中的 jsonapi/sendtx 绝不重发，判结果未知。
    for (const entry of [...this.pendingTxs.values()]) {
      entry.resolve({ kind: 'unknown', reason: reason ? 'WS 连接断开，结果未知' : 'WS 连接已关闭' });
    }
    this.pendingTxs.clear();
    for (const waiter of this.waiters.values()) {
      const wake = waiter.wake;
      wake && (waiter.wake = null, wake());
    }
    for (const waiter of this.liveWaiters.values()) {
      const wake = waiter.wake;
      wake && (waiter.wake = null, wake());
    }
    if (!this.closed) this.scheduleReconnect();
  }

  private failConnect(error: unknown): void {
    this.state.lastError = this.cleanError(error);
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

export interface LighterPrivatePoolStatus extends LighterPrivateStatus {
  shardCount: number;
  subscribedShards: number;
}

export interface LighterPrivatePoolOptions {
  venue: LighterPrivateVenue;
  accountIndices: readonly number[];
  connect: Connect;
  signerForAccount: (accountIndex: number) => () => Promise<LighterSigner>;
  now?: () => number;
  monoNow?: () => number;
  url?: string;
  log?: (line: string) => void;
}

/**
 * 同 L1 多子账户（1..4 standard 分片或 advanced 多子号）私有订单流池：
 * 每个 accountIndex 维护独立鉴权 WS 订阅，严格隔离 owner_account_index，聚合状态脱敏不暴露账户编号（L207）。
 */
export class LighterPrivateStreamPool {
  private readonly venueId: LighterPrivateVenue;
  private readonly indices: readonly number[];
  private readonly streams = new Map<number, LighterPrivateStream>();

  constructor(options: LighterPrivatePoolOptions) {
    this.venueId = options.venue;
    const unique: number[] = [];
    for (const idx of options.accountIndices) {
      if (!Number.isSafeInteger(idx) || idx <= 0) throw new Error('Lighter 私有流分片账户编号无效');
      if (!unique.includes(idx)) unique.push(idx);
    }
    if (unique.length === 0) throw new Error('Lighter 私有流分片列表不能为空');
    this.indices = unique;
    for (const accountIndex of unique) {
      this.streams.set(accountIndex, new LighterPrivateStream({
        venue: options.venue,
        accountIndex,
        connect: options.connect,
        signer: options.signerForAccount(accountIndex),
        ...(options.now ? { now: options.now } : {}),
        ...(options.monoNow ? { monoNow: options.monoNow } : {}),
        ...(options.url ? { url: options.url } : {}),
        ...(options.log ? { log: options.log } : {}),
      }));
    }
  }

  get accountIndices(): readonly number[] {
    return this.indices;
  }

  streamFor(accountIndex: number): LighterPrivateStream | null {
    return this.streams.get(accountIndex) ?? null;
  }

  start(): void {
    for (const stream of this.streams.values()) stream.start();
  }

  close(): void {
    for (const stream of this.streams.values()) stream.close();
  }

  status(): LighterPrivatePoolStatus {
    const all = [...this.streams.values()].map(stream => stream.status());
    const subscribedShards = all.filter(item => item.subscribed).length;
    const connectedAt = all.reduce<number | null>((acc, item) => (item.connectedAt !== null && (acc === null || item.connectedAt < acc) ? item.connectedAt : acc), null);
    const lastMessageAt = all.reduce<number | null>((acc, item) => (item.lastMessageAt !== null && (acc === null || item.lastMessageAt > acc) ? item.lastMessageAt : acc), null);
    const wsSendDisabledUntil = all.reduce<number | null>((acc, item) => (item.wsSendDisabledUntil != null && (acc === null || item.wsSendDisabledUntil > acc) ? item.wsSendDisabledUntil : acc), null);
    const lastError = all.find(item => item.lastError !== null)?.lastError ?? null;
    return {
      venue: this.venueId,
      shardCount: this.indices.length,
      subscribedShards,
      connected: all.length > 0 && all.every(item => item.connected),
      subscribed: all.length > 0 && subscribedShards === all.length,
      connectedAt,
      lastMessageAt,
      reconnects: all.reduce((sum, item) => sum + item.reconnects, 0),
      wsHits: all.reduce((sum, item) => sum + item.wsHits, 0),
      restFallbacks: all.reduce((sum, item) => sum + item.restFallbacks, 0),
      wsSendHits: all.reduce((sum, item) => sum + (item.wsSendHits ?? 0), 0),
      wsSendFallbacks: all.reduce((sum, item) => sum + (item.wsSendFallbacks ?? 0), 0),
      wsSendDisabledUntil,
      lastError,
    };
  }
}

export function createLighterPrivateShardPool(options: LighterPrivatePoolOptions): LighterPrivateStreamPool {
  return new LighterPrivateStreamPool(options);
}
