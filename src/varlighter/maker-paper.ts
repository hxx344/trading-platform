// 预测型 Entropy ALO 挂单高保真观察模式模拟盘（docs/dexspread.md 第 66.4 节，R2）：
// - 异步挂单生效（默认 550ms），按 Entropy 交易所时间轴 `src`（缺失按 `t - medianLagMs` 估）判定 `alo_rejected`；
// - 异步撤单在途（默认 500ms，全程耗时遵守 L203），在途期间若真实成交打穿挂单价必须判为 `filled_during_cancel`；
// - `strict`（默认，按 Entropy 公开逐笔成交量扣减 `queueAheadSz` 并按共享步长支持部分成交，零撤单移价误判）vs `optimistic`（盘口触价即全成对照上界）；
// - Entropy 成交后经 `simFillNotifyMs + simHedgeLatencyMs`（250 + 320 ms）按 Lighter L2 深度 VWAP 对冲（L210 锁定数量不跨档漂移）；
// - 成交后 `+1s / +3s / +10s` 自动采样 Binance microB 与 Lighter 中间价 Markout，并拆账返佣前后费用；
// - 停机操作强制校验 `sessionId` 与 `mode`（L202），不匹配抛 409 `session_conflict`。
import { randomUUID } from 'node:crypto';
import { VarLighterError } from './errors.ts';
import type { DepthSnapshot, MarketTrade } from './feeds.ts';
import type { TimedTopQuote } from './binance-scalp-feed.ts';
import {
  BASIS_FAST_HALF_LIFE_MS,
  BASIS_STRUCTURAL_HALF_LIFE_MS,
  BASIS_STRUCTURAL_WARMUP_MS,
  BasisDecompositionTracker,
  BinanceLeadTracker,
  checkHedgeEdgeCancelForOrder,
  checkToxicCancelForOrder,
  computeEntropyLagMs,
  computeOpenVenueScoreBps,
  computeToxicFairBufferBps,
  effectiveFreshAt,
  evaluateMakerPostSettlementTakerFreeze,
  evaluateMakerSignal,
  hyperliquidTickAt,
  shouldRequote,
  vwapByQty,
  type BinanceFeatureSnapshot,
  type MakerQuoteCandidate,
} from './maker-signal.ts';
import { MakerAdaptiveTracker } from './maker-adaptive.ts';
import {
  DEFAULT_MAKER_CONFIG,
  DEFAULT_MAKER_LIMITS,
  DEFAULT_MAKER_PAIR,
  DEFAULT_MAKER_PAPER,
  loadMakerConfig,
  parseMakerConfig,
  parseMakerPairKey,
  type MakerAdaptiveSnapshot,
  type MakerConfig,
  type MakerFunnelStats,
  type MakerMode,
  type MakerOrderRecord,
  type MakerOrderRole,
  type MakerPairParams,
  type MakerPosition,
  type MakerSide,
  type MakerTradeRecord,
} from './maker-types.ts';
import type { MarketSpec } from './model.ts';
import type { MakerEventView } from './views.ts';

const MAX_EVENTS = 80;
const MAX_BOOK_HISTORY = 64;
const MAX_PLACE_CONFIRM_WAIT_MS = 800;
const EMERGENCY_CLOSE_MAX_RETRIES = 5;
const EMERGENCY_CLOSE_MAX_QUOTE_AGE_MS = 60_000;
const EMERGENCY_CLOSE_RETRY_COOLDOWN_MS = 1_000;
const SYMBOL_MUTEX_MIN_DWELL_MS = 5_000;
const SYMBOL_MUTEX_SWITCH_EDGE_BPS = 1.0;
const SYMBOL_MUTEX_SCORE_TTL_MS = 2_000;
const PARTIAL_OPEN_RESIDUAL_WAIT_MS = 3_000;
const CANCEL_TRADE_GRACE_MS = 2_000;
const MATCHED_TID_LIMIT = 1_024;
const QTY_EPS = 1e-12;

const dayStart = (time: number): number => Math.floor(time / 86_400_000) * 86_400_000;

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  return Math.round((val + Number.EPSILON) * factor) / factor;
}

function floorTo(val: number, decimals: number): number {
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  return Math.floor((val + QTY_EPS) * factor) / factor;
}

function ceilTo(val: number, decimals: number): number {
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  return Math.ceil((val - QTY_EPS) * factor) / factor;
}

/** 按两腿共享数量精度与最小名义/手数约束计算最小可执行增量（L208）。 */
function computeMinExecQty(
  quotePrice: number,
  entropy: Pick<MarketSpec, 'sizeDecimals' | 'minBase' | 'minQuote'>,
  lighter: Pick<MarketSpec, 'sizeDecimals' | 'minBase' | 'minQuote'>,
): { sharedSizeDecimals: number; minExecQty: number } {
  const sharedSizeDecimals = Math.max(0, Math.min(8, Math.min(entropy.sizeDecimals ?? 2, lighter.sizeDecimals ?? 2)));
  const step = 10 ** -sharedSizeDecimals;
  const minBase = Math.max(step, entropy.minBase || 0, lighter.minBase || 0);
  const minQuote = Math.max(entropy.minQuote || 0, lighter.minQuote || 0);
  const minByQuote = quotePrice > 0 && minQuote > 0 ? ceilTo(minQuote / quotePrice, sharedSizeDecimals) : 0;
  return { sharedSizeDecimals, minExecQty: Math.max(ceilTo(minBase, sharedSizeDecimals), minByQuote) };
}

/**
 * 在共享步长与零头收敛不变式下解析本次可执行增量成交量：
 * 成交量须 >= minExecQty，且成交后剩余量要么为 0、要么 >= minExecQty（避免产生不可平仓/不可对冲粉尘）。
 */
function resolveExecutableFillQty(
  remainingQty: number,
  bucketSz: number,
  sharedSizeDecimals: number,
  minExecQty: number,
): number {
  if (!(remainingQty > QTY_EPS) || !(bucketSz > QTY_EPS)) return 0;
  if (bucketSz >= remainingQty - QTY_EPS) return remainingQty;
  const effMin = Math.min(minExecQty, remainingQty);
  let fillQty = floorTo(Math.min(bucketSz, remainingQty), sharedSizeDecimals);
  if (fillQty < effMin - QTY_EPS) return 0;
  const left = roundTo(remainingQty - fillQty, sharedSizeDecimals);
  if (left <= QTY_EPS) return remainingQty;
  if (left < effMin - QTY_EPS) {
    fillQty = roundTo(remainingQty - effMin, sharedSizeDecimals);
    if (fillQty < effMin - QTY_EPS) return 0;
  }
  return fillQty;
}

/** 严格弱序比较同标的开仓候选：有限综合评分高者优先（返回负数），同分按 pairKey 字典序破平局。 */
function compareOpenVenueRank(scoreA: number, pairKeyA: string, scoreB: number, pairKeyB: string): number {
  const fa = Number.isFinite(scoreA) ? scoreA : -Infinity;
  const fb = Number.isFinite(scoreB) ? scoreB : -Infinity;
  if (fa !== fb) return fb > fa ? 1 : -1;
  return pairKeyA < pairKeyB ? -1 : pairKeyA > pairKeyB ? 1 : 0;
}

export interface MakerBookSample {
  at: number;
  src: number | null;
  effectiveTime: number;
  snapshot: DepthSnapshot;
}

export interface MakerPaperOrder extends MakerOrderRecord {
  reducePositionId?: string;
  /** 同侧前单撤单生效的来源时间上界，与本单的盘口投影独立。 */
  priorCancelExchangeMs?: number;
  matchedTids?: number[];
  hedgeVenue: 'lighter' | 'rh';
  entropySymbol: string;
  hedgeSide: MakerSide;
  filledQty: number;
  queueRemainingSz: number;
  placeEffectiveAt: number;
  cancelEffectiveAt: number | null;
  restingExchangeMs: number | null;
  accumulatedFillableSz: number;
  filledDuringCancelQty: number;
  fillSeq: number;
  hedgedQty: number;
  hedgedPxSum: number;
  hedgedSlipSum: number;
  sharedSizeDecimals: number;
  minExecQty: number;
  seenSameSideAtPx: boolean;
  priceDecimalsE: number;
  entropyGrossFeeBps: number;
  entropyRebateRate: number;
  entropyNetFeeBps: number;
  lighterTakerFeeBps: number;
}

export interface MakerPendingHedge {
  /** 双边相继成交时，等前序对冲落账后再按实际净仓拆分开平数量。 */
  netOnSettlement?: boolean;
  orderId: string;
  pairKey: string;
  hedgeVenue: 'lighter' | 'rh';
  entropySymbol: string;
  role: MakerOrderRole;
  entropySide: MakerSide;
  hedgeSide: MakerSide;
  qty: number;
  notionalUsd: number;
  fillPriceE: number;
  filledAt: number;
  hedgeExecuteAt: number;
  expectedHedgePx: number;
  entryMicroB: number;
  entryLighterMid: number;
  entropyGrossFeeBps: number;
  entropyRebateRate: number;
  entropyNetFeeBps: number;
  lighterTakerFeeBps: number;
  retries: number;
  positionId: string;
  closeReason?: string;
}

export interface MakerPendingMarkout {
  orderId: string;
  pairKey: string;
  hedgeVenue: 'lighter' | 'rh';
  binanceSymbol: string;
  side: MakerSide;
  filledAt: number;
  entryMicroB: number;
  entryLighterMid: number;
  done1s: boolean;
  done3s: boolean;
  done10s: boolean;
  tradeIds: string[];
}

export interface MakerPairMarketContext {
  pairKey: string;
  hedgeVenue: 'lighter' | 'rh';
  hedgeSymbol: string;
  entropySymbol: string;
  binanceSymbol: string | null;
  entropySpec: MarketSpec;
  lighterSpec: MarketSpec;
  /** Entropy Maker 费用拆分（bps）。 */
  entropyMakerFee: { grossFeeBps: number; rebateRate: number; netFeeBps: number };
  /** 目录费率缺失标记（fail-closed：为 true 时禁止开新仓，严禁回退 0 bps）。 */
  entropyFeeUnknown?: boolean;
  /** Entropy Taker 费用拆分（仅紧急减险市价平仓时用）。 */
  entropyTakerFee: { grossFeeBps: number; rebateRate: number; netFeeBps: number };
  lighterTakerFeeBps: number;
  /** 领先流实时快照与连接存活证明时刻。 */
  binanceFeature: BinanceFeatureSnapshot | null;
  binanceStreamAliveAt?: number | null;
  /** 最新 Entropy L2 盘口、交易所来源时间戳与连接存活证明时刻。 */
  entropyDepth: DepthSnapshot | null;
  entropySrcMs: number | null;
  entropyMedianLagMs: number | null;
  entropyStreamAliveAt?: number | null;
  /** 最新 Lighter L2 盘口与连接存活证明时刻。 */
  lighterDepth: DepthSnapshot | null;
  lighterStreamAliveAt?: number | null;
}

export interface MakerPaperRuntimeState {
  sessionId: string;
  halt: string | null;
  day: number;
  dayNetUsd: number;
  dayGrossFeesUsd: number;
  dayRebateUsd: number;
  dayNetBeforeRebateUsd: number;
  totalTrades: number;
  totalWins: number;
  totalGrossUsd: number;
  totalFeesUsd: number;
  totalGrossFeesUsd: number;
  totalRebateUsd: number;
  totalNetBeforeRebateUsd: number;
  totalNetUsd: number;
  funnel: MakerFunnelStats;
  cooldownUntil: Record<string, number>;
  events: MakerEventView[];
}

export interface MakerPaperCallbacks {
  now: () => number;
  onOrderUpdate?: (order: MakerOrderRecord) => void;
  onOrderHedgeBackfill?: (orderId: string, patch: { hedgePrice: number; hedgeAt: number; hedgeSlipBps: number }) => void;
  onTradeClosed?: (trade: MakerTradeRecord) => void;
  onTradeMarkout?: (tradeId: string, patch: Pick<MakerTradeRecord, 'markout1sBps' | 'markout3sBps' | 'markout10sBps'>) => void;
  onStateChanged?: () => void;
  onEvent?: (at: number, symbol: string | null, message: string) => void;
}

export const EMPTY_FUNNEL = (): MakerFunnelStats => ({
  submitted: 0,
  aloRejected: 0,
  placed: 0,
  canceled: 0,
  filledNormal: 0,
  filledDuringCancel: 0,
  touchWithoutFill: 0,
  cancelEscapeRate: null,
});

function recomputeEscapeRate(funnel: MakerFunnelStats): void {
  const denom = funnel.canceled + funnel.filledDuringCancel;
  funnel.cancelEscapeRate = denom > 0 ? funnel.canceled / denom : null;
}

function normalizeRuntime(raw: unknown, nowMs: number): MakerPaperRuntimeState {
  const today = dayStart(nowMs);
  const base: MakerPaperRuntimeState = {
    sessionId: `mk-${randomUUID().slice(0, 12)}`,
    halt: null,
    day: today,
    dayNetUsd: 0,
    dayGrossFeesUsd: 0,
    dayRebateUsd: 0,
    dayNetBeforeRebateUsd: 0,
    totalTrades: 0,
    totalWins: 0,
    totalGrossUsd: 0,
    totalFeesUsd: 0,
    totalGrossFeesUsd: 0,
    totalRebateUsd: 0,
    totalNetBeforeRebateUsd: 0,
    totalNetUsd: 0,
    funnel: EMPTY_FUNNEL(),
    cooldownUntil: {},
    events: [],
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) base.sessionId = obj.sessionId.trim();
  if (typeof obj.halt === 'string' && obj.halt.trim()) base.halt = obj.halt;
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0;
  if (num(obj.day) === today) {
    base.dayNetUsd = num(obj.dayNetUsd);
    base.dayGrossFeesUsd = num(obj.dayGrossFeesUsd);
    base.dayRebateUsd = num(obj.dayRebateUsd);
    base.dayNetBeforeRebateUsd = num(obj.dayNetBeforeRebateUsd);
  }
  base.totalTrades = Math.max(0, Math.trunc(num(obj.totalTrades)));
  base.totalWins = Math.max(0, Math.trunc(num(obj.totalWins)));
  base.totalGrossUsd = num(obj.totalGrossUsd);
  base.totalFeesUsd = num(obj.totalFeesUsd);
  base.totalGrossFeesUsd = num(obj.totalGrossFeesUsd);
  base.totalRebateUsd = num(obj.totalRebateUsd);
  base.totalNetBeforeRebateUsd = num(obj.totalNetBeforeRebateUsd);
  base.totalNetUsd = num(obj.totalNetUsd);
  if (obj.funnel && typeof obj.funnel === 'object' && !Array.isArray(obj.funnel)) {
    const f = obj.funnel as Record<string, unknown>;
    base.funnel = {
      submitted: Math.max(0, Math.trunc(num(f.submitted))),
      aloRejected: Math.max(0, Math.trunc(num(f.aloRejected))),
      placed: Math.max(0, Math.trunc(num(f.placed))),
      canceled: Math.max(0, Math.trunc(num(f.canceled))),
      filledNormal: Math.max(0, Math.trunc(num(f.filledNormal))),
      filledDuringCancel: Math.max(0, Math.trunc(num(f.filledDuringCancel))),
      touchWithoutFill: Math.max(0, Math.trunc(num(f.touchWithoutFill))),
      cancelEscapeRate: null,
    };
    recomputeEscapeRate(base.funnel);
  }
  if (obj.cooldownUntil && typeof obj.cooldownUntil === 'object' && !Array.isArray(obj.cooldownUntil)) {
    for (const [k, v] of Object.entries(obj.cooldownUntil as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > nowMs) base.cooldownUntil[k] = v;
    }
  }
  if (Array.isArray(obj.events)) {
    base.events = obj.events.filter((e): e is MakerEventView =>
      Boolean(e && typeof e === 'object' && typeof (e as MakerEventView).at === 'number' && typeof (e as MakerEventView).message === 'string'),
    ).slice(0, MAX_EVENTS);
  }
  return base;
}

function sizeAtEntropyLevel(snapshot: DepthSnapshot, side: MakerSide, price: number, tick: number): number {
  const levels = side === 'buy' ? snapshot.bids : snapshot.asks;
  if (!levels?.length) return 0;
  let total = 0;
  for (const [px, sz] of levels) {
    if (Math.abs(px - price) <= tick * 0.25) return sz;
    if ((side === 'buy' && px > price) || (side === 'sell' && px < price)) total += sz;
  }
  // 报价深于快照前 20 档时保守计前方总盘口量。
  if ((side === 'buy' && price < levels.at(-1)![0]) || (side === 'sell' && price > levels.at(-1)![0])) {
    return total;
  }
  return 0;
}

function estimateQueueAhead(snapshot: DepthSnapshot, side: MakerSide, price: number, tick: number): number {
  if ((side === 'buy' && price > snapshot.bid + tick * 0.25) || (side === 'sell' && price < snapshot.ask - tick * 0.25)) {
    return 0;
  }
  return sizeAtEntropyLevel(snapshot, side, price, tick);
}

export function createMakerPaperSimulator(callbacks: MakerPaperCallbacks, initial?: {
  config?: unknown;
  runtime?: unknown;
  positions?: unknown;
  storedOrder?: (order: MakerPaperOrder) => MakerOrderRecord | undefined;
  reconciledStaleCount?: number;
}) {
  const { now } = callbacks;
  let config: MakerConfig = initial?.config !== undefined ? loadMakerConfig(initial.config).config : { ...DEFAULT_MAKER_CONFIG, limits: { ...DEFAULT_MAKER_LIMITS }, paper: { ...DEFAULT_MAKER_PAPER }, pairs: {} };
  let runtime: MakerPaperRuntimeState = normalizeRuntime(initial?.runtime, now());

  const activeOrders = new Map<string, MakerPaperOrder>();
  const positions = new Map<string, MakerPosition>();
  const pendingHedges = new Map<string, MakerPendingHedge>();
  if (Array.isArray(initial?.positions)) {
    const tBoot = now();
    for (const raw of initial.positions) {
      if (!raw || typeof raw !== 'object') continue;
      const pos = raw as MakerPosition;
      if (typeof pos.id === 'string' && typeof pos.pairKey === 'string' && pos.qty > 0) {
        // 重启后若旧在途对冲尚未落成，补回在途对冲队列尽快在 Lighter L2 深度补齐对冲，不悬挂裸敞口。
        const normalized: MakerPosition = { ...pos, closingPending: false };
        const alreadyHedged = typeof normalized.hedgedQty === 'number' && Number.isFinite(normalized.hedgedQty)
          ? Math.max(0, Math.min(normalized.qty, normalized.hedgedQty))
          : (normalized.hedgePending ? 0 : normalized.qty);
        normalized.hedgedQty = alreadyHedged;
        const unhedgedQty = Math.max(0, normalized.qty - alreadyHedged);
        if (normalized.hedgePending && unhedgedQty <= QTY_EPS) {
          normalized.hedgePending = false;
        }
        positions.set(pos.pairKey, normalized);
        if (normalized.hedgePending && unhedgedQty > QTY_EPS) {
          const ordId = normalized.entryOrderId || normalized.id;
          pendingHedges.set(`${ordId}#boot`, {
            orderId: ordId,
            pairKey: normalized.pairKey,
            hedgeVenue: normalized.hedgeVenue,
            entropySymbol: normalized.entropySymbol,
            role: 'open',
            entropySide: normalized.side,
            hedgeSide: normalized.side === 'buy' ? 'sell' : 'buy',
            qty: unhedgedQty,
            notionalUsd: unhedgedQty * normalized.entryPriceE,
            fillPriceE: normalized.entryPriceE,
            filledAt: normalized.openedAt,
            hedgeExecuteAt: tBoot + config.paper.simHedgeLatencyMs,
            expectedHedgePx: normalized.entryHedgeExpectedPx || normalized.entryPriceL,
            entryMicroB: normalized.entryMicroB,
            entryLighterMid: normalized.entryLighterMid,
            entropyGrossFeeBps: 0,
            entropyRebateRate: 0,
            entropyNetFeeBps: 0,
            lighterTakerFeeBps: typeof normalized.entryLighterTakerFeeBps === 'number' && Number.isFinite(normalized.entryLighterTakerFeeBps)
              ? normalized.entryLighterTakerFeeBps
              : 0,
            retries: 0,
            positionId: normalized.id,
          });
        }
      }
    }
  }

  const pendingMarkouts = new Map<string, MakerPendingMarkout>();
  const ordersById = new Map<string, MakerPaperOrder>();
  // 已撤订单只保留短时撮合证据。记录终结前的备注，修正终态时替换旧的部分成交摘要。
  const recentCancelNotes = new Map<string, string>();
  const basisTrackers = new Map<string, BasisDecompositionTracker>();
  const adaptiveTrackers = new Map<string, MakerAdaptiveTracker>();
  const binanceTrackers = new Map<string, BinanceLeadTracker>();
  const entropyBookHistory = new Map<string, MakerBookSample[]>();
  const emergencyLastRetryAt = new Map<string, number>();
  const openQuoteScoreByPair = new Map<string, { at: number; entropySymbol: string; bestScoreBps: number }>();
  const slicedPositionIds = new Set<string>();

  let dbPaused = false;
  let dbError: string | null = null;
  let orderSeq = 0;
  let tradeSeq = 0;
  let eventSeq = runtime.events.reduce((max, ev) => Math.max(max, ev.id), 0);
  let stateDirty = false;
  let configDirty = false;

  const orderSlotKey = (pairKey: string, side: MakerSide) => `${pairKey}:${side}`;
  const normalizeSlowSymbolKey = (raw: string, fallbackSlowVenue = 'entropy'): string => {
    const trimmed = raw.trim();
    const idx = trimmed.indexOf(':');
    if (idx > 0) {
      const prefix = trimmed.slice(0, idx).toLowerCase();
      const sym = trimmed.slice(idx + 1).toUpperCase();
      const canonical = prefix === 'io' || prefix === 'entropy'
        ? 'entropy'
        : prefix === 'xyz' || prefix === 'hl-xyz'
          ? 'xyz'
          : prefix === 'hl' || prefix === 'hl-main'
            ? 'hl'
            : fallbackSlowVenue;
      return `${canonical}:${sym}`;
    }
    return `${fallbackSlowVenue}:${trimmed.toUpperCase()}`;
  };
  const slowKeyOfPair = (pairKey: string, entropySymbol: string): string => {
    const parsed = parseMakerPairKey(pairKey);
    return normalizeSlowSymbolKey(entropySymbol, parsed?.slowVenue ?? 'entropy');
  };
  const rollDay = (t: number) => {
    const today = dayStart(t);
    if (today > runtime.day) {
      runtime.day = today;
      runtime.dayNetUsd = 0;
      runtime.dayGrossFeesUsd = 0;
      runtime.dayRebateUsd = 0;
      runtime.dayNetBeforeRebateUsd = 0;
      stateDirty = true;
    }
  };

  const pushEvent = (symbol: string | null, message: string, at = now()) => {
    const ev: MakerEventView = { id: ++eventSeq, at, kind: 'maker', symbol, message: message.slice(0, 400) };
    runtime.events.unshift(ev);
    if (runtime.events.length > MAX_EVENTS) runtime.events.length = MAX_EVENTS;
    callbacks.onEvent?.(at, symbol, message);
    stateDirty = true;
  };

  const emitOrder = (order: MakerPaperOrder) => {
    const {
      hedgeVenue: _hv, entropySymbol: _es, hedgeSide: _hs, placeEffectiveAt: _pe, cancelEffectiveAt: _ce,
      restingExchangeMs: _re, accumulatedFillableSz: _af, filledDuringCancelQty: _fc, fillSeq: _fs,
      hedgedQty: _hq, hedgedPxSum: _hp, hedgedSlipSum: _hsl, sharedSizeDecimals: _sd, minExecQty: _mq,
      seenSameSideAtPx: _ss, priceDecimalsE: _pd, reducePositionId: _rp, matchedTids: _mt, priorCancelExchangeMs: _pc,
      entropyGrossFeeBps: _eg, entropyRebateRate: _er, entropyNetFeeBps: _en, lighterTakerFeeBps: _lt,
      ...record
    } = order;
    callbacks.onOrderUpdate?.({ ...record });
  };

  const getBasisTracker = (pairKey: string): BasisDecompositionTracker => {
    let tracker = basisTrackers.get(pairKey);
    if (!tracker) {
      tracker = new BasisDecompositionTracker(BASIS_FAST_HALF_LIFE_MS, BASIS_STRUCTURAL_HALF_LIFE_MS);
      basisTrackers.set(pairKey, tracker);
    }
    return tracker;
  };

  const otherPositionForSymbol = (slowKey: string, selfPairKey: string): MakerPosition | null => {
    for (const p of positions.values()) {
      if (slowKeyOfPair(p.pairKey, p.entropySymbol) === slowKey && p.pairKey !== selfPairKey) return p;
    }
    return null;
  };

  const otherOpenOrdersForSymbol = (slowKey: string, selfPairKey: string): MakerPaperOrder[] => {
    const list: MakerPaperOrder[] = [];
    for (const o of activeOrders.values()) {
      if (o.role === 'open' && slowKeyOfPair(o.pairKey, o.entropySymbol) === slowKey && o.pairKey !== selfPairKey) list.push(o);
    }
    return list;
  };

  const openOwnerForSymbol = (rawSymbol: string): { kind: 'position' | 'order'; pairKey: string } | null => {
    const slowKey = normalizeSlowSymbolKey(rawSymbol);
    for (const p of positions.values()) {
      if (slowKeyOfPair(p.pairKey, p.entropySymbol) === slowKey) return { kind: 'position', pairKey: p.pairKey };
    }
    for (const o of activeOrders.values()) {
      if (o.role === 'open' && slowKeyOfPair(o.pairKey, o.entropySymbol) === slowKey) return { kind: 'order', pairKey: o.pairKey };
    }
    return null;
  };

  const getAdaptiveTracker = (pairKey: string): MakerAdaptiveTracker => {
    let tracker = adaptiveTrackers.get(pairKey);
    if (!tracker) {
      tracker = new MakerAdaptiveTracker();
      adaptiveTrackers.set(pairKey, tracker);
    }
    return tracker;
  };

  const observeAdaptive = (ctx: MakerPairMarketContext, nowMs: number): MakerAdaptiveTracker => {
    const tracker = getAdaptiveTracker(ctx.pairKey);
    const maxAgeMs = config.limits.maxQuoteAgeSec * 1_000;
    const entFresh = Boolean(ctx.entropyDepth && nowMs - effectiveFreshAt(ctx.entropyDepth.at, ctx.entropyStreamAliveAt, nowMs) <= maxAgeMs);
    const lFresh = Boolean(ctx.lighterDepth && nowMs - effectiveFreshAt(ctx.lighterDepth.at, ctx.lighterStreamAliveAt, nowMs) <= maxAgeMs);
    const bFresh = Boolean(ctx.binanceFeature && nowMs - effectiveFreshAt(ctx.binanceFeature.at, ctx.binanceStreamAliveAt, nowMs) <= maxAgeMs);
    if (entFresh && lFresh && ctx.entropyDepth && ctx.lighterDepth && ctx.entropyDepth.bid > 0 && ctx.entropyDepth.ask >= ctx.entropyDepth.bid && ctx.lighterDepth.bid > 0 && ctx.lighterDepth.ask >= ctx.lighterDepth.bid) {
      const midE = (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2;
      const midL = (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2;
      const tickE = hyperliquidTickAt(midE, ctx.entropySpec.priceDecimals ?? 4);
      const tickBps = midE > 0 ? (tickE / midE) * 10_000 : 0.5;
      const spreadEBps = midE > 0 ? ((ctx.entropyDepth.ask - ctx.entropyDepth.bid) / midE) * 10_000 : 0;
      const spreadLBps = midL > 0 ? ((ctx.lighterDepth.ask - ctx.lighterDepth.bid) / midL) * 10_000 : 0;
      const basis = getBasisTracker(ctx.pairKey);
      const basisWarmed = basis.ebCount >= 5 && basis.lbCount >= 5;
      const basisElBps = basis.effectiveBasisElBps(5, 30, 0);
      const microB = bFresh ? (ctx.binanceFeature?.microB ?? null) : null;
      const rawBasisElBps = basisWarmed && microB && microB > 0 ? ((midE - midL) / microB) * 10_000 : null;
      const lagMs = computeEntropyLagMs(nowMs, ctx.entropyDepth.at, ctx.entropySrcMs, ctx.entropyMedianLagMs, maxAgeMs);
      tracker.observe({
        nowMs,
        tickBps,
        spreadEBps,
        spreadLBps,
        velShortBps: bFresh && ctx.binanceFeature ? ctx.binanceFeature.velShortBps : null,
        basisElBps,
        rawBasisElBps,
        entropyLagMs: lagMs,
        netCostBps: ctx.entropyMakerFee.netFeeBps + ctx.lighterTakerFeeBps,
        cycleMs: config.paper.simPlaceLatencyMs + config.paper.simCancelLatencyMs,
      });
    }
    return tracker;
  };

  const sideInCooldown = (pairKey: string, side: MakerSide, nowMs: number): boolean => {
    const sideUntil = runtime.cooldownUntil[orderSlotKey(pairKey, side)] ?? 0;
    const legacyUntil = runtime.cooldownUntil[pairKey] ?? 0;
    return sideUntil > nowMs || legacyUntil > nowMs;
  };

  const scoreOpenSignal = (
    sig: ReturnType<typeof evaluateMakerSignal>,
    ctx: MakerPairMarketContext,
    adaptiveSnap: MakerAdaptiveSnapshot,
    nowMs: number,
  ): number | null => {
    const instantSpreadLBps = ctx.lighterDepth && ctx.lighterDepth.bid > 0 && ctx.lighterDepth.ask >= ctx.lighterDepth.bid
      ? ((ctx.lighterDepth.ask - ctx.lighterDepth.bid) / ((ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2)) * 10_000
      : 0;
    const ewmaSpreadLBps = adaptiveSnap.inputs?.spreadLBps;
    const spreadLBps = typeof ewmaSpreadLBps === 'number' && Number.isFinite(ewmaSpreadLBps)
      ? 0.5 * instantSpreadLBps + 0.5 * ewmaSpreadLBps
      : instantSpreadLBps;
    const basisElVolBps = adaptiveSnap.inputs?.basisElVolBps ?? 0;
    const scores: number[] = [];
    if (sig.buyQuote && sig.buyQuote.role === 'open' && !sideInCooldown(ctx.pairKey, 'buy', nowMs)) {
      scores.push(computeOpenVenueScoreBps({
        expectedEdgeBps: sig.buyQuote.expectedEdgeBps,
        offsetFromSameBps: sig.buyQuote.offsetFromSameBps,
        spreadLBps,
        basisElVolBps,
        lighterTakerFeeBps: ctx.lighterTakerFeeBps,
      }));
    }
    if (sig.sellQuote && sig.sellQuote.role === 'open' && !sideInCooldown(ctx.pairKey, 'sell', nowMs)) {
      scores.push(computeOpenVenueScoreBps({
        expectedEdgeBps: sig.sellQuote.expectedEdgeBps,
        offsetFromSameBps: sig.sellQuote.offsetFromSameBps,
        spreadLBps,
        basisElVolBps,
        lighterTakerFeeBps: ctx.lighterTakerFeeBps,
      }));
    }
    return scores.length ? Math.max(...scores) : null;
  };

  const setSideCooldown = (pairKey: string, side: MakerSide, untilMs: number, nowMs: number): void => {
    for (const [k, v] of Object.entries(runtime.cooldownUntil)) {
      if (!(v > nowMs)) delete runtime.cooldownUntil[k];
    }
    if (untilMs > nowMs) {
      runtime.cooldownUntil[orderSlotKey(pairKey, side)] = untilMs;
    }
  };

  const getBinanceTracker = (binanceSymbol: string): BinanceLeadTracker => {
    let tracker = binanceTrackers.get(binanceSymbol);
    if (!tracker) {
      tracker = new BinanceLeadTracker();
      binanceTrackers.set(binanceSymbol, tracker);
    }
    return tracker;
  };

  const recordEntropyBook = (rawSymbol: string, snapshot: DepthSnapshot, medianLagMs: number | null) => {
    const bookKey = normalizeSlowSymbolKey(rawSymbol);
    const src = typeof snapshot.src === 'number' && Number.isFinite(snapshot.src) ? snapshot.src : null;
    const effectiveTime = src ?? (medianLagMs !== null ? snapshot.at - medianLagMs : snapshot.at);
    let list = entropyBookHistory.get(bookKey);
    if (!list) { list = []; entropyBookHistory.set(bookKey, list); }
    const last = list.at(-1);
    if (last && last.snapshot.at === snapshot.at && last.snapshot.bid === snapshot.bid && last.snapshot.ask === snapshot.ask && last.src === src) {
      return;
    }
    list.push({ at: snapshot.at, src, effectiveTime, snapshot });
    while (list.length > MAX_BOOK_HISTORY) list.shift();
  };

  const bookForEffectiveTime = (bookKey: string, targetEffectiveMs: number, fallback: DepthSnapshot | null, nowMs: number, medianLagMs: number | null): { ready: boolean; snapshot: DepthSnapshot | null } => {
    const list = entropyBookHistory.get(bookKey);
    if (!list?.length) {
      if (!fallback) return { ready: false, snapshot: null };
      return { ready: true, snapshot: fallback };
    }
    // 找首个 effectiveTime >= targetEffectiveMs 的行情，代表在交易所时刻 targetEffectiveMs 时或紧邻其后的盘口。
    const atOrAfter = list.find(item => item.effectiveTime >= targetEffectiveMs);
    if (atOrAfter) return { ready: true, snapshot: atOrAfter.snapshot };
    // 若最新一条已有有效时间尚未追上 targetEffectiveMs 且未超确认等待上限，则稍候再判定，避免用过旧快照误判 ALO。
    const latest = list.at(-1)!;
    const lagWait = Math.min(MAX_PLACE_CONFIRM_WAIT_MS, Math.max(250, (medianLagMs ?? 300) + 150));
    if ((latest.src !== null || medianLagMs !== null) && nowMs < targetEffectiveMs + lagWait) {
      return { ready: false, snapshot: null };
    }
    return { ready: true, snapshot: latest.snapshot };
  };

  const hasPendingOffset = (pairKey: string, excludeKey?: string): boolean => {
    for (const [k, h] of pendingHedges) {
      if (k !== excludeKey && h.pairKey === pairKey && (h.role === 'close' || h.netOnSettlement)) return true;
    }
    return false;
  };

  const hasPendingHedgeForOrder = (orderId: string): boolean => {
    for (const h of pendingHedges.values()) {
      if (h.orderId === orderId) return true;
    }
    return false;
  };

  const isOrderActive = (orderId: string): boolean => {
    for (const o of activeOrders.values()) {
      if (o.id === orderId) return true;
    }
    return false;
  };

  const hasOwnActiveOpenOrder = (pos: MakerPosition): boolean => {
    const active = activeOrders.get(orderSlotKey(pos.pairKey, pos.side));
    return Boolean(active && active.id === pos.entryOrderId && active.role === 'open');
  };

  const appendOrderNote = (order: MakerPaperOrder, segment: string): void => {
    order.note = order.note ? `${order.note}｜${segment}` : segment;
  };

  const pruneCancelEvidence = (nowMs: number) => {
    for (const id of recentCancelNotes.keys()) {
      const end = ordersById.get(id)?.cancelEffectiveAt;
      if (end == null || nowMs > end + CANCEL_TRADE_GRACE_MS) {
        recentCancelNotes.delete(id);
        stateDirty = true;
      }
    }
  };

  const reviseCancel = (order: MakerPaperOrder, originalNote: string) => {
    recentCancelNotes.delete(order.id);
    order.note = originalNote;
    if (order.status === 'filled_during_cancel') runtime.funnel.filledDuringCancel--;
    else if (order.status === 'filled') runtime.funnel.filledNormal--;
    else {
      runtime.funnel.canceled--;
      if (order.touched) runtime.funnel.touchWithoutFill--;
    }
  };

  const finishCancel = (order: MakerPaperOrder, at: number, nowMs: number) => {
    const slotKey = orderSlotKey(order.pairKey, order.side);
    if (activeOrders.get(slotKey)?.id === order.id) activeOrders.delete(slotKey);
    if (order.strictness === 'strict' && order.cancelEffectiveAt !== null && order.restingExchangeMs !== null && nowMs <= at + CANCEL_TRADE_GRACE_MS) {
      recentCancelNotes.set(order.id, order.note);
    }
    order.doneAt = at;
    order.cancelTotalMs = order.cancelReqAt !== null ? Math.max(0, at - order.cancelReqAt) : null;
    if (order.filledQty > QTY_EPS) {
      const hitDuringCancel = order.filledDuringCancelQty > QTY_EPS;
      order.status = hitDuringCancel ? 'filled_during_cancel' : 'filled';
      if (hitDuringCancel) {
        runtime.funnel.filledDuringCancel++;
        appendOrderNote(order, `部分成交 ${order.filledQty}/${order.qty}（在途穿单 ${order.filledDuringCancelQty}，余量已撤）`);
      } else {
        runtime.funnel.filledNormal++;
        appendOrderNote(order, `部分成交 ${order.filledQty}/${order.qty}（余量已撤）`);
      }
    } else {
      order.status = 'canceled';
      runtime.funnel.canceled++;
      if (order.touched) runtime.funnel.touchWithoutFill++;
    }
    recomputeEscapeRate(runtime.funnel);
    emitOrder(order);
    stateDirty = true;
  };

  const rejectAlo = (order: MakerPaperOrder, at: number) => {
    const slotKey = orderSlotKey(order.pairKey, order.side);
    if (activeOrders.get(slotKey)?.id === order.id) activeOrders.delete(slotKey);
    order.status = 'alo_rejected';
    order.doneAt = at;
    order.cancelTotalMs = order.cancelReqAt !== null ? Math.max(0, at - order.cancelReqAt) : null;
    runtime.funnel.aloRejected++;
    emitOrder(order);
    stateDirty = true;
  };

  const bookOpenSlice = (order: MakerPaperOrder, hedge: MakerPendingHedge, qty: number): MakerPosition => {
    const value = qty * hedge.fillPriceE;
    const gross = value * hedge.entropyGrossFeeBps / 10_000;
    const net = value * hedge.entropyNetFeeBps / 10_000;
    const rebate = Math.max(0, gross - net);
    const existing = positions.get(hedge.pairKey);
    if (existing) {
      existing.qty = roundTo(existing.qty + qty, order.sharedSizeDecimals);
      existing.notionalUsd += value;
      existing.entryPriceE = existing.notionalUsd / existing.qty;
      existing.entryGrossFeeUsd += gross;
      existing.entryRebateUsd += rebate;
      existing.entryNetFeeUsd += net;
      existing.hedgePending = true;
      return existing;
    }
    const pos: MakerPosition = {
      id: hedge.positionId,
      sessionId: order.sessionId,
      mode: order.mode,
      pairKey: hedge.pairKey,
      symbol: order.symbol,
      hedgeVenue: hedge.hedgeVenue,
      entropySymbol: hedge.entropySymbol,
      side: hedge.entropySide,
      qty,
      hedgedQty: 0,
      notionalUsd: value,
      openedAt: hedge.filledAt,
      entryOrderId: order.id,
      entryPriceE: hedge.fillPriceE,
      entryPriceL: hedge.expectedHedgePx,
      entryHedgeExpectedPx: hedge.expectedHedgePx,
      entryHedgeSlipBps: null,
      entryGrossFeeUsd: gross,
      entryRebateUsd: rebate,
      entryNetFeeUsd: net,
      entryLighterTakerFeeBps: hedge.lighterTakerFeeBps,
      hedgePending: true,
      closingPending: false,
      closeRetries: 0,
      entryMicroB: hedge.entryMicroB,
      entryLighterMid: hedge.entryLighterMid,
      markout1sBps: order.markout1sBps,
      markout3sBps: order.markout3sBps,
      markout10sBps: order.markout10sBps,
    };
    positions.set(hedge.pairKey, pos);
    return pos;
  };

  const applyOrderFill = (
    order: MakerPaperOrder,
    fillQtyRaw: number,
    fillAt: number,
    ctx: MakerPairMarketContext,
    isDuringCancel: boolean,
    closeReason?: string,
  ) => {
    const prevFilled = order.filledQty;
    const remainingBefore = roundTo(Math.max(0, order.qty - prevFilled), order.sharedSizeDecimals);
    const existingPos = positions.get(order.pairKey);
    let fillQty = Math.min(remainingBefore, fillQtyRaw);
    if (order.role === 'close') {
      // 迟到的减仓成交只能扣原仓尚未被更早成交占用的数量。
      if (!existingPos || existingPos.id !== order.reducePositionId || existingPos.side === order.side) return;
      let available = existingPos.qty;
      for (const h of pendingHedges.values()) {
        if (h.pairKey === order.pairKey && h.entropySide === order.side) available -= h.qty;
      }
      fillQty = Math.min(fillQty, roundTo(available, order.sharedSizeDecimals));
    }
    if (!(fillQty > QTY_EPS)) return;

    const nextFilled = roundTo(prevFilled + fillQty, order.sharedSizeDecimals);
    const remainingAfter = roundTo(Math.max(0, order.qty - nextFilled), order.sharedSizeDecimals);
    const isComplete = remainingAfter <= QTY_EPS;
    order.filledQty = isComplete ? order.qty : nextFilled;
    if (isDuringCancel) {
      order.filledDuringCancelQty = roundTo(order.filledDuringCancelQty + fillQty, order.sharedSizeDecimals);
    }
    order.fillPrice = order.quotePrice;

    const microB = ctx.binanceFeature?.microB ?? order.refMicroB;
    const lighterMid = ctx.lighterDepth ? (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2 : order.refLighterMid;
    const hedgeSide: MakerSide = order.side === 'buy' ? 'sell' : 'buy';
    const expectedHedge = ctx.lighterDepth
      ? vwapByQty(hedgeSide === 'buy' ? ctx.lighterDepth.asks : ctx.lighterDepth.bids, fillQty)
      : null;
    const quoteHedgePx = order.hedgeExpectedPx;
    const fillHedgeExpectedPx = expectedHedge ?? quoteHedgePx ?? lighterMid;
    // 保留下单时刻记录的 order.hedgeExpectedPx（仅缺省时兜底），首次成交时记录挂单驻留期对冲腿漂移供审计。
    if (order.hedgeExpectedPx === null) {
      order.hedgeExpectedPx = fillHedgeExpectedPx;
    }
    if (prevFilled <= QTY_EPS && quoteHedgePx !== null && quoteHedgePx > 0 && expectedHedge !== null && expectedHedge > 0) {
      const driftDir = order.side === 'buy' ? 1 : -1;
      const restingDriftBps = (driftDir * (expectedHedge - quoteHedgePx) / quoteHedgePx) * 10_000;
      const sign = restingDriftBps >= 0 ? '+' : '';
      appendOrderNote(order, `成交预期对冲 ${fillHedgeExpectedPx.toPrecision(6)}（挂单期漂移 ${sign}${restingDriftBps.toFixed(2)} bps）`);
    }

    // 任何成交（含 recentCancelNotes 宽限窗迟到成交）都立即撤销同侧其余活跃替补单，防止双倍建仓或超量减仓。
    const sameOrder = activeOrders.get(orderSlotKey(order.pairKey, order.side));
    if (sameOrder && sameOrder.id !== order.id && sameOrder.status !== 'pending_cancel') {
      requestCancel(sameOrder, fillAt, '同侧前序挂单已成交，撤单收敛');
    }

    if (prevFilled <= QTY_EPS) {
      // 取消同标的另一方向活跃挂单（单仓管理，不双边叠加裸敞口）。
      const oppKey = orderSlotKey(order.pairKey, hedgeSide);
      const oppOrder = activeOrders.get(oppKey);
      if (oppOrder && oppOrder.status !== 'pending_cancel') {
        requestCancel(oppOrder, fillAt, '同标的另一侧已成交，撤单收敛');
      }
      // 同 Entropy 标的开仓互斥：任一配对开仓首次成交瞬间，立即撤销同标的其他场所配对的全部活跃开仓挂单。
      if (order.role === 'open') {
        for (const peerOrd of otherOpenOrdersForSymbol(order.entropySymbol, order.pairKey)) {
          if (peerOrd.status !== 'pending_cancel') {
            requestCancel(peerOrd, fillAt, '同标的另一配对已成交持仓，撤单去重');
          }
        }
      }
    }

    const hedgeDelayMs = order.simNotifyMs + order.simHedgeMs;
    const netOnSettlement = order.role === 'open'
      && (Boolean(existingPos && existingPos.side !== order.side) || hasPendingOffset(order.pairKey));
    const hedge: MakerPendingHedge = {
      orderId: order.id,
      pairKey: order.pairKey,
      hedgeVenue: order.hedgeVenue,
      entropySymbol: order.entropySymbol,
      role: order.role,
      entropySide: order.side,
      hedgeSide,
      qty: fillQty,
      notionalUsd: fillQty * order.quotePrice,
      fillPriceE: order.quotePrice,
      filledAt: fillAt,
      hedgeExecuteAt: fillAt + hedgeDelayMs,
      expectedHedgePx: fillHedgeExpectedPx,
      entryMicroB: microB,
      entryLighterMid: lighterMid,
      entropyGrossFeeBps: order.entropyGrossFeeBps,
      entropyRebateRate: order.entropyRebateRate,
      entropyNetFeeBps: order.entropyNetFeeBps,
      lighterTakerFeeBps: order.lighterTakerFeeBps,
      retries: 0,
      netOnSettlement,
      positionId: existingPos && !netOnSettlement ? existingPos.id : `mp-${fillAt.toString(36)}-${(++tradeSeq).toString(36)}`,
      ...(closeReason ? { closeReason } : {}),
    };
    pendingHedges.set(`${order.id}#${++order.fillSeq}`, hedge);
    if (order.role === 'open' && !netOnSettlement) {
      bookOpenSlice(order, hedge, fillQty);
      // 建仓后立即检查跨标的全局 maxOpen / maxNotionalUsd 上限，主动撤离其余标的静置开仓单。
      const openNotionalNow = [...positions.values()].reduce((s, p) => s + p.notionalUsd, 0);
      for (const peerOrd of activeOrders.values()) {
        if (peerOrd.role !== 'open' || peerOrd.pairKey === order.pairKey || peerOrd.status === 'pending_cancel') continue;
        const peerPos = positions.get(peerOrd.pairKey);
        if (peerPos && peerPos.entryOrderId === peerOrd.id) continue;
        const peerCfg = config.pairs[peerOrd.pairKey] ?? DEFAULT_MAKER_PAIR;
        if (positions.size >= config.limits.maxOpen || openNotionalNow + peerCfg.notionalUsd > config.limits.maxNotionalUsd) {
          requestCancel(peerOrd, fillAt, '全局持仓上限已满，撤回其余标的开仓单');
        }
      }
    } else if (existingPos) {
      existingPos.closingPending = true;
    }

    if (prevFilled <= QTY_EPS && ctx.binanceSymbol) {
      pendingMarkouts.set(order.id, {
        orderId: order.id,
        pairKey: order.pairKey,
        hedgeVenue: order.hedgeVenue,
        binanceSymbol: ctx.binanceSymbol,
        side: order.side,
        filledAt: fillAt,
        entryMicroB: microB,
        entryLighterMid: lighterMid,
        done1s: false,
        done3s: false,
        done10s: false,
        tradeIds: [],
      });
    }

    if (isComplete) {
      const slotKey = orderSlotKey(order.pairKey, order.side);
      if (activeOrders.get(slotKey)?.id === order.id) activeOrders.delete(slotKey);
      const hitDuringCancel = isDuringCancel || order.filledDuringCancelQty > QTY_EPS;
      order.status = hitDuringCancel ? 'filled_during_cancel' : 'filled';
      order.doneAt = fillAt;
      order.cancelTotalMs = hitDuringCancel && order.cancelReqAt !== null ? Math.max(0, fillAt - order.cancelReqAt) : null;
      if (hitDuringCancel) runtime.funnel.filledDuringCancel++;
      else runtime.funnel.filledNormal++;
      recomputeEscapeRate(runtime.funnel);
    }

    const fillTag = isComplete
      ? (isDuringCancel ? '撤单在途被打穿' : 'ALO 挂单成交')
      : (isDuringCancel ? '撤单在途部分成交' : 'ALO 部分成交');
    const qtyTag = isComplete && prevFilled <= QTY_EPS ? `${fillQty}` : `${fillQty}（累计 ${order.filledQty}/${order.qty}）`;
    pushEvent(
      order.pairKey,
      `${fillTag} ${order.role === 'open' ? '开仓' : '减仓'} ${order.side === 'buy' ? '买' : '卖'} ${qtyTag} @ ${order.quotePrice}（排 ${hedgeDelayMs}ms Lighter 对冲）`,
      fillAt,
    );
    if (isComplete || order.doneAt === null) emitOrder(order);
    stateDirty = true;
  };

  const requestCancel = (order: MakerPaperOrder, at: number, reason: string) => {
    if (order.status === 'canceled' || order.status === 'alo_rejected' || order.status === 'filled' || order.status === 'filled_during_cancel') {
      return;
    }
    // L203：同一订单从首次撤单请求记起止时间，后续重复触发不重置 `cancelReqAt` 与 `cancelEffectiveAt`。
    if (order.status === 'pending_cancel') return;
    order.cancelReqAt ??= at;
    order.cancelReason ??= reason;
    const baseAt = Math.max(at, order.placeEffectiveAt);
    order.cancelEffectiveAt = baseAt + order.simCancelMs;
    if (order.status === 'resting') {
      order.status = 'pending_cancel';
      emitOrder(order);
      stateDirty = true;
    } else {
      // pending_place 期间收到撤单请求：先标出待撤意图与原因，待 placeEffectiveAt 确认是否 ALO 拒单后再转 pending_cancel。
      order.status = 'pending_cancel';
      emitOrder(order);
      stateDirty = true;
    }
  };

  /** 仅用于 optimistic（触价即成对照上界）模式的盘口触价判定；strict 模式完全由真实逐笔成交驱动。 */
  const checkOptimisticFillOnBook = (order: MakerPaperOrder, snapshot: DepthSnapshot): boolean => {
    const askE = snapshot.ask;
    const bidE = snapshot.bid;
    if (!(bidE > 0 && askE >= bidE)) return false;

    const tick = hyperliquidTickAt(order.quotePrice, order.priceDecimalsE);
    const sameSideAtOrBetter = order.side === 'buy'
      ? bidE >= order.quotePrice - tick * 0.25
      : askE <= order.quotePrice + tick * 0.25;
    if (sameSideAtOrBetter) order.seenSameSideAtPx = true;

    const touched = order.side === 'buy' ? askE <= order.quotePrice : bidE >= order.quotePrice;
    // 同侧档被吃光：仅当实盘同侧一档曾达到/优于挂单价后再跌穿/升穿时触发，防止点差内侧虚拟挂单首 tick 误判成交。
    const levelEatenThrough = order.seenSameSideAtPx && (
      order.side === 'buy'
        ? bidE < order.quotePrice - tick * 0.25
        : askE > order.quotePrice + tick * 0.25
    );
    if (touched || levelEatenThrough) order.touched = true;
    return touched || levelEatenThrough;
  };

  const settlePendingHedge = (hedgeKey: string, hedge: MakerPendingHedge, nowMs: number, ctx: MakerPairMarketContext | undefined): boolean => {
    const depth = ctx?.lighterDepth ?? null;
    let fillPx = depth ? vwapByQty(hedge.hedgeSide === 'buy' ? depth.asks : depth.bids, hedge.qty) : null;
    if (fillPx === null) {
      if (hedge.retries < 5) {
        hedge.retries++;
        hedge.hedgeExecuteAt = nowMs + 200;
        stateDirty = true;
        return false;
      }
      // 兜底按当前一档/预期对冲价收敛并记事件，不无限悬挂。
      fillPx = depth ? (hedge.hedgeSide === 'buy' ? depth.ask : depth.bid) : hedge.expectedHedgePx;
      pushEvent(hedge.pairKey, `Lighter 深度持续不足，模拟对冲按兜底价 ${fillPx.toPrecision(6)} 结清`, nowMs);
    }

    const dirHedge = hedge.hedgeSide === 'buy' ? 1 : -1;
    const slipBps = hedge.expectedHedgePx > 0
      ? (dirHedge * (fillPx - hedge.expectedHedgePx) / hedge.expectedHedgePx) * 10_000
      : 0;
    const order = ordersById.get(hedge.orderId);
    let pos = positions.get(hedge.pairKey);
    // 只有整笔能入账才允许更新订单对冲均价并出队；不变量冲突时必须移出队列并熔断，避免永久死锁该配对。
    const invariantBroken = hedge.netOnSettlement
      ? !order
      : (!pos || pos.id !== hedge.positionId || (hedge.role === 'open') !== (pos.side === hedge.entropySide)
          || (hedge.role === 'close' && hedge.qty > pos.qty + QTY_EPS));
    if (invariantBroken) {
      pendingHedges.delete(hedgeKey);
      if (pos) {
        pos.hedgePending = [...pendingHedges.values()].some(h => h.positionId === pos!.id && h.role === 'open' && !h.netOnSettlement);
        pos.closingPending = hasPendingOffset(pos.pairKey);
      }
      const msg = `模拟对冲状态不变量异常（${hedge.pairKey} ${hedge.orderId}），已移出阻塞队列并熔断停发新单待人工核查`;
      runtime.halt = msg;
      config = { ...config, on: false };
      configDirty = true;
      cancelAllActive(nowMs, msg);
      pushEvent(hedge.pairKey, msg, nowMs);
      stateDirty = true;
      return true;
    }
    const lighterTakerFeeBps = hedge.lighterTakerFeeBps > 0 || !ctx ? hedge.lighterTakerFeeBps : ctx.lighterTakerFeeBps;
    const sharedDec = order?.sharedSizeDecimals
      ?? (ctx ? Math.min(ctx.entropySpec.sizeDecimals ?? 2, ctx.lighterSpec.sizeDecimals ?? 2) : 6);
    let openQty = hedge.qty;
    let closed: MakerTradeRecord | undefined;
    if (pos && pos.side !== hedge.entropySide) {
      const closeQty = Math.min(pos.qty, hedge.qty);
      closed = closePositionSlice(
        pos, closeQty, sharedDec, hedge.fillPriceE, fillPx,
        hedge.entropyGrossFeeBps, hedge.entropyNetFeeBps, lighterTakerFeeBps, nowMs,
        hedge.netOnSettlement ? 'opposite_open_fill' : hedge.closeReason ?? 'reduce_alo',
        hedgeKey,
      );
      openQty = roundTo(hedge.qty - closeQty, sharedDec);
    }
    if (openQty > QTY_EPS) {
      if (hedge.netOnSettlement) pos = bookOpenSlice(order!, hedge, openQty);
      const entry = pos!;
      const prevHedged = entry.hedgedQty ?? 0;
      const nextHedged = roundTo(prevHedged + openQty, sharedDec);
      entry.entryPriceL = (entry.entryPriceL * prevHedged + fillPx * openQty) / nextHedged;
      entry.entryHedgeExpectedPx = (entry.entryHedgeExpectedPx * prevHedged + hedge.expectedHedgePx * openQty) / nextHedged;
      entry.entryHedgeSlipBps = ((entry.entryHedgeSlipBps ?? 0) * prevHedged + slipBps * openQty) / nextHedged;
      entry.hedgedQty = Math.min(entry.qty, nextHedged);
      const fee = openQty * fillPx * lighterTakerFeeBps / 10_000;
      entry.entryGrossFeeUsd += fee;
      entry.entryNetFeeUsd += fee;
      entry.entryLighterTakerFeeBps = lighterTakerFeeBps;
      entry.hedgePending = [...pendingHedges].some(([k, h]) =>
        k !== hedgeKey && h.positionId === entry.id && h.role === 'open' && !h.netOnSettlement);
      entry.closingPending = hasPendingOffset(entry.pairKey, hedgeKey);
    }
    if (order) {
      order.hedgedQty = roundTo(order.hedgedQty + hedge.qty, order.sharedSizeDecimals);
      order.hedgedPxSum += fillPx * hedge.qty;
      order.hedgedSlipSum += slipBps * hedge.qty;
      order.hedgePrice = order.hedgedQty > QTY_EPS ? order.hedgedPxSum / order.hedgedQty : fillPx;
      order.hedgeSlipBps = order.hedgedQty > QTY_EPS ? order.hedgedSlipSum / order.hedgedQty : slipBps;
      order.hedgeAt = nowMs;
      emitOrder(order);
    } else {
      callbacks.onOrderHedgeBackfill?.(hedge.orderId, { hedgePrice: fillPx, hedgeAt: nowMs, hedgeSlipBps: slipBps });
    }
    // 成交回调会立即持久化，必须已完成反向建仓且不能把本笔重新存进在途队列。
    pendingHedges.delete(hedgeKey);
    stateDirty = true;
    if (closed) callbacks.onTradeClosed?.(closed);
    return true;
  };

  const closePositionSlice = (
    pos: MakerPosition,
    closeQtyRaw: number,
    sharedDec: number,
    exitPriceE: number,
    exitPriceL: number,
    exitEntropyGrossBps: number,
    exitEntropyNetBps: number,
    exitLighterTakerBps: number,
    closedAt: number,
    reason: string,
    settlingHedgeKey?: string,
  ) => {
    const closeQty = Math.min(pos.qty, closeQtyRaw);
    if (!(closeQty > QTY_EPS)) return;
    const remainQty = roundTo(Math.max(0, pos.qty - closeQty), sharedDec);
    const isFullClose = remainQty <= QTY_EPS;
    const ratio = isFullClose ? 1 : (pos.qty > QTY_EPS ? closeQty / pos.qty : 1);

    const sliceEntryGrossFee = isFullClose ? pos.entryGrossFeeUsd : pos.entryGrossFeeUsd * ratio;
    const sliceEntryRebate = isFullClose ? pos.entryRebateUsd : pos.entryRebateUsd * ratio;
    const sliceEntryNetFee = isFullClose ? pos.entryNetFeeUsd : pos.entryNetFeeUsd * ratio;
    const sliceNotionalUsd = isFullClose ? pos.notionalUsd : closeQty * pos.entryPriceE;

    const dirE = pos.side === 'buy' ? 1 : -1;
    const dirL = -dirE;
    const grossE = dirE * (exitPriceE - pos.entryPriceE) * closeQty;
    const grossL = dirL * (exitPriceL - pos.entryPriceL) * closeQty;
    const grossUsd = grossE + grossL;

    const exitNotionalE = closeQty * exitPriceE;
    const exitNotionalL = closeQty * exitPriceL;
    const exitGrossE = exitNotionalE * (exitEntropyGrossBps / 10_000);
    const exitNetE = exitNotionalE * (exitEntropyNetBps / 10_000);
    const exitRebateE = Math.max(0, exitGrossE - exitNetE);
    const exitFeeL = exitNotionalL * (exitLighterTakerBps / 10_000);

    const grossFeesUsd = sliceEntryGrossFee + exitGrossE + exitFeeL;
    const rebateUsd = sliceEntryRebate + exitRebateE;
    const feesUsd = sliceEntryNetFee + exitNetE + exitFeeL;
    const netBeforeRebateUsd = grossUsd - grossFeesUsd;
    const netUsd = grossUsd - feesUsd;

    let tradeId: string;
    if (isFullClose && !slicedPositionIds.has(pos.id)) {
      tradeId = pos.id;
    } else {
      slicedPositionIds.add(pos.id);
      tradeId = `${pos.id}-p${closedAt.toString(36)}-${randomUUID().slice(0, 4)}-${(++tradeSeq).toString(36)}`;
    }

    if (isFullClose) {
      positions.delete(pos.pairKey);
      emergencyLastRetryAt.delete(pos.id);
      slicedPositionIds.delete(pos.id);
    } else {
      pos.qty = remainQty;
      if (typeof pos.hedgedQty === 'number' && Number.isFinite(pos.hedgedQty)) {
        pos.hedgedQty = Math.min(remainQty, roundTo(Math.max(0, pos.hedgedQty - closeQty), sharedDec));
      }
      pos.notionalUsd = Math.max(0, pos.notionalUsd - sliceNotionalUsd);
      pos.entryGrossFeeUsd -= sliceEntryGrossFee;
      pos.entryRebateUsd = Math.max(0, pos.entryRebateUsd - sliceEntryRebate);
      pos.entryNetFeeUsd -= sliceEntryNetFee;
      pos.closingPending = hasPendingOffset(pos.pairKey, settlingHedgeKey);
    }

    rollDay(closedAt);
    runtime.dayNetUsd += netUsd;
    runtime.dayGrossFeesUsd += grossFeesUsd;
    runtime.dayRebateUsd += rebateUsd;
    runtime.dayNetBeforeRebateUsd += netBeforeRebateUsd;

    runtime.totalTrades++;
    if (netUsd > 0) runtime.totalWins++;
    runtime.totalGrossUsd += grossUsd;
    runtime.totalFeesUsd += feesUsd;
    runtime.totalGrossFeesUsd += grossFeesUsd;
    runtime.totalRebateUsd += rebateUsd;
    runtime.totalNetBeforeRebateUsd += netBeforeRebateUsd;
    runtime.totalNetUsd += netUsd;

    const entryMarkout = ordersById.get(pos.entryOrderId);
    const trade: MakerTradeRecord = {
      id: tradeId,
      sessionId: pos.sessionId,
      mode: pos.mode,
      pairKey: pos.pairKey,
      symbol: pos.symbol,
      side: pos.side,
      strictness: config.paper.strictness,
      qty: closeQty,
      notionalUsd: sliceNotionalUsd,
      openedAt: pos.openedAt,
      closedAt,
      entryPriceE: pos.entryPriceE,
      entryPriceL: pos.entryPriceL,
      exitPriceE,
      exitPriceL,
      grossUsd,
      feesUsd,
      grossFeesUsd,
      rebateUsd,
      netBeforeRebateUsd,
      netUsd,
      reason,
      markout1sBps: entryMarkout?.markout1sBps ?? pos.markout1sBps,
      markout3sBps: entryMarkout?.markout3sBps ?? pos.markout3sBps,
      markout10sBps: entryMarkout?.markout10sBps ?? pos.markout10sBps,
    };

    const pendingM = pendingMarkouts.get(pos.entryOrderId);
    if (pendingM && !pendingM.tradeIds.includes(trade.id)) pendingM.tradeIds.push(trade.id);
    pushEvent(
      pos.pairKey,
      `观察盘${isFullClose ? '平仓完成' : `部分平仓 ${closeQty}（余 ${remainQty}）`}（${reason}）：净盈亏 ${netUsd >= 0 ? '+' : ''}$${netUsd.toFixed(3)}（返前 ${netBeforeRebateUsd >= 0 ? '+' : ''}$${netBeforeRebateUsd.toFixed(3)}）`,
      closedAt,
    );

    if (runtime.dayNetUsd <= -config.limits.dailyLossUsd) {
      runtime.halt = `观察盘当日累计亏损 $${Math.abs(runtime.dayNetUsd).toFixed(2)} 达到上限 $${config.limits.dailyLossUsd}`;
      config = { ...config, on: false };
      configDirty = true;
      cancelAllActive(closedAt, runtime.halt);
      pushEvent(null, runtime.halt, closedAt);
    }
    stateDirty = true;
    return trade;
  };

  const closePositionWithLegs = (
    pos: MakerPosition,
    exitPriceE: number,
    exitPriceL: number,
    exitEntropyGrossBps: number,
    exitEntropyNetBps: number,
    exitLighterTakerBps: number,
    closedAt: number,
    reason: string,
  ) => {
    const trade = closePositionSlice(
      pos,
      pos.qty,
      6,
      exitPriceE,
      exitPriceL,
      exitEntropyGrossBps,
      exitEntropyNetBps,
      exitLighterTakerBps,
      closedAt,
      reason,
    );
    if (trade) callbacks.onTradeClosed?.(trade);
  };

  const cancelAllActive = (at: number, reason: string) => {
    for (const order of activeOrders.values()) {
      requestCancel(order, at, reason);
    }
  };

  const advanceOrder = (
    order: MakerPaperOrder,
    ctx: MakerPairMarketContext | undefined,
    nowMs: number,
    opts?: { deferCancelFinish?: boolean },
  ) => {
    // 1. 若还在挂单生效前且未进入 resting（restingAt === null），等待到 placeEffectiveAt 后按 Entropy src 盘口检验 ALO 是否被穿。
    if (order.restingAt === null) {
      if (nowMs < order.placeEffectiveAt) return;
      const orderSlowKey = slowKeyOfPair(order.pairKey, order.entropySymbol);
      const check = bookForEffectiveTime(orderSlowKey, order.placeEffectiveAt, ctx?.entropyDepth ?? null, nowMs, ctx?.entropyMedianLagMs ?? null);
      if (!check.ready || !check.snapshot) return;

      const snap = check.snapshot;
      const crossed = order.side === 'buy' ? order.quotePrice >= snap.ask : order.quotePrice <= snap.bid;
      if (crossed) {
        rejectAlo(order, Math.max(nowMs, order.placeEffectiveAt));
        return;
      }

      const tick = hyperliquidTickAt(order.quotePrice, order.priceDecimalsE);
      order.restingAt = order.placeEffectiveAt;
      order.queueAheadSz = estimateQueueAhead(snap, order.side, order.quotePrice, tick);
      order.queueRemainingSz = order.queueAheadSz;
      const hasMedianLag = typeof ctx?.entropyMedianLagMs === 'number' && Number.isFinite(ctx.entropyMedianLagMs);
      const fallbackExchangeMs = order.restingAt - (hasMedianLag ? Math.max(0, ctx!.entropyMedianLagMs!) : 0);
      const snapProjectedMs = typeof snap.src === 'number' && Number.isFinite(snap.src)
        ? snap.src + Math.max(0, order.restingAt - snap.at)
        : fallbackExchangeMs;
      order.restingExchangeMs = hasMedianLag
        ? Math.max(snapProjectedMs, fallbackExchangeMs)
        : snapProjectedMs;
      // 盘口时间偏移可能缩小，使相邻报价的来源窗口重叠。重叠段仅归旧单，且不顺延本单的撤单上界。
      if (order.strictness === 'strict') {
        for (const prev of ordersById.values()) {
          if (slowKeyOfPair(prev.pairKey, prev.entropySymbol) !== orderSlowKey || prev.side !== order.side || prev.strictness !== 'strict'
            || prev.doneAt === null || prev.restingAt === null || prev.restingExchangeMs === null || prev.cancelEffectiveAt === null
            || order.restingAt > prev.cancelEffectiveAt + CANCEL_TRADE_GRACE_MS) continue;
          const end = prev.restingExchangeMs + Math.max(0, prev.cancelEffectiveAt - prev.restingAt);
          order.priorCancelExchangeMs = Math.max(order.priorCancelExchangeMs ?? 0, end);
        }
      }
      order.seenSameSideAtPx = order.side === 'buy'
        ? snap.bid >= order.quotePrice - tick * 0.25
        : snap.ask <= order.quotePrice + tick * 0.25;
      runtime.funnel.placed++;
      if (order.cancelReqAt === null) order.status = 'resting';
      emitOrder(order);
      stateDirty = true;
    }

    // 2. 在途撤单检查（L203）：optimistic 沿用盘口打穿判 filled_during_cancel；strict 由真实逐笔成交驱动，此处仅在到期时结清余量。
    if (order.status === 'pending_cancel' && order.cancelEffectiveAt !== null) {
      if (order.strictness === 'optimistic' && ctx?.entropyDepth && checkOptimisticFillOnBook(order, ctx.entropyDepth)) {
        const remaining = roundTo(Math.max(0, order.qty - order.filledQty), order.sharedSizeDecimals);
        applyOrderFill(order, remaining, nowMs, ctx, true);
        return;
      }
      if (!opts?.deferCancelFinish && nowMs >= order.cancelEffectiveAt) {
        finishCancel(order, order.cancelEffectiveAt, nowMs);
        return;
      }
      return;
    }

    // 3. resting 状态：optimistic 走盘口触价全额成交；strict 仅由 onEntropyTrades 真实逐笔成交量驱动，不按 l2Book 猜成交。
    if (order.status === 'resting' && order.strictness === 'optimistic' && ctx?.entropyDepth && checkOptimisticFillOnBook(order, ctx.entropyDepth)) {
      const remaining = roundTo(Math.max(0, order.qty - order.filledQty), order.sharedSizeDecimals);
      applyOrderFill(order, remaining, nowMs, ctx, false);
    }
  };

  const submitOrder = (cand: MakerQuoteCandidate, ctx: MakerPairMarketContext, predFairE: number, nowMs: number) => {
    const paper = config.paper;
    const priceDecimalsE = ctx.entropySpec.priceDecimals ?? 4;
    const tick = hyperliquidTickAt(cand.quotePrice, priceDecimalsE);
    const { sharedSizeDecimals, minExecQty } = computeMinExecQty(cand.quotePrice, ctx.entropySpec, ctx.lighterSpec);
    const id = `mo-${nowMs.toString(36)}-${(++orderSeq).toString(36)}`;
    const refMicroB = ctx.binanceFeature?.microB ?? cand.quotePrice;
    const refLighterMid = ctx.lighterDepth ? (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2 : cand.hedgeExpectedPx;
    const queueAheadSz = ctx.entropyDepth ? estimateQueueAhead(ctx.entropyDepth, cand.side, cand.quotePrice, tick) : 0;

    const order: MakerPaperOrder = {
      id,
      sessionId: runtime.sessionId,
      mode: config.mode,
      pairKey: ctx.pairKey,
      symbol: ctx.entropySymbol,
      hedgeVenue: ctx.hedgeVenue,
      entropySymbol: ctx.entropySymbol,
      side: cand.side,
      hedgeSide: cand.side === 'buy' ? 'sell' : 'buy',
      role: cand.role,
      ...(cand.role === 'close' ? { reducePositionId: positions.get(ctx.pairKey)?.id } : {}),
      strictness: paper.strictness,
      qty: cand.qty,
      filledQty: 0,
      quotePrice: cand.quotePrice,
      predFairE,
      refMicroB,
      refLighterMid,
      queueAheadSz,
      queueRemainingSz: queueAheadSz,
      status: 'pending_place',
      cancelReason: null,
      touched: false,
      simPlaceMs: paper.simPlaceLatencyMs,
      simCancelMs: paper.simCancelLatencyMs,
      simNotifyMs: paper.simFillNotifyMs,
      simHedgeMs: paper.simHedgeLatencyMs,
      createdAt: nowMs,
      restingAt: null,
      cancelReqAt: null,
      doneAt: null,
      fillPrice: null,
      hedgeExpectedPx: cand.hedgeExpectedPx,
      hedgePrice: null,
      hedgeAt: null,
      hedgeSlipBps: null,
      cancelTotalMs: null,
      markout1sBps: null,
      markout3sBps: null,
      markout10sBps: null,
      markoutL1sBps: null,
      markoutL3sBps: null,
      markoutL10sBps: null,
      note: `预期净边际 ${cand.expectedEdgeBps.toFixed(2)} bps`,
      placeEffectiveAt: nowMs + paper.simPlaceLatencyMs,
      cancelEffectiveAt: null,
      restingExchangeMs: null,
      accumulatedFillableSz: 0,
      filledDuringCancelQty: 0,
      fillSeq: 0,
      hedgedQty: 0,
      hedgedPxSum: 0,
      hedgedSlipSum: 0,
      sharedSizeDecimals,
      minExecQty,
      seenSameSideAtPx: false,
      priceDecimalsE,
      entropyGrossFeeBps: ctx.entropyMakerFee.grossFeeBps,
      entropyRebateRate: ctx.entropyMakerFee.rebateRate,
      entropyNetFeeBps: ctx.entropyMakerFee.netFeeBps,
      lighterTakerFeeBps: ctx.lighterTakerFeeBps,
    };

    activeOrders.set(orderSlotKey(ctx.pairKey, cand.side), order);
    ordersById.set(order.id, order);
    if (ordersById.size > 500) {
      for (const candidateId of ordersById.keys()) {
        if (ordersById.size <= 500) break;
        if (!recentCancelNotes.has(candidateId) && !isOrderActive(candidateId) && !pendingMarkouts.has(candidateId) && !hasPendingHedgeForOrder(candidateId)) {
          ordersById.delete(candidateId);
        }
      }
    }
    runtime.funnel.submitted++;
    emitOrder(order);
    stateDirty = true;

    // 0 ms 延迟场景立即可尝试推进一次
    if (paper.simPlaceLatencyMs === 0) {
      advanceOrder(order, ctx, nowMs);
    }
  };

  const backfillSlices = (mo: MakerPendingMarkout, order: MakerPaperOrder, write: MakerPaperCallbacks['onTradeMarkout']) => {
    if (!write || !mo.tradeIds.length) return;
    const { markout1sBps, markout3sBps, markout10sBps } = order;
    if (markout1sBps === null && markout3sBps === null && markout10sBps === null) return;
    for (const id of mo.tradeIds) write(id, { markout1sBps, markout3sBps, markout10sBps });
  };

  const stepMarkouts = (nowMs: number, lookupContext: (pairKey: string) => MakerPairMarketContext | undefined, onBackfillTrade?: MakerPaperCallbacks['onTradeMarkout']) => {
    for (const [id, mo] of pendingMarkouts) {
      const elapsed = nowMs - mo.filledAt;
      if (elapsed < 1_000) continue;
      const ctx = lookupContext(mo.pairKey);
      const maxAgeMs = config.limits.maxQuoteAgeSec * 1_000;
      const microNow = ctx?.binanceFeature && nowMs - effectiveFreshAt(ctx.binanceFeature.at, ctx.binanceStreamAliveAt, nowMs) <= maxAgeMs
        ? ctx.binanceFeature.microB
        : null;
      const lighterNow = ctx?.lighterDepth && ctx.lighterDepth.bid > 0 && ctx.lighterDepth.ask >= ctx.lighterDepth.bid
        && nowMs - effectiveFreshAt(ctx.lighterDepth.at, ctx.lighterStreamAliveAt, nowMs) <= maxAgeMs
        ? (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2
        : null;
      const dir = mo.side === 'buy' ? 1 : -1;
      const calc = (base: number, cur: number | null) => (cur !== null && base > 0 ? (dir * (cur - base) / base) * 10_000 : null);

      const order = ordersById.get(id);
      let updated = false;
      if (!mo.done1s && elapsed >= 1_000) {
        mo.done1s = true;
        stateDirty = true;
        if (order) {
          const m1 = calc(mo.entryMicroB, microNow);
          const ml1 = calc(mo.entryLighterMid, lighterNow);
          order.markout1sBps = m1;
          order.markoutL1sBps = ml1;
          if (m1 !== null || ml1 !== null) updated = true;
        }
      }
      if (!mo.done3s && elapsed >= 3_000) {
        mo.done3s = true;
        stateDirty = true;
        if (order) {
          const m3 = calc(mo.entryMicroB, microNow);
          const ml3 = calc(mo.entryLighterMid, lighterNow);
          order.markout3sBps = m3;
          order.markoutL3sBps = ml3;
          if (m3 !== null || ml3 !== null) updated = true;
        }
      }
      if (!mo.done10s && elapsed >= 10_000) {
        mo.done10s = true;
        stateDirty = true;
        if (order) {
          const m10 = calc(mo.entryMicroB, microNow);
          const ml10 = calc(mo.entryLighterMid, lighterNow);
          order.markout10sBps = m10;
          order.markoutL10sBps = ml10;
          if (m10 !== null || ml10 !== null) updated = true;
        }
      }
      if (updated && order) {
        emitOrder(order);
        const pos = positions.get(mo.pairKey);
        if (pos && pos.entryOrderId === id) {
          pos.markout1sBps = order.markout1sBps;
          pos.markout3sBps = order.markout3sBps;
          pos.markout10sBps = order.markout10sBps;
        }
        backfillSlices(mo, order, onBackfillTrade);
      }
      if (mo.done10s) pendingMarkouts.delete(id);
    }
  };

  const copyOrder = (o: MakerPaperOrder): MakerPaperOrder => ({ ...o, matchedTids: o.matchedTids?.slice() });
  // 部分成交的余单可能仍在盘口，而对冲和 Markout 都已结束。重启只收敛终态，不重新上架。
  const recoveryState = () => {
    const ids = new Set([...recentCancelNotes.keys(), ...pendingMarkouts.keys()]);
    for (const h of pendingHedges.values()) ids.add(h.orderId);
    for (const o of activeOrders.values()) {
      if (o.filledQty > QTY_EPS || (o.status === 'pending_cancel' && o.strictness === 'strict')) ids.add(o.id);
    }
    return {
      version: 1,
      orderSeq,
      tradeSeq,
      orders: [...ids].map(id => ordersById.get(id)).filter((o): o is MakerPaperOrder => Boolean(o)),
      hedges: [...pendingHedges],
      markouts: [...pendingMarkouts],
      cancelNotes: [...recentCancelNotes],
      slicedPositionIds: [...slicedPositionIds],
    };
  };

  const saved = (initial?.runtime as { pending?: ReturnType<typeof recoveryState> } | null)?.pending;
  let recoveredOpenOrders = 0;
  if (saved?.version === 1 && Array.isArray(saved.orders) && Array.isArray(saved.hedges)
    && Array.isArray(saved.markouts) && Array.isArray(saved.cancelNotes) && Array.isArray(saved.slicedPositionIds)) {
    const bootAt = now();
    orderSeq = saved.orderSeq;
    tradeSeq = saved.tradeSeq;
    for (const [id, note] of saved.cancelNotes) recentCancelNotes.set(id, note);
    for (const raw of saved.orders) {
      const order = copyOrder(raw);
      // 订单回填可能先于运行快照落盘。保留其已采样值，避免重启收敛撤单时被旧快照覆盖。
      const row = initial?.storedOrder?.(order);
      if (row) {
        for (const key of ['markout1sBps', 'markout3sBps', 'markout10sBps', 'markoutL1sBps', 'markoutL3sBps', 'markoutL10sBps'] as const) {
          if (row[key] !== null) order[key] = row[key];
        }
        const pos = positions.get(order.pairKey);
        if (pos?.entryOrderId === order.id) {
          pos.markout1sBps = order.markout1sBps;
          pos.markout3sBps = order.markout3sBps;
          pos.markout10sBps = order.markout10sBps;
        }
      }
      ordersById.set(order.id, order);
      if (order.doneAt === null) {
        recoveredOpenOrders++;
        // 与启动时 SQLite 收敛遗留挂单一致。仍可接受撤单前的有效逐笔，回填对冲价不能恢复活动状态。
        if (order.cancelEffectiveAt !== null) order.cancelEffectiveAt = Math.min(bootAt, order.cancelEffectiveAt);
        finishCancel(order, order.cancelEffectiveAt ?? bootAt, bootAt);
      }
    }
    pruneCancelEvidence(bootAt);
    for (const [id, mo] of saved.markouts) {
      const order = ordersById.get(id);
      if (!order) continue;
      // 订单采样可能已落盘、分片却还没回填。丢弃到期采样任务前重放已知值，不使用重启后的报价。
      backfillSlices(mo, order, callbacks.onTradeMarkout);
      const age = bootAt - mo.filledAt;
      // 已错过的采样点保留缺失；仅等待启动后尚未到期的采样。
      const done1s = mo.done1s || age > 1_000 || order.markout1sBps !== null || order.markoutL1sBps !== null;
      const done3s = mo.done3s || age > 3_000 || order.markout3sBps !== null || order.markoutL3sBps !== null;
      const done10s = mo.done10s || age > 10_000 || order.markout10sBps !== null || order.markoutL10sBps !== null;
      if (done1s !== mo.done1s || done3s !== mo.done3s || done10s !== mo.done10s) stateDirty = true;
      if (!done10s) pendingMarkouts.set(id, { ...mo, done1s, done3s, done10s, tradeIds: [...mo.tradeIds] });
    }
    for (const id of saved.slicedPositionIds) slicedPositionIds.add(id);
    // 旧版仅存持仓时使用上面的 #boot 差量。新版本用逐笔顺序、数量和重试时点替换它。
    pendingHedges.clear();
    for (const [key, h] of saved.hedges) pendingHedges.set(key, { ...h });
    for (const pos of positions.values()) pos.closingPending = hasPendingOffset(pos.pairKey);
  }
  const extraStaleCanceled = Math.max(0, (initial?.reconciledStaleCount ?? 0) - recoveredOpenOrders);
  if (extraStaleCanceled > 0) {
    runtime.funnel.canceled += extraStaleCanceled;
    recomputeEscapeRate(runtime.funnel);
    stateDirty = true;
  }

  const snapshot = () => ({
    config: {
      ...config,
      limits: { ...config.limits },
      paper: { ...config.paper },
      pairs: Object.fromEntries(Object.entries(config.pairs).map(([k, v]) => [k, { ...v }])),
    },
    runtime: {
      ...runtime,
      funnel: { ...runtime.funnel },
      cooldownUntil: { ...runtime.cooldownUntil },
      events: runtime.events.map(e => ({ ...e })),
    },
    activeOrders: [...activeOrders.entries()].map(([k, o]) => [k, copyOrder(o)] as const),
    positions: [...positions.entries()].map(([k, p]) => [k, { ...p }] as const),
    pendingHedges: [...pendingHedges.entries()].map(([k, h]) => [k, { ...h }] as const),
    pendingMarkouts: [...pendingMarkouts.entries()].map(([k, m]) => [k, { ...m, tradeIds: [...m.tradeIds] }] as const),
    ordersById: [...ordersById.entries()].map(([k, o]) => [k, copyOrder(o)] as const),
    recentCancelNotes: [...recentCancelNotes],
    emergencyLastRetryAt: [...emergencyLastRetryAt.entries()],
    slicedPositionIds: [...slicedPositionIds],
    orderSeq,
    tradeSeq,
    eventSeq,
    stateDirty,
    configDirty,
    dbPaused,
    dbError,
  });

  const updateBasisLocal = (
    pairKey: string,
    nowMs: number,
    midE: number | null,
    midL: number | null,
    microB: number | null,
  ): { basisEbBps: number; basisLbBps: number } => {
    const tracker = getBasisTracker(pairKey);
    if (microB !== null && microB > 0) {
      if (midE !== null && midE > 0) tracker.updateEntropy(nowMs, midE, microB);
      if (midL !== null && midL > 0) tracker.updateLighter(nowMs, midL, microB);
    }
    return { basisEbBps: tracker.basisEbBps, basisLbBps: tracker.basisLbBps };
  };

  let batchPreAdvanced: Set<string> | null = null;

  const preAdvancePair = (ctx: MakerPairMarketContext, nowMs: number): void => {
    if (ctx.entropyDepth) recordEntropyBook(slowKeyOfPair(ctx.pairKey, ctx.entropySymbol), ctx.entropyDepth, ctx.entropyMedianLagMs);
    const maxAgeMs = config.limits.maxQuoteAgeSec * 1_000;
    if (ctx.binanceFeature && nowMs - effectiveFreshAt(ctx.binanceFeature.at, ctx.binanceStreamAliveAt, nowMs) <= maxAgeMs) {
      const midE = ctx.entropyDepth && nowMs - effectiveFreshAt(ctx.entropyDepth.at, ctx.entropyStreamAliveAt, nowMs) <= maxAgeMs
        ? (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2
        : null;
      const midL = ctx.lighterDepth && nowMs - effectiveFreshAt(ctx.lighterDepth.at, ctx.lighterStreamAliveAt, nowMs) <= maxAgeMs
        ? (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2
        : null;
      updateBasisLocal(ctx.pairKey, nowMs, midE, midL, ctx.binanceFeature.microB);
    }
    for (const side of ['buy', 'sell'] as const) {
      const active = activeOrders.get(orderSlotKey(ctx.pairKey, side));
      if (active) advanceOrder(active, ctx, nowMs);
    }
  };

  return {
    config: (): MakerConfig => config,
    runtime: (): MakerPaperRuntimeState => runtime,
    persistedRuntime: () => ({ ...runtime, pending: recoveryState() }),
    sessionId: (): string => runtime.sessionId,
    dbStatus: (): { paused: boolean; error: string | null } => ({ paused: dbPaused, error: dbError }),
    setDbProblem(error: string | null): void {
      const nextPaused = error !== null;
      if (nextPaused && !dbPaused) {
        cancelAllActive(now(), `写库失败暂停新挂单：${error}`);
      }
      dbPaused = nextPaused;
      dbError = error;
    },
    hasDirty(): boolean { return stateDirty; },
    consumeDirty(): boolean {
      const was = stateDirty;
      stateDirty = false;
      return was;
    },
    markDirty(): void { stateDirty = true; },
    hasConfigDirty(): boolean { return configDirty; },
    consumeConfigDirty(): boolean {
      const was = configDirty;
      configDirty = false;
      return was;
    },
    activeOrders: (): MakerPaperOrder[] => [...activeOrders.values()],
    activePositions: (): MakerPosition[] => [...positions.values()],
    pendingHedgeCount: (): number => pendingHedges.size,
    pendingPairs(): Set<string> {
      const pairs = new Set([...activeOrders.values()].map(o => o.pairKey));
      for (const h of pendingHedges.values()) pairs.add(h.pairKey);
      for (const id of recentCancelNotes.keys()) pairs.add(ordersById.get(id)!.pairKey);
      return pairs;
    },
    snapshot,
    restore(snap: ReturnType<typeof snapshot>): void {
      config = snap.config;
      runtime = snap.runtime;
      ordersById.clear();
      for (const [k, o] of snap.ordersById) ordersById.set(k, copyOrder(o));
      recentCancelNotes.clear();
      for (const [k, note] of snap.recentCancelNotes) recentCancelNotes.set(k, note);
      activeOrders.clear();
      for (const [k, o] of snap.activeOrders) activeOrders.set(k, ordersById.get(o.id) ?? copyOrder(o));
      positions.clear();
      for (const [k, p] of snap.positions) positions.set(k, { ...p });
      pendingHedges.clear();
      for (const [k, h] of snap.pendingHedges) pendingHedges.set(k, { ...h });
      pendingMarkouts.clear();
      for (const [k, m] of snap.pendingMarkouts) pendingMarkouts.set(k, { ...m, tradeIds: [...m.tradeIds] });
      emergencyLastRetryAt.clear();
      for (const [k, at] of snap.emergencyLastRetryAt) emergencyLastRetryAt.set(k, at);
      slicedPositionIds.clear();
      for (const id of snap.slicedPositionIds) slicedPositionIds.add(id);
      openQuoteScoreByPair.clear();
      orderSeq = snap.orderSeq;
      tradeSeq = snap.tradeSeq;
      eventSeq = snap.eventSeq;
      stateDirty = snap.stateDirty;
      configDirty = snap.configDirty;
      dbPaused = snap.dbPaused;
      dbError = snap.dbError;
      callbacks.onStateChanged?.();
    },

    onBinanceQuote(binanceSymbol: string, quote: TimedTopQuote): BinanceFeatureSnapshot | null {
      return getBinanceTracker(binanceSymbol).push(quote);
    },

    binanceSnapshot(binanceSymbol: string, nowMs: number, shortMs: number, longMs: number): BinanceFeatureSnapshot | null {
      return getBinanceTracker(binanceSymbol).snapshot(nowMs, shortMs, longMs);
    },

    onEntropyDepth(entropySymbol: string, snapshot: DepthSnapshot, medianLagMs: number | null): void {
      recordEntropyBook(entropySymbol, snapshot, medianLagMs);
    },

    /** 按 Entropy 公开逐笔成交量驱动 strict 观察盘挂单队列消耗与真实部分/全额成交。 */
    onEntropyTrades(
      entropySymbol: string,
      trades: readonly MarketTrade[],
      lookupContext: (pairKey: string) => MakerPairMarketContext | undefined,
      nowMs = now(),
    ): void {
      if (!trades.length) return;
      rollDay(nowMs);
      pruneCancelEvidence(nowMs);
      const recent = [...recentCancelNotes.keys()].map(id => ordersById.get(id)!);
      const candidates: {
        order: MakerPaperOrder; ctx?: MakerPairMarketContext; priorNote?: string; eps: number;
        start: number; restingAt: number; matched: boolean;
      }[] = [];
      const targetSlowKey = normalizeSlowSymbolKey(entropySymbol);
      for (const order of [...recent, ...activeOrders.values()]) {
        if (slowKeyOfPair(order.pairKey, order.entropySymbol) !== targetSlowKey || order.strictness !== 'strict') continue;
        const priorNote = recentCancelNotes.get(order.id);
        const ctx = lookupContext(order.pairKey);
        if (order.restingAt === null && nowMs >= order.placeEffectiveAt) {
          advanceOrder(order, ctx, nowMs, { deferCancelFinish: true });
        }
        const slotKey = orderSlotKey(order.pairKey, order.side);
        if (priorNote === undefined && activeOrders.get(slotKey)?.id !== order.id) continue;
        if (order.restingAt === null || order.restingExchangeMs === null) continue;

        candidates.push({
          order, ctx, priorNote, eps: hyperliquidTickAt(order.quotePrice, order.priceDecimalsE) * 0.25,
          start: order.restingExchangeMs, restingAt: order.restingAt, matched: false,
        });
      }
      // 同批双向扫单也按行情源的逐笔顺序入账，不能按买卖挂单在 Map 中的先后决定旧仓方向。
      for (const tr of trades) {
        for (const candidate of candidates) {
          const { order, ctx, priorNote, eps, start, restingAt } = candidate;
          if (tr.takerSide === order.side || order.filledQty >= order.qty - QTY_EPS) continue;
          if (tr.time <= Math.max(start, order.priorCancelExchangeMs ?? 0)) continue;
          if (tr.receivedAt < order.createdAt) continue;
          if (order.cancelEffectiveAt !== null && tr.time > start + Math.max(0, order.cancelEffectiveAt - restingAt)) continue;
          if (order.cancelEffectiveAt !== null && Math.max(nowMs, tr.receivedAt) > order.cancelEffectiveAt + CANCEL_TRADE_GRACE_MS) continue;

          const strictlyCrossed = order.side === 'buy'
            ? tr.price < order.quotePrice - eps
            : tr.price > order.quotePrice + eps;
          const atSamePrice = Math.abs(tr.price - order.quotePrice) <= eps;
          if (!strictlyCrossed && !atSamePrice) continue;

          if (tr.tid !== null) {
            const tids = order.matchedTids ??= [];
            if (tids.includes(tr.tid)) continue;
            tids.push(tr.tid);
            if (tids.length > MATCHED_TID_LIMIT) tids.shift();
          }
          if (!candidate.matched && priorNote !== undefined) reviseCancel(order, priorNote);
          candidate.matched = true;
          order.touched = true;

          let availableSz = 0;
          if (strictlyCrossed) {
            order.queueRemainingSz = 0;
            availableSz = tr.size;
          } else {
            const absorb = Math.min(order.queueRemainingSz, tr.size);
            order.queueRemainingSz = Math.max(0, order.queueRemainingSz - absorb);
            availableSz = Math.max(0, tr.size - absorb);
          }

          if (availableSz > QTY_EPS) {
            const remainingQty = roundTo(Math.max(0, order.qty - order.filledQty), order.sharedSizeDecimals);
            order.accumulatedFillableSz = Math.min(remainingQty, order.accumulatedFillableSz + availableSz);
            const fillQty = resolveExecutableFillQty(
              remainingQty,
              order.accumulatedFillableSz,
              order.sharedSizeDecimals,
              Math.min(order.minExecQty, order.qty),
            );
            if (fillQty > QTY_EPS && ctx) {
              order.accumulatedFillableSz = Math.max(0, order.accumulatedFillableSz - fillQty);
              applyOrderFill(order, fillQty, nowMs, ctx, order.cancelEffectiveAt !== null);
            }
          }
        }

      }
      for (const { order, matched, priorNote } of candidates) {
        if (matched) stateDirty = true;
        if (order.cancelEffectiveAt !== null && nowMs >= order.cancelEffectiveAt && order.filledQty < order.qty - QTY_EPS
          && (matched || priorNote === undefined)) {
          finishCancel(order, order.cancelEffectiveAt, nowMs);
        }
      }
    },

    updateBasis(pairKey: string, nowMs: number, midE: number | null, midL: number | null, microB: number | null): { basisEbBps: number; basisLbBps: number } {
      return updateBasisLocal(pairKey, nowMs, midE, midL, microB);
    },

    basisOf(pairKey: string): { basisEbBps: number; basisLbBps: number; basisElBps: number } {
      const tracker = basisTrackers.get(pairKey);
      return tracker
        ? { basisEbBps: tracker.basisEbBps, basisLbBps: tracker.basisLbBps, basisElBps: tracker.effectiveBasisElBps(5, 30, BASIS_STRUCTURAL_WARMUP_MS) }
        : { basisEbBps: 0, basisLbBps: 0, basisElBps: 0 };
    },

    openOwnerForSymbol(entropySymbol: string): { kind: 'position' | 'order'; pairKey: string } | null {
      return openOwnerForSymbol(entropySymbol);
    },

    adaptiveOf(pairKey: string, nowMs = now(), ctx?: MakerPairMarketContext, forceRefresh = false): MakerAdaptiveSnapshot {
      const pairCfg = config.pairs[pairKey] ?? DEFAULT_MAKER_PAIR;
      const tracker = ctx ? observeAdaptive(ctx, nowMs) : getAdaptiveTracker(pairKey);
      return tracker.resolve(pairCfg, nowMs, forceRefresh);
    },

    /** L202：通过 maker-config 关闭运行中的策略时，必须携带匹配的 sessionId 与 mode，防止旧标签页误停新会话。 */
    assertConfigStopSession(raw: unknown, next?: MakerConfig): void {
      const resolved = next ?? parseMakerConfig(raw, config);
      if (config.on && !resolved.on) {
        const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
        if (!body || typeof body.sessionId !== 'string' || typeof body.mode !== 'string'
          || body.sessionId !== runtime.sessionId || body.mode !== config.mode) {
          throw new VarLighterError(409, 'session_conflict', '关闭运行中的预测挂单须核对当前会话与运行模式，请刷新页面或使用停机操作');
        }
      }
    },

    updateConfig(raw: unknown, opts?: { allowLive?: boolean }): MakerConfig {
      const next = parseMakerConfig(raw, config, opts);
      this.assertConfigStopSession(raw, next);
      const wasOn = config.on;
      config = next;
      for (const tracker of adaptiveTrackers.values()) tracker.invalidateCache();
      openQuoteScoreByPair.clear();
      const t = now();
      if (!config.on) {
        cancelAllActive(t, '策略总开关已关闭');
        if (wasOn) runtime.sessionId = `mk-${randomUUID().slice(0, 12)}`;
      } else if (!wasOn) {
        runtime.halt = null;
        runtime.sessionId = `mk-${randomUUID().slice(0, 12)}`;
        for (const p of positions.values()) p.closeRetries = 0;
        emergencyLastRetryAt.clear();
        pushEvent(null, `预测挂单观察盘已开启（会话 ${runtime.sessionId}，严格度 ${config.paper.strictness}）`, t);
      }
      for (const order of activeOrders.values()) {
        const pCfg = config.pairs[order.pairKey];
        // L084：减仓挂单（role === 'close'）不受单配对停用拦截或撤销。
        if (!pCfg?.enabled && order.role !== 'close') requestCancel(order, t, '配对已停用');
      }
      stateDirty = true;
      configDirty = false;
      callbacks.onStateChanged?.();
      return config;
    },

    /** L202：仅校验停机请求的 sessionId 与 mode 是否匹配，不产生副作用（供事务提交前先鉴权）。 */
    assertStopSession(raw: unknown): void {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new VarLighterError(400, 'invalid_params', '停机请求须包含 sessionId 与 mode');
      }
      const body = raw as Record<string, unknown>;
      if (typeof body.sessionId !== 'string' || typeof body.mode !== 'string') {
        throw new VarLighterError(400, 'invalid_params', '停机请求缺少 sessionId 或 mode');
      }
      if (body.sessionId !== runtime.sessionId || body.mode !== config.mode) {
        throw new VarLighterError(409, 'session_conflict', '当前会话或运行模式已变更，请刷新页面核对后再停机');
      }
    },

    /** L202：停机必须同时匹配当前会话 ID 与运行模式。 */
    stopWithSession(raw: unknown): MakerConfig {
      this.assertStopSession(raw);
      const t = now();
      config = { ...config, on: false };
      cancelAllActive(t, '操作员手动停机');
      pushEvent(null, `已手动停止预测挂单（核对会话 ${runtime.sessionId}）`, t);
      runtime.sessionId = `mk-${randomUUID().slice(0, 12)}`;
      stateDirty = true;
      callbacks.onStateChanged?.();
      return config;
    },

    /** 内部全局急停（Kill-Switch）：免浏览器 sessionId 冲突关停总开关并撤销全部活跃挂单。 */
    emergencyStop(): MakerConfig {
      const t = now();
      const wasOn = config.on;
      config = { ...config, on: false };
      cancelAllActive(t, '全局急停撤单');
      if (wasOn) {
        pushEvent(null, `全局急停已停止预测挂单（原会话 ${runtime.sessionId}）`, t);
        runtime.sessionId = `mk-${randomUUID().slice(0, 12)}`;
      }
      stateDirty = true;
      callbacks.onStateChanged?.();
      return config;
    },

    resetPaper(): { sessionId: string } {
      const t = now();
      activeOrders.clear();
      positions.clear();
      pendingHedges.clear();
      pendingMarkouts.clear();
      ordersById.clear();
      recentCancelNotes.clear();
      emergencyLastRetryAt.clear();
      openQuoteScoreByPair.clear();
      slicedPositionIds.clear();
      runtime = normalizeRuntime(null, t);
      pushEvent(null, `观察模式模拟盘已重置（新会话 ${runtime.sessionId}）`, t);
      stateDirty = true;
      callbacks.onStateChanged?.();
      return { sessionId: runtime.sessionId };
    },

    /** 单步评估与推进单个配对及全部在途延迟任务。 */
    stepPair(ctx: MakerPairMarketContext, nowMs = now()): ReturnType<typeof evaluateMakerSignal> | null {
      const maxAgeMs = config.limits.maxQuoteAgeSec * 1_000;
      if (!batchPreAdvanced?.has(ctx.pairKey)) {
        rollDay(nowMs);
        preAdvancePair(ctx, nowMs);
      }

      const rawPairCfg = config.pairs[ctx.pairKey] ?? DEFAULT_MAKER_PAIR;
      const adaptiveSnap = observeAdaptive(ctx, nowMs).resolve(rawPairCfg, nowMs);
      const pairCfg = adaptiveSnap.effective;
      const pos = positions.get(ctx.pairKey) ?? null;

      // 再推进持仓的紧急超时 / 止损减险通道（L084：独立通道，不共用开仓 maxQuoteAgeSec 且按时间间隔退避计次）。
      if (pos && !pos.hedgePending && !pos.closingPending) {
        const hasBooks = Boolean(
          ctx.entropyDepth && ctx.lighterDepth
          && ctx.entropyDepth.bid > 0 && ctx.entropyDepth.ask > 0
          && ctx.lighterDepth.bid > 0 && ctx.lighterDepth.ask > 0,
        );
        let pnlBps = 0;
        const validEntry = Number.isFinite(pos.entryPriceE) && pos.entryPriceE > 0
          && Number.isFinite(pos.entryPriceL) && pos.entryPriceL > 0;
        if (hasBooks && validEntry && ctx.entropyDepth && ctx.lighterDepth) {
          const midE = (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2;
          const midL = (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2;
          const dirE = pos.side === 'buy' ? 1 : -1;
          const dirL = -dirE;
          pnlBps = dirE * ((midE - pos.entryPriceE) / pos.entryPriceE) * 10_000
            + dirL * ((midL - pos.entryPriceL) / pos.entryPriceL) * 10_000;
        }
        const holdSec = (nowMs - pos.openedAt) / 1_000;
        const stopLossHit = hasBooks && pnlBps <= -pairCfg.stopLossBps;
        const softHoldHit = holdSec >= pairCfg.maxHoldSec;
        const hardHoldHit = holdSec >= pairCfg.maxHoldSec * 2;
        if (stopLossHit || softHoldHit) {
          const freeze = evaluateMakerPostSettlementTakerFreeze({
            now: nowMs,
            positionSide: pos.side,
            slowFundingHourly: ctx.entropySpec.fundingHourly,
            hedgeFundingHourly: ctx.lighterSpec.fundingHourly,
            closeReason: stopLossHit ? 'stop_loss' : 'max_hold',
            stopLossHit,
          });
          if (!freeze.frozen) {
          const exitSide: MakerSide = pos.side === 'buy' ? 'sell' : 'buy';
          const activeClose = activeOrders.get(orderSlotKey(ctx.pairKey, exitSide));
          const activeOwnOpen = hasOwnActiveOpenOrder(pos) ? activeOrders.get(orderSlotKey(ctx.pairKey, pos.side)) : undefined;
          const hasGraceCancel = [...recentCancelNotes.keys()].some(id => {
            const noteOrd = ordersById.get(id);
            if (!noteOrd || noteOrd.pairKey !== pos.pairKey || noteOrd.cancelEffectiveAt === null) return false;
            if (nowMs > noteOrd.cancelEffectiveAt + CANCEL_TRADE_GRACE_MS) return false;
            return (noteOrd.role === 'close' && noteOrd.reducePositionId === pos.id)
              || (noteOrd.role === 'open' && noteOrd.id === pos.entryOrderId);
          });
          const emergencyMaxAgeMs = Math.max(EMERGENCY_CLOSE_MAX_QUOTE_AGE_MS, config.limits.maxQuoteAgeSec * 1_000);
          const booksReadyForUnwind = Boolean(
            hasBooks
            && ctx.entropyDepth!.at > 0
            && ctx.lighterDepth!.at > 0
            && nowMs - effectiveFreshAt(ctx.entropyDepth!.at, ctx.entropyStreamAliveAt, nowMs) <= emergencyMaxAgeMs
            && nowMs - effectiveFreshAt(ctx.lighterDepth!.at, ctx.lighterStreamAliveAt, nowMs) <= emergencyMaxAgeMs,
          );
          const mustForceUnwind = stopLossHit || hardHoldHit;
          if (!mustForceUnwind) {
            // 软超时阶段（1x–2x maxHoldSec）：仅当双腿实时吃盘可保本/浮盈时提前落袋；小幅浮亏则继续走让利 ALO 追平，不提前双边吃盘硬砍，也不计入 L084 重试。
            if (booksReadyForUnwind && ctx.entropyDepth && ctx.lighterDepth) {
              const exitL2 = exitSide === 'buy' ? ctx.entropyDepth.asks : ctx.entropyDepth.bids;
              const hedgeL2 = pos.side === 'buy' ? ctx.lighterDepth.asks : ctx.lighterDepth.bids;
              const exitPxE = vwapByQty(exitL2, pos.qty) ?? (exitSide === 'buy' ? ctx.entropyDepth.ask : ctx.entropyDepth.bid);
              const exitPxL = vwapByQty(hedgeL2, pos.qty) ?? (pos.side === 'buy' ? ctx.lighterDepth.ask : ctx.lighterDepth.bid);
              const dirE = pos.side === 'buy' ? 1 : -1;
              const execGrossUsd = dirE * (exitPxE - pos.entryPriceE) * pos.qty - dirE * (exitPxL - pos.entryPriceL) * pos.qty;
              const exitNetE = pos.qty * exitPxE * (ctx.entropyTakerFee.netFeeBps / 10_000);
              const exitFeeL = pos.qty * exitPxL * (ctx.lighterTakerFeeBps / 10_000);
              const execNetUsd = execGrossUsd - (pos.entryNetFeeUsd + exitNetE + exitFeeL);
              if (execGrossUsd >= 0 && execNetUsd >= 0) {
                if (activeOwnOpen) {
                  requestCancel(activeOwnOpen, nowMs, '触发减险平仓（max_hold），先撤残余开仓单');
                  return null;
                }
                if (activeClose) {
                  requestCancel(activeClose, nowMs, '触发减险平仓（max_hold）');
                  return null;
                }
                if (hasGraceCancel) return null;
                pos.closeRetries = 0;
                emergencyLastRetryAt.delete(pos.id);
                closePositionWithLegs(pos, exitPxE, exitPxL, ctx.entropyTakerFee.grossFeeBps, ctx.entropyTakerFee.netFeeBps, ctx.lighterTakerFeeBps, nowMs, 'max_hold');
                return null;
              }
            }
          } else {
            const reason = stopLossHit ? 'stop_loss' : 'max_hold';
            if (activeOwnOpen) {
              requestCancel(activeOwnOpen, nowMs, `触发减险平仓（${reason}），先撤残余开仓单`);
              return null;
            }
            if (activeClose) {
              // 等待在途减仓挂单撤单结束（若期间被穿则走正常平仓路径），不与强平并发删仓。
              requestCancel(activeClose, nowMs, `触发减险平仓（${reason}）`);
              return null;
            }
            if (hasGraceCancel) {
              // 刚撤入 recentCancelNotes 的同仓减仓/开仓单仍处于 2s 迟到逐笔宽限窗内，等待宽限窗收敛再强平。
              return null;
            }
            if (booksReadyForUnwind && ctx.entropyDepth && ctx.lighterDepth) {
              pos.closeRetries = 0;
              emergencyLastRetryAt.delete(pos.id);
              const exitL2 = exitSide === 'buy' ? ctx.entropyDepth.asks : ctx.entropyDepth.bids;
              const hedgeL2 = pos.side === 'buy' ? ctx.lighterDepth.asks : ctx.lighterDepth.bids;
              const exitPxE = vwapByQty(exitL2, pos.qty) ?? (exitSide === 'buy' ? ctx.entropyDepth.ask : ctx.entropyDepth.bid);
              const exitPxL = vwapByQty(hedgeL2, pos.qty) ?? (pos.side === 'buy' ? ctx.lighterDepth.ask : ctx.lighterDepth.bid);
              closePositionWithLegs(pos, exitPxE, exitPxL, ctx.entropyTakerFee.grossFeeBps, ctx.entropyTakerFee.netFeeBps, ctx.lighterTakerFeeBps, nowMs, reason);
              return null;
            }
            if (pos.closeRetries < EMERGENCY_CLOSE_MAX_RETRIES) {
              const lastRetry = emergencyLastRetryAt.get(pos.id);
              if (lastRetry === undefined || nowMs - lastRetry >= EMERGENCY_CLOSE_RETRY_COOLDOWN_MS) {
                pos.closeRetries++;
                emergencyLastRetryAt.set(pos.id, nowMs);
                stateDirty = true;
                if (pos.closeRetries >= EMERGENCY_CLOSE_MAX_RETRIES) {
                  const msg = `紧急减险平仓 ${pos.pairKey} 连续 ${EMERGENCY_CLOSE_MAX_RETRIES} 次失败（盘口缺失或超过 ${Math.round(emergencyMaxAgeMs / 1_000)}s），已熔断停发新单待人工核查`;
                  runtime.halt = msg;
                  config = { ...config, on: false };
                  configDirty = true;
                  cancelAllActive(nowMs, msg);
                  pushEvent(pos.pairKey, msg, nowMs);
                }
              }
            }
          }
          }
        }
      }

      const basisTracker = getBasisTracker(ctx.pairKey);
      const basisElBps = basisTracker.effectiveBasisElBps(5, 30, BASIS_STRUCTURAL_WARMUP_MS);
      const basisElVolBps = adaptiveSnap.inputs?.basisElVolBps ?? 0;
      const signal = evaluateMakerSignal({
        now: nowMs,
        params: pairCfg,
        maxQuoteAgeMs: config.limits.maxQuoteAgeSec * 1_000,
        maxEntropyLagMs: config.limits.maxEntropyLagMs,
        binance: ctx.binanceFeature,
        binanceStreamAliveAt: ctx.binanceStreamAliveAt,
        entropyDepth: ctx.entropyDepth,
        entropySrcMs: ctx.entropySrcMs,
        entropyMedianLagMs: ctx.entropyMedianLagMs,
        entropyStreamAliveAt: ctx.entropyStreamAliveAt,
        lighterDepth: ctx.lighterDepth,
        lighterStreamAliveAt: ctx.lighterStreamAliveAt,
        basisEbBps: basisTracker.basisEbBps,
        basisElBps,
        basisElVolBps,
        entropySpec: ctx.entropySpec,
        lighterSpec: ctx.lighterSpec,
        entropyMakerNetFeeBps: ctx.entropyMakerFee.netFeeBps,
        lighterTakerFeeBps: ctx.lighterTakerFeeBps,
        fundingShieldPolicy: config.limits.fundingShieldPolicy,
        fundingShieldThresholdBps: config.limits.fundingShieldThresholdBps,
        openPosition: pos
          ? {
              side: pos.side,
              qty: pos.qty,
              entryPriceE: pos.entryPriceE,
              entryPriceL: pos.entryPriceL,
              openedAt: pos.openedAt,
              hedgePending: pos.hedgePending,
            }
          : null,
      });

      // 全球/盘口断流/滞后撤单
      if (signal.globalCancelReason) {
        openQuoteScoreByPair.delete(ctx.pairKey);
        for (const side of ['buy', 'sell'] as const) {
          const ord = activeOrders.get(orderSlotKey(ctx.pairKey, side));
          if (ord) requestCancel(ord, nowMs, signal.globalCancelReason);
        }
        return signal;
      }

      // 毒流撤单（立即触发，不受 minQuoteLifeMs 节流，仅冷却受影响单侧）+ 改价防抖 + 同标的互斥择优 + 新挂单
      const slowKey = slowKeyOfPair(ctx.pairKey, ctx.entropySymbol);
      const growthBlocked = config.limits.requireGrowthMode && ctx.entropySpec.growthMode !== 'enabled';
      const feeUnknown = Boolean(ctx.entropyFeeUnknown) || !Number.isFinite(ctx.entropyMakerFee.netFeeBps);
      const openNotional = [...positions.values()].reduce((s, p) => s + p.notionalUsd, 0);
      const nextPairCount = pos ? positions.size : positions.size + 1;
      const canOpenBase = config.on && !runtime.halt && !dbPaused && pairCfg.enabled && !growthBlocked && !feeUnknown && !hasPendingOffset(ctx.pairKey)
        && nextPairCount <= config.limits.maxOpen && openNotional < config.limits.maxNotionalUsd - 1e-6;
      const otherSymbolPos = otherPositionForSymbol(slowKey, ctx.pairKey);
      const bestOpenScoreBps = !pos && canOpenBase && openNotional + pairCfg.notionalUsd <= config.limits.maxNotionalUsd
        ? scoreOpenSignal(signal, ctx, adaptiveSnap, nowMs)
        : null;
      if (bestOpenScoreBps !== null) {
        openQuoteScoreByPair.set(ctx.pairKey, { at: nowMs, entropySymbol: slowKey, bestScoreBps: bestOpenScoreBps });
      } else {
        openQuoteScoreByPair.delete(ctx.pairKey);
      }

      const priceDecimalsE = ctx.entropySpec.priceDecimals ?? 4;
      const midE = ctx.entropyDepth && ctx.entropyDepth.bid > 0 && ctx.entropyDepth.ask >= ctx.entropyDepth.bid
        ? (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2
        : 0;
      const tickBpsE = midE > 0 ? (hyperliquidTickAt(midE, priceDecimalsE) / midE) * 10_000 : 0;
      const spreadEBps = midE > 0 && ctx.entropyDepth && ctx.entropyDepth.ask >= ctx.entropyDepth.bid
        ? ((ctx.entropyDepth.ask - ctx.entropyDepth.bid) / midE) * 10_000
        : 0;
      const netCostBps = ctx.entropyMakerFee.netFeeBps + ctx.lighterTakerFeeBps;
      const fairBufferBps = computeToxicFairBufferBps(pairCfg, tickBpsE);
      const bookRange = ctx.entropyDepth ? { bidE: ctx.entropyDepth.bid, askE: ctx.entropyDepth.ask } : null;
      const posHoldRatio = pos && pairCfg.maxHoldSec > 0 ? Math.max(0, (nowMs - pos.openedAt) / (pairCfg.maxHoldSec * 1_000)) : 0;

      for (const side of ['buy', 'sell'] as const) {
        const ord = activeOrders.get(orderSlotKey(ctx.pairKey, side));
        const cand = side === 'buy' ? signal.buyQuote : signal.sellQuote;

        if (ord) {
          if (ord.role === 'open' && otherSymbolPos) {
            requestCancel(ord, nowMs, '同标的已有其他配对持仓，撤单去重');
            continue;
          }
          if (signal.predFairE !== null && ctx.binanceFeature) {
            const toxic = checkToxicCancelForOrder(ord.side, ord.quotePrice, signal.predFairE, ctx.binanceFeature, pairCfg, fairBufferBps, {
              role: ord.role,
              holdRatio: ord.role === 'close' ? posHoldRatio : 0,
              tickBps: tickBpsE,
              now: nowMs,
              slowFundingHourly: ctx.entropySpec.fundingHourly,
              hedgeFundingHourly: ctx.lighterSpec.fundingHourly,
              fundingShieldPolicy: config.limits.fundingShieldPolicy,
              fundingShieldThresholdBps: config.limits.fundingShieldThresholdBps,
            });
            if (toxic.toxic) {
              requestCancel(ord, nowMs, toxic.reason ?? '毒流撤单');
              if (ord.role === 'open') {
                setSideCooldown(ctx.pairKey, side, nowMs + pairCfg.toxicCooldownMs, nowMs);
              }
              stateDirty = true;
              continue;
            }
          }
          // 对冲腿实时边际失效即时撤单：不受 minQuoteLifeMs 与平仓 1.5x 被动防抖节流。
          const ordRemainingQty = roundTo(Math.max(0, ord.qty - ord.filledQty), ord.sharedSizeDecimals);
          if (ord.status !== 'pending_cancel') {
            const ordVwapL = ctx.lighterDepth && ordRemainingQty > QTY_EPS
              ? vwapByQty(ord.side === 'buy' ? ctx.lighterDepth.bids : ctx.lighterDepth.asks, ordRemainingQty)
              : null;
            const hedgeEdge = checkHedgeEdgeCancelForOrder({
              side: ord.side,
              role: ord.role,
              quotePrice: ord.quotePrice,
              vwapL: ordVwapL,
              netCostBps,
              basisElBps,
              basisElVolBps,
              params: pairCfg,
              tickBps: tickBpsE,
              spreadEBps,
              openPosition: pos && ord.role === 'close'
                ? {
                    entryPriceE: pos.entryPriceE,
                    entryPriceL: pos.entryPriceL,
                    holdRatio: posHoldRatio,
                    hedgePending: pos.hedgePending,
                  }
                : null,
            });
            if (hedgeEdge.cancel) {
              requestCancel(ord, nowMs, hedgeEdge.reason ?? '对冲腿边际失效撤单');
              if (ord.role === 'open') {
                setSideCooldown(ctx.pairKey, side, nowMs + Math.min(1_000, pairCfg.toxicCooldownMs), nowMs);
              }
              stateDirty = true;
              continue;
            }
          }
          const ownPartialOpen = Boolean(pos && ord.role === 'open' && pos.entryOrderId === ord.id);
          const rollingSameSideOpen = Boolean(
            pairCfg.bboClip
            && pos
            && !ownPartialOpen
            && ord.role === 'open'
            && pos.side === ord.side
            && !pos.hedgePending
            && !pos.closingPending
            && openNotional + ordRemainingQty * ord.quotePrice <= config.limits.maxNotionalUsd + 1e-6,
          );
          if (ord.role === 'close') {
            // L084：减仓单豁免 !pairCfg.enabled 与 runtime.halt（与提交门禁同源），但孤儿/超量/在途平仓锁定的减仓单必须立即撤清。
            const orphanOrOversized = !pos
              || pos.id !== ord.reducePositionId
              || pos.side === ord.side
              || pos.closingPending
              || ordRemainingQty > pos.qty + QTY_EPS;
            if (!config.on || dbPaused || orphanOrOversized) {
              requestCancel(ord, nowMs, dbPaused ? '写库暂停' : orphanOrOversized ? '减仓挂单与持仓状态不匹配，撤单收敛' : '策略总开关已关闭');
              continue;
            }
          } else if (!config.on || !pairCfg.enabled || dbPaused || runtime.halt || (pos && !ownPartialOpen && !rollingSameSideOpen) || (!ownPartialOpen && !canOpenBase)) {
            requestCancel(ord, nowMs, dbPaused ? '写库暂停' : !canOpenBase ? '不满足开仓风控或限额条件，撤回开仓单' : '策略已停用或持仓收敛');
            continue;
          }
          if (ownPartialOpen && pos) {
            const noHedgeDepth = !ctx.lighterDepth
              || vwapByQty(ord.side === 'buy' ? ctx.lighterDepth.bids : ctx.lighterDepth.asks, ordRemainingQty) === null;
            const sameSidePx = ord.side === 'buy' ? (ctx.entropyDepth?.bid ?? 0) : (ctx.entropyDepth?.ask ?? 0);
            const driftBps = sameSidePx > 0 && ord.quotePrice > 0
              ? (Math.abs(sameSidePx - ord.quotePrice) / ord.quotePrice) * 10_000
              : 0;
            const residualWaitMs = Math.max(pairCfg.minQuoteLifeMs, PARTIAL_OPEN_RESIDUAL_WAIT_MS);
            const waitedTooLong = nowMs - pos.openedAt >= residualWaitMs;
            const drifted = ord.restingAt !== null && nowMs - ord.restingAt >= pairCfg.minQuoteLifeMs && driftBps >= pairCfg.requoteDriftBps;
            if (noHedgeDepth || waitedTooLong || drifted) {
              requestCancel(ord, nowMs, noHedgeDepth ? '对冲深度不足，撤回残余开仓单' : '部分成交尾量等待超时或盘口偏离，撤清转入平仓');
            }
            continue;
          }
          if (!cand) {
            const noHedgeDepth = side === 'buy' ? signal.vwapSellL === null : signal.vwapBuyL === null;
            if (noHedgeDepth || (ord.restingAt !== null && nowMs - ord.restingAt >= pairCfg.minQuoteLifeMs)) {
              requestCancel(ord, nowMs, (side === 'buy' ? signal.buyRejectReason : signal.sellRejectReason) ?? '不再满足报价边界');
            }
            continue;
          }
          if (ord.status === 'resting' && ord.restingAt !== null && shouldRequote(ord.quotePrice, cand.quotePrice, ord.restingAt, nowMs, pairCfg, priceDecimalsE, bookRange, { role: ord.role, side: ord.side })) {
            requestCancel(ord, nowMs, `目标价偏离触发改挂 (${ord.quotePrice} → ${cand.quotePrice})`);
          }
          continue;
        }

        // 无该方向挂单：减仓挂单不受开仓名额、同标的开仓互斥与毒流冷却限制；开仓挂单须满足全部启用、单侧未冷却与风控条件。
        if (!cand || !signal.predFairE) continue;
        if (cand.role === 'close') {
          if (config.on && !dbPaused && pos && !pos.hedgePending && !pos.closingPending && !hasOwnActiveOpenOrder(pos)) {
            submitOrder(cand, ctx, signal.predFairE, nowMs);
          }
        } else if (
          canOpenBase
          && (!pos || (pairCfg.bboClip && pos.side === cand.side && !pos.hedgePending && !pos.closingPending && !activeOrders.has(orderSlotKey(ctx.pairKey, pos.side === 'buy' ? 'sell' : 'buy'))))
          && openNotional + cand.qty * cand.quotePrice <= config.limits.maxNotionalUsd
          && !otherSymbolPos
          && !sideInCooldown(ctx.pairKey, side, nowMs)
        ) {
          const otherOpens = otherOpenOrdersForSymbol(slowKey, ctx.pairKey);
          if (otherOpens.length > 0) {
            // 同标的其他配对存在在途开仓单时严禁并发下单；仅当全部已留存满最小驻留期且本配对边际显著更优时发起礼貌让权，待撤清后再挂。
            const ownerPairKey = otherOpens[0]!.pairKey;
            const ownerRawCfg = config.pairs[ownerPairKey] ?? DEFAULT_MAKER_PAIR;
            const ownerEffCfg = getAdaptiveTracker(ownerPairKey).resolve(ownerRawCfg, nowMs).effective;
            const minDwellMs = Math.max(ownerEffCfg.minQuoteLifeMs, pairCfg.minQuoteLifeMs, SYMBOL_MUTEX_MIN_DWELL_MS);
            const allRestingDwelt = otherOpens.every(
              o => o.status === 'resting' && o.restingAt !== null && nowMs - o.restingAt >= minDwellMs,
            );
            const ownerScore = openQuoteScoreByPair.get(ownerPairKey);
            const ownerVal = ownerScore && nowMs - ownerScore.at <= SYMBOL_MUTEX_SCORE_TTL_MS ? ownerScore.bestScoreBps : null;
            if (allRestingDwelt && bestOpenScoreBps !== null && ownerVal !== null && bestOpenScoreBps >= ownerVal + SYMBOL_MUTEX_SWITCH_EDGE_BPS) {
              for (const peerOrd of otherOpens) {
                requestCancel(peerOrd, nowMs, '同标的另一配对综合评分显著更优，让出开仓权');
              }
            }
            continue;
          }
          // 无同标的活跃开仓单时，若近 2s 内同标的另一竞对综合评分更优则礼让，避免顺序偏置。
          let yieldToPeer = false;
          if (bestOpenScoreBps !== null) {
            for (const [peerKey, score] of openQuoteScoreByPair) {
              if (peerKey === ctx.pairKey || score.entropySymbol !== slowKey) continue;
              if (!config.pairs[peerKey]?.enabled || positions.has(peerKey)) continue;
              if (nowMs - score.at > SYMBOL_MUTEX_SCORE_TTL_MS) continue;
              if (compareOpenVenueRank(score.bestScoreBps, peerKey, bestOpenScoreBps, ctx.pairKey) < 0) {
                yieldToPeer = true;
                break;
              }
            }
          }
          if (!yieldToPeer) {
            submitOrder(cand, ctx, signal.predFairE, nowMs);
          }
        }
      }

      return signal;
    },

    /** 批量推进多个配对：先统一推进全部配对的盘口、基差与在途订单（确保已到期撤单或同拍成交即时收敛），再按预期开仓边际择优排序并推进。 */
    stepPairs(ctxs: readonly MakerPairMarketContext[], nowMs = now()): void {
      if (ctxs.length === 0) return;
      if (ctxs.length === 1) {
        this.stepPair(ctxs[0]!, nowMs);
        return;
      }
      rollDay(nowMs);
      const advanced = new Set<string>();
      for (const ctx of ctxs) {
        preAdvancePair(ctx, nowMs);
        advanced.add(ctx.pairKey);
      }
      const countsBySym = new Map<string, number>();
      for (const ctx of ctxs) {
        const sk = slowKeyOfPair(ctx.pairKey, ctx.entropySymbol);
        countsBySym.set(sk, (countsBySym.get(sk) ?? 0) + 1);
      }
      const scoreByPair = new Map<string, number>();
      const maxAgeMs = config.limits.maxQuoteAgeSec * 1_000;
      const openNotional = [...positions.values()].reduce((s, p) => s + p.notionalUsd, 0);
      for (const ctx of ctxs) {
        const sk = slowKeyOfPair(ctx.pairKey, ctx.entropySymbol);
        if ((countsBySym.get(sk) ?? 0) < 2) continue;
        const rawPairCfg = config.pairs[ctx.pairKey] ?? DEFAULT_MAKER_PAIR;
        const growthBlocked = config.limits.requireGrowthMode && ctx.entropySpec.growthMode !== 'enabled';
        const feeUnknown = Boolean(ctx.entropyFeeUnknown) || !Number.isFinite(ctx.entropyMakerFee.netFeeBps);
        if (
          positions.has(ctx.pairKey)
          || !config.on || runtime.halt || dbPaused || !rawPairCfg.enabled
          || growthBlocked || feeUnknown || positions.size >= config.limits.maxOpen || openNotional + rawPairCfg.notionalUsd > config.limits.maxNotionalUsd
        ) {
          openQuoteScoreByPair.delete(ctx.pairKey);
          continue;
        }
        const adaptiveSnap = observeAdaptive(ctx, nowMs).resolve(rawPairCfg, nowMs);
        const basisTracker = getBasisTracker(ctx.pairKey);
        const preview = evaluateMakerSignal({
          now: nowMs,
          params: adaptiveSnap.effective,
          maxQuoteAgeMs: maxAgeMs,
          maxEntropyLagMs: config.limits.maxEntropyLagMs,
          binance: ctx.binanceFeature,
          binanceStreamAliveAt: ctx.binanceStreamAliveAt,
          entropyDepth: ctx.entropyDepth,
          entropySrcMs: ctx.entropySrcMs,
          entropyMedianLagMs: ctx.entropyMedianLagMs,
          entropyStreamAliveAt: ctx.entropyStreamAliveAt,
          lighterDepth: ctx.lighterDepth,
          lighterStreamAliveAt: ctx.lighterStreamAliveAt,
          basisEbBps: basisTracker.basisEbBps,
          basisElBps: basisTracker.effectiveBasisElBps(5, 30, BASIS_STRUCTURAL_WARMUP_MS),
          basisElVolBps: adaptiveSnap.inputs?.basisElVolBps ?? 0,
          entropySpec: ctx.entropySpec,
          lighterSpec: ctx.lighterSpec,
          entropyMakerNetFeeBps: ctx.entropyMakerFee.netFeeBps,
          lighterTakerFeeBps: ctx.lighterTakerFeeBps,
          fundingShieldPolicy: config.limits.fundingShieldPolicy,
          fundingShieldThresholdBps: config.limits.fundingShieldThresholdBps,
          openPosition: null,
        });
        const bestScore = scoreOpenSignal(preview, ctx, adaptiveSnap, nowMs);
        if (bestScore !== null) {
          scoreByPair.set(ctx.pairKey, bestScore);
          openQuoteScoreByPair.set(ctx.pairKey, { at: nowMs, entropySymbol: sk, bestScoreBps: bestScore });
        } else {
          openQuoteScoreByPair.delete(ctx.pairKey);
        }
      }
      const ordered = [...ctxs].sort((a, b) => {
        const skA = slowKeyOfPair(a.pairKey, a.entropySymbol);
        const skB = slowKeyOfPair(b.pairKey, b.entropySymbol);
        if (skA !== skB) return skA < skB ? -1 : 1;
        const sa = scoreByPair.get(a.pairKey) ?? -Infinity;
        const sb = scoreByPair.get(b.pairKey) ?? -Infinity;
        return compareOpenVenueRank(sa, a.pairKey, sb, b.pairKey);
      });
      batchPreAdvanced = advanced;
      try {
        for (const ctx of ordered) {
          this.stepPair(ctx, nowMs);
        }
      } finally {
        batchPreAdvanced = null;
      }
    },

    /** 定时推进全部延迟中的挂单、对冲队列与 Markout 采样。 */
    tickTimers(
      nowMs: number,
      lookupContext: (pairKey: string) => MakerPairMarketContext | undefined,
      onBackfillTrade = callbacks.onTradeMarkout,
    ): void {
      rollDay(nowMs);
      pruneCancelEvidence(nowMs);
      for (const order of [...activeOrders.values()]) {
        const ctx = lookupContext(order.pairKey);
        if (ctx?.entropyDepth) {
          recordEntropyBook(slowKeyOfPair(order.pairKey, order.entropySymbol), ctx.entropyDepth, ctx.entropyMedianLagMs);
        }
        advanceOrder(order, ctx, nowMs);
      }
      const waiting = new Set<string>();
      for (const [id, hedge] of pendingHedges) {
        if (waiting.has(hedge.pairKey)) continue;
        if (nowMs < hedge.hedgeExecuteAt || !settlePendingHedge(id, hedge, nowMs, lookupContext(hedge.pairKey))) {
          waiting.add(hedge.pairKey);
        }
      }
      stepMarkouts(nowMs, lookupContext, onBackfillTrade);
    },
  };
}

export type MakerPaperSimulator = ReturnType<typeof createMakerPaperSimulator>;
export { parseMakerPairKey };
