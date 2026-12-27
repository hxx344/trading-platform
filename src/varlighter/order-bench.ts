// DEX 价差下单测速模块（docs/dexspread.md 第 26 节，R3）：
// - 通过远价买单 IOC 零成交探针（far_ioc，reduceOnly: false）在实盘同一连接器与 nonce 队列上测量各场所下单耗时；
// - 测速前自动记录公共 REST 基线延时与 Entropy 的 userAbstraction 账户模式（统一账户 unifiedAccount vs 标准分账 default/disabled）；
// - 严格防冲突：共享实盘 VenueTrader 队列、2^46 起独立 clientId 号段、不记入 entropy_cost、禁止同标的活跃持仓并发、$30 硬上限、
//   意外成交或结果未知立即中止并告警、连续 3 次前置拒绝提前结束且不混入成功分布（L039、L202、L203、L206、L212）。
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { anySignal } from '../any-signal.mjs';
import { writeDexChange, type DexCommandWrite } from '../dex/command-write.ts';
import { isOrderBenchRequestId } from '../dex/order-bench-receipt.ts';
import { cleanEntropyMode, entropyAccountModeLabel } from './accounts.ts';
import { ENTROPY_ENDPOINTS, LIGHTER_ENDPOINTS, readJson, type FetchLike } from './feeds.ts';
import { floatToWire } from './hyperliquid.ts';
import { median, quantile } from './lead.ts';
import type { LiveAlert } from './live.ts';
import { accountHashOf, type LiveKeys, type LiveKeysStore } from './livekeys.ts';
import { VENUE_NAMES, type MarketSpec } from './model.ts';
import { cloidOf, IOC_MISS_TEXT, scrub, type AloPlaceOutcome, type CancelOutcome, type OrderConfirmSource, type OrderOutcome, type OrderStatusInspect, type OrderSubmitTransport, type VenueOrder, type VenueTrader } from './orders.ts';
import { roundHyperliquidPrice, roundTo } from './plan.ts';
import type {
  OrderBenchClassification,
  OrderBenchLatencyStatsView,
  OrderBenchLegacyView,
  OrderBenchMakerCalibrationView,
  OrderBenchMarketOption,
  OrderBenchMethod,
  OrderBenchPendingView,
  OrderBenchProbeView,
  OrderBenchReceiptView,
  OrderBenchRunStatus,
  OrderBenchRunView,
  OrderBenchStartView,
  OrderBenchSummaryView,
  OrderBenchVenue,
  OrderBenchVenueView,
  OrderBenchView,
} from './views.ts';

export const ORDER_BENCH_RUNTIME_KEY = 'orderBenchRuntime';
export const ORDER_BENCH_HISTORY_KEY = 'orderBenchHistory';
const ORDER_BENCH_ACTIVE_KEY = 'orderBenchActive';
export const ORDER_BENCH_PENDING_KEY = 'orderBenchPending';
export const ORDER_BENCH_REVIEWED_KEY = 'orderBenchReviewedThrough';
export const ORDER_BENCH_VENUES: readonly OrderBenchVenue[] = ['entropy', 'lighter', 'rh'];
export const ORDER_BENCH_METHODS: readonly OrderBenchMethod[] = ['far_ioc', 'far_alo_cancel'];
export const ORDER_BENCH_MAX_COUNT = 10;
export const ORDER_BENCH_MIN_INTERVAL_MS = 500;
export const ORDER_BENCH_MAX_INTERVAL_MS = 10_000;
export const ORDER_BENCH_MIN_OFFSET_BPS = 100;
export const ORDER_BENCH_MAX_OFFSET_BPS = 500;
export const ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS = 300;
export const ORDER_BENCH_MIN_CANCEL_DELAY_MS = 100;
export const ORDER_BENCH_MAX_CANCEL_DELAY_MS = 3_000;
export const ORDER_BENCH_MAX_NOTIONAL_USD = 30;
export const ORDER_BENCH_HISTORY_LIMIT = 30;
export const ORDER_BENCH_QUOTE_MAX_AGE_MS = 15_000;
export const BENCH_CLIENT_ID_BASE = 2 ** 46;
const PROBE_TIMEOUT_MS = 15_000;
const SHUTDOWN_CANCEL_GRACE_MS = 4_000;
const BASELINE_TIMEOUT_MS = 8_000;
const MAX_CONSECUTIVE_REJECTED = 3;
const MAX_ALERTS = 20;
const ALO_CANCEL_MAX_ATTEMPTS = 3;
const ALO_CANCEL_RETRY_DELAYS_MS = [200, 500] as const;
const ALO_STATUS_POLL_DELAYS_MS = [0, 250, 500] as const;
const ALO_UNKNOWN_POLL_DELAYS_MS = [0, 250] as const;
const CHAIN_TS_BACK_SKEW_MS = 5_000;
const CHAIN_TS_FORWARD_MAX_MS = 60_000;
const SYMBOL_RE = /^[A-Za-z0-9._-]{1,24}$/;
const receiptKey = (requestId: string) => `orderBenchReceipt:${requestId}`;
export const BENCH_CLIENT_ID_MAX = 2 ** 47 - 1;
const MAX_CLIENT_ID = BENCH_CLIENT_ID_MAX;
const benchId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > BENCH_CLIENT_ID_BASE && value <= MAX_CLIENT_ID;
const highWater = (value: unknown): value is number => value === BENCH_CLIENT_ID_BASE || benchId(value);

export class OrderBenchError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface OrderBenchRequest {
  requestId?: string;
  venue: OrderBenchVenue;
  symbol: string;
  probeType: OrderBenchMethod;
  cancelDelayMs?: number;
  count: number;
  intervalMs: number;
  offsetBps: number;
  note: string;
}

interface OrderBenchAcceptance {
  runId: string;
  acceptedAt: number;
  fingerprint: string;
}

export interface OrderBenchStore {
  file?: string;
  state<T>(key: string): T | null;
  setState(key: string, value: unknown, at: number): void;
  saveLiveState?(key: string, value: unknown, at: number): void;
  writeLiveTransaction?(work: () => void): void;
  event?(at: number, kind: string, symbol: string | null, message: string): void;
}

export interface OrderBenchQuote {
  bid: number;
  ask: number;
  at: number;
}

export interface OrderBenchDeps {
  store: OrderBenchStore;
  openGate?: import('../shared/loss-gate-lease.ts').LossGateOpenGate;
  keys: LiveKeysStore | null;
  now: () => number;
  monoNow: () => number;
  log: (line: string) => void;
  fetchImpl: FetchLike;
  trader: (venue: OrderBenchVenue, keys: LiveKeys) => VenueTrader;
  venueProblem: (venue: OrderBenchVenue) => string | null;
  markets: (venue: OrderBenchVenue) => readonly MarketSpec[];
  market: (venue: OrderBenchVenue, symbol: string) => MarketSpec | undefined;
  quote: (venue: OrderBenchVenue, symbol: string) => OrderBenchQuote | null;
  hasActivePosition: (venue: OrderBenchVenue, symbol: string) => boolean;
  privateWsSubscribed: (venue: 'lighter' | 'rh') => boolean;
  entropyWsReady?: () => boolean;
  cachedAccountMode?: () => string | null;
  syncPrivateStreams?: () => void;
  pause?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /** 停服时为已挂入簿 ALO 订单保留的独立撤单保护窗毫秒数（默认 4000ms，3–5s）。 */
  shutdownCancelTimeoutMs?: number;
  stopped: () => boolean;
  stopSignal: AbortSignal;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(status: number, code: string, message: string): never {
  throw new OrderBenchError(status, code, message);
}

function readRequestId(value: unknown): string {
  if (!isOrderBenchRequestId(value)) fail(400, 'invalid_request_id', '下单测速请求编号无效');
  return value.toLowerCase();
}

function readInt(raw: unknown, name: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    fail(400, 'invalid_body', `${name} 须为 ${min} 到 ${max} 之间的整数`);
  }
  return raw as number;
}

/** 校验下单测速启动参数；confirmed 必须显式为 true。 */
export function readOrderBenchRequest(raw: unknown): OrderBenchRequest {
  if (!isRecord(raw)) fail(400, 'invalid_body', '下单测速请求格式须为对象');
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['requestId', 'venue', 'symbol', 'probeType', 'cancelDelayMs', 'count', 'intervalMs', 'offsetBps', 'note', 'confirmed']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(400, 'invalid_body', `包含未知参数 ${key.slice(0, 40)}`);
  }
  let probeType: OrderBenchMethod = 'far_ioc';
  if (obj.probeType !== undefined) {
    if (typeof obj.probeType !== 'string' || !(ORDER_BENCH_METHODS as readonly string[]).includes(obj.probeType)) {
      fail(400, 'invalid_body', '测速方式须为 far_ioc 或 far_alo_cancel');
    }
    probeType = obj.probeType as OrderBenchMethod;
  }
  if (obj.confirmed !== true) {
    fail(
      400,
      'confirmation_required',
      probeType === 'far_alo_cancel'
        ? '远价 ALO 挂撤测速会真实挂入簿再撤单，请先确认后再启动'
        : '下单测速会发送真实交易所远价 IOC 买单，请先确认后再启动',
    );
  }
  if (typeof obj.venue !== 'string' || !(ORDER_BENCH_VENUES as readonly string[]).includes(obj.venue)) {
    fail(400, 'invalid_body', '场所须为 entropy、lighter 或 rh');
  }
  const venue = obj.venue as OrderBenchVenue;
  if (probeType === 'far_alo_cancel' && venue !== 'entropy') {
    fail(400, 'invalid_body', '远价 ALO 挂撤测速仅支持 Entropy 场所');
  }
  if (probeType === 'far_ioc' && obj.cancelDelayMs !== undefined) {
    fail(400, 'invalid_body', '远价 IOC 模式不支持设置撤单前驻留时间');
  }
  const cancelDelayMs = probeType === 'far_alo_cancel'
    ? readInt(obj.cancelDelayMs, '撤单前驻留（毫秒）', ORDER_BENCH_MIN_CANCEL_DELAY_MS, ORDER_BENCH_MAX_CANCEL_DELAY_MS, ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS)
    : undefined;
  const symbol = typeof obj.symbol === 'string' ? obj.symbol.trim() : '';
  if (!SYMBOL_RE.test(symbol)) fail(400, 'invalid_body', '标的代码无效');
  const count = readInt(obj.count, '测速次数', 1, ORDER_BENCH_MAX_COUNT, 5);
  const intervalMs = readInt(obj.intervalMs, '发送间隔（毫秒）', ORDER_BENCH_MIN_INTERVAL_MS, ORDER_BENCH_MAX_INTERVAL_MS, 1_500);
  const offsetBps = readInt(obj.offsetBps, '偏离买一（基点）', ORDER_BENCH_MIN_OFFSET_BPS, ORDER_BENCH_MAX_OFFSET_BPS, 300);
  let note = '';
  if (obj.note !== undefined && obj.note !== null) {
    if (typeof obj.note !== 'string') fail(400, 'invalid_body', '备注须为文本');
    const cleaned = obj.note.trim().replace(/[\r\n\t]+/g, ' ');
    if (cleaned.length > 60) fail(400, 'invalid_body', '备注最多 60 个字符');
    note = scrub(cleaned).slice(0, 60);
  }
  const requestId = obj.requestId === undefined ? undefined : readRequestId(obj.requestId);
  return {
    venue,
    symbol,
    probeType,
    ...(cancelDelayMs !== undefined && { cancelDelayMs }),
    count,
    intervalMs,
    offsetBps,
    note,
    ...(requestId && { requestId }),
  };
}

/** 计算远价买单 IOC 探针的限价、数量与估算名义额，并在发送前执行 $30 硬上限保护。 */
export function computeProbeOrder(
  venue: OrderBenchVenue,
  market: MarketSpec,
  quote: OrderBenchQuote | null,
  offsetBps: number,
  nowMs: number,
): { bid: number; ask: number; limit: number; qty: number; notionalUsd: number } {
  if (market.sizeDecimals === null || market.priceDecimals === null || market.sizeDecimals < 0 || market.priceDecimals < 0) {
    fail(400, 'invalid_market', `${VENUE_NAMES[venue]} ${market.symbol} 缺少价格或数量精度，无法测速`);
  }
  if (!quote || !(quote.bid > 0) || !(quote.ask > quote.bid)) {
    fail(400, 'no_quote', `${VENUE_NAMES[venue]} ${market.symbol} 暂无有效买卖一档报价`);
  }
  const ageMs = Math.max(0, nowMs - quote.at);
  if (ageMs > ORDER_BENCH_QUOTE_MAX_AGE_MS) {
    fail(400, 'quote_stale', `${VENUE_NAMES[venue]} ${market.symbol} 报价已过期（${Math.round(ageMs / 1000)} 秒前），请等行情刷新后再测速`);
  }
  const rawLimit = quote.bid * (1 - offsetBps / 10_000);
  const priceDecimals = market.priceDecimals;
  const sizeDecimals = market.sizeDecimals;
  const limit = venue === 'entropy' ? roundHyperliquidPrice(rawLimit, priceDecimals, false) : roundTo(rawLimit, priceDecimals, false);
  if (!Number.isFinite(limit) || !(limit > 0) || !(limit < quote.bid) || !(limit < quote.ask)) {
    fail(400, 'invalid_limit', `${VENUE_NAMES[venue]} ${market.symbol} 计算后的限价无法严格低于买卖一档，请调整偏离基点或换用其他标的`);
  }
  const targetUsd = Math.max(market.minQuote * 1.15, venue === 'entropy' ? 11.5 : 2);
  const rawQty = Math.max(targetUsd / limit, market.minBase);
  const minBaseRounded = market.minBase > 0 ? roundTo(market.minBase, sizeDecimals, true) : 0;
  const qty = Math.max(roundTo(rawQty, sizeDecimals, true), minBaseRounded);
  if (!Number.isFinite(qty) || !(qty > 0) || qty < market.minBase) {
    fail(400, 'invalid_qty', `${VENUE_NAMES[venue]} ${market.symbol} 计算后的下单数量无效`);
  }
  if (venue === 'entropy') {
    try {
      floatToWire(limit);
      floatToWire(qty);
    } catch {
      fail(400, 'invalid_precision', `Entropy ${market.symbol} 限价或数量超过 8 位小数限制`);
    }
  }
  const notionalUsd = qty * limit;
  if (!Number.isFinite(notionalUsd) || !(notionalUsd > 0)) {
    fail(400, 'invalid_notional', '估算测速名义金额无效');
  }
  if (market.minQuote > 0 && notionalUsd < market.minQuote) {
    fail(400, 'below_min_quote', `${VENUE_NAMES[venue]} ${market.symbol} 估算名义额低于最小金额要求`);
  }
  if (venue === 'entropy' && notionalUsd < 10) {
    fail(400, 'below_min_quote', `Entropy ${market.symbol} 估算名义额低于 10 USDC 最小限制`);
  }
  if (notionalUsd > ORDER_BENCH_MAX_NOTIONAL_USD) {
    fail(400, 'notional_too_large', `${VENUE_NAMES[venue]} ${market.symbol} 单笔最小名义约 $${notionalUsd.toFixed(2)}，超过 $${ORDER_BENCH_MAX_NOTIONAL_USD} 安全上限，请换用最小下单额更小的标的`);
  }
  return { bid: quote.bid, ask: quote.ask, limit, qty, notionalUsd };
}

/** 仅把走完撮合链路且零成交的回执归为正常（ok）；前置拒单（rejected）绝不混入延时分布（L203）。 */
export function classifyBenchOutcome(venue: OrderBenchVenue, outcome: OrderOutcome): OrderBenchClassification {
  if (outcome.kind === 'unknown') return 'unknown';
  if (outcome.filledQty > 0) return 'filled';
  if (venue === 'entropy') {
    return outcome.note.startsWith('未成交：') && IOC_MISS_TEXT.test(outcome.note)
      ? 'ok'
      : 'rejected';
  }
  const viaFinal = outcome.confirmSource === 'ws' || outcome.confirmSource === 'rest';
  return viaFinal && /^交易所撤销：canceled/i.test(outcome.note) ? 'ok' : 'rejected';
}

function statsOf(values: readonly number[]): OrderBenchLatencyStatsView | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p50 = quantile(sorted, 0.5) ?? sorted[0]!;
  const p90 = quantile(sorted, 0.9) ?? sorted[sorted.length - 1]!;
  return {
    n: sorted.length,
    min: sorted[0]!,
    p50: Math.round(p50 * 10) / 10,
    p90: Math.round(p90 * 10) / 10,
    max: sorted[sorted.length - 1]!,
    mean: Math.round((sum / sorted.length) * 10) / 10,
  };
}

function clampCalibrationMs(value: number): number {
  return Math.round(Math.max(0, Math.min(5_000, value)));
}

export function summarizeBenchProbes(probes: readonly OrderBenchProbeView[], method: OrderBenchMethod = 'far_ioc'): OrderBenchSummaryView {
  const ok = probes.filter(p => p.classification === 'ok');
  const rejected = probes.filter(p => p.classification === 'rejected');
  const filled = probes.filter(p => p.classification === 'filled');
  const unknown = probes.filter(p => p.classification === 'unknown');
  const prepValues = ok.map(p => p.prepMs).filter((v): v is number => v !== null && Number.isFinite(v));
  const httpValues = ok.map(p => p.httpMs).filter((v): v is number => v !== null && Number.isFinite(v));
  const totalValues = ok.map(p => p.totalMs).filter(v => Number.isFinite(v));
  const firstIsOk = probes[0]?.classification === 'ok';
  const warmOk = firstIsOk ? ok.slice(1) : ok;
  const warmTotal = warmOk.map(p => p.totalMs).filter(v => Number.isFinite(v));
  const warmHttp = warmOk.map(p => p.httpMs).filter((v): v is number => v !== null && Number.isFinite(v));
  const warmTotalMed = median(warmTotal);
  const warmHttpMed = median(warmHttp);
  const confirmSources = { sync: 0, ws: 0, rest: 0 };
  const submitTransports = { ws: 0, http: 0 };
  for (const p of ok) {
    if (p.confirmSource === 'ws') confirmSources.ws++;
    else if (p.confirmSource === 'rest') confirmSources.rest++;
    else if (p.confirmSource === 'sync') confirmSources.sync++;
    if (p.submitTransport === 'ws') submitTransports.ws++;
    else if (p.submitTransport === 'http') submitTransports.http++;
  }
  const base: OrderBenchSummaryView = {
    attempted: probes.length,
    okCount: ok.length,
    rejectedCount: rejected.length,
    filledCount: filled.length,
    unknownCount: unknown.length,
    prepMs: statsOf(prepValues),
    httpMs: statsOf(httpValues),
    totalMs: statsOf(totalValues),
    coldTotalMs: firstIsOk ? probes[0]!.totalMs : null,
    warmMedianTotalMs: warmTotalMed !== null ? Math.round(warmTotalMed * 10) / 10 : null,
    warmMedianHttpMs: warmHttpMed !== null ? Math.round(warmHttpMed * 10) / 10 : null,
    confirmSources,
    submitTransports,
  };
  const isAlo = method === 'far_alo_cancel' || probes.some(p => p.placeAckMs !== undefined || p.cancelAckMs !== undefined);
  if (!isAlo) return base;

  const numOf = (getter: (p: OrderBenchProbeView) => number | null | undefined): number[] =>
    ok.map(getter).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const placePrepMs = statsOf(numOf(p => p.placePrepMs));
  const placeAckMs = statsOf(numOf(p => p.placeAckMs));
  const cancelPrepMs = statsOf(numOf(p => p.cancelPrepMs));
  const cancelAckMs = statsOf(numOf(p => p.cancelAckMs));
  const placeSendToChainMs = statsOf(numOf(p => p.placeSendToChainMs));
  const placeChainToAckMs = statsOf(numOf(p => p.placeChainToAckMs));
  const cancelSendToChainMs = statsOf(numOf(p => p.cancelSendToChainMs));
  const cancelChainToAckMs = statsOf(numOf(p => p.cancelChainToAckMs));
  const covered = ok.filter(
    p => typeof p.placeSendToChainMs === 'number' && Number.isFinite(p.placeSendToChainMs)
      && typeof p.cancelSendToChainMs === 'number' && Number.isFinite(p.cancelSendToChainMs),
  ).length;
  const chainCoverage = { covered, total: ok.length };

  let makerCalibration: OrderBenchMakerCalibrationView | null = null;
  if (ok.length > 0) {
    const chainP50s = [placeSendToChainMs?.p50, placeChainToAckMs?.p50, cancelSendToChainMs?.p50, cancelChainToAckMs?.p50]
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const clockSkewSuspected = chainP50s.some(v => v <= 0);
    const hasReliableChain = covered > 0 && !clockSkewSuspected && placeSendToChainMs !== null && placeChainToAckMs !== null && cancelSendToChainMs !== null;
    if (hasReliableChain) {
      makerCalibration = {
        sampleCount: ok.length,
        chainSampleCount: covered,
        clockSkewSuspected: false,
        simPlaceLatencyMs: clampCalibrationMs(placeSendToChainMs.p50),
        simCancelLatencyMs: clampCalibrationMs(cancelSendToChainMs.p50),
        simFillNotifyMs: clampCalibrationMs(placeChainToAckMs.p50),
        simHedgeLatencyMs: null,
        note: '基于链上时间戳单向拆解 P50 估算；对冲腿 simHedgeLatencyMs 请参考 Lighter/RH 远价 IOC 实测确认 P50',
      };
    } else {
      makerCalibration = {
        sampleCount: ok.length,
        chainSampleCount: covered,
        clockSkewSuspected,
        simPlaceLatencyMs: placeAckMs ? clampCalibrationMs(placeAckMs.p50 * 0.65) : null,
        simCancelLatencyMs: cancelAckMs ? clampCalibrationMs(cancelAckMs.p50 * 0.65) : null,
        simFillNotifyMs: placeAckMs ? clampCalibrationMs(placeAckMs.p50 * 0.35) : null,
        simHedgeLatencyMs: null,
        note: clockSkewSuspected
          ? '检测到本机与交易所时钟存在偏移（单向中位数 <= 0 ms），已回退按往返受理 P50 比例（65% / 35%）估算；对冲腿请参考 Lighter/RH 远价 IOC 确认 P50'
          : '未取得完整链上时间戳，已回退按往返受理 P50 比例（65% / 35%）估算；对冲腿请参考 Lighter/RH 远价 IOC 确认 P50',
      };
    }
  }

  return {
    ...base,
    placePrepMs,
    placeAckMs,
    cancelPrepMs,
    cancelAckMs,
    placeSendToChainMs,
    placeChainToAckMs,
    cancelSendToChainMs,
    cancelChainToAckMs,
    chainCoverage,
    makerCalibration,
  };
}

function pauseAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(!signal.aborted);
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function cloneStats(stats: OrderBenchLatencyStatsView | null | undefined): OrderBenchLatencyStatsView | null | undefined {
  if (stats === undefined) return undefined;
  return stats ? { ...stats } : null;
}

function cloneRun(run: OrderBenchRunView): OrderBenchRunView {
  return {
    ...run,
    summary: {
      ...run.summary,
      prepMs: run.summary.prepMs ? { ...run.summary.prepMs } : null,
      httpMs: run.summary.httpMs ? { ...run.summary.httpMs } : null,
      totalMs: run.summary.totalMs ? { ...run.summary.totalMs } : null,
      confirmSources: { ...run.summary.confirmSources },
      submitTransports: run.summary.submitTransports ? { ...run.summary.submitTransports } : { ws: 0, http: 0 },
      ...(run.summary.placePrepMs !== undefined ? { placePrepMs: cloneStats(run.summary.placePrepMs) } : {}),
      ...(run.summary.placeAckMs !== undefined ? { placeAckMs: cloneStats(run.summary.placeAckMs) } : {}),
      ...(run.summary.cancelPrepMs !== undefined ? { cancelPrepMs: cloneStats(run.summary.cancelPrepMs) } : {}),
      ...(run.summary.cancelAckMs !== undefined ? { cancelAckMs: cloneStats(run.summary.cancelAckMs) } : {}),
      ...(run.summary.placeSendToChainMs !== undefined ? { placeSendToChainMs: cloneStats(run.summary.placeSendToChainMs) } : {}),
      ...(run.summary.placeChainToAckMs !== undefined ? { placeChainToAckMs: cloneStats(run.summary.placeChainToAckMs) } : {}),
      ...(run.summary.cancelSendToChainMs !== undefined ? { cancelSendToChainMs: cloneStats(run.summary.cancelSendToChainMs) } : {}),
      ...(run.summary.cancelChainToAckMs !== undefined ? { cancelChainToAckMs: cloneStats(run.summary.cancelChainToAckMs) } : {}),
      ...(run.summary.chainCoverage !== undefined ? { chainCoverage: run.summary.chainCoverage ? { ...run.summary.chainCoverage } : null } : {}),
      ...(run.summary.makerCalibration !== undefined ? { makerCalibration: run.summary.makerCalibration ? { ...run.summary.makerCalibration } : null } : {}),
    },
    probes: run.probes.map(p => ({ ...p })),
  };
}

const normalizeBenchSymbol = (venue: OrderBenchVenue, symbol: string): string =>
  venue === 'entropy' && symbol.startsWith('io:') ? symbol.slice(3).toUpperCase() : symbol.toUpperCase();

function isOrderBenchVenue(value: unknown): value is OrderBenchVenue {
  return value === 'entropy' || value === 'lighter' || value === 'rh';
}

function parseOrderBenchStatus(value: unknown): OrderBenchRunStatus {
  return value === 'running' || value === 'completed' || value === 'stopped' || value === 'aborted'
    ? value
    : 'completed';
}

function parseLatencyStats(raw: unknown): OrderBenchLatencyStatsView | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.n !== 'number' || !Number.isFinite(raw.n)
    || typeof raw.min !== 'number' || !Number.isFinite(raw.min)
    || typeof raw.p50 !== 'number' || !Number.isFinite(raw.p50)
    || typeof raw.p90 !== 'number' || !Number.isFinite(raw.p90)
    || typeof raw.max !== 'number' || !Number.isFinite(raw.max)
    || typeof raw.mean !== 'number' || !Number.isFinite(raw.mean)
  ) return null;
  return { n: raw.n, min: raw.min, p50: raw.p50, p90: raw.p90, max: raw.max, mean: raw.mean };
}

function parseChainCoverage(raw: unknown): { covered: number; total: number } | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.covered !== 'number' || !Number.isFinite(raw.covered) || typeof raw.total !== 'number' || !Number.isFinite(raw.total)) {
    return null;
  }
  return { covered: raw.covered, total: raw.total };
}

function parseMakerCalibration(raw: unknown): OrderBenchMakerCalibrationView | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.sampleCount !== 'number' || !Number.isFinite(raw.sampleCount)
    || typeof raw.chainSampleCount !== 'number' || !Number.isFinite(raw.chainSampleCount)
    || typeof raw.clockSkewSuspected !== 'boolean'
    || typeof raw.note !== 'string'
  ) return null;
  const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    sampleCount: raw.sampleCount,
    chainSampleCount: raw.chainSampleCount,
    clockSkewSuspected: raw.clockSkewSuspected,
    simPlaceLatencyMs: optNum(raw.simPlaceLatencyMs),
    simCancelLatencyMs: optNum(raw.simCancelLatencyMs),
    simFillNotifyMs: optNum(raw.simFillNotifyMs),
    simHedgeLatencyMs: null,
    note: raw.note,
  };
}

function parseOrderBenchSummary(raw: Record<string, unknown>): OrderBenchSummaryView {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const rawCs = isRecord(raw.confirmSources) ? raw.confirmSources : {};
  const rawSt = isRecord(raw.submitTransports) ? raw.submitTransports : {};
  return {
    attempted: num(raw.attempted),
    okCount: num(raw.okCount),
    rejectedCount: num(raw.rejectedCount),
    filledCount: num(raw.filledCount),
    unknownCount: num(raw.unknownCount),
    prepMs: parseLatencyStats(raw.prepMs),
    httpMs: parseLatencyStats(raw.httpMs),
    totalMs: parseLatencyStats(raw.totalMs),
    coldTotalMs: optNum(raw.coldTotalMs),
    warmMedianTotalMs: optNum(raw.warmMedianTotalMs),
    warmMedianHttpMs: optNum(raw.warmMedianHttpMs),
    confirmSources: {
      sync: num(rawCs.sync),
      ws: num(rawCs.ws),
      rest: num(rawCs.rest),
    },
    submitTransports: {
      ws: num(rawSt.ws),
      http: num(rawSt.http),
    },
    ...(raw.placePrepMs !== undefined ? { placePrepMs: parseLatencyStats(raw.placePrepMs) } : {}),
    ...(raw.placeAckMs !== undefined ? { placeAckMs: parseLatencyStats(raw.placeAckMs) } : {}),
    ...(raw.cancelPrepMs !== undefined ? { cancelPrepMs: parseLatencyStats(raw.cancelPrepMs) } : {}),
    ...(raw.cancelAckMs !== undefined ? { cancelAckMs: parseLatencyStats(raw.cancelAckMs) } : {}),
    ...(raw.placeSendToChainMs !== undefined ? { placeSendToChainMs: parseLatencyStats(raw.placeSendToChainMs) } : {}),
    ...(raw.placeChainToAckMs !== undefined ? { placeChainToAckMs: parseLatencyStats(raw.placeChainToAckMs) } : {}),
    ...(raw.cancelSendToChainMs !== undefined ? { cancelSendToChainMs: parseLatencyStats(raw.cancelSendToChainMs) } : {}),
    ...(raw.cancelChainToAckMs !== undefined ? { cancelChainToAckMs: parseLatencyStats(raw.cancelChainToAckMs) } : {}),
    ...(raw.chainCoverage !== undefined ? { chainCoverage: parseChainCoverage(raw.chainCoverage) } : {}),
    ...(raw.makerCalibration !== undefined ? { makerCalibration: parseMakerCalibration(raw.makerCalibration) } : {}),
  };
}

function readBenchRuns(raw: unknown): OrderBenchRunView[] {
  if (!Array.isArray(raw)) return [];
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const optNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const optStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  const optBool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  const list: OrderBenchRunView[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || !isOrderBenchVenue(item.venue) || typeof item.symbol !== 'string') continue;
    if (!Array.isArray(item.probes) || !isRecord(item.summary)) continue;
    const probes = item.probes.filter((p): p is OrderBenchProbeView =>
      isRecord(p) && typeof p.seq === 'number' && typeof p.clientId === 'number' && Number.isFinite(p.totalMs),
    );
    const method: OrderBenchMethod = item.method === 'far_alo_cancel' ? 'far_alo_cancel' : 'far_ioc';
    const summary = parseOrderBenchSummary(item.summary);
    list.push({
      id: item.id,
      venue: item.venue,
      venueName: typeof item.venueName === 'string' ? item.venueName : VENUE_NAMES[item.venue],
      symbol: item.symbol,
      method,
      ...(item.cancelDelayMs !== undefined ? { cancelDelayMs: optNum(item.cancelDelayMs) } : {}),
      count: num(item.count),
      intervalMs: num(item.intervalMs),
      offsetBps: num(item.offsetBps),
      note: typeof item.note === 'string' ? item.note : '',
      status: parseOrderBenchStatus(item.status),
      startedAt: num(item.startedAt),
      finishedAt: optNum(item.finishedAt),
      infoRttMs: optNum(item.infoRttMs),
      ...(item.setupMs !== undefined ? { setupMs: optNum(item.setupMs) } : {}),
      accountMode: optStr(item.accountMode),
      accountModeLabel: optStr(item.accountModeLabel),
      privateWsSubscribed: optBool(item.privateWsSubscribed),
      ...(item.entropyWsReady !== undefined ? { entropyWsReady: optBool(item.entropyWsReady) } : {}),
      unexpectedFill: item.unexpectedFill === true,
      unknownOutcome: item.unknownOutcome === true,
      error: optStr(item.error),
      summary,
      probes,
    });
    if (list.length >= ORDER_BENCH_HISTORY_LIMIT) break;
  }
  return list;
}

function loadHistory(store: OrderBenchStore): OrderBenchRunView[] {
  try {
    return readBenchRuns(store.state<unknown>(ORDER_BENCH_HISTORY_KEY));
  } catch {
    return [];
  }
}

// Transitional on-disk arrays had no reviewed-through number. Stream only their settlement evidence;
// regular starts and migrations directly from v0.133.0 never open this reader.
function readBenchSettlements(file: string | undefined): { settled: Set<number>; verified: number } {
  const settled = new Set<number>();
  let verified = BENCH_CLIENT_ID_BASE;
  if (!file || file === ':memory:') return { settled, verified };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT message FROM events WHERE kind = 'order-bench' AND (
      message GLOB '已人工核对并结清，*' OR message GLOB '原订单终态确认零成交，*' OR message GLOB '已人工核对所有原账户的旧版测速记录，*')`);
    for (const row of rows.iterate()) {
      if (typeof row.message !== 'string') continue;
      const single = /^(?:已人工核对并结清|原订单终态确认零成交)，.+ 订单 (\d+)，原账户指纹 /.exec(row.message);
      const group = /^已人工核对所有原账户的旧版测速记录，待核对起号 \d+，确认最高自编号 (\d+)$/.exec(row.message);
      if (single && benchId(Number(single[1]))) settled.add(Number(single[1]));
      if (group && highWater(Number(group[1]))) verified = Math.max(verified, Number(group[1]));
    }
  } finally { db.close(); }
  return { settled, verified };
}

export function createOrderBencher(deps: OrderBenchDeps) {
  const { store, now, monoNow, log, fetchImpl, stopSignal } = deps;
  const sleep = deps.pause ?? pauseAbortable;
  let history: OrderBenchRunView[] = loadHistory(store);
  const durable = store.saveLiveState ?? store.setState;
  let pending: OrderBenchPendingView[] = [];
  let legacy: OrderBenchLegacyView | null = null;
  let ledgerProblem: string | null = null;
  let lastClientId = BENCH_CLIENT_ID_BASE, runtimeUnknown = false, runtimeId: number | null = null;
  for (const run of history) for (const probe of run.probes) {
    if (benchId(probe.clientId)) lastClientId = Math.max(lastClientId, probe.clientId);
  }
  try {
    const runtime = store.state<unknown>(ORDER_BENCH_RUNTIME_KEY);
    if (isRecord(runtime) && highWater(runtime.lastClientId)) {
      runtimeId = runtime.lastClientId;
      lastClientId = Math.max(lastClientId, runtimeId);
    }
    else runtimeUnknown = runtime !== null || history.length > 0;
  } catch { runtimeUnknown = true; }
  const ledger = (items: OrderBenchPendingView[]) => legacy ? { version: 2, pending: items, legacy } : items;
  function together(commit: () => void) {
    if (store.writeLiveTransaction) store.writeLiveTransaction(commit);
    else commit();
  }
  function savePending(next: OrderBenchPendingView[], command?: DexCommandWrite, reference = '') {
    writeDexChange(command, reference, () => durable(ORDER_BENCH_PENDING_KEY, ledger(next), now()));
    pending = next;
  }
  function settlePending(item: OrderBenchPendingView, detail: string, command?: DexCommandWrite) {
    const next = pending.filter(p => p.clientId !== item.clientId), at = now();
    const commit = () => {
      durable(ORDER_BENCH_PENDING_KEY, ledger(next), at);
      store.event?.(at, 'order-bench', item.symbol, `${detail}，${VENUE_NAMES[item.venue]} ${item.symbol} 订单 ${item.clientId}，原账户指纹 ${item.accountHash ?? '未保存'}`);
    };
    writeDexChange(command, String(item.clientId), () => together(commit));
    pending = next;
    const alertIdx = benchAlerts.findIndex(alert => alert.key === `orderbench:pending:${item.clientId}`);
    if (alertIdx !== -1) benchAlerts.splice(alertIdx, 1);
  }
  try {
    let stored = store.state<unknown>(ORDER_BENCH_PENDING_KEY);
    const hasLedger = stored !== null;
    if (hasLedger) {
      if (isRecord(stored) && stored.version === 2 && isRecord(stored.legacy)) {
        const gap = stored.legacy;
        if (!benchId(gap.firstClientId) || !highWater(gap.knownHighWater)
          || !(gap.lastClientId === null || benchId(gap.lastClientId) && gap.lastClientId >= gap.firstClientId && gap.lastClientId <= gap.knownHighWater)) throw new Error('旧测速缺口无效');
        legacy = { firstClientId: gap.firstClientId, lastClientId: gap.lastClientId, knownHighWater: gap.knownHighWater };
        lastClientId = Math.max(lastClientId, legacy.knownHighWater);
        stored = stored.pending;
      }
      if (!Array.isArray(stored) || !stored.every(p => isRecord(p) && benchId(p.clientId)
        && ORDER_BENCH_VENUES.includes(p.venue as OrderBenchVenue) && typeof p.symbol === 'string' && SYMBOL_RE.test(p.symbol)
        && (p.accountHash === null || typeof p.accountHash === 'string' && /^[a-f0-9]{16}$/.test(p.accountHash))
        && (p.marketId === null || Number.isSafeInteger(p.marketId)) && (p.coin === null || typeof p.coin === 'string')
        && typeof p.qty === 'number' && p.qty > 0 && typeof p.limit === 'number' && p.limit > 0 && Number.isFinite(p.sentAt)
        && ['pending', 'unknown', 'filled'].includes(String(p.status)) && (p.filledQty === null || typeof p.filledQty === 'number' && p.filledQty >= 0))
        || new Set(stored.map(p => p.clientId)).size !== stored.length) throw new Error('记录格式无效');
      pending = stored as OrderBenchPendingView[];
      for (const p of pending) lastClientId = Math.max(lastClientId, p.clientId);
    }
    let marker: unknown;
    try { marker = store.state<unknown>(ORDER_BENCH_REVIEWED_KEY); } catch { marker = undefined; }
    const invalidMarker = marker !== null && (!highWater(marker) || !hasLedger || marker > lastClientId);
    // 过渡版本会写结清事件，但即使库里已有新版水位，也不会推进它。
    const previousProof = hasLedger && (marker !== lastClientId || invalidMarker) && lastClientId > BENCH_CLIENT_ID_BASE
      ? readBenchSettlements(store.file) : null;
    const reviewed = Math.max(!invalidMarker && highWater(marker) ? marker : BENCH_CLIENT_ID_BASE,
      legacy?.knownHighWater ?? BENCH_CLIENT_ID_BASE, previousProof?.verified ?? BENCH_CLIENT_ID_BASE);
    for (const id of previousProof?.settled ?? []) lastClientId = Math.max(lastClientId, id);
    lastClientId = Math.max(lastClientId, reviewed);
    runtimeUnknown ||= invalidMarker || (runtimeId ?? BENCH_CLIENT_ID_BASE) < lastClientId;
    const previousGap = legacy;
    const recorded = new Set(pending.map(p => p.clientId));
    for (const id of previousProof?.settled ?? []) recorded.add(id);
    const known = new Set(recorded);
    for (const run of history) for (const p of run.probes) {
      if (!benchId(p.clientId) || p.clientId <= reviewed || !ORDER_BENCH_VENUES.includes(run.venue) || !SYMBOL_RE.test(run.symbol)
        || !(Number.isFinite(p.qty) && p.qty > 0 && Number.isFinite(p.limit) && p.limit > 0 && Number.isFinite(p.sentAt))
        || !['ok', 'rejected', 'filled', 'unknown'].includes(p.classification)) continue;
      if (!recorded.has(p.clientId) && (p.classification === 'filled' || p.classification === 'unknown')) {
        pending.push({ clientId: p.clientId, venue: run.venue, symbol: run.symbol, accountHash: null, marketId: null,
          coin: null, sentAt: p.sentAt, qty: p.qty, limit: p.limit, status: p.classification, filledQty: null });
        recorded.add(p.clientId);
      }
      known.add(p.clientId);
    }
    // Only the bounded history and known orders are examined, even if a legacy counter jumped by billions.
    let next = reviewed + 1, firstMissing: number | null = null, lastMissing: number | null = null;
    for (const id of [...known].filter(id => id > reviewed && id <= lastClientId).sort((a, b) => a - b)) {
      if (id > next) { firstMissing ??= next; lastMissing = id - 1; }
      next = id + 1;
    }
    if (next <= lastClientId) { firstMissing ??= next; lastMissing = lastClientId; }
    if (legacy || runtimeUnknown || firstMissing !== null) {
      legacy = {
        firstClientId: Math.min(legacy?.firstClientId ?? MAX_CLIENT_ID, firstMissing ?? (runtimeUnknown ? Math.min(next, MAX_CLIENT_ID) : MAX_CLIENT_ID)),
        lastClientId: runtimeUnknown || legacy?.lastClientId === null ? null : Math.max(legacy?.lastClientId ?? 0, lastMissing ?? 0),
        knownHighWater: lastClientId,
      };
    }
    if (!hasLedger || marker !== lastClientId || runtimeUnknown && previousGap?.lastClientId !== null) {
      const at = now();
      together(() => {
        durable(ORDER_BENCH_PENDING_KEY, ledger(pending), at);
        durable(ORDER_BENCH_REVIEWED_KEY, lastClientId, at);
      });
    }
  } catch {
    ledgerProblem = '测速未决记录读取失败，已停止新开仓和测速。请从备份核对并修复记录';
    log(`varlighter: ${ledgerProblem}`);
  }
  let savedRunProblem: string | null = null;
  // A started run is never resumed after restart. Its separately journaled probes still require their original checks.
  try {
    const saved = store.state<unknown>(ORDER_BENCH_ACTIVE_KEY);
    if (saved !== null) {
      const [run] = readBenchRuns(saved);
      if (!run || run.status !== 'running') throw new Error('测速启动记录无效');
      const at = now();
      const aborted: OrderBenchRunView = { ...run, status: 'aborted', finishedAt: at, error: 'DEX 服务重启，测速已中止。请按原单核对待核对测速记录' };
      const restored = [aborted, ...history.filter(item => item.id !== run.id)].slice(0, ORDER_BENCH_HISTORY_LIMIT);
      together(() => {
        durable(ORDER_BENCH_HISTORY_KEY, restored, at);
        durable(ORDER_BENCH_ACTIVE_KEY, null, at);
      });
      history = restored;
    }
  } catch {
    savedRunProblem = '测速历史恢复失败，新测速已暂停。原测速订单仍可逐笔核对';
    log(`varlighter: ${savedRunProblem}`);
  }
  let runSeq = 0;
  let activeRun: OrderBenchRunView | null = null;
  let activeStop: AbortController | null = null;
  let activeShutdownStop: AbortController | null = null;
  let activeShutdownGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeStopRequested = false;
  let activePromise: Promise<void> | null = null;
  const shutdownCancelGraceMs = Math.max(100, deps.shutdownCancelTimeoutMs ?? SHUTDOWN_CANCEL_GRACE_MS);
  const clearShutdownGraceTimer = () => {
    if (activeShutdownGraceTimer) {
      clearTimeout(activeShutdownGraceTimer);
      activeShutdownGraceTimer = null;
    }
  };
  const armShutdownGrace = (run: OrderBenchRunView | null, shutdownCtrl: AbortController | null, immediate = false) => {
    if (!shutdownCtrl || shutdownCtrl.signal.aborted) return;
    if (immediate || run?.method !== 'far_alo_cancel') {
      clearShutdownGraceTimer();
      shutdownCtrl.abort();
      return;
    }
    if (activeShutdownGraceTimer) return;
    activeShutdownGraceTimer = setTimeout(() => {
      activeShutdownGraceTimer = null;
      shutdownCtrl.abort();
    }, shutdownCancelGraceMs);
    activeShutdownGraceTimer.unref?.();
  };
  const benchAlerts: LiveAlert[] = [];
  if (legacy) pushAlert('orderbench:legacy', '【DEX 测速单待核对】旧版测速缺少订单记录，请到下单测速页核对原账户');
  for (const item of pending) pushAlert(`orderbench:pending:${item.clientId}`, `【DEX 测速单待核对】${VENUE_NAMES[item.venue]} ${item.symbol} 自编号 ${item.clientId}，请在下单测速页核对`);

  function pushAlert(key: string, text: string): void {
    if (benchAlerts.some(item => item.key === key)) return;
    benchAlerts.push({ key, text });
    if (benchAlerts.length > MAX_ALERTS) benchAlerts.shift();
  }

  function saveHistory(at: number, tracked = false): void {
    try {
      if (tracked) {
        together(() => {
          durable(ORDER_BENCH_HISTORY_KEY, history, at);
          durable(ORDER_BENCH_ACTIVE_KEY, null, at);
        });
      } else {
        store.setState(ORDER_BENCH_HISTORY_KEY, history, at);
      }
    } catch (error) {
      if (tracked) savedRunProblem = '测速收尾状态未保存，请重启 DEX 后核对原任务';
      log(`varlighter: 下单测速历史保存失败：${scrub(error instanceof Error ? error.message : String(error))}`);
    }
  }

  function findMarket(venue: OrderBenchVenue, symbol: string): MarketSpec | undefined {
    const direct = deps.market(venue, symbol);
    if (direct) return direct;
    const upper = symbol.toUpperCase();
    return deps.markets(venue).find(m => m.symbol.toUpperCase() === upper);
  }

  async function measureBaseline(venue: OrderBenchVenue, marketId: number, signal: AbortSignal): Promise<{ infoRttMs: number | null; note: string | null }> {
    const t0 = monoNow();
    try {
      if (venue === 'entropy') {
        await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signal, 256 * 1024, {}, { type: 'perpDexs' });
      } else {
        await readJson(fetchImpl, `${LIGHTER_ENDPOINTS[venue].rest}/orderBookDetails?market_id=${marketId}`, signal, 512 * 1024, {});
      }
      return { infoRttMs: Math.max(0, Math.round(monoNow() - t0)), note: null };
    } catch (error) {
      return { infoRttMs: null, note: `基线接口探测失败：${scrub(error instanceof Error ? error.message : String(error))}` };
    }
  }

  async function probeEntropyMode(address: string, signal: AbortSignal): Promise<{ mode: string | null; label: string | null; note: string | null }> {
    try {
      const raw = await readJson(fetchImpl, ENTROPY_ENDPOINTS.info, signal, 64 * 1024, {}, { type: 'userAbstraction', user: address });
      const mode = cleanEntropyMode(raw);
      if (!mode) return { mode: null, label: null, note: 'Entropy 账户模式应答格式无效' };
      return { mode, label: entropyAccountModeLabel(mode), note: null };
    } catch (error) {
      return { mode: null, label: null, note: `账户模式读取失败：${scrub(error instanceof Error ? error.message : String(error))}` };
    }
  }

  function validateChainTs(chainAt: number | null, sendAt: number | null): number | null {
    if (chainAt === null || sendAt === null || !Number.isFinite(chainAt) || !Number.isFinite(sendAt)) return null;
    if (chainAt < sendAt - CHAIN_TS_BACK_SKEW_MS || chainAt > sendAt + CHAIN_TS_FORWARD_MAX_MS) return null;
    return chainAt;
  }

  async function executeAloCancelProbe(args: {
    seq: number;
    req: OrderBenchRequest;
    curMarket: MarketSpec;
    curKeys: LiveKeys;
    orderSpec: { bid: number; ask: number; limit: number; qty: number; notionalUsd: number };
    order: VenueOrder;
    clientId: number;
    sentAt: number;
    tProbeStart: number;
    runStop: AbortController;
    shutdownStop: AbortController;
    accountHash: string;
  }): Promise<{
    probe: OrderBenchProbeView;
    classification: OrderBenchClassification;
    filledQty: number | null;
    errorDetail: string;
  }> {
    const { seq, req, curMarket, curKeys, orderSpec, order, clientId, sentAt, tProbeStart, runStop, shutdownStop, accountHash } = args;
    const trader = deps.trader(req.venue, curKeys);
    const placeSignal = () => anySignal([stopSignal, shutdownStop.signal], PROBE_TIMEOUT_MS);
    // 停服期间已挂入簿或结果不明的 ALO 订单仅受 shutdownStop 与短超时保护窗约束，不绑 stopSignal，确保尽力撤单。
    const cancelSignal = () => anySignal(
      stopSignal.aborted ? [shutdownStop.signal] : [stopSignal, shutdownStop.signal],
      stopSignal.aborted ? Math.min(PROBE_TIMEOUT_MS, shutdownCancelGraceMs) : PROBE_TIMEOUT_MS,
    );
    const cancelOrder: Pick<VenueOrder, 'market' | 'clientId' | 'beforeSend'> = {
      market: curMarket,
      clientId,
      beforeSend() {
        const current = deps.keys?.read().keys;
        if (!current || accountHashOf(req.venue, current) !== accountHash || current[req.venue]?.privateKey !== curKeys[req.venue]?.privateKey) {
          throw new Error('撤单前交易凭据已变化');
        }
        if (shutdownStop.signal.aborted) {
          throw new Error('服务停机撤单保护窗已结束');
        }
      },
    };

    const tPlaceStart = monoNow();
    const prePlaceMs = Math.max(0, Math.round(tPlaceStart - tProbeStart));
    let placeRes: AloPlaceOutcome;
    try {
      if (!trader.placeAlo || !trader.cancelByCloid || !trader.queryOrderStatus) {
        throw new Error('当前场所连接器不支持远价 ALO 挂撤测速');
      }
      placeRes = await trader.placeAlo(order, placeSignal);
    } catch (error) {
      placeRes = { kind: 'unknown', reason: scrub(error instanceof Error ? error.message : String(error)) };
    }
    const tPlaceEnd = monoNow();
    const placeTotalMs = placeRes.totalMs !== undefined
      ? prePlaceMs + placeRes.totalMs
      : Math.max(0, Math.round(tPlaceEnd - tProbeStart));
    const placePrepMs = placeRes.prepMs !== undefined ? prePlaceMs + placeRes.prepMs : null;
    const placeAckMs = placeRes.kind !== 'unknown'
      ? (placeRes.httpMs ?? (placeRes.ackAt !== undefined && placeRes.sendAt !== undefined ? Math.max(0, placeRes.ackAt - placeRes.sendAt) : null))
      : null;
    const placeSendAt = placeRes.sendAt ?? sentAt;
    const placeAckAt = placeRes.kind !== 'unknown' ? (placeRes.ackAt ?? null) : null;
    const submitTransport: OrderSubmitTransport | null = placeRes.submitTransport ?? null;
    const cloid = cloidOf(clientId);

    const buildProbe = (patch: Partial<OrderBenchProbeView> & { classification: OrderBenchClassification; status: string }): OrderBenchProbeView => ({
      seq,
      sentAt,
      clientId,
      cloid,
      bid: orderSpec.bid,
      ask: orderSpec.ask,
      limit: orderSpec.limit,
      qty: orderSpec.qty,
      notionalUsd: Math.round(orderSpec.notionalUsd * 100) / 100,
      prepMs: placePrepMs,
      httpMs: placeAckMs,
      totalMs: placeTotalMs,
      confirmSource: patch.classification === 'unknown' ? null : 'sync',
      submitTransport,
      oid: placeRes.kind === 'resting' || placeRes.kind === 'filled' ? placeRes.oid : null,
      placeSendAt,
      placeAckAt,
      placePrepMs,
      placeAckMs,
      cancelSendAt: null,
      cancelAckAt: null,
      cancelPrepMs: null,
      cancelAckMs: null,
      cancelAttempts: 0,
      placeChainAt: null,
      cancelChainAt: null,
      placeSendToChainMs: null,
      placeChainToAckMs: null,
      cancelSendToChainMs: null,
      cancelChainToAckMs: null,
      chainStatus: null,
      ...patch,
    });

    if (placeRes.kind === 'rejected') {
      return {
        probe: buildProbe({ classification: 'rejected', status: placeRes.note }),
        classification: 'rejected',
        filledQty: null,
        errorDetail: placeRes.note,
      };
    }

    if (placeRes.kind === 'filled') {
      return {
        probe: buildProbe({ classification: 'filled', status: `${placeRes.note}（成交 ${placeRes.filledQty}）` }),
        classification: 'filled',
        filledQty: placeRes.filledQty,
        errorDetail: String(placeRes.filledQty),
      };
    }

    if (placeRes.kind === 'unknown') {
      let inspect: OrderStatusInspect | null = null;
      if (trader.queryOrderStatus && !shutdownStop.signal.aborted) {
        for (const delay of ALO_UNKNOWN_POLL_DELAYS_MS) {
          if (delay > 0 && !(await sleep(delay, shutdownStop.signal))) break;
          if (shutdownStop.signal.aborted) break;
          try { inspect = await trader.queryOrderStatus(order, cancelSignal); }
          catch (error) { inspect = { kind: 'unknown', reason: scrub(error instanceof Error ? error.message : String(error)) }; }
          if (inspect.kind === 'order') break;
        }
      }
      if (inspect?.kind === 'order' && inspect.filledQty > 0) {
        return {
          probe: buildProbe({
            classification: 'filled',
            oid: inspect.oid,
            chainStatus: inspect.status,
            status: `挂单结果未知但查单确认已成交 ${inspect.filledQty}（${inspect.status}）`,
          }),
          classification: 'filled',
          filledQty: inspect.filledQty,
          errorDetail: String(inspect.filledQty),
        };
      }
      let extraNote = '';
      let cancelAttempts = 0;
      let cancelAckMs: number | null = null;
      const confirmedNonWorking = inspect?.kind === 'order' && !inspect.working;
      const wasConfirmedWorking = inspect?.kind === 'order' && inspect.working;
      if (!confirmedNonWorking && trader.cancelByCloid && !shutdownStop.signal.aborted) {
        // 挂单返回未知且查单未证实已终结（仍在挂单中、索引滞后查无或查单同样失败）：立即发一次幂等减险补撤，防止遗留幽灵挂单，同时仍标 unknown 保留 pending。
        const prefix = wasConfirmedWorking ? '查单发现挂单在簿' : '查单未确认终态，已发防御性补撤';
        const tEmergCancelStart = monoNow();
        for (let attempt = 0; attempt < ALO_CANCEL_MAX_ATTEMPTS; attempt++) {
          if (attempt > 0 && !(await sleep(ALO_CANCEL_RETRY_DELAYS_MS[attempt - 1]!, shutdownStop.signal))) break;
          if (shutdownStop.signal.aborted) break;
          cancelAttempts++;
          let cRes: CancelOutcome;
          try { cRes = await trader.cancelByCloid(cancelOrder, cancelSignal); }
          catch (error) { cRes = { kind: 'unknown', reason: scrub(error instanceof Error ? error.message : String(error)) }; }
          if (cRes.kind === 'canceled') {
            cancelAckMs = Math.max(0, Math.round(monoNow() - tEmergCancelStart));
            extraNote = `；${prefix}，已立即补撤成功`;
            if (trader.queryOrderStatus && !shutdownStop.signal.aborted) {
              try {
                const post = await trader.queryOrderStatus(order, cancelSignal);
                if (post.kind === 'order') {
                  inspect = post;
                  if (post.filledQty > 0) {
                    return {
                      probe: buildProbe({
                        classification: 'filled',
                        oid: post.oid,
                        cancelAttempts,
                        cancelAckMs,
                        chainStatus: post.status,
                        status: `挂单未知后补撤核对确认成交 ${post.filledQty}（${post.status}）`,
                      }),
                      classification: 'filled',
                      filledQty: post.filledQty,
                      errorDetail: String(post.filledQty),
                    };
                  }
                }
              } catch { /* 保持 unknown */ }
            }
            break;
          }
          if (cRes.kind === 'rejected' && cRes.rateLimited) {
            extraNote = `；${prefix}，补撤限流（${cRes.note}）`;
            continue;
          }
          extraNote = `；${prefix}，补撤未确认（${cRes.kind === 'rejected' ? cRes.note : cRes.reason}）`;
          if (trader.queryOrderStatus) {
            try {
              const post = await trader.queryOrderStatus(order, cancelSignal);
              if (post.kind === 'order') {
                inspect = post;
                if (post.filledQty > 0) {
                  return {
                    probe: buildProbe({
                      classification: 'filled',
                      oid: post.oid,
                      cancelAttempts,
                      chainStatus: post.status,
                      status: `挂单未知后补撤期间确认成交 ${post.filledQty}（${post.status}）`,
                    }),
                    classification: 'filled',
                    filledQty: post.filledQty,
                    errorDetail: String(post.filledQty),
                  };
                }
                if (post.terminalCanceled && post.filledQty === 0) {
                  cancelAckMs = Math.max(0, Math.round(monoNow() - tEmergCancelStart));
                  extraNote = `；${prefix}，补撤后已确认撤销（${post.status}）`;
                  break;
                }
              }
            } catch { /* 保持 unknown */ }
          }
        }
      }
      const statusText = `挂单结果未知：${placeRes.reason}${extraNote}`;
      return {
        probe: buildProbe({
          classification: 'unknown',
          oid: inspect?.kind === 'order' ? inspect.oid : null,
          cancelAttempts,
          cancelAckMs,
          chainStatus: inspect?.kind === 'order' ? inspect.status : null,
          status: statusText,
        }),
        classification: 'unknown',
        filledQty: null,
        errorDetail: `${placeRes.reason}${extraNote}`,
      };
    }

    // 挂单已确认 resting：驻留 cancelDelayMs；用户停止或停服（runStop）仅立即结束驻留，在独立撤单保护窗内绝不跳过撤单（L212）。
    const dwellMs = req.cancelDelayMs ?? ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS;
    await sleep(dwellMs, runStop.signal);

    if (shutdownStop.signal.aborted) {
      return {
        probe: buildProbe({
          classification: 'unknown',
          status: '服务停机中断，已挂入簿的 ALO 订单尚未确认撤单，请核对交易所',
        }),
        classification: 'unknown',
        filledQty: null,
        errorDetail: '服务停机中断，撤单未确认',
      };
    }

    // L203：撤单单调计时从首次发起撤单前启动且跨重试/429 绝不重置。
    const tCancelMonoStart = monoNow();
    let cancelSendAt: number | null = null;
    let cancelAckAt: number | null = null;
    let cancelPrepMs: number | null = null;
    let cancelAckMs: number | null = null;
    let cancelAttempts = 0;
    let cancelConfirmed = false;
    let cancelConfirmedByExplicitSuccess = false;
    let cancelStatusNote = '';
    let finalInspect: OrderStatusInspect | null = null;
    let filledQtyFound: number | null = null;

    for (let attempt = 0; attempt < ALO_CANCEL_MAX_ATTEMPTS; attempt++) {
      if (attempt > 0 && !(await sleep(ALO_CANCEL_RETRY_DELAYS_MS[attempt - 1]!, shutdownStop.signal))) break;
      if (shutdownStop.signal.aborted) break;
      cancelAttempts++;
      let cRes: CancelOutcome;
      try { cRes = await trader.cancelByCloid!(cancelOrder, cancelSignal); }
      catch (error) { cRes = { kind: 'unknown', reason: scrub(error instanceof Error ? error.message : String(error)) }; }
      if (cRes.sendAt !== undefined) cancelSendAt = cRes.sendAt;
      if (cRes.kind === 'canceled') {
        cancelConfirmed = true;
        cancelConfirmedByExplicitSuccess = true;
        cancelAckAt = cRes.ackAt ?? now();
        cancelPrepMs = cRes.prepMs ?? null;
        cancelAckMs = Math.max(0, Math.round(monoNow() - tCancelMonoStart));
        cancelStatusNote = cRes.note;
        break;
      }
      if (cRes.kind === 'rejected' && cRes.rateLimited) {
        cancelStatusNote = cRes.note;
        continue;
      }
      cancelStatusNote = cRes.kind === 'rejected' ? cRes.note : cRes.reason;
      let ins: OrderStatusInspect;
      try { ins = await trader.queryOrderStatus!(order, cancelSignal); }
      catch (error) { ins = { kind: 'unknown', reason: scrub(error instanceof Error ? error.message : String(error)) }; }
      if (ins.kind === 'order') {
        finalInspect = ins;
        if (ins.filledQty > 0) {
          filledQtyFound = ins.filledQty;
          break;
        }
        if (ins.terminalCanceled && ins.filledQty === 0) {
          cancelConfirmed = true;
          cancelAckAt = now();
          cancelPrepMs = cRes.prepMs ?? null;
          cancelAckMs = Math.max(0, Math.round(monoNow() - tCancelMonoStart));
          cancelStatusNote = `撤单已由查单确认（${ins.status}）`;
          break;
        }
        if (ins.working) {
          cancelStatusNote = `撤单后查单仍挂单中（${ins.status}）`;
          continue;
        }
      }
    }

    if (filledQtyFound !== null) {
      return {
        probe: buildProbe({
          classification: 'filled',
          cancelSendAt,
          cancelAckAt,
          cancelPrepMs,
          cancelAckMs,
          cancelAttempts,
          chainStatus: finalInspect?.kind === 'order' ? finalInspect.status : null,
          status: `撤单核对期间发现意外成交 ${filledQtyFound}`,
        }),
        classification: 'filled',
        filledQty: filledQtyFound,
        errorDetail: String(filledQtyFound),
      };
    }

    if (!cancelConfirmed) {
      const reason = cancelStatusNote || '撤单未收到明确成功回执';
      return {
        probe: buildProbe({
          classification: 'unknown',
          cancelSendAt,
          cancelAckAt,
          cancelPrepMs,
          cancelAckMs,
          cancelAttempts,
          chainStatus: finalInspect?.kind === 'order' ? finalInspect.status : null,
          status: `撤单未确认：${reason}`,
        }),
        classification: 'unknown',
        filledQty: null,
        errorDetail: `撤单未确认：${reason}`,
      };
    }

    // 撤单已确认：必须再经 orderStatus 证实终态已撤销且零成交（部分成交后 cancelByCloid 对余量仍会返回 success），同时采集链上时间戳。
    let lastInspectError: string | null = null;
    const hasCompleteChain = finalInspect?.kind === 'order' && finalInspect.terminalCanceled && finalInspect.filledQty === 0 && finalInspect.statusChainAt !== null;
    if (!hasCompleteChain && !shutdownStop.signal.aborted) {
      for (const delay of ALO_STATUS_POLL_DELAYS_MS) {
        if (delay > 0 && !(await sleep(delay, shutdownStop.signal))) break;
        if (shutdownStop.signal.aborted) break;
        let ins: OrderStatusInspect;
        try { ins = await trader.queryOrderStatus!(order, cancelSignal); }
        catch (error) { ins = { kind: 'unknown', reason: scrub(error instanceof Error ? error.message : String(error)) }; }
        if (ins.kind === 'order') {
          finalInspect = ins;
          if (ins.filledQty > 0) {
            filledQtyFound = ins.filledQty;
            break;
          }
          if (ins.terminalCanceled && ins.statusChainAt !== null) break;
        } else {
          lastInspectError = ins.reason;
        }
      }
    }

    if (filledQtyFound !== null || (finalInspect?.kind === 'order' && finalInspect.filledQty > 0)) {
      const filledQty = filledQtyFound ?? (finalInspect?.kind === 'order' ? finalInspect.filledQty : 0);
      return {
        probe: buildProbe({
          classification: 'filled',
          oid: placeRes.oid ?? (finalInspect?.kind === 'order' ? finalInspect.oid : null),
          cancelSendAt,
          cancelAckAt,
          cancelPrepMs,
          cancelAckMs,
          cancelAttempts,
          chainStatus: finalInspect?.kind === 'order' ? finalInspect.status : null,
          status: `撤单后查单确认意外成交 ${filledQty}`,
        }),
        classification: 'filled',
        filledQty,
        errorDetail: String(filledQty),
      };
    }

    if (finalInspect?.kind === 'order' && finalInspect.working) {
      return {
        probe: buildProbe({
          classification: 'unknown',
          oid: placeRes.oid ?? finalInspect.oid,
          cancelSendAt,
          cancelAckAt,
          cancelPrepMs,
          cancelAckMs,
          cancelAttempts,
          chainStatus: finalInspect.status,
          status: `撤单后查单仍显示挂单中（${finalInspect.status}）`,
        }),
        classification: 'unknown',
        filledQty: null,
        errorDetail: `撤单后查单仍显示挂单中（${finalInspect.status}）`,
      };
    }

    // 失败默认拒绝（L054/L093/L212）：必须取得 orderStatus 确凿证明 terminalCanceled && filledQty === 0 才允许判 ok 并从 pending 销账。
    if (!(finalInspect?.kind === 'order' && finalInspect.terminalCanceled && finalInspect.filledQty === 0)) {
      const detail = shutdownStop.signal.aborted
        ? '撤单回执已收但服务停机保护窗结束，尚未完成终态零成交核验，请核对交易所'
        : finalInspect?.kind === 'order'
          ? `查单未确认零成交撤单终态（${finalInspect.status}）`
          : `撤单回执已收但查单未能证实零成交取消（${lastInspectError ?? '未返回有效订单记录'}）`;
      return {
        probe: buildProbe({
          classification: 'unknown',
          oid: placeRes.oid ?? (finalInspect?.kind === 'order' ? finalInspect.oid : null),
          cancelSendAt,
          cancelAckAt,
          cancelPrepMs,
          cancelAckMs,
          cancelAttempts,
          chainStatus: finalInspect?.kind === 'order' ? finalInspect.status : null,
          status: detail,
        }),
        classification: 'unknown',
        filledQty: null,
        errorDetail: detail,
      };
    }

    // 终态零成交已确凿证实；若链上时间戳缺失或越界，仍按 ok 落盘并由 makerCalibration 自动回退 RTT 估算。
    const placeChainAt = validateChainTs(finalInspect.placeChainAt, placeSendAt);
    const rawCancelChainAt = validateChainTs(finalInspect.statusChainAt, cancelSendAt);
    const cancelChainAt = rawCancelChainAt !== null && (placeChainAt === null || rawCancelChainAt >= placeChainAt)
      ? rawCancelChainAt
      : null;
    const placeSendToChainMs = placeChainAt !== null && placeSendAt !== null ? Math.round(placeChainAt - placeSendAt) : null;
    const placeChainToAckMs = placeChainAt !== null && placeAckAt !== null ? Math.round(placeAckAt - placeChainAt) : null;
    const cancelSendToChainMs = cancelChainAt !== null && cancelSendAt !== null ? Math.round(cancelChainAt - cancelSendAt) : null;
    const cancelChainToAckMs = cancelChainAt !== null && cancelAckAt !== null ? Math.round(cancelAckAt - cancelChainAt) : null;
    const confirmSource: OrderConfirmSource = cancelConfirmedByExplicitSuccess ? 'sync' : 'rest';
    const chainStatus = finalInspect?.kind === 'order' ? finalInspect.status : null;
    const statusText = `已挂入簿并撤单${cancelAttempts > 1 ? `（撤单重试 ${cancelAttempts} 次）` : ''}`;

    return {
      probe: buildProbe({
        classification: 'ok',
        oid: placeRes.oid ?? (finalInspect?.kind === 'order' ? finalInspect.oid : null),
        confirmSource,
        cancelSendAt,
        cancelAckAt,
        cancelPrepMs,
        cancelAckMs,
        cancelAttempts,
        placeChainAt,
        cancelChainAt,
        placeSendToChainMs,
        placeChainToAckMs,
        cancelSendToChainMs,
        cancelChainToAckMs,
        chainStatus,
        status: statusText,
      }),
      classification: 'ok',
      filledQty: 0,
      errorDetail: '',
    };
  }

  async function executeRun(
    run: OrderBenchRunView,
    req: OrderBenchRequest,
    market: MarketSpec,
    runStop: AbortController,
    shutdownStop: AbortController,
    accountHash: string,
    tracked: boolean,
  ): Promise<void> {
    let consecRejected = 0;
    try {
      const tSetupStart = monoNow();
      const baseSig = () => anySignal([stopSignal, runStop.signal], BASELINE_TIMEOUT_MS);
      const keysRead = deps.keys?.read();
      const entropyAddress = req.venue === 'entropy' ? keysRead?.keys.entropy?.address ?? null : null;
      const warmPromise = keysRead && !keysRead.problem && keysRead.keys[req.venue]
        ? Promise.resolve().then(() => deps.trader(req.venue, keysRead.keys).warm?.(baseSig)).catch(() => undefined)
        : Promise.resolve();
      const [baseline, modeProbe] = await Promise.all([
        measureBaseline(req.venue, market.id, baseSig()),
        entropyAddress ? probeEntropyMode(entropyAddress, baseSig()) : Promise.resolve(null),
        warmPromise,
      ]);
      const setupMs = Math.max(0, Math.round(monoNow() - tSetupStart));
      if (!runStop.signal.aborted && !stopSignal.aborted) {
        run.infoRttMs = baseline.infoRttMs;
        run.setupMs = setupMs;
        if (modeProbe) {
          run.accountMode = modeProbe.mode;
          run.accountModeLabel = modeProbe.label;
        }
        if (req.venue === 'lighter' || req.venue === 'rh') {
          run.privateWsSubscribed = deps.privateWsSubscribed(req.venue);
        }
        if (req.venue === 'entropy' && deps.entropyWsReady) {
          run.entropyWsReady = deps.entropyWsReady();
        }
        const notes = [baseline.note, modeProbe?.note].filter((x): x is string => Boolean(x));
        if (notes.length && !run.error) run.error = notes.join('；');
      }

      for (let seq = 1; seq <= req.count; seq++) {
        if (seq > 1) {
          const ok = await sleep(req.intervalMs, runStop.signal);
          if (!ok || stopSignal.aborted || deps.stopped()) break;
        }
        if (runStop.signal.aborted || stopSignal.aborted || deps.stopped()) break;
        const tProbeStart = monoNow();

        if (deps.hasActivePosition(req.venue, market.symbol)) {
          run.status = 'aborted';
          run.error = `${VENUE_NAMES[req.venue]} ${market.symbol} 出现未结束的实盘持仓，测速已自动中止`;
          break;
        }
        const curKeys = deps.keys?.read();
        if (!curKeys || curKeys.problem || accountHashOf(req.venue, curKeys.keys) !== accountHash) {
          run.status = 'aborted';
          run.error = curKeys?.problem ?? `${VENUE_NAMES[req.venue]} 原账户凭据已失效、移除或更换`;
          break;
        }
        const vProblem = deps.venueProblem(req.venue);
        if (vProblem) {
          run.status = 'aborted';
          run.error = vProblem;
          break;
        }
        const curMarket = findMarket(req.venue, market.symbol);
        if (!curMarket) {
          run.status = 'aborted';
          run.error = `${VENUE_NAMES[req.venue]} ${market.symbol} 已不在市场目录中`;
          break;
        }

        let orderSpec: { bid: number; ask: number; limit: number; qty: number; notionalUsd: number };
        try {
          orderSpec = computeProbeOrder(req.venue, curMarket, deps.quote(req.venue, curMarket.symbol), req.offsetBps, now());
        } catch (error) {
          run.status = 'aborted';
          run.error = error instanceof Error ? error.message : String(error);
          break;
        }

        const lossBlock = deps.openGate?.();
        if (lossBlock) {
          run.status = 'aborted';
          run.error = lossBlock.message;
          break;
        }
        const clientId = lastClientId + 1;
        if (clientId > MAX_CLIENT_ID) {
          run.status = 'aborted';
          run.error = '测速自编号超出上限，未发单';
          break;
        }

        const order: VenueOrder = {
          market: curMarket,
          side: 'buy',
          qty: orderSpec.qty,
          limit: orderSpec.limit,
          reduceOnly: false,
          clientId,
          verifyIdentity: true,
          beforeSend() {
            const current = deps.keys?.read().keys;
            if (!current || accountHashOf(req.venue, current) !== accountHash || current[req.venue]?.privateKey !== curKeys.keys[req.venue]?.privateKey) throw new Error('发送前交易凭据已变化');
            const lossBlock = deps.openGate?.();
            if (lossBlock) throw new Error(lossBlock.message);
            const quote = deps.quote(req.venue, curMarket.symbol);
            const minSafeMarginBps = Math.max(50, req.offsetBps * 0.5);
            const maxSafeLimit = quote ? quote.bid * (1 - minSafeMarginBps / 10_000) : 0;
            if (runStop.signal.aborted || stopSignal.aborted || deps.hasActivePosition(req.venue, curMarket.symbol)
              || !quote || now() - quote.at > ORDER_BENCH_QUOTE_MAX_AGE_MS || !(quote.ask > quote.bid && quote.bid > orderSpec.limit && orderSpec.limit <= maxSafeLimit)) throw new Error('发送前测速条件或远价盘口已变化');
          },
        };
        const sentAt = now();
        const intent: OrderBenchPendingView = { clientId, venue: req.venue, symbol: curMarket.symbol, accountHash, marketId: curMarket.id,
          coin: curMarket.coin ?? null, sentAt, qty: order.qty, limit: order.limit, status: 'pending', filledQty: null };
        try {
          const next = [...pending, intent];
          together(() => {
            durable(ORDER_BENCH_RUNTIME_KEY, { lastClientId: clientId }, sentAt);
            durable(ORDER_BENCH_PENDING_KEY, ledger(next), sentAt);
            durable(ORDER_BENCH_REVIEWED_KEY, clientId, sentAt);
          });
          lastClientId = clientId;
          pending = next;
        }
        catch { run.status = 'aborted'; run.error = '保存测速下单意图失败，未发单'; break; }
        let probeView: OrderBenchProbeView;
        let classification: OrderBenchClassification;
        let filledQtyForPending: number | null = null;
        let errorDetail = '';

        if (req.probeType === 'far_alo_cancel') {
          const alo = await executeAloCancelProbe({
            seq,
            req,
            curMarket,
            curKeys: curKeys.keys,
            orderSpec,
            order,
            clientId,
            sentAt,
            tProbeStart,
            runStop,
            shutdownStop,
            accountHash,
          });
          probeView = alo.probe;
          classification = alo.classification;
          filledQtyForPending = alo.filledQty;
          errorDetail = alo.errorDetail;
        } else {
          const tPlaceStart = monoNow();
          let outcome: OrderOutcome;
          try {
            const trader = deps.trader(req.venue, curKeys.keys);
            outcome = await trader.place(order, () => anySignal([stopSignal, shutdownStop.signal], PROBE_TIMEOUT_MS));
          } catch (error) {
            outcome = { kind: 'unknown', reason: scrub(error instanceof Error ? error.message : String(error)) };
          }
          const tEnd = monoNow();

          const prePlaceMs = Math.max(0, Math.round(tPlaceStart - tProbeStart));
          const totalMs = outcome.totalMs !== undefined
            ? prePlaceMs + outcome.totalMs
            : Math.max(0, Math.round(tEnd - tProbeStart));
          const prepMs = outcome.prepMs !== undefined ? prePlaceMs + outcome.prepMs : null;
          const httpMs = outcome.kind === 'done'
            ? (outcome.httpMs ?? (outcome.ackAt !== undefined ? Math.max(0, outcome.ackAt - sentAt) : null))
            : null;
          const confirmSource: OrderConfirmSource | null = outcome.kind === 'done' ? (outcome.confirmSource ?? 'sync') : null;
          const submitTransport: OrderSubmitTransport | null = outcome.submitTransport ?? null;
          classification = classifyBenchOutcome(req.venue, outcome);
          filledQtyForPending = outcome.kind === 'done' ? outcome.filledQty : null;
          errorDetail = outcome.kind === 'done' ? String(outcome.filledQty) : outcome.reason;
          const statusText = outcome.kind === 'done' ? outcome.note : `结果未知：${outcome.reason}`;
          probeView = {
            seq,
            sentAt,
            clientId,
            cloid: req.venue === 'entropy' ? cloidOf(clientId) : null,
            bid: orderSpec.bid,
            ask: orderSpec.ask,
            limit: orderSpec.limit,
            qty: orderSpec.qty,
            notionalUsd: Math.round(orderSpec.notionalUsd * 100) / 100,
            prepMs,
            httpMs,
            totalMs,
            confirmSource,
            submitTransport,
            classification,
            status: statusText,
          };
        }

        try {
          const next = pending.filter(p => p.clientId !== clientId);
          if (classification === 'unknown' || classification === 'filled') next.push({ ...intent, status: classification, filledQty: filledQtyForPending });
          savePending(next);
        } catch {
          run.status = 'aborted'; run.error = '测速结果未能落盘，请逐笔核对原账户';
          pushAlert(`orderbench:save:${clientId}`, `【DEX 测速单待核对】${VENUE_NAMES[req.venue]} ${curMarket.symbol} 自编号 ${clientId}，保存结果失败`);
          break;
        }

        run.probes.push(probeView);
        run.summary = summarizeBenchProbes(run.probes, run.method);
        if (req.venue === 'lighter' || req.venue === 'rh') {
          run.privateWsSubscribed = Boolean(run.privateWsSubscribed) || deps.privateWsSubscribed(req.venue) || run.summary.confirmSources.ws > 0;
        }
        if (req.venue === 'entropy') {
          run.entropyWsReady = Boolean(run.entropyWsReady) || Boolean(deps.entropyWsReady?.()) || (run.summary.submitTransports?.ws ?? 0) > 0;
        }

        if (classification === 'filled') {
          run.unexpectedFill = true;
          run.status = 'aborted';
          run.error = `第 ${seq} 笔远价买单意外成交（${errorDetail}），已立即中止；请立即核对 ${VENUE_NAMES[req.venue]} 账户持仓`;
          pushAlert(`orderbench:fill:${run.id}:${seq}`, `【DEX 下单测速意外成交】${VENUE_NAMES[req.venue]} ${curMarket.symbol} 第 ${seq} 笔远价买单成交，已立即中止（自编号 ${clientId}）；请核对账户持仓`);
          log(`varlighter: 下单测速意外成交 ${VENUE_NAMES[req.venue]} ${curMarket.symbol} seq=${seq} clientId=${clientId}`);
          break;
        }
        if (classification === 'unknown') {
          run.unknownOutcome = true;
          run.status = 'aborted';
          run.error = `第 ${seq} 笔测速单结果未知（${errorDetail}），已立即中止；请按自编号 ${clientId} 核对交易所`;
          pushAlert(`orderbench:unknown:${run.id}:${seq}`, `【DEX 下单测速结果未知】${VENUE_NAMES[req.venue]} ${curMarket.symbol} 第 ${seq} 笔探针结果未知，已立即中止（自编号 ${clientId}）；请核对交易所订单`);
          log(`varlighter: 下单测速结果未知 ${VENUE_NAMES[req.venue]} ${curMarket.symbol} seq=${seq} clientId=${clientId}`);
          break;
        }
        if (classification === 'rejected') {
          consecRejected++;
          if (consecRejected >= MAX_CONSECUTIVE_REJECTED) {
            run.status = 'aborted';
            run.error = `连续 ${MAX_CONSECUTIVE_REJECTED} 笔探针被交易所前置拒绝，已提前结束`;
            break;
          }
        } else {
          consecRejected = 0;
        }
      }

      if (run.status === 'running') {
        run.status = activeStopRequested || runStop.signal.aborted || stopSignal.aborted ? 'stopped' : 'completed';
      }
      run.finishedAt = now();
      run.summary = summarizeBenchProbes(run.probes, run.method);
      if (req.venue === 'lighter' || req.venue === 'rh') {
        run.privateWsSubscribed = Boolean(run.privateWsSubscribed) || deps.privateWsSubscribed(req.venue) || run.summary.confirmSources.ws > 0;
      }
      if (req.venue === 'entropy') {
        run.entropyWsReady = Boolean(run.entropyWsReady) || Boolean(deps.entropyWsReady?.()) || (run.summary.submitTransports?.ws ?? 0) > 0;
      }
      const saved = cloneRun(run);
      history = [saved, ...history].slice(0, ORDER_BENCH_HISTORY_LIMIT);
      saveHistory(run.finishedAt, tracked);
      try {
        const latencyBrief = run.method === 'far_alo_cancel'
          ? (run.summary.placeAckMs && run.summary.cancelAckMs ? `，挂单 P50 ${run.summary.placeAckMs.p50} ms / 撤单 P50 ${run.summary.cancelAckMs.p50} ms` : '')
          : (run.summary.totalMs ? `，确认 P50 ${run.summary.totalMs.p50} ms` : '');
        store.event?.(run.finishedAt, 'order-bench', curLabel(run), `下单测速${run.status === 'completed' ? '完成' : run.status === 'stopped' ? '已停止' : '中止'}：成功 ${run.summary.okCount}/${run.probes.length}${latencyBrief}`);
      } catch { /* 关闭过程中忽略 */ }
    } finally {
      if (activeRun === run) {
        activeRun = null;
        activeStop = null;
        activeShutdownStop = null;
        activeStopRequested = false;
        activePromise = null;
      }
      try { deps.syncPrivateStreams?.(); } catch { /* 忽略 */ }
    }
  }

  function curLabel(run: OrderBenchRunView): string {
    return `${run.venue}:${run.symbol}`;
  }

  function view(): OrderBenchView {
    const time = now();
    const keysRead = deps.keys?.read();
    const cachedEntropyMode = deps.cachedAccountMode?.() ?? null;
    const venues: OrderBenchVenueView[] = ORDER_BENCH_VENUES.map(venue => {
      const hasKey = Boolean(keysRead && !keysRead.problem && keysRead.keys[venue]);
      const venueProblem = deps.venueProblem(venue);
      const list = deps.markets(venue)
        .filter(m => m.sizeDecimals !== null && m.priceDecimals !== null && m.sizeDecimals >= 0 && m.priceDecimals >= 0)
        .map((m): OrderBenchMarketOption => {
          const q = deps.quote(venue, m.symbol);
          const validQ = q && q.bid > 0 && q.ask > q.bid ? q : null;
          return {
            symbol: m.symbol,
            id: m.id,
            sizeDecimals: m.sizeDecimals!,
            priceDecimals: m.priceDecimals!,
            minBase: m.minBase,
            minQuote: m.minQuote,
            bid: validQ ? validQ.bid : null,
            ask: validQ ? validQ.ask : null,
            quoteAgeMs: validQ ? Math.max(0, time - validQ.at) : null,
          };
        })
        .sort((a, b) => {
          const aFresh = a.quoteAgeMs !== null && a.quoteAgeMs <= ORDER_BENCH_QUOTE_MAX_AGE_MS ? 1 : 0;
          const bFresh = b.quoteAgeMs !== null && b.quoteAgeMs <= ORDER_BENCH_QUOTE_MAX_AGE_MS ? 1 : 0;
          if (aFresh !== bFresh) return bFresh - aFresh;
          if ((a.bid !== null) !== (b.bid !== null)) return a.bid !== null ? -1 : 1;
          return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
        });
      const latestEntropyMode = venue === 'entropy'
        ? ((activeRun?.venue === 'entropy' ? activeRun.accountMode : null)
          ?? cachedEntropyMode
          ?? history.find(h => h.venue === 'entropy' && h.accountMode)?.accountMode
          ?? null)
        : null;
      return {
        venue,
        name: VENUE_NAMES[venue],
        hasKey,
        venueProblem,
        accountMode: latestEntropyMode,
        accountModeLabel: latestEntropyMode ? entropyAccountModeLabel(latestEntropyMode) : null,
        privateWsSubscribed: venue === 'entropy' ? null : deps.privateWsSubscribed(venue),
        entropyWsReady: venue === 'entropy' ? (deps.entropyWsReady?.() ?? false) : null,
        markets: list,
      };
    });

    return {
      now: time,
      maxCount: ORDER_BENCH_MAX_COUNT,
      maxNotionalUsd: ORDER_BENCH_MAX_NOTIONAL_USD,
      historyLimit: ORDER_BENCH_HISTORY_LIMIT,
      keysProblem: ledgerProblem ?? savedRunProblem ?? (deps.keys ? (keysRead?.problem ?? null) : '这个服务没有开启实盘下单凭据'),
      venues,
      active: activeRun ? cloneRun(activeRun) : null,
      history: history.map(cloneRun),
      pending: pending.map(p => ({ ...p })),
      ...((ledgerProblem || savedRunProblem) && { ledgerUnavailable: true as const }),
      ...(legacy && { legacy: { ...legacy } }),
    };
  }

  function readAcceptance(requestId: string): OrderBenchAcceptance | null {
    const row = store.state<unknown>(receiptKey(requestId));
    if (row === null) return null;
    if (!isRecord(row) || row.runId !== `ob-${requestId}` || typeof row.acceptedAt !== 'number' || !Number.isFinite(row.acceptedAt)
      || typeof row.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.fingerprint)) {
      fail(503, 'receipt_unavailable', '下单测速受理记录暂不可用，请核对原任务');
    }
    return { runId: row.runId, acceptedAt: row.acceptedAt, fingerprint: row.fingerprint };
  }

  function receipt(requestId: string, acceptance: OrderBenchAcceptance): OrderBenchReceiptView {
    const { runId, acceptedAt } = acceptance;
    const run = activeRun?.id === runId ? activeRun : history.find(item => item.id === runId);
    return { requestId, runId, acceptedAt, status: run?.status ?? null };
  }

  function requestStatus(rawId: unknown): OrderBenchReceiptView {
    const requestId = readRequestId(rawId);
    const acceptance = readAcceptance(requestId);
    if (!acceptance) fail(404, 'receipt_unknown', '暂未查到下单测速受理记录，请核对原任务');
    return receipt(requestId, acceptance);
  }

  function start(raw: unknown, command?: DexCommandWrite): OrderBenchStartView {
    if (deps.stopped() || stopSignal.aborted) fail(503, 'unavailable', '服务正在停止，不能启动下单测速');
    const keysStore = deps.keys;
    if (!keysStore) fail(503, 'unavailable', '这个服务没有开启实盘下单');
    const req = readOrderBenchRequest(raw);
    const { requestId } = req;
    if (command && requestId) fail(400, 'invalid_body', '下单测速参数不能再包含一个请求编号');
    const fingerprintPayload = req.probeType === 'far_alo_cancel'
      ? [req.venue, req.symbol, req.count, req.intervalMs, req.offsetBps, req.note, req.probeType, req.cancelDelayMs]
      : [req.venue, req.symbol, req.count, req.intervalMs, req.offsetBps, req.note];
    const fingerprint = requestId ? createHash('sha256').update(JSON.stringify(fingerprintPayload)).digest('hex') : null;
    if (requestId) {
      const prior = readAcceptance(requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) fail(409, 'request_conflict', '此请求编号已用于另一份下单测速参数');
        return { ...view(), receipt: receipt(requestId, prior) };
      }
    }
    const lossBlock = deps.openGate?.();
    if (lossBlock) fail(409, lossBlock.code, lossBlock.message);
    if (savedRunProblem) fail(503, 'storage_unavailable', savedRunProblem);
    if (activeRun) fail(409, 'bench_running', '已有下单测速任务正在运行，请等待完成或先停止');

    const keysRead = keysStore.read();
    if (keysRead.problem) fail(400, 'keys_problem', keysRead.problem);
    if (!keysRead.keys[req.venue]) fail(400, 'missing_key', `${VENUE_NAMES[req.venue]} 未录入实盘下单凭据，请先到实盘准备页录入`);
    const vProblem = deps.venueProblem(req.venue);
    if (vProblem) fail(400, 'venue_problem', vProblem);
    if (req.probeType === 'far_alo_cancel') {
      const tCheck = deps.trader(req.venue, keysRead.keys);
      if (!tCheck.placeAlo || !tCheck.cancelByCloid || !tCheck.queryOrderStatus) {
        fail(400, 'unsupported_method', `${VENUE_NAMES[req.venue]} 连接器不支持远价 ALO 挂撤测速`);
      }
    }

    const market = findMarket(req.venue, req.symbol);
    if (!market) fail(400, 'unknown_market', `${VENUE_NAMES[req.venue]} 市场目录中找不到标的 ${req.symbol}`);
    const block = liveBlock(req.venue, market.symbol);
    if (block) fail(409, 'bench_pending', block.reason);
    if (deps.hasActivePosition(req.venue, market.symbol)) {
      fail(409, 'live_position_active', `${market.symbol} 在 ${VENUE_NAMES[req.venue]} 存在未结束的实盘持仓，请先平仓后再测速`);
    }
    const t = now();
    // 启动前先用当前盘口核验一次限价、数量与 $30 硬上限，不合格直接同步拒绝。
    computeProbeOrder(req.venue, market, deps.quote(req.venue, market.symbol), req.offsetBps, t);

    const runId = requestId ? `ob-${requestId}` : command ? `ob-cmd-${randomUUID()}` : `ob-${t.toString(36)}-${++runSeq}`;
    const cachedMode = req.venue === 'entropy' ? (deps.cachedAccountMode?.() ?? null) : null;
    const run: OrderBenchRunView = {
      id: runId,
      venue: req.venue,
      venueName: VENUE_NAMES[req.venue],
      symbol: market.symbol,
      method: req.probeType,
      ...(req.probeType === 'far_alo_cancel' ? { cancelDelayMs: req.cancelDelayMs ?? ORDER_BENCH_DEFAULT_CANCEL_DELAY_MS } : {}),
      count: req.count,
      intervalMs: req.intervalMs,
      offsetBps: req.offsetBps,
      note: req.note,
      status: 'running',
      startedAt: t,
      finishedAt: null,
      infoRttMs: null,
      setupMs: null,
      accountMode: cachedMode,
      accountModeLabel: cachedMode ? entropyAccountModeLabel(cachedMode) : null,
      privateWsSubscribed: req.venue === 'entropy' ? null : deps.privateWsSubscribed(req.venue),
      entropyWsReady: req.venue === 'entropy' ? (deps.entropyWsReady?.() ?? false) : null,
      unexpectedFill: false,
      unknownOutcome: false,
      error: null,
      summary: summarizeBenchProbes([], req.probeType),
      probes: [],
    };
    const acceptance = requestId && fingerprint ? { runId, acceptedAt: t, fingerprint } : null;
    const tracked = Boolean(command || acceptance);
    if (tracked) {
      writeDexChange(command, runId, () => together(() => {
        durable(ORDER_BENCH_RUNTIME_KEY, { lastClientId }, t);
        durable(ORDER_BENCH_ACTIVE_KEY, [run], t);
        if (requestId && acceptance) durable(receiptKey(requestId), acceptance, t);
      }));
    }
    const runStop = new AbortController();
    const shutdownStop = new AbortController();
    const onParentAbort = () => {
      runStop.abort();
      armShutdownGrace(run, shutdownStop, false);
    };
    if (stopSignal.aborted) onParentAbort();
    else stopSignal.addEventListener('abort', onParentAbort, { once: true });

    activeRun = run;
    activeStop = runStop;
    activeShutdownStop = shutdownStop;
    activeStopRequested = false;
    try { deps.syncPrivateStreams?.(); } catch { /* 忽略 */ }

    activePromise = executeRun(run, req, market, runStop, shutdownStop, accountHashOf(req.venue, keysRead.keys)!, tracked)
      .catch(error => {
        log(`varlighter: 下单测速异常退出：${scrub(error instanceof Error ? error.message : String(error))}`);
      })
      .finally(() => {
        clearShutdownGraceTimer();
        stopSignal.removeEventListener('abort', onParentAbort);
      });

    const result = view();
    return requestId && acceptance ? { ...result, receipt: receipt(requestId, acceptance) } : result;
  }

  /** 绑定运行标识停止当前测速（L202），不匹配返回 409。 */
  function stop(raw: unknown, command?: DexCommandWrite): OrderBenchView {
    const runId = isRecord(raw) && typeof raw.runId === 'string' ? raw.runId.trim() : '';
    if (!runId) fail(400, 'invalid_body', '停止测速缺少 runId');
    const active = activeRun, stopCtrl = activeStop;
    if (!active || !stopCtrl) fail(409, 'run_mismatch', '当前没有运行中的下单测速任务，请刷新核对');
    if (active.id !== runId) fail(409, 'run_mismatch', '测速任务已切换或已结束，请刷新后再试');
    // The stop is bound to this run; a restarted DEX already stops it and never schedules another probe.
    command?.(() => {}, runId);
    activeStopRequested = true;
    stopCtrl.abort();
    return view();
  }

  function clear(): OrderBenchView {
    if (activeRun) fail(409, 'bench_running', '测速正在运行中，请先停止后再清空历史');
    history = [];
    saveHistory(now());
    return view();
  }

  async function idle(immediate = false): Promise<void> {
    activeStop?.abort();
    armShutdownGrace(activeRun, activeShutdownStop, immediate);
    if (activePromise) await activePromise;
    while (activeChecks.size > 0) {
      await Promise.allSettled([...activeChecks]);
    }
    clearShutdownGraceTimer();
  }

  function liveBlock(venue: OrderBenchVenue, symbol: string): { reason: string; attention: boolean } | null {
    if (ledgerProblem) return { reason: ledgerProblem, attention: true };
    if (legacy) return { reason: '旧版测速缺少逐笔记录，请到下单测速页核对所有原账户并人工结清', attention: true };
    if (activeRun && activeRun.venue === venue) {
      return { reason: `正在对 ${VENUE_NAMES[venue]}（${activeRun.symbol}）执行下单测速，暂停实盘开新仓`, attention: false };
    }
    const target = normalizeBenchSymbol(venue, symbol);
    const hazard = pending.find(item => item.venue === venue && normalizeBenchSymbol(venue, item.symbol) === target);
    if (hazard) {
      return {
        reason: `下单测速在 ${VENUE_NAMES[venue]} ${hazard.symbol} 有${hazard.status === 'filled' ? '意外成交' : '结果未知的订单'}，请到测速页逐笔核对`,
        attention: true,
      };
    }
    return null;
  }

  const checking = new Set<number>();
  const activeChecks = new Set<Promise<unknown>>();
  async function resolveProbe(raw: unknown, manual: boolean, command?: DexCommandWrite): Promise<OrderBenchView> {
    if (ledgerProblem) fail(503, 'storage_unavailable', ledgerProblem);
    if (manual && isRecord(raw) && raw.legacy === true) {
      if (!legacy || raw.firstClientId !== legacy.firstClientId || raw.lastClientId !== legacy.lastClientId || raw.knownHighWater !== legacy.knownHighWater) fail(409, 'order_changed', '旧版测速待核对区间已变化，请刷新');
      const verified = raw.highWater;
      if (!highWater(verified) || verified < legacy.knownHighWater || legacy.lastClientId !== null && verified !== legacy.knownHighWater || raw.confirm !== String(verified)) fail(400, 'confirmation_required', '请核对所有原账户并确认已分配的最高自编号');
      const gap = legacy, at = now();
      const commit = () => {
        durable(ORDER_BENCH_RUNTIME_KEY, { lastClientId: verified }, at);
        store.event?.(at, 'order-bench', null, `已人工核对所有原账户的旧版测速记录，待核对起号 ${gap.firstClientId}，确认最高自编号 ${verified}`);
        durable(ORDER_BENCH_PENDING_KEY, pending, at);
        durable(ORDER_BENCH_REVIEWED_KEY, verified, at);
      };
      writeDexChange(command, String(verified), () => together(commit));
      lastClientId = verified; legacy = null;
      const alert = benchAlerts.findIndex(item => item.key === 'orderbench:legacy');
      if (alert !== -1) benchAlerts.splice(alert, 1);
      return view();
    }
    if (!isRecord(raw) || !Number.isSafeInteger(raw.clientId)) fail(400, 'invalid_body', '请提供待核对订单的自编号');
    const item = pending.find(p => p.clientId === raw.clientId && p.venue === raw.venue && p.symbol === raw.symbol);
    if (!item) fail(409, 'order_changed', '待核对测速单已变化，请刷新');
    if (activeRun?.venue === item.venue || checking.has(item.clientId)) fail(409, 'busy', '该测速单仍在处理中，请稍后再试');
    if (manual && raw.confirm !== String(item.clientId)) fail(400, 'confirmation_required', '人工结清需要确认该订单的完整自编号');
    const without = () => pending.filter(p => p.clientId !== item.clientId);
    if (manual) {
      settlePending(item, '已人工核对并结清', command);
      return view();
    }
    const cancel = !manual && isRecord(raw) && raw.cancel === true;
    const keys = deps.keys?.read().keys;
    if (!keys || !item.accountHash || accountHashOf(item.venue, keys) !== item.accountHash) fail(409, 'account_mismatch', '请配置原账户凭据；旧记录没有账户指纹时请在交易所人工核对并结清');
    const market = findMarket(item.venue, item.symbol);
    if (!market || market.id !== item.marketId || (market.coin ?? null) !== item.coin) fail(409, 'market_mismatch', '当前目录无法核实原标的，请在交易所人工核对');
    const trader = deps.trader(item.venue, keys);
    if (cancel && !trader.cancelByCloid) fail(400, 'cancel_unsupported', '当前场所暂不支持按自编号撤单，请在交易所手动处理后再核对');
    checking.add(item.clientId);
    const runCheck = (async (): Promise<OrderBenchView> => {
      try {
        const orderReq: VenueOrder = { market, side: 'buy', qty: item.qty, limit: item.limit, reduceOnly: false, clientId: item.clientId, verifyIdentity: true };
        let cancelNote: string | null = null;
        if (cancel) {
          const cancelRes = await trader.cancelByCloid!({
            market,
            clientId: item.clientId,
            beforeSend() {
              const current = deps.keys?.read().keys;
              if (!current || accountHashOf(item.venue, current) !== item.accountHash || current[item.venue]?.privateKey !== keys[item.venue]?.privateKey) {
                throw new Error('撤单前交易凭据已变化');
              }
              if (stopSignal.aborted) throw new Error('服务正在停止');
            },
          }, () => anySignal([stopSignal], PROBE_TIMEOUT_MS));
          cancelNote = cancelRes.kind === 'canceled'
            ? '已收到撤单确认'
            : cancelRes.kind === 'rejected'
              ? cancelRes.note
              : cancelRes.reason;
        }
        const result = await trader.resolve(orderReq, item.sentAt, () => anySignal([stopSignal], PROBE_TIMEOUT_MS));
        if (accountHashOf(item.venue, deps.keys?.read().keys ?? {}) !== item.accountHash) fail(409, 'account_mismatch', '核对期间账户已变化，请重新配置原账户');
        if (result.kind !== 'done' || !(result.filledQty >= 0 && result.filledQty <= item.qty)) {
          const detail = result.kind === 'done' ? '回报成交量超出委托量' : result.reason;
          const stillOpen = result.kind === 'unknown' && (result.active === true || /这笔单还挂着|尚未确认订单终态/.test(result.reason));
          if (stillOpen) {
            const msg = cancelNote
              ? `原订单仍未终结（${cancelNote}；当前查单：${detail}），请重试撤单或到交易所处理`
              : `${detail}，未到终态，请先撤单后再核对`;
            fail(409, 'order_still_open', msg);
          }
          const prefix = cancelNote ? `${cancelNote}，但` : '';
          fail(409, 'order_unconfirmed', `${prefix}未取得原订单的明确终态（${detail}），请继续核对原账户`);
        }
        if (result.filledQty > 0) savePending([...without(), { ...item, status: 'filled', filledQty: Math.max(item.filledQty ?? 0, result.filledQty) }], command, String(item.clientId));
        else if (item.status === 'filled') fail(409, 'fill_recorded', '已有成交记录，请在交易所处理敞口后人工结清');
        else settlePending(item, cancel ? '撤单并核对确认原订单零成交' : '原订单终态确认零成交', command);
        return view();
      } finally {
        checking.delete(item.clientId);
      }
    })();
    activeChecks.add(runCheck);
    void runCheck.then(() => { activeChecks.delete(runCheck); }, () => { activeChecks.delete(runCheck); });
    return runCheck;
  }

  return {
    view,
    start,
    requestStatus,
    runStatus(id: string) {
      const run = activeRun?.id === id ? activeRun : history.find(item => item.id === id);
      return run ? { runId: id, status: run.status } : undefined;
    },
    probeStatus(id: string) {
      const item = pending.find(probe => String(probe.clientId) === id);
      return item ? { clientId: item.clientId, status: item.status } : undefined;
    },
    stop,
    clear,
    reconcile: (raw: unknown, command?: DexCommandWrite) => resolveProbe(raw, false, command),
    settle: (raw: unknown, command?: DexCommandWrite) => resolveProbe(raw, true, command),
    idle,
    activeVenue: (): OrderBenchVenue | null => activeRun?.venue ?? null,
    liveBlock,
    alerts: (): LiveAlert[] => [...benchAlerts],
  };
}
