// OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利冻结契约（类型、实查合约参数、clOrdId 规范与引擎接口）。
// 严禁在此文件引入任何外部模块运行期依赖，确保架构分层与并行 Worker 契约完全一致。
import type { AccountBinding } from '../../contracts.ts';
import type { FetchLike } from '../../live/http.ts';
import type { LiveCredentials } from '../../live/values.ts';
import type { TradeRequestRejectionCode } from '../../trade-request.ts';

export const OKX_KORU_DB_FILE = 'exdiv-okx-koru.sqlite';
export const OKX_KORU_SCHEMA_VERSION = 2;
export const EXDIV_OKX_ACCOUNT_FILE = 'exdiv-okx-account.json';

/** 单账户 EWY 默认持仓硬帽（股）：预留 15 股给收盘 1:3 补多缓冲，锁死 OKX 第 2 档 40× 甜点档（<=950 股）。 */
export const OKX_EWY_DEFAULT_MAX_SHARES = 935;
/** OKX EWY-USDT-SWAP 第 2 档 40× 上限红线（超过 950 股掉入 20× 档）。 */
export const OKX_EWY_TIER2_CROSSOVER_SHARES = 950;
/** 单账户 KORU 空单默认上限（股）：OKX 第 1 档 20× 红线。 */
export const OKX_KORU_DEFAULT_MAX_SHARES = 50_000;
/** 凭据池专户上限（不含平台复用槽位 native/oil）。 */
export const MAX_POOL_DEDICATED_ACCOUNTS = 16;

export const OKX_EWY_INST_ID = 'EWY-USDT-SWAP' as const;
export const OKX_KORU_INST_ID = 'KORU-USDT-SWAP' as const;
export const OKX_EWY_SYMBOL = 'EWYUSDT' as const;
export const OKX_KORU_SYMBOL = 'KORUUSDT' as const;
export const OKX_EWY_ULY = 'EWY-USDT' as const;
export const OKX_KORU_ULY = 'KORU-USDT' as const;
export const OKX_KORU_EX_DATE = '2026-12-29' as const;

export type OkxKoruInstId = typeof OKX_EWY_INST_ID | typeof OKX_KORU_INST_ID;
export type OkxKoruSymbol = typeof OKX_EWY_SYMBOL | typeof OKX_KORU_SYMBOL;

/** 已实查核实的 OKX 合约基准参数（用于校验实盘目录及对齐离线替身单测）。 */
export interface OkxVerifiedContractSpec {
  readonly instId: OkxKoruInstId;
  readonly symbol: OkxKoruSymbol;
  readonly uly: string;
  readonly ctVal: string;
  readonly ctMult: string;
  readonly lotSz: string;
  readonly minSz: string;
  readonly tickSz: string;
  readonly lever: string;
  readonly maxMktSz: string;
  readonly maxLmtAmt: string;
  readonly groupId: string;
  readonly instCategory: string;
  readonly fundingIntervalHours?: number;
  readonly fundingCapPct?: number;
}

export const OKX_KORU_VERIFIED_SPECS: Readonly<Record<OkxKoruInstId, OkxVerifiedContractSpec>> = {
  [OKX_EWY_INST_ID]: {
    instId: OKX_EWY_INST_ID,
    symbol: OKX_EWY_SYMBOL,
    uly: OKX_EWY_ULY,
    ctVal: '1',
    ctMult: '1',
    lotSz: '0.01',
    minSz: '0.01',
    tickSz: '0.01',
    lever: '50',
    maxMktSz: '1400',
    maxLmtAmt: '20000000',
    groupId: '4',
    instCategory: '3',
  },
  [OKX_KORU_INST_ID]: {
    instId: OKX_KORU_INST_ID,
    symbol: OKX_KORU_SYMBOL,
    uly: OKX_KORU_ULY,
    ctVal: '1',
    ctMult: '1',
    lotSz: '0.01',
    minSz: '0.01',
    tickSz: '0.001',
    lever: '20',
    maxMktSz: '47000',
    maxLmtAmt: '20000000',
    groupId: '4',
    instCategory: '3',
    fundingIntervalHours: 8,
    fundingCapPct: 1,
  },
};

export const OKX_GROUP4_DEFAULT_MAKER_FEE_BP = 2;
export const OKX_GROUP4_DEFAULT_TAKER_FEE_BP = 5;

export type OkxKoruAccountSource = 'dedicated' | 'native' | 'oil';
export type OkxKoruPoolAccountKind = OkxKoruAccountSource;
export type OkxPosMode = 'one-way' | 'hedge';

export type OkxKoruPoolFaultPolicy = 'pause_all' | 'isolate_faulty';
export type OkxKoruPoolAccountStatus =
  | 'active_token'
  | 'healthy'
  | 'capped'
  | 'attention'
  | 'disabled'
  | 'unavailable';
export type OkxKoruTierStatus = 'sweet_40x' | 'buffer_zone' | 'crossed_20x';

export type OkxKoruOrderRole = 'mo' | 'ho' | 'mc' | 'hc' | 'rb' | 'rh' | 'rr';

/** 确定性 25 位 OKX clOrdId 格式：ek1<jobHex14><role2><seq4><attempt2>（纯小写字母数字 <= 32）。 */
export const OKX_KORU_CL_ORD_ID_RE = /^(ek1)([0-9a-f]{14})(mo|ho|mc|hc|rb|rh|rr)(\d{4})(\d{2})$/;

export function isOkxKoruClOrdId(value: unknown): value is string {
  return typeof value === 'string' && OKX_KORU_CL_ORD_ID_RE.test(value);
}

export function formatOkxKoruClOrdId(
  jobHex14: string,
  role: OkxKoruOrderRole,
  seq: number,
  attempt: number,
): string {
  if (!/^[0-9a-f]{14}$/.test(jobHex14)) {
    throw new Error('jobHex14 须为 14 位小写十六进制');
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > 9999) {
    throw new Error('seq 须为 0–9999 的整数');
  }
  if (!Number.isInteger(attempt) || attempt < 0 || attempt > 99) {
    throw new Error('attempt 须为 0–99 的整数');
  }
  return `ek1${jobHex14}${role}${String(seq).padStart(4, '0')}${String(attempt).padStart(2, '0')}`;
}

export interface OkxKoruConfig {
  revision: number;
  accountSource: OkxKoruAccountSource;
  /** groupId=4 默认 Maker 2 bp / Taker 5 bp，支持按实际 VIP 费率调整。 */
  makerFeeBp: number;
  takerFeeBp: number;
  defaultTotalNotionalUsd: number;
  defaultSliceEwyNotionalUsd: number;
  maxTotalNotionalUsd: number;
  slippageBp: number;
  maxQuoteAgeMs: number;
  maxPairSkewMs: number;
  maxChaseTicks: number;
  maxRepostsPerSlice: number;
  makerOrderTimeoutMs: number;
  sliceIntervalSec: number;
  /** 美股收盘前 EWY 单腿自动调仓（默认关闭）。 */
  autoRebalanceEnabled: boolean;
  rebalanceWindowStartBeforeCloseMin: number;
  rebalanceWindowEndBeforeCloseMin: number;
  rebalanceMinDriftPct: number;
  rebalanceMinDeltaUsd: number;
  rebalanceForceDeltaUsd: number;
  rebalanceMaxOrderNotionalUsd: number;
  rebalanceMaxSlicesPerRound: number;
  rebalanceMaxEwyNotionalUsd: number;
  rebalanceMaxEwyMultiplierOfBase: number;
  rebalanceMinAvailableMarginUsd: number;
  rebalancePauseAddAboveDiscountRealizedPct: number;
  rebalancePauseAddAboveDailyFundingBp: number;
  rebalanceMismatchTolerancePct: number;
  /** 多账户池故障隔离策略：pause_all（默认保守，任一号异常暂停全池）或 isolate_faulty（隔离故障号余号续跑）。 */
  poolFaultPolicy: OkxKoruPoolFaultPolicy;
  /** 池级默认单账户 EWY 股数硬帽（默认 935 股，锁死 40× 甜点档并预留 15 股收盘调仓缓冲）。 */
  defaultMaxEwySharesPerAccount: number;
  /** 池级默认单账户 KORU 空单硬帽（默认 50,000 股，锁死 20× 第 1 档）。 */
  defaultMaxKoruSharesPerAccount: number;
  /** 收盘补多调仓触碰 950 股跨档线时是否硬顶拦截（true 硬顶拦截告警；false 允许手动显式勾选确认跨档，自动调仓仍绝不静默跨档）。 */
  rebalanceBlockAboveTierLine: boolean;
  /** 单账户轮转开仓最低可用保证金门控（USDT，0 表示仅按批次估算保证金核验）。 */
  minAccountAvailMarginUsd: number;
  /** 单账户保证金率告警阈值（OKX mgnRatio 低于此值标 attention 并告警，0 表示不启用静态线）。 */
  minMarginRatioAlarm: number;
  /** 可选批间进场综合贴水门控上限（bp，超过则暂停续批等待，null 不启用）。 */
  maxEntryBasisKoruBp: number | null;
  /** 可选批间日化净资金费门控上限（bp，超过则暂停续批等待，null 不启用）。 */
  maxDailyFundingKoruBp: number | null;
  updatedAt: number;
}

export interface OkxKoruAccountSourceInfo {
  available: boolean;
  configured: boolean;
  crossOnlyOk: boolean;
  uidMasked: string | null;
  apiKeyMasked: string | null;
  accountMode: 'cross' | 'isolated' | null;
  savedAt: string | null;
  error: string | null;
}

export interface OkxKoruBalanceSummary {
  equityUsd: string | null;
  availUsdt: string | null;
  imUsd?: string | null;
  mmUsd?: string | null;
  mgnRatio?: string | null;
  marginBufferPct?: number | null;
  ewyLeverage: string | null;
  koruLeverage: string | null;
  fetchedAt: number;
}

export interface OkxKoruAccountView {
  activeSource: OkxKoruAccountSource;
  ready: boolean;
  uidMasked: string | null;
  apiKeyMasked: string | null;
  posMode: OkxPosMode | null;
  accountMode: 'cross' | 'isolated' | null;
  error: string | null;
  readOnlyAssetNote: string;
  sources: {
    dedicated: OkxKoruAccountSourceInfo;
    native: OkxKoruAccountSourceInfo;
    oil: OkxKoruAccountSourceInfo;
  };
  balance: OkxKoruBalanceSummary | null;
}

export interface OkxBookLevel {
  price: string;
  size: string;
}

export interface OkxInstrumentSpec {
  instId: OkxKoruInstId;
  uly: string;
  ctVal: string;
  ctMult: string;
  contractSize: string;
  lotSz: string;
  minSz: string;
  tickSz: string;
  lever: string;
  maxMktSz: string;
  maxLmtSz: string | null;
  maxLmtAmt: string;
  groupId: string | null;
  instCategory: string | null;
  state: string;
  fetchedAt: number;
}

export interface OkxKoruLegQuote {
  instId: OkxKoruInstId;
  uly: string;
  spec: OkxInstrumentSpec | null;
  bids: OkxBookLevel[];
  asks: OkxBookLevel[];
  bestBid: string | null;
  bestAsk: string | null;
  mid: number | null;
  bookSourceTs: number | null;
  bookReceivedAt: number | null;
  indexPrice: string | null;
  indexSourceTs: number | null;
  indexReceivedAt: number | null;
  fundingRate: number | null;
  nextFundingRate: number | null;
  fundingTime: number | null;
  nextFundingTime: number | null;
  fundingIntervalHours: number | null;
  fundingReceivedAt: number | null;
  /** 保守判龄基准：min(startedAt, receivedAt, sourceTs) */
  effectiveBookAt: number | null;
  effectiveIndexAt: number | null;
  error: string | null;
}

export interface OkxKoruNyCloseInfo {
  nyDate: string;
  isTradingDay: boolean;
  isEarlyClose: boolean;
  closeUtcMs: number | null;
  nextCloseUtcMs: number;
  inRebalanceWindow: boolean;
  minutesToClose: number | null;
}

export type OkxKoruRebalanceAdviceAction =
  | 'no_position'
  | 'index_unavailable'
  | 'past_cutoff'
  | 'hold'
  | 'add_long_ewy'
  | 'reduce_long_ewy';

export interface OkxKoruRebalanceAdvice {
  action: OkxKoruRebalanceAdviceAction;
  targetEwyIndexNotionalUsd: number | null;
  currentEwyIndexNotionalUsd: number | null;
  deltaEwyUsd: number | null;
  deltaEwyShares: string | null;
  driftPct: number | null;
  reason: string;
}

export interface OkxKoruMetrics {
  /** 按 KORU 1× 名义核算的往返总手续费（bp）：2 × (3×makerFeeBp + takerFeeBp) */
  roundTripFeeKoruBp: number;
  /** 按双腿总名义核算的往返总手续费（bp）：2 × (0.75×makerFeeBp + 0.25×takerFeeBp) */
  roundTripFeeTotalBp: number;
  /** KORU 相对指数价进场贴水（bp，正值表示永续低于指数） */
  koruEntryBasisBp: number | null;
  /** EWY 买一相对指数价偏移（bp，正值表示买一高于指数） */
  ewyEntryBasisBp: number | null;
  /** 合成进场贴水（KORU 1× 口径，bp） */
  netEntryBasisKoruBp: number | null;
  /** KORU 单期 8h 资金费（bp，空头视角：正=付、负=收） */
  koruPeriodFundingBp: number | null;
  /** EWY 单期资金费（bp，多头视角：正=付、负=收） */
  ewyPeriodFundingBp: number | null;
  /** 组合日化净资金费（KORU 1× 口径，bp，正=净付、负=净收） */
  dailyNetFundingKoruBp: number | null;
  cutoffUtcMs: number;
  msToCutoff: number;
  pastCutoff: boolean;
  nyClose: OkxKoruNyCloseInfo;
  rebalanceAdvice: OkxKoruRebalanceAdvice;
}

export interface OkxKoruMarketView {
  ewy: OkxKoruLegQuote;
  koru: OkxKoruLegQuote;
  fresh: boolean;
  indexFresh: boolean;
  staleReason: string | null;
  metrics: OkxKoruMetrics;
}

export type OkxKoruOrderStatus =
  | 'prepared'
  | 'sending'
  | 'working'
  | 'partially_filled'
  | 'canceling'
  | 'filled'
  | 'canceled'
  | 'expired'
  | 'rejected'
  | 'not_sent'
  | 'not_created'
  | 'uncertain';

export interface OkxOrderFillEvidence {
  tradeId: string;
  ordId: string;
  instId: OkxKoruInstId;
  side: 'buy' | 'sell';
  fillSz: string;
  fillPx: string;
  fee: string;
  ts: number;
}

export interface OkxKoruOrderRecord {
  clOrdId: string;
  jobId: string;
  /** 订单归属真实 OKX UID（二期多账户隔离键；一期历史单迁移时自 job.bindingUid 回填）。 */
  bindingUid?: string;
  /** 订单归属池账户 ID。 */
  accountId?: string;
  /** 订单归属账户标签（展示/审计用）。 */
  accountLabel?: string;
  /** 打码 UID（前端展示用，严禁放原始明文 UID 到前端响应）。 */
  uidMasked?: string;
  batchIndex: number;
  role: OkxKoruOrderRole;
  instId: OkxKoruInstId;
  side: 'buy' | 'sell';
  posSide: 'net' | 'long' | 'short';
  ordType: 'post_only' | 'ioc';
  reduceOnly: boolean;
  requestedPx: string;
  requestedSz: string;
  remoteOrdId: string | null;
  status: OkxKoruOrderStatus;
  filledSz: string;
  /** 已与 applyFillDeltaToPosition 同事务入账的累计成交量（在途轮询绝不改动）。 */
  bookedFilledSz?: string;
  /** 已与 applyFillDeltaToPosition 同事务入账的累计手续费（在途轮询绝不改动）。 */
  bookedFee?: string;
  /** 仅对冲单/首腿对冲跟踪用：已对应对冲的 EWY 股数 */
  hedgedEwySz: string;
  avgPx: string | null;
  fee: string;
  cancelSource: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  fillsByTradeId: Record<string, OkxOrderFillEvidence>;
  notFoundChecks: number;
  firstNotFoundAt: number | null;
  lastNotFoundAt: number | null;
  sentAt: number | null;
  exchangeUpdatedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** L234：按批次落盘的刚结清本单全字段屏障快照，不受历史窗口淘汰影响。 */
export interface OkxKoruSettledBarrier {
  clOrdId: string;
  remoteOrdId: string;
  bindingUid?: string;
  accountId?: string;
  instId: OkxKoruInstId;
  side: 'buy' | 'sell';
  posMode?: OkxPosMode;
  posSide?: 'net' | 'long' | 'short';
  tdMode?: 'cross';
  reduceOnly: boolean;
  ordType: 'post_only' | 'ioc';
  requestedSz: string;
  requestedPx: string;
  filledSz: string;
  status: 'filled' | 'canceled' | 'expired';
  settledAt: number;
  exchangeUpdatedAt: number | null;
}

export type OkxKoruPositionStatus = 'flat' | 'open' | 'attention';

export interface OkxKoruPosition {
  status: OkxKoruPositionStatus;
  revision: number;
  bindingUid: string | null;
  accountSource: OkxKoruAccountSource | null;
  posMode: OkxPosMode | null;
  /** 本模块归属的 EWY 净多头股数（精确十进制字符串，>= 0）。 */
  ewyQty: string;
  ewyAvgPx: string | null;
  /** 本模块归属的 KORU 净空头股数（精确十进制字符串，>= 0）。 */
  koruQty: string;
  koruAvgPx: string | null;
  /** 按首次/合仓开仓时指数价记录的 EWY 初始基准名义额（USD），供收盘调仓倍数护栏使用。 */
  initialEwyNotionalUsd: number;
  realizedPnlUsd: number;
  feesUsd: number;
  attentionReason: string | null;
  openedAt: number | null;
  closedAt: number | null;
  updatedAt: number;
}

export type OkxKoruJobAction =
  | 'open'
  | 'close'
  | 'rebalance'
  | 'repair_hedge'
  | 'repair_reduce'
  | 'reconcile'
  | 'handoff';

export type OkxKoruJobStatus =
  | 'running'
  | 'stopping'
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'attention';

export interface OkxKoruRebalanceStart {
  nyDate: string;
  direction: 'add_long_ewy' | 'reduce_long_ewy';
  startEwyQty: string;
  startEwyAvgPx: string | null;
  startKoruQty: string;
  targetDeltaEwyQty: string;
  ewyIndexPx: string;
  koruIndexPx: string;
  auto: boolean;
}

export interface OkxKoruJob {
  id: string;
  requestId: string;
  action: OkxKoruJobAction;
  status: OkxKoruJobStatus;
  bindingUid: string;
  /** 作业作用范围：pool（全池轮转/串行）或 account（单账户定向）。 */
  scope?: 'pool' | 'account';
  targetAccountId?: string | null;
  targetAccountLabel?: string | null;
  participatingAccountCount?: number;
  /** 本任务参与过的真实 OKX UID 列表（内部落库与 L205/恢复用，对外视图打码或省略）。 */
  participantUids?: string[];
  /** 当前或崩溃时持有全局执行令牌的真实 OKX UID（内部恢复定位用，对外视图不透出原文）。 */
  activeTokenUid?: string | null;
  currentAccountId?: string | null;
  currentAccountLabel?: string | null;
  totalTargetEwyQty: string;
  completedEwyQty: string;
  completedKoruQty: string;
  plannedSlices: number;
  completedSlices: number;
  repostCount: number;
  hedgeRetryCount: number;
  stopRequested: boolean;
  stopReason: string | null;
  errorMessage: string | null;
  summary: string;
  rebalanceStart?: OkxKoruRebalanceStart;
  orders: OkxKoruOrderRecord[];
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
}

export type OkxKoruRebalanceOutcome =
  | 'completed'
  | 'partial_capped'
  | 'partial_stopped'
  | 'blocked_cap'
  | 'blocked_margin'
  | 'blocked_discount'
  | 'blocked_funding'
  | 'blocked_mismatch'
  | 'blocked_l205'
  | 'attention'
  | 'failed'
  | 'skipped_hold'
  | 'skipped_index'
  | 'skipped_cutoff';

export interface OkxKoruRebalanceState {
  lastAutoNyDate: string | null;
  autoFailNyDate?: string | null;
  autoFailCount?: number;
  lastRunAt: number | null;
  lastOutcome: OkxKoruRebalanceOutcome | null;
  lastMessage: string | null;
  lastJobId: string | null;
}

/** 持久化在 SQLite pool_accounts 表的账户池元信息（严禁含任何密钥）。 */
export interface OkxKoruPoolAccountRecord {
  accountId: string;
  kind: OkxKoruPoolAccountKind;
  uid: string;
  mainUid: string | null;
  label: string;
  enabled: boolean;
  maxEwySharesOverride: number | null;
  maxKoruSharesOverride: number | null;
  posMode: OkxPosMode | null;
  createdAt: number;
  updatedAt: number;
}

/** 持久化在 SQLite account_positions 表的按真实 UID 隔离单账户账本。 */
export interface OkxKoruAccountPositionRecord {
  uid: string;
  accountId: string;
  accountSource: OkxKoruAccountSource;
  position: OkxKoruPosition;
  rebalanceState: OkxKoruRebalanceState;
  settledOrderBarriers: Record<string, OkxKoruSettledBarrier>;
  updatedAt: number;
}

export interface OkxKoruPoolSummary {
  poolRevision: number;
  totalAccountCount: number;
  enabledAccountCount: number;
  readyAccountCount: number;
  cappedAccountCount: number;
  attentionAccountCount: number;
  totalEwyQty: string;
  totalKoruQty: string;
  totalEwyNotionalUsd: number;
  totalKoruNotionalUsd: number;
  totalNotionalUsd: number;
  totalEwyCapShares: number;
  remainingEwyCapShares: number;
  totalKoruCapShares: number;
  remainingKoruCapShares: number;
  totalEquityUsd: number | null;
  totalAvailUsdt: number | null;
  totalImUsd: number | null;
  totalMmUsd: number | null;
  effectiveLeverage: number | null;
  minMarginBufferPct: number | null;
  poolDriftPct: number | null;
  realizedPnlUsd: number;
  feesUsd: number;
  hasSharedMainUid: boolean;
}

export interface OkxKoruPoolTokenState {
  holderAccountId: string | null;
  holderLabel: string | null;
  holderUidMasked: string | null;
  jobId: string | null;
  action: OkxKoruJobAction | null;
  rotationOrder: string[];
  currentStepIndex: number;
  totalPlannedSteps: number;
  cooldownUntilMs: number | null;
  pausedByFault: boolean;
  pauseReason: string | null;
}

export interface OkxKoruPoolAccountRow {
  accountId: string;
  label: string;
  kind: OkxKoruPoolAccountKind;
  enabled: boolean;
  status: OkxKoruPoolAccountStatus;
  holdingToken: boolean;
  uidMasked: string | null;
  apiKeyMasked: string | null;
  sharedMainUidGroup: string | null;
  accountMode: 'cross' | 'isolated' | null;
  posMode: OkxPosMode | null;
  savedAt: string | null;
  maxEwySharesOverride: number | null;
  maxKoruSharesOverride: number | null;
  effectiveMaxEwyShares: number;
  effectiveMaxKoruShares: number;
  ewyInflightQty: string;
  ewyRemainingCapShares: string;
  ewyTierStatus: OkxKoruTierStatus;
  koruRemainingCapShares: string;
  positionRevision: number;
  positionStatus: OkxKoruPositionStatus;
  ewyQty: string;
  ewyAvgPx: string | null;
  koruQty: string;
  koruAvgPx: string | null;
  driftPct: number | null;
  deltaEwyShares: string | null;
  equityUsd: string | null;
  availUsdt: string | null;
  imUsd: string | null;
  mmUsd: string | null;
  marginBufferPct: number | null;
  mgnRatio: string | null;
  ewyLeverage: string | null;
  koruLeverage: string | null;
  l205BusySymbols: string[];
  hasUncertainOrder: boolean;
  attentionReason: string | null;
  error: string | null;
  canEdit?: boolean;
  editBlockedReason?: string | null;
  canRemove: boolean;
  removeBlockedReason: string | null;
}

export interface OkxKoruPoolView {
  faultPolicy: OkxKoruPoolFaultPolicy;
  summary: OkxKoruPoolSummary;
  token: OkxKoruPoolTokenState;
  accounts: OkxKoruPoolAccountRow[];
  platformSources: {
    native: OkxKoruAccountSourceInfo & { alreadyInPool: boolean };
    oil: OkxKoruAccountSourceInfo & { alreadyInPool: boolean };
  };
}

export interface OkxKoruPoolMutationResult {
  account: OkxKoruPoolAccountRow;
  pool: OkxKoruPoolView;
  accountView: OkxKoruAccountView;
}

export interface OkxKoruPoolRemoveResult {
  removedAccountId: string;
  pool: OkxKoruPoolView;
  accountView: OkxKoruAccountView;
}

export interface OkxKoruStateView {
  now: number;
  degradedReason: string | null;
  ledgerBlocked: boolean;
  ledgerBlockReason: string | null;
  config: OkxKoruConfig;
  account: OkxKoruAccountView;
  pool?: OkxKoruPoolView;
  market: OkxKoruMarketView;
  position: OkxKoruPosition;
  activeJob: OkxKoruJob | null;
  recentJobs: OkxKoruJob[];
  rebalanceState: OkxKoruRebalanceState;
  l205BusySymbols: string[];
}

export interface OkxKoruOpenAccountAllocation {
  accountId: string;
  label: string;
  uidMasked: string;
  posMode: OkxPosMode;
  currentEwyQty: string;
  plannedEwyQty: string;
  projectedEwyQty: string;
  effectiveMaxEwyShares: number;
  projectedEwyTier: OkxKoruTierStatus;
  currentKoruQty: string;
  plannedKoruEstQty: string;
  projectedKoruQty: string;
  plannedSlices: number;
  estRequiredMarginUsd: number | null;
  availUsdt: string | null;
  ewyLeverage: string | null;
  koruLeverage: string | null;
  cappedByAccountLimit: boolean;
  skippedReason: string | null;
}

export interface OkxKoruCloseAccountAllocation {
  accountId: string;
  label: string;
  uidMasked: string;
  posMode: OkxPosMode;
  currentEwyQty: string;
  closeEwyQty: string;
  currentKoruQty: string;
  estCloseKoruQty: string;
  plannedSlices: number;
  skippedReason: string | null;
  effectiveMaxEwyShares?: number;
}

export interface OkxKoruTierCrossAccount {
  accountId: string;
  label: string;
  currentEwyQty: string;
  projectedEwyQty: string;
  tierLineShares: number;
}

export interface OkxKoruRebalanceAccountAllocation {
  accountId: string;
  label: string;
  uidMasked: string;
  direction: 'add_long_ewy' | 'reduce_long_ewy';
  currentEwyQty: string;
  deltaEwyQty: string;
  projectedEwyQty: string;
  projectedEwyTier: OkxKoruTierStatus;
  plannedSlices: number;
  cappedByTier950: boolean;
  cappedByGuard: boolean;
  guardNotes: string[];
  skippedReason: string | null;
}

export interface OkxKoruOpenPreview {
  previewId: string;
  expiresAt: number;
  configRevision: number;
  positionRevision: number;
  accountSource: OkxKoruAccountSource;
  uidMasked: string;
  posMode: OkxPosMode;
  totalNotionalUsd: number;
  ewyTargetNotionalUsd: number;
  koruTargetNotionalUsd: number;
  ewyTotalQty: string;
  koruEstTotalQty: string;
  sliceEwyNotionalUsd: number;
  plannedSlices: number;
  ewyMakerBidPx: string;
  ewyIndexPx: string;
  koruIndexPx: string;
  koruEstIocLimitPx: string;
  slippageBp: number;
  maxChaseTicks: number;
  maxRepostsPerSlice: number;
  sliceIntervalSec: number;
  estRoundTripFeeUsd: number;
  roundTripFeeKoruBp: number;
  koruEntryBasisBp: number | null;
  dailyNetFundingKoruBp: number | null;
  estRequiredMarginUsd: number | null;
  availUsdt: string | null;
  ewyLeverage: string | null;
  koruLeverage: string | null;
  poolRevision?: number;
  unallocatedEwyQty?: string;
  allocations?: OkxKoruOpenAccountAllocation[];
  warnings: string[];
}

export interface OkxKoruClosePreview {
  previewId: string;
  expiresAt: number;
  configRevision: number;
  positionRevision: number;
  accountSource: OkxKoruAccountSource;
  uidMasked: string;
  posMode: OkxPosMode;
  closeRatio: number;
  ewyCloseQty: string;
  koruEstCloseQty: string;
  fullClose: boolean;
  sliceEwyNotionalUsd: number;
  plannedSlices: number;
  ewyMakerAskPx: string;
  koruEstIocBuyPx: string;
  slippageBp: number;
  maxChaseTicks: number;
  maxRepostsPerSlice: number;
  sliceIntervalSec: number;
  poolRevision?: number;
  scope?: 'pool' | 'account';
  targetAccountId?: string | null;
  targetAccountLabel?: string | null;
  allocations?: OkxKoruCloseAccountAllocation[];
  warnings: string[];
}

export interface OkxKoruRebalancePreview {
  previewId: string;
  expiresAt: number;
  configRevision: number;
  positionRevision: number;
  nyDate: string;
  direction: 'add_long_ewy' | 'reduce_long_ewy';
  ewyIndexPx: string;
  koruIndexPx: string;
  targetEwyIndexNotionalUsd: number;
  currentEwyIndexNotionalUsd: number;
  deltaEwyUsd: number;
  deltaEwyQty: string;
  plannedSlices: number;
  limitPx: string;
  slippageBp: number;
  cappedByGuard: boolean;
  guardNotes: string[];
  poolRevision?: number;
  scope?: 'pool' | 'account';
  targetAccountId?: string | null;
  targetAccountLabel?: string | null;
  tierCrossBlocked?: boolean;
  tierCrossRequiresConfirm?: boolean;
  tierCrossAccounts?: OkxKoruTierCrossAccount[];
  allocations?: OkxKoruRebalanceAccountAllocation[];
  warnings: string[];
}

export type OkxKoruRepairMode = 'hedge_fill' | 'reduce_residual';

export interface OkxKoruRepairPreview {
  previewId: string;
  expiresAt: number;
  positionRevision: number;
  mode: OkxKoruRepairMode;
  instId: OkxKoruInstId;
  side: 'buy' | 'sell';
  reduceOnly: boolean;
  qty: string;
  limitPx: string;
  ewyIndexPx: string | null;
  koruIndexPx: string | null;
  remoteEwyLong: string;
  remoteKoruShort: string;
  residualDescription: string;
  slippageBp: number;
  accountId?: string;
  accountLabel?: string;
  uidMasked?: string;
  warnings: string[];
}

export interface OkxKoruTradeRequestRecord {
  requestId: string;
  subject: string;
  operation: string;
  state: 'accepted' | 'rejected';
  rejectionCode: TradeRequestRejectionCode | null;
  referenceKind: string;
  referenceId: string;
  payloadHash: string | null;
  responseJson: string;
  acceptedAt: number;
}

export interface OkxKoruL205AccountClaim {
  accountId: string;
  uid: string;
  accountSource: OkxKoruAccountSource;
  busySymbols: OkxKoruSymbol[];
  hasActivePositionOrJob: boolean;
  attention: boolean;
}

export interface OkxKoruL205ClaimSnapshot {
  degradedReason: string | null;
  uid: string | null;
  accountSource: OkxKoruAccountSource | null;
  busySymbols: OkxKoruSymbol[];
  hasActivePositionOrJob: boolean;
  usesNativeOkxAccount: boolean;
  usesOilOkxAccount: boolean;
  /** 二期多账户逐 UID 占用声明；为空时调用方回退至上方单户字段。 */
  accountClaims?: OkxKoruL205AccountClaim[];
}

export interface OkxKoruReconcileResult {
  job: OkxKoruJob;
  position: OkxKoruPosition;
  accountId?: string;
  accountLabel?: string;
  uidMasked?: string;
  resolved: boolean;
  remoteEwyLong: string;
  remoteKoruShort: string;
  pendingOrderCount: number;
  pendingAlgoCount: number;
  recommendedRepair: OkxKoruRepairMode | null;
  message: string;
}

export interface OkxKoruHandoffResult {
  job: OkxKoruJob;
  position: OkxKoruPosition;
  accountId?: string;
  accountLabel?: string;
  uidMasked?: string;
  mode: 'flat_confirm' | 'sync_remote';
  message: string;
}

export interface OkxKoruEngine {
  readonly degradedReason: string | null;
  stateView(opts?: { readonly?: boolean }): OkxKoruStateView;
  refreshMarket(signal: AbortSignal): Promise<OkxKoruStateView>;
  evaluateAutoRebalance(signal: AbortSignal): Promise<void>;
  saveConfig(input: { expectedRevision: unknown; config: unknown }, requestId: string, subject: string): OkxKoruConfig;
  saveDedicatedAccount(body: unknown, signal: AbortSignal): Promise<OkxKoruAccountView>;
  resetDedicatedAccount(): OkxKoruAccountView;
  addPoolAccount(body: unknown, signal: AbortSignal): Promise<OkxKoruPoolMutationResult>;
  rotatePoolAccountCredentials(body: unknown, signal: AbortSignal): Promise<OkxKoruPoolMutationResult>;
  updatePoolAccount(body: unknown, requestId: string, subject: string): Promise<OkxKoruPoolMutationResult>;
  removePoolAccount(body: unknown, requestId: string, subject: string): Promise<OkxKoruPoolRemoveResult>;
  previewOpen(body: unknown, signal: AbortSignal): Promise<OkxKoruOpenPreview>;
  executeOpen(body: unknown, requestId: string, subject: string, signal: AbortSignal): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }>;
  previewClose(body: unknown, signal: AbortSignal): Promise<OkxKoruClosePreview>;
  executeClose(body: unknown, requestId: string, subject: string, signal: AbortSignal): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }>;
  stopJob(body: unknown, requestId: string, subject: string): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }>;
  previewRebalance(body: unknown, signal: AbortSignal): Promise<OkxKoruRebalancePreview>;
  executeRebalance(body: unknown, requestId: string, subject: string, signal: AbortSignal): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }>;
  reconcile(requestId: string, subject: string, signal: AbortSignal, body?: unknown): Promise<OkxKoruReconcileResult>;
  previewRepair(body: unknown, signal: AbortSignal): Promise<OkxKoruRepairPreview>;
  executeRepair(body: unknown, requestId: string, subject: string, signal: AbortSignal): Promise<{ job: OkxKoruJob; position: OkxKoruPosition }>;
  handoff(body: unknown, requestId: string, subject: string, signal: AbortSignal): Promise<OkxKoruHandoffResult>;
  tradeRequest(requestId: string, subject: string): OkxKoruTradeRequestRecord | null;
  l205Claims(): OkxKoruL205ClaimSnapshot;
  beginStop(): void;
  settled(): Promise<void>;
  close(): void;
}

export interface OkxKoruNativeAccountSnapshot {
  credentials: LiveCredentials;
  uid: string;
  accountMode: 'cross' | 'isolated' | null;
  savedAt: string | null;
}

export interface OkxKoruL205QuotaCheck {
  venue: 'okx';
  accountKey: string;
  symbol: OkxKoruSymbol;
  action: 'open' | 'rebalance_add';
  additionalNotionalUsd: number;
}

export interface OkxKoruUidLock {
  release(): void;
}

export interface OkxKoruEngineOptions {
  dataDir: string;
  okxBaseUrl?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  assertWriter?: () => void;
  nativeOkxAccount?: () => OkxKoruNativeAccountSnapshot | null;
  oilOkxBinding?: AccountBinding;
  oilOkxCredentials?: LiveCredentials;
  acquireUidLock?: (uid: string) => OkxKoruUidLock;
  acquireUidLocks?: (uids: readonly string[]) => OkxKoruUidLock;
  checkOkxL205Conflict?: (
    uid: string,
    symbols: readonly OkxKoruSymbol[],
    action: 'open' | 'close' | 'rebalance' | 'repair',
  ) => string[];
  checkL205Quota?: (input: OkxKoruL205QuotaCheck) => (() => void) | void;
  /** 可选外部 KORU 贴水已兑现进度（%），用于收盘加多调仓贴水兑现护栏。 */
  getDiscountRealizedPct?: () => number | null;
  notify?: (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => void;
  notifyOnce?: (deliveryKey: string, category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => boolean | void;
  log?: (line: string) => void;
  reconcileNotFoundMinGapMs?: number;
  reconcileOrderGraceMs?: number;
  handoffReadGapMs?: number;
  settleTimeoutMs?: number;
  pendingLagRetryDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function defaultOkxKoruConfig(now = Date.now()): OkxKoruConfig {
  return {
    revision: 0,
    accountSource: 'dedicated',
    makerFeeBp: OKX_GROUP4_DEFAULT_MAKER_FEE_BP,
    takerFeeBp: OKX_GROUP4_DEFAULT_TAKER_FEE_BP,
    defaultTotalNotionalUsd: 20_000,
    defaultSliceEwyNotionalUsd: 5_000,
    maxTotalNotionalUsd: 200_000,
    slippageBp: 35,
    maxQuoteAgeMs: 15_000,
    maxPairSkewMs: 8_000,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 8,
    makerOrderTimeoutMs: 15_000,
    sliceIntervalSec: 2,
    autoRebalanceEnabled: false,
    rebalanceWindowStartBeforeCloseMin: 35,
    rebalanceWindowEndBeforeCloseMin: 5,
    rebalanceMinDriftPct: 1.5,
    rebalanceMinDeltaUsd: 500,
    rebalanceForceDeltaUsd: 3_000,
    rebalanceMaxOrderNotionalUsd: 25_000,
    rebalanceMaxSlicesPerRound: 6,
    rebalanceMaxEwyNotionalUsd: 250_000,
    rebalanceMaxEwyMultiplierOfBase: 1.6,
    rebalanceMinAvailableMarginUsd: 1_000,
    rebalancePauseAddAboveDiscountRealizedPct: 80,
    rebalancePauseAddAboveDailyFundingBp: 35,
    rebalanceMismatchTolerancePct: 3,
    poolFaultPolicy: 'pause_all',
    defaultMaxEwySharesPerAccount: OKX_EWY_DEFAULT_MAX_SHARES,
    defaultMaxKoruSharesPerAccount: OKX_KORU_DEFAULT_MAX_SHARES,
    rebalanceBlockAboveTierLine: true,
    minAccountAvailMarginUsd: 0,
    minMarginRatioAlarm: 0,
    maxEntryBasisKoruBp: null,
    maxDailyFundingKoruBp: null,
    updatedAt: now,
  };
}
