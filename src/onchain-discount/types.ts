// Top 100 链上折价与「砸盘 vs 超发」归因监控（onchainDiscount）共享类型定义（docs/onchain-discount.md）。
// 零 node:* 依赖，后端、只读投影与前端页面均可安全引用。

export type OnchainDiscountEvmChainId = 1 | 42161 | 8453 | 56 | 43114;
export type OnchainDiscountChainId = OnchainDiscountEvmChainId | 'solana';

export type OnchainAssetCategory =
  | 'canonical_onchain'
  | 'wrapped'
  | 'bridged'
  | 'lst_exchange_rate'
  | 'lst_rebasing'
  | 'stablecoin';

export type OnchainTargetOrigin = 'curated' | 'auto_top100' | 'custom';

export type SpotReferenceQuorum = 'multi_venue' | 'single_venue' | 'coingecko_fallback' | 'fixed_peg' | 'unavailable';

export type MintScanStatus = 'not_needed' | 'ok' | 'truncated' | 'error' | 'unsupported';

export type AttributionVerdict =
  | 'normal'
  | 'dump'
  | 'mint_and_dump'
  | 'overmint'
  | 'rate_anomaly'
  | 'inconclusive';

export type DetailTimeRange = '6h' | '24h' | '7d' | '14d';

export interface EvmRateSpec {
  readonly kind: 'evm_call';
  /** 读取汇率的合约地址；省略则调用代币自身合约。 */
  readonly contractAddress?: string;
  /** 4 字节函数选择器（含 0x）。 */
  readonly selector: string;
  /** 是否传入 uint256(10^argDecimals) 参数（如 convertToAssets(1e18)）。 */
  readonly argDecimals?: number;
  /** 返回值小数位（默认 18）。 */
  readonly returnDecimals?: number;
}

export interface SolanaRateSpec {
  readonly kind: 'solana_spl_stake_pool' | 'solana_sanctum';
  /** SPL Stake Pool 账户地址（kind === 'solana_spl_stake_pool' 时必填）。 */
  readonly stakePoolAddress?: string;
}

export type LstRateSpec = EvmRateSpec | SolanaRateSpec;

export interface OnchainDiscountTarget {
  readonly id: string;
  /** 锚定的现货币种代码（如 TAO、BTC、ETH、SOL、AVAX）。 */
  readonly anchorSymbol: string;
  /** 链上代币代码（如 wTAO、WBTC、wstETH、jitoSOL）。 */
  readonly tokenSymbol: string;
  /** 展示名（如 Wrapped TAO）。 */
  readonly displayName: string;
  readonly chainId: OnchainDiscountChainId;
  /** EVM 统一小写 0x 地址；Solana 保留原始 Base58 Mint 地址。 */
  readonly tokenAddress: string;
  readonly decimals: number;
  readonly category: OnchainAssetCategory;
  readonly origin: OnchainTargetOrigin;
  /** CoinGecko 锚定币 ID（便于 Top 100 市值排序与去重）。 */
  readonly coinId: string | null;
  readonly marketCapRank: number | null;
  readonly marketCapUsd: number | null;
  readonly circulatingSupply: number | null;
  /** 跨链桥/协议说明（如 Tao Bridge、Lido、Jito）。 */
  readonly protocol: string | null;
  /** 是否固定上限/非弹性铸造型原生代币（轻微异常增发即可触发预警）。 */
  readonly fixedCap: boolean;
  /** LST 链上汇率读取规格（仅 lst_exchange_rate 需要）。 */
  readonly rateSpec: LstRateSpec | null;
  /** 可选校验合约 paused() 状态。 */
  readonly checkPaused?: boolean;
  readonly enabled: boolean;
  readonly notes: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SpotVenuePrice {
  readonly venue: 'binance' | 'okx' | 'gate' | 'bybit';
  readonly symbol: string;
  readonly priceUsd: number;
  readonly volume24hUsd: number;
  readonly outlier: boolean;
}

export interface SpotReferenceSnapshot {
  readonly anchorSymbol: string;
  readonly priceUsd: number | null;
  readonly quorum: SpotReferenceQuorum;
  readonly venueCount: number;
  readonly dispersionPct: number | null;
  readonly venues: readonly SpotVenuePrice[];
  readonly updatedAt: number | null;
}

export interface DexPoolQuote {
  readonly dexId: string;
  readonly pairAddress: string;
  readonly quoteSymbol: string;
  readonly priceUsd: number;
  readonly liquidityUsd: number;
  readonly volumeM5Usd: number;
  readonly volumeH1Usd: number;
  readonly volumeH24Usd: number;
  readonly buysM5: number;
  readonly sellsM5: number;
  readonly buysH1: number;
  readonly sellsH1: number;
  readonly priceChangeM5Pct: number | null;
  readonly priceChangeH1Pct: number | null;
}

export interface DexMarketSnapshot {
  readonly onchainPriceUsd: number | null;
  readonly totalLiquidityUsd: number;
  readonly poolCount: number;
  readonly primaryPool: DexPoolQuote | null;
  readonly volumeM5Usd: number;
  readonly volumeH1Usd: number;
  readonly volumeH24Usd: number;
  readonly buysM5: number;
  readonly sellsM5: number;
  readonly buysH1: number;
  readonly sellsH1: number;
  readonly sellPressureM5: number | null;
  readonly sellPressureH1: number | null;
  readonly volumeSpikeRatio: number | null;
  readonly volumeToLiquidity1h: number | null;
  readonly priceChangeM5Pct: number | null;
  readonly priceChangeH1Pct: number | null;
  readonly fetchedAt: number;
}

export interface SupplyChainSnapshot {
  readonly totalSupplyRaw: string | null;
  readonly totalSupplyFormatted: number | null;
  /** 从链上 ERC-20 decimals() 或 Solana SPL getTokenSupply 核实到的真实精度（null 表示不可读）。 */
  readonly resolvedDecimals?: number | null;
  readonly blockNumber: number | null;
  readonly blockTimestampMs: number | null;
  readonly fresh: boolean;
  readonly onchainExchangeRate: number | null;
  readonly paused: boolean | null;
  readonly rpcLabel: string | null;
  readonly error: string | null;
}

export interface MintEventRecord {
  readonly id?: number;
  readonly targetId: string;
  readonly chainId: OnchainDiscountChainId;
  readonly txHash: string;
  readonly logIndex: number;
  readonly blockNumber: number;
  readonly blockTimestampMs: number | null;
  readonly recipient: string;
  readonly amountRaw: string;
  readonly amountFormatted: number;
  readonly amountUsd: number | null;
  /** 同窗口内该接收地址继续转出的代币占本次铸造量的比例（0–1），识别「铸造后立即砸盘」。 */
  readonly transferredOutRatio: number | null;
  readonly observedAt: number;
}

export interface MintForensicsSummary {
  readonly status: MintScanStatus;
  readonly scannedFromBlock: number | null;
  readonly scannedToBlock: number | null;
  readonly mintEventCount1h: number;
  readonly mintAmount1h: number;
  readonly mintUsd1h: number | null;
  readonly burnAmount1h: number;
  readonly netMintAmount1h: number;
  readonly mintPctOfSupply1h: number | null;
  readonly mintToLiquidityRatio: number | null;
  readonly maxRecipientSoldRatio: number | null;
  readonly topRecipients: readonly {
    readonly address: string;
    readonly amountFormatted: number;
    readonly amountUsd: number | null;
    readonly transferredOutRatio: number | null;
  }[];
  readonly scannedAt: number | null;
  readonly error: string | null;
}

export interface AttributionEvidence {
  readonly has15mBaseline: boolean;
  readonly has1hBaseline: boolean;
  readonly has24hBaseline: boolean;
  readonly supplyDelta15mPct: number | null;
  readonly supplyDelta1hPct: number | null;
  readonly supplyDelta24hPct: number | null;
  readonly exchangeRateDelta24hPct: number | null;
  readonly supplyFresh: boolean;
  readonly spotQuorum: SpotReferenceQuorum;
  readonly spotDispersionPct: number | null;
  readonly totalLiquidityUsd: number;
  readonly sellPressureM5: number | null;
  readonly sellPressureH1: number | null;
  readonly volumeSpikeRatio: number | null;
  readonly volumeToLiquidity1h: number | null;
  readonly mintStatus: MintScanStatus;
  readonly mintEventCount1h: number;
  readonly mintAmount1h: number;
  readonly mintUsd1h: number | null;
  readonly mintPctOfSupply1h: number | null;
  readonly mintToLiquidityRatio: number | null;
  readonly mintedSoldRatio: number | null;
  readonly contractPaused: boolean | null;
  readonly reasons: readonly string[];
  readonly missingEvidence: readonly string[];
}

export interface AttributionOutcome {
  readonly verdict: AttributionVerdict;
  readonly fairPriceUsd: number | null;
  /** 正值表示链上折价（例如 15.2 表示链上比公允价便宜 15.2%）；负值表示链上溢价。 */
  readonly discountPct: number | null;
  readonly priceRatio: number | null;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly summary: string;
  readonly evidence: AttributionEvidence;
}

export interface OnchainDiscountSnapshotRow {
  readonly targetId: string;
  readonly ts: number;
  readonly spotRefPriceUsd: number | null;
  readonly spotQuorum: SpotReferenceQuorum;
  readonly onchainExchangeRate: number | null;
  readonly fairPriceUsd: number | null;
  readonly onchainPriceUsd: number | null;
  /** 正值 = 链上折价百分比；负值 = 链上溢价百分比。 */
  readonly discountPct: number | null;
  readonly totalLiquidityUsd: number;
  readonly volumeH1Usd: number;
  readonly volumeH24Usd: number;
  readonly sellPressureM5: number | null;
  readonly sellPressureH1: number | null;
  readonly volumeSpikeRatio: number | null;
  readonly totalSupplyRaw: string | null;
  readonly totalSupplyFormatted: number | null;
  readonly supplyDelta15mPct: number | null;
  readonly supplyDelta1hPct: number | null;
  readonly supplyDelta24hPct: number | null;
  readonly mintUsd1h: number | null;
  readonly mintToLiquidityRatio: number | null;
  readonly verdict: AttributionVerdict;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly summary: string;
  readonly evidence: AttributionEvidence;
}

export interface OnchainDiscountItemView {
  readonly target: OnchainDiscountTarget;
  readonly latest: OnchainDiscountSnapshotRow | null;
  readonly spot: SpotReferenceSnapshot | null;
  readonly dex: DexMarketSnapshot | null;
  readonly mintForensics: MintForensicsSummary | null;
  readonly stale: boolean;
  readonly updatedAt: number | null;
}

export interface SourceHealthItem {
  readonly key: 'coingecko' | 'cex_spot' | 'dexscreener' | 'evm_rpc' | 'solana_rpc';
  readonly label: string;
  readonly ok: boolean;
  readonly at: number | null;
  readonly cooldownUntil: number | null;
  readonly error: string | null;
}

export interface OnchainDiscountAlertConfig {
  readonly enabled: boolean;
  /** 折价触发阈值（%，正数，默认 3.0，即折价 >= 3.0%）。 */
  readonly minDiscountPct: number;
  /** 折价恢复阈值（%，须严格小于 minDiscountPct，默认 1.5）。 */
  readonly recoverDiscountPct: number;
  /** 触发告警的最低 DEX 流动性门槛（USD，默认 100,000）。 */
  readonly minLiquidityUsd: number;
  /** 异常超发 1h 供给增幅阈值（%，默认 5.0）。 */
  readonly overmintSupplyJumpPct: number;
  /** 允许触发推送的归因类别列表。 */
  readonly alertVerdicts: readonly Exclude<AttributionVerdict, 'normal'>[];
  /** 活跃期间同类告警重复提醒冷却（分钟，默认 30）。 */
  readonly cooldownMinutes: number;
  /** 是否将稳定币纳入告警（默认 false）。 */
  readonly includeStablecoins: boolean;
  /** 是否在确认新鲜恢复后发送绿色恢复卡片（默认 true）。 */
  readonly notifyRecovery: boolean;
}

export interface OnchainDiscountAlertHistoryRow {
  readonly id: number;
  readonly targetId: string;
  readonly tokenSymbol: string;
  readonly anchorSymbol: string;
  readonly chainId: OnchainDiscountChainId;
  readonly kind: 'triggered' | 'upgraded' | 'reminded' | 'recovered' | 'test';
  readonly verdict: AttributionVerdict;
  readonly discountPct: number | null;
  readonly supplyDelta1hPct: number | null;
  readonly title: string;
  readonly summary: string;
  readonly sentAt: number;
  readonly accepted: boolean;
}

export interface OnchainDiscountAlertsView {
  readonly storageAvailable: boolean;
  readonly storageError: string | null;
  readonly robotName: string | null;
  readonly outboxAvailable: boolean;
  readonly config: OnchainDiscountAlertConfig;
  readonly activeCount: number;
  readonly history: readonly OnchainDiscountAlertHistoryRow[];
}

export interface OnchainDiscountStateView {
  readonly storageAvailable: boolean;
  readonly storageError: string | null;
  readonly samplingEnabled: boolean;
  readonly polling: boolean;
  readonly lastPollAt: number | null;
  readonly nextPollAt: number | null;
  readonly top100UpdatedAt: number | null;
  readonly kpis: {
    readonly totalTargets: number;
    readonly activeDiscounts: number;
    readonly overmintCount: number;
    readonly mintAndDumpCount: number;
    readonly dumpCount: number;
    readonly rateAnomalyCount: number;
    readonly inconclusiveCount: number;
    readonly worstDiscountPct: number | null;
    readonly worstTargetSymbol: string | null;
  };
  readonly sourceHealth: readonly SourceHealthItem[];
  readonly items: readonly OnchainDiscountItemView[];
}

export interface OnchainDiscountDetailPoint {
  readonly ts: number;
  readonly discountPct: number | null;
  readonly fairPriceUsd: number | null;
  readonly onchainPriceUsd: number | null;
  readonly totalSupplyFormatted: number | null;
  readonly onchainExchangeRate: number | null;
  readonly totalLiquidityUsd: number;
  readonly verdict: AttributionVerdict;
}

export interface OnchainDiscountDetailView {
  readonly storageAvailable: boolean;
  readonly storageError: string | null;
  readonly range: DetailTimeRange;
  readonly item: OnchainDiscountItemView | null;
  readonly series: readonly OnchainDiscountDetailPoint[];
  readonly mintEvents: readonly MintEventRecord[];
  readonly recentAlerts: readonly OnchainDiscountAlertHistoryRow[];
}

export interface OnchainDiscountRefreshResult {
  readonly ok: true;
  readonly refreshedAt: number;
  readonly targetId: string | null;
  readonly state: OnchainDiscountStateView;
}
