// Bitget 50× 跨所四腿 + 海力士保证金护盾 冻结契约（docs/exdiv-arb.md 2026-12-24 节）。
// 本文件不产生运行期外部副作用，供后端、接线层、前端与测试共同对齐。
import type { FetchLike } from '../../live/http.ts';
import type { TradeRequestRejectionCode } from '../../trade-request.ts';
import type { BitgetKoruStore } from './store.ts';

export const BITGET_KORU_DB_FILE = 'exdiv-bitget-koru.sqlite';
export const BITGET_KORU_SCHEMA_VERSION = 1;
export const EXDIV_BITGET_KORU_ACCOUNTS_FILE = 'exdiv-bitget-koru-accounts.json';
export const MAX_OKX_POOL_DEDICATED_ACCOUNTS = 16;

export const DEFAULT_LAG_DROP_PCT = 5.0;
export const MIN_LAG_DROP_PCT_FLOOR = 5.0;
export const DEFAULT_MIN_BITGET_LAG_BUFFER_PCT = 7.5;
export const MIN_BITGET_LAG_BUFFER_FLOOR_PCT = 6.0;
export const DEFAULT_HYNIX_RATIO = 1.5;

export const DEFAULT_SWEET_SPOT_CAPS = {
  bitgetPerContractUsd: 200_000,
  binanceHynixPerContractUsd: 200_000,
  binanceKoruUsd: 250_000,
  okxHynixPerContractUsd: 200_000,
  okxKoruMaxShares: 50_000,
} as const;

export const DEFAULT_FEES = {
  bitgetMakerBps: 2,
  bitgetTakerBps: 6,
  binanceMakerBps: 0,
  binanceTakerBps: 5,
  okxMakerBps: 2,
  okxTakerBps: 5,
} as const;

export const KORU_SYMBOL = 'KORUUSDT' as const;
export const SKHYNIX_SYMBOL = 'SKHYNIXUSDT' as const;
export const SKHY_SYMBOL = 'SKHYUSDT' as const;
export const ALL_SYMBOLS = [KORU_SYMBOL, SKHYNIX_SYMBOL, SKHY_SYMBOL] as const;
export type BitgetKoruSymbol = typeof ALL_SYMBOLS[number];

export const OKX_INST_ID_BY_SYMBOL: Readonly<Record<BitgetKoruSymbol, string>> = {
  KORUUSDT: 'KORU-USDT-SWAP',
  SKHYNIXUSDT: 'SKHYNIX-USDT-SWAP',
  SKHYUSDT: 'SKHY-USDT-SWAP',
};

export const SYMBOL_BY_OKX_INST_ID: Readonly<Record<string, BitgetKoruSymbol>> = {
  'KORU-USDT-SWAP': KORU_SYMBOL,
  'SKHYNIX-USDT-SWAP': SKHYNIX_SYMBOL,
  'SKHY-USDT-SWAP': SKHY_SYMBOL,
};

export const OKX_ULY_BY_SYMBOL: Readonly<Record<BitgetKoruSymbol, string>> = {
  KORUUSDT: 'KORU-USDT',
  SKHYNIXUSDT: 'SKHYNIX-USDT',
  SKHYUSDT: 'SKHY-USDT',
};

export type BitgetKoruVenue = 'bitget' | 'binance' | 'okx';
export type CounterVenue = 'binance' | 'okx';
export type HynixSplitMode = 'split_50_50' | 'skhynix_only' | 'skhy_only';
export type PoolFaultPolicy = 'pause_all' | 'isolate_faulty';
export type DividendBasis = 'estimated' | 'announced';
export type HandoffMode = 'flat_confirm' | 'sync_remote' | 'record_conflict';
export type RepairMode = 'reduce_residual' | 'hedge_missing';
export type BinanceAccountMode = 'standard' | 'portfolio-margin';
export type BitgetKoruAccountSource = 'dedicated' | 'native' | 'oil';
export type OkxPosMode = 'one-way' | 'hedge';
export type BinancePosMode = 'one-way' | 'hedge';
export type TierSource = 'venue' | 'fallback';
export type LagGuardStatus = 'ok' | 'warn' | 'blocked';
export type ClientErrorKind = 'not-sent' | 'rejected' | 'uncertain' | 'read-failed';

export type BitgetKoruOrderRole =
  | 'bk' | 'ck' | 'bs' | 'cs' | 'ba' | 'ca'
  | 'ok' | 'xk' | 'os' | 'xs' | 'oa' | 'xa'
  | 'rk' | 'rs' | 'ra'
  | 'qk' | 'qs' | 'qa';

export const BITGET_KORU_CL_ORD_ID_RE =
  /^bk1[0-9a-f]{12}(bk|ck|bs|cs|ba|ca|ok|xk|os|xs|oa|xa|rk|rs|ra|qk|qs|qa)[0-9a-f]{4}[0-9]{2}$/;

export function isBitgetKoruClOrdId(value: unknown): value is string {
  return typeof value === 'string' && BITGET_KORU_CL_ORD_ID_RE.test(value);
}

/** 生成 23 位确定性客户委托号：bk1<jobHex12><role2><seqHex4><attempt2>。 */
export function formatBitgetKoruClOrdId(
  jobHex12: string,
  role: BitgetKoruOrderRole,
  seq: number,
  attempt: number,
): string {
  if (!/^[0-9a-f]{12}$/.test(jobHex12)) {
    throw new Error('jobHex12 须为 12 位小写十六进制');
  }
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffff) {
    throw new Error('seq 须为 0–65535 的整数');
  }
  if (!Number.isInteger(attempt) || attempt < 0 || attempt > 99) {
    throw new Error('attempt 须为 0–99 的整数');
  }
  return `bk1${jobHex12}${role}${seq.toString(16).padStart(4, '0')}${String(attempt).padStart(2, '0')}`;
}

export type BitgetKoruOpName =
  | 'bg-config'
  | 'bg-open'
  | 'bg-close'
  | 'bg-stop'
  | 'bg-rebalance'
  | 'bg-reconcile'
  | 'bg-repair'
  | 'bg-handoff'
  | 'bg-account-bitget'
  | 'bg-account-binance'
  | 'bg-okx-add'
  | 'bg-okx-cred'
  | 'bg-okx-update'
  | 'bg-okx-remove';

export class BitgetKoruError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'BitgetKoruError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** 仅随当前账户快照使用。未返回的合约不可增仓。 */
export type ClassicLimits = Partial<Record<BitgetKoruSymbol, { leverage: number; maxUsd?: number; privateTiers?: LeverageTier[] }>>;

export interface LeverageTier {
  /** 名义价值上限（USDT）；若为 share-based 档位则表示折算前的上限占位或 null（无限）。 */
  maxNotionalUsd: number | null;
  /** 股数上限（主要用于 OKX KORU 等按张/股计档）；null 表示按名义额计档。 */
  maxShares: number | null;
  maxLeverage: number;
  /** 初始保证金率（小数，如 0.013333 表示 75×）。 */
  imr: number;
  /** 维持保证金率（小数，如 0.006667）。 */
  mmr: number;
}

export interface VenueTierTable {
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  source: TierSource;
  tiers: LeverageTier[];
  fetchedAt: number;
}

/** 保守已核验默认分档表（远端档位接口不可用时使用，且显式标注 tierSource='fallback'）。 */
export const VERIFIED_FALLBACK_TIERS: Readonly<Record<BitgetKoruVenue, Readonly<Record<BitgetKoruSymbol, readonly LeverageTier[]>>>> = {
  bitget: {
    KORUUSDT: [
      { maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 75, imr: 1 / 75, mmr: 0.00667 },
      { maxNotionalUsd: 1_000_000, maxShares: null, maxLeverage: 50, imr: 0.02, mmr: 0.01 },
      { maxNotionalUsd: 5_000_000, maxShares: null, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
    ],
    SKHYNIXUSDT: [
      { maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 75, imr: 1 / 75, mmr: 0.00667 },
      { maxNotionalUsd: 1_000_000, maxShares: null, maxLeverage: 50, imr: 0.02, mmr: 0.01 },
      { maxNotionalUsd: 5_000_000, maxShares: null, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
    ],
    SKHYUSDT: [
      { maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 75, imr: 1 / 75, mmr: 0.00667 },
      { maxNotionalUsd: 1_000_000, maxShares: null, maxLeverage: 50, imr: 0.02, mmr: 0.01 },
      { maxNotionalUsd: 5_000_000, maxShares: null, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
    ],
  },
  binance: {
    KORUUSDT: [
      { maxNotionalUsd: 250_000, maxShares: null, maxLeverage: 25, imr: 0.04, mmr: 0.02 },
      { maxNotionalUsd: 1_000_000, maxShares: null, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: 5_000_000, maxShares: null, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 5, imr: 0.2, mmr: 0.1 },
    ],
    SKHYNIXUSDT: [
      { maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 40, imr: 0.025, mmr: 0.0125 },
      { maxNotionalUsd: 1_000_000, maxShares: null, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: 5_000_000, maxShares: null, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 5, imr: 0.2, mmr: 0.1 },
    ],
    SKHYUSDT: [
      { maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 40, imr: 0.025, mmr: 0.0125 },
      { maxNotionalUsd: 1_000_000, maxShares: null, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: 5_000_000, maxShares: null, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 5, imr: 0.2, mmr: 0.1 },
    ],
  },
  okx: {
    KORUUSDT: [
      { maxNotionalUsd: null, maxShares: 50_000, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: null, maxShares: 200_000, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 5, imr: 0.2, mmr: 0.1 },
    ],
    SKHYNIXUSDT: [
      { maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 40, imr: 0.025, mmr: 0.0125 },
      { maxNotionalUsd: 1_000_000, maxShares: null, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: 5_000_000, maxShares: null, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 5, imr: 0.2, mmr: 0.1 },
    ],
    SKHYUSDT: [
      { maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 40, imr: 0.025, mmr: 0.0125 },
      { maxNotionalUsd: 1_000_000, maxShares: null, maxLeverage: 20, imr: 0.05, mmr: 0.025 },
      { maxNotionalUsd: 5_000_000, maxShares: null, maxLeverage: 10, imr: 0.1, mmr: 0.05 },
      { maxNotionalUsd: null, maxShares: null, maxLeverage: 5, imr: 0.2, mmr: 0.1 },
    ],
  },
};

export interface FeeConfig {
  bitgetMakerBps: number;
  bitgetTakerBps: number;
  binanceMakerBps: number;
  binanceTakerBps: number;
  okxMakerBps: number;
  okxTakerBps: number;
}

export interface SweetSpotCapsConfig {
  bitgetPerContractUsd: number;
  binanceHynixPerContractUsd: number;
  binanceKoruUsd: number;
  okxHynixPerContractUsd: number;
  okxKoruMaxShares: number;
}

export interface DividendTermsConfig {
  confirmed: boolean;
  inSettlementQueue: boolean;
  snapshotTimeUtc8: string;
  basis: DividendBasis;
  expectedDividendPct: number;
  perShareUsd?: number | null;
  reduceOnlyWindowStartUtc8: string;
  reduceOnlyWindowEndUtc8: string;
  termsRevision: number;
  confirmedAt: number | null;
  confirmedTermsHash: string | null;
}

export interface BitgetKoruConfig {
  revision: number;
  makerVenue: 'binance' | 'bitget';
  maxDeviationUsd: number;
  resumeDeviationUsd: number;
  counterVenue: CounterVenue;
  hynixRatio: number;
  hynixSplitMode: HynixSplitMode;
  lagDropPct: number;
  minBitgetLagBufferPct: number;
  poolFaultPolicy: PoolFaultPolicy;
  totalCapitalUsd: number;
  defaultSliceUsd: number;
  maxSlippageBps: number;
  maxChaseAttempts: number;
  chaseWaitMs: number;
  sliceIntervalSec: number;
  maxSpreadBps: number;
  maxBookAgeMs: number;
  fees: FeeConfig;
  caps: SweetSpotCapsConfig;
  dividendTerms: DividendTermsConfig;
  fundingTrapThresholdBps: number;
  warnCounterDivergencePct: number;
  updatedAt: number;
}

export function defaultDividendTerms(): DividendTermsConfig {
  return {
    confirmed: false,
    inSettlementQueue: false,
    snapshotTimeUtc8: '',
    basis: 'estimated',
    expectedDividendPct: 0,
    reduceOnlyWindowStartUtc8: '',
    reduceOnlyWindowEndUtc8: '',
    termsRevision: 0,
    confirmedAt: null,
    confirmedTermsHash: null,
  };
}

export function defaultBitgetKoruConfig(nowMs: number = Date.now()): BitgetKoruConfig {
  return {
    revision: 0,
    counterVenue: 'binance',
    makerVenue: 'binance',
    maxDeviationUsd: 5000,
    resumeDeviationUsd: 2000,
    hynixRatio: DEFAULT_HYNIX_RATIO,
    hynixSplitMode: 'split_50_50',
    lagDropPct: DEFAULT_LAG_DROP_PCT,
    minBitgetLagBufferPct: DEFAULT_MIN_BITGET_LAG_BUFFER_PCT,
    poolFaultPolicy: 'pause_all',
    totalCapitalUsd: 60_000,
    defaultSliceUsd: 5_000,
    maxSlippageBps: 25,
    maxChaseAttempts: 3,
    chaseWaitMs: 1_500,
    sliceIntervalSec: 1,
    maxSpreadBps: 80,
    maxBookAgeMs: 10_000,
    fees: { ...DEFAULT_FEES },
    caps: { ...DEFAULT_SWEET_SPOT_CAPS },
    dividendTerms: defaultDividendTerms(),
    fundingTrapThresholdBps: 25,
    warnCounterDivergencePct: 10,
    updatedAt: nowMs,
  };
}

export interface BookLevel {
  price: string;
  size: string;
}

export interface ContractRule {
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  venueSymbol: string;
  positionControlSide?: 'NONE' | 'SHORT' | 'LONG' | 'BOTH';
  tickSize: string;
  quantityStep: string;
  marketQuantityStep?: string;
  marketMinQuantity?: string;
  marketMaxQuantity?: string;
  minQuantity: string;
  maxQuantity: string;
  contractMultiplier: string;
  minNotionalUsd: string;
}

export interface BitgetKoruLegQuote {
  utaTiers?: true;
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  venueSymbol: string;
  tradingState?: string;
  bids: BookLevel[];
  asks: BookLevel[];
  bestBid: string | null;
  bestAsk: string | null;
  mid: string | null;
  spreadBps: number | null;
  markPrice: string | null;
  indexPrice: string | null;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  nextFundingTime: number | null;
  spec: ContractRule | null;
  tiers: LeverageTier[];
  tierSource: TierSource;
  bookSourceTs: number | null;
  bookReceivedAt: number | null;
  effectiveBookAt: number | null;
  error: string | null;
}

export interface FundingTrapInfo {
  active: boolean;
  severity: 'none' | 'warn' | 'critical';
  reason: string | null;
  nextSettlementUtc8: string | null;
  netCycleBps: number | null;
  netDailyBps: number | null;
  trappedSymbols: string[];
}

export interface BitgetKoruMarketView {
  refreshedAt: number | null;
  stale: boolean;
  koruDiscountRealizedPct: number | null;
  fundingTrap: FundingTrapInfo;
  legs: BitgetKoruLegQuote[];
  errors: string[];
}

export interface ExternalPositionInfo {
  venue: BitgetKoruVenue;
  uidMasked: string;
  symbol: BitgetKoruSymbol;
  side: 'long' | 'short';
  remoteQty: string;
  moduleOwnedQty: string;
  externalQty: string;
  notionalUsd: number;
  note: string;
}

export interface BitgetKoruAccountView {
  /** 此专户仍有旧单时，绑定换密钥前需要确认的原单范围。 */
  pendingReviewId?: string;
  conflictReview?: { id: string; orders: string[] };
  accountId: string;
  venue: BitgetKoruVenue;
  source: BitgetKoruAccountSource;
  label: string;
  enabled: boolean;
  configured: boolean;
  uidMasked: string | null;
  apiKeyMasked: string | null;
  accountMode: BinanceAccountMode | 'cross' | null;
  posMode: 'one-way' | 'hedge' | null;
  status: 'missing' | 'ready' | 'attention' | 'disabled' | 'capped' | 'active_token' | 'unavailable';
  attentionReason: string | null;
  equityUsd: number | null;
  availableUsd: number | null;
  imUsd: number | null;
  mmUsd: number | null;
  maxKoruSharesOverride: number | null;
  maxHynixUsdOverride: number | null;
  ownedQtyBySymbol: Record<BitgetKoruSymbol, string>;
  externalQtyBySymbol: Record<BitgetKoruSymbol, string>;
  sharedMainUidGroup: string | null;
  warnings: string[];
  error: string | null;
  updatedAt: number | null;
}

export interface BitgetKoruRiskView {
  bitgetEquityUsd: number;
  bitgetImUsd: number;
  bitgetMmUsd: number;
  bitgetKoruNotionalUsd: number;
  bitgetLagDropPct: number;
  preShockBufferPct: number | null;
  postShockBufferPct: number | null;
  minBitgetLagBufferPct: number;
  lagGuardStatus: LagGuardStatus;
  lagGuardReason: string | null;
  counterEquityUsd: number;
  counterImUsd: number;
  counterMmUsd: number;
  counterKoruNotionalUsd: number;
  tolerableBitgetDivergencePct: number | null;
  tolerableCounterDivergencePct: number | null;
  reduceOnlyWindowActive: boolean;
  externalPositionsDetected: ExternalPositionInfo[];
  gateBlockers: string[];
}

export interface BitgetKoruExposureView {
  koruBitgetLongShares: string;
  koruCounterShortShares: string;
  koruNetShares: string;
  skhynixBitgetShortShares: string;
  skhynixCounterLongShares: string;
  skhynixNetShares: string;
  skhyBitgetShortShares: string;
  skhyCounterLongShares: string;
  skhyNetShares: string;
  totalNotionalDriftUsd: number;
  balanced: boolean;
}

export interface CapitalPlanLegBreakdown {
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  side: 'buy' | 'sell';
  notionalUsd: number;
  shares: string;
  imUsd: number;
  mmUsd: number;
  maxLeverage: number;
  tierSource: TierSource;
  makerFeeBps: number;
  takerFeeBps: number;
}

export interface BitgetKoruCapitalPlan {
  totalCapitalUsd: number;
  counterVenue: CounterVenue;
  hynixRatio: number;
  hynixSplitMode: HynixSplitMode;
  recommendedBitgetUsd: number;
  recommendedCounterUsd: number;
  recommendedBitgetPct: number;
  recommendedCounterPct: number;
  safeMaxKoruUsd: number;
  safeMaxKoruShares: string;
  bindingConstraint: string;
  legsBreakdown: CapitalPlanLegBreakdown[];
  roundTripMakerFeeUsd: number;
  roundTripMakerTakerFeeUsd: number;
  roundTripTakerFeeUsd: number;
  expectedGrossDividendUsd: number;
}

export interface BitgetKoruOrderFill {
  tradeId: string;
  ordId: string;
  symbol: BitgetKoruSymbol;
  side: 'buy' | 'sell';
  qty: string;
  price: string;
  fee: string;
  feeCcy: string | null;
  ts: number;
}

export type BitgetKoruOrderStatus =
  | 'intent'
  | 'working'
  | 'partially_filled'
  | 'filled'
  | 'canceled'
  | 'expired'
  | 'rejected'
  | 'not_sent'
  | 'uncertain'
  | 'not_found_cleared';

export interface BitgetKoruOrderRecord {
  clOrdId: string;
  jobId: string;
  venue: BitgetKoruVenue;
  accountId: string;
  uid?: string;
  uidMasked?: string;
  role: BitgetKoruOrderRole;
  symbol: BitgetKoruSymbol;
  side: 'buy' | 'sell';
  orderType: 'post_only' | 'ioc' | 'market';
  reduceOnly: boolean;
  price: string;
  qty: string;
  remoteOrdId: string | null;
  status: BitgetKoruOrderStatus;
  filledQty: string;
  avgPx: string | null;
  fee: string;
  bookedFilledQty: string;
  bookedFee: string;
  /** 已记成交的精确 Σ(units(qty) × units(price))，按差额入账。 */
  bookedQuoteUnits?: string;
  makerClOrdId?: string;
  fillsByTradeId: Record<string, BitgetKoruOrderFill>;
  acceptedAt?: number;
  /** 同号异主后只有重新核实原单才能撤余，不随重启或失败查询清除。 */
  ownerConflict?: true;
  /** 仅保留非敏感绑定字段，供跨重启查撤核对。 */
  binding?: {
    source: BitgetKoruAccountSource;
    mode: BinanceAccountMode | 'cross';
    posMode: 'one-way' | 'hedge';
    uta: boolean;
    version?: number;
  };
  receiptConflict?: string;
  /** 只标记人工接管，保留原委托、冲突证据和未决状态。 */
  conflictHandoffId?: string;
  lastPossibleSendAt: number | null;
  consecutiveMisses: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BitgetKoruSettledBarrier {
  clOrdId: string;
  remoteOrdId: string | null;
  venue: BitgetKoruVenue;
  uid: string;
  symbol: BitgetKoruSymbol;
  side: 'buy' | 'sell';
  reduceOnly: boolean;
  orderType: 'post_only' | 'ioc' | 'market';
  tif: 'post_only' | 'ioc' | 'market';
  qty: string;
  price: string;
  filledQty?: string;
  settledAt: number;
}

export type BitgetKoruJobAction = 'open' | 'close' | 'rebalance' | 'repair' | 'reconcile' | 'handoff';
export type BitgetKoruJobStatus = 'running' | 'completed' | 'stopped' | 'failed' | 'attention';

export interface GroupProgress {
  completed: number;
  total: number;
  nextAt: number | null;
  pauseReason: string | null;
}

export interface ParallelProgress {
  makerVenue: 'binance' | 'bitget';
  maxDeviationUsd: number;
  resumeDeviationUsd: number;
  effectiveLimitUsd: number | null;
  deviationUsd: number | null;
  koru: GroupProgress;
  hynix: GroupProgress;
}

export interface BitgetKoruJob {
  parallel?: ParallelProgress;
  id: string;
  requestId: string;
  action: BitgetKoruJobAction;
  status: BitgetKoruJobStatus;
  message: string | null;
  targetKoruUsd: number | null;
  targetKoruShares: string | null;
  counterVenue: CounterVenue;
  l084Exempt: boolean;
  stopRequested: boolean;
  schedule?: { total: number; completed: number; intervalSec: number; nextAt: number | null };
  orders: BitgetKoruOrderRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface BitgetKoruPreviewLeg {
  venue: BitgetKoruVenue;
  accountId: string;
  uidMasked: string | null;
  symbol: BitgetKoruSymbol;
  side: 'buy' | 'sell';
  reduceOnly: boolean;
  orderType: 'post_only' | 'ioc' | 'market';
  shares: string;
  limitPrice: string;
  /** 开仓按允许滑点预留，平仓市价按已知最贵档估算。limitPrice 仍是确认时的一档锚点。 */
  budgetPrice?: string;
  notionalUsd: number;
  estimatedFeeUsd: number;
  role: BitgetKoruOrderRole;
}

export interface BitgetKoruPreview {
  parallel?: ParallelProgress;
  previewId: string;
  ok: boolean;
  action: 'open' | 'close' | 'rebalance' | 'repair';
  requestDigest: string;
  legs: BitgetKoruPreviewLeg[];
  sliceUsd?: number;
  sliceCount?: number;
  intervalSec?: number;
  totalKoruUsd: number;
  totalKoruShares: string;
  totalHynixUsd: number;
  estimatedFeeUsd: number;
  projectedRisk: BitgetKoruRiskView;
  warnings: string[];
  blockers: string[];
  l084Exempt: boolean;
  requiresTermsHash: string | null;
  expectedTermsRevision: number;
  generatedAt: number;
  expiresAt: number;
}

export interface BitgetKoruL205Claim {
  venue: BitgetKoruVenue;
  uid: string;
  environment?: string;
  accountSource: BitgetKoruAccountSource;
  symbols: string[];
  inFlight: boolean;
  attention: boolean;
  owning: boolean;
  qtyBySymbol: Record<string, string>;
}

export interface TradingAccountOption {
  venue: 'bitget' | 'binance';
  source: Exclude<BitgetKoruAccountSource, 'dedicated'>;
  uidMasked: string;
  accountMode: BinanceAccountMode | 'cross';
  importId: string;
  bound: boolean;
  cleanupPending?: boolean;
}

export interface BitgetKoruStateView {
  version: 1;
  updatedAt: number;
  degradedReason: string | null;
  config: BitgetKoruConfig;
  market: BitgetKoruMarketView;
  accounts: {
    bitget: BitgetKoruAccountView;
    binance: BitgetKoruAccountView;
    okx: BitgetKoruAccountView[];
    trading: TradingAccountOption[];
  };
  risk: BitgetKoruRiskView;
  exposure: BitgetKoruExposureView;
  capitalPlan: BitgetKoruCapitalPlan;
  desk?: import('./desk-model.ts').DeskView;
  activeJob: BitgetKoruJob | null;
  recentJobs: BitgetKoruJob[];
  ledgerBlocked: boolean;
  ledgerBlockedReason: string | null;
  blockedUids: string[];
  attentionAccounts: string[];
  tokenHolderUid: string | null;
}

export interface BitgetKoruTradeRequestRecord {
  requestId: string;
  operation: BitgetKoruOpName;
  subject: string;
  payloadHash: string;
  state: 'accepted' | 'rejected';
  rejectionCode: TradeRequestRejectionCode | null;
  responseJson: string;
  referenceKind: string;
  referenceId: string;
  acceptedAt: number;
}

export interface BitgetAccountLoadValue {
  credentialVersion?: number;
  uta?: true;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  uid?: string;
  label?: string;
}

export interface BinanceAccountLoadValue {
  credentialVersion?: number;
  apiKey: string;
  apiSecret: string;
  uid?: string;
  accountType?: BinanceAccountMode;
  label?: string;
}

export interface OkxAccountLoadValue {
  credentialVersion?: number;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  uid?: string;
  label?: string;
}

export interface BitgetKoruAccountLoader<T> {
  load: () => T | null;
}

export interface BitgetKoruWriteContext {
  requestId?: string;
  sessionId?: string;
  signal?: AbortSignal;
}

export type BitgetKoruMutationResult =
  | BitgetKoruStateView
  | { job: BitgetKoruJob | null; state: BitgetKoruStateView };

export interface BitgetKoruL205ConflictCheckParams {
  venue: BitgetKoruVenue;
  uid: string;
  symbols: string[];
}

/** hedge 为补齐已有持仓的缺腿，不受开仓熔断限制；缺省按新开仓处理。 */
export type BitgetKoruL205Purpose = 'new-risk' | 'hedge';

export interface BitgetKoruL205QuotaCheckParams {
  venue: BitgetKoruVenue;
  uid: string;
  symbol: string;
  notionalUsd: string;
  purpose?: BitgetKoruL205Purpose;
}

export interface BitgetKoruL205CheckResult {
  blocked: boolean;
  reason?: string;
}

export interface BitgetKoruEngineOptions {
  dataDir: string;
  store?: BitgetKoruStore;
  now?: () => number;
  /** 统一账户核仓的单调时钟，默认使用 performance.now()。 */
  monotonic?: () => number;
  fetch?: FetchLike;
  assertWriter?: () => void;
  notifyOnce?: (key: string, category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => boolean | void;
  notify?: (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => void;
  readKoruDiscountPct?: () => number | null;
  nativeBitget?: BitgetKoruAccountLoader<BitgetAccountLoadValue> | null;
  nativeBinance?: BitgetKoruAccountLoader<BinanceAccountLoadValue> | null;
  oilBinance?: BitgetKoruAccountLoader<BinanceAccountLoadValue> | null;
  nativeOkx?: BitgetKoruAccountLoader<OkxAccountLoadValue> | null;
  oilOkx?: BitgetKoruAccountLoader<OkxAccountLoadValue> | null;
  legacyOkxBlocker?: string | null;
  /** 仅在新开仓正式受理前复核；已受理任务的补腿和后续批次不得调用。 */
  openGate?: () => { code: 'loss_breaker_open' | 'loss_breaker_unknown'; message: string } | null;
  renewL205Quota?: (params: { key: string }) => boolean;
  checkL205Conflict?: (params: BitgetKoruL205ConflictCheckParams) => BitgetKoruL205CheckResult | Promise<BitgetKoruL205CheckResult>;
  checkL205Quota?: (params: BitgetKoruL205QuotaCheckParams) => BitgetKoruL205CheckResult | Promise<BitgetKoruL205CheckResult>;
  reserveL205Quota?: (params: BitgetKoruL205QuotaCheckParams & { key: string }) => BitgetKoruL205CheckResult | Promise<BitgetKoruL205CheckResult>;
  reserveL205QuotaGroup?: (params: {
    key: string;
    purpose?: BitgetKoruL205Purpose;
    moduleNotionalUsd: string;
    legs: { venue: BitgetKoruVenue; uid: string; symbol: string; notionalUsd: string }[];
  }) => BitgetKoruL205CheckResult | Promise<BitgetKoruL205CheckResult>;
  releaseL205Quota?: (params: { key: string }) => void | Promise<void>;
  readAssetReadOnlyKeys?: () => { bitgetApiKeys?: string[]; binanceApiKeys?: string[]; okxApiKeys?: string[] };
  settleTimeoutMs?: number;
  maxChaseAttempts?: number;
  chaseWaitMs?: number;
  handoffMinGapMs?: number;
  l039MissWindowMs?: number;
  l234WindowMs?: number;
}

/** 本地账本摘要，不读取凭据、计算预览或查询远端。 */
export interface FourLegOverview {
  busy: boolean;
  pendingOrders: number;
  attention: number;
  ownedAccounts: number;
  blocked: boolean;
}

export interface BitgetKoruEngine {
  overview(): FourLegOverview;
  stateView(): BitgetKoruStateView;
  performanceOrders?(): { orders: BitgetKoruOrderRecord[]; gap: boolean };
  refreshMarket(opts?: { force?: boolean; signal?: AbortSignal }): Promise<BitgetKoruStateView>;
  tickAuto(): Promise<void>;
  saveConfig(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<BitgetKoruStateView>;
  configureBitgetAccount(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<BitgetKoruStateView>;
  configureBinanceAccount(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<BitgetKoruStateView>;
  addOkxAccount(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<BitgetKoruStateView>;
  rotateOkxAccountCredentials(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<BitgetKoruStateView>;
  updateOkxAccount(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<BitgetKoruStateView>;
  removeOkxAccount(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<BitgetKoruStateView>;
  previewPlan?(input: Record<string, unknown>): { plan: import('./desk-model.ts').DeskPlan; capitalPlan: BitgetKoruCapitalPlan };
  previewOpen(input: unknown): Promise<BitgetKoruPreview>;
  previewClose(input: unknown): Promise<BitgetKoruPreview>;
  previewRebalance(input: unknown): Promise<BitgetKoruPreview>;
  previewRepair(input: unknown): Promise<BitgetKoruPreview>;
  executeOpen(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }>;
  executeClose(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }>;
  executeRebalance(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }>;
  executeRepair(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }>;
  stopJob(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob | null; state: BitgetKoruStateView }>;
  reconcile(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }>;
  handoff(input: Record<string, unknown>, context?: BitgetKoruWriteContext): Promise<{ job: BitgetKoruJob; state: BitgetKoruStateView }>;
  tradeRequest(op: string, requestId: string, subject?: string): Promise<BitgetKoruTradeRequestRecord | null>;
  l205Claims(): BitgetKoruL205Claim[];
  usesOilBinance(): boolean;
  usesOilOkx(): boolean;
  beginStop(): void;
  settled(): Promise<void>;
  close(): void;
}
