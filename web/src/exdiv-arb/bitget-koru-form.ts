// Bitget 50× 跨所四腿 + 海力士保证金护盾纯函数工具（无 DOM 依赖，供页面与 Node 单测共用）。
// 对齐冻结契约（20 条 /api/exdiv-arb/bitget-koru/* 路由与 BitgetKoruStateView）。

export type CounterVenue = 'binance' | 'okx';
export type HynixSplitMode = 'split_50_50' | 'skhynix_only' | 'skhy_only';
export type PoolFaultPolicy = 'pause_all' | 'isolate_faulty';
export type DividendBasis = 'estimated' | 'announced';
export type HandoffMode = 'flat_confirm' | 'sync_remote';
export type RepairMode = 'reduce_residual' | 'hedge_missing';
export type LagGuardStatus = 'ok' | 'warn' | 'blocked';
export type BitgetKoruAction = 'open' | 'close' | 'rebalance' | 'repair';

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
  inQueue: boolean;
  snapshotAt: string;
  basis: DividendBasis;
  expectedDividendRatePct: number;
  expectedDividendUsdPerShare: number;
  reduceOnlyWindowActive: boolean;
  reduceOnlyStartAt?: string | null;
  reduceOnlyEndAt?: string | null;
  note?: string;
  confirmed: boolean;
  confirmedAt?: number | null;
  termsRevision?: number;
  termsHash?: string | null;
}

export interface BitgetKoruConfig {
  revision?: number;
  updatedAt?: number;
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
  fees: BitgetKoruFees;
  caps: BitgetKoruCaps;
  dividendTerms: BitgetKoruDividendTerms;
  fundingTrapThresholdBps: number;
  warnCounterDivergencePct: number;
}

export interface BitgetKoruLegQuote {
  venue: 'bitget' | 'binance' | 'okx';
  symbol: string;
  instId?: string;
  bid?: number | string | null;
  ask?: number | string | null;
  mid?: number | string | null;
  bidSize?: number | string | null;
  askSize?: number | string | null;
  spreadBps?: number | null;
  indexPrice?: number | string | null;
  markPrice?: number | string | null;
  fundingRate?: number | null;
  fundingRateBps?: number | null;
  fundingIntervalHours?: number | null;
  nextFundingTime?: number | null;
  maxLeverage?: number | null;
  imr?: number | null;
  mmr?: number | null;
  tierLabel?: string | null;
  tierSource?: 'exchange' | 'fallback' | string | null;
  bookAgeMs?: number | null;
  receivedAt?: number | null;
  error?: string | null;
}

export interface BitgetKoruFundingTrap {
  active?: boolean;
  severity?: 'ok' | 'warn' | 'danger' | string;
  windowLabel?: string;
  fundingRateBps?: number | null;
  thresholdBps?: number | null;
  message?: string | null;
}

export interface BitgetKoruMarketView {
  refreshedAt: number | null;
  stale: boolean;
  koruDiscountRealizedPct: number | null;
  fundingTrap: BitgetKoruFundingTrap | boolean | null;
  legs: BitgetKoruLegQuote[];
  errors: string[];
}

export interface BitgetKoruAccountBase {
  configured: boolean;
  accountId?: string;
  kind?: 'dedicated' | 'native' | 'oil' | string;
  label?: string;
  uidMasked?: string | null;
  apiKeyMasked?: string | null;
  accountMode?: string | null;
  posMode?: string | null;
  marginMode?: string | null;
  enabled?: boolean;
  status?: 'ready' | 'ok' | 'missing' | 'disabled' | 'attention' | 'revoked' | 'error' | string;
  positionStatus?: 'flat' | 'open' | 'attention' | string;
  equityUsd?: number | null;
  availUsd?: number | null;
  imUsd?: number | null;
  mmUsd?: number | null;
  koruShares?: number | null;
  koruNotionalUsd?: number | null;
  skhynixShares?: number | null;
  skhynixNotionalUsd?: number | null;
  skhyShares?: number | null;
  skhyNotionalUsd?: number | null;
  capUsedUsd?: number | null;
  capLimitUsd?: number | null;
  capUsedShares?: number | null;
  capLimitShares?: number | null;
  externalPositionCount?: number;
  hasUncertainOrder?: boolean;
  lastError?: string | null;
  updatedAt?: number | null;
  revision?: number;
  positionRevision?: number;
}

export interface BitgetKoruOkxAccountRow extends BitgetKoruAccountBase {
  accountId: string;
  label: string;
  enabled: boolean;
  isTokenHolder?: boolean;
  maxKoruShares?: number | null;
  maxHynixUsd?: number | null;
}

export interface BitgetKoruAccountsView {
  bitget: BitgetKoruAccountBase | null;
  binance: BitgetKoruAccountBase | null;
  okx: BitgetKoruOkxAccountRow[];
}

export interface BitgetKoruExternalPosition {
  venue: 'bitget' | 'binance' | 'okx' | string;
  uidMasked?: string | null;
  accountId?: string | null;
  symbol: string;
  side?: 'long' | 'short' | string;
  totalRemoteShares?: number | string | null;
  moduleOwnedShares?: number | string | null;
  externalShares?: number | string | null;
  notionalUsd?: number | null;
  source?: string | null;
  note?: string | null;
}

export interface BitgetKoruRiskView {
  bitgetEquityUsd: number | null;
  bitgetImUsd: number | null;
  bitgetMmUsd: number | null;
  bitgetKoruNotionalUsd: number | null;
  bitgetLagDropPct: number;
  preShockBufferPct: number | null;
  postShockBufferPct: number | null;
  minBitgetLagBufferPct: number;
  lagGuardStatus: LagGuardStatus;
  lagGuardReason: string | null;
  counterEquityUsd: number | null;
  counterImUsd: number | null;
  counterMmUsd: number | null;
  counterKoruNotionalUsd: number | null;
  tolerableBitgetDivergencePct: number | null;
  tolerableCounterDivergencePct: number | null;
  externalPositionsDetected: BitgetKoruExternalPosition[];
  gateBlockers: string[];
}

export interface BitgetKoruExposureView {
  koruBitgetLongShares: number;
  koruCounterShortShares: number;
  koruNetShares: number;
  skhynixBitgetShortShares: number;
  skhynixCounterLongShares: number;
  skhynixNetShares: number;
  skhyBitgetShortShares: number;
  skhyCounterLongShares: number;
  skhyNetShares: number;
  totalNotionalDriftUsd: number;
  balanced: boolean;
}

export interface BitgetKoruLegBreakdown {
  venue: 'bitget' | 'binance' | 'okx' | string;
  symbol: string;
  side: 'long' | 'short' | string;
  role?: string;
  notionalUsd: number;
  shares?: number | null;
  leverage?: number | null;
  imUsd?: number | null;
  mmUsd?: number | null;
  tierLabel?: string | null;
  makerFeeBps?: number | null;
  takerFeeBps?: number | null;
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
  safeMaxKoruShares: number | null;
  bindingConstraint: string | null;
  legsBreakdown: BitgetKoruLegBreakdown[];
  roundTripMakerFeeUsd: number;
  roundTripMakerTakerFeeUsd: number;
  roundTripTakerFeeUsd: number;
  expectedGrossDividendUsd: number;
  expectedFundingDragUsd: number;
  expectedBasisCostUsd: number;
  expectedNetPnlUsd: number;
  expectedNetRoiPct: number;
  expectedNetRoiOnCapitalPct: number;
}

export interface BitgetKoruOrderRecord {
  clOrdId: string;
  remoteOrderId?: string | null;
  venue: 'bitget' | 'binance' | 'okx' | string;
  uidMasked?: string | null;
  symbol: string;
  side: 'buy' | 'sell' | string;
  orderType?: string | null;
  reduceOnly?: boolean;
  requestedQty?: string | number | null;
  filledQty?: string | number | null;
  avgPrice?: string | number | null;
  fee?: string | number | null;
  status: string;
  error?: string | null;
  updatedAt?: number | null;
}

export interface BitgetKoruJob {
  id: string;
  requestId?: string | null;
  action: BitgetKoruAction | 'handoff' | 'reconcile' | string;
  status: 'queued' | 'running' | 'stopping' | 'completed' | 'partial' | 'attention' | 'failed' | 'stopped' | string;
  summary?: string | null;
  targetAccountId?: string | null;
  completedSlices?: number;
  totalSlices?: number;
  createdAt?: number | null;
  updatedAt?: number | null;
  orders?: BitgetKoruOrderRecord[];
}

export interface BitgetKoruPreviewLeg {
  venue: 'bitget' | 'binance' | 'okx' | string;
  accountId?: string | null;
  uidMasked?: string | null;
  symbol: string;
  side: 'buy' | 'sell' | 'long' | 'short' | string;
  orderMode?: 'post_only' | 'ioc' | 'limit' | string;
  reduceOnly?: boolean;
  qtyShares?: number | string;
  notionalUsd?: number;
  limitPrice?: number | string | null;
  estimatedFeeUsd?: number | null;
  note?: string | null;
}

export interface BitgetKoruPreview {
  ok: boolean;
  action: BitgetKoruAction;
  requestDigest: string;
  legs: BitgetKoruPreviewLeg[];
  totalKoruUsd: number;
  totalKoruShares: number;
  totalHynixUsd: number;
  estimatedFeeUsd: number;
  projectedRisk: Partial<BitgetKoruRiskView> | null;
  warnings: string[];
  blockers: string[];
  l084Exempt: boolean;
  requiresTermsHash: string | null;
  generatedAt: number;
  expiresAt?: number;
  previewId?: string;
}

export interface BitgetKoruStateView {
  version: number;
  updatedAt: number;
  degradedReason: string | null;
  config: BitgetKoruConfig;
  market: BitgetKoruMarketView | null;
  accounts: BitgetKoruAccountsView;
  risk: BitgetKoruRiskView | null;
  exposure: BitgetKoruExposureView | null;
  capitalPlan: BitgetKoruCapitalPlan | null;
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
  rebalance: '跨所净敞口调仓',
  repair: '残腿修复',
  reconcile: '原号核单',
  handoff: 'L233 人工交接',
};

export const JOB_STATUS_LABELS: Record<string, string> = {
  queued: '排队中',
  running: '执行中',
  stopping: '停止中',
  completed: '已完成',
  partial: '部分完成',
  attention: '待人工核对',
  failed: '失败',
  stopped: '已停止',
};

export const REPAIR_MODE_LABELS: Record<RepairMode, string> = {
  reduce_residual: '只减平残腿（优先减险 · L084）',
  hedge_missing: '补齐缺失对冲腿',
};

export const HANDOFF_MODE_LABELS: Record<HandoffMode, string> = {
  flat_confirm: '确认双边零仓零挂单后解除锁定',
  sync_remote: '按远端双读实仓同步账本归属',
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

export function normalizeFundingTrap(trap: BitgetKoruMarketView['fundingTrap'] | undefined): {
  active: boolean;
  message: string;
  windowLabel: string;
  fundingRateBps: number | null;
} {
  if (!trap) {
    return { active: false, message: '', windowLabel: '冬令时 08:00 UTC+8（00:00 UTC）', fundingRateBps: null };
  }
  if (typeof trap === 'boolean') {
    return {
      active: trap,
      windowLabel: '冬令时 08:00 UTC+8（00:00 UTC）',
      fundingRateBps: null,
      message: trap
        ? '检测到除息前冬令时 08:00 UTC+8 负资金费陷阱风险：空头 KORU 可能承受高额负费率扣费，请核对结算周期与净收益后再开仓。'
        : '',
    };
  }
  const active = Boolean(trap.active);
  return {
    active,
    windowLabel: trap.windowLabel || '冬令时 08:00 UTC+8（00:00 UTC）',
    fundingRateBps: finiteNum(trap.fundingRateBps),
    message: trap.message
      || (active
        ? '检测到除息前冬令时 08:00 UTC+8 负资金费陷阱风险：请核对对手所资金费率、结算周期与预计拖累后再执行开仓。'
        : ''),
  };
}

export interface DividendTermsDraft {
  inQueue: boolean;
  snapshotAt: string;
  basis: DividendBasis;
  expectedDividendRatePct: string;
  expectedDividendUsdPerShare: string;
  reduceOnlyWindowActive: boolean;
  reduceOnlyStartAt: string;
  reduceOnlyEndAt: string;
  note: string;
  confirmed: boolean;
}

export interface BitgetKoruConfigDraft {
  revision: number;
  counterVenue: CounterVenue;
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
    hynixRatio: String(config.hynixRatio ?? DEFAULT_HYNIX_RATIO),
    hynixSplitMode: config.hynixSplitMode ?? 'split_50_50',
    lagDropPct: String(config.lagDropPct ?? DEFAULT_LAG_DROP_PCT),
    minBitgetLagBufferPct: String(config.minBitgetLagBufferPct ?? DEFAULT_MIN_BITGET_LAG_BUFFER_PCT),
    poolFaultPolicy: config.poolFaultPolicy ?? 'pause_all',
    totalCapitalUsd: String(config.totalCapitalUsd ?? 60_000),
    defaultSliceUsd: String(config.defaultSliceUsd ?? 5_000),
    maxSlippageBps: String(config.maxSlippageBps ?? 35),
    maxChaseAttempts: String(config.maxChaseAttempts ?? 5),
    chaseWaitMs: String(config.chaseWaitMs ?? 1_500),
    sliceIntervalSec: String(config.sliceIntervalSec ?? 2),
    maxSpreadBps: String(config.maxSpreadBps ?? 40),
    maxBookAgeMs: String(config.maxBookAgeMs ?? 5_000),
    bitgetMakerBps: String(config.fees?.bitgetMakerBps ?? 2),
    bitgetTakerBps: String(config.fees?.bitgetTakerBps ?? 6),
    binanceMakerBps: String(config.fees?.binanceMakerBps ?? 0),
    binanceTakerBps: String(config.fees?.binanceTakerBps ?? 5),
    okxMakerBps: String(config.fees?.okxMakerBps ?? 2),
    okxTakerBps: String(config.fees?.okxTakerBps ?? 5),
    bitgetPerContractUsd: String(config.caps?.bitgetPerContractUsd ?? DEFAULT_SWEET_SPOT_CAPS.bitgetPerContractUsd),
    binanceHynixPerContractUsd: String(config.caps?.binanceHynixPerContractUsd ?? DEFAULT_SWEET_SPOT_CAPS.binanceHynixPerContractUsd),
    binanceKoruUsd: String(config.caps?.binanceKoruUsd ?? DEFAULT_SWEET_SPOT_CAPS.binanceKoruUsd),
    okxHynixPerContractUsd: String(config.caps?.okxHynixPerContractUsd ?? DEFAULT_SWEET_SPOT_CAPS.okxHynixPerContractUsd),
    okxKoruMaxShares: String(config.caps?.okxKoruMaxShares ?? DEFAULT_SWEET_SPOT_CAPS.okxKoruMaxShares),
    fundingTrapThresholdBps: String(config.fundingTrapThresholdBps ?? 25),
    warnCounterDivergencePct: String(config.warnCounterDivergencePct ?? 8),
    dividendTerms: {
      inQueue: Boolean(t?.inQueue),
      snapshotAt: t?.snapshotAt ?? '',
      basis: t?.basis === 'announced' ? 'announced' : 'estimated',
      expectedDividendRatePct: String(t?.expectedDividendRatePct ?? 0),
      expectedDividendUsdPerShare: String(t?.expectedDividendUsdPerShare ?? 0),
      reduceOnlyWindowActive: Boolean(t?.reduceOnlyWindowActive),
      reduceOnlyStartAt: t?.reduceOnlyStartAt ?? '',
      reduceOnlyEndAt: t?.reduceOnlyEndAt ?? '',
      note: t?.note ?? '',
      confirmed: Boolean(t?.confirmed),
    },
  };
}

/** 仅比较影响派息队列门禁的条款字段；任一变化均须重新勾选确认。 */
export function isDividendTermsContentChanged(
  draft: DividendTermsDraft,
  serverTerms: BitgetKoruDividendTerms,
): boolean {
  if (draft.inQueue !== Boolean(serverTerms.inQueue)) return true;
  if (draft.snapshotAt.trim() !== (serverTerms.snapshotAt ?? '').trim()) return true;
  if (draft.basis !== (serverTerms.basis === 'announced' ? 'announced' : 'estimated')) return true;
  if (draft.expectedDividendRatePct.trim() !== String(serverTerms.expectedDividendRatePct ?? 0)) return true;
  if (draft.expectedDividendUsdPerShare.trim() !== String(serverTerms.expectedDividendUsdPerShare ?? 0)) return true;
  if (draft.reduceOnlyWindowActive !== Boolean(serverTerms.reduceOnlyWindowActive)) return true;
  if (draft.reduceOnlyStartAt.trim() !== (serverTerms.reduceOnlyStartAt ?? '').trim()) return true;
  if (draft.reduceOnlyEndAt.trim() !== (serverTerms.reduceOnlyEndAt ?? '').trim()) return true;
  if (draft.note.trim() !== (serverTerms.note ?? '').trim()) return true;
  return false;
}

export function isConfigDraftDirty(draft: BitgetKoruConfigDraft, config: BitgetKoruConfig): boolean {
  const base = configToDraft(config);
  if (draft.dividendTerms.confirmed !== base.dividendTerms.confirmed) return true;
  if (isDividendTermsContentChanged(draft.dividendTerms, config.dividendTerms)) return true;
  const keys: readonly (Exclude<keyof BitgetKoruConfigDraft, 'revision' | 'dividendTerms'>)[] = [
    'counterVenue', 'hynixRatio', 'hynixSplitMode', 'lagDropPct', 'minBitgetLagBufferPct',
    'poolFaultPolicy', 'totalCapitalUsd', 'defaultSliceUsd', 'maxSlippageBps', 'maxChaseAttempts',
    'chaseWaitMs', 'sliceIntervalSec', 'maxSpreadBps', 'maxBookAgeMs',
    'bitgetMakerBps', 'bitgetTakerBps', 'binanceMakerBps', 'binanceTakerBps',
    'okxMakerBps', 'okxTakerBps', 'bitgetPerContractUsd', 'binanceHynixPerContractUsd',
    'binanceKoruUsd', 'okxHynixPerContractUsd', 'okxKoruMaxShares',
    'fundingTrapThresholdBps', 'warnCounterDivergencePct',
  ];
  return keys.some(k => String(draft[k]).trim() !== String(base[k]).trim());
}

export function dividendTermsGateStatus(
  terms: BitgetKoruDividendTerms | null | undefined,
  draft?: DividendTermsDraft | null,
): {
  code: 'confirmed' | 'pending' | 'reconfirm_needed' | 'reduce_only_window';
  label: string;
  tone: 'ok' | 'warn' | 'danger';
  canOpen: boolean;
  detail: string;
} {
  if (!terms) {
    return {
      code: 'pending',
      label: '待确认',
      tone: 'warn',
      canOpen: false,
      detail: '尚未读取到派息队列条款，实盘开仓已阻断。',
    };
  }
  const activeReduceOnly = draft ? draft.reduceOnlyWindowActive : Boolean(terms.reduceOnlyWindowActive);
  if (activeReduceOnly) {
    return {
      code: 'reduce_only_window',
      label: '只减窗口中',
      tone: 'danger',
      canOpen: false,
      detail: '当前处于 Bitget reduce-only 只减窗口，禁止新开仓/加仓；只减平仓与减险修复按 L084 不受阻断。',
    };
  }
  if (draft && isDividendTermsContentChanged(draft, terms)) {
    return {
      code: 'reconfirm_needed',
      label: '条款变更需重确认',
      tone: 'warn',
      canOpen: false,
      detail: '条款内容已编辑，保存前必须重新勾选「我已核实 Bitget 派息队列与快照条款」并保存。',
    };
  }
  if (draft && !draft.confirmed) {
    return {
      code: 'pending',
      label: '待确认',
      tone: 'warn',
      canOpen: false,
      detail: '请核实 KORUUSDT 在现金股息结算队列内、填写快照时间并勾选确认。',
    };
  }
  if (!terms.inQueue || !terms.confirmed || !terms.snapshotAt.trim()) {
    return {
      code: 'pending',
      label: '待确认',
      tone: 'warn',
      canOpen: false,
      detail: !terms.inQueue
        ? '当前未标记 KORUUSDT 位于现金股息结算队列内，禁止实盘开仓。'
        : !terms.snapshotAt.trim()
          ? '缺少派息快照时间，请填写后重新确认。'
          : '派息条款尚未确认，禁止实盘开仓。',
    };
  }
  return {
    code: 'confirmed',
    label: '已确认',
    tone: 'ok',
    canOpen: true,
    detail: `已绑定快照 ${terms.snapshotAt}（${DIVIDEND_BASIS_LABELS[terms.basis]}，预期派息率 ${formatPct(terms.expectedDividendRatePct)} / $${terms.expectedDividendUsdPerShare}）。`,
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

export function validateConfigPayload(payload: Partial<BitgetKoruConfig>): string | null {
  if (payload.counterVenue !== 'binance' && payload.counterVenue !== 'okx') {
    return '对手所仅支持 binance 或 okx';
  }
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
    if (!t.inQueue) return '勾选确认派息条款时，必须同时勾选「KORUUSDT 已在现金股息结算队列内」';
    if (!t.snapshotAt.trim()) return '勾选确认派息条款时，必须填写快照时间（如 2026-12-29 05:00 UTC+8）';
  }
  return null;
}

export function parseConfigDraft(
  draft: BitgetKoruConfigDraft,
): { payload: Omit<BitgetKoruConfig, 'revision' | 'updatedAt'> } | { error: string } {
  const numChecks = [
    ['hynixRatio', parseFinite(draft.hynixRatio, '海力士护盾比例', 0, 4)],
    ['lagDropPct', parseFinite(draft.lagDropPct, '滞后冲击跌幅（%）', MIN_LAG_DROP_PCT_FLOOR, 30)],
    ['minBitgetLagBufferPct', parseFinite(draft.minBitgetLagBufferPct, 'Bitget 最低滞后缓冲（%）', MIN_BITGET_LAG_BUFFER_FLOOR_PCT, 50)],
    ['totalCapitalUsd', parseFinite(draft.totalCapitalUsd, '总本金（USD）', 100, 10_000_000)],
    ['defaultSliceUsd', parseFinite(draft.defaultSliceUsd, '单批金额（USD）', 50, 500_000)],
    ['maxSlippageBps', parseFinite(draft.maxSlippageBps, '最大滑点（bp）', 1, 500)],
    ['maxChaseAttempts', parseFinite(draft.maxChaseAttempts, '最大追价次数', 0, 50)],
    ['chaseWaitMs', parseFinite(draft.chaseWaitMs, '追价等待（ms）', 100, 30_000)],
    ['sliceIntervalSec', parseFinite(draft.sliceIntervalSec, '批间冷却（秒）', 0, 300)],
    ['maxSpreadBps', parseFinite(draft.maxSpreadBps, '最大盘口价差（bp）', 1, 500)],
    ['maxBookAgeMs', parseFinite(draft.maxBookAgeMs, '最大盘口时效（ms）', 500, 60_000)],
    ['bitgetMakerBps', parseFinite(draft.bitgetMakerBps, 'Bitget Maker 费率（bp）', -10, 50)],
    ['bitgetTakerBps', parseFinite(draft.bitgetTakerBps, 'Bitget Taker 费率（bp）', 0, 100)],
    ['binanceMakerBps', parseFinite(draft.binanceMakerBps, 'Binance Maker 费率（bp）', -10, 50)],
    ['binanceTakerBps', parseFinite(draft.binanceTakerBps, 'Binance Taker 费率（bp）', 0, 100)],
    ['okxMakerBps', parseFinite(draft.okxMakerBps, 'OKX Maker 费率（bp）', -10, 50)],
    ['okxTakerBps', parseFinite(draft.okxTakerBps, 'OKX Taker 费率（bp）', 0, 100)],
    ['bitgetPerContractUsd', parseFinite(draft.bitgetPerContractUsd, 'Bitget 单合约硬帽（USD）', 1_000, 5_000_000)],
    ['binanceHynixPerContractUsd', parseFinite(draft.binanceHynixPerContractUsd, 'Binance 海力士单合约硬帽（USD）', 1_000, 5_000_000)],
    ['binanceKoruUsd', parseFinite(draft.binanceKoruUsd, 'Binance KORU 硬帽（USD）', 1_000, 5_000_000)],
    ['okxHynixPerContractUsd', parseFinite(draft.okxHynixPerContractUsd, 'OKX 海力士单合约硬帽（USD）', 1_000, 5_000_000)],
    ['okxKoruMaxShares', parseFinite(draft.okxKoruMaxShares, 'OKX KORU 硬帽（股）', 100, 500_000)],
    ['fundingTrapThresholdBps', parseFinite(draft.fundingTrapThresholdBps, '资金费陷阱阈值（bp）', 1, 500)],
    ['warnCounterDivergencePct', parseFinite(draft.warnCounterDivergencePct, '对手所偏离告警阈值（%）', 1, 100)],
    ['expectedDividendRatePct', parseFinite(draft.dividendTerms.expectedDividendRatePct, '预期派息率（%）', 0, 100)],
    ['expectedDividendUsdPerShare', parseFinite(draft.dividendTerms.expectedDividendUsdPerShare, '预期每股派息（USD）', 0, 1_000)],
  ] as const;

  const values: Record<string, number> = {};
  for (const [key, res] of numChecks) {
    if ('error' in res) return res;
    values[key] = res.value;
  }

  const payload: Omit<BitgetKoruConfig, 'revision' | 'updatedAt'> = {
    counterVenue: draft.counterVenue,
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
    dividendTerms: {
      inQueue: draft.dividendTerms.inQueue,
      snapshotAt: draft.dividendTerms.snapshotAt.trim(),
      basis: draft.dividendTerms.basis,
      expectedDividendRatePct: values.expectedDividendRatePct!,
      expectedDividendUsdPerShare: values.expectedDividendUsdPerShare!,
      reduceOnlyWindowActive: draft.dividendTerms.reduceOnlyWindowActive,
      reduceOnlyStartAt: draft.dividendTerms.reduceOnlyStartAt.trim() || null,
      reduceOnlyEndAt: draft.dividendTerms.reduceOnlyEndAt.trim() || null,
      note: draft.dividendTerms.note.trim(),
      confirmed: draft.dividendTerms.confirmed,
    },
    fundingTrapThresholdBps: values.fundingTrapThresholdBps!,
    warnCounterDivergencePct: values.warnCounterDivergencePct!,
  };

  const err = validateConfigPayload(payload);
  if (err) return { error: err };
  return { payload };
}

/** 交互式前端配资与 ROI 试算器（在用户改本金/比例但尚未保存配置时即时预演）。 */
export function estimateCapitalPlan(params: {
  totalCapitalUsd: number;
  counterVenue: CounterVenue;
  hynixRatio: number;
  hynixSplitMode: HynixSplitMode;
  minBitgetLagBufferPct: number;
  lagDropPct: number;
  expectedDividendRatePct: number;
  fundingDragPct?: number;
  basisCostPct?: number;
  koruPriceUsd?: number;
  fees: BitgetKoruFees;
  caps: BitgetKoruCaps;
}): BitgetKoruCapitalPlan {
  const totalCapitalUsd = Math.max(0, params.totalCapitalUsd);
  const ratio = Math.max(0, params.hynixRatio);
  const bgMmRate = 0.00667 + ratio * 0.00667; // 甜点档参考 MM 近似（KORU + 海力士）
  const bgReqPctOfKoru = Math.max(params.minBitgetLagBufferPct, params.lagDropPct + 1.0) / 100 + bgMmRate;
  const counterImRate = params.counterVenue === 'binance'
    ? 0.04 + ratio * 0.025
    : 0.05 + ratio * 0.025;
  const counterReqPctOfKoru = counterImRate + 0.04; // 含偏离缓冲 4%

  const capLimitKoruByBg = params.caps.bitgetPerContractUsd;
  const hynixFactor = params.hynixSplitMode === 'split_50_50' ? Math.max(0.01, ratio / 2) : Math.max(0.01, ratio);
  const capLimitKoruByHynix = Math.min(
    params.caps.bitgetPerContractUsd,
    params.counterVenue === 'binance' ? params.caps.binanceHynixPerContractUsd : params.caps.okxHynixPerContractUsd,
  ) / hynixFactor;
  const capLimitKoruByCounter = params.counterVenue === 'binance'
    ? params.caps.binanceKoruUsd
    : (params.koruPriceUsd && params.koruPriceUsd > 0
      ? params.caps.okxKoruMaxShares * params.koruPriceUsd
      : params.caps.binanceKoruUsd);

  const capitalKoruMax = (bgReqPctOfKoru + counterReqPctOfKoru) > 0
    ? totalCapitalUsd / (bgReqPctOfKoru + counterReqPctOfKoru)
    : 0;

  let bindingConstraint = '总本金（满足 -5% 滞后护栏）';
  let safeMaxKoruUsd = capitalKoruMax;
  if (capLimitKoruByBg < safeMaxKoruUsd) {
    safeMaxKoruUsd = capLimitKoruByBg;
    bindingConstraint = 'Bitget KORU 单合约甜点档硬帽';
  }
  if (capLimitKoruByHynix < safeMaxKoruUsd) {
    safeMaxKoruUsd = capLimitKoruByHynix;
    bindingConstraint = '海力士单合约甜点档硬帽';
  }
  if (capLimitKoruByCounter < safeMaxKoruUsd) {
    safeMaxKoruUsd = capLimitKoruByCounter;
    bindingConstraint = params.counterVenue === 'binance' ? 'Binance KORU 甜点档硬帽' : 'OKX KORU 股数硬帽';
  }

  const totalWeight = bgReqPctOfKoru + counterReqPctOfKoru;
  const recommendedBitgetPct = totalWeight > 0 ? (bgReqPctOfKoru / totalWeight) * 100 : 50;
  const recommendedCounterPct = 100 - recommendedBitgetPct;
  const recommendedBitgetUsd = (totalCapitalUsd * recommendedBitgetPct) / 100;
  const recommendedCounterUsd = totalCapitalUsd - recommendedBitgetUsd;

  const hynixTotalUsd = safeMaxKoruUsd * ratio;
  const cMakerBps = params.counterVenue === 'binance' ? params.fees.binanceMakerBps : params.fees.okxMakerBps;
  const cTakerBps = params.counterVenue === 'binance' ? params.fees.binanceTakerBps : params.fees.okxTakerBps;
  const bgMakerBps = params.fees.bitgetMakerBps;
  const bgTakerBps = params.fees.bitgetTakerBps;

  const legNotionalBg = safeMaxKoruUsd + hynixTotalUsd;
  const roundTripMakerFeeUsd = (legNotionalBg * bgMakerBps * 2 + legNotionalBg * cMakerBps * 2) / 10_000;
  const roundTripMakerTakerFeeUsd =
    (hynixTotalUsd * bgMakerBps * 2 + safeMaxKoruUsd * bgTakerBps * 2
      + hynixTotalUsd * cMakerBps * 2 + safeMaxKoruUsd * cTakerBps * 2) / 10_000;
  const roundTripTakerFeeUsd = (legNotionalBg * bgTakerBps * 2 + legNotionalBg * cTakerBps * 2) / 10_000;

  const expectedGrossDividendUsd = safeMaxKoruUsd * (params.expectedDividendRatePct / 100);
  const expectedFundingDragUsd = safeMaxKoruUsd * ((params.fundingDragPct ?? 0.25) / 100);
  const expectedBasisCostUsd = safeMaxKoruUsd * ((params.basisCostPct ?? 0.15) / 100);
  const expectedNetPnlUsd = expectedGrossDividendUsd - roundTripMakerTakerFeeUsd - expectedFundingDragUsd - expectedBasisCostUsd;
  const expectedNetRoiPct = safeMaxKoruUsd > 0 ? (expectedNetPnlUsd / safeMaxKoruUsd) * 100 : 0;
  const expectedNetRoiOnCapitalPct = totalCapitalUsd > 0 ? (expectedNetPnlUsd / totalCapitalUsd) * 100 : 0;
  const safeMaxKoruShares = params.koruPriceUsd && params.koruPriceUsd > 0 ? safeMaxKoruUsd / params.koruPriceUsd : null;

  const legsBreakdown: BitgetKoruLegBreakdown[] = [
    { venue: 'bitget', symbol: 'KORUUSDT', side: 'long', role: '收息主腿（禁反）', notionalUsd: safeMaxKoruUsd, shares: safeMaxKoruShares, leverage: 50, makerFeeBps: bgMakerBps, takerFeeBps: bgTakerBps },
    { venue: params.counterVenue, symbol: params.counterVenue === 'okx' ? 'KORU-USDT-SWAP' : 'KORUUSDT', side: 'short', role: '豁免对冲腿', notionalUsd: safeMaxKoruUsd, shares: safeMaxKoruShares, leverage: params.counterVenue === 'binance' ? 25 : 20, makerFeeBps: cMakerBps, takerFeeBps: cTakerBps },
  ];
  if (params.hynixSplitMode === 'split_50_50') {
    legsBreakdown.push(
      { venue: 'bitget', symbol: 'SKHYNIXUSDT', side: 'short', role: '海力士护盾 50%', notionalUsd: hynixTotalUsd / 2, leverage: 75, makerFeeBps: bgMakerBps, takerFeeBps: bgTakerBps },
      { venue: 'bitget', symbol: 'SKHYUSDT', side: 'short', role: '海力士护盾 50%', notionalUsd: hynixTotalUsd / 2, leverage: 75, makerFeeBps: bgMakerBps, takerFeeBps: bgTakerBps },
      { venue: params.counterVenue, symbol: params.counterVenue === 'okx' ? 'SKHYNIX-USDT-SWAP' : 'SKHYNIXUSDT', side: 'long', role: '海力士等股对冲 50%', notionalUsd: hynixTotalUsd / 2, leverage: 40, makerFeeBps: cMakerBps, takerFeeBps: cTakerBps },
      { venue: params.counterVenue, symbol: params.counterVenue === 'okx' ? 'SKHY-USDT-SWAP' : 'SKHYUSDT', side: 'long', role: '海力士等股对冲 50%', notionalUsd: hynixTotalUsd / 2, leverage: 40, makerFeeBps: cMakerBps, takerFeeBps: cTakerBps },
    );
  } else {
    const baseSym = params.hynixSplitMode === 'skhy_only' ? 'SKHY' : 'SKHYNIX';
    legsBreakdown.push(
      { venue: 'bitget', symbol: `${baseSym}USDT`, side: 'short', role: '海力士护盾 100%', notionalUsd: hynixTotalUsd, leverage: 75, makerFeeBps: bgMakerBps, takerFeeBps: bgTakerBps },
      { venue: params.counterVenue, symbol: params.counterVenue === 'okx' ? `${baseSym}-USDT-SWAP` : `${baseSym}USDT`, side: 'long', role: '海力士等股对冲 100%', notionalUsd: hynixTotalUsd, leverage: 40, makerFeeBps: cMakerBps, takerFeeBps: cTakerBps },
    );
  }

  return {
    totalCapitalUsd,
    counterVenue: params.counterVenue,
    hynixRatio: ratio,
    hynixSplitMode: params.hynixSplitMode,
    recommendedBitgetUsd,
    recommendedCounterUsd,
    recommendedBitgetPct,
    recommendedCounterPct,
    safeMaxKoruUsd,
    safeMaxKoruShares,
    bindingConstraint,
    legsBreakdown,
    roundTripMakerFeeUsd,
    roundTripMakerTakerFeeUsd,
    roundTripTakerFeeUsd,
    expectedGrossDividendUsd,
    expectedFundingDragUsd,
    expectedBasisCostUsd,
    expectedNetPnlUsd,
    expectedNetRoiPct,
    expectedNetRoiOnCapitalPct,
  };
}

export interface OpenActionInput {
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
      sliceUsd: slice.value,
      counterVenue: input.counterVenue,
      hynixRatio: ratio.value,
      hynixSplitMode: input.hynixSplitMode,
      ...(input.counterVenue === 'okx' && input.targetOkxAccountId ? { accountId: input.targetOkxAccountId } : {}),
    },
  };
}

export interface CloseActionInput {
  mode: 'full' | 'ratio' | 'usd';
  ratioPct: string;
  closeKoruUsd: string;
  sliceUsd: string;
  targetAccountId: string;
}

export function validateCloseInput(input: CloseActionInput): { payload: Record<string, unknown> } | { error: string } {
  const slice = parseFinite(input.sliceUsd, '单批只减金额（USD）', 50, 500_000);
  if ('error' in slice) return slice;
  if (input.mode === 'ratio') {
    const r = parseFinite(input.ratioPct, '平仓比例（%）', 1, 100);
    if ('error' in r) return r;
    return {
      payload: {
        fullClose: r.value >= 100,
        closeRatio: r.value / 100,
        sliceUsd: slice.value,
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
        sliceUsd: slice.value,
        ...(input.targetAccountId ? { accountId: input.targetAccountId } : {}),
      },
    };
  }
  return {
    payload: {
      fullClose: true,
      closeRatio: 1,
      sliceUsd: slice.value,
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
  note: string;
  confirmed: boolean;
}): { payload: Record<string, unknown> } | { error: string } {
  if (!input.confirmed) {
    return { error: '必须勾选确认已完成交易所委托/成交与实仓核对后再提交人工交接' };
  }
  return {
    payload: {
      mode: input.mode,
      note: input.note.trim().slice(0, 200),
      confirmed: true,
      ...(input.targetAccountId ? { accountId: input.targetAccountId } : {}),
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
  accountMode: 'standard' | 'portfolio-margin';
  apiKey: string;
  apiSecret: string;
}): string | null {
  if (!input.apiKey.trim()) return '请输入 Binance API Key';
  if (!input.apiSecret.trim()) return '请输入 Binance API Secret';
  if (input.accountMode !== 'standard' && input.accountMode !== 'portfolio-margin') return 'Binance 账户模式无效';
  if (input.label.trim().length > 40) return '账户标签长度不能超过 40 字符';
  return null;
}

export function validateOkxAddInput(input: {
  kind: 'dedicated' | 'native' | 'oil';
  label: string;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  maxKoruShares: string;
  maxHynixUsd: string;
}): { payload: Record<string, unknown> } | { error: string } {
  if (!input.label.trim()) return { error: '请输入 OKX 账户标签' };
  if (input.label.trim().length > 40) return { error: '账户标签长度不能超过 40 字符' };
  const payload: Record<string, unknown> = {
    kind: input.kind,
    label: input.label.trim(),
  };
  if (input.kind === 'dedicated') {
    if (!input.apiKey.trim()) return { error: '请输入 OKX API Key' };
    if (!input.apiSecret.trim()) return { error: '请输入 OKX API Secret' };
    if (!input.passphrase) return { error: '请输入 OKX Passphrase' };
    payload.apiKey = input.apiKey.trim();
    payload.apiSecret = input.apiSecret.trim();
    payload.passphrase = input.passphrase;
  }
  if (input.maxKoruShares.trim()) {
    const k = parseFinite(input.maxKoruShares, 'OKX KORU 硬帽（股）', 100, 500_000);
    if ('error' in k) return k;
    payload.maxKoruShares = Math.floor(k.value);
  }
  if (input.maxHynixUsd.trim()) {
    const h = parseFinite(input.maxHynixUsd, 'OKX 海力士单合约硬帽（USD）', 1_000, 5_000_000);
    if ('error' in h) return h;
    payload.maxHynixUsd = h.value;
  }
  return { payload };
}

export function validateOkxUpdateInput(input: {
  accountId: string;
  label: string;
  enabled: boolean;
  maxKoruShares: string;
  maxHynixUsd: string;
}): { payload: Record<string, unknown> } | { error: string } {
  if (!input.accountId.trim()) return { error: '缺少目标 OKX 账户编号' };
  if (!input.label.trim()) return { error: '账户标签不能为空' };
  const payload: Record<string, unknown> = {
    accountId: input.accountId,
    label: input.label.trim(),
    enabled: input.enabled,
  };
  if (input.maxKoruShares.trim()) {
    const k = parseFinite(input.maxKoruShares, 'OKX KORU 硬帽（股）', 100, 500_000);
    if ('error' in k) return k;
    payload.maxKoruShares = Math.floor(k.value);
  }
  if (input.maxHynixUsd.trim()) {
    const h = parseFinite(input.maxHynixUsd, 'OKX 海力士单合约硬帽（USD）', 1_000, 5_000_000);
    if ('error' in h) return h;
    payload.maxHynixUsd = h.value;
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
  venue: 'bitget' | 'binance' | 'okx',
): BitgetKoruExternalPosition[] {
  return (risk?.externalPositionsDetected ?? []).filter(p => p.venue === venue);
}

const REFUSAL_HINTS: Readonly<Record<string, string>> = {
  dividend_terms_unconfirmed:
    'Bitget 派息队列条款尚未核实确认（或缺失快照时间），已拒绝实盘开仓；请在「派息队列与条款门禁」卡片勾选确认并保存。',
  dividend_terms_changed:
    '派息队列条款已发生变更（termsHash 不匹配），旧预览与确认已失效；请重新核对并勾选确认后重新预演。',
  reduce_only_window_active:
    '当前处于 Bitget reduce-only 只减窗口，已拒绝新开仓/加仓；只减平仓与减险修复按 L084 不受阻断。',
  reverse_direction_forbidden:
    '触发方向硬约束：严禁在 Bitget 做空 KORUUSDT 或反转四腿方向（Bitget 仅允许多 KORU + 空海力士）。',
  lag_buffer_insufficient:
    '除息瞬时 -5% 滞后防爆仓护栏未通过：(Bitget 权益 − MM) / Q_KORU 低于阈值或扣冲击后不足维持保证金，请补保证金或降低开仓名义额。',
  l205_external_conflict:
    '命中 L205 共用账户冲突：目标 UID 或合约正被其他模块占用，已阻断写入；请确认归属与在途任务结清后再试。',
  l205_quota_exceeded:
    '超出 L205 跨模块共享账户可用配额，已拒绝开仓。',
  external_position_detected:
    '远端检测到外部存量仓位（L205），已计入档位与保证金；本模块只减与修复严禁认领或误平外部仓。',
  ledger_blocked:
    '本地资金台账写盘异常已触发保护锁（ledgerBlocked），已停止全部新单与续批；请先执行「原号核单」核查实仓并排查 SQLite。',
  uid_lock_busy:
    '同 UID 唯一写者锁正被其他任务占用，请等待当前批次收敛或点击「停止续批」后再试。',
  quote_stale:
    '三所盘口缺失、价差过宽或数据过期，请点击「刷新三所行情」重新获取新鲜盘口。',
  preview_expired:
    '当前预览已过期或已被使用，请重新生成预览后再确认提交。',
  preview_stale:
    '配置、账户状态或派息条款版本已变更，旧预览已失效，请重新预演。',
  config_revision_conflict:
    '配置已在其他窗口更新（revision 冲突），请点击「载入最新配置」同步后再保存。',
  request_id_conflict:
    '请求编号与历史提交摘要冲突，请先查看顶部待核回执并按原号核对后再发起新请求。',
  pool_paused_by_fault:
    'OKX 账户池存在 attention 故障账户且当前策略为保守暂停全池，已冻结续批；请先核清故障号或评估切换「隔离故障号」。',
  pool_token_busy:
    'OKX 账户池单令牌轮转锁正被另一账户持有，请等待本批结清并过 L234 屏障后再试。',
  pool_full:
    'OKX 独立专户数量已达上限（最多 16 个），请先移除闲置空仓专户。',
  duplicate_uid:
    '该真实 UID 已在账户池中登记（跨专户与平台复用来源严格去重），无需重复录入；如需更换密钥请使用凭据轮换。',
  account_has_position:
    '该账户仍存在活跃仓位、attention 状态或未决订单，严禁移除；请先只减平清并完成核单或交接。',
  read_only_key_rejected:
    '检测到只读权限 API Key（或资产账本只读密钥），严禁接入交易池；请更换具备交易权限且绑定 IP 白名单的 Key。',
  order_conflict_requires_handoff:
    'L233：存在委托冲突或未核清原单，系统绝不静默清除！请先执行原号核单确认终态，或在满 120s 后完成间隔 ≥3s 双读 0 挂单人工交接（handoff）。',
  handoff_min_gap_not_met:
    'L233 双读人工交接失败：两次独立远端复核间隔不足 3 秒，请稍候重新提交交接。',
  handoff_open_orders_remaining:
    'L233 双读人工交接被拒：远端仍存在未结清挂单或条件单，必须先撤清挂单后再交接。',
  handoff_position_mismatch:
    'L233 双读人工交接被拒：远端实仓与所选交接模式（flat_confirm 零仓）不一致，请改选按实仓同步或先核清仓位。',
  exdiv_bitget_koru_degraded:
    'Bitget 50× 四腿子引擎当前处于降级状态（503），请排查独立账本 exdiv-bitget-koru.sqlite 与服务日志；主模块与 CrossEx 不受影响。',
  engine_stopping:
    'Bitget 50× 四腿子引擎正在停机收敛，暂不接受新写入或下单请求。',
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
