// The options engine: plans, execution tasks, the order journal, the tracked strategy and reconciliation. Ported from the
// workbench (modules/greeks/app trade_tasks.py, engine.py, reconciliation.py, commit 160e932) without its demo mode or
// RFQ (docs/options.md §1); the Friday auto-open and the IOC fallback came in G2a, the fills ledger and the 收益 samples in G2b. One lock serializes plans, task runs and
// reconciliation as the workbench's engine lock does; a stop never waits for it. Every change to the state document is
// written before it is acted on, so a restart finds every order the service could have sent.
import { VenueError } from '../connector.ts';
import { ContractError } from '../contracts.ts';
import { M50_SIGNAL_HOUR_UTC, M50_SIGNAL_MINUTE_UTC, m50SignalDay } from './m50-day.ts';
export { M50_SIGNAL_HOUR_UTC, M50_SIGNAL_MINUTE_UTC, m50SignalDay } from './m50-day.ts';
import { add, cmp, decimal, DecimalError, isMultiple, isZero, min as minDecimal, sub } from '../decimal.ts';
import { describe } from '../live/values.ts';
import { parseExecution, parsePositions, pmMetrics, readAccountHealth, summarizeGreeks, type AccountHealth, type ExecutionRecord, type PmBaseline, type Position } from './account.ts';
import type { OptionsClient, PerpHistoryWindow, Row } from './client.ts';
import { QUOTE_STALE_MS, isSunday, type ChainSnapshot, type OptionMarket, type OptionRow, type OptionType } from './market.ts';
import { HEDGE_MAX_PCT, HEDGE_MIN_PCT, HEDGE_SYMBOL, hedgeOpen, hedgePrice, hedgeSide, hedgeText, isHedgeTerminal, parsePerpInstrument, perpHeld, perpOutcome, sizeFixedHedge, sizeHedge, validHedgeRatio, type Hedge, type HedgeSizing, type PerpInstrument, type PlanHedge } from './hedge.ts';
import { failedHedgePage, hedgeHistoryRow, observeHedgeExecutions, observeHedgeOrder, restoreHedgeEvidence, verifiedHedgePage, verifyHedgeHistory, type HedgeReconciliation } from './hedge-evidence.ts';
import { MAX_PAGES } from './listing.ts';
import { RECONCILE_CHECKS, RECONCILE_INTERVAL_MS, followOrder, iocOrder, reconcileOrder, roundToTick, timeoutCancelMessage, toTick, type OrderOutcome, type OrderStatus } from './orders.ts';
import { amount, amountText, buildPerformance, closureRowIdentity, dailyRealized, exact, settlementCurrency, thinPoints, type PerformanceInput, type Sample } from './performance.ts';
import { QUOTE_MIN_LEFT_MS, RFQ_STATUS_NAMES, chainFor, counterpartiesFrom, filledOrders, isTerminal, observe, parseQuotes, parseRfqRow, quoteProblem, quoteView, rfqFinished, sortQuotes, strategyTypeFor, validRfq, type RfqObservation, type RfqQuote, type RfqRecord } from './rfq.ts';
import type { OptionsStore } from './store.ts';
import type { OpenGate } from '../service/loss-breaker.ts';
import { domainRequestOwner, type DomainRequest, type DomainRequestEditor } from '../service/domain-request-journal.ts';
import { TRADE_REQUEST_CONFLICT_CODE, type TradeRequestResolution } from '../trade-request.ts';
import { CUSTOM_MAX_EXPIRY_MS, CUSTOM_MIN_EXPIRY_MS, M50_MIN_MS, StrategyError, buildStrategy, evaluateCustomCombo, isCustomMode, legCount, marginBound, maximumLoss, reserveCustomRisk, reserveShortMargin, shortOrderMargin, trendSignal, validateStructure, type CustomComboEvaluation, type CustomLegInput, type CustomRiskType, type Estimates, type MarginContext, type Preview, type RiskLeg, type Side, type StrategyMode, type TaskStrategyMode, type TrendSignal } from './strategy.ts';

export const PLAN_TTL_MS = 30_000;
export const POLL_MS = 1_000;
export const SAMPLE_MS = 3_000;
/** Bybit's receive window is 5 s; two minutes leaves room for clock skew and a slow answer. */
export const MISSING_SETTLE_MS = 120_000;
/** Past this age "not found" proves nothing (order history is read for the last 7 days by default): it stays unknown. */
export const MISSING_SETTLE_MAX_AGE_MS = 6 * 24 * 3_600_000;
/** How often the scheduler looks at the Friday window (the workbench's scheduler loop). */
export const SCHEDULE_TICK_MS = 5_000;
/** The workbench's failed_leg_retry_delay_seconds before an IOC fallback. */
export const FALLBACK_DELAY_MS = 800;
const HISTORY_LIMIT_MS = 180 * 86_400_000;
const RETIRE_BUDGET_MS = 120_000;
const READ_MS = 25_000;
/** Notify once when the filled RFQ is missing verified trades. The deadline never authorizes tracking. */
const RFQ_TRADE_WAIT_MS = 120_000;
/** M50 (docs/options.md, M50 均线择边): the daily signal from 08:15 UTC, a failed read retried each minute. */
export const M50_RETRY_MS = 60_000;
/**
 * With config.json on M50 and still no signal this long after 08:15, and after M50_LATE_TRIES failed reads by this process
 * since then (so a start-up read before the first market snapshot does not count alone), Feishu is told once that day.
 */
export const M50_LATE_MS = 3_600_000;
export const M50_LATE_TRIES = 3;
/** The page asked for an M50 preview or plan within this time: the signal is kept current although config.json names another mode. */
const M50_WANTED_MS = 86_400_000;
const EXECUTIONS_KEPT = 100;
const EPSILON = 1e-9;
/** 收益 (G2b): one sample a minute per holding (the workbench's default), only on positions read within the last minute. */
export const PERFORMANCE_SAMPLE_MS = 60_000;
const POSITIONS_FRESH_MS = 60_000;
/** A gap longer than three intervals breaks the line. */
const SAMPLE_GAP_MS = 3 * PERFORMANCE_SAMPLE_MS;
/** Orders whose recorded fill the ledger lacks, read again per round; each at most every 5 min, within Bybit's 7 days. */
const BACKFILL_PER_ROUND = 10;
const BACKFILL_RETRY_MS = 5 * 60_000;
const BACKFILL_WINDOW_MS = 7 * 86_400_000;
const GROUP_POINTS = 300;
const SERIES_POINTS = 1_500;
/** The closed-position amounts kept with the retirement evidence for the 收益 page (G2b). */
const EVIDENCE_AMOUNTS = ['totalPnl', 'totalOpenFee', 'totalCloseFee', 'deliveryFee', 'avgEntryPrice'] as const;

export type TaskStatus = 'accepted' | 'running' | 'stopping' | 'recovering' | 'recovery_needed' | 'completed' | 'partial' | 'stopped' | 'failed';
export const ACTIVE_STATUSES: readonly TaskStatus[] = ['accepted', 'running', 'stopping', 'recovering', 'recovery_needed'];
const isActive = (status: TaskStatus): boolean => ACTIVE_STATUSES.includes(status);
export type Operation = 'open' | 'close';

export interface PlanLeg { symbol: string; side: Side; qty: string; expiry: number; strike: number; optionType: OptionType; referencePrice: number }
interface NetLeg extends PlanLeg { priceBound: number; feePriceCeiling?: number }
export interface FeeContext { index: number; feeRate: number; feeCapPct: number }
export interface CustomRiskLimits { maxRiskUsd?: number; maxMarginUsd?: number; allowNakedShort?: boolean }
/** The same legs taken at the far side of the book (ask 1 for a buy, bid 1 for a sell, rounded like an IOC). */
export interface PlanTaker {
  prices: Record<string, number>; estimatedGrossUsd: number; estimatedFeeUsd: number; estimatedNetUsd: number;
  minNetIncomeUsd: number | null; maxNetCostUsd: number | null;
  /** Legs whose first level holds less than the leg's quantity: the IOC would fill only in part. */
  thin: string[];
  /** Opening plans only: margin, max loss, unboundedness and upfront limit refusal at the far-side prices (same risk model as takerPreflight). */
  estimatedMarginUsd?: number;
  maxLossUsd?: number | null;
  unboundedLoss?: boolean;
  riskRefusal?: string | null;
}
export interface Plan {
  planId: string; operation: Operation; mode: TaskStrategyMode; createdAt: number; expiresAt: number; legs: PlanLeg[];
  estimatedGrossUsd: number; estimatedFeeUsd: number; estimatedNetUsd: number; estimatedMarginUsd: number; unboundedLoss: boolean;
  minNetIncomeUsd: number | null; maxNetCostUsd: number | null;
  /** Manual opening or closing: the estimate when every leg is sent once as an IOC at the far side of the book. */
  taker?: PlanTaker;
  /** M50 opening with the BTC perpetual asked for: what would be sent if the option leg fills in full (hedge.ts). */
  hedge?: PlanHedge;
  /** AI proposal opening (ai_custom): source proposal id and conservative risk metadata. */
  proposalId?: string;
  riskType?: CustomRiskType;
  crossExpiry?: boolean;
  maxLossUsd?: number | null;
  /** Resolved tracked opening group targeted by a close plan. */
  closeGroupId?: string;
}
export interface TrackedGroupView {
  groupId: string;
  mode: TaskStrategyMode | null;
  acceptedAt: number | null;
  aiProposalId: string | null;
  riskType: CustomRiskType | null;
  reservedMarginUsd: number | null;
  reservedLossUsd: number | null;
  legs: { symbol: string; side: Side; size: string; expiry: number | null }[];
}
interface SavedPlan {
  plan: Plan; feeContext: FeeContext; closeFingerprint: string | null; instrumentFingerprint: string;
  customLimits?: { maxRiskUsd: number; maxMarginUsd: number; allowNakedShort: boolean };
}

export interface Task {
  id: string; type: Operation; status: TaskStatus; planId: string; requestId: string; fingerprint: string;
  acceptedAt: number; startedAt: number | null; finishedAt: number | null; stopRequested: boolean; stopRequestedAt: number | null;
  mode: TaskStrategyMode; legs: Record<string, PlanLeg & { chainPrice: number }>; links: string[];
  netLegs: Record<string, NetLeg>; feeContext: FeeContext; minNetIncomeUsd: number | null; maxNetCostUsd: number | null;
  netBlocked: boolean; reserved: { grossUsd: number; feeUsd: number; netUsd: number } | null;
  risk: { legs: Record<string, RiskLeg>; context: MarginContext; budgetUsd: number; reservedUsd: number; riskBudgetUsd?: number; reservedLossUsd?: number; riskType?: CustomRiskType } | null; riskBlocked: boolean;
  openingGroup: string | null; strategyStatus: 'open' | 'closed' | null; closedAt: number | null; closeReason: string | null;
  closureEvidence: Record<string, Row[]>; error: string | null; notified: string[];
  /** Admitted by the Friday scheduler: it dispatches only inside the opening window. */
  scheduled?: boolean;
  /** An opening filled through 组合询价 (G2c): the RFQ and the market maker's quote. */
  rfq?: { rfqId: string; quoteId: string; deskCode: string };
  /** The BTC perpetual beside an M50 opening; absent when it was not asked for and in older documents. */
  hedge?: Hedge;
  /** Source AI proposal id when opened from the AI 提案 tab; absent in older documents. */
  aiProposalId?: string;
  /** Confirmed as「对手价立即成交」: each leg is one IOC at the far side of the book, never followed or re-sent. */
  execution?: 'taker';
}
export interface JournalEntry {
  taskId: string; symbol: string; side: Side; qty: string; reduceOnly: boolean; tick: string;
  status: OrderStatus; terminal: boolean; filledQty: string; orderId: string; createdAt: number; updatedAt: number; message?: string; price?: string;
  /** An IOC fallback for a leg's remainder, or a leg of a filled RFQ (G2c, read by orderId); absent for the book-following order. */
  kind?: 'ioc' | 'rfq';
  /** Last possible create transmission, including a retry after the exchange rejected the timestamp. */
  lastPossibleSendAt?: number;
  /** A signed response named this link. Two different venue ids for it require manual reconciliation. */
  orderSeen?: true;
  conflictingOrderId?: string;
  conflictingExecutionId?: string;
  /** Identified trades not yet safely archived. Never count them as fills or lose them to a later empty page. */
  incompleteExecutions?: { execId: string; execQty: number | null }[];
}
interface ArchivedFills { qty: bigint; orderId: string; conflict: boolean }
/**
 * The Friday auto-open: enabled is the page's switch (null: config.json decides); lastOpenWeek the ISO week a scheduled
 * opening was admitted in (once per week); attemptWeek / lastError the last refused attempt, notifiedWeek the week whose
 * missed opening was sent to Feishu.
 */
export interface Schedule { enabled: boolean | null; /** When the page last turned it on (null: config or off). */ enabledAt: number | null; lastOpenWeek: string | null; attemptWeek: string | null; lastError: string | null; lastAttemptAt: number | null; notifiedWeek: string | null }
export interface OptionsState {
  uid: string; tasks: Record<string, Task>; journal: Record<string, JournalEntry>;
  tracked: { groupId: string | null; sizes: Record<string, string> };
  /** Multi-group tracked positions (openingGroupId -> { 'symbol|side': qty }); tracked stays a deterministic projection for rollback compatibility. */
  trackedGroups: Record<string, Record<string, string>>;
  pmBaseline: PmBaseline | null; executions: ExecutionRecord[];
  /** Added in v0.13 (G2a); a document without it starts with the defaults. */
  schedule: Schedule;
  /** 组合询价 (G2c, v0.17): the latest RFQ; null or absent when there has been none. */
  rfq: RfqRecord | null;
  /** M50 (v0.99): the latest daily signal and the day whose action was sent to Feishu; absent in older documents. */
  m50: M50State;
}
export interface M50State { signal: TrendSignal | null; notifiedDay: string | null }
export type M50Action = 'no_signal' | 'open' | 'hold' | 'switch' | 'settling' | 'other_strategy';
const emptyM50 = (): M50State => ({ signal: null, notifiedDay: null });
const validSignal = (value: unknown): value is TrendSignal => {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.day) && [item.at, item.index, item.ma].every(number => typeof number === 'number' && Number.isFinite(number) && number > 0) && (item.side === 'Put' || item.side === 'Call');
};

export interface AutoOpenSettings { enabled: boolean; hourUtc: number; minuteUtc: number; windowSeconds: number }
/** The workbench's defaults: off, Friday 21:00 UTC, a 60 s window. */
export const DEFAULT_AUTO_OPEN: AutoOpenSettings = { enabled: false, hourUtc: 21, minuteUtc: 0, windowSeconds: 60 };
export interface EngineSettings {
  maxRiskUsd: number; maxMarginUsd: number; legQty: string; strategyMode: StrategyMode; orderTimeoutMs: number; estimates: Estimates;
  /** config.json's auto-open (the page's switch overrides enabled); absent: DEFAULT_AUTO_OPEN. */
  autoOpen?: AutoOpenSettings;
  /** The workbench's allow_market_fallback: an opening leg's timed-out remainder gets one bounded IOC. Off by default. */
  marketFallback?: boolean;
}
export interface OptionsL205OrderCheck {
  readonly venue: 'bybit';
  readonly accountId: string;
  readonly symbol: string;
  readonly action: 'open' | 'close';
  readonly notionalUsd: number | null;
  readonly reserve: boolean;
  readonly ttlMs?: number;
}
export interface OptionsL205Claim {
  readonly venue: 'bybit';
  readonly accountId: string;
  readonly symbol: string;
  readonly kind: 'inflight' | 'position' | 'unknown';
  readonly reason: string;
}
export interface OptionsL205Snapshot {
  readonly uid: string;
  readonly degraded: boolean;
  readonly degradedReason: string | null;
  readonly claims: OptionsL205Claim[];
}
export interface EngineOptions {
  client: OptionsClient; market: OptionMarket; store: OptionsStore; uid: string; settings: EngineSettings;
  now?: () => number; log?: (line: string) => void; notify?: (text: string) => void;
  onTaskAccepted?: (task: Task) => void;
  /** Called once a task reaches an end state (never while it still needs reconciling), after that state is saved. */
  onTaskFinished?: (task: Task) => void;
  /** Re-validates an ai_custom proposal status and returns latest AI risk limits right before live admission (L091). */
  recheckCustomProposal?: (proposalId: string) => { customLimits?: CustomRiskLimits };
  /** 可选平台级 L205 发单前仲裁检查钩子（覆盖永续对冲占用与跨策略配额）。 */
  checkL205Order?: (input: OptionsL205OrderCheck) => (() => void) | void;
  /** 平台级当日亏损熔断：只核对新开仓与询价，平仓、对冲和已受理任务不经过。 */
  openGate?: OpenGate;
  sleep?: (ms: number) => Promise<void>; pollMs?: number; sampleMs?: number; newId?: () => string;
  /** How long after its create an order with no id that Bybit does not know settles as not submitted (reconcileOrder). */
  missingSettleMs?: number;
}
export interface CustomHedgeInput { side: Side; qty: string }
export interface CustomPreviewRequest { legs: readonly CustomLegInput[]; hedge?: CustomHedgeInput }
export interface PlanRequest {
  operation: Operation; quantity?: string; mode?: TaskStrategyMode;
  /** Close a specific tracked group when multiple groups are active (optional when only 1 group is tracked). */
  groupId?: string;
  /** M50 opening only: also open the BTC perpetual, this percentage of the option quantity. */
  hedgeRatioPct?: number;
  /** Manual custom opening only: optional fixed target BTC perpetual quantity. */
  customHedge?: CustomHedgeInput;
  /** Server-resolved custom legs for mode === 'ai_custom' (never trusted from raw client input). */
  proposalId?: string;
  customLegs?: readonly CustomLegInput[];
  customLimits?: CustomRiskLimits;
}
export interface TaskRequest { planId: string; requestId: string; confirmLive: boolean; minNetIncomeUsd?: number; maxNetCostUsd?: number; execution?: 'taker' }

const conflict = (code: string, message: string): never => { throw new ContractError(409, code, message); };
const invalid = (code: string, message: string): never => { throw new ContractError(400, code, message); };
class StopRequested extends Error { constructor() { super('已请求停止，不再下单或改价'); } }
const opposite = (side: Side): Side => side === 'Buy' ? 'Sell' : 'Buy';
const OPERATION_NAMES: Record<Operation, string> = { open: '开仓', close: '平仓' };
export const STATUS_NAMES: Record<TaskStatus, string> = {
  accepted: '已确认', running: '执行中', stopping: '停止中', recovering: '恢复中', recovery_needed: '需人工核对',
  completed: '已完成', partial: '部分成交', stopped: '已停止', failed: '失败',
};
const sortedJson = (value: unknown): string => JSON.stringify(value);
const legIdentity = (legs: readonly PlanLeg[]): string => sortedJson(legs.map(leg => [leg.symbol, leg.side, leg.qty, leg.expiry, leg.strike, leg.optionType]).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))));

const emptySchedule = (): Schedule => ({ enabled: null, enabledAt: null, lastOpenWeek: null, attemptWeek: null, lastError: null, lastAttemptAt: null, notifiedWeek: null });

/** The ISO 8601 week of a UTC time, as the workbench's strftime("%G-W%V"). */
export function isoWeek(ms: number): string {
  const date = new Date(ms);
  const thursday = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 4 - (date.getUTCDay() || 7));
  const year = new Date(thursday).getUTCFullYear();
  return `${year}-W${String(Math.floor((thursday - Date.UTC(year, 0, 1)) / 86_400_000 / 7) + 1).padStart(2, '0')}`;
}

function projectTracked(
  trackedGroups: Readonly<Record<string, Readonly<Record<string, string>>>>,
  tasks: Readonly<Record<string, Pick<Task, 'acceptedAt'>>>,
): { groupId: string | null; sizes: Record<string, string> } {
  const activeIds = Object.entries(trackedGroups)
    .filter(([, sizes]) => Object.keys(sizes).length > 0)
    .map(([id]) => id)
    .sort((a, b) => (tasks[b]?.acceptedAt ?? 0) - (tasks[a]?.acceptedAt ?? 0) || (b < a ? -1 : b > a ? 1 : 0));
  if (!activeIds.length) return { groupId: null, sizes: {} };
  const sizes: Record<string, string> = {};
  for (const id of activeIds) {
    for (const [key, qty] of Object.entries(trackedGroups[id] ?? {})) {
      sizes[key] = sizes[key] ? add(sizes[key]!, qty) : qty;
    }
  }
  return { groupId: activeIds[0]!, sizes };
}

function sameTrackedProjection(
  a: { groupId: string | null; sizes: Readonly<Record<string, string>> },
  b: { groupId: string | null; sizes: Readonly<Record<string, string>> },
): boolean {
  if (a.groupId !== b.groupId) return false;
  const aKeys = Object.keys(a.sizes).sort();
  const bKeys = Object.keys(b.sizes).sort();
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key, i) => key === bKeys[i] && cmp(a.sizes[key]!, b.sizes[key]!) === 0);
}

/** Restores the saved document; a missing one starts empty, another account's refuses start. */
function restore(raw: unknown, uid: string): OptionsState {
  if (raw === null) return { uid, tasks: {}, journal: {}, tracked: { groupId: null, sizes: {} }, trackedGroups: {}, pmBaseline: null, executions: [], schedule: emptySchedule(), rfq: null, m50: emptyM50() };
  const value = raw as Partial<OptionsState>;
  const record = (item: unknown) => typeof item === 'object' && item !== null && !Array.isArray(item);
  if (!record(value) || typeof value.uid !== 'string' || !record(value.tasks) || !record(value.journal) || !record(value.tracked) || !record(value.tracked!.sizes) || !Array.isArray(value.executions)) throw new Error('期权状态库内容不完整');
  if (value.uid !== uid) throw new Error(`期权状态库属于另一个 Bybit 账户（***${value.uid.slice(-4)}），拒绝启动`);
  const rebuildFromLegacy = (): Record<string, Record<string, string>> => {
    const entries = Object.entries(value.tracked!.sizes).filter(([, qty]) => typeof qty === 'string' && cmp(qty, '0') > 0);
    if (!entries.length) return {};
    if (typeof value.tracked!.groupId !== 'string' || !value.tracked!.groupId) return {};
    return { [value.tracked!.groupId]: Object.fromEntries(entries) };
  };
  if (value.trackedGroups === undefined) {
    value.trackedGroups = rebuildFromLegacy();
  } else {
    if (!record(value.trackedGroups)) throw new Error('期权状态库的多组跟踪记录不完整');
    const cleaned: Record<string, Record<string, string>> = {};
    for (const [groupId, rawSizes] of Object.entries(value.trackedGroups)) {
      if (!record(rawSizes)) throw new Error('期权状态库的多组跟踪记录不完整');
      const groupSizes: Record<string, string> = {};
      for (const [key, qty] of Object.entries(rawSizes)) {
        if (typeof qty !== 'string') throw new Error('期权状态库的多组跟踪记录不完整');
        if (cmp(qty, '0') > 0) groupSizes[key] = qty;
      }
      if (Object.keys(groupSizes).length) cleaned[groupId] = groupSizes;
    }
    // Rollback-then-reupgrade guard: an older version mutates state.tracked without updating trackedGroups.
    const projected = projectTracked(cleaned, value.tasks as Record<string, Task>);
    value.trackedGroups = sameTrackedProjection(projected, value.tracked!) ? cleaned : rebuildFromLegacy();
  }
  value.tracked = projectTracked(value.trackedGroups, value.tasks as Record<string, Task>);
  if (value.schedule === undefined) value.schedule = emptySchedule();
  else {
    if (!record(value.schedule)) throw new Error('期权状态库的定时开仓记录不完整');
    const rawSchedule: Record<string, unknown> = { ...emptySchedule(), ...value.schedule };
    const optText = (v: unknown): string | null | undefined => (v === null || typeof v === 'string' ? v : undefined);
    const optTime = (v: unknown): number | null | undefined => (v === null || (typeof v === 'number' && Number.isFinite(v)) ? v : undefined);
    const enabled = rawSchedule.enabled === null || typeof rawSchedule.enabled === 'boolean' ? rawSchedule.enabled : undefined;
    const enabledAt = optTime(rawSchedule.enabledAt);
    const lastOpenWeek = optText(rawSchedule.lastOpenWeek);
    const attemptWeek = optText(rawSchedule.attemptWeek);
    const lastError = optText(rawSchedule.lastError);
    const lastAttemptAt = optTime(rawSchedule.lastAttemptAt);
    const notifiedWeek = optText(rawSchedule.notifiedWeek);
    if (enabled === undefined || enabledAt === undefined || lastOpenWeek === undefined || attemptWeek === undefined || lastError === undefined || lastAttemptAt === undefined || notifiedWeek === undefined) {
      throw new Error('期权状态库的定时开仓记录不完整');
    }
    value.schedule = { ...value.schedule, enabled, enabledAt, lastOpenWeek, attemptWeek, lastError, lastAttemptAt, notifiedWeek };
  }
  if (value.rfq === undefined) value.rfq = null;
  else if (value.rfq !== null && !validRfq(value.rfq)) throw new Error('期权状态库的询价记录不完整');
  if (value.m50 === undefined) value.m50 = emptyM50();
  else if (!record(value.m50) || !(value.m50!.signal === null || validSignal(value.m50!.signal)) || !(value.m50!.notifiedDay === null || typeof value.m50!.notifiedDay === 'string')) throw new Error('期权状态库的 M50 信号记录不完整');
  return value as OptionsState;
}

export function createOptionsEngine({ client, market, store, uid, settings, now = Date.now, log = () => undefined, notify = () => undefined, onTaskAccepted, onTaskFinished, recheckCustomProposal, checkL205Order, openGate, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), pollMs = POLL_MS, sampleMs = SAMPLE_MS, newId = () => crypto.randomUUID().replaceAll('-', ''), missingSettleMs = MISSING_SETTLE_MS }: EngineOptions) {
  const state = restore(store.load(), uid);
  const plans = new Map<string, SavedPlan>();
  const workers = new Map<string, Promise<void>>();
  const taskL205Releases = new Map<string, () => void>();
  const releaseTaskL205Quota = (taskId: string): void => {
    const release = taskL205Releases.get(taskId);
    if (!release) return;
    taskL205Releases.delete(taskId);
    try { release(); } catch { /* best effort */ }
  };
  const requireOpenAllowed = (): void => {
    const block = openGate?.();
    if (block) conflict(block.code, block.message);
  };
  const wakers = new Map<string, Set<() => void>>();
  let positions: { rows: Position[]; at: number } | null = null;
  let positionsError: string | null = null;
  let health: AccountHealth | null = null;
  let reconciliation: { error: string | null; lastSuccessAt: number | null } = { error: null, lastSuccessAt: null };
  let admitting = false, held = false, shutdown = false;
  let tail: Promise<void> = Promise.resolve();

  let performanceRevision = 0;
  const save = (writeRequest?: () => void) => { performanceRevision++; store.save(state, writeRequest); };
  // The fills ledger and the samples (G2b) live in their own tables; v0.14's first start copies in the recent fills.
  const ledger = new Map(store.executions().map(record => [record.execId, record]));
  const unarchived = state.executions.filter(record => !ledger.has(record.execId));
  if (unarchived.length) { store.saveExecutions(unarchived); for (const record of unarchived) ledger.set(record.execId, record); }
  // Display index only. Reconciliation continues to use the complete ledger and its own conflict checks.
  const fillsByLink = new Map<string, Set<ExecutionRecord>>();
  function indexFill(record: ExecutionRecord) {
    let records = fillsByLink.get(record.orderLinkId);
    if (!records) fillsByLink.set(record.orderLinkId, records = new Set());
    records.add(record);
  }
  for (const record of ledger.values()) indexFill(record);
  const samples = store.samples();
  const archiveChecked = new Set<string>();
  const archiveAgeMs = 90 * 86_400_000;
  const backfillAt = new Map<string, number>();
  // Only this running process can prove a journaled intent has not reached the transport yet.
  const awaitingFirstSend = new Set<string>();
  let archivedQuantities: Map<string, ArchivedFills> | null = null;
  const executionReads = new Map<string, Promise<boolean>>();
  const confirmingTerminal = new Set<string>();
  let performanceError: string | null = null;
  const autoOpen = settings.autoOpen ?? DEFAULT_AUTO_OPEN;
  const autoOpenEnabled = (): boolean => state.schedule.enabled ?? autoOpen.enabled;
  let scheduleRevision = 0, pendingScheduleStop = store.scheduleStopPending();
  if (pendingScheduleStop) Object.assign(state.schedule, { enabled: false, enabledAt: null });
  /** This day's opening time; the window is [start, start + windowSeconds) on a Friday (UTC) and never runs past midnight. */
  const windowStart = (at: number): number => { const day = new Date(at); return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), autoOpen.hourUtc, autoOpen.minuteUtc); };
  const inOpenWindow = (at = now()): boolean => new Date(at).getUTCDay() === 5 && at - windowStart(at) >= 0 && at - windowStart(at) < autoOpen.windowSeconds * 1000;
  /** The next window start this week's opening has not used yet. */
  function nextOpenAt(at = now()): number {
    const day = new Date(at), friday = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + ((5 - day.getUTCDay() + 7) % 7), autoOpen.hourUtc, autoOpen.minuteUtc);
    const used = state.schedule.lastOpenWeek === isoWeek(friday) || at >= friday + autoOpen.windowSeconds * 1000;
    return used ? friday + 7 * 86_400_000 : friday;
  }
  /** The latest Friday window that has started by `at`, and when it ends (never past that midnight). */
  function lastWindow(at = now()): { start: number; end: number } {
    const day = new Date(at), back = (day.getUTCDay() + 2) % 7;
    let start = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - back, autoOpen.hourUtc, autoOpen.minuteUtc);
    if (start > at) start -= 7 * 86_400_000;
    const friday = new Date(start), midnight = Date.UTC(friday.getUTCFullYear(), friday.getUTCMonth(), friday.getUTCDate() + 1);
    return { start, end: Math.min(start + autoOpen.windowSeconds * 1000, midnight) };
  }
  // A state that never ran the scheduler (a first deploy with config.json's autoOpen on) owes no reminder for a window
  // that had already ended before it existed; a window still open at start is reminded as usual.
  if (state.schedule.enabled === null && autoOpen.enabled && state.schedule.lastOpenWeek === null && state.schedule.attemptWeek === null && state.schedule.notifiedWeek === null) {
    const passed = lastWindow();
    if (now() >= passed.end) state.schedule.notifiedWeek = isoWeek(passed.start);
  }
  if (state.schedule.enabled === true) log(`期权定时开仓按页面设置打开（周五 ${String(autoOpen.hourUtc).padStart(2, '0')}:${String(autoOpen.minuteUtc).padStart(2, '0')} UTC）`);

  // A restart cannot know where a task stopped: it is stopped, and reconciliation cancels and reads back its orders.
  let restarted = false;
  for (const task of Object.values(state.tasks)) {
    if (!isActive(task.status)) continue;
    Object.assign(task, { status: 'recovering', stopRequested: true, stopRequestedAt: task.stopRequestedAt ?? now() });
    restarted = true;
  }
  // A perpetual order that may have left is only read back; without a recorded send, the previous process could have sent until now.
  for (const task of Object.values(state.tasks)) if (task.hedge && hedgeOpen(task.hedge)) {
    task.hedge.reconciliation = restoreHedgeEvidence(task.hedge);
    if (task.hedge.reconciliation.unattributedFill && task.hedge.evidence !== 'conflict') task.hedge.evidence = 'unquantified';
    Object.assign(task.hedge, { status: 'unknown', lastPossibleSendAt: task.hedge.lastPossibleSendAt ?? now() });
    restarted = true;
  }
  // Older journals recorded the intent before waiting for a price. The previous process could have sent until restart.
  for (const entry of Object.values(state.journal)) if (!entry.terminal && entry.lastPossibleSendAt === undefined) {
    entry.lastPossibleSendAt = Math.max(entry.createdAt, entry.updatedAt, now());
    restarted = true;
  }
  if (restarted) save();

  async function locked<T>(work: () => Promise<T>): Promise<T> {
    const previous = tail;
    let release!: () => void;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    held = true;
    try { return await work(); } finally { held = false; release(); }
  }

  // ---- admission ------------------------------------------------------------------------------------------------
  /** rfq: false only for the RFQ's own execute and cancel, which act on the unfinished RFQ itself. */
  function requireIdle(rfq = true): void {
    if (shutdown) conflict('shutting_down', '服务正在停止');
    if (Object.values(state.journal).some(entry => !entry.terminal)) conflict('orders_unresolved', '仍有未确认的期权订单，等对账核对后再交易');
    if (admitting || held || Object.values(state.tasks).some(task => isActive(task.status))) conflict('operation_active', '另一个期权交易操作正在进行或等待核对');
    if (unsavedRfq) conflict('trade_request_pending', '有询价记录尚未持久化，暂不能提交新操作');
    if (rfq && !rfqFinished(state.rfq)) conflict('rfq_active', '还有未结束的组合询价（等待报价、执行或核对中），等它成交、取消或过期后再交易');
  }
  async function admitted<T>(work: () => Promise<T>, rfq = true): Promise<T> {
    requireIdle(rfq);
    // No await separates the check from this claim.
    admitting = true;
    try { return await locked(() => { if (shutdown) conflict('shutting_down', '服务正在停止'); return work(); }); } finally { admitting = false; }
  }

  // ---- market checks ---------------------------------------------------------------------------------------------
  function freshSnapshot(): ChainSnapshot {
    const snapshot = market.snapshot();
    const age = snapshot ? now() - snapshot.at : Infinity;
    if (!snapshot || age < 0 || age > QUOTE_STALE_MS) return conflict('market_stale', 'Bybit 期权行情已过期，请稍后重试');
    return snapshot;
  }
  const rowOf = (symbol: string): OptionRow | undefined => market.snapshot()?.rows.find(row => row.symbol === symbol);

  function validateQuantity(row: OptionRow, qty: string): void {
    let value: string;
    try { value = decimal(qty, 'positive'); } catch { return invalid('quantity', '数量无效'); }
    if (cmp(value, row.minQty) < 0 || cmp(value, row.maxQty) > 0) invalid('quantity', `${row.symbol} 数量须在 ${row.minQty} 到 ${row.maxQty} 之间`);
    if (!isMultiple(sub(value, row.minQty), row.qtyStep)) invalid('quantity', `${row.symbol} 数量 ${value} 不符合步长 ${row.qtyStep}`);
  }

  /** A leg priced passively (bid for a buy, ask for a sell), rounded half up to the tick; both sides of the book must exist. */
  function planLeg(symbol: string, side: Side, qty: string): PlanLeg {
    const row = rowOf(symbol);
    if (!row) return conflict('instrument_gone', `合约 ${symbol} 已不在期权链里`);
    validateQuantity(row, qty);
    if (!(row.bid > 0) || !(row.ask > 0)) return conflict('no_book', `${symbol} 没有可成交的买一 / 卖一`);
    const price = roundToTick(side === 'Buy' ? row.bid : row.ask, row.tick);
    if (price === null) return conflict('no_book', `${symbol} 盘口价低于最小价格步长`);
    return { symbol, side, qty: decimal(qty), expiry: row.expiry, strike: row.strike, optionType: row.optionType, referencePrice: Number(price) };
  }

  /** The price an IOC for this leg would carry now (orders.ts iocOrder), and whether the first level covers the quantity. */
  function takerQuote(leg: PlanLeg): { price: number; thin: boolean } | null {
    const row = rowOf(leg.symbol);
    if (!row) return null;
    const price = toTick(leg.side === 'Buy' ? row.ask : row.bid, row.tick, leg.side === 'Buy' ? 'down' : 'up');
    if (price === null) return null;
    const size = leg.side === 'Buy' ? row.askSize : row.bidSize;
    return { price: Number(price), thin: !(size >= Number(leg.qty)) };
  }
  /** Iron condor margin estimate at bounded leg prices (mirrors buildStrategy for both regular and portfolio margin modes). */
  function ironCondorMarginEstimate(legs: Record<string, RiskLeg>, context: MarginContext, maxLossUsd: number): number {
    if (context.marginMode === 'PORTFOLIO_MARGIN') return maxLossUsd * (1 + context.marginBufferPct);
    let orderIm = 0;
    for (const leg of Object.values(legs)) {
      if (leg.side === 'Buy') {
        const fee = Math.min(context.feeRate * context.index, context.feeCapPct * leg.priceBound) * leg.qty;
        orderIm += leg.priceBound * leg.qty + fee;
      } else {
        orderIm += shortOrderMargin(leg, context, leg.priceBound);
      }
    }
    return orderIm;
  }

  function takerEstimate(
    legs: readonly PlanLeg[],
    context: FeeContext,
    operation: Operation,
    opening?: { mode: TaskStrategyMode; risk: NonNullable<Task['risk']> },
  ): PlanTaker | undefined {
    const prices: Record<string, number> = {}, thin: string[] = [];
    for (const leg of legs) {
      const quote = takerQuote(leg);
      if (!quote) return undefined;
      prices[leg.symbol] = quote.price;
      if (quote.thin) thin.push(leg.symbol);
    }
    const { gross, fee, net } = netEstimate(Object.fromEntries(legs.map(leg => [leg.symbol, { ...leg, referencePrice: prices[leg.symbol]!, priceBound: prices[leg.symbol]! }])), context);
    let riskFields: Pick<PlanTaker, 'estimatedMarginUsd' | 'maxLossUsd' | 'unboundedLoss' | 'riskRefusal'> = {};
    if (operation === 'open' && opening) {
      try {
        const evaluated = evaluateProposedRisk(opening.mode, opening.risk, prices);
        const estimatedMarginUsd = evaluated.estimatedMarginUsd
          ?? ironCondorMarginEstimate(evaluated.patch.legs, marginContext(), evaluated.maxLossUsd!);
        riskFields = {
          estimatedMarginUsd,
          maxLossUsd: evaluated.maxLossUsd,
          unboundedLoss: evaluated.unboundedLoss,
          riskRefusal: evaluated.refusal,
        };
      } catch (error) {
        if (error instanceof ContractError) throw error;
        if (error instanceof StrategyError) return conflict(error.code, error.message);
        return conflict('instrument_changed', describe(error));
      }
    }
    return {
      prices, estimatedGrossUsd: gross, estimatedFeeUsd: fee, estimatedNetUsd: net,
      minNetIncomeUsd: operation === 'open' ? net : null,
      maxNetCostUsd: operation === 'close' ? (net === 0 ? 0 : -net) : null,
      thin,
      ...riskFields,
    };
  }

  function instrumentFingerprint(legs: readonly PlanLeg[]): string {
    return sortedJson(legs.map(leg => {
      const row = rowOf(leg.symbol);
      if (!row) return conflict('instrument_gone', '已确认的合约不在期权链里了');
      return [row.symbol, row.expiry, row.strike, row.optionType, row.minQty, row.maxQty, row.qtyStep, row.tick];
    }));
  }
  function validatePlan(saved: SavedPlan): void {
    if (now() >= saved.plan.expiresAt) conflict('plan_expired', '交易计划已过期，请重新生成');
    if (saved.plan.operation === 'open' && saved.plan.mode === 'trend_m50' && m50SignalDay(saved.plan.createdAt) !== m50SignalDay(now())) {
      conflict('strategy_changed', 'M50 信号日已变化，请重新核对当天方案。');
    }
    if (instrumentFingerprint(saved.plan.legs) !== saved.instrumentFingerprint) conflict('instrument_changed', '已确认合约的参数变了，请重新生成计划');
  }

  function feeContext(): FeeContext {
    const index = market.snapshot()?.index ?? 0;
    if (!(index > 0)) return conflict('no_index', '手续费估算需要当前 BTC 指数');
    return { index, feeRate: settings.estimates.feeRate, feeCapPct: settings.estimates.feeCapPct };
  }
  function netEstimate(legs: Record<string, NetLeg>, context: FeeContext) {
    const values = Object.values(legs);
    const gross = values.reduce((sum, leg) => sum + (leg.side === 'Sell' ? 1 : -1) * leg.priceBound * Number(leg.qty), 0);
    const fee = values.reduce((sum, leg) => sum + Math.min(context.feeRate * context.index, context.feeCapPct * (leg.feePriceCeiling ?? leg.priceBound)) * Number(leg.qty), 0);
    if (![gross, fee, gross - fee].every(Number.isFinite)) throw new Error('组合净价无法计算');
    return { gross, fee, net: gross - fee };
  }
  const marginContext = (): MarginContext => ({ ...settings.estimates, index: market.snapshot()?.index ?? 0 });

  /** A Friday (UTC) entry into this week's Sunday expiry. */
  function validateCalendar(expiry: number): void {
    const today = new Date(now());
    if (today.getUTCDay() !== 5) conflict('calendar', '实盘开仓只允许在周五（UTC）');
    if (!isSunday(expiry)) conflict('calendar', '各腿须在周日（UTC）到期');
    const sunday = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 2));
    if (new Date(expiry).toISOString().slice(0, 10) !== sunday.toISOString().slice(0, 10)) conflict('calendar', `到期日须是本周日 ${sunday.toISOString().slice(0, 10)}（UTC）`);
  }

  // ---- M50 signal ------------------------------------------------------------------------------------------------
  let m50Wanted = -Infinity, m50AttemptAt = -Infinity, m50Error: string | null = null, m50Reading = false;
  let m50LateDay: string | null = null, m50NotifyAt = -Infinity, m50NotifyError: string | null = null;
  let m50LateFailures = { day: '', count: 0 };
  const m50LateAt = (day: string): number => Date.parse(`${day}T00:00:00Z`) + (M50_SIGNAL_HOUR_UTC * 60 + M50_SIGNAL_MINUTE_UTC) * 60_000 + M50_LATE_MS;
  /** Sends one Feishu line, at most once a minute while it keeps failing (each distinct failure logged once). */
  function m50Notify(text: string): boolean {
    const at = now();
    if (at - m50NotifyAt < M50_RETRY_MS) return false;
    m50NotifyAt = at;
    try { notify(text); m50NotifyError = null; return true; } catch (error) {
      const message = describe(error);
      if (message !== m50NotifyError) log(`期权飞书通知未能写入，每分钟重试：${message}`);
      m50NotifyError = message;
      return false;
    }
  }
  /** The signal for the day in force now; null until that day's 08:15 signal has been read. */
  const currentSignal = (): TrendSignal | null => state.m50.signal && state.m50.signal.day === m50SignalDay(now()) ? state.m50.signal : null;
  /** The opening must sell the current signal's side, at least two days before expiry. */
  function validateTrend(view: Preview): void {
    const signal = currentSignal();
    if (!signal) conflict('no_signal', `M50 还没有 ${m50SignalDay(now())} 的均线信号`);
    if (view.legs.length !== 1 || view.legs[0]!.side !== 'Sell' || view.legs[0]!.optionType !== signal!.side) conflict('strategy_changed', 'M50 卖出方向与当天信号不一致，请重新生成计划');
    if (view.expiry - now() < M50_MIN_MS) conflict('calendar', 'M50 到期日须在 2 天以后');
  }
  const validateEntry = (view: Preview): void => view.mode === 'trend_m50' ? validateTrend(view) : validateCalendar(view.expiry);
  /** What the day's signal asks of the tracked strategy. */
  function m50Action(): { action: M50Action; side: OptionType | null; expiry: number | null } {
    const signal = currentSignal();
    if (!signal) return { action: 'no_signal', side: null, expiry: null };
    const groupIds = trackedGroupIds();
    if (!groupIds.length) return { action: 'open', side: null, expiry: null };
    if (groupIds.length > 1) return { action: 'other_strategy', side: null, expiry: null };
    const group = state.tasks[groupIds[0]!];
    if (!group || group.mode !== 'trend_m50') return { action: 'other_strategy', side: null, expiry: null };
    const leg = Object.values(group.legs).find(item => item.side === 'Sell');
    if (!leg) return { action: 'other_strategy', side: null, expiry: null };
    if (leg.expiry <= now()) return { action: 'settling', side: leg.optionType, expiry: leg.expiry };
    return { action: leg.optionType === signal.side ? 'hold' : 'switch', side: leg.optionType, expiry: leg.expiry };
  }
  /**
   * Every 5 s: once the day's 08:15 has passed and no signal for it is saved, read the index's daily candles (at most once a
   * minute) and save the signal. Runs while config.json names M50 or the page asked for it within a day. With config.json
   * on M50, an open or a switch is sent to Feishu once per day.
   */
  async function trendTick(): Promise<void> {
    const at = now();
    if (settings.strategyMode !== 'trend_m50' && at - m50Wanted > M50_WANTED_MS) return;
    const day = m50SignalDay(at);
    if (!currentSignal() && !m50Reading && at - m50AttemptAt >= M50_RETRY_MS && !shutdown) {
      m50AttemptAt = at;
      m50Reading = true;
      try {
        if (!client.indexKline) throw new Error('期权客户端不支持指数日线');
        const snapshot = freshSnapshot();
        if (!(snapshot.index && snapshot.index > 0)) throw new Error('均线信号需要当前 BTC 指数');
        const index = snapshot.index;
        const reply = await client.indexKline(AbortSignal.timeout(READ_MS));
        if (!Array.isArray(reply.list)) throw new Error('Bybit 指数日线格式无效');
        const signal = trendSignal(reply.list, day, index, now());
        // A day that turned during the read is evaluated afresh on the next tick.
        if (m50SignalDay(now()) !== day) return;
        state.m50.signal = signal;
        save();
        m50Error = null;
        log(`期权 M50 信号（${day}）：指数 ${signal.index.toFixed(2)}，MA50 ${signal.ma.toFixed(2)}，卖 ${signal.side}`);
      } catch (error) {
        const message = describe(error);
        if (at >= m50LateAt(day)) m50LateFailures = { day, count: m50LateFailures.day === day ? m50LateFailures.count + 1 : 1 };
        if (message !== m50Error) log(`期权 M50 信号读取失败，每分钟重试：${message}`);
        m50Error = message;
      } finally { m50Reading = false; }
    }
    if (settings.strategyMode !== 'trend_m50') return;
    if (!currentSignal()) {
      // A whole day without a signal looks like a quiet "hold": say so once, an hour after 08:15.
      const late = m50LateFailures.day === day && m50LateFailures.count >= M50_LATE_TRIES;
      if (late && m50LateDay !== day && m50Notify(`期权 M50（${day}）：08:15 后一小时仍没读到均线信号，今天不能按 M50 开仓或换边：${m50Error ?? '尚未读取'}`)) m50LateDay = day;
      return;
    }
    if (state.m50.notifiedDay === day) return;
    const { action, side } = m50Action();
    if (action === 'settling' || action === 'no_signal') return;
    const signal = currentSignal()!;
    if ((action === 'open' || action === 'switch') && !m50Notify(`期权 M50（${day}）：指数 ${signal.index.toFixed(0)}，MA50 ${signal.ma.toFixed(0)}，${action === 'open' ? `建议开仓卖 ${signal.side}` : `持仓为卖 ${side}，建议先平仓再开卖 ${signal.side}`}，请到期权页面确认`)) return;
    state.m50.notifiedDay = day;
    save();
  }
  function m50View() {
    const { action, side, expiry } = m50Action();
    return { configured: settings.strategyMode === 'trend_m50', day: m50SignalDay(now()), signal: currentSignal(), lastSignal: state.m50.signal, action, trackedSide: side, trackedExpiry: expiry, error: currentSignal() ? null : m50Error, notifiedDay: state.m50.notifiedDay };
  }

  function preview(quantity: string, mode: StrategyMode, snapshot = market.snapshot()): Preview {
    if (mode === 'trend_m50') m50Wanted = now();
    if (!snapshot) return conflict('market_unavailable', '还没有期权行情');
    try { return buildStrategy(snapshot.rows, { now: now(), qty: quantity, mode, index: snapshot.index, estimates: settings.estimates, marketAt: snapshot.at, trendSide: mode === 'trend_m50' ? currentSignal()?.side ?? null : null }); }
    catch (error) { if (error instanceof StrategyError) return conflict(error.code, error.message); throw error; }
  }

  function resolveCustomLimits(limits?: CustomRiskLimits): { maxRiskUsd: number; maxMarginUsd: number; allowNakedShort: boolean } {
    const maxRiskUsd = limits?.maxRiskUsd !== undefined && Number.isFinite(limits.maxRiskUsd) && limits.maxRiskUsd > 0
      ? Math.min(settings.maxRiskUsd, limits.maxRiskUsd) : settings.maxRiskUsd;
    const maxMarginUsd = limits?.maxMarginUsd !== undefined && Number.isFinite(limits.maxMarginUsd) && limits.maxMarginUsd > 0
      ? Math.min(settings.maxMarginUsd, limits.maxMarginUsd) : settings.maxMarginUsd;
    return { maxRiskUsd, maxMarginUsd, allowNakedShort: limits?.allowNakedShort !== false };
  }

  function validateCustomExpiry(legs: readonly PlanLeg[]): void {
    const minLeft = Math.max(CUSTOM_MIN_EXPIRY_MS, settings.orderTimeoutMs);
    const maxDays = Math.floor(CUSTOM_MAX_EXPIRY_MS / 86_400_000);
    const at = now();
    for (const leg of legs) {
      if (leg.expiry - at < minLeft) {
        const hours = Math.ceil(minLeft / 3_600_000);
        conflict('calendar', `${leg.symbol} 距离到期不足 ${hours} 小时，不允许开仓`);
      }
      if (leg.expiry - at > CUSTOM_MAX_EXPIRY_MS) {
        conflict('expiry_too_far', `${leg.symbol} 距离到期超过 ${maxDays} 天上限，无法保证 180 天退役核对窗口`);
      }
    }
  }

  function evaluateCustomFromSnapshot(
    customLegs: readonly CustomLegInput[],
    limits: { maxRiskUsd: number; maxMarginUsd: number; allowNakedShort: boolean },
    comboMode: 'ai_custom' | 'manual_custom' = 'ai_custom',
  ): {
    evaluation: CustomComboEvaluation;
    legs: PlanLeg[];
    risk: NonNullable<Task['risk']>;
  } {
    const snapshot = freshSnapshot();
    const legs = customLegs.map(leg => planLeg(leg.symbol, leg.side, leg.qty));
    validateCustomExpiry(legs);
    let evaluation: CustomComboEvaluation;
    try {
      evaluation = evaluateCustomCombo(snapshot.rows, { legs: customLegs, index: snapshot.index, estimates: settings.estimates, marketAt: snapshot.at, mode: comboMode });
    } catch (error) {
      if (error instanceof StrategyError) return conflict(error.code, error.message);
      throw error;
    }
    if (!limits.allowNakedShort && evaluation.hasNakedShort) {
      conflict('naked_short_disallowed', 'AI 提案设置当前禁止包含未对冲卖出腿的组合');
    }
    const riskLegs: Record<string, RiskLeg> = {};
    for (const leg of legs) {
      const row = rowOf(leg.symbol);
      if (!row || row.expiry !== leg.expiry || row.strike !== leg.strike || row.optionType !== leg.optionType) {
        conflict('instrument_changed', '策略腿与行情里的合约不一致了');
      }
      riskLegs[leg.symbol] = {
        side: leg.side, optionType: leg.optionType, strike: leg.strike, qty: Number(leg.qty),
        expiry: row!.expiry, mark: row!.mark, priceBound: leg.referencePrice,
      };
    }
    if (Object.keys(riskLegs).length !== legs.length) conflict('structure', '策略里有重复的合约');
    const context = marginContext();
    try {
      const reserved = reserveCustomRisk(riskLegs, context);
      if (reserved.marginUsd > limits.maxMarginUsd) {
        conflict('risk_limit', `按当前盘口价，组合预留保证金 ${reserved.marginUsd.toFixed(2)} 超过上限 ${limits.maxMarginUsd}`);
      }
      if (!reserved.hasNakedShort && reserved.lossUsd !== null && reserved.lossUsd > limits.maxRiskUsd) {
        conflict('risk_limit', `按当前盘口价，组合保守最大亏损 ${reserved.lossUsd.toFixed(2)} 超过上限 ${limits.maxRiskUsd}`);
      }
      return {
        evaluation,
        legs,
        risk: {
          legs: reserved.legs,
          context,
          budgetUsd: limits.maxMarginUsd,
          reservedUsd: reserved.marginUsd,
          riskBudgetUsd: limits.maxRiskUsd,
          ...(reserved.lossUsd !== null ? { reservedLossUsd: reserved.lossUsd } : {}),
          riskType: reserved.riskType,
        },
      };
    } catch (error) {
      if (error instanceof StrategyError) return conflict(error.code, error.message);
      throw error;
    }
  }

  function initialRisk(view: Preview): NonNullable<Task['risk']> {
    const legs: Record<string, RiskLeg> = {};
    for (const leg of view.legs) {
      const row = rowOf(leg.symbol);
      if (!row || row.expiry !== view.expiry || row.strike !== leg.strike || row.optionType !== leg.optionType) conflict('instrument_changed', '策略腿与行情里的合约不一致了');
      legs[leg.symbol] = { side: leg.side, optionType: leg.optionType, strike: leg.strike, qty: Number(leg.qty), expiry: row!.expiry, mark: row!.mark, priceBound: (leg.side === 'Buy' ? row!.bid : row!.ask) || row!.mark };
    }
    if (Object.keys(legs).length !== view.legs.length) conflict('structure', '策略里有重复的合约');
    const context = marginContext();
    try {
      validateStructure(legs, view.mode);
      if (marginBound(view.mode)) {
        const reserved = reserveShortMargin(legs, context, view.mode);
        if (reserved.total > settings.maxMarginUsd) conflict('risk_limit', `按当前盘口价，${view.mode === 'trend_m50' ? 'M50 卖腿' : '卖出宽跨'}保证金 ${reserved.total.toFixed(2)} 超过上限 ${settings.maxMarginUsd}`);
        return { legs: reserved.legs, context, budgetUsd: settings.maxMarginUsd, reservedUsd: reserved.total };
      }
      const loss = maximumLoss(legs);
      if (loss > settings.maxRiskUsd) conflict('risk_limit', `按当前盘口价，组合最大亏损 ${loss.toFixed(2)} 超过上限 ${settings.maxRiskUsd}`);
      return { legs, context, budgetUsd: settings.maxRiskUsd, reservedUsd: loss };
    } catch (error) { if (error instanceof StrategyError) return conflict(error.code, error.message); throw error; }
  }

  /** The preview's risk against the configured limits; null when it passes. */
  function riskProblem(view: Preview): string | null {
    try {
      if (new Set(view.legs.map(leg => leg.symbol)).size !== view.legs.length) return '策略里有重复的合约';
      if (marginBound(view.mode)) {
        if (view.mode === 'short_strangle' && (!view.unboundedLoss || view.maxLossUsd !== null)) return '卖出宽跨须标为亏损无上限';
        if (view.legs.length !== legCount(view.mode)) return '策略腿数与结构不符';
        if (!Number.isFinite(view.estimatedMarginUsd) || view.estimatedMarginUsd < 0 || view.estimatedMarginUsd > settings.maxMarginUsd) return `保证金估算 ${view.estimatedMarginUsd.toFixed(2)} 超过上限 ${settings.maxMarginUsd}，请减少数量或调高 maxMarginUsd`;
        initialRisk(view);
        return null;
      }
      const values = [view.maxLossUsd, view.estimatedMarginUsd];
      if (view.unboundedLoss || values.some(value => value === null || !Number.isFinite(value) || value < 0 || value > settings.maxRiskUsd)) return `最大亏损或保证金估算超过上限 ${settings.maxRiskUsd}，请减少数量或调高 maxRiskUsd`;
      return null;
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  }
  function validateRisk(view: Preview): void {
    const problem = riskProblem(view);
    if (problem) conflict('risk_limit', problem);
  }

  // ---- tracked strategy ------------------------------------------------------------------------------------------
  const trackedGroupIds = (): string[] => Object.entries(state.trackedGroups)
    .filter(([, sizes]) => Object.keys(sizes).length > 0)
    .map(([id]) => id)
    .sort((a, b) => (state.tasks[a]?.acceptedAt ?? 0) - (state.tasks[b]?.acceptedAt ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
  const hasAnyTracked = (): boolean => trackedGroupIds().length > 0 || Object.keys(state.tracked.sizes).length > 0;
  const syncTrackedProjection = (): void => {
    for (const [id, sizes] of Object.entries(state.trackedGroups)) {
      if (!Object.keys(sizes).length) delete state.trackedGroups[id];
    }
    state.tracked = projectTracked(state.trackedGroups, state.tasks);
  };
  const symbolsOfSizes = (sizes: Readonly<Record<string, string>>): Set<string> =>
    new Set(Object.keys(sizes).map(key => key.slice(0, key.lastIndexOf('|'))));
  const allTrackedSymbols = (): Set<string> => {
    const symbols = new Set<string>();
    for (const sizes of Object.values(state.trackedGroups)) {
      for (const key of Object.keys(sizes)) symbols.add(key.slice(0, key.lastIndexOf('|')));
    }
    return symbols;
  };
  const findTrackedGroupForLeg = (legKey: string): string | null => {
    for (const [groupId, sizes] of Object.entries(state.trackedGroups)) {
      if (sizes[legKey] && cmp(sizes[legKey]!, '0') > 0) return groupId;
    }
    return null;
  };
  const assertNoCustomOverlap = (legs: readonly Pick<CustomLegInput, 'symbol'>[], currentPositions: readonly Position[]): void => {
    const trackedSyms = allTrackedSymbols();
    for (const leg of legs) {
      if (trackedSyms.has(leg.symbol)) {
        conflict('symbol_overlap', `合约 ${leg.symbol} 已在当前跟踪组合中，新开组合不能复用同一合约`);
      }
    }
    for (const leg of legs) {
      const held = currentPositions.find(pos => pos.symbol === leg.symbol && cmp(pos.size, '0') > 0);
      if (held) {
        conflict('position_overlap', `交易所账户已持有 ${leg.symbol}（${held.side} ${held.size}），新开组合不能与现有持仓复用同一合约`);
      }
    }
  };

  async function syncPositions(): Promise<Position[]> {
    const rows = parsePositions(await client.positions(AbortSignal.timeout(READ_MS)));
    positions = { rows, at: now() };
    positionsError = null;
    try { await retireClosedPositions(rows); }
    catch (error) { positionsError = describe(error); log(`期权持仓核对未完成：${positionsError}`); }
    return positions.rows;
  }

  // A timed-out pass gives the next group first use of the full budget. Never carry partial history across passes.
  let retirementCursor: { acceptedAt: number; groupId: string } | undefined;

  /**
   * A tracked leg the account no longer holds is retired only on closing evidence: the venue's closed-position history
   * since its group's opening covers at least the tracked (and opened) quantity, and a second position read still lacks it.
   */
  async function retireClosedPositions(current: Position[]): Promise<void> {
    if (!hasAnyTracked() || Object.values(state.journal).some(entry => !entry.terminal)) return;
    const present = new Set(current.map(position => `${position.symbol}|${position.side}`));
    const absentByGroup: { groupId: string; absent: [string, string][] }[] = [];
    for (const groupId of trackedGroupIds()) {
      const absent = Object.entries(state.trackedGroups[groupId] ?? {}).filter(([key]) => !present.has(key));
      if (absent.length) absentByGroup.push({ groupId, absent });
    }
    // The next group can have recovered its position since the timed-out scan. Seek by the same order as trackedGroupIds.
    const cursor = retirementCursor;
    retirementCursor = undefined;
    if (!absentByGroup.length) return;
    const start = cursor ? absentByGroup.findIndex(({ groupId }) => {
      const at = state.tasks[groupId]?.acceptedAt ?? 0;
      return at > cursor.acceptedAt || (at === cursor.acceptedAt && groupId > cursor.groupId);
    }) : 0;
    if (start > 0) absentByGroup.push(...absentByGroup.splice(0, start));

    const CLOCK_SKEW_SLACK_MS = 60_000;
    const end = now(), upper = end + CLOCK_SKEW_SLACK_MS;
    const claimed = new Set<string>();
    for (const task of Object.values(state.tasks)) {
      for (const rows of Object.values(task.closureEvidence ?? {})) for (const row of rows) claimed.add(closureRowIdentity(row));
    }
    const validCloseFill = (exec: ExecutionRecord) =>
      (exec.execType === 'Trade' || exec.execType === 'BlockTrade')
      && (!state.journal[exec.orderLinkId] || matchesJournal(exec, state.journal[exec.orderLinkId]!));
    const closeFillSum = (ctId: string, link: string, symbol: string): bigint => [...ledger.values()]
      .filter(exec => validCloseFill(exec) && (exec.taskId === ctId || exec.orderLinkId === link) && exec.symbol === symbol)
      .reduce((sum, exec) => sum + exact(String(exec.execQty)), 0n);

    const signal = AbortSignal.timeout(RETIRE_BUDGET_MS);
    const evidenceByGroup = new Map<string, Map<string, Row[]>>();
    const groupErrors: string[] = [];
    let aborted = false;

    for (const { groupId, absent } of absentByGroup) {
      if (aborted) break;
      const group = state.tasks[groupId];
      if (!group) { groupErrors.push('跟踪策略没有开仓任务，无法用历史核对'); continue; }
      const since = Math.max(0, group.acceptedAt - CLOCK_SKEW_SLACK_MS);
      if (!(end - group.acceptedAt >= -CLOCK_SKEW_SLACK_MS && end - group.acceptedAt <= HISTORY_LIMIT_MS)) {
        groupErrors.push('开仓时间超出可核对的平仓历史范围（180 天）');
        continue;
      }
      const priorClosedIds = new Set(Object.values(state.tasks)
        .filter(task => task.id !== groupId && task.type === 'open' && task.strategyStatus === 'closed' && task.closedAt !== null && task.closedAt <= group.acceptedAt)
        .map(task => task.id));
      const priorCloseTasks = Object.values(state.tasks).filter(ct => ct.type === 'close' && ct.openingGroup !== null && priorClosedIds.has(ct.openingGroup));
      const closeLinks = new Map<string, Task>();
      for (const ct of priorCloseTasks) for (const link of linksOf(ct)) closeLinks.set(link, ct);
      const buildPriorCloseExec = (): Map<string, number> => {
        const map = new Map<string, number>();
        for (const exec of ledger.values()) {
          if (!validCloseFill(exec)) continue;
          const entryTaskId = state.journal[exec.orderLinkId]?.taskId;
          const ct = (exec.taskId ? state.tasks[exec.taskId] : undefined) ?? (entryTaskId ? state.tasks[entryTaskId] : undefined) ?? closeLinks.get(exec.orderLinkId);
          if (!ct || ct.type !== 'close' || !ct.openingGroup || !priorClosedIds.has(ct.openingGroup)) continue;
          const leg = `${exec.symbol}|${opposite(exec.side)}`;
          map.set(leg, Math.max(map.get(leg) ?? 0, exec.execTime));
        }
        return map;
      };
      let priorCloseExecByLeg = buildPriorCloseExec();
      const recentKeys = new Set(absent.map(([key]) => key));
      const missingCloseLinks: string[] = [];
      for (const ct of priorCloseTasks) {
        const opening = state.tasks[ct.openingGroup!];
        if (!opening || opening.closeReason !== 'close_task_completed' || (opening.closedAt ?? 0) < group.acceptedAt - 2 * CLOCK_SKEW_SLACK_MS) continue;
        for (const link of linksOf(ct)) {
          const entry = state.journal[link];
          if (!entry || cmp(entry.filledQty, '0') <= 0 || !recentKeys.has(`${entry.symbol}|${opposite(entry.side)}`)) continue;
          if (closeFillSum(ct.id, link, entry.symbol) < exact(entry.filledQty)) missingCloseLinks.push(link);
        }
      }
      if (missingCloseLinks.length) {
        const failures = await loadExecutions(missingCloseLinks);
        priorCloseExecByLeg = buildPriorCloseExec();
        if (failures > 0 || missingCloseLinks.some(link => {
          const entry = state.journal[link]!;
          return closeFillSum(entry.taskId, link, entry.symbol) < exact(entry.filledQty);
        })) {
          groupErrors.push('前一组平仓任务的成交明细尚未补齐，暂不能按平仓历史核对');
          continue;
        }
      }
      const evidence = new Map<string, Row[]>();
      for (const [key, qty] of absent) {
        if (aborted) break;
        const [symbol, side] = [key.slice(0, key.lastIndexOf('|')), key.slice(key.lastIndexOf('|') + 1)];
        const opened = Object.values(state.journal).filter(entry => entry.taskId === groupId && entry.symbol === symbol && entry.side === side && !entry.reduceOnly).reduce((sum, entry) => add(sum, entry.filledQty), '0');
        const required = Math.max(Number(qty), Number(opened));
        const priorCloseExec = priorCloseExecByLeg.get(key) ?? 0;
        const seen = new Set<string>(), matched: Row[] = [];
        let total = 0;
        try {
          for (const row of await client.closedPositions(symbol, since, upper, signal)) {
            if (row.symbol !== symbol || row.side !== side) continue;
            const openTime = Number(row.openTime), closeTime = Number(row.closeTime), amount = Number(row.qty);
            if (![openTime, closeTime, amount].every(Number.isFinite) || amount <= 0) throw new Error('平仓历史的数量或时间无效');
            const identity = closureRowIdentity(row);
            if (claimed.has(identity) || seen.has(identity) || !(since <= openTime && openTime <= closeTime && closeTime <= upper) || (priorCloseExec > 0 && openTime <= priorCloseExec)) continue;
            seen.add(identity);
            matched.push({ symbol, side, qty: row.qty, openTime: row.openTime, closeTime: row.closeTime, ...(row.orderId !== undefined ? { orderId: row.orderId } : {}), ...Object.fromEntries(EVIDENCE_AMOUNTS.filter(k => row[k] !== undefined).map(k => [k, row[k]])) });
            total += amount;
          }
        } catch (error) {
          groupErrors.push(`组合 ${groupId} 核对 ${symbol} 平仓历史失败：${describe(error)}`);
          if (signal.aborted) {
            const first = absentByGroup[0]!.groupId;
            retirementCursor = { groupId: first, acceptedAt: state.tasks[first]?.acceptedAt ?? 0 };
            aborted = true;
            break;
          }
          continue;
        }
        if (total + EPSILON >= required) {
          evidence.set(key, matched);
          for (const row of matched) claimed.add(closureRowIdentity(row));
        }
      }
      if (evidence.size) evidenceByGroup.set(groupId, evidence);
    }

    if (!evidenceByGroup.size) {
      throw new Error([...new Set(groupErrors)].join('；') || '持仓里已看不到跟踪腿，但平仓历史还没有对应记录');
    }
    // A delayed or transient empty list alone must never retire a strategy.
    const confirmed = parsePositions(await client.positions(AbortSignal.timeout(READ_MS)));
    positions = { rows: confirmed, at: now() };
    const still = new Set(confirmed.map(position => `${position.symbol}|${position.side}`));
    let retiredCount = 0;
    for (const [groupId, evidence] of evidenceByGroup) {
      const group = state.tasks[groupId]!;
      const sizes = state.trackedGroups[groupId];
      if (!sizes) continue;
      const retired = [...evidence].filter(([key]) => !still.has(key));
      for (const [key, rows] of retired) {
        delete sizes[key];
        group.closureEvidence[key] = rows;
        retiredCount += 1;
      }
      if (retired.length && !Object.keys(sizes).length) {
        delete state.trackedGroups[groupId];
        Object.assign(group, { strategyStatus: 'closed', closedAt: end, closeReason: 'exchange_closed_position_history' });
      }
    }
    if (retiredCount > 0) {
      syncTrackedProjection();
      if (!hasAnyTracked()) state.pmBaseline = null;
      save();
      log(`期权跟踪策略：按交易所平仓历史退役 ${retiredCount} 条腿`);
    }
    if (groupErrors.length) throw new Error([...new Set(groupErrors)].join('；'));
    if (absentByGroup.some(({ groupId, absent }) => absent.some(([key]) => !evidenceByGroup.get(groupId)?.has(key) && !still.has(key)))) {
      throw new Error('部分已不在持仓里的跟踪腿还没有平仓历史');
    }
  }

  async function closeSnapshot(requestedGroupId?: string): Promise<{ groupId: string; legs: PlanLeg[]; mode: TaskStrategyMode; fingerprint: string }> {
    const current = await syncPositions();
    const groupIds = trackedGroupIds();
    if (!groupIds.length) return conflict('nothing_to_close', '没有可平的跟踪策略腿');
    let groupId: string;
    if (requestedGroupId !== undefined) {
      if (!Object.hasOwn(state.trackedGroups, requestedGroupId) || !Object.keys(state.trackedGroups[requestedGroupId]!).length) {
        return conflict('group_not_found', `未找到跟踪中的组合 ${requestedGroupId}`);
      }
      groupId = requestedGroupId;
    } else if (groupIds.length === 1) {
      groupId = groupIds[0]!;
    } else {
      return conflict('group_required', `当前有 ${groupIds.length} 组跟踪持仓，请指定要平仓的组合编号`);
    }
    const sizes = { ...state.trackedGroups[groupId]! }, symbols = symbolsOfSizes(sizes);
    const legs: PlanLeg[] = [], exchange: [string, string, string][] = [];
    for (const position of current) {
      if (!symbols.has(position.symbol)) continue;
      const tracked = sizes[`${position.symbol}|${position.side}`] ?? '0';
      const qty = minDecimal(position.size, tracked);
      if (cmp(qty, '0') <= 0) continue;
      legs.push(planLeg(position.symbol, opposite(position.side), qty));
      exchange.push([position.symbol, position.side, position.size]);
    }
    if (!legs.length) return conflict('nothing_to_close', '没有可平的跟踪策略腿');
    const mode: TaskStrategyMode = state.tasks[groupId]?.mode ?? 'iron_condor';
    if (legs.length > legCount(mode)) conflict('structure', '跟踪策略的腿数超过策略结构');
    const fingerprint = sortedJson({ openingGroup: groupId, tracked: Object.entries(sizes).sort(), exchange: exchange.sort() });
    return { groupId, legs, mode, fingerprint };
  }

  // ---- plans and tasks -------------------------------------------------------------------------------------------
  async function createPlan(request: PlanRequest): Promise<Plan> {
    return admitted(async () => {
      let legs: PlanLeg[], mode: TaskStrategyMode, margin = 0, unbounded: boolean, closeFingerprint: string | null = null, closeGroupId: string | undefined, hedge: PlanHedge | undefined;
      let proposalId: string | undefined, riskType: CustomRiskType | undefined, crossExpiry: boolean | undefined, maxLossUsd: number | null | undefined;
      let customLimits: SavedPlan['customLimits'];
      let openingRisk: NonNullable<Task['risk']> | undefined;
      const requestedMode: TaskStrategyMode = request.mode ?? settings.strategyMode;
      let signalDay: string | undefined;
      if (request.hedgeRatioPct !== undefined) {
        if (request.operation !== 'open' || requestedMode !== 'trend_m50') invalid('hedge_mode', '只有 M50 开仓可以同时开 BTC 永续');
        if (!validHedgeRatio(request.hedgeRatioPct)) invalid('hedge_ratio', `BTC 永续比例须为 ${HEDGE_MIN_PCT} 到 ${HEDGE_MAX_PCT} 的整数（百分比）`);
      }
      if (request.customHedge !== undefined) {
        if (request.operation !== 'open' || requestedMode !== 'manual_custom') invalid('hedge_mode', '只有自定义组合开仓可以指定固定数量 BTC 永续');
      }
      if (request.operation === 'open') {
        if (request.groupId !== undefined) invalid('invalid_value', '开仓计划不接受 groupId');
        if (isCustomMode(requestedMode)) {
          if (!request.customLegs?.length) return invalid('structure', '自定义组合方案需要指定合约腿');
          if (requestedMode === 'manual_custom' && request.customHedge !== undefined) {
            const plannedOptionQty = request.customLegs.reduce((sum, leg) => add(sum, decimal(leg.qty, 'positive')), '0');
            if (cmp(decimal(request.customHedge.qty, 'positive'), plannedOptionQty) > 0) {
              invalid('hedge_qty', `BTC 永续目标数量不能超过期权各腿计划数量之和 ${plannedOptionQty}`);
            }
          }
          const currentPositions = await syncPositions();
          assertNoCustomOverlap(request.customLegs, currentPositions);
          await market.refresh();
          customLimits = requestedMode === 'manual_custom'
            ? { maxRiskUsd: settings.maxRiskUsd, maxMarginUsd: settings.maxMarginUsd, allowNakedShort: true }
            : resolveCustomLimits(request.customLimits);
          const built = evaluateCustomFromSnapshot(request.customLegs, customLimits, requestedMode);
          legs = built.legs;
          mode = requestedMode;
          margin = built.evaluation.estimatedMarginUsd;
          unbounded = built.evaluation.unboundedLoss;
          if (requestedMode === 'ai_custom') proposalId = request.proposalId;
          riskType = built.evaluation.riskType;
          crossExpiry = built.evaluation.crossExpiry;
          maxLossUsd = built.evaluation.maxLossUsd;
          openingRisk = built.risk;
          if (requestedMode === 'manual_custom' && request.customHedge !== undefined) {
            const plannedOptionQty = legs.reduce((sum, leg) => add(sum, leg.qty), '0');
            hedge = await planFixedHedge(request.customHedge.side, request.customHedge.qty, plannedOptionQty);
          }
        } else {
          if (hasAnyTracked()) await syncPositions();
          if (hasAnyTracked()) conflict('strategy_open', '先平掉跟踪中的策略再开新仓');
          await market.refresh();
          const view = preview(request.quantity ?? settings.legQty, requestedMode);
          if (requestedMode === 'trend_m50') signalDay = currentSignal()?.day;
          validateRisk(view);
          legs = view.legs.map(leg => planLeg(leg.symbol, leg.side, leg.qty));
          validateEntry(view);
          if (legs.some(leg => leg.expiry !== view.expiry)) conflict('instrument_changed', '预览的到期日与合约不一致了');
          ({ mode, estimatedMarginUsd: margin, unboundedLoss: unbounded } = view);
          openingRisk = initialRisk(view);
          maxLossUsd = unbounded ? null : mode === 'trend_m50'
            ? Math.max(0, legs[0]!.strike * Number(legs[0]!.qty) - legs[0]!.referencePrice * Number(legs[0]!.qty))
            : openingRisk.reservedUsd;
          if (request.hedgeRatioPct !== undefined) hedge = await planHedge(request.hedgeRatioPct, legs[0]!);
        }
      } else {
        await market.refresh();
        ({ groupId: closeGroupId, legs, mode, fingerprint: closeFingerprint } = await closeSnapshot(request.groupId));
        unbounded = isCustomMode(mode) ? (closeGroupId ? state.tasks[closeGroupId]?.risk?.riskType === 'naked_short' : false) : marginBound(mode);
      }
      freshSnapshot();
      const context = feeContext();
      const bounds = Object.fromEntries(legs.map(leg => [leg.symbol, { ...leg, priceBound: leg.referencePrice }]));
      const { gross, fee, net } = netEstimate(bounds, context);
      const taker = takerEstimate(legs, context, request.operation, request.operation === 'open' && openingRisk ? { mode, risk: openingRisk } : undefined);
      const created = now();
      if (signalDay && signalDay !== m50SignalDay(created)) conflict('signal_changed', 'M50 信号日已变化，请重新核对当天方案。');
      const plan: Plan = {
        planId: newId(), operation: request.operation, mode, createdAt: created, expiresAt: created + PLAN_TTL_MS, legs,
        estimatedGrossUsd: gross, estimatedFeeUsd: fee, estimatedNetUsd: net, estimatedMarginUsd: margin, unboundedLoss: unbounded,
        minNetIncomeUsd: request.operation === 'open' ? net : null, maxNetCostUsd: request.operation === 'close' ? (net === 0 ? 0 : -net) : null,
        ...(taker ? { taker } : {}),
        ...(hedge ? { hedge } : {}),
        ...(proposalId ? { proposalId } : {}),
        ...(riskType ? { riskType } : {}),
        ...(crossExpiry !== undefined ? { crossExpiry } : {}),
        ...(maxLossUsd !== undefined ? { maxLossUsd } : {}),
        ...(closeGroupId ? { closeGroupId } : {}),
      };
      for (const [id, saved] of plans) if (saved.plan.expiresAt <= created) plans.delete(id);
      plans.set(plan.planId, { plan: structuredClone(plan), feeContext: context, closeFingerprint, instrumentFingerprint: instrumentFingerprint(legs), ...(customLimits ? { customLimits } : {}) });
      return plan;
    });
  }

  /**
   * Before a taker task is admitted: the first level of every leg must hold the leg's quantity, and every leg at the
   * far side of the book as it stands now must meet the net limit and the risk and margin limits together. Each IOC is
   * still reserved one by one when sent; this refuses up front the cases already known to end with some legs filled
   * and others not. Nothing is saved or sent on a refusal.
   */
  function takerPreflight(task: Task): void {
    const prices: Record<string, number> = {}, proposed = structuredClone(task.netLegs);
    for (const leg of Object.values(task.legs)) {
      const quote = takerQuote(leg);
      if (!quote) return conflict('taker_limit', `${leg.symbol} 没有可用的对手价，请重新生成计划`);
      if (quote.thin) conflict('taker_limit', `${leg.symbol} ${leg.side === 'Buy' ? '卖一' : '买一'}数量不足 ${leg.qty} BTC，对手价 IOC 只能成交一部分，未下单；${task.type === 'close' ? '请改用被动挂单或稍后重试' : '请减小数量或改用被动挂单'}`);
      prices[leg.symbol] = quote.price;
      const bound = proposed[leg.symbol]!;
      bound.priceBound = leg.side === 'Buy' ? Math.max(quote.price, bound.priceBound) : Math.min(quote.price, bound.priceBound);
      bound.feePriceCeiling = Math.max(quote.price, bound.referencePrice);
    }
    const { net } = netEstimate(proposed, task.feeContext);
    if (task.type === 'open') {
      if (net < task.minNetIncomeUsd! - EPSILON) conflict('taker_limit', `按当前对手价估算净收入 ${net.toFixed(4)} USD，低于最低净收入 ${task.minNetIncomeUsd}，未下单；请重新生成计划或调低限制`);
      let refusal: string | null = null;
      try { proposedRisk(task, prices); } catch (error) { refusal = describe(error); }
      if (refusal !== null) conflict('taker_limit', `按当前对手价：${refusal}，未下单`);
    } else {
      const cost = net === 0 ? 0 : -net;
      if (task.maxNetCostUsd === null || !Number.isFinite(task.maxNetCostUsd) || cost > task.maxNetCostUsd + EPSILON) {
        const currentLabel = net >= 0 ? `净收入 +${net.toFixed(4)} USD` : `净支出 ${cost.toFixed(4)} USD`;
        const limitLabel = task.maxNetCostUsd !== null && task.maxNetCostUsd < 0 ? `最低净收入 +${(-task.maxNetCostUsd).toFixed(4)} USD` : `最高净支出 ${task.maxNetCostUsd} USD`;
        conflict('taker_limit', `按当前对手价估算${currentLabel}，差于确认限制（${limitLabel}），未下单；请重新生成计划或放宽允许让步`);
      }
    }
  }

  const taskResponse = (task: Task) => ({ taskId: task.id, status: task.status, operation: task.type, planId: task.planId });

  async function startTask(request: TaskRequest, { scheduled = false, revision = scheduleRevision, editor }: { scheduled?: boolean; revision?: number; editor?: DomainRequestEditor } = {}) {
    // The execution is appended only when asked for: a retry of a request accepted before this field existed still matches.
    const fingerprint = sortedJson([request.planId, request.requestId, request.confirmLive, request.minNetIncomeUsd ?? null, request.maxNetCostUsd ?? null, ...(request.execution ? [request.execution] : [])]);
    for (const task of Object.values(state.tasks)) {
      if (task.requestId !== request.requestId) continue;
      if (task.fingerprint !== fingerprint) conflict('request_reused', '这个请求编号已用于不同的参数');
      return taskResponse(task);
    }
    if (Object.values(state.tasks).some(task => task.planId === request.planId)) conflict('plan_used', '这个计划已经执行过，请用原请求编号重试');
    if (request.confirmLive !== true) invalid('confirm_required', '下实盘订单需要明确确认');
    if (request.execution !== undefined && request.execution !== 'taker') invalid('execution', '执行方式无效');
    if (request.execution && scheduled) invalid('execution', '定时开仓不支持对手价立即成交');
    return admitted(async () => {
      const saved = plans.get(request.planId);
      if (!saved) return conflict('plan_missing', '交易计划不存在或已过期，请重新生成');
      validatePlan(saved);
      const plan = saved.plan;
      if ((plan.operation === 'open' && request.maxNetCostUsd !== undefined) || (plan.operation === 'close' && request.minNetIncomeUsd !== undefined)) invalid('net_limit_mismatch', '净价限制与计划方向不符');
      const taker = request.execution === 'taker' ? plan.taker : undefined;
      if (request.execution === 'taker' && !taker) invalid('execution', '这个计划不支持对手价立即成交');
      let risk: Task['risk'] = null;
      let openingBaseline: PmBaseline | null = null;
      let resolvedCloseGroupId: string | null = null;
      if (plan.operation === 'open') {
        requireOpenAllowed();
        if (isCustomMode(plan.mode)) {
          const comboMode = plan.mode;
          const currentPositions = await syncPositions();
          assertNoCustomOverlap(plan.legs, currentPositions);
          await market.refresh();
          const customInput: CustomLegInput[] = plan.legs.map(leg => ({ symbol: leg.symbol, side: leg.side, qty: leg.qty }));
          const verifyCustom = () => {
            validatePlan(saved);
            let effective = comboMode === 'manual_custom'
              ? { maxRiskUsd: settings.maxRiskUsd, maxMarginUsd: settings.maxMarginUsd, allowNakedShort: true }
              : resolveCustomLimits(saved.customLimits);
            if (comboMode === 'ai_custom' && plan.proposalId && recheckCustomProposal) {
              const latest = resolveCustomLimits(recheckCustomProposal(plan.proposalId).customLimits);
              effective = {
                maxRiskUsd: Math.min(effective.maxRiskUsd, latest.maxRiskUsd),
                maxMarginUsd: Math.min(effective.maxMarginUsd, latest.maxMarginUsd),
                allowNakedShort: effective.allowNakedShort && latest.allowNakedShort,
              };
            }
            const built = evaluateCustomFromSnapshot(customInput, effective, comboMode);
            if (legIdentity(built.legs) !== legIdentity(plan.legs)) conflict('strategy_changed', '选中的合约变了，请重新生成并确认计划');
            return built.risk;
          };
          verifyCustom();
          if (!hasAnyTracked() || state.pmBaseline === null) openingBaseline = await readPmBaseline('manual_open');
          risk = verifyCustom();
        } else {
          if (hasAnyTracked()) await syncPositions();
          if (hasAnyTracked()) conflict('strategy_open', '跟踪持仓变了，请重新生成计划');
          await market.refresh();
          let view: Preview;
          try { view = preview(plan.legs[0]!.qty, plan.mode); } catch { return conflict('strategy_changed', '已确认的策略已不可用，请重新生成计划'); }
          validatePlan(saved);
          if (view.mode !== plan.mode || legIdentity(view.legs.map(leg => planLeg(leg.symbol, leg.side, leg.qty))) !== legIdentity(plan.legs)) conflict('strategy_changed', '选中的合约变了，请重新生成并确认计划');
          validateRisk(view);
          validateEntry(view);
          openingBaseline = await readPmBaseline('manual_open');
          validatePlan(saved);
          risk = initialRisk(view);
        }
      } else {
        await market.refresh();
        validatePlan(saved);
        let snapshot: Awaited<ReturnType<typeof closeSnapshot>>;
        try { snapshot = await closeSnapshot(plan.closeGroupId); } catch { return conflict('position_changed', '跟踪平仓持仓变了，请重新生成计划'); }
        if (snapshot.mode !== plan.mode || snapshot.fingerprint !== saved.closeFingerprint || legIdentity(snapshot.legs) !== legIdentity(plan.legs)) conflict('position_changed', '跟踪或交易所持仓数量变了，请重新生成平仓计划');
        resolvedCloseGroupId = snapshot.groupId;
      }
      // The refreshes above may have used the plan's time or changed the chain: check again after the last await.
      validatePlan(saved);
      if (plan.operation === 'open' && !isCustomMode(plan.mode)) {
        let final: string;
        try { final = legIdentity(preview(plan.legs[0]!.qty, plan.mode).legs.map(leg => planLeg(leg.symbol, leg.side, leg.qty))); }
        catch { return conflict('strategy_changed', '已确认的策略已不可用，请重新生成计划'); }
        if (final !== legIdentity(plan.legs)) conflict('strategy_changed', '选中的合约变了，请重新生成并确认计划');
      }
      for (const leg of plan.legs) if (legIdentity([planLeg(leg.symbol, leg.side, leg.qty)]) !== legIdentity([leg])) conflict('instrument_changed', '已确认合约的参数变了，请重新生成计划');
      freshSnapshot();
      if (plan.operation === 'open') requireOpenAllowed(); // The reads above awaited.
      const accepted = now();
      if (scheduled) {
        if (shutdown || plan.operation !== 'open' || !inOpenWindow(accepted)) conflict('window_closed', shutdown ? '服务正在停止，本次定时开仓不受理' : '定时开仓窗口已结束');
        if (!autoOpenEnabled() || revision !== scheduleRevision) conflict('schedule_changed', '定时开仓开关已变化，本轮不受理');
      }
      const id = newId().slice(0, 16);
      const task: Task = {
        id, type: plan.operation, status: 'accepted', planId: plan.planId, requestId: request.requestId, fingerprint,
        acceptedAt: accepted, startedAt: null, finishedAt: null, stopRequested: false, stopRequestedAt: null, mode: plan.mode,
        legs: Object.fromEntries(plan.legs.map(leg => [leg.symbol, { ...leg, chainPrice: leg.referencePrice }])),
        // Not the workbench's ic- prefix: its recovery after a roll-back must not take these fills for its own.
        links: plan.legs.map((_, index) => `tpo-${plan.operation === 'close' ? 'close-' : ''}${id}-${index}`),
        // Taker: the limit starts from the far-side prices the confirmation showed, not the passive ones.
        netLegs: Object.fromEntries(plan.legs.map(leg => [leg.symbol, taker ? { ...leg, referencePrice: taker.prices[leg.symbol]!, priceBound: taker.prices[leg.symbol]! } : { ...leg, priceBound: leg.referencePrice }])), feeContext: saved.feeContext,
        minNetIncomeUsd: plan.operation === 'open' ? request.minNetIncomeUsd ?? (taker ?? plan).minNetIncomeUsd : null,
        maxNetCostUsd: plan.operation === 'close' ? request.maxNetCostUsd ?? (taker ?? plan).maxNetCostUsd : null,
        netBlocked: false, reserved: null, risk, riskBlocked: false,
        openingGroup: plan.operation === 'close' ? resolvedCloseGroupId : null, strategyStatus: plan.operation === 'open' ? 'open' : null,
        closedAt: null, closeReason: null, closureEvidence: {}, error: null, notified: [],
        ...(scheduled ? { scheduled: true } : {}),
        ...(plan.proposalId ? { aiProposalId: plan.proposalId } : {}),
        ...(taker ? { execution: 'taker' as const } : {}),
        ...(plan.hedge ? { hedge: {
          ...(plan.hedge.ratioPct !== undefined ? { ratioPct: plan.hedge.ratioPct } : {}),
          ...(plan.hedge.fixedTargetQty !== undefined ? { fixedTargetQty: plan.hedge.fixedTargetQty } : {}),
          ...(plan.hedge.plannedOptionQty !== undefined ? { plannedOptionQty: plan.hedge.plannedOptionQty } : {}),
          symbol: HEDGE_SYMBOL, side: plan.hedge.side, link: `tph-${id}`, status: 'pending' as const,
          optionQty: null, targetQty: null, heldQty: null, orderQty: null, price: null, orderId: '', filledQty: '0', avgPrice: null,
          message: null, createdAt: null, lastPossibleSendAt: null, updatedAt: accepted,
        } } : {}),
      };
      if (taker) takerPreflight(task);
      let releaseL205Quota: (() => void) | undefined;
      if (plan.operation === 'open' && plan.hedge && checkL205Order) {
        const twoRound = !taker && plan.legs.some(leg => leg.side === 'Buy') && plan.legs.some(leg => leg.side === 'Sell');
        const releaseFn = checkL205Order({
          venue: 'bybit',
          accountId: uid,
          symbol: plan.hedge.symbol,
          action: 'open',
          notionalUsd: plan.hedge.notionalUsd !== null && Number.isFinite(plan.hedge.notionalUsd) && plan.hedge.notionalUsd > 0 ? plan.hedge.notionalUsd : null,
          reserve: true,
          ttlMs: Math.max(60_000, (twoRound ? 2 : 1) * settings.orderTimeoutMs + 60_000),
        });
        if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
      }
      const prevBaseline = state.pmBaseline;
      const prevSchedule = scheduled ? { ...state.schedule } : null;
      try {
        state.tasks[id] = task;
        if (plan.operation === 'open' && (!hasAnyTracked() || state.pmBaseline === null)) state.pmBaseline = openingBaseline;
        // The week is used in the same write that admits the task: a restart never opens twice in one week.
        if (scheduled) Object.assign(state.schedule, { lastOpenWeek: isoWeek(accepted), lastError: null });
        save(editor && (() => editor.record({ kind: 'options-task', id }, taskResponse(task), accepted)));
        if (releaseL205Quota) taskL205Releases.set(id, releaseL205Quota);
      } catch (error) {
        delete state.tasks[id];
        state.pmBaseline = prevBaseline;
        if (prevSchedule) Object.assign(state.schedule, prevSchedule);
        try { releaseL205Quota?.(); } catch { /* best effort */ }
        throw error;
      }
      try { onTaskAccepted?.(task); } catch (error) { log(`期权任务已受理回调失败：${describe(error)}`); }
      announce(task);
      const worker = locked(() => runTask(id)).finally(() => workers.delete(id));
      workers.set(id, worker);
      return taskResponse(task);
    });
  }

  // ---- 组合询价 RFQ (G2c) ------------------------------------------------------------------------------------------
  // One RFQ at a time, opening only. Every write (create, execute, cancel) is saved as "unknown" before it is sent, so a
  // restart or a lost answer leaves trading blocked until the 3 s tick reads the outcome back. A filled RFQ becomes an
  // opening task with one journal entry per leg, so tracking, closing, retirement and 收益 treat it as any other opening.
  /** Bumped by every local write to the RFQ: a tick whose reads started before one discards what it read. */
  let rfqVersion = 0, rfqTicking = false;
  let rfqQuotes: { rfqId: string; quotes: RfqQuote[]; at: number } | null = null;
  let rfqReadError: string | null = null;
  /** The venue answered and the write did not happen (as orders.ts reads a refusal). */
  const definite = (error: unknown): boolean => error instanceof VenueError && (error.kind === 'rejected' || error.kind === 'not-sent');
  const rfqResponse = (rfq: RfqRecord) => ({ rfqId: rfq.rfqId, linkId: rfq.linkId, status: rfq.status, taskId: rfq.taskId, error: rfq.error });
  function saveNativeState(writeRequest?: () => void, persist = save): void {
    if (!writeRequest) { persist(); return; }
    try { persist(writeRequest); }
    catch (error) {
      log(`回执无法保存，继续保存原业务状态：${describe(error)}`);
      persist();
    }
  }

  type RfqEvidence = ReturnType<typeof rfqResponse> & { quoteId?: string; attemptId?: string };
  interface RfqCancelLink {
    operation: 'rfq-cancel';
    requestId: string;
    owner: string;
    accountUid: string;
    rfqId: string;
    linkId: string;
    attemptId: string;
    acceptedAt: number;
  }
  let unsavedRfq: { rfq: RfqRecord; evidence: RfqEvidence } | null = null;
  const attemptKey = (linkId: string, attemptId: string) => `${linkId}:${attemptId}`;
  const cancelRequestKey = (requestId: string) => `request:rfq-cancel:${requestId}`;

  function rfqEvidence(rfq: RfqRecord, quoteId = rfq.selectedQuoteId, attemptId = rfq.tradeAttemptId): RfqEvidence {
    return { ...rfqResponse(rfq), ...(quoteId === null ? {} : { quoteId }), ...(attemptId ? { attemptId } : {}) };
  }

  function readRfqCancelLink(id: string): RfqCancelLink | null {
    const link = store.readRfqEvidence(cancelRequestKey(id)) as RfqCancelLink | null;
    if (link !== null && (link.operation !== 'rfq-cancel' || link.requestId !== id || link.accountUid !== uid
      || typeof link.owner !== 'string' || typeof link.rfqId !== 'string' || typeof link.linkId !== 'string'
      || typeof link.attemptId !== 'string' || !Number.isFinite(link.acceptedAt))) {
      throw new Error('原撤单记录无法核对');
    }
    return link;
  }

  function readRfqCancelResult(link: RfqCancelLink) {
    const evidence = store.readRfqEvidence(attemptKey(link.linkId, link.attemptId)) as RfqEvidence | null;
    if (!evidence || evidence.linkId !== link.linkId || evidence.rfqId !== link.rfqId || evidence.attemptId !== link.attemptId) return;
    const { attemptId: _attemptId, ...value } = evidence;
    return value;
  }

  function replayRfqCancel(request: DomainRequest, rfqId: string) {
    const link = readRfqCancelLink(request.requestId);
    if (!link) return;
    if (link.rfqId !== rfqId || link.owner !== domainRequestOwner(request.subject)) {
      conflict(TRADE_REQUEST_CONFLICT_CODE, '请求编号已被用于其他操作');
    }
    return readRfqCancelResult(link) ?? conflict('trade_request_pending', '原撤单尚无可用结果，请按原号查询');
  }

  function persistRfq(evidence: RfqEvidence, record?: () => void, cancelLink?: RfqCancelLink): void {
    save(() => {
      store.saveRfqEvidence(evidence.linkId, evidence);
      if (evidence.attemptId) store.saveRfqEvidence(attemptKey(evidence.linkId, evidence.attemptId), evidence);
      if (cancelLink) store.insertRfqEvidence(cancelRequestKey(cancelLink.requestId), cancelLink);
      record?.();
    });
  }

  interface RfqSave {
    quoteId?: string | null;
    attemptId?: string;
    beforeDispatch?: boolean;
    requireReceipt?: boolean;
    cancelLink?: RfqCancelLink;
  }

  function touchRfq(rfq: RfqRecord, editor?: DomainRequestEditor, options: RfqSave = {}): void {
    rfq.updatedAt = now(); rfqVersion += 1;
    const evidence = rfqEvidence(rfq, options.quoteId, options.attemptId);
    const record = editor && (() => editor.record({ kind: 'options-rfq', id: rfq.linkId }, evidence, options.cancelLink?.acceptedAt ?? rfq.updatedAt));
    const persist = (write?: () => void) => persistRfq(evidence, write, options.cancelLink);
    try {
      if (options.requireReceipt) persist(record);
      else saveNativeState(record, persist);
      unsavedRfq = null;
    } catch (error) {
      // Pre-dispatch failures are rolled back by the caller and must never be retried as an actual send.
      if (!options.beforeDispatch) unsavedRfq = { rfq, evidence };
      throw error;
    }
  }

  function linkExistingRfq(rfq: RfqRecord, editor: DomainRequestEditor | undefined, matches: (saved: RfqRecord) => boolean) {
    if (!editor) return rfqResponse(rfq);
    const saved = (store.load() as OptionsState | null)?.rfq;
    if (!saved || saved.linkId !== rfq.linkId || !matches(saved)) conflict('trade_request_pending', '询价原状态尚未持久化，请按原号核对');
    editor.record({ kind: 'options-rfq', id: rfq.linkId }, rfqEvidence(saved!), saved!.updatedAt);
    return rfqResponse(saved!);
  }

  interface RfqRequest { requestId: string; confirmLive: boolean; quantity?: string; mode?: StrategyMode }
  /** Sends this week's structure (quantity and mode as the desk's preview) to every listed market maker. */
  async function createRfq(request: RfqRequest, editor?: DomainRequestEditor) {
    const fingerprint = sortedJson([request.requestId, request.confirmLive, request.quantity ?? null, request.mode ?? null]);
    if (state.rfq?.requestId === request.requestId) {
      if (state.rfq.fingerprint !== fingerprint) conflict('request_reused', '这个请求编号已用于不同的参数');
      return rfqResponse(state.rfq);
    }
    if (request.confirmLive !== true) invalid('confirm_required', '发起实盘询价需要明确确认');
    return admitted(async () => {
      requireOpenAllowed();
      if (hasAnyTracked()) await syncPositions();
      if (hasAnyTracked()) conflict('strategy_open', '先平掉跟踪中的策略再询价开仓');
      await market.refresh();
      if ((request.mode ?? settings.strategyMode) === 'trend_m50') conflict('rfq_mode', 'M50 是单腿策略，不走组合询价，请在执行台按盘口开仓');
      const view = preview(request.quantity ?? settings.legQty, request.mode ?? settings.strategyMode);
      validateRisk(view);
      validateCalendar(view.expiry);
      const legs = view.legs.map(leg => planLeg(leg.symbol, leg.side, leg.qty));
      if (legs.some(leg => leg.expiry !== view.expiry)) conflict('instrument_changed', '预览的到期日与合约不一致了');
      const risk = initialRisk(view), fees = feeContext();
      let config: Row;
      try { config = await client.rfqConfig(AbortSignal.timeout(READ_MS)); } catch (error) { return conflict('rfq_unavailable', `询价配置读取失败：${describe(error)}`); }
      let counterparties: string[];
      try { counterparties = counterpartiesFrom(config); } catch (error) { return conflict('rfq_unavailable', describe(error)); }
      if (shutdown) conflict('shutting_down', '服务正在停止');
      requireOpenAllowed();
      freshSnapshot();
      const id = newId().replace(/[^0-9a-zA-Z]/g, '').slice(0, 16), created = now();
      if (id.length < 8) throw new Error('询价编号生成失败');
      const rfq: RfqRecord = {
        requestId: request.requestId, fingerprint, taskId: id, linkId: `tporfq${id}`, rfqId: null, status: 'CreationUnknown',
        mode: view.mode, strategyType: strategyTypeFor(view.mode, config), counterparties, legs, risk, feeContext: fees,
        createdAt: created, updatedAt: created, expiresAt: null, selectedQuoteId: null, selectedDesk: null, selectedPrices: null, executionChain: null,
        executionStartedAt: null, executionResolved: false, trackingApplied: false, error: null,
      };
      const previousRfq = state.rfq, previousQuotes = rfqQuotes;
      state.rfq = rfq;
      rfqQuotes = null;
      try { touchRfq(rfq, editor, { beforeDispatch: true, requireReceipt: true }); }
      catch (error) {
        state.rfq = previousRfq;
        rfqQuotes = previousQuotes;
        throw error;
      }
      log(`期权询价 ${rfq.linkId} 发送中：${legs.map(leg => `${leg.side} ${leg.qty} ${leg.symbol}`).join('、')}`);
      try {
        const reply = await client.createRfq({ rfqLinkId: rfq.linkId, strategyType: rfq.strategyType, counterparties, legs }, AbortSignal.timeout(READ_MS));
        observe(rfq, parseRfqRow({ ...reply, rfqLinkId: reply.rfqLinkId ?? rfq.linkId, status: reply.status ?? 'Active' }), now());
      } catch (error) {
        if (definite(error) && rfq.status === 'CreationUnknown') Object.assign(rfq, { status: 'Failed', error: `询价未创建：${describe(error)}` });
        else if (rfq.status === 'CreationUnknown') rfq.error = `询价创建结果未知，正在向交易所核对：${describe(error)}`;
      }
      touchRfq(rfq, editor);
      return rfqResponse(rfq);
    });
  }

  interface ExecuteRequest { rfqId: string; quoteId: string; confirmLive: boolean }
  /** Executes one market maker's quote after checking it again against the RFQ, the chain, the calendar and the risk limits. */
  async function executeQuote(request: ExecuteRequest, editor?: DomainRequestEditor) {
    const rfq = state.rfq;
    if (!rfq || rfq.rfqId === null || rfq.rfqId !== request.rfqId) return conflict('rfq_missing', '询价不存在或已被新的询价替换');
    if (rfq.selectedQuoteId !== null && rfq.selectedQuoteId === request.quoteId) {
      if (editor && request.confirmLive !== true) invalid('confirm_required', '执行报价会实盘成交，需要明确确认');
      return linkExistingRfq(rfq, editor, saved => saved.selectedQuoteId === request.quoteId);
    }
    if (request.confirmLive !== true) invalid('confirm_required', '执行报价会实盘成交，需要明确确认');
    const rfqId = rfq.rfqId;
    return admitted(async () => {
      const executable = () => { if (state.rfq !== rfq || rfq.status !== 'Active' || rfq.selectedQuoteId !== null) conflict('rfq_state', '询价已不在可执行状态'); };
      executable();
      if (hasAnyTracked()) conflict('strategy_open', '已有跟踪中的策略，不能再执行询价开仓');
      let quote: RfqQuote | undefined;
      try { quote = parseQuotes(await client.quotes(rfqId, AbortSignal.timeout(READ_MS)), rfqId).find(item => item.quoteId === request.quoteId); }
      catch (error) { return conflict('quote_unavailable', `报价读取失败：${describe(error)}`); }
      if (!quote) return conflict('quote_missing', '这条报价已不存在或已撤回');
      const chosen = quote;
      await market.refresh();
      const prices = Object.fromEntries(chosen.sell.map(leg => [leg.symbol, leg.price]));
      const check = () => {
        executable();
        requireOpenAllowed();
        const problem = quoteProblem(rfq, chosen, now());
        if (problem) conflict('quote_invalid', problem);
        freshSnapshot();
        for (const leg of rfq.legs) {
          const row = rowOf(leg.symbol);
          if (!row || row.expiry !== leg.expiry || row.strike !== leg.strike || row.optionType !== leg.optionType) conflict('instrument_changed', `合约 ${leg.symbol} 已不在期权链里或参数变了`);
        }
        validateCalendar(rfq.legs[0]!.expiry);
        try { return proposedRisk({ risk: rfq.risk, mode: rfq.mode } as Task, prices); }
        catch (error) { return conflict('risk_limit', `按报价价格：${describe(error)}`); }
      };
      check();
      const priorBaseline = state.pmBaseline;
      const openingBaseline = await readPmBaseline('rfq_open');
      const risk = check(); // The baseline read awaited: the quote, the RFQ and the chain are checked again.
      if (shutdown) conflict('shutting_down', '服务正在停止');
      const approvedSnapshot = freshSnapshot(), approvedEpoch = client.marketEpoch?.();
      const executionChain = Object.fromEntries(rfq.legs.map(leg => [leg.symbol, chainFor(leg.side, rowOf(leg.symbol)) ?? leg.referencePrice]));
      const priorRfq = { ...rfq }, attemptId = crypto.randomUUID();
      Object.assign(rfq, {
        status: 'ExecutionUnknown', tradeAttemptId: attemptId, selectedQuoteId: chosen.quoteId, selectedDesk: chosen.deskCode,
        selectedPrices: prices, executionChain, executionStartedAt: now(), executionResolved: false, error: null, risk: { ...rfq.risk, ...risk },
      });
      state.pmBaseline = openingBaseline;
      try { touchRfq(rfq, editor, { beforeDispatch: true, requireReceipt: true }); }
      catch (error) {
        state.rfq = priorRfq;
        state.pmBaseline = priorBaseline;
        throw error;
      }
      log(`期权询价 ${rfqId} 执行报价 ${chosen.quoteId}（${chosen.deskCode || '做市商'}）`);
      // Nothing executed: the RFQ waits for another quote, with the risk and the margin baseline it had before this one.
      const revert = (message: string) => {
        Object.assign(rfq, { status: 'Active', tradeAttemptId: undefined, selectedQuoteId: null, selectedDesk: null, selectedPrices: null,
          executionChain: null, executionStartedAt: null, error: message, risk: priorRfq.risk });
        state.pmBaseline = priorBaseline;
      };
      try {
        const reply = await client.executeQuote(rfqId, chosen.quoteId, AbortSignal.timeout(READ_MS), () => {
          const at = now();
          if (shutdown) throw new VenueError('not-sent', '服务正在停止');
          const block = openGate?.();
          if (block) throw new VenueError('not-sent', block.message);
          if (approvedEpoch !== client.marketEpoch?.() || approvedSnapshot.at > at || at - approvedSnapshot.at > QUOTE_STALE_MS
            || Math.min(rfq.expiresAt ?? 0, chosen.expiresAt) - at < QUOTE_MIN_LEFT_MS) throw new VenueError('not-sent', '询价或行情依据已经失效');
        });
        // An answer naming another RFQ or quote proves nothing about this one: it stays unknown for the loop to settle.
        const foreign = (reply.rfqId !== undefined && reply.rfqId !== rfqId) || (reply.quoteId !== undefined && reply.quoteId !== chosen.quoteId);
        if (rfq.status !== 'ExecutionUnknown') { /* the loop settled it meanwhile */ }
        else if (foreign) rfq.error = '报价执行应答与所选报价不符，正在向交易所核对';
        else if (reply.status === 'PendingFill') rfq.status = 'PendingFill';
        else if (reply.status === 'Failed') revert('交易所回复报价执行失败，没有成交；可以选择其它报价');
      } catch (error) {
        if (definite(error) && rfq.status === 'ExecutionUnknown') revert(`报价执行被拒绝：${describe(error)}`);
        else if (rfq.status === 'ExecutionUnknown') rfq.error = `报价执行结果未知，正在向交易所核对：${describe(error)}`;
      }
      touchRfq(rfq, editor, { quoteId: chosen.quoteId, attemptId });
      return rfqResponse(rfq);
    }, false);
  }

  async function cancelRfq(request: { rfqId: string }, editor?: DomainRequestEditor, original?: DomainRequest) {
    const rfq = state.rfq;
    if (!rfq || rfq.rfqId === null || rfq.rfqId !== request.rfqId) return conflict('rfq_missing', '询价不存在或已被新的询价替换');
    if (rfq.status === 'CancelUnknown' || rfq.status === 'Canceled') {
      return linkExistingRfq(rfq, editor, saved => saved.status === 'CancelUnknown' || saved.status === 'Canceled');
    }
    const rfqId = rfq.rfqId;
    return admitted(async () => {
      if (state.rfq !== rfq || rfq.status !== 'Active' || rfq.selectedQuoteId !== null) conflict('rfq_state', '询价已不能取消');
      const priorRfq = { ...rfq }, attemptId = crypto.randomUUID();
      if (original) store.requests.assertScopeIfKnown(original, 'rfq-cancel', [rfqId]);
      const cancelLink: RfqCancelLink | undefined = original && {
        operation: 'rfq-cancel', requestId: original.requestId, owner: domainRequestOwner(original.subject),
        accountUid: uid, rfqId, linkId: rfq.linkId, attemptId, acceptedAt: now(),
      };
      Object.assign(rfq, { status: 'CancelUnknown', tradeAttemptId: attemptId, error: null });
      try { touchRfq(rfq, editor, { beforeDispatch: true, cancelLink }); }
      catch (error) { state.rfq = priorRfq; throw error; }
      try { await client.cancelRfq(rfqId, AbortSignal.timeout(READ_MS)); }
      catch (error) {
        if (definite(error) && rfq.status === 'CancelUnknown') {
          Object.assign(rfq, { status: 'Active', tradeAttemptId: undefined, error: `取消被拒绝：${describe(error)}` });
        } else if (rfq.status === 'CancelUnknown') rfq.error = `取消结果未知，正在向交易所核对：${describe(error)}`;
      }
      touchRfq(rfq, editor, { attemptId });
      return rfqResponse(rfq);
    }, false);
  }

  /**
   * The filled RFQ as an opening task: legs at the quote, one filled journal entry per leg, and the tracked strategy.
   * A strategy already tracked (only a person's change can bring one in while the RFQ holds trading) is never replaced:
   * the RFQ is finished without a task and a person reconciles it (null).
   */
  function adoptRfq(rfq: RfqRecord, orders: Record<string, { orderId: string; price: number }>): Task | null {
    const id = rfq.taskId, at = now(), started = rfq.executionStartedAt ?? rfq.createdAt;
    if (hasAnyTracked() && !(trackedGroupIds().length === 1 && trackedGroupIds()[0] === id)) {
      Object.assign(rfq, { trackingApplied: true, error: '询价已成交，但已有跟踪中的策略，没有接管跟踪；请先关闭定时开仓，再到 Bybit 核对这笔询价的持仓' });
      return null;
    }
    const priceOf = (symbol: string) => orders[symbol]!.price > 0 ? orders[symbol]!.price : rfq.selectedPrices?.[symbol] ?? 0;
    const task: Task = {
      id, type: 'open', status: 'completed', planId: `rfq:${rfq.rfqId}`, requestId: rfq.requestId, fingerprint: rfq.fingerprint,
      acceptedAt: rfq.createdAt, startedAt: started, finishedAt: at, stopRequested: false, stopRequestedAt: null, mode: rfq.mode,
      legs: Object.fromEntries(rfq.legs.map(leg => [leg.symbol, { ...leg, chainPrice: rfq.executionChain?.[leg.symbol] ?? leg.referencePrice }])),
      links: rfq.legs.map((_, index) => `tpo-rfq-${id}-${index}`),
      netLegs: Object.fromEntries(rfq.legs.map(leg => [leg.symbol, { ...leg, priceBound: priceOf(leg.symbol) }])), feeContext: rfq.feeContext,
      minNetIncomeUsd: null, maxNetCostUsd: null, netBlocked: false, reserved: null, risk: rfq.risk, riskBlocked: false,
      openingGroup: null, strategyStatus: 'open', closedAt: null, closeReason: null, closureEvidence: {}, error: null, notified: [],
      rfq: { rfqId: rfq.rfqId!, quoteId: rfq.selectedQuoteId ?? '', deskCode: rfq.selectedDesk ?? '' },
    };
    rfq.legs.forEach((leg, index) => {
      state.journal[task.links[index]!] = {
        taskId: id, symbol: leg.symbol, side: leg.side, qty: leg.qty, reduceOnly: false, tick: rowOf(leg.symbol)?.tick ?? '0', status: 'filled', terminal: true,
        filledQty: leg.qty, orderId: orders[leg.symbol]!.orderId, createdAt: started, updatedAt: at, price: String(priceOf(leg.symbol)), kind: 'rfq',
      };
    });
    state.tasks[id] = task;
    state.trackedGroups[id] = Object.fromEntries(rfq.legs.map(leg => [`${leg.symbol}|${leg.side}`, leg.qty]));
    syncTrackedProjection();
    Object.assign(rfq, { trackingApplied: true, error: null });
    return task;
  }

  /**
   * Every 3 s while the RFQ is unfinished: its state (live list first, history when the live list lacks it or lags a
   * write), the quotes while it waits for one, and the trade once filled. Nothing read is applied when a local write
   * happened meanwhile. A creation the venue never shows within missingSettleMs is taken as not created (no funds move
   * without an execution); a chosen quote or a cancel the venue never shows stays blocked for a person.
   */
  async function rfqTick(): Promise<void> {
    const rfq = state.rfq;
    if (shutdown || rfqTicking || !rfq) return;
    if (unsavedRfq?.rfq === rfq) {
      try { persistRfq(unsavedRfq.evidence); unsavedRfq = null; }
      catch (error) { rfqReadError = `询价状态保存失败，稍后重试：${describe(error)}`; return; }
    }
    if (rfqFinished(rfq)) return;
    rfqTicking = true;
    const version = rfqVersion;
    try {
      const signal = AbortSignal.timeout(READ_MS);
      const by = rfq.rfqId ? { rfqId: rfq.rfqId } : { rfqLinkId: rfq.linkId };
      const find = (rows: Row[]): RfqObservation | null => {
        if (!rows.length) return null;
        const row = rows[0]!;
        if (rows.length !== 1 || row.rfqLinkId !== rfq.linkId || (rfq.rfqId && rfq.rfqId !== row.rfqId)
          || (rfq.selectedQuoteId && row.quoteId && row.quoteId !== rfq.selectedQuoteId)) throw new Error('询价记录重复或与原询价号、关联号、报价号不符');
        if (Array.isArray(row.legs) && row.legs.some(other => other?.side !== undefined
          && rfq.legs.some(leg => leg.symbol === other.symbol && leg.side !== other.side))) {
          throw new Error('询价记录与原询价的腿方向不符');
        }
        if (row.status === 'Filled' && row.legs !== undefined) {
          const legs = row.legs;
          if (!Array.isArray(legs) || legs.length !== rfq.legs.length || rfq.legs.some(leg => !legs.some(other =>
            other?.symbol === leg.symbol && decimal(other.qty, 'positive') === decimal(leg.qty, 'positive')))) {
            throw new Error('询价历史与原询价的合约或数量不符');
          }
        }
        return parseRfqRow(row);
      };
      // A lagging trade can arrive after restart. An explicit contradiction in the RFQ history still blocks adoption.
      let seen: RfqObservation | null = null;
      if (rfq.status === 'Filled' && !rfq.trackingApplied) {
        const history = find(await client.rfqs(by, true, signal));
        if (history && isTerminal(history.status) && history.status !== 'Filled') throw new Error('已成交询价与历史终态冲突，请按原询价号核对');
      } else if (!isTerminal(rfq.status)) {
        seen = find(await client.rfqs(by, false, signal));
        if (!seen || seen.status === 'PendingFill' || seen.status === 'Filled' || rfq.status === 'PendingFill'
          || (seen.status === 'Active' && rfq.status !== 'Active' && rfq.status !== 'CreationUnknown')) {
          const history = find(await client.rfqs(by, true, signal));
          if (seen && history && ((isTerminal(seen.status) && isTerminal(history.status) && seen.status !== history.status)
            || (seen.status === 'PendingFill' && isTerminal(history.status) && history.status !== 'Filled'))) {
            throw new Error('实时询价与历史终态冲突，请按原询价号核对');
          }
          if (!seen || (history && (isTerminal(history.status) || seen.status === 'Active'))) seen = history;
        }
      }
      const next: RfqRecord = structuredClone(rfq);
      if (seen) observe(next, seen, now());
      if (next.status === 'Filled' && !next.trackingApplied) await verifyReviewAccount();
      const quotes = next.status === 'Active' && next.selectedQuoteId === null && next.rfqId ? parseQuotes(await client.quotes(next.rfqId, signal), next.rfqId) : null;
      // A history status alone cannot establish the selected quote and all its legs.
      let tradeReadError: string | null = null;
      const trades = next.status === 'Filled' && !next.trackingApplied && next.rfqId
        ? await client.rfqTrades(next.rfqId, signal).catch((error: unknown) => { tradeReadError = describe(error); return [] as Row[]; }) : null;
      if (rfqVersion !== version || state.rfq !== rfq) return;
      rfqReadError = next.status === 'PendingFill' ? '原询价的历史终态及各腿成交尚未核齐' : null;
      if (quotes) rfqQuotes = { rfqId: next.rfqId!, quotes, at: now() };
      else if (next.status !== 'Active') rfqQuotes = null;
      if (!seen && !isTerminal(rfq.status) && rfq.status === 'CreationUnknown' && now() - rfq.createdAt >= missingSettleMs) {
        Object.assign(rfq, { status: 'Failed', error: '交易所查不到这个询价，按未创建处理' });
        touchRfq(rfq);
        log(`期权询价 ${rfq.linkId} 未在交易所出现，按未创建处理`);
        return;
      }
      if (!seen && !isTerminal(rfq.status)) { rfqReadError = rfq.status === 'CreationUnknown' ? '交易所还查不到这个询价，继续核对' : '交易所查不到这个询价，交易保持锁定，请到 Bybit 核对'; return; }
      const changed = sortedJson(next) !== sortedJson(rfq);
      if (changed) Object.assign(rfq, next);
      if (trades) {
        let orders: ReturnType<typeof filledOrders>, mismatch: string | null = tradeReadError === null ? null : `成交记录读取失败：${tradeReadError}`;
        try { orders = mismatch === null ? filledOrders(rfq, trades) : null; }
        catch (error) { orders = null; mismatch = describe(error); }
        const legsText = rfq.legs.map(leg => `${leg.side} ${leg.qty} ${leg.symbol}`).join('、');
        if (!orders) {
          rfqReadError = tradeReadError !== null ? `询价已成交，${mismatch}，继续核对` : mismatch ? `询价已成交，成交记录与询价暂不一致，继续核对：${mismatch}` : '询价已成交，等待成交记录';
          rfq.filledSeenAt ??= now();
          const alert = !rfq.reviewAlerted && now() - rfq.filledSeenAt >= RFQ_TRADE_WAIT_MS;
          if (alert) rfq.reviewAlerted = true;
          if (changed || alert || rfq.error !== rfqReadError) {
            rfq.error = rfqReadError;
            touchRfq(rfq);
          }
          if (alert) try { notify(`期权询价 ${rfq.rfqId} 待人工核对：${rfqReadError}，交易保持锁定`); }
          catch (error) { log(`期权飞书通知未能写入：${describe(error)}`); }
          return;
        }
        const task = adoptRfq(rfq, orders);
        touchRfq(rfq);
        if (!task) {
          if (mismatch) rfq.error = `${rfq.error}（成交记录：${mismatch}）`;
          touchRfq(rfq);
          log(`期权${rfq.error}`);
          try { notify(`期权${rfq.error}：${legsText}`); } catch (error) { log(`期权飞书通知未能写入：${describe(error)}`); }
          return;
        }
        log(`期权询价 ${rfq.rfqId} 已成交，开仓任务 ${task.id} 开始跟踪`);
        try { notify(`期权询价开仓已成交（${rfq.selectedDesk || '做市商'}）：${legsText}`); } catch (error) { log(`期权飞书通知未能写入：${describe(error)}`); }
        void loadExecutions(task.links).catch(error => log(`期权成交明细刷新失败：${describe(error)}`));
        return;
      }
      if (!changed) return;
      touchRfq(rfq);
      log(`期权询价 ${rfq.rfqId ?? rfq.linkId}：${RFQ_STATUS_NAMES[rfq.status]}`);
      if (isTerminal(rfq.status) && rfq.status !== 'Filled' && rfq.selectedQuoteId !== null) {
        try { notify(`期权询价 ${rfq.rfqId} 选中的报价没有成交：${RFQ_STATUS_NAMES[rfq.status]}`); } catch (error) { log(`期权飞书通知未能写入：${describe(error)}`); }
      }
    } catch (error) {
      if (rfqVersion === version) rfqReadError = `询价状态读取失败，稍后重试：${describe(error)}`;
    } finally { rfqTicking = false; }
  }

  /** Why a new RFQ cannot be sent now; null when it can. */
  function rfqBlocked(): string | null {
    try { requireIdle(); } catch (error) { return describe(error); }
    if (hasAnyTracked()) return '先平掉跟踪中的策略再询价开仓';
    return null;
  }
  function rfqView() {
    const rfq = state.rfq, at = now(), snapshot = market.snapshot();
    const chain = new Map((snapshot?.rows ?? []).map(row => [row.symbol, { bid: row.bid, ask: row.ask, mark: row.mark }]));
    const current = rfq && rfqQuotes && rfqQuotes.rfqId === rfq.rfqId ? rfqQuotes : null;
    return {
      rfq, statusName: rfq ? RFQ_STATUS_NAMES[rfq.status] : null, finished: rfqFinished(rfq), readError: rfqFinished(rfq) ? null : rfqReadError,
      quotes: rfq && current ? sortQuotes(current.quotes.map(quote => quoteView(rfq, quote, chain, at))) : [], quotesAt: current?.at ?? null,
      blocked: rfqFinished(rfq) ? rfqBlocked() : null, settings: { legQty: settings.legQty, strategyMode: settings.strategyMode, maxRiskUsd: settings.maxRiskUsd, maxMarginUsd: settings.maxMarginUsd },
      market: { at: snapshot?.at ?? null, stale: !snapshot || at - snapshot.at > QUOTE_STALE_MS }, now: at,
    };
  }

  function stopTask(id: string, editor?: DomainRequestEditor) {
    const task = state.tasks[id];
    if (!task) return conflict('task_missing', '期权任务不存在');
    const record = editor && (() => editor.record({ kind: 'options-task', id }, taskResponse(task), now()));
    if (isActive(task.status)) {
      task.stopRequested = true;
      task.stopRequestedAt ??= now();
      if (task.status !== 'recovering' && task.status !== 'recovery_needed') task.status = 'stopping';
      for (const wake of wakers.get(id) ?? []) wake();
      // A storage failure must never undo the stop in memory.
      try { saveNativeState(record); } catch (error) { task.error = `停止已在内存生效，保存失败：${describe(error)}`; log(task.error); }
    } else if (record) saveNativeState(record);
    return taskResponse(task);
  }

  function checkStop(task: Task): void { if (task.stopRequested || shutdown) throw new StopRequested(); }
  async function pause(task: Task, ms: number): Promise<void> {
    checkStop(task);
    await new Promise<void>(resolve => {
      const set = wakers.get(task.id) ?? new Set();
      wakers.set(task.id, set);
      const done = () => { clearTimeout(timer); set.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      set.add(done);
    });
    checkStop(task);
  }

  /** Reserves a leg's price against the confirmed net limit: worst price per leg, never relaxed; fees estimated at the confirmed index. */
  function reserveNet(task: Task, symbol: string, price: number | null): void {
    if (task.netBlocked) throw new Error('组合净价已超出确认的限制');
    if (price === null) return;
    if (!Number.isFinite(price) || price <= 0) throw new Error('执行价无效');
    const proposed = structuredClone(task.netLegs), leg = proposed[symbol]!;
    leg.priceBound = leg.side === 'Buy' ? Math.max(price, leg.priceBound) : Math.min(price, leg.priceBound);
    leg.feePriceCeiling = Math.max(price, leg.feePriceCeiling ?? leg.referencePrice);
    // The fee stays estimated at the index the limit was confirmed at: the limit guards the prices sent, and an index
    // that merely rose since the plan must not breach a limit those prices still meet. Rates only ever tighten.
    const current = feeContext();
    const context: FeeContext = { index: task.feeContext.index, feeRate: Math.max(task.feeContext.feeRate, current.feeRate), feeCapPct: Math.max(task.feeContext.feeCapPct, current.feeCapPct) };
    const { gross, fee, net } = netEstimate(proposed, context);
    const breached = task.type === 'open' ? net < task.minNetIncomeUsd! - EPSILON : -net > task.maxNetCostUsd! + EPSILON;
    if (breached) { task.netBlocked = true; save(); throw new Error('组合价格（含估算手续费）超出确认的净价限制'); }
    const reserved = { grossUsd: gross, feeUsd: fee, netUsd: net };
    if (sortedJson([proposed, context, reserved]) === sortedJson([task.netLegs, task.feeContext, task.reserved])) return;
    Object.assign(task, { netLegs: proposed, feeContext: context, reserved });
    save();
  }

  interface EvaluatedProposedRisk {
    patch: Partial<NonNullable<Task['risk']>> & { legs: Record<string, RiskLeg>; reservedUsd: number };
    /** Null for iron_condor (which is bounded by maxRiskUsd here; display margin is computed separately in takerEstimate). */
    estimatedMarginUsd: number | null;
    maxLossUsd: number | null;
    unboundedLoss: boolean;
    refusal: string | null;
  }

  /**
   * Evaluates opening risk, margin and limit breach status at `prices` on top of an opening risk baseline (`saved`).
   * Shared by `proposedRisk` (live reservation & `takerPreflight`) and `takerEstimate` (upfront plan preview) so both
   * stay strictly identical on the same snapshot.
   */
  function evaluateProposedRisk(mode: TaskStrategyMode, saved: Task['risk'], prices: Record<string, number>): EvaluatedProposedRisk {
    if (!saved || Object.keys(prices).some(symbol => !saved.legs[symbol])) throw new Error('开仓任务没有执行价风险界限');
    const proposed = structuredClone(saved.legs);
    for (const [symbol, price] of Object.entries(prices)) {
      if (!Number.isFinite(price) || price <= 0) throw new Error('执行价无效');
      const leg = proposed[symbol]!;
      if (isCustomMode(mode) || marginBound(mode)) {
        leg.priceFloor = Math.min(price, leg.priceFloor ?? leg.priceBound);
        leg.priceCeiling = Math.max(price, leg.priceCeiling ?? leg.priceBound);
        leg.priceBound = price;
      } else leg.priceBound = leg.side === 'Buy' ? Math.max(price, leg.priceBound) : Math.min(price, leg.priceBound);
    }
    if (isCustomMode(mode)) {
      freshSnapshot();
      const current = marginContext();
      const context: MarginContext = { ...saved.context, index: current.index };
      for (const key of ['feeRate', 'feeCapPct', 'mmFactor', 'maxImFactor', 'minImFactor', 'liquidationFeeRate', 'marginBufferPct'] as const) context[key] = Math.max(saved.context[key], current[key]);
      for (const [symbol, leg] of Object.entries(proposed)) {
        const row = rowOf(symbol);
        if (!row || row.optionType !== leg.optionType || row.strike !== leg.strike || row.expiry !== leg.expiry) throw new Error('组合腿的行情与原始腿不一致');
        leg.mark = row.mark;
      }
      const reserved = reserveCustomRisk(proposed, context);
      const marginBudget = Math.min(settings.maxMarginUsd, saved.budgetUsd);
      const monotonicLoss = reserved.lossUsd === null ? null : Math.max(saved.reservedLossUsd ?? 0, reserved.lossUsd);
      const riskBudget = Math.min(settings.maxRiskUsd, saved.riskBudgetUsd ?? settings.maxRiskUsd);
      let refusal: string | null = null;
      if (reserved.marginUsd > marginBudget) refusal = `执行价使组合保证金 ${reserved.marginUsd.toFixed(2)} 超过预算 ${marginBudget}`;
      else if (!reserved.hasNakedShort && monotonicLoss !== null && monotonicLoss > riskBudget) refusal = `执行价使组合最大亏损 ${monotonicLoss.toFixed(2)} 超过上限 ${riskBudget}`;
      return {
        patch: { legs: reserved.legs, context, reservedUsd: reserved.marginUsd, ...(monotonicLoss !== null ? { reservedLossUsd: monotonicLoss } : {}), riskType: reserved.riskType },
        estimatedMarginUsd: reserved.marginUsd,
        maxLossUsd: monotonicLoss,
        unboundedLoss: reserved.unboundedLoss,
        refusal,
      };
    }
    if (marginBound(mode)) {
      freshSnapshot();
      const current = marginContext();
      const context: MarginContext = { ...saved.context, index: current.index };
      // A restart with stricter settings must not relax a reservation; lower requirements never free one.
      for (const key of ['feeRate', 'feeCapPct', 'mmFactor', 'maxImFactor', 'minImFactor', 'liquidationFeeRate', 'marginBufferPct'] as const) context[key] = Math.max(saved.context[key], current[key]);
      for (const [symbol, leg] of Object.entries(proposed)) {
        const row = rowOf(symbol);
        if (!row || row.optionType !== leg.optionType || row.strike !== leg.strike || row.expiry !== leg.expiry) throw new Error('卖腿的保证金行情与原始腿不一致');
        leg.mark = row.mark;
      }
      const reserved = reserveShortMargin(proposed, context, mode);
      const budget = Math.min(settings.maxMarginUsd, saved.budgetUsd);
      const refusal = reserved.total > budget ? `执行价使卖腿保证金 ${reserved.total.toFixed(2)} 超过预算 ${budget}` : null;
      const single = mode === 'trend_m50' ? Object.values(reserved.legs)[0] : undefined;
      const unboundedLoss = mode === 'short_strangle' || single?.optionType === 'Call';
      const maxLossUsd = !unboundedLoss && single ? Math.max(0, single.strike * single.qty - (single.priceFloor ?? single.priceBound) * single.qty) : null;
      return {
        patch: { legs: reserved.legs, context, reservedUsd: reserved.total },
        estimatedMarginUsd: reserved.total,
        maxLossUsd,
        unboundedLoss,
        refusal,
      };
    }
    const loss = maximumLoss(proposed);
    const refusal = loss > settings.maxRiskUsd ? `执行价使组合最大亏损 ${loss.toFixed(2)} 超过上限 ${settings.maxRiskUsd}` : null;
    return {
      patch: { legs: proposed, reservedUsd: loss },
      estimatedMarginUsd: null,
      maxLossUsd: loss,
      unboundedLoss: false,
      refusal,
    };
  }

  /** The opening risk at the worst price each leg was ever sent at; a breach blocks the task's remaining orders. */
  function proposedRisk(task: Task, prices: Record<string, number>): Partial<NonNullable<Task['risk']>> & { legs: Record<string, RiskLeg>; reservedUsd: number } {
    const evaluated = evaluateProposedRisk(task.mode, task.risk, prices);
    if (evaluated.refusal !== null) throw new Error(evaluated.refusal);
    return evaluated.patch;
  }

  function reservePrice(task: Task, link: string, symbol: string, price: number | null): void {
    checkStop(task);
    freshSnapshot();
    const entry = state.journal[link], bound = task.legs[symbol];
    const mismatch = (side: Side | undefined, qty: string | number | undefined) => !entry || entry.symbol !== symbol || entry.side !== side || qty === undefined || !(cmp(entry.qty, '0') > 0 && cmp(entry.qty, decimal(String(qty))) <= 0);
    if (mismatch(bound?.side, bound?.qty)) throw new Error('订单与确认的计划不一致');
    reserveNet(task, symbol, price);
    if (task.type === 'close') return;
    if (task.riskBlocked) throw new Error('组合风险已超出，停止剩余开仓订单');
    const riskLeg = task.risk?.legs[symbol];
    if (mismatch(riskLeg?.side, riskLeg?.qty)) { task.riskBlocked = true; save(); throw new Error('订单与原始策略的数量或方向不一致'); }
    if (price === null && task.mode === 'iron_condor') return;
    if (price === null && isCustomMode(task.mode) && Object.values(task.legs).every(leg => leg.side === 'Buy')) return;
    let next: ReturnType<typeof proposedRisk>;
    try {
      next = proposedRisk(task, price === null ? {} : { [symbol]: price });
    } catch (error) {
      task.riskBlocked = true;
      save();
      throw error instanceof StrategyError ? new Error(error.message) : error;
    }
    const merged = { ...task.risk!, ...next };
    // Keep the worst bound ever sent; fills can race amendments.
    if (sortedJson(merged) !== sortedJson(task.risk)) { task.risk = merged; save(); }
  }

  function orderSeen(link: string, id: string): void {
    const entry = state.journal[link]!;
    const archive = id && !entry.orderId ? archivedByOrder().get(link) : undefined;
    const knownId = entry.orderId || archive?.orderId;
    if (id && knownId && id !== knownId) {
      if (!entry.conflictingOrderId) {
        Object.assign(entry, { orderSeen: true, orderId: knownId, conflictingOrderId: id, terminal: false, status: 'unknown' });
        archivedQuantities = null;
        save();
      }
      throw new Error('同一关联号出现不同的交易所订单号，须核对委托');
    }
    if (entry.orderSeen && (!id || entry.orderId === id)) return;
    entry.orderSeen = true;
    if (id && !entry.orderId) { entry.orderId = id; if (archive) archivedQuantities = null; }
    save();
  }

  function transmitted(link: string): void {
    const entry = state.journal[link]!;
    const prev = entry.lastPossibleSendAt;
    entry.lastPossibleSendAt = now();
    try { save(); } // Synchronous with the transport guard, before fetch.
    catch (error) {
      if (prev === undefined) delete entry.lastPossibleSendAt;
      else entry.lastPossibleSendAt = prev;
      throw error;
    }
    awaitingFirstSend.delete(link);
  }

  /** filledQty never falls; each new fill moves the tracked strategy (a reduce-only fill shrinks the opposite side). */
  function recordOrder(link: string, outcome: OrderOutcome, keepPending = false): void {
    const entry = state.journal[link];
    if (!entry) return;
    if (outcome.orderId && entry.orderId && outcome.orderId !== entry.orderId) orderSeen(link, outcome.orderId);
    if (outcome.terminal) {
      const advances = cmp(outcome.filledQty, entry.filledQty) > 0;
      if (keepPending && !advances) return;
      const archive = archivedByOrder().get(link);
      const id = outcome.orderId || entry.orderId;
      if (!keepPending && entry.incompleteExecutions?.some(({ execId, execQty }) => {
        const fill = ledger.get(execId);
        return !fill || fill.orderLinkId !== link || !matchesJournal(fill, entry)
          || (fill.execType !== 'Trade' && fill.execType !== 'BlockTrade') || (execQty !== null && fill.execQty !== execQty);
      })) throw new Error('已见的期权逐笔成交尚未按原编号核清');
      if (entry.conflictingOrderId || entry.conflictingExecutionId || archive?.conflict || (id && archive?.orderId && archive.orderId !== id)
        || cmp(outcome.filledQty, entry.filledQty) < 0 || exact(outcome.filledQty) < (archive?.qty ?? 0n)) {
        throw new Error('委托终态与已见订单号或累计成交数量不一致');
      }
      if (outcome.status === 'not_submitted' && (id || entry.orderSeen || !isZero(entry.filledQty) || archive)) throw new Error('已有此单的委托或成交证据');
      const readingFills = executionReads.has(link) && cmp(outcome.filledQty, entry.qty) < 0;
      if (keepPending || readingFills) {
        // The validated cumulative quantity stays durable even if the pending fill read fails or the next order reply lags.
        if (advances) saveOrderOutcome(link, entry, { ...outcome, status: 'unknown', terminal: false });
        if (!keepPending) throw new Error('该单成交明细仍在读取，待核对终态');
        return;
      }
    }
    saveOrderOutcome(link, entry, outcome);
  }

  function saveOrderOutcome(link: string, entry: JournalEntry, outcome: OrderOutcome): void {
    const filled = cmp(outcome.filledQty, entry.filledQty) < 0 ? entry.filledQty : decimal(outcome.filledQty);
    const clearMessage = outcome.message === ''
      || (outcome.message === undefined && entry.message !== undefined && (outcome.status === 'filled' || (cmp(filled, entry.filledQty) > 0 && entry.message.includes('跟价超时'))));
    const next: Partial<JournalEntry> = { status: outcome.status, terminal: outcome.terminal, filledQty: filled, orderId: outcome.orderId || entry.orderId };
    if (outcome.message !== undefined && outcome.message !== '') next.message = outcome.message;
    if (outcome.price !== undefined) next.price = outcome.price;
    if (!(clearMessage && entry.message !== undefined) && Object.entries(next).every(([key, value]) => entry[key as keyof JournalEntry] === value)) return;
    const prevEntry = { ...entry };
    const prevTrackedGroups: Record<string, Record<string, string>> = Object.fromEntries(
      Object.entries(state.trackedGroups).map(([groupId, sizes]) => [groupId, { ...sizes }]),
    );
    const prevTracked = { groupId: state.tracked.groupId, sizes: { ...state.tracked.sizes } };
    const orderIdChanged = next.orderId !== entry.orderId;
    const delta = sub(filled, entry.filledQty);
    Object.assign(entry, next, { updatedAt: now() });
    if (outcome.terminal) delete entry.incompleteExecutions;
    if (clearMessage) delete entry.message;
    const task = state.tasks[entry.taskId];
    if (cmp(delta, '0') > 0 && task) {
      const key = `${entry.symbol}|${entry.reduceOnly ? opposite(entry.side) : entry.side}`;
      if (entry.reduceOnly) {
        const groupId = task.openingGroup ?? findTrackedGroupForLeg(key);
        if (groupId && state.trackedGroups[groupId]) {
          const groupSizes = state.trackedGroups[groupId]!;
          const current = groupSizes[key] ?? '0';
          const left = sub(current, delta);
          if (cmp(left, '0') <= 0) delete groupSizes[key]; else groupSizes[key] = left;
          if (!Object.keys(groupSizes).length) delete state.trackedGroups[groupId];
          syncTrackedProjection();
        }
      } else {
        const groupSizes = state.trackedGroups[task.id] ?? (state.trackedGroups[task.id] = {});
        groupSizes[key] = add(groupSizes[key] ?? '0', delta);
        syncTrackedProjection();
      }
    }
    try {
      save();
    } catch (error) {
      for (const key of Object.keys(entry) as (keyof JournalEntry)[]) {
        if (!(key in prevEntry)) delete entry[key];
      }
      Object.assign(entry, prevEntry);
      state.trackedGroups = prevTrackedGroups;
      state.tracked = prevTracked;
      throw error;
    }
    if (orderIdChanged && archivedQuantities?.has(link)) archivedQuantities = null;
    if (outcome.terminal || outcome.orderId) awaitingFirstSend.delete(link);
  }

  const linksOf = (task: Task): string[] => [...new Set([...task.links, ...Object.entries(state.journal).filter(([, entry]) => entry.taskId === task.id).map(([link]) => link)])];

  function orderHooks(link: string) {
    return {
      record: (item: OrderOutcome) => recordOrder(link, item),
      seen: (id: string) => orderSeen(link, id),
      confirmTerminal: (item: OrderOutcome) => confirmTerminal(link, state.journal[link]!, item),
      sleep, log,
    };
  }

  async function runLeg(task: Task, leg: PlanLeg, link: string): Promise<OrderOutcome> {
    checkStop(task);
    const row = rowOf(leg.symbol);
    if (!row) throw new Error(`合约 ${leg.symbol} 已不在最新行情里`);
    if (state.journal[link]) throw new Error('订单编号已用过，只能核对不能重发');
    const created = now();
    state.journal[link] = { taskId: task.id, symbol: leg.symbol, side: leg.side, qty: leg.qty, reduceOnly: task.type === 'close', tick: row.tick, status: 'unknown', terminal: false, filledQty: '0', orderId: '', createdAt: created, updatedAt: created };
    try { save(); } // The intent is durable before the order can exist.
    catch (error) { delete state.journal[link]; throw error; }
    awaitingFirstSend.add(link);
    return followOrder(client, { symbol: leg.symbol, side: leg.side, qty: leg.qty, link, reduceOnly: task.type === 'close', tick: row.tick }, {
      now, deadline: created + settings.orderTimeoutMs, pollMs, timeoutMs: settings.orderTimeoutMs,
      checkStop: () => checkStop(task),
      checkPrice: price => reservePrice(task, link, leg.symbol, price),
      transmitted: () => transmitted(link), ...orderHooks(link),
      pause: ms => pause(task, ms),
    }).finally(() => awaitingFirstSend.delete(link));
  }

  /** 「对手价立即成交」: the leg is one IOC at the far side of the book on its own link, reserved like every price; never followed or re-sent. */
  async function takerLeg(task: Task, leg: PlanLeg, link: string): Promise<OrderOutcome> {
    checkStop(task);
    const row = rowOf(leg.symbol);
    if (!row) throw new Error(`合约 ${leg.symbol} 已不在最新行情里`);
    if (state.journal[link]) throw new Error('订单编号已用过，只能核对不能重发');
    const created = now();
    const reduceOnly = task.type === 'close';
    state.journal[link] = { taskId: task.id, symbol: leg.symbol, side: leg.side, qty: leg.qty, reduceOnly, tick: row.tick, status: 'unknown', terminal: false, filledQty: '0', orderId: '', createdAt: created, updatedAt: created, kind: 'ioc' };
    try { save(); } // The intent is durable before the order can exist.
    catch (error) { delete state.journal[link]; throw error; }
    awaitingFirstSend.add(link);
    const outcome = await iocOrder(client, { symbol: leg.symbol, side: leg.side, qty: leg.qty, link, reduceOnly, tick: row.tick }, {
      checkStop: () => checkStop(task),
      checkPrice: price => reservePrice(task, link, leg.symbol, price),
      transmitted: () => transmitted(link), ...orderHooks(link), label: '对手价 IOC',
    }).finally(() => awaitingFirstSend.delete(link));
    if (outcome.status === 'filled' || outcome.message) return outcome;
    return { ...outcome, message: outcome.terminal ? `${leg.symbol} 对手价 IOC 只成交 ${outcome.filledQty} / ${leg.qty}，其余已撤销、不补单` : `${leg.symbol} 对手价 IOC 的结果未确认` };
  }

  /**
   * The workbench's _market_fallback for an opening leg whose order ended partly filled or unfilled: after a short delay
   * the original is read again without cancelling (a late fill counts first), and only a terminal one's remainder, if it
   * meets the lot limits, gets one IOC at the far side of the book, reserved against the net and risk limits like every
   * price. A closing, a stopped task or a blocked one never falls back. The leg's combined outcome is returned.
   */
  async function legWithFallback(task: Task, leg: PlanLeg, link: string, index: number): Promise<OrderOutcome> {
    const outcome = await runLeg(task, leg, link);
    if (!settings.marketFallback || task.type !== 'open' || (outcome.status !== 'partial' && outcome.status !== 'timeout_cancelled')) return outcome;
    const entry = state.journal[link]!;
    try {
      if (task.netBlocked || task.riskBlocked) return outcome;
      await pause(task, FALLBACK_DELAY_MS);
      const prevFilled = entry.filledQty;
      const hadTimeoutNote = Boolean(entry.message?.includes('跟价超时'));
      const previous: OrderOutcome = { orderId: entry.orderId, status: entry.status, terminal: entry.terminal, filledQty: entry.filledQty, ...(entry.price ? { price: entry.price } : {}) };
      const confirmed = await reconcileOrder(client, { ...entry, link }, previous, false, orderHooks(link));
      // A read that failed proves nothing new: the order stays as it ended, and nothing more is sent.
      if (!confirmed.terminal) return { ...outcome, message: '兜底前未能再次读到原订单，未发 IOC 兜底' };
      const refreshedNote = hadTimeoutNote && confirmed.status === 'partial' && cmp(confirmed.filledQty, prevFilled) > 0
        ? timeoutCancelMessage(entry, confirmed, settings.orderTimeoutMs)
        : undefined;
      recordOrder(link, refreshedNote ? { ...confirmed, message: refreshedNote } : confirmed);
      const remaining = sub(leg.qty, confirmed.filledQty);
      if (cmp(remaining, '0') <= 0) return confirmed;
      const row = rowOf(leg.symbol);
      if (!row) return { ...confirmed, message: `合约 ${leg.symbol} 已不在最新行情里，未发 IOC 兜底` };
      if (cmp(remaining, row.minQty) < 0 || cmp(remaining, row.maxQty) > 0 || !isMultiple(sub(remaining, row.minQty), row.qtyStep)) return { ...confirmed, message: '剩余数量不符合交易所下单步长，未发 IOC 兜底' };
      checkStop(task);
      const iocLink = `tpo-ioc-${task.id}-${index}`;
      if (state.journal[iocLink]) throw new Error('IOC 订单编号已用过，只能核对不能重发');
      const created = now();
      state.journal[iocLink] = { taskId: task.id, symbol: leg.symbol, side: leg.side, qty: remaining, reduceOnly: false, tick: row.tick, status: 'unknown', terminal: false, filledQty: '0', orderId: '', createdAt: created, updatedAt: created, kind: 'ioc' };
      try { save(); }
      catch (error) { delete state.journal[iocLink]; throw error; }
      log(`期权任务 ${task.id}：${leg.symbol} 剩余 ${remaining}，尝试 IOC 兜底（先核对净价与风险限制）`);
      awaitingFirstSend.add(iocLink);
      const ioc = await iocOrder(client, { symbol: leg.symbol, side: leg.side, qty: remaining, link: iocLink, reduceOnly: false, tick: row.tick }, {
        checkStop: () => checkStop(task),
        checkPrice: price => reservePrice(task, iocLink, leg.symbol, price),
        transmitted: () => transmitted(iocLink), ...orderHooks(iocLink),
      }).finally(() => awaitingFirstSend.delete(iocLink));
      const filled = add(confirmed.filledQty, ioc.filledQty);
      const status: OrderStatus = !ioc.terminal ? 'unknown' : cmp(filled, leg.qty) === 0 ? 'filled' : isZero(filled) ? 'timeout_cancelled' : 'partial';
      return { orderId: confirmed.orderId, status, terminal: ioc.terminal, filledQty: filled, ...(ioc.message ? { message: `IOC 兜底：${ioc.message}` } : {}) };
    } catch (error) { return { ...outcome, message: `IOC 兜底中断：${describe(error)}` }; }
  }

  // ---- the BTC perpetual beside an M50 opening (hedge.ts) ---------------------------------------------------------
  async function perpContext(): Promise<{ instrument: PerpInstrument; held: string }> {
    const signal = AbortSignal.timeout(READ_MS);
    const [instrument, rows] = await Promise.all([client.perpInstrument(signal), client.perpPositions(signal)]);
    return { instrument: parsePerpInstrument(instrument), held: perpHeld(rows) };
  }

  async function readHedgeCapability(side: Side, sizeFn: (held: string, instrument: PerpInstrument) => HedgeSizing): Promise<{ sizing: HedgeSizing; held: string; price: string | null }> {
    try {
      const scopes = (await client.queryApi(AbortSignal.timeout(READ_MS))).permissions;
      const contract = typeof scopes === 'object' && scopes !== null ? (scopes as Record<string, unknown>).ContractTrade : undefined;
      if (!Array.isArray(contract) || !contract.includes('Order') || !contract.includes('Position')) conflict('hedge_permission', '期权密钥没有开启「合约交易 - 订单、持仓」，不能同时开 BTC 永续');
      const { instrument, held } = await perpContext();
      const sizing = sizeFn(held, instrument);
      const price = isZero(sizing.orderQty) ? null : hedgePrice(await client.underlying(AbortSignal.timeout(READ_MS)), side, instrument.tick);
      if (!isZero(sizing.orderQty) && price === null) conflict('hedge_unavailable', 'BTCUSDT 永续没有可用的对手价');
      return { sizing, held, price };
    } catch (error) {
      if (error instanceof ContractError) throw error;
      return conflict('hedge_unavailable', `BTC 永续的持仓或行情读取失败：${describe(error)}`);
    }
  }

  /** What the perpetual order would be if the option leg fills in full; refuses the plan when the key or the reads cannot support it. */
  async function planHedge(ratioPct: number, leg: PlanLeg): Promise<PlanHedge> {
    const side = hedgeSide(leg.optionType);
    const { sizing, held, price } = await readHedgeCapability(side, (currentHeld, instrument) => sizeHedge(leg.qty, ratioPct, side, currentHeld, instrument));
    return { ratioPct, symbol: HEDGE_SYMBOL, side, targetQty: sizing.targetQty, heldQty: held, orderQty: sizing.orderQty, referencePrice: price, notionalUsd: price === null ? null : Number(sizing.orderQty) * Number(price), note: sizing.note };
  }

  /** What the perpetual order would be for a custom combo's fixed target quantity if all option legs fill in full. */
  async function planFixedHedge(side: Side, fixedTargetQty: string, plannedOptionQty: string): Promise<PlanHedge> {
    const { sizing, held, price } = await readHedgeCapability(side, (currentHeld, instrument) => sizeFixedHedge(fixedTargetQty, plannedOptionQty, plannedOptionQty, side, currentHeld, instrument));
    return { fixedTargetQty: decimal(fixedTargetQty, 'positive'), plannedOptionQty, symbol: HEDGE_SYMBOL, side, targetQty: sizing.targetQty, heldQty: held, orderQty: sizing.orderQty, referencePrice: price, notionalUsd: price === null ? null : Number(sizing.orderQty) * Number(price), note: sizing.note };
  }

  function touchHedge(task: Task, patch: Partial<Hedge>): void { Object.assign(task.hedge!, patch, { updatedAt: now() }); save(); }

  function finishHedge(task: Task, patch: Partial<Hedge>): void {
    const hedge = task.hedge!;
    const previous = { ...hedge };
    try { touchHedge(task, patch); }
    catch (error) {
      for (const key of Object.keys(hedge) as (keyof Hedge)[]) {
        if (!(key in previous)) delete hedge[key];
      }
      Object.assign(hedge, previous);
      throw error;
    }
  }

  /**
   * After the option leg ended: the perpetual for the quantity that filled, less the same-direction position held now.
   * The intent is saved before the one IOC is sent; a refusal or a request that never left ends it, anything else is read
   * back and never sent again. A stop, an unconfirmed option order or an opposite position sends nothing.
   */
  async function runHedge(task: Task): Promise<void> {
    const hedge = task.hedge;
    if (!hedge || hedge.status !== 'pending') return;
    try {
      if (task.stopRequested || shutdown) { finishHedge(task, { status: 'skipped', message: '任务已停止，未下 BTC 永续单' }); return; }
      const entries = Object.values(state.journal).filter(entry => entry.taskId === task.id);
      if (entries.some(entry => !entry.terminal)) { finishHedge(task, { status: 'skipped', message: '期权订单状态未确认，未下 BTC 永续单，核对后请手动处理' }); return; }
      const optionQty = entries.reduce((sum, entry) => add(sum, entry.filledQty), '0');
      if (isZero(optionQty)) { finishHedge(task, { status: 'skipped', message: '期权没有成交，未下 BTC 永续单' }); return; }
      const { instrument, held } = await perpContext();
      const plannedOptionQty = hedge.plannedOptionQty ?? Object.values(task.legs).reduce((sum, leg) => add(sum, leg.qty), '0');
      const sizing = hedge.fixedTargetQty !== undefined
        ? sizeFixedHedge(hedge.fixedTargetQty, optionQty, plannedOptionQty, hedge.side, held, instrument)
        : sizeHedge(optionQty, hedge.ratioPct!, hedge.side, held, instrument);
      const read = { optionQty, targetQty: sizing.targetQty, heldQty: held };
      if (isZero(sizing.orderQty)) { finishHedge(task, { ...read, status: 'skipped', message: sizing.note }); return; }
      const ticker = await client.underlying(AbortSignal.timeout(READ_MS));
      const price = hedgePrice(ticker, hedge.side, instrument.tick);
      if (price === null) { finishHedge(task, { ...read, status: 'skipped', message: 'BTCUSDT 永续没有可用的对手价，未下单' }); return; }
      checkStop(task);
      if (checkL205Order) {
        // 已成交期权的减险对冲：保留同账户 BTCUSDT 标的 L205 冲突核对，绝不受开仓配额拒单（L084/L227）
        checkL205Order({
          venue: 'bybit',
          accountId: uid,
          symbol: hedge.symbol,
          action: 'close',
          notionalUsd: null,
          reserve: false,
        });
      }
      const sendAt = now();
      finishHedge(task, { ...read, orderQty: sizing.orderQty, price, status: 'sending', message: sizing.note, note: sizing.note, createdAt: sendAt, lastPossibleSendAt: sendAt, reconciliation: restoreHedgeEvidence(hedge) }); // Durable before it can exist.
      log(`期权任务 ${task.id}：期权成交 ${optionQty}，BTC 永续 ${hedge.side} ${sizing.orderQty}（目标 ${sizing.targetQty}，已持有 ${held}），IOC 限价 ${price}`);
      try {
        const answer = await client.perpCreate({ side: hedge.side, qty: sizing.orderQty, price, link: hedge.link }, AbortSignal.timeout(READ_MS), () => {
          checkStop(task);
          client.publicAt?.(ticker);
          const prevSendAt = hedge.lastPossibleSendAt;
          hedge.lastPossibleSendAt = now();
          try { save(); } // Synchronous with the transport guard, before fetch.
          catch (error) { hedge.lastPossibleSendAt = prevSendAt; throw error; }
        });
        const id = (answer.orderLinkId === undefined || answer.orderLinkId === hedge.link) && typeof answer.orderId === 'string' && answer.orderId.trim() ? answer.orderId : '';
        touchHedge(task, { status: 'unknown', orderId: id, ...(id || answer.orderLinkId === hedge.link ? { evidence: 'order' } : {}) });
      } catch (error) {
        if (definite(error)) { finishHedge(task, { status: 'not_sent', message: describe(error) }); return; }
        touchHedge(task, { status: 'unknown', message: `下单结果未知，正在向交易所核对：${describe(error)}` });
      }
      await settleHedge(task);
    } catch (error) {
      log(`期权任务 ${task.id} 的 BTC 永续步骤中断：${describe(error)}`);
      // Still pending: nothing was sent. Otherwise an order may exist and reconciliation keeps reading it.
      if (hedge.status === 'pending') try { finishHedge(task, { status: 'skipped', message: `未下 BTC 永续单：${describe(error)}` }); } catch (failure) { log(`期权任务 ${task.id} 的 BTC 永续状态无法保存：${describe(failure)}`); }
    }
  }

  /**
   * Reads the perpetual order back by its link. It settles as not sent only when no venue id was ever seen, the receive
   * window after the last possible send has long passed, five consecutive complete reads of the open list and the history
   * lack it, and the fills list read to its end is empty too; otherwise it stays unknown and blocks trading.
   */
  async function settleHedge(task: Task): Promise<void> {
    const hedge = task.hedge!;
    if (!hedgeOpen(hedge)) return;
    // Arm the journal before the I/O. Clearing the guard saves all observed evidence in the same SQLite transaction.
    const guardedRead = async <T>(read: () => Promise<T>): Promise<T> => {
      const journal = hedge.reconciliation!;
      if (journal.readGuard === 'interrupted') return read();
      touchHedge(task, { reconciliation: { ...journal, readGuard: 'reading' } });
      try { return await read(); }
      finally {
        const observed = hedge.reconciliation!;
        try { touchHedge(task, { reconciliation: { ...observed, readGuard: undefined } }); }
        catch (error) { hedge.reconciliation = observed; throw error; }
      }
    };
    const readOrder = (window?: PerpHistoryWindow) => guardedRead(async () => {
      let changed = false;
      const seenOrder = (_id: string, row: Row) => {
        const patch = observeHedgeOrder(hedge, row);
        if (patch) { Object.assign(hedge, patch); changed = true; }
      };
      const afterPage = () => { if (changed) { touchHedge(task, {}); changed = false; } };
      const order = await client.perpOrder(hedge.link, AbortSignal.timeout(READ_MS), seenOrder, afterPage, window);
      if (order) seenOrder('', order);
      return order;
    });
    const scanFills = (history?: { window: PerpHistoryWindow; rows: Row[] }) => guardedRead(async (): Promise<boolean> => {
      const journal = hedge.reconciliation!;
      const pending = () => (history ? hedge.reconciliation!.history : hedge.reconciliation)!.cursors;
      const fresh = new Map(history ? journal.history?.resume : undefined);
      const saveProgress = (updated: HedgeReconciliation) => {
        if (history) {
          // Persist a tail's rows and its validated edge together. A failed page can invalidate its raw
          // successor too. Keep every other validated page even when the shared deadline fires mid-request.
          const scan = updated.history!, pages = new Map(scan.pages);
          scan.resume = [...fresh].filter(([cursor, page]) => pages.get(cursor) === page.next);
        }
        touchHedge(task, { reconciliation: updated });
      };
      if (history) {
        const pages = journal.history?.pages?.filter(([cursor, next]) => fresh.get(cursor)?.next === next);
        saveProgress({ ...journal, history: { window: history.window, cursors: journal.history?.cursors, pages } });
      } else if (journal.coverage !== 'incomplete') touchHedge(task, { reconciliation: { ...journal, coverage: 'incomplete' } });
      const oldWork = !!pending()?.length;
      const visit = async (cursor: string, signal: AbortSignal): Promise<boolean> => {
        let rawNext = '', observed: Row[] | undefined;
        const page = (rows: Row[], next = '', unreadable = false) => {
          rawNext = next;
          observed = rows;
          const patch = observeHedgeExecutions(hedge, rows, next, unreadable, !!history);
          if (patch) touchHedge(task, patch);
        };
        const advanced = (current: string, next: string) => {
          if (history && observed) fresh.set(current, { rows: observed.map(hedgeHistoryRow), next });
          saveProgress(verifiedHedgePage(hedge.reconciliation!, current, next, !!history));
        };
        try {
          const rows = await client.perpExecutions(hedge.link, signal, page, { start: cursor, advanced }, history?.window);
          if (!observed) { page(rows); advanced(cursor, ''); }
          return true;
        } catch (error) {
          saveProgress(failedHedgePage(hedge.reconciliation!, cursor, rawNext, !!history));
          log(`BTC 永续订单 ${hedge.link} 成交页读取失败：${describe(error)}`);
          return false;
        }
      };
      // Always verify the current head. A bad head cannot take away the tail's own deadline or move its FIFO position.
      const headRead = await visit('', AbortSignal.timeout(READ_MS));
      const tried = new Set<string>(), signal = AbortSignal.timeout(READ_MS);
      let valid = headRead;
      while ((headRead || oldWork) && tried.size < MAX_PAGES - 1 && !signal.aborted) {
        const next = pending()?.find(cursor => !tried.has(cursor));
        if (!next) break;
        tried.add(next);
        if (!await visit(next, signal)) valid = false;
      }
      const current = hedge.reconciliation!;
      if (!valid || pending()?.length) throw new Error('永续成交仍有未核实的分页');
      if (history) {
        // Old branches constrain the journal, but only the refreshed head and its own chain can prove the total.
        let cursor = '';
        do {
          const page = fresh.get(cursor);
          if (!page) throw new Error('指定时段的逐笔分页缺失或重复');
          fresh.delete(cursor);
          history.rows.push(...page.rows);
          cursor = page.next;
        } while (cursor);
        touchHedge(task, { reconciliation: { ...current, history: undefined } });
        return !history.rows.length;
      }
      touchHedge(task, { reconciliation: { ...current, coverage: 'complete', cursors: undefined, pages: undefined, sawRows: undefined } });
      return !current.sawRows;
    });
    const withinHistory = () => hedge.createdAt !== null && now() >= hedge.createdAt && now() - hedge.createdAt <= MISSING_SETTLE_MAX_AGE_MS;
    // A restart during a read can have lost an observation. Past the normal history horizon the default listing
    // can no longer prove coverage either. Neither condition is an absence proof, even on repeated empty reads.
    const interrupted = hedge.reconciliation!.readGuard === 'interrupted';
    if (interrupted || !withinHistory() || hedge.reconciliation!.history) {
      try {
        if (hedge.evidence === 'conflict') throw new Error('原单身份或历史成交已存在冲突');
        const created = hedge.createdAt, at = now();
        if (!created || !Number.isSafeInteger(created) || created > at) throw new Error('缺少可信的原单发送时间');
        await verifyReviewAccount();
        // Old cursors belong to the original (unbounded) listing only. Never mix them into a dated scan.
        if (hedge.reconciliation!.cursors?.length || hedge.reconciliation!.pages?.length) await scanFills();
        const from = created - 600_000, latest = Math.min(at, created + 86_400_000);
        const window = hedge.reconciliation!.history?.window ?? { startTime: String(from), endTime: String(latest) };
        const until = Number(window.endTime);
        if (window.startTime !== String(from) || !Number.isSafeInteger(until) || until < created || until > latest) {
          throw new Error('待核分页的历史时间范围与原单不符');
        }
        const before = await readOrder(window);
        const rows: Row[] = [];
        await scanFills({ window, rows });
        if (!before) throw new Error('指定时段没有找到原关联号的历史委托');
        const after = await readOrder(window);
        if (!after) throw new Error('逐笔读取后未再找到原单的历史终态');
        const outcome = verifyHedgeHistory(hedge, before, after, rows, window);
        let position: string | null = null;
        if (interrupted) {
          const positions = await client.perpPositions(AbortSignal.timeout(READ_MS));
          if (positions.length !== 1 || hedge.heldQty === null) throw new Error('缺少原单发送前或复核后的 BTC 永续持仓');
          position = perpHeld(positions);
          const expected = (hedge.side === 'Buy' ? add : sub)(hedge.heldQty, outcome.filledQty);
          if (cmp(position, expected)) throw new Error('BTC 永续持仓与发送前持仓及原单成交未对齐');
        }
        if (shutdown || state.tasks[task.id] !== task || task.hedge !== hedge || !hedgeOpen(hedge)) throw new Error('任务已变化或服务正在停止');
        const rebuilt = { source: interrupted ? 'interrupted' as const : 'history' as const, at: now(), from, until, count: rows.length, position };
        finishHedge(task, { status: outcome.status, filledQty: outcome.filledQty, orderId: outcome.orderId, avgPrice: outcome.avgPrice,
          message: hedge.note ?? null, reconciliation: { ...hedge.reconciliation!, coverage: 'complete', readGuard: undefined, rebuilt } });
        log(`期权任务 ${task.id} 按原单与 ${rows.length} 笔历史成交核清：${hedgeText(hedge)}`);
      } catch (error) {
        const message = `BTC 永续${interrupted ? '上次读取中断' : '超出默认历史核对期'}，${describe(error)}。请按原号核对后重新复核`;
        if (hedge.message !== message) touchHedge(task, { message });
      }
      return;
    }
    const settle = (order: Row, checkedFills: boolean) => {
      const outcome = perpOutcome(order, hedge);
      if (!outcome.terminal || (outcome.status !== 'filled' && !(checkedFills && withinHistory()))) return false;
      finishHedge(task, { status: outcome.status, filledQty: outcome.filledQty, orderId: outcome.orderId, avgPrice: outcome.avgPrice, message: hedge.note ?? null });
      log(`期权任务 ${task.id}：${hedgeText(hedge)}`);
      return true;
    };

    // A lookup started inside the receive/settlement window cannot prove absence, even if its response arrives later.
    const pastWindow = () => hedge.lastPossibleSendAt !== null && now() - hedge.lastPossibleSendAt >= missingSettleMs;
    let missing = true, partialCandidate = false;
    for (let attempt = 0; attempt < RECONCILE_CHECKS; attempt++) {
      if (!pastWindow()) missing = false;
      try {
        const order = await readOrder();
        if (!pastWindow()) missing = false;
        if (order !== null) {
          missing = false;
          partialCandidate = isHedgeTerminal(order) && order.orderStatus !== 'Filled';
          if (settle(order, false)) return;
        }
      } catch (error) { missing = false; log(`BTC 永续订单 ${hedge.link} 核对失败：${describe(error)}`); }
      if (partialCandidate || hedge.evidence === 'conflict') break;
      if (attempt + 1 < RECONCILE_CHECKS) await sleep(RECONCILE_INTERVAL_MS);
    }
    if (hedge.evidence !== 'conflict') {
      try {
        if (!pastWindow()) missing = false;
        const empty = await scanFills();
        if (partialCandidate) {
          // A new page can raise the floor or complete an execution. Verify a fresh order after the last page.
          const order = await readOrder();
          if (order !== null && settle(order, true)) return;
        } else if (missing && empty && hedge.reconciliation!.readGuard !== 'interrupted' && !hedge.evidence && !hedge.orderId && isZero(hedge.filledQty) && withinHistory()
          && pastWindow()) {
          finishHedge(task, { status: 'not_sent', message: '下单应答丢失，交易所查无委托及成交，按未下单结算' });
          log(`BTC 永续订单 ${hedge.link} 超过接收时限且查无委托及成交，按未下单结算`);
          return;
        }
      } catch (error) { log(`BTC 永续订单 ${hedge.link} 成交核对失败：${describe(error)}`); }
    }
    const note = hedge.reconciliation!.readGuard === 'interrupted' ? 'BTC 永续上次读取中断，已见证据可能未落盘，请到交易所人工核对'
      : hedge.evidence === 'conflict' ? 'BTC 永续委托身份或成交数量存在冲突，请到交易所人工核对'
      : hedge.evidence === 'unquantified' ? 'BTC 永续单有成交记录，成交量尚未核实，请到交易所人工核对'
      : hedge.evidence === 'execution' ? 'BTC 永续单有成交记录，尚未取得一致的委托终态，须到交易所人工核对' : 'BTC 永续单状态未知，已禁止自动重试，对账循环会继续核对';
    if (hedge.message !== note) touchHedge(task, { message: note });
  }

  /** A closing leaves the perpetual alone: say so once when the opening it closes had bought or sold one. */
  function heldHedgeNote(task: Task): string {
    const opening = task.type === 'close' && task.openingGroup ? state.tasks[task.openingGroup] : undefined;
    const hedge = opening?.hedge;
    return hedge && !isZero(hedge.filledQty) ? `；开仓时${hedge.side === 'Buy' ? '买入' : '卖出'}的 ${hedge.filledQty} BTC 永续不会自动平仓，请手动处理` : '';
  }

  async function runTask(id: string): Promise<void> {
    const task = state.tasks[id]!;
    let error: string | null = null, done = false;
    let sampler: Promise<void> | null = null;
    try {
      try {
        checkStop(task);
        Object.assign(task, { status: 'running', startedAt: now() });
        save();
        if (task.scheduled && !inOpenWindow()) throw new Error('定时开仓窗口在下单前已结束，未下单');
        freshSnapshot();
        const legs = Object.values(task.legs);
        sampler = (async () => {
          while (!done) {
            await new Promise<void>(resolve => { const timer = setTimeout(resolve, sampleMs); timer.unref?.(); });
            if (done) break;
            try { await loadExecutions(linksOf(task)); } catch (failure) { log(`期权成交明细刷新失败：${describe(failure)}`); }
          }
        })();
        // Buys before sells: an opening's wings fill before its short legs go out, a closing buys its shorts back before
        // selling the wings, so a stop, a limit or a timeout can never leave a short leg without its wing. A sell goes
        // out only when every buy filled in full; a short strangle (sells only) or its closing (buys only) is one round.
        const indexed = legs.map((leg, index) => ({ leg, link: task.links[index]!, index }));
        const round = (side: 'Buy' | 'Sell') => Promise.allSettled(indexed.filter(item => item.leg.side === side).map(item => task.execution === 'taker' ? takerLeg(task, item.leg, item.link) : legWithFallback(task, item.leg, item.link, item.index)));
        const results = await round('Buy');
        const errors: string[] = [];
        if (results.every(result => result.status === 'fulfilled' && result.value.status === 'filled')) results.push(...await round('Sell'));
        else if (indexed.some(item => item.leg.side === 'Sell')) errors.push('买入腿未全部成交，卖出腿未下单（避免留下无保护的卖出）');
        errors.unshift(...results.flatMap(result => result.status === 'rejected' ? [describe(result.reason)] : result.value.message && result.value.status !== 'filled' ? [result.value.message] : []));
        if (errors.length) error = [...new Set(errors)].join('；');
        try { await loadExecutions(linksOf(task)); } catch (failure) { log(`期权成交明细刷新失败：${describe(failure)}`); }
        await runHedge(task);
      } catch (failure) {
        error = describe(failure);
        log(`期权任务 ${id}：${error}`);
      } finally {
        done = true;
        if (sampler) await sampler;
        finishTask(id, error);
      }
    } catch (failure) {
      Object.assign(task, { status: 'recovery_needed', error: describe(failure) });
      log(`期权任务 ${id} 的结束状态无法保存：${describe(failure)}`);
    } finally { wakers.delete(id); }
  }

  function finishTask(id: string, error: string | null = null): void {
    const task = state.tasks[id]!;
    const prevTask = { status: task.status, finishedAt: task.finishedAt, error: task.error };
    const prevHedge = task.hedge ? { ...task.hedge } : null;
    const prevTrackedGroups: Record<string, Record<string, string>> = Object.fromEntries(
      Object.entries(state.trackedGroups).map(([groupId, sizes]) => [groupId, { ...sizes }]),
    );
    const prevTracked = { groupId: state.tracked.groupId, sizes: { ...state.tracked.sizes } };
    const openingId = task.type === 'close' ? task.openingGroup : null;
    const opening = openingId ? state.tasks[openingId] : undefined;
    const prevOpening = opening
      ? { strategyStatus: opening.strategyStatus, closedAt: opening.closedAt, closeReason: opening.closeReason }
      : null;
    const prevPmBaseline = state.pmBaseline;
    const entries = Object.values(state.journal).filter(entry => entry.taskId === id);
    if (entries.some(entry => !entry.terminal) || (task.hedge && hedgeOpen(task.hedge))) task.status = 'recovery_needed';
    else {
      if (task.hedge?.status === 'pending') Object.assign(task.hedge, { status: 'skipped', message: '任务在下永续单之前结束，未下 BTC 永续单', updatedAt: now() });
      const filled = Object.fromEntries(Object.keys(task.legs).map(symbol => [symbol, entries.filter(entry => entry.symbol === symbol).reduce((sum, entry) => add(sum, entry.filledQty), '0')]));
      const complete = Object.entries(task.legs).every(([symbol, leg]) => cmp(filled[symbol]!, leg.qty) === 0);
      task.status = complete ? 'completed' : Object.values(filled).some(value => !isZero(value)) ? 'partial' : task.stopRequested ? 'stopped' : 'failed';
      task.finishedAt = now();
      if (complete && task.type === 'close') {
        const groupEmpty = openingId
          ? !state.trackedGroups[openingId] || !Object.keys(state.trackedGroups[openingId]!).length
          : !hasAnyTracked();
        if (groupEmpty) {
          if (openingId) {
            delete state.trackedGroups[openingId];
            if (opening) Object.assign(opening, { strategyStatus: 'closed', closedAt: now(), closeReason: 'close_task_completed' });
          }
          syncTrackedProjection();
          if (!hasAnyTracked()) state.pmBaseline = null;
        }
      } else if (task.type === 'open' && (task.status === 'failed' || task.status === 'stopped') && !hasAnyTracked()) {
        state.pmBaseline = null;
      }
    }
    if (error) task.error = error;
    try {
      save();
    } catch (saveError) {
      Object.assign(task, prevTask);
      if (task.hedge && prevHedge) {
        for (const key of Object.keys(task.hedge) as (keyof Hedge)[]) {
          if (!(key in prevHedge)) delete task.hedge[key];
        }
        Object.assign(task.hedge, prevHedge);
      }
      state.trackedGroups = prevTrackedGroups;
      state.tracked = prevTracked;
      if (opening && prevOpening) Object.assign(opening, prevOpening);
      state.pmBaseline = prevPmBaseline;
      throw saveError;
    }
    announce(task);
    if (!isActive(task.status)) {
      releaseTaskL205Quota(id);
      try { onTaskFinished?.(task); } catch (failure) { log(`期权任务结束回调失败：${describe(failure)}`); }
    }
  }

  /** One Feishu message per task and status: accepted, needs a human, and each end state. */
  function announce(task: Task): void {
    const tag = task.status;
    if (task.notified.includes(tag) || !['accepted', 'recovery_needed', 'completed', 'partial', 'stopped', 'failed'].includes(tag)) return;
    const what = `期权${task.scheduled ? '定时' : ''}${OPERATION_NAMES[task.type]}任务 ${task.id}`;
    const text = tag === 'accepted' ? `${what} 已确认：${Object.keys(task.legs).join('、')}`
      : tag === 'recovery_needed' ? `${what} 有订单状态未确认，已停止自动重试，对账循环会继续核对；请到交易所核对订单`
      : `${what} 结束：${STATUS_NAMES[tag]}${task.error ? `（${task.error}）` : ''}${task.hedge ? `；${hedgeText(task.hedge)}` : ''}${heldHedgeNote(task)}`;
    try { notify(text); task.notified.push(tag); save(); } catch (error) { log(`期权飞书通知未能写入：${describe(error)}`); }
  }

  async function readPmBaseline(context: string): Promise<PmBaseline | null> {
    try {
      const signal = AbortSignal.timeout(READ_MS);
      const account = await client.accountInfo(signal);
      if (account.marginMode !== 'PORTFOLIO_MARGIN') return null;
      return { ...pmMetrics(await client.portfolioMargin(signal)), capturedAt: now(), context };
    } catch (error) { log(`开仓前组合保证金基线读取失败：${describe(error)}`); return state.pmBaseline; }
  }

  // Quantities come from the complete SQLite ledger, including fills outside the recent-100 view.
  function matchesJournal(record: Pick<ExecutionRecord, 'symbol' | 'side' | 'orderId'>, entry: JournalEntry) {
    return record.symbol === entry.symbol && record.side === entry.side && (!entry.orderId || !record.orderId || entry.orderId === record.orderId);
  }
  function archivedByOrder() {
    if (archivedQuantities) return archivedQuantities;
    const totals = new Map<string, ArchivedFills>();
    for (const record of ledger.values()) {
      const entry = state.journal[record.orderLinkId];
      if (!entry || (record.execType !== 'Trade' && record.execType !== 'BlockTrade')) continue;
      const proof = totals.get(record.orderLinkId) ?? { qty: 0n, orderId: '', conflict: false };
      totals.set(record.orderLinkId, proof);
      if (!matchesJournal(record, entry) || !Number.isFinite(record.execQty) || record.execQty <= 0) { proof.conflict = true; continue; }
      if (record.orderId && proof.orderId && record.orderId !== proof.orderId) proof.conflict = true;
      proof.orderId ||= record.orderId;
      proof.qty += exact(record.execQty);
    }
    return archivedQuantities = totals;
  }

  function rememberIncompleteExecution(link: string, entry: JournalEntry, row: Row): void {
    if (entry.terminal || entry.kind === 'rfq' || (row.orderLinkId !== link && (!entry.orderId || row.orderId !== entry.orderId))
      || (row.execType && row.execType !== 'Trade' && row.execType !== 'BlockTrade')) return;
    // A matching link is already evidence, even if a fee, the id or other fields are missing. Without a stable
    // execution id the row cannot safely be matched by quantity alone and needs manual reconciliation.
    const execId = typeof row.execId === 'string' ? row.execId : '';
    const qty = Number(row.execQty), execQty = Number.isFinite(qty) && qty > 0 ? qty : null;
    const pending = entry.incompleteExecutions ??= [];
    if (!pending.some(fill => fill.execId === execId && fill.execQty === execQty)) {
      pending.push({ execId, execQty });
      entry.orderSeen = true;
      save();
    }
    if (typeof row.orderId === 'string' && row.orderId) orderSeen(link, row.orderId);
  }

  function archiveExecutionPage(link: string, entry: JournalEntry, rows: Row[]): void {
    const records = new Map<string, ExecutionRecord>();
    let issue: unknown;
    for (const row of rows) {
      try {
        if (entry.kind !== 'rfq' && !entry.terminal && row.orderLinkId === link) orderSeen(link, '');
        const parsed = parseExecution(row);
        if (entry.kind === 'rfq' ? parsed.orderId !== entry.orderId : parsed.orderLinkId !== link) throw new Error('按委托查询的成交缺少对应关联号或订单号');
        if (entry.kind !== 'rfq' && !entry.terminal && parsed.symbol === entry.symbol && parsed.side === entry.side
          && (parsed.execType === 'Trade' || parsed.execType === 'BlockTrade')) orderSeen(link, parsed.orderId);
        if (!matchesJournal(parsed, entry)) throw new Error('成交合约、方向或订单号与委托不一致');
        const record = entry.kind === 'rfq' ? { ...parsed, orderLinkId: link } : parsed;
        const prior = records.get(record.execId) ?? ledger.get(record.execId);
        const priorEntry = prior && state.journal[prior.orderLinkId];
        if (prior && priorEntry && matchesJournal(prior, priorEntry) && (prior.execType === 'Trade' || prior.execType === 'BlockTrade')
          && (prior.orderLinkId !== link || prior.execQty !== record.execQty || (record.execType !== 'Trade' && record.execType !== 'BlockTrade'))) {
          // Retain an identified fill if another page or sampler returns a different order or quantity for the same id.
          for (const owner of [priorEntry, entry]) if (!owner.terminal && !owner.conflictingExecutionId) { owner.conflictingExecutionId = record.execId; save(); }
          throw new Error('同一成交编号对应的委托或成交数量有冲突');
        }
        const task = state.tasks[entry.taskId];
        const reduceOnly = task?.type === 'close' || record.orderLinkId.startsWith('tpo-close-');
        const baseline = reduceOnly ? undefined : task?.legs[record.symbol];
        const chainPrice = baseline?.chainPrice ?? null;
        const chainPriceDiff = chainPrice !== null && baseline ? (baseline.side === 'Sell' ? 1 : -1) * (record.execPrice - chainPrice) * record.execQty : null;
        records.set(record.execId, { ...record, reduceOnly, taskId: task?.id ?? null, openingGroup: task?.openingGroup ?? null, chainPrice, chainPriceDiff });
      } catch (error) {
        issue = error;
        try { rememberIncompleteExecution(link, entry, row); } catch (failure) { issue = failure; }
      }
    }
    const changed = [...records.values()].filter(record => sortedJson(ledger.get(record.execId)) !== sortedJson(record));
    if (changed.length) {
      try { store.saveExecutions(changed); }
      catch (error) {
        for (const record of changed) rememberIncompleteExecution(link, entry, { ...record });
        throw error;
      }
      performanceRevision++;
      for (const record of changed) {
        const prior = ledger.get(record.execId);
        if (prior) fillsByLink.get(prior.orderLinkId)?.delete(prior);
        ledger.set(record.execId, record);
        indexFill(record);
      }
      archivedQuantities = null;
    }
    if (records.size) {
      const merged = new Map(state.executions.map(item => [item.execId, item]));
      for (const record of records.values()) merged.set(record.execId, record);
      const next = [...merged.values()].sort((a, b) => b.execTime - a.execTime).slice(0, EXECUTIONS_KEPT);
      if (sortedJson(next) !== sortedJson(state.executions)) { state.executions = next; save(); }
    }
    if (issue) throw issue;
  }

  /** Shared through persistence. True means the unfiltered, fully paginated response actually contained zero rows. */
  function readExecutions(link: string, entry: JournalEntry): Promise<boolean> {
    const active = executionReads.get(link);
    if (active) return active;
    const signal = AbortSignal.timeout(READ_MS);
    const read = (async () => {
      let paged = false;
      const rows = entry.kind === 'rfq' ? await client.executionsByOrder(entry.orderId, signal) : await client.executions(link, signal, page => {
        paged = true;
        archiveExecutionPage(link, entry, page);
      });
      if (!paged) archiveExecutionPage(link, entry, rows);
      return rows.length === 0;
    })().finally(() => executionReads.delete(link));
    executionReads.set(link, read);
    return read;
  }

  /** Reads active orders and terminal orders with missing fills into the ledger. */
  async function loadExecutions(links: readonly string[]): Promise<number> {
    const archived = archivedByOrder();
    const requests = [...new Set(links)].flatMap(link => {
      const entry = state.journal[link];
      if (!entry || awaitingFirstSend.has(link) || confirmingTerminal.has(link) || (entry.terminal && exact(entry.filledQty) === (archived.get(link)?.qty ?? 0n))) return [];
      if (entry.kind === 'rfq' && !entry.orderId) return [];
      return [readExecutions(link, entry)];
    });
    const failures = (await Promise.allSettled(requests)).filter(result => result.status === 'rejected');
    for (const failure of failures) log(`部分期权成交明细读取失败，保留已有记录：${describe(failure.reason)}`);
    return failures.length;
  }

  // ---- 收益 (G2b) ------------------------------------------------------------------------------------------------
  const freshPositions = (at: number) => positions !== null && at >= positions.at && at - positions.at <= POSITIONS_FRESH_MS ? positions.rows : null;
  function performanceInput(at: number): PerformanceInput {
    const fresh = freshPositions(at);
    const executions = [...ledger.values()].filter(row => !state.journal[row.orderLinkId] || matchesJournal(row, state.journal[row.orderLinkId]!));
    return { groups: state.tasks, executions, journal: state.journal, positions: fresh, samples, sampleSeconds: PERFORMANCE_SAMPLE_MS / 1000 };
  }

  /**
   * Every 15 s: reads again the fills of finished orders the ledger lacks (a restart or a recovery ended them without a
   * read), then records one mark-to-market sample a minute for each valued holding before its expiry. A failed read or
   * an unvalued holding records nothing; the chart shows the gap.
   */
  async function performanceTick(): Promise<void> {
    if (shutdown) return;
    const errors: string[] = [];
    try {
      const archived = archivedByOrder();
      const at = now();
      const orders = Object.entries(state.journal);
      const recovering = orders.filter(([, entry]) => !entry.terminal && !workers.has(entry.taskId)).map(([link]) => link);
      const missing = orders
        .filter(([link, entry]) => entry.terminal && at - entry.createdAt <= BACKFILL_WINDOW_MS && at - (backfillAt.get(link) ?? -Infinity) >= BACKFILL_RETRY_MS && exact(entry.filledQty) > (archived.get(link)?.qty ?? 0n))
        .sort(([, a], [, b]) => b.createdAt - a.createdAt).slice(0, BACKFILL_PER_ROUND).map(([link]) => link);
      for (const link of missing) backfillAt.set(link, at);
      if ((recovering.length || missing.length) && await loadExecutions([...recovering, ...missing])) errors.push('部分订单的成交明细补读失败，下次再读');
    } catch (error) { errors.push(`成交明细补读失败：${describe(error)}`); }
    try {
      const at = now();
      // Status, value and expiry do not depend on the samples, so this build skips them; its cost stays flat as they grow.
      let archivedThisTick = false;
      for (const row of buildPerformance({ ...performanceInput(at), samples: new Map() }).groups) {
        const groupExpiry = row.maxExpiry ?? row.expiry;
        if (!archivedThisTick && row.status === 'closed' && groupExpiry !== null && row.closedAt !== null
          && Math.max(groupExpiry, row.closedAt) < at - archiveAgeMs && !archiveChecked.has(row.id)) {
          const history = samples.get(row.id);
          if (history && history.length > GROUP_POINTS && history[0].archiveGap === undefined) {
            const retained = thinPoints(history, GROUP_POINTS, SAMPLE_GAP_MS, point => Number(point.pnl))
              .map((point, index) => ({ time: point.time, pnl: point.pnl, archiveGap: index === 0 || point.gapBefore === true }));
            store.archiveSamples(row.id, retained);
            samples.set(row.id, retained);
            performanceRevision++;
            archivedThisTick = true;
          }
          archiveChecked.add(row.id);
        }
        if (row.status !== 'open' || row.markToMarketPnl === null || groupExpiry === null || at >= groupExpiry) continue;
        const history = samples.get(row.id) ?? [];
        const last = history.at(-1);
        if (last && at - last.time < PERFORMANCE_SAMPLE_MS) continue;
        const sample: Sample = { time: at, pnl: amountText(exact(row.markToMarketPnl)) };
        store.addSample(row.id, sample);
        performanceRevision++;
        history.push(sample);
        samples.set(row.id, history);
      }
    } catch (error) { errors.push(`持仓盈亏采样失败，保留已有采样：${describe(error)}`); }
    const message = errors.length ? errors.join('；') : null;
    if (message && message !== performanceError) log(`期权收益：${message}`);
    performanceError = message;
  }

  // ---- reconciliation --------------------------------------------------------------------------------------------
  async function confirmTerminal(link: string, entry: JournalEntry, outcome: OrderOutcome): Promise<void> {
    // A full order has no remainder. A late fill during the fallback delay can contradict a prior terminal receipt.
    if (cmp(outcome.filledQty, entry.qty) === 0 && !entry.incompleteExecutions) { recordOrder(link, outcome); return; }
    if (entry.terminal) saveOrderOutcome(link, entry, { orderId: entry.orderId, status: 'unknown', terminal: false, filledQty: entry.filledQty });
    recordOrder(link, outcome, true);
    confirmingTerminal.add(link);
    try {
      const pending = executionReads.get(link);
      if (pending) {
        // A sampler can have captured the pre-cancel book. Drain it, then use the next bounded order poll and
        // a new execution read. A live worker must stay interruptible and retries while the sampler drains.
        if (!workers.has(entry.taskId)) await pending;
        throw new Error('需在先前的成交采样结束后重新核对委托终态与逐笔');
      }
      await readExecutions(link, entry);
      if (exact(outcome.filledQty) !== (archivedByOrder().get(link)?.qty ?? 0n)) throw new Error('委托终态与逐笔成交量未对齐');
      recordOrder(link, outcome);
    } finally { confirmingTerminal.delete(link); }
  }

  function canSettleMissing(link: string, entry: JournalEntry): boolean {
    const at = now(), age = at - entry.createdAt, sinceSend = at - (entry.lastPossibleSendAt ?? entry.createdAt);
    return state.journal[link] === entry && !entry.terminal && !entry.orderId && !entry.orderSeen && !entry.conflictingOrderId && !entry.conflictingExecutionId && !entry.incompleteExecutions && isZero(entry.filledQty)
      && age >= 0 && age <= MISSING_SETTLE_MAX_AGE_MS && sinceSend >= missingSettleMs && !archivedByOrder().has(link);
  }

  async function settleMissing(link: string, entry: JournalEntry): Promise<OrderOutcome | null> {
    if (!canSettleMissing(link, entry)) return null;
    // A sampler that began before the last order lookup may still be archiving evidence. Then start a fresh final read.
    const pending = executionReads.get(link);
    if (pending) { await pending; if (!canSettleMissing(link, entry)) return null; }
    if (!await readExecutions(link, entry) || executionReads.has(link) || !canSettleMissing(link, entry)) return null;
    const outcome: OrderOutcome = { orderId: '', status: 'not_submitted', terminal: true, filledQty: '0', message: '下单应答丢失，交易所查无委托及成交，按未下单结算' };
    recordOrder(link, outcome); // No await between checking the journal, ledger and time and committing the decision.
    log(`期权订单 ${link} 超过接收时限且查无委托及成交，按未下单结算`);
    return outcome;
  }

  async function verifyReviewAccount() {
    const { userID } = await client.queryApi(AbortSignal.timeout(READ_MS));
    if ((typeof userID !== 'string' && !Number.isSafeInteger(userID)) || String(userID) !== uid || state.uid !== uid) {
      throw new Error('无法确认当前凭据仍属于原期权账户');
    }
  }

  /** Explicit, account-scoped read of one original order. Never call reconcileOnce here: it can cancel other orders. */
  async function reviewEvidence(kind: 'hedge' | 'rfq', id: string, link: string, editor: DomainRequestEditor) {
    return locked(async () => {
      const task = state.tasks[id], rfq = state.rfq;
      if (shutdown || (kind === 'hedge'
        ? !task?.hedge || task.hedge.link !== link || link !== `tph-${task.id}` || !hedgeOpen(task.hedge)
          || workers.has(id) || !['recovering', 'recovery_needed'].includes(task.status)
        : !rfq || rfq.rfqId !== id || rfq.linkId !== link || !rfq.selectedQuoteId || rfqFinished(rfq) || rfqTicking)) {
        return conflict('review_changed', '待核原单已变化、已结束或正在复核，请刷新后查看');
      }
      const ref = { kind: 'options-review', id: link };
      const record = (settled: boolean, message: string) => {
        const result = { kind, id, link, settled, message, at: now() };
        editor.record(ref, result, result.at);
        return result;
      };
      record(false, '复核已受理，请刷新查看最新结果');
      log(`期权人工复核 ${link} 开始，只读取原单`);
      try {
        await verifyReviewAccount();
        if (shutdown) throw new Error('服务正在停止');
        if (kind === 'hedge') {
          await settleHedge(task!);
          const hedge = task!.hedge!;
          if (hedgeOpen(hedge)) return record(false, hedge.message ?? '永续原单终态与逐笔尚未核齐');
          finishTask(id);
          return record(true, hedgeText(hedge));
        }
        if (state.rfq !== rfq || rfqTicking || rfqFinished(rfq)) return record(false, '询价状态已变化，请刷新查看最新结果');
        await rfqTick();
        if (unsavedRfq || state.rfq !== rfq || !rfqFinished(rfq)) {
          return record(false, rfqReadError ?? '原询价的历史终态及各腿成交尚未核齐');
        }
        return record(true, rfq!.error ?? `原询价已核对：${RFQ_STATUS_NAMES[rfq!.status]}`);
      } catch (error) {
        return record(false, `原单复核未完成：${describe(error)}`);
      }
    });
  }

  /** Unfinished orders are cancelled and read back; recovered tasks end; positions sync and closed legs retire. */
  async function reconcileOnce(): Promise<void> {
    await locked(async () => {
      const errors: string[] = [];
      try {
        const pending = Object.entries(state.journal).filter(([, entry]) => !entry.terminal);
        const results = await Promise.allSettled(pending.map(async ([link, entry]) => {
          const previous: OrderOutcome = { orderId: entry.orderId, status: entry.status, terminal: entry.terminal, filledQty: entry.filledQty, ...(entry.price ? { price: entry.price } : {}) };
          const outcome = await reconcileOrder(client, { ...entry, link }, previous, true, {
            ...orderHooks(link),
            settleMissing: canSettleMissing(link, entry) ? () => settleMissing(link, entry) : undefined,
          });
          recordOrder(link, outcome);
        }));
        for (const result of results) if (result.status === 'rejected') errors.push(describe(result.reason));
        for (const task of Object.values(state.tasks)) if (task.hedge && hedgeOpen(task.hedge) && !workers.has(task.id)) {
          try { await settleHedge(task); } catch (error) { errors.push(describe(error)); }
          if (hedgeOpen(task.hedge)) errors.push('BTC 永续单状态仍未确认，交易前请到交易所核对');
        }
        for (const task of Object.values(state.tasks)) if ((task.status === 'recovering' || task.status === 'recovery_needed') && !workers.has(task.id)) {
          try { finishTask(task.id); } catch (error) { errors.push(describe(error)); }
        }
        if (Object.values(state.journal).some(entry => !entry.terminal)) throw new Error('仍有未确认的期权订单，交易前请到交易所核对');
      } catch (error) { errors.push(describe(error)); }
      try { await syncPositions(); } catch (error) { errors.push(describe(error)); }
      if (positionsError) errors.push(positionsError);
      reconciliation = { error: errors.length ? [...new Set(errors)].join('；') : null, lastSuccessAt: errors.length ? reconciliation.lastSuccessAt : now() };
    });
  }

  // ---- Friday auto-open -------------------------------------------------------------------------------------------
  /**
   * The workbench's scheduler: inside the Friday window, once per ISO week, a plan with the configured quantity and
   * structure and its default net limit is confirmed under request id scheduled-<week>. A refusal (a task or order still
   * open, a tracked strategy, a stale market, a limit) is tried again on the next tick while the window lasts; a week
   * whose window passed without an admitted opening sends one Feishu message.
   */
  async function autoOpenTick(): Promise<void> {
    if (pendingScheduleStop) {
      try { persistScheduleStop(); }
      catch (error) { log(`期权定时开仓关闭状态待保存：${describe(error)}`); }
    }
    // M50 is opened by hand on its daily signal: the Friday scheduler neither opens nor reminds.
    if (settings.strategyMode === 'trend_m50') return;
    const at = now(), week = isoWeek(at), schedule = state.schedule;
    if (autoOpenEnabled() && !shutdown && inOpenWindow(at) && schedule.lastOpenWeek !== week) {
      const revision = scheduleRevision;
      try {
        const plan = await createPlan({ operation: 'open' });
        if (revision !== scheduleRevision || shutdown) return;
        await startTask({ planId: plan.planId, requestId: `scheduled-${week}`, confirmLive: true }, { scheduled: true, revision });
        log(`期权定时开仓已确认（${week}）`);
      } catch (error) {
        if (revision !== scheduleRevision || shutdown) return;
        const message = describe(error);
        if (schedule.attemptWeek !== week || schedule.lastError !== message) log(`期权定时开仓未执行（${week}）：${message}`);
        Object.assign(schedule, { attemptWeek: week, lastError: message, lastAttemptAt: now() });
        save();
      }
      return;
    }
    // Once per missed week, whether or not a check ran in the window (the service down, a window shorter than a tick);
    // not for a week whose window had passed before the page turned it on.
    const last = lastWindow(at), missed = isoWeek(last.start);
    if (autoOpenEnabled() && at >= last.end && schedule.lastOpenWeek !== missed && schedule.notifiedWeek !== missed && ((schedule.enabledAt ?? -Infinity) <= last.start || schedule.attemptWeek === missed)) {
      try {
        notify(`期权定时开仓未执行（${missed}）：${schedule.attemptWeek === missed ? schedule.lastError ?? '原因未知' : '窗口内没有执行检查（服务没在运行，或窗口短于 5 秒的检查间隔）'}`);
        schedule.notifiedWeek = missed;
        save();
      } catch (error) { log(`期权飞书通知未能写入：${describe(error)}`); }
    }
  }

  function persistScheduleStop(record?: () => void): void {
    // Persist the stop separately before updating the main document. On restart this wins over its old enabled value.
    let protectedStop = false;
    try { store.markScheduleStopped(); protectedStop = true; }
    catch (error) { log(`期权定时开仓停发标记无法保存：${describe(error)}`); }
    try {
      saveNativeState(record, write => {
        if (protectedStop) save(() => { store.clearScheduleStop(); write?.(); });
        else save(write);
      });
      pendingScheduleStop = false;
    } catch (error) {
      if (protectedStop) {
        try { record?.(); }
        catch (cause) { log(`期权定时开仓停发回执无法保存：${describe(cause)}`); }
      }
      throw error;
    }
  }

  /** The page's switch; it outlives restarts and overrides config.json until changed again. */
  function setAutoOpen(enabled: boolean, editor?: DomainRequestEditor) {
    if (autoOpenEnabled() !== enabled) scheduleRevision++;
    const previous = { enabled: state.schedule.enabled, enabledAt: state.schedule.enabledAt };
    state.schedule.enabled = enabled;
    state.schedule.enabledAt = enabled ? now() : null;
    const record = editor && (() => editor.record({ kind: 'options-schedule', id: 'auto-open' }, scheduleView(), now()));
    if (enabled) {
      try {
        save(() => { store.clearScheduleStop(); record?.(); });
        pendingScheduleStop = false;
      } catch (error) {
        Object.assign(state.schedule, previous);
        throw error;
      }
    } else {
      pendingScheduleStop = true;
      persistScheduleStop(record);
    }
    log(`期权定时开仓已在页面${enabled ? '开启' : '关闭'}`);
    return scheduleView();
  }
  function scheduleView() {
    const schedule = state.schedule;
    return {
      applicable: settings.strategyMode !== 'trend_m50', enabled: autoOpenEnabled(), source: schedule.enabled === null ? 'config' as const : 'page' as const, configEnabled: autoOpen.enabled,
      hourUtc: autoOpen.hourUtc, minuteUtc: autoOpen.minuteUtc, windowSeconds: autoOpen.windowSeconds, marketFallback: settings.marketFallback ?? false,
      nextAt: nextOpenAt(), inWindow: inOpenWindow(), waiting: inOpenWindow() && schedule.lastOpenWeek !== isoWeek(now()), lastOpenWeek: schedule.lastOpenWeek,
      lastError: schedule.attemptWeek === isoWeek(now()) && schedule.attemptWeek !== schedule.lastOpenWeek ? { week: schedule.attemptWeek, message: schedule.lastError, at: schedule.lastAttemptAt } : null,
    };
  }

  async function refreshHealth(): Promise<void> {
    health = await readAccountHealth(client, state.pmBaseline, now(), AbortSignal.timeout(READ_MS));
    if (!health.available) log(`期权账户健康度读取失败：${health.message}`);
  }

  /** Stops every running task and waits for its orders to be cancelled and read back. */
  async function close(): Promise<void> {
    shutdown = true;
    for (const task of Object.values(state.tasks)) if (isActive(task.status) && workers.has(task.id)) stopTask(task.id);
    await Promise.allSettled([...workers.values(), tail]);
    for (const taskId of [...taskL205Releases.keys()]) releaseTaskL205Quota(taskId);
  }

  // ---- views -----------------------------------------------------------------------------------------------------
  function marketView(expiry: number | null) {
    const snapshot = market.snapshot(), error = market.error();
    const rows = snapshot?.rows ?? [];
    const expiries = [...new Set(rows.map(row => row.expiry))].sort((a, b) => a - b);
    const selected = expiry !== null && expiries.includes(expiry) ? expiry : expiries.find(value => isSunday(value)) ?? expiries[0] ?? null;
    return {
      at: snapshot?.at ?? null, stale: !snapshot || now() - snapshot.at > QUOTE_STALE_MS, index: snapshot?.index ?? null, error: error?.message ?? null,
      expiries, expiry: selected,
      rows: rows.filter(row => row.expiry === selected).sort((a, b) => a.strike - b.strike || a.optionType.localeCompare(b.optionType)).map(row => {
        const greeks = snapshot?.greeks.get(row.symbol);
        return { ...row, ...(greeks ?? { delta: null, gamma: null, vega: null, theta: null }) };
      }),
    };
  }
  function previewView(quantity: string | null, mode: StrategyMode | null, expectedSignal?: string | null) {
    const strategy = mode ?? settings.strategyMode;
    const view = preview(quantity ?? settings.legQty, strategy);
    if (strategy === 'trend_m50' && expectedSignal != null) {
      const signal = currentSignal();
      if (!signal || expectedSignal !== signal.day + '|' + signal.side) conflict('signal_changed', 'M50 信号已变化，请重新核对当天方向。');
    }
    return { preview: view, riskProblem: riskProblem(view) };
  }

  function customPreview(request: CustomPreviewRequest) {
    const snapshot = freshSnapshot();
    if (!(snapshot.index && snapshot.index > 0)) return conflict('no_index', '自定义组合风险估算需要有效的 BTC 指数');
    if (!request.legs.length || request.legs.length > 4) invalid('structure', '自定义组合须包含 1 到 4 条不重复合约腿');
    const planLegs = request.legs.map(leg => planLeg(leg.symbol, leg.side, leg.qty));
    let evaluation: CustomComboEvaluation;
    try {
      evaluation = evaluateCustomCombo(snapshot.rows, {
        legs: request.legs,
        index: snapshot.index,
        estimates: settings.estimates,
        marketAt: snapshot.at,
        mode: 'manual_custom',
      });
    } catch (error) {
      if (error instanceof StrategyError) return conflict(error.code, error.message);
      throw error;
    }
    const plannedOptionQty = planLegs.reduce((sum, leg) => add(sum, leg.qty), '0');
    const legsWithGreeks = evaluation.legs.map(leg => {
      const greeks = snapshot.greeks.get(leg.symbol);
      return {
        ...leg,
        delta: greeks?.delta ?? null,
        gamma: greeks?.gamma ?? null,
        vega: greeks?.vega ?? null,
        theta: greeks?.theta ?? null,
      };
    });
    const sumGreek = (key: 'delta' | 'gamma' | 'vega' | 'theta'): number | null => {
      let total = 0;
      for (const leg of legsWithGreeks) {
        const value = leg[key];
        if (value === null || !Number.isFinite(value)) return null;
        total += (leg.side === 'Buy' ? 1 : -1) * Number(leg.qty) * value;
      }
      return total;
    };
    const riskProblems: string[] = [];
    const collect = (work: () => void) => {
      try { work(); } catch (error) { riskProblems.push(describe(error)); }
    };
    collect(() => validateCustomExpiry(planLegs));
    collect(() => assertNoCustomOverlap(request.legs, positions?.rows ?? []));
    if (evaluation.estimatedMarginUsd > settings.maxMarginUsd) {
      riskProblems.push(`按当前盘口价，组合预留保证金 ${evaluation.estimatedMarginUsd.toFixed(2)} 超过上限 ${settings.maxMarginUsd}`);
    }
    if (!evaluation.hasNakedShort && evaluation.maxLossUsd !== null && evaluation.maxLossUsd > settings.maxRiskUsd) {
      riskProblems.push(`按当前盘口价，组合保守最大亏损 ${evaluation.maxLossUsd.toFixed(2)} 超过上限 ${settings.maxRiskUsd}`);
    }
    let normalizedHedge: CustomHedgeInput | null = null;
    if (request.hedge) {
      const qty = decimal(request.hedge.qty, 'positive');
      normalizedHedge = { side: request.hedge.side, qty };
      if (cmp(qty, plannedOptionQty) > 0) {
        riskProblems.push(`BTC 永续目标数量 ${qty} 不能超过期权各腿计划数量之和 ${plannedOptionQty}`);
      }
    }
    const warnings: string[] = [];
    if (evaluation.unboundedLoss) warnings.push('包含未覆盖卖出 Call 腿，亏损无上限，按保证金上限控制风险');
    else if (evaluation.hasNakedShort) warnings.push('包含未对冲卖出腿，按保证金上限控制风险');
    if (evaluation.crossExpiry) {
      warnings.push(evaluation.riskType === 'calendar_covered'
        ? '跨到期日组合：近月到期后若继续持有远月仍存在路径风险，不画单到期日曲线'
        : '跨到期日组合：各腿分期到期退役，不画单到期日曲线');
    }
    if (trackedGroupIds().length > 0) warnings.push(`当前已有 ${trackedGroupIds().length} 组跟踪持仓，开仓后将作为独立组合并发跟踪`);
    return {
      preview: {
        ...evaluation,
        legs: legsWithGreeks,
        plannedOptionQty,
        greeks: {
          delta: sumGreek('delta'),
          gamma: sumGreek('gamma'),
          vega: sumGreek('vega'),
          theta: sumGreek('theta'),
        },
        hedge: normalizedHedge,
      },
      riskProblem: riskProblems[0] ?? null,
      warnings,
    };
  }
  function trackedGroupsView(): TrackedGroupView[] {
    return trackedGroupIds().map((groupId): TrackedGroupView => {
      const task = state.tasks[groupId];
      const sizes = state.trackedGroups[groupId] ?? {};
      return {
        groupId,
        mode: task?.mode ?? null,
        acceptedAt: task?.acceptedAt ?? null,
        aiProposalId: task?.aiProposalId ?? null,
        riskType: task?.risk?.riskType ?? null,
        reservedMarginUsd: task?.risk?.reservedUsd ?? null,
        reservedLossUsd: task?.risk?.reservedLossUsd ?? null,
        legs: Object.entries(sizes).map(([key, size]) => {
          const symbol = key.slice(0, key.lastIndexOf('|'));
          const side = key.slice(key.lastIndexOf('|') + 1) as Side;
          return { symbol, side, size, expiry: task?.legs[symbol]?.expiry ?? null };
        }),
      };
    });
  }

  // No execution history in the AI read. Busy and pending orders always cover the entire state.
  function aiStateView(snapshot = market.snapshot()) {
    let pendingOrders = 0;
    for (const link in state.journal) if (!state.journal[link]!.terminal) pendingOrders++;
    return {
      settings: { maxRiskUsd: settings.maxRiskUsd, maxMarginUsd: settings.maxMarginUsd, legQty: settings.legQty, strategyMode: settings.strategyMode, orderTimeoutSeconds: settings.orderTimeoutMs / 1000, feeRate: settings.estimates.feeRate, marginBufferPct: settings.estimates.marginBufferPct, marginMode: settings.estimates.marginMode },
      account: `***${uid.slice(-4)}`,
      busy: admitting || held || Object.values(state.tasks).some(task => isActive(task.status)) || !rfqFinished(state.rfq),
      rfqActive: !rfqFinished(state.rfq),
      tracked: { groupId: state.tracked.groupId, legs: Object.entries(state.tracked.sizes).map(([key, size]) => ({ symbol: key.slice(0, key.lastIndexOf('|')), side: key.slice(key.lastIndexOf('|') + 1) as Side, size })), mode: state.tracked.groupId ? state.tasks[state.tracked.groupId]?.mode ?? null : null },
      trackedGroups: trackedGroupsView(),
      positions: positions ? { rows: positions.rows, at: positions.at } : null, positionsError,
      greeks: summarizeGreeks(positions?.rows ?? null, snapshot?.greeks ?? new Map(), { marketAt: snapshot?.at ?? null, now: now(), staleMs: QUOTE_STALE_MS }),
      health, pmBaseline: state.pmBaseline,
      reconciliation: { ...reconciliation, pendingOrders },
    };
  }

  /** Match each journal entry separately so a surplus on one order cannot cover a missing IOC fill. */
  function taskAmounts(task: Task, orders: readonly (JournalEntry & { link: string })[]) {
    let gross = 0n, fee = 0n;
    const filled = new Map<string, bigint>();
    const currency = new Set<string>();
    for (const order of orders) {
      const leg = task.legs[order.symbol];
      if (!leg || leg.side !== order.side || order.conflictingOrderId || order.conflictingExecutionId) return null;
      let qty = 0n, orderId = order.orderId;
      for (const fill of fillsByLink.get(order.link) ?? []) {
        if (fill.execType !== 'Trade' && fill.execType !== 'BlockTrade') continue;
        const unit = settlementCurrency(fill.symbol);
        if (!matchesJournal(fill, order) || (orderId && fill.orderId && fill.orderId !== orderId)
          || !Number.isFinite(fill.execQty) || fill.execQty <= 0 || !Number.isFinite(fill.execPrice) || fill.execPrice < 0 || !Number.isFinite(fill.execFee)
          || (fill.feeCurrency !== unit && (fill.feeCurrency || fill.execFee !== 0))) return null;
        orderId ||= fill.orderId;
        currency.add(unit);
        const size = exact(fill.execQty);
        qty += size;
        gross += (fill.side === 'Sell' ? 1n : -1n) * exact(fill.execPrice) * size / exact(1);
        fee += exact(fill.execFee);
      }
      if (qty !== exact(order.filledQty)) return null;
      filled.set(leg.symbol, (filled.get(leg.symbol) ?? 0n) + qty);
    }
    if (currency.size > 1 || (task.status === 'partial' && currency.size === 0)) return null;
    for (const leg of Object.values(task.legs)) {
      const size = filled.get(leg.symbol) ?? 0n, target = exact(leg.qty);
      if (size > target || (task.status === 'completed' && size !== target)) return null;
    }
    return { gross: amount(gross), fee: amount(fee), net: amount(gross - fee), currency: [...currency][0] ?? null };
  }

  function buildHistory() {
    // Keep a bounded selection, including active tasks even if the clock has moved backwards.
    const recent: Task[] = [];
    for (const id in state.tasks) {
      const task = state.tasks[id]!;
      const at = recent.findIndex(other => isActive(task.status) !== isActive(other.status)
        ? isActive(task.status) : task.acceptedAt > other.acceptedAt);
      if (at >= 0) recent.splice(at, 0, task);
      else if (recent.length < 30) recent.push(task);
      if (recent.length > 30) recent.pop();
    }
    const byTask = new Map(recent.map(task => [task.id, [] as (JournalEntry & { link: string })[]]));
    for (const link in state.journal) {
      const entry = state.journal[link]!;
      byTask.get(entry.taskId)?.push({ link, ...entry });
    }
    const tasks = recent.map(task => {
      // A finite exchange value or the sum of valid fills can exceed the decimal range. Keep the journal
      // and pending-order evidence available even when this task's amounts cannot be represented.
      let amounts: ReturnType<typeof taskAmounts> = null;
      try { amounts = taskAmounts(task, byTask.get(task.id)!); }
      catch (error) { if (!(error instanceof DecimalError)) throw error; }
      if (!task.hedge?.reconciliation) return { ...task, amounts };
      const { reconciliation, ...hedge } = task.hedge;
      return { ...task, hedge, amounts };
    });
    const orders = [...byTask.values()].flat().sort((a, b) => b.createdAt - a.createdAt);
    return { tasks, orders };
  }

  let historyCache: { revision: number; result: ReturnType<typeof buildHistory> } | null = null;
  function stateView() {
    const snapshot = market.snapshot();
    if (!historyCache || historyCache.revision !== performanceRevision) {
      historyCache = { revision: performanceRevision, result: buildHistory() };
    }
    return {
      ...aiStateView(snapshot), ...historyCache.result,
      // Closing the in-memory switch can precede the durable stop. Keep this out of stored command receipts.
      schedule: { ...scheduleView(), ...(pendingScheduleStop && { stopPending: true }) },
      m50: m50View(),
      executions: state.executions.slice(0, 50),
      market: { at: snapshot?.at ?? null, stale: !snapshot || now() - snapshot.at > QUOTE_STALE_MS, error: market.error()?.message ?? null },
    };
  }

  /** The 收益 page: every opening with its amounts, samples and fills, and the per-currency curve of those held to expiry. */
  function computePerformanceView(at: number) {
    const report = buildPerformance(performanceInput(at));
    let firstAt: number | null = null;
    for (const record of ledger.values()) if (firstAt === null || record.execTime < firstAt) firstAt = record.execTime;
    return {
      account: `***${uid.slice(-4)}`, sampleSeconds: PERFORMANCE_SAMPLE_MS / 1000, unassignedCloses: report.unassignedCloses,
      groups: report.groups.map(group => ({ ...group, archived: samples.get(group.id)?.[0]?.archiveGap !== undefined, samples: thinPoints(group.samples, GROUP_POINTS, SAMPLE_GAP_MS, point => point.pnl) })),
      series: report.series.map(series => ({ ...series, points: thinPoints(series.points, SERIES_POINTS, SAMPLE_GAP_MS, point => point.cumulative) })),
      holdings: report.holdings,
      ledger: { count: ledger.size, firstAt },
      positionsAt: positions?.at ?? null, error: performanceError,
    };
  }

  let performanceCache: { revision: number; positions: Position[] | null; result: ReturnType<typeof computePerformanceView> } | null = null;
  function performanceView() {
    const at = now(), fresh = freshPositions(at);
    if (!performanceCache || performanceCache.revision !== performanceRevision || performanceCache.positions !== fresh) {
      performanceCache = { revision: performanceRevision, positions: fresh, result: computePerformanceView(at) };
    }
    return { ...performanceCache.result, positionsAt: positions?.at ?? null, error: performanceError };
  }

  /** Net P&L realized in [from, until), from the complete fills ledger; read by the platform's daily loss breaker. */
  const dailyRealizedView = (from: number, until: number) => { const at = now(); return dailyRealized(performanceInput(at), from, until, at); };

  function tradeRequestStatus(operation: string, id: string, subject: string): TradeRequestResolution {
    if (operation === 'rfq-cancel') {
      const link = readRfqCancelLink(id);
      if (link) {
        if (link.owner !== domainRequestOwner(subject)) return { state: 'unknown' };
        const value = readRfqCancelResult(link);
        return {
          state: 'accepted',
          receipt: { reference: { kind: 'options-rfq', id: link.linkId }, acceptedAt: link.acceptedAt },
          result: value ? { state: 'available', value } : { state: 'unavailable' },
        };
      }
    }
    const accepted = store.requests.status(operation, id, subject);
    if (accepted.state !== 'accepted') return accepted;
    if (accepted.receipt.reference.kind === 'options-rfq' && accepted.result.state === 'available') {
      const linkId = accepted.receipt.reference.id;
      const original = accepted.result.value as RfqEvidence;
      let evidence = original;
      if (original.attemptId) {
        evidence = (store.readRfqEvidence(attemptKey(linkId, original.attemptId)) as RfqEvidence | null) ?? original;
      } else {
        const current = store.readRfqEvidence(linkId) as RfqEvidence | null;
        if (current && (operation === 'rfq-create' || !current.attemptId && (
          operation === 'rfq-execute' && original.quoteId === current.quoteId && ['ExecutionUnknown', 'PendingFill'].includes(original.status)
          || operation === 'rfq-cancel' && original.status === 'CancelUnknown' && ['Canceled', 'Expired'].includes(current.status)))) {
          evidence = current;
        }
      }
      const { attemptId: _attemptId, ...value } = evidence;
      return { ...accepted, result: { state: 'available' as const, value } };
    }
    if (accepted.receipt.reference.kind !== 'options-task') return accepted;
    const persisted = store.load() as OptionsState | null;
    const task = persisted?.tasks[accepted.receipt.reference.id];
    return { ...accepted, result: task ? { state: 'available' as const, value: taskResponse(task) } : { state: 'unavailable' as const } };
  }

  /** 纯本地同步只读 L205 占用声明（Bybit 永续对冲及活跃期权合约，供平台级 L205 仲裁器查询）。 */
  function l205Claims(): OptionsL205Snapshot {
    const claims: OptionsL205Claim[] = [];
    const seen = new Set<string>();
    const addClaim = (symbol: string, kind: OptionsL205Claim['kind'], reason: string) => {
      const key = `${symbol}|${kind}`;
      if (seen.has(key)) return;
      seen.add(key);
      claims.push({ venue: 'bybit', accountId: state.uid, symbol, kind, reason });
    };
    let hasOpenHedge = false;
    for (const task of Object.values(state.tasks)) {
      if (task.hedge) {
        if (hedgeOpen(task.hedge)) {
          hasOpenHedge = true;
          const isUnknown = task.hedge.status === 'unknown';
          addClaim(
            task.hedge.symbol,
            isUnknown ? 'unknown' : 'inflight',
            isUnknown ? `期权任务 ${task.id} 存在状态未知的 ${task.hedge.symbol} 永续对冲单` : `期权任务 ${task.id} 正在执行 ${task.hedge.symbol} 永续对冲`,
          );
        } else if (task.hedge.status === 'pending' && isActive(task.status)) {
          addClaim(
            task.hedge.symbol,
            'inflight',
            `期权任务 ${task.id}（${STATUS_NAMES[task.status]}）已计划在期权腿完成后执行 ${task.hedge.symbol} 永续对冲`,
          );
        } else if (!isZero(task.hedge.filledQty) && task.strategyStatus === 'open') {
          addClaim(
            task.hedge.symbol,
            'position',
            `期权持仓 ${task.id} 伴随 ${task.hedge.symbol} 永续对冲仓位（${task.hedge.side} ${task.hedge.filledQty}）`,
          );
        }
      }
      if (isActive(task.status)) {
        const isUnknown = task.status === 'recovery_needed' || task.status === 'recovering';
        for (const legSymbol of Object.keys(task.legs)) {
          addClaim(
            legSymbol,
            isUnknown ? 'unknown' : 'inflight',
            `期权任务 ${task.id} 处于 ${STATUS_NAMES[task.status]} 状态`,
          );
        }
      }
    }
    const degraded = Boolean(reconciliation.error && hasOpenHedge);
    return {
      uid: state.uid,
      degraded,
      degradedReason: degraded ? `期权对账异常且存在未决永续对冲单（${reconciliation.error}）` : null,
      claims,
    };
  }

  return { createPlan, startTask, stopTask, createRfq, executeQuote, cancelRfq, rfqTick, reviewEvidence, reconcileOnce, refreshHealth, autoOpenTick, trendTick, setAutoOpen, performanceTick, close, marketView, previewView, customPreview, stateView, aiStateView, trackedGroupsView, performanceView, dailyRealizedView, rfqView, l205Claims, state: () => state, requests: store.requests, tradeRequestStatus,
    replayRfqCancel, hasRfqCancelRequest: (id: string) => store.hasRfqEvidence(cancelRequestKey(id)) };
}
export type OptionsEngine = ReturnType<typeof createOptionsEngine>;
