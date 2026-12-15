// Domain types, defaults, validation, and exact decimal helpers for cex-wick (Gate + Bitget -> Binance).
import { ContractError } from '../contracts.ts';
import { add, cmp, decimal, floorToStep, fromUnits, isZero, mul, sub, units } from '../decimal.ts';
import {
  BITGET_ORDER_PREFIX,
  CEX_WICK_HEDGE_PREFIX,
  GATE_ORDER_PREFIX,
  isCatchClientOrderId,
  makeCatchClientOrderId,
  makeHedgeClientOrderId,
  midDecimal,
  roleOfCatchClientOrderId,
  venueSymbolKey,
  type CatchVenueId,
  type VenueSymbolKey,
} from './venues/types.ts';

export {
  BITGET_ORDER_PREFIX,
  CEX_WICK_HEDGE_PREFIX,
  GATE_ORDER_PREFIX,
  isCatchClientOrderId,
  makeCatchClientOrderId,
  makeHedgeClientOrderId,
  midDecimal,
  roleOfCatchClientOrderId,
  venueSymbolKey,
  type CatchVenueId,
  type VenueSymbolKey,
};

export const CATCH_VENUES: readonly CatchVenueId[] = ['gate', 'bitget'];
export type WickMode = 'shadow' | 'live';
export type WickEngineStatus = 'stopped' | 'shadow' | 'running' | 'pausing' | 'paused' | 'draining' | 'halted';
export type WickPersistedStatus = 'stopped' | 'shadow' | 'running' | 'paused' | 'halted';
export type WickTier = 'A' | 'B' | 'C';
export type WickOrderRole = 'catch' | 'unwind';
export type WickDirection = 'long_catch' | 'short_catch';
export type WickPositionStatus = 'hedging' | 'hedged' | 'unwinding' | 'closed' | 'attention';
export type WickHedgeRole = 'hedge' | 'unwind';
export type WickHedgeStatus = 'inflight' | 'filled' | 'partial' | 'canceled' | 'rejected' | 'unknown';
export type WickUnwindMode = 'maker_first' | 'bilateral_ioc';
export type VenueSourceKind = 'dedicated' | 'platform';

export const BINANCE_TAKER_FEE_RATE = 0.0004;
export const DEFAULT_VENUE_FEE_RATES: Record<CatchVenueId, { makerFeeRate: number; takerFeeRate: number }> = {
  gate: { makerFeeRate: 0.0002, takerFeeRate: 0.0005 },
  bitget: { makerFeeRate: 0.0002, takerFeeRate: 0.0006 },
};

export const TOP_CAP_DEFAULT_EXCLUDE = [
  'BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'DOGE', 'ADA', 'TRX', 'TON', 'AVAX', 'LINK', 'SUI', 'BCH', 'LTC', 'DOT',
] as const;

export interface WickRuntimeStateRecord {
  desiredStatus: WickPersistedStatus;
  desiredMode: WickMode;
  gateAccountId: string | null;
  gateSource: VenueSourceKind;
  bitgetAccountId: string | null;
  bitgetSource: VenueSourceKind;
  binanceSource: 'oil' | 'dedicated' | 'none';
  binanceAccountId: string;
  pauseReason: string | null;
  haltReason: string | null;
  lossCooldownUntil: number | null;
  updatedAt: number;
}

export interface WickRecoveryNotice {
  kind: 'resumed' | 'blocked';
  previousStatus: WickPersistedStatus;
  previousMode: WickMode;
  currentStatus: WickEngineStatus;
  message: string;
  at: number;
}

export interface WickTierProfile {
  bps: number;
  notionalUsd: number;
  maxSymbolSideUsd: number;
}

export type WickSymbolBudgetState = 'quoting' | 'budget_skipped' | 'budget_trimmed' | 'leverage_pending';

export interface VenueMarginBudgetSummary {
  venue: CatchVenueId;
  active: boolean;
  enterBudgetUsd: number | null;
  retainBudgetUsd: number | null;
  occupiedQuoteMarginUsd: number;
  positionMarginUsd: number;
  quoteMarginFactor: 1 | 2;
  balanceStale: boolean;
  degradedLeverageSymbols: number;
  skippedSymbols: number;
  trimmedSymbols: number;
}

export interface WickMarginBudgetSummary {
  active: boolean;
  enterBudgetUsd: number | null;
  retainBudgetUsd: number | null;
  occupiedQuoteMarginUsd: number;
  positionMarginUsd: number;
  balanceStale: boolean;
  degradedLeverageSymbols: number;
  skippedSymbols: number;
  trimmedSymbols: number;
  byVenue: Record<CatchVenueId, VenueMarginBudgetSummary>;
}

export interface VenueWickConfig {
  enabled: boolean;
  maxSymbols: number;
  minVol24hUsd: number;
  minDepth50BpsUsd: number;
  maxSpreadBps: number;
  minTrades24h: number;
  tierAMinDepth50BpsUsd: number;
  tierAMaxSlip5kBps: number;
  tierBMinDepth50BpsUsd: number;
  tierBMaxSlip2kBps: number;
  tierCMinDepth50BpsUsd: number;
  tierCMaxSlip500Bps: number;
  tierA: WickTierProfile;
  tierB: WickTierProfile;
  tierC: WickTierProfile;
  leverage: number;
  maxTotalNotionalUsd: number;
  maxActiveSymbols: number;
  minFreeMarginRatio: number;
  makerFeeRate: number;
  takerFeeRate: number;
}

export interface WickConfig {
  /** Shared universe scanning */
  scanIntervalSec: number;
  excludeTopCaps: boolean;
  allowMultiplier: boolean;
  minBinanceVol24hUsd: number;
  maxPriceDivergencePct: number;
  maxLiveBasisBps: number;
  maxAbsFundingRatePct: number;
  fundingFreezeMin: number;
  /** Shared quoter, momentum protection & freshness */
  shrinkTriggerBps: number;
  expandTriggerBps: number;
  minRestMs: number;
  maxRestRefreshPerMin: number;
  momentum1sBps: number;
  momentum5sBps: number;
  momentumCooldownSec: number;
  btc1mCrashBps: number;
  btcCrashExtraBps: number;
  bookFreshnessMs: number;
  symbolBookFreshnessMs: number;
  /** Hedging on shared Binance leg */
  hedgeSlip1Bps: number;
  hedgeSlip2Bps: number;
  hedgeMarketFallback: boolean;
  hedgeMaxSpreadBps: number;
  /** Day-1 shadow fidelity calibration */
  shadowHedgeDelayMs: number;
  shadowHedgeSlipBps: number;
  /** Unwinding */
  unwindMode: WickUnwindMode;
  exitTargetBps: number;
  exitCaptureRatio: number;
  maxHoldMinutes: number;
  makerUnwindTimeoutSec: number;
  preFundingCloseMin: number;
  /** Global risk limits across Gate + Bitget */
  maxTotalNotionalUsd: number;
  maxActiveSymbols: number;
  dailyLossLimitUsd: number;
  maxConsecutiveLosses: number;
  lossPauseMinutes: number;
  maxNakedExposureUsd: number;
  maxNakedDurationSec: number;
  /** Manual allow/deny lists (uppercase base or full *USDT symbol) */
  allowlist: string[];
  denylist: string[];
  /** Shadow live recording */
  shadowRecordingEnabled: boolean;
  shadowRecordingRetentionDays: number;
  /** Per-venue settings (Gate + Bitget) */
  venues: Record<CatchVenueId, VenueWickConfig>;
}

export function defaultVenueWickConfig(venue: CatchVenueId): VenueWickConfig {
  const fees = DEFAULT_VENUE_FEE_RATES[venue];
  return {
    enabled: true,
    maxSymbols: 60,
    minVol24hUsd: 50_000,
    minDepth50BpsUsd: 1_200,
    maxSpreadBps: 35,
    minTrades24h: 0,
    tierAMinDepth50BpsUsd: 35_000,
    tierAMaxSlip5kBps: 10,
    tierBMinDepth50BpsUsd: 8_000,
    tierBMaxSlip2kBps: 18,
    tierCMinDepth50BpsUsd: 3_000,
    tierCMaxSlip500Bps: 15,
    tierA: { bps: 70, notionalUsd: 1_000, maxSymbolSideUsd: 2_000 },
    tierB: { bps: 80, notionalUsd: 600, maxSymbolSideUsd: 1_200 },
    tierC: { bps: 100, notionalUsd: 350, maxSymbolSideUsd: 700 },
    leverage: 5,
    maxTotalNotionalUsd: 25_000,
    maxActiveSymbols: 6,
    minFreeMarginRatio: 0.30,
    makerFeeRate: fees.makerFeeRate,
    takerFeeRate: fees.takerFeeRate,
  };
}

export const DEFAULT_WICK_CONFIG: WickConfig = {
  scanIntervalSec: 300,
  excludeTopCaps: true,
  allowMultiplier: true,
  minBinanceVol24hUsd: 3_000_000,
  maxPriceDivergencePct: 2.0,
  maxLiveBasisBps: 30,
  maxAbsFundingRatePct: 0.15,
  fundingFreezeMin: 10,
  shrinkTriggerBps: 25,
  expandTriggerBps: 30,
  minRestMs: 10_000,
  maxRestRefreshPerMin: 400,
  momentum1sBps: 45,
  momentum5sBps: 80,
  momentumCooldownSec: 8,
  btc1mCrashBps: 150,
  btcCrashExtraBps: 40,
  bookFreshnessMs: 1_500,
  symbolBookFreshnessMs: 60_000,
  hedgeSlip1Bps: 35,
  hedgeSlip2Bps: 80,
  hedgeMarketFallback: true,
  hedgeMaxSpreadBps: 150,
  shadowHedgeDelayMs: 75,
  shadowHedgeSlipBps: 2,
  unwindMode: 'maker_first',
  exitTargetBps: 15,
  exitCaptureRatio: 0.75,
  maxHoldMinutes: 20,
  makerUnwindTimeoutSec: 120,
  preFundingCloseMin: 5,
  maxTotalNotionalUsd: 40_000,
  maxActiveSymbols: 10,
  dailyLossLimitUsd: 300,
  maxConsecutiveLosses: 3,
  lossPauseMinutes: 15,
  maxNakedExposureUsd: 500,
  maxNakedDurationSec: 5,
  allowlist: [],
  denylist: [],
  shadowRecordingEnabled: true,
  shadowRecordingRetentionDays: 7,
  venues: {
    gate: defaultVenueWickConfig('gate'),
    bitget: defaultVenueWickConfig('bitget'),
  },
};

export interface WickConfigRow {
  config: WickConfig;
  revision: number;
  updatedAt: number;
}

export interface WickOrderRecord {
  clientOrderId: string;
  exchangeOrderId: string | null;
  venue: CatchVenueId;
  mode: WickMode;
  symbol: string;
  role: WickOrderRole;
  tier: number; // 1 | 2 | 3 (0 for unwind)
  side: 'buy' | 'sell';
  price: string;
  qty: string;
  filledQty: string;
  /** Exact cumulative quantity already accounted into wick_positions inside the same SQLite tx. */
  accountedQty: string;
  accountedNotional?: string | null;
  accountedAt?: number | null;
  reportAt?: number | null;
  /** Exchange time of the latest credible order state, including reports without a fill price. */
  statusAt?: number | null;
  /** Monotonic exchange/receipt timestamp for the latest accepted resting limit price. */
  priceAt?: number | null;
  /** A legacy terminal for an open position still needs a matching venue receipt. */
  needsStatusCheck?: boolean;
  orderType?: 'GTX' | 'IOC' | 'MARKET' | null;
  avgPrice: string | null;
  feeUsd?: string | null;
  anchorPrice: string;
  targetBps: number;
  status: 'new' | 'partially-filled' | 'filled' | 'canceling' | 'canceled' | 'expired' | 'rejected' | 'unknown';
  positionId: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

export interface WickPositionRecord {
  id: string;
  venue: CatchVenueId;
  mode: WickMode;
  symbol: string;
  direction: WickDirection;
  status: WickPositionStatus;
  catchQty: string;
  catchAvgPrice: string;
  catchNotional?: string | null;
  catchCloseNotional?: string | null;
  binanceNotional?: string | null;
  binanceCloseNotional?: string | null;
  catchClosedQty: string;
  catchCloseAvgPrice: string | null;
  binanceQty: string;
  binanceAvgPrice: string | null;
  binanceClosedQty: string;
  binanceCloseAvgPrice: string | null;
  residualQty: string;
  catchMakerFeeRate: string | null;
  catchTakerFeeRate: string | null;
  binanceTakerFeeRate: string | null;
  triggerBinMid?: string | null;
  postDelayBinMid?: string | null;
  adverseSelectionBps?: number | null;
  shadowHedgeDelayMs?: number | null;
  entrySpreadBps: number | null;
  exitSpreadBps: number | null;
  realizedPnlUsd: string | null;
  feesUsd: string | null;
  netPnlUsd: string | null;
  openedAt: number;
  hedgedAt: number | null;
  unwindingAt: number | null;
  closedAt: number | null;
  attentionReason: string | null;
  updatedAt: number;
}

export interface WickHedgeRecord {
  clientOrderId: string;
  positionId: string;
  venue: CatchVenueId;
  mode: WickMode;
  role: WickHedgeRole;
  attempt: number;
  symbol: string;
  side: 'buy' | 'sell';
  orderType: 'LIMIT_IOC' | 'MARKET';
  limitPrice: string | null;
  qty: string;
  filledQty: string;
  avgPrice: string | null;
  accountedNotional?: string | null;
  feeUsd: string | null;
  status: WickHedgeStatus;
  remoteId: string | null;
  sentAt: number;
  ackAt: number | null;
  fillTriggerAt: number;
  triggerBinMid?: string | null;
  postDelayBinMid?: string | null;
  adverseSelectionBps?: number | null;
  hedgeDelayMs?: number | null;
  error: string | null;
}

export interface WickTelemetryRecord {
  id?: number;
  at: number;
  venue: CatchVenueId;
  mode: WickMode;
  kind: 'hedge' | 'cancel' | 'momentum_cancel' | 'gtx_reject' | 'ws_outage';
  symbol: string;
  wsDelayMs: number | null;
  prepMs: number | null;
  roundTripMs: number | null;
  expectedSlipBps: number | null;
  actualSlipBps: number | null;
  triggerBinMid?: string | null;
  postDelayBinMid?: string | null;
  adverseSelectionBps?: number | null;
  note: string | null;
}

export interface WickCommandRecord {
  requestId: string;
  operation: string;
  digest: string;
  state: 'accepted' | 'rejected';
  rejectionCode: 'invalid_request' | 'precondition_failed' | 'not_permitted' | null;
  referenceKind: string;
  referenceId: string;
  acceptedAt: number;
  responseJson: string;
  sessionDigest: string | null;
}

export interface SymbolContractRules {
  venue: CatchVenueId;
  symbol: string;
  baseAsset: string;
  catchTickSize: string;
  catchQtyStep: string;
  catchMinQty: string;
  catchMaxQty: string;
  catchMinNotional: string;
  catchPercentUp: string | null;
  catchPercentDown: string | null;
  quantoMultiplier?: string | null;
  binanceTickSize: string;
  binanceQtyStep: string;
  binanceMinQty: string;
  binanceMaxQty: string;
  binanceMaxMarketQty: string;
  binanceMinNotional: string;
  commonQtyStep: string;
}

export interface UniverseSymbolEntry {
  venue: CatchVenueId;
  venueKey: VenueSymbolKey;
  symbol: string;
  baseAsset: string;
  tier: WickTier;
  score: number;
  catchVol24hUsd: number;
  binanceVol24hUsd: number;
  catchDepth50BpsUsd: number;
  binanceDepth50BpsUsd: number;
  catchSpreadBps?: number;
  catchTrades24h?: number | null;
  binanceSlipBps: number;
  catchMid: string;
  binanceMid: string;
  liveBasisBps: number;
  emaBasisBps: number;
  catchFundingRatePct: number;
  binanceFundingRatePct: number;
  nextFundingTime: number;
  basisPaused: boolean;
  fundingPaused: boolean;
  momentumCoolingUntil: number | null;
  effectiveLeverage?: number | null;
  leverageDegraded?: boolean;
  budgetState?: WickSymbolBudgetState;
  rules: SymbolContractRules;
}

export interface UniverseExcludedEntry {
  venue: CatchVenueId | 'shared';
  symbol: string;
  reason: string;
  category: 'l205' | 'depth' | 'basis' | 'funding' | 'identity' | 'volume' | 'filter' | 'manual';
}

export interface UniverseSnapshot {
  scannedAt: number;
  active: UniverseSymbolEntry[];
  excluded: UniverseExcludedEntry[];
  l205BlockedSymbols: string[];
  error: string | null;
  venueErrors?: Partial<Record<CatchVenueId, string>>;
}

export interface LiveBookTick {
  symbol: string;
  bid: string;
  bidQty: string | null;
  ask: string;
  askQty: string | null;
  mid: string;
  spreadBps: number;
  eventTime: number;
  receivedAt: number;
  monoAt: number;
}

export type RecordingVenueCode = 0 | 1 | 2; // 0 = binance, 1 = gate, 2 = bitget

export function venueToRecordingCode(venue: CatchVenueId | 'binance'): RecordingVenueCode {
  if (venue === 'binance') return 0;
  return venue === 'gate' ? 1 : 2;
}

export function recordingCodeToVenue(code: number): CatchVenueId | 'binance' {
  if (code === 1) return 'gate';
  if (code === 2) return 'bitget';
  return 'binance';
}

export type WickRecordingEventKind =
  | 'wick_spike'
  | 'momentum_cancel'
  | 'quote_place'
  | 'quote_cancel'
  | 'quote_gtx_reject'
  | 'quote_budget_skip'
  | 'shadow_fill'
  | 'shadow_hedge'
  | 'shadow_unwind_trigger'
  | 'shadow_close'
  | 'ws_outage'
  | 'feed_gap';

export interface WickRecordingEventInput {
  at?: number;
  venue: CatchVenueId;
  symbol: string;
  kind: WickRecordingEventKind;
  side?: 'buy' | 'sell' | null;
  tier?: number | null;
  refId?: string | null;
  price?: string | null;
  qty?: string | null;
  anchorPrice?: string | null;
  targetBps?: number | null;
  basisBps?: number | null;
  spreadBps?: number | null;
  mom1sBps?: number | null;
  mom5sBps?: number | null;
  btc60sBps?: number | null;
  triggerBinMid?: string | null;
  postDelayBinMid?: string | null;
  adverseSelectionBps?: number | null;
  hedgeDelayMs?: number | null;
  detail?: Record<string, unknown> | null;
}

export interface WickRecordingStatus {
  enabled: boolean;
  active: boolean;
  sessionId: string | null;
  retentionDays: number;
  written: { books: number; trades: number; events: number; scans: number };
  dropped: number;
  pending: number;
  bytes: number | null;
  freeBytes: number | null;
  full: boolean;
  lastWriteAt: number | null;
  checkedAt: number | null;
  error: string | null;
  dbFile: string;
}

export interface WickRecordingSymbolSummary {
  venue: CatchVenueId;
  symbol: string;
  spikes: number;
  maxSpikeBps: number | null;
  momentumCancels: number;
  shadowFills: number;
  shadowCloses: number;
}

export interface WickRecordingSummary {
  exists: boolean;
  hours: number;
  fromAt: number;
  toAt: number;
  bytes: number | null;
  counts: {
    sessions: number;
    books: number;
    trades: number;
    scans: number;
    events: number;
  };
  eventKinds: Record<string, number>;
  symbolsCount: number;
  earliestAt: number | null;
  latestAt: number | null;
  topSymbols: WickRecordingSymbolSummary[];
}

export interface WickRecordingSessionRow {
  id: number;
  sessionId: string;
  startedAt: number;
  endedAt: number | null;
  startReason: string;
  endReason: string | null;
  configRevision: number;
  config: WickConfig | null;
}

export type WickRecordingExportTable = 'events' | 'scans' | 'books' | 'trades';

export interface WickRecordingExportResult {
  table: WickRecordingExportTable;
  latest?: true;
  items: unknown[];
  nextAfter: string | null;
  hasMore: boolean;
}

// ---- Exact decimal helpers -------------------------------------------------------------------------

const SCALE_UNITS = 10n ** 18n;

const gcd = (a: bigint, b: bigint): bigint => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
};

/** Exact least common multiple of two positive decimal step sizes. */
export function commonDecimalStep(a: string, b: string): string {
  const ua = units(decimal(a, 'positive'));
  const ub = units(decimal(b, 'positive'));
  const g = gcd(ua, ub);
  return fromUnits((ua / g) * ub);
}

/** Smallest multiple of step >= value (for positive values). */
export function ceilToStep(value: string, step: string): string {
  const u = units(decimal(value, 'nonnegative'));
  const s = units(decimal(step, 'positive'));
  if (u === 0n) return '0';
  return fromUnits(((u + s - 1n) / s) * s);
}

/** Floor quantity from USD notional / price onto step size. */
export function qtyFromNotional(notionalUsd: number, price: string, step: string): string {
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) return '0';
  const pUnits = units(decimal(price, 'positive'));
  const sUnits = units(decimal(step, 'positive'));
  const notionalStr = notionalUsd.toFixed(6).replace(/\.?0+$/, '');
  const nUnits = units(decimal(notionalStr, 'positive'));
  const rawQtyUnits = (nUnits * SCALE_UNITS) / pUnits;
  const stepped = rawQtyUnits - (rawQtyUnits % sUnits);
  return fromUnits(stepped);
}

/** Compute exact price shifted by signed bps, quantized conservatively away from market for maker orders. */
export function priceAtOffsetBps(anchorPrice: string, signedBps: number, tickSize: string, roundMode: 'floor' | 'ceil'): string {
  const base = units(decimal(anchorPrice, 'positive'));
  const tick = units(decimal(tickSize, 'positive'));
  const scaledFactor = BigInt(Math.round((10_000 + signedBps) * 100));
  if (scaledFactor <= 0n) return fromUnits(tick);
  const denom = 1_000_000n;
  const raw = (base * scaledFactor) / denom;
  const steps = roundMode === 'floor' ? raw / tick : (raw + tick - 1n) / tick;
  const clamped = steps <= 0n ? 1n : steps;
  return fromUnits(clamped * tick);
}

/** Exact (a - b) / b in bps as finite number. */
export function diffBps(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || !Number.isFinite(nb) || nb <= 0) return 0;
  return ((na - nb) / nb) * 10_000;
}

/** Clamp a price inside exchange PERCENT_PRICE filter bounds if present. */
export function clampToPercentFilter(
  price: string,
  refPrice: string,
  upMultiplier: string | null,
  downMultiplier: string | null,
  tickSize: string,
  side: 'buy' | 'sell',
): string {
  let out = decimal(price, 'positive');
  if (upMultiplier) {
    const rawMax = mul(refPrice, mul(upMultiplier, '0.99'));
    const maxAllowed = floorToStep(rawMax, tickSize);
    if (!isZero(maxAllowed) && cmp(out, maxAllowed) > 0) out = maxAllowed;
  }
  if (downMultiplier) {
    const rawMin = mul(refPrice, mul(downMultiplier, '1.01'));
    const minAllowed = ceilToStep(rawMin, tickSize);
    if (!isZero(minAllowed) && cmp(out, minAllowed) < 0) out = minAllowed;
  }
  return side === 'buy' ? floorToStep(out, tickSize) : ceilToStep(out, tickSize);
}

export function absDecimal(value: string): string {
  return cmp(value, '0') < 0 ? sub('0', value) : decimal(value);
}

export function weightedAvgPrice(prevQty: string, prevAvg: string | null, deltaQty: string, deltaPrice: string): string {
  const pq = decimal(prevQty, 'nonnegative');
  const dq = decimal(deltaQty, 'positive');
  if (isZero(pq) || !prevAvg) return decimal(deltaPrice, 'positive');
  const totalQty = add(pq, dq);
  const totalNotional = add(mul(pq, prevAvg), mul(dq, deltaPrice));
  const num = units(totalNotional);
  const den = units(totalQty);
  if (den <= 0n) return decimal(deltaPrice, 'positive');
  return fromUnits((num * SCALE_UNITS) / den);
}

export function accrueFill(qty: string, avg: string | null, notional: string | null | undefined, deltaQty: string, deltaNotional: string) {
  const nextQty = add(qty, deltaQty);
  const nextNotional = add(notional ?? mul(qty, avg ?? '0'), deltaNotional);
  if (cmp(nextQty, '0') <= 0 || cmp(nextNotional, '0') <= 0) throw new Error('成交数量或金额缺少有效证据');
  return { qty: nextQty, notional: nextNotional, avg: fromUnits(units(nextNotional) * SCALE_UNITS / units(nextQty)) };
}

/** Sanitize venue/runtime error text before storing in DB, returning over HTTP, or sending to Feishu. */
export function sanitizeErrorText(text: unknown, maxLen = 140): string {
  const raw = typeof text === 'string' ? text : text instanceof Error ? text.message : String(text ?? '');
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/https?:\/\/\S+/gi, '[链接]')
    .replace(/0x[0-9a-f]{6,}/gi, '0x…')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '…')
    .trim()
    .slice(0, maxLen);
}

// ---- Config validation -----------------------------------------------------------------------------

const SYMBOL_TOKEN = /^[A-Z0-9]{1,24}$/;

function readNum(obj: Record<string, unknown>, key: string, fallback: number, min: number, max: number, integer = false): number {
  const raw = obj[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new ContractError(400, 'invalid_config', `${key} 必须是有效数字`);
  if (integer && !Number.isSafeInteger(raw)) throw new ContractError(400, 'invalid_config', `${key} 必须是整数`);
  if (raw < min || raw > max) throw new ContractError(400, 'invalid_config', `${key} 超出允许范围 [${min}, ${max}]`);
  return raw;
}

function readBool(obj: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const raw = obj[key];
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') throw new ContractError(400, 'invalid_config', `${key} 必须是布尔值`);
  return raw;
}

function readSymbolList(raw: unknown, name: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 200) throw new ContractError(400, 'invalid_config', `${name} 须为不超过 200 项的数组`);
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new ContractError(400, 'invalid_config', `${name} 中每一项须为字符串`);
    const clean = item.trim().toUpperCase();
    if (!clean) continue;
    if (!SYMBOL_TOKEN.test(clean)) throw new ContractError(400, 'invalid_config', `${name} 含有无效合约代码：${sanitizeErrorText(clean, 24)}`);
    const full = clean.endsWith('USDT') ? clean : `${clean}USDT`;
    if (full.length > 24) throw new ContractError(400, 'invalid_config', `${name} 合约代码过长：${sanitizeErrorText(full, 24)}`);
    out.add(full);
  }
  return [...out];
}

function readLevelNotional(obj: Record<string, unknown>, fallback: number, allowZero: boolean, label: string): number {
  const raw = obj.notionalUsd;
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new ContractError(400, 'invalid_config', `${label} 必须是有效数字`);
  if (allowZero && raw === 0) return 0;
  if (raw < 20 || raw > 50_000) {
    throw new ContractError(400, 'invalid_config', allowZero
      ? `${label} 须为 0（禁用）或在 [20, 50000] 之间`
      : `${label} 超出允许范围 [20, 50000]`);
  }
  return raw;
}

function readTierProfile(
  raw: unknown,
  fallback: WickTierProfile,
  label: string,
  allowDisableTier = false,
): WickTierProfile {
  if (raw === undefined) return { ...fallback };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ContractError(400, 'invalid_config', `${label} 必须是对象`);
  const obj = raw as Record<string, unknown>;
  const bps = readNum(obj, 'bps', fallback.bps, 20, 900);
  const notionalUsd = readLevelNotional(obj, fallback.notionalUsd, allowDisableTier, `${label}挂单金额 notionalUsd`);
  const maxSymbolSideUsd = readNum(obj, 'maxSymbolSideUsd', fallback.maxSymbolSideUsd, 50, 100_000);
  if (maxSymbolSideUsd < notionalUsd) {
    throw new ContractError(400, 'invalid_config', `${label}单币单侧上限不能小于单档挂单金额`);
  }
  return { bps, notionalUsd, maxSymbolSideUsd };
}

function normalizeVenueWickConfig(
  venue: CatchVenueId,
  raw: unknown,
  base: VenueWickConfig,
  shrinkTriggerBps: number,
): VenueWickConfig {
  const prefix = venue.toUpperCase();
  if (raw === undefined) {
    if (shrinkTriggerBps >= base.tierA.bps || shrinkTriggerBps >= base.tierB.bps || shrinkTriggerBps >= base.tierC.bps) {
      throw new ContractError(400, 'invalid_config', `${prefix} 逆向逼近撤单阈值必须小于 A/B/C 档偏离`);
    }
    return {
      ...base,
      tierA: { ...base.tierA },
      tierB: { ...base.tierB },
      tierC: { ...base.tierC },
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_config', `venues.${venue} 必须是对象`);
  }
  const obj = raw as Record<string, unknown>;
  const tierA = readTierProfile(obj.tierA, base.tierA, `${prefix} A 档配置`);
  const tierB = readTierProfile(obj.tierB, base.tierB, `${prefix} B 档配置`);
  const tierC = readTierProfile(obj.tierC, base.tierC, `${prefix} C 档配置`, true);
  if (shrinkTriggerBps >= tierA.bps || shrinkTriggerBps >= tierB.bps || shrinkTriggerBps >= tierC.bps) {
    throw new ContractError(400, 'invalid_config', `${prefix} 逆向逼近撤单阈值必须小于 A/B/C 档偏离`);
  }
  return {
    enabled: readBool(obj, 'enabled', base.enabled),
    maxSymbols: readNum(obj, 'maxSymbols', base.maxSymbols, 1, 80, true),
    minVol24hUsd: readNum(obj, 'minVol24hUsd', base.minVol24hUsd, 5_000, 100_000_000),
    minDepth50BpsUsd: readNum(obj, 'minDepth50BpsUsd', base.minDepth50BpsUsd, 200, 500_000),
    maxSpreadBps: readNum(obj, 'maxSpreadBps', base.maxSpreadBps, 5, 300),
    minTrades24h: readNum(obj, 'minTrades24h', base.minTrades24h, 0, 100_000, true),
    tierAMinDepth50BpsUsd: readNum(obj, 'tierAMinDepth50BpsUsd', base.tierAMinDepth50BpsUsd, 5_000, 5_000_000),
    tierAMaxSlip5kBps: readNum(obj, 'tierAMaxSlip5kBps', base.tierAMaxSlip5kBps, 1, 100),
    tierBMinDepth50BpsUsd: readNum(obj, 'tierBMinDepth50BpsUsd', base.tierBMinDepth50BpsUsd, 2_000, 5_000_000),
    tierBMaxSlip2kBps: readNum(obj, 'tierBMaxSlip2kBps', base.tierBMaxSlip2kBps, 1, 150),
    tierCMinDepth50BpsUsd: readNum(obj, 'tierCMinDepth50BpsUsd', base.tierCMinDepth50BpsUsd, 1_000, 5_000_000),
    tierCMaxSlip500Bps: readNum(obj, 'tierCMaxSlip500Bps', base.tierCMaxSlip500Bps, 1, 150),
    tierA,
    tierB,
    tierC,
    leverage: readNum(obj, 'leverage', base.leverage, 1, 20, true),
    maxTotalNotionalUsd: readNum(obj, 'maxTotalNotionalUsd', base.maxTotalNotionalUsd, 200, 500_000),
    maxActiveSymbols: readNum(obj, 'maxActiveSymbols', base.maxActiveSymbols, 1, 30, true),
    minFreeMarginRatio: readNum(obj, 'minFreeMarginRatio', base.minFreeMarginRatio, 0.1, 0.9),
    makerFeeRate: readNum(obj, 'makerFeeRate', base.makerFeeRate, -0.001, 0.01),
    takerFeeRate: readNum(obj, 'takerFeeRate', base.takerFeeRate, 0, 0.02),
  };
}

export function normalizeWickConfig(input: unknown, base: WickConfig = DEFAULT_WICK_CONFIG): WickConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ContractError(400, 'invalid_config', '策略配置必须为对象');
  }
  const obj = input as Record<string, unknown>;
  const unwindMode = obj.unwindMode === undefined
    ? base.unwindMode
    : obj.unwindMode === 'maker_first' || obj.unwindMode === 'bilateral_ioc'
      ? obj.unwindMode
      : (() => { throw new ContractError(400, 'invalid_config', '平仓方式必须是 maker_first 或 bilateral_ioc'); })();

  const hedgeSlip1Bps = readNum(obj, 'hedgeSlip1Bps', base.hedgeSlip1Bps, 5, 300);
  const hedgeSlip2Bps = readNum(obj, 'hedgeSlip2Bps', base.hedgeSlip2Bps, 10, 500);
  if (hedgeSlip2Bps < hedgeSlip1Bps) {
    throw new ContractError(400, 'invalid_config', '二轮对冲保护滑点不能小于一轮滑点');
  }
  const shrinkTriggerBps = readNum(obj, 'shrinkTriggerBps', base.shrinkTriggerBps, 5, 100);
  const venuesInput = obj.venues === undefined ? {} : obj.venues;
  if (!venuesInput || typeof venuesInput !== 'object' || Array.isArray(venuesInput)) {
    throw new ContractError(400, 'invalid_config', 'venues 配置必须为对象');
  }
  const venuesObj = venuesInput as Record<string, unknown>;
  const venues: Record<CatchVenueId, VenueWickConfig> = {
    gate: normalizeVenueWickConfig('gate', venuesObj.gate, base.venues.gate, shrinkTriggerBps),
    bitget: normalizeVenueWickConfig('bitget', venuesObj.bitget, base.venues.bitget, shrinkTriggerBps),
  };

  return {
    scanIntervalSec: readNum(obj, 'scanIntervalSec', base.scanIntervalSec, 60, 1_800, true),
    excludeTopCaps: readBool(obj, 'excludeTopCaps', base.excludeTopCaps),
    allowMultiplier: readBool(obj, 'allowMultiplier', base.allowMultiplier),
    minBinanceVol24hUsd: readNum(obj, 'minBinanceVol24hUsd', base.minBinanceVol24hUsd, 100_000, 1_000_000_000),
    maxPriceDivergencePct: readNum(obj, 'maxPriceDivergencePct', base.maxPriceDivergencePct, 0.2, 5.0),
    maxLiveBasisBps: readNum(obj, 'maxLiveBasisBps', base.maxLiveBasisBps, 5, 150),
    maxAbsFundingRatePct: readNum(obj, 'maxAbsFundingRatePct', base.maxAbsFundingRatePct, 0.02, 2.0),
    fundingFreezeMin: readNum(obj, 'fundingFreezeMin', base.fundingFreezeMin, 1, 60, true),
    shrinkTriggerBps,
    expandTriggerBps: readNum(obj, 'expandTriggerBps', base.expandTriggerBps, 5, 200),
    minRestMs: readNum(obj, 'minRestMs', base.minRestMs, 1_000, 120_000, true),
    maxRestRefreshPerMin: readNum(obj, 'maxRestRefreshPerMin', base.maxRestRefreshPerMin, 20, 800, true),
    momentum1sBps: readNum(obj, 'momentum1sBps', base.momentum1sBps, 5, 300),
    momentum5sBps: readNum(obj, 'momentum5sBps', base.momentum5sBps, 15, 500),
    momentumCooldownSec: readNum(obj, 'momentumCooldownSec', base.momentumCooldownSec, 3, 180, true),
    btc1mCrashBps: readNum(obj, 'btc1mCrashBps', base.btc1mCrashBps, 30, 500),
    btcCrashExtraBps: readNum(obj, 'btcCrashExtraBps', base.btcCrashExtraBps, 10, 200),
    bookFreshnessMs: readNum(obj, 'bookFreshnessMs', base.bookFreshnessMs, 500, 5_000, true),
    symbolBookFreshnessMs: readNum(obj, 'symbolBookFreshnessMs', base.symbolBookFreshnessMs, 5_000, 300_000, true),
    hedgeSlip1Bps,
    hedgeSlip2Bps,
    hedgeMarketFallback: readBool(obj, 'hedgeMarketFallback', base.hedgeMarketFallback),
    hedgeMaxSpreadBps: readNum(obj, 'hedgeMaxSpreadBps', base.hedgeMaxSpreadBps, 20, 500),
    shadowHedgeDelayMs: readNum(obj, 'shadowHedgeDelayMs', base.shadowHedgeDelayMs, 0, 1_000, true),
    shadowHedgeSlipBps: readNum(obj, 'shadowHedgeSlipBps', base.shadowHedgeSlipBps, 0, 100),
    unwindMode,
    exitTargetBps: readNum(obj, 'exitTargetBps', base.exitTargetBps, -20, 100),
    exitCaptureRatio: readNum(obj, 'exitCaptureRatio', base.exitCaptureRatio, 0.2, 1.0),
    maxHoldMinutes: readNum(obj, 'maxHoldMinutes', base.maxHoldMinutes, 1, 120, true),
    makerUnwindTimeoutSec: readNum(obj, 'makerUnwindTimeoutSec', base.makerUnwindTimeoutSec, 15, 600, true),
    preFundingCloseMin: readNum(obj, 'preFundingCloseMin', base.preFundingCloseMin, 1, 30, true),
    maxTotalNotionalUsd: readNum(obj, 'maxTotalNotionalUsd', base.maxTotalNotionalUsd, 200, 1_000_000),
    maxActiveSymbols: readNum(obj, 'maxActiveSymbols', base.maxActiveSymbols, 1, 60, true),
    dailyLossLimitUsd: readNum(obj, 'dailyLossLimitUsd', base.dailyLossLimitUsd, 10, 50_000),
    maxConsecutiveLosses: readNum(obj, 'maxConsecutiveLosses', base.maxConsecutiveLosses, 1, 20, true),
    lossPauseMinutes: readNum(obj, 'lossPauseMinutes', base.lossPauseMinutes, 1, 240, true),
    maxNakedExposureUsd: readNum(obj, 'maxNakedExposureUsd', base.maxNakedExposureUsd, 50, 20_000),
    maxNakedDurationSec: readNum(obj, 'maxNakedDurationSec', base.maxNakedDurationSec, 2, 60, true),
    allowlist: obj.allowlist === undefined ? [...base.allowlist] : readSymbolList(obj.allowlist, 'allowlist'),
    denylist: obj.denylist === undefined ? [...base.denylist] : readSymbolList(obj.denylist, 'denylist'),
    shadowRecordingEnabled: readBool(obj, 'shadowRecordingEnabled', base.shadowRecordingEnabled),
    shadowRecordingRetentionDays: readNum(obj, 'shadowRecordingRetentionDays', base.shadowRecordingRetentionDays, 1, 30, true),
    venues,
  };
}
