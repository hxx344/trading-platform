// DEX 价差模块（原 Var/Lighter 价差，docs/varlighter.md、docs/dexspread.md）的运行时：采集各配对两条腿的对齐样本、维护基线、按策略判断开平仓，
// 并给页面出视图。只写自己的 varlighter.sqlite，不碰执行器。没有模拟盘（docs/dexspread.md 第 18 节）：策略持仓就是实盘持仓（live.ts），
// 实盘默认关闭，录了凭据、开了总开关后才在启用且勾选实盘的配对上下真实订单；其余配对只采集、算基线与回测。
// 有 Var 腿的配对跟着每分钟一次的 Var 报价采样（样本时刻 = Var 报价时刻，另一腿回看那一刻的行情流）；两腿都是行情流的配对
// 由本机每秒检查一次，启用或有持仓的每 5 秒、其余每 20 秒采一条（样本时刻 = 本机采样时刻）。
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { anySignal } from '../any-signal.mjs';
import { TOKEN_QUOTE_CONCURRENCY, TOKEN_QUOTE_MAX_AGE_MS, TOKEN_QUOTE_PHASE_MS, type TokenQuote, type VarQuoter } from './varquote.ts';
import { Worker } from 'node:worker_threads';
import { backtestRequest, type AdaptiveBacktestMeta } from './backtest.ts';
import type { ReplayJob } from './replay-worker.ts';
import { SCALP_PRESETS, defaultScalpPairParams, parseScalpLiveConfig, parseScalpPairKey, recommendedScalpPreset, scalpRequest, type ScalpLiveConfig } from './scalp.ts';
import type { ScalpJob, ScalpRejected } from './scalp-worker.ts';
import { createBinanceScalpFeed, SCALP_LEAD_RACE_CONNECTIONS, SCALP_LEAD_TOP_MAX_AGE_MS } from './binance-scalp-feed.ts';
import { createMakerEngine } from './maker-engine.ts';
import { parseMakerPairKey, type CanonicalMakerSlowVenue, type MakerConfig, type MakerHedgeVenue } from './maker-types.ts';
import { adaptNativeWebSocket, createLowLatencyWs, resolveHostIps } from './low-latency-ws.ts';
import { ACCOUNT_VENUE_NAMES, isSeparateHlMode } from './accounts.ts';
import { IDENTITY_MAX_GAP_BPS } from './model.ts';
import { DEPTH_MAX_GAP_MS, HyperliquidHub, HyperliquidStream, LighterStream, MAX_DEPTH_MARKETS, createHyperliquidStream, depthAt, fetchEntropyMarkets, fetchHlMainMarkets, fetchParaMarkets, fetchRhMarkets, fetchVarListings, fetchXyzMarkets,
  type Connect, type DepthSnapshot, type FetchLike, type LiveStream, type MarketTrade, type TopPoint } from './feeds.ts';
import { EntropyExecStream, createHyperliquidAloTrader, type HyperliquidAloTrader } from './entropy-exec.ts';
import { HyperliquidPrivateStream, fetchHyperliquidClearinghousePositions, fetchHyperliquidOpenOrders, fetchHyperliquidUserFillsWindow } from './hl-private.ts';
import { readHyperliquidAbsentEvidence, readLighterAbsentEvidence } from './double-maker-evidence.ts';
import {
  DEFAULT_DOUBLE_MAKER_CONFIG,
  DOUBLE_MAKER_CLIENT_ID_MAX,
  DOUBLE_MAKER_CLIENT_ID_MIN,
  createDoubleMakerEngine,
  doubleMakerAlerts,
  normalizeRiskSymbol,
  parseDoubleMakerConfig,
  type DoubleMakerConfig,
  type DoubleMakerEngine,
  type DoubleMakerPairRuntimeState,
  type DoubleMakerPairSpec,
  type DoubleMakerPersistedState,
  type DoubleMakerStepContext,
  type RiskExposureItem,
} from './double-maker.ts';
import type { HistoryJob, HistoryWorkerResult } from './history-worker.ts';
import type { ArbHistoryJob, ArbHistoryWorkerResult } from './arb-history-worker.ts';
import { EpochTtlCache, HistoryWindowCache, createConcurrencyGate, isolatedWorkerOptions, runManagedWorker } from './query-worker.ts';
import { closeCheckpointWorker } from './checkpoint-worker.ts';
import { createWarmRunner, restoreBaselineTracker, type WarmRunner } from './warm-worker.ts';
import { capArbHistory, minOrderFloorUsd, replayArbHistory, toArbReplayPair, toArbSparkPoint } from './arb-history.ts';
import { createMarginGuardian } from './margin-guardian.ts';
import { createLeadTester } from './lead-streams.ts';
import { createLeadTesterWorkerProxy } from './lead-runtime-worker.ts';
import { LEAD_DB_FILE } from './lead-store.ts';
import { VarLighterError } from './errors.ts';
import { directTickSink, workerTickSink } from './recorder.ts';
import { createDexRecording } from './recording.ts';
import { TICK_DB_FILE, TICK_SEQ, openTickReader, type TickReader } from './tick-store.ts';
import { createOrderBencher } from './order-bench.ts';
import { createAccountCurveReader } from './account-curve-cache.ts';
import { sampleExtrema } from './account-curves.ts';
import { ACCOUNT_HISTORY_LIMIT, ACCOUNT_HISTORY_WINDOW_MS, ACCOUNT_VENUES, COLLATERAL_ASSET, fetchAccount, fetchAccountHistory, fetchPositions, type AccountFunding, type AccountHistorySnapshot, type AccountSnapshot, type AccountTrade, type AccountVenue } from './accounts.ts';
import { writeDexChange, type DexCommandWrite } from '../dex/command-write.ts';
import { createDexCommandStore } from '../dex/command-store.ts';
import { KEY_VENUES, configuredVenues, lighterAccountIndicesOf, type DexAccounts, type DexAccountsSource, type ExtendedKeyVenue, type KeyVenue, type LighterAccountConfig } from '../dex/keys.ts';
import { fetchLighterAccountTierStatus, type LighterAccountTierStatus } from './lighter-tier.ts';
import { DEX_COMMANDS, type DexOperation } from '../dex/trade-commands.ts';
import { ASSET_KINDS, COMBOS, DEFAULT_COMBOS, KIND_NAMES, LEG_SYMBOL, LIVE_VENUES, RATIO_MAX, RATIO_MIN, REGIMES, REGIME_NAMES, SAMPLE_FIELDS, SAMPLE_FORMAT, VENUE_IDS, VENUE_NAMES,
  bothLive, bucketOf, checkOffHoursIsolatedLeverage, comboName, comboPairs, comboVenues, customPairInfo, formatRatio, hyperliquidCoinOf, hyperliquidDexOf, isHyperliquidVenue, isLive, legKey, lighterMarket, midBasis, pairKey, pairTitle, pairUnitProblem, parsePairKey,
  regimeOf, regimesOf, sameSymbol, sortPairs, spreadOf, targetSpread, upgradeKey, varHourly, varMarket, varQuoteQty,
  type AssetKind, type Combo, type CustomPair, type HyperliquidVenue, type Leg, type LegInfo, type LiveVenue, type MarketSpec, type PairInfo, type Regime, type Sample, type SizeBucket, type Spread, type VarListing, type VenueId } from './model.ts';
const ALL_REGIMES: Regime[] = [...REGIMES];
import { orderPlan, type OrderPlan } from './plan.ts';
import { LIVE_EXEC_RANGES, LiveError, REVERT_MIN_SLIPPAGE_BPS, createLiveTrader, type ArbClipPolicy, type BlockerMemo, type L2NetExecMeta, type LiveBlock, type LiveExecSettings, type LivePosition, type LiveSettings, type LiveSignal, type LiveTrader } from './live.ts';
import { createScalpTrader, type ScalpClosedTrade, type ScalpFeeRate, type ScalpLiveCandidate, type ScalpLiveOrder, type ScalpTrader } from './scalp-live.ts';
import { scalpOrderTiming, scalpStats, type ScalpStatsView, type ScalpTimedOrder } from './scalp-stats.ts';
import { chainTiming, createScalpChainSchedule, fetchOrderStatus, syncScalpChain } from './scalp-chain.ts';
import {
  PendingLinkHist,
  SCALP_LINK_METRICS,
  SCALP_TELEMETRY_DEFAULT_HOURS,
  SCALP_TELEMETRY_DEFAULT_LIMIT,
  SCALP_TELEMETRY_HOUR_MS,
  SCALP_TELEMETRY_MAX_HOURS,
  SCALP_TELEMETRY_MAX_LIMIT,
  SCALP_TELEMETRY_MAX_SCAN,
  SCALP_TELEMETRY_ORDER_RETRY_MAX,
  SCALP_TELEMETRY_RETENTION_DAYS,
  addStoredHistRow,
  collectBackfillScalpOrders,
  createHistAccumulator,
  histToDist,
  planLinkHistSegments,
  summarizeScalpOrders,
  toStoredScalpOrder,
  type HistAccumulator,
  type ScalpLinkMetric,
  type StoredScalpLinkHistRow,
  type StoredScalpOrder,
} from './scalp-telemetry.ts';
import {
  SCALP_PROFIT_DEFAULT_HOURS,
  SCALP_PROFIT_DEFAULT_POINTS,
  SCALP_PROFIT_MAX_HOURS,
  SCALP_PROFIT_MAX_POINTS,
  SCALP_PROFIT_MAX_SCAN,
  SCALP_PROFIT_RETENTION_DAYS,
  SCALP_PROFIT_TRADE_RETRY_MAX,
  buildScalpProfitSeries,
  collectBackfillScalpTrades,
  mergePendingScalpTrades,
  toStoredScalpTrade,
  type StoredScalpTrade,
} from './scalp-profit.ts';
import { LighterPrivateStream, type LighterPrivateStatus } from './lighter-private.ts';
import { accountHashOf, effectiveEntropyKey, keyVenueOf, lighterKeyAccountIndices, parseLiveKeys, LiveKeysError, type EntropyKey, type LighterKey, type LiveKeys, type LiveKeysStore } from './livekeys.ts';
import { createLighterSigner, lighterSignerProblem, type LighterSigner } from './lighter-signer.ts';
import { cloidOf, createEntropyTrader, createLighterTrader, EntropyAgentDenied, scrub, verifyEntropyAgent, type LighterShardedTrader, type VenueTrader } from './orders.ts';
import { BaselineTracker, L2_BASELINE_WINDOW_HOURS, L2_BASELINE_WINDOW_MS, LIVE_BASELINE_GAP_MS, downsample, suggestedEntryBps, symbolStats, targetRegimeStats, type Baseline, type RegimeStats } from './stats.ts';
import { ENTROPY_COST_AFTER_FILL_MS, ENTROPY_COST_POLL_MS, ENTROPY_REFERRER_REBATE_RATE, ENTROPY_T3_REBATE_RATE, ENTROPY_T3_SELF_REBATE_RATE, accountHashOf as entropyAccountHashOf, createEntropyCostCollector, entropyExchangeFeeBps, entropyTier3Fee, entropyTier3MakerFee } from './entropy-cost.ts';
import { createAgentProofCache } from './agent-proof.ts';
import { createRebateLedger, type RebateLedgerQuery } from './rebate-ledger.ts';
import { ARB_CONFIG_KEY, ARB_MAX_PAIRS, ARB_POST_SETTLEMENT_FREEZE_SEC, DEFAULT_ARB_CONFIG, computeAdaptiveParams, computeSyncedLivePairs, evaluateArbPostSettlementTakerClose, persistableArbConfig, readArbConfig, summarizeArbTelemetry, type AdaptiveSnapshot, type ArbConfig, type ArbTelemetry, type ArbTelemetryPosition } from './arb-adaptive.ts';
import { computeInvAddBps, isAddingInventoryDirection, planL2BandArb, quantizeBoundedPairQty, quantizePairQty, type L2BandPlan, type L2BookLevels } from './l2-arb.ts';
import { ATTENTION_BLOCKS, DEFAULT_GLOBAL, DEFAULT_SYMBOL, DIRECTIONS, ParamsError, closePosition, closeSpread, confirmOpen, decide, effectiveExitBps, openEconomics, slippageBudgetBps, legFeeBps,
  deviationToClose, markToMarket, openBlocker, openPosition, positionSpread, readGlobalParams, readSymbolParams, recommendParams, upgradeDirection, upgradeGlobal,
  CLOSE_REASON_NAMES, DIRECTION_NAMES, type DecideOverrides, type Direction, type GlobalParams, type LegFees, type Position, type SymbolParams } from './strategy.ts';
import { COOLDOWN_KEY, SAMPLE_RETENTION_DAYS, SETTINGS_KEY, type LegacyUpgrade, type VarLighterStore } from './store.ts';
import type { AccountsRefreshResult, AccountsView, ArbCandidateView, ArbConfigBounds, ArbHistoryView, ArbSparkPoint, ArbSummaryView, ArbView, AutoView, BacktestView, CatalogEntry, DoubleMakerView, ScalpCandidateView, ScalpFeeModelView, ScalpLiveView, ScalpView, DepthStatus, GateView, LegRef, LivePositionMark, LiveStats, LiveTradeView, MakerTelemetryView, MakerView, OrphanRow, PairModeResult, PairStrategyMode, PushStats, PollStats, PositionMark, ReadinessItem, ReadinessView, SamplesView, Settings, SignalsView, TicksView, SourceState, StateRow, StateView,
  ScalpAccountSummaryView, ScalpLeadLegRef, ScalpProfitView, ScalpTelemetryView, SymbolPoint, SymbolView, VenueAccountView, VenuePositionView, VenueStatus, LiveView } from './views.ts';

export const VAR_POLL_MS = 60_000;
export const CATALOG_MS = 10 * 60_000;
/** 目录读取失败后的重试间隔。 */
export const CATALOG_RETRY_MS = 60_000;
/** 两腿都是行情流的配对：检查间隔、启用或有持仓的采样间隔、其余的采样间隔。 */
export const LIVE_TICK_MS = 1_000, LIVE_ACTIVE_MS = 5_000, LIVE_IDLE_MS = 20_000;
/** 到期判断的余量：每秒一检查时不会因为毫秒抖动拖成 6 秒、21 秒一条。 */
export const LIVE_SLACK_MS = 500;
/** 按行情流推送判断时：盘口冲击沿用这么久以内算过的快照；同一个配对的出错日志这么久记一次。 */
export const PUSH_DEPTH_REUSE_MS = 1_000, PUSH_ERROR_LOG_MS = 60_000;
/** 静默期满复判：延迟上限（等于 hedgeQuietMs 的取值上限）与同时待复判的配对数上限（超出的不排，等下一次推送或采样）。 */
const QUIET_RECHECK_MAX_MS = 5_000, QUIET_RECHECK_MAX_PAIRS = 64;
/** 自动配置：推荐参数所用的统计每这么久重算一次，样本窗口取基线窗口、最长这么多小时。 */
export const AUTO_REFRESH_MS = 10 * 60_000, AUTO_WINDOW_MAX_HOURS = 72;
/** 各配对的重算时刻按配对键错开，最多晚这么久：免得同时到期、在同一次判断里一起读库。 */
export const AUTO_JITTER_MS = 60_000;
/** 判断出错后丢掉基线重建：同一个配对这么久最多一次，持续出错时不反复读库。 */
export const TRACKER_REBUILD_MS = 60_000;
/** 按配对记最近一次被挡下的原因，最多记这么多个配对。 */
const LAST_BLOCKED_MAX = 500;
/** 盘口（行情流）超过这么久没同步算过期。 */
export const DEPTH_STALE_MS = DEPTH_MAX_GAP_MS;
const WAL_CHECKPOINT_MS = 30_000;
const HISTORY_WORKER_TIMEOUT_MS = 7_500;
const PRUNE_MS = 3_600_000;
const PRUNE_BATCH = 500;
const RECOUNT_MS = 10 * 60_000;
/** 数据源都正常、单个配对却这么久没有新样本，就算失联。 */
export const LOST_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
/** Entropy 下单复用授权核对结果的时限与后台补核间隔（docs/dexspread.md 第 34 节）。 */
const AGENT_FRESH_MS = 60_000, AGENT_REFRESH_MS = 30_000;
/** 后台补核的检查间隔，明显小于 AGENT_REFRESH_MS，免得定时器相位让结果在补核前就过期（L049）。 */
const AGENT_TICK_MS = 5_000;
/** 参数里最多保存这么多个配对键（含已停用的）。 */
const MAX_SAVED_SYMBOLS = 500;
/** 手动配对上限。 */
export const MAX_CUSTOM_PAIRS = 100;
/** 上线前核对清单的门槛。 */
export const READY_BASELINE_DAYS = 3;
export { MIN_COOLDOWN_MS } from './live.ts';
/** 场所账户每分钟读一次；超过三分钟没读到新的就不算数。 */
export const ACCOUNT_POLL_MS = 60_000;
export const ACCOUNT_STALE_MS = 3 * 60_000;
/** Lighter 档位 / litLease 只读识别间隔（第 95 节）。 */
export const LIGHTER_TIER_POLL_MS = 10 * 60_000;
/** 账户成交、资金费与盈亏历史每 3 分钟拉一次；10 分钟未更新标过期。 */
export const ACCOUNT_HISTORY_POLL_MS = 3 * 60_000;
export const ACCOUNT_HISTORY_STALE_MS = 10 * 60_000;
/** 账户权益快照落盘最小间隔（5 分钟）。 */
export const ACCOUNT_SNAPSHOT_GAP_MS = 5 * 60_000;
/** 页面手动触发账户刷新的最短冷却。 */
export const ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS = 10_000;
const ACCOUNT_CURVE_POINTS_MAX = 300;
const LIGHTER_AUTH_TTL_SEC = 3600;
const LIGHTER_AUTH_RENEW_MS = 50 * 60_000;
/** 「账户资金」就绪的下限：每个要用的场所可用余额不少于实盘起步的单笔名义金额（docs/dexspread.md 12.6）。 */
export const READY_FUNDING_USD = 100;
export { VarLighterError };
const reject = (code: string, message: string, status = 400): never => { throw new VarLighterError(status, code, message); };
/** 样本导出每页的上限。 */
export const SAMPLES_PAGE_MAX = 1000;
/** 逐笔一档每页最多行数（第 30 节）；另受 SAMPLE_ROWS_MAX_BYTES 限制。 */
export const TICKS_PAGE_MAX = 20_000;
/** 行数据留在 480 KiB 内，给只读令牌的 512 KiB 应答上限留出列名和分页元数据空间。 */
const SAMPLE_ROWS_MAX_BYTES = 480 * 1024;
/** 详情页从最近这么多笔已结束的实盘持仓里挑这个配对的成交。 */
const LIVE_TRADES_SCAN = 2000;
const KEY_HINT = '配对键无效（应为「场所:代码|场所:代码」，如 var:AAPL|rh:AAPL）';

export type { Settings } from './views.ts';
const DEFAULT_SETTINGS: Settings = { revision: 0, global: DEFAULT_GLOBAL, symbols: {}, confirmed: [], combos: [...DEFAULT_COMBOS], pairs: [], auto: [] };
/** 新版本的参数与冷却存在新键里；旧键（settings、cooldown）留给回退版本，不再写。 */
export { COOLDOWN_KEY, SETTINGS_KEY };
/** v0.107.0 把保存为 null 的默认 Entropy 手续费一次性升级为 0.2 基点（不覆盖已有自定义值或用户之后主动清空的选择）。 */
export const ENTROPY_FEE_DEFAULT_MIGRATED_KEY = 'entropy_fee_default_02';
/** 把 l2_band + parallel_ioc 未自定义的旧预设滑点 10–25 bps 一次性收敛为 4–10 bps。 */
export const L2_PARALLEL_IOC_SLIP_MIGRATED_KEY = 'l2_parallel_ioc_slip_01';

export interface EngineOptions { store: VarLighterStore; /** 平台亏损熔断开仓闸门；只接会新增敞口的路径。 */ openGate?: import('../shared/loss-gate-lease.ts').LossGateOpenGate; /** 领先测速独立数据库路径（默认与 store 同目录 lead.sqlite）。 */ leadStoreFile?: string; /** 逐笔一档录制库路径（docs/dexspread.md 第 30 节）：不给时正式运行写在 store 同目录的 ticks.sqlite，测试（注入了连接、时钟或内存库）不录；给了路径而不满足正式运行条件时在进程内同步写。 */ tickStoreFile?: string; /** 进程内同步写时也录 Binance 合约参考腿（第 36 节，用注入的连接与请求；正式运行由工作线程录，不看这一项）。 */ tickBinance?: boolean; /** 进程内同步写时也录 Arcus 合约参考腿（第 48 节，用注入的连接与请求；正式运行由工作线程录，不看这一项）。 */ tickArcus?: boolean; fetchImpl?: FetchLike; connect?: Connect; now?: () => number; /** 单调时钟（领先测速用；默认随 custom now 或 performance.now()）。 */ monoNow?: () => number; log?: (line: string) => void; /** Var token 询价；不给就只用公开报价。 */ quoter?: VarQuoter; /** 实盘场所账户（docs/dexspread.md 第 12 节）；不给就是没有配置。 */ accounts?: DexAccountsSource;
  /** 指定录制写入端以便在替身行情下验证工作线程的真实交付与关闭。 */ tickSink?: typeof directTickSink;
  /** 页面录入的实盘凭据（第 13 节）；不给就没有实盘。 */ liveKeys?: LiveKeysStore;
  /** 下单连接器（测试里换成替身）。 */ traders?: (venue: LiveVenue, keys: LiveKeys) => VenueTrader;
  /** Lighter 签名器缺什么（测试里换成 null）。 */ signerProblem?: () => string | null;
  /** Lighter 交易签名器注入（测试里绕过 WASM 替身）。 */ lighterSigner?: (venue: 'lighter' | 'rh', key: LighterKey) => Promise<LighterSigner>;
  /** Lighter 历史接口鉴权令牌（测试与本地预览可注入替身，返回 null 表示仅只读）。 */ lighterAuth?: (venue: 'lighter' | 'rh', key: LighterKey) => Promise<string | null>;
  /** Lighter / RH 是否优先走已鉴权私有 WS 发单（默认仅真实运行环境启用，注入 mock connect/fetchImpl 的测试默认走 HTTP，可显式开启）。 */ wsSendTx?: boolean;
  /** Entropy 是否启用独立 WS 发单通道（默认开启，连接未就绪或熔断时发送前安全回退 HTTP）。 */ entropyExecWs?: boolean;
  /** Lighter / RH 账户档位与 litLease 识别（docs/dexspread.md 第 95 节；默认仅真实运行环境启用，注入 mock connect/fetchImpl 的测试默认关闭，可显式开启）。只读展示，失败不影响账户读数与风控。 */ lighterTier?: boolean }
/** Lighter 两条链的 chainId（签名用）。 */
export const LIGHTER_CHAIN_ID = { lighter: 304, rh: 466324 } as const;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const dayStart = (time: number) => Math.floor(time / 86_400_000) * 86_400_000;
/** 配对键定下的一个固定偏移（0 到 AUTO_JITTER_MS 之间）。 */
const autoJitter = (key: string): number => { let hash = 0; for (let index = 0; index < key.length; index++) hash = (hash * 31 + key.charCodeAt(index)) >>> 0; return hash % AUTO_JITTER_MS; };
const legRef = (leg: Leg): LegRef => ({ venue: leg.venue, symbol: leg.symbol, name: VENUE_NAMES[leg.venue] });

// ---- 旧参数迁移（v0.87.0 以前） ----
/** 旧参数换成新参数：配对键与方向换新写法，采集场所换成组合（原来采集的 Lighter 场所各对 Var，另加 Var 对 Entropy；主网在采集时加主网对 Entropy）。 */
export function upgradeSettings(old: unknown): Settings {
  if (!isObject(old)) return DEFAULT_SETTINGS;
  const symbols: Record<string, SymbolParams> = {};
  if (isObject(old.symbols)) for (const [key, raw] of Object.entries(old.symbols)) {
    const upgraded = upgradeKey(key);
    if (!upgraded || !isObject(raw)) continue;
    const directions = Array.isArray(raw.directions) ? raw.directions.map(upgradeDirection).filter(item => item !== null) : undefined;
    try { symbols[upgraded] = readSymbolParams({ ...raw, ...(directions ? { directions } : {}) }); } catch { /* 无效的单个配对参数丢掉 */ }
  }
  const extra = isObject(old.globalExtra) ? old.globalExtra : {};
  const confirmed = Array.isArray(old.confirmed) ? old.confirmed.map(item => typeof item === 'string' ? upgradeKey(item) : null).filter((item): item is string => item !== null) : [];
  const venues = Array.isArray(old.venues) ? old.venues : ['rh', 'lighter'];
  const combos = COMBOS.filter(combo => combo === 'var|entropy' || (combo === 'var|rh' && venues.includes('rh')) || ((combo === 'var|lighter' || combo === 'lighter|entropy') && venues.includes('lighter')));
  return {
    revision: Number.isSafeInteger(old.revision) ? old.revision as number : 0,
    global: upgradeGlobal({ ...(isObject(old.global) ? old.global : {}), ...(typeof extra.minNetBps === 'number' ? { minNetBps: extra.minNetBps } : {}) }),
    symbols, confirmed: [...new Set(confirmed)].sort(), combos, pairs: [], auto: [],
  };
}
export const LEGACY_UPGRADE: LegacyUpgrade = {
  settings: upgradeSettings,
  cooldown: old => isObject(old) ? Object.fromEntries(Object.entries(old).flatMap(([key, until]) => { const upgraded = upgradeKey(key); return upgraded && typeof until === 'number' ? [[upgraded, until]] : []; })) : {},
  fees: old => {
    const global = isObject(old) && isObject(old.global) ? old.global : {};
    const fee = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
    return { aFeeBps: fee(global.varFeeBps), bFeeBps: fee(global.rhFeeBps) };
  },
};

/** 手动配对的校验：两腿不同场所、代码合法、乘数在范围内并按十进制写法规整、类别与备注。 */
export function readCustomPair(value: unknown): CustomPair {
  const fail = (message: string): never => { throw new ParamsError(message); };
  if (!isObject(value)) return fail('手动配对须为对象');
  const unknown = Object.keys(value).find(key => !['a', 'b', 'ratio', 'kind', 'note'].includes(key));
  if (unknown) fail(`手动配对包含未知字段 ${unknown.slice(0, 40)}`);
  const leg = (raw: unknown, name: string): Leg => {
    if (!isObject(raw) || typeof raw.venue !== 'string' || !VENUE_IDS.includes(raw.venue as VenueId) || typeof raw.symbol !== 'string' || !LEG_SYMBOL.test(raw.symbol) || Object.keys(raw).some(key => key !== 'venue' && key !== 'symbol')) fail(`${name}无效（场所与代码）`);
    return { venue: (raw as { venue: VenueId }).venue, symbol: (raw as { symbol: string }).symbol };
  };
  const a = leg(value.a, 'A 腿'), b = leg(value.b, 'B 腿');
  if (a.venue === b.venue) fail('两条腿须在不同场所');
  const ratio = value.ratio === undefined ? 1 : value.ratio;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < RATIO_MIN || ratio > RATIO_MAX) fail(`乘数须为 ${RATIO_MIN} 到 ${RATIO_MAX} 之间的数`);
  const kind = value.kind === undefined ? 'other' : value.kind;
  if (typeof kind !== 'string' || !ASSET_KINDS.includes(kind as AssetKind)) fail('类别无效');
  const note = value.note === undefined ? '' : value.note;
  if (typeof note !== 'string' || note.length > 80) fail('备注须为 80 字以内');
  const normRatio = Number(formatRatio(ratio as number));
  // 任何乘数下均不可配对的跨资产错配（如 SP500/US500/SPY ↔ SPX Meme 币）在解析入口即硬拦截。
  const anyRatioProblem = pairUnitProblem(a, b, 0.137);
  if (anyRatioProblem) fail(anyRatioProblem);
  return { a, b, ratio: normRatio, kind: kind as AssetKind, note: (note as string).trim() };
}
export const customKey = (pair: CustomPair) => pairKey(pair.a, pair.b, pair.ratio);
/** 这个键是否是某个组合的自动配对（同代码或同一别名组、乘数 1、A 在前）。 */
function autoComboOf(key: string): Combo | null {
  const parsed = parsePairKey(key);
  if (!parsed || parsed.ratio !== 1 || !sameSymbol(parsed.a.symbol, parsed.b.symbol)) return null;
  const combo = `${parsed.a.venue}|${parsed.b.venue}` as Combo;
  return COMBOS.includes(combo) ? combo : null;
}

/** 一个行情流场所的运行状态：行情流（没有配对用到时为 null）、目录与订阅完整盘口的腿（最近一次取到的快照与原因）。 */
interface VenueRuntime {
  venue: LiveVenue; stream: LiveStream | null; markets: MarketSpec[]; bySymbol: Map<string, MarketSpec>; catalog: SourceState; nextCatalog: number;
  depth: Map<string, DepthEntry>;
  /** 行情流此刻订着完整盘口的市场：depth 里的腿，加上逐笔录制用空余名额订的（第 50 节）。 */
  tickIds: Set<number>;
}
interface DepthEntry { leg: LegInfo; at: number | null; error: string | null }

/** `first` 原样排最前；`sources` 各自按写入顺序给出（最旧在前），输出时各取最新、逐条轮转。 */
export function mergeLiveAlerts<T>(first: readonly T[], sources: readonly (readonly T[])[]): T[] {
  const queues = sources.map(list => [...list].reverse());
  const out = [...first];
  for (let i = 0; queues.some(queue => i < queue.length); i++) for (const queue of queues) if (i < queue.length) out.push(queue[i]!);
  return out;
}

export function createVarLighterEngine({ store, leadStoreFile, tickStoreFile, tickBinance = false, tickArcus = false, tickSink, fetchImpl = fetch, connect, now: customNow, monoNow: customMonoNow, log = () => {}, quoter, accounts: envAccounts = () => ({ accounts: {}, problem: null }), liveKeys, traders, signerProblem = lighterSignerProblem, lighterSigner, lighterAuth, wsSendTx, entropyExecWs, lighterTier, openGate }: EngineOptions) {
  const now = customNow ?? Date.now;
  const monoNow = customMonoNow ?? (customNow ?? (() => performance.now()));
  const useWsSendTx = wsSendTx ?? (!connect && fetchImpl === fetch);
  const useEntropyExecWs = entropyExecWs ?? true;
  /** 账户标识的来源：页面录入的凭据优先，没录的场所用安装时录入的账户（keys.env）。页面凭据文件读不懂时按有问题处理。 */
  const accountSource: DexAccountsSource = () => {
    const base = envAccounts(), page = liveKeys?.accounts() ?? {}, pageProblem = liveKeys?.read().problem ?? null;
    if (pageProblem) return { accounts: {}, problem: pageProblem };
    if (!Object.keys(page).length) return base;
    const merged: DexAccounts = { ...(base.problem ? {} : base.accounts), ...page };
    // 页面已配置主 Entropy 且未单独配置 XYZ 时，实盘 XYZ 统一回退复用主 Entropy，不继承旧 keys.env 的异址 xyz，防止账户与守卫地址分裂。
    if (page.entropy && !page.xyz) delete merged.xyz;
    return { accounts: merged, problem: null };
  };
  const activeVenueRefresh = new Map<AccountVenue, { startedAt: number; promise: Promise<void> }>();
  function waitWithSignal(promise: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error('账户刷新已中止'));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new Error('账户刷新已中止'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        () => { signal.removeEventListener('abort', onAbort); resolve(); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }
  /** 周期轮询、手动刷新与 Guardian 共用的按场所单飞协调包装：单所挂起不拖死他所新鲜刷新，也不因并发递增 readSeq 误丢响应（§93）。 */
  async function refreshAccountsCoordinated(
    signalFor: () => AbortSignal,
    minStartedAt?: number,
    callerAbortSignal?: AbortSignal,
  ): Promise<void> {
    const { accounts, problem } = accountSource();
    const venues = problem ? [] : activeAccountVenues(accounts);
    for (const venue of [...accountReads.keys()]) {
      const hash = accountHashOf(venue, accounts);
      if (!venues.includes(venue) || accountReads.get(venue)!.hash !== hash) accountReads.delete(venue);
    }
    for (const venue of [...lighterTierReads.keys()]) {
      const hash = accountHashOf(venue, accounts);
      if (!venues.includes(venue) || lighterTierReads.get(venue)!.hash !== hash) lighterTierReads.delete(venue);
    }
    if (!venues.length) return;
    const results = await Promise.allSettled(venues.map(async venue => {
      while (activeVenueRefresh.has(venue)) {
        const inflight = activeVenueRefresh.get(venue)!;
        if (minStartedAt === undefined || inflight.startedAt >= minStartedAt) {
          await waitWithSignal(inflight.promise, signalFor());
          return;
        }
        await waitWithSignal(inflight.promise.catch(() => {}), signalFor());
      }
      const startedAt = now();
      const run = refreshSingleAccount(venue, signalFor, callerAbortSignal);
      const entry = { startedAt, promise: run };
      activeVenueRefresh.set(venue, entry);
      try {
        await run;
      } finally {
        if (activeVenueRefresh.get(venue) === entry) activeVenueRefresh.delete(venue);
      }
    }));
    // 仅当全部场所均未能发起/完成等待（如全部被调用方信号中止）时向外抛错；部分场所失败由各所快照/error 各自体现。
    if (results.every(r => r.status === 'rejected')) {
      throw (results[0] as PromiseRejectedResult).reason;
    }
  }
  const readSeq = new Map<AccountVenue, number>();
  const histSeq = new Map<AccountVenue, number>();
  /** 各场所账户最近一次读取：成功时 at 与 snapshot 一起更新；失败只记 error，旧快照留着但过了时限不算数。 */
  const accountReads = new Map<AccountVenue, { hash: string; at: number | null; snapshot: AccountSnapshot | null; error: string | null }>();
  /** Lighter / RH 档位与 litLease 只读识别（第 95 节）：与 accountReads 分开存，不进入对账、保证金守卫或实盘判定；按账户指纹失效，10 分钟一读。 */
  const useLighterTier = lighterTier ?? (!connect && fetchImpl === fetch);
  const lighterTierReads = new Map<'lighter' | 'rh', { hash: string; at: number; tier: LighterAccountTierStatus; shardCount: number }>();
  const lighterTierInFlight = new Set<'lighter' | 'rh'>();
  async function refreshLighterTier(venue: 'lighter' | 'rh', hash: string, account: LighterAccountConfig, startedAt: number): Promise<void> {
    if (lighterTierInFlight.has(venue)) return;
    lighterTierInFlight.add(venue);
    try {
      const shardCount = lighterAccountIndicesOf(account).length;
      const tier = await fetchLighterAccountTierStatus({ fetchImpl, venue, accountIndex: account.accountIndex, shardCount, signal: anySignal([liveStop.signal], REQUEST_TIMEOUT_MS), now });
      const after = accountSource();
      if (after.problem || liveStop.signal.aborted || accountHashOf(venue, after.accounts) !== hash) return;
      lighterTierReads.set(venue, { hash, at: startedAt, tier, shardCount });
    } catch (error) {
      log(`varlighter: Lighter 档位识别失败：${scrub(message(error))}`);
    } finally {
      lighterTierInFlight.delete(venue);
    }
  }
  const accountHistories = new Map<AccountVenue, { hash: string; at: number | null; snapshot: AccountHistorySnapshot | null; error: string | null }>();
  const lastSnapshotAt = new Map<AccountVenue, { hash: string; at: number }>();
  function hasXyzKey(key: string): boolean {
    const parsed = parsePairKey(key);
    return parsed?.a.venue === 'xyz' || parsed?.b.venue === 'xyz';
  }
  let doubleMakerTouchedXyz = false;
  function xyzConfigured(): boolean {
    if (doubleMakerTouchedXyz) return true;
    if (usedVenues().has('xyz')) return true;
    if (arbConfig.pairs.some(hasXyzKey)) return true;
    if (liveTrader?.settings().pairs.some(hasXyzKey)) return true;
    if (liveTrader?.active().some(pos => pos.a.venue === 'xyz' || pos.b.venue === 'xyz')) return true;
    if (doubleMakerPersisted?.pairs && Object.keys(doubleMakerPersisted.pairs).some(hasXyzKey)) return true;
    return false;
  }
  function activeAccountVenues(accounts: DexAccounts): AccountVenue[] {
    const venues: AccountVenue[] = [...configuredVenues(accounts)];
    if (!venues.includes('xyz') && accounts.entropy && xyzConfigured()) venues.push('xyz');
    return venues;
  }
  /** 单场所账户读取：各自独立超时与单调序号；调用方提前中止（非本所独立超时/停服）不覆写持久 entry.error。 */
  async function refreshSingleAccount(
    venue: AccountVenue,
    signalFor: () => AbortSignal,
    callerAbortSignal?: AbortSignal,
  ): Promise<void> {
    const { accounts, problem } = accountSource();
    if (problem || !activeAccountVenues(accounts).includes(venue)) return;
    const hash = accountHashOf(venue, accounts);
    if (!hash) return;
    const prev = accountReads.get(venue);
    const entry = prev && prev.hash === hash ? prev : { hash, at: null, snapshot: null, error: null };
    accountReads.set(venue, entry);
    const seq = (readSeq.get(venue) ?? 0) + 1;
    readSeq.set(venue, seq);
    const startedAt = now();
    const staleResult = () => {
      const after = accountSource();
      const latest = accountReads.get(venue);
      return after.problem || accountHashOf(venue, after.accounts) !== hash || liveStop.signal.aborted
        || (readSeq.get(venue) ?? 0) !== seq
        || (latest !== undefined && latest !== entry)
        || (latest && latest.hash === hash && latest.at !== null && startedAt < latest.at);
    };
    const ownTimeout = anySignal([liveStop.signal], REQUEST_TIMEOUT_MS);
    const reqSignal = callerAbortSignal
      ? anySignal([ownTimeout, callerAbortSignal])
      : signalFor();
    try {
      const lighterAcc = (venue === 'lighter' || venue === 'rh') ? accounts[venue] : undefined;
      const multiShard = Boolean(lighterAcc && lighterAccountIndicesOf(lighterAcc).length > 1);
      const snapshot = await fetchAccount(fetchImpl, reqSignal, venue, accounts, multiShard ? { aggregateLighterShards: true, now } : undefined);
      if (staleResult()) return;
      entry.snapshot = snapshot; entry.at = startedAt; entry.error = null;
      if (useLighterTier && (venue === 'lighter' || venue === 'rh') && accounts[venue]) {
        const prevTier = lighterTierReads.get(venue);
        if (!prevTier || prevTier.hash !== hash || startedAt - prevTier.at >= LIGHTER_TIER_POLL_MS) void refreshLighterTier(venue, hash, accounts[venue]!, startedAt);
      }
      const lastSaved = lastSnapshotAt.get(venue);
      if (!lastSaved || lastSaved.hash !== hash || startedAt - lastSaved.at >= ACCOUNT_SNAPSHOT_GAP_MS) {
        try {
          store.addAccountSnapshot({
            venue, accountHash: hash, at: startedAt, equity: snapshot.equity ?? snapshot.collateral,
            collateral: snapshot.collateral, available: snapshot.available,
            unrealizedPnl: snapshot.unrealizedPnl ?? null, positions: snapshot.positions.length,
          });
          lastSnapshotAt.set(venue, { hash, at: startedAt });
        } catch (error) { log(`varlighter: 账户权益快照保存失败：${scrub(message(error))}`); }
      }
    } catch (error) {
      if (staleResult()) return;
      if (callerAbortSignal?.aborted && !ownTimeout.aborted && !liveStop.signal.aborted) return;
      entry.error = scrub(message(error));
    }
  }
  /** 各场所并行读、各用各的时限；用单调序号 + 发起时刻防慢回包/慢失败覆盖新状态，且仅淘汰变化场所的在途读取。 */
  async function refreshAccounts(signalFor: () => AbortSignal): Promise<void> {
    const { accounts, problem } = accountSource();
    const venues = problem ? [] : activeAccountVenues(accounts);
    for (const venue of [...accountReads.keys()]) {
      const hash = accountHashOf(venue, accounts);
      if (!venues.includes(venue) || accountReads.get(venue)!.hash !== hash) accountReads.delete(venue);
    }
    for (const venue of [...lighterTierReads.keys()]) {
      const hash = accountHashOf(venue, accounts);
      if (!venues.includes(venue) || lighterTierReads.get(venue)!.hash !== hash) lighterTierReads.delete(venue);
    }
    await Promise.all(venues.map(venue => refreshSingleAccount(venue, signalFor)));
  }
  const marketVenueOf = (venue: AccountVenue): LiveVenue => (venue === 'entropy_scalp' ? 'entropy' : venue);
  const marketNamesFor = (venue: AccountVenue): Map<number, string> => new Map((live.get(marketVenueOf(venue))?.markets ?? []).map(market => [market.id, market.symbol]));
  async function refreshAccountHistory(signalFor: () => AbortSignal): Promise<void> {
    const { accounts, problem } = accountSource();
    const venues = problem ? [] : activeAccountVenues(accounts);
    for (const venue of [...accountHistories.keys()]) {
      const hash = accountHashOf(venue, accounts);
      if (!venues.includes(venue) || accountHistories.get(venue)!.hash !== hash) accountHistories.delete(venue);
    }
    const keysRead = liveKeys?.read();
    await Promise.all(venues.map(async venue => {
      const hash = accountHashOf(venue, accounts)!;
      const prev = accountHistories.get(venue);
      const entry = prev && prev.hash === hash ? prev : { hash, at: null, snapshot: null, error: null };
      accountHistories.set(venue, entry);
      const seq = (histSeq.get(venue) ?? 0) + 1;
      histSeq.set(venue, seq);
      const startedAt = now();
      const staleResult = () => {
        const after = accountSource();
        const latest = accountHistories.get(venue);
        return after.problem || accountHashOf(venue, after.accounts) !== hash || liveStop.signal.aborted
          || (histSeq.get(venue) ?? 0) !== seq
          || (latest !== undefined && latest !== entry)
          || (latest && latest.hash === hash && latest.at !== null && startedAt < latest.at);
      };
      try {
        let authToken: ((forceRefresh?: boolean) => Promise<string | null>) | undefined;
        if (venue === 'lighter' || venue === 'rh') {
          const key = !keysRead?.problem ? keysRead?.keys[venue] : undefined;
          if (key && accounts[venue]?.accountIndex === key.accountIndex) {
            authToken = (forceRefresh = false) => lighterAuthToken(venue, key, forceRefresh);
          } else if (lighterAuth && accounts[venue]) {
            const synthetic: LighterKey = { accountIndex: accounts[venue]!.accountIndex, apiKeyIndex: 4, privateKey: '' };
            authToken = (forceRefresh = false) => lighterAuthToken(venue, synthetic, forceRefresh);
          }
        }
        const snapshot = await fetchAccountHistory({ fetchImpl, signalFor, venue, accounts, now: startedAt, marketNames: marketNamesFor(venue), authToken });
        if (staleResult()) return;
        entry.snapshot = snapshot; entry.at = snapshot.at; entry.error = null;
      } catch (error) {
        if (staleResult()) return;
        entry.error = scrub(message(error));
      }
    }));
  }
  const open: Connect = connect ?? (url => adaptNativeWebSocket(new WebSocket(url)));
  const openPublic: Connect = connect ?? (url => createLowLatencyWs(url));
  const migrated = store.migrateLegacy(now(), LEGACY_UPGRADE);
  if (migrated && migrated.positions + migrated.trades + migrated.skipped > 0) log(`varlighter: 已升级为两腿口径（持仓 ${migrated.positions}、成交 ${migrated.trades}${migrated.skipped ? `、无法识别 ${migrated.skipped}` : ''}）`);
  const savedSettings = store.state<Settings>(SETTINGS_KEY);
  let settings: Settings = normalizeSettings(savedSettings);
  let arbConfig: ArbConfig = (() => {
    const saved = store.state<ArbConfig>(ARB_CONFIG_KEY);
    if (!saved) return DEFAULT_ARB_CONFIG;
    // 兼容 v0.330.0 及更早版本已落盘的 guardianIntervalSec ∈ (150, 300]：收敛到新上限 150s（< ACCOUNT_STALE_MS=180s），不丢弃其余配置。
    const compat = isObject(saved) && typeof saved.guardianIntervalSec === 'number' && Number.isFinite(saved.guardianIntervalSec)
      && saved.guardianIntervalSec > 150 && saved.guardianIntervalSec <= 300
      ? { ...saved, guardianIntervalSec: 150 }
      : saved;
    try { return readArbConfig(compat); } catch (error) {
      log(`varlighter: 已保存的自适应套利配置无效，改用默认值：${message(error)}`);
      return DEFAULT_ARB_CONFIG;
    }
  })();
  let arbConfigRev = 0;
  const arbSnapshots = new Map<string, { at: number; expiresAt: number; configRev: number; settingsRev: number; feeKey: string; pairSig: string; snapshot: AdaptiveSnapshot }>();
  let arbPairSigs = new Map<string, string>();
  const arbWarmQueue = new Set<string>();
  const ARB_WARM_YIELD_MS = 15;
  function arbRefreshTtlMs(key: string, refreshSec: number): number {
    const baseMs = Math.max(1_000, refreshSec * 1_000);
    const spreadMs = Math.floor(baseMs * 0.2);
    if (spreadMs <= 0) return baseMs;
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return baseMs - ((hash >>> 0) % (spreadMs + 1));
  }
  function arbPairSignature(pair: PairInfo): string {
    const legSig = (leg: LegInfo) =>
      `${leg.venue}:${leg.symbol}:${leg.market.id}:${leg.market.minQuote}:${leg.market.takerFeeBps ?? 'n'}:${leg.market.growthMode ?? 'n'}`;
    return `${pair.kind}|${pair.ratio}|${pair.identity}|${legSig(pair.a)}|${legSig(pair.b)}`;
  }
  const ARB_SPARK_MAX = 36;
  const arbSparkRing = new Map<string, ArbSparkPoint[]>();
  function recordArbSpark(key: string, snapshot: AdaptiveSnapshot): void {
    const pt = toArbSparkPoint(snapshot);
    const ring = arbSparkRing.get(key) ?? [];
    if (ring.length && ring.at(-1)!.t === pt.t) ring[ring.length - 1] = pt;
    else {
      ring.push(pt);
      if (ring.length > ARB_SPARK_MAX) ring.splice(0, ring.length - ARB_SPARK_MAX);
    }
    arbSparkRing.set(key, ring);
  }
  if (!store.state(ENTROPY_FEE_DEFAULT_MIGRATED_KEY)) {
    const tMigrate = now();
    let applied = false;
    if (savedSettings !== null && settings.global.entropyFeeBps === null && DEFAULT_GLOBAL.entropyFeeBps !== null) {
      settings = { ...settings, revision: settings.revision + 1, global: { ...settings.global, entropyFeeBps: DEFAULT_GLOBAL.entropyFeeBps } };
      store.saveSettings(settings, tMigrate, `Entropy 默认手续费已更新为 ${DEFAULT_GLOBAL.entropyFeeBps} 基点（往返 ${2 * DEFAULT_GLOBAL.entropyFeeBps} 基点），留空可切回目录费率`);
      applied = true;
    }
    store.setState(ENTROPY_FEE_DEFAULT_MIGRATED_KEY, { at: tMigrate, applied }, tMigrate);
  }
  if (!store.state(L2_PARALLEL_IOC_SLIP_MIGRATED_KEY)) {
    const tMigrate = now();
    const savedArb = store.state<ArbConfig>(ARB_CONFIG_KEY);
    let applied = false;
    if (
      savedArb !== null
      && arbConfig.profile === 'l2_band'
      && arbConfig.openMode === 'parallel_ioc'
      && arbConfig.minIocSlippageBps === 10
      && arbConfig.maxIocSlippageBps === 25
    ) {
      arbConfig = { ...arbConfig, minIocSlippageBps: 4, maxIocSlippageBps: 10 };
      store.writeLiveTransaction(() => {
        store.setState(ARB_CONFIG_KEY, persistableArbConfig(arbConfig), tMigrate);
        store.setState(L2_PARALLEL_IOC_SLIP_MIGRATED_KEY, { at: tMigrate, applied: true }, tMigrate);
        store.event(tMigrate, 'live', null, '自适应套利 l2_band 并发 IOC 保护滑点预设已由 10–25 bps 自动收敛为 4–10 bps');
      });
      applied = true;
    } else {
      store.setState(L2_PARALLEL_IOC_SLIP_MIGRATED_KEY, { at: tMigrate, applied }, tMigrate);
    }
  }
  let autoKeys = new Set(settings.auto);
  /** 自动配置用的统计（各时段与全天），按配对缓存；名义金额档或类别变了就重算。 */
  const autoStats = new Map<string, { at: number; bucket: SizeBucket; kind: AssetKind; stats: RegimeStats[] }>();
  const live = new Map<LiveVenue, VenueRuntime>(LIVE_VENUES.map(venue => [venue, { venue, stream: null, markets: [], bySymbol: new Map(), catalog: { at: null, ok: null, error: null, count: 0 }, nextCatalog: -Infinity, depth: new Map(), tickIds: new Set() }]));
  let listings = new Map<string, VarListing>(), varMarkets = new Map<string, MarketSpec>();
  let pairs: PairInfo[] = [], pairsByKey = new Map<string, PairInfo>();
  let running = false;
  const varSource: SourceState = { at: null, ok: null, error: null, count: 0 };
  let lastPoll: PollStats | null = null, lastLive: LiveStats | null = null;
  const recheckStats = { scheduled: 0, traded: 0, gone: 0, blocked: 0 };
  const stopConfirmStats = { pending: 0, confirmed: 0, recovered: 0 };
  const pushStats: PushStats = { checks: 0, trades: 0, lastTradeAt: null, lastBlocked: null, recheck: recheckStats, stopConfirm: stopConfirmStats };
  /** 行情流的腿（场所:市场编号）→ 用到它、两腿都是行情流的配对。 */
  let pushPairs = new Map<string, PairInfo[]>();
  const pushErrorAt = new Map<string, number>();
  /** l2_band 旧盘口防重打记录：配对键 → 上次已发单成交/提交时所见最新 L2 盘口时间戳。 */
  const lastTradedBookAt = new Map<string, number>();
  const lastQuoteAt = new Map<string, number>(), lastLiveAt = new Map<string, number>(), latest = new Map<string, Sample>();
  const trackers = new Map<string, BaselineTracker>();
  /** 后台循环在跑：页面要用而还没预热的基线排在这里，由循环分批预热（判断开平仓要用的仍当场预热）。 */
  let looping = false;
  const warmQueue = new Set<string>(), trackerDroppedAt = new Map<string, number>();
  const WARM_BACKOFF_BASE_MS = 5_000, WARM_BACKOFF_MAX_MS = 60_000;
  const warmBackoff = new Map<string, { attempts: number; retryAt: number }>();
  const warmBackoffKey = (kind: 'tracker' | 'arb', pairKey: string) => `${kind}:${pairKey}`;
  const isWarmBackedOff = (kind: 'tracker' | 'arb', pairKey: string): boolean => {
    const entry = warmBackoff.get(warmBackoffKey(kind, pairKey));
    return entry !== undefined && monoNow() < entry.retryAt;
  };
  const noteWarmFailure = (kind: 'tracker' | 'arb', pairKey: string): void => {
    const k = warmBackoffKey(kind, pairKey);
    const attempts = (warmBackoff.get(k)?.attempts ?? 0) + 1;
    const delay = Math.min(WARM_BACKOFF_MAX_MS, WARM_BACKOFF_BASE_MS * 2 ** Math.min(4, attempts - 1));
    warmBackoff.set(k, { attempts, retryAt: monoNow() + delay });
  };
  const clearWarmFailure = (kind: 'tracker' | 'arb', pairKey: string): void => {
    warmBackoff.delete(warmBackoffKey(kind, pairKey));
  };
  const hasRunnableWarm = (): boolean => {
    for (const key of warmQueue) if (!isWarmBackedOff('tracker', key)) return true;
    for (const key of arbWarmQueue) if (!isWarmBackedOff('arb', key)) return true;
    return false;
  };
  let warmRunner: WarmRunner | null = null;
  const getWarmRunner = (): WarmRunner | null => {
    if (!looping || !running || store.file === ':memory:') return null;
    if (!warmRunner) warmRunner = createWarmRunner(store.file);
    return warmRunner;
  };
  const closeWarmRunner = (): Promise<void> => {
    const current = warmRunner;
    warmRunner = null;
    return current ? current.close() : Promise.resolve();
  };
  /** 各配对最近一次到了入场线却没开成的时刻与原因（服务启动以来）。 */
  const lastBlockedByPair = new Map<string, { at: number; reason: string }>();
  let cooldown = Object.fromEntries(Object.entries(store.state<Record<string, number>>(COOLDOWN_KEY) ?? {}).filter(([key, until]) => parsePairKey(key) && Number.isFinite(until)));
  /** 近 24 小时每个配对的样本数（按主键数，10 分钟内只数一次，其间随写入累加），每个配对首条样本时刻与全库首条（清理后重读）。 */
  const recent = new Map<string, { at: number; count: number }>();
  const firsts = new Map<string, number | null>();
  let firstSample: number | null | undefined;
  const ages: number[] = [];
  const startedAt = now();
  /** Var 拉取最近一次从未就绪或故障（超过 3 分钟没成功）恢复的时刻。 */
  let varHealthySince = startedAt;
  let sequence = 0;

  // ---- 实盘（docs/dexspread.md 第 13 节） ----
  const liveStop = new AbortController();
  let nextAccounts = -Infinity, nextAccountHistory = -Infinity, nextGuardian = -Infinity, accountsScheduleEpoch = 0, historyScheduleEpoch = 0, lastManualRefreshMono = -Infinity;
  let activeRefresh: Promise<void> | null = null;
  const scheduleImmediateAccountsRefresh = () => {
    nextAccounts = -Infinity;
    nextAccountHistory = -Infinity;
    accountsScheduleEpoch++;
    historyScheduleEpoch++;
  };
  let nextEntropyCost = monoNow() + 20_000;
  // 剥头皮订单上链时刻的补查（第 65 节）：有新订单落库时提前，没有积压或请求失败时推后。
  const scalpChainSchedule = createScalpChainSchedule(now);
  let scalpChainErrorLogMono = -Infinity;
  let scalpBrowsed = false;
  const entropyCost = createEntropyCostCollector({
    store, fetchImpl, now, log,
    signalFor: () => anySignal([liveStop.signal], REQUEST_TIMEOUT_MS),
    stopSignal: liveStop.signal,
    entropyAccounts: () => {
      const source = accountSource();
      if (source.problem) return {};
      return {
        ...(source.accounts.entropy?.address ? { entropy: source.accounts.entropy.address } : {}),
        ...(source.accounts.entropy_scalp?.address ? { entropy_scalp: source.accounts.entropy_scalp.address } : {}),
      };
    },
    assumedFeeBps: () => settings.global.entropyFeeBps,
    markets: () => live.get('entropy')!.markets,
  });
  const rebateLedger = createRebateLedger({
    tables: () => store.rebateLedgerTables(), tablesError: () => store.rebateLedgerTablesError(), now,
    basis: entropyCost.rebateBasis, accounts: entropyCost.rebateAccounts, knownAccount: entropyCost.rebateAccountKnown,
  });
  const leadMarketsSnapshot = () => ({
    lighter: live.get('lighter')!.markets,
    rh: live.get('rh')!.markets,
    entropy: live.get('entropy')!.markets,
  });
  const resolvedLeadStoreFile = leadStoreFile ?? (store.file === ':memory:' ? ':memory:' : join(dirname(store.file), LEAD_DB_FILE));
  const useLeadWorker = !connect && fetchImpl === fetch && !customNow && !customMonoNow && store.file !== ':memory:' && resolvedLeadStoreFile !== ':memory:';
  const leadTester = useLeadWorker
    ? createLeadTesterWorkerProxy({
        leadStoreFile: resolvedLeadStoreFile,
        log,
        dexMarkets: leadMarketsSnapshot,
      })
    : createLeadTester({
        leadStoreFile: resolvedLeadStoreFile,
        fetchImpl,
        connect: openPublic,
        now,
        monoNow,
        log,
        dexMarkets: leadMarketsSnapshot,
      });
  const resolvedTickFile = tickStoreFile ?? (useLeadWorker ? join(dirname(store.file), TICK_DB_FILE) : null);
  const makeTickSink = tickSink ?? (useLeadWorker ? workerTickSink : directTickSink);
  const SCALP_TELEMETRY_SINCE_KEY = 'scalpTelemetrySince';
  const SCALP_TELEMETRY_CACHE_MS = 10_000;
  const SCALP_TELEMETRY_CACHE_MAX = 24;
  const SCALP_TELEMETRY_FLUSH_MS = 60_000;
  const SCALP_TRADES_SINCE_KEY = 'scalpTradesSince';
  const SCALP_PROFIT_CACHE_MS = 10_000;
  const SCALP_PROFIT_CACHE_MAX = 24;
  const pendingLinkHist = new PendingLinkHist();
  const pendingOrderWrites: StoredScalpOrder[] = [];
  const pendingTradeWrites: StoredScalpTrade[] = [];
  const scalpTelemetryCache = new EpochTtlCache<ScalpTelemetryView>(SCALP_TELEMETRY_CACHE_MS, SCALP_TELEMETRY_CACHE_MAX);
  const scalpProfitCache = new EpochTtlCache<ScalpProfitView>(SCALP_PROFIT_CACHE_MS, SCALP_PROFIT_CACHE_MAX);
  const createRateLimitedLogger = (intervalMs = 60_000) => {
    let lastMono = -Infinity;
    return (tag: string, error: unknown) => {
      const mono = monoNow();
      if (mono < lastMono || mono - lastMono >= intervalMs) {
        lastMono = mono;
        log(`varlighter: ${tag}：${message(error)}`);
      }
    };
  };
  const logTelemetryError = createRateLimitedLogger();
  const logProfitError = createRateLimitedLogger();
  function enqueueScalpOrder(pairKey: string, order: ScalpLiveOrder): void {
    const stored = toStoredScalpOrder(pairKey, order);
    if (!stored) return;
    scalpTelemetryCache.bump();
    scalpChainSchedule.orderRecorded();
    try {
      store.upsertScalpOrder(stored);
    } catch (error) {
      pendingOrderWrites.push(stored);
      while (pendingOrderWrites.length > SCALP_TELEMETRY_ORDER_RETRY_MAX) pendingOrderWrites.shift();
      logTelemetryError('剥头皮订单遥测写入失败，已暂存重试', error);
    }
  }
  function enqueueScalpTrade(trade: ScalpClosedTrade | null): void {
    const stored = toStoredScalpTrade(trade);
    if (!stored) return;
    scalpProfitCache.bump();
    try {
      store.upsertScalpTrade(stored);
    } catch (error) {
      const existingIdx = pendingTradeWrites.findIndex(item => item.id === stored.id);
      if (existingIdx >= 0) pendingTradeWrites.splice(existingIdx, 1);
      pendingTradeWrites.push(stored);
      while (pendingTradeWrites.length > SCALP_PROFIT_TRADE_RETRY_MAX) pendingTradeWrites.shift();
      logProfitError('剥头皮平仓流水写入失败，已暂存重试', error);
    }
  }
  function drainPending<T>(queue: T[], write: (item: T) => void, onOk: () => void, errorTag: string, logError: (tag: string, error: unknown) => void): void {
    while (queue.length) {
      try {
        write(queue[0]!);
        queue.shift();
        onOk();
      } catch (error) {
        logError(errorTag, error);
        break;
      }
    }
  }
  function flushScalpTelemetry(includeCurrentMinute: boolean): void {
    drainPending(pendingOrderWrites, item => store.upsertScalpOrder(item), () => scalpTelemetryCache.bump(), '剥头皮订单遥测补写失败', logTelemetryError);
    drainPending(pendingTradeWrites, item => store.upsertScalpTrade(item), () => scalpProfitCache.bump(), '剥头皮平仓流水补写失败', logProfitError);
    const items = pendingLinkHist.readyToFlush(now(), includeCurrentMinute);
    if (!items.length) return;
    try {
      store.mergeScalpLinkHist(items);
      pendingLinkHist.ackFlushed(items);
    } catch (error) {
      logTelemetryError('剥头皮链路延时直方图落盘失败', error);
    }
  }

  const binanceScalpFeed = createBinanceScalpFeed({
    fetchImpl,
    connect: connect ?? ((url, meta) => createLowLatencyWs(url, { ip: meta?.ip, noDelay: true })),
    connections: SCALP_LEAD_RACE_CONNECTIONS,
    ...(connect ? {} : { resolveIps: resolveHostIps }),
    now,
    monoNow,
    stopSignal: liveStop.signal,
    log,
    onTick: (pairKey, _binanceSymbol, _top, nowMs) => {
      if (!running) return;
      const cand = scalpCandidateOf(pairKey);
      if (cand) scalpTrader?.onLeadTick(cand, nowMs);
    },
    onSymbolTick: (binanceSymbol, top, nowMs) => {
      if (!running) return;
      makerEngine?.onBinanceTick(binanceSymbol, top, nowMs);
    },
    onHeartbeat: (pairKey, _binanceSymbol, _top, nowMs) => {
      if (!running) return;
      scalpTrader?.onLeadHeartbeat(pairKey, nowMs);
    },
    onTargetsChanged: () => {
      makerEngine?.rebuildCandidates();
      syncMakerFeedTargets();
      syncHyperliquidMarkets('entropy');
      updateDepth();
    },
    onLagSample: ({ at, rawMs, queueMs, wireRawMs, clockOffsetMs }) => {
      if (rawMs !== null) {
        pendingLinkHist.add(at, 'feed_raw', rawMs);
        if (clockOffsetMs !== null) pendingLinkHist.add(at, 'feed_adj', rawMs + clockOffsetMs);
      }
      if (queueMs !== null) pendingLinkHist.add(at, 'feed_queue', queueMs);
      if (wireRawMs !== null) {
        pendingLinkHist.add(at, 'feed_wire_raw', wireRawMs);
        if (clockOffsetMs !== null) pendingLinkHist.add(at, 'feed_wire_adj', wireRawMs + clockOffsetMs);
      }
    },
  });
  function scalpCandidateOf(pairKey: string): ScalpLiveCandidate | undefined {
    const target = binanceScalpFeed.targetByPair(pairKey);
    if (!target) return undefined;
    const market = live.get('entropy')?.bySymbol.get(target.entropySymbol);
    if (!market) return undefined;
    return {
      pairKey: target.pairKey,
      symbol: target.entropySymbol,
      binanceSymbol: target.binanceSymbol,
      quoteAsset: target.quoteAsset,
      entropy: { venue: 'entropy', symbol: market.symbol, market },
      entropyCoin: target.entropyCoin,
    };
  }
  const recording = createDexRecording({
    store, now, log, varGapMs: 3 * VAR_POLL_MS,
    sink: resolvedTickFile === null ? null : handlers => makeTickSink(resolvedTickFile, handlers, now, (tickBinance || tickArcus) ? { connect: openPublic, fetchImpl, binance: tickBinance, arcus: tickArcus } : undefined),
    activeKeys: () => activeKeys(), pairOf: key => pairsByKey.get(key),
    pairs: () => pairs,
    marketOf: (venue, symbol) => venue === 'var' ? varMarkets.get(symbol) : live.get(venue)!.bySymbol.get(symbol),
    depthOn: (venue, marketId) => live.get(venue)!.tickIds.has(marketId),
    // 名单或开关变了：先重排 Hyperliquid 的市场订阅与 Lighter 的盘口名额，updateDepth 末尾再同步要录的腿。
    resync: () => { syncHyperliquidMarkets(); updateDepth(); },
    scalpTargets: () => {
      const targets: { pairKey: string; binanceSymbol: string; entropySymbol: string; entropyMark: number | null; marketId?: number }[] = [];
      for (const key of scalpActiveKeys()) {
        const cand = scalpCandidateOf(key);
        if (!cand) continue;
        targets.push({
          pairKey: cand.pairKey,
          binanceSymbol: cand.binanceSymbol,
          entropySymbol: cand.symbol,
          entropyMark: cand.entropy.market.mark,
          marketId: cand.entropy.market.id,
        });
      }
      return targets;
    },
    streamOf: venue => live.get(venue)!.stream,
    reader: () => ticksDb(),
  });
  let tickReader: TickReader | null = null, tickReaderLogAt = -Infinity, tickReaderLastMono = -Infinity;
  const TICK_READER_IDLE_MS = 5 * 60_000;
  // 对齐 MAX_SAVED_SYMBOLS (500) 上界，消除 >48 非活跃配对循环扫描 0% 命中率与后台 warm-worker 反复驱逐预热死循环（#38 Perf #1）。
  const INACTIVE_TRACKER_LIMIT = 512;
  const STATE_VIEW_CACHE_TTL_MS = 1_000;
  let stateViewRev = 0;
  const traderCache = new Map<AccountVenue, { id: string; trader: VenueTrader }>();
  const lighterSignerCache = new Map<'lighter' | 'rh', { id: string; signer: Promise<LighterSigner> }>();
  const lighterShardSignerCache = new Map<string, { id: string; signer: Promise<LighterSigner> }>();
  const closeSignerEntry = (entry: { signer: Promise<LighterSigner> } | undefined): void => {
    entry?.signer.then(s => s.close?.(), () => undefined);
  };
  const closeAllSigners = (): void => {
    for (const entry of lighterSignerCache.values()) closeSignerEntry(entry);
    lighterSignerCache.clear();
    for (const entry of lighterShardSignerCache.values()) closeSignerEntry(entry);
    lighterShardSignerCache.clear();
  };
  const lighterTokenCache = new Map<'lighter' | 'rh', { id: string; token: string; monoAt: number }>();
  const privateStreams = new Map<'lighter' | 'rh', { id: string; stream: LighterPrivateStream }>();
  const lighterShardStreams = new Map<string, { id: string; stream: LighterPrivateStream }>();
  const hlPrivateStreams = new Map<string, { id: string; stream: HyperliquidPrivateStream }>();
  const hlAloTraderCache = new Map<string, { id: string; trader: HyperliquidAloTrader }>();
  let entropyExecStream: EntropyExecStream | null = null;
  let scalpExecStream: EntropyExecStream | null = null;
  const LIGHTER_SHARD_BINDINGS_KEY = 'lighterShardOrderBindings';
  const MAX_PERSISTED_SHARD_BINDINGS = 4_096;
  const persistedShardBindings: Record<'lighter' | 'rh', Record<string, number>> = (() => {
    try {
      const raw = store.state<Record<string, Record<string, number>>>(LIGHTER_SHARD_BINDINGS_KEY);
      const clean = (obj: unknown): Record<string, number> => {
        if (!obj || typeof obj !== 'object') return {};
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[k] = v;
        }
        return out;
      };
      return { lighter: clean(raw?.lighter), rh: clean(raw?.rh) };
    } catch {
      return { lighter: {}, rh: {} };
    }
  })();
  function bindLighterOrderShard(venue: 'lighter' | 'rh', clientId: number, accountIndex: number): void {
    const bucket = persistedShardBindings[venue];
    const key = String(clientId);
    if (bucket[key] === accountIndex) return;
    bucket[key] = accountIndex;
    const keys = Object.keys(bucket);
    if (keys.length > MAX_PERSISTED_SHARD_BINDINGS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_PERSISTED_SHARD_BINDINGS)) delete bucket[oldKey];
    }
    // L212：发单前同步持久化 clientId -> accountIndex，写库失败直接上抛确保零发送。
    (store.saveLiveState ?? store.setState)(LIGHTER_SHARD_BINDINGS_KEY, persistedShardBindings, now());
  }
  function resolveLighterOrderShard(venue: 'lighter' | 'rh', clientId: number): number | null {
    const hit = persistedShardBindings[venue][String(clientId)];
    return typeof hit === 'number' ? hit : null;
  }
  // Hyperliquid 的 nonce 按签名者计：计数器按 API 钱包私钥建（已规范成 0x 加小写），主 Entropy 与剥头皮子账户共用同一把 API 钱包时自然共用一个，换凭据也不会在两个计数器之间来回切。
  const hlLastNonce = new Map<string, number>();
  const nextHlNonce = (signerKey: string) => {
    const next = Math.max((hlLastNonce.get(signerKey) ?? 0) + 1, now());
    hlLastNonce.set(signerKey, next);
    return next;
  };
  const warmedTraderId = new Map<AccountVenue, string>();
  function signerFor(venue: 'lighter' | 'rh', key: LighterKey): () => Promise<LighterSigner> {
    const id = JSON.stringify(key);
    return () => {
      const hit = lighterSignerCache.get(venue);
      if (hit && hit.id === id) return hit.signer;
      closeSignerEntry(hit);
      // 签名器建一次；建失败时下次再试。
      const signer = (lighterSigner
        ? lighterSigner(venue, key)
        : createLighterSigner({ chainId: LIGHTER_CHAIN_ID[venue], privateKey: key.privateKey, apiKeyIndex: key.apiKeyIndex, accountIndex: key.accountIndex }))
        .catch(error => { if (lighterSignerCache.get(venue)?.signer === signer) lighterSignerCache.delete(venue); throw error; });
      lighterSignerCache.set(venue, { id, signer });
      return signer;
    };
  }
  function signerForShard(venue: 'lighter' | 'rh', key: LighterKey, accountIndex: number): () => Promise<LighterSigner> {
    if (accountIndex === key.accountIndex) return signerFor(venue, key);
    const cacheKey = `${venue}:${accountIndex}`;
    const shardKey: LighterKey = { privateKey: key.privateKey, apiKeyIndex: key.apiKeyIndex, accountIndex };
    const id = JSON.stringify(shardKey);
    return () => {
      const hit = lighterShardSignerCache.get(cacheKey);
      if (hit && hit.id === id) return hit.signer;
      closeSignerEntry(hit);
      const signer = (lighterSigner
        ? lighterSigner(venue, shardKey)
        : createLighterSigner({ chainId: LIGHTER_CHAIN_ID[venue], privateKey: key.privateKey, apiKeyIndex: key.apiKeyIndex, accountIndex }))
        .catch(error => { if (lighterShardSignerCache.get(cacheKey)?.signer === signer) lighterShardSignerCache.delete(cacheKey); throw error; });
      lighterShardSignerCache.set(cacheKey, { id, signer });
      return signer;
    };
  }
  function privateStreamFor(venue: 'lighter' | 'rh', key: LighterKey): LighterPrivateStream {
    const id = JSON.stringify(key), hit = privateStreams.get(venue);
    if (hit && hit.id === id) return hit.stream;
    if (hit) { hit.stream.close(); traderCache.delete(venue); }
    const stream = new LighterPrivateStream({ venue, accountIndex: key.accountIndex, connect: open, signer: signerFor(venue, key), now, monoNow, log });
    privateStreams.set(venue, { id, stream });
    traderCache.delete(venue);
    return stream;
  }
  function privateStreamForShard(venue: 'lighter' | 'rh', key: LighterKey, accountIndex: number): LighterPrivateStream {
    if (accountIndex === key.accountIndex) return privateStreamFor(venue, key);
    const cacheKey = `${venue}:${accountIndex}`;
    const id = `${JSON.stringify(key)}#${accountIndex}`;
    const hit = lighterShardStreams.get(cacheKey);
    if (hit && hit.id === id) return hit.stream;
    if (hit) { hit.stream.close(); traderCache.delete(venue); }
    const stream = new LighterPrivateStream({ venue, accountIndex, connect: open, signer: signerForShard(venue, key, accountIndex), now, monoNow, log });
    lighterShardStreams.set(cacheKey, { id, stream });
    traderCache.delete(venue);
    return stream;
  }
  function hlAloTraderFor(slowVenue: CanonicalMakerSlowVenue, keys: LiveKeys): HyperliquidAloTrader | null {
    const hlKey = effectiveEntropyKey(slowVenue, keys);
    if (!hlKey) return null;
    const cacheKey = `${slowVenue}:${hlKey.address.toLowerCase()}`;
    const id = JSON.stringify(hlKey);
    const hit = hlAloTraderCache.get(cacheKey);
    if (hit && hit.id === id) return hit.trader;
    const useXyzSlot = slowVenue === 'xyz' && Boolean(keys.xyz);
    const useHlSlot = slowVenue === 'hl' && Boolean(keys.hl);
    const slotCheck = useXyzSlot ? xyzSlot.check : useHlSlot ? hlSlot.check : checkEntropy;
    const trader = createHyperliquidAloTrader({
      key: hlKey,
      venue: slowVenue,
      nextNonce: () => nextHlNonce(hlKey.privateKey),
      fetchImpl,
      now,
      monoNow,
      execStream: entropyExecFor(),
      verifyAgent: slotCheck,
    });
    hlAloTraderCache.set(cacheKey, { id, trader });
    return trader;
  }
  function entropyExecFor(): EntropyExecStream | null {
    if (!useEntropyExecWs) return null;
    if (!entropyExecStream) {
      entropyExecStream = new EntropyExecStream({ connect: open, now, monoNow, log });
      traderCache.delete('entropy');
      traderCache.delete('xyz');
    }
    return entropyExecStream;
  }
  function scalpExecFor(): EntropyExecStream | null {
    if (!useEntropyExecWs) return null;
    if (!scalpExecStream) {
      scalpExecStream = new EntropyExecStream({
        connect: open,
        now,
        monoNow,
        log,
        onPingRtt: (at, rttMs) => { pendingLinkHist.add(at, 'hl_ping', rttMs); },
      });
      traderCache.delete('entropy_scalp');
    }
    return scalpExecStream;
  }
  function syncPrivateStreams(): void {
    const keys = liveKeys?.read().keys;
    const benchVenue = orderBencher?.activeVenue() ?? null;
    const activeBase = !traders && running && !liveStop.signal.aborted && !!keys;
    const liveNeeds = (liveTrader?.settings().on ?? false) || (liveTrader?.active().length ?? 0) > 0;
    const scalpNeeds = scalpTrader?.ordersExpected() ?? false;
    const makerCfg = makerEngine?.config();
    const makerOcc = makerEngine?.liveOccupancy() ?? [];
    const makerLiveNeeds = Boolean(makerCfg && makerCfg.mode === 'live' && makerCfg.on) || makerOcc.length > 0;
    const dmNeeds = doubleMakerActiveOccupancies().length > 0;
    const wantVenue = (venue: KeyVenue): boolean => {
      if (!activeBase || !keys?.[venue]) return false;
      if (venue === 'entropy_scalp') return scalpNeeds;
      return liveNeeds || makerLiveNeeds || dmNeeds || benchVenue === venue;
    };

    const keepLighter = activeBase && !signerProblem();
    for (const venue of ['lighter', 'rh'] as const) {
      const key = keys?.[venue];
      const hit = privateStreams.get(venue);
      if (!keepLighter || !key || !wantVenue(venue)) {
        if (hit) { hit.stream.close(); privateStreams.delete(venue); traderCache.delete(venue); warmedTraderId.delete(venue); }
        for (const [sKey, sEntry] of [...lighterShardStreams.entries()]) {
          if (sKey.startsWith(`${venue}:`)) { sEntry.stream.close(); lighterShardStreams.delete(sKey); }
        }
        continue;
      }
      privateStreamFor(venue, key).start();
      const shards = lighterKeyAccountIndices(key);
      const activeShardKeys = new Set<string>();
      for (const idx of shards) {
        if (idx === key.accountIndex) continue;
        activeShardKeys.add(`${venue}:${idx}`);
        privateStreamForShard(venue, key, idx).start();
      }
      for (const [sKey, sEntry] of [...lighterShardStreams.entries()]) {
        if (sKey.startsWith(`${venue}:`) && !activeShardKeys.has(sKey)) {
          sEntry.stream.close();
          lighterShardStreams.delete(sKey);
        }
      }
    }

    const wantHlExec = useEntropyExecWs && (
      wantVenue('entropy')
      || wantVenue('xyz')
      || (activeBase && Boolean(keys?.hl) && (makerLiveNeeds || dmNeeds))
    );
    if (!wantHlExec) {
      if (entropyExecStream) {
        entropyExecStream.close();
        entropyExecStream = null;
        traderCache.delete('entropy');
        traderCache.delete('xyz');
        hlAloTraderCache.clear();
        warmedTraderId.delete('entropy');
        warmedTraderId.delete('xyz');
      }
    } else {
      entropyExecFor()?.start();
    }

    // M2 实盘 Hyperliquid 私有 orderUpdates + userFills 流：按活跃慢腿去重地址启停。
    const wantedHlUsers = new Map<string, Set<'io' | 'xyz' | null>>();
    if (activeBase && keys && (makerLiveNeeds || dmNeeds)) {
      for (const slowV of ['entropy', 'xyz', 'hl'] as const) {
        const k = effectiveEntropyKey(slowV, keys);
        if (!k) continue;
        const lower = k.address.toLowerCase();
        const dex = slowV === 'entropy' ? 'io' : slowV === 'xyz' ? 'xyz' : null;
        const set = wantedHlUsers.get(lower) ?? new Set<'io' | 'xyz' | null>();
        set.add(dex);
        wantedHlUsers.set(lower, set);
      }
    }
    for (const [userAddr, entry] of [...hlPrivateStreams.entries()]) {
      if (!wantedHlUsers.has(userAddr)) {
        entry.stream.close();
        hlPrivateStreams.delete(userAddr);
      }
    }
    for (const [userAddr, dexSet] of wantedHlUsers) {
      const id = `${userAddr}:${[...dexSet].sort().join(',')}`;
      const hit = hlPrivateStreams.get(userAddr);
      if (hit && hit.id === id) {
        hit.stream.start();
        continue;
      }
      if (hit) hit.stream.close();
      const stream = new HyperliquidPrivateStream({
        user: userAddr,
        connect: open,
        fetchImpl,
        now,
        monoNow,
        dexes: [...dexSet],
        knownOwnCloids: () => makerEngine?.knownOwnCloids() ?? new Set(),
        onOrderUpdate: ev => { void makerEngine?.onHlOrderUpdate(ev); },
        onUserFill: ev => { void makerEngine?.onHlUserFill(ev); },
        onAdlFill: ev => { void makerEngine?.onHlAdlFill(ev); },
        onReconnected: info => { void makerEngine?.onHlPrivateReconnected(info); },
        log,
      });
      hlPrivateStreams.set(userAddr, { id, stream });
      stream.start();
    }

    if (!useEntropyExecWs || !wantVenue('entropy_scalp')) {
      if (scalpExecStream) {
        scalpExecStream.close();
        scalpExecStream = null;
        traderCache.delete('entropy_scalp');
        warmedTraderId.delete('entropy_scalp');
      }
    } else {
      scalpExecFor()?.start();
    }

    if (activeBase && keys) {
      const warmSig = () => anySignal([liveStop.signal], REQUEST_TIMEOUT_MS);
      for (const venue of LIVE_VENUES) {
        const credVenue = keyVenueOf(venue, keys);
        const want = venue === 'xyz'
          ? ((wantVenue('xyz') || (!keys.xyz && wantVenue('entropy'))) && xyzConfigured())
          : wantVenue(credVenue);
        if (!want) continue;
        if (!isHyperliquidVenue(venue) && signerProblem()) continue;
        const key = keys[credVenue]!;
        const id = JSON.stringify(key);
        if (warmedTraderId.get(venue) === id) continue;
        warmedTraderId.set(venue, id);
        const timer = setImmediate(() => {
          const freshKeys = liveKeys?.read().keys;
          const freshLiveNeeds = (liveTrader?.settings().on ?? false) || (liveTrader?.active().length ?? 0) > 0;
          const freshBenchVenue = orderBencher?.activeVenue() ?? null;
          const freshCredVenue = freshKeys ? keyVenueOf(venue, freshKeys) : credVenue;
          const freshWant = !traders && running && !liveStop.signal.aborted
            && !!freshKeys && !!freshKeys[freshCredVenue]
            && (venue === 'xyz' ? freshLiveNeeds && xyzConfigured() : freshLiveNeeds || freshBenchVenue === freshCredVenue)
            && (isHyperliquidVenue(venue) || !signerProblem());
          if (!freshWant || warmedTraderId.get(venue) !== id || JSON.stringify(freshKeys[freshCredVenue]) !== id) {
            if (warmedTraderId.get(venue) === id) warmedTraderId.delete(venue);
            return;
          }
          void Promise.resolve()
            .then(() => traderFor(venue, freshKeys).warm?.(warmSig))
            .catch(() => { if (warmedTraderId.get(venue) === id) warmedTraderId.delete(venue); });
        });
        timer.unref?.();
      }
      if (wantVenue('entropy_scalp')) {
        const scalpKey = keys.entropy_scalp!;
        const scalpId = JSON.stringify(scalpKey);
        if (warmedTraderId.get('entropy_scalp') !== scalpId) {
          warmedTraderId.set('entropy_scalp', scalpId);
          const timer = setImmediate(() => {
            const freshKeys = liveKeys?.read().keys;
            const freshWant = !traders && running && !liveStop.signal.aborted
              && !!freshKeys?.entropy_scalp && (scalpTrader?.ordersExpected() ?? false);
            if (!freshWant || warmedTraderId.get('entropy_scalp') !== scalpId || JSON.stringify(freshKeys.entropy_scalp) !== scalpId) {
              if (warmedTraderId.get('entropy_scalp') === scalpId) warmedTraderId.delete('entropy_scalp');
              return;
            }
            void Promise.resolve()
              .then(() => scalpTraderFor(freshKeys).warm?.(warmSig))
              .catch(() => { if (warmedTraderId.get('entropy_scalp') === scalpId) warmedTraderId.delete('entropy_scalp'); });
          });
          timer.unref?.();
        }
      }
    }
  }
  async function lighterAuthToken(venue: 'lighter' | 'rh', key: LighterKey, forceRefresh = false): Promise<string | null> {
    const id = JSON.stringify(key);
    if (!forceRefresh) {
      const cached = lighterTokenCache.get(venue);
      const elapsed = cached ? monoNow() - cached.monoAt : Infinity;
      if (cached && cached.id === id && elapsed >= 0 && elapsed < LIGHTER_AUTH_RENEW_MS) return cached.token;
    } else {
      lighterTokenCache.delete(venue);
    }
    const token = lighterAuth
      ? await lighterAuth(venue, key)
      : await (async () => {
          const issue = signerProblem();
          if (issue) throw new Error(issue);
          return (await signerFor(venue, key)()).createAuthToken(Math.floor(now() / 1000) + LIGHTER_AUTH_TTL_SEC);
        })();
    if (token !== null) lighterTokenCache.set(venue, { id, token, monoAt: monoNow() });
    return token;
  }
  function dropVenueCaches(venue: ExtendedKeyVenue): void {
    const targets: AccountVenue[] = venue === 'hl'
      ? []
      : venue === 'entropy' && !liveKeys?.read().keys.xyz && !accountSource().accounts.xyz
        ? ['entropy', 'xyz']
        : [venue];
    for (const target of targets) {
      readSeq.set(target, (readSeq.get(target) ?? 0) + 1);
      histSeq.set(target, (histSeq.get(target) ?? 0) + 1);
      traderCache.delete(target);
      warmedTraderId.delete(target);
      accountReads.delete(target);
      accountHistories.delete(target);
      lastSnapshotAt.delete(target);
    }
    if (venue === 'lighter' || venue === 'rh') {
      closeSignerEntry(lighterSignerCache.get(venue));
      lighterSignerCache.delete(venue);
      for (const [sKey, sEntry] of [...lighterShardSignerCache.entries()]) {
        if (sKey.startsWith(`${venue}:`)) { closeSignerEntry(sEntry); lighterShardSignerCache.delete(sKey); }
      }
      lighterTokenCache.delete(venue);
      lighterTierReads.delete(venue);
      const priv = privateStreams.get(venue);
      if (priv) { priv.stream.close(); privateStreams.delete(venue); }
      for (const [sKey, sEntry] of [...lighterShardStreams.entries()]) {
        if (sKey.startsWith(`${venue}:`)) { sEntry.stream.close(); lighterShardStreams.delete(sKey); }
      }
    } else if (venue === 'entropy' || venue === 'xyz' || venue === 'hl') {
      hlAloTraderCache.clear();
      for (const entry of hlPrivateStreams.values()) entry.stream.close();
      hlPrivateStreams.clear();
      if (venue === 'entropy' && entropyExecStream) {
        entropyExecStream.close();
        entropyExecStream = null;
      }
    } else if (venue === 'entropy_scalp' && scalpExecStream) {
      scalpExecStream.close();
      scalpExecStream = null;
    }
  }
  const keyVenueLabel = (v: ExtendedKeyVenue): string => v === 'hl' ? 'HL 主盘' : ACCOUNT_VENUE_NAMES[v];
  const keyRevision = new Map<ExtendedKeyVenue, number>();
  const sameAgent = (left: EntropyKey | undefined, right: EntropyKey) => left?.address === right.address && left.privateKey === right.privateKey && left.master === right.master;
  function createHlAgentSlot(slot: 'entropy' | 'xyz' | 'entropy_scalp' | 'hl') {
    const slotLabel = keyVenueLabel(slot);
    let agentAttempt = 0, retryingAgent = false;
    let agentFailure: { key: EntropyKey; reason: string; attempts: number; retryAt: number } | null = null;
    let agentTimer: ReturnType<typeof setTimeout> | undefined;
    const currentKey = () => liveKeys?.read().keys[slot];
    const agentProofs = createAgentProofCache<EntropyKey>({
      same: sameAgent,
      current: currentKey,
      revision: () => keyRevision.get(slot),
      failed: key => !!agentFailure && sameAgent(agentFailure.key, key),
      stopped: () => liveStop.signal.aborted,
      now,
    }, { freshMs: AGENT_FRESH_MS, refreshMs: AGENT_REFRESH_MS });
    function clearFailure() {
      clearTimeout(agentTimer);
      agentFailure = null;
    }
    function retry() {
      const failure = agentFailure;
      if (!failure || retryingAgent || liveStop.signal.aborted || now() < failure.retryAt) return;
      if (!sameAgent(currentKey(), failure.key)) { clearFailure(); return; }
      retryingAgent = true;
      void startCheck(failure.key, anySignal([liveStop.signal], REQUEST_TIMEOUT_MS)).verified.catch(() => {}).finally(() => { retryingAgent = false; });
    }
    function startCheck(key: EntropyKey, signal: AbortSignal) {
      const active = sameAgent(currentKey(), key), revision = keyRevision.get(slot);
      const attempt = active ? ++agentAttempt : null, startedAt = now();
      const current = () => revision === keyRevision.get(slot) && !liveStop.signal.aborted
        && (!active || (attempt === agentAttempt && sameAgent(currentKey(), key)));
      const superseded = () => reject('busy', `本次 ${slotLabel} 授权核对已被更新的请求取代`, 409);
      const verified = verifyEntropyAgent(key, fetchImpl, signal, now).then(requireValid => {
        if (!current()) return superseded();
        if (active) {
          clearFailure();
          agentProofs.record(key, revision, startedAt, attempt!, requireValid);
          return agentProofs.guard(key);
        }
        return () => {
          if (!current()) return superseded();
          requireValid();
        };
      }, error => {
        if (!current()) {
          if (active && error instanceof EntropyAgentDenied && revision === keyRevision.get(slot) && sameAgent(currentKey(), key)) agentProofs.deny(agentAttempt);
          return superseded();
        }
        if (active) {
          agentProofs.clear();
          const attempts = agentFailure && sameAgent(agentFailure.key, key) ? agentFailure.attempts + 1 : 1;
          const delay = error instanceof EntropyAgentDenied ? 60_000 : Math.min(30_000, 1_000 * 2 ** Math.min(5, attempts - 1));
          const reason = error instanceof Error ? error.message : `未能核实 ${slotLabel} 授权`;
          agentFailure = { key, reason, attempts, retryAt: now() + delay };
          clearTimeout(agentTimer);
          agentTimer = setTimeout(retry, delay);
          agentTimer.unref();
        }
        throw error;
      });
      if (attempt !== null) agentProofs.track(key, verified);
      return { verified, current, superseded };
    }
    const refreshProof = (key: EntropyKey) => {
      try {
        if (agentProofs.needsRefresh(key)) void startCheck(key, anySignal([liveStop.signal], REQUEST_TIMEOUT_MS)).verified.catch(() => {});
      } catch {
        // 后台补核同步异常不阻断当前下单热路径。
      }
    };
    const check = (key: EntropyKey, signal: AbortSignal) =>
      agentProofs.acquire(key, () => startCheck(key, signal).verified, () => refreshProof(key), signal);
    const tryCheckSync = (key: EntropyKey): (() => void) | null =>
      agentProofs.tryAcquireSync(key, () => {
        try { refreshProof(key); } catch { /* 后台补核同步异常不阻断同步快路径 */ }
      });
    const problem = (): string | null => {
      const key = currentKey();
      if (!agentFailure || !sameAgent(key, agentFailure.key)) return null;
      retry();
      return agentFailure?.reason ?? null;
    };
    const clearProofs = () => { agentProofs.clear(); };
    const stop = () => { clearFailure(); agentProofs.clear(); };
    return { retry, startCheck, refreshProof, check, tryCheckSync, problem, clearFailure, clearProofs, stop };
  }
  const entropySlot = createHlAgentSlot('entropy');
  const xyzSlot = createHlAgentSlot('xyz');
  const scalpSlot = createHlAgentSlot('entropy_scalp');
  const hlSlot = createHlAgentSlot('hl');
  liveStop.signal.addEventListener('abort', () => { entropySlot.stop(); xyzSlot.stop(); scalpSlot.stop(); hlSlot.stop(); clearInterval(agentRefreshTimer); }, { once: true });
  const retryAgent = () => { entropySlot.retry(); xyzSlot.retry(); scalpSlot.retry(); hlSlot.retry(); };
  /** 下单与对冲资格检查用：先用记住的结果（必要时后台补核），否则等在途的那次，再否则当场核对。 */
  const checkEntropy = entropySlot.check;
  /** 配对键是否含 Hyperliquid（Entropy / XYZ）腿。 */
  const pairUsesEntropy = (k: unknown) => {
    const p = typeof k === 'string' ? parsePairKey(k) : null;
    return p !== null && (isHyperliquidVenue(p.a.venue) || isHyperliquidVenue(p.b.venue));
  };
  const pairUsesVenue = (k: unknown, venue: LiveVenue) => {
    const p = typeof k === 'string' ? parsePairKey(k) : null;
    return p !== null && (p.a.venue === venue || p.b.venue === venue);
  };
  /** 现在是否会有主 Hyperliquid 下单：实盘开着且配对（含自适应套利）用到对应凭证，或对应持仓未平，或正在测速。 */
  function entropyOrdersExpected(keys?: LiveKeys): boolean {
    if (orderBencher?.activeVenue() === 'entropy') return true;
    if (!liveTrader) return false;
    const settings = liveTrader.settings();
    const fallbackXyz = !keys?.xyz;
    const usesMain = (k: unknown) => pairUsesVenue(k, 'entropy') || (fallbackXyz && pairUsesVenue(k, 'xyz'));
    return (settings.on && (settings.pairs.some(usesMain) || (arbConfig.enabled && arbConfig.pairs.some(usesMain))))
      || liveTrader.venueInUse('entropy');
  }
  function xyzOrdersExpected(keys?: LiveKeys): boolean {
    if (!liveTrader || !keys?.xyz) return false;
    const settings = liveTrader.settings();
    return (settings.on && (settings.pairs.some(k => pairUsesVenue(k, 'xyz')) || (arbConfig.enabled && arbConfig.pairs.some(k => pairUsesVenue(k, 'xyz')))))
      || liveTrader.venueInUse('xyz');
  }
  function agentRefreshTick(): void {
    if (traders || !running) return;
    const keys = liveKeys?.read().keys;
    if (keys?.entropy && (entropyOrdersExpected(keys) || (makerEngine?.config().mode === 'live' && makerEngine.config().on))) entropySlot.refreshProof(keys.entropy);
    if (keys?.xyz && (xyzOrdersExpected(keys) || (makerEngine?.config().mode === 'live' && makerEngine.config().on))) xyzSlot.refreshProof(keys.xyz);
    if (keys?.hl && makerEngine?.config().mode === 'live' && makerEngine.config().on) hlSlot.refreshProof(keys.hl);
    if (keys?.entropy_scalp && scalpTrader?.ordersExpected()) scalpSlot.refreshProof(keys.entropy_scalp);
  }
  const agentRefreshTimer = setInterval(agentRefreshTick, AGENT_TICK_MS);
  agentRefreshTimer.unref?.();
  function venueProblem(venue: LiveVenue): string | null {
    if (!isHyperliquidVenue(venue)) return signerProblem();
    if (venue === 'xyz' && liveKeys?.read().keys.xyz) return xyzSlot.problem();
    return entropySlot.problem();
  }
  function traderFor(venue: LiveVenue, keys: LiveKeys): VenueTrader {
    if (traders) return traders(venue, keys);
    const credVenue = keyVenueOf(venue, keys);
    const id = JSON.stringify(keys[credVenue]), hit = traderCache.get(venue);
    if (hit && hit.id === id) return hit.trader;
    let trader: VenueTrader;
    if (isHyperliquidVenue(venue)) {
      const hlKey = keys[credVenue] as EntropyKey;
      const slotCheck = credVenue === 'xyz' ? xyzSlot.check : checkEntropy;
      trader = createEntropyTrader({ key: hlKey, dex: hyperliquidDexOf(venue), nextNonce: () => nextHlNonce(hlKey.privateKey), fetchImpl, now, monoNow, execStream: entropyExecFor(), verifyAgent: slotCheck });
    } else {
      const lKey = keys[venue]!;
      const multiShards = lighterKeyAccountIndices(lKey).length > 1;
      trader = createLighterTrader({
        venue,
        key: lKey,
        fetchImpl,
        now,
        monoNow,
        signer: signerFor(venue, lKey),
        privateStream: privateStreamFor(venue, lKey),
        ...(multiShards ? {
          signerForAccount: idx => signerForShard(venue, lKey, idx)(),
          privateStreamForAccount: idx => privateStreamForShard(venue, lKey, idx),
        } : {}),
        onBindOrderAccount: (clientId, accountIndex) => bindLighterOrderShard(venue, clientId, accountIndex),
        resolveOrderAccount: clientId => resolveLighterOrderShard(venue, clientId),
        wsSendTx: useWsSendTx,
      });
    }
    traderCache.set(venue, { id, trader });
    return trader;
  }
  function scalpTraderFor(keys: LiveKeys): VenueTrader {
    if (traders) return traders('entropy', keys);
    const id = JSON.stringify(keys.entropy_scalp), hit = traderCache.get('entropy_scalp');
    if (hit && hit.id === id) return hit.trader;
    const trader = createEntropyTrader({
      key: keys.entropy_scalp!,
      dex: 'io',
      nextNonce: () => nextHlNonce(keys.entropy_scalp!.privateKey),
      fetchImpl,
      now,
      monoNow,
      execStream: scalpExecFor(),
      verifyAgent: scalpSlot.check,
    });
    traderCache.set('entropy_scalp', { id, trader });
    return trader;
  }
  let orderBencher: ReturnType<typeof createOrderBencher> | null = null;
  let scalpTrader: ScalpTrader | null = null;
  const liveTrader: LiveTrader | null = liveKeys ? createLiveTrader({
    store, keys: liveKeys, now, monoNow, log, trader: traderFor,
    venueProblem,
    verifyEntropy: (key, signal) => {
      const current = liveKeys.read().keys;
      if (current.xyz && sameAgent(current.xyz, key)) return xyzSlot.check(key, signal);
      return checkEntropy(key, signal);
    },
    verifyEntropySync: key => {
      const current = liveKeys.read().keys;
      if (current.xyz && sameAgent(current.xyz, key)) return xyzSlot.tryCheckSync(key);
      return entropySlot.tryCheckSync(key);
    },
    pairOf: key => pairsByKey.get(key),
    strategyProblem: (pair, position, time, dailyNetUsd) => {
      const fees = feesOf(pair), saved = position.strategy;
      if (saved?.arb) {
        if (settings.global.paused) return '已暂停';
        if (!arbConfig.enabled || !arbConfig.pairs.includes(pair.key)) return '自适应套利已关闭或已移除该配对';
        if (arbConfig.requireGrowthMode && [pair.a, pair.b].some(leg => isHyperliquidVenue(leg.venue) && leg.market.growthMode !== 'enabled')) {
          return '非 growthMode 合约（10× 手续费），已禁止新开或补仓';
        }
        const open = (liveTrader?.active() ?? []).filter(other => other.id !== position.id);
        if (!eligible(pair)) return '合约规格尚未确认';
        if (!fees) return '两腿手续费未知';
        if (legBusy(pair, open.map(other => other.symbol))) return '有一条腿已被别的实盘持仓占用';
        if (fees.aFeeBps !== saved.aFeeBps || fees.bFeeBps !== saved.bFeeBps) return '手续费已变化';
        if (position.l2NetExec?.mode === 'cross_zero_flip' && (arbConfig.profile === 'l2_band' || Boolean(saved.l2Band))) {
          const snap = arbSnapshotFor(pair, time, false, undefined, arbConfig.profile !== 'l2_band');
          if (snap.ready && snap.breakdown?.l2FlipBlocked) return '近期遥测处于惩罚态，禁用跨零反手';
        }
        return null;
      }
      const params = paramsOf(pair.key);
      if (saved?.settingsRevision !== undefined && saved.settingsRevision !== settings.revision) return '开仓策略设置已变化';
      const check = saved?.check, global = liveRiskGlobal(), regime = regimeOf(pair.kind, time);
      const open = (liveTrader?.active() ?? []).filter(other => other.id !== position.id);
      const guard = openBlocker({ t: time, regime }, params, global, {
        openPositions: open.length, openNotionalUsd: open.reduce((sum, other) => sum + strategyOf(other).notionalUsd, 0),
        dailyNetUsd, cooldownUntil: cooldown[pair.key] ?? 0, eligible: eligible(pair), legBusy: legBusy(pair, open.map(other => other.symbol)),
        feeUnknown: !fees, autoPending: autoPending(pair.key), fallbackBaseline: baselineOf(pair, time)?.fallback,
      });
      if (guard) return guard;
      if (!params.directions.includes(position.direction) || saved && (regime !== saved.entryRegime || params.notionalUsd < saved.notionalUsd)
        || check && (params.entryBps !== check.entryBps || params.exitBps !== check.exitBps || params.stopBps !== check.stopBps || global.slippageBps !== check.slippageBps
          || global.minNetBps !== check.minNetBps || fees?.aFeeBps !== saved.aFeeBps || fees.bFeeBps !== saved.bFeeBps)) return '开仓时段或策略参数已变化';
      return null;
    },
    quote: leg => {
      const stream = isLive(leg.venue) ? live.get(leg.venue)!.stream : undefined, time = now(), top = stream?.topAt(leg.market.id, time) ?? null;
      if (!top || top.bid <= 0 || top.ask <= 0) return null;
      const src = stream?.topSource?.(leg.market.id, top.at);
      const deliveryLagMs = stream?.topDeliveryLagMs?.(leg.market.id, top.at);
      const streamLagMs = stream?.recentSourceLagMs?.(time);
      return {
        bid: top.bid,
        ask: top.ask,
        at: top.at,
        changedAt: stream?.topChangedAt?.(leg.market.id, time) ?? top.at,
        bidSz: top.bidSz ?? null,
        askSz: top.askSz ?? null,
        ...(src !== undefined && src !== null && { src }),
        ...(deliveryLagMs !== undefined && deliveryLagMs !== null && { deliveryLagMs }),
        ...(streamLagMs !== undefined && streamLagMs !== null && { streamLagMs }),
      };
    },
    depth: leg => {
      if (!isLive(leg.venue)) return null;
      const stream = live.get(leg.venue)!.stream;
      if (!stream) return null;
      const snapshot = stream.depth(leg.market.id);
      if (snapshot) return snapshot;
      const err = stream.depthError(leg.market.id);
      return err && err !== '未订阅盘口' ? { pending: err } : null;
    },
    takerFeeBps: leg => legFeeBps(settings.global, leg.venue, leg.market.takerFeeBps) ?? 0,
    account: venue => { const read = accountReads.get(venue); return read && read.hash === (liveKeys.accountHash ? liveKeys.accountHash(venue) : accountHashOf(venue, liveKeys.read().keys)) && read.at !== null && read.snapshot ? { at: read.at, snapshot: read.snapshot } : null; },
    readAccount: (venue, signal, accounts) => {
      const acc = (venue === 'lighter' || venue === 'rh') ? accounts[venue] : undefined;
      const multi = Boolean(acc && lighterAccountIndicesOf(acc).length > 1);
      return fetchAccount(fetchImpl, signal, venue, accounts, multi ? { aggregateLighterShards: true, now } : undefined);
    },
    readPositions: (venue, signal, accounts) => {
      const acc = (venue === 'lighter' || venue === 'rh') ? accounts[venue] : undefined;
      const multi = Boolean(acc && lighterAccountIndicesOf(acc).length > 1);
      return fetchPositions(fetchImpl, signal, venue, accounts, multi ? { aggregateLighterShards: true, now } : undefined);
    },
    privateStreams: () => {
      const out: Partial<Record<'lighter' | 'rh', LighterPrivateStatus>> = {};
      for (const [venue, entry] of privateStreams) out[venue] = entry.stream.status();
      return out;
    },
    entropyExec: () => entropyExecStream?.status() ?? null,
    cooldownMs: (symbol, closeReason) => (isArbPair(symbol) || hasL2BandHeld(symbol)) && (closeReason === 'revert' || closeReason === 'rolling_unwind' || ((arbConfig.profile === 'l2_band' || hasL2BandHeld(symbol)) && closeReason === 'not_filled')) ? arbConfig.clipCooldownSec * 1_000 : storedOf(symbol).cooldownMinutes * 60_000,
    onFinished: (position, committedCooldown) => {
      cooldown = committedCooldown;
      invalidateArbPair(position.symbol);
      if (looping && isArbActiveKey(position.symbol)) arbWarmQueue.add(position.symbol);
      updateDepth();
      syncPrivateStreams();
      // 余额与持仓变了：下一轮循环马上重读账户，不等每分钟一次的轮询。
      scheduleImmediateAccountsRefresh();
    },
    signalFor: () => anySignal([liveStop.signal], REQUEST_TIMEOUT_MS),
    stopped: () => liveStop.signal.aborted,
    wake: delayMs => { const timer = setTimeout(() => { if (!liveStop.signal.aborted) liveTrader?.tick(); }, delayMs); timer.unref?.(); },
    recheck: (symbol, delayMs) => scheduleQuietRecheck(symbol, delayMs),
    onOrderSent: saveEntropyOrderSent,
    onEntropyFill: () => { nextEntropyCost = Math.min(nextEntropyCost, monoNow() + ENTROPY_COST_AFTER_FILL_MS); },
    openGate,
    externalBlock: (venue, symbol, opts) => {
      if (opts?.reduceOnly === false) {
        const block = openGate?.();
        if (block) return { reason: block.message, attention: false };
      }
      const guardianCheck = marginGuardian.canSendOrder(arbConfig, venue, { reduceOnly: opts?.reduceOnly });
      if (!guardianCheck.allowed && guardianCheck.reason) return { reason: guardianCheck.reason, attention: true };
      const normSym = normalizeRiskSymbol(symbol);
      for (const occ of makerEngine?.liveOccupancy() ?? []) {
        if (occ.venue === venue && normalizeRiskSymbol(occ.symbol) === normSym) {
          return { reason: `预测挂单实盘正在占用 ${VENUE_NAMES[venue]} ${normSym}（${occ.pairKey}）`, attention: false };
        }
      }
      for (const dmOcc of doubleMakerActiveOccupancies()) {
        if (dmOcc.venue === venue && normalizeRiskSymbol(dmOcc.symbol) === normSym) {
          return { reason: `双边被动挂单正在占用 ${VENUE_NAMES[venue]} ${normSym}（${dmOcc.pairKey}）`, attention: false };
        }
      }
      const benchTarget = venue === 'xyz' ? (liveKeys.read().keys.xyz ? null : 'entropy') : venue;
      return benchTarget ? (orderBencher?.liveBlock(benchTarget, symbol) ?? null) : null;
    },
    otherExpectedPosition: (venue, symbol) => expectedExternalLivePosition(venue, symbol),
    isRollingPair: symbol => (isArbPair(symbol) && ((arbConfig.inventoryMode ?? 'discrete') === 'rolling' || arbConfig.profile === 'l2_band')) || hasL2BandHeld(symbol),
    wantsShortVolBrake: symbol => (arbConfig.l2ShortVolMult ?? 3) > 0 && ((isArbPair(symbol) && arbConfig.profile === 'l2_band') || hasL2BandHeld(symbol)),
  }) : null;
  const marginGuardian = createMarginGuardian({
    now, store,
    maxAgeMs: ACCOUNT_STALE_MS,
    refreshTimeoutMs: REQUEST_TIMEOUT_MS,
    activeVenues: () => {
      const { accounts, problem } = accountSource();
      return problem ? [] : activeAccountVenues(accounts).filter((v): v is LiveVenue => v !== 'entropy_scalp' && isLive(v));
    },
    accounts: () => {
      const { accounts, problem } = accountSource();
      return problem ? {} : accounts;
    },
    readAccount: venue => {
      const read = accountReads.get(venue);
      const { accounts, problem } = accountSource();
      if (problem || !read || read.hash !== accountHashOf(venue, accounts)) return null;
      return { at: read.at, snapshot: read.snapshot, error: read.error };
    },
    refreshAccounts: async signal => {
      const epoch = ++accountsScheduleEpoch;
      await refreshAccountsCoordinated(() => anySignal([liveStop.signal, signal], REQUEST_TIMEOUT_MS), now(), signal);
      if (accountsScheduleEpoch === epoch) nextAccounts = monoNow() + ACCOUNT_POLL_MS;
    },
    recheckAccountBeforeUnwind: async (venue, signal) => {
      await refreshSingleAccount(venue, () => anySignal([liveStop.signal, signal], REQUEST_TIMEOUT_MS), signal);
    },
    isOnlyIsolatedMarket: (venue, symbol) => {
      const norm = normalizeRiskSymbol(symbol);
      const spec = live.get(venue)?.bySymbol.get(symbol) ?? live.get(venue)?.bySymbol.get(norm);
      return spec?.onlyIsolated === true;
    },
    readMarkPrice: (venue, symbol) => {
      const runtime = live.get(venue);
      const norm = normalizeRiskSymbol(symbol);
      const spec = runtime?.bySymbol.get(symbol) ?? runtime?.bySymbol.get(norm);
      if (!spec) return null;
      const t = now();
      const top = runtime?.stream?.topAt(spec.id, t) ?? null;
      if (top && top.bid > 0 && top.ask > 0) return { markPx: (top.bid + top.ask) / 2, at: top.at };
      return spec.mark !== null && spec.mark > 0 ? spec.mark : null;
    },
    openPositions: () => liveTrader?.active() ?? [],
    requestClosePosition: (positionId, reason, at) => {
      const closedLive = liveTrader?.signalClosePosition(positionId, reason, at) ?? false;
      return closedLive;
    },
    onAuditEvent: ev => {
      try { store.event(ev.at, 'live', ev.pairKey ?? null, ev.note); } catch (error) { log(`varlighter: 保证金守卫事件写入失败：${message(error)}`); }
      if ((ev.kind === 'triggered' || ev.kind === 'liq_triggered') && makerEngine?.config().mode === 'live') {
        const targetSym = ev.symbol ? normalizeRiskSymbol(ev.symbol) : null;
        for (const occ of makerEngine.liveOccupancy()) {
          if (occ.venue === ev.venue && occ.reason === 'open_position' && (!targetSym || normalizeRiskSymbol(occ.symbol) === targetSym)) {
            void makerEngine.closeLivePosition(occ.pairKey, 'margin_guardian');
          }
        }
      }
    },
    log,
  });
  marginGuardian.syncConfig(arbConfig);
  for (const position of liveTrader?.active() ?? []) { const sample = store.latest(position.symbol); if (sample) latest.set(position.symbol, sample); }
  orderBencher = createOrderBencher({
    store,
    openGate,
    keys: liveKeys ?? null,
    now,
    monoNow,
    log,
    fetchImpl,
    trader: traderFor,
    venueProblem,
    markets: venue => live.get(venue)?.markets ?? [],
    market: (venue, symbol) => live.get(venue)?.bySymbol.get(symbol),
    quote: (venue, symbol) => {
      const runtime = live.get(venue);
      const market = runtime?.bySymbol.get(symbol);
      const top = market ? runtime?.stream?.topAt(market.id, now()) ?? null : null;
      return top && top.bid > 0 && top.ask > 0 ? { bid: top.bid, ask: top.ask, at: top.at } : null;
    },
    hasActivePosition: (venue, symbol) => {
      const norm = normalizeRiskSymbol(symbol);
      if ((makerEngine?.liveOccupancy() ?? []).some(occ => occ.venue === venue && normalizeRiskSymbol(occ.symbol) === norm)) return true;
      if (doubleMakerActiveOccupancies().some(occ => occ.venue === venue && normalizeRiskSymbol(occ.symbol) === norm)) return true;
      return (liveTrader?.active() ?? []).some(position => {
        const matchLeg = (leg: { venue: LiveVenue; symbol: string; code?: string }) =>
          leg.venue === venue && (leg.code === symbol || leg.symbol === symbol || (isHyperliquidVenue(leg.venue) && leg.symbol === hyperliquidCoinOf(leg.venue, symbol)));
        return matchLeg(position.a) || matchLeg(position.b);
      });
    },
    privateWsSubscribed: venue => privateStreams.get(venue)?.stream.isSubscribed() ?? false,
    entropyWsReady: () => entropyExecStream?.isReady() ?? false,
    cachedAccountMode: () => {
      const read = accountReads.get('entropy');
      const time = now();
      return read && read.at !== null && time - read.at <= ACCOUNT_STALE_MS ? (read.snapshot?.accountMode ?? null) : null;
    },
    syncPrivateStreams,
    stopped: () => liveStop.signal.aborted,
    stopSignal: liveStop.signal,
  });
  const latestScalpFeeSnapshot = () => {
    const keys = liveKeys?.read().keys;
    const accounts = accountSource().accounts;
    const scalpAddr = keys?.entropy_scalp?.address ?? accounts.entropy_scalp?.address ?? null;
    if (scalpAddr) {
      try {
        const snap = store.latestEntropyFeeSnapshot(entropyAccountHashOf(scalpAddr));
        if (snap && snap.userCrossRate !== null) return snap;
      } catch { /* 忽略无效地址 */ }
    }
    // 仅当 entropy_scalp 显式配置了 Hyperliquid 子账户所属主账户（master）时，首轮同步前借用主账户档位与质押折扣，
    // 且将 referralDiscount 置 0（HL 推荐折扣不适用于子账户）；独立剥头皮钱包绝不跨账户借用主 Entropy 快照。
    const masterAddr = keys?.entropy_scalp?.master ?? null;
    if (masterAddr) {
      try {
        const snap = store.latestEntropyFeeSnapshot(entropyAccountHashOf(masterAddr));
        if (snap && snap.userCrossRate !== null) return { ...snap, referralDiscount: 0 };
      } catch { /* 忽略无效地址 */ }
    }
    return null;
  };
  const scalpFeeOf = (
    market: MarketSpec,
    snap = latestScalpFeeSnapshot(),
  ): { rate: ScalpFeeRate; source: 'snapshot' | 'catalog' | null } => {
    const breakdown = entropyTier3Fee(market.takerFeeBps, snap);
    if (breakdown) {
      return {
        rate: {
          grossFeeBps: breakdown.grossFeeBps,
          rebateRate: breakdown.rebateRate,
          rebateBps: breakdown.rebateBps,
          netFeeBps: breakdown.netFeeBps,
        },
        source: breakdown.source,
      };
    }
    const fallback = legFeeBps(settings.global, 'entropy', market.takerFeeBps) ?? 0;
    return {
      rate: { grossFeeBps: fallback, rebateRate: 0, rebateBps: 0, netFeeBps: fallback },
      source: null,
    };
  };
  scalpTrader = liveKeys ? createScalpTrader({
    stopped: () => liveStop.signal.aborted,
    openGate,
    store,
    keys: liveKeys,
    mainEntropyAddress: () => liveKeys.read().keys.entropy?.address ?? accountSource().accounts.entropy?.address ?? null,
    xyzAddress: () => liveKeys.read().keys.xyz?.address ?? accountSource().accounts.xyz?.address ?? null,
    now,
    monoNow,
    log,
    trader: scalpTraderFor,
    venueProblem: () => scalpSlot.problem(),
    candidateOf: scalpCandidateOf,
    leadQuoteAt: (binanceSymbol, at) => binanceScalpFeed.topAt(binanceSymbol, at),
    entropyQuoteAt: (leg, at) => {
      const stream = live.get('entropy')!.stream;
      const top = stream?.topAt(leg.market.id, at) ?? null;
      if (!top || !(top.bid > 0 && top.ask >= top.bid)) return null;
      const aliveAt = stream?.segmentAliveAt?.(at) ?? null;
      const streamAt = aliveAt !== null && aliveAt >= top.at ? aliveAt : top.at;
      return { bid: top.bid, ask: top.ask, at: top.at, streamAt };
    },
    takerFeeBps: leg => scalpFeeOf(leg.market).rate.netFeeBps,
    feeRate: leg => scalpFeeOf(leg.market).rate,
    account: () => {
      const read = accountReads.get('entropy_scalp');
      return read && read.hash === accountHashOf('entropy_scalp', liveKeys.read().keys) && read.at !== null && read.snapshot ? { at: read.at, snapshot: read.snapshot } : null;
    },
    readAccount: (signal, accounts) => fetchAccount(fetchImpl, signal, 'entropy_scalp', accounts),
    maxLeverage: () => liveTrader?.exec().maxLeverage ?? 1,
    entropyExec: () => scalpExecStream?.status() ?? null,
    signalFor: () => anySignal([liveStop.signal], REQUEST_TIMEOUT_MS),
    onOrderSent: saveEntropyOrderSent,
    onEntropyFill: () => { nextEntropyCost = Math.min(nextEntropyCost, monoNow() + ENTROPY_COST_AFTER_FILL_MS); },
    onOrderRecorded: (pairKey, order) => enqueueScalpOrder(pairKey, order),
    onFinished: trade => {
      enqueueScalpTrade(trade);
      updateDepth();
      syncStreams();
      scheduleImmediateAccountsRefresh();
    },
    onConfigChanged: () => {
      syncStreams();
      updateDepth();
      syncHyperliquidMarkets('entropy');
      scheduleImmediateAccountsRefresh();
    },
  }) : null;
  function saveEntropyOrderSent({ venue, address, cloid, positionId, purpose, leg, assumedFeeBps, at }: {
    venue: LiveVenue; address: string; cloid: string; positionId: string; purpose: string; leg: LegInfo; assumedFeeBps: number; at: number;
  }): void {
    store.saveEntropyOrderLink({
      cloid, accountHash: entropyAccountHashOf(address), positionId, purpose,
      coin: leg.market.coin ?? hyperliquidCoinOf(venue === 'xyz' ? 'xyz' : 'entropy', leg.symbol), assumedFeeBps,
      catalogFeeBps: leg.market.takerFeeBps, deployerFeeScale: leg.market.deployerFeeScale ?? null,
      growthMode: leg.market.growthMode ?? null, at,
    });
  }
  const initScalpSince = (
    stateKey: string, retentionDays: number, backfill: (cutoff: number) => void,
    errorTag: string, logError: (tag: string, error: unknown) => void,
  ): number | null => {
    let since: number | null = null;
    try {
      const saved = store.state<unknown>(stateKey);
      if (typeof saved === 'number' && Number.isFinite(saved) && saved > 0) {
        since = saved;
      } else {
        const initAt = now();
        store.setState(stateKey, initAt, initAt);
        since = initAt;
      }
      backfill(now() - retentionDays * 86_400_000);
    } catch (error) {
      logError(errorTag, error);
    }
    return since;
  };
  let scalpTelemetrySince: number | null = null;
  let scalpTradesSince: number | null = null;
  if (scalpTrader) {
    scalpTelemetrySince = initScalpSince(
      SCALP_TELEMETRY_SINCE_KEY,
      SCALP_TELEMETRY_RETENTION_DAYS,
      cutoff => {
        const seedRows = collectBackfillScalpOrders(scalpTrader.active(), scalpTrader.history(), scalpTrader.openMisses(), cutoff);
        if (seedRows.length) store.backfillScalpOrders(seedRows);
      },
      '剥头皮遥测初始化回填失败',
      logTelemetryError,
    );
    scalpTradesSince = initScalpSince(
      SCALP_TRADES_SINCE_KEY,
      SCALP_PROFIT_RETENTION_DAYS,
      cutoff => {
        const seedTrades = collectBackfillScalpTrades(scalpTrader.history(), cutoff);
        if (seedTrades.length) store.backfillScalpTrades(seedTrades);
      },
      '剥头皮平仓流水初始化回填失败',
      logProfitError,
    );
  }
  const nonRecordingDepthCount = new Map<LiveVenue, number>();
  let makerEngine: ReturnType<typeof createMakerEngine>;
  // 扩展场所（Hyperliquid 主盘永续 hl 与 HIP-3 para）目录与按需单 Hub 行情流运行时（#15 / #26）。
  const hlMainRuntime: {
    markets: MarketSpec<'hl'>[];
    bySymbol: Map<string, MarketSpec<'hl'>>;
    stream: HyperliquidStream | null;
    tickIds: Set<number>;
    nextCatalog: number;
    catalog: { at: number | null; ok: number | null; error: string | null; count: number };
  } = {
    markets: [],
    bySymbol: new Map(),
    stream: null,
    tickIds: new Set(),
    nextCatalog: 0,
    catalog: { at: null, ok: null, error: null, count: 0 },
  };
  const paraRuntime: {
    markets: MarketSpec<'para'>[];
    bySymbol: Map<string, MarketSpec<'para'>>;
    stream: HyperliquidStream | null;
    nextCatalog: number;
    catalog: { at: number | null; ok: number | null; error: string | null; count: number };
  } = {
    markets: [],
    bySymbol: new Map(),
    stream: null,
    nextCatalog: 0,
    catalog: { at: null, ok: null, error: null, count: 0 },
  };
  async function refreshHlMainCatalog(signal: AbortSignal): Promise<readonly MarketSpec<'hl'>[]> {
    hlMainRuntime.catalog.at = now();
    try {
      const list = await fetchHlMainMarkets(fetchImpl, signal);
      hlMainRuntime.markets = list;
      hlMainRuntime.bySymbol = new Map(list.map(m => [m.symbol, m]));
      hlMainRuntime.catalog.ok = now();
      hlMainRuntime.catalog.error = null;
      hlMainRuntime.catalog.count = list.length;
      makerEngine?.rebuildCandidates();
      return list;
    } catch (error) {
      hlMainRuntime.catalog.error = message(error);
      return hlMainRuntime.markets;
    }
  }
  async function refreshParaCatalog(signal: AbortSignal): Promise<readonly MarketSpec<'para'>[]> {
    paraRuntime.catalog.at = now();
    try {
      const list = await fetchParaMarkets(fetchImpl, signal);
      paraRuntime.markets = list;
      paraRuntime.bySymbol = new Map(list.map(m => [m.symbol, m]));
      paraRuntime.catalog.ok = now();
      paraRuntime.catalog.error = null;
      paraRuntime.catalog.count = list.length;
      return list;
    } catch (error) {
      paraRuntime.catalog.error = message(error);
      return paraRuntime.markets;
    }
  }

  // 策略 4B — 库存偏置双 Maker（Double-Maker）持久化与运行时协调器（#20）。
  const DOUBLE_MAKER_CONFIG_KEY = 'doubleMakerConfig';
  const DOUBLE_MAKER_STATE_KEY = 'doubleMakerState';
  let doubleMakerCfg: DoubleMakerConfig = (() => {
    try {
      const saved = store.state<Partial<DoubleMakerConfig>>(DOUBLE_MAKER_CONFIG_KEY);
      return saved ? parseDoubleMakerConfig(saved) : { ...DEFAULT_DOUBLE_MAKER_CONFIG };
    } catch {
      return { ...DEFAULT_DOUBLE_MAKER_CONFIG };
    }
  })();
  let doubleMakerPersisted: DoubleMakerPersistedState | null = (() => {
    try {
      const saved = store.state<DoubleMakerPersistedState>(DOUBLE_MAKER_STATE_KEY);
      return saved && typeof saved === 'object' && saved.pairs ? saved : null;
    } catch {
      return null;
    }
  })();
  let doubleMakerNextClientId: number = (() => {
    let next = DOUBLE_MAKER_CLIENT_ID_MIN;
    if (doubleMakerPersisted) {
      if (Number.isSafeInteger(doubleMakerPersisted.nextClientId) && doubleMakerPersisted.nextClientId > next) {
        next = doubleMakerPersisted.nextClientId;
      }
      for (const pSt of Object.values(doubleMakerPersisted.pairs)) {
        for (const ord of pSt.orders) {
          if (Number.isSafeInteger(ord.clientId) && ord.clientId >= next && ord.clientId < DOUBLE_MAKER_CLIENT_ID_MAX) {
            next = ord.clientId + 1;
          }
        }
      }
    }
    return next;
  })();
  const doubleMakerEngines = new Map<string, { id: string; engine: DoubleMakerEngine }>();
  const doubleMakerStepErrors = new Map<string, { error: string; since: number }>();
  const doubleMakerSnapAtLastSettle = new Map<string, { hlSnap: AccountSnapshot | null; ltSnap: AccountSnapshot | null }>();
  function parseDoubleMakerVenues(pairKeyStr: string): { hlVenue: 'entropy' | 'xyz'; lighterVenue: 'lighter' | 'rh' } | null {
    const parsed = parsePairKey(pairKeyStr);
    if (!parsed) return null;
    if ((parsed.a.venue === 'entropy' || parsed.a.venue === 'xyz') && (parsed.b.venue === 'lighter' || parsed.b.venue === 'rh')) {
      return { hlVenue: parsed.a.venue, lighterVenue: parsed.b.venue };
    }
    if ((parsed.b.venue === 'entropy' || parsed.b.venue === 'xyz') && (parsed.a.venue === 'lighter' || parsed.a.venue === 'rh')) {
      return { hlVenue: parsed.b.venue, lighterVenue: parsed.a.venue };
    }
    return null;
  }
  function saveMergedDoubleMakerPersisted(nextPairs: Record<string, DoubleMakerPersistedState['pairs'][string]>): void {
    const nextState: DoubleMakerPersistedState = {
      nextClientId: doubleMakerNextClientId,
      pairs: nextPairs,
    };
    doubleMakerPersisted = nextState;
    (store.saveLiveState ?? store.setState)(DOUBLE_MAKER_STATE_KEY, nextState, now());
  }
  function allocateDoubleMakerClientId(): number {
    const id = doubleMakerNextClientId;
    if (!Number.isSafeInteger(id) || id < DOUBLE_MAKER_CLIENT_ID_MIN || id > DOUBLE_MAKER_CLIENT_ID_MAX) {
      throw new Error('双边被动挂单 clientId 号段已耗尽，需人工核对重置');
    }
    doubleMakerNextClientId = id + 1;
    if (doubleMakerPersisted) {
      doubleMakerPersisted = { ...doubleMakerPersisted, nextClientId: doubleMakerNextClientId };
    }
    return id;
  }
  function doubleMakerPartitionedPersistenceFor(
    hlVenue: 'entropy' | 'xyz',
    lighterVenue: 'lighter' | 'rh',
  ) {
    const owns = (pk: string): boolean => {
      const v = parseDoubleMakerVenues(pk);
      return Boolean(v && v.hlVenue === hlVenue && v.lighterVenue === lighterVenue);
    };
    return {
      load: (): DoubleMakerPersistedState | null => {
        if (!doubleMakerPersisted) return null;
        const subset: Record<string, DoubleMakerPersistedState['pairs'][string]> = {};
        for (const [pk, st] of Object.entries(doubleMakerPersisted.pairs)) {
          if (owns(pk)) subset[pk] = st;
        }
        return { nextClientId: doubleMakerNextClientId, pairs: subset };
      },
      save: (subState: DoubleMakerPersistedState): void => {
        for (const pk of Object.keys(subState.pairs)) {
          if (!owns(pk)) {
            throw new Error(`双边被动挂单分区持久化越界：${pk} 不属于 ${hlVenue}|${lighterVenue}`);
          }
        }
        if (Number.isSafeInteger(subState.nextClientId) && subState.nextClientId > doubleMakerNextClientId) {
          doubleMakerNextClientId = subState.nextClientId;
        }
        const mergedPairs: Record<string, DoubleMakerPersistedState['pairs'][string]> = {};
        if (doubleMakerPersisted?.pairs) {
          for (const [pk, existing] of Object.entries(doubleMakerPersisted.pairs)) {
            if (!owns(pk)) mergedPairs[pk] = existing;
          }
        }
        for (const [pk, updated] of Object.entries(subState.pairs)) {
          mergedPairs[pk] = updated;
        }
        saveMergedDoubleMakerPersisted(mergedPairs);
      },
    };
  }
  function doubleMakerActiveOccupancies(): { pairKey: string; venue: LiveVenue; symbol: string }[] {
    const st = doubleMakerPersisted;
    if (!st?.pairs) return [];
    const out: { pairKey: string; venue: LiveVenue; symbol: string }[] = [];
    for (const [pk, pairSt] of Object.entries(st.pairs)) {
      const hasActiveOrder = pairSt.orders.some(o => o.status === 'sending' || o.status === 'resting' || o.status === 'canceling' || o.status === 'unknown');
      const hlAnchor = pairSt.closeAnchored ? (pairSt.closeAnchorHlBase ?? 0) : 0;
      const ltAnchor = pairSt.closeAnchored ? (pairSt.closeAnchorLtBase ?? 0) : 0;
      const hlNet = hlAnchor + pairSt.settledHlBase + pairSt.orders.filter(o => o.leg === 'hl').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
      const ltNet = ltAnchor + pairSt.settledLtBase + pairSt.orders.filter(o => o.leg === 'lighter').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
      if (pairSt.phase === 'idle' && !hasActiveOrder && Math.abs(hlNet) <= 1e-10 && Math.abs(ltNet) <= 1e-10) continue;
      const venues = parseDoubleMakerVenues(pk);
      if (venues) {
        out.push({ pairKey: pk, venue: venues.hlVenue, symbol: pairSt.symbol });
        out.push({ pairKey: pk, venue: venues.lighterVenue, symbol: pairSt.symbol });
      }
    }
    return out;
  }
  function expectedExternalLivePosition(venue: LiveVenue, symbol: string): number {
    let total = 0;
    const norm = normalizeRiskSymbol(symbol);
    if (makerEngine && makerEngine.config().mode === 'live') {
      const mv = makerEngine.view({ touch: false });
      for (const pos of mv.positions) {
        if (pos.mode !== 'live') continue;
        const slowV = pos.slowVenue ?? 'entropy';
        if (slowV === venue && (normalizeRiskSymbol(pos.entropySymbol) === norm || hyperliquidCoinOf(venue, pos.entropySymbol) === symbol)) {
          total += (pos.side === 'buy' ? 1 : -1) * pos.qty;
        }
        if (pos.hedgeVenue === venue && normalizeRiskSymbol(pos.symbol) === norm) {
          total += (pos.side === 'buy' ? -1 : 1) * (pos.hedgedQty ?? pos.qty);
        }
      }
    }
    if (doubleMakerPersisted?.pairs) {
      for (const [pk, pairSt] of Object.entries(doubleMakerPersisted.pairs)) {
        if (normalizeRiskSymbol(pairSt.symbol) !== norm) continue;
        const venues = parseDoubleMakerVenues(pk);
        if (!venues) continue;
        if (venues.hlVenue === venue) {
          const hlAnchor = pairSt.closeAnchored ? (pairSt.closeAnchorHlBase ?? 0) : 0;
          total += hlAnchor + pairSt.settledHlBase + pairSt.orders.filter(o => o.leg === 'hl').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
        }
        if (venues.lighterVenue === venue) {
          const ltAnchor = pairSt.closeAnchored ? (pairSt.closeAnchorLtBase ?? 0) : 0;
          total += ltAnchor + pairSt.settledLtBase + pairSt.orders.filter(o => o.leg === 'lighter').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
        }
      }
    }
    return total;
  }
  function doubleMakerEngineFor(hlVenue: 'entropy' | 'xyz', lighterVenue: 'lighter' | 'rh'): DoubleMakerEngine {
    const read = liveKeys?.read();
    if (!liveKeys || !read || read.problem) return reject('unavailable', read?.problem ?? '实盘凭据不可用', 503);
    const keys = read.keys;
    const hlCred = keyVenueOf(hlVenue, keys);
    if (!keys[hlCred]) return reject('invalid_keys', `${VENUE_NAMES[hlVenue]} 尚未录入实盘凭据`, 409);
    if (!keys[lighterVenue]) return reject('invalid_keys', `${VENUE_NAMES[lighterVenue]} 尚未录入实盘凭据`, 409);
    const cacheKey = `${hlVenue}|${lighterVenue}`;
    const id = JSON.stringify({ hl: keys[hlCred], lt: keys[lighterVenue], cfg: doubleMakerCfg });
    const hit = doubleMakerEngines.get(cacheKey);
    if (hit && hit.id === id) return hit.engine;
    const hlTrader = traderFor(hlVenue, keys);
    const ltTrader = traderFor(lighterVenue, keys) as LighterShardedTrader;
    const dm = createDoubleMakerEngine({
      config: doubleMakerCfg,
      hlTrader,
      lighterTrader: ltTrader,
      persistence: doubleMakerPartitionedPersistenceFor(hlVenue, lighterVenue),
      allocateClientId: allocateDoubleMakerClientId,
      now,
      signalFor: () => anySignal([liveStop.signal], REQUEST_TIMEOUT_MS),
      readFreshAccountAfterQuery: async (leg, order, sigFor) => {
        const { accounts, problem } = accountSource();
        if (problem) return null;
        if (leg === 'hl') {
          const addr = effectiveEntropyKey(hlVenue, keys)?.address;
          if (!addr) return null;
          const dex = hlVenue === 'xyz' ? 'xyz' : 'io';
          const coin = hyperliquidCoinOf(hlVenue, normalizeRiskSymbol(order.symbol));
          return readHyperliquidAbsentEvidence({ fetchImpl, user: addr, dex, coin, order, now, signalFor: sigFor });
        }
        const acc = accounts[lighterVenue];
        const multiShard = Boolean(acc && lighterAccountIndicesOf(acc).length > 1);
        return readLighterAbsentEvidence({ fetchImpl, venue: lighterVenue, accounts, multiShard, order, now, signalFor: sigFor });
      },
    });
    doubleMakerEngines.set(cacheKey, { id, engine: dm });
    return dm;
  }
  function doubleMakerView(): DoubleMakerView {
    return {
      now: now(),
      config: { ...doubleMakerCfg },
      state: doubleMakerPersisted ?? { nextClientId: DOUBLE_MAKER_CLIENT_ID_MIN, pairs: {} },
    };
  }
  function updateDoubleMakerConfig(patch: Partial<DoubleMakerConfig> | unknown, command?: DexCommandWrite): DoubleMakerConfig {
    if (!isObject(patch)) return reject('invalid_params', '双边被动挂单设置须为对象');
    const next = parseDoubleMakerConfig({ ...doubleMakerCfg, ...(patch as Partial<DoubleMakerConfig>) });
    writeDexChange(command, command?.requestId ?? 'double-maker/config', () => {
      (store.saveLiveState ?? store.setState)(DOUBLE_MAKER_CONFIG_KEY, next, now());
    }, next);
    doubleMakerCfg = next;
    for (const entry of doubleMakerEngines.values()) entry.engine.updateConfig(next);
    return { ...doubleMakerCfg };
  }
  /**
   * 按单个双边挂单配对实际使用的 (hlVenue, lighterVenue) 账户精确汇总净值、两腿新鲜度及跨执行器实仓与在途挂单：
   * - 净值仅计 hlVenue + lighterVenue 两套实际执行账户（默认 xyz 复用主 entropy 统一账户时绝不双倍计入，且绝不混入无关 var / rh / entropy_scalp）；
   * - 两腿均须 error === null 且 at <= time && time - at <= ACCOUNT_STALE_MS 方视为 fresh（L093，否则后台驱动以 equityUsd=0 阻断新开仓，仅放行对账与 reduceOnly）；
   * - 同步聚合账户快照实仓与本进程 makerEngine / liveTrader / scalpTrader / 其他 doubleMaker 实例的实时实仓及在簿挂单。
   */
  function buildDoubleMakerRiskContext(
    hlVenue: 'entropy' | 'xyz',
    lighterVenue: 'lighter' | 'rh',
    atMs: number,
  ): {
    fresh: boolean;
    hasReads: boolean;
    equityUsd: number;
    externalLivePositions: RiskExposureItem[];
    externalRestingOrders: RiskExposureItem[];
  } {
    const { accounts, problem } = accountSource();
    const configured = problem ? [] : activeAccountVenues(accounts);
    const configuredSet = new Set(configured);
    const xyzSeparate = Boolean(accounts.xyz && (!accounts.entropy || accounts.xyz.address.toLowerCase() !== accounts.entropy.address.toLowerCase()));
    const entHash = configuredSet.has('entropy') ? accountHashOf('entropy', accounts) : null;
    const xyzHash = configuredSet.has('xyz') ? accountHashOf('xyz', accounts) : null;
    const rawEntRead = entHash ? accountReads.get('entropy') : undefined;
    const rawXyzRead = xyzHash ? accountReads.get('xyz') : undefined;
    const entRead = rawEntRead && rawEntRead.hash === entHash ? rawEntRead : undefined;
    const xyzRead = rawXyzRead && rawXyzRead.hash === xyzHash ? rawXyzRead : undefined;
    // [#54 P1-1]：必须严格要求当前 hlVenue 自身已完成新鲜 clearinghouseState 快照读取，严禁用 entropy/io 快照顶替未首读的 xyz 快照！
    const hlRead = hlVenue === 'xyz' ? xyzRead : entRead;
    const ltHash = configuredSet.has(lighterVenue) ? accountHashOf(lighterVenue, accounts) : null;
    const rawLtRead = ltHash ? accountReads.get(lighterVenue) : undefined;
    const ltRead = rawLtRead && rawLtRead.hash === ltHash ? rawLtRead : undefined;
    const hasReads = Boolean(hlRead || ltRead || accountReads.size > 0);
    const isFresh = (r: typeof hlRead) =>
      Boolean(r && r.error === null && r.snapshot !== null && r.at !== null && r.at <= atMs && atMs - r.at <= ACCOUNT_STALE_MS);

    // 仅在同地址且已确认为 unifiedAccount 统一保证金账户时，才将 entropy 与 xyz 划入同一保证金池并对双向已配置槽位对称校验新鲜度（separate 模式严格隔离分子与分母）。
    const unifiedMode = !xyzSeparate && (
      hlRead?.snapshot?.accountMode === 'unifiedAccount'
      || entRead?.snapshot?.accountMode === 'unifiedAccount'
      || xyzRead?.snapshot?.accountMode === 'unifiedAccount'
    );
    const siblingVenue: 'entropy' | 'xyz' = hlVenue === 'xyz' ? 'entropy' : 'xyz';
    const siblingRead = siblingVenue === 'xyz' ? xyzRead : entRead;
    const sharedSiblingStaleOrFailed = unifiedMode && configuredSet.has(siblingVenue) && !isFresh(siblingRead);
    const fresh = isFresh(hlRead) && !sharedSiblingStaleOrFailed && isFresh(ltRead);
    const hlEquity = hlRead?.snapshot ? (hlRead.snapshot.equity ?? hlRead.snapshot.collateral) : 0;
    const ltEquity = ltRead?.snapshot ? (ltRead.snapshot.equity ?? ltRead.snapshot.collateral) : 0;
    const equityUsd = hlEquity + ltEquity;

    const hlSharedVenues = new Set<'entropy' | 'xyz'>([hlVenue]);
    if (unifiedMode) {
      hlSharedVenues.add('entropy');
      hlSharedVenues.add('xyz');
    }
    const hlTargetAddr = (hlVenue === 'xyz' ? (accounts.xyz?.address ?? accounts.entropy?.address) : accounts.entropy?.address)?.toLowerCase() ?? null;
    const scalpAddr = accounts.entropy_scalp?.address?.toLowerCase() ?? null;
    const entAddrLower = accounts.entropy?.address?.toLowerCase() ?? null;
    const scalpSameWallet = Boolean(
      scalpAddr && (
        (hlSharedVenues.has('entropy') && entAddrLower === scalpAddr)
        || (unifiedMode && hlTargetAddr === scalpAddr)
      ),
    );

    // 按 (venueSlot, symbol) 去重取最大实仓名义额（覆盖账户轮询快照与同秒级跨执行器实时持仓）。
    const posBySlotSym = new Map<string, { venue: string; symbol: string; notionalUsd: number }>();
    const notePos = (venue: string, symbol: string, usd: number) => {
      if (!(Number.isFinite(usd) && Math.abs(usd) > 1e-9)) return;
      const absUsd = Math.abs(usd);
      const norm = normalizeRiskSymbol(symbol);
      const key = `${venue}:${norm}`;
      const cur = posBySlotSym.get(key);
      if (!cur || absUsd > cur.notionalUsd) {
        posBySlotSym.set(key, { venue, symbol: norm, notionalUsd: absUsd });
      }
    };

    for (const v of hlSharedVenues) {
      const h = configuredSet.has(v) ? accountHashOf(v, accounts) : null;
      const r = h ? accountReads.get(v) : undefined;
      if (r && r.hash === h && r.snapshot) {
        for (const p of r.snapshot.positions) {
          notePos(v, p.symbol, Math.abs(p.valueUsd) || Math.abs(p.size * (p.entryPrice ?? 0)));
        }
      }
    }
    if (ltRead?.snapshot) {
      for (const p of ltRead.snapshot.positions) {
        notePos(lighterVenue, p.symbol, Math.abs(p.valueUsd) || Math.abs(p.size * (p.entryPrice ?? 0)));
      }
    }

    const restingOrders: RiskExposureItem[] = [];
    const seenRestingIds = new Set<string>();
    const pushResting = (item: RiskExposureItem) => {
      const dedupKey = item.orderKey
        ?? (item.clientId !== undefined ? `${item.venue ?? ''}:${item.clientId}` : null);
      if (dedupKey !== null) {
        if (seenRestingIds.has(dedupKey)) return;
        seenRestingIds.add(dedupKey);
      }
      restingOrders.push(item);
    };
    if (makerEngine && makerEngine.config().mode === 'live') {
      const mv = makerEngine.view({ touch: false });
      for (const pos of mv.positions) {
        if (pos.mode !== 'live') continue;
        const slowV = pos.slowVenue ?? 'entropy';
        const sharesMakerSlow = ((slowV === 'entropy' || slowV === 'xyz') && hlSharedVenues.has(slowV))
          || (slowV === 'hl' && unifiedMode);
        if (sharesMakerSlow) {
          notePos(slowV, pos.entropySymbol, pos.qty * pos.entryPriceE);
        }
        if (pos.hedgeVenue === lighterVenue) {
          notePos(lighterVenue, pos.symbol, (pos.hedgedQty ?? pos.qty) * pos.entryPriceL);
        }
      }
      for (const ord of mv.activeOrders) {
        const parsedMaker = parseMakerPairKey(ord.pairKey);
        const parsed = parsedMaker ? null : parsePairKey(ord.pairKey);
        const slowV = parsedMaker
          ? parsedMaker.slowVenue
          : (parsed?.a.venue === 'entropy' || parsed?.a.venue === 'xyz'
              ? parsed.a.venue
              : parsed?.b.venue === 'entropy' || parsed?.b.venue === 'xyz'
                ? parsed.b.venue
                : null);
        const sharesOrderSlow = Boolean(
          slowV && (
            ((slowV === 'entropy' || slowV === 'xyz') && hlSharedVenues.has(slowV))
            || (slowV === 'hl' && unifiedMode)
          ),
        );
        if (slowV && sharesOrderSlow) {
          const rem = Math.max(0, ord.qty - (ord.filledQty ?? 0));
          if (rem > 0 && ord.quotePrice > 0) {
            pushResting({
              venue: slowV,
              symbol: ord.symbol,
              notionalUsd: rem * ord.quotePrice,
              reduceOnly: ord.role === 'close',
              orderKey: `maker:${slowV}:${ord.cloid ?? ord.id}`,
            });
          }
        }
      }
    }

    for (const lp of liveTrader?.active() ?? []) {
      for (const leg of [lp.a, lp.b]) {
        const matchesHl = (leg.venue === 'entropy' || leg.venue === 'xyz') && hlSharedVenues.has(leg.venue);
        const matchesLt = leg.venue === lighterVenue;
        const remQty = Math.max(0, leg.qty - leg.exitQty);
        const avgEntry = leg.qty > 0 ? leg.entryQuote / leg.qty : 0;
        if ((matchesHl || matchesLt) && remQty > 0 && avgEntry > 0) {
          notePos(leg.venue, leg.symbol, remQty * avgEntry);
        }
      }
      for (const pend of [lp.pending, lp.pendingB]) {
        if (!pend) continue;
        const leg = pend.leg === 'a' ? lp.a : lp.b;
        const matchesHl = (leg.venue === 'entropy' || leg.venue === 'xyz') && hlSharedVenues.has(leg.venue);
        const matchesLt = leg.venue === lighterVenue;
        if ((matchesHl || matchesLt) && pend.qty > 0 && pend.limit > 0) {
          pushResting({
            venue: leg.venue,
            symbol: leg.symbol,
            notionalUsd: pend.qty * pend.limit,
            reduceOnly: pend.reduceOnly,
            clientId: pend.clientId,
          });
        }
      }
    }

    if (scalpSameWallet) {
      for (const sp of scalpTrader?.active() ?? []) {
        const remQty = Math.max(0, sp.qty - sp.exitQty);
        const avgEntry = sp.qty > 0 ? sp.entryQuote / sp.qty : 0;
        if (remQty > 0 && avgEntry > 0) notePos('entropy', sp.symbol, remQty * avgEntry);
      }
    }

    // 纳入不同 (hlVenue, lighterVenue) double-maker 实例中真正共享同一保证金池的其他配对实仓与挂单（同实例内由分区 double-maker 自行汇总，按 (venue, clientId) 去重严防双计）。
    if (doubleMakerPersisted?.pairs) {
      for (const [otherKey, otherSt] of Object.entries(doubleMakerPersisted.pairs)) {
        const ov = parseDoubleMakerVenues(otherKey);
        if (!ov) continue;
        const sameEngineInstance = ov.hlVenue === hlVenue && ov.lighterVenue === lighterVenue;
        if (sameEngineInstance) continue;
        const sharesHl = hlSharedVenues.has(ov.hlVenue);
        const sharesLt = ov.lighterVenue === lighterVenue;
        if (!sharesHl && !sharesLt) continue;
        if (sharesHl) {
          const hlAnchor = otherSt.closeAnchored ? (otherSt.closeAnchorHlBase ?? 0) : 0;
          const hlInFlight = otherSt.orders.filter(o => o.leg === 'hl').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
          const hlAbs = Math.abs(hlAnchor + (otherSt.settledHlBase ?? 0) + hlInFlight);
          const hlPx = otherSt.lastHlMidPx ?? 0;
          if (hlAbs > 1e-9 && hlPx > 0) notePos(ov.hlVenue, otherSt.symbol, hlAbs * hlPx);
        }
        if (sharesLt) {
          const ltAnchor = otherSt.closeAnchored ? (otherSt.closeAnchorLtBase ?? 0) : 0;
          const ltInFlight = otherSt.orders.filter(o => o.leg === 'lighter').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
          const ltAbs = Math.abs(ltAnchor + (otherSt.settledLtBase ?? 0) + ltInFlight);
          const ltPx = otherSt.lastLtMidPx ?? 0;
          if (ltAbs > 1e-9 && ltPx > 0) notePos(ov.lighterVenue, otherSt.symbol, ltAbs * ltPx);
        }
        for (const ord of otherSt.orders) {
          if (ord.status !== 'sending' && ord.status !== 'resting' && ord.status !== 'canceling' && ord.status !== 'unknown') continue;
          const matchOrd = (ord.leg === 'hl' && sharesHl) || (ord.leg === 'lighter' && sharesLt);
          const rem = Math.max(0, ord.qty - ord.filledQty);
          if (matchOrd && rem > 0 && ord.limit > 0) {
            pushResting({
              venue: ord.venue,
              symbol: ord.symbol,
              notionalUsd: rem * ord.limit,
              reduceOnly: ord.reduceOnly,
              clientId: ord.clientId,
            });
          }
        }
      }
    }

    return {
      fresh,
      hasReads,
      equityUsd,
      externalLivePositions: [...posBySlotSym.values()],
      externalRestingOrders: restingOrders,
    };
  }

  function doubleMakerInFlight(pairKey: string): boolean {
    const st = doubleMakerPersisted?.pairs[pairKey];
    return Boolean(st && (st.orders.length > 0 || st.phase !== 'idle'));
  }
  async function stepDoubleMakerPair(pair: DoubleMakerPairSpec, ctx: DoubleMakerStepContext) {
    const parsedVenues = parseDoubleMakerVenues(pair.pairKey);
    if (!parsedVenues) {
      return reject('invalid_params', '无效的双边被动挂单配对键 pairKey', 400);
    }
    if (
      (pair.hlVenue !== undefined && pair.hlVenue !== parsedVenues.hlVenue)
      || (pair.lighterVenue !== undefined && pair.lighterVenue !== parsedVenues.lighterVenue)
    ) {
      return reject('invalid_params', 'pairKey 场所前缀与 hlVenue / lighterVenue 不一致', 400);
    }
    const hlVenue = parsedVenues.hlVenue;
    const lighterVenue = parsedVenues.lighterVenue;
    const ratio = pair.ratio ?? 1;
    const unitProblem = pairUnitProblem(
      { venue: hlVenue, symbol: pair.hlMarket.symbol, coin: pair.hlMarket.coin },
      { venue: lighterVenue, symbol: pair.lighterMarket.symbol, coin: pair.lighterMarket.coin },
      ratio,
    );
    if (unitProblem) return reject('invalid_params', unitProblem, 400);
    const norm = normalizeRiskSymbol(pair.symbol);
    const isCloseOnly = Boolean(pair.closeOnly);
    if (isCloseOnly && (pair.existingHlPositionSize !== undefined) !== (pair.existingLighterPositionSize !== undefined)) {
      return reject('invalid_params', 'closeOnly 显式指定待平持仓时须同时提供双腿数量', 400);
    }
    // 开仓被拦截时，已有委托仍须继续撤单、核对和减险。
    const inFlight = doubleMakerInFlight(pair.pairKey);
    let haltOpens = ctx.haltOpens === true;
    const lossBlock = isCloseOnly ? null : openGate?.() ?? null;
    if (lossBlock) {
      if (!inFlight) return reject(lossBlock.code, lossBlock.message, 409);
      haltOpens = true;
    }
    for (const v of [hlVenue, lighterVenue] as const) {
      const g = marginGuardian.canSendOrder(arbConfig, v, { reduceOnly: isCloseOnly || haltOpens });
      if (!g.allowed) {
        if (!inFlight) return reject('blocked', g.reason ?? '保证金守卫已拦截新开挂单', 409);
        haltOpens = true;
      }
      const benchTarget = v === 'xyz' ? (liveKeys?.read().keys.xyz ? null : 'entropy') : v;
      const bBlock = benchTarget ? orderBencher?.liveBlock(benchTarget, v === hlVenue ? pair.hlMarket.symbol : pair.lighterMarket.symbol) : null;
      if (bBlock) return reject('busy', bBlock.reason, 409);
      if ((makerEngine?.liveOccupancy() ?? []).some(occ => occ.venue === v && normalizeRiskSymbol(occ.symbol) === norm)) {
        return reject('busy', `预测挂单实盘正在占用 ${VENUE_NAMES[v]} ${norm}`, 409);
      }
      if ((liveTrader?.active() ?? []).some(pos => (pos.a.venue === v && normalizeRiskSymbol(pos.a.symbol) === norm) || (pos.b.venue === v && normalizeRiskSymbol(pos.b.symbol) === norm))) {
        return reject('busy', `双腿实盘正在占用 ${VENUE_NAMES[v]} ${norm}`, 409);
      }
    }
    if ((scalpTrader?.active() ?? []).some(sp => normalizeRiskSymbol(sp.symbol) === norm)) {
      return reject('busy', `剥头皮实盘正在占用 Entropy ${norm}`, 409);
    }
    const stepNow = now();
    if (!isCloseOnly && !haltOpens) {
      const pairKind: AssetKind = pairsByKey.get(pair.pairKey)?.kind ?? 'equity';
      const maxLev = Math.max(liveTrader?.exec().maxLeverage ?? 1, ctx.equityUsd > 0 ? (doubleMakerCfg.clipNotionalUsd / ctx.equityUsd) : 1);
      for (const spec of [pair.hlMarket, pair.lighterMarket]) {
        if (spec.onlyIsolated) {
          const iso = checkOffHoursIsolatedLeverage({
            onlyIsolated: true,
            kind: pairKind,
            ts: stepNow,
            leverage: maxLev,
            reduceOnly: false,
          });
          if (!iso.allowed) {
            if (!inFlight) return reject('blocked', `${spec.symbol}：${iso.reason ?? '休市逐仓杠杆超限'}`, 409);
            haltOpens = true;
          }
        }
      }
    }
    const dm = doubleMakerEngineFor(hlVenue, lighterVenue);
    const hadXyzBeforeStep = xyzConfigured();
    if (hlVenue === 'xyz') doubleMakerTouchedXyz = true;
    const prevDmState = dm.pairState(pair.pairKey);
    const prevSettleAt = prevDmState?.lastSettleAt ?? 0;
    let effectivePair: DoubleMakerPairSpec = {
      ...pair,
      hlVenue,
      lighterVenue,
    };
    // [P0-B]：非 closeOnly 自建仓严禁注入账户快照；closeOnly 首次接管且尚未锚定时，仅当双腿快照均新鲜、hash 匹配、无报错且晚于本地最近成交时才成对注入快照（否则优先平本地已知 settled* 实仓，严禁单腿/旧快照冲销自建仓）。
    if (isCloseOnly && !prevDmState?.closeAnchored) {
      const { accounts, problem } = accountSource();
      const configured = problem ? [] : activeAccountVenues(accounts);
      const configuredSet = new Set(configured);
      const hlHash = configuredSet.has(hlVenue) ? accountHashOf(hlVenue, accounts) : null;
      const ltHash = configuredSet.has(lighterVenue) ? accountHashOf(lighterVenue, accounts) : null;
      const rawHlRead = hlHash ? accountReads.get(hlVenue) : undefined;
      const hlRead = rawHlRead && rawHlRead.hash === hlHash ? rawHlRead : undefined;
      const rawLtRead = ltHash ? accountReads.get(lighterVenue) : undefined;
      const ltRead = rawLtRead && rawLtRead.hash === ltHash ? rawLtRead : undefined;
      const isReadFresh = (r: typeof hlRead) =>
        Boolean(r && r.error === null && r.snapshot !== null && r.at !== null && r.at <= stepNow && stepNow - r.at <= ACCOUNT_STALE_MS);
      const snapAtSettle = doubleMakerSnapAtLastSettle.get(pair.pairKey);
      const hlPostSettle = isReadFresh(hlRead)
        && hlRead!.at! >= prevSettleAt
        && (!snapAtSettle || hlRead!.snapshot !== snapAtSettle.hlSnap);
      const ltPostSettle = isReadFresh(ltRead)
        && ltRead!.at! >= prevSettleAt
        && (!snapAtSettle || ltRead!.snapshot !== snapAtSettle.ltSnap);
      const canInjectDualSnapshots = hlPostSettle && ltPostSettle;

      const buildFreshShardMap = (): Record<number, number> | undefined => {
        const shardMap = ltRead?.snapshot?.lighterShardPositions;
        if (!shardMap) return undefined;
        const byShard: Record<number, number> = {};
        for (const [accStr, positions] of Object.entries(shardMap)) {
          const accIdx = Number(accStr);
          if (!Number.isSafeInteger(accIdx)) continue;
          const totalSigned = positions.filter(p => normalizeRiskSymbol(p.symbol) === norm).reduce((s, p) => s + p.size, 0);
          if (Math.abs(totalSigned) > 1e-12) byShard[accIdx] = totalSigned;
        }
        return byShard;
      };

      const callerProvidedBoth = pair.existingHlPositionSize !== undefined && pair.existingLighterPositionSize !== undefined;
      if (callerProvidedBoth) {
        const freshByShard = !pair.existingLighterShardPositions && canInjectDualSnapshots ? buildFreshShardMap() : undefined;
        effectivePair = {
          ...effectivePair,
          ...(freshByShard !== undefined ? { existingLighterShardPositions: freshByShard } : {}),
        };
      } else if (canInjectDualSnapshots) {
        const hlSnap = hlRead!.snapshot!;
        const ltSnap = ltRead!.snapshot!;
        const hlCoin = pair.hlMarket.coin ?? hyperliquidCoinOf(hlVenue, norm);
        const nextExistingHl = hlSnap.positions
          .filter(p => p.symbol === hlCoin || normalizeRiskSymbol(p.symbol) === norm)
          .reduce((s, p) => s + p.size, 0);
        const nextExistingLt = ltSnap.positions
          .filter(p => normalizeRiskSymbol(p.symbol) === norm)
          .reduce((s, p) => s + p.size, 0);
        const freshByShard = pair.existingLighterShardPositions ?? buildFreshShardMap();
        effectivePair = {
          ...effectivePair,
          existingHlPositionSize: nextExistingHl,
          existingLighterPositionSize: nextExistingLt,
          ...(freshByShard !== undefined ? { existingLighterShardPositions: freshByShard } : {}),
        };
      } else {
        const localHlInFlight = (prevDmState?.orders ?? [])
          .filter(o => o.leg === 'hl' && o.filledQty > 0)
          .reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
        const localLtInFlight = (prevDmState?.orders ?? [])
          .filter(o => o.leg === 'lighter' && o.filledQty > 0)
          .reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
        const hasLocalPositionOrOrders = Boolean(
          prevDmState && (
            prevDmState.orders.length > 0
            || Math.abs((prevDmState.settledHlBase ?? 0) + localHlInFlight) > 1e-12
            || Math.abs((prevDmState.settledLtBase ?? 0) + localLtInFlight) > 1e-12
          ),
        );
        if (!hasLocalPositionOrOrders) {
          if (!hadXyzBeforeStep && xyzConfigured()) scheduleImmediateAccountsRefresh();
          const idleNoLatch: DoubleMakerPairRuntimeState = prevDmState ?? {
            pairKey: pair.pairKey,
            symbol: pair.symbol,
            phase: 'idle',
            unhedgedSinceAt: null,
            lastSkewBps: 0,
            iocAttempts: 0,
            reduceLocalRejects: 0,
            attentionReason: null,
            lastRiskBlock: null,
            completedCycles: 0,
            settledHlBase: 0,
            settledLtBase: 0,
            hlVenue,
            lighterVenue,
            orders: [],
          };
          return idleNoLatch;
        }
      }
    }
    const riskCtx = buildDoubleMakerRiskContext(hlVenue, lighterVenue, stepNow);
    const resolvedEquityUsd = riskCtx.hasReads
      ? (riskCtx.fresh ? (ctx.equityUsd > 0 ? Math.min(ctx.equityUsd, riskCtx.equityUsd) : riskCtx.equityUsd) : 0)
      : ctx.equityUsd;
    const effectiveCtx: DoubleMakerStepContext = {
      ...ctx,
      haltOpens,
      equityUsd: resolvedEquityUsd,
      externalLivePositions: ctx.externalLivePositions !== undefined
        ? [...ctx.externalLivePositions, ...riskCtx.externalLivePositions]
        : riskCtx.externalLivePositions,
      externalRestingOrders: ctx.externalRestingOrders !== undefined
        ? [...ctx.externalRestingOrders, ...riskCtx.externalRestingOrders]
        : riskCtx.externalRestingOrders,
    };
    const res = await dm.stepPair(effectivePair, effectiveCtx);
    if ((res.lastSettleAt ?? 0) > prevSettleAt) {
      doubleMakerSnapAtLastSettle.set(pair.pairKey, {
        hlSnap: accountReads.get(hlVenue)?.snapshot ?? null,
        ltSnap: accountReads.get(lighterVenue)?.snapshot ?? null,
      });
    }
    if (!hadXyzBeforeStep && xyzConfigured()) scheduleImmediateAccountsRefresh();
    syncPrivateStreams();
    return res;
  }
  /** 停用只禁止新开仓：有委托或未结清的配对继续撤单、核对和减险。 */
  const doubleMakerDueKeys = () => Object.keys(doubleMakerPersisted?.pairs ?? {}).filter(pk => doubleMakerCfg.enabled || doubleMakerInFlight(pk));
  function noteDoubleMakerStep(pairKey: string, error: string | null): void {
    if (error === null) { doubleMakerStepErrors.delete(pairKey); return; }
    const prev = doubleMakerStepErrors.get(pairKey);
    if (prev?.error !== error) log(`varlighter: 双边挂单 ${pairKey} 推进失败：${error}`);
    doubleMakerStepErrors.set(pairKey, { error, since: prev?.since ?? now() });
  }
  function doubleMakerLiveAlerts(): { key: string; text: string }[] {
    const stuck = [...doubleMakerStepErrors]
      .filter(([pk, item]) => doubleMakerInFlight(pk) && now() - item.since >= 60_000)
      .map(([pk, item]) => ({ key: `dm:stuck:${item.since}:${pk}`, text: `【双边挂单无法推进】${pk} 仍有委托或敞口，但已超过 1 分钟无法核对或撤单：${item.error}` }));
    return [...stuck, ...doubleMakerAlerts(doubleMakerPersisted, now())];
  }
  function resolveDoubleMakerLoopFees(
    hlVenue: 'entropy' | 'xyz',
    hlMarket: MarketSpec,
    lighterVenue: 'lighter' | 'rh',
    lighterMarket: MarketSpec,
  ): { hlMakerFeeBps: number; lighterMakerFeeBps: number } {
    const rebateRate = hlVenue === 'entropy' ? ENTROPY_T3_REBATE_RATE : 0;
    const read = liveKeys?.read();
    const accounts = accountSource().accounts;
    const mainAddr = (!read?.problem ? read?.keys.entropy?.address : null) ?? accounts.entropy?.address ?? null;
    const hlAddr = (!read?.problem && read ? effectiveEntropyKey(hlVenue, read.keys)?.address : null)
      ?? (hlVenue === 'xyz' ? accounts.xyz?.address : null)
      ?? mainAddr;
    const sameWallet = hlVenue === 'entropy' || Boolean(mainAddr && hlAddr && mainAddr.toLowerCase() === hlAddr.toLowerCase());
    let snap = null;
    if (sameWallet && mainAddr) {
      try {
        snap = store.latestEntropyFeeSnapshot(entropyAccountHashOf(mainAddr));
      } catch {
        snap = null;
      }
    }
    const hlBreakdown = entropyTier3MakerFee(hlMarket.takerFeeBps, snap, rebateRate);
    const hlFallbackTaker = legFeeBps(settings.global, hlVenue, hlMarket.takerFeeBps) ?? hlMarket.takerFeeBps ?? 0;
    const hlMakerFeeBps = hlBreakdown ? hlBreakdown.netFeeBps : hlFallbackTaker * (1.5 / 4.5);

    const ltHash = accounts[lighterVenue] ? accountHashOf(lighterVenue, accounts) : null;
    const ltRead = ltHash ? accountReads.get(lighterVenue) : undefined;
    const tierRead = lighterTierReads.get(lighterVenue);
    const validTier = tierRead && ltHash && tierRead.hash === ltHash ? tierRead.tier : null;
    const tier = (ltRead && ltRead.hash === ltHash ? ltRead.snapshot?.lighterTier : null) ?? validTier ?? null;
    const rawLtMakerFee = 'makerFeeBps' in lighterMarket
      ? (lighterMarket as { makerFeeBps?: unknown }).makerFeeBps
      : undefined;
    const lighterMakerFeeBps = tier && Number.isFinite(tier.makerFeeBps)
      ? tier.makerFeeBps
      : (typeof rawLtMakerFee === 'number' && Number.isFinite(rawLtMakerFee) ? rawLtMakerFee : 0);
    return { hlMakerFeeBps, lighterMakerFeeBps };
  }

  async function advanceDoubleMakers(stopped: () => boolean = () => false): Promise<void> {
    for (const pk of doubleMakerDueKeys()) {
      if (stopped()) break;
      const pairInfo = pairsByKey.get(pk);
      const venues = parseDoubleMakerVenues(pk);
      if (!pairInfo || !venues) {
        noteDoubleMakerStep(pk, '配对不在当前行情目录');
        continue;
      }
      const riskCtx = buildDoubleMakerRiskContext(venues.hlVenue, venues.lighterVenue, now());
      const hasInFlight = doubleMakerInFlight(pk);
      // L093：双腿任一账户未读取、报错或超过 ACCOUNT_STALE_MS 时，无在途委托直接跳过开仓；有在途委托传 equityUsd=0 仅推进对账与 reduceOnly 配平。
      if (!riskCtx.fresh && !hasInFlight) continue;
      if (riskCtx.fresh && !(riskCtx.equityUsd > 0) && !hasInFlight) continue;
      const hlLeg = pairInfo.a.venue === venues.hlVenue ? pairInfo.a : pairInfo.b;
      const ltLeg = pairInfo.a.venue === venues.lighterVenue ? pairInfo.a : pairInfo.b;
      const hlDepth = live.get(venues.hlVenue)?.stream?.depth(hlLeg.market.id, 0) ?? null;
      const ltDepth = live.get(venues.lighterVenue)?.stream?.depth(ltLeg.market.id, 0) ?? null;
      const fees = resolveDoubleMakerLoopFees(venues.hlVenue, hlLeg.market, venues.lighterVenue, ltLeg.market);
      await stepDoubleMakerPair(
        {
          pairKey: pk,
          symbol: hlLeg.symbol,
          hlVenue: venues.hlVenue,
          lighterVenue: venues.lighterVenue,
          hlMarket: hlLeg.market,
          lighterMarket: ltLeg.market,
          ratio: pairInfo.ratio,
          hlMakerFeeBps: fees.hlMakerFeeBps,
          lighterMakerFeeBps: fees.lighterMakerFeeBps,
        },
        {
          equityUsd: riskCtx.fresh ? riskCtx.equityUsd : 0,
          haltOpens: !doubleMakerCfg.enabled,
          quotes: {
            [pk]: {
              hl: hlDepth ? { bid: hlDepth.bid, ask: hlDepth.ask, at: hlDepth.at } : null,
              lighter: ltDepth ? { bid: ltDepth.bid, ask: ltDepth.ask, at: ltDepth.at } : null,
            },
          },
        },
      ).then(() => noteDoubleMakerStep(pk, null), error => noteDoubleMakerStep(pk, message(error)));
    }
  }
  function acknowledgeDoubleMaker(input: string | unknown, command?: DexCommandWrite): { ok: true; pairKey: string } {
    const pairKeyStr = typeof input === 'string'
      ? input.trim()
      : isObject(input) && typeof input.pairKey === 'string'
        ? input.pairKey.trim()
        : '';
    if (!pairKeyStr) return reject('invalid_params', '缺少待解除锁定的双边被动挂单配对键 pairKey');
    const applyAck = () => {
      const venues = parseDoubleMakerVenues(pairKeyStr);
      if (venues && liveKeys && !liveKeys.read().problem) {
        try {
          doubleMakerEngineFor(venues.hlVenue, venues.lighterVenue).acknowledgeAttention(pairKeyStr);
          return;
        } catch { /* 回退直接持久化清理 */ }
      }
      if (doubleMakerPersisted?.pairs[pairKeyStr]?.phase === 'attention') {
        const p = doubleMakerPersisted.pairs[pairKeyStr]!;
        p.attentionReason = null;
        p.reduceLocalRejects = 0;
        p.iocAttempts = 0;
        p.phase = p.orders.some(o => o.status === 'unknown' || o.status === 'sending') ? 'pending_reconcile' : 'idle';
        saveMergedDoubleMakerPersisted(doubleMakerPersisted.pairs);
      }
    };
    const result = { ok: true as const, pairKey: pairKeyStr };
    writeDexChange(command, command?.requestId ?? `double-maker/acknowledge:${pairKeyStr}`, applyAck, result);
    return result;
  }

  function makerAccountIdOf(venue: CanonicalMakerSlowVenue | MakerHedgeVenue): string | null {
    const read = liveKeys?.read();
    if (!read || read.problem) return null;
    if (venue === 'hl') {
      const hlKey = effectiveEntropyKey('hl', read.keys);
      return hlKey ? entropyAccountHashOf(hlKey.address) : null;
    }
    return accountHashOf(venue, read.keys);
  }

  function syncMakerFeedTargets(): void {
    if (makerEngine) binanceScalpFeed.setMakerSymbols(makerEngine.activeBinanceSymbols());
  }
  makerEngine = createMakerEngine({
    store,
    openGate,
    now,
    monoNow,
    log,
    getVenueMarkets: venue => live.get(venue)!.markets,
    getVenueMarket: (venue, symbol) => live.get(venue)!.bySymbol.get(symbol),
    getStream: venue => live.get(venue)!.stream,
    isDepthSubscribed: (venue, marketId) => live.get(venue)!.tickIds.has(marketId),
    isDepthSlotFull: venue => (nonRecordingDepthCount.get(venue) ?? 0) >= MAX_DEPTH_MARKETS,
    hlMain: {
      getMarkets: () => hlMainRuntime.markets,
      getMarket: symbol => hlMainRuntime.bySymbol.get(symbol),
      getStream: () => hlMainRuntime.stream,
      isDepthSubscribed: marketId => hlMainRuntime.tickIds.has(marketId),
      isDepthSlotFull: () => hlMainRuntime.tickIds.size >= MAX_DEPTH_MARKETS,
    },
    ...(liveKeys ? {
      live: {
        getSlowTrader: slowVenue => {
          const read = liveKeys.read();
          if (read.problem || !effectiveEntropyKey(slowVenue, read.keys)) return null;
          const slotProblem = slowVenue === 'xyz' && read.keys.xyz
            ? xyzSlot.problem()
            : slowVenue === 'hl' && read.keys.hl
              ? hlSlot.problem()
              : entropySlot.problem();
          if (slotProblem) return null;
          if (!traders) return hlAloTraderFor(slowVenue, read.keys);
          const resolveSlow = (): HyperliquidAloTrader => {
            const latestRead = liveKeys.read();
            if (latestRead.problem) throw new Error(latestRead.problem);
            if (slowVenue === 'entropy' || slowVenue === 'xyz') {
              const injected = traders(slowVenue, latestRead.keys) as VenueTrader & Partial<HyperliquidAloTrader>;
              if (typeof injected.placeAlo === 'function' && typeof injected.cancelByCloid === 'function' && typeof injected.queryOrderStatus === 'function') {
                return injected as HyperliquidAloTrader;
              }
            }
            const fallback = hlAloTraderFor(slowVenue, latestRead.keys);
            if (!fallback) throw new Error(`${slowVenue} 实盘连接器不可用`);
            return fallback;
          };
          const lazySlow: HyperliquidAloTrader = {
            placeAlo: (order, sig) => resolveSlow().placeAlo(order, sig),
            cancelByCloid: (order, sig) => resolveSlow().cancelByCloid(order, sig),
            queryOrderStatus: (order, sig) => resolveSlow().queryOrderStatus(order, sig),
            place: (order, sig) => {
              const impl = resolveSlow();
              if (impl.place) return impl.place(order, sig);
              if (slowVenue === 'entropy' || slowVenue === 'xyz') return traders(slowVenue, liveKeys.read().keys).place(order, sig);
              return Promise.resolve({ kind: 'done', filledQty: 0, avgPrice: null, note: '主盘不支持该下单路径', notSent: true });
            },
            resolve: (order, sentAt, sig) => {
              const impl = resolveSlow();
              if (impl.resolve) return impl.resolve(order, sentAt, sig);
              if (slowVenue === 'entropy' || slowVenue === 'xyz') return traders(slowVenue, liveKeys.read().keys).resolve(order, sentAt, sig);
              return Promise.resolve({ kind: 'unknown', reason: '主盘不支持该查单路径' });
            },
          };
          return lazySlow;
        },
        getHedgeTrader: hedgeVenue => {
          const read = liveKeys.read();
          if (read.problem || !read.keys[hedgeVenue] || signerProblem()) return null;
          if (!traders) return traderFor(hedgeVenue, read.keys);
          return {
            place: (order, sig) => traders(hedgeVenue, liveKeys.read().keys).place(order, sig),
            resolve: (order, sentAt, sig) => traders(hedgeVenue, liveKeys.read().keys).resolve(order, sentAt, sig),
            boundAccountOf: clientId => {
              const impl = traders(hedgeVenue, liveKeys.read().keys) as VenueTrader & { boundAccountOf?: (id: number) => number | null };
              return impl.boundAccountOf?.(clientId) ?? resolveLighterOrderShard(hedgeVenue, clientId);
            },
          };
        },
        accountIdOf: makerAccountIdOf,
        externalBlocker: check => {
          const isReduceOnly = check.reduceOnly === true;
          for (const v of [check.slowVenue, check.hedgeVenue] as const) {
            if (v !== 'hl') {
              const g = marginGuardian.canSendOrder(arbConfig, v, { reduceOnly: isReduceOnly });
              if (!g.allowed && g.reason) return g.reason;
              const benchTarget = v === 'xyz' ? (liveKeys.read().keys.xyz ? null : 'entropy') : v;
              const bBlock = benchTarget ? orderBencher?.liveBlock(benchTarget, v === check.slowVenue ? check.slowSymbol : check.hedgeSymbol) : null;
              if (bBlock) return bBlock.reason;
            }
          }
          const slowSpec = check.slowVenue === 'hl'
            ? hlMainRuntime.bySymbol.get(check.slowSymbol)
            : live.get(check.slowVenue)?.bySymbol.get(check.slowSymbol);
          if (slowSpec?.onlyIsolated) {
            const maxLev = liveTrader?.exec().maxLeverage ?? 1;
            const pairKind: AssetKind = pairsByKey.get(check.pairKey)?.kind ?? (check.slowVenue === 'hl' ? 'crypto' : 'equity');
            const iso = checkOffHoursIsolatedLeverage({
              onlyIsolated: true,
              kind: pairKind,
              ts: now(),
              leverage: maxLev,
              reduceOnly: isReduceOnly,
            });
            if (!iso.allowed) return `${check.slowVenue} ${check.slowSymbol}：${iso.reason ?? '休市逐仓杠杆超限'}`;
          }
          const normSlow = normalizeRiskSymbol(check.slowSymbol);
          const normHedge = normalizeRiskSymbol(check.hedgeSymbol);
          for (const pos of liveTrader?.active() ?? []) {
            for (const leg of [pos.a, pos.b]) {
              if (check.slowVenue !== 'hl' && leg.venue === check.slowVenue && normalizeRiskSymbol(leg.symbol) === normSlow) {
                return `双腿实盘正在占用 ${VENUE_NAMES[leg.venue]} ${normSlow}`;
              }
              if (leg.venue === check.hedgeVenue && normalizeRiskSymbol(leg.symbol) === normHedge) {
                return `双腿实盘正在占用 ${VENUE_NAMES[leg.venue]} ${normHedge}`;
              }
            }
          }
          if (check.slowVenue === 'entropy') {
            for (const sp of scalpTrader?.active() ?? []) {
              if (normalizeRiskSymbol(sp.symbol) === normSlow) return `剥头皮实盘正在占用 Entropy ${normSlow}`;
            }
          }
          for (const dmOcc of doubleMakerActiveOccupancies()) {
            if ((check.slowVenue !== 'hl' && dmOcc.venue === check.slowVenue && normalizeRiskSymbol(dmOcc.symbol) === normSlow)
              || (dmOcc.venue === check.hedgeVenue && normalizeRiskSymbol(dmOcc.symbol) === normHedge)) {
              return `双边被动挂单正在占用 ${dmOcc.pairKey}`;
            }
          }
          return null;
        },
        hasSlowOpenOrder: async (venue, cloid, oid, signal) => {
          const read = liveKeys.read();
          const addr = !read.problem ? effectiveEntropyKey(venue, read.keys)?.address : null;
          if (!addr) return null;
          const dex = venue === 'entropy' ? 'io' : venue === 'xyz' ? 'xyz' : null;
          const openRes = await fetchHyperliquidOpenOrders({ fetchImpl, user: addr, dexes: [dex], signal });
          if (!openRes.complete) return null;
          const normCloid = cloid.toLowerCase();
          return openRes.orders.some(o => (o.cloid && o.cloid.toLowerCase() === normCloid) || (oid !== null && o.oid === oid));
        },
        peekFreshHedgeAccountBaseline: (venue, symbol, nowMs) => {
          const { accounts, problem } = accountSource();
          if (problem || !accounts[venue]) return null;
          const hash = accountHashOf(venue, accounts);
          const read = hash ? accountReads.get(venue) : undefined;
          if (!read || read.hash !== hash || read.error !== null || !read.snapshot || read.at === null) return null;
          if (read.at > nowMs || nowMs - read.at > 15_000) return null;
          const norm = normalizeRiskSymbol(symbol);
          const qty = read.snapshot.positions
            .filter(p => normalizeRiskSymbol(p.symbol) === norm)
            .reduce((s, p) => s + p.size, 0);
          return { qty, at: read.at };
        },
        fetchSlowFillsWindow: async ({ venue, startTime, endTime, knownOwnCloids, signal }) => {
          const read = liveKeys.read();
          const addr = !read.problem ? effectiveEntropyKey(venue, read.keys)?.address : null;
          if (!addr) return { fills: [], complete: false, truncated: false, pages: 0, error: '未配置慢腿账户地址' };
          return fetchHyperliquidUserFillsWindow({
            fetchImpl,
            user: addr,
            startTime,
            endTime,
            now: now(),
            knownOwnCloids,
            signal,
          });
        },
        readSlowPosition: async (venue, symbol, signal) => {
          const read = liveKeys.read();
          const addr = !read.problem ? effectiveEntropyKey(venue, read.keys)?.address : null;
          if (!addr) return null;
          const dex = venue === 'entropy' ? 'io' : venue === 'xyz' ? 'xyz' : null;
          const snap = await fetchHyperliquidClearinghousePositions({ fetchImpl, user: addr, dex, now, signal });
          if (!snap) return null;
          const norm = normalizeRiskSymbol(symbol);
          const coin = venue === 'hl' ? norm : `${dex}:${norm}`;
          return { qty: snap.byCoin.get(coin) ?? 0, at: snap.at };
        },
        readHedgePosition: async (venue, symbol, signal) => {
          const { accounts, problem } = accountSource();
          if (problem || !accounts[venue]) return null;
          const multi = lighterAccountIndicesOf(accounts[venue]!).length > 1;
          const at = now();
          try {
            const snap = await fetchPositions(fetchImpl, signal, venue, accounts, multi ? { aggregateLighterShards: true, now } : undefined);
            const norm = normalizeRiskSymbol(symbol);
            const qty = snap.positions.filter(p => normalizeRiskSymbol(p.symbol) === norm).reduce((s, p) => s + p.size, 0);
            return { qty, at };
          } catch {
            return null;
          }
        },
        readHedgeShardPositions: async (venue, symbol, signal) => {
          const { accounts, problem } = accountSource();
          if (problem || !accounts[venue]) return null;
          const indices = lighterAccountIndicesOf(accounts[venue]!);
          if (indices.length <= 1) return null;
          try {
            const snap = await fetchPositions(fetchImpl, signal, venue, accounts, { aggregateLighterShards: true, now });
            if (!snap.lighterShardPositions) return null;
            const norm = normalizeRiskSymbol(symbol);
            const out: Record<number, number> = {};
            for (const [k, list] of Object.entries(snap.lighterShardPositions)) {
              const accIdx = Number(k);
              const signed = list.filter(p => normalizeRiskSymbol(p.symbol) === norm).reduce((s, p) => s + p.size, 0);
              if (Number.isSafeInteger(accIdx) && Math.abs(signed) > 1e-12) out[accIdx] = signed;
            }
            return out;
          } catch {
            return null;
          }
        },
        privateStreamsConnected: () => {
          let count = 0;
          for (const e of privateStreams.values()) if (e.stream.isSubscribed()) count++;
          for (const e of lighterShardStreams.values()) if (e.stream.isSubscribed()) count++;
          for (const e of hlPrivateStreams.values()) if (e.stream.status().subscribedOrders && e.stream.status().subscribedFills) count++;
          return count;
        },
      },
    } : {}),
    streamsRunning: () => running && !liveStop.signal.aborted,
    pairsSnapshot: () => pairs,
    feeSnapshot: () => {
      const mainAddr = liveKeys?.read().keys.entropy?.address ?? accountSource().accounts.entropy?.address ?? null;
      if (mainAddr) {
        try {
          const snap = store.latestEntropyFeeSnapshot(entropyAccountHashOf(mainAddr));
          if (snap) return snap;
        } catch { /* 忽略无效地址 */ }
      }
      return latestScalpFeeSnapshot();
    },
    canShareEntropyFeeSnapshot: (slowVenue, snap) => {
      if (slowVenue === 'entropy') return true;
      const read = liveKeys?.read();
      const accounts = accountSource().accounts;
      const effAddr = (read && !read.problem ? effectiveEntropyKey(slowVenue, read.keys)?.address : null)
        ?? (slowVenue === 'xyz' ? accounts.xyz?.address : null)
        ?? accounts.entropy?.address
        ?? null;
      if (!effAddr) return false;
      try {
        return entropyAccountHashOf(effAddr) === snap.accountHash;
      } catch {
        return false;
      }
    },
    fallbackEntropyFeeBps: market => legFeeBps(settings.global, 'entropy', market.takerFeeBps),
    hedgeVenueFeeBps: (venue, market) => legFeeBps(settings.global, venue, market.takerFeeBps) ?? market.takerFeeBps ?? 0,
    binanceFeed: binanceScalpFeed,
    onConfigOrStateChanged: () => {
      if (liveStop.signal.aborted) return;
      syncMakerFeedTargets();
      if (running) {
        syncStreams();
        syncHyperliquidMarkets();
        syncHlMainStream();
        updateDepth();
        syncPrivateStreams();
      }
    },
  });
  syncMakerFeedTargets();
  const scalpOf = (): ScalpTrader => scalpTrader ?? reject('unavailable', '这个服务没有开启实盘', 503);
  const liveOf = (): LiveTrader => liveTrader ?? reject('unavailable', '这个服务没有开启实盘', 503);
  const liveFailure = (error: unknown): never => {
    if (error instanceof LiveError) return reject(error.code, error.message, error.status);
    if (error instanceof LiveKeysError) return reject('invalid_keys', error.message);
    throw error;
  };
  const EXTENDED_KEY_VENUES: readonly ExtendedKeyVenue[] = [...KEY_VENUES, 'hl'];
  const venueOf = (body: unknown): ExtendedKeyVenue => isObject(body) && typeof body.venue === 'string' && (EXTENDED_KEY_VENUES as readonly string[]).includes(body.venue) ? body.venue as ExtendedKeyVenue : reject('invalid_body', '场所无效');
  function liveView(): LiveView {
    const trader = liveOf(), read = liveKeys!.read(), base = trader.view();
    return {
      ...base, marks: Object.fromEntries(base.positions.map(position => [position.id, liveMarkOf(position, base.now)])), keys: liveKeys!.view(), keysProblem: read.problem, signerProblem: signerProblem(), venueNames: VENUE_NAMES,
      // 能开实盘的配对：两腿都是下单场所。
      candidates: pairs.filter(pair => pair.a.venue !== 'var' && pair.b.venue !== 'var').map(pair => ({
        key: pair.key, symbol: pair.symbol, a: legRef(pair.a), b: legRef(pair.b),
        enabled: paramsOf(pair.key).enabled || isArbPair(pair.key),
        ...(isArbPair(pair.key) && { arb: true }),
      })),
      events: store.eventsByKind ? store.eventsByKind('live', 40) : store.events(1000).filter(item => item.kind === 'live').slice(0, 40),
    };
  }
  /** 回归平仓保利覆盖参数：实盘未开启保护（取下限）时返回 undefined。 */
  const revertCloseOverrides = (): Pick<DecideOverrides, 'revertMinNetBps' | 'revertSlippageBps'> | undefined => {
    const revertFloor = liveTrader?.exec().revertMinNetBps;
    return revertFloor !== undefined && revertFloor > LIVE_EXEC_RANGES.revertMinNetBps[0]
      ? { revertMinNetBps: revertFloor, revertSlippageBps: REVERT_MIN_SLIPPAGE_BPS }
      : undefined;
  };
  /** 一笔未结束的实盘持仓按最新样本的估值与它的平仓线（实盘页用）。 */
  function liveMarkOf(position: LivePosition, time: number): LivePositionMark {
    const sample = latest.get(position.symbol) ?? null, pair = pairOf(position.symbol), rules = holdParams(position, time), entry = strategyOf(position);
    const holding = position.state === 'open', mark = sample && holding ? markOf(entry, sample) : null;
    const baseline = pair ? baselineValueFor(trackerForView(pair), pair, time, [position]) : null;
    // 回归平仓看的偏离与引擎判断用的同一个价差（按持仓数量取价的中间价）。
    const spread = sample && holding ? positionSpread(sample, entry) : null;
    const baseExitBps = position.strategy?.rules?.exitBps ?? rules.exitBps;
    const exitBps = holding && baseline
      ? effectiveExitBps(entry, baseline.median, rules.exitBps, rules.maxHoldMinutes, sample?.t ?? time, !position.singleLeg ? revertCloseOverrides() : undefined)
      : rules.exitBps;
    const dualRail = (isL2BandPair(position.symbol) || Boolean(position.strategy?.l2Band || position.strategy?.clipPolicy?.profile === 'l2_band')) && !position.singleLeg;
    return {
      at: sample?.t ?? null, pnlBps: mark?.pnlBps ?? null, netUsd: mark?.netUsd ?? null, estimated: mark?.estimated ?? null,
      signalSpread: position.strategy?.entrySpread ?? null, entrySpread: position.a.qty > 0 && position.b.qty > 0 ? entry.entrySpread : null,
      entryBaseline: position.strategy?.entryBaseline ?? null, baseline: baseline?.median ?? null,
      deviation: spread && baseline ? deviationToClose(position.direction, spread, baseline.median) : null,
      exitBps, baseExitBps, stopBps: rules.stopBps, maxHoldMinutes: rules.maxHoldMinutes,
      ...(dualRail && { dualRail: true }),
    };
  }
  /** 录入一个场所的凭据。Entropy / 剥头皮的授权查询可能与启动测速、开仓或移除凭据并发。 */
  function setLiveKeys(body: unknown) {
    liveOf();
    const venue = venueOf(body), { venue: _venue, ...fields } = body as Record<string, unknown>;
    void _venue;
    let candidate: LiveKeys;
    try { candidate = parseLiveKeys({ version: 1, [venue]: fields }); } catch (error) { return liveFailure(error); }
    function checkBinding() {
      if (venue !== 'hl' && orderBencher?.activeVenue() === venue) return reject('busy', `${keyVenueLabel(venue)} 正在执行下单测速，请先停止测速后再更换凭据`, 409);
      const existingAccounts = accountSource().accounts;
      const currentKeys = liveKeys!.read().keys;
      const mainEntAddr = currentKeys.entropy?.address ?? existingAccounts.entropy?.address;
      const xyzAddr = currentKeys.xyz?.address ?? existingAccounts.xyz?.address;
      const scalpAddr = currentKeys.entropy_scalp?.address ?? existingAccounts.entropy_scalp?.address;
      const hlAddr = currentKeys.hl?.address ?? existingAccounts.hl?.address;
      if (venue === 'entropy_scalp' && candidate.entropy_scalp && mainEntAddr && candidate.entropy_scalp.address.toLowerCase() === mainEntAddr.toLowerCase()) {
        return reject('invalid_keys', '剥头皮专用账户地址不能与主 Entropy 账户相同，请使用独立主钱包或子账户', 400);
      }
      if (venue === 'entropy' && candidate.entropy && scalpAddr && candidate.entropy.address.toLowerCase() === scalpAddr.toLowerCase()) {
        return reject('invalid_keys', '主 Entropy 账户地址不能与剥头皮专用账户相同', 400);
      }
      if (venue === 'xyz' && candidate.xyz && mainEntAddr && candidate.xyz.address.toLowerCase() === mainEntAddr.toLowerCase()) {
        return reject('invalid_keys', 'XYZ 独立账户地址不能与主 Entropy 账户相同，请使用独立主钱包或子账户', 400);
      }
      if (venue === 'entropy' && candidate.entropy && xyzAddr && candidate.entropy.address.toLowerCase() === xyzAddr.toLowerCase()) {
        return reject('invalid_keys', '主 Entropy 账户地址不能与 XYZ 独立账户相同', 400);
      }
      if (venue === 'xyz' && candidate.xyz && scalpAddr && candidate.xyz.address.toLowerCase() === scalpAddr.toLowerCase()) {
        return reject('invalid_keys', 'XYZ 独立账户地址不能与剥头皮专用账户相同，请使用独立主钱包或子账户', 400);
      }
      if (venue === 'entropy_scalp' && candidate.entropy_scalp && xyzAddr && candidate.entropy_scalp.address.toLowerCase() === xyzAddr.toLowerCase()) {
        return reject('invalid_keys', '剥头皮专用账户地址不能与 XYZ 独立账户相同，请使用独立主钱包或子账户', 400);
      }
      if (venue === 'hl' && candidate.hl) {
        const nextHl = candidate.hl.address.toLowerCase();
        if (mainEntAddr && nextHl === mainEntAddr.toLowerCase()) return reject('invalid_keys', 'HL 主盘独立账户地址不能与主 Entropy 账户相同（留空即可自动复用主 Entropy）', 400);
        if (xyzAddr && nextHl === xyzAddr.toLowerCase()) return reject('invalid_keys', 'HL 主盘独立账户地址不能与 XYZ 独立账户相同', 400);
        if (scalpAddr && nextHl === scalpAddr.toLowerCase()) return reject('invalid_keys', 'HL 主盘独立账户地址不能与剥头皮专用账户相同', 400);
      }
      if (hlAddr) {
        const existingHl = hlAddr.toLowerCase();
        if (venue === 'entropy' && candidate.entropy && candidate.entropy.address.toLowerCase() === existingHl) {
          return reject('invalid_keys', '主 Entropy 账户地址不能与已配置的 HL 主盘独立账户相同', 400);
        }
        if (venue === 'xyz' && candidate.xyz && candidate.xyz.address.toLowerCase() === existingHl) {
          return reject('invalid_keys', 'XYZ 独立账户地址不能与已配置的 HL 主盘独立账户相同', 400);
        }
        if (venue === 'entropy_scalp' && candidate.entropy_scalp && candidate.entropy_scalp.address.toLowerCase() === existingHl) {
          return reject('invalid_keys', '剥头皮专用账户地址不能与已配置的 HL 主盘独立账户相同', 400);
        }
      }
      if (venue === 'entropy_scalp') {
        for (const pos of scalpTrader?.active() ?? []) {
          if (pos.leadVenue === 'binance' && pos.accountHash !== accountHashOf('entropy_scalp', candidate)) {
            return reject('busy', 'Entropy 剥头皮还有实盘持仓，只能给原账户换密钥；旧持仓归属不明时请先核对并人工结清', 409);
          }
        }
      } else {
        if (venue !== 'hl') {
          for (const position of liveOf().active()) for (const leg of [position.a, position.b]) {
            const matchesVenue = leg.venue === venue || (venue === 'entropy' && keyVenueOf(leg.venue, currentKeys) === 'entropy');
            if (matchesVenue && leg.accountHash !== accountHashOf(leg.venue, candidate)) {
              return reject('busy', `${VENUE_NAMES[leg.venue]} 还有实盘持仓，只能给原账户换密钥；旧持仓归属不明时请先核对并人工结清`, 409);
            }
          }
        }
        for (const occ of makerEngine?.liveOccupancy() ?? []) {
          const matchesMaker = occ.venue === venue
            || (venue === 'entropy' && ((occ.venue === 'xyz' && !currentKeys.xyz) || (occ.venue === 'hl' && !currentKeys.hl)));
          if (matchesMaker) {
            const nextId = occ.venue === 'hl'
              ? (effectiveEntropyKey('hl', { ...currentKeys, ...candidate }) ? entropyAccountHashOf(effectiveEntropyKey('hl', { ...currentKeys, ...candidate })!.address) : null)
              : accountHashOf(occ.venue, { ...currentKeys, ...candidate });
            if (occ.accountId !== nextId) {
              return reject('busy', `预测挂单实盘正在使用 ${keyVenueLabel(venue)}（${occ.pairKey}），请先平清或停止后再更换账户`, 409);
            }
          }
        }
        if (venue !== 'hl' && doubleMakerActiveOccupancies().some(dm => dm.venue === venue || (venue === 'entropy' && dm.venue === 'xyz' && !currentKeys.xyz))) {
          return reject('busy', `双边被动挂单正在使用 ${keyVenueLabel(venue)}，请先结清挂单与库存后再更换凭据`, 409);
        }
      }
    }
    checkBinding();
    const revision = (keyRevision.get(venue) ?? 0) + 1;
    keyRevision.set(venue, revision);
    function commit() {
      if (keyRevision.get(venue) !== revision || liveStop.signal.aborted) return reject('busy', '实盘凭据请求已过期，请刷新', 409);
      checkBinding();
      try {
        if (venue === 'hl') {
          if (!liveKeys!.setHl) return reject('unavailable', '当前凭据存储不支持独立 HL 主盘凭据', 503);
          liveKeys!.setHl(fields);
        } else {
          liveKeys!.set(venue, fields);
        }
      } catch (error) { return liveFailure(error); }
      if (venue === 'entropy') { entropySlot.clearFailure(); entropySlot.clearProofs(); }
      else if (venue === 'xyz') { xyzSlot.clearFailure(); xyzSlot.clearProofs(); }
      else if (venue === 'entropy_scalp') { scalpSlot.clearFailure(); scalpSlot.clearProofs(); }
      else if (venue === 'hl') { hlSlot.clearFailure(); hlSlot.clearProofs(); }
      dropVenueCaches(venue);
      syncStreams();
      syncPrivateStreams();
      scheduleImmediateAccountsRefresh();
      if (venue === 'entropy' || venue === 'entropy_scalp') nextEntropyCost = monoNow();
      store.event(now(), 'live', null, `已录入 ${keyVenueLabel(venue)} 的实盘凭据`);
      return { keys: liveKeys!.view() };
    }
    const hlKey = candidate.entropy ?? candidate.xyz ?? candidate.entropy_scalp ?? candidate.hl;
    if (!hlKey) return commit();
    const slot = candidate.entropy ? entropySlot : candidate.xyz ? xyzSlot : candidate.hl ? hlSlot : scalpSlot;
    const check = slot.startCheck(hlKey, anySignal([liveStop.signal], REQUEST_TIMEOUT_MS));
    return check.verified.then(() => check.current() ? commit() : check.superseded(), error => {
      if (!check.current()) return check.superseded();
      return reject('invalid_keys', error instanceof Error ? error.message : `未能核实 ${keyVenueLabel(venue)} 授权`);
    });
  }
  function removeLiveKeys(body: unknown) {
    const trader = liveOf(), venue = venueOf(body);
    if (venue !== 'hl' && orderBencher?.activeVenue() === venue) return reject('busy', `${keyVenueLabel(venue)} 正在执行下单测速，请先停止测速后再移除凭据`, 409);
    const currentKeys = liveKeys!.read().keys;
    const makerInUse = (makerEngine?.liveOccupancy() ?? []).some(occ =>
      occ.venue === venue || (venue === 'entropy' && ((occ.venue === 'xyz' && !currentKeys.xyz) || (occ.venue === 'hl' && !currentKeys.hl))),
    );
    const dmInUse = venue !== 'hl' && doubleMakerActiveOccupancies().some(dm =>
      dm.venue === venue || (venue === 'entropy' && dm.venue === 'xyz' && !currentKeys.xyz),
    );
    const inUse = venue === 'entropy_scalp'
      ? Boolean(scalpTrader?.venueInUse('entropy_scalp'))
      : venue === 'hl'
        ? makerInUse
        : (trader.venueInUse(venue) || makerInUse || dmInUse);
    if (inUse) return reject('busy', `${keyVenueLabel(venue)} 还有实盘持仓，平掉后才能移除凭据`, 409);
    try {
      if (venue === 'hl') liveKeys!.removeHl?.();
      else liveKeys!.remove(venue);
    } catch (error) { return liveFailure(error); }
    if (venue === 'entropy') { entropySlot.clearFailure(); entropySlot.clearProofs(); }
    else if (venue === 'xyz') { xyzSlot.clearFailure(); xyzSlot.clearProofs(); }
    else if (venue === 'entropy_scalp') { scalpSlot.clearFailure(); scalpSlot.clearProofs(); }
    else if (venue === 'hl') { hlSlot.clearFailure(); hlSlot.clearProofs(); }
    keyRevision.set(venue, (keyRevision.get(venue) ?? 0) + 1);
    dropVenueCaches(venue);
    syncStreams();
    syncPrivateStreams();
    scheduleImmediateAccountsRefresh();
    store.event(now(), 'live', null, `已移除 ${keyVenueLabel(venue)} 的实盘凭据`);
    return { keys: liveKeys!.view() };
  }
  const liveCall = <T>(work: (trader: LiveTrader) => T): T => { const trader = liveOf(); try { return work(trader); } catch (error) { return liveFailure(error); } };
  let liveSettingsRevision = 0;
  const stageLiveSettings = (body: unknown) => {
    const staged = liveCall(trader => trader.prepareUpdate(body, key => pairsByKey.has(key) || parsePairKey(key) !== null));
    return {
      next: staged.next,
      write: () => liveCall(() => staged.write()),
      apply: () => staged.apply(),
    };
  };
  const commitLiveSettings = (body: unknown, command?: DexCommandWrite) => {
    const hadXyz = accountReads.has('xyz');
    const staged = stageLiveSettings(body);
    writeDexChange(command, command?.requestId ?? 'live/settings', staged.write, staged.next);
    const next = staged.apply();
    clearArbCaches();
    syncPrivateStreams();
    queueActiveBaselines();
    if (!hadXyz && xyzConfigured()) scheduleImmediateAccountsRefresh();
    return next;
  };
  const applyLiveSettings = <T = ReturnType<typeof commitLiveSettings>>(
    body: unknown,
    hooks?: { applicable?: () => boolean; beforeCommit?: () => void; skipAgentCheck?: boolean; runCommit?: (stageLive: () => ReturnType<typeof stageLiveSettings>) => T; command?: DexCommandWrite },
  ): T | Promise<T> => {
    const revision = ++liveSettingsRevision;
    const current = liveOf().settings();
    const run = () => {
      hooks?.beforeCommit?.();
      return hooks?.runCommit ? hooks.runCommit(() => stageLiveSettings(body)) : (commitLiveSettings(body, hooks?.command) as T);
    };
    if (hooks?.skipAgentCheck || !isObject(body) || body.on === false || (body.on !== true && !(current.on && 'pairs' in body))) {
      return run();
    }
    const pairs = Array.isArray(body.pairs) ? body.pairs : current.pairs;
    const keysNow = liveKeys!.read().keys;
    const needHl = new Set<'entropy' | 'xyz'>();
    for (const k of pairs) {
      const parsed = typeof k === 'string' ? parsePairKey(k) : null;
      if (!parsed) continue;
      for (const v of [parsed.a.venue, parsed.b.venue]) {
        if (v === 'entropy') needHl.add('entropy');
        else if (v === 'xyz') needHl.add(keysNow.xyz ? 'xyz' : 'entropy');
      }
    }
    if (!needHl.size && !pairs.length && keysNow.entropy) needHl.add('entropy');
    if (!needHl.size && !pairs.length && keysNow.xyz) needHl.add('xyz');
    if (!needHl.size) return run();
    const checks: { verified: Promise<unknown>; current(): boolean; superseded(): never }[] = [];
    for (const cred of needHl) {
      const key = keysNow[cred];
      if (!key) return reject('invalid_keys', cred === 'xyz' ? '启用 XYZ 配对前请录入 XYZ 或主 Entropy 的 API 钱包' : '启用 Entropy 配对前请录入原账户的 API 钱包');
      const slot = cred === 'xyz' ? xyzSlot : entropySlot;
      checks.push(slot.startCheck(key, anySignal([liveStop.signal], REQUEST_TIMEOUT_MS)));
    }
    const applicable = () => revision === liveSettingsRevision && checks.every(c => c.current()) && (hooks?.applicable ? hooks.applicable() : true);
    return Promise.all(checks.map(c => c.verified)).then(() => {
      if (!applicable()) return checks[0]!.superseded() as never;
      return run();
    }, error => {
      if (!applicable()) return checks[0]!.superseded() as never;
      if (current.on && error instanceof EntropyAgentDenied) commitLiveSettings({ on: false });
      return reject('invalid_keys', error instanceof Error ? error.message : '未能核实 Entropy 授权');
    });
  };
  const liveSettings = (body: unknown, command?: DexCommandWrite) => applyLiveSettings(body, { command });
  const liveClose = (body: unknown, command?: DexCommandWrite) => liveCall(trader => trader.close(body, command));
  const liveDismiss = (body: unknown, command?: DexCommandWrite) => liveCall(trader => trader.dismiss(body, command));
  const liveResume = (bodyOrCommand?: unknown, command?: DexCommandWrite) => {
    const cmd = typeof bodyOrCommand === 'function' ? (bodyOrCommand as DexCommandWrite) : command;
    const body = typeof bodyOrCommand === 'function' ? undefined : bodyOrCommand;
    let expectedHaltSeq: number | undefined;
    if (body !== undefined && body !== null) {
      if (typeof body !== 'object' || Array.isArray(body)) {
        throw new VarLighterError(400, 'invalid_param', '恢复参数须为 JSON 对象');
      }
      const raw = (body as Record<string, unknown>).expectedHaltSeq;
      if (raw !== undefined && raw !== null) {
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
          throw new VarLighterError(400, 'invalid_param', 'expectedHaltSeq 须为非负整数');
        }
        expectedHaltSeq = raw;
      }
    }
    return liveCall(trader => trader.resume(cmd, expectedHaltSeq));
  };

  // 剥头皮订单的撮合时刻：按自编号对交易所成交明细取最早一笔，只读本地库，10 秒内复用（docs/dexspread.md 第 53 节）。
  // 查询与汇总都在交易所在的线程上同步执行，所以：查询只取两列并限行数，失败也按空结果缓存一个周期，汇总同样 10 秒内复用。
  const SCALP_MATCH_CACHE_MS = 10_000;
  const SCALP_MATCH_MAX_ORDERS = 10_000; // 成交历史 200 笔 × 每笔最多 40 条订单，再加在途持仓的余量
  // 起点是本机发单时刻，库里是交易所成交时刻：本机时钟偏快时最早几笔的成交会落在起点之前，所以往前留一分钟。
  const SCALP_MATCH_FROM_SLACK_MS = 60_000;
  let scalpMatchCache: { at: number; hash: string; from: number; byCloid: Map<string, number> } | null = null;
  let scalpStatsCache: { at: number; hash: string | null; value: ScalpStatsView } | null = null;
  const scalpCacheFresh = (at: number, time: number) => time >= at && time - at <= SCALP_MATCH_CACHE_MS;
  function scalpMatchedAt(hash: string | null, earliestSentAt: number | null): (clientId: number) => number | null {
    if (!hash || earliestSentAt === null) return () => null;
    const from = earliestSentAt - SCALP_MATCH_FROM_SLACK_MS;
    const time = now();
    let cache = scalpMatchCache;
    if (!cache || cache.hash !== hash || cache.from > from || !scalpCacheFresh(cache.at, time)) {
      const byCloid = new Map<string, number>();
      try {
        for (const row of store.entropyFirstFillTimes(hash, from, SCALP_MATCH_MAX_ORDERS)) {
          if (typeof row.cloid === 'string' && Number.isFinite(row.time)) byCloid.set(row.cloid.toLowerCase(), row.time);
        }
      } catch (error) {
        byCloid.clear();
        log(`varlighter: 读取剥头皮成交时刻失败：${error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200)}`);
      }
      cache = scalpMatchCache = { at: time, hash, from, byCloid };
    }
    const byCloid = cache.byCloid;
    return clientId => byCloid.get(cloidOf(clientId)) ?? null;
  }

  let scalpConfigSaveSeq = 0;
  function scalpView(options?: { touch?: boolean }): ScalpLiveView {
    const trader = scalpOf();
    if (options?.touch !== false) {
      if (!scalpBrowsed) {
        scalpBrowsed = true;
        if (running && !liveStop.signal.aborted) syncStreams();
      } else if (running && !liveStop.signal.aborted) {
        syncScalpFeedTargets();
        binanceScalpFeed.start();
      }
    }
    const base = trader.view();
    const read = liveKeys!.read();
    const { accounts, problem: acctProblem } = accountSource();
    const entAddress = read.keys.entropy?.address ?? accounts.entropy?.address ?? null;
    const xyzAddress = read.keys.xyz?.address ?? accounts.xyz?.address ?? null;
    const scalpAddress = read.keys.entropy_scalp?.address ?? accounts.entropy_scalp?.address ?? null;
    const sameAsMain = Boolean(
      scalpAddress && (
        (entAddress && entAddress.toLowerCase() === scalpAddress.toLowerCase())
        || (xyzAddress && xyzAddress.toLowerCase() === scalpAddress.toLowerCase())
      ),
    );
    const configured = Boolean(read.keys.entropy_scalp);
    const scalpHash = accountHashOf('entropy_scalp', read.keys) ?? accountHashOf('entropy_scalp', accounts);
    const rawRead = accountReads.get('entropy_scalp');
    const scalpRead = scalpHash && rawRead && rawRead.hash === scalpHash ? rawRead : null;
    const snap = scalpRead?.snapshot ?? null;
    const mode = snap?.accountMode ?? null;
    const account: ScalpAccountSummaryView = {
      configured,
      sameAsMain,
      isNonUnified: Boolean(mode && isSeparateHlMode(mode)),
      at: scalpRead?.at ?? null,
      equity: snap ? (snap.equity ?? snap.collateral) : null,
      collateral: snap?.collateral ?? 0,
      available: snap?.available ?? 0,
      accountMode: mode,
      error: acctProblem ?? scalpRead?.error ?? null,
    };
    const entRuntime = live.get('entropy')!;
    const scalpFeeSnap = latestScalpFeeSnapshot();
    const time = base.now;
    const candidates: ScalpCandidateView[] = [];
    for (const target of binanceScalpFeed.targets()) {
      const market = entRuntime.bySymbol.get(target.entropySymbol);
      if (!market) continue;
      const cand: ScalpLiveCandidate = {
        pairKey: target.pairKey,
        symbol: target.entropySymbol,
        binanceSymbol: target.binanceSymbol,
        quoteAsset: target.quoteAsset,
        entropy: { venue: 'entropy', symbol: market.symbol, market },
        entropyCoin: target.entropyCoin,
      };
      const leadTop = binanceScalpFeed.top(target.binanceSymbol, time);
      const entTop = entRuntime.stream?.topAt(market.id, time) ?? null;
      const leadMid = leadTop && leadTop.bid > 0 && leadTop.ask >= leadTop.bid ? (leadTop.bid + leadTop.ask) / 2 : null;
      const entMid = entTop && entTop.bid > 0 && entTop.ask >= entTop.bid ? (entTop.bid + entTop.ask) / 2 : null;
      const priceGapBps = leadMid !== null && entMid !== null ? (Math.abs(leadMid - entMid) / Math.min(leadMid, entMid)) * 10_000 : null;
      const identity = priceGapBps !== null && priceGapBps > IDENTITY_MAX_GAP_BPS ? 'mismatch' : 'verified';
      const fee = scalpFeeOf(market, scalpFeeSnap);
      const feeBps = fee.source !== null ? fee.rate.netFeeBps : legFeeBps(settings.global, 'entropy', market.takerFeeBps);
      const grossFeeBps = fee.source !== null ? fee.rate.grossFeeBps : null;
      const rebateBps = fee.source !== null ? fee.rate.rebateBps : null;
      const feeSource = fee.source;
      const rec = recommendedScalpPreset(target.pairKey);
      const cfg = base.config.pairs[target.pairKey] ?? defaultScalpPairParams(target.pairKey);
      const blocker = cfg.enabled || (priceGapBps !== null && priceGapBps > IDENTITY_MAX_GAP_BPS) ? trader.pairBlocker(cand) : null;
      const leadSubscribed = binanceScalpFeed.isSubscribed(target.binanceSymbol);
      const leadRef: ScalpLeadLegRef = {
        venue: 'binance',
        name: 'Binance 美股永续',
        symbol: target.binanceSymbol,
        code: target.binanceSymbol,
        price: leadMid,
        stale: leadSubscribed && !leadTop,
        subscribed: leadSubscribed,
      };
      candidates.push({
        pairKey: target.pairKey,
        symbol: target.entropySymbol,
        lead: leadRef,
        entropy: legRef({ venue: 'entropy', symbol: market.symbol }),
        entropyCoin: target.entropyCoin,
        eligible: identity !== 'mismatch',
        identity,
        growthMode: market.growthMode ?? null,
        feeBps,
        grossFeeBps,
        rebateBps,
        feeSource,
        priceGapBps,
        quoteAsset: target.quoteAsset,
        config: cfg,
        recommendedPresetId: rec.id,
        blocker,
        conflict: null,
      });
    }
    const growthCatalogFees = candidates
      .filter(item => item.growthMode === 'enabled')
      .map(item => entRuntime.bySymbol.get(item.symbol)?.takerFeeBps)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
    const refCatalogBps = growthCatalogFees.length
      ? [...growthCatalogFees].sort((a, b) => a - b)[Math.floor(growthCatalogFees.length / 2)]!
      : 0.9;
    const modelBreakdown = entropyTier3Fee(refCatalogBps, scalpFeeSnap)!;
    const selfRebateBps = modelBreakdown.grossFeeBps * ENTROPY_T3_SELF_REBATE_RATE;
    const referrerRebateBps = modelBreakdown.grossFeeBps * ENTROPY_REFERRER_REBATE_RATE;
    const feeModel: ScalpFeeModelView = {
      tier: 'T3',
      label: 'Entropy T3 自返 80%（160%×50%）+ 推荐人 T4 全返 50%（100%×50%）= 130%',
      rebateRate: modelBreakdown.rebateRate,
      selfRebateRate: ENTROPY_T3_SELF_REBATE_RATE,
      referrerRebateRate: ENTROPY_REFERRER_REBATE_RATE,
      source: modelBreakdown.source,
      snapshotAt: scalpFeeSnap?.at ?? null,
      userCrossRate: scalpFeeSnap?.userCrossRate ?? null,
      referralDiscount: scalpFeeSnap?.referralDiscount ?? null,
      stakingDiscount: scalpFeeSnap?.stakingDiscount ?? null,
      grossFeeBps: modelBreakdown.grossFeeBps,
      rebateBps: modelBreakdown.rebateBps,
      selfRebateBps,
      referrerRebateBps,
      netFeeBps: modelBreakdown.netFeeBps,
      roundTripNetFeeBps: modelBreakdown.netFeeBps * 2,
    };
    const { trades: shownTrades, positions: livePositions, ...baseRest } = base;
    const fullHistory = trader.history();
    let earliest: number | null = null;
    for (const item of [...fullHistory, ...livePositions]) {
      if (!Array.isArray(item.orders)) continue;
      for (const order of item.orders) if (order && Number.isFinite(order.sentAt) && (earliest === null || order.sentAt < earliest)) earliest = order.sentAt;
    }
    let scalpFillHash: string | null = null;
    try { scalpFillHash = scalpAddress ? entropyAccountHashOf(scalpAddress) : null; } catch { scalpFillHash = null; }
    const matchedAtOf = scalpMatchedAt(scalpFillHash, earliest);
    const statsAt = now();
    if (!scalpStatsCache || scalpStatsCache.hash !== scalpFillHash || !scalpCacheFresh(scalpStatsCache.at, statsAt)) {
      scalpStatsCache = { at: statsAt, hash: scalpFillHash, value: scalpStats(fullHistory, livePositions, matchedAtOf, trader.openMisses()) };
    }
    const timed = (orders: ScalpLiveOrder[]): ScalpTimedOrder[] =>
      (Array.isArray(orders) ? orders : []).filter(order => order !== null && typeof order === 'object')
        .map(order => ({ ...order, ...scalpOrderTiming(order, Number.isFinite(order.clientId) ? matchedAtOf(order.clientId) : null) }));
    return {
      ...baseRest,
      positions: livePositions.map(position => ({ ...position, orders: timed(position.orders) })),
      presets: SCALP_PRESETS,
      feeModel,
      leadFeed: binanceScalpFeed.status(),
      keys: liveKeys!.view(),
      keysProblem: read.problem,
      account,
      candidates,
      events: store.eventsByKind ? store.eventsByKind('scalp', 40) : store.events(500).filter(item => item.kind === 'scalp').slice(0, 40),
      alerts: trader.alerts(),
      venueNames: { ...VENUE_NAMES, binance: 'Binance 美股永续' },
      stats: { ...scalpStatsCache.value, at: scalpStatsCache.at },
      // 成交明细体积最大，放在最后：只读工具按字节截断时先丢的是它。
      trades: shownTrades.map(trade => ({ ...trade, orders: timed(trade.orders) })),
    };
  }
  function parseTelemetryInt(raw: string | null | undefined, min: number, max: number, fallback: number, name: string): number {
    if (raw === null || raw === undefined || raw === '') return fallback;
    if (!/^\d{1,4}$/.test(raw)) return reject('invalid_params', `${name} 须为 ${min} 到 ${max} 的整数`, 400);
    const val = Number(raw);
    if (!Number.isSafeInteger(val) || val < min || val > max) return reject('invalid_params', `${name} 须为 ${min} 到 ${max} 的整数`, 400);
    return val;
  }
  function parseOptionalScalpSymbol(symbolRaw?: string | null): string | null {
    if (symbolRaw === null || symbolRaw === undefined || symbolRaw === '') return null;
    if (parseScalpPairKey(symbolRaw) === null) return reject('invalid_params', 'symbol 须为剥头皮配对键（如 binance:NVDAUSDT|entropy:NVDA）', 400);
    return symbolRaw;
  }
  // 既有页面继续使用滚动小时。仅分析进程指定截止点时与资产日净值同取北京时间日界。
  function scalpWindow(time: number, hours: number, max: number, align: boolean) {
    const midnight = time - (time + 28_800_000) % 86_400_000;
    return Math.max(0, time - max * 3_600_000, (align ? midnight : time) - hours * 3_600_000);
  }
  function scalpTelemetryView(hoursRaw?: string | null, limitRaw?: string | null, symbolRaw?: string | null, reportAt?: number): ScalpTelemetryView {
    scalpOf();
    const hours = parseTelemetryInt(hoursRaw, 1, SCALP_TELEMETRY_MAX_HOURS, SCALP_TELEMETRY_DEFAULT_HOURS, 'hours');
    const limit = parseTelemetryInt(limitRaw, 0, SCALP_TELEMETRY_MAX_LIMIT, SCALP_TELEMETRY_DEFAULT_LIMIT, 'limit');
    const symbol = parseOptionalScalpSymbol(symbolRaw);
    const time = reportAt ?? now();
    const cacheKey = `${hours}:${limit}:${symbol ?? ''}:${reportAt ?? ''}`;
    const hit = scalpTelemetryCache.get(cacheKey, time);
    if (hit) return hit;
    const from = scalpWindow(time, hours, SCALP_TELEMETRY_MAX_HOURS, reportAt !== undefined);
    const rawSummaryRows = store.scalpOrderSummaryRows(from, time, symbol, SCALP_TELEMETRY_MAX_SCAN + 1);
    const truncated = rawSummaryRows.length > SCALP_TELEMETRY_MAX_SCAN;
    const summaryRows = truncated ? rawSummaryRows.slice(0, SCALP_TELEMETRY_MAX_SCAN) : rawSummaryRows;
    const ordersTotal = truncated ? store.scalpOrdersCount(from, time, symbol) : summaryRows.length;
    const summary = summarizeScalpOrders(summaryRows, truncated);
    const orders = (limit > 0 ? store.scalpOrdersRecent(from, time, symbol, limit) : []).map(order => ({ ...order, ...chainTiming(order) }));
    const earliestOrderAt = store.earliestScalpOrderAt(symbol);

    const segs = planLinkHistSegments(from, time);
    const accs = Object.fromEntries(SCALP_LINK_METRICS.map(m => [m, createHistAccumulator()])) as Record<ScalpLinkMetric, HistAccumulator>;
    const ingestHistRows = (rows: readonly StoredScalpLinkHistRow[]) => {
      for (const row of rows) {
        const acc = accs[row.metric];
        if (acc) addStoredHistRow(acc, row);
      }
    };
    for (const [start, endIncl] of segs.minuteRanges) ingestHistRows(store.scalpLinkHistRange(60, start, endIncl));
    if (segs.hourRange) ingestHistRows(store.scalpLinkHistRange(3600, segs.hourRange[0], segs.hourRange[1] - SCALP_TELEMETRY_HOUR_MS));
    const pendingMeta = pendingLinkHist.mergeInto(segs.fromMin, segs.toMin, accs);
    const minNullable = (a: number | null, b: number | null) => a === null ? b : b === null ? a : Math.min(a, b);
    // 窗口内最早样本时刻统一走 res=60 分钟索引，避免命中 res=3600 整点行时被向下截断到整点导致早于 earliestFeedAt/telemetrySince。
    const dbInWindow = store.earliestScalpLinkInRange(segs.fromMin, segs.toMin);
    const firstFeedInWindowAt = minNullable(dbInWindow.feed, pendingMeta.firstFeedAt);
    const firstExecInWindowAt = minNullable(dbInWindow.exec, pendingMeta.firstExecAt);
    const dbEarliest = store.earliestScalpLinkAt();
    const earliestFeedAt = minNullable(dbEarliest.feed, pendingMeta.earliestFeedAt);
    const earliestExecAt = minNullable(dbEarliest.exec, pendingMeta.earliestExecAt);

    const view: ScalpTelemetryView = {
      now: time,
      hours,
      from,
      to: time,
      retentionDays: SCALP_TELEMETRY_RETENTION_DAYS,
      symbol,
      telemetrySince: scalpTelemetrySince,
      earliestOrderAt,
      ordersShown: orders.length,
      ordersTotal,
      summary,
      link: {
        feedAdjustedMs: histToDist(accs.feed_adj),
        feedRawMs: histToDist(accs.feed_raw),
        exchangeQueueMs: histToDist(accs.feed_queue),
        wireAdjustedMs: histToDist(accs.feed_wire_adj),
        wireRawMs: histToDist(accs.feed_wire_raw),
        execPingRttMs: histToDist(accs.hl_ping),
        earliestFeedAt,
        earliestExecAt,
        firstFeedInWindowAt,
        firstExecInWindowAt,
      },
      orders,
    };
    return scalpTelemetryCache.set(cacheKey, time, view);
  }
  function scalpProfitView(hoursRaw?: string | null, pointsRaw?: string | null, symbolRaw?: string | null, reportAt?: number): ScalpProfitView {
    scalpOf();
    const hours = parseTelemetryInt(hoursRaw, 0, SCALP_PROFIT_MAX_HOURS, SCALP_PROFIT_DEFAULT_HOURS, 'hours');
    const points = parseTelemetryInt(pointsRaw, 0, SCALP_PROFIT_MAX_POINTS, SCALP_PROFIT_DEFAULT_POINTS, 'points');
    const symbol = parseOptionalScalpSymbol(symbolRaw);
    const time = reportAt ?? now();
    const cacheKey = `${hours}:${points}:${symbol ?? ''}:${reportAt ?? ''}`;
    const hit = scalpProfitCache.get(cacheKey, time);
    if (hit) return hit;
    const queryFrom = hours === 0 ? 0 : scalpWindow(time, hours, SCALP_PROFIT_MAX_HOURS, reportAt !== undefined);
    const dbTotal = store.scalpTradesCount(queryFrom, time, symbol);
    const dbTruncated = dbTotal > SCALP_PROFIT_MAX_SCAN;
    const dbRows = dbTotal === 0
      ? []
      : dbTruncated
        ? store.scalpTradesRecentDesc(queryFrom, time, symbol, SCALP_PROFIT_MAX_SCAN).reverse()
        : store.scalpTradesRangeAsc(queryFrom, time, symbol, SCALP_PROFIT_MAX_SCAN);
    const merged = mergePendingScalpTrades(dbRows, dbTotal, pendingTradeWrites, queryFrom, time, symbol, dbTruncated, SCALP_PROFIT_MAX_SCAN);
    const { summary, points: curvePoints, downsampled } = buildScalpProfitSeries(merged.rows, points, merged.truncated);

    let earliestTradeAt = store.earliestScalpTradeAt(symbol);
    for (const item of pendingTradeWrites) {
      if (symbol && item.pairKey !== symbol) continue;
      earliestTradeAt = earliestTradeAt === null ? item.closedAt : Math.min(earliestTradeAt, item.closedAt);
    }
    const availablePairs = store.scalpTradePairs().filter(key => parseScalpPairKey(key) !== null);
    if (pendingTradeWrites.length) {
      const seen = new Set(availablePairs);
      const extras: string[] = [];
      for (const item of pendingTradeWrites) {
        if (parseScalpPairKey(item.pairKey) !== null && !seen.has(item.pairKey)) {
          seen.add(item.pairKey);
          extras.push(item.pairKey);
        }
      }
      extras.sort();
      availablePairs.push(...extras);
    }

    const from = hours === 0
      ? (earliestTradeAt !== null ? Math.min(earliestTradeAt, time) : Math.max(0, time - SCALP_PROFIT_RETENTION_DAYS * 86_400_000))
      : queryFrom;

    const view: ScalpProfitView = {
      now: time,
      hours,
      from,
      to: time,
      retentionDays: SCALP_PROFIT_RETENTION_DAYS,
      symbol,
      tradesSince: scalpTradesSince,
      earliestTradeAt,
      tradesTotal: merged.total,
      pointsShown: curvePoints.length,
      downsampled,
      availablePairs,
      summary,
      points: curvePoints,
    };
    return scalpProfitCache.set(cacheKey, time, view);
  }
  function scalpConfig(body: unknown, command?: DexCommandWrite): ScalpLiveConfig | Promise<ScalpLiveConfig> {
    const trader = scalpOf();
    const current = trader.config();
    let preview: ScalpLiveConfig;
    try { preview = parseScalpLiveConfig(body, current); }
    catch (error) { return reject('invalid_params', error instanceof Error ? error.message : String(error), 400); }
    for (const [key, cfg] of Object.entries(preview.pairs)) {
      if (!cfg.enabled || current.pairs[key]?.enabled) continue;
      if (!scalpCandidateOf(key)) return reject('invalid_params', `配对 ${key} 不在当前 Binance 美股永续 ↔ Entropy 目录中`, 400);
    }
    const wantsTrading = preview.on && Object.values(preview.pairs).some(cfg => cfg.enabled);
    const seq = ++scalpConfigSaveSeq;
    const commit = () => {
      if (seq !== scalpConfigSaveSeq || liveStop.signal.aborted) return reject('busy', '剥头皮配置请求已过期，请刷新', 409);
      try {
        return trader.updateConfig(body, scalpCandidateOf, command);
      } catch (error) {
        return liveFailure(error);
      }
    };
    if (!wantsTrading) return commit();
    const read = liveKeys?.read();
    const key = read?.keys.entropy_scalp;
    if (!key) return reject('invalid_keys', '开启单边剥头皮实盘前请先录入 Entropy 剥头皮专用账户凭据');
    const accts = accountSource().accounts;
    const mainAddr = read?.keys.entropy?.address ?? accts.entropy?.address;
    const xyzAddr = read?.keys.xyz?.address ?? accts.xyz?.address;
    if ((mainAddr && mainAddr.toLowerCase() === key.address.toLowerCase())
      || (xyzAddr && xyzAddr.toLowerCase() === key.address.toLowerCase())) {
      return reject('invalid_keys', '剥头皮账户地址不能与主 Entropy / XYZ 账户相同，请先改用独立主钱包或子账户');
    }
    const check = scalpSlot.startCheck(key, anySignal([liveStop.signal], REQUEST_TIMEOUT_MS));
    return check.verified.then(() => check.current() ? commit() : check.superseded(), error => {
      if (!check.current()) return check.superseded();
      if (current.on && error instanceof EntropyAgentDenied) {
        try { trader.updateConfig({ on: false }, scalpCandidateOf); } catch { /* ignore */ }
      }
      return reject('invalid_keys', error instanceof Error ? error.message : '未能核实 Entropy 剥头皮账户授权');
    });
  }
  const scalpClose = (body: unknown, command?: DexCommandWrite) => { try { return scalpOf().manualClose(body, command); } catch (error) { return liveFailure(error); } };
  const scalpDismiss = (body: unknown, command?: DexCommandWrite) => { try { return scalpOf().dismiss(body, command); } catch (error) { return liveFailure(error); } };
  const scalpResume = (body?: unknown, command?: DexCommandWrite) => { try { return scalpOf().resume(body, command); } catch (error) { return liveFailure(error); } };

  function normalizeSettings(saved: Settings | null): Settings {
    if (!saved) return DEFAULT_SETTINGS;
    try {
      const symbols: Record<string, SymbolParams> = {};
      for (const [key, params] of Object.entries(saved.symbols ?? {})) if (parsePairKey(key)) symbols[key] = readSymbolParams(params);
      const combos = Array.isArray(saved.combos) ? COMBOS.filter(combo => saved.combos.includes(combo)) : [...DEFAULT_COMBOS];
      const custom: CustomPair[] = [];
      for (const raw of Array.isArray(saved.pairs) ? saved.pairs.slice(0, MAX_CUSTOM_PAIRS) : []) { try { custom.push(readCustomPair(raw)); } catch { /* 无效的单个手动配对丢掉 */ } }
      // global 里只取本版本认识的键：更新的版本往里加了字段再回退到这一版，不能因此丢掉整份参数。
      const global = isObject(saved.global) ? Object.fromEntries(Object.entries(saved.global).filter(([key]) => key in DEFAULT_GLOBAL)) : {};
      const auto = Array.isArray(saved.auto) ? [...new Set(saved.auto.filter(key => typeof key === 'string' && key in symbols))].sort() : [];
      return { revision: Number.isSafeInteger(saved.revision) ? saved.revision : 0, global: readGlobalParams(global), symbols, confirmed: (saved.confirmed ?? []).filter(key => parsePairKey(key)), combos, pairs: custom, auto };
    } catch (error) {
      log(`varlighter: 已保存的参数无效，改用默认值：${error instanceof Error ? error.message : String(error)}`);
      return { ...DEFAULT_SETTINGS, revision: Number.isSafeInteger(saved.revision) ? saved.revision : 0 };
    }
  }
  const storedOf = (symbol: string): SymbolParams => settings.symbols[symbol] ?? DEFAULT_SYMBOL;
  const pairOf = (key: string) => pairsByKey.get(key);
  /**
   * 一个配对当前的推荐参数（自动配置用）：统计取最近一个基线窗口（最长 72 小时）的样本，约 10 分钟重算一次（各配对错开，最多晚一分钟）；
   * 当前时段的样本够最少样本数就用它，否则用全天的，都不够或没有可成交价时没有推荐值。手续费、滑点与最低净利按当前的算，改了马上生效。
   */
  function recommendation(key: string): Omit<AutoView, 'on'> {
    const pair = pairOf(key);
    if (!pair) return { params: null, reason: '配对不在当前目录里', at: null, regime: null, samples: 0 };
    const time = now(), stored = storedOf(key), bucket = bucketOf(stored.notionalUsd);
    let cached = autoStats.get(key);
    if (!cached || time < cached.at || time - cached.at >= AUTO_REFRESH_MS + autoJitter(key) || cached.bucket !== bucket || cached.kind !== pair.kind) {
      // 两腿都是行情流的配对几秒一个样本：与基线一样约每分钟取一个（逐条定位着读，不读中间的），样本数门槛、半衰期与含 Var 的配对同口径。
      const gap = bothLive(key) ? LIVE_BASELINE_GAP_MS : 0, from = time - Math.min(settings.global.windowHours, AUTO_WINDOW_MAX_HOURS) * 3_600_000;
      const samples = gap > 0 ? store.liveRecommendationSamples(key, from, time, gap) : store.samples(key, from, time);
      let stats = symbolStats(pair.kind, samples, stored.entryBps, bucket);
      // 100k 档要完整盘口，启用前的样本没有：整个窗口都没有时先按 1k 档的成本算，开仓时的预期净利门槛仍按当时的 100k 档。
      if (bucket !== '1k' && stats.at(-1)!.costMedian === null) stats = symbolStats(pair.kind, samples, stored.entryBps, '1k');
      cached = { at: time, bucket, kind: pair.kind, stats };
      autoStats.set(key, cached);
    }
    const regime = regimeOf(pair.kind, time), fees = feesOf(pair);
    const costs = { slippageBps: settings.global.slippageBps, minNetBps: settings.global.minNetBps, aFeeBps: fees?.aFeeBps ?? 0, bFeeBps: fees?.bFeeBps ?? 0 };
    for (const item of [cached.stats.find(entry => entry.regime === regime), cached.stats.at(-1)]) {
      const params = item && item.samples >= settings.global.minSamples ? recommendParams(item, costs) : null;
      if (item && params) return { params, reason: null, at: cached.at, regime: item.regime, samples: item.samples };
    }
    const all = cached.stats.at(-1)!;
    return { params: null, reason: all.samples >= settings.global.minSamples ? '近期样本没有可成交价，算不出往返成本' : `近期样本不足（${all.samples} / ${settings.global.minSamples}）`, at: cached.at, regime: null, samples: all.samples };
  }
  /** 生效的参数：用自动配置且算得出推荐值时，入场、出场、止损与最长持有换成推荐值；算不出时仍是保存的参数（开仓由 autoPending 挡住）。 */
  const paramsOf = (symbol: string): SymbolParams => {
    const stored = storedOf(symbol), auto = autoKeys.has(symbol) ? recommendation(symbol).params : null;
    return auto ? { ...stored, ...auto } : stored;
  };
  const autoPending = (symbol: string) => autoKeys.has(symbol) && recommendation(symbol).params === null;
  /**
   * 持仓的平仓规则：自动配置沿用开仓存下的出场、止损与最长持有；自适应持仓保持止损与最长持有锁定开仓值，
   * 基础出场线随最新就绪自适应快照按方向单向收紧（只抬高不拉深），快照未就绪或已停用时回退开仓值。
   */
  const holdParams = (position: LivePosition, time = now()): SymbolParams => {
    const params = paramsOf(position.symbol), kept = position.strategy?.rules;
    if (!kept) return params;
    let exitBps = kept.exitBps;
    if (position.strategy?.arb) {
      const pair = pairOf(position.symbol);
      if (pair && isArbPair(pair.key)) {
        const snap = arbSnapshotFor(pair, time);
        if (snap.ready) {
          const dirExit = position.direction === 'a_rich' ? snap.exitBpsRich : snap.exitBpsCheap;
          if (Number.isFinite(dirExit)) exitBps = Math.max(kept.exitBps, dirExit);
        }
      }
    }
    return { ...params, exitBps, stopBps: kept.stopBps, maxHoldMinutes: kept.maxHoldMinutes };
  };
  const EMPTY_HELD_BY_PAIR = new Map<string, LivePosition[]>();
  const EMPTY_HELD = new Map<string, LivePosition>();
  /** 未结束的实盘持仓，按配对键分组（自适应多切片按开仓先后排列，其余配对至多一笔）。 */
  function heldByPair(): Map<string, LivePosition[]> {
    const active = liveTrader?.active();
    if (!active || active.length === 0) return EMPTY_HELD_BY_PAIR;
    const map = new Map<string, LivePosition[]>();
    for (let i = 0; i < active.length; i++) {
      const position = active[i]!;
      const list = map.get(position.symbol);
      if (list) list.push(position);
      else map.set(position.symbol, [position]);
    }
    for (const list of map.values()) if (list.length > 1) list.sort((x, y) => x.openedAt - y.openedAt);
    return map;
  }
  const held = (): Map<string, LivePosition> => {
    const byPair = heldByPair();
    return byPair.size === 0 ? EMPTY_HELD : new Map([...byPair].map(([key, list]) => [key, list[0]!]));
  };
  const isArbPair = (key: string): boolean => arbConfig.enabled && arbConfig.pairs.includes(key);
  const isL2BandPair = (key: string): boolean => isArbPair(key) && arbConfig.profile === 'l2_band';
  const isL2BandClip = (clip: LivePosition): boolean =>
    Boolean(clip.strategy?.l2Band || clip.strategy?.clipPolicy?.profile === 'l2_band');
  const hasL2BandHeld = (key: string, clips?: readonly LivePosition[]): boolean =>
    (clips ?? heldByPair().get(key) ?? []).some(isL2BandClip);
  const usesL2Baseline = (key: string, clips?: readonly LivePosition[]): boolean =>
    isL2BandPair(key) || hasL2BandHeld(key, clips);
  const baselineValueFor = (
    track: BaselineTracker | null | undefined,
    pair: PairInfo,
    time: number,
    clips?: readonly LivePosition[],
    regime = regimeOf(pair.kind, time),
  ): Baseline | null => {
    if (!track) return null;
    return usesL2Baseline(pair.key, clips) ? track.valueForL2(time) : track.value(regime, time);
  };
  const wantsFastDepth = (venue: VenueId): boolean => {
    if (!isHyperliquidVenue(venue)) return false;
    const activeByConfig = arbConfig.enabled && arbConfig.profile === 'l2_band'
      && arbConfig.pairs.some(key => {
        const parsed = parsePairKey(key);
        return Boolean(parsed && (parsed.a.venue === venue || parsed.b.venue === venue));
      });
    if (activeByConfig) return true;
    return (liveTrader?.active() ?? []).some(pos => isL2BandClip(pos) && (pos.a.venue === venue || pos.b.venue === venue));
  };
  /** 有实盘模块时，持仓笔数、总额与当日亏损统一以「实盘限额」为准，不再受旧版全局参数的三项重复限额二次截断；保留 paused 兜底。 */
  function liveRiskGlobal(): GlobalParams {
    if (!liveTrader) return settings.global;
    return {
      ...settings.global,
      maxOpenPositions: Number.MAX_SAFE_INTEGER,
      maxTotalNotionalUsd: Number.MAX_SAFE_INTEGER,
      dailyLossLimitUsd: Number.MAX_SAFE_INTEGER,
    };
  }
  const l2ShortVolCapFor = (snap?: AdaptiveSnapshot | null): number | undefined => {
    const mult = arbConfig.l2ShortVolMult ?? 3;
    if (!(mult > 0)) return undefined;
    const minUnwind = snap?.ready
      ? Math.min(
          snap.breakdown?.l2UnwindBandRichBps ?? snap.breakdown?.l2BandRichBps ?? Math.max(0.5, snap.entryBpsRich),
          snap.breakdown?.l2UnwindBandCheapBps ?? snap.breakdown?.l2BandCheapBps ?? Math.max(0.5, snap.entryBpsCheap),
        )
      : Math.max(0.5, arbConfig.minEntryBps - 2);
    if (!Number.isFinite(minUnwind) || minUnwind <= 0) return undefined;
    return Math.max(12, Math.round(mult * minUnwind * 10) / 10);
  };
  const arbClipPolicyFor = (forceL2 = false, l2ShortVolCapBps?: number): ArbClipPolicy => {
    const l2 = forceL2 || arbConfig.profile === 'l2_band';
    return {
      isArb: true,
      maxClipsPerPair: arbConfig.maxClipsPerPair,
      maxPairNotionalUsd: arbConfig.maxPairNotionalUsd,
      clipCooldownMs: arbConfig.clipCooldownSec * 1_000,
      inventoryMode: l2 ? 'rolling' : (arbConfig.inventoryMode ?? 'discrete'),
      profile: l2 ? 'l2_band' : (arbConfig.profile ?? 'standard'),
      l2HedgeMode: l2 ? (arbConfig.l2HedgeMode ?? 'wide_ioc') : (arbConfig.l2HedgeMode ?? 'economic'),
      ...(l2 && { l2PreSendGuard: arbConfig.l2PreSendGuard ?? true }),
      ...(l2 && l2ShortVolCapBps !== undefined && { l2ShortVolCapBps }),
    };
  };
  let closedViewCache: {
    version: string;
    closed: LivePosition[];
    arbClosed: LivePosition[];
    arbByPair: Map<string, LivePosition[]>;
  } | null = null;
  let todayNetViewCache: { version: string; day: number; net: number } | null = null;
  let arbTotalsViewCache: {
    version: string;
    day: number;
    todayNetUsd: number;
    totalNetUsd: number;
    trades: number;
    wins: number;
  } | null = null;
  const arbTelemetryCache = new Map<string, {
    version: string;
    day: number;
    validAfterExclusive: number;
    validUntilInclusive: number;
    telemetry: ArbTelemetry;
  }>();

  function closedCacheSnapshot(): {
    version: string | null;
    closed: LivePosition[];
    arbClosed: LivePosition[];
    arbByPair: Map<string, LivePosition[]>;
  } {
    const version = store.liveClosedVersion?.() ?? null;
    if (version !== null && closedViewCache && closedViewCache.version === version) {
      return closedViewCache;
    }
    const closed = store.liveClosed(400);
    const arbClosed: LivePosition[] = [];
    const arbByPair = new Map<string, LivePosition[]>();
    for (const item of closed) {
      if (item.strategy?.arb !== true) continue;
      arbClosed.push(item);
      let list = arbByPair.get(item.symbol);
      if (!list) { list = []; arbByPair.set(item.symbol, list); }
      list.push(item);
    }
    if (version !== null) {
      closedViewCache = { version, closed, arbClosed, arbByPair };
    }
    return { version, closed, arbClosed, arbByPair };
  }

  function viewTodayNetUsd(time: number): number {
    const day = dayStart(time);
    const version = store.liveClosedVersion?.() ?? null;
    if (version !== null && todayNetViewCache && todayNetViewCache.version === version && todayNetViewCache.day === day) {
      return todayNetViewCache.net;
    }
    const net = store.liveNetSince(day);
    if (version !== null) todayNetViewCache = { version, day, net };
    return net;
  }

  function viewArbTelemetry(pairKey: string, time: number, explicitClosed?: readonly LivePosition[]): ArbTelemetry {
    if (explicitClosed !== undefined) {
      return summarizeArbTelemetry(explicitClosed, pairKey, time - 86_400_000, time);
    }
    const version = store.liveClosedVersion?.() ?? null;
    const day = dayStart(time);
    if (version !== null) {
      const hit = arbTelemetryCache.get(pairKey);
      if (hit && hit.version === version && hit.day === day && time > hit.validAfterExclusive && time <= hit.validUntilInclusive) {
        return hit.telemetry;
      }
    }
    const sinceMs = time - 86_400_000;
    const pairPositions = store.liveArbClosedForSymbolSince
      ? store.liveArbClosedForSymbolSince(pairKey, sinceMs)
      : (closedCacheSnapshot().arbByPair.get(pairKey) ?? []);
    const telemetry = summarizeArbTelemetry(pairPositions, pairKey, sinceMs, time);
    if (version !== null) {
      let minIncluded = Infinity;
      for (const pos of pairPositions) {
        if (pos.closedAt === null) continue;
        const closedAt = pos.closedAt ?? pos.updatedAt;
        if (closedAt >= sinceMs && closedAt < minIncluded) minIncluded = closedAt;
      }
      arbTelemetryCache.set(pairKey, {
        version,
        day,
        validAfterExclusive: time - 1,
        validUntilInclusive: Number.isFinite(minIncluded) ? minIncluded + 86_400_000 : Infinity,
        telemetry,
      });
    }
    return telemetry;
  }

  function viewArbTotals(time: number): { todayNetUsd: number; totalNetUsd: number; trades: number; wins: number } {
    const version = store.liveClosedVersion?.() ?? null;
    const day = dayStart(time);
    if (version !== null && arbTotalsViewCache && arbTotalsViewCache.version === version && arbTotalsViewCache.day === day) {
      return {
        todayNetUsd: arbTotalsViewCache.todayNetUsd,
        totalNetUsd: arbTotalsViewCache.totalNetUsd,
        trades: arbTotalsViewCache.trades,
        wins: arbTotalsViewCache.wins,
      };
    }
    let todayNetUsd = 0, totalNetUsd = 0, trades = 0, wins = 0;
    if (store.liveArbTotals) {
      ({ todayNetUsd, totalNetUsd, trades, wins } = store.liveArbTotals(day));
    } else {
      const snap = closedCacheSnapshot();
      for (const pos of snap.arbClosed) {
        if (pos.closedAt === null) continue;
        const hasOpenFill = pos.a.qty > 0 || pos.b.qty > 0;
        if (!hasOpenFill || pos.netUsd === null || !Number.isFinite(pos.netUsd)) continue;
        totalNetUsd += pos.netUsd;
        if ((pos.closedAt ?? pos.updatedAt) >= day) todayNetUsd += pos.netUsd;
        if (pos.a.qty > 0 && pos.b.qty > 0 && pos.a.exitQty > 0 && pos.b.exitQty > 0) {
          trades++;
          if (pos.netUsd > 0) wins++;
        }
      }
    }
    if (version !== null) {
      arbTotalsViewCache = { version, day, todayNetUsd, totalNetUsd, trades, wins };
    }
    return { todayNetUsd, totalNetUsd, trades, wins };
  }

  const arbSnapshotCacheKey = (pairKey: string, l2Mode: boolean): string => l2Mode ? `${pairKey}#l2` : pairKey;

  function arbSnapshotCacheHit(pair: PairInfo, time: number, l2Mode: boolean) {
    const regime = regimeOf(pair.kind, time);
    const currentFees = feesFor(pair, settings.global, l2Mode);
    const feeKey = `${l2Mode ? 'l2' : 'std'}:${currentFees?.aFeeBps ?? 'n'}:${currentFees?.bFeeBps ?? 'n'}`;
    const pairSig = arbPairSignature(pair);
    const cacheKey = arbSnapshotCacheKey(pair.key, l2Mode);
    const hit = arbSnapshots.get(cacheKey);
    const metaValid = Boolean(
      hit
      && hit.configRev === arbConfigRev
      && hit.settingsRev === settings.revision
      && hit.feeKey === feeKey
      && hit.pairSig === pairSig
      && hit.snapshot.regime === regime,
    );
    const prevValid = metaValid && time >= hit!.at;
    const fresh = prevValid && time < hit!.expiresAt;
    return { cacheKey, regime, currentFees, feeKey, pairSig, hit, metaValid, prevValid, fresh };
  }

  function arbSnapshotFor(pair: PairInfo, time = now(), force = false, closedPositions?: readonly LivePosition[], overrideL2 = false): AdaptiveSnapshot {
    const l2Mode = overrideL2 || arbConfig.profile === 'l2_band';
    const cache = closedPositions === undefined ? arbSnapshotCacheHit(pair, time, l2Mode) : null;
    if (cache && !force && cache.fresh) {
      return cache.hit!.snapshot;
    }
    const regime = cache ? cache.regime : regimeOf(pair.kind, time);
    const currentFees = cache ? cache.currentFees : feesFor(pair, settings.global, l2Mode);
    const effectiveArbCfg = overrideL2 && arbConfig.profile !== 'l2_band'
      ? { ...arbConfig, profile: 'l2_band' as const, inventoryMode: 'rolling' as const }
      : arbConfig;
    const bucket: SizeBucket = effectiveArbCfg.clipUsd <= 1_000 ? '1k' : '100k';
    const gap = bothLive(pair.key) ? LIVE_BASELINE_GAP_MS : 0;
    const autoHours = l2Mode ? L2_BASELINE_WINDOW_HOURS : Math.min(settings.global.windowHours, AUTO_WINDOW_MAX_HOURS);
    const from = time - autoHours * 3_600_000;
    const samples = gap > 0 ? store.liveRecommendationSamples(pair.key, from, time, gap) : store.samples(pair.key, from, time);
    const refEntry = storedOf(pair.key).entryBps;
    let { regimeStats, allStats } = targetRegimeStats(pair.kind, samples, refEntry, bucket, regime);
    if (bucket !== '1k' && allStats.costMedian === null) ({ regimeStats, allStats } = targetRegimeStats(pair.kind, samples, refEntry, '1k', regime));
    const sample = latest.get(pair.key) ?? null;
    const telemetry = viewArbTelemetry(pair.key, time, closedPositions);
    const limits = liveTrader?.settings().limits;
    const snapshot = computeAdaptiveParams({
      config: effectiveArbCfg,
      pair,
      regime,
      stats: regimeStats,
      allStats,
      minSamples: settings.global.minSamples,
      fees: currentFees,
      globalCosts: { slippageBps: settings.global.slippageBps, minNetBps: settings.global.minNetBps },
      liveLimitsSlippageBps: limits?.slippageBps ?? settings.global.slippageBps,
      livePerTradeUsd: limits?.perTradeUsd ?? effectiveArbCfg.clipUsd,
      funding: { aHourly: sample?.aFunding ?? pair.a.market.fundingHourly, bHourly: sample?.bFunding ?? pair.b.market.fundingHourly },
      latestSample: sample,
      telemetry,
      previous: cache?.prevValid ? (cache.hit?.snapshot ?? null) : null,
      now: time,
    });
    if (cache) {
      const expiresAt = time + arbRefreshTtlMs(pair.key, arbConfig.refreshSec);
      arbSnapshots.set(cache.cacheKey, { at: time, expiresAt, configRev: arbConfigRev, settingsRev: settings.revision, feeKey: cache.feeKey, pairSig: cache.pairSig, snapshot });
      if (!overrideL2) {
        arbWarmQueue.delete(pair.key);
        recordArbSpark(pair.key, snapshot);
      }
    }
    return snapshot;
  }

  /** 页面用的自适应参数快照：后台循环在跑时，非活跃候选不阻塞请求线程现扫库，冷态返回 null、仅 TTL 过期的沿用同口径旧快照并入队后台补算；活跃或持仓配对当场保鲜。 */
  function arbSnapshotForView(pair: PairInfo, time: number, isActive: boolean): AdaptiveSnapshot | null {
    const cache = arbSnapshotCacheHit(pair, time, arbConfig.profile === 'l2_band');
    if (cache.fresh) return cache.hit!.snapshot;
    if (!looping || isActive) return arbSnapshotFor(pair, time);
    arbWarmQueue.add(pair.key);
    return cache.prevValid ? cache.hit!.snapshot : null;
  }
  /**
   * 实盘持仓还原成策略持仓：入场按两腿实际成交均价（B 乘乘数），两腿还没都成交时按开仓信号里的价差；
   * v0.112.0 以前开的仓没有策略读数，名义取 A 腿开仓成交额、基线取当前基线、手续费取当前的。
   */
  function strategyOf(position: LivePosition): Position {
    const saved = position.strategy, pair = pairOf(position.symbol), ratio = position.ratio;
    const aEntry = position.a.qty > 0 ? position.a.entryQuote / position.a.qty : null, bEntry = position.b.qty > 0 ? ratio * position.b.entryQuote / position.b.qty : null;
    const remaining = position.a.qty - position.a.exitQty;
    const entrySpread = aEntry !== null && bEntry !== null && aEntry > 0 && bEntry > 0 && Number.isFinite(aEntry) && Number.isFinite(bEntry)
      ? (aEntry - bEntry) / bEntry * 1e4
      : saved?.entrySpread ?? 0;
    const fees = saved ?? (pair ? feesOf(pair) : null);
    const baseline = saved?.entryBaseline ?? (pair ? baselineOf(pair, now())?.median : undefined) ?? entrySpread;
    return {
      id: position.id, symbol: position.symbol, direction: position.direction, openedAt: position.openedAt, ratio,
      qty: position.a.qty > 0 ? Math.max(0, remaining) : position.plan.qty,
      bQty: Math.max(0, position.b.qty - position.b.exitQty),
      notionalUsd: saved?.notionalUsd ?? (position.a.entryQuote > 0 ? position.a.entryQuote : position.plan.qty * position.plan.limit),
      entrySpread, entryBaseline: baseline, entryRegime: saved?.entryRegime ?? (pair ? regimeOf(pair.kind, position.openedAt) : 'all'),
      aEntry: aEntry ?? position.plan.limit, bEntry: bEntry ?? (position.plan.bLimit ?? 0) * ratio,
      estimated: (saved?.estimated ?? false) || position.a.estimated || position.b.estimated || aEntry === null || bEntry === null,
      aFeeBps: fees?.aFeeBps ?? 0, bFeeBps: fees?.bFeeBps ?? 0,
      ...(saved?.entryCostBps !== undefined && { entryCostBps: saved.entryCostBps }),
    };
  }
  const remainingNotionalOf = (position: LivePosition): number => {
    const rawNotional = position.strategy?.notionalUsd ?? (position.a.entryQuote > 0 ? position.a.entryQuote : position.plan.qty * position.plan.limit);
    const fracs: number[] = [];
    if (position.a.qty > 0) fracs.push(Math.max(0, Math.min(1, (position.a.qty - position.a.exitQty) / position.a.qty)));
    if (position.b.qty > 0) fracs.push(Math.max(0, Math.min(1, (position.b.qty - position.b.exitQty) / position.b.qty)));
    const remFrac = fracs.length ? Math.min(...fracs) : 1;
    return remFrac < 1 ? rawNotional * remFrac : rawNotional;
  };
  const signedNetNotionalOf = (clips: readonly LivePosition[]): number => {
    let net = 0;
    for (const clip of clips) {
      const sign = clip.direction === 'a_cheap' ? 1 : -1;
      net += sign * remainingNotionalOf(clip);
    }
    return net;
  };
  const liveL2BookOf = (leg: LegInfo, time = now()): { snapshot: L2BookLevels & { at: number }; updatedAt: number } | null => {
    if (!isLive(leg.venue)) return null;
    const stream = live.get(leg.venue)?.stream;
    if (!stream) return null;
    const snapshot = stream.depth(leg.market.id);
    if (!snapshot || !snapshot.bids?.length || !snapshot.asks?.length) return null;
    const updatedAt = stream.depthUpdatedAt?.(leg.market.id) ?? snapshot.at;
    const streamLagMs = stream.recentSourceLagMs?.(time);
    return {
      snapshot: {
        bids: snapshot.bids,
        asks: snapshot.asks,
        at: snapshot.at,
        ...(snapshot.src !== undefined && snapshot.src !== null && { src: snapshot.src }),
        ...(snapshot.deliveryLagMs !== undefined && snapshot.deliveryLagMs !== null && { deliveryLagMs: snapshot.deliveryLagMs }),
        ...(streamLagMs !== undefined && streamLagMs !== null && { streamLagMs }),
      },
      updatedAt,
    };
  };
  /** 过期 L2 帧安静过滤：最新 BBO（含同毫秒已推进帧）严格劣于当前 L2 一档时视为脏帧静默跳过，避免用旧 L2 伪穿档发单。 */
  const isStaleBookVsTop = (
    leg: LegInfo,
    book: { snapshot: { bids: readonly (readonly [number, number])[]; asks: readonly (readonly [number, number])[]; at: number }; updatedAt: number },
    sell: boolean,
    time: number,
  ): boolean => {
    const stream = isLive(leg.venue) ? live.get(leg.venue)?.stream : undefined;
    const top = stream?.topAt(leg.market.id, time) ?? null;
    if (!top || top.at < book.updatedAt) return false;
    const levels = sell ? book.snapshot.bids : book.snapshot.asks;
    if (!levels.length) return false;
    const bookPx = levels[0]![0];
    return sell ? top.bid < bookPx - 1e-12 : top.ask > bookPx + 1e-12;
  };
  const syntheticSpreadFromL2Plan = (pair: PairInfo, sample: Sample, l2Plan: L2BandPlan) => {
    const aBid = l2Plan.direction === 'a_rich' ? l2Plan.aAvgPx : sample.aBid0;
    const aAsk = l2Plan.direction === 'a_cheap' ? l2Plan.aAvgPx : sample.aAsk0;
    const bBidPx = l2Plan.direction === 'a_cheap' ? l2Plan.bAvgPx : sample.bBid0;
    const bAskPx = l2Plan.direction === 'a_rich' ? l2Plan.bAvgPx : sample.bAsk0;
    const bBid = pair.ratio * bBidPx;
    const bAsk = pair.ratio * bAskPx;
    const bMid = (bBid + bAsk) / 2;
    const aMid = (aBid + aAsk) / 2;
    return {
      mid: (aMid / bMid - 1) * 1e4,
      sellA: (aBid - bAsk) / bMid * 1e4,
      buyA: (aAsk - bBid) / bMid * 1e4,
      estimated: false,
      prices: { aBid, aAsk, bBid, bAsk, bMid },
    };
  };
  /** 这个配对会不会开实盘：总览启用或纳入自适应套利、实盘总开关开着且勾选了这个配对、两腿都是下单场所。 */
  function tradable(pair: PairInfo, params: SymbolParams): boolean {
    if (!liveTrader || (!params.enabled && !isArbPair(pair.key)) || pair.a.venue === 'var' || pair.b.venue === 'var') return false;
    const current = liveTrader.settings();
    return current.on && current.pairs.includes(pair.key);
  }
  const eligible = (pair: PairInfo | undefined) => !!pair && pair.identity !== 'mismatch' && (pair.identity === 'verified' || settings.confirmed.includes(pair.key));
  const legsOfKey = (key: string): string[] => { const parsed = parsePairKey(key); return parsed ? [legKey(parsed.a), legKey(parsed.b)] : []; };
  /** 这个配对的某条腿已在另一个配对持仓（场所按代码合并持仓，两笔反向会互相抵消）。 */
  const legBusy = (pair: PairInfo, open: Iterable<string>) => { const legs = new Set([legKey(pair.a), legKey(pair.b)]); return [...open].some(key => key !== pair.key && legsOfKey(key).some(leg => legs.has(leg))); };
  const marketsOf = (venue: VenueId): MarketSpec[] => venue === 'var' ? [...varMarkets.values()] : live.get(venue)!.markets;
  const marketOf = (leg: Leg): MarketSpec | undefined => leg.venue === 'var' ? varMarkets.get(leg.symbol) : live.get(leg.venue)!.bySymbol.get(leg.symbol);
  /** 用到的场所：开着的组合与手动配对的两腿，外加剥头皮有持仓或启用配对所用到的场所。 */
  function usedVenues(): Set<VenueId> {
    const used = new Set<VenueId>();
    for (const combo of settings.combos) for (const venue of comboVenues(combo)) used.add(venue);
    for (const custom of settings.pairs) { used.add(custom.a.venue); used.add(custom.b.venue); }
    if (scalpTrader) {
      for (const pos of scalpTrader.active()) {
        if (pos.leadVenue !== 'binance' && isLive(pos.leadVenue)) used.add(pos.leadVenue);
        used.add('entropy');
      }
      const scalpCfg = scalpTrader.config();
      const hasEnabled = scalpCfg.on && Object.values(scalpCfg.pairs).some(cfg => cfg.enabled);
      if (hasEnabled || Boolean(liveKeys?.read().keys.entropy_scalp) || scalpBrowsed) {
        used.add('entropy');
      }
    }
    for (const venue of makerEngine?.usedVenues() ?? []) used.add(venue);
    return used;
  }
  const hlFeeSnapshotFor = (venue: VenueId) => {
    if (!isHyperliquidVenue(venue)) return null;
    const keys = liveKeys?.read().keys;
    const accounts = accountSource().accounts;
    const addr = venue === 'xyz'
      ? (keys?.xyz?.address ?? accounts.xyz?.address ?? keys?.entropy?.address ?? accounts.entropy?.address ?? null)
      : (keys?.entropy?.address ?? accounts.entropy?.address ?? null);
    if (!addr) return null;
    try {
      const snap = store.latestEntropyFeeSnapshot(entropyAccountHashOf(addr));
      return snap && snap.userCrossRate !== null ? snap : null;
    } catch {
      return null;
    }
  };
  /**
   * 单腿手续费（基点）：
   * - `l2_band` 下的 Hyperliquid 场所（`entropy` / `xyz`）取交易所实扣毛费（`userFees` 快照优先，回退目录 `takerFeeBps`），
   *   不把预期返佣（如默认 `entropyFeeBps = 0.2`）折入轨道门槛、发包前校验与账面扣费；目录未知时回退 `legFeeBps`。
   * - 其余档位或非 HL 场所沿用 `legFeeBps`（手动值优先，其次目录）。
   */
  function legFeeFor(venue: VenueId, catalogBps: number | null, globalParams: GlobalParams = settings.global, l2Band = false): number | null {
    if (l2Band && isHyperliquidVenue(venue)) {
      // xyzFeeBps 默认为 null，用户显式填写时尊重手动值；entropyFeeBps 默认 0.2 含返佣预期，l2_band 下改取交易所实扣毛费，未知时 fail-closed 返回 null 不回退返佣默认费率（§72.2）。
      if (venue === 'xyz' && globalParams.xyzFeeBps !== null) return globalParams.xyzFeeBps;
      const ex = entropyExchangeFeeBps(catalogBps, hlFeeSnapshotFor(venue));
      return ex ? Math.round(ex.feeBps * 1e6) / 1e6 : null;
    }
    return legFeeBps(globalParams, venue, catalogBps);
  }
  function feesFor(pair: PairInfo, globalParams: GlobalParams = settings.global, l2Band = isL2BandPair(pair.key) || hasL2BandHeld(pair.key)): LegFees | null {
    const a = legFeeFor(pair.a.venue, pair.a.market.takerFeeBps, globalParams, l2Band);
    const b = legFeeFor(pair.b.venue, pair.b.market.takerFeeBps, globalParams, l2Band);
    return a === null || b === null ? null : { aFeeBps: a, bFeeBps: b };
  }
  /** 两腿手续费：`l2_band` 启用配对或存量 `l2_band` 持仓采用 HL 实扣毛费，其余手动值优先、其次目录；任一腿取不到为 null。 */
  function feesOf(pair: PairInfo): LegFees | null {
    return feesFor(pair, settings.global, isL2BandPair(pair.key) || hasL2BandHeld(pair.key));
  }
  /** 双腿策略与持仓涉及的配对键（不含仅剥头皮启用，以免剥头皮抢占双腿 l2Book 盘口槽位）。 */
  const twoLegActiveKeys = (): Set<string> => new Set([
    ...held().keys(),
    ...Object.entries(settings.symbols).filter(([, params]) => params.enabled).map(([key]) => key),
    ...(arbConfig.enabled ? arbConfig.pairs : []),
  ]);
  /** 剥头皮正在使用的配对（持仓中，或总开关开着且已启用）。 */
  const scalpActiveKeys = (): string[] => {
    if (!scalpTrader) return [];
    const cfg = scalpTrader.config();
    const enabled = cfg.on ? Object.entries(cfg.pairs).filter(([, p]) => p.enabled).map(([k]) => k) : [];
    return [...new Set([...scalpTrader.active().map(pos => pos.pairKey), ...enabled])];
  };
  /** 只让 Binance 剥头皮行情流订阅当前实盘活跃或持仓中的标的；无实盘标的时保持 0 条 WS 连接。 */
  function syncScalpFeedTargets(): void {
    const keys = scalpActiveKeys();
    const heldBinance = (scalpTrader?.active() ?? [])
      .filter(pos => pos.leadVenue === 'binance' && typeof pos.leadSymbol === 'string' && pos.leadSymbol.length > 0)
      .map(pos => pos.leadSymbol);
    binanceScalpFeed.setActivePairs(keys, heldBinance);
  }
  syncScalpFeedTargets();
  /** 已启用、纳入自适应套利、纳入单边剥头皮或有实盘持仓的配对键（用于采集；逐笔录制只在迁移名单与归属 Var 按量询价时用它，见第 50 节）。 */
  const activeKeys = (): Set<string> => new Set([
    ...twoLegActiveKeys(),
    ...scalpActiveKeys(),
  ]);

  /** 自适应套利活跃或有实盘持仓的配对键（后台预热与临期预刷新优先保障）。 */
  const arbActiveKeys = (): Set<string> => new Set([
    ...(arbConfig.enabled ? arbConfig.pairs : []),
    ...held().keys(),
  ]);
  const isArbActiveKey = (key: string): boolean =>
    (arbConfig.enabled && arbConfig.pairs.includes(key)) || held().has(key);

  function rebuildPairs(): void {
    const built: PairInfo[] = [];
    for (const combo of settings.combos) {
      const [a, b] = comboVenues(combo), aMarkets = marketsOf(a), bMarkets = marketsOf(b);
      if (aMarkets.length && bMarkets.length) built.push(...comboPairs(combo, aMarkets, bMarkets));
    }
    const keys = new Set(built.map(pair => pair.key));
    for (const custom of settings.pairs) {
      const a = marketOf(custom.a), b = marketOf(custom.b), info = a && b ? customPairInfo(custom, a, b) : null;
      if (info && !keys.has(info.key)) { built.push(info); keys.add(info.key); }
    }
    pairs = sortPairs(built);
    pairsByKey = new Map(pairs.map(pair => [pair.key, pair]));
    // 只失效规格/费率/growthMode 实际变化或增删的配对缓存，避免 60s Var 轮询与 10m 目录刷新整表抖动（docs/dexspread.md 第 78 节）。
    const nextSigs = new Map<string, string>();
    for (const pair of pairs) {
      if (pair.a.venue !== 'var' && pair.b.venue !== 'var' && pair.identity !== 'mismatch') {
        nextSigs.set(pair.key, arbPairSignature(pair));
      }
    }
    for (const [key, prevSig] of arbPairSigs) {
      if (nextSigs.get(key) !== prevSig) invalidateArbPair(key);
    }
    for (const key of nextSigs.keys()) {
      if (!arbPairSigs.has(key)) invalidateArbPair(key);
    }
    arbPairSigs = nextSigs;
    pushPairs = new Map();
    for (const pair of pairs) {
      if (pair.identity === 'mismatch' || !isLive(pair.a.venue) || !isLive(pair.b.venue)) continue;
      for (const leg of [pair.a, pair.b]) { const key = `${leg.venue}:${leg.market.id}`; pushPairs.set(key, [...pushPairs.get(key) ?? [], pair]); }
    }
    // 重启后参数与持仓先于配对就有了：配对一建好就补上要订阅盘口的腿与 Hyperliquid 要订阅的市场。
    stateViewRev++;
    makerEngine?.rebuildCandidates();
    syncMakerFeedTargets();
    updateDepth();
    syncHyperliquidMarkets();
    queueActiveBaselines();
    if (looping) queueActiveArbSnapshots(now());
  }

  /** 基线跟踪器：首次用到时从库里预热最近一个窗口的样本。窗口或最少样本改了就全部重建。 */
  function touchTracker(key: string, value: BaselineTracker): BaselineTracker {
    trackers.delete(key);
    trackers.set(key, value);
    return value;
  }
  function trimInactiveTrackers(): void {
    if (trackers.size <= INACTIVE_TRACKER_LIMIT) return;
    const active = activeKeys();
    let inactive = 0;
    for (const key of trackers.keys()) if (!active.has(key)) inactive++;
    if (inactive <= INACTIVE_TRACKER_LIMIT) return;
    for (const key of trackers.keys()) {
      if (active.has(key)) continue;
      trackers.delete(key);
      if (--inactive <= INACTIVE_TRACKER_LIMIT) break;
    }
  }
  const l2WarmedTrackers = new WeakSet<BaselineTracker>();
  const trackerValidFor = (pair: PairInfo, found: BaselineTracker | undefined): found is BaselineTracker =>
    Boolean(found && found.kind === pair.kind && (!usesL2Baseline(pair.key) || l2WarmedTrackers.has(found)));
  function tracker(pair: PairInfo): BaselineTracker {
    const found = trackers.get(pair.key);
    // 手动配对删了再按同键加回、类别改了，或刚切入 l2_band 尚未扫够 72h 时重建。
    return trackerValidFor(pair, found) ? touchTracker(pair.key, found) : buildTracker(pair);
  }
  /** 从库里预热一个配对的基线：只读基线用到的列；两腿都是行情流的配对约每分钟才计一条，逐条定位着读、不读中间的。 */
  function buildTracker(pair: PairInfo): BaselineTracker {
    const windowMs = settings.global.windowHours * 3_600_000, gap = bothLive(pair.key) ? LIVE_BASELINE_GAP_MS : 0;
    const scanWindowMs = usesL2Baseline(pair.key) ? Math.max(windowMs, L2_BASELINE_WINDOW_MS) : windowMs;
    const built = new BaselineTracker(pair.kind, windowMs, settings.global.minSamples, gap), time = now();
    if (scanWindowMs >= L2_BASELINE_WINDOW_MS) l2WarmedTrackers.add(built);
    store.baselineScan(pair.key, time - scanWindowMs, time, gap, point => built.push(point));
    if (bothLive(pair.key) && !lastLiveAt.has(pair.key)) {
      const prev = store.latest(pair.key);
      if (prev) lastLiveAt.set(pair.key, prev.t);
    }
    touchTracker(pair.key, built);
    trimInactiveTrackers();
    warmQueue.delete(pair.key);
    stateViewRev++;
    return built;
  }
  function queueActiveBaselines(): void {
    for (const key of activeKeys()) {
      const pair = pairOf(key);
      if (!pair || trackerValidFor(pair, trackers.get(key)) || isWarmBackedOff('tracker', key)) continue;
      warmQueue.add(key);
    }
  }
  function queueActiveArbSnapshots(time = now()): void {
    const l2Mode = arbConfig.profile === 'l2_band';
    for (const key of arbActiveKeys()) {
      const pair = pairOf(key);
      if (!pair || pair.a.venue === 'var' || pair.b.venue === 'var' || pair.identity === 'mismatch' || isWarmBackedOff('arb', key)) continue;
      const cache = arbSnapshotCacheHit(pair, time, l2Mode);
      const ttlMs = arbRefreshTtlMs(pair.key, arbConfig.refreshSec);
      const leadMs = Math.min(30_000, Math.floor(ttlMs * 0.2));
      if (!cache.fresh || cache.hit!.expiresAt - time <= leadMs) arbWarmQueue.add(pair.key);
    }
  }
  function yieldAfterWarm(delayMs: number): Promise<void> {
    if (delayMs <= 0) return new Promise(resolve => setImmediate(resolve));
    return new Promise(resolve => {
      const timer = setTimeout(resolve, delayMs);
      timer.unref?.();
    });
  }
  /** 页面用的基线：后台循环在跑时不在请求里现读库，没预热的排队交给循环分批做，这次返回 null（页面标「预热中」）。 */
  function trackerForView(pair: PairInfo): BaselineTracker | null {
    const found = trackers.get(pair.key);
    if (trackerValidFor(pair, found)) return touchTracker(pair.key, found);
    if (!looping) return buildTracker(pair);
    warmQueue.add(pair.key);
    return null;
  }
  async function warmTrackerAsync(pair: PairInfo, runner: WarmRunner, stopped: () => boolean): Promise<void> {
    const pairKey = pair.key;
    const sentKind = pair.kind;
    const sentPairSig = arbPairSignature(pair);
    const sentWindowHours = settings.global.windowHours;
    const sentMinSamples = settings.global.minSamples;
    const windowMs = sentWindowHours * 3_600_000;
    const sentGap = bothLive(pairKey) ? LIVE_BASELINE_GAP_MS : 0;
    const sentL2 = usesL2Baseline(pairKey);
    const scanWindowMs = sentL2 ? Math.max(windowMs, L2_BASELINE_WINDOW_MS) : windowMs;
    const sentL2Warmed = scanWindowMs >= L2_BASELINE_WINDOW_MS;
    const sentDroppedAt = trackerDroppedAt.get(pairKey) ?? -Infinity;
    const sentTime = now();
    const readLastLiveAt = bothLive(pairKey) && !lastLiveAt.has(pairKey);
    let result;
    try {
      result = await runner.buildTracker({
        pairKey,
        kind: sentKind,
        windowMs,
        scanWindowMs,
        minSamples: sentMinSamples,
        gapMs: sentGap,
        time: sentTime,
        readLastLiveAt,
      });
    } catch (error) {
      if (!stopped() && running) {
        noteWarmFailure('tracker', pairKey);
        warmQueue.add(pairKey);
        log(`varlighter: 后台预热基线失败 ${pairKey}：${message(error)}`);
      }
      return;
    }
    if (!result) {
      if (!stopped() && running) {
        noteWarmFailure('tracker', pairKey);
        warmQueue.add(pairKey);
      }
      return;
    }
    if (stopped() || !running) return;
    // L089 代次校验：任一影响基线口径的元数据或 dropTracker 代次在途变化，丢弃迟到结果。
    const pairNow = pairOf(pairKey);
    if (!pairNow || pairNow.kind !== sentKind || arbPairSignature(pairNow) !== sentPairSig) return;
    const gapNow = bothLive(pairKey) ? LIVE_BASELINE_GAP_MS : 0;
    if (
      settings.global.windowHours !== sentWindowHours
      || settings.global.minSamples !== sentMinSamples
      || gapNow !== sentGap
      || (trackerDroppedAt.get(pairKey) ?? -Infinity) !== sentDroppedAt
      || (usesL2Baseline(pairKey) && !sentL2Warmed)
      || trackerValidFor(pairNow, trackers.get(pairKey))
    ) return;
    let built: BaselineTracker;
    try {
      built = restoreBaselineTracker(result.tracker);
    } catch (error) {
      noteWarmFailure('tracker', pairKey);
      warmQueue.add(pairKey);
      log(`varlighter: 后台预热基线还原失败 ${pairKey}：${message(error)}`);
      return;
    }
    // 追平 Worker 扫描起点之后主线程已落库的新样本；若在途超过 1 条，gapMs 下仅补最新 1 条，避免主线程回扫数据库（其余由后续推送/采样与 minGapMs 门控维持）。
    const latestSample = latest.get(pairKey);
    if (latestSample && latestSample.t > result.time) built.push(latestSample);
    if (result.l2Warmed) l2WarmedTrackers.add(built);
    if (readLastLiveAt && !lastLiveAt.has(pairKey) && result.lastLiveAt !== null) {
      lastLiveAt.set(pairKey, result.lastLiveAt);
    }
    clearWarmFailure('tracker', pairKey);
    touchTracker(pairKey, built);
    trimInactiveTrackers();
    warmQueue.delete(pairKey);
    stateViewRev++;
  }
  async function warmArbSnapshotAsync(pair: PairInfo, runner: WarmRunner, sentAt: number, stopped: () => boolean): Promise<void> {
    const pairKey = pair.key;
    const sentL2Mode = arbConfig.profile === 'l2_band';
    const cache = arbSnapshotCacheHit(pair, sentAt, sentL2Mode);
    const sentConfigRev = arbConfigRev;
    const sentSettingsRev = settings.revision;
    const sentFeeKey = cache.feeKey;
    const sentPairSig = cache.pairSig;
    const sentRegime = cache.regime;
    const sentGap = bothLive(pairKey) ? LIVE_BASELINE_GAP_MS : 0;
    const sentAutoHours = sentL2Mode ? L2_BASELINE_WINDOW_HOURS : Math.min(settings.global.windowHours, AUTO_WINDOW_MAX_HOURS);
    const sentFrom = sentAt - sentAutoHours * 3_600_000;
    const sentRefEntry = storedOf(pairKey).entryBps;
    const sentBucket: SizeBucket = arbConfig.clipUsd <= 1_000 ? '1k' : '100k';
    let result;
    try {
      result = await runner.buildArbSnapshot({
        pairKey,
        kind: pair.kind,
        l2Mode: sentL2Mode,
        regime: sentRegime,
        from: sentFrom,
        to: sentAt,
        gapMs: sentGap,
        refEntryBps: sentRefEntry,
        bucket: sentBucket,
      });
    } catch (error) {
      if (!stopped() && running) {
        noteWarmFailure('arb', pairKey);
        arbWarmQueue.add(pairKey);
        log(`varlighter: 后台预热自适应参数失败 ${pairKey}：${message(error)}`);
      }
      return;
    }
    if (!result) {
      if (!stopped() && running) {
        noteWarmFailure('arb', pairKey);
        arbWarmQueue.add(pairKey);
      }
      return;
    }
    if (stopped() || !running) return;
    // L089 代次校验：任一配置/设置/费率/规格/时段/时钟回拨变化，丢弃迟到结果，不覆盖新快照。
    const pairNow = pairOf(pairKey);
    const nowTime = now();
    if (
      !pairNow
      || pairNow.a.venue === 'var'
      || pairNow.b.venue === 'var'
      || pairNow.identity === 'mismatch'
      || nowTime < sentAt
      || arbConfigRev !== sentConfigRev
      || settings.revision !== sentSettingsRev
      || (arbConfig.profile === 'l2_band') !== sentL2Mode
    ) return;
    const cacheNow = arbSnapshotCacheHit(pairNow, nowTime, sentL2Mode);
    if (
      cacheNow.feeKey !== sentFeeKey
      || cacheNow.pairSig !== sentPairSig
      || cacheNow.regime !== sentRegime
    ) return;
    const sample = latest.get(pairNow.key) ?? null;
    const telemetry = viewArbTelemetry(pairNow.key, nowTime);
    const limits = liveTrader?.settings().limits;
    const snapshot = computeAdaptiveParams({
      config: arbConfig,
      pair: pairNow,
      regime: sentRegime,
      stats: result.regimeStats,
      allStats: result.allStats,
      minSamples: settings.global.minSamples,
      fees: cacheNow.currentFees,
      globalCosts: { slippageBps: settings.global.slippageBps, minNetBps: settings.global.minNetBps },
      liveLimitsSlippageBps: limits?.slippageBps ?? settings.global.slippageBps,
      livePerTradeUsd: limits?.perTradeUsd ?? arbConfig.clipUsd,
      funding: { aHourly: sample?.aFunding ?? pairNow.a.market.fundingHourly, bHourly: sample?.bFunding ?? pairNow.b.market.fundingHourly },
      latestSample: sample,
      telemetry,
      previous: cacheNow.prevValid ? (cacheNow.hit?.snapshot ?? null) : null,
      now: nowTime,
    });
    const expiresAt = sentAt + arbRefreshTtlMs(pairNow.key, arbConfig.refreshSec);
    arbSnapshots.set(cacheNow.cacheKey, {
      at: sentAt,
      expiresAt,
      configRev: arbConfigRev,
      settingsRev: settings.revision,
      feeKey: cacheNow.feeKey,
      pairSig: cacheNow.pairSig,
      snapshot,
    });
    clearWarmFailure('arb', pairNow.key);
    arbWarmQueue.delete(pairNow.key);
    recordArbSpark(pairNow.key, snapshot);
    stateViewRev++;
  }
  /** 统一后台串行预热：活跃基线 → 活跃自适应（含临期预刷新）→ 冷候选基线 → 冷候选自适应；文件库且循环中走只读 Worker 隔离主循环并尊重失败退避。 */
  async function warmBackground(stopped: () => boolean): Promise<void> {
    while ((warmQueue.size || arbWarmQueue.size) && !stopped()) {
      const runner = getWarmRunner();
      const active = activeKeys();
      const arbActive = arbActiveKeys();
      let delayMs = 0;
      let progressed = false;
      let baselineKey: string | null = null;
      for (const candidate of warmQueue) if (active.has(candidate) && !isWarmBackedOff('tracker', candidate)) { baselineKey = candidate; break; }
      if (baselineKey !== null) {
        progressed = true;
        warmQueue.delete(baselineKey);
        const pair = pairOf(baselineKey);
        if (pair && !trackerValidFor(pair, trackers.get(baselineKey))) {
          if (runner) await warmTrackerAsync(pair, runner, stopped);
          else buildTracker(pair);
        }
      } else {
        let arbKey: string | null = null;
        for (const candidate of arbWarmQueue) if (arbActive.has(candidate) && !isWarmBackedOff('arb', candidate)) { arbKey = candidate; break; }
        if (arbKey !== null) {
          progressed = true;
          arbWarmQueue.delete(arbKey);
          const pair = pairOf(arbKey);
          if (pair && pair.a.venue !== 'var' && pair.b.venue !== 'var' && pair.identity !== 'mismatch') {
            const t = now();
            const cache = arbSnapshotCacheHit(pair, t, arbConfig.profile === 'l2_band');
            const ttlMs = arbRefreshTtlMs(pair.key, arbConfig.refreshSec);
            const leadMs = Math.min(30_000, Math.floor(ttlMs * 0.2));
            if (!cache.fresh || cache.hit!.expiresAt - t <= leadMs) {
              if (runner) await warmArbSnapshotAsync(pair, runner, t, stopped);
              else arbSnapshotFor(pair, t, true);
              delayMs = ARB_WARM_YIELD_MS;
            }
          }
        } else {
          let coldBaselineKey: string | null = null;
          for (const candidate of warmQueue) if (!isWarmBackedOff('tracker', candidate)) { coldBaselineKey = candidate; break; }
          if (coldBaselineKey !== null) {
            progressed = true;
            warmQueue.delete(coldBaselineKey);
            const pair = pairOf(coldBaselineKey);
            if (pair && !trackerValidFor(pair, trackers.get(coldBaselineKey))) {
              if (runner) await warmTrackerAsync(pair, runner, stopped);
              else buildTracker(pair);
            }
          } else {
            let coldArbKey: string | null = null;
            for (const candidate of arbWarmQueue) if (!isWarmBackedOff('arb', candidate)) { coldArbKey = candidate; break; }
            if (coldArbKey !== null) {
              progressed = true;
              arbWarmQueue.delete(coldArbKey);
              const pair = pairOf(coldArbKey);
              if (pair && pair.a.venue !== 'var' && pair.b.venue !== 'var' && pair.identity !== 'mismatch') {
                const t = now();
                const cache = arbSnapshotCacheHit(pair, t, arbConfig.profile === 'l2_band');
                if (!cache.fresh) {
                  if (runner) await warmArbSnapshotAsync(pair, runner, t, stopped);
                  else arbSnapshotFor(pair, t, true);
                  delayMs = ARB_WARM_YIELD_MS;
                }
              }
            }
          }
        }
      }
      if (!progressed) break;
      if (hasRunnableWarm() && !stopped()) {
        await yieldAfterWarm(delayMs);
      }
    }
  }
  /** 判断出错后丢掉这个配对的基线，下次用到时从库里重建；同一个配对一分钟最多一次。 */
  function dropTracker(key: string, time: number): void {
    if (Math.abs(time - (trackerDroppedAt.get(key) ?? -Infinity)) < TRACKER_REBUILD_MS) return;
    trackerDroppedAt.set(key, time);
    trackers.delete(key);
    stateViewRev++;
  }
  function noteBlocked(key: string, at: number, reason: string): void {
    lastBlockedByPair.delete(key);
    lastBlockedByPair.set(key, { at, reason });
    if (lastBlockedByPair.size > LAST_BLOCKED_MAX) lastBlockedByPair.delete(lastBlockedByPair.keys().next().value!);
  }

  /** 订阅完整盘口的腿：先保障双腿持仓/启用（1–2级），再分配预测挂单持仓/启用（3–4级），余量给逐笔录制，每场所至多 MAX_DEPTH_MARKETS 条。 */
  function updateDepth(): void {
    // 有持仓的配对排在前面：腿数到上限时先保住持仓腿的 l2Book 盘口；剥头皮只读一档行情，不挤占 l2Book 槽位。
    const open = held(), depthActive = [...twoLegActiveKeys()].sort((x, y) => Number(open.has(y)) - Number(open.has(x)) || (x < y ? -1 : x > y ? 1 : 0));
    const makerTargets = makerEngine?.activeDepthTargets() ?? [];
    for (const runtime of live.values()) {
      const wanted = new Map<string, LegInfo>();
      for (const key of depthActive) {
        const pair = pairOf(key);
        for (const leg of pair ? [pair.a, pair.b] : []) if (leg.venue === runtime.venue && wanted.size < MAX_DEPTH_MARKETS) wanted.set(legKey(leg), leg);
      }
      for (const [key, entry] of runtime.depth) if (wanted.get(key)?.market.id !== entry.leg.market.id) runtime.depth.delete(key);
      for (const [key, leg] of wanted) if (!runtime.depth.has(key)) runtime.depth.set(key, { leg, at: null, error: null });
      const subscribed = new Map([...runtime.depth.values()].map(({ leg }) => [leg.market.id, leg.market.coin ?? (isHyperliquidVenue(leg.venue) ? hyperliquidCoinOf(leg.venue, leg.symbol) : leg.symbol)]));
      // 预测挂单持仓与启用配对（3–4 级）：只在尚有空槽时接入对应腿，优先保住持仓配对。
      for (const mt of makerTargets) {
        if (subscribed.size >= MAX_DEPTH_MARKETS) break;
        if (runtime.venue === mt.hedgeVenue) {
          const market = runtime.bySymbol.get(mt.hedgeSymbol);
          if (market && !subscribed.has(market.id)) subscribed.set(market.id, market.coin ?? market.symbol);
        } else if (runtime.venue === mt.slowVenue && isHyperliquidVenue(runtime.venue)) {
          const market = runtime.bySymbol.get(mt.slowSymbol);
          if (market && !subscribed.has(market.id)) subscribed.set(market.id, market.coin ?? hyperliquidCoinOf(runtime.venue, market.symbol));
        }
      }
      nonRecordingDepthCount.set(runtime.venue, subscribed.size);
      // 逐笔录制（第 50 节）：Lighter 场所的一档要订完整盘口与 ticker 才有逐笔精度。实盘的腿先占名额，
      // 录制名单里的币种按名单顺序用剩下的；排不上的仍按全市场行情（约每秒一批）录。Hyperliquid 的一档来自 bbo，不占盘口。
      if (!isHyperliquidVenue(runtime.venue)) {
        for (const market of recording.markets(runtime.venue)) {
          if (subscribed.size >= MAX_DEPTH_MARKETS) break;
          if (!subscribed.has(market.id)) subscribed.set(market.id, market.coin ?? market.symbol);
        }
      }
      const nextIds = new Set(subscribed.keys());
      if (!isHyperliquidVenue(runtime.venue)) {
        // 先给口径要变的录制腿标断点，再改订阅：退订时行情流会同步推一条全市场行情价。
        for (const id of runtime.tickIds) if (!nextIds.has(id)) recording.depthChanging(runtime.venue, id, false);
        for (const id of nextIds) if (!runtime.tickIds.has(id)) recording.depthChanging(runtime.venue, id, true);
      }
      runtime.tickIds = nextIds;
      runtime.stream?.setDepthMarkets(subscribed);
      if (isHyperliquidVenue(runtime.venue)) {
        const tradeMarkets = new Map<number, string>();
        for (const mt of makerTargets) {
          if (mt.slowVenue !== runtime.venue) continue;
          const market = runtime.bySymbol.get(mt.slowSymbol);
          if (market && subscribed.has(market.id)) {
            tradeMarkets.set(market.id, market.coin ?? hyperliquidCoinOf(runtime.venue, market.symbol));
          }
        }
        runtime.stream?.setTradeMarkets?.(tradeMarkets);
      }
      runtime.stream?.setFastDepth?.(wantsFastDepth(runtime.venue));
    }
    if (hlMainRuntime.stream) {
      const hlSubscribed = new Map<number, string>();
      for (const mt of makerTargets) {
        if (hlSubscribed.size >= MAX_DEPTH_MARKETS) break;
        if (mt.slowVenue !== 'hl') continue;
        const market = hlMainRuntime.bySymbol.get(mt.slowSymbol);
        if (market && !hlSubscribed.has(market.id)) hlSubscribed.set(market.id, market.coin ?? market.symbol);
      }
      hlMainRuntime.tickIds = new Set(hlSubscribed.keys());
      hlMainRuntime.stream.setDepthMarkets(hlSubscribed);
      hlMainRuntime.stream.setTradeMarkets?.(hlSubscribed);
    }
    recording.syncLegs();
  }
  /** Hyperliquid 行情流（Entropy / XYZ）各自订阅配对与剥头皮、预测挂单用到的市场。 */
  function syncHyperliquidMarkets(target?: HyperliquidVenue): void {
    const venues: readonly HyperliquidVenue[] = target ? [target] : ['entropy', 'xyz'];
    for (const venue of venues) {
      const runtime = live.get(venue)!;
      const stream = runtime.stream;
      if (!(stream instanceof HyperliquidStream)) continue;
      const coins = new Map<number, string>();
      for (const pair of pairs) for (const leg of [pair.a, pair.b]) {
        if (leg.venue === venue && pair.identity !== 'mismatch') coins.set(leg.market.id, leg.market.coin ?? hyperliquidCoinOf(venue, leg.symbol));
      }
      // 录制名单里的币种不在任何配对里时也要订一档（第 50 节）。
      for (const market of recording.markets(venue)) coins.set(market.id, market.coin ?? hyperliquidCoinOf(venue, market.symbol));
      if (venue === 'entropy') {
        for (const t of binanceScalpFeed.targets()) {
          const market = runtime.bySymbol.get(t.entropySymbol);
          if (market) coins.set(market.id, market.coin ?? hyperliquidCoinOf('entropy', market.symbol));
        }
        for (const pos of scalpTrader?.active() ?? []) {
          if (pos.leadVenue === 'binance') coins.set(pos.entropyMarketId, pos.entropySymbol);
        }
      }
      for (const sym of makerEngine?.activeSlowSymbols(venue) ?? []) {
        const market = runtime.bySymbol.get(sym);
        if (market) coins.set(market.id, market.coin ?? hyperliquidCoinOf(venue, market.symbol));
      }
      stream.setMarkets(coins);
    }
  }
  /** 按需启停 Hyperliquid 主盘永续（hl）单 Hub 行情流（供 M2 预测挂单 hl 慢腿消费）。 */
  function syncHlMainStream(): void {
    const want = running && !liveStop.signal.aborted && Boolean(makerEngine?.usedHlMain());
    if (want && !hlMainRuntime.stream) {
      const s = createHyperliquidStream({
        venue: 'hl',
        hub: hlHub,
        connect: openPublic,
        now,
        monoNow,
        log,
        fastDepth: true,
        onDepth: (id, snapshot) => {
          if (!running) return;
          makerEngine?.onVenueDepth('hl', id, snapshot, hlMainRuntime.stream?.medianLagMs() ?? null);
        },
        onTrades: (id, trades) => {
          if (!running) return;
          makerEngine?.onSlowVenueTrades('hl', id, trades);
        },
      });
      hlMainRuntime.stream = s;
      s.start();
    }
    if (want && hlMainRuntime.stream) {
      const coins = new Map<number, string>();
      for (const sym of makerEngine?.activeSlowSymbols('hl') ?? []) {
        const market = hlMainRuntime.bySymbol.get(sym);
        if (market) coins.set(market.id, market.coin ?? market.symbol);
      }
      hlMainRuntime.stream.setMarkets(coins);
    } else if (!want && hlMainRuntime.stream) {
      hlMainRuntime.stream.close();
      hlMainRuntime.stream = null;
      hlMainRuntime.tickIds = new Set();
    }
  }

  function scalpFeedWanted(): boolean {
    if (!running || liveStop.signal.aborted) return false;
    if (makerEngine?.feedWanted()) return true;
    if (scalpBrowsed) return true;
    if (scalpTrader?.ordersExpected()) return true;
    if ((scalpTrader?.active().length ?? 0) > 0) return true;
    if (Object.keys(scalpTrader?.config().pairs ?? {}).length > 0) return true;
    if (liveKeys?.read().keys.entropy_scalp) return true;
    if (accountSource().accounts.entropy_scalp) return true;
    return false;
  }

  const hlHub = new HyperliquidHub({ connect: openPublic, now, monoNow, log });

  /** 启停各场所的行情流：有组合、手动配对、剥头皮或预测挂单用到的场所才连。 */
  function syncStreams(options?: { keepPrivate?: boolean }): void {
    const used = usedVenues();
    const historyMs = used.has('var') ? 12 * 60_000 : 3 * 60_000;
    for (const runtime of live.values()) {
      const want = running && used.has(runtime.venue);
      if (want && !runtime.stream) {
        const onDepth = (id: number, snapshot: DepthSnapshot) => {
          if (!running) return;
          const lag = runtime.stream instanceof HyperliquidStream
            ? runtime.stream.medianLagMs()
            : null;
          makerEngine?.onVenueDepth(runtime.venue, id, snapshot, lag);
          const list = pushPairs.get(`${runtime.venue}:${id}`);
          if (list?.length) {
            const open = heldByPair();
            const anyL2 = (arbConfig.enabled && arbConfig.profile === 'l2_band')
              || [...open.values()].some(clips => clips.some(isL2BandClip));
            if (anyL2) {
              const time = now();
              for (const pair of list) {
                if (!isL2BandPair(pair.key) && !hasL2BandHeld(pair.key, open.get(pair.key))) continue;
                liveTrader?.notePair(pair.key);
                evaluatePushPair(pair, time, open);
              }
            }
          }
        };
        const wantsLighterDepthPush = (id: number): boolean => {
          if (!running) return false;
          if (makerEngine?.hasVenueMarket(runtime.venue, id)) return true;
          const list = pushPairs.get(`${runtime.venue}:${id}`);
          if (!list?.length) return false;
          if (arbConfig.enabled && arbConfig.profile === 'l2_band' && list.some(pair => isL2BandPair(pair.key))) return true;
          const active = liveTrader?.active();
          if (!active?.length) return false;
          return active.some(clip => isL2BandClip(clip) && list.some(pair => pair.key === clip.symbol));
        };
        const hlVenue = isHyperliquidVenue(runtime.venue) ? runtime.venue : null;
        const onTrades = hlVenue
          ? (id: number, trades: readonly MarketTrade[]) => {
              if (!running) return;
              makerEngine?.onSlowVenueTrades(hlVenue, id, trades);
            }
          : undefined;
        runtime.stream = isHyperliquidVenue(runtime.venue)
          ? new HyperliquidStream({ venue: runtime.venue, hub: hlHub, connect: openPublic, now, monoNow, log, onTop: id => onTop(runtime.venue, id), onDepth, onTrades, fastDepth: wantsFastDepth(runtime.venue) })
          : new LighterStream({ venue: runtime.venue, connect: openPublic, now, monoNow, log, onTop: id => onTop(runtime.venue, id), onDepth, wantsDepthPush: wantsLighterDepthPush });
        runtime.stream.setHistoryMs?.(historyMs);
        runtime.stream.start();
        if (isHyperliquidVenue(runtime.venue)) syncHyperliquidMarkets(runtime.venue);
        updateDepth();
      } else if (want && runtime.stream) {
        runtime.stream.setHistoryMs?.(historyMs);
      }
      if (!want && runtime.stream) { runtime.stream.close(); runtime.stream = null; runtime.depth.clear(); runtime.tickIds = new Set(); nonRecordingDepthCount.set(runtime.venue, 0); }
    }
    syncHlMainStream();
    syncScalpFeedTargets();
    syncMakerFeedTargets();
    if (scalpFeedWanted()) binanceScalpFeed.start();
    if (running && !liveStop.signal.aborted) makerEngine?.start();
    if (!options?.keepPrivate) syncPrivateStreams();
  }

  /** 刷新一个行情流场所的目录（合约规格、手续费，以及自动配对规格核对用的标记价）。没有配对用到的场所也取目录，手动配对要从里面选。 */
  async function refreshCatalog(signal: AbortSignal, venue: LiveVenue = 'rh'): Promise<void> {
    const runtime = live.get(venue)!;
    runtime.catalog.at = now();
    try {
      runtime.markets = venue === 'entropy' ? await fetchEntropyMarkets(fetchImpl, signal)
        : venue === 'xyz' ? await fetchXyzMarkets(fetchImpl, signal)
        : (await fetchRhMarkets(fetchImpl, signal, venue)).map(market => lighterMarket(venue, market));
      runtime.bySymbol = new Map(runtime.markets.map(market => [market.symbol, market]));
      runtime.catalog.ok = now(); runtime.catalog.error = null; runtime.catalog.count = runtime.markets.length;
      if (venue === 'entropy') binanceScalpFeed.setEntropyMarkets(runtime.markets);
      rebuildPairs();
      if ('updateMarkets' in leadTester) leadTester.updateMarkets(leadMarketsSnapshot());
    } catch (error) { runtime.catalog.error = message(error); }
  }

  /** 只从当前订阅取深度；失效时保留上次可用的来源时刻供状态页显示。 */
  function refreshEntry(runtime: VenueRuntime, entry: DepthEntry, reuseMs = 0): DepthSnapshot | null {
    const snapshot = runtime.stream?.depth(entry.leg.market.id, reuseMs) ?? null;
    if (snapshot) { entry.at = snapshot.at; entry.error = null; } else entry.error = runtime.stream?.depthError(entry.leg.market.id) ?? '行情流未连接';
    return snapshot;
  }
  /** 刷新各场所订阅中的盘口快照（读行情流里的当前盘口，不发请求）。 */
  function refreshDepth(): void {
    for (const runtime of live.values()) for (const entry of runtime.depth.values()) refreshEntry(runtime, entry);
  }

  /**
   * 给已启用或有持仓、带 Var 腿的配对各询一次 Var token 价，有持仓按该腿实际数量，空仓按配对名义金额与公开标记价折算。
   * 没有可用 token 时一个请求也不发；单个失败只少这一个配对的询价，原因在询价状态里。
   * 整个阶段有总时限，到点后没发出的不再发、在途的中止，这一轮用已经拿到的；写法没确认的类别与失败后暂停中的标的不询。
   */
  async function tokenQuotes(signal: AbortSignal, stats: PollStats): Promise<Map<string, TokenQuote>> {
    const result = new Map<string, TokenQuote>();
    if (!quoter?.usable()) return result;
    const jobs: (() => Promise<void>)[] = [], phase = anySignal([signal], TOKEN_QUOTE_PHASE_MS), open = held();
    const scheduled = new Map<VenueId, number>();
    for (const key of [...activeKeys()].sort()) {
      const pair = pairOf(key), varLeg = pair && [pair.a, pair.b].find(leg => leg.venue === 'var'), listing = varLeg && listings.get(varLeg.symbol);
      if (!pair || !varLeg || !listing) continue;
      if (!quoter.wants(pair.kind, varLeg.symbol)) { stats.tokenSkipped++; continue; }
      const venue = pair.a.venue === 'var' ? pair.b.venue : pair.a.venue;
      const count = scheduled.get(venue) ?? 0;
      if (count >= MAX_DEPTH_MARKETS) { stats.tokenSkipped++; continue; }
      scheduled.set(venue, count + 1);
      jobs.push(async () => {
        // 到了阶段时限，或这一轮里前面的请求让 token 不可用了（被拒、被拦截）：剩下的不再发。
        if (phase.aborted || !quoter.usable() || !quoter.wants(pair.kind, varLeg.symbol)) { stats.tokenSkipped++; return; }
        const position = open.get(key);
        const qty = varQuoteQty(position ? strategyOf(position) : paramsOf(key), pair.a.venue === 'var' ? 'a' : 'b', pair.ratio, listing.mark);
        if (!qty) { stats.tokenSkipped++; return; }
        await quoter.quote(pair.kind, varLeg.symbol, qty, phase, signal).then(quote => { result.set(key, quote); stats.tokenOk++; }, () => { stats.tokenFailed++; });
      });
    }
    const workers = Array.from({ length: Math.min(TOKEN_QUOTE_CONCURRENCY, jobs.length) }, async () => { for (let job = jobs.shift(); job; job = jobs.shift()) await job(); });
    await Promise.all(workers);
    return result;
  }

  type LegFields = { At: number; Mark: number | null; Index: number | null; Funding: number | null; Bid0: number; Ask0: number; Bid1k: number | null; Ask1k: number | null; Bid100k: number | null; Ask100k: number | null;
    BidRx: number | null; AskRx: number | null; RxAt: number | null; TkQty: number | null; TkReceivedAt: number | null; BidTk: number | null; AskTk: number | null; TkAt: number | null };
  /** 行情流腿在 t 时刻的一档（带盘口冲击），以及判断时刻 decideAt 的一档；t 时刻没有可用一档为 null。 */
  function liveLeg(leg: LegInfo, t: number, decideAt: number, top?: TopPoint | null, depthReuseMs = 0): LegFields | null {
    const runtime = live.get(leg.venue as LiveVenue)!, stream = runtime.stream;
    const at = top === undefined ? stream?.topAt(leg.market.id, t) ?? null : top;
    if (!at) return null;
    const entry = runtime.depth.get(legKey(leg));
    const depth = depthAt(entry && refreshEntry(runtime, entry, depthReuseMs), at, t);
    const rx = decideAt === t ? at : stream?.topAt(leg.market.id, decideAt) ?? null;
    return {
      At: at.at, Mark: at.mark ?? leg.market.mark, Index: at.index ?? leg.market.index, Funding: at.funding ?? leg.market.fundingHourly,
      Bid0: at.bid, Ask0: at.ask, Bid1k: depth?.bid1k ?? null, Ask1k: depth?.ask1k ?? null, Bid100k: depth?.bid100k ?? null, Ask100k: depth?.ask100k ?? null,
      BidRx: rx?.bid ?? null, AskRx: rx?.ask ?? null, RxAt: rx?.at ?? null, BidTk: null, AskTk: null, TkAt: null, TkQty: null, TkReceivedAt: null,
    };
  }
  function varLeg(listing: VarListing, token: TokenQuote | null): LegFields {
    const quote = listing.quote!;
    return {
      At: quote.at, Mark: listing.mark, Index: null, Funding: varHourly(listing.fundingRate),
      Bid0: quote.bid0, Ask0: quote.ask0, Bid1k: quote.bid1k, Ask1k: quote.ask1k, Bid100k: quote.bid100k, Ask100k: quote.ask100k,
      BidRx: null, AskRx: null, RxAt: null, BidTk: token?.bid ?? null, AskTk: token?.ask ?? null, TkAt: token?.at ?? null, TkQty: token?.qty ?? null, TkReceivedAt: token?.receivedAt ?? null,
    };
  }
  function makeSample(pair: PairInfo, t: number, receivedAt: number, a: LegFields, b: LegFields): Sample {
    return {
      symbol: pair.key,
      t,
      receivedAt,
      decisionAt: null,
      captureKind: 'decision',
      regime: regimeOf(pair.kind, t),
      ratio: pair.ratio,
      aAt: a.At, aMark: a.Mark, aIndex: a.Index, aFunding: a.Funding,
      aBid0: a.Bid0, aAsk0: a.Ask0, aBid1k: a.Bid1k, aAsk1k: a.Ask1k, aBid100k: a.Bid100k, aAsk100k: a.Ask100k,
      aBidRx: a.BidRx, aAskRx: a.AskRx, aRxAt: a.RxAt,
      aTkQty: a.TkQty, aTkReceivedAt: a.TkReceivedAt, aBidTk: a.BidTk, aAskTk: a.AskTk, aTkAt: a.TkAt,
      bAt: b.At, bMark: b.Mark, bIndex: b.Index, bFunding: b.Funding,
      bBid0: b.Bid0, bAsk0: b.Ask0, bBid1k: b.Bid1k, bAsk1k: b.Ask1k, bBid100k: b.Bid100k, bAsk100k: b.Ask100k,
      bBidRx: b.BidRx, bAskRx: b.AskRx, bRxAt: b.RxAt,
      bTkQty: b.TkQty, bTkReceivedAt: b.TkReceivedAt, bBidTk: b.BidTk, bAskTk: b.AskTk, bTkAt: b.TkAt,
    } satisfies Sample;
  }

  const pendingSignals = new Map<string, { direction: Direction; firstSeenMono: number }>();
  const confirmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearPendingSignal = (key: string): void => {
    pendingSignals.delete(key);
    const timer = confirmTimers.get(key);
    if (timer) { clearTimeout(timer); confirmTimers.delete(key); }
  };
  /**
   * 开仓只因对冲腿静默期被挡下：静默期满时按当时两腿的一档重新判断一次（docs/dexspread.md 第 25 节）。
   * 每个配对最多一个定时器，新的替换旧的；到点走的是与行情推送相同的判断，全部开仓检查照旧。
   */
  const quietTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * 止损持续确认（docs/dexspread.md 第 31 节）：配对 → 一段触线的状态。episodeAt 是这一段第一次触线的时刻（总时长上限从它算），
   * runAt 是当前连续触线的开始，triggerLeg / triggerAt 是 runAt 时一档最新的那条腿及其一档时刻（确认要求这条腿此后有新一档），
   * recoveredAt 是最近一次回到止损线内的时刻（恢复须持续满 stopConfirmMs 才结束这一段）。
   */
  /**
   * 止损持续确认（docs/dexspread.md 第 31 节）：持仓编号 → 一段触线的状态（支持同配对多切片各自独立计时）。
   */
  const pendingStops = new Map<string, { positionId: string; pairKey: string; episodeAt: number; episodeMono: number; runMono: number; triggerLeg: 'a' | 'b'; triggerAt: number; recoveredAt: number | null; recoveredMono: number | null; confirmed: boolean }>();
  const stopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 一段触线从第一次触线起最长再等多久：超过 STOP_CONFIRM_MAX_FACTOR × stopConfirmMs 后，只要这次判断仍是止损就平。 */
  const STOP_CONFIRM_MAX_FACTOR = 3;
  const clearAllPendingSignals = (): void => {
    pendingSignals.clear();
    for (const timer of confirmTimers.values()) clearTimeout(timer);
    confirmTimers.clear();
    for (const timer of quietTimers.values()) clearTimeout(timer);
    quietTimers.clear();
    pendingStops.clear();
    for (const timer of stopTimers.values()) clearTimeout(timer);
    stopTimers.clear();
  };
  /** 作废一笔持仓的止损计时。recovered 为真表示这一段已恢复满时长：计入恢复并写一条事件。 */
  function clearPendingStop(positionId: string, recovered = false): void {
    const pending = pendingStops.get(positionId);
    if (!pending) return;
    pendingStops.delete(positionId);
    const timer = stopTimers.get(positionId);
    if (timer) { clearTimeout(timer); stopTimers.delete(positionId); }
    if (!recovered || pending.recoveredAt === null) return;
    stopConfirmStats.recovered++;
    const elapsedMs = pending.recoveredMono !== null ? pending.recoveredMono - pending.episodeMono : pending.recoveredAt - pending.episodeAt;
    try { store.event(now(), 'live', pending.pairKey, `止损线触及后 ${Math.max(0, Math.round(elapsedMs))} 毫秒内恢复，不平仓`); }
    catch (error) { log(`varlighter: 止损恢复事件写入失败：${message(error)}`); }
  }
  function clearPairStops(pairKey: string): void {
    for (const [positionId, pending] of pendingStops) if (pending.pairKey === pairKey) clearPendingStop(positionId);
  }
  /** 到 at 时刻按当时两腿的一档复判一次；每笔持仓最多一个定时器，新的替换旧的。 */
  function scheduleStopRecheck(positionId: string, pairKey: string, at: number, time: number): void {
    if (!running) return;
    const previous = stopTimers.get(positionId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      stopTimers.delete(positionId);
      const pair = pairOf(pairKey);
      if (running && !liveStop.signal.aborted && pair && pendingStops.has(positionId)) evaluatePushPair(pair, now(), heldByPair());
    }, Math.max(1, Math.ceil(at - time)));
    timer.unref?.();
    stopTimers.set(positionId, timer);
  }
  /**
   * 平仓信号是否现在交给实盘。回归、超时立即平；止损须在同一笔持有中的持仓上连续成立 stopConfirmMs、且触线那条腿此后有新一档才平，
   * 一段触线从第一次触线起超过 STOP_CONFIRM_MAX_FACTOR × stopConfirmMs 时只看这次判断（0 为立即）。还没满时排一次到期复判。
   */
  function closeConfirmed(current: LivePosition, decision: Extract<ReturnType<typeof decide>, { kind: 'close' }>, sample: Sample, time: number): boolean {
    if (decision.reason !== 'stop') { clearPendingStop(current.id); return true; }
    const confirmMs = liveTrader?.exec().stopConfirmMs ?? 0;
    if (confirmMs <= 0) { clearPendingStop(current.id); return true; }
    if (sample.t - current.openedAt >= holdParams(current, time).maxHoldMinutes * 60_000) { clearPendingStop(current.id); return true; }
    const mono = monoNow();
    const triggerLeg: 'a' | 'b' = sample.aAt >= sample.bAt ? 'a' : 'b', triggerAt = triggerLeg === 'a' ? sample.aAt : sample.bAt;
    let pending = pendingStops.get(current.id);
    if (pending && pending.recoveredMono !== null && mono - pending.recoveredMono >= confirmMs) {
      clearPendingStop(current.id, true);
      pending = undefined;
    }
    if (!pending) {
      pending = { positionId: current.id, pairKey: current.symbol, episodeAt: time, episodeMono: mono, runMono: mono, triggerLeg, triggerAt, recoveredAt: null, recoveredMono: null, confirmed: false };
      pendingStops.set(current.id, pending);
      stopConfirmStats.pending++;
    } else if (pending.recoveredMono !== null) {
      Object.assign(pending, { runMono: mono, triggerLeg, triggerAt, recoveredAt: null, recoveredMono: null });
    }
    const legAt = pending.triggerLeg === 'a' ? sample.aAt : sample.bAt;
    const sustained = mono - pending.runMono >= confirmMs && legAt !== pending.triggerAt, capMono = pending.episodeMono + STOP_CONFIRM_MAX_FACTOR * confirmMs;
    if (sustained || mono >= capMono) {
      if (!pending.confirmed) { pending.confirmed = true; stopConfirmStats.confirmed++; }
      const timer = stopTimers.get(current.id);
      if (timer) { clearTimeout(timer); stopTimers.delete(current.id); }
      return true;
    }
    scheduleStopRecheck(current.id, current.symbol, mono - pending.runMono < confirmMs ? Math.min(pending.runMono + confirmMs, capMono) : capMono, mono);
    return false;
  }
  const isRevertClosing = (clip: LivePosition): boolean => clip.state === 'closing' && clip.closeReason === 'revert';
  const isRollingUnwindClosing = (clip: LivePosition): boolean => clip.state === 'closing' && clip.closeReason === 'rolling_unwind';
  const isCloseEvalClip = (clip: LivePosition): boolean => clip.state === 'open' || isRevertClosing(clip) || isRollingUnwindClosing(clip);
  function settleStopAfter(current: LivePosition, decision: ReturnType<typeof decide>, time: number): void {
    const pending = pendingStops.get(current.id);
    if (!pending) return;
    if (!isCloseEvalClip(current)) { clearPendingStop(current.id); return; }
    if (decision.kind !== 'hold') return;
    const confirmMs = liveTrader?.exec().stopConfirmMs ?? 0;
    const mono = monoNow();
    if (pending.recoveredMono === null) { pending.recoveredAt = time; pending.recoveredMono = mono; }
    if (mono - pending.recoveredMono >= confirmMs) { clearPendingStop(current.id, true); return; }
    scheduleStopRecheck(current.id, current.symbol, pending.recoveredMono + confirmMs, mono);
  }
  function scheduleQuietRecheck(key: string, delayMs: number): void {
    if (!running || !Number.isFinite(delayMs)) return;
    const previous = quietTimers.get(key);
    // scheduled 只数新排上的：静默期里同一配对每来一次推送都会替换定时器，替换不重复计数，才能与三项结果对得上。
    if (previous) clearTimeout(previous);
    else if (quietTimers.size >= QUIET_RECHECK_MAX_PAIRS) return;
    else recheckStats.scheduled++;
    const timer = setTimeout(() => {
      quietTimers.delete(key);
      const pair = pairOf(key);
      if (!running || liveStop.signal.aborted || !pair || !liveTrader) return;
      const outcome = evaluatePushPair(pair, now(), heldByPair());
      if (outcome === 'traded') {
        recheckStats.traded++;
        try { store.event(now(), 'live', key, '对冲腿静默期满复判后开仓'); } catch (error) { log(`varlighter: 复判事件写入失败：${message(error)}`); }
      } else if (outcome === 'blocked') recheckStats.blocked++;
      else if (outcome === 'none') { recheckStats.gone++; liveTrader.recheckMissed(key); }
    }, Math.min(QUIET_RECHECK_MAX_MS, Math.max(1, Math.ceil(delayMs))));
    timer.unref?.();
    quietTimers.set(key, timer);
  }
  function confirmSignalPersistence(key: string, decision: ReturnType<typeof decide>, isTradable: boolean, time: number): number | null {
    if (!isTradable || decision.kind !== 'open') {
      clearPendingSignal(key);
      return null;
    }
    const confirmMs = liveTrader?.exec().confirmMs ?? 0;
    if (confirmMs <= 0) {
      clearPendingSignal(key);
      return time;
    }
    const mono = monoNow();
    const existing = pendingSignals.get(key);
    if (!existing || existing.direction !== decision.direction) {
      clearPendingSignal(key);
      pendingSignals.set(key, { direction: decision.direction, firstSeenMono: mono });
      if (running) {
        const timer = setTimeout(() => {
          confirmTimers.delete(key);
          const pair = pairOf(key);
          if (running && pair && pendingSignals.has(key)) evaluatePushPair(pair, now(), heldByPair());
        }, confirmMs);
        timer.unref?.();
        confirmTimers.set(key, timer);
      }
      return null;
    }
    if (mono - existing.firstSeenMono < confirmMs) {
      if (running && !confirmTimers.has(key)) {
        const remaining = Math.max(1, confirmMs - (mono - existing.firstSeenMono));
        const timer = setTimeout(() => {
          confirmTimers.delete(key);
          const pair = pairOf(key);
          if (running && pair && pendingSignals.has(key)) evaluatePushPair(pair, now(), heldByPair());
        }, remaining);
        timer.unref?.();
        confirmTimers.set(key, timer);
      }
      return null;
    }
    // firstSeenMono 只衡量持续时长；交给实盘的是这次确认完成后的决策时刻。
    return time;
  }

  type SampleStep = {
    pair: PairInfo; sample: Sample; params: SymbolParams; position: Position | null; closeTarget: LivePosition | null;
    adaptive: AdaptiveSnapshot | null; baseline: Baseline | null; decision: ReturnType<typeof decide>; signalAt: number | null;
    l2Plan?: L2BandPlan | null;
    partialTarget?: { aQty: number; bQty: number; aExpected?: number; bExpected?: number; iocSlippageBps?: number } | null;
    bookAt?: number | null;
    l2NetExec?: Omit<L2NetExecMeta, 'phase'> | null;
  };

  /** rolling 反向滚动减仓排序：优先选浮盈最好的 open 切片，其次最早入场。 */
  function orderRollingUnwindClips(clips: readonly LivePosition[], spread: Spread): LivePosition[] {
    return [...clips].sort((a, b) => {
      const aPnl = markToMarket(strategyOf(a), spread).pnlBps;
      const bPnl = markToMarket(strategyOf(b), spread).pnlBps;
      if (Math.abs(aPnl - bPnl) > 1e-9) return bPnl - aPnl;
      if (a.openedAt !== b.openedAt) return a.openedAt - b.openedAt;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }
  function pickRollingUnwindClip(clips: readonly LivePosition[], spread: Spread): LivePosition {
    return orderRollingUnwindClips(clips, spread)[0]!;
  }

  /** 提取单个样本对所有持有中切片的平仓评估与下一笔开仓评估，供定时摄入与行情流推送共用。 */
  function evaluateSampleSteps(pair: PairInfo, sample: Sample, clips: readonly LivePosition[], time: number): { closeSteps: SampleStep[]; openStep: SampleStep | null; pendingSignal: boolean } {
    const params = paramsOf(pair.key);
    const arb = isArbPair(pair.key);
    const heldL2 = clips.some(isL2BandClip);
    const l2BandActive = arb && arbConfig.profile === 'l2_band';
    const l2Band = l2BandActive || heldL2;
    const rolling = (arb && ((arbConfig.inventoryMode ?? 'discrete') === 'rolling' || arbConfig.profile === 'l2_band')) || heldL2;
    const openClips = clips.filter(clip => clip.state === 'open');
    // l2_band 纯双轨平仓（含停用/移出配对后的存量 l2_band 仓）：常规平衡持仓（!clip.singleLeg）跳过中轴回归/止损/超时评估，仅靠对侧轨道减仓或翻仓；仅 singleLeg 切片保留自动收口。
    const evalCloseClips = l2Band ? clips.filter(clip => isCloseEvalClip(clip) && clip.singleLeg) : clips.filter(isCloseEvalClip);
    const evalCloseIds = new Set(evalCloseClips.map(clip => clip.id));
    for (const [posId, pending] of pendingStops) {
      if (pending.pairKey === pair.key && !evalCloseIds.has(posId)) clearPendingStop(posId);
    }
    const anyClosing = clips.some(clip => clip.state === 'closing');
    const anyInFlight = clips.some(clip => clip.state === 'opening' || clip.state === 'closing' || Boolean(clip.closingBy));
    const healthyOpenClips = clips.filter(clip => clip.state === 'open' && !clip.closingBy);
    const hasSameDirRoom = !clips.length || (arb && openClips.length === clips.length && !anyInFlight && (l2BandActive || clips.length < arbConfig.maxClipsPerPair));
    // l2_band 纯双轨减仓不依赖实盘新开总开关（liveSettings.on）、arbConfig 开关/勾选与兄弟 stuck 切片状态，确保纯降风险减仓绝不被冻结或回退旧平仓；新开与翻仓仍严格受 l2BandActive/tradable 与全量健康门控。
    const canEvalRollingOpposite = l2Band
      ? Boolean(liveTrader) && !anyInFlight && healthyOpenClips.length > 0
      : rolling && tradable(pair, params) && clips.length > 0 && !anyInFlight && openClips.length === clips.length;
    const canTryOpen = tradable(pair, params) && hasSameDirRoom && (!heldL2 || l2BandActive);
    if (!evalCloseClips.length && !canTryOpen && !canEvalRollingOpposite) {
      clearPendingSignal(pair.key);
      return { closeSteps: [], openStep: null, pendingSignal: false };
    }
    const track = tracker(pair);
    const baseline = l2Band ? track.valueForL2(time) : track.value(sample.regime, time);
    const closeSteps: SampleStep[] = [];
    const revertCandidates: { clip: LivePosition; step: SampleStep }[] = [];
    const closeOverrides = revertCloseOverrides();
    let queuedRevert = false;
    for (const clip of evalCloseClips) {
      const gentleClosing = isRevertClosing(clip) || isRollingUnwindClosing(clip);
      const pos = strategyOf(clip);
      const baseRules = holdParams(clip, time);
      const rules = l2Band ? { ...baseRules, regimes: ALL_REGIMES } : baseRules;
      // 仅对常规未单腿的开放/回归持仓附加实时保利净利底线；已单腿（v0.147.0）及 stop/timeout 绝不拦阻。
      const dec = decide(sample, baseline, rules, pos, undefined, !clip.singleLeg ? closeOverrides : undefined);
      const postSettleFrozen = arb && !clip.singleLeg && dec.kind === 'close' && dec.reason === 'revert'
        && evaluateArbPostSettlementTakerClose({
          now: time,
          heldDirection: clip.direction,
          funding: { aHourly: sample.aFunding, bHourly: sample.bFunding },
          closeReason: 'revert',
          guardianTriggered: Boolean(
            (isLive(pair.a.venue) && marginGuardian.blockReason(arbConfig, pair.a.venue))
            || (isLive(pair.b.venue) && marginGuardian.blockReason(arbConfig, pair.b.venue)),
          ),
          freezeSec: arbConfig.postSettlementFreezeSec,
        }).frozen;
      const suppressedRevert = dec.kind === 'close' && dec.reason === 'revert'
        && (postSettleFrozen || gentleClosing || (rolling && (anyClosing || queuedRevert)) || Boolean(liveTrader?.closeBlock?.(clip.id, 'revert')));
      settleStopAfter(clip, suppressedRevert ? { kind: 'hold', deviation: dec.deviation } : dec, time);
      if (suppressedRevert) continue;
      if (dec.kind === 'close' && closeConfirmed(clip, dec, sample, time)) {
        const step: SampleStep = { pair, sample, params: rules, position: pos, closeTarget: clip, adaptive: null, baseline, decision: dec, signalAt: null };
        if (rolling && dec.reason === 'revert') {
          revertCandidates.push({ clip, step });
        } else {
          closeSteps.push(step);
        }
        if (dec.reason === 'revert') queuedRevert = true;
      }
    }
    let openStep: SampleStep | null = null;
    let pendingSignal = false;
    if ((canTryOpen || canEvalRollingOpposite) && !closeSteps.length && !anyInFlight && (l2Band || clips.every(clip => clip.state === 'open'))) {
      if (l2Band) {
        const snap = arbSnapshotFor(pair, time, false, undefined, heldL2 && arbConfig.profile !== 'l2_band');
        const fees = feesFor(pair, settings.global, true);
        const bookA = liveL2BookOf(pair.a, time);
        const bookB = liveL2BookOf(pair.b, time);
        const latestBookAt = bookA && bookB ? Math.max(bookA.updatedAt, bookB.updatedAt) : null;
        const lastBook = lastTradedBookAt.get(pair.key);
        // 防重复消费同一盘口；若发生墙钟大幅回拨（>1s），允许新到达的新鲜盘口恢复消费。
        const bookFresh = latestBookAt !== null && (lastBook === undefined || latestBookAt > lastBook || lastBook - latestBookAt > 1_000);
        if (!snap.ready || !baseline || !fees || !bookA || !bookB || !bookFresh) {
          clearPendingSignal(pair.key);
        } else {
          const l2BookStaleForDir = (dir: Direction): boolean => {
            const rich = dir === 'a_rich';
            return isStaleBookVsTop(pair.a, bookA, rich, time) || isStaleBookVsTop(pair.b, bookB, !rich, time);
          };
          const limits = liveTrader?.settings().limits;
          const openMaxOrderUsd = Math.min(snap.clipUsd, limits?.perTradeUsd ?? snap.clipUsd);
          const netNotional = signedNetNotionalOf(clips);
          const absNet = Math.abs(netNotional);
          const existingDir = healthyOpenClips[0]?.direction ?? null;
          const rawUnwindClips = existingDir ? healthyOpenClips.filter(c => c.direction === existingDir) : [];
          const firstShardAnchor = rawUnwindClips[0];
          const unwindClips = firstShardAnchor
            ? rawUnwindClips.filter(c => c.a.accountIndex === firstShardAnchor.a.accountIndex && c.b.accountIndex === firstShardAnchor.b.accountIndex)
            : [];
          const oppDir: Direction | null = existingDir ? (existingDir === 'a_rich' ? 'a_cheap' : 'a_rich') : null;
          const feeOneWay = fees.aFeeBps + fees.bFeeBps;
          const bandFor = (dir: Direction): number => dir === 'a_rich'
            ? (snap.breakdown?.l2BandRichBps ?? Math.max(0.5, snap.entryBpsRich - feeOneWay))
            : (snap.breakdown?.l2BandCheapBps ?? Math.max(0.5, snap.entryBpsCheap - feeOneWay));
          const unwindBandFor = (dir: Direction): number => dir === 'a_rich'
            ? (snap.breakdown?.l2UnwindBandRichBps ?? bandFor(dir))
            : (snap.breakdown?.l2UnwindBandCheapBps ?? bandFor(dir));
          const exactEntryBps = (dir: Direction, invAdd = 0): number => bandFor(dir) + invAdd + feeOneWay;
          const maxBookAgeMs = settings.global.maxQuoteAgeSec * 1_000;
          const takeFraction = arbConfig.l2TakeFraction ?? 0.5;
          const minOrderUsd = arbConfig.l2MinOrderUsd ?? 10;
          const floorFrac = arbConfig.l2InvFloorFrac ?? 0.25;
          const scaleBps = arbConfig.l2InvScaleBps ?? 10;
          const roundQty = (qty: number, dec: number | null) => dec === null ? qty : Math.round(qty * (10 ** dec)) / (10 ** dec);
          const aDec = pair.a.market.sizeDecimals, bDec = pair.b.market.sizeDecimals;
          const stepA = aDec !== null ? 10 ** -aDec : 1e-8;
          const stepB = bDec !== null ? 10 ** -bDec : 1e-8;
          const remAOf = (c: LivePosition) => Math.max(0, c.a.qty - c.a.exitQty);
          const remBOf = (c: LivePosition) => Math.max(0, c.b.qty - c.b.exitQty);

          let chosenUnwind: { plan: L2BandPlan; spread: Spread; mode: 'unwind' | 'cross_zero_flip'; revNotionalUsd?: number } | null = null;
          if (oppDir && existingDir && unwindClips.length > 0 && !l2BookStaleForDir(oppDir)) {
            const oldTotalA = roundQty(unwindClips.reduce((sum, c) => sum + remAOf(c), 0), aDec);
            const oldTotalB = roundQty(unwindClips.reduce((sum, c) => sum + remBOf(c), 0), bDec);
            const aMid = (bookA.snapshot.bids[0]![0] + bookA.snapshot.asks[0]![0]) / 2;
            const bMid = (bookB.snapshot.bids[0]![0] + bookB.snapshot.asks[0]![0]) / 2;
            const currentOldUsd = Math.max(oldTotalA * aMid, oldTotalB * bMid, unwindClips.reduce((sum, c) => sum + remainingNotionalOf(c), 0));
            const maxReverseUsd = Math.min(snap.clipUsd, arbConfig.maxPairNotionalUsd);
            const minNotionalFloor = Math.max(minOrderUsd, pair.a.market.minQuote, pair.b.market.minQuote);
            const isDustUnwind = currentOldUsd < minNotionalFloor - 1e-6
              || (pair.a.market.minBase > 0 && oldTotalA < pair.a.market.minBase - 1e-12)
              || (pair.b.market.minBase > 0 && oldTotalB < pair.b.market.minBase - 1e-12);
            const dustMaxUsd = Math.min(Math.max(currentOldUsd * 1.05, minOrderUsd), limits?.perTradeUsd ?? Math.max(currentOldUsd * 1.05, minOrderUsd));
            const unwindOnlyMaxUsd = isDustUnwind ? dustMaxUsd : Math.min(currentOldUsd, limits?.perTradeUsd ?? currentOldUsd);
            const unwindOnlyHeadroom = isDustUnwind ? currentOldUsd * 1.05 : currentOldUsd;
            const canFlipOpen = Boolean(liveTrader)
              && l2BandActive
              && !snap.breakdown?.l2FlipBlocked
              && tradable(pair, params)
              && params.directions.includes(oppDir)
              && openClips.length === clips.length
              && unwindClips.length === clips.length
              && maxReverseUsd >= minOrderUsd;
            const unwindHeadroom = canFlipOpen ? currentOldUsd + maxReverseUsd : unwindOnlyHeadroom;
            const unwindMaxOrderUsd = canFlipOpen
              ? Math.min(currentOldUsd + maxReverseUsd, limits?.perTradeUsd ?? (currentOldUsd + maxReverseUsd))
              : unwindOnlyMaxUsd;
            const l2UnwindGuardTriggered = Boolean(
              (isLive(pair.a.venue) && marginGuardian.blockReason(arbConfig, pair.a.venue))
              || (isLive(pair.b.venue) && marginGuardian.blockReason(arbConfig, pair.b.venue)),
            );
            const l2UnwindCtx = {
              heldDirection: existingDir,
              aFundingHourly: sample.aFunding,
              bFundingHourly: sample.bFunding,
              closeReason: 'rolling_unwind',
              guardianTriggered: l2UnwindGuardTriggered,
              freezeWindowMs: (arbConfig.postSettlementFreezeSec ?? ARB_POST_SETTLEMENT_FREEZE_SEC) * 1_000,
            };
            const planPureUnwind = () => {
              const pureRes = planL2BandArb({
                pair, direction: oppDir, aBook: bookA.snapshot, bBook: bookB.snapshot,
                aFeeBps: fees.aFeeBps, bFeeBps: fees.bFeeBps, midlineBps: baseline.median, bandBps: unwindBandFor(oppDir), invAddBps: 0,
                takeFraction: isDustUnwind ? 1 : takeFraction, minOrderUsd, maxOrderUsd: unwindOnlyMaxUsd, headroomUsd: unwindOnlyHeadroom, now: time, maxBookAgeMs,
                allowDustBelowMin: isDustUnwind,
                unwindContext: l2UnwindCtx,
              });
              if (!pureRes.ok) return null;
              const dp = pureRes.plan;
              const capped = dp.aQty > oldTotalA || dp.bQty > oldTotalB
                ? { ...dp, ...quantizeBoundedPairQty(dp.aQty, pair.ratio, aDec, bDec, oldTotalA, oldTotalB) }
                : dp;
              const dustCovered = !isDustUnwind || (capped.aQty >= oldTotalA - stepA / 2 && capped.bQty >= oldTotalB - stepB / 2);
              if (capped.aQty > 0 && capped.bQty > 0 && dustCovered) {
                return { plan: capped, spread: syntheticSpreadFromL2Plan(pair, sample, capped), mode: 'unwind' as const };
              }
              return null;
            };
            if (canFlipOpen) {
              const flipRes = planL2BandArb({
                pair, direction: oppDir, aBook: bookA.snapshot, bBook: bookB.snapshot,
                aFeeBps: fees.aFeeBps, bFeeBps: fees.bFeeBps, midlineBps: baseline.median, bandBps: bandFor(oppDir), invAddBps: 0,
                takeFraction, minOrderUsd, maxOrderUsd: unwindMaxOrderUsd, headroomUsd: unwindHeadroom, now: time, maxBookAgeMs,
                allowDustBelowMin: false,
                unwindContext: l2UnwindCtx,
              });
              if (flipRes.ok && flipRes.plan.aQty > oldTotalA + stepA / 2 && flipRes.plan.bQty > oldTotalB + stepB / 2) {
                const rawPlan = flipRes.plan;
                const rawSpread = syntheticSpreadFromL2Plan(pair, sample, rawPlan);
                const targetIds = new Set(unwindClips.map(c => c.id));
                const rawRevA = roundQty(rawPlan.aQty - oldTotalA, aDec);
                const rawRevB = roundQty(rawPlan.bQty - oldTotalB, bDec);
                const revNotionalUsd = Math.round(Math.max(rawRevA * rawPlan.aWorstPx, rawRevB * rawPlan.bWorstPx) * 100) / 100;
                const revMinQuote = Math.max(minOrderUsd, pair.a.market.minQuote, pair.b.market.minQuote);
                let revAllowed = rawRevA >= Math.max(stepA, pair.a.market.minBase)
                  && rawRevB >= Math.max(stepB, pair.b.market.minBase)
                  && revNotionalUsd >= revMinQuote
                  && revNotionalUsd <= arbConfig.maxPairNotionalUsd;
                if (revAllowed && liveTrader) {
                  const oppRich = oppDir === 'a_rich';
                  const flipRules: SymbolParams = {
                    ...params,
                    enabled: true,
                    regimes: ALL_REGIMES,
                    notionalUsd: revNotionalUsd,
                    entryBps: exactEntryBps(oppDir, 0),
                    exitBps: oppRich ? snap.exitBpsRich : snap.exitBpsCheap,
                    stopBps: snap.stopBps,
                    maxHoldMinutes: oppRich ? snap.maxHoldMinutesRich : snap.maxHoldMinutesCheap,
                    directions: [oppDir],
                  };
                  const open = liveTrader.active();
                  const effectiveGlobal = liveRiskGlobal();
                  const spreadCost = rawSpread.buyA - rawSpread.sellA;
                  const sampleDay = dayStart(sample.t);
                  const dailyNetUsd = liveTrader.todayNetUsd?.(sampleDay) ?? store.liveNetSince(sampleDay);
                  const blockMsg = openBlocker(sample, flipRules, effectiveGlobal, {
                    openPositions: open.length,
                    openNotionalUsd: open.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0),
                    dailyNetUsd,
                    cooldownUntil: cooldown[pair.key] ?? 0,
                    eligible: eligible(pair),
                    legBusy: legBusy(pair, open.map(item => item.symbol)),
                    feeUnknown: false,
                    fallbackBaseline: false,
                    autoPending: false,
                    expectedNetBps: Math.max(effectiveGlobal.minNetBps, rawPlan.vwapNetEdgeBps),
                    costBps: spreadCost,
                  });
                  const memo: BlockerMemo = { venues: new Map(), todayNet: { day: sampleDay, value: dailyNetUsd } };
                  if (blockMsg || liveTrader.blocker(pair, revNotionalUsd, memo, arbClipPolicyFor(false, l2ShortVolCapFor(snap)), oppDir, targetIds)) {
                    revAllowed = false;
                  }
                }
                if (revAllowed) {
                  chosenUnwind = { plan: rawPlan, spread: rawSpread, mode: 'cross_zero_flip', revNotionalUsd };
                }
              }
            }
            if (!chosenUnwind) {
              chosenUnwind = planPureUnwind();
            }
          }

          let chosenOpen: { plan: L2BandPlan; spread: Spread; entryBps: number; exitBps: number; holdMin: number } | null = null;
          if (!chosenUnwind && canTryOpen && !revertCandidates.length) {
            const candidateDirs = existingDir ? (params.directions.includes(existingDir) ? [existingDir] : []) : params.directions;
            const roomUsd = Math.max(0, arbConfig.maxPairNotionalUsd - absNet);
            for (const dir of candidateDirs) {
              if (l2BookStaleForDir(dir)) continue;
              const adding = isAddingInventoryDirection(netNotional, dir);
              const invAdd = computeInvAddBps(netNotional, arbConfig.maxPairNotionalUsd, adding, floorFrac, scaleBps);
              const res = planL2BandArb({
                pair, direction: dir, aBook: bookA.snapshot, bBook: bookB.snapshot,
                aFeeBps: fees.aFeeBps, bFeeBps: fees.bFeeBps, midlineBps: baseline.median, bandBps: bandFor(dir), invAddBps: invAdd,
                takeFraction, minOrderUsd, maxOrderUsd: openMaxOrderUsd, headroomUsd: roomUsd, now: time, maxBookAgeMs,
              });
              if (!res.ok) continue;
              if (!chosenOpen || res.plan.vwapNetEdgeBps > chosenOpen.plan.vwapNetEdgeBps) {
                const rich = dir === 'a_rich';
                chosenOpen = {
                  plan: res.plan,
                  spread: syntheticSpreadFromL2Plan(pair, sample, res.plan),
                  entryBps: exactEntryBps(dir, invAdd),
                  exitBps: rich ? snap.exitBpsRich : snap.exitBpsCheap,
                  holdMin: rich ? snap.maxHoldMinutesRich : snap.maxHoldMinutesCheap,
                };
              }
            }
          }

          if (chosenUnwind && existingDir) {
            const dev = chosenUnwind.plan.direction === 'a_rich'
              ? chosenUnwind.spread.sellA - baseline.median
              : baseline.median - chosenUnwind.spread.buyA;
            const dec = { kind: 'open', direction: chosenUnwind.plan.direction, deviation: dev, spread: chosenUnwind.spread } as const;
            pendingSignal = true;
            const signalAt = confirmSignalPersistence(pair.key, dec, true, time);
            if (signalAt !== null) {
              const orderedClips = orderRollingUnwindClips(unwindClips, chosenUnwind.spread);
              const firstClip = orderedClips[0]!;
              if (!liveTrader?.closeBlock?.(firstClip.id, 'rolling_unwind')) {
                let effectiveUnwind = chosenUnwind;
                let targets: LivePosition[] = [];
                let skipUnwind = false;
                if (effectiveUnwind.mode === 'cross_zero_flip') {
                  targets = orderedClips;
                } else {
                  let accA = 0, accB = 0;
                  for (const item of orderedClips) {
                    targets.push(item);
                    accA += remAOf(item);
                    accB += remBOf(item);
                    if (accA >= effectiveUnwind.plan.aQty - stepA / 2 && accB >= effectiveUnwind.plan.bQty - stepB / 2) break;
                  }
                  if (targets.length >= 2) {
                    const lastClip = targets[targets.length - 1]!;
                    const prevClips = targets.slice(0, -1);
                    const prevA = roundQty(prevClips.reduce((sum, c) => sum + remAOf(c), 0), aDec);
                    const prevB = roundQty(prevClips.reduce((sum, c) => sum + remBOf(c), 0), bDec);
                    const takeLastA = effectiveUnwind.plan.aQty - prevA;
                    const takeLastB = effectiveUnwind.plan.bQty - prevB;
                    const remAfterA = roundQty(Math.max(0, remAOf(lastClip) - takeLastA), aDec);
                    const remAfterB = roundQty(Math.max(0, remBOf(lastClip) - takeLastB), bDec);
                    const minRemUsd = Math.max(minOrderUsd, pair.a.market.minQuote, pair.b.market.minQuote);
                    const minRemA = Math.max(stepA, pair.a.market.minBase);
                    const minRemB = Math.max(stepB, pair.b.market.minBase);
                    const remAfterUsd = Math.max(remAfterA * effectiveUnwind.plan.aWorstPx, remAfterB * effectiveUnwind.plan.bWorstPx);
                    const leavesDust = (remAfterA >= stepA / 2 || remAfterB >= stepB / 2)
                      && (remAfterA < minRemA - 1e-12 || remAfterB < minRemB - 1e-12 || remAfterUsd < minRemUsd - 1e-6);
                    if (leavesDust) {
                      const prevTotalUsd = roundQty(prevClips.reduce((sum, c) => sum + Math.max(remAOf(c) * effectiveUnwind.plan.aWorstPx, remBOf(c) * effectiveUnwind.plan.bWorstPx, remainingNotionalOf(c)), 0), 2);
                      const lastClipUsd = Math.max(remAOf(lastClip) * effectiveUnwind.plan.aWorstPx, remBOf(lastClip) * effectiveUnwind.plan.bWorstPx);
                      const keepBufferUsd = Math.max(minRemUsd * 1.08, stepA * effectiveUnwind.plan.aWorstPx * 2, stepB * effectiveUnwind.plan.bWorstPx * 2);
                      const maxTargetWithKeepUsd = prevTotalUsd + lastClipUsd - keepBufferUsd;
                      let trimmedPlan: L2BandPlan | null = null;
                      if (maxTargetWithKeepUsd >= prevTotalUsd + minRemUsd) {
                        const trimRes = planL2BandArb({
                          pair, direction: oppDir!, aBook: bookA.snapshot, bBook: bookB.snapshot,
                          aFeeBps: fees.aFeeBps, bFeeBps: fees.bFeeBps, midlineBps: baseline.median, bandBps: unwindBandFor(oppDir!), invAddBps: 0,
                          takeFraction, minOrderUsd, maxOrderUsd: Math.min(maxTargetWithKeepUsd, limits?.perTradeUsd ?? maxTargetWithKeepUsd), headroomUsd: maxTargetWithKeepUsd, now: time, maxBookAgeMs,
                          unwindContext: {
                            heldDirection: existingDir,
                            aFundingHourly: sample.aFunding,
                            bFundingHourly: sample.bFunding,
                            closeReason: 'rolling_unwind',
                            guardianTriggered: Boolean(
                              (isLive(pair.a.venue) && marginGuardian.blockReason(arbConfig, pair.a.venue))
                              || (isLive(pair.b.venue) && marginGuardian.blockReason(arbConfig, pair.b.venue)),
                            ),
                            freezeWindowMs: (arbConfig.postSettlementFreezeSec ?? ARB_POST_SETTLEMENT_FREEZE_SEC) * 1_000,
                          },
                        });
                        if (trimRes.ok && trimRes.plan.aQty <= prevA + remAOf(lastClip) - stepA / 2) {
                          const rAfterA = roundQty(remAOf(lastClip) - Math.max(0, trimRes.plan.aQty - prevA), aDec);
                          const rAfterB = roundQty(remBOf(lastClip) - Math.max(0, trimRes.plan.bQty - prevB), bDec);
                          const rAfterUsd = Math.max(rAfterA * trimRes.plan.aWorstPx, rAfterB * trimRes.plan.bWorstPx);
                          if (rAfterA >= minRemA - 1e-12 && rAfterB >= minRemB - 1e-12 && rAfterUsd >= minRemUsd - 1e-6) {
                            trimmedPlan = trimRes.plan;
                          }
                        }
                      }
                      if (trimmedPlan) {
                        effectiveUnwind = { plan: trimmedPlan, spread: syntheticSpreadFromL2Plan(pair, sample, trimmedPlan), mode: 'unwind' };
                      } else {
                        const boundaryQty = quantizeBoundedPairQty(prevA, pair.ratio, aDec, bDec, prevA, prevB);
                        const boundaryNotional = Math.round(Math.max(boundaryQty.aQty * effectiveUnwind.plan.aAvgPx, boundaryQty.bQty * effectiveUnwind.plan.bAvgPx) * 100) / 100;
                        // 此时 lastClip 仍留仓，平 prevClips 属交易所部分减仓，须满足 qty > 0 且不低于两腿最小量与最小名义。
                        const boundaryMinQuote = Math.max(pair.a.market.minQuote, pair.b.market.minQuote);
                        const boundaryValid = boundaryQty.aQty > 0 && boundaryQty.bQty > 0
                          && boundaryQty.aQty >= minRemA - 1e-12
                          && boundaryQty.bQty >= minRemB - 1e-12
                          && boundaryNotional >= boundaryMinQuote - 1e-6;
                        if (boundaryValid) {
                          const boundaryPlan = { ...effectiveUnwind.plan, ...boundaryQty };
                          targets = prevClips;
                          effectiveUnwind = {
                            plan: { ...boundaryPlan, aNotionalUsd: boundaryPlan.aQty * boundaryPlan.aAvgPx, bNotionalUsd: boundaryPlan.bQty * boundaryPlan.bAvgPx, notionalUsd: boundaryNotional },
                            spread: syntheticSpreadFromL2Plan(pair, sample, boundaryPlan),
                            mode: 'unwind',
                          };
                        } else {
                          skipUnwind = true;
                        }
                      }
                    }
                  }
                }
                const firstRemA = remAOf(firstClip), firstRemB = remBOf(firstClip);
                const fitsSingle = !skipUnwind
                  && effectiveUnwind.mode === 'unwind'
                  && effectiveUnwind.plan.aQty <= firstRemA + stepA / 2
                  && effectiveUnwind.plan.bQty <= firstRemB + stepB / 2;
                if (skipUnwind) {
                  // 无法在避开粉尘与满足最小委托间找到合法截断点，放弃本轮减仓等待更好深度。
                } else if (fitsSingle) {
                  closeSteps.push({
                    pair, sample, params: { ...holdParams(firstClip, time), regimes: ALL_REGIMES }, position: strategyOf(firstClip), closeTarget: firstClip,
                    adaptive: snap, baseline, decision: { kind: 'close', reason: 'rolling_unwind', spread: effectiveUnwind.spread, deviation: dev },
                    signalAt, l2Plan: effectiveUnwind.plan,
                    partialTarget: {
                      aQty: effectiveUnwind.plan.aQty,
                      bQty: effectiveUnwind.plan.bQty,
                      aExpected: effectiveUnwind.plan.aWorstPx,
                      bExpected: effectiveUnwind.plan.bWorstPx,
                      iocSlippageBps: snap.iocSlippageBps,
                    },
                    bookAt: latestBookAt,
                  });
                } else {
                  const subsetTotalA = roundQty(targets.reduce((sum, c) => sum + remAOf(c), 0), aDec);
                  const subsetTotalB = roundQty(targets.reduce((sum, c) => sum + remBOf(c), 0), bDec);
                  const subsetNotional = targets.reduce((sum, c) => sum + remainingNotionalOf(c), 0);
                  const rich = effectiveUnwind.plan.direction === 'a_rich';
                  const dirParams: SymbolParams = {
                    ...params,
                    enabled: true,
                    regimes: ALL_REGIMES,
                    notionalUsd: effectiveUnwind.plan.notionalUsd,
                    entryBps: effectiveUnwind.mode === 'cross_zero_flip'
                      ? exactEntryBps(effectiveUnwind.plan.direction, 0)
                      : unwindBandFor(effectiveUnwind.plan.direction) + feeOneWay,
                    exitBps: rich ? snap.exitBpsRich : snap.exitBpsCheap,
                    stopBps: snap.stopBps,
                    maxHoldMinutes: rich ? snap.maxHoldMinutesRich : snap.maxHoldMinutesCheap,
                    directions: [effectiveUnwind.plan.direction],
                  };
                  openStep = {
                    pair, sample, params: dirParams, position: null, closeTarget: null, adaptive: snap, baseline,
                    decision: dec, signalAt, l2Plan: effectiveUnwind.plan, bookAt: latestBookAt,
                    l2NetExec: {
                      mode: effectiveUnwind.mode === 'cross_zero_flip' ? 'cross_zero_flip' : 'cross_unwind',
                      targets: targets.map(c => ({
                        id: c.id,
                        remA: remAOf(c),
                        remB: remBOf(c),
                        oldNotionalUsd: remainingNotionalOf(c),
                      })),
                      oldTotalA: subsetTotalA,
                      oldTotalB: subsetTotalB,
                      oldTotalNotionalUsd: subsetNotional,
                      oldDirection: existingDir,
                    },
                  };
                }
              }
            }
          } else if (chosenOpen) {
            const dev = chosenOpen.plan.direction === 'a_rich'
              ? chosenOpen.spread.sellA - baseline.median
              : baseline.median - chosenOpen.spread.buyA;
            const dec = { kind: 'open', direction: chosenOpen.plan.direction, deviation: dev, spread: chosenOpen.spread } as const;
            pendingSignal = true;
            const signalAt = confirmSignalPersistence(pair.key, dec, true, time);
            if (signalAt !== null) {
              const dirParams: SymbolParams = {
                ...params,
                enabled: true,
                regimes: ALL_REGIMES,
                notionalUsd: chosenOpen.plan.notionalUsd,
                entryBps: chosenOpen.entryBps,
                exitBps: chosenOpen.exitBps,
                stopBps: snap.stopBps,
                maxHoldMinutes: chosenOpen.holdMin,
                directions: [chosenOpen.plan.direction],
              };
              openStep = {
                pair, sample, params: dirParams, position: null, closeTarget: null, adaptive: snap, baseline,
                decision: dec, signalAt, l2Plan: chosenOpen.plan, bookAt: latestBookAt,
              };
            }
          } else {
            clearPendingSignal(pair.key);
          }
        }
      } else if (arb) {
        const snap = arbSnapshotFor(pair, time);
        if (!snap.ready) {
          clearPendingSignal(pair.key);
        } else {
          const existingDir = clips[0]?.direction ?? null;
          const oppDir: Direction | null = existingDir ? (existingDir === 'a_rich' ? 'a_cheap' : 'a_rich') : null;
          const tierShift = clips.length * arbConfig.clipStepBps;
          const allowedDirs: Direction[] = !existingDir
            ? params.directions
            : rolling
              ? params.directions.filter(dir => dir === oppDir || hasSameDirRoom)
              : (hasSameDirRoom ? [existingDir] : []);
          const richShift = existingDir === 'a_rich' ? tierShift : 0;
          const cheapShift = existingDir === 'a_cheap' ? tierShift : 0;
          const entryBpsByDir = {
            a_rich: snap.entryBpsRich + richShift,
            a_cheap: snap.entryBpsCheap + cheapShift,
          };
          const evalParams: SymbolParams = {
            ...params,
            enabled: true,
            notionalUsd: snap.clipUsd,
            entryBps: Math.min(entryBpsByDir.a_rich, entryBpsByDir.a_cheap),
            exitBps: Math.min(snap.exitBpsRich, snap.exitBpsCheap),
            stopBps: snap.stopBps,
            maxHoldMinutes: snap.maxHoldMinutesRich,
            directions: allowedDirs,
          };
          const dec = allowedDirs.length > 0
            ? decide(sample, baseline, evalParams, null, undefined, { entryBpsByDir })
            : ({ kind: 'wait', reason: '这个配对切片已达上限' } as const);
          pendingSignal = dec.kind === 'open';
          const signalAt = confirmSignalPersistence(pair.key, dec, pendingSignal, time);
          if (dec.kind === 'open' && signalAt !== null) {
            const rich = dec.direction === 'a_rich';
            const dirShift = existingDir === dec.direction ? tierShift : 0;
            const dirParams: SymbolParams = {
              ...evalParams,
              entryBps: (rich ? snap.entryBpsRich : snap.entryBpsCheap) + dirShift,
              exitBps: rich ? snap.exitBpsRich : snap.exitBpsCheap,
              maxHoldMinutes: rich ? snap.maxHoldMinutesRich : snap.maxHoldMinutesCheap,
              directions: [dec.direction],
            };
            if (rolling && oppDir && dec.direction === oppDir && openClips.length > 0 && baseline) {
              const postSettleFrozen = evaluateArbPostSettlementTakerClose({
                now: time,
                heldDirection: existingDir,
                funding: { aHourly: sample.aFunding, bHourly: sample.bFunding },
                closeReason: 'rolling_unwind',
                guardianTriggered: Boolean(
                  (isLive(pair.a.venue) && marginGuardian.blockReason(arbConfig, pair.a.venue))
                  || (isLive(pair.b.venue) && marginGuardian.blockReason(arbConfig, pair.b.venue)),
                ),
                freezeSec: arbConfig.postSettlementFreezeSec,
              }).frozen;
              const confirmed = postSettleFrozen ? '整点结算后顺资费冻结主动平仓' : confirmOpen({ ...sample, decisionAt: sample.decisionAt ?? time }, baseline, dirParams, dec, settings.global.maxQuoteAgeSec);
              if (typeof confirmed !== 'string') {
                const target = pickRollingUnwindClip(openClips, confirmed.spread);
                if (!liveTrader?.closeBlock?.(target.id, 'rolling_unwind')) {
                  closeSteps.push({
                    pair, sample, params: holdParams(target, time), position: strategyOf(target), closeTarget: target,
                    adaptive: snap, baseline, decision: { kind: 'close', reason: 'rolling_unwind', spread: confirmed.spread, deviation: confirmed.deviation }, signalAt: null,
                  });
                }
              }
            } else if (canTryOpen && !revertCandidates.length && (!existingDir || existingDir === dec.direction)) {
              openStep = { pair, sample, params: dirParams, position: null, closeTarget: null, adaptive: snap, baseline, decision: dec, signalAt };
            }
          }
        }
      } else if (!revertCandidates.length) {
        const dec = decide(sample, baseline, params, null);
        pendingSignal = dec.kind === 'open';
        const signalAt = confirmSignalPersistence(pair.key, dec, pendingSignal, time);
        if (dec.kind === 'open' && signalAt !== null) {
          openStep = { pair, sample, params, position: null, closeTarget: null, adaptive: null, baseline, decision: dec, signalAt };
        }
      }
    } else if (!closeSteps.length && !revertCandidates.length) {
      clearPendingSignal(pair.key);
    }
    if (rolling && !closeSteps.length && !openStep && !pendingSignal && revertCandidates.length > 0) {
      closeSteps.push(revertCandidates[0]!.step);
    }
    return { closeSteps, openStep, pendingSignal };
  }

  /** 每个配对每批只有一条样本，先用已有历史判断信号。大多数样本批写，有开平仓动作的按时序逐一决定。 */
  function ingest(fresh: { pair: PairInfo; sample: Sample }[], blocked: Record<string, number>, cursors: Map<string, number>): number {
    const passive: Sample[] = [], activeGroups: { pair: PairInfo; sample: Sample; steps: SampleStep[] }[] = [], errors: unknown[] = [];
    const openByPair = heldByPair();
    fresh.sort((x, y) => x.sample.t - y.sample.t);
    for (const { pair, sample } of fresh) {
      try {
        const clips = openByPair.get(pair.key) ?? [];
        const { closeSteps, openStep } = evaluateSampleSteps(pair, sample, clips, sample.t);
        const steps = [...closeSteps, ...(openStep ? [openStep] : [])];
        if (steps.length) {
          activeGroups.push({ pair, sample, steps });
        } else { sample.decisionAt = now(); passive.push(sample); }
      } catch (error) {
        dropTracker(pair.key, now()); // The next read rebuilds from all committed quotes, including this one.
        passive.push(sample);
        errors.push(error);
      }
    }
    let written = 0;
    try { written = saveSamples(passive, cursors); } catch (error) { errors.push(error); }
    for (const group of activeGroups) {
      const resolved: { step: SampleStep; apply: ReturnType<typeof tradeDecision> }[] = [];
      for (const step of group.steps) {
        try { resolved.push({ step, apply: tradeDecision(step) }); }
        catch (error) {
          step.sample.decisionAt = null;
          errors.push(error);
        }
      }
      try {
        if (!saveSamples([group.sample], cursors)) continue;
        written++;
        for (const { step, apply } of resolved) {
          if (typeof apply === 'string') {
            blocked[apply] = (blocked[apply] ?? 0) + 1;
            noteBlocked(step.pair.key, step.sample.t, apply);
            recording.signal(step, 'blocked', apply);
          } else if (apply) {
            const countBefore = (heldByPair().get(step.pair.key) ?? []).length;
            apply();
            if (step.decision.kind === 'open') {
              recording.signal(step, (heldByPair().get(step.pair.key) ?? []).length > countBefore ? 'opened' : 'unsent', null);
            }
          }
        }
      } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, errors.map(message).join('；'));
    return written;
  }
  /** 成功落盘才推进游标；即使随后成交写失败，行情视图与基线仍和重启后相同。 */
  function saveSamples(samples: readonly Sample[], cursors: Map<string, number>): number {
    if (!samples.length) return 0;
    const inserted = store.addNewSamples(samples), added = new Set(inserted);
    noteSamples(inserted);
    for (const sample of samples) {
      if (added.has(sample)) {
        latest.set(sample.symbol, sample);
        trackers.get(sample.symbol)?.push(sample);
      } else if ((latest.get(sample.symbol)?.t ?? -Infinity) < sample.t) {
        const saved = store.latest(sample.symbol);
        if (saved) latest.set(sample.symbol, saved);
      }
      cursors.set(sample.symbol, Math.max(sample.t, latest.get(sample.symbol)?.t ?? 0));
    }
    stateViewRev++;
    return inserted.length;
  }

  /**
   * 每分钟一轮：拉 Var 报价，（有 token 时）询价；有 Var 腿的配对按报价时刻对齐另一腿当时的一档（盘口冲击取行情流的当前盘口），写库、计入基线（带 Var 腿的配对不开仓）。
   */
  async function pollVar(signal: AbortSignal): Promise<void> {
    varSource.at = now();
    let fetched: VarListing[] | null = null;
    try { fetched = await fetchVarListings(fetchImpl, signal, now); } catch (error) { varSource.error = message(error); }
    const receivedAt = now();
    const stats: PollStats = { at: receivedAt, listings: fetched?.length ?? 0, fresh: 0, unchanged: 0, noQuote: 0, noTop: 0, written: 0, noLive: 0, blocked: {}, tokenOk: 0, tokenFailed: 0, tokenSkipped: 0 };
    if (!fetched) { recording.varFailure(receivedAt); return; }
    if (varSource.ok === null || receivedAt - varSource.ok > 3 * VAR_POLL_MS) varHealthySince = receivedAt;
    varSource.ok = receivedAt; varSource.error = null; varSource.count = fetched.length;
    listings = new Map(fetched.map(listing => [listing.ticker, listing]));
    varMarkets = new Map(fetched.map(listing => [listing.ticker, varMarket(listing)]));
    if (usedVenues().has('var')) rebuildPairs();
    const asked = await tokenQuotes(signal, stats);
    if (signal.aborted) return;
    const recorded = recording.varQuotes(asked, listings);
    const fresh: { pair: PairInfo; sample: Sample }[] = [];
    for (const pair of pairs) {
      if (pair.identity === 'mismatch' || (pair.a.venue !== 'var' && pair.b.venue !== 'var')) continue;
      const varSide = pair.a.venue === 'var' ? pair.a : pair.b, other = pair.a.venue === 'var' ? pair.b : pair.a;
      const listing = listings.get(varSide.symbol), quote = listing?.quote;
      if (!listing || !quote) { stats.noQuote++; continue; }
      if (quote.at <= (lastQuoteAt.get(pair.key) ?? 0)) { stats.unchanged++; continue; }
      // 判断就发生在现在：记下这一刻对手腿的一档，回测按它复核信号。
      const decideAt = now(), otherLeg = liveLeg(other, quote.at, decideAt);
      if (!otherLeg) { stats.noTop++; continue; }
      if (otherLeg.BidRx === null) stats.noLive++;
      const token = asked.get(pair.key), tokenFresh = token && decideAt - token.at <= TOKEN_QUOTE_MAX_AGE_MS ? token : null;
      const varFields = varLeg(listing, tokenFresh ?? null);
      fresh.push({ pair, sample: pair.a.venue === 'var' ? makeSample(pair, quote.at, receivedAt, varFields, otherLeg) : makeSample(pair, quote.at, receivedAt, otherLeg, varFields) });
      ages.push(receivedAt - quote.at);
    }
    if (ages.length > 2000) ages.splice(0, ages.length - 2000);
    stats.fresh = fresh.length;
    stats.written = ingest(fresh, stats.blocked, lastQuoteAt);
    lastPoll = stats;
    await recorded;
  }

  /** 两腿都是行情流的配对：到期的（启用或有持仓的 5 秒，其余 20 秒）按本机当前时刻采一条，两腿都要有可用一档。 */
  function sampleLive(): LiveStats {
    const time = now(), active = activeKeys();
    const stats: LiveStats = { at: time, due: 0, written: 0, noTop: 0, blocked: {} };
    const fresh: { pair: PairInfo; sample: Sample }[] = [];
    for (const pair of pairs) {
      if (pair.identity === 'mismatch' || !isLive(pair.a.venue) || !isLive(pair.b.venue)) continue;
      const interval = active.has(pair.key) ? LIVE_ACTIVE_MS : LIVE_IDLE_MS;
      if (time - (lastLiveAt.get(pair.key) ?? -Infinity) < interval - LIVE_SLACK_MS) continue;
      stats.due++;
      const a = liveLeg(pair.a, time, time), b = liveLeg(pair.b, time, time);
      if (!a || !b) { stats.noTop++; continue; }
      fresh.push({ pair, sample: makeSample(pair, time, time, a, b) });
    }
    stats.written = ingest(fresh, stats.blocked, lastLiveAt);
    // 每秒一检查，多数轮次没有到期的配对：状态里留最近一次有配对到期的那轮。
    if (stats.due > 0 || !lastLive) lastLive = stats;
    return stats;
  }

  /**
   * 返回这次判断的结果（静默期满复判计数用）：traded 提交了开仓，blocked 有开仓信号但被检查挡下，none 此刻没有开仓信号，
   * other 其余情况（配对不可交易、缺报价、已有持仓、平仓信号、持续确认还没满、出错）。
   */
  function evaluatePushPair(pair: PairInfo, time: number, openByPair: ReadonlyMap<string, LivePosition[]>): 'traded' | 'blocked' | 'none' | 'other' {
    const clips = openByPair.get(pair.key) ?? [];
    const openClips = clips.filter(item => item.state === 'open');
    const closeEvalClips = clips.filter(isCloseEvalClip);
    const canTryOpen = tradable(pair, storedOf(pair.key)) && (!clips.length || (isArbPair(pair.key) && openClips.length === clips.length && (isL2BandPair(pair.key) || clips.length < arbConfig.maxClipsPerPair)));
    if (!closeEvalClips.length && !canTryOpen) { clearPendingSignal(pair.key); clearPairStops(pair.key); return 'other'; }
    try {
      const a = liveLeg(pair.a, time, time, undefined, PUSH_DEPTH_REUSE_MS), b = liveLeg(pair.b, time, time, undefined, PUSH_DEPTH_REUSE_MS);
      if (!a || !b) { clearPendingSignal(pair.key); return 'other'; }
      pushStats.checks++;
      const sample = makeSample(pair, time, time, a, b);
      const { closeSteps, openStep, pendingSignal } = evaluateSampleSteps(pair, sample, clips, time);
      const steps = [...closeSteps, ...(openStep ? [openStep] : [])];
      if (!steps.length) return clips.length || pendingSignal ? 'other' : 'none';
      const prevT = Math.max(latest.get(pair.key)?.t ?? -Infinity, lastLiveAt.get(pair.key) ?? -Infinity);
      const sameMsSample = sample.t === prevT;
      const runWithKeys = <T>(fn: () => T): T => liveKeys?.withSyncSnapshot ? liveKeys.withSyncSnapshot(fn) : fn();
      return runWithKeys(() => {
        const resolved = steps.map(step => ({ step, apply: tradeDecision(step) }));
        const blockedStep = resolved.find(item => typeof item.apply === 'string');
        if (resolved.length === 1 && blockedStep) {
          const reason = blockedStep.apply as string;
          pushStats.lastBlocked = { at: time, symbol: pair.key, reason }; noteBlocked(pair.key, time, reason);
          recording.signal(blockedStep.step, 'blocked', reason);
          return clips.length && !openStep ? 'other' : 'blocked';
        }
        // 仅当本轮命中单个实盘开仓候选且非同毫秒样本时，将样本落盘延迟到 socket.send() 后的 postSend 回调（L212）。
        // 非开仓、平仓分支、混合步骤、同毫秒或未发出场景保持原有同步 saveSamples 时机与错误拦截语义。
        const deferSampleSave = !sameMsSample && resolved.length === 1 && resolved[0]!.step.decision.kind === 'open' && typeof resolved[0]!.apply === 'function' && liveTrader !== null;
        if (deferSampleSave) {
          const { step, apply } = resolved[0]!;
          let sampleSaved = false;
          const postSendSave = () => {
            if (sampleSaved) return;
            sampleSaved = true;
            try { saveSamples([sample], lastLiveAt); }
            catch (error) { log(`varlighter: 发单后样本写入失败 ${pair.key}：${message(error)}`); }
          };
          const countBefore = (heldByPair().get(pair.key) ?? []).length;
          (apply as (postSend?: () => void) => void)(postSendSave);
          const opened = (heldByPair().get(pair.key) ?? []).length > countBefore;
          recording.signal(step, opened ? 'opened' : 'unsent', null);
          pushStats.trades++; pushStats.lastTradeAt = time;
          return opened ? 'traded' : 'blocked';
        }
        // 同毫秒（与 sampleLive() 碰撞）该刻样本已落库，不因主键冲突丢弃本次止损/减仓评估。
        if (!sameMsSample && !saveSamples([sample], lastLiveAt)) return clips.length && !openStep ? 'other' : 'blocked';
        let opened = false;
        for (const { step, apply } of resolved) {
          if (typeof apply === 'string') {
            pushStats.lastBlocked = { at: time, symbol: pair.key, reason: apply }; noteBlocked(pair.key, time, apply);
            recording.signal(step, 'blocked', apply);
            continue;
          }
          const countBefore = (heldByPair().get(pair.key) ?? []).length;
          apply();
          if (step.decision.kind === 'open') {
            opened = (heldByPair().get(pair.key) ?? []).length > countBefore;
            recording.signal(step, opened ? 'opened' : 'unsent', null);
          }
        }
        pushStats.trades++; pushStats.lastTradeAt = time;
        if (!openStep) return 'other';
        return opened ? 'traded' : 'blocked';
      });
    } catch (error) {
      dropTracker(pair.key, time); // 与定时采样出错时一样，下次用到时从库里重建基线。
      if (time - (pushErrorAt.get(pair.key) ?? -Infinity) >= PUSH_ERROR_LOG_MS) { pushErrorAt.set(pair.key, time); log(`varlighter: 按行情流推送判断 ${pair.key} 失败：${message(error)}`); }
      return 'other';
    }
  }

  /**
   * 行情流推送了一条腿的新一档：用到它、会开实盘或有持有中实盘持仓、两腿都是行情流的配对立即按两腿当前的一档判断一次。
   * 有开平仓动作时才把这一刻的样本写库并下单（规则与定时采样的相同）；没有动作或被挡住的不写库，样本仍由定时采样留。
   */
  function onTop(venue: LiveVenue, marketId: number): void {
    if (!running) return;
    const market = `${venue}:${marketId}`, time = now();
    // 逐笔录制（第 30 节）排在判断之前：这条腿在录就把此刻的一档放进内存缓冲，不写盘。
    recording.onTop(venue, marketId, time);
    const list = pushPairs.get(market);
    if (!list) return;
    const open = heldByPair();
    for (const pair of list) { liveTrader?.notePair(pair.key); evaluatePushPair(pair, time, open); }
  }

  /**
   * 复核两腿并决定是否开平仓（第 18、19 节）：平仓信号交给实盘两腿并发只减仓平掉；开仓过了策略风控（读数取实盘持仓与实盘当日已实现）后，
   * 再过实盘自己的检查。返回不开的原因，或只负责提交的操作（样本落盘后才调用）。
   */
  function tradeDecision({ pair, sample, params, position, closeTarget, adaptive, baseline, decision, signalAt, l2Plan, partialTarget, bookAt, l2NetExec }: SampleStep): string | ((postSend?: () => void) => void) {
    if (decision.kind === 'close' && position) {
      sample.decisionAt = now();
      const mark = markToMarket(position, decision.spread);
      return () => {
        if (decision.reason === 'rolling_unwind') clearPendingSignal(pair.key);
        const accepted = liveTrader
          ? (closeTarget && decision.reason === 'rolling_unwind' && partialTarget
            ? liveTrader.signalClosePosition(closeTarget.id, decision.reason, sample.decisionAt ?? now(), partialTarget)
            : liveTrader.signalClose(pair.key, decision.reason, sample.decisionAt ?? now(), closeTarget?.id))
          : true;
        if (!accepted) return;
        if (bookAt !== undefined && bookAt !== null) lastTradedBookAt.set(pair.key, bookAt);
        try { store.event(now(), 'live', pair.key, `平仓信号（${CLOSE_REASON_NAMES[decision.reason]}）：价差 ${fmt(mark.exitSpread, 1)} 基点，相对入场 ${fmt(mark.pnlBps, 1)} 基点${partialTarget ? `（L2 部分减仓 ${partialTarget.aQty}）` : ''}`); }
        catch (error) { log(`varlighter: 平仓信号事件写入失败：${message(error)}`); }
      };
    }
    if (decision.kind !== 'open' || !baseline) throw new Error('缺少开仓信号或基线');
    if (!liveTrader) return '这个服务没有开启实盘';
    const open = liveTrader.active(), fees = feesOf(pair), costs = { slippageBps: settings.global.slippageBps, aFeeBps: fees?.aFeeBps ?? 0, bFeeBps: fees?.bFeeBps ?? 0 };
    const effectiveGlobal = liveRiskGlobal();
    const l2Band = Boolean(l2Plan && adaptive?.breakdown?.profile === 'l2_band');
    const isCrossUnwind = l2NetExec?.mode === 'cross_unwind';
    const risk = {
      openPositions: open.length, openNotionalUsd: open.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0),
      dailyNetUsd: liveTrader.todayNetUsd?.(dayStart(sample.t)) ?? store.liveNetSince(dayStart(sample.t)), cooldownUntil: cooldown[pair.key] ?? 0, eligible: eligible(pair), legBusy: legBusy(pair, open.map(item => item.symbol)),
      feeUnknown: !fees, fallbackBaseline: l2Band ? false : baseline.fallback, autoPending: adaptive ? false : autoPending(pair.key),
    };
    sample.decisionAt = now();
    let confirmed: Extract<ReturnType<typeof decide>, { kind: 'open' }>;
    let economics: { expectedNetBps: number; costBps: number };
    if (l2Plan) {
      confirmed = decision;
      const spreadCost = decision.spread.buyA - decision.spread.sellA;
      economics = { expectedNetBps: Math.max(effectiveGlobal.minNetBps, l2Plan.vwapNetEdgeBps), costBps: spreadCost };
    } else {
      const checkedConfirm = confirmOpen(sample, baseline, params, decision, settings.global.maxQuoteAgeSec);
      if (typeof checkedConfirm === 'string') return checkedConfirm;
      confirmed = checkedConfirm;
      economics = openEconomics(confirmed, params, costs, confirmed.spread.varSource === 'token' ? decision : undefined);
    }
    let effectiveParams = params;
    let effectiveL2Plan = l2Plan;
    let effectiveL2NetExec = l2NetExec;
    if (!isCrossUnwind) {
      const blocker = openBlocker(sample, l2Band ? { ...params, regimes: ALL_REGIMES } : params, effectiveGlobal, {
        ...risk, ...economics,
      });
      if (blocker) {
        if (effectiveL2NetExec?.mode === 'cross_zero_flip' && effectiveL2Plan) {
          const unwindQty = quantizeBoundedPairQty(
            effectiveL2NetExec.oldTotalA,
            pair.ratio,
            pair.a.market.sizeDecimals,
            pair.b.market.sizeDecimals,
            effectiveL2NetExec.oldTotalA,
            effectiveL2NetExec.oldTotalB,
          );
          if (unwindQty.aQty > 0 && unwindQty.bQty > 0) {
            const unwindNotional = Math.round(Math.max(unwindQty.aQty * effectiveL2Plan.aAvgPx, unwindQty.bQty * effectiveL2Plan.bAvgPx) * 100) / 100;
            effectiveL2NetExec = { ...effectiveL2NetExec, mode: 'cross_unwind' };
            effectiveL2Plan = {
              ...effectiveL2Plan,
              aQty: unwindQty.aQty,
              bQty: unwindQty.bQty,
              aNotionalUsd: unwindQty.aQty * effectiveL2Plan.aAvgPx,
              bNotionalUsd: unwindQty.bQty * effectiveL2Plan.bAvgPx,
              notionalUsd: unwindNotional,
            };
            effectiveParams = { ...params, notionalUsd: unwindNotional };
          } else {
            return blocker;
          }
        } else {
          return blocker;
        }
      }
    }
    const signal = openPosition(`s${sample.decisionAt.toString(36)}-${(++sequence).toString(36)}`, sample, effectiveParams, confirmed, baseline, costs);
    const rules = adaptive || autoKeys.has(pair.key) ? { exitBps: effectiveParams.exitBps, stopBps: effectiveParams.stopBps, maxHoldMinutes: effectiveParams.maxHoldMinutes } : undefined;
    const signalBbo = { aBid: sample.aBid0, aAsk: sample.aAsk0, bBid: sample.bBid0, bAsk: sample.bAsk0, at: sample.t };
    const clipPolicy = adaptive ? arbClipPolicyFor(l2Band, l2Band ? l2ShortVolCapFor(adaptive) : undefined) : undefined;
    const request: LiveSignal = {
      direction: signal.direction,
      notionalUsd: effectiveParams.notionalUsd,
      signalAt: signalAt ?? sample.decisionAt,
      check: { entryBps: effectiveParams.entryBps, exitBps: effectiveParams.exitBps, stopBps: effectiveParams.stopBps, slippageBps: settings.global.slippageBps, minNetBps: settings.global.minNetBps },
      ...(adaptive && { openMode: arbConfig.openMode, iocSlippageBps: adaptive.iocSlippageBps }),
      ...(clipPolicy && { clipPolicy }),
      ...(l2Band && effectiveL2Plan && {
        l2Band: true,
        exactPlan: {
          aQty: effectiveL2Plan.aQty,
          bQty: effectiveL2Plan.bQty,
          aExpected: effectiveL2Plan.aWorstPx,
          bExpected: effectiveL2Plan.bWorstPx,
          notionalUsd: effectiveL2Plan.notionalUsd,
        },
      }),
      ...(effectiveL2NetExec && { l2NetExec: effectiveL2NetExec }),
      strategy: {
        settingsRevision: settings.revision,
        entrySpread: signal.entrySpread, entryBaseline: signal.entryBaseline, entryRegime: signal.entryRegime,
        aFeeBps: signal.aFeeBps, bFeeBps: signal.bFeeBps, estimated: signal.estimated,
        ...(signal.entryCostBps !== undefined && { entryCostBps: signal.entryCostBps }),
        signalBbo,
        ...(rules && { rules }),
      },
    };
    const commit = liveTrader.prepare(pair, request, sample);
    if (typeof commit === 'string') return commit;
    return (postSend?: () => void) => {
      clearPendingSignal(pair.key);
      const beforeCount = liveTrader.active().length;
      commit(postSend);
      if (bookAt !== undefined && bookAt !== null && liveTrader.active().length > beforeCount) {
        lastTradedBookAt.set(pair.key, bookAt);
      }
      updateDepth();
      syncPrivateStreams();
    };
  }

  function noteSamples(samples: readonly Sample[]): void {
    if (samples.length) {
      const changed = new Set(samples.map(sample => sample.symbol));
      for (const sym of changed) historyEpochByPair.set(sym, (historyEpochByPair.get(sym) ?? 0) + 1);
      historyCache.deleteByKeys(changed);
      arbHistoryCache.deleteByKeys(changed);
    }
    for (const sample of samples) {
      const counted = recent.get(sample.symbol);
      if (counted) counted.count++;
      const first = firsts.get(sample.symbol);
      if (first !== undefined && (first === null || sample.t < first)) firsts.set(sample.symbol, sample.t);
      if (firstSample !== undefined && (firstSample === null || sample.t < firstSample)) firstSample = sample.t;
    }
  }
  function recentCount(key: string, time: number): number {
    const counted = recent.get(key);
    if (counted && time - counted.at < RECOUNT_MS) return counted.count;
    const count = store.countSince(key, time - 86_400_000);
    recent.set(key, { at: time, count });
    return count;
  }
  /** 分批删过期样本，批间让出事件循环；停服时停下。在后台跑，不拖住每秒一次的采样与实盘推进。 */
  async function pruneSamples(time: number, stopped: () => boolean): Promise<void> {
    const pruneBatches = async (step: () => number): Promise<number> => {
      let total = 0;
      while (!stopped()) {
        const deleted = step();
        total += deleted;
        if (deleted < PRUNE_BATCH) break;
        await new Promise(resolve => setImmediate(resolve));
      }
      return total;
    };
    await pruneBatches(() => store.pruneSamples(time, PRUNE_BATCH));
    historyCache.clear();
    arbHistoryCache.clear();
    historyEpochAll++;
    store.pruneEvents(time);
    store.pruneAccountSnapshots(time);
    store.pruneEntropyOrderLinks(time);
    let prunedScalp = await pruneBatches(() => store.pruneScalpOrders(time, PRUNE_BATCH));
    await pruneBatches(() => store.pruneScalpChain(PRUNE_BATCH));
    prunedScalp += await pruneBatches(() => store.pruneScalpLinkHist(time, PRUNE_BATCH));
    if (prunedScalp > 0) scalpTelemetryCache.bump();
    if (await pruneBatches(() => store.pruneScalpTrades(time, PRUNE_BATCH)) > 0) scalpProfitCache.bump();
    await pruneBatches(() => store.pruneMakerOrders(time, PRUNE_BATCH));
    await pruneBatches(() => store.pruneMakerTrades(time, PRUNE_BATCH));
    firsts.clear(); firstSample = undefined;
    stateViewRev++;
  }
  function firstOf(key: string): number | null {
    if (!firsts.has(key)) firsts.set(key, store.firstAt(key));
    return firsts.get(key)!;
  }

  // ---- 视图 ----
  function baselineOf(pair: PairInfo, time: number): Baseline | null { return baselineValueFor(tracker(pair), pair, time); }

  /** 实盘持仓在总览上的摘要：浮动按最新样本估（多切片时汇总名义额与切片数）。 */
  function positionSummary(clips: readonly LivePosition[] | undefined, sample: Sample | null): StateRow['position'] {
    const primary = clips?.[0];
    if (!primary || !clips) return null;
    const mark = sample && primary.state === 'open' ? markOf(strategyOf(primary), sample) : null;
    const openNotionalUsd = clips.length > 1 ? clips.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0) : undefined;
    return {
      id: primary.id, state: primary.state, direction: primary.direction, openedAt: primary.openedAt,
      pnlBps: mark?.pnlBps ?? null, estimated: mark?.estimated ?? null,
      ...(clips.length > 1 && { clipCount: clips.length, openNotionalUsd }),
    };
  }

  /**
   * 为什么没开仓（只读，不计入被挡统计）：按 tradeDecision 的顺序走一遍，读数取这个配对最新的样本。
   */
  function gateOf(pair: PairInfo, params: SymbolParams, sample: Sample | null, baseline: Baseline | null, warming: boolean, risk: { openPositions: number; openNotionalUsd: number; dailyNetUsd: number; openKeys: string[]; memo: BlockerMemo }, time = now(), clips: readonly LivePosition[] = [], closedPositions?: readonly LivePosition[]): GateView {
    const last = lastBlockedByPair.get(pair.key) ?? null;
    const done = (block: LiveBlock | null, reached = false, deviation: number | null = null, expectedNetBps: number | null = null): GateView =>
      ({ blocker: block?.reason ?? null, attention: block?.attention ?? false, reached, deviation, expectedNetBps, last });
    const wait = (reason: string): LiveBlock => ({ reason, attention: false });
    if (!liveTrader) return done(wait('这个服务没有开启实盘'));
    if (pair.a.venue === 'var' || pair.b.venue === 'var') return done(wait('带 Var 腿的配对不上实盘'));
    if (!sample) return done(wait('还没有样本'));
    const arb = isArbPair(pair.key);
    const heldL2 = hasL2BandHeld(pair.key, clips);
    const l2BandActive = arb && arbConfig.profile === 'l2_band';
    const l2Band = l2BandActive || heldL2;
    const fees = feesFor(pair, settings.global, l2Band), costs = { slippageBps: settings.global.slippageBps, aFeeBps: fees?.aFeeBps ?? 0, bFeeBps: fees?.bFeeBps ?? 0 };
    const snap = arb || heldL2 ? arbSnapshotFor(pair, time, false, closedPositions, heldL2 && arbConfig.profile !== 'l2_band') : null;
    const netNotional = signedNetNotionalOf(clips);
    const tierShift = l2Band
      ? computeInvAddBps(netNotional, arbConfig.maxPairNotionalUsd, true, arbConfig.l2InvFloorFrac ?? 0.25, arbConfig.l2InvScaleBps ?? 10)
      : clips.length * arbConfig.clipStepBps;
    const effectiveGlobal = liveRiskGlobal();
    const effectiveParams: SymbolParams = snap
      ? {
          ...params,
          enabled: true,
          ...(l2Band && { regimes: ALL_REGIMES }),
          notionalUsd: snap.clipUsd,
          entryBps: Math.min(snap.entryBpsRich, snap.entryBpsCheap) + tierShift,
          exitBps: Math.min(snap.exitBpsRich, snap.exitBpsCheap),
          stopBps: snap.stopBps,
          maxHoldMinutes: snap.maxHoldMinutesRich,
          directions: clips.length > 0 ? [clips[0]!.direction] : params.directions,
        }
      : params;
    const clipPolicy = arb ? arbClipPolicyFor(false, l2Band ? l2ShortVolCapFor(snap) : undefined) : undefined;
    const context = {
      openPositions: risk.openPositions, openNotionalUsd: risk.openNotionalUsd, dailyNetUsd: risk.dailyNetUsd, cooldownUntil: cooldown[pair.key] ?? 0, eligible: eligible(pair),
      legBusy: legBusy(pair, risk.openKeys), feeUnknown: !fees, fallbackBaseline: l2Band ? false : (baseline?.fallback ?? false), autoPending: arb ? false : autoPending(pair.key),
    };
    const blockOf = (evalParams: SymbolParams, economics?: { expectedNetBps: number; costBps: number }, dir?: Direction, l2Targets?: ReadonlySet<string>): LiveBlock | null => {
      if (snap && !snap.ready) {
        const msg = snap.blockedReason ?? '自适应参数未就绪';
        return { reason: msg, attention: msg.includes('growthMode') || msg.includes('手续费未知') };
      }
      const reason = openBlocker(sample, evalParams, effectiveGlobal, { ...context, ...economics });
      return reason === null ? liveTrader.blocker(pair, evalParams.notionalUsd, risk.memo, clipPolicy, dir, l2Targets) : { reason, attention: ATTENTION_BLOCKS.has(reason) };
    };
    if (l2Band && snap && baseline && fees && !warming) {
      const bookA = liveL2BookOf(pair.a, time), bookB = liveL2BookOf(pair.b, time);
      if (!bookA || !bookB) return done(blockOf(effectiveParams) ?? wait('等待双边 L2 完整盘口'));
      const feeOneWay = fees.aFeeBps + fees.bFeeBps;
      const openClips = clips.filter(c => c.state === 'open' && !c.closingBy);
      const existingDir = openClips[0]?.direction ?? null;
      const unwindClips = existingDir ? openClips.filter(c => c.direction === existingDir) : [];
      const oppDir: Direction | null = existingDir ? (existingDir === 'a_rich' ? 'a_cheap' : 'a_rich') : null;
      const bandFor = (dir: Direction) => dir === 'a_rich'
        ? (snap.breakdown?.l2BandRichBps ?? Math.max(0.5, snap.entryBpsRich - feeOneWay))
        : (snap.breakdown?.l2BandCheapBps ?? Math.max(0.5, snap.entryBpsCheap - feeOneWay));
      const unwindBandFor = (dir: Direction) => dir === 'a_rich'
        ? (snap.breakdown?.l2UnwindBandRichBps ?? bandFor(dir))
        : (snap.breakdown?.l2UnwindBandCheapBps ?? bandFor(dir));
      const exactEntryBps = (dir: Direction, invAdd = 0): number => bandFor(dir) + invAdd + feeOneWay;
      const l2BookStaleForDir = (dir: Direction): boolean => {
        const rich = dir === 'a_rich';
        return isStaleBookVsTop(pair.a, bookA, rich, time) || isStaleBookVsTop(pair.b, bookB, !rich, time);
      };
      const takeFraction = arbConfig.l2TakeFraction ?? 0.5;
      const minOrderUsd = arbConfig.l2MinOrderUsd ?? 10;
      const perTradeUsd = liveTrader.settings().limits.perTradeUsd;
      const maxBookAgeMs = settings.global.maxQuoteAgeSec * 1_000;

      if (oppDir && existingDir && unwindClips.length > 0 && !l2BookStaleForDir(oppDir)) {
        const aDec = pair.a.market.sizeDecimals, bDec = pair.b.market.sizeDecimals;
        const stepA = aDec !== null ? 10 ** -aDec : 1e-8;
        const roundQty = (qty: number, dec: number | null) => dec === null ? qty : Math.round(qty * (10 ** dec)) / (10 ** dec);
        const oldTotalA = roundQty(unwindClips.reduce((s, c) => s + Math.max(0, c.a.qty - c.a.exitQty), 0), aDec);
        const oldTotalB = roundQty(unwindClips.reduce((s, c) => s + Math.max(0, c.b.qty - c.b.exitQty), 0), bDec);
        const aMid = (bookA.snapshot.bids[0]![0] + bookA.snapshot.asks[0]![0]) / 2;
        const bMid = (bookB.snapshot.bids[0]![0] + bookB.snapshot.asks[0]![0]) / 2;
        const currentOldUsd = Math.max(oldTotalA * aMid, oldTotalB * bMid, unwindClips.reduce((s, c) => s + remainingNotionalOf(c), 0));
        const maxRevUsd = Math.min(snap.clipUsd, arbConfig.maxPairNotionalUsd);
        const minNotionalFloor = Math.max(minOrderUsd, pair.a.market.minQuote, pair.b.market.minQuote);
        const isDustUnwind = currentOldUsd < minNotionalFloor - 1e-6
          || (pair.a.market.minBase > 0 && oldTotalA < pair.a.market.minBase - 1e-12)
          || (pair.b.market.minBase > 0 && oldTotalB < pair.b.market.minBase - 1e-12);
        const dustMaxUsd = Math.min(Math.max(currentOldUsd * 1.05, minOrderUsd), perTradeUsd);
        const unwindOnlyMax = isDustUnwind ? dustMaxUsd : Math.min(currentOldUsd, perTradeUsd);
        const unwindOnlyHeadroom = isDustUnwind ? currentOldUsd * 1.05 : currentOldUsd;
        const canFlip = l2BandActive && !snap.breakdown?.l2FlipBlocked && tradable(pair, params) && params.directions.includes(oppDir) && openClips.length === clips.length && unwindClips.length === clips.length && maxRevUsd >= minOrderUsd;
        const oppMaxOrder = canFlip ? Math.min(currentOldUsd + maxRevUsd, perTradeUsd) : unwindOnlyMax;
        const oppHeadroom = canFlip ? currentOldUsd + maxRevUsd : unwindOnlyHeadroom;
        const stepB = bDec !== null ? 10 ** -bDec : 1e-8;
        if (canFlip) {
          const oppRes = planL2BandArb({
            pair, direction: oppDir, aBook: bookA.snapshot, bBook: bookB.snapshot,
            aFeeBps: fees.aFeeBps, bFeeBps: fees.bFeeBps, midlineBps: baseline.median, bandBps: bandFor(oppDir), invAddBps: 0,
            takeFraction, minOrderUsd, maxOrderUsd: oppMaxOrder, headroomUsd: oppHeadroom, now: time, maxBookAgeMs,
            allowDustBelowMin: false,
          });
          if (oppRes.ok && oppRes.plan.aQty > oldTotalA + stepA / 2 && oppRes.plan.bQty > oldTotalB + stepB / 2) {
            const rawRevA = roundQty(oppRes.plan.aQty - oldTotalA, aDec);
            const rawRevB = roundQty(oppRes.plan.bQty - oldTotalB, bDec);
            const revNotionalUsd = Math.round(Math.max(rawRevA * oppRes.plan.aWorstPx, rawRevB * oppRes.plan.bWorstPx) * 100) / 100;
            const revMinQuote = Math.max(minOrderUsd, pair.a.market.minQuote, pair.b.market.minQuote);
            const revSpecOk = rawRevA >= Math.max(stepA, pair.a.market.minBase)
              && rawRevB >= Math.max(stepB, pair.b.market.minBase)
              && revNotionalUsd >= revMinQuote
              && revNotionalUsd <= arbConfig.maxPairNotionalUsd;
            if (revSpecOk) {
              const oppSpread = syntheticSpreadFromL2Plan(pair, sample, oppRes.plan);
              const oppDev = oppDir === 'a_rich' ? oppSpread.sellA - baseline.median : baseline.median - oppSpread.buyA;
              const flipParams: SymbolParams = {
                ...effectiveParams,
                notionalUsd: revNotionalUsd,
                entryBps: exactEntryBps(oppDir, 0),
                exitBps: oppDir === 'a_rich' ? snap.exitBpsRich : snap.exitBpsCheap,
                maxHoldMinutes: oppDir === 'a_rich' ? snap.maxHoldMinutesRich : snap.maxHoldMinutesCheap,
                directions: [oppDir],
              };
              const targetIds = new Set(unwindClips.map(c => c.id));
              const flipBlock = blockOf(flipParams, { expectedNetBps: Math.max(effectiveGlobal.minNetBps, oppRes.plan.vwapNetEdgeBps), costBps: oppSpread.buyA - oppSpread.sellA }, oppDir, targetIds);
              if (!flipBlock) return done(null, true, oppDev, oppRes.plan.vwapNetEdgeBps);
            }
          }
        }
        const downRes = planL2BandArb({
          pair, direction: oppDir, aBook: bookA.snapshot, bBook: bookB.snapshot,
          aFeeBps: fees.aFeeBps, bFeeBps: fees.bFeeBps, midlineBps: baseline.median, bandBps: unwindBandFor(oppDir), invAddBps: 0,
          takeFraction: isDustUnwind ? 1 : takeFraction, minOrderUsd, maxOrderUsd: unwindOnlyMax, headroomUsd: unwindOnlyHeadroom, now: time, maxBookAgeMs,
          allowDustBelowMin: isDustUnwind,
          unwindContext: {
            heldDirection: existingDir,
            aFundingHourly: sample.aFunding,
            bFundingHourly: sample.bFunding,
            closeReason: 'rolling_unwind',
            guardianTriggered: Boolean(
              (isLive(pair.a.venue) && marginGuardian.blockReason(arbConfig, pair.a.venue))
              || (isLive(pair.b.venue) && marginGuardian.blockReason(arbConfig, pair.b.venue)),
            ),
            freezeWindowMs: (arbConfig.postSettlementFreezeSec ?? ARB_POST_SETTLEMENT_FREEZE_SEC) * 1_000,
          },
        });
        if (downRes.ok) {
          const capped = downRes.plan.aQty > oldTotalA || downRes.plan.bQty > oldTotalB
            ? { ...downRes.plan, ...quantizeBoundedPairQty(downRes.plan.aQty, pair.ratio, aDec, bDec, oldTotalA, oldTotalB) }
            : downRes.plan;
          const downDustCovered = !isDustUnwind || (capped.aQty >= oldTotalA - stepA / 2 && capped.bQty >= oldTotalB - stepB / 2);
          if (capped.aQty > 0 && capped.bQty > 0 && downDustCovered) {
            const downSpread = syntheticSpreadFromL2Plan(pair, sample, capped);
            const downDev = oppDir === 'a_rich' ? downSpread.sellA - baseline.median : baseline.median - downSpread.buyA;
            return done(null, true, downDev, capped.vwapNetEdgeBps);
          }
        }
      }

      const roomUsd = Math.max(0, arbConfig.maxPairNotionalUsd - Math.abs(netNotional));
      for (const dir of effectiveParams.directions) {
        if (l2BookStaleForDir(dir)) continue;
        const bandDir = bandFor(dir);
        const adding = isAddingInventoryDirection(netNotional, dir);
        const invAdd = computeInvAddBps(netNotional, arbConfig.maxPairNotionalUsd, adding, arbConfig.l2InvFloorFrac ?? 0.25, arbConfig.l2InvScaleBps ?? 10);
        const res = planL2BandArb({
          pair, direction: dir, aBook: bookA.snapshot, bBook: bookB.snapshot,
          aFeeBps: fees.aFeeBps, bFeeBps: fees.bFeeBps, midlineBps: baseline.median, bandBps: bandDir, invAddBps: invAdd,
          takeFraction, minOrderUsd, maxOrderUsd: Math.min(snap.clipUsd, perTradeUsd), headroomUsd: roomUsd, now: time, maxBookAgeMs,
        });
        if (res.ok) {
          const spread = syntheticSpreadFromL2Plan(pair, sample, res.plan);
          const dev = dir === 'a_rich' ? spread.sellA - baseline.median : baseline.median - spread.buyA;
          const dirParams: SymbolParams = {
            ...effectiveParams,
            notionalUsd: res.plan.notionalUsd,
            entryBps: exactEntryBps(dir, invAdd),
            exitBps: dir === 'a_rich' ? snap.exitBpsRich : snap.exitBpsCheap,
            maxHoldMinutes: dir === 'a_rich' ? snap.maxHoldMinutesRich : snap.maxHoldMinutesCheap,
            directions: [dir],
          };
          return done(blockOf(dirParams, { expectedNetBps: Math.max(effectiveGlobal.minNetBps, res.plan.vwapNetEdgeBps), costBps: spread.buyA - spread.sellA }, dir), true, dev, res.plan.vwapNetEdgeBps);
        }
      }
      const spread = spreadOf(sample, bucketOf(effectiveParams.notionalUsd));
      const sides = spread ? effectiveParams.directions.map(dir => dir === 'a_rich' ? spread.sellA - baseline.median : baseline.median - spread.buyA) : [];
      return done(blockOf(effectiveParams, undefined, clips[0]?.direction), false, sides.length ? Math.max(...sides) : null);
    }
    const decision = warming || (snap && !snap.ready) ? null : decide(
      sample,
      baseline,
      effectiveParams,
      null,
      undefined,
      snap ? { entryBpsByDir: { a_rich: snap.entryBpsRich + tierShift, a_cheap: snap.entryBpsCheap + tierShift } } : undefined,
    );
    if (decision?.kind === 'open' && baseline) {
      const rich = decision.direction === 'a_rich';
      const dirParams: SymbolParams = snap
        ? {
            ...effectiveParams,
            entryBps: (rich ? snap.entryBpsRich : snap.entryBpsCheap) + tierShift,
            exitBps: rich ? snap.exitBpsRich : snap.exitBpsCheap,
            maxHoldMinutes: rich ? snap.maxHoldMinutesRich : snap.maxHoldMinutesCheap,
            directions: [decision.direction],
          }
        : effectiveParams;
      const confirmed = confirmOpen(sample, baseline, dirParams, decision, settings.global.maxQuoteAgeSec);
      if (typeof confirmed === 'string') return done(wait(confirmed), true, decision.deviation);
      const economics = openEconomics(confirmed, dirParams, costs, confirmed.spread.varSource === 'token' ? decision : undefined);
      return done(blockOf(dirParams, economics, decision.direction), true, confirmed.deviation, economics.expectedNetBps);
    }
    const standing = blockOf(effectiveParams, undefined, clips[0]?.direction);
    if (warming) return done(standing ?? wait('基线预热中'));
    if (decision?.kind === 'wait') return done(standing ?? wait(decision.reason));
    const spread = baseline ? spreadOf(sample, bucketOf(effectiveParams.notionalUsd)) : null;
    const sides = spread && baseline ? effectiveParams.directions.map(direction => direction === 'a_rich' ? spread.sellA - baseline.median : baseline.median - spread.buyA) : [];
    return done(standing, false, sides.length ? Math.max(...sides) : null);
  }
  function venueStatusList(used: Set<VenueId>): VenueStatus[] {
    refreshDepth();
    const xyzInSources = xyzConfigured() || live.get('xyz')!.markets.length > 0 || live.get('xyz')!.catalog.at !== null || live.get('xyz')!.stream !== null;
    return [...live.values()].filter(runtime => runtime.venue !== 'xyz' || xyzInSources).map((runtime): VenueStatus => ({
      venue: runtime.venue, name: VENUE_NAMES[runtime.venue], enabled: used.has(runtime.venue), catalog: runtime.catalog,
      stream: runtime.stream?.status(isHyperliquidVenue(runtime.venue) ? (runtime.stream as HyperliquidStream).marketCount : runtime.markets.length) ?? null,
      depth: [...runtime.depth].map(([key, entry]): DepthStatus => ({ key, marketId: entry.leg.market.id, at: entry.at, error: entry.error })),
      pairs: pairs.filter(pair => pair.a.venue === runtime.venue || pair.b.venue === runtime.venue).length,
    }));
  }

  let cachedStateView: {
    at: number;
    monoAt: number;
    sig: string;
    nextCooldownExpiry: number;
    view: StateView;
  } | null = null;

  function stateCacheSignature(time: number, used: Set<VenueId>, allOpen: readonly LivePosition[]): string {
    refreshDepth();
    const ltSettings = liveTrader?.settings() ?? null;
    const tok = quoter?.view() ?? null;
    const rec = recording.view();
    let venuePart = '';
    for (const rt of live.values()) {
      const st = rt.stream?.status(isHyperliquidVenue(rt.venue) ? (rt.stream as HyperliquidStream).marketCount : rt.markets.length) ?? null;
      let depthPart = '';
      for (const [k, d] of rt.depth) depthPart += `${k}@${d.at ?? ''}:${d.error ?? ''},`;
      venuePart += `${rt.venue}:${used.has(rt.venue) ? 1 : 0}:${rt.markets.length}:${rt.catalog.at ?? ''}:${rt.catalog.ok ?? ''}:${rt.catalog.error ?? ''}:${st ? `${st.connected ? 1 : 0}:${st.connectedAt ?? ''}:${st.reconnects}:${st.markets}:${st.lastError ?? ''}` : 'n'}:[${depthPart}];`;
    }
    let openPart = '';
    for (const pos of allOpen) {
      openPart += `${pos.id}:${pos.state}:${pos.updatedAt}:${pos.a.exitQty}:${pos.b.exitQty},`;
    }
    let acctPart = '';
    for (const [v, ar] of accountReads) {
      acctPart += `${v}:${ar.at ?? ''}:${ar.error ?? ''},`;
    }
    return [
      stateViewRev,
      settings.revision,
      arbConfigRev,
      trackers.size,
      arbSnapshots.size,
      autoStats.size,
      Math.floor(time / 60_000),
      store.liveClosedVersion?.() ?? '',
      store.entropyFillVersion?.() ?? '',
      varSource.at ?? '',
      varSource.ok ?? '',
      varSource.error ?? '',
      varSource.count,
      lastPoll?.at ?? '',
      lastLive?.at ?? '',
      ages.length,
      pushStats.checks,
      pushStats.trades,
      pushStats.lastTradeAt ?? '',
      pushStats.lastBlocked?.at ?? '',
      pushStats.recheck?.scheduled ?? 0,
      pushStats.recheck?.traded ?? 0,
      pushStats.recheck?.gone ?? 0,
      pushStats.recheck?.blocked ?? 0,
      pushStats.stopConfirm?.pending ?? 0,
      pushStats.stopConfirm?.confirmed ?? 0,
      pushStats.stopConfirm?.recovered ?? 0,
      tok ? `${tok.status}:${tok.okAt ?? ''}:${tok.expiresAt ?? ''}:${tok.error ?? ''}:${tok.lagMs ?? ''}` : '',
      JSON.stringify(rec),
      ltSettings ? `${ltSettings.on ? 1 : 0}:${ltSettings.pairs.join(',')}` : '',
      openPart,
      acctPart,
      venuePart,
    ].join('#');
  }

  function state(): StateView {
    const time = now(), mono = monoNow();
    const used = usedVenues();
    const allOpen = liveTrader?.active() ?? [];
    const sig = stateCacheSignature(time, used, allOpen);
    if (
      cachedStateView !== null
      && cachedStateView.sig === sig
      && mono >= cachedStateView.monoAt
      && mono - cachedStateView.monoAt < STATE_VIEW_CACHE_TTL_MS
      && time >= cachedStateView.at
      && time - cachedStateView.at < STATE_VIEW_CACHE_TTL_MS
      && time < cachedStateView.nextCooldownExpiry
    ) {
      const activeSet = twoLegActiveKeys();
      if (activeSet.size === 0) {
        return time === cachedStateView.at ? cachedStateView.view : { ...cachedStateView.view, now: time };
      }
      // 存在启用、自适应或实盘持仓活跃配对时，100% 复用大批量非活跃配对行，仅实时重算活跃配对 gate/position/orphans，绝不返回跨操作的陈旧实盘态。
      const openByPair = heldByPair();
      const openNotionalUsd = allOpen.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0);
      const todayNetUsd = viewTodayNetUsd(time);
      const risk = { openPositions: allOpen.length, openNotionalUsd, dailyNetUsd: todayNetUsd, openKeys: [...openByPair.keys()], memo: { venues: new Map() } as BlockerMemo };
      const nextRows = cachedStateView.view.rows.map((prevRow, idx) => {
        const pair = pairs[idx];
        if (!pair || pair.key !== prevRow.key || !activeSet.has(pair.key)) return prevRow;
        const sample = latest.get(pair.key) ?? null, params = paramsOf(pair.key);
        const arb = isArbPair(pair.key);
        const snap = arb ? arbSnapshotFor(pair, time) : null;
        const clips = openByPair.get(pair.key);
        const track = trackerForView(pair), baseline = baselineValueFor(track, pair, time, clips);
        return {
          ...prevRow,
          cooldownUntil: cooldown[pair.key] > time ? cooldown[pair.key] : null,
          entryBps: snap?.ready ? Math.min(snap.entryBpsRich, snap.entryBpsCheap) : params.entryBps,
          exitBps: snap?.ready ? Math.min(snap.exitBpsRich, snap.exitBpsCheap) : params.exitBps,
          position: positionSummary(clips, sample),
          gate: (params.enabled || arb) && !clips?.length ? gateOf(pair, params, sample, baseline, !track, risk, time, []) : null,
          ...(snap && { arb: true, arbReady: snap.ready, entryBpsRich: snap.ready ? snap.entryBpsRich : null, entryBpsCheap: snap.ready ? snap.entryBpsCheap : null }),
          ...(!track && { baselineWarming: true }),
        };
      });
      return {
        ...cachedStateView.view,
        now: time,
        rows: nextRows,
        orphans: orphans(),
        trading: { on: liveTrader?.settings().on ?? false, pairs: liveTrader?.settings().pairs ?? [], open: allOpen.length, openNotionalUsd, todayNetUsd },
      };
    }

    const openByPair = heldByPair();
    const openNotionalUsd = allOpen.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0), todayNetUsd = viewTodayNetUsd(time);
    const risk = { openPositions: allOpen.length, openNotionalUsd, dailyNetUsd: todayNetUsd, openKeys: [...openByPair.keys()], memo: { venues: new Map() } as BlockerMemo };
    const rows = pairs.map((pair): StateRow => {
      const sample = latest.get(pair.key) ?? null, params = paramsOf(pair.key);
      const arb = isArbPair(pair.key);
      const snap = arb ? arbSnapshotFor(pair, time) : null;
      const clips = openByPair.get(pair.key);
      const track = trackerForView(pair), baseline = baselineValueFor(track, pair, time, clips);
      const spread = sample ? spreadOf(sample, bucketOf(snap?.ready ? snap.clipUsd : params.notionalUsd)) : null;
      const mid = sample ? midBasis(sample) : null;
      const l2Band = isL2BandPair(pair.key);
      const aFeeBps = legFeeFor(pair.a.venue, pair.a.market.takerFeeBps, settings.global, l2Band);
      const bFeeBps = legFeeFor(pair.b.venue, pair.b.market.takerFeeBps, settings.global, l2Band);
      const cost = spread ? spread.buyA - spread.sellA : null;
      const feeCost = aFeeBps !== null && bFeeBps !== null ? 2 * (aFeeBps + bFeeBps) : null;
      const totalCost = cost !== null && feeCost !== null ? cost + feeCost : null;
      return {
        key: pair.key, a: legRef(pair.a), b: legRef(pair.b), ratio: pair.ratio, custom: pair.custom, note: pair.note, venue: pair.b.venue, venueName: VENUE_NAMES[pair.b.venue],
        symbol: pair.symbol, name: pair.name, kind: pair.kind, kindName: KIND_NAMES[pair.kind], identity: pair.identity, eligible: eligible(pair), gapBps: pair.gapBps,
        regime: regimeOf(pair.kind, time), sampleAt: sample?.t ?? null, mid, sellA: spread?.sellA ?? null, buyA: spread?.buyA ?? null, estimated: spread?.estimated ?? null,
        cost, feeCost, totalCost,
        baseline: baseline ? { median: baseline.median, sigma: baseline.sigma, samples: baseline.samples, regime: baseline.regime, fallback: baseline.fallback } : null,
        z: baseline && mid !== null ? (mid - baseline.median) / baseline.sigma : null,
        rich: baseline && spread ? spread.sellA - baseline.median : null, cheap: baseline && spread ? baseline.median - spread.buyA : null,
        samples24h: recentCount(pair.key, time), firstAt: firstOf(pair.key), cooldownUntil: cooldown[pair.key] > time ? cooldown[pair.key] : null,
        enabled: params.enabled, directions: params.directions,
        entryBps: snap?.ready ? Math.min(snap.entryBpsRich, snap.entryBpsCheap) : params.entryBps,
        exitBps: snap?.ready ? Math.min(snap.exitBpsRich, snap.exitBpsCheap) : params.exitBps,
        auto: autoKeys.has(pair.key), autoPending: autoPending(pair.key),
        position: positionSummary(clips, sample),
        aFunding: sample?.aFunding ?? pair.a.market.fundingHourly, bFunding: sample?.bFunding ?? pair.b.market.fundingHourly,
        aFeeBps, bFeeBps,
        gate: (params.enabled || arb) && !clips?.length ? gateOf(pair, params, sample, baseline, !track, risk, time, []) : null,
        ...(snap && { arb: true, arbReady: snap.ready, entryBpsRich: snap.ready ? snap.entryBpsRich : null, entryBpsCheap: snap.ready ? snap.entryBpsCheap : null }),
        ...(!track && { baselineWarming: true }),
      };
    });
    const venues = venueStatusList(used);
    const sortedAges = [...ages].sort((a, b) => a - b);
    const builtView: StateView = {
      now: time, startedAt,
      sources: {
        var: { ...varSource, enabled: used.has('var'), poll: lastPoll, quoteAgeMedianMs: sortedAges.length ? sortedAges[Math.floor(sortedAges.length / 2)] : null, token: quoter?.view() ?? null },
        venues,
        live: lastLive, push: { ...pushStats },
        record: recording.view(),
        combos: COMBOS.map(combo => ({ combo, name: comboName(combo), enabled: settings.combos.includes(combo), pairs: pairs.filter(pair => !pair.custom && `${pair.a.venue}|${pair.b.venue}` === combo).length })),
      },
      firstSampleAt: firstSample === undefined ? (firstSample = store.firstSampleAt()) : firstSample,
      rows,
      orphans: orphans(),
      settings,
      trading: { on: liveTrader?.settings().on ?? false, pairs: liveTrader?.settings().pairs ?? [], open: allOpen.length, openNotionalUsd, todayNetUsd },
      regimeNames: REGIME_NAMES,
      venueNames: VENUE_NAMES,
    };
    let nextCooldownExpiry = Infinity;
    for (const until of Object.values(cooldown)) {
      if (typeof until === 'number' && until > time && until < nextCooldownExpiry) nextCooldownExpiry = until;
    }
    const postSig = stateCacheSignature(time, used, allOpen);
    cachedStateView = {
      at: time,
      monoAt: mono,
      sig: postSig,
      nextCooldownExpiry,
      view: builtView,
    };
    return builtView;
  }

  const lastSample = (key: string) => latest.get(key) ?? store.latest(key);
  /**
   * 配对失联的原因：不在目录里、改判为规格不同，或数据源都正常而 30 分钟没有新样本（某腿不再报价、盘口缺失）。
   * 数据源本身没就绪或在故障（启动期、Var 拉取失败、场所目录未取到、行情流断开或还没收到快照）时返回 null，不把整体故障当成单个配对失联。
   * 30 分钟从「最后样本」与「数据源连续正常的起点」（启动、Var 恢复、各行情流连续可用的起点取最晚）中较晚的一个算起：
   * 停机或故障前的旧样本不会在恢复后第一轮还没写入新样本时就被判失联。
   * 数据源中断不超过 3 分钟再恢复的都不重新计时，否则频繁的短暂断线会让没有报价的持仓一直处理不了。
   */
  function lostReason(key: string, time: number): string | null {
    const parsed = parsePairKey(key);
    if (!parsed) return '配对键无效';
    let healthyFrom = startedAt;
    for (const venue of [parsed.a.venue, parsed.b.venue]) {
      if (venue === 'var') {
        if (!listings.size || varSource.ok === null || time - varSource.ok > 3 * VAR_POLL_MS) return null;
        healthyFrom = Math.max(healthyFrom, varHealthySince);
      } else {
        const runtime = live.get(venue)!;
        if (!runtime.markets.length) return null;
        const streamFrom = runtime.stream?.healthySince() ?? null;
        if (streamFrom === null) return null;
        healthyFrom = Math.max(healthyFrom, streamFrom);
      }
    }
    const pair = pairOf(key);
    if (!pair) return '配对已不在目录里（或组合已关闭、手动配对已删除）';
    if (pair.identity === 'mismatch') return '两边价格相差超过 5%，已改判为规格不同';
    if (time - Math.max(lastSample(key)?.t ?? -Infinity, healthyFrom) <= LOST_MS) return null;
    const closed = pair.kind !== 'crypto' && ['weekend', 'overnight'].includes(regimeOf(pair.kind, time));
    return `超过 ${LOST_MS / 60_000} 分钟没有新样本（${closed ? '可能休市；' : ''}某腿无报价或盘口缺失）`;
  }

  /** 已启用或有实盘持仓、但已失联的键：总览里列出来，可以停用或对实盘持仓发手动平仓。 */
  function orphans(): OrphanRow[] {
    const time = now(), open = heldByPair();
    return [...twoLegActiveKeys()].sort().flatMap(key => {
      const reason = lostReason(key, time);
      if (reason === null) return [];
      const clips = open.get(key), sample = lastSample(key), parsed = parsePairKey(key);
      const arb = isArbPair(key);
      return {
        key, a: parsed ? legRef(parsed.a) : null, b: parsed ? legRef(parsed.b) : null, venue: parsed?.b.venue ?? null, venueName: parsed ? VENUE_NAMES[parsed.b.venue] : '',
        symbol: pairTitle(key), reason, enabled: settings.symbols[key]?.enabled === true || arb, ...(arb && { arb: true }), lastSampleAt: sample?.t ?? null,
        position: positionSummary(clips, sample),
      };
    });
  }

  // Cache only the replay. Order plans, freshness, live positions and trades are read on every request.
  type History = Pick<SymbolView, 'stats' | 'samples' | 'points'>;
  const historyCache = new HistoryWindowCache<History>(16, VAR_POLL_MS);
  function historyOf(pair: PairInfo, hours: number, time: number, bucket: SizeBucket, entryBps: number): History {
    const l2Baseline = usesL2Baseline(pair.key);
    const baseWindowMs = settings.global.windowHours * 3_600_000;
    const span = hours * 3_600_000, from = time - span, windowMs = l2Baseline ? Math.max(baseWindowMs, L2_BASELINE_WINDOW_MS) : baseWindowMs;
    const id = JSON.stringify([pair.key, hours, pair.kind, settings.revision, bucket, entryBps, l2Baseline]);
    const hit = historyCache.get(id, from, time);
    if (hit) return hit;
    const all = store.samples(pair.key, from - windowMs, time);
    const livePair = bothLive(pair.key);
    const local = new BaselineTracker(pair.kind, baseWindowMs, settings.global.minSamples, livePair ? LIVE_BASELINE_GAP_MS : 0);
    const gapMs = 3 * (livePair ? LIVE_IDLE_MS : VAR_POLL_MS);
    const points: SymbolPoint[] = [], inRange: Sample[] = [];
    for (const sample of all) {
      if (sample.t >= from) {
        const baseline = l2Baseline ? local.valueForL2(sample.t) : local.value(sample.regime, sample.t), spread = spreadOf(sample, bucket);
        const previous = points.at(-1);
        points.push({ t: sample.t, mid: midBasis(sample), sellA: spread?.sellA ?? null, buyA: spread?.buyA ?? null,
          median: baseline?.median ?? null, sigma: baseline?.sigma ?? null, regime: sample.regime, estimated: spread?.estimated ?? false,
          ...(previous && sample.t - previous.t > gapMs ? { gapBefore: true } : {}) });
        inRange.push(sample);
      }
      local.push(sample);
    }
    const stats = symbolStats(pair.kind, inRange, entryBps, bucket);
    const value = { points: downsample(points, 1500), samples: inRange.length, stats: stats.map(item => ({ ...item, suggestedEntryBps: suggestedEntryBps(item) })) };
    // Sliding either SQL bound past its first sample changes the replay (including baseline warm-up).
    // A small positive exchange-clock skew can also leave a committed sample just beyond the right bound.
    const next = store.samplesAfter(pair.key, time, 1)[0];
    return historyCache.set(id, pair.key, from, span, windowMs, time, {
      firstSampleAt: all[0]?.t ?? null,
      firstInRangeAt: inRange[0]?.t ?? null,
      nextAt: next?.t ?? null,
    }, value);
  }

  const historyWorkers = new Set<Worker>();
  const historyGate = createConcurrencyGate(2);
  const historyEpochByPair = new Map<string, number>();
  let historyEpochAll = 0;
  function historyAsync(pair: PairInfo, hours: number, time: number, bucket: SizeBucket, entryBps: number): Promise<History> {
    const l2Baseline = usesL2Baseline(pair.key);
    const baseWindowMs = settings.global.windowHours * 3_600_000;
    const span = hours * 3_600_000, from = time - span, windowMs = l2Baseline ? Math.max(baseWindowMs, L2_BASELINE_WINDOW_MS) : baseWindowMs;
    const id = JSON.stringify([pair.key, hours, pair.kind, settings.revision, bucket, entryBps, l2Baseline]);
    const hit = historyCache.get(id, from, time);
    if (hit) return Promise.resolve(hit);
    if (!looping || store.file === ':memory:') return Promise.resolve(historyOf(pair, hours, time, bucket, entryBps));
    return historyCache.runInflight(id, pair.key, from, time, () => {
      const startAllEpoch = historyEpochAll;
      const startPairEpoch = historyEpochByPair.get(pair.key) ?? 0;
      const startRevision = settings.revision;
      const livePair = bothLive(pair.key), gapMs = livePair ? LIVE_BASELINE_GAP_MS : 0, gapBeforeMs = 3 * (livePair ? LIVE_IDLE_MS : VAR_POLL_MS);
      const job: HistoryJob = {
        file: store.file, symbol: pair.key, kind: pair.kind, from, to: time, windowMs,
        minSamples: settings.global.minSamples, gapMs, livePair, bucket, entryBps, gapBeforeMs,
        ...(l2Baseline && { l2Baseline: true }),
      };
      return historyGate(async () => {
        if (!running || !looping) throw new Error('历史走势加载未完成');
        // 等待工作线程名额期间，其他窗口可能已算出覆盖本次请求的有效边界。
        const cached = historyCache.get(id, from, time);
        if (cached) return cached;
        const result = await runManagedWorker<HistoryWorkerResult>(
          new Worker(new URL('./history-worker.ts', import.meta.url), isolatedWorkerOptions(job)),
          {
            timeoutMs: HISTORY_WORKER_TIMEOUT_MS,
            unref: true,
            track: historyWorkers,
            onTimeout: () => new VarLighterError(504, 'history_timeout', '历史走势加载超时，请缩短窗口重试'),
            onIncomplete: () => new Error('历史走势加载未完成'),
          },
        );
        const value: History = { points: result.points, samples: result.samples, stats: result.stats };
        const fresh = startAllEpoch === historyEpochAll
          && startPairEpoch === (historyEpochByPair.get(pair.key) ?? 0)
          && startRevision === settings.revision;
        return fresh ? historyCache.set(id, pair.key, from, span, windowMs, time, result, value) : value;
      });
    });
  }

  function parseSymbolArgs(keyRaw: unknown, hoursRaw: unknown, pointsRaw?: unknown) {
    const key = upgradeKey(String(keyRaw ?? ''));
    const pair = key ? pairOf(key) : undefined;
    if (!pair) return reject('unknown_symbol', '不是当前采集中的配对（或该场所组合未开启）');
    const hours = Number(hoursRaw ?? 24);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 14) reject('invalid_hours', '时长须为 1 到 336 小时');
    const pointsLimit = pointsRaw === undefined || pointsRaw === null || pointsRaw === '' ? 1500 : Number(pointsRaw);
    if (!Number.isInteger(pointsLimit) || pointsLimit < 0 || pointsLimit > 1500) reject('invalid_points', '点数须为 0 到 1500 之间的整数');
    return { pair, hours, pointsLimit };
  }

  type ArbHistoryCached = Pick<ArbHistoryView, 'points' | 'summary' | 'sampleCount' | 'evalStepMs'>;
  const arbHistoryCache = new HistoryWindowCache<ArbHistoryCached>(16, VAR_POLL_MS);
  function invalidateArbPair(key: string): void {
    arbSnapshots.delete(key);
    arbSnapshots.delete(arbSnapshotCacheKey(key, true));
    arbSparkRing.delete(key);
    arbWarmQueue.delete(key);
    historyEpochByPair.set(key, (historyEpochByPair.get(key) ?? 0) + 1);
    arbHistoryCache.deleteByKey(key);
    stateViewRev++;
  }
  function clearArbCaches(): void {
    arbSnapshots.clear();
    arbSparkRing.clear();
    arbWarmQueue.clear();
    arbHistoryCache.clear();
    historyEpochAll++;
    stateViewRev++;
    if (looping) queueActiveArbSnapshots(now());
  }
  function serializeArbClosed(pairKey: string, closedPositions: readonly LivePosition[]): { closed: ArbTelemetryPosition[]; sig: string } {
    const closed: ArbTelemetryPosition[] = [];
    let maxClosedAt = 0;
    let orderCount = 0;
    for (const pos of closedPositions) {
      if (pos.symbol !== pairKey || pos.strategy?.arb !== true) continue;
      maxClosedAt = Math.max(maxClosedAt, pos.closedAt ?? pos.updatedAt);
      orderCount += pos.orders?.length ?? 0;
      closed.push({
        symbol: pos.symbol,
        openedAt: pos.openedAt,
        updatedAt: pos.updatedAt,
        closedAt: pos.closedAt,
        closeReason: pos.closeReason,
        singleLeg: pos.singleLeg,
        netUsd: pos.netUsd,
        a: { qty: pos.a.qty, entryQuote: pos.a.entryQuote, exitQty: pos.a.exitQty },
        b: { qty: pos.b.qty, exitQty: pos.b.exitQty },
        plan: { qty: pos.plan.qty, limit: pos.plan.limit },
        ...(pos.orders ? {
          orders: pos.orders.map(o => ({ role: o.role, filledQty: o.filledQty, slippageBps: o.slippageBps, confirmAt: o.confirmAt })),
        } : {}),
        ...(pos.strategy ? { strategy: { notionalUsd: pos.strategy.notionalUsd } } : {}),
      });
    }
    return { closed, sig: `${closed.length}:${maxClosedAt}:${orderCount}` };
  }
  function arbHistoryCacheId(
    pair: PairInfo, hours: number, pointsLimit: number, fees: LegFees | null,
    liveLimitsSlippageBps: number, livePerTradeUsd: number, refEntryBps: number, closedSig: string,
  ): string {
    return JSON.stringify([
      pair.key, hours, pointsLimit, pair.kind, pair.ratio,
      pair.a.market.growthMode ?? null, pair.b.market.growthMode ?? null,
      pair.a.market.minQuote, pair.b.market.minQuote,
      fees?.aFeeBps ?? null, fees?.bFeeBps ?? null,
      arbConfigRev, settings.revision, liveLimitsSlippageBps, livePerTradeUsd, refEntryBps, closedSig,
    ]);
  }
  function parseArbHistoryArgs(keyRaw: unknown, hoursRaw: unknown, pointsRaw?: unknown) {
    const key = upgradeKey(String(keyRaw ?? ''));
    const pair = key ? pairOf(key) : undefined;
    if (!pair) return reject('unknown_symbol', '不是当前采集中的配对（或该场所组合未开启）');
    if (!isLive(pair.a.venue) || !isLive(pair.b.venue)) {
      return reject('invalid_params', '自适应套利参数演化仅支持双实时行情流配对');
    }
    let hours = 24;
    if (hoursRaw !== undefined && hoursRaw !== null && hoursRaw !== '') {
      const raw = String(hoursRaw);
      if (!/^\d{1,4}$/.test(raw)) return reject('invalid_hours', '时长须为 1 到 168 小时的整数');
      hours = Number(raw);
      if (!Number.isInteger(hours) || hours < 1 || hours > 168) return reject('invalid_hours', '时长须为 1 到 168 小时的整数');
    }
    let pointsLimit = 240;
    if (pointsRaw !== undefined && pointsRaw !== null && pointsRaw !== '') {
      const raw = String(pointsRaw);
      if (!/^\d{1,4}$/.test(raw)) return reject('invalid_points', '点数须为 0 到 360 之间的整数');
      pointsLimit = Number(raw);
      if (!Number.isInteger(pointsLimit) || pointsLimit < 0 || pointsLimit > 360) return reject('invalid_points', '点数须为 0 到 360 之间的整数');
    }
    return { pair, hours, pointsLimit };
  }
  function arbHistorySync(
    pair: PairInfo, hours: number, pointsLimit: number, time: number,
    closedPositions: readonly LivePosition[], fees: LegFees | null,
    liveLimitsSlippageBps: number, livePerTradeUsd: number, refEntryBps: number,
  ): ArbHistoryCached {
    const span = hours * 3_600_000, from = time - span;
    const l2Mode = arbConfig.profile === 'l2_band';
    const baseWindowMs = settings.global.windowHours * 3_600_000;
    const baselineWindowMs = l2Mode ? Math.max(baseWindowMs, L2_BASELINE_WINDOW_MS) : baseWindowMs;
    const autoWindowMs = (l2Mode ? L2_BASELINE_WINDOW_HOURS : Math.min(settings.global.windowHours, AUTO_WINDOW_MAX_HOURS)) * 3_600_000;
    const loadWindowMs = Math.max(baselineWindowMs, autoWindowMs);
    const { closed, sig } = serializeArbClosed(pair.key, closedPositions);
    const id = arbHistoryCacheId(pair, hours, pointsLimit, fees, liveLimitsSlippageBps, livePerTradeUsd, refEntryBps, sig);
    const hit = arbHistoryCache.get(id, from, time);
    if (hit) return hit;
    const samples = store.samples(pair.key, from - loadWindowMs, time);
    const livePair = bothLive(pair.key);
    const gapMs = livePair ? LIVE_BASELINE_GAP_MS : 0;
    const gapBeforeMs = 3 * (livePair ? LIVE_IDLE_MS : VAR_POLL_MS);
    const replayed = replayArbHistory({
      pair: toArbReplayPair(pair),
      samples,
      from,
      to: time,
      baselineWindowMs,
      autoWindowMs,
      minSamples: settings.global.minSamples,
      gapMs,
      gapBeforeMs,
      maxPoints: pointsLimit,
      config: arbConfig,
      globalCosts: { slippageBps: settings.global.slippageBps, minNetBps: settings.global.minNetBps },
      liveLimitsSlippageBps,
      livePerTradeUsd,
      fees,
      refEntryBps,
      closedPositions: closed,
    });
    const next = store.samplesAfter(pair.key, time, 1)[0];
    const value: ArbHistoryCached = {
      points: replayed.points,
      summary: replayed.summary,
      sampleCount: replayed.sampleCount,
      evalStepMs: replayed.evalStepMs,
    };
    return arbHistoryCache.set(id, pair.key, from, span, loadWindowMs, time, {
      firstSampleAt: replayed.firstSampleAt,
      firstInRangeAt: replayed.firstInRangeAt,
      nextAt: next?.t ?? null,
    }, value);
  }
  async function arbHistoryAsync(
    pair: PairInfo, hours: number, pointsLimit: number, time: number,
    closedPositions: readonly LivePosition[], fees: LegFees | null,
    liveLimitsSlippageBps: number, livePerTradeUsd: number, refEntryBps: number,
  ): Promise<ArbHistoryCached> {
    const span = hours * 3_600_000, from = time - span;
    const l2Mode = arbConfig.profile === 'l2_band';
    const baseWindowMs = settings.global.windowHours * 3_600_000;
    const baselineWindowMs = l2Mode ? Math.max(baseWindowMs, L2_BASELINE_WINDOW_MS) : baseWindowMs;
    const autoWindowMs = (l2Mode ? L2_BASELINE_WINDOW_HOURS : Math.min(settings.global.windowHours, AUTO_WINDOW_MAX_HOURS)) * 3_600_000;
    const loadWindowMs = Math.max(baselineWindowMs, autoWindowMs);
    const { closed, sig } = serializeArbClosed(pair.key, closedPositions);
    const id = arbHistoryCacheId(pair, hours, pointsLimit, fees, liveLimitsSlippageBps, livePerTradeUsd, refEntryBps, sig);
    const hit = arbHistoryCache.get(id, from, time);
    if (hit) return hit;
    if (!looping || store.file === ':memory:') {
      return arbHistorySync(pair, hours, pointsLimit, time, closedPositions, fees, liveLimitsSlippageBps, livePerTradeUsd, refEntryBps);
    }
    return arbHistoryCache.runInflight(id, pair.key, from, time, () => {
      const startAllEpoch = historyEpochAll;
      const startPairEpoch = historyEpochByPair.get(pair.key) ?? 0;
      const startConfigRev = arbConfigRev;
      const startSettingsRev = settings.revision;
      const startLiveRev = liveSettingsRevision;
      const livePair = bothLive(pair.key);
      const gapMs = livePair ? LIVE_BASELINE_GAP_MS : 0;
      const gapBeforeMs = 3 * (livePair ? LIVE_IDLE_MS : VAR_POLL_MS);
      const job: ArbHistoryJob = {
        file: store.file,
        pair: toArbReplayPair(pair),
        from,
        to: time,
        baselineWindowMs,
        autoWindowMs,
        minSamples: settings.global.minSamples,
        gapMs,
        gapBeforeMs,
        maxPoints: pointsLimit,
        config: arbConfig,
        globalCosts: { slippageBps: settings.global.slippageBps, minNetBps: settings.global.minNetBps },
        liveLimitsSlippageBps,
        livePerTradeUsd,
        fees,
        refEntryBps,
        closedPositions: closed,
      };
      return historyGate(async () => {
        if (!running || !looping) throw new Error('自适应参数演化加载未完成');
        const cached = arbHistoryCache.get(id, from, time);
        if (cached) return cached;
        const result = await runManagedWorker<ArbHistoryWorkerResult>(
          new Worker(new URL('./arb-history-worker.ts', import.meta.url), isolatedWorkerOptions(job)),
          {
            timeoutMs: HISTORY_WORKER_TIMEOUT_MS,
            unref: true,
            track: historyWorkers,
            onTimeout: () => new VarLighterError(504, 'history_timeout', '自适应参数演化加载超时，请缩短窗口重试'),
            onIncomplete: () => new Error('自适应参数演化加载未完成'),
          },
        );
        const value: ArbHistoryCached = {
          points: result.points,
          summary: result.summary,
          sampleCount: result.sampleCount,
          evalStepMs: result.evalStepMs,
        };
        const fresh = startAllEpoch === historyEpochAll
          && startPairEpoch === (historyEpochByPair.get(pair.key) ?? 0)
          && startConfigRev === arbConfigRev
          && startSettingsRev === settings.revision
          && startLiveRev === liveSettingsRevision;
        return fresh ? arbHistoryCache.set(id, pair.key, from, span, loadWindowMs, time, result, value) : value;
      });
    });
  }
  async function arbHistoryViewAsync(keyRaw: unknown, hoursRaw: unknown, pointsRaw?: unknown): Promise<ArbHistoryView> {
    const { pair, hours, pointsLimit } = parseArbHistoryArgs(keyRaw, hoursRaw, pointsRaw);
    const time = now();
    const from = time - hours * 3_600_000;
    const fees = feesFor(pair, settings.global, arbConfig.profile === 'l2_band');
    const limits = liveTrader?.settings().limits;
    const liveLimitsSlippageBps = limits?.slippageBps ?? settings.global.slippageBps;
    const livePerTradeUsd = limits?.perTradeUsd ?? arbConfig.clipUsd;
    const refEntryBps = storedOf(pair.key).entryBps;
    // 24 小时成交窗口与样本边界各自推进。即使复用历史点，也用本次读取时刻的平仓快照统计。
    const arbClosed = (store.liveArbClosedForSymbolSince
      ? store.liveArbClosedForSymbolSince(pair.key, Math.max(0, from - 86_400_000))
      : (closedCacheSnapshot().arbByPair.get(pair.key) ?? []))
      .filter(pos => (pos.closedAt ?? pos.updatedAt) <= time);
    const telemetryTrades24h = viewArbTelemetry(pair.key, time, arbClosed).trades;
    // await worker 前先同步固定此刻完整快照与配置边界，避免 await 返回后用过期 pair/arbClosed 覆写 live arbSnapshots（P1 修复）。
    const current = arbSnapshotFor(pair, time);
    const configBounds: ArbConfigBounds = {
      minEntryBps: arbConfig.minEntryBps,
      maxEntryBps: arbConfig.maxEntryBps,
      minExitBps: arbConfig.minExitBps,
      maxExitBps: arbConfig.maxExitBps,
      minIocSlippageBps: arbConfig.minIocSlippageBps,
      maxIocSlippageBps: arbConfig.maxIocSlippageBps,
      clipUsd: arbConfig.clipUsd,
      livePerTradeUsd,
      liveSlippageBps: liveLimitsSlippageBps,
      maxPairNotionalUsd: arbConfig.maxPairNotionalUsd,
      maxClipsPerPair: arbConfig.maxClipsPerPair,
      clipStepBps: arbConfig.clipStepBps,
      maxFundingTiltBps: arbConfig.maxFundingTiltBps,
      minFloorUsd: minOrderFloorUsd(pair, arbConfig),
      openMode: arbConfig.openMode,
      profile: arbConfig.profile ?? 'standard',
      inventoryMode: arbConfig.profile === 'l2_band' ? 'rolling' : (arbConfig.inventoryMode ?? 'discrete'),
    };
    const refreshSec = arbConfig.refreshSec;
    const openMode = arbConfig.openMode;
    const windowHours = Math.min(settings.global.windowHours, AUTO_WINDOW_MAX_HOURS);
    const data = await arbHistoryAsync(pair, hours, pointsLimit, time, arbClosed, fees, liveLimitsSlippageBps, livePerTradeUsd, refEntryBps);
    return {
      symbol: pair.key,
      name: pair.name,
      now: time,
      hours,
      from,
      to: time,
      refreshSec,
      evalStepMs: data.evalStepMs,
      openMode,
      windowHours,
      sampleCount: data.sampleCount,
      telemetryTrades24h,
      note: '按当时已到达样本与已平仓自适应成交因果重放；1k 盘口冲击取自历史样本，合约费率与 growthMode 状态按当前目录口径评估。',
      current,
      configBounds,
      summary: data.summary,
      points: data.points,
    };
  }

  function buildSymbolView(pair: PairInfo, hours: number, pointsLimit: number, time: number, history: History): SymbolView {
    const from = time - hours * 3_600_000;
    const params = paramsOf(pair.key), bucket = bucketOf(params.notionalUsd);
    const points = pointsLimit === 0 ? [] : pointsLimit < history.points.length ? downsample(history.points, pointsLimit) : history.points;
    const sample = latest.get(pair.key) ?? store.latest(pair.key);
    const quoted = sample ? spreadOf(sample, bucket) : null;
    const fees = feesOf(pair);
    const protection = slippageBudgetBps(params, { minNetBps: settings.global.minNetBps, aFeeBps: fees?.aFeeBps ?? 0, bFeeBps: fees?.bFeeBps ?? 0 }, quoted ? (quoted.buyA - quoted.sellA) / 2 : 0);
    const plans: OrderPlan[] = sample ? DIRECTIONS.map(direction => orderPlan(pair, sample, direction, params.notionalUsd, protection, time, protection, liveTrader?.firstLeg(pair) ?? 'a')) : [];
    const current = held().get(pair.key), position = current ? strategyOf(current) : null;
    const entropyLeg = pair.a.venue === 'entropy' ? pair.a : pair.b.venue === 'entropy' ? pair.b : null;
    const scalpBacktestKey = entropyLeg
      ? binanceScalpFeed.targets().find(target => target.entropySymbol === entropyLeg.symbol)?.pairKey ?? null
      : null;
    const scalpFeeBps = scalpBacktestKey && entropyLeg
      ? (() => {
          const fee = scalpFeeOf(entropyLeg.market);
          return fee.source !== null ? fee.rate.netFeeBps : legFeeBps(settings.global, 'entropy', entropyLeg.market.takerFeeBps);
        })()
      : null;
    return {
      key: pair.key, a: { ...pair.a, name: VENUE_NAMES[pair.a.venue] }, b: { ...pair.b, name: VENUE_NAMES[pair.b.venue] }, ratio: pair.ratio, custom: pair.custom, note: pair.note,
      venue: pair.b.venue, venueName: VENUE_NAMES[pair.b.venue],
      symbol: pair.symbol, name: pair.name, kind: pair.kind, kindName: KIND_NAMES[pair.kind], identity: pair.identity, eligible: eligible(pair), gapBps: pair.gapBps,
      regimes: regimesOf(pair.kind), hours, from, to: time, bucket,
      ...history, points,
      params: storedOf(pair.key), effective: params, auto: { on: autoKeys.has(pair.key), ...recommendation(pair.key) }, global: settings.global, latest: sample ?? null, plans,
      fees: {
        a: fees?.aFeeBps ?? legFeeFor(pair.a.venue, pair.a.market.takerFeeBps, settings.global, isL2BandPair(pair.key)),
        b: fees?.bFeeBps ?? legFeeFor(pair.b.venue, pair.b.market.takerFeeBps, settings.global, isL2BandPair(pair.key)),
      },
      scalpBacktestKey,
      ...(scalpBacktestKey ? { scalpFeeBps } : {}),
      position: position && current ? { ...position, state: current.state, mark: sample && current.state === 'open' ? markOf(position, sample) : null } : null,
      trades: store.liveClosed(LIVE_TRADES_SCAN).filter(item => item.symbol === pair.key && (item.closedAt ?? 0) >= from).flatMap(item => liveTradeOf(item) ?? []).reverse().slice(-500),
    };
  }

  function symbolView(keyRaw: unknown, hoursRaw: unknown, pointsRaw?: unknown): SymbolView {
    const { pair, hours, pointsLimit } = parseSymbolArgs(keyRaw, hoursRaw, pointsRaw);
    const time = now(), params = paramsOf(pair.key), bucket = bucketOf(params.notionalUsd);
    const history = historyOf(pair, hours, time, bucket, params.entryBps);
    return buildSymbolView(pair, hours, pointsLimit, time, history);
  }

  async function symbolViewAsync(keyRaw: unknown, hoursRaw: unknown, pointsRaw?: unknown): Promise<SymbolView> {
    const { pair, hours, pointsLimit } = parseSymbolArgs(keyRaw, hoursRaw, pointsRaw);
    const time = now(), params = paramsOf(pair.key), bucket = bucketOf(params.notionalUsd);
    const history = await historyAsync(pair, hours, time, bucket, params.entryBps);
    return buildSymbolView(pair, hours, pointsLimit, time, history);
  }

  /** 一笔已结束的实盘持仓换成详情页的成交行（两腿都开过、都平掉过的才算；没开成、单腿的只在实盘页）。 */
  function liveTradeOf(position: LivePosition): LiveTradeView | null {
    const { a, b, ratio } = position;
    if (position.closedAt === null || position.netUsd === null || !(a.qty > 0 && b.qty > 0 && a.exitQty > 0 && b.exitQty > 0)) return null;
    const entry = strategyOf(position), aExit = a.exitQuote / a.exitQty, bExit = ratio * b.exitQuote / b.exitQty, costUsd = a.feesUsd + b.feesUsd;
    return {
      ...entry, qty: a.qty, bQty: b.qty, closedAt: position.closedAt, aExit, bExit, exitSpread: (aExit - bExit) / bExit * 1e4, reason: position.closeReason ?? 'signal',
      grossUsd: position.netUsd + costUsd, costUsd, netUsd: position.netUsd, netBps: entry.notionalUsd > 0 ? position.netUsd / entry.notionalUsd * 10_000 : 0, fundingUsd: null,
      estimated: entry.estimated,
    };
  }

  function markOf(position: Position, sample: Sample): PositionMark | null {
    const spread = closeSpread(sample, position);
    if (!spread) return null;
    // 实盘开仓已按两腿实际成交均价、平仓已取盘口对手价，净额只扣开平双边手续费，不再叠加回测用全局模拟滑点。
    const trade = closePosition(position, sample.t, spread, 'manual', { slippageBps: 0 }, null);
    return { netUsd: trade.netUsd, pnlBps: markToMarket(position, spread).pnlBps, at: sample.t, estimated: trade.estimated, varSource: spread.varSource };
  }

  let replayWorker: Worker | null = null;
  /** 在工作线程里跑一次回测；同时只跑一个（配对回测、自适应回测与剥头皮回测共用），110 秒后终止。 */
  async function runReplay<T>(file: URL, job: unknown): Promise<T> {
    if (replayWorker) return reject('backtest_busy', '已有回测进行中，请稍后重试', 429);
    return runManagedWorker<T>(new Worker(file, isolatedWorkerOptions(job)), {
      timeoutMs: 110_000,
      onStart: worker => { replayWorker = worker; },
      onFinish: worker => { if (replayWorker === worker) replayWorker = null; },
      onIncomplete: () => new Error('回测未完成'),
    });
  }
  /** 剥头皮回测的配对：只允许 Binance 美股永续领先 + Entropy 交易（docs/dexspread.md 第 35、49 节）。 */
  function scalpPair(key: string) {
    const parsed = parseScalpPairKey(key);
    if (!parsed) {
      return reject('invalid_symbol', '剥头皮回测仅支持 Binance 美股永续领先 + Entropy 交易（如 binance:NVDAUSDT|entropy:NVDA）');
    }
    return { entropy: parsed.entropy, lead: parsed.lead };
  }
  /** Entropy 单边剥头皮回测（docs/dexspread.md 第 35、49 节）：读逐笔录制库，Entropy 腿交易、Binance 美股永续领先。 */
  async function scalpBacktest(body: unknown): Promise<ScalpView> {
    // 先校验配对再取默认费率：非剥头皮配对报配对不对，而不是「手续费未知」。
    const request = scalpRequest(body, key => {
      const { entropy } = scalpPair(key);
      const market = live.get('entropy')?.bySymbol.get(entropy.symbol);
      if (market) {
        const fee = scalpFeeOf(market);
        if (fee.source !== null) return fee.rate.netFeeBps;
      }
      return legFeeBps(settings.global, 'entropy', market?.takerFeeBps ?? null);
    });
    const { entropy, lead } = scalpPair(request.symbol);
    if (resolvedTickFile === null || resolvedTickFile === ':memory:' || !existsSync(resolvedTickFile)) return reject('ticks_unavailable', '还没有逐笔录制库，没有可回测的数据', 404);
    const time = now();
    const job: ScalpJob = { file: resolvedTickFile, symbol: request.symbol, leadLeg: `binance:${lead.symbol}`, entropyLeg: legKey(entropy), from: time - request.hours * 3_600_000, to: time, params: request.params };
    const view = await runReplay<ScalpView | ScalpRejected>(new URL('./scalp-worker.ts', import.meta.url), job);
    return 'rejected' in view ? reject(view.rejected.code, view.rejected.message, view.rejected.status) : view;
  }
  async function backtest(body: unknown): Promise<BacktestView> {
    const request = backtestRequest(body, settings.symbols, settings.global);
    const pair = pairOf(request.symbol) ?? reject('unknown_symbol', '不是当前采集中的配对');
    const time = now(), from = time - request.hours * 3_600_000;
    const fees = [legFeeBps(request.global, pair.a.venue, pair.a.market.takerFeeBps), legFeeBps(request.global, pair.b.venue, pair.b.market.takerFeeBps)];
    const job: ReplayJob = { file: store.file, symbol: pair.key, kind: pair.kind, from, to: time, params: request.params, global: request.global,
      fees: fees[0] === null || fees[1] === null ? null : { aFeeBps: fees[0], bFeeBps: fees[1] } };
    return runReplay<BacktestView>(new URL('./replay-worker.ts', import.meta.url), job);
  }
  async function arbBacktest(body: unknown): Promise<BacktestView> {
    if (!isObject(body)) return reject('invalid_body', '自适应回测请求格式无效');
    const unknown = Object.keys(body).find(key => !['symbol', 'hours', 'config', 'global'].includes(key));
    if (unknown) reject('invalid_body', `自适应回测包含未知字段 ${unknown.slice(0, 40)}`);
    const symbol = typeof body.symbol === 'string' ? upgradeKey(body.symbol) : null;
    const pair = symbol ? pairOf(symbol) : undefined;
    if (!pair) return reject('unknown_symbol', '不是当前采集中的配对');
    if (!isLive(pair.a.venue) || !isLive(pair.b.venue)) return reject('invalid_params', '自适应套利回测仅支持双实时行情流配对');
    const hours = body.hours;
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > 24 * 14) {
      return reject('invalid_params', '回测时长须为 1 到 336 小时的整数');
    }
    let cfg: ArbConfig;
    let global: GlobalParams;
    try {
      cfg = body.config === undefined ? arbConfig : readArbConfig(body.config, arbConfig);
      global = body.global === undefined ? settings.global : readGlobalParams(body.global, settings.global);
    } catch (error) {
      if (error instanceof ParamsError) return reject('invalid_params', error.message);
      throw error;
    }
    const time = now(), from = time - hours * 3_600_000;
    const btL2Band = cfg.profile === 'l2_band';
    const fees = [legFeeFor(pair.a.venue, pair.a.market.takerFeeBps, global, btL2Band), legFeeFor(pair.b.venue, pair.b.market.takerFeeBps, global, btL2Band)];
    const stored = storedOf(pair.key);
    const meta: AdaptiveBacktestMeta = {
      aGrowthMode: pair.a.market.growthMode ?? null,
      bGrowthMode: pair.b.market.growthMode ?? null,
      aMinQuote: pair.a.market.minQuote,
      bMinQuote: pair.b.market.minQuote,
    };
    const job: ReplayJob = {
      file: store.file, symbol: pair.key, kind: pair.kind, from, to: time,
      params: { ...stored, enabled: true, notionalUsd: cfg.clipUsd }, global,
      fees: fees[0] === null || fees[1] === null ? null : { aFeeBps: fees[0], bFeeBps: fees[1] },
      adaptive: cfg, pairMeta: meta,
    };
    return runReplay<BacktestView>(new URL('./replay-worker.ts', import.meta.url), job);
  }

  /**
   * 原始样本的一页（docs/mcp.md 第 8.3 节），供客户端拉到本机回测：只读本地库，不看配对是否仍在采集，失联配对的历史也能读。
   * after 不含本身；limit 1–1000。旧键（rh:AAPL）按新键读。
   */
  function samplesPage(symbolRaw: unknown, afterRaw: unknown, limitRaw: unknown): SamplesView {
    const symbol = upgradeKey(String(symbolRaw ?? '')) ?? reject('invalid_symbol', KEY_HINT);
    const after = afterRaw === null || afterRaw === undefined ? 0 : Number(afterRaw);
    if (!/^\d{1,15}$/.test(String(afterRaw ?? '0')) || !Number.isSafeInteger(after)) reject('invalid_after', 'after 须为毫秒时刻（非负整数）');
    const limit = limitRaw === null || limitRaw === undefined ? SAMPLES_PAGE_MAX : Number(limitRaw);
    if (!/^\d{1,4}$/.test(String(limitRaw ?? SAMPLES_PAGE_MAX)) || limit < 1 || limit > SAMPLES_PAGE_MAX) reject('invalid_limit', `limit 须为 1–${SAMPLES_PAGE_MAX} 的整数`);
    const samples = store.samplesAfter(symbol, after, limit);
    const rows: SamplesView['rows'] = [];
    let bytes = 0;
    for (const sample of samples) {
      const row = SAMPLE_FIELDS.map(field => sample[field]);
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > SAMPLE_ROWS_MAX_BYTES && rows.length) break;
      rows.push(row);
    }
    return {
      symbol, format: SAMPLE_FORMAT, columns: SAMPLE_FIELDS, rows,
      next: samples.length === limit || rows.length < samples.length ? samples[rows.length - 1].t : null,
      firstAt: store.firstAt(symbol), retentionDays: SAMPLE_RETENTION_DAYS,
    };
  }

  /** 逐笔录制库的只读连接：库文件还没建出来（还没录过）时为 null；文件在而打不开时报 503，不当成「没有数据」。 */
  function ticksDb(): TickReader | null {
    if (tickReader) { tickReaderLastMono = monoNow(); return tickReader; }
    if (resolvedTickFile === null || resolvedTickFile === ':memory:' || !existsSync(resolvedTickFile)) return null;
    try { tickReader = openTickReader(resolvedTickFile); tickReaderLastMono = monoNow(); }
    catch (error) {
      const time = now();
      if (time - tickReaderLogAt >= 60_000) { tickReaderLogAt = time; log(`varlighter: 逐笔录制库打不开：${message(error)}`); }
      return reject('ticks_unavailable', '逐笔录制库暂时读不了，稍后重试', 503);
    }
    return tickReader;
  }
  const cursorOf = (raw: unknown, name: string): number => {
    const value = raw === null || raw === undefined ? 0 : Number(raw);
    if (!/^\d{1,16}$/.test(String(raw ?? '0')) || !Number.isSafeInteger(value)) reject(`invalid_${name}`, `${name} 须为非负整数`);
    return value;
  };
  const limitOf = (raw: unknown, max: number): number => {
    const value = raw === null || raw === undefined ? Math.min(max, SAMPLES_PAGE_MAX) : Number(raw);
    if (!/^\d{1,5}$/.test(String(raw ?? '1')) || value < 1 || value > max) reject('invalid_limit', `limit 须为 1–${max} 的整数`);
    return value;
  };
  /** 一条腿的逐笔一档的一页（第 30 节）：只按腿键读录制库，不看配对是否仍在采集。after 是上一页的 next，不含本身。 */
  function ticksPage(symbolRaw: unknown, legRaw: unknown, afterRaw: unknown, limitRaw: unknown): TicksView {
    const rawSymbol = String(symbolRaw ?? '');
    const scalpParsed = parseScalpPairKey(rawSymbol);
    const side = legRaw === null || legRaw === undefined ? 'a' : String(legRaw);
    if (side !== 'a' && side !== 'b' && side !== 'binance' && side !== 'arcus') reject('invalid_leg', 'leg 须为 a、b、binance 或 arcus');
    const after = cursorOf(afterRaw, 'after'), limit = limitOf(limitRaw, TICKS_PAGE_MAX), db = ticksDb();
    let leg: string;
    if (scalpParsed) {
      if (side === 'arcus') return reject('arcus_unmapped', '剥头皮配对没有录到对应的 Arcus 合约', 404);
      leg = side === 'b' ? legKey(scalpParsed.entropy) : `binance:${scalpParsed.lead.symbol}`;
    } else {
      const key = upgradeKey(rawSymbol) ?? reject('invalid_symbol', KEY_HINT), parsed = parsePairKey(key);
      if (!parsed) return reject('invalid_symbol', KEY_HINT);
      // 参考腿（第 36 / 48 节）的腿键来自录制库里记下的对应关系，不按代码猜。
      leg = side === 'binance'
        ? db?.refOf(key, 'binance') ?? reject('binance_unmapped', '这个配对没有录到对应的 Binance 合约', 404)
        : side === 'arcus'
          ? db?.refOf(key, 'arcus') ?? reject('arcus_unmapped', '这个配对没有录到对应的 Arcus 合约', 404)
          : legKey(side === 'a' ? parsed.a : parsed.b);
    }
    const found = db ? db.ticksAfter(leg, after, limit) : [];
    // 本页有带交易所时间的行就给 6 列（挂单量两列占位，位置固定）；一行都没有时列与原来相同（第 63 节）。
    const includeSrc = found.some(row => row.src !== undefined);
    const includeQty = includeSrc || leg.startsWith('binance:') || found.some(row => row.bidQty !== null || row.askQty !== null);
    const rows: TicksView['rows'] = [];
    let bytes = 0;
    for (const row of found) {
      const item: TicksView['rows'][number] = includeSrc
        ? [Math.floor(row.k / TICK_SEQ), row.bid, row.ask, row.bidQty, row.askQty, row.src ?? null]
        : includeQty
        ? [Math.floor(row.k / TICK_SEQ), row.bid, row.ask, row.bidQty, row.askQty]
        : [Math.floor(row.k / TICK_SEQ), row.bid, row.ask];
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > SAMPLE_ROWS_MAX_BYTES && rows.length) break;
      rows.push(item);
    }
    return {
      leg,
      columns: includeSrc ? ['t', 'bid', 'ask', 'bidQty', 'askQty', 'src'] : includeQty ? ['t', 'bid', 'ask', 'bidQty', 'askQty'] : ['t', 'bid', 'ask'],
      rows,
      next: found.length && (found.length === limit || rows.length < found.length) ? found[rows.length - 1].k : null,
      ...(db ? db.range(leg) : { firstAt: null, lastAt: null }), retentionDays: recording.retentionDays(),
    };
  }
  /** 到线信号的一页（第 30 节）：symbol 可省；after 是上一页的 next（信号 id），不含本身。 */
  function signalsPage(symbolRaw: unknown, afterRaw: unknown, limitRaw: unknown): SignalsView {
    const symbol = symbolRaw === null || symbolRaw === undefined || symbolRaw === '' ? null : upgradeKey(String(symbolRaw)) ?? reject('invalid_symbol', KEY_HINT);
    const after = cursorOf(afterRaw, 'after'), limit = limitOf(limitRaw, SAMPLES_PAGE_MAX);
    const found = ticksDb()?.signalsAfter(symbol, after, limit) ?? [], rows: SignalsView['rows'] = [];
    let bytes = 0;
    for (const row of found) {
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > SAMPLE_ROWS_MAX_BYTES && rows.length) break;
      rows.push(row);
    }
    return { symbol, rows, next: rows.length && (found.length === limit || rows.length < found.length) ? rows[rows.length - 1].id : null, retentionDays: recording.retentionDays() };
  }

  function updateSettings(body: unknown, command?: DexCommandWrite): Settings {
    if (!isObject(body)) return reject('invalid_body', '请求格式无效');
    const unknown = Object.keys(body).find(key => !['revision', 'global', 'symbols', 'confirmed', 'combos', 'pairs', 'auto'].includes(key));
    if (unknown) reject('invalid_body', `包含未知字段 ${unknown.slice(0, 40)}`);
    if (body.revision !== settings.revision) reject('stale_revision', '参数已被别处修改，请刷新后再改', 409);
    try {
      const global = body.global === undefined ? settings.global : readGlobalParams(body.global, settings.global);
      const symbols = { ...settings.symbols };
      if (body.symbols !== undefined) {
        if (!isObject(body.symbols) || Object.keys(body.symbols).length > 200) reject('invalid_body', '标的参数格式无效');
        for (const [raw, value] of Object.entries(body.symbols as Record<string, unknown>)) {
          const key = upgradeKey(raw) ?? reject('invalid_symbol', KEY_HINT);
          if (value === null) { delete symbols[key]; continue; }
          symbols[key] = readSymbolParams(value, symbols[key] ?? DEFAULT_SYMBOL);
        }
      }
      if (Object.keys(symbols).length > MAX_SAVED_SYMBOLS) reject('too_many', `最多保存 ${MAX_SAVED_SYMBOLS} 个配对的参数，先删掉不用的`);
      let confirmed = settings.confirmed;
      if (body.confirmed !== undefined) {
        if (!Array.isArray(body.confirmed) || body.confirmed.length > 400 || body.confirmed.some(item => typeof item !== 'string' || !upgradeKey(item))) reject('invalid_body', '已确认配对列表无效');
        confirmed = [...new Set((body.confirmed as string[]).map(item => upgradeKey(item)!))].sort();
      }
      let autoList = settings.auto;
      if (body.auto !== undefined) {
        if (!Array.isArray(body.auto) || body.auto.length > MAX_SAVED_SYMBOLS || body.auto.some(item => typeof item !== 'string' || !upgradeKey(item))) reject('invalid_body', '自动配置的配对列表无效');
        autoList = (body.auto as string[]).map(item => upgradeKey(item)!);
      }
      // 只留有保存参数的键：参数删掉的配对不再占自动配置的名额。
      autoList = [...new Set(autoList)].filter(key => key in symbols).sort();
      let combos = settings.combos;
      if (body.combos !== undefined) {
        if (!Array.isArray(body.combos) || body.combos.some(item => !COMBOS.includes(item as Combo))) reject('invalid_body', '自动配对组合列表无效');
        combos = COMBOS.filter(combo => (body.combos as unknown[]).includes(combo));
      }
      let custom = settings.pairs;
      if (body.pairs !== undefined) {
        if (!Array.isArray(body.pairs) || body.pairs.length > MAX_CUSTOM_PAIRS) reject('too_many', `手动配对最多 ${MAX_CUSTOM_PAIRS} 个`);
        custom = (body.pairs as unknown[]).map(readCustomPair);
        const keys = custom.map(customKey);
        const duplicate = keys.find((key, index) => keys.indexOf(key) !== index);
        if (duplicate) reject('duplicate_pair', `手动配对重复：${duplicate}`);
      }
      // 组合与手动配对都定下来后再查：只改组合（打开一个组合）也不能让手动配对与自动配对同键。
      // 升级前就有、组合也早已开着的同键手动配对（自动配对后来加了代码别名才同键）放过，不让每次无关的保存都失败；配对表里自动配对优先。
      const existing = (key: string, combo: Combo) => settings.combos.includes(combo) && settings.pairs.some(item => customKey(item) === key);
      const auto = custom.map(customKey).find(key => { const combo = autoComboOf(key); return combo && combos.includes(combo) && !existing(key, combo); });
      if (auto) reject('duplicate_pair', `${auto} 已是开启中的组合「${comboName(autoComboOf(auto)!)}」的自动配对，${body.pairs !== undefined ? '不必手动添加' : body.combos !== undefined ? '先删掉这个手动配对再开组合' : '先删掉这个手动配对或关掉该组合'}`);
      // 关掉的组合或删掉的手动配对上不能还有启用的配对或实盘持仓。
      const holding = [...held().keys()];
      const enabled = Object.entries(symbols).filter(([, params]) => params.enabled).map(([key]) => key);
      const customKeys = new Set(custom.map(customKey));
      const coveredAfter = (key: string) => { const combo = autoComboOf(key); return (combo !== null && combos.includes(combo)) || customKeys.has(key); };
      const coveredBefore = (key: string) => { const combo = autoComboOf(key); return (combo !== null && settings.combos.includes(combo)) || settings.pairs.some(item => customKey(item) === key); };
      for (const key of [...new Set([...enabled, ...holding, ...(arbConfig.enabled ? arbConfig.pairs : []), ...scalpActiveKeys()])]) {
        if (coveredBefore(key) && !coveredAfter(key)) reject('pair_busy', `${pairTitle(key)}（${key}）还启用着、正在剥头皮或有实盘持仓，先停用并平仓再关闭它的组合或删除手动配对`, 409);
      }
      const arbKeys = arbConfig.enabled ? arbConfig.pairs : [];
      for (const venue of LIVE_VENUES) {
        // 有持仓或自适应套利选中的配对也要订阅盘口，一并计入上限。
        const legsOf = (keys: string[]) => new Set([...new Set([...keys, ...holding, ...arbKeys])].flatMap(legsOfKey).filter(leg => leg.startsWith(`${venue}:`)));
        const legs = legsOf(enabled), before = legsOf(Object.entries(settings.symbols).filter(([, params]) => params.enabled).map(([key]) => key));
        // 只挡这次让腿变多的保存：升级前留下的超额状态不卡住无关的保存（改全局参数、确认规格）。
        if (legs.size > MAX_DEPTH_MARKETS && [...legs].some(leg => !before.has(leg))) reject('too_many', `${VENUE_NAMES[venue]} 一侧启用、自适应套利或有实盘持仓的市场最多 ${MAX_DEPTH_MARKETS} 个（各订阅完整盘口），先停用或平掉一些`);
      }
      for (const key of enabled) {
        const pair = pairOf(key), wasEnabled = settings.symbols[key]?.enabled === true;
        if (!wasEnabled) {
          const parsedEnabled = parsePairKey(key);
          if (parsedEnabled && pairUnitProblem(parsedEnabled.a, parsedEnabled.b, parsedEnabled.ratio) !== null) {
            reject('mismatch', `${pairTitle(key)} 两边规格不同，不能启用`);
          }
        }
        if (!pair && !wasEnabled) reject('unknown_symbol', `${pairTitle(key)}（${key}）不在当前配对里（组合未开启、手动配对未添加或目录尚未加载）`);
        // 只挡“这次新启用”的配对：已启用的配对规格降回待确认或不同时，开仓已由 eligible 挡住，
        // 若在这里也拒绝，任何无关的保存（加手动配对、改全局参数）都会被它卡住。
        if (wasEnabled) continue;
        if (pair && pair.identity === 'mismatch') reject('mismatch', `${pairTitle(key)} 两边规格不同，不能启用`);
        if (pair && pair.identity === 'review' && !confirmed.includes(key)) reject('unconfirmed', `${pairTitle(key)} 规格待确认，先在实盘准备页确认后再启用`);
      }
      const windowChanged = global.windowHours !== settings.global.windowHours || global.minSamples !== settings.global.minSamples;
      const pairsChanged = combos.join() !== settings.combos.join() || JSON.stringify(custom) !== JSON.stringify(settings.pairs);
      const usedBefore = usedVenues();
      const next = { revision: settings.revision + 1, global, symbols, confirmed, combos, pairs: custom, auto: autoList };
      ++configSaveSeq;
      store.saveSettings(next, now(), `参数已更新（版本 ${next.revision}）${pairsChanged ? `，组合：${combos.map(comboName).join('、') || '无'}，手动配对 ${custom.length} 个` : ''}`, command);
      settings = next;
      autoKeys = new Set(autoList);
      // 统计窗口随基线窗口变；不再用自动配置的配对不留缓存。
      for (const key of [...autoStats.keys()]) if (windowChanged || !autoKeys.has(key)) autoStats.delete(key);
      if (windowChanged) trackers.clear();
      if (pairsChanged) {
        // 新用到的场所马上取一次目录（Entropy 没用到时十分钟才取一次，标记价与资金费会旧）。
        const used = usedVenues();
        for (const runtime of live.values()) if (used.has(runtime.venue) && !usedBefore.has(runtime.venue)) runtime.nextCatalog = -Infinity;
        syncStreams(); rebuildPairs();
        if (!accountReads.has('xyz') && xyzConfigured()) scheduleImmediateAccountsRefresh();
      }
      clearArbCaches();
      updateDepth();
      queueActiveBaselines();
      return settings;
    } catch (error) {
      if (error instanceof ParamsError) return reject('invalid_params', error.message);
      throw error;
    }
  }

  function catalogs(): Record<VenueId, CatalogEntry[]> {
    const entries = (markets: MarketSpec[]) => markets.map(market => ({ symbol: market.symbol, mark: market.mark })).sort((x, y) => x.symbol < y.symbol ? -1 : x.symbol > y.symbol ? 1 : 0);
    return { var: entries([...varMarkets.values()]), rh: entries(live.get('rh')!.markets), lighter: entries(live.get('lighter')!.markets), entropy: entries(live.get('entropy')!.markets), xyz: entries(live.get('xyz')!.markets) };
  }

  function readiness(): ReadinessView {
    const time = now();
    const used = usedVenues();
    const venues = venueStatusList(used);
    const enabled = pairs
      .filter(pair => storedOf(pair.key).enabled || isArbPair(pair.key))
      .map(pair => ({
        symbol: pair.symbol,
        a: pair.a,
        b: pair.b,
        eligible: eligible(pair),
        aFeeBps: legFeeFor(pair.a.venue, pair.a.market.takerFeeBps, settings.global, isL2BandPair(pair.key)),
        bFeeBps: legFeeFor(pair.b.venue, pair.b.market.takerFeeBps, settings.global, isL2BandPair(pair.key)),
      }));
    const items: ReadinessItem[] = [];
    const varFresh = varSource.ok !== null && time - varSource.ok < 3 * VAR_POLL_MS;
    const active = venues.filter(item => item.enabled);
    const venueText = active.map(item => `${item.name} ${item.stream?.connected ? '已连接' : item.stream?.lastError ?? '未连接'}`).join('；');
    const varUsed = used.has('var');
    items.push({ key: 'collect', status: (!varUsed || varFresh) && active.length > 0 && active.every(item => item.stream?.connected) ? 'ok' : 'warn', label: '行情采集',
      detail: `${varUsed ? `Var ${varFresh ? '正常' : varSource.error ?? '未取到'}；` : ''}${venueText || '没有采集中的行情流场所'}` });
    const firstSampleAt = firstSample === undefined ? (firstSample = store.firstSampleAt()) : firstSample;
    const span = firstSampleAt === null ? 0 : (time - firstSampleAt) / 86_400_000;
    items.push({ key: 'baseline', status: span >= READY_BASELINE_DAYS ? 'ok' : 'warn', label: `基线至少 ${READY_BASELINE_DAYS} 天`, detail: `已采集 ${span.toFixed(1)} 天（保留 14 天）` });
    const label = (row: (typeof enabled)[number]) => `${row.symbol}（${VENUE_NAMES[row.a.venue]} ↔ ${VENUE_NAMES[row.b.venue]}）`;
    items.push({ key: 'enabled', status: enabled.length ? 'ok' : 'warn', label: '选定配对', detail: enabled.length ? enabled.map(label).join('、') : '还没有启用任何配对（在「价差总览」选择策略模式）' });
    const unconfirmed = enabled.filter(row => !row.eligible);
    items.push({ key: 'identity', status: unconfirmed.length ? 'warn' : 'ok', label: '合约规格核对', detail: unconfirmed.length ? `待确认：${unconfirmed.map(label).join('、')}` : '已启用配对的两边规格均已核对' });
    const unknownFee = enabled.filter(row => row.aFeeBps === null || row.bFeeBps === null);
    items.push({ key: 'fees', status: unknownFee.length ? 'warn' : 'ok', label: '两腿手续费', detail: unknownFee.length ? `手续费未知（不开仓）：${unknownFee.map(label).join('、')}；可在全局参数里填手动值` : '已启用配对两腿的手续费都已知（目录或手动值）' });
    const depth = active.flatMap(item => item.depth);
    const stale = depth.filter(item => item.at === null || time - item.at > DEPTH_STALE_MS || item.error !== null);
    items.push({ key: 'depth', status: depth.length && !stale.length ? 'ok' : 'warn', label: '盘口（行情流）', detail: depth.length ? `${depth.length - stale.length}/${depth.length} 条腿的盘口已同步${stale.length ? `；缺：${stale.map(item => `${item.key}${item.error ? `（${item.error}）` : ''}`).join('、')}` : ''}` : '没有启用配对，未订阅盘口' });
    const enabledVar = enabled.some(row => row.a.venue === 'var' || row.b.venue === 'var');
    if (enabledVar || !enabled.length) {
      const sortedAges = [...ages].sort((a, b) => a - b);
      const age = sortedAges.length ? sortedAges[Math.floor(sortedAges.length / 2)]! : null;
      // 有 token 询价且最近三轮内成功过，就按询价的延迟算；否则仍看公开报价的中位延迟。
      // 询价算数的条件：最近三轮内的上一次拉取里，已启用或有持仓的配对全部询到。有失败或没询的仍按公开报价的时效判断，并写出各有几个。
      const token = quoter?.view() ?? null, last = lastPoll, asked = last && time - last.at <= 3 * VAR_POLL_MS ? last : null;
      const tokenLive = token?.status === 'ready' && token.lagMs !== null && !!asked && asked.tokenOk > 0 && asked.tokenFailed === 0 && asked.tokenSkipped === 0;
      const tokenNote = !token ? '' : token.status !== 'ready' ? `Var token 询价${token.statusName}${token.error ? `（${token.error}）` : ''}，`
        : asked && asked.tokenOk + asked.tokenFailed + asked.tokenSkipped > 0 ? `Var token 询价上一轮成功 ${asked.tokenOk}、失败 ${asked.tokenFailed}、未询 ${asked.tokenSkipped}${token.error ? `（${token.error}）` : ''}，` : 'Var token 已配置但上一轮没有要询价的配对，';
      const publicAge = age === null ? '还没有样本' : `公开报价收到时已过去 ${fmt(age / 1000, 0)} 秒（中位数）`;
      items.push({ key: 'latency', status: tokenLive || (age !== null && age < 45_000) ? 'ok' : 'warn', label: 'Var 报价时效', detail: tokenLive
        ? `判断时刻用 token 询价，收到时距 Var 报价时刻 ${fmt(token.lagMs! / 1000, 1)} 秒；信号仍按公开报价发现，${publicAge}`
        : `${publicAge}；${tokenNote}实盘须每个带 Var 腿的配对都有实时询价` });
    }
    const liveLimitSnap = liveTrader?.settings().limits;
    items.push({ key: 'limits', status: 'ok', label: '风控限额',
      detail: liveLimitSnap
        ? `单笔 ≤ ${fmt(liveLimitSnap.perTradeUsd, 0)} 美元，同时最多 ${liveLimitSnap.maxOpen} 笔，当日亏损 ≤ ${fmt(liveLimitSnap.dailyLossUsd, 0)} 美元`
        : `最多 ${settings.global.maxOpenPositions} 笔，名义合计 ≤ ${fmt(settings.global.maxTotalNotionalUsd, 0)} 美元，当日亏损 ≤ ${fmt(settings.global.dailyLossLimitUsd, 0)} 美元` });
    const orderVenues = [...new Set(enabled.flatMap(row => [row.a.venue, row.b.venue]))].filter(venue => venue !== 'var').map(venue => VENUE_NAMES[venue]);
    // 实盘只在两腿都是行情流场所的配对上做；没有这样的已启用配对时按三个基准账户（Lighter 主网、Lighter RH、Entropy）核对，剥头皮预计发单时额外纳入剥头皮账户。
    const liveRows = enabled.filter(row => row.a.venue !== 'var' && row.b.venue !== 'var');
    const baseNeeded: AccountVenue[] = liveRows.length
      ? ([...new Set(liveRows.flatMap(row => [row.a.venue, row.b.venue]))] as AccountVenue[])
      : ['lighter', 'rh', 'entropy'];
    const needed: AccountVenue[] = scalpTrader?.ordersExpected() && !baseNeeded.includes('entropy_scalp')
      ? [...baseNeeded, 'entropy_scalp']
      : baseNeeded;
    const keys = accountSource(), have = keys.problem ? [] : activeAccountVenues(keys.accounts), missing = needed.filter(venue => !have.includes(venue));
    const names = (venues: AccountVenue[]) => venues.map(venue => ACCOUNT_VENUE_NAMES[venue]).join('、');
    const accountReadFor = (venue: AccountVenue) => {
      const hash = accountHashOf(venue, keys.accounts);
      const read = hash ? accountReads.get(venue) : undefined;
      return read && read.hash === hash ? read : undefined;
    };
    // 录入了但读不到（编号填错、账户不存在、接口不通）不算就绪：最近一次读取失败且没有时限内的读数。
    const unread = have.filter(venue => { const read = accountReadFor(venue); return !!read?.error && !(read.at !== null && time - read.at <= ACCOUNT_STALE_MS); });
    items.push({ key: 'accounts', status: keys.problem ? 'warn' : !have.length ? 'todo' : missing.length || unread.length ? 'warn' : 'ok', label: '场所账户',
      detail: keys.problem ? keys.problem : !have.length ? '还没有录入：在本页「实盘」一栏里按场所填账户与 API 私钥（只读余额的话，也可在服务器上执行 sudo bash install.sh --set-dex-keys 只录账户编号）'
        : `已录入 ${names(have)}${missing.length ? `；还缺 ${names(missing)}` : ''}${unread.length ? `；读不到 ${names(unread)}（核对录入的账户，原因见账户资金一项）` : ''}` });
    const signerIssue = liveTrader ? signerProblem() : null, keyed = liveKeys?.view() ?? null;
    const keyedNames = keyed ? KEY_VENUES.filter(venue => keyed[venue]).map(venue => ACCOUNT_VENUE_NAMES[venue]) : [];
    items.push({ key: 'lighter_order', status: !liveTrader ? 'todo' : signerIssue || !keyedNames.length ? 'warn' : 'ok', label: '行情流场所的下单连接器',
      detail: !liveTrader ? '这个服务没有开启实盘下单' : `Lighter 主网、Lighter RH、Entropy、XYZ（独立账户或复用 Entropy 凭据）、Entropy 剥头皮（独立账户）的下单已接入；${signerIssue ? `Lighter 签名器不可用（${signerIssue}），两条 Lighter 链暂时下不了单；` : ''}${keyedNames.length ? `已录入下单凭据：${keyedNames.join('、')}` : '还没有录入下单凭据（在本页「实盘」一栏录入）'}${orderVenues.length ? `；已启用配对用到 ${orderVenues.join('、')}` : ''}；带 Var 腿的配对不上实盘` });
    if (liveTrader) {
      const current = liveTrader.settings(), stopped = liveTrader.halt();
      items.push({ key: 'live', status: current.on && current.pairs.length && !stopped ? 'ok' : 'warn', label: '实盘开关',
        detail: stopped ? `实盘已停止：${stopped}` : !current.on ? '实盘总开关关着，不会下真实订单' : !current.pairs.length ? '总开关已开，但还没有已启用的实盘配对（在「价差总览」选择自适应或普通）' : `实盘按策略信号开平仓：当前联动 ${current.pairs.length} 个配对（在「价差总览」切换模式并自动同步），单笔 ≤ ${fmt(current.limits.perTradeUsd, 0)} 美元，同时 ≤ ${current.limits.maxOpen} 笔，当日亏损 ≤ ${fmt(current.limits.dailyLossUsd, 0)} 美元` });
    }
    if (enabledVar || !enabled.length) items.push({ key: 'var_order', status: 'todo', label: 'Var 下单接口', detail: 'Var 没有公开交易接口；询价已可用 token 读取（各类标的的写法以实盘准备页的询价状态为准），成交接口尚未确认、尚未接入' });
    if (!have.length) items.push({ key: 'funding', status: 'todo', label: '两边账户资金', detail: `每个用到的场所各需保证金（Lighter、Entropy 与 XYZ 用 USDC，Lighter RH 用 USDG）；录入场所账户后这里显示各场所的余额，每个场所可用余额至少 ${READY_FUNDING_USD} 才算就绪` });
    else {
      const lines = have.map(venue => {
        const read = accountReadFor(venue), fresh = !!read && read.at !== null && time - read.at <= ACCOUNT_STALE_MS;
        const text = !read || read.at === null || !read.snapshot ? `${ACCOUNT_VENUE_NAMES[venue]} ${read?.error ? `读取失败（${read.error}）` : '还没有读到'}`
          : `${ACCOUNT_VENUE_NAMES[venue]} 可用 ${fmt(read.snapshot.available, 2)}、权益 ${fmt(read.snapshot.collateral, 2)} ${COLLATERAL_ASSET[venue]}，持仓 ${read.snapshot.positions.length} 个${fresh ? '' : `（${read.error ? `读取失败：${read.error}）` : '读数已过期'}）`}`;
        return { venue, text, ok: fresh && !!read?.snapshot && read.snapshot.available >= READY_FUNDING_USD };
      });
      const short = needed.filter(venue => !lines.some(line => line.venue === venue && line.ok));
      items.push({ key: 'funding', status: short.length ? 'warn' : 'ok', label: '两边账户资金', detail: `${lines.map(line => line.text).join('；')}${short.length ? `；可用余额至少 ${READY_FUNDING_USD} 才算就绪，未达到：${names(short)}` : ''}` });
    }
    items.push({ key: 'monitor', status: liveTrader ? 'ok' : 'todo', label: '实盘监控与告警', detail: liveTrader ? '单腿、持仓与账户对不上、当日亏损到上限、需要人工处理的持仓，经执行服务发飞书（设置页配了飞书才收得到）' : '这个服务没有开启实盘下单' });
    return { now: time, items, ready: items.every(item => item.status === 'ok'), markets: catalogs() };
  }

  /** 方向的中文：卖 A 场所 / 买 B 场所。 */
  function directionText(pair: PairInfo, direction: Position['direction']): string {
    return DIRECTION_NAMES[direction].replace('A', VENUE_NAMES[pair.a.venue]).replace('B', VENUE_NAMES[pair.b.venue]);
  }

  function markPriceFor(venue: AccountVenue, symbol: string, size: number, valueUsd: number, time: number): { markPrice: number | null; markEstimated: boolean } {
    const marketVenue = marketVenueOf(venue);
    const runtime = live.get(marketVenue);
    const market = runtime?.markets.find(item => (isHyperliquidVenue(marketVenue) ? (item.coin ?? hyperliquidCoinOf(marketVenue, item.symbol)) === symbol || item.symbol === symbol : item.symbol === symbol));
    if (market) {
      const liveMark = runtime?.stream?.topAt(market.id, time)?.mark ?? market.mark;
      if (typeof liveMark === 'number' && Number.isFinite(liveMark) && liveMark > 0) return { markPrice: liveMark, markEstimated: false };
    }
    const abs = Math.abs(size);
    if (abs > 0 && Number.isFinite(valueUsd) && valueUsd > 0) return { markPrice: valueUsd / abs, markEstimated: true };
    return { markPrice: null, markEstimated: false };
  }


  const boundedInt = (raw: unknown, name: string, min: number, max: number, fallback: number): number => {
    if (raw === undefined || raw === null || raw === '') return fallback;
    let value: number;
    if (typeof raw === 'number') value = raw;
    else if (typeof raw === 'string' && /^\d{1,3}$/.test(raw)) value = Number(raw);
    else return reject('invalid_params', `${name} 须为 ${min}–${max} 的整数`);
    if (!Number.isSafeInteger(value) || value < min || value > max) return reject('invalid_params', `${name} 须为 ${min}–${max} 的整数`);
    return value;
  };
  const optionalFlag = (raw: unknown, name: string, fallback = true): boolean => {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (raw === true || raw === '1') return true;
    if (raw === false || raw === '0') return false;
    return reject('invalid_params', `${name} 须为 0 或 1`);
  };

  const readEquityCurves = createAccountCurveReader(store, ACCOUNT_STALE_MS, ACCOUNT_SNAPSHOT_GAP_MS);
  function accountsView(options?: { venue?: unknown; trades?: unknown; funding?: unknown; points?: unknown; live?: unknown }): AccountsView {
    const historyVenue = options?.venue ?? 'all';
    if (historyVenue !== 'all' && !ACCOUNT_VENUES.some(venue => venue === historyVenue)) return reject('invalid_params', '账户场所无效');
    const tradesLimit = boundedInt(options?.trades, 'trades', 0, ACCOUNT_HISTORY_LIMIT, ACCOUNT_HISTORY_LIMIT);
    const fundingLimit = boundedInt(options?.funding, 'funding', 0, ACCOUNT_HISTORY_LIMIT, ACCOUNT_HISTORY_LIMIT);
    const pointsLimit = boundedInt(options?.points, 'points', 0, ACCOUNT_CURVE_POINTS_MAX, ACCOUNT_CURVE_POINTS_MAX);
    const includeLive = optionalFlag(options?.live, 'live', true);
    const time = now(), cutoff = time - ACCOUNT_HISTORY_WINDOW_MS;
    const { accounts, problem } = accountSource();
    const keysRead = liveKeys?.read();
    const configured = problem ? [] : activeAccountVenues(accounts);
    const configuredSet = new Set(configured);
    const xyzShown = configuredSet.has('xyz') || Boolean(keysRead?.keys.xyz) || xyzConfigured() || accountReads.has('xyz') || accountHistories.has('xyz');
    const scalpShown = configuredSet.has('entropy_scalp') || Boolean(keysRead?.keys.entropy_scalp)
      || accountReads.has('entropy_scalp') || accountHistories.has('entropy_scalp')
      || Boolean(scalpTrader?.ordersExpected());
    const venuesToShow = ACCOUNT_VENUES.filter(venue => (venue !== 'xyz' || xyzShown) && (venue !== 'entropy_scalp' || scalpShown));
    const xyzHash = configuredSet.has('xyz') ? accountHashOf('xyz', accounts) : null;
    const entHash = configuredSet.has('entropy') ? accountHashOf('entropy', accounts) : null;
    const xyzRead = xyzHash ? accountReads.get('xyz') : undefined;
    const entRead = entHash ? accountReads.get('entropy') : undefined;
    const xyzSeparate = Boolean(accounts.xyz && (!accounts.entropy || accounts.xyz.address.toLowerCase() !== accounts.entropy.address.toLowerCase()));
    const xyzUnifiedShared = !xyzSeparate && configuredSet.has('entropy') && configuredSet.has('xyz')
      && ((xyzRead?.hash === xyzHash && xyzRead.snapshot?.accountMode === 'unifiedAccount')
        || (entRead?.hash === entHash && entRead.snapshot?.accountMode === 'unifiedAccount'));
    const scalpSameAsMain = configuredSet.has('entropy') && configuredSet.has('entropy_scalp')
      && Boolean(accounts.entropy?.address && accounts.entropy_scalp?.address && accounts.entropy.address.toLowerCase() === accounts.entropy_scalp.address.toLowerCase());
    const scalpSameAsXyz = !scalpSameAsMain && configuredSet.has('xyz') && configuredSet.has('entropy_scalp')
      && Boolean((accounts.xyz?.address ?? accounts.entropy?.address) && accounts.entropy_scalp?.address
        && (accounts.xyz?.address ?? accounts.entropy?.address)!.toLowerCase() === accounts.entropy_scalp.address.toLowerCase());
    const scalpDuplicateTarget: 'entropy' | 'xyz' | null = scalpSameAsMain ? 'entropy' : scalpSameAsXyz ? 'xyz' : null;
    const venues: VenueAccountView[] = [];
    const positionsList: VenuePositionView[] = [];
    const tradesList: AccountTrade[] = [];
    const fundingList: AccountFunding[] = [];
    const curveScopes = configured
      .filter(venue => !(venue === 'xyz' && xyzUnifiedShared) && !(venue === 'entropy_scalp' && scalpDuplicateTarget !== null))
      .map(venue => ({ venue, hash: accountHashOf(venue, accounts)! }));
    const curves = readEquityCurves(curveScopes, cutoff, pointsLimit);

    for (const venue of venuesToShow) {
      const isConf = configuredSet.has(venue);
      const hash = isConf ? accountHashOf(venue, accounts) : null;
      const rawRead = isConf && hash ? accountReads.get(venue) : undefined;
      const read = rawRead && rawRead.hash === hash ? rawRead : undefined;
      const rawHist = isConf && hash ? accountHistories.get(venue) : undefined;
      const hist = rawHist && rawHist.hash === hash ? rawHist : undefined;
      const snap = read?.snapshot ?? null;
      const at = read?.at ?? null;
      const stale = isConf ? !(at !== null && at <= time && time - at <= ACCOUNT_STALE_MS) : false;
      const equity = snap ? (snap.equity ?? snap.collateral) : null;
      const unrealizedPnl = snap ? (snap.unrealizedPnl ?? null) : null;
      const posRealizedKnown = snap && (snap.positions.length === 0 || snap.positions.every(item => item.realizedPnl !== null && item.realizedPnl !== undefined));
      const positionRealizedPnl = snap && posRealizedKnown ? snap.positions.reduce((sum, item) => sum + (item.realizedPnl ?? 0), 0) : null;
      const credVenue = venue === 'xyz' && accounts.xyz ? 'xyz' : keyVenueOf(venue, keysRead?.keys);
      const hasTradingKey = !keysRead?.problem && Boolean(keysRead?.keys[credVenue]) && (!accounts[credVenue] || (
        credVenue === 'entropy'
          ? keysRead?.keys.entropy?.address === accounts.entropy?.address
          : credVenue === 'xyz'
            ? keysRead?.keys.xyz?.address === accounts.xyz?.address
            : credVenue === 'entropy_scalp'
              ? keysRead?.keys.entropy_scalp?.address === accounts.entropy_scalp?.address
              : keysRead?.keys[credVenue]?.accountIndex === accounts[credVenue]?.accountIndex
      ));
      const singleCurve = curves.venues.get(venue);
      const histSnap = hist?.snapshot ?? null;
      const historyAt = hist?.at ?? null;
      const historyStale = isConf ? !(historyAt !== null && historyAt <= time && time - historyAt <= ACCOUNT_HISTORY_STALE_MS) : false;
      const summary = histSnap?.summary ?? { tradeCount: 0, volumeUsd: 0, feeUsd: null, realizedPnlUsd: null, fundingUsd: null };

      venues.push({
        venue,
        name: ACCOUNT_VENUE_NAMES[venue],
        collateralAsset: COLLATERAL_ASSET[venue],
        configured: isConf,
        hasTradingKey,
        accountMode: snap?.accountMode ?? null,
        ...((venue === 'xyz' && xyzUnifiedShared)
          ? { sharedMarginWith: 'entropy' as const }
          : (venue === 'entropy_scalp' && scalpDuplicateTarget !== null)
            ? { sharedMarginWith: scalpDuplicateTarget }
            : {}),
        at,
        stale,
        error: read?.error ?? null,
        equity,
        collateral: snap ? snap.collateral : null,
        available: snap ? snap.available : null,
        marginUsed: snap ? (snap.marginUsed ?? null) : null,
        unrealizedPnl,
        positionRealizedPnl,
        positionsCount: snap ? snap.positions.length : 0,
        assets: snap?.assets ?? [],
        historyAt,
        historyStale,
        authRequired: histSnap?.authRequired ?? false,
        tradesError: histSnap?.tradesError ?? hist?.error ?? null,
        fundingError: histSnap?.fundingError ?? hist?.error ?? null,
        pnlError: histSnap?.pnlError ?? hist?.error ?? null,
        tradesTruncated: histSnap?.tradesTruncated ?? false,
        fundingTruncated: histSnap?.fundingTruncated ?? false,
        summary,
        equityCurve: singleCurve?.points ?? [],
        ...(pointsLimit > 0 && { equityCoverage: singleCurve?.coverage ?? { from: null, to: null, samples: 0, gaps: 0, lastGap: null } }),
        pnlCurve: sampleExtrema(histSnap?.pnlSeries ?? [], pointsLimit, point => point.at, point => point.pnlUsd),
        ...((venue === 'lighter' || venue === 'rh') && isConf && hash ? (() => {
          const tierRead = lighterTierReads.get(venue);
          const validTier = tierRead && tierRead.hash === hash ? tierRead : null;
          const acc = accounts[venue];
          const shardCount = snap?.lighterShardCount ?? validTier?.shardCount ?? (acc ? lighterAccountIndicesOf(acc).length : 1);
          const tier = snap?.lighterTier ?? validTier?.tier ?? null;
          return {
            ...(tier ? { lighterTier: tier } : {}),
            ...(shardCount > 1 || tier ? { lighterShardCount: shardCount } : {}),
          };
        })() : {}),
      });

      const duplicateScalpMain = venue === 'entropy_scalp' && scalpDuplicateTarget !== null;
      if (snap && !duplicateScalpMain) {
        for (const item of snap.positions) {
          const { markPrice, markEstimated } = markPriceFor(venue, item.symbol, item.size, item.valueUsd, time);
          const itemUnrealized = item.unrealizedPnl ?? null;
          const basis = item.entryPrice && Math.abs(item.size) > 0 ? item.entryPrice * Math.abs(item.size) : item.valueUsd;
          positionsList.push({
            venue,
            venueName: ACCOUNT_VENUE_NAMES[venue],
            collateralAsset: COLLATERAL_ASSET[venue],
            symbol: item.symbol,
            size: item.size,
            side: item.size >= 0 ? 'long' : 'short',
            valueUsd: item.valueUsd,
            entryPrice: item.entryPrice ?? null,
            markPrice,
            markEstimated,
            unrealizedPnl: itemUnrealized,
            unrealizedPnlPct: itemUnrealized !== null && basis > 0 ? itemUnrealized / basis : null,
            realizedPnl: item.realizedPnl ?? null,
            liquidationPrice: item.liquidationPrice ?? null,
            leverage: item.leverage ?? null,
            marginMode: item.marginMode ?? null,
          });
        }
      }
      if (histSnap && (historyVenue === 'all' ? !duplicateScalpMain : venue === historyVenue)) {
        tradesList.push(...histSnap.trades);
        fundingList.push(...histSnap.funding);
      }
    }

    tradesList.sort((a, b) => b.at - a.at);
    fundingList.sort((a, b) => b.at - a.at);
    const configuredViews = venues.filter(item => item.configured);
    const activeSummaryViews = configuredViews.filter(item => !(item.venue === 'entropy_scalp' && scalpDuplicateTarget !== null));
    const withSnap = activeSummaryViews.filter(item => item.equity !== null);
    const balanceViews = withSnap.filter(item => !item.sharedMarginWith);
    const withHistory = activeSummaryViews.filter(item => item.historyAt !== null);
    const feeList = withHistory.filter(item => !item.tradesError && item.summary.feeUsd !== null);
    const realizedList = withHistory.filter(item => !item.tradesError && item.summary.realizedPnlUsd !== null);
    const fundingSummaryList = withHistory.filter(item => !item.fundingError && item.summary.fundingUsd !== null);
    const liveData = liveTrader?.view() ?? null;
    const elapsedSinceRefresh = monoNow() - lastManualRefreshMono;
    const cooldownMs = elapsedSinceRefresh >= 0 && elapsedSinceRefresh < ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS
      ? ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS - elapsedSinceRefresh
      : 0;

    return {
      now: time,
      windowDays: Math.round(ACCOUNT_HISTORY_WINDOW_MS / 86_400_000),
      refreshing: activeRefresh !== null,
      cooldownMs,
      keysProblem: problem,
      signerProblem: liveTrader ? signerProblem() : null,
      totals: {
        configured: configured.length,
        fresh: configuredViews.filter(item => !item.stale).length,
        staleVenues: configuredViews.filter(item => item.stale).map(item => item.venue),
        errorVenues: configuredViews.filter(item => item.error !== null).map(item => item.venue),
        complete: configured.length > 0 && configuredViews.every(item => item.equity !== null && !item.stale),
        equityUsd: balanceViews.length ? balanceViews.reduce((sum, item) => sum + item.equity!, 0) : null,
        collateralUsd: balanceViews.length ? balanceViews.reduce((sum, item) => sum + item.collateral!, 0) : null,
        availableUsd: balanceViews.length ? balanceViews.reduce((sum, item) => sum + item.available!, 0) : null,
        marginUsedUsd: withSnap.length && withSnap.every(item => item.marginUsed !== null) ? withSnap.reduce((sum, item) => sum + item.marginUsed!, 0) : null,
        unrealizedPnlUsd: withSnap.length && withSnap.every(item => item.unrealizedPnl !== null) ? withSnap.reduce((sum, item) => sum + item.unrealizedPnl!, 0) : null,
        positionsCount: positionsList.length,
        positionsNotionalUsd: positionsList.reduce((sum, item) => sum + item.valueUsd, 0),
        tradeCount30d: withHistory.reduce((sum, item) => sum + item.summary.tradeCount, 0),
        volumeUsd30d: withHistory.reduce((sum, item) => sum + item.summary.volumeUsd, 0),
        feeUsd30d: activeSummaryViews.length > 0 && withHistory.length === activeSummaryViews.length && feeList.length === activeSummaryViews.length
          ? feeList.reduce((sum, item) => sum + item.summary.feeUsd!, 0)
          : null,
        realizedPnlUsd30d: realizedList.length ? realizedList.reduce((sum, item) => sum + item.summary.realizedPnlUsd!, 0) : null,
        realizedVenues: realizedList.map(item => item.venue),
        fundingUsd30d: fundingSummaryList.length ? fundingSummaryList.reduce((sum, item) => sum + item.summary.fundingUsd!, 0) : null,
        fundingVenues: fundingSummaryList.map(item => item.venue),
        liveTrades: liveData?.totals.trades ?? 0,
        liveNetUsd: liveData?.totals.netUsd ?? 0,
        liveTodayNetUsd: liveData?.todayNetUsd ?? 0,
        liveWins: liveData?.totals.wins ?? 0,
        liveOpenCount: liveData?.positions.length ?? 0,
      },
      venues,
      positions: positionsList,
      trades: tradesList.slice(0, tradesLimit),
      funding: fundingList.slice(0, fundingLimit),
      equityCurve: curves.combined?.points ?? [],
      ...(curves.combined && { equityCoverage: curves.combined.coverage }),
      equityComplete: curves.complete,
      liveTrades: includeLive ? (liveData?.trades ?? []) : [],
      venueNames: VENUE_NAMES,
    };
  }

  function refreshAccountsNow(): AccountsRefreshResult {
    const mono = monoNow();
    if (liveStop.signal.aborted) return { triggered: false, cooldownMs: 0, refreshing: false };
    const elapsed = mono - lastManualRefreshMono;
    if (elapsed >= 0 && elapsed < ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS) {
      return { triggered: false, cooldownMs: ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS - elapsed, refreshing: activeRefresh !== null };
    }
    if (activeRefresh) {
      return { triggered: false, cooldownMs: Math.max(1000, ACCOUNT_MANUAL_REFRESH_COOLDOWN_MS - Math.max(0, elapsed)), refreshing: true };
    }
    lastManualRefreshMono = mono;
    const accEpoch = ++accountsScheduleEpoch, histEpoch = ++historyScheduleEpoch;
    nextAccounts = mono + ACCOUNT_POLL_MS;
    nextAccountHistory = mono + ACCOUNT_HISTORY_POLL_MS;
    const signalFor = () => anySignal([liveStop.signal], REQUEST_TIMEOUT_MS);
    const run: Promise<void> = Promise.all([refreshAccountsCoordinated(signalFor), refreshAccountHistory(signalFor)])
      .then(() => undefined, error => { log(`varlighter: 手动刷新账户失败：${scrub(message(error))}`); })
      .finally(() => {
        const doneMono = monoNow();
        if (accountsScheduleEpoch === accEpoch) nextAccounts = doneMono + ACCOUNT_POLL_MS;
        if (historyScheduleEpoch === histEpoch) nextAccountHistory = doneMono + ACCOUNT_HISTORY_POLL_MS;
        if (activeRefresh === run) activeRefresh = null;
      });
    activeRefresh = run;
    return { triggered: true, cooldownMs: 0, refreshing: true };
  }

  function arbView(): ArbView {
    const time = now();
    const openByPair = heldByPair(), allOpen = liveTrader?.active() ?? [];
    const openNotionalUsd = allOpen.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0);
    const todayNetUsd = viewTodayNetUsd(time);
    const risk = { openPositions: allOpen.length, openNotionalUsd, dailyNetUsd: todayNetUsd, openKeys: [...openByPair.keys()], memo: { venues: new Map() } as BlockerMemo };
    const arbOpen = allOpen.filter(item => item.strategy?.arb === true);
    const arbOpenNotionalUsd = arbOpen.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0);
    const liveCfg = liveTrader?.settings() ?? null;
    const liveSet = new Set(liveCfg?.pairs ?? []);
    const arbSet = new Set(arbConfig.pairs);
    const activeArbSet = new Set(arbConfig.enabled ? arbConfig.pairs : []);
    const candidatePairs = pairs.filter(pair => pair.a.venue !== 'var' && pair.b.venue !== 'var' && pair.identity !== 'mismatch');
    const priority = (pair: PairInfo): number => {
      if (activeArbSet.has(pair.key)) return 0;
      const combo = `${pair.a.venue}|${pair.b.venue}`;
      if (combo === 'xyz|entropy') return 1;
      if (combo === 'lighter|xyz') return 2;
      if (combo === 'rh|xyz') return 3;
      if (combo === 'lighter|entropy') return 4;
      return 5;
    };
    candidatePairs.sort((x, y) => priority(x) - priority(y) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));

    const candidates: ArbCandidateView[] = [];
    let readyPairs = 0, sentSum = 0, filledSum = 0, singleSum = 0, slipSum = 0, slipCount = 0;

    for (const pair of candidatePairs) {
      const sample = latest.get(pair.key) ?? null;
      const stored = storedOf(pair.key);
      const regime = regimeOf(pair.kind, time);
      const clips = openByPair.get(pair.key) ?? [];
      const track = trackerForView(pair);
      const baseline = baselineValueFor(track, pair, time, clips, regime);
      const openClipNotional = clips.reduce((sum, item) => sum + remainingNotionalOf(item), 0);
      const bucket = bucketOf(arbConfig.clipUsd);
      const spread = sample ? spreadOf(sample, bucket) : null;
      const midBps = sample ? midBasis(sample) : null;
      const fees = feesFor(pair, settings.global, arbConfig.profile === 'l2_band');
      const feeRoundTripBps = fees ? 2 * (fees.aFeeBps + fees.bFeeBps) : null;
      const adaptive = arbSnapshotForView(pair, time, activeArbSet.has(pair.key) || clips.length > 0);
      if (adaptive?.ready) readyPairs++;
      const telemetry = viewArbTelemetry(pair.key, time);
      if (activeArbSet.has(pair.key) || telemetry.sentCount > 0) {
        sentSum += telemetry.sentCount;
        filledSum += telemetry.filledCount;
        singleSum += telemetry.singleLegCount;
        if (telemetry.ewmaSlippageBps !== null) { slipSum += telemetry.ewmaSlippageBps; slipCount++; }
      }
      const showGate = activeArbSet.has(pair.key) && (arbConfig.profile === 'l2_band' || clips.length < arbConfig.maxClipsPerPair);
      const gate = showGate ? gateOf(pair, stored, sample, baseline, !track, risk, time, clips) : null;
      candidates.push({
        key: pair.key,
        symbol: pair.symbol,
        name: pair.name,
        a: { ...legRef(pair.a), growthMode: pair.a.market.growthMode ?? null, minQuote: pair.a.market.minQuote },
        b: { ...legRef(pair.b), growthMode: pair.b.market.growthMode ?? null, minQuote: pair.b.market.minQuote },
        ratio: pair.ratio,
        kind: pair.kind,
        kindName: KIND_NAMES[pair.kind],
        identity: pair.identity,
        eligible: eligible(pair),
        strategyEnabled: stored.enabled,
        liveSelected: liveSet.has(pair.key),
        arbSelected: arbSet.has(pair.key),
        regime,
        sampleAt: sample?.t ?? null,
        midBps,
        sellABps: spread?.sellA ?? null,
        buyABps: spread?.buyA ?? null,
        richDeviation: baseline && spread ? spread.sellA - baseline.median : null,
        cheapDeviation: baseline && spread ? baseline.median - spread.buyA : null,
        bookCostBps: spread ? spread.buyA - spread.sellA : null,
        feeRoundTripBps,
        aFundingHourly: sample?.aFunding ?? pair.a.market.fundingHourly,
        bFundingHourly: sample?.bFunding ?? pair.b.market.fundingHourly,
        baseline: baseline ? { median: baseline.median, sigma: baseline.sigma, samples: baseline.samples, regime: baseline.regime, fallback: baseline.fallback } : null,
        adaptive,
        spark: arbSparkRing.get(pair.key)?.slice(-24) ?? [],
        telemetry,
        openClips: clips.length,
        openNotionalUsd: openClipNotional,
        openDirection: clips[0]?.direction ?? null,
        netNotionalUsd: signedNetNotionalOf(clips),
        invAddBps: isL2BandPair(pair.key)
          ? Math.round(computeInvAddBps(signedNetNotionalOf(clips), arbConfig.maxPairNotionalUsd, true, arbConfig.l2InvFloorFrac ?? 0.25, arbConfig.l2InvScaleBps ?? 10) * 10) / 10
          : 0,
        gate,
      });
    }

    const { todayNetUsd: arbTodayNetUsd, totalNetUsd: arbTotalNetUsd, trades: arbTrades, wins: arbWins } = viewArbTotals(time);

    const entropySnap = accountReads.get('entropy')?.snapshot ?? accountReads.get('xyz')?.snapshot ?? null;
    const hlAccountMode = entropySnap?.accountMode ?? null;
    const xyzStandaloneAccount = Boolean(liveKeys?.read().keys.xyz || accountSource().accounts.xyz);
    const summary: ArbSummaryView = {
      selectedPairs: activeArbSet.size,
      readyPairs,
      openPositions: arbOpen.length,
      openNotionalUsd: arbOpenNotionalUsd,
      todayNetUsd: arbTodayNetUsd,
      totalNetUsd: arbTotalNetUsd,
      trades: arbTrades,
      wins: arbWins,
      fillRate: sentSum >= 1 ? filledSum / sentSum : null,
      singleLegRate: filledSum >= 1 ? singleSum / filledSum : null,
      ewmaSlippageBps: slipCount > 0 ? slipSum / slipCount : null,
    };
    const liveExecCfg = liveTrader?.exec() ?? null;
    return {
      now: time,
      settingsRevision: settings.revision,
      config: arbConfig,
      liveOn: liveCfg?.on ?? false,
      liveHalt: liveTrader?.halt() ?? null,
      livePerTradeUsd: liveCfg?.limits.perTradeUsd ?? arbConfig.clipUsd,
      liveSlippageBps: liveCfg?.limits.slippageBps ?? settings.global.slippageBps,
      liveMaxOpen: liveCfg?.limits.maxOpen ?? arbConfig.maxClipsPerPair,
      liveDailyLossUsd: liveCfg?.limits.dailyLossUsd ?? settings.global.dailyLossLimitUsd,
      liveOpenLegASlippageBps: liveExecCfg?.openLegASlippageBps ?? 2,
      ...(liveExecCfg && {
        liveExec: {
          firstLeg: liveExecCfg.firstLeg,
          openLegASlippageBps: liveExecCfg.openLegASlippageBps,
          confirmMs: liveExecCfg.confirmMs,
          hedgeQuietMs: liveExecCfg.hedgeQuietMs,
          autoSizeByBalance: liveExecCfg.autoSizeByBalance,
        },
      }),
      hlAccountMode,
      hlSharedMargin: hlAccountMode === 'unifiedAccount' && !xyzStandaloneAccount,
      xyzComboEnabled: settings.combos.includes('xyz|entropy') || settings.combos.includes('lighter|xyz') || settings.combos.includes('rh|xyz'),
      guardian: marginGuardian.view(arbConfig, time),
      summary,
      candidates,
      regimeNames: REGIME_NAMES,
      venueNames: VENUE_NAMES,
    };
  }

  /** 日报专用的轻量只读汇总：不触发行情流/外部拉取、不遍历全量非活跃对或历史成交与事件。 */
  function reportSummary() {
    const time = now(), openByPair = heldByPair(), allOpen = liveTrader?.active() ?? [];
    const openNotionalUsd = allOpen.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0), todayNetUsd = viewTodayNetUsd(time);
    const risk = { openPositions: allOpen.length, openNotionalUsd, dailyNetUsd: todayNetUsd, openKeys: [...openByPair.keys()], memo: { venues: new Map() } as BlockerMemo };
    const activePairs = pairs.filter(pair => paramsOf(pair.key).enabled || isArbPair(pair.key) || (openByPair.get(pair.key)?.length ?? 0) > 0);
    const activeRows = activePairs.slice(0, 12).map(pair => {
      const sample = latest.get(pair.key) ?? null, params = paramsOf(pair.key);
      const arb = isArbPair(pair.key);
      const snap = arb ? arbSnapshotFor(pair, time) : null;
      const clips = openByPair.get(pair.key);
      const track = trackerForView(pair), baseline = baselineValueFor(track, pair, time, clips);
      const spread = sample ? spreadOf(sample, bucketOf(snap?.ready ? snap.clipUsd : params.notionalUsd)) : null;
      const mid = sample ? midBasis(sample) : null;
      const l2Band = isL2BandPair(pair.key);
      const aFeeBps = legFeeFor(pair.a.venue, pair.a.market.takerFeeBps, settings.global, l2Band);
      const bFeeBps = legFeeFor(pair.b.venue, pair.b.market.takerFeeBps, settings.global, l2Band);
      const cost = spread ? spread.buyA - spread.sellA : null;
      const feeCost = aFeeBps !== null && bFeeBps !== null ? 2 * (aFeeBps + bFeeBps) : null;
      return {
        key: pair.key,
        symbol: pair.symbol,
        enabled: params.enabled,
        arb,
        mid,
        z: baseline && mid !== null ? (mid - baseline.median) / baseline.sigma : null,
        totalCost: cost !== null && feeCost !== null ? cost + feeCost : null,
        gate: (params.enabled || arb) && !clips?.length ? gateOf(pair, params, sample, baseline, !track, risk, time, []) : null,
        position: clips?.length ? { open: clips.length } : null,
      };
    });
    const stateSummary = {
      pairTotal: pairs.length,
      activeCount: activePairs.length,
      orphanCount: orphans().length,
      rows: activeRows,
      trading: { on: liveTrader?.settings().on ?? false, pairs: liveTrader?.settings().pairs ?? [], open: allOpen.length, openNotionalUsd, todayNetUsd },
    };
    const liveSummary = liveTrader && liveKeys ? (() => {
      const read = liveKeys.read(), base = liveTrader.view();
      const positions = base.positions.slice(0, 10);
      return {
        settings: { on: base.settings.on },
        halt: base.halt,
        paused: base.paused,
        keysProblem: read.problem,
        signerProblem: signerProblem(),
        positions,
        marks: Object.fromEntries(positions.map(position => [position.id, liveMarkOf(position, base.now)])),
        todayNetUsd: base.todayNetUsd,
        totals: base.totals,
        outcomes: base.outcomes,
        ...(base.breakdown ? { breakdown: { byDay: base.breakdown.byDay.slice(0, 7) } } : {}),
      };
    })() : null;
    const scalpSummary = scalpTrader ? (() => {
      const base = scalpTrader.view();
      return {
        config: { on: base.config.on },
        halt: base.halt,
        paused: base.paused,
        positions: base.positions.slice(0, 10),
        todayNetUsd: base.todayNetUsd,
        totals: base.totals,
        stats: scalpStatsCache ? { ...scalpStatsCache.value, at: scalpStatsCache.at } : null,
        leadFeed: binanceScalpFeed.status(),
      };
    })() : null;
    const candidatePairs = pairs.filter(pair => pair.a.venue !== 'var' && pair.b.venue !== 'var' && pair.identity !== 'mismatch');
    const activeArbSet = new Set(arbConfig.enabled ? arbConfig.pairs : []);
    const arbOpen = allOpen.filter(item => item.strategy?.arb === true);
    const arbOpenNotionalUsd = arbOpen.reduce((sum, item) => sum + strategyOf(item).notionalUsd, 0);
    const { todayNetUsd: arbTodayNetUsd, totalNetUsd: arbTotalNetUsd, trades: arbTrades, wins: arbWins } = viewArbTotals(time);
    const arbSummary = {
      config: { enabled: arbConfig.enabled },
      liveOn: liveTrader?.settings().on ?? false,
      liveHalt: liveTrader?.halt() ?? null,
      summary: {
        selectedPairs: activeArbSet.size,
        openPositions: arbOpen.length,
        openNotionalUsd: arbOpenNotionalUsd,
        todayNetUsd: arbTodayNetUsd,
        totalNetUsd: arbTotalNetUsd,
        trades: arbTrades,
        wins: arbWins,
      },
      candidateCount: candidatePairs.length,
      activeCount: activeArbSet.size,
    };
    return {
      now: time,
      state: stateSummary,
      live: liveSummary,
      scalp: scalpSummary,
      arb: arbSummary,
      maker: makerEngine.overviewSummary(),
      doubleMaker: doubleMakerOverviewSummary(),
      orderBench: orderBenchOverviewSummary(),
    };
  }

  function doubleMakerOverviewSummary() {
    const pairEntries = Object.entries(doubleMakerPersisted?.pairs ?? {});
    let activeOrderCount = 0;
    let pendingCount = 0;
    let attentionCount = 0;
    const positions: Array<{
      pairKey: string;
      symbol: string;
      hlVenue: 'entropy' | 'xyz';
      lighterVenue: 'lighter' | 'rh';
      hlQty: number;
      lighterQty: number;
      hlNotionalUsd: number;
      lighterNotionalUsd: number;
      phase: string;
      unhedged: boolean;
    }> = [];
    for (const [pk, st] of pairEntries) {
      const venues = parseDoubleMakerVenues(pk);
      const hlVenue = st.hlVenue ?? venues?.hlVenue ?? 'entropy';
      const lighterVenue = st.lighterVenue ?? venues?.lighterVenue ?? 'lighter';
      if (st.phase === 'attention') attentionCount++;
      if (st.phase === 'pending_reconcile') pendingCount++;
      for (const ord of st.orders) {
        if (ord.status === 'sending' || ord.status === 'resting' || ord.status === 'canceling') activeOrderCount++;
        if (ord.status === 'unknown') {
          activeOrderCount++;
          pendingCount++;
        }
      }
      const hlAnchor = st.closeAnchored ? (st.closeAnchorHlBase ?? 0) : 0;
      const ltAnchor = st.closeAnchored ? (st.closeAnchorLtBase ?? 0) : 0;
      const hlInFlight = st.orders.filter(o => o.leg === 'hl').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
      const ltInFlight = st.orders.filter(o => o.leg === 'lighter').reduce((s, o) => s + (o.side === 'buy' ? 1 : -1) * o.filledQty, 0);
      const hlQty = hlAnchor + (st.settledHlBase ?? 0) + hlInFlight;
      const ltQty = ltAnchor + (st.settledLtBase ?? 0) + ltInFlight;
      if (Math.abs(hlQty) > 1e-9 || Math.abs(ltQty) > 1e-9) {
        const pairInfo = pairsByKey.get(pk);
        const ratio = pairInfo?.ratio ?? 1;
        const hlLeg = pairInfo ? (pairInfo.a.venue === hlVenue ? pairInfo.a : pairInfo.b) : null;
        const ltLeg = pairInfo ? (pairInfo.a.venue === lighterVenue ? pairInfo.a : pairInfo.b) : null;
        const hlPx = (st.lastHlMidPx && st.lastHlMidPx > 0 ? st.lastHlMidPx : null) ?? hlLeg?.market.mark ?? 0;
        const ltPx = (st.lastLtMidPx && st.lastLtMidPx > 0 ? st.lastLtMidPx : null) ?? ltLeg?.market.mark ?? 0;
        const unhedged = Math.abs(hlQty + ltQty * ratio) > 1e-6
          || st.phase === 'attention'
          || st.phase === 'passive_rebalance'
          || st.phase === 'ioc_hedging';
        positions.push({
          pairKey: pk,
          symbol: st.symbol,
          hlVenue,
          lighterVenue,
          hlQty,
          lighterQty: ltQty,
          hlNotionalUsd: Math.abs(hlQty) * hlPx,
          lighterNotionalUsd: Math.abs(ltQty) * ltPx,
          phase: st.phase,
          unhedged,
        });
      }
    }
    return {
      config: { enabled: doubleMakerCfg.enabled },
      activeOrderCount,
      pendingCount,
      attentionCount,
      positionCount: positions.length,
      positions,
    };
  }

  function orderBenchOverviewSummary() {
    const bv = orderBencher?.view() ?? null;
    return {
      activeRunId: bv?.active?.id ?? null,
      pendingCount: bv?.pending.length ?? 0,
      storageError: bv?.ledgerUnavailable ? '下单测速账本不可用' : null,
    };
  }

  /** 驾驶舱总览专用 O(1) 内存摘要：跳过 liveKeys 磁盘读取、盘口 gateOf、orphans、marks、totals 与历史分组，且不截断活跃持仓列表。 */
  function overviewSummary() {
    const time = now();
    const liveOn = liveTrader?.settings().on ?? false;
    const liveHalt = liveTrader?.halt() ?? null;
    return {
      now: time,
      live: liveTrader ? {
        settings: { on: liveOn },
        halt: liveHalt,
        positions: liveTrader.active(),
      } : null,
      scalp: scalpTrader ? {
        config: { on: scalpTrader.config().on },
        halt: scalpTrader.halt(),
        positions: scalpTrader.active(),
      } : null,
      arb: {
        config: { enabled: arbConfig.enabled },
        liveOn,
        liveHalt,
      },
      maker: makerEngine.overviewSummary(),
      doubleMaker: doubleMakerOverviewSummary(),
      orderBench: orderBenchOverviewSummary(),
    };
  }

  function assertArbDepthLimit(next: ArbConfig): void {
    if (!next.enabled) return;
    const holding = [...held().keys()];
    const overviewEnabled = Object.entries(settings.symbols).filter(([, params]) => params.enabled).map(([key]) => key);
    for (const venue of LIVE_VENUES) {
      const legsOf = (keys: string[]) => new Set([...new Set([...keys, ...holding])].flatMap(legsOfKey).filter(leg => leg.startsWith(`${venue}:`)));
      const before = legsOf([...overviewEnabled, ...(arbConfig.enabled ? arbConfig.pairs : [])]);
      const after = legsOf([...overviewEnabled, ...next.pairs]);
      if (after.size > MAX_DEPTH_MARKETS && [...after].some(leg => !before.has(leg))) {
        return reject('too_many', `${VENUE_NAMES[venue]} 一侧启用、自适应套利或有持仓的市场最多 ${MAX_DEPTH_MARKETS} 个（各订阅完整盘口），先减少配对`);
      }
    }
  }

  function commitArbConfig(next: ArbConfig, command?: DexCommandWrite, stagedLive?: ReturnType<typeof stageLiveSettings>): ArbConfig {
    const time = now();
    writeDexChange(command, command?.requestId ?? 'arb/config', () => store.writeLiveTransaction(() => {
      stagedLive?.write();
      store.setState(ARB_CONFIG_KEY, persistableArbConfig(next), time);
      const capDesc = next.profile === 'l2_band'
        ? `连续净仓上限 ${next.maxPairNotionalUsd} USD（发包前价差保护 ${next.l2PreSendGuard !== false ? '开' : '关'}）`
        : `最多 ${next.maxClipsPerPair} 笔`;
      store.event(time, 'live', null, `自适应套利已更新：${next.enabled ? '启用' : '关闭'}，配对 ${next.pairs.length} 个，模式 ${next.openMode}，切片 ${next.clipUsd} USD（${capDesc}）`);
    }), next);
    stagedLive?.apply();
    arbConfig = next;
    arbConfigRev++;
    clearArbCaches();
    liveTrader?.syncBrakes?.();
    updateDepth();
    syncPrivateStreams();
    queueActiveBaselines();
    if (!accountReads.has('xyz') && xyzConfigured()) scheduleImmediateAccountsRefresh();
    marginGuardian.syncConfig(next);
    if (next.enabled && next.guardianEnabled) nextGuardian = Math.min(nextGuardian, monoNow());
    if (next.enabled && next.pairs.some(pairUsesEntropy) && liveTrader?.settings().on && running && !traders) {
      const currentKeys = liveKeys?.read().keys;
      if (currentKeys?.entropy && entropyOrdersExpected(currentKeys)) entropySlot.refreshProof(currentKeys.entropy);
      if (currentKeys?.xyz && xyzOrdersExpected(currentKeys)) xyzSlot.refreshProof(currentKeys.xyz);
    }
    return next;
  }

  const ARB_SYNC_LIVE_TOP_KEYS = new Set(['limits', 'exec']);
  const ARB_SYNC_LIVE_LIMIT_KEYS = new Set(['perTradeUsd', 'maxOpen', 'slippageBps']);
  const ARB_SYNC_LIVE_EXEC_KEYS = new Set(['firstLeg', 'openLegASlippageBps', 'confirmMs', 'hedgeQuietMs', 'autoSizeByBalance']);
  type ArbSyncLivePatch = {
    limits?: Partial<Pick<LiveSettings['limits'], 'perTradeUsd' | 'maxOpen' | 'slippageBps'>>;
    exec?: Partial<Pick<LiveExecSettings, 'firstLeg' | 'openLegASlippageBps' | 'confirmMs' | 'hedgeQuietMs' | 'autoSizeByBalance'>>;
  };
  function parseArbSyncLive(raw: unknown): ArbSyncLivePatch {
    if (!isObject(raw)) return reject('invalid_params', 'syncLive 须为对象');
    const topKeys = Object.keys(raw);
    if (!topKeys.length) return reject('invalid_params', 'syncLive 不能为空对象');
    for (const key of topKeys) {
      if (!ARB_SYNC_LIVE_TOP_KEYS.has(key)) return reject('invalid_params', `syncLive 不允许包含字段 ${key.slice(0, 40)}`);
    }
    const patch: ArbSyncLivePatch = {};
    if (Object.hasOwn(raw, 'limits')) {
      if (!isObject(raw.limits)) return reject('invalid_params', 'syncLive.limits 须为对象');
      const keys = Object.keys(raw.limits);
      if (!keys.length) return reject('invalid_params', 'syncLive.limits 不能为空对象');
      const limits: Record<string, unknown> = {};
      for (const key of keys) {
        if (!ARB_SYNC_LIVE_LIMIT_KEYS.has(key)) return reject('invalid_params', `syncLive.limits 不允许包含字段 ${key.slice(0, 40)}`);
        if (raw.limits[key] === undefined) return reject('invalid_params', `syncLive.limits.${key} 不能为空`);
        limits[key] = raw.limits[key];
      }
      patch.limits = limits as ArbSyncLivePatch['limits'];
    }
    if (Object.hasOwn(raw, 'exec')) {
      if (!isObject(raw.exec)) return reject('invalid_params', 'syncLive.exec 须为对象');
      const keys = Object.keys(raw.exec);
      if (!keys.length) return reject('invalid_params', 'syncLive.exec 不能为空对象');
      const exec: Record<string, unknown> = {};
      for (const key of keys) {
        if (!ARB_SYNC_LIVE_EXEC_KEYS.has(key)) return reject('invalid_params', `syncLive.exec 不允许包含字段 ${key.slice(0, 40)}`);
        if (raw.exec[key] === undefined) return reject('invalid_params', `syncLive.exec.${key} 不能为空`);
        exec[key] = raw.exec[key];
      }
      patch.exec = exec as ArbSyncLivePatch['exec'];
    }
    return patch;
  }
  function buildArbSyncLiveBody(syncLive: ArbSyncLivePatch, extraPairs?: string[]): Record<string, unknown> {
    const trader = liveOf();
    const out: Record<string, unknown> = {};
    if (extraPairs !== undefined) out.pairs = extraPairs;
    if (syncLive.limits) {
      const current = trader.settings().limits;
      // 先按原值做类型与上下限校验，避免负数/NaN/非整数被 Math.max 静默吞掉
      const validated = stageLiveSettings({ limits: { ...current, ...syncLive.limits } }).next.limits;
      // 后端强制只升不降（降额须在实盘准备页经 live/settings 显式操作），保留 dailyLossUsd 不变
      out.limits = {
        ...current,
        perTradeUsd: syncLive.limits.perTradeUsd !== undefined ? Math.max(current.perTradeUsd, validated.perTradeUsd) : current.perTradeUsd,
        maxOpen: syncLive.limits.maxOpen !== undefined ? Math.max(current.maxOpen, validated.maxOpen) : current.maxOpen,
        slippageBps: syncLive.limits.slippageBps !== undefined ? Math.max(current.slippageBps, validated.slippageBps) : current.slippageBps,
      };
    }
    if (syncLive.exec) out.exec = syncLive.exec;
    return out;
  }

  let configSaveSeq = 0;
  function updateArbConfig(body: unknown, command?: DexCommandWrite): ArbConfig | Promise<ArbConfig> {
    if (!isObject(body)) return reject('invalid_params', '自适应套利设置须为对象');
    const hasSyncLive = Object.hasOwn(body, 'syncLive');
    const { syncLivePairs, syncLive, ...configBody } = body;
    if (syncLivePairs !== undefined && typeof syncLivePairs !== 'boolean') {
      return reject('invalid_params', 'syncLivePairs 须为布尔值');
    }
    const parsedSyncLive = hasSyncLive ? parseArbSyncLive(syncLive) : null;
    if (parsedSyncLive) {
      // 同步前置校验 syncLive（确保 !liveTrader 返回 503，非法范围/类型返回 400 且不改变 configSaveSeq）。
      stageLiveSettings(buildArbSyncLiveBody(parsedSyncLive));
    }
    let next: ArbConfig;
    try { next = readArbConfig(configBody, arbConfig); }
    catch (error) { if (error instanceof ParamsError) return reject('invalid_params', error.message); throw error; }
    for (const key of next.pairs) {
      const parsed = parsePairKey(key);
      if (!parsed || parsed.a.venue === 'var' || parsed.b.venue === 'var') {
        return reject('invalid_params', `自适应套利仅支持双实时行情流配对：${key}`);
      }
      const unitErr = pairUnitProblem(parsed.a, parsed.b, parsed.ratio);
      if (unitErr) return reject('invalid_params', unitErr, 400);
    }
    assertArbDepthLimit(next);
    if (syncLivePairs === true && liveTrader) {
      const currentLive = liveTrader.settings();
      const syncedPairs = computeSyncedLivePairs(currentLive.pairs, arbConfig.pairs, next.pairs, next.enabled, key => settings.symbols[key]?.enabled === true);
      const sameSet = syncedPairs.length === currentLive.pairs.length && syncedPairs.every(key => currentLive.pairs.includes(key));
      if (!sameSet) {
        const seq = ++configSaveSeq;
        return applyLiveSettings({ pairs: syncedPairs }, {
          applicable: () => seq === configSaveSeq,
          beforeCommit: () => assertArbDepthLimit(next),
          runCommit: stageLive => commitArbConfig(
            next,
            command,
            parsedSyncLive ? stageLiveSettings(buildArbSyncLiveBody(parsedSyncLive, syncedPairs)) : stageLive(),
          ),
        });
      }
    }
    ++configSaveSeq;
    const stagedLive = parsedSyncLive ? stageLiveSettings(buildArbSyncLiveBody(parsedSyncLive)) : undefined;
    return commitArbConfig(next, command, stagedLive);
  }

  /**
   * 统一切换单个配对的策略模式（'off' | 'normal' | 'adaptive'）：
   * 在单次持久事务中互斥更新普通策略、自适应套利及双行情流配对的实盘白名单，避免三处重复勾选与不同步。
   */
  function setPairMode(body: unknown, command?: DexCommandWrite): PairModeResult | Promise<PairModeResult> {
    if (!isObject(body)) return reject('invalid_body', '请求格式无效');
    const allowed = new Set(['symbol', 'mode', 'confirmSpec', 'auto', 'revision']);
    const unknown = Object.keys(body).find(k => !allowed.has(k));
    if (unknown) return reject('invalid_body', `包含未知字段 ${unknown.slice(0, 40)}`);
    const key = typeof body.symbol === 'string' ? upgradeKey(body.symbol) : null;
    if (!key) return reject('invalid_symbol', KEY_HINT);
    const modeRaw = body.mode;
    if (modeRaw !== 'off' && modeRaw !== 'normal' && modeRaw !== 'adaptive') {
      return reject('invalid_params', '策略模式须为 off、normal 或 adaptive');
    }
    const mode: PairStrategyMode = modeRaw;
    if (body.confirmSpec !== undefined && typeof body.confirmSpec !== 'boolean') {
      return reject('invalid_params', 'confirmSpec 须为布尔值');
    }
    const confirmSpec = body.confirmSpec === true;
    if (body.auto !== undefined && typeof body.auto !== 'boolean') {
      return reject('invalid_params', 'auto 须为布尔值');
    }
    const explicitAuto = body.auto as boolean | undefined;
    let expectedRev: number | null = null;
    if (body.revision !== undefined) {
      if (typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) {
        return reject('invalid_params', 'revision 须为非负整数');
      }
      expectedRev = body.revision;
      if (expectedRev !== settings.revision) return reject('stale_revision', '参数已被别处修改，请刷新后再改', 409);
    }

    const parsedKey = parsePairKey(key)!;
    if (mode !== 'off') {
      const unitErr = pairUnitProblem(parsedKey.a, parsedKey.b, parsedKey.ratio);
      if (unitErr) return reject('mismatch', unitErr, 400);
    }
    const isDualLive = isLive(parsedKey.a.venue) && isLive(parsedKey.b.venue);

    const planPairMode = () => {
      if (expectedRev !== null && settings.revision !== expectedRev) {
        return reject('stale_revision', '参数已被别处修改，请刷新后再改', 409);
      }
      const pair = pairOf(key);
      if (mode !== 'off' && !pair) {
        return reject('unknown_symbol', `${pairTitle(key)}（${key}）不在当前配对里（组合未开启、手动配对未添加或目录尚未加载）`);
      }
      if (mode === 'adaptive' && !isDualLive) {
        return reject('invalid_params', '自适应套利仅支持双实时行情流配对');
      }
      let nextConfirmed = settings.confirmed;
      let newlyConfirmed = false;
      if (mode !== 'off' && pair) {
        if (pair.identity === 'mismatch') return reject('mismatch', `${pairTitle(key)} 两边规格不同，不能启用`);
        if (pair.identity === 'review' && !settings.confirmed.includes(key)) {
          if (!confirmSpec) return reject('unconfirmed', `${pairTitle(key)} 规格待确认，确认规格后再启用`);
          nextConfirmed = [...new Set([...settings.confirmed, key])].sort();
          newlyConfirmed = true;
        }
      }
      const prevStored = settings.symbols[key];
      const nextSymbols = { ...settings.symbols };
      if (mode === 'normal') {
        nextSymbols[key] = { ...(prevStored ?? DEFAULT_SYMBOL), enabled: true };
      } else if (prevStored) {
        nextSymbols[key] = { ...prevStored, enabled: false };
      }
      if (Object.keys(nextSymbols).length > MAX_SAVED_SYMBOLS) {
        return reject('too_many', `最多保存 ${MAX_SAVED_SYMBOLS} 个配对的参数，先删掉不用的`);
      }
      let nextAuto = settings.auto;
      if (mode === 'normal') {
        const useAuto = explicitAuto !== undefined ? explicitAuto : (prevStored ? settings.auto.includes(key) : true);
        nextAuto = useAuto ? [...new Set([...settings.auto, key])].sort() : settings.auto.filter(k => k !== key);
      } else if (explicitAuto !== undefined) {
        nextAuto = explicitAuto ? [...new Set([...settings.auto, key])].sort() : settings.auto.filter(k => k !== key);
      }
      nextAuto = [...new Set(nextAuto)].filter(k => k in nextSymbols).sort();

      // 基线严格取当前正在生效的自适应配对（enabled 为假时不唤醒历史休眠列表，防止意外开仓）；
      // 仅当目标模式为 adaptive 或自适应模块本就处于启用状态时才改写 arbConfig，否则保留历史休眠配置。
      const activeArbBefore = arbConfig.enabled ? arbConfig.pairs : [];
      const touchArb = mode === 'adaptive' || arbConfig.enabled;
      const nextArbPairs = mode === 'adaptive'
        ? [...new Set([...activeArbBefore, key])].sort()
        : activeArbBefore.filter(k => k !== key);
      if (nextArbPairs.length > ARB_MAX_PAIRS) {
        return reject('too_many', `自适应套利配对最多 ${ARB_MAX_PAIRS} 个`);
      }
      const nextArb: ArbConfig = touchArb
        ? { ...arbConfig, enabled: nextArbPairs.length > 0, pairs: nextArbPairs }
        : arbConfig;
      const arbChanged = nextArb.enabled !== arbConfig.enabled
        || nextArb.pairs.length !== arbConfig.pairs.length
        || nextArb.pairs.some((k, i) => k !== arbConfig.pairs[i]);

      const holding = [...held().keys()];
      const beforeNormal = Object.entries(settings.symbols).filter(([, p]) => p.enabled).map(([k]) => k);
      const afterNormal = Object.entries(nextSymbols).filter(([, p]) => p.enabled).map(([k]) => k);
      for (const venue of LIVE_VENUES) {
        const legsOf = (keys: string[]) => new Set([...new Set([...keys, ...holding])].flatMap(legsOfKey).filter(leg => leg.startsWith(`${venue}:`)));
        const beforeLegs = legsOf([...beforeNormal, ...activeArbBefore]);
        const afterLegs = legsOf([...afterNormal, ...nextArbPairs]);
        if (afterLegs.size > MAX_DEPTH_MARKETS && [...afterLegs].some(leg => !beforeLegs.has(leg))) {
          return reject('too_many', `${VENUE_NAMES[venue]} 一侧启用、自适应套利或有实盘持仓的市场最多 ${MAX_DEPTH_MARKETS} 个（各订阅完整盘口），先停用或平掉一些`);
        }
      }

      const currentLive = liveTrader?.settings() ?? null;
      let nextLivePairs: string[] = [];
      if (currentLive) {
        nextLivePairs = mode !== 'off' && isDualLive
          ? [...new Set([...currentLive.pairs, key])].sort()
          : currentLive.pairs.filter(k => k !== key);
        if (nextLivePairs.length > ARB_MAX_PAIRS) {
          return reject('too_many', `实盘配对最多 ${ARB_MAX_PAIRS} 个，先停用一些`);
        }
      }
      const liveChanged = !!currentLive && (nextLivePairs.length !== currentLive.pairs.length || nextLivePairs.some(k => !currentLive.pairs.includes(k)));
      const wasInLive = currentLive?.pairs.includes(key) ?? false;
      const wasActiveStrategy = (settings.symbols[key]?.enabled === true) || activeArbBefore.includes(key);
      const needsAgentCheck = !!currentLive?.on && mode !== 'off' && isDualLive && pairUsesEntropy(key) && (!wasInLive || !wasActiveStrategy);

      const settingsChanged = newlyConfirmed
        || JSON.stringify(nextSymbols[key] ?? null) !== JSON.stringify(settings.symbols[key] ?? null)
        || nextAuto.join() !== settings.auto.join();
      const nextSettings: Settings = settingsChanged
        ? { ...settings, revision: settings.revision + 1, symbols: nextSymbols, confirmed: nextConfirmed, auto: nextAuto }
        : settings;
      return {
        nextSettings,
        settingsChanged,
        nextArb,
        arbChanged,
        nextArbPairs,
        nextLivePairs,
        liveChanged,
        needsAgentCheck,
        newlyConfirmed,
        confirmedNow: pair ? pair.identity === 'verified' || nextConfirmed.includes(key) : nextConfirmed.includes(key),
      };
    };

    const initialPlan = planPairMode();
    const seq = ++configSaveSeq;

    const commitPlan = (stageLive?: () => ReturnType<typeof stageLiveSettings>): PairModeResult => {
      if (seq !== configSaveSeq) return reject('superseded', '配对状态已被更新的操作取代，请刷新后重试', 409);
      const fresh = planPairMode();
      const time = now();
      const modeText = mode === 'adaptive' ? '自适应套利' : mode === 'normal' ? (isDualLive ? '普通策略' : '仅采集') : '停用';
      const hadXyz = accountReads.has('xyz');
      const stagedLive = stageLive?.() ?? null;
      const write = () => {
        if (fresh.settingsChanged) {
          store.setState(SETTINGS_KEY, fresh.nextSettings, time);
        }
        if (fresh.arbChanged) {
          store.setState(ARB_CONFIG_KEY, persistableArbConfig(fresh.nextArb), time);
        }
        store.event(time, 'settings', key, `${pairTitle(key)} 策略模式切换为「${modeText}」${fresh.newlyConfirmed ? '（已确认规格）' : ''}${fresh.liveChanged ? '（同步实盘白名单）' : ''}`);
        stagedLive?.write();
      };
      const result: PairModeResult = {
        symbol: key,
        mode,
        confirmed: fresh.confirmedNow,
        liveSynced: !!liveTrader && isDualLive,
        settingsRevision: fresh.nextSettings.revision,
        arbEnabled: fresh.nextArb.enabled,
        arbPairs: [...fresh.nextArb.pairs],
        livePairs: [...(stagedLive?.next.pairs ?? liveTrader?.settings().pairs ?? [])],
      };
      writeDexChange(command, key, () => store.writeLiveTransaction(write), result);
      if (fresh.settingsChanged) {
        settings = fresh.nextSettings;
        autoKeys = new Set(fresh.nextSettings.auto);
        for (const k of [...autoStats.keys()]) if (!autoKeys.has(k)) autoStats.delete(k);
      }
      if (fresh.arbChanged) {
        arbConfig = fresh.nextArb;
        arbConfigRev++;
        marginGuardian.syncConfig(arbConfig);
        if (arbConfig.enabled && arbConfig.guardianEnabled) nextGuardian = Math.min(nextGuardian, monoNow());
      }
      stagedLive?.apply();
      if (fresh.arbChanged || stagedLive) liveTrader?.syncBrakes?.();
      clearArbCaches();
      updateDepth();
      syncPrivateStreams();
      queueActiveBaselines();
      if (!hadXyz && xyzConfigured()) scheduleImmediateAccountsRefresh();
      if (mode !== 'off' && isDualLive && pairUsesEntropy(key) && liveTrader?.settings().on && running && !traders) {
        const currentKeys = liveKeys?.read().keys;
        if (currentKeys?.entropy && entropyOrdersExpected(currentKeys)) entropySlot.refreshProof(currentKeys.entropy);
        if (currentKeys?.xyz && xyzOrdersExpected(currentKeys)) xyzSlot.refreshProof(currentKeys.xyz);
      }
      return result;
    };

    if (liveTrader && (initialPlan.liveChanged || initialPlan.needsAgentCheck)) {
      return applyLiveSettings(
        { pairs: initialPlan.nextLivePairs },
        {
          skipAgentCheck: !initialPlan.needsAgentCheck,
          applicable: () => seq === configSaveSeq,
          beforeCommit: () => { planPairMode(); },
          runCommit: stageLive => commitPlan(stageLive),
        },
      );
    }
    return commitPlan();
  }

  return {
    /** 某场所的行情流（测试用）；未在采集时为 null。 */
    stream: (venue: LiveVenue = 'rh') => live.get(venue)!.stream,
    /** 测试用：不跑后台循环时按参数启停各场所的行情流。 */
    startStreams(): void { running = true; syncStreams(); },
    pollVar, refreshCatalog, refreshHlMainCatalog, refreshParaCatalog, refreshDepth, sampleLive, refreshAccounts, refreshAccountHistory,
    doubleMaker: {
      view: doubleMakerView,
      updateConfig: updateDoubleMakerConfig,
      stepPair: stepDoubleMakerPair,
      acknowledge: acknowledgeDoubleMaker,
      /** 测试用：执行一轮后台推进。 */
      advance: advanceDoubleMakers,
    },
    syncEntropyCost: () => entropyCost.sync(true),
    /** 测试用：按下单路径取现用 Entropy 凭据的发送守卫（缓存命中不再核对，docs/dexspread.md 第 34 节）。 */
    entropyAgentGuard(): Promise<() => void> {
      const key = liveKeys?.read().keys.entropy;
      return key ? checkEntropy(key, anySignal([liveStop.signal], REQUEST_TIMEOUT_MS)) : Promise.reject(new Error('没有 Entropy 凭据'));
    },
    /** 测试用：立即执行一次后台补核检查（定时器每 AGENT_TICK_MS 执行的同一函数）。 */
    entropyAgentTick: agentRefreshTick,
    /** 测试用：立即执行一轮跨所保证金守卫巡检（强制先刷新最新快照，再滞回触发/减仓/恢复）。 */
    guardianTick: () => marginGuardian.runCycle(arbConfig, liveStop.signal),
    commands: createDexCommandStore(store, now),
    commandResult(operation: DexOperation, id: string): unknown {
      switch (DEX_COMMANDS[operation].reference) {
        case 'bench-run': return orderBencher.runStatus(id);
        case 'bench-probe': return orderBencher.probeStatus(id);
        case 'live-position': {
          const state = store.liveStatus(id);
          return state ? { id, state } : undefined;
        }
        case 'scalp-position': {
          const state = scalpOf().positionStatus(id);
          return state ? { id, state } : undefined;
        }
        case 'settings-revision': return { revision: Number(id) };
        case 'maker-config': return { config: makerEngine.config() };
        case 'maker-runtime': {
          const rt = makerEngine.runtime();
          return { on: makerEngine.config().on, mode: makerEngine.config().mode, sessionId: rt.sessionId };
        }
        case 'double-maker-config': return { config: { ...doubleMakerCfg } };
        default: return undefined;
      }
    },
    views: { state, reportSummary, overviewSummary, symbol: symbolView, symbolAsync: symbolViewAsync, samples: samplesPage, ticks: ticksPage, signals: signalsPage, backtest, scalpBacktest, settings: updateSettings, pairMode: setPairMode, recording: recording.update, recordingPreview: recording.retentionPreview, readiness,
      accounts: accountsView, accountsRefresh: refreshAccountsNow,
      live: liveView, liveKeys: setLiveKeys, liveKeysRemove: removeLiveKeys, liveSettings, liveClose, liveDismiss, liveResume,
      scalp: scalpView, scalpTelemetry: scalpTelemetryView, scalpProfit: scalpProfitView, scalpConfig, scalpClose, scalpDismiss, scalpResume,
      maker: (options?: { touch?: boolean }) => makerEngine.view(options),
      makerTelemetry: (hours?: string | null, limit?: string | null, symbol?: string | null) => makerEngine.telemetryView({ hours, limit, symbol }),
      makerConfig: (body: unknown, command?: DexCommandWrite): MakerConfig => makerEngine.updateConfig(body, command),
      makerStop: (body: unknown, command?: DexCommandWrite): MakerConfig | Promise<MakerConfig> => makerEngine.stop(body, command),
      makerResetPaper: (command?: DexCommandWrite) => makerEngine.resetPaper(command),
      makerClose: async (
        input: unknown,
        reasonOrCommand?: 'stop' | 'stop_loss' | 'margin_guardian' | 'adl' | 'manual' | DexCommandWrite,
        maybeCommand?: DexCommandWrite,
      ) => {
        const pairKeyStr = typeof input === 'string'
          ? input.trim()
          : isObject(input) && typeof input.pairKey === 'string'
            ? input.pairKey.trim()
            : '';
        if (!pairKeyStr) return reject('invalid_params', '缺少待平仓的预测挂单实盘配对键 pairKey');
        const validReasons = ['stop', 'stop_loss', 'margin_guardian', 'adl', 'manual'] as const;
        type CloseReason = typeof validReasons[number];
        const isReason = (v: unknown): v is CloseReason => typeof v === 'string' && (validReasons as readonly string[]).includes(v);
        const reason: CloseReason = isReason(reasonOrCommand)
          ? reasonOrCommand
          : isObject(input) && isReason(input.reason)
            ? input.reason
            : 'manual';
        const command = isReason(reasonOrCommand) ? maybeCommand : reasonOrCommand;
        const res = await makerEngine.closeLivePosition(pairKeyStr, reason);
        writeDexChange(command, command?.requestId ?? `maker/close:${pairKeyStr}`, () => {}, res);
        return res;
      },
      makerClearAttention: async (input: unknown, command?: DexCommandWrite) => {
        const pairKeyStr = typeof input === 'string'
          ? input.trim()
          : isObject(input) && typeof input.pairKey === 'string'
            ? input.pairKey.trim()
            : '';
        if (!pairKeyStr) return reject('invalid_params', '缺少待解除锁定的预测挂单实盘配对键 pairKey');
        await makerEngine.clearLiveAttention(pairKeyStr);
        const out = { ok: true as const, pairKey: pairKeyStr };
        writeDexChange(command, command?.requestId ?? `maker/clear-attention:${pairKeyStr}`, () => {}, out);
        return out;
      },
      doubleMaker: doubleMakerView,
      doubleMakerConfig: (patch: Partial<DoubleMakerConfig> | unknown, command?: DexCommandWrite): DoubleMakerConfig | Promise<DoubleMakerConfig> => {
        const next = updateDoubleMakerConfig(patch, command);
        if (!next.enabled && doubleMakerDueKeys().length > 0) {
          return advanceDoubleMakers().then(() => next);
        }
        return next;
      },
      doubleMakerStep: stepDoubleMakerPair,
      doubleMakerAcknowledge: acknowledgeDoubleMaker,
      arb: arbView, arbHistory: arbHistoryViewAsync, arbConfig: updateArbConfig, arbBacktest,
      entropyCost: (from?: unknown, to?: unknown, limit?: unknown, account?: unknown) => entropyCost.view(from, to, limit, account),
      entropyCostSync: () => entropyCost.sync(true),
      rebateLedger: (query: RebateLedgerQuery) => rebateLedger.view(query),
      rebatePeriod: (body: unknown) => rebateLedger.createPeriod(body),
      rebateReceipt: (body: unknown) => rebateLedger.addReceipt(body),
      rebateReceiptCorrect: (body: unknown) => rebateLedger.correctReceipt(body),
      rebateReceiptVoid: (body: unknown) => rebateLedger.voidReceipt(body),
      lead: (options?: { compact?: boolean; fetchCatalog?: boolean }) => leadTester.view(options),
      leadAddWatcher: (body: unknown) => leadTester.addWatcher(body),
      leadToggleWatcher: (body: unknown) => leadTester.toggleWatcher(body),
      leadRemoveWatcher: (body: unknown) => leadTester.removeWatcher(body),
      leadAnalyze: (body: unknown) => leadTester.analyze(body),
      leadClear: (body: unknown) => leadTester.clearData(body),
      leadRefreshCatalog: () => leadTester.refreshCatalog(),
      orderBench: () => orderBencher.view(),
      orderBenchStart: (body: unknown, command?: DexCommandWrite) => orderBencher.start(body, command),
      orderBenchRequestStatus: (requestId: string | null) => orderBencher.requestStatus(requestId),
      orderBenchStop: (body: unknown, command?: DexCommandWrite) => orderBencher.stop(body, command),
      orderBenchReconcile: (body: unknown, command?: DexCommandWrite) => orderBencher.reconcile(body, command),
      orderBenchSettle: (body: unknown, command?: DexCommandWrite) => orderBencher.settle(body, command),
      orderBenchClear: () => orderBencher.clear() },
    /**
     * 后台循环：连上用到的行情流（一档、标记价、资金费与启用配对的盘口都走行情流）并在后台每 10 分钟取各场所目录，然后每分钟拉 Var 报价（连同询价），
     * 每秒检查两腿都是行情流的配对是否到期采样，每小时清理过期样本。
     */
    async loop(context: { stopped(): boolean; pause(ms: number): Promise<void> }): Promise<void> {
      running = true; looping = true;
      syncStreams();
      queueActiveBaselines();
      queueActiveArbSnapshots(now());
      const monoStart = monoNow();
      let nextVar = monoStart + 5_000, nextPrune = monoStart + 60_000, nextLive = monoStart + 10_000, nextCheckpoint = monoStart + WAL_CHECKPOINT_MS, nextTelemetryFlush = monoStart + SCALP_TELEMETRY_FLUSH_MS;
      nextAccounts = monoStart + 1_000;
      nextAccountHistory = monoStart + 1_500;
      nextGuardian = monoStart + 2_000;
      // 停服时中断进行中的请求，不等各自的超时：pause 在停服时立即返回。
      const stop = new AbortController();
      let done = false;
      const watcher = (async () => { while (!done && !context.stopped()) await context.pause(1_000); stop.abort(); })();
      const request = () => anySignal([stop.signal], REQUEST_TIMEOUT_MS);
      // 目录与 Var 轮询在后台跑（各自同时最多一个），不拖住行情流配对的采样。
      const busy = new Set<string>(), jobs = new Set<Promise<void>>();
      const background = (name: string, job: () => Promise<void>) => {
        if (busy.has(name)) return;
        busy.add(name);
        const promise = job().catch(error => log(`varlighter: ${name} 失败：${message(error)}`)).finally(() => { busy.delete(name); jobs.delete(promise); });
        jobs.add(promise);
      };
      try {
        if (hasRunnableWarm() && !busy.has('warm')) background('warm', () => warmBackground(() => context.stopped()));
        while (!context.stopped()) {
          const time = now();
          const mono = monoNow();
          for (const runtime of live.values()) {
            if (mono < runtime.nextCatalog || busy.has(`catalog:${runtime.venue}`)) continue;
            // 标记价与资金费都走行情流，目录只为规格、手续费与自动配对的规格核对，各场所十分钟一次；失败一分钟后重试。
            runtime.nextCatalog = mono + CATALOG_MS;
            background(`catalog:${runtime.venue}`, async () => {
              await refreshCatalog(request(), runtime.venue);
              if (runtime.catalog.error) runtime.nextCatalog = Math.min(runtime.nextCatalog, monoNow() + CATALOG_RETRY_MS);
            });
          }
          if (makerEngine.usedHlMain() && mono >= hlMainRuntime.nextCatalog && !busy.has('catalog:hl')) {
            hlMainRuntime.nextCatalog = mono + CATALOG_MS;
            background('catalog:hl', async () => {
              await refreshHlMainCatalog(request());
              if (hlMainRuntime.catalog.error) hlMainRuntime.nextCatalog = Math.min(hlMainRuntime.nextCatalog, monoNow() + CATALOG_RETRY_MS);
              else { syncHlMainStream(); updateDepth(); }
            });
          }
          if (mono >= nextVar && !busy.has('var') && [...live.values()].some(runtime => runtime.markets.length)) {
            nextVar = mono + VAR_POLL_MS;
            background('var', () => pollVar(request()).catch(error => { varSource.error = message(error); }));
          }
          // 没有配置账户时这一轮不发任何请求；结束时按 L049 顺延下一次轮询，并在周期序号变更时保留期间触发的立即重刷。
          if (mono >= nextAccounts && !busy.has('accounts') && !busy.has('guardian') && !activeRefresh) {
            const epoch = accountsScheduleEpoch;
            background('accounts', async () => {
              try { await refreshAccountsCoordinated(request); }
              finally { if (accountsScheduleEpoch === epoch) nextAccounts = monoNow() + ACCOUNT_POLL_MS; }
            });
          }
          if (mono >= nextAccountHistory && !busy.has('accountHistory') && !activeRefresh) {
            const epoch = historyScheduleEpoch;
            background('accountHistory', async () => {
              try { await refreshAccountHistory(request); }
              finally { if (historyScheduleEpoch === epoch) nextAccountHistory = monoNow() + ACCOUNT_HISTORY_POLL_MS; }
            });
          }
          if (mono >= nextGuardian && arbConfig.enabled && arbConfig.guardianEnabled && !busy.has('guardian')) {
            const intervalMs = Math.min(ACCOUNT_STALE_MS - 30_000, Math.max(10_000, (arbConfig.guardianIntervalSec ?? 30) * 1_000));
            nextGuardian = mono + intervalMs;
            background('guardian', () => marginGuardian.runCycle(arbConfig, stop.signal).then(() => undefined));
          }
          if (mono >= nextEntropyCost && !busy.has('entropy-cost')) {
            nextEntropyCost = mono + ENTROPY_COST_POLL_MS;
            background('entropy-cost', () => entropyCost.sync(false).then(() => undefined));
          }
          if (scalpTrader && scalpChainSchedule.due(time) && !busy.has('scalp-chain') && !scalpTrader.isBusy()) {
            scalpChainSchedule.started(time);
            background('scalp-chain', async () => {
              // 只读、只用地址：没有剥头皮账户、没有积压或请求失败时推后，不影响交易。
              // 日志单独限流（每分钟一行），不挤掉遥测写入失败的日志；停服掐断的请求不记。
              const failed = (tag: string, error: unknown) => {
                scalpChainSchedule.failed();
                const nowMono = monoNow();
                if (context.stopped() || (nowMono >= scalpChainErrorLogMono && nowMono - scalpChainErrorLogMono < 60_000)) return;
                scalpChainErrorLogMono = nowMono;
                log(`varlighter: ${tag}：${message(error)}`);
              };
              try {
                const address = liveKeys?.read().keys.entropy_scalp?.address ?? null;
                if (!address) { scalpChainSchedule.idle(); return; }
                const round = await syncScalpChain({
                  store, accountHash: entropyAccountHashOf(address), now, retentionMs: SCALP_TELEMETRY_RETENTION_DAYS * 86_400_000,
                  readStatus: cloid => fetchOrderStatus(fetchImpl, address, cloid, request()), stopped: () => context.stopped(),
                });
                if (round.written) scalpTelemetryCache.bump();
                if (round.failed) failed('剥头皮订单上链时刻查询失败', new Error(round.failed));
                else if (!round.todo) scalpChainSchedule.idle();
              } catch (error) {
                failed('剥头皮订单上链时刻同步失败', error);
              }
            });
          }
          retryAgent();
          liveTrader?.tick();
          scalpTrader?.tick();
          makerEngine.tick(time);
          if (!busy.has('double-maker') && doubleMakerDueKeys().length > 0) background('double-maker', () => advanceDoubleMakers(() => context.stopped()));
          queueActiveArbSnapshots(time);
          if (hasRunnableWarm() && !busy.has('warm')) background('warm', () => warmBackground(() => context.stopped()));
          if (mono >= nextLive) { nextLive = mono + LIVE_TICK_MS; try { sampleLive(); } catch (error) { log(`varlighter: 行情流配对采样失败：${message(error)}`); } }
          if (mono >= nextPrune && !busy.has('prune')) { nextPrune = mono + PRUNE_MS; background('prune', () => pruneSamples(time, () => context.stopped())); }
          if (mono >= nextCheckpoint) {
            nextCheckpoint = mono + WAL_CHECKPOINT_MS;
            if (tickReader && mono - tickReaderLastMono >= TICK_READER_IDLE_MS) {
              try { tickReader.close(); } catch { /* 忽略关闭错误 */ }
              tickReader = null;
            }
            if (!liveTrader?.isBusy() && !scalpTrader?.isBusy()) {
              background('WAL 检查点', async () => { await store.checkpointInBackground(); });
            }
          }
          if (mono >= nextTelemetryFlush && !scalpTrader?.isBusy()) {
            nextTelemetryFlush = mono + SCALP_TELEMETRY_FLUSH_MS;
            flushScalpTelemetry(false);
          }
          recording.flush();
          await context.pause(1_000);
        }
      } finally {
        done = true; running = false; looping = false; clearAllPendingSignals();
        leadTester.close();
        binanceScalpFeed.close();
        // 先关公共行情流，保留私有执行流（entropyExecStream / privateStreams）供停服 4s 撤单窗使用（P0-7）。
        syncStreams({ keepPrivate: true });
        // 停止时掐断在途的下单请求（结果按「不明」落库，重启后先查询再决定，不重发），等这一轮推进与工作线程收尾后才关私有流与库。
        liveStop.abort();
        await Promise.allSettled([
          liveTrader?.idle(),
          scalpTrader?.idle(),
          makerEngine.waitLiveIdle(),
          orderBencher.idle(),
          'idle' in leadTester ? leadTester.idle() : Promise.resolve(),
          recording.close(),
          closeWarmRunner(),
          ...(replayWorker ? [replayWorker.terminate()] : []),
          ...[...historyWorkers].map(w => w.terminate()),
        ]);
        historyWorkers.clear();
        // 先等待全部后台作业（含 double-maker 在途撤单/对账与 makerEngine 落库）排空，最后才关闭签名器与工作线程，避免截断在途撤单签名！
        await watcher;
        await Promise.allSettled([...jobs, ...(activeRefresh ? [activeRefresh] : []), entropyCost.idle()]);
        await makerEngine.waitLiveIdle();
        syncPrivateStreams();
        hlMainRuntime.stream?.close(); hlMainRuntime.stream = null;
        paraRuntime.stream?.close(); paraRuntime.stream = null;
        for (const e of hlPrivateStreams.values()) e.stream.close();
        hlPrivateStreams.clear();
        hlHub.close();
        makerEngine.close();
        closeAllSigners();
        closeCheckpointWorker();
        flushScalpTelemetry(true);
      }
    },
    /**
     * 实盘、剥头皮、下单测速、M2 预测挂单与双边挂单告警。执行服务每轮只转发前若干条：保证金守卫、双边挂单与 M2 预测挂单排最前，
     * 其余三个来源各自最新在前、按「测速 → 实盘 → 剥头皮」逐条轮转，任一来源写满 20 条也挤不掉另两个来源最新的告警。
     */
    liveAlerts: () => mergeLiveAlerts(
      [...marginGuardian.alerts(arbConfig), ...doubleMakerLiveAlerts(), ...makerEngine.liveAlerts()],
      [orderBencher?.alerts() ?? [], liveTrader?.alerts() ?? [], scalpTrader?.alerts() ?? []],
    ),
    accounts: () => accountSource(),
    live: () => liveTrader,
    scalp: () => scalpTrader,
    close(): void {
      running = false; clearAllPendingSignals(); leadTester.close(); binanceScalpFeed.close(); if (replayWorker) void replayWorker.terminate();
      for (const w of historyWorkers) void w.terminate();
      historyWorkers.clear();
      liveStop.abort();
      void scalpTrader?.idle();
      void orderBencher.idle(true);
      void recording.close();
      void closeWarmRunner();
      if (tickReader) { try { tickReader.close(); } catch { /* 正在关闭 */ } tickReader = null; }
      closeAllSigners();
      closeCheckpointWorker();
      makerEngine.close();
      flushScalpTelemetry(true);
      hlMainRuntime.stream?.close(); hlMainRuntime.stream = null;
      paraRuntime.stream?.close(); paraRuntime.stream = null;
      for (const e of hlPrivateStreams.values()) e.stream.close();
      hlPrivateStreams.clear();
      syncStreams(); hlHub.close(); store.close();
    },
  };
}
export type VarLighterEngine = ReturnType<typeof createVarLighterEngine>;

const message = (error: unknown) => error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
const fmt = (value: number, digits: number) => Number.isFinite(value) ? value.toFixed(digits) : '-';

export { downsample };
