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

/** 一次美股收盘的双腿价格（十进制字符串，定点运算用）。 */
export interface ExDivPlanPrices {
  /** 首腿（杠杆 ETF）收盘价。 */
  leg1: string;
  /** 对冲腿（标的）收盘价。 */
  leg2: string;
  /** index 为币安指数价 1 分钟线自动采集，manual 为页面人工录入。 */
  source: 'index' | 'manual';
  capturedAt: number;
}

/** 单次调仓计划（仅路径 A）：锚定收盘后建仓，调仓收盘后把对冲腿调到新目标一次。 */
export interface ExDivRebalancePlan {
  /** 带符号的日内倍数，反向基金为负数。 */
  leverage: number;
  anchorCloseUtcMs: number;
  rebalanceCloseUtcMs: number;
  anchor?: ExDivPlanPrices;
  rebalance?: ExDivPlanPrices;
  /** 调仓窗口内是否自动执行，默认关闭。 */
  autoRebalance: boolean;
}

export type ExDivPlanPhase = 'pre_anchor' | 'entry' | 'frozen' | 'rebalance' | 'post';

/** 开仓时抄到任务与持仓上的配比依据，之后改事件上的价格不影响它。 */
export interface ExDivHedgeBase {
  leverage: number;
  leg1: string;
  leg2: string;
  source: 'index' | 'manual';
  /** anchor：按锚定收盘配比，调仓收盘后需调一次；rebalance：已按调仓收盘配比，无需调仓。 */
  anchoredOn: 'anchor' | 'rebalance';
  /** 开仓预览时的首腿理论价（基准收盘价 ×（1 + L × 对冲标的涨跌）），仅用于估算开仓贴水。 */
  entryTheoPrice: number | null;
}

export interface ExDivHedgePlan extends ExDivHedgeBase {
  /** 开仓时的目标对冲数量 |L| × 首腿数量 × 锚定价比（未按步长取整）。 */
  targetQty: string;
  status: 'pending' | 'done' | 'not_needed';
  /** 首次受理调仓时锁定的调仓收盘价，之后不随事件上的改动变化。 */
  rebalance?: { leg1: string; leg2: string; source: 'index' | 'manual' };
  /** 已受理的调仓任务数（含手动）。 */
  jobs: number;
  /** 自动调仓已尝试次数，上限 3。 */
  autoAttempts: number;
  doneAt?: number;
  doneNote?: string;
}

export interface ExDivEvent {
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
  /** 路径 A/B 高情景每股金额。有值即表示金额为推算、未经发行方公告，门槛与告警仍按 leg1.dividendUsd。 */
  dividendHighUsd?: number;
  /** 单次调仓计划（仅路径 A，本期只随内置事件提供）。 */
  rebalancePlan?: ExDivRebalancePlan;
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
  /** 路径 A/B 高情景每股金额，留空表示金额已按公告核对。 */
  dividendHighUsd?: number;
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
  /** 币安 premiumIndex 的指数价，HL 与旧夹具缺省。 */
  indexPrice?: number | null;
  /** Binance 为单期资金费率（通常 8h，偶见 4h）；HL 为 1h 资金费率。小数形式，如 -0.0005 表示 -5 bp。 */
  fundingRate: number;
  fundingIntervalHours: number;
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
  receivedAt: number;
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
  /** 该事件总目标 Leg 1 名义金额（USD）。 */
  maxTotalNotionalUsd: number;
  /** 除息切价后延迟多少分钟自动平仓（默认 15 分钟）。 */
  exitAfterCutoffMinutes: number;
  /** 是否已显式确认未验证豁免名单的标的（仅 A/B unverified 有效）。 */
  confirmUnverifiedExemption: boolean;
  /** 是否已确认「金额未经发行方公告」（仅带 dividendHighUsd 的实盘规则需要），旧规则缺省为 false。 */
  confirmEstimatedDividend?: boolean;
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
  /** 金额为推算（事件带 dividendHighUsd）时的提示与实盘确认要求。 */
  estimatedDividendWarning?: string | null;
  requiresEstimatedConfirm?: boolean;
  /** 带调仓计划的事件：本次开仓所用的配比依据。 */
  hedgeBase?: ExDivHedgeBase | null;
  crossSettlementWarning: string | null;
  createdAt: number;
  expiresAt: number;
}

/** 单腿调仓预览：只动对冲腿一条 IOC 委托。 */
export interface ExDivRebalancePreview {
  previewId: string;
  eventId: string;
  positionId: string;
  action: 'rebalance';
  mode: 'shadow' | 'live';
  leg: {
    venue: ExDivVenue;
    symbol: string;
    side: ExDivSide;
    quantity: string;
    limitPrice: string;
    referencePrice: number;
    notionalUsd: number;
    reduceOnly: boolean;
  };
  currentQty: string;
  oldTargetQty: string;
  newTargetQty: string;
  /** 带符号差额（已按步长取整），正数加仓、负数减仓。 */
  deltaQty: string;
  /** 1 + L·r。 */
  factor: number;
  /** 对冲标的调仓收盘价相对锚定价的涨跌（bp）。 */
  leg2ChangeBp: number;
  /** 首腿指数价实际涨跌与 1 + L·r 的偏差（bp）。 */
  crossCheckBp: number;
  requiresCrossCheckConfirm: boolean;
  /** 不下单的名义下限（USD）。 */
  floorUsd: number;
  anchor: { leg1: string; leg2: string };
  rebalance: { leg1: string; leg2: string; source: 'index' | 'manual' };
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
  /** 平仓任务受理时该仓的剩余量，核单按此基数扣累计成交，避免重复扣减。 */
  closeStart?: { leg1Qty: string; leg2Qty: string };
  /** 带调仓计划的开仓任务所用的配比依据，重启恢复与核单据此补建持仓上的 hedgePlan。 */
  hedgeBase?: ExDivHedgeBase;
  /** 调仓任务受理时的对冲腿数量与方向，核单按此基数加减累计成交，避免重复记账。 */
  rebalance?: { startLeg2Qty: string; direction: 'increase' | 'decrease'; newTargetQty: string };
  legs: ExDivJobLeg[];
  createdAt: number;
  updatedAt: number;
}

export interface ExDivPosition {
  id: string;
  /** 每次受理平仓递增，旧库缺省为 0。同一毫秒内零成交退回 open 也会作废旧预览。 */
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
  estimatedPnlUsd: number | null;
  realizedPnlUsd: number | null;
  attentionReason: string | null;
  /** 开仓时已核对的币安公告，模拟结算不追溯采用后来修改的金额。 */
  shadowDividend?: { settlement: number; usd: number };
  /** 单次调仓计划在本仓上的记录（开仓时抄入）。 */
  hedgePlan?: ExDivHedgePlan;
  /** 调仓减仓累计的已实现盈亏，整仓平完时并入 realizedPnlUsd。 */
  rebalanceRealizedUsd?: number;
  openedAt: number;
  closedAt: number | null;
  updatedAt: number;
}

export interface ExDivSettings {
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
  /** 调仓计划事件的首腿合约贴水告警阈值（bp，0 为不提醒）。旧库缺省按 50。 */
  planDiscountAlertBp: number;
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

export interface ExDivPlanEstimateRow {
  label: string;
  dividendUsd: number;
  grossUsd: number;
  openCostUsd: number;
  rebalanceFeeUsd: number;
  closeCostUsd: number;
  /** 已发生（按公开结算费率估算）与预计的资金费，正数为支出。 */
  fundingAccruedUsd: number;
  fundingProjectedUsd: number;
  /** 开仓时合约相对理论价的贴水成本，正数为成本。 */
  entryDiscountUsd: number;
  netUsd: number;
  netBp: number;
}

export interface ExDivPlanPositionView {
  positionId: string;
  mode: 'shadow' | 'live';
  status: ExDivPositionStatus;
  hedgeStatus: 'pending' | 'done' | 'not_needed' | 'untracked';
  hedgeNote: string | null;
  leg1Qty: string;
  leg2Qty: string;
  /** 当前应持有的对冲数量：调仓价落定前为开仓目标，之后为新目标。 */
  targetQty: string | null;
  /** 带符号差额（按步长取整），正数需加仓。 */
  deltaQty: string | null;
  deltaUsd: number | null;
  deltaPct: number | null;
  belowFloor: boolean;
  /** 调仓价落定前，按对冲标的当前价估算「若现在收盘」的调仓量。 */
  ifCloseNowQty: string | null;
  leg1PnlUsd: number | null;
  leg2PnlUsd: number | null;
  /** 按公开结算费率估算的累计资金费，正数为支出；读取不完整时为 null。 */
  fundingUsd: number | null;
  rebalanceRealizedUsd: number;
  autoAttempts: number;
}

export interface ExDivPlanView {
  eventId: string;
  eventName: string;
  leg1Symbol: string;
  leg2Symbol: string;
  leverage: number;
  phase: ExDivPlanPhase;
  /** 收盘后等价格落定的 2 分钟。 */
  settling: boolean;
  /** 下一次阶段切换的时刻，调仓后为 null。 */
  nextPhaseAt: number | null;
  anchorCloseUtcMs: number;
  rebalanceCloseUtcMs: number;
  cutoffUtcMs: number;
  anchor: ExDivPlanPrices | null;
  rebalance: ExDivPlanPrices | null;
  autoRebalance: boolean;
  /** 当前不能开仓的原因，可开仓时为 null。 */
  openBlock: string | null;
  market: {
    /** 对冲标的自基准收盘（调仓价落定前为锚定收盘，之后为调仓收盘）以来的涨跌（bp）。 */
    leg2ChangeBp: number | null;
    leg1TheoPrice: number | null;
    leg1Mid: number | null;
    /** 首腿合约价相对理论价的偏离（bp，负数为贴水）。 */
    leg1DiscountBp: number | null;
    /** 币安溢价指数：(标记价 − 指数价) ÷ 指数价（bp）。 */
    leg1PremiumBp: number | null;
  };
  crossCheck: { factor: number; leg2ChangeBp: number; deviationBp: number; exceeded: boolean; nearZero: boolean } | null;
  positions: ExDivPlanPositionView[];
  /** 估算口径：live / shadow 为已有持仓合计，reference 为按默认名义额的未开仓测算。 */
  estimateBasis: 'live' | 'shadow' | 'reference';
  estimateNotionalUsd: number;
  estimates: ExDivPlanEstimateRow[];
  notes: string[];
}

export interface ExDivStateView {
  now: number;
  settings: ExDivSettings;
  accounts: ExDivAccountsView;
  events: ExDivEventRowView[];
  positions: ExDivPosition[];
  recentJobs: ExDivJob[];
  /** 带单次调仓计划的事件的阶段、价格、持仓差额与收益预估。 */
  plans: ExDivPlanView[];
  /** 正在占用共享 Binance 账户的合约（含本模块活跃持仓与未决异常任务）。 */
  busySymbols: string[];
  /** 是否存在待人工核对的异常持仓/任务。 */
  attentionCount: number;
  lastRefreshAt: number | null;
  lastRefreshError: string | null;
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
