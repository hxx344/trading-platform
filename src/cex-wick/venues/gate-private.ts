// Gate APIv4 USDT Futures private WebSocket stream (`futures.orders` + `futures.usertrades`).
// Strictly filters by order `text` prefix (e.g. `t-cw`) and merges cumulative trade fees into order reports.
import { createHmac } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { anySignal } from '../../any-signal.mjs';
import { isRecord } from '../../live/http.ts';
import { createLowLatencyWs } from '../../live/low-latency-ws.ts';
import { identifier } from '../../live/values.ts';
import {
  canonicalGateSymbol,
  gateCredentialsValid,
  parseGateOrderReport,
  signedContractsToBase,
  type GateCredentials,
} from './gate-rest.ts';
import {
  decodeWsText,
  GATE_ORDER_PREFIX,
  parseFeeCost,
  scrubVenueText,
  type CatchVenuePrivateStream,
  type VenueOrderReport,
  type WebSocketFactory,
  type WsLike,
} from './types.ts';

const GATE_WS_URL = 'wss://fx-ws.gateio.ws/v4/ws/usdt';
const KEEPALIVE_MS = 25_000;
const SILENT_RECONNECT_MS = 95_000;
const PERIODIC_RECONNECT_MS = (23 * 60 + 50) * 60_000;
const STABLE_RESET_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_TRACKED_ORDERS = 2_000;

export function gateWsAuth(
  credentials: GateCredentials,
  channel: string,
  event: string,
  timestampSec: number,
): { method: 'api_key'; KEY: string; SIGN: string } {
  const prehash = `channel=${channel}&event=${event}&time=${timestampSec}`;
  const sign = createHmac('sha512', credentials.apiSecret).update(prehash).digest('hex');
  return { method: 'api_key', KEY: credentials.apiKey, SIGN: sign };
}

export interface GatePrivateStreamOptions {
  credentials: () => GateCredentials | null;
  getMultiplier: (symbolOrVenue: string) => string | null;
  orderPrefix?: string;
  onOrderReport: (report: VenueOrderReport) => void;
  onState?: (connected: boolean, reason?: string | null) => void;
  wsFactory?: WebSocketFactory;
  now?: () => number;
  monoNow?: () => number;
  wsUrl?: string;
  log?: (line: string) => void;
}

interface FeeAccum {
  seenTradeIds: Set<string>;
  totalFeeUsd: number;
  hasFee: boolean;
  lastQty?: string;
  lastPrice?: string;
  lastTradeTime?: number;
}

export class GatePrivateStream implements CatchVenuePrivateStream {
  readonly venue = 'gate' as const;
  private readonly credentials: () => GateCredentials | null;
  private readonly getMultiplier: (symbolOrVenue: string) => string | null;
  private readonly orderPrefix: string;
  private readonly onOrderReport: (report: VenueOrderReport) => void;
  private readonly onState?: (connected: boolean, reason?: string | null) => void;
  private readonly wsFactory: WebSocketFactory;
  private readonly now: () => number;
  private readonly monoNow: () => number;
  private readonly wsUrl: string;
  private readonly log?: (line: string) => void;

  private active = false;
  private connected = false;
  private generation = 0;
  private stopCtrl: AbortController | null = null;
  private socket: WsLike | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private openedAtMono: number | null = null;
  private lastInboundMono: number | null = null;
  private lastKeepaliveSentMono: number | null = null;
  private answeredHeartbeat = false;
  private lastMessageAt: number | null = null;
  private lastError: string | null = null;
  private reconnectCount = 0;
  private attempt = 0;

  private readonly feeAccum = new Map<string, FeeAccum>();
  private readonly lastOrderReports = new Map<string, VenueOrderReport>();

  constructor(options: GatePrivateStreamOptions) {
    this.credentials = options.credentials;
    this.getMultiplier = options.getMultiplier;
    this.orderPrefix = options.orderPrefix ?? GATE_ORDER_PREFIX;
    this.onOrderReport = options.onOrderReport;
    this.onState = options.onState;
    this.wsFactory = options.wsFactory ?? (url => createLowLatencyWs(url) as unknown as WsLike);
    this.now = options.now ?? Date.now;
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.wsUrl = options.wsUrl ?? GATE_WS_URL;
    this.log = options.log;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.generation++;
    const ctrl = new AbortController();
    this.stopCtrl = ctrl;
    this.openSocket(this.generation, ctrl.signal);
    this.watchdog = setInterval(() => this.checkWatchdog(), 5_000);
    this.watchdog.unref?.();
  }

  stop(): void {
    this.active = false;
    this.generation++;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.stopCtrl?.abort();
    this.stopCtrl = null;
    this.closeSocket();
    if (this.connected) {
      this.connected = false;
      this.onState?.(false, null);
    }
  }

  isConnected(): boolean {
    return this.active && this.connected;
  }

  health() {
    return {
      connected: this.isConnected(),
      lastMessageAt: this.lastMessageAt,
      lastError: this.lastError,
      reconnectCount: this.reconnectCount,
    };
  }

  ingestPayload(raw: unknown): boolean {
    if (!isRecord(raw)) return false;
    const channel = typeof raw.channel === 'string' ? raw.channel : '';
    const event = typeof raw.event === 'string' ? raw.event : '';
    if (channel === 'futures.pong') {
      this.answeredHeartbeat = true;
      return false;
    }
    if (event === 'subscribe' || event === 'unsubscribe') {
      return false;
    }
    if (event !== 'update') return false;

    const nowMs = this.now();
    this.lastMessageAt = nowMs;

    if (channel === 'futures.orders') {
      const items = Array.isArray(raw.result) ? raw.result : isRecord(raw.result) ? [raw.result] : [];
      let emitted = false;
      for (const item of items) {
        if (!isRecord(item)) continue;
        const text = typeof item.text === 'string' ? item.text : '';
        if (!text.startsWith(this.orderPrefix)) continue;
        try {
          const baseReport = parseGateOrderReport(item, this.getMultiplier, nowMs);
          const accum = this.feeAccum.get(baseReport.orderId);
          const report: VenueOrderReport = accum
            ? {
                ...baseReport,
                ...(accum.hasFee ? { feeUsd: accum.totalFeeUsd.toFixed(8).replace(/\.?0+$/, '') || '0' } : {}),
                ...(accum.lastQty ? { lastFilledQuantity: accum.lastQty } : {}),
                ...(accum.lastPrice ? { lastFilledPrice: accum.lastPrice } : {}),
                ...(accum.lastTradeTime ? { tradeTime: accum.lastTradeTime } : {}),
              }
            : baseReport;
          this.setBoundedReport(report.orderId, report);
          emitted = true;
          try { this.onOrderReport(report); } catch { /* isolate stream consumer */ }
        } catch (err) {
          this.log?.(`Gate 私有订单推送解析跳过：${scrubVenueText(err instanceof Error ? err.message : '未知')}`);
        }
      }
      return emitted;
    }

    if (channel === 'futures.usertrades') {
      const items = Array.isArray(raw.result) ? raw.result : isRecord(raw.result) ? [raw.result] : [];
      let emitted = false;
      for (const item of items) {
        if (!isRecord(item)) continue;
        const text = typeof item.text === 'string' ? item.text : '';
        if (!text.startsWith(this.orderPrefix)) continue;
        const venueSymbol = typeof item.contract === 'string' ? item.contract : '';
        const symbol = canonicalGateSymbol(venueSymbol);
        if (!symbol) continue;
        const mult = this.getMultiplier(venueSymbol) ?? this.getMultiplier(symbol);
        let orderId: string;
        let tradeId: string;
        try {
          orderId = identifier(item.order_id, '成交订单号');
          tradeId = identifier(item.id, '成交号');
        } catch {
          continue;
        }
        let accum = this.feeAccum.get(orderId);
        if (!accum) {
          accum = { seenTradeIds: new Set(), totalFeeUsd: 0, hasFee: false };
          this.setBoundedAccum(orderId, accum);
        }
        if (accum.seenTradeIds.has(tradeId)) continue;
        accum.seenTradeIds.add(tradeId);

        const feeStr = parseFeeCost(item.fee, false);
        if (feeStr !== null) {
          const feeNum = Number(feeStr);
          if (Number.isFinite(feeNum)) {
            accum.totalFeeUsd += feeNum;
            accum.hasFee = true;
          }
        }
        if (mult && item.size !== undefined) {
          try {
            const parsed = signedContractsToBase(item.size, mult, '成交张数');
            if (parsed.qty !== '0') accum.lastQty = parsed.qty;
          } catch { /* ignore */ }
        }
        if (item.price !== undefined && item.price !== null && item.price !== '') {
          accum.lastPrice = String(item.price);
        }
        const tMs = typeof item.create_time_ms === 'number' && Number.isFinite(item.create_time_ms)
          ? Math.trunc(item.create_time_ms)
          : typeof item.create_time === 'number' && Number.isFinite(item.create_time)
            ? Math.round(item.create_time * 1000)
            : nowMs;
        accum.lastTradeTime = tMs;

        const prevReport = this.lastOrderReports.get(orderId);
        if (prevReport) {
          const updated: VenueOrderReport = {
            ...prevReport,
            ...(accum.hasFee ? { feeUsd: accum.totalFeeUsd.toFixed(8).replace(/\.?0+$/, '') || '0' } : {}),
            ...(accum.lastQty ? { lastFilledQuantity: accum.lastQty } : {}),
            ...(accum.lastPrice ? { lastFilledPrice: accum.lastPrice } : {}),
            tradeTime: tMs,
          };
          this.setBoundedReport(orderId, updated);
          emitted = true;
          try { this.onOrderReport(updated); } catch { /* isolate stream consumer */ }
        }
      }
      return emitted;
    }

    return false;
  }

  private setBoundedAccum(orderId: string, accum: FeeAccum): void {
    if (this.feeAccum.has(orderId)) this.feeAccum.delete(orderId);
    this.feeAccum.set(orderId, accum);
    if (this.feeAccum.size > MAX_TRACKED_ORDERS) {
      const oldest = this.feeAccum.keys().next().value;
      if (oldest !== undefined) this.feeAccum.delete(oldest);
    }
  }

  private setBoundedReport(orderId: string, report: VenueOrderReport): void {
    if (this.lastOrderReports.has(orderId)) this.lastOrderReports.delete(orderId);
    this.lastOrderReports.set(orderId, report);
    if (this.lastOrderReports.size > MAX_TRACKED_ORDERS) {
      const oldest = this.lastOrderReports.keys().next().value;
      if (oldest !== undefined) this.lastOrderReports.delete(oldest);
    }
  }

  private openSocket(gen: number, signal: AbortSignal): void {
    if (!this.active || gen !== this.generation || signal.aborted) return;
    let creds: GateCredentials | null = null;
    try { creds = this.credentials(); } catch { creds = null; }
    if (!gateCredentialsValid(creds)) {
      this.lastError = 'Gate 凭据不可用';
      this.onState?.(false, this.lastError);
      this.scheduleRetry(gen, signal);
      return;
    }
    const { apiKey, apiSecret } = creds;

    let ws: WsLike;
    try {
      ws = this.wsFactory(this.wsUrl);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Gate 私有 WS 创建失败';
      this.onState?.(false, this.lastError);
      this.scheduleRetry(gen, signal);
      return;
    }
    this.socket = ws;
    let closed = false;
    let opened = false;
    this.openedAtMono = null;
    this.lastInboundMono = null;
    this.lastKeepaliveSentMono = null;
    this.answeredHeartbeat = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (this.socket === ws) this.socket = null;
      if (opened && this.connected) {
        this.connected = false;
      }
      try { ws.close(); } catch { /* ignore */ }
    };

    const failAndRetry = (reason: string) => {
      if (closed || !this.active || gen !== this.generation || signal.aborted) return;
      signal.removeEventListener('abort', onAbort);
      const stable = opened && this.openedAtMono !== null && this.monoNow() - this.openedAtMono >= STABLE_RESET_MS;
      this.attempt = stable ? 0 : this.attempt + 1;
      cleanup();
      this.lastError = reason;
      this.reconnectCount++;
      this.onState?.(false, reason);
      this.scheduleRetry(gen, signal);
    };

    const onAbort = () => cleanup();
    signal.addEventListener('abort', onAbort, { once: true });

    ws.addEventListener('open', () => {
      if (closed || gen !== this.generation) { cleanup(); return; }
      if (opened || this.socket !== ws) return;
      opened = true;
      const mNow = this.monoNow();
      this.openedAtMono = mNow;
      this.lastInboundMono = mNow;
      this.lastKeepaliveSentMono = mNow;
      this.lastError = null;
      try {
        const tsSec = Math.floor(this.now() / 1000);
        // Each channel is a separate signed request, including the second one on the same socket.
        for (const channel of ['futures.orders', 'futures.usertrades']) {
          if (closed || this.socket !== ws) return;
          const current = this.credentials();
          if (!current || current.apiKey !== apiKey || current.apiSecret !== apiSecret) {
            failAndRetry('Gate 私有 WS 订阅前凭据已失效或变更');
            return;
          }
          ws.send?.(JSON.stringify({
            time: tsSec,
            channel,
            event: 'subscribe',
            payload: ['!all'],
            auth: gateWsAuth(current, channel, 'subscribe', tsSec),
          }));
        }
        this.connected = true;
        this.onState?.(true, null);
      } catch {
        failAndRetry('Gate 私有 WS 订阅鉴权发送失败');
      }
    });

    ws.addEventListener('message', (event: unknown) => {
      if (closed || gen !== this.generation) return;
      const text = decodeWsText((event as { data?: unknown })?.data);
      if (text === null) return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      this.lastInboundMono = this.monoNow();
      if (isRecord(parsed) && isRecord(parsed.error)) {
        const msg = scrubVenueText(parsed.error.message ?? parsed.error.code ?? 'auth_error', 80);
        failAndRetry(`Gate 私有 WS 错误：${msg}`);
        return;
      }
      this.ingestPayload(parsed);
    });

    ws.addEventListener('error', () => {
      if (closed || gen !== this.generation) return;
      this.lastError = 'Gate 私有 WS 连接出错';
    });

    ws.addEventListener('close', () => {
      signal.removeEventListener('abort', onAbort);
      const wasActive = !closed && this.active && gen === this.generation && !signal.aborted;
      const stable = opened && this.openedAtMono !== null && this.monoNow() - this.openedAtMono >= STABLE_RESET_MS;
      cleanup();
      if (wasActive) {
        this.attempt = stable ? 0 : this.attempt + 1;
        this.lastError = 'Gate 私有 WS 断开';
        this.reconnectCount++;
        this.onState?.(false, this.lastError);
        this.scheduleRetry(gen, signal);
      }
    });
  }

  private scheduleRetry(gen: number, signal: AbortSignal): void {
    if (!this.active || gen !== this.generation || signal.aborted) return;
    const delayMs = Math.min(MAX_BACKOFF_MS, 500 * Math.pow(2, Math.min(this.attempt, 6)));
    const waitSig = anySignal([signal], delayMs);
    waitSig.addEventListener('abort', () => {
      if (signal.aborted || gen !== this.generation || !this.active) return;
      this.openSocket(gen, signal);
    }, { once: true });
  }

  checkWatchdog(): void {
    if (!this.active || !this.socket || this.openedAtMono === null) return;
    const mNow = this.monoNow();
    if (mNow - this.openedAtMono >= PERIODIC_RECONNECT_MS) {
      this.log?.('Gate 私有推送达到 23h50m 例行重连');
      this.reconnectCount++;
      this.closeSocket();
      this.attempt = 0;
      if (this.stopCtrl) this.openSocket(this.generation, this.stopCtrl.signal);
      return;
    }
    if (this.answeredHeartbeat && this.lastInboundMono !== null && mNow - this.lastInboundMono >= SILENT_RECONNECT_MS) {
      this.log?.('Gate 私有推送心跳无应答，触发重连');
      this.lastError = 'Gate 私有 WS 心跳超时';
      this.reconnectCount++;
      this.closeSocket();
      this.onState?.(false, this.lastError);
      if (this.stopCtrl) this.scheduleRetry(this.generation, this.stopCtrl.signal);
      return;
    }
    if (typeof this.socket.send === 'function' && this.socket.readyState === 1) {
      const lastPing = this.lastKeepaliveSentMono ?? this.openedAtMono;
      if (mNow - lastPing >= KEEPALIVE_MS) {
        this.lastKeepaliveSentMono = mNow;
        try {
          this.socket.send(JSON.stringify({ time: Math.floor(this.now() / 1000), channel: 'futures.ping' }));
        } catch {
          this.lastError = 'Gate 私有 WS 保活发送失败';
          this.reconnectCount++;
          this.closeSocket();
          this.onState?.(false, this.lastError);
          if (this.stopCtrl) this.scheduleRetry(this.generation, this.stopCtrl.signal);
        }
      }
    }
  }

  private closeSocket(): void {
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
      this.socket = null;
    }
    this.connected = false;
  }
}
