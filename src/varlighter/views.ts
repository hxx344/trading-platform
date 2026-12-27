// DEX 价差模块（原 Var/Lighter）各接口的应答结构（docs/varlighter.md 第 9 节、docs/dexspread.md 第 6 节）。只有类型，引擎按这些类型返回，
// 页面按这些类型读取；不引用 node 模块，前端类型检查可以直接导入。
export type OrderBenchVenue = 'entropy' | 'lighter' | 'rh';
import type { CurveCoverage, EquityPoint } from './account-curves.ts';
import type { AccountAsset, AccountFunding, AccountHistorySummary, AccountPnlPoint, AccountTrade, AccountVenue } from './accounts.ts';
import type { LighterAccountTierStatus } from './lighter-tier.ts';
import type { AdaptiveSnapshot, ArbConfig, ArbTelemetry } from './arb-adaptive.ts';
import type { ArbConfigBounds, ArbHistoryPoint, ArbHistorySummary, ArbSparkPoint } from './arb-history.ts';
import type { ArbGuardianView } from './margin-guardian.ts';
import type { BacktestResult } from './backtest.ts';
import type { ScalpLiveConfig, ScalpLivePairParams, ScalpPreset, ScalpPresetId, ScalpResult } from './scalp.ts';
import type { ScalpClosedTrade, ScalpLiveOrder, ScalpLivePosition, ScalpPairSummaryRow, ScalpSkipStats } from './scalp-live.ts';
import type { ScalpStatsView, ScalpTimedOrder } from './scalp-stats.ts';
import type { LatencyDist } from './latency-window.ts';
import type { ScalpTelemetryOrderSummary, StoredScalpOrderWithChain } from './scalp-telemetry.ts';
import type { ScalpProfitPoint, ScalpProfitReasonStat, ScalpProfitSummary } from './scalp-profit.ts';
import type { AssetKind, Combo, CustomPair, Identity, LegInfo, LiveVenue, Regime, Sample, SizeBucket, VarPriceSource, VenueId } from './model.ts';
import type { OrderPlan } from './plan.ts';
import type { RecordSettings, RecordStats, RecordVenue } from './recorder.ts';
export type { RecordSettings, RecordVenue };
import type { SignalRecord } from './tick-store.ts';
import type { BinanceScalpFeedLag } from './binance-scalp-feed.ts';
import type { EntropyExecStatus } from './entropy-exec.ts';
import type { LighterPrivateStatus } from './lighter-private.ts';
import type { LiveAlert, LiveBlock, LiveExecSettings, LivePosition, LiveSettings, LiveSkipStats, LiveState } from './live.ts';
import type { OrderSubmitTransport } from './orders.ts';
import type { LiveKeysView } from './livekeys.ts';
import type { RegimeStats } from './stats.ts';
import type { AutoParams, ClosedTrade, Direction, GlobalParams, Position, SymbolParams } from './strategy.ts';
import type {
  MakerAdaptiveSnapshot,
  MakerCandidateM2Ext,
  MakerConfig,
  MakerFunnelStats,
  MakerHedgeSlipDist,
  MakerMarkoutStats,
  MakerMode,
  MakerOrderRecord,
  MakerPairParams,
  MakerPosition,
  MakerTradeRecord,
  MakerViewM2Ext,
} from './maker-types.ts';
import type { DoubleMakerConfig, DoubleMakerPersistedState } from './double-maker.ts';

/**
 * symbols 与 confirmed 都按配对键「A场所:A代码|B场所:B代码」（乘数不是 1 时带「@乘数」）；combos 是自动配对的场所组合，
 * pairs 是手动配对（实盘准备页「配对管理」）。auto 是用自动配置的配对键（v0.93.0）：入场、出场、止损与最长持有按近期统计的推荐值，
 * symbols 里保存的这四项留作关掉自动配置后的值。放在 symbols 外面，旧版本读参数时会忽略它（回退后这些配对按保存的参数运行）。
 */
export type PairStrategyMode = 'off' | 'normal' | 'adaptive';
export interface PairModeResult {
  symbol: string;
  mode: PairStrategyMode;
  confirmed: boolean;
  liveSynced: boolean;
  settingsRevision: number;
  arbEnabled: boolean;
  arbPairs: string[];
  livePairs: string[];
}
export interface Settings { revision: number; global: GlobalParams; symbols: Record<string, SymbolParams>; confirmed: string[]; combos: Combo[]; pairs: CustomPair[]; auto: string[] }
/** 一个配对的自动配置：on 为是否在用；params 是当前的推荐值，算不出时为 null、reason 写原因；at 是所用统计的计算时刻，regime、samples 是所用统计的时段与样本数。 */
export interface AutoView { on: boolean; params: AutoParams | null; reason: string | null; at: number | null; regime: Regime | null; samples: number }
export interface SourceState { at: number | null; ok: number | null; error: string | null; count: number }
export interface PollStats { at: number; listings: number; fresh: number; unchanged: number; noQuote: number;
  /** 有 Var 腿的配对里，对手腿在 Var 报价时刻没有可用一档的条数。 */ noTop: number; written: number;
  /** 新样本里没取到判断时刻对手腿一档的条数，以及这一轮达到入场偏离却没开仓的次数（按原因）。 */ noLive: number; blocked: Record<string, number>;
  /** 这一轮的 Var token 询价：成功、失败的次数（没有可用 token 时都是 0）。 */ tokenOk: number; tokenFailed: number;
  /** 该询而没询的配对数：类别的写法没确认、失败后暂停中、这一轮中途 token 不可用或到了阶段时限（v0.82.0 起；没有可用 token 时为 0）。 */ tokenSkipped: number }
/** 两腿都是行情流的配对最近一轮采样：写入条数、到期却缺一档的条数、达到入场偏离却没开仓的次数。 */
export interface LiveStats { at: number; due: number; written: number; noTop: number; blocked: Record<string, number> }
/** 按行情流推送做的开平仓判断（服务启动以来）：判断次数、交给实盘开平仓的次数、最近一次成交的时刻，以及最近一次达到开仓条件却被挡住的配对与原因。 */
export interface PushStats { checks: number; trades: number; lastTradeAt: number | null; lastBlocked: { at: number; symbol: string; reason: string } | null;
  /** v0.121.0 起：对冲腿静默期满复判（启动以来）。scheduled 排了多少次，traded 复判后提交开仓，gone 入场信号已消失，blocked 被其他检查或再次被静默挡下。 */
  recheck?: { scheduled: number; traded: number; gone: number; blocked: number };
  /** v0.133.0 起：止损持续确认（启动以来，docs/dexspread.md 第 31 节）。pending 开始计时次数，confirmed 满时长后交给平仓，recovered 期间恢复而没平。 */
  stopConfirm?: { pending: number; confirmed: number; recovered: number } }
export type TokenStatus = 'missing' | 'expired' | 'ready' | 'rejected' | 'unavailable';
/** Var token 询价的状态：不含 token。`lagMs` 是最近一次成功询价收到时距 Var 报价时刻的毫秒数。 */
export interface TokenView { status: TokenStatus; statusName: string; expiresAt: number | null; error: string | null; okAt: number | null; lagMs: number | null }
export interface LighterStatus {
  connected: boolean; connectedAt: number | null; lastMessageAt: number | null; reconnects: number; lastError: string | null;
  markets: number; bytes: number; bytesSince: number | null;
}
/** 一条腿的盘口（行情流订阅）状态：key 是腿「场所:代码」，最近一次取到的时刻与当前不可用的原因。 */
export interface DepthStatus { key: string; marketId: number; at: number | null; error: string | null }
/** 一个行情流场所的采集状态；没有组合或手动配对用到时 enabled 为假、stream 为 null。 */
export interface VenueStatus { venue: LiveVenue; name: string; enabled: boolean; catalog: SourceState; stream: LighterStatus | null; depth: DepthStatus[]; pairs: number }
export interface BaselineView { median: number; sigma: number; samples: number; regime: Regime; fallback: boolean }
/** 页面上的一条腿：场所、代码与场所名。 */
export interface LegRef { venue: VenueId; symbol: string; name: string }
/** 自动配对的一个组合：是否开启、两个场所与当前配对数。 */
export interface ComboView { combo: Combo; name: string; enabled: boolean; pairs: number }

export interface PositionSummary {
  /** 实盘持仓编号与状态（v0.112.0 起；失联配对的平仓按编号发给实盘）。 */ id?: string; state?: LiveState;
  direction: Direction; openedAt: number; pnlBps: number | null;
  /** 开仓或估值使用估算价时为 true；缺估值返回 null，旧服务未提供该字段。 */
  estimated?: boolean | null;
  /** 同配对并行多切片时的切片数与合计名义额（多于 1 笔时给出）。 */
  clipCount?: number; openNotionalUsd?: number;
}
/**
 * 为什么没开仓（v0.114.0 起；只给已启用、当前没有实盘持仓的配对，其余为 null）：按引擎判断的顺序给出第一个挡住的原因，
 * 读数取最新样本（两腿都是行情流的启用配对每 5 秒一条，推送判断用的是更新的一档，两者可能差几秒）。
 */
export interface GateView {
  /** 现在不会开仓的原因；null 表示没有东西挡着（没到入场线就是在等信号）。 */
  blocker: string | null;
  /** blocker 要不要人去处理：false 是策略本来就会等的（时段、冷却、净利不足、信号消失、限额占满）或用户自己的设置（暂停、没开实盘、没勾选）；true 是不处理就一直开不了的（规格、手续费、凭据、余额、账户读数、实盘停止、当日亏损上限）。blocker 为 null 时为 false。 */
  attention: boolean;
  /** 允许的方向里较大的可成交偏离（基点）是否已到入场线；没有样本或基线时 deviation 为 null。 */
  reached: boolean; deviation: number | null;
  /** 已到入场线时这次开仓的预期净利（基点）；没到为 null。 */
  expectedNetBps: number | null;
  /** 服务启动以来最近一次到了入场线却没开成的时刻与原因（策略风控或实盘检查）。 */
  last: { at: number; reason: string } | null;
}
export interface StateRow {
  /** 配对键；symbol 是页面上的代码（同代码写一次，否则「A / B」，乘数不是 1 时带「×乘数」）。venue、venueName 是旧接口字段（B 腿）。 */
  key: string; a: LegRef; b: LegRef; ratio: number; custom: boolean; note: string; venue: VenueId; venueName: string;
  symbol: string; name: string; kind: AssetKind; kindName: string; identity: Identity; eligible: boolean; gapBps: number | null;
  regime: Regime; sampleAt: number | null;
  /** 中间价基差、卖 A / 买 A 的可成交价差与往返盘口成本（基点）。 */ mid: number | null; sellA: number | null; buyA: number | null; estimated: boolean | null; cost: number | null;
  /** 两腿往返手续费（基点，`2 * (aFeeBps + bFeeBps)`）与总往返成本（盘口成本 + 往返手续费，不含滑点）；任一腿手续费未知时为 null。 */
  feeCost?: number | null; totalCost?: number | null;
  baseline: BaselineView | null;
  /** 中间价偏离基线的 σ 倍数；rich / cheap 是两个方向可成交价差相对基线的偏离（基点）。 */ z: number | null; rich: number | null; cheap: number | null;
  samples24h: number; firstAt: number | null;
  /** 平仓后的冷却截止时刻，已过期为 null。 */ cooldownUntil: number | null;
  /** entryBps、exitBps 是生效的值（自动配置时为推荐值）。auto：在用自动配置；autoPending：在用但样本还不够算出推荐值（按保存的参数显示，不开仓）。 */
  enabled: boolean; entryBps: number; exitBps: number; auto: boolean; autoPending: boolean;
  /** 当前允许开仓的方向；旧版状态可从同一份应答的 settings.symbols 读取。 */
  directions?: readonly Direction[];
  position: PositionSummary | null;
  /** 两腿每小时资金费率（小数，多头付费为正）。 */ aFunding: number | null; bFunding: number | null;
  /** 两腿手续费（基点，手动值或目录费率）；取不到为 null（不开仓）。 */ aFeeBps: number | null; bFeeBps: number | null;
  /** v0.114.0 起；旧服务没有这个字段。 */ gate?: GateView | null;
  /** 已纳入自适应套利且模块启用时为 true（v0.142.0 起）。 */ arb?: boolean;
  /** 自适应模式下 Rich / Cheap 双方向入场偏离与当前是否就绪（v0.145.0 起）。 */
  entryBpsRich?: number | null; entryBpsCheap?: number | null; arbReady?: boolean;
  /** 基线还在后台预热（服务刚启动或刚改了基线窗口）：baseline 暂时为 null，不是样本不足。v0.114.0 起。 */ baselineWarming?: boolean;
}
export interface OrphanRow {
  key: string; a: LegRef | null; b: LegRef | null; venue: VenueId | null; venueName: string; symbol: string; reason: string; enabled: boolean; arb?: boolean; lastSampleAt: number | null;
  position: PositionSummary | null;
}
/**
 * 名单里一个币种在某个场所的录制方式：tick 逐笔一档；stats 约每秒一批的全市场行情（Lighter 盘口名额不够时）；
 * poll 每 60 秒轮询（Var）；idle 场所行情流没连；off 场所开关关着。
 */
export type RecordLegMode = 'tick' | 'stats' | 'poll' | 'idle' | 'off';
export interface RecordSymbolView { symbol: string; /** 上架了这个代码的场所；一个都没有时为空。 */ legs: { venue: VenueId; mode: RecordLegMode }[] }
export interface RecordingView extends RecordStats {
  /** 按币种录制的名单与各场所的录制方式（第 50 节）。旧版状态没有这一项。 */
  symbols?: RecordSymbolView[];
  /** 本服务是否具备录制库路径；未配置时无法开启录制。旧版状态没有这一项。 */
  available?: boolean;
  /** 持久化录制开关配置（总开关 + 按场所开关）。旧版状态没有这一项。 */
  settings?: RecordSettings;
  /** 各 DEX 场所当前正在跟踪的腿数。旧版状态没有这一项。 */
  venueLegs?: Record<VenueId, number>;
  /**
   * 写入端的保留期与容量保护阈值。旧版状态没有这一项。retentionDays 是已保存的保留天数（v0.200.0 起可在页面设置），
   * 写入端实际按哪个值清理看 storage.retentionMs；minRetentionDays / maxRetentionDays 是可设的上下界，v0.200.0 起。
   */
  policy?: { retentionDays: number; maxBytes: number; minFreeBytes: number; maintenanceMs?: number; minRetentionDays?: number; maxRetentionDays?: number };
}
/**
 * 把保留期从 fromDays 改到 toDays 前的只读预览（docs/dexspread.md 第 30.9 节）。缩短时 confirm 原样带回保存请求，
 * 服务端核对当时的保留期与目标仍是预览时的值才保存。
 */
export interface RecordRetentionPreview {
  fromDays: number; toDays: number; shortens: boolean;
  /** 预览时刻与新保留期的截止时刻：早于 cutoffAt 的逐笔、信号与参考腿映射会在下一次维护时删除。 */
  at: number; cutoffAt: number;
  /** 会删除的时间段：库里早于 cutoffAt 的最早一行到 cutoffAt；没有要删的为 null。 */
  range: { from: number; to: number } | null;
  /** 录制库还没建出来时为 false，这时下面的计数都是 0。 */
  database: boolean;
  legs: { total: number; affected: number };
  /** capped 为真表示数到上限就停了，实际至少这么多行。 */
  ticks: { rows: number; capped: boolean };
  signals: { rows: number; capped: boolean };
  /** 录制库此刻的在用字节（最近一次维护读数）；能释放多少不估算。 */
  bytes: number | null;
  confirm: { from: number; to: number } | null;
}
export interface StateView {
  now: number; startedAt: number;
  sources: {
    /** Var 没有组合或手动配对用到时 enabled 为假。 */
    var: SourceState & { enabled: boolean; poll: PollStats | null; quoteAgeMedianMs: number | null; /** 引擎没有接询价器时为 null。 */ token: TokenView | null };
    venues: VenueStatus[]; live: LiveStats | null; /** v0.94.0 起。 */ push?: PushStats; /** 逐笔一档录制的状态（v0.127.0 起，docs/dexspread.md 第 30 节）。 */ record?: RecordingView; combos: ComboView[];
  };
  firstSampleAt: number | null;
  rows: StateRow[];
  /** 已启用或有持仓、但不在当前配对里的键。 */
  orphans: OrphanRow[];
  settings: Settings;
  /** v0.112.0 起取代模拟盘汇总：实盘开关、在途与持有中的实盘持仓（含开仓中、平仓中）、今天已平的实盘净盈亏。 */
  trading: { on: boolean; /** 实盘准备页勾选的配对。 */ pairs: string[]; open: number; openNotionalUsd: number; todayNetUsd: number };
  regimeNames: Record<Regime, string>;
  venueNames: Record<VenueId, string>;
}

export interface SymbolPoint { gapBefore?: true; t: number; mid: number; sellA: number | null; buyA: number | null; median: number | null; sigma: number | null; regime: Regime; estimated: boolean }
export interface PositionMark { netUsd: number; pnlBps: number; at: number; estimated: boolean; varSource?: VarPriceSource }
export interface SymbolView {
  key: string; a: LegInfo & { name: string }; b: LegInfo & { name: string }; ratio: number; custom: boolean; note: string; venue: VenueId; venueName: string;
  symbol: string; name: string; kind: AssetKind; kindName: string; identity: Identity; eligible: boolean; gapBps: number | null;
  regimes: Regime[]; hours: number; from: number; to: number; bucket: SizeBucket;
  points: SymbolPoint[]; samples: number;
  stats: (RegimeStats & { suggestedEntryBps: number | null })[];
  /** params 是保存的参数，effective 是生效的（自动配置时入场、出场、止损、最长持有换成推荐值）；统计、走势的入场带与下单预演按 effective。 */
  params: SymbolParams; effective: SymbolParams; auto: AutoView; global: GlobalParams; latest: Sample | null; plans: OrderPlan[];
  /** 两腿手续费（基点）；取不到为 null。 */ fees: { a: number | null; b: number | null };
  /** 详情页关联的 Binance 美股永续 ↔ Entropy 单边剥头皮回测配对键（有对应 Binance 合约时提供）。 */
  scalpBacktestKey?: string | null;
  /** 关联剥头皮配对按当前返佣口径折算的单边净费率（bps，返佣超 100% 时为负值；旧服务未提供时前端回退 fees）。 */
  scalpFeeBps?: number | null;
  /** 这个配对未结束的实盘持仓，按策略口径（入场为两腿实际成交均价）；mark 只在持有中时估。 */
  position: (Position & { state: LiveState; mark: PositionMark | null }) | null;
  /** 这个时段内这个配对已结束的实盘成交（两腿都开过、都平掉过的），按平仓时刻升序。 */
  trades: LiveTradeView[];
}
/** 详情页的一笔实盘成交：字段同回测成交，平仓原因可能是实盘自己的（not_filled 等不会出现，single_leg、dismissed 可能）。 */
export type LiveTradeView = Omit<ClosedTrade, 'reason'> & { reason: string };

export type BacktestView = BacktestResult & { truncated: boolean };
/** 剥头皮回测的应答（docs/dexspread.md 第 35 节）：trades 只带最近 SCALP_TRADES_SHOWN 笔，truncated 表示更早的没带；汇总按全部成交。 */
export type ScalpView = ScalpResult & { mode: 'scalp'; truncated: boolean };

export interface StoredEventView { id: number; at: number; kind: string; symbol: string | null; message: string }

/** 原始样本的一页（docs/mcp.md 第 8.3 节）：rows 每行按 columns 的顺序；next 为本页最后一条的时刻，读完为 null。format 是样本格式版本（v0.88.0 起为 2）。 */
export interface SamplesView { symbol: string; format: number; columns: (keyof Sample)[]; rows: unknown[][]; next: number | null; firstAt: number | null; retentionDays: number }
/** 一条腿的逐笔一档的一页（docs/dexspread.md 第 30 节）：rows 每行按 columns 返回（通常为 [t, bid, ask]，Binance 腿或含挂单量的腿为 [t, bid, ask, bidQty, askQty]，本页有带交易所时间的行时再加一列 src，见第 63 节），买卖价为 null 是断点；next 是续读游标（原样传回 after），读完为 null。 */
export type TickViewColumns = ['t', 'bid', 'ask'] | ['t', 'bid', 'ask', 'bidQty', 'askQty'] | ['t', 'bid', 'ask', 'bidQty', 'askQty', 'src'];
export type TickViewRow = [number, number | null, number | null] | [number, number | null, number | null, number | null, number | null]
  | [number, number | null, number | null, number | null, number | null, number | null];
export interface TicksView { leg: string; columns: TickViewColumns; rows: TickViewRow[]; next: number | null; firstAt: number | null; lastAt: number | null; retentionDays: number }
/** 到线信号的一页（第 30 节）：next 是本页最后一条的 id，读完为 null。 */
export interface SignalsView { symbol: string | null; rows: SignalRecord[]; next: number | null; retentionDays: number }
/** 实盘页（docs/dexspread.md 第 13 节）：设置、凭据是否已录入（不含任何凭据内容）、持仓、成交与事件。 */
export interface LiveCandidate { key: string; symbol: string; a: LegRef; b: LegRef; /** 总览里是否启用了这个配对（实盘还要求启用）。 */ enabled: boolean; /** 已纳入自适应套利且模块启用时为 true（v0.142.0 起）。 */ arb?: boolean }
/** 一笔未结束的实盘持仓按最新样本的估值与它的平仓线（v0.114.0 起）。 */
export interface LivePositionMark {
  /** 估值所用样本的时刻；没有样本为 null。 */ at: number | null;
  /** 按可成交价现在平掉的收益：相对入场的基点（不含滑点与手续费）与净额（美元，已扣开平双边手续费，不含模拟滑点）；不在持有中或缺可成交价为 null。 */
  pnlBps: number | null; netUsd: number | null; estimated: boolean | null;
  /** 开仓信号里的入场价差与按两腿实际成交均价算的入场价差（基点）；旧记录没有信号读数、两腿没都成交时分别为 null。 */
  signalSpread: number | null; entrySpread: number | null;
  /** 开仓时的基线、现在的基线（基点），以及中间价还偏离现在的基线多少（降到 exitBps 及以下回归平仓）；没有为 null。 */
  entryBaseline: number | null; baseline: number | null; deviation: number | null;
  /** 这笔仓的平仓规则：当前有效出场偏离（含自适应演化与持有时间衰减）、开仓时记录的基础出场偏离（可选）、止损（基点）、最长持有（分钟）。 */
  exitBps: number; baseExitBps?: number; stopBps: number; maxHoldMinutes: number;
  /** l2_band 纯双轨常规持仓标记（不触发中轴回归/止损/超时，仅由对侧轨道减仓/翻仓）。 */
  dualRail?: boolean;
}
/** 有成交的已结束实盘持仓的分组汇总的一行：key 是配对键、UTC 日期（YYYY-MM-DD）或平仓原因。 */
export interface LiveBreakdownRow { key: string; trades: number; wins: number; netUsd: number }
/** 已结束实盘持仓的结果计数：有成交的、第一腿没成交的（not_filled）、其余没有成交就结束的；singleLeg 是有成交里单腿的笔数。 */
export interface LiveOutcomeCounts {
  traded: number; notFilled: number; other: number; singleLeg: number;
  /** notFilled 里没发出第一腿就放弃的笔数（意图过期、发单前的报价或实时价差复核没过）；其余是第一腿发出去却没成交。 */
  unsent?: number;
}
/** 北京时间当日全部已平仓记录的净额（不受最近列表条数限制）。complete 为 false 时 netUsd 为 null，note 说明缺什么。 */
export interface DailyNetView { dayStartMs: number; netUsd: number | null; complete: boolean; note: string | null }
export interface LiveView {
  now: number; settings: LiveSettings; exec: LiveExecSettings; halt: string | null; haltSeq?: number; paused: Record<string, string>;
  /** v0.119.0 起：内存中的开仓自动暂停（旧服务没有）。 */
  brakes?: Record<string, { reason: string; until: number }>;
  lastSkip: { at: number; symbol: string; reason: string } | null;
  skipStats: LiveSkipStats;
  privateStreams: Partial<Record<'lighter' | 'rh', LighterPrivateStatus>>;
  entropyExec?: EntropyExecStatus | null;
  /** trades 是最近 50 笔已结束的持仓（含第一腿没成交、什么都没发生的）；totals 只算有成交的。 */
  positions: LivePosition[]; trades: LivePosition[]; todayNetUsd: number; totals: { trades: number; netUsd: number; wins: number };
  /** 平台亏损熔断用的北京时间当日净额；todayNetUsd 仍按 UTC 日。 */
  dailyLoss: DailyNetView;
  /** 以下 v0.114.0 起，旧服务没有：未结束持仓的估值与平仓线（按持仓编号）。 */
  marks?: Record<string, LivePositionMark>;
  /** trades 里排不下的、更早的有成交持仓（新的在前）：与 trades 里有成交的合起来是最近 50 笔有成交的，没成交的再多也挤不掉它们。 */
  tradedMore?: LivePosition[];
  /** 已结束持仓的结果计数：今天（UTC）与全部。 */
  outcomes?: { today: LiveOutcomeCounts; total: LiveOutcomeCounts };
  /** 有成交的已结束持仓按配对（净额绝对值大的在前，最多 50 个）、按 UTC 日（最近 14 天，新的在前）、按平仓原因的汇总。 */
  breakdown?: { byPair: LiveBreakdownRow[]; byDay: LiveBreakdownRow[]; byReason: LiveBreakdownRow[] };
  keys: LiveKeysView; keysProblem: string | null; signerProblem: string | null; venueNames: Record<VenueId, string>;
  candidates: LiveCandidate[]; events: StoredEventView[];
}
export interface ReadinessItem { key: string; status: 'ok' | 'warn' | 'todo'; label: string; detail: string }
/** 手动配对用的目录：各场所在交易的代码与标记价（场所没有在采集、目录未取到时为空）。 */
export interface CatalogEntry { symbol: string; mark: number | null }
export interface ReadinessView { now: number; items: ReadinessItem[]; ready: boolean; markets: Record<VenueId, CatalogEntry[]> }

/** 账户资产页签（docs/dexspread.md 第 14 节）：交易所实时资产、持仓、成交记录、资金费与盈亏汇总（不含账户标识与私钥）。 */
export interface VenuePositionView {
  venue: AccountVenue;
  venueName: string;
  collateralAsset: string;
  symbol: string;
  size: number;
  side: 'long' | 'short';
  valueUsd: number;
  entryPrice: number | null;
  markPrice: number | null;
  markEstimated: boolean;
  unrealizedPnl: number | null;
  unrealizedPnlPct: number | null;
  realizedPnl: number | null;
  liquidationPrice: number | null;
  leverage: number | null;
  marginMode: 'cross' | 'isolated' | null;
}

export interface VenueAccountView {
  venue: AccountVenue;
  name: string;
  collateralAsset: string;
  configured: boolean;
  hasTradingKey: boolean;
  accountMode?: string | null;
  /** Hyperliquid 同址或 unifiedAccount 下与另一场所（Entropy / XYZ）共用账户池时标出主场所，页面提示且总计不重复计入。 */
  sharedMarginWith?: 'entropy' | 'xyz' | null;
  at: number | null;
  stale: boolean;
  error: string | null;
  equity: number | null;
  collateral: number | null;
  available: number | null;
  marginUsed: number | null;
  unrealizedPnl: number | null;
  positionRealizedPnl: number | null;
  positionsCount: number;
  assets: AccountAsset[];
  historyAt: number | null;
  historyStale: boolean;
  authRequired: boolean;
  tradesError: string | null;
  fundingError: string | null;
  pnlError: string | null;
  tradesTruncated: boolean;
  fundingTruncated: boolean;
  summary: AccountHistorySummary;
  equityCurve: EquityPoint[];
  equityCoverage?: CurveCoverage;
  pnlCurve: AccountPnlPoint[];
  /** Lighter / RH 账户档位、litLease 租借状态与 LIT 现货付息缓冲只读摘要（第 95 节）。 */
  lighterTier?: LighterAccountTierStatus | null;
  /** Lighter / RH 同一 L1 钱包配置的 standard 子号分片数（1..4）。 */
  lighterShardCount?: number | null;
}

export interface AccountsTotalsView {
  configured: number;
  fresh: number;
  staleVenues: AccountVenue[];
  errorVenues: AccountVenue[];
  complete: boolean;
  equityUsd: number | null;
  collateralUsd: number | null;
  availableUsd: number | null;
  marginUsedUsd: number | null;
  unrealizedPnlUsd: number | null;
  positionsCount: number;
  positionsNotionalUsd: number;
  tradeCount30d: number;
  volumeUsd30d: number;
  feeUsd30d: number | null;
  realizedPnlUsd30d: number | null;
  realizedVenues: AccountVenue[];
  fundingUsd30d: number | null;
  fundingVenues: AccountVenue[];
  liveTrades: number;
  liveNetUsd: number;
  liveTodayNetUsd: number;
  liveWins: number;
  liveOpenCount: number;
}

export interface AccountsView {
  now: number;
  windowDays: number;
  refreshing: boolean;
  cooldownMs: number;
  keysProblem: string | null;
  signerProblem: string | null;
  totals: AccountsTotalsView;
  venues: VenueAccountView[];
  positions: VenuePositionView[];
  trades: AccountTrade[];
  funding: AccountFunding[];
  equityCurve: EquityPoint[];
  equityCoverage?: CurveCoverage;
  equityComplete: boolean;
  liveTrades: LivePosition[];
  venueNames: Record<VenueId, string>;
}

export interface AccountsRefreshResult {
  triggered: boolean;
  cooldownMs: number;
  refreshing: boolean;
}

export type EntropyCostAccountFilter = 'all' | 'entropy' | 'entropy_scalp';

/** Entropy 真实成交对账明细（不含主账户地址明文）。 */
export interface EntropyFillView {
  tid: number; oid: number; cloid: string | null; time: number; coin: string; side: 'B' | 'A'; dir: string | null; crossed: boolean;
  px: number; sz: number; notionalUsd: number; feeUsd: number; feeToken: string; builderFeeUsd: number; closedPnl: number | null;
  account?: 'entropy' | 'entropy_scalp';
  livePositionId: string | null; livePurpose: string | null;
  assumedFeeBps: number | null; catalogFeeBps: number | null; deployerFeeScale: number | null; growthMode: string | null;
  hypePriceUsd: number | null;
}
/** Entropy 主账户 Hyperliquid 费率快照与当前估算假设。 */
export interface EntropyFeeSnapshotView {
  at: number; userCrossRate: number | null; userAddRate: number | null; referralDiscount: number | null; stakingDiscount: number | null;
  hypePriceUsd: number | null; assumedFeeBps: number | null;
}
/** 指定时间窗内的 Entropy 实扣费用与假设成本汇总。 */
export interface EntropyCostSummary {
  fills: number; takerFills: number; makerFills: number; platformFills: number; externalFills: number;
  notionalUsd: number; usdcNotionalUsd: number; usdcFeeUsd: number; builderFeeUsd: number; nonUsdcFeeCount: number;
  actualFeeBps: number | null; actualRoundTripBps: number | null;
  assumedFeeUsd: number; rebateGapUsd: number;
  /** 按当前返佣口径（T3 自返 80% + 推荐人 T4 全返 50% = 130%）估算的预期总返佣（仅统计正向 USDC 扣费）。 */
  expectedTier3RebateUsd?: number;
  /** 预期本人 T3 自返佣部分（80%，美元）。 */
  expectedSelfRebateUsd?: number;
  /** 预期推荐人 T4 全返部分（50%，美元）。 */
  expectedReferrerRebateUsd?: number;
  /** 扣减预期总返佣后的 USDC 净手续费（美元；返佣超 100% 时为负值，代表净返佣收入）。 */
  expectedTier3NetFeeUsd?: number;
  /** 扣减预期总返佣后的单边净费率（bps，按 USDC 计费成交额加权；返佣超 100% 时为负值）。 */
  expectedTier3NetFeeBps?: number | null;
  weightedHypePriceUsd: number | null; hypeCoveredNotionalRatio: number | null;
}
export interface EntropyCostAccountSummary {
  configured: boolean;
  estimatedExchangeFeeBps: number | null;
  tier3NetFeeBps?: number | null;
  tier3RoundTripBps?: number | null;
  snapshot: EntropyFeeSnapshotView | null;
  sync: { lastSyncAt: number | null; lastOkAt: number | null; incomplete: boolean; error: string | null };
  summary: EntropyCostSummary;
}
export interface EntropyCostView {
  now: number; configured: boolean; from: number; to: number;
  account?: EntropyCostAccountFilter;
  accounts?: { entropy: boolean; entropy_scalp: boolean };
  assumedFeeBps: number | null; assumedRoundTripBps: number | null; catalogFeeBps: number | null; estimatedExchangeFeeBps: number | null;
  /** 合计预期返佣比例（1.30 = T3 自返 0.80 + 推荐人 T4 全返 0.50）。 */
  tier3RebateRate?: number;
  /** 本人 T3 自返佣比例（0.80 = 160% × 50%）。 */
  selfRebateRate?: number;
  /** 推荐人 T4 全返比例（0.50 = 100% × 50%）。 */
  referrerRebateRate?: number;
  tier3NetFeeBps?: number | null;
  tier3RoundTripBps?: number | null;
  snapshot: EntropyFeeSnapshotView | null;
  sync: { lastSyncAt: number | null; lastOkAt: number | null; incomplete: boolean; error: string | null };
  summary: EntropyCostSummary;
  fills: EntropyFillView[];
  byAccount?: Partial<Record<'entropy' | 'entropy_scalp', EntropyCostAccountSummary>>;
}

// ---- Binance & 多参考源领先测速（#/varlighter/lead） ----
export type LeadRefSource =
  | 'binance_perp'
  | 'binance_spot'
  | 'binance_equity'
  | 'hl_xyz'
  | 'coinbase_spot'
  | 'okx_perp'
  | 'bybit_perp';
export type LeadVenue = 'lighter' | 'rh' | 'entropy';
export type LeadSource = LeadRefSource | LeadVenue;
export type LeadFollowStatus = 'followed' | 'unfollowed' | 'pending' | 'disconnected' | 'no_data' | 'cancelled';
export type LeadAssetCategory = 'us_equity' | 'crypto' | 'tradfi' | 'other';

export interface LeadWatcherConfig {
  symbol: string;
  leads: Partial<Record<LeadRefSource, string>>;
  targets: Partial<Record<LeadVenue, string>>;
  thresholdBps: number;
  impulseWindowMs: number;
  followRatio: number;
  maxWaitMs: number;
  cooldownMs: number;
}

export interface LeadRefCatalogEntry {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  contractType?: string;
  underlyingType?: string;
  underlyingSubType?: string[];
}

export interface LeadSourceCatalogStatus {
  ok: number | null;
  count: number;
  error: string | null;
}

export interface LeadCatalogStatusView {
  loading: boolean;
  at: number | null;
  sources: Record<LeadRefSource, LeadSourceCatalogStatus>;
  contracts: Record<LeadRefSource, LeadRefCatalogEntry[]>;
}

export interface LeadCatalogEntry {
  symbol: string;
  mark: number | null;
}

export interface LeadCandidateView {
  symbol: string;
  kind: LeadAssetCategory;
  leads: Partial<Record<LeadRefSource, string>>;
  targets: Partial<Record<LeadVenue, string>>;
  leadCount: number;
  targetCount: number;
}

export interface LeadStreamView {
  source: LeadSource;
  name: string;
  symbol: string;
  connected: boolean;
  lastError: string | null;
  reconnects: number;
  ticks: number;
  ticksPerSec: number;
  bid: number | null;
  ask: number | null;
  mid: number | null;
  spreadBps: number | null;
  lastTickAt: number | null;
  exchangeLagMs: number | null;
  basisBps: number | null;
}

export interface LeadXcorrPoint {
  lagMs: number;
  corr: number;
  samples: number;
}

export interface LeadXcorrView {
  peakLagMs: number;
  peakCorr: number;
  zeroCorr: number | null;
  samples: number;
  points: LeadXcorrPoint[];
}

export interface LeadVenueStatsView {
  venue: LeadVenue;
  name: string;
  symbol: string;
  followed: number;
  unfollowed: number;
  disconnected: number;
  noData: number;
  cancelled: number;
  pending: number;
  followRate: number | null;
  bnLeadCount: number;
  dexLeadCount: number;
  tieCount: number;
  bnLeadRate: number | null;
  medianMs: number | null;
  meanMs: number | null;
  p25Ms: number | null;
  p75Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  minMs: number | null;
  maxMs: number | null;
  xcorr: LeadXcorrView | null;
  xcorrReason: string | null;
}

export interface LeadEventVenueView {
  status: LeadFollowStatus;
  lagMs: number | null;
  maxMoveBps: number | null;
}

export interface LeadEventView {
  id: number;
  leadSource: LeadRefSource;
  leadName: string;
  at: number;
  direction: 'up' | 'down';
  baseMid: number;
  triggerMid: number;
  moveBps: number;
  venues: Partial<Record<LeadVenue, LeadEventVenueView>>;
}

export interface LeadSeriesPoint {
  t: number;
  values: Partial<Record<LeadSource, number | null>>;
}

export interface LeadWatcherRecentRow {
  leadSource: LeadRefSource;
  name: string;
  symbol: string;
  events: number;
  venues: Partial<Record<LeadVenue, {
    followed: number;
    unfollowed: number;
    followRate: number | null;
    medianMs: number | null;
    bnLeadRate: number | null;
  }>>;
}

export interface LeadWatcherView {
  symbol: string;
  config: LeadWatcherConfig;
  enabled: boolean;
  status: 'running' | 'waiting_catalog' | 'paused';
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  runId: number | null;
  recentWindowSec: number;
  recentEventCount: number;
  streams: LeadStreamView[];
  recentSummary: LeadWatcherRecentRow[];
}

export interface LeadStoredSymbolSummary {
  symbol: string;
  events: number;
  gridPoints: number;
  firstAt: number | null;
  lastAt: number | null;
  leads: LeadRefSource[];
  targets: LeadVenue[];
}

export interface LeadStorageView {
  file: string;
  retentionDays: number;
  error: string | null;
  dbBytes: number | null;
  totalEvents: number;
  totalGridPoints: number;
  symbols: LeadStoredSymbolSummary[];
}

export interface LeadLeaderboardVenueCell {
  followed: number;
  unfollowed: number;
  followRate: number | null;
  medianMs: number | null;
  peakLagMs: number | null;
  peakCorr: number | null;
}

export interface LeadLeaderboardRow {
  leadSource: LeadRefSource;
  name: string;
  symbol: string;
  events: number;
  overallMedianMs: number | null;
  vsBinancePerpMs: number | null;
  vsBinancePerpCorr: number | null;
  venues: Partial<Record<LeadVenue, LeadLeaderboardVenueCell>>;
}

export interface LeadTimeBucketVenueCell {
  followed: number;
  unfollowed: number;
  followRate: number | null;
  medianMs: number | null;
}

export interface LeadTimeBucketView {
  at: number;
  events: number;
  venues: Partial<Record<LeadVenue, LeadTimeBucketVenueCell>>;
}

export interface LeadAnalyzeView {
  symbol: string;
  activeLead: LeadRefSource;
  availableLeads: LeadRefSource[];
  from: number;
  to: number;
  xcorrFrom: number;
  xcorrTo: number;
  /** 排名和分桶使用的所有来源合计。截断后不再扫描整窗计数。 */
  eventTruncated: boolean;
  eventRange: {
    retained: number;
    omitted: number | null;
    firstAt: number | null;
    lastAt: number | null;
    partialFirstMs: boolean;
  };
  xcorrTruncated: boolean;
  gridTruncated: boolean;
  bucketMs: number;
  computedMs: number;
  eventCount: number;
  dataRange: { firstAt: number | null; lastAt: number | null };
  leaderboard: LeadLeaderboardRow[];
  venues: LeadVenueStatsView[];
  buckets: LeadTimeBucketView[];
  events: LeadEventView[];
  series: LeadSeriesPoint[];
}

export interface LeadView {
  now: number;
  maxWatchers: number;
  retentionDays: number;
  catalogVersion?: number;
  catalog: LeadCatalogStatusView;
  dexCatalogs: Record<LeadVenue, LeadCatalogEntry[]>;
  candidates: LeadCandidateView[];
  storage: LeadStorageView;
  watchers: LeadWatcherView[];
}

// ---- 下单测速（#/varlighter/order-bench） ----
export type OrderBenchMethod = 'far_ioc' | 'far_alo_cancel';
export type OrderBenchClassification = 'ok' | 'rejected' | 'filled' | 'unknown';
export type OrderBenchRunStatus = 'running' | 'completed' | 'stopped' | 'aborted';

export interface OrderBenchProbeView {
  seq: number;
  sentAt: number;
  clientId: number;
  cloid: string | null;
  bid: number;
  ask: number;
  limit: number;
  qty: number;
  notionalUsd: number;
  prepMs: number | null;
  httpMs: number | null;
  totalMs: number;
  confirmSource: 'ws' | 'rest' | 'sync' | null;
  submitTransport?: OrderSubmitTransport | null;
  classification: OrderBenchClassification;
  status: string;
  /** 以下字段仅 far_alo_cancel（Entropy 远价 ALO 挂撤）模式填充。 */
  oid?: number | null;
  placeSendAt?: number | null;
  placeAckAt?: number | null;
  placePrepMs?: number | null;
  placeAckMs?: number | null;
  cancelSendAt?: number | null;
  cancelAckAt?: number | null;
  cancelPrepMs?: number | null;
  cancelAckMs?: number | null;
  cancelAttempts?: number | null;
  placeChainAt?: number | null;
  cancelChainAt?: number | null;
  placeSendToChainMs?: number | null;
  placeChainToAckMs?: number | null;
  cancelSendToChainMs?: number | null;
  cancelChainToAckMs?: number | null;
  chainStatus?: string | null;
}

export interface OrderBenchLatencyStatsView {
  n: number;
  min: number;
  p50: number;
  p90: number;
  max: number;
  mean: number;
}

export interface OrderBenchMakerCalibrationView {
  sampleCount: number;
  chainSampleCount: number;
  clockSkewSuspected: boolean;
  simPlaceLatencyMs: number | null;
  simCancelLatencyMs: number | null;
  simFillNotifyMs: number | null;
  /** 对冲腿不在此模式测量，需参考 Lighter/RH 远价 IOC 确认 P50。 */
  simHedgeLatencyMs: null;
  note: string;
}

export interface OrderBenchSummaryView {
  attempted: number;
  okCount: number;
  rejectedCount: number;
  filledCount: number;
  unknownCount: number;
  prepMs: OrderBenchLatencyStatsView | null;
  httpMs: OrderBenchLatencyStatsView | null;
  totalMs: OrderBenchLatencyStatsView | null;
  coldTotalMs: number | null;
  warmMedianTotalMs: number | null;
  warmMedianHttpMs: number | null;
  confirmSources: { sync: number; ws: number; rest: number };
  submitTransports?: { ws: number; http: number };
  /** 以下字段仅 far_alo_cancel 模式汇总填充。 */
  placePrepMs?: OrderBenchLatencyStatsView | null;
  placeAckMs?: OrderBenchLatencyStatsView | null;
  cancelPrepMs?: OrderBenchLatencyStatsView | null;
  cancelAckMs?: OrderBenchLatencyStatsView | null;
  placeSendToChainMs?: OrderBenchLatencyStatsView | null;
  placeChainToAckMs?: OrderBenchLatencyStatsView | null;
  cancelSendToChainMs?: OrderBenchLatencyStatsView | null;
  cancelChainToAckMs?: OrderBenchLatencyStatsView | null;
  chainCoverage?: { covered: number; total: number } | null;
  makerCalibration?: OrderBenchMakerCalibrationView | null;
}

export interface OrderBenchRunView {
  id: string;
  venue: OrderBenchVenue;
  venueName: string;
  symbol: string;
  method: OrderBenchMethod;
  /** 仅 far_alo_cancel 模式：挂入簿后撤单前的驻留毫秒数。 */
  cancelDelayMs?: number | null;
  count: number;
  intervalMs: number;
  offsetBps: number;
  note: string;
  status: OrderBenchRunStatus;
  startedAt: number;
  finishedAt: number | null;
  infoRttMs: number | null;
  /** 第 1 笔探针发出前的启动准备总耗时（并发公共基线、账户模式探测与连接器预热，毫秒）。旧记录无此字段。 */
  setupMs?: number | null;
  accountMode: string | null;
  accountModeLabel: string | null;
  privateWsSubscribed: boolean | null;
  entropyWsReady?: boolean | null;
  unexpectedFill: boolean;
  unknownOutcome: boolean;
  error: string | null;
  summary: OrderBenchSummaryView;
  probes: OrderBenchProbeView[];
}

export interface OrderBenchReceiptView {
  requestId: string;
  runId: string;
  acceptedAt: number;
  /** Null when the acceptance is known but the run result is unavailable. */
  status: OrderBenchRunStatus | null;
}

export interface OrderBenchStartView extends OrderBenchView {
  receipt?: OrderBenchReceiptView;
}

export interface OrderBenchMarketOption {
  symbol: string;
  id: number;
  sizeDecimals: number;
  priceDecimals: number;
  minBase: number;
  minQuote: number;
  bid: number | null;
  ask: number | null;
  quoteAgeMs: number | null;
}

export interface OrderBenchVenueView {
  venue: OrderBenchVenue;
  name: string;
  hasKey: boolean;
  venueProblem: string | null;
  accountMode: string | null;
  accountModeLabel: string | null;
  privateWsSubscribed: boolean | null;
  entropyWsReady?: boolean | null;
  markets: OrderBenchMarketOption[];
}

export interface OrderBenchPendingView {
  clientId: number; venue: OrderBenchVenue; symbol: string; accountHash: string | null;
  marketId: number | null; coin: string | null; sentAt: number; qty: number; limit: number;
  status: 'pending' | 'unknown' | 'filled'; filledQty: number | null;
}
/** 首次从旧测速历史迁移时，缺少逐笔记录的自编号区间。末端为空表示旧高水位也无法读取。 */
export interface OrderBenchLegacyView {
  firstClientId: number; lastClientId: number | null; knownHighWater: number;
}
export interface OrderBenchView {
  now: number;
  maxCount: number;
  maxNotionalUsd: number;
  historyLimit: number;
  keysProblem: string | null;
  venues: OrderBenchVenueView[];
  active: OrderBenchRunView | null;
  history: OrderBenchRunView[];
  pending: OrderBenchPendingView[];
  /** 无法核验测速历史或未决账本时，空列表也不能证明停机。 */
  ledgerUnavailable?: true;
  legacy?: OrderBenchLegacyView;
}

// ---- 自适应套利（#/varlighter/arb，docs/dexspread.md 第 37 节） ----
export type { ArbConfigBounds, ArbHistoryPoint, ArbHistorySummary, ArbSparkPoint } from './arb-history.ts';
export type { ArbGuardianView, GuardianEvent, GuardianEventKind, GuardianVenueStatus, GuardianVenueView } from './margin-guardian.ts';

export interface ArbHistoryView {
  symbol: string;
  name: string;
  now: number;
  hours: number;
  from: number;
  to: number;
  refreshSec: number;
  evalStepMs: number;
  openMode: ArbConfig['openMode'];
  windowHours: number;
  sampleCount: number;
  telemetryTrades24h: number;
  note: string;
  current: AdaptiveSnapshot;
  configBounds: ArbConfigBounds;
  summary: ArbHistorySummary;
  points: ArbHistoryPoint[];
}

export interface ArbCandidateView {
  key: string;
  symbol: string;
  name: string;
  a: LegRef & { growthMode: 'enabled' | 'disabled' | null; minQuote: number };
  b: LegRef & { growthMode: 'enabled' | 'disabled' | null; minQuote: number };
  ratio: number;
  kind: AssetKind;
  kindName: string;
  identity: Identity;
  eligible: boolean;
  strategyEnabled: boolean;
  liveSelected: boolean;
  arbSelected: boolean;
  regime: Regime;
  sampleAt: number | null;
  midBps: number | null;
  sellABps: number | null;
  buyABps: number | null;
  richDeviation: number | null;
  cheapDeviation: number | null;
  bookCostBps: number | null;
  feeRoundTripBps: number | null;
  aFundingHourly: number | null;
  bFundingHourly: number | null;
  baseline: BaselineView | null;
  adaptive: AdaptiveSnapshot | null;
  spark?: ArbSparkPoint[];
  telemetry: ArbTelemetry;
  openClips: number;
  openNotionalUsd: number;
  openDirection: Direction | null;
  netNotionalUsd?: number;
  invAddBps?: number;
  gate: GateView | null;
}

export interface ArbSummaryView {
  selectedPairs: number;
  readyPairs: number;
  openPositions: number;
  openNotionalUsd: number;
  todayNetUsd: number;
  totalNetUsd: number;
  trades: number;
  wins: number;
  fillRate: number | null;
  singleLegRate: number | null;
  ewmaSlippageBps: number | null;
}

export interface ArbLiveExecSummary {
  firstLeg: 'a' | 'entropy';
  openLegASlippageBps: number;
  confirmMs: number;
  hedgeQuietMs: number;
  autoSizeByBalance: boolean;
}

export interface ArbView {
  now: number;
  settingsRevision?: number;
  config: ArbConfig;
  liveOn: boolean;
  liveHalt: string | null;
  livePerTradeUsd: number;
  liveSlippageBps: number;
  liveMaxOpen?: number;
  liveDailyLossUsd?: number;
  liveOpenLegASlippageBps?: number;
  liveExec?: ArbLiveExecSummary;
  hlAccountMode: string | null;
  hlSharedMargin: boolean;
  xyzComboEnabled: boolean;
  guardian?: ArbGuardianView;
  summary: ArbSummaryView;
  candidates: ArbCandidateView[];
  regimeNames: Record<Regime, string>;
  venueNames: Record<VenueId, string>;
}

// ---- 单边剥头皮实盘（docs/dexspread.md 第 45 节） ----
export type { ScalpLiveOrder, ScalpLivePosition };

export interface ScalpLeadLegRef {
  venue: 'binance';
  name: string;
  symbol: string;
  code: string;
  price: number | null;
  stale: boolean;
  /** 当前是否有实盘持仓或已启用剥头皮并订阅该标的行情（第 56 节）；旧服务没有。 */
  subscribed?: boolean;
}

export interface ScalpCandidateView {
  pairKey: string;
  symbol: string;
  lead: ScalpLeadLegRef;
  entropy: LegRef;
  entropyCoin: string;
  eligible: boolean;
  identity: Identity;
  growthMode: string | null;
  feeBps: number | null;
  /** 交易所单边实扣费率（bps，按 HL userFees 快照或目录费率折算）。 */
  grossFeeBps?: number | null;
  /** 预期单边总返佣（bps）。 */
  rebateBps?: number | null;
  /** 剥头皮费率来源：snapshot（最新 HL userFees 快照）或 catalog（无快照时回退目录费率）。 */
  feeSource?: 'snapshot' | 'catalog' | null;
  priceGapBps: number | null;
  quoteAsset: string | null;
  config: ScalpLivePairParams;
  recommendedPresetId: ScalpPresetId;
  blocker: LiveBlock | null;
  conflict: string | null;
}

export interface ScalpAccountSummaryView {
  configured: boolean;
  sameAsMain: boolean;
  isNonUnified: boolean;
  at: number | null;
  equity: number | null;
  collateral: number;
  available: number;
  accountMode: string | null;
  error: string | null;
}

export interface ScalpLiveEventView {
  id: number;
  at: number;
  kind: string;
  symbol: string | null;
  message: string;
}

export interface ScalpFeeModelView {
  tier: 'T3';
  label: string;
  rebateRate: number;
  selfRebateRate?: number;
  referrerRebateRate?: number;
  source: 'snapshot' | 'catalog';
  snapshotAt: number | null;
  userCrossRate: number | null;
  referralDiscount: number | null;
  stakingDiscount: number | null;
  /** Growth Mode 标准合约的单边实扣 / 总返佣（及自返、推荐拆项）/ 净费率与往返净费率（bps；返佣超 100% 时净费率为负）。 */
  grossFeeBps: number;
  rebateBps: number;
  selfRebateBps?: number;
  referrerRebateBps?: number;
  netFeeBps: number;
  roundTripNetFeeBps: number;
}

export interface ScalpLiveView {
  now: number;
  config: ScalpLiveConfig;
  presets: readonly ScalpPreset[];
  halt: string | null;
  haltSeq?: number;
  paused: Record<string, string>;
  cooldown: Record<string, number>;
  errors: Record<string, number>;
  /** 订单带读取时补上的撮合时刻与延时拆分（matchedAt、sendToMatchMs、matchToAckMs），不落库。 */
  positions: (Omit<ScalpLivePosition, 'orders'> & { orders: ScalpTimedOrder[] })[];
  trades: (Omit<ScalpClosedTrade, 'orders'> & { orders: ScalpTimedOrder[] })[];
  /**
   * 成交历史（最多 200 笔）与在途持仓的订单延时、成交率与没对上原因汇总。
   * at 为这份汇总的计算时刻：汇总 10 秒内复用，最多比订单明细滞后 10 秒。
   */
  stats: ScalpStatsView & { at: number };
  todayNetUsd: number;
  todayGrossFeesUsd?: number;
  todayRebateUsd?: number;
  todayNetBeforeRebateUsd?: number;
  totals: {
    trades: number;
    wins: number;
    netUsd: number;
    grossUsd?: number;
    feesUsd?: number;
    grossFeesUsd?: number;
    rebateUsd?: number;
    netBeforeRebateUsd?: number;
  };
  feeModel?: ScalpFeeModelView;
  byPair: ScalpPairSummaryRow[];
  lastSkip: { at: number; pairKey: string; reason: string } | null;
  skipStats: ScalpSkipStats;
  leadFeed: {
    catalogAt: number | null;
    catalogOkAt: number | null;
    catalogError: string | null;
    connected: boolean;
    lastMessageAt: number | null;
    reconnects: number;
    lastError: string | null;
    targetCount: number;
    subscribedCount: number;
    /** 当前已连路数 / 目标路数、按 u 去重丢弃条数与底层传输方式（第 56 节）；旧服务没有。 */
    connections?: number;
    targetConnections?: number;
    dedupDropped?: number;
    transport?: 'direct' | 'native';
    /** Binance 行情到达延迟与时钟差（第 55、56 节）；旧服务没有。 */
    lag?: BinanceScalpFeedLag;
  };
  entropyExec: EntropyExecStatus | null;
  keys: LiveKeysView;
  keysProblem: string | null;
  account: ScalpAccountSummaryView | null;
  candidates: ScalpCandidateView[];
  events: ScalpLiveEventView[];
  alerts: LiveAlert[];
  venueNames: Record<VenueId | 'binance', string>;
}

/** 剥头皮按时间范围查询的全链路下单与链路延时遥测（docs/dexspread.md 第 57 节）。 */
export type ScalpTelemetryOrderRow = StoredScalpOrderWithChain & { /** 上链时刻减发单时刻、应答时刻减上链时刻（第 65 节）；没有上链时刻为 null。 */ sendToChainMs: number | null; chainToAckMs: number | null };

export interface ScalpTelemetryLinkView {
  feedAdjustedMs: LatencyDist;
  feedRawMs: LatencyDist;
  exchangeQueueMs: LatencyDist;
  wireAdjustedMs: LatencyDist;
  wireRawMs: LatencyDist;
  execPingRttMs: LatencyDist;
  /** 本地直方图表保留的最早行情/连接样本分钟时刻；尚无样本时为 null。 */
  earliestFeedAt: number | null;
  earliestExecAt: number | null;
  /** 本查询窗口内最早命中样本的分钟时刻；窗口内无样本时为 null。 */
  firstFeedInWindowAt: number | null;
  firstExecInWindowAt: number | null;
}

export interface ScalpTelemetryView {
  now: number;
  hours: number;
  from: number;
  to: number;
  retentionDays: number;
  symbol: string | null;
  /** 持久化遥测首次启用的时刻（早于此时刻仅含升级前从内存历史回填的近期样本）。 */
  telemetrySince: number | null;
  /** 订单遥测表里最早一笔订单的发单时刻（按当前 symbol 过滤或全量）。 */
  earliestOrderAt: number | null;
  ordersShown: number;
  ordersTotal: number;
  summary: ScalpTelemetryOrderSummary;
  link: ScalpTelemetryLinkView;
  orders: ScalpTelemetryOrderRow[];
}

/** 剥头皮按时间范围与标的查询的持久化盈利曲线与回撤视图（docs/dexspread.md 第 61 节）。 */
export type { ScalpProfitPoint, ScalpProfitReasonStat, ScalpProfitSummary };

export interface ScalpProfitView {
  now: number;
  /** 查询时间范围小时数；0 表示全部保留期。 */
  hours: number;
  from: number;
  to: number;
  retentionDays: number;
  symbol: string | null;
  /** 持久化剥头皮平仓流水首次启用的时刻（早于此时刻仅含升级前从内存历史回填的近期成交）。 */
  tradesSince: number | null;
  /** 本地平仓流水表里最早一笔成交的平仓时刻（按当前 symbol 过滤或全量）。 */
  earliestTradeAt: number | null;
  /** 窗口内实际总成交笔数（含未截断全量）。 */
  tradesTotal: number;
  /** 实际返回曲线点数（points=0 时为 0）。 */
  pointsShown: number;
  /** 是否因超出 points 预算执行了保峰谷降采样。 */
  downsampled: boolean;
  /** 历史曾成交的全部剥头皮配对键（不受当前 symbol 过滤影响）。 */
  availablePairs: string[];
  summary: ScalpProfitSummary;
  points: ScalpProfitPoint[];
}

export interface MakerEventView {
  id: number;
  at: number;
  kind: string;
  symbol: string | null;
  message: string;
}

export interface MakerCandidateView extends MakerCandidateM2Ext {
  pairKey: string;
  symbol: string;
  hedgeVenue: 'lighter' | 'rh';
  hedgeSymbol: string;
  entropySymbol: string;
  binanceSymbol: string | null;
  eligible: boolean;
  growthMode: string | null;
  makerGrossFeeBps: number | null;
  makerRebateBps: number | null;
  makerNetFeeBps: number | null;
  lighterTakerFeeBps: number | null;
  roundTripNetFeeBps: number | null;
  feeSource: 'snapshot' | 'catalog' | null;
  entropyBid: number | null;
  entropyAsk: number | null;
  lighterBid: number | null;
  lighterAsk: number | null;
  binanceBid: number | null;
  binanceAsk: number | null;
  binanceMicro: number | null;
  entropyLagMs: number | null;
  basisEbBps: number;
  basisLbBps: number;
  basisElBps: number;
  ofi: number | null;
  predFairE: number | null;
  quoteBuyPx: number | null;
  quoteSellPx: number | null;
  buyEdgeBps: number | null;
  sellEdgeBps: number | null;
  config: MakerPairParams;
  adaptive: MakerAdaptiveSnapshot;
  blocker: string | null;
}

export interface MakerFeeModelView {
  tier: 'T3';
  label: string;
  rebateRate: number;
  source: 'snapshot' | 'catalog';
  snapshotAt: number | null;
  userAddRate: number | null;
  grossFeeBps: number;
  rebateBps: number;
  netFeeBps: number;
  lighterTakerFeeBps: number;
}

export interface MakerView extends MakerViewM2Ext {
  now: number;
  sessionId: string;
  mode: MakerMode;
  config: MakerConfig;
  halt: string | null;
  dbPaused: boolean;
  dbError: string | null;
  retentionDays: { orders: number; trades: number };
  todayNetUsd: number;
  /** 平台亏损熔断用的北京时间当日实盘净额，不含观察盘；todayNetUsd 仍按 UTC 日。 */
  dailyLoss: DailyNetView;
  todayGrossFeesUsd: number;
  todayRebateUsd: number;
  todayNetBeforeRebateUsd: number;
  totals: {
    trades: number;
    wins: number;
    winRate: number | null;
    grossUsd: number;
    feesUsd: number;
    grossFeesUsd: number;
    rebateUsd: number;
    netBeforeRebateUsd: number;
    netUsd: number;
  };
  funnel: MakerFunnelStats;
  markoutSummary: MakerMarkoutStats;
  hedgeSlipDist: MakerHedgeSlipDist;
  feeModel: MakerFeeModelView;
  leadFeed: ScalpLiveView['leadFeed'];
  entropyMedianLagMs: number | null;
  positions: MakerPosition[];
  activeOrders: MakerOrderRecord[];
  recentOrders: MakerOrderRecord[];
  trades: MakerTradeRecord[];
  candidates: MakerCandidateView[];
  cooldownUntil: Record<string, number>;
  events: MakerEventView[];
  venueNames: Record<VenueId | 'binance', string>;
}

export interface MakerTelemetryView {
  now: number;
  hours: number;
  from: number;
  to: number;
  retentionDays: number;
  symbol: string | null;
  earliestOrderAt: number | null;
  ordersShown: number;
  ordersTotal: number;
  availablePairs: string[];
  funnel: MakerFunnelStats;
  markoutSummary: MakerMarkoutStats;
  hedgeSlipDist: MakerHedgeSlipDist;
  orders: MakerOrderRecord[];
  trades: MakerTradeRecord[];
}

export interface DoubleMakerView {
  now: number;
  config: DoubleMakerConfig;
  state: DoubleMakerPersistedState;
}
