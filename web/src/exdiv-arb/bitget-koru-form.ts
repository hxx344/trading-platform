// Bitget 50× 跨所四腿 + 海力士保证金护盾纯函数工具（无 DOM 依赖，供页面与 Node 单测共用）。
// 与唯一契约真相源 src/exdiv-arb/bitget-koru/types.ts（含 previewId / expectedTermsRevision / expiresAt / risk.reduceOnlyWindowActive）1:1 对齐。

import type { ParallelProgress, TradingAccountOption } from '../../../src/exdiv-arb/bitget-koru/types.ts';
export type { ParallelProgress, TradingAccountOption };
export type MakerVenue = 'binance' | 'bitget';
export type OrderType = 'post_only' | 'ioc' | 'market';

export function orderTypeText(type: OrderType): string {
  return { post_only: 'Post-Only Maker', ioc: 'IOC 限价', market: 'MARKET 市价' }[type];
}

export function executionRoute(maker: MakerVenue): string {
  return maker === 'binance' ? 'Binance 挂单 → Bitget 市价对冲' : 'Bitget 挂单 → Binance 市价对冲';
}

export function executionPolicy(config: BitgetKoruConfig) {
  if (config.counterVenue !== 'binance') return {};
  return {
    counterVenue: config.counterVenue,
    makerVenue: config.makerVenue ?? 'binance',
    maxDeviationUsd: config.maxDeviationUsd ?? 5_000,
    resumeDeviationUsd: config.resumeDeviationUsd ?? 2_000,
  };
}

export type BitgetKoruVenue = 'bitget' | 'binance' | 'okx';
export type BitgetKoruSymbol = 'KORUUSDT' | 'SKHYNIXUSDT' | 'SKHYUSDT';
export type CounterVenue = 'binance' | 'okx';
export type HynixSplitMode = 'split_50_50' | 'skhynix_only' | 'skhy_only';
export type PoolFaultPolicy = 'pause_all' | 'isolate_faulty';
export type DividendBasis = 'estimated' | 'announced';
export type HandoffMode = 'flat_confirm' | 'sync_remote' | 'record_conflict';
export type RepairMode = 'reduce_residual' | 'hedge_missing';
export type BinanceAccountMode = 'standard' | 'portfolio-margin';
export type BitgetKoruAccountSource = 'dedicated' | 'native' | 'oil';
export type TierSource = 'venue' | 'fallback';
export type LagGuardStatus = 'ok' | 'warn' | 'blocked';
export type BitgetKoruAction = 'open' | 'close' | 'rebalance' | 'repair';
export type BitgetKoruJobAction = BitgetKoruAction | 'reconcile' | 'handoff';
export type BitgetKoruJobStatus = 'running' | 'completed' | 'stopped' | 'failed' | 'attention';
export type BitgetKoruOrderRole =
  | 'bk' | 'ck' | 'bs' | 'cs' | 'ba' | 'ca'
  | 'ok' | 'xk' | 'os' | 'xs' | 'oa' | 'xa'
  | 'rk' | 'rs' | 'ra'
  | 'qk' | 'qs' | 'qa';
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

export const KORU_SYMBOL: BitgetKoruSymbol = 'KORUUSDT';
export const SKHYNIX_SYMBOL: BitgetKoruSymbol = 'SKHYNIXUSDT';
export const SKHY_SYMBOL: BitgetKoruSymbol = 'SKHYUSDT';
export const ALL_SYMBOLS: readonly BitgetKoruSymbol[] = [KORU_SYMBOL, SKHYNIX_SYMBOL, SKHY_SYMBOL];

export const DEFAULT_LAG_DROP_PCT = 5.0;
export const MIN_LAG_DROP_PCT_FLOOR = 5.0;
export const DEFAULT_MIN_BITGET_LAG_BUFFER_PCT = 7.5;
export const MIN_BITGET_LAG_BUFFER_FLOOR_PCT = 6.0;
export const DEFAULT_HYNIX_RATIO = 1.5;
export const MAX_OKX_POOL_DEDICATED_ACCOUNTS = 16;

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

export interface BitgetKoruFees {
  bitgetMakerBps: number;
  bitgetTakerBps: number;
  binanceMakerBps: number;
  binanceTakerBps: number;
  okxMakerBps: number;
  okxTakerBps: number;
}

export interface BitgetKoruCaps {
  bitgetPerContractUsd: number;
  binanceHynixPerContractUsd: number;
  binanceKoruUsd: number;
  okxHynixPerContractUsd: number;
  okxKoruMaxShares: number;
}

export interface BitgetKoruDividendTerms {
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
  counterVenue: CounterVenue;
  makerVenue: MakerVenue;
  maxDeviationUsd: number;
  resumeDeviationUsd: number;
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
  fees: BitgetKoruFees;
  caps: BitgetKoruCaps;
  dividendTerms: BitgetKoruDividendTerms;
  fundingTrapThresholdBps: number;
  warnCounterDivergencePct: number;
  updatedAt: number;
}

export interface BookLevel {
  price: string;
  size: string;
}

export interface ContractRule {
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  venueSymbol: string;
  tickSize: string;
  quantityStep: string;
  minQuantity: string;
  maxQuantity: string;
  contractMultiplier: string;
  minNotionalUsd: string;
}

export interface LeverageTier {
  maxNotionalUsd: number | null;
  maxShares: number | null;
  maxLeverage: number;
  imr: number;
  mmr: number;
}

export interface BitgetKoruLegQuote {
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  venueSymbol: string;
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

export interface BitgetKoruFundingTrap {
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
  fundingTrap: BitgetKoruFundingTrap;
  legs: BitgetKoruLegQuote[];
  errors: string[];
}

export interface BitgetKoruExternalPosition {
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

export interface BitgetKoruAccountsView {
  trading?: TradingAccountOption[];
  bitget: BitgetKoruAccountView;
  binance: BitgetKoruAccountView;
  okx: BitgetKoruAccountView[];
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
  externalPositionsDetected: BitgetKoruExternalPosition[];
  gateBlockers: string[];
  reduceOnlyWindowActive: boolean;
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

export interface BitgetKoruLegBreakdown {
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
  legsBreakdown: BitgetKoruLegBreakdown[];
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
  orderType: OrderType;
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
  fillsByTradeId: Record<string, BitgetKoruOrderFill>;
  lastPossibleSendAt: number | null;
  consecutiveMisses: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BitgetKoruJob {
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
  parallel?: ParallelProgress;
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
  orderType: OrderType;
  shares: string;
  limitPrice: string;
  notionalUsd: number;
  estimatedFeeUsd: number;
  role: BitgetKoruOrderRole;
}

export interface BitgetKoruPreview {
  ok: boolean;
  action: BitgetKoruAction;
  previewId: string;
  requestDigest: string;
  expectedTermsRevision: number;
  expiresAt: number;
  legs: BitgetKoruPreviewLeg[];
  sliceUsd?: number;
  sliceCount?: number;
  parallel?: ParallelProgress;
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
  generatedAt: number;
}

export interface BitgetKoruStateView {
  version: 1;
  updatedAt: number;
  degradedReason: string | null;
  config: BitgetKoruConfig;
  market: BitgetKoruMarketView;
  accounts: BitgetKoruAccountsView;
  risk: BitgetKoruRiskView;
  exposure: BitgetKoruExposureView;
  capitalPlan: BitgetKoruCapitalPlan;
  desk?: import('../../../src/exdiv-arb/bitget-koru/desk-model.ts').DeskView;
  activeJob: BitgetKoruJob | null;
  recentJobs: BitgetKoruJob[];
  ledgerBlocked: boolean;
  ledgerBlockedReason: string | null;
  blockedUids: string[];
  attentionAccounts: string[];
  tokenHolderUid: string | null;
}

export const COUNTER_VENUE_LABELS: Record<CounterVenue, string> = {
  binance: 'Binance 单号（空 KORU + 多海力士）',
  okx: 'OKX 单号/多号池（空 KORU + 多海力士）',
};

export const HYNIX_SPLIT_LABELS: Record<HynixSplitMode, string> = {
  split_50_50: '50/50 拆 SKHYNIX + SKHY（锁双份甜点档）',
  skhynix_only: '仅 SKHYNIX',
  skhy_only: '仅 SKHY',
};

export const POOL_FAULT_POLICY_LABELS: Record<PoolFaultPolicy, string> = {
  pause_all: '保守暂停全池（任意异常冻结续批）',
  isolate_faulty: '隔离故障号（健康号继续轮转）',
};

export const DIVIDEND_BASIS_LABELS: Record<DividendBasis, string> = {
  estimated: '预估（estimated）',
  announced: '已公告（announced）',
};

export const LAG_GUARD_LABELS: Record<LagGuardStatus, string> = {
  ok: '护栏充足',
  warn: '接近下限',
  blocked: '已触发阻断',
};

export const ACTION_LABELS: Record<string, string> = {
  open: '四腿分批开仓',
  close: '四腿只减平仓',
  rebalance: '跨所净敞口只减调仓',
  repair: '残腿修复',
  reconcile: '原号核单',
  handoff: 'L233 人工交接',
};

export const JOB_STATUS_LABELS: Record<string, string> = {
  running: '执行中',
  completed: '已完成',
  attention: '待人工核对',
  failed: '失败',
  stopped: '已停止',
};

export const REPAIR_MODE_LABELS: Record<RepairMode, string> = {
  reduce_residual: '只减平残腿（优先减险 · L084）',
  hedge_missing: '补齐缺失对冲腿',
};

export const HANDOFF_MODE_LABELS: Record<HandoffMode, string> = {
  flat_confirm: '确认零仓零挂单后解除锁定',
  sync_remote: '按实仓下修单户归属',
  record_conflict: '登记原单冲突，保留隔离',
};

export const DIRECTION_GUARD_BANNER =
  '方向硬约束（不可反转）：Bitget 仅允许「多 KORUUSDT + 空海力士」，严禁在 Bitget 做空 KORUUSDT；对手所仅允许「空 KORU + 多海力士」。';

export function finiteNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function formatUsdAbs(v: unknown, digits = 2): string {
  const n = finiteNum(v);
  if (n === null) return '—';
  const abs = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return n < 0 && Math.abs(n) >= Math.pow(10, -digits) / 2 ? `-$${abs}` : `$${abs}`;
}

export function formatUsdSigned(v: unknown, digits = 2): string {
  const n = finiteNum(v);
  if (n === null) return '—';
  const fixed = Math.abs(n);
  const text = fixed.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  if (fixed < Math.pow(10, -digits) / 2) return `$${text}`;
  return `${n > 0 ? '+' : '-'}$${text}`;
}

export function formatUsdPrice(v: unknown, digits = 3): string {
  const n = finiteNum(v);
  if (n === null) return '—';
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function formatPct(v: unknown, digits = 2): string {
  const n = finiteNum(v);
  if (n === null) return '—';
  return `${n.toFixed(digits)}%`;
}

export function formatPctSigned(v: unknown, digits = 2): string {
  const n = finiteNum(v);
  if (n === null) return '—';
  const abs = Math.abs(n);
  if (abs < Math.pow(10, -digits) / 2) return `${abs.toFixed(digits)}%`;
  return `${n > 0 ? '+' : '-'}${abs.toFixed(digits)}%`;
}

export function formatBps(v: unknown, digits = 1): string {
  const n = finiteNum(v);
  if (n === null) return '—';
  const abs = Math.abs(n);
  if (abs < Math.pow(10, -digits) / 2) return `${abs.toFixed(digits)} bp`;
  return `${n > 0 ? '+' : '-'}${abs.toFixed(digits)} bp`;
}

export function formatShares(v: unknown, digits = 2): string {
  const n = finiteNum(v);
  if (n === null) return '—';
  const rounded = Object.is(n, -0) ? 0 : n;
  return rounded.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

export function formatLeverage(v: unknown): string {
  const n = finiteNum(v);
  if (n === null || n <= 0) return '—';
  return `${Number.isInteger(n) ? n : n.toFixed(1)}×`;
}

export function formatTimeUtc8(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const d = new Date(ms + 8 * 3_600_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm}:${ss} UTC+8`;
}

export function formatCapUsagePct(used: number | null | undefined, limit: number | null | undefined): number {
  const u = finiteNum(used);
  const l = finiteNum(limit);
  if (u === null || l === null || l <= 0) return 0;
  return Math.max(0, Math.min(100, (u / l) * 100));
}

export function capBarTone(used: number | null | undefined, limit: number | null | undefined): 'is-ok' | 'is-warn' | 'is-danger' {
  const pct = formatCapUsagePct(used, limit);
  if (pct >= 95) return 'is-danger';
  if (pct >= 75) return 'is-warn';
  return 'is-ok';
}

export function legReferencePrice(leg: BitgetKoruLegQuote | undefined): number | null {
  if (!leg) return null;
  return finiteNum(leg.indexPrice) ?? finiteNum(leg.markPrice) ?? finiteNum(leg.mid);
}

export function legTopTier(leg: BitgetKoruLegQuote): LeverageTier | null {
  return leg.tiers.length > 0 ? leg.tiers[0]! : null;
}

export function legTierSummary(tier: LeverageTier | null): string {
  if (!tier) return '—';
  if (tier.maxShares !== null && tier.maxShares > 0) return `≤ ${formatShares(tier.maxShares, 0)} 股`;
  if (tier.maxNotionalUsd !== null && tier.maxNotionalUsd > 0) return `≤ ${formatUsdAbs(tier.maxNotionalUsd, 0)}`;
  return '无限档';
}

export function legBookAgeMs(leg: BitgetKoruLegQuote, referenceNowMs: number): number | null {
  const ts = leg.effectiveBookAt ?? leg.bookReceivedAt ?? leg.bookSourceTs;
  if (ts === null || !Number.isFinite(ts)) return null;
  return Math.max(0, referenceNowMs - ts);
}

export function accountExternalPositionCount(account: BitgetKoruAccountView | null | undefined): number {
  if (!account) return 0;
  let count = 0;
  for (const sym of ALL_SYMBOLS) {
    const qty = finiteNum(account.externalQtyBySymbol[sym]);
    if (qty !== null && qty > 0) count += 1;
  }
  return count;
}

export function accountSymbolNotionalUsd(
  account: BitgetKoruAccountView | null | undefined,
  symbol: BitgetKoruSymbol,
  legs: readonly BitgetKoruLegQuote[],
): number {
  if (!account) return 0;
  const owned = finiteNum(account.ownedQtyBySymbol[symbol]) ?? 0;
  const ext = finiteNum(account.externalQtyBySymbol[symbol]) ?? 0;
  const totalQty = Math.abs(owned) + Math.abs(ext);
  if (totalQty <= 0) return 0;
  const leg = legs.find(l => l.venue === account.venue && l.symbol === symbol);
  const px = legReferencePrice(leg) ?? 0;
  return totalQty * px;
}

export function accountMaxContractNotionalUsd(
  account: BitgetKoruAccountView | null | undefined,
  legs: readonly BitgetKoruLegQuote[],
): number {
  if (!account) return 0;
  return Math.max(...ALL_SYMBOLS.map(sym => accountSymbolNotionalUsd(account, sym, legs)));
}

export function accountKoruTotalShares(account: BitgetKoruAccountView | null | undefined): number {
  if (!account) return 0;
  const owned = Math.abs(finiteNum(account.ownedQtyBySymbol[KORU_SYMBOL]) ?? 0);
  const ext = Math.abs(finiteNum(account.externalQtyBySymbol[KORU_SYMBOL]) ?? 0);
  return owned + ext;
}

export function normalizeFundingTrap(trap: BitgetKoruFundingTrap | null | undefined): {
  active: boolean;
  severity: 'none' | 'warn' | 'critical';
  reason: string;
  nextSettlementUtc8: string;
  netCycleBps: number | null;
  netDailyBps: number | null;
  trappedSymbols: string[];
} {
  if (!trap) {
    return {
      active: false,
      severity: 'none',
      reason: '',
      nextSettlementUtc8: '冬令时 08:00 UTC+8（00:00 UTC）',
      netCycleBps: null,
      netDailyBps: null,
      trappedSymbols: [],
    };
  }
  const active = Boolean(trap.active);
  return {
    active,
    severity: trap.severity ?? (active ? 'warn' : 'none'),
    reason: trap.reason ?? (active
      ? '检测到除息前冬令时 08:00 UTC+8 负资金费陷阱风险：请核对对手所资金费率、结算周期与预计拖累后再执行开仓。'
      : ''),
    nextSettlementUtc8: trap.nextSettlementUtc8 || '冬令时 08:00 UTC+8（00:00 UTC）',
    netCycleBps: finiteNum(trap.netCycleBps),
    netDailyBps: finiteNum(trap.netDailyBps),
    trappedSymbols: Array.isArray(trap.trappedSymbols) ? trap.trappedSymbols : [],
  };
}

// 纯 JS SHA-256（FIPS 180-4），与后端 pricing.ts computeDividendTermsHash 完全一致，
// 在纯 HTTP 内网环境无 crypto.subtle 时也可同步计算 16 位条款摘要。
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256HexUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
}

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;

export function computeDividendTermsHash(
  terms: Pick<
    BitgetKoruDividendTerms,
    | 'inSettlementQueue'
    | 'snapshotTimeUtc8'
    | 'basis'
    | 'expectedDividendPct'
    | 'perShareUsd'
    | 'reduceOnlyWindowStartUtc8'
    | 'reduceOnlyWindowEndUtc8'
  >,
): string {
  const payload = JSON.stringify({
    inSettlementQueue: Boolean(terms.inSettlementQueue),
    snapshotTimeUtc8: terms.snapshotTimeUtc8.trim(),
    basis: terms.basis,
    expectedDividendPct: round4(Number(terms.expectedDividendPct) || 0),
    ...(terms.perShareUsd ? { perShareUsd: terms.perShareUsd } : {}),
    reduceOnlyWindowStartUtc8: terms.reduceOnlyWindowStartUtc8.trim(),
    reduceOnlyWindowEndUtc8: terms.reduceOnlyWindowEndUtc8.trim(),
  });
  return sha256HexUtf8(payload).slice(0, 16);
}

/** 严格解析 UTC+8 时间串（防 02-31 滚月），支持 YYYY-MM-DD HH:mm[:ss] 或含时区 ISO 串。 */
export function parseUtc8TimestampStrict(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const iso = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(text);
    if (!iso || parseUtc8TimestampStrict(iso[1]!) === null) return null;
    const parsed = Date.parse(text.replace(' ', 'T'));
    return Number.isFinite(parsed) ? parsed : null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return null;
  const y = Number(match[1]);
  const mo = Number(match[2]);
  const d = Number(match[3]);
  const hh = Number(match[4]);
  const mm = Number(match[5]);
  const ss = Number(match[6] ?? '0');
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return null;
  }
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] ?? '00'}+08:00`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface DividendTermsDraft {
  inSettlementQueue: boolean;
  snapshotTimeUtc8: string;
  basis: DividendBasis;
  expectedDividendPct: string;
  perShareUsd?: string;
  reduceOnlyWindowStartUtc8: string;
  reduceOnlyWindowEndUtc8: string;
  confirmed: boolean;
}

export interface BitgetKoruConfigDraft {
  revision: number;
  counterVenue: CounterVenue;
  makerVenue: MakerVenue;
  maxDeviationUsd: string;
  resumeDeviationUsd: string;
  hynixRatio: string;
  hynixSplitMode: HynixSplitMode;
  lagDropPct: string;
  minBitgetLagBufferPct: string;
  poolFaultPolicy: PoolFaultPolicy;
  totalCapitalUsd: string;
  defaultSliceUsd: string;
  maxSlippageBps: string;
  maxChaseAttempts: string;
  chaseWaitMs: string;
  sliceIntervalSec: string;
  maxSpreadBps: string;
  maxBookAgeMs: string;
  bitgetMakerBps: string;
  bitgetTakerBps: string;
  binanceMakerBps: string;
  binanceTakerBps: string;
  okxMakerBps: string;
  okxTakerBps: string;
  bitgetPerContractUsd: string;
  binanceHynixPerContractUsd: string;
  binanceKoruUsd: string;
  okxHynixPerContractUsd: string;
  okxKoruMaxShares: string;
  fundingTrapThresholdBps: string;
  warnCounterDivergencePct: string;
  dividendTerms: DividendTermsDraft;
}

export function configToDraft(config: BitgetKoruConfig): BitgetKoruConfigDraft {
  const t = config.dividendTerms;
  return {
    revision: config.revision ?? 0,
    counterVenue: config.counterVenue ?? 'binance',
    makerVenue: config.makerVenue ?? 'binance',
    maxDeviationUsd: String(config.maxDeviationUsd ?? 5_000),
    resumeDeviationUsd: String(config.resumeDeviationUsd ?? 2_000),
    hynixRatio: String(config.hynixRatio ?? DEFAULT_HYNIX_RATIO),
    hynixSplitMode: config.hynixSplitMode ?? 'split_50_50',
    lagDropPct: String(config.lagDropPct ?? DEFAULT_LAG_DROP_PCT),
    minBitgetLagBufferPct: String(config.minBitgetLagBufferPct ?? DEFAULT_MIN_BITGET_LAG_BUFFER_PCT),
    poolFaultPolicy: config.poolFaultPolicy ?? 'pause_all',
    totalCapitalUsd: String(config.totalCapitalUsd ?? 60_000),
    defaultSliceUsd: String(config.defaultSliceUsd ?? 5_000),
    maxSlippageBps: String(config.maxSlippageBps ?? 25),
    maxChaseAttempts: String(config.maxChaseAttempts ?? 3),
    chaseWaitMs: String(config.chaseWaitMs ?? 1_500),
    sliceIntervalSec: String(config.sliceIntervalSec ?? 1),
    maxSpreadBps: String(config.maxSpreadBps ?? 80),
    maxBookAgeMs: String(config.maxBookAgeMs ?? 10_000),
    bitgetMakerBps: String(config.fees?.bitgetMakerBps ?? DEFAULT_FEES.bitgetMakerBps),
    bitgetTakerBps: String(config.fees?.bitgetTakerBps ?? DEFAULT_FEES.bitgetTakerBps),
    binanceMakerBps: String(config.fees?.binanceMakerBps ?? DEFAULT_FEES.binanceMakerBps),
    binanceTakerBps: String(config.fees?.binanceTakerBps ?? DEFAULT_FEES.binanceTakerBps),
    okxMakerBps: String(config.fees?.okxMakerBps ?? DEFAULT_FEES.okxMakerBps),
    okxTakerBps: String(config.fees?.okxTakerBps ?? DEFAULT_FEES.okxTakerBps),
    bitgetPerContractUsd: String(config.caps?.bitgetPerContractUsd ?? DEFAULT_SWEET_SPOT_CAPS.bitgetPerContractUsd),
    binanceHynixPerContractUsd: String(config.caps?.binanceHynixPerContractUsd ?? DEFAULT_SWEET_SPOT_CAPS.binanceHynixPerContractUsd),
    binanceKoruUsd: String(config.caps?.binanceKoruUsd ?? DEFAULT_SWEET_SPOT_CAPS.binanceKoruUsd),
    okxHynixPerContractUsd: String(config.caps?.okxHynixPerContractUsd ?? DEFAULT_SWEET_SPOT_CAPS.okxHynixPerContractUsd),
    okxKoruMaxShares: String(config.caps?.okxKoruMaxShares ?? DEFAULT_SWEET_SPOT_CAPS.okxKoruMaxShares),
    fundingTrapThresholdBps: String(config.fundingTrapThresholdBps ?? 25),
    warnCounterDivergencePct: String(config.warnCounterDivergencePct ?? 10),
    dividendTerms: {
      inSettlementQueue: Boolean(t?.inSettlementQueue),
      snapshotTimeUtc8: t?.snapshotTimeUtc8 ?? '',
      basis: t?.basis === 'announced' ? 'announced' : 'estimated',
      perShareUsd: String(t?.perShareUsd ?? ''),
      expectedDividendPct: String(t?.expectedDividendPct ?? 0),
      reduceOnlyWindowStartUtc8: t?.reduceOnlyWindowStartUtc8 ?? '',
      reduceOnlyWindowEndUtc8: t?.reduceOnlyWindowEndUtc8 ?? '',
      confirmed: Boolean(t?.confirmed),
    },
  };
}

/** 仅比较影响派息队列门禁的 6 个条款字段；任一变化均须先保存（confirmed: false）再二次确认。 */
export function isDividendTermsContentChanged(
  draft: DividendTermsDraft,
  serverTerms: BitgetKoruDividendTerms,
): boolean {
  if (draft.inSettlementQueue !== Boolean(serverTerms.inSettlementQueue)) return true;
  if (draft.snapshotTimeUtc8.trim() !== (serverTerms.snapshotTimeUtc8 ?? '').trim()) return true;
  if (draft.basis !== (serverTerms.basis === 'announced' ? 'announced' : 'estimated')) return true;
  if ((draft.perShareUsd ?? '').trim() !== String(serverTerms.perShareUsd ?? '')) return true;
  if (draft.expectedDividendPct.trim() !== String(serverTerms.expectedDividendPct ?? 0)) return true;
  if (draft.reduceOnlyWindowStartUtc8.trim() !== (serverTerms.reduceOnlyWindowStartUtc8 ?? '').trim()) return true;
  if (draft.reduceOnlyWindowEndUtc8.trim() !== (serverTerms.reduceOnlyWindowEndUtc8 ?? '').trim()) return true;
  return false;
}

export function isConfigDraftDirty(draft: BitgetKoruConfigDraft, config: BitgetKoruConfig): boolean {
  const base = configToDraft(config);
  if (draft.dividendTerms.confirmed !== base.dividendTerms.confirmed) return true;
  if (isDividendTermsContentChanged(draft.dividendTerms, config.dividendTerms)) return true;
  const keys: readonly (Exclude<keyof BitgetKoruConfigDraft, 'revision' | 'dividendTerms'>)[] = [
    'counterVenue', 'makerVenue', 'maxDeviationUsd', 'resumeDeviationUsd',
    'hynixRatio', 'hynixSplitMode', 'lagDropPct', 'minBitgetLagBufferPct',
    'poolFaultPolicy', 'totalCapitalUsd', 'defaultSliceUsd', 'maxSlippageBps', 'maxChaseAttempts',
    'chaseWaitMs', 'sliceIntervalSec', 'maxSpreadBps', 'maxBookAgeMs',
    'bitgetMakerBps', 'bitgetTakerBps', 'binanceMakerBps', 'binanceTakerBps',
    'okxMakerBps', 'okxTakerBps', 'bitgetPerContractUsd', 'binanceHynixPerContractUsd',
    'binanceKoruUsd', 'okxHynixPerContractUsd', 'okxKoruMaxShares',
    'fundingTrapThresholdBps', 'warnCounterDivergencePct',
  ];
  return keys.some(k => String(draft[k]).trim() !== String(base[k]).trim());
}

/** 只减仍可在条款未确认时预览，但不能把未保存的新执行方式误作已生效。 */
export function routeDirty(draft: BitgetKoruConfigDraft, config: BitgetKoruConfig): boolean {
  const base = configToDraft(config);
  return draft.counterVenue !== base.counterVenue || (base.counterVenue === 'binance'
    && (draft.makerVenue !== base.makerVenue || draft.maxDeviationUsd.trim() !== base.maxDeviationUsd
      || draft.resumeDeviationUsd.trim() !== base.resumeDeviationUsd));
}

export function dividendTermsGateStatus(
  terms: BitgetKoruDividendTerms | null | undefined,
  draft?: DividendTermsDraft | null,
  reduceOnlyWindowActive = false,
  nowMs = Date.now(),
): {
  code: 'confirmed' | 'pending' | 'reconfirm_needed' | 'reduce_only_window' | 'expired';
  label: string;
  tone: 'ok' | 'warn' | 'danger';
  canOpen: boolean;
  detail: string;
} {
  if (reduceOnlyWindowActive) {
    return {
      code: 'reduce_only_window',
      label: '只减窗口中',
      tone: 'danger',
      canOpen: false,
      detail: '当前处于 Bitget reduce-only 只减窗口（risk.reduceOnlyWindowActive），禁止新开仓/加仓；只减平仓与减险修复按 L084 不受阻断。',
    };
  }
  if (!terms) {
    return {
      code: 'pending',
      label: '待确认',
      tone: 'warn',
      canOpen: false,
      detail: '尚未读取到派息队列条款，实盘开仓已阻断。',
    };
  }
  if (draft && isDividendTermsContentChanged(draft, terms)) {
    return {
      code: 'reconfirm_needed',
      label: '条款已改需先保存',
      tone: 'warn',
      canOpen: false,
      detail: '条款内容已编辑，已清除确认状态。请先点击「保存条款」（提交 confirmed: false），保存后再点击「核实并确认派息条款」。',
    };
  }
  if (terms.snapshotTimeUtc8.trim() && (parseUtc8TimestampStrict(terms.snapshotTimeUtc8) ?? 0) <= nowMs) {
    return {
      code: 'expired',
      label: '快照已失效',
      tone: 'danger',
      canOpen: false,
      detail: '请填写下一次有效派息快照时间，保存并重新核实条款。只减平仓、只减调仓和减险修复仍可用。',
    };
  }
  if (!terms.inSettlementQueue || !terms.confirmed || !terms.snapshotTimeUtc8.trim()
    || terms.confirmedTermsHash !== computeDividendTermsHash(terms)) {
    return {
      code: 'pending',
      label: '待确认',
      tone: 'warn',
      canOpen: false,
      detail: !terms.inSettlementQueue
        ? '当前未标记 KORUUSDT 位于现金股息结算队列内，请勾选并保存条款后再确认。'
        : !terms.snapshotTimeUtc8.trim()
          ? '缺少派息快照时间（UTC+8），请填写并保存条款后再确认。'
          : '条款已保存但尚未完成二次核实确认，请勾选核实框并点击「核实并确认派息条款」。',
    };
  }
  return {
    code: 'confirmed',
    label: '已确认',
    tone: 'ok',
    canOpen: true,
    detail: `已绑定快照 ${terms.snapshotTimeUtc8}（${DIVIDEND_BASIS_LABELS[terms.basis]}，预期派息率 ${formatPct(terms.expectedDividendPct)}，修订 v${terms.termsRevision}，摘要 ${terms.confirmedTermsHash}）。`,
  };
}

function parseFinite(raw: string, label: string, min: number, max: number): { value: number } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: `${label}不能为空` };
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return { error: `${label}必须为有效数字` };
  if (n < min || n > max) return { error: `${label}须在 ${min} 至 ${max} 之间` };
  return { value: n };
}

export function validateDividendTermsDraft(
  terms: DividendTermsDraft,
  opts: { requireConfirmable?: boolean } = {},
): {
  dividendTerms: Pick<
    BitgetKoruDividendTerms,
    | 'inSettlementQueue'
    | 'snapshotTimeUtc8'
    | 'basis'
    | 'expectedDividendPct'
    | 'perShareUsd'
    | 'reduceOnlyWindowStartUtc8'
    | 'reduceOnlyWindowEndUtc8'
    | 'confirmed'
  >;
} | { error: string } {
  const perShare = terms.perShareUsd?.trim() ? Number(terms.perShareUsd) : null;
  if (perShare !== null && (!Number.isFinite(perShare) || perShare <= 0 || perShare > 10000)) return { error: '每股派息金额无效' };
  const pct = parseFinite(terms.expectedDividendPct, '预期派息率（%）', 0, 100);
  if ('error' in pct) return pct;
  if (terms.snapshotTimeUtc8.trim() && parseUtc8TimestampStrict(terms.snapshotTimeUtc8) === null) {
    return { error: '派息快照时间格式无效，请填写有效的 UTC+8 日期和时间' };
  }
  const startStr = terms.reduceOnlyWindowStartUtc8.trim();
  const endStr = terms.reduceOnlyWindowEndUtc8.trim();
  let startMs: number | null = null;
  let endMs: number | null = null;
  if (startStr) {
    startMs = parseUtc8TimestampStrict(startStr);
    if (startMs === null) return { error: 'reduce-only 起始时间格式无效（须为有效 UTC+8 时间，如 2026-12-29 04:30）' };
  }
  if (endStr) {
    endMs = parseUtc8TimestampStrict(endStr);
    if (endMs === null) return { error: 'reduce-only 结束时间格式无效（须为有效 UTC+8 时间，如 2026-12-29 06:00）' };
  }
  if (startMs !== null && endMs !== null && startMs > endMs) {
    return { error: 'reduce-only 起始时间不得晚于结束时间' };
  }
  if (opts.requireConfirmable) {
    if (!terms.inSettlementQueue) return { error: '确认派息条款前，必须勾选「KORUUSDT 已在现金股息结算队列内」' };
    if (!terms.snapshotTimeUtc8.trim()) return { error: '确认派息条款前，必须填写快照时间（UTC+8）' };
  }
  return {
    dividendTerms: {
      inSettlementQueue: terms.inSettlementQueue,
      snapshotTimeUtc8: terms.snapshotTimeUtc8.trim(),
      basis: terms.basis,
      expectedDividendPct: pct.value,
      perShareUsd: perShare,
      reduceOnlyWindowStartUtc8: startStr,
      reduceOnlyWindowEndUtc8: endStr,
      confirmed: opts.requireConfirmable ? true : false,
    },
  };
}

export function deviationError(max: unknown, resume: unknown): string | null {
  const limit = finiteNum(max);
  const threshold = finiteNum(resume);
  if (limit == null || threshold == null) return '请填写有效的偏离上限和恢复阈值';
  return threshold >= 0 && threshold < limit ? null : '恢复阈值须大于或等于 0 且小于偏离上限';
}

export function validateConfigPayload(payload: Partial<BitgetKoruConfig>): string | null {
  if (payload.counterVenue !== 'binance' && payload.counterVenue !== 'okx') {
    return '对手所仅支持 binance 或 okx';
  }
  if (payload.makerVenue !== undefined && payload.makerVenue !== 'bitget' && payload.makerVenue !== 'binance') {
    return '只挂单交易所仅支持 Binance 或 Bitget';
  }
  const { maxDeviationUsd = 5_000, resumeDeviationUsd = 2_000 } = payload;
  if (!Number.isFinite(maxDeviationUsd) || !Number.isFinite(resumeDeviationUsd)) return '偏离上限与恢复阈值须为有效数字';
  const error = deviationError(maxDeviationUsd, resumeDeviationUsd);
  if (error) return error;
  if (payload.hynixSplitMode !== 'split_50_50' && payload.hynixSplitMode !== 'skhynix_only' && payload.hynixSplitMode !== 'skhy_only') {
    return '海力士拆分模式无效';
  }
  if (payload.poolFaultPolicy !== 'pause_all' && payload.poolFaultPolicy !== 'isolate_faulty') {
    return '账户池故障策略无效';
  }
  if (typeof payload.lagDropPct !== 'number' || !Number.isFinite(payload.lagDropPct) || payload.lagDropPct < MIN_LAG_DROP_PCT_FLOOR || payload.lagDropPct > 30) {
    return `滞后冲击跌幅不得低于 ${MIN_LAG_DROP_PCT_FLOOR.toFixed(1)}% 且不得超过 30%`;
  }
  if (
    typeof payload.minBitgetLagBufferPct !== 'number'
    || !Number.isFinite(payload.minBitgetLagBufferPct)
    || payload.minBitgetLagBufferPct < MIN_BITGET_LAG_BUFFER_FLOOR_PCT
    || payload.minBitgetLagBufferPct > 50
  ) {
    return `Bitget 最低滞后缓冲阈值不得低于 ${MIN_BITGET_LAG_BUFFER_FLOOR_PCT.toFixed(1)}% 且不得超过 50%`;
  }
  if (payload.minBitgetLagBufferPct <= payload.lagDropPct) {
    return 'Bitget 最低滞后缓冲阈值必须大于冲击跌幅（保证扣冲击后仍有正安全垫）';
  }
  if (typeof payload.hynixRatio !== 'number' || !Number.isFinite(payload.hynixRatio) || payload.hynixRatio < 0 || payload.hynixRatio > 4) {
    return '海力士保证金护盾比例须在 0 至 4 之间';
  }
  if (typeof payload.totalCapitalUsd !== 'number' || payload.totalCapitalUsd <= 0) {
    return '总本金须大于 0';
  }
  if (typeof payload.defaultSliceUsd !== 'number' || payload.defaultSliceUsd <= 0) {
    return '单批开仓金额须大于 0';
  }
  const t = payload.dividendTerms;
  if (t && t.confirmed) {
    if (!t.inSettlementQueue) return '确认派息条款时，必须勾选「KORUUSDT 已在现金股息结算队列内」';
    if (!t.snapshotTimeUtc8.trim()) return '确认派息条款时，必须填写快照时间（如 2026-12-29 05:00 UTC+8）';
  }
  return null;
}

export interface ConfigSavePayload extends Omit<BitgetKoruConfig, 'revision' | 'updatedAt' | 'dividendTerms'> {
  dividendTerms?: Pick<
    BitgetKoruDividendTerms,
    | 'inSettlementQueue'
    | 'snapshotTimeUtc8'
    | 'basis'
    | 'expectedDividendPct'
    | 'perShareUsd'
    | 'reduceOnlyWindowStartUtc8'
    | 'reduceOnlyWindowEndUtc8'
    | 'confirmed'
  >;
}

export function parseConfigDraft(
  draft: BitgetKoruConfigDraft,
  opts: { includeDividendTerms?: boolean; forceTermsUnconfirmed?: boolean } = {},
): { payload: ConfigSavePayload } | { error: string } {
  const thresholdError = deviationError(draft.maxDeviationUsd, draft.resumeDeviationUsd);
  if (thresholdError) return { error: thresholdError };
  const numChecks = [
    ['hynixRatio', parseFinite(draft.hynixRatio, '海力士护盾比例', 0, 4)],
    ['lagDropPct', parseFinite(draft.lagDropPct, '滞后冲击跌幅（%）', MIN_LAG_DROP_PCT_FLOOR, 30)],
    ['minBitgetLagBufferPct', parseFinite(draft.minBitgetLagBufferPct, 'Bitget 最低滞后缓冲（%）', MIN_BITGET_LAG_BUFFER_FLOOR_PCT, 50)],
    ['totalCapitalUsd', parseFinite(draft.totalCapitalUsd, '总本金（USD）', 100, 10_000_000)],
    ['defaultSliceUsd', parseFinite(draft.defaultSliceUsd, '单批金额（USD）', 50, 500_000)],
    ['maxSlippageBps', parseFinite(draft.maxSlippageBps, '最大滑点（bp）', 1, 500)],
    ['maxChaseAttempts', parseFinite(draft.maxChaseAttempts, '最大追价次数', 0, 50)],
    ['chaseWaitMs', parseFinite(draft.chaseWaitMs, '追价等待（ms）', 100, 30_000)],
    ['sliceIntervalSec', parseFinite(draft.sliceIntervalSec, '批间冷却（秒）', 0, 3600)],
    ['maxSpreadBps', parseFinite(draft.maxSpreadBps, '最大盘口价差（bp）', 1, 500)],
    ['maxBookAgeMs', parseFinite(draft.maxBookAgeMs, '最大盘口时效（ms）', 500, 60_000)],
    ['bitgetMakerBps', parseFinite(draft.bitgetMakerBps, 'Bitget Maker 费率（bp）', -10, 50)],
    ['bitgetTakerBps', parseFinite(draft.bitgetTakerBps, 'Bitget Taker 费率（bp）', 0, 50)],
    ['binanceMakerBps', parseFinite(draft.binanceMakerBps, 'Binance Maker 费率（bp）', -10, 50)],
    ['binanceTakerBps', parseFinite(draft.binanceTakerBps, 'Binance Taker 费率（bp）', 0, 50)],
    ['okxMakerBps', parseFinite(draft.okxMakerBps, 'OKX Maker 费率（bp）', -10, 50)],
    ['okxTakerBps', parseFinite(draft.okxTakerBps, 'OKX Taker 费率（bp）', 0, 50)],
    ['bitgetPerContractUsd', parseFinite(draft.bitgetPerContractUsd, 'Bitget 单合约硬帽（USD）', 1_000, 5_000_000)],
    ['binanceHynixPerContractUsd', parseFinite(draft.binanceHynixPerContractUsd, 'Binance 海力士单合约硬帽（USD）', 1_000, 5_000_000)],
    ['binanceKoruUsd', parseFinite(draft.binanceKoruUsd, 'Binance KORU 硬帽（USD）', 1_000, 5_000_000)],
    ['okxHynixPerContractUsd', parseFinite(draft.okxHynixPerContractUsd, 'OKX 海力士单合约硬帽（USD）', 1_000, 5_000_000)],
    ['okxKoruMaxShares', parseFinite(draft.okxKoruMaxShares, 'OKX KORU 硬帽（股）', 100, 500_000)],
    ['fundingTrapThresholdBps', parseFinite(draft.fundingTrapThresholdBps, '资金费陷阱阈值（bp）', 1, 500)],
    ['warnCounterDivergencePct', parseFinite(draft.warnCounterDivergencePct, '对手所偏离告警阈值（%）', 1, 100)],
  ] as const;

  const values: Record<string, number> = {};
  for (const [key, res] of numChecks) {
    if ('error' in res) return res;
    values[key] = res.value;
  }

  if (values.sliceIntervalSec > 0 && values.sliceIntervalSec < 0.1) return { error: '批间冷却须为 0 或 0.1 至 3600 秒' };
  let dividendTermsPayload: ConfigSavePayload['dividendTerms'];
  if (opts.includeDividendTerms !== false) {
    const validatedTerms = validateDividendTermsDraft(draft.dividendTerms, { requireConfirmable: false });
    if ('error' in validatedTerms) return validatedTerms;
    dividendTermsPayload = {
      ...validatedTerms.dividendTerms,
      confirmed: opts.forceTermsUnconfirmed ? false : draft.dividendTerms.confirmed,
    };
  }

  const payload: ConfigSavePayload = {
    counterVenue: draft.counterVenue,
    makerVenue: draft.makerVenue,
    maxDeviationUsd: Number(draft.maxDeviationUsd),
    resumeDeviationUsd: Number(draft.resumeDeviationUsd),
    hynixRatio: values.hynixRatio!,
    hynixSplitMode: draft.hynixSplitMode,
    lagDropPct: values.lagDropPct!,
    minBitgetLagBufferPct: values.minBitgetLagBufferPct!,
    poolFaultPolicy: draft.poolFaultPolicy,
    totalCapitalUsd: values.totalCapitalUsd!,
    defaultSliceUsd: values.defaultSliceUsd!,
    maxSlippageBps: values.maxSlippageBps!,
    maxChaseAttempts: Math.floor(values.maxChaseAttempts!),
    chaseWaitMs: Math.floor(values.chaseWaitMs!),
    sliceIntervalSec: values.sliceIntervalSec!,
    maxSpreadBps: values.maxSpreadBps!,
    maxBookAgeMs: Math.floor(values.maxBookAgeMs!),
    fees: {
      bitgetMakerBps: values.bitgetMakerBps!,
      bitgetTakerBps: values.bitgetTakerBps!,
      binanceMakerBps: values.binanceMakerBps!,
      binanceTakerBps: values.binanceTakerBps!,
      okxMakerBps: values.okxMakerBps!,
      okxTakerBps: values.okxTakerBps!,
    },
    caps: {
      bitgetPerContractUsd: values.bitgetPerContractUsd!,
      binanceHynixPerContractUsd: values.binanceHynixPerContractUsd!,
      binanceKoruUsd: values.binanceKoruUsd!,
      okxHynixPerContractUsd: values.okxHynixPerContractUsd!,
      okxKoruMaxShares: Math.floor(values.okxKoruMaxShares!),
    },
    ...(dividendTermsPayload ? { dividendTerms: dividendTermsPayload } : {}),
    fundingTrapThresholdBps: values.fundingTrapThresholdBps!,
    warnCounterDivergencePct: values.warnCounterDivergencePct!,
  };

  const err = validateConfigPayload(payload as Partial<BitgetKoruConfig>);
  if (err) return { error: err };
  return { payload };
}

/** 构造两步派息条款保存请求（confirmed: false）。 */
export function buildSaveTermsPayload(
  requestId: string,
  expectedRevision: number,
  draft: DividendTermsDraft,
): { payload: Record<string, unknown> & { requestId: string } } | { error: string } {
  const checked = validateDividendTermsDraft(draft, { requireConfirmable: false });
  if ('error' in checked) return checked;
  return {
    payload: {
      requestId,
      expectedRevision,
      dividendTerms: { ...checked.dividendTerms, confirmed: false },
    },
  };
}

/** 构造两步派息条款二次确认请求（仅允许在条款内容已保存且无未保存改动时调用）。 */
export function buildConfirmTermsPayload(
  requestId: string,
  expectedRevision: number,
  serverTerms: BitgetKoruDividendTerms,
  nowMs = Date.now(),
): { payload: Record<string, unknown> & { requestId: string }; expectedTermsHash: string } | { error: string } {
  if (!serverTerms.inSettlementQueue) {
    return { error: '请先勾选「KORUUSDT 处于现金股息结算队列内」并点击「保存条款」' };
  }
  if (!serverTerms.snapshotTimeUtc8.trim()) {
    return { error: '请先填写派息快照时间（UTC+8）并点击「保存条款」' };
  }
  if ((parseUtc8TimestampStrict(serverTerms.snapshotTimeUtc8) ?? 0) <= nowMs) {
    return { error: '快照已失效，请填写下一次派息快照时间，保存后重新确认' };
  }
  const expectedTermsHash = computeDividendTermsHash(serverTerms);
  return {
    expectedTermsHash,
    payload: {
      requestId,
      expectedRevision,
      dividendTerms: {
        inSettlementQueue: serverTerms.inSettlementQueue,
        snapshotTimeUtc8: serverTerms.snapshotTimeUtc8.trim(),
        basis: serverTerms.basis,
        expectedDividendPct: serverTerms.expectedDividendPct,
        perShareUsd: serverTerms.perShareUsd ?? null,
        reduceOnlyWindowStartUtc8: serverTerms.reduceOnlyWindowStartUtc8.trim(),
        reduceOnlyWindowEndUtc8: serverTerms.reduceOnlyWindowEndUtc8.trim(),
        confirmed: true,
        expectedTermsHash,
      },
    },
  };
}

/** 同一行情轮询可保留预览。账户、持仓、任务或配置变化时需要重新预览。 */
export function previewContextKey(state: BitgetKoruStateView | null): string {
  if (!state) return '';
  const { accounts, config, activeJob, recentJobs } = state;
  const rows = [accounts.bitget, accounts.binance, ...accounts.okx];
  return JSON.stringify([
    config.revision, config.dividendTerms.termsRevision, state.ledgerBlocked,
    config.counterVenue, config.makerVenue, config.maxDeviationUsd, config.resumeDeviationUsd,
    activeJob?.id, recentJobs[0]?.id, recentJobs[0]?.status,
    rows.map(a => [a.accountId, a.uidMasked, a.source, a.enabled, a.configured, a.status, a.conflictReview?.id,
      a.maxKoruSharesOverride, a.maxHynixUsdOverride, a.ownedQtyBySymbol, a.externalQtyBySymbol]),
  ]);
}

export function previewMismatch(
  action: BitgetKoruAction,
  params: Record<string, unknown>,
  preview: BitgetKoruPreview,
  config?: BitgetKoruConfig,
): string | null {
  if (preview.action !== action) return '预览动作与请求不一致，请重新预览';
  if (!preview.ok || preview.blockers.length > 0) return null;
  if (!preview.legs.length) return '当前没有可执行的委托';
  const reduce = action === 'close' || action === 'rebalance' || (action === 'repair' && params.mode === 'reduce_residual');
  if (preview.legs.some(leg => leg.reduceOnly !== reduce)) return '预览与所选只减或增仓方式不一致';
  if (action === 'open' && preview.legs.some(leg => leg.venue !== 'bitget' && leg.venue !== params.counterVenue)) {
    return '预览对手所已变化，请刷新配置后重新预览';
  }
  if (params.accountId && preview.legs.some(leg =>
    (action !== 'open' || leg.venue === 'okx') && leg.accountId !== params.accountId)) {
    return '预览包含所选范围以外的账户，请重新选择';
  }
  if (preview.sliceUsd !== undefined && params.sliceUsd !== undefined && preview.sliceUsd > Number(params.sliceUsd)) {
    return '预览单批金额超过本次设置，请重新预览';
  }
  const p = preview.parallel;
  if (!p) {
    if ((action === 'open' && params.counterVenue === 'binance') || preview.legs.some(l => l.orderType === 'market')) {
      return '预览缺少挂单与市价对冲设置，请刷新后重新预览';
    }
    return null;
  }
  if (!config || config.counterVenue !== 'binance' || params.accountId || (action !== 'open' && action !== 'close')
    || p.makerVenue !== (config.makerVenue ?? 'binance') || p.maxDeviationUsd !== (config.maxDeviationUsd ?? 5_000)
    || p.resumeDeviationUsd !== (config.resumeDeviationUsd ?? 2_000)) {
    return '预览的挂单方、偏离阈值或账户范围与已保存设置不一致';
  }
  for (const leg of preview.legs) {
    const buyOpen = (leg.symbol === KORU_SYMBOL) === (leg.venue === 'bitget');
    const pair = preview.legs.filter(other => other.symbol === leg.symbol);
    if (!ALL_SYMBOLS.includes(leg.symbol) || (leg.venue !== 'binance' && leg.venue !== 'bitget')
      || leg.orderType !== (leg.venue === p.makerVenue ? 'post_only' : 'market')
      || leg.side !== (buyOpen !== reduce ? 'buy' : 'sell')
      || pair.length !== 2 || pair[0].venue === pair[1].venue || !(Number(leg.shares) > 0)
      || pair[0].shares !== pair[1].shares) {
      return '预览未按同合约等股数反向挂单和市价对冲，请重新预览';
    }
  }
  return null;
}

export function executionSummary(preview: BitgetKoruPreview): string {
  if (preview.action !== 'open' && preview.action !== 'close') return '';
  const p = preview.parallel;
  if (!p) return preview.legs?.some(l => l.orderType === 'market') ? '市价对冲计划待核，不能提交。'
    : '沿用原分批流程，按预览逐腿委托，不启用并行市价对冲。';
  const groups = [p.koru.total ? `KORU ${p.koru.total} 批` : '', p.hynix.total ? `海力士 ${p.hynix.total} 批` : ''].filter(Boolean);
  const limit = p.hynix.total || p.effectiveLimitUsd != null || p.deviationUsd != null
    ? `偏离上限 $${p.maxDeviationUsd}，恢复阈值 $${p.resumeDeviationUsd}，当前有效上限 ${formatUsdAbs(p.effectiveLimitUsd)}（KORU 等值）。` : '';
  const plan = groups.length ? `预计 ${groups.join('、')}${groups.length > 1 ? '，两组并行' : ''}。` : '';
  return `${executionRoute(p.makerVenue)}。按同合约新增成交等股数对冲，市价无成交限价。${plan}${limit}`;
}

/** 构造预览→执行提交体，严格绑定原参数与预览快照元信息。 */
export function buildExecutePayload(
  requestId: string,
  preview: BitgetKoruPreview,
  params: Record<string, unknown>,
): Record<string, unknown> & { requestId: string } {
  return {
    ...params,
    requestId,
    previewId: preview.previewId,
    requestDigest: preview.requestDigest,
    expectedTermsRevision: preview.expectedTermsRevision,
    expectedTermsHash: preview.requiresTermsHash,
  };
}

function intervalField(text?: string): { intervalSec?: number } | { error: string } {
  if (!text?.trim()) return {};
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > 3600 || (n > 0 && n < 0.1)) return { error: '批间等待为 0 或 0.1 至 3600 秒' };
  return { intervalSec: n };
}

export interface OpenActionInput {
  intervalSec?: string;
  targetKoruUsd: string;
  sliceUsd: string;
  counterVenue: CounterVenue;
  hynixRatio: string;
  hynixSplitMode: HynixSplitMode;
  targetOkxAccountId: string;
}

export function validateOpenInput(input: OpenActionInput): { payload: Record<string, unknown> } | { error: string } {
  const koru = parseFinite(input.targetKoruUsd, '目标 KORU 名义额（USD）', 100, 5_000_000);
  if ('error' in koru) return koru;
  const cadence = intervalField(input.intervalSec);
  if ('error' in cadence) return cadence;
  const slice = parseFinite(input.sliceUsd, '单批金额（USD）', 50, 500_000);
  if ('error' in slice) return slice;
  const ratio = parseFinite(input.hynixRatio, '海力士护盾比例', 0, 4);
  if ('error' in ratio) return ratio;
  if (slice.value > koru.value) {
    return { error: '单批金额不能大于目标 KORU 总名义额' };
  }
  return {
    payload: {
      targetKoruUsd: koru.value,
      sliceUsd: slice.value, ...cadence,
      counterVenue: input.counterVenue,
      hynixRatio: ratio.value,
      hynixSplitMode: input.hynixSplitMode,
      ...(input.counterVenue === 'okx' && input.targetOkxAccountId ? { accountId: input.targetOkxAccountId } : {}),
    },
  };
}

export interface CloseActionInput {
  intervalSec?: string;
  mode: 'full' | 'ratio' | 'usd';
  ratioPct: string;
  closeKoruUsd: string;
  sliceUsd: string;
  targetAccountId: string;
}

export function validateCloseInput(input: CloseActionInput): { payload: Record<string, unknown> } | { error: string } {
  const cadence = intervalField(input.intervalSec);
  if ('error' in cadence) return cadence;
  const slice = parseFinite(input.sliceUsd, '单批只减金额（USD）', 50, 500_000);
  if ('error' in slice) return slice;
  if (input.mode === 'ratio') {
    const r = parseFinite(input.ratioPct, '平仓比例（%）', 1, 100);
    if ('error' in r) return r;
    return {
      payload: {
        fullClose: r.value >= 100,
        ratio: r.value / 100,
        sliceUsd: slice.value, ...cadence,
        ...(input.targetAccountId ? { accountId: input.targetAccountId } : {}),
      },
    };
  }
  if (input.mode === 'usd') {
    const amt = parseFinite(input.closeKoruUsd, '平仓 KORU 名义额（USD）', 10, 5_000_000);
    if ('error' in amt) return amt;
    return {
      payload: {
        fullClose: false,
        closeKoruUsd: amt.value,
        sliceUsd: slice.value, ...cadence,
        ...(input.targetAccountId ? { accountId: input.targetAccountId } : {}),
      },
    };
  }
  return {
    payload: {
      fullClose: true,
      ratio: 1,
      sliceUsd: slice.value, ...cadence,
      ...(input.targetAccountId ? { accountId: input.targetAccountId } : {}),
    },
  };
}

export function validateRepairInput(mode: RepairMode, targetAccountId: string): { payload: Record<string, unknown> } {
  return {
    payload: {
      mode,
      ...(targetAccountId ? { accountId: targetAccountId } : {}),
    },
  };
}

export function validateHandoffInput(input: {
  mode: HandoffMode;
  targetAccountId: string;
  conflictReviewId?: string;
  note: string;
  confirmed: boolean;
}): { payload: Record<string, unknown> } | { error: string } {
  const accountId = input.targetAccountId.trim();
  if (input.mode === 'record_conflict') {
    if (!accountId || !input.conflictReviewId || !input.confirmed) return { error: '请选择专户并核对冲突原号后确认登记' };
    return { payload: { mode: input.mode, accountId, confirmed: true, conflictReviewId: input.conflictReviewId } };
  }
  if (input.mode === 'sync_remote' && !accountId) {
    return { error: '按实仓下修归属时必须选择一个交接账户' };
  }
  if (!input.confirmed) {
    return { error: '必须勾选确认已完成交易所委托/成交与实仓核对后再提交人工交接' };
  }
  return {
    payload: {
      mode: input.mode,
      note: input.note.trim().slice(0, 200),
      confirmed: true,
      ...(accountId ? { accountId } : {}),
    },
  };
}

export function validateBitgetAccountInput(input: {
  label: string;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
}): string | null {
  if (!input.apiKey.trim()) return '请输入 Bitget API Key';
  if (!input.apiSecret.trim()) return '请输入 Bitget API Secret';
  if (!input.passphrase) return '请输入 Bitget API Passphrase';
  if (input.label.trim().length > 40) return '账户标签长度不能超过 40 字符';
  return null;
}

export function validateBinanceAccountInput(input: {
  label: string;
  accountMode: BinanceAccountMode;
  apiKey: string;
  apiSecret: string;
}): string | null {
  if (!input.apiKey.trim()) return '请输入 Binance API Key';
  if (!input.apiSecret.trim()) return '请输入 Binance API Secret';
  if (input.accountMode !== 'standard' && input.accountMode !== 'portfolio-margin') return 'Binance 账户模式无效';
  if (input.label.trim().length > 40) return '账户标签长度不能超过 40 字符';
  return null;
}

export function tradingAccountText(option: TradingAccountOption): string {
  const source = option.source === 'oil' ? '托管' : '原生';
  const mode = option.accountMode === 'portfolio-margin' ? '统一账户' : option.accountMode === 'standard' ? '标准 U 本位' : '全仓';
  return `${source} · UID ${option.uidMasked} · ${mode}`;
}

export function tradingImportPayload(option: TradingAccountOption) {
  return { source: option.source, importId: option.importId };
}

export function validateOkxAddInput(input: {
  source: BitgetKoruAccountSource;
  label: string;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  maxKoruSharesOverride: string;
  maxHynixUsdOverride: string;
}): { payload: Record<string, unknown> } | { error: string } {
  if (!input.label.trim()) return { error: '请输入 OKX 账户标签' };
  if (input.label.trim().length > 40) return { error: '账户标签长度不能超过 40 字符' };
  const payload: Record<string, unknown> = {
    source: input.source,
    label: input.label.trim(),
  };
  if (input.source === 'dedicated') {
    if (!input.apiKey.trim()) return { error: '请输入 OKX API Key' };
    if (!input.apiSecret.trim()) return { error: '请输入 OKX API Secret' };
    if (!input.passphrase) return { error: '请输入 OKX Passphrase' };
    payload.apiKey = input.apiKey.trim();
    payload.apiSecret = input.apiSecret.trim();
    payload.passphrase = input.passphrase;
  }
  if (input.maxKoruSharesOverride.trim()) {
    const k = parseFinite(input.maxKoruSharesOverride, 'OKX KORU 硬帽（股）', 100, 500_000);
    if ('error' in k) return k;
    payload.maxKoruSharesOverride = Math.floor(k.value);
  }
  if (input.maxHynixUsdOverride.trim()) {
    const h = parseFinite(input.maxHynixUsdOverride, 'OKX 海力士单合约硬帽（USD）', 1_000, 5_000_000);
    if ('error' in h) return h;
    payload.maxHynixUsdOverride = h.value;
  }
  return { payload };
}

export function validateOkxUpdateInput(input: {
  accountId: string;
  label: string;
  enabled: boolean;
  maxKoruSharesOverride: string;
  maxHynixUsdOverride: string;
}): { payload: Record<string, unknown> } | { error: string } {
  if (!input.accountId.trim()) return { error: '缺少目标 OKX 账户编号' };
  if (!input.label.trim()) return { error: '账户标签不能为空' };
  const payload: Record<string, unknown> = {
    accountId: input.accountId,
    label: input.label.trim(),
    enabled: input.enabled,
  };
  if (input.maxKoruSharesOverride.trim()) {
    const k = parseFinite(input.maxKoruSharesOverride, 'OKX KORU 硬帽（股）', 100, 500_000);
    if ('error' in k) return k;
    payload.maxKoruSharesOverride = Math.floor(k.value);
  } else {
    payload.maxKoruSharesOverride = null;
  }
  if (input.maxHynixUsdOverride.trim()) {
    const h = parseFinite(input.maxHynixUsdOverride, 'OKX 海力士单合约硬帽（USD）', 1_000, 5_000_000);
    if ('error' in h) return h;
    payload.maxHynixUsdOverride = h.value;
  } else {
    payload.maxHynixUsdOverride = null;
  }
  return { payload };
}

export function lagGuardView(risk: BitgetKoruRiskView | null | undefined, config?: BitgetKoruConfig | null): {
  status: LagGuardStatus;
  statusLabel: string;
  toneClass: 'is-ok' | 'is-warn' | 'is-blocked';
  meterClass: 'is-ok' | 'is-warn' | 'is-danger';
  preShockPct: number | null;
  postShockPct: number | null;
  dropPct: number;
  minPct: number;
  reason: string;
} {
  const dropPct = risk?.bitgetLagDropPct ?? config?.lagDropPct ?? DEFAULT_LAG_DROP_PCT;
  const minPct = risk?.minBitgetLagBufferPct ?? config?.minBitgetLagBufferPct ?? DEFAULT_MIN_BITGET_LAG_BUFFER_PCT;
  const status: LagGuardStatus = risk?.lagGuardStatus ?? 'warn';
  const preShockPct = risk?.preShockBufferPct ?? null;
  const postShockPct = risk?.postShockBufferPct ?? null;
  const toneClass = status === 'ok' ? 'is-ok' : status === 'blocked' ? 'is-blocked' : 'is-warn';
  const meterClass = status === 'ok' ? 'is-ok' : status === 'blocked' ? 'is-danger' : 'is-warn';
  const reason = risk?.lagGuardReason
    || (status === 'ok'
      ? `扣减 -${dropPct.toFixed(1)}% 除息滞后冲击后仍保留正安全垫，且满足最低 ${minPct.toFixed(1)}% 护栏阈值。`
      : status === 'blocked'
        ? `当前缓冲低于 ${minPct.toFixed(1)}% 或扣减 -${dropPct.toFixed(1)}% 冲击后跌破维持保证金，已硬拦截新开仓/加仓。`
        : '尚无完整 Bitget 权益/MM 实仓快照，请先绑定账户并刷新状态。');
  return {
    status,
    statusLabel: LAG_GUARD_LABELS[status],
    toneClass,
    meterClass,
    preShockPct,
    postShockPct,
    dropPct,
    minPct,
    reason,
  };
}

export function externalPositionsForVenue(
  risk: BitgetKoruRiskView | null | undefined,
  venue: BitgetKoruVenue,
): BitgetKoruExternalPosition[] {
  return (risk?.externalPositionsDetected ?? []).filter(p => p.venue === venue);
}

/** 与 src/exdiv-arb/bitget-koru/* 全部 BitgetKoruError 错误码及 HTTP/新契约拒绝码 1:1 对应。 */
export const REFUSAL_HINTS: Readonly<Record<string, string>> = {
  // 预览、条款、配置与参数校验
  preview_stale:
    '预览已过期、参数漂移或配置/账户状态已变更，旧预览已失效；请重新生成预览后再确认提交。',
  dividend_terms_changed:
    '派息队列条款已发生变更（expectedTermsHash/termsRevision 不匹配），旧预览已失效；请重新核实并确认条款后再预演。',
  dividend_terms_incomplete:
    '派息队列条款不完整：确认条款须先勾选「处于现金股息结算队列」并填写快照时间（UTC+8）。',
  config_revision_conflict:
    '配置已在其他窗口更新（expectedRevision 冲突），请点击「载入最新配置」同步后再保存。',
  invalid_config:
    '配置参数越界或格式不合法（如费率返佣区间、UTC+8 时间格式或起止倒置），请核对提示后重新保存。',
  invalid_close_params:
    '平仓参数无效或缺失：须明确指定 fullClose、ratio 或 closeKoruUsd，禁止隐式全平。',
  invalid_lag_drop_pct:
    '滞后冲击跌幅不得低于安全下限 5.0%，已拒绝保存。',
  invalid_lag_buffer_pct:
    'Bitget 最低滞后缓冲阈值不得低于安全下限 6.0%，已拒绝保存。',
  invalid_step:
    '合约数量步长无效（必须为正数），请刷新三所合约规格后重试。',
  invalid_request_id:
    '请求编号 requestId 缺失或格式无效，请刷新页面后重试。',
  request_id_conflict:
    '请求编号 requestId 已被用于其他操作或参数，请先查看顶部待核回执并按原号核对。',
  request_id_rejected:
    '该请求编号 requestId 先前已被拒绝，请核对失败原因后重新发起新操作。',
  // 方向硬约束与风控门禁
  bitget_short_koru_forbidden:
    '触发方向硬约束：严禁在 Bitget 开空 KORUUSDT（本策略 Bitget 仅允许多 KORUUSDT 收取补息）。',
  bitget_long_hynix_forbidden:
    '触发方向硬约束：Bitget 海力士开仓仅允许做空（sell）以构造保证金护盾。',
  counter_long_koru_forbidden:
    '触发方向硬约束：严禁在对手所开多 KORU（对手所仅允许空 KORU 豁免不扣息）。',
  counter_short_hynix_forbidden:
    '触发方向硬约束：对手所海力士开仓仅允许做多（buy）以 1:1 对冲 Bitget 海力士空单。',
  invalid_reduce_direction:
    '只减平仓方向与策略持仓方向不符，已拒绝发单。',
  gate_blocked:
    '开仓/加仓风控门禁阻断（条款未确认、只减窗口、-5% 滞后护栏不足、行情陈旧或资金费陷阱），请按阻断项逐一核清。',
  precondition_failed:
    '前置条件未满足（如无可只减归属仓位、账本锁定或远端实仓不足），请刷新核对后再试。',
  l205_conflict:
    '命中 L205 共用账户冲突：目标 UID 或合约正被其他模块占用，已阻断写入；请确认在途任务结清后再试。',
  l205_quota_exceeded:
    '超出 L205 跨模块共享账户可用配额（按同任务全腿汇总名义额预留），已拒绝开仓。',
  // 任务、账本与锁
  job_in_progress:
    '已有任务在执行中，禁止并发下单或修改账户凭据；请等待收敛或点击「停止续批」。',
  ledger_blocked:
    '本地资金台账写盘异常已触发保护锁（ledgerBlocked），已停止全部新单与续批；请先执行「原号核单」并排查 SQLite。',
  uid_lock_busy:
    '同 UID 唯一写者锁正被其他任务或本机其他进程占用，请等待当前批次收敛后再试。',
  engine_stopping:
    'Bitget 50× 四腿子引擎正在停机收敛，暂不接受新写入或下单请求。',
  exdiv_bitget_koru_degraded:
    'Bitget 50× 四腿子引擎当前处于降级状态（503），请排查独立账本 exdiv-bitget-koru.sqlite 与服务日志；主模块与 CrossEx 不受影响。',
  // L233 人工交接与未决单
  unresolved_orders_exist:
    'L233：账户仍存在未决委托，须先执行「原号核单（reconcile）」确认终态后再进行交接。',
  pending_orders_detected:
    'L233 双读人工交接被拒：远端仍发现未结清挂单或条件单，必须先撤清后再交接。',
  handoff_gap_not_met:
    'L233 双读人工交接失败：两次独立远端复核间隔不足 3 秒，请稍候重试。',
  positions_changed_during_handoff:
    'L233 双读期间远端持仓发生变化，拒绝交接，请确认无成交/人工操作后重试。',
  remote_not_flat:
    '远端仍有持仓，无法确认零仓。请先核实外仓和本模块归属。单户下修只允许减少本模块已记数量。',
  // 账户池与凭据管理
  account_not_found:
    '未找到指定的账户记录，请刷新账户池列表后重试。',
  account_has_position_or_unresolved:
    '该账户仍存在本模块持仓或未决单，禁止移除或直接替换为其他 UID；请先只减平清并核清原单。',
  account_credentials_revoked:
    '账户凭据已不可用或被 L207 吊销，无法执行远端核验或交易，请重新配置或轮换凭据。',
  platform_account_missing:
    '没有可用的交易账户，请检查「交易账户」中的配置、启用状态和账户模式。',
  trading_account_changed:
    '交易账户或四腿绑定已变化，或交易所返回的 UID 与绑定不符。请核对后重新选择。',
  account_import_cancelled:
    '账户导入已取消，请刷新并核对当前绑定。',
  native_account_missing:
    '平台尚未配置 native Bitget 账户，请先在「交易账户」页面配置或改用独立专户。',
  duplicate_account_id:
    '目标 OKX accountId 已存在，请更换标签/编号或使用凭据轮换。',
  duplicate_uid:
    '该真实 UID 已在 OKX 账户池中登记（跨专户与平台复用来源严格去重），如需更换密钥请使用凭据轮换。',
  uid_mismatch:
    '新凭据解析出的真实 UID 与原账户不一致，严禁跨 UID 轮换凭据。',
  okx_pool_limit_exceeded:
    'OKX 独立专户数量已达上限（最多 16 个），请先移除闲置空仓专户。',
  invalid_credentials:
    '账户凭据不完整（API Key / Secret / Passphrase 须全部填写且非空）。',
  read_only_key_rejected:
    '检测到只读权限 API Key（或资产总账只读密钥），严禁接入交易池；请更换具备交易权限且绑定 IP 白名单的 Key。',
  // 三所核验、权限、IP 白名单与持仓模式
  bitget_verify_failed:
    'Bitget 凭据核验失败（无法确认 UID、权限清单或持仓模式），请检查网络与密钥有效性。',
  bitget_permission_denied:
    '该 Bitget API Key 缺少合约持仓读取权限，请开通对应权限后重试。',
  bitget_ip_unrestricted:
    'Bitget API Key 未绑定受限 IP 白名单，安全策略拒绝接入交易池。',
  bitget_hedge_mode_unsupported:
    'Bitget 合约账户当前为双向持仓，请先切换为单向持仓（one_way_mode）后接入。',
  bitget_isolated_unsupported:
    'Bitget 合约账户必须为全仓（crossed）模式，逐仓账户拒绝接入。',
  binance_verify_failed:
    'Binance 凭据核验失败（无法确认 UID 或 API Key 权限），请检查网络与账户模式。',
  binance_permission_denied:
    '该 Binance API Key 缺少必要的合约/统一账户交易或读取权限，请检查权限配置。',
  binance_ip_unrestricted:
    'Binance API Key 未绑定受限 IP 白名单，安全策略拒绝接入交易池。',
  okx_verify_failed:
    'OKX 凭据核验失败（无法确认 UID 或账户配置应答无效），请检查网络与密钥有效性。',
  okx_permission_denied:
    '该 OKX API Key 缺少必要权限，请开通合约读写权限后重试。',
  okx_ip_unrestricted:
    'OKX API Key 未绑定受限 IP 白名单，安全策略拒绝接入交易池。',
  okx_account_mode_unsupported:
    'OKX 账户模式不支持（须为跨币种/单币种全仓保证金模式），请先在交易所调整后重试。',
  // HTTP 路由层通用码
  read_token_forbidden:
    '只读令牌无权访问 Bitget 50× 四腿接口，请使用已登录的网页会话操作。',
  invalid_input:
    '请求体格式无效（须为合法 JSON 对象），请刷新页面后重试。',
  not_found:
    '当前服务未启用 Bitget 50× 四腿子模块或路由不存在。',
};

const KNOWN_REFUSAL_CODES = Object.keys(REFUSAL_HINTS).sort((a, b) => b.length - a.length);

export function formatBitgetKoruErrorHint(err: unknown): string {
  let status: number | undefined;
  let code: string | undefined;
  let message = '';

  if (typeof err === 'string') {
    message = err.trim();
  } else if (err && typeof err === 'object') {
    const obj = err as { status?: unknown; code?: unknown; rejectionCode?: unknown; message?: unknown; body?: unknown };
    const body = obj.body && typeof obj.body === 'object' ? (obj.body as { code?: unknown; error?: unknown; message?: unknown }) : null;
    if (typeof obj.status === 'number') status = obj.status;
    code = typeof obj.code === 'string' && obj.code
      ? obj.code
      : typeof body?.code === 'string' && body.code
        ? body.code
        : typeof body?.error === 'string' && body.error
          ? body.error
          : typeof obj.rejectionCode === 'string' && obj.rejectionCode
            ? obj.rejectionCode
            : undefined;
    message = typeof obj.message === 'string' && obj.message.trim()
      ? obj.message.trim()
      : typeof body?.message === 'string' && body.message.trim()
        ? body.message.trim()
        : '';
  }

  const matched = (code && REFUSAL_HINTS[code])
    ? code
    : KNOWN_REFUSAL_CODES.find(k => message.toLowerCase().includes(k));
  if (matched) {
    const hint = REFUSAL_HINTS[matched]!;
    if (message && message !== matched && !hint.includes(message)) {
      return `${hint}（服务端：${message}）`;
    }
    return hint;
  }

  if (status === 409) {
    return message
      ? `状态冲突（409）：${message}。请刷新状态核对持仓、派息条款、挂单与 L233 委托冲突后再试。`
      : '状态冲突（409）：账户、持仓、配置或挂单状态已变化，请刷新核对后再试。';
  }
  if (status === 401) return '登录会话已失效，请重新登录后再操作。';
  if (status === 403) return message || '权限不足或二次验证未通过，请确认使用已登录网页会话。';
  if (status === 503) {
    return message ? `Bitget 50× 四腿服务暂不可用（503）：${message}` : 'Bitget 50× 四腿服务暂不可用（503），请稍后重试。';
  }
  return message || '操作失败，请刷新状态核对后再试。';
}

export const BITGET_KORU_SHORTCUTS = [
  ['settlement', '持仓与对账'],
  ['capital-calc', '收益与压力'],
  ['market', '盘口'],
  ['controls', '分时委托'],
  ['terms', '派息条款'],
  ['jobs', '委托记录'],
  ['accounts', '账户与凭据'],
] as const;

export const BITGET_KORU_IDLE_STOP_TITLE = '当前无进行中或在途提交的分批任务';

export function bitgetKoruStopButtonState(input: {
  activeJob: BitgetKoruJob | null | undefined;
  busyKey: string | null;
  pollBlocked: boolean;
  stopping: boolean;
}): { canStop: boolean; disabled: boolean; title: string | undefined } {
  const canStop = Boolean(input.activeJob) || Boolean(input.busyKey?.startsWith('exec-')) || input.pollBlocked;
  const disabled = input.stopping || !canStop;
  const title = !canStop
    ? BITGET_KORU_IDLE_STOP_TITLE
    : input.stopping
      ? '正在发出停止续批指令，请稍候'
      : undefined;
  return { canStop, disabled, title };
}
