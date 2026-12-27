// DEX 价差实盘（docs/dexspread.md 第 13、18 节）：引擎按策略信号开平仓，在两腿都是下单场所（Lighter 主网、Lighter RH、Entropy）的配对上发真实的单。
// 实盘持仓就是策略持仓（没有模拟盘）。开仓信号 → 先下第一腿（默认 A，配对里恰好有一条 Entropy 腿时先下它）、按它的实际成交量下第二腿，
// 第二腿在时限内没补齐的部分在第一腿上反向平掉（单腿）；平仓信号 → 两腿各自只减仓平掉（第 23 节）。
// 要点：
// - 每笔单发出前先把意图（pending）与「已走到哪一步」一起写进库；结果未知的单不重发，先按自编号查；查不出来就读账户：
//   持仓多出来了按多出的量记成交；持仓没变要等这笔单过期之后再读一次账户才算没成交（L039、L093）。
// - 所有动作串行：同一时刻只有一笔单在途。
// - 平不掉、结果一直未知或账户持仓与记录对不上时进入「停止」：不再开新仓，等人处理后在页面上恢复。
// - 账户应当专用：同一市场上有手动仓位会被当成对不上（L205）。
import { writeDexChange, type DexCommandWrite } from '../dex/command-write.ts';
import type { KeyVenue } from '../dex/keys.ts';
import type { AccountSnapshot } from './accounts.ts';
import type { ArbInventoryMode, ArbL2HedgeMode, ArbOpenMode, ArbProfile } from './arb-adaptive.ts';
import type { EntropyExecStatus } from './entropy-exec.ts';
import { effectiveBookDepth, type DepthSnapshot } from './feeds.ts';
import type { LighterPrivateStatus } from './lighter-private.ts';
import { accountHashOf, effectiveEntropyKey, keyVenueOf, lighterKeyAccountIndices, type EntropyKey, type LiveKeys, type LiveKeysStore } from './livekeys.ts';
import { VENUE_NAMES, checkOffHoursIsolatedLeverage, hyperliquidCoinOf, isHyperliquidVenue, parsePairKey, type LegInfo, type LiveVenue, type MarketSpec, type PairInfo, type Regime, type Sample } from './model.ts';
import { cloidOf, ORDER_EXPIRY_MS, scrub, type OrderConfirmSource, type OrderOutcome, type OrderSubmitTransport, type ResolveOutcome, type VenueTrader } from './orders.ts';
import { floorTo, hedgeBound, limitPrice, orderPlan, type OrderPlan } from './plan.ts';
import { beijingDayStart, dailyNetView, type ClosedNetRow } from './daily-net.ts';
import { inspectL2SourceLag, quantizeBoundedPairQty, quantizePairQty } from './l2-arb.ts';
import { FIRST_LEG_MISSED_NOTE, createLiveSummary, summaryRowOf } from './live-summary.ts';
import { freshAccountAt, isAccountRecoveryBlocked, pendingVenueOrder, PositionMismatchTracker, recoverFromAccount, rememberOrderEvidence, stepOf, validateOrderOutcome, type PositionMismatch } from './live-recovery.ts';
import { startCommittedOrders } from './live-send.ts';
import { COOLDOWN_KEY, type LiveSummaryRow } from './store.ts';
import { COST_BLOCK, openEconomics, openEconomicsBlock, THIN_BLOCK, type Direction } from './strategy.ts';

export const LIVE_SETTINGS_KEY = 'liveSettings', LIVE_RUNTIME_KEY = 'liveRuntime';
export const LIVE_EXEC_KEY = 'liveExec', LIVE_SKIP_STATS_KEY = 'liveSkipStats';
/** 双腿实盘独占 clientId 号段 [1, 2^45 - 1]，与 scalp-live / order-bench / maker-engine / double-maker 物理隔离。 */
export const LIVE_CLIENT_ID_MAX = 2 ** 45 - 1;
/** v0.118.0 起新增的执行参数另存一个键：liveExec 保持原字段集合，回滚后旧版本仍读得懂它。 */
export const LIVE_EXEC_MORE_KEY = 'liveExecMore';
/** v0.119.0 起新增的开仓刹车另存一个键，前两个键的字段集合保持不变。 */
export const LIVE_EXEC_BRAKES_KEY = 'liveExecBrakes';
/** v0.133.0 起的止损持续确认另存一个键，前三个键的字段集合保持不变（docs/dexspread.md 第 31 节）。 */
export const LIVE_EXEC_STOP_KEY = 'liveExecStop';
export interface LiveLimits { /** 单笔名义（美元）。 */ perTradeUsd: number; /** 同时持有的实盘笔数。 */ maxOpen: number; /** 当日已实现亏损到这个数就不再开仓。 */ dailyLossUsd: number; /** 开仓对冲腿与平仓的限价保护（基点）。 */ slippageBps: number }
export interface LiveSettings { on: boolean; pairs: string[]; limits: LiveLimits }
export const DEFAULT_LIVE_SETTINGS: LiveSettings = { on: false, pairs: [], limits: { perTradeUsd: 100, maxOpen: 1, dailyLossUsd: 20, slippageBps: 30 } };
export const LIVE_LIMIT_RANGES = { perTradeUsd: [10, 100_000], maxOpen: [1, 30], dailyLossUsd: [1, 100_000], slippageBps: [1, 300] } as const;

export interface LiveExecSettings {
  /** 开仓第一腿的限价滑点保护（基点，默认 2）；第二腿与平仓继续用 limits.slippageBps。 */
  openLegASlippageBps: number;
  /** 开仓信号持续确认毫秒数（默认 0 = 不延迟立即下单）。 */
  confirmMs: number;
  /** 第一腿未成交（not_filled）后的冷却秒数（默认 30）；真实成交与单腿仍按配对冷却分钟数。 */
  notFilledCooldownSec: number;
  /** 目标名义金额大于可用余额上限时，按 95% 可用上限自动向下调整单笔名义。 */
  autoSizeByBalance: boolean;
  /** 本地名义金额相对可用余额的倍率上限（默认 1，范围 1–5）；>1 时须先在交易所手动设好 >= 该倍率的杠杆并强制按 95% 预留缓冲。 */
  maxLeverage: number;
  /** 开仓先发哪条腿：a 固定先发 A 腿；entropy（默认）配对里恰好有一条 Entropy 腿时先发它，否则先发 A。 */
  firstLeg: 'a' | 'entropy';
  /** 第二腿没补齐时在限价内重试的时限（秒，默认 3）；0 为不重试，立刻回补第一腿。 */
  hedgeWaitSec: number;
  /** 第二腿重试的间隔（毫秒，默认 500）。 */
  hedgeRetryMs: number;
  /** 等第二腿期间，第一腿场所回补方向的价格比开始等待时不利超过这么多基点就不再等（默认 10）。 */
  hedgeAbortBps: number;
  /** 第二腿限价的经济边界：按第一腿实际成交价，对冲后这一对相对基线至少还剩这么多基点（默认 5）。 */
  hedgeEdgeBps: number;
  /** 回归平仓的保利限价：两腿按最坏价成交后整笔净额不低于名义的这么多基点（默认 0；取下限 -100 为关闭，与止损等共用滑点）。 */
  revertMinNetBps: number;
  /** 对冲腿一档变价后的开仓静默毫秒数（默认 300，0 关闭）。 */ hedgeQuietMs: number;
  /** 开仓时两腿一档距最近确认的最大毫秒数（默认 15000，0 关闭）。 */ openQuoteMaxAgeMs: number;
  /** 开仓信号决策到实盘预演与提交的最大毫秒数（默认 2000，0 关闭）。 */ openSignalMaxLagMs: number;
  /** 任一腿 60 秒一档中间价波幅达到这么多基点就自动暂停开仓（默认 100，0 关闭）。 */ volatilityPauseBps: number;
  /** 波幅自动暂停秒数（默认 300）。 */ volatilityPauseSec: number;
  /** 10 分钟内第一腿发出但未成交达到这么多次就自动暂停（默认 3，0 关闭）。 */ missPauseCount: number;
  /** 漏单自动暂停秒数（默认 300）。 */ missPauseSec: number;
  /** 第一腿 2 秒不利动量达到这么多基点就不开仓（默认 0 关闭）。 */ momentumBlockBps: number;
  /** 止损须连续成立这么多毫秒才平仓（默认 1000，0 关闭即一笔触线立即平仓）。 */ stopConfirmMs: number;
}
export const DEFAULT_LIVE_EXEC: LiveExecSettings = {
  openLegASlippageBps: 2, confirmMs: 0, notFilledCooldownSec: 30, autoSizeByBalance: true, maxLeverage: 1,
  firstLeg: 'entropy', hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: 0,
  hedgeQuietMs: 300, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 2_000,
  volatilityPauseBps: 100, volatilityPauseSec: 300, missPauseCount: 3, missPauseSec: 300, momentumBlockBps: 0,
  stopConfirmMs: 1_000,
};
export const LIVE_EXEC_RANGES = {
  openLegASlippageBps: [0, 30], confirmMs: [0, 10_000], notFilledCooldownSec: [5, 3_600], maxLeverage: [1, 5],
  hedgeWaitSec: [0, 30], hedgeRetryMs: [200, 5_000], hedgeAbortBps: [1, 300], hedgeEdgeBps: [0, 100], revertMinNetBps: [-100, 100],
  hedgeQuietMs: [0, 5_000], openQuoteMaxAgeMs: [0, 60_000], openSignalMaxLagMs: [0, 15_000],
  volatilityPauseBps: [0, 1_000], volatilityPauseSec: [1, 3_600], missPauseCount: [0, 20], missPauseSec: [1, 3_600], momentumBlockBps: [0, 100],
  stopConfirmMs: [0, 5_000],
} as const;
export const LIVE_FIRST_LEGS = ['a', 'entropy'] as const;
const LEGACY_EXEC_KEYS: readonly (keyof LiveExecSettings)[] = ['openLegASlippageBps', 'confirmMs', 'notFilledCooldownSec', 'autoSizeByBalance', 'maxLeverage'];
const V0118_EXEC_KEYS: readonly (keyof LiveExecSettings)[] = ['firstLeg', 'hedgeWaitSec', 'hedgeRetryMs', 'hedgeAbortBps', 'hedgeEdgeBps', 'revertMinNetBps'];
const INTEGER_EXEC_KEYS: readonly string[] = ['confirmMs', 'notFilledCooldownSec', 'hedgeRetryMs', 'hedgeQuietMs', 'openQuoteMaxAgeMs', 'openSignalMaxLagMs', 'volatilityPauseSec', 'missPauseCount', 'missPauseSec', 'stopConfirmMs'];
const V0133_EXEC_KEYS: readonly (keyof LiveExecSettings)[] = ['stopConfirmMs'];
/** 四个键各自保持对应版本的字段集合，单独回滚时旧服务仍能读懂自己的那几组。 */
function execParts(exec: LiveExecSettings): { legacy: Partial<LiveExecSettings>; more: Partial<LiveExecSettings>; brakes: Partial<LiveExecSettings>; stop: Partial<LiveExecSettings> } {
  const legacy: Record<string, unknown> = {}, more: Record<string, unknown> = {}, brakes: Record<string, unknown> = {}, stop: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(exec)) {
    const name = key as keyof LiveExecSettings;
    (LEGACY_EXEC_KEYS.includes(name) ? legacy : V0118_EXEC_KEYS.includes(name) ? more : V0133_EXEC_KEYS.includes(name) ? stop : brakes)[key] = value;
  }
  return { legacy, more, brakes, stop };
}

type LegName = 'a' | 'b';
type Side = 'buy' | 'sell';
export interface LiveLeg {
  /** 旧持仓可能没有归属证据。 */ accountHash?: string;
  /** Lighter 多分片模式下该腿实际落仓绑定的子账户编号（平仓/回补/强平减险定向路由同一分片）。 */ accountIndex?: number;
  venue: LiveVenue; /** 账户持仓里的代码（Hyperliquid 带 io:/xyz: 前缀）。 */ symbol: string; /** 开仓方向。 */ side: Side;
  /** 开仓成交量与成交额（数量 × 价格之和）。 */ qty: number; entryQuote: number;
  /** 已平掉的数量与成交额。 */ exitQty: number; exitQuote: number;
  feesUsd: number; /** 有成交价是按限价估的。 */ estimated: boolean;
  /** 开仓时的合约规格与代码：配对后来被移出目录时，平仓仍按它下单。 */ market?: MarketSpec; code?: string;
}
/** 多切片控制与归属边界。 */
export interface ArbClipPolicy {
  maxClipsPerPair: number;
  maxPairNotionalUsd: number;
  clipCooldownMs: number;
  isArb?: boolean;
  inventoryMode?: ArbInventoryMode;
  profile?: ArbProfile;
  l2HedgeMode?: ArbL2HedgeMode;
  l2PreSendGuard?: boolean;
  /** l2_band 短窗（5 秒）单腿中间价波幅熔断阈值（bps，仅拦新开与跨零反手，不拦纯减仓）。 */
  l2ShortVolCapBps?: number;
}
/** 开仓门槛上下文（来自引擎规则）：用于在提交前与发 A 腿前按最新盘口复算两腿实时价差与预期净利。 */
export interface LiveEntryCheck { entryBps: number; exitBps: number; stopBps: number; slippageBps: number; minNetBps: number }
/** 开仓那一刻的策略读数（第 18、19 节）：引擎据此把实盘持仓还原成策略持仓来判断平仓与记录遥测。 */
export interface LiveStrategy {
  /** 决策使用的策略设置版本；首腿等待授权或签名时设置变化会取消本次开仓。 */
  settingsRevision?: number;
  /** 实盘名义（美元）。 */ notionalUsd: number; /** 信号里的入场价差（基点）：两腿还没成交时用它。 */ entrySpread: number;
  entryBaseline: number; entryRegime: Regime; aFeeBps: number; bFeeBps: number; estimated: boolean;
  entryCostBps?: number;
  signalBbo?: { aBid: number; aAsk: number; bBid: number; bAsk: number; at: number };
  check?: LiveEntryCheck;
  /** 开仓时执行的保证金倍率上限（仅 > 1 时写入，保持 1× 下策略字段与旧版一致）。 */ maxLeverage?: number;
  /** 自动配置的配对：开仓时的出场、止损与最长持有，之后推荐值变了也不动这笔仓。 */ rules?: { exitBps: number; stopBps: number; maxHoldMinutes: number };
  /** 自适应套利切片标记与上限策略（回滚时旧版本忽略）。 */ arb?: boolean; clipPolicy?: ArbClipPolicy;
  /** L2 穿档轨道模式标记、保护 IOC 滑点与顺序第二腿宽滑点（回滚时旧版本忽略）。 */ l2Band?: boolean; l2IocSlippageBps?: number; l2HedgeSlippageBps?: number;
}
/** 第二腿的等待窗口（第 23 节）：第一次要发第二腿时建立，之后的重试都在它定下的限价与时限里。 */
export interface HedgeWindow {
  since: number; /** 已发出的第二腿笔数。 */ sends: number; /** 第一次发第二腿时定下的限价。 */ limit?: number;
  /** 开始等待时第一腿场所回补方向的价格。 */ ref?: number; /** 已停止重试：之后只回补第一腿。 */ over?: boolean;
}
export interface L2NetTarget {
  id: string;
  remA: number;
  remB: number;
  oldNotionalUsd: number;
}
export interface L2NetExecMeta {
  mode: 'cross_unwind' | 'cross_zero_flip';
  targets: L2NetTarget[];
  oldTotalA: number;
  oldTotalB: number;
  oldTotalNotionalUsd: number;
  oldDirection: Direction;
  phase: 'executing' | 'settling';
  /** 手动一键平净仓传入 'manual'；缺省按自动跨片减仓 'rolling_unwind' 处理。 */
  closeReason?: string;
}
/** 开仓信号：方向、名义、持续确认时刻与策略读数。 */
export interface LiveSignal {
  direction: Direction; notionalUsd: number; signalAt?: number; check?: LiveEntryCheck;
  openMode?: ArbOpenMode; iocSlippageBps?: number; clipPolicy?: ArbClipPolicy;
  exactPlan?: { aQty: number; bQty: number; aExpected: number; bExpected: number; notionalUsd: number };
  l2Band?: boolean;
  l2NetExec?: Omit<L2NetExecMeta, 'phase'>;
  strategy: Omit<LiveStrategy, 'notionalUsd'>;
}
export interface PendingOrder {
  /** 已见原单或持仓反证，后续空答不得结清。 */
  absenceBlocked?: true;
  observedFilledQty?: number;
  accountHash?: string;
  accountIndex?: number;
  leg: LegName; purpose: 'open' | 'hedge' | 'flatten' | 'close'; side: Side; qty: number; limit: number; reduceOnly: boolean; clientId: number; sentAt: number;
  expectedPrice?: number; signalAt?: number;
}
/** openA、openB 是开仓的第一腿、第二腿（v0.118.0 以前 A 总是第一腿，名字沿用）；单在哪条腿上看 leg。 */
export type LiveOrderRole = 'openA' | 'openB' | 'flatten' | 'closeA' | 'closeB';
export interface LiveOrderTelemetry {
  role: LiveOrderRole;
  leg: LegName;
  venue: LiveVenue;
  accountIndex?: number;
  side: Side;
  clientId: number;
  qty: number;
  filledQty: number;
  expectedPrice: number | null;
  limitPrice: number;
  avgPrice: number | null;
  /** 逆向滑点（基点，正值为成交劣于预期价）；未成交或缺预期价时为 null。 */
  slippageBps: number | null;
  signalAt: number | null;
  sentAt: number;
  ackAt: number | null;
  confirmAt: number;
  confirmSource: OrderConfirmSource | 'account';
  status: string;
  /** 本地发单前即拦截未发出：保留审计记录，但不计入漏单暂停、已发汇总或阻断协调单 deleteLive。 */
  notSent?: true;
  prepMs?: number;
  httpMs?: number;
  totalMs?: number;
  submitTransport?: OrderSubmitTransport;
}
export interface LiveSkipStats { day: number; total: number; byReason: Record<string, number> }
export type LiveState = 'opening' | 'open' | 'closing' | 'stuck' | 'closed';
export interface LivePosition {
  id: string; /** 配对键。 */ symbol: string; /** v0.111.2 以前跟随的模拟持仓编号；v0.112.0 起写成持仓自己的编号，只为回滚时旧版本能认出并平掉，本版本不读。 */ paperId?: string; direction: Direction; ratio: number; state: LiveState;
  /** 开仓走到哪一步：a 下第一腿、b 下第二腿、settle 核对两腿并回补。 */ step: 'a' | 'b' | 'settle';
  /** 开仓执行模式：顺序或双腿并发保护 IOC。 */ openMode?: ArbOpenMode;
  /** 第一腿是哪条：只在先发 B 腿时写 b，没有就是 A（第 23 节）。 */ first?: LegName;
  /** 第二腿的等待窗口。 */ hedge?: HedgeWindow;
  openedAt: number; updatedAt: number; closedAt: number | null;
  a: LiveLeg; b: LiveLeg; /** 计划的 A 腿数量与限价；bLimit 是预演里 B 腿的限价，发第一腿前 B 的当前价不能比它差；expected 为 A 腿信号预期成交价；bQty、bExpected 是先发 B 腿时它的数量与预期价。 */
  plan: { qty: number; limit: number; bLimit?: number; expected?: number; bQty?: number; bExpected?: number };
  pending: PendingOrder | null; /** 并发平仓时第二腿的在途意图。 */ pendingB?: PendingOrder | null;
  /** 回补或平仓已经发了几笔单。 */ tries: number; retryAt: number;
  closeReason: string | null; singleLeg: boolean; netUsd: number | null; note: string;
  /** 已决定结束，后续仅提交结算。保留原订单与首次结束时间，重启从这里续做。 */
  finishPending?: { reason: string; note: string; at: number; cooldownUntil: number };
  /** 最近一个有减仓的北京日与该日首次减仓前已实现的净额；当日净额按差值归到成交日，回滚旧版忽略此字段。 */
  exitDay?: { startMs: number; before: number };
  /** 人工确认结束时仍缺最终回报的订单，保留其原始编号供事后核对。 */
  dismissedOrders?: PendingOrder[];
  /** 回补或平仓从什么时候起一直取不到报价（取到就清掉）。 */ waitSince?: number | null;
  closeSignalAt?: number | null;
  /** 部分滚动减仓本轮累计已平目标（落库保重启一致，升级强平或完成后清除；回滚时旧版忽略此字段）。 */
  partialClose?: { aTargetExit: number; bTargetExit: number };
  /** 单切片 L2 滚动减仓规划保护界限（用于跨排队/重启边界发包前按 L100 复核价差与锚定限价；升级强平或完成后清除，回滚旧版安全忽略）。 */
  rollingUnwindBounds?: { aExpected: number; bExpected: number; aLimit: number; bLimit: number };
  /** 仅挂在 l2_band 跨片减仓/一枪跨零翻仓载体执行单上。 */
  l2NetExec?: L2NetExecMeta;
  /** 仅挂在正被 l2NetExec 协调锁定中的旧切片上，指向载体单 id。 */
  closingBy?: string;
  orders?: LiveOrderTelemetry[];
  strategy?: LiveStrategy;
}
export interface LiveStore {
  writeLiveTransaction(work: () => void): void;
  saveLive(position: LivePosition): void;
  deleteLive?(id: string): void;
  saveLiveState?(key: string, value: unknown, at: number): void;
  saveLiveIntent?(runtimeKey: string, runtimeValue: unknown, position: LivePosition, at: number): void;
  liveActive(): LivePosition[];
  liveClosed(limit: number): LivePosition[];
  liveClosedVersion?: () => string;
  liveNetSince(time: number): number;
  liveClosedNet?(from: number, to: number): ClosedNetRow;
  liveTotals(): { trades: number; netUsd: number; wins: number };
  /** 最近若干笔有成交的已结束持仓，与全部已结束持仓的分组汇总（实盘页用；没有时页面少这几块）。 */
  liveTradedClosed?(limit: number): LivePosition[];
  liveSummaryRows?(): LiveSummaryRow[];
  state<T>(key: string): T | null;
  setState(key: string, value: unknown, at: number): void;
  event(at: number, kind: string, symbol: string | null, message: string): void;
}
export interface LiveDeps {
  /** 服务正在停止：不再推进、不再发单。 */ stopped?: () => boolean;
  store: LiveStore; keys: LiveKeysStore; now: () => number; monoNow?: () => number; log: (line: string) => void;
  /** 某场所当前凭据对应的下单连接器。 */ trader(venue: LiveVenue, keys: LiveKeys): VenueTrader;
  /** 签名器等前置条件缺什么（null 为齐全）。 */ venueProblem(venue: LiveVenue): string | null;
  verifyEntropy?(key: EntropyKey, signal: AbortSignal): Promise<() => void>;
  verifyEntropySync?(key: EntropyKey): (() => void) | null;
  pairOf(key: string): PairInfo | undefined;
  strategyProblem?(pair: PairInfo, position: LivePosition, time: number, dailyNetUsd: number): string | null;
  /** 一条腿此刻的一档：at 是最近确认、changedAt 是最近变价的本机接收时刻（太旧时为 null）。 */
  quote(leg: LegInfo): { bid: number; ask: number; at: number; changedAt: number; bidSz?: number | null; askSz?: number | null; src?: number | null; deliveryLagMs?: number | null; streamLagMs?: number | null } | null;
  /** 可选：读取一条腿此刻的 L2 盘口深度快照（用于并发 IOC 动态缩量）。 */
  depth?(leg: LegInfo): DepthSnapshot | { pending: string } | null;
  takerFeeBps(leg: LegInfo): number;
  /** 最近一次定时读到的账户。 */ account(venue: LiveVenue): { at: number; snapshot: AccountSnapshot } | null;
  /** 现读意图原账户的持仓。 */ readAccount(venue: LiveVenue, signal: AbortSignal, accounts: LiveKeys): Promise<AccountSnapshot>;
  /** 只读持仓的轻量现读（外部平仓确认用，保证金字段可能不可用）；没有时用 readAccount。 */ readPositions?(venue: LiveVenue, signal: AbortSignal, accounts: LiveKeys): Promise<AccountSnapshot>;
  /** Lighter / RH 私有订单 WS 状态。 */ privateStreams?: () => Partial<Record<'lighter' | 'rh', LighterPrivateStatus>>;
  /** Entropy / XYZ 共用 WS 下单通道状态。 */ entropyExec?: () => EntropyExecStatus | null;
  /** 有成交或人工处理后的配对冷却时间。未开成按实盘执行设置取值。 */
  cooldownMs?: (symbol: string, closeReason?: string) => number;
  /** 持仓与冷却已一并提交，引擎可以发布读数并刷新账户。 */
  onFinished?: (position: LivePosition, cooldown: Record<string, number>) => void;
  signalFor(): AbortSignal;
  /** 过这么多毫秒再推进一次（第二腿的重试间隔比每秒一次的定时推进短）；没有时等定时推进。 */
  wake?: (delayMs: number) => void;
  /** 开仓只因对冲腿静默期被挡下：过这么多毫秒（静默期满）请引擎对这个配对重新判断一次；没有时等下一次行情推送或采样（docs/dexspread.md 第 25 节）。 */
  recheck?: (symbol: string, delayMs: number) => void;
  /** 记录发出 Entropy 实盘单的关联信息（写盘失败只记日志，不阻止发单）。 */
  onOrderSent?: (info: { venue: LiveVenue; address: string; cloid: string; positionId: string; purpose: PendingOrder['purpose']; leg: LegInfo; assumedFeeBps: number; at: number }) => void;
  /** Entropy 实盘成交后触发一次延迟成本同步。 */
  onEntropyFill?: () => void;
  /** 外部开仓阻塞检查（如对应场所标的正在下单测速、单边剥头皮、M2 Maker 或保证金守卫占用；reduceOnly 平仓/减险可豁免守卫门禁 L084/L205）。 */
  externalBlock?: (venue: LiveVenue, symbol: string, options?: { reduceOnly?: boolean }) => { reason: string; attention: boolean } | null;
  /** 配对是否处于连续净库存滚动模式（inventoryMode === 'rolling'）。 */
  isRollingPair?: (symbol: string) => boolean;
  /** 同一 Entropy 账户下其他实盘引擎（如单边剥头皮）在某合约上的预期净持仓（只记本引擎之外，防重复递归）。 */
  otherExpectedEntropy?: (symbol: string) => number;
  /** 同一 Entropy 账户下其他实盘引擎在 readAt 之后尚未被账户快照反映的已占保证金。 */
  otherCommittedEntropy?: (readAt: number) => number;
  /** 同一场所账户下其他实盘引擎（如泛化 M2 Maker / 双 Maker）在某合约上的预期带符号净持仓（L205 跨引擎归属核对）。 */
  otherExpectedPosition?: (venue: LiveVenue, symbol: string) => number;
  /** 同一场所账户下其他实盘引擎在 readAt 之后尚未被账户快照反映的已占保证金（L205）。 */
  otherCommittedMargin?: (venue: LiveVenue, readAt: number) => number;
  /** 配对是否开启 l2_band 短窗（5 秒）波幅刹车（决定行情推送时是否记录短历史）。 */
  wantsShortVolBrake?: (symbol: string) => boolean;
}
export class LiveError extends Error { readonly code: string; readonly status: number; constructor(code: string, message: string, status = 400) { super(message); this.code = code; this.status = status; } }

const MAX_FLATTEN_TRIES = 3, MAX_CLOSE_TRIES = 10, RETRY_MS = 5_000;
export const MIN_COOLDOWN_MS = 60_000;
const FINISH_WAIT_NOTE = '等待保存结算，系统会自动重试';
const FINISH_BLOCK = '有实盘持仓等待保存结算，暂缓开新仓';
/** 第二腿在等待窗口里最多发这么多笔。 */
const MAX_HEDGE_SENDS = 8;
/** 回归平仓前这么多次按保利限价下单；保利滑点最紧这么多基点（再紧容易一条腿成交、另一条没成交）。 */
const REVERT_TIGHT_TRIES = 2;
export const REVERT_MIN_SLIPPAGE_BPS = 1, REVERT_ABORT_COOLDOWN_MS = 20_000, REVERT_ROOM_ABORT_COOLDOWN_MS = 5_000;
/** 并发 IOC 动态缩量：一档起算带宽、折算系数、最大深度年龄，以及缺深度证据时的保守滑点上限。 */
const PARALLEL_DEPTH_BAND_BPS = 3, PARALLEL_DEPTH_HAIRCUT = 0.8, PARALLEL_DEPTH_MAX_AGE_MS = 15_000, UNVERIFIED_PARALLEL_IOC_SLIP_CAP_BPS = 30;
/** 开仓刹车只看内存里的短历史：波幅 60 秒 / L2 短窗 5 秒、漏单 10 分钟、动量最多 2 秒。 */
const VOLATILITY_WINDOW_MS = 60_000, SHORT_VOLATILITY_WINDOW_MS = 5_000, MISS_WINDOW_MS = 10 * 60_000, MOMENTUM_WINDOW_MS = 2_000;
const QUOTE_HISTORY_LIMIT = 1024, QUOTE_HISTORY_MAX_LEGS = 256, MISS_HISTORY_MAX_PAIRS = 64;
/** 实盘页的成交表列这么多笔；被挡下的统计最多这么久落一次库。 */
export const LIVE_TRADES_SHOWN = 50, SKIP_SAVE_MS = 1_000;
/** 结果未知的单：发出后过这么久还查不到，就按账户持仓核对；再久仍定不下来就停止。 */
const POSITION_CHECK_MS: Record<LiveVenue, number> = { entropy: 20_000, xyz: 20_000, lighter: 60_000, rh: 60_000 };
const UNKNOWN_STUCK_MS = 15 * 60_000;
/** 开仓意图落库后这么久还没发出第一腿就作废（报价早已不是当时的）。 */
const INTENT_MAX_AGE_MS = 15_000;
/** 回补或平仓取不到报价：过这么久告警，再久就交给人处理。 */
const NO_QUOTE_ALERT_MS = 60_000, NO_QUOTE_STUCK_MS = 10 * 60_000;
/** 开仓被实盘检查挡住：同一配对同一原因这么久只记一条事件（信号每次推送都会再来）。 */
export const SKIP_EVENT_MS = 10 * 60_000;
export const QUIET_RECHECK_GONE = '对冲腿静默期满复判时入场信号已消失';
/** 第二腿、回补单或平仓单的意图一直落不了库：多久告警、多久转人工（计时只在内存里，进程重启从零开始）。 */
const HEDGE_FAIL_ALERT_MS = 60_000, HEDGE_FAIL_STUCK_MS = 10 * 60_000;
/** 单还没交给连接器就失败了（停止中、凭据不在、落自编号或意图失败）：这笔单肯定没发出，调用方可以退回进度。其余错误一律不能这样推断。 */
class NotSentError extends Error {}
class EvidenceWriteError extends Error {}
/** 有实盘持仓而账户一直读不到：过这么久告警。 */
const ACCOUNT_BLIND_ALERT_MS = 10 * 60_000;
const ACCOUNT_FRESH_MS = 3 * 60_000, RECONCILE_MS = 60_000, RECONCILE_SETTLE_MS = 10_000;
/** 实盘关闭且有持仓时，每这么久现读一次两边账户看是否已在交易所手动平掉；第一次看到归零后隔这么久再现读一次确认。 */
export const EXTERNAL_PROBE_MS = 10_000, EXTERNAL_CONFIRM_MS = 3_000;
/** 现读失败时按次数加倍退避，最长这么久；失败日志最多这么久记一条。 */
const EXTERNAL_PROBE_MAX_BACKOFF_MS = 5 * 60_000, EXTERNAL_PROBE_LOG_MS = 10 * 60_000;
const isLiveVenue = (venue: string): venue is LiveVenue => venue === 'lighter' || venue === 'rh' || venue === 'entropy' || venue === 'xyz';
const ARB_REVERT_MIN_COOLDOWN_MS = 3_000;
const dayStart = (time: number) => Math.floor(time / 86_400_000) * 86_400_000;
const fmt = (value: number, digits: number) => Number.isFinite(value) ? value.toFixed(digits) : '-';
const opposite = (side: Side): Side => side === 'buy' ? 'sell' : 'buy';
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const positionSymbol = (leg: LegInfo) => isHyperliquidVenue(leg.venue) ? leg.market.coin ?? hyperliquidCoinOf(leg.venue, leg.symbol) : leg.symbol;
const remainingOf = (leg: LiveLeg) => leg.qty - leg.exitQty;

export function readLiveSettings(value: unknown, known: (key: string) => boolean): LiveSettings {
  const fail = (message: string): never => { throw new LiveError('invalid_params', message); };
  if (!isObject(value) || Object.keys(value).some(key => !['on', 'pairs', 'limits'].includes(key))) return fail('实盘设置格式无效');
  if (typeof value.on !== 'boolean') fail('实盘总开关须为布尔值');
  if (!Array.isArray(value.pairs) || value.pairs.length > 50 || value.pairs.some(key => typeof key !== 'string' || !known(key))) fail('实盘配对须为当前目录里的配对键（最多 50 个）');
  const raw = value.limits;
  if (!isObject(raw) || Object.keys(raw).some(key => !(key in LIVE_LIMIT_RANGES))) return fail('实盘限额格式无效');
  const limits = {} as LiveLimits;
  for (const [key, [low, high]] of Object.entries(LIVE_LIMIT_RANGES) as [keyof LiveLimits, readonly [number, number]][]) {
    const number = raw[key];
    if (typeof number !== 'number' || !Number.isFinite(number) || number < low || number > high || (key === 'maxOpen' && !Number.isInteger(number))) fail(`实盘限额 ${key} 须在 ${low} 到 ${high} 之间`);
    limits[key] = number as number;
  }
  return { on: value.on as boolean, pairs: [...new Set(value.pairs as string[])].sort(), limits };
}

export function readLiveExecSettings(value: unknown, base: LiveExecSettings = DEFAULT_LIVE_EXEC): LiveExecSettings {
  const fail = (message: string): never => { throw new LiveError('invalid_params', message); };
  if (!isObject(value) || Object.keys(value).some(key => !(key in DEFAULT_LIVE_EXEC))) return fail('实盘执行优化设置格式无效');
  const next: LiveExecSettings = { ...base };
  for (const [key, [low, high]] of Object.entries(LIVE_EXEC_RANGES) as [keyof typeof LIVE_EXEC_RANGES, readonly [number, number]][]) {
    if (!(key in value)) continue;
    const raw = value[key];
    const integer = INTEGER_EXEC_KEYS.includes(key);
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < low || raw > high || (integer && !Number.isInteger(raw))) {
      return fail(`实盘执行参数 ${key} 须在 ${low} 到 ${high} 之间`);
    }
    next[key] = raw;
  }
  if ('autoSizeByBalance' in value) {
    if (typeof value.autoSizeByBalance !== 'boolean') return fail('按余额自动缩量开关须为布尔值');
    next.autoSizeByBalance = value.autoSizeByBalance;
  }
  if ('firstLeg' in value) {
    if (value.firstLeg !== 'a' && value.firstLeg !== 'entropy') return fail('先发腿须为 a 或 entropy');
    next.firstLeg = value.firstLeg;
  }
  return next;
}

interface Runtime { halt: string | null; paused: Record<string, string>; singles: Record<string, number>; /** 用过的最大自编号：重启、时钟回拨后也不重号。 */ lastClientId?: number;
  /** 第几次停止：告警键用它，恢复后再因同样的原因停止也会重新通知。 */ haltSeq?: number }
const hashOf = (text: string) => { let hash = 5381; for (let index = 0; index < text.length; index++) hash = (hash * 33 ^ text.charCodeAt(index)) >>> 0; return hash.toString(36); };
const orderRoleOf = (pending: PendingOrder): LiveOrderRole =>
  pending.purpose === 'open' ? 'openA' : pending.purpose === 'hedge' ? 'openB' : pending.purpose === 'flatten' ? 'flatten' : pending.leg === 'a' ? 'closeA' : 'closeB';
function skipBucket(reason: string): string {
  if (reason.includes('可用余额')) return '可用余额不足';
  if (reason.includes('已越过限价')) return '价格已越过限价';
  if (reason.includes('实时价差偏离')) return '实时价差已缩窄';
  if (reason.includes('实时预期净利')) return '实时预期净利不足';
  if (reason.includes('5 秒一档中间价波幅')) return '5 秒中间价波幅过大';
  return reason.replace(/\s*-?\d+(?:\.\d+)?/g, '').trim().slice(0, 48) || reason.slice(0, 48);
}
function normalizeSkipStats(raw: unknown, today: number): LiveSkipStats {
  if (!isObject(raw) || raw.day !== today || typeof raw.total !== 'number' || !Number.isFinite(raw.total) || raw.total < 0 || !isObject(raw.byReason)) {
    return { day: today, total: 0, byReason: {} };
  }
  const byReason: Record<string, number> = {};
  for (const [key, count] of Object.entries(raw.byReason)) {
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) byReason[key] = count;
  }
  return { day: today, total: raw.total, byReason };
}
export interface LiveAlert { key: string; text: string }
/** 实盘检查挡下开仓的原因。attention 为 false：策略本来就会等的（已有持仓、腿被占用、持仓上限）或用户自己的设置（总开关、没勾选、带 Var 腿）；为 true：不处理就一直开不了（停止、暂停、凭据、签名器、账户读数、余额、当日亏损上限）。 */
export interface LiveBlock { reason: string; attention: boolean }
/** 一次页面读数里各配对共用的读数：凭据文件、各场所的前置检查、当日已实现各只取一次。 */
export interface BlockerMemo { keys?: ReturnType<LiveKeysStore['read']>; venues: Map<LiveVenue, string | null>; todayNet?: { day: number; value: number } }

export function createLiveTrader(deps: LiveDeps) {
  const { store, now, log } = deps;
  let settings: LiveSettings = (() => {
    const saved = store.state<LiveSettings>(LIVE_SETTINGS_KEY);
    // 存下来的配对可能已不在目录里：读设置时不按目录校验，开仓时再看。
    try { return saved ? readLiveSettings(saved, () => true) : DEFAULT_LIVE_SETTINGS; } catch { return DEFAULT_LIVE_SETTINGS; }
  })();
  let execSettings: LiveExecSettings = (() => {
    let next = DEFAULT_LIVE_EXEC;
    // 各版本的执行参数分别校验，读不懂的那一组用默认值。
    for (const key of [LIVE_EXEC_KEY, LIVE_EXEC_MORE_KEY, LIVE_EXEC_BRAKES_KEY, LIVE_EXEC_STOP_KEY]) {
      try { const saved = store.state<unknown>(key); if (saved) next = readLiveExecSettings(saved, next); } catch { /* 用默认值 */ }
    }
    return next;
  })();
  let skipStats: LiveSkipStats = normalizeSkipStats(store.state<LiveSkipStats>(LIVE_SKIP_STATS_KEY), dayStart(now()));
  let runtime: Runtime = { halt: null, paused: {}, singles: {}, ...(store.state<Runtime>(LIVE_RUNTIME_KEY) ?? {}) };
  const active = new Map<string, LivePosition>();
  for (const position of store.liveActive()) active.set(position.id, position);
  // 孤儿 closingBy 自愈：若协调执行单 P_exec 已不在活跃表，立即释放旧切片并由后续 reconcile 核对实盘持仓。
  for (const position of active.values()) {
    if (position.closingBy && !active.has(position.closingBy)) {
      delete position.closingBy;
      if (position.state === 'closing' && !position.pending && !position.pendingB && position.closeReason !== 'manual') {
        position.state = 'open';
        position.closeReason = null;
        delete position.closeSignalAt;
        delete position.partialClose;
        delete position.rollingUnwindBounds;
      }
      try { store.saveLive(position); } catch { /* 启动释放失败留待 advance/reconcile 处理 */ }
    }
  }
  const alerts: LiveAlert[] = [];
  const safeRuntimeLastId = typeof runtime.lastClientId === 'number' && Number.isSafeInteger(runtime.lastClientId) && runtime.lastClientId > 0 && runtime.lastClientId <= LIVE_CLIENT_ID_MAX ? runtime.lastClientId : 0;
  let lastClientId = Math.max(0, safeRuntimeLastId, ...[...active.values()].flatMap(position => [position.pending?.clientId ?? 0, position.pendingB?.clientId ?? 0]).filter(id => id <= LIVE_CLIENT_ID_MAX));
  let sequence = 0, busy = false, dirty = false, reschedulePending = false, stateEpoch = 0, lastSkip: { at: number; symbol: string; reason: string } | null = null;
  const bumpStateEpoch = () => { stateEpoch++; };
  interface PostSendHook {
    signalEvent?: () => void;
    eventFired: boolean;
    callback?: () => void;
    callbackFired: boolean;
    inFlightDispatch: boolean;
    deferred: boolean;
  }
  const positionPostSend = new WeakMap<LivePosition, PostSendHook>();
  const flushPostSend = (hook: PostSendHook | undefined): void => {
    if (!hook) return;
    if (hook.signalEvent && !hook.eventFired) {
      hook.eventFired = true;
      try { hook.signalEvent(); } catch (error) { log(`varlighter: 实盘开仓信号事件写入失败：${message(error)}`); }
    }
    if (hook.callback && !hook.callbackFired) {
      hook.callbackFired = true;
      try { hook.callback(); } catch (error) { log(`varlighter: 实盘发包后回调失败：${message(error)}`); }
    }
  };
  const flushPostSendFor = (position: LivePosition): void => {
    const hook = positionPostSend.get(position);
    if (!hook) return;
    positionPostSend.delete(position);
    flushPostSend(hook);
  };
  interface SyncOpenFastPath {
    position: LivePosition;
    epoch: number;
    deadlineAt: number | null;
    deadlineMono: number | null;
    keys: LiveKeys;
    yielded: boolean;
  }
  let syncOpenFast: SyncOpenFastPath | null = null;
  const invalidateSyncFast = (): void => {
    if (syncOpenFast) {
      syncOpenFast.yielded = true;
      syncOpenFast = null;
    }
  };
  const withKeysSnapshot = <T>(fn: () => T): T =>
    deps.keys.withSyncSnapshot ? deps.keys.withSyncSnapshot(fn) : fn();
  const unsavedDrafts = new WeakSet<LivePosition>();
  const unsavedEvidence = new WeakSet<LivePosition>();
  const parallelDepthTier = new WeakMap<LivePosition, 'both' | 'partial' | 'unverified'>();
  const unsavedFinishes = new WeakSet<LivePosition>();
  const skipEventAt = new Map<string, number>();
  const autoBrakes = new Map<string, { reason: string; until: number }>();
  const missHistory = new Map<string, number[]>();
  const quoteHistory = new Map<string, { at: number; bid: number; ask: number; mid: number }[]>();
  const revertCooldownUntil = new Map<string, number>();
  const pairStaggerCloseAt = new Map<string, number>();
  const sameHlPool = (keys: LiveKeys): boolean => {
    const ent = keys.entropy?.address.toLowerCase();
    const xyz = (keys.xyz ?? keys.entropy)?.address.toLowerCase();
    return Boolean(ent && xyz && ent === xyz);
  };
  const isRollingPosition = (position: LivePosition): boolean =>
    Boolean(deps.isRollingPair?.(position.symbol) ?? (position.strategy?.clipPolicy?.inventoryMode === 'rolling' || position.strategy?.clipPolicy?.profile === 'l2_band'));
  const isL2BandPosition = (position: LivePosition): boolean =>
    Boolean(position.strategy?.l2Band || position.strategy?.clipPolicy?.profile === 'l2_band');
  const shouldCheckLiveSpread = (l2Band: boolean, clipPolicy?: ArbClipPolicy): boolean =>
    !l2Band || clipPolicy?.l2PreSendGuard !== false;
  const isClosingLocked = (position: LivePosition): boolean =>
    Boolean(position.closingBy && active.has(position.closingBy));
  const isManualCrossUnwind = (position: LivePosition): boolean =>
    position.l2NetExec?.mode === 'cross_unwind' && position.l2NetExec.closeReason === 'manual';
  const l2NetTargetIds = (position: LivePosition | undefined, explicit?: ReadonlySet<string>): ReadonlySet<string> | undefined => {
    if (explicit?.size) return explicit;
    if (!position?.l2NetExec?.targets.length) return undefined;
    return new Set(position.l2NetExec.targets.map(item => item.id));
  };
  const roundQtyDecimals = (qty: number, decimals: number | null | undefined): number => {
    if (decimals === null || decimals === undefined) return qty;
    const scale = 10 ** decimals;
    return Math.round(qty * scale) / scale;
  };
  type L2NetAllocSlice = { remOldA: number; remOldB: number };
  type L2NetAllocPlan = {
    allocs: { allocA: number; allocB: number }[];
    totalAllocA: number;
    totalAllocB: number;
    revA: number;
    revB: number;
    isReverse: boolean;
    allHealthy: boolean;
  };
  // 协调单多片分摊规划（供 step='settle' 粉尘豁免门槛与 settleL2NetExec 落库共用）：
  // 先跑贪心分摊；若非跨零多片场景某片落入单边残余或失衡超容差，尝试向后续切片成对让渡配额并对全尾部做完整模拟，
  // 仅当全部切片剩余量均健康（双零或双腿非零且失衡 <= coarseB*1.05）且零未分摊余量时返回 allHealthy=true。
  const planL2NetAllocations = (
    slices: readonly L2NetAllocSlice[],
    execQtyA: number,
    execQtyB: number,
    ratio: number,
    stepA: number,
    stepB: number,
    aDec: number | null,
    bDec: number | null,
  ): L2NetAllocPlan => {
    const coarseB = Math.max(stepA * ratio, stepB);
    const tolB = coarseB * 1.05;
    const isHealthyPair = (lA: number, lB: number): boolean =>
      (lA < stepA / 2 && lB < stepB / 2)
      || (lA >= stepA / 2 && lB >= stepB / 2 && Math.abs(lA * ratio - lB) <= tolB);
    const oldTotalA = roundQtyDecimals(slices.reduce((sum, item) => sum + item.remOldA, 0), aDec);
    const oldTotalB = roundQtyDecimals(slices.reduce((sum, item) => sum + item.remOldB, 0), bDec);
    const rawRevA = roundQtyDecimals(Math.max(0, execQtyA - oldTotalA), aDec);
    const rawRevB = roundQtyDecimals(Math.max(0, execQtyB - oldTotalB), bDec);
    const provisionalReverse = rawRevA >= stepA / 2 && rawRevB >= stepB / 2;

    type Row = { allocA: number; allocB: number; leftA: number; leftB: number; healthy: boolean; inRemA: number; inRemB: number };
    const runGreedy = (startIdx: number, initRemA: number, initRemB: number): Row[] => {
      const rows: Row[] = [];
      let remA = roundQtyDecimals(Math.max(0, initRemA), aDec);
      let remB = roundQtyDecimals(Math.max(0, initRemB), bDec);
      for (let i = startIdx; i < slices.length; i++) {
        const inRemA = remA, inRemB = remB;
        const { remOldA, remOldB } = slices[i]!;
        let allocA = Math.min(remOldA, remA);
        let allocB = Math.min(remOldB, remB);
        if (aDec !== null) allocA = floorTo(allocA, aDec);
        if (bDec !== null) allocB = floorTo(allocB, bDec);
        if (remOldA - allocA < stepA / 2 && remA >= remOldA - stepA / 2) allocA = remOldA;
        if (remOldB - allocB < stepB / 2 && remB >= remOldB - stepB / 2) allocB = remOldB;
        if (!provisionalReverse && i === slices.length - 1) {
          if (allocA > 0 && Math.abs(remA - allocA) <= stepA / 2 && allocA <= remOldA + stepA / 2) {
            allocA = Math.min(remOldA, remA);
          }
          if (allocB > 0 && Math.abs(remB - allocB) <= stepB / 2 && allocB <= remOldB + stepB / 2) {
            allocB = Math.min(remOldB, remB);
          }
        }
        if (allocA <= 0 && allocB <= 0) {
          allocA = 0;
          allocB = 0;
        } else {
          remA = roundQtyDecimals(Math.max(0, remA - allocA), aDec);
          remB = roundQtyDecimals(Math.max(0, remB - allocB), bDec);
        }
        const leftA = roundQtyDecimals(Math.max(0, remOldA - allocA), aDec);
        const leftB = roundQtyDecimals(Math.max(0, remOldB - allocB), bDec);
        rows.push({ allocA, allocB, leftA, leftB, healthy: isHealthyPair(leftA, leftB), inRemA, inRemB });
      }
      return rows;
    };

    const finalize = (rows: readonly Row[]): L2NetAllocPlan => {
      let totalAllocA = 0, totalAllocB = 0;
      let slicesHealthy = true;
      for (const row of rows) {
        totalAllocA += row.allocA;
        totalAllocB += row.allocB;
        if (!row.healthy) slicesHealthy = false;
      }
      const revA = roundQtyDecimals(Math.max(0, execQtyA - totalAllocA), aDec);
      const revB = roundQtyDecimals(Math.max(0, execQtyB - totalAllocB), bDec);
      const isReverse = provisionalReverse && revA >= stepA / 2 && revB >= stepB / 2;
      const revHealthy = isReverse
        ? isHealthyPair(revA, revB)
        : (revA < stepA / 2 && revB < stepB / 2);
      return {
        allocs: rows.map(row => ({ allocA: row.allocA, allocB: row.allocB })),
        totalAllocA,
        totalAllocB,
        revA,
        revB,
        isReverse,
        allHealthy: slicesHealthy && revHealthy,
      };
    };

    const baseRows = runGreedy(0, execQtyA, execQtyB);
    const basePlan = finalize(baseRows);
    if (provisionalReverse || basePlan.allHealthy || slices.length < 2) return basePlan;

    const badIdx = baseRows.findIndex(row => !row.healthy);
    if (badIdx < 0 || badIdx >= slices.length - 1) return basePlan;

    const bad = baseRows[badIdx]!;
    const slice = slices[badIdx]!;
    const prefix = baseRows.slice(0, badIdx);
    const tailCapA = slices.slice(badIdx + 1).reduce((sum, item) => sum + item.remOldA, 0);
    const tailCapB = slices.slice(badIdx + 1).reduce((sum, item) => sum + item.remOldB, 0);
    const tailUsedA = roundQtyDecimals(Math.max(0, bad.inRemA - bad.allocA), aDec);
    const tailUsedB = roundQtyDecimals(Math.max(0, bad.inRemB - bad.allocB), bDec);

    const tryCandidate = (dA: number, dB: number): L2NetAllocPlan | null => {
      const qA = roundQtyDecimals(Math.max(0, Math.min(bad.allocA, dA)), aDec);
      const qB = roundQtyDecimals(Math.max(0, Math.min(bad.allocB, dB)), bDec);
      if (qA <= 0 && qB <= 0) return null;
      const candAllocA = roundQtyDecimals(bad.allocA - qA, aDec);
      const candAllocB = roundQtyDecimals(bad.allocB - qB, bDec);
      const candLeftA = roundQtyDecimals(Math.max(0, slice.remOldA - candAllocA), aDec);
      const candLeftB = roundQtyDecimals(Math.max(0, slice.remOldB - candAllocB), bDec);
      if (!isHealthyPair(candLeftA, candLeftB)) return null;
      const tailRows = runGreedy(
        badIdx + 1,
        roundQtyDecimals(Math.max(0, bad.inRemA - candAllocA), aDec),
        roundQtyDecimals(Math.max(0, bad.inRemB - candAllocB), bDec),
      );
      const candRow: Row = {
        allocA: candAllocA,
        allocB: candAllocB,
        leftA: candLeftA,
        leftB: candLeftB,
        healthy: true,
        inRemA: bad.inRemA,
        inRemB: bad.inRemB,
      };
      const plan = finalize([...prefix, candRow, ...tailRows]);
      return plan.allHealthy ? plan : null;
    };

    const uniqueCands = (vals: number[], dec: number | null, maxVal: number): number[] => {
      const seen = new Set<number>();
      const out: number[] = [];
      for (const raw of vals) {
        const clamped = roundQtyDecimals(Math.max(0, Math.min(maxVal, raw)), dec);
        if (!seen.has(clamped)) {
          seen.add(clamped);
          out.push(clamped);
        }
      }
      return out;
    };

    if (bad.leftB > bad.leftA * ratio && bad.allocA >= stepA) {
      const excessB = bad.leftB - bad.leftA * ratio;
      const dACands = uniqueCands([stepA, Math.max(stepA, excessB / ratio)], aDec, bad.allocA).filter(v => v >= stepA / 2);
      for (const dA of dACands) {
        const dBCands = uniqueCands([
          dA * ratio - excessB,
          tailCapB - tailUsedB,
          dA * ratio,
          0,
        ], bDec, bad.allocB);
        for (const dB of dBCands) {
          const found = tryCandidate(dA, dB);
          if (found) return found;
        }
      }
    } else if (bad.leftA * ratio > bad.leftB && bad.allocB >= stepB) {
      const excessA = bad.leftA - bad.leftB / ratio;
      const dBCands = uniqueCands([stepB, Math.max(stepB, excessA * ratio)], bDec, bad.allocB).filter(v => v >= stepB / 2);
      for (const dB of dBCands) {
        const dACands = uniqueCands([
          dB / ratio - excessA,
          tailCapA - tailUsedA,
          dB / ratio,
          0,
        ], aDec, bad.allocA);
        for (const dA of dACands) {
          const found = tryCandidate(dA, dB);
          if (found) return found;
        }
      }
    }

    return basePlan;
  };
  const remainingFrac = (position: LivePosition): number => {
    const fracs: number[] = [];
    if (position.a.qty > 0) fracs.push(Math.max(0, Math.min(1, remainingOf(position.a) / position.a.qty)));
    if (position.b.qty > 0) fracs.push(Math.max(0, Math.min(1, remainingOf(position.b) / position.b.qty)));
    return fracs.length ? Math.min(...fracs) : 1;
  };
  const clipRemainingNotional = (position: LivePosition): number =>
    (position.strategy?.notionalUsd ?? position.plan.qty * position.plan.limit) * remainingFrac(position);
  const closeNeedOf = (position: LivePosition, name: LegName): number => {
    const rem = remainingOf(position[name]);
    const target = position.partialClose;
    if (!target || (position.closeReason !== 'rolling_unwind' && position.closeReason !== 'revert')) return rem;
    const cap = name === 'a' ? target.aTargetExit : target.bTargetExit;
    return Math.max(0, Math.min(rem, cap - position[name].exitQty));
  };
  const staggerUnwindBlock = (position: LivePosition, reason: string): string | null => {
    if ((reason !== 'revert' && reason !== 'rolling_unwind') || !isRollingPosition(position)) return null;
    if ([...active.values()].some(other => other.id !== position.id && other.symbol === position.symbol && (other.state === 'closing' || Boolean(other.l2NetExec)))) {
      return '同配对滚动平仓执行中，等待本片完成';
    }
    const cooldownMs = deps.cooldownMs?.(position.symbol, reason) ?? position.strategy?.clipPolicy?.clipCooldownMs ?? ARB_REVERT_MIN_COOLDOWN_MS;
    const lastCloseAt = pairStaggerCloseAt.get(position.symbol) ?? -Infinity;
    if (now() - lastCloseAt < cooldownMs) return '连续滚动平仓节拍冷却中';
    return null;
  };
  let skipSavedAt = -Infinity, skipDirty = false;
  // 实盘页的累计与分组：启动时读一次，之后每结束一笔累加；成交列表到下一笔结束前不变，读一次留着。
  const summary = (() => {
    if (!store.liveSummaryRows) return null;
    // 读不出来不拦实盘启动：页面少结果计数与盈亏分组，累计退回每次读库。
    try { return createLiveSummary(store.liveSummaryRows()); } catch (error) { log(`varlighter: 实盘汇总读取失败，实盘页暂不显示结果计数与盈亏分组：${message(error)}`); return null; }
  })();
  let closedCache: { version: string | undefined; trades: LivePosition[]; tradedMore: LivePosition[] | undefined } | null = null;
  let todayNetCache: { version: string; day: number; value: number } | null = null;
  /** 读取自 sinceMs 起的已实现净盈亏；支持 liveClosedVersion() 时按版本与起始时刻共用缓存（跨连接 data_version 与跨 UTC 零点自动失效）。 */
  function readTodayNetUsd(sinceMs: number): number {
    const ver = store.liveClosedVersion?.();
    if (ver !== undefined) {
      if (!todayNetCache || todayNetCache.version !== ver || todayNetCache.day !== sinceMs) {
        todayNetCache = { version: ver, day: sinceMs, value: store.liveNetSince(sinceMs) };
      }
      return todayNetCache.value;
    }
    return store.liveNetSince(sinceMs);
  }
  let dailyNetCache: { version: string; day: number; row: ClosedNetRow } | null = null;
  function readClosedNet(from: number, to: number): ClosedNetRow {
    const version = store.liveClosedVersion?.();
    if (version !== undefined && dailyNetCache?.version === version && dailyNetCache.day === from) return dailyNetCache.row;
    const row = store.liveClosedNet!(from, to);
    dailyNetCache = version === undefined ? null : { version, day: from, row };
    return row;
  }
  const unsavedFinishCount = (from: number, to: number): number =>
    [...active.values()].filter(position => position.finishPending && position.finishPending.at >= from && position.finishPending.at < to).length;
  let lastOperationAt = now(), nextReconcile = now() + RECONCILE_MS, blindSince: number | null = null;
  const mismatches = new PositionMismatchTracker();
  /**
   * 实盘关闭期间账户上已无本执行器持仓的那组记录（按持仓编号）与当时所用各场所账户读数的时刻。下一轮对账须是同一组、
   * 且每个场所都换了一份更新的读数才按外部平仓结束；任何一轮没走到判定（早退）都清掉，重新计。
   */
  let externalFlat: { key: string; reads: Map<LiveVenue, number> } | null = null;
  /** 现读确认：上一次现读看到归零的那组持仓与那次读完的时刻；下一次现读须在它之后发起。 */
  let probeFlat: { key: string; startedAt: number; doneAt: number } | null = null;
  let nextExternalProbe = 0, probing = false, probeFailures = 0, probeLoggedAt = -Infinity;
  let externalScope = '', externalGeneration = 0, externalSince = -Infinity;
  let rateLimitUntil = 0, rateLimitFailures = 0;
  const nonzeroAt = new Map<string, number>();

  const saveRuntime = () => { try { (store.saveLiveState ?? store.setState)(LIVE_RUNTIME_KEY, runtime, now()); } catch (error) { log(`varlighter: 实盘运行状态保存失败：${message(error)}`); } };
  const event = (symbol: string | null, text: string) => { try { store.event(now(), 'live', symbol, text); } catch (error) { log(`varlighter: 实盘事件写入失败：${message(error)}`); } };
  function alert(key: string, text: string): void {
    if (alerts.some(item => item.key === key)) return;
    alerts.push({ key, text });
    if (alerts.length > 20) alerts.shift();
  }
  const haltAlert = (reason: string) => alert(`halt:${runtime.haltSeq ?? 0}:${hashOf(reason)}`, `【DEX 价差实盘已停止】${reason}。已有持仓仍会按平仓信号处理；核对交易所账户后在实盘页恢复`);
  const stuckAlert = (position: LivePosition) => alert(`stuck:${position.id}`, `【DEX 价差实盘】${position.symbol} 有一笔持仓需要人工处理：${position.note}`);
  const finishAlert = (position: LivePosition) => alert(`finish:${position.id}`, `【DEX 价差实盘】${position.symbol} 等待保存结算，仍占用持仓名额。系统只重试写库，请检查存储`);
  function halt(reason: string): void {
    if (runtime.halt) return;
    runtime.halt = reason.slice(0, 200); runtime.haltSeq = (runtime.haltSeq ?? 0) + 1; bumpStateEpoch(); saveRuntime();
    event(null, `实盘已停止开新仓：${reason}`);
    haltAlert(runtime.halt);
  }
  // 告警只在内存里：重启后把还没处理的停止与卡住的持仓重新报一次（键不变，执行服务那边不会重复发）。
  if (runtime.halt) haltAlert(runtime.halt);
  for (const position of active.values()) {
    if (position.finishPending) finishAlert(position);
    else if (position.state === 'stuck') stuckAlert(position);
  }
  const save = (position: LivePosition) => {
    position.updatedAt = now();
    store.saveLive(position);
    unsavedDrafts.delete(position);
    unsavedEvidence.delete(position);
  };
  function recordEvidence(position: LivePosition, pending: PendingOrder, outcome: Extract<OrderOutcome, { kind: 'unknown' }>, defer = false): void {
    if (rememberOrderEvidence(pending, outcome)) unsavedEvidence.add(position);
    if (defer || !unsavedEvidence.has(position)) return;
    try { save(position); }
    catch (error) { throw new EvidenceWriteError('原单反证写盘失败，保留待核并重试保存', { cause: error }); }
  }
  const title = (position: LivePosition) => position.symbol;
  /** 一条腿的合约规格：目录里有就用目录的，配对已被移出目录时用开仓时存下的。 */
  const legInfo = (position: LivePosition, name: LegName): LegInfo | null => {
    const current = deps.pairOf(position.symbol)?.[name];
    if (current) return current;
    const leg = position[name];
    return leg.market && leg.code ? { venue: leg.venue, symbol: leg.code, market: leg.market } : null;
  };
  /**
   * 第一腿已成交后第二腿或回补单的意图、或平仓单的意图一直落不了库：次数会退回去，不能无限重试，一分钟告警，十分钟转人工（L039、L084、L092）。
   * 从第一次失败算起，中间换成另一种单（第二腿的重试过了时限改去回补）不重新计时；发出一笔或这笔持仓不再需要它们时清掉。
   */
  const hedgeFailSince = new Map<string, number>();
  function hedgeBlocked(position: LivePosition, error: unknown, what: '第二腿' | '回补单' | '平仓单' = '第二腿'): void {
    const since = hedgeFailSince.get(position.id) ?? now();
    hedgeFailSince.set(position.id, since);
    const closing = what === '平仓单';
    if (now() - since >= HEDGE_FAIL_STUCK_MS) {
      hedgeFailSince.delete(position.id);
      // 转人工这一次落库也可能失败：库里仍是原状态时，重启后会接着发（平仓单只减仓，接着平是在降风险）。
      stuck(position, closing
        ? `平仓单一直没有发出（${message(error).slice(0, 80)}），两腿持仓还在交易所；修好后重启服务，这笔仍显示平仓中的会接着平，仍需人工处理的在交易所平掉两腿后点「已人工处理」`
        : `${what}一直没有发出（${message(error).slice(0, 80)}），第一腿没有对冲；修好后先在实盘页核对并处理这笔，再重启服务，否则重启后会按当时报价补发${what}`);
      return;
    }
    if (closing) { if (now() - since >= HEDGE_FAIL_ALERT_MS) alert(`closefail:${position.id}`, `【DEX 价差实盘】${position.symbol} 要平仓，平仓单 ${Math.round((now() - since) / 1000)} 秒仍没有发出（${message(error).slice(0, 80)}）；持仓还在交易所，请检查服务器磁盘与日志`); return; }
    if (now() - since >= HEDGE_FAIL_ALERT_MS) alert(`hedgefail:${position.id}`, `【DEX 价差实盘】${position.symbol} 第一腿已成交，${what} ${Math.round((now() - since) / 1000)} 秒仍没有发出（${message(error).slice(0, 80)}）；第一腿没有对冲，请检查服务器磁盘与日志`);
  }
  /** 一条腿此刻的可成交价是否在限价以内：买看卖一、卖看买一。不在或没有报价时返回原因。 */
  function quoteProblem(info: LegInfo, side: Side, limit?: number): string | null {
    const quote = deps.quote(info);
    if (!quote) return `${VENUE_NAMES[info.venue]} 此刻没有报价`;
    const maxAge = execSettings.openQuoteMaxAgeMs;
    if (maxAge > 0 && now() - quote.at > maxAge) return `${VENUE_NAMES[info.venue]} 一档已 ${Math.round((now() - quote.at) / 1000)} 秒没有确认，超过开仓上限 ${Math.round(maxAge / 1000)} 秒`;
    if (!(quote.bid > 0 && quote.ask >= quote.bid && Number.isFinite(quote.ask))) return `${VENUE_NAMES[info.venue]} 此刻行情盘口无效`;
    if (limit === undefined) return null; // 早期草稿可能没有保存第二腿限价，仍核对这条腿的价格和新鲜度。
    const price = side === 'buy' ? quote.ask : quote.bid;
    if (!(Number.isFinite(limit) && limit > 0) || (side === 'buy' ? price > limit : price < limit)) return `${VENUE_NAMES[info.venue]} 此刻的${side === 'buy' ? '卖一' : '买一'} ${+price.toFixed(6)} 已越过限价 ${+limit.toFixed(6)}`;
    return null;
  }
  /** L2 穿档开仓与反向机会减仓/翻仓发包前源延迟与双腿偏斜门控：按帧到达延迟与短窗实时积压判定，绝不拦截平仓/强平救险路径（L084）。 */
  function l2QuoteLagProblem(a: LegInfo, b: LegInfo): string | null {
    const qA = deps.quote(a), qB = deps.quote(b);
    if (!qA || !qB) return null;
    const depthA = deps.depth?.(a), depthB = deps.depth?.(b);
    const snapA = depthA && !('pending' in depthA) ? depthA : null;
    const snapB = depthB && !('pending' in depthB) ? depthB : null;
    const maxFiniteLag = (x?: number | null, y?: number | null): number | null => {
      const fx = typeof x === 'number' && Number.isFinite(x) ? x : null;
      const fy = typeof y === 'number' && Number.isFinite(y) ? y : null;
      return fx !== null && fy !== null ? Math.max(fx, fy) : (fx ?? fy);
    };
    const newerA = !snapA || qA.at >= snapA.at;
    const newerB = !snapB || qB.at >= snapB.at;
    return inspectL2SourceLag(
      {
        at: newerA ? qA.at : snapA!.at,
        src: newerA ? (qA.src ?? snapA?.src ?? null) : (snapA!.src ?? qA.src ?? null),
        deliveryLagMs: maxFiniteLag(snapA?.deliveryLagMs, qA.deliveryLagMs),
        streamLagMs: qA.streamLagMs ?? null,
      },
      {
        at: newerB ? qB.at : snapB!.at,
        src: newerB ? (qB.src ?? snapB?.src ?? null) : (snapB!.src ?? qB.src ?? null),
        deliveryLagMs: maxFiniteLag(snapB?.deliveryLagMs, qB.deliveryLagMs),
        streamLagMs: qB.streamLagMs ?? null,
      },
    );
  }
  type ParallelDepthCheck =
    | { kind: 'blocked'; reason: string }
    | { kind: 'sized'; verifiedBoth: boolean; notionalUsd: number; aAvailUsd: number | null; bAvailUsd: number | null; aBaseCap: number | null; bBaseCap: number | null; shrunk: boolean }
    | { kind: 'unverified'; notionalUsd: number };
  /** 并发 IOC 开仓：结合实时 L1/L2 盘口深度按较薄一腿 80% 折算缩量；已订阅深度但未就绪或已过期且缺一档挂单量时 fail-closed 拦截。 */
  function parallelDepthBudget(pair: PairInfo, direction: Direction, requestedUsd: number, time: number): ParallelDepthCheck {
    const quoteA = deps.quote(pair.a), quoteB = deps.quote(pair.b);
    if (!quoteA || !quoteB) return { kind: 'unverified', notionalUsd: requestedUsd };
    const aSide: Side = direction === 'a_rich' ? 'sell' : 'buy';
    const bSide: Side = direction === 'a_rich' ? 'buy' : 'sell';
    const maxDepthAge = execSettings.openQuoteMaxAgeMs > 0 ? Math.min(execSettings.openQuoteMaxAgeMs, PARALLEL_DEPTH_MAX_AGE_MS) : PARALLEL_DEPTH_MAX_AGE_MS;
    const inspectLeg = (leg: LegInfo, side: Side, quote: { bid: number; ask: number; at: number; bidSz?: number | null; askSz?: number | null }) => {
      const raw = deps.depth?.(leg) ?? null;
      if (raw && 'pending' in raw) {
        // 盘口为空或倒挂属确定异常态，严禁回落 BBO 放行并发 IOC（L100）。
        if (raw.pending === '盘口为空' || raw.pending.startsWith('盘口倒挂')) {
          return { leg, blocked: `${VENUE_NAMES[leg.venue]} 实时盘口异常（${raw.pending}），禁止并发 IOC 开仓` };
        }
        const res = effectiveBookDepth(side, quote, null, time, maxDepthAge, PARALLEL_DEPTH_BAND_BPS);
        if (res.status === 'ok') return { leg, res };
        return { leg, blocked: `${VENUE_NAMES[leg.venue]} 实时盘口深度未就绪（${raw.pending}），暂缓并发 IOC 开仓` };
      }
      const res = effectiveBookDepth(side, quote, raw, time, maxDepthAge, PARALLEL_DEPTH_BAND_BPS);
      if (res.status === 'stale') return { leg, blocked: `${VENUE_NAMES[leg.venue]} 实时盘口深度已过期，暂缓并发 IOC 开仓` };
      if (raw !== null && res.status !== 'ok') return { leg, blocked: `${VENUE_NAMES[leg.venue]} 实时盘口深度失效，暂缓并发 IOC 开仓` };
      return { leg, res };
    };
    const sideA = inspectLeg(pair.a, aSide, quoteA), sideB = inspectLeg(pair.b, bSide, quoteB);
    if ('blocked' in sideA && sideA.blocked) return { kind: 'blocked', reason: sideA.blocked };
    if ('blocked' in sideB && sideB.blocked) return { kind: 'blocked', reason: sideB.blocked };
    const okA = sideA.res?.status === 'ok' ? sideA.res : null;
    const okB = sideB.res?.status === 'ok' ? sideB.res : null;
    if (!okA && !okB) return { kind: 'unverified', notionalUsd: requestedUsd };
    const aAvailUsd = okA ? okA.notionalUsd : null;
    const bAvailUsd = okB ? okB.notionalUsd : null;
    const thinAvailUsd = Math.min(aAvailUsd ?? Infinity, bAvailUsd ?? Infinity);
    const depthCapUsd = thinAvailUsd * PARALLEL_DEPTH_HAIRCUT;
    const minQuote = Math.max(10, pair.a.market.minQuote, pair.b.market.minQuote);
    if (!(depthCapUsd > 0) || depthCapUsd < minQuote) {
      const desc = `A ${aAvailUsd !== null ? fmt(aAvailUsd, 0) : '?'} / B ${bAvailUsd !== null ? fmt(bAvailUsd, 0) : '?'} 美元`;
      return { kind: 'blocked', reason: `两腿实时盘口深度不足（${desc}，${PARALLEL_DEPTH_BAND_BPS} bps 带宽 80% 折算低于最小下单额）` };
    }
    const notionalUsd = Math.min(requestedUsd, depthCapUsd);
    return {
      kind: 'sized',
      verifiedBoth: Boolean(okA && okB),
      notionalUsd,
      aAvailUsd,
      bAvailUsd,
      aBaseCap: okA ? okA.baseQty * PARALLEL_DEPTH_HAIRCUT : null,
      bBaseCap: okB ? okB.baseQty * PARALLEL_DEPTH_HAIRCUT : null,
      shrunk: notionalUsd < requestedUsd - 1e-6,
    };
  }
  /** 并发 IOC 提交/发单前统一深度复核：拦下深度不足、降级退化（verifiedBoth 丢失）与盘口萎缩，供 commit 闭包与 firstLegProblem 共用。 */
  function parallelDepthProblem(
    pair: PairInfo,
    direction: Direction,
    usd: number,
    time: number,
    qtyA: number,
    qtyB: number,
    tier: 'both' | 'partial' | 'unverified' | undefined,
  ): string | null {
    const lateDepth = parallelDepthBudget(pair, direction, usd, time);
    if (lateDepth.kind === 'blocked') return lateDepth.reason;
    const depthShrank = lateDepth.kind === 'sized' && (
      lateDepth.notionalUsd < usd * 0.99
      || (lateDepth.aBaseCap !== null && qtyA > lateDepth.aBaseCap + 1e-12)
      || (lateDepth.bBaseCap !== null && qtyB > lateDepth.bBaseCap + 1e-12)
    );
    const degradedBoth = tier === 'both' && (lateDepth.kind !== 'sized' || !lateDepth.verifiedBoth);
    const lostSized = tier === 'partial' && lateDepth.kind !== 'sized';
    if (degradedBoth || lostSized || depthShrank) return '实时盘口深度变化，放弃本次机会';
    return null;
  }
  /** 回补第一腿的滑点（基点）：每多试一次放宽一档。 */
  const flattenSlippage = (tries: number) => Math.min(300, Math.max(100, settings.limits.slippageBps * 3) * (tries + 1));
  /**
   * 第二腿的限价：滑点边界（一档 ± limits.slippageBps）与经济边界里较宽的一个（第 23 节）。
   * 经济边界按第一腿实际成交均价算，最多放宽到第一次回补会用的滑点：再宽不如直接回补。第一腿成交价是估的时只用滑点边界。
   */
  function hedgeLimit(position: LivePosition, leadName: LegName, hedge: LegInfo, side: Side, top: number): number {
    const [slip] = limitPrice(hedge, side, top, settings.limits.slippageBps);
    const leadLeg = position[leadName], baseline = position.strategy?.entryBaseline;
    if (baseline === undefined || !Number.isFinite(baseline) || !(leadLeg.qty > 0) || leadLeg.estimated) return slip;
    const bound = hedgeBound(position.direction, leadName, leadLeg.entryQuote / leadLeg.qty, position.ratio, baseline, execSettings.hedgeEdgeBps);
    if (bound === null) return slip;
    // 经济边界向保守一侧取整：买不高于它、卖不低于它（方向性取整后首轮即落保守侧，保留浮点边界防御兜底）。
    let [economic] = limitPrice(hedge, opposite(side), bound, 0);
    if (side === 'buy' ? economic > bound : economic < bound) [economic] = limitPrice(hedge, opposite(side), bound, 1);
    const [widest] = limitPrice(hedge, side, top, flattenSlippage(0));
    return side === 'buy' ? Math.max(slip, Math.min(economic, widest)) : Math.min(slip, Math.max(economic, widest));
  }
  /**
   * 并发 IOC 瘸腿后的补对冲硬上限：取「一档 ± 滑点」「经济边界（保留 hedgeEdgeBps）」「直接平第一腿等价边界」三者中最严格的值；
   * 第一腿成交价是估算值或缺少基线时退回原始开仓计划对冲腿限价。越界或无可用界限时返回 null，立刻平掉多余第一腿而不是追单。
   */
  /** 实盘单腿核算费率：l2_band 优先使用开仓锁定的交易所实扣毛费（strategy.aFeeBps/bFeeBps），其余档位沿用 deps.takerFeeBps。 */
  function feeBpsOf(position: LivePosition, legName: LegName, info: LegInfo): number {
    const st = position.strategy;
    if (st && (st.l2Band || st.clipPolicy?.profile === 'l2_band')) {
      const locked = legName === 'a' ? st.aFeeBps : st.bFeeBps;
      if (typeof locked === 'number' && Number.isFinite(locked) && locked >= 0) return locked;
    }
    return deps.takerFeeBps(info);
  }
  function parallelHedgeLimit(position: LivePosition, leadName: LegName, hedge: LegInfo, side: Side, top: number, leadExit: number | null, prevLimit?: number): number | null {
    const [slip] = limitPrice(hedge, side, top, settings.limits.slippageBps);
    const tight = (left: number, right: number) => side === 'buy' ? Math.min(left, right) : Math.max(left, right);
    let cap = prevLimit !== undefined ? tight(slip, prevLimit) : slip;
    const leadLeg = position[leadName], hedgeName: LegName = leadName === 'a' ? 'b' : 'a', baseline = position.strategy?.entryBaseline;
    if (baseline !== undefined && Number.isFinite(baseline) && leadLeg.qty > 0 && !leadLeg.estimated) {
      const leadPrice = leadLeg.entryQuote / leadLeg.qty;
      let requiredEdgeBps = execSettings.hedgeEdgeBps;
      if (leadExit !== null && leadExit > 0 && leadPrice > 0) {
        const flattenGrossBps = (leadLeg.side === 'buy' ? leadExit - leadPrice : leadPrice - leadExit) / leadPrice * 1e4;
        requiredEdgeBps = Math.max(requiredEdgeBps, flattenGrossBps + 2 * feeBpsOf(position, hedgeName, hedge));
      }
      const bound = hedgeBound(position.direction, leadName, leadPrice, position.ratio, baseline, requiredEdgeBps);
      if (bound === null) return null;
      let [economic] = limitPrice(hedge, opposite(side), bound, 0);
      if (side === 'buy' ? economic > bound : economic < bound) [economic] = limitPrice(hedge, opposite(side), bound, 1);
      if (!(economic > 0)) return null;
      cap = tight(cap, economic);
    } else {
      const planned = leadName === 'a' ? position.plan.bLimit : position.plan.limit;
      if (planned === undefined || !Number.isFinite(planned) || !(planned > 0)) return null;
      cap = tight(cap, planned);
    }
    return cap > 0 ? cap : null;
  }
  const isRevertGuardOn = () => execSettings.revertMinNetBps > LIVE_EXEC_RANGES.revertMinNetBps[0];
  const isTightRevertTarget = (position: LivePosition): boolean => position.openMode !== 'parallel_ioc' && !position.singleLeg;
  const flattenFilledQty = (position: LivePosition, leg: LegName): number =>
    (position.orders ?? []).reduce((sum, item) => sum + (item.role === 'flatten' && item.leg === leg ? item.filledQty : 0), 0);
  const hasCloseFill = (position: LivePosition): boolean =>
    Boolean(position.orders?.some(item => (item.role === 'closeA' || item.role === 'closeB') && item.filledQty > 0))
    || position.a.exitQty - flattenFilledQty(position, 'a') > 1e-11
    || position.b.exitQty - flattenFilledQty(position, 'b') > 1e-11;
  function revertRoomBps(
    position: LivePosition,
    remLegs: readonly (readonly [LegName, LegInfo])[],
    quotes: ReadonlyMap<LegName, { bid: number; ask: number }>,
  ): number {
    let net = 0, gross = 0;
    for (const [name, info] of remLegs) {
      const leg = position[name], quote = quotes.get(name)!, remaining = remainingOf(leg), exit = leg.side === 'buy' ? quote.bid : quote.ask;
      net += (leg.side === 'buy' ? 1 : -1) * (leg.exitQuote + remaining * exit - leg.entryQuote) - leg.feesUsd - remaining * exit * feeBpsOf(position, name, info) / 10_000;
      gross += remaining * exit;
    }
    if (!(gross > 0) || !Number.isFinite(net)) return -Infinity;
    // 两腿各让 s 基点后净额少 gross × s：解出还能保住最低净额的 s。
    const room = (net - (position.strategy?.notionalUsd ?? gross / 2) * execSettings.revertMinNetBps / 10_000) / gross * 1e4;
    return Number.isFinite(room) ? room : -Infinity;
  }
  function saveCloseTransition(position: LivePosition, mutate: () => void, afterSave?: () => void, command?: DexCommandWrite): void {
    const prevState = position.state, prevReason = position.closeReason, prevSignalAt = position.closeSignalAt;
    const prevTries = position.tries, prevRetryAt = position.retryAt, prevWaitSince = position.waitSince, prevUpdatedAt = position.updatedAt;
    const prevPartialClose = position.partialClose ? { ...position.partialClose } : undefined;
    const prevRollingBounds = position.rollingUnwindBounds ? { ...position.rollingUnwindBounds } : undefined;
    mutate();
    try {
      writeDexChange(command, position.id, () => save(position));
      bumpStateEpoch();
      afterSave?.();
    } catch (error) {
      position.state = prevState;
      position.closeReason = prevReason;
      if (prevSignalAt === undefined) delete position.closeSignalAt; else position.closeSignalAt = prevSignalAt;
      if (prevPartialClose === undefined) delete position.partialClose; else position.partialClose = prevPartialClose;
      if (prevRollingBounds === undefined) delete position.rollingUnwindBounds; else position.rollingUnwindBounds = prevRollingBounds;
      position.tries = prevTries;
      position.retryAt = prevRetryAt;
      position.waitSince = prevWaitSince;
      position.updatedAt = prevUpdatedAt;
      throw error;
    }
  }
  function revertCloseBlock(position: LivePosition): string | null {
    if (position.state !== 'open' || !isRevertGuardOn() || position.singleLeg || hasCloseFill(position)) return null;
    if (now() < (revertCooldownUntil.get(position.id) ?? 0)) return '回归平仓保利冷却中';
    const a = legInfo(position, 'a'), b = legInfo(position, 'b');
    if (!a || !b) return '回归平仓缺少行情信息';
    const remLegs = ([['a', a], ['b', b]] as const).filter(([name, info]) => remainingOf(position[name]) >= stepOf(info) - 1e-12);
    if (remLegs.length === 2) {
      const qa = deps.quote(a), qb = deps.quote(b);
      if (!qa || !qb) return '回归平仓缺少报价';
      const room = revertRoomBps(position, remLegs, new Map<LegName, { bid: number; ask: number }>([['a', qa], ['b', qb]]));
      // parallel_ioc / wide 不压缩滑点，执行底线只要求 room >= 0；sequential tight 路径额外保留至少 1 bps 让步空间。
      const minRoom = isTightRevertTarget(position) ? REVERT_MIN_SLIPPAGE_BPS : 0;
      if (!Number.isFinite(room) || room < minRoom) return '回归平仓实时净利不足';
    }
    return null;
  }
  function abortRevertToOpen(position: LivePosition, why: string, cooldownMs = REVERT_ABORT_COOLDOWN_MS): void {
    if (position.pending || position.pendingB || hasCloseFill(position)) return;
    saveCloseTransition(position, () => {
      position.state = 'open';
      position.closeReason = null;
      delete position.closeSignalAt;
      delete position.partialClose;
      delete position.rollingUnwindBounds;
      position.tries = 0;
      position.retryAt = 0;
      position.waitSince = null;
    }, () => {
      revertCooldownUntil.set(position.id, now() + cooldownMs);
      log(`varlighter: 实盘 ${position.symbol} ${why}，退回持有状态`);
    });
  }
  const hasBalancedRemainingLegs = (position: LivePosition, a: LegInfo, b: LegInfo): boolean => {
    const remA = remainingOf(position.a), remB = remainingOf(position.b);
    const sA = stepOf(a), sB = stepOf(b);
    if (remA < sA - 1e-12 || remB < sB - 1e-12) return false;
    const coarseB = Math.max(sB, sA * position.ratio);
    return Math.abs(remA * position.ratio - remB) <= coarseB * 1.05;
  };
  function abortL2RollingUnwindToOpen(position: LivePosition, why: string): void {
    if (position.pending || position.pendingB) return;
    saveCloseTransition(position, () => {
      position.state = 'open';
      position.closeReason = null;
      delete position.closeSignalAt;
      delete position.partialClose;
      delete position.rollingUnwindBounds;
      position.tries = 0;
      position.retryAt = 0;
      position.waitSince = null;
    }, () => {
      pairStaggerCloseAt.set(position.symbol, now());
      log(`varlighter: 实盘 ${position.symbol} ${why}，退回持有状态`);
    });
  }
  /** 回补或平仓取不到报价：一分钟后告警，十分钟后交给人处理。返回 true 表示已转人工。 */
  function waitQuote(position: LivePosition, venue: LiveVenue): boolean {
    const since = position.waitSince ??= now();
    if (now() - since >= NO_QUOTE_STUCK_MS) { stuck(position, `${VENUE_NAMES[venue]} 一直取不到报价，剩余持仓平不掉`); return true; }
    if (now() - since >= NO_QUOTE_ALERT_MS) alert(`noquote:${position.id}`, `【DEX 价差实盘】${position.symbol} 要平仓但 ${VENUE_NAMES[venue]} 取不到报价，已等 ${Math.round((now() - since) / 1000)} 秒；持仓还在交易所，请核对行情流与配对是否被停用`);
    position.retryAt = now() + RETRY_MS;
    save(position);
    return false;
  }

  function netOf(position: LivePosition): number {
    let net = 0;
    // 只算已平掉的部分（正常平仓时就是全部）；人工结束的持仓里没平掉的那部分不计。
    for (const leg of [position.a, position.b]) net += (leg.qty > 0 ? (leg.side === 'buy' ? 1 : -1) * (leg.exitQuote - leg.entryQuote * Math.min(1, leg.exitQty / leg.qty)) : 0) - leg.feesUsd;
    return net;
  }
  /** 必须在改动出场数量与手续费之前调用。没有标记的旧持仓从 0 起算，升级前的减仓计入本日，不漏计。 */
  function markExitDay(position: LivePosition, time: number): void {
    const startMs = beijingDayStart(time);
    if (position.exitDay?.startMs === startMs) return;
    position.exitDay = { startMs, before: position.exitDay ? netOf(position) : 0 };
  }
  /** 未结清持仓当日减仓已实现的净额。 */
  function openExitNet(from: number): number {
    let net = 0;
    for (const position of active.values()) {
      if (!position.finishPending && position.exitDay?.startMs === from) net += netOf(position) - position.exitDay.before;
    }
    return net;
  }
  function finish(position: LivePosition, reason: string, note: string, command?: DexCommandWrite): boolean {
    const time = now();
    const previousNote = position.note, previousUpdatedAt = position.updatedAt;
    if (!position.finishPending) {
      const minCooldown = isRollingPosition(position) && (reason === 'revert' || reason === 'rolling_unwind')
        ? 1_000
        : position.strategy?.arb && (reason === 'revert' || reason === 'rolling_unwind')
          ? ARB_REVERT_MIN_COOLDOWN_MS
          : MIN_COOLDOWN_MS;
      const duration = reason === 'not_filled'
        ? (isL2BandPosition(position)
          ? Math.max(1_000, position.strategy?.clipPolicy?.clipCooldownMs ?? (deps.cooldownMs?.(position.symbol, reason) ?? 1_000))
          : Math.max(5_000, execSettings.notFilledCooldownSec * 1_000))
        : Math.max(minCooldown, deps.cooldownMs?.(position.symbol, reason) ?? 0);
      position.finishPending = { reason, note: note || position.note, at: time, cooldownUntil: time + duration };
      position.note = FINISH_WAIT_NOTE;
      unsavedFinishes.add(position);
      bumpStateEpoch();
    }
    const { finishPending, partialClose: _partialClose, rollingUnwindBounds: _rub, ...record } = position;
    const closed: LivePosition = { ...record, state: 'closed', closedAt: finishPending.at, updatedAt: time,
      closeReason: finishPending.reason, note: finishPending.note, netUsd: netOf(position), pending: null, pendingB: null, retryAt: 0 };
    if (reason === 'dismissed') {
      const unresolved = [position.pending, position.pendingB].filter((order): order is PendingOrder => !!order);
      if (unresolved.length) closed.dismissedOrders = unresolved;
    }
    const traded = closed.a.qty > 0 || closed.b.qty > 0, symbol = closed.symbol;
    let nextRuntime = runtime;
    if (closed.singleLeg || (traded && runtime.singles[symbol])) {
      nextRuntime = { ...runtime, singles: { ...runtime.singles }, paused: { ...runtime.paused } };
      if (closed.singleLeg) nextRuntime.singles[symbol] = (runtime.singles[symbol] ?? 0) + 1;
      else delete nextRuntime.singles[symbol];
    }
    const pause = closed.singleLeg && nextRuntime.singles[symbol] >= 2;
    if (pause) nextRuntime.paused[symbol] = '连续两次单腿';
    let cooldown: Record<string, number> = {};
    try {
      // 先单独持久化收尾意图，尤其是人工确认。终态事务中途退出后只重试结算。
      if (unsavedFinishes.has(position)) {
        writeDexChange(command, position.id, () => save(position));
        unsavedFinishes.delete(position);
      }
      flushPostSendFor(position);
      store.writeLiveTransaction(() => {
        store.saveLive(closed);
        if (nextRuntime !== runtime) store.setState(LIVE_RUNTIME_KEY, nextRuntime, time);
        const previous = store.state<Record<string, number>>(COOLDOWN_KEY) ?? {};
        cooldown = Object.fromEntries(Object.entries({ ...previous, [symbol]: finishPending.cooldownUntil })
          .filter(([key, end]) => parsePairKey(key) && Number.isFinite(end) && end > time));
        store.setState(COOLDOWN_KEY, cooldown, time);
        store.event(finishPending.at, 'live', symbol, traded
          ? `实盘平仓（${reason}）：净 ${fmt(closed.netUsd!, 2)} 美元${reason !== 'external' && (closed.a.estimated || closed.b.estimated) ? '（部分成交价按限价估）' : ''}${closed.note ? `，${closed.note}` : ''}`
          : `实盘未开成：${closed.note || reason}`);
        if (pause) store.event(finishPending.at, 'live', symbol, '连续两次单腿，已暂停这个配对的实盘');
      });
    } catch (error) {
      if (command && unsavedFinishes.delete(position)) {
        delete position.finishPending;
        position.note = previousNote;
        position.updatedAt = previousUpdatedAt;
        bumpStateEpoch();
        return false;
      }
      position.retryAt = time + RETRY_MS;
      if (!alerts.some(item => item.key === `finish:${position.id}`)) log(`varlighter: 实盘 ${symbol} 等待保存结算：${message(error)}`);
      finishAlert(position);
      return false;
    }
    runtime = nextRuntime;
    Object.assign(position, closed);
    delete position.finishPending;
    active.delete(position.id);
    bumpStateEpoch();
    hedgeFailSince.delete(position.id);
    revertCooldownUntil.delete(position.id);
    noteFirstLegMiss(position);
    closedCache = null;
    todayNetCache = null;
    const row = summaryRowOf(position);
    if (row) summary?.add(row);
    if (pause) alert(`paused:${symbol}:${position.id}`, `【DEX 价差实盘】${symbol} 连续两次单腿，已暂停这个配对的实盘；在实盘页恢复`);
    try { deps.onFinished?.(position, cooldown); } catch (error) { log(`varlighter: 实盘结束后的状态刷新失败：${message(error)}`); }
    try {
      const day = dayStart(now()), today = readTodayNetUsd(day);
      if (today <= -settings.limits.dailyLossUsd) alert(`loss:${day}`, `【DEX 价差实盘】当日已实现亏损 ${fmt(-today, 2)} 美元，达到上限 ${fmt(settings.limits.dailyLossUsd, 0)} 美元，今天不再开新仓`);
    } catch (error) { log(`varlighter: 实盘结算后读取当日盈亏失败：${message(error)}`); }
    return true;
  }

  /** 将载体执行单 P_exec 成交按比例缩放追加为旧切片平仓或新反向切片开仓遥测记录。 */
  function scaledL2Telemetry(
    orders: readonly LiveOrderTelemetry[] | undefined,
    leg: LegName,
    targetQty: number,
    roleOverride?: LiveOrderRole,
  ): LiveOrderTelemetry[] {
    if (!orders?.length || !(targetQty > 0)) return [];
    const matched = orders.filter(item => item.leg === leg && item.filledQty > 0 && item.role !== 'flatten');
    const totalFilled = matched.reduce((sum, item) => sum + item.filledQty, 0);
    if (!(totalFilled > 0)) return [];
    const scale = targetQty / totalFilled;
    return matched.map(item => ({
      ...item,
      ...(roleOverride && { role: roleOverride }),
      qty: item.qty * scale,
      filledQty: item.filledQty * scale,
    }));
  }

  /**
   * 原子结算 l2NetExec 载体单（cross_unwind / cross_zero_flip）：
   * - L095：先深度克隆并在纯内存算完所有切片分摊与反向新仓，再以单次 writeLiveTransaction 提交；
   * - 未跨零且已消化/清零时同一事务调用 deleteLive 删除载体单，杜绝虚假已平空行污染统计与收益。
   */
  function settleL2NetExec(position: LivePosition, abortNote?: string): boolean {
    const meta = position.l2NetExec;
    if (!meta) return false;
    const time = now();
    const a = legInfo(position, 'a'), b = legInfo(position, 'b');
    const stepA = a ? stepOf(a) : 1e-8, stepB = b ? stepOf(b) : 1e-8;
    const aDec = a?.market.sizeDecimals ?? null, bDec = b?.market.sizeDecimals ?? null;
    const execQtyA = roundQtyDecimals(Math.max(0, position.a.qty - position.a.exitQty), aDec);
    const execQtyB = roundQtyDecimals(Math.max(0, position.b.qty - position.b.exitQty), bDec);
    const netQuoteA = position.a.entryQuote - position.a.exitQuote;
    const netQuoteB = position.b.entryQuote - position.b.exitQuote;
    const totalFeeA = position.a.feesUsd;
    const totalFeeB = position.b.feesUsd;
    const targetPositions = meta.targets
      .map(spec => ({ spec, pos: active.get(spec.id) }))
      .filter((item): item is { spec: L2NetTarget; pos: LivePosition } => Boolean(item.pos));

    const reason = meta.closeReason ?? 'rolling_unwind';
    const isManual = reason === 'manual';
    const minCooldown = isRollingPosition(position)
      ? 1_000
      : Math.max(1_000, deps.cooldownMs?.(position.symbol, reason) ?? 1_000);
    const cooldownDuration = Math.max(
      minCooldown,
      position.strategy?.clipPolicy?.clipCooldownMs ?? (deps.cooldownMs?.(position.symbol, reason) ?? 1_000),
    );
    const cooldownUntil = time + cooldownDuration;

    const unlockCopy = (src: LivePosition): LivePosition => {
      const copy = structuredClone(src);
      delete copy.closingBy;
      if (copy.state === 'closing') {
        copy.state = 'open';
        copy.closeReason = null;
      }
      delete copy.closeSignalAt;
      delete copy.partialClose;
      delete copy.rollingUnwindBounds;
      copy.tries = 0;
      copy.retryAt = 0;
      copy.waitSince = null;
      copy.pending = null;
      delete copy.pendingB;
      copy.updatedAt = time;
      return copy;
    };
    const fallbackToClosing = (src: LivePosition): LivePosition => {
      const copy = unlockCopy(src);
      copy.state = 'closing';
      copy.closeReason = 'manual';
      copy.closeSignalAt = time;
      copy.tries = 0;
      copy.retryAt = 0;
      return copy;
    };

    const traded = position.a.qty > 0 || position.b.qty > 0;
    const noOrdersEverSent = !traded && !(position.orders?.some(order => !order.notSent));
    const isZeroExec = execQtyA < stepA / 2 && execQtyB < stepB / 2;
    const markSettleFinishPending = (noteText: string) => {
      position.finishPending ??= { reason, note: noteText, at: time, cooldownUntil };
      position.retryAt = time + RETRY_MS;
      bumpStateEpoch();
    };

    if (isZeroExec || !targetPositions.length) {
      // 仅解锁确实由本载体单加锁（closingBy === position.id）的目标切片，严禁撤销或抹除并发人工/Guardian 平仓及在途 pending（L084/L212/L229）。
      const lockedTargets = targetPositions.filter(item => item.pos.closingBy === position.id);
      const unlocked = lockedTargets.map(item => (isManual && lockedTargets.length > 0 ? fallbackToClosing(item.pos) : unlockCopy(item.pos)));
      const skipOpenStats = isManual && !traded;
      if ((noOrdersEverSent || skipOpenStats) && store.deleteLive) {
        flushPostSendFor(position);
        try {
          store.writeLiveTransaction(() => {
            for (const copy of unlocked) store.saveLive(copy);
            store.deleteLive!(position.id);
            if (isManual && unlocked.length > 0) {
              const reasonText = noOrdersEverSent ? '未发出' : '未成交';
              store.event(time, 'live', position.symbol, `一键平净仓汇总单${reasonText}，已转入 ${unlocked.length} 笔切片宽滑点平仓${abortNote ? `：${abortNote}` : ''}`);
            } else if (abortNote) {
              store.event(time, 'live', position.symbol, isManual ? `一键平净仓汇总单未成交：${abortNote}` : `实盘未开成：${abortNote}`);
            }
          });
        } catch (error) {
          markSettleFinishPending(abortNote || '协调单释放等待落盘');
          if (!alerts.some(item => item.key === `finish:${position.id}`)) log(`varlighter: 实盘 ${position.symbol} 协调单释放等待落盘：${message(error)}`);
          finishAlert(position);
          return false;
        }
        delete position.finishPending;
        for (const copy of unlocked) active.set(copy.id, copy);
        active.delete(position.id);
        bumpStateEpoch();
        hedgeFailSince.delete(position.id);
        revertCooldownUntil.delete(position.id);
        if (isManual && unlocked.length > 0) {
          dirty = true;
          kick();
        }
        return true;
      }
      const closeReason = traded ? 'single_leg' : 'not_filled';
      const note = isManual && unlocked.length > 0 && !traded
        ? (abortNote ? `${abortNote}，已转入逐片宽滑点平仓` : '一键平净仓汇总单未成交，已转入逐片宽滑点平仓')
        : (abortNote || position.note || (traded ? '协调单不对称成交已平回零' : '协调单未成交'));
      const { finishPending: _fp, partialClose: _pc, rollingUnwindBounds: _rub, l2NetExec: _meta, ...record } = structuredClone(position);
      const closed: LivePosition = {
        ...record,
        state: 'closed',
        closedAt: time,
        updatedAt: time,
        closeReason,
        note,
        netUsd: netOf(position),
        singleLeg: position.singleLeg || traded,
        pending: null,
        pendingB: null,
        retryAt: 0,
      };
      const symbol = closed.symbol;
      let nextRuntime = runtime;
      if (closed.singleLeg) {
        nextRuntime = { ...runtime, singles: { ...runtime.singles }, paused: { ...runtime.paused } };
        nextRuntime.singles[symbol] = (runtime.singles[symbol] ?? 0) + 1;
      }
      const pause = closed.singleLeg && nextRuntime.singles[symbol] >= 2;
      if (pause) nextRuntime.paused[symbol] = '连续两次单腿';
      let cooldown: Record<string, number> = {};
      flushPostSendFor(position);
      try {
        store.writeLiveTransaction(() => {
          for (const copy of unlocked) store.saveLive(copy);
          store.saveLive(closed);
          if (nextRuntime !== runtime) store.setState(LIVE_RUNTIME_KEY, nextRuntime, time);
          const previous = store.state<Record<string, number>>(COOLDOWN_KEY) ?? {};
          cooldown = skipOpenStats
            ? Object.fromEntries(Object.entries(previous).filter(([key, end]) => parsePairKey(key) && Number.isFinite(end) && end > time))
            : Object.fromEntries(Object.entries({ ...previous, [symbol]: cooldownUntil })
              .filter(([key, end]) => parsePairKey(key) && Number.isFinite(end) && end > time));
          if (!skipOpenStats) store.setState(COOLDOWN_KEY, cooldown, time);
          store.event(time, 'live', symbol, traded
            ? `实盘平仓（${closeReason}）：净 ${fmt(closed.netUsd!, 2)} 美元${closed.note ? `，${closed.note}` : ''}`
            : (skipOpenStats ? `一键平净仓汇总单未成交：${closed.note}` : `实盘未开成：${closed.note || closeReason}`));
          if (pause) store.event(time, 'live', symbol, '连续两次单腿，已暂停这个配对的实盘');
        });
      } catch (error) {
        markSettleFinishPending(note);
        if (!alerts.some(item => item.key === `finish:${position.id}`)) log(`varlighter: 实盘 ${symbol} 等待保存结算：${message(error)}`);
        finishAlert(position);
        return false;
      }
      delete position.finishPending;
      runtime = nextRuntime;
      for (const copy of unlocked) active.set(copy.id, copy);
      active.delete(position.id);
      bumpStateEpoch();
      hedgeFailSince.delete(position.id);
      revertCooldownUntil.delete(position.id);
      if (!skipOpenStats) noteFirstLegMiss(closed);
      closedCache = null;
      todayNetCache = null;
      if (!skipOpenStats) {
        const row = summaryRowOf(closed);
        if (row) summary?.add(row);
      }
      if (pause) alert(`paused:${symbol}:${closed.id}`, `【DEX 价差实盘】${symbol} 连续两次单腿，已暂停这个配对的实盘；在实盘页恢复`);
      try { deps.onFinished?.(closed, cooldown); } catch (error) { log(`varlighter: 实盘结束后的状态刷新失败：${message(error)}`); }
      if (isManual && unlocked.length > 0) {
        dirty = true;
        kick();
      }
      return true;
    }

    // 分支 Unwind / Flip：两阶段分摊，先算清全部旧片配额与精确跨零净剩余，再 100% 守恒拆分 quote 与手续费
    const plan = planL2NetAllocations(
      targetPositions.map(item => ({ remOldA: Math.max(0, remainingOf(item.pos.a)), remOldB: Math.max(0, remainingOf(item.pos.b)) })),
      execQtyA,
      execQtyB,
      position.ratio,
      stepA,
      stepB,
      aDec,
      bDec,
    );
    const allocs = targetPositions.map((item, index) => ({
      pos: item.pos,
      allocA: plan.allocs[index]?.allocA ?? 0,
      allocB: plan.allocs[index]?.allocB ?? 0,
    }));
    const { revA, revB, isReverse } = plan;

    if (!isReverse && (revA >= stepA * 0.99 || revB >= stepB * 0.99)) {
      stuck(position, `协调单结算余量不守恒（A 余 ${fmt(revA, 6)}，B 余 ${fmt(revB, 6)}）`);
      return false;
    }

    const updatedTargets: LivePosition[] = [];
    const closedTargets: LivePosition[] = [];
    const openedTargets: LivePosition[] = [];
    let usedQuoteA = 0, usedQuoteB = 0, usedFeeA = 0, usedFeeB = 0;
    const lastAllocIndex = allocs.findLastIndex(item => item.allocA > 0 || item.allocB > 0);

    for (let index = 0; index < allocs.length; index++) {
      const { pos, allocA, allocB } = allocs[index]!;
      const cCopy = unlockCopy(pos);
      if (allocA <= 0 && allocB <= 0) {
        if (isManual) {
          cCopy.state = 'closing';
          cCopy.closeReason = 'manual';
          cCopy.closeSignalAt = time;
          cCopy.tries = 0;
          cCopy.retryAt = 0;
        }
        openedTargets.push(cCopy);
        updatedTargets.push(cCopy);
        continue;
      }

      const isFinalPiece = !isReverse && index === lastAllocIndex;
      const fracA = isFinalPiece ? null : (execQtyA > 0 ? allocA / execQtyA : 0);
      const fracB = isFinalPiece ? null : (execQtyB > 0 ? allocB / execQtyB : 0);
      const addQuoteA = fracA === null ? netQuoteA - usedQuoteA : netQuoteA * fracA;
      const addQuoteB = fracB === null ? netQuoteB - usedQuoteB : netQuoteB * fracB;
      const addFeeA = fracA === null ? totalFeeA - usedFeeA : totalFeeA * fracA;
      const addFeeB = fracB === null ? totalFeeB - usedFeeB : totalFeeB * fracB;
      usedQuoteA += addQuoteA;
      usedQuoteB += addQuoteB;
      usedFeeA += addFeeA;
      usedFeeB += addFeeB;

      markExitDay(cCopy, time);
      cCopy.a.exitQty = Math.min(cCopy.a.qty, cCopy.a.exitQty + allocA);
      cCopy.a.exitQuote += addQuoteA;
      cCopy.a.feesUsd += addFeeA;
      cCopy.b.exitQty = Math.min(cCopy.b.qty, cCopy.b.exitQty + allocB);
      cCopy.b.exitQuote += addQuoteB;
      cCopy.b.feesUsd += addFeeB;
      if (position.a.estimated) cCopy.a.estimated = true;
      if (position.b.estimated) cCopy.b.estimated = true;
      const scaledCloseOrders = [
        ...scaledL2Telemetry(position.orders, 'a', allocA, 'closeA'),
        ...scaledL2Telemetry(position.orders, 'b', allocB, 'closeB'),
      ];
      if (scaledCloseOrders.length) (cCopy.orders ??= []).push(...scaledCloseOrders);

      const fullyClosed = remainingOf(cCopy.a) < stepA / 2 && remainingOf(cCopy.b) < stepB / 2;
      if (fullyClosed) {
        cCopy.state = 'closed';
        cCopy.closeReason = reason;
        cCopy.closedAt = time;
        cCopy.netUsd = netOf(cCopy);
        closedTargets.push(cCopy);
      } else {
        if (isManual) {
          cCopy.state = 'closing';
          cCopy.closeReason = 'manual';
          cCopy.closeSignalAt = time;
          cCopy.tries = 0;
          cCopy.retryAt = 0;
        }
        openedTargets.push(cCopy);
      }
      updatedTargets.push(cCopy);
    }

    const hadSingleLeg = Boolean(position.singleLeg);
    if (!isReverse && hadSingleLeg && closedTargets.length) {
      closedTargets[closedTargets.length - 1]!.singleLeg = true;
    }

    let pNew: LivePosition | null = null;
    if (isReverse) {
      pNew = structuredClone(position);
      delete pNew.l2NetExec;
      delete pNew.hedge;
      delete pNew.partialClose;
      delete pNew.rollingUnwindBounds;
      delete pNew.closeSignalAt;
      delete pNew.finishPending;
      delete pNew.exitDay;
      pNew.state = 'open';
      pNew.step = 'settle';
      pNew.singleLeg = false;
      pNew.openedAt = time;
      pNew.updatedAt = time;
      pNew.closedAt = null;
      pNew.closeReason = null;
      pNew.pending = null;
      delete pNew.pendingB;
      pNew.tries = 0;
      pNew.retryAt = 0;
      pNew.waitSince = null;
      pNew.a.qty = revA;
      pNew.a.exitQty = 0;
      pNew.a.exitQuote = 0;
      pNew.a.entryQuote = netQuoteA - usedQuoteA;
      pNew.a.feesUsd = Math.max(0, totalFeeA - usedFeeA);
      pNew.b.qty = revB;
      pNew.b.exitQty = 0;
      pNew.b.exitQuote = 0;
      pNew.b.entryQuote = netQuoteB - usedQuoteB;
      pNew.b.feesUsd = Math.max(0, totalFeeB - usedFeeB);
      pNew.plan = { ...pNew.plan, qty: revA, ...(pNew.plan.bQty !== undefined && { bQty: revB }) };
      if (pNew.strategy) {
        pNew.strategy = {
          ...pNew.strategy,
          notionalUsd: Math.round(Math.max(pNew.a.entryQuote, pNew.b.entryQuote) * 100) / 100,
        };
      }
      const pOrders = [
        ...scaledL2Telemetry(position.orders, 'a', revA),
        ...scaledL2Telemetry(position.orders, 'b', revB),
      ];
      pNew.orders = pOrders.length ? pOrders : undefined;
    }

    const symbol = position.symbol;
    let nextRuntime = runtime;
    const anySingleLeg = hadSingleLeg || closedTargets.some(c => c.singleLeg);
    const anyCleanClosed = closedTargets.some(c => !c.singleLeg && (c.a.qty > 0 || c.b.qty > 0));
    if (anySingleLeg || (anyCleanClosed && runtime.singles[symbol])) {
      nextRuntime = { ...runtime, singles: { ...runtime.singles }, paused: { ...runtime.paused } };
      if (anySingleLeg) {
        const inc = Math.max(1, closedTargets.filter(c => c.singleLeg).length);
        nextRuntime.singles[symbol] = (runtime.singles[symbol] ?? 0) + inc;
      } else {
        delete nextRuntime.singles[symbol];
      }
    }
    const pause = anySingleLeg && nextRuntime.singles[symbol] >= 2;
    if (pause) nextRuntime.paused[symbol] = '连续两次单腿';

    let cooldown: Record<string, number> = {};
    const fallbackClosedCarrier: LivePosition | null = !isReverse && !store.deleteLive
      ? {
          ...structuredClone(position),
          l2NetExec: undefined,
          exitDay: undefined,
          state: 'closed',
          closedAt: time,
          updatedAt: time,
          closeReason: 'not_filled',
          netUsd: 0,
          pending: null,
          pendingB: null,
          a: { ...position.a, qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0 },
          b: { ...position.b, qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0 },
          note: '跨片平仓已完成，载体已归零移除',
        }
      : null;

    flushPostSendFor(position);
    try {
      store.writeLiveTransaction(() => {
        for (const copy of updatedTargets) store.saveLive(copy);
        if (pNew) store.saveLive(pNew);
        else if (store.deleteLive) store.deleteLive(position.id);
        else if (fallbackClosedCarrier) store.saveLive(fallbackClosedCarrier);
        if (nextRuntime !== runtime) store.setState(LIVE_RUNTIME_KEY, nextRuntime, time);
        const previous = store.state<Record<string, number>>(COOLDOWN_KEY) ?? {};
        cooldown = Object.fromEntries(Object.entries({ ...previous, [symbol]: cooldownUntil })
          .filter(([key, end]) => parsePairKey(key) && Number.isFinite(end) && end > time));
        store.setState(COOLDOWN_KEY, cooldown, time);
        for (const closed of closedTargets) {
          store.event(time, 'live', symbol, isManual
            ? `实盘一键平净仓（manual）：净 ${fmt(closed.netUsd!, 2)} 美元`
            : `实盘跨片平仓（${reason}）：净 ${fmt(closed.netUsd!, 2)} 美元`);
        }
        if (isManual && openedTargets.length > 0) {
          store.event(time, 'live', symbol, `一键平净仓剩余 ${openedTargets.length} 笔尾量，已转入宽滑点平仓重试`);
        }
        if (pNew) {
          store.event(time, 'live', symbol, `实盘一枪跨零翻仓：反向新仓 ${VENUE_NAMES[pNew.a.venue]} ${pNew.a.side === 'buy' ? '买' : '卖'} ${fmt(pNew.a.qty, 6)}，${VENUE_NAMES[pNew.b.venue]} ${pNew.b.side === 'buy' ? '买' : '卖'} ${fmt(pNew.b.qty, 6)}`);
        }
        if (hadSingleLeg && closedTargets.every(c => !c.singleLeg)) {
          store.event(time, 'live', symbol, '实盘协调单经历不对称单腿修复后已归稳，已计入连续单腿统计');
        }
        if (pause) store.event(time, 'live', symbol, '连续两次单腿，已暂停这个配对的实盘');
      });
    } catch (error) {
      markSettleFinishPending(abortNote || '协调结算等待保存');
      if (!alerts.some(item => item.key === `finish:${position.id}`)) log(`varlighter: 实盘 ${symbol} 等待保存协调结算：${message(error)}`);
      finishAlert(position);
      return false;
    }

    delete position.finishPending;
    runtime = nextRuntime;
    for (const copy of openedTargets) active.set(copy.id, copy);
    for (const closed of closedTargets) {
      active.delete(closed.id);
      hedgeFailSince.delete(closed.id);
      revertCooldownUntil.delete(closed.id);
      closedCache = null;
      todayNetCache = null;
      const row = summaryRowOf(closed);
      if (row) summary?.add(row);
      try { deps.onFinished?.(closed, cooldown); } catch (error) { log(`varlighter: 实盘结束后的状态刷新失败：${message(error)}`); }
    }
    if (pNew) {
      active.set(pNew.id, pNew);
    } else {
      active.delete(position.id);
    }
    bumpStateEpoch();
    if (isManual && openedTargets.length > 0) {
      dirty = true;
      kick();
    }
    hedgeFailSince.delete(position.id);
    revertCooldownUntil.delete(position.id);
    pairStaggerCloseAt.set(symbol, time);
    if (pause) alert(`paused:${symbol}:${position.id}`, `【DEX 价差实盘】${symbol} 连续两次单腿，已暂停这个配对的实盘；在实盘页恢复`);
    try {
      const day = dayStart(now()), today = readTodayNetUsd(day);
      if (today <= -settings.limits.dailyLossUsd) alert(`loss:${day}`, `【DEX 价差实盘】当日已实现亏损 ${fmt(-today, 2)} 美元，达到上限 ${fmt(settings.limits.dailyLossUsd, 0)} 美元，今天不再开新仓`);
    } catch (error) { log(`varlighter: 实盘结算后读取当日盈亏失败：${message(error)}`); }
    return true;
  }
  function stuck(position: LivePosition, reason: string): void {
    position.state = 'stuck'; position.note = reason.slice(0, 200);
    bumpStateEpoch();
    // 落库失败也要停下并告警（告警在内存里，库坏了也发得出去）。
    try { save(position); } catch (error) { log(`varlighter: 实盘 ${position.symbol} 转人工时保存失败：${message(error)}`); }
    event(position.symbol, `实盘持仓需要人工处理：${reason}`);
    stuckAlert(position);
    halt(`${title(position)} 需要人工处理：${reason}`);
  }

  function apply(position: LivePosition, slot: 'pending' | 'pendingB', pending: PendingOrder, outcome: Extract<OrderOutcome, { kind: 'done' }>, info: LegInfo, confirmSourceFallback: OrderConfirmSource | 'account', prePlaceMs = 0): void {
    // 成交量超过委托量的回报在进来之前已被拦下，这里把容差内的零头收齐。
    const leg = position[pending.leg], filled = Math.max(0, Math.min(outcome.filledQty, pending.qty));
    if (pending.accountIndex !== undefined && leg.accountIndex === undefined) {
      leg.accountIndex = pending.accountIndex;
    }
    const price = outcome.avgPrice ?? pending.limit;
    if (filled > 0) {
      if (outcome.avgPrice === null) leg.estimated = true;
      if (pending.purpose === 'open' || pending.purpose === 'hedge') { leg.qty += filled; leg.entryQuote += filled * price; }
      else { markExitDay(position, now()); leg.exitQty += filled; leg.exitQuote += filled * price; }
      leg.feesUsd += filled * price * feeBpsOf(position, pending.leg, info) / 10_000;
      if (leg.venue === 'entropy') {
        try { deps.onEntropyFill?.(); } catch (error) { log(`varlighter: 实盘触发 Entropy 成本同步失败：${message(error)}`); }
      }
    }
    const confirmAt = outcome.confirmAt ?? now();
    const slippageBps = filled > 0 && pending.expectedPrice && pending.expectedPrice > 0
      ? (pending.side === 'buy' ? price - pending.expectedPrice : pending.expectedPrice - price) / pending.expectedPrice * 1e4
      : null;
    const isNotSent = outcome.notSent === true && filled === 0;
    (position.orders ??= []).push({
      role: orderRoleOf(pending),
      leg: pending.leg,
      venue: leg.venue,
      ...(pending.accountIndex !== undefined ? { accountIndex: pending.accountIndex } : {}),
      side: pending.side,
      clientId: pending.clientId,
      qty: pending.qty,
      filledQty: filled,
      expectedPrice: pending.expectedPrice ?? null,
      limitPrice: pending.limit,
      avgPrice: outcome.avgPrice,
      slippageBps,
      signalAt: pending.signalAt ?? null,
      sentAt: pending.sentAt,
      ackAt: outcome.ackAt ?? null,
      confirmAt,
      confirmSource: outcome.confirmSource ?? confirmSourceFallback,
      status: outcome.note,
      ...(isNotSent && { notSent: true as const }),
      ...(outcome.prepMs !== undefined && { prepMs: outcome.prepMs + prePlaceMs }),
      ...(outcome.httpMs !== undefined && { httpMs: outcome.httpMs }),
      ...(outcome.totalMs !== undefined && { totalMs: outcome.totalMs + prePlaceMs }),
      ...(outcome.submitTransport !== undefined && { submitTransport: outcome.submitTransport }),
    });
    if (isNotSent && !position.note) {
      position.note = outcome.note;
    }
    position[slot] = null;
    lastOperationAt = now();
    // 落库失败不往外抛：单已经发出并成交，往外抛会被当成「没发出」退回进度、再发一遍。内存里已经记了这笔成交，下一次保存会补上；
    // 进程此刻退出的话库里还留着 pending，重启后重新查一次，不会重发也不会记两遍（L212）。
    try { save(position); } catch (error) { log(`varlighter: 实盘 ${position.symbol} 记成交时保存失败，下一次保存补上：${message(error)}`); }
    log(`varlighter: 实盘 ${position.symbol} ${VENUE_NAMES[leg.venue]} ${pending.purpose} ${pending.side} ${pending.qty}：成交 ${filled}，${outcome.note}`);
  }

  interface SendSpec { slot: 'pending' | 'pendingB'; info: LegInfo; order: Omit<PendingOrder, 'clientId' | 'sentAt'>; requireHedgeAgent?: () => void; openGuard?: boolean; rollingGuard?: boolean }
  function bindingProblem(position: LivePosition, keys: LiveKeys): string | null {
    for (const name of ['a', 'b'] as const) {
      const leg = position[name];
      const original = leg.accountHash;
      if (original && !keys[keyVenueOf(leg.venue, keys)]) return '交易凭据已不在，无法继续下单';
      if (!original || accountHashOf(leg.venue, keys) !== original) return `${VENUE_NAMES[leg.venue]} 原账户指纹缺失或与当前凭据不符，请核对原账户的订单与持仓后人工结清`;
      const current = deps.pairOf(position.symbol)?.[name];
      if (current && leg.market && (current.venue !== leg.venue || current.market.id !== leg.market.id || current.market.symbol !== leg.market.symbol || current.market.coin !== leg.market.coin)) return '配对市场与原订单不符，请核对并人工结清';
    }
    for (const order of [position.pending, position.pendingB]) {
      if (order && order.accountHash !== position[order.leg].accountHash) return '在途订单缺少原账户归属，请按自编号核对后人工结清';
    }
    return null;
  }
  /** 原子持久化一到两笔意图后发出（平仓或并发 IOC 开仓双腿并发，顺序开仓单腿发送）；任一腿返回 unknown 时保留对应槽位等下一轮查单。 */
  async function sendBatch(position: LivePosition, specs: readonly SendSpec[], beforeCommit?: () => void, rollback?: () => void, extraPositions?: readonly LivePosition[]): Promise<boolean> {
    const tBatchStart = deps.monoNow?.();
    const batchFast = syncOpenFast && !syncOpenFast.yielded && syncOpenFast.position === position && syncOpenFast.epoch === stateEpoch ? syncOpenFast : null;
    const keys = batchFast ? batchFast.keys : deps.keys.read().keys;
    if (!batchFast) {
      const binding = bindingProblem(position, keys);
      if (binding) { stuck(position, binding); return false; }
      for (const spec of specs) {
        const venue = position[spec.order.leg].venue;
        if (!keys[keyVenueOf(venue, keys)]) throw new NotSentError(`${VENUE_NAMES[venue]} 的凭据已不在`);
      }
    }
    // 服务正在停止：不落意图、不发（信号已经中止，发出去也只会被记成结果未知）。
    if (deps.stopped?.()) throw new NotSentError('服务正在停止');
    const at = now();
    const prevLastClientId = lastClientId;
    const committed = specs.map(spec => {
      const nextId = Math.max(lastClientId + 1, at);
      if (nextId > LIVE_CLIENT_ID_MAX) {
        lastClientId = prevLastClientId;
        throw new NotSentError('双腿实盘委托自编号已超出安全号段上限');
      }
      lastClientId = nextId;
      const inheritedAccountIndex = spec.order.accountIndex ?? position[spec.order.leg].accountIndex;
      const pend: PendingOrder = {
        ...spec.order,
        accountHash: position[spec.order.leg].accountHash,
        ...(inheritedAccountIndex !== undefined ? { accountIndex: inheritedAccountIndex } : {}),
        clientId: nextId,
        sentAt: at,
      };
      return { ...spec, venue: position[spec.order.leg].venue, pend };
    });
    runtime.lastClientId = lastClientId;
    const beforePending = position.pending, beforePendingB = position.pendingB ?? null, beforeUpdated = position.updatedAt;
    const epochBeforeCommit = stateEpoch;
    beforeCommit?.();
    if (batchFast && epochBeforeCommit === batchFast.epoch && stateEpoch !== epochBeforeCommit) {
      batchFast.epoch = stateEpoch;
    }
    for (const entry of committed) position[entry.slot] = entry.pend;
    position.updatedAt = at;
    try {
      const writeIntent = () => {
        if (store.saveLiveIntent) store.saveLiveIntent(LIVE_RUNTIME_KEY, runtime, position, at);
        else { store.setState(LIVE_RUNTIME_KEY, runtime, at); store.saveLive(position); }
      };
      if (extraPositions?.length) {
        store.writeLiveTransaction(() => {
          writeIntent();
          for (const extra of extraPositions) store.saveLive(extra);
        });
      } else {
        writeIntent();
      }
      unsavedDrafts.delete(position);
    } catch (error) {
      position.pending = beforePending;
      if (beforePendingB === null) delete position.pendingB;
      else position.pendingB = beforePendingB;
      position.updatedAt = beforeUpdated;
      rollback?.();
      // 首笔草稿合并省掉的前置落库在此补救：确保落不了 pending 意图时回滚成无 pending 草稿供下轮重试（#9）。
      if (unsavedDrafts.has(position)) {
        try { save(position); } catch { /* 外层处理 */ }
      }
      throw new NotSentError(`保存下单意图失败：${message(error)}`);
    }
    const tPlaceStart = deps.monoNow?.();
    const prePlaceMs = tBatchStart !== undefined && tPlaceStart !== undefined
      ? Math.max(0, Math.round(tPlaceStart - tBatchStart))
      : 0;
    // 启动 place/placeBatch 后、等待回包前记录订单关联。
    const linkOrders = () => {
      for (const entry of committed) {
        if (entry.venue === 'entropy' && deps.onOrderSent) {
          try {
            deps.onOrderSent({ venue: entry.venue, address: keys.entropy!.address, cloid: cloidOf(entry.pend.clientId), positionId: position.id, purpose: entry.pend.purpose, leg: entry.info, assumedFeeBps: feeBpsOf(position, entry.pend.leg, entry.info), at: entry.pend.sentAt });
          } catch (error) {
            log(`varlighter: 实盘保存 Entropy 订单关联失败：${message(error)}`);
          }
        }
      }
    };
    // 目录、Agent 与传输排队都可能晚于规划。仅双腿平衡的机会减仓检查最新行情和原 IOC 上限；
    // 已升级紧急减仓或单腿先成交后的失衡修复不能被开仓条件挡住（L084）。
    const guardRollingUnwind = () => {
      if (!committed[0]?.rollingGuard || position.closeReason !== 'rolling_unwind' || committed.length < 2) return;
      const [a, b] = committed;
      const problem = l2QuoteLagProblem(a.info, b.info)
        ?? quoteProblem(a.info, a.pend.side, a.pend.limit)
        ?? quoteProblem(b.info, b.pend.side, b.pend.limit);
      if (problem) throw new Error(problem);
    };
    const runSyncFastGuard = (fast: SyncOpenFastPath, openGuards: readonly (typeof committed[number])[]) => {
      if (deps.stopped?.()) throw new Error('服务正在停止');
      if (fast.epoch !== stateEpoch || active.get(position.id) !== position) throw new Error('发送前交易状态已变化');
      // 同栈 withSyncSnapshot 边界（L207）：同进程 write()/set()/remove() 会立即失效并返回新对象；跨进程删文件在下一次同步栈边界生效。
      if (deps.keys.read().keys !== fast.keys) throw new Error('发送前交易凭据已变化');
      if (fast.deadlineAt !== null && now() > fast.deadlineAt) {
        throw new Error(signalLagProblem(openGuards[0]?.pend.signalAt ?? position.openedAt) ?? '开仓信号已超过有效期');
      }
      if (fast.deadlineMono !== null && deps.monoNow && deps.monoNow() > fast.deadlineMono) {
        throw new Error('开仓信号已超过有效期');
      }
      for (const entry of openGuards) entry.requireHedgeAgent?.();
    };
    let anyPassedBeforeSend = false;
    // 发包前意图已落库；置位 inFlightDispatch 告知 commit() 的 finally 不得在异步执行器前置 await 挂起前抢跑补写。
    // 注：真实异步执行器（orders.ts / entropy-exec.ts / lighter-private.ts）在 beforeSend 前存在前置 await（如 indexOfDex / verifyAgent / nextNonce / getSigner），
    // 故 kick() 返回后 syncOpenFast 已置 yielded=true，真实异步路径的 batchGuard/beforeSend 会 fail-safe 回退为完整实时复核（L091/L100/L207）。
    const hookForDispatch = positionPostSend.get(position);
    if (hookForDispatch) hookForDispatch.inFlightDispatch = true;
    let dispatch: ReturnType<typeof startCommittedOrders<typeof committed[number]>>;
    try {
      dispatch = startCommittedOrders(committed, {
        keys,
        traderFor: venue => deps.trader(venue, keys),
        signalFor: deps.signalFor,
        onDispatched: () => flushPostSendFor(position),
        onUnconfirmed(entry, outcome) {
          if (position[entry.slot] === entry.pend) recordEvidence(position, entry.pend, outcome);
        },
        batchGuard() {
          const openEntries = committed.filter(entry => entry.openGuard), firstOpen = openEntries[0];
          return () => {
            // 仅同一同步直通栈内允许零 I/O 轻量守卫；一旦跨 await/排队则自动回退完整实时复核（L091/L100/L207）。
            if (batchFast && !batchFast.yielded && syncOpenFast === batchFast) {
              runSyncFastGuard(batchFast, openEntries);
              return;
            }
            const current = deps.keys.read().keys;
            if (bindingProblem(position, current)) throw new Error('发送前交易凭据已变化');
            for (const entry of committed) {
              const prevCred = keyVenueOf(entry.venue, keys), nextCred = keyVenueOf(entry.venue, current);
              if (prevCred !== nextCred || current[nextCred]?.privateKey !== keys[prevCred]?.privateKey) {
                throw new Error('发送前交易凭据已变化');
              }
            }
            if (deps.stopped?.()) throw new Error('服务正在停止');
            guardRollingUnwind();
            if (firstOpen) {
              for (const entry of openEntries) {
                if (isHyperliquidVenue(entry.venue)) {
                  const prevCred = keyVenueOf(entry.venue, keys), nextCred = keyVenueOf(entry.venue, current);
                  if (prevCred !== nextCred || current[nextCred]?.privateKey !== keys[prevCred]?.privateKey) throw new Error('发送前 Hyperliquid 授权凭据已变化');
                }
                entry.requireHedgeAgent?.();
              }
              const changed = signalLagProblem(firstOpen.pend.signalAt ?? position.openedAt) ?? firstLegProblem(position);
              if (changed) throw new Error(changed);
            }
          };
        },
        beforeSend(entry) {
          if (batchFast && !batchFast.yielded && syncOpenFast === batchFast) {
            runSyncFastGuard(batchFast, entry.openGuard ? [entry] : []);
            anyPassedBeforeSend = true;
            return;
          }
          const current = deps.keys.read().keys;
          const prevCred = keyVenueOf(entry.venue, keys), nextCred = keyVenueOf(entry.venue, current);
          if (bindingProblem(position, current) || prevCred !== nextCred || current[nextCred]?.privateKey !== keys[prevCred]?.privateKey) throw new Error('发送前交易凭据已变化');
          if (deps.stopped?.()) throw new Error('服务正在停止');
          if (!anyPassedBeforeSend) guardRollingUnwind();
          if (entry.openGuard) {
            for (const venue of [position.a.venue, position.b.venue]) {
              if (!isHyperliquidVenue(venue)) continue;
              const hlPrev = keyVenueOf(venue, keys), hlNext = keyVenueOf(venue, current);
              if (hlPrev !== hlNext || current[hlNext]?.privateKey !== keys[hlPrev]?.privateKey) throw new Error('发送前 Hyperliquid 授权凭据已变化');
            }
            entry.requireHedgeAgent?.();
            if (!anyPassedBeforeSend) {
              const changed = signalLagProblem(entry.pend.signalAt ?? position.openedAt) ?? firstLegProblem(position);
              if (changed) throw new Error(changed);
            }
          }
          anyPassedBeforeSend = true;
        },
      });
    } catch (error) {
      flushPostSendFor(position);
      throw error;
    }
    linkOrders();
    let anyUnknown = false;
    try {
      if (dispatch.mode === 'batch') {
        try {
          const rawOutcomes = await dispatch.response;
          if (!Array.isArray(rawOutcomes) || rawOutcomes.length !== committed.length) {
            anyUnknown = true;
            log(`varlighter: 实盘 ${position.symbol} 批量下单回报数量不符（按结果未知处理）`);
          } else {
            for (const [index, entry] of committed.entries()) {
              const outcome = validateOrderOutcome(rawOutcomes[index]!, entry.pend, entry.info);
              if (outcome.kind === 'unknown') {
                recordEvidence(position, entry.pend, outcome, true);
                anyUnknown = true;
                log(`varlighter: 实盘 ${position.symbol} ${VENUE_NAMES[entry.venue]} 的单结果未知：${outcome.reason}`);
                continue;
              }
              apply(position, entry.slot, entry.pend, outcome, entry.info, 'sync', prePlaceMs);
            }
          }
        } catch (error) {
          anyUnknown = true;
          log(`varlighter: 实盘 ${position.symbol} 批量下单异常（按结果未知处理）：${message(error)}`);
        }
      } else {
        const settled = await Promise.allSettled(dispatch.responses);
        for (const [index, result] of settled.entries()) {
          const entry = committed[index]!;
          if (result.status === 'rejected') {
            anyUnknown = true;
            log(`varlighter: 实盘 ${position.symbol} ${VENUE_NAMES[entry.venue]} 下单异常（按结果未知处理）：${message(result.reason)}`);
            continue;
          }
          const outcome = result.value;
          if (outcome.kind === 'unknown') {
            recordEvidence(position, entry.pend, outcome, true);
            anyUnknown = true;
            log(`varlighter: 实盘 ${position.symbol} ${VENUE_NAMES[entry.venue]} 的单结果未知：${outcome.reason}`);
            continue;
          }
          apply(position, entry.slot, entry.pend, outcome, entry.info, 'sync', prePlaceMs);
        }
      }
    } finally {
      // 兜底：若替身未调 onDispatched、beforeSend 拦截或 socket.send 同步抛错，在结清前仍补写且至多一次（L212）。
      flushPostSendFor(position);
    }
    if (anyUnknown) {
      for (const entry of committed) {
        if (entry.pend.accountIndex !== undefined && position[entry.pend.leg].accountIndex === undefined) {
          position[entry.pend.leg].accountIndex = entry.pend.accountIndex;
        }
      }
      position.retryAt = now() + 2_000;
      try { save(position); } catch { /* pending 槽位已先落库 */ }
      return false;
    }
    return true;
  }

  /** 发一笔单：先落意图，再发送。返回 false 表示结果未知（pending 留着，下一轮去查）。 */
  async function send(position: LivePosition, info: LegInfo, order: Omit<PendingOrder, 'clientId' | 'sentAt'>, beforeCommit?: () => void, rollback?: () => void, requireHedgeAgent?: () => void, openGuard = false): Promise<boolean> {
    return sendBatch(position, [{ slot: 'pending', info, order, requireHedgeAgent, openGuard }], beforeCommit, rollback);
  }
  /** 记录里（不含这笔在途的单）某场所某代码应有的带符号持仓（仅本执行器）。 */
  function selfExpected(venue: LiveVenue, symbol: string): number {
    let total = 0;
    for (const position of active.values()) for (const leg of [position.a, position.b]) if (leg.venue === venue && leg.symbol === symbol) total += (leg.side === 'buy' ? 1 : -1) * remainingOf(leg);
    return total;
  }
  function expected(venue: LiveVenue, symbol: string): number {
    return selfExpected(venue, symbol)
      + (venue === 'entropy' ? deps.otherExpectedEntropy?.(symbol) ?? 0 : 0)
      + (deps.otherExpectedPosition?.(venue, symbol) ?? 0);
  }
  const actual = (snapshot: AccountSnapshot, symbol: string) => snapshot.positions.filter(item => item.symbol === symbol).reduce((sum, item) => sum + item.size, 0);

  /** 原单查无必须同时满足分片账与总账，缺归属或缺账时不能用合计值判空。 */
  function recoveryPositionDelta(snapshot: AccountSnapshot, keys: LiveKeys, pending: PendingOrder, leg: LiveLeg, info: LegInfo): number | null {
    const { venue, symbol } = leg;
    if (venue === 'lighter' || venue === 'rh') {
      const account = keys[venue];
      if (!account) return null;
      const indices = lighterKeyAccountIndices(account);
      if (indices.length > 1) {
        const rows = snapshot.lighterShardPositions;
        if (pending.accountIndex === undefined || !indices.includes(pending.accountIndex)
          || (leg.accountIndex !== undefined && leg.accountIndex !== pending.accountIndex)
          || !rows || snapshot.lighterShardCount !== indices.length || Object.keys(rows).length !== indices.length
          || !indices.every(index => Array.isArray(rows[index]))) return null;
        // 其他引擎占用只有场所总量，不能分摊到本单子账户。保留原号，等待独立终态。
        if (deps.externalBlock?.(venue, symbol, { reduceOnly: true }) || (deps.otherExpectedPosition?.(venue, symbol) ?? 0) !== 0) return null;
        const expectedByShard = new Map<number, number>();
        for (const position of active.values()) for (const held of [position.a, position.b]) {
          if (held.venue !== venue || held.symbol !== symbol || remainingOf(held) === 0) continue;
          const index = held.accountIndex;
          if (index === undefined || !indices.includes(index) || held.accountHash !== pending.accountHash) return null;
          const signed = (held.side === 'buy' ? 1 : -1) * remainingOf(held);
          expectedByShard.set(index, (expectedByShard.get(index) ?? 0) + signed);
        }
        for (const index of indices) {
          const matching = rows[index]!.filter(item => item.symbol === symbol || item.marketId === info.market.id);
          if (matching.length > 1 || matching.some(item => item.symbol !== symbol || (item.marketId != null && item.marketId !== info.market.id))) return null;
          const delta = (matching[0]?.size ?? 0) - (expectedByShard.get(index) ?? 0);
          if (!Number.isFinite(delta) || Math.abs(delta) > stepOf(info) / 2) return delta;
        }
      }
    }
    return actual(snapshot, symbol) - expected(venue, symbol);
  }

  function hasSiblingAmbiguousOnLeg(position: LivePosition, venue: LiveVenue, symbol: string): boolean {
    for (const other of active.values()) {
      if (other.id === position.id || other.state === 'closed') continue;
      const sharesLeg = (other.a.venue === venue && other.a.symbol === symbol)
        || (other.b.venue === venue && other.b.symbol === symbol);
      if (!sharesLeg) continue;
      if (other.state === 'stuck' || other.pending !== null || (other.pendingB ?? null) !== null) return true;
    }
    return false;
  }

  /** 查已有的订单，登记已确认成交。超时先停开新仓，等同批查询结束后再把持仓交给人工。 */
  async function resolvePending(position: LivePosition, slot: 'pending' | 'pendingB', pending: PendingOrder, info: LegInfo): Promise<string | null> {
    const keys = deps.keys.read().keys, leg = position[pending.leg], venue = leg.venue, age = now() - pending.sentAt;
    const binding = bindingProblem(position, keys);
    if (binding) return binding;
    const trader = deps.trader(venue, keys);
    if (pending.accountIndex === undefined) {
      const bound = (trader as { boundAccountOf?: (clientId: number) => number | null }).boundAccountOf?.(pending.clientId);
      if (typeof bound === 'number' && Number.isSafeInteger(bound)) {
        pending.accountIndex = bound;
        if (leg.accountIndex === undefined && remainingOf(leg) === 0) leg.accountIndex = bound;
      }
    }
    let queried: ResolveOutcome;
    try {
      const original = pendingVenueOrder(pending, info);
      if (venue === 'lighter' || venue === 'rh') {
        original.onUnconfirmed = outcome => {
          if (position[slot] === pending) recordEvidence(position, pending, outcome);
        };
      }
      queried = validateOrderOutcome(await trader.resolve(original, pending.sentAt, deps.signalFor), pending, info);
    }
    catch (error) {
      if (error instanceof EvidenceWriteError) throw error;
      queried = { kind: 'unknown', reason: `查单失败：${scrub(message(error))}` };
    }
    let outcome: OrderOutcome = queried.kind === 'absent' ? { kind: 'unknown', reason: queried.reason } : queried;
    if (queried.kind !== 'done' && !isAccountRecoveryBlocked(queried) && age >= Math.max(POSITION_CHECK_MS[venue], ORDER_EXPIRY_MS[venue])) {
      if (hasSiblingAmbiguousOnLeg(position, venue, leg.symbol)) {
        // 同合约存在其他 stuck 或带在途 pending/pendingB 的切片时，禁止按账户净仓差额反推成交量（L039/L093/L205/L212）。
        outcome = { kind: 'unknown', reason: `${queried.reason}（同标的另有未决或卡住切片，禁止按账户净仓反推）` };
      } else {
        // 账户读回后才计算账本当前净仓，同批另一腿的确认可能已在等待期间入账。
        try {
          const accountStarted = now();
          const snapshot = await deps.readAccount(venue, deps.signalFor(), keys);
          if (!freshAccountAt(accountStarted, now(), ACCOUNT_FRESH_MS)) {
            outcome = { kind: 'unknown', reason: '原号核对后的账户读取已过期，继续核对' };
          } else if (hasSiblingAmbiguousOnLeg(position, venue, leg.symbol)) {
            outcome = { kind: 'unknown', reason: `${queried.reason}（查仓期间同标的另有未决或卡住切片，禁止按账户净仓反推）` };
          } else {
            const delta = recoveryPositionDelta(snapshot, keys, pending, leg, info);
            outcome = delta === null
              ? { kind: 'unknown', reason: '分片持仓或原账户归属证据不完整，继续按原号核对' }
              : recoverFromAccount(pending, info, venue, delta, queried, now);
          }
        } catch (error) { outcome = { kind: 'unknown', reason: `读账户失败：${scrub(error instanceof Error ? error.message : String(error))}` }; }
      }
    }
    const changed = bindingProblem(position, deps.keys.read().keys);
    if (changed) return changed;
    if (outcome.kind === 'unknown') {
      recordEvidence(position, pending, outcome);
      if (age >= UNKNOWN_STUCK_MS) {
        const reason = `${VENUE_NAMES[venue]} 有一笔单的结果一直定不下来（${outcome.reason}）`;
        if (position.pending && position.pendingB) halt(`${title(position)} 需要人工处理：${reason}`);
        return reason;
      }
      position.retryAt = now() + RETRY_MS;
      return null;
    }
    apply(position, slot, pending, outcome, info, queried.kind === 'done' ? (outcome.confirmSource ?? 'rest') : 'account');
    return null;
  }

  /** 两腿实时可执行价差与预期净利复算：在提交前与发第一腿前拦截已塌缩的假信号。 */
  function liveSpreadProblem(a: LegInfo, b: LegInfo, ratio: number, direction: Direction, strategy: LiveStrategy): string | null {
    const qa = deps.quote(a), qb = deps.quote(b);
    if (!qa || !qb) return `${VENUE_NAMES[!qa ? a.venue : b.venue]} 此刻没有报价`;
    const bMid = ratio * (qb.bid + qb.ask) / 2;
    if (!(bMid > 0 && qa.bid > 0 && qa.ask >= qa.bid && qb.bid > 0 && qb.ask >= qb.bid)) return '此刻行情盘口无效';
    const sellA = (qa.bid - ratio * qb.ask) / bMid * 1e4;
    const buyA = (qa.ask - ratio * qb.bid) / bMid * 1e4;
    const deviation = direction === 'a_rich' ? sellA - strategy.entryBaseline : strategy.entryBaseline - buyA;
    const check = strategy.check;
    if (check) {
      if (!Number.isFinite(check.stopBps)) return '没有本次开仓的止损门槛，等待新信号';
      if (strategy.l2Band || strategy.clipPolicy?.profile === 'l2_band') {
        const feeOneWay = strategy.aFeeBps + strategy.bFeeBps;
        const reqBandBps = Math.max(0, check.entryBps - feeOneWay);
        const eqMult = 1 + strategy.entryBaseline / 1e4;
        if (!(eqMult > 0)) return '基线乘数无效';
        // 与 l2-arb.ts 统一相对平衡点 (1 + m) 归一化，消除大基线下的 m²/(1+m) 凸性偏置。
        const netEdgeBps = direction === 'a_rich'
          ? ((qa.bid * (1 - strategy.aFeeBps / 1e4)) / (ratio * qb.ask * (1 + strategy.bFeeBps / 1e4) * eqMult) - 1) * 1e4
          : ((ratio * qb.bid * (1 - strategy.bFeeBps / 1e4) * eqMult) / (qa.ask * (1 + strategy.aFeeBps / 1e4)) - 1) * 1e4;
        if (!Number.isFinite(netEdgeBps) || netEdgeBps < reqBandBps - 1e-6) {
          return `实时净溢价 ${fmt(netEdgeBps, 1)} 基点低于轨道门槛 ${fmt(reqBandBps, 1)}`;
        }
        if (buyA - sellA >= check.stopBps) return COST_BLOCK;
        return null;
      }
      if (deviation < check.entryBps) return `实时价差偏离 ${fmt(deviation, 1)} 基点低于入场阈值 ${fmt(check.entryBps, 1)}`;
      const economics = openEconomics({ deviation, spread: { buyA, sellA } }, check, { slippageBps: check.slippageBps, aFeeBps: strategy.aFeeBps, bFeeBps: strategy.bFeeBps });
      const reason = openEconomicsBlock(economics, check.stopBps, check.minNetBps);
      return reason === THIN_BLOCK ? `实时预期净利 ${fmt(economics.expectedNetBps, 1)} 基点不足 ${fmt(check.minNetBps, 1)}` : reason;
    }
    return null;
  }

  /** 校验 l2NetExec 目标切片仍处于期望状态（发送前应为 open 且未被它人锁定；已锁定提交后应仍锁定在本协调单名下）。 */
  function l2TargetsProblem(position: LivePosition, meta: L2NetExecMeta): string | null {
    for (const target of meta.targets) {
      const current = active.get(target.id);
      if (!current) return '协调目标切片已不存在，放弃执行';
      if (current.closingBy === position.id) continue;
      if (current.state !== 'open' || current.closingBy || current.pending || current.pendingB) {
        return '协调目标切片状态已变化，放弃执行';
      }
    }
    return null;
  }

  /** 计算跨零翻仓相对旧仓的新增名义金额，用于仅向新增反向敞口核验保证金与 maxPairNotionalUsd。 */
  function crossZeroIncrementUsd(meta: L2NetExecMeta, aQty: number, aPx: number, bQty: number, bPx: number, fallbackTotalUsd: number): number {
    if (meta.mode !== 'cross_zero_flip') return 0;
    const revA = Math.max(0, aQty - meta.oldTotalA);
    const revB = Math.max(0, bQty - meta.oldTotalB);
    const byLegs = Math.max(revA * aPx, revB * bPx);
    if (Number.isFinite(byLegs) && byLegs > 0) return Math.round(byLegs * 100) / 100;
    return Math.max(0, Math.round((fallbackTotalUsd - meta.oldTotalNotionalUsd) * 100) / 100);
  }

  /** 草稿与最终发包共用此检查。排除本笔已占的席位与保证金，再核对两腿。 */
  function firstLegProblem(position: LivePosition): string | null {
    const meta = position.l2NetExec;
    if (isManualCrossUnwind(position) && meta) {
      if (!legInfo(position, 'a') || !legInfo(position, 'b')) return '缺少腿部规格信息';
      return l2TargetsProblem(position, meta);
    }
    if (now() - position.openedAt > INTENT_MAX_AGE_MS) return '开仓意图已过期，没有下单';
    const pair = deps.pairOf(position.symbol);
    if (!pair) return '当前目录没有这个配对';
    if (meta) {
      const targetErr = l2TargetsProblem(position, meta);
      if (targetErr) return targetErr;
    }
    const usd = position.strategy?.notionalUsd ?? position.plan.qty * position.plan.limit;
    if (usd > settings.limits.perTradeUsd) return '单笔名义金额已超过当前限额';
    const { a, b } = pair, first = position.first ?? 'a';
    const l2Band = isL2BandPosition(position);
    if (meta?.mode === 'cross_unwind') {
      return quoteProblem(a, position.a.side, position.plan.limit)
        ?? quoteProblem(b, position.b.side, position.plan.bLimit)
        ?? (l2Band ? l2QuoteLagProblem(a, b) : null);
    }
    if (!settings.on || !settings.pairs.includes(position.symbol) || runtime.halt) return '开仓意图已过期，没有下单';
    const checkUsd = meta?.mode === 'cross_zero_flip'
      ? Math.max(
          Math.max(10, a.market.minQuote, b.market.minQuote),
          crossZeroIncrementUsd(
            meta,
            position.plan.qty,
            position.plan.expected ?? position.plan.limit,
            position.plan.bQty ?? position.plan.qty * position.ratio,
            position.plan.bExpected ?? position.plan.bLimit ?? 0,
            usd,
          ),
        )
      : usd;
    const allowed = checkOpen(pair, checkUsd, undefined, position, position.strategy?.clipPolicy, position.direction);
    if ('reason' in allowed) return allowed.reason;
    if (allowed.notionalUsd < checkUsd) return '可用余额变化，放弃本次机会';
    if (position.openMode === 'parallel_ioc' && !isL2BandPosition(position)) {
      const depthProblem = parallelDepthProblem(
        pair,
        position.direction,
        usd,
        now(),
        position.plan.qty,
        position.plan.bQty ?? position.plan.qty * position.ratio,
        parallelDepthTier.get(position),
      );
      if (depthProblem) return depthProblem;
    }
    return quoteProblem(a, position.a.side, position.plan.limit)
      ?? quoteProblem(b, position.b.side, position.plan.bLimit)
      ?? (l2Band ? l2QuoteLagProblem(a, b) : null)
      ?? marketBrakeProblem(position.symbol, a, b, pair[first], first === 'a' ? b : a, position[first].side, undefined, position.strategy?.clipPolicy?.l2ShortVolCapBps)
      ?? (position.strategy?.check && shouldCheckLiveSpread(l2Band, position.strategy.clipPolicy)
        ? liveSpreadProblem(a, b, position.ratio, position.direction, position.strategy)
        : null);
  }

  /** 推进一笔持仓，直到要等（结果未知、没有报价、等重试）或到了稳定状态。 */
  async function advance(position: LivePosition): Promise<void> {
    try {
      const isSyncFastEntry = Boolean(
        syncOpenFast && !syncOpenFast.yielded && syncOpenFast.position === position && syncOpenFast.epoch === stateEpoch,
      );
      for (let guard = 0; guard < 40; guard++) {
        if (deps.stopped?.()) return;
        if (active.get(position.id) !== position) return;
        // 在途单早已落库，仍可能有更高的成交下界尚未写入。补写失败不能再查单或推进。
        if (unsavedEvidence.has(position)) save(position);
        const isSyncFast = guard === 0 && isSyncFastEntry && Boolean(
          syncOpenFast && !syncOpenFast.yielded && syncOpenFast.position === position && syncOpenFast.epoch === stateEpoch,
        );
        if (position.finishPending) {
          if (position.l2NetExec) settleL2NetExec(position, position.finishPending.note);
          else finish(position, position.finishPending.reason, position.finishPending.note);
          return;
        }
        if (position.state === 'closed' || position.state === 'stuck') return;
        if (position.closingBy) {
          if (active.has(position.closingBy)) return;
          delete position.closingBy;
          if (position.state === 'closing' && !position.pending && !position.pendingB && position.closeReason !== 'manual') {
            position.state = 'open';
            position.closeReason = null;
            delete position.closeSignalAt;
            delete position.partialClose;
            delete position.rollingUnwindBounds;
          }
          bumpStateEpoch();
          save(position);
        }
        const keysForBinding = deps.keys.read().keys;
        const binding = isSyncFast && syncOpenFast && keysForBinding === syncOpenFast.keys
          ? null
          : bindingProblem(position, keysForBinding);
        if (binding) {
          if (binding === '交易凭据已不在，无法继续下单' && !isManualCrossUnwind(position) && position.state === 'opening' && position.step === 'a' && !position.pending && !position.pendingB && !position.orders?.length && !position.a.qty && !position.b.qty && position.a.accountHash && position.b.accountHash) {
            if (position.l2NetExec) settleL2NetExec(position, '凭据已不在，没有下单');
            else finish(position, 'not_filled', '凭据已不在，没有下单');
          } else {
            stuck(position, binding);
          }
          return;
        }
        if (now() < position.retryAt) return;
        const a = legInfo(position, 'a'), b = legInfo(position, 'b');
      // 目录还没取到（刚启动）时等。
      if (!a || !b) return;
      const pendings = ([['pending', position.pending], ['pendingB', position.pendingB ?? null]] as const)
        .filter((item): item is ['pending' | 'pendingB', PendingOrder] => item[1] !== null);
      if (pendings.length) {
        const results = await Promise.allSettled(pendings.map(([slot, pend]) => resolvePending(position, slot, pend, pend.leg === 'a' ? a : b)));
        const manualReason = results.map(result => {
          if (result.status === 'rejected') throw result.reason;
          return result.value;
        }).find(reason => reason !== null);
        if (manualReason) { stuck(position, manualReason); return; }
        if (position.pending || position.pendingB) return;
        continue;
      }
      if (position.state === 'open') {
        if (isL2BandPosition(position)) {
          const aRem = remainingOf(position.a), bRem = remainingOf(position.b);
          const stepA = stepOf(a), stepB = stepOf(b);
          if (aRem < stepA / 2 && bRem < stepB / 2) {
            finish(position, 'signal', '双腿余量已归零，自动结清');
            return;
          }
          if ((aRem >= stepA / 2 && bRem < stepB / 2) || (bRem >= stepB / 2 && aRem < stepA / 2)) {
            saveCloseTransition(position, () => {
              position.singleLeg = true;
              position.state = 'closing';
              position.closeReason = 'single_leg';
              position.closeSignalAt = now();
              position.tries = 0;
              position.retryAt = 0;
            });
            continue;
          }
          const tolB = Math.max(stepA * position.ratio, stepB) * 1.05;
          const diffB = aRem * position.ratio - bRem;
          if (Math.abs(diffB) > tolB) {
            const excessName: LegName = diffB > 0 ? 'a' : 'b';
            const excessInfo = excessName === 'a' ? a : b;
            const excessLeg = position[excessName];
            const otherRem = excessName === 'a' ? bRem / position.ratio : aRem * position.ratio;
            const excessQty = floorTo(remainingOf(excessLeg) - otherRem, excessInfo.market.sizeDecimals ?? 0);
            if (excessQty >= stepOf(excessInfo)) {
              const siblingPendingOpen = [...active.values()].some(other => other.id !== position.id
                && other.state !== 'stuck' && other.state !== 'closed'
                && (other.pending !== null || (other.pendingB ?? null) !== null)
                && ((other.a.venue === excessLeg.venue && other.a.symbol === excessLeg.symbol)
                  || (other.b.venue === excessLeg.venue && other.b.symbol === excessLeg.symbol)));
              if (siblingPendingOpen) { position.retryAt = now() + 200; deps.wake?.(200); return; }
              position.singleLeg = true;
              if (position.tries >= MAX_FLATTEN_TRIES) {
                stuck(position, `${VENUE_NAMES[excessLeg.venue]} 持有状态失衡多出的 ${excessQty} 平不掉`);
                return;
              }
              const quote = deps.quote(excessInfo);
              if (!quote) { waitQuote(position, excessLeg.venue); return; }
              position.waitSince = null;
              const side = opposite(excessLeg.side);
              const expectedPrice = side === 'buy' ? quote.ask : quote.bid;
              const [limit] = limitPrice(excessInfo, side, expectedPrice, flattenSlippage(position.tries));
              const beforeTries = position.tries;
              const beforeExit = excessLeg.exitQty;
              let sentFlatten: boolean;
              try {
                sentFlatten = await send(
                  position,
                  excessInfo,
                  { leg: excessName, purpose: 'flatten', side, qty: excessQty, limit, expectedPrice, signalAt: now(), reduceOnly: true },
                  () => { position.tries++; },
                  () => { position.tries = beforeTries; },
                );
              } catch (error) {
                if (error instanceof NotSentError) hedgeBlocked(position, error, '回补单');
                throw error;
              }
              hedgeFailSince.delete(position.id);
              if (!sentFlatten) return;
              if (excessLeg.exitQty === beforeExit) {
                position.retryAt = now() + RETRY_MS;
                return;
              }
              continue;
            }
          }
          if (position.tries > 0 || position.waitSince !== null) {
            position.tries = 0;
            position.waitSince = null;
            save(position);
          }
        }
        return;
      }
      if (position.state === 'opening') {
        const meta = position.l2NetExec;
        const lockedTargets = meta ? meta.targets.map(t => active.get(t.id)).filter((t): t is LivePosition => Boolean(t)) : undefined;
        const lockSnapshots = lockedTargets?.map(t => ({
          pos: t, state: t.state, closeReason: t.closeReason, closingBy: t.closingBy, updatedAt: t.updatedAt,
        }));
        const applyTargetLock = (at: number) => {
          if (!lockSnapshots) return;
          const lockReason = meta?.closeReason ?? 'rolling_unwind';
          for (const item of lockSnapshots) {
            item.pos.state = 'closing';
            item.pos.closeReason = lockReason;
            item.pos.closingBy = position.id;
            item.pos.updatedAt = at;
          }
          bumpStateEpoch();
        };
        const rollbackTargetLock = () => {
          if (!lockSnapshots) return;
          for (const item of lockSnapshots) {
            item.pos.state = item.state;
            item.pos.closeReason = item.closeReason;
            if (item.closingBy === undefined) delete item.pos.closingBy;
            else item.pos.closingBy = item.closingBy;
            item.pos.updatedAt = item.updatedAt;
          }
          bumpStateEpoch();
        };
        const parallel = position.openMode === 'parallel_ioc';
        // 顺序开仓：默认 A 先 B 后（position.first 为 b 时反过来）；并发 IOC：a 步同时发两腿，settle 步按较大持仓一侧对称对冲或回补。
        const seqLead: LegName = position.first === 'b' ? 'b' : 'a';
        let leadName: LegName = seqLead;
        if (parallel && position.step !== 'a') {
          const aRem = remainingOf(position.a), bRem = remainingOf(position.b);
          const diff = aRem * position.ratio - bRem;
          const tie = Math.abs(diff) <= stepOf(b) / 2;
          leadName = tie
            ? (position.a.exitQty > 0 && position.b.exitQty === 0 ? 'a' : position.b.exitQty > 0 && position.a.exitQty === 0 ? 'b' : position.a.qty > 0 && position.b.qty <= 0 ? 'a' : position.b.qty > 0 && position.a.qty <= 0 ? 'b' : 'a')
            : (diff > 0 ? 'a' : 'b');
        }
        const hedgeName: LegName = leadName === 'a' ? 'b' : 'a';
        const lead = leadName === 'a' ? a : b, hedge = leadName === 'a' ? b : a, leadLeg = position[leadName], hedgeLeg = position[hedgeName];
        const toHedge = (qty: number) => leadName === 'a' ? qty * position.ratio : qty / position.ratio;
        const toLead = (qty: number) => leadName === 'a' ? qty / position.ratio : qty * position.ratio;
        const tryDowngradeFlipInAdvance = (pos: LivePosition): boolean => {
          const m = pos.l2NetExec;
          if (!m || m.mode !== 'cross_zero_flip' || pos.orders?.length || pos.pending || pos.pendingB) return false;
          const expA = pos.plan.expected ?? pos.plan.limit;
          const expB = pos.plan.bExpected ?? pos.plan.bLimit ?? 0;
          const maxAByUsd = expA > 0 && expB > 0
            ? Math.min(settings.limits.perTradeUsd / expA, settings.limits.perTradeUsd / (expB * pos.ratio))
            : Infinity;
          let { aQty: qA, bQty: qB } = quantizeBoundedPairQty(Math.min(pos.plan.qty, m.oldTotalA, m.oldTotalB / pos.ratio, maxAByUsd), pos.ratio, a.market.sizeDecimals, b.market.sizeDecimals, m.oldTotalA, m.oldTotalB);
          let nextUsd = Math.round(Math.max(qA * expA, qB * expB) * 100) / 100;
          const stepAVal = stepOf(a);
          if (nextUsd > settings.limits.perTradeUsd && qA > stepAVal) {
            ({ aQty: qA, bQty: qB } = quantizeBoundedPairQty(qA - stepAVal, pos.ratio, a.market.sizeDecimals, b.market.sizeDecimals, m.oldTotalA, m.oldTotalB));
            nextUsd = Math.round(Math.max(qA * expA, qB * expB) * 100) / 100;
          }
          const coversAllOld = qA >= m.oldTotalA - stepAVal / 2 && qB >= m.oldTotalB - stepOf(b) / 2;
          const minOk = qA > 0 && qB > 0 && nextUsd <= settings.limits.perTradeUsd
            && (coversAllOld || (
              (a.market.minBase <= 0 || qA >= a.market.minBase)
              && (b.market.minBase <= 0 || qB >= b.market.minBase)
              && (a.market.minQuote <= 0 || qA * expA >= a.market.minQuote)
              && (b.market.minQuote <= 0 || qB * expB >= b.market.minQuote)
            ));
          if (!minOk) return false;
          const prevMode = m.mode, prevQty = pos.plan.qty, prevBQty = pos.plan.bQty, prevNotional = pos.strategy?.notionalUsd;
          m.mode = 'cross_unwind';
          pos.plan.qty = qA;
          if (pos.plan.bQty !== undefined || parallel || pos.first === 'b' || isL2BandPosition(pos)) pos.plan.bQty = qB;
          if (pos.strategy) pos.strategy.notionalUsd = nextUsd;
          if (firstLegProblem(pos) === null) {
            if (!unsavedDrafts.has(pos)) save(pos);
            event(pos.symbol, '翻仓新增开仓条件已变化，自动降级为 reduceOnly 纯平旧仓');
            return true;
          }
          m.mode = prevMode;
          pos.plan.qty = prevQty;
          pos.plan.bQty = prevBQty;
          if (pos.strategy && prevNotional !== undefined) pos.strategy.notionalUsd = prevNotional;
          return false;
        };
        const manualCrossUnwind = isManualCrossUnwind(position);
        if (position.step === 'a') {
          if (parallel && manualCrossUnwind && meta) {
            const siblingPending = [...active.values()].some(other => other.id !== position.id
              && other.closingBy !== position.id
              && other.state !== 'stuck' && other.state !== 'closed'
              && (other.pending !== null || (other.pendingB ?? null) !== null)
              && ((other.a.venue === position.a.venue && other.a.symbol === position.a.symbol)
                || (other.b.venue === position.b.venue && other.b.symbol === position.b.symbol)
                || (other.a.venue === position.b.venue && other.a.symbol === position.b.symbol)
                || (other.b.venue === position.a.venue && other.b.symbol === position.a.symbol)));
            if (siblingPending) { position.retryAt = now() + 200; deps.wake?.(200); return; }
            const targetErr = l2TargetsProblem(position, meta);
            if (targetErr) { settleL2NetExec(position, targetErr); return; }
            const qa = deps.quote(a);
            if (!qa) { waitQuote(position, position.a.venue); return; }
            const qb = deps.quote(b);
            if (!qb) { waitQuote(position, position.b.venue); return; }
            position.waitSince = null;
            const { qty, bQty } = position.plan;
            if (qty === undefined || bQty === undefined || !(qty > 0 && bQty > 0)) {
              settleL2NetExec(position, '一键平净仓数量不完整');
              return;
            }
            const wideSlip = Math.min(300, Math.max(50, settings.limits.slippageBps));
            const expectedA = position.a.side === 'buy' ? qa.ask : qa.bid;
            const expectedB = position.b.side === 'buy' ? qb.ask : qb.bid;
            const [limitA] = limitPrice(a, position.a.side, expectedA, wideSlip);
            const [limitB] = limitPrice(b, position.b.side, expectedB, wideSlip);
            position.plan.limit = limitA;
            position.plan.bLimit = limitB;
            position.plan.expected = expectedA;
            position.plan.bExpected = expectedB;
            const signalAt = position.openedAt;
            let sentBoth: boolean;
            try {
              sentBoth = await sendBatch(
                position,
                [
                  { slot: 'pending', info: a, order: { leg: 'a', purpose: 'open', side: position.a.side, qty, limit: limitA, expectedPrice: expectedA, signalAt, reduceOnly: true }, openGuard: false },
                  { slot: 'pendingB', info: b, order: { leg: 'b', purpose: 'hedge', side: position.b.side, qty: bQty, limit: limitB, expectedPrice: expectedB, signalAt, reduceOnly: true }, openGuard: false },
                ],
                () => { position.step = 'settle'; applyTargetLock(now()); },
                () => { position.step = 'a'; rollbackTargetLock(); },
                lockedTargets?.length ? lockedTargets : undefined,
              );
            } catch (error) {
              if (error instanceof NotSentError) hedgeBlocked(position, error, '平仓单');
              throw error;
            }
            hedgeFailSince.delete(position.id);
            if (!sentBoth) return;
            continue;
          }
          if (parallel) {
            let requireAgentA: (() => void) | undefined;
            let requireAgentB: (() => void) | undefined;
            if (deps.verifyEntropy || deps.verifyEntropySync) {
              const keysNow = isSyncFast && syncOpenFast ? syncOpenFast.keys : deps.keys.read().keys;
              const verifiedByCred = new Map<KeyVenue, () => void>();
              for (const legInfoItem of [a, b]) {
                if (!isHyperliquidVenue(legInfoItem.venue)) continue;
                const cred = keyVenueOf(legInfoItem.venue, keysNow);
                if (verifiedByCred.has(cred)) continue;
                const key = effectiveEntropyKey(legInfoItem.venue, keysNow);
                if (!key) { stuck(position, `${VENUE_NAMES[legInfoItem.venue]} 原账户凭据已移除`); return; }
                let syncGuard: (() => void) | null = null;
                if (deps.verifyEntropySync) {
                  try { syncGuard = deps.verifyEntropySync(key); }
                  catch (error) {
                    if (meta) settleL2NetExec(position, scrub(message(error)));
                    else finish(position, 'not_filled', scrub(message(error)));
                    return;
                  }
                }
                if (syncGuard) {
                  verifiedByCred.set(cred, syncGuard);
                } else if (deps.verifyEntropy) {
                  // 未命中同步缓存即将 await：立即作废直通标志并延后 postSend 至实际发包/退出，恢复异步返回后的完整复核（L091/L100）。
                  invalidateSyncFast();
                  const pendingHook = positionPostSend.get(position);
                  if (pendingHook) pendingHook.deferred = true;
                  try { verifiedByCred.set(cred, await deps.verifyEntropy(key, deps.signalFor())); }
                  catch (error) {
                    if (meta) settleL2NetExec(position, scrub(message(error)));
                    else finish(position, 'not_filled', scrub(message(error)));
                    return;
                  }
                  if (deps.stopped?.()) return;
                } else {
                  invalidateSyncFast();
                  if (meta) settleL2NetExec(position, 'Entropy 授权核对不可用');
                  else finish(position, 'not_filled', 'Entropy 授权核对不可用');
                  return;
                }
              }
              if (isHyperliquidVenue(a.venue)) requireAgentA = verifiedByCred.get(keyVenueOf(a.venue, keysNow));
              if (isHyperliquidVenue(b.venue)) requireAgentB = verifiedByCred.get(keyVenueOf(b.venue, keysNow));
            }
            const stillSyncFast = isSyncFast && Boolean(
              syncOpenFast && !syncOpenFast.yielded && syncOpenFast.position === position && syncOpenFast.epoch === stateEpoch,
            );
            const spreadReason = stillSyncFast ? null : firstLegProblem(position);
            if (spreadReason && !tryDowngradeFlipInAdvance(position)) {
              skip(position.symbol, spreadReason);
              if (meta) settleL2NetExec(position, spreadReason);
              else finish(position, 'not_filled', spreadReason);
              return;
            }
            const initReduceOnly = meta?.mode === 'cross_unwind';
            const { qty, limit, bQty, bLimit, expected, bExpected } = position.plan;
            if (qty === undefined || limit === undefined || bQty === undefined || bLimit === undefined || !(qty > 0 && limit > 0 && bQty > 0 && bLimit > 0)) {
              if (meta) settleL2NetExec(position, '并发开仓计划不完整，没有下单');
              else finish(position, 'not_filled', '并发开仓计划不完整，没有下单');
              return;
            }
            const signalAt = position.strategy?.signalBbo?.at ?? position.openedAt;
            const sentBoth = await sendBatch(
              position,
              [
                { slot: 'pending', info: a, order: { leg: 'a', purpose: 'open', side: position.a.side, qty, limit, expectedPrice: expected ?? limit, signalAt, reduceOnly: initReduceOnly }, requireHedgeAgent: requireAgentA, openGuard: true },
                { slot: 'pendingB', info: b, order: { leg: 'b', purpose: 'hedge', side: position.b.side, qty: bQty, limit: bLimit, expectedPrice: bExpected ?? bLimit, signalAt, reduceOnly: initReduceOnly }, requireHedgeAgent: requireAgentB, openGuard: true },
              ],
              () => { position.step = 'settle'; applyTargetLock(now()); },
              () => { position.step = 'a'; rollbackTargetLock(); },
              lockedTargets?.length ? lockedTargets : undefined,
            );
            if (!sentBoth) return;
            continue;
          }
          // 先发其他场所时，也应先证实此后能用原 Hyperliquid 账户对冲，再重新看报价。
          let requireHedgeAgent: (() => void) | undefined;
          if (isHyperliquidVenue(hedge.venue) && (deps.verifyEntropy || deps.verifyEntropySync)) {
            const keysNow = isSyncFast && syncOpenFast ? syncOpenFast.keys : deps.keys.read().keys;
            const key = effectiveEntropyKey(hedge.venue, keysNow);
            if (!key) { stuck(position, `${VENUE_NAMES[hedge.venue]} 原账户凭据已移除`); return; }
            let syncGuard: (() => void) | null = null;
            if (deps.verifyEntropySync) {
              try { syncGuard = deps.verifyEntropySync(key); }
              catch (error) {
                if (meta) settleL2NetExec(position, scrub(message(error)));
                else finish(position, 'not_filled', scrub(message(error)));
                return;
              }
            }
            if (syncGuard) {
              requireHedgeAgent = syncGuard;
            } else if (deps.verifyEntropy) {
              invalidateSyncFast();
              const pendingHook = positionPostSend.get(position);
              if (pendingHook) pendingHook.deferred = true;
              try { requireHedgeAgent = await deps.verifyEntropy(key, deps.signalFor()); }
              catch (error) {
                if (meta) settleL2NetExec(position, scrub(message(error)));
                else finish(position, 'not_filled', scrub(message(error)));
                return;
              }
              if (deps.stopped?.()) return;
            } else {
              invalidateSyncFast();
              if (meta) settleL2NetExec(position, 'Entropy 授权核对不可用');
              else finish(position, 'not_filled', 'Entropy 授权核对不可用');
              return;
            }
          }
          const stillSyncFast = isSyncFast && Boolean(
            syncOpenFast && !syncOpenFast.yielded && syncOpenFast.position === position && syncOpenFast.epoch === stateEpoch,
          );
          const spreadReason = stillSyncFast ? null : firstLegProblem(position);
          if (spreadReason && !tryDowngradeFlipInAdvance(position)) {
            skip(position.symbol, spreadReason);
            if (meta) settleL2NetExec(position, spreadReason);
            else finish(position, 'not_filled', spreadReason);
            return;
          }
          const initReduceOnly = meta?.mode === 'cross_unwind';
          const qty = leadName === 'a' ? position.plan.qty : position.plan.bQty, limit = leadName === 'a' ? position.plan.limit : position.plan.bLimit;
          const expectedPrice = (leadName === 'a' ? position.plan.expected : position.plan.bExpected) ?? limit;
          if (qty === undefined || limit === undefined || expectedPrice === undefined || !(qty > 0 && limit > 0)) {
            if (meta) settleL2NetExec(position, '开仓计划不完整，没有下单');
            else finish(position, 'not_filled', '开仓计划不完整，没有下单');
            return;
          }
          // 先把步骤推进到 b，与 pending 同一次落库：之后无论进程在哪里退出，重启后都只会去查这笔单，不会再发第一腿（L039、L095）。
          const signalAt = position.strategy?.signalBbo?.at ?? position.openedAt;
          const sentFirst = await sendBatch(
            position,
            [{ slot: 'pending', info: lead, order: { leg: leadName, purpose: 'open', side: leadLeg.side, qty, limit, expectedPrice, signalAt, reduceOnly: initReduceOnly }, requireHedgeAgent, openGuard: true }],
            () => { position.step = 'b'; applyTargetLock(now()); },
            () => { position.step = 'a'; rollbackTargetLock(); },
            lockedTargets?.length ? lockedTargets : undefined,
          );
          if (!sentFirst) return;
          continue;
        }
        if (parallel) {
          if (position.a.qty <= 0 && position.b.qty <= 0) {
            if (meta) settleL2NetExec(position, '双腿并发 IOC 均未成交，放弃');
            else finish(position, 'not_filled', '双腿并发 IOC 均未成交，放弃');
            return;
          }
        } else if (leadLeg.qty <= 0) {
          const sentAnyOrder = Boolean(position.orders?.some(order => (order.role === 'openA' || order.role === 'openB') && !order.notSent));
          const missNote = sentAnyOrder
            ? `${VENUE_NAMES[leadLeg.venue]} ${FIRST_LEG_MISSED_NOTE}，放弃`
            : (position.note || `${VENUE_NAMES[leadLeg.venue]} 发单前被拦截，未发出`);
          if (meta) settleL2NetExec(position, missNote);
          else finish(position, 'not_filled', missNote);
          return;
        }
        const hedgeDecimals = hedge.market.sizeDecimals ?? 0, target = floorTo(toHedge(leadLeg.qty), hedgeDecimals), minHedge = Math.max(stepOf(hedge), hedge.market.minBase);
        const waitMs = execSettings.hedgeWaitSec * 1_000, retryMs = execSettings.hedgeRetryMs;
        const shortOf = () => floorTo(target - hedgeLeg.qty, hedgeDecimals);
        const oldHedgeQty = meta ? (hedgeName === 'a' ? meta.oldTotalA : meta.oldTotalB) : 0;
        const stepH = stepOf(hedge);
        const hedgeReduceOnly = (needQty: number): boolean => {
          if (!meta) return false;
          if (meta.mode === 'cross_unwind') return true;
          return hedgeLeg.qty + needQty <= oldHedgeQty + stepH / 2;
        };
        /** 没补齐的量还够再发一笔（最小数量与最小金额）。 */
        const retryable = (price: number) => { const short = shortOf(); return short >= minHedge && short * price >= hedge.market.minQuote; };
        /** 隔一小段再看第二腿：到点由 wake 或每秒一次的推进接着走。 */
        const waitHedge = () => { position.retryAt = now() + retryMs; save(position); deps.wake?.(retryMs); };
        const sendHedge = async (qty: number, limit: number, expectedPrice: number, window: HedgeWindow, stepBack: 'b' | 'settle'): Promise<boolean> => {
          const beforeLimit = window.limit, signalAt = position.orders?.find(item => item.role === 'openA')?.confirmAt ?? now();
          const useReduceOnly = hedgeReduceOnly(qty);
          try {
            return await send(
              position,
              hedge,
              { leg: hedgeName, purpose: 'hedge', side: hedgeLeg.side, qty, limit, expectedPrice, signalAt, reduceOnly: useReduceOnly },
              () => { position.step = 'settle'; window.sends++; window.limit = limit; },
              () => { position.step = stepBack; window.sends--; if (beforeLimit === undefined) delete window.limit; else window.limit = beforeLimit; },
            );
          } catch (error) {
            if (error instanceof NotSentError) hedgeBlocked(position, error);
            throw error;
          }
        };
        const wideIocMode = isL2BandPosition(position) && !parallel && (position.strategy?.clipPolicy?.l2HedgeMode ?? 'wide_ioc') === 'wide_ioc';
        if (position.step === 'b') {
          const window = position.hedge ??= { since: now(), sends: 0 };
          const quote = target >= minHedge ? deps.quote(hedge) : null;
          if (!wideIocMode && target >= minHedge && !quote && now() - window.since < waitMs) { waitHedge(); return; }
          if (!quote) {
            // 第一腿的成交量折不出一笔够最小数量的第二腿，或第二腿到时限（含 wide_ioc 立即保护）仍没有报价：去 settle 回补第一腿。
            window.over = true; position.step = 'settle';
            save(position);
            continue;
          }
          if (window.ref === undefined) { const leadQuote = deps.quote(lead); if (leadQuote) window.ref = leadLeg.side === 'buy' ? leadQuote.bid : leadQuote.ask; }
          const expectedPrice = hedgeLeg.side === 'buy' ? quote.ask : quote.bid;
          let limit: number;
          if (wideIocMode) {
            const wideSlip = Math.min(settings.limits.slippageBps, position.strategy?.l2HedgeSlippageBps ?? Math.max(25, Math.min(50, settings.limits.slippageBps)));
            [limit] = limitPrice(hedge, hedgeLeg.side, expectedPrice, wideSlip);
          } else {
            limit = hedgeLimit(position, leadName, hedge, hedgeLeg.side, expectedPrice);
          }
          const sentHedge = await sendHedge(target, limit, expectedPrice, window, 'b');
          hedgeFailSince.delete(position.id);
          if (!sentHedge) { save(position); return; }
          if (wideIocMode) {
            // wide_ioc 一次性发齐第二腿：跳过 hedgeEdgeBps 经济拦截与 3 秒重试等待，有残余 delta 立即转入 reduce-only 平仓。
            window.over = true;
            save(position);
            continue;
          }
          // 没补齐：隔一个重试间隔再看，不立刻追一笔。
          if (waitMs > 0 && retryable(expectedPrice)) { position.retryAt = now() + retryMs; deps.wake?.(retryMs); }
          continue;
        }
        // settle 之一：第二腿没补齐时，在时限内按第一次定下的限价重试（第 23 节）；一档在限价之外只等不发。
        const parallelShort = parallel && !manualCrossUnwind && waitMs > 0 && position.tries === 0 && leadLeg.exitQty === 0 && shortOf() >= minHedge;
        const window = position.hedge ?? (parallelShort ? (position.hedge = { since: now(), sends: 0 }) : undefined);
        if (window && !window.over) {
          if (wideIocMode && window.sends >= 1) {
            window.over = true;
            save(position);
          } else {
          const short = shortOf();
          let retry = position.tries === 0 && leadLeg.exitQty === 0 && short >= minHedge && now() - window.since < waitMs && window.sends < MAX_HEDGE_SENDS;
          let leadExit: number | null = null;
          if (retry) {
            const leadQuote = deps.quote(lead);
            leadExit = leadQuote ? (leadLeg.side === 'buy' ? leadQuote.bid : leadQuote.ask) : null;
            // 开始等待时第一腿没有报价：参考价等报价回来再记（随下一次落库保存）。
            if (window.ref === undefined) { if (leadExit !== null) window.ref = leadExit; }
            // 第一腿所在场所的回补方向价格比开始等待时不利太多：不再等，马上回补。
            else if (leadExit !== null && (leadLeg.side === 'buy' ? window.ref - leadExit : leadExit - window.ref) / window.ref * 1e4 > execSettings.hedgeAbortBps) retry = false;
          }
          if (retry) {
            const quote = deps.quote(hedge), side = hedgeLeg.side, top = quote ? (side === 'buy' ? quote.ask : quote.bid) : null;
            let limit: number | null = null;
            if (top !== null && short * top < hedge.market.minQuote) retry = false;
            else if (parallel) {
              if (top === null) { waitHedge(); return; }
              limit = parallelHedgeLimit(position, leadName, hedge, side, top, leadExit, window.limit);
              if (limit === null || (side === 'buy' ? top > limit : top < limit)) {
                log(`varlighter: 实盘 ${position.symbol} 并发 IOC ${VENUE_NAMES[hedge.venue]} 一档 ${top} 已越过对冲上限 ${limit ?? '无可用界限'}，直接平掉 ${VENUE_NAMES[lead.venue]} 多余仓位`);
                retry = false;
              }
            } else {
              limit = top === null ? null : window.limit ?? hedgeLimit(position, leadName, hedge, side, top);
              if (top === null || limit === null || (side === 'buy' ? top > limit : top < limit)) { waitHedge(); return; }
            }
            if (retry && top !== null && limit !== null) {
              const sentHedge = await sendHedge(short, limit, top, window, 'settle');
              hedgeFailSince.delete(position.id);
              if (!sentHedge) { save(position); return; }
              if (retryable(top)) { position.retryAt = now() + retryMs; deps.wake?.(retryMs); }
              continue;
            }
          }
          window.over = true;
          save(position);
          }
        }
        // settle 之二：协调单走真实带符号净持仓 100% reduceOnly 修复；常规开仓按既有单腿余量平多余腿。
        if (meta) {
          const stepA = stepOf(a), stepB = stepOf(b);
          const aDec = a.market.sizeDecimals ?? null, bDec = b.market.sizeDecimals ?? null;
          const coarseStepB = Math.max(stepA * position.ratio, stepB);
          const netExecA = roundQtyDecimals(Math.max(0, remainingOf(position.a)), aDec);
          const netExecB = roundQtyDecimals(Math.max(0, remainingOf(position.b)), bDec);
          const hasExec = netExecA >= stepA / 2 || netExecB >= stepB / 2;
          const targetSlices = meta.targets
            .map(spec => active.get(spec.id))
            .filter((pos): pos is LivePosition => Boolean(pos))
            .map(pos => ({ remOldA: Math.max(0, remainingOf(pos.a)), remOldB: Math.max(0, remainingOf(pos.b)) }));
          const liveOldA = targetSlices.length > 0
            ? roundQtyDecimals(targetSlices.reduce((sum, item) => sum + item.remOldA, 0), aDec)
            : meta.oldTotalA;
          const liveOldB = targetSlices.length > 0
            ? roundQtyDecimals(targetSlices.reduce((sum, item) => sum + item.remOldB, 0), bDec)
            : meta.oldTotalB;
          const oldSignedA = (meta.oldDirection === 'a_cheap' ? 1 : -1) * liveOldA;
          const oldSignedB = (meta.oldDirection === 'a_cheap' ? -1 : 1) * liveOldB;
          const execSignA = position.a.side === 'buy' ? 1 : -1;
          const execSignB = position.b.side === 'buy' ? 1 : -1;
          const netA = oldSignedA + execSignA * netExecA;
          const netB = oldSignedB + execSignB * netExecB;
          const deltaA = netA + netB / position.ratio;
          const deltaB = deltaA * position.ratio;
          const mismatchExec = Math.abs(netExecA - netExecB / position.ratio) >= stepA * 0.99
            || Math.abs(netExecA * position.ratio - netExecB) >= stepB * 0.99;
          const mismatchNet = Math.abs(deltaA) >= stepA * 0.99 || Math.abs(deltaB) >= stepB * 0.99;
          if (hasExec && (mismatchExec || mismatchNet)) {
            const dustAllocHealthy = targetSlices.length > 0 && planL2NetAllocations(
              targetSlices,
              netExecA,
              netExecB,
              position.ratio,
              stepA,
              stepB,
              aDec,
              bDec,
            ).allHealthy;
            const withinCoarseDust = netA * netB < 0
              && Math.abs(netA) >= stepA / 2
              && Math.abs(netB) >= stepB / 2
              && Math.abs(deltaB) <= coarseStepB * 1.05
              && dustAllocHealthy;
            const repairSpecs: SendSpec[] = [];
            const candidates: { legName: LegName; info: LegInfo; netLeg: number; delta: number; step: number }[] = [
              { legName: 'a', info: a, netLeg: netA, delta: deltaA, step: stepA },
              { legName: 'b', info: b, netLeg: netB, delta: deltaB, step: stepB },
            ];
            for (const item of candidates) {
              if (!(item.netLeg * item.delta > 0)) continue;
              const rawFix = Math.min(Math.abs(item.delta), Math.abs(item.netLeg));
              const fixQty = floorTo(rawFix, item.info.market.sizeDecimals ?? 0);
              if (fixQty < item.step) continue;
              const quote = deps.quote(item.info);
              if (!quote) { waitQuote(position, position[item.legName].venue); return; }
              const side: Side = item.netLeg > 0 ? 'sell' : 'buy';
              const expectedPrice = side === 'buy' ? quote.ask : quote.bid;
              const validPrice = Number.isFinite(expectedPrice) && expectedPrice > 0;
              const isFullCloseLeg = Math.abs(item.netLeg) - fixQty < item.step / 2;
              const belowExchangeMin = validPrice && (
                (item.info.market.minQuote > 0 && fixQty * expectedPrice < item.info.market.minQuote)
                || (item.info.market.minBase > 0 && fixQty < item.info.market.minBase)
              );
              if (withinCoarseDust && !isFullCloseLeg && belowExchangeMin) {
                log(`varlighter: 实盘 ${position.symbol} 协调单跨精度粉尘 ${fixQty} ${VENUE_NAMES[item.info.venue]}（约 ${fmt(fixQty * expectedPrice, 2)} 美元，低于最小下单门槛）按对冲容差直接结算`);
                continue;
              }
              const [limit] = limitPrice(item.info, side, expectedPrice, flattenSlippage(position.tries));
              const purpose: PendingOrder['purpose'] = side === position[item.legName].side ? 'hedge' : 'flatten';
              const signalAt = position.orders?.findLast(order => order.role === 'openB' || order.role === 'openA')?.confirmAt ?? position.updatedAt;
              repairSpecs.push({
                slot: repairSpecs.length === 0 ? 'pending' : 'pendingB',
                info: item.info,
                order: { leg: item.legName, purpose, side, qty: fixQty, limit, expectedPrice, signalAt, reduceOnly: true },
              });
            }
            if (repairSpecs.length > 0) {
              position.singleLeg = true;
              if (position.tries >= MAX_FLATTEN_TRIES) {
                stuck(position, `协调单不对称敞口（净失衡 ${fmt(deltaA, 6)} A）reduceOnly 平不掉`);
                return;
              }
              position.waitSince = null;
              const beforeNetA = netExecA, beforeNetB = netExecB, beforeTries = position.tries;
              let sentRepair: boolean;
              try {
                sentRepair = await sendBatch(position, repairSpecs, () => { position.tries++; }, () => { position.tries = beforeTries; });
              } catch (error) {
                if (error instanceof NotSentError) hedgeBlocked(position, error, '回补单');
                throw error;
              }
              hedgeFailSince.delete(position.id);
              if (!sentRepair) return;
              if (roundQtyDecimals(Math.max(0, remainingOf(position.a)), aDec) === beforeNetA
                && roundQtyDecimals(Math.max(0, remainingOf(position.b)), bDec) === beforeNetB) {
                position.retryAt = now() + RETRY_MS;
              }
              continue;
            }
          }
          hedgeFailSince.delete(position.id);
          settleL2NetExec(position);
          return;
        }
        const excess = floorTo(remainingOf(leadLeg) - toLead(remainingOf(hedgeLeg)), lead.market.sizeDecimals ?? 0);
        const dust = hedgeLeg.qty > 0 && hedgeLeg.qty >= target - stepOf(hedge) / 2;
        if (excess >= stepOf(lead) && !dust) {
          position.singleLeg = true;
          if (position.tries >= MAX_FLATTEN_TRIES) { stuck(position, `${VENUE_NAMES[leadLeg.venue]} 多出的 ${excess} 平不掉（${parallel ? '另一腿' : '第二腿'}没有补齐）`); return; }
          const quote = deps.quote(lead);
          if (!quote) { waitQuote(position, leadLeg.venue); return; }
          position.waitSince = null;
          const side = opposite(leadLeg.side), expectedPrice = side === 'buy' ? quote.ask : quote.bid;
          const [limit] = limitPrice(lead, side, expectedPrice, flattenSlippage(position.tries));
          const before = leadLeg.exitQty, beforeTries = position.tries;
          const signalAt = position.orders?.findLast(item => item.role === 'openB')?.confirmAt ?? position.updatedAt;
          let sentFlatten: boolean;
          try {
            sentFlatten = await send(position, lead, { leg: leadName, purpose: 'flatten', side, qty: excess, limit, expectedPrice, signalAt, reduceOnly: true }, () => { position.tries++; }, () => { position.tries = beforeTries; });
          } catch (error) {
            // 意图落不了库时次数退回去了，MAX_FLATTEN_TRIES 拦不住：另按时间告警、转人工。
            if (error instanceof NotSentError) hedgeBlocked(position, error, '回补单');
            throw error;
          }
          hedgeFailSince.delete(position.id);
          if (!sentFlatten) return;
          if (leadLeg.exitQty === before) position.retryAt = now() + RETRY_MS;
          continue;
        }
        hedgeFailSince.delete(position.id);
        if (hedgeLeg.qty <= 0 || (remainingOf(position.a) < stepOf(a) && remainingOf(position.b) < stepOf(b))) {
          finish(position, 'single_leg', parallel ? `${VENUE_NAMES[hedgeLeg.venue]} 对冲腿没有成交，${VENUE_NAMES[leadLeg.venue]} 已平掉` : `${VENUE_NAMES[hedgeLeg.venue]} 第二腿没有成交，第一腿已平掉`);
          return;
        }
        const prevTries = position.tries, prevWaitSince = position.waitSince;
        position.state = 'open'; position.tries = 0; position.waitSince = null;
        bumpStateEpoch();
        try {
          save(position);
        } catch (error) {
          // 写盘失败必须回滚内存态为 opening，由 drive() 持续按 5s 重试落稳（L095/L212）。
          position.state = 'opening';
          position.tries = prevTries;
          position.waitSince = prevWaitSince;
          bumpStateEpoch();
          throw error;
        }
        event(position.symbol, `实盘开仓${parallel ? '（并发 IOC）' : ''}：${VENUE_NAMES[position.a.venue]} ${position.a.side === 'buy' ? '买' : '卖'} ${fmt(remainingOf(position.a), 6)}，${VENUE_NAMES[position.b.venue]} ${position.b.side === 'buy' ? '买' : '卖'} ${fmt(remainingOf(position.b), 6)}${position.singleLeg ? (parallel ? '（对冲腿只成交了一部分，多出的已平掉）' : '（第二腿只成交了一部分，多出的已平掉）') : ''}`);
        return;
      }
      // closing：仅当未停机的活跃兄弟切片仍持有在途挂单时才串行等待，避免卡死切片永久阻塞正常减仓或止损。
      const siblingPending = [...active.values()].some(other => other.id !== position.id
        && other.state !== 'stuck' && other.state !== 'closed'
        && (other.pending !== null || (other.pendingB ?? null) !== null)
        && ((other.a.venue === position.a.venue && other.a.symbol === position.a.symbol)
          || (other.b.venue === position.b.venue && other.b.symbol === position.b.symbol)
          || (other.a.venue === position.b.venue && other.a.symbol === position.b.symbol)
          || (other.b.venue === position.a.venue && other.b.symbol === position.a.symbol)));
      if (siblingPending) { position.retryAt = now() + 200; deps.wake?.(200); return; }
      // closing：两腿各自只减仓并发平掉（L039：先在单次事务落好两腿待发意图再并发下发）。
      const remLegs = ([['a', a], ['b', b]] as const).filter(([name, info]) => closeNeedOf(position, name) >= stepOf(info) - 1e-12);
      if (!remLegs.length) {
        const stillOpenA = remainingOf(position.a) >= stepOf(a) - 1e-12;
        const stillOpenB = remainingOf(position.b) >= stepOf(b) - 1e-12;
        if (position.partialClose && (stillOpenA || stillOpenB)) {
          saveCloseTransition(position, () => {
            position.state = 'open';
            position.closeReason = null;
            delete position.closeSignalAt;
            delete position.partialClose;
            delete position.rollingUnwindBounds;
            position.tries = 0;
            position.retryAt = 0;
            position.waitSince = null;
          }, () => {
            pairStaggerCloseAt.set(position.symbol, now());
            event(position.symbol, `部分滚动减仓完成：剩余 ${VENUE_NAMES[position.a.venue]} ${fmt(remainingOf(position.a), 6)} / ${VENUE_NAMES[position.b.venue]} ${fmt(remainingOf(position.b), 6)}`);
          });
          return;
        }
        finish(position, position.closeReason ?? 'signal', '');
        return;
      }
      if (position.tries >= MAX_CLOSE_TRIES) {
        const [firstName, firstInfo] = remLegs[0]!;
        stuck(position, `${VENUE_NAMES[firstInfo.venue]} 剩余 ${fmt(closeNeedOf(position, firstName), 6)} 平不掉`);
        return;
      }
      const revertGuarded = isTightRevertTarget(position)
        && position.closeReason === 'revert' && isRevertGuardOn() && remLegs.length === 2 && !hasCloseFill(position);
      if (revertGuarded && position.tries >= REVERT_TIGHT_TRIES) {
        abortRevertToOpen(position, '保利限价连续未成交', REVERT_ABORT_COOLDOWN_MS);
        return;
      }
      const l2RollingGuarded = isL2BandPosition(position)
        && position.closeReason === 'rolling_unwind'
        && !position.singleLeg
        && remLegs.length === 2
        && hasBalancedRemainingLegs(position, a, b);
      if (l2RollingGuarded && position.tries >= 1) {
        abortL2RollingUnwindToOpen(position, '滚动减仓保护限价未全部成交且双腿仍平衡，等待下次达轨');
        return;
      }
      const quotes = new Map<LegName, { bid: number; ask: number }>();
      for (const [name, info] of remLegs) {
        const quote = deps.quote(info);
        if (!quote) { waitQuote(position, position[name].venue); return; }
        quotes.set(name, quote);
      }
      position.waitSince = null;
      const wide = Math.min(300, Math.max(50, settings.limits.slippageBps) * (1 + Math.floor(position.tries / 2)));
      // 顺序且未单腿的回归平仓在两腿都还没有平仓成交时仅按保利限价下单，净利不足或连试 2 次未成退回持有，不再用宽滑点强平；
      // l2_band 单切片 rolling_unwind 首拍且双腿平衡时仅用策略保护 IOC 滑点，未成或等量部分成交退回持有，单边先成后立即切回 wide 收平另一腿；
      // 并发 IOC 非 L2、已发生单腿（v0.147.0）、止损、超时、手动、Guardian 强平或失衡残腿立即按 wide 滑点收尾。
      const tight = revertGuarded;
      let slippage = wide;
      if (tight) {
        const room = revertRoomBps(position, remLegs, quotes);
        if (!Number.isFinite(room) || room < REVERT_MIN_SLIPPAGE_BPS) {
          abortRevertToOpen(position, '平仓时实际净利不足', position.tries > 0 ? REVERT_ABORT_COOLDOWN_MS : REVERT_ROOM_ABORT_COOLDOWN_MS);
          return;
        }
        slippage = Math.min(wide, room);
      } else if (l2RollingGuarded) {
        const lagErr = l2QuoteLagProblem(a, b);
        if (lagErr) {
          skip(position.symbol, lagErr);
          abortL2RollingUnwindToOpen(position, lagErr);
          return;
        }
        const bounds = position.rollingUnwindBounds;
        if (bounds) {
          const boundErr = quoteProblem(a, opposite(position.a.side), bounds.aLimit)
            ?? quoteProblem(b, opposite(position.b.side), bounds.bLimit);
          if (boundErr) {
            skip(position.symbol, boundErr);
            abortL2RollingUnwindToOpen(position, `发单前盘口已越过规划减仓保护限价（${boundErr}）`);
            return;
          }
        }
        const l2ProtectiveSlip = Math.min(
          settings.limits.slippageBps,
          position.strategy?.l2IocSlippageBps ?? position.strategy?.l2HedgeSlippageBps ?? (position.openMode === 'parallel_ioc' ? 8 : 25),
        );
        slippage = Math.min(wide, Math.max(REVERT_MIN_SLIPPAGE_BPS, l2ProtectiveSlip));
      } else if (position.closeReason === 'revert' && !position.singleLeg && !hasCloseFill(position) && isRevertGuardOn() && remLegs.length === 2) {
        const room = revertRoomBps(position, remLegs, quotes);
        if (!Number.isFinite(room) || room < 0) {
          abortRevertToOpen(position, '平仓时实际净利不足', position.tries > 0 ? REVERT_ABORT_COOLDOWN_MS : REVERT_ROOM_ABORT_COOLDOWN_MS);
          return;
        }
      }
      const signalAt = position.closeSignalAt ?? now();
      const activeBounds = l2RollingGuarded ? position.rollingUnwindBounds : undefined;
      const specs: SendSpec[] = remLegs.map(([name, info], index) => {
        const leg = position[name], quote = quotes.get(name)!, side = opposite(leg.side);
        const marketPx = side === 'buy' ? quote.ask : quote.bid;
        const expectedPrice = activeBounds ? (name === 'a' ? activeBounds.aExpected : activeBounds.bExpected) : marketPx;
        const limit = activeBounds
          ? (name === 'a' ? activeBounds.aLimit : activeBounds.bLimit)
          : limitPrice(info, side, expectedPrice, slippage)[0];
        return {
          slot: index === 0 ? 'pending' : 'pendingB',
          info, rollingGuard: l2RollingGuarded,
          order: { leg: name, purpose: 'close', side, qty: floorTo(closeNeedOf(position, name), info.market.sizeDecimals ?? 0), limit, expectedPrice, signalAt, reduceOnly: true },
        };
      });
      const beforeExitA = position.a.exitQty, beforeExitB = position.b.exitQty, beforeTries = position.tries;
      const prevCloseReason = position.closeReason;
      const wasGentle = prevCloseReason === 'revert' || prevCloseReason === 'rolling_unwind';
      let sentClose: boolean;
      try {
        sentClose = await sendBatch(position, specs, () => { position.tries++; }, () => { position.tries = beforeTries; });
      } catch (error) {
        // 意图落不了库时次数退回去了，MAX_CLOSE_TRIES 拦不住：另按时间告警、转人工。
        if (error instanceof NotSentError) hedgeBlocked(position, error, '平仓单');
        throw error;
      }
      hedgeFailSince.delete(position.id);
      if (!sentClose) return;
      const incompleteLeg = specs.some(spec => closeNeedOf(position, spec.order.leg) >= stepOf(spec.info) - 1e-12);
      const stalledLeg = specs.some(spec => {
        const legName = spec.order.leg;
        const prev = legName === 'a' ? beforeExitA : beforeExitB;
        return closeNeedOf(position, legName) >= stepOf(spec.info) - 1e-12 && position[legName].exitQty === prev;
      });
      // 保利限价下一条腿成交、另一条没成交：不等，下一轮立刻按原来的滑点平剩下的；
      // 发送期间若已升级为止损/超时/手动则保持 retryAt=0 立即宽滑点收尾；顺序保利 tries 用尽且零成交时立刻退回持有并进入冷却。
      const moved = position.a.exitQty !== beforeExitA || position.b.exitQty !== beforeExitB;
      const escalated = wasGentle && position.closeReason !== 'revert' && position.closeReason !== 'rolling_unwind';
      if (escalated) {
        position.retryAt = 0;
        save(position);
      } else if (incompleteLeg && l2RollingGuarded && position.closeReason === 'rolling_unwind') {
        if (hasBalancedRemainingLegs(position, a, b)) {
          abortL2RollingUnwindToOpen(
            position,
            moved ? '滚动减仓部分成交且双腿平衡，剩余仓位等待下次达轨' : '滚动减仓保护限价未成交，等待下次达轨',
          );
        } else {
          position.retryAt = 0;
          save(position);
        }
      } else if (stalledLeg && !(tight && moved)) {
        if (tight && position.closeReason === 'revert' && position.tries >= REVERT_TIGHT_TRIES && !hasCloseFill(position)) {
          abortRevertToOpen(position, '保利限价连续未成交', REVERT_ABORT_COOLDOWN_MS);
        } else {
          position.retryAt = now() + RETRY_MS;
          save(position);
        }
      }
    }
    } finally {
      const pendingHook = positionPostSend.get(position);
      if (pendingHook && pendingHook.deferred && !pendingHook.inFlightDispatch) {
        flushPostSendFor(position);
      }
      if (active.get(position.id) === position && (unsavedDrafts.has(position) || unsavedEvidence.has(position)) && !position.finishPending && position.state !== 'closed') {
        try { save(position); } catch { /* 留待下一轮保存 */ }
      }
    }
  }

  /**
   * 实盘关闭期间两腿已在交易所被手动平掉：不发任何单，按外部平仓结束记录。没平掉的部分按此刻两腿中间价估算出场
   * （两腿都有报价时），标为估算；取不到报价时只计已记录的成交。
   */
  function closeExternally(position: LivePosition): void {
    const marks: { leg: LiveLeg; rem: number; mid: number }[] = [];
    for (const name of ['a', 'b'] as const) {
      const leg = position[name], rem = remainingOf(leg);
      if (!(rem > 0)) continue;
      const info = legInfo(position, name), quote = info ? deps.quote(info) : null;
      const maxAge = execSettings.openQuoteMaxAgeMs > 0 ? execSettings.openQuoteMaxAgeMs : 15_000;
      const usable = quote && quote.bid > 0 && quote.ask >= quote.bid && now() - quote.at <= maxAge;
      const mid = usable ? (quote.bid + quote.ask) / 2 : NaN;
      if (!(Number.isFinite(mid) && mid > 0)) { marks.length = 0; break; }
      marks.push({ leg, rem, mid });
    }
    const priced = marks.length > 0;
    if (priced) markExitDay(position, now());
    for (const { leg, rem, mid } of marks) { leg.exitQuote += rem * mid; leg.exitQty = leg.qty; leg.estimated = true; }
    const note = priced
      ? '实盘关闭期间账户上已无这笔持仓（在交易所手动平仓），未平部分按对账时的中间价估算，不含手动平仓的手续费'
      : '实盘关闭期间账户上已无这笔持仓（在交易所手动平仓），取不到报价，盈亏只计记录到的成交';
    log(`varlighter: 实盘 ${position.symbol} 账户已无持仓，按外部平仓结束记录`);
    finish(position, 'external', note);
  }

  /**
   * 两腿都已归零（selfFlat 里按「场所:代码」记）的持仓才算外部平仓；同一条腿上只要有一笔不能结束（只平了一条腿、
   * 原账户指纹与当前凭据不符、不在可结束的状态），这条腿上的都不结束，返回的 uncovered 照常按对不上处理。
   */
  function flatGroups<T>(positions: readonly LivePosition[], selfFlat: ReadonlyMap<string, T>, currentKeys: LiveKeys): { gone: LivePosition[]; uncovered: T[] } {
    const gone: LivePosition[] = [], covered = new Set<string>();
    if (!selfFlat.size) return { gone, uncovered: [] };
    const legKey = (leg: LiveLeg) => `${leg.venue}:${leg.symbol}`;
    const touching = positions.filter(position => selfFlat.has(legKey(position.a)) || selfFlat.has(legKey(position.b)));
    const blocked = new Set<string>();
    for (const position of touching) {
      // 读数只代表当前凭据的账户：两腿原账户指纹须与当前凭据一致，否则可能是换了账户（L205、L093），照旧按对不上处理。
      const ok = selfFlat.has(legKey(position.a)) && selfFlat.has(legKey(position.b)) && !bindingProblem(position, currentKeys)
        && (position.state === 'open' || position.state === 'stuck') && (!position.finishPending || position.finishPending.reason === 'external') && !position.closingBy && !position.l2NetExec;
      if (!ok) { blocked.add(legKey(position.a)); blocked.add(legKey(position.b)); }
    }
    for (const position of touching) {
      if (blocked.has(legKey(position.a)) || blocked.has(legKey(position.b))) continue;
      gone.push(position);
      covered.add(legKey(position.a)); covered.add(legKey(position.b));
    }
    return { gone, uncovered: [...selfFlat].filter(([key]) => !covered.has(key)).map(([, value]) => value) };
  }

  // 探测只针对同一轮持仓与账户。开关切换也递增代次，避免在途读取跨过一次开→关。
  function resetExternalProbe(scope = ''): void {
    externalScope = scope;
    externalGeneration++;
    externalSince = now();
    externalFlat = probeFlat = null;
    nonzeroAt.clear();
    probeFailures = 0;
    nextExternalProbe = 0;
  }

  function externalScopeOf(positions: readonly LivePosition[], keys: LiveKeys): string {
    if (settings.on || deps.stopped?.() || !positions.length
      || positions.some(p => p.state === 'opening' || p.state === 'closing' || p.pending || p.pendingB)) return '';
    return JSON.stringify([lastOperationAt, positions.map(p => [
      p.id, p.updatedAt, p.state, ...[p.a, p.b].map(l =>
        [l.venue, l.symbol, l.accountHash, accountHashOf(l.venue, keys), l.qty, l.exitQty]),
    ])]);
  }

  function noteNonzero(key: string, at: number): void {
    nonzeroAt.set(key, Math.max(nonzeroAt.get(key) ?? -Infinity, at));
  }

  /** 任一腿有更新的非零反证时，两个来源的前后两份归零读数都必须重新取得。 */
  function latestNonzero(positions: readonly LivePosition[]): number {
    let latest = -Infinity;
    for (const position of positions) for (const leg of [position.a, position.b]) {
      latest = Math.max(latest, nonzeroAt.get(`${leg.venue}:${leg.symbol}`) ?? -Infinity);
    }
    return latest;
  }

  function observeCachedPositions(positions: readonly LivePosition[]): void {
    const seen = new Set<string>();
    for (const position of positions) for (const name of ['a', 'b'] as const) {
      const leg = position[name], key = `${leg.venue}:${leg.symbol}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const read = deps.account(leg.venue), info = legInfo(position, name);
      if (!read || !info || read.at < externalSince || read.at > now() || now() - read.at > ACCOUNT_FRESH_MS) continue;
      const other = expected(leg.venue, leg.symbol) - selfExpected(leg.venue, leg.symbol);
      if (Math.abs(actual(read.snapshot, leg.symbol) - other) > stepOf(info) / 2) noteNonzero(key, read.at);
    }
  }

  /**
   * 实盘关闭且有持仓时的快速确认（docs/dexspread.md 第 80.5 节）：每 EXTERNAL_PROBE_MS 直接现读持仓涉及的场所账户，
   * 两腿都已归零就隔 EXTERNAL_CONFIRM_MS 再现读一次，两次都是同一组持仓才按外部平仓结束。读的期间有动作、开了实盘、
   * 换了凭据或读失败都作废重来；定时对账（reconcile）仍作兜底。
   */
  async function probeExternal(): Promise<void> {
    const time = now();
    if (!externalScope || !active.size || probing || time < Math.max(nextExternalProbe, rateLimitUntil)
      || time < lastOperationAt + RECONCILE_SETTLE_MS) return;
    const keys = deps.keys.read().keys;
    const venues = new Set<LiveVenue>();
    for (const position of active.values()) for (const leg of [position.a, position.b]) venues.add(leg.venue);
    if ([...venues].some(venue => !accountHashOf(venue, keys))) { probeFlat = null; return; }
    probing = true;
    nextExternalProbe = time + EXTERNAL_PROBE_MS;
    const generation = externalGeneration;
    const read = deps.readPositions ?? deps.readAccount;
    const replies = await Promise.allSettled([...venues].map(async venue =>
      [venue, await read(venue, deps.signalFor(), keys)] as const));
    probing = false;
    const doneAt = now();
    const snapshots = new Map<LiveVenue, AccountSnapshot>();
    const failures: string[] = [];
    for (const reply of replies) {
      if (reply.status === 'fulfilled') snapshots.set(...reply.value);
      else failures.push(message(reply.reason));
    }
    const backoff = (count: number) => Math.min(EXTERNAL_PROBE_MAX_BACKOFF_MS, EXTERNAL_PROBE_MS * 2 ** count);
    // 明确限流属于 API 冷却，不能通过切换总开关或更换持仓清除。
    if (failures.some(reason => /\b429\b|rate limit|too many requests|限流/i.test(reason))) {
      rateLimitUntil = doneAt + backoff(++rateLimitFailures);
    }
    const currentKeys = deps.keys.read().keys, current = [...active.values()];
    if (generation !== externalGeneration) return;
    const currentScope = externalScopeOf(current, currentKeys);
    if (currentScope !== externalScope) {
      resetExternalProbe(currentScope);
      return;
    }
    // 即使另一所失败，已读到的非零持仓仍是有效反证；迟到的零仓则按请求起点与缓存比较。
    const selfFlat = new Map<string, string>();
    for (const position of current) for (const name of ['a', 'b'] as const) {
      const leg = position[name], info = legInfo(position, name), snapshot = snapshots.get(leg.venue);
      const key = `${leg.venue}:${leg.symbol}`;
      if (!info || !snapshot || selfFlat.has(key)) continue;
      const step = stepOf(info), mine = selfExpected(leg.venue, leg.symbol), want = expected(leg.venue, leg.symbol), have = actual(snapshot, leg.symbol);
      if (Math.abs(mine) > step / 2 && Math.abs(have - (want - mine)) <= step / 2) selfFlat.set(key, key);
      else noteNonzero(key, time);
    }
    if (failures.length) {
      probeFlat = null;
      nextExternalProbe = doneAt + backoff(++probeFailures);
      if (doneAt - probeLoggedAt >= EXTERNAL_PROBE_LOG_MS) {
        probeLoggedAt = doneAt;
        log(`varlighter: 外部平仓现读账户失败（连续 ${probeFailures} 次），退回定时对账：${scrub(failures[0])}`);
      }
      return;
    }
    probeFailures = rateLimitFailures = rateLimitUntil = 0;
    observeCachedPositions(current);
    const { gone } = flatGroups(current, selfFlat, currentKeys);
    const barrier = latestNonzero(gone);
    if (!gone.length || time <= barrier || doneAt - time > ACCOUNT_FRESH_MS) { probeFlat = null; return; }
    const key = gone.map(position => position.id).sort().join(',');
    // 第二次现读须在第一次读完之后发起，且相隔不超过两个现读周期。
    if (probeFlat?.key === key && probeFlat.startedAt > barrier && time >= probeFlat.doneAt && time - probeFlat.doneAt <= 2 * EXTERNAL_PROBE_MS) {
      probeFlat = null;
      for (const position of gone) if (!position.finishPending) closeExternally(position);
      return;
    }
    probeFlat = { key, startedAt: time, doneAt };
    nextExternalProbe = doneAt + EXTERNAL_CONFIRM_MS;
    deps.wake?.(EXTERNAL_CONFIRM_MS);
  }

  /** 定时对账：没有动作在途时，记录里应有的持仓与账户实际持仓逐个比；连续两次对不上就停止。 */
  function reconcile(): void {
    const time = now();
    if (time < nextReconcile) return;
    nextReconcile = time + RECONCILE_MS;
    const previousFlat = externalFlat;
    externalFlat = null;
    const positions = [...active.values()];
    if (positions.some(position => position.state === 'opening' || position.state === 'closing' || position.pending || position.pendingB)) { mismatches.reset(); return; }
    // 要核对的合约：实盘持仓的两腿；总开关开着时还有勾选配对的两腿（没有持仓时应当是零仓，账户是专用的）。
    const checks = new Map<string, { venue: LiveVenue; symbol: string; step: number }>();
    for (const position of positions) for (const name of ['a', 'b'] as const) {
      const leg = position[name], info = legInfo(position, name);
      if (info) checks.set(`${leg.venue}:${leg.symbol}`, { venue: leg.venue, symbol: leg.symbol, step: stepOf(info) });
    }
    if (settings.on && !runtime.halt) for (const key of settings.pairs) {
      const pair = deps.pairOf(key);
      if (pair) for (const info of [pair.a, pair.b]) if (isLiveVenue(info.venue)) { const symbol = positionSymbol(info); if (!checks.has(`${info.venue}:${symbol}`)) checks.set(`${info.venue}:${symbol}`, { venue: info.venue, symbol, step: stepOf(info) }); }
    }
    if (!checks.size) { mismatches.reset(); blindSince = null; return; }
    const problems: PositionMismatch[] = [];
    // 实盘关闭期间：本执行器在这条腿上应有持仓、账户上扣掉其他引擎后已为零，视为在交易所手动平掉了（docs/dexspread.md 第 80 节）。
    const selfFlat = new Map<string, PositionMismatch>(), readAt = new Map<LiveVenue, number>();
    const currentKeys = deps.keys.read().keys;
    for (const [key, check] of checks) {
      const read = deps.account(check.venue);
      // 没录凭据的场所不核对。
      if (!read && !currentKeys[keyVenueOf(check.venue, currentKeys)]) continue;
      // 只用动作结束之后、三分钟以内读到的账户；读数一直不够新而手里有持仓，本身要告警。
      if (!read || !freshAccountAt(read.at, time, ACCOUNT_FRESH_MS)) {
        blindSince ??= time;
        if (positions.length && time - blindSince >= ACCOUNT_BLIND_ALERT_MS) alert(`blind:${Math.floor(blindSince / 60_000)}`, `【DEX 价差实盘】${VENUE_NAMES[check.venue]} 的账户已超过 ${Math.round((time - blindSince) / 60_000)} 分钟读不到，有实盘持仓无法对账；请核对交易所账户`);
        return;
      }
      if (read.at < lastOperationAt + RECONCILE_SETTLE_MS) return;
      const want = expected(check.venue, check.symbol), have = actual(read.snapshot, check.symbol), mine = selfExpected(check.venue, check.symbol);
      const problem = {
        key: `${accountHashOf(check.venue, currentKeys)}:${key}`, at: read.at,
        text: `${VENUE_NAMES[check.venue]} ${check.symbol} 记录 ${fmt(want, 6)}、账户 ${fmt(have, 6)}`,
      };
      readAt.set(check.venue, read.at);
      if (!settings.on && Math.abs(mine) > check.step / 2 && Math.abs(have - (want - mine)) <= check.step / 2) { selfFlat.set(key, problem); continue; }
      if (!settings.on) noteNonzero(key, read.at);
      if (Math.abs(want - have) > check.step / 2) problems.push(problem);
    }
    blindSince = null;
    // 两腿都已归零的持仓才算外部平仓；只平了一条腿、或有持仓不在可结束的状态，照常按对不上处理。
    const { gone, uncovered } = flatGroups(positions, selfFlat, currentKeys);
    problems.push(...uncovered);
    if (gone.length) {
      const key = gone.map(position => position.id).sort().join(',');
      const venues = new Set(gone.flatMap(position => [position.a.venue, position.b.venue]));
      const reads = new Map([...venues].map(venue => [venue, readAt.get(venue) ?? -Infinity] as const));
      // 同一份快照不能当两轮用（L054）：每个场所的读数都要比上一轮新。
      const barrier = latestNonzero(gone);
      const eligible = [...reads.values()].every(at => at >= externalSince && at > barrier);
      const priorValid = previousFlat?.key === key && [...previousFlat.reads.values()].every(at => at > barrier);
      // 另一所还在等待应答时，本轮现读可能已有非零腿，不能抢在它返回前结算。
      if (!probing && eligible && priorValid && [...reads].every(([venue, at]) => at > (previousFlat.reads.get(venue) ?? Infinity))) {
        for (const position of gone) if (!position.finishPending) closeExternally(position);
      } else if (eligible) {
        externalFlat = priorValid ? previousFlat : { key, reads };
      }
    }
    const confirmed = mismatches.confirm(problems);
    if (confirmed.length) halt(`账户持仓与实盘记录对不上：${confirmed.join('；')}`);
  }

  /** 本执行器在定时账户读数尚未反映到的已占用保证金。 */
  function selfCommittedSinceRead(venue: LiveVenue, readAt: number, draft?: LivePosition): number {
    let used = 0;
    for (const position of active.values()) {
      if (position === draft || position.a.venue !== venue && position.b.venue !== venue) continue;
      if (position.l2NetExec?.mode === 'cross_unwind') continue;
      const leg = position.a.venue === venue ? position.a : position.b;
      if (position.state !== 'opening' && leg.qty <= 0) continue;
      const hasInFlightOpen = [position.pending, position.pendingB].some(order =>
        order !== null && order !== undefined
        && position[order.leg].venue === venue
        && (order.purpose === 'open' || order.purpose === 'hedge'));
      let latestOpenConfirm = -Infinity;
      for (const item of position.orders ?? []) {
        if (item.venue === venue && (item.role === 'openA' || item.role === 'openB') && item.confirmAt > latestOpenConfirm) latestOpenConfirm = item.confirmAt;
      }
      const reflectedByRead = !hasInFlightOpen && (latestOpenConfirm > -Infinity ? latestOpenConfirm < readAt : position.state !== 'opening' && position.openedAt < readAt);
      if (reflectedByRead) continue;
      const rawUsd = position.strategy?.notionalUsd ?? position.plan.qty * position.plan.limit;
      const usd = position.l2NetExec?.mode === 'cross_zero_flip'
        ? Math.max(0, rawUsd - position.l2NetExec.oldTotalNotionalUsd)
        : rawUsd;
      const lev = position.strategy?.maxLeverage ?? 1;
      if (Number.isFinite(usd) && usd > 0) used += usd / lev;
    }
    return used;
  }
  function committedSinceRead(venue: LiveVenue, readAt: number, draft?: LivePosition): number {
    return selfCommittedSinceRead(venue, readAt, draft)
      + (venue === 'entropy' ? deps.otherCommittedEntropy?.(readAt) ?? 0 : 0)
      + (deps.otherCommittedMargin?.(venue, readAt) ?? 0);
  }

  const isSeparateHlMode = (mode: string | null | undefined) => mode === 'default' || mode === 'disabled';

  function countOpenLimitSlots(openPositions: readonly LivePosition[], currentPairKey: string, clipPolicy?: ArbClipPolicy): number {
    if (!clipPolicy || clipPolicy.profile !== 'l2_band') return openPositions.length;
    let slots = 0;
    const l2Pairs = new Set<string>();
    for (const pos of openPositions) {
      if (pos.closingBy && active.has(pos.closingBy)) continue;
      if (isL2BandPosition(pos)) l2Pairs.add(pos.symbol);
      else slots++;
    }
    if (l2Pairs.has(currentPairKey)) return slots + l2Pairs.size - 1;
    return slots + l2Pairs.size;
  }

  /**
   * 开仓前检查并计算可用余额与倍率上限允许的有效名义金额（>1x 时强制保留 5% 缓冲；HL 统一账户下双腿共享同一个 USDC 池）。
   * memo 只给只读的页面读数用：一次读数里各配对共用凭据文件、签名器检查与当日已实现的读数；下单路径不传，每次现读。
   */
  function checkOpen(
    pair: PairInfo,
    requestedUsd: number,
    memo?: BlockerMemo,
    draft?: LivePosition,
    clipPolicy?: ArbClipPolicy,
    direction?: Direction,
    l2Targets?: ReadonlySet<string>,
  ): LiveBlock | { notionalUsd: number } {
    const wait = (reason: string): LiveBlock => ({ reason, attention: false }), act = (reason: string): LiveBlock => ({ reason, attention: true });
    if (!settings.on) return wait('实盘总开关未开');
    if (!settings.pairs.includes(pair.key)) return wait('这个配对没有开实盘');
    if (runtime.halt) return act(`实盘已停止：${runtime.halt}`);
    if (runtime.paused[pair.key]) return act(`这个配对的实盘已暂停：${runtime.paused[pair.key]}`);
    const automatic = autoBrakeReason(pair.key);
    if (automatic) return wait(automatic);
    if (!isLiveVenue(pair.a.venue) || !isLiveVenue(pair.b.venue)) return wait('带 Var 腿的配对不上实盘');
    const { keys, problem } = memo ? memo.keys ??= deps.keys.read() : deps.keys.read();
    if (problem) return act(problem);
    const lev = execSettings.maxLeverage, marginReserve = lev > 1 ? 0.95 : 1;
    let tightVenue: LiveVenue = pair.a.venue, tightAvail = Infinity, tightCap = Infinity;
    const reads: Partial<Record<LiveVenue, { at: number; snapshot: AccountSnapshot }>> = {};
    for (const venue of [pair.a.venue, pair.b.venue]) {
      const credVenue = keyVenueOf(venue, keys);
      if (!keys[credVenue]) return act(`${VENUE_NAMES[venue]} 还没有录入凭据`);
      let missing = memo?.venues.get(venue);
      if (missing === undefined) { missing = deps.venueProblem(venue); memo?.venues.set(venue, missing); }
      if (missing) return act(missing);
      const read = deps.account(venue);
      if (!read || !freshAccountAt(read.at, now(), ACCOUNT_FRESH_MS)) return act(`${VENUE_NAMES[venue]} 账户读数不够新`);
      reads[venue] = read;
    }
    const poolShared = sameHlPool(keys);
    const sharedHl = isHyperliquidVenue(pair.a.venue) && isHyperliquidVenue(pair.b.venue)
      && poolShared
      && !(isSeparateHlMode(reads[pair.a.venue]!.snapshot.accountMode) && isSeparateHlMode(reads[pair.b.venue]!.snapshot.accountMode));
    if (sharedHl) {
      const readA = reads[pair.a.venue]!, readB = reads[pair.b.venue]!;
      const minReadAt = Math.min(readA.at, readB.at);
      const sharedCommitted = committedSinceRead('entropy', minReadAt, draft) + committedSinceRead('xyz', minReadAt, draft);
      const sharedAvail = Math.max(0, Math.min(readA.snapshot.available, readB.snapshot.available) - sharedCommitted);
      const sharedCap = sharedAvail * lev * marginReserve / 2;
      if (!execSettings.autoSizeByBalance && sharedCap < requestedUsd) {
        return act(`Hyperliquid 统一账户共享可用余额 ${fmt(sharedAvail, 2)}（双腿按 ${lev}× 上限每腿 ${fmt(sharedCap, 2)}）不足单笔金额 ${fmt(requestedUsd, 0)}`);
      }
      tightCap = sharedCap;
      tightAvail = sharedAvail / 2;
      tightVenue = pair.a.venue;
    } else {
      for (const venue of [pair.a.venue, pair.b.venue]) {
        const read = reads[venue]!;
        let committed = committedSinceRead(venue, read.at, draft);
        if (isHyperliquidVenue(venue) && poolShared && read.snapshot.accountMode === 'unifiedAccount') {
          committed += committedSinceRead(venue === 'entropy' ? 'xyz' : 'entropy', read.at, draft);
        }
        const effectiveAvail = Math.max(0, read.snapshot.available - committed);
        const venueCap = effectiveAvail * lev * marginReserve;
        if (!execSettings.autoSizeByBalance && venueCap < requestedUsd) {
          return act(lev > 1
            ? `${VENUE_NAMES[venue]} 可用余额 ${fmt(effectiveAvail, 2)}（按 ${lev}× 预留 5% 缓冲上限 ${fmt(venueCap, 2)}）不足单笔金额 ${fmt(requestedUsd, 0)}`
            : `${VENUE_NAMES[venue]} 可用余额 ${fmt(effectiveAvail, 2)} 不足单笔金额 ${fmt(requestedUsd, 0)}`);
        }
        if (venueCap < tightCap) {
          tightCap = venueCap;
          tightAvail = effectiveAvail;
          tightVenue = venue;
        }
      }
    }
    let notionalUsd = requestedUsd;
    const minFloor = Math.max(10, pair.a.market.minQuote, pair.b.market.minQuote);
    if (execSettings.autoSizeByBalance && tightCap < requestedUsd) {
      const scaled = Math.floor(lev > 1 ? tightCap : tightAvail * 0.95);
      if (scaled < minFloor) {
        return act(lev > 1
          ? `${VENUE_NAMES[tightVenue]} 可用余额 ${fmt(tightAvail, 2)}（按 ${lev}× 预留 5% 缓冲上限 ${fmt(tightCap, 2)}）不足最小金额 ${fmt(minFloor, 0)}`
          : `${VENUE_NAMES[tightVenue]} 可用余额 ${fmt(tightAvail, 2)} 不足最小金额 ${fmt(minFloor, 0)}`);
      }
      notionalUsd = scaled;
    }
    const open = [...active.values()].filter(position => position !== draft);
    const samePair = open.filter(position => position.symbol === pair.key);
    const l2BandPolicy = clipPolicy?.profile === 'l2_band';
    const netTargetSet = l2NetTargetIds(draft, l2Targets);
    if (clipPolicy && (clipPolicy.maxClipsPerPair > 1 || (clipPolicy.isArb && (clipPolicy.inventoryMode === 'rolling' || l2BandPolicy)))) {
      if (netTargetSet?.size) {
        const nonTargets = samePair.filter(position => !netTargetSet.has(position.id));
        if (nonTargets.some(position => position.state !== 'open' || Boolean(position.closingBy))) {
          return wait('这个配对有在途持仓，等成交后再翻仓');
        }
        for (const tid of netTargetSet) {
          const target = samePair.find(position => position.id === tid);
          if (!target || (target.state !== 'open' && !(target.state === 'closing' && target.closingBy === draft?.id))) {
            return wait('翻仓目标切片状态已变化');
          }
        }
        if (now() - (pairStaggerCloseAt.get(pair.key) ?? -Infinity) < clipPolicy.clipCooldownMs) {
          return wait('连续滚动平仓节拍冷却中');
        }
        const nonTargetNotional = nonTargets.reduce((sum, position) => sum + clipRemainingNotional(position), 0);
        const roomUsd = clipPolicy.maxPairNotionalUsd - nonTargetNotional;
        if (roomUsd < minFloor) return wait(`这个配对名义额已接近上限 ${fmt(clipPolicy.maxPairNotionalUsd, 0)} 美元`);
        if (!execSettings.autoSizeByBalance && roomUsd < notionalUsd) return wait(`这个配对剩余名义额度 ${fmt(roomUsd, 2)} 不足翻仓反向金额 ${fmt(notionalUsd, 0)}`);
        notionalUsd = Math.min(notionalUsd, Math.floor(roomUsd));
        if (notionalUsd < minFloor) return wait(`这个配对剩余名义额度不足最小金额 ${fmt(minFloor, 0)}`);
      } else {
        if (samePair.some(position => position.state !== 'open' || Boolean(position.closingBy))) return wait('这个配对有在途持仓，等成交后再加仓');
        if (direction && samePair.some(position => position.direction !== direction)) return wait('这个配对已有反向持仓');
        if (!l2BandPolicy && samePair.length >= clipPolicy.maxClipsPerPair) return wait(`这个配对切片已到上限 ${clipPolicy.maxClipsPerPair} 笔`);
        const lastOpened = samePair.reduce((max, position) => Math.max(max, position.openedAt), 0);
        if (samePair.length > 0 && now() - lastOpened < clipPolicy.clipCooldownMs) return wait('同配对加仓间隔冷却中');
        const pairNotional = samePair.reduce((sum, position) => sum + clipRemainingNotional(position), 0);
        const roomUsd = clipPolicy.maxPairNotionalUsd - pairNotional;
        if (roomUsd < minFloor) return wait(`这个配对名义额已接近上限 ${fmt(clipPolicy.maxPairNotionalUsd, 0)} 美元`);
        if (!execSettings.autoSizeByBalance && roomUsd < notionalUsd) return wait(`这个配对剩余名义额度 ${fmt(roomUsd, 2)} 不足单次切片 ${fmt(notionalUsd, 0)}`);
        notionalUsd = Math.min(notionalUsd, Math.floor(roomUsd));
        if (notionalUsd < minFloor) return wait(`这个配对剩余名义额度不足最小金额 ${fmt(minFloor, 0)}`);
      }
    } else {
      if (samePair.length > 0) return wait('这个配对已有实盘持仓');
    }
    const legs = new Set([`${pair.a.venue}:${positionSymbol(pair.a)}`, `${pair.b.venue}:${positionSymbol(pair.b)}`]);
    if (open.some(position => position.symbol !== pair.key && (legs.has(`${position.a.venue}:${position.a.symbol}`) || legs.has(`${position.b.venue}:${position.b.symbol}`)))) return wait('有一条腿已被别的实盘持仓占用');
    for (const leg of [pair.a, pair.b]) {
      if (!isLiveVenue(leg.venue)) continue;
      const blocked = deps.externalBlock?.(leg.venue, leg.symbol, { reduceOnly: false });
      if (blocked) return blocked.attention ? act(blocked.reason) : wait(blocked.reason);
      if (leg.market.onlyIsolated) {
        const snapPos = reads[leg.venue]?.snapshot.positions.find(p => p.symbol === positionSymbol(leg) || p.symbol === leg.symbol);
        const effLev = snapPos?.leverage !== null && snapPos?.leverage !== undefined && Number.isFinite(snapPos.leverage) && snapPos.leverage > 0
          ? Math.max(snapPos.leverage, execSettings.maxLeverage)
          : execSettings.maxLeverage;
        const isoCheck = checkOffHoursIsolatedLeverage({
          onlyIsolated: true,
          kind: pair.kind,
          ts: now(),
          leverage: effLev,
          reduceOnly: false,
        });
        if (!isoCheck.allowed) {
          return wait(`${VENUE_NAMES[leg.venue]} ${leg.symbol}：${isoCheck.reason ?? '休市逐仓杠杆超过安全上限'}`);
        }
      }
    }
    if (countOpenLimitSlots(open, pair.key, clipPolicy) >= settings.limits.maxOpen) return wait(`实盘持仓已到上限 ${settings.limits.maxOpen} 笔`);
    if (open.some(position => position.finishPending)) return act(FINISH_BLOCK);
    const today = dayStart(now());
    if (memo && memo.todayNet?.day !== today) memo.todayNet = { day: today, value: readTodayNetUsd(today) };
    const todayNet = memo ? memo.todayNet!.value : store.liveNetSince(today);
    if (todayNet <= -settings.limits.dailyLossUsd) return act(`当日已实现亏损达到上限 ${fmt(settings.limits.dailyLossUsd, 0)} 美元`);
    const strategy = draft && deps.strategyProblem?.(pair, draft, now(), todayNet);
    if (strategy) return wait(strategy);
    return { notionalUsd };
  }
  /** 开仓先发哪条腿（第 23 节）：设置为 entropy 且配对里恰好只有 B 腿是 Hyperliquid 盘时先发 B，其余先发 A。 */
  const firstLegOf = (pair: PairInfo): LegName => execSettings.firstLeg === 'entropy' && isHyperliquidVenue(pair.b.venue) && !isHyperliquidVenue(pair.a.venue) ? 'b' : 'a';
  function autoBrakeReason(symbol: string): string | null {
    const current = autoBrakes.get(symbol);
    if (!current) return null;
    if (now() >= current.until) {
      autoBrakes.delete(symbol);
      bumpStateEpoch();
      event(symbol, `开仓自动暂停已恢复：${current.reason}`);
      return null;
    }
    return `开仓自动暂停：${current.reason}，${Math.max(1, Math.ceil((current.until - now()) / 1000))} 秒后恢复`;
  }
  function pauseOpen(symbol: string, reason: string, durationSec: number): void {
    if (autoBrakes.get(symbol) && autoBrakes.get(symbol)!.until > now()) return;
    const until = now() + durationSec * 1000;
    autoBrakes.set(symbol, { reason, until });
    bumpStateEpoch();
    event(symbol, `开仓自动暂停 ${Math.round(durationSec)} 秒：${reason}`);
  }
  function noteFirstLegMiss(position: LivePosition): void {
    const limit = execSettings.missPauseCount;
    if (limit <= 0 || isL2BandPosition(position) || position.closeReason !== 'not_filled' || !position.orders?.some(order => order.role === 'openA' && !order.notSent)) return;
    const time = now(), points = (missHistory.get(position.symbol) ?? []).filter(at => time - at < MISS_WINDOW_MS);
    points.push(time);
    if (points.length < limit) {
      missHistory.delete(position.symbol);
      missHistory.set(position.symbol, points);
      while (missHistory.size > MISS_HISTORY_MAX_PAIRS) missHistory.delete(missHistory.keys().next().value!);
      return;
    }
    // 达到阈值后重新计窗口，避免暂停到期时旧记录又立即触发。
    missHistory.delete(position.symbol);
    pauseOpen(position.symbol, `10 分钟内第一腿 ${points.length} 次发出但未成交`, execSettings.missPauseSec);
  }
  const wantsVolHistory = (symbol: string): boolean =>
    execSettings.volatilityPauseBps > 0 || execSettings.momentumBlockBps > 0 || Boolean(deps.wantsShortVolBrake?.(symbol));
  function observeLeg(info: LegInfo): void {
    const quote = deps.quote(info), time = now();
    const key = `${info.venue}:${positionSymbol(info)}`, existing = quoteHistory.get(key) ?? [];
    const points = existing.filter(p => p.at >= time - VOLATILITY_WINDOW_MS && p.at <= time);
    const maxAge = execSettings.openQuoteMaxAgeMs;
    const validQuote = quote !== null
      && Number.isFinite(quote.bid) && Number.isFinite(quote.ask)
      && quote.bid > 0 && quote.ask >= quote.bid
      && (maxAge <= 0 || time - quote.at <= maxAge);
    if (validQuote) {
      const point = { at: time, bid: quote.bid, ask: quote.ask, mid: (quote.bid + quote.ask) / 2 };
      const previous = points.at(-1);
      if (!previous || previous.bid !== point.bid || previous.ask !== point.ask || time - previous.at >= 200) {
        points.push(point);
      }
      if (points.length > QUOTE_HISTORY_LIMIT) points.splice(0, points.length - QUOTE_HISTORY_LIMIT);
    }
    quoteHistory.delete(key);
    if (points.length > 0) quoteHistory.set(key, points);
    while (quoteHistory.size > QUOTE_HISTORY_MAX_LEGS) quoteHistory.delete(quoteHistory.keys().next().value!);
  }
  /** 只给实盘勾选且启用任意波幅/动量刹车的配对留短历史；均关闭时不读报价、不占内存。 */
  function notePair(symbol: string): void {
    if (!wantsVolHistory(symbol)) return;
    const pair = settings.pairs.includes(symbol) ? deps.pairOf(symbol) : undefined;
    if (pair) { observeLeg(pair.a); observeLeg(pair.b); }
  }
  function pruneBrakeHistory(): void {
    const allowed = new Set<string>();
    for (const symbol of settings.pairs) {
      if (!wantsVolHistory(symbol)) continue;
      const pair = deps.pairOf(symbol);
      if (pair) for (const info of [pair.a, pair.b]) allowed.add(`${info.venue}:${positionSymbol(info)}`);
    }
    for (const key of quoteHistory.keys()) if (!allowed.has(key)) quoteHistory.delete(key);
    for (const symbol of missHistory.keys()) if (!settings.pairs.includes(symbol)) missHistory.delete(symbol);
  }
  function signalLagProblem(signalAt: number): string | null {
    const limit = execSettings.openSignalMaxLagMs;
    return limit > 0 && now() - signalAt > limit ? `开仓信号到下单已 ${Math.round(now() - signalAt)} 毫秒，超过上限 ${limit} 毫秒` : null;
  }
  /** 只用于开仓的瞬时刹车：60s 熔断、l2_band 5s 短窗波幅暂缓、对冲腿变价静默及第一腿动量；onQuiet 收剩余静默毫秒数。 */
  function marketBrakeProblem(symbol: string, a: LegInfo, b: LegInfo, lead: LegInfo, hedge: LegInfo, leadSide: Side, onQuiet?: (leftMs: number) => void, l2ShortVolCapBps?: number): string | null {
    const automatic = autoBrakeReason(symbol);
    if (automatic) return automatic;
    const hedgeQuote = deps.quote(hedge), quiet = execSettings.hedgeQuietMs;
    if (quiet > 0 && hedgeQuote && now() - hedgeQuote.changedAt < quiet) {
      onQuiet?.(Math.min(quiet, Math.max(1, Math.ceil(quiet - (now() - hedgeQuote.changedAt)))));
      return `对冲腿 ${VENUE_NAMES[hedge.venue]} 一档刚变价，静默 ${quiet} 毫秒后再开仓`;
    }
    const shortVolCap = typeof l2ShortVolCapBps === 'number' && Number.isFinite(l2ShortVolCapBps) && l2ShortVolCapBps > 0 ? l2ShortVolCapBps : 0;
    if (execSettings.volatilityPauseBps > 0 || execSettings.momentumBlockBps > 0 || shortVolCap > 0) { observeLeg(a); observeLeg(b); }
    const volatility = execSettings.volatilityPauseBps;
    if (volatility > 0) {
      for (const info of [a, b]) {
        const points = quoteHistory.get(`${info.venue}:${positionSymbol(info)}`) ?? [];
        let low = Infinity, high = 0;
        for (const point of points) { low = Math.min(low, point.mid); high = Math.max(high, point.mid); }
        const range = low > 0 && Number.isFinite(low) ? (high - low) / ((high + low) / 2) * 1e4 : 0;
        if (range >= volatility) {
          const reason = `${VENUE_NAMES[info.venue]} 60 秒一档中间价波幅 ${fmt(range, 1)} 基点达到 ${volatility} 基点`;
          pauseOpen(symbol, reason, execSettings.volatilityPauseSec);
          return autoBrakeReason(symbol);
        }
      }
    }
    if (shortVolCap > 0) {
      const time = now();
      const cutoff = time - SHORT_VOLATILITY_WINDOW_MS;
      for (const info of [a, b]) {
        const all = quoteHistory.get(`${info.venue}:${positionSymbol(info)}`) ?? [];
        const points = all.filter(point => point.at >= cutoff && point.at <= time);
        if (points.length < 2) continue;
        let low = Infinity, high = 0;
        for (const point of points) { low = Math.min(low, point.mid); high = Math.max(high, point.mid); }
        const range = low > 0 && Number.isFinite(low) ? (high - low) / ((high + low) / 2) * 1e4 : 0;
        if (range >= shortVolCap) {
          return `${VENUE_NAMES[info.venue]} 5 秒一档中间价波幅 ${fmt(range, 1)} 基点达到 ${fmt(shortVolCap, 1)} 基点`;
        }
      }
    }
    const momentum = execSettings.momentumBlockBps;
    if (momentum > 0) {
      const all = quoteHistory.get(`${lead.venue}:${positionSymbol(lead)}`) ?? [], last = all.at(-1);
      const points = last ? all.filter(point => last.at - point.at <= MOMENTUM_WINDOW_MS) : [], first = points[0];
      if (first && last && last.at - first.at >= 200) {
        const before = leadSide === 'buy' ? first.ask : first.bid, current = leadSide === 'buy' ? last.ask : last.bid;
        const move = (current - before) / before * 1e4 * (leadSide === 'buy' ? 1 : -1);
        if (move >= momentum) return `第一腿 ${VENUE_NAMES[lead.venue]} 2 秒不利动量 ${fmt(move, 1)} 基点达到 ${momentum} 基点`;
      }
    }
    return null;
  }
  /** 静默期满请引擎复判；回调出错只记日志，不影响这次「不开仓」的结论。 */
  const requestRecheck = (symbol: string) => (leftMs: number): void => {
    try { deps.recheck?.(symbol, leftMs); } catch (error) { log(`varlighter: 实盘 ${symbol} 静默期满复判没有排上：${message(error)}`); }
  };
  function resolveBlocker(pair: PairInfo, requestedUsd: number, clipPolicy?: ArbClipPolicy, direction?: Direction, l2Targets?: ReadonlySet<string>, memo?: BlockerMemo): string | { notionalUsd: number } {
    const checked = checkOpen(pair, requestedUsd, memo, undefined, clipPolicy, direction, l2Targets);
    return 'reason' in checked ? checked.reason : checked;
  }

  async function drive(): Promise<void> {
    if (busy) { dirty = true; return; }
    busy = true;
    let reschedule = false;
    try {
      for (let pass = 0; pass < 16; pass++) {
        dirty = false;
        for (const id of [...active.keys()]) {
          if (deps.stopped?.()) return;
          const position = active.get(id);
          if (!position) continue;
          try { await advance(position); } catch (error) {
            if (active.get(id) === position) position.retryAt = now() + RETRY_MS;
            log(`varlighter: 实盘 ${position.symbol} 推进失败：${message(error)}`);
          }
        }
        if (!dirty) break;
      }
      reschedule = dirty && !deps.stopped?.();
      dirty = false;
      try {
        const positions = [...active.values()];
        const scope = settings.on || !positions.length ? '' : externalScopeOf(positions, deps.keys.read().keys);
        if (scope !== externalScope) resetExternalProbe(scope);
        if (scope && (externalFlat || probeFlat || probing)) observeCachedPositions(positions);
        reconcile();
      } catch (error) {
        resetExternalProbe();
        log(`varlighter: 实盘对账失败：${message(error)}`);
      }
      void probeExternal().catch(error => log(`varlighter: 外部平仓现读失败：${message(error)}`));
    } finally {
      busy = false;
      if (reschedule && !deps.stopped?.()) {
        reschedulePending = true;
        const timer = setImmediate(() => {
          reschedulePending = false;
          if (!deps.stopped?.()) kick();
        });
        timer.unref?.();
      }
    }
  }
  const kick = () => { void drive().catch(error => log(`varlighter: 实盘推进失败：${message(error)}`)); };

  function requestClose(
    position: LivePosition,
    reason: string,
    signalAt = now(),
    command?: DexCommandWrite,
    partialTarget?: { aQty: number; bQty: number; aExpected?: number; bExpected?: number; iocSlippageBps?: number },
  ): boolean {
    if (position.l2NetExec || isClosingLocked(position)) return false;
    if ((reason === 'revert' || reason === 'rolling_unwind') && [...active.values()].some(other =>
      other.l2NetExec?.targets.some(t => t.id === position.id))) return false;
    const isPaced = position.closeReason === 'revert' || position.closeReason === 'rolling_unwind';
    if (position.state === 'closing' && isPaced && reason !== position.closeReason && reason !== 'revert' && reason !== 'rolling_unwind') {
      saveCloseTransition(position, () => {
        position.closeReason = reason;
        position.closeSignalAt = signalAt;
        // 升级为止损/超时/强平/人工时取消局部减仓目标，立即全平剩余仓位。
        delete position.partialClose;
        delete position.rollingUnwindBounds;
        position.retryAt = 0;
      }, () => {
        revertCooldownUntil.delete(position.id);
      }, command);
      return true;
    }
    if (position.state === 'open') {
      if ((reason === 'revert' || reason === 'rolling_unwind') && staggerUnwindBlock(position, reason) !== null) return false;
      if (reason === 'revert' && revertCloseBlock(position) !== null) return false;
      let nextRollingBounds: LivePosition['rollingUnwindBounds'];
      if (reason === 'rolling_unwind' && isL2BandPosition(position)) {
        const aInfo = legInfo(position, 'a'), bInfo = legInfo(position, 'b');
        if (!aInfo || !bInfo) return false;
        const lagErr = l2QuoteLagProblem(aInfo, bInfo);
        if (lagErr) { skip(position.symbol, lagErr); return false; }
        if (
          partialTarget?.aExpected !== undefined && partialTarget.aExpected > 0
          && partialTarget?.bExpected !== undefined && partialTarget.bExpected > 0
        ) {
          const l2ProtectiveSlip = Math.max(
            REVERT_MIN_SLIPPAGE_BPS,
            Math.min(
              settings.limits.slippageBps,
              partialTarget.iocSlippageBps ?? position.strategy?.l2IocSlippageBps ?? position.strategy?.l2HedgeSlippageBps ?? (position.openMode === 'parallel_ioc' ? 8 : 25),
            ),
          );
          const sideA = opposite(position.a.side), sideB = opposite(position.b.side);
          const [aLimit] = limitPrice(aInfo, sideA, partialTarget.aExpected, l2ProtectiveSlip);
          const [bLimit] = limitPrice(bInfo, sideB, partialTarget.bExpected, l2ProtectiveSlip);
          const boundErr = quoteProblem(aInfo, sideA, aLimit) ?? quoteProblem(bInfo, sideB, bLimit);
          if (boundErr) { skip(position.symbol, boundErr); return false; }
          nextRollingBounds = { aExpected: partialTarget.aExpected, bExpected: partialTarget.bExpected, aLimit, bLimit };
        }
      }
      let nextPartial: { aTargetExit: number; bTargetExit: number } | undefined;
      if (partialTarget && (reason === 'rolling_unwind' || reason === 'revert')) {
        const aInfo = legInfo(position, 'a'), bInfo = legInfo(position, 'b');
        if (!aInfo || !bInfo) return false;
        const aDec = aInfo.market.sizeDecimals ?? 0, bDec = bInfo.market.sizeDecimals ?? 0;
        const remA = remainingOf(position.a), remB = remainingOf(position.b);
        const coversFull = partialTarget.aQty >= remA - 1e-12 && partialTarget.bQty >= remB - 1e-12;
        if (!coversFull) {
          const closeA = floorTo(Math.min(partialTarget.aQty, remA), aDec);
          const closeB = floorTo(Math.min(partialTarget.bQty, remB), bDec);
          const minCloseA = Math.max(stepOf(aInfo), aInfo.market.minBase), minCloseB = Math.max(stepOf(bInfo), bInfo.market.minBase);
          if (closeA < minCloseA || closeB < minCloseB) return false;
          const afterA = floorTo(remA - closeA, aDec), afterB = floorTo(remA - closeA === 0 ? 0 : remB - closeB, bDec);
          const qa = deps.quote(aInfo), qb = deps.quote(bInfo);
          const pxA = qa ? (qa.bid + qa.ask) / 2 : (position.a.qty > 0 ? position.a.entryQuote / position.a.qty : 0);
          const pxB = qb ? (qb.bid + qb.ask) / 2 : (position.b.qty > 0 ? position.b.entryQuote / position.b.qty : 0);
          const minRemA = Math.max(aInfo.market.minQuote, 10), minRemB = Math.max(bInfo.market.minQuote, 10);
          const keepPartial = afterA >= minCloseA && afterB >= minCloseB
            && afterA * pxA >= minRemA && afterB * pxB >= minRemB;
          if (keepPartial) {
            nextPartial = { aTargetExit: position.a.exitQty + closeA, bTargetExit: position.b.exitQty + closeB };
          }
        } else if (remA < stepOf(aInfo) - 1e-12 && remB < stepOf(bInfo) - 1e-12) {
          return false;
        }
      }
      saveCloseTransition(position, () => {
        position.state = 'closing'; position.closeReason = reason; position.closeSignalAt = signalAt; position.tries = 0; position.retryAt = 0;
        if (nextPartial) position.partialClose = nextPartial;
        else delete position.partialClose;
        if (nextRollingBounds) position.rollingUnwindBounds = nextRollingBounds;
        else delete position.rollingUnwindBounds;
      }, () => {
        revertCooldownUntil.delete(position.id);
        if ((reason === 'revert' || reason === 'rolling_unwind') && isRollingPosition(position)) {
          pairStaggerCloseAt.set(position.symbol, now());
          bumpStateEpoch();
        }
      }, command);
      return true;
    }
    // 还在开仓的不动：开仓走完变成持有中后，引擎下一次判断会再给出平仓信号。
    return false;
  }
  function flushSkipStats(): void {
    if (!skipDirty) return;
    skipDirty = false; skipSavedAt = now();
    try { (store.saveLiveState ?? store.setState)(LIVE_SKIP_STATS_KEY, skipStats, skipSavedAt); } catch (error) { log(`varlighter: 实盘跳过统计写入失败：${message(error)}`); }
  }
  function skip(key: string, reason: string): string {
    const time = now(), today = dayStart(time);
    lastSkip = { at: time, symbol: key, reason };
    if (skipStats.day !== today) skipStats = { day: today, total: 0, byReason: {} };
    const bucket = Object.keys(skipStats.byReason).length >= 32 && !(skipBucket(reason) in skipStats.byReason) ? '其他原因' : skipBucket(reason);
    skipStats.total++;
    skipStats.byReason[bucket] = (skipStats.byReason[bucket] ?? 0) + 1;
    // 行情流推送判断下，同一个原因一秒里可能被挡很多次：统计每次都记，落库（一次同步刷盘）最多一秒一次，余下的由下一次推进补上。
    skipDirty = true;
    if (Math.abs(time - skipSavedAt) >= SKIP_SAVE_MS) flushSkipStats();
    const id = `${key}\n${reason}`;
    if (time - (skipEventAt.get(id) ?? -Infinity) >= SKIP_EVENT_MS) {
      skipEventAt.set(id, time);
      if (skipEventAt.size > 200) skipEventAt.delete(skipEventAt.keys().next().value!);
      event(key, `实盘没有开仓：${reason}`);
    }
    return reason;
  }

  /** 最近 50 笔已结束的持仓，以及其中排不下的更早的有成交持仓（两者里有成交的合起来是最近 50 笔有成交的）。 */
  function closedLists(): { trades: LivePosition[]; tradedMore?: LivePosition[] } {
    const version = store.liveClosedVersion?.();
    if (!closedCache || (version !== undefined && closedCache.version !== version)) {
      const trades = store.liveClosed(LIVE_TRADES_SHOWN), listed = new Set(trades.map(position => position.id));
      closedCache = { version, trades, tradedMore: store.liveTradedClosed?.(LIVE_TRADES_SHOWN).filter(position => !listed.has(position.id)) };
    }
    return { trades: closedCache.trades, ...(closedCache.tradedMore && { tradedMore: closedCache.tradedMore }) };
  }

  /** 两阶段更新实盘设置：write() 仅在事务内写库，待外层 COMMIT 成功后再执行 apply() 发布内存状态与事件。 */
  function prepareUpdate(body: unknown, known: (key: string) => boolean): { next: LiveSettings; write: () => void; apply: () => LiveSettings } {
    if (!isObject(body)) throw new LiveError('invalid_params', '实盘设置格式无效');
    const { exec: execRaw, ...rest } = body;
    const hasBase = Object.keys(rest).length > 0, hasExec = 'exec' in body;
    const next = hasBase
      ? readLiveSettings({ on: settings.on, pairs: settings.pairs, limits: settings.limits, ...rest }, key => known(key) || (!('pairs' in rest) && settings.pairs.includes(key)))
      : settings;
    const nextExec = hasExec ? readLiveExecSettings(execRaw, execSettings) : execSettings;
    return {
      next,
      write() {
        if (!hasBase && !hasExec) return;
        const save = store.saveLiveState ?? store.setState, time = now();
        store.writeLiveTransaction(() => {
          if (hasBase) save(LIVE_SETTINGS_KEY, next, time);
          if (hasExec) {
            const { legacy, more, brakes, stop } = execParts(nextExec);
            save(LIVE_EXEC_KEY, legacy, time);
            save(LIVE_EXEC_MORE_KEY, more, time);
            save(LIVE_EXEC_BRAKES_KEY, brakes, time);
            save(LIVE_EXEC_STOP_KEY, stop, time);
          }
        });
      },
      apply() {
        const turnedOn = next.on && !settings.on;
        if (next.on !== settings.on) resetExternalProbe();
        settings = next;
        execSettings = nextExec;
        bumpStateEpoch();
        pruneBrakeHistory();
        if (hasBase) event(null, `实盘设置已更新：总开关${next.on ? '开' : '关'}，配对 ${next.pairs.length} 个，单笔 ${fmt(next.limits.perTradeUsd, 0)} 美元、最多 ${next.limits.maxOpen} 笔、当日亏损上限 ${fmt(next.limits.dailyLossUsd, 0)} 美元`);
        if (hasExec) event(null, `实盘执行优化已更新：第一腿滑点 ${nextExec.openLegASlippageBps} bps、信号确认 ${nextExec.confirmMs} ms、未成冷却 ${nextExec.notFilledCooldownSec} s、倍率上限 ${nextExec.maxLeverage}×、余额缩量${nextExec.autoSizeByBalance ? '开' : '关'}、先发${nextExec.firstLeg === 'entropy' ? ' Entropy 腿' : ' A 腿'}、第二腿等待 ${nextExec.hedgeWaitSec} s（间隔 ${nextExec.hedgeRetryMs} ms、不利 ${nextExec.hedgeAbortBps} bps 放弃、经济边界 ${nextExec.hedgeEdgeBps} bps）、回归平仓保利 ${nextExec.revertMinNetBps} bps、对冲腿静默 ${nextExec.hedgeQuietMs} ms、开仓报价年龄 ${nextExec.openQuoteMaxAgeMs} ms、信号延迟 ${nextExec.openSignalMaxLagMs} ms、波幅暂停 ${nextExec.volatilityPauseBps} bps/${nextExec.volatilityPauseSec} s、漏单暂停 ${nextExec.missPauseCount} 次/${nextExec.missPauseSec} s、动量过滤 ${nextExec.momentumBlockBps} bps、止损确认 ${nextExec.stopConfirmMs} ms`);
        if (turnedOn) log('varlighter: 实盘总开关已打开');
        return settings;
      },
    };
  }

  return {
    /**
     * 策略给出开仓信号：实盘检查（总开关、勾选、凭据、余额按 95% 缩量、限额、预演、两腿此刻的报价与实时价差）都通过时返回提交开仓的函数，否则返回不开的原因。
     * 检查与提交分开：引擎先把这一刻的样本落盘，再提交。
     */
    prepare(pair: PairInfo, signal: LiveSignal, sample: Sample): string | ((postSend?: () => void) => void) {
      return withKeysSnapshot(() => {
      const hotMemo: BlockerMemo = { venues: new Map() };
      const decisionAt = signal.signalAt ?? now();
      const l2Band = Boolean(signal.l2Band || signal.clipPolicy?.profile === 'l2_band');
      const netMeta = signal.l2NetExec;
      const isCrossUnwind = netMeta?.mode === 'cross_unwind';
      const isCrossFlip = netMeta?.mode === 'cross_zero_flip';
      const targetIdSet = netMeta ? new Set(netMeta.targets.map(item => item.id)) : undefined;
      const checkTargetsAndCooldown = (memo?: BlockerMemo): string | null => {
        if (!netMeta) return null;
        if (!isLiveVenue(pair.a.venue) || !isLiveVenue(pair.b.venue)) return '带 Var 腿的配对不上实盘';
        const { keys, problem } = memo ? (memo.keys ??= deps.keys.read()) : deps.keys.read();
        if (problem) return problem;
        for (const venue of [pair.a.venue, pair.b.venue]) {
          if (!keys[keyVenueOf(venue, keys)]) return `${VENUE_NAMES[venue]} 还没有录入凭据`;
          let vErr = memo?.venues.get(venue);
          if (vErr === undefined) { vErr = deps.venueProblem(venue); memo?.venues.set(venue, vErr); }
          if (vErr) return vErr;
        }
        const samePair = [...active.values()].filter(pos => pos.symbol === pair.key);
        if (samePair.some(pos => !targetIdSet?.has(pos.id) && (pos.state === 'opening' || pos.state === 'closing' || Boolean(pos.closingBy)))) {
          return '这个配对有在途平仓，等待完成后再减仓';
        }
        for (const t of netMeta.targets) {
          const cur = active.get(t.id);
          if (!cur || cur.state !== 'open' || cur.closingBy || cur.pending || cur.pendingB) {
            return '协调目标切片状态已变化';
          }
        }
        const cooldownMs = signal.clipPolicy?.clipCooldownMs ?? 1_000;
        if (now() - (pairStaggerCloseAt.get(pair.key) ?? -Infinity) < cooldownMs) {
          return '连续滚动平仓节拍冷却中';
        }
        return null;
      };
      const minFloor = Math.max(10, pair.a.market.minQuote, pair.b.market.minQuote);
      const revCheckUsd = isCrossFlip && signal.exactPlan && netMeta
        ? Math.max(minFloor, Math.round(Math.max(
            Math.max(0, signal.exactPlan.aQty - netMeta.oldTotalA) * signal.exactPlan.aExpected,
            Math.max(0, signal.exactPlan.bQty - netMeta.oldTotalB) * signal.exactPlan.bExpected,
          ) * 100) / 100)
        : null;
      let activeMode: L2NetExecMeta['mode'] | undefined = netMeta?.mode;
      const isCrossUnwindMode = () => activeMode === 'cross_unwind';
      const isCrossFlipMode = () => activeMode === 'cross_zero_flip';
      const parallel = signal.openMode === 'parallel_ioc';
      const first: LegName = l2Band && execSettings.firstLeg === 'entropy' && pair.b.venue === 'entropy'
        ? 'b'
        : l2Band && execSettings.firstLeg === 'entropy' && pair.a.venue === 'entropy'
          ? 'a'
          : firstLegOf(pair);
      const rawIocSlip = Math.min(signal.iocSlippageBps ?? settings.limits.slippageBps, settings.limits.slippageBps);
      const wideSeqIoc = !parallel && l2Band && (signal.clipPolicy?.l2HedgeMode ?? 'wide_ioc') === 'wide_ioc';
      const depthCheckEarly = parallel && !l2Band ? parallelDepthBudget(pair, signal.direction, Math.min(signal.notionalUsd, settings.limits.perTradeUsd), now()) : null;
      const iocSlip = l2Band
        ? rawIocSlip
        : (depthCheckEarly?.kind === 'sized' && depthCheckEarly.verifiedBoth ? rawIocSlip : Math.min(rawIocSlip, UNVERIFIED_PARALLEL_IOC_SLIP_CAP_BPS));
      const wideSeqSlip = Math.min(Math.max(25, signal.iocSlippageBps ?? 35), settings.limits.slippageBps);
      const slipA = parallel ? iocSlip : (first === 'a' ? execSettings.openLegASlippageBps : wideSeqIoc ? wideSeqSlip : settings.limits.slippageBps);
      const slipB = parallel ? iocSlip : (first === 'b' ? execSettings.openLegASlippageBps : wideSeqIoc ? wideSeqSlip : settings.limits.slippageBps);

      const buildPlanFromExact = (
        ep: NonNullable<LiveSignal['exactPlan']>,
        effectiveUsd: number,
        boundedUnwind: boolean,
      ): { plan: OrderPlan; notionalUsd: number } | { error: string } => {
        const scale = ep.notionalUsd > 0 && effectiveUsd < ep.notionalUsd - 1e-6 ? effectiveUsd / ep.notionalUsd : 1;
        const maxAByPerTrade = ep.aExpected > 0 && ep.bExpected > 0
          ? Math.min(settings.limits.perTradeUsd / ep.aExpected, settings.limits.perTradeUsd / (ep.bExpected * pair.ratio))
          : Infinity;
        const stepAVal = stepOf(pair.a);
        const { aQty: rawQA, bQty: rawQB } = boundedUnwind && netMeta
          ? quantizeBoundedPairQty(Math.min(ep.aQty * scale, netMeta.oldTotalA, netMeta.oldTotalB / pair.ratio, maxAByPerTrade), pair.ratio, pair.a.market.sizeDecimals, pair.b.market.sizeDecimals, netMeta.oldTotalA, netMeta.oldTotalB)
          : quantizePairQty(ep.aQty * scale, pair.ratio, pair.a.market.sizeDecimals, pair.b.market.sizeDecimals);
        let qA = rawQA, qB = rawQB;
        let baseNotional = Math.max(qA * ep.aExpected, qB * ep.bExpected);
        if (boundedUnwind && netMeta && Math.round(baseNotional * 100) / 100 > settings.limits.perTradeUsd && qA > stepAVal) {
          ({ aQty: qA, bQty: qB } = quantizeBoundedPairQty(qA - stepAVal, pair.ratio, pair.a.market.sizeDecimals, pair.b.market.sizeDecimals, netMeta.oldTotalA, netMeta.oldTotalB));
          baseNotional = Math.max(qA * ep.aExpected, qB * ep.bExpected);
        }
        const sideA: Side = signal.direction === 'a_rich' ? 'sell' : 'buy';
        const sideB: Side = signal.direction === 'a_rich' ? 'buy' : 'sell';
        const [limitA, limitAText] = limitPrice(pair.a, sideA, ep.aExpected, slipA);
        const [limitB, limitBText] = limitPrice(pair.b, sideB, ep.bExpected, slipB);
        const finalNotional = Math.round(baseNotional * 100) / 100;
        const coversAllOld = boundedUnwind && Boolean(netMeta)
          && qA >= netMeta!.oldTotalA - stepAVal / 2
          && qB >= netMeta!.oldTotalB - stepOf(pair.b) / 2;
        const minOk = qA > 0 && qB > 0
          && finalNotional <= settings.limits.perTradeUsd
          && (coversAllOld || (
            (pair.a.market.minBase <= 0 || qA >= pair.a.market.minBase)
            && (pair.b.market.minBase <= 0 || qB >= pair.b.market.minBase)
            && (pair.a.market.minQuote <= 0 || qA * ep.aExpected >= pair.a.market.minQuote)
            && (pair.b.market.minQuote <= 0 || qB * ep.bExpected >= pair.b.market.minQuote)
          ));
        if (!minOk) return { error: 'L2 穿档数量不足最小下单规格' };
        const cappedNotional = boundedUnwind ? finalNotional : Math.min(effectiveUsd, finalNotional);
        return {
          notionalUsd: cappedNotional,
          plan: {
            symbol: pair.key, direction: signal.direction, notionalUsd: cappedNotional, at: sample.t, ready: true, checks: [], sequence: [],
            legs: [
              { venue: pair.a.venue, side: sideA, qty: pair.a.market.sizeDecimals !== null ? qA.toFixed(pair.a.market.sizeDecimals) : String(qA), expected: ep.aExpected, limit: limitAText, notionalUsd: qA * ep.aExpected, fields: { limitA } },
              { venue: pair.b.venue, side: sideB, qty: pair.b.market.sizeDecimals !== null ? qB.toFixed(pair.b.market.sizeDecimals) : String(qB), expected: ep.bExpected, limit: limitBText, notionalUsd: qB * ep.bExpected, fields: { limitB } },
            ],
          },
        };
      };

      const requestedUsd = signal.exactPlan
        ? Math.min(signal.exactPlan.notionalUsd, signal.notionalUsd, settings.limits.perTradeUsd)
        : Math.min(signal.notionalUsd, settings.limits.perTradeUsd);
      let reason: string | null = signalLagProblem(decisionAt) ?? (netMeta ? checkTargetsAndCooldown(hotMemo) : null);
      let checked: string | { notionalUsd: number } = isCrossUnwindMode()
        ? { notionalUsd: requestedUsd }
        : resolveBlocker(pair, revCheckUsd ?? requestedUsd, signal.clipPolicy, signal.direction, targetIdSet, hotMemo);
      if (!reason && isCrossFlipMode() && (typeof checked === 'string' || (revCheckUsd !== null && checked.notionalUsd < revCheckUsd))) {
        activeMode = 'cross_unwind';
        checked = { notionalUsd: settings.limits.perTradeUsd };
      } else if (!reason && typeof checked === 'string') {
        reason = checked;
      }
      const notionalUsd = isCrossFlipMode() ? requestedUsd : (typeof checked === 'string' ? requestedUsd : checked.notionalUsd);
      const depthCheck = !isCrossUnwindMode() && !isCrossFlipMode() && parallel && !l2Band && !reason
        ? parallelDepthBudget(pair, signal.direction, notionalUsd, now())
        : (!isCrossUnwindMode() ? depthCheckEarly : null);
      if (!l2Band && depthCheck?.kind === 'blocked' && !reason) reason = depthCheck.reason;
      let effectiveNotionalUsd = !l2Band && depthCheck && depthCheck.kind !== 'blocked' ? depthCheck.notionalUsd : notionalUsd;

      let plan: OrderPlan | null = null;
      if (!reason && signal.exactPlan) {
        const built = buildPlanFromExact(signal.exactPlan, effectiveNotionalUsd, isCrossUnwindMode());
        if ('error' in built) reason = built.error;
        else { plan = built.plan; effectiveNotionalUsd = built.notionalUsd; }
      } else {
        plan = reason ? null : orderPlan(pair, sample, signal.direction, effectiveNotionalUsd, slipA, now(), slipB, first, parallel);
      }
      // L208：折算为离散步长数量后再次核对，不得超过盘口可用基础数量的 80%；若超出一档则按合法最大离散步长反算收敛美元额。
      if (plan?.ready && depthCheck?.kind === 'sized') {
        const qtyA = Number(plan.legs[0].qty), qtyB = Number(plan.legs[1].qty);
        const overA = depthCheck.aBaseCap !== null && qtyA > depthCheck.aBaseCap + 1e-12;
        const overB = depthCheck.bBaseCap !== null && qtyB > depthCheck.bBaseCap + 1e-12;
        if (overA || overB) {
          const stepFloor = (cap: number, dec: number | null) => {
            if (dec === null) return cap;
            const scale = 10 ** dec;
            return Math.floor((cap + 1e-12) * scale) / scale;
          };
          const bMid = (sample.bBid0 + sample.bAsk0) / 2;
          const capUsdA = depthCheck.aBaseCap !== null ? stepFloor(depthCheck.aBaseCap, pair.a.market.sizeDecimals) * pair.ratio * bMid : Infinity;
          const capUsdB = depthCheck.bBaseCap !== null ? stepFloor(depthCheck.bBaseCap, pair.b.market.sizeDecimals) * bMid : Infinity;
          const tighterUsd = bMid > 0 ? Math.min(capUsdA, capUsdB) : 0;
          if (!(tighterUsd >= minFloor && tighterUsd < effectiveNotionalUsd)) {
            reason = '两腿实时盘口数量不足，放弃开仓';
            plan = null;
          } else {
            effectiveNotionalUsd = tighterUsd;
            plan = orderPlan(pair, sample, signal.direction, effectiveNotionalUsd, slipA, now(), slipB, first, parallel);
            if (plan.ready && ((depthCheck.aBaseCap !== null && Number(plan.legs[0].qty) > depthCheck.aBaseCap + 1e-12) || (depthCheck.bBaseCap !== null && Number(plan.legs[1].qty) > depthCheck.bBaseCap + 1e-12))) {
              reason = '两腿实时盘口数量不足，放弃开仓';
              plan = null;
            }
          }
        }
      }
      if (plan && !plan.ready) reason = plan.checks.find(check => !check.ok)?.label ?? '下单预演没有通过';
      // 样本可能有一腿是旧的：两腿此刻的可成交价都不能比预演的限价差，且实时双腿价差仍满足开仓门槛（L100）。
      if (plan && !reason) {
        reason = quoteProblem(pair.a, plan.legs[0].side, Number(plan.legs[0].limit))
          ?? quoteProblem(pair.b, plan.legs[1].side, Number(plan.legs[1].limit))
          ?? (l2Band ? l2QuoteLagProblem(pair.a, pair.b) : null);
      }
      if (plan && !reason && !isCrossUnwindMode()) {
        const checkLiveSpread = shouldCheckLiveSpread(l2Band, signal.clipPolicy);
        const spreadStrategy = { ...signal.strategy, notionalUsd: effectiveNotionalUsd, ...(signal.check && { check: signal.check }), ...(l2Band && { l2Band: true }) };
        const leadInfo = first === 'a' ? pair.a : pair.b, hedgeInfo = first === 'a' ? pair.b : pair.a;
        const openGuardErr = (signal.check && checkLiveSpread ? liveSpreadProblem(pair.a, pair.b, pair.ratio, signal.direction, spreadStrategy) : null)
          ?? marketBrakeProblem(pair.key, pair.a, pair.b, leadInfo, hedgeInfo, first === 'a' ? plan.legs[0].side : plan.legs[1].side, requestRecheck(pair.key), signal.clipPolicy?.l2ShortVolCapBps);
        if (openGuardErr) {
          if (isCrossFlipMode() && signal.exactPlan && netMeta) {
            activeMode = 'cross_unwind';
            const rebuilt = buildPlanFromExact(signal.exactPlan, settings.limits.perTradeUsd, true);
            if ('error' in rebuilt) {
              reason = rebuilt.error;
              plan = null;
            } else {
              plan = rebuilt.plan;
              effectiveNotionalUsd = rebuilt.notionalUsd;
              reason = quoteProblem(pair.a, plan.legs[0].side, Number(plan.legs[0].limit))
                ?? quoteProblem(pair.b, plan.legs[1].side, Number(plan.legs[1].limit))
                ?? (l2Band ? l2QuoteLagProblem(pair.a, pair.b) : null);
            }
          } else {
            reason = openGuardErr;
          }
        }
      }
      if (reason || !plan) return skip(pair.key, reason ?? '下单预演没有通过');
      const depthTier: 'both' | 'partial' | 'unverified' = depthCheck?.kind === 'sized' ? (depthCheck.verifiedBoth ? 'both' : 'partial') : 'unverified';
      const shrunkByDepth = depthCheck?.kind === 'sized' && (depthCheck.shrunk || effectiveNotionalUsd < notionalUsd - 1e-6);
      let activePlan = plan;
      let activeNotionalUsd = effectiveNotionalUsd;
      const preparedAt = now();
      const preparedEpoch = stateEpoch;
      const preparedClosedVersion = store.liveClosedVersion?.() ?? null;
      const preparedKeys = hotMemo.keys?.keys ?? null;
      const snapQuote = (q: ReturnType<LiveDeps['quote']>) =>
        q
          ? {
              bid: q.bid,
              ask: q.ask,
              bidSz: q.bidSz ?? null,
              askSz: q.askSz ?? null,
              at: q.at,
              changedAt: q.changedAt,
              src: q.src ?? null,
              deliveryLagMs: q.deliveryLagMs ?? null,
              streamLagMs: q.streamLagMs ?? null,
            }
          : null;
      const sameQuote = (a: ReturnType<typeof snapQuote>, b: ReturnType<LiveDeps['quote']>) =>
        a === null
          ? b === null
          : (b !== null
            && a.bid === b.bid
            && a.ask === b.ask
            && a.bidSz === (b.bidSz ?? null)
            && a.askSz === (b.askSz ?? null)
            && a.at === b.at
            && a.changedAt === b.changedAt
            && a.src === (b.src ?? null)
            && a.deliveryLagMs === (b.deliveryLagMs ?? null)
            && a.streamLagMs === (b.streamLagMs ?? null));
      const preparedQa = snapQuote(deps.quote(pair.a));
      const preparedQb = snapQuote(deps.quote(pair.b));
      const sameDepthSnap = (
        a: DepthSnapshot | { pending: string } | null,
        b: DepthSnapshot | { pending: string } | null,
      ): boolean => {
        if (a === b) return true;
        if (!a || !b) return false;
        if ('pending' in a || 'pending' in b) {
          return 'pending' in a && 'pending' in b && a.pending === b.pending;
        }
        return a.at === b.at && a.bids === b.bids && a.asks === b.asks;
      };
      const preparedDepthA = parallel && !l2Band ? (deps.depth?.(pair.a) ?? null) : null;
      const preparedDepthB = parallel && !l2Band ? (deps.depth?.(pair.b) ?? null) : null;
      const snapAcct = (venue: LiveVenue) => {
        const read = deps.account(venue);
        return read
          ? { at: read.at, snapshot: read.snapshot, avail: read.snapshot.available, accountMode: read.snapshot.accountMode, positions: read.snapshot.positions }
          : null;
      };
      const sameAcct = (a: ReturnType<typeof snapAcct>, venue: LiveVenue) => {
        const read = deps.account(venue);
        return a === null
          ? read === null
          : (read !== null
            && a.at === read.at
            && a.snapshot === read.snapshot
            && a.avail === read.snapshot.available
            && a.accountMode === read.snapshot.accountMode
            && a.positions === read.snapshot.positions);
      };
      const preparedAcctA = isLiveVenue(pair.a.venue) ? snapAcct(pair.a.venue) : null;
      const preparedAcctB = isLiveVenue(pair.b.venue) ? snapAcct(pair.b.venue) : null;
      return (postSend?: () => void) => {
        const hook: PostSendHook = { eventFired: false, callback: postSend, callbackFired: false, inFlightDispatch: false, deferred: false };
        let positionRef: LivePosition | null = null;
        try {
          withKeysSnapshot(() => {
            const time = now();
            const tryCommitDowngrade = (fallbackMsg: string): boolean => {
              if (!isCrossFlipMode() || !signal.exactPlan || !netMeta) { skip(pair.key, fallbackMsg); return false; }
              activeMode = 'cross_unwind';
              const rebuilt = buildPlanFromExact(signal.exactPlan, settings.limits.perTradeUsd, true);
              if ('error' in rebuilt) { skip(pair.key, rebuilt.error); return false; }
              const qErr = quoteProblem(pair.a, rebuilt.plan.legs[0].side, Number(rebuilt.plan.legs[0].limit))
                ?? quoteProblem(pair.b, rebuilt.plan.legs[1].side, Number(rebuilt.plan.legs[1].limit))
                ?? (l2Band ? l2QuoteLagProblem(pair.a, pair.b) : null);
              if (qErr) { skip(pair.key, qErr); return false; }
              activePlan = rebuilt.plan;
              activeNotionalUsd = rebuilt.notionalUsd;
              return true;
            };
            const commitMemo: BlockerMemo = { venues: new Map() };
            const { keys, problem: keysProblem } = (commitMemo.keys = deps.keys.read());
            const checkVenueOk = (venue: LiveVenue) => {
              let missing = commitMemo.venues.get(venue);
              if (missing === undefined) { missing = deps.venueProblem(venue); commitMemo.venues.set(venue, missing); }
              return !missing;
            };
            // 注：prepare()/commit() 的 checkOpen 传入 draft=undefined，deps.strategyProblem 不会在此调用（仅在非直通 firstLegProblem 中触发）。
            const sameSyncPrepare = !busy
              && time === preparedAt
              && stateEpoch === preparedEpoch
              && !deps.stopped?.()
              && !keysProblem
              && preparedKeys !== null
              && keys === preparedKeys
              && preparedClosedVersion !== null
              && (store.liveClosedVersion?.() ?? null) === preparedClosedVersion
              && signalLagProblem(decisionAt) === null
              && sameQuote(preparedQa, deps.quote(pair.a))
              && sameQuote(preparedQb, deps.quote(pair.b))
              && (!parallel || l2Band || (sameDepthSnap(preparedDepthA, deps.depth?.(pair.a) ?? null) && sameDepthSnap(preparedDepthB, deps.depth?.(pair.b) ?? null)))
              && (!isLiveVenue(pair.a.venue) || (sameAcct(preparedAcctA, pair.a.venue) && checkVenueOk(pair.a.venue)))
              && (!isLiveVenue(pair.b.venue) || (sameAcct(preparedAcctB, pair.b.venue) && checkVenueOk(pair.b.venue)))
              && (isCrossUnwindMode() || !deps.externalBlock || (
                (!isLiveVenue(pair.a.venue) || !deps.externalBlock(pair.a.venue, pair.a.symbol, { reduceOnly: false }))
                && (!isLiveVenue(pair.b.venue) || !deps.externalBlock(pair.b.venue, pair.b.symbol, { reduceOnly: false }))
              ));
            if (!sameSyncPrepare) {
              const lateLag = signalLagProblem(decisionAt) ?? (netMeta ? checkTargetsAndCooldown(commitMemo) : null);
              if (lateLag) { skip(pair.key, lateLag); return; }
              // 提交前再看一次：两次调用之间别处可能已在这个配对或这条腿上开了仓；翻仓新开受限时自动降级为纯减仓。
              const late = isCrossUnwindMode()
                ? { notionalUsd: activeNotionalUsd }
                : resolveBlocker(pair, revCheckUsd ?? requestedUsd, signal.clipPolicy, signal.direction, targetIdSet, commitMemo);
              if (typeof late === 'string') {
                if (!tryCommitDowngrade(late)) return;
              } else if (isCrossFlipMode() && revCheckUsd !== null && late.notionalUsd < revCheckUsd) {
                if (!tryCommitDowngrade('翻仓新增反向可用额度不足，退回纯减仓')) return;
              } else if (!isCrossFlipMode() && late.notionalUsd < activeNotionalUsd) {
                skip(pair.key, '可用余额变化，放弃本次机会');
                return;
              }
              if (parallel && !l2Band) {
                const [pA, pB] = activePlan.legs;
                const depthProblem = parallelDepthProblem(pair, signal.direction, activeNotionalUsd, time, Number(pA.qty), Number(pB.qty), depthTier);
                if (depthProblem) {
                  skip(pair.key, depthProblem);
                  return;
                }
              }
              let [chkA, chkB] = activePlan.legs;
              const lateQuote = quoteProblem(pair.a, chkA.side, Number(chkA.limit))
                ?? quoteProblem(pair.b, chkB.side, Number(chkB.limit))
                ?? (l2Band ? l2QuoteLagProblem(pair.a, pair.b) : null);
              if (lateQuote) { skip(pair.key, lateQuote); return; }
              if (!isCrossUnwindMode()) {
                const checkLateSpread = shouldCheckLiveSpread(l2Band, signal.clipPolicy);
                const leadInfo = first === 'a' ? pair.a : pair.b, hedgeInfo = first === 'a' ? pair.b : pair.a;
                const openLateGuard = (signal.check && checkLateSpread ? liveSpreadProblem(pair.a, pair.b, pair.ratio, signal.direction, { ...signal.strategy, notionalUsd: activeNotionalUsd, check: signal.check, ...(l2Band && { l2Band: true }) }) : null)
                  ?? marketBrakeProblem(pair.key, pair.a, pair.b, leadInfo, hedgeInfo, first === 'a' ? chkA.side : chkB.side, requestRecheck(pair.key), signal.clipPolicy?.l2ShortVolCapBps);
                if (openLateGuard) {
                  if (!tryCommitDowngrade(openLateGuard)) return;
                }
              }
            }
            const [legA, legB] = activePlan.legs;
            const hashA = accountHashOf(pair.a.venue as LiveVenue, keys);
            const hashB = accountHashOf(pair.b.venue as LiveVenue, keys);
            if (!hashA || !hashB) { skip(pair.key, '交易凭据已变化'); return; }
            let inheritedShardA: number | undefined;
            let inheritedShardB: number | undefined;
            if (netMeta?.targets.length) {
              const targetItems = netMeta.targets.map(t => active.get(t.id)).filter((p): p is LivePosition => Boolean(p));
              const shardsA = new Set(targetItems.map(p => p.a.accountIndex));
              const shardsB = new Set(targetItems.map(p => p.b.accountIndex));
              if (shardsA.size > 1 || shardsB.size > 1) {
                skip(pair.key, '跨子账户分片持仓不支持单笔汇总跨片减仓，改走按分片独立减仓');
                return;
              }
              inheritedShardA = targetItems[0]?.a.accountIndex;
              inheritedShardB = targetItems[0]?.b.accountIndex;
            }
            const leg = (info: LegInfo, side: Side, accountHash: string, accountIndex?: number): LiveLeg => ({
              venue: info.venue as LiveVenue,
              accountHash,
              ...(accountIndex !== undefined ? { accountIndex } : {}),
              symbol: positionSymbol(info),
              side,
              qty: 0,
              entryQuote: 0,
              exitQty: 0,
              exitQuote: 0,
              feesUsd: 0,
              estimated: false,
              market: info.market,
              code: info.symbol,
            });
            const id = `l${time.toString(36)}-${(++sequence).toString(36)}`;
            const position: LivePosition = {
              // paperId 取自己的编号：本版本不读它；回滚到 v0.111.2 时旧版本找不到这个编号的模拟持仓，会立即只减仓平掉（docs/dexspread.md 18.3）。
              id, paperId: id, symbol: pair.key, direction: signal.direction, ratio: pair.ratio, state: 'opening', step: 'a',
              ...(parallel && { openMode: 'parallel_ioc' }),
              openedAt: time, updatedAt: time, closedAt: null, a: leg(pair.a, legA.side, hashA, inheritedShardA), b: leg(pair.b, legB.side, hashB, inheritedShardB),
              ...(!parallel && first === 'b' && { first }),
              plan: { qty: Number(legA.qty), limit: Number(legA.limit), bLimit: Number(legB.limit), expected: legA.expected, ...((parallel || first === 'b' || l2Band || Boolean(netMeta)) && { bQty: Number(legB.qty), bExpected: legB.expected }) },
              pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
              ...(netMeta && activeMode && { l2NetExec: { ...netMeta, mode: activeMode, phase: 'executing' } }),
              strategy: {
                ...signal.strategy,
                notionalUsd: activeNotionalUsd,
                ...(execSettings.maxLeverage > 1 && { maxLeverage: execSettings.maxLeverage }),
                ...(signal.check && { check: signal.check }),
                ...(signal.clipPolicy?.isArb && { arb: true }),
                ...(signal.clipPolicy && { clipPolicy: signal.clipPolicy }),
                ...(l2Band && { l2Band: true, l2IocSlippageBps: iocSlip, ...(wideSeqIoc && { l2HedgeSlippageBps: wideSeqSlip }) }),
              },
            };
            const depthNote = shrunkByDepth ? `（实时盘口缩量：A ${depthCheck.aAvailUsd !== null ? fmt(depthCheck.aAvailUsd, 0) : '?'} / B ${depthCheck.bAvailUsd !== null ? fmt(depthCheck.bAvailUsd, 0) : '?'} 美元）` : '';
            const actionText = isCrossFlipMode() ? '一枪跨零翻仓信号' : isCrossUnwindMode() ? '跨片减仓信号' : '实盘开仓信号';
            hook.signalEvent = () => {
              event(pair.key, `${actionText}：${signal.direction === 'a_rich' ? '卖 A 买 B' : '买 A 卖 B'}${l2Band ? '（L2 穿档）' : ''}${parallel ? '（双腿并发 IOC）' : first === 'b' ? '（先发 B 腿）' : ''}，名义 ${fmt(activeNotionalUsd, 0)} 美元，信号价差 ${fmt(signal.strategy.entrySpread, 1)} 基点，基线 ${fmt(signal.strategy.entryBaseline, 1)}${depthNote}`);
            };
            if (parallel && !l2Band) parallelDepthTier.set(position, depthTier);
            if (busy) {
              store.saveLive(position);
              active.set(position.id, position);
              bumpStateEpoch();
              dirty = true;
            } else {
              active.set(position.id, position);
              bumpStateEpoch();
              positionRef = position;
              // 延迟首笔落库至 sendBatch 的 saveLiveIntent 单次事务：开仓热路径只跑一次同步 fsync。
              unsavedDrafts.add(position);
              positionPostSend.set(position, hook);
              const refSignalAt = position.strategy?.signalBbo?.at ?? position.openedAt;
              const lagLimit = execSettings.openSignalMaxLagMs;
              const intentDeadlineAt = position.openedAt + INTENT_MAX_AGE_MS;
              // 对齐 prepare() 的 signal.signalAt 与发单前 signalBbo.at，并始终兜底 INTENT_MAX_AGE_MS（L100）。
              const deadlineAt = lagLimit > 0
                ? Math.min(Math.min(decisionAt, refSignalAt) + lagLimit, intentDeadlineAt)
                : intentDeadlineAt;
              const commitMono = deps.monoNow?.() ?? null;
              const fastToken: SyncOpenFastPath | null = (!deps.stopped?.() && time <= deadlineAt)
                ? {
                    position,
                    epoch: stateEpoch,
                    deadlineAt,
                    deadlineMono: commitMono !== null
                      ? commitMono + Math.max(0, deadlineAt - time)
                      : null,
                    keys,
                    yielded: false,
                  }
                : null;
              const prevFast = syncOpenFast;
              syncOpenFast = fastToken;
              try {
                kick();
              } finally {
                if (fastToken) fastToken.yielded = true;
                syncOpenFast = prevFast;
              }
            }
          });
        } finally {
          if (!hook.inFlightDispatch && !hook.deferred) {
            if (positionRef) positionPostSend.delete(positionRef);
            flushPostSend(hook);
          }
        }
      };
      });
    },
    /** 查询当前仓位是否因回归保利或冷却被挡下（引擎侧用于避免无效刷事件与写样本）。 */
    closeBlock(id: string, reason: string): string | null {
      const position = active.get(id);
      if (!position) return null;
      if (reason === 'revert') return staggerUnwindBlock(position, reason) ?? revertCloseBlock(position);
      if (reason === 'rolling_unwind') return staggerUnwindBlock(position, reason);
      return null;
    },
    /** 策略给出平仓信号：这个配对持有中的实盘持仓（或指定 positionId 的单个切片）两腿并发只减仓平掉；返回是否实际受理。 */
    signalClose(key: string, reason: string, signalAt = now(), positionId?: string): boolean {
      let accepted = false;
      for (const position of active.values()) {
        if (position.symbol === key && (!positionId || position.id === positionId) && requestClose(position, reason, signalAt)) {
          accepted = true;
        }
      }
      if (accepted) kick();
      return accepted;
    },
    /** 按持仓编号触发单笔切片平仓（多切片套利模式用，可选 partialTarget 指定 L2 部分减仓目标量）；返回是否实际受理。 */
    signalClosePosition(
      id: string,
      reason: string,
      signalAt = now(),
      partialTarget?: { aQty: number; bQty: number; aExpected?: number; bExpected?: number; iocSlippageBps?: number },
    ): boolean {
      const position = active.get(id);
      const accepted = position ? requestClose(position, reason, signalAt, undefined, partialTarget) : false;
      if (accepted) kick();
      return accepted;
    },
    /** 未结束的实盘持仓（开仓中、持有中、平仓中、需要人工处理）。 */
    active: (): LivePosition[] => [...active.values()],
    /** 每秒调用一次：推进在途的持仓、对账。 */
    tick(): void { flushSkipStats(); kick(); },
    /** 等当前这一轮推进（含溢出重调度）结束（测试与停服等待用）。 */
    async idle(): Promise<void> { while (busy || reschedulePending) await new Promise(resolve => setImmediate(resolve)); flushSkipStats(); },
    /**
     * 现在给这个配对一个开仓信号，实盘检查（总开关、勾选、停止与暂停、凭据、账户读数与余额、持仓占用与上限、当日亏损）会不会挡下：返回原因，不挡为 null。
     * 只读、不计入被挡统计；下单预演与两腿此刻的实时价差要等真有信号才看。
     */
    blocker(pair: PairInfo, notionalUsd: number, memo?: BlockerMemo, clipPolicy?: ArbClipPolicy, direction?: Direction, l2Targets?: ReadonlySet<string>): LiveBlock | null {
      const checked = checkOpen(pair, Math.min(notionalUsd, settings.limits.perTradeUsd), memo, undefined, clipPolicy, direction, l2Targets);
      return 'reason' in checked ? checked : null;
    },
    /** 引擎在一档变化时先记开仓刹车用的短历史。 */
    notePair,
    /** 配置变更后按最新启用状态清理不再需要的短历史缓存。 */
    syncBrakes: pruneBrakeHistory,
    /** 静默期满复判时入场信号已经不在：计入被挡统计（第 25 节）。 */
    recheckMissed(key: string): void { skip(key, QUIET_RECHECK_GONE); },
    drive,
    isBusy: () => busy || reschedulePending,
    alerts: (): LiveAlert[] => [...alerts],
    settings: () => settings,
    exec: () => execSettings,
    halt: () => runtime.halt,
    /** 这个配对开仓先发哪条腿。 */
    firstLeg: firstLegOf,
    prepareUpdate,
    /** 同一请求的设置一次提交，各键保留旧版认识的字段；提交成功后才发布。 */
    update(body: unknown, known: (key: string) => boolean): LiveSettings {
      const staged = prepareUpdate(body, known);
      staged.write();
      return staged.apply();
    },
    /** 手动平一笔实盘持仓，或按 (symbol, direction, ids) 一键原子平净仓（优先 1 笔并发 reduceOnly 汇总单，不平衡/单腿回退单事务批量平仓）。 */
    close(body: unknown, command?: DexCommandWrite): { ok: true; count?: number; carrierId?: string } {
      if (isObject(body) && typeof body.id === 'string') {
        const position = active.get(body.id);
        if (!position) throw new LiveError('not_found', '没有这笔实盘持仓', 404);
        if (position.finishPending) throw new LiveError('busy', FINISH_WAIT_NOTE, 409);
        if (isClosingLocked(position)) throw new LiveError('busy', '这笔持仓正处于跨片平仓/翻仓协调中，请稍候完成', 409);
        if (position.l2NetExec) throw new LiveError('busy', '这笔跨片/跨零协调执行单正在对冲结算中，请稍候完成', 409);
        if (position.state !== 'open' && !(position.state === 'closing' && (position.closeReason === 'revert' || position.closeReason === 'rolling_unwind'))) {
          throw new LiveError('busy', position.state === 'stuck' ? '这笔持仓需要人工处理' : '这笔持仓正在开仓或平仓中', 409);
        }
        requestClose(position, 'manual', now(), command);
        kick();
        return { ok: true };
      }
      if (!isObject(body) || typeof body.symbol !== 'string' || (body.direction !== 'a_rich' && body.direction !== 'a_cheap') || !Array.isArray(body.ids)) {
        throw new LiveError('not_found', '没有这笔实盘持仓', 404);
      }
      const { symbol, direction, ids: rawIds } = body;
      if (rawIds.length === 0 || rawIds.length > 200) {
        throw new LiveError('invalid', '平净仓切片列表无效', 400);
      }
      const seen = new Set<string>();
      const targets: LivePosition[] = [];
      const keysNow = deps.keys.read().keys;
      for (const rawId of rawIds) {
        if (typeof rawId !== 'string' || !rawId || seen.has(rawId)) {
          throw new LiveError('invalid', '平净仓切片编号无效或重复', 400);
        }
        seen.add(rawId);
        const pos = active.get(rawId);
        if (!pos) throw new LiveError('not_found', '部分实盘持仓已不存在，请刷新后重试', 404);
        if (pos.symbol !== symbol || pos.direction !== direction) {
          throw new LiveError('invalid', '所选持仓不属于同一标的或方向', 400);
        }
        if (pos.finishPending) throw new LiveError('busy', FINISH_WAIT_NOTE, 409);
        if (isClosingLocked(pos) || pos.l2NetExec) {
          throw new LiveError('busy', '所选持仓正处于跨片平仓/翻仓协调中，请稍候完成', 409);
        }
        if (pos.state !== 'open' && !(pos.state === 'closing' && (pos.closeReason === 'revert' || pos.closeReason === 'rolling_unwind'))) {
          throw new LiveError('busy', pos.state === 'stuck' ? '所选持仓包含需要人工处理的切片，请先单独处理' : '所选持仓包含正在开仓或平仓中的切片', 409);
        }
        if (pos.pending || pos.pendingB) {
          throw new LiveError('busy', '所选持仓仍有在途订单，请稍候完成', 409);
        }
        const bindErr = bindingProblem(pos, keysNow);
        if (bindErr) {
          throw new LiveError('busy', bindErr, 409);
        }
        targets.push(pos);
      }
      for (const other of active.values()) {
        if (other.symbol !== symbol) continue;
        if (other.l2NetExec) {
          throw new LiveError('busy', '该标的当前有协调执行单正在运行，请稍候完成后再平净仓', 409);
        }
        if (other.state !== 'stuck' && other.state !== 'closed' && (other.pending || other.pendingB)) {
          throw new LiveError('busy', '该标的当前有在途订单，请稍候完成后再平净仓', 409);
        }
      }
      targets.sort((x, y) => x.openedAt - y.openedAt || x.id.localeCompare(y.id));
      const time = now();
      if (targets.length === 1) {
        requestClose(targets[0]!, 'manual', time, command);
        kick();
        return { ok: true, count: 1 };
      }

      const firstTarget = targets[0]!;
      const aInfo = legInfo(firstTarget, 'a'), bInfo = legInfo(firstTarget, 'b');
      const uniformSpec = Boolean(aInfo && bInfo)
        && targets.every(item =>
          !item.singleLeg
          && item.a.venue === firstTarget.a.venue
          && item.b.venue === firstTarget.b.venue
          && item.a.symbol === firstTarget.a.symbol
          && item.b.symbol === firstTarget.b.symbol
          && item.ratio === firstTarget.ratio
          && item.a.accountHash === firstTarget.a.accountHash
          && item.b.accountHash === firstTarget.b.accountHash
          && bindingProblem(item, keysNow) === null);

      const fallbackBatchClosing = (): { ok: true; count: number } => {
        const nextCopies = targets.map(item => {
          const copy = structuredClone(item);
          copy.state = 'closing';
          copy.closeReason = 'manual';
          copy.closeSignalAt = time;
          delete copy.partialClose;
          delete copy.rollingUnwindBounds;
          copy.tries = 0;
          copy.retryAt = 0;
          copy.updatedAt = time;
          return copy;
        });
        writeDexChange(command, nextCopies[0]!.id, () => {
          store.writeLiveTransaction(() => {
            for (const copy of nextCopies) store.saveLive(copy);
            store.event(time, 'live', symbol, `实盘批量平仓（manual）：共 ${nextCopies.length} 笔切片`);
          });
        });
        for (const copy of nextCopies) {
          active.set(copy.id, copy);
          revertCooldownUntil.delete(copy.id);
        }
        bumpStateEpoch();
        kick();
        return { ok: true, count: nextCopies.length };
      };

      if (!uniformSpec || !aInfo || !bInfo) {
        return fallbackBatchClosing();
      }
      const aDec = aInfo.market.sizeDecimals ?? null, bDec = bInfo.market.sizeDecimals ?? null;
      const stepA = stepOf(aInfo), stepB = stepOf(bInfo);
      const ratio = firstTarget.ratio;
      const netTargets: L2NetTarget[] = targets.map(item => {
        const remA = roundQtyDecimals(Math.max(0, remainingOf(item.a)), aDec);
        const remB = roundQtyDecimals(Math.max(0, remainingOf(item.b)), bDec);
        const pxA = item.a.qty > 0 ? item.a.entryQuote / item.a.qty : 0;
        const pxB = item.b.qty > 0 ? item.b.entryQuote / item.b.qty : 0;
        const estNotional = Math.max(remA * pxA, remB * pxB);
        return {
          id: item.id,
          remA,
          remB,
          oldNotionalUsd: Number.isFinite(estNotional) && estNotional > 0 ? Math.round(estNotional * 100) / 100 : (item.strategy?.notionalUsd ?? 0),
        };
      });
      const oldTotalA = roundQtyDecimals(netTargets.reduce((sum, item) => sum + item.remA, 0), aDec);
      const oldTotalB = roundQtyDecimals(netTargets.reduce((sum, item) => sum + item.remB, 0), bDec);
      const oldTotalNotionalUsd = Math.round(netTargets.reduce((sum, item) => sum + item.oldNotionalUsd, 0) * 100) / 100;
      const { aQty: qA, bQty: qB } = quantizeBoundedPairQty(
        Math.min(oldTotalA, oldTotalB / ratio),
        ratio,
        aInfo.market.sizeDecimals,
        bInfo.market.sizeDecimals,
        oldTotalA,
        oldTotalB,
      );
      const balanced = qA >= stepA - 1e-12
        && qB >= stepB - 1e-12
        && Math.abs(oldTotalA - qA) < stepA * 0.99
        && Math.abs(oldTotalB - qB) < stepB * 0.99;
      if (!balanced || targets.some(item => item.a.accountIndex !== firstTarget.a.accountIndex || item.b.accountIndex !== firstTarget.b.accountIndex)) {
        return fallbackBatchClosing();
      }

      const carrierDirection: Direction = direction === 'a_rich' ? 'a_cheap' : 'a_rich';
      const sideA = opposite(firstTarget.a.side);
      const sideB = opposite(firstTarget.b.side);
      const qa = deps.quote(aInfo), qb = deps.quote(bInfo);
      const wideSlip = Math.min(300, Math.max(50, settings.limits.slippageBps));
      const fallbackPxA = firstTarget.a.qty > 0 ? firstTarget.a.entryQuote / firstTarget.a.qty : firstTarget.plan.limit;
      const fallbackPxB = firstTarget.b.qty > 0 ? firstTarget.b.entryQuote / firstTarget.b.qty : (firstTarget.plan.bLimit ?? firstTarget.plan.limit);
      const expectedA = qa ? (sideA === 'buy' ? qa.ask : qa.bid) : fallbackPxA;
      const expectedB = qb ? (sideB === 'buy' ? qb.ask : qb.bid) : fallbackPxB;
      const [limitA] = limitPrice(aInfo, sideA, expectedA, wideSlip);
      const [limitB] = limitPrice(bInfo, sideB, expectedB, wideSlip);
      const carrierId = `l${time.toString(36)}-${(++sequence).toString(36)}`;
      const carrier: LivePosition = {
        id: carrierId,
        paperId: carrierId,
        symbol,
        direction: carrierDirection,
        ratio,
        state: 'opening',
        step: 'a',
        openMode: 'parallel_ioc',
        openedAt: time,
        updatedAt: time,
        closedAt: null,
        a: {
          venue: firstTarget.a.venue,
          ...(firstTarget.a.accountHash && { accountHash: firstTarget.a.accountHash }),
          ...(firstTarget.a.accountIndex !== undefined && { accountIndex: firstTarget.a.accountIndex }),
          symbol: firstTarget.a.symbol,
          side: sideA,
          qty: 0,
          entryQuote: 0,
          exitQty: 0,
          exitQuote: 0,
          feesUsd: 0,
          estimated: false,
          ...(aInfo.market && { market: aInfo.market }),
          code: firstTarget.a.code ?? aInfo.symbol,
        },
        b: {
          venue: firstTarget.b.venue,
          ...(firstTarget.b.accountHash && { accountHash: firstTarget.b.accountHash }),
          ...(firstTarget.b.accountIndex !== undefined && { accountIndex: firstTarget.b.accountIndex }),
          symbol: firstTarget.b.symbol,
          side: sideB,
          qty: 0,
          entryQuote: 0,
          exitQty: 0,
          exitQuote: 0,
          feesUsd: 0,
          estimated: false,
          ...(bInfo.market && { market: bInfo.market }),
          code: firstTarget.b.code ?? bInfo.symbol,
        },
        plan: { qty: qA, limit: limitA, bQty: qB, bLimit: limitB, expected: expectedA, bExpected: expectedB },
        pending: null,
        tries: 0,
        retryAt: 0,
        closeReason: null,
        singleLeg: false,
        netUsd: null,
        note: '',
        l2NetExec: {
          mode: 'cross_unwind',
          closeReason: 'manual',
          targets: netTargets,
          oldTotalA,
          oldTotalB,
          oldTotalNotionalUsd,
          oldDirection: direction,
          phase: 'executing',
        },
        ...(firstTarget.strategy && {
          strategy: {
            ...firstTarget.strategy,
            notionalUsd: oldTotalNotionalUsd,
          },
        }),
      };
      const lockedCopies = targets.map(item => {
        const copy = structuredClone(item);
        copy.state = 'closing';
        copy.closeReason = 'manual';
        copy.closingBy = carrierId;
        copy.closeSignalAt = time;
        delete copy.partialClose;
        delete copy.rollingUnwindBounds;
        copy.tries = 0;
        copy.retryAt = 0;
        copy.waitSince = null;
        copy.updatedAt = time;
        return copy;
      });
      writeDexChange(command, carrierId, () => {
        store.writeLiveTransaction(() => {
          for (const copy of lockedCopies) store.saveLive(copy);
          store.saveLive(carrier);
          store.event(time, 'live', symbol, `实盘一键平净仓（manual）：合并 ${lockedCopies.length} 笔切片，A ${fmt(qA, 6)} / B ${fmt(qB, 6)}`);
        });
      });
      for (const copy of lockedCopies) {
        active.set(copy.id, copy);
        revertCooldownUntil.delete(copy.id);
      }
      active.set(carrier.id, carrier);
      bumpStateEpoch();
      kick();
      return { ok: true, count: lockedCopies.length, carrierId };
    },
    /** 人工在交易所处理完一笔卡住的持仓后，把它标记为已结束（不发任何单）。 */
    dismiss(body: unknown, command?: DexCommandWrite): { ok: true } {
      const position = isObject(body) && typeof body.id === 'string' && body.confirm === 'DISMISS' ? active.get(body.id) : undefined;
      if (!position) throw new LiveError('not_found', '没有这笔实盘持仓（需要确认文字 DISMISS）', 404);
      if (position.finishPending) throw new LiveError('busy', FINISH_WAIT_NOTE, 409);
      if (isClosingLocked(position)) throw new LiveError('busy', '这笔持仓由协调执行单锁定中，请先处理并结束对应的协调单', 409);
      if (position.state !== 'stuck') throw new LiveError('busy', '只有需要人工处理的持仓才能这样结束', 409);
      const lockedChildren = position.l2NetExec
        ? [...active.values()].filter(child => child.closingBy === position.id)
        : [];
      if (lockedChildren.length) {
        const time = now();
        const closeChild = (child: LivePosition): LivePosition => {
          const unresolved = [child.pending, child.pendingB].filter((order): order is PendingOrder => !!order);
          const { finishPending: _fp, partialClose: _pc, rollingUnwindBounds: _rub, closingBy: _cb, ...rest } = structuredClone(child);
          return {
            ...rest,
            state: 'closed',
            closedAt: time,
            updatedAt: time,
            closeReason: 'dismissed',
            note: '已人工处理，随协调单按记录到的成交结算',
            netUsd: netOf(child),
            pending: null,
            pendingB: null,
            retryAt: 0,
            ...(unresolved.length && { dismissedOrders: unresolved }),
          };
        };
        const closedGroup = lockedChildren.map(closeChild);
        const pUnresolved = [position.pending, position.pendingB].filter((order): order is PendingOrder => !!order);
        const { finishPending: _pfp, partialClose: _ppc, rollingUnwindBounds: _prub, l2NetExec: _pm, ...pRest } = structuredClone(position);
        const closedCoord: LivePosition = {
          ...pRest,
          state: 'closed',
          closedAt: time,
          updatedAt: time,
          closeReason: 'dismissed',
          note: '已人工处理，按记录到的成交结算',
          netUsd: netOf(position),
          pending: null,
          pendingB: null,
          retryAt: 0,
          ...(pUnresolved.length && { dismissedOrders: pUnresolved }),
        };
        try {
          writeDexChange(command, position.id, () => {
            store.writeLiveTransaction(() => {
              for (const c of closedGroup) store.saveLive(c);
              store.saveLive(closedCoord);
              store.event(time, 'live', position.symbol, `已人工结束卡住协调单及关联 ${closedGroup.length} 笔切片`);
            });
          });
        } catch {
          throw new LiveError('storage_unavailable', FINISH_WAIT_NOTE, 503);
        }
        for (const c of closedGroup) {
          active.delete(c.id);
          hedgeFailSince.delete(c.id);
          revertCooldownUntil.delete(c.id);
          const row = summaryRowOf(c);
          if (row) summary?.add(row);
          try { deps.onFinished?.(c, {}); } catch (error) { log(`varlighter: 实盘人工结清后的状态刷新失败：${message(error)}`); }
        }
        active.delete(position.id);
        bumpStateEpoch();
        hedgeFailSince.delete(position.id);
        revertCooldownUntil.delete(position.id);
        const coordRow = summaryRowOf(closedCoord);
        if (coordRow) summary?.add(coordRow);
        try { deps.onFinished?.(closedCoord, {}); } catch (error) { log(`varlighter: 实盘人工结清后的状态刷新失败：${message(error)}`); }
        closedCache = null;
        todayNetCache = null;
        return { ok: true };
      }
      if (!finish(position, 'dismissed', '已人工处理，按记录到的成交结算', command)) throw new LiveError('storage_unavailable', FINISH_WAIT_NOTE, 503);
      return { ok: true };
    },
    /** 清除停止与配对暂停。有卡住的持仓时不能恢复；提供 expectedHaltSeq 时强校验停止序号（L202）。 */
    resume(command?: DexCommandWrite, expectedHaltSeq?: number): { ok: true } {
      if (expectedHaltSeq !== undefined && expectedHaltSeq !== (runtime.haltSeq ?? 0)) {
        throw new LiveError('halt_changed', '停止状态已变化，请刷新确认后再恢复', 409);
      }
      if ([...active.values()].some(position => position.state === 'stuck')) throw new LiveError('busy', '还有需要人工处理的实盘持仓，先处理并结束它', 409);
      if (runtime.halt && [...active.values()].some(position => [position.pending, position.pendingB].some(order => order && now() - order.sentAt >= UNKNOWN_STUCK_MS))) {
        throw new LiveError('busy', '还有超时订单正在核对，请稍后再恢复', 409);
      }
      const next = { ...runtime, halt: null, paused: {}, singles: {} };
      command?.(() => (store.saveLiveState ?? store.setState)(LIVE_RUNTIME_KEY, next, now()), 'live/runtime');
      runtime = next;
      bumpStateEpoch();
      autoBrakes.clear(); missHistory.clear(); mismatches.reset(); nextReconcile = now() + RECONCILE_MS; lastOperationAt = now();
      if (!command) saveRuntime();
      event(null, '实盘已恢复');
      return { ok: true };
    },
    /** 某场所的凭据能否移除：还有持仓用着就不能（移除 Entropy 凭据时同时拦截未平的 XYZ 持仓）。 */
    venueInUse: (venue: KeyVenue | LiveVenue) => {
      const current = deps.keys.read().keys;
      return [...active.values()].some(position =>
        position.a.venue === venue
        || position.b.venue === venue
        || keyVenueOf(position.a.venue, current) === venue
        || keyVenueOf(position.b.venue, current) === venue,
      );
    },
    expectedEntropy: (symbol: string) => {
      const coin = /^io:/i.test(symbol) ? symbol : hyperliquidCoinOf('entropy', symbol);
      return selfExpected('entropy', coin);
    },
    committedEntropy: (readAt: number) => {
      let used = selfCommittedSinceRead('entropy', readAt);
      const current = deps.keys.read().keys;
      if (sameHlPool(current) && deps.account('entropy')?.snapshot.accountMode === 'unifiedAccount') {
        used += selfCommittedSinceRead('xyz', readAt);
      }
      return used;
    },
    /** 读取自 sinceMs 起的当日已实现净盈亏（与 view() 共用 todayNetCache，供引擎开仓热路径复用）。 */
    todayNetUsd: (sinceMs: number): number => readTodayNetUsd(sinceMs),
    view() {
      const time = now(), today = dayStart(time);
      if (skipStats.day !== today) skipStats = { day: today, total: 0, byReason: {} };
      const brakes: Record<string, { reason: string; until: number }> = {};
      for (const symbol of new Set([...autoBrakes.keys(), ...settings.pairs])) {
        if (!autoBrakeReason(symbol)) continue;
        brakes[symbol] = autoBrakes.get(symbol)!;
      }
      const todayNetUsd = readTodayNetUsd(today);
      return {
        now: time, settings, exec: execSettings, halt: runtime.halt, haltSeq: runtime.haltSeq ?? 0, paused: runtime.paused, brakes, lastSkip, skipStats,
        privateStreams: deps.privateStreams?.() ?? {},
        ...(deps.entropyExec && { entropyExec: deps.entropyExec() }),
        positions: [...active.values()].sort((x, y) => x.openedAt - y.openedAt),
        ...closedLists(), todayNetUsd, dailyLoss: dailyNetView(time, store.liveClosedNet && ((from, to) => { const row = readClosedNet(from, to); return { ...row, netUsd: row.netUsd + openExitNet(from) }; }), unsavedFinishCount), totals: summary?.totals() ?? store.liveTotals(),
        ...(summary && { outcomes: summary.outcomes(time), breakdown: summary.breakdown(time) }),
      };
    },
  };
}
export type LiveTrader = ReturnType<typeof createLiveTrader>;

const message = (error: unknown) => error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
