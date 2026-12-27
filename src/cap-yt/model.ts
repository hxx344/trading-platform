// Cap Pendle YT-stcUSD 纯计算模型与视图契约（无 I/O，docs/cap-yt.md）。
// 遵循 L208：链上 18 位精度余额在客户端层通过 BigInt 缩放后进入本模型；所有数值均做有限性保护。
import { capPoolAtTvl, capRewardSchedule } from './rewards.ts';
import { CAP_YT_CAMPAIGN, CAP_YT_CONTRACTS, isCapPerpSymbol, shortHex } from './contracts.ts';
import {
  CAP_DUMP_UPBIT_MAX_AGE_MS,
  expireDumpMonitorAt,
  type CapDumpUpbitMarketView,
  type CapYtDumpMonitorView,
} from './dump-model.ts';
import { CAP_CASH_TTL, type CapCashRead, type CapCash } from './cash.ts';
import type { HubPositions } from '../asset/positions-types.ts';
import type { InterestIssue } from './interest.ts';

export type CapYtHistoryRange = '7d' | '30d' | 'all';

export function validCapYtHistoryRange(value: string): value is CapYtHistoryRange {
  return value === '7d' || value === '30d' || value === 'all';
}

export interface CapYtSourceHealth {
  ok: boolean;
  at: number | null;
  error: string | null;
  detail?: string;
}

export const CAP_YT_CASH_MAX_AGE_MS = CAP_CASH_TTL;
export const CAP_YT_PRICE_MAX_AGE_MS = 180_000;
export const CAP_YT_FUNDING_MAX_AGE_MS = 300_000;
export const CAP_YT_OI_MAX_AGE_MS = 300_000;
// 与 asset/positions-service.ts 的 STALE_AFTER 同口径，满 90 秒即过期。
const POSITIONS_STALE_MS = 90_000;
export const CAP_YT_POSITIONS_MAX_AGE_MS = POSITIONS_STALE_MS - 1;

export function capYtFreshAt(at: number | null | undefined, now: number, maxAgeMs: number): at is number {
  return typeof at === 'number' && Number.isFinite(at) && at > 0 && at <= now && now - at <= maxAgeMs;
}

/** 旧快照没有分项时间，沿用其盘口有效期。新采样缺少时钟时撤下对应估值。 */
export function upbitTickersAt(view: CapDumpUpbitMarketView, at: number, staleAfterMs: number) {
  if (!view.ok) return view;
  const maxAge = Math.min(staleAfterMs, CAP_DUMP_UPBIT_MAX_AGE_MS);
  const ticker = view.tickerAt === undefined || capYtFreshAt(view.tickerAt, at, maxAge);
  const fx = view.fxAt === undefined || capYtFreshAt(view.fxAt, at, maxAge);
  if (ticker && fx) return view;
  return {
    ...view,
    ...(!ticker ? { priceKrw: null, change24hPct: null, volume24hCap: null } : {}),
    ...(!fx ? { krwUsdt: null, bid2Usd: null, bid5Usd: null, ask2Usd: null, ask5Usd: null } : {}),
    priceUsd: null, premiumPct: null, volume24hUsd: null,
  };
}

type CollectedSources = Omit<CapYtSnapshotView['sources'], 'morpho' | 'positions' | 'funding' | 'upbit'>
  & Partial<Pick<CapYtSnapshotView['sources'], 'morpho' | 'positions' | 'funding' | 'upbit'>>;

/** 快照重建和浏览器等待下一轮时共用。仅允许有效数据过期，恢复须由采集端确认。 */
export function capYtSourcesAt(sources: CollectedSources, now: number, staleAfterMs: number) {
  function check(source: CapYtSourceHealth | undefined, label: string, maxAgeMs = staleAfterMs): CapYtSourceHealth {
    if (!source) return { ok: false, at: null, error: null };
    if (!source.ok || capYtFreshAt(source.at, now, maxAgeMs)) return source;
    return { ...source, ok: false, error: label + '时间异常或已过期' };
  }
  return {
    ...sources,
    cap: check(sources.cap, '活动快照'),
    rpc: check(sources.rpc, '区块'),
    pendle: check(sources.pendle, 'Pendle 市场'),
    asset: check(sources.asset, '钱包'),
    price: check(sources.price, 'CAP 价格', Math.min(staleAfterMs, CAP_YT_PRICE_MAX_AGE_MS)),
    funding: check(sources.funding, '资金费率', CAP_YT_FUNDING_MAX_AGE_MS),
    positions: check(sources.positions, '自动持仓', Math.min(staleAfterMs, CAP_YT_POSITIONS_MAX_AGE_MS)),
    morpho: check(sources.morpho, 'Morpho 市场'),
    upbit: check(sources.upbit, 'Upbit 盘口', Math.min(staleAfterMs, CAP_DUMP_UPBIT_MAX_AGE_MS)),
  };
}

export function capAccountMatches(epoch: number, total: number | null, asOf: string | null, accountTotal?: number | null): boolean {
  return Number.isFinite(epoch) && Date.parse(asOf ?? '') === epoch && (accountTotal == null || accountTotal === total);
}

export interface CapYtWalletInput {
  accountReadAt?: number | null;
  accountYtTotal?: number | null;
  walletId: string;
  name: string;
  label: string;
  unreadable: boolean;
  onchainYt: number | null;
  eligibleYt: number | null;
  accruedCap: number | null;
  allocatedShare: number | null;
  asOf: string | null;
  costUsd: number | null;
  autoClaimedYieldUsd?: number | null;
  claimedYieldOverrideUsd?: number | null;
  interestPendingBlocks?: number | null;
  interestIssue?: InterestIssue | null;
  lastClaimedYieldUsd?: number | null;
  lastInterestAt?: number | null;
  interestSource?: 'pendle' | 'blocks' | null;
  interestFinalizedAt?: number | null;
  error: string | null;
}

export interface CapYtWalletView {
  walletId: string;
  name: string;
  label: string;
  unreadable: boolean;
  onchainYt: number | null;
  eligibleYt: number | null;
  effectiveYt: number;
  pendingEligibility: boolean;
  accruedCap: number | null;
  allocatedSharePct: number | null;
  asOf: string | null;
  costUsd: number | null;
  claimedYieldUsd: number | null;
  claimedYieldOverrideUsd: number | null;
  interestPendingBlocks: number | null;
  interestIssue?: InterestIssue | null;
  lastClaimedYieldUsd?: number | null;
  lastInterestAt?: number | null;
  interestSource?: 'pendle' | 'blocks' | null;
  interestFinalizedAt: number | null;
  currentValueUsd: number | null;
  expectedYieldUsd: number | null;
  expectedRemainingCap: number | null;
  expectedTotalCap: number | null;
  error: string | null;
}

export interface CapYtManualHedgeRecord {
  id: string;
  venue: string;
  qty: number;
  entryPriceUsd: number | null;
  note: string;
  updatedAt: number;
}

export interface CapYtHedgePositionView {
  id: string;
  source: 'asset' | 'manual';
  venue: string;
  accountName: string;
  symbol: string;
  qty: number;
  markDependentQty?: boolean;
  entryPriceUsd: number | null;
  markPriceUsd: number | null;
  notionalUsd: number | null;
  unrealizedPnlUsd: number | null;
  note: string;
  updatedAt: number | null;
}

export interface CapYtFundingVenueView {
  venue: string;
  symbol: string;
  markPriceUsd: number | null;
  fundingRatePeriod: number | null;
  intervalHours: number | null;
  fundingAnnualizedPct: number | null;
  openInterestUsd: number | null;
  source: 'platform' | 'public';
  /** 有报价时为实际报价时间，只有费率时为费率时间。 */
  updatedAt: number | null;
  fundingAt?: number | null;
  /** 单边 USD 未平仓量独立采样时间（按数量换算时取 OI 与换算价格的较早时间）；缺失或过期时绝不复用 updatedAt。 */
  openInterestAt?: number | null;
}

export function capYtVenueAt(row: CapYtFundingVenueView, now: number, staleAfterMs: number): CapYtFundingVenueView {
  const markOk = capYtFreshAt(row.updatedAt, now, Math.min(staleAfterMs, CAP_YT_PRICE_MAX_AGE_MS));
  const rateAt = row.fundingAt === undefined ? row.updatedAt : row.fundingAt;
  const rateOk = capYtFreshAt(rateAt, now, CAP_YT_FUNDING_MAX_AGE_MS);
  const oiOk = capYtFreshAt(row.openInterestAt, now, CAP_YT_OI_MAX_AGE_MS);
  return {
    ...row,
    markPriceUsd: markOk ? row.markPriceUsd : null,
    fundingRatePeriod: rateOk ? row.fundingRatePeriod : null,
    fundingAnnualizedPct: rateOk ? row.fundingAnnualizedPct : null,
    openInterestUsd: oiOk ? row.openInterestUsd : null,
  };
}

export interface CapYtScenarioRow {
  id: string;
  label: string;
  targetYtTotal: number;
  poolCap: number;
  remainingPoolCap: number | null;
  mySharePct: number | null;
  expectedRemainingCap: number | null;
  expectedTotalCap: number | null;
  expectedCapValueUsd: number | null;
  expectedTotalReturnUsd: number | null;
  netPnlUsd: number | null;
  roiPct: number | null;
  breakevenCapPriceUsd: number | null;
  hedgedNetPnlUsd: number | null;
}

export interface CapYtCampaignInput {
  asOf: string | null;
  startMs: number;
  maturityMs: number;
  capTotal: number | null;
  ytTotal: number | null;
  holders: number | null;
  cumulativeCapAllocated: number | null;
}

export interface CapYtMarketInput {
  ytPriceUsd: number | null;
  ptPriceUsd: number | null;
  syPriceUsd: number | null;
  impliedApy: number | null;
  underlyingApy: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  totalTvlUsd: number | null;
  totalTvlAt?: number | null;
  capPriceUsd: number | null;
  capPriceSource: string | null;
}

/** 服务端内部使用的 Morpho 市场结构（含完整 marketId 供去重与规则匹配；视图层仅输出 shortHex）。 */
export interface CapYtMorphoMarketInput {
  marketId: string;
  label: string;
  isCore: boolean;
  listed: boolean | null;
  source: 'onchain' | 'rest' | 'onchain_rest';
  collateralSymbol: string;
  loanSymbol: string;
  lltv: number | null;
  supplyAssets: number | null;
  borrowAssets: number | null;
  liquidityAssets: number | null;
  supplyUsd: number | null;
  borrowUsd: number | null;
  liquidityUsd: number | null;
  utilization: number | null;
  borrowApy: number | null;
  supplyApy: number | null;
  oracle: string | null;
}

/** 对外暴露的 Morpho PT-stcUSD 借贷池视图（严禁包含完整 42 位地址或 64 位哈希）。 */
export interface CapYtMorphoMarketView {
  idShort: string;
  label: string;
  isCore: boolean;
  listed: boolean | null;
  source: 'onchain' | 'rest' | 'onchain_rest';
  collateralSymbol: string;
  loanSymbol: string;
  lltvPct: number | null;
  supplyAssets: number | null;
  borrowAssets: number | null;
  liquidityAssets: number | null;
  supplyUsd: number | null;
  borrowUsd: number | null;
  liquidityUsd: number | null;
  utilizationPct: number | null;
  borrowApyPct: number | null;
  supplyApyPct: number | null;
  oracleShort: string | null;
  active: boolean;
}

export interface CapYtMorphoSummaryView {
  marketCount: number;
  activeMarketCount: number;
  totalSupplyUsd: number | null;
  totalBorrowUsd: number | null;
  markets: CapYtMorphoMarketView[];
}

export interface CapYtAlertsSummary {
  enabled: boolean;
  robotAvailable: boolean;
  activeRuleCount: number;
  scanOk: boolean;
  lastAlertAt: number | null;
}

interface CapYtHoldForecast {
  totalCap: number;
  addedCap: number;
  futureYieldUsd: number | null;
  netCostUsd: number | null;
  costPerCapUsd: number | null;
  matchedCap: number | null;
  matchedValueUsd: number | null;
  excessShortCap: number | null;
  matchedPnlUsd: number | null;
  recoverySurplusUsd: number | null;
  remainingCostPerCapUsd: number | null;
  netPnlUsd: number | null;
}

export interface CapYtSettlement {
  hold: CapYtHoldForecast | null;
  cash?: CapCash | null;
  cashIssue?: string | null;
  ytNetCostUsd?: number | null;
  confirmedCap: number;
  missingCosts: number;
  missingClaims: number;
  claimedYieldUsd: number | null;
  netCostUsd: number | null;
  costPerCapUsd: number | null;
  matchedCap: number | null;
  excessShortCap: number | null;
  matchedValueUsd: number | null;
  lockedPnlUsd: number | null;
  recoverySurplusUsd: number | null;
  remainingCostPerCapUsd: number | null;
}

export interface CapYtSnapshotView {
  generatedAt: number;
  /** 供逐日卖出情景参考，只含本地历史桶里的公开行情。 */
  saleReference?: Pick<CapYtExitSample, 'at' | 'capPriceUsd' | 'ytTotal'> | null;
  /** 与当前结算同轮的原始数量和金额。仅供网页按用户填写的卖出损耗重算。 */
  saleBasis?: { qty: number; confirmed: number; adjusted: number | null; matchedValue: number | null } | null;
  /** 展示精度的单价乘大额数量会改变退出排序。只给退出测算提供同一轮的原始市场值。 */
  exitMarket?: Pick<CapYtSnapshotView['market'], 'ytPriceUsd' | 'capPriceUsd' | 'impliedApyPct' | 'underlyingApyPct'>;
  stale: boolean;
  staleAfterMs: number;
  assetStatus: {
    enabled: boolean;
    imported: boolean;
    evmWalletCount: number;
    positionsStatus: 'ok' | 'unconfigured' | 'unavailable';
    positionsError: string | null;
  };
  campaign: {
    asOf: string | null;
    startAt: number;
    maturityAt: number;
    daysElapsed: number;
    daysLeft: number;
    totalDays: number;
    basePoolCap: number;
    expandedPoolCap: number;
    expansionThresholdUsd: number;
    currentPoolCap: number | null;
    ytTotal: number | null;
    onchainTotalSupply: number | null;
    ytEligibleRatioPct: number | null;
    holders: number | null;
    cumulativeCapAllocated: number | null;
    remainingCapPool: number | null;
    dailyEmissionCap: number | null;
    progressToExpansionPct: number | null;
    capPerMillionYtPerDay: number | null;
  };
  market: {
    ytPriceUsd: number | null;
    ptPriceUsd: number | null;
    syPriceUsd: number | null;
    impliedApyPct: number | null;
    underlyingApyPct: number | null;
    liquidityUsd: number | null;
    volume24hUsd: number | null;
    totalTvlUsd: number | null;
    totalTvlAt?: number | null;
    capPriceUsd: number | null;
    capPriceSource: string | null;
  };
  position: {
    totalOnchainYt: number;
    totalEligibleYt: number;
    totalEffectiveYt: number;
    totalCostUsd: number | null;
    basisUsd: number | null;
    basisMode: 'cost' | 'mixed' | 'mark' | 'none';
    currentValueUsd: number | null;
    expectedYieldUsd: number | null;
    netBurnUsd: number | null;
    /** The numeric subtotal is retained for old clients. A false flag rules out use as a whole-wallet balance. */
    accruedCapComplete?: boolean;
    accruedCap: number;
    expectedRemainingCap: number | null;
    expectedTotalCap: number | null;
    expectedCapValueUsd: number | null;
    netPnlUsd: number | null;
    roiPct: number | null;
    breakevenCapPriceUsd: number | null;
    dailyAccrualCapNow: number | null;
    dailyAccrualUsdNow: number | null;
    /** 与 accruedCap 同口径的实时外推速率（仅已计入官方快照的 YT，到期后为 0），供页面逐秒走动。 */
    liveAccrualCapPerDay: number;
  };
  hedge: {
    autoShortCap: number;
    manualShortCap: number;
    /** Explicitly mark a partial subtotal when only one source is available. */
    totalHedgedCapComplete?: boolean;
    totalHedgedCap: number;
    weightedEntryPriceUsd: number | null;
    hedgedNotionalUsd: number | null;
    hedgedUnrealizedPnlUsd: number | null;
    coverageAccruedPct: number | null;
    coverageExpectedPct: number | null;
    netUnhedgedCap: number | null;
    lockedCapValueUsd: number | null;
    positions: CapYtHedgePositionView[];
  };
  settlement: CapYtSettlement | null;
  wallets: CapYtWalletView[];
  scenarios: CapYtScenarioRow[];
  funding: CapYtFundingVenueView[];
  morpho: CapYtMorphoSummaryView;
  dump?: CapYtDumpMonitorView;
  alertsSummary: CapYtAlertsSummary;
  sources: {
    rpc: CapYtSourceHealth;
    cap: CapYtSourceHealth;
    pendle: CapYtSourceHealth;
    price: CapYtSourceHealth;
    funding: CapYtSourceHealth;
    positions: CapYtSourceHealth;
    asset: CapYtSourceHealth;
    morpho: CapYtSourceHealth;
    upbit?: CapYtSourceHealth;
  };
  storage: {
    degraded: boolean;
    error: string | null;
  };
  contracts: typeof CAP_YT_CONTRACTS;
}

export interface CapYtRefreshResult {
  refreshed: boolean;
  cooldownRemainingMs: number;
  snapshot: CapYtSnapshotView;
}

export function capYtTotalTvlAt(data: CapYtSnapshotView, at: number) {
  const { totalTvlAt, totalTvlUsd } = data.market;
  const time = totalTvlAt === undefined && data.sources.pendle?.ok ? data.sources.pendle.at : totalTvlAt;
  return capYtFreshAt(time, at, data.staleAfterMs) ? finiteNonNeg(totalTvlUsd) : null;
}

export interface CapYtHistoryPoint {
  dailyEmissionCap?: number | null;
  at: number;
  ytTotal: number | null;
  holders: number | null;
  cumulativeCapAllocated: number | null;
  ytPriceUsd: number | null;
  capPriceUsd: number | null;
  myEffectiveYt: number | null;
  myAccruedCap: number | null;
}

/** 同一有效快照的派生量。与可能跨轮合并的行情采样隔离，不保存钱包和逐笔空单。 */
export interface CapYtExitSample {
  at: number;
  capPriceUsd: number;
  ytTotal: number;
  fullK: number | null;
  existingShare: number;
}

export interface CapYtHistoryView {
  generatedAt: number;
  range: CapYtHistoryRange;
  from: number;
  to: number;
  campaignPoints: CapYtHistoryPoint[];
  localSamples: CapYtHistoryPoint[];
  exitSamples?: CapYtExitSample[];
  storage: {
    degraded: boolean;
    error: string | null;
  };
}

export function roundNum(value: number | null, digits = 6): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const finiteNonNeg = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

const finiteNum = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const parsePosDec = (raw: string | null | undefined): number | null => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n > 0 ? n : null;
};

const parseAnyDec = (raw: string | null | undefined): number | null => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : null;
};

// 反向合约的盈亏、名义价值可能按 CAP 返回。只能用该仓当前标记价折算币额。
function capAmountUsd(amount: number | null, currency: string | null, mark: number | null): number | null {
  if (amount === null) return null;
  switch (currency?.trim().toUpperCase()) {
    case 'USD': case 'USDT': case 'USDC': return amount;
    case 'CAP': return mark === null ? null : finiteNum(amount * mark);
    default: return null;
  }
}

/** 扣 5% Pendle 收益费后的到期现金息（计价资产 cUSD ≈ $1）。 */
export function computeYtExpectedCashYieldUsd(
  ytQty: number,
  underlyingApy: number | null,
  daysLeft: number,
  yieldFee: number = CAP_YT_CAMPAIGN.pendleYieldFee,
): number | null {
  if (
    !Number.isFinite(ytQty) || ytQty < 0
    || underlyingApy === null || !Number.isFinite(underlyingApy)
    || !Number.isFinite(yieldFee) || yieldFee < 0 || yieldFee > 1
  ) {
    return null;
  }
  if (!Number.isFinite(daysLeft) || daysLeft <= 0) return 0;
  if (ytQty === 0) return 0;
  const yf = daysLeft / 365;
  const base = Math.max(0, 1 + underlyingApy);
  const gross = ytQty * (Math.pow(base, yf) - 1);
  return Math.max(0, gross * (1 - yieldFee));
}

/** 从 Asset HubPositions 提取基础标的精确为 CAP 的永续空单。 */
export function extractCapShortHedgesFromAsset(positions: HubPositions | null | undefined): CapYtHedgePositionView[] {
  if (!positions || !Array.isArray(positions.exchanges)) return [];
  return readCapHedges(positions, Date.now()).hedges;
}

export function readCapHedges(positions: HubPositions, now: number) {
  const out: CapYtHedgePositionView[] = [];
  let configured = false;
  let at = now;
  let error: string | null = null;
  for (const exchange of positions.exchanges) {
    for (const account of exchange.accounts) {
      if (!account.configured) continue;
      configured = true;
      let hasPerpetual = false;
      for (const scope of account.scopes) {
        if (/^options?$/i.test(scope.id) || (exchange.id === 'okx' && /^(futures|margin)$/i.test(scope.id))) continue;
        hasPerpetual = true;
        // generatedAt 随读取刷新，sourceUpdatedAt 是仓位变更时间。空仓和有仓都以该范围的 fetchedAt 为准。
        const fetchedAt = Date.parse(scope.fetchedAt ?? '');
        if (scope.status !== 'live' || scope.error || !capYtFreshAt(fetchedAt, now, POSITIONS_STALE_MS - 1)) {
          error = '部分永续持仓读取失败、尚未就绪或已过期';
        } else {
          at = Math.min(at, fetchedAt);
        }
        if (scope.status !== 'live' && scope.status !== 'stale') continue;
        for (const pos of scope.positions) {
          if (pos.side !== 'short') continue;
          if (!isCapPerpSymbol(pos.symbol, pos.instrumentId)) continue;
          const rawQty = parsePosDec(pos.quantity);
          if (rawQty === null) {
            error = '部分 CAP 空单数量不可用';
            continue;
          }
          const unitRaw = (pos.quantityUnit || '').trim();
          const unitUpper = unitRaw.toUpperCase();
          const contractSize = parsePosDec(pos.contractSize);
          const entry = parsePosDec(pos.entryPrice);
          const mark = parsePosDec(pos.markPrice);
          const refPrice = mark ?? entry;

          let qty: number | null = null;
          if (unitUpper === 'CAP') {
            qty = rawQty;
          } else if (unitUpper === 'USD' || unitUpper === 'USDT') {
            // 反向 USD 名义单位需用标记价/开仓价折算 CAP 币数，缺价时跳过
            qty = refPrice !== null ? rawQty / refPrice : null;
          } else if (/^张[（(]\s*USD\s*\/\s*张\s*[）)]$/.test(unitUpper) || (unitUpper.includes('USD') && (unitUpper.includes('张') || unitUpper.includes('CONT')))) {
            qty = contractSize !== null && refPrice !== null ? (rawQty * contractSize) / refPrice : null;
          } else if (
            /^张[（(]\s*CAP\s*\/\s*张\s*[）)]$/.test(unitUpper)
            || unitUpper === 'CONTRACTS'
            || unitUpper === '张'
            || unitUpper === 'CONT'
          ) {
            // 线性合约张数必须乘以单张 CAP 乘数（如 OKX '张（CAP/张）'），缺失乘数时宁可跳过也不错报张数
            qty = contractSize !== null ? rawQty * contractSize : null;
          } else if (!unitUpper) {
            qty = contractSize !== null ? rawQty * contractSize : rawQty;
          } else {
            // 无法识别的非 CAP 计量单位：保守跳过，避免静默误算
            qty = null;
          }
          if (qty === null || !Number.isFinite(qty) || qty <= 0) {
            error = '部分 CAP 空单数量无法换算';
            continue;
          }
          const notional = capAmountUsd(parsePosDec(pos.notional), pos.notionalCurrency, mark)
            ?? (mark !== null ? qty * mark : entry !== null ? qty * entry : null);
          const upnl = capAmountUsd(parseAnyDec(pos.unrealizedPnl), pos.pnlCurrency, mark);
          const parsedUpdated = pos.sourceUpdatedAt ? Date.parse(pos.sourceUpdatedAt) : (scope.fetchedAt ? Date.parse(scope.fetchedAt) : NaN);
          out.push({
            id: `asset:${exchange.id}:${account.id}:${scope.id}:${pos.id}`,
            source: 'asset',
            venue: exchange.name || exchange.id,
            accountName: account.name || account.id,
            symbol: pos.symbol || pos.instrumentId,
            qty: roundNum(qty, 4) ?? qty,
            ...(unitUpper.includes('USD') ? { markDependentQty: true } : {}),
            entryPriceUsd: entry,
            markPriceUsd: roundNum(mark, 6),
            notionalUsd: roundNum(notional, 2),
            unrealizedPnlUsd: roundNum(upnl, 2),
            note: scope.status === 'stale' ? '资产持仓缓存偏旧' : scope.label,
            updatedAt: Number.isFinite(parsedUpdated) ? parsedUpdated : null,
          });
        }
      }
      if (!hasPerpetual) error = '缺少永续持仓数据';
    }
  }
  return { hedges: out, configured, at, error };
}

export const CAP_YT_DILUTION_SCENARIOS = [
  { id: '25m', label: '轻度稀释 · 2,500 万 YT', yt: 25_000_000, tvlUsd: null },
  { id: '35m', label: '中度稀释 · 3,500 万 YT', yt: 35_000_000, tvlUsd: null },
  { id: '50m', label: '重度稀释 · 5,000 万 YT', yt: 50_000_000, tvlUsd: null },
  { id: '60m', label: '重度稀释 · 6,000 万 YT', yt: 60_000_000, tvlUsd: null },
  { id: '65m', label: '仅稀释 · 6,500 万 YT', yt: 65_000_000, tvlUsd: null },
  { id: '65m_25m', label: '假设 TVL 达 $65M · 6,500 万 YT', yt: 65_000_000, tvlUsd: CAP_YT_CAMPAIGN.expansionTvlUsd },
] as const;

export type CapYtDilutionPresetId = (typeof CAP_YT_DILUTION_SCENARIOS)[number]['id'];

export interface BuildCapYtSnapshotInput {
  expandedAt?: number | null;
  expansionUnavailable?: boolean;
  now: number;
  staleAfterMs: number;
  assetEnabled: boolean;
  assetImported: boolean;
  positionsStatus: 'ok' | 'unconfigured' | 'unavailable';
  positionsError: string | null;
  campaign: CapYtCampaignInput;
  onchainTotalSupply: number | null;
  market: CapYtMarketInput;
  wallets: readonly CapYtWalletInput[];
  autoHedges: readonly CapYtHedgePositionView[];
  capCash?: CapCashRead;
  manualHedges: readonly CapYtManualHedgeRecord[];
  funding: readonly CapYtFundingVenueView[];
  morphoMarkets?: readonly CapYtMorphoMarketInput[];
  dump?: CapYtDumpMonitorView;
  alertsSummary?: CapYtAlertsSummary;
  sources: CollectedSources;
  storage: { degraded: boolean; error: string | null };
}

export function buildCapYtSnapshot(input: BuildCapYtSnapshotInput): CapYtSnapshotView {
  const { now, staleAfterMs, campaign, market } = input;
  const rawStartAt = Number.isFinite(campaign.startMs) ? campaign.startMs : CAP_YT_CAMPAIGN.startMs;
  const rawMaturityAt = Number.isFinite(campaign.maturityMs) ? campaign.maturityMs : CAP_YT_CAMPAIGN.maturityMs;
  const validCampaignWindow = rawMaturityAt > rawStartAt;
  const startAt = validCampaignWindow ? rawStartAt : CAP_YT_CAMPAIGN.startMs;
  const maturityAt = validCampaignWindow ? rawMaturityAt : CAP_YT_CAMPAIGN.maturityMs;
  const totalDays = Math.max(1, (maturityAt - startAt) / 86_400_000);
  const daysElapsed = Math.max(0, Math.min(totalDays, (now - startAt) / 86_400_000));
  const daysLeft = Math.max(0, (maturityAt - now) / 86_400_000);

  const ytTotal = finiteNonNeg(campaign.ytTotal);
  const onchainTotalSupply = finiteNonNeg(input.onchainTotalSupply);
  const sources = capYtSourcesAt(input.sources, now, staleAfterMs);
  const pendleOk = sources.pendle.ok;
  const totalTvlAt = market.totalTvlAt === undefined ? (pendleOk ? sources.pendle.at : null) : market.totalTvlAt;
  const totalTvlUsd = capYtFreshAt(totalTvlAt, now, staleAfterMs) ? finiteNonNeg(market.totalTvlUsd) : null;
  const { expansionTvlUsd, expandedCapPool, baseCapPool } = CAP_YT_CAMPAIGN;
  const matured = now >= maturityAt;
  const epoch = Date.parse(campaign.asOf ?? '');
  const known = input.expandedAt;
  const expandedAt = known != null && known >= startAt && known < maturityAt && known <= now ? known
    : totalTvlUsd !== null && totalTvlUsd >= expansionTvlUsd && totalTvlAt !== null && totalTvlAt >= startAt
      && totalTvlAt < maturityAt ? totalTvlAt : null;
  const officialPool = finiteNonNeg(campaign.capTotal) ?? baseCapPool;
  const poolUnknown = input.expansionUnavailable && expandedAt === null && officialPool < expandedCapPool;
  const confirmedGlobal = finiteNonNeg(campaign.cumulativeCapAllocated);
  const schedule = capRewardSchedule({
    startAt, maturityAt, now, asOf: epoch,
    allocated: poolUnknown ? null : confirmedGlobal,
    officialPool,
    expandedAt,
  });
  const { pool: currentPoolCap, daily: dailyEmissionCap } = schedule;
  const cumulativeCapAllocated = poolUnknown ? confirmedGlobal : schedule.allocated;
  const remainingFor = (pool: number) => matured ? 0 : schedule.valid && cumulativeCapAllocated !== null
    ? Math.max(0, pool - cumulativeCapAllocated) : null;
  const remainingCapPool = remainingFor(currentPoolCap);
  const progressToExpansionPct = totalTvlUsd === null ? null : totalTvlUsd / expansionTvlUsd * 100;
  const ytEligibleRatioPct = ytTotal !== null && onchainTotalSupply !== null && onchainTotalSupply > 0
    ? Math.min(100, (ytTotal / onchainTotalSupply) * 100) : null;
  const capPerMillionYtPerDay = ytTotal !== null && ytTotal > 0 && dailyEmissionCap !== null
    ? dailyEmissionCap * (1_000_000 / ytTotal) : null;

  const ytPriceUsd = pendleOk ? finiteNonNeg(market.ytPriceUsd) : null;
  const ptPriceUsd = pendleOk ? finiteNonNeg(market.ptPriceUsd) : null;
  const syPriceUsd = pendleOk ? finiteNonNeg(market.syPriceUsd) : null;
  const impliedApy = pendleOk && market.impliedApy !== null && Number.isFinite(market.impliedApy) ? market.impliedApy : null;
  const capPriceUsd = sources.price.ok ? finiteNonNeg(market.capPriceUsd) : null;
  const underlyingApy = pendleOk ? finiteNum(market.underlyingApy) : null;
  const liquidityUsd = pendleOk ? finiteNonNeg(market.liquidityUsd) : null;
  const volume24hUsd = pendleOk ? finiteNonNeg(market.volume24hUsd) : null;
  const stale = !sources.cap.ok;
  const walletErrors = input.wallets.map(w => {
    if (w.error) return w.error;
    if (w.unreadable || !input.sources.asset.ok) return '钱包读取失败';
    if (stale || w.accountReadAt !== undefined && !capYtFreshAt(w.accountReadAt, now, staleAfterMs)) return '账户奖励快照已过期';
    if (finiteNonNeg(w.eligibleYt) === null || finiteNonNeg(w.accruedCap) === null) return '账户奖励数据缺失';
    if (epoch > now || !capAccountMatches(epoch, ytTotal, w.asOf, w.accountYtTotal)) return '账户与全网资格快照不一致';
    return null;
  });
  // Replace the group's entire snapshot balance together. Mixing per-wallet fallbacks counts a transfer twice.
  const eligibleSum = input.wallets.reduce((sum, w) => sum + (finiteNonNeg(w.eligibleYt) ?? 0), 0);
  const balanceSum = input.wallets.reduce((sum, w) => sum + (finiteNonNeg(w.onchainYt) ?? 0), 0);
  const hasWallets = input.assetEnabled && input.assetImported && input.wallets.length > 0;
  // 官方累计和整点后的外推共用资格分母，只有余额预测另需本轮链上数据。
  const eligibilityValid = ytTotal !== null && eligibleSum <= ytTotal;
  const accruedCapComplete = hasWallets && eligibilityValid && !stale && sources.asset.ok && !walletErrors.some(Boolean);
  const balancesValid = accruedCapComplete && sources.rpc.ok && input.wallets.every(w => finiteNonNeg(w.onchainYt) !== null)
    && onchainTotalSupply !== null && balanceSum <= onchainTotalSupply;
  const adjustedTotal = ytTotal === null ? null : ytTotal - eligibleSum + balanceSum;
  const projectedTotal = balancesValid && adjustedTotal !== null && adjustedTotal > 0 && adjustedTotal <= onchainTotalSupply
    ? adjustedTotal : null;
  // 本组实时持仓只改变预测份额，不能改变市场 TVL 或奖励池。
  const projectedRemaining = remainingCapPool;

  const totalEffectiveYt = balanceSum;
  let totalAccruedCap = 0;
  let liveAccrualPerDay = 0;
  let costSum = 0;
  let hasAnyCost = false;

  const wallets: CapYtWalletView[] = input.wallets.map((w, index) => {
    const error = walletErrors[index] ?? null;
    const onchain = finiteNonNeg(w.onchainYt);
    const eligible = finiteNonNeg(w.eligibleYt);
    const accruedSnapshot = finiteNonNeg(w.accruedCap);
    const share = !error && eligible !== null && eligibilityValid && ytTotal > 0 ? eligible / ytTotal : 0;
    const accrued = accruedSnapshot === null ? null : accruedSnapshot + share * schedule.added;
    liveAccrualPerDay += share * (dailyEmissionCap ?? 0);
    const pendingEligibility = onchain !== null && onchain > 1 && (eligible === null || onchain - eligible > 1);
    const effectiveYt = onchain ?? 0;
    const costUsd = finiteNonNeg(w.costUsd);
    const override = finiteNonNeg(w.claimedYieldOverrideUsd);
    const claimed = override ?? (sources.rpc.ok ? finiteNonNeg(w.autoClaimedYieldUsd) : null);
    if (accrued !== null) totalAccruedCap += accrued;
    if (costUsd !== null) {
      costSum += costUsd;
      hasAnyCost = true;
    }

    const currentValueUsd = ytPriceUsd !== null ? effectiveYt * ytPriceUsd : null;
    const expectedYieldUsd = computeYtExpectedCashYieldUsd(effectiveYt, underlyingApy, daysLeft);
    const expectedRemainingCap = projectedTotal === null || projectedRemaining === null ? null : projectedRemaining * (effectiveYt / projectedTotal);
    const expectedTotalCap = expectedRemainingCap !== null && accrued !== null ? accrued + expectedRemainingCap : null;

    return {
      walletId: w.walletId,
      name: w.name,
      label: w.label,
      unreadable: w.unreadable,
      onchainYt: roundNum(onchain, 4),
      eligibleYt: roundNum(eligible, 4),
      effectiveYt: roundNum(effectiveYt, 4) ?? 0,
      pendingEligibility,
      accruedCap: roundNum(accrued, 4),
      allocatedSharePct: w.allocatedShare !== null && Number.isFinite(w.allocatedShare)
        ? roundNum(w.allocatedShare * 100, 4)
        : (ytTotal !== null && ytTotal > 0 && eligible !== null ? roundNum((eligible / ytTotal) * 100, 4) : null),
      asOf: w.asOf,
      costUsd: roundNum(costUsd, 2),
      claimedYieldUsd: roundNum(claimed, 6),
      claimedYieldOverrideUsd: override,
      interestSource: override === null && sources.rpc.ok ? w.interestSource ?? null : null,
      interestPendingBlocks: override === null && sources.rpc.ok ? w.interestPendingBlocks ?? null : null,
      interestIssue: claimed === null ? (sources.rpc.ok ? w.interestIssue ?? null : '余额区块待核') : null,
      lastClaimedYieldUsd: override === null && !w.unreadable ? roundNum(finiteNonNeg(w.lastClaimedYieldUsd), 6) : null,
      lastInterestAt: override === null && !w.unreadable ? w.lastInterestAt ?? null : null,
      interestFinalizedAt: override === null && claimed !== null ? w.interestFinalizedAt ?? null : null,
      currentValueUsd: roundNum(currentValueUsd, 2),
      expectedYieldUsd: roundNum(expectedYieldUsd, 2),
      expectedRemainingCap: roundNum(expectedRemainingCap, 2),
      expectedTotalCap: roundNum(expectedTotalCap, 2),
      error,
    };
  });

  const currentValueUsd = ytPriceUsd !== null ? totalEffectiveYt * ytPriceUsd : null;
  const totalCostUsd = hasAnyCost ? costSum : null;
  // 不能以当前剩余 YT 市值替代历史实投。已转出 YT 但仍有奖励或领息的钱包也要核对。
  const participants = wallets.filter((w, i) => w.costUsd !== null || (w.claimedYieldUsd ?? 0) > 0
    || (input.wallets[i]!.onchainYt ?? 0) > 0 || (input.wallets[i]!.eligibleYt ?? 0) > 0 || (input.wallets[i]!.accruedCap ?? 0) > 0);
  const missingCosts = participants.filter(w => w.costUsd === null).length;
  // 零仓钱包在历史核清前仍可能有实收，不能仅凭本轮余额认定它从未参与。
  const missingClaims = wallets.filter(w => w.claimedYieldUsd === null).length;
  const canSettle = balancesValid && !input.storage.degraded;
  const claimedYieldUsd = canSettle && participants.length && !missingClaims
    ? participants.reduce((sum, w) => sum + w.claimedYieldUsd!, 0) : null;
  const netCost = !missingCosts && totalCostUsd !== null && claimedYieldUsd !== null ? totalCostUsd - claimedYieldUsd : null;

  // 逐钱包核算基准成本：有录入成本取录入值，未录入但有持仓的钱包回退其当前市值，避免把未录成本钱包静默按 $0 计算。
  let basisSum = 0;
  let usedMarkFallback = false;
  let missingBasis = false;
  for (const w of wallets) {
    if (w.costUsd !== null) {
      basisSum += w.costUsd;
    } else if (w.effectiveYt > 0) {
      if (w.currentValueUsd !== null) {
        basisSum += w.currentValueUsd;
        usedMarkFallback = true;
      } else {
        missingBasis = true;
      }
    }
  }
  const hasAnyBasisSource = hasAnyCost || totalEffectiveYt > 0;
  const basisMode: 'cost' | 'mixed' | 'mark' | 'none' = !hasAnyBasisSource || missingBasis
    ? 'none'
    : hasAnyCost && usedMarkFallback
      ? 'mixed'
      : hasAnyCost
        ? 'cost'
        : 'mark';
  const basisUsd = basisMode === 'none' ? null : basisSum;
  const expectedYieldUsd = computeYtExpectedCashYieldUsd(totalEffectiveYt, underlyingApy, daysLeft);
  // 成本或实收不完整时保留原先的前瞻情景，显式标注未计已领底息，绝不拼接部分实收。
  const cashReturn = expectedYieldUsd === null ? null : expectedYieldUsd + (netCost !== null ? claimedYieldUsd! : 0);
  const netBurnUsd = basisUsd !== null && cashReturn !== null ? basisUsd - cashReturn : null;

  const expectedRemainingCap = projectedTotal === null || projectedRemaining === null ? null : projectedRemaining * (totalEffectiveYt / projectedTotal);
  const expectedTotalCap = expectedRemainingCap !== null ? totalAccruedCap + expectedRemainingCap : null;
  const expectedCapValueUsd = expectedTotalCap !== null && capPriceUsd !== null ? expectedTotalCap * capPriceUsd : null;
  const netPnlUsd = expectedCapValueUsd !== null && netBurnUsd !== null
    ? expectedCapValueUsd - netBurnUsd
    : null;
  const roiPct = netPnlUsd !== null && basisUsd !== null && basisUsd > 0 ? (netPnlUsd / basisUsd) * 100 : null;
  const breakevenCapPriceUsd = netBurnUsd !== null && expectedTotalCap !== null && expectedTotalCap > 0
    ? Math.max(0, netBurnUsd) / expectedTotalCap
    : null;
  const dailyAccrualCapNow = projectedTotal === null || dailyEmissionCap === null ? null : dailyEmissionCap * (totalEffectiveYt / projectedTotal);
  const dailyAccrualUsdNow = dailyAccrualCapNow !== null && capPriceUsd !== null ? dailyAccrualCapNow * capPriceUsd : null;

  // 合并自动与手动 CAP 永续空单对冲
  const manualViews: CapYtHedgePositionView[] = input.manualHedges.map(h => {
    const mark = capPriceUsd;
    const notional = mark !== null ? h.qty * mark : (h.entryPriceUsd !== null ? h.qty * h.entryPriceUsd : null);
    const upnl = h.entryPriceUsd !== null && mark !== null ? (h.entryPriceUsd - mark) * h.qty : null;
    return {
      id: h.id,
      source: 'manual',
      venue: h.venue,
      accountName: '手动记录',
      symbol: 'CAP-PERP',
      qty: roundNum(h.qty, 4) ?? h.qty,
      entryPriceUsd: roundNum(h.entryPriceUsd, 6),
      markPriceUsd: roundNum(mark, 6),
      notionalUsd: roundNum(notional, 2),
      unrealizedPnlUsd: roundNum(upnl, 2),
      note: h.note,
      updatedAt: h.updatedAt,
    };
  });
  const autoPositionsOk = sources.positions.ok && input.positionsStatus !== 'unavailable';
  const activeAutoHedges = autoPositionsOk
    ? input.autoHedges
    : input.autoHedges.filter(h => h.source !== 'asset');
  const allHedges = [...activeAutoHedges, ...manualViews];
  const autoShortCap = activeAutoHedges.reduce((acc, item) => acc + item.qty, 0);
  const manualShortCap = manualViews.reduce((acc, item) => acc + item.qty, 0);
  const totalHedgedCap = autoShortCap + manualShortCap;
  const hedgeSourcesOk = autoPositionsOk && !input.storage.degraded;
  const completeEntry = allHedges.every(h => h.entryPriceUsd !== null && h.entryPriceUsd > 0);

  let lockedCapValueSum = 0;
  let missingLockedPrice = false;
  let hedgedNotionalSum = 0;
  let completeNotional = hedgeSourcesOk && allHedges.length > 0;
  let upnlSum = 0;
  let completeUpnl = hedgeSourcesOk && allHedges.length > 0;
  for (const h of allHedges) {
    if (h.entryPriceUsd !== null && h.entryPriceUsd > 0) {
      lockedCapValueSum += h.qty * h.entryPriceUsd;
    } else if (capPriceUsd !== null) {
      lockedCapValueSum += h.qty * capPriceUsd;
    } else {
      missingLockedPrice = true;
    }
    if (h.notionalUsd === null) completeNotional = false;
    else hedgedNotionalSum += h.notionalUsd;
    if (h.unrealizedPnlUsd === null) completeUpnl = false;
    else upnlSum += h.unrealizedPnlUsd;
  }
  // 缺入场价时允许情景按现价估值，但不能发布估算的开仓均价或半份浮盈合计。
  const weightedEntryPriceUsd = hedgeSourcesOk && completeEntry && totalHedgedCap > 0 ? lockedCapValueSum / totalHedgedCap : null;
  const lockedCapValueUsd = hedgeSourcesOk
    ? (totalHedgedCap > 0 ? (missingLockedPrice ? null : lockedCapValueSum) : 0)
    : null;
  const coverageAccruedPct = hedgeSourcesOk && accruedCapComplete && totalAccruedCap > 0 ? (totalHedgedCap / totalAccruedCap) * 100 : null;
  const coverageExpectedPct = hedgeSourcesOk && expectedTotalCap !== null && expectedTotalCap > 0 ? (totalHedgedCap / expectedTotalCap) * 100 : null;
  const netUnhedgedCap = hedgeSourcesOk && expectedTotalCap !== null ? expectedTotalCap - totalHedgedCap : null;

  // 锁价只配官方已分配量，剔除 ticking、预期底息、未对冲市值与反向合约按标记价折出的数量。
  const confirmed = input.wallets.reduce((sum, w) => sum + (finiteNonNeg(w.accruedCap) ?? 0), 0);
  // 全部已结算现金只加一次。配对利润按原 YT 净投入分摊，摊薄成本则按全部已分配量计算。
  const cash = input.capCash?.cash ?? null;
  const cashValid = cash && sources.positions.ok && capYtFreshAt(cash.at, now, CAP_YT_CASH_MAX_AGE_MS)
    && cash.from === CAP_YT_CAMPAIGN.startMs && cash.at >= cash.from
    && [cash.netUsd, cash.feesUsd, cash.realizedUsd, cash.fundingUsd].every(Number.isFinite)
    && Math.abs(cash.netUsd - (cash.realizedUsd + cash.feesUsd + cash.fundingUsd)) < 1e-6;
  const settled = cashValid ? cash.netUsd : input.capCash ? null : 0;
  const adjusted = netCost !== null && settled !== null ? netCost - settled : null;
  const unitCost = adjusted !== null && confirmed > 0 ? adjusted / confirmed : null;
  const fixedShorts = hedgeSourcesOk && !allHedges.some(h => h.markDependentQty);
  const matched = fixedShorts ? Math.min(confirmed, totalHedgedCap) : null;
  const matchedValue = matched === null ? null : matched === 0 ? 0
    : completeEntry && weightedEntryPriceUsd !== null ? matched * weightedEntryPriceUsd : null;
  const surplus = matchedValue !== null && adjusted !== null ? matchedValue - adjusted : null;
  // 小于空单数量展示精度的尾差不能充当剩余单价的分母。
  const unmatched = matched === null ? null : confirmed - matched;
  // 持有情景沿用当前规模预测。重新配对现有固定数量空单，不能把预计新增奖励当成今天已锁定的收入。
  const holdForecast = (total: number): CapYtHoldForecast => {
    const futureYield = matured || totalEffectiveYt === 0 ? 0 : expectedYieldUsd;
    const cost = adjusted !== null && futureYield !== null ? adjusted - futureYield : null;
    const pairs = fixedShorts ? Math.min(total, totalHedgedCap) : null;
    const value = pairs === null ? null : pairs === 0 ? 0
      : completeEntry && weightedEntryPriceUsd !== null ? pairs * weightedEntryPriceUsd : null;
    const balance = value !== null && cost !== null ? value - cost : null;
    const unpaired = pairs !== null ? total - pairs : null;
    const pnl = fixedShorts && completeEntry && cost !== null && lockedCapValueUsd !== null
      && (capPriceUsd !== null || total === totalHedgedCap)
      ? lockedCapValueUsd + (total - totalHedgedCap) * (capPriceUsd ?? 0) - cost : null;
    return {
      totalCap: roundNum(total, 4)!, addedCap: roundNum(total - confirmed, 4)!,
      futureYieldUsd: roundNum(futureYield, 2), netCostUsd: roundNum(cost, 2),
      costPerCapUsd: roundNum(cost !== null && total > 0 ? cost / total : null, 8),
      matchedCap: roundNum(pairs, 4), matchedValueUsd: roundNum(value, 2),
      excessShortCap: fixedShorts ? roundNum(Math.max(0, totalHedgedCap - total), 4) : null,
      matchedPnlUsd: roundNum(pairs !== null && pairs > 0 && value !== null && cost !== null && settled !== null
        ? value - (cost + settled) * (pairs / total) + settled : null, 2),
      recoverySurplusUsd: roundNum(balance, 2),
      remainingCostPerCapUsd: roundNum(balance !== null && unpaired !== null && (roundNum(unpaired, 4) ?? 0) > 0
        ? -balance / unpaired : null, 8),
      netPnlUsd: roundNum(pnl, 2),
    };
  };
  const settlement: CapYtSettlement | null = canSettle ? {
    hold: expectedTotalCap !== null && Number.isFinite(expectedTotalCap) ? holdForecast(expectedTotalCap) : null,
    confirmedCap: roundNum(confirmed, 4) ?? 0, missingCosts, missingClaims,
    ...(input.capCash ? { cash: cashValid ? cash : null,
      cashIssue: cashValid ? null : (input.capCash.issue ?? '部分持仓未就绪或历史流水已过期，等待更新'),
      ytNetCostUsd: roundNum(netCost, 2) } : {}),
    claimedYieldUsd: roundNum(claimedYieldUsd, 2), netCostUsd: roundNum(adjusted, 2),
    costPerCapUsd: roundNum(unitCost, 8), matchedCap: roundNum(matched, 4),
    excessShortCap: fixedShorts ? roundNum(Math.max(0, totalHedgedCap - confirmed), 4) : null,
    matchedValueUsd: roundNum(matchedValue, 2),
    lockedPnlUsd: matched !== null && matched > 0 && matchedValue !== null && netCost !== null && settled !== null
      ? roundNum(matchedValue - matched * (netCost / confirmed) + settled, 2)
      : matched === 0 && totalHedgedCap === 0 && confirmed > 0 && netCost !== null && cashValid && cash.trades > 0
        ? roundNum(cash.netUsd, 2) : null,
    recoverySurplusUsd: roundNum(surplus, 2),
    remainingCostPerCapUsd: surplus !== null && unmatched !== null && (roundNum(unmatched, 4) ?? 0) > 0
      ? roundNum(-surplus / unmatched, 8) : null,
  } : null;

  // 多档稀释情景矩阵
  const scenarioSpecs: Array<{ id: string; label: string; yt: number; pool: number }> = [];
  if (!poolUnknown && ytTotal !== null && ytTotal > 0) {
    scenarioSpecs.push({
      id: 'current',
      label: `当前规模 · ${((projectedTotal ?? ytTotal) / 1_000_000).toFixed(2)}M YT`,
      yt: projectedTotal ?? ytTotal,
      pool: currentPoolCap,
    });
  }
  for (const preset of poolUnknown ? [] : CAP_YT_DILUTION_SCENARIOS) {
    const pool = matured ? currentPoolCap : capPoolAtTvl(currentPoolCap, preset.tvlUsd, expansionTvlUsd, expandedCapPool);
    if (preset.tvlUsd !== null && pool === currentPoolCap) continue;
    if (projectedTotal !== null && pool === currentPoolCap && Math.abs(preset.yt - projectedTotal) < 500_000) continue;
    scenarioSpecs.push({ ...preset, pool });
  }

  const scenarios: CapYtScenarioRow[] = scenarioSpecs.map(spec => {
    const remPool = remainingFor(spec.pool);
    if (remPool === null || !balancesValid || (spec.id === 'current' && projectedTotal === null) || spec.yt < totalEffectiveYt) {
      return {
        id: spec.id, label: spec.label + (!hasWallets ? ' · 等待配置钱包' : spec.yt < totalEffectiveYt ? ' · 规模不足' : ' · 数据不一致'),
        targetYtTotal: spec.yt, poolCap: spec.pool, remainingPoolCap: roundNum(remPool, 2),
        mySharePct: null, expectedRemainingCap: null, expectedTotalCap: null, expectedCapValueUsd: null,
        expectedTotalReturnUsd: null, netPnlUsd: null, roiPct: null, breakevenCapPriceUsd: null, hedgedNetPnlUsd: null,
      };
    }
    const share = totalEffectiveYt / spec.yt;
    const remCap = totalEffectiveYt > 0 ? remPool * share : 0;
    const totCap = totalAccruedCap + remCap;
    const capValUsd = capPriceUsd !== null ? totCap * capPriceUsd : null;
    const totReturnUsd = capValUsd !== null && cashReturn !== null ? capValUsd + cashReturn : null;
    const sNetPnl = totReturnUsd !== null && basisUsd !== null ? totReturnUsd - basisUsd : null;
    const sRoi = sNetPnl !== null && basisUsd !== null && basisUsd > 0 ? (sNetPnl / basisUsd) * 100 : null;
    const sBreakeven = netBurnUsd !== null && totCap > 0 ? Math.max(0, netBurnUsd) / totCap : null;
    let hedgedNetPnlUsd: number | null = null;
    if (autoPositionsOk && netBurnUsd !== null && capPriceUsd !== null && lockedCapValueUsd !== null && settled !== null) {
      const unhedgedVal = (totCap - totalHedgedCap) * capPriceUsd;
      hedgedNetPnlUsd = lockedCapValueUsd + unhedgedVal - netBurnUsd + settled;
    }
    return {
      id: spec.id,
      label: spec.label,
      targetYtTotal: spec.yt,
      poolCap: spec.pool,
      remainingPoolCap: roundNum(remPool, 2),
      mySharePct: roundNum(share * 100, 4),
      expectedRemainingCap: roundNum(remCap, 2),
      expectedTotalCap: roundNum(totCap, 2),
      expectedCapValueUsd: roundNum(capValUsd, 2),
      expectedTotalReturnUsd: roundNum(totReturnUsd, 2),
      netPnlUsd: roundNum(sNetPnl, 2),
      roiPct: roundNum(sRoi, 2),
      breakevenCapPriceUsd: roundNum(sBreakeven, 5),
      hedgedNetPnlUsd: roundNum(hedgedNetPnlUsd, 2),
    };
  });

  const morphoList: CapYtMorphoMarketView[] = (input.morphoMarkets ?? []).map(m => {
    const supplyUsd = roundNum(finiteNonNeg(m.supplyUsd), 2);
    const borrowUsd = roundNum(finiteNonNeg(m.borrowUsd), 2);
    const liquidityUsd = roundNum(finiteNonNeg(m.liquidityUsd), 2);
    const util = finiteNonNeg(m.utilization);
    return {
      idShort: shortHex(m.marketId, 6, 4),
      label: m.label,
      isCore: m.isCore,
      listed: m.listed,
      source: m.source,
      collateralSymbol: m.collateralSymbol,
      loanSymbol: m.loanSymbol,
      lltvPct: m.lltv !== null && Number.isFinite(m.lltv) ? roundNum(m.lltv * 100, 2) : null,
      supplyAssets: roundNum(finiteNonNeg(m.supplyAssets), 2),
      borrowAssets: roundNum(finiteNonNeg(m.borrowAssets), 2),
      liquidityAssets: roundNum(finiteNonNeg(m.liquidityAssets), 2),
      supplyUsd,
      borrowUsd,
      liquidityUsd,
      utilizationPct: util !== null ? roundNum(Math.min(100, util * 100), 2) : null,
      borrowApyPct: m.borrowApy !== null && Number.isFinite(m.borrowApy) ? roundNum(m.borrowApy * 100, 2) : null,
      supplyApyPct: m.supplyApy !== null && Number.isFinite(m.supplyApy) ? roundNum(m.supplyApy * 100, 2) : null,
      oracleShort: m.oracle ? shortHex(m.oracle, 6, 4) : null,
      active: (supplyUsd ?? 0) >= 1_000,
    };
  });

  let morphoSupplySum = 0;
  let hasMorphoSupply = false;
  let morphoBorrowSum = 0;
  let hasMorphoBorrow = false;
  let activeMarketCount = 0;
  for (const m of morphoList) {
    if (m.active) activeMarketCount++;
    if (m.supplyUsd !== null) {
      morphoSupplySum += m.supplyUsd;
      hasMorphoSupply = true;
    }
    if (m.borrowUsd !== null) {
      morphoBorrowSum += m.borrowUsd;
      hasMorphoBorrow = true;
    }
  }
  const morphoSummary: CapYtMorphoSummaryView = {
    marketCount: morphoList.length,
    activeMarketCount,
    totalSupplyUsd: hasMorphoSupply ? roundNum(morphoSupplySum, 2) : null,
    totalBorrowUsd: hasMorphoBorrow ? roundNum(morphoBorrowSum, 2) : null,
    markets: morphoList,
  };
  const alertsSummary: CapYtAlertsSummary = input.alertsSummary ?? {
    enabled: false,
    robotAvailable: false,
    activeRuleCount: 0,
    scanOk: true,
    lastAlertAt: null,
  };

  const fundingAtNow = input.funding.map(row => capYtVenueAt(row, now, staleAfterMs));
  const bybitRow = fundingAtNow.find(row => row.venue.trim().toLowerCase() === 'bybit' && row.markPriceUsd !== null && row.markPriceUsd > 0);
  const dumpRefPrice = bybitRow?.markPriceUsd ?? capPriceUsd;
  const dumpRefSource = bybitRow
    ? `${bybitRow.venue}${bybitRow.source === 'platform' ? ' (平台行情)' : ' 公开'}`
    : (capPriceUsd !== null ? market.capPriceSource : null);
  const dumpRefFresh = Boolean(bybitRow || (sources.price.ok && capPriceUsd !== null));
  const dumpView = expireDumpMonitorAt(input.dump, sources.upbit.ok, dumpRefFresh, dumpRefPrice, dumpRefSource, sources.rpc.ok);

  return {
    generatedAt: now,
    saleBasis: canSettle ? { qty: balanceSum, confirmed, adjusted, matchedValue } : null,
    exitMarket: {
      ytPriceUsd, capPriceUsd,
      impliedApyPct: impliedApy === null ? null : impliedApy * 100,
      underlyingApyPct: underlyingApy === null ? null : underlyingApy * 100,
    },
    stale,
    staleAfterMs,
    assetStatus: {
      enabled: input.assetEnabled,
      imported: input.assetImported,
      evmWalletCount: wallets.length,
      positionsStatus: sources.positions.ok ? input.positionsStatus : 'unavailable',
      positionsError: sources.positions.error ?? input.positionsError,
    },
    campaign: {
      asOf: campaign.asOf,
      startAt,
      maturityAt,
      daysElapsed: roundNum(daysElapsed, 2) ?? 0,
      daysLeft,
      totalDays: roundNum(totalDays, 3) ?? 0,
      basePoolCap: CAP_YT_CAMPAIGN.baseCapPool,
      expandedPoolCap: CAP_YT_CAMPAIGN.expandedCapPool,
      expansionThresholdUsd: expansionTvlUsd,
      currentPoolCap: poolUnknown ? null : currentPoolCap,
      ytTotal: roundNum(ytTotal, 2),
      onchainTotalSupply: roundNum(onchainTotalSupply, 2),
      ytEligibleRatioPct: roundNum(ytEligibleRatioPct, 2),
      holders: campaign.holders,
      cumulativeCapAllocated,
      remainingCapPool,
      dailyEmissionCap,
      progressToExpansionPct: roundNum(progressToExpansionPct, 2),
      capPerMillionYtPerDay: roundNum(capPerMillionYtPerDay, 2),
    },
    market: {
      ytPriceUsd: roundNum(ytPriceUsd, 5),
      ptPriceUsd: roundNum(ptPriceUsd, 5),
      syPriceUsd: roundNum(syPriceUsd, 5),
      impliedApyPct: impliedApy !== null ? roundNum(impliedApy * 100, 2) : null,
      underlyingApyPct: underlyingApy !== null ? roundNum(underlyingApy * 100, 2) : null,
      liquidityUsd: roundNum(liquidityUsd, 2),
      volume24hUsd: roundNum(volume24hUsd, 2),
      totalTvlUsd, totalTvlAt,
      capPriceUsd: roundNum(capPriceUsd, 5),
      capPriceSource: capPriceUsd !== null ? market.capPriceSource : null,
    },
    position: {
      totalOnchainYt: roundNum(balanceSum, 4) ?? 0,
      totalEligibleYt: roundNum(eligibleSum, 4) ?? 0,
      totalEffectiveYt: roundNum(totalEffectiveYt, 4) ?? 0,
      totalCostUsd: roundNum(totalCostUsd, 2),
      basisUsd: roundNum(basisUsd, 2),
      basisMode,
      currentValueUsd: roundNum(currentValueUsd, 2),
      expectedYieldUsd: roundNum(expectedYieldUsd, 2),
      netBurnUsd: roundNum(netBurnUsd, 2),
      accruedCapComplete,
      accruedCap: roundNum(totalAccruedCap, 2) ?? 0,
      expectedRemainingCap: roundNum(expectedRemainingCap, 2),
      expectedTotalCap: roundNum(expectedTotalCap, 2),
      expectedCapValueUsd: roundNum(expectedCapValueUsd, 2),
      netPnlUsd: roundNum(netPnlUsd, 2),
      roiPct: roundNum(roiPct, 2),
      breakevenCapPriceUsd: roundNum(breakevenCapPriceUsd, 5),
      dailyAccrualCapNow: roundNum(dailyAccrualCapNow, 2),
      dailyAccrualUsdNow: roundNum(dailyAccrualUsdNow, 2),
      liveAccrualCapPerDay: roundNum(liveAccrualPerDay, 4) ?? 0,
    },
    hedge: {
      autoShortCap: roundNum(autoShortCap, 4) ?? 0,
      manualShortCap: roundNum(manualShortCap, 4) ?? 0,
      totalHedgedCapComplete: hedgeSourcesOk,
      totalHedgedCap: roundNum(totalHedgedCap, 4) ?? 0,
      weightedEntryPriceUsd: roundNum(weightedEntryPriceUsd, 6),
      hedgedNotionalUsd: completeNotional ? roundNum(hedgedNotionalSum, 2) : null,
      hedgedUnrealizedPnlUsd: completeUpnl ? roundNum(upnlSum, 2) : null,
      coverageAccruedPct: roundNum(coverageAccruedPct, 2),
      coverageExpectedPct: roundNum(coverageExpectedPct, 2),
      netUnhedgedCap: roundNum(netUnhedgedCap, 2),
      lockedCapValueUsd: roundNum(lockedCapValueUsd, 2),
      positions: allHedges,
    },
    settlement,
    wallets,
    scenarios,
    funding: fundingAtNow,
    morpho: morphoSummary,
    ...(dumpView ? { dump: dumpView } : {}),
    alertsSummary,
    sources,
    storage: input.storage,
    contracts: CAP_YT_CONTRACTS,
  };
}
