// 外部与链上套利分析（ANT 跨场所 + Apyx 链上/LP + STRC 对冲）共享类型与纯工具（docs/analytics.md）。
// - 严禁在本模块保存或传输任何私钥；所有对外视图与导出均只暴露脱敏短地址（0x1234…abcd）。
// - 本文件保持浏览器安全（不依赖 node:* 或后端交易源模块），供 web/src/analytics 直接复用类型。
import type { AnalyticsRange, DataQualityLevel } from '../types.ts';

export const EXTERNAL_ARB_DB_FILE = 'analytics-external-arb.sqlite';
export const EXTERNAL_ARB_SCHEMA_VERSION = 1;
export const EXTERNAL_ARB_MAX_WATCH_WALLETS = 20;
export const EXTERNAL_ARB_LOOKBACK_OPTIONS = [30, 90, 180, 365] as const;
export type ExternalArbLookbackDays = (typeof EXTERNAL_ARB_LOOKBACK_OPTIONS)[number];
export type ExternalArbRange = AnalyticsRange | '180d' | '365d';

export const EXTERNAL_ARB_SCOPES = ['evm', 'hyperliquid', 'lighter'] as const;
export type ExternalArbScope = (typeof EXTERNAL_ARB_SCOPES)[number];

export const EXTERNAL_ARB_STRATEGIES = ['ant-arb', 'apyx-onchain-arb'] as const;
export type ExternalArbStrategy = (typeof EXTERNAL_ARB_STRATEGIES)[number];

// 跨链列是代币数量。小额保留有效位，不能套用美元金额的分位舍入。
export function formatBridgeQty(value: number): string {
  if (!value) return '0.00';
  const amount = Math.abs(value);
  const digits = amount < 0.01
    ? amount.toLocaleString('en-US', { maximumSignificantDigits: 6, useGrouping: false })
    : amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  return (value > 0 ? '+' : '-') + digits;
}

export const ONCHAIN_PROTOCOLS = [
  'uniswap_v4',
  'uniswap_v3',
  'pancake_v3',
  'curve_apx',
  'pendle_v4',
  'morpho_blue',
  'aggregator_swap',
  'unlock_receipt',
  'merkl_reward',
  'ccip_bridge',
  'bsc_swap',
  'transfer',
  'other_apx',
] as const;
export type OnchainProtocol = (typeof ONCHAIN_PROTOCOLS)[number];

export type SyncStreamStatus =
  | 'idle'
  | 'ok'
  | 'partial'
  | 'error'
  | 'permission_denied'
  | 'rate_limited';

export type FillSourceKind = 'fill' | 'twap_slice' | 'both';

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export function normalizeEvmAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!EVM_ADDRESS_RE.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (lower === ZERO_ADDRESS) return null;
  return lower;
}

export function maskEvmAddress(address: string): string {
  const lower = address.trim().toLowerCase();
  if (!EVM_ADDRESS_RE.test(lower)) return '[addr]';
  return `${lower.slice(0, 6)}…${lower.slice(-4)}`;
}

export function isExternalArbScope(value: unknown): value is ExternalArbScope {
  return typeof value === 'string' && (EXTERNAL_ARB_SCOPES as readonly string[]).includes(value);
}

export function isExternalArbLookbackDays(value: unknown): value is ExternalArbLookbackDays {
  return typeof value === 'number' && (EXTERNAL_ARB_LOOKBACK_OPTIONS as readonly number[]).includes(value);
}

export interface WatchWalletRecord {
  id: string;
  address: string;
  label: string;
  scopes: ExternalArbScope[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WatchWalletView {
  id: string;
  maskedAddress: string;
  label: string;
  scopes: ExternalArbScope[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DiscoveredSourceView {
  kind: 'asset-evm' | 'asset-hyperliquid' | 'asset-lighter' | 'asset-binance' | 'config-hyperliquid';
  label: string;
  maskedRef: string;
  scopes: string[];
  ready: boolean;
}

export interface SyncCursorRecord {
  streamKey: string;
  strategy: ExternalArbStrategy | 'shared';
  venue: string;
  accountRef: string;
  walletHash: string | null;
  cursorMs: number;
  coveredFromMs?: number;
  cursorBlock: number;
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  cooldownUntil: number;
  status: SyncStreamStatus;
  truncated: boolean;
  recordCount: number;
  errorSummary: string | null;
  credentialRev?: string | null;
  /** 仅新校验流程逐片核实的 STRC 流可续用历史覆盖。 */
  strcVerified?: boolean;
  /** First activity seen while scanning from genesis. Zero means no activity yet. */
  walletFirstMs?: number;
}

export interface VenueFillRow {
  fillKey: string;
  strcVerified?: boolean;
  strategy: ExternalArbStrategy;
  venue: 'hyperliquid' | 'binance' | 'rh-lighter';
  accountRef: string;
  walletHash: string | null;
  symbol: string;
  side: 'buy' | 'sell';
  positionSide?: 'BOTH' | 'LONG' | 'SHORT' | null;
  qty: string;
  price: string;
  realizedPnlUsd: number | null;
  feeUsd: number | null;
  feeAsset: string | null;
  orderId: string | null;
  txHash: string | null;
  sourceKind: FillSourceKind;
  tsMs: number;
  credentialRev: string | null;
}

export interface VenueFundingRow {
  fundingKey: string;
  strcVerified?: boolean;
  strategy: ExternalArbStrategy;
  venue: VenueFillRow['venue'];
  accountRef: string;
  walletHash: string | null;
  symbol: string;
  amountUsd: number | null;
  asset: string;
  tsMs: number;
  credentialRev: string | null;
}

export interface VenueAccountSnapshotRow {
  snapshotKey: string;
  strategy: ExternalArbStrategy | 'shared';
  venue: 'hyperliquid' | 'lighter' | 'rh-lighter';
  accountRef: string;
  walletHash: string | null;
  symbol: string;
  positionQty: string | null;
  realizedPnlUsd: number | null;
  unrealizedPnlUsd: number | null;
  note: string | null;
  observedAt: number;
}

export interface MorphoEvent {
  kind: 'borrow' | 'repay' | 'liquidate';
  assets: string;
  shares: string;
  logIndex: number;
}

export interface BridgeProof {
  messageId: string;
  ethHash: string;
  token: 'apxUSD' | 'apyUSD' | 'sUSDat';
  raw: string;
  toBsc: boolean;
}

export interface OnchainTxRow {
  chain?: 'ethereum' | 'bsc';
  txIndex?: number;
  /** Only populated from checked logs for this wallet in the apyUSD / USDC market. */
  debtEvents?: MorphoEvent[];
  bridge?: BridgeProof;
  lpLiquidityDelta?: string;
  lpVerified?: boolean;
  walletHash: string;
  txHash: string;
  walletRef: string;
  blockNumber: number;
  tsMs: number;
  protocol: OnchainProtocol;
  action: string;
  methodId: string | null;
  toAddress: string | null;
  usdcDelta: number;
  apxDelta: number;
  apyDelta: number;
  otherTokenFlowsJson: string;
  ethGasEth: number;
  ethPriceUsd: number | null;
  gasUsd: number | null;
  ccipFlagged: boolean;
  automatedSource: 'apyx-exec' | 'apyx-flash-loop' | null;
  txStatus: number;
  lpPositionKey?: string | null;
}

export interface ExternalArbDedupKeys {
  walletAddresses: ReadonlySet<string>;
  txHashes: ReadonlySet<string>;
  execTxHashes?: ReadonlySet<string>;
  flashLoopTxHashes?: ReadonlySet<string>;
  binanceOrderIds: ReadonlySet<string>;
  missingOrderEvidence?: boolean;
}

export interface AssetExternalArbSources {
  evmWallets: Array<{ label: string; address: string }>;
  hyperliquidAddresses: Array<{ label: string; address: string }>;
  lighterAddresses: Array<{ label: string; address: string }>;
  binance: {
    credential: { apiKey: string; apiSecret: string };
    revision: string;
    deniedAt?: () => number;
    deny?: (error?: unknown) => void;
    readStrcAuthorization?: () => Partial<Record<'um' | 'pm-um', number>>;
    onStrcDenied?: (listener: (at: number) => void) => () => void;
    readStrcZeroSnapshots?: () => ReadonlyArray<{
      scope: 'um' | 'pm-um'; revision: string; startedAt: number; completedAt: number;
    }>;
  } | null;
}

export interface ExternalArbVenueBreakdown {
  venue: string;
  label: string;
  symbol: string;
  regularFillCount: number | null;
  twapFillCount: number | null;
  fundingCount: number | null;
  excludedAutomatedFillCount: number;
  buyQty: number | null;
  sellQty: number | null;
  grossPnlUsd: number | null;
  feesUsd: number | null;
  fundingUsd: number | null;
  netPnlUsd: number | null;
  dataQuality: DataQualityLevel;
  note: string | null;
}

export interface OnchainProtocolBreakdown {
  protocol: OnchainProtocol | 'eth_gas';
  label: string;
  txCount: number;
  usdcNet: number;
  apxNet: number;
  apyNet: number;
  susdatNet: number;
  matchedRealizedUsd: number | null;
  gasEth: number;
  gasUsd: number | null;
  isolated: boolean;
  partial?: boolean;
  note: string | null;
}

export interface ExternalArbSnapshotNote {
  venue: string;
  accountRef: string;
  symbol: string;
  positionQty: string | null;
  realizedPnlUsd: number | null;
  unrealizedPnlUsd: number | null;
  observedAt: number;
  note: string | null;
}

export interface ExternalArbSyncState {
  auto?: { nextAt: number | null; retrying: boolean };
  available: boolean;
  error: string | null;
  inProgress: boolean;
  lastRunAt: number | null;
  lastSuccessAt: number | null;
  cooldownUntil: number;
  hasTruncatedStreams: boolean;
  hasPermissionDenied: boolean;
  hasRateLimited: boolean;
  streams: Array<SyncCursorRecord & { rhBackfillFrontierMs?: number }>;
}

export interface ExternalArbStrategySummary {
  enabled: boolean;
  grossPnlUsd: number | null;
  feesUsd: number | null;
  fundingUsd: number | null;
  netPnlUsd: number | null;
  tradeCount: number | null;
  dataQuality: DataQualityLevel;
  notes: string[];
}

export type CalibrationCompleteness = 'complete' | 'incomplete';
export type MartingaleRiskLevel = 'none' | 'watch' | 'critical';

export interface SpotPerpMatchedPair {
  underlying: string;
  spotCoin: string;
  perpCoin: string;
  spotQty: number;
  spotUsd: number;
  perpShortUsd: number;
  hedgeRatio: number;
}

export interface HyperliquidWalletCalibrationRow {
  walletHash: string;
  accountRef: string;
  completeness: CalibrationCompleteness;
  incompleteReason: string | null;
  subaccountCount: number;
  mergedAccountCount: number;
  failedSubaccountCount: number;
  combinedAllTimePnlUsd: number | null;
  perpAllTimePnlUsd: number | null;
  calibratedNetPnlUsd: number | null;
  mtmIllusionDeltaUsd: number | null;
  spotPerpIllusion: boolean;
  matchedSpotPerpPairs: SpotPerpMatchedPair[];
  equityUsd: number | null;
  spotStableUsd: number;
  spotNonStableUsd: number;
  mainPerpEquityUsd: number;
  hip3EquityUsd: number;
  liveLongUsd: number;
  liveShortUsd: number;
  liveGrossPositionUsd: number;
  openOrderCount: number;
  restingOpenOrdersUsd: number;
  restingOrderMultiple: number | null;
  potentialLeverage: number | null;
  martingaleRisk: MartingaleRiskLevel;
  observedAt: number;
}

export type HyperliquidWalletCalibrationView = Omit<HyperliquidWalletCalibrationRow, 'walletHash'>;

export interface LighterWalletCalibrationRow {
  walletHash: string;
  accountRef: string;
  completeness: CalibrationCompleteness;
  incompleteReason: string | null;
  mainAccountCount: number;
  subaccountCount: number;
  publicPoolCount: number;
  excludedZeroAddressCount: number;
  failedPnlAccountCount: number;
  totalEquityUsd: number | null;
  publicPoolTvlUsd: number;
  liveLongUsd: number;
  liveShortUsd: number;
  liveGrossPositionUsd: number;
  mainTradePnlUsd: number | null;
  subaccountTradePnlUsd: number | null;
  mergedTradePnlUsd: number | null;
  mergedStakingPnlUsd: number | null;
  restoredPublicPoolNetPnlUsd: number | null;
  rawPublicPoolEndTvlUsd: number | null;
  subaccountLossConcealment: boolean;
  observedAt: number;
}

export type LighterWalletCalibrationView = Omit<LighterWalletCalibrationRow, 'walletHash'>;

export type VariationalFlowDirection =
  | 'user_deposit'
  | 'user_withdraw'
  | 'olp_settle_in'
  | 'olp_settle_out';

export interface VariationalPoolRecord {
  walletHash: string;
  poolAddress: string;
  traderRef: string;
  createdBlock: number;
  createdTxHash: string | null;
  flowCursorBlock: number;
  flowTruncated: boolean;
  completeness: CalibrationCompleteness;
  incompleteReason: string | null;
  observedAt: number;
}

export interface VariationalPoolFlowRow {
  walletHash: string;
  poolAddress: string;
  flowKey: string;
  txHash: string;
  blockNumber: number;
  direction: VariationalFlowDirection;
  counterparty: string;
  amountUsdc: number;
  amountRaw: string;
}

export interface VariationalSettlementPoolView {
  traderRef: string;
  maskedPoolAddress: string;
  completeness: CalibrationCompleteness;
  incompleteReason: string | null;
  createdBlock: number;
  txCount: number;
  userDepositUsdc: number;
  userWithdrawUsdc: number;
  olpSettleInUsdc: number;
  olpSettleOutUsdc: number;
  olpNetSettlementUsdc: number;
  estimatedPoolBalanceUsdc: number;
  crossVenueClosedLoopNetUsd: number | null;
  crossVenueCompleteness: CalibrationCompleteness;
  observedAt: number;
}

export interface ExternalArbCalibrationSummary {
  hyperliquid: HyperliquidWalletCalibrationView[];
  lighter: LighterWalletCalibrationView[];
  variationalPools: VariationalSettlementPoolView[];
  hasIncompleteTrees: boolean;
  hasMartingaleCritical: boolean;
  hasMartingaleWatch: boolean;
  hasSpotPerpIllusion: boolean;
  hasSubaccountConcealment: boolean;
}

export interface ExternalArbReport {
  generatedAt: number;
  range: ExternalArbRange;
  windowStartMs: number | null;
  windowEndMs: number;
  syncState: ExternalArbSyncState;
  watchWallets: WatchWalletView[];
  discoveredSources: DiscoveredSourceView[];
  excludedAutomatedWalletCount: number;
  warnings: string[];
  warningsByStrategy: Record<ExternalArbStrategy, string[]>;
  calibration: ExternalArbCalibrationSummary;
  antArb: {
    summary: ExternalArbStrategySummary;
    venues: ExternalArbVenueBreakdown[];
    snapshots: ExternalArbSnapshotNote[];
  };
  apyxOnchainArb: {
    summary: ExternalArbStrategySummary;
    onchainProtocols: OnchainProtocolBreakdown[];
    hedgeVenues: ExternalArbVenueBreakdown[];
    snapshots: ExternalArbSnapshotNote[];
    ccipIsolation: {
      txCount: number;
      netStable: number;
      netApxUsd: number;
      netApyUsd: number;
      netSusdat: number;
      carriedCount?: number;
      carriedUsd?: number;
    };
    morphoStatus: {
      borrowedUsdc: number;
      repaidUsdc: number;
      openDebtUsdc: number;
      closedInterestCostUsd: number | null;
      pendingCount?: number;
      pendingWallets?: number;
      closedCycles?: number;
      openCycles?: number;
      cycles?: Array<{ wallet: string; openedAt: number; closedAt: number | null; borrowed: number; repaid: number; interest: number | null }>;
    };
    unmatchedSellCount: number;
    excludedAutomatedTxCount: number;
    excludedAutomatedHedgeCount: number;
    totalGasEth: number;
    totalGasUsd: number | null;
  };
}

export interface ExternalArbOverviewBadge {
  available: boolean;
  inProgress: boolean;
  lastSuccessAt: number | null;
  watchWalletCount: number;
  discoveredSourceCount: number;
  warningCount: number;
}
