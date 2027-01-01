// Owns the execution ledger, leases and account locks, and advances accepted orders.
import { nativeAdlClaims } from './native-adl-claims.ts';
import { randomUUID } from 'node:crypto';
import { add, bandEdge, cmp, DecimalError, floorToStep, isMultiple, isZero, mul, sub, units, fromUnits } from '../decimal.ts';
import { expectSqliteEnum, expectSqliteNumber, expectSqliteString, queryRows, type SqliteRow } from '../core/sqlite-base.ts';
import {
  ContractError, HEDGE_CHASE_TIMEOUT_MS, MAX_SLIPPAGE_BPS, UUID, VENUE_NAMES, VENUE_READ_SYMBOLS, accountKey, isCexVenue, checkQuoteFresh, exactKeys, isExecutionRequestId, orderSideOf, parseAccountSnapshot, parseBinding, parseConfirm, parseNotionalLimits, parseInstrument, parseIntent, parseFourLegIntent, parseQuote, positionOf, reject, text, sameVarOrder, type VarOrderIdentity,
  type AccountBinding, type NotionalLimits, type AccountSnapshot, type Action, type Environment, type FourLegIntent, type Instrument, type LegOrderType, type Market, type OrderSide, type PairIntent, type PositionSide, type Quote, type RebalanceIntent, type Venue,
} from '../contracts.ts';
import {
  STRATEGY_ID, OrderFillFloor, OrderOwnerConflict, VarTerminalConflict, VenueError, parseOrderReport, parseStrategyAck, parseStrategyReport, supportsChase,
  mergeCancelEvidence, meetsCancelEvidence, type CancelEvidence,
  type ChaseConnector, type ChaseRequest, type OrderReport, type OrderRequest, type StrategyReport, type StrategyStatus, type VenueConnector,
} from '../connector.ts';
import type { Store } from '../store.ts';
import { fillGapText, fillGaps, hedgeSkippedQuantity, type FillLeg } from '../four-leg-fill.ts';
import { midOf, proportionalHedge } from './sizing.ts';
import type { RebalanceMethod } from './pair-balance.ts';
import { createJobHistory, type PairJobRecords } from './job-history.ts';
import type { LegRuleReads, PairExecutionPolicies } from './pair-policy.ts';
import type { RebalanceHeldLeg, RebalanceLegRead, RebalancePolicy } from './rebalance-policy.ts';
import { createAcceptance, lockResources, REBALANCE_ACTION } from './acceptance.ts';
import { binanceDemand, type BinanceAdjustment } from './binance-capacity.ts';
import { applyStopCommand, commandResolution, commandDigest as digest, decidePreviewCommand, installCommandReceipts, readCommandReceipt, recordCommand, recordCommandRefusal, replayedCommand } from './command-receipts.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import { commitPlacement, placePrepared, preparePlacement } from './order-placement.ts';
import { ackHint, createOrderEvidenceReader, interruptedPlacement, isStrategy, strategyIdentity } from './order-reconciliation.ts';
import { fitBatches } from './preview-batches.ts';
import { singleFlight } from './single-flight.ts';

/** Start values come from the legacy constants registered in plan 6.4; none of them is a met performance target. */
export interface LegBudgets {
  previewTtlMs: number;
  previewQuoteMaxAgeMs: number;
  sendQuoteMaxAgeMs: number;
  futureToleranceMs: number;
  callTimeoutMs: number;
  createObserveMs: number;
  createArrivalMarginMs: number;
  absentChecks: number;
  absentSpacingMs: number;
  cancelAttempts: number;
  cancelRetryMs: number;
  leaseTtlMs: number;
  /** How long an unresolvable unknown order, or a failing hedge account read, may last before a person takes over. */
  unresolvedGraceMs: number;
  /** How far either book may move against the preview before the lead is sent; also the lead's IOC limit. */
  maxSlippageBps: number;
  /** Both legs' books must have been received within this window of each other (L100). */
  pairQuoteWindowMs: number;
  /** Hedge orders per job that did not fill in full, counting the first; a definitive venue refusal stops earlier. */
  hedgeAttempts: number;
  /** A local chase order rests at least this long before it is moved to a new best price. */
  chaseRepriceMs: number;
  /** Lead orders one job may send (local chase reposts and batches); three digits keep the client order id in bounds. */
  chaseOrderLimit: number;
  /** Lead sends in a row that ended without resting or filling (refused, not sent, not created, expired post-only) before a local chase gives up. */
  chaseFailureLimit: number;
  /** How far a venue clock may be off when strategies are searched by creation time (Hub VENUE_CLOCK_TOLERANCE_MS). */
  venueClockToleranceMs: number;
  /** Slack on each side of the send window an adopted strategy's creation time must fall in. */
  adoptSkewMs: number;
  /** Events, commands and consumed previews of finished jobs older than this are deleted; jobs and orders are kept. */
  historyRetentionMs: number;
  pruneIntervalMs: number;
  pruneBatch: number;
}
export const DEFAULT_LEG_BUDGETS: Readonly<LegBudgets> = Object.freeze({
  previewTtlMs: 30_000, previewQuoteMaxAgeMs: 10_000, sendQuoteMaxAgeMs: 10_000, futureToleranceMs: 1_000, callTimeoutMs: 35_000,
  createObserveMs: 120_000, createArrivalMarginMs: 60_000, absentChecks: 2, absentSpacingMs: 5_000, cancelAttempts: 5, cancelRetryMs: 10_000, leaseTtlMs: 60_000,
  unresolvedGraceMs: 60_000, maxSlippageBps: 50, pairQuoteWindowMs: 1_500, hedgeAttempts: 5, chaseRepriceMs: 2_000, chaseOrderLimit: 300, chaseFailureLimit: 3, venueClockToleranceMs: 300_000, adoptSkewMs: 5_000,
  historyRetentionMs: 90 * 24 * 3_600_000, pruneIntervalMs: 3_600_000, pruneBatch: 500,
});

export class WriterLostError extends ContractError { constructor(message: string) { super(503, 'writer_lost', message); } }

type WriterLeaseRow = { owner: string; generation: number; expires_at: number };
export type SendEvidence = { books: readonly Quote[]; execution?: { limit: string; verify(): void; detail?: Record<string, unknown> }; accountsValidUntil?: number; recovery?: true };

/** Match the Beijing time shown to the operator, including milliseconds at the expiry boundary. */
function leaseTime(ms: number): string {
  if (!Number.isSafeInteger(ms)) return '未知';
  const local = new Date(ms + 8 * 3600_000);
  return Number.isFinite(local.getTime()) ? local.toISOString().slice(0, -1).replace('T', ' ') : '未知';
}

export type JobStatus = 'accepted' | 'running' | 'completed' | 'failed' | 'stopped' | 'attention';
const FINAL_JOB = new Set<JobStatus>(['completed', 'failed', 'stopped', 'attention']);
/**
 * prepared: persisted, transport not called. sending: transport may have been called.
 * open: the venue confirmed a resting order. unknown: sent without a usable answer.
 * filled / canceled / rejected / not-sent / not-created are settled facts.
 */
export type OpState = 'prepared' | 'sending' | 'open' | 'unknown' | 'filled' | 'canceled' | 'rejected' | 'not-sent' | 'not-created';
const SETTLED = new Set<OpState>(['filled', 'canceled', 'rejected', 'not-sent', 'not-created']);

export interface PlannedLeg {
  /** 仅由原生配对加仓预览写入。双向仓模式也要求所选两条腿没有反向仓。 */
  nativeIncrease?: true;
  index: 0 | 1;
  venue: Venue;
  symbol: string;
  side: PositionSide;
  orderSide: OrderSide;
  quantity: string;
  orderType: LegOrderType;
  limitPrice: string | null;
  reduceOnly: boolean;
  accountKey: string;
  accountId: string;
  credentialVersion: number;
  accountMode: string;
  positionMode: 'one-way' | 'hedge';
  baseline: string;
  /** Both sides share the limit. Only new confirmations authorize automatic adjustment. */
  binanceOpposite?: string;
  binanceAutoLower?: true;
  instrument: Instrument;
  /** Worst acceptable book price for this leg's side, fixed at preview. The lead sends it as an IOC limit (a chase lead as its maxChasePrice); the hedge only checks it before the lead goes out. Absent in rows written before it existed. */
  priceBound?: string | null;
  /** Server-selected protection for a newly planned native lead. Older jobs keep their original requests. */
  nativeLead?: { tif: 'ioc' | 'fok' | 'gtx'; threshold?: string; automatic: boolean; timedMaker?: true };
  /** Local chase sell only: the highest price it posts at, the preview ask moved up by the protection band; the notional caps count it. */
  chaseCeiling?: string | null;
  /** Chasing hedge only: how long one unhedged gap may chase before the rest goes to market (docs/oil.md 13). */
  chaseTimeoutMs?: number;
  quote: Pick<Quote, 'bid' | 'ask' | 'receivedAt' | 'connectionGeneration' | 'sequence'>;
}
type PairLegs = [PlannedLeg, PlannedLeg];
/** The other hynix leg of a rebalance: never traded by the job, but locked and required to stay as the preview read it. */
export interface RebalanceCounter { symbol: string; side: PositionSide; quantity: string; positionMode: 'one-way' | 'hedge' }
export interface RebalancePlan { method: RebalanceMethod; counter: RebalanceCounter }
/** A single native IOC uses the one-order lifecycle, with its own authorization and cross-account reference. */
export interface NativeSingleOrder {
  baselineId: string;
  source: Venue;
  target: Venue;
  method: RebalanceMethod;
  quantity: string;
  slippageBps: number;
}
export interface NativeSinglePlan {
  method: RebalanceMethod;
  counter?: never;
  single: NativeSingleOrder;
  binance?: { leverage: number; isolated: boolean };
  peer?: { accountKey: string; positionMode: PlannedLeg['positionMode']; instrument: Instrument };
}
interface PreviewBase {
  id: string;
  expiresAt: number;
  writerGeneration: number;
  /** USDT, as counted against the notional limits; recomputed from the legs at confirm, never trusted from here. */
  notional: string;
  /** Barrels per leg (quantity × contract size, equal on both legs). Absent in previews written before it existed. */
  barrels?: string;
  /** Lead quantity of each batch, when the intent asked for more than one. */
  batches?: string[];
  notes: string[];
}
export interface PairPreview extends PreviewBase { intent: PairIntent; legs: PairLegs; rebalance?: undefined; nativeOpenCap?: string; nativeOpenFloor?: string }
interface PairPlan { plan: PairPreview; quoteEvidence: readonly [Quote, Quote] }
/** before and after: USDT notional at the preview's book midpoints; after is the estimate once the order fills in full. */
export interface RebalancePreview extends PreviewBase {
  intent: RebalanceIntent;
  legs: [PlannedLeg];
  /** Internal counter-leg contract size captured at preview for confirm's authority check; stripped by publicPreview and jobs. */
  counterContractSize?: string;
  rebalance: RebalancePlan & {
    before: { longNotional: string; shortNotional: string; gap: string; percent: string; netSide: PositionSide | null };
    after: { gap: string; netSide: PositionSide | null };
  };
}
export interface NativeSinglePreview extends PreviewBase {
  intent: { market: 'native'; preset: 'single'; timeoutMs: number; single: NativeSingleOrder };
  legs: [PlannedLeg];
  rebalance: NativeSinglePlan;
}
export type Preview = PairPreview | RebalancePreview | NativeSinglePreview;
/**
 * Four legs (docs/oil.md 11): one same-exchange plan per venue, stored as one preview that only the four-leg confirm takes.
 * notional is the two plans' sum; barrels (oil) is per leg, equal on all four.
 */
export interface FourLegPreview {
  id: string; fourLeg: true; expiresAt: number; writerGeneration: number; intent: Omit<FourLegIntent, 'parts'>;
  parts: [PairPreview, PairPreview]; notional: string; barrels?: string; notes: string[];
}
/** The two jobs of one four-leg confirm: id is the group's, index the venue's place in the intent, peer the other job. */
export interface JobGroup { id: string; index: 0 | 1; peer: string }
interface JobBase {
  market?: 'native';
  binanceAdjustment?: BinanceAdjustment;
  /** Server-owned rule budget, rechecked on both books before sending the opening lead. */
  nativeOpenCap?: string;
  nativeOpenFloor?: string;
  id: string;
  status: JobStatus;
  reason: string | null;
  /**
   * Why a job that filled nothing ended, when a caller may act on it: 'price_moved' (a book past its bound before the first
   * lead was sent) or 'lead_unfilled' (the protected market lead's IOC expired unfilled). Absent otherwise and in older rows.
   */
  endCode?: 'price_moved' | 'lead_unfilled' | 'native_budget' | 'native_price_rejected' | 'native_quote' | 'native_pre_send' | 'native_not_created' | 'native_non_ioc';
  createdAt: number;
  deadlineAt: number;
  previewId: string;
  requestId: string;
  action: Action;
  /** Takeover or native rule pause: withdraw the lead and hedge only confirmed fills. */
  holdNewSends: boolean;
  nativeRulePaused?: true;
  /** attention keeps its symbol locks until a person acknowledges the remaining exposure. */
  acknowledgedAt: number | null;
  /** First failed hedge-side account read; bounded by unresolvedGraceMs. Absent in rows written before it existed. */
  hedgeWaitSince?: number | null;
  /** Lead quantity of each batch; absent is one batch of the lead's whole quantity. */
  batches?: string[];
  batchIntervalMs?: number;
  /** When the batch in hand was found done; the next one goes out batchIntervalMs later. */
  batchDoneAt?: number | null;
  /**
   * Set when the hedge cannot go on while a lead order rests (refused, out of attempts, unknown, guard refusal): the lead
   * is withdrawn first, so no further fill lands unhedged, and the job ends once it settles.
   */
  leadWithdraw?: string | null;
  /** Confirmed conflict on an increase. Never post again, but settle fills already received. */
  nativeIncreaseConflict?: string;
  /** A job of a four-leg group; absent on every other job and in older rows. */
  group?: JobGroup;
  /**
   * Set when the other job of the group ended without completing: no new lead order (nor batch) goes out and a resting lead
   * is withdrawn, but what the lead filled is still hedged; the job then settles as usual (docs/oil.md 11.3).
   */
  peerHalt?: string | null;
  /**
   * Four legs: what a local-chase lead skipped by design, per batch (batch index → quantity): a remainder nextLead does not
   * send (under the minimum quantity, or an opening under the minimum notional with its margin). Absent on older rows.
   */
  leadSkipped?: Record<string, string>;
  /** Four legs: the first time the lead fell short of its plan other than by design; it halts the other job (docs/oil.md 11.3). */
  leadDeviation?: string | null;
  /** Inconsistent persisted order quantities: retain locks for human reconciliation and withdraw only verified live orders. */
  fourLegQuantityIssue?: string;
  /** Chasing hedge: when the unhedged gap in hand began to chase; cleared once the hedge caught up. Absent on older rows. */
  hedgeChaseSince?: number | null;
}
/** A lead and its hedge (oil, hynix). */
export interface PairJob extends JobBase { legs: PairLegs; rebalance?: undefined }
/** One IOC to level a Hynix notional or an unmatched native position. */
export interface RebalanceJob extends JobBase { legs: [PlannedLeg]; rebalance: RebalancePlan | NativeSinglePlan }
export type Job = PairJob | RebalanceJob;
const isPair = (job: Job): job is PairJob => job.legs.length === 2;
/** A leg by its operation index; a rebalance job only has leg 0, which every path of its own uses. */
const legAt = (job: Pick<Job, 'legs'>, index: 0 | 1): PlannedLeg => (index === 0 ? job.legs[0] : job.legs.length === 2 ? job.legs[1] : undefined) ?? reject('leg_missing', '任务没有该腿', 500);
export interface Operation {
  id: string;
  jobId: string;
  leg: 0 | 1;
  /** 0 for the first order of a leg; hedge resumes, local chase reposts and later batches count up. Absent in rows written before it existed means 0. */
  attempt?: number;
  /** Lead only: the batch this order belongs to. Absent means 0. */
  batch?: number;
  venue: Venue;
  /** strategy: a venue-native chase strategy whose remoteId is its strategy id; the client order id stays local. Absent means order. */
  kind?: 'order' | 'strategy';
  clientOrderId: string;
  request: OrderRequest | ChaseRequest;
  state: OpState;
  remoteId: string | null;
  varOrderIdentity?: VarOrderIdentity;
  /** Highest disputed terminal claim, never included in booked fills until the venue sources agree. */
  varDisputedFill?: string;
  /** Exchange time and disputed volume survive a timeout or writer takeover. */
  cancelEvidence?: CancelEvidence;
  /** A late receipt must be reflected in the account before another residual ticket can be accepted. */
  nativePositionPending?: true;
  nativePositionReview?: { expected: string; actual: string };
  nativeRetriedAt?: number;
  /** Explicit manual hand-off for IDs the executor cannot safely query. Never establishes a fill. */
  nativeManualAt?: number;
  filledQuantity: string;
  averagePrice: string | null;
  venueStatus: OrderReport['status'] | null;
  reasonCode?: VenueError['reasonCode'] | OrderReport['reasonCode'];
  /** Set by a venue report of a working order or strategy. Older open rows require another read. */
  verifiedWorking?: true;
  preparedAt: number;
  sentAt: number | null;
  lastCheckedAt: number | null;
  absentChecks: number;
  absentAt: number | null;
  positionMismatchAt: number | null;
  cancelSent: number;
  cancelRequestedAt: number | null;
  cancelNotSentSince?: number | null;
  /** Strategy only: last status read from the venue, and whether its children were settled then. */
  strategyStatus?: StrategyStatus | null;
  childrenSettled?: boolean;
  /** Strategy only: first time it read ended with a child still open; bounded by unresolvedGraceMs. */
  childrenWaitSince?: number | null;
  /** Strategy only: when a person attached a strategy id to a create that had no answer. */
  adoptedAt?: number | null;
  /** Strategy only: last read that showed remoteId names this create. Only such an id is ever stopped. */
  identityVerifiedAt?: number | null;
  /** The known venue ID was attributed to another order or strategy. Further writes require manual resolution. */
  identityMismatchAt?: number | null;
  /** Strategy only: a person released a create without an answer, accepting that it may have executed; it stays unknown and is never adopted or resent. */
  releasedAt?: number | null;
  /** Withdrawal attempts while the job waits for a person, bounded by cancelAttempts. */
  manualStops?: number;
  manualStopAt?: number | null;
  /** Consecutive not-sent stop failures while waiting on a person; reset once transport is entered. */
  manualNotSentStops?: number;
  /** Post-acknowledge bounded reconciliation attempts and convergence marker. */
  ackReconcileChecks?: number;
  ackReconcileAt?: number | null;
  ackSettledAt?: number | null;
  /** Survives event retention. A read may be interrupted after reservation and before its result. */
  handoffReview?: { requestId: string; at: number; count: number; result: string };
  handoffReading?: true | string;
  handoffStrategyFloor?: string;
  /** An interrupted original-number read has no durable result. This is not a reported fill. */
  handoffIncomplete?: true;
  /** Migrated to pre-counted read-only checks. Persisted before the first lookup. */
  bitgetCloseRecheck?: true;
  /** Strategy only: the id the create's answer named, written before it is checked so a takeover mid-check still shows it to a person. */
  ackStrategyId?: string | null;
  /** Strategy only: when that answer arrived. The venue makes a strategy before answering, so none made later can be this create's. */
  ackAt?: number | null;
  note: string | null;
}

/** A chasing hedge's post-only order (docs/oil.md 13); its fallback to market is an ordinary hedge order. */
const isPostedHedge = (op: Operation): boolean => op.leg === 1 && (op.request as Partial<OrderRequest> | undefined)?.timeInForce === 'gtx';
/** A strategy create without an answer and not released by a person: the venue takes no client id, so nothing automatic can find it or prove it absent. */
const isOrphanStrategy = (op: Operation): boolean => op.kind === 'strategy' && op.state === 'unknown' && op.remoteId === null && op.releasedAt == null;
/** Lower bound as for adoption; upper bound the answer's arrival, both widened by the venue clock skew. */
const outsideAck = (op: Operation, createdAt: number, ackAt: number, skewMs: number): boolean => createdAt < op.preparedAt - skewMs || createdAt > ackAt + skewMs;

/** Compare original venue times as well as receipt times when determining the two-leg price window. */
function quoteSpreads(books: readonly Quote[]): { received: number; source: number } {
  const received = books.map(book => book.receivedAt);
  const source = books.map(book => book.sourceTime ?? book.receivedAt);
  return { received: Math.max(...received) - Math.min(...received), source: Math.max(...source) - Math.min(...source) };
}
function sameQuoteWindow(books: readonly Quote[], window: number): boolean {
  const { received, source } = quoteSpreads(books);
  return received <= window && source <= window;
}
/** The measured gaps, so a recurring refusal shows which side lags. */
function quoteWindowDetail(books: readonly Quote[]): string {
  const { received, source } = quoteSpreads(books);
  return `（接收相差 ${Math.round(received)} 毫秒，来源相差 ${Math.round(source)} 毫秒）`;
}

export interface ExternalConflictCheck {
  readonly market: Market;
  readonly action: Action;
  readonly stage: 'preview' | 'confirm';
  /** A confirm inside insertJob persists its quota in this job, in the same synchronous transaction. */
  readonly jobId?: string;
  readonly legs: readonly { venue: Venue; accountKey: string; symbol: string; notionalUsd?: number }[];
  readonly notionalUsd: number | null;
}

export interface CoreExecutorOptions {
  store: Store;
  connectors: readonly VenueConnector[];
  environment?: Environment;
  now?: () => number;
  budgets: LegBudgets;
  /**
   * Hard notional caps checked at preview and again inside the confirm transaction; totalOpen counts every opening job ever
   * accepted. The live canary sets them; the service runs without, and then no job is bounded by notional.
   */
  notionalLimits?: NotionalLimits;
  /** Optional platform-level L205 conflict & quota guard invoked at preview and inside confirm transactions. */
  checkExternalConflict?: (request: ExternalConflictCheck) => (() => void) | void;
}

const exposure = (quantity: string, instrument: Instrument): string => mul(quantity, instrument.contractSize);
/** Headroom over a venue's minimum notional for an amount priced at the preview, which the market may have left. */
const MIN_NOTIONAL_MARGIN = '1.2';
/** Whether the hedge contract's minimum quantity, at the preview bid, is under MIN_NOTIONAL_MARGIN times its minimum notional. */
function reserveNeeded(leg: { instrument: Instrument; quote: Pick<Quote, 'bid'> }): boolean {
  return cmp(mul(exposure(leg.instrument.minQuantity, leg.instrument), leg.quote.bid), mul(leg.instrument.minNotional, MIN_NOTIONAL_MARGIN)) < 0;
}
/** The smallest quantity on the step (and at least the minimum) worth MIN_NOTIONAL_MARGIN times the minimum notional at a price. */
export function reserveFor(instrument: Pick<Instrument, 'minNotional' | 'minQuantity' | 'quantityStep' | 'contractSize'>, price: string): string {
  const target = mul(instrument.minNotional, MIN_NOTIONAL_MARGIN);
  const stepUnits = units(instrument.quantityStep), csUnits = units(instrument.contractSize), pxUnits = units(price);
  if (stepUnits <= 0n || csUnits <= 0n || pxUnits <= 0n) return instrument.minQuantity;
  const targetUnits = units(target);
  if (targetUnits <= 0n) return instrument.minQuantity;
  const scale = 10n ** 18n;
  // Invert each truncated multiplication separately. A single ceiling of the
  // combined product can leave up to a contract's worth of tiny steps to add.
  const minExposure = (targetUnits * scale + pxUnits - 1n) / pxUnits;
  const perStep = stepUnits * csUnits;
  const steps = (minExposure * scale + perStep - 1n) / perStep;
  const minimum = (units(instrument.minQuantity) + stepUnits - 1n) / stepUnits;
  return fromUnits((steps > minimum ? steps : minimum) * stepUnits);
}
const maskId = (id: string): string => id.length > 4 ? `***${id.slice(-4)}` : '***';
const maxOf = (...values: string[]): string => values.reduce((top, value) => cmp(value, top) > 0 ? value : top);
/**
 * A leg's asked bound rounded inward on the tick (a buy's down, a sell's up), then the tighter of it and the band: a buy is
 * held to the lower, a sell to the higher, so the asked bound can only narrow what may fill.
 */
function tighterBound(band: string, asked: string, side: OrderSide, tick: string): string {
  const unit = units(tick), raw = units(asked);
  const rounded = fromUnits(side === 'buy' ? raw - raw % unit : (raw + unit - 1n) / unit * unit);
  return side === 'buy' ? (cmp(rounded, band) < 0 ? rounded : band) : (cmp(rounded, band) > 0 ? rounded : band);
}
/**
 * A leg's notional at the highest price the plan admits for it: the preview bound, the book's ask or the limit, whichever is
 * highest, so a sell is not undercounted at its lower bound. The market hedge carries no venue-enforced price limit, so its
 * real fill can still cost more than this. A buy leg's own tighter bound (priceBound in the intent) counts it at that lower
 * price, never under the preview ask.
 */
const legNotional = (leg: Pick<PlannedLeg, 'quantity' | 'instrument' | 'priceBound' | 'quote' | 'limitPrice' | 'chaseCeiling'>): string =>
  mul(exposure(leg.quantity, leg.instrument), maxOf(leg.priceBound ?? '0', leg.quote.ask, leg.limitPrice ?? '0', leg.chaseCeiling ?? '0'));
/** Legs are told apart by venue across venues and by contract on one venue. */
const legLabel = (legs: readonly Pick<PlannedLeg, 'venue' | 'symbol'>[], index: number): string => {
  const leg = legs[index]!;
  return legs.length < 2 || legs[0]!.venue === legs[1]!.venue ? `${VENUE_NAMES[leg.venue]} ${leg.symbol}` : VENUE_NAMES[leg.venue];
};
/** Per-job notional limits use the largest single leg. */
export const jobNotional = (legs: readonly PlannedLeg[]): string => maxOf(...legs.map(legNotional));
/** Fill-weighted average price over a leg's orders, truncated at 18 digits; null before any fill. */
const averageOf = (ops: readonly Pick<Operation, 'filledQuantity' | 'averagePrice'>[]): string | null => {
  let weight = 0n, total = 0n;
  for (const op of ops) {
    if (op.averagePrice === null || isZero(op.filledQuantity)) continue;
    weight += units(op.filledQuantity); total += units(op.filledQuantity) * units(op.averagePrice);
  }
  return weight === 0n ? null : fromUnits(total / weight);
};
/** `pa1-` + 24 hex + `-` + leg index, plus `r` + attempt for a later order of the leg (at most three digits: both legs stop at chaseOrderLimit ≤ 999). */
const CLIENT_ORDER_ID_LENGTH = 34;

interface ExecutionLifecycle {
  accountChanged(): void;
  jobFinalized(job: Job): void;
  sendingStopped(): void;
  close(): void;
}

export interface ExecutionAuthority {
  db: Store['db'];
  now(): number;
  acquire(): boolean;
  write<T>(operation: () => T): T;
  assertSendable(): void;
  callVenue<T>(kind: 'read' | 'write', operation: (signal: AbortSignal) => Promise<T>, timeoutMs?: number): Promise<T>;
  event(jobId: string | null, type: string, detail?: Record<string, unknown>): void;
  isWriterLost(error: unknown): boolean;
}

interface LedgerExtension<Pruned, PublicApi> {
  api: PublicApi;
  /** Called inside the initial lease transaction, after recovering order operations and jobs. */
  recover(): void;
  retainedCommandKinds: readonly string[];
  /** Called inside the fenced history prune, after removing events, commands, and previews. */
  prune(cutoff: number, limit: number): Pruned;
  close(): void;
}

export function createExecutorCore<Pruned extends Record<string, number>, PublicApi>(
  { store, connectors, environment = 'simulated', now = Date.now, budgets, notionalLimits, checkExternalConflict }: CoreExecutorOptions,
  policies: {
    pairs: PairExecutionPolicies;
    rebalance: RebalancePolicy;
    records: PairJobRecords;
    requireRebalanceAuthority(venue: Venue, accountKey: string, held?: readonly RebalanceHeldLeg[]): void;
  },
  lifecycle: ExecutionLifecycle,
  openLedgerExtension: (authority: ExecutionAuthority) => LedgerExtension<Pruned, PublicApi>,
) {
  const { pairs, rebalance, records, requireRebalanceAuthority } = policies;
  const { marketOfJob } = records;
  // Caps are optional; a malformed cap stops the start instead of being ignored.
  const limits = notionalLimits ? parseNotionalLimits(notionalLimits) : null;
  // The client order id has three digits for a leg's order index (chaseOrderLimit caps both legs), and the band must stay strictly inside the book.
  if (!Number.isSafeInteger(budgets.hedgeAttempts) || budgets.hedgeAttempts < 1 || budgets.hedgeAttempts > 99) throw new ContractError(500, 'budget', 'hedgeAttempts 须为 1–99');
  if (!Number.isSafeInteger(budgets.chaseOrderLimit) || budgets.chaseOrderLimit < 1 || budgets.chaseOrderLimit > 999) throw new ContractError(500, 'budget', 'chaseOrderLimit 须为 1–999');
  if (!Number.isSafeInteger(budgets.chaseFailureLimit) || budgets.chaseFailureLimit < 1 || budgets.chaseFailureLimit > 99) throw new ContractError(500, 'budget', 'chaseFailureLimit 须为 1–99');
  if (!Number.isSafeInteger(budgets.chaseRepriceMs) || budgets.chaseRepriceMs < 500 || budgets.chaseRepriceMs > 60_000) throw new ContractError(500, 'budget', 'chaseRepriceMs 须为 500–60000');
  if (!Number.isSafeInteger(budgets.maxSlippageBps) || budgets.maxSlippageBps < 1 || budgets.maxSlippageBps > MAX_SLIPPAGE_BPS) throw new ContractError(500, 'budget', `maxSlippageBps 须为 1–${MAX_SLIPPAGE_BPS}`);
  const venues = new Map<Venue, VenueConnector>();
  for (const connector of connectors) {
    // A simulated environment reaches only simulated venues and the mainnet only real ones, so no configuration mistake
    // sends a real order from a test setup or lets a simulated fill stand in for a real account.
    if (connector.capabilities.transport !== (environment === 'mainnet' ? 'live' : 'simulated')) throw new ContractError(500, 'live_transport_refused', environment === 'mainnet' ? '实盘环境只接受真实交易所连接器' : '模拟环境只接受模拟传输');
    if (venues.has(connector.venue)) throw new ContractError(500, 'duplicate_connector', `重复的 ${connector.venue} 连接器`);
    venues.set(connector.venue, connector);
  }
  const db = store.db;
  const owner = randomUUID();
  let generation = 0, held = false, retired = false, closed = false, heldSince = 0;
  let lastLease: { at: number; expiresAt: number; initial: boolean } | null = null;
  let leaseLossDetail: string | null = null;
  /** Operations whose send is running in this process; any other prepared or sending row was interrupted. */
  const inFlight = new Set<string>();

  const connectorFor = (venue: Venue): VenueConnector => venues.get(venue) ?? reject('venue_unavailable', `${VENUE_NAMES[venue]} 连接器不可用`, 503);
  function venueAvailable(venue: Venue): boolean {
    const connector = venues.get(venue);
    return connector !== undefined && connector.available?.() !== false;
  }
  const hasClientOrderId = (venue: Venue): boolean => {
    const connector = venues.get(venue);
    return connector ? connector.capabilities.clientOrderId !== false : venue !== 'variational';
  };
  const chaseConnector = (venue: Venue): ChaseConnector => {
    const connector = connectorFor(venue);
    return supportsChase(connector) ? connector : reject('chase_unsupported', `${VENUE_NAMES[venue]} 连接器不支持原生追价策略`, 409);
  };
  const event = (jobId: string | null, type: string, detail: Record<string, unknown> = {}) =>
    db.prepare('INSERT INTO events(job_id, type, at, json) VALUES (?, ?, ?, ?)').run(jobId, type, now(), JSON.stringify(detail));

  // ---- writer lease and fence --------------------------------------------------
  const readWriter = () => db.prepare('SELECT owner, generation, expires_at FROM writer WHERE id = 1').get() as WriterLeaseRow | undefined;

  function retireLease(reason: string, row: WriterLeaseRow | undefined, at: number): void {
    retired = true;
    if (leaseLossDetail !== null) return;
    const holder = !row ? '变化情况未知' : row.owner === owner ? '未变化' : '已变化';
    let renewal = '无成功记录';
    if (lastLease) renewal = lastLease.initial ? `尚未续租（首次获租 ${leaseTime(lastLease.at)}）` : leaseTime(lastLease.at);
    const localExpiry = lastLease ? leaseTime(lastLease.expiresAt) : '未知';
    const observed = row && row.expires_at !== lastLease?.expiresAt ? `，检测时库内租约到期 ${leaseTime(row.expires_at)}` : '';
    leaseLossDetail = `写入租约已失去（${reason}），持有者${holder}。上次成功续租 ${renewal}，本实例租约到期 ${localExpiry}${observed}，检测时间 ${leaseTime(at)}（北京时间）`;
    lifecycle.sendingStopped();
  }

  function checkHeldLease(row: WriterLeaseRow | undefined, at: number): boolean {
    let reason: string;
    if (!row) reason = '租约记录缺失';
    else if (row.owner !== owner) reason = '其他实例已接管';
    else if (row.generation !== generation) reason = '租约代次已变化';
    else if (row.expires_at <= at) reason = '续租超时';
    else return true;
    retireLease(reason, row, at);
    return false;
  }

  function assertWriter(): void {
    if (closed || retired) throw new WriterLostError('执行器已失去写入权，请重启后核对');
    if (!held) throw new WriterLostError('执行器尚未取得写入租约');
    if (!checkHeldLease(readWriter(), now())) throw new WriterLostError('执行器写入租约已失效或被接管，本实例停止写入');
  }
  const externalQuotaReleases = new Map<string, (() => void)[]>();
  let pendingQuotaReleases: { jobId: string; release: () => void }[] | null = null;
  let pendingPostCommit: (() => void)[] | null = null;
  function runPostCommit(actions: readonly (() => void)[]): void {
    for (const action of actions) {
      try {
        action();
      } catch {
        /* 事务已提交，隔离单条后置回调异常，避免跳过后续配额释放或租约更新 */
      }
    }
  }
  function afterCommit(action: () => void): void {
    if (pendingPostCommit) pendingPostCommit.push(action);
    else runPostCommit([action]);
  }
  function attachExternalQuotaRelease(jobId: string, release: () => void): void {
    const list = externalQuotaReleases.get(jobId) ?? [];
    list.push(release);
    externalQuotaReleases.set(jobId, list);
  }
  function releaseExternalQuota(jobId: string): void {
    const list = externalQuotaReleases.get(jobId);
    if (!list) return;
    externalQuotaReleases.delete(jobId);
    for (const release of list) { try { release(); } catch { /* best effort */ } }
  }
  const write = <T>(operation: () => T): T => {
    const outer = pendingQuotaReleases;
    const outerPost = pendingPostCommit;
    const local: { jobId: string; release: () => void }[] = [];
    const localPost: (() => void)[] = [];
    pendingQuotaReleases = local;
    pendingPostCommit = localPost;
    let committed = false;
    let result!: T;
    try {
      result = store.tx(() => { assertWriter(); return operation(); });
      committed = true;
      if (outer) {
        outer.push(...local);
      } else {
        for (const entry of local) attachExternalQuotaRelease(entry.jobId, entry.release);
      }
      if (outerPost) outerPost.push(...localPost);
    } catch (error) {
      if (!committed) {
        for (const entry of local) { try { entry.release(); } catch { /* best effort */ } }
      }
      throw error;
    } finally {
      pendingQuotaReleases = outer;
      pendingPostCommit = outerPost;
    }
    if (!outerPost) {
      runPostCommit(localPost);
    }
    return result;
  };

  /** Takes or renews the single-writer lease. A lapsed lease is never revived by the same instance. */
  function acquire(): boolean {
    if (closed || retired) return false;
    const outerPost = pendingPostCommit;
    const localPost: (() => void)[] = [];
    pendingPostCommit = localPost;
    let committed = false;
    let lease: { at: number; expiresAt: number; initial: boolean } | null = null;
    try {
      lease = store.tx(() => {
        const row = readWriter();
        const at = now(), expiresAt = at + budgets.leaseTtlMs, initial = !held;
        if (held) {
          if (!checkHeldLease(row, at)) return null;
          db.prepare('UPDATE writer SET expires_at = ? WHERE id = 1').run(expiresAt);
        } else {
          if (row && row.expires_at > at) return null;
          installCommandReceipts(db);
          generation = (row?.generation ?? 0) + 1;
          db.prepare('INSERT INTO writer(id, owner, generation, expires_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, generation = excluded.generation, expires_at = excluded.expires_at')
            .run(owner, generation, expiresAt);
          held = true; heldSince = now();
          recoverAfterTakeover();
        }
        return { at, expiresAt, initial };
      });
      committed = true;
      if (outerPost) outerPost.push(...localPost);
    } finally {
      pendingPostCommit = outerPost;
    }
    if (lease) lastLease = lease; // Only report grants and renewals that actually committed.
    if (committed && !outerPost) {
      runPostCommit(localPost);
    }
    if (!lease) return false;
    return !retired;
  }

  // Locked attention jobs already reconcile every pass. Older writers also allowed
  // handing off an unresolved close. Keep any remaining attempts, or renew an exhausted budget once.
  function recoverBitgetClose(op: Operation): void {
    if (op.venue !== 'bitget' || op.bitgetCloseRecheck || op.releasedAt != null || op.nativeManualAt != null
      || op.identityMismatchAt != null || isStrategy(op) || (op.state !== 'open' && op.state !== 'unknown')
      || op.request?.reduceOnly !== true) return;
    const job = readJob(op.jobId);
    if (job.market !== 'native' || job.status !== 'attention' || job.acknowledgedAt == null || job.action !== 'close'
      || !originalOrder(job, op) || job.legs[op.leg]?.positionMode !== 'one-way'
      || op.request.side !== orderSideOf('close', op.request.positionSide)) return;
    op.bitgetCloseRecheck = true;
    if ((op.ackReconcileChecks ?? 0) >= ACK_RECONCILE_MAX_ATTEMPTS) {
      op.ackReconcileChecks = 0;
      op.ackReconcileAt = null;
      op.ackSettledAt = null;
    }
    saveOp(op);
    event(job.id, 'bitget-close-recheck', { op: op.id });
  }

  /**
   * A new writer cannot know what the previous one did after its last commit.
   * prepared never reached transport; sending may have; jobs keep reconciling
   * but never send anything new (plan 8 step 5).
   */
  function recoverAfterTakeover(): void {
    for (const op of unsettledOps()) {
      recoverBitgetClose(op);
      const recovered = interruptedPlacement(op, 'takeover', hasClientOrderId);
      if (!recovered) continue;
      Object.assign(op, recovered);
      saveOp(op); event(op.jobId, 'operation-recovered', { op: op.id, state: op.state });
    }
    // Older writers persisted a terminal lead before its deviation. Recover it before failing an as-yet unsent peer.
    const pending = unfinishedJobs();
    for (const { id, group } of pending) {
      if (!group) continue;
      const job = readJob(id), ops = opsOf(id);
      const issue = fourLegQuantityIssue(job, ops);
      if (issue) { holdInvalidQuantities(job, issue, '服务恢复时'); continue; }
      const why = shortLeadReason(job, ops.filter(op => op.leg === 0));
      if (why) noteDeviation(job, why);
    }
    // Finishing or halting one job may have changed its peer.
    for (const { id } of pending) {
      const job = readJob(id);
      if (FINAL_JOB.has(job.status)) continue;
      if (job.status === 'accepted' && !opsOf(job.id).length && job.binanceAdjustment?.state !== 'pending') finish(job, 'failed', '服务重启时任务尚未发送，已取消；请重新预览', job.market === 'native' ? 'native_pre_send' : undefined);
      else if (!job.holdNewSends) { job.holdNewSends = true; job.reason = isPair(job) ? '服务恢复：核对已发送委托；首腿不再新发并撤销挂单，已成交部分按落盘进度补发对冲腿' : '服务恢复：核对已发送的调平委托；不再新发并撤销挂单'; saveJob(job); event(job.id, 'job-held', {}); }
    }
    ledgerExtension.recover();
  }

  // ---- persistence -------------------------------------------------------------
  const readJobStmt = db.prepare('SELECT json FROM jobs WHERE id = ?');
  const opsOfJobStmt = db.prepare('SELECT json FROM operations WHERE job_id = ? ORDER BY leg');
  const stopRequestedStmt = db.prepare('SELECT 1 FROM stop_requests WHERE job_id = ?');
  const eventsOfJobStmt = db.prepare('SELECT type, at, json FROM events WHERE job_id = ? ORDER BY seq DESC LIMIT 40');
  const lockOfJobStmt = db.prepare('SELECT 1 FROM locks WHERE job_id = ? LIMIT 1');
  const readJob = (id: string): Job => {
    const row = readJobStmt.get(id) as { json: string } | undefined;
    return row ? JSON.parse(row.json) as Job : reject('job_missing', '执行任务不存在', 404);
  };
  const unfinishedJobs = (): Job[] => (db.prepare('SELECT json FROM jobs WHERE final = 0 ORDER BY created_at, rowid').all() as { json: string }[]).map(row => JSON.parse(row.json) as Job);
  const opsOf = (jobId: string): Operation[] => (opsOfJobStmt.all(jobId) as { json: string }[]).map(row => JSON.parse(row.json) as Operation);
  const unsettledOps = (): Operation[] => (db.prepare('SELECT json FROM operations WHERE settled = 0 ORDER BY rowid').all() as { json: string }[]).map(row => JSON.parse(row.json) as Operation);
  const readOp = (id: string): Operation => JSON.parse((db.prepare('SELECT json FROM operations WHERE id = ?').get(id) as { json: string }).json) as Operation;
  function saveJob(job: Job): void {
    db.prepare('UPDATE jobs SET status = ?, final = ?, version = version + 1, updated_at = ?, json = ? WHERE id = ?').run(job.status, FINAL_JOB.has(job.status) ? 1 : 0, now(), JSON.stringify(job), job.id);
    if (FINAL_JOB.has(job.status)) {
      const snapshot = { ...job };
      afterCommit(() => lifecycle.jobFinalized(snapshot));
    }
  }
  function saveOp(op: Operation): void {
    db.prepare('UPDATE operations SET state = ?, settled = ?, version = version + 1, json = ? WHERE id = ?').run(op.state, SETTLED.has(op.state) ? 1 : 0, JSON.stringify(op), op.id);
  }
  const stopRequested = (jobId: string): boolean => !!stopRequestedStmt.get(jobId);
  function finish(job: Job, status: JobStatus, reason: string | null, endCode?: Job['endCode']): void {
    // An unresolved hedge can go to attention before the ordinary lead/hedge progression in this pass.
    if (status === 'attention' && job.group && !job.fourLegQuantityIssue && job.legs[0].orderType === 'local-chase') {
      const ops = opsOf(job.id), issue = fourLegQuantityIssue(job, ops);
      if (issue) { job.fourLegQuantityIssue = issue; reason = `${issue}，保留合约锁，需人工核对`; }
      else {
        const leads = ops.filter(op => op.leg === 0).sort((a, b) => attemptOf(a) - attemptOf(b));
        if (leads.length && leads.every(op => SETTLED.has(op.state))) rememberLeadSkip(job, nextLead(job, leads).skipped);
      }
    }
    job.status = status; job.reason = reason;
    if (endCode) job.endCode = endCode;
    saveJob(job);
    // An unhedged or unverified exposure must not let a new job trade the same symbol on that account.
    if (status !== 'attention') {
      db.prepare('DELETE FROM locks WHERE job_id = ?').run(job.id);
      const id = job.id;
      afterCommit(() => releaseExternalQuota(id));
    }
    event(job.id, 'job-finished', { status, reason });
    if (job.group && isPair(job)) {
      const venue = VENUE_NAMES[job.legs[0].venue];
      if (status !== 'completed') haltPeer(job, `${venue} 任务${STATUS_TEXT[status]}${reason ? `：${reason.slice(0, 120)}` : ''}`);
      else if (!job.peerHalt && !job.leadDeviation) {
        const lead = job.legs[0], leads = legOps(job.id, 0);
        const filled = add('0', ...leads.map(item => item.filledQuantity)), skipped = skippedOf(job);
        // An IOC or native chase sends a whole batch once. Its accepted order already has its own one-step deviation check;
        // only a refused or never-submitted batch remains to account for here. Local reposts may cover the same quantity.
        const accounted = lead.orderType === 'market' || lead.orderType === 'chase'
          ? add('0', ...leads.filter(item => item.state === 'filled' || item.state === 'canceled').map(item => item.request.quantity))
          : add(filled, skipped);
        const unsent = sub(lead.quantity, accounted);
        if (cmp(unsent, '0') > 0) noteDeviation(job, `${venue} 首腿提前结束：计划 ${lead.quantity}，成交 ${filled}${isZero(skipped) ? '' : `，按设计跳过 ${skipped}`}，未发 ${unsent}`);
      }
      checkGroupFills(job);
    }
  }
  const STATUS_TEXT: Record<JobStatus, string> = { accepted: '已受理', running: '执行中', completed: '已完成', failed: '失败', stopped: '已停止', attention: '需人工处理' };
  /**
   * The other job of a four-leg group, once this one ended without completing or its lead deviated from the plan: no new lead
   * goes out there, a resting lead is withdrawn and its fills are still hedged (docs/oil.md 11.3). A job already over, already
   * told to stop, or whose own deviation stopped it (and so caused this) is left alone.
   */
  function haltPeer(job: Job, why: string, detail: Record<string, unknown> = {}): void {
    const peer = readJob((job.group as JobGroup).peer);
    if (FINAL_JOB.has(peer.status) || peer.peerHalt || peer.leadDeviation || stopRequested(peer.id)) return;
    peer.peerHalt = why;
    peer.reason = '四腿另一交易所任务未完成或已停止：不再发送新的首腿，撤销首腿挂单，已成交部分照常对冲';
    saveJob(peer);
    event(peer.id, 'four-leg-halted', { by: job.id, reason: why, ...detail });
  }
  /** What a local-chase lead of a four-leg job skipped by design, all batches together (leadSkipped). */
  const skippedOf = (job: Job): string => add('0', ...Object.values(job.leadSkipped ?? {}));
  /** A terminal accepted lead that fell short by at least a whole order step. Local reposts account for their own batch. */
  function shortLeadReason(job: Job, leads: readonly Operation[]): string | null {
    if (!job.group || job.fourLegQuantityIssue || job.peerHalt || job.leadDeviation || job.legs[0].orderType === 'local-chase') return null;
    const short = leads.find(item => (item.state === 'filled' || item.state === 'canceled') && cmp(sub(item.request.quantity, item.filledQuantity), job.legs[0].instrument.quantityStep) >= 0);
    return short ? `${VENUE_NAMES[job.legs[0].venue]} 第 ${(short.batch ?? 0) + 1} 批首腿发出 ${short.request.quantity}，成交 ${short.filledQuantity}` : null;
  }
  /** Called inside the transaction applying the order/strategy report, before the scheduler can send the peer's lead. */
  function noteReportedShortLead(op: Operation): void {
    if (op.leg !== 0 || (op.state !== 'filled' && op.state !== 'canceled') || op.filledQuantity === op.request.quantity) return;
    const job = readJob(op.jobId), why = shortLeadReason(job, [op]);
    if (why) noteDeviation(job, why);
  }
  /** The first deviation of a four-leg job's lead from its plan: recorded once, and the other job is halted (docs/oil.md 11.3). */
  function noteDeviation(job: Job, why: string): void {
    const current = readJob(job.id);
    if (!current.group || current.leadDeviation) return;
    current.leadDeviation = why;
    saveJob(current);
    event(current.id, 'four-leg-deviation', { reason: why });
    haltPeer(current, why);
  }
  /** Only a decimal parse/range failure is recoverable here. Store and programming errors still propagate. */
  function historicalDecimal<T>(read: () => T, invalid: T): T {
    try { return read(); } catch (error) { if (error instanceof DecimalError) return invalid; throw error; }
  }
  const storedUnits = (value: string): bigint | null => historicalDecimal(() => units(value), null);
  /** Tie a stored operation to the job and the original customer order id before trusting its fill or touching a live order. */
  function originalOrder(job: Job, op: Operation): boolean {
    const leg = job.legs[op.leg], request = op.request, attempt = attemptOf(op);
    return !!leg && !!request && Number.isSafeInteger(attempt) && attempt >= 0 && op.jobId === job.id && op.venue === leg.venue
      && op.clientOrderId === clientOrderIdFor(job, op.leg, attempt) && request.clientOrderId === op.clientOrderId && request.symbol === leg.symbol
      && request.side === leg.orderSide && request.positionSide === leg.side && request.reduceOnly === leg.reduceOnly
      && isStrategy(op) === (request.type === 'chase');
  }
  /** The connector validates this bound on the wire. A persisted cumulative fill is only usable against that same order. */
  function boundedFill(op: Operation): bigint | null {
    const requested = storedUnits(op.request?.quantity), filled = storedUnits(op.filledQuantity);
    if (requested === null || requested <= 0n || filled === null || filled < 0n || filled > requested) return null;
    if (filled > 0n && ['prepared', 'sending', 'not-sent', 'not-created', 'rejected'].includes(op.state)) return null;
    return filled;
  }
  function fourLegAmounts(job: PairJob, leg: PlannedLeg, ops: readonly Operation[]): { filled: string; issue: string | null } {
    const name = leg.index === 0 ? '首腿' : '对冲腿';
    const plan = storedUnits(leg.quantity), step = storedUnits(leg.instrument?.quantityStep);
    let issue = plan === null || plan <= 0n || step === null || step <= 0n || plan % step !== 0n ? `${name}计划数量或数量步长无效` : null;
    const counts = leg.index === 0 && job.batches != null ? job.batches : [leg.quantity];
    const parts = Array.isArray(counts) ? counts.map(storedUnits) : [];
    if (!parts.length || parts.some(q => q === null || q <= 0n || (step !== null && step > 0n && q % step !== 0n))
      || parts.reduce<bigint>((total, q) => total + (q ?? 0n), 0n) !== plan) issue ??= `${name}批次计划数量无效`;
    const perBatch = parts.map(() => 0n);
    let total = 0n;
    for (const op of ops) {
      if (op.leg !== leg.index) continue;
      const fill = boundedFill(op), batch = leg.index === 0 ? op.batch ?? 0 : 0;
      if (!originalOrder(job, op) || fill === null || !Number.isSafeInteger(batch) || batch < 0 || batch >= parts.length) {
        return { filled: '无效', issue: `${name}第 ${attemptOf(op) + 1} 笔委托身份或成交数量无效（本地委托 ${op.id}）` };
      }
      total += fill;
      perBatch[batch] += fill;
      // Reposts can each request the remainder. Only actual fills count against the plan.
      const batchPlan = parts[batch];
      if ((plan !== null && plan > 0n && total > plan) || (batchPlan !== null && batchPlan > 0n && perBatch[batch] > batchPlan)) {
        return { filled: '无效', issue: `${name}累计成交超过计划数量` };
      }
    }
    const filled = historicalDecimal(() => fromUnits(total), '无效');
    return { filled, issue: issue ?? (filled === '无效' ? `${name}累计成交数量无效` : null) };
  }
  function fourLegQuantityIssue(job: Job, ops: readonly Operation[]): string | null {
    if (!job.group || !isPair(job)) return null;
    if (ops.some(op => op.leg !== 0 && op.leg !== 1)) return '委托的交易腿编号无效';
    const [lead, hedge] = job.legs.map(leg => fourLegAmounts(job, leg, ops));
    if (lead.issue || hedge.issue) return lead.issue ?? hedge.issue;
    if (job.leadSkipped != null && (typeof job.leadSkipped !== 'object' || Object.values(job.leadSkipped).some(value => {
      const amount = storedUnits(value);
      return amount === null || amount < 0n;
    }))) return '首腿已登记的跳过数量无效';
    if (cmp(hedge.filled, hedgeQuantityFor(job, lead.filled)) > 0) return '对冲腿已记成交超过首腿实际成交对应的对冲数量';
    return null;
  }
  function holdInvalidQuantities(job: Job, issue: string, when: string): void {
    job.fourLegQuantityIssue = issue;
    finish(job, 'attention', `${when}${issue}，保留合约锁，需人工核对`);
  }
  /** The alert and job view read the same quantities. A damaged historical field cannot abort the healthy peer's settlement. */
  function fillLegs(job: PairJob, ops = opsOf(job.id)): (FillLeg & { filledBarrels: string; plannedBarrels: string })[] {
    const skipTotal = Object.values(job.leadSkipped ?? {}).reduce((sum, value) => {
      const quantity = storedUnits(value);
      return sum + (quantity !== null && quantity > 0n ? quantity : 0n);
    }, 0n);
    const skipped = historicalDecimal(() => fromUnits(skipTotal), '0');
    const hedgeSkipped = historicalDecimal(() => hedgeSkippedQuantity(skipped, job.legs[0].quantity, job.legs[1].quantity), '0');
    return job.legs.map(leg => {
      const { filled } = fourLegAmounts(job, leg, ops);
      const planned = typeof leg.quantity === 'string' ? leg.quantity : '无效';
      const barrels = (value: string) => historicalDecimal(() => mul(value, leg.instrument?.contractSize), '无效');
      const filledBarrels = barrels(filled), plannedBarrels = barrels(planned);
      return { venue: VENUE_NAMES[leg.venue], symbol: leg.symbol, filled, planned, filledBarrels, plannedBarrels, step: leg.instrument?.quantityStep ?? '0', skipped: leg.index === 0 ? skipped : hedgeSkipped,
        shown: pairs[marketOfJob(job)].exposure?.reportBarrels ? `${filledBarrels} / ${plannedBarrels} 桶` : `${filled} / ${planned}` };
    });
  }
  /**
   * Once both jobs of a group are over, fills that differ between the venues are recorded for Feishu (four-leg-fill.ts). A job
   * needing a person may still have orders being reconciled, so the alert says the fills are as of the end.
   */
  function checkGroupFills(job: PairJob): void {
    const group = job.group as JobGroup;
    const peer = readJob(group.peer);
    if (!FINAL_JOB.has(peer.status) || !isPair(peer)) return;
    const [first, second] = group.index === 0 ? [job, peer] : [peer, job];
    const gaps = fillGaps(fillLegs(first), fillLegs(second));
    if (gaps.length) event(job.id, 'four-leg-unbalanced', { group: group.id, peer: group.peer, details: gaps.map(fillGapText), attention: job.status === 'attention' || peer.status === 'attention' });
  }
  /**
   * Before a group's first lead goes out, the other venue's job is checked too (L100): if its lead could not go out now, this
   * one waits, so one venue does not open alone. The text says why, or null when the other job is already past this point.
   */
  function acceptedLead(op: Operation): boolean {
    const filled = boundedFill(op);
    return filled !== null && op.identityMismatchAt == null && (filled > 0n || op.verifiedWorking === true);
  }
  async function peerFirstLeadEvidence(job: PairJob): Promise<SendEvidence | string> {
    if (!job.group || legOps(job.id, 0).some(acceptedLead)) return { books: [] };
    const peer = readJob(job.group.peer);
    if (!isPair(peer)) return '四腿任务的另一组身份无效';
    const leads = legOps(peer.id, 0);
    if (leads.some(acceptedLead)) return { books: [] };
    if (leads.length || FINAL_JOB.has(peer.status) || peer.peerHalt || peer.holdNewSends || stopRequested(peer.id)) {
      return `${VENUE_NAMES[peer.legs[0].venue]} 首腿尚无已受理的有效委托或成交`;
    }
    try { return await guardLead(peer); }
    catch (error) {
      if (error instanceof WriterLostError) throw error;
      return `${VENUE_NAMES[peer.legs[0].venue]}：${error instanceof Error ? error.message.slice(0, 160) : '发送前检查失败'}`;
    }
  }

  /** Applies to a repost too when the venue has never accepted a lead of this group. */
  async function groupLeadEvidence(job: PairJob, leadQuantity?: string): Promise<SendEvidence> {
    const [lead, peer] = await Promise.all([guardLead(job, leadQuantity), peerFirstLeadEvidence(job)]);
    if (typeof peer === 'string') return reject('four_leg_peer', `四腿另一交易所首腿暂不能发送（${peer}），本所首腿等待`, 409);
    return {
      ...lead, books: [...lead.books, ...peer.books],
      accountsValidUntil: Math.min(lead.accountsValidUntil ?? Infinity, peer.accountsValidUntil ?? Infinity),
    };
  }

  // ---- accounts ----------------------------------------------------------------
  interface AccountRow { account_key: string; venue: Venue; environment: Environment; account_id: string; account_mode: string; credential_version: number }
  const accountFor = (venue: Venue): AccountRow | undefined => db.prepare('SELECT * FROM accounts WHERE venue = ? AND environment = ?').get(venue, environment) as AccountRow | undefined;
  const bindingOf = (row: AccountRow): AccountBinding => ({ venue: row.venue, environment: row.environment, accountId: row.account_id, accountMode: row.account_mode, credentialVersion: row.credential_version });
  const lockedBy = (key: string): boolean => nativeAdlClaims(db).some(claim => claim.accountKey === key) || !!db.prepare('SELECT 1 FROM locks WHERE substr(resource, 1, ?) = ? LIMIT 1').get(key.length + 1, `${key}:`);
  const activeRuleUsesAccount = (venue: Venue, key: string): boolean => {
    const hasRules = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'").get();
    if (!hasRules) return false;
    const rows = db.prepare('SELECT json FROM native_spread_rules WHERE ended = 0').all() as { json?: unknown }[];
    for (const row of rows) {
      if (typeof row.json !== 'string') return true;
      try {
        const parsed = JSON.parse(row.json) as {
          ticket?: { longVenue?: unknown; shortVenue?: unknown };
          pair?: { longVenue?: unknown; shortVenue?: unknown };
          principals?: readonly { accountKey?: unknown }[];
        };
        if (Array.isArray(parsed.principals) && parsed.principals.some(p => p?.accountKey === key)) return true;
        const src = parsed.ticket ?? parsed.pair;
        if (!src || src.longVenue === venue || src.shortVenue === venue) return true;
      } catch {
        return true;
      }
    }
    return false;
  };

  /** Binds a verified principal. Rotation keeps the account key; changing principal/mode needs no unfinished job or active rule on the old one. */
  function registerAccount(input: unknown): { accountKey: string; credentialVersion: number } {
    const binding = parseBinding(input);
    if (binding.environment !== environment) reject('environment', '账户环境与执行器环境不一致', 409);
    return write(() => {
      const current = accountFor(binding.venue), key = accountKey(binding);
      if (current && current.account_id === binding.accountId) {
        if (binding.credentialVersion < current.credential_version) reject('credential_version', '凭据版本不能回退', 409);
        if (binding.credentialVersion === current.credential_version && binding.accountMode === current.account_mode) return { accountKey: key, credentialVersion: binding.credentialVersion };
      }
      if (current && lockedBy(current.account_key)) reject('account_busy', '该账户有未结束任务，先完成核对再更换连接', 409);
      if (current && (current.account_id !== binding.accountId || current.account_mode !== binding.accountMode) && activeRuleUsesAccount(binding.venue, current.account_key)) {
        reject('account_busy', '该账户仍有未结束的原生跨所规则，先平仓并停止规则再更换账号或账户模式', 409);
      }
      if (current && current.account_key !== key) db.prepare('DELETE FROM accounts WHERE account_key = ?').run(current.account_key);
      db.prepare(`INSERT INTO accounts(account_key, venue, environment, account_id, account_mode, credential_version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_key) DO UPDATE SET account_mode = excluded.account_mode, credential_version = excluded.credential_version, updated_at = excluded.updated_at`)
        .run(key, binding.venue, binding.environment, binding.accountId, binding.accountMode, binding.credentialVersion, now());
      event(null, 'account-bound', { accountKey: key, credentialVersion: binding.credentialVersion });
      afterCommit(() => lifecycle.accountChanged());
      return { accountKey: key, credentialVersion: binding.credentialVersion };
    });
  }

  /** Removes a dynamic venue binding when no open lock or active native_spread_rules holds it (e.g. Var session removed, L205/L207). */
  function unregisterAccount(venue: Venue): boolean {
    return write(() => {
      const current = accountFor(venue);
      if (!current) return true;
      if (lockedBy(current.account_key) || activeRuleUsesAccount(venue, current.account_key)) return false;
      db.prepare('DELETE FROM accounts WHERE account_key = ?').run(current.account_key);
      event(null, 'account-removed', { accountKey: current.account_key });
      afterCommit(() => lifecycle.accountChanged());
      return true;
    });
  }

  // ---- venue calls -------------------------------------------------------------
  async function callVenue<T>(kind: 'read' | 'write', operation: (signal: AbortSignal) => Promise<T>, timeoutMs = budgets.callTimeoutMs, parentSignal?: AbortSignal): Promise<T> {
    parentSignal?.throwIfAborted();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortWithParent: (() => void) | undefined;
    const deadline = new Promise<never>((_resolve, fail) => {
      if (parentSignal) {
        abortWithParent = () => { fail(parentSignal.reason); controller.abort(parentSignal.reason); };
        parentSignal.addEventListener('abort', abortWithParent, { once: true });
      }
      timer = setTimeout(() => { fail(new VenueError(kind === 'write' ? 'uncertain' : 'read-failed', `交易所调用超过 ${timeoutMs} 毫秒`)); controller.abort(); }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });
    try { return await Promise.race([operation(controller.signal), deadline]); }
    finally {
      clearTimeout(timer);
      if (abortWithParent) parentSignal?.removeEventListener('abort', abortWithParent);
    }
  }
  // Auxiliary writers may reconcile during a drain, but their transport fence prevents new sends.
  let draining = false;
  const assertSendable = (): void => { assertWriter(); if (draining) throw new Error('服务正在停止，不再发出新的请求'); };
  const ledgerExtension = openLedgerExtension({
    db, now, acquire, write, assertSendable, callVenue, event,
    isWriterLost: error => error instanceof WriterLostError,
  });
  const readFailure = (error: unknown): never => {
    if (error instanceof ContractError) throw error;
    throw new ContractError(502, 'venue_read_failed', `交易所读取失败：${error instanceof Error ? error.message.slice(0, 160) : '未知错误'}`);
  };
  function checkBook(quote: Quote, at: number, maxAge: number): void {
    checkQuoteFresh(quote, at, maxAge, budgets.futureToleranceMs);
    if (pairs.native.orders?.ownsQuote?.(quote)) return pairs.native.orders.verifyQuote!(quote);
    if (connectorFor(quote.venue).quoteCurrent?.(quote) === false) reject('quote_incomplete', '行情连接已切换，请等待新盘口', 409);
  }
  async function readQuote(venue: Venue, symbol: string, quantity?: string, parentSignal?: AbortSignal): Promise<Quote> {
    try { return parseQuote(await callVenue('read', signal => connectorFor(venue).quote(symbol, { signal, ...(quantity !== undefined ? { quantity } : {}) }), undefined, parentSignal), venue, symbol); } catch (error) { return readFailure(error); }
  }
  async function readExecutionQuote(venue: Venue, symbol: string, quantity: string | undefined, parentSignal: AbortSignal | undefined, pair: readonly Venue[]): Promise<Quote> {
    const read = pairs.native.orders?.executionQuote;
    if (!read || !pair.includes('binance') || !pair.includes('bybit')) return readQuote(venue, symbol, quantity, parentSignal);
    try {
      const book = await callVenue('read', signal => read(venue, symbol, signal), undefined, parentSignal);
      if (book.venue !== venue || book.symbol !== symbol || !pairs.native.orders?.ownsQuote?.(book)) reject('quote_identity', '执行深度身份不一致', 409);
      return book;
    } catch (error) { return readFailure(error); }
  }
  function checkPairBooks(books: readonly [Quote, Quote]): { at: number; validUntil: number } {
    assertWriter();
    const at = now();
    for (const quote of books) checkBook(quote, at, budgets.sendQuoteMaxAgeMs);
    if (!sameQuoteWindow(books, budgets.pairQuoteWindowMs)) reject('quote_window', `两腿盘口不在同一时间窗${quoteWindowDetail(books)}`, 409);
    const oldest = Math.min(...books.map(quote => Math.min(quote.sourceTime ?? quote.receivedAt, quote.receivedAt)));
    // checkQuoteFresh accepts the last whole millisecond; rule deadlines are exclusive.
    return { at, validUntil: oldest + Math.floor(budgets.sendQuoteMaxAgeMs) + 1 };
  }
  async function readVariationalQuote<T extends { venue: Venue }>(item: T, read: (request: T) => Promise<Quote>): Promise<Quote | null> {
    return item.venue === 'variational' ? read(item) : null;
  }

  /**
   * If unrelated reads delayed an early RFQ, sample it once more before sampling the CEX books. The early RFQ is kept only
   * while its oldest timestamp is within half the pair window, leaving the other half for the CEX read that follows it.
   */
  async function readPairQuotes<T extends { venue: Venue; symbol: string; quantity?: string | null }>(
    requests: readonly T[], read: (request: T) => Promise<Quote> = item => readQuote(item.venue, item.symbol, item.quantity ?? undefined),
    initial: readonly (Quote | null)[] = [],
  ): Promise<Quote[]> {
    if (!requests.some(item => item.venue === 'variational')) return Promise.all(requests.map(read));
    const at = now();
    const varQuotes = await Promise.all(requests.map((item, index) => {
      if (item.venue !== 'variational') return null;
      const early = initial[index];
      const age = early ? at - Math.min(early.sourceTime ?? early.receivedAt, early.receivedAt) : Infinity;
      return early && age >= 0 && age <= budgets.pairQuoteWindowMs / 2 ? early : read(item);
    }));
    return Promise.all(requests.map((item, index) => varQuotes[index] ?? read(item)));
  }
  async function readAccount(binding: AccountBinding, symbol: string, parentSignal?: AbortSignal, refreshMode = false): Promise<AccountSnapshot> {
    let snapshot: AccountSnapshot;
    try { snapshot = parseAccountSnapshot(await callVenue('read', signal => connectorFor(binding.venue).account(binding, [symbol], { signal, refreshMode }), undefined, parentSignal), binding.venue); } catch (error) { return readFailure(error); }
    if (snapshot.accountId !== binding.accountId) reject('account_identity', `${VENUE_NAMES[binding.venue]} 账户真实身份与绑定不一致`, 409);
    return snapshot;
  }
  async function readPairAccount(binding: AccountBinding, symbol: string, signal?: AbortSignal, refreshMode = false): Promise<AccountSnapshot> {
    const startedAt = now();
    const snapshot = await readAccount(binding, symbol, signal, refreshMode);
    if (snapshot.receivedAt > now() + budgets.futureToleranceMs) reject('venue_read_failed', `${VENUE_NAMES[binding.venue]} 账户快照时间超出容差，未使用`, 409);
    // A connector may combine several requests and report when the last one finished.
    return { ...snapshot, receivedAt: Math.min(startedAt, snapshot.receivedAt) };
  }
  async function readNativePositions(binding: AccountBinding, parentSignal?: AbortSignal) {
    const venue = connectorFor(binding.venue), startedAt = now();
    if (!venue.nativePositions) return reject('native_unavailable', '无法读取账户的全部原生持仓', 409);
    try {
      const snapshot = await callVenue('read', signal => venue.nativePositions!(binding, { signal }), undefined, parentSignal);
      if (snapshot.venue !== binding.venue || snapshot.accountId !== binding.accountId) {
        reject('account_identity', `${VENUE_NAMES[binding.venue]} 原生持仓账户与绑定不一致`, 409);
      }
      if (!Array.isArray(snapshot.positions) || !Number.isFinite(snapshot.receivedAt) || snapshot.receivedAt > now() + budgets.futureToleranceMs) {
        reject('venue_read_failed', '原生持仓快照数据或时间异常', 409);
      }
      return { ...snapshot, receivedAt: Math.min(startedAt, snapshot.receivedAt) };
    } catch (error) { return readFailure(error); }
  }
  function accountSnapshotFresh(snapshot: AccountSnapshot, at: number, maxAgeMs: number): boolean {
    const age = at - snapshot.receivedAt;
    return age >= -budgets.futureToleranceMs && age <= maxAgeMs;
  }
  function checkAccountFresh(snapshot: AccountSnapshot, at: number, maxAgeMs: number): void {
    if (!accountSnapshotFresh(snapshot, at, maxAgeMs)) reject('venue_read_failed', `${VENUE_NAMES[snapshot.venue]} 账户快照已失去时效，未使用`, 409);
  }
  /** A flat snapshot from before the final lookup, or for another position mode, cannot corroborate absence. */
  function checkAbsenceSnapshot(leg: PlannedLeg, snapshot: AccountSnapshot, afterLookup: number): void {
    bindingStillValid(leg);
    checkAccountFresh(snapshot, now(), budgets.sendQuoteMaxAgeMs);
    if (snapshot.receivedAt < afterLookup) reject('venue_read_failed', '账户快照早于原单核对，不能确认未创建', 409);
    if (snapshot.positionModes[leg.symbol] !== leg.positionMode) reject('position_mode', '当前持仓模式缺失或与原委托不一致，不能确认未创建', 409);
  }
  async function readInstrument(venue: Venue, symbol: string, parentSignal?: AbortSignal, refresh = false): Promise<Instrument> {
    try {
      return parseInstrument(await callVenue('read', signal => connectorFor(venue).instrument(symbol, {
        signal, ...(refresh ? { refresh: true } : {}),
      }), undefined, parentSignal), venue, symbol);
    } catch (error) { return readFailure(error); }
  }

  // ---- preview -----------------------------------------------------------------
  function checkLegAccount(leg: Pick<PlannedLeg, 'venue' | 'symbol' | 'side' | 'quantity' | 'nativeIncrease'>, snapshot: AccountSnapshot, action: Action, own: readonly Operation[] = []): { baseline: string; positionMode: 'one-way' | 'hedge' } {
    const name = `${VENUE_NAMES[leg.venue]} ${leg.symbol}`;
    const positionMode = snapshot.positionModes[leg.symbol] ?? reject('position_mode', `${name} 持仓模式无法确认，禁止下单`, 409);
    const baseline = positionOf(snapshot, leg.symbol, leg.side);
    if (action === 'close' && cmp(leg.quantity, baseline) > 0) reject('close_exceeds_position', `${name} 可平数量不足（持仓 ${baseline}）`, 409);
    const opposite = positionOf(snapshot, leg.symbol, leg.side === 'long' ? 'short' : 'long');
    if (action === 'open' && leg.nativeIncrease && cmp(opposite, '0') > 0) reject('native_increase_changed', name + ' 出现反向仓位，请重新核对配对', 409);
    if (action === 'open' && positionMode === 'one-way' && cmp(opposite, '0') > 0) reject('implicit_reduce', `${name} 单向模式已有反向仓位，开仓会变成隐式减仓`, 409);
    if (snapshot.openOrders.length > 0) {
      const needClientId = hasClientOrderId(leg.venue);
      let ownPairs: Set<string> | null = null;
      let ownRemoteIds: Set<string> | null = null;
      let ownVarOps: Operation[] | null = null;
      for (const op of own) {
        if (op.venue !== leg.venue || op.request?.symbol !== leg.symbol || op.identityMismatchAt != null) continue;
        // A supposedly finished Bitget maker still in the live list contradicts the receipt. Never repost over it.
        if (op.venue === 'bitget' && SETTLED.has(op.state)) continue;
        if (op.venue === 'variational' && op.varOrderIdentity) {
          (ownVarOps ??= []).push(op);
          continue;
        }
        if (needClientId) {
          (ownPairs ??= new Set()).add(`${op.remoteId ?? ''}\0${op.clientOrderId}`);
        } else if (op.remoteId !== null) {
          (ownRemoteIds ??= new Set()).add(op.remoteId);
        }
      }
      for (const order of snapshot.openOrders) {
        if (order.symbol !== leg.symbol) continue;
        let known = false;
        if (leg.venue === 'variational' && (order.varOrderIdentity || ownVarOps)) {
          known = !!order.varOrderIdentity && !!ownVarOps && ownVarOps.some(op => sameVarOrder(op.varOrderIdentity!, order.varOrderIdentity!));
        } else if (needClientId) {
          known = ownPairs !== null && ownPairs.has(`${order.remoteId ?? ''}\0${order.clientOrderId}`);
        } else {
          known = order.remoteId !== null && ownRemoteIds !== null && ownRemoteIds.has(order.remoteId);
        }
        if (!known) reject('external_orders', `${name} 存在本任务之外的活动委托`, 409);
      }
    }
    return { baseline, positionMode };
  }
  function checkQuantity(leg: Pick<PlannedLeg, 'venue' | 'symbol' | 'quantity' | 'orderType' | 'limitPrice'> & { index?: 0 | 1 }, instrument: Instrument, quote: Pick<Quote, 'bid'>, action: Action): void {
    const name = `${VENUE_NAMES[leg.venue]} ${leg.symbol}`;
    // A chasing hedge may end with the rest at market, so it fits the market limit too.
    const maximum = leg.orderType === 'market' || (leg.index === 1 && leg.orderType === 'local-chase') ? (cmp(instrument.maxMarketQuantity, instrument.maxQuantity) < 0 ? instrument.maxMarketQuantity : instrument.maxQuantity) : instrument.maxQuantity;
    if (!isMultiple(leg.quantity, instrument.quantityStep)) reject('quantity_step', `${name} 数量须为 ${instrument.quantityStep} 的整数倍`);
    if (cmp(leg.quantity, instrument.minQuantity) < 0 || cmp(leg.quantity, maximum) > 0) reject('quantity_range', `${name} 数量须在 ${instrument.minQuantity} 至 ${maximum} 之间`);
    if (leg.limitPrice !== null && !isMultiple(leg.limitPrice, instrument.tickSize)) reject('price_step', `${name} 限价须为 ${instrument.tickSize} 的整数倍`);
    if (action === 'open' && cmp(mul(mul(leg.quantity, quote.bid), instrument.contractSize), instrument.minNotional) < 0) reject('min_notional', `${name} 名义金额低于 ${instrument.minNotional} USDT`);
  }

  /**
   * Notional of every opening job accepted so far, priced like at its preview. A job counts from its confirm on and is never
   * given back by fills, cancels or a close; only a job that ended without any order leaving this process (every operation
   * not-sent, or none) is left out. Jobs are never pruned, so the sum survives restarts and cap changes.
   */
  let notionalCache: { key: string; value: string } | null = null;
  const dbStateKey = (): string => `${(db.prepare('SELECT total_changes() AS n').get() as { n: number }).n}:${(db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version}`;
  function openNotionalUsed(): string {
    // The page reads this every two seconds and it parses every opening job ever made. Outside a transaction the sum can
    // only change with a committed write, by this connection (total_changes) or another (data_version), so it is reused
    // until either moves. Inside a transaction (a confirm) it is always computed afresh, as that one may still roll back.
    const key = db.isTransaction ? null : dbStateKey();
    if (key !== null && notionalCache?.key === key) return notionalCache.value;
    const rows = db.prepare(`SELECT json FROM jobs WHERE json_extract(json, '$.action') = 'open'
      AND NOT (final = 1 AND NOT EXISTS (SELECT 1 FROM operations WHERE operations.job_id = jobs.id AND operations.state <> 'not-sent'))`).all() as { json: string }[];
    const value = add('0', ...rows.map(row => jobNotional((JSON.parse(row.json) as Job).legs)));
    if (key !== null) notionalCache = { key, value };
    return value;
  }
  /** Closing jobs only meet the per-job cap: the running total bounds new exposure, and closing must stay possible. */
  function checkNotional(notional: string, action: Action): void {
    if (!limits) return;
    if (cmp(notional, limits.perJob) > 0) reject('notional_job_cap', `本任务名义金额 ${notional} USDT 超过单笔上限 ${limits.perJob} USDT`, 409);
    if (action !== 'open') return;
    const used = openNotionalUsed();
    if (cmp(add(used, notional), limits.totalOpen) > 0) reject('notional_total_cap', `累计开仓名义金额已用 ${used} USDT，加上本任务 ${notional} USDT 超过累计上限 ${limits.totalOpen} USDT`, 409);
  }
  /** The caps with what is used; null without caps. */
  const notionalView = () => limits ? { perJob: limits.perJob, totalOpen: limits.totalOpen, openUsed: openNotionalUsed() } : null;

  async function preview(input: unknown, session: string): Promise<PairPreview | RebalancePreview> {
    if (typeof session !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(session)) reject('session', '会话无效', 401);
    const intent = parseIntent(input);
    assertWriter();
    if (intent.preset === 'rebalance') return previewRebalance(intent, session);
    const { plan } = await planPair(intent);
    return storePreview(plan, session);
  }
  /** A same-exchange or cross-exchange plan from the books, rules and accounts just read; stored by the caller. */
  async function planPair(intent: PairIntent, onQuoteRead?: () => void, signal?: AbortSignal): Promise<PairPlan> {
    const accounts = intent.legs.map(leg => accountFor(leg.venue) ?? reject('account_missing', `${VENUE_NAMES[leg.venue]} 尚未绑定已核验的账户`, 409));
    for (const leg of intent.legs) {
      const cap = connectorFor(leg.venue).capabilities;
      if (cap.clientOrderId !== false && cap.maxClientOrderIdLength < CLIENT_ORDER_ID_LENGTH) reject('client_order_id', `${VENUE_NAMES[leg.venue]} 客户订单号长度上限不足`, 409);
    }
    for (const leg of intent.legs) if (leg.orderType === 'chase') chaseConnector(leg.venue);
    for (const leg of intent.legs) if (leg.orderType === 'local-chase' && connectorFor(leg.venue).capabilities.postOnly !== true) reject('chase_unsupported', `${VENUE_NAMES[leg.venue]} 连接器不支持只挂单，不能本地追价`, 409);
    intent.legs.forEach((leg, index) => { if (db.prepare('SELECT 1 FROM locks WHERE resource = ?').get(`${accounts[index].account_key}:${leg.symbol}`)) reject('symbol_locked', '所选合约已有未结束任务', 409); });
    checkExternalConflict?.({
      market: intent.market,
      action: intent.action,
      stage: 'preview',
      legs: intent.legs.map((leg, index) => ({ venue: leg.venue, accountKey: accounts[index]!.account_key, symbol: leg.symbol })),
      notionalUsd: null,
    });
    const policy = pairs[intent.market];
    const quoteQuantity = policy.quoteQuantity?.(intent);
    const readPlanQuote = (leg: PairIntent['legs'][number]) => {
      const quote = intent.market === 'native' && !onQuoteRead
        ? readExecutionQuote(leg.venue, leg.symbol, leg.quantity ?? quoteQuantity, signal, intent.legs.map(item => item.venue))
        : readQuote(leg.venue, leg.symbol, leg.quantity ?? quoteQuantity, signal);
      return onQuoteRead ? quote.then(book => { onQuoteRead(); return book; }) : quote;
    };
    const reads = await (async () => {
      if (!intent.legs.some(leg => leg.venue === 'variational')) {
        return Promise.all(intent.legs.map(async (leg, index) => {
          const binding = bindingOf(accounts[index]!);
          const [instrument, quote, snapshot] = await Promise.all([readInstrument(leg.venue, leg.symbol, signal), readPlanQuote(leg), readAccount(binding, leg.symbol, signal)]);
          return { binding, instrument, quote, snapshot };
        }));
      }
      const baseReads = await Promise.all(intent.legs.map(async (leg, index) => {
        const binding = bindingOf(accounts[index]!);
        const [instrument, snapshot, quoteRead] = await Promise.all([
          readInstrument(leg.venue, leg.symbol, signal),
          readPairAccount(binding, leg.symbol, signal),
          readVariationalQuote(leg, readPlanQuote),
        ]);
        return { binding, instrument, snapshot, quoteRead };
      }));
      const quotes = await readPairQuotes(intent.legs, readPlanQuote, baseReads.map(base => base.quoteRead));
      const at = now();
      const reads = await Promise.all(baseReads.map(async ({ binding, instrument, snapshot }, index) => ({
        binding, instrument, quote: quotes[index]!,
        snapshot: accountSnapshotFresh(snapshot, at, budgets.previewQuoteMaxAgeMs) ? snapshot : await readPairAccount(binding, intent.legs[index]!.symbol, signal),
      })));
      for (const read of reads) checkAccountFresh(read.snapshot, now(), budgets.previewQuoteMaxAgeMs);
      return reads;
    })();
    if (intent.market === 'native' && policy.orders?.latestQuote) {
      for (const item of reads) item.quote = policy.orders.latestQuote(item.quote);
    }
    const quantities = policy.size(intent, [reads[0]!, reads[1]!]);
    const at = now();
    const quoteEvidence = [reads[0]!.quote, reads[1]!.quote] as const;
    for (const quote of quoteEvidence) checkBook(quote, at, budgets.previewQuoteMaxAgeMs);
    if (!sameQuoteWindow(quoteEvidence, budgets.pairQuoteWindowMs)) reject('quote_window', `两腿盘口时间相差超过 ${budgets.pairQuoteWindowMs} 毫秒${quoteWindowDetail(quoteEvidence)}，请重新预览`, 409);
    const slippageBps = intent.maxSlippageBps ?? budgets.maxSlippageBps;
    const legs = intent.legs.map((leg, index) => {
      const { binding, instrument, quote, snapshot } = reads[index];
      const orderSide = orderSideOf(intent.action, leg.side);
      // A selling chase has only a floor: it may chase the price up for the whole job, past what the caps counted. On real
      // accounts it stays refused without caps too: that order has never run on one.
      if ((limits || environment === 'mainnet') && leg.orderType === 'chase' && orderSide === 'sell') reject('notional_chase_sell', '卖出方向的原生追价首腿只有最低价、没有价格上限，不能使用；请改用市价、限价或本地追价', 409);
      const band = orderSide === 'buy' ? bandEdge(quote.ask, slippageBps, 'up', instrument.tickSize) : bandEdge(quote.bid, slippageBps, 'down', instrument.tickSize);
      // A market leg's own bound (the spread rules' threshold bound) is rounded inward on the tick and only ever tightens the
      // band; the lead's IOC price and every batch's send check then hold to it (docs/hynix.md 8.2, L100). A book already past
      // it is refused here: the rule counts its samples again.
      const priceBound = leg.priceBound === undefined ? band : tighterBound(band, leg.priceBound, orderSide, instrument.tickSize);
      const posting = index === 0 && leg.orderType === 'local-chase';
      if (leg.priceBound !== undefined) {
        const price = posting ? (orderSide === 'buy' ? quote.bid : quote.ask) : (orderSide === 'buy' ? quote.ask : quote.bid);
        if (orderSide === 'buy' ? cmp(price, priceBound) > 0 : cmp(price, priceBound) < 0) reject('price_moved', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 盘口 ${price} 已越过价格界限 ${priceBound}`, 409);
      }
      const planned = { ...(intent.native?.increase ? { nativeIncrease: true as const } : {}), venue: leg.venue, symbol: leg.symbol, side: leg.side, quantity: quantities[index]!, orderType: leg.orderType, limitPrice: leg.limitPrice };
      checkQuantity({ ...planned, index: index as 0 | 1 }, instrument, quote, intent.action);
      // A marketable limit beyond the band would fill past the protection the plan promises (L100); a chase bound may only be tighter.
      if (planned.limitPrice !== null && (orderSide === 'buy' ? cmp(planned.limitPrice, priceBound) > 0 : cmp(planned.limitPrice, priceBound) < 0)) reject('limit_beyond_bound', `${VENUE_NAMES[leg.venue]} ${leg.symbol} ${leg.orderType === 'local-chase' ? '追价界限' : '限价'} ${planned.limitPrice} 越过价格保护界限 ${priceBound}`, 409);
      // A selling local chase follows the ask up; it stops at the band above the preview ask, which the caps count.
      const chaseCeiling = leg.orderType === 'local-chase' && orderSide === 'sell' ? bandEdge(quote.ask, slippageBps, 'up', instrument.tickSize) : null;
      if (chaseCeiling && planned.limitPrice !== null && cmp(planned.limitPrice, chaseCeiling) > 0) reject('limit_beyond_bound', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 追价界限 ${planned.limitPrice} 高于卖出挂单上限 ${chaseCeiling}`, 409);
      const { baseline, positionMode } = checkLegAccount(planned, snapshot, intent.action);
      const result: PlannedLeg = {
        ...planned, index: index as 0 | 1, orderSide, reduceOnly: intent.action === 'close', priceBound, ...(chaseCeiling ? { chaseCeiling } : {}),
        ...(index === 1 && leg.orderType === 'local-chase' ? { chaseTimeoutMs: leg.chaseTimeoutMs ?? HEDGE_CHASE_TIMEOUT_MS } : {}),
        accountKey: accountKey(binding), accountId: binding.accountId, credentialVersion: binding.credentialVersion, accountMode: binding.accountMode, positionMode, baseline, instrument,
        ...(intent.market === 'native' && intent.action === 'open' && leg.venue === 'binance' && (environment === 'mainnet' || connectorFor('binance').binanceLeverage)
          ? { binanceOpposite: positionOf(snapshot, leg.symbol, leg.side === 'long' ? 'short' : 'long') } : {}),
        quote: { bid: quote.bid, ask: quote.ask, receivedAt: quote.receivedAt, connectionGeneration: quote.connectionGeneration, sequence: quote.sequence },
      };
      return result;
    }) as [PlannedLeg, PlannedLeg];
    const byNotional = policy.exposure === null;
    const [leadExposure, hedgeExposure] = legs.map(leg => exposure(leg.quantity, leg.instrument));
    if (!byNotional && cmp(leadExposure, hedgeExposure) !== 0) reject('unbalanced', `两腿桶数不相等：${leadExposure} 与 ${hedgeExposure}`);
    const batches = intent.batches ? fitBatches(legs, intent.batches, quoteEvidence, intent.action, policy.split, checkQuantity) : null;
    const bounded = intent.legs.some(leg => leg.priceBound !== undefined);
    const notional = jobNotional(legs);
    checkNotional(notional, intent.action);
    const previewNotionalNum = Number(notional);
    checkExternalConflict?.({
      market: intent.market,
      action: intent.action,
      stage: 'preview',
      legs: legs.map(leg => ({ venue: leg.venue, accountKey: leg.accountKey, symbol: leg.symbol })),
      notionalUsd: Number.isFinite(previewNotionalNum) && previewNotionalNum > 0 ? previewNotionalNum : null,
    });
    policy.checkPreview?.(intent, { legs, notional });
    const capNote = !limits ? null
      : `名义金额按价格保护界限计 ${notional} USDT；单笔上限 ${limits.perJob} USDT，累计开仓上限 ${limits.totalOpen} USDT（确认时按当时累计再核一次，超限拒绝；对冲腿市价成交可能高于此估算）。`;
    const value: PairPreview = {
      id: randomUUID(), expiresAt: at + budgets.previewTtlMs, writerGeneration: generation, intent, legs, notional, ...(policy.exposure?.reportBarrels ? { barrels: leadExposure } : {}), ...(batches ? { batches } : {}),
      notes: [
        byNotional
          ? `先发送 ${legLabel(legs, 0)} 腿，成交确认后按计划比例（对冲腿 ${legs[1].quantity} ÷ 首腿 ${legs[0].quantity}）换算其成交量，向下取整到步长后发送 ${legLabel(legs, 1)} 对冲腿；取整留下的差额不超过对冲腿一个数量步长 ${legs[1].instrument.quantityStep}。`
          : `先发送 ${legLabel(legs, 0)} 腿，成交确认后按其成交量发送 ${legLabel(legs, 1)} 对冲腿。`,
        ...(byNotional ? [`按预览中间价估算：${legs.map(leg => `${legLabel(legs, leg.index)} ${leg.quantity} 约 ${mul(exposure(leg.quantity, leg.instrument), midOf(leg.quote.bid, leg.quote.ask)).replace(/(\.\d{2})\d+$/, '$1')} USDT`).join('，')}。`] : []),
        ...(intent.batches && (batches?.length ?? 1) < intent.batches.count ? [`持有量分不成 ${intent.batches.count} 批，按能分开的最多 ${batches?.length ?? 1} 批平仓。`] : []),
        ...(bounded ? [`价格界限：${legs.map(leg => `${legLabel(legs, leg.index)} ${leg.orderSide === 'buy' ? '买入不高于' : '卖出不低于'} ${leg.priceBound}`).join('，')}（自带价格界限与 ${slippageBps} 基点界限取较紧者）；每一批发送前任一腿盘口越过界限即不发送。`] : []),
        ...(batches && intent.batches ? [`分 ${batches.length} 批，首腿每批 ${byNotional ? `${batches.join(' / ')}（${legs[0].symbol} 合约数量），对冲腿每批按计划比例` : `${batches.map(quantity => exposure(quantity, legs[0].instrument)).join(' / ')} 桶`}；一批首腿结束并补齐对冲后，等 ${intent.batches.intervalMs / 1000} 秒再发下一批。后续批次发送前盘口或持仓不满足条件时等待到截止，不追加；截止或停止时未发的批次不再发送。`] : []),
        legs[0].orderType === 'local-chase'
          ? `首腿本地追价：只挂单挂在${legs[0].orderSide === 'buy' ? '买一' : '卖一'}，盘口变化后撤单重挂（挂满 ${budgets.chaseRepriceMs / 1000} 秒后才改价），${legs[0].orderSide === 'buy' ? '最高' : '最低'}追到 ${legs[0].limitPrice ?? legs[0].priceBound}${legs[0].limitPrice ? '（自填界限）' : `（${slippageBps} 基点价格保护界限）`}${legs[0].chaseCeiling ? `，最高挂到 ${legs[0].chaseCeiling}` : ''}；挂单期间的成交每轮按比例对冲。首腿最多 ${budgets.chaseOrderLimit} 笔委托（各批合计）；连续 ${budgets.chaseFailureLimit} 次挂单失败或到截止时间时撤单结束追价，按实际成交对冲后结束；请求停止则撤单且不再补发对冲腿。发送前对冲腿盘口越过界限 ${legs[1].priceBound} 即不发送。`
          : legs[0].orderType === 'market'
          ? `价格保护 ${slippageBps} 基点：首腿以 IOC 限价 ${legs[0].priceBound} 发送，未即时成交的部分由交易所撤销；发送前任一腿盘口越过界限（对冲腿界限 ${legs[1].priceBound}）即不发送。`
          : legs[0].orderType === 'chase'
            ? `首腿以 ${VENUE_NAMES[legs[0].venue]} 原生追价策略发送，${legs[0].orderSide === 'buy' ? '最高' : '最低'}追价为 ${slippageBps} 基点界限 ${legs[0].priceBound}；发送前任一腿盘口越过界限（对冲腿界限 ${legs[1].priceBound}）即不发送；截止、停止或策略被交易所暂停时停止策略，按停止后重查的实际成交对冲。追价策略不接受客户编号：交易所回报的策略编号须经查询核对身份后才会被停止；创建结果不明时不重发、不自动核对，任务转人工，需填写策略编号认领、在观察窗后确认未创建，或强制释放（策略可能已成交，由人工在交易所处理）。`
            : `首腿按限价 ${legs[0].limitPrice} 挂单；发送前任一腿盘口越过 ${slippageBps} 基点界限即不发送。`,
        ...(intent.action === 'open' && (legs[0].orderType === 'local-chase' || legs[0].orderType === 'limit') && reserveNeeded(legs[1])
          ? [`对冲合约最小数量不足最小名义金额 ${MIN_NOTIONAL_MARGIN} 倍：首腿挂单期间留约 ${mul(legs[1].instrument.minNotional, MIN_NOTIONAL_MARGIN)} USDT 的成交不对冲，首腿结束后一并对冲；这期间请求停止，这部分转人工处理。`] : []),
        legs[1].orderType === 'local-chase'
          ? `对冲腿本地追价：首腿成交后只挂单挂在${legs[1].orderSide === 'buy' ? '买一' : '卖一'}，盘口变化或首腿又有成交时撤单重挂（挂满 ${budgets.chaseRepriceMs / 1000} 秒后才改），${legs[1].orderSide === 'buy' ? '最高' : '最低'}追到 ${legs[1].priceBound}${legs[1].chaseCeiling ? `，最高挂到 ${legs[1].chaseCeiling}` : ''}；一段未对冲量追价超过 ${(legs[1].chaseTimeoutMs ?? HEDGE_CHASE_TIMEOUT_MS) / 1000} 秒、挂单连续 ${budgets.chaseFailureLimit} 次未成功、到截止时间或服务重启接管后，撤单并把剩余按市价补齐（不设价格限制）；对冲挂单期间首腿不改价、不发下一批；请求停止则撤单且不再补发对冲腿。`
          : '对冲腿按市价发送；首腿成交后，包括服务重启接管后，按已落盘成交量补发对冲腿，补发不设价格限制。',
        ...(capNote ? [capNote] : []),
        ...(legs.some(leg => leg.venue === 'variational')
          ? ['Variational 经市价询价成交（USDC 结算），接口无客户订单号；如提交结果未知，任务将暂停后续委托并转人工核对实际持仓与成交。'] : []),
        environment === 'mainnet' ? '实盘传输：确认后委托会发送到真实交易所账户。' : '模拟传输：不会访问任何真实交易所。',
      ],
    };
    return { plan: value, quoteEvidence };
  }
  function storePreview<T extends Preview | FourLegPreview>(value: T, session: string): T {
    write(() => {
      db.prepare('DELETE FROM previews WHERE expires_at < ? AND consumed_job IS NULL').run(now());
      db.prepare('INSERT INTO previews(id, session, expires_at, json) VALUES (?, ?, ?, ?)').run(value.id, session, value.expiresAt, JSON.stringify(value));
    });
    return value;
  }

  const rebalanceRead = (symbol: string, instrument: Instrument, quote: Quote, snapshot: AccountSnapshot): RebalanceLegRead => ({
    symbol, instrument, quote, long: positionOf(snapshot, symbol, 'long'), short: positionOf(snapshot, symbol, 'short'),
  });

  /** Previews one order while reserving both held contracts for confirmation. */
  async function previewRebalance(intent: RebalanceIntent, session: string): Promise<RebalancePreview> {
    const { venue, method } = intent, venueName = VENUE_NAMES[venue];
    const account = accountFor(venue) ?? reject('account_missing', `${venueName} 尚未绑定已核验的账户`, 409);
    const cap = connectorFor(venue).capabilities;
    if (cap.clientOrderId !== false && cap.maxClientOrderIdLength < CLIENT_ORDER_ID_LENGTH) reject('client_order_id', `${venueName} 客户订单号长度上限不足`, 409);
    for (const symbol of rebalance.symbols) if (db.prepare('SELECT 1 FROM locks WHERE resource = ?').get(`${account.account_key}:${symbol}`)) reject('symbol_locked', `${venueName} ${symbol} 已有未结束任务，调平须两个合约都空闲`, 409);
    checkExternalConflict?.({
      market: 'hynix',
      action: REBALANCE_ACTION[method],
      stage: 'preview',
      legs: rebalance.symbols.map(symbol => ({ venue, accountKey: account.account_key, symbol })),
      notionalUsd: null,
    });
    requireRebalanceAuthority(venue, account.account_key);
    const binding = bindingOf(account);
    const readLeg = async (symbol: string) => {
      const [instrument, quote, snapshot] = await Promise.all([readInstrument(venue, symbol), readQuote(venue, symbol), readAccount(binding, symbol)]);
      return { symbol, instrument, quote, snapshot };
    };
    const reads = await Promise.all([readLeg(rebalance.symbols[0]), readLeg(rebalance.symbols[1])]);
    const at = now();
    requireRebalanceAuthority(venue, account.account_key, reads.map(read => ({
      symbol: read.symbol,
      long: positionOf(read.snapshot, read.symbol, 'long'),
      short: positionOf(read.snapshot, read.symbol, 'short'),
      contractSize: read.instrument.contractSize,
    })));
    for (const { quote } of reads) checkBook(quote, at, budgets.previewQuoteMaxAgeMs);
    if (!sameQuoteWindow(reads.map(read => read.quote), budgets.pairQuoteWindowMs)) reject('quote_window', `两腿盘口时间相差超过 ${budgets.pairQuoteWindowMs} 毫秒${quoteWindowDetail(reads.map(read => read.quote))}，请重新预览`, 409);
    const [first, second] = reads;
    const selection = rebalance.select(venue, method, [
      rebalanceRead(first.symbol, first.instrument, first.quote, first.snapshot),
      rebalanceRead(second.symbol, second.instrument, second.quote, second.snapshot),
    ]);
    const { order, counter, after } = selection, { longSymbol, shortSymbol, ...before } = selection.before;
    const target = reads.find(read => read.symbol === order.symbol) ?? reject('rebalance_target', '调平合约未读到', 500);
    const other = reads.find(read => read.symbol === counter.symbol) ?? reject('rebalance_target', '另一腿合约未读到', 500);
    const otherName = `${venueName} ${other.symbol}`;
    const otherMode = other.snapshot.positionModes[other.symbol] ?? reject('position_mode', `${otherName} 持仓模式无法确认，禁止下单`, 409);
    if (other.snapshot.openOrders.some(item => item.symbol === other.symbol)) reject('external_orders', `${otherName} 存在本任务之外的活动委托`, 409);
    const action = REBALANCE_ACTION[method], { instrument, quote } = target;
    const orderSide = orderSideOf(action, order.side), slippageBps = intent.maxSlippageBps ?? budgets.maxSlippageBps;
    const priceBound = orderSide === 'buy' ? bandEdge(quote.ask, slippageBps, 'up', instrument.tickSize) : bandEdge(quote.bid, slippageBps, 'down', instrument.tickSize);
    const planned = { venue, symbol: order.symbol, side: order.side, quantity: order.quantity, orderType: 'market' as const, limitPrice: null };
    checkQuantity(planned, instrument, quote, action);
    const { baseline, positionMode } = checkLegAccount(planned, target.snapshot, action);
    const leg: PlannedLeg = {
      ...planned, index: 0, orderSide, reduceOnly: action === 'close', priceBound,
      accountKey: accountKey(binding), accountId: binding.accountId, credentialVersion: binding.credentialVersion, accountMode: binding.accountMode, positionMode, baseline, instrument,
      quote: { bid: quote.bid, ask: quote.ask, receivedAt: quote.receivedAt, connectionGeneration: quote.connectionGeneration, sequence: quote.sequence },
    };
    const legs: [PlannedLeg] = [leg];
    const notional = jobNotional(legs);
    checkNotional(notional, action);
    const rebalanceNotionalNum = Number(notional);
    checkExternalConflict?.({
      market: 'hynix',
      action,
      stage: 'preview',
      legs: rebalance.symbols.map(symbol => ({ venue, accountKey: account.account_key, symbol })),
      notionalUsd: Number.isFinite(rebalanceNotionalNum) && rebalanceNotionalNum > 0 ? rebalanceNotionalNum : null,
    });
    const cents = (value: string): string => value.replace(/(\.\d{2})\d+$/, '$1');
    const sideName = (side: PositionSide | null): string => side === 'long' ? '多头' : side === 'short' ? '空头' : '无';
    const capNote = !limits ? null
      : `名义金额按价格保护界限计 ${notional} USDT；单笔上限 ${limits.perJob} USDT，累计开仓上限 ${limits.totalOpen} USDT（确认时按当时累计再核一次，超限拒绝）。`;
    const value: RebalancePreview = {
      id: randomUUID(), expiresAt: at + budgets.previewTtlMs, writerGeneration: generation, intent, legs, notional,
      counterContractSize: other.instrument.contractSize,
      rebalance: { method, counter: { ...counter, positionMode: otherMode }, before, after },
      notes: [
        `${method === 'reduce' ? '减仓调平' : '加仓调平'}：${action === 'close' ? '平' : '加'} ${venueName} ${order.symbol} ${sideName(order.side)} ${order.quantity}${action === 'close' ? '（只减仓）' : ''}，只发这一笔，未成交部分不补发。`,
        `按预览中间价：多头 ${longSymbol} 约 ${cents(before.longNotional)} USDT，空头 ${shortSymbol} 约 ${cents(before.shortNotional)} USDT，净敞口 ${cents(before.gap)} USDT（${sideName(before.netSide)}多出 ${cents(before.percent)}%）；全部成交后估算净敞口约 ${cents(after.gap)} USDT${after.netSide ? `（${sideName(after.netSide)}多出）` : ''}。张数确认后不变，盘口在发送前变动时净方向可能小幅反过来，反向超过当时净敞口一半则不发送。`,
        `价格保护 ${slippageBps} 基点：以 IOC 限价 ${priceBound} 发送，未即时成交的部分由交易所撤销；发送前盘口越过界限，或两腿持仓与预览时不一致，即不发送，任务失败。部分成交记为完成，可重新预览再调。`,
        `另一腿 ${counter.symbol}（${sideName(counter.side)} ${counter.quantity}）不下单，但任务期间与本合约一起锁定，其他任务不能改动。`,
        ...(capNote ? [capNote] : []),
        environment === 'mainnet' ? '实盘传输：确认后委托会发送到真实交易所账户。' : '模拟传输：不会访问任何真实交易所。',
      ],
    };
    return storePreview(value, session);
  }

  // ---- confirm -----------------------------------------------------------------
  // Only the live native loop subscribes. Never dispatch before the outermost
  // transaction (including the rule's pending marker) has actually committed.
  let dispatch: ((id: string) => void) | undefined;
  function wakeNative(job: Job) {
    if (dispatch && job.market === 'native' && job.legs[0].nativeLead) afterCommit(() => dispatch?.(job.id));
  }
  const { currentPreview, confirmInTransaction, confirmFourInTransaction, confirmedJob } = createAcceptance({
    db, now, generation: () => generation, draining: () => draining,
    accountMatches(leg) {
      const row = accountFor(leg.venue);
      return row !== undefined && row.account_key === leg.accountKey && row.credential_version === leg.credentialVersion && row.account_mode === leg.accountMode
        && venues.get(leg.venue)?.matchesBinding?.(bindingOf(row)) !== false;
    },
    requireRebalanceAuthority,
    checkPlanNotional: (plan, action, jobId) => {
      const notionalStr = jobNotional(plan.legs);
      checkNotional(notionalStr, action);
      const notionalNum = Number(notionalStr);
      const release = checkExternalConflict?.({
        market: plan.intent.market,
        action,
        stage: 'confirm',
        jobId,
        legs: plan.legs.map(leg => ({ venue: leg.venue, accountKey: leg.accountKey, symbol: leg.symbol })),
        notionalUsd: Number.isFinite(notionalNum) && notionalNum > 0 ? notionalNum : null,
      });
      if (typeof release === 'function') {
        if (pendingQuotaReleases) pendingQuotaReleases.push({ jobId, release });
        else attachExternalQuotaRelease(jobId, release);
      }
    },
    checkPairOwnership(plan, session) {
      if (!plan.rebalance) pairs[plan.intent.market].checkManualOwnership?.(plan, session);
      else if ('single' in plan.rebalance) {
        if (plan.intent.market !== 'native' || !pairs.native.single) return reject('native_unavailable', '单腿执行服务未启用', 409);
        pairs.native.single.confirm(plan.legs[0], plan.rebalance);
      }
    },
    jobFields: records.jobFields,
    readJob, jobView,
    acceptedEvent: (jobId, detail, job) => {
      event(jobId, 'job-accepted', detail);
      wakeNative(job);
    },
  });
  function confirm(input: unknown, session: string): { accepted: true; duplicate: boolean; job: ReturnType<typeof jobView> } {
    const body = parseConfirm(input);
    const kind = 'confirm', payload = digest({ kind, previewId: body.previewId, confirmLive: body.confirmLive });
    return decidePreviewCommand(db, write, { requestId: body.requestId, kind, digest: payload, session, target: body.previewId, acceptedAt: now() },
      () => confirmInTransaction(body, session));
  }

  /**
   * Four legs (docs/oil.md 11.3): one same-exchange plan per venue, read side by side; either refusing refuses the whole,
   * and only the four-leg record is stored, so no single plan can be confirmed alone.
   */
  async function previewFourLeg(input: unknown, session: string): Promise<FourLegPreview> {
    if (typeof session !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(session)) reject('session', '会话无效', 401);
    const { parts: intents, ...intent } = parseFourLegIntent(input);
    assertWriter();
    const settled = await Promise.allSettled(intents.map(part => planPair(part)));
    const failed = settled.find(item => item.status === 'rejected');
    if (failed) {
      const index = settled.indexOf(failed), error = failed.reason;
      // Each plan names its venue, so the refusal says which of the two it was.
      const venue = VENUE_NAMES[intents[index]!.legs[0].venue];
      if (error instanceof ContractError) throw new ContractError(error.status, error.code, error.message.startsWith(venue) ? error.message : `${venue}：${error.message}`);
      throw error;
    }
    const parts = settled.map(item => (item as PromiseFulfilledResult<PairPlan>).value.plan) as [PairPreview, PairPreview];
    if (parts[0].barrels !== parts[1].barrels) reject('unbalanced', `两个交易所每腿桶数不相等：${parts[0].barrels} 与 ${parts[1].barrels}`);
    const totalNotionalStr = add(parts[0].notional, parts[1].notional);
    if (limits && intent.action === 'open') {
      const used = openNotionalUsed();
      if (cmp(add(used, totalNotionalStr), limits.totalOpen) > 0) {
        reject('notional_total_cap', `累计开仓名义金额已用 ${used} USDT，加上本组四腿任务 ${totalNotionalStr} USDT 超过累计上限 ${limits.totalOpen} USDT`, 409);
      }
    }
    const totalNotionalNum = Number(totalNotionalStr);
    if (intent.action === 'open' && Number.isFinite(totalNotionalNum) && totalNotionalNum > 0) {
      checkExternalConflict?.({
        market: intent.market,
        action: intent.action,
        stage: 'preview',
        legs: parts.flatMap(part => {
          const partUsd = Number(part.notional);
          const legUsd = Number.isFinite(partUsd) && partUsd > 0 ? partUsd : undefined;
          return part.legs.map(leg => ({
            venue: leg.venue,
            accountKey: leg.accountKey,
            symbol: leg.symbol,
            ...(legUsd !== undefined ? { notionalUsd: legUsd } : {}),
          }));
        }),
        notionalUsd: totalNotionalNum,
      });
    }
    const venues = parts.map(part => VENUE_NAMES[part.legs[0].venue]);
    const batchCounts = parts.map(part => part.batches?.length ?? 1);
    const value: FourLegPreview = {
      id: randomUUID(), fourLeg: true, expiresAt: Math.min(...parts.map(part => part.expiresAt)), writerGeneration: generation, intent, parts,
      notional: add(parts[0].notional, parts[1].notional), ...(parts[0].barrels ? { barrels: parts[0].barrels } : {}),
      notes: [
        `确认后建两个同所两腿任务：${venues[0]} 与 ${venues[1]} 各一个，一起取四个合约锁，各自先首腿、成交后对冲腿；两个任务在同一执行轮里先后推进，不是四腿同时发出。`,
        `任一个任务以失败、停止或待人工处理结束时，另一个任务不再发送新的首腿（含后续批次）并撤销首腿挂单，首腿已成交部分照常补发对冲腿；已成交仓位都不回平。`,
        '停止任一个任务会同时停止另一个。',
        ...(batchCounts[0] !== batchCounts[1] ? [`两个交易所能分的批数不同：${venues[0]} ${batchCounts[0]} 批，${venues[1]} ${batchCounts[1]} 批。`] : []),
      ],
    };
    return storePreview(value, session);
  }
  function confirmFourLeg(input: unknown, session: string): { accepted: true; duplicate: boolean; group: string; jobs: ReturnType<typeof jobView>[] } {
    const body = parseConfirm(input);
    const payload = digest({ kind: 'confirm-four-leg', previewId: body.previewId, confirmLive: body.confirmLive });
    return decidePreviewCommand(db, write, { requestId: body.requestId, kind: 'confirm-four-leg', digest: payload, session, target: body.previewId, acceptedAt: now() },
      () => confirmFourInTransaction(body, session, payload));
  }
  /** Page and API view of a four-leg preview: each plan as publicPreview shows it. */
  const publicFourLegPreview = (value: FourLegPreview) => ({ ...value, parts: value.parts.map(publicPreview) });

  function requestStop(jobId: string, requestId: string, session: string): ReturnType<typeof jobView> {
    if (!isExecutionRequestId(requestId)) reject('request_id', '请求编号无效');
    const kind = 'stop', payload = digest({ kind, jobId });
    const command = { requestId, kind, digest: payload, session, target: jobId, acceptedAt: now() };
    return applyStopCommand(db, write, command, () => {
      const job = readJob(jobId);
      if (!FINAL_JOB.has(job.status)) {
        db.prepare('INSERT OR IGNORE INTO stop_requests(job_id, request_id, requested_at) VALUES (?, ?, ?)').run(jobId, requestId, now());
        event(jobId, 'stop-requested', { requestId });
        // Halt the peer lead while its already filled exposure continues to be hedged.
        if (job.group) haltPeer(job, `${VENUE_NAMES[job.legs[0].venue]} 任务已请求停止`, { requestId });
      }
      return jobView(jobId);
    }, () => jobView(jobId));
  }

  /** A person has handled an attention job's exposure outside the executor; only then are its symbols free again. */
  const manualOnly = (op: Operation) => op.identityMismatchAt != null || (!hasClientOrderId(op.venue) && op.remoteId === null);
  // A persisted discrepancy is evidence, not permission. Only a successful manual refresh can grant
  // a short-lived confirmation, for the single order checked in that round, on this writer.
  let handoffRound = randomUUID();
  let positionGrant: { round: string; opId: string; generation: number; at: number; binding: AccountBinding;
    symbol: string; side: PlannedLeg['side']; actual: string } | undefined;
  function invalidateHandoff() {
    positionGrant = undefined;
    handoffRound = randomUUID();
    return handoffRound;
  }
  function nativeReviewOf(job: Job, ops: Operation[]) {
    if (job.market !== 'native' || job.status !== 'attention') return;
    const grant = positionGrant, at = now();
    let round: string | undefined;
    const eligible = ops.filter(op => {
      if (op.nativeManualAt != null) return false;
      if (!SETTLED.has(op.state)) return manualOnly(op);
      if (!grant || op.id !== grant.opId || !op.nativePositionPending || !op.nativePositionReview
        || grant.round !== handoffRound || grant.generation !== generation || at < grant.at || at >= grant.at + budgets.previewTtlMs) return false;
      const row = accountFor(op.venue), leg = legAt(job, op.leg);
      if (!row || row.account_key !== leg.accountKey || row.account_mode !== leg.accountMode
        || row.credential_version !== grant.binding.credentialVersion || op.nativePositionReview.actual !== grant.actual
        || cmp(op.nativePositionReview.expected, expectedPosition(job, op.leg, ops)) !== 0) return false;
      round = grant.round;
      return true;
    });
    if (!eligible.length) return;
    const token = digest({ id: job.id, acknowledgedAt: job.acknowledgedAt, round, orders: ops.map(op => [
      op.id, op.remoteId, op.state, op.filledQuantity, op.identityMismatchAt, op.nativePositionReview, op.nativeManualAt,
    ]) });
    return { token, eligible };
  }
  function pendingBitgetPair(job: Job, ops: Operation[]) {
    return job.market === 'native' && job.legs.some(leg => leg.venue === 'bitget')
      && ops.some(op => !SETTLED.has(op.state) && !manualOnly(op));
  }
  // A synchronous takeover can occur while an attention order is being queried.
  const attentionReads = new Map<string, { job: Job; op: Operation }>();
  const attentionWithdrawals = new Set<string>();
  function acknowledge(jobId: string, requestId: string, session: string, nativeReview?: string): ReturnType<typeof jobView> {
    if (!isExecutionRequestId(requestId)) reject('request_id', '请求编号无效');
    const kind = 'acknowledge', payload = digest({ kind, jobId, ...(nativeReview !== undefined ? { nativeReview } : {}) });
    const decision = write(() => {
      if (replayedCommand(db, requestId, kind, payload, session)) return jobView(jobId);
      const job = readJob(jobId);
      if (job.status !== 'attention') reject('not_attention', '只有待人工处理的任务需要确认', 409);
      // Releasing the account while a strategy nobody tracks may be running would let it trade unseen.
      const ops = opsOf(jobId);
      if (ops.some(isOrphanStrategy)) reject('strategy_unresolved', '追价策略创建结果未知：须先填写策略编号认领、在观察窗后确认未创建或强制释放，才能确认人工处理', 409);
      if (pendingBitgetPair(job, ops)) reject('native_order_pending', '原委托仍待核实，不能释放合约或调平，请先核对成交与余单', 409);
      const review = nativeReviewOf(job, ops);
      if (nativeReview !== review?.token || (job.market === 'native' && job.acknowledgedAt != null && !review)) {
        reject('native_review_changed', '人工核对内容已变化，请刷新并核实交易所原单后重新确认', 409);
      }
      if (attentionWithdrawals.has(jobId)) {
        const refusal = new ContractError(409, 'withdrawal_pending', '原撤单或策略停止回执仍在核对，请稍后重新确认接管');
        recordCommandRefusal(db, { requestId, kind, digest: payload, session, target: jobId, acceptedAt: now() }, refusal);
        return refusal;
      }
      recordCommand(db, { requestId, kind, digest: payload, session, target: jobId, acceptedAt: now() });
      for (const op of review?.eligible ?? []) {
        op.nativeManualAt = now();
        delete op.nativePositionPending;
        saveOp(op);
        event(jobId, 'native-order-manually-handled', { op: op.id, requestId, positionReview: op.nativePositionReview });
      }
      if (job.acknowledgedAt != null) return jobView(jobId);
      job.acknowledgedAt = now(); saveJob(job);
      if (job.market !== 'native') for (const current of ops) {
        const active = attentionReads.get(current.id);
        if (!active || SETTLED.has(current.state)) continue;
        if (digest(active.op) !== digest(current)) reject('handoff_changed', '原单核对已变化，请刷新后确认', 409);
        current.handoffReading = randomUUID();
        saveOp(current);
        afterCommit(() => {
          active.job.acknowledgedAt = job.acknowledgedAt;
          active.op.handoffReading = current.handoffReading;
        });
      }
      db.prepare('DELETE FROM locks WHERE job_id = ?').run(jobId);
      afterCommit(() => releaseExternalQuota(jobId));
      event(jobId, 'attention-acknowledged', { requestId });
      return jobView(jobId);
    });
    if (decision instanceof ContractError) throw decision;
    return decision;
  }

  // ---- strategies without an answer --------------------------------------------
  /** Strategy ids already attached to an operation of any job; such a strategy is accounted for there. */
  const claimedStrategies = (): Set<string> => new Set((db.prepare("SELECT json_extract(json, '$.remoteId') AS id FROM operations WHERE json_extract(json, '$.kind') = 'strategy' AND json_extract(json, '$.remoteId') IS NOT NULL").all() as { id: string }[]).map(row => row.id));
  function orphanOf(job: Job): Operation {
    if (job.status !== 'attention') reject('not_attention', '只有待人工处理的任务可以认领追价策略、确认未创建或强制释放', 409);
    return opsOf(job.id).find(isOrphanStrategy) ?? reject('no_pending_strategy', '该任务没有创建结果未知的追价策略', 409);
  }
  function manualTarget(job: Job): { op: Operation; binding: AccountBinding } {
    const op = orphanOf(job);
    const leg = legAt(job, op.leg), row = accountFor(leg.venue);
    if (!row || row.account_key !== leg.accountKey) reject('binding_changed', `${VENUE_NAMES[leg.venue]} 账户绑定已变化，暂不能核对`, 409);
    return { op, binding: bindingOf(row as AccountRow) };
  }
  function resolvedBy(jobId: string, reason: string): void { const job = readJob(jobId); job.reason = reason; saveJob(job); }
  const manualId = (input: Record<string, unknown>) => {
    const jobId = text(input.jobId, '任务编号', UUID);
    if (!isExecutionRequestId(input.requestId)) reject('request_id', '请求编号无效');
    return { jobId, requestId: input.requestId as string };
  };

  /**
   * A person names the strategy a create without an answer made. It must match the request exactly, have been
   * created around the send, and belong to no other operation; whatever is still running is then stopped.
   */
  async function adoptStrategy(input: unknown, session: string): Promise<ReturnType<typeof jobView>> {
    const raw = exactKeys(input, ['jobId', 'requestId', 'strategyId']);
    const { jobId, requestId } = manualId(raw), strategyId = text(raw.strategyId, '策略编号', STRATEGY_ID);
    const kind = 'adopt-strategy', payload = digest({ kind, jobId, strategyId });
    assertWriter();
    if (replayedCommand(db, requestId, kind, payload, session)) return jobView(jobId);
    const { op, binding } = manualTarget(readJob(jobId)), name = `${VENUE_NAMES[op.venue]} ${op.request.symbol}`;
    if (claimedStrategies().has(strategyId)) reject('strategy_claimed', '该策略编号已被其他委托认领', 409);
    let report: StrategyReport;
    try {
      const value = await callVenue('read', signal => chaseConnector(op.venue).queryStrategy(binding, strategyId, { signal, symbol: op.request.symbol }));
      report = value === null ? reject('strategy_not_found', `${name} 交易所查无该策略编号`, 409) : parseStrategyReport(value, { ...strategyIdentity(op), strategyId });
    } catch (error) { return readFailure(error); }
    // createdAt is the venue's clock; the window is the local prepare-to-send span widened by the skew.
    const from = op.preparedAt - budgets.adoptSkewMs, to = (op.sentAt ?? op.preparedAt) + budgets.callTimeoutMs + budgets.adoptSkewMs;
    if (report.createdAt < from || report.createdAt > to) reject('strategy_window', `${name} 该策略的创建时间不在本委托发送时段内，不能认领`, 409);
    await runSerialized(async () => {
      const accepted = write(() => {
        if (replayedCommand(db, requestId, kind, payload, session)) return false;
        const curJob = readJob(jobId), current = readOp(op.id);
        if (curJob.status !== 'attention' || !isOrphanStrategy(current)) reject('operation_changed', '待核对委托已变化，请刷新后重试', 409);
        const curLeg = legAt(curJob, current.leg), curRow = accountFor(curLeg.venue);
        if (!curRow || curRow.account_key !== curLeg.accountKey) reject('binding_changed', `${VENUE_NAMES[curLeg.venue]} 账户绑定已变化，暂不能核对`, 409);
        if (claimedStrategies().has(strategyId)) reject('strategy_claimed', '该策略编号已被其他委托认领', 409);
        recordCommand(db, { requestId, kind, digest: payload, session, target: jobId, acceptedAt: now() });
        applyStrategy(current, report);
        current.adoptedAt = now(); current.note = '人工认领的追价策略';
        saveOp(current);
        // The reason that called for a person no longer describes the job.
        resolvedBy(jobId, `已人工认领 ${name} 追价策略 ${strategyId}（首腿成交 ${current.filledQuantity}），未结束的部分由执行器有界停止，停止情况见委托备注；对冲腿不自动补发，敞口须人工处理后确认`);
        event(jobId, 'strategy-adopted', { op: op.id, requestId, strategyId, state: current.state, strategyStatus: report.status, filled: report.filledQuantity });
        return true;
      });
      if (accepted) {
        const latest = readOp(op.id);
        if (latest.state === 'open' && latest.strategyStatus !== 'terminal') {
          try { await cancel(readJob(jobId), latest); } catch (error) { if (error instanceof WriterLostError) throw error; }
        }
      }
    });
    return jobView(jobId);
  }

  /**
   * A person confirms a create without an answer made nothing. Accepted only after the request can no longer
   * arrive, when no unclaimed strategy on the symbol is running or was created around the send (venue clock
   * tolerance included), and a fresh account read shows the position equal to the known fills and no order.
   */
  async function confirmNotCreated(input: unknown, session: string): Promise<ReturnType<typeof jobView>> {
    const raw = exactKeys(input, ['jobId', 'requestId']);
    const { jobId, requestId } = manualId(raw);
    const kind = 'confirm-not-created', payload = digest({ kind, jobId });
    assertWriter();
    if (replayedCommand(db, requestId, kind, payload, session)) return jobView(jobId);
    await runSerialized(async () => {
      // A jobs pass can outlive the account evidence. Collect both reads only after it finishes.
      assertWriter();
      if (replayedCommand(db, requestId, kind, payload, session)) return;
      const job = readJob(jobId), { op, binding } = manualTarget(job), leg = legAt(job, op.leg), name = `${VENUE_NAMES[leg.venue]} ${leg.symbol}`;
      // Persist only a proven pre-dispatch decision. Throw outside write() so the refusal survives a lost reply.
      const refuse = (code: string, message: string): never => {
        const error = new ContractError(409, code, message);
        write(() => {
          if (replayedCommand(db, requestId, kind, payload, session)) reject('operation_changed', '原请求已受理，请刷新核对', 409);
          recordCommandRefusal(db, { requestId, kind, digest: payload, session, target: jobId, acceptedAt: now() }, error);
        });
        throw error;
      };
      const settledAt = createSettledAt(op);
      if (now() < settledAt) refuse('create_window', `${name} 追价策略创建请求仍可能送达交易所，请约 ${Math.ceil((settledAt - now()) / 1000)} 秒后再确认`);
      const tolerance = budgets.venueClockToleranceMs, sentAt = op.sentAt ?? op.preparedAt;
      const near = { from: sentAt - tolerance, to: sentAt + budgets.callTimeoutMs + tolerance };
      // The listing runs through now plus the tolerance, as a strategy created near the send may have ended much later;
      // only strategies created near the send are candidates, or any later one on the symbol would block this forever.
      const window = { from: near.from, to: Math.max(near.to, now() + tolerance) };
      let listed: StrategyReport[];
      try {
        const value: unknown = await callVenue('read', signal => chaseConnector(op.venue).listStrategies(binding, leg.symbol, window, { signal }));
        listed = Array.isArray(value) ? value.map(item => parseStrategyReport(item)) : reject('report_shape', '策略列表结构无效', 502);
      } catch (error) { return readFailure(error); }
      const claimed = claimedStrategies(), candidates = listed.filter(item => item.symbol === leg.symbol && !claimed.has(item.strategyId));
      if (candidates.some(item => item.status !== 'terminal')) refuse('strategy_running', `${name} 仍有运行中或暂停的追价策略，请填写其策略编号认领`);
      if (candidates.some(item => item.createdAt >= near.from && item.createdAt <= near.to)) refuse('strategy_candidate', `${name} 存在下单时段前后创建的同合约追价策略，请填写其策略编号认领`);
      // The account is read after the listing so the decision uses the latest evidence (L091).
      const afterLookup = now();
      const snapshot = await readPairAccount(binding, leg.symbol, undefined, true);
      checkAbsenceSnapshot(leg, snapshot, afterLookup);
      if (cmp(positionOf(snapshot, leg.symbol, leg.side), expectedPosition(job, op.leg)) !== 0
        || (leg.positionMode === 'one-way' && !isZero(positionOf(snapshot, leg.symbol, leg.side === 'long' ? 'short' : 'long')))
        || snapshot.openOrders.some(order => order.symbol === leg.symbol)) {
        refuse('position_mismatch', `${name} 当前持仓或挂单与本任务已知成交不一致，不能确认策略未创建`);
      }
      write(() => {
        if (replayedCommand(db, requestId, kind, payload, session)) return false;
        const curJob = readJob(jobId), current = readOp(op.id);
        if (curJob.status !== 'attention' || !isOrphanStrategy(current)) reject('operation_changed', '待核对委托已变化，请刷新后重试', 409);
        checkAbsenceSnapshot(legAt(curJob, current.leg), snapshot, afterLookup);
        recordCommand(db, { requestId, kind, digest: payload, session, target: jobId, acceptedAt: now() });
        Object.assign(current, { state: 'not-created', note: '人工确认：观察窗后交易所无对应追价策略，持仓与挂单无痕迹，判定未创建', lastCheckedAt: now() });
        saveOp(current);
        resolvedBy(jobId, `已人工确认 ${name} 追价策略未创建；任务不再发送，确认处理后释放合约`);
        event(jobId, 'strategy-not-created', { op: op.id, requestId });
        return true;
      });
    });
    return jobView(jobId);
  }

  /**
   * Last resort when a create without an answer can be neither adopted nor proven absent: a person accepts that the
   * strategy may have executed and handles it on the venue. The operation stays unknown, its shared create is released as
   * possibly executed, and it is never adopted or resent; only then can the job be acknowledged.
   */
  function releaseStrategy(input: unknown, session: string): ReturnType<typeof jobView> {
    const raw = exactKeys(input, ['jobId', 'requestId'], ['acknowledgeRisk']);
    const { jobId, requestId } = manualId(raw);
    if (raw.acknowledgeRisk !== true) reject('acknowledge_risk', '强制释放须明确确认风险：策略可能已成交，由人工在交易所处理');
    const kind = 'release-strategy', payload = digest({ kind, jobId });
    write(() => {
      if (replayedCommand(db, requestId, kind, payload, session)) return false;
      const op = orphanOf(readJob(jobId));
      recordCommand(db, { requestId, kind, digest: payload, session, target: jobId, acceptedAt: now() });
      Object.assign(op, { releasedAt: now(), note: '人工强制释放：策略可能已成交，由人工在交易所处理' });
      saveOp(op);
      resolvedBy(jobId, '已人工强制释放追价策略：策略可能已成交，敞口与策略须由人工在交易所处理，之后确认处理以释放合约');
      event(jobId, 'strategy-released', { op: op.id, requestId });
      return true;
    });
    return jobView(jobId);
  }

  function jobRequestStatus(operation: string, requestId: string, session: string): TradeRequestResolution {
    const prior = readCommandReceipt(db, requestId, { kind: operation, session });
    if (!prior) return { state: 'unknown' };
    return commandResolution(prior, 'job', () => {
      if (operation !== 'confirm-four-leg') return jobView(prior.job_id);
      const group = readJob(prior.job_id).group;
      if (!group) return;
      return { group: group.id, jobs: [jobView(prior.job_id), jobView(group.peer)] };
    });
  }

  /** Read-only market and position view. ANT is observable on Binance only and never executable here. */
  async function observe(venue: Venue, symbol: string): Promise<{ instrument: Instrument; quote: Quote; ageMs: number; position: { long: string; short: string } | null }> {
    if (!isCexVenue(venue) || !VENUE_READ_SYMBOLS[venue].includes(symbol)) reject('venue_symbol', `${VENUE_NAMES[venue] ?? venue} 不提供 ${symbol} 数据`, 400);
    const row = accountFor(venue);
    const [instrument, quote, snapshot] = await Promise.all([readInstrument(venue, symbol), readQuote(venue, symbol), row ? readAccount(bindingOf(row), symbol) : Promise.resolve(null)]);
    return { instrument, quote, ageMs: now() - quote.receivedAt, position: snapshot ? { long: positionOf(snapshot, symbol, 'long'), short: positionOf(snapshot, symbol, 'short') } : null };
  }

  // ---- sending -----------------------------------------------------------------
  const clientOrderIdFor = (job: Job, leg: 0 | 1, attempt: number): string => `pa1-${job.id.replace(/-/g, '').slice(0, 24)}-${leg}${attempt ? `r${attempt}` : ''}`;
  const attemptOf = (op: Operation): number => op.attempt ?? 0;
  const legOps = (jobId: string, index: 0 | 1): Operation[] => opsOf(jobId).filter(item => item.leg === index).sort((a, b) => attemptOf(a) - attemptOf(b));
  /** Page and API view of a preview: account principals are masked like everywhere else. */
  const publicPreview = (value: Preview) => {
    const { counterContractSize: _counterContractSize, ...rest } = value as Preview & { counterContractSize?: string };
    if (rest.rebalance && 'single' in rest.rebalance) {
      const { peer: _peer, ...details } = rest.rebalance;
      rest.rebalance = details;
    }
    return {
      ...rest,
      legs: value.legs.map(({ accountKey: _key, accountId, binanceOpposite: _other, binanceAutoLower: _lower, ...leg }) => ({ ...leg, accountId: maskId(accountId) })),
    };
  };

  function bindingStillValid(leg: PlannedLeg): AccountBinding {
    const row = accountFor(leg.venue);
    if (!row || row.account_key !== leg.accountKey || row.credential_version !== leg.credentialVersion || row.account_mode !== leg.accountMode) reject('binding_changed', `${VENUE_NAMES[leg.venue]} 账户绑定已变化，本任务不再发送`, 409);
    return bindingOf(row as AccountRow);
  }

  function capacityLeg(job: Job) {
    return job.market === 'native' && job.action === 'open' && isPair(job) && !job.group
      ? job.legs.find(leg => leg.venue === 'binance' && !leg.reduceOnly && leg.binanceOpposite !== undefined)
      : undefined;
  }
  function limitRefusal(job: Job, op: Operation | undefined): op is Operation {
    return !!op && op.reasonCode === 'binance_position_limit' && op.state === 'rejected' && op.venue === 'binance'
      && op.leg === capacityLeg(job)?.index && job.legs[op.leg]?.binanceAutoLower === true
      && op.remoteId === null && op.venueStatus === null && op.averagePrice === null
      && op.identityMismatchAt == null && op.sentAt !== null && boundedFill(op) === 0n && originalOrder(job, op);
  }
  function capacityAccess(leg: Pick<PlannedLeg, 'venue'>) {
    return connectorFor(leg.venue).binanceLeverage ?? reject('binance_capacity', 'Binance 无法核实该合约的杠杆与持仓上限', 409);
  }
  async function readCapacity(leg: PlannedLeg) {
    return readBinanceCapacity(bindingStillValid(leg), leg.symbol);
  }
  async function readBinanceCapacity(binding: AccountBinding, symbol: string, parentSignal?: AbortSignal) {
    const api = capacityAccess(binding), at = now();
    try {
      const config = await callVenue('read', signal => api.read(binding, symbol, { signal }), undefined, parentSignal);
      return { config, at };
    } catch (error) { return readFailure(error); }
  }
  function assertCapacityOwner(job: PairJob) {
    const lock = db.prepare('SELECT 1 FROM locks WHERE resource=? AND job_id=?');
    for (const leg of job.legs) {
      const binding = bindingStillValid(leg);
      if (binding.accountId !== leg.accountId || connectorFor(leg.venue).matchesBinding?.(binding) === false) {
        reject('binding_changed', 'Binance 调档时双腿账户绑定已变化', 409);
      }
    }
    if (!lockResources(job).every(key => lock.get(key, job.id))) reject('binding_changed', '调档任务的合约锁已变化', 409);
  }

  /** Every adjustment is its own durable step. No order can follow a lost reply until an independent read proves the new tier. */
  async function reconcileAdjustment(job: PairJob): Promise<boolean> {
    const pending = job.binanceAdjustment!;
    let verifiedCap: string | null = null;
    try {
      const leg = capacityLeg(job) ?? reject('binance_capacity', '缺少原合约', 409);
      const { config, at } = await readCapacity(leg);
      assertCapacityOwner(job);
      if (config.isolated === pending.isolated && config.leverage === pending.target && now() <= at + budgets.sendQuoteMaxAgeMs) {
        // A tier may have changed mid-flight. Record the effective multiple, then recalculate before any order.
        verifiedCap = config.maxNotional;
      }
    } catch (error) {
      if (!(error instanceof ContractError) || error instanceof WriterLostError) throw error;
    }
    return write(() => {
      const current = readJob(job.id);
      if (FINAL_JOB.has(current.status) || current.binanceAdjustment?.state !== 'pending' || current.binanceAdjustment.count !== pending.count) return false;
      if (verifiedCap === null) {
        if (now() >= pending.startedAt + budgets.unresolvedGraceMs) {
          finish(current, 'attention', `Binance 调至 ${pending.target} 倍后的杠杆或持仓上限仍未核实，保留合约锁，停止发送`);
        }
        return false;
      }
      current.binanceAdjustment.state = 'verified';
      current.reason = null;
      saveJob(current);
      event(job.id, 'binance-leverage-verified', { message: `Binance 杠杆已从 ${pending.from} 倍降至 ${pending.target} 倍，当前持仓上限 ${verifiedCap} USDT` });
      return true;
    });
  }

  async function ensureCapacity(job: PairJob, leg: PlannedLeg, snapshot: AccountSnapshot, book: Quote,
    risk: Awaited<ReturnType<typeof readCapacity>>, hedgeQuantity?: string) {
    const { config, at } = risk, binding = bindingStillValid(leg), api = capacityAccess(leg);
    const opposite = positionOf(snapshot, leg.symbol, leg.side === 'long' ? 'short' : 'long');
    if (cmp(opposite, leg.binanceOpposite!) !== 0) reject('position_changed', 'Binance 反向持仓已变化，暂停调档和开仓', 409);
    const own = opsOf(job.id), previous = job.binanceAdjustment;
    const last = own.filter(op => op.leg === leg.index).sort((a, b) => attemptOf(a) - attemptOf(b)).at(-1);
    const source = limitRefusal(job, last) ? last.id : null;
    const forced = source !== null && source !== previous?.source;
    const until = Math.min(at, snapshot.receivedAt) + budgets.sendQuoteMaxAgeMs;
    if (now() > until) reject('venue_read_failed', 'Binance 持仓限额读取已过期', 409);
    const held = expectedPosition(job, leg.index, own), remaining = hedgeQuantity ?? unfilledOf(job, leg.index);
    const demand = binanceDemand(leg, config, book.ask, held, remaining);
    assertCapacityOwner(job);
    if (previous && (previous.state !== 'verified' || config.leverage > previous.target || config.isolated !== previous.isolated)) {
      reject('binance_capacity', 'Binance 调档后的账户设置已变化，未继续开仓', 409);
    }
    const needsChange = forced || cmp(config.maxNotional, demand.required) < 0;
    const evidence = (available?: string | null) => ({
      until,
      verifyAsk(ask: string) {
        if (cmp(ask, book.ask) <= 0) return;
        const latest = binanceDemand(leg, config, ask, held, remaining);
        if (cmp(config.maxNotional, latest.required) < 0) reject('price_moved', '签名期间 Binance 所需持仓额度上升，未发送首腿', 409);
        if (available !== undefined) latest.checkMargin(config.leverage, available, 'price_moved');
      },
    });
    if (!needsChange && !previous) return evidence();
    if (leg.binanceAutoLower !== true) reject('binance_capacity', 'Binance 持仓额度不足，旧规则未授权调档，未开仓', 409);
    if (needsChange && (previous?.count ?? 0) >= 3) reject('binance_capacity', 'Binance 已达本次开仓的 3 次自动调档上限', 409);
    const venue = connectorFor('binance');
    if (!venue.accountBalance) return reject('binance_capacity', '无法读取 Binance 可用保证金，未调整杠杆', 409);
    const [tiers, balance] = await Promise.all([
      needsChange ? callVenue('read', signal => api.tiers(binding, leg.symbol, { signal })) : [],
      callVenue('read', signal => venue.accountBalance!(binding, { signal })),
    ]).catch(readFailure);
    if (balance.accountId !== binding.accountId || balance.venue !== 'binance' || !['USD', 'USDT'].includes(balance.currency)) {
      reject('account_identity', 'Binance 调档保证金账户或币种不符', 409);
    }
    const target = needsChange ? demand.target(tiers) : config.leverage;
    demand.checkMargin(target, balance.available);
    if (!needsChange) return evidence(balance.available);

    // Tier and balance reads may have waited on the exchange. A concurrent close or new order must veto the write itself.
    await Promise.all(job.legs.map(async item => {
      const fresh = await readPairAccount(bindingStillValid(item), item.symbol, undefined, true);
      checkAccountFresh(fresh, now(), budgets.sendQuoteMaxAgeMs);
      const actual = checkLegAccount(item, fresh, 'open', own);
      const other = positionOf(fresh, item.symbol, item.side === 'long' ? 'short' : 'long');
      if (actual.positionMode !== item.positionMode || cmp(actual.baseline, expectedPosition(job, item.index, own)) !== 0 ||
          (item.venue === 'binance' && cmp(other, opposite) !== 0)) {
        reject('position_changed', `${VENUE_NAMES[item.venue]} 调档前持仓已变化，未调整杠杆`, 409);
      }
    }));
    const count = (previous?.count ?? 0) + 1;
    let pausedBeforeAdjustment = false;
    const check = () => {
      assertSendable();
      checkBook(book, now(), budgets.sendQuoteMaxAgeMs);
      const current = readJob(job.id);
      if (FINAL_JOB.has(current.status) || stopRequested(job.id) || now() > until ||
          (!hedgeQuantity && (current.leadWithdraw || now() >= current.deadlineAt))) {
        reject('binance_capacity', '任务停止、到期或依据过期，未调整杠杆', 409);
      }
      assertCapacityOwner(job);
      const ops = opsOf(job.id);
      if (ops.length !== own.length || ops.some(op => !SETTLED.has(op.state) || !originalOrder(job, op) || boundedFill(op) === null ||
          op.identityMismatchAt != null || op.releasedAt != null)) reject('binance_capacity', '原委托或成交量未核实，未调整杠杆', 409);
      if (!hedgeQuantity && current.holdNewSends) {
        // Only this local veto, before any order, can leave the paused rule resumable.
        pausedBeforeAdjustment = current.nativeRulePaused === true && ops.length === 0;
        reject(pausedBeforeAdjustment ? 'native_rule_paused' : 'binance_capacity', '已停止发送，未调整 Binance 杠杆', 409);
      }
      return current;
    };
    write(() => {
      const current = check();
      current.binanceAdjustment = { source, count, from: config.leverage, target, required: demand.required,
        isolated: config.isolated, startedAt: now(), state: 'pending' };
      current.reason = `Binance ${leg.symbol} ${source ? '收到 -2027，' : ''}正在从 ${config.leverage} 倍降至 ${target} 倍，核实 ${demand.required} USDT 持仓额度`;
      saveJob(current);
      event(job.id, 'binance-leverage-requested', { message: current.reason, source, count });
    });
    try {
      await callVenue('write', signal => api.lower(binding, leg.symbol, config, target, { signal, beforeSend() {
        const pending = check().binanceAdjustment;
        if (pending?.state !== 'pending' || pending.count !== count || pending.target !== target) reject('binance_capacity', '调档请求已失效', 409);
      } }));
    } catch (error) {
      if (error instanceof WriterLostError) throw error;
      if (error instanceof VenueError && (error.kind === 'not-sent' || error.kind === 'rejected')) {
        const message = `Binance 未能降至 ${target} 倍（${error.message.slice(0, 120)}）`;
        write(() => {
          const current = readJob(job.id);
          current.binanceAdjustment!.state = 'refused';
          saveJob(current);
          event(job.id, 'binance-leverage-refused', { message });
        });
        if (pausedBeforeAdjustment && error.kind === 'not-sent') reject('native_rule_paused', message, 409);
        reject('binance_capacity', message, 409);
      }
      // Transport loss is not a refusal. Only the following read-back can authorize the next order.
    }
    wakeNative(job);
    return reject('binance_adjusting', '等待核实 Binance 杠杆与持仓额度', 409);
  }

  /**
   * Final send guard of a lead order: both books fresh, both accounts where this job left them (the preview baseline before
   * the first order). A local chase lead posts on its own side, so only the hedge's taker price is held to its bound here;
   * its post price is checked by chaseTarget. Both books remain evidence until transmission.
   */
  async function guardLead(job: PairJob, leadQuantity?: string): Promise<SendEvidence> {
    const checkDeadline = () => {
      if (now() >= job.deadlineAt) reject('deadline', '任务已超过最长执行时间，未发送', 409);
    };
    checkDeadline();
    const orderRules = pairs[marketOfJob(job)].orders;
    const hasVar = job.legs.some(leg => leg.venue === 'variational');
    const protectedPair = job.market === 'native' && !!job.legs[0].nativeLead;
    const quoteQty = (leg: PlannedLeg) => leg.index === 0 && leadQuantity ? leadQuantity : unfilledOf(job, leg.index);
    const binance = capacityLeg(job);
    const [risk, checks] = await Promise.all([binance ? readCapacity(binance) : undefined, (async () => {
      if (!hasVar) {
        return Promise.all(job.legs.map(async leg => {
          const binding = bindingStillValid(leg);
          const [quote, snapshot] = await Promise.all([
            protectedPair ? readExecutionQuote(leg.venue, leg.symbol, undefined, undefined, job.legs.map(item => item.venue)) : readQuote(leg.venue, leg.symbol),
            (protectedPair ? readPairAccount : readAccount)(binding, leg.symbol, undefined, true),
            orderRules?.checkInstrument(job, leg, legRuleReads),
          ]);
          return { leg, quote, snapshot };
        }));
      }
      const readLeadQuote = (leg: PlannedLeg) => {
        checkDeadline();
        return readQuote(leg.venue, leg.symbol, leg.venue === 'variational' ? quoteQty(leg) : undefined);
      };
      const initial = await Promise.all(job.legs.map(async leg => {
        const binding = bindingStillValid(leg);
        const [snapshot, , quoteRead] = await Promise.all([
          readPairAccount(binding, leg.symbol, undefined, true),
          orderRules?.checkInstrument(job, leg, legRuleReads),
          readVariationalQuote(leg, readLeadQuote),
        ]);
        return { leg, snapshot, quoteRead };
      }));
      const quotes = await readPairQuotes(job.legs, readLeadQuote, initial.map(item => item.quoteRead));
      checkDeadline();
      const at = now();
      return Promise.all(initial.map(async ({ leg, snapshot }, index) => ({
        leg, quote: quotes[index]!,
        snapshot: accountSnapshotFresh(snapshot, at, budgets.sendQuoteMaxAgeMs) ? snapshot : await readPairAccount(bindingStillValid(leg), leg.symbol, undefined, true),
      })));
    })()]);
    const at = now();
    if (hasVar || protectedPair) checkDeadline();
    if (protectedPair && orderRules?.latestQuote) {
      for (const item of checks) {
        item.quote = orderRules.latestQuote(item.quote);
      }
    }
    // A stale or broken book is a refusal; two fresh books read too far apart (and stale books of native Variational pairs) are retried, like a failed read.
    for (const { quote } of checks) checkBook(quote, at, budgets.sendQuoteMaxAgeMs);
    if (!sameQuoteWindow(checks.map(check => check.quote), budgets.pairQuoteWindowMs)) reject('quote_window', `两腿盘口时间相差超过 ${budgets.pairQuoteWindowMs} 毫秒${quoteWindowDetail(checks.map(check => check.quote))}，暂不发送`, 409);
    // This job's own orders may still show in a snapshot read just after they ended.
    const own = opsOf(job.id);
    for (const { leg, quote, snapshot } of checks) {
      if (hasVar || protectedPair) checkAccountFresh(snapshot, at, budgets.sendQuoteMaxAgeMs);
      const price = leg.orderSide === 'buy' ? quote.ask : quote.bid, bound = leg.priceBound ?? null;
      orderRules?.checkLeadBudget(job, leg, () => legNotional({ ...leg, quote }), quote);
      const posting = leg.index === 0 && leg.orderType === 'local-chase';
      if (!posting && bound !== null && (leg.orderSide === 'buy' ? cmp(price, bound) > 0 : cmp(price, bound) < 0)) reject('price_moved', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 盘口 ${price} 已越过价格保护界限 ${bound}，未发送`, 409);
      const { baseline, positionMode } = checkLegAccount({ ...leg, quantity: unfilledOf(job, leg.index) }, snapshot, job.action, own);
      if (cmp(baseline, expectedPosition(job, leg.index, own)) !== 0 || positionMode !== leg.positionMode) reject('position_changed', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 持仓已变化，请重新预览`, 409);
    }
    const books = checks.map(check => check.quote);
    const increasePosition = (index: 0 | 1) => {
      const fills = own.filter(op => op.leg === index && !isZero(op.filledQuantity));
      return { quantity: expectedPosition(job, index, own),
        lastFillAt: fills.length ? Math.max(...fills.map(op => op.lastCheckedAt ?? op.sentAt ?? op.preparedAt)) : null };
    };
    const increase = job.legs[0].nativeIncrease ? [increasePosition(0), increasePosition(1)] as const : undefined;
    const execution = protectedPair ? orderRules?.checkExecution?.(job, [books[0]!, books[1]!], increase) : undefined;
    const capacity = risk && binance
      ? await ensureCapacity(job, binance, checks[binance.index]!.snapshot, books[binance.index]!, risk) : undefined;
    return {
      books,
      execution: execution && {
        ...execution,
        verify() {
          execution.verify();
          const latest = books.map(book => orderRules?.latestQuote?.(book) ?? book);
          if (latest.every((book, i) => book === books[i])) return;
          if (!sameQuoteWindow(latest, budgets.pairQuoteWindowMs)) reject('quote_window', '签名期间两所盘口已不同窗', 409);
          for (const leg of job.legs) {
            const quote = latest[leg.index]!;
            checkBook(quote, now(), budgets.sendQuoteMaxAgeMs);
            orderRules?.checkLeadBudget(job, leg, () => legNotional({ ...leg, quote }), quote);
          }
          if (binance) capacity?.verifyAsk(latest[binance.index]!.ask);
          const revised = orderRules?.checkExecution?.(job, [latest[0]!, latest[1]!], increase);
          if (!revised || (job.action === 'open'
            ? cmp(execution.limit, revised.limit) > 0 || cmp(execution.limit, revised.worst) < 0
            : cmp(execution.limit, revised.limit) < 0 || cmp(execution.limit, revised.worst) > 0)) {
            reject('price_moved', '签名期间可成交价格已变化，原限价不再满足价差条件', 409);
          }
        },
      },
      accountsValidUntil: hasVar || protectedPair || risk
        ? Math.min(capacity?.until ?? Infinity, Math.min(...checks.map(({ snapshot }) => snapshot.receivedAt)) + budgets.sendQuoteMaxAgeMs) : undefined,
    };
  }
  /**
   * Final send guard of a rebalance order: its book fresh and inside the preview bound, its account where the preview left it,
   * and the other leg, which the quantity was worked out against, still supporting the confirmed direction and size.
   */
  async function guardRebalance(job: RebalanceJob): Promise<Quote[]> {
    if (now() >= job.deadlineAt) reject('deadline', '任务已超过最长执行时间，未发送', 409);
    if ('single' in job.rebalance || job.market === 'native') return reject('rebalance_target', '调平任务归属不符', 409);
    const leg = job.legs[0], counter = job.rebalance.counter, binding = bindingStillValid(leg);
    const [quote, otherQuote, targetRules, counterRules, snapshot, counterSnapshot] = await Promise.all([
      readQuote(leg.venue, leg.symbol), readQuote(leg.venue, counter.symbol), readInstrument(leg.venue, leg.symbol), readInstrument(leg.venue, counter.symbol),
      readAccount(binding, leg.symbol), readAccount(binding, counter.symbol),
    ]);
    const sizing = ['contractSize', 'tickSize', 'quantityStep', 'minQuantity', 'maxQuantity', 'maxMarketQuantity', 'minNotional'] as const;
    if (targetRules.catalogVersion !== leg.instrument.catalogVersion || sizing.some(key => cmp(targetRules[key], leg.instrument[key]) !== 0)) {
      reject('instrument_changed', '调平合约规格已变化，请重新预览', 409);
    }
    const books = [quote, otherQuote], at = now();
    for (const book of books) checkBook(book, at, budgets.sendQuoteMaxAgeMs);
    if (!sameQuoteWindow(books, budgets.pairQuoteWindowMs)) reject('quote_window', '调平两腿盘口不在同一时间窗，请重新预览', 409);
    const price = leg.orderSide === 'buy' ? quote.ask : quote.bid, bound = leg.priceBound ?? null;
    if (bound !== null && (leg.orderSide === 'buy' ? cmp(price, bound) > 0 : cmp(price, bound) < 0)) reject('price_moved', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 盘口 ${price} 已越过价格保护界限 ${bound}，未发送`, 409);
    const own = opsOf(job.id);
    const { baseline, positionMode } = checkLegAccount({ ...leg, quantity: unfilledOf(job, 0) }, snapshot, job.action, own);
    if (cmp(baseline, expectedPosition(job, 0)) !== 0 || positionMode !== leg.positionMode) reject('position_changed', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 持仓已变化，调平委托未发送；请重新预览`, 409);
    const name = `${VENUE_NAMES[leg.venue]} ${counter.symbol}`;
    if (cmp(positionOf(counterSnapshot, counter.symbol, counter.side), counter.quantity) !== 0 || !isZero(positionOf(counterSnapshot, counter.symbol, counter.side === 'long' ? 'short' : 'long'))
      || counterSnapshot.positionModes[counter.symbol] !== counter.positionMode) reject('position_changed', `${name}（另一腿）持仓已变化，调平委托未发送；请重新预览`, 409);
    if (counterSnapshot.openOrders.some(order => order.symbol === counter.symbol)) reject('external_orders', `${name} 存在本任务之外的活动委托`, 409);
    if (!rebalance.stillFits(job.rebalance.method, leg, [
      rebalanceRead(leg.symbol, targetRules, quote, snapshot),
      rebalanceRead(counter.symbol, counterRules, otherQuote, counterSnapshot),
    ])) {
      reject('rebalance_changed', '当前两腿盘口已不支持原先确认的调平方向或数量，请重新预览', 409);
    }
    requireRebalanceAuthority(leg.venue, leg.accountKey, [
      { symbol: leg.symbol, long: positionOf(snapshot, leg.symbol, 'long'), short: positionOf(snapshot, leg.symbol, 'short'), contractSize: targetRules.contractSize },
      { symbol: counter.symbol, long: positionOf(counterSnapshot, counter.symbol, 'long'), short: positionOf(counterSnapshot, counter.symbol, 'short'), contractSize: counterRules.contractSize },
    ]);
    return books;
  }
  /** What this job has yet to fill on a leg; a close needs at least that much position left. */
  function unfilledOf(job: Job, index: 0 | 1): string {
    const left = sub(legAt(job, index).quantity, add('0', ...opsOf(job.id).filter(item => item.leg === index).map(item => item.filledQuantity)));
    return cmp(left, '0') > 0 ? left : '0';
  }
  /**
   * Where a local chase lead posts: its own side's best price, held inside its chase bound (the leg's limit, else the
   * preview bound) and, for a sell, under its ceiling. A price that would take liquidity is refused, never sent.
   */
  function chaseTarget(leg: PlannedLeg, quote: Pick<Quote, 'bid' | 'ask'>, executionBound?: string): string {
    let bound = leg.limitPrice ?? leg.priceBound ?? reject('chase_unsupported', '本地追价缺少追价界限，未发送', 409);
    if (executionBound !== undefined) {
      bound = leg.orderSide === 'buy'
        ? (cmp(executionBound, bound) < 0 ? executionBound : bound)
        : (cmp(executionBound, bound) > 0 ? executionBound : bound);
    }
    let price: string;
    if (leg.orderSide === 'buy') price = cmp(quote.bid, bound) < 0 ? quote.bid : bound;
    else {
      price = cmp(quote.ask, bound) > 0 ? quote.ask : bound;
      if (leg.chaseCeiling && cmp(price, leg.chaseCeiling) > 0) price = leg.chaseCeiling;
    }
    if (leg.orderSide === 'buy' ? cmp(price, quote.ask) >= 0 : cmp(price, quote.bid) <= 0) reject('price_moved', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 挂 ${price} 会立即成交（盘口 ${quote.bid} / ${quote.ask}），暂不挂单`, 409);
    return price;
  }
  /**
   * The hedge reduces the lead's exposure: only the account basis that decides its quantity is required (L084).
   * A resumed hedge expects the preview baseline moved by the fills of this job's earlier hedge orders.
   */
  async function guardHedge(job: PairJob, quantity: string, fastUntil: number | null, adjust = false): Promise<SendEvidence> {
    const [lead, leg] = job.legs, binding = bindingStillValid(leg);
    const leadBinding = fastUntil === null ? bindingStillValid(lead) : null;
    const orderRules = pairs[marketOfJob(job)].orders;
    const readLead = async (active: AccountBinding) => {
      // Gate positions are expressed in contracts. Refresh the multiplier before converting them.
      if (lead.venue === 'gate') await orderRules?.checkInstrument(job, lead, legRuleReads, { basisOnly: true });
      return readPairAccount(active, lead.symbol, undefined, true);
    };
    // A delayed hedge can itself open an unpaired position after an external close.
    // Keep the fast path independent of the lead venue for immediate risk reduction.
    const [snapshot, leadSnapshot, , risk, book] = await Promise.all([
      leadBinding ? readPairAccount(binding, leg.symbol, undefined, true) : readAccount(binding, leg.symbol, undefined, true),
      leadBinding ? readLead(leadBinding) : undefined,
      orderRules?.checkInstrument(job, leg, legRuleReads, { hedgeQuantity: quantity }),
      adjust ? readCapacity(leg) : undefined,
      adjust ? legRuleReads.freshBook(leg.venue, leg.symbol) : undefined,
    ]);
    if (fastUntil !== null && now() > fastUntil) return guardHedge(job, quantity, null);
    // This job's own orders may still show in a snapshot read just after they ended (as in guardLead): a chasing hedge's post cancelled a moment ago.
    const own = opsOf(job.id);
    const { baseline, positionMode } = checkLegAccount({ ...leg, quantity: '0' }, snapshot, job.action, own);
    if (cmp(baseline, expectedPosition(job, 1, own)) !== 0 || positionMode !== leg.positionMode) reject('position_changed', `${VENUE_NAMES[leg.venue]} ${leg.symbol} 持仓已变化，对冲腿未发送`, 409);
    if (!leadSnapshot) return { books: [], accountsValidUntil: fastUntil! };
    const at = now();
    for (const account of [leadSnapshot, snapshot]) checkAccountFresh(account, at, budgets.sendQuoteMaxAgeMs);
    const actual = checkLegAccount({ ...lead, quantity: '0' }, leadSnapshot, job.action, own);
    if (cmp(actual.baseline, expectedPosition(job, 0, own)) !== 0 || actual.positionMode !== lead.positionMode) {
      reject('position_changed', '首腿实际持仓与已确认成交不符，暂不补发对冲腿', 409);
    }
    if (book) checkBook(book, at, budgets.sendQuoteMaxAgeMs);
    const capacity = risk && book ? await ensureCapacity(job, leg, snapshot, book, risk, quantity) : undefined;
    return { books: book ? [book] : [], recovery: true, accountsValidUntil: Math.min(capacity?.until ?? Infinity, Math.min(leadSnapshot.receivedAt, snapshot.receivedAt) + budgets.sendQuoteMaxAgeMs) };
  }
  const legRuleReads: LegRuleReads = {
    instrument: (venue, symbol) => readInstrument(venue, symbol, undefined, venue === 'gate'),
    async freshBook(venue, symbol) {
      const quote = await readQuote(venue, symbol);
      checkBook(quote, now(), budgets.sendQuoteMaxAgeMs);
      return quote;
    },
    checkQuantity,
  };

  async function send(job: Job, index: 0 | 1, quantity: string, attempt = 0, lead: { batch: number; price: string | null; evidence?: SendEvidence } = { batch: 0, price: null }): Promise<void> {
    const leg = legAt(job, index);
    const op = preparePlacement(leg, { jobId: job.id, index, quantity, attempt, batch: lead.batch, price: lead.price,
      clientOrderId: clientOrderIdFor(job, index, attempt), now });
    inFlight.add(op.id);
    try { await sendPrepared(job, index, op, lead.evidence); } finally { inFlight.delete(op.id); }
  }
  async function sendPrepared(job: Job, index: 0 | 1, op: Operation, evidence?: SendEvidence): Promise<void> {
    const leg = legAt(job, index), { request } = op;
    const binding = commitPlacement(op, {
      db, write, now, saveJob, saveOp,
      currentJob() {
        const current = readJob(job.id);
        // A takeover may still hedge. Earlier orders on this leg must already be settled.
        const earlier = opsOf(job.id).filter(item => item.leg === index);
        if (FINAL_JOB.has(current.status) || (index === 0 && (current.holdNewSends || !!current.peerHalt)) || stopRequested(job.id)
          || earlier.some(item => attemptOf(item) >= attemptOf(op) || !SETTLED.has(item.state))) reject('send_superseded', '任务状态已变化，本次不发送', 409);
        return current;
      },
      binding: () => bindingStillValid(leg),
      recordPrepared: () => event(job.id, 'operation-prepared', { op: op.id, leg: index, quantity: request.quantity, ...evidence?.execution?.detail }),
    });
    let report: OrderReport | null = null, strategyId: string | null = null, failure: unknown = null;
    // Connectors wrap guard errors. Preserve a pre-send reason only if they confirm no write was sent.
    let beforeSendReason: VenueError['reasonCode'] | undefined;
    let increaseConflict: string | undefined;
    const beforeSend = () => {
      beforeSendReason = undefined;
      increaseConflict = undefined;
      assertWriter();
      if (draining && index === 0) {
        if (job.market === 'native') beforeSendReason = 'pre_send_transient';
        throw new VenueError('not-sent', '服务正在停止，不再发出新的首腿委托');
      }
      const current = readJob(job.id);
      if (stopRequested(job.id) || FINAL_JOB.has(current.status)) throw new VenueError('not-sent', '任务已停止或结束，不再发出新委托');
      if (index === 0 && current.nativeRulePaused) {
        beforeSendReason = 'pre_send_transient';
        throw new VenueError('not-sent', '原生规则暂停，未发送首腿委托');
      }
      if (evidence) {
        const at = now();
        if (index === 0 && at >= current.deadlineAt && !current.holdNewSends && !current.peerHalt && !current.leadWithdraw) {
          if (current.market === 'native') beforeSendReason = 'pre_send_transient';
          throw new VenueError('not-sent', '任务已超过最长执行时间，未发送委托');
        }
        if ((index === 0 || isPostedHedge(op)) && (at >= current.deadlineAt || current.holdNewSends || current.peerHalt || current.leadWithdraw)) {
          throw new VenueError('not-sent', '任务已停止、到期或不再允许发出新委托');
        }
        if (isPostedHedge(op) && isPair(current) && hedgeChaseTimedOut(current, at)) throw new VenueError('not-sent', '对冲腿本段追价已到时限');
        if (evidence.accountsValidUntil !== undefined && at > evidence.accountsValidUntil) {
          if (index === 0 && current.market === 'native') beforeSendReason = 'pre_send_transient';
          throw new VenueError('not-sent', '账户快照已过期，未发送委托');
        }
        try {
          for (const book of evidence.books) checkBook(book, at, budgets.sendQuoteMaxAgeMs);
          evidence.execution?.verify();
          if (isPair(current) && current.binanceAdjustment) {
            if (current.binanceAdjustment.state !== 'verified') reject('binance_capacity', 'Binance 调档未核实', 409);
            assertCapacityOwner(current);
          }
          if ((index === 0 || evidence.recovery) && isPair(current)) {
            for (const leg of current.legs) {
              const connector = venues.get(leg.venue);
              const active = bindingStillValid(leg);
              if (connector?.matchesBinding && !connector.matchesBinding(active)) {
                reject('binding_changed', `${VENUE_NAMES[leg.venue]} 账户绑定暂不可用，未发送${index === 0 ? '首腿' : '对冲腿'}委托`, 409);
              }
            }
          }
        }
        catch (error) {
          if (index === 0 && current.market === 'native' && error instanceof ContractError) {
            if (pairs.native.orders?.leadEndCode(error.code) === 'native_quote') beforeSendReason = 'quote_unavailable';
            if (error.code === 'price_moved') beforeSendReason = 'price_moved';
            if (error.code === 'native_budget') beforeSendReason = 'pre_send_transient';
            if (current.legs[0].nativeIncrease) {
              if (error.code === 'native_increase_changed') increaseConflict = error.message;
              if (error.code === 'venue_read_failed' && current.legs[0].nativeLead?.automatic) beforeSendReason = 'pre_send_transient';
            }
          }
          throw new VenueError('not-sent', error instanceof Error ? error.message : '盘口已失效');
        }
      }
    };
    const place = () => placePrepared(leg, binding, request, {
      call: call => callVenue('write', call), connectorFor, chaseConnector, beforeSend,
    });
    try {
      if (request.type === 'chase') strategyId = parseStrategyAck(await place()).strategyId;
      else report = parseOrderReport(await place(), request, null, { matchClientOrderId: hasClientOrderId(leg.venue) });
    } catch (error) { failure = error; }
    const ackAt = now();
    if (strategyId !== null) {
      const acked = strategyId;
      write(() => { const current = readOp(op.id); if (current.state !== 'sending') return; Object.assign(current, { ackStrategyId: acked, ackAt }); saveOp(current); });
    }
    const ack = strategyId === null ? null : await checkAck(op, binding, strategyId, ackAt);
    const settled = writeOrderReceipt(op, failure instanceof OrderFillFloor ? failure : report, () => {
      const current = readOp(op.id);
      if (current.state !== 'sending') return null;
      // An id some other operation already holds cannot name this create; the answer is as good as none.
      const answer = strategyId !== null && claimedStrategies().has(strategyId) ? { orphan: `回报的策略编号 ${strategyId} 已被其他委托认领` } : ack;
      if (report) applyReport(current, report);
      else if (failure instanceof OrderOwnerConflict && current.venue === 'bitget') {
        current.state = 'unknown';
        holdOrderOwnerConflict(job, current);
      }
      else if (failure instanceof OrderFillFloor && current.venue === 'bitget') keepFillFloor(current, failure);
      else if (answer && 'report' in answer) applyStrategy(current, answer.report);
      else if (answer && 'unread' in answer) Object.assign(current, { state: 'open', remoteId: strategyId, strategyStatus: null, identityVerifiedAt: null, lastCheckedAt: now(), note: answer.unread });
      else if (failure instanceof VenueError && failure.kind === 'not-sent') {
        const reasonCode = beforeSendReason ?? failure.reasonCode;
        if (increaseConflict) {
          const blocked = readJob(job.id);
          blocked.nativeIncreaseConflict = increaseConflict;
          saveJob(blocked);
        }
        Object.assign(current, { state: 'not-sent', note: failure.message.slice(0, 200), ...(reasonCode ? { reasonCode } : {}) });
      }
      else if (failure instanceof VenueError && failure.kind === 'rejected') Object.assign(current, {
        state: 'rejected', note: failure.message.slice(0, 200), ...(failure.reasonCode ? { reasonCode: failure.reasonCode } : {}),
      });
      // Any other outcome, including a report that fails validation, leaves the result unknown.
      else if (isStrategy(current)) Object.assign(current, { state: 'unknown', note: `追价策略创建结果未知（${answer && 'orphan' in answer ? answer.orphan : failure instanceof Error ? failure.message.slice(0, 120) : '无回报'}）；交易所无客户编号，不重发` });
      else if (!hasClientOrderId(current.venue)) Object.assign(current, { state: 'unknown', note: `${VENUE_NAMES[current.venue]} 委托结果未知（接口无客户订单号，不自动重发）：${failure instanceof Error ? failure.message.slice(0, 140) : '无回报'}` });
      else Object.assign(current, { state: 'unknown', note: `结果未知：${failure instanceof Error ? failure.message.slice(0, 160) : '无回报'}` });
      saveOp(current);
      event(job.id, 'operation-sent', { op: op.id, state: current.state, filled: current.filledQuantity, ...(strategyId !== null ? { strategyId } : {}) });
      return current.state as OpState;
    });
    if (settled === 'open' && report?.status === 'acknowledged') await reconcile(job, readOp(op.id));
    // A later positive terminal fill also needs prompt hedging or settlement.
    // Unconfirmed retries and zero fills must not feed a dispatch loop.
    if (attemptOf(op) === 0) wakeNative(job);
    else if (job.market === 'native' && job.legs[0].nativeLead) {
      const latest = readOp(op.id);
      if (SETTLED.has(latest.state) && cmp(latest.filledQuantity, '0') > 0) wakeNative(job);
    }
  }
  type AckCheck = { report: StrategyReport } | { orphan: string } | { unread: string };
  /**
   * An acknowledged id is taken only once a read shows it names this create; an id that names another strategy or none
   * is as good as no answer. A failed read keeps the id, but it is never stopped until a read verifies it.
   */
  async function checkAck(op: Operation, binding: AccountBinding, strategyId: string, ackAt: number): Promise<AckCheck> {
    if (claimedStrategies().has(strategyId)) return { orphan: `回报的策略编号 ${strategyId} 已被其他委托认领` };
    try {
      const value = await callVenue('read', signal => chaseConnector(op.venue).queryStrategy(binding, strategyId, { signal, symbol: op.request.symbol }));
      if (value === null) return { orphan: `交易所查无回报的策略编号 ${strategyId}` };
      const report = parseStrategyReport(value, { ...strategyIdentity(op), strategyId });
      if (outsideAck(op, report.createdAt, ackAt, budgets.adoptSkewMs)) return { orphan: `回报的策略编号 ${strategyId} 的创建时间不在本委托发送时段内` };
      return { report };
    } catch (error) {
      if (error instanceof ContractError && error.code === 'strategy_identity') return { orphan: `回报的策略编号 ${strategyId} 经查询与本委托身份不一致` };
      return { unread: `回报的策略编号 ${strategyId} 暂未能查询核对身份（${error instanceof Error ? error.message.slice(0, 120) : '未知'}），核对前不发送停止` };
    }
  }

  /** A paused strategy or one awaiting child settlement still needs reconciliation. */
  function applyStrategy(op: Operation, report: StrategyReport, reviewingQuantities = false): void {
    if ((!reviewingQuantities || boundedFill(op) !== null) && cmp(report.filledQuantity, op.filledQuantity) < 0) reject('report_regressed', '策略回报的成交数量回退，保留原状态', 409);
    // An ended strategy never runs again; a stale report saying otherwise would bring back stops and restart the children wait.
    if (op.strategyStatus === 'terminal' && report.status !== 'terminal') reject('report_regressed', '策略回报的状态从已结束回退，保留原状态', 409);
    const settled = report.status === 'terminal' && report.childrenSettled;
    const state: OpState = settled ? (cmp(report.filledQuantity, op.request.quantity) === 0 ? 'filled' : 'canceled') : 'open';
    const lagging = report.status === 'terminal' && !report.childrenSettled;
    if (report.status === 'working') op.verifiedWorking = true;
    Object.assign(op, { state, remoteId: report.strategyId, filledQuantity: report.filledQuantity, averagePrice: report.averagePrice, strategyStatus: report.status, childrenSettled: report.childrenSettled,
      childrenWaitSince: lagging ? op.childrenWaitSince ?? now() : null, identityVerifiedAt: now(), lastCheckedAt: now(), absentChecks: 0, absentAt: null });
    noteReportedShortLead(op);
  }
  function keepFillFloor(op: Operation, error: OrderFillFloor) {
    if (op.venue !== 'bitget' || (op.remoteId !== null && op.remoteId !== error.remoteId)) return;
    const prior = op.cancelEvidence;
    op.cancelEvidence = {
      updatedAt: Math.max(prior?.updatedAt ?? 0, error.floor.updatedAt),
      filledQuantity: prior && cmp(prior.filledQuantity, error.floor.filledQuantity) > 0 ? prior.filledQuantity : error.floor.filledQuantity,
    };
    op.remoteId = error.remoteId;
    op.state = 'open';
    op.absentChecks = 0;
    op.absentAt = null;
    op.note = '原单存在成交记录，尚未全部核清';
  }
  function retainCancelEvidence(op: Operation, report: OrderReport): void {
    op.cancelEvidence = mergeCancelEvidence(op.cancelEvidence, report);
    if (op.cancelEvidence.nonIoc) op.reasonCode = 'non_ioc';
    op.state = 'open';
    op.remoteId = report.remoteId;
    op.absentChecks = 0;
    op.absentAt = null;
    op.lastCheckedAt = now();
    op.note = '回报仍待核对原单时标和累计成交';
  }

  // Place, lookup and both cancellation receipts share a single transaction
  // boundary. A failed operation/event write must not erase an observed fill.
  // Retry only the evidence, never the transport, accounting or callbacks.
  function writeOrderReceipt<T>(op: Operation, report: OrderReport | OrderFillFloor | null, commit: () => T, lookupJob?: Job): T {
    if (!report || (op.venue !== 'binance' && op.venue !== 'aster' && op.venue !== 'bitget')) return write(commit);
    try {
      return write(commit);
    } catch (error) {
      if (error instanceof WriterLostError || error instanceof OrderOwnerConflict) throw error;
      write(() => {
        const current = readOp(op.id);
        if (current.jobId !== op.jobId || current.venue !== op.venue || current.request.type === 'chase'
          || SETTLED.has(current.state) || current.releasedAt != null || current.identityMismatchAt != null || current.nativeManualAt != null) return;
        const latest = readJob(current.jobId);
        // A hand-off during I/O still vetoes the retry. A read started after that same
        // hand-off may preserve only the original order's evidence, never its accounting.
        if (latest.acknowledgedAt != null && (!lookupJob || latest.market !== 'native' || latest.status !== 'attention'
          || latest.action !== 'close' || current.venue !== 'bitget' || latest.acknowledgedAt !== lookupJob.acknowledgedAt
          || latest.id !== lookupJob.id || !originalOrder(latest, current))) return;
        if (report instanceof OrderFillFloor) keepFillFloor(current, report);
        else retainCancelEvidence(current, parseOrderReport(report, current.request, current.remoteId));
        saveOp(current);
      });
      throw error;
    }
  }

  function applyReport(op: Operation, report: OrderReport, reviewingQuantities = false): boolean {
    if (op.varOrderIdentity && (!report.varOrderIdentity || report.varOrderIdentity.source !== op.varOrderIdentity.source || !sameVarOrder(op.varOrderIdentity, report.varOrderIdentity))) {
      reject('report_identity', 'Variational 回报与原委托编号字段不符，保留原单待核对', 409);
    }
    if (!meetsCancelEvidence(op.cancelEvidence, report)) {
      retainCancelEvidence(op, report);
      return false;
    }
    // Cumulative fills never go backwards; a lower count is a stale or foreign answer.
    if ((!reviewingQuantities || boundedFill(op) !== null) && cmp(report.filledQuantity, op.filledQuantity) < 0) reject('report_regressed', '委托回报的成交数量回退，保留原状态', 409);
    if (op.venueStatus === 'fill-observed' && cmp(report.filledQuantity, op.filledQuantity) === 0 && report.averagePrice !== op.averagePrice) {
      reject('report_regressed', 'Variational 同一累计成交量的均价与已核对回报冲突', 409);
    }
    const state: OpState = report.status === 'filled' ? 'filled' : report.terminal ? (report.status === 'rejected' && isZero(report.filledQuantity) ? 'rejected' : 'canceled') : 'open';
    const working = report.status === 'new' || report.status === 'partially-filled';
    // Track the last verified working state even if it predates the first cancel.
    // A later read may return a stale terminal between the DELETE and a newer NEW.
    if (working && (op.venue === 'binance' || op.venue === 'aster' || op.venue === 'bitget')) {
      op.cancelEvidence = mergeCancelEvidence(op.cancelEvidence, report);
    }
    if (working) op.verifiedWorking = true;
    if (op.cancelEvidence?.nonIoc && isZero(report.filledQuantity)) op.reasonCode = 'non_ioc';
    else if (report.reasonCode) op.reasonCode = report.reasonCode;
    if (report.varOrderIdentity) op.varOrderIdentity = report.varOrderIdentity;
    Object.assign(op, { state, remoteId: report.remoteId, filledQuantity: report.filledQuantity, averagePrice: report.averagePrice, venueStatus: report.status, lastCheckedAt: now(), absentChecks: 0, absentAt: null });
    noteReportedShortLead(op);
    return working;
  }

  // ---- reconciliation ----------------------------------------------------------
  const orderEvidence = createOrderEvidenceReader({ callVenue, connectorFor, chaseConnector, hasClientOrderId });
  function legacyVarCreateWindow(op: Operation) {
    if (op.venue !== 'variational' || op.varOrderIdentity || !op.remoteId || op.sentAt == null || !Number.isSafeInteger(op.sentAt)
      || !Number.isSafeInteger(op.preparedAt) || op.preparedAt <= 0 || op.sentAt < op.preparedAt) return;
    // Ordinary-order receipts and this event were committed together even before typed IDs were stored.
    const rows = db.prepare(`SELECT at, json_extract(json,'$.state') IN ('open','filled','canceled','rejected') AS accepted
      FROM events WHERE job_id=? AND type='operation-sent' AND json_extract(json,'$.op')=? LIMIT 2`).all(op.jobId, op.id);
    const at = rows[0]?.at;
    if (rows.length !== 1 || rows[0].accepted !== 1 || typeof at !== 'number' || !Number.isSafeInteger(at) || at < op.sentAt) return;
    return { from: op.sentAt - budgets.adoptSkewMs, to: at + budgets.adoptSkewMs };
  }
  const createSettledAt = (op: Operation): number => {
    const requestValidityMs = venues.get(op.venue)?.capabilities.requestValidityMs ?? 0;
    return (op.sentAt ?? op.preparedAt) + Math.max(budgets.createObserveMs, budgets.callTimeoutMs + budgets.createArrivalMarginMs, requestValidityMs + budgets.createArrivalMarginMs);
  };

  /**
   * A prepared or sending row that this process is not sending was interrupted by a failed write.
   * prepared never reached transport (the sending mark commits first); sending may have.
   */
  function recoverIdle(op: Operation): void {
    if (inFlight.has(op.id) || (op.state !== 'prepared' && op.state !== 'sending')) return;
    if (op.state === 'sending' && now() - (op.sentAt ?? op.preparedAt) < budgets.callTimeoutMs) return;
    write(() => {
      const current = readOp(op.id);
      if (inFlight.has(current.id)) return;
      const recovered = interruptedPlacement(current, 'idle', hasClientOrderId);
      if (!recovered) return;
      Object.assign(current, recovered);
      saveOp(current); event(op.jobId, 'operation-recovered', { op: op.id, state: current.state });
    });
  }

  // The automatic budget and manual follow-ups protect the same historical order.
  function reserveHandoffRead(op: Operation) {
    if (op.handoffReading) {
      // Never infer safety from an absent, expired or unrelated audit entry.
      const row = typeof op.handoffReading === 'string' && db.prepare(
        "SELECT json FROM events WHERE job_id=? AND type='handoff-evidence' AND json_extract(json,'$.attempt')=? LIMIT 1"
      ).get(op.jobId, op.handoffReading);
      const saved = row && JSON.parse(String(row.json));
      if (!saved || saved.binding !== digest([op.id, op.clientOrderId, op.request, op.remoteId, op.cancelEvidence, op.handoffStrategyFloor])) op.handoffIncomplete = true;
      else if (saved.conflict) {
        op.identityMismatchAt = now();
        op.note = '原号身份冲突，已按独立留证恢复隔离';
      } else {
        if (saved.remoteId) op.remoteId = saved.remoteId;
        if (saved.floor) op.cancelEvidence = saved.floor;
        if (saved.strategyFloor) op.handoffStrategyFloor = saved.strategyFloor;
      }
    }
    op.handoffReading = randomUUID();
  }

  // Separate from accounting and the event transaction. Even a rollback after a
  // terminal read must leave a durable floor for the next operator after restart.
  function checkpointHandoff(job: Job, op: Operation, report: OrderReport | StrategyReport | OrderFillFloor | 'conflict') {
    if (!op.handoffReading || job.acknowledgedAt == null || job.market === 'native') return true;
    const save = (backup = false) => write(() => {
      const latest = readJob(job.id), current = readOp(op.id);
      if (latest.status !== 'attention' || latest.acknowledgedAt !== job.acknowledgedAt
        || !current.handoffReading || current.handoffReview?.requestId !== op.handoffReview?.requestId
        || !originalOrder(latest, current) || digest(current) !== digest(op))
        return reject('handoff_changed', '原委托已变化，请刷新复核', 409);
      const persist = () => {
        if (!backup) return saveOp(current);
        event(job.id, 'handoff-evidence', {
          attempt: op.handoffReading, binding: digest([op.id, op.clientOrderId, op.request, op.remoteId, op.cancelEvidence, op.handoffStrategyFloor]),
          conflict: current.identityMismatchAt != null, remoteId: current.remoteId,
          floor: current.cancelEvidence, strategyFloor: current.handoffStrategyFloor,
        });
      };
      if (report === 'conflict') {
        current.identityMismatchAt = current.lastCheckedAt = now();
        current.note = '原号身份冲突，请在原交易所核对委托、策略及逐笔成交';
        delete current.handoffReading;
        persist();
        return false;
      }
      let covered = true;
      if (report instanceof OrderFillFloor) keepFillFloor(current, report);
      else if ('strategyId' in report) {
        covered = !current.handoffStrategyFloor || cmp(report.filledQuantity, current.handoffStrategyFloor) >= 0;
        if (covered) current.handoffStrategyFloor = report.filledQuantity;
      } else {
        current.cancelEvidence = mergeCancelEvidence(current.cancelEvidence, report);
        current.remoteId = report.remoteId;
      }
      delete current.handoffReading;
      if (current.handoffReview) current.handoffReview.result = '已留存原单成交下限，请再核对终态及累计量';
      persist();
      return covered && !current.handoffIncomplete;
    });
    try { return save(); }
    catch (error) {
      if (error instanceof WriterLostError || error instanceof ContractError) throw error;
      save(true); // Independent audit channel. Never repeat the read or accounting here.
      throw error;
    }
  }

  /** Returns true only when this read verified the original order and found it still open. */
  async function reconcile(job: Job, op: Operation, verifyBinding?: () => void): Promise<boolean | void> {
    if (job.market === 'native' || job.status !== 'attention' || job.acknowledgedAt != null)
      return reconcileOriginal(job, op, verifyBinding);
    // Includes the read after stopStrategy, whether initiated by adoption or the jobs loop.
    if (readJob(job.id).acknowledgedAt != null) return;
    attentionReads.set(op.id, { job, op });
    try {
      const open = await reconcileOriginal(job, op, verifyBinding);
      if (op.handoffReading) write(() => {
        const result = readOp(op.id);
        if (result.handoffReading !== op.handoffReading) return;
        delete result.handoffReading;
        saveOp(result);
      });
      return open;
    } finally { attentionReads.delete(op.id); }
  }

  async function reconcileOriginal(job: Job, op: Operation, verifyBinding?: () => void): Promise<boolean | void> {
    // A released create has nothing the venue can be asked about, and its release note must stay.
    if (op.releasedAt != null) return;
    const leg = legAt(job, op.leg), row = accountFor(leg.venue);
    // Reconciling on another principal could find nothing and wrongly conclude not-created.
    const bitgetReview = job.market === 'native' && job.status === 'attention' && op.venue === 'bitget';
    if (!row || row.account_key !== leg.accountKey || (bitgetReview && row.account_mode !== leg.accountMode)) {
      write(() => { const current = readOp(op.id); current.note = '账户绑定已变化，暂停核对'; saveOp(current); });
      return;
    }
    if (isStrategy(op)) return reconcileStrategy(job, op, bindingOf(row), verifyBinding);
    // Venues without client order ids (Variational) cannot prove absence when no remoteId came back (L039/L093/L212).
    if (!hasClientOrderId(op.venue) && op.remoteId === null) return;
    if (op.identityMismatchAt != null) return;
    const queryStartedAt = now();
    const binding = bindingOf(row), evidence = await orderEvidence.order(op, leg, binding, legacyVarCreateWindow(op));
    verifyBinding?.();
    if (bitgetReview) bindingStillValid({ ...leg, credentialVersion: binding.credentialVersion });
    if (evidence.type === 'conflict') {
      if (!checkpointHandoff(job, op, 'conflict')) return write(() => { event(job.id, 'order-identity-mismatch', { op: op.id }); });
      return write(() => holdOrderOwnerConflict(job, readOp(op.id)));
    }
    if (evidence.type === 'failed') {
      const { error } = evidence;
      if (error instanceof OrderFillFloor) checkpointHandoff(job, op, error);
      writeOrderReceipt(op, error instanceof OrderFillFloor ? error : null, () => {
        const current = readOp(op.id);
        if (SETTLED.has(current.state)) return;
        if (error instanceof OrderFillFloor) keepFillFloor(current, error);
        if (error instanceof VarTerminalConflict && current.varOrderIdentity && sameVarOrder(current.varOrderIdentity, error.identity)) {
          current.varOrderIdentity = { ...current.varOrderIdentity, ...error.identity, source: current.varOrderIdentity.source };
          if (current.varDisputedFill === undefined || cmp(error.highestFill, current.varDisputedFill) > 0) {
            current.varDisputedFill = error.highestFill;
            event(job.id, 'variational-terminal-conflict', { op: op.id, reported: error.highestFill, confirmed: current.filledQuantity, detail: error.message });
          }
        }
        current.note = `核对读取失败：${error instanceof Error ? error.message.slice(0, 160) : '未知'}`; current.lastCheckedAt = now();
        // Misses must be consecutive answers; a failed read in between starts the count again.
        if (current.state === 'unknown') { current.absentChecks = 0; current.absentAt = null; }
        saveOp(current);
      }, job);
      return;
    }
    if (evidence.type === 'found') {
      if (!checkpointHandoff(job, op, evidence.report)) return;
      return writeOrderReceipt(op, evidence.report, () => {
        const current = readOp(op.id);
        if (SETTLED.has(current.state) || current.varDisputedFill !== op.varDisputedFill) return;
        if (current.varDisputedFill !== undefined && (!evidence.report.terminal || cmp(evidence.report.filledQuantity, current.varDisputedFill) < 0)) return;
        current.note = null;
        const working = applyReport(current, evidence.report, !!job.fourLegQuantityIssue);
        if (job.market === 'native' && job.status === 'attention' && SETTLED.has(current.state) && !isZero(current.filledQuantity)) {
          current.nativePositionPending = true;
          afterCommit(() => lifecycle.jobFinalized(job));
        }
        if (evidence.report.terminal) delete current.varDisputedFill;
        saveOp(current); event(job.id, 'operation-reconciled', { op: op.id, state: current.state });
        return working;
      }, job);
    }
    if (op.state === 'open' || (!hasClientOrderId(op.venue) && op.remoteId !== null)) {
      write(() => {
        const current = readOp(op.id);
        if (SETTLED.has(current.state)) return;
        Object.assign(current, { absentChecks: 0, absentAt: null, lastCheckedAt: now(), note: '交易所暂未查到原委托，保留编号继续核对' });
        saveOp(current);
      });
      return;
    }
    // A damaged ledger or an already-acknowledged job (symbol lock released) cannot infer not-created from flat positions.
    if (op.state !== 'unknown' || job.fourLegQuantityIssue || readJob(job.id).acknowledgedAt != null) return;
    // A miss is not proof (L039/L093): wait out the request validity window, count spaced misses, then require the account to show no trace.
    const counted = write(() => {
      const current = readOp(op.id);
      if (current.state !== 'unknown' || readJob(job.id).acknowledgedAt != null) return null;
      const at = now();
      if (queryStartedAt < createSettledAt(current) || at < queryStartedAt) {
        current.absentChecks = 0; current.absentAt = null; current.lastCheckedAt = at; saveOp(current); return null;
      }
      if (current.absentAt !== null && queryStartedAt - current.absentAt < budgets.absentSpacingMs) return null;
      current.absentChecks += 1; current.absentAt = at; current.lastCheckedAt = at; saveOp(current);
      return current.absentChecks >= budgets.absentChecks ? current : null;
    });
    if (!counted) return;
    // The account read happens after the order query so the decision uses the latest evidence (L091).
    const afterLookup = now();
    let snapshot: AccountSnapshot;
    try { snapshot = await readPairAccount(binding, leg.symbol, undefined, true); }
    catch (error) {
      if (error instanceof WriterLostError) throw error;
      write(() => { const current = readOp(op.id); if (current.state !== 'unknown') return; current.note = `查无原委托，但账户读取失败，无法确认无痕迹：${error instanceof Error ? error.message.slice(0, 120) : '未知'}`; saveOp(current); });
      return;
    }
    const expected = expectedPosition(job, op.leg);
    const traceFree = cmp(positionOf(snapshot, leg.symbol, leg.side), expected) === 0
      && (leg.positionMode !== 'one-way' || isZero(positionOf(snapshot, leg.symbol, leg.side === 'long' ? 'short' : 'long')))
      && !snapshot.openOrders.some(order => order.symbol === leg.symbol);
    write(() => {
      const current = readOp(op.id);
      if (current.state !== 'unknown' || readJob(job.id).acknowledgedAt != null) return;
      if (!traceFree || current.positionMismatchAt != null) {
        if (current.positionMismatchAt == null) { current.positionMismatchAt = now(); event(job.id, 'operation-mismatch', { op: op.id }); }
        current.note = '查无原委托，但曾观测到持仓或挂单与已知成交不一致，保留待核对'; saveOp(current); return;
      }
      checkAbsenceSnapshot(leg, snapshot, afterLookup);
      Object.assign(current, { state: 'not-created', note: '超过请求有效窗口后多次按客户订单号查询均不存在，且持仓与挂单无痕迹，判定未送达' });
      saveOp(current); event(job.id, 'operation-not-created', { op: op.id });
    });
  }
  /** Only by strategy id: without one there is nothing the venue can be asked, and a miss is never read as not created. */
  async function reconcileStrategy(job: Job, op: Operation, binding: AccountBinding, verifyBinding?: () => void): Promise<boolean | void> {
    const strategyId = op.remoteId;
    if (strategyId === null || op.identityMismatchAt != null) return;
    const evidence = await orderEvidence.strategy(op, strategyId, binding);
    verifyBinding?.();
    if (evidence.type === 'conflict') {
      if (!checkpointHandoff(job, op, 'conflict')) return write(() => {
        event(job.id, 'strategy-identity-mismatch', { op: op.id, strategyId, verified: op.identityVerifiedAt != null });
      });
      return strategyMismatch(job, op, strategyId);
    }
    if (evidence.type === 'failed') {
      const { error } = evidence;
      write(() => { const current = readOp(op.id); current.note = `策略核对读取失败：${error instanceof Error ? error.message.slice(0, 160) : '未知'}`; current.lastCheckedAt = now(); saveOp(current); });
      return;
    }
    if (evidence.type === 'missing') {
      write(() => {
        const current = readOp(op.id);
        if (SETTLED.has(current.state) || current.remoteId !== strategyId) return;
        if (current.identityVerifiedAt == null && !current.handoffIncomplete) return disown(current, `交易所查无回报的策略编号 ${strategyId}`);
        current.note = '交易所查无该追价策略编号，保留待人工核对'; current.lastCheckedAt = now(); saveOp(current);
      });
      return;
    }
    const found = evidence.report;
    if (!checkpointHandoff(job, op, found)) return;
    return write(() => {
      const current = readOp(op.id);
      if (SETTLED.has(current.state) || current.remoteId !== strategyId) return;
      // The first read that verifies an id checks its creation time too, whether at the answer or later after a failed read.
      if (current.identityVerifiedAt == null && outsideAck(current, found.createdAt, current.ackAt ?? (current.sentAt ?? current.preparedAt) + budgets.callTimeoutMs, budgets.adoptSkewMs)) {
        return disown(current, `回报的策略编号 ${strategyId} 的创建时间不在本委托发送时段内`);
      }
      applyStrategy(current, found, !!job.fourLegQuantityIssue);
      current.note = strategyNote(current);
      saveOp(current); event(job.id, 'operation-reconciled', { op: op.id, state: current.state, strategyStatus: current.strategyStatus, filled: current.filledQuantity });
      return current.state === 'open';
    });
  }
  const strategyNote = (op: Operation): string | null => {
    const tries = Math.max(op.manualStops ?? 0, op.manualNotSentStops ?? 0, op.cancelSent);
    if (op.adoptedAt == null) {
      return tries >= budgets.cancelAttempts && op.strategyStatus !== 'terminal'
        ? `追价策略：已尝试停止 ${tries} 次仍未结束，不再自动停止；需人工在交易所处理`
        : null;
    }
    return tries >= budgets.cancelAttempts && op.strategyStatus !== 'terminal'
      ? `人工认领的追价策略：已尝试停止 ${tries} 次仍未结束，不再自动停止；需人工在交易所处理`
      : '人工认领的追价策略';
  };
  /**
   * The id answered for something else. One never verified did not name this create, which is then as unknown as one
   * without an answer; a verified one is kept but nothing more is sent to it. Either way a person takes over.
   */
  function strategyMismatch(job: Job, op: Operation, strategyId: string): void {
    write(() => {
      const current = readOp(op.id);
      if (SETTLED.has(current.state) || current.remoteId !== strategyId) return;
      const verified = current.identityVerifiedAt != null;
      event(job.id, 'strategy-identity-mismatch', { op: op.id, strategyId, verified });
      if (!verified) return disown(current, `回报的策略编号 ${strategyId} 经查询与本委托身份不一致`);
      Object.assign(current, { identityMismatchAt: current.identityMismatchAt ?? now(), note: `策略编号 ${strategyId} 的查询回报与本委托身份不一致，不再对其发送停止；需人工核对` });
      current.lastCheckedAt = now(); saveOp(current);
      const latest = readJob(job.id);
      if (!FINAL_JOB.has(latest.status)) finish(latest, 'attention', `${VENUE_NAMES[current.venue]} 追价策略编号 ${strategyId} 的查询回报与本委托身份不一致，不对其发送停止；需人工核对`);
    });
  }
  /** Inside a write: keep the original receipt and stop both new exposure and cancels targeting the disputed ID. */
  function holdOrderOwnerConflict(job: Job, op: Operation): void {
    if (SETTLED.has(op.state) || op.identityMismatchAt != null) return;
    op.identityMismatchAt = op.lastCheckedAt = now();
    op.note = `${VENUE_NAMES[op.venue]} 原交易所委托编号 ${op.remoteId ?? '待核'} 返回另一客户订单号，已暂停自动查撤，需人工核对`;
    saveOp(op);
    event(job.id, 'order-identity-mismatch', { op: op.id });
    const latest = readJob(job.id);
    if (!FINAL_JOB.has(latest.status)) finish(latest, 'attention', op.note);
  }
  /**
   * Inside a write. An id no read has verified did not name this create, which is then as unknown as one without an
   * answer: it holds the job for a person exactly like that one, so the job cannot be acknowledged until it is resolved.
   */
  function disown(current: Operation, cause: string): void {
    const strategyId = current.remoteId;
    Object.assign(current, { state: 'unknown', remoteId: null, strategyStatus: null, lastCheckedAt: now(), note: `${cause}，追价策略创建结果未知；交易所无客户编号，不重发` });
    saveOp(current);
    event(current.jobId, 'strategy-disowned', { op: current.id, strategyId });
    const job = readJob(current.jobId);
    if (!FINAL_JOB.has(job.status)) finish(job, 'attention', orphanReason(current));
  }
  /** Baseline plus this job's settled fills on the leg, excluding the operation under test (which has none known). */
  function expectedPosition(job: Job, index: 0 | 1, ops = opsOf(job.id)): string {
    const leg = legAt(job, index), filled = add('0', ...ops.filter(item => item.leg === index).map(item => item.filledQuantity));
    return job.action === 'open' ? add(leg.baseline, filled) : sub(leg.baseline, filled);
  }

  const canCancel = (op: Operation): boolean => {
    const connector = venues.get(op.venue);
    if (!connector) return false;
    return isStrategy(op) ? supportsChase(connector) : connector.capabilities.cancelable !== false;
  };
  const cancelDue = (op: Operation): boolean => op.cancelSent < budgets.cancelAttempts && (op.cancelRequestedAt === null || now() - op.cancelRequestedAt >= budgets.cancelRetryMs);
  /** For a strategy this is a stop, which only proves the venue accepted it; the strategy is read again whatever the answer. */
  async function cancel(job: Job, op: Operation, reason?: string, manualStop = false): Promise<void> {
    if (!cancelDue(op) || op.identityMismatchAt != null || !canCancel(op)) return;
    const strategyId = isStrategy(op) ? op.remoteId : undefined;
    // Checked here too, so no caller can stop a strategy id that no read has shown to be this create's.
    if (strategyId === null || (strategyId !== undefined && op.identityVerifiedAt == null)) return;
    const guardedWithdrawal = job.status === 'attention' || !!job.fourLegQuantityIssue;
    const leg = legAt(job, op.leg), binding = guardedWithdrawal ? bindingStillValid(leg) : bindingOf(accountFor(leg.venue) ?? reject('account_missing', '账户绑定缺失，保留待核对', 409));
    const priorNotSentSince = op.cancelNotSentSince;
    let stopFailed: string | null = null;
    // Counted before transport so a crash mid-request stays counted; only a provable not-sent gives it back.
    write(() => { const current = readOp(op.id); current.cancelSent += 1; current.cancelRequestedAt = now(); current.cancelNotSentSince = null; saveOp(current); event(job.id, 'cancel-sent', { op: op.id, attempt: current.cancelSent, ...(reason ? { reason } : {}) }); });
    const guardHandoff = job.status === 'attention' && job.market !== 'native';
    let withdrawalClosed = false;
    const beforeSend = () => {
      assertWriter();
      if (withdrawalClosed) reject('withdrawal_changed', '本次撤单或停止已超时或结束', 409);
      const latest = readJob(job.id);
      if (latest.acknowledgedAt != null) reject('already_acknowledged', '已人工接管，停止自动撤单', 409);
      if (FINAL_JOB.has(latest.status) && !guardedWithdrawal) reject('withdrawal_changed', '任务已转入结清或人工核对，本次撤单停止', 409);
      if (guardedWithdrawal) bindingStillValid(leg);
      // Signing may yield to an operator. Only the final transport fence starts the in-flight guard.
      if (guardHandoff) attentionWithdrawals.add(job.id);
    };
    try {
      if (strategyId !== undefined) {
        const ack = parseStrategyAck(await callVenue('write', signal => chaseConnector(op.venue).stopStrategy(binding, strategyId, { signal, beforeSend })));
        if (ack.strategyId !== strategyId) reject('strategy_identity', '停止回报的策略编号与本操作不一致', 502);
        if (manualStop) {
          write(() => { const current = readOp(op.id); if (current.manualNotSentStops) { current.manualNotSentStops = 0; saveOp(current); } });
        }
      } else {
        const request = op.request as OrderRequest;
        const report = parseOrderReport(await callVenue('write', signal => connectorFor(op.venue).cancel(binding, request, {
          signal, beforeSend, remoteId: op.remoteId, positionMode: leg.positionMode,
          onCancelEvidence: raw => {
            const observed = parseOrderReport(raw, request, op.remoteId);
            writeOrderReceipt(op, observed, () => {
              const current = readOp(op.id);
              if (SETTLED.has(current.state) || current.identityMismatchAt != null || readJob(job.id).acknowledgedAt != null) {
                reject('withdrawal_changed', '撤单期间任务已交接或结清，停止自动核对', 409);
              }
              retainCancelEvidence(current, parseOrderReport(observed, request, current.remoteId));
              saveOp(current);
            });
          },
          ...(op.venue === 'gate' ? { expectedGateSpec: leg.instrument } : {}),
        })), request, op.remoteId);
        writeOrderReceipt(op, report, () => {
          const current = readOp(op.id);
          if (manualStop && current.manualNotSentStops) current.manualNotSentStops = 0;
          if (!SETTLED.has(current.state)) {
            applyReport(current, report);
            if (job.market === 'native' && job.status === 'attention' && SETTLED.has(current.state) && !isZero(current.filledQuantity)) {
              current.nativePositionPending = true;
              afterCommit(() => lifecycle.jobFinalized(job));
            }
          }
          saveOp(current);
        });
      }
    } catch (error) {
      const note = `撤单未确认：${error instanceof Error ? error.message.slice(0, 160) : '未知'}`;
      stopFailed = note;
      writeOrderReceipt(op, error instanceof OrderFillFloor ? error : null, () => {
        const current = readOp(op.id);
        if (error instanceof OrderOwnerConflict) return holdOrderOwnerConflict(job, current);
        if (error instanceof OrderFillFloor) keepFillFloor(current, error);
        if (error instanceof VenueError && error.kind === 'not-sent') {
          current.cancelSent = Math.max(0, current.cancelSent - 1);
          current.cancelNotSentSince = priorNotSentSince ?? now();
          if (manualStop) {
            current.manualStops = Math.max(0, (current.manualStops ?? 1) - 1);
            current.manualNotSentStops = (current.manualNotSentStops ?? 0) + 1;
          }
        } else if (manualStop && current.manualNotSentStops) {
          current.manualNotSentStops = 0;
        }
        current.note = note; saveOp(current);
      });
    } finally {
      withdrawalClosed = true;
      if (guardHandoff) attentionWithdrawals.delete(job.id);
    }
    if (strategyId === undefined) return;
    try { await reconcile(job, readOp(op.id)); } catch (error) { if (error instanceof WriterLostError) throw error; }
    // The read clears the note; a failed stop must stay visible while the strategy still runs.
    const note = stopFailed ?? reason;
    if (note) write(() => { const current = readOp(op.id); if (stopFailed && SETTLED.has(current.state)) return; current.note = note; saveOp(current); });
  }

  // ---- job progression ---------------------------------------------------------
  const legacyGate = (leg: PlannedLeg): boolean => leg.venue === 'gate'
    && (leg.instrument.contractSize !== '1' || /^gt-[0-9a-f]{16}$/.test(leg.instrument.catalogVersion ?? ''));

  function nativeQuantityIssue(job: Job, ops: readonly Operation[]): string | null {
    if (job.market !== 'native' || !isPair(job)) return null;
    for (const leg of job.legs) {
      // The original Gate catalog mixed base quantities with contract multipliers.
      // Query and withdraw by the original order id, never hedge in ambiguous units.
      if (legacyGate(leg)) {
        return '旧版 Gate 数量口径已变更，请人工核对双腿实际仓位和委托，禁止自动补发';
      }
      const total = add('0', ...ops.filter(item => item.leg === leg.index).map(item => item.filledQuantity));
      if (cmp(total, leg.quantity) > 0) return '原生跨所累计成交超过计划，已停止发送，请人工核对双腿持仓';
    }
    return null;
  }

  async function progress(job: Job): Promise<void> {
    if (job.binanceAdjustment?.state === 'pending' && isPair(job)) {
      if (!await reconcileAdjustment(job)) return;
      job = readJob(job.id);
    }
    const initial = opsOf(job.id), unsettled = initial.filter(item => !SETTLED.has(item.state));
    const issue = fourLegQuantityIssue(job, initial);
    if (issue) { write(() => holdInvalidQuantities(readJob(job.id), issue, '执行时')); return; }
    // Reread only after a phase which can have persisted order changes.
    const interrupted = unsettled.filter(item => item.state === 'prepared' || item.state === 'sending');
    for (const op of interrupted) recoverIdle(op);
    for (const op of interrupted.length ? opsOf(job.id) : unsettled) {
      if (op.state !== 'unknown' && op.state !== 'open') continue;
      // A failed check must not skip the bounded escalation below.
      try { await reconcile(job, op); }
      catch (error) {
        if (error instanceof WriterLostError) throw error;
        write(() => { const current = readOp(op.id); if (SETTLED.has(current.state)) return; current.note = `核对失败：${error instanceof Error ? error.message.slice(0, 160) : '未知'}`; saveOp(current); });
      }
    }
    if (FINAL_JOB.has(readJob(job.id).status)) return;
    const reconciled = unsettled.length ? opsOf(job.id) : initial;
    if (holdOrphan(job.id, reconciled)) return;
    if (holdUnverifiableOrder(job.id, reconciled)) return;
    // The grace starts no earlier than this writer's takeover, so a long outage still gets full checks before escalation.
    const unresolved = reconciled.find(item => item.state === 'unknown' && now() >= Math.max(createSettledAt(item), heldSince) + budgets.unresolvedGraceMs);
    if (unresolved) {
      const reason = `${VENUE_NAMES[unresolved.venue]} 委托超过观察窗仍无法确认（${(unresolved.note ?? '无回报').slice(0, 120)}），不再发送；需人工核对`;
      // A lead order still resting would keep filling with nobody hedging: it is withdrawn before the job goes to a person.
      const resting = restingLeadOrder(job.id);
      if (!resting) { write(() => finish(readJob(job.id), 'attention', reason)); return; }
      holdLead(resting, reason);
    }
    job = readJob(job.id);
    const stop = stopRequested(job.id);
    const pastDeadline = now() >= job.deadlineAt;
    // After a takeover nothing new is sent, so resting orders are withdrawn instead of waiting for the deadline; so too when the hedge cannot go on.
    const unsafe = nativeQuantityIssue(job, reconciled);
    const withdraw = !!unsafe || stop || pastDeadline || job.holdNewSends || !!job.leadWithdraw || !!job.peerHalt || !!job.nativeIncreaseConflict;
    const continueNativeCancel = job.market === 'native';
    const withdrawals = reconciled.filter(item => item.state === 'open' && wantsStop(item, withdraw, continueNativeCancel) && canCancel(item));
    for (const op of withdrawals) {
      const latest = readJob(job.id);
      if (FINAL_JOB.has(latest.status)) return;
      await cancel(latest, op, withdraw ? undefined : op.cancelSent > 0 ? '继续核对已发撤单' : '追价策略被交易所暂停，已停止；按实际成交对冲');
    }
    job = readJob(job.id);
    const deviation = job.leadDeviation ?? null;
    if (FINAL_JOB.has(job.status)) return;
    const ops = withdrawals.length ? opsOf(job.id) : reconciled;
    const uncancelable = ops.find(item => item.state === 'open' && (wantsStop(item, withdraw, continueNativeCancel) || !venues.has(item.venue)) && !canCancel(item)
      && now() >= Math.max(item.sentAt ?? item.preparedAt, heldSince) + budgets.unresolvedGraceMs);
    if (uncancelable) {
      const reason = !venues.has(uncancelable.venue)
        ? `${VENUE_NAMES[uncancelable.venue]} 连接器不可用且委托超过 ${budgets.unresolvedGraceMs} 毫秒仍未确认终态，需人工核对`
        : `${VENUE_NAMES[uncancelable.venue]} 委托不支持撤单且超过 ${budgets.unresolvedGraceMs} 毫秒仍未确认终态，需人工核对`;
      write(() => finish(readJob(job.id), 'attention', job.leadWithdraw ? `${job.leadWithdraw}。${reason}` : reason));
      return;
    }
    // A chasing hedge's post whose cancels ran out waits while a lead order is still being withdrawn, so the job does not go to a
    // person while that lead may still fill; the lead's own cancels are bounded by the same check. The wait itself is bounded too
    // (a cancel that is never sent does not count), after which the post goes to a person whatever the lead's state.
    const leadUnsettled = withdraw && ops.some(item => item.leg === 0 && !isStrategy(item) && !SETTLED.has(item.state));
    const leadWait = budgets.cancelAttempts * budgets.cancelRetryMs + budgets.unresolvedGraceMs;
    const exhausted = ops.find(item => item.state === 'open' && wantsStop(item, withdraw, continueNativeCancel) && canCancel(item) && item.cancelSent >= budgets.cancelAttempts && item.cancelRequestedAt !== null
      && now() - item.cancelRequestedAt >= (leadUnsettled && isPostedHedge(item) ? Math.max(budgets.cancelRetryMs, leadWait) : budgets.cancelRetryMs));
    if (exhausted) {
      // L091: re-read the live account snapshot after the final order/cancel query before freezing in attention.
      let snapshotSummary = '';
      const exhaustedLeg = legAt(job, exhausted.leg), exhaustedAccount = accountFor(exhaustedLeg.venue);
      if (exhaustedAccount && exhaustedAccount.account_key === exhaustedLeg.accountKey) {
        try {
          const snap = await readAccount(bindingOf(exhaustedAccount), exhaustedLeg.symbol);
          const pos = positionOf(snap, exhaustedLeg.symbol, exhaustedLeg.side);
          const liveOpen = snap.openOrders.filter(o => o.symbol === exhaustedLeg.symbol).length;
          snapshotSummary = `（现场重读持仓 ${pos}，活动挂单 ${liveOpen} 笔）`;
        } catch (error) {
          if (error instanceof WriterLostError) throw error;
          snapshotSummary = '（现场账户重读未完成）';
        }
      }
      const which = isPair(job) ? (exhausted.leg === 0 ? '首腿' : '对冲腿') : '';
      const leadToo = leadUnsettled && exhausted.leg !== 0 ? '，首腿委托也可能仍在挂单' : '';
      write(() => {
        const latestOp = readOp(exhausted.id);
        if (SETTLED.has(latestOp.state)) return;
        finish(readJob(job.id), 'attention', `${withdrawnFor(job)}${which}撤单 ${exhausted.cancelSent} 次仍未确认，委托可能仍在挂单${leadToo}${snapshotSummary}；需人工核对`);
      });
      return;
    }
    const notSentLimit = budgets.cancelAttempts * budgets.cancelRetryMs + budgets.unresolvedGraceMs;
    const notSentStuck = ops.find(item => item.state === 'open' && wantsStop(item, withdraw, continueNativeCancel) && canCancel(item) && item.cancelNotSentSince != null
      && now() >= Math.max(item.cancelNotSentSince, heldSince) + notSentLimit);
    if (notSentStuck) { write(() => finish(readJob(job.id), 'attention', `${withdrawnFor(job)}撤单连续未能发送超过 ${notSentLimit} 毫秒（${(notSentStuck.note ?? '').slice(0, 120)}），委托仍在挂单；需人工核对`)); return; }
    const lagging = ops.find(item => item.state === 'open' && item.childrenWaitSince != null && now() >= Math.max(item.childrenWaitSince, heldSince) + budgets.unresolvedGraceMs);
    if (lagging) { write(() => finish(readJob(job.id), 'attention', `${VENUE_NAMES[lagging.venue]} 追价策略已结束，但子单超过 ${budgets.unresolvedGraceMs} 毫秒仍未结清，成交量无法确认；需人工核对`)); return; }
    // An id that no read has verified is never stopped, so it may run on unseen; that too is bounded by the grace.
    const unverified = ops.find(item => isStrategy(item) && item.state === 'open' && item.identityVerifiedAt == null && now() >= Math.max(item.sentAt ?? item.preparedAt, heldSince) + budgets.unresolvedGraceMs);
    if (unverified) {
      write(() => {
        const current = readOp(unverified.id);
        if (current.state === 'open' && current.identityVerifiedAt == null) disown(current, `回报的策略编号 ${current.remoteId} 超过 ${budgets.unresolvedGraceMs} 毫秒仍未能查询核对身份，未对其发送停止`);
      });
      return;
    }
    if (!isPair(job)) { await progressRebalance(job, stop); return; }
    const invalid = withdrawals.length ? nativeQuantityIssue(job, ops) : unsafe;
    if (invalid) {
      if (ops.every(item => SETTLED.has(item.state))) write(() => finish(readJob(job.id), 'attention', invalid));
      return;
    }
    // Reconciliation or a cancel may just have learned another cumulative fill. Use those same rows for the next send.
    const updatedIssue = unsettled.length ? fourLegQuantityIssue(job, ops) : null;
    if (updatedIssue) { write(() => holdInvalidQuantities(readJob(job.id), updatedIssue, '核对回报后')); return; }
    const byAttempt = (a: Operation, b: Operation) => attemptOf(a) - attemptOf(b);
    const leads = ops.filter(op => op.leg === 0).sort(byAttempt), hedges = ops.filter(op => op.leg === 1).sort(byAttempt);
    if (leads.length === 0) {
      if (stop) { write(() => finish(readJob(job.id), 'stopped', '已停止，未发送任何委托')); return; }
      if (job.peerHalt) { write(() => finish(readJob(job.id), 'stopped', `四腿联动停止（${job.peerHalt}），未发送任何委托`)); return; }
      if (job.holdNewSends) {
        write(() => finish(readJob(job.id), 'failed', job.nativeRulePaused ? '规则已暂停，未发送首腿委托' : '服务恢复后不再发送新委托',
          job.nativeRulePaused ? 'native_pre_send' : undefined));
        return;
      }
      // Four legs: the other venue's job is checked alongside (in parallel, so this one's quote stays fresh for the send).
      let evidence: SendEvidence;
      try { evidence = await groupLeadEvidence(job); }
      catch (error) {
        if (error instanceof WriterLostError) throw error;
        if (error instanceof ContractError && error.code === 'binance_adjusting') return;
        const reason = error instanceof Error ? error.message.slice(0, 200) : '发送前检查失败';
        // Native Variational pairs: RFQ stamps lag on quiet RWA books; nothing was sent, so sample again until the deadline.
        const retry = error instanceof ContractError && (['venue_read_failed', 'quote_window', 'four_leg_peer'].includes(error.code)
          || (error.code === 'quote_stale' && job.market === 'native' && job.legs.some(leg => leg.venue === 'variational')));
        if (retry && now() < job.deadlineAt) { write(() => { const current = readJob(job.id); if (current.reason !== reason) { current.reason = reason; saveJob(current); } }); return; }
        const code = error instanceof ContractError ? error.code : null;
        const endCode = code === 'price_moved' ? code : code ? pairs[marketOfJob(job)].orders?.leadEndCode(code) : undefined;
        write(() => finish(readJob(job.id), 'failed', reason, endCode)); return;
      }
      try { await sendLead(job, evidence, 0, 0); }
      catch (error) {
        if (error instanceof ContractError && error.code === 'send_superseded' && readJob(job.id).nativeRulePaused) return;
        if (!(error instanceof ContractError) || error.code !== 'price_moved') throw error;
        write(() => finish(readJob(job.id), 'failed', error.message.slice(0, 200), 'price_moved')); return;
      }
      holdOrphan(job.id);
      holdUnverifiableOrder(job.id);
      return;
    }
    // A strategy, or an order whose state is not known, is waited out; under an order of the job's own that rests, what it filled is hedged.
    const resting = leads.find(item => !SETTLED.has(item.state));
    if (resting && (resting.state !== 'open' || isStrategy(resting))) return;
    // Once the last lead settles its batch remainder is known, even if a hedge is still unknown or new leads are prohibited.
    const decision = resting ? null : nextLead(job, leads);
    if (job.group && rememberLeadSkip(job, decision?.skipped)) write(() => saveJob(job));
    // A chasing hedge's own order that rests is followed below (docs/oil.md 13); any other unsettled hedge is waited out.
    const postedHedge = hedges.find(item => !SETTLED.has(item.state));
    if (postedHedge && (postedHedge.state !== 'open' || !isPostedHedge(postedHedge) || withdraw)) return;
    // Resume from what is on disk (L095): hedge what the lead filled minus what earlier hedge orders filled.
    const leadFilled = add('0', ...leads.map(item => item.filledQuantity));
    const hedgeLeg = job.legs[1], hedged = add('0', ...hedges.map(item => item.filledQuantity));
    const target = hedgeQuantityFor(job, leadFilled), gap = sub(target, hedged);
    const remaining = cmp(gap, '0') > 0 ? floorToStep(gap, hedgeLeg.instrument.quantityStep) : '0';
    // Only an attributable zero-fill -2027 can reopen the market-hedge path. Stop new maker fills first.
    const adjustHedge = limitRefusal(job, hedges.at(-1));
    if (adjustHedge && resting && !stop) {
      if (!withdraw) {
        holdLead(resting, 'Binance 持仓限额不足，撤首腿余单后自动调档并按净缺口对冲');
        await cancel(readJob(job.id), resting);
      }
      return;
    }
    const refused = !adjustHedge && hedges.at(-1)?.state === 'rejected' && !isPostedHedge(hedges.at(-1) as Operation);
    const hedgeChasing = hedgeLeg.orderType === 'local-chase' && !withdraw && !hedgeChaseOver(job, hedges);
    // An opening hedge below the venue's minimum notional is refused. While the lead goes on (an order of it rests, or a local chase
    // posts again after a reprice or for the next batch) and so may fill in pieces, a reserve worth 1.2 times that minimum stays
    // unhedged, so the last hedge is never too small; a hedge contract whose minimum quantity is already worth that needs none.
    const upcoming = !refused && !withdraw && !deviation ? decision : null;
    const notional = (quantity: string): string => mul(exposure(quantity, hedgeLeg.instrument), hedgeLeg.quote.bid);
    // A market lead's IOC may read as open for a pass, but it never goes on, so it holds no reserve.
    const leadGoesOn = reserveNeeded(hedgeLeg) && job.action === 'open' && !withdraw && !refused
      && ((!!resting && job.legs[0].orderType !== 'market') || (job.legs[0].orderType === 'local-chase' && !!upcoming?.order));
    let hedgeNow = remaining;
    if (leadGoesOn) {
      const keep = reserveFor(hedgeLeg.instrument, hedgeLeg.quote.bid);
      hedgeNow = cmp(remaining, keep) > 0 ? floorToStep(sub(remaining, keep), hedgeLeg.instrument.quantityStep) : '0';
      if (cmp(notional(hedgeNow), mul(hedgeLeg.instrument.minNotional, MIN_NOTIONAL_MARGIN)) < 0) hedgeNow = '0';
    } else if (job.action === 'open' && !refused && !stop && !resting && !postedHedge && cmp(remaining, hedgeLeg.instrument.minQuantity) >= 0 && cmp(notional(remaining), hedgeLeg.instrument.minNotional) < 0) {
      // The lead is over and what it left unhedged is too small for any opening hedge: a person closes it on the lead account.
      write(() => finish(readJob(job.id), 'attention', `${withdrawnFor(job)}首腿结束后未对冲 ${remaining}（按预览价约 ${notional(remaining)} USDT）低于${VENUE_NAMES[hedgeLeg.venue]}最小名义金额 ${hedgeLeg.instrument.minNotional}，无法开对冲单；可在首腿账户只减仓平掉这部分，需人工处理`));
      return;
    }
    // Escalation while a lead order rests withdraws it first; the job goes to a person once it has settled.
    const escalate = async (reason: string): Promise<void> => {
      if (resting) { holdLead(resting, reason); await cancel(readJob(job.id), resting); return; }
      write(() => finish(readJob(job.id), 'attention', reason));
    };
    if (postedHedge) {
      // A post whose cancels all went unconfirmed may still rest: the lead stops and a person checks it, rather than waiting for the deadline.
      if (canCancel(postedHedge) && postedHedge.cancelSent >= budgets.cancelAttempts && postedHedge.cancelRequestedAt !== null && now() - postedHedge.cancelRequestedAt >= budgets.cancelRetryMs) {
        await escalate(`对冲腿追价挂单撤单 ${postedHedge.cancelSent} 次仍未确认，委托可能仍在挂单；首腿敞口保留，需人工核对`);
        return;
      }
      if (canCancel(postedHedge) && !hedgeChasing && postedHedge.cancelNotSentSince != null && now() >= Math.max(postedHedge.cancelNotSentSince, heldSince) + notSentLimit) {
        await escalate(`对冲腿追价挂单撤单连续未能发送超过 ${notSentLimit} 毫秒（${(postedHedge.note ?? '').slice(0, 120)}），委托仍在挂单；首腿敞口保留，需人工核对`);
        return;
      }
      // Its time is up: withdrawn first, and the next pass sends the rest to market. Otherwise it follows the book and the lead's fills.
      if (!hedgeChasing) await cancel(job, postedHedge, `对冲腿追价${hedgeChaseTimedOut(job, now()) ? `超过 ${(hedgeLeg.chaseTimeoutMs ?? HEDGE_CHASE_TIMEOUT_MS) / 1000} 秒` : '结束'}，撤单后剩余按市价补齐`);
      else await repriceHedge(job, postedHedge, hedgeNow, leadGoesOn);
      return;
    }
    if (!refused && !stop && cmp(hedgeNow, hedgeLeg.instrument.minQuantity) >= 0) {
      // Only hedge orders that fell short count: a job that hedges batch by batch or fill by fill sends many that fill in full.
      // A chasing hedge's posts end unfilled by design (reprices); they are bounded by the chase time and the order limit.
      const short = hedges.filter(item => item.state !== 'filled' && !isPostedHedge(item)).length;
      if (short >= budgets.hedgeAttempts || hedges.length >= budgets.chaseOrderLimit) {
        await escalate(`对冲腿已有 ${short >= budgets.hedgeAttempts ? `${short} 笔未全部成交` : `${hedges.length} 笔委托`}，仍差 ${remaining}，不再补发；首腿敞口保留，需人工处理`);
        return;
      }
      const lastLead = leads.at(-1)!;
      const fastUntil = (lastLead.sentAt ?? lastLead.preparedAt) + budgets.sendQuoteMaxAgeMs;
      // A blocked repost can release a hedge reserve even though the lead position has already gone.
      const recovery = adjustHedge || !!job.nativeIncreaseConflict || job.holdNewSends || job.hedgeWaitSince != null
        || hedges.some(item => item.state === 'not-created') || now() > fastUntil;
      let hedgeEvidence: SendEvidence;
      try { hedgeEvidence = await guardHedge(job, hedgeNow, recovery ? null : fastUntil, adjustHedge); }
      catch (error) {
        if (error instanceof WriterLostError) throw error;
        if (error instanceof ContractError && error.code === 'binance_adjusting') return;
        // A position that disagrees may be the venue lagging behind the last fill (L110); it must persist through the grace before a person is called.
        const code = error instanceof ContractError ? error.code : null;
        const waiting = code === 'venue_read_failed' ? '账户读取'
          : code === 'position_changed' ? '持仓核对'
          : code ? pairs[marketOfJob(job)].orders?.hedgeWaitReason(code) : undefined;
        if (waiting) {
          const message = error instanceof Error ? error.message : '未知';
          // A wait recorded by a previous writer restarts at the takeover, so a fresh process still gets the full grace.
          const since = Math.max(readJob(job.id).hedgeWaitSince ?? now(), heldSince);
          if (now() - since >= budgets.unresolvedGraceMs) { await escalate(`对冲腿持续无法发送（最后原因：${waiting}，${message.slice(0, 120)}）；首腿敞口保留，需人工处理`); return; }
          write(() => { const current = readJob(job.id); current.hedgeWaitSince = since; current.reason = `对冲腿等待${waiting}：${message.slice(0, 160)}`; saveJob(current); });
          return;
        }
        await escalate(`对冲腿未发送：${error instanceof Error ? error.message.slice(0, 160) : '检查失败'}；首腿敞口保留，需人工处理`); return;
      }
      // Each wait is bounded on its own: an earlier wait that cleared must not shorten the next one.
      if (job.hedgeWaitSince != null) write(() => { const current = readJob(job.id); current.hedgeWaitSince = null; saveJob(current); });
      if (!hedgeChasing) {
        await send(job, 1, hedgeNow, hedges.length, { batch: 0, price: null, evidence: hedgeEvidence });
        holdUnverifiableOrder(job.id);
        return;
      }
      // The chase time of this gap starts before its first post, so a book that cannot be read is bounded by it too.
      if (job.hedgeChaseSince == null) write(() => { const current = readJob(job.id); current.hedgeChaseSince ??= now(); saveJob(current); });
      let price: string, quote: Quote;
      try {
        quote = await readQuote(hedgeLeg.venue, hedgeLeg.symbol);
        checkBook(quote, now(), budgets.sendQuoteMaxAgeMs);
        price = chaseTarget(hedgeLeg, quote);
      } catch (error) {
        if (error instanceof WriterLostError) throw error;
        const reason = `对冲腿等待挂单：${error instanceof Error ? error.message.slice(0, 160) : '盘口读取失败'}`;
        write(() => { const current = readJob(job.id); if (current.reason !== reason) { current.reason = reason; saveJob(current); } });
        return;
      }
      await send(job, 1, hedgeNow, hedges.length, { batch: 0, price, evidence: { ...hedgeEvidence, books: [quote] } });
      return;
    }
    // Nothing left to hedge for now: the next gap gets its own chase time.
    if (job.hedgeChaseSince != null) write(() => { const current = readJob(job.id); current.hedgeChaseSince = null; saveJob(current); });
    if (resting) {
      // A refused hedge will not be sent again, so the lead must not fill any further.
      if (refused && !withdraw) { await escalate(`对冲腿被交易所拒绝（${(hedges.at(-1)?.note ?? '').slice(0, 80)}）`); return; }
      // A local chase follows the book; any other resting lead waits for its fills, the deadline or a stop.
      if (job.legs[0].orderType === 'local-chase' && !withdraw) await reprice(job, resting);
      return;
    }
    const next = upcoming?.order;
    if (next) {
      // A verified zero-fill refusal leaves the same empty batch as the first pre-send check.
      // Only market conditions can requeue it. Account and adjustment failures still stop the rule.
      const finishEmptyRetry = (error: unknown) => {
        if (!(error instanceof ContractError) || hedges.length || job.binanceAdjustment?.state !== 'verified' ||
            job.binanceAdjustment.source !== leads.at(-1)?.id || !leads.every(op => limitRefusal(job, op)) || stopRequested(job.id)) return false;
        const code = error.code === 'price_moved' ? error.code : pairs.native.orders?.leadEndCode(error.code);
        if (code !== 'price_moved' && code !== 'native_quote' && code !== 'native_budget') return false;
        write(() => finish(readJob(job.id), 'failed', error.message.slice(0, 200), code));
        return true;
      };
      if (next.batch !== (leads.at(-1)?.batch ?? 0)) {
        // The interval counts from when the previous batch was found done, which survives a restart.
        const doneAt = job.batchDoneAt ?? now();
        if (job.batchDoneAt == null) write(() => { const current = readJob(job.id); current.batchDoneAt = doneAt; saveJob(current); });
        if (now() < doneAt + (job.batchIntervalMs ?? 0)) return;
      }
      let evidence: SendEvidence;
      try { evidence = await groupLeadEvidence(job, next.quantity); }
      catch (error) {
        if (error instanceof WriterLostError) throw error;
        if (finishEmptyRetry(error)) return;
        if (error instanceof ContractError && error.code === 'binance_adjusting') return;
        if (job.legs[0].nativeIncrease && error instanceof ContractError && ['position_changed', 'native_increase_changed'].includes(error.code)) {
          write(() => { const current = readJob(job.id); current.nativeIncreaseConflict = error.message; saveJob(current); });
          return;
        }
        if (error instanceof ContractError && ['binding_changed', 'binance_capacity'].includes(error.code)) { write(() => settleJob(readJob(job.id), error.message.slice(0, 120))); return; }
        // The lead's fills are hedged here (but for a local chase's small reserve), so a later send waits for books and accounts until the deadline ends the job.
        const reason = `首腿等待发送：${error instanceof Error ? error.message.slice(0, 160) : '发送前检查失败'}`;
        write(() => { const current = readJob(job.id); if (current.reason !== reason) { current.reason = reason; saveJob(current); } });
        return;
      }
      try { await sendLead(job, evidence, next.batch, leads.length, next.quantity); }
      catch (error) {
        if (error instanceof ContractError && error.code === 'send_superseded' && readJob(job.id).nativeRulePaused) return;
        if (!(error instanceof ContractError) || error.code !== 'price_moved') throw error;
        if (finishEmptyRetry(error)) return;
        write(() => { const current = readJob(job.id); current.reason = `首腿等待发送：${error.message.slice(0, 160)}`; saveJob(current); });
        return;
      }
      holdUnverifiableOrder(job.id);
      // Cleared once the order is out, so a send that waits keeps the interval already served.
      write(() => { const current = readJob(job.id); if (current.batchDoneAt != null || current.reason !== null) { current.batchDoneAt = null; current.reason = null; saveJob(current); } });
      return;
    }
    write(() => settleJob(readJob(job.id), upcoming?.end ?? (job.peerHalt ? `四腿联动停止（${job.peerHalt}），首腿不再发送` : deviation ? `四腿首腿偏离计划（${deviation}），两所都不再发送首腿` : undefined)));
  }

  /**
   * After the shared steps of progress (reconciling, withdrawing, escalation): the one order goes out once, is waited on, and
   * the job settles from what it filled. Nothing is ever sent again, and there is no hedge.
   */
  async function progressRebalance(job: RebalanceJob, stop: boolean): Promise<void> {
    const orders = legOps(job.id, 0);
    if (orders.length === 0) {
      if (stop) { write(() => finish(readJob(job.id), 'stopped', '已停止，未发送任何委托')); return; }
      if (job.holdNewSends) { write(() => finish(readJob(job.id), 'failed', '服务恢复后不再发送新委托')); return; }
      let evidence: SendEvidence;
      try {
        if ('single' in job.rebalance) {
          if (job.market !== 'native' || !pairs.native.single) return reject('native_unavailable', '单腿执行服务未启用', 409);
          if (now() >= job.deadlineAt) reject('deadline', '任务已到期，未发送', 409);
          evidence = await pairs.native.single.guard(job.legs[0], job.rebalance, job.id);
        } else evidence = { books: await guardRebalance(job) };
      }
      catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 200) : '发送前检查失败';
        const retry = error instanceof ContractError && error.code === 'venue_read_failed';
        if (retry && now() < job.deadlineAt) { write(() => { const current = readJob(job.id); current.reason = reason; saveJob(current); }); return; }
        write(() => finish(readJob(job.id), 'failed', reason)); return;
      }
      await sendLead(job, evidence, 0, 0);
      return;
    }
    if (orders.some(item => !SETTLED.has(item.state))) return;
    if ('single' in job.rebalance && orders.some(item => !isZero(item.filledQuantity))) {
      // Don't release the source and target on a stale pre-fill snapshot. A restart only verifies the original fill.
      const leg = job.legs[0], at = now();
      try {
        const snapshot = await readPairAccount(bindingStillValid(leg), leg.symbol, undefined, true);
        checkAccountFresh(snapshot, now(), budgets.sendQuoteMaxAgeMs);
        const actual = checkLegAccount({ ...leg, quantity: '0' }, snapshot, job.action);
        if (snapshot.receivedAt < at || actual.positionMode !== leg.positionMode || !isZero(positionOf(snapshot, leg.symbol, leg.side === 'long' ? 'short' : 'long'))
          || cmp(actual.baseline, expectedPosition(job, 0, orders)) !== 0) reject('position_changed', '单腿持仓尚未反映已核实成交', 409);
      } catch (error) {
        if (error instanceof WriterLostError) throw error;
        write(() => {
          const current = readJob(job.id);
          current.hedgeWaitSince ??= at;
          current.reason = '单腿成交已确认，等待账户持仓与原单一致，不再发单';
          if (now() >= current.hedgeWaitSince + budgets.unresolvedGraceMs) {
            for (const op of orders) if (!isZero(op.filledQuantity)) { op.nativePositionPending = true; saveOp(op); }
            finish(current, 'attention', '单腿成交后持仓未核清，请人工核对原单与实仓');
          } else saveJob(current);
        });
        return;
      }
    }
    write(() => settleJob(readJob(job.id)));
  }

  /** The lead's next order: a market or limit lead sends the batch whole, a local chase posts it at its target price. */
  async function sendLead(job: Job, evidence: SendEvidence, batch: number, attempt: number, quantity = (job.batches ?? [job.legs[0].quantity])[0] as string): Promise<void> {
    const lead = job.legs[0];
    await send(job, 0, quantity, attempt, { batch, price: lead.orderType === 'local-chase' ? chaseTarget(lead, evidence.books[0], evidence.execution?.limit) : evidence.execution?.limit ?? null, evidence });
  }
  /** The job's lead order still resting at the venue (a strategy is handled by its own paths). */
  const restingLeadOrder = (jobId: string): Operation | undefined => legOps(jobId, 0).find(item => item.state === 'open' && !isStrategy(item));
  /** Records why the resting lead needs to settle before the job can continue; the first reason stays. */
  function holdLead(op: Operation, reason: string): void {
    write(() => {
      const current = readJob(op.jobId);
      if (current.leadWithdraw) return;
      current.leadWithdraw = reason.slice(0, 240);
      const detail = reason.slice(0, 160);
      current.reason = canCancel(op)
        ? `${isPair(current) ? '正在撤销首腿挂单' : '正在撤销调平委托'}：${detail}`
        : `${VENUE_NAMES[op.venue]} 委托不支持撤单，继续核对原委托。${detail}`;
      saveJob(current);
    });
  }
  /** Why the lead was being withdrawn, ahead of a reason that would otherwise hide it. */
  const withdrawnFor = (job: Job): string => job.leadWithdraw ? `${isPair(job) ? '撤首腿挂单' : '撤调平委托'}（${job.leadWithdraw.slice(0, 120)}）时：` : '';
  /** A lead order that neither rested nor filled. */
  const missed = (op: Operation): boolean => isZero(op.filledQuantity) && (op.state === 'rejected' || op.state === 'not-sent' || op.state === 'not-created' || (op.state === 'canceled' && op.venueStatus === 'expired'));
  interface BatchQuantity { batch: number; quantity: string }
  function rememberLeadSkip(job: Job, skipped?: BatchQuantity): boolean {
    if (!skipped || job.leadSkipped?.[skipped.batch] === skipped.quantity) return false;
    job.leadSkipped = { ...job.leadSkipped, [skipped.batch]: skipped.quantity };
    return true;
  }
  /** Decide from settled leads alone. A local remainder skipped by size can coexist with an order for the following batch. */
  function nextLead(job: Job, leads: readonly Operation[]): { order?: BatchQuantity; end?: string; skipped?: BatchQuantity } {
    const lead = job.legs[0], plan = job.batches ?? [lead.quantity], last = leads.at(-1) as Operation, batch = last.batch ?? 0;
    if (leads.length >= budgets.chaseOrderLimit) return { end: `首腿已发送 ${leads.length} 笔委托，达到上限，不再发送` };
    let skipped: BatchQuantity | undefined;
    if (limitRefusal(job, last) && lead.orderType === 'market') {
      return { order: { batch, quantity: plan[batch]! } };
    }
    if (lead.orderType === 'local-chase') {
      let misses = 0;
      for (const item of [...leads].reverse()) { if (!missed(item)) break; misses += 1; }
      if (misses >= budgets.chaseFailureLimit) return { end: `首腿连续 ${misses} 次挂单未成功（${(last.note ?? last.venueStatus ?? last.state).slice(0, 80)}），停止追价` };
      const left = sub(plan[batch] as string, add('0', ...leads.filter(item => (item.batch ?? 0) === batch).map(item => item.filledQuantity)));
      // A remainder the venue would refuse as an opening order (minimum notional at the preview bid, with headroom once the batch
      // has partly filled; a whole batch passed the preview's own check) ends the batch.
      const margin = cmp(left, plan[batch] as string) < 0 ? MIN_NOTIONAL_MARGIN : '1';
      const refusable = job.action === 'open' && cmp(mul(exposure(left, lead.instrument), lead.quote.bid), mul(lead.instrument.minNotional, margin)) < 0;
      if (cmp(left, lead.instrument.minQuantity) >= 0 && !refusable) return { order: { batch, quantity: left } };
      if (cmp(left, '0') > 0) skipped = { batch, quantity: left };
    } else if (last.state === 'rejected' || last.state === 'not-sent' || last.state === 'not-created') {
      // A whole batch refused or never sent would be refused again; an IOC that found no price within the bound is not.
      return isZero(last.filledQuantity) && leads.length > 1 ? { end: `第 ${batch + 1} 批首腿未发出（${(last.note ?? last.state).slice(0, 80)}），不再发送后续批次` } : {};
    }
    return { skipped, order: batch + 1 < plan.length ? { batch: batch + 1, quantity: plan[batch + 1] as string } : undefined };
  }
  /** Moves a local chase order that has rested chaseRepriceMs once its target price moved; a book that cannot be read leaves it. */
  async function reprice(job: Job, op: Operation): Promise<void> {
    if (op.sentAt === null || now() - op.sentAt < budgets.chaseRepriceMs) return;
    const leg = job.legs[0], posted = (op.request as OrderRequest).limitPrice as string;
    let target: string;
    try {
      const quote = await readQuote(leg.venue, leg.symbol);
      checkBook(quote, now(), budgets.sendQuoteMaxAgeMs);
      target = chaseTarget(leg, quote);
    } catch (error) {
      if (error instanceof WriterLostError) throw error;
      return;
    }
    if (cmp(target, posted) !== 0) {
      await cancel(job, op, `追价改价 ${posted} → ${target}`);
      // Re-enter the ordinary guards only after the old order's terminal report was persisted.
      if (job.market === 'native' && job.legs[0].nativeLead && SETTLED.has(readOp(op.id).state)) wakeNative(job);
    }
  }

  /**
   * A chasing hedge order that rested chaseRepriceMs is withdrawn once its target price moved or the lead's fills changed
   * what it should hedge; the next pass posts the gap afresh. A book that cannot be read leaves it.
   */
  async function repriceHedge(job: PairJob, op: Operation, wanted: string, leadGoesOn: boolean): Promise<void> {
    if (op.sentAt === null || now() - op.sentAt < budgets.chaseRepriceMs) return;
    const leg = job.legs[1], request = op.request as OrderRequest, posted = request.limitPrice as string, left = sub(request.quantity, op.filledQuantity);
    // An opening post partly filled down to less than the active posting threshold (1.2x minNotional while lead goes on,
    // aligned with hedgeNow; 1.0x minNotional once lead stopped) or below minQuantity could not be posted again: it rests
    // where it is until it fills or its chase time is up (docs/oil.md 13.3); only more to hedge replaces it.
    const minNotionalThreshold = leadGoesOn ? mul(leg.instrument.minNotional, MIN_NOTIONAL_MARGIN) : leg.instrument.minNotional;
    const tooSmall = cmp(left, leg.instrument.minQuantity) < 0
      || (job.action === 'open' && cmp(mul(exposure(left, leg.instrument), leg.quote.bid), minNotionalThreshold) < 0);
    if (tooSmall && cmp(wanted, left) <= 0) return;
    let price: string;
    try {
      const quote = await readQuote(leg.venue, leg.symbol);
      checkBook(quote, now(), budgets.sendQuoteMaxAgeMs);
      price = chaseTarget(leg, quote);
    } catch (error) {
      if (error instanceof WriterLostError) throw error;
      return;
    }
    if (cmp(price, posted) !== 0) await cancel(job, op, `对冲追价改价 ${posted} → ${price}`);
    else if (cmp(wanted, left) !== 0 && cmp(wanted, leg.instrument.minQuantity) >= 0) await cancel(job, op, `对冲追价改量 ${left} → ${wanted}`);
  }
  /**
   * Whether a chasing hedge must give up posting and send the rest to market: its gap chased past chaseTimeoutMs, its last
   * chaseFailureLimit posts neither rested nor filled (refused, not sent, not delivered or expired by the venue), or its orders
   * reached the job's order limit less the market hedges' attempts.
   */
  function hedgeChaseOver(job: PairJob, hedges: readonly Operation[]): boolean {
    let misses = 0;
    for (const item of [...hedges].reverse()) { if (!isPostedHedge(item) || !missed(item)) break; misses += 1; }
    // The job's order limit keeps room for the market orders that hedge the rest.
    // A limit configured at or below the market attempts leaves no room to post: the hedge goes straight to market.
    return hedgeChaseTimedOut(job, now()) || misses >= budgets.chaseFailureLimit || hedges.length >= budgets.chaseOrderLimit - budgets.hedgeAttempts;
  }
  function hedgeChaseTimedOut(job: PairJob, at: number): boolean {
    return job.hedgeChaseSince != null && at >= job.hedgeChaseSince + (job.legs[1].chaseTimeoutMs ?? HEDGE_CHASE_TIMEOUT_MS);
  }

  /**
   * Orders are cancelled only when withdrawing. A strategy is stopped then too, and also when the venue paused it, since a
   * paused strategy neither fills nor ends; one already ended is only read again until its children settle.
   */
  function wantsStop(op: Operation, withdraw: boolean, continueNativeCancel = false): boolean {
    if (!isStrategy(op)) return withdraw || (continueNativeCancel && op.leg === 0 && op.cancelSent > 0);
    return op.remoteId !== null && op.identityVerifiedAt != null && op.identityMismatchAt == null && op.strategyStatus !== 'terminal' && (withdraw || op.strategyStatus === 'paused');
  }
  /** A strategy create without an answer goes to a person at once: waiting cannot make it any more knowable. */
  function holdOrphan(jobId: string, ops = opsOf(jobId)): boolean {
    const orphan = ops.find(isOrphanStrategy);
    if (!orphan) return false;
    write(() => {
      const current = readJob(jobId);
      if (!FINAL_JOB.has(current.status)) finish(current, 'attention', orphanReason(orphan));
    });
    return true;
  }
  const orphanReason = (orphan: Operation): string => `${VENUE_NAMES[orphan.venue]} 追价策略创建结果未知（交易所无客户编号，无法自动核对；${(orphan.note ?? '无回报').slice(0, 100)}），不再发送；需人工填写策略编号认领、在观察窗后确认未创建，或强制释放`;
  const isUnverifiableOrder = (op: Operation): boolean => op.kind === 'order' && op.state === 'unknown' && op.remoteId === null && op.releasedAt == null && !hasClientOrderId(op.venue);
  const unverifiableOrderReason = (op: Operation): string => `${VENUE_NAMES[op.venue]} 委托结果未知（接口无客户订单号，无法自动核对；${(op.note ?? '无回报').slice(0, 100)}），不再发送；请先在交易所核对实际持仓与成交后再人工确认`;
  /** Stops at once and escalates to manual review when a venue without clientOrderId leaves an unknown create without remoteId (L039/L093/L212). */
  function holdUnverifiableOrder(jobId: string, ops = opsOf(jobId)): boolean {
    const unknownOrder = ops.find(isUnverifiableOrder);
    if (!unknownOrder) return false;
    const reason = unverifiableOrderReason(unknownOrder);
    const resting = restingLeadOrder(jobId);
    if (resting) {
      holdLead(resting, reason);
      return false;
    }
    write(() => {
      const current = readJob(jobId);
      if (!FINAL_JOB.has(current.status)) finish(current, 'attention', reason);
    });
    return true;
  }

  /** Hedge the lead's actual fill in the planned proportion, floored to the hedge venue's step. */
  function hedgeQuantityFor(job: PairJob, leadFilled: string): string {
    const [lead, hedge] = job.legs;
    return proportionalHedge(hedge.quantity, lead.quantity, leadFilled, hedge.instrument.quantityStep);
  }

  /** note: why the lead stopped early, when it did. */
  function settleJob(job: Job, note?: string): void {
    if (FINAL_JOB.has(job.status)) return;
    if (!isPair(job)) { settleRebalance(job); return; }
    const ops = opsOf(job.id), filled = (index: 0 | 1) => add('0', ...ops.filter(item => item.leg === index).map(item => item.filledQuantity));
    const leadExposure = exposure(filled(0), job.legs[0].instrument), hedgeExposure = exposure(filled(1), job.legs[1].instrument);
    if (job.nativeIncreaseConflict) {
      finish(job, isZero(leadExposure) && isZero(hedgeExposure) ? 'failed' : 'attention', job.nativeIncreaseConflict);
      return;
    }
    const allLeads = ops.filter(item => item.leg === 0), lead = [...allLeads].sort((a, b) => attemptOf(a) - attemptOf(b)).at(-1);
    const leadsOf = allLeads.filter(item => item === lead || !limitRefusal(job, item));
    const refused = ops.filter(item => item.leg === 1).sort((a, b) => attemptOf(a) - attemptOf(b)).at(-1);
    if (note === undefined && job.leadWithdraw) {
      const fullyFilled = lead?.venueStatus === 'filled' && historicalDecimal(() => cmp(lead.filledQuantity, lead.request?.quantity) === 0, false);
      const outcome = fullyFilled ? '该笔首腿挂单已全部成交' : lead?.venueStatus === 'canceled' ? '已撤销首腿挂单' : '已停止新增首腿委托';
      note = `对冲腿一度无法发送，${outcome}`;
    }
    if (isZero(leadExposure) && isZero(hedgeExposure)) {
      // A protected market lead is an IOC at its bound: every lead order expiring unfilled says the book was past it.
      const expired = job.legs[0].orderType === 'market' && leadsOf.length > 0 && leadsOf.every(item => item.state === 'canceled' && item.reasonCode !== 'non_ioc' && isZero(item.filledQuantity));
      const priceMoved = job.legs[0].orderType === 'market' && leadsOf.length > 0 && leadsOf.every(item => item.state === 'not-sent' && item.reasonCode === 'price_moved' && isZero(item.filledQuantity));
      const stopped = stopRequested(job.id) || !!job.peerHalt;
      const nativeIoc = job.market === 'native' && job.legs[0].orderType === 'market' && leadsOf.length === 1 && !refused && lead && isZero(lead.filledQuantity);
      const nativeChase = job.market === 'native' && job.legs[0].orderType === 'local-chase' && leadsOf.length > 0 && !refused && leadsOf.every(item => isZero(item.filledQuantity));
      const nativeChaseCode = !nativeChase ? undefined
        : leadsOf.some(item => item.reasonCode === 'non_ioc') ? 'native_non_ioc'
        : leadsOf.every(item => item.state === 'rejected' && item.reasonCode === 'price_moved') ? 'native_price_rejected'
        : leadsOf.every(item => (item.state === 'canceled' && item.reasonCode !== 'non_ioc')
          || (item.state === 'rejected' && item.reasonCode === 'price_moved')
          || item.state === 'not-created'
          || (item.state === 'not-sent' && (item.reasonCode === 'price_moved' || item.reasonCode === 'quote_unavailable' || item.reasonCode === 'pre_send_transient')))
          ? 'lead_unfilled' : undefined;
      const nativeCode = (nativeIoc && lead.state === 'rejected' && lead.reasonCode === 'price_moved' ? 'native_price_rejected'
        : nativeIoc && lead.state === 'not-sent' && lead.reasonCode === 'quote_unavailable' ? 'native_quote'
        : nativeIoc && lead.state === 'not-sent' && lead.reasonCode === 'pre_send_transient' ? 'native_pre_send'
        : nativeIoc && lead.reasonCode === 'non_ioc' ? 'native_non_ioc'
        : nativeIoc && lead.state === 'not-created' ? 'native_not_created' : undefined) ?? nativeChaseCode;
      const refusal = lead?.state === 'not-sent' ? lead.note : (nativeIoc || nativeChase) && lead?.state === 'rejected'
        ? nativeCode === 'native_price_rejected' ? '交易所因价格或只挂单/即时成交条件拒单' : '交易所拒绝，未确认是价格原因'
        : nativeCode === 'native_non_ioc' ? '交易所因其他原因撤单，请核对' : undefined;
      finish(job, stopped ? 'stopped' : 'failed', `首腿未成交（${note ?? refusal ?? lead?.state ?? '未发送'}），未发送对冲腿`, stopped ? undefined : nativeCode ?? (expired ? 'lead_unfilled' : priceMoved ? 'price_moved' : undefined));
      return;
    }
    const pairExposure = pairs[marketOfJob(job)].exposure;
    if (pairExposure === null) {
      // Proportional pairs complete when the hedge fills exactly what the lead's fill asks for.
      const target = hedgeQuantityFor(job, filled(0)), missing = sub(target, filled(1));
      if (isZero(missing)) {
        const short = cmp(filled(0), job.legs[0].quantity) < 0 ? `首腿成交 ${filled(0)}，计划 ${job.legs[0].quantity}；对冲腿按比例成交 ${filled(1)}` : null;
        finish(job, 'completed', [note, short].filter(Boolean).join('；') || null);
        return;
      }
      const why = refused?.state === 'rejected' && !isPostedHedge(refused) ? `对冲腿被交易所拒绝（${(refused.note ?? '').slice(0, 80)}），不再补发；` : stopRequested(job.id) ? '已请求停止，不再补发对冲腿；' : '';
      finish(job, 'attention', `${why}两腿成交不平衡：${legLabel(job.legs, 0)} ${filled(0)}，${legLabel(job.legs, 1)} ${filled(1)}，按计划比例对冲腿应为 ${target}，相差 ${missing}；敞口保留，需人工处理`);
      return;
    }
    const gap = sub(leadExposure, hedgeExposure);
    const unit = pairExposure.unit(job.legs[0].symbol);
    if (isZero(gap) && job.market === 'native' && job.legs[0].nativeLead?.tif === 'fok' && cmp(filled(0), job.legs[0].quantity) !== 0) {
      finish(job, 'attention', 'FOK 首腿发生异常部分成交，已按回报对冲，请核对委托与持仓');
      return;
    }
    if (isZero(gap)) {
      // Level but short of the plan (an IOC partly filled, a chase or batches cut off): say how far it got.
      const planned = exposure(job.legs[0].quantity, job.legs[0].instrument);
      const short = cmp(leadExposure, planned) < 0 ? `两腿各成交 ${leadExposure} ${unit}，计划 ${planned} ${unit}` : null;
      finish(job, 'completed', [note, short].filter(Boolean).join('；') || null);
      return;
    }
    const why = refused?.state === 'rejected' && !isPostedHedge(refused) ? `对冲腿被交易所拒绝（${(refused.note ?? '').slice(0, 80)}），不再补发；` : stopRequested(job.id) ? '已请求停止，不再补发对冲腿；' : '';
    finish(job, 'attention', `${why}两腿成交不平衡：${legLabel(job.legs, 0)} ${filled(0)}，${legLabel(job.legs, 1)} ${filled(1)}，未对冲 ${gap} ${unit}；敞口保留，需人工处理`);
  }

  /** A partial fill still levels part of the gap and leaves no new exposure, so it completes; nothing is sent for the rest. */
  function settleRebalance(job: RebalanceJob): void {
    const ops = legOps(job.id, 0), leg = job.legs[0], filled = add('0', ...ops.map(item => item.filledQuantity)), last = ops.at(-1);
    if (isZero(filled)) {
      const why = !last ? '未发送' : last.state === 'canceled' ? '价格保护界限内没有成交，已由交易所撤销' : last.state === 'rejected' ? '交易所拒绝' : last.state === 'not-created' ? '未送达交易所' : last.state === 'not-sent' ? '未发送' : last.state;
      finish(job, stopRequested(job.id) ? 'stopped' : 'failed', `调平委托未成交（${why}${last?.note ? `：${last.note.slice(0, 120)}` : ''}）`);
      return;
    }
    if (cmp(filled, leg.quantity) === 0) { finish(job, 'completed', null); return; }
    finish(job, 'completed', `调平委托成交 ${filled}，计划 ${leg.quantity}；未成交部分已由交易所撤销，可重新预览再调平`);
  }

  // ---- retention ---------------------------------------------------------------
  const ACK_RECONCILE_MAX_ATTEMPTS = 3;
  // Only history of jobs that are over, have every order settled (or converged after bounded post-acknowledge checks)
  // and need no one's attention is removed; force-released strategies and unacknowledged exposures keep their evidence (plan 6.1).
  const DONE_JOB = `SELECT id FROM jobs j WHERE j.final = 1 AND j.updated_at < ?
    AND NOT (j.status = 'attention' AND json_extract(j.json, '$.acknowledgedAt') IS NULL)
    AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.job_id = j.id AND
      (json_extract(o.json, '$.nativePositionPending') = 1 OR (o.settled = 0 AND
       (json_extract(o.json, '$.ackSettledAt') IS NULL OR json_extract(o.json, '$.releasedAt') IS NOT NULL
        OR (json_extract(j.json, '$.market') = 'native' AND json_extract(o.json, '$.nativeManualAt') IS NULL)))))`;
  let prunedAt = 0;
  /** Deletes at most pruneBatch rows per table in one short transaction; returns what it removed. */
  function prune() {
    const cutoff = now() - budgets.historyRetentionMs, limit = budgets.pruneBatch;
    return write(() => {
      const events = Number(db.prepare(`DELETE FROM events WHERE seq IN (SELECT seq FROM events WHERE at < ? AND (job_id IS NULL OR job_id IN (${DONE_JOB})) ORDER BY seq LIMIT ?)`).run(cutoff, cutoff, limit).changes);
      const commandKinds = ledgerExtension.retainedCommandKinds;
      const placeholders = commandKinds.map(() => '?').join(', ');
      const commands = Number(db.prepare(`DELETE FROM commands WHERE request_id IN (SELECT request_id FROM commands WHERE accepted_at < ? AND (kind IN (${placeholders}) OR job_id IN (${DONE_JOB})) LIMIT ?)`).run(cutoff, ...commandKinds, cutoff, limit).changes);
      const previews = Number(db.prepare(`DELETE FROM previews WHERE id IN (SELECT id FROM previews WHERE expires_at < ? AND (consumed_job IS NULL OR consumed_job IN (${DONE_JOB})) LIMIT ?)`).run(cutoff, cutoff, limit).changes);
      const removed = { events, commands, previews, ...ledgerExtension.prune(cutoff, limit) };
      if (Object.values(removed).some(count => count > 0)) event(null, 'history-pruned', { ...removed, before: cutoff });
      return removed;
    });
  }

  // ---- loop --------------------------------------------------------------------
  /** History pruning at most once per pruneIntervalMs; runs from the jobs pass or, without it, its own loop. */
  function maintain(): void {
    if (now() - prunedAt < budgets.pruneIntervalMs) return;
    prunedAt = now();
    try { prune(); } catch (error) { if (error instanceof WriterLostError) throw error; }
  }

  /** Reconcile, hedge and cancel jobs. */
  async function runJobs(): Promise<void> {
    if (!acquire()) return;
    maintain();
    for (const job of unfinishedJobs()) {
      try { await progress(job); }
      catch (error) {
        if (error instanceof WriterLostError) throw error;
        write(() => { const current = readJob(job.id); current.reason = `本轮处理失败：${error instanceof Error ? error.message.slice(0, 160) : '未知'}`; saveJob(current); });
      }
    }
    // A disputed order stays frozen. Other, freshly verified orders (including ordinary resting orders discovered after unknown creates) can still be withdrawn before manual takeover.
    const pending = unsettledOps();
    const disputedJobs = new Set(pending.filter(op => op.identityMismatchAt != null).map(op => op.jobId));
    for (const op of pending) {
      const job = readJob(op.jobId);
      if (job.status !== 'attention') continue;
      try {
        recoverIdle(op);
        const current = readOp(op.id);
        if (job.acknowledgedAt != null) {
          if (current.releasedAt != null || current.ackSettledAt != null) continue;
          const irreconcilable = current.identityMismatchAt != null
            || (isStrategy(current) ? current.remoteId === null : !hasClientOrderId(current.venue) && current.remoteId === null);
          if (irreconcilable) {
            write(() => {
              const cur = readOp(op.id);
              if (!SETTLED.has(cur.state) && cur.releasedAt == null && cur.ackSettledAt == null) {
                cur.ackSettledAt = now();
                saveOp(cur);
              }
            });
            continue;
          }
          const checks = current.ackReconcileChecks ?? 0;
          if (checks >= ACK_RECONCILE_MAX_ATTEMPTS) {
            write(() => {
              const cur = readOp(op.id);
              if (!SETTLED.has(cur.state) && cur.releasedAt == null && cur.ackSettledAt == null) {
                cur.ackSettledAt = now();
                saveOp(cur);
              }
            });
            continue;
          }
          if (checks > 0 && current.ackReconcileAt != null) {
            const delay = Math.min(budgets.absentSpacingMs * (2 ** (checks - 1)), 60_000);
            const elapsed = now() - current.ackReconcileAt;
            if (elapsed >= 0 && elapsed < delay) continue;
          }
          if (current.bitgetCloseRecheck) {
            // Do not spend the upgrade window while waiting for the original account.
            // Reserve before I/O so a restart or a rejected late receipt still consumes the read.
            const leg = legAt(job, current.leg), row = accountFor(leg.venue);
            if (!row || row.account_key !== leg.accountKey || row.account_mode !== leg.accountMode || !venueAvailable(leg.venue)
              || connectorFor(leg.venue).matchesBinding?.(bindingOf(row)) === false) continue;
          }
          if (current.bitgetCloseRecheck || job.market !== 'native') {
            if (job.market !== 'native') reserveHandoffRead(current);
            current.ackReconcileChecks = checks + 1;
            current.ackReconcileAt = now();
            write(() => saveOp(current));
          }
          if (current.state === 'unknown' || current.state === 'open') {
            await reconcile(job, current);
          }
          const latest = readOp(op.id);
          if (!SETTLED.has(latest.state) && latest.releasedAt == null && readJob(op.jobId).acknowledgedAt != null) {
            write(() => {
              const cur = readOp(op.id);
              if (SETTLED.has(cur.state) || cur.releasedAt != null || cur.ackSettledAt != null) return;
              const nextChecks = checks + 1;
              delete cur.handoffReading;
              cur.ackReconcileChecks = nextChecks;
              cur.ackReconcileAt = now();
              if (nextChecks >= ACK_RECONCILE_MAX_ATTEMPTS) {
                cur.ackSettledAt = now();
                cur.note = `${cur.note ? `${cur.note}；` : ''}人工接管后已完成 ${nextChecks} 次复核仍未结清，停止后台轮询`;
              }
              saveOp(cur);
            });
          }
          continue;
        }
        const verifyWithdrawal = !!job.fourLegQuantityIssue || disputedJobs.has(job.id) || !isStrategy(current);
        if (verifyWithdrawal && (current.identityMismatchAt != null || !originalOrder(job, current))) continue;
        const verifiedOpen = (current.state === 'unknown' || current.state === 'open') && await reconcile(job, current);
        const latest = readOp(op.id);
        // Read again: a person may have acknowledged the job while the reconcile above was waiting on the venue.
        const shouldWithdraw = verifyWithdrawal ? verifiedOpen === true : (latest.adoptedAt != null || verifiedOpen === true);
        if (shouldWithdraw && readJob(op.jobId).acknowledgedAt == null && latest.state === 'open' && wantsStop(latest, true) && canCancel(latest)
          && cancelDue(latest) && (latest.manualStopAt == null || now() - latest.manualStopAt >= budgets.cancelRetryMs)) {
          const stopTries = Math.max(latest.manualStops ?? 0, latest.manualNotSentStops ?? 0);
          if (stopTries >= budgets.cancelAttempts) {
            const note = verifyWithdrawal ? `原委托已尝试撤销 ${stopTries} 次，需人工核对` : strategyNote(latest);
            if (latest.note !== note) write(() => { const current = readOp(op.id); current.note = note; saveOp(current); });
          } else {
            write(() => { const current = readOp(op.id); current.manualStops = (current.manualStops ?? 0) + 1; current.manualStopAt = now(); saveOp(current); });
            await cancel(job, readOp(op.id), undefined, true);
          }
        }
      } catch (error) { if (error instanceof WriterLostError) throw error; }
    }
  }
  let runChain: Promise<unknown> = Promise.resolve();
  const runSerialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = runChain.then(work, work);
    runChain = next.catch(() => undefined);
    return next;
  };
  const tickJobs = singleFlight(() => runSerialized(runJobs));

  // Acknowledgement released the contract, so neither the current net position nor a
  // client-id miss can settle these attempts. Keep the original job final throughout.
  function handoffView(job: Job, op: Operation) {
    const leg = legAt(job, op.leg);
    const blocked = job.market === 'native' ? '请在原生跨所持仓页刷新并核对归属'
      : op.releasedAt != null ? '追价策略已强制释放，请到原交易所核实策略及子单'
      : op.identityMismatchAt != null || !originalOrder(job, op) || boundedFill(op) === null || job.fourLegQuantityIssue
        ? '原委托身份或累计量冲突，请核对客户号、交易所编号和逐笔明细'
      : op.ackSettledAt == null ? '后台仍在核对原单'
      : !['open', 'unknown'].includes(op.state) || ((isStrategy(op) || !hasClientOrderId(op.venue)) && !op.remoteId)
        ? '缺少可查询的原委托或策略编号，请在原交易所核对' : null;
    return { jobId: job.id, market: job.market, venue: op.venue, symbol: leg.symbol, clientOrderId: op.clientOrderId,
      remoteId: op.remoteId, filled: op.filledQuantity, state: op.state, at: op.preparedAt,
      review: blocked ? null : digest([job.id, job.acknowledgedAt, leg.accountKey, leg.accountMode, op]),
      message: blocked ?? (op.handoffReading || op.handoffIncomplete
        ? '先前核对中断，请复核原号及异主证据，未核清继续隔离'
        : op.handoffReview?.result ?? '后台复核已结束，请按原号查询终态和累计成交'),
      lastReview: op.handoffReview ?? null };
  }
  function handoffs(after = 0) {
    if (!Number.isSafeInteger(after) || after < 0) reject('cursor', '页码无效');
    const rows = db.prepare(`SELECT o.rowid AS cursor, o.json FROM operations o JOIN jobs j ON j.id=o.job_id
      WHERE o.rowid > ? AND o.settled=0 AND j.status='attention' AND json_extract(j.json,'$.acknowledgedAt') IS NOT NULL
      ORDER BY o.rowid LIMIT 21`).all(after);
    return { items: rows.slice(0, 20).map(row => {
      const op = JSON.parse(String(row.json)) as Operation;
      return handoffView(readJob(op.jobId), op);
    }), next: rows.length > 20 ? Number(rows[19]!.cursor) : null };
  }
  // This is an audit note, never a receipt, permission, or change to the original request.
  function reviewLogin(input: unknown, session: string) {
    const raw = exactKeys(input, ['requestId', 'domain', 'operation', 'original', 'confirm']);
    const requestId = text(raw.requestId, '复核编号', UUID);
    const domain = text(raw.domain, '所属域', /^(execution|oil-rules|dex|options|apyx|mev|exdiv-arb)$/);
    const operation = text(raw.operation, '操作', /^[a-z][a-z0-9-]{0,63}$/);
    const original = text(raw.original, '旧请求编号', /^[a-zA-Z0-9_.:-]{1,128}$/);
    if (raw.confirm !== true) reject('review_required', '请先逐项核对原任务、成交与账户状态');
    const key = digest([session, requestId, domain, operation, original]);
    return write(() => {
      const type = 'login-handoff';
      const prior = db.prepare("SELECT json FROM events WHERE job_id IS NULL AND type=? AND json_extract(json,'$.requestId')=? LIMIT 1")
        .get(type, requestId);
      if (prior && JSON.parse(String(prior.json)).key !== key) reject('request_reused', '本复核编号已用于其他记录', 409);
      if (!prior) event(null, type, { requestId, domain, operation, key, original: digest(original), operator: digest(session) });
      return { requestId, recorded: true };
    });
  }
  function reviewHandoff(input: unknown, session: string) {
    const raw = exactKeys(input, ['jobId', 'requestId', 'review']);
    const { jobId, requestId } = manualId(raw);
    const review = text(raw.review, '原委托依据', /^[a-f0-9]{64}$/);
    const kind = 'review-handoff', payload = digest({ kind, jobId, review });
    return runSerialized(async () => {
      assertWriter();
      const job = readJob(jobId);
      if (replayedCommand(db, requestId, kind, payload, session)) return { message: '本次复核已登记，请刷新查看最新结果' };
      const op = opsOf(jobId).find(item => !SETTLED.has(item.state) && handoffView(job, item).review === review);
      if (!op || job.acknowledgedAt == null || job.status !== 'attention' || lockOfJobStmt.get(jobId)) {
        return reject('handoff_changed', '人工接管状态或原单证据已变化，请刷新', 409);
      }
      const leg = legAt(job, op.leg);
      // A verified same-UID key rotation permits an original-number read only.
      // Freeze that version for the entire read. Never update the original send binding.
      const account = accountFor(leg.venue);
      if (!account || account.account_key !== leg.accountKey || account.account_mode !== leg.accountMode)
        return reject('binding_changed', '请恢复原账户和账户模式后复核', 409);
      const currentLeg = { ...leg, credentialVersion: account.credential_version };
      const binding = bindingStillValid(currentLeg);
      const verify = () => {
        assertWriter();
        bindingStillValid(currentLeg);
        if (!venueAvailable(leg.venue) || connectorFor(leg.venue).matchesBinding?.(binding) === false)
          reject('binding_changed', '原账户连接不可用，请恢复原绑定再复核', 409);
      };
      verify();
      write(() => {
        const at = now();
        recordCommand(db, { requestId, kind, digest: payload, session, target: jobId, acceptedAt: at });
        reserveHandoffRead(op);
        op.handoffReview = { at, requestId, count: (op.handoffReview?.count ?? 0) + 1, result: '复核未完成，请按原号核对身份及累计成交' };
        saveOp(op);
        event(jobId, 'handoff-review', { requestId, op: op.id });
      });
      await reconcile(job, op, verify);
      return write(() => {
        const latest = readOp(op.id);
        const message = SETTLED.has(latest.state) ? `原委托已结清，累计成交 ${latest.filledQuantity}。请另行核实实际仓位`
          : latest.identityMismatchAt != null ? '原号身份冲突，请核实交易所编号和客户号'
          : latest.handoffIncomplete ? '上次读取中断且缺少留证，无法排除异主，已记录人工复查并保留隔离'
          : latest.handoffStrategyFloor && cmp(latest.handoffStrategyFloor, latest.filledQuantity) > 0
            ? '策略累计量须覆盖已核成交下限 ' + latest.handoffStrategyFloor
          : latest.cancelEvidence && cmp(latest.cancelEvidence.filledQuantity, latest.filledQuantity) > 0
            ? '原号终态须覆盖已保留的累计成交下限 ' + latest.cancelEvidence.filledQuantity
          : latest.note && latest.note !== op.note ? latest.note
          : latest.state === 'open' ? '原委托仍未结束，请在交易所核对余单、终态和逐笔成交'
          : '缺少原号终态或完整成交，仍保留待核，请核对交易所委托历史后再查';
        delete latest.handoffReading;
        latest.handoffReview!.result = message;
        saveOp(latest);
        event(jobId, 'handoff-reviewed', { requestId, op: op.id, state: latest.state, filled: latest.filledQuantity });
        return { message };
      });
    });
  }

  // Only a manual portfolio refresh can recheck an exhausted native hand-off. Pick at most one,
  // rotating through the oldest requests. No automatic cancellation or new order is possible here.
  const nativeRetry = db.prepare(`SELECT o.id FROM jobs j JOIN operations o ON o.job_id=j.id
    WHERE j.status='attention' AND json_extract(j.json, '$.market')='native'
      AND json_extract(j.json,'$.acknowledgedAt') IS NOT NULL AND json_extract(o.json,'$.nativeManualAt') IS NULL
      AND (json_extract(o.json,'$.nativePositionPending')=1 OR (o.settled=0 AND json_extract(o.json,'$.ackSettledAt') IS NOT NULL))
    ORDER BY json_extract(o.json,'$.nativeRetriedAt'), o.rowid LIMIT 1`);
  // Only exhausted post-ack reads and settled receipts qualify. Neither can be advanced by the jobs loop.
  // Do not enqueue a user refresh behind a send whose own pre-send guard waits on that refresh.
  const recheckNativeHandoff = singleFlight(async () => {
    if (!held || closed || retired || draining) return;
    assertWriter();
    const round = handoffRound;
    const row = nativeRetry.get();
    if (!row) return;
    let op = readOp(String(row.id));
    const job = readJob(op.jobId), leg = legAt(job, op.leg);
    if (op.nativeRetriedAt != null && now() - op.nativeRetriedAt < 5_000) return;
    write(() => { op.nativeRetriedAt = now(); saveOp(op); });
    if (!originalOrder(job, op) || manualOnly(op) || isStrategy(op) || op.releasedAt != null) return;
    try {
      const currentAccount = accountFor(leg.venue);
      if (!currentAccount || currentAccount.account_key !== leg.accountKey || currentAccount.account_mode !== leg.accountMode) return;
      const binding = bindingOf(currentAccount);
      const verifyBinding = () => {
        if (round !== handoffRound || closed || retired || draining) reject('native_review_changed', '持仓复核已失效', 409);
        return bindingStillValid({ ...leg, credentialVersion: binding.credentialVersion });
      };
      if (!SETTLED.has(op.state)) {
        await reconcile(job, op, verifyBinding);
        op = readOp(op.id);
      }
      if (!op.nativePositionPending || !SETTLED.has(op.state)) return;
      const at = now(), snapshot = await readPairAccount(binding, leg.symbol, undefined, true);
      checkAccountFresh(snapshot, now(), budgets.sendQuoteMaxAgeMs);
      const actual = checkLegAccount({ ...leg, quantity: '0' }, snapshot, job.action);
      if (snapshot.receivedAt < at || actual.positionMode !== leg.positionMode
        || !isZero(positionOf(snapshot, leg.symbol, leg.side === 'long' ? 'short' : 'long'))) return;
      write(() => {
        verifyBinding();
        const current = readOp(op.id);
        if (!current.nativePositionPending || current.filledQuantity !== op.filledQuantity || current.identityMismatchAt != null) return;
        const expected = expectedPosition(job, op.leg);
        if (cmp(actual.baseline, expected) !== 0) {
          current.nativePositionReview = { expected, actual: actual.baseline };
          saveOp(current);
          afterCommit(() => {
            if (round === handoffRound) positionGrant = { round, opId: current.id, generation, at: now(), binding,
              symbol: leg.symbol, side: leg.side, actual: actual.baseline };
          });
          return;
        }
        delete current.nativePositionReview;
        delete current.nativePositionPending;
        saveOp(current);
        event(job.id, 'native-handoff-position-verified', { op: op.id });
      });
    } catch (error) {
      if (error instanceof WriterLostError) throw error;
      // Leave the ledger and the residual block in place. Portfolio refresh still reports the actual positions.
    }
  });

  const history = createJobHistory(db, id => {
    const job = readJob(id), ops = opsOf(id), final = FINAL_JOB.has(job.status);
    const legs = job.legs.map(leg => {
      const mine = ops.filter(item => item.leg === leg.index);
      return {
        accountKey: leg.accountKey, side: leg.side, symbol: leg.symbol,
        filled: add('0', ...mine.map(item => item.filledQuantity)),
        uncertain: mine.some(item => item.releasedAt != null || (final && !SETTLED.has(item.state))),
      };
    });
    return { action: job.action, legs };
  }, records.marketCondition);

  function jobView(id: string) {
    const job = readJob(id), ops = opsOf(id);
    const review = nativeReviewOf(job, ops);
    const events = (eventsOfJobStmt.all(id) as { type: string; at: number; json: string }[]).reverse().map(row => ({ type: row.type, at: row.at, ...JSON.parse(row.json) }));
    const groupLegs = isPair(job) && job.group ? fillLegs(job, ops) : null;
    const latePriceReject = job.market === 'native' && job.status === 'attention' && ops.length === 1 && ops[0]!.leg === 0 &&
      ops[0]!.state === 'rejected' && ops[0]!.reasonCode === 'price_moved' && isZero(ops[0]!.filledQuantity);
    const lateBitget = job.market === 'native' && job.status === 'attention'
      && ops.some(op => op.venue === 'bitget' && op.cancelSent >= budgets.cancelAttempts)
      && ops.every(op => SETTLED.has(op.state));
    const reason = job.legs.some(legacyGate)
      ? ['旧版 Gate 任务，历史配平结果未核实，请按交易所实际成交复核', job.reason].filter(Boolean).join('。')
      : lateBitget ? ['原委托后续已核清，未自动补单。请按最新成交核对两侧仓位', job.reason && '转人工时的记录：' + job.reason].filter(Boolean).join('。')
      : latePriceReject ? [job.reason, '原单后续已核实为价格保护拒单，首腿零成交。已转人工，不自动重发'].filter(Boolean).join('。') : job.reason;
    return {
      id: job.id, endCode: job.endCode ?? null, ...(job.legs[0].nativeLead ? { nativeLead: { ...job.legs[0].nativeLead } } : {}),
      market: marketOfJob(job), preset: !isPair(job) ? 'rebalance' as const : job.legs[0].venue === job.legs[1].venue ? 'same-exchange' as const : 'cross-exchange' as const,
      rebalance: job.rebalance ? { method: job.rebalance.method } : null, group: job.group ?? null, peerHalt: job.peerHalt ?? null, leadSkipped: job.leadSkipped ? groupLegs?.[0].skipped ?? skippedOf(job) : null, leadDeviation: job.leadDeviation ?? null, action: job.action, status: job.status, reason, stopRequested: stopRequested(id), createdAt: job.createdAt, deadlineAt: job.deadlineAt, holdNewSends: job.holdNewSends,
      locked: !!lockOfJobStmt.get(id), acknowledgedAt: job.acknowledgedAt,
      ...(job.nativeRulePaused ? { nativeRulePaused: true as const } : {}),
      /** A strategy create without an answer waits for adoption, a confirmation of not-created or a release. */
      strategyPending: ops.some(isOrphanStrategy),
      ...(job.status === 'attention' && pendingBitgetPair(job, ops) ? { nativeOrderPending: true as const } : {}),
      ...(review ? { nativeManualOnly: true as const, nativeReview: review.token } : {}),
      /** current: the batch of the latest lead order (0 before the first), 1-based. */
      batches: job.batches ? { count: job.batches.length, current: ops.some(item => item.leg === 0) ? Math.max(...ops.filter(item => item.leg === 0).map(item => item.batch ?? 0)) + 1 : 0, intervalMs: job.batchIntervalMs ?? 0 } : null,
      legs: job.legs.map(leg => {
        const mine = ops.filter(item => item.leg === leg.index).sort((a, b) => attemptOf(a) - attemptOf(b)), op = mine.at(-1), groupLeg = groupLegs?.[leg.index];
        const filledQuantity = groupLeg?.filled ?? add('0', ...mine.map(item => item.filledQuantity));
        const averagePrice = filledQuantity === '无效' ? null : groupLeg && FINAL_JOB.has(job.status) ? historicalDecimal(() => averageOf(mine), null) : averageOf(mine);
        return { venue: leg.venue, symbol: leg.symbol, side: leg.side, orderSide: leg.orderSide, orderType: leg.orderType, plannedQuantity: groupLeg?.planned ?? leg.quantity, accountId: maskId(leg.accountId), priceBound: leg.priceBound ?? null, limitPrice: leg.limitPrice ?? null,
          contractSize: legacyGate(leg) ? '1' : leg.instrument?.contractSize ?? '无效', quantityStep: leg.instrument?.quantityStep ?? '0', skippedQuantity: groupLeg?.skipped ?? '0', plannedBarrels: groupLeg?.plannedBarrels ?? (legacyGate(leg) ? leg.quantity : exposure(leg.quantity, leg.instrument)), filledBarrels: groupLeg?.filledBarrels ?? (legacyGate(leg) ? filledQuantity : exposure(filledQuantity, leg.instrument)), averagePrice,
          previewQuote: { bid: leg.quote.bid, ask: leg.quote.ask },
          attempts: mine.length, filledQuantity,
          operation: op ? { kind: op.kind ?? 'order', clientOrderId: op.clientOrderId, state: op.state, quantity: op.request?.quantity ?? '无效', limitPrice: (op.request as { limitPrice?: string | null })?.limitPrice ?? null, filledQuantity: op.filledQuantity, averagePrice: op.averagePrice, remoteId: op.remoteId,
            venueStatus: op.venueStatus ?? null, verifiedWorking: op.verifiedWorking === true && op.identityMismatchAt == null, strategyStatus: op.identityVerifiedAt != null && op.identityMismatchAt == null ? op.strategyStatus ?? null : null,
            childrenSettled: op.childrenSettled ?? null, adoptedAt: op.adoptedAt ?? null, releasedAt: op.releasedAt ?? null, ackStrategyId: op.ackStrategyId ?? null, note: op.note } : null };
      }),
      events,
    };
  }

  const activeOrLockedAllStmt = db.prepare('SELECT id FROM jobs INDEXED BY jobs_unfinished WHERE final = 0 UNION SELECT job_id AS id FROM locks');
  const activeOrLockedByMarketStmts = new Map<Market, ReturnType<typeof db.prepare>>();
  const activeOrLockedIds = (market?: Market): string[] => {
    if (market === undefined) {
      return (activeOrLockedAllStmt.all() as { id: string }[]).map(row => row.id);
    }
    const { where, params } = records.marketCondition(market);
    let stmt = activeOrLockedByMarketStmts.get(market);
    if (!stmt) {
      const nativeHandoffs = market === 'native' ? ` UNION SELECT j.id FROM jobs j JOIN operations o ON j.id=o.job_id
        WHERE j.status='attention' AND json_extract(o.json,'$.nativeManualAt') IS NULL AND
        ((o.settled=0 AND (json_extract(o.json,'$.identityMismatchAt') IS NOT NULL OR
          (json_extract(o.json,'$.venue')='variational' AND json_extract(o.json,'$.remoteId') IS NULL)))
         OR json_extract(o.json,'$.nativePositionReview') IS NOT NULL)` : '';
      stmt = db.prepare(`SELECT id FROM jobs WHERE id IN (SELECT id FROM jobs INDEXED BY jobs_unfinished WHERE final = 0 UNION SELECT job_id FROM locks${nativeHandoffs}) AND (${where})`);
      activeOrLockedByMarketStmts.set(market, stmt);
    }
    return (stmt.all(...params) as { id: string }[]).map(row => row.id);
  };

  const executor = {
    owner,
    /** Rechecks the shared lease at an external writer’s transport boundary, including during drain. */
    assertWriter,
    get generation() { return generation; },
    get retired() { return retired; },
    get leaseLossDetail() { return leaseLossDetail; },
    budgets,
    acquire,
    prune,
    maintain,
    registerAccount,
    unregisterAccount,
    preview,
    publicPreview,
    confirm,
    previewFourLeg,
    publicFourLegPreview,
    confirmFourLeg,
    confirmedJob,
    requestStop,
    jobRequestStatus,
    handoffs, reviewHandoff, reviewLogin,
    acknowledge,
    adoptStrategy,
    confirmNotCreated,
    releaseStrategy,
    observe,
    tickJobs,
    jobView,
    unfinished: () => unfinishedJobs().map(job => job.id),
    /** A stop request only sets intent. Include locked attention jobs and every unsettled attempt, even on retry. */
    confirmedJobStops(ids: readonly string[]): number | null {
      const row = db.prepare(`SELECT COUNT(*) AS resolved, COUNT(*) FILTER (WHERE status = 'stopped') AS stopped
        FROM jobs WHERE id IN (SELECT value FROM json_each(?)) AND final = 1 AND status IN ('completed', 'failed', 'stopped')
        HAVING NOT EXISTS (SELECT 1 FROM jobs WHERE final = 0)
          AND NOT EXISTS (SELECT 1 FROM locks)
          AND NOT EXISTS (SELECT 1 FROM operations WHERE settled = 0)`).get(JSON.stringify(ids));
      return row?.resolved === ids.length ? Number(row.stopped) : null;
    },
    /** null when no caps are configured. */
    environment,
    notionalLimits: notionalView,
    recentJobStatuses: (limit = 20, market?: Market): { status: JobStatus; acknowledgedAt: number | null; locked: boolean; strategyPending: boolean }[] => {
      const count = Math.min(Math.max(1, Math.trunc(limit)), 100);
      const activeIds = activeOrLockedIds(market);
      const recentIds = history.recent(count, market).map(row => row.id);
      const seen = new Set<string>([...activeIds, ...recentIds]);
      if (seen.size === 0) return [];
      const selectStatus = `SELECT id, status,
        json_extract(json, '$.group.peer') AS peer,
        json_extract(json, '$.acknowledgedAt') AS acknowledgedAt,
        EXISTS (SELECT 1 FROM locks WHERE job_id = jobs.id) AS locked,
        CASE WHEN status = 'attention' THEN EXISTS (
          SELECT 1 FROM operations
          WHERE job_id = jobs.id
            AND json_extract(json, '$.kind') = 'strategy'
            AND json_extract(json, '$.state') = 'unknown'
            AND json_extract(json, '$.remoteId') IS NULL
            AND json_extract(json, '$.releasedAt') IS NULL
        ) ELSE 0 END AS strategyPending
        FROM jobs WHERE id IN (SELECT value FROM json_each(?))`;
      type StatusRow = { id: string; status: JobStatus; peer: string | null; acknowledgedAt: number | null; locked: number; strategyPending: number };
      const toStatus = (item: StatusRow) => ({
        status: item.status,
        acknowledgedAt: typeof item.acknowledgedAt === 'number' ? item.acknowledgedAt : null,
        locked: item.locked !== 0,
        strategyPending: item.strategyPending !== 0,
      });
      const items = db.prepare(selectStatus).all(JSON.stringify([...seen])) as StatusRow[];
      const out = items.map(toStatus);
      const missingPeers: string[] = [];
      for (const item of items) {
        if (typeof item.peer === 'string' && item.peer && !seen.has(item.peer)) {
          seen.add(item.peer);
          missingPeers.push(item.peer);
        }
      }
      if (missingPeers.length > 0) {
        const peers = db.prepare(selectStatus).all(JSON.stringify(missingPeers)) as StatusRow[];
        for (const p of peers) out.push(toStatus(p));
      }
      return out;
    },
    recentJobs: (limit = 20, market?: Market) => {
      const count = Math.min(Math.max(1, Math.trunc(limit)), 100);
      const ids = history.recent(count, market).map(row => row.id);
      const seen = new Set(ids);
      let addedActive = false;
      for (const id of activeOrLockedIds(market)) {
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
        addedActive = true;
      }
      // A four-leg job whose other job fell outside the limit brings it along, so the page always shows the group whole.
      const views = ids.map(id => jobView(id));
      // A row that is gone is skipped: the page then shows the group as "另一所未列出" rather than no list at all.
      for (const view of [...views]) {
        if (!view.group || views.some(item => item.id === view.group!.peer)) continue;
        try { views.push(jobView(view.group.peer)); } catch (error) { if (!(error instanceof ContractError)) throw error; }
      }
      if (addedActive) views.sort((a, b) => b.createdAt - a.createdAt);
      return views;
    },
    /** Principal ids are masked: the page needs to tell accounts apart, not to see who they are. */
    accounts: () => {
      const validVenues = Object.keys(VENUE_NAMES) as Venue[];
      return queryRows(
        db.prepare('SELECT venue, account_mode, credential_version, account_id FROM accounts WHERE environment = ? ORDER BY venue'),
        (row: SqliteRow) => ({
          venue: expectSqliteEnum(row, 'venue', validVenues),
          accountMode: expectSqliteString(row, 'account_mode'),
          credentialVersion: expectSqliteNumber(row, 'credential_version'),
          accountId: maskId(expectSqliteString(row, 'account_id')),
        }),
        environment,
      );
    },
    /** Refuses new acceptance and auxiliary sends. Accepted jobs can still settle. */
    stopSending(): void {
      if (draining) return;
      draining = true;
      lifecycle.sendingStopped();
    },
    /**
     * Stops writing and hands the lease back so a clean restart need not wait for expiry.
     * A write still in flight then fails the fence; its operation stays sending and the next writer recovers it as unknown.
     */
    close() {
      if (closed) return;
      closed = true;
      for (const jobId of [...externalQuotaReleases.keys()]) releaseExternalQuota(jobId);
      lifecycle.close();
      ledgerExtension.close();
      if (held && !retired) {
        store.tx(() => db.prepare('UPDATE writer SET expires_at = ? WHERE id = 1 AND owner = ? AND generation = ?').run(now(), owner, generation));
        retired = true;
      }
    },
  };
  // The composition entry can lend these operations to a domain that journals intents on the same connection.
  const pairExecution = {
    // The native rule's fenced command checks every target before committing
    // any holds. The returned change must run in that same transaction.
    prepareNativePause(jobId: string, action: Action, session: string, mode: 'all' | 'open') {
      const job = readJob(jobId);
      if (job.id !== jobId || job.market !== 'native' || !isPair(job) || job.group || !job.legs[0].nativeLead?.automatic ||
        job.action !== action || confirmedJob(job.requestId, job.previewId, session) !== jobId) {
        reject('native_binding', '在途任务与原生规则的受理记录或方向不符，请核对', 409);
      }
      return () => {
        if (FINAL_JOB.has(job.status) || job.nativeRulePaused || (mode === 'open' && action === 'close')) return;
        job.holdNewSends = true;
        job.nativeRulePaused = true;
        saveJob(job);
        event(job.id, 'job-held', { reason: 'native-rule-paused' });
        wakeNative(job);
      };
    },
    onNativeDispatch(listener?: (id: string) => void) { dispatch = listener; },
    invalidateHandoff,
    recheckNativeHandoff: (round: string) => round === handoffRound ? recheckNativeHandoff() : Promise.resolve(),
    checkHandoffPosition(read: (binding: AccountBinding, symbol: string, side: PlannedLeg['side']) => string | null) {
      if (positionGrant) {
        const { binding, symbol, side, actual } = positionGrant;
        const current = read(binding, symbol, side);
        if (current === null || cmp(current, actual) !== 0) invalidateHandoff();
      }
    },
    advanceNative: (id: string) => runSerialized(async () => {
      if (!held || closed || retired || draining) return;
      assertWriter();
      const job = readJob(id);
      if (job.market === 'native' && job.legs[0].nativeLead && !FINAL_JOB.has(job.status)) await progress(job);
    }),
    now, fence: write, currentPreview, confirmInTransaction, planPair, storePreview, readPairQuotes, checkPairBooks, readInstrument, readQuote, readExecutionQuote,
    singleOrderChecks: { readPairAccount, readNativePositions, readBinanceCapacity, checkBook, checkAccountFresh, checkLegAccount, checkQuantity, checkNotional, checkExternalConflict, clientIdLength: CLIENT_ORDER_ID_LENGTH },
    venueAvailable,
    recordedMarket: (id: string) => readJob(id).market,
    boundAccount(venue: Venue): AccountBinding | undefined {
      const row = accountFor(venue);
      return row && bindingOf(row);
    },
    checkPreviewLegs(legs: readonly PlannedLeg[]) {
      for (const leg of legs) {
        const binding = bindingStillValid(leg);
        if (venues.get(leg.venue)?.matchesBinding?.(binding) === false) reject('binding_changed', `${VENUE_NAMES[leg.venue]} 账户绑定暂不可用，请重新预览`, 409);
        if (db.prepare('SELECT 1 FROM locks WHERE resource=?').get(`${leg.accountKey}:${leg.symbol}`)) reject('symbol_locked', '所选合约已有未结束任务', 409);
      }
    },
    get held() { return held; },
    get draining() { return draining; },
    get closed() { return closed; },
  };
  return { executor, history, pairExecution, extensionApi: ledgerExtension.api };
}
