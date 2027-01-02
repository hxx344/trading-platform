import type { Market, Tier } from './market.ts';
import type { Pricing } from './pricing.ts';
import type { PrivatePush, PrivateSocket } from './private-stream.ts';
import type { ExecutionPrices } from './maker-market.ts';
import type { HistorySummary, LegExecution, PairedExecution } from './history.ts';
import { isMakerMode, type MakerMode, type MakerTif } from './order-identity.ts';

export {
  adlRebalancePrefix, batchPrefix, incremental, iocBatch, isAdlRebalanceOrderText, isFokMode,
  isGenericChildOrder, isGenericFirstText, isGenericLimitIoc, isIncrementalOrder, isJobFok,
  isMakerMode, isMakerTif, isMarketOrder, isRebalanceOrderText, makerBatch, MAKER_MODES,
  rebalancePrefix, type MakerMode,
} from './order-identity.ts';

export const ALL_VENUES = [
  'GATE', 'BINANCE', 'OKX', 'BYBIT', 'HYPERLIQUID', 'DERIBIT', 'LIGHTER', 'ASTER', 'KRAKEN',
] as const;
export const MARKET_SUPPORTED_VENUES = ALL_VENUES;
// 新增行情源不能自动获得实盘权限。
const TRADING_VENUES = ['GATE', 'BINANCE', 'OKX', 'BYBIT', 'HYPERLIQUID', 'LIGHTER', 'ASTER'] as const;
// 支持 CrossEx 市价对冲（MARKET/IOC）的场所白名单，与行情列表 MARKET_SUPPORTED_VENUES 严格分离。
export const MARKET_ORDER_VENUES = ['GATE', 'BINANCE', 'OKX', 'BYBIT'] as const;
export const LEGACY_VENUES = ['GATE', 'BINANCE', 'OKX'] as const;
export type Venue = typeof ALL_VENUES[number];
/** 原生 REST 资金费率的源时间上限。标记价、盘口和交易条件另行校验。 */
export const REST_FUNDING_MAX_AGE_MS = 120_000;
export type TradingVenue = typeof TRADING_VENUES[number];
export type MarketOrderVenue = typeof MARKET_ORDER_VENUES[number];
export const isTradingVenue = (raw: unknown): raw is TradingVenue => TRADING_VENUES.some(v => v === raw);
export const isMarketOrderVenue = (raw: unknown): raw is MarketOrderVenue =>
  typeof raw === 'string' && MARKET_ORDER_VENUES.some(v => v === raw);
export type HedgeOrderType = 'ioc' | 'market';
export type MarketSupportedVenue = typeof MARKET_SUPPORTED_VENUES[number];
export type LegacyVenue = typeof LEGACY_VENUES[number];
const MARKET_SUPPORTED_SET: ReadonlySet<string> = new Set(MARKET_SUPPORTED_VENUES);
export const isMarketSupportedVenue = (raw: unknown): raw is MarketSupportedVenue =>
  typeof raw === 'string' && MARKET_SUPPORTED_SET.has(raw);
export type ShortVenue = 'BINANCE' | 'OKX';
export type LegSide = 'LONG' | 'SHORT';
export type MakerLeg = 'A' | 'B';
export interface LegSpec {
  venue: Venue;
  symbol: string;
  side: LegSide;
}
export interface PairConfig {
  /** 仅由除息执行桥在解析计划后写入。实际按每股净值而非盘口名义对冲。 */
  navQtyRatio?: string;
  indexQtyRatio?: string;
  id: string;
  label?: string;
  legA: LegSpec;
  legB: LegSpec;
  ratioMode: 'qty' | 'notional';
  ratio: string;
}
export interface CatalogItem {
  tag?: string; // Hyperliquid 分市场，空串代表主盘。
  symbol: string;
  venue: Venue;
  base: string;
  quote: string;
  step: string;
  tick: string;
  min: string;
  minNotional: string | null;
  maxLimit: string | null;
  maxMarket: string | null;
  defaultLeverage: string;
  supportRpi: boolean;
  supportCross: boolean;
}
export interface CatalogResponse {
  updatedAt: number;
  stale: boolean;
  error: string | null;
  totalCrossPerps: number;
  totalMatches: number;
  items: CatalogItem[];
}
export type Repair = 'reduce' | 'hedge';
export interface KoreaRules {
  maxDiscountBps?: number;
  maxPremiumBps?: number;
  maxCarryBps?: number;
  minEdgeBps?: number;
  dividendBps?: number;
  takeProfitUsd?: number;
  exitDiscountBps?: number;
  maxNakedUsd?: number;
  maxNakedSec?: number;
}
export interface RebalanceConfig {
  maxEwyUsd?: number;
  maxDailyAddUsd?: number;
  minAvailableUsd?: number;
  maxCarryBps?: number;
  indexTarget?: boolean;
  regularOnly?: boolean;
  enabled: boolean;
  mode: 'close' | 'interval';
  windowStartBeforeCloseMin: number;
  windowEndBeforeCloseMin: number;
  intervalMin: number;
  minDriftPct: number;
  minDeltaUsd: number;
  forceDeltaUsd: number;
  slippageBps: number;
  tierGuard: 'cap' | 'trim_anchor';
}
export interface RebalancePending {
  adlOrderId?: string;
  adlBatch?: { index: number; priorReduced: string; priorBatches: number; best?: string; tier?: 1 | 2 | 3; limitPrice?: string };
  intent: Intent;
  pair: PairConfig;
  targetLeg: 'legA' | 'legB';
  reason: string;
  sentAt: number;
  orderId: string | null;
  filled: string;
  updatedAt: number;
  orderUpdateAt?: number;
  orderRowAt?: number;
  orderFill?: string;
  orderAvg?: string | null;
  orderRegressed?: boolean;
  wsUnsafe?: boolean;
  evidenceSeen?: boolean;
  aliases?: Observation[];
  trades?: Record<string, Observation>;
  fillEvidence?: Pick<import('./ledger.ts').PendingEvidence,
    'pendingHedgeTerminal' | 'pendingAverages' | 'pendingAverageChecks' | 'pendingPepeAmounts' | 'pendingProgressProofs'>;
  positive: boolean;
  conflict: boolean;
  reads: number;
  baseOwned: string;
  usdtUsd?: string;
  action: 'add' | 'reduce' | 'trim_anchor';
  nyDate?: string;
  auto?: boolean;
}
export interface RebalanceResult {
  at: number;
  status: 'aligned' | 'skipped' | 'capped' | 'partial' | 'failed' | 'unknown';
  message: string;
  orderId?: string | null;
  symbol?: string;
  side?: 'BUY' | 'SELL';
  filledQty?: string;
  notionalUsd?: string;
  auto?: boolean;
}
export interface RebalanceState {
  config: RebalanceConfig;
  authorization?: string;
  daily?: { date: string; added: string; attempts: number };
  dailyByUid?: Record<string, NonNullable<RebalanceState['daily']>>;
  lastAutoNyDate: string | null;
  lastAutoAt: number | null;
  lastResult: RebalanceResult | null;
  pending: RebalancePending | null;
  cooldownUntil: number | null;
  consecutiveZeroFills: number;
}
export interface RebalanceMetrics {
  repair?: Repair;
  remainingUsd?: string;
  ready: boolean;
  blockedReason: string | null;
  pair: PairConfig;
  legAQty: string;
  legBQty: string;
  legANotionalUsd: string | null;
  legBNotionalUsd: string | null;
  targetBNotionalUsd: string | null;
  currentRatio: string | null;
  deltaBUsd: string | null;
  driftPct: string | null;
  needsRebalance: boolean;
  action: 'none' | 'add' | 'reduce' | 'trim_anchor';
  targetLeg: 'legA' | 'legB' | null;
  targetSymbol: string | null;
  orderSide: 'BUY' | 'SELL' | null;
  reduceOnly: boolean;
  orderQty: string | null;
  estimatedNotionalUsd: string | null;
  limitPrice: string | null;
  tierCapUsd: string | null;
  tierHeadroomUsd: string | null;
  cappedByRisk: boolean;
  cappedReason: string | null;
  nyDate: string;
  isTradingDay: boolean;
  isEarlyClose: boolean;
  nextCloseUtcMs: number;
  inCloseWindow: boolean;
}
export interface RebalanceStatusView {
  authorizedPair?: string;
  dailyAdded?: string;
  config: RebalanceConfig;
  lastAutoNyDate: string | null;
  lastAutoAt: number | null;
  lastResult: RebalanceResult | null;
  pending: {
    symbol: string;
    side: 'BUY' | 'SELL';
    qty: string;
    filled: string;
    orderId: string | null;
    clientOrderId: string;
    reduceOnly: boolean;
    conflict: boolean;
    sentAt: number;
    action: 'add' | 'reduce' | 'trim_anchor';
  } | null;
  metrics: RebalanceMetrics | null;
}
export interface RebalancePreview {
  previewId: string;
  expiresAt: number;
  revision: number;
  metrics: RebalanceMetrics;
}
export type OrderType = 'LIMIT' | 'MARKET';
export const MAKER_TTL_MS = 45_000, MAKER_DUST_MS = 2000;
// 低于对冲腿最小委托量的零头无法立即对冲，留在活单上等后续成交凑足再补。
export const MAKER_DUST_HOLD_MS = 30_000;
export const HEDGE_RECHECK_MAX = 8;
// 自身成交的资产推送常与核仓读取重叠。活单期间只限次重读，超限仍撤单。
export const LIVE_REREAD_MAX = 4, LIVE_REREAD_MS = 1000;
export const MAKER_CHASE_COOLDOWN_MS = 300, MAKER_CHASE_DEBOUNCE_MS = 150;
export const MAKER_REPOST_MIN_GAP_MS = 250;
export const MAKER_PLACE_WINDOW_MS = 10_000, MAKER_PLACE_WINDOW_MAX = 20;
export const MAKER_ACCOUNT_REFRESH_MS = 2000, MAKER_ACCOUNT_REUSE_MAX_AGE_MS = 3000;
export const MAKER_WAIT_MARKET_MS = 15_000;
export const MAKER_MAX_ORDERS_PER_BATCH = 40, MAKER_BATCH_MAX_MS = 180_000;
export const MAKER_MAX_ENTRY_BOUNCES = 3, MAKER_POST_ONLY_BOUNCE_WINDOW_MS = 2000;
export const MAKER_POST_ONLY_COOLDOWN_MS = 5000, MAKER_MAX_POST_ONLY_COOLDOWNS = 2;
export const usesMarketHedge = (plan: Pick<Plan, 'mode' | 'short' | 'pair' | 'makerLeg'>) => {
  if (!isMakerMode(plan.mode) || plan.makerLeg === 'B') return false;
  if (!plan.pair) return plan.short === 'BINANCE';
  const p = plan.pair;
  return p.legA.venue === 'GATE' && p.legA.symbol === 'GATE_FUTURE_KORU_USDT' && p.legA.side === 'LONG'
    && p.legB.venue === 'BINANCE' && p.legB.symbol === 'BINANCE_FUTURE_KORU_USDT' && p.legB.side === 'SHORT'
    && p.ratioMode === 'qty' && /^1(?:\.0+)?$/.test(p.ratio);
};
export const usesQueuePricing = (plan: Plan) =>
  plan.mode === 'maker' && plan.short === 'BINANCE' && usesMarketHedge(plan);

export const makerQueueWaitMs = (plan: Plan) => Math.min(6000, Math.max(1200, plan.intervalSec * 100));
// 平仓可排位，但不能因此获得开仓的触价等待和重连续挂权限。
export const usesKoruOpenRecovery = (plan: Plan) => plan.action === 'open' && usesQueuePricing(plan);

export interface Credentials { key: string; secret: string }
export interface Intent {
  /** 下单当时本合约规则中的价格步长。只核验回报，不作为委托参数发送。 */
  fillTick?: string;
  orderType?: OrderType;
  tif?: 'FOK' | 'IOC' | MakerTif;
  venue: Venue;
  symbol?: string;
  side: 'BUY' | 'SELL';
  qty: string;
  price: string;
  reduceOnly: boolean;
  text: string;
}
// 只记录首撤触发条件。不会改变重挂、核单、拒单或恢复判断。
export type MakerCancelReason = 'chase' | 'priceGuard' | 'market' | 'size' | 'risk' | 'position' | 'asset'
  | 'order' | 'trade' | 'refresh' | 'expired' | 'ttl' | 'stop' | 'disconnect' | 'fill' | 'evidence' | 'unknown';
export type MakerAssetChecks = Partial<Record<'echo' | 'refreshed' | 'failed' | 'unverified' | 'usdt' | 'other', number>>;
export interface MakerStats {
  since: number;
  settled: number;
  withFill: number;
  zeroCancelled: number;
  samePrice: number;
  zeroReasons: Partial<Record<MakerCancelReason, number>>;
  assetChecks?: MakerAssetChecks;
}
export interface Order extends Intent {
  makerCancel?: MakerCancelReason;
  /** 本地发单决策时的最优对手价，仅供对冲成交统计。 */
  hedgeReferencePx?: string;
  /** Only populated by exact FOK lookup, never inferred from a missing refusal message. */
  confirmedFokMiss?: true;
  makerZero?: 'touch' | 'cancel';
  rejection?: string;
  rejectionCode?: string;
  /** 仅供页面展示的脱敏交易所诊断，不能用于判断是否重试。 */
  rejectionReason?: string;
  id: string;
  status: string;
  terminal: boolean;
  filled: string;
  average: string | null;
  at: number;
  executedAmount?: string;
  fee?: string;
  feeCoin?: string;
}
export interface Trade {
  id: string; venue: Venue; symbol?: string; side: 'BUY' | 'SELL'; qty: string; price: string; at: number;
  text?: string; orderId?: string;
  fee?: string; feeCoin?: string; feeRate?: string; role?: 'MAKER' | 'TAKER';
}
export interface PositionDetail {
  qty: string;
  entryPrice?: string;
  markPrice?: string;
  notional?: string;
  fundingFee?: string;
  tradingFee?: string;
  unrealizedPnl?: string;
  unrealizedPnlRate?: string;
  initialMargin?: string;
  maintenanceMargin?: string;
  liqPrice?: string;
}
export interface PositionPnlCalibration {
  status: 'adjusted' | 'unavailable';
  entryPrice?: string;
  unrealizedPnl?: string;
  pnlDelta?: string;
  repairRealizedPnl?: string;
  repairCount: number;
  cancelledQty?: string;
  mode?: 'full' | 'reverse';
  reason?: string;
}
export interface Account {
  /** 账户内其他组合已核实的带符号份额，仅用于全户档位和风险核算。 */
  peerPositionsBySymbol?: Record<string, string>;
  uid: string;
  at: number;
  equity: string;
  initialMargin: string;
  maintenanceMargin?: string;
  initialMarginRate?: string;
  maintenanceMarginRate?: string;
  available: string;
  leverage: Record<LegacyVenue, string>;
  positions: Record<LegacyVenue, string>;
  positionDetails?: Partial<Record<LegacyVenue, PositionDetail>>;
  positionVersion?: string;
  positionMaxLeverage?: Partial<Record<LegacyVenue, string | null>>;
  leverageBySymbol?: Record<string, string>;
  positionsBySymbol?: Record<string, string>;
  positionDetailsBySymbol?: Record<string, PositionDetail>;
  positionMaxLeverageBySymbol?: Record<string, string | null>;
  risksBySymbol?: Record<string, Tier[]>;
  assetPrices?: Record<string, string>;
  assetCoins?: string[];
  openOrders: Order[];
  risks: Partial<Record<LegacyVenue, Tier[]>>;
  openBlocked: string | null;
}
export interface Observation {
  /** 只记录同一行的均价。跨委托、跨时间的均价不能补齐本行。 */
  orderAvg?: string;
  /** 与本行累计量对应的金额，只可核对矛盾，不能作为成交凭证。 */
  orderAmount?: string;
  /** 同一行给出的中途累计额。null 表示明确坏值，不能用最后一笔的数量补齐。 */
  progressAmount?: { filled: string; amount: string | null; partial?: true };
  /** 兼容升级前已存的候选，仅供否决。 */
  pepeProgressAmount?: { filled: string; amount: string | null };
  /** 含 UID、合约、方向、委托和成交编号的完整逐笔，供原号撤单核对。 */
  verifiedTrade?: true;
  /** 不完整或同号带错的记录不可用来解释跨通道时间差。 */
  partialUnsafe?: true;
  /** 通用批次终态与 KORU 已报终态金额只提供反证。金额缺省兼容旧记录，null 表示显式坏值。 */
  hedgeTerminal?: { status: string; filled?: string; average?: string; executedAmount?: string | null };
  /** 跨组原号只用于核对本组随后独立确认的受理号。 */
  vetoId?: string;
  /** 通用对冲终态之间的冲突检查。推送和列表不能授予缩量。 */
  routerOutcome?: 'busy' | 'other';
  identityConflict?: boolean;
  /** Only set locally for a clean, same-ID Gate order report contradicting a full fill. */
  makerReportConflict?: boolean;
  orderId?: string; at?: number; filled?: string; positive?: boolean; tradeId?: string; tradePrice?: string; conflict?: boolean;
}
export interface EvidenceWatch {
  /** 手动核实已结原号时的本地观察点，不参与订单校验。 */
  stopTrace?: import('./stop-trace.ts').StopTrace;
  uid: string;
  intent: Intent;
  orderId: string | null;
  /** Local send time for screening unbound, textless rebalance history only. */
  rebalanceSentAt?: number;
  /** A cancel response may veto a later recheck, never authorize a fill. */
  observeCancel?: (report: Order) => void;
  /** 当前挂单回执只提示先查原号，不能替代查单结算。 */
  observeFilledAck?: (report: Order) => void;
  record(observations: readonly Observation[], aliases?: readonly Observation[]): void;
}
export interface ReadBatch {
  uid: string;
  record: EvidenceWatch['record'];
  capture(data: unknown, trade: boolean): void;
  openOrdersDone(): void;
}
export type ReadWatch = EvidenceWatch | ReadBatch;
export type HistoryKind = 'orders' | 'trades';
export type HistoryView = 'trades' | 'pairs' | 'unmatched';
export type HistoryVenueFilter = 'ALL' | Venue;
export type HistoryTruncatedReason =
  | 'page-limit'
  | 'time-budget'
  | 'memory-cap'
  | 'filter-mismatch'
  | 'pagination-mismatch'
  | 'no-progress'
  | 'error';
export interface HistoryPageHeaders {
  total: number | null;
  offset: number | null;
  limit: number | null;
  headerInvalid: boolean;
  hasContentRange: boolean;
}
export interface HistoryPageReply<T extends Order | Trade = Order | Trade> {
  rows: T[];
  rawCount: number;
  foreignVenueCount: number;
  nonKoruCount: number;
  headers: HistoryPageHeaders;
}
export interface HistoryStreamStatus {
  venue: Venue;
  kind: HistoryKind;
  loadedPages: number;
  loadedRows: number;
  complete: boolean;
  hasMore: boolean;
  truncatedReason: HistoryTruncatedReason | null;
  error: string | null;
  overlapDetected: boolean;
  reportedTotal: number | null;
}
export interface HistoryQuery {
  view?: HistoryView;
  venue?: HistoryVenueFilter;
  page?: number;
  pageSize?: 20 | 50 | 100;
  refresh?: boolean;
  loadMore?: boolean;
  bindingVersion?: string;
}
export interface CrossExHistoryPage {
  bindingVersion: string;
  loadedAt: number;
  stale: boolean;
  resetFromStart: boolean;
  openOrdersIncluded: boolean;
  view: HistoryView;
  venue: HistoryVenueFilter;
  page: number;
  pageSize: 20 | 50 | 100;
  totalItems: number;
  totalPages: number;
  counts: { trades: number; pairs: number; unmatched: number };
  summary: HistorySummary;
  streams: HistoryStreamStatus[];
  complete: boolean;
  canLoadMore: boolean;
  overlapDetected: boolean;
  trades: Trade[];
  pairs: PairedExecution[];
  unmatched: LegExecution[];
}
export interface AdlOrder {
  id: string; symbol: string; side: 'BUY' | 'SELL'; filled: string; at: number; created: number;
}
export interface AdlRank {
  symbol: string; exchange: string; internal: string; highest: boolean;
}
/** 金额均为 USD 口径的展示值，持仓按单边计。 */
export interface AdlPoolContract {
  contract: string;
  notional: number;
  change24h: number | null;
  liquidated24h: { long: number; short: number } | null;
  /** 距最优价 1% 内的挂单，capped 表示返回档位不足以覆盖 1%，实际只多不少。 */
  depth1pct: { bid: number; ask: number; capped: boolean } | null;
}
export interface AdlPool {
  symbol: string;
  supported: boolean;
  balance: { amount: number; currency: string; at: number | null; stale: boolean; past?: { at: number; amount: number } } | null;
  contractNotional: number | null;
  /** 仅 Gate：分组由余额历史推断。 */
  grouping?: 'ready' | 'scanning' | 'failed';
  group?: { count: number; notional: number; unchecked: number; checkedAt: number };
  contracts?: AdlPoolContract[];
  /** 仅 Binance：交易所公布的共用合约数与 ADL 评级。 */
  sharedBy?: number;
  rating?: { level: string; at: number };
  /** 仅 Bybit：8 小时盈亏回撤与触发线。 */
  drawdown?: { ratio: number; trigger: number; at: number };
}
export interface AdlPoolsView { at: number; pools: AdlPool[] }
export interface AdlSnapshot {
  account: Account;
  positions: Record<string, { identity: string; updated: number }>;
}
export type AdlPhase =
  | 'verifying' | 'waiting-book' | 'waiting-lag'
  | 'reconciling-pending' | 'restarting' | 'merging';
export interface AdlView {
  restoring?: boolean;
  restartNote?: string;
  capacity?: { symbol: string; qty: string; batches?: string; validUntil: number }[];
  exposure?: { symbol: string; qty: string; usd?: string; validUntil: number };
  stream?: 'off' | 'connecting' | 'live' | 'fallback';
  enabled: boolean;
  /** 账本和当前账户读数允许申请授权，确认时服务端重新核验。 */
  canArm: boolean;
  checkedAt: number | null;
  rankAt: number | null;
  ranks: AdlRank[];
  rankErrors: { symbol: string; message: string }[];
  symbols: string[];
  incident?: {
    symbol: string; at: number; qty: string; status: 'checking' | 'pending' | 'review' | 'done';
    message: string; target?: string; requested?: string; reduced?: string;
    orderType?: 'MARKET' | 'LIMIT'; tier?: 1 | 2 | 3; limitPrice?: string;
    batches?: number; maxBatches?: number; currentBatchQty?: string; stopReason?: string;
    phase?: AdlPhase; retryCount?: number; maxRetries?: number; nextRetryAt?: number;
    mergedEvents?: number; lastRetryReason?: string; notionalCapUsd?: string;
    discoveredAt?: number; firstSentAt?: number; completedAt?: number; slippageBps?: string;
  };
}
/** 全户只读巡检，无委托、可用额度或下单凭证。 */
export type MarginSnapshot = Pick<Account, 'at' | 'equity' | 'initialMargin' | 'maintenanceMargin' |
  'initialMarginRate' | 'maintenanceMarginRate'> & { positions: Record<string, PositionDetail> | null };

export interface CrossExClient {
  accountFees?(): Promise<import('./fees.ts').FeeSchedule>;
  marginSnapshot?(): Promise<MarginSnapshot>;
  /** 仅登录页面显式传 display。交易判断保留原始类型与严格同户校验。 */
  fundingPage?(from: number, to: number, page: number, closedSymbol?: string, mode?: 'display'): Promise<{
    rows: Record<string, unknown>[]; headers: HistoryPageHeaders;
  }>;
  /** 接口返回 429 后仍须等待的毫秒数。 */
  readBackoff?(): number;
  /** 上游没有该合约的排名时返回 null。 */
  adlRank?(symbol: string): Promise<AdlRank | null>;
  adlOrders?(from: number, to: number, symbols?: readonly string[]): Promise<AdlOrder[]>;
  adlDetail?(orderId: string): Promise<AdlOrder>;
  adlAccount?(opts?: { skipLeverage?: boolean; allowStaleOpen?: boolean }): Promise<AdlSnapshot>;
  openAdl?(symbols: string[], onOrder: (row: Record<string, unknown>) => void, lost: () => void,
    signal: AbortSignal, onCommon?: (row: Record<string, unknown>) => void): Promise<Pick<PrivateSocket, 'close' | 'alive' | 'uid'>>;
  account(watch?: ReadWatch, expected?: {
    owned: Record<LegacyVenue, string>;
    ownedBySymbol?: Record<string, string>;
    plan: Plan;
    closeAudit?: 'reduce' | 'restore';
  }, opts?: {
    skipLeverage?: boolean; allowTerminalRisk?: boolean; requireComplete?: boolean;
    /** 中断或过期的保活读取不得再写入组合账户快照。 */
    refreshActive?: () => boolean;
  }): Promise<Account>;
  history(watch?: ReadWatch): Promise<{
    orders: Order[];
    trades: Trade[];
    ordersTruncated?: boolean;
    tradesTruncated?: boolean;
  }>;
  historyPage?<K extends HistoryKind>(
    kind: K,
    venue: Venue,
    page: number,
    symbol?: string,
    onRows?: (rows: unknown) => void,
  ): Promise<HistoryPageReply<K extends 'orders' ? Order : Trade>>;
  place(intent: Intent, watch?: EvidenceWatch, ws?: PrivateSocket, dividendNative?: string): Promise<string>;
  cancel?(intent: Intent, orderId: string, watch?: EvidenceWatch, ws?: PrivateSocket): Promise<void>;
  openMaker?(notify: PrivatePush, lost: () => void): Promise<{ ws: PrivateSocket; prices: ExecutionPrices }>;
  /** 仅供已结原单人工复核，按成交窗口读取同户同合约的完整逐笔。 */
  settledTrades?(order: Order, watch: EvidenceWatch, peers: ReadBatch['capture']): Promise<Trade[]>;
  subscribe?(uid: string, notify: (data: unknown, trade: boolean) => void, lost: () => void): Promise<() => void>;
  lookup(intent: Intent, orderId?: string | null, watch?: EvidenceWatch): Promise<Order | null>;
  /** 仅供人工复核本批 KORU 拒单后的正成交，不能从历史行认领受理号。 */
  koruConflictTrades?(order: Order, sentAt: number, watch: EvidenceWatch, batch: ReadBatch): Promise<Trade[]>;
  proveMissing(intent: Intent, sentAt: number, watch?: EvidenceWatch, purpose?: 'unknown-ioc-handoff'): Promise<void>;
  setLeverage(venue: Venue, leverage: string, symbol?: string): Promise<void>;
}
export interface DividendMandate {
  /** 仅由 CrossEx 在手动预览时写入。 */
  confirmed?: { limitA: string; limitB: string; qtyB: string };
  nativeA?: string;
  eventId: string;
  route: string;
  terms: string;
  revision: number;
  binding: string;
  balance: boolean;
  navQtyRatio?: string;
  indexQtyRatio?: string;
  token?: string;
  parentId: string | null;
  deadline: number;
  exitAt: number;
  budget: number;
  cumulative: number;
}
export interface ExitConditions {
  days: 1 | 3 | 7;
  closeSpreadBps?: string;
  netProfitUsd?: string;
  negativePeriods?: number;
}
export interface Plan {
  exit?: ExitConditions;
  dividendMandate?: DividendMandate;
  korea?: KoreaRules;
  mode?: 'fok' | MakerMode;
  makerLeg?: MakerLeg;
  /** 仅通用 Maker/RPI 组合显式开启市价对冲时落盘为 'market'；缺省即限价 IOC，保持旧计划与摘要兼容。 */
  hedgeOrderType?: HedgeOrderType;
  action: 'open' | 'close';
  short: ShortVenue;
  pair?: PairConfig;
  qty: string;
  slice: string;
  intervalSec: number;
  spreadBps: string;
  slippageBps: string;
  capital: string;
  gateLeverage: string;
  shortLeverage: string;
  legALeverage?: string;
  legBLeverage?: string;
  feeBps: string;
  dividend: string;
}
export interface Preview {
  exitUntil?: number;
  previewId: string;
  expiresAt: number;
  plan: Plan;
  pricing: Pricing;
  account: Account;
}
export interface PendingHedge {
  batchId: string;
  gateFilled: string;
  gateAvgPrice: string;
  hedgedQty: string;
  startedAt: number;
  attempts: number;
  consecutiveRejects: number;
  lastKind?: 'spread' | 'rejected' | 'partial' | 'local-veto';
  lastReason?: string;
  /** 用户主动选择继续等价差，不受自动补腿的等待上限约束。 */
  manual?: boolean;
}
export type BalanceStrategy = 'reduce' | 'hedge';
export interface BalancePreview {
  previewId: string;
  expiresAt: number;
  revision: number;
  strategy: BalanceStrategy;
  venue: Venue;
  symbol?: string;
  side: 'BUY' | 'SELL';
  qty: string;
  reduceOnly: boolean;
  tif: 'FOK' | 'IOC';
  limitPrice: string;
  worstPrice: string;
  slippageBps: string;
  estimatedNotional: string;
  quoteCoin?: string;
  requiredMargin: string | null;
  residualSide: 'long' | 'short';
  residualVenue: Venue;
  residualSymbol?: string;
  shortVenue: ShortVenue;
  pair?: PairConfig;
  residualQty: string;
  account: Account;
}
export interface RepairDepth {
  symbol: string; side: 'BUY' | 'SELL'; bookAt: number;
  best: string; limit: string; requested: string; fillable: string; minimum: string;
}

type KoruReduction = { text: string; batch: string; reason: 'exhausted' | 'dust' };
type BookedKoruReduction = KoruReduction & { at: number; reduces: number };

export interface ManualBalanceProof {
  text: string;
  expected: string;
  intent?: string;
  /** 逐腿独立保留仓号与创建时间摘要，null 表示全户空仓。旧账缺失时不得从现场补录。 */
  identities?: Partial<Record<LegacyVenue, [string, string] | null>>;
  /** 空腿首次非零读数只用于否决异号，不能凭此确认原单成交或仓位归属。 */
  firstSeen?: [string, string];
  transition?: 'open' | 'flat';
  /** 查原号期间已见预期归零，若本次实际未成交则不能恢复原余仓。 */
  sawFlat?: true;
  conflict?: true;
}

export interface Job {
  /** 本次手动平衡原号与预期结果，核零或拒绝不会覆盖上次已确认的余仓。 */
  manualBalance?: ManualBalanceProof;
  /** 最近一次已核实的余仓，只用于核仓，不能授予自动交易权限。 */
  manualResidual?: ManualBalanceProof;
  /** 自动平仓修复原号摘要，全成入账后绑定交易所单号。仅用于核仓，不授予续跑或回补权限。 */
  autoCloseSource?: string;
  /** 无自动续跑授权的计划内原仓依据。不能作为重启后追加委托的授权。 */
  koruPlanBasis?: NonNullable<Job['autoResume']>['koruBasis'] & {
    /** 撤权时仍待核的自动补空。只供识别该原单，不授予后续交易权限。 */
    pausedHedge?: { text: string; gate: string; sentAt: number };
  };
  /** 人工全平交接留痕。原号无终态，不能作为已确认成交、拒绝或零成交。 */
  unknownIocHandoff?: { intent: Intent; sentAt: number; first: number; second: number };
  /** 仅当次进程内有效。触发后 validUntil 还受执行窗口约束。 */
  conditionalExit?: {
    binding: string; pair: string; positionVersion: string; baseA: string; baseB: string;
    legIdentities?: readonly [string, string];
    until: number; fundingCheckAt?: number; trigger?: { at: number; reason: string };
  };
  /** 仅供仍有持仓的组合回填委托。平仓任务替换开仓任务时保留，不能作为授权或进度。 */
  previousOpen?: Pick<Plan, 'mode' | 'makerLeg' | 'hedgeOrderType' | 'qty' | 'slice' | 'intervalSec' | 'spreadBps' |
    'slippageBps' | 'feeBps' | 'dividend' | 'korea'>;
  genericRepair?: import('./batch-rules.ts').GenericRepair;
  /** Display only. Never used to authorize execution or reconcile an order. */
  pushChecks?: { at: number; reason: string; result: string; count?: number; depth?: RepairDepth }[];
  makerStats?: MakerStats;
  openRetry?: { done: string; attempts: number; version?: number; accountCheck?: { positionVersion?: string }; checkAt?: number };
  hedgeCheck?: { beforeA: string; beforeB: string; maxA: string; targetB: string; capped?: boolean; firstAt?: number };
  /** 分批任务的自动续跑授权。人工暂停、停止、急停、改参数、换连接、ADL 或账本故障时删除。 */
  autoResume?: {
    attempts: number; until: number; done?: string; at?: number; nextAt?: number; tries?: number; reduces?: number;
    /** 只减回退与终态一同落盘。即使核仓前重启，也不得提前重开。 */
    lastReductionAt?: number;
    /** 自动只减和人工平衡同用 koru-br-，必须用已预扣的原号区分，不能从前缀猜测。 */
    koruReduction?: KoruReduction;
    /** 用户重新确认时已结清的只减原号，不属于新授权。 */
    koruPriorReduction?: string;
    /** 仅核仓、冷却和续跑检查全部通过后保留。新批首腿意图会替换 koruBasis。 */
    koruReleasedReduction?: BookedKoruReduction & {
      job: string; binding: string; until: number; done: string; id: string;
    };
    /** 只在本笔自动补齐明确未发或按原号核零后计次，人工平衡同前缀不计。 */
    koruHedge?: string;
    residual?: string; residualAt?: number; checkingConflict?: true; generic?: true;
    // 仅新版启动或继续确认授予，旧任务重启不能从计划参数推断。
    continuousRepriceUntil?: number;
    // KORU 首腿意图与本批原仓依据。只减独立于可选的买开授权，不从恢复时的现仓补录。
    koruBasis?: {
      job: string; binding: string; pair: string; action: Plan['action']; until: number;
      text: string; before: string; done: string; gate?: string; short?: string;
      flatGate?: boolean; flatShort?: boolean; gateRevoked?: true;
      /** 人工确认的等价差补对冲只绑定该批，不授予自动补齐、回补或只减。 */
      manualBatch?: string;
      /** 仅首次建空的在途 IOC。Gate 挂单的 pendingAt 不能作该子单的发送时间。 */
      firstIoc?: { text: string; sentAt: number };
      /** 原号已结算，首次建空仍待核仓。未证实发送资格时只能人工处理。 */
      shortCheck?: { text: string; id: string; gate: string; sentAt: number | null };
      /** 本批首份非空回报只能否决认仓。null 表示身份缺失、变化或再度归零。 */
      firstShort?: { text: string; identity: string | null };
      /** 截断列表仅存非空原仓的反证。单项摘要独立核对，null 表示已确认冲突。 */
      positionVeto?: Partial<Record<LegacyVenue, [string, string] | null>>;
      id?: string; filled?: string; gateAt?: number; shortAt?: number; reduced?: string;
      /** 在途标记结算后仍须能核验本批只减冷却和补齐核零计次。 */
      bookedReduction?: BookedKoruReduction;
      bookedHedgeZero?: { text: string; tries: number; residual: string };
    };
    // 仅新版平仓确认授予。base 为确认时的等股仓位加已平量，重启不能从现仓推算。
    restoreClose?: {
      binding: string; until: number; base: string; done: string; sent: number;
      reading?: true;
      limits?: { at: number; value: string }[];
    };
  };
  /** 单批只减平仓的追价确认。仅当前运行有效，不允许自动续跑或修复残腿。 */
  singleCloseRepriceUntil?: number;
  /** 同一进度已按原号结清的连续首腿未知拒单。核仓与重启不重置。 */
  unknownRejects?: { done: string; count: number };
  chaseCount?: number;
  exitTriggered?: boolean;
  id: string;
  plan: Plan;
  status: 'running' | 'paused' | 'review' | 'completed' | 'stopped';
  message: string;
  done: string;
  startOwned?: string;
  batches: number;
  nextAt: number | null;
  createdAt: number;
  validUntil: number;
  updatedAt: number;
  pending: Intent | null;
  pendingHedge?: PendingHedge | null;
  ioc?: Intent | null;
  makerFilled?: string;
  stopRequested?: boolean;
  lastOrders: Order[];
}
export type EntryBasisUnavailableReason = 'unverified' | 'missing-basis' | 'history-truncated' | 'repair-adjusted';
export interface PortfolioEntryBasis {
  avgPriceA: string;
  avgPriceB: string;
  spreadBps: string | null;
  spreadUnavailableReason?: 'cross-quote' | 'non-spread-pair';
}
export interface PortfolioLimits { concurrency: number; maxTotalUsd: string; maxPairUsd: string }
/** 仅供页面试算。已结清委托实收，正数为扣费，负数为返佣。 */
export interface FeeSample {
  symbol: string;
  role: MakerMode | 'taker';
  coin: string;
  bps: string;
  at: number;
}
export const FEE_SAMPLE_TTL = 24 * 3600_000;
export const ACCOUNT_FEE_TTL = 5 * 60_000;
export interface AccountFees {
  bindingVersion: string;
  at: number;
  entries: (Pick<FeeSample, 'symbol' | 'role' | 'bps'> & { source: 'special' | 'default' })[];
}
export interface PortfolioRow {
  dividendOwned?: boolean;
  pendingLeverage?: boolean;
  key: string;
  pair: PairConfig;
  saved: boolean;
  revision: number;
  ownedA: string;
  ownedB: string;
  job: Job | null;
  residual: boolean;
  pending: boolean;
  adl: boolean;
  rebalance: boolean;
  reservedUsd: string;
  exposureUsd: string | null;
  pnlUsd: string | null;
  realizedByCoin?: Record<string, string> | null;
  feesByCoin?: Record<string, string> | null;
  /** 独占持仓的本轮数据，不能与跨轮次的累计交易损益相加。 */
  holding?: {
    at: number;
    fundingUsd: string;
    cycle?: { from: number; grossUsd: string; feesUsd: string };
  };
  entryBasis?: PortfolioEntryBasis | null;
  entryBasisUnavailableReason?: EntryBasisUnavailableReason;
  /** 仅用于持仓展示。成交回放不全时保留本组成本参考，不能证明本轮成交或净收益。 */
  entryCostReference?: PortfolioEntryBasis & { costAt: number };
  spreadBps: string | null;
  at: number | null;
  notice: string | null;
}
export interface PortfolioView {
  authorizationEpoch?: number;
  handoffVersion?: number;
  full?: boolean;
  version: number;
  limits: PortfolioLimits;
  reservedUsd: string;
  exposureUsd: string | null;
  pairs: PortfolioRow[];
}
export interface State {
  /** 仅供已登录页面的跨组冲突交接，不能替代实盘读数。 */
  conflictUid?: string;
  /** 分仓被拒时仅供页面核对的全户读数。不是本组份额，不含可用额度。 */
  portfolioConflict?: {
    reason: 'evidence' | 'pending' | 'order' | 'ambiguous';
    peerKey?: string;
    pairKey: string;
    at: number;
    equity: string;
    qtyA: string;
    qtyB: string;
  };
  portfolio?: PortfolioView;
  accountFees?: AccountFees;
  feeSamples?: { bindingVersion: string; entries: FeeSample[] };
  adl?: AdlView;
  now: number;
  sessionScope: string;
  revision: number;
  configured: boolean;
  bindingVersion: string;
  leverageBlocked: string | null;
  /** Only the selected contract's peer conflicts apply. Settlement uses the original request. */
  leverageConflicts?: Record<string, string[]>;
  pendingLeverage: { venue: Venue; symbol?: string; target: string; requestedAt: number; requestId: string } | null;
  absentAfter: number | null;
  conflictHandoffAfter?: number | null;
  unknownIocHandoffAfter?: number | null;
  /** 在途批次不能直接停。只有服务端识别的旧均价争议可申请带仓核验。 */
  reviewBatch?: 'unsettled' | 'pepe' | 'precision' | 'pending-close';
  reviewBlock?: 'identity' | 'amount' | 'progress' | 'conflict' | 'residual' | 'orders' | 'scope';
  /** 本组可单独申请人工全平交接。服务端仍须检查原号与两次全户实仓。 */
  flatKoruHandoff?: true;
  /** 只减成交后原仓身份待核，区别于旧批次缺少拒单原号。仅供确认提示。 */
  flatKoruBalance?: true;
  pendingFill: string;
  pendingId: string | null;
  pendingPositive: boolean;
  pendingConflict: boolean;
  iocId?: string | null;
  iocFill?: string;
  iocPositive?: boolean;
  iocConflict?: boolean;
  market: Market;
  account: Account | null;
  accountError: string | null;
  historyError: string | null;
  historyLoaded?: boolean;
  historyRepairBatches?: Record<string, string>;
  hedgeQuality?: import('./hedge-quality.ts').HedgeQuality;
  orders: Order[];
  trades: Trade[];
  ordersTruncated?: boolean;
  tradesTruncated?: boolean;
  owned: Record<LegacyVenue, string>;
  ownedBySymbol?: Record<string, string>;
  pnlCalibrations?: Record<string, PositionPnlCalibration>;
  activePair?: PairConfig;
  ownedPair?: PairConfig;
  rebalance?: RebalanceStatusView;
  job: Job | null;
  balanceCloseReview?: boolean;
  /** 服务端仍会自动核清并续跑该任务。 */
  autoRecovering?: boolean;
  notice: string | null;
}
export interface Receipt {
  message: string;
  jobId?: string;
  /** 仅本次手动调仓的全部切片全成、原号与实仓均核清且对齐时签发。 */
  verifiedRebalance?: { requestId: string; pairKey: string; orderIds: string[] };
}
export type Control = 'pause' | 'edit-plan' | 'resume' | 'resume-hedge' | 'stop' | 'reconcile' | 'handoff' | 'archive-missing' | 'resolve-conflict' | 'handoff-conflict';
