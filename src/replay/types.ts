// Unified offline market recording format (tp-rec-v1), deterministic replay engine,
// and multi-strategy simulation contracts. Shared as type-only imports by web/src/.

export const REPLAY_FORMAT_VERSION = 'tp-rec-v1' as const;

export type ReplayEventType = 'quote' | 'depth' | 'funding' | 'mark' | 'gap';
export type ReplayStreamType = 'book' | 'mark' | 'funding';
export type ReplayStrategyId = 'dual-leg' | 'native-spread';
export type ReplaySourceFormat = 'tp-rec-v1' | 'dex-sample' | 'dex-tick';

export interface ReplayInstrumentSpec {
  venue: string;
  symbol: string;
  priceStep: string;
  qtyStep: string;
  minQty: string;
  minNotional: string;
  contractMultiplier?: string;
  quoteCurrency?: string;
}

export interface ReplayMeta {
  type: 'meta';
  format: typeof REPLAY_FORMAT_VERSION;
  datasetId: string;
  title: string;
  description?: string;
  createdAt: number;
  instruments: readonly ReplayInstrumentSpec[];
  tags?: readonly string[];
}

export interface ReplayDepthLevel {
  price: string;
  qty: string;
}

export interface ReplayBaseEvent {
  venue: string;
  symbol: string;
  /** Exchange / upstream timestamp in ms (L214). */
  sourceTs: number;
  /** Local receive timestamp in ms (L214). */
  recvTs: number;
  /** Monotonic per-leg sequence number within the recording (L214). */
  seq: number;
  /** Optional upstream external sequence when shifted by restart_resume gaps (L214). */
  externalSeq?: number;
}

export interface ReplayQuoteEvent extends ReplayBaseEvent {
  type: 'quote';
  bid: string;
  ask: string;
  bidQty?: string;
  askQty?: string;
}

export interface ReplayDepthEvent extends ReplayBaseEvent {
  type: 'depth';
  bids: readonly ReplayDepthLevel[];
  asks: readonly ReplayDepthLevel[];
}

export interface ReplayFundingEvent extends ReplayBaseEvent {
  type: 'funding';
  rate: string;
  intervalHours: number;
  nextFundingTs?: number;
}

export interface ReplayMarkEvent extends ReplayBaseEvent {
  type: 'mark';
  markPrice: string;
  indexPrice?: string;
}

export interface ReplayGapEvent extends ReplayBaseEvent {
  type: 'gap';
  reason: string;
}

export type ReplayEvent =
  | ReplayQuoteEvent
  | ReplayDepthEvent
  | ReplayFundingEvent
  | ReplayMarkEvent
  | ReplayGapEvent;

export interface ReplayLegWatermark {
  lastSourceTs: number;
  lastRecvTs: number;
  lastSeq: number;
  /** Independent sourceTs watermarks per streamType so mark/funding ticks do not drop quote/depth (L214). */
  streamSourceTs?: Partial<Record<ReplayStreamType, number>>;
  /** Independent recorded seq watermarks per streamType for parser L214 deduplication. */
  streamLastSeq?: Partial<Record<ReplayStreamType, number>>;
  /** Last accepted upstream external seq per streamType (separated from internal recorded seq across restart gaps). */
  streamExternalSeq?: Partial<Record<ReplayStreamType, number>>;
  /** Last accepted upstream external seq (separated from internal recorded seq across restart gaps). */
  lastExternalSeq?: number;
}

export interface ReplayParsedDataset {
  meta: ReplayMeta;
  events: ReplayEvent[];
  malformedLines: number;
  duplicateDropped: number;
  outOfOrderDropped: number;
  sourceFormat: ReplaySourceFormat;
  truncated: boolean;
}

export interface ReplayExecutionParams {
  latencyMs: number;
  makerFeeBps: number;
  takerFeeBps: number;
  slippageBps: number;
  maxQuoteAgeMs: number;
  maxWindowSkewMs: number;
  initialCapitalUsd: number;
}

export interface ReplayLegRef {
  venue: string;
  symbol: string;
}

export interface DualLegStrategyParams {
  legA: ReplayLegRef;
  legB: ReplayLegRef;
  spreadMode: 'absolute' | 'bps';
  direction: 'both' | 'short-spread' | 'long-spread';
  anchorSpread: number;
  openThreshold: number;
  closeThreshold: number;
  orderNotionalUsd: number;
  maxPositionNotionalUsd: number;
  minHoldMs: number;
  cooldownMs: number;
  stopLossBps: number;
  useMakerLead: boolean;
}

export interface NativeSpreadStrategyParams {
  symbol: string;
  longVenue: string;
  shortVenue: string;
  openSpreadBps: number;
  closeSpreadBps: number;
  stopLossBps: number;
  orderNotionalUsd: number;
  maxPositionNotionalUsd: number;
  hedgeDelayMs: number;
  minHoldMs: number;
  cooldownMs: number;
  sustainedMs: number;
  maxBatches: number;
}

export type ReplayStrategyParams = DualLegStrategyParams | NativeSpreadStrategyParams;

export interface ReplayRunRequest {
  datasetId: string;
  strategy: ReplayStrategyId;
  execution?: Partial<ReplayExecutionParams>;
  strategyParams?: Partial<DualLegStrategyParams> | Partial<NativeSpreadStrategyParams>;
}

export type ReplayRejectionReason =
  | 'stale_quote'
  | 'window_skew'
  | 'step_size'
  | 'min_qty'
  | 'min_notional'
  | 'insufficient_depth'
  | 'max_position'
  | 'min_hold'
  | 'cooldown'
  | 'missing_quote'
  | 'crossed_book'
  | 'end_of_stream'
  | 'batch_remainder';

export interface ReplayTradeLeg {
  venue: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: string;
  openPrice: string;
  closePrice: string;
}

export interface ReplayTrade {
  id: number;
  openTs: number;
  closeTs: number;
  holdMs: number;
  direction: 'long-spread' | 'short-spread';
  legA: ReplayTradeLeg;
  legB: ReplayTradeLeg;
  notionalUsd: number;
  grossPnlUsd: number;
  feeUsd: number;
  slippageUsd: number;
  netPnlUsd: number;
  entrySpread: number;
  exitSpread: number | null;
  partialFill?: { phase: 'open' | 'close'; filledLeg: 'legA' | 'legB'; filledAt: number };
  exitReason: 'regression' | 'stop-loss' | 'end-of-stream';
}

export interface ReplayEquityPoint {
  ts: number;
  equityUsd: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  drawdownPct: number;
}

export interface ReplayReportStats {
  totalEvents: number;
  processedEvents: number;
  malformedLines: number;
  duplicateDropped: number;
  outOfOrderDropped: number;
  startTs: number | null;
  endTs: number | null;
  tradeCount: number;
  winCount: number;
  lossCount: number;
  winRate: number;
  grossPnlUsd: number;
  feeUsd: number;
  slippageUsd: number;
  netPnlUsd: number;
  returnPct: number;
  maxDrawdownUsd: number;
  maxDrawdownPct: number;
  sharpeRatio: number | null;
  profitFactor: number | null;
  avgHoldMs: number;
  totalRejections: number;
  rejectionsByReason: Record<string, number>;
}

export interface ReplayReport {
  id: string;
  createdAt: number;
  datasetId: string;
  datasetTitle: string;
  inputHash: string;
  strategy: ReplayStrategyId;
  execution: ReplayExecutionParams;
  strategyParams: ReplayStrategyParams;
  status: 'completed' | 'aborted_limit';
  abortReason: string | null;
  elapsedMs: number;
  stats: ReplayReportStats;
  trades: readonly ReplayTrade[];
  equityCurve: readonly ReplayEquityPoint[];
}

export interface ReplayRunSummary {
  id: string;
  createdAt: number;
  datasetId: string;
  datasetTitle: string;
  inputHash: string;
  strategy: ReplayStrategyId;
  status: 'completed' | 'aborted_limit';
  abortReason: string | null;
  elapsedMs: number;
  tradeCount: number;
  winRate: number;
  netPnlUsd: number;
  returnPct: number;
  maxDrawdownPct: number;
  sharpeRatio: number | null;
  totalRejections: number;
}

export interface ReplayDatasetInfo {
  id: string;
  kind: 'builtin' | 'file';
  title: string;
  description: string;
  format: ReplaySourceFormat;
  recommendedStrategy: ReplayStrategyId;
  sizeBytes: number;
  eventCount: number | null;
  startTs: number | null;
  endTs: number | null;
  instruments: readonly ReplayInstrumentSpec[];
  defaultExecution: ReplayExecutionParams;
  defaultParams: ReplayStrategyParams;
}

export interface ReplayDatasetsResponse {
  datasets: readonly ReplayDatasetInfo[];
  recordingsError: string | null;
}

export interface ReplayRunsResponse {
  runs: readonly ReplayRunSummary[];
  storeError: string | null;
}

export const DEFAULT_EXECUTION_PARAMS: ReplayExecutionParams = {
  latencyMs: 50,
  makerFeeBps: 2,
  takerFeeBps: 5,
  slippageBps: 1,
  maxQuoteAgeMs: 5_000,
  maxWindowSkewMs: 1_500,
  initialCapitalUsd: 10_000,
};
