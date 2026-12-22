// 除息套利模块领域类型定义（docs/exdiv-arb.md）。
// 覆盖路径 A（Binance 豁免杠杆 ETF 做空 + 正股永续 1:k 对冲）、
// 路径 B（Binance 站内多空反向杠杆 ETF 双空零 Delta）、
// 路径 C（Hyperliquid xyz: 做空 + Binance 做多 1:1 跨所普通 ETF）。

export type ExDivPath = 'A' | 'B' | 'C';
export type ExDivVenue = 'binance' | 'hyperliquid-xyz';
export type ExDivSide = 'long' | 'short';
export type ExDivMode = 'monitor' | 'shadow' | 'live';
export type ExemptionStatus = 'verified' | 'unverified' | 'not_applicable';
export type ExDivBinanceSource = 'oil' | 'dedicated';

export interface ExDivLegSpec {
  venue: ExDivVenue;
  /** Binance 如 MUUUSDT / SOXSUSDT / URNMUSDT；Hyperliquid xyz 如 xyz:URNM。 */
  symbol: string;
  /** 开仓方向（平仓时自动取反）。 */
  openSide: ExDivSide;
  /** 每份预计每股分红（USD），仅除息腿大于 0；非除息腿为 0。 */
  dividendUsd: number;
  /** 相对于 Leg 1 名义金额的比例（Leg 1 恒为 1；Leg 2 为 k 或 r）。 */
  notionalRatio: number;
}

export interface DividendTerms {
  confirmed: boolean;
  bybitExempt: boolean;
  gateS?: number;
  gateT?: number;
}

export interface ExDivEvent {
  crossTerms?: DividendTerms;
  id: string;
  path: ExDivPath;
  /** 展示名称，如 "SOXS + SOXL 双向做空" 或 "URNM HL/BN 跨所"。 */
  name: string;
  /** 发行方/来源说明，如 "Direxion 官方季度分红"。 */
  issuer: string;
  /** 除息日 YYYY-MM-DD（美东日期）。 */
  exDate: string;
  /** 美股夜盘除息切价时刻（UTC 毫秒，精确按 America/New_York 20:00 计算）。 */
  cutoffUtcMs: number;
  /** 路径 C 用户核对币安公告后录入的每股金额，缺省表示待核，0 表示公告为零。 */
  binanceDividendUsd?: number;
  /** iShares 资本利得预估上限，下限为 leg1.dividendUsd，不含普通股息。 */
  capitalGainHighUsd?: number;
  /** Leg 1（主空腿，或 Path B 第一空腿）。 */
  leg1: ExDivLegSpec;
  /** Leg 2（对冲腿，或 Path B 第二空腿，或 Path C Binance 多腿）。 */
  leg2: ExDivLegSpec;
  /** Binance 豁免状态：A/B 路径若未列入官方 11 合约名单则为 unverified；Path C 仅豁免合约为 verified，其余为 not_applicable。 */
  exemptionStatus: ExemptionStatus;
  /** 发行方公告或验证备注。 */
  notes: string;
  /** 是否内置种子事件。 */
  builtin: boolean;
  /** 是否在列表中启用监控。 */
  enabled: boolean;
  /** 创建/更新时间（UTC ms）。 */
  createdAt: number;
  updatedAt: number;
}

export interface ExDivEventInput {
  crossTerms?: DividendTerms;
  id?: string;
  path: ExDivPath;
  name: string;
  issuer?: string;
  exDate: string;
  /** 可选自定义切价时刻（UTC ms），不传则按 exDate 自动算前一自然日 20:00 ET。 */
  cutoffUtcMs?: number;
  leg1Venue?: ExDivVenue;
  leg1Symbol: string;
  leg1DividendUsd: number;
  binanceDividendUsd?: number;
  leg2Venue?: ExDivVenue;
  leg2Symbol: string;
  leg2OpenSide?: ExDivSide;
  leg2DividendUsd?: number;
  hedgeRatio: number;
  exemptionStatus?: ExemptionStatus;
  notes?: string;
  enabled?: boolean;
}

export interface DepthLevel {
  price: number;
  size: number;
}

export interface ExDivLegQuote {
  venue: ExDivVenue;
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  markPrice: number;
  /** Binance 指数价格（fapi premiumIndex.indexPrice；用于无合约贴水干扰的现货敞口与调仓核算）。 */
  indexPrice?: number | null;
  /** Binance 为单期资金费率（通常 8h，偶见 4h）；HL 为 1h 资金费率。小数形式，如 -0.0005 表示 -5 bp。 */
  fundingRate: number;
  /** 仅成功读取有效目录后才有周期。缺失时仍保留单期费率和盘口。 */
  fundingIntervalHours: number | null;
  /** Binance 周期目录有效期的保守起点，独立于盘口和 premiumIndex。 */
  fundingIntervalAt?: number;
  nextFundingTimeMs: number | null;
  volume24hUsd: number | null;
  openInterestUsd: number | null;
  bids: DepthLevel[];
  asks: DepthLevel[];
  /** 合约精度与最小下单规则（可用时）。 */
  stepSize: string | null;
  tickSize: string | null;
  minQty: string | null;
  minNotional: number | null;
  szDecimals: number | null;
  hlAssetId: number | null;
  /** 各必需数据（盘口、指数/标记/资金费）最早有效采样/来源时间（ms），用于保守判龄。 */
  receivedAt: number;
  /** 盘口（depth / l2Book）实际采样/来源有效时间（ms）。 */
  bookReceivedAt?: number;
  /** 指数/标记/资金费（premiumIndex / metaAndAssetCtxs）实际采样/来源有效时间（ms）。 */
  indexReceivedAt?: number;
  /** 交易所返回的盘口来源时间（ms，如 Binance depth.E/T、HL l2Book.time）。 */
  bookSourceTimeMs?: number | null;
  /** 交易所返回的指数/资金费来源时间（ms，如 Binance premiumIndex.time）。 */
  indexSourceTimeMs?: number | null;
}

/**
 * 返回单腿行情用于新鲜度判龄的最早保守有效时间（ms）：
 * 取 receivedAt 与已记录的分项采样/来源时间的最小值，防止慢响应或可选请求延后盘口/指数 TTL。
 */
export function effectiveLegQuoteAt(
  quote: Pick<ExDivLegQuote, 'receivedAt' | 'bookReceivedAt' | 'indexReceivedAt' | 'bookSourceTimeMs' | 'indexSourceTimeMs'>,
): number {
  let earliest = quote.receivedAt;
  for (const candidate of [quote.bookReceivedAt, quote.indexReceivedAt, quote.bookSourceTimeMs, quote.indexSourceTimeMs]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 && candidate < earliest) {
      earliest = candidate;
    }
  }
  return earliest;
}

export const EXDIV_CATALOG_TTL_MS = 10 * 60_000;

export function currentFundingInterval(quote: ExDivLegQuote | null | undefined, at: number): number | null {
  if (!quote) return null;
  const { fundingIntervalHours: hours, fundingIntervalAt: sampled } = quote;
  if (hours === null || !Number.isInteger(hours) || hours < 1 || hours > 24) return null;
  if (sampled !== undefined && !(sampled <= at && at - sampled < EXDIV_CATALOG_TTL_MS)) return null;
  return hours;
}

export interface PendingExDivAlertHandoff {
  deliveryKey: string;
  category: 'exdiv-arb-fault' | 'exdiv-arb-progress';
  key: string;
  extraKeys: string[];
  text: string;
  createdAt: number;
  expiresAt: number;
  opportunityGated: boolean;
}

export interface ExDivEventQuote {
  eventId: string;
  leg1: ExDivLegQuote | null;
  leg2: ExDivLegQuote | null;
  fetchedAt: number;
  stale: boolean;
  error: string | null;
}

export type ExDivWarningCode =
  | 'funding_interval_unknown'
  | 'quote_missing'
  | 'quote_stale'
  | 'exemption_unverified'
  | 'winter_est_funding_trap'
  | 'low_liquidity'
  | 'hl_basis_wide'
  | 'past_cutoff'
  | 'cross_settlement_usdc_usdt'
  | 'negative_net_yield';

export interface ExDivPricing {
  eventId: string;
  notionalLeg1Usd: number;
  notionalLeg2Usd: number;
  totalNotionalUsd: number;
  /** 按 Leg 1 名义计算的毛除息收益（bp）。 */
  grossDividendLeg1Bp: number;
  /** 按双腿合计名义计算的毛除息收益（bp）。 */
  grossDividendTotalBp: number;
  /** 建仓基差成本（bp，正值表示成本；Path C 为 BN 买价相对 HL 卖价溢价）。 */
  entryBasisBp: number;
  /** 预计建仓+平仓双边 Taker 手续费（按 Leg 1 名义，bp）。 */
  feeCostLeg1Bp: number;
  /** 预计双边滑点成本（按 Leg 1 名义，bp）。 */
  slippageCostLeg1Bp: number;
  /** 预计持仓至除息后平仓期间资金费净成本（按 Leg 1 名义，bp；正值为支出，负值为净收入）。 */
  fundingCostLeg1Bp: number;
  /** 窗口内预计经历的 Binance / HL 资金费结算次数。 */
  binanceFundingSettlements: number;
  hlFundingSettlements: number;
  /** 净收益（按 Leg 1 名义，bp）。 */
  netYieldLeg1Bp: number;
  /** 净收益（按双腿合计名义，bp）。 */
  netYieldTotalBp: number;
  /** 预计净收益（USD）。 */
  expectedPnlUsd: number;
  /** 路径 C 的交易所时刻均由除息日推算，不受本地自定义切价影响。 */
  /** 不依赖盘口的开仓限制。单纯的缓存缺失可由手动预览重新获取。 */
  entryBlock?: string | null;
  binanceWindow?: { hourlyFrom: number; reduceOnlyFrom: number; settlement: number; entryDeadline: number };
  breakEvenDividendUsd?: number;
  netYieldHighBp?: number;
  /** 距离美股夜盘除息切价剩余毫秒数（可为负）。 */
  msToCutoff: number;
  /** 告警标签。 */
  warnings: ExDivWarningCode[];
  /** 是否可预览/执行实盘（不含需显式勾选确认的 unverified 提示）。 */
  executable: boolean;
  blockReasons: string[];
  computedAt: number;
}

export interface ExDivAutoRule {
  crossAuthorization?: { route: string; binding: string; revision: number; balance: boolean; token: string };
  id: string;
  eventId: string;
  enabled: boolean;
  mode: 'shadow' | 'live';
  /** 保存规则时绑定开仓依据，条件不符时仍允许原持仓退出。 */
  entryTerms?: string;
  /** 距离除息切价前多少分钟进入监控建仓窗口（默认 180 分钟）。 */
  entryLeadMinutes: number;
  /** 距离除息切价前多少分钟停止新开仓（默认 5 分钟）。 */
  entryStopBeforeMinutes: number;
  /** 最低净收益门槛（按 Leg 1 名义 bp，如 40 表示 +0.40%）。 */
  minNetYieldBp: number;
  /** 允许的最高负资金费绝对值门槛（单期 bp，超过则暂缓开仓）。 */
  maxNegFundingBp: number;
  /** 单批建仓 Leg 1 名义金额（USD）。 */
  sliceNotionalUsd: number;
  /** 同事件分批建仓冷却秒数（0..86400，缺省 0 表示不限制；仅按成功完成的开仓计冷却）。 */
  sliceCooldownSeconds?: number;
  /** 该事件总目标 Leg 1 名义金额（USD）。 */
  maxTotalNotionalUsd: number;
  /** 除息切价后延迟多少分钟自动平仓（默认 15 分钟）。 */
  exitAfterCutoffMinutes: number;
  /** 是否已显式确认未验证豁免名单的标的（仅 A/B unverified 有效）。 */
  confirmUnverifiedExemption: boolean;
  lastEvaluatedAt: number | null;
  lastAction: string | null;
  lastError: string | null;
  updatedAt: number;
}

export interface ExDivPreview {
  previewId: string;
  eventId: string;
  action: 'open' | 'close';
  mode: 'shadow' | 'live';
  positionId: string | null;
  notionalLeg1Usd: number;
  leg1: {
    venue: ExDivVenue;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string;
    referencePrice: number;
    notionalUsd: number;
  };
  leg2: {
    venue: ExDivVenue;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string;
    referencePrice: number;
    notionalUsd: number;
  };
  pricing: ExDivPricing;
  exemptionWarning: string | null;
  requiresUnverifiedConfirm: boolean;
  crossSettlementWarning: string | null;
  createdAt: number;
  expiresAt: number;
}

export type ExDivLegStatus = 'pending' | 'submitted' | 'filled' | 'partial' | 'rejected' | 'uncertain' | 'canceled';
export type ExDivJobStatus = 'pending' | 'running' | 'completed' | 'attention' | 'failed';
export type ExDivPositionStatus = 'open' | 'closing' | 'closed' | 'attention';

export interface ExDivJobLeg {
  id: string;
  jobId: string;
  legIndex: 1 | 2;
  venue: ExDivVenue;
  symbol: string;
  side: ExDivSide;
  reduceOnly: boolean;
  clientOrderId: string;
  remoteOrderId: string | null;
  requestedQty: string;
  filledQty: string;
  limitPrice: string;
  avgPrice: string | null;
  feeUsd: number | null;
  status: ExDivLegStatus;
  error: string | null;
  /** 查单连续确认「交易所查无此单」（Binance -2013 / HL unknownOid 且无任何成交证据）的次数（L039 有界收敛）。 */
  notFoundChecks?: number;
  /** 首次确认查无此单的时间戳（UTC ms，用于校核多次查无间距，P0-1）。 */
  firstNotFoundAt?: number | null;
  /** 最近一次查无此单的时间戳（UTC ms）。 */
  lastNotFoundAt?: number | null;
  /** 该笔子单实际发出网络请求的时间戳（UTC ms，用于单腿独立查无观察窗计时，P0-1）。 */
  lastSentAt?: number | null;
  updatedAt: number;
}

export interface ExDivJob {
  id: string;
  requestId: string;
  eventId: string;
  positionId: string | null;
  action: 'open' | 'close' | 'rebalance';
  mode: 'shadow' | 'live';
  source: 'manual' | 'auto';
  status: ExDivJobStatus;
  notionalLeg1Usd: number;
  message: string | null;
  /** 开仓任务受理时预览记录的二腿指数价（如路径 A EWYUSDT），供核单恢复合仓还原 initialLeg2NotionalUsd。 */
  openLeg2IndexPrice?: number;
  /** 平仓任务受理时该仓的剩余量，核单按此基数扣累计成交，避免重复扣减。 */
  closeStart?: { leg1Qty: string; leg2Qty: string };
  /** 仅 EWY 单腿调仓任务受理时的起始基线，核单/结算/恢复均按此基数重算以确保幂等。 */
  rebalanceStart?: {
    positionId: string;
    side: ExDivSide;
    ewyQtyBefore: string;
    ewyEntryPriceBefore: number;
    realizedPnlBefore: number;
    targetDeltaQty: string;
    nyDate: string;
    cappedAtUsd?: number | null;
  };
  legs: ExDivJobLeg[];
  createdAt: number;
  updatedAt: number;
}

export interface ExDivPosition {
  id: string;
  /** 每次受理平仓/调仓或合仓递增，旧库缺省为 0。同一毫秒内零成交退回 open 也会作废旧预览。 */
  revision?: number;
  eventId: string;
  eventName: string;
  path: ExDivPath;
  mode: 'shadow' | 'live';
  status: ExDivPositionStatus;
  leg1Venue: ExDivVenue;
  leg1Symbol: string;
  leg1Side: ExDivSide;
  leg1Qty: string;
  leg1EntryPrice: number;
  leg1ClosePrice: number | null;
  leg2Venue: ExDivVenue;
  leg2Symbol: string;
  leg2Side: ExDivSide;
  leg2Qty: string;
  leg2EntryPrice: number;
  leg2ClosePrice: number | null;
  notionalLeg1Usd: number;
  /** 建仓与合仓累计的初始 Leg 2 名义金额（调仓不改，旧库缺省回退 notionalLeg1Usd * 3）。 */
  initialLeg2NotionalUsd?: number;
  /** 合入该主仓位的成功开仓批次数（旧库缺省视为 1）。 */
  mergedSlices?: number;
  estimatedPnlUsd: number | null;
  realizedPnlUsd: number | null;
  attentionReason: string | null;
  /** 开仓时已核对的币安公告，模拟结算不追溯采用后来修改的金额。 */
  shadowDividend?: { settlement: number; usd: number };
  openedAt: number;
  closedAt: number | null;
  updatedAt: number;
}

export interface ExDivSettings {
  crossFeeBp?: number;
  minRewardRisk?: number;
  stressBp?: number;
  rebalanceBudgetBp?: number;
  mode: ExDivMode;
  binanceSource: ExDivBinanceSource;
  /** 预览/榜单默认参考 Leg 1 名义金额（USD）。 */
  defaultNotionalUsd: number;
  /** 最大单次名义金额上限（USD）。 */
  maxSingleNotionalUsd: number;
  /** 实盘允许的最大滑点保护（bp）。 */
  maxSlippageBp: number;
  /** 盘口行情新鲜度上限（ms）。 */
  maxQuoteAgeMs: number;
  /** Binance Taker 费率（bp，默认 4 bp）。 */
  binanceTakerFeeBp: number;
  /** Hyperliquid Taker 费率（bp，默认 4.5 bp）。 */
  hlTakerFeeBp: number;
  /** 飞书机会告警阈值（bp）。 */
  alertMinNetYieldBp: number;
  /** 是否启用飞书机会提醒。 */
  alertOpportunityEnabled: boolean;
  /** 除息后默认持有分钟数（用于净收益资金费估算）。 */
  defaultExitHoldMinutes: number;
  /** Binance 分红资金费豁免合约名单（路径 A/B 判定「豁免已核实」的依据，可在页面维护）。 */
  exemptSymbols: string[];
  revision: number;
  updatedAt: number;
}

export interface ExDivAccountStatus {
  configured: boolean;
  status: 'missing' | 'ready' | 'expired' | 'error';
  sourceLabel: string;
  maskedId: string | null;
  extraMasked: string | null;
  validUntil: string | null;
  updatedAt: string | null;
  error: string | null;
}

export interface ExDivAccountsView {
  binanceSource: ExDivBinanceSource;
  oilBinanceAvailable: boolean;
  oilBinanceLabel: string | null;
  dedicatedBinance: ExDivAccountStatus;
  hyperliquidXyz: ExDivAccountStatus;
  activeBinanceReady: boolean;
  activeHlReady: boolean;
}

export interface ExDivEventRowView {
  event: ExDivEvent;
  quote: ExDivEventQuote | null;
  pricing: ExDivPricing;
  autoRule: ExDivAutoRule | null;
  entryTerms: string;
  activeModes: ('shadow' | 'live')[];
  autoEntryNeedsReview?: boolean;
  openPositionCount: number;
  openNotionalLeg1Usd: number;
}

export interface KoruHoldingsSnapshot {
  /** Direxion KORU.csv 披露的交易日（YYYY-MM-DD）。 */
  tradeDate: string;
  /** 当日 KORU 流通股数（Shares Outstanding）。 */
  sharesOutstanding: number;
  /** 当日 KORU 实物持有的 EWY 股数（不含 EWY SWAP 腿）。 */
  physicalEwyShares: number;
  /** 当日 KORU 实物持有的 EWY 市值（USD）。 */
  physicalEwyMarketValueUsd: number;
  /** 当日 KORU 实物持有 EWY 占净值百分比。 */
  physicalEwyWeightPct: number;
  /** 成功拉取并解析该 CSV 的本地 UTC 毫秒时间。 */
  fetchedAt: number;
}

export interface KoruPenetrationValuation {
  baselineDate: '2026-12-14';
  baselineShares: number;
  baselineEwyShares: number;
  ewyExDivPerShareUsd: number;
  lockedDividendPoolUsd: number;
  /** 相对 2026-12-14 基线流通股数的稀释百分比（正值=申购扩容稀释，负值=赎回反稀释）。 */
  dilutionPct: number;
  /** 折算收益率 bp 的 KORU 参考单价（优先币安新鲜指数价，缺席回退 CSV 隐含净值）。 */
  referencePriceUsd: number;
  priceSource: 'binance_index' | 'csv_implied_nav';
  /** 毛穿透每股股息池（USD）。 */
  grossPerShareUsd: number;
  /** 毛穿透收益率（bp）。 */
  grossYieldBp: number;
  /** 常规费率与赤字扣减（bp，默认 60）。 */
  expenseDeficitBp: number;
  /** 悲观费率与赤字扣减（bp，默认 100）。 */
  pessimisticDeficitBp: number;
  /** 扣减常规赤字后的保守每股估值（USD）。 */
  conservativePerShareUsd: number;
  /** 扣减常规赤字后的保守收益率（bp）。 */
  conservativeYieldBp: number;
  /** 扣减悲观赤字后的下沿保守每股估值（USD）。 */
  conservativeLowPerShareUsd: number;
  /** 扣减悲观赤字后的下沿保守收益率（bp）。 */
  conservativeLowYieldBp: number;
}

export interface KoruMarketMetrics {
  quoteFresh: boolean;
  koruMid: number | null;
  koruIndexPrice: number | null;
  ewyMid: number | null;
  ewyIndexPrice: number | null;
  /** KORUUSDT 永续中间价相对币安指数价的基差（bp，负值代表贴水）。 */
  koruBasisBp: number | null;
  /** 当前盘口贴水已兑现保守穿透估值的百分比（%）。 */
  discountRealizedPct: number | null;
  koruFundingRate: number | null;
  koruFundingIntervalHours: number | null;
  ewyFundingRate: number | null;
  ewyFundingIntervalHours: number | null;
  /** 合成「空 1x KORU + 多 3x EWY」单期净资金费成本（bp，正值=净付，负值=净收）。 */
  syntheticFundingCostBp: number | null;
  /** 合成「空 1x KORU + 多 3x EWY」日化（24h）净资金费成本（bp，正值=净付，负值=净收）。 */
  dailySyntheticFundingCostBp: number | null;
  quoteReceivedAt: number | null;
}

export interface KoruRebalanceAdvice {
  nyDate: string;
  isTradingDay: boolean;
  isEarlyClose: boolean;
  closeUtcMs: number | null;
  nextCloseUtcMs: number;
  inCloseWindow: boolean;
  positionMode: 'live' | 'shadow' | null;
  positionCount: number;
  koruShortQty: number;
  ewyLongQty: number;
  targetEwyIndexNotionalUsd: number | null;
  currentEwyIndexNotionalUsd: number | null;
  deltaEwyUsd: number | null;
  deltaEwyShares: number | null;
  driftPct: number | null;
  action: 'no_position' | 'index_unavailable' | 'hold' | 'add_long_ewy' | 'reduce_long_ewy';
}

export interface KoruMonitorView {
  eventId: 'seed-a-koru-ewy-2026-12-29';
  exDate: '2026-12-29';
  cutoffUtcMs: number;
  holdings: KoruHoldingsSnapshot | null;
  holdingsStale: boolean;
  lastAttemptAt: number | null;
  lastError: string | null;
  valuation: KoruPenetrationValuation | null;
  market: KoruMarketMetrics;
  rebalance: KoruRebalanceAdvice;
  computedAt: number;
}

export type KoruRebalanceOutcome =
  | 'completed'
  | 'partial_capped'
  | 'partial_stopped'
  | 'blocked_cap'
  | 'blocked_margin'
  | 'blocked_discount'
  | 'blocked_funding'
  | 'blocked_mismatch'
  | 'blocked_l205'
  | 'blocked_multi_pos'
  | 'attention'
  | 'failed'
  | 'skipped_hold'
  | 'skipped_index';

export interface KoruRebalanceConfig {
  enabled: boolean;
  /** 收盘前多少分钟开启窗口（5..60，必须严格大于 windowEndBeforeCloseMin）。 */
  windowStartBeforeCloseMin: number;
  /** 收盘前多少分钟关闭窗口（1..30）。 */
  windowEndBeforeCloseMin: number;
  /** 死区：最小敞口偏离百分比（0.5..20）。 */
  minDriftPct: number;
  /** 死区：最小调仓金额 USD（10..10000）。 */
  minDeltaUsd: number;
  /** 强触发：绝对偏离金额达到该阈值即突破比例死区（50..100000）。 */
  forceDeltaUsd: number;
  /** 单笔拆单名义上限 USD（20..50000）。 */
  maxOrderNotionalUsd: number;
  /** 单轮最多拆单笔数（1..20）。 */
  maxSlicesPerRound: number;
  /** EWY 名义绝对上限 USD（0..2000000，0 表示仅按初始倍数封顶）。 */
  maxEwyNotionalUsd: number;
  /** EWY 名义相对初始基准的最大倍数（1.0..3.0）。 */
  maxEwyMultiplierOfBase: number;
  /** 币安账户可用保证金底线 USD（0..1000000）。 */
  minAvailableMarginUsd: number;
  /** 贴水兑现进度达到该百分比时自动暂停加多（0..100，0=关闭）。 */
  pauseAddAboveDiscountRealizedPct: number;
  /** 日化合成资金费成本达到该 bp 时自动暂停加多（0..500，0=关闭）。 */
  pauseAddAboveDailyFundingBp: number;
  /** 发单前实仓交叉核对容差百分比（0.1..10）。 */
  positionMismatchTolerancePct: number;
  revision: number;
  updatedAt: number;
}

export interface KoruPositionCheck {
  checkedAt: number;
  ok: boolean;
  localKoruShortQty: number;
  remoteKoruShortQty: number;
  localEwyLongQty: number;
  remoteEwyLongQty: number;
  availableMarginUsd: number | null;
  reason: string | null;
}

export interface KoruRebalanceState {
  lastAutoNyDate: string | null;
  zeroFillAttempts: { nyDate: string; count: number; lastAt: number } | null;
  lastBlockedCheck?: { nyDate: string; outcome: string; at: number; configRevision: number } | null;
  lastAutoOutcome: KoruRebalanceOutcome | null;
  lastAutoJobId: string | null;
  lastAutoAt: number | null;
  lastAutoMessage: string | null;
  lastPositionCheck: KoruPositionCheck | null;
}

export interface ExDivRebalancePreview {
  previewId: string;
  eventId: string;
  positionId: string;
  mode: 'live';
  nyDate: string;
  side: ExDivSide;
  reduceOnly: boolean;
  koruIndexPrice: number;
  ewyIndexPrice: number;
  localKoruShortQty: number;
  remoteKoruShortQty: number;
  localEwyLongQty: number;
  remoteEwyLongQty: number;
  targetEwyNotionalUsd: number;
  currentEwyNotionalUsd: number;
  rawDeltaUsd: number;
  plannedDeltaUsd: number;
  plannedQty: string;
  cappedAtUsd: number | null;
  effectiveCapUsd: number | null;
  availableMarginUsd: number | null;
  estimatedSlices: number;
  maxOrderNotionalUsd: number;
  limitPrice: string;
  referencePrice: number;
  driftPct: number;
  warnings: string[];
  createdAt: number;
  expiresAt: number;
}

export interface ExDivStateView {
  crossSession?: string;
  cross?: import('./cross-desk.ts').CrossDeskView;
  now: number;
  settings: ExDivSettings;
  accounts: ExDivAccountsView;
  events: ExDivEventRowView[];
  positions: ExDivPosition[];
  recentJobs: ExDivJob[];
  /** 正在占用共享 Binance 账户的合约（含本模块活跃持仓与未决异常任务）。 */
  busySymbols: string[];
  /** 是否存在待人工核对的异常持仓/任务。 */
  attentionCount: number;
  lastRefreshAt: number | null;
  lastRefreshError: string | null;
  /** KORU 实物穿透监控视图（绝不自动驱动实盘开仓）。 */
  koruMonitor?: KoruMonitorView;
  /** KORU/EWY 仅 EWY 侧实盘调仓配置与运行态。 */
  koruRebalance?: {
    config: KoruRebalanceConfig;
    state: KoruRebalanceState;
  };
}

export function sanitizeErrorText(raw: unknown, maxLen = 240): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw ?? '');
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/0x[0-9a-fA-F]{64}/g, '[redacted-key]')
    .replace(/(?:api[_-]?key|secret|signature|authorization|token)\s*[:=]\s*[^\s,;]+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}
