// 预测型 Hyperliquid（Entropy io / XYZ / HL 主盘永续）ALO 挂单 + Lighter 快腿 IOC 对冲模块运行时宿主（docs/dexspread.md 第 66 节 M1/M2）：
// - 管理跨场所配对发现（Lighter / RH 对 Entropy io、XYZ 与 HL 主盘 + Binance 领先流映射）、槽位阻塞判定与分场所 Maker 费率模型（D1 仅 Entropy 计 T3 130% 返佣）；
// - 观察模式（observe）驱动高保真模拟盘（maker-paper.ts）；
// - M2 实盘模式（live）驱动基于 cloid 的 tif:'Alo' 挂单、cancelByCloid 撤单、私有 WS orderUpdates + userFills 增量对冲、断线原号 REST 有界对账、
//   动态 BBO 深度微切片（15% Top1 / 8% Top3）、整点 :58:30–:01:30 UTC 防毒护盾、[00m..04m] 顺资费禁主动 Taker 平仓（L084 止损/守护/ADL 100% 豁免）与 ADL 对侧三档保护限价 reduceOnly IOC 同步减仓；
// - 严格遵守 R3 幂等状态机（发单前落盘、cumFilledQty - hedgedQty 防重对冲 L212、查无转 pending_reconcile 查后现读持仓核销 L039/L054/L091/L093、同账户锁 L205）。
import { randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { writeDexChange, type DexCommandWrite } from '../dex/command-write.ts';
import { dailyNetView } from './daily-net.ts';
import type { GuardianMakerTarget } from './margin-guardian.ts';
import type { TimedTopQuote } from './binance-scalp-feed.ts';
import {
  ENTROPY_T3_REBATE_RATE,
  entropyTier3Fee,
  entropyTier3MakerFee,
} from './entropy-cost.ts';
import type { HyperliquidAloTrader } from './entropy-exec.ts';
import { VarLighterError } from './errors.ts';
import type { DepthSnapshot, HyperliquidStream, LiveStream, MarketTrade } from './feeds.ts';
import {
  HL_ADL_MAX_ATTEMPTS,
  classifyHlOpenOrdersForSettledLag,
  planCounterpartyAdlReduceIoc,
  scrubHlPrivate,
  selectHlAdlTier,
  type HlOpenOrderEntry,
  type HlOrderUpdateEvent,
  type HlUserFillEvent,
  type HlUserFillsWindowResult,
  type SettledOwnHlOrder,
} from './hl-private.ts';
import { createMakerPaperSimulator, type MakerPairMarketContext } from './maker-paper.ts';
import {
  BASIS_STRUCTURAL_WARMUP_MS,
  checkHedgeEdgeCancelForOrder,
  checkToxicCancelForOrder,
  computeEntropyLagMs,
  computeMakerMinExecSpec,
  computeToxicFairBufferBps,
  effectiveFreshAt,
  evaluateMakerPostSettlementTakerFreeze,
  evaluateMakerSignal,
  evaluateSettlementClockShield,
  hyperliquidTickAt,
  shouldRequote,
  vwapByQty,
  type MakerQuoteCandidate,
} from './maker-signal.ts';
import {
  DEFAULT_MAKER_PAIR,
  MAKER_ACTIVE_KEY,
  MAKER_CLIENT_ID_MAX,
  MAKER_CLIENT_ID_MIN,
  MAKER_CONFIG_KEY,
  MAKER_LIVE_STATE_KEY,
  MAKER_ORDERS_RETENTION_DAYS,
  MAKER_POST_UNWIND_FREEZE_SEC,
  MAKER_RUNTIME_KEY,
  MAKER_SINCE_KEY,
  MAKER_SLOW_VENUES,
  MAKER_SLOW_VENUE_NAMES,
  MAKER_TELEMETRY_DEFAULT_HOURS,
  MAKER_TELEMETRY_DEFAULT_LIMIT,
  MAKER_TELEMETRY_MAX_HOURS,
  MAKER_TELEMETRY_MAX_LIMIT,
  MAKER_TELEMETRY_MAX_SCAN,
  MAKER_TRADES_RETENTION_DAYS,
  isMakerSlowVenue,
  loadMakerConfig,
  makerSlowCoinOf,
  normalizeMakerSlowVenue,
  parseMakerConfig,
  parseMakerPairKey,
  type CanonicalMakerSlowVenue,
  type MakerAdlIncidentSummary,
  type MakerCandidateM2Ext,
  type MakerConfig,
  type MakerFunnelStats,
  type MakerHedgeSlipDist,
  type MakerHedgeVenue,
  type MakerLiveStatusSummary,
  type MakerMarkoutStats,
  type MakerOrderRecord,
  type MakerOrderRole,
  type MakerPosition,
  type MakerSettlementShieldStatus,
  type MakerSide,
  type MakerSlowVenue,
  type MakerTradeRecord,
  type MakerViewM2Ext,
} from './maker-types.ts';
import {
  IDENTITY_MAX_GAP_BPS,
  LIVE_VENUES,
  VENUE_NAMES,
  comboPairs,
  pairUnitProblem,
  type Combo,
  type LiveVenue,
  type MarketSpec,
  type PairInfo,
} from './model.ts';
import {
  ORDER_EXPIRY_MS,
  cloidOf,
  type OrderOutcome,
  type ResolveOutcome,
  type UnconfirmedOrder,
  type OrderStatusInspect,
  type VenueOrder,
} from './orders.ts';
import { rememberOrderEvidence } from './live-recovery.ts';
import { floorTo, roundHyperliquidPrice, roundTo } from './plan.ts';
import type { StoredEntropyFeeSnapshot, VarLighterStore } from './store.ts';
import type {
  LeadRefCatalogEntry,
  MakerCandidateView,
  MakerFeeModelView,
  MakerTelemetryView,
  MakerView,
  ScalpLiveView,
} from './views.ts';

const RETRY_QUEUE_MAX = 64;
const STATE_FLUSH_INTERVAL_MS = 1_000;
const TIMER_STEP_MS = 100;
const VIEW_STATS_CACHE_MS = 5_000;
const FEE_SNAPSHOT_CACHE_MS = 1_000;
const DEFAULT_LIVE_ACTION_TIMEOUT_MS = 6_000;
const DEFAULT_ABSENT_CLEAR_EXPIRY_MS = 15_000;
const RECONCILE_MIN_INTERVAL_MS = 1_500;
const LIVE_HEDGE_MAX_RETRIES = 4;
const LIVE_EMERGENCY_MAX_RETRIES = 5;
const SEEN_FILL_TIDS_LIMIT = 512;
const PROCESSED_ADL_TIDS_LIMIT = 512;
const SETTLED_HL_ORDERS_LIMIT = 128;
const QTY_EPS = 1e-12;
// 实际成交保留场所支持的最高数量精度。共享步长只约束新委托。
const LIVE_FILL_DECIMALS = 8;
const MAX_ORIGINAL_IOC_QUERIES = 16;

function roundNear(val: number, decimals: number): number {
  const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(decimals)));
  return Math.round((val + Number.EPSILON) * factor) / factor;
}

/** 兼容主盘扩展 MarketSpec<'hl'> 与现有 MarketSpec<VenueId> 的宽化入参类型。 */
export type HlMainMarketInput = Omit<MarketSpec, 'venue'> & { readonly venue: string };

export interface MakerHlMainAdapter {
  getMarkets: () => readonly HlMainMarketInput[];
  getMarket?: (symbol: string) => HlMainMarketInput | undefined;
  getStream: () => LiveStream | null;
  isDepthSubscribed: (marketId: number) => boolean;
  isDepthSlotFull: () => boolean;
}

export interface MakerLiveHedgeTrader {
  place(order: VenueOrder, signalFor: () => AbortSignal): Promise<OrderOutcome>;
  resolve?(order: VenueOrder, sentAt: number, signalFor: () => AbortSignal): Promise<ResolveOutcome>;
  boundAccountOf?(clientId: number): number | null;
}

export interface MakerLiveAccountOccupancy {
  accountId: string;
  venue: CanonicalMakerSlowVenue | MakerHedgeVenue;
  symbol: string;
  pairKey: string;
  reason: 'active_order' | 'pending_reconcile' | 'in_flight_hedge' | 'open_position' | 'adl_incident';
}

export interface MakerLiveExecutionDeps {
  /** 返回慢腿（entropy / xyz / hl 主盘）实盘 ALO 交易连接器；未配置私钥或未就绪时返回 null。 */
  getSlowTrader: (venue: CanonicalMakerSlowVenue) => HyperliquidAloTrader | null;
  /** 返回快腿（Lighter 0.00 bps standard 账户 / RH）实盘 IOC 对冲连接器；未就绪时返回 null。 */
  getHedgeTrader: (venue: MakerHedgeVenue) => MakerLiveHedgeTrader | null;
  /** 返回场所当前绑定的稳定账户标识（用于 L205 同 UID/同账户锁；缺省按场所槽位隔离）。 */
  accountIdOf?: (venue: CanonicalMakerSlowVenue | MakerHedgeVenue) => string | null;
  /** L205 跨引擎互斥检查：当自适应套利 / Scalp / RWA / 双挂单正占用同一 (accountId, venue, symbol) 时返回阻塞原因。 */
  externalBlocker?: (check: {
    pairKey: string;
    slowVenue: CanonicalMakerSlowVenue;
    slowAccountId: string;
    slowSymbol: string;
    hedgeVenue: MakerHedgeVenue;
    hedgeAccountId: string;
    hedgeSymbol: string;
    reduceOnly?: boolean;
  }) => string | null;
  /** 核查慢腿（Hyperliquid / Entropy / XYZ）活跃挂单列表中是否仍存在本单（L039 / L212：返回 true 阻断查无归档，null 表示暂不可读）。 */
  hasSlowOpenOrder?: (
    venue: CanonicalMakerSlowVenue,
    cloid: string,
    oid: number | null,
    signal: AbortSignal,
  ) => Promise<boolean | null>;
  /** 读取发单前已缓存的最新快腿全账户新鲜持仓快照（多正空负，不含异步等待；用于 L039/L054/L091 原号查无的全账户无变化证明）。 */
  peekFreshHedgeAccountBaseline?: (
    venue: MakerHedgeVenue,
    symbol: string,
    nowMs: number,
  ) => { qty: number; at: number } | null;
  /** 快腿原号查无（absent）允许核销的最短过期时间毫秒（缺省取 ORDER_EXPIRY_MS[venue]）。 */
  hedgeOrderExpiryMs?: (venue: MakerHedgeVenue) => number;
  /** 断线重连或原号查无（unknownOid）时有界读取 Hyperliquid userFillsByTime（L039 / L093）。 */
  fetchSlowFillsWindow?: (opts: {
    venue: CanonicalMakerSlowVenue;
    startTime: number;
    endTime: number;
    knownOwnCloids: ReadonlySet<string>;
    signal: AbortSignal;
  }) => Promise<HlUserFillsWindowResult>;
  /** 异步查单/查成交完成后，现读慢腿最新真实持仓（多正空负，空仓为 0，失败返回 null，遵守 L054 / L091）。 */
  readSlowPosition?: (
    venue: CanonicalMakerSlowVenue,
    symbol: string,
    signal: AbortSignal,
  ) => Promise<{ qty: number; at: number } | null>;
  /** 现读快腿最新真实持仓（多正空负，空仓为 0，失败返回 null，用于未知对冲恢复与 ADL 同步减仓核验 L054 / L091）。 */
  readHedgePosition?: (
    venue: MakerHedgeVenue,
    symbol: string,
    signal: AbortSignal,
  ) => Promise<{ qty: number; at: number } | null>;
  /** 实际绑定的账号集。配置异常不可退化为单号。 */
  hedgeAccountIndices?: (venue: MakerHedgeVenue) => readonly number[] | null;
  /** 多分片 Lighter 模式下现读每个账户的真实持仓（含零仓），用于归属恢复和人工交接。 */
  readHedgeShardPositions?: (
    venue: MakerHedgeVenue,
    symbol: string,
    signal: AbortSignal,
  ) => Promise<Record<number, number> | null>;
  /** 已订阅就绪的私有流连接数（仅状态透出，断流绝不阻断 L084 撤单与减险）。 */
  privateStreamsConnected?: () => number;
  /** 单次实盘请求超时毫秒（默认 6000ms）。 */
  actionTimeoutMs?: number;
  /** 原号查无（absent）允许结合完整零成交与查后现读持仓核销的最短订单存活毫秒（默认 15000ms）。 */
  absentClearExpiryMs?: number;
  /** 快腿 Lighter IOC 对冲基础保护滑点上限（bps，默认 35 bps）。 */
  hedgeMaxSlippageBps?: number;
}

export interface MakerEngineOptions {
  store: VarLighterStore;
  now: () => number;
  monoNow: () => number;
  log: (line: string) => void;
  getVenueMarkets: (venue: LiveVenue) => readonly MarketSpec[];
  getVenueMarket: (venue: LiveVenue, symbol: string) => MarketSpec | undefined;
  getStream: (venue: LiveVenue) => LiveStream | null;
  isDepthSubscribed: (venue: LiveVenue, marketId: number) => boolean;
  isDepthSlotFull: (venue: LiveVenue) => boolean;
  /** Hyperliquid 主盘永续（hl / hl-main）可选行情与目录宿主钩子（未注入且 LiveVenue 含 hl 时自动回退通用钩子）。 */
  hlMain?: MakerHlMainAdapter;
  /** M2 实盘执行依赖（未注入或无可用交易器时自动保持 M1 观察模式门禁）。 */
  live?: MakerLiveExecutionDeps;
  streamsRunning: () => boolean;
  pairsSnapshot: () => readonly PairInfo[];
  feeSnapshot: () => StoredEntropyFeeSnapshot | null;
  /** 校验非主 Entropy 慢腿（xyz / hl）是否与主 Entropy 费率快照共用同一钱包地址；不同钱包时禁止混用 VIP userFees 快照。 */
  canShareEntropyFeeSnapshot?: (slowVenue: CanonicalMakerSlowVenue, snap: StoredEntropyFeeSnapshot) => boolean;
  fallbackEntropyFeeBps: (market: MarketSpec) => number | null;
  hedgeVenueFeeBps: (venue: 'lighter' | 'rh', market: MarketSpec) => number;
  binanceFeed: {
    top(sym: string, t: number): TimedTopQuote | null;
    isSubscribed(sym: string): boolean;
    matchMakerSymbol(entropySymbol: string): LeadRefCatalogEntry | null;
    /** O(1) 轻量连接存活时刻，热路径优先使用以避免 status() 内 lagStatus 排序阻塞事件循环。 */
    streamAliveAt?(t: number): number | null;
    status(): ScalpLiveView['leadFeed'];
  };
  onConfigOrStateChanged: () => void;
}

interface CandidateEntry {
  pairKey: string;
  symbol: string;
  hedgeVenue: 'lighter' | 'rh';
  hedgeSymbol: string;
  slowVenue: CanonicalMakerSlowVenue;
  rawSlowVenue: MakerSlowVenue;
  entropySymbol: string;
  hedgeSpec: MarketSpec;
  entropySpec: MarketSpec;
  binanceMatch: LeadRefCatalogEntry | null;
}

/** 已先按来源腿记账。原号查回成交时只扣另一腿，按事件前的成本分摊。 */
interface ReductionBasis {
  source: 'slow' | 'hedge';
  positionId: string;
  slowAccountId: string;
  hedgeAccountId: string;
  qty: number;
  gross: number;
  rebate: number;
  net: number;
  price: number;
  slowGrossBps: number;
  slowNetBps: number;
  hedgeBps: number;
}

interface PendingHedge {
  autoQueries?: number;
  side?: MakerSide;
  limit?: number;
  expectedPrice?: number;
  clientId: number;
  qty: number;
  sentAt: number;
  accountIndex?: number;
  /** 仅作反证，不计入 hedgedQty / reducedQty。 */
  observedFilledQty?: number;
  absenceBlocked?: true;
}

function isReductionBasis(raw: unknown): raw is ReductionBasis {
  return isRecord(raw) && (raw.source === 'slow' || raw.source === 'hedge')
    && typeof raw.positionId === 'string' && typeof raw.slowAccountId === 'string' && typeof raw.hedgeAccountId === 'string'
    && [raw.qty, raw.price, raw.gross, raw.rebate, raw.net, raw.slowGrossBps, raw.slowNetBps, raw.hedgeBps].every(Number.isFinite);
}

function isReductionIntent(raw: unknown): raw is PendingHedge {
  return isRecord(raw) && Number.isSafeInteger(raw.clientId) && (raw.side === 'buy' || raw.side === 'sell')
    && typeof raw.qty === 'number' && raw.qty > 0 && Number.isFinite(raw.qty)
    && typeof raw.sentAt === 'number' && raw.sentAt > 0 && Number.isFinite(raw.limit)
    && (raw.accountIndex === undefined || Number.isSafeInteger(raw.accountIndex));
}

interface LiveAdlIncident extends MakerAdlIncidentSummary {
  basis?: ReductionBasis;
  sourceQty?: number;
  pendingHedge?: PendingHedge;
  pendingSlow?: PendingHedge;
}

/** 人工核验期间不拦截原号查单。原对象可能被回调原地更新，故同时固定引用和证据值。 */
function snapshotPendingHedge(pending: PendingHedge | null | undefined) {
  if (!pending) return (current: PendingHedge | null | undefined) => current !== pending;
  const { clientId, sentAt, qty, accountIndex, absenceBlocked, observedFilledQty } = pending;
  return (current: PendingHedge | null | undefined) => current !== pending
    || current.clientId !== clientId || current.sentAt !== sentAt || current.qty !== qty
    || current.accountIndex !== accountIndex || current.absenceBlocked !== absenceBlocked
    || current.observedFilledQty !== observedFilledQty;
}

interface LiveInFlightHedge extends PendingHedge {
  venue: MakerHedgeVenue;
  symbol: string;
  side: MakerSide;
  limitPrice: number;
  expectedPx: number;
  reduceOnly: boolean;
  role: MakerOrderRole;
  fillPriceE: number;
  status: 'sending' | 'unknown';
  preSendHedgePosQty: number | null;
  preSendAccountBaseline?: { qty: number; at: number; clean: boolean } | null;
  queryPause?: { clientId: number; note: string };
  absentStreak?: number;
  lastQueryAt?: number | null;
  reason: string | null;
}

interface LiveInFlightUnwind {
  basis?: ReductionBasis;
  pendingSlow?: PendingHedge;
  slices?: (PendingHedge & { filledQty: number })[];
  pairKey: string;
  positionId: string;
  slowVenue: CanonicalMakerSlowVenue;
  slowSymbol: string;
  hedgeVenue: MakerHedgeVenue;
  hedgeSymbol: string;
  reason: string;
  startedAt: number;
  closeQty: number;
  slowClientId: number;
  slowStatus: 'sending' | 'done' | 'unknown';
  slowFilledQty: number;
  slowAvgPx: number | null;
  hedgeClientIds: number[];
  pendingHedge?: PendingHedge;
  hedgeStatus: 'idle' | 'sending' | 'done' | 'unknown' | 'partial';
  hedgedQty: number;
  note: string | null;
}

type OpeningAdlEvidence = Pick<HlUserFillEvent,
  'tid' | 'coin' | 'slowVenue' | 'symbol' | 'side' | 'time' | 'isSnapshot' | 'isAdl' | 'adlReducedQty' | 'receivedAt'>;

interface LiveManagedOrder {
  record: MakerOrderRecord;
  clientId: number;
  cloid: string;
  oid: number | null;
  slowVenue: CanonicalMakerSlowVenue;
  slowAccountId: string;
  slowSymbol: string;
  slowCoin: string;
  hedgeVenue: MakerHedgeVenue;
  hedgeAccountId: string;
  /** 随发单意图落盘。旧版的 hedgeAccountId 已覆盖完整分片集合。 */
  hedgeIndices?: number[];
  /** 核零归档后新见的矛盾，不允许后一次空答覆盖。 */
  archiveConflict?: string;
  hedgeSymbol: string;
  reduceOnly: boolean;
  reducePositionId: string | null;
  sharedSizeDecimals: number;
  minExecQty: number;
  cumFilledQty: number;
  fillQuoteSum: number;
  hedgedQty: number;
  /** ADL 冲突后已扣慢腿、尚未配对的平仓增量，不作为快腿成交。 */
  manualSlowClosedQty?: number;
  hedgedQuoteSum: number;
  hedgedSlipWeightedSum: number;
  seenFillTids: number[];
  /** 已保存的逐笔编号独立计量，不把聚合回报或旧快照下界作为逐笔起点。 */
  tidFilledQty: number;
  firstSlowFillAt?: number;
  /** 取窗中到达的首仓 ADL。与同一订单一起持久化，核清源时前不消耗事件编号。 */
  pendingOpeningAdls?: OpeningAdlEvidence[];
  tidQuoteSum: number;
  creditedSlowQuote: number;
  exactFillCost?: boolean;
  fillCheckPending?: boolean;
  /** 旧快照可能曾将聚合量和逐笔量相加。独立核实前禁止按旧差额发新号。 */
  unverifiedLegacyFill?: boolean;
  inFlightHedge: LiveInFlightHedge | null;
  hedgeRetries: number;
  slowGrossFeeBps: number;
  slowRebateRate: number;
  slowNetFeeBps: number;
  hedgeTakerFeeBps: number;
  preOrderSlowPosQty: number | null;
  absentStreak: number;
  lastAbsentCheckAt?: number | null;
  slowTerminal: boolean;
  reconcileNote: string | null;
  lastReconcileAt: number | null;
}

interface PersistedMakerLiveState {
  nextClientId: number;
  /** 最早尚未完整读回的私有流断线时间，含已发出的历史查询。 */
  reconnectSince?: number;
  /** 内部恢复证据，不能以晚到的快腿确认时间代替慢腿初次成交。 */
  entryEvidence?: { pairKey: string; positionId: string; orderId: string; accountId: string; hedgeAccountId?: string; at: number; pendingCost?: LiveManagedOrder }[];
  orders: LiveManagedOrder[];
  positions: MakerPosition[];
  adlIncidents: LiveAdlIncident[];
  processedAdlTids: number[];
  processedCounterpartyAdlIds: string[];
  settledOrders: SettledOwnHlOrder[];
  /** 已核零，不再参与活动单的撤单、对冲或漏斗统计。保留至明确的人工复核提交。 */
  attentionOrders: LiveManagedOrder[];
  handoffAt?: Record<string, number>;
  attentionByPair: Record<string, string>;
  inFlightUnwinds?: Record<string, LiveInFlightUnwind>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function coerceMarketSpec(spec: HlMainMarketInput): MarketSpec {
  const validVenue: MarketSpec['venue'] = spec.venue === 'xyz' || spec.venue === 'lighter' || spec.venue === 'rh' || spec.venue === 'var'
    ? spec.venue
    : 'entropy';
  return { ...spec, venue: validVenue };
}

function summarizeMarkouts(orders: readonly MakerOrderRecord[]): MakerMarkoutStats {
  let c1 = 0, s1 = 0, c3 = 0, s3 = 0, c10 = 0, s10 = 0;
  let cl1 = 0, sl1 = 0, cl3 = 0, sl3 = 0, cl10 = 0, sl10 = 0;
  for (const o of orders) {
    if (o.status !== 'filled' && o.status !== 'filled_during_cancel') continue;
    if (typeof o.markout1sBps === 'number' && Number.isFinite(o.markout1sBps)) { c1++; s1 += o.markout1sBps; }
    if (typeof o.markout3sBps === 'number' && Number.isFinite(o.markout3sBps)) { c3++; s3 += o.markout3sBps; }
    if (typeof o.markout10sBps === 'number' && Number.isFinite(o.markout10sBps)) { c10++; s10 += o.markout10sBps; }
    if (typeof o.markoutL1sBps === 'number' && Number.isFinite(o.markoutL1sBps)) { cl1++; sl1 += o.markoutL1sBps; }
    if (typeof o.markoutL3sBps === 'number' && Number.isFinite(o.markoutL3sBps)) { cl3++; sl3 += o.markoutL3sBps; }
    if (typeof o.markoutL10sBps === 'number' && Number.isFinite(o.markoutL10sBps)) { cl10++; sl10 += o.markoutL10sBps; }
  }
  return {
    count1s: c1,
    avg1sBps: c1 > 0 ? s1 / c1 : null,
    count3s: c3,
    avg3sBps: c3 > 0 ? s3 / c3 : null,
    count10s: c10,
    avg10sBps: c10 > 0 ? s10 / c10 : null,
    avgLighter1sBps: cl1 > 0 ? sl1 / cl1 : null,
    avgLighter3sBps: cl3 > 0 ? sl3 / cl3 : null,
    avgLighter10sBps: cl10 > 0 ? sl10 / cl10 : null,
  };
}

function summarizeHedgeSlip(orders: readonly MakerOrderRecord[]): MakerHedgeSlipDist {
  const vals: number[] = [];
  let sum = 0;
  for (const o of orders) {
    if ((o.status === 'filled' || o.status === 'filled_during_cancel')
      && typeof o.hedgeSlipBps === 'number' && Number.isFinite(o.hedgeSlipBps)) {
      vals.push(o.hedgeSlipBps);
      sum += o.hedgeSlipBps;
    }
  }
  if (!vals.length) return { n: 0, avgBps: null, p50Bps: null, p90Bps: null };
  vals.sort((a, b) => a - b);
  const pick = (p: number) => vals[Math.min(vals.length - 1, Math.floor((vals.length - 1) * p))]!;
  return {
    n: vals.length,
    avgBps: sum / vals.length,
    p50Bps: pick(0.5),
    p90Bps: pick(0.9),
  };
}

function summarizeFunnelFromOrders(orders: readonly MakerOrderRecord[]): MakerFunnelStats {
  let submitted = 0, aloRejected = 0, placed = 0, canceled = 0, filledNormal = 0, filledDuringCancel = 0, touchWithoutFill = 0;
  for (const o of orders) {
    submitted++;
    if (o.status === 'alo_rejected') { aloRejected++; continue; }
    if (o.restingAt !== null) placed++;
    if (o.status === 'canceled') {
      canceled++;
      if (o.touched) touchWithoutFill++;
    } else if (o.status === 'filled') {
      filledNormal++;
    } else if (o.status === 'filled_during_cancel') {
      filledDuringCancel++;
    }
  }
  const denom = canceled + filledDuringCancel;
  return {
    submitted,
    aloRejected,
    placed,
    canceled,
    filledNormal,
    filledDuringCancel,
    touchWithoutFill,
    cancelEscapeRate: denom > 0 ? canceled / denom : null,
  };
}

function parseIntBound(raw: string | null | undefined, min: number, max: number, fallback: number): number {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (!/^\d{1,5}$/.test(raw)) return fallback;
  const val = Number(raw);
  return Number.isSafeInteger(val) && val >= min && val <= max ? val : fallback;
}

function loadPersistedLiveState(raw: unknown): PersistedMakerLiveState {
  const empty: PersistedMakerLiveState = {
    nextClientId: MAKER_CLIENT_ID_MIN,
    orders: [],
    attentionOrders: [],
    positions: [],
    adlIncidents: [],
    processedAdlTids: [],
    processedCounterpartyAdlIds: [],
    settledOrders: [],
    attentionByPair: {},
    inFlightUnwinds: {},
  };
  if (!isRecord(raw)) return empty;
  const nextId = typeof raw.nextClientId === 'number'
    && Number.isSafeInteger(raw.nextClientId)
    && raw.nextClientId >= MAKER_CLIENT_ID_MIN
    && raw.nextClientId <= MAKER_CLIENT_ID_MAX + 1
    ? raw.nextClientId
    : MAKER_CLIENT_ID_MIN;
  const isLiveManagedOrder = (o: unknown): o is LiveManagedOrder =>
    isRecord(o) && isRecord(o.record) && typeof o.cloid === 'string' && typeof o.clientId === 'number';
  const isMakerPosition = (p: unknown): p is MakerPosition =>
    isRecord(p)
    && typeof p.id === 'string'
    && typeof p.pairKey === 'string'
    && typeof p.qty === 'number'
    && (
      p.qty > 0
      || (typeof p.hedgedQty === 'number' && p.hedgedQty > 0)
      || (typeof p.attentionReason === 'string' && p.attentionReason.trim().length > 0)
    );
  const isMakerAdlIncident = (a: unknown): a is LiveAdlIncident =>
    isRecord(a) && typeof a.id === 'string' && typeof a.pairKey === 'string';
  const isSettledOwnOrder = (s: unknown): s is SettledOwnHlOrder =>
    isRecord(s) && typeof s.cloid === 'string' && typeof s.coin === 'string';
  const orders = Array.isArray(raw.orders)
    ? raw.orders.filter(isLiveManagedOrder)
    : [];
  const positions = Array.isArray(raw.positions)
    ? raw.positions.filter(isMakerPosition)
    : [];
  const adlIncidents = Array.isArray(raw.adlIncidents)
    ? raw.adlIncidents.filter(isMakerAdlIncident)
    : [];
  const processedAdlTids = Array.isArray(raw.processedAdlTids)
    ? raw.processedAdlTids.filter((t): t is number => typeof t === 'number' && Number.isSafeInteger(t)).slice(-PROCESSED_ADL_TIDS_LIMIT)
    : [];
  const processedCounterpartyAdlIds = Array.isArray(raw.processedCounterpartyAdlIds)
    ? raw.processedCounterpartyAdlIds.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(-PROCESSED_ADL_TIDS_LIMIT)
    : [];
  const settledOrders = Array.isArray(raw.settledOrders)
    ? raw.settledOrders.filter(isSettledOwnOrder).slice(-SETTLED_HL_ORDERS_LIMIT)
    : [];
  const attentionByPair: Record<string, string> = {};
  if (isRecord(raw.attentionByPair)) {
    for (const [k, v] of Object.entries(raw.attentionByPair)) {
      if (typeof v === 'string' && v.trim()) attentionByPair[k] = v.trim();
    }
  }
  const inFlightUnwinds: Record<string, LiveInFlightUnwind> = {};
  if (isRecord(raw.inFlightUnwinds)) {
    for (const [k, u] of Object.entries(raw.inFlightUnwinds)) {
      if (
        isRecord(u)
        && typeof u.pairKey === 'string'
        && typeof u.slowClientId === 'number'
        && Number.isSafeInteger(u.slowClientId)
      ) {
        const hedgeClientIds = Array.isArray(u.hedgeClientIds)
          ? u.hedgeClientIds.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id))
          : [];
        const parsedPair = parseMakerPairKey(u.pairKey);
        const slowVenue: CanonicalMakerSlowVenue = isMakerSlowVenue(u.slowVenue)
          ? normalizeMakerSlowVenue(u.slowVenue)
          : (parsedPair?.slowVenue ?? 'entropy');
        inFlightUnwinds[k] = {
          ...(isReductionBasis(u.basis) ? { basis: u.basis } : {}),
          ...(isReductionIntent(u.pendingSlow) ? { pendingSlow: u.pendingSlow } : {}),
          ...(Array.isArray(u.slices) ? { slices: u.slices } : {}),
          pairKey: u.pairKey,
          positionId: typeof u.positionId === 'string' ? u.positionId : '',
          slowVenue,
          slowSymbol: typeof u.slowSymbol === 'string' ? u.slowSymbol : (parsedPair?.slowSymbol ?? ''),
          hedgeVenue: u.hedgeVenue === 'rh' ? 'rh' : (parsedPair?.hedgeVenue ?? 'lighter'),
          hedgeSymbol: typeof u.hedgeSymbol === 'string' ? u.hedgeSymbol : (parsedPair?.hedgeSymbol ?? ''),
          reason: typeof u.reason === 'string' ? u.reason : '',
          startedAt: typeof u.startedAt === 'number' && Number.isFinite(u.startedAt) ? u.startedAt : 0,
          closeQty: typeof u.closeQty === 'number' && Number.isFinite(u.closeQty) ? u.closeQty : 0,
          slowClientId: u.slowClientId,
          slowStatus: u.slowStatus === 'done' ? 'done' : 'unknown',
          slowFilledQty: typeof u.slowFilledQty === 'number' && Number.isFinite(u.slowFilledQty) ? u.slowFilledQty : 0,
          slowAvgPx: typeof u.slowAvgPx === 'number' && Number.isFinite(u.slowAvgPx) ? u.slowAvgPx : null,
          hedgeClientIds,
          ...(isRecord(u.pendingHedge) && typeof u.pendingHedge.clientId === 'number'
            && hedgeClientIds.includes(u.pendingHedge.clientId) && typeof u.pendingHedge.qty === 'number'
            && typeof u.pendingHedge.sentAt === 'number' ? { pendingHedge: {
              ...u.pendingHedge, clientId: u.pendingHedge.clientId, qty: u.pendingHedge.qty, sentAt: u.pendingHedge.sentAt,
            } } : {}),
          hedgeStatus: u.hedgeStatus === 'done' || u.hedgeStatus === 'idle' || u.hedgeStatus === 'partial' ? u.hedgeStatus : 'unknown',
          hedgedQty: typeof u.hedgedQty === 'number' && Number.isFinite(u.hedgedQty) ? u.hedgedQty : 0,
          note: typeof u.note === 'string' ? u.note : null,
        };
      }
    }
  }
  let maxSeenId = nextId;
  for (const incident of adlIncidents) {
    const pending = incident.pendingHedge ?? incident.pendingSlow;
    if (pending && pending.clientId >= maxSeenId) maxSeenId = pending.clientId + 1;
    if (incident.status === 'reducing') {
      incident.status = 'manual_review';
      incident.note = pending ? `重启时 ADL 对侧原号 #${pending.clientId} 仍未核清，请人工确认双腿`
        : '重启时 ADL 减仓任务中断，请人工核对双腿后交接';
      attentionByPair[incident.pairKey] = incident.note;
    }
  }
  for (const ord of orders) {
    if (ord.clientId >= maxSeenId) maxSeenId = ord.clientId + 1;
    if (ord.inFlightHedge && ord.inFlightHedge.clientId >= maxSeenId) {
      maxSeenId = ord.inFlightHedge.clientId + 1;
    }
  }
  for (const unwind of Object.values(inFlightUnwinds)) {
    if (unwind.slowClientId >= maxSeenId) maxSeenId = unwind.slowClientId + 1;
    for (const hid of unwind.hedgeClientIds) {
      if (hid >= maxSeenId) maxSeenId = hid + 1;
    }
  }
  return {
    nextClientId: maxSeenId,
    ...(Array.isArray(raw.entryEvidence) ? { entryEvidence: raw.entryEvidence.filter(e => isRecord(e)
      && typeof e.pairKey === 'string' && typeof e.positionId === 'string' && typeof e.orderId === 'string'
      && typeof e.accountId === 'string' && typeof e.at === 'number' && Number.isSafeInteger(e.at) && e.at >= 0
      && (!e.pendingCost || (isLiveManagedOrder(e.pendingCost) && Array.isArray(e.pendingCost.seenFillTids)
        && e.pendingCost.record.id === e.orderId && e.pendingCost.record.pairKey === e.pairKey))) } : {}),
    ...(typeof raw.reconnectSince === 'number' && Number.isFinite(raw.reconnectSince) && raw.reconnectSince >= 0
      ? { reconnectSince: raw.reconnectSince } : {}),
    orders,
    attentionOrders: Array.isArray(raw.attentionOrders) ? raw.attentionOrders.filter(isLiveManagedOrder) : [],
    ...(isRecord(raw.handoffAt) ? { handoffAt: Object.fromEntries(Object.entries(raw.handoffAt)
      .filter((pair): pair is [string, number] => Number.isSafeInteger(pair[1]) && !!attentionByPair[pair[0]])) } : {}),
    positions,
    adlIncidents,
    processedAdlTids,
    processedCounterpartyAdlIds,
    settledOrders,
    attentionByPair,
    inFlightUnwinds,
  };
}

export function createMakerEngine(options: MakerEngineOptions) {
  const { store, now, monoNow, log } = options;
  const shutdownController = new AbortController();

  function slowVenuesReady(): CanonicalMakerSlowVenue[] {
    if (!options.live) return [];
    return MAKER_SLOW_VENUES.filter(v => options.live!.getSlowTrader(v) !== null);
  }

  function hedgeVenuesReady(): MakerHedgeVenue[] {
    if (!options.live) return [];
    return (['lighter', 'rh'] as const).filter(v => options.live!.getHedgeTrader(v) !== null);
  }

  function isLiveExecutionAvailable(): boolean {
    return slowVenuesReady().length > 0 && hedgeVenuesReady().length > 0;
  }

  function getSlowMarkets(venue: CanonicalMakerSlowVenue): readonly MarketSpec[] {
    if (venue === 'hl') {
      return options.hlMain ? options.hlMain.getMarkets().map(coerceMarketSpec) : [];
    }
    return options.getVenueMarkets(venue);
  }

  function getSlowMarket(venue: CanonicalMakerSlowVenue, symbol: string): MarketSpec | undefined {
    if (venue === 'hl') {
      if (options.hlMain?.getMarket) {
        const found = options.hlMain.getMarket(symbol);
        return found ? coerceMarketSpec(found) : undefined;
      }
      if (options.hlMain) {
        const upper = symbol.toUpperCase();
        const found = options.hlMain.getMarkets().find(m => m.symbol.toUpperCase() === upper);
        return found ? coerceMarketSpec(found) : undefined;
      }
      return undefined;
    }
    return options.getVenueMarket(venue, symbol);
  }

  function getSlowStream(venue: CanonicalMakerSlowVenue): LiveStream | null {
    if (venue === 'hl') {
      return options.hlMain ? options.hlMain.getStream() : null;
    }
    return options.getStream(venue);
  }

  function isSlowDepthSubscribed(venue: CanonicalMakerSlowVenue, marketId: number): boolean {
    if (venue === 'hl') {
      return options.hlMain ? options.hlMain.isDepthSubscribed(marketId) : false;
    }
    return options.isDepthSubscribed(venue, marketId);
  }

  function isSlowDepthSlotFull(venue: CanonicalMakerSlowVenue): boolean {
    if (venue === 'hl') {
      return options.hlMain ? options.hlMain.isDepthSlotFull() : false;
    }
    return options.isDepthSlotFull(venue);
  }

  let savedConfig: unknown = null;
  let savedRuntime: unknown = null;
  let savedPositions: unknown = null;
  let savedLiveRaw: unknown = null;
  let reconciledStaleCount = 0;
  const allowLiveBoot = isLiveExecutionAvailable();
  try {
    savedConfig = store.state(MAKER_CONFIG_KEY);
    if (savedConfig !== null && savedConfig !== undefined && loadMakerConfig(savedConfig, { allowLive: allowLiveBoot }).repaired) {
      log('varlighter: 预测挂单已持久化配置存在损坏或过时字段，已按字段安全修复');
    }
    savedRuntime = store.state(MAKER_RUNTIME_KEY);
    savedPositions = store.state(MAKER_ACTIVE_KEY);
    savedLiveRaw = store.state(MAKER_LIVE_STATE_KEY);
    const bootAt = now();
    reconciledStaleCount = store.reconcileStaleMakerOrders(bootAt);
    const storedSince = store.state<number>(MAKER_SINCE_KEY);
    if (typeof storedSince !== 'number' || !Number.isFinite(storedSince) || storedSince <= 0) {
      store.setState(MAKER_SINCE_KEY, bootAt, bootAt);
    }
  } catch (error) {
    log(`varlighter: 读取预测挂单初始状态失败：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
  }

  const bootLoadedCfg = loadMakerConfig(savedConfig, { allowLive: allowLiveBoot }).config;
  const liveState = loadPersistedLiveState(savedLiveRaw);
  for (const order of liveState.attentionOrders) {
    liveState.attentionByPair[order.record.pairKey] ??= '核零原单待按双腿原账户复核';
  }
  const liveOrdersByCloid = new Map<string, LiveManagedOrder>();
  const livePositionsByPair = new Map<string, MakerPosition>();
  const settledByCloid = new Map<string, SettledOwnHlOrder>();

  for (const s of liveState.settledOrders) {
    settledByCloid.set(s.cloid.toLowerCase(), s);
  }
  for (const pos of liveState.positions) {
    const restored = { ...pos };
    if (pos.closingPending && !liveState.inFlightUnwinds?.[pos.pairKey]) {
      restored.attentionReason = '旧版强平中断且缺少原号，请隔离并人工核实历史委托';
      liveState.attentionByPair[pos.pairKey] = restored.attentionReason;
    }
    livePositionsByPair.set(pos.pairKey, restored);
  }
  const liveInFlightUnwinds: Record<string, LiveInFlightUnwind> = { ...(liveState.inFlightUnwinds ?? {}) };
  liveState.inFlightUnwinds = liveInFlightUnwinds;
  for (const [pairKey, unwind] of Object.entries(liveInFlightUnwinds)) {
    liveState.attentionByPair[pairKey] ??= `进程重启发现未决强平任务（慢腿 #${unwind.slowClientId} ${unwind.slowStatus}，快腿 ${unwind.hedgeStatus}），需核验双腿实仓后解除`;
  }
  // 重启恢复铁律（L039 / L212）：store.reconcileStaleMakerOrders 会把库中未终结记录统一改成 canceled，
  // 实盘未决单必须从 MAKER_LIVE_STATE_KEY 恢复为 pending_reconcile 并写回 maker_orders，阻塞同对新单直至原号对账闭环！
  for (const rawOrd of liveState.orders) {
    const cloid = rawOrd.cloid.toLowerCase();
    const trustedTids = Array.isArray(rawOrd.seenFillTids) && rawOrd.seenFillTids.length <= SEEN_FILL_TIDS_LIMIT
      && new Set(rawOrd.seenFillTids).size === rawOrd.seenFillTids.length
      && Number.isFinite(rawOrd.tidFilledQty) && rawOrd.tidFilledQty >= 0 && rawOrd.tidFilledQty <= rawOrd.cumFilledQty + QTY_EPS
      && Number.isFinite(rawOrd.tidQuoteSum) && rawOrd.tidQuoteSum >= 0;
    const unverifiedLegacyFill = rawOrd.unverifiedLegacyFill || (!trustedTids
      && rawOrd.cumFilledQty - rawOrd.hedgedQty - (rawOrd.manualSlowClosedQty ?? 0) > QTY_EPS);
    const held = livePositionsByPair.get(rawOrd.record.pairKey);
    const heldQuote = held && rawOrd.record.role === 'open' && held.entryOrderId === rawOrd.record.id
      && held.side === rawOrd.record.side && Math.abs(held.qty - rawOrd.hedgedQty) <= QTY_EPS
      && Math.abs((held.hedgedQty ?? held.qty) - rawOrd.hedgedQty) <= QTY_EPS
      && Number.isFinite(held.notionalUsd) && held.notionalUsd > 0 ? held.notionalUsd : null;
    if (unverifiedLegacyFill && rawOrd.record.role === 'open' && rawOrd.hedgedQty > QTY_EPS
      && heldQuote === null && !Number.isFinite(rawOrd.creditedSlowQuote)) {
      liveState.attentionByPair[rawOrd.record.pairKey] ??= '旧版持仓未能归属原单，无法还原已入账金额，请人工核对';
    }
    const copy: LiveManagedOrder = {
      ...rawOrd,
      cloid,
      record: {
        ...rawOrd.record,
        cloid,
        status: 'pending_reconcile',
        doneAt: null,
        note: rawOrd.reconcileNote ?? '进程重启后转入原号待核挂起，等待 REST 对账',
      },
      seenFillTids: trustedTids ? [...rawOrd.seenFillTids] : [],
      tidFilledQty: trustedTids ? rawOrd.tidFilledQty : 0,
      tidQuoteSum: trustedTids ? rawOrd.tidQuoteSum : 0,
      creditedSlowQuote: heldQuote ?? (Number.isFinite(rawOrd.creditedSlowQuote)
        ? rawOrd.creditedSlowQuote : rawOrd.hedgedQty * currentAvgFillPriceE(rawOrd)),
      ...(unverifiedLegacyFill ? { unverifiedLegacyFill: true, fillCheckPending: true } : {}),
      inFlightHedge: rawOrd.inFlightHedge
        ? { ...rawOrd.inFlightHedge, status: 'unknown' }
        : null,
    };
    liveOrdersByCloid.set(cloid, copy);
    try {
      store.upsertMakerOrder(copy.record);
    } catch {
      // 留待下一次写库事务补齐
    }
  }

  const pendingOrderWrites = new Map<string, MakerOrderRecord>();
  const pendingTradeWrites = new Map<string, MakerTradeRecord>();
  // 实盘证据和已确认的分片成交与持仓同事务补写。若落盘失败，下一次写入不得只有减后的仓位。
  const deferredHedgeOrders = new Map<string, MakerOrderRecord>();
  let unsavedHedgeEvidence = false;
  // 命令可将内部写入嵌套进回执事务，唯有最外层成功返回才能发布最后一份实盘快照。
  let commandCommit: { publish?: () => void } | null = null;
  const pendingMarkoutPatches = new Map<string, { markout1sBps: number | null; markout3sBps: number | null; markout10sBps: number | null }>();
  const pendingOrderHedgePatches = new Map<string, { hedgePrice: number; hedgeAt: number; hedgeSlipBps: number }>();
  let lastDbErrorMono = -Infinity;
  let lastFlushMs = 0;
  let browsed = false;
  let timerHandle: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let cachedViewStats: { at: number; epoch: number; markout: MakerMarkoutStats; slip: MakerHedgeSlipDist } | null = null;
  let cachedFeeSnap: { mono: number; value: StoredEntropyFeeSnapshot | null } | null = null;
  let dataEpoch = 1;
  let lastDepthTargetSig = '';

  // 实盘并发任务跟踪（按配对串行化挂撤单、按 cloid 串行化增量对冲、按事件串行化 ADL 减险）
  const liveTasks = new Set<Promise<unknown>>();
  const pairActionLocks = new Set<string>();
  const hedgeLoopPromises = new Map<string, Promise<void>>();
  const fillCheckRevisions = new WeakMap<LiveManagedOrder, number>();
  const openingWindowReads = new WeakMap<LiveManagedOrder, number>();
  const adlLoopPromises = new Map<string, Promise<void>>();
  const liveEmergencyRetries = new Map<string, { count: number; lastAt: number }>();
  const lastHedgeFillAtByMarket = new Map<string, number>();
  let reconcileInFlight: Promise<void> | null = null;
  // 只有新通知可以立即排队。先前查询不完整时只允许定时退避或显式复核。
  let reconnectRequested = false;
  let reconnectFailures = 0;
  let lastReconnectFailureAt = 0;
  const reconnectDelays = [5_000, 10_000, 20_000];
  let reconnectQueued = false;
  let liveOrderSeq = 0;
  let liveTradeSeq = 0;

  function trackLiveTask<T>(promise: Promise<T>): Promise<T> {
    liveTasks.add(promise);
    void promise.finally(() => {
      liveTasks.delete(promise);
    }).catch(() => {});
    return promise;
  }

  function feeSnapshot(fresh = false): StoredEntropyFeeSnapshot | null {
    const mono = monoNow();
    if (!fresh && cachedFeeSnap && mono >= cachedFeeSnap.mono && mono - cachedFeeSnap.mono < FEE_SNAPSHOT_CACHE_MS) {
      return cachedFeeSnap.value;
    }
    const value = options.feeSnapshot();
    cachedFeeSnap = { mono, value };
    return value;
  }

  let candidateList: CandidateEntry[] = [];
  let candidateByPair = new Map<string, CandidateEntry>();
  let candidatesByBinance = new Map<string, CandidateEntry[]>();
  let candidatesByVenueMarket = new Map<string, CandidateEntry[]>();

  const logDbError = (tag: string, error: unknown) => {
    const msg = error instanceof Error ? error.message.slice(0, 180) : String(error).slice(0, 180);
    const mono = monoNow();
    if (mono < lastDbErrorMono || mono - lastDbErrorMono >= 30_000) {
      lastDbErrorMono = mono;
      log(`varlighter: ${tag}：${msg}`);
    }
    sim.setDbProblem(msg);
  };

  const enqueueOrderRetry = (order: MakerOrderRecord) => {
    pendingOrderWrites.delete(order.id);
    pendingOrderWrites.set(order.id, order);
    while (pendingOrderWrites.size > RETRY_QUEUE_MAX) {
      pendingOrderWrites.delete(pendingOrderWrites.keys().next().value!);
    }
  };

  const enqueueOrderHedgeRetry = (orderId: string, patch: { hedgePrice: number; hedgeAt: number; hedgeSlipBps: number }) => {
    pendingOrderHedgePatches.delete(orderId);
    pendingOrderHedgePatches.set(orderId, patch);
    while (pendingOrderHedgePatches.size > RETRY_QUEUE_MAX) {
      pendingOrderHedgePatches.delete(pendingOrderHedgePatches.keys().next().value!);
    }
  };

  const enqueueMarkoutRetry = (tradeId: string, patch: { markout1sBps: number | null; markout3sBps: number | null; markout10sBps: number | null }) => {
    pendingMarkoutPatches.delete(tradeId);
    pendingMarkoutPatches.set(tradeId, patch);
    while (pendingMarkoutPatches.size > RETRY_QUEUE_MAX) {
      pendingMarkoutPatches.delete(pendingMarkoutPatches.keys().next().value!);
    }
  };

  const simInitialConfig = isRecord(savedConfig) && bootLoadedCfg.mode === 'live'
    ? { ...savedConfig, mode: 'observe' }
    : savedConfig;

  let booting = true;
  const sim = createMakerPaperSimulator(
    {
      now,
      onOrderUpdate: order => {
        dataEpoch++;
        if (booting || pendingOrderWrites.has(order.id)) {
          enqueueOrderRetry(order);
          return;
        }
        try {
          store.upsertMakerOrder(order);
        } catch (error) {
          enqueueOrderRetry(order);
          logDbError('预测挂单订单写库失败，已暂停新挂单等待恢复', error);
        }
      },
      onOrderHedgeBackfill: (orderId, patch) => {
        dataEpoch++;
        try {
          store.backfillMakerOrderHedge(orderId, patch.hedgePrice, patch.hedgeAt, patch.hedgeSlipBps);
        } catch (error) {
          enqueueOrderHedgeRetry(orderId, patch);
          logDbError('预测挂单对冲价补写失败', error);
        }
      },
      onTradeMarkout: (tradeId, patch) => {
        dataEpoch++;
        enqueueMarkoutRetry(tradeId, patch);
      },
      onTradeClosed: trade => {
        dataEpoch++;
        const retrying = pendingTradeWrites.size > 0;
        pendingTradeWrites.set(trade.id, trade);
        if (retrying) return;
        try {
          persistRuntimeAndPositions(trade.closedAt);
        } catch (error) {
          logDbError('预测挂单成交写库失败，已暂停新挂单等待恢复', error);
        }
      },
      onStateChanged: () => {
        dataEpoch++;
      },
      onEvent: (at, symbol, message) => {
        try {
          store.event(at, 'maker', symbol, message);
        } catch {
          // 审计事件非核心状态，不阻断主循环
        }
      },
    },
    {
      config: simInitialConfig,
      runtime: savedRuntime,
      positions: bootLoadedCfg.mode === 'live' ? [] : savedPositions,
      storedOrder: o => store.makerOrdersRecent(o.createdAt, o.createdAt, o.pairKey, 500).find(row => row.id === o.id),
      reconciledStaleCount: bootLoadedCfg.mode === 'live' ? 0 : reconciledStaleCount,
    },
  );
  if (bootLoadedCfg.mode === 'live' && allowLiveBoot) {
    sim.updateConfig(bootLoadedCfg, { allowLive: true });
  }
  booting = false;
  if (pendingOrderWrites.size > 0 || pendingMarkoutPatches.size > 0 || sim.hasDirty()) flush(true);

  function serializeLiveState(): PersistedMakerLiveState {
    return {
      nextClientId: liveState.nextClientId,
      ...(liveState.entryEvidence?.length ? {
        entryEvidence: liveState.entryEvidence.filter(e => livePositionsByPair.get(e.pairKey)?.id === e.positionId || liveState.attentionByPair[e.pairKey]),
      } : {}),
      ...(liveState.reconnectSince !== undefined ? { reconnectSince: liveState.reconnectSince } : {}),
      orders: [...liveOrdersByCloid.values()].map(o => ({
        ...o,
        record: { ...o.record },
        seenFillTids: [...o.seenFillTids],
        inFlightHedge: o.inFlightHedge ? { ...o.inFlightHedge } : null,
      })),
      positions: [...livePositionsByPair.values()].map(p => ({
        ...p,
        ...(p.hedgeShardQtys ? { hedgeShardQtys: { ...p.hedgeShardQtys } } : {}),
      })),
      adlIncidents: liveState.adlIncidents.filter((a, i, all) => a.status !== 'done' || i >= all.length - 40).map(a => ({ ...a })),
      processedAdlTids: liveState.processedAdlTids.slice(-PROCESSED_ADL_TIDS_LIMIT),
      processedCounterpartyAdlIds: liveState.processedCounterpartyAdlIds.slice(-PROCESSED_ADL_TIDS_LIMIT),
      settledOrders: [...settledByCloid.values()].slice(-SETTLED_HL_ORDERS_LIMIT),
      attentionOrders: [...liveState.attentionOrders],
      ...(liveState.handoffAt ? { handoffAt: { ...liveState.handoffAt } } : {}),
      attentionByPair: { ...liveState.attentionByPair },
      ...(Object.keys(liveInFlightUnwinds).length > 0
        ? {
            inFlightUnwinds: Object.fromEntries(
              Object.entries(liveInFlightUnwinds).map(([k, u]) => [k, { ...u, hedgeClientIds: [...u.hedgeClientIds] }]),
            ),
          }
        : {}),
    };
  }

  function hasLiveActiveState(): boolean {
    return liveOrdersByCloid.size > 0
      || livePositionsByPair.size > 0
      || Object.keys(liveState.attentionByPair).length > 0
      || Object.keys(liveInFlightUnwinds).length > 0
      || liveState.adlIncidents.some(a => a.status === 'reducing' || a.status === 'manual_review');
  }

  /** 归档在副本上结算。订单、成交、漏斗和账户占用同一事务提交，提交前保留原持有人。 */
  function prepareLiveCommit(at: number, orders: readonly MakerOrderRecord[] = [], manual?: PersistedMakerLiveState) {
    const state = manual ?? serializeLiveState();
    const records = new Map(deferredHedgeOrders);
    const liveTrades = [...pendingTradeWrites.values()].filter(trade => trade.mode === 'live');
    for (const order of orders) records.set(order.id, order);
    const funnel = { ...sim.runtime().funnel };
    const settled = new Map<string, LiveManagedOrder>();
    const history = new Map(settledByCloid);
    for (const order of state.orders) {
      const requested = manual ? records.has(order.record.id) : deferredHedgeOrders.has(order.record.id);
      if (!requested || !canSettleLiveOrder(order, Boolean(manual))) continue;
      settleLiveOrder(order, at, funnel, history);
      if (!manual && state.attentionByPair[order.record.pairKey] && order.record.role === 'open'
        && order.cumFilledQty === 0 && order.hedgedQty === 0
        && !state.positions.some(p => p.pairKey === order.record.pairKey)) {
        state.attentionOrders.push(order);
      }
      // 已配平的归档原单只能补齐成本，绝不回到活动委托或重新驱动对冲。
      if (!manual && order.record.role === 'open' && !order.exactFillCost && !order.unverifiedLegacyFill
        && !order.fillCheckPending && order.hedgedQty > QTY_EPS && Math.abs(order.cumFilledQty - order.hedgedQty) <= QTY_EPS) {
        state.entryEvidence = state.entryEvidence?.map(e => e.orderId === order.record.id && e.pairKey === order.record.pairKey
          ? { ...e, pendingCost: order } : e);
      }
      records.set(order.record.id, order.record);
      settled.set(order.cloid, order);
    }
    if (settled.size) {
      state.orders = state.orders.filter(order => !settled.has(order.cloid));
      state.settledOrders = [...history.values()];
    }
    return {
      write() {
        for (const order of records.values()) store.upsertMakerOrder(order);
        for (const trade of liveTrades) store.upsertMakerTrade(trade);
        store.setState(MAKER_RUNTIME_KEY, { ...sim.persistedRuntime(), funnel }, at);
        store.setState(MAKER_LIVE_STATE_KEY, state, at);
      },
      publish() {
        liveState.attentionOrders = state.attentionOrders;
        liveState.handoffAt = state.handoffAt;
        if (settled.size) {
          for (const [cloid, updated] of settled) {
            const current = liveOrdersByCloid.get(cloid);
            if (current) Object.assign(current.record, updated.record);
            liveOrdersByCloid.delete(cloid);
          }
          liveState.entryEvidence = state.entryEvidence;
          settledByCloid.clear();
          for (const [cloid, order] of history) settledByCloid.set(cloid, order);
          Object.assign(sim.runtime().funnel, funnel);
        }
        deferredHedgeOrders.clear();
        // 只在最外层提交后移除本次写入的实盘成交，同号的新记录仍须补写。
        for (const trade of liveTrades) if (pendingTradeWrites.get(trade.id) === trade) pendingTradeWrites.delete(trade.id);
        unsavedHedgeEvidence = [...pendingTradeWrites.values()].some(trade => trade.mode === 'live');
        schedulePendingReconnect();
      },
    };
  }

  function publishLiveCommit(commit: ReturnType<typeof prepareLiveCommit>): void {
    if (commandCommit) commandCommit.publish = commit.publish;
    else commit.publish();
  }

  function persistLiveSnapshot(
    at: number,
    extras?: {
      orders?: readonly MakerOrderRecord[];
      manual?: PersistedMakerLiveState;
      audit?: { pairKey: string; note: string };
      saveConfig?: boolean;
    },
  ): void {
    const commit = prepareLiveCommit(at, extras?.orders, extras?.manual);
    store.writeLiveTransaction(() => {
      if (extras?.saveConfig || sim.hasConfigDirty()) {
        store.setState(MAKER_CONFIG_KEY, sim.config(), at);
      }
      commit.write();
      if (extras?.audit) store.event(at, 'maker', extras.audit.pairKey, extras.audit.note);
    });
    publishLiveCommit(commit);
    if (sim.hasConfigDirty()) sim.consumeConfigDirty();
    dataEpoch++;
    cachedViewStats = null;
  }

  function clearPaperTradeWrites(): void {
    for (const [id, trade] of pendingTradeWrites) if (trade.mode !== 'live') pendingTradeWrites.delete(id);
  }

  function persistRuntimeAndPositions(at: number): void {
    const positions = sim.activePositions();
    const configChanged = sim.hasConfigDirty();
    const isLiveMode = sim.config().mode === 'live' || hasLiveActiveState() || unsavedHedgeEvidence;
    const commit = isLiveMode ? prepareLiveCommit(at) : null;
    const save = () => {
      for (const trade of pendingTradeWrites.values()) if (trade.mode !== 'live') store.upsertMakerTrade(trade);
      for (const [id, p] of pendingMarkoutPatches) {
        store.backfillMakerTradeMarkout(id, p.markout1sBps, p.markout3sBps, p.markout10sBps);
      }
      if (configChanged) store.setState(MAKER_CONFIG_KEY, sim.config(), at);
      if (commit) commit.write();
      else store.setState(MAKER_RUNTIME_KEY, sim.persistedRuntime(), at);
      if (sim.config().mode === 'observe') {
        store.setState(MAKER_ACTIVE_KEY, positions, at);
      }
    };
    if (configChanged || isLiveMode || pendingTradeWrites.size > 0 || pendingMarkoutPatches.size > 0 || sim.pendingHedgeCount() > 0 || positions.length > 0) {
      store.writeLiveTransaction(save);
    } else {
      save();
    }
    if (commit) publishLiveCommit(commit);
    clearPaperTradeWrites();
    pendingMarkoutPatches.clear();
    sim.consumeDirty();
    if (configChanged) sim.consumeConfigDirty();
  }

  function flush(force = false): void {
    const t = now();
    let drainedOk = true;
    while (pendingOrderWrites.size) {
      const [id, order] = pendingOrderWrites.entries().next().value!;
      try {
        store.upsertMakerOrder(order);
        pendingOrderWrites.delete(id);
      } catch (error) {
        drainedOk = false;
        logDbError('预测挂单订单补写失败', error);
        break;
      }
    }
    while (pendingOrderHedgePatches.size && drainedOk) {
      const [id, p] = pendingOrderHedgePatches.entries().next().value!;
      try {
        store.backfillMakerOrderHedge(id, p.hedgePrice, p.hedgeAt, p.hedgeSlipBps);
        pendingOrderHedgePatches.delete(id);
      } catch (error) {
        drainedOk = false;
        logDbError('预测挂单对冲价补写失败', error);
        break;
      }
    }

    if (drainedOk && (force || unsavedHedgeEvidence || pendingTradeWrites.size > 0 || pendingMarkoutPatches.size > 0 || sim.hasConfigDirty() || sim.consumeDirty() || t - lastFlushMs >= STATE_FLUSH_INTERVAL_MS)) {
      try {
        persistRuntimeAndPositions(t);
        lastFlushMs = t;
        if (sim.dbStatus().paused && pendingOrderWrites.size === 0 && pendingTradeWrites.size === 0 && pendingMarkoutPatches.size === 0 && pendingOrderHedgePatches.size === 0) {
          sim.setDbProblem(null);
        }
      } catch (error) {
        sim.markDirty();
        logDbError('预测挂单状态写库失败，暂停新挂单等待恢复', error);
      }
    }
  }

  function rebuildCandidates(): void {
    const byPair = new Map<string, CandidateEntry>();
    const cfg = sim.config();

    const addCandidate = (
      pairKey: string,
      hedgeVenue: 'lighter' | 'rh',
      slowVenue: CanonicalMakerSlowVenue,
      rawSlowVenue: MakerSlowVenue,
      hedgeSpec: MarketSpec,
      slowSpec: MarketSpec,
    ) => {
      if (byPair.has(pairKey)) return;
      const parsed = parseMakerPairKey(pairKey);
      if (!parsed) return;
      if (
        pairUnitProblem(
          { venue: hedgeVenue, symbol: hedgeSpec.symbol, coin: hedgeSpec.coin },
          { venue: slowVenue, symbol: slowSpec.symbol, coin: slowSpec.coin },
          1,
        ) !== null
      ) {
        return;
      }
      const binanceMatch = options.binanceFeed.matchMakerSymbol(slowSpec.symbol);
      byPair.set(pairKey, {
        pairKey,
        symbol: hedgeSpec.symbol,
        hedgeVenue,
        hedgeSymbol: hedgeSpec.symbol,
        slowVenue,
        rawSlowVenue,
        entropySymbol: slowSpec.symbol,
        hedgeSpec,
        entropySpec: slowSpec,
        binanceMatch,
      });
    };

    for (const slowVenue of ['entropy', 'xyz'] as const) {
      const slowMarkets = getSlowMarkets(slowVenue);
      if (!slowMarkets.length) continue;
      for (const hedgeVenue of ['lighter', 'rh'] as const) {
        const hedgeMarkets = options.getVenueMarkets(hedgeVenue);
        if (!hedgeMarkets.length) continue;
        const combo = `${hedgeVenue}|${slowVenue}` as Combo;
        for (const pair of comboPairs(combo, hedgeMarkets, slowMarkets)) {
          addCandidate(pair.key, hedgeVenue, slowVenue, slowVenue, pair.a.market, pair.b.market);
        }
      }
    }

    const hlMainMarkets = getSlowMarkets('hl');
    if (hlMainMarkets.length > 0) {
      for (const hedgeVenue of ['lighter', 'rh'] as const) {
        const hedgeMarkets = options.getVenueMarkets(hedgeVenue);
        if (!hedgeMarkets.length) continue;
        const hedgeBySym = new Map(hedgeMarkets.map(m => [m.symbol.toUpperCase(), m]));
        for (const slowSpec of hlMainMarkets) {
          const hedgeSpec = hedgeBySym.get(slowSpec.symbol.toUpperCase());
          if (!hedgeSpec) continue;
          if (
            hedgeSpec.mark !== null && hedgeSpec.mark > 0
            && slowSpec.mark !== null && slowSpec.mark > 0
            && (Math.abs(hedgeSpec.mark - slowSpec.mark) / Math.min(hedgeSpec.mark, slowSpec.mark)) * 10_000 > IDENTITY_MAX_GAP_BPS
          ) {
            continue;
          }
          const pk = `${hedgeVenue}:${hedgeSpec.symbol}|hl:${slowSpec.symbol}`;
          addCandidate(pk, hedgeVenue, 'hl', 'hl', hedgeSpec, slowSpec);
        }
      }
    }

    for (const pair of options.pairsSnapshot()) {
      if (pair.identity === 'mismatch' || pair.ratio !== 1) continue;
      const parsed = parseMakerPairKey(pair.key);
      if (!parsed) continue;
      addCandidate(pair.key, parsed.hedgeVenue, parsed.slowVenue, parsed.rawSlowVenue, pair.a.market, pair.b.market);
    }

    for (const pairKey of Object.keys(cfg.pairs)) {
      const parsed = parseMakerPairKey(pairKey);
      if (!parsed) continue;
      const hedgeSpec = options.getVenueMarket(parsed.hedgeVenue, parsed.hedgeSymbol);
      const slowSpec = getSlowMarket(parsed.slowVenue, parsed.slowSymbol);
      if (hedgeSpec && slowSpec) {
        addCandidate(pairKey, parsed.hedgeVenue, parsed.slowVenue, parsed.rawSlowVenue, hedgeSpec, slowSpec);
      }
    }

    const list = [...byPair.values()].sort((a, b) => {
      const ea = Number(Boolean(cfg.pairs[a.pairKey]?.enabled));
      const eb = Number(Boolean(cfg.pairs[b.pairKey]?.enabled));
      if (ea !== eb) return eb - ea;
      const ma = Number(Boolean(a.binanceMatch));
      const mb = Number(Boolean(b.binanceMatch));
      if (ma !== mb) return mb - ma;
      if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
      if (a.slowVenue !== b.slowVenue) return a.slowVenue < b.slowVenue ? -1 : 1;
      return a.hedgeVenue < b.hedgeVenue ? -1 : a.hedgeVenue > b.hedgeVenue ? 1 : 0;
    });

    candidateList = list;
    candidateByPair = byPair;
    candidatesByBinance = new Map();
    candidatesByVenueMarket = new Map();
    for (const item of list) {
      if (item.binanceMatch) {
        const bList = candidatesByBinance.get(item.binanceMatch.symbol) ?? [];
        bList.push(item);
        candidatesByBinance.set(item.binanceMatch.symbol, bList);
      }
      for (const [venue, id] of [[item.hedgeVenue, item.hedgeSpec.id], [item.slowVenue, item.entropySpec.id]] as const) {
        const vmKey = `${venue}:${id}`;
        const vList = candidatesByVenueMarket.get(vmKey) ?? [];
        vList.push(item);
        candidatesByVenueMarket.set(vmKey, vList);
      }
    }
  }

  function contextOf(entry: CandidateEntry, nowMs: number, snap: StoredEntropyFeeSnapshot | null): MakerPairMarketContext {
    const cfg = sim.config();
    const pCfg = cfg.pairs[entry.pairKey];
    const shortMs = pCfg?.shortWindowMs ?? 300;
    const longMs = pCfg?.longWindowMs ?? 1_000;

    const slowStream = getSlowStream(entry.slowVenue) as HyperliquidStream | null;
    const hedgeStream = options.getStream(entry.hedgeVenue);

    const entropyDepth = slowStream?.depth(entry.entropySpec.id) ?? null;
    const lighterDepth = hedgeStream?.depth(entry.hedgeSpec.id, 0) ?? null;
    const entropyStreamAliveAt = entropyDepth ? (slowStream?.segmentAliveAt?.(nowMs) ?? null) : null;
    const lighterStreamAliveAt = lighterDepth ? (hedgeStream?.segmentAliveAt?.(nowMs) ?? null) : null;
    const entropyMedianLagMs = slowStream && 'medianLagMs' in slowStream && typeof slowStream.medianLagMs === 'function'
      ? slowStream.medianLagMs()
      : null;
    const entropySrcMs = entropyDepth?.src ?? null;

    let binanceFeature = null;
    let binanceStreamAliveAt: number | null = null;
    const bSym = entry.binanceMatch?.symbol ?? null;
    if (bSym) {
      const liveTop = options.binanceFeed.top(bSym, nowMs);
      if (liveTop && liveTop.bid > 0 && liveTop.ask >= liveTop.bid) {
        binanceFeature = sim.binanceSnapshot(bSym, nowMs, shortMs, longMs);
        if (!binanceFeature || binanceFeature.at < liveTop.at) {
          sim.onBinanceQuote(bSym, liveTop);
          binanceFeature = sim.binanceSnapshot(bSym, nowMs, shortMs, longMs);
        }
        const feedAlive = options.binanceFeed.streamAliveAt
          ? options.binanceFeed.streamAliveAt(nowMs)
          : (() => {
              const feedStatus = options.binanceFeed.status();
              return feedStatus.connected && feedStatus.lastMessageAt !== null ? feedStatus.lastMessageAt : null;
            })();
        if (feedAlive !== null) {
          binanceStreamAliveAt = Math.min(nowMs, Math.max(liveTop.at, feedAlive));
        }
      }
    }

    // D1 铁律：仅 Entropy (io) 享有 130% Early Bird T3 返佣；XYZ 与 HL 主盘 rebateRate 恒为 0，绝不虚记返佣。
    // P2-16：仅当慢腿与主 Entropy 费率快照属于同一钱包地址时才复用 userFees 快照，跨钱包回退目录标准费率。
    const rebateRate = entry.slowVenue === 'entropy' ? ENTROPY_T3_REBATE_RATE : 0;
    const effectiveSnap = entry.slowVenue === 'entropy'
      || !snap
      || (options.canShareEntropyFeeSnapshot ? options.canShareEntropyFeeSnapshot(entry.slowVenue, snap) : true)
      ? snap
      : null;
    const makerFee = entropyTier3MakerFee(entry.entropySpec.takerFeeBps, effectiveSnap, rebateRate);
    const takerFee = entropyTier3Fee(entry.entropySpec.takerFeeBps, effectiveSnap, rebateRate);
    const rawFallback = options.fallbackEntropyFeeBps(entry.entropySpec);
    const entropyFeeUnknown = makerFee === null;
    const emergencyTakerFee = rawFallback !== null && Number.isFinite(rawFallback) && rawFallback > 0 ? rawFallback : 9;

    return {
      pairKey: entry.pairKey,
      hedgeVenue: entry.hedgeVenue,
      hedgeSymbol: entry.hedgeSymbol,
      entropySymbol: entry.entropySymbol,
      binanceSymbol: bSym,
      entropySpec: entry.entropySpec,
      lighterSpec: entry.hedgeSpec,
      entropyFeeUnknown,
      entropyMakerFee: makerFee
        ? { grossFeeBps: makerFee.grossFeeBps, rebateRate: makerFee.rebateRate, netFeeBps: makerFee.netFeeBps }
        : { grossFeeBps: Number.NaN, rebateRate: 0, netFeeBps: Number.NaN },
      entropyTakerFee: takerFee
        ? { grossFeeBps: takerFee.grossFeeBps, rebateRate: takerFee.rebateRate, netFeeBps: takerFee.netFeeBps }
        : { grossFeeBps: emergencyTakerFee, rebateRate: 0, netFeeBps: emergencyTakerFee },
      lighterTakerFeeBps: options.hedgeVenueFeeBps(entry.hedgeVenue, entry.hedgeSpec),
      binanceFeature,
      binanceStreamAliveAt,
      entropyDepth,
      entropySrcMs,
      entropyMedianLagMs,
      entropyStreamAliveAt,
      lighterDepth,
      lighterStreamAliveAt,
    };
  }

  // ---- M2 实盘执行状态机（L039 / L054 / L084 / L091 / L093 / L203 / L205 / L212 / L234） ----

  function accountIdOf(venue: CanonicalMakerSlowVenue | MakerHedgeVenue): string {
    const raw = options.live?.accountIdOf?.(venue);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : `default:${venue}`;
  }

  function liveSignalFor(timeoutMs?: number): AbortSignal {
    const ms = timeoutMs ?? options.live?.actionTimeoutMs ?? DEFAULT_LIVE_ACTION_TIMEOUT_MS;
    return anySignal([shutdownController.signal], Math.max(500, ms));
  }

  function pushLiveEvent(pairKey: string | null, message: string, at = now()): void {
    const clean = scrubHlPrivate(message);
    const rt = sim.runtime();
    const nextId = rt.events.reduce((m, e) => Math.max(m, e.id), 0) + 1;
    rt.events.unshift({ id: nextId, at, kind: 'maker', symbol: pairKey, message: clean });
    if (rt.events.length > 80) rt.events.length = 80;
    try {
      store.event(at, 'maker', pairKey, clean);
    } catch {
      // 审计日志失败不阻断实盘核心对冲/撤单
    }
    sim.markDirty();
  }

  function bumpLiveFunnel(
    kind: 'submitted' | 'alo_rejected' | 'placed' | 'canceled' | 'filled' | 'filled_during_cancel',
    touched = false,
    f: MakerFunnelStats = sim.runtime().funnel,
  ): void {
    if (kind === 'submitted') f.submitted++;
    else if (kind === 'alo_rejected') f.aloRejected++;
    else if (kind === 'placed') f.placed++;
    else if (kind === 'canceled') {
      f.canceled++;
      if (touched) f.touchWithoutFill++;
    } else if (kind === 'filled') f.filledNormal++;
    else if (kind === 'filled_during_cancel') f.filledDuringCancel++;
    const denom = f.canceled + f.filledDuringCancel;
    f.cancelEscapeRate = denom > 0 ? f.canceled / denom : null;
  }

  function ownedSignedSlowQty(slowVenue: CanonicalMakerSlowVenue, slowSymbol: string, excludePairKey?: string): number {
    let total = 0;
    for (const pos of livePositionsByPair.values()) {
      if (excludePairKey && pos.pairKey === excludePairKey) continue;
      const pSlow = pos.slowVenue ?? parseMakerPairKey(pos.pairKey)?.slowVenue ?? 'entropy';
      if (pSlow === slowVenue && pos.entropySymbol === slowSymbol) {
        total += pos.side === 'buy' ? pos.qty : -pos.qty;
      }
    }
    return total;
  }

  function ownedSignedHedgeQty(hedgeVenue: MakerHedgeVenue, hedgeSymbol: string, excludePairKey?: string): number {
    let total = 0;
    for (const pos of livePositionsByPair.values()) {
      if (excludePairKey && pos.pairKey === excludePairKey) continue;
      const parsed = parseMakerPairKey(pos.pairKey);
      const hSym = parsed?.hedgeSymbol ?? pos.symbol;
      if (pos.hedgeVenue === hedgeVenue && hSym === hedgeSymbol) {
        const hedged = typeof pos.hedgedQty === 'number' ? pos.hedgedQty : pos.qty;
        total += pos.side === 'buy' ? -hedged : hedged;
      }
    }
    return total;
  }

  function allocateLiveClientId(): number {
    const id = liveState.nextClientId;
    if (!Number.isSafeInteger(id) || id < MAKER_CLIENT_ID_MIN || id > MAKER_CLIENT_ID_MAX) {
      throw new Error('M2 实盘 clientId 序号空间已耗尽，需人工重置');
    }
    liveState.nextClientId = id + 1;
    return id;
  }

  function liveOccupancy(): MakerLiveAccountOccupancy[] {
    const out: MakerLiveAccountOccupancy[] = [];
    for (const ord of liveState.attentionOrders) {
      const pairKey = ord.record.pairKey;
      out.push(
        { accountId: ord.slowAccountId, venue: ord.slowVenue, symbol: ord.slowSymbol, pairKey, reason: 'pending_reconcile' },
        { accountId: ord.hedgeAccountId, venue: ord.hedgeVenue, symbol: ord.hedgeSymbol, pairKey, reason: 'pending_reconcile' },
      );
    }
    for (const ord of liveOrdersByCloid.values()) {
      const reason = ord.record.status === 'pending_reconcile'
        ? 'pending_reconcile'
        : ord.inFlightHedge !== null
          ? 'in_flight_hedge'
          : 'active_order';
      out.push(
        {
          accountId: ord.slowAccountId,
          venue: ord.slowVenue,
          symbol: ord.slowSymbol,
          pairKey: ord.record.pairKey,
          reason,
        },
        {
          accountId: ord.hedgeAccountId,
          venue: ord.hedgeVenue,
          symbol: ord.hedgeSymbol,
          pairKey: ord.record.pairKey,
          reason,
        },
      );
    }
    for (const pos of livePositionsByPair.values()) {
      const parsed = parseMakerPairKey(pos.pairKey);
      const slowVenue = pos.slowVenue ?? parsed?.slowVenue ?? 'entropy';
      const hedgeSymbol = parsed?.hedgeSymbol ?? pos.symbol;
      out.push(
        {
          accountId: accountIdOf(slowVenue),
          venue: slowVenue,
          symbol: pos.entropySymbol,
          pairKey: pos.pairKey,
          reason: 'open_position',
        },
        {
          accountId: accountIdOf(pos.hedgeVenue),
          venue: pos.hedgeVenue,
          symbol: hedgeSymbol,
          pairKey: pos.pairKey,
          reason: 'open_position',
        },
      );
    }
    for (const inc of liveState.adlIncidents) {
      if (inc.status === 'done') continue;
      const parsed = parseMakerPairKey(inc.pairKey);
      out.push(
        {
          accountId: accountIdOf(inc.slowVenue),
          venue: inc.slowVenue,
          symbol: parsed?.slowSymbol ?? inc.symbol,
          pairKey: inc.pairKey,
          reason: 'adl_incident',
        },
        {
          accountId: accountIdOf(inc.hedgeVenue),
          venue: inc.hedgeVenue,
          symbol: parsed?.hedgeSymbol ?? inc.symbol,
          pairKey: inc.pairKey,
          reason: 'adl_incident',
        },
      );
    }
    for (const unwind of Object.values(liveInFlightUnwinds)) {
      out.push(
        {
          accountId: accountIdOf(unwind.slowVenue),
          venue: unwind.slowVenue,
          symbol: unwind.slowSymbol,
          pairKey: unwind.pairKey,
          reason: 'in_flight_hedge',
        },
        {
          accountId: accountIdOf(unwind.hedgeVenue),
          venue: unwind.hedgeVenue,
          symbol: unwind.hedgeSymbol,
          pairKey: unwind.pairKey,
          reason: 'in_flight_hedge',
        },
      );
    }
    return out;
  }

  function liveOrdersForPair(pairKey: string): LiveManagedOrder[] {
    const out: LiveManagedOrder[] = [];
    for (const ord of liveOrdersByCloid.values()) {
      if (ord.record.pairKey === pairKey) out.push(ord);
    }
    return out;
  }

  function hasUnresolvedAdl(pairKey: string, except?: LiveAdlIncident): boolean {
    return liveState.adlIncidents.some(inc => inc !== except && inc.pairKey === pairKey && inc.status !== 'done');
  }

  function hasUnwindOwner(pairKey: string): boolean {
    return Boolean(liveInFlightUnwinds[pairKey] || livePositionsByPair.get(pairKey)?.closingPending) || pairActionLocks.has(`unwind:${pairKey}`);
  }

  function hasPendingAloClose(pairKey: string): boolean {
    return liveOrdersForPair(pairKey).some(o => o.record.role === 'close'
      && (o.inFlightHedge !== null || o.cumFilledQty > o.hedgedQty + QTY_EPS));
  }

  /** 只约束新增减仓号。已发原号要继续处理回报，后到的被动减仓也必须记账。 */
  function ownsAdlReduction(incident: LiveAdlIncident, pos: MakerPosition): boolean {
    return incident.status === 'reducing' && livePositionsByPair.get(incident.pairKey) === pos
      && Boolean(incident.basis && sameReductionOwner(pos, incident.basis))
      && !hasUnwindOwner(incident.pairKey) && !hasUnresolvedAdl(incident.pairKey, incident)
      && !hasPendingAloClose(incident.pairKey) && !unsavedHedgeEvidence;
  }

  function livePairBlocker(entry: CandidateEntry, reduceOnly = false): string | null {
    const current = livePositionsByPair.get(entry.pairKey);
    if (current && (!matchesEntryAccount(current) || !hasOwnedShards(current))) return '原持仓账户或分片归属不可核实';
    const attention = liveState.attentionByPair[entry.pairKey];
    if (attention) return `待人工确认：${attention}`;
    if (liveInFlightUnwinds[entry.pairKey]) {
      return `存在未决强平任务（#${liveInFlightUnwinds[entry.pairKey]!.slowClientId}），暂停同对新挂单`;
    }
    for (const ord of liveOrdersByCloid.values()) {
      if (ord.record.pairKey === entry.pairKey) {
        if (ord.record.status === 'pending_reconcile') {
          return `原号待核挂起（${ord.reconcileNote ?? '等待原号复查与持仓核验'}）`;
        }
        if (ord.inFlightHedge?.status === 'unknown') {
          return '快腿对冲结果待核，暂停同对新单';
        }
      }
    }
    for (const inc of liveState.adlIncidents) {
      if (inc.pairKey === entry.pairKey && inc.status !== 'done') {
        return `ADL 同步只减处理中（${inc.status}）`;
      }
    }
    // L205：同账户同标的并发隔离锁（跨配对 + 跨引擎）
    const slowAcc = accountIdOf(entry.slowVenue);
    const hedgeAcc = accountIdOf(entry.hedgeVenue);
    for (const occ of liveOccupancy()) {
      if (occ.pairKey === entry.pairKey) continue;
      if (occ.accountId === slowAcc && occ.venue === entry.slowVenue && occ.symbol === entry.entropySymbol) {
        return `同账户慢腿 ${entry.slowVenue}:${entry.entropySymbol} 已由 ${occ.pairKey} 占用 (L205)`;
      }
      if (occ.accountId === hedgeAcc && occ.venue === entry.hedgeVenue && occ.symbol === entry.hedgeSymbol) {
        return `同账户快腿 ${entry.hedgeVenue}:${entry.hedgeSymbol} 已由 ${occ.pairKey} 占用 (L205)`;
      }
    }
    const extBlock = options.live?.externalBlocker?.({
      pairKey: entry.pairKey,
      slowVenue: entry.slowVenue,
      slowAccountId: slowAcc,
      slowSymbol: entry.entropySymbol,
      hedgeVenue: entry.hedgeVenue,
      hedgeAccountId: hedgeAcc,
      hedgeSymbol: entry.hedgeSymbol,
      reduceOnly,
    });
    if (extBlock) return extBlock;
    return null;
  }

  function currentAvgFillPriceE(managed: LiveManagedOrder): number {
    if (managed.cumFilledQty > QTY_EPS && managed.fillQuoteSum > 0) {
      return managed.fillQuoteSum / managed.cumFilledQty;
    }
    return managed.record.fillPrice ?? managed.record.quotePrice;
  }

  function pendingFillPriceE(managed: LiveManagedOrder): number {
    const qty = managed.cumFilledQty - managed.hedgedQty;
    const quote = managed.fillQuoteSum - managed.creditedSlowQuote;
    return qty > QTY_EPS && quote > 0 && Number.isFinite(quote) ? quote / qty : currentAvgFillPriceE(managed);
  }

  /** 聚合先到时只能暂用挂单价。完整逐笔补齐后仅校正本单仍完整持有的开仓，绝不改已结历史。 */
  function reconcileOpenFillCost(order: LiveManagedOrder): void {
    if (order.record.role !== 'open' || !(order.hedgedQty > QTY_EPS) || !order.exactFillCost || order.fillCheckPending
      || Math.abs(order.cumFilledQty - order.hedgedQty) > QTY_EPS) return;
    const pos = livePositionsByPair.get(order.record.pairKey);
    if (!pos || pos.entryOrderId !== order.record.id || pos.attentionReason
      || Math.abs(pos.qty - order.hedgedQty) > QTY_EPS
      || Math.abs((pos.hedgedQty ?? pos.qty) - order.hedgedQty) > QTY_EPS
      || Math.abs(pos.notionalUsd - order.creditedSlowQuote) > 1e-7) return;
    const diff = order.fillQuoteSum - order.creditedSlowQuote;
    if (Math.abs(diff) <= 1e-9) return;
    const gross = diff * order.slowGrossFeeBps / 10_000;
    const net = diff * order.slowNetFeeBps / 10_000;
    pos.entryPriceE = order.fillQuoteSum / order.cumFilledQty;
    pos.notionalUsd = order.fillQuoteSum;
    pos.entryGrossFeeUsd += gross;
    pos.entryRebateUsd = Math.max(0, pos.entryRebateUsd + gross - net);
    pos.entryNetFeeUsd += net;
    order.creditedSlowQuote = order.fillQuoteSum;
  }

  function rememberSettledHlOrder(managed: LiveManagedOrder, settledAt: number, history = settledByCloid): void {
    const entry: SettledOwnHlOrder = {
      cloid: managed.cloid,
      oid: managed.oid,
      coin: managed.slowCoin,
      side: managed.record.side,
      limitPx: managed.record.quotePrice,
      origSz: managed.record.qty,
      reduceOnly: managed.reduceOnly,
      settledAt,
    };
    history.delete(managed.cloid);
    history.set(managed.cloid, entry);
    while (history.size > SETTLED_HL_ORDERS_LIMIT) {
      const oldestKey = history.keys().next().value;
      if (oldestKey !== undefined) history.delete(oldestKey);
    }
  }

  function requiresCloseHandoff(order: LiveManagedOrder): boolean {
    return order.record.role === 'close' && order.cumFilledQty > QTY_EPS
      && (hasUnresolvedAdl(order.record.pairKey) || Boolean(order.manualSlowClosedQty));
  }

  function requiresAdlHandoff(order: LiveManagedOrder): boolean {
    return Boolean(order.pendingOpeningAdls?.length) || requiresCloseHandoff(order) || (order.record.role === 'open'
      && liveState.adlIncidents.some(i => i.pairKey === order.record.pairKey && i.status === 'manual_review'));
  }

  function canSettleLiveOrder(managed: LiveManagedOrder, manual = false): boolean {
    if (!manual && requiresAdlHandoff(managed)) return false;
    // 人工处置已在解除入口逐笔核实。允许归档并不增加交易所原号的实际成交。
    return managed.slowTerminal && !managed.fillCheckPending && !managed.unverifiedLegacyFill && managed.inFlightHedge === null
      && (manual || managed.cumFilledQty - managed.hedgedQty <= QTY_EPS);
  }

  function settleLiveOrder(managed: LiveManagedOrder, at: number, funnel: MakerFunnelStats, history: Map<string, SettledOwnHlOrder>): void {
    const hadCancel = managed.record.cancelReqAt !== null;
    if (managed.cumFilledQty > QTY_EPS) {
      const nextStatus = hadCancel ? 'filled_during_cancel' : 'filled';
      if (managed.record.status !== 'filled' && managed.record.status !== 'filled_during_cancel') {
        bumpLiveFunnel(nextStatus, false, funnel);
      }
      managed.record.status = nextStatus;
      managed.record.fillPrice = currentAvgFillPriceE(managed);
    } else if (managed.record.status !== 'alo_rejected') {
      if (managed.record.status !== 'canceled') {
        bumpLiveFunnel('canceled', managed.record.touched, funnel);
      }
      managed.record.status = 'canceled';
    }
    if (hadCancel && managed.record.cancelTotalMs === null && managed.record.cancelReqAt !== null) {
      managed.record.cancelTotalMs = Math.max(0, at - managed.record.cancelReqAt);
    }
    managed.record.filledQty = managed.cumFilledQty;
    managed.record.hedgedQty = managed.hedgedQty;
    managed.record.doneAt ??= at;
    rememberSettledHlOrder(managed, at, history);
  }

  function finalizeLiveOrderIfSettled(managed: LiveManagedOrder, at: number): boolean {
    if (liveOrdersByCloid.get(managed.cloid) !== managed || !canSettleLiveOrder(managed)) return false;
    return saveHedgeProgress(managed.record, at);
  }

  function addPositionHedgeShardQty(
    pos: MakerPosition,
    accountIndex: number | null | undefined,
    addedQty: number,
    dec: number,
  ): void {
    if (accountIndex === null || accountIndex === undefined || !Number.isSafeInteger(accountIndex) || !(addedQty > QTY_EPS)) return;
    const map: Record<string, number> = { ...(pos.hedgeShardQtys ?? {}) };
    const k = String(accountIndex);
    map[k] = roundNear((map[k] ?? 0) + addedQty, dec);
    pos.hedgeShardQtys = map;
  }

  function deductPositionHedgeShardQty(
    pos: MakerPosition,
    accountIndex: number | null | undefined,
    closedQty: number,
    dec: number,
  ): void {
    if (!pos.hedgeShardQtys || !(closedQty > QTY_EPS)) return;
    const map: Record<string, number> = { ...pos.hedgeShardQtys };
    let rem = closedQty;
    if (accountIndex !== null && accountIndex !== undefined) {
      const k = String(accountIndex);
      const cur = map[k] ?? 0;
      const take = Math.min(cur, rem);
      const next = roundNear(Math.max(0, cur - take), dec);
      if (next <= QTY_EPS) delete map[k];
      else map[k] = next;
      rem = roundNear(Math.max(0, rem - take), dec);
    }
    if (rem > QTY_EPS) {
      const entries = Object.entries(map).sort((a, b) => b[1] - a[1]);
      for (const [k, cur] of entries) {
        if (!(rem > QTY_EPS)) break;
        const take = Math.min(cur, rem);
        const next = roundNear(Math.max(0, cur - take), dec);
        if (next <= QTY_EPS) delete map[k];
        else map[k] = next;
        rem = roundNear(Math.max(0, rem - take), dec);
      }
    }
    pos.hedgeShardQtys = Object.keys(map).length > 0 ? map : undefined;
  }

  function entryOf(pos: MakerPosition) {
    return liveState.entryEvidence?.find(e => e.pairKey === pos.pairKey && e.positionId === pos.id && e.orderId === pos.entryOrderId);
  }

  function matchesEntryAccount(pos: MakerPosition): boolean {
    if (!options.live?.accountIdOf) return true;
    const slow = pos.slowVenue ?? parseMakerPairKey(pos.pairKey)?.slowVenue ?? 'entropy';
    const proof = entryOf(pos);
    return !!proof?.accountId && !!proof.hedgeAccountId
      && proof.accountId === options.live.accountIdOf(slow) && proof.hedgeAccountId === options.live.accountIdOf(pos.hedgeVenue);
  }

  // 多分片只用建仓原号归属。外部同向实仓不构成本策略可减额度。
  function hasOwnedShards(pos: MakerPosition): boolean {
    if (!options.live?.hedgeAccountIndices) return true;
    const indices = options.live.hedgeAccountIndices(pos.hedgeVenue);
    if (!indices?.length || new Set(indices).size !== indices.length || indices.some(i => !Number.isSafeInteger(i) || i < 0)) return false;
    const slices = Object.entries(pos.hedgeShardQtys ?? {});
    if (!slices.length && indices.length === 1) return true;
    return slices.every(([k, qty]) => String(Number(k)) === k && indices.includes(Number(k)) && qty > 0)
      && Math.abs(slices.reduce((n, [, q]) => n + q, 0) - (pos.hedgedQty ?? pos.qty)) <= QTY_EPS;
  }

  async function pickPositionHedgeShard(
    pos: MakerPosition | undefined,
    closeSide: MakerSide,
    needQty: number,
    dec: number,
  ): Promise<{ accountIndex?: number; qty: number }> {
    if (!pos || !(needQty > QTY_EPS)) return { qty: needQty };
    if (!matchesEntryAccount(pos) || !hasOwnedShards(pos)) return { qty: 0 };
    const configured = options.live?.hedgeAccountIndices?.(pos.hedgeVenue);
    if (configured?.length === 1) return { accountIndex: configured[0], qty: Math.min(needQty, pos.hedgedQty ?? pos.qty) };
    let shardMap = pos.hedgeShardQtys;
    if ((!shardMap || Object.keys(shardMap).length === 0) && options.live?.readHedgeShardPositions) {
      const parsed = parseMakerPairKey(pos.pairKey);
      const hSym = parsed?.hedgeSymbol ?? pos.symbol;
      const liveShards = await options.live.readHedgeShardPositions(pos.hedgeVenue, hSym, liveSignalFor()).catch(() => null);
      if (liveShards) {
        const expectedSign = closeSide === 'buy' ? -1 : 1;
        const recovered: Record<string, number> = {};
        for (const [k, signedSize] of Object.entries(liveShards)) {
          if (signedSize * expectedSign > QTY_EPS) {
            recovered[k] = roundNear(Math.abs(signedSize), dec);
          }
        }
        if (Object.keys(recovered).length > 0) {
          pos.hedgeShardQtys = recovered;
          shardMap = recovered;
        }
      }
    }
    if (!shardMap) return { qty: needQty };
    const entries = Object.entries(shardMap)
      .map(([k, q]) => ({ accountIndex: Number(k), qty: q }))
      .filter(item => Number.isSafeInteger(item.accountIndex) && item.qty > QTY_EPS)
      .sort((a, b) => b.qty - a.qty);
    if (entries.length === 0) return { qty: needQty };
    const full = entries.find(item => item.qty >= needQty - QTY_EPS);
    if (full) return { accountIndex: full.accountIndex, qty: needQty };
    const best = entries[0]!;
    return {
      accountIndex: best.accountIndex,
      qty: roundNear(Math.min(needQty, best.qty), dec),
    };
  }

  /** 当 HL 慢腿发生 ADL 或慢腿强平成功但对侧快腿未能完全同步减仓即转入 manual_review / attention 时，同步扣减已实际灭失的慢腿仓位，保留快腿残余 hedgedQty 锁定（L054 / L205）。 */
  function syncSlowLegUnhedgedAdlReduction(pos: MakerPosition, unhedgedAdlQtyRaw: number, sharedDec: number): void {
    const unhedged = roundNear(Math.min(pos.qty, Math.max(0, unhedgedAdlQtyRaw)), sharedDec);
    if (!(unhedged > QTY_EPS)) return;
    const prevQty = pos.qty;
    if (typeof pos.hedgedQty !== 'number') {
      pos.hedgedQty = prevQty;
    }
    const nextSlowQty = roundNear(Math.max(0, prevQty - unhedged), sharedDec);
    const ratio = prevQty > QTY_EPS ? nextSlowQty / prevQty : 0;
    pos.qty = nextSlowQty;
    pos.notionalUsd = Math.max(0, pos.notionalUsd * ratio);
    pos.entryGrossFeeUsd = pos.entryGrossFeeUsd * ratio;
    pos.entryRebateUsd = Math.max(0, pos.entryRebateUsd * ratio);
    pos.entryNetFeeUsd = pos.entryNetFeeUsd * ratio;
  }

  function reductionBasis(pos: MakerPosition, source: ReductionBasis['source'], price: number,
    slowGrossBps = 0, slowNetBps = 0, hedgeBps = 0): ReductionBasis {
    const slowVenue = pos.slowVenue ?? parseMakerPairKey(pos.pairKey)?.slowVenue ?? 'entropy';
    const proof = entryOf(pos);
    return { source, positionId: pos.id, slowAccountId: proof?.accountId ?? accountIdOf(slowVenue),
      hedgeAccountId: proof?.hedgeAccountId ?? accountIdOf(pos.hedgeVenue),
      qty: pos.qty, gross: pos.entryGrossFeeUsd, rebate: pos.entryRebateUsd, net: pos.entryNetFeeUsd,
      price, slowGrossBps, slowNetBps, hedgeBps };
  }

  function sameReductionOwner(pos: MakerPosition, basis: ReductionBasis): boolean {
    const slowVenue = pos.slowVenue ?? parseMakerPairKey(pos.pairKey)?.slowVenue ?? 'entropy';
    return pos.id === basis.positionId && livePositionsByPair.get(pos.pairKey) === pos && matchesEntryAccount(pos)
      && accountIdOf(slowVenue) === basis.slowAccountId && accountIdOf(pos.hedgeVenue) === basis.hedgeAccountId
      && (!options.live?.accountIdOf || (!!options.live.accountIdOf(slowVenue) && !!options.live.accountIdOf(pos.hedgeVenue)));
  }

  function recordLiveClosedSlice(
    pos: MakerPosition,
    closeQtyRaw: number,
    sharedDec: number,
    exitPriceE: number,
    exitPriceL: number,
    exitSlowGrossBps: number,
    exitSlowNetBps: number,
    exitHedgeTakerBps: number,
    closedAt: number,
    reason: string,
    closedAccountIndex?: number | null,
    booked?: ReductionBasis,
  ): void {
    const closeQty = booked ? closeQtyRaw : Math.min(pos.qty, closeQtyRaw);
    if (!(closeQty > QTY_EPS)) return;
    const remainQty = roundNear(Math.max(0, pos.qty - (booked?.source === 'slow' ? 0 : closeQty)), sharedDec);
    const remainHedged = roundNear(Math.max(0, (pos.hedgedQty ?? pos.qty) - (booked?.source === 'hedge' ? 0 : closeQty)), sharedDec);
    const isFullClose = remainQty <= QTY_EPS && remainHedged <= QTY_EPS;
    const base = booked?.qty ?? pos.qty;
    const ratio = base > QTY_EPS ? Math.min(1, closeQty / base) : 0;
    const sliceEntryGrossFee = (booked?.gross ?? pos.entryGrossFeeUsd) * ratio;
    const sliceEntryRebate = (booked?.rebate ?? pos.entryRebateUsd) * ratio;
    const sliceEntryNetFee = (booked?.net ?? pos.entryNetFeeUsd) * ratio;
    const sliceNotionalUsd = !booked && isFullClose ? pos.notionalUsd : closeQty * pos.entryPriceE;

    const dirE = pos.side === 'buy' ? 1 : -1;
    const dirL = -dirE;
    const grossUsd = dirE * (exitPriceE - pos.entryPriceE) * closeQty + dirL * (exitPriceL - pos.entryPriceL) * closeQty;

    const exitNotionalE = closeQty * exitPriceE;
    const exitNotionalL = closeQty * exitPriceL;
    const exitGrossE = exitNotionalE * (exitSlowGrossBps / 10_000);
    const exitNetE = exitNotionalE * (exitSlowNetBps / 10_000);
    const exitRebateE = Math.max(0, exitGrossE - exitNetE);
    const exitFeeL = exitNotionalL * (exitHedgeTakerBps / 10_000);

    const grossFeesUsd = sliceEntryGrossFee + exitGrossE + exitFeeL;
    const rebateUsd = sliceEntryRebate + exitRebateE;
    const feesUsd = sliceEntryNetFee + exitNetE + exitFeeL;
    const netBeforeRebateUsd = grossUsd - grossFeesUsd;
    const netUsd = grossUsd - feesUsd;

    if (isFullClose) {
      pos.qty = 0;
      pos.hedgedQty = 0;
      livePositionsByPair.delete(pos.pairKey);
      liveEmergencyRetries.delete(pos.id);
    } else {
      pos.qty = remainQty;
      pos.hedgedQty = remainHedged;
      if (booked?.source !== 'hedge') deductPositionHedgeShardQty(pos, closedAccountIndex, closeQty, sharedDec);
      if (booked?.source !== 'slow') {
        pos.notionalUsd = Math.max(0, pos.notionalUsd - sliceNotionalUsd);
        pos.entryGrossFeeUsd -= sliceEntryGrossFee;
        pos.entryRebateUsd = Math.max(0, pos.entryRebateUsd - sliceEntryRebate);
        pos.entryNetFeeUsd -= sliceEntryNetFee;
      }
      pos.closingPending = false;
    }

    const rt = sim.runtime();
    const today = Math.floor(closedAt / 86_400_000) * 86_400_000;
    if (today > rt.day) {
      rt.day = today;
      rt.dayNetUsd = 0;
      rt.dayGrossFeesUsd = 0;
      rt.dayRebateUsd = 0;
      rt.dayNetBeforeRebateUsd = 0;
    }
    rt.dayNetUsd += netUsd;
    rt.dayGrossFeesUsd += grossFeesUsd;
    rt.dayRebateUsd += rebateUsd;
    rt.dayNetBeforeRebateUsd += netBeforeRebateUsd;
    rt.totalTrades++;
    if (netUsd > 0) rt.totalWins++;
    rt.totalGrossUsd += grossUsd;
    rt.totalFeesUsd += feesUsd;
    rt.totalGrossFeesUsd += grossFeesUsd;
    rt.totalRebateUsd += rebateUsd;
    rt.totalNetBeforeRebateUsd += netBeforeRebateUsd;
    rt.totalNetUsd += netUsd;

    const trade: MakerTradeRecord = {
      id: isFullClose ? pos.id : `${pos.id}-lv-${(++liveTradeSeq).toString(36)}-${closedAt.toString(36)}`,
      sessionId: pos.sessionId,
      mode: 'live',
      pairKey: pos.pairKey,
      symbol: pos.symbol,
      side: pos.side,
      strictness: sim.config().paper.strictness,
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
      markout1sBps: pos.markout1sBps,
      markout3sBps: pos.markout3sBps,
      markout10sBps: pos.markout10sBps,
    };
    // 扣减持仓时即登记成交。快照未提交期间，当日净额须报不完整。
    pendingTradeWrites.set(trade.id, trade);
    unsavedHedgeEvidence = true;

    const cfg = sim.config();
    if (rt.dayNetUsd <= -cfg.limits.dailyLossUsd) {
      rt.halt = `实盘当日累计亏损 $${Math.abs(rt.dayNetUsd).toFixed(2)} 达到熔断上限 $${cfg.limits.dailyLossUsd}`;
    }
    pushLiveEvent(
      pos.pairKey,
      `实盘${isFullClose ? '平仓完成' : `微切片部分减仓 ${closeQty}（余 ${remainQty}）`}（${reason}）：净盈亏 ${netUsd >= 0 ? '+' : ''}$${netUsd.toFixed(3)}`,
      closedAt,
    );
  }

  function creditLiveHedgeFill(
    managed: LiveManagedOrder,
    filledQtyRaw: number,
    hedgeFillPx: number,
    expectedPx: number,
    fillPriceE: number,
    at: number,
    hedgeAccountIndex?: number | null,
  ): void {
    const filledQty = roundNear(filledQtyRaw, LIVE_FILL_DECIMALS);
    if (!(filledQty > QTY_EPS)) return;
    const hedgeSide: MakerSide = managed.record.side === 'buy' ? 'sell' : 'buy';
    const dirHedge = hedgeSide === 'buy' ? 1 : -1;
    const slipBps = expectedPx > 0 ? (dirHedge * (hedgeFillPx - expectedPx) / expectedPx) * 10_000 : 0;

    managed.hedgedQty = roundNear(managed.hedgedQty + filledQty, LIVE_FILL_DECIMALS);
    managed.creditedSlowQuote += filledQty * fillPriceE;
    managed.hedgedQuoteSum += filledQty * hedgeFillPx;
    managed.hedgedSlipWeightedSum += filledQty * slipBps;
    managed.record.hedgedQty = managed.hedgedQty;
    managed.record.hedgePrice = managed.hedgedQuoteSum / managed.hedgedQty;
    managed.record.hedgeSlipBps = managed.hedgedSlipWeightedSum / managed.hedgedQty;
    managed.record.hedgeAt = at;

    let rem = filledQty;
    const existing = livePositionsByPair.get(managed.record.pairKey);

    if (existing && existing.side !== managed.record.side) {
      const closeQty = Math.min(existing.qty, rem);
      recordLiveClosedSlice(
        existing,
        closeQty,
        LIVE_FILL_DECIMALS,
        fillPriceE,
        hedgeFillPx,
        managed.slowGrossFeeBps,
        managed.slowNetFeeBps,
        managed.hedgeTakerFeeBps,
        at,
        'reduce_alo',
        hedgeAccountIndex,
      );
      rem = roundNear(rem - closeQty, LIVE_FILL_DECIMALS);
    }

    if (rem > QTY_EPS) {
      const slowNotional = rem * fillPriceE;
      const hedgeNotional = rem * hedgeFillPx;
      const slowGrossFee = slowNotional * (managed.slowGrossFeeBps / 10_000);
      const slowNetFee = slowNotional * (managed.slowNetFeeBps / 10_000);
      const slowRebate = Math.max(0, slowGrossFee - slowNetFee);
      const hedgeFee = hedgeNotional * (managed.hedgeTakerFeeBps / 10_000);
      const cur = livePositionsByPair.get(managed.record.pairKey);
      if (cur && cur.side === managed.record.side) {
        const prevQty = cur.qty;
        const nextQty = roundNear(prevQty + rem, LIVE_FILL_DECIMALS);
        const prevHedged = cur.hedgedQty ?? prevQty;
        const nextHedged = roundNear(prevHedged + rem, LIVE_FILL_DECIMALS);
        cur.entryPriceE = (cur.entryPriceE * prevQty + fillPriceE * rem) / nextQty;
        cur.entryPriceL = (cur.entryPriceL * prevHedged + hedgeFillPx * rem) / nextHedged;
        cur.entryHedgeExpectedPx = (cur.entryHedgeExpectedPx * prevHedged + expectedPx * rem) / nextHedged;
        cur.entryHedgeSlipBps = ((cur.entryHedgeSlipBps ?? 0) * prevHedged + slipBps * rem) / nextHedged;
        cur.qty = nextQty;
        cur.hedgedQty = nextHedged;
        addPositionHedgeShardQty(cur, hedgeAccountIndex, rem, LIVE_FILL_DECIMALS);
        cur.notionalUsd += slowNotional;
        cur.entryGrossFeeUsd += slowGrossFee + hedgeFee;
        cur.entryRebateUsd += slowRebate;
        cur.entryNetFeeUsd += slowNetFee + hedgeFee;
        cur.hedgePending = managed.cumFilledQty - managed.hedgedQty > QTY_EPS;
      } else {
        const posId = `mkp-lv-${at.toString(36)}-${randomUUID().slice(0, 6)}`;
        const createdPos: MakerPosition = {
          id: posId,
          sessionId: managed.record.sessionId,
          mode: 'live',
          pairKey: managed.record.pairKey,
          symbol: managed.record.symbol,
          hedgeVenue: managed.hedgeVenue,
          slowVenue: managed.slowVenue,
          entropySymbol: managed.slowSymbol,
          side: managed.record.side,
          qty: rem,
          hedgedQty: rem,
          notionalUsd: slowNotional,
          openedAt: at,
          entryOrderId: managed.record.id,
          entryPriceE: fillPriceE,
          entryPriceL: hedgeFillPx,
          entryHedgeExpectedPx: expectedPx,
          entryHedgeSlipBps: slipBps,
          entryGrossFeeUsd: slowGrossFee + hedgeFee,
          entryRebateUsd: slowRebate,
          entryNetFeeUsd: slowNetFee + hedgeFee,
          entryLighterTakerFeeBps: managed.hedgeTakerFeeBps,
          hedgePending: managed.cumFilledQty - managed.hedgedQty > QTY_EPS,
          closingPending: false,
          closeRetries: 0,
          entryMicroB: managed.record.refMicroB,
          entryLighterMid: managed.record.refLighterMid,
          markout1sBps: null,
          markout3sBps: null,
          markout10sBps: null,
        };
        addPositionHedgeShardQty(createdPos, hedgeAccountIndex, rem, LIVE_FILL_DECIMALS);
        livePositionsByPair.set(managed.record.pairKey, createdPos);
        liveState.entryEvidence = (liveState.entryEvidence ?? []).filter(e =>
          e.pairKey !== createdPos.pairKey && (livePositionsByPair.get(e.pairKey)?.id === e.positionId || liveState.attentionByPair[e.pairKey]));
        liveState.entryEvidence.push({
          pairKey: createdPos.pairKey, positionId: createdPos.id, orderId: managed.record.id,
          accountId: managed.slowAccountId, hedgeAccountId: managed.hedgeAccountId, at: managed.firstSlowFillAt ?? 0,
        });
      }
      pushLiveEvent(
        managed.record.pairKey,
        `实盘增量对冲成交：${managed.slowVenue} ${managed.record.side} ${rem} @ ${fillPriceE} → ${managed.hedgeVenue} IOC ${hedgeSide} @ ${hedgeFillPx}（滑点 ${slipBps >= 0 ? '+' : ''}${slipBps.toFixed(2)} bps）`,
        at,
      );
    }
    reconcileOpenFillCost(managed);
  }

  function buildHedgeIocLimit(
    hedgeSpec: MarketSpec,
    hedgeDepth: DepthSnapshot | null,
    hedgeSide: MakerSide,
    qty: number,
    fallbackRefPx: number,
    maxSlipBps: number,
  ): { limitPrice: number; expectedPx: number } | null {
    const priceDec = Math.max(0, Math.min(8, hedgeSpec.priceDecimals ?? 2));
    const tick = 10 ** -priceDec;
    const buy = hedgeSide === 'buy';
    let best = fallbackRefPx;
    let expectedPx = fallbackRefPx;
    if (hedgeDepth && hedgeDepth.bid > 0 && hedgeDepth.ask >= hedgeDepth.bid) {
      best = buy ? hedgeDepth.ask : hedgeDepth.bid;
      const walked = vwapByQty(buy ? hedgeDepth.asks : hedgeDepth.bids, qty);
      expectedPx = walked ?? best;
    }
    if (!(best > 0 && Number.isFinite(best))) return null;
    const anchor = buy ? Math.max(best, expectedPx) : Math.min(best, expectedPx);
    const rawLimit = buy
      ? anchor * (1 + maxSlipBps / 10_000)
      : Math.max(tick, anchor * (1 - maxSlipBps / 10_000));
    const limitPrice = buy
      ? roundTo(Math.max(rawLimit, anchor + tick), priceDec, true)
      : floorTo(Math.max(tick, Math.min(rawLimit, Math.max(tick, anchor - tick))), priceDec);
    if (!(limitPrice > 0 && Number.isFinite(limitPrice))) return null;
    return { limitPrice, expectedPx };
  }

  // 查单轮询、发单返回与重启恢复共用同一原号下界。回调先落盘，不能把回调抛错当作普通查无。
  const unsavedHedgeReason = '原单证据尚未写入，已停止本轮核单和补单，保留原号待补写';
  function flushHedgeEvidence(at = now()): boolean {
    if (!unsavedHedgeEvidence) return true;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        persistLiveSnapshot(at);
        return true;
      } catch (error) {
        logDbError('快腿原号和成交进度写入失败，保留待补写', error);
      }
    }
    return false;
  }

  /** 仅用于已经发生的成交、反证或人工交接。发单前的意图写入仍须一次成功才可发送。 */
  function saveHedgeProgress(order?: MakerOrderRecord, at = now()): boolean {
    // 逐笔、累计与完整历史都可能先于另一笔减仓回执落地，首次尝试就必须包含交接量。
    if (order?.role === 'close' && order.cloid) {
      const active = liveOrdersByCloid.get(order.cloid);
      if (active?.record === order && requiresCloseHandoff(active)) recordUnpairedClose(active);
    }
    if (order) deferredHedgeOrders.set(order.id, order);
    unsavedHedgeEvidence = true;
    return flushHedgeEvidence(at);
  }

  function trackHedgeResponse(pending: PendingHedge, trader?: MakerLiveHedgeTrader) {
    // 失败标记属于本次请求。即便连接器吞掉回调错误并返回 done，本轮也只能进入待核。
    let writeFailed = false;
    function observeHedge(evidence: UnconfirmedOrder): void {
      const bound = pending.accountIndex ?? trader?.boundAccountOf?.(pending.clientId);
      if (bound != null && pending.accountIndex === undefined) {
        pending.accountIndex = bound;
        unsavedHedgeEvidence = true;
      }
      if (rememberOrderEvidence(pending, evidence)) unsavedHedgeEvidence = true;
      if (!writeFailed && !flushHedgeEvidence()) writeFailed = true;
    }
    function checkHedgeResult<T extends ResolveOutcome>(result: T): T | UnconfirmedOrder {
      let checked: T | UnconfirmedOrder = result;
      if (result.kind === 'done' && !(result.filledQty >= (pending.observedFilledQty ?? 0) && result.filledQty <= pending.qty + QTY_EPS)) {
        checked = { kind: 'unknown', conflict: true, reason: '原号累计成交低于已见数量或超过委托量，继续核实' };
      }
      if (checked.kind === 'unknown') observeHedge(checked);
      // 同一等待窗口中另一笔委托可能刚写入失败。先补齐现场，本请求自身回调失败仍必须待核。
      if (!writeFailed && unsavedHedgeEvidence && !flushHedgeEvidence()) writeFailed = true;
      if (writeFailed || unsavedHedgeEvidence) {
        writeFailed = true;
        // 写入受阻只能推迟结算，不能抹掉同一原号刚返回的更高有效累计量。
        if (checked.kind === 'done' && checked.filledQty > 0) {
          observeHedge({ kind: 'unknown', reason: unsavedHedgeReason, observedFilledQty: Math.min(pending.qty, checked.filledQty) });
        }
        return { kind: 'unknown', reason: unsavedHedgeReason };
      }
      return checked;
    }
    return {
      onUnconfirmed(evidence: UnconfirmedOrder): void {
        observeHedge(evidence);
        if (writeFailed) throw new Error(unsavedHedgeReason);
      },
      checkHedgeResult,
      get writeFailed() { return writeFailed; },
    };
  }

  /** 仅按已核清的原号计一次。到限时残腿提示与实际成交共用同一次补写。 */
  function saveConfirmedHedge(
    managed: LiveManagedOrder, requested: number, filled: number, at: number,
  ): boolean {
    managed.inFlightHedge = null;
    managed.hedgeRetries = filled >= requested - QTY_EPS ? 0 : managed.hedgeRetries + 1;
    if (managed.hedgeRetries >= LIVE_HEDGE_MAX_RETRIES) {
      const remaining = roundNear(managed.cumFilledQty - managed.hedgedQty, LIVE_FILL_DECIMALS);
      const note = `快腿 ${managed.hedgeVenue} IOC 对冲连续 ${LIVE_HEDGE_MAX_RETRIES} 次未完全成交（残余 ${remaining}），保留残腿待人工确认`;
      liveState.attentionByPair[managed.record.pairKey] = note;
      managed.record.note = note;
      const held = livePositionsByPair.get(managed.record.pairKey);
      if (held) held.attentionReason = note;
      pushLiveEvent(managed.record.pairKey, note, at);
    }
    return saveHedgeProgress(managed.record, at);
  }

  const manualHedgeReads = new Set<string>();
  async function resolveUnknownInFlightHedge(managed: LiveManagedOrder, manual = false): Promise<boolean> {
    const inflight = managed.inFlightHedge;
    if (!inflight) return true;
    if (!flushHedgeEvidence()) {
      inflight.reason = unsavedHedgeReason;
      return false;
    }
    if (accountIdOf(managed.hedgeVenue) !== managed.hedgeAccountId || accountIdOf(managed.slowVenue) !== managed.slowAccountId) return false;
    if (!manual && (inflight.autoQueries ?? 0) >= MAX_ORIGINAL_IOC_QUERIES) {
      inflight.reason = '原号自动核查到限，请人工核查原号后再解除关注';
      return false;
    }
    const hedgeTrader = options.live?.getHedgeTrader(inflight.venue);
    const hedgeSpec = options.getVenueMarket(inflight.venue, inflight.symbol);
    if (!hedgeTrader || !hedgeSpec) return false;

    const bound = hedgeTrader.boundAccountOf?.(inflight.clientId);
    const resolvedAccountIndex = inflight.accountIndex ?? bound ?? undefined;
    const indices = options.live?.hedgeAccountIndices?.(inflight.venue);
    if ((bound != null && bound !== resolvedAccountIndex)
      || (indices && indices.length > 1 && (resolvedAccountIndex === undefined || !indices.includes(resolvedAccountIndex)))) {
      inflight.reason = '快腿原号绑定分片不明，保留在途';
      return false;
    }
    const response = trackHedgeResponse(inflight, hedgeTrader);
    const venueOrder: VenueOrder = {
      market: hedgeSpec,
      side: inflight.side,
      qty: inflight.qty,
      limit: inflight.limitPrice,
      reduceOnly: inflight.reduceOnly,
      clientId: inflight.clientId,
      verifyIdentity: true,
      onUnconfirmed: response.onUnconfirmed,
      ...(resolvedAccountIndex !== undefined ? { accountIndex: resolvedAccountIndex } : {}),
    };

    if (hedgeTrader.resolve) {
      const queryStartedAt = now();
      if (!manual) {
        inflight.autoQueries = (inflight.autoQueries ?? 0) + 1;
        if (!saveHedgeProgress(managed.record)) return false;
      }

      const resolved = response.checkHedgeResult(await hedgeTrader.resolve(venueOrder, inflight.sentAt, () => liveSignalFor()).catch(error => ({
        kind: 'unknown' as const, reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
      })));
      if (managed.inFlightHedge !== inflight || accountIdOf(managed.hedgeVenue) !== managed.hedgeAccountId
        || accountIdOf(managed.slowVenue) !== managed.slowAccountId) return false;
      if (resolved.kind === 'done') {
        const at = resolved.confirmAt ?? now();
        const boundAcc = resolvedAccountIndex ?? hedgeTrader.boundAccountOf?.(inflight.clientId) ?? null;
        if (resolved.filledQty > QTY_EPS) {
          lastHedgeFillAtByMarket.set(`${inflight.venue}:${inflight.symbol}`, at);
          creditLiveHedgeFill(managed, resolved.filledQty, resolved.avgPrice ?? inflight.expectedPx, inflight.expectedPx, inflight.fillPriceE, at, boundAcc);
        }
        // 仅收回本原号查询产生的暂停。已有反证、停用、人工核查及其他原因的关注不能随回执清除。
        if (!manual && resolved.filledQty > QTY_EPS && inflight.queryPause?.clientId === inflight.clientId
          && liveState.attentionByPair[managed.record.pairKey] === inflight.queryPause.note
          && !inflight.absenceBlocked && !inflight.observedFilledQty && !managed.unverifiedLegacyFill
          && !managed.fillCheckPending && sim.config().mode === 'live' && sim.config().on
          && !hasUnresolvedAdl(managed.record.pairKey) && !hasUnwindOwner(managed.record.pairKey)) {
          delete liveState.attentionByPair[managed.record.pairKey];
        }
        return saveConfirmedHedge(managed, inflight.qty, resolved.filledQty, at);
      }
      if (resolved.kind === 'unknown') {
        inflight.absentStreak = 0;
        inflight.lastQueryAt = queryStartedAt;
        inflight.reason = resolved.reason;
        return false;
      }
      if (resolved.kind === 'absent') {
        if (inflight.absenceBlocked || inflight.observedFilledQty) {
          inflight.absentStreak = 0;
          inflight.lastQueryAt = queryStartedAt;
          inflight.reason = '原单已见活动、成交或冲突证据，必须按原号核清';
          return false;
        }
        // 查无及净仓只能补充反证。两个分片可能相抵，签名过期也不能证明此前未成交。
        inflight.reason = '原号暂未找到，保留在途，等待原号权威终态';
        if (inflight.lastQueryAt === undefined || inflight.lastQueryAt === null || queryStartedAt - inflight.lastQueryAt >= 1_000) {
          inflight.absentStreak = (inflight.absentStreak ?? 0) + 1;
          inflight.lastQueryAt = queryStartedAt;
        }
        const expiryMs = options.live?.hedgeOrderExpiryMs?.(inflight.venue) ?? ORDER_EXPIRY_MS[inflight.venue];
        const expired = queryStartedAt - inflight.sentAt >= expiryMs;
        const baseline = inflight.preSendAccountBaseline ?? null;
        if (
          expired
          && (inflight.absentStreak ?? 0) >= 3
          && baseline?.clean === true
          && options.live?.readHedgePosition
        ) {
          const afterResolveAt = now();
          const changed = snapshotPendingHedge(inflight);
          const { absentStreak, lastQueryAt, status } = inflight;
          const freshPos = await options.live.readHedgePosition(inflight.venue, inflight.symbol, liveSignalFor()).catch(() => null);
          // 未决单的先前请求仍可能在读仓期间推送回报，须在最后一次等待后重新确认判空条件。
          if (liveOrdersByCloid.get(managed.cloid) !== managed || changed(managed.inFlightHedge)
            || inflight.status !== status || inflight.absentStreak !== absentStreak || inflight.lastQueryAt !== lastQueryAt
            || inflight.preSendAccountBaseline !== baseline || !baseline.clean || inflight.absenceBlocked
            || inflight.observedFilledQty || unsavedHedgeEvidence) {
            inflight.absentStreak = 0;
            inflight.reason = '查后实仓读取期间原单或反证发生变化，继续按原号核实';
            return false;
          }
          if (freshPos && freshPos.at >= afterResolveAt && Math.abs(freshPos.qty - baseline.qty) <= 1e-9) {
            inflight.reason = '连续查无且合计净仓未变，仍须按原号核清分片成交';
            return false;
          }
          if (freshPos && freshPos.at >= afterResolveAt && Math.abs(freshPos.qty - baseline.qty) > 1e-9) {
            inflight.absenceBlocked = true;
            inflight.reason = `原号连续查无但查后全户实仓已变化（基线 ${baseline.qty}，实读 ${freshPos.qty}），保留待核严禁补发`;
          }
        }
      }
    }
    return false;
  }

  function recordUnpairedClose(managed: LiveManagedOrder): boolean {
    // 旧快照可能把逐笔和累计相加。反证补存不能把未核实的差额变成本地已减仓。
    if (managed.unverifiedLegacyFill) return false;
    const { pairKey } = managed.record;
    const credited = managed.manualSlowClosedQty ?? 0;
    const delta = roundNear(managed.cumFilledQty - managed.hedgedQty - credited, LIVE_FILL_DECIMALS);
    if (managed.inFlightHedge !== null || !(delta > QTY_EPS)) return false;
    const pos = livePositionsByPair.get(pairKey);
    const note = 'ALO 平仓与 ADL 同时发生，保留原号与未配对成交，请人工核实双腿残量';
    if (pos && pos.id === managed.reducePositionId) {
      syncSlowLegUnhedgedAdlReduction(pos, delta, LIVE_FILL_DECIMALS);
      managed.manualSlowClosedQty = roundNear(credited + delta, LIVE_FILL_DECIMALS);
      pos.attentionReason = note;
    }
    managed.record.note = note;
    liveState.attentionByPair[pairKey] = note;
    return true;
  }

  function saveHandoffTerminal(managed: LiveManagedOrder): boolean {
    if (!requiresAdlHandoff(managed)) return true;
    return saveHedgeProgress(managed.record);
  }

  /** 仅在原号已证实零成交终态，或完整查无链路全部成立后调用。零成交单没有首笔源时。 */
  function clearZeroOpeningEvidence(order: LiveManagedOrder): void {
    if (!order.pendingOpeningAdls?.length || openingWindowReads.has(order)
      || order.cumFilledQty !== 0 || order.tidFilledQty !== 0 || order.hedgedQty !== 0 || order.inFlightHedge
      || order.fillCheckPending || order.unverifiedLegacyFill || accountIdOf(order.slowVenue) !== order.slowAccountId) return;
    delete order.pendingOpeningAdls;
  }

  function saveCompletedAdl(pairKey: string): void {
    // ADL 调整期间撤余回报可能已经结清。和 ADL 终态同一事务归档，不等下一次成交。
    for (const order of liveOrdersForPair(pairKey)) {
      if (order.record.role === 'close' && canSettleLiveOrder(order)) {
        deferredHedgeOrders.set(order.record.id, order.record);
      }
    }
    saveHedgeProgress();
  }

  /** 冲突只拦新号。快腿原号未核清时先保留订单，查明后才单扣实际未配对的慢腿余量。 */
  function blockNewHedge(managed: LiveManagedOrder): boolean {
    if (managed.unverifiedLegacyFill || accountIdOf(managed.slowVenue) !== managed.slowAccountId
      || accountIdOf(managed.hedgeVenue) !== managed.hedgeAccountId) return true;
    const { pairKey, role } = managed.record;
    const held = livePositionsByPair.get(pairKey);
    if (held && (held.closingPending || !matchesEntryAccount(held))) return true;
    if (role === 'open' && (openingWindowReads.has(managed) || requiresAdlHandoff(managed))) return true;
    if (role === 'close' && (hasUnresolvedAdl(pairKey) || managed.manualSlowClosedQty)) {
      if (recordUnpairedClose(managed)) saveHedgeProgress(managed.record);
      return true;
    }
    return Boolean(liveState.attentionByPair[pairKey]) || managed.hedgeRetries >= LIVE_HEDGE_MAX_RETRIES;
  }

  function closeAccountIndices(order: Pick<LiveManagedOrder, 'hedgeVenue' | 'slowVenue' | 'hedgeAccountId' | 'slowAccountId' | 'hedgeIndices'>, pos: MakerPosition | undefined): number[] {
    const configured = options.live?.hedgeAccountIndices?.(order.hedgeVenue);
    if (!configured?.length || new Set(configured).size !== configured.length
      || configured.some(i => !Number.isSafeInteger(i) || i < 0)
      || (order.hedgeIndices !== undefined && (!Array.isArray(order.hedgeIndices)
        || order.hedgeIndices.join() !== [...configured].sort((a, b) => a - b).join()))
      || accountIdOf(order.hedgeVenue) !== order.hedgeAccountId || accountIdOf(order.slowVenue) !== order.slowAccountId
      || Object.keys(pos?.hedgeShardQtys ?? {}).some(key => !configured.includes(Number(key)))) {
      throw new VarLighterError(409, 'account_changed', '平仓原号绑定账户或分片不可核验，请保留人工关注');
    }
    return [...configured].sort((a, b) => a - b);
  }

  function checkArchivedZero(order: LiveManagedOrder) {
    const p = parseMakerPairKey(order.record.pairKey);
    if (order.archiveConflict) throw new VarLighterError(409, 'archive_conflict', order.archiveConflict);
    if (!p || p.slowVenue !== order.slowVenue || p.hedgeVenue !== order.hedgeVenue
      || p.slowSymbol !== order.slowSymbol || p.hedgeSymbol !== order.hedgeSymbol
      || order.record.status !== 'canceled' || order.record.mode !== 'live' || order.record.role !== 'open'
      || order.record.cloid !== order.cloid || !Number.isSafeInteger(order.clientId) || cloidOf(order.clientId).toLowerCase() !== order.cloid
      || !order.slowTerminal || order.cumFilledQty !== 0 || order.hedgedQty !== 0 || order.tidFilledQty !== 0
      || order.record.filledQty !== 0 || order.record.hedgedQty !== 0 || order.inFlightHedge !== null || order.fillCheckPending
      || order.unverifiedLegacyFill || order.pendingOpeningAdls?.length || !Number.isFinite(order.preOrderSlowPosQty)
      || !Number.isSafeInteger(order.record.createdAt) || !Number.isSafeInteger(order.record.doneAt)
      || order.record.doneAt! < order.record.createdAt
      || accountIdOf(order.hedgeVenue) !== order.hedgeAccountId || accountIdOf(order.slowVenue) !== order.slowAccountId
      || (options.live?.accountIdOf && (!options.live.accountIdOf(order.slowVenue) || !options.live.accountIdOf(order.hedgeVenue)))) {
      throw new VarLighterError(409, 'account_changed', '核零原单、发单前持仓或双腿原账户无法核实，请保留隔离');
    }
    if (options.live?.hedgeAccountIndices || order.hedgeIndices) closeAccountIndices(order, undefined);
  }

  function holdArchivedOrder(order: LiveManagedOrder, note: string) {
    if (order.archiveConflict) return;
    order.archiveConflict = note;
    liveState.attentionByPair[order.record.pairKey] = note;
    saveHedgeProgress();
  }

  function observeArchivedFill(event: HlOrderUpdateEvent | HlUserFillEvent) {
    for (const order of liveState.attentionOrders) {
      if (event.slowVenue === order.slowVenue && (event.cloid?.toLowerCase() === order.cloid
        || (order.oid !== null && order.oid === event.oid))) {
        holdArchivedOrder(order, '核零后原号出现迟到成交，禁止按零成交解除，请核对交易所逐笔与原账');
      }
    }
  }

  function verifyCloseShards(
    indices: number[], shards: Record<number, number> | null | undefined, total: number, tol: number,
  ): Record<string, number> {
    const actual = indices.length === 1 ? { [indices[0]!]: total } : shards;
    if (!actual || Object.keys(actual).length !== indices.length
      || indices.some(i => !Number.isFinite(actual[i]) || actual[i]! * Math.sign(total) < -QTY_EPS
        || (Math.abs(total) <= tol && Math.abs(actual[i]!) > QTY_EPS))
      || Math.abs(indices.reduce((sum, i) => sum + actual[i]!, 0) - total) > QTY_EPS) {
      throw new VarLighterError(409, 'hedge_shard_unverified', '快腿分片实仓读取不完整、方向相抵或与合计不符，请保留人工关注');
    }
    return Object.fromEntries(indices.filter(i => Math.abs(actual[i]!) > QTY_EPS).map(i => [i, Math.abs(actual[i]!)]));
  }

  function pauseForOriginalOrder(managed: LiveManagedOrder, pending: LiveInFlightHedge, note: string): void {
    const key = managed.record.pairKey;
    const previous = liveState.attentionByPair[key];
    const exhausted = (pending.autoQueries ?? 0) >= MAX_ORIGINAL_IOC_QUERIES;
    if (exhausted) note = '原号自动核查到限，请人工核实后再解除关注。' + note;
    if (!previous || (pending.queryPause?.clientId === pending.clientId && previous === pending.queryPause.note)) {
      pending.queryPause = exhausted ? undefined : { clientId: pending.clientId, note };
      liveState.attentionByPair[key] = note;
    }
    managed.record.note = note;
  }

  function runOrderHedgeLoop(managed: LiveManagedOrder): Promise<void> {
    const existing = hedgeLoopPromises.get(managed.cloid);
    if (existing) return existing;
    if (!flushHedgeEvidence() || liveOrdersByCloid.get(managed.cloid) !== managed) return Promise.resolve();
    if (managed.inFlightHedge && ((managed.inFlightHedge.autoQueries ?? 0) >= MAX_ORIGINAL_IOC_QUERIES || manualHedgeReads.has(managed.cloid))) return Promise.resolve();
    if (managed.inFlightHedge === null && blockNewHedge(managed)) return Promise.resolve();

    let settledSync = false;
    const loop = trackLiveTask((async () => {
      try {
        while (!closed) {
          if (managed.inFlightHedge !== null) {
            const cleared = await resolveUnknownInFlightHedge(managed);
            if (!cleared) {
              if (!managed.inFlightHedge) return;
              const note = `快腿 ${managed.hedgeVenue} 对冲单状态未知（${managed.inFlightHedge?.reason ?? '等待原号核实'}），已挂起阻塞重发`;
              pauseForOriginalOrder(managed, managed.inFlightHedge, note);
              saveHedgeProgress(managed.record);
              return;
            }
          }

          const rawDelta = roundNear(managed.cumFilledQty - managed.hedgedQty, LIVE_FILL_DECIMALS);
          if (!(rawDelta > QTY_EPS)) break;

          if (blockNewHedge(managed)) return;

          const sendable = floorTo(rawDelta, managed.sharedSizeDecimals);
          if (!managed.slowTerminal && sendable < managed.minExecQty - QTY_EPS) {
            // 慢腿仍在簿且当前微小部分成交尚未满双腿最小执行额，等待后续增量或撤单终结后一次性收口。
            break;
          }

          const hedgeTrader = options.live?.getHedgeTrader(managed.hedgeVenue);
          const hedgeSpec = options.getVenueMarket(managed.hedgeVenue, managed.hedgeSymbol);
          if (!hedgeTrader || !hedgeSpec) {
            const note = `快腿 ${managed.hedgeVenue}:${managed.hedgeSymbol} 交易器或目录不可用，保留待对冲差额 ${rawDelta}`;
            liveState.attentionByPair[managed.record.pairKey] = note;
            persistLiveSnapshot(now(), { orders: [managed.record] });
            return;
          }

          const hedgeStream = options.getStream(managed.hedgeVenue);
          const hedgeDepth = hedgeStream?.depth(hedgeSpec.id, 0) ?? null;
          const hedgeSide: MakerSide = managed.record.side === 'buy' ? 'sell' : 'buy';
          const isCloseRole = managed.record.role === 'close';
          const shardPick = isCloseRole
            ? await pickPositionHedgeShard(
                livePositionsByPair.get(managed.record.pairKey),
                hedgeSide,
                sendable,
                LIVE_FILL_DECIMALS,
              )
            : { qty: sendable };
          if (isCloseRole && (closed || liveOrdersByCloid.get(managed.cloid) !== managed
            || managed.inFlightHedge !== null || blockNewHedge(managed)
            || livePositionsByPair.get(managed.record.pairKey)?.id !== managed.reducePositionId || unsavedHedgeEvidence)) return;
          const stepDelta = floorTo(shardPick.qty, managed.sharedSizeDecimals);
          const targetAccountIndex = shardPick.accountIndex;
          if (!(stepDelta > QTY_EPS)) {
            const note = `待对冲尾量 ${rawDelta} 不足共同数量步长，转人工确认`;
            liveState.attentionByPair[managed.record.pairKey] = note;
            managed.record.note = note;
            const position = livePositionsByPair.get(managed.record.pairKey);
            if (position) position.attentionReason = note;
            saveHedgeProgress(managed.record);
            return;
          }
          const baseSlipBps = options.live?.hedgeMaxSlippageBps ?? 35;
          const cappedRetries = Math.min(Math.max(0, managed.hedgeRetries), LIVE_HEDGE_MAX_RETRIES);
          const effSlipBps = baseSlipBps + cappedRetries * 20;
          const refPx = managed.record.hedgeExpectedPx ?? managed.record.refLighterMid ?? currentAvgFillPriceE(managed);
          const planned = buildHedgeIocLimit(hedgeSpec, hedgeDepth, hedgeSide, stepDelta, refPx, effSlipBps);
          if (!planned) {
            managed.hedgeRetries++;
            if (managed.hedgeRetries >= LIVE_HEDGE_MAX_RETRIES) {
              const note = `快腿 ${managed.hedgeVenue} 盘口无效无法规划保护限价 IOC，保留残腿 ${rawDelta} 待人工确认`;
              liveState.attentionByPair[managed.record.pairKey] = note;
              persistLiveSnapshot(now(), { orders: [managed.record] });
            }
            return;
          }

          if (stepDelta < (hedgeSpec.minBase || 0) - QTY_EPS || (hedgeSpec.minQuote > 0 && stepDelta * planned.expectedPx + 1e-6 < hedgeSpec.minQuote)) {
            const note = `待对冲尾量 ${stepDelta} 低于快腿最小委托门槛，转人工确认`;
            liveState.attentionByPair[managed.record.pairKey] = note;
            managed.record.note = note;
            persistLiveSnapshot(now(), { orders: [managed.record] });
            return;
          }

          const sentAt = now();
          const hedgeClientId = allocateLiveClientId();
          const fillPriceE = pendingFillPriceE(managed);
          const preSendHedgePosQty = ownedSignedHedgeQty(managed.hedgeVenue, managed.hedgeSymbol);
          const hedgeMarketKey = `${managed.hedgeVenue}:${managed.hedgeSymbol}`;
          const rawBaseline = options.live?.peekFreshHedgeAccountBaseline?.(managed.hedgeVenue, managed.hedgeSymbol, sentAt) ?? null;
          const hasConcurrentSameHedgeMarket = [...liveOrdersByCloid.values()].some(
            other => other.cloid !== managed.cloid
              && other.hedgeVenue === managed.hedgeVenue
              && other.hedgeSymbol === managed.hedgeSymbol
              && (other.inFlightHedge !== null || other.cumFilledQty > other.hedgedQty + QTY_EPS),
          ) || Object.values(liveInFlightUnwinds).some(
            u => u.hedgeVenue === managed.hedgeVenue && u.hedgeSymbol === managed.hedgeSymbol,
          );
          const lastFillOnMarket = lastHedgeFillAtByMarket.get(hedgeMarketKey) ?? -Infinity;
          const baselineClean = Boolean(
            rawBaseline
            && Number.isFinite(rawBaseline.qty)
            && rawBaseline.at <= sentAt
            && sentAt - rawBaseline.at <= 15_000
            && rawBaseline.at > lastFillOnMarket
            && !hasConcurrentSameHedgeMarket,
          );
          managed.inFlightHedge = {
            clientId: hedgeClientId,
            venue: managed.hedgeVenue,
            symbol: managed.hedgeSymbol,
            side: hedgeSide,
            qty: stepDelta,
            limitPrice: planned.limitPrice,
            expectedPx: planned.expectedPx,
            reduceOnly: isCloseRole,
            role: managed.record.role,
            fillPriceE,
            sentAt,
            status: 'sending',
            preSendHedgePosQty,
            preSendAccountBaseline: rawBaseline ? { qty: rawBaseline.qty, at: rawBaseline.at, clean: baselineClean } : null,
            absentStreak: 0,
            lastQueryAt: null,
            reason: null,
            ...(targetAccountIndex !== undefined ? { accountIndex: targetAccountIndex } : {}),
          };

          // L212 铁律：快腿发单前先落盘 inFlightHedge 与 clientId；写库失败立即中止发单！
          try {
            persistLiveSnapshot(sentAt, { orders: [managed.record] });
          } catch (error) {
            managed.inFlightHedge = null;
            logDbError('快腿对冲发单前写库失败，已中止发单', error);
            return;
          }

          const inflight = managed.inFlightHedge;
          const response = trackHedgeResponse(inflight, hedgeTrader);
          let outcome: OrderOutcome;
          try {
            outcome = await hedgeTrader.place(
              {
                market: hedgeSpec,
                side: hedgeSide,
                qty: stepDelta,
                limit: planned.limitPrice,
                reduceOnly: isCloseRole,
                clientId: hedgeClientId,
                verifyIdentity: true,
                onUnconfirmed: response.onUnconfirmed,
                ...(targetAccountIndex !== undefined ? { accountIndex: targetAccountIndex } : {}),
              },
              () => liveSignalFor(),
            );
          } catch (error) {
            outcome = {
              kind: 'unknown',
              reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
            };
          }

          outcome = response.checkHedgeResult(outcome);
          const boundAcc = inflight.accountIndex ?? hedgeTrader.boundAccountOf?.(hedgeClientId) ?? null;
          if (boundAcc !== null && managed.inFlightHedge.accountIndex === undefined) {
            managed.inFlightHedge.accountIndex = boundAcc;
          }
          const ackAt = now();
          if (outcome.kind === 'done') {
            const actualFilled = Math.max(0, Math.min(stepDelta, outcome.filledQty));
            if (actualFilled > QTY_EPS) {
              lastHedgeFillAtByMarket.set(hedgeMarketKey, outcome.confirmAt ?? ackAt);
              creditLiveHedgeFill(
                managed,
                actualFilled,
                outcome.avgPrice && outcome.avgPrice > 0 ? outcome.avgPrice : planned.expectedPx,
                planned.expectedPx,
                fillPriceE,
                outcome.confirmAt ?? ackAt,
                boundAcc,
              );
            }
            if (!saveConfirmedHedge(managed, stepDelta, actualFilled, ackAt)) return;
            continue;
          }

          // outcome.kind === 'unknown'：严禁盲目补发第二笔 IOC！
          managed.inFlightHedge.status = 'unknown';
          managed.inFlightHedge.reason = outcome.reason;
          const resolvedImmediately = !response.writeFailed && saveHedgeProgress(managed.record)
            && await resolveUnknownInFlightHedge(managed);
          if (!resolvedImmediately) {
            if (!managed.inFlightHedge) return;
            const note = `快腿 ${managed.hedgeVenue} IOC 对冲回执未知（${inflight.reason ?? outcome.reason}），转待核严禁重发`;
            pauseForOriginalOrder(managed, inflight, note);
            saveHedgeProgress(managed.record);
            pushLiveEvent(managed.record.pairKey, note, now());
            return;
          }
        }

        finalizeLiveOrderIfSettled(managed, now());
      } finally {
        settledSync = true;
        hedgeLoopPromises.delete(managed.cloid);
        options.onConfigOrStateChanged();
      }
    })());

    if (!settledSync) {
      hedgeLoopPromises.set(managed.cloid, loop);
    }
    return loop;
  }

  function requestFillCheck(managed: LiveManagedOrder): void {
    managed.fillCheckPending = true;
    fillCheckRevisions.set(managed, (fillCheckRevisions.get(managed) ?? 0) + 1);
  }

  function rejectLowerTerminal(managed: LiveManagedOrder, filled: number): boolean {
    if (filled >= managed.cumFilledQty - QTY_EPS && filled <= managed.record.qty + QTY_EPS) return false;
    requestFillCheck(managed);
    managed.record.note = '慢腿原号终态累计与已知成交冲突，保留原号继续核对';
    if (managed.unverifiedLegacyFill) {
      liveState.attentionByPair[managed.record.pairKey] ??= '旧版慢腿累计量与原号冲突，不按旧差额对冲，请人工核对';
    }
    saveHedgeProgress(managed.record);
    return true;
  }

  function matchesSlowStatus(managed: LiveManagedOrder, status: Extract<OrderStatusInspect, { kind: 'order' }>): boolean {
    return status.origQty === managed.record.qty
      && Number.isFinite(status.filledQty) && status.filledQty >= 0 && status.filledQty <= managed.record.qty + QTY_EPS
      && (managed.oid === null || status.oid === managed.oid || (status.oid === null && !managed.unverifiedLegacyFill));
  }

  function rejectConflictingStatus(managed: LiveManagedOrder, status: Extract<OrderStatusInspect, { kind: 'order' }>): boolean {
    if (matchesSlowStatus(managed, status)) return false;
    requestFillCheck(managed);
    managed.record.note = '慢腿查单身份或数量与原委托冲突，保留原号继续核对';
    saveHedgeProgress(managed.record);
    return true;
  }

  function belongsToSlowOrder(
    managed: LiveManagedOrder, fill: HlUserFillEvent | HlOrderUpdateEvent | HlOpenOrderEntry, oid = managed.oid,
  ): boolean {
    return fill.slowVenue === managed.slowVenue && fill.coin === managed.slowCoin && fill.side === managed.record.side
      && (fill.cloid ? fill.cloid.toLowerCase() === managed.cloid : oid !== null && fill.oid === oid)
      && (fill.oid === null || oid === null || fill.oid === oid);
  }

  function applyMeasuredCost(managed: LiveManagedOrder, qty = managed.tidFilledQty, quote = managed.tidQuoteSum): void {
    if (managed.fillCheckPending || !(qty > QTY_EPS) || Math.abs(qty - managed.cumFilledQty) > QTY_EPS) return;
    managed.fillQuoteSum = quote;
    managed.exactFillCost = true;
    managed.record.fillPrice = currentAvgFillPriceE(managed);
    reconcileOpenFillCost(managed);
  }

  function rememberSlowEntry(managed: LiveManagedOrder, fill: HlUserFillEvent): void {
    if (managed.record.role === 'open' && accountIdOf(managed.slowVenue) === managed.slowAccountId
      && Number.isSafeInteger(fill.time) && fill.time > 0) {
      managed.firstSlowFillAt = Math.min(managed.firstSlowFillAt ?? Infinity, fill.time);
      const pos = livePositionsByPair.get(managed.record.pairKey);
      const entry = liveState.entryEvidence?.find(e => e.pairKey === managed.record.pairKey
        && e.positionId === pos?.id && e.orderId === managed.record.id && e.accountId === managed.slowAccountId);
      if (entry) entry.at = Math.min(entry.at || Infinity, fill.time);
    }
  }

  function applyLiveFillEventToOrder(managed: LiveManagedOrder, fill: HlUserFillEvent, inWindow = false): void {
    if (!belongsToSlowOrder(managed, fill) || managed.seenFillTids.includes(fill.tid)) return;
    rememberSlowEntry(managed, fill);
    const nextTids = roundNear(managed.tidFilledQty + fill.sz, LIVE_FILL_DECIMALS);
    if (managed.seenFillTids.length >= SEEN_FILL_TIDS_LIMIT || !(nextTids > managed.tidFilledQty)
      || nextTids > managed.record.qty + QTY_EPS || !Number.isFinite(fill.sz * fill.px)) {
      // 绝不逐出旧 tid 再把回放当新成交。达到上限后，新增量只认原号累计或完整去重历史。
      requestFillCheck(managed);
      if (!inWindow) saveHedgeProgress(managed.record);
      return;
    }
    if (managed.cumFilledQty > managed.tidFilledQty + QTY_EPS) requestFillCheck(managed);
    managed.seenFillTids.push(fill.tid);
    managed.tidFilledQty = nextTids;
    managed.tidQuoteSum += fill.sz * fill.px;

    managed.record.touched = true;
    const prevCum = managed.cumFilledQty;
    if (managed.tidFilledQty > prevCum + QTY_EPS) {
      managed.cumFilledQty = managed.tidFilledQty;
      managed.fillQuoteSum += (managed.cumFilledQty - prevCum) * fill.px;
      managed.exactFillCost = false;
      managed.record.filledQty = managed.cumFilledQty;
      managed.record.fillPrice = currentAvgFillPriceE(managed);
    }
    if (fill.oid !== null && managed.oid === null) managed.oid = fill.oid;
    if (managed.record.restingAt === null) {
      managed.record.restingAt = fill.time;
      bumpLiveFunnel('placed');
    }
    if (inWindow) return;
    if (managed.tidFilledQty >= managed.record.qty - QTY_EPS && !managed.unverifiedLegacyFill) {
      managed.slowTerminal = true;
      managed.fillCheckPending = false;
    }
    applyMeasuredCost(managed);
    saveHedgeProgress(managed.record, fill.receivedAt);
  }

  /** 先校验整组，再允许其影响开仓源时、订单绑定或累计金额。重复 tid 也可能补齐原号。 */
  function inspectSlowFills(order: LiveManagedOrder, fills: readonly HlUserFillEvent[], oid: number | null) {
    const unique = new Map<number, HlUserFillEvent>();
    let qty = 0, quote = 0;
    for (const fill of fills) {
      const previous = unique.get(fill.tid);
      if (!belongsToSlowOrder(order, fill, oid) || !(fill.sz > 0 && fill.px > 0)
        || (previous && (previous.sz !== fill.sz || previous.px !== fill.px))) return null;
      if (previous) continue;
      unique.set(fill.tid, fill);
      qty = roundNear(qty + fill.sz, LIVE_FILL_DECIMALS);
      quote += fill.sz * fill.px;
    }
    if (!(qty > 0 && qty <= order.record.qty + QTY_EPS && Number.isFinite(quote))) return null;
    return { oid, unique, qty, quote };
  }

  /** 合并一份同号证据时不等待网络、不提前归档。仅发起读取后没有新反证的完整窗口可解除待核。 */
  function mergeSlowFillWindow(
    order: LiveManagedOrder, checked: ReturnType<typeof inspectSlowFills>, complete: boolean, revision: number | undefined,
  ): { complete: boolean; qty: number } {
    if (!checked || (order.oid !== null && checked.oid !== null && order.oid !== checked.oid)) {
      requestFillCheck(order);
      saveHedgeProgress(order.record);
      return { complete: false, qty: 0 };
    }
    const { oid, unique, qty, quote } = checked;
    order.oid ??= oid;
    const unchanged = revision === fillCheckRevisions.get(order);
    const verified = unchanged && complete && qty >= order.cumFilledQty - QTY_EPS;
    // 逐笔正好覆盖已入账前缀时，先还原该部分金额，防止把两笔均价套给第二笔。
    if (verified && order.cumFilledQty > 0 && !order.exactFillCost && !order.unverifiedLegacyFill) {
      let prefixQty = 0, prefixQuote = 0;
      for (const fill of unique.values()) {
        prefixQty = roundNear(prefixQty + fill.sz, LIVE_FILL_DECIMALS);
        prefixQuote += fill.sz * fill.px;
        if (prefixQty >= order.cumFilledQty - QTY_EPS) {
          applyMeasuredCost(order, prefixQty, prefixQuote);
          break;
        }
      }
    }
    for (const fill of unique.values()) applyLiveFillEventToOrder(order, fill, true);
    if (verified && qty >= order.cumFilledQty - QTY_EPS) {
      order.cumFilledQty = qty;
      order.record.filledQty = qty;
      order.record.touched = true;
      order.fillCheckPending = false;
      delete order.unverifiedLegacyFill;
      applyMeasuredCost(order, qty, quote);
    } else {
      applyMeasuredCost(order);
    }
    if (order.cumFilledQty >= order.record.qty - QTY_EPS && !order.unverifiedLegacyFill) order.slowTerminal = true;
    saveHedgeProgress(order.record);
    return { complete: complete && unchanged, qty };
  }

  /** 同一开仓单可能同时读重连和查无窗口。读回前只准核快腿原号，避免定时器先按聚合量发新号。 */
  function holdOpeningHedges(orders: Iterable<LiveManagedOrder>): () => void {
    const opening = [...orders].filter(o => o.record.role === 'open');
    for (const o of opening) openingWindowReads.set(o, (openingWindowReads.get(o) ?? 0) + 1);
    return () => {
      for (const o of opening) {
        const active = openingWindowReads.get(o)! - 1;
        if (active) openingWindowReads.set(o, active);
        else openingWindowReads.delete(o);
      }
    };
  }

  /** 无本地仓位时，实时回报可能晚于本次历史取样，也可能属于上一仓。等同一原单的首笔源时。 */
  function deferOpeningAdl(order: LiveManagedOrder, fill: HlUserFillEvent): boolean {
    if (order.record.role !== 'open' || fill.slowVenue !== order.slowVenue
      || fill.coin !== order.slowCoin || fill.side === order.record.side
      || accountIdOf(order.slowVenue) !== order.slowAccountId) return false;
    const waiting = order.pendingOpeningAdls ?? [];
    // 暂存后即使 IOC 先落账建仓，也只有原单完整窗口能认领事件，不能经普通 ADL 入口抢先处理。
    if (!waiting.length && (!openingWindowReads.has(order) || livePositionsByPair.has(order.record.pairKey))) return false;
    if (waiting.some(e => e.tid === fill.tid)) return true;
    if (waiting.length >= PROCESSED_ADL_TIDS_LIMIT) return false; // 已满则走原有人工交接，不挤掉旧证据。
    const { tid, coin, slowVenue, symbol, side, time, isSnapshot, isAdl, adlReducedQty, receivedAt } = fill;
    order.pendingOpeningAdls = [...waiting, { tid, coin, slowVenue, symbol, side, time, isSnapshot, isAdl, adlReducedQty, receivedAt }];
    order.record.note = '首仓与实时 ADL 归属待核，等待原号完整成交窗口';
    saveHedgeProgress(order.record);
    return true;
  }

  /** 首笔快腿确认前，本地还没有足额持仓可承接 ADL。整窗预检，不能把事件截到旧仓量或猜净量发单。 */
  function handOffOpeningAdls(
    order: LiveManagedOrder, fills: readonly OpeningAdlEvidence[], checked?: ReturnType<typeof inspectSlowFills>,
  ): void {
    const { pairKey, role, side } = order.record;
    if (role !== 'open' || !fills.length || fills[0]!.slowVenue !== order.slowVenue
      || liveOrdersByCloid.get(order.cloid) !== order || accountIdOf(order.slowVenue) !== order.slowAccountId) return;
    // 同量不代表同一笔。窗口可能只覆盖旧累计之后的成交，实时 ADL 也可能比取样时刻晚。
    const possibleIncrement = checked && [...checked.unique.keys()].some(tid => !order.seenFillTids.includes(tid));
    if (!order.pendingOpeningAdls?.length && !openingWindowReads.has(order) && !possibleIncrement
      && Math.max(order.cumFilledQty, checked?.qty ?? 0) <= order.hedgedQty + QTY_EPS) return;
    const pos = livePositionsByPair.get(pairKey);
    const entryAt = order.firstSlowFillAt;
    const events = new Map<number, OpeningAdlEvidence>();
    for (const fill of fills) {
      if (!fill.isAdl || fill.isSnapshot || fill.slowVenue !== order.slowVenue || fill.coin !== order.slowCoin
        || fill.side === side || !(fill.adlReducedQty > QTY_EPS) || liveState.processedAdlTids.includes(fill.tid)
        || (entryAt !== undefined && Number.isSafeInteger(fill.time) && fill.time > 0 && fill.time < entryAt)) continue;
      events.set(fill.tid, fill);
    }
    if (!events.size) return;
    const total = [...events.values()].reduce((sum, event) => sum + event.adlReducedQty, 0);
    // 暂存期间已发的 IOC 可能先确认并建仓。该持仓没有处理过这笔实时 ADL，不能跳过交接。
    if (!order.pendingOpeningAdls?.length && pos && pos.side === side && pos.qty >= total - QTY_EPS) return;
    const note = '开仓成交与慢腿 ADL 重叠，本地仓位不足以核对减仓归属，保留原号，请人工核实双腿及分片';
    for (const fill of events.values()) {
      markAdlProcessed(fill.tid);
      liveState.adlIncidents.push({
        id: `adl-${fill.slowVenue}-${fill.tid}`, pairKey, slowVenue: order.slowVenue,
        hedgeVenue: order.hedgeVenue, symbol: fill.symbol, tid: fill.tid,
        adlQty: fill.adlReducedQty, remainingQty: fill.adlReducedQty, reducedQty: 0,
        attempts: 0, tier: 1, status: 'manual_review', note, at: fill.receivedAt,
      });
    }
    if (pos) pos.attentionReason = note;
    order.record.note = note;
    liveState.attentionByPair[pairKey] = note;
    saveHedgeProgress(order.record);
    pushLiveEvent(pairKey, note, now());
  }

  /** 同一原号的明细先归并，最后一行到达后再核单和对冲。中途 ADL 仍先接管已见平仓增量。 */
  async function replaySlowFillWindow(
    result: HlUserFillsWindowResult, revisions: ReadonlyMap<LiveManagedOrder, number | undefined>, venue: CanonicalMakerSlowVenue, target?: LiveManagedOrder,
  ): Promise<{ complete: boolean; qty: number }> {
    const complete = result.complete && !result.truncated && !result.error;
    const groups = new Map<LiveManagedOrder, { fills: HlUserFillEvent[]; first: number; last: number }>();
    const owners = new Map<number, LiveManagedOrder>();
    // 仅在同一交易场所内建立临时双向索引。允许仅有 oid 的成交排在补齐 cloid 的明细之前。
    const byOid = new Map<number, LiveManagedOrder>();
    const byOrder = new Map<LiveManagedOrder, number>();
    const conflicting = new Set<LiveManagedOrder>();
    function associate(order: LiveManagedOrder, oid: number): void {
      const other = byOid.get(oid);
      if (other && other !== order) {
        conflicting.add(other);
        conflicting.add(order);
      } else byOid.set(oid, order);
      if (byOrder.has(order) && byOrder.get(order) !== oid) conflicting.add(order);
      else byOrder.set(order, oid);
    }
    for (const order of liveOrdersByCloid.values()) {
      if (order.slowVenue === venue && order.oid !== null) associate(order, order.oid);
    }
    for (const fill of result.fills) {
      if (fill.isAdl || fill.slowVenue !== venue || !fill.cloid || fill.oid === null) continue;
      const order = liveOrdersByCloid.get(fill.cloid.toLowerCase());
      if (order && belongsToSlowOrder(order, fill)) associate(order, fill.oid);
    }
    for (const [i, fill] of result.fills.entries()) {
      if (fill.isAdl || fill.slowVenue !== venue) continue;
      observeArchivedFill(fill);
      const cloid = fill.cloid?.toLowerCase();
      const order = (cloid ? liveOrdersByCloid.get(cloid) : undefined)
        ?? (fill.oid === null ? undefined : byOid.get(fill.oid));
      if (!order || !revisions.has(order)) continue;
      const group = groups.get(order) ?? { fills: [] as HlUserFillEvent[], first: i, last: i };
      group.fills.push(fill);
      group.last = i;
      owners.set(i, order);
      groups.set(order, group);
    }
    const inspected = new Map<LiveManagedOrder, ReturnType<typeof inspectSlowFills>>();
    for (const [order, group] of groups) {
      const checked = conflicting.has(order) ? null : inspectSlowFills(order, group.fills, byOrder.get(order) ?? null);
      inspected.set(order, checked);
      // 历史可能先返回 ADL，再返回更早的一笔开仓。仅预读源时，不提前记账。
      if (checked) for (const fill of checked.unique.values()) rememberSlowEntry(order, fill);
    }
    const adls = result.fills.filter(f => f.isAdl && !f.isSnapshot && f.slowVenue === venue);
    for (const [order, revision] of revisions) {
      const checked = inspected.get(order);
      const waiting = order.pendingOpeningAdls;
      if (!waiting?.length) {
        if (adls.length) handOffOpeningAdls(order, adls, checked);
        continue;
      }
      if (!complete || openingWindowReads.has(order) || !checked || checked.qty < order.cumFilledQty - QTY_EPS
        || !order.seenFillTids.every(tid => checked.unique.has(tid))
        || revision !== fillCheckRevisions.get(order) || liveOrdersByCloid.get(order.cloid) !== order
        || accountIdOf(venue) !== order.slowAccountId || !order.firstSlowFillAt) continue;
      // 聚合先建仓时还没有首笔源时。完整窗口补齐后，同窗重复出现的旧事件也必须排除。
      const pos = livePositionsByPair.get(order.record.pairKey);
      if (pos && pos.entryOrderId === order.record.id && pos.side === order.record.side
        && !liveState.entryEvidence?.some(e => e.pairKey === pos.pairKey && e.positionId === pos.id)) {
        (liveState.entryEvidence ??= []).push({
          pairKey: pos.pairKey, positionId: pos.id, orderId: order.record.id,
          accountId: order.slowAccountId, hedgeAccountId: order.hedgeAccountId, at: order.firstSlowFillAt,
        });
      }
      // 只以交易所源时排除旧仓。合并同号事件后再处理，首次累计保存时同步清掉暂存证据。
      handOffOpeningAdls(order, [...adls, ...waiting], checked);
      delete order.pendingOpeningAdls;
    }
    // 没有原单成交的完整窗口仍可作为查无核销的一项证据，暂存事件须等到最后现读确认才解除。
    let measurement = { complete: complete && (!target || (!openingWindowReads.has(target)
      && revisions.get(target) === fillCheckRevisions.get(target))), qty: 0 };
    for (const [i, fill] of result.fills.entries()) {
      if (fill.isAdl) {
        if (fill.slowVenue === venue && !fill.isSnapshot) await handleHlAdlFill(fill, true);
        continue;
      }
      const order = owners.get(i);
      if (!order) { if (complete && fill.slowVenue === venue) updateArchivedCost(fill); continue; }
      if (liveOrdersByCloid.get(order.cloid) !== order) continue;
      const group = groups.get(order)!;
      if (i === group.first) {
        const merged = mergeSlowFillWindow(order, inspected.get(order) ?? null, complete, revisions.get(order));
        if (target === order) measurement = order.pendingOpeningAdls?.length ? { ...merged, complete: false } : merged;
      }
      if (!target && i === group.last) await processSlowFillProgress(order, fill.receivedAt);
    }
    return measurement;
  }

  function applyAggregateFillFloor(
    managed: LiveManagedOrder,
    reportedFilledQty: number,
    fallbackPx: number,
    at: number,
  ): boolean {
    const clamped = Math.min(managed.record.qty, roundNear(Math.max(0, reportedFilledQty), LIVE_FILL_DECIMALS));
    if (clamped <= managed.cumFilledQty + QTY_EPS) return false;
    const diff = clamped - managed.cumFilledQty;
    managed.cumFilledQty = clamped;
    managed.exactFillCost = false;
    managed.fillQuoteSum += diff * fallbackPx;
    managed.record.touched = true;
    managed.record.filledQty = managed.cumFilledQty;
    managed.record.fillPrice = currentAvgFillPriceE(managed);
    if (managed.cumFilledQty >= managed.record.qty - QTY_EPS && !managed.unverifiedLegacyFill) {
      managed.slowTerminal = true;
      managed.fillCheckPending = false;
    }
    if (requiresCloseHandoff(managed)) {
      saveHedgeProgress(managed.record, at);
    } else {
      persistLiveSnapshot(at, { orders: [managed.record] });
    }
    return true;
  }

  function placeLiveAloOrder(
    entry: CandidateEntry,
    cand: MakerQuoteCandidate,
    ctx: MakerPairMarketContext,
    predFairE: number,
    nowMs: number,
  ): Promise<void> {
    return trackLiveTask(placeLiveAloOrderBody(entry, cand, ctx, predFairE, nowMs));
  }

  async function placeLiveAloOrderBody(
    entry: CandidateEntry,
    cand: MakerQuoteCandidate,
    ctx: MakerPairMarketContext,
    predFairE: number,
    nowMs: number,
  ): Promise<void> {
    if (
      closed
      || pairActionLocks.has(entry.pairKey)
      || pairActionLocks.has(`unwind:${entry.pairKey}`)
      || Boolean(liveInFlightUnwinds[entry.pairKey])
    ) {
      return;
    }
    const existingPos = livePositionsByPair.get(entry.pairKey) ?? null;
    if (cand.role === 'open' && existingPos && (existingPos.closingPending || existingPos.hedgePending || Boolean(existingPos.attentionReason))) {
      return;
    }
    const slowTrader = options.live?.getSlowTrader(entry.slowVenue);
    const hedgeTrader = options.live?.getHedgeTrader(entry.hedgeVenue);
    if (!slowTrader || !hedgeTrader) return;
    if (livePairBlocker(entry, cand.role === 'close') !== null) return;
    // 同对同侧已存在在途挂单时不重复发单
    if (liveOrdersForPair(entry.pairKey).some(o => o.record.side === cand.side)) return;

    pairActionLocks.add(entry.pairKey);
    try {
      const minSpec = computeMakerMinExecSpec(cand.quotePrice, ctx.entropySpec, ctx.lighterSpec);
      const clientId = allocateLiveClientId();
      const cloid = cloidOf(clientId).toLowerCase();
      const heldPos = livePositionsByPair.get(entry.pairKey) ?? null;
      const reduceOnly = cand.role === 'close';
      const slowAcc = accountIdOf(entry.slowVenue);
      const hedgeAcc = accountIdOf(entry.hedgeVenue);
      const orderId = `mko-lv-${nowMs.toString(36)}-${(++liveOrderSeq).toString(36)}`;
      const lighterMid = ctx.lighterDepth ? (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2 : cand.hedgeExpectedPx;

      const record: MakerOrderRecord = {
        id: orderId,
        sessionId: sim.runtime().sessionId,
        mode: 'live',
        pairKey: entry.pairKey,
        symbol: entry.symbol,
        side: cand.side,
        role: cand.role,
        strictness: sim.config().paper.strictness,
        qty: cand.qty,
        filledQty: 0,
        hedgedQty: 0,
        cloid,
        quotePrice: cand.quotePrice,
        predFairE,
        refMicroB: ctx.binanceFeature?.microB ?? predFairE,
        refLighterMid: lighterMid,
        queueAheadSz: 0,
        status: 'pending_place',
        cancelReason: null,
        touched: false,
        simPlaceMs: 0,
        simCancelMs: 0,
        simNotifyMs: 0,
        simHedgeMs: 0,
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
        note: `M2 实盘 ${MAKER_SLOW_VENUE_NAMES[entry.slowVenue]} ALO 挂单预期边际 ${cand.expectedEdgeBps.toFixed(2)} bps`,
      };

      const managed: LiveManagedOrder = {
        record,
        clientId,
        cloid,
        oid: null,
        slowVenue: entry.slowVenue,
        slowAccountId: slowAcc,
        slowSymbol: entry.entropySymbol,
        slowCoin: makerSlowCoinOf(entry.slowVenue, entry.entropySymbol, ctx.entropySpec.coin),
        hedgeVenue: entry.hedgeVenue,
        hedgeAccountId: hedgeAcc,
        ...(options.live?.hedgeAccountIndices
          ? { hedgeIndices: [...(options.live.hedgeAccountIndices(entry.hedgeVenue) ?? [])].sort((a, b) => a - b) } : {}),
        hedgeSymbol: entry.hedgeSymbol,
        reduceOnly,
        reducePositionId: reduceOnly && heldPos ? heldPos.id : null,
        sharedSizeDecimals: minSpec.sharedSizeDecimals,
        minExecQty: Math.min(cand.qty, minSpec.minExecQty),
        cumFilledQty: 0,
        fillQuoteSum: 0,
        hedgedQty: 0,
        hedgedQuoteSum: 0,
        hedgedSlipWeightedSum: 0,
        seenFillTids: [],
        tidFilledQty: 0,
        tidQuoteSum: 0,
        creditedSlowQuote: 0,
        inFlightHedge: null,
        hedgeRetries: 0,
        slowGrossFeeBps: ctx.entropyMakerFee.grossFeeBps,
        slowRebateRate: ctx.entropyMakerFee.rebateRate,
        slowNetFeeBps: ctx.entropyMakerFee.netFeeBps,
        hedgeTakerFeeBps: ctx.lighterTakerFeeBps,
        preOrderSlowPosQty: ownedSignedSlowQty(entry.slowVenue, entry.entropySymbol),
        absentStreak: 0,
        slowTerminal: false,
        reconcileNote: null,
        lastReconcileAt: null,
      };

      // R3 发单前铁律（L212）：发单前必须在写库事务内落盘挂单意图、cloid 与 hedgedQty=0；写库异常绝不触网发单！
      liveOrdersByCloid.set(cloid, managed);
      bumpLiveFunnel('submitted');
      try {
        persistLiveSnapshot(nowMs, { orders: [managed.record] });
      } catch (error) {
        liveOrdersByCloid.delete(cloid);
        liveState.nextClientId = Math.max(MAKER_CLIENT_ID_MIN, clientId);
        sim.runtime().funnel.submitted = Math.max(0, sim.runtime().funnel.submitted - 1);
        logDbError('实盘 ALO 发单前落库失败，已阻断发单', error);
        return;
      }

      const venueOrder: VenueOrder = {
        market: ctx.entropySpec,
        side: cand.side,
        qty: cand.qty,
        limit: cand.quotePrice,
        reduceOnly,
        clientId,
        verifyIdentity: true,
      };

      const outcome = await trackLiveTask(
        slowTrader.placeAlo(venueOrder, () => liveSignalFor()).catch(error => ({
          kind: 'unknown' as const,
          reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
        })),
      );

      // 若在途期间已由私有 WS 事件完整终结并归档，不再重复改写
      if (!liveOrdersByCloid.has(cloid)) return;

      const ackAt = now();
      if (outcome.kind === 'rejected') {
        if (managed.cumFilledQty > QTY_EPS) {
          managed.slowTerminal = true;
          if (!saveHandoffTerminal(managed)) return;
          await runOrderHedgeLoop(managed);
          return;
        }
        managed.slowTerminal = true;
        if (outcome.aloRejected) {
          managed.record.status = 'alo_rejected';
          managed.record.note = outcome.note;
          bumpLiveFunnel('alo_rejected');
        } else {
          managed.record.status = 'canceled';
          managed.record.cancelReason = outcome.note;
          managed.record.note = outcome.note;
        }
        managed.record.doneAt = ackAt;
        liveOrdersByCloid.delete(cloid);
        persistLiveSnapshot(ackAt, { orders: [managed.record] });
        return;
      }

      if (outcome.kind === 'resting') {
        if (outcome.oid !== null) managed.oid = outcome.oid;
        if (managed.record.restingAt === null) {
          managed.record.restingAt = outcome.ackAt ?? ackAt;
          bumpLiveFunnel('placed');
        }
        if (!managed.slowTerminal && managed.record.status === 'pending_place') {
          managed.record.status = 'resting';
        }
        persistLiveSnapshot(ackAt, { orders: [managed.record] });
        if (!sim.config().on || managed.record.cancelReqAt !== null) {
          void cancelLiveOrder(managed, managed.record.cancelReason ?? '策略已停机撤单');
        } else if (managed.cumFilledQty > managed.hedgedQty + QTY_EPS) {
          await runOrderHedgeLoop(managed);
        }
        return;
      }

      if (outcome.kind === 'filled') {
        if (rejectLowerTerminal(managed, outcome.filledQty)) return;
        if (outcome.oid !== null) managed.oid = outcome.oid;
        if (managed.record.restingAt === null) {
          managed.record.restingAt = outcome.sendAt ?? ackAt;
          bumpLiveFunnel('placed');
        }
        applyAggregateFillFloor(managed, outcome.filledQty, outcome.avgPrice ?? managed.record.quotePrice, outcome.ackAt ?? ackAt);
        managed.slowTerminal = true;
        if (!saveHandoffTerminal(managed)) return;
        await runOrderHedgeLoop(managed);
        finalizeLiveOrderIfSettled(managed, ackAt);
        return;
      }

      // outcome.kind === 'unknown'：转入原号待核挂起（pending_reconcile），阻塞同对新单并触发有界复查（L039 / L091）
      managed.record.status = 'pending_reconcile';
      managed.reconcileNote = outcome.reason;
      managed.record.note = `挂单回执未知转待核：${outcome.reason}`;
      persistLiveSnapshot(ackAt, { orders: [managed.record] });
      pushLiveEvent(entry.pairKey, managed.record.note, ackAt);
      await reconcileSingleLiveOrder(managed, true);
    } finally {
      pairActionLocks.delete(entry.pairKey);
      options.onConfigOrStateChanged();
    }
  }

  function cancelLiveOrder(managed: LiveManagedOrder, reason: string): Promise<void> {
    return trackLiveTask(cancelLiveOrderBody(managed, reason));
  }

  async function cancelLiveOrderBody(managed: LiveManagedOrder, reason: string): Promise<void> {
    if (!liveOrdersByCloid.has(managed.cloid)) return;
    if (managed.slowTerminal) {
      await runOrderHedgeLoop(managed);
      return;
    }
    const slowTrader = options.live?.getSlowTrader(managed.slowVenue);
    const slowSpec = getSlowMarket(managed.slowVenue, managed.slowSymbol);
    if (!slowTrader || !slowSpec) return;

    const reqAt = now();
    const alreadyCanceling = managed.record.status === 'pending_cancel';
    // L203 铁律：保留首次发起撤单的时间戳 cancelReqAt，重试撤单绝不覆盖首次起点！
    managed.record.cancelReqAt ??= reqAt;
    managed.record.cancelReason ??= reason;
    if (managed.record.status !== 'pending_reconcile') {
      managed.record.status = 'pending_cancel';
    }
    persistLiveSnapshot(reqAt, { orders: [managed.record] });
    if (alreadyCanceling && pairActionLocks.has(`cancel:${managed.cloid}`)) return;

    pairActionLocks.add(`cancel:${managed.cloid}`);
    try {
      const cancelOut = await trackLiveTask(
        slowTrader.cancelByCloid(
          { market: slowSpec, clientId: managed.clientId },
          () => liveSignalFor(),
        ).catch(error => ({
          kind: 'unknown' as const,
          reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
        })),
      );

      if (!liveOrdersByCloid.has(managed.cloid)) return;

      // 无论撤单返回 canceled 还是 rejected（如 HL "already canceled, or filled"）还是 unknown，
      // 均执行原号 queryOrderStatus 核对终态与精确成交量（防止部分成交或撤单在途穿透漏对冲）！
      const venueOrder: VenueOrder = {
        market: slowSpec,
        side: managed.record.side,
        qty: managed.record.qty,
        limit: managed.record.quotePrice,
        reduceOnly: managed.reduceOnly,
        clientId: managed.clientId,
        verifyIdentity: true,
      };
      const statusOut = await trackLiveTask(
        slowTrader.queryOrderStatus(venueOrder, () => liveSignalFor()).catch(error => ({
          kind: 'unknown' as const,
          reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
        })),
      );

      const ackAt = now();
      if (liveOrdersByCloid.get(managed.cloid) !== managed) return;
      if (statusOut.kind === 'order') {
        if (rejectConflictingStatus(managed, statusOut)) return;
        if (!statusOut.working && rejectLowerTerminal(managed, statusOut.filledQty)) return;
        managed.absentStreak = 0;
        if (statusOut.oid !== null) managed.oid = statusOut.oid;
        applyAggregateFillFloor(managed, statusOut.filledQty, managed.record.quotePrice, ackAt);
        if (!statusOut.working) {
          managed.slowTerminal = true;
          if (statusOut.terminalCanceled && statusOut.filledQty === 0) clearZeroOpeningEvidence(managed);
          managed.record.cancelTotalMs = Math.max(0, ackAt - (managed.record.cancelReqAt ?? ackAt));
          if (!saveHandoffTerminal(managed)) return;
          await runOrderHedgeLoop(managed);
          finalizeLiveOrderIfSettled(managed, ackAt);
          return;
        }
        // 查单显示仍在簿（working: true），转入 pending_reconcile 由后续周期继续撤清
        managed.record.status = 'pending_reconcile';
        managed.reconcileNote = '撤单后查单仍在簿，继续有界撤单对账';
        persistLiveSnapshot(ackAt, { orders: [managed.record] });
        return;
      }

      // L039 / L091：撤单超时或查无（unknownOid / absent）绝不单凭撤单回执当作未成交！立即转入 pending_reconcile 待核挂起！
      managed.record.status = 'pending_reconcile';
      managed.reconcileNote = cancelOut.kind === 'unknown'
        ? cancelOut.reason
        : statusOut.kind === 'absent'
          ? '交易所查无此单（unknownOid），需完整成交窗与查后现读持仓核销'
          : statusOut.reason;
      managed.record.note = `撤单待核：${managed.reconcileNote}`;
      persistLiveSnapshot(ackAt, { orders: [managed.record] });
      await reconcileSingleLiveOrder(managed, true);
    } finally {
      pairActionLocks.delete(`cancel:${managed.cloid}`);
      options.onConfigOrStateChanged();
    }
  }

  function reconcileSingleLiveOrder(managed: LiveManagedOrder, force = false): Promise<void> {
    return trackLiveTask(reconcileSingleLiveOrderBody(managed, force));
  }

  async function reconcileSingleLiveOrderBody(managed: LiveManagedOrder, force = false): Promise<void> {
    if (!liveOrdersByCloid.has(managed.cloid)) return;
    if (!force && pairActionLocks.has(managed.record.pairKey)) return;
    const t = now();
    if (!force && managed.lastReconcileAt !== null && t - managed.lastReconcileAt < RECONCILE_MIN_INTERVAL_MS) {
      return;
    }
    managed.lastReconcileAt = t;

    // 逐次保留原账户边界，切换期间读到的查无、零仓或在簿都不能作用于原委托。
    const originalSlowAccount = () => {
      if (liveOrdersByCloid.get(managed.cloid) !== managed || (!force && pairActionLocks.has(managed.record.pairKey))) return false;
      if (options.live?.accountIdOf ? options.live.accountIdOf(managed.slowVenue)?.trim() === managed.slowAccountId
        : accountIdOf(managed.slowVenue) === managed.slowAccountId) return true;
      managed.absentStreak = 0;
      managed.lastAbsentCheckAt = null;
      managed.reconcileNote = '慢腿原账户已变化，请恢复原账户再按原号核单';
      managed.record.note = managed.reconcileNote;
      liveState.attentionByPair[managed.record.pairKey] ??= managed.reconcileNote;
      saveHedgeProgress(managed.record);
      return false;
    };
    if (!originalSlowAccount()) return;
    const slowTrader = options.live?.getSlowTrader(managed.slowVenue);
    const slowSpec = getSlowMarket(managed.slowVenue, managed.slowSymbol);
    if (!slowTrader || !slowSpec) return;

    const venueOrder: VenueOrder = {
      market: slowSpec,
      side: managed.record.side,
      qty: managed.record.qty,
      limit: managed.record.quotePrice,
      reduceOnly: managed.reduceOnly,
      clientId: managed.clientId,
      verifyIdentity: true,
    };

    const checkedRevision = fillCheckRevisions.get(managed);
    const checkOverlap = managed.fillCheckPending && managed.record.status !== 'pending_reconcile'
      && managed.record.cancelReqAt === null;
    const statusOut = await slowTrader.queryOrderStatus(venueOrder, () => liveSignalFor()).catch(error => ({
      kind: 'unknown' as const,
      reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
    }));

    if (!originalSlowAccount()) return;

    if (statusOut.kind === 'order') {
      if (rejectConflictingStatus(managed, statusOut)) return;
      if ((!statusOut.working || managed.fillCheckPending) && rejectLowerTerminal(managed, statusOut.filledQty)) return;
      if (checkedRevision === fillCheckRevisions.get(managed)) {
        managed.fillCheckPending = false;
        delete managed.unverifiedLegacyFill;
      }
      managed.absentStreak = 0;
      managed.lastAbsentCheckAt = null;
      if (statusOut.oid !== null) managed.oid = statusOut.oid;
      if (managed.record.restingAt === null && statusOut.placeChainAt !== null) {
        managed.record.restingAt = statusOut.placeChainAt;
        bumpLiveFunnel('placed');
      }
      applyAggregateFillFloor(managed, statusOut.filledQty, managed.record.quotePrice, now());
      applyMeasuredCost(managed);
      if (statusOut.working) {
        // 仍在交易所挂单簿中：若原已请求撤单、处于 pending_reconcile 或总开关已关，继续按原 cloid 撤回
        if (managed.record.cancelReqAt !== null || managed.record.status === 'pending_reconcile' || !sim.config().on) {
          managed.record.cancelReqAt ??= now();
          await slowTrader.cancelByCloid({ market: slowSpec, clientId: managed.clientId }, () => liveSignalFor()).catch(() => null);
        }
        if (managed.cumFilledQty > managed.hedgedQty + QTY_EPS) {
          await runOrderHedgeLoop(managed);
        }
        persistLiveSnapshot(now(), { orders: [managed.record] });
        return;
      }
      managed.slowTerminal = true;
      if (statusOut.terminalCanceled && statusOut.filledQty === 0) clearZeroOpeningEvidence(managed);
      if (!saveHandoffTerminal(managed)) return;
      await runOrderHedgeLoop(managed);
      finalizeLiveOrderIfSettled(managed, now());
      return;
    }

    // 重叠未核清时按原间隔继续查累计，不能因一次查询失败将正常在簿单转入撤单流程。
    if (checkOverlap && statusOut.kind !== 'absent') return;
    if (statusOut.kind === 'absent') {
      if (managed.lastAbsentCheckAt === undefined || managed.lastAbsentCheckAt === null || t - managed.lastAbsentCheckAt >= 1_000) {
        managed.absentStreak++;
        managed.lastAbsentCheckAt = t;
      }
      let fillsComplete = false;
      let matchedWindowQty = 0;
      if (options.live?.fetchSlowFillsWindow) {
        const revisions = new Map([[managed, fillCheckRevisions.get(managed)]]);
        const release = holdOpeningHedges(revisions.keys());
        let fillsRes;
        try {
          fillsRes = await options.live.fetchSlowFillsWindow({
            venue: managed.slowVenue,
            startTime: Math.max(0, managed.record.createdAt - 5_000),
            endTime: now() + 5_000,
            knownOwnCloids: knownOwnCloids(),
            signal: liveSignalFor(),
          }).catch(() => null);
        } finally { release(); }
        if (!originalSlowAccount()) return;
        if (fillsRes) {
          const measured = await replaySlowFillWindow(fillsRes, revisions, managed.slowVenue, managed);
          if (!originalSlowAccount()) return;
          fillsComplete = measured.complete;
          matchedWindowQty = measured.qty;
        }
      }

      if (managed.cumFilledQty > managed.hedgedQty + QTY_EPS) {
        await runOrderHedgeLoop(managed);
      }

      if (managed.cumFilledQty >= managed.record.qty - QTY_EPS) {
        managed.slowTerminal = true;
        finalizeLiveOrderIfSettled(managed, now());
        return;
      }
      if (checkOverlap) return;

      // L039 + L054 + L091 + L093 + L212：慢腿 GTC Alo 原号查无（absent）核销为 0 成交的充要条件：
      // 1) 按间隔累计连续 >= 3 次查无且已满最短存活观察期 absentClearExpiryMs；
      // 2) 若注入 hasSlowOpenOrder，必须同步确认活跃挂单列表（frontendOpenOrders）中不存在本单（在簿或不可读一律阻断归档）；
      // 3) userFillsByTime 分页完整（complete === true）且确认本 cloid 无任何成交（cumFilledQty === 0 且 matchedWindowQty === 0）；
      // 4) 在上述查单与查成交全部返回之后，现读最新真实慢腿账户持仓（readSlowPosition），与发单前预期持仓一致！
      if (options.live?.hasSlowOpenOrder) {
        const stillOpen = await options.live.hasSlowOpenOrder(managed.slowVenue, managed.cloid, managed.oid, liveSignalFor()).catch(() => null);
        if (!originalSlowAccount()) return;
        if (stillOpen === true) {
          managed.absentStreak = 0;
          managed.lastAbsentCheckAt = null;
          if (managed.record.cancelReqAt !== null || managed.record.status === 'pending_reconcile' || !sim.config().on) {
            managed.record.cancelReqAt ??= now();
            await slowTrader.cancelByCloid({ market: slowSpec, clientId: managed.clientId }, () => liveSignalFor()).catch(() => null);
          }
          managed.record.status = 'pending_reconcile';
          managed.reconcileNote = '单笔查单返回查无但活跃挂单列表仍见原单在簿，已阻断归档并继续撤单核验（L039/L212）';
          managed.record.note = managed.reconcileNote;
          persistLiveSnapshot(now(), { orders: [managed.record] });
          return;
        }
        if (stillOpen === null) {
          managed.record.status = 'pending_reconcile';
          managed.reconcileNote = '活跃挂单列表暂不可读，阻断原号查无核销（L039）';
          managed.record.note = managed.reconcileNote;
          persistLiveSnapshot(now(), { orders: [managed.record] });
          return;
        }
      }

      const expiryMs = options.live?.absentClearExpiryMs ?? DEFAULT_ABSENT_CLEAR_EXPIRY_MS;
      const ageOk = now() - managed.record.createdAt >= expiryMs;
      if (
        managed.absentStreak >= 3
        && ageOk
        && fillsComplete
        && managed.cumFilledQty <= QTY_EPS
        && matchedWindowQty <= QTY_EPS
        && options.live?.readSlowPosition
        && managed.preOrderSlowPosQty !== null
      ) {
        const freshSlowPos = await options.live.readSlowPosition(managed.slowVenue, managed.slowSymbol, liveSignalFor()).catch(() => null);
        if (!originalSlowAccount()) return;
        if (freshSlowPos !== null && Math.abs(freshSlowPos.qty - managed.preOrderSlowPosQty) <= 1e-9
          && managed.cumFilledQty <= QTY_EPS && managed.absentStreak >= 3
          && checkedRevision === fillCheckRevisions.get(managed) && !openingWindowReads.has(managed)) {
          managed.slowTerminal = true;
          clearZeroOpeningEvidence(managed);
          managed.record.note = '原号连续查无 + 完整成交窗 0 成交 + 查后现读持仓一致，安全核销';
          finalizeLiveOrderIfSettled(managed, now());
          pushLiveEvent(managed.record.pairKey, managed.record.note, now());
          return;
        }
        if (freshSlowPos !== null && Math.abs(freshSlowPos.qty - managed.preOrderSlowPosQty) > 1e-9) {
          const msg = `原号查无但查后现读慢腿持仓变化（预期 ${managed.preOrderSlowPosQty}，实读 ${freshSlowPos.qty}），保持 pending_reconcile 待人工核对`;
          managed.reconcileNote = msg;
          managed.record.note = msg;
          liveState.attentionByPair[managed.record.pairKey] = msg;
          persistLiveSnapshot(now(), { orders: [managed.record] });
          pushLiveEvent(managed.record.pairKey, msg, now());
          return;
        }
      }

      managed.record.status = 'pending_reconcile';
      managed.reconcileNote = !fillsComplete
        ? '原号查无且成交历史未读全或缺失，保持待核挂起（L093）'
        : `原号查无（第 ${managed.absentStreak} 次），等待过期与查后现读持仓核验（L091）`;
      managed.record.note = managed.reconcileNote;
      persistLiveSnapshot(now(), { orders: [managed.record] });
      return;
    }

    // statusOut.kind === 'unknown'
    managed.record.status = 'pending_reconcile';
    managed.reconcileNote = statusOut.reason;
    managed.record.note = `原号复查暂不可读：${statusOut.reason}`;
    persistLiveSnapshot(now(), { orders: [managed.record] });
  }

  function schedulePendingReconnect(): void {
    if (closed || !reconnectRequested || reconnectQueued || reconcileInFlight || unsavedHedgeEvidence) return;
    reconnectQueued = true;
    // 留到事务发布和当前调用栈结束后。补写失败时只保留最早时间，避免忙重试。
    void trackLiveTask(Promise.resolve().then(async () => {
      reconnectQueued = false;
      if (!closed && reconnectRequested && !unsavedHedgeEvidence) await reconcileLive();
    })).catch(error => log(`varlighter: 重连补查失败：${scrubHlPrivate(error instanceof Error ? error.message : String(error))}`));
  }

  async function reconcileLive(opts?: { openOrders?: readonly HlOpenOrderEntry[]; disconnectedSince?: number | null }): Promise<void> {
    if (opts && 'disconnectedSince' in opts && (liveOrdersByCloid.size || livePositionsByPair.size)) {
      const since = opts.disconnectedSince;
      const from = typeof since === 'number' && Number.isFinite(since) && since >= 0 && since <= now()
        ? since : Math.max(0, now() - 60_000);
      reconnectRequested = true;
      liveState.reconnectSince = Math.min(liveState.reconnectSince ?? Infinity, from);
      if (!saveHedgeProgress()) return;
    }
    if (reconcileInFlight) return reconcileInFlight;
    if (!flushHedgeEvidence()) return;
    const disconnectedSince = liveState.reconnectSince;
    reconnectRequested = false;
    let historyComplete = true;
    let processed = false;
    const task = trackLiveTask((async () => {
      const nowMs = now();
      for (const owner of [...Object.values(liveInFlightUnwinds), ...liveState.adlIncidents]) {
        if ((!owner.pendingSlow && !owner.pendingHedge) || pairActionLocks.has(owner.pairKey)
          || ('status' in owner && owner.status !== 'manual_review')) continue;
        pairActionLocks.add(owner.pairKey);
        try { await reconcileReduction(owner); } finally { pairActionLocks.delete(owner.pairKey); }
      }
      if (opts?.openOrders) {
        // L234：刚结清本单 10s 内在 openOrders 列表滞留严格按全字段甄别，不误判异常外部挂单
        const classified = classifyHlOpenOrdersForSettledLag(opts.openOrders, settledByCloid, nowMs);
        for (const ord of classified.liveOrForeign) {
          const cloid = ord.cloid?.toLowerCase();
          if (cloid && liveOrdersByCloid.has(cloid)) {
            const managed = liveOrdersByCloid.get(cloid)!;
            if (!belongsToSlowOrder(managed, ord) || managed.reduceOnly !== ord.reduceOnly
              || !(Math.abs(managed.record.qty - ord.origSz) <= QTY_EPS)
              || !(Math.abs(managed.record.quotePrice - ord.limitPx) <= Math.max(1e-9, managed.record.quotePrice * 1e-7))
              || !(ord.remainingSz >= 0 && ord.remainingSz <= ord.origSz)) {
              requestFillCheck(managed);
              saveHedgeProgress(managed.record);
              continue;
            }
            if (ord.oid !== null) managed.oid = ord.oid;
            const filled = Math.max(0, ord.origSz - ord.remainingSz);
            applyAggregateFillFloor(managed, filled, ord.limitPx, nowMs);
            if (managed.record.role === 'close' && managed.cumFilledQty > managed.hedgedQty + QTY_EPS) {
              await runOrderHedgeLoop(managed);
            }
          }
        }
      }

      const needsHistory = liveOrdersByCloid.size > 0 || livePositionsByPair.size > 0;
      if (needsHistory && !options.live?.fetchSlowFillsWindow) historyComplete = false;
      if (options.live?.fetchSlowFillsWindow && needsHistory) {
        const earliestOrderAt = [...liveOrdersByCloid.values()].reduce(
          (min, o) => Math.min(min, o.record.createdAt),
          disconnectedSince ?? nowMs - 60_000,
        );
        const venuesToCheck = new Set<CanonicalMakerSlowVenue>();
        for (const o of liveOrdersByCloid.values()) venuesToCheck.add(o.slowVenue);
        for (const p of livePositionsByPair.values()) venuesToCheck.add(p.slowVenue ?? 'entropy');
        for (const venue of venuesToCheck) {
          const revisions = new Map([...liveOrdersByCloid.values()]
            .filter(o => o.slowVenue === venue)
            .map(o => [o, fillCheckRevisions.get(o)] as const));
          const release = holdOpeningHedges(revisions.keys());
          let res;
          try {
            res = await options.live.fetchSlowFillsWindow({
              venue,
              startTime: Math.max(0, earliestOrderAt - 5_000),
              endTime: now() + 5_000,
              knownOwnCloids: knownOwnCloids(),
              signal: liveSignalFor(),
            }).catch(() => null);
          } finally { release(); }
          if (!res?.complete || res.truncated || res.error !== null) historyComplete = false;
          if (!res) continue;
          await replaySlowFillWindow(res, revisions, venue);
          // 较早的已结原号单独读成交时间段，不能扩大全账户 ADL 和活动单的重放范围。
          for (const e of liveState.entryEvidence ?? []) {
            const order = e.pendingCost;
            const pos = livePositionsByPair.get(e.pairKey);
            if (!order || order.slowVenue !== venue || order.record.createdAt >= earliestOrderAt || !order.record.doneAt
              || !pos || pos.id !== e.positionId || !matchesEntryAccount(pos) || pos.attentionReason
              || Math.abs(pos.qty - order.hedgedQty) > QTY_EPS || closed) continue;
            const saved = await options.live.fetchSlowFillsWindow({
              venue, startTime: Math.max(0, order.record.createdAt - 5_000), endTime: order.record.doneAt + 5_000,
              knownOwnCloids: new Set([order.cloid]), signal: liveSignalFor(),
            }).catch(() => null);
            if (closed || !saved?.complete || saved.truncated || saved.error || !matchesEntryAccount(pos)) continue;
            for (const fill of saved.fills) if (!fill.isAdl && belongsToSlowOrder(order, fill)) updateArchivedCost(fill);
          }
          if ([...revisions.keys()].some(o => o.pendingOpeningAdls?.length)) historyComplete = false;
        }
      }

      for (const managed of [...liveOrdersByCloid.values()]) {
        if (managed.inFlightHedge !== null || managed.cumFilledQty > managed.hedgedQty + QTY_EPS) {
          await runOrderHedgeLoop(managed);
        }
        if (managed.record.status === 'pending_reconcile' || managed.record.status === 'pending_cancel'
          || (managed.pendingOpeningAdls?.length && managed.cumFilledQty === 0)) {
          await reconcileSingleLiveOrder(managed, false);
        }
      }
    })());
    reconcileInFlight = task;
    try {
      await task;
      processed = historyComplete && !unsavedHedgeEvidence;
    } finally {
      if (reconcileInFlight === task) reconcileInFlight = null;
      if (disconnectedSince !== undefined) {
        if (processed && !reconnectRequested) {
          delete liveState.reconnectSince;
          reconnectFailures = 0;
          saveHedgeProgress();
        } else if (!processed) {
          reconnectFailures++;
          lastReconnectFailureAt = now();
        }
      }
      schedulePendingReconnect();
    }
  }

  async function handleHlOrderUpdate(event: HlOrderUpdateEvent): Promise<void> {
    if (event.filledSz > 0) observeArchivedFill(event);
    const cloid = event.cloid?.toLowerCase() ?? null;
    const managed = cloid
      ? liveOrdersByCloid.get(cloid)
      : (event.oid !== null ? [...liveOrdersByCloid.values()].find(o => o.oid === event.oid) : undefined);
    if (!managed) return;

    if (!belongsToSlowOrder(managed, event) || Math.abs(event.origSz - managed.record.qty) > QTY_EPS) {
      requestFillCheck(managed);
      saveHedgeProgress(managed.record);
      return;
    }
    if (event.oid !== null) managed.oid = event.oid;
    if (event.terminalDone && rejectLowerTerminal(managed, event.filledSz)) return;
    if (event.aloRejected && managed.cumFilledQty <= QTY_EPS && event.filledSz <= QTY_EPS) {
      managed.slowTerminal = true;
      managed.record.status = 'alo_rejected';
      managed.record.note = `私有流确认 ALO 触盘拒单（${event.status}）`;
      managed.record.doneAt = event.receivedAt;
      bumpLiveFunnel('alo_rejected');
      liveOrdersByCloid.delete(managed.cloid);
      persistLiveSnapshot(event.receivedAt, { orders: [managed.record] });
      options.onConfigOrStateChanged();
      return;
    }

    if (event.working && managed.record.restingAt === null) {
      managed.record.restingAt = event.placedAt ?? event.receivedAt;
      bumpLiveFunnel('placed');
      if (managed.record.status === 'pending_place') managed.record.status = 'resting';
    }

    if (event.filledSz > QTY_EPS) {
      applyAggregateFillFloor(managed, event.filledSz, event.limitPx, event.receivedAt);
    }
    if (event.terminalDone) {
      managed.slowTerminal = true;
    }
    persistLiveSnapshot(event.receivedAt, { orders: [managed.record] });

    if (managed.cumFilledQty > managed.hedgedQty + QTY_EPS) {
      await runOrderHedgeLoop(managed);
    }
    if (managed.slowTerminal) {
      finalizeLiveOrderIfSettled(managed, event.receivedAt);
    }
    options.onConfigOrStateChanged();
  }

  function markAdlProcessed(tid: number): void {
    liveState.processedAdlTids.push(tid);
    while (liveState.processedAdlTids.length > PROCESSED_ADL_TIDS_LIMIT) liveState.processedAdlTids.shift();
  }

  async function handleHlAdlFill(fill: HlUserFillEvent, replayed = false): Promise<void> {
    if (!fill.isAdl || !(fill.adlReducedQty > QTY_EPS)) return;
    if (liveState.processedAdlTids.includes(fill.tid)) return;
    if (!fill.isSnapshot) {
      for (const order of liveOrdersByCloid.values()) {
        if ((!replayed || order.pendingOpeningAdls?.length) && deferOpeningAdl(order, fill)) return;
        if (!replayed) handOffOpeningAdls(order, [fill]);
      }
      if (liveState.processedAdlTids.includes(fill.tid)) return;
    }

    // 匹配本引擎归属的同慢腿场所 + 同标的实盘持仓（L205：绝不跨策略误减外部仓位）
    const matchedPos = [...livePositionsByPair.values()].find(pos => {
      const pSlow = pos.slowVenue ?? parseMakerPairKey(pos.pairKey)?.slowVenue ?? 'entropy';
      if (pSlow !== fill.slowVenue || pos.entropySymbol !== fill.symbol) return false;
      // 多慢腿持仓（pos.side === 'buy'）被系统卖出（fill.side === 'sell'）减仓；空慢腿持仓被系统买入减仓
      return (pos.side === 'buy' && fill.side === 'sell') || (pos.side === 'sell' && fill.side === 'buy');
    });
    if (!matchedPos || !matchesEntryAccount(matchedPos)) return;

    const entry = liveState.entryEvidence?.find(e => e.pairKey === matchedPos.pairKey
      && e.positionId === matchedPos.id && e.orderId === matchedPos.entryOrderId
      && e.accountId === accountIdOf(fill.slowVenue));
    if (entry && fill.time < entry.at) return;
    const uncertainEntry = replayed && (!entry?.at || !Number.isSafeInteger(fill.time) || fill.time === entry.at);
    markAdlProcessed(fill.tid);

    const parsedPair = parseMakerPairKey(matchedPos.pairKey);
    const hedgeSymbol = parsedPair?.hedgeSymbol ?? matchedPos.symbol;
    const hedgeSpec = options.getVenueMarket(matchedPos.hedgeVenue, hedgeSymbol);
    const sizeDec = Math.max(0, Math.min(8, hedgeSpec?.sizeDecimals ?? 2));
    const adlQty = Math.min(matchedPos.qty, fill.adlReducedQty);
    const basis = reductionBasis(matchedPos, 'slow', fill.px, 0, 0,
      hedgeSpec ? options.hedgeVenueFeeBps(matchedPos.hedgeVenue, hedgeSpec) : 0);

    const incident: LiveAdlIncident = {
      id: `adl-${fill.slowVenue}-${fill.tid}`,
      pairKey: matchedPos.pairKey,
      slowVenue: fill.slowVenue,
      hedgeVenue: matchedPos.hedgeVenue,
      symbol: fill.symbol,
      tid: fill.tid,
      basis, sourceQty: fill.adlReducedQty,
      adlQty,
      reducedQty: 0,
      remainingQty: adlQty,
      attempts: 0,
      tier: 1,
      status: 'reducing',
      note: `捕获 ${MAKER_SLOW_VENUE_NAMES[fill.slowVenue]} 被动 ADL 减仓 ${adlQty} @ ${fill.px}，启动对侧三档保护限价 reduceOnly IOC`,
      at: fill.receivedAt,
    };
    liveState.adlIncidents.push(incident);
    if (uncertainEntry || !(adlQty > QTY_EPS)) {
      incident.status = 'manual_review';
      incident.note = '历史 ADL 无法核实对应的开仓订单和成交时刻，未调整当前仓位，请人工核对双腿';
      matchedPos.attentionReason = incident.note;
      liveState.attentionByPair[matchedPos.pairKey] = incident.note;
      saveHedgeProgress();
      pushLiveEvent(matchedPos.pairKey, incident.note, now());
      return;
    }
    // tid、源腿实际变化与待减差额在首次快照中一起生效，不能等到对侧回执才扣。
    syncSlowLegUnhedgedAdlReduction(matchedPos, adlQty, LIVE_FILL_DECIMALS);
    const handOffAdl = (note: string) => {
      incident.status = 'manual_review';
      incident.note = note;
      liveState.attentionByPair[matchedPos.pairKey] = note;
      matchedPos.attentionReason = note;
      saveHedgeProgress();
      pushLiveEvent(matchedPos.pairKey, note, now());
    };
    try { persistLiveSnapshot(fill.receivedAt); }
    catch (error) {
      logDbError('ADL 事件写入失败，未发减仓单', error);
      handOffAdl('ADL 事件写入失败，未发减仓单，请人工核对残腿');
      return;
    }
    pushLiveEvent(matchedPos.pairKey, incident.note, fill.receivedAt);
    if (fill.adlReducedQty > adlQty + QTY_EPS || !ownsAdlReduction(incident, matchedPos)) {
      handOffAdl('同配对已有减仓任务或持仓已变化，已登记慢腿 ADL，残腿待人工核对');
      cancelConflictingAloClose(matchedPos.pairKey);
      return;
    }

    // 先撤同配对所有活跃慢腿 ALO 挂单，防止双向踩踏或超额平仓
    for (const ord of liveOrdersForPair(matchedPos.pairKey)) {
      void cancelLiveOrder(ord, '捕获慢腿 ADL 被动减仓，紧急撤单同步减险');
    }

    const runKey = incident.id;
    if (adlLoopPromises.has(runKey)) return adlLoopPromises.get(runKey);
    let settledSync = false;
    const task = trackLiveTask((async () => {
      try {
        const hedgeTrader = options.live?.getHedgeTrader(matchedPos.hedgeVenue);
        if (!hedgeTrader || !hedgeSpec) {
          handOffAdl(`对侧 ${matchedPos.hedgeVenue}:${hedgeSymbol} 交易器未就绪，未减敞口 ${incident.remainingQty} 转人工确认`);
          return;
        }

        // HL 慢腿多仓被 ADL 卖平 -> 对侧 Lighter 原为空仓，须 'buy' 买平（reduceOnly: true）
        const closeSide: MakerSide = matchedPos.side === 'buy' ? 'buy' : 'sell';
        let zeroOrPartialStreak = 0;
        let shardSplitBonus = 0;

        // L084 铁律：ADL 紧急同步只减享有独立重试预算 HL_ADL_MAX_ATTEMPTS（默认 5 次），不受常规开平门禁与整点冻结拦截！
        while (!closed && incident.remainingQty > QTY_EPS && incident.attempts < HL_ADL_MAX_ATTEMPTS + shardSplitBonus) {
          if (!ownsAdlReduction(incident, matchedPos)) {
            handOffAdl('同配对减仓归属变化，停止下一笔 ADL 快腿委托，残量待人工核对');
            return;
          }
          const nextAttempt = incident.attempts + 1;
          const startTier = selectHlAdlTier(Math.max(1, nextAttempt - shardSplitBonus), zeroOrPartialStreak);
          const hedgeStream = options.getStream(matchedPos.hedgeVenue);
          const counterpartyBook = hedgeStream?.depth(hedgeSpec.id, 0) ?? null;

          let remoteCounterpartyQty: number | null = null;
          if (options.live?.readHedgePosition) {
            const remote = await options.live.readHedgePosition(matchedPos.hedgeVenue, hedgeSymbol, liveSignalFor()).catch(() => null);
            if (remote !== null) {
              // 对侧应持有与 closeSide 相反方向的实仓；若已平空则为 0
              const expectedSign = closeSide === 'buy' ? -1 : 1;
              remoteCounterpartyQty = remote.qty * expectedSign > 0 ? Math.abs(remote.qty) : 0;
            }
          }

          const shardPick = await pickPositionHedgeShard(matchedPos, closeSide, floorTo(incident.remainingQty, sizeDec), LIVE_FILL_DECIMALS);
          if (!ownsAdlReduction(incident, matchedPos)) {
            handOffAdl('ADL 读仓或选分片时减仓归属变化，残量待人工核对');
            return;
          }
          const ownedCap = Math.max(0, matchedPos.hedgedQty ?? matchedPos.qty);
          const plan = planCounterpartyAdlReduceIoc({
            closeSide,
            targetReduceQty: shardPick.qty,
            ownedCounterpartyQty: ownedCap,
            remoteCounterpartyQty,
            counterpartyBook,
            counterpartySpec: hedgeSpec,
            startTier,
          });

          if (!plan.ok) {
            incident.attempts = nextAttempt;
            incident.tier = startTier;
            incident.note = plan.reason;
            if (!plan.retryable || incident.attempts >= HL_ADL_MAX_ATTEMPTS + shardSplitBonus) {
              handOffAdl(`ADL 对侧同步减仓未完成（${plan.reason}），残余 ${incident.remainingQty} 待人工确认`);
              return;
            }
            zeroOrPartialStreak++;
            if (!saveHedgeProgress()) {
              handOffAdl('ADL 减仓进度写入失败，停止重试并转人工确认');
              return;
            }
            continue;
          }

          const clientId = allocateLiveClientId();
          incident.attempts = nextAttempt;
          incident.tier = plan.tier;
          const pending: PendingHedge = { clientId, qty: plan.qty, sentAt: now(), accountIndex: shardPick.accountIndex,
            side: plan.side, limit: plan.limitPrice, expectedPrice: plan.expectedPx };
          incident.pendingHedge = pending;
          try { persistLiveSnapshot(pending.sentAt); }
          catch (error) {
            delete incident.pendingHedge;
            logDbError('ADL 减仓意图写入失败，未发单', error);
            handOffAdl(`ADL 减仓意图 #${clientId} 写入失败，未发单，请人工核对残腿`);
            return;
          }

          const response = trackHedgeResponse(pending, hedgeTrader);
          const order: VenueOrder = {
            market: hedgeSpec, side: plan.side, qty: plan.qty, limit: plan.limitPrice, reduceOnly: true,
            clientId, verifyIdentity: true, onUnconfirmed: response.onUnconfirmed,
            ...(pending.accountIndex !== undefined ? { accountIndex: pending.accountIndex } : {}),
          };
          const placed: OrderOutcome = await hedgeTrader.place(order, () => liveSignalFor()).catch(error => ({
            kind: 'unknown' as const,
            reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
          }));
          const ackAt = now();
          let out: ResolveOutcome = response.checkHedgeResult(placed);
          if (placed.kind === 'unknown' && hedgeTrader.resolve && !response.writeFailed) {
            const resolved = await hedgeTrader.resolve(
              { ...order, ...(pending.accountIndex !== undefined ? { accountIndex: pending.accountIndex } : {}) },
              pending.sentAt, () => liveSignalFor(),
            ).catch(error => ({
              kind: 'unknown' as const, reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
            }));
            out = response.checkHedgeResult(resolved);
          }
          if (out.kind !== 'done') {
            handOffAdl(`ADL 对侧 reduceOnly IOC 原号 #${clientId} 未核清（${out.reason}），严禁重发，转人工确认`);
            return;
          }
          delete incident.pendingHedge;

          const actualFilled = Math.max(0, Math.min(plan.qty, out.filledQty));
          if (actualFilled > QTY_EPS) {
            incident.reducedQty = roundNear(incident.reducedQty + actualFilled, LIVE_FILL_DECIMALS);
            incident.remainingQty = Math.max(0, roundNear(incident.adlQty - incident.reducedQty, LIVE_FILL_DECIMALS));
            recordLiveClosedSlice(
              matchedPos,
              actualFilled,
              LIVE_FILL_DECIMALS,
              fill.px,
              out.avgPrice && out.avgPrice > 0 ? out.avgPrice : plan.expectedPx,
              0,
              0,
              options.hedgeVenueFeeBps(matchedPos.hedgeVenue, hedgeSpec),
              ackAt,
              'adl_sync',
              pending.accountIndex, basis,
            );
            if (actualFilled >= plan.qty - QTY_EPS && shardPick.accountIndex !== undefined && incident.remainingQty > QTY_EPS && shardSplitBonus < 3) {
              shardSplitBonus++;
            }
          }
          if (actualFilled < plan.qty - QTY_EPS && (placed.kind === 'done' || actualFilled <= QTY_EPS)) {
            zeroOrPartialStreak++;
          }
          if (!saveHedgeProgress()) {
            handOffAdl('ADL 已确认的减仓成交待补写，停止新增并转人工确认');
            return;
          }
        }

        if (incident.remainingQty <= QTY_EPS) {
          incident.status = 'done';
          incident.note = `ADL 对侧 reduceOnly IOC 已同步平齐 ${incident.reducedQty}（T${incident.tier}，共 ${incident.attempts} 次）`;
          saveCompletedAdl(incident.pairKey);
          pushLiveEvent(matchedPos.pairKey, incident.note, now());
        } else {
          handOffAdl(`ADL 对侧同步只减达独立重试上限 ${HL_ADL_MAX_ATTEMPTS} 次仍余 ${incident.remainingQty}，转人工确认`);
        }
      } finally {
        settledSync = true;
        adlLoopPromises.delete(runKey);
        options.onConfigOrStateChanged();
      }
    })());

    if (!settledSync) adlLoopPromises.set(runKey, task);
    return task;
  }

  async function handleCounterpartyAdlFill(event: {
    accountIndex?: number;
    id: string | number;
    hedgeVenue: MakerHedgeVenue;
    symbol: string;
    side: MakerSide;
    qty: number;
    price: number;
    at?: number;
  }): Promise<void> {
    const dedupKey = `${event.hedgeVenue}:${String(event.id)}`;
    if (!(event.qty > QTY_EPS) || liveState.processedCounterpartyAdlIds.includes(dedupKey)) return;

    const matchedPos = [...livePositionsByPair.values()].find(pos => {
      const parsed = parseMakerPairKey(pos.pairKey);
      const hSym = parsed?.hedgeSymbol ?? pos.symbol;
      if (pos.hedgeVenue !== event.hedgeVenue || hSym !== event.symbol) return false;
      // pos.side === 'buy' => 快腿为空仓，被 ADL 买平（event.side === 'buy'）
      return (pos.side === 'buy' && event.side === 'buy') || (pos.side === 'sell' && event.side === 'sell');
    });
    if (!matchedPos || !matchesEntryAccount(matchedPos)) return;
    const shards = Object.keys(matchedPos.hedgeShardQtys ?? {});
    const configured = options.live?.hedgeAccountIndices?.(matchedPos.hedgeVenue);
    if (event.accountIndex !== undefined && ((shards.length && !shards.includes(String(event.accountIndex)))
      || (configured?.length && !configured.includes(event.accountIndex)))) return;
    liveState.processedCounterpartyAdlIds.push(dedupKey);
    while (liveState.processedCounterpartyAdlIds.length > PROCESSED_ADL_TIDS_LIMIT) {
      liveState.processedCounterpartyAdlIds.shift();
    }

    const slowVenue = matchedPos.slowVenue ?? parseMakerPairKey(matchedPos.pairKey)?.slowVenue ?? 'entropy';
    const slowSpec = getSlowMarket(slowVenue, matchedPos.entropySymbol);
    const slowTrader = options.live?.getSlowTrader(slowVenue);
    const adlQty = Math.min(matchedPos.hedgedQty ?? matchedPos.qty, event.qty);
    const tFee = slowSpec && entropyTier3Fee(slowSpec.takerFeeBps, feeSnapshot(), slowVenue === 'entropy' ? ENTROPY_T3_REBATE_RATE : 0);
    const basis = reductionBasis(matchedPos, 'hedge', event.price, tFee?.grossFeeBps ?? 4.5, tFee?.netFeeBps ?? 4.5);
    const at = event.at ?? now();

    const incident: LiveAdlIncident = {
      id: `adl-cp-${dedupKey}`,
      basis, sourceQty: event.qty,
      pairKey: matchedPos.pairKey,
      slowVenue,
      hedgeVenue: event.hedgeVenue,
      symbol: matchedPos.entropySymbol,
      tid: typeof event.id === 'number' && Number.isSafeInteger(event.id) ? event.id : 0,
      adlQty,
      reducedQty: 0,
      remainingQty: adlQty,
      attempts: 0,
      tier: 1,
      status: 'reducing',
      note: `捕获快腿 ${event.hedgeVenue} 被动 ADL 减仓 ${adlQty}，启动 ${MAKER_SLOW_VENUE_NAMES[slowVenue]} 三档保护限价 reduceOnly IOC`,
      at,
    };
    liveState.adlIncidents.push(incident);
    const sourceIndex = event.accountIndex ?? (configured?.length === 1 ? configured[0]
      : !configured && shards.length === 1 ? Number(shards[0]) : undefined);
    const knownShard = hasOwnedShards(matchedPos) && (shards.length
      ? sourceIndex !== undefined && (matchedPos.hedgeShardQtys?.[sourceIndex] ?? 0) >= adlQty - QTY_EPS
      : configured?.length === 1 || (!configured && event.accountIndex === undefined));
    if (knownShard) {
      matchedPos.hedgedQty = roundNear(Math.max(0, (matchedPos.hedgedQty ?? matchedPos.qty) - adlQty), LIVE_FILL_DECIMALS);
      deductPositionHedgeShardQty(matchedPos, sourceIndex, adlQty, LIVE_FILL_DECIMALS);
    }
    const handOffCounterpartyAdl = (note: string) => {
      incident.status = 'manual_review';
      incident.note = note;
      liveState.attentionByPair[matchedPos.pairKey] = note;
      matchedPos.attentionReason = note;
      saveHedgeProgress();
      pushLiveEvent(matchedPos.pairKey, note, now());
    };
    try { persistLiveSnapshot(at); }
    catch (error) {
      logDbError('快腿 ADL 事件写入失败，未发慢腿减仓单', error);
      handOffCounterpartyAdl('快腿 ADL 事件写入失败，未发慢腿减仓单，请人工核对残腿');
      return;
    }
    if (!knownShard || !(adlQty > QTY_EPS) || event.qty > adlQty + QTY_EPS || !ownsAdlReduction(incident, matchedPos)) {
      handOffCounterpartyAdl('同配对已有减仓任务或持仓已变化，已登记快腿 ADL，残腿待人工核对');
      cancelConflictingAloClose(matchedPos.pairKey);
      return;
    }

    for (const ord of liveOrdersForPair(matchedPos.pairKey)) {
      void cancelLiveOrder(ord, '捕获快腿 ADL 被动减仓，撤回慢腿 ALO 单同步减险');
    }

    if (!slowTrader?.place || !slowSpec) {
      handOffCounterpartyAdl(`慢腿 ${slowVenue} IOC 减仓接口未就绪，转人工确认`);
      return;
    }

    const closeSide: MakerSide = matchedPos.side === 'buy' ? 'sell' : 'buy';
    let zeroOrPartialStreak = 0;
    while (!closed && incident.remainingQty > QTY_EPS && incident.attempts < HL_ADL_MAX_ATTEMPTS) {
      if (!ownsAdlReduction(incident, matchedPos)) {
        handOffCounterpartyAdl('同配对减仓归属变化，停止下一笔 ADL 慢腿委托，残量待人工核对');
        return;
      }
      const nextAttempt = incident.attempts + 1;
      const startTier = selectHlAdlTier(nextAttempt, zeroOrPartialStreak);
      const slowBook = getSlowStream(slowVenue)?.depth(slowSpec.id) ?? null;
      const plan = planCounterpartyAdlReduceIoc({
        closeSide,
        targetReduceQty: incident.remainingQty,
        ownedCounterpartyQty: matchedPos.qty,
        counterpartyBook: slowBook,
        counterpartySpec: slowSpec,
        startTier,
      });
      if (!plan.ok) {
        incident.attempts = nextAttempt;
        incident.tier = startTier;
        if (!plan.retryable || incident.attempts >= HL_ADL_MAX_ATTEMPTS) break;
        zeroOrPartialStreak++;
        continue;
      }
      const limitHl = roundHyperliquidPrice(plan.limitPrice, slowSpec.priceDecimals ?? 4, closeSide === 'buy');
      const clientId = allocateLiveClientId();
      incident.attempts = nextAttempt;
      incident.tier = plan.tier;
      const pending: PendingHedge = { clientId, qty: plan.qty, sentAt: now(), side: closeSide, limit: limitHl, expectedPrice: plan.expectedPx };
      incident.pendingSlow = pending;
      try { persistLiveSnapshot(pending.sentAt); }
      catch (error) {
        delete incident.pendingSlow;
        logDbError('ADL 慢腿减仓意图写入失败，未发单', error);
        handOffCounterpartyAdl(`ADL 慢腿减仓意图 #${clientId} 写入失败，未发单，请人工核对残腿`);
        return;
      }

      const response = trackHedgeResponse(pending);
      const placed = await slowTrader.place(
        {
          market: slowSpec,
          side: closeSide,
          qty: plan.qty,
          limit: limitHl,
          reduceOnly: true,
          clientId,
          verifyIdentity: true,
          onUnconfirmed: response.onUnconfirmed,
        },
        () => liveSignalFor(),
      ).catch(error => ({
        kind: 'unknown' as const,
        reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
      }));

      const out = response.checkHedgeResult(placed);
      if (out.kind === 'unknown') {
        handOffCounterpartyAdl(`慢腿 ADL 同步 reduceOnly IOC 原号 #${clientId} 状态未知（${out.reason}），转人工确认`);
        return;
      }
      delete incident.pendingSlow;
      const filled = Math.max(0, Math.min(plan.qty, out.filledQty));
      if (filled > QTY_EPS) {
        incident.reducedQty = roundNear(incident.reducedQty + filled, LIVE_FILL_DECIMALS);
        incident.remainingQty = Math.max(0, roundNear(incident.adlQty - incident.reducedQty, LIVE_FILL_DECIMALS));
        recordLiveClosedSlice(
          matchedPos,
          filled,
          LIVE_FILL_DECIMALS,
          out.avgPrice && out.avgPrice > 0 ? out.avgPrice : plan.expectedPx,
          event.price,
          tFee?.grossFeeBps ?? 4.5,
          tFee?.netFeeBps ?? 4.5,
          0,
          now(),
          'adl_sync', undefined, basis,
        );
        if (!saveHedgeProgress()) {
          handOffCounterpartyAdl('ADL 慢腿成交待补写，停止新增并转人工确认');
          return;
        }
      } else {
        zeroOrPartialStreak++;
      }
    }

    if (incident.remainingQty <= QTY_EPS) {
      incident.status = 'done';
      incident.note = `慢腿 ${MAKER_SLOW_VENUE_NAMES[slowVenue]} reduceOnly IOC 已同步平齐 ${incident.reducedQty}`;
      saveCompletedAdl(incident.pairKey);
    } else {
      handOffCounterpartyAdl(`慢腿 ADL 同步只减仍余 ${incident.remainingQty}，转人工确认`);
    }
  }

  function cancelConflictingAloClose(pairKey: string): void {
    for (const order of liveOrdersForPair(pairKey)) {
      if (order.record.role === 'close' && !order.slowTerminal && !pairActionLocks.has(`cancel:${order.cloid}`)) {
        void cancelLiveOrder(order, 'ADL 冲突，撤回剩余 ALO 平仓挂单')
          .catch(error => logDbError('撤回 ADL 冲突挂单失败，保留人工关注', error));
      }
    }
  }

  function updateArchivedCost(fill: HlUserFillEvent): void {
    if (fill.isAdl) return;
    for (const entry of liveState.entryEvidence ?? []) {
      const order = entry.pendingCost;
      const pos = livePositionsByPair.get(entry.pairKey);
      if (!order || !pos || pos.id !== entry.positionId || pos.entryOrderId !== entry.orderId || !matchesEntryAccount(pos)
        || !belongsToSlowOrder(order, fill) || order.seenFillTids.includes(fill.tid) || order.seenFillTids.length >= SEEN_FILL_TIDS_LIMIT
        || pos.closingPending || pos.attentionReason || liveState.attentionByPair[entry.pairKey]
        || hasUnresolvedAdl(entry.pairKey) || hasUnwindOwner(entry.pairKey)
        || Math.abs(pos.qty - order.hedgedQty) > QTY_EPS || Math.abs((pos.hedgedQty ?? pos.qty) - order.hedgedQty) > QTY_EPS) continue;
      const qty = roundNear(order.tidFilledQty + fill.sz, LIVE_FILL_DECIMALS);
      if (!(qty > order.tidFilledQty) || qty > order.cumFilledQty + QTY_EPS || !Number.isFinite(fill.sz * fill.px)) return;
      rememberSlowEntry(order, fill);
      order.seenFillTids.push(fill.tid);
      order.tidFilledQty = qty;
      order.tidQuoteSum += fill.sz * fill.px;
      if (order.oid === null) order.oid = fill.oid;
      applyMeasuredCost(order);
      if (order.exactFillCost) delete entry.pendingCost;
      saveHedgeProgress(order.exactFillCost ? order.record : undefined, fill.receivedAt);
      options.onConfigOrStateChanged();
      return;
    }
  }

  async function handleHlUserFill(fill: HlUserFillEvent): Promise<void> {
    if (!fill.isAdl) observeArchivedFill(fill);
    if (fill.isAdl && !fill.isSnapshot) {
      await handleHlAdlFill(fill);
      return;
    }
    const cloid = fill.cloid?.toLowerCase() ?? null;
    const managed = cloid
      ? liveOrdersByCloid.get(cloid)
      : (fill.oid !== null ? [...liveOrdersByCloid.values()].find(o => o.oid === fill.oid) : undefined);
    if (!managed) return updateArchivedCost(fill);

    applyLiveFillEventToOrder(managed, fill);
    await processSlowFillProgress(managed, fill.receivedAt);
  }

  async function processSlowFillProgress(managed: LiveManagedOrder, at: number): Promise<void> {
    if (managed.inFlightHedge || managed.cumFilledQty > managed.hedgedQty + QTY_EPS) {
      await runOrderHedgeLoop(managed);
    }
    if (managed.fillCheckPending && flushHedgeEvidence()) {
      await reconcileSingleLiveOrder(managed);
      if (liveOrdersByCloid.get(managed.cloid) !== managed) return;
    }
    if (managed.slowTerminal) {
      finalizeLiveOrderIfSettled(managed, at);
    }
    options.onConfigOrStateChanged();
  }


  // 恢复只读原委托，不推算成交、不补发。先保存终态和已确认变化，再由人工入口重新读取各分片。
  async function reconcileReduction(owner: LiveAdlIncident | LiveInFlightUnwind, manual = false): Promise<void> {
    const { basis, pairKey, hedgeVenue, slowVenue } = owner;
    const pending = owner.pendingSlow ?? owner.pendingHedge;
    const pos = livePositionsByPair.get(pairKey);
    if (!pending || !pos || !basis || !sameReductionOwner(pos, basis) || !flushHedgeEvidence()) return;
    if (!isReductionIntent(pending) || !isReductionBasis(basis)) return;
    const slow = pending === owner.pendingSlow;
    const unwind = 'slowClientId' in owner;
    const pair = parseMakerPairKey(pairKey);
    if (!pair || pair.slowVenue !== slowVenue || pair.hedgeVenue !== hedgeVenue
      || (slow && unwind && pending.clientId !== owner.slowClientId)
      || (pending.side !== (slow ? (pos.side === 'buy' ? 'sell' : 'buy') : pos.side))
      || !pending.limit || !(pending.qty > 0) || !(pending.sentAt > 0)) return;
    const trader = slow ? options.live?.getSlowTrader(slowVenue) : options.live?.getHedgeTrader(hedgeVenue);
    const market = slow ? getSlowMarket(slowVenue, pair.slowSymbol) : options.getVenueMarket(hedgeVenue, pair.hedgeSymbol);
    if (!trader?.resolve || !market) return;
    const fast = slow ? undefined : trader as MakerLiveHedgeTrader;
    const bound = fast?.boundAccountOf?.(pending.clientId);
    const accountIndex = pending.accountIndex ?? bound ?? undefined;
    const indices = !slow && options.live?.hedgeAccountIndices?.(hedgeVenue);
    if (indices && indices.length > 1 && (accountIndex === undefined || !indices.includes(accountIndex))) return;
    if (bound != null && bound !== accountIndex) return;
    if (!manual) {
      if ((pending.autoQueries ?? 0) >= MAX_ORIGINAL_IOC_QUERIES) return;
      pending.autoQueries = (pending.autoQueries ?? 0) + 1;
      if (!saveHedgeProgress()) return;
    }
    const response = trackHedgeResponse(pending, fast);
    const out = response.checkHedgeResult(await trader.resolve({
      market, clientId: pending.clientId, qty: pending.qty, limit: pending.limit, side: pending.side,
      verifyIdentity: true, reduceOnly: true, accountIndex, onUnconfirmed: response.onUnconfirmed,
    }, pending.sentAt, () => liveSignalFor()).catch(() => ({ kind: 'unknown' as const, reason: '原单查询失败' })));
    if (out.kind !== 'done' || (slow ? owner.pendingSlow : owner.pendingHedge) !== pending || !sameReductionOwner(pos, basis)) return;
    const filled = out.filledQty;
    const px = out.avgPrice ?? pending.expectedPrice;
    if (filled && (!px || !(px > 0))) return;
    if (unwind && slow) {
      owner.slowStatus = 'done';
      owner.slowFilledQty = filled;
      owner.slowAvgPx = basis.price = px ?? basis.price;
      syncSlowLegUnhedgedAdlReduction(pos, filled, LIVE_FILL_DECIMALS);
      pos.closingPending = false;
    } else {
      if (unwind) {
        owner.hedgedQty = roundNear(owner.hedgedQty + filled, LIVE_FILL_DECIMALS);
        owner.hedgeStatus = owner.hedgedQty < owner.slowFilledQty - QTY_EPS ? 'partial' : 'done';
        (owner.slices ??= []).push({ ...pending, accountIndex, filledQty: filled });
      } else {
        owner.reducedQty = roundNear(owner.reducedQty + filled, LIVE_FILL_DECIMALS);
        owner.remainingQty = roundNear(Math.max(0, owner.adlQty - owner.reducedQty), LIVE_FILL_DECIMALS);
      }
      if (filled > QTY_EPS) {
        recordLiveClosedSlice(pos, filled, LIVE_FILL_DECIMALS, slow ? px! : basis.price, slow ? basis.price : px!,
          basis.slowGrossBps, basis.slowNetBps, basis.hedgeBps, out.confirmAt ?? now(),
          unwind ? owner.reason : 'adl_sync', accountIndex, basis);
      }
    }
    if (slow) delete owner.pendingSlow;
    else delete owner.pendingHedge;
    owner.note = '减险原号已核实，须核对双腿剩余持仓后人工交接';
    liveState.attentionByPair[pairKey] = owner.note;
    saveHedgeProgress();
  }

  function guardianTargets(): GuardianMakerTarget[] {
    const targets: GuardianMakerTarget[] = [];
    const cfg = sim.config();
    if (cfg.mode !== 'live' || closed) return targets;
    for (const pos of livePositionsByPair.values()) {
      const { pairKey, id, qty, side, hedgeVenue } = pos;
      const pair = parseMakerPairKey(pairKey);
      const proof = entryOf(pos);
      if (!pair || !proof || !proof.hedgeAccountId || !(qty > QTY_EPS)) continue;
      const { slowVenue, slowSymbol, hedgeSymbol } = pair;
      const indices = options.live?.hedgeAccountIndices?.(hedgeVenue);
      const signedShards = indices && indices.length > 1 ? Object.fromEntries(indices.map(i =>
        [i, (side === 'buy' ? -1 : 1) * (pos.hedgeShardQtys?.[i] ?? 0)])) : undefined;
      const owned = () => !closed && cfg === sim.config() && livePositionsByPair.get(pairKey) === pos
        && hasOwnedShards(pos) && (!indices || indices.join() === options.live?.hedgeAccountIndices?.(hedgeVenue)?.join())
        && (!signedShards || Object.entries(signedShards).every(([i, q]) => Math.abs(q) === (pos.hedgeShardQtys?.[i] ?? 0)))
        && pos.qty === qty && (pos.hedgedQty ?? qty) === qty && pos.side === side && !pos.hedgePending
        && !pos.attentionReason && !liveState.attentionByPair[pairKey] && !hasUnresolvedAdl(pairKey)
        && options.live?.accountIdOf?.(slowVenue) === proof.accountId
        && options.live?.accountIdOf?.(hedgeVenue) === proof.hedgeAccountId;
      if (!owned() || pos.closingPending || hasUnwindOwner(pairKey)) continue;
      const close = async (stillTriggered: () => boolean) => {
        const valid = () => owned() && stillTriggered();
        if (!valid()) return false;
        if (!candidateList.length) rebuildCandidates();
        const entry = candidateByPair.get(pairKey);
        if (!entry) return false;
        const t = now();
        return (await executeLiveTakerUnwind(entry, pos, contextOf(entry, t, feeSnapshot()), 'margin_guardian', t, valid)).ok;
      };
      const signed = side === 'buy' ? qty : -qty;
      if (slowVenue !== 'hl') targets.push({ id, pairKey, venue: slowVenue, symbol: slowSymbol, accountId: proof.accountId, signedQty: signed, close });
      targets.push({ id, pairKey, venue: hedgeVenue, symbol: hedgeSymbol, accountId: proof.hedgeAccountId, signedQty: -signed, signedShards, close });
    }
    return targets;
  }

  function executeLiveTakerUnwind(
    entry: CandidateEntry,
    pos: MakerPosition,
    ctx: MakerPairMarketContext,
    reason: 'stop' | 'stop_loss' | 'margin_guardian' | 'adl' | 'manual' | 'max_hold',
    nowMs: number,
    authorized?: () => boolean,
  ): Promise<{ ok: boolean; note: string }> {
    return trackLiveTask(executeLiveTakerUnwindBody(entry, pos, ctx, reason, nowMs, authorized));
  }

  async function executeLiveTakerUnwindBody(
    entry: CandidateEntry,
    pos: MakerPosition,
    ctx: MakerPairMarketContext,
    reason: 'stop' | 'stop_loss' | 'margin_guardian' | 'adl' | 'manual' | 'max_hold',
    nowMs: number,
    authorized?: () => boolean,
  ): Promise<{ ok: boolean; note: string }> {
    // 核对 [00m..04m] UTC 顺资费主动 Taker 平仓防踩踏守卫（L084 紧急减险原因 100% 豁免！）
    const freeze = evaluateMakerPostSettlementTakerFreeze({
      now: nowMs,
      positionSide: pos.side,
      slowFundingHourly: ctx.entropySpec.fundingHourly,
      hedgeFundingHourly: ctx.lighterSpec.fundingHourly,
      closeReason: reason,
      stopLossHit: reason === 'stop_loss',
      guardianTriggered: reason === 'margin_guardian',
      adlTriggered: reason === 'adl',
    });
    if (freeze.frozen) {
      return { ok: false, note: freeze.reason ?? '整点后 [00m..04m] UTC 顺资费持仓冻结主动 Taker 平仓' };
    }

    if (pairActionLocks.has(`unwind:${entry.pairKey}`) || pairActionLocks.has(entry.pairKey)) {
      return { ok: false, note: '该配对已有挂撤单或减仓动作在途' };
    }
    if (!matchesEntryAccount(pos) || !hasOwnedShards(pos)) return { ok: false, note: '建仓账户或分片归属不可核实，停止减仓' };
    if (liveInFlightUnwinds[entry.pairKey] || pos.closingPending || hasPendingAloClose(entry.pairKey)
      || liveOrdersForPair(entry.pairKey).some(o => o.inFlightHedge)
      || Math.abs((pos.hedgedQty ?? pos.qty) - pos.qty) > QTY_EPS) {
      return { ok: false, note: '该配对存在未决订单或残腿，请先核实原号和双腿实仓' };
    }
    if (hasUnresolvedAdl(entry.pairKey)) return { ok: false, note: '该配对仍有 ADL 减仓待核，不重复发起平仓' };
    if (!flushHedgeEvidence()) return { ok: false, note: unsavedHedgeReason };

    const initialQty = pos.qty, initialHedged = pos.hedgedQty;
    pairActionLocks.add(`unwind:${entry.pairKey}`);
    let lockedPair = false;
    try {
      // 先撤清同对全部在途 ALO 挂单，防止在途挂单与 Taker 急平双倍成交
      const activePairOrders = liveOrdersForPair(entry.pairKey);
      if (activePairOrders.length > 0) {
        for (const ord of activePairOrders) {
          await cancelLiveOrder(ord, `触发实盘减险平仓（${reason}），先撤在途 ALO 单`);
        }
        if (liveOrdersForPair(entry.pairKey).length > 0) {
          return { ok: false, note: '在途 ALO 挂单尚未完全撤清，等待核实后再执行 Taker 平仓' };
        }
      }

      if (livePositionsByPair.get(entry.pairKey) !== pos || !(pos.qty > QTY_EPS)
        || pos.qty !== initialQty || pos.hedgedQty !== initialHedged || hasUnresolvedAdl(entry.pairKey)
        || liveInFlightUnwinds[entry.pairKey] || unsavedHedgeEvidence) {
        return { ok: false, note: '撤单期间持仓或减仓任务已变化，停止按旧数量平仓' };
      }
      if (authorized && !authorized()) return { ok: false, note: '减险前账户、风险或授权已变化' };
      const slowTrader = options.live?.getSlowTrader(entry.slowVenue);
      const hedgeTrader = options.live?.getHedgeTrader(entry.hedgeVenue);
      if (!slowTrader?.place || !hedgeTrader) {
        return { ok: false, note: '实盘双腿 IOC 减仓接口未就绪' };
      }
      if (!ctx.entropyDepth || !ctx.lighterDepth || !(ctx.entropyDepth.bid > 0 && ctx.lighterDepth.bid > 0)) {
        return { ok: false, note: '双腿盘口未就绪，暂缓 Taker 减仓' };
      }

      pairActionLocks.add(entry.pairKey);
      lockedPair = true;
      const slowCloseSide: MakerSide = pos.side === 'buy' ? 'sell' : 'buy';
      const hedgeCloseSide: MakerSide = pos.side === 'buy' ? 'buy' : 'sell';
      const sharedDec = Math.max(0, Math.min(8, Math.min(ctx.entropySpec.sizeDecimals ?? 2, ctx.lighterSpec.sizeDecimals ?? 2)));
      const closeQty = floorTo(pos.qty, sharedDec);
      if (!(closeQty > QTY_EPS)) return { ok: false, note: '剩余持仓不足共同步长，须人工核实' };

      const slowBest = slowCloseSide === 'buy' ? ctx.entropyDepth.ask : ctx.entropyDepth.bid;
      const slowRawLimit = slowCloseSide === 'buy' ? slowBest * 1.006 : slowBest * 0.994;
      const slowLimit = roundHyperliquidPrice(slowRawLimit, ctx.entropySpec.priceDecimals ?? 4, slowCloseSide === 'buy');
      const hedgePlan = buildHedgeIocLimit(ctx.lighterSpec, ctx.lighterDepth, hedgeCloseSide, closeQty, hedgeCloseSide === 'buy' ? ctx.lighterDepth.ask : ctx.lighterDepth.bid, 65);
      if (!hedgePlan) return { ok: false, note: '快腿保护限价计算失败' };

      const slowClientId = allocateLiveClientId();
      const basis = reductionBasis(pos, 'slow', slowBest, ctx.entropyTakerFee.grossFeeBps, ctx.entropyTakerFee.netFeeBps, ctx.lighterTakerFeeBps);
      if (!sameReductionOwner(pos, basis) || !hasOwnedShards(pos)) return { ok: false, note: '当前配对账户不可核实，停止减仓' };
      const pendingSlow: PendingHedge = { clientId: slowClientId, qty: closeQty, sentAt: now(), side: slowCloseSide, limit: slowLimit, expectedPrice: slowBest };
      const unwindRecord: LiveInFlightUnwind = {
        basis, pendingSlow, slices: [],
        pairKey: entry.pairKey,
        positionId: pos.id,
        slowVenue: entry.slowVenue,
        slowSymbol: entry.entropySymbol,
        hedgeVenue: entry.hedgeVenue,
        hedgeSymbol: entry.hedgeSymbol,
        reason,
        startedAt: now(),
        closeQty,
        slowClientId,
        slowStatus: 'sending',
        slowFilledQty: 0,
        slowAvgPx: null,
        hedgeClientIds: [],
        hedgeStatus: 'idle',
        hedgedQty: 0,
        note: null,
      };
      pos.closingPending = true;
      liveInFlightUnwinds[entry.pairKey] = unwindRecord;
      // L212：强平发单前原子落盘 inFlightUnwinds 与 slowClientId，写库失败立即中止发单
      try {
        persistLiveSnapshot(now());
      } catch (error) {
        delete liveInFlightUnwinds[entry.pairKey];
        logDbError('紧急减仓发单前写库失败，已中止发单', error);
        return { ok: false, note: '紧急减仓发单前写库失败' };
      }
      const slowResponse = trackHedgeResponse(pendingSlow);
      const slowPlaced = await slowTrader.place(
        {
          market: ctx.entropySpec,
          side: slowCloseSide,
          qty: closeQty,
          limit: slowLimit,
          reduceOnly: true,
          clientId: slowClientId,
          onUnconfirmed: slowResponse.onUnconfirmed,
          verifyIdentity: true,
        },
        () => liveSignalFor(),
      ).catch(error => ({
        kind: 'unknown' as const,
        reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
      }));

      const slowOut = slowResponse.checkHedgeResult(slowPlaced);
      pos.closingPending = false;
      if (slowOut.kind === 'unknown') {
        const note = `紧急减仓慢腿 IOC 回执未知（#${slowClientId}：${slowOut.reason}），转人工确认严禁盲发`;
        unwindRecord.slowStatus = 'unknown';
        unwindRecord.note = note;
        liveState.attentionByPair[entry.pairKey] = note;
        pos.attentionReason = note;
        saveHedgeProgress();
        return { ok: false, note };
      }
      if (!(slowOut.filledQty > QTY_EPS)) {
        delete liveInFlightUnwinds[entry.pairKey];
        persistLiveSnapshot(now());
        return { ok: false, note: `慢腿 reduceOnly IOC 未成交：${slowOut.note}` };
      }

      const filledSlow = Math.min(closeQty, slowOut.filledQty);
      delete unwindRecord.pendingSlow;
      unwindRecord.slowStatus = 'done';
      unwindRecord.slowFilledQty = filledSlow;
      unwindRecord.slowAvgPx = basis.price = slowOut.avgPrice ?? slowBest;
      syncSlowLegUnhedgedAdlReduction(pos, filledSlow, LIVE_FILL_DECIMALS);
      // 选片本身可能等待网络。先提交实成和对侧差额，失败时绝不发下一腿。
      if (!saveHedgeProgress()) {
        const note = '慢腿成交待补写，停止发送快腿并保留残腿';
        liveState.attentionByPair[entry.pairKey] = pos.attentionReason = unwindRecord.note = note;
        return { ok: false, note };
      }
      let remHedge = filledSlow;
      let totalHedged = 0;
      let lastHedgeFailNote = '';
      let hedgeWasUnknown = false;
      for (let shardStep = 0; shardStep < 5 && remHedge > QTY_EPS; shardStep++) {
        const curPos = livePositionsByPair.get(entry.pairKey);
        if (curPos !== pos || hasUnresolvedAdl(entry.pairKey)) {
          lastHedgeFailNote = '强平期间持仓或 ADL 减仓任务变化，未发后续分片';
          break;
        }
        const beforeQty = curPos.qty, beforeHedged = curPos.hedgedQty;
        const shardPick = await pickPositionHedgeShard(curPos, hedgeCloseSide, remHedge, LIVE_FILL_DECIMALS);
        if (liveInFlightUnwinds[entry.pairKey] !== unwindRecord || hasUnresolvedAdl(entry.pairKey) || !sameReductionOwner(curPos, basis)
          || livePositionsByPair.get(entry.pairKey) !== curPos || curPos.qty !== beforeQty
          || curPos.hedgedQty !== beforeHedged || unsavedHedgeEvidence) {
          lastHedgeFailNote = '选分片时持仓或减仓归属变化，未发后续分片';
          break;
        }
        const sliceQty = floorTo(Math.min(remHedge, shardPick.qty, curPos.hedgedQty ?? 0), ctx.lighterSpec.sizeDecimals ?? 2);
        if (!(sliceQty > QTY_EPS)) break;
        const hedgeClientId = allocateLiveClientId();
        unwindRecord.hedgeClientIds.push(hedgeClientId);
        unwindRecord.hedgeStatus = 'sending';
        const pending: PendingHedge = { clientId: hedgeClientId, qty: sliceQty, sentAt: now(), accountIndex: shardPick.accountIndex,
          side: hedgeCloseSide, limit: hedgePlan.limitPrice, expectedPrice: hedgePlan.expectedPx };
        unwindRecord.pendingHedge = pending;
        try {
          persistLiveSnapshot(pending.sentAt);
        } catch (error) {
          delete unwindRecord.pendingHedge;
          unwindRecord.hedgeClientIds.pop();
          lastHedgeFailNote = '快腿强平发单前写库失败';
          logDbError('紧急减仓快腿发单前写库失败，已中止快腿发单并保留慢腿已减进度', error);
          break;
        }
        const response = trackHedgeResponse(pending, hedgeTrader);
        const placed: OrderOutcome = await hedgeTrader.place(
          {
            market: ctx.lighterSpec,
            side: hedgeCloseSide,
            qty: sliceQty,
            limit: hedgePlan.limitPrice,
            reduceOnly: true,
            clientId: hedgeClientId,
            verifyIdentity: true,
            onUnconfirmed: response.onUnconfirmed,
            ...(shardPick.accountIndex !== undefined ? { accountIndex: shardPick.accountIndex } : {}),
          },
          () => liveSignalFor(),
        ).catch(error => ({
          kind: 'unknown' as const,
          reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
        }));

        const hedgeOut = response.checkHedgeResult(placed);
        if (hedgeOut.kind === 'unknown') {
          hedgeWasUnknown = true;
          unwindRecord.hedgeStatus = 'unknown';
          lastHedgeFailNote = `#${hedgeClientId}: ${hedgeOut.reason}`;
          break;
        }
        delete unwindRecord.pendingHedge;
        const hedgedSlice = Math.max(0, Math.min(sliceQty, hedgeOut.filledQty));
        unwindRecord.slices!.push({ ...pending, filledQty: hedgedSlice });
        if (hedgedSlice > QTY_EPS) {
          lastHedgeFillAtByMarket.set(`${entry.hedgeVenue}:${entry.hedgeSymbol}`, now());
          totalHedged = roundNear(totalHedged + hedgedSlice, LIVE_FILL_DECIMALS);
          remHedge = roundNear(Math.max(0, remHedge - hedgedSlice), LIVE_FILL_DECIMALS);
          unwindRecord.hedgedQty = totalHedged;
          recordLiveClosedSlice(
            curPos,
            hedgedSlice,
            LIVE_FILL_DECIMALS,
            slowOut.avgPrice ?? slowBest,
            hedgeOut.avgPrice ?? hedgePlan.expectedPx,
            ctx.entropyTakerFee.grossFeeBps,
            ctx.entropyTakerFee.netFeeBps,
            ctx.lighterTakerFeeBps,
            now(),
            reason,
            pending.accountIndex, basis,
          );
        }
        if (hedgedSlice < sliceQty - QTY_EPS) {
          unwindRecord.hedgeStatus = 'partial';
          lastHedgeFailNote = hedgeOut.note;
          break;
        }
        if (remHedge > QTY_EPS) {
          // 下一分片的原号落盘前，已确认分片的成交、持仓和累计量必须已经一起提交。
          unwindRecord.hedgeStatus = 'partial';
          if (!saveHedgeProgress()) {
            lastHedgeFailNote = '已确认分片的成交待补写，停止后续分片';
            break;
          }
        }
      }

      if (remHedge > QTY_EPS) {
        const note = `紧急减仓快腿 reduceOnly IOC 未完全平齐（余 ${remHedge}，${lastHedgeFailNote || '部分成交'}），转人工确认`;
        unwindRecord.hedgeStatus = hedgeWasUnknown ? 'unknown' : 'partial';
        unwindRecord.note = note;
        // 已终态的部分成交也保留逐片原号及净残量，直至人工核对完成。
        liveState.attentionByPair[entry.pairKey] = note;
        if (livePositionsByPair.has(entry.pairKey)) {
          livePositionsByPair.get(entry.pairKey)!.attentionReason = note;
        }
        saveHedgeProgress();
        return { ok: false, note };
      }

      delete liveInFlightUnwinds[entry.pairKey];
      pos.closingPending = false;
      // 双腿已平齐。首次写入失败须把原错误交还调用方，下一次快照再补写。
      try { persistLiveSnapshot(now()); }
      catch (error) {
        logDbError('紧急减仓成交写入失败，已暂停新挂单等待补写', error);
        throw error;
      }
      return { ok: true, note: `实盘双腿 reduceOnly IOC 平仓完成（${reason}，数量 ${totalHedged}）` };
    } finally {
      pos.closingPending = false;
      if (lockedPair) pairActionLocks.delete(entry.pairKey);
      pairActionLocks.delete(`unwind:${entry.pairKey}`);
      options.onConfigOrStateChanged();
    }
  }

  function stepLivePair(entry: CandidateEntry, ctx: MakerPairMarketContext, nowMs: number): void {
    const cfg = sim.config();
    const rt = sim.runtime();
    const rawPairCfg = cfg.pairs[entry.pairKey] ?? DEFAULT_MAKER_PAIR;
    const maxAgeMs = cfg.limits.maxQuoteAgeSec * 1_000;

    if (ctx.binanceFeature && nowMs - effectiveFreshAt(ctx.binanceFeature.at, ctx.binanceStreamAliveAt, nowMs) <= maxAgeMs) {
      const midE = ctx.entropyDepth && nowMs - effectiveFreshAt(ctx.entropyDepth.at, ctx.entropyStreamAliveAt, nowMs) <= maxAgeMs
        ? (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2
        : null;
      const midL = ctx.lighterDepth && nowMs - effectiveFreshAt(ctx.lighterDepth.at, ctx.lighterStreamAliveAt, nowMs) <= maxAgeMs
        ? (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2
        : null;
      sim.updateBasis(entry.pairKey, nowMs, midE, midL, ctx.binanceFeature.microB);
    }

    const adaptiveSnap = sim.adaptiveOf(entry.pairKey, nowMs, ctx);
    const pairCfg = adaptiveSnap.effective;
    const basis = sim.basisOf(entry.pairKey);
    const pos = livePositionsByPair.get(entry.pairKey) ?? null;
    const pairOrders = liveOrdersForPair(entry.pairKey);

    // 推进任何待核或未完成快腿对冲的订单
    for (const ord of pairOrders) {
      if (ord.cumFilledQty > ord.hedgedQty + QTY_EPS && !hedgeLoopPromises.has(ord.cloid)) {
        void runOrderHedgeLoop(ord);
      }
      if (ord.record.status === 'pending_reconcile' || ord.fillCheckPending) {
        void reconcileSingleLiveOrder(ord, false);
      }
    }

    const openBlocker = livePairBlocker(entry, false);
    const closeBlocker = livePairBlocker(entry, true);

    // 检查实盘持仓止损（L084 100% 豁免整点冻结）与超时主动 Taker 平仓（[00m..04m] UTC 顺资费冻结防踩踏）
    if (pos && !pos.hedgePending && !pos.closingPending && !pos.attentionReason
      && !hasUnresolvedAdl(entry.pairKey) && !hasUnwindOwner(entry.pairKey) && !unsavedHedgeEvidence) {
      const hasBooks = Boolean(
        ctx.entropyDepth && ctx.lighterDepth
        && ctx.entropyDepth.bid > 0 && ctx.entropyDepth.ask > 0
        && ctx.lighterDepth.bid > 0 && ctx.lighterDepth.ask > 0,
      );
      let pnlBps = 0;
      if (hasBooks && ctx.entropyDepth && ctx.lighterDepth && pos.entryPriceE > 0 && pos.entryPriceL > 0) {
        const midE = (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2;
        const midL = (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2;
        const dirE = pos.side === 'buy' ? 1 : -1;
        pnlBps = dirE * ((midE - pos.entryPriceE) / pos.entryPriceE) * 10_000
          - dirE * ((midL - pos.entryPriceL) / pos.entryPriceL) * 10_000;
      }
      const holdSec = (nowMs - pos.openedAt) / 1_000;
      const stopLossHit = hasBooks && pnlBps <= -pairCfg.stopLossBps;
      const softHoldHit = holdSec >= pairCfg.maxHoldSec;
      if (stopLossHit || softHoldHit) {
        const reason = stopLossHit ? 'stop_loss' : 'max_hold';
        const freeze = evaluateMakerPostSettlementTakerFreeze({
          now: nowMs,
          positionSide: pos.side,
          slowFundingHourly: ctx.entropySpec.fundingHourly,
          hedgeFundingHourly: ctx.lighterSpec.fundingHourly,
          closeReason: reason,
          stopLossHit,
        });
        if (!freeze.frozen) {
          const retryState = liveEmergencyRetries.get(pos.id) ?? { count: 0, lastAt: -Infinity };
          if (retryState.count < LIVE_EMERGENCY_MAX_RETRIES && nowMs - retryState.lastAt >= 1_000) {
            retryState.count++;
            retryState.lastAt = nowMs;
            liveEmergencyRetries.set(pos.id, retryState);
            void executeLiveTakerUnwind(entry, pos, ctx, reason, nowMs).then(res => {
              if (!res.ok && retryState.count >= LIVE_EMERGENCY_MAX_RETRIES) {
                const msg = `实盘减险平仓 ${entry.pairKey} 达独立上限 ${LIVE_EMERGENCY_MAX_RETRIES} 次仍未平齐（${res.note}），转人工确认`;
                liveState.attentionByPair[entry.pairKey] = msg;
                pos.attentionReason = msg;
                persistLiveSnapshot(now());
              }
            }).catch(error => log('varlighter: 实盘自动减险平仓异常，' + scrubHlPrivate(error instanceof Error ? error.message : String(error))));
            return;
          }
        }
      }
    }

    const signal = evaluateMakerSignal({
      now: nowMs,
      params: pairCfg,
      maxQuoteAgeMs: maxAgeMs,
      maxEntropyLagMs: cfg.limits.maxEntropyLagMs,
      binance: ctx.binanceFeature,
      binanceStreamAliveAt: ctx.binanceStreamAliveAt,
      entropyDepth: ctx.entropyDepth,
      entropySrcMs: ctx.entropySrcMs,
      entropyMedianLagMs: ctx.entropyMedianLagMs,
      entropyStreamAliveAt: ctx.entropyStreamAliveAt,
      lighterDepth: ctx.lighterDepth,
      lighterStreamAliveAt: ctx.lighterStreamAliveAt,
      basisEbBps: basis.basisEbBps,
      basisElBps: basis.basisElBps,
      basisElVolBps: adaptiveSnap.inputs?.basisElVolBps ?? 0,
      entropySpec: ctx.entropySpec,
      lighterSpec: ctx.lighterSpec,
      entropyMakerNetFeeBps: ctx.entropyMakerFee.netFeeBps,
      lighterTakerFeeBps: ctx.lighterTakerFeeBps,
      fundingShieldPolicy: cfg.limits.fundingShieldPolicy,
      fundingShieldThresholdBps: cfg.limits.fundingShieldThresholdBps,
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

    if (signal.globalCancelReason) {
      for (const ord of pairOrders) {
        if (ord.record.status === 'resting' || ord.record.status === 'pending_place') {
          void cancelLiveOrder(ord, signal.globalCancelReason);
        }
      }
      return;
    }

    const priceDecimalsE = ctx.entropySpec.priceDecimals ?? 4;
    const midE = ctx.entropyDepth && ctx.entropyDepth.bid > 0 && ctx.entropyDepth.ask >= ctx.entropyDepth.bid
      ? (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2
      : 0;
    const tickBpsE = midE > 0 ? (hyperliquidTickAt(midE, priceDecimalsE) / midE) * 10_000 : 0;
    const spreadEBps = midE > 0 && ctx.entropyDepth ? ((ctx.entropyDepth.ask - ctx.entropyDepth.bid) / midE) * 10_000 : 0;
    const fairBufferBps = computeToxicFairBufferBps(pairCfg, tickBpsE);
    const netCostBps = ctx.entropyMakerFee.netFeeBps + ctx.lighterTakerFeeBps;
    const bookRange = ctx.entropyDepth ? { bidE: ctx.entropyDepth.bid, askE: ctx.entropyDepth.ask } : null;
    const posHoldRatio = pos && pairCfg.maxHoldSec > 0 ? Math.max(0, (nowMs - pos.openedAt) / (pairCfg.maxHoldSec * 1_000)) : 0;

    // 管理已在簿挂单（毒流撤单、整点 :58:30–:01:30 UTC 防毒护盾闪撤/拉宽、对冲腿边际失效撤单、常规改价撤单）
    for (const ord of pairOrders) {
      if (ord.record.status !== 'resting') continue;
      if (signal.predFairE !== null && ctx.binanceFeature) {
        const toxic = checkToxicCancelForOrder(
          ord.record.side,
          ord.record.quotePrice,
          signal.predFairE,
          ctx.binanceFeature,
          pairCfg,
          fairBufferBps,
          {
            role: ord.record.role,
            holdRatio: ord.record.role === 'close' ? posHoldRatio : 0,
            tickBps: tickBpsE,
            now: nowMs,
            slowFundingHourly: ctx.entropySpec.fundingHourly,
            hedgeFundingHourly: ctx.lighterSpec.fundingHourly,
            fundingShieldPolicy: cfg.limits.fundingShieldPolicy,
            fundingShieldThresholdBps: cfg.limits.fundingShieldThresholdBps,
          },
        );
        if (toxic.toxic) {
          if (ord.record.role === 'open') {
            rt.cooldownUntil[`${entry.pairKey}:${ord.record.side}`] = nowMs + pairCfg.toxicCooldownMs;
          }
          void cancelLiveOrder(ord, toxic.reason ?? '毒流或整点防毒护盾撤单');
          continue;
        }
      }

      const remQty = roundNear(Math.max(0, ord.record.qty - ord.cumFilledQty), LIVE_FILL_DECIMALS);
      const ordVwapL = ctx.lighterDepth && remQty > QTY_EPS
        ? vwapByQty(ord.record.side === 'buy' ? ctx.lighterDepth.bids : ctx.lighterDepth.asks, remQty)
        : null;
      const hedgeEdge = checkHedgeEdgeCancelForOrder({
        side: ord.record.side,
        role: ord.record.role,
        quotePrice: ord.record.quotePrice,
        vwapL: ordVwapL,
        netCostBps,
        basisElBps: basis.basisElBps,
        basisElVolBps: adaptiveSnap.inputs?.basisElVolBps ?? 0,
        params: pairCfg,
        tickBps: tickBpsE,
        spreadEBps,
        openPosition: pos && ord.record.role === 'close'
          ? {
              entryPriceE: pos.entryPriceE,
              entryPriceL: pos.entryPriceL,
              holdRatio: posHoldRatio,
              hedgePending: pos.hedgePending,
            }
          : null,
      });
      if (hedgeEdge.cancel) {
        void cancelLiveOrder(ord, hedgeEdge.reason ?? '对冲腿边际漂移撤单');
        continue;
      }

      if (
        !cfg.on
        || sim.dbStatus().paused
        || (
          ord.record.role === 'open'
          && (
            !rawPairCfg.enabled
            || Boolean(rt.halt)
            || Boolean(liveState.attentionByPair[entry.pairKey])
            || Boolean(liveInFlightUnwinds[entry.pairKey])
          )
        )
      ) {
        const cancelReason = !cfg.on
          ? '策略总开关已关闭'
          : Boolean(liveState.attentionByPair[entry.pairKey]) || Boolean(liveInFlightUnwinds[entry.pairKey])
            ? '同配对待人工核对或减险平仓中，撤回在簿开仓单'
            : '配对已停用或风控熔断';
        void cancelLiveOrder(ord, cancelReason);
        continue;
      }

      const cand = ord.record.side === 'buy' ? signal.buyQuote : signal.sellQuote;
      if (!cand) {
        if (ord.record.restingAt !== null && nowMs - ord.record.restingAt >= pairCfg.minQuoteLifeMs) {
          const rej = ord.record.side === 'buy' ? signal.buyRejectReason : signal.sellRejectReason;
          void cancelLiveOrder(ord, rej ?? '不再满足实盘报价条件');
        }
        continue;
      }
      if (
        ord.record.restingAt !== null
        && shouldRequote(ord.record.quotePrice, cand.quotePrice, ord.record.restingAt, nowMs, pairCfg, priceDecimalsE, bookRange, {
          role: ord.record.role,
          side: ord.record.side,
        })
      ) {
        void cancelLiveOrder(ord, `目标价偏离触发改挂 (${ord.record.quotePrice} → ${cand.quotePrice})`);
      }
    }

    // 新挂单门禁：同配对存在任何在途/待核挂单、强平在途或全局停止时绝不新发！
    if (
      pairOrders.length > 0
      || pairActionLocks.has(entry.pairKey)
      || pairActionLocks.has(`unwind:${entry.pairKey}`)
      || Boolean(liveInFlightUnwinds[entry.pairKey])
      || !cfg.on
      || sim.dbStatus().paused
      || signal.predFairE === null
    ) {
      return;
    }

    const growthBlocked = cfg.limits.requireGrowthMode
      && (entry.slowVenue === 'hl' ? ctx.entropySpec.growthMode === 'disabled' : ctx.entropySpec.growthMode !== 'enabled');
    const feeUnknown = Boolean(ctx.entropyFeeUnknown) || !Number.isFinite(ctx.entropyMakerFee.netFeeBps);
    const openNotional = [...livePositionsByPair.values()].reduce((s, p) => s + p.notionalUsd, 0);

    // 优先挂减仓单（L084：closeBlocker 允许在保证金高水位或休市逐仓杠杆门禁下继续挂 reduceOnly 被动减仓单）；
    // 强平/待对冲/人工关注期间严格阻断任何 role === 'open' 新单，防止 bboClip 同向叠加加仓！
    const candidatesToConsider = [signal.buyQuote, signal.sellQuote]
      .filter((q): q is MakerQuoteCandidate => q !== null)
      .sort((a, b) => {
        if (a.role !== b.role) return a.role === 'close' ? -1 : 1;
        return b.expectedEdgeBps - a.expectedEdgeBps;
      });

    for (const cand of candidatesToConsider) {
      if (cand.role === 'close') {
        if (closeBlocker === null && pos && pos.qty > QTY_EPS && !pos.hedgePending && !pos.closingPending && !pos.attentionReason) {
          void placeLiveAloOrder(entry, cand, ctx, signal.predFairE, nowMs);
          break;
        }
        continue;
      }
      if (openBlocker !== null) continue;
      if (pos && (pos.closingPending || pos.hedgePending || Boolean(pos.attentionReason) || pos.qty <= QTY_EPS)) continue;
      const cooldownUntil = rt.cooldownUntil[`${entry.pairKey}:${cand.side}`] ?? 0;
      if (nowMs < cooldownUntil) continue;
      const newPairCount = pos ? livePositionsByPair.size : livePositionsByPair.size + 1;
      const addedNotional = cand.qty * cand.quotePrice;
      if (
        rawPairCfg.enabled
        && !rt.halt
        && !growthBlocked
        && !feeUnknown
        && newPairCount <= cfg.limits.maxOpen
        && openNotional + addedNotional <= cfg.limits.maxNotionalUsd
      ) {
        void placeLiveAloOrder(entry, cand, ctx, signal.predFairE, nowMs);
        break;
      }
    }
  }

  function stepTimersNow(nowMs: number): void {
    if (liveState.reconnectSince !== undefined && !closed && !reconcileInFlight && !reconnectRequested
      && !unsavedHedgeEvidence && reconnectFailures <= reconnectDelays.length
      && (reconnectFailures === 0 || nowMs < lastReconnectFailureAt
        || nowMs - lastReconnectFailureAt >= reconnectDelays[reconnectFailures - 1]!)) {
      void reconcileLive().catch(error => log(`varlighter: 断线窗口复核失败：${scrubHlPrivate(error instanceof Error ? error.message : String(error))}`));
    }
    const cfg = sim.config();
    if (cfg.mode === 'live') {
      for (const ord of [...liveOrdersByCloid.values()]) {
        if (ord.cumFilledQty > ord.hedgedQty + QTY_EPS && !hedgeLoopPromises.has(ord.cloid)) {
          void runOrderHedgeLoop(ord);
        }
        if (ord.record.status === 'pending_reconcile' || ord.fillCheckPending) {
          void reconcileSingleLiveOrder(ord, false);
        }
      }
      return;
    }
    const snap = feeSnapshot();
    sim.tickTimers(
      nowMs,
      pairKey => {
        const entry = candidateByPair.get(pairKey);
        return entry ? contextOf(entry, nowMs, snap) : undefined;
      },
    );
  }

  function isPairActiveForTick(pairKey: string): boolean {
    const cfg = sim.config();
    if (cfg.mode === 'live') {
      if (livePositionsByPair.has(pairKey)) return true;
      if (liveOrdersForPair(pairKey).length > 0) return true;
      return cfg.on && Boolean(cfg.pairs[pairKey]?.enabled);
    }
    if (sim.activePositions().some(p => p.pairKey === pairKey)) return true;
    if (sim.activeOrders().some(o => o.pairKey === pairKey)) return true;
    return cfg.on && Boolean(cfg.pairs[pairKey]?.enabled);
  }

  function ensureTimer(): void {
    if (closed || timerHandle !== null) return;
    timerHandle = setInterval(() => {
      if (closed) return;
      const cfg = sim.config();
      const hasWork = cfg.on
        || sim.pendingPairs().size > 0
        || sim.activePositions().length > 0
        || liveOrdersByCloid.size > 0
        || livePositionsByPair.size > 0;
      if (hasWork && options.streamsRunning()) tick(now());
      else if (unsavedHedgeEvidence || pendingMarkoutPatches.size || pendingTradeWrites.size || pendingOrderWrites.size || pendingOrderHedgePatches.size) {
        flush(true);
      }
    }, TIMER_STEP_MS);
    timerHandle.unref?.();
  }

  function stepActiveEntries(entries: readonly CandidateEntry[], nowMs: number, snap: StoredEntropyFeeSnapshot | null): void {
    const cfg = sim.config();
    if (cfg.mode === 'live') {
      for (const entry of entries) {
        if (!isPairActiveForTick(entry.pairKey)) continue;
        const subHedge = options.isDepthSubscribed(entry.hedgeVenue, entry.hedgeSpec.id);
        const subSlow = isSlowDepthSubscribed(entry.slowVenue, entry.entropySpec.id);
        const hasLivePosOrOrd = livePositionsByPair.has(entry.pairKey) || liveOrdersForPair(entry.pairKey).length > 0;
        if ((!subHedge || !subSlow) && !hasLivePosOrOrd) continue;
        const ctx = contextOf(entry, nowMs, snap);
        stepLivePair(
          entry,
          {
            ...ctx,
            entropyDepth: subSlow ? ctx.entropyDepth : null,
            lighterDepth: subHedge ? ctx.lighterDepth : null,
          },
          nowMs,
        );
      }
      return;
    }

    const ctxs: MakerPairMarketContext[] = [];
    for (const entry of entries) {
      if (!isPairActiveForTick(entry.pairKey)) continue;
      const subHedge = options.isDepthSubscribed(entry.hedgeVenue, entry.hedgeSpec.id);
      const subSlow = isSlowDepthSubscribed(entry.slowVenue, entry.entropySpec.id);
      if (!subHedge || !subSlow) {
        const hasPosOrOrd = sim.activePositions().some(p => p.pairKey === entry.pairKey)
          || sim.activeOrders().some(o => o.pairKey === entry.pairKey);
        if (!hasPosOrOrd) continue;
        const ctx = contextOf(entry, nowMs, snap);
        ctxs.push({
          ...ctx,
          entropyDepth: subSlow ? ctx.entropyDepth : null,
          lighterDepth: subHedge ? ctx.lighterDepth : null,
        });
        continue;
      }
      ctxs.push(contextOf(entry, nowMs, snap));
    }
    if (ctxs.length > 0) sim.stepPairs(ctxs, nowMs);
  }

  function activeDepthTargetsList(): {
    hedgeVenue: 'lighter' | 'rh';
    hedgeSymbol: string;
    slowVenue: CanonicalMakerSlowVenue;
    slowSymbol: string;
    entropySymbol: string;
    pairKey: string;
  }[] {
    const cfg = sim.config();
    const wanted = new Map<string, {
      hedgeVenue: 'lighter' | 'rh';
      hedgeSymbol: string;
      slowVenue: CanonicalMakerSlowVenue;
      slowSymbol: string;
      entropySymbol: string;
      pairKey: string;
    }>();
    const addKey = (pairKey: string) => {
      if (wanted.has(pairKey)) return;
      const parsed = parseMakerPairKey(pairKey);
      if (parsed) {
        wanted.set(pairKey, {
          hedgeVenue: parsed.hedgeVenue,
          hedgeSymbol: parsed.hedgeSymbol,
          slowVenue: parsed.slowVenue,
          slowSymbol: parsed.slowSymbol,
          entropySymbol: parsed.entropySymbol,
          pairKey,
        });
      }
    };
    for (const pos of sim.activePositions()) addKey(pos.pairKey);
    for (const key of sim.pendingPairs()) addKey(key);
    for (const pos of livePositionsByPair.values()) addKey(pos.pairKey);
    for (const ord of liveOrdersByCloid.values()) addKey(ord.record.pairKey);
    if (cfg.on) {
      for (const [key, pairCfg] of Object.entries(cfg.pairs)) {
        if (pairCfg.enabled) addKey(key);
      }
    }
    return [...wanted.values()];
  }

  function depthTargetSignature(): string {
    return activeDepthTargetsList().map(t => t.pairKey).sort().join(',');
  }

  function syncDepthTargetsIfChanged(): void {
    const sig = depthTargetSignature();
    if (sig === lastDepthTargetSig) return;
    lastDepthTargetSig = sig;
    options.onConfigOrStateChanged();
  }

  function tick(nowMs = now()): void {
    if (closed) return;
    stepTimersNow(nowMs);
    stepActiveEntries(candidateList, nowMs, feeSnapshot());
    flush(false);
    syncDepthTargetsIfChanged();
  }

  function buildSettlementShieldStatus(nowMs: number, cfg: MakerConfig): MakerSettlementShieldStatus {
    const probe = evaluateSettlementClockShield({
      now: nowMs,
      slowFundingHourly: 0,
      hedgeFundingHourly: 0,
      policy: cfg.limits.fundingShieldPolicy,
      thresholdBps: cfg.limits.fundingShieldThresholdBps,
    });
    const msInHour = ((nowMs % 3_600_000) + 3_600_000) % 3_600_000;
    return {
      enabled: cfg.limits.fundingShieldPolicy !== 'off',
      policy: cfg.limits.fundingShieldPolicy,
      thresholdBps: cfg.limits.fundingShieldThresholdBps,
      inShieldWindow: probe.inWindow,
      windowPhase: probe.windowPhase,
      inPostUnwindFreezeWindow: msInHour <= MAKER_POST_UNWIND_FREEZE_SEC * 1_000,
      secToNextSettlement: probe.secToNextSettlement,
    };
  }

  function manualArchiveReason(pairKey: string): string | null {
    if (!liveState.attentionByPair[pairKey] || !parseMakerPairKey(pairKey) || livePositionsByPair.has(pairKey)
      || liveOrdersForPair(pairKey).length || liveInFlightUnwinds[pairKey] || hasUnresolvedAdl(pairKey)) return null;
    const archived = liveState.attentionOrders.filter(o => o.record.pairKey === pairKey);
    if (archived.length) return archived.find(o => o.archiveConflict)?.archiveConflict ?? null;
    if (!options.live?.hedgeAccountIndices || liveState.entryEvidence?.some(e => e.pairKey === pairKey && e.hedgeAccountId)) return null;
    return '旧归档缺原账户、分片和发单前持仓证明。请保留原始快照，逐户核对原委托、成交和实仓。';
  }

  function buildLiveStatusSummary(): MakerLiveStatusSummary {
    const pendingReconcileSet = new Set<string>();
    for (const ord of liveOrdersByCloid.values()) {
      if (ord.record.status === 'pending_reconcile') pendingReconcileSet.add(ord.record.pairKey);
    }
    return {
      available: isLiveExecutionAvailable(),
      slowVenuesReady: slowVenuesReady(),
      hedgeVenuesReady: hedgeVenuesReady(),
      pendingReconcilePairs: [...pendingReconcileSet].sort(),
      attentionPairs: Object.keys(liveState.attentionByPair).sort(),
      archiveHandoffs: Object.keys(liveState.attentionByPair).flatMap(pairKey => {
        const reason = manualArchiveReason(pairKey);
        return reason ? [{ pairKey, reason, at: liveState.handoffAt?.[pairKey] ?? null }] : [];
      }),
      adlIncidents: liveState.adlIncidents.slice(-20).map(({ pendingHedge: _pending, pendingSlow: _slow, basis: _basis, ...summary }) => summary),
      privateStreamsConnected: options.live?.privateStreamsConnected?.() ?? 0,
    };
  }

  function view(opts?: { touch?: boolean }): Omit<MakerView, 'candidates'> & {
    candidates: (MakerCandidateView & MakerCandidateM2Ext)[];
  } & MakerViewM2Ext {
    if (opts?.touch !== false && !browsed) {
      browsed = true;
      options.onConfigOrStateChanged();
    }
    if (!candidateList.length) rebuildCandidates();
    const t = now();
    const cfg = sim.config();
    const rt = sim.runtime();
    const snap = feeSnapshot(true);

    const activePositions = cfg.mode === 'live' ? [...livePositionsByPair.values()] : sim.activePositions();
    const posByPair = new Map(activePositions.map(p => [p.pairKey, p]));
    const candidates: (MakerCandidateView & MakerCandidateM2Ext)[] = [];

    for (const entry of candidateList) {
      const pCfg = cfg.pairs[entry.pairKey] ?? { ...DEFAULT_MAKER_PAIR };
      const heldPos = posByPair.get(entry.pairKey) ?? null;
      const ctx = contextOf(entry, t, snap);
      const slowTop = getSlowStream(entry.slowVenue)?.topAt(entry.entropySpec.id, t) ?? null;
      const hedgeTop = options.getStream(entry.hedgeVenue)?.topAt(entry.hedgeSpec.id, t) ?? null;
      const entropyBid = ctx.entropyDepth?.bid ?? slowTop?.bid ?? null;
      const entropyAsk = ctx.entropyDepth?.ask ?? slowTop?.ask ?? null;
      const lighterBid = ctx.lighterDepth?.bid ?? hedgeTop?.bid ?? null;
      const lighterAsk = ctx.lighterDepth?.ask ?? hedgeTop?.ask ?? null;
      const entMid = entropyBid && entropyAsk ? (entropyBid + entropyAsk) / 2 : null;
      const hedgeMid = lighterBid && lighterAsk ? (lighterBid + lighterAsk) / 2 : null;
      const binanceMicro = ctx.binanceFeature?.microB ?? null;

      const maxAgeMs = cfg.limits.maxQuoteAgeSec * 1_000;
      const bFresh = Boolean(ctx.binanceFeature && t - effectiveFreshAt(ctx.binanceFeature.at, ctx.binanceStreamAliveAt, t) <= maxAgeMs);
      const entFreshMid = ctx.entropyDepth && t - effectiveFreshAt(ctx.entropyDepth.at, ctx.entropyStreamAliveAt, t) <= maxAgeMs
        ? (ctx.entropyDepth.bid + ctx.entropyDepth.ask) / 2
        : null;
      const hedgeFreshMid = ctx.lighterDepth && t - effectiveFreshAt(ctx.lighterDepth.at, ctx.lighterStreamAliveAt, t) <= maxAgeMs
        ? (ctx.lighterDepth.bid + ctx.lighterDepth.ask) / 2
        : null;
      if (bFresh && ctx.binanceFeature) {
        sim.updateBasis(entry.pairKey, t, entFreshMid, hedgeFreshMid, ctx.binanceFeature.microB);
      }
      const basis = sim.basisOf(entry.pairKey);
      const adaptive = sim.adaptiveOf(entry.pairKey, t, ctx);
      const effectiveCfg = adaptive.effective;

      let identityMismatch = false;
      if (entMid !== null && binanceMicro !== null && Math.abs(binanceMicro - entMid) / Math.min(binanceMicro, entMid) * 10_000 > IDENTITY_MAX_GAP_BPS) {
        identityMismatch = true;
      }
      if (entMid !== null && hedgeMid !== null && Math.abs(hedgeMid - entMid) / Math.min(hedgeMid, entMid) * 10_000 > IDENTITY_MAX_GAP_BPS) {
        identityMismatch = true;
      }

      const depthSubE = isSlowDepthSubscribed(entry.slowVenue, entry.entropySpec.id);
      const depthSubH = options.isDepthSubscribed(entry.hedgeVenue, entry.hedgeSpec.id);
      const slotBlocked = (!depthSubE && isSlowDepthSlotFull(entry.slowVenue)) || (!depthSubH && options.isDepthSlotFull(entry.hedgeVenue));

      const rebateRate = entry.slowVenue === 'entropy' ? ENTROPY_T3_REBATE_RATE : 0;
      const effectiveSnap = entry.slowVenue === 'entropy'
        || !snap
        || (options.canShareEntropyFeeSnapshot ? options.canShareEntropyFeeSnapshot(entry.slowVenue, snap) : true)
        ? snap
        : null;
      const makerFee = entropyTier3MakerFee(entry.entropySpec.takerFeeBps, effectiveSnap, rebateRate);
      const growthBlocked = cfg.limits.requireGrowthMode
        && (entry.slowVenue === 'hl' ? entry.entropySpec.growthMode === 'disabled' : entry.entropySpec.growthMode !== 'enabled');
      const feeUnknown = makerFee === null;

      const evalRes = ctx.entropyDepth && ctx.lighterDepth && ctx.binanceFeature && !feeUnknown
        ? evaluateMakerSignal({
            now: t,
            params: effectiveCfg,
            maxQuoteAgeMs: cfg.limits.maxQuoteAgeSec * 1_000,
            maxEntropyLagMs: cfg.limits.maxEntropyLagMs,
            binance: ctx.binanceFeature,
            binanceStreamAliveAt: ctx.binanceStreamAliveAt,
            entropyDepth: ctx.entropyDepth,
            entropySrcMs: ctx.entropySrcMs,
            entropyMedianLagMs: ctx.entropyMedianLagMs,
            entropyStreamAliveAt: ctx.entropyStreamAliveAt,
            lighterDepth: ctx.lighterDepth,
            lighterStreamAliveAt: ctx.lighterStreamAliveAt,
            basisEbBps: basis.basisEbBps,
            basisElBps: basis.basisElBps,
            basisElVolBps: adaptive.inputs?.basisElVolBps ?? 0,
            entropySpec: ctx.entropySpec,
            lighterSpec: ctx.lighterSpec,
            entropyMakerNetFeeBps: ctx.entropyMakerFee.netFeeBps,
            lighterTakerFeeBps: ctx.lighterTakerFeeBps,
            fundingShieldPolicy: cfg.limits.fundingShieldPolicy,
            fundingShieldThresholdBps: cfg.limits.fundingShieldThresholdBps,
            openPosition: heldPos
              ? {
                  side: heldPos.side,
                  qty: heldPos.qty,
                  entryPriceE: heldPos.entryPriceE,
                  entryPriceL: heldPos.entryPriceL,
                  openedAt: heldPos.openedAt,
                  hedgePending: heldPos.hedgePending,
                }
              : null,
          })
        : null;

      const symbolOwner = cfg.mode === 'observe' && !heldPos && pCfg.enabled
        ? sim.openOwnerForSymbol(entry.entropySymbol)
        : null;
      const liveBlocker = cfg.mode === 'live' ? livePairBlocker(entry) : null;
      const reconcilePending = cfg.mode === 'live'
        && liveOrdersForPair(entry.pairKey).some(o => o.record.status === 'pending_reconcile');

      let blocker: string | null = null;
      if (liveBlocker) blocker = liveBlocker;
      else if (cfg.mode === 'live' && (!options.live?.getSlowTrader(entry.slowVenue) || !options.live?.getHedgeTrader(entry.hedgeVenue))) {
        blocker = `实盘连接器未就绪（${MAKER_SLOW_VENUE_NAMES[entry.slowVenue]} / ${entry.hedgeVenue}）`;
      } else if (growthBlocked) blocker = 'Growth Mode 未开启';
      else if (feeUnknown) blocker = `${MAKER_SLOW_VENUE_NAMES[entry.slowVenue]} 目录费率缺失`;
      else if (!entry.binanceMatch) blocker = 'Binance 无对应参考合约';
      else if (identityMismatch) blocker = '行情价格偏差过大';
      else if (options.streamsRunning() && slotBlocked) blocker = '深度订阅槽位已满';
      else if (evalRes?.globalCancelReason) blocker = evalRes.globalCancelReason;
      else if ((pCfg.enabled || Boolean(heldPos)) && options.streamsRunning() && (!ctx.binanceFeature || !ctx.entropyDepth || !ctx.lighterDepth)) {
        blocker = !ctx.binanceFeature
          ? 'Binance 领先流未就绪或过期'
          : !ctx.entropyDepth
            ? `${MAKER_SLOW_VENUE_NAMES[entry.slowVenue]} 深度未就绪`
            : 'Lighter 深度未就绪';
      } else if (symbolOwner && symbolOwner.pairKey !== entry.pairKey) {
        blocker = `同标的开仓已由 ${symbolOwner.pairKey} 占用`;
      }

      const bboPlan = evalRes?.buyBboClip ?? evalRes?.sellBboClip ?? null;
      const hedgeCheckNotional = bboPlan && bboPlan.ok ? bboPlan.clipUsd : pCfg.notionalUsd;
      const hedgeQtyL = hedgeMid && hedgeMid > 0 ? hedgeCheckNotional / hedgeMid : 0;
      const lighterImpactOk = ctx.lighterDepth && hedgeQtyL > 0
        ? (heldPos
            ? (heldPos.side === 'buy'
                ? vwapByQty(ctx.lighterDepth.asks, heldPos.qty) !== null
                : vwapByQty(ctx.lighterDepth.bids, heldPos.qty) !== null)
            : (vwapByQty(ctx.lighterDepth.bids, hedgeQtyL) !== null || vwapByQty(ctx.lighterDepth.asks, hedgeQtyL) !== null))
        : true;
      if (!blocker && !lighterImpactOk) blocker = 'Lighter 深度不足';

      const rawEntLagMs = ctx.entropyDepth
        ? computeEntropyLagMs(t, ctx.entropyDepth.at, ctx.entropySrcMs, ctx.entropyMedianLagMs, cfg.limits.maxQuoteAgeSec * 1_000)
        : ctx.entropyMedianLagMs;
      const entLagMs = rawEntLagMs !== null ? Math.max(0, rawEntLagMs) : null;
      const oneWayNet = makerFee !== null ? makerFee.netFeeBps + ctx.lighterTakerFeeBps : null;

      const shield = evalRes?.settlementShield ?? evaluateSettlementClockShield({
        now: t,
        slowFundingHourly: entry.entropySpec.fundingHourly,
        hedgeFundingHourly: entry.hedgeSpec.fundingHourly,
        policy: cfg.limits.fundingShieldPolicy,
        thresholdBps: cfg.limits.fundingShieldThresholdBps,
      });
      const shieldActive = Boolean(shield.buy.exposed || shield.sell.exposed);
      const shieldSummary = shield.buy.reason ?? shield.sell.reason ?? null;
      const postFreeze = heldPos
        ? evaluateMakerPostSettlementTakerFreeze({
            now: t,
            positionSide: heldPos.side,
            slowFundingHourly: entry.entropySpec.fundingHourly,
            hedgeFundingHourly: entry.hedgeSpec.fundingHourly,
          })
        : null;

      candidates.push({
        pairKey: entry.pairKey,
        symbol: entry.symbol,
        hedgeVenue: entry.hedgeVenue,
        hedgeSymbol: entry.hedgeSymbol,
        slowVenue: entry.slowVenue,
        entropySymbol: entry.entropySymbol,
        binanceSymbol: entry.binanceMatch?.symbol ?? null,
        eligible: !growthBlocked && !feeUnknown && Boolean(entry.binanceMatch) && !identityMismatch,
        growthMode: entry.entropySpec.growthMode ?? (entry.slowVenue === 'hl' ? null : null),
        makerGrossFeeBps: makerFee?.grossFeeBps ?? null,
        makerRebateBps: makerFee?.rebateBps ?? null,
        makerNetFeeBps: makerFee?.netFeeBps ?? null,
        lighterTakerFeeBps: ctx.lighterTakerFeeBps,
        roundTripNetFeeBps: oneWayNet !== null ? oneWayNet * 2 : null,
        feeSource: makerFee?.source ?? null,
        entropyBid,
        entropyAsk,
        lighterBid,
        lighterAsk,
        binanceBid: ctx.binanceFeature?.bid ?? null,
        binanceAsk: ctx.binanceFeature?.ask ?? null,
        binanceMicro,
        entropyLagMs: entLagMs,
        basisEbBps: basis.basisEbBps,
        basisLbBps: basis.basisLbBps,
        basisElBps: basis.basisElBps,
        ofi: ctx.binanceFeature?.ofiScore ?? null,
        predFairE: evalRes?.predFairE ?? null,
        quoteBuyPx: evalRes?.buyQuote?.quotePrice ?? null,
        quoteSellPx: evalRes?.sellQuote?.quotePrice ?? null,
        buyEdgeBps: evalRes?.buyQuote?.expectedEdgeBps ?? null,
        sellEdgeBps: evalRes?.sellQuote?.expectedEdgeBps ?? null,
        bboClipUsd: bboPlan ? (bboPlan.ok ? bboPlan.clipUsd : null) : null,
        bboTop1Usd: bboPlan?.top1BboUsd ?? null,
        bboTop3Usd: bboPlan?.top3DepthUsd ?? null,
        bboThinSkipped: Boolean(evalRes?.buyBboClip?.skippedThinBook || evalRes?.sellBboClip?.skippedThinBook),
        hourlyFundingSlowBps: shield.slowFundingBps,
        hourlyFundingHedgeBps: shield.hedgeFundingBps,
        shieldActive,
        shieldSummary,
        postUnwindFrozen: Boolean(postFreeze?.frozen),
        reconcilePending,
        config: pCfg,
        adaptive,
        blocker,
      });
    }

    const growthFees = candidates
      .filter(c => c.slowVenue === 'entropy' && c.growthMode === 'enabled')
      .map(c => getSlowMarket('entropy', c.entropySymbol)?.takerFeeBps)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
    const refCatalogBps = growthFees.length ? [...growthFees].sort((a, b) => a - b)[Math.floor(growthFees.length / 2)]! : 0.9;
    const refBreakdown = entropyTier3MakerFee(refCatalogBps, snap)!;
    const hedgeFeeSample = candidates.find(c => c.lighterTakerFeeBps !== null)?.lighterTakerFeeBps ?? 0;

    const feeModel: MakerFeeModelView = {
      tier: 'T3',
      label: `Hyperliquid Maker 挂单（Entropy T3 返佣 ${(ENTROPY_T3_REBATE_RATE * 100).toFixed(0)}%，XYZ/HL 主盘按实扣零虚记返佣，以 HL userAddRate 为准）`,
      rebateRate: refBreakdown.rebateRate,
      source: refBreakdown.source,
      snapshotAt: snap?.at ?? null,
      userAddRate: snap?.userAddRate ?? null,
      grossFeeBps: refBreakdown.grossFeeBps,
      rebateBps: refBreakdown.rebateBps,
      netFeeBps: refBreakdown.netFeeBps,
      lighterTakerFeeBps: hedgeFeeSample,
    };

    if (!cachedViewStats || cachedViewStats.epoch !== dataEpoch || t - cachedViewStats.at >= VIEW_STATS_CACHE_MS) {
      const sampleOrders = store.makerOrdersRecent(t - MAKER_ORDERS_RETENTION_DAYS * 86_400_000, t, null, 2_000);
      cachedViewStats = {
        at: t,
        epoch: dataEpoch,
        markout: summarizeMarkouts(sampleOrders),
        slip: summarizeHedgeSlip(sampleOrders),
      };
    }

    const recentOrders = store.makerOrdersRecent(0, t, null, 80);
    const trades = store.makerTradesRecent(0, t, null, 100);
    const entStream = getSlowStream('entropy') as HyperliquidStream | null;
    const dbState = sim.dbStatus();
    const activeOrdersView: MakerOrderRecord[] = cfg.mode === 'live'
      ? [...liveOrdersByCloid.values()].map(o => ({ ...o.record }))
      : sim.activeOrders().map(({
          hedgeVenue: _hv, entropySymbol: _es, hedgeSide: _hs, placeEffectiveAt: _pe, cancelEffectiveAt: _ce,
          restingExchangeMs: _re, accumulatedFillableSz: _af, filledDuringCancelQty: _fc, fillSeq: _fs,
          hedgedQty: _hq, hedgedPxSum: _hp, hedgedSlipSum: _hsl, sharedSizeDecimals: _sd, minExecQty: _mq,
          seenSameSideAtPx: _ss, priceDecimalsE: _pd, reducePositionId: _rp, matchedTids: _mt, priorCancelExchangeMs: _pc,
          entropyGrossFeeBps: _eg, entropyRebateRate: _er, entropyNetFeeBps: _en, lighterTakerFeeBps: _lt,
          ...rec
        }) => rec);

    return {
      now: t,
      sessionId: rt.sessionId,
      mode: cfg.mode,
      config: cfg,
      halt: rt.halt,
      dbPaused: dbState.paused,
      dbError: dbState.error,
      retentionDays: { orders: MAKER_ORDERS_RETENTION_DAYS, trades: MAKER_TRADES_RETENTION_DAYS },
      todayNetUsd: rt.dayNetUsd,
      dailyLoss: dailyNetView(t, store.makerLiveClosedNet, (from, to) =>
        [...pendingTradeWrites.values()].filter(trade => trade.mode === 'live' && trade.closedAt >= from && trade.closedAt < to).length),
      todayGrossFeesUsd: rt.dayGrossFeesUsd,
      todayRebateUsd: rt.dayRebateUsd,
      todayNetBeforeRebateUsd: rt.dayNetBeforeRebateUsd,
      totals: {
        trades: rt.totalTrades,
        wins: rt.totalWins,
        winRate: rt.totalTrades > 0 ? rt.totalWins / rt.totalTrades : null,
        grossUsd: rt.totalGrossUsd,
        feesUsd: rt.totalFeesUsd,
        grossFeesUsd: rt.totalGrossFeesUsd,
        rebateUsd: rt.totalRebateUsd,
        netBeforeRebateUsd: rt.totalNetBeforeRebateUsd,
        netUsd: rt.totalNetUsd,
      },
      funnel: { ...rt.funnel },
      markoutSummary: cachedViewStats.markout,
      hedgeSlipDist: cachedViewStats.slip,
      feeModel,
      leadFeed: options.binanceFeed.status(),
      entropyMedianLagMs: entStream && 'medianLagMs' in entStream && typeof entStream.medianLagMs === 'function' ? entStream.medianLagMs() : null,
      positions: activePositions,
      activeOrders: activeOrdersView,
      recentOrders,
      trades,
      candidates,
      cooldownUntil: { ...rt.cooldownUntil },
      events: rt.events,
      venueNames: { ...VENUE_NAMES, binance: 'Binance 领先参考' },
      liveStatus: buildLiveStatusSummary(),
      shieldStatus: buildSettlementShieldStatus(t, cfg),
    };
  }

  function telemetryView(query?: { hours?: string | null; limit?: string | null; symbol?: string | null }): MakerTelemetryView {
    const t = now();
    const hours = parseIntBound(query?.hours, 0, MAKER_TELEMETRY_MAX_HOURS, MAKER_TELEMETRY_DEFAULT_HOURS);
    const limit = parseIntBound(query?.limit, 0, MAKER_TELEMETRY_MAX_LIMIT, MAKER_TELEMETRY_DEFAULT_LIMIT);
    const rawSym = query?.symbol?.trim() || null;
    const symbol = rawSym && parseMakerPairKey(rawSym) ? rawSym : null;
    const from = hours === 0
      ? Math.max(0, t - MAKER_TRADES_RETENTION_DAYS * 86_400_000)
      : Math.max(0, t - hours * 3_600_000);

    const windowOrders = store.makerOrdersRecent(from, t, symbol, MAKER_TELEMETRY_MAX_SCAN);
    const ordersTotal = store.makerOrdersCount(from, t, symbol);
    const trades = store.makerTradesRecent(from, t, symbol, Math.min(limit, MAKER_TELEMETRY_MAX_LIMIT));
    const pairSet = new Set<string>(store.makerTradePairs());
    for (const o of windowOrders) pairSet.add(o.pairKey);

    return {
      now: t,
      hours,
      from,
      to: t,
      retentionDays: MAKER_ORDERS_RETENTION_DAYS,
      symbol,
      earliestOrderAt: store.earliestMakerOrderAt(symbol),
      ordersShown: Math.min(limit, windowOrders.length),
      ordersTotal,
      availablePairs: [...pairSet].sort(),
      funnel: summarizeFunnelFromOrders(windowOrders),
      markoutSummary: summarizeMarkouts(windowOrders),
      hedgeSlipDist: summarizeHedgeSlip(windowOrders),
      orders: windowOrders.slice(0, limit),
      trades,
    };
  }

  function withDbAtomicity<T>(fn: () => T): T {
    const snap = sim.snapshot();
    const prevOrders = new Map(pendingOrderWrites);
    const prevTrades = new Map([...pendingTradeWrites].filter(([, trade]) => trade.mode !== 'live'));
    const prevMarkouts = new Map(pendingMarkoutPatches);
    const prevHedgePatches = new Map(pendingOrderHedgePatches);
    const outer = commandCommit;
    const current: { publish?: () => void } = {};
    commandCommit = current;
    try {
      const out = fn();
      if (current.publish) {
        if (outer) outer.publish = current.publish;
        else current.publish();
      }
      if (
        sim.dbStatus().paused
        && !unsavedHedgeEvidence
        && pendingOrderWrites.size === 0
        && pendingTradeWrites.size === 0
        && pendingMarkoutPatches.size === 0
        && pendingOrderHedgePatches.size === 0
      ) {
        sim.setDbProblem(null);
      }
      return out;
    } catch (error) {
      sim.restore(snap);
      pendingOrderWrites.clear();
      for (const [k, v] of prevOrders) pendingOrderWrites.set(k, v);
      clearPaperTradeWrites();
      for (const [k, v] of prevTrades) pendingTradeWrites.set(k, v);
      pendingMarkoutPatches.clear();
      for (const [k, v] of prevMarkouts) pendingMarkoutPatches.set(k, v);
      pendingOrderHedgePatches.clear();
      for (const [k, v] of prevHedgePatches) pendingOrderHedgePatches.set(k, v);
      cachedViewStats = null;
      dataEpoch++;
      logDbError('预测挂单写库事务失败，已回滚内存状态并暂停新挂单', error);
      throw error;
    } finally {
      commandCommit = outer;
    }
  }

  function updateConfig(body: unknown, command?: DexCommandWrite): MakerConfig {
    const t = now();
    const allowLive = isLiveExecutionAvailable() || sim.config().mode === 'live';
    const prevCfg = sim.config();
    let nextCfg = parseMakerConfig(body, prevCfg, { allowLive });
    if (nextCfg.mode !== prevCfg.mode) {
      if (prevCfg.mode === 'live' && hasLiveActiveState()) {
        throw new VarLighterError(409, 'live_busy', '实盘模式仍存在未平持仓、在途挂单或待核记录，清零核销前禁止切换回观察盘');
      }
      if (prevCfg.mode === 'observe' && (prevCfg.on || sim.activePositions().length > 0 || sim.pendingPairs().size > 0)) {
        throw new VarLighterError(409, 'paper_busy', '请先停止并清空观察盘在途状态后再切换至 M2 实盘模式');
      }
    }
    sim.assertConfigStopSession(body, nextCfg);
    withDbAtomicity(() => writeDexChange(
      command,
      String(t),
      () => store.writeLiveTransaction(() => {
        nextCfg = sim.updateConfig(body, { allowLive });
        store.setState(MAKER_CONFIG_KEY, nextCfg, t);
        persistRuntimeAndPositions(t);
      }),
    ));
    if (nextCfg.mode === 'live') {
      if (!nextCfg.on) {
        for (const ord of [...liveOrdersByCloid.values()]) {
          void cancelLiveOrder(ord, '策略总开关已关闭');
        }
      } else {
        for (const ord of [...liveOrdersByCloid.values()]) {
          if (ord.record.role !== 'close' && !nextCfg.pairs[ord.record.pairKey]?.enabled) {
            void cancelLiveOrder(ord, '配对已停用');
          }
        }
      }
    }
    cachedViewStats = null;
    rebuildCandidates();
    lastDepthTargetSig = depthTargetSignature();
    options.onConfigOrStateChanged();
    return nextCfg;
  }

  function stop(body: unknown, command?: DexCommandWrite): MakerConfig | Promise<MakerConfig> {
    const isEmergency = isRecord(body) && body.emergency === true;
    if (!isEmergency) {
      sim.assertStopSession(body);
    }
    const t = now();
    const prevSessionId = sim.sessionId();
    let nextCfg = sim.config();
    withDbAtomicity(() => writeDexChange(
      command,
      isEmergency ? `emergency:${prevSessionId}` : prevSessionId,
      () => store.writeLiveTransaction(() => {
        nextCfg = isEmergency ? sim.emergencyStop() : sim.stopWithSession(body);
        store.setState(MAKER_CONFIG_KEY, nextCfg, t);
        persistRuntimeAndPositions(t);
      }),
    ));
    const toCancel = [...liveOrdersByCloid.values()];
    const cancelReason = isEmergency ? '全局急停撤单' : '操作员手动停机撤单';
    const cancelJobs = toCancel.map(ord => cancelLiveOrder(ord, cancelReason));
    cachedViewStats = null;
    lastDepthTargetSig = depthTargetSignature();
    options.onConfigOrStateChanged();
    if (cancelJobs.length > 0) {
      return Promise.allSettled(cancelJobs).then(() => nextCfg);
    }
    return nextCfg;
  }

  function resetPaper(command?: DexCommandWrite): { ok: true; sessionId: string } {
    if (sim.config().mode === 'live' || hasLiveActiveState()) {
      throw new VarLighterError(409, 'live_busy', 'M2 实盘模式或存在未决实盘状态时禁止执行清空观察盘操作');
    }
    const t = now();
    let result = { sessionId: sim.sessionId() };
    withDbAtomicity(() => writeDexChange(
      command,
      'reset',
      () => store.writeLiveTransaction(() => {
        result = sim.resetPaper();
        pendingOrderWrites.clear();
        clearPaperTradeWrites();
        pendingMarkoutPatches.clear();
        pendingOrderHedgePatches.clear();
        store.resetMakerPaper(t, sim.runtime());
        store.setState(MAKER_SINCE_KEY, t, t);
      }),
    ));
    cachedViewStats = null;
    lastDepthTargetSig = depthTargetSignature();
    options.onConfigOrStateChanged();
    return { ok: true, sessionId: result.sessionId };
  }

  function knownOwnCloids(): Set<string> {
    const out = new Set<string>();
    for (const cloid of liveOrdersByCloid.keys()) out.add(cloid);
    for (const cloid of settledByCloid.keys()) out.add(cloid);
    for (const order of liveState.attentionOrders) out.add(order.cloid);
    for (const e of liveState.entryEvidence ?? []) if (e.pendingCost) out.add(e.pendingCost.cloid);
    return out;
  }

  function handleSlowVenueTradesInternal(venue: CanonicalMakerSlowVenue, marketId: number, trades: readonly MarketTrade[]): void {
    if (closed || !options.streamsRunning() || !trades.length) return;
    if (sim.config().mode === 'live') return;
    const spec = getSlowMarkets(venue).find(m => m.id === marketId);
    if (!spec) return;
    const t = now();
    const snap = feeSnapshot();
    sim.onEntropyTrades(
      `${venue}:${spec.symbol}`,
      trades,
      pairKey => {
        const entry = candidateByPair.get(pairKey);
        return entry ? contextOf(entry, t, snap) : undefined;
      },
      t,
    );
    flush(false);
    syncDepthTargetsIfChanged();
  }

  return {
    config: (): MakerConfig => sim.config(),
    positions: (): MakerPosition[] => (sim.config().mode === 'live' ? [...livePositionsByPair.values()] : sim.activePositions()),
    runtime: () => sim.runtime(),
    usedVenues(): Set<LiveVenue> {
      const used = new Set<LiveVenue>();
      for (const t of activeDepthTargetsList()) {
        if (t.slowVenue === 'entropy' || t.slowVenue === 'xyz') used.add(t.slowVenue);
        used.add(t.hedgeVenue);
      }
      if (browsed) {
        used.add('entropy');
        used.add('xyz');
        used.add('rh');
        used.add('lighter');
      }
      return used;
    },
    usedHlMain(): boolean {
      if (browsed && getSlowMarkets('hl').length > 0) return true;
      return activeDepthTargetsList().some(t => t.slowVenue === 'hl');
    },
    activeDepthTargets: activeDepthTargetsList,
    activeBinanceSymbols(): string[] {
      if (!candidateList.length) rebuildCandidates();
      const syms = new Set<string>();
      const addForPair = (pairKey: string) => {
        const entry = candidateByPair.get(pairKey);
        if (entry?.binanceMatch) syms.add(entry.binanceMatch.symbol);
      };
      for (const t of activeDepthTargetsList()) addForPair(t.pairKey);
      if (browsed) {
        for (const entry of candidateList) addForPair(entry.pairKey);
      }
      return [...syms];
    },
    activeEntropySymbols(): string[] {
      if (!candidateList.length) rebuildCandidates();
      const syms = new Set(
        activeDepthTargetsList()
          .filter(t => t.slowVenue === 'entropy')
          .map(t => t.entropySymbol),
      );
      if (browsed) {
        for (const entry of candidateList) {
          if (entry.slowVenue === 'entropy') syms.add(entry.entropySymbol);
        }
      }
      return [...syms];
    },
    activeSlowSymbols(venue?: CanonicalMakerSlowVenue): string[] {
      if (!candidateList.length) rebuildCandidates();
      const syms = new Set(
        activeDepthTargetsList()
          .filter(t => !venue || t.slowVenue === venue)
          .map(t => t.slowSymbol),
      );
      if (browsed) {
        for (const entry of candidateList) {
          if (!venue || entry.slowVenue === venue) syms.add(entry.entropySymbol);
        }
      }
      return [...syms];
    },
    feedWanted(): boolean {
      const cfg = sim.config();
      if (browsed) return true;
      if (sim.activePositions().length > 0 || sim.pendingPairs().size > 0 || hasLiveActiveState()) return true;
      return cfg.on && Object.values(cfg.pairs).some(p => p.enabled);
    },
    hasVenueMarket(venue: LiveVenue | 'hl', marketId: number): boolean {
      if (closed || !options.streamsRunning()) return false;
      if (venue === 'entropy') return true;
      return Boolean(candidatesByVenueMarket.get(`${venue}:${marketId}`)?.length);
    },
    rebuildCandidates,
    start(): void {
      ensureTimer();
    },
    onBinanceTick(binanceSymbol: string, top: TimedTopQuote, nowMs: number): void {
      if (closed || !options.streamsRunning()) return;
      sim.onBinanceQuote(binanceSymbol, top);
      const entries = candidatesByBinance.get(binanceSymbol);
      if (!entries?.length) return;
      stepActiveEntries(entries, nowMs, feeSnapshot());
      syncDepthTargetsIfChanged();
    },
    onVenueDepth(venue: LiveVenue | 'hl', marketId: number, depth: DepthSnapshot, medianLagMs: number | null): void {
      if (closed || !options.streamsRunning()) return;
      if ((venue === 'entropy' || venue === 'xyz' || venue === 'hl') && sim.config().mode === 'observe') {
        const slowV = normalizeMakerSlowVenue(venue);
        const spec = getSlowMarkets(slowV).find(m => m.id === marketId);
        if (spec) {
          sim.onEntropyDepth(`${slowV}:${spec.symbol}`, depth, medianLagMs);
        }
      }
      const entries = candidatesByVenueMarket.get(`${venue}:${marketId}`);
      if (!entries?.length) return;
      stepActiveEntries(entries, now(), feeSnapshot());
      syncDepthTargetsIfChanged();
    },
    onEntropyTrades(marketId: number, trades: readonly MarketTrade[]): void {
      handleSlowVenueTradesInternal('entropy', marketId, trades);
    },
    onSlowVenueTrades(venue: CanonicalMakerSlowVenue, marketId: number, trades: readonly MarketTrade[]): void {
      handleSlowVenueTradesInternal(venue, marketId, trades);
    },
    onHlOrderUpdate(event: HlOrderUpdateEvent): Promise<void> {
      return handleHlOrderUpdate(event);
    },
    onHlUserFill(event: HlUserFillEvent): Promise<void> {
      return handleHlUserFill(event);
    },
    onHlAdlFill(event: HlUserFillEvent): Promise<void> {
      return handleHlAdlFill(event);
    },
    onHlPrivateReconnected(info?: { reconnectCount?: number; disconnectedSince?: number | null; at?: number }): Promise<void> {
      return reconcileLive({ disconnectedSince: info?.disconnectedSince ?? null });
    },
    onCounterpartyAdlFill(event: {
      accountIndex?: number;
      id: string | number;
      hedgeVenue: MakerHedgeVenue;
      symbol: string;
      side: MakerSide;
      qty: number;
      price: number;
      at?: number;
    }): Promise<void> {
      return handleCounterpartyAdlFill(event);
    },
    reconcileLive,
    async closeLivePosition(
      pairKey: string,
      reason: 'stop' | 'stop_loss' | 'margin_guardian' | 'adl' | 'manual',
    ): Promise<{ ok: boolean; note: string }> {
      if (!candidateList.length) rebuildCandidates();
      const entry = candidateByPair.get(pairKey);
      const pos = livePositionsByPair.get(pairKey);
      if (!entry || !pos) return { ok: false, note: '未找到对应实盘持仓' };
      const t = now();
      return executeLiveTakerUnwind(entry, pos, contextOf(entry, t, feeSnapshot()), reason, t);
    },
    recordArchiveHandoff(pairKey: string, command?: DexCommandWrite) {
      const reason = manualArchiveReason(pairKey);
      if (!reason || pairActionLocks.has(pairKey) || unsavedHedgeEvidence || closed) {
        throw new VarLighterError(409, 'pair_busy', '旧归档状态已变化，请刷新后核对');
      }
      const prior = liveState.handoffAt?.[pairKey];
      const at = prior ?? now(), out = { ok: true, pairKey, isolated: true, at };
      withDbAtomicity(() => writeDexChange(command, command?.requestId ?? `maker/handoff:${pairKey}`, () => {
        if (prior) return;
        const manual = serializeLiveState();
        manual.handoffAt = { ...manual.handoffAt, [pairKey]: at };
        persistLiveSnapshot(at, { manual, audit: { pairKey, note: '已登记人工接管，保留隔离。' + reason } });
      }, out));
      options.onConfigOrStateChanged();
      return out;
    },
    async clearLiveAttention(pairKey: string, command?: DexCommandWrite): Promise<void> {
      return trackLiveTask((async () => {
        const reference = command?.requestId ?? `maker/clear-attention:${pairKey}`;
        const out = { ok: true, pairKey };
        if (!flushHedgeEvidence()) throw new VarLighterError(409, 'hedge_write_pending', unsavedHedgeReason);
        if (!candidateList.length) rebuildCandidates();
        const parsed = parseMakerPairKey(pairKey);
        const entry = candidateByPair.get(pairKey);
        const pos = livePositionsByPair.get(pairKey);
        const pairOrders = liveOrdersForPair(pairKey);
        const archived = liveState.attentionOrders.filter(o => o.record.pairKey === pairKey);
        const hasUnresolvedAdl = liveState.adlIncidents.some(inc => inc.pairKey === pairKey && inc.status !== 'done');
        const hasAnyLivePairState = Boolean(
          liveState.attentionByPair[pairKey]
          || pos
          || liveInFlightUnwinds[pairKey]
          || hasUnresolvedAdl
          || pairOrders.length > 0,
        );
        if (!hasAnyLivePairState) return writeDexChange(command, reference, () => {}, out);
        if (
          pairActionLocks.has(pairKey)
          || pairActionLocks.has(`unwind:${pairKey}`)
          || pairOrders.some(o => pairActionLocks.has(`cancel:${o.cloid}`) || hedgeLoopPromises.has(o.cloid))
          || liveState.adlIncidents.some(inc => inc.pairKey === pairKey && inc.status === 'reducing')
        ) {
          throw new VarLighterError(409, 'pair_busy', '该配对仍有挂撤单、快腿对冲或 ADL 减仓动作在途，请等待收口后再解除关注');
        }
        if (pos && !matchesEntryAccount(pos)) throw new VarLighterError(409, 'account_changed', '请在原建仓账户核实持仓归属');
        if (pos?.closingPending && !liveInFlightUnwinds[pairKey]) {
          throw new VarLighterError(409, 'missing_unwind_intent', '旧版强平缺少原号，请保留隔离并核查原账');
        }
        // 自动查单到限后，只允许本次明确的人工调用再查一次。不得在解除操作中发单。
        for (const ord of pairOrders) {
          if (!ord.inFlightHedge || (ord.inFlightHedge.autoQueries ?? 0) < MAX_ORIGINAL_IOC_QUERIES) continue;
          if (manualHedgeReads.has(ord.cloid)) throw new VarLighterError(409, 'pair_busy', '原号核验中');
          manualHedgeReads.add(ord.cloid);
          try { await resolveUnknownInFlightHedge(ord, true); }
          finally { manualHedgeReads.delete(ord.cloid); }
          if (ord.inFlightHedge) saveHedgeProgress(ord.record);
          throw new VarLighterError(409, 'inflight_hedge_unverified', '已按原号复查，请核清双腿后重新确认');
        }
        const isZeroFillPendingReconcile = (o: LiveManagedOrder): boolean =>
          o.record.status === 'pending_reconcile'
          && o.cumFilledQty <= QTY_EPS
          && o.hedgedQty <= QTY_EPS
          && o.inFlightHedge === null;
        if (pairOrders.some(o => o.pendingOpeningAdls?.length || o.fillCheckPending || o.unverifiedLegacyFill
          || o.inFlightHedge?.status === 'sending' || (!o.slowTerminal && !isZeroFillPendingReconcile(o)))) {
          throw new VarLighterError(409, 'order_still_active', '该配对仍有未终结慢腿挂单或在途快腿委托，请先撤单并核清终态后再解除关注');
        }
        const checkAt = now();
        for (const inc of liveState.adlIncidents) {
          if (inc.pairKey !== pairKey || inc.status === 'done') continue;
          const slowExpiry = ORDER_EXPIRY_MS[inc.slowVenue === 'hl' ? 'entropy' : inc.slowVenue];
          if (inc.pendingSlow && checkAt - inc.pendingSlow.sentAt < slowExpiry) {
            throw new VarLighterError(409, 'adl_slow_unexpired', 'ADL 慢腿原号仍在签名有效期内，请等待过期并核实双腿后再解除关注');
          }
          if (!inc.pendingHedge) continue;
          const expiry = options.live?.hedgeOrderExpiryMs?.(inc.hedgeVenue) ?? ORDER_EXPIRY_MS[inc.hedgeVenue];
          if (checkAt - inc.pendingHedge.sentAt < expiry) {
            throw new VarLighterError(409, 'adl_hedge_unexpired', 'ADL 快腿原号仍在签名有效期内，请等待过期并核实双腿后再解除关注');
          }
        }
        for (const ord of pairOrders) {
          const inflight = ord.inFlightHedge;
          if (inflight && (hasUnresolvedAdl || ord.manualSlowClosedQty)) {
            throw new VarLighterError(409, 'inflight_hedge_unverified', '委托与 ADL 并发，须先按快腿原号核清后再解除关注');
          }
          if (inflight?.status === 'unknown') {
            if (inflight.absenceBlocked || inflight.observedFilledQty) {
              throw new VarLighterError(409, 'inflight_hedge_unverified', `快腿原号 #${inflight.clientId} 已见反证，请按原号核清后再解除关注`);
            }
            const hedgeExpMs = options.live?.hedgeOrderExpiryMs?.(inflight.venue) ?? ORDER_EXPIRY_MS[inflight.venue];
            if (checkAt - inflight.sentAt < hedgeExpMs) {
              throw new VarLighterError(
                409,
                'inflight_hedge_unexpired',
                `快腿 ${inflight.venue} 未决委托尚未满场所签名有效期（${Math.ceil(hedgeExpMs / 1000)}s），请等待过期或原号终态确认后再解除关注`,
              );
            }
          }
        }
        const activeUnwind = liveInFlightUnwinds[pairKey];
        if (activeUnwind) {
          if (activeUnwind.slowStatus === 'sending' || activeUnwind.hedgeStatus === 'sending') {
            throw new VarLighterError(409, 'unwind_in_progress', '该配对紧急减仓委托仍在发送中，请稍候核实后再解除关注');
          }
          const slowExpKey = activeUnwind.slowVenue === 'hl' ? 'entropy' : activeUnwind.slowVenue;
          const slowExpMs = ORDER_EXPIRY_MS[slowExpKey];
          const hedgeExpMs = options.live?.hedgeOrderExpiryMs?.(activeUnwind.hedgeVenue) ?? ORDER_EXPIRY_MS[activeUnwind.hedgeVenue];
          if (
            (activeUnwind.slowStatus === 'unknown' && checkAt - activeUnwind.startedAt < slowExpMs)
            || (activeUnwind.hedgeStatus === 'unknown' && checkAt - (activeUnwind.pendingHedge?.sentAt ?? activeUnwind.startedAt) < hedgeExpMs)
          ) {
            throw new VarLighterError(409, 'unwind_unexpired', '该配对未决强平委托尚未满场所签名有效期，请等待过期或终态核清后再解除关注');
          }
        }

        const reductions = [...(activeUnwind ? [activeUnwind] : []),
          ...liveState.adlIncidents.filter(i => i.pairKey === pairKey && i.status !== 'done')];
        const pendingReduction = reductions.find(i => i.pendingSlow || i.pendingHedge);
        if (pendingReduction) {
          pairActionLocks.add(pairKey);
          try { await reconcileReduction(pendingReduction, true); } finally { pairActionLocks.delete(pairKey); }
          if (!flushHedgeEvidence()) throw new VarLighterError(409, 'hedge_write_pending', unsavedHedgeReason);
          if (!pendingReduction.pendingHedge && !pendingReduction.pendingSlow) {
            throw new VarLighterError(409, 'reduction_updated', '减险原号已核清并更新账目，请核实剩余实仓后重新确认');
          }
        }
        if (activeUnwind && (!activeUnwind.basis || !activeUnwind.slices)) {
          throw new VarLighterError(409, 'missing_unwind_intent', '旧版强平缺少完整原号和归属，请保留隔离并核查原账');
        }
        const handoff = pairOrders.find(requiresAdlHandoff);
        if (pairOrders.some(o => requiresCloseHandoff(o)
          && Math.abs(o.cumFilledQty - o.hedgedQty - (o.manualSlowClosedQty ?? 0)) > QTY_EPS)) {
          throw new VarLighterError(409, 'close_quantity_unresolved', '平仓原号待交接量尚未核清，请保留人工关注');
        }
        const reduction = reductions.find(i => i.basis);
        const proof = pos ? entryOf(pos) : liveState.entryEvidence?.find(e => e.pairKey === pairKey);
        for (const order of archived) checkArchivedZero(order);
        const binding = handoff ?? (!options.live?.hedgeAccountIndices ? null : reduction?.basis ? {
          hedgeVenue: reduction.hedgeVenue, slowVenue: reduction.slowVenue,
          slowAccountId: reduction.basis.slowAccountId, hedgeAccountId: reduction.basis.hedgeAccountId,
        } : pairOrders[0] ?? archived[0] ?? (parsed && proof?.hedgeAccountId ? {
          hedgeVenue: parsed.hedgeVenue, slowVenue: parsed.slowVenue,
          slowAccountId: proof.accountId, hedgeAccountId: proof.hedgeAccountId,
        } : null));
        if (!binding && options.live?.hedgeAccountIndices) {
          throw new VarLighterError(409, 'account_changed', '缺少双腿原账户与快腿分片归属，请对照原始快照、委托和成交记录，登记人工接管并保留隔离');
        }
        const boundIndices = binding ? closeAccountIndices(binding, pos) : null;
        const baselinePos = pos
          ? { ref: pos, id: pos.id, side: pos.side, qty: pos.qty, hedgedQty: pos.hedgedQty }
          : null;
        const baselineUnwind = activeUnwind
          ? {
              ref: activeUnwind,
              positionId: activeUnwind.positionId,
              startedAt: activeUnwind.startedAt,
              slowClientId: activeUnwind.slowClientId,
              slowStatus: activeUnwind.slowStatus,
              slowFilledQty: activeUnwind.slowFilledQty,
              hedgeStatus: activeUnwind.hedgeStatus,
              hedgedQty: activeUnwind.hedgedQty,
              hedgeClientIds: [...activeUnwind.hedgeClientIds],
              hedgeChanged: snapshotPendingHedge(activeUnwind.pendingHedge),
            }
          : null;
        const baselineOrders = new Map(
          pairOrders.map(o => [
            o.cloid,
            {
              ref: o,
              oid: o.oid,
              status: o.record.status,
              slowTerminal: o.slowTerminal,
              absentStreak: o.absentStreak,
              cumFilledQty: o.cumFilledQty,
              hedgedQty: o.hedgedQty,
              manualSlowClosedQty: o.manualSlowClosedQty,
              hedgeChanged: snapshotPendingHedge(o.inFlightHedge),
              inflightStatus: o.inFlightHedge?.status ?? null,
              inflightAbsentStreak: o.inFlightHedge?.absentStreak,
              inflightLastQueryAt: o.inFlightHedge?.lastQueryAt,
            },
          ]),
        );
        const baselineManualAdls = new Map(
          liveState.adlIncidents
            .filter(inc => inc.pairKey === pairKey && inc.status === 'manual_review')
            .map(inc => [inc.id, {
              ref: inc, attempts: inc.attempts, reducedQty: inc.reducedQty, remainingQty: inc.remainingQty,
              hedgeChanged: snapshotPendingHedge(inc.pendingHedge),
              slowChanged: snapshotPendingHedge(inc.pendingSlow),
            }]),
        );

        pairActionLocks.add(pairKey);
        try {
          const resolvedOidByCloid = new Map<string, number | null>();
          if (pairOrders.length > 0 || archived.length > 0) {
            if (!options.live?.hasSlowOpenOrder) {
              throw new VarLighterError(
                409,
                'slow_order_open_or_unverified',
                '缺少远端活跃挂单列表核验接口，无法确认零挂单以解除人工关注',
              );
            }
            for (const ord of [...pairOrders, ...archived]) {
              const reviewing = archived.includes(ord);
              if (!ord.slowTerminal || reviewing) {
                const slowTrader = options.live.getSlowTrader(ord.slowVenue);
                const slowSpec = getSlowMarket(ord.slowVenue, ord.slowSymbol);
                if (!slowTrader || !slowSpec) {
                  throw new VarLighterError(
                    409,
                    'order_still_active',
                    '缺少慢腿远端查单接口或市场规格，无法确认待核委托已零成交终结',
                  );
                }
                const venueOrder: VenueOrder = {
                  market: slowSpec,
                  side: ord.record.side,
                  qty: ord.record.qty,
                  limit: ord.record.quotePrice,
                  reduceOnly: ord.reduceOnly,
                  clientId: ord.clientId,
                  verifyIdentity: true,
                };
                const statusOut = await slowTrader.queryOrderStatus(venueOrder, () => liveSignalFor()).catch(error => ({
                  kind: 'unknown' as const,
                  reason: scrubHlPrivate(error instanceof Error ? error.message : String(error)),
                }));
                if (reviewing) checkArchivedZero(ord);
                if (statusOut.kind === 'unknown') {
                  if (reviewing && 'conflict' in statusOut && statusOut.conflict) {
                    holdArchivedOrder(ord, '核零后查单返回身份、数量或成交反证，请核实原号及历史逐笔');
                  }
                  throw new VarLighterError(
                    409,
                    'order_still_active',
                    `待核慢腿委托原号状态暂不可读（${statusOut.reason}），禁止解除人工关注`,
                  );
                }
                if (statusOut.kind === 'order') {
                  if (!matchesSlowStatus(ord, statusOut)) {
                    if (reviewing) holdArchivedOrder(ord, '核零后原单身份或数量冲突，请核实原号及历史逐笔');
                    throw new VarLighterError(409, 'order_still_active', '慢腿查单身份或数量与原委托冲突，禁止解除人工关注');
                  }
                  if (statusOut.working || statusOut.filledQty > (reviewing ? 0 : QTY_EPS)) {
                    if (reviewing && statusOut.filledQty > 0) holdArchivedOrder(ord, '核零后原单已见成交，请核对交易所逐笔与原账');
                    if (reviewing && statusOut.working) {
                      ord.absentStreak = 0;
                      ord.lastAbsentCheckAt = null;
                      saveHedgeProgress();
                    }
                    throw new VarLighterError(
                      409,
                      'order_still_active',
                      statusOut.working
                        ? '远端查单显示待核慢腿委托仍在簿，请先撤单并核清终态后再解除关注'
                        : `远端查单显示待核慢腿委托存在已成交量（${statusOut.filledQty}），请先完成原单对账入账后再解除关注`,
                    );
                  }
                  resolvedOidByCloid.set(ord.cloid, statusOut.oid ?? ord.oid);
                }
                if (statusOut.kind === 'absent' || reviewing) {
                  // statusOut.kind === 'absent'：必须同时满足 L039/L091/L093 零成交核销四要件
                  const expiryMs = options.live.absentClearExpiryMs ?? DEFAULT_ABSENT_CLEAR_EXPIRY_MS;
                  const ageOk = now() - ord.record.createdAt >= expiryMs;
                  // 原先按明确零成交终态归档的订单，查单可见期过后仍能逐次补齐查无证据。
                  if (reviewing && statusOut.kind === 'absent' && ord.absentStreak < 3
                    && (ord.lastAbsentCheckAt == null || now() - ord.lastAbsentCheckAt >= 1_000)) {
                    ord.absentStreak++;
                    ord.lastAbsentCheckAt = now();
                    if (!saveHedgeProgress()) throw new VarLighterError(409, 'hedge_write_pending', unsavedHedgeReason);
                  }
                  if ((statusOut.kind === 'absent' && !(ord.absentStreak >= 3)) || !ageOk || !options.live.fetchSlowFillsWindow) {
                    throw new VarLighterError(
                      409,
                      'order_still_active',
                      `待核慢腿委托原号查无尚未满足连续查无与最短观察期核销门槛（streak=${ord.absentStreak}），请等待对账满期后再解除关注`,
                    );
                  }
                  const fillsRes = await options.live.fetchSlowFillsWindow({
                    venue: ord.slowVenue,
                    startTime: Math.max(0, ord.record.createdAt - 5_000),
                    endTime: now() + 5_000,
                    knownOwnCloids: knownOwnCloids(),
                    signal: liveSignalFor(),
                  }).catch(() => null);
                  if (reviewing) checkArchivedZero(ord);
                  const observedId = resolvedOidByCloid.get(ord.cloid) ?? ord.oid;
                  const hasMatchedFill = fillsRes?.fills.some(
                    fill => (fill.cloid?.toLowerCase() === ord.cloid || (observedId !== null && fill.oid === observedId)) && fill.sz > 0,
                  );
                  if (reviewing && hasMatchedFill) holdArchivedOrder(ord, '核零归档后历史窗口检出原号成交，请核对逐笔及实仓');
                  if (!fillsRes || !fillsRes.complete || fillsRes.truncated || fillsRes.error) {
                    throw new VarLighterError(
                      409,
                      'order_still_active',
                      '慢腿历史成交窗口未完整读回（L093），无法证明待核委托零成交，禁止解除人工关注',
                    );
                  }
                  if (hasMatchedFill) {
                    throw new VarLighterError(
                      409,
                      'order_still_active',
                      '慢腿历史成交窗口检出该待核委托存在成交记录，请先等待原单对账入账后再解除关注',
                    );
                  }
                }
              }
              const effectiveOid = resolvedOidByCloid.has(ord.cloid) ? resolvedOidByCloid.get(ord.cloid)! : ord.oid;
              const stillOpen = await options.live.hasSlowOpenOrder(ord.slowVenue, ord.cloid, effectiveOid, liveSignalFor()).catch(() => null);
              if (reviewing) checkArchivedZero(ord);
              if (stillOpen !== false) {
                if (reviewing && stillOpen) {
                  ord.absentStreak = 0;
                  ord.lastAbsentCheckAt = null;
                  saveHedgeProgress();
                }
                throw new VarLighterError(
                  409,
                  'slow_order_open_or_unverified',
                  stillOpen === true
                    ? '远端活跃挂单列表仍见该配对慢腿委托在簿，禁止解除人工关注'
                    : '远端活跃挂单列表暂不可读，无法确认零挂单以解除人工关注',
                );
              }
            }
          }
          const slowVenue = entry?.slowVenue ?? pos?.slowVenue ?? parsed?.slowVenue ?? 'entropy';
          const slowSymbol = entry?.entropySymbol ?? pos?.entropySymbol ?? parsed?.slowSymbol ?? '';
          const hedgeVenue = entry?.hedgeVenue ?? pos?.hedgeVenue ?? parsed?.hedgeVenue ?? 'lighter';
          const hedgeSymbol = entry?.hedgeSymbol ?? parsed?.hedgeSymbol ?? pos?.symbol ?? '';
          if (!options.live?.readSlowPosition || !options.live?.readHedgePosition || !slowSymbol || !hedgeSymbol) {
            throw new VarLighterError(409, 'position_unreadable', '缺少双腿实仓读取接口，无法核验敞口以解除人工关注');
          }
          const readingPositionsAt = now();
          const [slowRead, hedgeRead, shardRead] = await Promise.all([
            options.live.readSlowPosition(slowVenue, slowSymbol, liveSignalFor()).catch(() => null),
            options.live.readHedgePosition(hedgeVenue, hedgeSymbol, liveSignalFor()).catch(() => null),
            boundIndices && boundIndices.length > 1
              ? options.live.readHedgeShardPositions?.(hedgeVenue, hedgeSymbol, liveSignalFor()).catch(() => null) : null,
          ]);
          if (!slowRead || !hedgeRead || !Number.isFinite(slowRead.qty) || !Number.isFinite(hedgeRead.qty)) {
            throw new VarLighterError(409, 'position_unreadable', '双腿最新实盘持仓暂不可读，无法确认敞口已归零或配平');
          }

          const stillArchived = liveState.attentionOrders.filter(o => o.record.pairKey === pairKey);
          if (stillArchived.length !== archived.length || archived.some(o => !stillArchived.includes(o))) {
            throw new VarLighterError(409, 'pair_busy', '核验期间归档原单已变化，请重新确认');
          }
          for (const order of archived) {
            checkArchivedZero(order);
            const at = now(), tolerance = options.live.actionTimeoutMs ?? DEFAULT_LIVE_ACTION_TIMEOUT_MS;
            if (closed || ![slowRead.at, hedgeRead.at].every(t => Number.isFinite(t) && Math.abs(at - t) <= tolerance
              && t >= order.record.doneAt!) || at - readingPositionsAt > tolerance
              || Math.abs(slowRead.qty - order.preOrderSlowPosQty!) > QTY_EPS) {
              throw new VarLighterError(409, 'position_mismatch', '核零后须重新读取双腿最新实仓，且慢腿须与发单前持仓一致');
            }
          }

          const curPos = livePositionsByPair.get(pairKey);
          const curOrders = liveOrdersForPair(pairKey);
          const curUnwind = liveInFlightUnwinds[pairKey];
          const unwindChanged = baselineUnwind === null
            ? curUnwind !== undefined
            : (
                curUnwind !== baselineUnwind.ref
                || curUnwind.positionId !== baselineUnwind.positionId
                || curUnwind.startedAt !== baselineUnwind.startedAt
                || curUnwind.slowClientId !== baselineUnwind.slowClientId
                || curUnwind.slowStatus !== baselineUnwind.slowStatus
                || Math.abs(curUnwind.slowFilledQty - baselineUnwind.slowFilledQty) > QTY_EPS
                || curUnwind.hedgeStatus !== baselineUnwind.hedgeStatus
                || Math.abs(curUnwind.hedgedQty - baselineUnwind.hedgedQty) > QTY_EPS
                || curUnwind.hedgeClientIds.length !== baselineUnwind.hedgeClientIds.length
                || curUnwind.hedgeClientIds.some((id, i) => id !== baselineUnwind.hedgeClientIds[i])
                || baselineUnwind.hedgeChanged(curUnwind.pendingHedge)
              );
          const ordersChanged = curOrders.length !== baselineOrders.size || curOrders.some(o => {
            const b = baselineOrders.get(o.cloid);
            return (
              !b
              || b.ref !== o
              || b.oid !== o.oid
              || o.record.status !== b.status
              || o.slowTerminal !== b.slowTerminal
              || o.absentStreak !== b.absentStreak
              || (!o.slowTerminal && !isZeroFillPendingReconcile(o))
              || o.inFlightHedge?.status === 'sending'
              || Math.abs(o.cumFilledQty - b.cumFilledQty) > QTY_EPS
              || Math.abs(o.hedgedQty - b.hedgedQty) > QTY_EPS
              || o.manualSlowClosedQty !== b.manualSlowClosedQty
              || o.fillCheckPending || Boolean(o.pendingOpeningAdls?.length)
              || b.hedgeChanged(o.inFlightHedge)
              || (o.inFlightHedge?.status ?? null) !== b.inflightStatus
              || o.inFlightHedge?.absentStreak !== b.inflightAbsentStreak
              || o.inFlightHedge?.lastQueryAt !== b.inflightLastQueryAt
              || o.inFlightHedge?.absenceBlocked || o.inFlightHedge?.observedFilledQty
            );
          });
          const posChanged = baselinePos === null
            ? curPos !== undefined
            : (
                !curPos
                || curPos !== baselinePos.ref
                || curPos.id !== baselinePos.id
                || curPos.side !== baselinePos.side
                || Math.abs(curPos.qty - baselinePos.qty) > QTY_EPS
                || Math.abs((curPos.hedgedQty ?? curPos.qty) - (baselinePos.hedgedQty ?? baselinePos.qty)) > QTY_EPS
              );
          const curAdls = liveState.adlIncidents.filter(inc => inc.pairKey === pairKey && inc.status !== 'done');
          const adlChanged = curAdls.length !== baselineManualAdls.size || curAdls.some(inc => {
            const baseline = baselineManualAdls.get(inc.id);
            return inc.status !== 'manual_review' || !baseline || inc !== baseline.ref
              || inc.attempts !== baseline.attempts || inc.reducedQty !== baseline.reducedQty
              || inc.remainingQty !== baseline.remainingQty || baseline.hedgeChanged(inc.pendingHedge)
              || baseline.slowChanged(inc.pendingSlow);
          });
          if (
            pairActionLocks.has(`unwind:${pairKey}`)
            || unsavedHedgeEvidence
            || curOrders.some(o => pairActionLocks.has(`cancel:${o.cloid}`) || hedgeLoopPromises.has(o.cloid))
            || unwindChanged
            || ordersChanged
            || posChanged
            || adlChanged
          ) {
            throw new VarLighterError(
              409,
              'pair_busy',
              '远端核验期间该配对实盘委托、成交、强平或 ADL 状态发生变化，请等待收口后重新核实解除关注',
            );
          }

          // 核实已成交实仓时不能套用新单的共同步长，半个粗步长也可能是真实残腿。
          const pairSlowSigned = slowRead.qty - ownedSignedSlowQty(slowVenue, slowSymbol, pairKey);
          const pairHedgeSigned = hedgeRead.qty - ownedSignedHedgeQty(hedgeVenue, hedgeSymbol, pairKey);
          const flat = Math.abs(pairSlowSigned) <= QTY_EPS && Math.abs(pairHedgeSigned) <= QTY_EPS;
          let verifiedShards: Record<string, number> | undefined;
          if (binding && boundIndices) {
            if (closeAccountIndices(binding, curPos).join() !== boundIndices.join() || Math.abs(pairHedgeSigned - hedgeRead.qty) > QTY_EPS) {
              throw new VarLighterError(409, 'account_changed', '核验期间绑定账户发生变化或分片归属不明，请保留人工关注');
            }
            verifiedShards = verifyCloseShards(boundIndices, shardRead, hedgeRead.qty, QTY_EPS);
            if (curPos && !matchesEntryAccount(curPos)) throw new VarLighterError(409, 'account_changed', '核验期间建仓账户已变化');
            if (!handoff && boundIndices.length > 1 && Object.entries(verifiedShards).some(
              ([i, qty]) => qty > (curPos?.hedgeShardQtys?.[i] ?? 0) + QTY_EPS)) {
              throw new VarLighterError(409, 'hedge_shard_unverified', '快腿实仓超过已证实的分片归属，请保留人工关注');
            }
          }
          if (!Number.isFinite(pairSlowSigned + pairHedgeSigned)
            || Math.abs(pairSlowSigned + pairHedgeSigned) > QTY_EPS
            || (!flat && Math.min(Math.abs(pairSlowSigned), Math.abs(pairHedgeSigned)) <= QTY_EPS)) {
            throw new VarLighterError(
              409,
              'unhedged_position',
              `双腿实盘持仓尚未配平或归零（慢腿 ${slowVenue}:${slowSymbol}=${pairSlowSigned}，快腿 ${hedgeVenue}:${hedgeSymbol}=${pairHedgeSigned}），请先平齐残腿后再解除关注`,
            );
          }
          if (!flat) {
            if (!curPos || (curPos.side === 'buy' ? 1 : -1) * pairSlowSigned < -QTY_EPS) {
              throw new VarLighterError(
                409,
                'unhedged_position',
                `双腿实盘仍存在未纳管或反向持仓（慢腿 ${pairSlowSigned}，快腿 ${pairHedgeSigned}），请先归零后再解除关注`,
              );
            }
          }

          if (pairOrders.some(o => o.inFlightHedge) || reductions.some(r => r.pendingSlow || r.pendingHedge)
            || activeUnwind?.slowStatus === 'unknown' || activeUnwind?.hedgeStatus === 'unknown') {
            throw new VarLighterError(409, 'inflight_hedge_unverified', '未决委托须核清原号终态，不能仅按合计仓位解除');
          }
          if (reductions.some(i => i.basis && (accountIdOf(i.slowVenue) !== i.basis.slowAccountId
            || accountIdOf(i.hedgeVenue) !== i.basis.hedgeAccountId))) {
            throw new VarLighterError(409, 'account_changed', '减险账户已变化，请按原账户核实');
          }
          if (!flat && curPos && Math.abs(pairSlowSigned) > Math.min(curPos.qty, curPos.hedgedQty ?? curPos.qty) + QTY_EPS) {
            throw new VarLighterError(409, 'unhedged_position', '实仓超过原号已证实的数量，禁止增加归属');
          }
          const clearAt = now();
          // 这次人工授权仅适用于上述现场。候选结果只提交一次，写入失败不进入后台补写。
          const manual = serializeLiveState();
          delete manual.attentionByPair[pairKey];
          if (manual.handoffAt) delete manual.handoffAt[pairKey];
          manual.attentionOrders = manual.attentionOrders.filter(o => o.record.pairKey !== pairKey);
          if (manual.inFlightUnwinds) {
            delete manual.inFlightUnwinds[pairKey];
            if (!Object.keys(manual.inFlightUnwinds).length) delete manual.inFlightUnwinds;
          }
          for (const inc of manual.adlIncidents) {
            if (inc.pairKey === pairKey && inc.status === 'manual_review' && baselineManualAdls.has(inc.id)) {
              inc.status = 'done';
              inc.note = `${inc.note}（已人工确认双腿配平结清）`;
            }
          }
          const aligned = manual.positions.find(p => p.pairKey === pairKey);
          if (flat) {
            manual.entryEvidence = manual.entryEvidence?.filter(e => e.pairKey !== pairKey);
            manual.positions = manual.positions.filter(p => p.pairKey !== pairKey);
          } else if (aligned) {
            const alignedQty = Math.abs(pairSlowSigned);
            const prevQty = aligned.qty > QTY_EPS ? aligned.qty : alignedQty;
            const scale = prevQty > QTY_EPS ? alignedQty / prevQty : 1;
            aligned.qty = alignedQty;
            aligned.hedgedQty = alignedQty;
            aligned.notionalUsd = alignedQty * aligned.entryPriceE;
            if (Math.abs(scale - 1) > 1e-6 && aligned.qty > QTY_EPS) {
              aligned.entryGrossFeeUsd *= scale;
              aligned.entryRebateUsd *= scale;
              aligned.entryNetFeeUsd *= scale;
            }
            if (verifiedShards) aligned.hedgeShardQtys = verifiedShards;
            else delete aligned.hedgeShardQtys;
            aligned.attentionReason = null;
            aligned.hedgePending = false;
            aligned.closingPending = false;
          }
          const settledRecords: MakerOrderRecord[] = [];
          for (const ord of manual.orders) {
            if (ord.record.pairKey !== pairKey) continue;
            const resolvedOid = resolvedOidByCloid.get(ord.cloid);
            if (resolvedOid !== undefined && resolvedOid !== null && ord.oid === null) {
              ord.oid = resolvedOid;
            }
            if (!ord.slowTerminal) {
              ord.slowTerminal = true;
              ord.reconcileNote = '人工核实双腿实仓配平 + 远端确认零成交终态，安全归档';
              ord.record.note = ord.reconcileNote;
            }
            ord.inFlightHedge = null;
            ord.hedgeRetries = 0;
            ord.record.hedgedQty = ord.hedgedQty;
            settledRecords.push(ord.record);
          }
          withDbAtomicity(() => writeDexChange(command, reference, () => persistLiveSnapshot(clearAt, {
            orders: settledRecords, manual,
            audit: { pairKey, note: `人工复核已解除关注，核零归档原单 ${archived.map(o => o.record.id).join('、') || '无'}` },
          }), out));
          delete liveState.attentionByPair[pairKey];
          delete liveInFlightUnwinds[pairKey];
          for (const inc of manual.adlIncidents) {
            const previous = baselineManualAdls.get(inc.id);
            if (previous && inc.pairKey === pairKey) {
              previous.ref.status = inc.status;
              previous.ref.note = inc.note;
            }
          }
          if (flat) liveState.entryEvidence = manual.entryEvidence;
          if (curPos && flat) {
            livePositionsByPair.delete(pairKey);
            liveEmergencyRetries.delete(curPos.id);
          } else if (curPos && aligned) {
            Object.assign(curPos, aligned);
            if (!aligned.hedgeShardQtys) delete curPos.hedgeShardQtys;
          }
          options.onConfigOrStateChanged();
        } finally {
          pairActionLocks.delete(pairKey);
        }
      })());
    },
    overviewSummary() {
      const cfg = sim.config();
      const rt = sim.runtime();
      const db = sim.dbStatus();
      const isLive = cfg.mode === 'live' || hasLiveActiveState();
      const pendingReconcileCount = [...liveOrdersByCloid.values()].filter(
        o => o.record.status === 'pending_reconcile' || o.inFlightHedge?.status === 'unknown',
      ).length;
      const adlUnresolvedCount = liveState.adlIncidents.filter(a => a.status !== 'done').length;
      const attentionPairSet = new Set<string>([
        ...Object.keys(liveState.attentionByPair),
        ...Object.keys(liveInFlightUnwinds),
      ]);
      const positions = isLive
        ? [...livePositionsByPair.values()].map(p => {
            const parsed = parseMakerPairKey(p.pairKey);
            const slowVenue = p.slowVenue ?? parsed?.slowVenue ?? 'entropy';
            const hedgeSymbol = parsed?.hedgeSymbol ?? p.symbol;
            const hedgedQty = typeof p.hedgedQty === 'number' ? p.hedgedQty : p.qty;
            return {
              id: p.id,
              pairKey: p.pairKey,
              symbol: p.symbol,
              side: p.side,
              slowVenue,
              slowSymbol: p.entropySymbol,
              hedgeVenue: p.hedgeVenue,
              hedgeSymbol,
              qty: p.qty,
              hedgedQty,
              entryPriceE: p.entryPriceE,
              entryPriceL: p.entryPriceL,
              notionalUsd: p.notionalUsd,
              attention: Boolean(p.attentionReason || attentionPairSet.has(p.pairKey)),
            };
          })
        : [];
      return {
        mode: cfg.mode,
        on: cfg.on,
        liveActive: isLive && (cfg.on || hasLiveActiveState()),
        halt: isLive ? rt.halt : null,
        dbPaused: isLive ? db.paused : false,
        activeOrderCount: isLive ? liveOrdersByCloid.size : 0,
        pendingReconcileCount,
        attentionCount: attentionPairSet.size,
        adlUnresolvedCount,
        positionCount: positions.length,
        positions,
      };
    },
    liveAlerts(): Array<{ key: string; text: string }> {
      const cfg = sim.config();
      if (cfg.mode !== 'live' && !hasLiveActiveState()) return [];
      const out: Array<{ key: string; text: string }> = [];
      for (const pos of livePositionsByPair.values()) {
        if (!matchesEntryAccount(pos) || !hasOwnedShards(pos)) out.push({
          key: 'maker-ownership:' + pos.pairKey, text: '【DEX M2 归属待核】' + pos.pairKey + ' 建仓账户或分片凭据不完整，请按原号人工核对。',
        });
      }
      if (liveState.reconnectSince !== undefined && reconnectFailures > reconnectDelays.length) {
        out.push({ key: 'maker-reconnect-incomplete', text: '【DEX M2 断线成交回补未完成】已保留最早断点，请检查私有流和历史接口并核对原单与持仓。' });
      }
      const rt = sim.runtime();
      const db = sim.dbStatus();
      if (rt.halt) {
        out.push({ key: `maker-halt:${rt.halt}`, text: `【DEX M2 预测挂单已熔断】${rt.halt}` });
      }
      if (db.paused) {
        out.push({ key: 'maker-db-paused', text: `【DEX M2 预测挂单写库异常】已暂停新发单：${db.error ?? '数据库写失败'}` });
      }
      for (const [pk, reason] of Object.entries(liveState.attentionByPair)) {
        out.push({ key: `maker-attn:${pk}`, text: `【DEX M2 预测挂单需人工核对】${pk}：${reason}` });
      }
      for (const inc of liveState.adlIncidents) {
        if (inc.status === 'done') continue;
        out.push({ key: `maker-adl:${inc.id}:${inc.status}`, text: `【DEX M2 预测挂单 ADL 减险】${inc.pairKey}（${inc.status}）：${inc.note}` });
      }
      const nowMs = now();
      for (const ord of liveOrdersByCloid.values()) {
        if (ord.record.status === 'pending_reconcile' && nowMs - ord.record.createdAt >= 60_000) {
          out.push({
            key: `maker-reconcile:${ord.cloid}`,
            text: `【DEX M2 预测挂单原号待核超 60s】${ord.record.pairKey} (${ord.cloid})：${ord.reconcileNote ?? '等待原号复查'}`,
          });
        }
      }
      return out;
    },
    liveOccupancy,
    guardianTargets,
    knownOwnCloids,
    settledOwnHlOrders: (): ReadonlyMap<string, SettledOwnHlOrder> => settledByCloid,
    async waitLiveIdle(): Promise<void> {
      while (liveTasks.size > 0) {
        await Promise.allSettled([...liveTasks]);
      }
    },
    tick,
    flush,
    view,
    telemetryView,
    updateConfig,
    stop,
    resetPaper,
    close(): void {
      closed = true;
      shutdownController.abort();
      if (timerHandle !== null) {
        clearInterval(timerHandle);
        timerHandle = null;
      }
      flush(true);
    },
  };
}
