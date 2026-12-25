// The shapes of the options reads (GET /api/options/market, /preview, /state, /rfq) and writes (POST /api/options/plans,
// /tasks, /rfq), as the options page reads them; the server side is src/options/engine.ts and src/options/rfq.ts.

export type PaneRefreshRef = import('react').Ref<() => Promise<void>>;
export type Side = 'Buy' | 'Sell';
export type OptionType = 'Call' | 'Put';
export type StrategyMode = 'iron_condor' | 'short_strangle' | 'trend_m50';
export type DeskStrategyMode = StrategyMode | 'manual_custom';
export type TaskStrategyMode = StrategyMode | 'ai_custom' | 'manual_custom';
export type CustomRiskType = 'defined' | 'calendar_covered' | 'naked_short';
export const isCustomMode = (mode: TaskStrategyMode | null | undefined): mode is 'ai_custom' | 'manual_custom' => mode === 'ai_custom' || mode === 'manual_custom';
export type TaskStatus = 'accepted' | 'running' | 'stopping' | 'recovering' | 'recovery_needed' | 'completed' | 'partial' | 'stopped' | 'failed';

export interface ChainRow {
  symbol: string; expiry: number; strike: number; optionType: OptionType; delta: number | null; mark: number; bid: number; ask: number;
  iv: number; volume: number; openInterest: number; bidSize: number; askSize: number;
  gamma?: number | null; vega?: number | null; theta?: number | null;
}
export interface OptionsMarket { at: number | null; stale: boolean; index: number | null; error: string | null; expiries: number[]; expiry: number | null; rows: ChainRow[] }

export interface PreviewLeg {
  symbol: string; side: Side; optionType: OptionType; strike: number; delta: number; qty: string; mark: number; targetDelta: number;
  estimatedFeeUsd: number; feeCapUsd: number; feeBasisPrice: number;
}
export interface Preview {
  mode: StrategyMode; unboundedLoss: boolean; expiry: number; legs: PreviewLeg[];
  netCreditUsd: number; maxLossUsd: number | null; maxProfitUsd: number; riskReward: number | null;
  estimatedMarginUsd: number; estimatedTradingCostUsd: number; estimatedInitialMarginUsd: number; estimatedMaintenanceMarginUsd: number;
  marginBasis: string; marginMode: string; marginBufferPct: number; feeRate: number; feeCapPct: number;
  index: number | null; marketAt: number;
}
export interface PreviewView { preview: Preview; riskProblem: string | null }
export interface CustomLegInput {
  symbol: string;
  side: Side;
  qty: string;
}
export interface CustomHedgeInput {
  side: Side;
  qty: string;
}
export interface CustomPreviewLeg {
  symbol: string;
  side: Side;
  optionType: OptionType;
  strike: number;
  delta: number | null;
  gamma: number | null;
  vega: number | null;
  theta: number | null;
  qty: string;
  mark: number;
  bid: number;
  ask: number;
  iv: number;
  targetDelta: number;
  estimatedFeeUsd: number;
  feeCapUsd: number;
  feeBasisPrice: number;
  expiry: number;
  priceBound: number;
}
export interface CustomPreview {
  mode: 'manual_custom';
  riskType: CustomRiskType;
  hasNakedShort: boolean;
  unboundedLoss: boolean;
  crossExpiry: boolean;
  expiry: number;
  maxExpiry: number;
  legs: CustomPreviewLeg[];
  plannedOptionQty: string;
  netCreditUsd: number;
  estimatedGrossUsd: number;
  estimatedFeeUsd: number;
  estimatedNetUsd: number;
  maxLossUsd: number | null;
  maxProfitUsd: number | null;
  estimatedMarginUsd: number;
  estimatedTradingCostUsd: number;
  estimatedInitialMarginUsd: number;
  estimatedMaintenanceMarginUsd: number;
  marginBasis: string;
  marginMode: string;
  marginBufferPct: number;
  feeRate: number;
  feeCapPct: number;
  index: number | null;
  marketAt: number;
  greeks: Record<GreekName, number | null>;
  hedge: CustomHedgeInput | null;
}
export interface CustomPreviewView {
  preview: CustomPreview;
  riskProblem: string | null;
  warnings: string[];
}

export interface PlanLeg { symbol: string; side: Side; qty: string; expiry: number; strike: number; optionType: OptionType; referencePrice: number }
export interface PlanTaker {
  prices: Record<string, number>; estimatedGrossUsd: number; estimatedFeeUsd: number; estimatedNetUsd: number;
  minNetIncomeUsd: number | null; maxNetCostUsd?: number | null; thin: string[];
  estimatedMarginUsd?: number; maxLossUsd?: number | null; unboundedLoss?: boolean; riskRefusal?: string | null;
}
export interface Plan {
  planId: string; operation: 'open' | 'close'; mode: TaskStrategyMode; createdAt: number; expiresAt: number; legs: PlanLeg[];
  estimatedGrossUsd: number; estimatedFeeUsd: number; estimatedNetUsd: number; estimatedMarginUsd: number; unboundedLoss: boolean;
  minNetIncomeUsd: number | null; maxNetCostUsd: number | null;
  /** Manual opening or closing: the estimate when each leg is sent once as an IOC at the far side of the book. */
  taker?: PlanTaker;
  /** M50 opening with the BTC perpetual asked for: what would be sent if the option leg fills in full. */
  hedge?: PlanHedge;
  proposalId?: string;
  riskType?: CustomRiskType;
  crossExpiry?: boolean;
  maxLossUsd?: number | null;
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
export interface PlanHedge {
  ratioPct?: number; fixedTargetQty?: string; plannedOptionQty?: string; symbol: string; side: Side; targetQty: string; heldQty: string; orderQty: string;
  referencePrice: string | null; notionalUsd: number | null; note: string | null;
}
export type HedgeStatus = 'pending' | 'skipped' | 'sending' | 'unknown' | 'filled' | 'partial' | 'unfilled' | 'not_sent';
/** The BTC perpetual beside an M50 or custom combo opening, as the task carries it (src/options/hedge.ts). */
export interface Hedge {
  ratioPct?: number; fixedTargetQty?: string; plannedOptionQty?: string; symbol: string; side: Side; link: string; status: HedgeStatus;
  optionQty: string | null; targetQty: string | null; heldQty: string | null; orderQty: string | null; price: string | null;
  orderId: string; filledQty: string; avgPrice: string | null; message: string | null; updatedAt: number;
}
export interface TaskAccepted { taskId: string; status: TaskStatus; operation: 'open' | 'close'; planId: string }

export interface Task {
  id: string; type: 'open' | 'close'; status: TaskStatus; planId: string; requestId: string;
  /** Complete ledger, checked per order. Null means incomplete, absent only on older servers. */
  amounts?: { gross: number; fee: number; net: number; currency: string | null } | null;
  acceptedAt: number; startedAt: number | null; finishedAt: number | null; stopRequested: boolean; stopRequestedAt: number | null;
  mode: TaskStrategyMode; legs: Record<string, PlanLeg & { chainPrice: number }>; links: string[];
  minNetIncomeUsd: number | null; maxNetCostUsd: number | null; netBlocked: boolean; riskBlocked: boolean;
  openingGroup: string | null; strategyStatus: 'open' | 'closed' | null; closedAt: number | null; closeReason: string | null; error: string | null;
  scheduled?: boolean;
  /** An opening filled by an RFQ quote (G2c); absent on ordinary tasks. */
  rfq?: { rfqId: string; quoteId: string; deskCode: string };
  hedge?: Hedge;
  aiProposalId?: string;
  /** Confirmed as「对手价立即成交」: one IOC per leg. */
  execution?: 'taker';
}
export interface OrderRow {
  link: string; taskId: string; symbol: string; side: Side; qty: string; reduceOnly: boolean; status: string; terminal: boolean;
  filledQty: string; orderId: string; createdAt: number; updatedAt: number; message?: string; price?: string; kind?: 'ioc' | 'rfq';
}
export interface Position { symbol: string; side: Side; size: string; avgPrice: number; markPrice: number; unrealisedPnl: number }
export interface Execution {
  execId: string; symbol: string; side: Side; orderId: string; orderLinkId: string; execFee: number; feeCurrency: string;
  execPrice: number; execQty: number; execTime: number; reduceOnly: boolean; taskId: string | null; chainPrice: number | null; chainPriceDiff: number | null;
}
export type GreekName = 'delta' | 'gamma' | 'vega' | 'theta';
export interface GreeksSummary {
  status: 'ok' | 'partial' | 'empty' | 'unavailable'; positionCount: number; positionsAvailable: boolean; marketAt: number | null; stale: boolean;
  totals: Record<GreekName, number | null>; missing: Record<GreekName, string[]>;
}
export interface PortfolioMargin {
  accountIm: number | null; accountMm: number | null; assetIm: number | null; assetMm: number | null; contingency: number | null;
  maxLossPriceMove: number | null; maxLossIvShock: number | null; incrementalImUsd: number | null; incrementalMmUsd: number | null; baselineAt: number | null;
}
export interface AccountHealth {
  available: boolean; message?: string; updatedAt: number;
  availableBalanceUsd?: number | null; marginBalanceUsd?: number | null; totalEquityUsd?: number | null;
  initialMarginRate?: number | null; maintenanceMarginRate?: number | null; marginMode?: string | null;
  portfolioMargin?: PortfolioMargin | null; portfolioMarginMessage?: string;
}
export interface ScheduleView {
  /** False while config.json names M50 (v0.99): the Friday scheduler does not run; absent before v0.99. */
  applicable?: boolean;
  enabled: boolean; source: 'config' | 'page'; configEnabled: boolean; hourUtc: number; minuteUtc: number; windowSeconds: number;
  marketFallback: boolean; nextAt: number; inWindow: boolean; waiting: boolean; lastOpenWeek: string | null;
  lastError: { week: string; message: string | null; at: number | null } | null;
}
export interface OptionsState {
  settings: { maxRiskUsd: number; maxMarginUsd: number; legQty: string; strategyMode: StrategyMode; orderTimeoutSeconds: number; feeRate: number; marginBufferPct: number; marginMode: string };
  account: string; busy: boolean; tasks: Task[]; orders: OrderRow[];
  tracked: { groupId: string | null; legs: { symbol: string; side: Side; size: string }[]; mode: TaskStrategyMode | null };
  trackedGroups?: TrackedGroupView[];
  positions: { rows: Position[]; at: number } | null; positionsError: string | null;
  greeks: GreeksSummary; health: AccountHealth | null;
  reconciliation: { error: string | null; lastSuccessAt: number | null; pendingOrders: number };
  executions: Execution[]; market: { at: number | null; stale: boolean; error: string | null };
  /** Absent from a pre-G2a service (a page left open across a rollback). */
  schedule?: ScheduleView;
  /** An RFQ not yet settled (G2c); absent from a pre-G2c service. */
  rfqActive?: boolean;
  /** M50 均线择边 (v0.99); absent from an older service. */
  m50?: M50View;
}
export interface TrendSignal { day: string; at: number; index: number; ma: number; side: 'Put' | 'Call' }
export type M50Action = 'no_signal' | 'open' | 'hold' | 'switch' | 'settling' | 'other_strategy';
export interface M50View {
  configured: boolean; day: string; signal: TrendSignal | null; lastSignal: TrendSignal | null; action: M50Action;
  trackedSide: 'Put' | 'Call' | null; trackedExpiry: number | null; error: string | null; notifiedDay: string | null;
}

// GET /api/options/rfq and the RFQ writes (G2c 组合询价).
export type RfqStatus = 'CreationUnknown' | 'ExecutionUnknown' | 'CancelUnknown' | 'Active' | 'PendingFill' | 'Filled' | 'Canceled' | 'Expired' | 'Failed';
export interface RfqRecord {
  taskId: string; linkId: string; rfqId: string | null; status: RfqStatus; mode: StrategyMode; strategyType: string; counterparties: string[]; legs: PlanLeg[];
  createdAt: number; updatedAt: number; expiresAt: number | null; selectedQuoteId: string | null; selectedDesk: string | null; selectedPrices: Record<string, number> | null;
  executionStartedAt: number | null; executionResolved: boolean; trackingApplied: boolean; error: string | null;
  feeContext: { index: number; feeRate: number; feeCapPct: number };
}
export interface RfqQuoteLeg { symbol: string; side: Side; qty: string; price: number | null; chain: number | null; diff: number | null }
export interface RfqQuote {
  quoteId: string; deskCode: string; status: string; expiresAt: number; covered: number; total: number;
  netUsd: number | null; chainNetUsd: number | null; diffUsd: number | null; feeUsd: number | null; legs: RfqQuoteLeg[]; problem: string | null;
}
export interface RfqView {
  rfq: RfqRecord | null; statusName: string | null; finished: boolean; readError: string | null; quotes: RfqQuote[]; quotesAt: number | null; blocked: string | null;
  settings: { legQty: string; strategyMode: StrategyMode; maxRiskUsd: number; maxMarginUsd: number }; market: { at: number | null; stale: boolean }; now: number;
}
export interface RfqAccepted { rfqId: string | null; linkId: string; status: RfqStatus; taskId: string; error: string | null }

// GET /api/options/performance (G2b 收益); amounts are in the group's settlement currency, times in ms.
export interface PerformancePoint { time: number; pnl: number; terminal?: true; gapBefore?: true }
export interface PerformanceSeriesPoint extends PerformancePoint { groupId: string; cumulative: number }
export interface PerformanceFill extends Execution { openingGroup: string | null }
/** Held to expiry from here; null on a side means it has no bound (max: profit, min: loss). */
export interface PerformanceExpiryPnl { max: number | null; min: number | null }
/** The combinations still held in one currency; expiryBasis 'sum' adds each one's own extremes (they expire apart). */
export interface PerformanceHolding {
  currency: string; openCount: number; valuedCount: number; markToMarketPnl: number | null;
  expiryPnl: PerformanceExpiryPnl | null; expiryBasis: 'combined' | 'sum' | null;
}
export interface PerformanceGroup {
  id: string; openedAt: number | null; strategyMode: TaskStrategyMode | null; closedAt: number | null; currency: string; status: 'open' | 'closed' | 'pending'; issues: string[];
  legCount: number; openPremium: number | null; openFee: number | null; closeFee: number | null; deliveryFee: number;
  netPnl: number | null; floatingPnl: number | null; markToMarketPnl: number | null; expiryPnl?: PerformanceExpiryPnl | null; expiry: number | null; maxExpiry?: number | null; eligible: boolean;
  closureKind: 'early' | 'expiry' | 'unknown' | 'holding'; exclusionReason: string; remainingQty: number; source: 'executions' | 'exchange_closed_positions';
  fills: PerformanceFill[]; samples: PerformancePoint[]; sampleCount: number; archived?: boolean;
}
export interface PerformanceSeries {
  currency: string; points: PerformanceSeriesPoint[]; totalPnl: number; closedCount: number; wins: number; maxDrawdown: number;
  sampleSeconds: number; sampledCount: number; unsampledCount: number;
}
export interface PerformanceView {
  account: string; sampleSeconds: number; unassignedCloses: number; groups: PerformanceGroup[]; series: PerformanceSeries[]; holdings?: PerformanceHolding[];
  ledger: { count: number; firstAt: number | null }; positionsAt: number | null; error: string | null;
}
