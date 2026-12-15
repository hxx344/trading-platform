// Bitget USDT-FUTURES private WebSocket stream (`orders` channel).
// Authenticates via HMAC-SHA256 `/user/verify`, strictly filters `clOrdId` by prefix (`cw`),
// and keeps `pa1*` native-spread orders completely isolated.
import { createHmac } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { anySignal } from '../../any-signal.mjs';
import { cmp, isZero } from '../../decimal.ts';
import { BITGET_PRODUCT_TYPE, bitgetCredentialsValid, type BitgetCredentials } from '../../live/bitget-signing.ts';
import { isRecord } from '../../live/http.ts';
import { createLowLatencyWs } from '../../live/low-latency-ws.ts';
import { identifier, optionalMillis } from '../../live/values.ts';
import { cexWickBitgetSymbolOf } from './bitget-rest.ts';
import {
  BITGET_ORDER_PREFIX,
  decodeWsText,
  parseDecimalFlexible,
  parseFeeCost,
  scrubVenueText,
  type CatchVenuePrivateStream,
  type VenueOrderReport,
  type VenueOrderStatus,
  type WebSocketFactory,
  type WsLike,
} from './types.ts';

const BITGET_PRIVATE_WS_URL = 'wss://ws.bitget.com/v2/ws/private';
const KEEPALIVE_MS = 25_000;
const SILENT_RECONNECT_MS = 95_000;
const PERIODIC_RECONNECT_MS = (23 * 60 + 50) * 60_000;
const STABLE_RESET_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;

const WS_ORDER_STATES: Record<string, VenueOrderStatus> = {
  live: 'new',
  partially_filled: 'partially-filled',
  filled: 'filled',
  canceled: 'canceled',
  cancelled: 'canceled',
};

export function bitgetWsLoginArgs(
  credentials: BitgetCredentials,
  timestampSec: number,
): [{ apiKey: string; passphrase: string; timestamp: string; sign: string }] {
  const ts = String(Math.floor(timestampSec));
  const prehash = `${ts}GET/user/verify`;
  const sign = createHmac('sha256', credentials.apiSecret).update(prehash).digest('base64');
  return [{
    apiKey: credentials.apiKey,
    passphrase: credentials.passphrase,
    timestamp: ts,
    sign,
  }];
}

export interface BitgetPrivateStreamOptions {
  credentials: () => BitgetCredentials | null;
  orderPrefix?: string;
  onOrderReport: (report: VenueOrderReport) => void;
  onState?: (connected: boolean, reason?: string | null) => void;
  wsFactory?: WebSocketFactory;
  now?: () => number;
  monoNow?: () => number;
  wsUrl?: string;
  log?: (line: string) => void;
}

function parseBitgetWsFee(row: Record<string, unknown>): string | null {
  if (Array.isArray(row.feeDetail) && row.feeDetail.length > 0) {
    let total = 0;
    let seen = false;
    for (const item of row.feeDetail) {
      if (!isRecord(item)) continue;
      if (item.feeCoin !== undefined && String(item.feeCoin).toUpperCase() !== 'USDT') continue;
      const cost = parseFeeCost(item.fee ?? item.totalFee, true);
      if (cost !== null) {
        const n = Number(cost);
        if (Number.isFinite(n)) {
          total += n;
          seen = true;
        }
      }
    }
    if (seen) return total.toFixed(8).replace(/\.?0+$/, '') || '0';
  }
  return parseFeeCost(row.fillFee ?? row.fee, true);
}

export class BitgetPrivateStream implements CatchVenuePrivateStream {
  readonly venue = 'bitget' as const;
  private readonly credentials: () => BitgetCredentials | null;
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
  private loggedIn = false;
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

  constructor(options: BitgetPrivateStreamOptions) {
    this.credentials = options.credentials;
    this.orderPrefix = options.orderPrefix ?? BITGET_ORDER_PREFIX;
    this.onOrderReport = options.onOrderReport;
    this.onState = options.onState;
    this.wsFactory = options.wsFactory ?? (url => createLowLatencyWs(url) as unknown as WsLike);
    this.now = options.now ?? Date.now;
    this.monoNow = options.monoNow ?? (() => performance.now());
    this.wsUrl = options.wsUrl ?? BITGET_PRIVATE_WS_URL;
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
    return this.active && this.connected && this.loggedIn;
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
    if (!isRecord(raw.arg) || raw.arg.channel !== 'orders' || !Array.isArray(raw.data)) return false;

    const nowMs = this.now();
    this.lastMessageAt = nowMs;
    let emitted = false;

    for (const item of raw.data) {
      if (!isRecord(item)) continue;
      const clientOrderId = typeof item.clOrdId === 'string' ? item.clOrdId : typeof item.clientOid === 'string' ? item.clientOid : '';
      if (!clientOrderId.startsWith(this.orderPrefix)) continue;

      const instId = typeof item.instId === 'string' ? item.instId.trim().toUpperCase() : '';
      const resolved = cexWickBitgetSymbolOf(instId);
      if (!resolved) continue;

      try {
        const orderId = identifier(item.ordId ?? item.orderId, 'Bitget 订单号');
        const side = item.side === 'buy' || item.side === 'sell' ? item.side : null;
        if (!side) continue;
        const quantity = parseDecimalFlexible(item.sz ?? item.size, '委托数量', 'positive');
        const filledQuantity = parseDecimalFlexible(item.accBaseVolume ?? item.baseVolume ?? '0', '累计成交', 'nonnegative');
        if (cmp(filledQuantity, quantity) > 0) continue;
        const rawStatus = typeof item.status === 'string' ? item.status : typeof item.state === 'string' ? item.state : '';
        const mapped = WS_ORDER_STATES[rawStatus];
        if (!mapped) continue;
        const status: VenueOrderStatus = mapped !== 'filled' && mapped !== 'canceled'
          ? (isZero(filledQuantity) ? 'new' : 'partially-filled')
          : mapped;
        if (status === 'filled' && cmp(filledQuantity, quantity) !== 0) continue;

        const price = item.px !== undefined && item.px !== null && item.px !== '' && item.px !== '0'
          ? parseDecimalFlexible(item.px, '委托限价', 'nonnegative')
          : null;
        const avgRaw = item.priceAvg ?? item.fillPx;
        const averagePrice = !isZero(filledQuantity) && avgRaw !== undefined && avgRaw !== null && avgRaw !== '' && avgRaw !== '0'
          ? parseDecimalFlexible(avgRaw, '成交均价', 'nonnegative')
          : null;
        const lastFilledQuantity = item.fillSz !== undefined && item.fillSz !== null && item.fillSz !== '' && item.fillSz !== '0'
          ? parseDecimalFlexible(item.fillSz, '单次成交量', 'positive')
          : undefined;
        const lastFilledPrice = item.fillPx !== undefined && item.fillPx !== null && item.fillPx !== '' && item.fillPx !== '0'
          ? parseDecimalFlexible(item.fillPx, '单次成交价', 'positive')
          : undefined;
        const updateTime = optionalMillis(item.uTime ?? item.cTime, '更新时间') ?? nowMs;
        const tradeTime = optionalMillis(item.fillTime ?? item.uTime, '成交时间') ?? undefined;
        const feeUsd = parseBitgetWsFee(item);

        const report: VenueOrderReport = {
          venue: 'bitget',
          clientOrderId,
          orderId,
          symbol: resolved.symbol,
          side,
          positionSide: 'BOTH',
          price: price && !isZero(price) ? price : null,
          quantity,
          filledQuantity,
          averagePrice: averagePrice && !isZero(averagePrice) ? averagePrice : null,
          status,
          updateTime,
          fillPriceAt: updateTime,
          ...(lastFilledQuantity ? { lastFilledQuantity } : {}),
          ...(lastFilledPrice ? { lastFilledPrice } : {}),
          ...(tradeTime ? { tradeTime } : {}),
          ...(feeUsd !== null ? { feeUsd } : {}),
        };
        emitted = true;
        try { this.onOrderReport(report); } catch { /* isolate stream listener */ }
      } catch (err) {
        this.log?.(`Bitget 私有订单推送解析跳过：${scrubVenueText(err instanceof Error ? err.message : '未知')}`);
      }
    }

    return emitted;
  }

  private openSocket(gen: number, signal: AbortSignal): void {
    if (!this.active || gen !== this.generation || signal.aborted) return;
    let creds: BitgetCredentials | null = null;
    try { creds = this.credentials(); } catch { creds = null; }
    if (!creds || !bitgetCredentialsValid(creds)) {
      this.lastError = 'Bitget 凭据不可用';
      this.onState?.(false, this.lastError);
      this.scheduleRetry(gen, signal);
      return;
    }
    const { apiKey, apiSecret, passphrase } = creds;
    const currentCredentials = (): BitgetCredentials | null => {
      const current = this.credentials();
      return current && current.apiKey === apiKey && current.apiSecret === apiSecret && current.passphrase === passphrase
        ? current : null;
    };

    let ws: WsLike;
    try {
      ws = this.wsFactory(this.wsUrl);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Bitget 私有 WS 创建失败';
      this.onState?.(false, this.lastError);
      this.scheduleRetry(gen, signal);
      return;
    }
    this.socket = ws;
    let closed = false;
    let opened = false;
    this.loggedIn = false;
    this.openedAtMono = null;
    this.lastInboundMono = null;
    this.lastKeepaliveSentMono = null;
    this.answeredHeartbeat = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (this.socket === ws) this.socket = null;
      this.connected = false;
      this.loggedIn = false;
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
      this.connected = true;
      const mNow = this.monoNow();
      this.openedAtMono = mNow;
      this.lastInboundMono = mNow;
      this.lastKeepaliveSentMono = mNow;
      this.lastError = null;
      try {
        const timestampSec = this.now() / 1000;
        const current = currentCredentials();
        if (!current) {
          failAndRetry('Bitget 私有 WS 登录前凭据已失效或变更');
          return;
        }
        ws.send?.(JSON.stringify({
          op: 'login',
          args: bitgetWsLoginArgs(current, timestampSec),
        }));
      } catch {
        failAndRetry('Bitget 私有 WS 登录请求发送失败');
      }
    });

    ws.addEventListener('message', (event: unknown) => {
      if (closed || gen !== this.generation) return;
      const text = decodeWsText((event as { data?: unknown })?.data);
      if (text === null) return;
      this.lastInboundMono = this.monoNow();
      if (text === 'pong') {
        this.answeredHeartbeat = true;
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      if (isRecord(parsed)) {
        if (parsed.event === 'login') {
          if (!opened || this.socket !== ws || this.loggedIn) return;
          if (parsed.code === 0 || parsed.code === '0') {
            try {
              if (!currentCredentials()) {
                failAndRetry('Bitget 私有 WS 订阅前凭据已失效或变更');
                return;
              }
              ws.send?.(JSON.stringify({
                op: 'subscribe',
                args: [{ instType: BITGET_PRODUCT_TYPE, channel: 'orders', instId: 'default' }],
              }));
              this.loggedIn = true;
              this.onState?.(true, null);
            } catch {
              failAndRetry('Bitget 私有 WS 订阅 orders 失败');
            }
          } else {
            const msg = scrubVenueText(parsed.msg ?? parsed.code ?? 'login_failed', 80);
            failAndRetry(`Bitget 私有 WS 登录失败：${msg}`);
          }
          return;
        }
        if (parsed.event === 'error') {
          const msg = scrubVenueText(parsed.msg ?? parsed.code ?? 'ws_error', 80);
          failAndRetry(`Bitget 私有 WS 错误：${msg}`);
          return;
        }
        if (parsed.event === 'subscribe' || parsed.event === 'unsubscribe') return;
      }
      this.ingestPayload(parsed);
    });

    ws.addEventListener('error', () => {
      if (closed || gen !== this.generation) return;
      this.lastError = 'Bitget 私有 WS 连接出错';
    });

    ws.addEventListener('close', () => {
      signal.removeEventListener('abort', onAbort);
      const wasActive = !closed && this.active && gen === this.generation && !signal.aborted;
      const stable = opened && this.openedAtMono !== null && this.monoNow() - this.openedAtMono >= STABLE_RESET_MS;
      cleanup();
      if (wasActive) {
        this.attempt = stable ? 0 : this.attempt + 1;
        this.lastError = 'Bitget 私有 WS 断开';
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
      this.log?.('Bitget 私有推送达到 23h50m 例行重连');
      this.reconnectCount++;
      this.closeSocket();
      this.attempt = 0;
      if (this.stopCtrl) this.openSocket(this.generation, this.stopCtrl.signal);
      return;
    }
    if (this.answeredHeartbeat && this.lastInboundMono !== null && mNow - this.lastInboundMono >= SILENT_RECONNECT_MS) {
      this.log?.('Bitget 私有推送心跳无应答，触发重连');
      this.lastError = 'Bitget 私有 WS 心跳超时';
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
          this.socket.send('ping');
        } catch {
          this.lastError = 'Bitget 私有 WS 保活发送失败';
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
    this.loggedIn = false;
  }
}
