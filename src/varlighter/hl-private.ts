// 泛化的 Hyperliquid 私有账户流（orderUpdates + userFills）、断线原号 REST 有界对账与 ADL 被动减仓同步只减规划器（docs/dexspread.md §66.5 M2）。
// 覆盖三大永续盘：HIP-3 `entropy` (`io:*`)、`xyz` (`xyz:*`) 与 Hyperliquid 主盘永续 `hl`（无前缀如 `BTC`）。
// 严格遵守 L039 / L054 / L084 / L091 / L092 / L093 / L205 / L206 / L207 / L212 / L234：
// - 长生命周期中止信号组合一律使用 anySignal（L206），零 AbortSignal.any；
// - 错误文案、状态快照与日志全文脱敏，绝不泄露地址明文或凭据（L207）；
// - userFillsByTime 分页满页（>= 2000）按窗口有界二分且严格标记 complete / truncated（L093），未读全绝不当作零成交；
// - 刚结清本单在 openOrders 列表短时滞留按全字段（cloid/oid/coin/side/origSz/limitPx/<=10s）严格识别（L234）；
// - ADL / 系统被动减仓事件排除本机已知 cloid（L205），按三档保护限价（12/25/50 bps 冲击限）规划对侧腿 reduceOnly IOC（L084）。
import { anySignal } from '../any-signal.mjs';
import { redactClientAddresses, redactDiagnostic } from '../redact-diagnostic.ts';
import { ExchangeResponseError, readJsonResponse } from '../vendor/response.mjs';
import { ENTROPY_ENDPOINTS, type Connect, type DepthSnapshot, type FetchLike, type SocketLike } from './feeds.ts';
import {
  MAKER_CLIENT_ID_MAX,
  MAKER_CLIENT_ID_MIN,
  parseHyperliquidCoin,
  type CanonicalMakerSlowVenue,
  type MakerSide,
} from './maker-types.ts';
import type { MarketSpec } from './model.ts';
import { ALO_REJECT_TEXT } from './orders.ts';
import { floorTo, roundTo } from './plan.ts';

const PING_MS = 20_000;
const SILENCE_MS = 50_000;
const CONNECT_TIMEOUT_MS = 15_000;
const SUBSCRIBE_TIMEOUT_MS = 15_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const SEEN_TID_LIMIT = 4_096;
const INFO_MAX_BYTES = 4 * 1024 * 1024;
export const HL_FILL_PAGE_LIMIT = 2_000;
export const HL_MAX_FILL_PAGES = 6;
export const HL_STALE_SETTLED_OPEN_WINDOW_MS = 10_000;
const MIN_SPLIT_WINDOW_MS = 1_000;
const QTY_EPS = 1e-12;

const roundNear = (val: number, decimals: number): number => {
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  return Math.round((val + Number.EPSILON) * factor) / factor;
};

const CLOID_RE = /^0x[0-9a-f]{32}$/i;
const TERMINAL_CANCELED_RE = /^(?:canceled|[A-Za-z]+Canceled|scheduledCancel)$/;
const TERMINAL_DONE_RE = /^(?:filled|canceled|rejected|scheduledCancel|[A-Za-z]+(?:Canceled|Rejected))$/;
const ADL_DIR_RE = /auto[-\s]*deleverag|^adl\b|liquidat|backstop|system\s*reduce/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const scrubHlPrivate = (text: string): string =>
  redactClientAddresses(redactDiagnostic(text))
    .replace(/0x[0-9a-fA-F]{8,}/g, '0x…')
    .replace(/[0-9a-fA-F]{24,}/g, '…')
    .replace(/\d{5,}/g, '…')
    .slice(0, 160);

const numberOf = (value: unknown): number | null => {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(num) ? num : null;
};

const normalizeCloid = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return CLOID_RE.test(trimmed) ? trimmed : null;
};

/** 解析 maker 专属区间 [MAKER_CLIENT_ID_MIN, MAKER_CLIENT_ID_MAX] 的 cloid 还原出 clientId；非本模块 cloid 返回 null。 */
export function parseMakerCloid(cloid: string | null | undefined): number | null {
  const norm = normalizeCloid(cloid);
  if (!norm) return null;
  try {
    const big = BigInt(norm);
    if (big < BigInt(MAKER_CLIENT_ID_MIN) || big > BigInt(MAKER_CLIENT_ID_MAX)) return null;
    return Number(big);
  } catch {
    return null;
  }
}

/** 识别本平台任一执行器（live / scalp / order-bench / maker / double-maker，clientId ∈ [1, 2^48 - 1]）生成的自编号 cloid（L205）。 */
function isLocalPlatformCloid(cloid: string | null | undefined): boolean {
  const norm = normalizeCloid(cloid);
  if (!norm) return false;
  try {
    const big = BigInt(norm);
    return big >= 1n && big <= 0xffff_ffff_ffffn;
  } catch {
    return false;
  }
}

export interface HlOrderUpdateEvent {
  oid: number | null;
  cloid: string | null;
  coin: string;
  slowVenue: CanonicalMakerSlowVenue;
  dex: 'io' | 'xyz' | null;
  symbol: string;
  side: MakerSide;
  limitPx: number;
  origSz: number;
  remainingSz: number;
  filledSz: number;
  reduceOnly: boolean;
  status: string;
  working: boolean;
  terminalDone: boolean;
  terminalCanceled: boolean;
  aloRejected: boolean;
  placedAt: number | null;
  statusAt: number | null;
  receivedAt: number;
}

export interface HlUserFillEvent {
  tid: number;
  oid: number | null;
  cloid: string | null;
  coin: string;
  slowVenue: CanonicalMakerSlowVenue;
  dex: 'io' | 'xyz' | null;
  symbol: string;
  /** B = buy, A = sell，统一转换为 buy / sell。 */
  side: MakerSide;
  px: number;
  sz: number;
  time: number;
  dir: string | null;
  startPosition: number | null;
  crossed: boolean;
  feeUsd: number;
  feeToken: string;
  closedPnl: number | null;
  isSnapshot: boolean;
  isAdl: boolean;
  adlReducedQty: number;
  receivedAt: number;
}

export interface HlOpenOrderEntry {
  oid: number | null;
  cloid: string | null;
  coin: string;
  slowVenue: CanonicalMakerSlowVenue;
  dex: 'io' | 'xyz' | null;
  symbol: string;
  side: MakerSide;
  limitPx: number;
  origSz: number;
  remainingSz: number;
  reduceOnly: boolean;
  tif: string | null;
  timestamp: number | null;
}

export interface HlAdlClassification {
  isAdl: boolean;
  reducedQty: number;
  reason: string | null;
}

/**
 * 识别 Hyperliquid `userFills` 中的 ADL（自动减仓）或系统被动强平减仓成交（排除本机发起的已知 cloid 委托，L205）：
 * - Hyperliquid 原生 ADL 成交携带 `dir: "Auto-Deleveraging"`（或系统强平 `Liquidated ...` / `liquidation` 对象 / 显式 `adl: true`），且无用户下单 `cloid`；
 * - 若携带 `startPosition`，校验成交方向确实在削减原持仓（原空仓 `startPosition < 0` 对应被动买入 `'buy'`，原多仓 `startPosition > 0` 对应被动卖出 `'sell'`），且被动削减量不超过 `|startPosition|`。
 */
export function classifyHyperliquidAdlFill(
  raw: Record<string, unknown>,
  opts?: {
    side: MakerSide;
    sz: number;
    cloid: string | null;
    startPosition: number | null;
    knownOwnCloids?: ReadonlySet<string>;
  },
): HlAdlClassification {
  const side = opts?.side ?? (raw.side === 'B' ? 'buy' : 'sell');
  const sz = opts?.sz ?? (numberOf(raw.sz) ?? 0);
  if (!(sz > 0)) return { isAdl: false, reducedQty: 0, reason: null };
  const cloid = opts?.cloid !== undefined ? opts.cloid : normalizeCloid(raw.cloid);
  if (cloid && (opts?.knownOwnCloids?.has(cloid) || parseMakerCloid(cloid) !== null || isLocalPlatformCloid(cloid))) {
    return { isAdl: false, reducedQty: 0, reason: null };
  }
  const dir = typeof raw.dir === 'string' ? raw.dir.trim() : '';
  const explicitFlag = raw.adl === true || raw.isAdl === true;
  const hasLiqObj = isRecord(raw.liquidation);
  const dirMatched = dir !== '' && ADL_DIR_RE.test(dir);
  if (!explicitFlag && !dirMatched && !(hasLiqObj && cloid === null)) {
    return { isAdl: false, reducedQty: 0, reason: null };
  }
  const startPos = opts?.startPosition !== undefined ? opts.startPosition : numberOf(raw.startPosition);
  if (startPos !== null) {
    if (Math.abs(startPos) <= QTY_EPS) return { isAdl: false, reducedQty: 0, reason: null };
    const reducesShort = startPos < 0 && side === 'buy';
    const reducesLong = startPos > 0 && side === 'sell';
    if (!reducesShort && !reducesLong) return { isAdl: false, reducedQty: 0, reason: null };
    const reducedQty = Math.min(sz, Math.abs(startPos));
    return {
      isAdl: reducedQty > QTY_EPS,
      reducedQty,
      reason: dirMatched ? scrubHlPrivate(dir) : explicitFlag ? 'ADL' : 'Liquidation/Backstop',
    };
  }
  return {
    isAdl: true,
    reducedQty: sz,
    reason: dirMatched ? scrubHlPrivate(dir) : explicitFlag ? 'ADL' : 'Liquidation/Backstop',
  };
}

export function parseHlOrderUpdateItem(raw: unknown, receivedAt: number): HlOrderUpdateEvent | null {
  if (!isRecord(raw)) return null;
  const inner = isRecord(raw.order) ? raw.order : null;
  if (!inner) return null;
  const parsedCoin = parseHyperliquidCoin(inner.coin);
  if (!parsedCoin) return null;
  if (inner.side !== 'B' && inner.side !== 'A') return null;
  const side: MakerSide = inner.side === 'B' ? 'buy' : 'sell';
  const limitPx = numberOf(inner.limitPx);
  const origSz = numberOf(inner.origSz ?? inner.sz);
  const remainingSz = numberOf(inner.sz);
  if (limitPx === null || !(limitPx > 0) || origSz === null || !(origSz > 0) || remainingSz === null || remainingSz < 0 || remainingSz > origSz + 1e-9) {
    return null;
  }
  const status = typeof raw.status === 'string' ? raw.status.trim() : '';
  if (!status) return null;
  const terminalCanceled = TERMINAL_CANCELED_RE.test(status);
  const terminalDone = TERMINAL_DONE_RE.test(status);
  const aloRejected = /alo|postOnly|post\s*only/i.test(status) || ALO_REJECT_TEXT.test(status);
  const placedAt = numberOf(inner.timestamp);
  const statusAt = numberOf(raw.statusTimestamp);
  return {
    oid: numberOf(inner.oid),
    cloid: normalizeCloid(inner.cloid),
    coin: parsedCoin.coin,
    slowVenue: parsedCoin.slowVenue,
    dex: parsedCoin.dex,
    symbol: parsedCoin.symbol,
    side,
    limitPx,
    origSz,
    remainingSz: Math.min(origSz, remainingSz),
    filledSz: Math.max(0, origSz - Math.min(origSz, remainingSz)),
    reduceOnly: inner.reduceOnly === true,
    status,
    working: !terminalDone,
    terminalDone,
    terminalCanceled,
    aloRejected,
    placedAt: placedAt !== null && placedAt > 0 ? placedAt : null,
    statusAt: statusAt !== null && statusAt > 0 ? statusAt : null,
    receivedAt,
  };
}

export function parseHlUserFillItem(
  raw: unknown,
  receivedAt: number,
  opts?: { isSnapshot?: boolean; knownOwnCloids?: ReadonlySet<string> },
): HlUserFillEvent | null {
  if (!isRecord(raw)) return null;
  const parsedCoin = parseHyperliquidCoin(raw.coin);
  if (!parsedCoin) return null;
  const tid = numberOf(raw.tid);
  const px = numberOf(raw.px);
  const sz = numberOf(raw.sz);
  const time = numberOf(raw.time);
  if (
    tid === null || !Number.isSafeInteger(tid) || tid < 0
    || px === null || !(px > 0)
    || sz === null || !(sz > 0)
    || time === null || !Number.isSafeInteger(time) || time <= 0
    || (raw.side !== 'B' && raw.side !== 'A')
  ) {
    return null;
  }
  const side: MakerSide = raw.side === 'B' ? 'buy' : 'sell';
  const cloid = normalizeCloid(raw.cloid);
  const startPosition = numberOf(raw.startPosition);
  const adl = classifyHyperliquidAdlFill(raw, {
    side,
    sz,
    cloid,
    startPosition,
    knownOwnCloids: opts?.knownOwnCloids,
  });
  const feeUsd = numberOf(raw.fee) ?? 0;
  const closedPnl = numberOf(raw.closedPnl);
  return {
    tid,
    oid: numberOf(raw.oid),
    cloid,
    coin: parsedCoin.coin,
    slowVenue: parsedCoin.slowVenue,
    dex: parsedCoin.dex,
    symbol: parsedCoin.symbol,
    side,
    px,
    sz,
    time,
    dir: typeof raw.dir === 'string' ? raw.dir : null,
    startPosition,
    crossed: raw.crossed === true,
    feeUsd,
    feeToken: typeof raw.feeToken === 'string' && raw.feeToken.trim() ? raw.feeToken.trim() : 'USDC',
    closedPnl,
    isSnapshot: Boolean(opts?.isSnapshot),
    isAdl: adl.isAdl,
    adlReducedQty: adl.reducedQty,
    receivedAt,
  };
}

export interface HyperliquidPrivateStatus {
  connected: boolean;
  subscribedOrders: boolean;
  subscribedFills: boolean;
  connectedAt: number | null;
  lastMessageAt: number | null;
  reconnects: number;
  orderEvents: number;
  fillEvents: number;
  adlEvents: number;
  backfills: number;
  lastError: string | null;
}

export interface HyperliquidPrivateOptions {
  /** Hyperliquid 交易账户 0x 地址（主账户或子账户地址；内部仅保留小写引用，绝不写入公开状态或错误日志）。 */
  user: string;
  connect: Connect;
  fetchImpl?: FetchLike;
  now?: () => number;
  monoNow?: () => number;
  url?: string;
  infoUrl?: string;
  /** 需要巡检 openOrders / clearinghouseState 的子盘集合（null 代表 HL 主盘，'io' 代表 entropy，'xyz' 代表 xyz）。 */
  dexes?: readonly ('io' | 'xyz' | null)[];
  knownOwnCloids?: () => ReadonlySet<string>;
  onOrderUpdate?: (event: HlOrderUpdateEvent) => void;
  onUserFill?: (event: HlUserFillEvent) => void;
  onAdlFill?: (event: HlUserFillEvent) => void;
  /** 每次 WS 重连订阅就绪（尤其是断线重连后）触发上层执行有界 REST 回补对账。 */
  onReconnected?: (info: { reconnectCount: number; disconnectedSince: number | null; at: number }) => void;
  log?: (line: string) => void;
}

export class HyperliquidPrivateStream {
  private socket: SocketLike | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private attempt = 0;
  private connectingMono: number | null = null;
  private subscribeReqMono: number | null = null;
  private lastPingMono: number | null = null;
  private lastMessageMono: number | null = null;
  private disconnectedWallAt: number | null = null;
  private hasEverSubscribed = false;
  private readonly seenTids = new Set<number>();
  private readonly seenTidOrder: number[] = [];
  private readonly userLower: string;
  private readonly state: HyperliquidPrivateStatus = {
    connected: false,
    subscribedOrders: false,
    subscribedFills: false,
    connectedAt: null,
    lastMessageAt: null,
    reconnects: 0,
    orderEvents: 0,
    fillEvents: 0,
    adlEvents: 0,
    backfills: 0,
    lastError: null,
  };

  private readonly options: HyperliquidPrivateOptions;
  constructor(options: HyperliquidPrivateOptions) {
    if (typeof options.user !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(options.user.trim())) {
      throw new Error('Hyperliquid 私有流账户地址格式无效');
    }
    this.options = options;
    this.userLower = options.user.trim().toLowerCase();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private mono(): number {
    if (this.options.monoNow) return this.options.monoNow();
    if (this.options.now && this.options.now !== Date.now) return this.options.now();
    return performance.now();
  }

  isSubscribed(): boolean {
    return !this.closed && this.state.connected && this.state.subscribedOrders && this.state.subscribedFills;
  }

  status(): HyperliquidPrivateStatus {
    return { ...this.state };
  }

  hasSeenTid(tid: number): boolean {
    return this.seenTids.has(tid);
  }

  rememberTid(tid: number): boolean {
    if (this.seenTids.has(tid)) return false;
    this.seenTids.add(tid);
    this.seenTidOrder.push(tid);
    while (this.seenTidOrder.length > SEEN_TID_LIMIT) {
      const oldest = this.seenTidOrder.shift();
      if (oldest !== undefined) this.seenTids.delete(oldest);
    }
    return true;
  }

  noteBackfill(): void {
    this.state.backfills++;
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
    const mono = this.mono();
    this.connectingMono = mono;
    this.state.subscribedOrders = false;
    this.state.subscribedFills = false;

    socket.onopen = () => {
      if (this.socket !== socket || this.closed) return;
      const wall = this.now();
      const m = this.mono();
      this.state.connected = true;
      this.state.connectedAt = wall;
      this.state.lastMessageAt = wall;
      this.lastMessageMono = m;
      this.lastPingMono = m;
      this.subscribeReqMono = m;
      this.attempt = 0;
      this.send({ method: 'subscribe', subscription: { type: 'orderUpdates', user: this.userLower } });
      this.send({ method: 'subscribe', subscription: { type: 'userFills', user: this.userLower, aggregateByTime: false } });
    };

    socket.onmessage = event => {
      if (this.socket !== socket || this.closed) return;
      try {
        this.receive(event.data);
      } catch (error) {
        this.state.lastError = scrubHlPrivate(error instanceof Error ? error.message : String(error));
      }
    };

    socket.onerror = event => {
      if (this.socket !== socket || this.closed) return;
      const raw = isRecord(event) && typeof event.message === 'string' ? event.message : 'Hyperliquid 私有流错误';
      this.state.lastError = scrubHlPrivate(raw);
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

  private send(payload: unknown): void {
    if (this.socket?.readyState !== 1) return;
    try {
      this.socket.send(JSON.stringify(payload));
    } catch (error) {
      this.drop(`WS 发送异常：${scrubHlPrivate(error instanceof Error ? error.message : String(error))}`);
    }
  }

  private markSubscriptionReady(channel: 'orders' | 'fills'): void {
    const wasReady = this.isSubscribed();
    if (channel === 'orders') this.state.subscribedOrders = true;
    else this.state.subscribedFills = true;
    if (!wasReady && this.isSubscribed()) {
      this.subscribeReqMono = null;
      const at = this.now();
      const wasReconnect = this.hasEverSubscribed || this.state.reconnects > 0;
      this.hasEverSubscribed = true;
      const gapSince = this.disconnectedWallAt;
      this.disconnectedWallAt = null;
      if (wasReconnect && this.options.onReconnected) {
        try {
          this.options.onReconnected({ reconnectCount: this.state.reconnects, disconnectedSince: gapSince, at });
        } catch (error) {
          this.state.lastError = scrubHlPrivate(error instanceof Error ? error.message : String(error));
        }
      }
    }
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string') return;
    const at = this.now();
    this.state.lastMessageAt = at;
    this.lastMessageMono = this.mono();
    const parsed = JSON.parse(data) as unknown;
    if (!isRecord(parsed)) return;
    const channel = parsed.channel;
    if (channel === 'pong') return;
    if (channel === 'error') {
      const msg = typeof parsed.data === 'string' ? parsed.data : JSON.stringify(parsed.data ?? '');
      this.state.lastError = scrubHlPrivate(msg);
      return;
    }
    if (channel === 'subscriptionResponse') {
      const body = isRecord(parsed.data) ? parsed.data : null;
      const sub = body && isRecord(body.subscription) ? body.subscription : null;
      if (sub?.type === 'orderUpdates') this.markSubscriptionReady('orders');
      else if (sub?.type === 'userFills') this.markSubscriptionReady('fills');
      return;
    }
    if (channel === 'orderUpdates') {
      if (!this.state.subscribedOrders) this.markSubscriptionReady('orders');
      const items = Array.isArray(parsed.data) ? parsed.data : [];
      for (const rawItem of items) {
        const ev = parseHlOrderUpdateItem(rawItem, at);
        if (!ev) continue;
        this.state.orderEvents++;
        this.options.onOrderUpdate?.(ev);
      }
      return;
    }
    if (channel === 'userFills') {
      if (!this.state.subscribedFills) this.markSubscriptionReady('fills');
      const payload = parsed.data;
      let isSnapshot = false;
      let list: unknown[] = [];
      if (Array.isArray(payload)) {
        list = payload;
      } else if (isRecord(payload)) {
        if (typeof payload.user === 'string' && payload.user.trim().toLowerCase() !== this.userLower) return;
        isSnapshot = payload.isSnapshot === true;
        if (Array.isArray(payload.fills)) list = payload.fills;
      }
      const knownOwnCloids = this.options.knownOwnCloids?.();
      for (const rawFill of list) {
        const fill = parseHlUserFillItem(rawFill, at, { isSnapshot, knownOwnCloids });
        if (!fill) continue;
        if (!this.rememberTid(fill.tid)) continue;
        this.state.fillEvents++;
        this.options.onUserFill?.(fill);
        // 首次连接快照中的历史旧成交不当成实时新 ADL 触发减仓，仅实时流或断线期间窗口回补的未处理新 ADL 触发。
        if (fill.isAdl && !isSnapshot) {
          this.state.adlEvents++;
          this.options.onAdlFill?.(fill);
        }
      }
    }
  }

  private tick(): void {
    if (this.closed) return;
    const mono = this.mono();
    if (!this.state.connected && this.socket && this.connectingMono !== null) {
      if (mono < this.connectingMono) this.connectingMono = mono;
      else if (mono - this.connectingMono > CONNECT_TIMEOUT_MS) {
        this.drop('连接超时');
        return;
      }
    }
    if (this.state.connected && !this.isSubscribed() && this.subscribeReqMono !== null) {
      if (mono < this.subscribeReqMono) this.subscribeReqMono = mono;
      else if (mono - this.subscribeReqMono > SUBSCRIBE_TIMEOUT_MS) {
        this.drop('私有频道订阅确认超时');
        return;
      }
    }
    if (this.state.connected && this.lastMessageMono !== null) {
      if (mono < this.lastMessageMono) this.lastMessageMono = mono;
      else if (mono - this.lastMessageMono > SILENCE_MS) {
        this.drop('私有流静默超时');
        return;
      }
    }
    if (this.state.connected) {
      if (this.lastPingMono !== null && mono < this.lastPingMono) this.lastPingMono = mono;
      if (this.lastPingMono === null || mono - this.lastPingMono >= PING_MS) {
        this.lastPingMono = mono;
        this.send({ method: 'ping' });
      }
    }
  }

  private drop(reason: string | null): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    const wasConnected = this.state.connected;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try { socket.close(); } catch { /* 已关闭 */ }
    }
    this.state.connected = false;
    this.state.subscribedOrders = false;
    this.state.subscribedFills = false;
    this.connectingMono = null;
    this.subscribeReqMono = null;
    this.lastPingMono = null;
    this.lastMessageMono = null;
    if (wasConnected && this.disconnectedWallAt === null) {
      this.disconnectedWallAt = this.now();
    }
    if (reason !== null) {
      this.state.lastError = scrubHlPrivate(reason);
      this.state.reconnects++;
      if (!this.closed) this.scheduleReconnect();
    }
  }

  private failConnect(error: unknown): void {
    this.state.lastError = scrubHlPrivate(error instanceof Error ? error.message : String(error));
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

// ---- 有界 REST 回补对账（L039 / L091 / L093 / L212 / L234） ----

async function postInfoJson(
  fetchImpl: FetchLike,
  infoUrl: string,
  body: Record<string, unknown>,
  parentSignal?: AbortSignal,
  timeoutMs = 8_000,
): Promise<{ status: number; body: unknown }> {
  // L206：长生命周期信号与单次请求超时一律经 anySignal 组合，绝不使用 AbortSignal.any。
  const signal = anySignal(parentSignal ? [parentSignal] : [], timeoutMs);
  const response = await fetchImpl(infoUrl, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  try {
    const parsed = await readJsonResponse(response, { maxBytes: INFO_MAX_BYTES, signal });
    return { status: response.status, body: parsed };
  } catch (error) {
    if (error instanceof ExchangeResponseError) {
      if (error.code === 'invalid_data') return { status: response.status, body: null };
      if (error.code === 'response_limit') throw new Error('Hyperliquid info 响应过大');
    }
    throw error;
  }
}

export interface HlOpenOrdersResult {
  orders: HlOpenOrderEntry[];
  complete: boolean;
  error: string | null;
}

/**
 * 读取指定账户在目标子盘（null=HL 主盘，'io'=Entropy，'xyz'=XYZ）的活动挂单列表（frontendOpenOrders / openOrders）。
 * 遵守 L093：任一子盘请求失败或出现无法解析的同盘候选行时显式标记 `complete: false`，绝不静默当成“无挂单”。
 */
export async function fetchHyperliquidOpenOrders(opts: {
  fetchImpl: FetchLike;
  user: string;
  dexes?: readonly ('io' | 'xyz' | null)[];
  infoUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<HlOpenOrdersResult> {
  const infoUrl = opts.infoUrl ?? ENTROPY_ENDPOINTS.info;
  const dexes = opts.dexes ?? [null, 'io', 'xyz'];
  const orders: HlOpenOrderEntry[] = [];
  let complete = true;
  let firstError: string | null = null;

  for (const dex of dexes) {
    try {
      const reqBody: Record<string, unknown> = {
        type: 'frontendOpenOrders',
        user: opts.user.trim().toLowerCase(),
        ...(dex ? { dex } : {}),
      };
      const { status, body } = await postInfoJson(opts.fetchImpl, infoUrl, reqBody, opts.signal, opts.timeoutMs);
      if (status !== 200 || !Array.isArray(body)) {
        complete = false;
        firstError ??= `读取挂单列表失败（HTTP ${status}）`;
        continue;
      }
      for (const raw of body) {
        if (!isRecord(raw)) {
          complete = false;
          firstError ??= '挂单列表包含格式无效行';
          continue;
        }
        const parsedCoin = parseHyperliquidCoin(raw.coin);
        if (!parsedCoin) continue;
        const side: MakerSide | null = raw.side === 'B' ? 'buy' : raw.side === 'A' ? 'sell' : null;
        const limitPx = numberOf(raw.limitPx);
        const remainingSz = numberOf(raw.sz);
        const origSz = numberOf(raw.origSz ?? raw.sz);
        if (!side || limitPx === null || !(limitPx > 0) || remainingSz === null || remainingSz < 0 || origSz === null || !(origSz > 0)) {
          complete = false;
          firstError ??= '挂单候选行缺少价格或数量';
          continue;
        }
        orders.push({
          oid: numberOf(raw.oid),
          cloid: normalizeCloid(raw.cloid),
          coin: parsedCoin.coin,
          slowVenue: parsedCoin.slowVenue,
          dex: parsedCoin.dex,
          symbol: parsedCoin.symbol,
          side,
          limitPx,
          origSz,
          remainingSz,
          reduceOnly: raw.reduceOnly === true,
          tif: typeof raw.tif === 'string' ? raw.tif : null,
          timestamp: numberOf(raw.timestamp),
        });
      }
    } catch (error) {
      complete = false;
      firstError ??= scrubHlPrivate(error instanceof Error ? error.message : String(error));
    }
  }
  return { orders, complete, error: firstError };
}

export interface HlUserFillsWindowResult {
  fills: HlUserFillEvent[];
  complete: boolean;
  truncated: boolean;
  pages: number;
  error: string | null;
}

/**
 * 有界读取 `[startTime, endTime]` 内的 `userFillsByTime`（L093）：
 * - 单页返回满 2,000 条时自动二分或推进时间窗口并按 `tid` 去重；
 * - 请求预算 `maxPages`（默认 6 页）耗尽仍满页、网络失败或目标盘成交行缺字段时返回 `complete: false`，绝不将残缺页当作“查无成交”。
 */
export async function fetchHyperliquidUserFillsWindow(opts: {
  fetchImpl: FetchLike;
  user: string;
  startTime: number;
  endTime: number;
  now?: number;
  maxPages?: number;
  knownOwnCloids?: ReadonlySet<string>;
  infoUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<HlUserFillsWindowResult> {
  const infoUrl = opts.infoUrl ?? ENTROPY_ENDPOINTS.info;
  const maxPages = Math.max(1, Math.min(20, opts.maxPages ?? HL_MAX_FILL_PAGES));
  const receivedAt = opts.now ?? Date.now();
  const user = opts.user.trim().toLowerCase();
  const byTid = new Map<number, HlUserFillEvent>();
  const stack: Array<{ from: number; to: number }> = [{ from: Math.max(0, Math.floor(opts.startTime)), to: Math.max(0, Math.ceil(opts.endTime)) }];
  let pages = 0;
  let complete = true;
  let truncated = false;
  let firstError: string | null = null;

  while (stack.length > 0) {
    if (pages >= maxPages) {
      complete = false;
      truncated = true;
      firstError ??= 'userFillsByTime 分页达到有界请求上限';
      break;
    }
    const win = stack.pop()!;
    if (win.from > win.to) continue;
    pages++;
    try {
      const { status, body } = await postInfoJson(
        opts.fetchImpl,
        infoUrl,
        { type: 'userFillsByTime', user, startTime: win.from, endTime: win.to, aggregateByTime: false },
        opts.signal,
        opts.timeoutMs,
      );
      if (status !== 200 || !Array.isArray(body)) {
        complete = false;
        firstError ??= `userFillsByTime 应答无效（HTTP ${status}）`;
        break;
      }
      let maxTimeInPage = win.from;
      let minTimeInPage = win.to;
      for (const raw of body) {
        if (!isRecord(raw)) {
          complete = false;
          firstError ??= 'userFillsByTime 包含非对象行';
          continue;
        }
        const coinCheck = typeof raw.coin === 'string' ? parseHyperliquidCoin(raw.coin) : null;
        if (coinCheck) {
          const parsed = parseHlUserFillItem(raw, receivedAt, { isSnapshot: false, knownOwnCloids: opts.knownOwnCloids });
          if (!parsed) {
            complete = false;
            firstError ??= 'userFillsByTime 候选永续成交行缺少编号/时间/金额';
            continue;
          }
          if (parsed.time > maxTimeInPage) maxTimeInPage = parsed.time;
          if (parsed.time < minTimeInPage) minTimeInPage = parsed.time;
          byTid.set(parsed.tid, parsed);
        } else {
          const t = numberOf(raw.time);
          if (t !== null) {
            if (t > maxTimeInPage) maxTimeInPage = t;
            if (t < minTimeInPage) minTimeInPage = t;
          }
        }
      }
      if (body.length >= HL_FILL_PAGE_LIMIT) {
        const span = win.to - win.from;
        if (span < MIN_SPLIT_WINDOW_MS) {
          complete = false;
          truncated = true;
          firstError ??= 'userFillsByTime 单毫秒窗口已满 2000 条无法继续拆分';
          continue;
        }
        // userFillsByTime 按时间升序返回前 2000 条：若有明确推进点 maxTimeInPage > win.from，从 maxTimeInPage 续读；否则二分时间窗。
        if (maxTimeInPage > win.from && maxTimeInPage < win.to) {
          stack.push({ from: maxTimeInPage, to: win.to });
        } else {
          const mid = win.from + Math.floor(span / 2);
          stack.push({ from: mid + 1, to: win.to });
          stack.push({ from: win.from, to: mid });
        }
      }
    } catch (error) {
      complete = false;
      firstError ??= scrubHlPrivate(error instanceof Error ? error.message : String(error));
      break;
    }
  }

  const fills = [...byTid.values()].sort((a, b) => (a.time !== b.time ? a.time - b.time : a.tid - b.tid));
  return { fills, complete, truncated, pages, error: firstError };
}

export interface HlClearinghousePositions {
  at: number;
  /** 按规范化 coin（`io:NVDA` / `xyz:NVDA` / `BTC`）记录带符号持仓数量（多正空负）；查询成功但无该仓位时为 0。 */
  byCoin: Map<string, number>;
  accountValueUsd: number | null;
}

/**
 * 读取 Hyperliquid 最新账户实仓快照（L054 / L091：必须在异步历史查单完成之后现读，不得复用查单前旧快照）。
 */
export async function fetchHyperliquidClearinghousePositions(opts: {
  fetchImpl: FetchLike;
  user: string;
  dex: 'io' | 'xyz' | null;
  now?: () => number;
  infoUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<HlClearinghousePositions | null> {
  const infoUrl = opts.infoUrl ?? ENTROPY_ENDPOINTS.info;
  const nowFn = opts.now ?? Date.now;
  try {
    const reqBody: Record<string, unknown> = {
      type: 'clearinghouseState',
      user: opts.user.trim().toLowerCase(),
      ...(opts.dex ? { dex: opts.dex } : {}),
    };
    const { status, body } = await postInfoJson(opts.fetchImpl, infoUrl, reqBody, opts.signal, opts.timeoutMs);
    if (status !== 200 || !isRecord(body) || !Array.isArray(body.assetPositions)) return null;
    const serverTime = numberOf(body.time);
    const at = serverTime !== null && serverTime > 0 ? serverTime : nowFn();
    const byCoin = new Map<string, number>();
    for (const entry of body.assetPositions) {
      const pos = isRecord(entry) && isRecord(entry.position) ? entry.position : null;
      if (!pos || typeof pos.coin !== 'string') continue;
      const rawCoin = opts.dex && !pos.coin.includes(':') ? `${opts.dex}:${pos.coin}` : pos.coin;
      const parsed = parseHyperliquidCoin(rawCoin);
      if (!parsed) continue;
      const szi = numberOf(pos.szi);
      if (szi === null) return null;
      byCoin.set(parsed.coin, szi);
    }
    const marginSummary = isRecord(body.marginSummary) ? body.marginSummary : null;
    const accountValueUsd = marginSummary ? numberOf(marginSummary.accountValue) : null;
    return { at, byCoin, accountValueUsd };
  } catch {
    return null;
  }
}

export interface SettledOwnHlOrder {
  cloid: string;
  oid: number | null;
  coin: string;
  side: MakerSide;
  limitPx: number;
  origSz: number;
  reduceOnly: boolean;
  settledAt: number;
}

/**
 * L234：识别 `openOrders` 列表中因交易所索引最终一致性短时滞留（<= 10 秒）的刚结清本单：
 * 强制全字段（cloid、oid、coin、side、reduceOnly、origSz、limitPx 与时间窗）精确匹配，绝不静默放行陌生外部单或矛盾字段单。
 */
export function classifyHlOpenOrdersForSettledLag(
  openOrders: readonly HlOpenOrderEntry[],
  settledByCloid: ReadonlyMap<string, SettledOwnHlOrder>,
  nowMs: number,
): { staleSettled: HlOpenOrderEntry[]; liveOrForeign: HlOpenOrderEntry[] } {
  const staleSettled: HlOpenOrderEntry[] = [];
  const liveOrForeign: HlOpenOrderEntry[] = [];
  for (const ord of openOrders) {
    const cloid = ord.cloid;
    const settled = cloid ? settledByCloid.get(cloid) : undefined;
    const withinWindow = settled !== undefined && nowMs >= settled.settledAt - 1_000 && nowMs - settled.settledAt <= HL_STALE_SETTLED_OPEN_WINDOW_MS;
    const oidMatches = settled !== undefined && (settled.oid === null || ord.oid === null || settled.oid === ord.oid);
    const fieldsMatch = settled !== undefined
      && withinWindow
      && oidMatches
      && ord.coin === settled.coin
      && ord.side === settled.side
      && ord.reduceOnly === settled.reduceOnly
      && Math.abs(ord.origSz - settled.origSz) <= 1e-9
      && Math.abs(ord.limitPx - settled.limitPx) <= Math.max(1e-9, settled.limitPx * 1e-7);
    if (fieldsMatch) staleSettled.push(ord);
    else liveOrForeign.push(ord);
  }
  return { staleSettled, liveOrForeign };
}

// ---- 双腿 ADL 被动减仓三档保护限价 reduceOnly IOC 规划器（借鉴 src/crossex/adl.ts，遵守 L054 / L084 / L208） ----

export const HL_ADL_TIERS = {
  1: { tier: 1 as const, maxImpactBps: 12, bufferBps: 5, maxLimitFromBestBps: 20, maxBatchNotionalUsd: 10_000 },
  2: { tier: 2 as const, maxImpactBps: 25, bufferBps: 8, maxLimitFromBestBps: 35, maxBatchNotionalUsd: 20_000 },
  3: { tier: 3 as const, maxImpactBps: 50, bufferBps: 15, maxLimitFromBestBps: 65, maxBatchNotionalUsd: 30_000 },
} as const;
export type HlAdlTier = keyof typeof HL_ADL_TIERS;
export const HL_ADL_MAX_ATTEMPTS = 5;
export const HL_ADL_DEPTH_TAKE_RATIO = 0.85;

export function selectHlAdlTier(attempt: number, zeroOrPartialStreak = 0): HlAdlTier {
  if (attempt >= 3 || zeroOrPartialStreak >= 2) return 3;
  if (attempt >= 2 || zeroOrPartialStreak >= 1) return 2;
  return 1;
}

export interface CounterpartyAdlPlanInput {
  /** 对侧腿需要执行的平仓方向：若 HL 空单被 ADL 买平，则对侧 Lighter 多单须 'sell' 减仓；反之 'buy'。 */
  closeSide: MakerSide;
  /** 尚待同步削减的目标数量（已扣除先前批次已减数量）。 */
  targetReduceQty: number;
  /** 本策略归属的对侧持仓上限（L205：严禁平掉其他策略或手动仓位）。 */
  ownedCounterpartyQty: number;
  /** 最新重读的对侧账户真实持仓绝对值（可选，提供时取三者最小，L054/L091）。 */
  remoteCounterpartyQty?: number | null;
  counterpartyBook: Pick<DepthSnapshot, 'bid' | 'ask' | 'bids' | 'asks'> | null;
  counterpartySpec: Pick<MarketSpec, 'sizeDecimals' | 'priceDecimals' | 'minBase' | 'minQuote'>;
  startTier?: HlAdlTier;
}

export type CounterpartyAdlPlanResult =
  | {
      ok: true;
      side: MakerSide;
      qty: number;
      limitPrice: number;
      expectedPx: number;
      bestPx: number;
      worstPx: number;
      tier: HlAdlTier;
      reduceOnly: true;
      moreBatches: boolean;
      remainingAfter: number;
    }
  | {
      ok: false;
      retryable: boolean;
      reason: string;
    };

/**
 * 为对侧快腿（如 Lighter / RH）规划三档递进保护限价 `reduceOnly: true` IOC 同步减仓单：
 * - 严格限制下单量 <= `min(targetReduceQty, ownedCounterpartyQty, remoteCounterpartyQty)` 且向下对齐 `sizeDecimals`（绝不越过平衡点）；
 * - 从 `startTier`（1 -> 2 -> 3）递进在冲击护栏（12 / 25 / 50 bps）内沿盘口走量，深度不足时按 85% 安全深度缩批且避开不可平碎余量；
 * - 保护限价加 `bufferBps`（5 / 8 / 15 bps）并受 `maxLimitFromBestBps`（20 / 35 / 65 bps）硬封顶，确保极端真空盘不裸奔市价穿仓。
 */
export function planCounterpartyAdlReduceIoc(input: CounterpartyAdlPlanInput): CounterpartyAdlPlanResult {
  const { closeSide, counterpartyBook, counterpartySpec } = input;
  const sizeDec = Math.max(0, Math.min(8, counterpartySpec.sizeDecimals ?? 2));
  const priceDec = Math.max(0, Math.min(8, counterpartySpec.priceDecimals ?? 2));
  const step = 10 ** -sizeDec;
  const tick = 10 ** -priceDec;

  const remoteCap = typeof input.remoteCounterpartyQty === 'number' && Number.isFinite(input.remoteCounterpartyQty)
    ? Math.max(0, input.remoteCounterpartyQty)
    : Number.POSITIVE_INFINITY;
  const rawCap = Math.min(
    Math.max(0, input.targetReduceQty),
    Math.max(0, input.ownedCounterpartyQty),
    remoteCap,
  );
  const totalStep = floorTo(rawCap, sizeDec);
  if (!(totalStep > 0)) {
    return { ok: false, retryable: false, reason: '剩余需同步减仓敞口已归零或不足最小步长' };
  }
  const minOrder = Math.max(step, counterpartySpec.minBase > 0 ? roundNear(Math.ceil((counterpartySpec.minBase - QTY_EPS) / step) * step, sizeDec) : step);
  if (totalStep < minOrder - QTY_EPS) {
    return { ok: false, retryable: false, reason: `剩余待减数量 ${totalStep} 低于对侧最小下单量 ${minOrder}，转人工确认` };
  }
  if (!counterpartyBook || !(counterpartyBook.bid > 0 && counterpartyBook.ask > counterpartyBook.bid)) {
    return { ok: false, retryable: true, reason: '对侧盘口短暂不可用或倒挂，等待重试' };
  }
  const buy = closeSide === 'buy';
  const levels = buy ? counterpartyBook.asks : counterpartyBook.bids;
  const best = buy ? counterpartyBook.ask : counterpartyBook.bid;
  if (!levels?.length || !(best > 0)) {
    return { ok: false, retryable: true, reason: '对侧盘口深度为空，等待回补' };
  }

  const startTier: HlAdlTier = input.startTier ?? 1;
  for (let t = startTier; t <= 3; t++) {
    const cfg = HL_ADL_TIERS[t as HlAdlTier];
    const worstCapPx = buy
      ? best * (1 + cfg.maxLimitFromBestBps / 10_000)
      : best * (1 - cfg.maxLimitFromBestBps / 10_000);
    const maxNotionalQty = floorTo(cfg.maxBatchNotionalUsd / Math.max(best, worstCapPx), sizeDec);
    if (maxNotionalQty < minOrder - QTY_EPS) {
      if (t < 3) continue;
      return { ok: false, retryable: false, reason: '单步长名义额超过 ADL 单批 30000 USD 护栏上限，转人工确认' };
    }
    let qty = Math.min(totalStep, maxNotionalQty);
    if (totalStep > qty + QTY_EPS) {
      const rem = roundNear(totalStep - qty, sizeDec);
      if (rem > QTY_EPS && rem < minOrder - QTY_EPS) {
        const shrunk = floorTo(totalStep - minOrder, sizeDec);
        if (shrunk >= minOrder - QTY_EPS) qty = shrunk;
      }
    }

    let depth = 0;
    let notional = 0;
    let worst = best;
    const walked: Array<{ depth: number; worst: number; avg: number }> = [];
    for (const [px, sz] of levels) {
      if (!(px > 0 && sz > 0 && Number.isFinite(px) && Number.isFinite(sz))) break;
      const impactBps = ((buy ? px - best : best - px) / best) * 10_000;
      if (impactBps > cfg.maxImpactBps + 1e-6) break;
      depth += sz;
      notional += sz * px;
      worst = px;
      walked.push({ depth, worst, avg: notional / depth });
      if (depth >= qty - QTY_EPS) break;
    }

    const rawSafeDepth = floorTo(depth, sizeDec);
    if (rawSafeDepth < qty - QTY_EPS) {
      if (rawSafeDepth < minOrder - QTY_EPS) {
        if (t < 3) continue;
        return { ok: false, retryable: true, reason: `三档冲击护栏（${cfg.maxImpactBps} bps）内可见盘口深度不足最小下单量` };
      }
      const safe85 = floorTo(depth * HL_ADL_DEPTH_TAKE_RATIO, sizeDec);
      qty = safe85 >= minOrder - QTY_EPS ? Math.min(qty, safe85) : rawSafeDepth;
      const remAfter = roundNear(totalStep - qty, sizeDec);
      if (remAfter > QTY_EPS && remAfter < minOrder - QTY_EPS) {
        const shrunk = floorTo(totalStep - minOrder, sizeDec);
        if (shrunk >= minOrder - QTY_EPS && shrunk <= rawSafeDepth + QTY_EPS) {
          qty = shrunk;
        } else if (t < 3) {
          continue;
        } else {
          return { ok: false, retryable: true, reason: '当前安全深度缩批后会留碎余量，等待深度回补' };
        }
      }
    }

    const matchedLevel = walked.find(item => item.depth >= qty - QTY_EPS) ?? walked[walked.length - 1];
    if (matchedLevel) worst = matchedLevel.worst;
    const expectedPx = matchedLevel ? matchedLevel.avg : best;
    if (counterpartySpec.minQuote > 0 && qty * expectedPx + 1e-6 < counterpartySpec.minQuote) {
      if (t < 3) continue;
      return { ok: false, retryable: false, reason: `同步减仓名义额低于对侧最小金额 $${counterpartySpec.minQuote}，转人工确认` };
    }

    let limitPrice: number;
    if (buy) {
      const buffered = Math.max(worst * (1 + cfg.bufferBps / 10_000), worst + tick);
      const capped = Math.min(buffered, worstCapPx);
      limitPrice = floorTo(capped, priceDec);
      if (limitPrice < worst) limitPrice = roundTo(worst, priceDec, true);
    } else {
      const buffered = Math.min(worst * (1 - cfg.bufferBps / 10_000), Math.max(tick, worst - tick));
      const capped = Math.max(buffered, Math.max(tick, worstCapPx));
      limitPrice = roundTo(capped, priceDec, true);
      if (limitPrice > worst) limitPrice = floorTo(worst, priceDec);
    }
    if (!(limitPrice > 0) || !Number.isFinite(limitPrice)) {
      return { ok: false, retryable: true, reason: '对侧保护限价计算无效，等待盘口刷新' };
    }

    const remainingAfter = Math.max(0, roundNear(totalStep - qty, sizeDec));
    return {
      ok: true,
      side: closeSide,
      qty,
      limitPrice,
      expectedPx,
      bestPx: best,
      worstPx: worst,
      tier: cfg.tier,
      reduceOnly: true,
      moreBatches: remainingAfter > QTY_EPS,
      remainingAfter,
    };
  }
  return { ok: false, retryable: true, reason: '三档护栏内对侧盘口深度不足，等待回补' };
}
