// Bilateral limit unwind engine for ASTER pairs (`GTX` Post-Only or `HIDDEN`).
// Uses on-demand WebSocket depth pushes with automatic REST fallback, depth stripping for visible orders,
// inventory skew, strict anti-STP spacing, bounded recovery and ADL / pair-disable / external-order circuit breakers.
import { randomBytes, randomUUID } from 'node:crypto';
import { add, cmp, floorToStep, isZero, min, mul, sub, units } from '../decimal.ts';
import type { CallOptions, SendOptions } from '../connector.ts';
import { VenueError } from '../connector.ts';
import { ContractError, PAIR_ID, UUID, exactKeys, text } from '../contracts.ts';
import type { AdlPositionSide } from '../adl-contracts.ts';
import { parseAsterPositions, type AsterPosition, type Positions } from '../positions.ts';
import {
  AsterOrderError, type AsterDepth, type LimitMarketRule, type LimitOrderReport,
  type LimitOrderRequest, type OpenOrderSummary,
} from './trading.ts';
import type { AsterDepthStream, DepthSnapshotEntry } from './depth-stream.ts';
import { MIN_NOTIONAL_REJECT_CODE, POST_ONLY_REJECT_CODE } from './client.ts';
import {
  DEFAULT_UNWIND_PARAMS, TERMINAL_UNWIND_ORDERS, TERMINAL_UNWIND_TASKS, UNWIND_CLIENT_PREFIX,
  UNWIND_PREVIEW_TTL_MS, computeQuotes, orderStatusToState, parseUnwindConfig, parseUnwindPreviewRequest,
  shouldCancelOpenOrder, stripOwnBook,
  type QuoteLeg, type UnwindConfig, type UnwindLeg, type UnwindOrderState, type UnwindTaskStatus, type UnwindTimeInForce,
} from './unwind-contracts.ts';
import {
  commandDigest, openUnwindStore, updateLegFillTotals, UNWIND_RETENTION_DAYS, UnwindTaskDataError, type UnwindLegOrderTotals,
  type UnwindLegRecord, type UnwindMarketSnapshot, type UnwindOrderPageCursor, type UnwindOrderRecord, type UnwindStore, type UnwindTaskRecord,
} from './unwind-store.ts';

const DEPTH_LIMIT = 10;
const WS_DEPTH_MAX_AGE_MS = 3_000;
const WS_MARK_MAX_AGE_MS = 5_000;
const WS_URGENT_WAKE_COOLDOWN_MS = 150;
const FAST_REST_MS = 500;
const RECENT_FILL_PROTECT_MS = 15_000;
const CALL_TIMEOUT_MS = 8_000;
const ORDER_TIMEOUT_MS = 5_000;
const SCENE_REFRESH_MS = 15_000;
const SCENE_LAG_RETRY_STEPS_MS = [500, 1_500, 3_000] as const;
const SCENE_IMMEDIATE_RETRY_MS = 150;
const BUDGET_ERROR_BACKOFF_MS = 5_000;
const CLOCK_TOLERANCE_MS = 5_000;
const MAX_CONSECUTIVE_GTX_MISSES = 15;
const MAX_CANCEL_ATTEMPTS = 5;
const MAX_CANCEL_NOT_SENT_MS = 60_000;
const UNKNOWN_MISSING_READS = 2;
const UNKNOWN_MIN_AGE_MS = 15_000;
const UNKNOWN_MAX_AGE_MS = 120_000;
const MAX_PREVIEWS = 64;
const SHUTDOWN_CANCEL_TIMEOUT_MS = 3_000;

export interface UnwindPairInfo {
  id: string;
  enabled: boolean;
  mainAccountId: string;
  long: string;
  short: string;
}

export interface UnwindTrading {
  positions(accountId: string, options: CallOptions): Promise<unknown>;
  limitRule(symbol: string, options: CallOptions): Promise<LimitMarketRule>;
  depth(symbol: string, limit: number, options: CallOptions): Promise<AsterDepth>;
  openOrdersFor(accountId: string, symbol: string, options: CallOptions): Promise<OpenOrderSummary[]>;
  placeLimit(accountId: string, request: LimitOrderRequest, options: SendOptions): Promise<LimitOrderReport>;
  queryOrder(accountId: string, symbol: string, clientOrderId: string, options: CallOptions): Promise<LimitOrderReport | null>;
  cancelOrder(accountId: string, symbol: string, clientOrderId: string, options: SendOptions): Promise<{ missing: true } | LimitOrderReport>;
  subscribeOrders(listener: (accountId: string, row: LimitOrderReport) => void): () => void;
}

export interface UnwindDeps {
  dir: string;
  trading: UnwindTrading;
  depthStream?: AsterDepthStream;
  pairs: () => UnwindPairInfo[];
  positionsView: () => ReturnType<Positions['view']>;
  hasOpenAdl: (pairId: string) => boolean;
  isWriterActive: () => boolean;
  assertWriter: () => void;
  notify: (text: string) => void;
  now?: () => number;
  log?: (line: string) => void;
}

export interface UnwindCandidate {
  symbol: string;
  longPairSide: 'long' | 'short';
  shortPairSide: 'long' | 'short';
  longQty: string;
  longPositionSide: AdlPositionSide;
  shortQty: string;
  shortPositionSide: AdlPositionSide;
  markPrice: string;
  initialGap: string;
}

export interface UnwindLegView {
  account: string;
  pairSide: 'long' | 'short';
  positionSide: AdlPositionSide;
  initialQty: string;
  targetQty: string;
  actualQty: string;
  filledQty: string;
  remainingQty: string;
  avgPrice: string | null;
  filledNotional: string | null;
  pauseReason: string | null;
}

export interface UnwindTaskView {
  id: string;
  pairId: string;
  symbol: string;
  quoteAsset: string;
  tickSize: string;
  quantityStep: string;
  minQuantity: string;
  status: UnwindTaskStatus;
  config: UnwindConfig;
  sellLong: UnwindLegView;
  buyShort: UnwindLegView;
  netFilledGap: string;
  realizedSpread: string | null;
  realizedMatchedQty: string;
  realizedPnlEstimate: string | null;
  market: UnwindMarketSnapshot | null;
  reason: string | null;
  consecutiveGtxMisses: number;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

export interface UnwindOrderView {
  clientOrderId: string;
  leg: UnwindLeg;
  side: 'buy' | 'sell';
  positionSide: AdlPositionSide;
  timeInForce: UnwindTimeInForce;
  price: string;
  quantity: string;
  filledQuantity: string;
  averagePrice: string | null;
  state: UnwindOrderState;
  settled: boolean;
  note: string | null;
  preparedAt: number;
  sentAt: number | null;
  updatedAt: number;
}

export interface UnwindTaskOrderView extends UnwindOrderView {
  orderId: string | null;
  account: string;
  symbol: string;
  fillReportAt: number | null;
  cancels: number;
  queries: number;
  exhausted: boolean | null;
  createdAt: number;
}

export interface UnwindTaskOrdersView {
  available: true;
  retentionDays: number;
  task: UnwindTaskView;
  final: boolean;
  total: number;
  limit: number;
  orders: UnwindTaskOrderView[];
  nextCursor: string | null;
  legTotals: Record<UnwindLeg, UnwindLegOrderTotals> | null;
  legTotalsNote: string | null;
}

export interface UnwindStateView {
  available: boolean;
  error: string | null;
  pairId: string;
  pairEnabled: boolean;
  hasOpenAdl: boolean;
  defaults: typeof DEFAULT_UNWIND_PARAMS;
  candidates: UnwindCandidate[];
  activeTask: UnwindTaskView | null;
  activeOrders: UnwindOrderView[];
  recentTasks: UnwindTaskView[];
}

export interface UnwindPreviewView {
  previewId: string;
  pairId: string;
  symbol: string;
  quoteAsset: string;
  expiresAt: number;
  config: UnwindConfig;
  rule: LimitMarketRule;
  longPairSide: 'long' | 'short';
  shortPairSide: 'long' | 'short';
  longQty: string;
  longPositionSide: AdlPositionSide;
  shortQty: string;
  shortPositionSide: AdlPositionSide;
  sellTargetQty: string;
  buyTargetQty: string;
  initialGap: string;
  extBid: string;
  extBidQty: string;
  extAsk: string;
  extAskQty: string;
  markPrice: string | null;
  spread: string;
  initialQuotes: {
    sellPrice: string | null;
    sellQty: string | null;
    buyPrice: string | null;
    buyQty: string | null;
    pauseReason: { buy: string | null; sell: string | null };
  };
  notes: string[];
}

export interface UnwindViews {
  command(requestId: string, session: string): { kind: string; taskId: string; acceptedAt: number; task: UnwindTaskView | null } | null;
  state(pairId: string): UnwindStateView;
  taskOrders(taskId: string, query: { cursor: string | null; limit: string | null }): UnwindTaskOrdersView;
  preview(body: unknown, session: string): Promise<UnwindPreviewView>;
  start(body: unknown, session: string): { duplicate: boolean; task: UnwindTaskView };
  pause(taskId: string, body: unknown, session: string): { duplicate: boolean; task: UnwindTaskView };
  resume(taskId: string, body: unknown, session: string): { duplicate: boolean; task: UnwindTaskView };
  cancel(taskId: string, body: unknown, session: string): { duplicate: boolean; task: UnwindTaskView };
  failure(error: unknown): { status: number; body: { code: string; message: string }; internal: boolean };
}

interface StoredPreview extends UnwindPreviewView {
  session: string;
  longAccountId: string;
  shortAccountId: string;
}

const maskId = (id: string): string => `***${id.slice(-4)}`;
const newClientOrderId = (): string => `${UNWIND_CLIENT_PREFIX}${randomBytes(12).toString('hex')}`;
const errText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 180);
const taskTimeInForce = (task: Pick<UnwindTaskRecord, 'config'>): UnwindTimeInForce =>
  task.config.timeInForce === 'HIDDEN' ? 'HIDDEN' : 'GTX';
const taskMarkGuard = (task: Pick<UnwindTaskRecord, 'config'>): boolean =>
  task.config.markGuard !== false;
const orderTimeInForce = (order: Pick<UnwindOrderRecord, 'timeInForce'>): UnwindTimeInForce =>
  order.timeInForce === 'HIDDEN' ? 'HIDDEN' : 'GTX';

function stripForOrders(
  depth: AsterDepth,
  openSell: Pick<UnwindOrderRecord, 'price' | 'quantity' | 'filledQuantity' | 'timeInForce'> | null,
  openBuy: Pick<UnwindOrderRecord, 'price' | 'quantity' | 'filledQuantity' | 'timeInForce'> | null,
) {
  // Hidden orders do not appear on the public book; never subtract them from external liquidity.
  const visibleSell = openSell && orderTimeInForce(openSell) !== 'HIDDEN'
    ? { price: openSell.price, remainingQty: sub(openSell.quantity, openSell.filledQuantity) }
    : null;
  const visibleBuy = openBuy && orderTimeInForce(openBuy) !== 'HIDDEN'
    ? { price: openBuy.price, remainingQty: sub(openBuy.quantity, openBuy.filledQuantity) }
    : null;
  return stripOwnBook(depth, { sell: visibleSell, buy: visibleBuy });
}

function checkSession(session: string): void {
  if (typeof session !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(session)) throw new ContractError(401, 'session', '会话无效');
}

function divFixed(numerator: string, denominator: string, decimals = 6): string | null {
  const den = units(denominator);
  if (den <= 0n) return null;
  const scale = 10n ** BigInt(decimals);
  const num = units(numerator);
  const scaled = (num * scale + den / 2n) / den;
  const whole = scaled / scale;
  const frac = String(scaled % scale).padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

function legRemaining(leg: UnwindLegRecord, step: string): string {
  const unfilled = cmp(leg.targetQty, leg.filledQty) > 0 ? sub(leg.targetQty, leg.filledQty) : '0';
  const capped = cmp(unfilled, leg.actualQty) <= 0 ? unfilled : leg.actualQty;
  return floorToStep(capped, step);
}

function projectLeg(leg: UnwindLegRecord, step: string, fallbackSide: 'long' | 'short'): UnwindLegView {
  const missingPrice = leg.missingFillPrice ?? !isZero(leg.filledQty);
  return {
    account: maskId(leg.accountId),
    pairSide: leg.pairSide ?? fallbackSide,
    positionSide: leg.positionSide,
    initialQty: leg.initialQty,
    targetQty: leg.targetQty,
    actualQty: leg.actualQty,
    filledQty: leg.filledQty,
    remainingQty: legRemaining(leg, step),
    avgPrice: missingPrice || isZero(leg.filledQty) ? null : divFixed(leg.filledNotional, leg.filledQty, 6),
    filledNotional: missingPrice ? null : leg.filledNotional,
    pauseReason: leg.pauseReason,
  };
}

function projectTask(task: UnwindTaskRecord): UnwindTaskView {
  const sellLong = projectLeg(task.sellLong, task.quantityStep, 'long');
  const buyShort = projectLeg(task.buyShort, task.quantityStep, 'short');
  const realizedMatchedQty = min(sellLong.filledQty, buyShort.filledQty);
  const realizedSpread = sellLong.avgPrice && buyShort.avgPrice ? sub(sellLong.avgPrice, buyShort.avgPrice) : null;
  const realizedPnlEstimate = realizedSpread && !isZero(realizedMatchedQty) ? mul(realizedSpread, realizedMatchedQty) : null;
  return {
    id: task.id,
    pairId: task.pairId,
    symbol: task.symbol,
    quoteAsset: task.quoteAsset,
    tickSize: task.tickSize,
    quantityStep: task.quantityStep,
    minQuantity: task.minQuantity,
    status: task.status,
    config: { ...task.config, timeInForce: taskTimeInForce(task), markGuard: taskMarkGuard(task) },
    sellLong,
    buyShort,
    netFilledGap: sub(sellLong.filledQty, buyShort.filledQty),
    realizedSpread,
    realizedMatchedQty,
    realizedPnlEstimate,
    market: task.market,
    reason: task.reason,
    consecutiveGtxMisses: task.consecutiveGtxMisses,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    closedAt: task.closedAt,
  };
}

function projectOrder(order: UnwindOrderRecord): UnwindOrderView {
  return {
    clientOrderId: order.clientOrderId,
    leg: order.leg,
    side: order.side,
    positionSide: order.positionSide,
    timeInForce: orderTimeInForce(order),
    price: order.price,
    quantity: order.quantity,
    filledQuantity: order.filledQuantity,
    averagePrice: order.averagePrice,
    state: order.state,
    settled: order.settled,
    note: order.note,
    preparedAt: order.preparedAt,
    sentAt: order.sentAt,
    updatedAt: order.updatedAt,
  };
}

function projectTaskOrder(order: UnwindOrderRecord): UnwindTaskOrderView {
  return {
    ...projectOrder(order),
    orderId: order.orderId,
    account: maskId(order.accountId),
    symbol: order.symbol,
    fillReportAt: order.fillReportAt ?? null,
    cancels: order.cancels,
    queries: order.queries,
    exhausted: order.exhausted ?? null,
    createdAt: order.createdAt,
  };
}

export const UNWIND_ORDER_PAGE_MAX = 100;
const UNWIND_ORDER_PAGE_DEFAULT = 50;
const UNWIND_ORDER_TOTALS_SCAN_LIMIT = 20_000;
const ORDER_CURSOR = /^(\d{1,16})-(\d{1,16})-(\d{1,16})$/;

export const encodeOrderCursor = (cursor: UnwindOrderPageCursor): string => `${cursor.createdAt}-${cursor.rowId}-${cursor.upto}`;

function parseOrderPage(cursor: string | null, limit: string | null): { cursor: UnwindOrderPageCursor | null; limit: number } {
  let parsed: UnwindOrderPageCursor | null = null;
  if (cursor !== null) {
    const match = ORDER_CURSOR.exec(cursor);
    const [createdAt, rowId, upto] = match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [];
    if (!match || ![createdAt, rowId, upto].every(Number.isSafeInteger)) throw new ContractError(400, 'invalid_cursor', '翻页位置无效');
    parsed = { createdAt: createdAt!, rowId: rowId!, upto: upto! };
  }
  if (limit === null) return { cursor: parsed, limit: UNWIND_ORDER_PAGE_DEFAULT };
  if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > UNWIND_ORDER_PAGE_MAX) {
    throw new ContractError(400, 'invalid_limit', `每页条数须为 1–${UNWIND_ORDER_PAGE_MAX}`);
  }
  return { cursor: parsed, limit: Number(limit) };
}

function pickOpposingPosition(positions: readonly AsterPosition[], symbol: string, direction: 'long' | 'short'): AsterPosition | null {
  const matching = positions.filter(row => row.symbol === symbol && row.direction === direction && !isZero(row.quantity));
  if (matching.length > 1) throw new ContractError(409, 'ambiguous_position', `账户存在多条 ${symbol} ${direction === 'long' ? '多' : '空'}仓记录，无法确认拆单目标`);
  return matching[0] ?? null;
}

export function createAsterUnwind({
  dir, trading, depthStream, pairs, positionsView, hasOpenAdl, isWriterActive, assertWriter, notify,
  now = Date.now, log = line => process.stderr.write(`${line}\n`),
}: UnwindDeps) {
  let store: UnwindStore | null = null;
  let storeError: string | null = null;
  try { store = openUnwindStore(dir); }
  catch (error) {
    storeError = errText(error);
    log(`ASTER 双边拆单平仓数据库无法打开，该功能已停用：${storeError}`);
  }

  let draining = false;
  let runningLoop = false;
  let lastPruneAt = 0;
  let wakeResolve: (() => void) | null = null;
  let wakePending = false;
  const previews = new Map<string, StoredPreview>();
  const lastSceneReadAt = new Map<string, number>();
  const fillSeq = new Map<string, number>();
  const sceneLagSince = new Map<string, number>();
  const sceneRetryAfter = new Map<string, number>();
  const sceneLagAttempts = new Map<string, number>();
  const lastFillAtByTask = new Map<string, number>();
  const rateLimitUntil = new Map<string, number>();
  const inFlightCancels = new Set<string>();
  const lastWsWakeAt = new Map<string, number>();
  const wsWakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const markFillActivity = (taskId: string, isFill = true) => {
    fillSeq.set(taskId, (fillSeq.get(taskId) ?? 0) + 1);
    if (isFill) lastFillAtByTask.set(taskId, now());
    lastSceneReadAt.delete(taskId);
    sceneRetryAfter.delete(taskId);
    sceneLagAttempts.delete(taskId);
  };
  const clearWsWakeTimer = (taskId: string) => {
    const timer = wsWakeTimers.get(taskId);
    if (!timer) return;
    clearTimeout(timer);
    wsWakeTimers.delete(taskId);
  };
  const clearAllWsWakeTimers = () => {
    for (const timer of wsWakeTimers.values()) clearTimeout(timer);
    wsWakeTimers.clear();
  };
  const clearTaskRuntimeState = (taskId: string) => {
    clearWsWakeTimer(taskId);
    lastSceneReadAt.delete(taskId);
    sceneLagSince.delete(taskId);
    sceneRetryAfter.delete(taskId);
    sceneLagAttempts.delete(taskId);
    lastFillAtByTask.delete(taskId);
    rateLimitUntil.delete(taskId);
    lastWsWakeAt.delete(taskId);
  };

  const quoteContext = (task: UnwindTaskRecord, at: number) => {
    const markGuard = taskMarkGuard(task);
    const markEntry = markGuard ? (depthStream?.latestMark?.(task.symbol, WS_MARK_MAX_AGE_MS) ?? null) : null;
    const markPrice = markEntry?.mark.markPrice ?? null;
    const lastFillAt = lastFillAtByTask.get(task.id) ?? null;
    const netRemainingShift = sub(
      legRemaining(task.buyShort, task.quantityStep),
      legRemaining(task.sellLong, task.quantityStep),
    );
    const tightAdverse = !isZero(netRemainingShift) || (lastFillAt !== null && at - lastFillAt <= RECENT_FILL_PROTECT_MS);
    return { markGuard, markEntry, markPrice, lastFillAt, tightAdverse };
  };

  async function readAccountScene(accountId: string, symbol: string, callOpt: CallOptions): Promise<{ open: OpenOrderSummary[]; positionsRaw: unknown }> {
    const open = await trading.openOrdersFor(accountId, symbol, callOpt);
    const positionsRaw = await trading.positions(accountId, callOpt);
    return { open, positionsRaw };
  }

  const wake = () => {
    const fn = wakeResolve;
    if (fn) {
      wakeResolve = null;
      wakePending = false;
      fn();
    } else {
      wakePending = true;
    }
  };
  const scheduleWsWake = (taskId: string) => {
    if (!store || draining || !isWriterActive()) return;
    const t = now();
    const elapsed = Math.max(0, t - (lastWsWakeAt.get(taskId) ?? 0));
    if (elapsed >= WS_URGENT_WAKE_COOLDOWN_MS) {
      clearWsWakeTimer(taskId);
      lastWsWakeAt.set(taskId, t);
      wake();
      return;
    }
    if (wsWakeTimers.has(taskId)) return;
    const delay = Math.max(1, WS_URGENT_WAKE_COOLDOWN_MS - elapsed);
    const timer = setTimeout(() => {
      wsWakeTimers.delete(taskId);
      if (!store || draining || !isWriterActive()) return;
      lastWsWakeAt.set(taskId, now());
      wake();
    }, delay);
    wsWakeTimers.set(taskId, timer);
  };
  const syncDepthSubscriptions = () => {
    if (!depthStream) return;
    if (!store || draining || !isWriterActive()) {
      depthStream.syncSymbols([]);
      return;
    }
    const symbols = store.listActiveTasks()
      .filter(t => t.status === 'running')
      .map(t => t.symbol);
    depthStream.syncSymbols(symbols);
  };
  const pauseFor = (ms: number, stopped: () => boolean) => new Promise<void>(resolve => {
    if (stopped() || draining) { wakePending = false; resolve(); return; }
    if (wakePending) {
      wakePending = false;
      setTimeout(resolve, 0);
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (wakeResolve === finish) wakeResolve = null;
      resolve();
    };
    const timer = setTimeout(finish, ms);
    wakeResolve = finish;
  });

  const guardWriter = () => {
    if (draining) throw new VenueError('not-sent', '服务正在停止，不再发出拆单请求');
    try { assertWriter(); }
    catch (error) { throw new VenueError('not-sent', errText(error)); }
  };

  function applyReportToOrder(order: UnwindOrderRecord, report: LimitOrderReport, at: number): { order: UnwindOrderRecord; filledIncreased: boolean; fillChanged: boolean } {
    if (report.clientOrderId !== order.clientOrderId || report.symbol !== order.symbol || report.side !== order.side || report.positionSide !== order.positionSide || cmp(report.quantity, order.quantity) !== 0) {
      throw new Error(`委托 ${order.clientOrderId} 回报身份或数量不符`);
    }
    if (cmp(report.filledQuantity, order.quantity) > 0) {
      throw new Error(`委托 ${order.clientOrderId} 成交量超过委托量`);
    }
    if (order.orderId !== null && report.orderId !== order.orderId) {
      throw new Error(`委托 ${order.clientOrderId} 交易所订单号变化`);
    }
    const nextState = orderStatusToState(report.status);
    if (nextState === 'filled' && cmp(report.filledQuantity, order.quantity) !== 0) {
      throw new Error(`委托 ${order.clientOrderId} 完全成交状态与数量不符`);
    }
    if ((report.status === 'new' || report.status === 'rejected') && !isZero(report.filledQuantity)) {
      throw new Error(`委托 ${order.clientOrderId} 未成交状态包含非零成交量`);
    }
    // Ignore stale REST snapshots arriving out-of-order after a more advanced WS update for the same exchange orderId.
    if (order.orderId !== null && report.orderId === order.orderId) {
      if (cmp(report.filledQuantity, order.filledQuantity) < 0 || (order.settled && nextState !== order.state)) {
        return { filledIncreased: false, fillChanged: false, order: { ...order, updatedAt: at } };
      }
      if (!order.settled && order.state === 'canceling' && report.status === 'new') {
        return { filledIncreased: false, fillChanged: false, order: { ...order, updatedAt: at } };
      }
    }
    if (cmp(report.filledQuantity, order.filledQuantity) < 0) {
      throw new Error(`委托 ${order.clientOrderId} 成交量倒退`);
    }
    if (order.settled && nextState !== order.state) {
      throw new Error(`委托 ${order.clientOrderId} 已结清后状态发生变化`);
    }
    const filledIncreased = cmp(report.filledQuantity, order.filledQuantity) > 0;
    const reportedPrice = report.averagePrice && !isZero(report.averagePrice) ? report.averagePrice : null;
    const priceAt = reportedPrice !== null && report.fillPriceAt != null && Number.isSafeInteger(report.fillPriceAt) && report.fillPriceAt > 0
      ? report.fillPriceAt : undefined;
    // Legacy updatedAt records the host write. Even a matching price can be an older exchange event;
    // it cannot date an already-known price or authorize a later replay at the same cumulative quantity.
    const knownPrice = order.averagePrice != null && !isZero(order.averagePrice);
    const newerPrice = priceAt !== undefined && order.fillReportAt !== undefined && order.fillReportAt > 0 && priceAt > order.fillReportAt;
    const useReportPrice = filledIncreased || (reportedPrice !== null && (!knownPrice || newerPrice));
    const averagePrice = useReportPrice ? reportedPrice : order.averagePrice;
    const settled = TERMINAL_UNWIND_ORDERS.has(nextState);
    const mergedState: UnwindOrderState = !settled && order.state === 'canceling' ? 'canceling' : nextState;
    return {
      filledIncreased,
      fillChanged: filledIncreased || averagePrice !== order.averagePrice,
      order: {
        ...order,
        orderId: report.orderId,
        filledQuantity: report.filledQuantity,
        averagePrice,
        fillReportAt: useReportPrice ? priceAt : order.fillReportAt,
        state: mergedState,
        settled,
        exhausted: settled ? false : order.exhausted,
        note: nextState === 'expired'
          ? (orderTimeInForce(order) === 'GTX' ? 'GTX 会立即成交而被交易所撤销' : '委托未挂入盘口而被交易所撤销')
          : order.note,
        updatedAt: at,
      },
    };
  }

  function recordSettledPrice(s: UnwindStore, order: UnwindOrderRecord, report: LimitOrderReport): void {
    if (order.orderId === null || report.averagePrice === null || cmp(report.filledQuantity, order.filledQuantity) !== 0
      || orderStatusToState(report.status) !== order.state) return;
    let next: UnwindOrderRecord;
    try { next = applyReportToOrder(order, report, now()).order; }
    catch (error) {
      log(`ASTER 拆单忽略已结委托的补价回报：${errText(error)}`);
      return;
    }
    if (next.fillReportAt === order.fillReportAt && next.averagePrice === order.averagePrice) return;
    // Keep settlement times and retry state intact. A newer identical price only advances the source time.
    s.updateOrder({ ...order, averagePrice: next.averagePrice, fillReportAt: next.fillReportAt });
    if (next.averagePrice === order.averagePrice) return;
    const task = s.getTask(order.taskId);
    if (task) { updateLegFillTotals(s, task, order, next); s.updateTask(task); }
  }

  let nextFillRebuildAt = 0;
  function rebuildLegacyFills(s: UnwindStore): void {
    if (draining || !isWriterActive() || now() < nextFillRebuildAt) return;
    try { s.rebuildLegacyFills(now(), log); }
    catch (error) {
      nextFillRebuildAt = now() + 60_000;
      log(`ASTER 拆单历史成交汇总稍后重试：${errText(error)}`);
    }
  }

  // Startup recovery (R3): never keep `prepared`/`sending` or auto-resume `running` after a restart.
  if (store) {
    const s = store;
    const at = now();
    s.tx(() => {
      for (const task of s.listActiveTasks()) {
        let changed = false;
        for (const order of s.listOpenOrders(task.id)) {
          if (order.state === 'prepared') {
            s.updateOrder({ ...order, state: 'not-sent', settled: true, note: '服务重启，未发送的委托已作废', updatedAt: at });
            changed = true;
          } else if (order.state === 'sending') {
            s.updateOrder({ ...order, state: 'unknown', settled: false, note: '服务重启，发送结果未知，核对后撤单', updatedAt: at });
            changed = true;
          }
        }
        if (task.status === 'running') {
          task.status = 'pausing';
          task.reason = '服务重启，正在核对并撤销遗留挂单，请确认后手动继续';
          task.updatedAt = at;
          changed = true;
        }
        // The startup transitions above change no fills. The prior totals and any legacy cursor stay intact.
        if (changed) s.updateTask(task);
      }
    });
    rebuildLegacyFills(s);
  }

  const unsubscribeOrders = trading.subscribeOrders((accountId, report) => {
    if (!store || !isWriterActive() || draining) return;
    const s = store;
    let updated = false;
    let haltAlert: string | null = null;
    try {
      s.tx(() => {
        const order = s.getOrder(report.clientOrderId);
        if (!order || order.accountId !== accountId) return;
        if (order.settled) {
          recordSettledPrice(s, order, report);
          return;
        }
        const applied = applyReportToOrder(order, report, now());
        s.updateOrder(applied.order);
        const task = s.getTask(order.taskId);
        if (!task) return;
        const expiredNow = !order.settled && applied.order.state === 'expired';
        if (expiredNow) {
          task.consecutiveGtxMisses += 1;
          if (task.consecutiveGtxMisses >= MAX_CONSECUTIVE_GTX_MISSES && !TERMINAL_UNWIND_TASKS.has(task.status) && task.status !== 'halted' && task.status !== 'stopping') {
            const tifLabel = taskTimeInForce(task);
            task.status = 'halted';
            task.reason = `连续 ${MAX_CONSECUTIVE_GTX_MISSES} 次 ${tifLabel} 委托被立即撤销/拒单，已暂停防空转`;
            haltAlert = `【双边拆单暂停告警】任务 ${task.id.slice(0, 8)} 连续 ${MAX_CONSECUTIVE_GTX_MISSES} 次 ${tifLabel} 委托未能挂入盘口，已暂停`;
          }
        } else if (applied.order.state === 'open' || applied.order.state === 'filled') {
          task.consecutiveGtxMisses = 0;
        }
        if (applied.fillChanged) {
          updateLegFillTotals(s, task, order, applied.order);
          task.updatedAt = now();
          s.updateTask(task);
          if (applied.filledIncreased) markFillActivity(task.id);
          updated = true;
        } else if (applied.order.settled) {
          task.updatedAt = now();
          s.updateTask(task);
          if (!inFlightCancels.has(order.clientOrderId)) updated = true;
        }
      });
    } catch (error) {
      log(`ASTER 拆单推送处理忽略：${errText(error)}`);
    }
    if (haltAlert) {
      syncDepthSubscriptions();
      notify(haltAlert);
    }
    if (updated || haltAlert) wake();
  });

  const shouldUrgentWake = (s: UnwindStore, task: UnwindTaskRecord, entry: DepthSnapshotEntry): boolean => {
    const checkAt = now();
    // Skip redundant quote computation while a coalesced delayed wake timer is already pending.
    if (wsWakeTimers.has(task.id)) return false;
    const open = s.listOpenOrders(task.id);
    if (!open.length || open.some(o => o.state !== 'open')) return false;
    const openSell = open.find(o => o.leg === 'sellLong') ?? null;
    const openBuy = open.find(o => o.leg === 'buyShort') ?? null;
    const stripped = stripForOrders(entry.depth, openSell, openBuy);
    const ctx = quoteContext(task, checkAt);
    const quotes = computeQuotes({
      extBid: stripped.extBid,
      extAsk: stripped.extAsk,
      markPrice: ctx.markPrice,
      tickSize: task.tickSize,
      minPrice: task.minPrice,
      maxPrice: task.maxPrice,
      quantityStep: task.quantityStep,
      minQuantity: task.minQuantity,
      maxQuantity: task.maxQuantity,
      minNotional: task.minNotional,
      sellRemaining: legRemaining(task.sellLong, task.quantityStep),
      buyRemaining: legRemaining(task.buyShort, task.quantityStep),
      config: { ...task.config, timeInForce: taskTimeInForce(task), markGuard: ctx.markGuard },
    });
    const isBuyLagging = cmp(quotes.netShift, '0') > 0;
    const isSellLagging = cmp(quotes.netShift, '0') < 0;
    const evaluateLeg = (
      side: 'buy' | 'sell',
      ord: UnwindOrderRecord | null,
      want: QuoteLeg | null,
      oppOrd: UnwindOrderRecord | null,
      isLagging: boolean,
    ): boolean => {
      if (!ord) return false;
      return shouldCancelOpenOrder({
        side,
        orderPrice: ord.price,
        remainingQty: sub(ord.quantity, ord.filledQuantity),
        createdAt: ord.createdAt,
        now: checkAt,
        minRestMs: Number.POSITIVE_INFINITY,
        want,
        extBid: stripped.extBid,
        extAsk: stripped.extAsk,
        oppositeOrderPrice: oppOrd?.price ?? null,
        oppositeWantPrice: null,
        minGapTicks: task.config.minGapTicks,
        tickSize: task.tickSize,
        markPrice: ctx.markPrice,
        isLagging,
        tightAdverse: ctx.tightAdverse,
        lastFillAt: ctx.lastFillAt,
        fastRestMs: FAST_REST_MS,
      }) !== null;
    };
    return evaluateLeg('sell', openSell, quotes.sell, openBuy, isSellLagging)
      || evaluateLeg('buy', openBuy, quotes.buy, openSell, isBuyLagging);
  };

  const handleMarketUpdate = (symbol: string, markOnly = false) => {
    if (!store || !isWriterActive() || draining || !depthStream) return;
    const entry = depthStream.latest(symbol, WS_DEPTH_MAX_AGE_MS);
    if (!entry) return;
    const s = store;
    const at = now();
    for (const task of s.listActiveTasks()) {
      if (task.status !== 'running' || task.symbol !== symbol) continue;
      if (markOnly && !taskMarkGuard(task)) continue;
      if ((rateLimitUntil.get(task.id) ?? 0) > at) continue;
      if (shouldUrgentWake(s, task, entry)) {
        scheduleWsWake(task.id);
      }
    }
  };

  const unsubscribeDepth = depthStream
    ? depthStream.subscribe(symbol => {
        handleMarketUpdate(symbol, false);
      })
    : () => undefined;

  const unsubscribeMark = depthStream?.subscribeMark
    ? depthStream.subscribeMark(symbol => {
        handleMarketUpdate(symbol, true);
      })
    : () => undefined;

  function requireStore(): UnwindStore {
    if (!store) throw new ContractError(503, 'unwind_unavailable', `双边挂单平仓暂不可用：${storeError ?? '数据库未打开'}`);
    return store;
  }

  function candidatesForPair(pairId: string): UnwindCandidate[] {
    const pairPositions = positionsView().pairs.find(item => item.pairId === pairId);
    if (!pairPositions) return [];
    type PosRow = typeof pairPositions.long.positions[number];
    const collectSide = (rows: readonly PosRow[]) => {
      const map = new Map<string, { long?: PosRow; short?: PosRow; ambiguous: boolean }>();
      for (const row of rows) {
        if (isZero(row.quantity)) continue;
        const entry = map.get(row.symbol) ?? { ambiguous: false };
        if (row.direction === 'long') {
          if (entry.long) entry.ambiguous = true;
          else entry.long = row;
        } else if (row.direction === 'short') {
          if (entry.short) entry.ambiguous = true;
          else entry.short = row;
        }
        if (entry.long && entry.short) entry.ambiguous = true;
        map.set(row.symbol, entry);
      }
      return map;
    };
    const sideA = collectSide(pairPositions.long.positions);
    const sideB = collectSide(pairPositions.short.positions);
    const list: UnwindCandidate[] = [];
    for (const [symbol, a] of sideA) {
      const b = sideB.get(symbol);
      if (!b || a.ambiguous || b.ambiguous) continue;
      if (a.long && b.short && !a.short && !b.long) {
        list.push({
          symbol,
          longPairSide: 'long',
          shortPairSide: 'short',
          longQty: a.long.quantity,
          longPositionSide: a.long.positionSide as AdlPositionSide,
          shortQty: b.short.quantity,
          shortPositionSide: b.short.positionSide as AdlPositionSide,
          markPrice: b.short.markPrice,
          initialGap: sub(b.short.quantity, a.long.quantity),
        });
      } else if (b.long && a.short && !b.short && !a.long) {
        list.push({
          symbol,
          longPairSide: 'short',
          shortPairSide: 'long',
          longQty: b.long.quantity,
          longPositionSide: b.long.positionSide as AdlPositionSide,
          shortQty: a.short.quantity,
          shortPositionSide: a.short.positionSide as AdlPositionSide,
          markPrice: a.short.markPrice,
          initialGap: sub(a.short.quantity, b.long.quantity),
        });
      }
    }
    return list.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  }

  function haltTask(s: UnwindStore, taskId: string, reason: string, notifyAlert = true): void {
    clearWsWakeTimer(taskId);
    sceneLagAttempts.delete(taskId);
    const at = now();
    let message: string | null = null;
    s.tx(() => {
      const task = s.getTask(taskId);
      if (!task || TERMINAL_UNWIND_TASKS.has(task.status)) return;
      if (task.status === 'halted' && task.reason === reason) return;
      task.status = 'halted';
      task.reason = reason;
      task.updatedAt = at;
      s.updateTask(task);
      message = `【双边拆单暂停告警】配对 ${task.pairId} ${task.symbol}：${reason}`;
    });
    if (notifyAlert && message) notify(message);
  }

  const isBudgetOrRateLimitError = (error: unknown): boolean =>
    error instanceof VenueError && /(冷却中|额度已用完|出口 IP|HTTP (?:403|418|429)|错误码 (?:-1003|-1015))/.test(error.message);

  async function settleOneOrder(s: UnwindStore, task: UnwindTaskRecord, order: UnwindOrderRecord, { passive = false }: { passive?: boolean } = {}): Promise<{ settledNow: boolean; filledIncreased: boolean }> {
    const callOpt = { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) };
    let report: LimitOrderReport | null;
    try {
      report = await trading.queryOrder(order.accountId, order.symbol, order.clientOrderId, callOpt);
    } catch (error) {
      if (!passive && order.state === 'unknown' && !isBudgetOrRateLimitError(error)) {
        // L093: intermediate read error must reset consecutive missing reads count.
        s.tx(() => {
          const cur = s.getOrder(order.clientOrderId);
          if (cur && !cur.settled && cur.unknownMissingReads > 0) {
            s.updateOrder({ ...cur, unknownMissingReads: 0, updatedAt: now() });
          }
        });
      }
      if (passive) {
        s.tx(() => {
          const cur = s.getOrder(order.clientOrderId);
          if (cur && !cur.settled) s.updateOrder({ ...cur, updatedAt: now() });
        });
        return { settledNow: false, filledIncreased: false };
      }
      throw error;
    }
    const at = now();
    if (report !== null) {
      let filledIncreased = false;
      let settledNow = false;
      s.tx(() => {
        const cur = s.getOrder(order.clientOrderId);
        if (!cur) return;
        if (cur.settled) {
          recordSettledPrice(s, cur, report);
          settledNow = true;
          filledIncreased = cmp(cur.filledQuantity, order.filledQuantity) > 0;
          return;
        }
        const applied = applyReportToOrder(cur, report, at);
        filledIncreased = applied.filledIncreased;
        settledNow = applied.order.settled;
        s.updateOrder(applied.order);
        const latestTask = s.getTask(task.id);
        if (latestTask) {
          if (applied.fillChanged) updateLegFillTotals(s, latestTask, cur, applied.order);
          latestTask.updatedAt = at;
          s.updateTask(latestTask);
        }
      });
      if (filledIncreased) markFillActivity(task.id);
      return { settledNow, filledIncreased };
    }

    const settledBeforeGone = s.getOrder(order.clientOrderId);
    if (settledBeforeGone?.settled) {
      return { settledNow: true, filledIncreased: cmp(settledBeforeGone.filledQuantity, order.filledQuantity) > 0 };
    }

    // Order not found (-2013): align open/canceling (after -2011) and unknown with bounded openOrders & positionRisk checks (L091/L093).
    const checkGoneAndConsistent = async (reads: number, isUnknown: boolean): Promise<{ settledNow: boolean; filledIncreased: boolean }> => {
      let checkAt: number;
      let row: AsterPosition | null;
      try {
        const open = await trading.openOrdersFor(order.accountId, order.symbol, callOpt);
        const settledDuringOpen = s.getOrder(order.clientOrderId);
        if (settledDuringOpen?.settled) {
          return { settledNow: true, filledIncreased: cmp(settledDuringOpen.filledQuantity, order.filledQuantity) > 0 };
        }
        const stillOpen = open.some(item => item.clientOrderId === order.clientOrderId);
        if (stillOpen) return { settledNow: false, filledIncreased: false };
        const rawPos = await trading.positions(order.accountId, callOpt);
        checkAt = now();
        const snap = parseAsterPositions(rawPos, order.accountId, checkAt, CLOCK_TOLERANCE_MS);
        const direction = order.leg === 'sellLong' ? 'long' : 'short';
        row = pickOpposingPosition(snap.positions, order.symbol, direction);
      } catch (error) {
        if (!passive && isUnknown && !isBudgetOrRateLimitError(error)) {
          s.tx(() => {
            const cur = s.getOrder(order.clientOrderId);
            if (cur && !cur.settled && cur.unknownMissingReads > 0) {
              s.updateOrder({ ...cur, unknownMissingReads: 0, updatedAt: now() });
            }
          });
        }
        if (passive) {
          s.tx(() => {
            const cur = s.getOrder(order.clientOrderId);
            if (cur && !cur.settled) s.updateOrder({ ...cur, updatedAt: now() });
          });
          return { settledNow: false, filledIncreased: false };
        }
        throw error;
      }
      const alreadySettled = s.getOrder(order.clientOrderId);
      if (alreadySettled?.settled) {
        return { settledNow: true, filledIncreased: cmp(alreadySettled.filledQuantity, order.filledQuantity) > 0 };
      }
      const actualQty = row ? row.quantity : '0';
      const freshTask = s.getTask(task.id) ?? task;
      const legRec = freshTask[order.leg];
      const filledSinceScene = cmp(legRec.filledQty, legRec.filledAtActualQty ?? '0') > 0
        ? sub(legRec.filledQty, legRec.filledAtActualQty ?? '0')
        : '0';
      const expectedQty = cmp(legRec.actualQty, filledSinceScene) > 0
        ? sub(legRec.actualQty, filledSinceScene)
        : '0';
      if (cmp(actualQty, expectedQty) === 0) {
        const finalState: UnwindOrderState = isUnknown && order.orderId === null ? 'not-created' : 'canceled';
        s.tx(() => {
          const cur = s.getOrder(order.clientOrderId);
          if (!cur || cur.settled) return;
          s.updateOrder({
            ...cur,
            state: finalState,
            settled: true,
            exhausted: false,
            unknownMissingReads: isUnknown ? reads : cur.unknownMissingReads,
            note: finalState === 'not-created' ? '多次查无且持仓与挂单一致，确认为未创建' : '查无且挂单已不在盘口、持仓一致，自动结清',
            updatedAt: checkAt,
          });
        });
        markFillActivity(task.id, false);
        return { settledNow: true, filledIncreased: false };
      }
      // During explicit operator cancel ('stopping'), no new orders will be sent and exchange confirms order is gone from book.
      if (freshTask.status === 'stopping') {
        s.tx(() => {
          const cur = s.getOrder(order.clientOrderId);
          if (!cur || cur.settled) return;
          s.updateOrder({
            ...cur,
            state: 'canceled',
            settled: true,
            exhausted: false,
            unknownMissingReads: isUnknown ? reads : cur.unknownMissingReads,
            note: `人工结束任务时挂单已不在盘口（持仓 ${actualQty}，原预期 ${expectedQty}），最终成交量待核对`,
            updatedAt: checkAt,
          });
        });
        markFillActivity(task.id, false);
        return { settledNow: true, filledIncreased: false };
      }
      if (!passive) {
        let shouldHalt = false;
        let alreadySettledFilled = false;
        s.tx(() => {
          const cur = s.getOrder(order.clientOrderId);
          if (!cur || cur.settled) {
            alreadySettledFilled = cur ? cmp(cur.filledQuantity, order.filledQuantity) > 0 : false;
            return;
          }
          s.updateOrder({
            ...cur,
            exhausted: true,
            exhaustedAt: checkAt,
            unknownMissingReads: isUnknown ? reads : cur.unknownMissingReads,
            note: `查无但实际持仓 ${actualQty} 与预期 ${expectedQty} 不同，请人工核对`,
            updatedAt: checkAt,
          });
          shouldHalt = true;
        });
        if (shouldHalt) {
          haltTask(s, task.id, `委托 ${order.clientOrderId} 查无但持仓为 ${actualQty}（预期 ${expectedQty}），请人工核对`);
          return { settledNow: false, filledIncreased: false };
        }
        return { settledNow: true, filledIncreased: alreadySettledFilled };
      } else {
        s.tx(() => {
          const cur = s.getOrder(order.clientOrderId);
          if (cur && !cur.settled) s.updateOrder({ ...cur, updatedAt: checkAt });
        });
      }
      return { settledNow: false, filledIncreased: false };
    };

    if (order.state === 'unknown') {
      const reads = order.unknownMissingReads + 1;
      const sentAge = at - (order.sentAt ?? order.preparedAt);
      const windowAge = at - (order.recoveryStartedAt ?? order.sentAt ?? order.preparedAt);
      if (reads >= UNKNOWN_MISSING_READS && sentAge >= UNKNOWN_MIN_AGE_MS) {
        const res = await checkGoneAndConsistent(reads, true);
        if (res.settledNow || (s.getTask(task.id)?.status === 'halted' && !passive)) return res;
      }
      if (!passive && windowAge >= UNKNOWN_MAX_AGE_MS) {
        let shouldHalt = false;
        let alreadySettledFilled = false;
        s.tx(() => {
          const cur = s.getOrder(order.clientOrderId);
          if (!cur || cur.settled) {
            alreadySettledFilled = cur ? cmp(cur.filledQuantity, order.filledQuantity) > 0 : false;
            return;
          }
          s.updateOrder({ ...cur, unknownMissingReads: reads, queries: cur.queries + 1, exhausted: true, exhaustedAt: at, note: `超过 ${Math.round(UNKNOWN_MAX_AGE_MS / 1000)} 秒仍无法确认`, updatedAt: at });
          shouldHalt = true;
        });
        if (shouldHalt) {
          haltTask(s, task.id, `委托 ${order.clientOrderId} 超过 ${Math.round(UNKNOWN_MAX_AGE_MS / 1000)} 秒仍无法确认，请人工核对`);
          return { settledNow: false, filledIncreased: false };
        }
        return { settledNow: true, filledIncreased: alreadySettledFilled };
      }
      s.tx(() => {
        const cur = s.getOrder(order.clientOrderId);
        if (!cur || cur.settled) return;
        s.updateOrder({ ...cur, unknownMissingReads: reads, queries: cur.queries + 1, updatedAt: at });
      });
      return { settledNow: false, filledIncreased: false };
    }

    // For open/canceling orders returning -2013 (often paired with -2011 on cancel): immediately run bounded openOrders+positionRisk check.
    const gone = await checkGoneAndConsistent(order.unknownMissingReads, false);
    if (gone.settledNow || (s.getTask(task.id)?.status === 'halted' && !passive)) return gone;

    const nextQueries = order.queries + 1;
    if (!passive && nextQueries >= 5) {
      let shouldHalt = false;
      let alreadySettledFilled = false;
      s.tx(() => {
        const cur = s.getOrder(order.clientOrderId);
        if (!cur || cur.settled) {
          alreadySettledFilled = cur ? cmp(cur.filledQuantity, order.filledQuantity) > 0 : false;
          return;
        }
        s.updateOrder({ ...cur, queries: 5, exhausted: true, exhaustedAt: at, note: '多次查无与盘口矛盾，需人工核对', updatedAt: at });
        shouldHalt = true;
      });
      if (shouldHalt) {
        haltTask(s, task.id, `挂单 ${order.clientOrderId} 多次查无回执且与盘口状态矛盾，请人工核对交易所挂单`);
      } else {
        return { settledNow: true, filledIncreased: alreadySettledFilled };
      }
    } else {
      s.tx(() => {
        const cur = s.getOrder(order.clientOrderId);
        if (!cur || cur.settled) return;
        s.updateOrder({ ...cur, queries: nextQueries, updatedAt: at });
      });
    }
    return { settledNow: false, filledIncreased: false };
  }

  async function cancelOneOrder(s: UnwindStore, task: UnwindTaskRecord, order: UnwindOrderRecord, reason: string): Promise<{ settled: boolean; filledIncreased: boolean }> {
    if (order.exhausted) return { settled: false, filledIncreased: false };
    const prevFilled = order.filledQuantity;
    s.tx(() => {
      const cur = s.getOrder(order.clientOrderId);
      if (!cur || cur.settled) return;
      s.updateOrder({ ...cur, state: 'canceling', note: reason, updatedAt: now() });
    });

    inFlightCancels.add(order.clientOrderId);
    try {
      const res = await trading.cancelOrder(order.accountId, order.symbol, order.clientOrderId, {
        signal: AbortSignal.timeout(ORDER_TIMEOUT_MS),
        beforeSend: guardWriter,
      });
      if ('missing' in res) {
        const latestOrd = s.getOrder(order.clientOrderId);
        if (latestOrd?.settled) {
          return { settled: true, filledIncreased: cmp(latestOrd.filledQuantity, prevFilled) > 0 };
        }
        const settled = await settleOneOrder(s, task, latestOrd ?? order);
        const afterOrd = s.getOrder(order.clientOrderId);
        if (afterOrd?.settled) {
          return { settled: true, filledIncreased: settled.filledIncreased || cmp(afterOrd.filledQuantity, prevFilled) > 0 };
        }
        return { settled: settled.settledNow, filledIncreased: settled.filledIncreased };
      }
      let filledIncreased = false;
      let settled = false;
      s.tx(() => {
        const cur = s.getOrder(order.clientOrderId);
        if (!cur || cur.settled) {
          if (cur) recordSettledPrice(s, cur, res);
          settled = true;
          filledIncreased = cur ? cmp(cur.filledQuantity, prevFilled) > 0 : false;
          return;
        }
        const applied = applyReportToOrder(cur, res, now());
        filledIncreased = cmp(applied.order.filledQuantity, prevFilled) > 0;
        settled = applied.order.settled;
        s.updateOrder(applied.order);
        const latest = s.getTask(task.id);
        if (latest) {
          if (applied.fillChanged) updateLegFillTotals(s, latest, cur, applied.order);
          latest.updatedAt = now();
          s.updateTask(latest);
        }
      });
      if (filledIncreased) markFillActivity(task.id);
      return { settled, filledIncreased };
    } catch (error) {
      const at = now();
      const already = s.getOrder(order.clientOrderId);
      if (already?.settled) {
        return { settled: true, filledIncreased: cmp(already.filledQuantity, prevFilled) > 0 };
      }
      const budgetOrRateLimit = isBudgetOrRateLimitError(error);
      if ((error instanceof VenueError && error.kind === 'not-sent') || budgetOrRateLimit) {
        const cur = s.getOrder(order.clientOrderId);
        const since = cur?.cancelNotSentSince ?? at;
        const hitTimeCap = at - since >= MAX_CANCEL_NOT_SENT_MS;
        if (hitTimeCap) {
          if (cur && !cur.settled) {
            s.tx(() => s.updateOrder({ ...cur, state: 'canceling', cancelNotSentSince: since, exhausted: true, exhaustedAt: at, note: `撤单持续受限或未发出超限（${errText(error)}）`, updatedAt: at }));
          }
          haltTask(s, task.id, `委托 ${order.clientOrderId} 撤单持续未发出超 ${Math.round(MAX_CANCEL_NOT_SENT_MS / 1000)} 秒，请人工在交易所撤单`);
        } else if (cur && !cur.settled) {
          const prefix = budgetOrRateLimit && !(error instanceof VenueError && error.kind === 'not-sent') ? '撤单因限流待重试' : '撤单未发出';
          s.tx(() => s.updateOrder({ ...cur, state: 'canceling', cancelNotSentSince: since, note: `${prefix}：${errText(error)}`, updatedAt: at }));
        }
        if (budgetOrRateLimit && !hitTimeCap) throw error;
        return { settled: false, filledIncreased: false };
      }
      const cur = s.getOrder(order.clientOrderId);
      const nextCancels = (cur?.cancels ?? order.cancels) + 1;
      const hitCap = nextCancels >= MAX_CANCEL_ATTEMPTS;
      if (cur && !cur.settled) {
        s.tx(() => s.updateOrder({
          ...cur,
          state: 'canceling',
          cancels: hitCap ? MAX_CANCEL_ATTEMPTS : nextCancels,
          cancelNotSentSince: null,
          ...(hitCap ? { exhausted: true, exhaustedAt: at } : {}),
          note: `撤单失败（${nextCancels}/${MAX_CANCEL_ATTEMPTS}）：${errText(error)}`,
          updatedAt: at,
        }));
      }
      if (hitCap) {
        haltTask(s, task.id, `委托 ${order.clientOrderId} 连续撤单失败 ${MAX_CANCEL_ATTEMPTS} 次，请人工在交易所撤单`);
      }
      return { settled: false, filledIncreased: false };
    } finally {
      inFlightCancels.delete(order.clientOrderId);
    }
  }

  async function placeOneOrder(s: UnwindStore, taskId: string, leg: UnwindLeg, quote: { price: string; quantity: string }, maxGapCheck: { minGapTicks: number; tickSize: string }): Promise<void> {
    const clientOrderId = newClientOrderId();
    const side = leg === 'sellLong' ? 'sell' : 'buy';
    let preparedOrder: UnwindOrderRecord | null = null;

    s.tx(() => {
      const task = s.getTask(taskId);
      if (!task || task.status !== 'running' || !lastSceneReadAt.has(taskId)) return;
      const unsettled = s.listOpenOrders(taskId);
      if (unsettled.some(o => o.state === 'prepared' || o.state === 'sending' || o.state === 'unknown' || o.state === 'canceling')) return;
      if (unsettled.some(o => o.leg === leg)) return;
      // Re-verify fresh remaining target & net imbalance headroom inside the write transaction (L089/L095).
      const sellRem = legRemaining(task.sellLong, task.quantityStep);
      const buyRem = legRemaining(task.buyShort, task.quantityStep);
      const legRem = leg === 'sellLong' ? sellRem : buyRem;
      if (cmp(legRem, quote.quantity) < 0) return;
      const oppRem = leg === 'sellLong' ? buyRem : sellRem;
      if (cmp(oppRem, task.minQuantity) >= 0) {
        const netShift = sub(buyRem, sellRem);
        const room = leg === 'sellLong' ? sub(task.config.maxImbalanceQty, netShift) : add(task.config.maxImbalanceQty, netShift);
        if (cmp(room, quote.quantity) < 0) return;
      }
      const opp = unsettled.find(o => o.leg !== leg);
      if (opp) {
        const gapU = BigInt(maxGapCheck.minGapTicks) * units(maxGapCheck.tickSize);
        const diffU = side === 'buy' ? units(opp.price) - units(quote.price) : units(quote.price) - units(opp.price);
        if (diffU < gapU) return;
      }
      guardWriter();
      const tif = taskTimeInForce(task);
      const legRec = task[leg];
      const at = now();
      preparedOrder = {
        clientOrderId,
        taskId,
        leg,
        accountId: legRec.accountId,
        symbol: task.symbol,
        side,
        positionSide: legRec.positionSide,
        timeInForce: tif,
        price: quote.price,
        quantity: quote.quantity,
        orderId: null,
        filledQuantity: '0',
        averagePrice: null,
        state: 'prepared',
        settled: false,
        cancels: 0,
        cancelNotSentSince: null,
        queries: 0,
        unknownMissingReads: 0,
        note: null,
        preparedAt: at,
        sentAt: null,
        createdAt: at,
        updatedAt: at,
      };
      s.insertOrder(preparedOrder);
    });

    if (!preparedOrder) return;
    const sentAt = now();
    s.tx(() => {
      const cur = s.getOrder(clientOrderId);
      if (cur && cur.state === 'prepared') s.updateOrder({ ...cur, state: 'sending', sentAt, updatedAt: sentAt });
    });

    const ord = preparedOrder as UnwindOrderRecord;
    try {
      const report = await trading.placeLimit(ord.accountId, {
        clientOrderId: ord.clientOrderId,
        symbol: ord.symbol,
        side: ord.side,
        positionSide: ord.positionSide,
        timeInForce: orderTimeInForce(ord),
        price: ord.price,
        quantity: ord.quantity,
      }, { signal: AbortSignal.timeout(ORDER_TIMEOUT_MS), beforeSend: guardWriter });
      const at = now();
      let missHalted: string | false = false;
      let filledIncreased = false;
      s.tx(() => {
        const cur = s.getOrder(clientOrderId);
        if (!cur) return;
        if (cur.settled) {
          recordSettledPrice(s, cur, report);
          return;
        }
        const applied = applyReportToOrder(cur, report, at);
        if (applied.filledIncreased) filledIncreased = true;
        s.updateOrder(applied.order);
        const latest = s.getTask(taskId);
        if (!latest) return;
        if (applied.fillChanged) updateLegFillTotals(s, latest, cur, applied.order);
        if (applied.order.state === 'expired') {
          latest.consecutiveGtxMisses += 1;
          if (latest.consecutiveGtxMisses >= MAX_CONSECUTIVE_GTX_MISSES && latest.status !== 'stopping' && latest.status !== 'halted') {
            const tifLabel = taskTimeInForce(latest);
            latest.status = 'halted';
            latest.reason = `连续 ${latest.consecutiveGtxMisses} 次 ${tifLabel} 委托被立即撤销/拒单，已暂停防空转`;
            missHalted = tifLabel;
          }
        } else {
          latest.consecutiveGtxMisses = 0;
        }
        latest.updatedAt = at;
        s.updateTask(latest);
      });
      if (filledIncreased) markFillActivity(taskId);
      if (missHalted) notify(`【双边拆单暂停告警】任务 ${taskId.slice(0, 8)} 连续 ${MAX_CONSECUTIVE_GTX_MISSES} 次 ${missHalted} 委托未能挂入盘口，已暂停`);
    } catch (error) {
      const at = now();
      if (error instanceof VenueError && error.kind === 'not-sent') {
        s.tx(() => {
          const cur = s.getOrder(clientOrderId);
          if (cur && !cur.settled) s.updateOrder({ ...cur, state: 'not-sent', settled: true, note: errText(error), updatedAt: at });
        });
        if (isBudgetOrRateLimitError(error)) throw error;
        return;
      }
      if (error instanceof VenueError && error.kind === 'rejected') {
        const code = error instanceof AsterOrderError ? error.venueCode : null;
        if (code === POST_ONLY_REJECT_CODE) {
          let missHalted = false;
          s.tx(() => {
            const cur = s.getOrder(clientOrderId);
            if (cur && !cur.settled) s.updateOrder({ ...cur, state: 'rejected', settled: true, note: 'Post-Only (-5022) 会立即吃单被拒', updatedAt: at });
            const latest = s.getTask(taskId);
            if (latest) {
              latest.consecutiveGtxMisses += 1;
              if (latest.consecutiveGtxMisses >= MAX_CONSECUTIVE_GTX_MISSES && latest.status !== 'stopping' && latest.status !== 'halted') {
                latest.status = 'halted';
                latest.reason = `连续 ${latest.consecutiveGtxMisses} 次 Post-Only 无法挂单，已暂停防空转`;
                missHalted = true;
              }
              latest.updatedAt = at;
              s.updateTask(latest);
            }
          });
          if (missHalted) notify(`【双边拆单暂停告警】任务 ${taskId.slice(0, 8)} 连续 ${MAX_CONSECUTIVE_GTX_MISSES} 次 Post-Only 被拒，已暂停`);
          return;
        }
        if (code === MIN_NOTIONAL_REJECT_CODE) {
          let dustMarked = false;
          s.tx(() => {
            const cur = s.getOrder(clientOrderId);
            if (cur && !cur.settled) s.updateOrder({ ...cur, state: 'rejected', settled: true, note: errText(error), updatedAt: at });
            const latest = s.getTask(taskId);
            if (!latest) return;
            const rem = legRemaining(latest[leg], latest.quantityStep);
            if (!isZero(latest.minNotional) && cmp(mul(rem, ord.price), latest.minNotional) < 0) {
              latest[leg].targetQty = latest[leg].filledQty;
              latest[leg].pauseReason = '残余不足交易所最小名义金额，记为完成';
              latest.updatedAt = at;
              s.updateTask(latest);
              dustMarked = true;
            }
          });
          if (dustMarked) return;
        }
        let shouldHalt = false;
        s.tx(() => {
          const cur = s.getOrder(clientOrderId);
          if (cur && !cur.settled) s.updateOrder({ ...cur, state: 'rejected', settled: true, note: errText(error), updatedAt: at });
          const latest = s.getTask(taskId);
          if (latest && latest.status !== 'stopping' && latest.status !== 'halted' && !TERMINAL_UNWIND_TASKS.has(latest.status)) shouldHalt = true;
        });
        if (shouldHalt) haltTask(s, taskId, `${leg === 'sellLong' ? '平多卖单' : '平空买单'}被交易所拒绝：${errText(error)}`);
        return;
      }
      s.tx(() => {
        const cur = s.getOrder(clientOrderId);
        if (cur && !cur.settled) s.updateOrder({ ...cur, state: 'unknown', settled: false, note: `下单结果未知：${errText(error)}`, updatedAt: at });
      });
      if (isBudgetOrRateLimitError(error)) throw error;
    }
  }

  async function refreshScene(s: UnwindStore, task: UnwindTaskRecord): Promise<{ aborted: boolean; filledOrSettled: boolean; lagged: boolean }> {
    const callOpt = { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) };
    const seqBefore = fillSeq.get(task.id) ?? 0;
    const trackedBefore = new Set(s.listOpenOrders(task.id).map(o => o.clientOrderId));
    const [longScene, shortScene] = await Promise.all([
      readAccountScene(task.sellLong.accountId, task.symbol, callOpt),
      readAccountScene(task.buyShort.accountId, task.symbol, callOpt),
    ]);
    const at = now();
    const longOpen = longScene.open;
    const shortOpen = shortScene.open;
    const longSnap = parseAsterPositions(longScene.positionsRaw, task.sellLong.accountId, at, CLOCK_TOLERANCE_MS);
    const shortSnap = parseAsterPositions(shortScene.positionsRaw, task.buyShort.accountId, at, CLOCK_TOLERANCE_MS);
    const wrongLong = longSnap.positions.some(r => r.symbol === task.symbol && r.direction !== 'long' && !isZero(r.quantity));
    const wrongShort = shortSnap.positions.some(r => r.symbol === task.symbol && r.direction !== 'short' && !isZero(r.quantity));
    if (wrongLong || wrongShort) {
      haltTask(s, task.id, `检测到子账号在 ${task.symbol} 新开双向对锁仓位，已撤单并暂停`);
      return { aborted: true, filledOrSettled: false, lagged: false };
    }
    const longRow = pickOpposingPosition(longSnap.positions, task.symbol, 'long');
    const shortRow = pickOpposingPosition(shortSnap.positions, task.symbol, 'short');

    const trackedIds = new Set([...trackedBefore, ...s.listOpenOrders(task.id).map(o => o.clientOrderId)]);
    const untracked = [...longOpen, ...shortOpen].filter(o => !trackedIds.has(o.clientOrderId));
    const transientDelayed: OpenOrderSummary[] = [];
    const foreign: OpenOrderSummary[] = [];
    for (const o of untracked) {
      const existing = o.clientOrderId ? s.getOrder(o.clientOrderId) : null;
      const isRecentOwnTerminal = existing !== null
        && existing.taskId === task.id
        && (existing.state === 'filled' || existing.state === 'canceled' || existing.state === 'expired')
        && at - existing.updatedAt < 3_000;
      if (isRecentOwnTerminal) transientDelayed.push(o);
      else foreign.push(o);
    }
    if (foreign.length) {
      haltTask(s, task.id, `检测到非本任务的外部挂单（${foreign.slice(0, 3).map(o => o.clientOrderId || o.orderId).join('、')}），已撤单并暂停`);
      return { aborted: true, filledOrSettled: false, lagged: false };
    }
    if (transientDelayed.length) {
      const attempt = sceneLagAttempts.get(task.id) ?? 0;
      sceneLagAttempts.set(task.id, attempt + 1);
      const delay = SCENE_LAG_RETRY_STEPS_MS[Math.min(attempt, SCENE_LAG_RETRY_STEPS_MS.length - 1)]!;
      sceneRetryAfter.set(task.id, at + delay);
      lastSceneReadAt.delete(task.id);
      return { aborted: false, filledOrSettled: true, lagged: true };
    }

    // Also reconcile any tracked open order that vanished from openOrdersFor (e.g. filled/expired while stream disconnected).
    const liveIds = new Set([...longOpen, ...shortOpen].map(o => o.clientOrderId));
    let needSceneRecheck = false;
    for (const order of s.listOpenOrders(task.id)) {
      if (order.state === 'open' && !liveIds.has(order.clientOrderId)) {
        const res = await settleOneOrder(s, task, order);
        if (res.filledIncreased || !res.settledNow) needSceneRecheck = true;
      }
    }

    if (needSceneRecheck || (fillSeq.get(task.id) ?? 0) !== seqBefore) {
      // Do not pair pre-fill positions with post-fill filledQty; force a clean re-read next round (L054/L089).
      sceneRetryAfter.delete(task.id);
      lastSceneReadAt.delete(task.id);
      return { aborted: false, filledOrSettled: true, lagged: false };
    }

    const longActual = longRow ? longRow.quantity : '0';
    const shortActual = shortRow ? shortRow.quantity : '0';
    let sceneCommitted = false;
    let sceneStale = false;
    let sceneLagged = false;
    s.tx(() => {
      const latest = s.getTask(task.id);
      if (!latest || TERMINAL_UNWIND_TASKS.has(latest.status)) return;
      if ((fillSeq.get(task.id) ?? 0) !== seqBefore) {
        sceneStale = true;
        return;
      }
      // L054 bounded check: anchor the 10s timeout on when position lag first began, not on previous scene timestamp.
      const sellDelta = cmp(latest.sellLong.filledQty, latest.sellLong.filledAtActualQty ?? '0') > 0
        ? sub(latest.sellLong.filledQty, latest.sellLong.filledAtActualQty ?? '0')
        : '0';
      const buyDelta = cmp(latest.buyShort.filledQty, latest.buyShort.filledAtActualQty ?? '0') > 0
        ? sub(latest.buyShort.filledQty, latest.buyShort.filledAtActualQty ?? '0')
        : '0';
      const sellExpectMax = cmp(latest.sellLong.actualQty, sellDelta) > 0 ? sub(latest.sellLong.actualQty, sellDelta) : '0';
      const buyExpectMax = cmp(latest.buyShort.actualQty, buyDelta) > 0 ? sub(latest.buyShort.actualQty, buyDelta) : '0';
      const hasLag = (!isZero(sellDelta) && cmp(longActual, sellExpectMax) > 0)
        || (!isZero(buyDelta) && cmp(shortActual, buyExpectMax) > 0);
      const lagStart = sceneLagSince.get(task.id);
      if (hasLag && (lagStart === undefined || at - lagStart < 10_000)) {
        if (lagStart === undefined) sceneLagSince.set(task.id, at);
        sceneStale = true;
        sceneLagged = true;
        return;
      }
      sceneLagSince.delete(task.id);
      sceneLagAttempts.delete(task.id);
      latest.sellLong.actualQty = longActual;
      latest.sellLong.filledAtActualQty = latest.sellLong.filledQty;
      latest.buyShort.actualQty = shortActual;
      latest.buyShort.filledAtActualQty = latest.buyShort.filledQty;
      latest.lastSceneAt = at;
      latest.updatedAt = at;
      s.updateTask(latest);
      sceneCommitted = true;
    });
    if (sceneStale || !sceneCommitted || (fillSeq.get(task.id) ?? 0) !== seqBefore) {
      const onlyLagged = sceneLagged && (fillSeq.get(task.id) ?? 0) === seqBefore;
      if (onlyLagged) {
        const attempt = sceneLagAttempts.get(task.id) ?? 0;
        sceneLagAttempts.set(task.id, attempt + 1);
        const delay = SCENE_LAG_RETRY_STEPS_MS[Math.min(attempt, SCENE_LAG_RETRY_STEPS_MS.length - 1)]!;
        sceneRetryAfter.set(task.id, at + delay);
      } else {
        sceneRetryAfter.delete(task.id);
      }
      lastSceneReadAt.delete(task.id);
      return { aborted: false, filledOrSettled: true, lagged: onlyLagged };
    }
    sceneLagAttempts.delete(task.id);
    sceneRetryAfter.delete(task.id);
    lastSceneReadAt.set(task.id, at);
    return { aborted: false, filledOrSettled: false, lagged: false };
  }

  async function tickTask(s: UnwindStore, initialTask: UnwindTaskRecord): Promise<void> {
    if (!isWriterActive() || draining) return;
    const taskId = initialTask.id;
    let task = s.getTask(taskId);
    if (!task || TERMINAL_UNWIND_TASKS.has(task.status)) return;
    clearWsWakeTimer(taskId);

    const pair = pairs().find(item => item.id === task!.pairId);
    if (task.status === 'running') {
      if (!pair || !pair.enabled) {
        const at = now();
        s.tx(() => {
          const cur = s.getTask(taskId);
          if (!cur || cur.status !== 'running') return;
          cur.status = s.listOpenOrders(taskId).length ? 'pausing' : 'paused';
          cur.reason = '配对已停用，拆单平仓已自动暂停';
          cur.updatedAt = at;
          s.updateTask(cur);
        });
      } else if (hasOpenAdl(task.pairId)) {
        const at = now();
        s.tx(() => {
          const cur = s.getTask(taskId);
          if (!cur || cur.status !== 'running') return;
          cur.status = s.listOpenOrders(taskId).length ? 'pausing' : 'paused';
          cur.reason = '检测到配对发生 ADL 事件，拆单平仓已自动撤单暂停';
          cur.updatedAt = at;
          s.updateTask(cur);
        });
        notify(`【双边拆单暂停】配对 ${task.pairId} ${task.symbol} 因触发 ADL 事件已自动撤单暂停`);
      }
    }

    task = s.getTask(taskId);
    if (!task || TERMINAL_UNWIND_TASKS.has(task.status)) return;
    if (task.status === 'running') {
      const rlAt = rateLimitUntil.get(taskId) ?? 0;
      if (rlAt > now()) return;
      rateLimitUntil.delete(taskId);
    }

    // 1. Reconcile unknown / canceling orders and stale open orders; on halted tasks never hammer exhausted orders.
    let anyFillDuringReconcile = false;
    for (const order of s.listOpenOrders(taskId)) {
      if (!isWriterActive() || draining) return;
      if (task.status === 'halted' && order.exhausted) {
        if (now() - order.updatedAt >= 30_000) {
          const res = await settleOneOrder(s, task, order, { passive: true });
          if (res.filledIncreased) anyFillDuringReconcile = true;
        }
        continue;
      }
      if (order.state === 'unknown') {
        const res = await settleOneOrder(s, task, order);
        if (res.filledIncreased) anyFillDuringReconcile = true;
      } else if (order.state === 'canceling' || task.status === 'pausing' || task.status === 'stopping' || task.status === 'halted') {
        const cancelReason = task.status === 'stopping' ? '任务结束撤单' : task.status === 'halted' ? '异常暂停撤单' : '暂停撤单';
        const res = await cancelOneOrder(s, task, order, cancelReason);
        if (res.filledIncreased) anyFillDuringReconcile = true;
      } else if (order.state === 'open' && now() - order.updatedAt >= task.config.intervalMs) {
        // Poll open orders when no fresh WS update arrived so fills trigger immediate skew adjustment.
        const res = await settleOneOrder(s, task, order);
        if (res.filledIncreased) anyFillDuringReconcile = true;
      }
    }

    task = s.getTask(taskId);
    if (!task || TERMINAL_UNWIND_TASKS.has(task.status)) return;
    const stillUnsettled = s.listOpenOrders(taskId);

    if (task.status === 'pausing' || task.status === 'stopping' || task.status === 'paused' || task.status === 'halted') {
      if (stillUnsettled.length === 0 && (task.status === 'pausing' || task.status === 'stopping')) {
        const at = now();
        const finishStatus = task.status === 'stopping' ? 'canceled' : 'paused';
        s.tx(() => {
          const cur = s.getTask(taskId);
          if (!cur || (cur.status !== 'pausing' && cur.status !== 'stopping')) return;
          if (s.listOpenOrders(taskId).length > 0) return;
          cur.status = finishStatus;
          if (finishStatus === 'canceled') cur.closedAt = at;
          cur.updatedAt = at;
          s.updateTask(cur);
        });
        if (finishStatus === 'canceled') clearTaskRuntimeState(taskId);
      }
      return;
    }

    // Never send anything while any unknown or canceling order remains unsettled.
    if (stillUnsettled.some(o => o.state === 'unknown' || o.state === 'canceling' || o.state === 'prepared' || o.state === 'sending')) {
      return;
    }

    // 2. Refresh positions & external open orders periodically or after fills.
    // During 3s position-lag backoff, skip refreshScene (12 weight) while STILL running Step 3/4 Phase A to protect any resting orders,
    // and rely on the !lastSceneReadAt.has(taskId) guard before Step 5 so no new order is placed until scene commits.
    const lastScene = lastSceneReadAt.get(taskId) ?? 0;
    const sceneRetryWaiting = !lastSceneReadAt.has(taskId) && (sceneRetryAfter.get(taskId) ?? 0) > now();
    if (anyFillDuringReconcile || !lastSceneReadAt.has(taskId) || now() - lastScene >= SCENE_REFRESH_MS) {
      if (sceneRetryWaiting) {
        if (s.listOpenOrders(taskId).length === 0) return;
      } else {
        sceneRetryAfter.delete(taskId);
        const sceneRes = await refreshScene(s, task);
        if (sceneRes.aborted) {
          // External order detected and task moved to halted; cancel our own open orders right away.
          for (const order of s.listOpenOrders(taskId)) {
            if (!isWriterActive() || draining) return;
            await cancelOneOrder(s, task, order, '检测到外部挂单，撤单暂停');
          }
          return;
        }
        if (sceneRes.filledOrSettled) {
          // Re-check unsettled after book sync or require a clean next tick before completion;
          // during L054 lag backoff, still continue to Step 3/4 Phase A to protect any resting open orders (blocked before Step 5).
          if (!sceneRes.lagged || s.listOpenOrders(taskId).length === 0) return;
        }
      }
    }

    task = s.getTask(taskId);
    if (!task || task.status !== 'running') return;

    const seqAtQuote = fillSeq.get(taskId) ?? 0;
    const sellRem = legRemaining(task.sellLong, task.quantityStep);
    const buyRem = legRemaining(task.buyShort, task.quantityStep);
    if (cmp(sellRem, task.minQuantity) < 0 && cmp(buyRem, task.minQuantity) < 0 && s.listOpenOrders(taskId).length === 0) {
      if (!lastSceneReadAt.has(taskId)) return;
      const at = now();
      let summaryText = '';
      s.tx(() => {
        const cur = s.getTask(taskId);
        if (!cur || cur.status !== 'running' || s.listOpenOrders(taskId).length > 0) return;
        cur.status = 'completed';
        cur.closedAt = at;
        cur.reason = '双边目标已全部平清';
        cur.updatedAt = at;
        s.updateTask(cur);
        const view = projectTask(cur);
        summaryText = `【双边拆单平仓完成】配对 ${cur.pairId} ${cur.symbol}：平多 ${view.sellLong.filledQty}${view.sellLong.avgPrice ? ` @ ${view.sellLong.avgPrice}` : ''}，平空 ${view.buyShort.filledQty}${view.buyShort.avgPrice ? ` @ ${view.buyShort.avgPrice}` : ''}${view.realizedSpread ? `，实现价差 ${view.realizedSpread}` : ''}`;
      });
      clearTaskRuntimeState(taskId);
      if (summaryText) notify(summaryText);
      return;
    }

    // 3. Read public depth (prefer fresh WS snapshot, fall back to REST) & compute stripped external BBO + quotes.
    const ctxBeforeDepth = quoteContext(task, now());
    const wsEntry = depthStream?.latest(task.symbol, WS_DEPTH_MAX_AGE_MS) ?? null;
    const depthRead = wsEntry
      ? { depth: wsEntry.depth, source: 'ws' as const, wsVersion: wsEntry.version, markVersion: ctxBeforeDepth.markEntry?.version ?? null }
      : { depth: await trading.depth(task.symbol, DEPTH_LIMIT, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) }), source: 'rest' as const, wsVersion: null, markVersion: null as number | null };
    const depth = depthRead.depth;
    if ((fillSeq.get(taskId) ?? 0) !== seqAtQuote) return;
    task = s.getTask(taskId);
    if (!task || task.status !== 'running') return;
    const quoteCtx = wsEntry ? ctxBeforeDepth : quoteContext(task, now());
    if (!wsEntry) depthRead.markVersion = quoteCtx.markEntry?.version ?? null;
    const currentOpen = s.listOpenOrders(taskId);
    const openSell = currentOpen.find(o => o.leg === 'sellLong' && o.state === 'open') ?? null;
    const openBuy = currentOpen.find(o => o.leg === 'buyShort' && o.state === 'open') ?? null;
    const stripped = stripForOrders(depth, openSell, openBuy);
    const quotes = computeQuotes({
      extBid: stripped.extBid,
      extAsk: stripped.extAsk,
      markPrice: quoteCtx.markPrice,
      tickSize: task.tickSize,
      minPrice: task.minPrice,
      maxPrice: task.maxPrice,
      quantityStep: task.quantityStep,
      minQuantity: task.minQuantity,
      maxQuantity: task.maxQuantity,
      minNotional: task.minNotional,
      sellRemaining: sellRem,
      buyRemaining: buyRem,
      config: { ...task.config, timeInForce: taskTimeInForce(task), markGuard: quoteCtx.markGuard },
    });

    s.tx(() => {
      const cur = s.getTask(taskId);
      if (!cur || cur.status !== 'running') return;
      cur.market = {
        extBid: stripped.extBid,
        extBidQty: stripped.extBidQty,
        extAsk: stripped.extAsk,
        extAskQty: stripped.extAskQty,
        markPrice: quoteCtx.markPrice,
        markAt: quoteCtx.markEntry?.mark.receivedAt ?? null,
        at: depth.receivedAt,
        source: depthRead.source,
      };
      cur.sellLong.pauseReason = quotes.pauseReason.sell;
      cur.buyShort.pauseReason = quotes.pauseReason.buy;
      if (cur.reason?.startsWith('轮次读取或执行异常')) cur.reason = null;
      cur.updatedAt = now();
      s.updateTask(cur);
    });

    const minRestMs = Math.max(3_000, task.config.intervalMs);
    const checkAt = now();
    const isBuyLagging = cmp(quotes.netShift, '0') > 0;
    const isSellLagging = cmp(quotes.netShift, '0') < 0;

    // 4. Phase A: Cancel stale or conflicting orders BEFORE placing anything new.
    let cancelPendingOrFilled = false;
    const sellOwnCancel = openSell
      ? shouldCancelOpenOrder({
          side: 'sell',
          orderPrice: openSell.price,
          remainingQty: sub(openSell.quantity, openSell.filledQuantity),
          createdAt: openSell.createdAt,
          now: checkAt,
          minRestMs,
          want: quotes.sell,
          extBid: stripped.extBid,
          extAsk: stripped.extAsk,
          oppositeOrderPrice: openBuy?.price ?? null,
          oppositeWantPrice: null,
          minGapTicks: task.config.minGapTicks,
          tickSize: task.tickSize,
          markPrice: quoteCtx.markPrice,
          isLagging: isSellLagging,
          tightAdverse: quoteCtx.tightAdverse,
          lastFillAt: quoteCtx.lastFillAt,
          fastRestMs: FAST_REST_MS,
        })
      : null;
    const buyOwnCancel = openBuy
      ? shouldCancelOpenOrder({
          side: 'buy',
          orderPrice: openBuy.price,
          remainingQty: sub(openBuy.quantity, openBuy.filledQuantity),
          createdAt: openBuy.createdAt,
          now: checkAt,
          minRestMs,
          want: quotes.buy,
          extBid: stripped.extBid,
          extAsk: stripped.extAsk,
          oppositeOrderPrice: openSell?.price ?? null,
          oppositeWantPrice: null,
          minGapTicks: task.config.minGapTicks,
          tickSize: task.tickSize,
          markPrice: quoteCtx.markPrice,
          isLagging: isBuyLagging,
          tightAdverse: quoteCtx.tightAdverse,
          lastFillAt: quoteCtx.lastFillAt,
          fastRestMs: FAST_REST_MS,
        })
      : null;
    const canPlaceThisRound = lastSceneReadAt.has(taskId);
    const buyWillPlace = canPlaceThisRound && (!openBuy || buyOwnCancel !== null) && quotes.buy !== null;
    const sellCancelReason = openSell
      ? (sellOwnCancel ?? (buyWillPlace
          ? shouldCancelOpenOrder({
              side: 'sell',
              orderPrice: openSell.price,
              remainingQty: sub(openSell.quantity, openSell.filledQuantity),
              createdAt: openSell.createdAt,
              now: checkAt,
              minRestMs,
              want: quotes.sell,
              extBid: stripped.extBid,
              extAsk: stripped.extAsk,
              oppositeOrderPrice: openBuy?.price ?? null,
              oppositeWantPrice: quotes.buy!.price,
              minGapTicks: task.config.minGapTicks,
              tickSize: task.tickSize,
              markPrice: quoteCtx.markPrice,
              isLagging: isSellLagging,
              tightAdverse: quoteCtx.tightAdverse,
              lastFillAt: quoteCtx.lastFillAt,
              fastRestMs: FAST_REST_MS,
            })
          : null))
      : null;
    if (openSell && sellCancelReason) {
      const res = await cancelOneOrder(s, task, openSell, sellCancelReason);
      if (!res.settled || res.filledIncreased) cancelPendingOrFilled = true;
    }
    if (openBuy) {
      const latestSell = s.getOrder(openSell?.clientOrderId ?? '');
      const activeSellPrice = latestSell && !latestSell.settled ? latestSell.price : null;
      const sellWillPlaceNow = canPlaceThisRound && !activeSellPrice && quotes.sell !== null;
      const cancelReason = shouldCancelOpenOrder({
        side: 'buy',
        orderPrice: openBuy.price,
        remainingQty: sub(openBuy.quantity, openBuy.filledQuantity),
        createdAt: openBuy.createdAt,
        now: checkAt,
        minRestMs,
        want: quotes.buy,
        extBid: stripped.extBid,
        extAsk: stripped.extAsk,
        oppositeOrderPrice: activeSellPrice,
        oppositeWantPrice: sellWillPlaceNow ? quotes.sell!.price : null,
        minGapTicks: task.config.minGapTicks,
        tickSize: task.tickSize,
        markPrice: quoteCtx.markPrice,
        isLagging: isBuyLagging,
        tightAdverse: quoteCtx.tightAdverse,
        lastFillAt: quoteCtx.lastFillAt,
        fastRestMs: FAST_REST_MS,
      });
      if (cancelReason) {
        const res = await cancelOneOrder(s, task, openBuy, cancelReason);
        if (!res.settled || res.filledIncreased) cancelPendingOrFilled = true;
      }
    }

    if (cancelPendingOrFilled || (fillSeq.get(taskId) ?? 0) !== seqAtQuote || !lastSceneReadAt.has(taskId)) return;

    const isQuoteStillSafeForWs = (currentTask: UnwindTaskRecord, leg: UnwindLeg, want: QuoteLeg): boolean => {
      if (!depthStream) return true;
      const checkSafe = (): boolean => {
        const markGuard = taskMarkGuard(currentTask);
        const freshWs = depthStream.latest(currentTask.symbol, WS_DEPTH_MAX_AGE_MS);
        const freshMark = markGuard ? (depthStream.latestMark?.(currentTask.symbol, WS_MARK_MAX_AGE_MS) ?? null) : null;
        const freshMarkVersion = freshMark?.version ?? null;
        const side = leg === 'sellLong' ? 'sell' : 'buy';
        if (!freshWs) {
          if (depthRead.source !== 'ws') {
            if (!markGuard || freshMarkVersion === depthRead.markVersion) return true;
            const freshQuotes = computeQuotes({
              extBid: stripped.extBid,
              extAsk: stripped.extAsk,
              markPrice: freshMark?.mark.markPrice ?? null,
              tickSize: currentTask.tickSize,
              minPrice: currentTask.minPrice,
              maxPrice: currentTask.maxPrice,
              quantityStep: currentTask.quantityStep,
              minQuantity: currentTask.minQuantity,
              maxQuantity: currentTask.maxQuantity,
              minNotional: currentTask.minNotional,
              sellRemaining: legRemaining(currentTask.sellLong, currentTask.quantityStep),
              buyRemaining: legRemaining(currentTask.buyShort, currentTask.quantityStep),
              config: { ...currentTask.config, timeInForce: taskTimeInForce(currentTask), markGuard },
            });
            const freshWant = leg === 'sellLong' ? freshQuotes.sell : freshQuotes.buy;
            if (!freshWant || cmp(want.quantity, freshWant.quantity) > 0) return false;
            if ((side === 'buy' && cmp(want.price, freshWant.price) > 0) || (side === 'sell' && cmp(want.price, freshWant.price) < 0)) return false;
            return true;
          }
          return false;
        }
        if (depthRead.wsVersion !== null && freshWs.version === depthRead.wsVersion && (!markGuard || freshMarkVersion === depthRead.markVersion)) {
          return true;
        }
        const liveOpen = s.listOpenOrders(taskId);
        const liveSell = liveOpen.find(o => o.leg === 'sellLong' && o.state === 'open') ?? null;
        const liveBuy = liveOpen.find(o => o.leg === 'buyShort' && o.state === 'open') ?? null;
        const freshStripped = stripForOrders(freshWs.depth, liveSell, liveBuy);
        if (!freshStripped.extBid || !freshStripped.extAsk || cmp(freshStripped.extBid, freshStripped.extAsk) >= 0) return false;
        if (side === 'buy' && cmp(want.price, freshStripped.extAsk) >= 0) return false;
        if (side === 'sell' && cmp(want.price, freshStripped.extBid) <= 0) return false;
        const freshQuotes = computeQuotes({
          extBid: freshStripped.extBid,
          extAsk: freshStripped.extAsk,
          markPrice: freshMark?.mark.markPrice ?? null,
          tickSize: currentTask.tickSize,
          minPrice: currentTask.minPrice,
          maxPrice: currentTask.maxPrice,
          quantityStep: currentTask.quantityStep,
          minQuantity: currentTask.minQuantity,
          maxQuantity: currentTask.maxQuantity,
          minNotional: currentTask.minNotional,
          sellRemaining: legRemaining(currentTask.sellLong, currentTask.quantityStep),
          buyRemaining: legRemaining(currentTask.buyShort, currentTask.quantityStep),
          config: { ...currentTask.config, timeInForce: taskTimeInForce(currentTask), markGuard },
        });
        const freshWant = leg === 'sellLong' ? freshQuotes.sell : freshQuotes.buy;
        if (!freshWant || cmp(want.quantity, freshWant.quantity) > 0) return false;
        if ((side === 'buy' && cmp(want.price, freshWant.price) > 0) || (side === 'sell' && cmp(want.price, freshWant.price) < 0)) return false;
        return true;
      };
      const safe = checkSafe();
      if (!safe) scheduleWsWake(taskId);
      return safe;
    };

    // 5. Phase B & C: Place lagging leg first when skewed, otherwise sell then buy.
    const postOpen = s.listOpenOrders(taskId);
    if (postOpen.some(o => o.state !== 'open')) return;
    const orderSequence: UnwindLeg[] = cmp(quotes.netShift, '0') > 0 ? ['buyShort', 'sellLong'] : ['sellLong', 'buyShort'];
    for (const leg of orderSequence) {
      if (!isWriterActive() || draining) return;
      if ((fillSeq.get(taskId) ?? 0) !== seqAtQuote) return;
      const latestTask = s.getTask(taskId);
      if (!latestTask || latestTask.status !== 'running') return;
      const currentLegOpen = s.listOpenOrders(taskId).some(o => o.leg === leg);
      const want = leg === 'sellLong' ? quotes.sell : quotes.buy;
      if (!currentLegOpen && want) {
        if (!isQuoteStillSafeForWs(latestTask, leg, want)) return;
        await placeOneOrder(s, taskId, leg, want, { minGapTicks: latestTask.config.minGapTicks, tickSize: latestTask.tickSize });
        const after = s.getTask(taskId);
        if (!after || after.status !== 'running' || (fillSeq.get(taskId) ?? 0) !== seqAtQuote) return;
      }
    }
  }

  async function tick(): Promise<void> {
    wakePending = false;
    if (!store || !isWriterActive() || draining) {
      syncDepthSubscriptions();
      return;
    }
    const s = store;
    syncDepthSubscriptions();
    if (now() - lastPruneAt >= 3_600_000) {
      lastPruneAt = now();
      try { s.prune(now() - 90 * 86_400_000); } catch { /* ignore prune errors */ }
    }
    for (const task of s.listActiveTasks()) {
      if (!isWriterActive() || draining) break;
      try {
        await tickTask(s, task);
      } catch (error) {
        const msg = errText(error);
        const errAt = now();
        if (isBudgetOrRateLimitError(error)) {
          rateLimitUntil.set(task.id, errAt + BUDGET_ERROR_BACKOFF_MS);
        }
        log(`ASTER 双边拆单任务 ${task.id.slice(0, 8)} 轮次出错：${msg}`);
        s.tx(() => {
          const cur = s.getTask(task.id);
          if (cur && !TERMINAL_UNWIND_TASKS.has(cur.status) && cur.status !== 'halted') {
            cur.reason = `轮次读取或执行异常（${msg}），稍后自动重试`;
            cur.updatedAt = errAt;
            s.updateTask(cur);
          }
        });
      }
    }
    rebuildLegacyFills(s);
    syncDepthSubscriptions();
  }

  function nextWaitMs(): number {
    if (!store) return 5_000;
    const active = store.listActiveTasks().filter(t => t.status === 'running' || t.status === 'pausing' || t.status === 'stopping' || store!.listOpenOrders(t.id).length > 0);
    if (!active.length) return 5_000;
    const at = now();
    let minWait = Number.POSITIVE_INFINITY;
    for (const t of active) {
      const open = store.listOpenOrders(t.id);
      if (t.status === 'halted') {
        const rlAt = rateLimitUntil.get(t.id) ?? 0;
        if (open.some(o => !o.exhausted)) {
          minWait = Math.min(minWait, rlAt > at ? Math.max(1_000, rlAt - at) : 1_000);
        } else {
          minWait = Math.min(minWait, 30_000);
        }
        continue;
      }
      if (t.status === 'pausing' || t.status === 'stopping' || open.some(o => o.state !== 'open')) {
        const rlAt = rateLimitUntil.get(t.id) ?? 0;
        minWait = Math.min(minWait, rlAt > at ? Math.max(1_000, rlAt - at) : 1_000);
        continue;
      }
      const rlAt = rateLimitUntil.get(t.id) ?? 0;
      if (rlAt > at) {
        minWait = Math.min(minWait, Math.max(1_000, rlAt - at));
        continue;
      }
      if (!lastSceneReadAt.has(t.id)) {
        const retryAt = sceneRetryAfter.get(t.id) ?? 0;
        const retryWait = retryAt > at ? Math.max(100, retryAt - at) : SCENE_IMMEDIATE_RETRY_MS;
        minWait = Math.min(minWait, open.length > 0 ? Math.min(t.config.intervalMs, retryWait) : retryWait);
        continue;
      }
      minWait = Math.min(minWait, t.config.intervalMs);
    }
    return Number.isFinite(minWait) ? minWait : 5_000;
  }

  function withCommand<T>(s: UnwindStore, kind: string, requestId: string, payload: { session: string } & Record<string, string>, work: () => { taskId: string; response: T }): T & { duplicate: boolean } {
    const digest = commandDigest({ kind, ...payload });
    const sessionDigest = commandDigest(payload.session);
    return s.tx(() => {
      const existing = s.getCommand(requestId);
      if (existing) {
        if (existing.kind !== kind || existing.digest !== digest) {
          throw new ContractError(409, 'request_reused', '请求编号已被用于其他操作');
        }
        // Only an authenticated exact replay can bind a receipt written by the old binary.
        if (existing.sessionDigest === null) s.bindCommandSession(requestId, sessionDigest);
        return { ...(JSON.parse(existing.responseJson) as T), duplicate: true };
      }
      const { taskId, response } = work();
      s.saveCommand({ requestId, kind, digest, taskId, acceptedAt: now(), responseJson: JSON.stringify(response), sessionDigest });
      return { ...response, duplicate: false };
    });
  }

  const views: UnwindViews = {
    command(requestId, session) {
      checkSession(session);
      const id = text(requestId, '请求编号', UUID);
      const s = requireStore(), row = s.getCommand(id);
      if (!row || row.sessionDigest !== commandDigest(session)) return null;
      const task = s.getTask(row.taskId);
      return { kind: row.kind, taskId: row.taskId, acceptedAt: row.acceptedAt, task: task && projectTask(task) };
    },
    state(pairId: string): UnwindStateView {
      const validPair = text(pairId, '配对编号', PAIR_ID);
      const pair = pairs().find(item => item.id === validPair) ?? null;
      if (!store) {
        return {
          available: false, error: storeError ?? '拆单数据库未打开', pairId: validPair,
          pairEnabled: pair?.enabled ?? false, hasOpenAdl: hasOpenAdl(validPair),
          defaults: DEFAULT_UNWIND_PARAMS, candidates: [], activeTask: null, activeOrders: [], recentTasks: [],
        };
      }
      const active = store.getActiveTaskForPair(validPair);
      const recent = store.listTasksForPair(validPair, 12);
      return {
        available: true,
        error: recent.errors.length ? recent.errors.join('。') : null,
        pairId: validPair,
        pairEnabled: pair?.enabled ?? false,
        hasOpenAdl: hasOpenAdl(validPair),
        defaults: DEFAULT_UNWIND_PARAMS,
        candidates: candidatesForPair(validPair),
        activeTask: active ? projectTask(active) : null,
        activeOrders: active ? store.listTaskOrders(active.id, 60).map(projectOrder) : [],
        recentTasks: recent.tasks.filter(t => t.id !== active?.id).map(projectTask),
      };
    },

    taskOrders(taskId, query) {
      const id = text(taskId, '任务编号', UUID).toLowerCase();
      const page = parseOrderPage(query.cursor, query.limit);
      const s = requireStore();
      const task = s.getTask(id);
      if (!task) {
        throw new ContractError(404, 'unwind_task_unavailable', `该拆单任务不存在或已超过 ${UNWIND_RETENTION_DAYS} 天保留期被清理，逐笔委托不可用`);
      }
      const result = s.pageTaskOrders(id, page.cursor, page.limit);
      const totals = s.taskOrderTotals(id, result.upto, UNWIND_ORDER_TOTALS_SCAN_LIMIT);
      return {
        available: true,
        retentionDays: UNWIND_RETENTION_DAYS,
        task: projectTask(task),
        final: task.status === 'completed' || task.status === 'canceled',
        total: totals.total,
        limit: page.limit,
        orders: result.orders.map(projectTaskOrder),
        nextCursor: result.next ? encodeOrderCursor(result.next) : null,
        legTotals: totals.legs,
        legTotalsNote: totals.legs ? null : `委托超过 ${UNWIND_ORDER_TOTALS_SCAN_LIMIT} 笔，未逐笔汇总，各腿合计未知`,
      };
    },

    async preview(body: unknown, session: string): Promise<UnwindPreviewView> {
      checkSession(session);
      const s = requireStore();
      if (!isWriterActive() || draining) throw new ContractError(503, 'not_ready', '服务当前不可下单');
      const input = parseUnwindPreviewRequest(body);
      const pair = pairs().find(item => item.id === input.pairId);
      if (!pair) throw new ContractError(404, 'pair_not_found', `未找到配对 ${input.pairId}`);
      if (pair.long === pair.short) throw new ContractError(409, 'same_account', '配对两侧子账号相同，不能启动双边拆单平仓');
      if (!pair.enabled) throw new ContractError(409, 'pair_disabled', '配对已停用，请先启用配对后再拆单平仓');
      if (hasOpenAdl(pair.id)) throw new ContractError(409, 'adl_open', '该配对正在处理 ADL 事件，暂不能启动拆单平仓');
      if (s.getActiveTaskForPair(pair.id)) throw new ContractError(409, 'unwind_active', '该配对已有未结束的拆单平仓任务');

      const callOpt = { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) };
      const rule = await trading.limitRule(input.symbol, callOpt);
      const config = parseUnwindConfig(input.config, rule);
      if (config.timeInForce === 'HIDDEN') {
        if (!rule.supportsHidden) throw new ContractError(409, 'not_tradable', `${input.symbol} 当前不支持 LIMIT + HIDDEN 隐藏单交易`);
      } else if (!rule.supportsGtx) {
        throw new ContractError(409, 'not_tradable', `${input.symbol} 当前不支持 LIMIT + GTX 交易`);
      }

      const [sceneA, sceneB, depth] = await Promise.all([
        readAccountScene(pair.long, input.symbol, callOpt),
        readAccountScene(pair.short, input.symbol, callOpt),
        trading.depth(input.symbol, DEPTH_LIMIT, callOpt),
      ]);
      if (sceneA.open.length || sceneB.open.length) {
        throw new ContractError(409, 'open_orders_exist', `${input.symbol} 当前在子账号已有未成交挂单，请先撤销后再预览启动`);
      }
      const at = now();
      const snapA = parseAsterPositions(sceneA.positionsRaw, pair.long, at, CLOCK_TOLERANCE_MS);
      const snapB = parseAsterPositions(sceneB.positionsRaw, pair.short, at, CLOCK_TOLERANCE_MS);
      const aLong = pickOpposingPosition(snapA.positions, input.symbol, 'long');
      const aShort = pickOpposingPosition(snapA.positions, input.symbol, 'short');
      const bLong = pickOpposingPosition(snapB.positions, input.symbol, 'long');
      const bShort = pickOpposingPosition(snapB.positions, input.symbol, 'short');
      if ((aLong && aShort) || (bLong && bShort)) {
        throw new ContractError(409, 'ambiguous_position', `配对两侧在 ${input.symbol} 同时存在多空双向仓位，无法确认拆单方向`);
      }

      let longAccountId: string;
      let shortAccountId: string;
      let longPairSide: 'long' | 'short';
      let shortPairSide: 'long' | 'short';
      let longRow: AsterPosition;
      let shortRow: AsterPosition;
      if (aLong && bShort) {
        longAccountId = pair.long;
        shortAccountId = pair.short;
        longPairSide = 'long';
        shortPairSide = 'short';
        longRow = aLong;
        shortRow = bShort;
      } else if (bLong && aShort) {
        longAccountId = pair.short;
        shortAccountId = pair.long;
        longPairSide = 'short';
        shortPairSide = 'long';
        longRow = bLong;
        shortRow = aShort;
      } else {
        throw new ContractError(409, 'no_opposing_positions', `配对两侧未同时持有 ${input.symbol} 多仓与空仓`);
      }

      const longAligned = floorToStep(longRow.quantity, rule.quantityStep);
      const shortAligned = floorToStep(shortRow.quantity, rule.quantityStep);
      if (cmp(longAligned, rule.minQuantity) < 0 || cmp(shortAligned, rule.minQuantity) < 0) {
        throw new ContractError(409, 'below_min_qty', `${input.symbol} 持仓对齐步长后不足最小下单量 ${rule.minQuantity}`);
      }

      let sellTargetQty: string;
      let buyTargetQty: string;
      if (config.mode === 'symmetric') {
        const maxSym = min(longAligned, shortAligned);
        const picked = config.targetQty ?? maxSym;
        if (cmp(picked, maxSym) > 0) throw new ContractError(400, 'invalid_value', `对称平仓目标量 ${picked} 超过两侧较小可平持仓 ${maxSym}`);
        sellTargetQty = picked;
        buyTargetQty = picked;
      } else {
        sellTargetQty = longAligned;
        buyTargetQty = shortAligned;
      }

      const stripped = stripOwnBook(depth, {});
      if (!stripped.extBid || !stripped.extAsk || !stripped.extBidQty || !stripped.extAskQty || cmp(stripped.extBid, stripped.extAsk) >= 0) {
        throw new ContractError(409, 'book_unavailable', `${input.symbol} 当前盘口无效或无深度，暂不能预览`);
      }
      if (!isZero(rule.minNotional) && cmp(mul(config.clipQty, stripped.extBid), rule.minNotional) < 0 && (cmp(sellTargetQty, config.clipQty) >= 0 || cmp(buyTargetQty, config.clipQty) >= 0)) {
        throw new ContractError(400, 'invalid_value', `单笔挂单量 ${config.clipQty} 按当前盘口估算名义金额不足交易所最小要求 ${rule.minNotional} ${rule.quoteAsset}`);
      }

      const previewMarkEntry = depthStream?.latestMark?.(input.symbol, WS_MARK_MAX_AGE_MS) ?? null;
      const previewMark = previewMarkEntry?.mark.markPrice ?? longRow.markPrice ?? null;
      const initial = computeQuotes({
        extBid: stripped.extBid,
        extAsk: stripped.extAsk,
        markPrice: config.markGuard !== false ? previewMark : null,
        tickSize: rule.tickSize,
        minPrice: rule.minPrice,
        maxPrice: rule.maxPrice,
        quantityStep: rule.quantityStep,
        minQuantity: rule.minQuantity,
        maxQuantity: rule.maxQuantity,
        minNotional: rule.minNotional,
        sellRemaining: sellTargetQty,
        buyRemaining: buyTargetQty,
        config,
      });

      const previewId = randomUUID();
      const expiresAt = now() + UNWIND_PREVIEW_TTL_MS;
      const preview: StoredPreview = {
        previewId,
        session,
        pairId: pair.id,
        symbol: input.symbol,
        quoteAsset: rule.quoteAsset,
        expiresAt,
        config,
        rule,
        longAccountId,
        shortAccountId,
        longPairSide,
        shortPairSide,
        longQty: longRow.quantity,
        longPositionSide: longRow.positionSide,
        shortQty: shortRow.quantity,
        shortPositionSide: shortRow.positionSide,
        sellTargetQty,
        buyTargetQty,
        initialGap: sub(shortRow.quantity, longRow.quantity),
        extBid: stripped.extBid,
        extBidQty: stripped.extBidQty,
        extAsk: stripped.extAsk,
        extAskQty: stripped.extAskQty,
        markPrice: previewMark,
        spread: sub(stripped.extAsk, stripped.extBid),
        initialQuotes: {
          sellPrice: initial.sell?.price ?? null,
          sellQty: initial.sell?.quantity ?? null,
          buyPrice: initial.buy?.price ?? null,
          buyQty: initial.buy?.quantity ?? null,
          pauseReason: initial.pauseReason,
        },
        notes: [
          config.timeInForce === 'HIDDEN'
            ? '当前选用隐藏单 (LIMIT + HIDDEN) 只减仓限价单：盘口深度不可见，读取盘口后不做己方挂单深度扣除；与 GTX 互斥且无 Post-Only 保护，发单在途跳穿可能直接吃单。'
            : '全程仅发送 Post-Only (LIMIT + GTX) 只减仓限价单，绝不主动市价吃单，并自动剥离己方可见挂单深度。',
          config.markGuard !== false
            ? '已开启标记价防毒流：优先通过 100ms 盘口 + 标记价 WS 合并流实时约束报价与撤单（异常时自动回退 500ms 流或盘口中点约束），并按比例让领先侧退后、落后侧成交后立即追平。'
            : '当前已关闭标记价防毒流：仅按外部盘口报价与改价（仍保留 100ms 盘口联动与成交后立即追平）。',
          `强制保持卖单价 − 买单价 ≥ ${config.minGapTicks} 个跳动点（${mul(String(config.minGapTicks), rule.tickSize)} ${rule.quoteAsset}）防自成交；遇配对停用、ADL、外部挂单或连续 15 次拒单自动撤单暂停。`,
        ],
      };

      for (const [key, item] of previews) {
        if (item.expiresAt <= now()) previews.delete(key);
      }
      while (previews.size >= MAX_PREVIEWS) previews.delete(previews.keys().next().value!);
      previews.set(previewId, preview);

      const { session: _s, longAccountId: _l, shortAccountId: _sh, ...publicView } = preview;
      return publicView;
    },

    start(body: unknown, session: string) {
      checkSession(session);
      const s = requireStore();
      const raw = exactKeys(body, ['requestId', 'previewId']);
      const requestId = text(raw.requestId, '请求编号', UUID);
      const previewId = text(raw.previewId, '预览编号', UUID);

      let startedMsg = '';
      const result = withCommand<{ task: UnwindTaskView }>(s, 'start', requestId, { previewId, session }, () => {
        if (!isWriterActive() || draining) throw new ContractError(503, 'not_ready', '服务当前不可启动任务');
        const preview = previews.get(previewId);
        if (!preview || preview.session !== session || preview.expiresAt <= now()) {
          throw new ContractError(409, 'preview_invalid', '预览已过期或不属于当前会话，请重新预览');
        }
        const pair = pairs().find(item => item.id === preview.pairId);
        if (!pair || !pair.enabled) throw new ContractError(409, 'pair_disabled', '配对已停用，请先启用配对');
        const expectedLong = preview.longPairSide === 'long' ? pair.long : pair.short;
        const expectedShort = preview.shortPairSide === 'short' ? pair.short : pair.long;
        if (expectedLong !== preview.longAccountId || expectedShort !== preview.shortAccountId) {
          throw new ContractError(409, 'pair_changed', '配对账户已变化，请重新预览');
        }
        if (hasOpenAdl(pair.id)) throw new ContractError(409, 'adl_open', '该配对正在处理 ADL 事件，暂不能启动拆单平仓');
        if (s.getActiveTaskForPair(pair.id)) throw new ContractError(409, 'unwind_active', '该配对已有未结束的拆单平仓任务');

        const at = now();
        const taskId = randomUUID();
        const task: UnwindTaskRecord = {
          id: taskId,
          pairId: preview.pairId,
          symbol: preview.symbol,
          quoteAsset: preview.quoteAsset,
          tickSize: preview.rule.tickSize,
          quantityStep: preview.rule.quantityStep,
          minQuantity: preview.rule.minQuantity,
          maxQuantity: preview.rule.maxQuantity,
          minNotional: preview.rule.minNotional,
          minPrice: preview.rule.minPrice,
          maxPrice: preview.rule.maxPrice,
          status: 'running',
          config: preview.config,
          sellLong: {
            accountId: preview.longAccountId,
            pairSide: preview.longPairSide,
            positionSide: preview.longPositionSide,
            initialQty: preview.longQty,
            targetQty: preview.sellTargetQty,
            actualQty: preview.longQty,
            filledAtActualQty: '0',
            filledQty: '0',
            filledNotional: '0',
            missingFillPrice: false,
            pauseReason: preview.initialQuotes.pauseReason.sell,
          },
          buyShort: {
            accountId: preview.shortAccountId,
            pairSide: preview.shortPairSide,
            positionSide: preview.shortPositionSide,
            initialQty: preview.shortQty,
            targetQty: preview.buyTargetQty,
            actualQty: preview.shortQty,
            filledAtActualQty: '0',
            filledQty: '0',
            filledNotional: '0',
            missingFillPrice: false,
            pauseReason: preview.initialQuotes.pauseReason.buy,
          },
          market: {
            extBid: preview.extBid,
            extBidQty: preview.extBidQty,
            extAsk: preview.extAsk,
            extAskQty: preview.extAskQty,
            markPrice: preview.markPrice,
            markAt: preview.markPrice ? at : null,
            at,
            source: 'rest',
          },
          reason: null,
          consecutiveGtxMisses: 0,
          lastSceneAt: at,
          createdAt: at,
          updatedAt: at,
          closedAt: null,
        };
        s.insertTask(task);
        previews.delete(previewId);
        const guardTag = taskMarkGuard(task) ? ' · 标记价防毒流' : '';
        startedMsg = `【双边拆单启动】配对 ${task.pairId} ${task.symbol}（${task.config.mode === 'flatten' ? '双边全平' : '对称减仓'} · ${taskTimeInForce(task)}${guardTag}）：平多目标 ${task.sellLong.targetQty}，平空目标 ${task.buyShort.targetQty}，单笔 ${task.config.clipQty}，最大净敞口 ${task.config.maxImbalanceQty}`;
        return { taskId, response: { task: projectTask(task) } };
      });
      if (!result.duplicate && startedMsg) {
        syncDepthSubscriptions();
        notify(startedMsg);
        wake();
      }
      return result;
    },

    pause(taskId: string, body: unknown, session: string) {
      checkSession(session);
      const s = requireStore();
      const id = text(taskId, '任务编号', UUID);
      const raw = exactKeys(body, ['requestId']);
      const requestId = text(raw.requestId, '请求编号', UUID);
      const result = withCommand<{ task: UnwindTaskView }>(s, 'pause', requestId, { taskId: id, session }, () => {
        const task = s.getTask(id);
        if (!task) throw new ContractError(404, 'not_found', '找不到该拆单平仓任务');
        if (TERMINAL_UNWIND_TASKS.has(task.status)) throw new ContractError(409, 'task_finished', '任务已结束，不能再暂停');
        if (task.status === 'running') {
          const hasOpen = s.listOpenOrders(id).length > 0;
          task.status = hasOpen ? 'pausing' : 'paused';
          task.reason = hasOpen ? '操作者请求暂停，正在撤销挂单' : '操作者手动暂停';
          task.updatedAt = now();
          s.updateTask(task);
        }
        return { taskId: id, response: { task: projectTask(task) } };
      });
      if (!result.duplicate) {
        sceneRetryAfter.delete(id);
        sceneLagAttempts.delete(id);
        lastFillAtByTask.delete(id);
        rateLimitUntil.delete(id);
        clearWsWakeTimer(id);
        syncDepthSubscriptions();
        wake();
      }
      return result;
    },

    resume(taskId: string, body: unknown, session: string) {
      checkSession(session);
      const s = requireStore();
      const id = text(taskId, '任务编号', UUID);
      const raw = exactKeys(body, ['requestId']);
      const requestId = text(raw.requestId, '请求编号', UUID);
      const result = withCommand<{ task: UnwindTaskView }>(s, 'resume', requestId, { taskId: id, session }, () => {
        if (!isWriterActive() || draining) throw new ContractError(503, 'not_ready', '服务当前不可继续运行');
        const task = s.getTask(id);
        if (!task) throw new ContractError(404, 'not_found', '找不到该拆单平仓任务');
        if (task.status !== 'paused' && task.status !== 'halted') throw new ContractError(409, 'invalid_state', '只有已暂停或异常暂停的任务可以继续');
        if (s.listOpenOrders(id).length > 0) throw new ContractError(409, 'orders_pending', '仍有未结清挂单正在撤单或核对，请稍等结清后再继续');
        const pair = pairs().find(item => item.id === task.pairId);
        if (!pair || !pair.enabled) throw new ContractError(409, 'pair_disabled', '配对未启用，不能继续拆单平仓');
        const expectedLong = (task.sellLong.pairSide ?? 'long') === 'long' ? pair.long : pair.short;
        const expectedShort = (task.buyShort.pairSide ?? 'short') === 'short' ? pair.short : pair.long;
        if (expectedLong !== task.sellLong.accountId || expectedShort !== task.buyShort.accountId) {
          throw new ContractError(409, 'pair_changed', '配对子账号已变化，请结束原任务后重新预览启动');
        }
        if (hasOpenAdl(task.pairId)) throw new ContractError(409, 'adl_open', '配对正在处理 ADL 事件，不能继续拆单平仓');
        task.status = 'running';
        task.reason = null;
        task.consecutiveGtxMisses = 0;
        task.updatedAt = now();
        s.updateTask(task);
        lastSceneReadAt.delete(id);
        sceneLagSince.delete(id);
        sceneRetryAfter.delete(id);
        sceneLagAttempts.delete(id);
        lastFillAtByTask.delete(id);
        rateLimitUntil.delete(id);
        lastWsWakeAt.delete(id);
        return { taskId: id, response: { task: projectTask(task) } };
      });
      if (!result.duplicate) {
        clearWsWakeTimer(id);
        syncDepthSubscriptions();
        wake();
      }
      return result;
    },

    cancel(taskId: string, body: unknown, session: string) {
      checkSession(session);
      const s = requireStore();
      const id = text(taskId, '任务编号', UUID);
      const raw = exactKeys(body, ['requestId']);
      const requestId = text(raw.requestId, '请求编号', UUID);
      const result = withCommand<{ task: UnwindTaskView }>(s, 'cancel', requestId, { taskId: id, session }, () => {
        const task = s.getTask(id);
        if (!task) throw new ContractError(404, 'not_found', '找不到该拆单平仓任务');
        if (TERMINAL_UNWIND_TASKS.has(task.status)) return { taskId: id, response: { task: projectTask(task) } };
        const unsettled = s.listOpenOrders(id);
        if (unsettled.length > 0) {
          const cancelAt = now();
          for (const ord of unsettled) {
            if (ord.exhausted || ord.cancels > 0 || ord.queries > 0 || ord.unknownMissingReads > 0 || ord.cancelNotSentSince !== null || ord.state === 'unknown') {
              s.updateOrder({
                ...ord,
                exhausted: false,
                exhaustedAt: null,
                cancels: 0,
                queries: 0,
                unknownMissingReads: 0,
                cancelNotSentSince: null,
                ...(ord.state === 'unknown' ? { recoveryStartedAt: cancelAt } : {}),
                updatedAt: cancelAt,
              });
            }
          }
          task.status = 'stopping';
          task.reason = '操作者请求结束，正在核对并撤销挂单';
        } else {
          const at = now();
          task.status = 'canceled';
          task.closedAt = at;
          task.reason = '操作者手动结束任务';
        }
        task.updatedAt = now();
        s.updateTask(task);
        return { taskId: id, response: { task: projectTask(task) } };
      });
      if (!result.duplicate) {
        if (result.task.status === 'canceled') clearTaskRuntimeState(id);
        else {
          sceneRetryAfter.delete(id);
          sceneLagAttempts.delete(id);
          rateLimitUntil.delete(id);
          clearWsWakeTimer(id);
        }
        syncDepthSubscriptions();
        wake();
      }
      return result;
    },

    failure(error: unknown) {
      if (error instanceof UnwindTaskDataError) return { status: 503, body: { code: 'unwind_task_corrupt', message: error.message }, internal: true };
      if (error instanceof ContractError) return { status: error.status, body: { code: error.code, message: error.message }, internal: false };
      if (error instanceof VenueError) return { status: 502, body: { code: 'venue_error', message: error.message }, internal: false };
      return { status: 500, body: { code: 'internal', message: '双边拆单模块内部错误' }, internal: true };
    },
  };

  async function shutdown(waitMs = 10_000): Promise<void> {
    draining = true;
    wake();
    const deadline = Date.now() + waitMs;
    while (runningLoop && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!store) return;
    const s = store;
    if (isWriterActive()) {
      for (const task of s.listActiveTasks()) {
        for (const order of s.listOpenOrders(task.id)) {
          if (order.state !== 'open' && order.state !== 'canceling') continue;
          if (Date.now() >= deadline) break;
          try {
            const res = await trading.cancelOrder(order.accountId, order.symbol, order.clientOrderId, {
              signal: AbortSignal.timeout(Math.min(SHUTDOWN_CANCEL_TIMEOUT_MS, Math.max(500, deadline - Date.now()))),
              beforeSend: assertWriter,
            });
            if ('missing' in res) {
              await settleOneOrder(s, task, order);
            } else {
              s.tx(() => {
                const cur = s.getOrder(order.clientOrderId);
                if (!cur) return;
                if (cur.settled) {
                  recordSettledPrice(s, cur, res);
                  return;
                }
                const applied = applyReportToOrder(cur, res, now());
                s.updateOrder(applied.order);
                const latest = s.getTask(task.id);
                if (latest && applied.fillChanged) {
                  updateLegFillTotals(s, latest, cur, applied.order);
                  s.updateTask(latest);
                }
              });
            }
          } catch (error) {
            log(`停服撤单失败（${order.clientOrderId}）：${errText(error)}`);
          }
        }
        const at = now();
        let failedNotice: string | null = null;
        s.tx(() => {
          const cur = s.getTask(task.id);
          if (!cur || TERMINAL_UNWIND_TASKS.has(cur.status)) return;
          const remaining = s.listOpenOrders(task.id).length;
          if (cur.status === 'running' || cur.status === 'pausing') {
            if (remaining === 0) {
              cur.status = 'paused';
              cur.reason = '服务停止，已撤销挂单';
            } else {
              cur.status = 'pausing';
              cur.reason = '服务停止期间仍有未结清挂单，重启后继续核对撤单';
              failedNotice = `【双边拆单停服告警】配对 ${cur.pairId} ${cur.symbol} 停服撤单未全部结清（余 ${remaining} 笔）`;
            }
            cur.updatedAt = at;
            s.updateTask(cur);
          }
        });
        if (failedNotice) notify(failedNotice);
      }
    }
    unsubscribeOrders();
    unsubscribeDepth();
    unsubscribeMark();
    clearAllWsWakeTimers();
    lastFillAtByTask.clear();
    sceneLagAttempts.clear();
    depthStream?.close();
    store.close();
    store = null;
  }

  return {
    views,
    tick,
    nextWaitMs,
    beginStop() {
      draining = true;
      clearAllWsWakeTimers();
      syncDepthSubscriptions();
      wake();
    },
    async loop(context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void> {
      runningLoop = true;
      try {
        while (!context.stopped() && !draining) {
          await tick();
          if (context.stopped() || draining) break;
          await pauseFor(nextWaitMs(), context.stopped);
        }
      } finally {
        runningLoop = false;
      }
      await shutdown(10_000);
    },
    shutdown,
    close() {
      draining = true;
      clearAllWsWakeTimers();
      lastFillAtByTask.clear();
      sceneLagAttempts.clear();
      wake();
      unsubscribeOrders();
      unsubscribeDepth();
      unsubscribeMark();
      depthStream?.close();
      store?.close();
      store = null;
    },
  };
}
