// 币种阶段与见顶见底研判（tokenRegime）核心类型与纯函数状态机（docs/token-regime.md）。
// 严格零 node:* 依赖，可供服务端调度、单元测试与前端纯函数共同引用。
import {
  ADDRESS_TAG_LABELS,
  shortHex,
  UNLOCK_CATEGORY_LABELS,
  unlockPressureClass,
  type AddressTagType,
  type TokenRegimeChainId,
  type UnlockCategory,
  type UnlockPressureClass,
} from './contracts.ts';

export const TOKEN_REGIME_PHASES = [
  'distribution_warning',
  'high_washout',
  'controlled_markup',
  'accumulation_squeeze',
  'dead_cat_bounce',
  'downtrend_bottoming',
  'insufficient_data',
] as const;
export type TokenRegimePhase = (typeof TOKEN_REGIME_PHASES)[number];

export type TokenRegimeTone = 'danger' | 'warning' | 'ok' | 'accent' | 'info' | 'muted';

export interface RegimePhaseMeta {
  phase: TokenRegimePhase;
  label: string;
  shortLabel: string;
  tone: TokenRegimeTone;
  bandFill: string;
  description: string;
}

export const REGIME_PHASE_META: Readonly<Record<TokenRegimePhase, RegimePhaseMeta>> = {
  distribution_warning: {
    phase: 'distribution_warning',
    label: '高位派发预警',
    shortLabel: '高位派发',
    tone: 'danger',
    bandFill: 'rgba(242, 98, 107, 0.14)',
    description: '高位出现充所、按币 OI 骤降、费率坍塌或真外部抛压解锁备抛，优先风控。',
  },
  high_washout: {
    phase: 'high_washout',
    label: '高位洗盘',
    shortLabel: '高位洗盘',
    tone: 'warning',
    bandFill: 'rgba(240, 176, 63, 0.13)',
    description: '价格从阶段高位回撤，关注持仓变化和后续充所动向。',
  },
  controlled_markup: {
    phase: 'controlled_markup',
    label: '控盘主升',
    shortLabel: '控盘主升',
    tone: 'ok',
    bandFill: 'rgba(45, 190, 135, 0.13)',
    description: '价格上行或高位整理，结合按币 OI、资金费率与充所变化判断延续性。',
  },
  accumulation_squeeze: {
    phase: 'accumulation_squeeze',
    label: '筑底/轧空温床',
    shortLabel: '轧空温床',
    tone: 'accent',
    bandFill: 'rgba(56, 189, 248, 0.13)',
    description: '低位横盘止跌同时空头拥挤（深负费率/逆势增仓），存在轧空燃料。',
  },
  dead_cat_bounce: {
    phase: 'dead_cat_bounce',
    label: '脉冲反抽',
    shortLabel: '脉冲反抽',
    tone: 'warning',
    bandFill: 'rgba(240, 176, 63, 0.10)',
    description: '短时急拉但按币 OI 缩减（空头平仓主导），或中低位反弹缺乏增量承接且伴随充所/DEX 卖压。',
  },
  downtrend_bottoming: {
    phase: 'downtrend_bottoming',
    label: '阴跌寻底',
    shortLabel: '阴跌寻底',
    tone: 'muted',
    bandFill: 'rgba(140, 150, 163, 0.10)',
    description: '趋势偏弱、按币 OI 钝化或萎缩，尚未形成轧空或主升结构。',
  },
  insufficient_data: {
    phase: 'insufficient_data',
    label: '样本积累中',
    shortLabel: '样本积累',
    tone: 'muted',
    bandFill: 'rgba(140, 150, 163, 0.06)',
    description: '冷启动或上游缺失，暂不足以计算 14d 位置与按币 OI 趋势。',
  },
};

export type EvidenceDimension = 'perp' | 'onchain' | 'dex' | 'valuation';
export type EvidenceStance = 'supporting' | 'conflicting' | 'neutral';

export interface RegimeEvidence {
  id: string;
  dimension: EvidenceDimension;
  stance: EvidenceStance;
  summary: string;
  measuredAt: number;
}

export type RadarTag =
  | 'extreme_neg_funding'
  | 'extreme_pos_funding'
  | 'funding_spread'
  | 'oi_surge'
  | 'oi_drop'
  | 'price_spike';

export const RADAR_TAG_LABELS: Readonly<Record<RadarTag, string>> = {
  extreme_neg_funding: '极负费率',
  extreme_pos_funding: '极正费率',
  funding_spread: '跨所费差',
  oi_surge: 'OI 急升',
  oi_drop: 'OI 骤降',
  price_spike: '短时剧变',
};

export type PerpHistoryInterval = '5m' | '15m' | '1h' | '4h';
export type DetailTimeRange = '24h' | '3d' | '7d' | '30d';
export const PERP_HISTORY_INTERVALS: readonly PerpHistoryInterval[] = ['5m', '15m', '1h', '4h'];
export const DETAIL_TIME_RANGES: readonly DetailTimeRange[] = ['24h', '3d', '7d', '30d'];

export function validPerpInterval(v: string): v is PerpHistoryInterval {
  return (PERP_HISTORY_INTERVALS as readonly string[]).includes(v);
}

export function validDetailRange(v: string): v is DetailTimeRange {
  return (DETAIL_TIME_RANGES as readonly string[]).includes(v);
}

export interface TokenChainBinding {
  chainId: TokenRegimeChainId;
  tokenAddress: string;
  decimals: number;
  blockscoutBaseUrl: string | null;
}

export interface WatchedTokenRecord {
  id: string;
  symbol: string;
  displayName: string;
  llamaSlug: string | null;
  totalSupply: number | null;
  notes: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  chains: TokenChainBinding[];
}

export interface AddressTagRecord {
  chainId: TokenRegimeChainId;
  address: string;
  tokenId: string | null;
  tagType: AddressTagType;
  label: string;
  exchangeName: string | null;
  source: 'builtin' | 'manual';
  updatedAt: number;
}

export interface UnlockEventRecord {
  id: string;
  tokenId: string;
  unlockAt: number;
  amountTokens: number;
  pctCirculating: number | null;
  category: UnlockCategory;
  pressureClass: UnlockPressureClass;
  recipientAddress: string | null;
  note: string;
  updatedAt: number;
}

export interface PerpBarSample {
  tokenId: string;
  exchange: string;
  interval: PerpHistoryInterval;
  bucketTs: number;
  closePrice: number | null;
  oiCoin: number | null;
  oiUsd: number | null;
  fundingRate8h: number | null;
  fundingAt?: number | null;
  volumeUsd: number | null;
}

export type TransferFlowType = 'cex_inflow' | 'cex_outflow' | 'internal_cex_rebalance' | 'peer_transfer';

export interface OnchainTransferRecord {
  chainId: TokenRegimeChainId;
  tokenId: string;
  tokenAddress: string;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  timestamp: number;
  fromAddress: string;
  toAddress: string;
  amountTokens: number;
  usdValue: number | null;
  flowType: TransferFlowType;
  fromTagType: AddressTagType | null;
  fromLabel: string | null;
  toTagType: AddressTagType | null;
  toLabel: string | null;
  exchangeName: string | null;
}

export interface HolderEntry {
  address: string;
  shortAddress: string;
  balanceTokens: number;
  sharePct: number | null;
  tagType: AddressTagType | null;
  label: string | null;
  exchangeName: string | null;
  tagSource: 'builtin' | 'manual' | null;
}

export type HolderSourceMode = 'blockscout_v2' | 'rpc_multicall3';

export interface HolderSnapshotRecord {
  tokenId: string;
  chainId: TokenRegimeChainId;
  tokenAddress?: string | null;
  capturedAt: number;
  sourceMode: HolderSourceMode;
  top10Pct: number | null;
  top20Pct: number | null;
  totalSupply: number | null;
  holders: HolderEntry[];
}

export interface DexPoolEntry {
  dexId: string;
  pairAddress: string;
  chainId: TokenRegimeChainId;
  tokenAddress: string;
  quoteSymbol: string;
  priceUsd: number | null;
  liquidityUsd: number;
  volumeM5: number;
  volumeH1: number;
  volumeH6: number;
  volumeH24: number;
  buysM5: number;
  sellsM5: number;
  buysH1: number;
  sellsH1: number;
  buysH24: number;
  sellsH24: number;
  fdvUsd: number | null;
}

export interface DexSampleRecord {
  tokenId: string;
  bucketAt: number;
  sampledAt: number;
  liquidityUsd: number;
  volumeM5: number;
  volumeH1: number;
  volumeH6: number;
  volumeH24: number;
  buysM5: number;
  sellsM5: number;
  buysH1: number;
  sellsH1: number;
  buysH24: number;
  sellsH24: number;
  sellShareH1: number | null;
  buySellRatioH1: number | null;
  turnoverToLiqH1: number | null;
  pools: DexPoolEntry[];
}

export interface ValuationSampleRecord {
  tokenId: string;
  bucketAt: number;
  sampledAt: number;
  tvlUsd: number | null;
  fdvUsd: number | null;
  mcapUsd: number | null;
  tvlFdvRatio: number | null;
  source: string;
  fdvPool?: Pick<DexPoolEntry, 'chainId' | 'tokenAddress' | 'pairAddress'> & { sampledAt: number };
}

export interface RegimeHistoryRecord {
  id?: number;
  tokenId: string;
  fromRegime: TokenRegimePhase;
  toRegime: TokenRegimePhase;
  switchedAt: number;
  evidences: RegimeEvidence[];
}

export interface LiveVenueFundingQuote {
  exchange: string;
  symbol: string;
  price: number | null;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  fundingRateRaw: number | null;
  fundingIntervalHours: number | null;
  fundingRate8h: number | null;
  fundingAnnualizedPct: number | null;
  fundingAt: number | null;
  fundingSource: string | null;
  /** Gate 合约持仓张数及每张基础币数量。 */
  oiContracts?: number | null;
  contractSize?: number | null;
  oiCoin: number | null;
  oiUsd: number | null;
  volume24hUsd: number | null;
  updatedAt: number;
}

export interface RadarRowView {
  symbol: string;
  assetClass: string;
  price: number | null;
  change5mPct: number | null;
  change15mPct: number | null;
  change1hPct: number | null;
  change4hPct: number | null;
  change24hPct: number | null;
  fundingRate8h: number | null;
  fundingAnnualizedPct: number | null;
  fundingSpreadAnnPct: number | null;
  fundingVenueCount: number;
  oiCoin: number | null;
  oiUsd: number | null;
  oiPrimaryVenue: string | null;
  oiChange15mPct: number | null;
  oiChange1hPct: number | null;
  oiChange4hPct: number | null;
  volume24hUsd: number | null;
  oiToVolume24h: number | null;
  venues: string[];
  tags: RadarTag[];
  intensity: number;
  watchedTokenId: string | null;
  updatedAt: number;
}

export interface SourceHealthItem {
  key: string;
  label: string;
  ok: boolean;
  degraded: boolean;
  at: number | null;
  cooldownUntil: number | null;
  detail: string;
  error: string | null;
}

export interface FlowCoverage {
  from: number | null;
  through: number | null;
  complete1h: boolean;
  complete24h: boolean;
  detail: string;
}

export interface WatchedTokenSummaryView {
  id: string;
  symbol: string;
  displayName: string;
  llamaSlug: string | null;
  totalSupply: number | null;
  notes: string;
  enabled: boolean;
  chains: TokenChainBinding[];
  regime: TokenRegimePhase;
  candidateRegime: TokenRegimePhase;
  pendingCount: number;
  regimeSince: number | null;
  primaryEvidence: string;
  evidences: RegimeEvidence[];
  price: number | null;
  change24hPct: number | null;
  fundingRate8h: number | null;
  fundingAnnualizedPct: number | null;
  oiCoinTotal: number | null;
  oiSharedVenues: string[];
  oiChange24hPct: number | null;
  flowCoverage: FlowCoverage;
  cexNetInflow1hUsd: number | null;
  cexInflow1hUsd: number | null;
  cexOutflow1hUsd: number | null;
  internalRebalanceCount24h: number | null;
  cexNetInflow24hUsd: number | null;
  cexInflow24hUsd: number | null;
  cexOutflow24hUsd: number | null;
  dexSellShareH1: number | null;
  dexBuySellRatioH1: number | null;
  tvlUsd: number | null;
  fdvUsd: number | null;
  tvlFdvRatio: number | null;
  upcomingRealUnlock7dTokens: number;
  upcomingRealUnlock7dPct: number | null;
  updatedAt: number;
}

export interface TokenRegimeAlertsSummary {
  enabled: boolean;
  robotAvailable: boolean;
  robotName: string | null;
  activeRuleCount: number;
  recent24hCount: number;
}

export interface TokenRegimeStateView {
  generatedAt: number;
  lastPollAt?: number | null;
  samplingEnabled: boolean;
  storageAvailable: boolean;
  storageError: string | null;
  perpSourceMode: 'monitor_perpetual' | 'public_rest_fallback';
  sources: SourceHealthItem[];
  kpis: {
    radarCandidateCount: number;
    watchedCount: number;
    watchedLimit: number;
    highRiskOrSqueezeCount: number;
    alerts24hCount: number;
    alphaCandidate45_90Count?: number;
  };
  radar: RadarRowView[];
  watchlist: WatchedTokenSummaryView[];
  alerts: TokenRegimeAlertsSummary;
}

export interface OverlaySeriesPoint {
  time: number;
  price: number | null;
  oiCoinSameSet: number | null;
  oiByVenue: Record<string, number | null>;
  fundingRate8h: number | null;
  fundingByVenue: Record<string, number | null>;
  regime: TokenRegimePhase | null;
}

export interface TokenRegimeDetailView {
  generatedAt: number;
  token: WatchedTokenSummaryView;
  range: DetailTimeRange;
  interval: PerpHistoryInterval;
  effectiveInterval?: PerpHistoryInterval;
  series: OverlaySeriesPoint[];
  oiVenues: string[];
  regimeHistory: RegimeHistoryRecord[];
  perpQuotes: LiveVenueFundingQuote[];
  perpVenueCoverage: Array<{
    exchange: string;
    available: boolean;
    oiCoin: number | null;
    oiChange1hPct: number | null;
    oiChange4hPct: number | null;
    oiChange24hPct: number | null;
    lastBarAt: number | null;
    error: string | null;
  }>;
  onchain: {
    holders: HolderSnapshotRecord[];
    transfers: OnchainTransferRecord[];
    internalRebalanceCount24h: number | null;
    cexInflow1hUsd: number | null;
    cexOutflow1hUsd: number | null;
    cexNetInflow1hUsd: number | null;
    cexNetInflow24hUsd: number | null;
    tags: AddressTagRecord[];
    cursors: Array<{
      chainId: TokenRegimeChainId;
      tokenAddress: string;
      lastBlock: number | null;
      coveredFrom: number | null;
      coveredTo: number | null;
      truncated: boolean;
      endpointLabel: string | null;
      lastScanAt: number | null;
      lastError: string | null;
    }>;
  };
  dex: DexSampleRecord | null;
  valuation: {
    latest: ValuationSampleRecord | null;
    unlocks: UnlockEventRecord[];
    realUnlock7dTokens: number;
    realUnlock30dTokens: number;
    realUnlock7dPct: number | null;
    realUnlock30dPct: number | null;
    nominalUnlock7dTokens: number;
    nominalUnlock30dTokens: number;
  };
}

export interface SearchCandidateResult {
  query: string;
  contracts: Array<{
    chainId: TokenRegimeChainId;
    chainName: string;
    tokenAddress: string;
    symbol: string;
    name: string;
    liquidityUsd: number;
    priceUsd: number | null;
    dexId: string;
    pairAddress: string;
    fdvUsd: number | null;
  }>;
  protocols: Array<{
    slug: string;
    name: string;
    symbol: string;
    tvlUsd: number | null;
    category: string | null;
  }>;
  errors: string[];
}

/** 未指定币种时操作全市场雷达和整个观察池，指定币种时只改该币的深度采样。 */
export interface TokenRegimeSamplingChange {
  samplingEnabled: boolean;
  tokenId?: string;
}

export interface TokenRegimeRefreshResult {
  refreshed: boolean;
  cooldownRemainingMs: number;
  state: TokenRegimeStateView;
}

/** 比较前后两时刻同一可用交易所子集的按币 OI 变化（防缺腿假骤降铁律）。 */
export interface SameVenueOiComparison {
  sharedVenues: string[];
  prevTotal: number | null;
  currTotal: number | null;
  changePct: number | null;
  perVenueChangePct: Record<string, number>;
}

export function compareSameVenueOi(
  prevByVenue: Readonly<Record<string, number | null | undefined>>,
  currByVenue: Readonly<Record<string, number | null | undefined>>,
): SameVenueOiComparison {
  const sharedVenues: string[] = [];
  let prevTotal = 0;
  let currTotal = 0;
  const perVenueChangePct: Record<string, number> = {};
  const venues = new Set([...Object.keys(prevByVenue), ...Object.keys(currByVenue)]);
  for (const venue of [...venues].sort()) {
    const prev = prevByVenue[venue];
    const curr = currByVenue[venue];
    if (
      typeof prev === 'number'
      && Number.isFinite(prev)
      && prev > 0
      && typeof curr === 'number'
      && Number.isFinite(curr)
      && curr >= 0
    ) {
      sharedVenues.push(venue);
      prevTotal += prev;
      currTotal += curr;
      perVenueChangePct[venue] = ((curr - prev) / prev) * 100;
    }
  }
  if (sharedVenues.length === 0 || prevTotal <= 0) {
    return { sharedVenues: [], prevTotal: null, currTotal: null, changePct: null, perVenueChangePct: {} };
  }
  return {
    sharedVenues,
    prevTotal,
    currTotal,
    changePct: ((currTotal - prevTotal) / prevTotal) * 100,
    perVenueChangePct,
  };
}

export function isCexTagType(tag: AddressTagType | null | undefined): boolean {
  return tag === 'cex_hot' || tag === 'cex_cold';
}

/**
 * 链上转账归因纯函数：
 * - CEX -> CEX 归类为 internal_cex_rebalance，绝不计入净充所量或触发大额充所告警；
 * - 非 CEX -> CEX 归类为 cex_inflow；
 * - CEX -> 非 CEX 归类为 cex_outflow；
 */
export function classifyTransferFlow(
  fromTag: AddressTagType | null | undefined,
  toTag: AddressTagType | null | undefined,
): TransferFlowType {
  const fromCex = isCexTagType(fromTag);
  const toCex = isCexTagType(toTag);
  if (fromCex && toCex) return 'internal_cex_rebalance';
  if (!fromCex && toCex) return 'cex_inflow';
  if (fromCex && !toCex) return 'cex_outflow';
  return 'peer_transfer';
}

export interface RadarClassifyInput {
  fundingRate8h: number | null;
  fundingSpreadAnnPct: number | null;
  fundingVenueCount: number;
  oiChange15mPct: number | null;
  oiChange1hPct: number | null;
  change15mPct: number | null;
  change1hPct: number | null;
}

export function classifyRadarTags(input: RadarClassifyInput): { tags: RadarTag[]; intensity: number } {
  const tags: RadarTag[] = [];
  let intensity = 0;

  if (input.fundingRate8h !== null && Number.isFinite(input.fundingRate8h)) {
    if (input.fundingRate8h <= -0.0005) {
      tags.push('extreme_neg_funding');
      intensity += Math.min(40, Math.abs(input.fundingRate8h) * 20_000);
    } else if (input.fundingRate8h >= 0.0005) {
      tags.push('extreme_pos_funding');
      intensity += Math.min(40, Math.abs(input.fundingRate8h) * 20_000);
    }
  }
  if (
    input.fundingVenueCount >= 2
    && input.fundingSpreadAnnPct !== null
    && Number.isFinite(input.fundingSpreadAnnPct)
    && input.fundingSpreadAnnPct >= 40
  ) {
    tags.push('funding_spread');
    intensity += Math.min(35, input.fundingSpreadAnnPct / 3);
  }
  if (
    (input.oiChange15mPct !== null && Number.isFinite(input.oiChange15mPct) && input.oiChange15mPct >= 8)
    || (input.oiChange1hPct !== null && Number.isFinite(input.oiChange1hPct) && input.oiChange1hPct >= 15)
  ) {
    tags.push('oi_surge');
    intensity += Math.min(40, Math.max(input.oiChange15mPct ?? 0, input.oiChange1hPct ?? 0));
  }
  if (input.oiChange1hPct !== null && Number.isFinite(input.oiChange1hPct) && input.oiChange1hPct <= -12) {
    tags.push('oi_drop');
    intensity += Math.min(45, Math.abs(input.oiChange1hPct) * 1.4);
  }
  const abs15m = input.change15mPct !== null && Number.isFinite(input.change15mPct) ? Math.abs(input.change15mPct) : 0;
  const abs1h = input.change1hPct !== null && Number.isFinite(input.change1hPct) ? Math.abs(input.change1hPct) : 0;
  if (abs15m >= 5 || abs1h >= 10) {
    tags.push('price_spike');
    intensity += Math.min(40, Math.max(abs15m * 2, abs1h * 1.5));
  }

  return { tags, intensity: Math.round(intensity * 10) / 10 };
}

export interface RegimeEvaluationInput {
  symbol: string;
  now: number;
  price: number | null;
  /** 当前价在近 14d/30d 区间中的分位（0–100），样本不足时为 null。 */
  pricePercentile14d: number | null;
  /** 用于分位计算的实际历史跨度（天，不足 13 天时在文案中如实标注，避免将 4 天窗口标作 14d）。 */
  priceSpanDays?: number | null;
  /** 距 14d/30d 阶段高点的回撤比例（% 正数，如 12 表示回撤 12%）。 */
  drawdownFromHighPct: number | null;
  /** 距 14d/30d 低点涨幅（%）。 */
  gainFromLowPct: number | null;
  change1hPct: number | null;
  change24hPct: number | null;
  change7dPct: number | null;
  /** 是否站上短期均线（如 24h MA）。 */
  aboveShortMa: boolean | null;
  /** 历史有效 K 线根数（至少需要若干根才能建立位置判断）。 */
  historyBarsCount: number;
  /** 同集合按币 OI 变化。 */
  oiSharedVenues: readonly string[];
  oiChange1hPct: number | null;
  oiChange4hPct: number | null;
  oiChange24hPct: number | null;
  /** 资金费率特征（8h 折算小数，如 -0.0005 = -0.05% / 8h）。 */
  fundingRate8h: number | null;
  fundingPrev4hAvg8h: number | null;
  /** 当前及前 4h 均有规范值的同一合约集合。 */
  comparableFunding8h?: number | null;
  fundingSpreadAnnPct: number | null;
  fundingVenueCount: number;
  /** 链上特征（已剔除 CEX 内部归集）。 */
  hasOnchainBinding: boolean;
  flowCoverage: FlowCoverage;
  cexInflow24hUsd: number | null;
  cexNetInflow24hUsd: number | null;
  cexInflow1hUsd: number | null;
  mmOrTreasuryInflow24hUsd: number | null;
  internalCexRebalanceCount24h: number | null;
  top10HolderPct: number | null;
  /** DEX 特征。 */
  dexSellShareH1: number | null;
  dexLiquidityChange24hPct: number | null;
  /** 估值与解锁特征。 */
  tvlFdvRatio: number | null;
  realUnlock7dTokens: number;
  realUnlock7dPct: number | null;
  nominalUnlock7dTokens: number;
  realUnlockRecipientOutflowUsd: number | null;
}

export interface RegimeEvaluationResult {
  candidate: TokenRegimePhase;
  /** 链上大额充所 + 同集合按币 OI 骤降同时命中 -> 0 延迟切入高位派发预警。 */
  urgentDistribution: boolean;
  evidences: RegimeEvidence[];
  primaryEvidence: string;
}

function fmtUsdBrief(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtPctSigned(value: number, digits = 1): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`;
}

function fmtRate8hPct(rate: number): string {
  const pct = rate * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(3)}%/8h`;
}

export function evaluateTokenRegime(input: RegimeEvaluationInput): RegimeEvaluationResult {
  if (!input.hasOnchainBinding || !input.flowCoverage?.complete24h) {
    input = {
      ...input, cexNetInflow24hUsd: null, cexInflow24hUsd: null, mmOrTreasuryInflow24hUsd: null,
      internalCexRebalanceCount24h: null, realUnlockRecipientOutflowUsd: null,
    };
  }
  if (!input.hasOnchainBinding || !input.flowCoverage?.complete1h) input = { ...input, cexInflow1hUsd: null };
  const evidences: RegimeEvidence[] = [];
  const push = (dimension: EvidenceDimension, stance: EvidenceStance, summary: string, key: string) => {
    const measuredAt = dimension === 'onchain' ? input.flowCoverage?.through ?? input.now : input.now;
    evidences.push({ id: `${dimension}-${key}`, dimension, stance, summary, measuredAt });
  };

  // 0. 样本充足性检查
  const missingParts: string[] = [];
  if (input.price === null || !Number.isFinite(input.price) || input.price <= 0) missingParts.push('实时价格');
  if (input.pricePercentile14d === null || input.historyBarsCount < 4) missingParts.push('历史 K 线位置');
  const oiCompletelyMissing =
    input.oiSharedVenues.length === 0
    && input.oiChange1hPct === null
    && input.oiChange4hPct === null
    && input.oiChange24hPct === null;
  if (oiCompletelyMissing || (input.oiSharedVenues.length === 0 && input.oiChange4hPct === null && input.oiChange24hPct === null)) {
    missingParts.push('按币 OI 趋势');
  }
  if (
    missingParts.length >= 2
    || oiCompletelyMissing
    || input.price === null
    || !Number.isFinite(input.price)
    || input.price <= 0
    || input.pricePercentile14d === null
  ) {
    push(
      'perp',
      'neutral',
      `[衍生品·中性] 样本积累中：尚缺 ${missingParts.join('、')}，待后续历史回补或至少完成 4 根 K 线与按币 OI 采样后自动研判。`,
      'insufficient',
    );
    if (input.nominalUnlock7dTokens > 0) {
      push(
        'valuation',
        'neutral',
        `[解锁·中性] 未来 7 日存在 ${Math.round(input.nominalUnlock7dTokens).toLocaleString('en-US')} 枚假内部解锁（生态/基金会/储备），未见向 CEX 转出前不计入外部抛压。`,
        'nominal-unlock',
      );
    }
    return {
      candidate: 'insufficient_data',
      urgentDistribution: false,
      evidences,
      primaryEvidence: evidences[0]?.summary ?? '样本积累中',
    };
  }

  const venuesText = input.oiSharedVenues.length > 0 ? input.oiSharedVenues.join('+') : '暂无同集合';
  const pct = input.pricePercentile14d;
  const dd = input.drawdownFromHighPct;
  const gainFromLow = input.gainFromLowPct;
  const chg24Text = input.change24hPct !== null ? `24h ${fmtPctSigned(input.change24hPct)}` : '24h 涨跌未知';
  const ddClause = dd !== null ? `，距高点回撤 ${dd.toFixed(1)}%` : '';
  const spanDays = input.priceSpanDays !== undefined && input.priceSpanDays !== null && Number.isFinite(input.priceSpanDays) && input.priceSpanDays > 0
    ? input.priceSpanDays
    : 14;
  const spanLabel = spanDays >= 13 ? '14d' : `近 ${Math.max(1, Math.round(spanDays))}d`;

  // 关键原子信号
  const inflowText = input.cexInflow1hUsd !== null && input.cexInflow1hUsd >= 50_000
    ? `1h CEX 充所 ${fmtUsdBrief(input.cexInflow1hUsd)}`
    : input.cexNetInflow24hUsd !== null
      ? `24h CEX 净流入 ${fmtUsdBrief(input.cexNetInflow24hUsd)}`
      : 'CEX 充所';
  const heavyCexInflow =
    (input.cexNetInflow24hUsd !== null && input.cexNetInflow24hUsd >= 150_000)
    || (input.cexInflow1hUsd !== null && input.cexInflow1hUsd >= 50_000)
    || (input.mmOrTreasuryInflow24hUsd !== null && input.mmOrTreasuryInflow24hUsd >= 50_000);
  const extremeCexInflow =
    (input.cexNetInflow24hUsd !== null && input.cexNetInflow24hUsd >= 500_000)
    || (input.mmOrTreasuryInflow24hUsd !== null && input.mmOrTreasuryInflow24hUsd >= 200_000);
  const strongCexOutflow = input.cexNetInflow24hUsd !== null && input.cexNetInflow24hUsd <= -80_000;
  const oiSharpDrop =
    (input.oiChange4hPct !== null && input.oiChange4hPct <= -12)
    || (input.oiChange24hPct !== null && input.oiChange24hPct <= -15)
    || (input.oiChange1hPct !== null && input.oiChange1hPct <= -12);
  const oiContracting =
    (input.oiChange4hPct !== null && input.oiChange4hPct <= -5)
    || (input.oiChange24hPct !== null && input.oiChange24hPct <= -5)
    || (input.oiChange1hPct !== null && input.oiChange1hPct <= -5);
  const oiRising =
    (input.oiChange24hPct !== null && input.oiChange24hPct >= 5)
    || (input.oiChange4hPct !== null && input.oiChange4hPct >= 3);
  const oiExpandingMild =
    !oiRising
    && !oiContracting
    && ((input.oiChange24hPct !== null && input.oiChange24hPct >= 0) || (input.oiChange4hPct !== null && input.oiChange4hPct >= 0));
  const comparableFunding = input.comparableFunding8h === undefined ? input.fundingRate8h : input.comparableFunding8h;
  const fundingCollapse =
    input.fundingPrev4hAvg8h !== null
    && comparableFunding !== null
    && input.fundingPrev4hAvg8h >= 0.0004
    && input.fundingPrev4hAvg8h - comparableFunding >= 0.0004
    && comparableFunding <= 0.00005;
  const dexSellHeavy =
    input.dexSellShareH1 !== null
    && input.dexSellShareH1 >= 0.6
    && (input.dexLiquidityChange24hPct === null || input.dexLiquidityChange24hPct <= -5);
  const realUnlockHeavy =
    (input.realUnlock7dPct !== null && input.realUnlock7dPct >= 1.0)
    || (input.realUnlockRecipientOutflowUsd !== null && input.realUnlockRecipientOutflowUsd >= 50_000);
  const deepNegFunding = input.fundingRate8h !== null && input.fundingRate8h <= -0.0004;
  const extremePosFunding = input.fundingRate8h !== null && input.fundingRate8h >= 0.0005;

  // 始终记录假内部解锁中性说明（不参与供给冲击判定）
  const appendContext = () => {
    if (input.hasOnchainBinding && input.cexNetInflow24hUsd === null) {
      push('onchain', 'neutral', '[链上·中性] 24h 充提窗口不完整，净流向未知。', 'flow-incomplete');
    }
    if (input.nominalUnlock7dTokens > 0) {
      push(
        'valuation',
        'neutral',
        `[解锁·中性] 未来 7 日存在 ${Math.round(input.nominalUnlock7dTokens).toLocaleString('en-US')} 枚假内部解锁（生态/基金会/储备），未见向 CEX 转出前不计入外部抛压。`,
        'nominal-unlock',
      );
    }
  };

  // 1. 高位派发预警（风控最高优先级）
  const inHighZone = pct >= 65 || (gainFromLow !== null && gainFromLow >= 100);
  if (inHighZone) {
    let distHits = 0;
    const distReasons: Array<{ dim: EvidenceDimension; key: string; text: string }> = [];

    if (heavyCexInflow) {
      distHits++;
      const mmText = input.mmOrTreasuryInflow24hUsd !== null && input.mmOrTreasuryInflow24hUsd >= 50_000
        ? `24h 做市商/金库充所 ${fmtUsdBrief(input.mmOrTreasuryInflow24hUsd)}，`
        : '';
      const rebText = input.internalCexRebalanceCount24h !== null && input.internalCexRebalanceCount24h > 0
        ? `已剔除 ${input.internalCexRebalanceCount24h} 笔 CEX 内部归集`
        : '已过滤 CEX 内部归集';
      distReasons.push({
        dim: 'onchain',
        key: 'dist-cex-inflow',
        text: `[链上·支持] ${inflowText}（${mmText}${rebText}），存在高位派发备抛迹象。`,
      });
    }
    const stalledOrBroken = input.aboveShortMa === false || (input.change24hPct !== null && input.change24hPct <= 1);
    if (oiSharpDrop && (stalledOrBroken || heavyCexInflow)) {
      distHits++;
      const dropVal = input.oiChange4hPct !== null && input.oiChange4hPct <= -12
        ? `4h ${fmtPctSigned(input.oiChange4hPct)}`
        : input.oiChange24hPct !== null && input.oiChange24hPct <= -15
          ? `24h ${fmtPctSigned(input.oiChange24hPct)}`
          : input.oiChange1hPct !== null
            ? `1h ${fmtPctSigned(input.oiChange1hPct)}`
            : '幅度未知';
      distReasons.push({
        dim: 'perp',
        key: 'dist-oi-drop',
        text: stalledOrBroken
          ? `[衍生品·支持] ${venuesText} 同集合按币 OI 骤降 ${dropVal}，价格处于 ${spanLabel} 分位 ${pct.toFixed(0)}% 高位且上攻乏力。`
          : `[衍生品·支持] ${venuesText} 同集合按币 OI 骤降 ${dropVal}，价格虽处 ${spanLabel} 分位 ${pct.toFixed(0)}% 高位但筹码正加速撤离。`,
      });
    }
    if (fundingCollapse) {
      distHits++;
      if (comparableFunding !== null && input.fundingPrev4hAvg8h !== null) {
        distReasons.push({
          dim: 'perp',
          key: 'dist-funding-collapse',
          text: `[衍生品·支持] 同组交易所 8h 资金费率从前 4h 均值 ${fmtRate8hPct(input.fundingPrev4hAvg8h)} 坍塌至 ${fmtRate8hPct(comparableFunding)}，高位多头承接衰退。`,
        });
      }
    }
    if (dexSellHeavy) {
      distHits++;
      if (input.dexSellShareH1 !== null) {
        distReasons.push({
          dim: 'dex',
          key: 'dist-dex-sell',
          text: `[DEX·支持] 近 1h 卖出笔数占比 ${(input.dexSellShareH1 * 100).toFixed(1)}%${input.dexLiquidityChange24hPct === null ? '（缺少 24h 深度基线）' : ' 且池子深度回落'}，链上现货抛压偏重。`,
        });
      }
    }
    if (realUnlockHeavy) {
      distHits++;
      distReasons.push({
        dim: 'valuation',
        key: 'dist-real-unlock',
        text: `[解锁·支持] 未来 7 日存在真外部抛压解锁${input.realUnlock7dPct !== null ? `（占流通 ${input.realUnlock7dPct.toFixed(2)}%）` : ''}${input.realUnlockRecipientOutflowUsd !== null && input.realUnlockRecipientOutflowUsd >= 50_000 ? `且关联地址已转出 ${fmtUsdBrief(input.realUnlockRecipientOutflowUsd)}` : ''}。`,
      });
    }

    const urgentDistribution = heavyCexInflow && oiSharpDrop;
    const extremeInflowWithPressure =
      extremeCexInflow
      && (stalledOrBroken || extremePosFunding || (input.dexSellShareH1 !== null && input.dexSellShareH1 >= 0.52));
    if (distHits >= 2 || urgentDistribution || extremeInflowWithPressure) {
      for (const r of distReasons) push(r.dim, 'supporting', r.text, r.key);
      if (extremeInflowWithPressure && distHits < 2) {
        push(
          'perp',
          'supporting',
          `[衍生品·支持] 价格处于 ${spanLabel} 高位分位 ${pct.toFixed(0)}%，超大额充所叠加${stalledOrBroken ? '价格滞涨' : extremePosFunding ? '正费率过热' : 'DEX 卖压抬头'}，触发高位派发预警。`,
          'dist-extreme-inflow-pressure',
        );
      }
      if (strongCexOutflow && input.cexNetInflow24hUsd !== null) {
        push(
          'onchain',
          'conflicting',
          `[链上·冲突保留] 近 24h CEX 仍呈净流出 ${fmtUsdBrief(Math.abs(input.cexNetInflow24hUsd))}，需观察是否仅合约端减仓。`,
          'dist-conflict-outflow',
        );
      }
      appendContext();
      return {
        candidate: 'distribution_warning',
        urgentDistribution,
        evidences,
        primaryEvidence: evidences[0]!.summary,
      };
    }
  }

  const quickRally =
    (input.change24hPct !== null && input.change24hPct >= 8)
    || (input.change1hPct !== null && input.change1hPct >= 5);

  // 2. 高位洗盘（排除正在 1h 急拉反抽或 OI 骤降/显著缩减，避免截胡脉冲反抽或输出“OI 趋稳”的矛盾文案）
  const active1hRip = input.change1hPct !== null && input.change1hPct >= 5;
  if (pct >= 60 && dd !== null && dd >= 8 && dd <= 25 && !active1hRip && !oiSharpDrop && !oiContracting && !fundingCollapse && !dexSellHeavy) {
    push(
      'perp',
      'supporting',
      `[衍生品·支持] 价格处于 ${spanLabel} 分位 ${pct.toFixed(0)}% 高位区间并距阶段高点回撤 ${dd.toFixed(1)}%，按币 OI（${venuesText}）去杠杆后趋稳，未见坍塌。`,
      'washout-price',
    );
    if (heavyCexInflow) {
      push(
        'onchain',
        'conflicting',
        `[链上·冲突保留] 回撤期间出现 ${inflowText}（已过滤内部归集），降置信度并需警惕洗盘转为高位派发。`,
        'washout-conflict-inflow',
      );
    } else if (input.cexNetInflow24hUsd !== null) {
      push(
        'onchain',
        'supporting',
        `[链上·支持] 回撤期间未见显著 CEX 净充所或做市商大额转入（24h 净流 ${fmtUsdBrief(input.cexNetInflow24hUsd)}）。`,
        'washout-onchain',
      );
    }
    if (input.fundingRate8h !== null) {
      push(
        'perp',
        'supporting',
        `[衍生品·支持] 当前 8h 资金费率回落至温和区间 ${fmtRate8hPct(input.fundingRate8h)}，杠杆拥挤度有所释放。`,
        'washout-funding',
      );
    }
    appendContext();
    return {
      candidate: 'high_washout',
      urgentDistribution: false,
      evidences,
      primaryEvidence: evidences[0]!.summary,
    };
  }

  // 3. 控盘主升（真增仓推进 / 强势突破且 OI 未缩减 / 高位强势横盘整理；单维度充所或 OI 微降以冲突保留警示，不误归阴跌）
  const bullishTrend =
    input.aboveShortMa !== false
    && ((input.change7dPct !== null && input.change7dPct >= 12) || (input.change24hPct !== null && input.change24hPct >= 6))
    && pct >= 45;
  const lowBreakoutWithOi =
    quickRally
    && input.aboveShortMa !== false
    && oiRising
    && !heavyCexInflow
    && !dexSellHeavy;
  const highZoneStrongHold =
    pct >= 65
    && dd !== null
    && dd < 8
    && input.aboveShortMa !== false
    && !oiContracting
    && !heavyCexInflow
    && (input.change24hPct === null || input.change24hPct >= -1)
    && (input.oiChange24hPct === null || input.oiChange24hPct >= -2)
    && (input.oiChange4hPct === null || input.oiChange4hPct >= -2);
  const markupByBreakout = (bullishTrend && !oiContracting) || lowBreakoutWithOi;

  if (markupByBreakout || highZoneStrongHold) {
    const oiDeltaStr = input.oiChange24hPct !== null
      ? `24h ${fmtPctSigned(input.oiChange24hPct)}`
      : input.oiChange4hPct !== null
        ? `4h ${fmtPctSigned(input.oiChange4hPct)}`
        : input.oiChange1hPct !== null
          ? `1h ${fmtPctSigned(input.oiChange1hPct)}`
          : '变化未知';
    if (markupByBreakout) {
      const oiPhrase = oiRising
        ? `${venuesText} 同集合按币 OI 同步增仓 ${oiDeltaStr}，属真增仓推进`
        : oiExpandingMild
          ? `${venuesText} 同集合按币 OI 温和抬升 ${oiDeltaStr}（未现空头回补式骤降），多头推进有效`
          : `${venuesText} 同集合按币 OI ${oiDeltaStr}，价格强势突破领涨`;
      push(
        'perp',
        'supporting',
        `[衍生品·支持] 价格站稳上行（${spanLabel} 分位 ${pct.toFixed(0)}%，${chg24Text}），${oiPhrase}。`,
        'markup-oi',
      );
    } else {
      push(
        'perp',
        'supporting',
        `[衍生品·支持] 价格高位强势整理（${spanLabel} 分位 ${pct.toFixed(0)}%${ddClause}，${chg24Text}），站稳短期均线且 ${venuesText} 按币 OI ${oiDeltaStr}。`,
        'markup-high-hold',
      );
    }
    if (!oiRising && !oiExpandingMild && (input.oiChange24hPct !== null || input.oiChange4hPct !== null)) {
      push(
        'perp',
        'conflicting',
        `[衍生品·冲突保留] 拉升期按币 OI 略有回落（${oiDeltaStr}），说明存在部分空头止损离场，需关注后续能否转为增量承接。`,
        'markup-oi-soft',
      );
    }
    if (heavyCexInflow) {
      const mmText = input.mmOrTreasuryInflow24hUsd !== null && input.mmOrTreasuryInflow24hUsd >= 50_000
        ? `24h 做市商/金库充所 ${fmtUsdBrief(input.mmOrTreasuryInflow24hUsd)}，`
        : '';
      push(
        'onchain',
        'conflicting',
        `[链上·冲突保留] 拉升期出现 ${inflowText}（${mmText}已过滤内部归集），谨防高位边拉边派发；若叠加 OI 骤降或费率坍塌将转入高位派发预警。`,
        'markup-conflict-inflow',
      );
    } else if (input.cexNetInflow24hUsd !== null) {
      push(
        'onchain',
        'supporting',
        `[链上·支持] 链上筹码未向交易所散出${input.cexNetInflow24hUsd < 0 ? `（24h CEX 净流出 ${fmtUsdBrief(Math.abs(input.cexNetInflow24hUsd))}）` : ''}${input.top10HolderPct !== null ? `，Top10 集中度 ${input.top10HolderPct.toFixed(1)}%` : ''}。`,
        'markup-onchain',
      );
    }
    if (extremePosFunding && input.fundingRate8h !== null) {
      push(
        'perp',
        'conflicting',
        `[衍生品·冲突保留] 8h 资金费率已飙至 ${fmtRate8hPct(input.fundingRate8h)}，谨防多头过热转入高位派发。`,
        'markup-overheat',
      );
    } else if (input.fundingRate8h !== null && input.fundingRate8h < 0) {
      push(
        'perp',
        'supporting',
        `[衍生品·支持] 拉升期 8h 资金费率仍为负值（${fmtRate8hPct(input.fundingRate8h)}），空头尚未投降，具备轧空延续燃料。`,
        'markup-neg-funding',
      );
    } else if (input.fundingRate8h !== null) {
      push(
        'perp',
        'supporting',
        `[衍生品·支持] 8h 资金费率维持在 ${fmtRate8hPct(input.fundingRate8h)}，尚未极度拥挤。`,
        'markup-funding',
      );
    }
    appendContext();
    return {
      candidate: 'controlled_markup',
      urgentDistribution: false,
      evidences,
      primaryEvidence: evidences[0]!.summary,
    };
  }

  // 4. 筑底/轧空温床
  if (pct <= 40 && (input.change24hPct === null || input.change24hPct >= -8)) {
    let squeezeHits = 0;
    const squeezeReasons: Array<{ dim: EvidenceDimension; key: string; text: string }> = [];
    if (
      input.fundingRate8h !== null
      && (deepNegFunding || (input.fundingSpreadAnnPct !== null && input.fundingSpreadAnnPct >= 40 && input.fundingRate8h < 0))
    ) {
      squeezeHits++;
      squeezeReasons.push({
        dim: 'perp',
        key: 'squeeze-funding',
        text: `[衍生品·支持] 价格处于低位（${spanLabel} 分位 ${pct.toFixed(0)}%），8h 资金费率深负 ${fmtRate8hPct(input.fundingRate8h)}，空头拥挤形成轧空燃料。`,
      });
    }
    if (oiRising) {
      squeezeHits++;
      const oiDeltaStr = input.oiChange24hPct !== null && input.oiChange24hPct >= 5
        ? `24h ${fmtPctSigned(input.oiChange24hPct)}`
        : input.oiChange4hPct !== null
          ? `4h ${fmtPctSigned(input.oiChange4hPct)}`
          : '幅度未知';
      squeezeReasons.push({
        dim: 'perp',
        key: 'squeeze-oi',
        text: `[衍生品·支持] 价格低位企稳同时 ${venuesText} 同集合按币 OI 逆势增仓 ${oiDeltaStr}，底部对抗加剧。`,
      });
    }
    if (strongCexOutflow && input.cexNetInflow24hUsd !== null) {
      squeezeHits++;
      squeezeReasons.push({
        dim: 'onchain',
        key: 'squeeze-supply',
        text: `[链上·支持] 24h CEX 净流出提币 ${fmtUsdBrief(Math.abs(input.cexNetInflow24hUsd))}，现货流通筹码收紧。`,
      });
    } else if (!heavyCexInflow && input.dexSellShareH1 !== null && input.dexSellShareH1 <= 0.48) {
      squeezeHits++;
      squeezeReasons.push({
        dim: 'dex',
        key: 'squeeze-supply',
        text: `[DEX·支持] 近 1h DEX 卖笔占比回落至 ${(input.dexSellShareH1 * 100).toFixed(1)}%，链上抛压衰减。`,
      });
    }
    if (squeezeHits >= 2) {
      for (const r of squeezeReasons) push(r.dim, 'supporting', r.text, r.key);
      if (realUnlockHeavy) {
        push(
          'valuation',
          'conflicting',
          `[解锁·冲突保留] 未来 7 日临近真外部抛压解锁${input.realUnlock7dPct !== null ? `（占流通 ${input.realUnlock7dPct.toFixed(2)}%）` : ''}，谨防空头押注兑现。`,
          'squeeze-real-unlock',
        );
      }
      appendContext();
      return {
        candidate: 'accumulation_squeeze',
        urgentDistribution: false,
        evidences,
        primaryEvidence: evidences[0]!.summary,
      };
    }
  }

  // 5. 脉冲反抽（任何短时急拉若未形成主升共振：OI 缩减为空头回补脉冲，或中低位急拉缺乏增量 OI 承接，绝不落入阴跌寻底）
  const weakStructure = heavyCexInflow || (input.dexSellShareH1 !== null && input.dexSellShareH1 >= 0.55) || realUnlockHeavy;
  const hollowRally = quickRally && oiContracting;
  const lowOrWeakBounce = quickRally && (pct <= 65 || weakStructure) && !oiRising;
  if (hollowRally || lowOrWeakBounce || quickRally) {
    const oiStr = hollowRally
      ? (input.oiChange4hPct !== null && input.oiChange4hPct <= -5
        ? `4h ${fmtPctSigned(input.oiChange4hPct)}`
        : input.oiChange24hPct !== null && input.oiChange24hPct <= -5
          ? `24h ${fmtPctSigned(input.oiChange24hPct)}`
          : input.oiChange1hPct !== null
            ? `1h ${fmtPctSigned(input.oiChange1hPct)}`
            : '变化未知')
      : (input.oiChange4hPct !== null
        ? `4h ${fmtPctSigned(input.oiChange4hPct)}`
        : input.oiChange24hPct !== null
          ? `24h ${fmtPctSigned(input.oiChange24hPct)}`
          : input.oiChange1hPct !== null
            ? `1h ${fmtPctSigned(input.oiChange1hPct)}`
            : '变化未知');
    const rallyChgText = input.change24hPct !== null
      ? `24h ${fmtPctSigned(input.change24hPct)}`
      : input.change1hPct !== null
        ? `1h ${fmtPctSigned(input.change1hPct)}，24h 涨跌未知`
        : '24h 涨跌未知';
    push(
      'perp',
      'supporting',
      hollowRally
        ? `[衍生品·支持] 短时急拉（${spanLabel} 分位 ${pct.toFixed(0)}%，${rallyChgText}），但 ${venuesText} 同集合按币 OI 下降 ${oiStr}，属空头平仓主导的脉冲拉升。`
        : `[衍生品·支持] 短时急拉（${spanLabel} 分位 ${pct.toFixed(0)}%，${rallyChgText}${ddClause}），${venuesText} 同集合按币 OI（${oiStr}）尚未形成有效增仓主升共振，暂按脉冲反抽观察。`,
      'bounce-oi-drop',
    );
    if (heavyCexInflow) {
      push(
        'onchain',
        'supporting',
        `[链上·支持] 反弹期间伴随 ${inflowText}，谨防借反抽派发。`,
        'bounce-inflow',
      );
    } else if (input.dexSellShareH1 !== null && input.dexSellShareH1 >= 0.55) {
      push(
        'dex',
        'supporting',
        `[DEX·支持] 反弹期间近 1h 卖笔占比升至 ${(input.dexSellShareH1 * 100).toFixed(1)}%，链上逢高兑现较重。`,
        'bounce-dex-sell',
      );
    }
    appendContext();
    return {
      candidate: 'dead_cat_bounce',
      urgentDistribution: false,
      evidences,
      primaryEvidence: evidences[0]!.summary,
    };
  }

  // 5.5 高位震荡保护：价格仍处高位区间（>=65%）但暂未满足主升或派发预警时，归入高位洗盘/震荡观察，绝不误标阴跌寻底
  if (pct >= 65) {
    const sharpDropStr = input.oiChange4hPct !== null && input.oiChange4hPct <= -12
      ? `4h ${fmtPctSigned(input.oiChange4hPct)}`
      : input.oiChange24hPct !== null && input.oiChange24hPct <= -15
        ? `24h ${fmtPctSigned(input.oiChange24hPct)}`
        : input.oiChange1hPct !== null
          ? `1h ${fmtPctSigned(input.oiChange1hPct)}`
          : '幅度未知';
    const oiNote = oiSharpDrop
      ? `，但 ${venuesText} 按币 OI 出现骤降（${sharpDropStr}），需高度警惕是否转入高位派发`
      : '，短线震荡整固中，尚未触发派发预警';
    push(
      'perp',
      'supporting',
      `[衍生品·支持] 价格仍处于 ${spanLabel} 高位区间（分位 ${pct.toFixed(0)}%${ddClause}，${chg24Text}）${oiNote}。`,
      'washout-high-consolidate',
    );
    if (heavyCexInflow) {
      push(
        'onchain',
        'conflicting',
        `[链上·冲突保留] 高位震荡期存在 ${inflowText}，密切观察是否进一步转入高位派发。`,
        'washout-high-inflow',
      );
    }
    appendContext();
    return {
      candidate: 'high_washout',
      urgentDistribution: false,
      evidences,
      primaryEvidence: evidences[0]!.summary,
    };
  }

  // 6. 阴跌寻底（中低位弱势下行或无共振钝化）
  const downtrendOiText = input.oiChange24hPct !== null
    ? fmtPctSigned(input.oiChange24hPct)
    : input.oiChange4hPct !== null
      ? `4h ${fmtPctSigned(input.oiChange4hPct)}`
      : input.oiChange1hPct !== null
        ? `1h ${fmtPctSigned(input.oiChange1hPct)}`
        : '变化未知';
  push(
    'perp',
    'supporting',
    `[衍生品·支持] 价格处于 ${spanLabel} 分位 ${pct.toFixed(0)}%（${chg24Text}），${venuesText} 同集合按币 OI ${downtrendOiText}，尚未形成主升或轧空共振。`,
    'downtrend-base',
  );
  if (deepNegFunding && input.fundingRate8h !== null) {
    push(
      'perp',
      'conflicting',
      `[衍生品·冲突保留] 8h 资金费率已转入深负区间 ${fmtRate8hPct(input.fundingRate8h)}，若后续价格企稳且 OI 抬升，将接近轧空温床观察区。`,
      'downtrend-near-squeeze',
    );
  }
  if (heavyCexInflow) {
    push(
      'onchain',
      'supporting',
      `[链上·支持] ${inflowText}，筹码仍有零星回流交易所迹象。`,
      'downtrend-inflow',
    );
  }
  if (input.tvlFdvRatio !== null && Number.isFinite(input.tvlFdvRatio)) {
    push(
      'valuation',
      'neutral',
      `[估值·中性] DefiLlama TVL/FDV 为 ${(input.tvlFdvRatio * 100).toFixed(1)}%。`,
      'valuation-tvl-fdv',
    );
  }
  appendContext();
  return {
    candidate: 'downtrend_bottoming',
    urgentDistribution: false,
    evidences,
    primaryEvidence: evidences[0]!.summary,
  };
}
export interface RegimeDebounceState {
  confirmed: TokenRegimePhase;
  confirmedSince: number | null;
  pendingCandidate: TokenRegimePhase | null;
  pendingCount: number;
}

export interface RegimeDebounceOutput {
  next: RegimeDebounceState;
  switched: boolean;
  fromRegime: TokenRegimePhase | null;
  toRegime: TokenRegimePhase | null;
}

/**
 * 阶段防抖状态机：
 * - 常规切换需连续 `debounceRounds`（默认 2 轮）命中同一新阶段才正式变更；
 * - 首次从 insufficient_data 切入有效阶段立即确立；
 * - 高危例外：切入 distribution_warning 且 urgentDistribution=true（链上大额充所 + 同集合 OI 骤降）0 延迟立即迁移。
 */
export function applyRegimeDebounce(
  prev: RegimeDebounceState,
  evaluated: RegimeEvaluationResult,
  now: number,
  debounceRounds = 2,
): RegimeDebounceOutput {
  const target = evaluated.candidate;
  if (target === prev.confirmed) {
    return {
      next: {
        confirmed: prev.confirmed,
        confirmedSince: prev.confirmedSince ?? now,
        pendingCandidate: null,
        pendingCount: 0,
      },
      switched: false,
      fromRegime: null,
      toRegime: null,
    };
  }

  // 数据暂缺/断源时保留上一个已确认有效阶段，防止短暂断流将阶段覆写为 insufficient_data 并在恢复后丢失切换历史与飞书告警（#77 §六 P1-18）
  if (target === 'insufficient_data' && prev.confirmed !== 'insufficient_data') {
    return {
      next: {
        confirmed: prev.confirmed,
        confirmedSince: prev.confirmedSince,
        pendingCandidate: null,
        pendingCount: 0,
      },
      switched: false,
      fromRegime: null,
      toRegime: null,
    };
  }

  const immediate =
    prev.confirmed === 'insufficient_data'
    || (target === 'distribution_warning' && evaluated.urgentDistribution);

  if (immediate) {
    return {
      next: {
        confirmed: target,
        confirmedSince: now,
        pendingCandidate: null,
        pendingCount: 0,
      },
      switched: prev.confirmed !== 'insufficient_data',
      fromRegime: prev.confirmed !== 'insufficient_data' ? prev.confirmed : null,
      toRegime: prev.confirmed !== 'insufficient_data' ? target : null,
    };
  }

  const effectiveRounds = Number.isFinite(debounceRounds) && debounceRounds >= 1 ? Math.floor(debounceRounds) : 2;
  const nextCount = prev.pendingCandidate === target ? prev.pendingCount + 1 : 1;
  if (nextCount >= effectiveRounds) {
    return {
      next: {
        confirmed: target,
        confirmedSince: now,
        pendingCandidate: null,
        pendingCount: 0,
      },
      switched: true,
      fromRegime: prev.confirmed,
      toRegime: target,
    };
  }

  return {
    next: {
      confirmed: prev.confirmed,
      confirmedSince: prev.confirmedSince,
      pendingCandidate: target,
      pendingCount: nextCount,
    },
    switched: false,
    fromRegime: null,
    toRegime: null,
  };
}

export function formatUnlockSummary(event: UnlockEventRecord): string {
  const cat = UNLOCK_CATEGORY_LABELS[event.category];
  const cls = event.pressureClass === 'external_real' ? '真外部抛压' : '假内部解锁';
  const pct = event.pctCirculating !== null ? `（占流通 ${event.pctCirculating.toFixed(2)}%）` : '';
  return `${cat} · ${cls} · ${Math.round(event.amountTokens).toLocaleString('en-US')} 枚${pct}`;
}

export function formatTagSummary(tagType: AddressTagType, label: string, address: string): string {
  return `${label || ADDRESS_TAG_LABELS[tagType]} (${shortHex(address)})`;
}

export { unlockPressureClass };
