// Binance Alpha 45–90 天高控盘追踪共享契约与零地址纯辅助函数。
// 严格零 node:*、零链上地址字面量、零顶层副作用，供后端规则引擎与前端构建安全共用（避免任何服务端追踪/交易所种子地址进入 web/dist）。
import type { TokenRegimeChainId } from './contracts.ts';
import type { SourceHealthItem } from './types.ts';

export const ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS = 45;
export const ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS = 90;
export const ALPHA_CONTROL_TRACK_MAX_AGE_DAYS = 180;
export const ALPHA_CONTROL_MAX_TRACKED = 80;
export const ALPHA_CONTROL_OLD_WASHOUT_MAX_TRACKED = 20;

export const ALPHA_CONTROL_TRACK_POOLS = [
  'core_45_90',
  'core_0_180',
  'old_washout',
] as const;
export type AlphaTrackPool = (typeof ALPHA_CONTROL_TRACK_POOLS)[number];

export const ALPHA_CONTROL_VERDICTS = ['candidate', 'watch', 'rejected'] as const;
export type AlphaControlVerdict = (typeof ALPHA_CONTROL_VERDICTS)[number];

export type AlphaControlTier = 'btw_micro' | 'strong_swing' | null;

export const ALPHA_CONTROL_WINDOW_STAGES = [
  'window_b',
  'window_a_perp',
  'window_a_alpha_only',
] as const;
export type AlphaWindowStage = (typeof ALPHA_CONTROL_WINDOW_STAGES)[number];

export const ALPHA_CONTROL_PENETRATION_STATUSES = [
  'full',
  'non_evm_light',
  'partial',
  'unpenetrated',
] as const;
export type AlphaPenetrationStatus = (typeof ALPHA_CONTROL_PENETRATION_STATUSES)[number];

export const ALPHA_LISTING_STATUSES = [
  'ACTIVE',
  'OFFLINE',
  'OFFSELL',
  'OFFLINE_AND_OFFSELL',
  'FULLY_DELISTED',
  'GRADUATED_TO_BN_SPOT',
] as const;
export type AlphaListingStatus = (typeof ALPHA_LISTING_STATUSES)[number];

export type AlphaSecurityVerdict = 'CLEAN' | 'CAUTION' | 'CRITICAL_TRAP' | 'UNKNOWN';

export type AlphaHolderBucket =
  | 'burn'
  | 'hard_lock_contract'
  | 'controlled_eoa'
  | 'korean_cex'
  | 'bridge_suspected'
  | 'global_cex_custody'
  | 'dex_lp'
  | 'unclassified';

export type AlphaControlEvidenceDimension =
  | 'discovery'
  | 'control'
  | 'security'
  | 'perp'
  | 'krw'
  | 'cycle'
  | 'unlock';

export type AlphaControlEvidenceStance = 'supporting' | 'conflicting' | 'veto' | 'neutral';

export type AlphaVetoCode =
  | 'G1_BN_SPOT'
  | 'C3_EXCHANGE_RISK'
  | 'T4_CONTRACT_BACKDOOR'
  | 'T6_100X_GRAVEYARD'
  | 'T3_CEX_KRW_TRAP'
  | 'T1_NO_EXIT_OR_DEAD'
  | 'BRIDGE_FAKE_CONTROL'
  | 'T5_IMMINENT_EXTERNAL_UNLOCK';

export type AlphaGateCode =
  | 'H1_FULL_PENETRATION'
  | 'H2_SECURITY_VERIFIED'
  | 'H3_EFFECTIVE_CONTROL'
  | 'H4_TRUE_FLOAT_CAP'
  | 'H5_KRW_CLEAN'
  | 'H6_PERP_AMPLIFIER'
  | 'H7_OLD_WASHOUT_CYCLE'
  | 'T5_UNLOCK_LINKAGE';

export interface AlphaHolderPreviewItem {
  address: string;
  shortAddress: string;
  pct: number;
  rawPct: number;
  bucket: AlphaHolderBucket;
  isContract: boolean | null;
  nonce: number | null;
  label: string | null;
  fundingSource: string | null;
  isSyncRoundZeroNonceCluster?: boolean;
}

export interface AlphaControlBuckets {
  penetrationStatus: AlphaPenetrationStatus;
  source: 'okx_web3_rpc' | 'okx_web3' | 'goplus_fallback' | 'none';
  holderCount: number | null;
  rowsAnalyzed: number;
  rpcVerifiedCount: number;
  burnPct: number;
  dataAnomalous: boolean;
  top10LivePct: number | null;
  top20LivePct: number | null;
  top50LivePct: number | null;
  top100LivePct: number | null;
  hardLockContractPct: number | null;
  controlledEoaPct: number | null;
  zeroNonceEoaPct: number | null;
  syncRoundZeroNonceClusterPct: number | null;
  syncRoundZeroNonceClusterCount: number;
  koreanCexPct: number | null;
  bridgeSuspectedPct: number | null;
  globalCexCustodyPct: number | null;
  retailGlobalCexPct: number | null;
  nonRetailGlobalCexPct: number | null;
  dexLpPct: number | null;
  tailOutsideTop50Pct: number | null;
  retailOnchainAndDexPct: number | null;
  unclassifiedTop50Pct: number | null;
  effectiveControlMinPct: number | null;
  effectiveControlMaxPct: number | null;
  trueFloatMinPct: number | null;
  trueFloatMaxPct: number | null;
  trueFloatMinUsd: number | null;
  trueFloatMaxUsd: number | null;
  top100CoverageComplete?: boolean;
  estimatedExternalFloatMaxPct?: number | null;
  estimatedExternalFloatMaxUsd?: number | null;
  hiddenKoreanColdWalletSuspected: boolean;
  t2BareEoaRisk: boolean;
}

export interface AlphaControlSecurity {
  verdict: AlphaSecurityVerdict;
  supported: boolean;
  source: 'goplus_evm' | 'goplus_solana' | 'goplus_sui' | 'none';
  isMintable: boolean | null;
  isHoneypot: boolean | null;
  canTakeBackOwnership: boolean | null;
  transferPausable: boolean | null;
  isBlacklisted: boolean | null;
  selfdestruct: boolean | null;
  slippageModifiable: boolean | null;
  isProxy: boolean | null;
  isOpenSource: boolean | null;
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  transferTaxPct: number | null;
  holderCount: number | null;
  criticalReasons: string[];
  cautionReasons: string[];
  checkedAt: number | null;
}

export interface AlphaControlCycle {
  source: string | null;
  days: number;
  firstDate: string | null;
  ath: number | null;
  athDate: string | null;
  atl: number | null;
  atlDate: string | null;
  rawMaxPumpX: number | null;
  cleanMaxPumpX: number | null;
  closeMaxPumpX: number | null;
  closeLowDate: string | null;
  closeHighDate: string | null;
  runupFrom180dLowX: number | null;
  athDrawdownPct: number | null;
  pricePos30dPct: number | null;
  volRatio7dToPeakPct: number | null;
  isGraveyard: boolean;
  isExtended180d: boolean;
  isSuffocatedWashout: boolean;
}

export interface AlphaPerpVenueQuote {
  venue: string;
  symbol: string;
  price: number | null;
  oiUsd: number | null;
  volume24hUsd: number | null;
  fundingRate8h: number | null;
  fundingIntervalHours: number | null;
  compressed1h: boolean;
}

export interface AlphaControlPerpSummary {
  windowStage: AlphaWindowStage;
  hasBinancePerp: boolean;
  perpVenues: string[];
  totalOiUsd: number;
  totalPerpVol24hUsd: number;
  oiToMcPct: number | null;
  oiToFdvPct: number | null;
  minFunding8h: number | null;
  maxFunding8h: number | null;
  compressed1hVenues: string[];
  perpCollisionIgnored: boolean;
  gateInDelisting: boolean;
  venueQuotes: AlphaPerpVenueQuote[];
}

export interface AlphaKrwVenueQuote {
  venue: 'upbit' | 'bithumb';
  priceUsd: number | null;
  volume24hUsd: number;
  warning: boolean;
}

export interface AlphaControlKrwSummary {
  krwSpotVol24hUsd: number;
  krwSpotSharePct: number | null;
  krwTotalVolSharePct: number | null;
  krwPremiumPct: number | null;
  upbitWarning: boolean;
  krwCollisionIgnored: boolean;
  venues: AlphaKrwVenueQuote[];
}

export interface AlphaControlUnlockLinkage {
  watchedTokenId: string | null;
  externalReal30dPct: number | null;
  externalReal90dPct: number | null;
  externalReal90dTokens: number;
  nominal90dTokens: number;
  nextRealUnlockAt: number | null;
}

export interface AlphaControlEvidence {
  id: string;
  dimension: AlphaControlEvidenceDimension;
  stance: AlphaControlEvidenceStance;
  summary: string;
  measuredAt: number;
}

export interface AlphaControlRecord {
  alphaKey: string;
  alphaId: string | null;
  symbol: string;
  name: string;
  chainNorm: string;
  chainIdRaw: string;
  evmChainId: TokenRegimeChainId | null;
  contractAddress: string | null;
  contractShort: string | null;
  decimals: number | null;
  listingTime: number | null;
  ageDays: number | null;
  inDefaultWindow: boolean;
  trackPool?: AlphaTrackPool;
  nonEvmManualReview?: boolean;
  onlineTge: boolean;
  onlineAirdrop: boolean;
  alphaStatus: AlphaListingStatus;
  listingCex: boolean;
  cexCoinName: string | null;
  hasPriceMatchedBnSpot: boolean;
  bnTags: string[];

  priceUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  circulatingSupply: number | null;
  totalSupply: number | null;
  alphaLiquidityUsd: number | null;
  alphaVolume24hUsd: number | null;
  dexLiquidityUsd: number | null;
  dexVolume24hUsd: number | null;
  dexTurnoverToLiq24h: number | null;
  totalSpotVol24hUsd: number;
  totalVol24hUsd: number;
  holdersCount: number | null;

  verdict: AlphaControlVerdict;
  tier: AlphaControlTier;
  windowStage: AlphaWindowStage;
  penetrationStatus: AlphaPenetrationStatus;
  vetoCodes: AlphaVetoCode[];
  failedGates: AlphaGateCode[];
  effectiveControlMinPct: number | null;
  effectiveControlMaxPct: number | null;
  trueFloatMinUsd: number | null;
  trueFloatMaxUsd: number | null;

  buckets: AlphaControlBuckets;
  security: AlphaControlSecurity;
  perp: AlphaControlPerpSummary;
  krw: AlphaControlKrwSummary;
  cycle: AlphaControlCycle | null;
  unlockLinkage: AlphaControlUnlockLinkage;
  topHoldersPreview: AlphaHolderPreviewItem[];

  primaryEvidence: string;
  evidences: AlphaControlEvidence[];

  watchedTokenId: string | null;
  discoveredAt: number;
  deepScannedAt: number | null;
  updatedAt: number;
}

export interface AlphaControlMetaRecord {
  lastDiscoveryAt: number | null;
  lastDeepScanAt: number | null;
  universeTotal: number;
  inWindow45_90Count: number;
  sources: SourceHealthItem[];
  updatedAt: number;
  trackedCount?: number;
  oldWashoutPoolCount?: number;
  oldWashoutTrackedCount?: number;
  deepScannedCount?: number;
  pendingDeepScanCount?: number;
}

export interface AlphaControlStateView {
  generatedAt: number;
  samplingEnabled: boolean;
  storageAvailable: boolean;
  storageError: string | null;
  defaultWindow: { minAgeDays: number; maxAgeDays: number };
  meta: AlphaControlMetaRecord;
  sources: SourceHealthItem[];
  counts: {
    total: number;
    inDefaultWindow: number;
    candidate: number;
    candidateInDefaultWindow: number;
    watch: number;
    rejected: number;
    oldWashoutTotal?: number;
    oldWashoutCandidate?: number;
    candidateInOldWashout?: number;
  };
  items: AlphaControlRecord[];
}

export interface AlphaControlRefreshResult {
  refreshed: boolean;
  cooldownRemainingMs: number;
  targetAlphaKey: string | null;
  state: AlphaControlStateView;
}

export function createEmptyAlphaBuckets(
  penetrationStatus: AlphaPenetrationStatus = 'unpenetrated',
  source: AlphaControlBuckets['source'] = 'none',
  holderCount: number | null = null,
): AlphaControlBuckets {
  return {
    penetrationStatus,
    source,
    holderCount,
    rowsAnalyzed: 0,
    rpcVerifiedCount: 0,
    burnPct: 0,
    dataAnomalous: false,
    top10LivePct: null,
    top20LivePct: null,
    top50LivePct: null,
    top100LivePct: null,
    hardLockContractPct: null,
    controlledEoaPct: null,
    zeroNonceEoaPct: null,
    syncRoundZeroNonceClusterPct: null,
    syncRoundZeroNonceClusterCount: 0,
    koreanCexPct: null,
    bridgeSuspectedPct: null,
    globalCexCustodyPct: null,
    retailGlobalCexPct: null,
    nonRetailGlobalCexPct: null,
    dexLpPct: null,
    tailOutsideTop50Pct: null,
    retailOnchainAndDexPct: null,
    unclassifiedTop50Pct: null,
    effectiveControlMinPct: null,
    effectiveControlMaxPct: null,
    trueFloatMinPct: null,
    trueFloatMaxPct: null,
    trueFloatMinUsd: null,
    trueFloatMaxUsd: null,
    top100CoverageComplete: false,
    estimatedExternalFloatMaxPct: null,
    estimatedExternalFloatMaxUsd: null,
    hiddenKoreanColdWalletSuspected: false,
    t2BareEoaRisk: false,
  };
}

export function createUnknownAlphaSecurity(): AlphaControlSecurity {
  return {
    verdict: 'UNKNOWN',
    supported: false,
    source: 'none',
    isMintable: null,
    isHoneypot: null,
    canTakeBackOwnership: null,
    transferPausable: null,
    isBlacklisted: null,
    selfdestruct: null,
    slippageModifiable: null,
    isProxy: null,
    isOpenSource: null,
    buyTaxPct: null,
    sellTaxPct: null,
    transferTaxPct: null,
    holderCount: null,
    criticalReasons: [],
    cautionReasons: [],
    checkedAt: null,
  };
}

function verdictRank(v: AlphaControlVerdict): number {
  if (v === 'candidate') return 0;
  if (v === 'watch') return 1;
  return 2;
}

function penetrationRank(p: AlphaPenetrationStatus): number {
  if (p === 'full') return 0;
  if (p === 'non_evm_light') return 1;
  if (p === 'partial') return 2;
  return 3;
}

function compareDescNullable(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function compareAscNullable(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

export function isOldWashoutAlphaRecord(
  record: Pick<AlphaControlRecord, 'trackPool' | 'ageDays'>,
): boolean {
  if (record.trackPool === 'old_washout') return true;
  if (record.trackPool === 'core_45_90' || record.trackPool === 'core_0_180') return false;
  return record.ageDays !== null && Number.isFinite(record.ageDays) && record.ageDays > ALPHA_CONTROL_TRACK_MAX_AGE_DAYS;
}

function effectiveCandidateFloatUsd(a: AlphaControlRecord): number | null {
  return a.trueFloatMaxUsd ?? a.buckets.estimatedExternalFloatMaxUsd ?? null;
}

/**
 * 确定性排序比较器（零黑盒分数，alpha-control-plan.md 第 3.4 节）：
 * - candidate：btw_micro 优先 -> window_b 优先 -> full 优先于 non_evm_light -> effectiveControlMinPct 降序 -> 游离 USD 升序 -> top50LivePct 降序；
 * - watch：45–90d 黄金窗优先 -> penetrationStatus 完整优先 -> effectiveControlMinPct 降序 -> listingTime 降序；
 * - rejected：listingTime 降序（最新淘汰新币置顶）。
 */
export function compareAlphaControlRecords(a: AlphaControlRecord, b: AlphaControlRecord): number {
  const vr = verdictRank(a.verdict) - verdictRank(b.verdict);
  if (vr !== 0) return vr;

  if (a.verdict === 'candidate') {
    const ta = a.tier === 'btw_micro' ? 0 : 1;
    const tb = b.tier === 'btw_micro' ? 0 : 1;
    if (ta !== tb) return ta - tb;
    const wa = a.windowStage === 'window_b' ? 0 : 1;
    const wb = b.windowStage === 'window_b' ? 0 : 1;
    if (wa !== wb) return wa - wb;
    const pr = penetrationRank(a.penetrationStatus) - penetrationRank(b.penetrationStatus);
    if (pr !== 0) return pr;
    const ctrl = compareDescNullable(a.effectiveControlMinPct, b.effectiveControlMinPct);
    if (ctrl !== 0) return ctrl;
    const flt = compareAscNullable(effectiveCandidateFloatUsd(a), effectiveCandidateFloatUsd(b));
    if (flt !== 0) return flt;
    const top50 = compareDescNullable(a.buckets.top50LivePct, b.buckets.top50LivePct);
    if (top50 !== 0) return top50;
    return a.alphaKey.localeCompare(b.alphaKey);
  }

  if (a.verdict === 'watch') {
    if (a.inDefaultWindow !== b.inDefaultWindow) return a.inDefaultWindow ? -1 : 1;
    const pr = penetrationRank(a.penetrationStatus) - penetrationRank(b.penetrationStatus);
    if (pr !== 0) return pr;
    const ctrl = compareDescNullable(a.effectiveControlMinPct, b.effectiveControlMinPct);
    if (ctrl !== 0) return ctrl;
    const lt = compareDescNullable(a.listingTime, b.listingTime);
    if (lt !== 0) return lt;
    return a.alphaKey.localeCompare(b.alphaKey);
  }

  const lt = compareDescNullable(a.listingTime, b.listingTime);
  if (lt !== 0) return lt;
  return a.alphaKey.localeCompare(b.alphaKey);
}
