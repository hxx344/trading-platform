// Apyx 独立监控采集调度器（docs/apyx.md）：
// 1) 双频轮询（L049 扣除本轮耗时）：页面 120s 内有查看时 30s 刷新，无查看时退回 5 分钟采样沉淀历史；
// 2) 启动与出现新预言机轮次时有界增量回填 Chainlink Capped CR 历史（每批 50 轮、最多 25 批，严格止于 phase 边界）；
// 3) 单飞手动刷新（10s 冷却）与优雅停机中止；任一子源故障仅局部降级并保留可读中文错误。
import { setImmediate as nextTurn } from 'node:timers/promises';
import { anySignal } from '../any-signal.mjs';
import { ContractError } from '../contracts.ts';
import { advanceOracleBackfill, APYX_BACKFILL_SCAN_BUDGET } from './backfill.ts';
import { untilAborted } from '../until-aborted.ts';
import { createApyxAlertEngine, type ApyxAlertsView } from './alerts.ts';
import type { FeishuCard } from '../service/feishu-card.ts';
import { APYX_CONTRACTS, APYX_REFERENCE, MORPHO_CORE_MARKETS } from './contracts.ts';
import {
  computeApyxRatios,
  computeOffHoursAnchor,
  roundNum,
  type ApyxHistoryRange,
  type ApyxHistoryView,
  type ApyxSnapshotView,
  type ApyxSourceHealth,
  type ApyxStorageStatus,
  type CurvePoolMetrics,
  type MorphoMarketMetrics,
  type StrcComparisonMetrics,
} from './model.ts';
import { buildOnchainMorphoFallback, describeMorphoOnchainSources, createApyxMorphoClient, type ApyxMorphoClient } from './morpho.ts';
import { createApyxRpcClient, type ApyxRpcClient, type CurveSwapScanGapInfo, type CurveSwapScanResult, type FetchImpl, type OnchainSnapshotResult } from './rpc.ts';
import { createApyxStore, type ApyxStorageErrorEvent, type ApyxStore } from './store.ts';
import { createApyxStrcClient, type ApyxStrcClient, type StrcPerpetualQuoteInput, type StrcReferencePrice } from './strc.ts';

export const APYX_ACTIVE_POLL_MS = 30_000;
export const APYX_IDLE_POLL_MS = 300_000;
export const APYX_ACTIVE_VIEWER_TTL_MS = 120_000;
export const APYX_REFRESH_COOLDOWN_MS = 10_000;
export const APYX_BACKFILL_BATCH_SIZE = 50;
export const APYX_MAX_BACKFILL_BATCHES = 25;
export const APYX_BACKFILL_PAUSE_MS = 200;

/** Chainlink STRC/USD 与 CR 轮次的更新时刻相差不超过该值，才视为同一时间基准。 */
const STRC_REF_ALIGN_MS = 5 * 60_000;
const STRC_REF_RETRY_MS = 60_000;
const STRC_REF_TIMEOUT_MS = 5_000;

const AGGREGATOR_ROUND_MASK = (1n << 64n) - 1n;
const APX_SUPPLY_WINDOW_MS = 24 * 3_600_000;
const APX_SUPPLY_HISTORY_MAX = 2_880;
/** ERC-4626 apyUSD/apxUSD 净值汇率合理上限（过滤明显单位错误或脏读）。 */
const MAX_SANE_VAULT_RATE = 100;
/** 净值汇率跳升超过 +5% 时要求连续 3 轮采样确认，常规上行要求连续 2 轮确认，严防单次异常读数永久锁死回撤熔断。 */
const VAULT_RATE_LARGE_JUMP_RATIO = 1.05;

export interface ApyxFeedOptions {
  dir?: string;
  rpc?: ApyxRpcClient;
  morpho?: ApyxMorphoClient;
  strc?: ApyxStrcClient;
  store?: ApyxStore;
  perpetualQuotes?: () => readonly StrcPerpetualQuoteInput[];
  fetchImpl?: FetchImpl;
  now?: () => number;
  log?: (line: string) => void;
  activePollMs?: number;
  idlePollMs?: number;
  activeViewerTtlMs?: number;
  refreshCooldownMs?: number;
  backfillBatchSize?: number;
  maxBackfillBatches?: number;
  backfillScanBudget?: number;
  backfillPauseMs?: number;
  enableBackfill?: boolean;
  /** 当 CoW 执行引擎运行中或持仓时返回 true，强制监控采集维持高频活跃周期并按需唤醒。 */
  fastPollActive?: () => boolean;
  /** 飞书监控告警推送通道（优先复用 feishuMonitor，其次主告警机器人 feishu）。 */
  alertRobotName?: string | null;
  alertNotify?: (text: string, card?: FeishuCard) => boolean;
  alertSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
  /** 砸盘日志扫描跨度超 120 块上限发生截断丢块时的可选外部告警回调。 */
  onSwapScanGap?: (info: CurveSwapScanGapInfo) => void;
  /** SQLite 发生瞬时故障或降级时的可选外部运维通知回调。 */
  onStorageError?: (event: ApyxStorageErrorEvent) => void;
  /** SQLite 从故障或降级态恢复时的可选外部运维通知回调。 */
  onStorageRecover?: (message: string) => void;
}

export interface ApyxRefreshResult {
  refreshed: boolean;
  cooldownRemainingMs: number;
  snapshot: ApyxSnapshotView;
}

export interface ApyxResetVaultPeakResult {
  previousPeak: number | null;
  peak: number | null;
  resetAt: number;
  snapshot: ApyxSnapshotView;
}

export interface ApyxResetSupplyBaselineResult {
  previousSupply: number | null;
  previousAt: number | null;
  baselineSupply: number;
  baselineAt: number;
}

export interface ApyxLoopContext {
  stopped(): boolean;
  pause(ms: number): Promise<void>;
}

export interface ApyxFeed {
  view(options?: { touch?: boolean }): ApyxSnapshotView;
  history(range: ApyxHistoryRange): ApyxHistoryView;
  refreshNow(signal?: AbortSignal): Promise<ApyxRefreshResult>;
  pollOnce(signal?: AbortSignal): Promise<ApyxSnapshotView>;
  resetVaultShareRatePeak(): ApyxResetVaultPeakResult;
  resetApxSupplyBaseline(): ApyxResetSupplyBaselineResult;
  alertsEnabled(): boolean;
  alertsView(): ApyxAlertsView;
  saveAlerts(body: unknown): ApyxAlertsView;
  testAlert(): Promise<{ ok: true; robot: string; sentAt: number }>;
  wake(): void;
  loop(context: ApyxLoopContext): Promise<void>;
  shutdown(): void;
  close(): void;
}

function emptyPool(
  id: 'apx_usdc' | 'apy_apx',
  name: string,
  address: string,
  baseSymbol: string,
  quoteSymbol: string,
): CurvePoolMetrics {
  return {
    id, name, address, baseSymbol, quoteSymbol,
    coinsVerified: false,
    baseBalance: null, quoteBalance: null, quoteSharePct: null, tvlUsd: null,
    spotBuyPrice: null, spotSellPrice: null, spotMidPrice: null, spotSpreadBps: null,
    tiers: [],
    math: null,
  };
}

function emptyStrc(oraclePrice: number | null): StrcComparisonMetrics {
  return {
    source: 'none',
    primaryVenue: null,
    markPrice: null,
    fundingAnnualized: null,
    oraclePrice,
    perpVsOraclePct: null,
    venues: [],
  };
}

/** 计算 Chainlink 同 phase 内往回追溯的下一批 roundId，遇 aggRoundId == 0 严格停止不跨 phase。 */
export function buildPreviousOracleRoundIds(latestRoundId: bigint, count: number): bigint[] {
  const phase = latestRoundId >> 64n;
  const agg = latestRoundId & AGGREGATOR_ROUND_MASK;
  if (agg <= 1n || count <= 0) return [];
  const out: bigint[] = [];
  let cursor = agg - 1n;
  while (cursor >= 1n && out.length < count) {
    out.push((phase << 64n) | cursor);
    cursor -= 1n;
  }
  return out;
}

export function createApyxFeed(options: ApyxFeedOptions = {}): ApyxFeed {
  const now = options.now ?? Date.now;
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  const activePollMs = options.activePollMs ?? APYX_ACTIVE_POLL_MS;
  const idlePollMs = options.idlePollMs ?? APYX_IDLE_POLL_MS;
  const activeViewerTtlMs = options.activeViewerTtlMs ?? APYX_ACTIVE_VIEWER_TTL_MS;
  const refreshCooldownMs = options.refreshCooldownMs ?? APYX_REFRESH_COOLDOWN_MS;
  const backfillBatchSize = options.backfillBatchSize ?? APYX_BACKFILL_BATCH_SIZE;
  const maxBackfillBatches = options.maxBackfillBatches ?? APYX_MAX_BACKFILL_BATCHES;
  const backfillPauseMs = options.backfillPauseMs ?? APYX_BACKFILL_PAUSE_MS;
  const enableBackfill = options.enableBackfill ?? true;
  const fastPollActive = options.fastPollActive;

  const rpc = options.rpc ?? createApyxRpcClient({
    fetchImpl: options.fetchImpl,
    now,
    log,
    onSwapScanGap: options.onSwapScanGap,
  });
  const morpho = options.morpho ?? createApyxMorphoClient({ fetchImpl: options.fetchImpl, now });
  const strc = options.strc ?? createApyxStrcClient({ perpetualQuotes: options.perpetualQuotes, fetchImpl: options.fetchImpl, now });
  const store = options.store ?? createApyxStore({
    dir: options.dir,
    now,
    log,
    onStorageError(event) {
      if (event.degraded || event.consecutiveErrors === 1) {
        try { options.alertNotify?.(`【Apyx 存储告警】${event.message}`); } catch { /* ignore */ }
      }
      options.onStorageError?.(event);
    },
    onStorageRecover(message) {
      try { options.alertNotify?.(`【Apyx 存储恢复】${message}`); } catch { /* ignore */ }
      options.onStorageRecover?.(message);
    },
  });
  const ownsStore = options.store === undefined;

  const stopController = new AbortController();
  let lastViewedAt = 0;
  let lastPollAt = 0;
  let coldHistoryAnchorAt: number | null = null;
  let lastScheduledIntervalMs = idlePollMs;
  let lastManualRefreshAt = 0;
  let inflightPoll: Promise<ApyxSnapshotView> | null = null;
  let inflightBypassEmptyCache = false;
  let wakeWaiter: (() => void) | null = null;
  let rescheduleWaiter: ((newDelayMs: number) => void) | null = null;
  let sleepUntil: number | null = null;

  let lastOnchain: OnchainSnapshotResult | null = null;
  let lastMorphoMarkets: MorphoMarketMetrics[] = [];
  let lastStrc: StrcComparisonMetrics = emptyStrc(null);
  const strcRefs = new Map<string, StrcReferencePrice>();
  let strcRefRetry: { key: string; at: number } | null = null;

  // P0-5 协议基本面基线：重启时优先从持久化告警元数据恢复经守卫的 apyVaultRate 峰值（防止未确认异常样本污染重启与重置失效）
  let apyVaultRatePeak: number | null = null;
  let pendingVaultRatePeak: { value: number; count: number } | null = null;
  let hasPersistedPeakMeta = false;
  let peakResetAt: number | null = null;
  const apxSupplyHistory: { at: number; supply: number }[] = [];
  try {
    const persistedStates = store.getAlertStates();
    const peakMetaRaw = persistedStates.get('meta:vault_rate_peak')?.meta;
    if (peakMetaRaw) {
      const parsed = JSON.parse(peakMetaRaw) as { peak?: unknown; resetAt?: unknown };
      if (typeof parsed.resetAt === 'number' && Number.isFinite(parsed.resetAt) && parsed.resetAt > 0) {
        peakResetAt = parsed.resetAt;
      }
      if (parsed.peak === null && peakResetAt !== null) {
        hasPersistedPeakMeta = true;
        apyVaultRatePeak = null;
      } else if (
        typeof parsed.peak === 'number'
        && Number.isFinite(parsed.peak)
        && parsed.peak > 0
        && parsed.peak <= MAX_SANE_VAULT_RATE
      ) {
        hasPersistedPeakMeta = true;
        apyVaultRatePeak = parsed.peak;
      }
    }
    const supplyMetaRaw = persistedStates.get('meta:apx_supply_baseline')?.meta;
    if (supplyMetaRaw) {
      const parsed = JSON.parse(supplyMetaRaw) as { supply?: unknown; at?: unknown };
      if (
        typeof parsed.supply === 'number' && Number.isFinite(parsed.supply) && parsed.supply > 0
        && typeof parsed.at === 'number' && Number.isFinite(parsed.at) && parsed.at > 0
      ) {
        apxSupplyHistory.push({ at: parsed.at, supply: parsed.supply });
      }
    }
  } catch { /* ignore malformed baseline metadata */ }
  if (!hasPersistedPeakMeta) {
    const legacyMax = store.maxObservedVaultRate?.(peakResetAt) ?? null;
    if (legacyMax !== null && Number.isFinite(legacyMax) && legacyMax > 0 && legacyMax <= MAX_SANE_VAULT_RATE) {
      apyVaultRatePeak = legacyMax;
    }
  }

  function recordSupplyObservation(supply: number | null, at: number): void {
    if (supply === null || !Number.isFinite(supply) || supply <= 0) return;
    const last = apxSupplyHistory[apxSupplyHistory.length - 1];
    if (last && at < last.at) return;
    if (!last || last.supply !== supply || at - last.at >= 60_000) {
      apxSupplyHistory.push({ at, supply });
    }
    pruneSupplyHistory(at);
  }

  function pruneSupplyHistory(at: number): void {
    const cutoff = at - APX_SUPPLY_WINDOW_MS;
    while (apxSupplyHistory.length > 1 && apxSupplyHistory[0]!.at < cutoff) {
      apxSupplyHistory.shift();
    }
    if (apxSupplyHistory.length > APX_SUPPLY_HISTORY_MAX) {
      apxSupplyHistory.splice(0, apxSupplyHistory.length - APX_SUPPLY_HISTORY_MAX);
    }
  }

  let rpcHealth: ApyxSourceHealth = { ok: false, at: null, error: '尚未采集', detail: null };
  let morphoHealth: ApyxSnapshotView['sources']['morpho'] = { ok: false, at: null, error: '尚未采集', detail: null };
  let strcHealth: ApyxSourceHealth = { ok: false, at: null, error: '尚未采集', detail: null };

  let backfillState: ApyxStorageStatus['backfillState'] = 'idle';
  let backfilledHeadRoundId: string | null = null;
  let backfillWork: Promise<void> | null = null;

  const alerts = createApyxAlertEngine({
    store,
    robotName: options.alertRobotName ?? null,
    notify: options.alertNotify,
    sendTest: options.alertSendTest,
    now,
    log,
    onEnabledChange(enabled) {
      if (enabled) maybeWakeForActivePoll(now());
    },
  });

  function observeVaultRatePeak(rate: number | null, at: number): void {
    if (rate === null || !Number.isFinite(rate) || rate <= 0) return;
    if (rate > MAX_SANE_VAULT_RATE) {
      log(`apyx: 忽略异常高金库净值读数 apyVaultRate=${rate}（超上限 ${MAX_SANE_VAULT_RATE}），不更新峰值基线`);
      pendingVaultRatePeak = null;
      return;
    }
    if (apyVaultRatePeak === null) {
      apyVaultRatePeak = rate;
      pendingVaultRatePeak = null;
      alerts.syncVaultRatePeak?.(rate, at);
      return;
    }
    if (rate <= apyVaultRatePeak) {
      pendingVaultRatePeak = null;
      return;
    }
    if (!pendingVaultRatePeak) {
      pendingVaultRatePeak = { value: rate, count: 1 };
      if (rate > apyVaultRatePeak * 1.01) {
        log(`apyx: 观测到金库净值单次跳升 ${apyVaultRatePeak.toFixed(6)} -> ${rate.toFixed(6)}，等待连续确认后再更新峰值`);
      }
      return;
    }
    const confirmed = Math.min(pendingVaultRatePeak.value, rate);
    const nextCount = pendingVaultRatePeak.count + 1;
    const requiredConfirmations = confirmed > apyVaultRatePeak * VAULT_RATE_LARGE_JUMP_RATIO ? 3 : 2;
    if (nextCount < requiredConfirmations) {
      pendingVaultRatePeak = { value: confirmed, count: nextCount };
      return;
    }
    apyVaultRatePeak = confirmed;
    alerts.syncVaultRatePeak?.(confirmed, at);
    pendingVaultRatePeak = rate > confirmed ? { value: rate, count: 1 } : null;
  }

  function isActiveViewer(t: number): boolean {
    return (lastViewedAt > 0 && t - lastViewedAt <= activeViewerTtlMs)
      || Boolean(fastPollActive?.())
      || alerts.isEnabled();
  }

  function currentPollIntervalMs(t: number): number {
    return isActiveViewer(t) ? activePollMs : idlePollMs;
  }

  function crRoundKey(o: OnchainSnapshotResult | null): string | null {
    return o?.cappedCrRoundId && o.cappedCrUpdatedAt ? `${o.cappedCrRoundId}:${o.cappedCrUpdatedAt}` : null;
  }

  /**
   * 实时理论 CR 的 STRC 基准价必须与当前 CR 轮次同一时刻：CR 在盘前、夜盘也会更新，
   * 而 Chainlink STRC/USD 只在常规时段更新，直接相除会把 CR 已反映的涨跌再算一遍。
   */
  function currentStrcRef(o: OnchainSnapshotResult | null): StrcReferencePrice | null {
    const key = crRoundKey(o);
    if (key === null || !o) return null;
    const hit = strcRefs.get(key);
    if (hit) return hit;
    if (o.strcOracleUsd !== null && o.strcOracleUsd > 0 && o.strcOracleUpdatedAt !== null
      && Math.abs(o.strcOracleUpdatedAt - o.cappedCrUpdatedAt!) <= STRC_REF_ALIGN_MS) {
      return { price: o.strcOracleUsd, at: o.strcOracleUpdatedAt, source: 'chainlink' };
    }
    return null;
  }

  async function refreshStrcRef(o: OnchainSnapshotResult, signal: AbortSignal): Promise<void> {
    const key = crRoundKey(o);
    if (key === null || !strc.fetchPriceAt) return;
    // 实盘引擎的现价来自 Binance，只有 Binance K 线基准能与之配对；
    // 已缓存的是 Hyperliquid 基准时继续按冷却间隔尝试换成 Binance 的。
    const cached = strcRefs.get(key);
    if (cached && cached.source !== 'hyperliquid_kline') return;
    if (strcRefRetry?.key === key && now() < strcRefRetry.at) return;
    try {
      const hit = await strc.fetchPriceAt(o.cappedCrUpdatedAt!, 'binance', anySignal([signal], STRC_REF_TIMEOUT_MS));
      if (hit && (!cached || hit.source !== 'hyperliquid_kline')) {
        strcRefs.delete(key);
        strcRefs.set(key, hit);
        while (strcRefs.size > 4) strcRefs.delete(strcRefs.keys().next().value!);
      }
      if (hit && hit.source !== 'hyperliquid_kline') {
        strcRefRetry = null;
        return;
      }
    } catch {
      if (signal.aborted) return;
    }
    if (strcRefs.has(key)) {
      strcRefRetry = { key, at: now() + STRC_REF_RETRY_MS };
      return;
    }
    if (strcRefRetry?.key !== key) log(`apyx: 未取到 CR 轮次 ${o.cappedCrRoundId} 更新时刻的 STRC 基准价，实时理论 CR 暂不计算，每 ${STRC_REF_RETRY_MS / 1000} 秒重试`);
    strcRefRetry = { key, at: now() + STRC_REF_RETRY_MS };
  }

  function buildSnapshotView(t: number): ApyxSnapshotView {
    const activeViewer = isActiveViewer(t);
    const pollIntervalMs = currentPollIntervalMs(t);
    // P2-1：从空闲 5m 切入活跃 30s 时，在唤醒采集完成前沿用上一轮实际调度间隔计算有效期，避免冷打开误闪红字过期
    const effectiveIntervalMs = Math.max(pollIntervalMs, lastScheduledIntervalMs);
    const staleAfterMs = Math.max(180_000, effectiveIntervalMs * 2 + 60_000);

    const onchain = lastOnchain;
    const apxUsdc = onchain?.curves.apxUsdc ?? emptyPool('apx_usdc', 'Curve apxUSD / USDC', APYX_CONTRACTS.curveApxUsdc, 'apxUSD', 'USDC');
    const apyApx = onchain?.curves.apyApx ?? emptyPool('apy_apx', 'Curve apyUSD / apxUSD', APYX_CONTRACTS.curveApyApx, 'apyUSD', 'apxUSD');

    const stale = rpcHealth.at === null || t - rpcHealth.at > staleAfterMs;
    const rpcFresh = rpcHealth.ok && !stale;
    const pollRefAt = lastPollAt || onchain?.blockTimestamp || t;
    const cappedCr = onchain?.cappedCr ?? null;
    const cappedCrUpdatedAt = onchain?.cappedCrUpdatedAt ?? null;
    const cappedCrSampleAt = rpcHealth.at;
    const cappedCrSampleFresh = rpcFresh && cappedCr !== null && cappedCrUpdatedAt !== null;
    // 锚定到最近一次健康 RPC 采样时刻 cappedCrSampleAt：
    // 1) RPC 断线或过期超过 2h 时严禁误判为美股休市（cappedCrOffHours 恒为 false，cappedCrState = 'stale_feed'）；
    // 2) 仅当主网 RPC 新鲜健康且链上 CR 更新时刻早于采样时刻 > 2h 时才判真实休市，且避免 GET 轮询间隙每毫秒抖动破坏 ReadViewCache 204 缓存。
    const cappedCrAgeMs = cappedCrSampleFresh && cappedCrSampleAt !== null && cappedCrUpdatedAt !== null
      ? Math.max(0, cappedCrSampleAt - cappedCrUpdatedAt)
      : null;
    const cappedCrState: 'active' | 'off_hours' | 'stale_feed' | 'unknown' =
      cappedCr === null || cappedCrUpdatedAt === null
        ? 'unknown'
        : !rpcFresh
          ? 'stale_feed'
          : cappedCrAgeMs! > APYX_REFERENCE.oracleOffHoursMs
            ? 'off_hours'
            : 'active';
    const cappedCrOffHours = cappedCrState === 'off_hours';
    const strcOracleUsd = onchain?.strcOracleUsd ?? null;
    const strcOracleUpdatedAt = onchain?.strcOracleUpdatedAt ?? null;
    const oracleTimeSkewSec = strcOracleUpdatedAt !== null && cappedCrUpdatedAt !== null
      ? Math.round((strcOracleUpdatedAt - cappedCrUpdatedAt) / 1_000)
      : null;
    const apyVaultRate = onchain?.apyVaultRate ?? null;
    const apyOfficialNavUsd = cappedCr !== null && apyVaultRate !== null
      ? roundNum(cappedCr * apyVaultRate, 5)
      : null;

    // 仅暴露经异常跳变与连续确认守卫后的峰值，严禁未确认的单次异常读数外泄为新峰值
    const effectiveVaultPeak = apyVaultRatePeak;
    const apyVaultRateDrawdownBps = effectiveVaultPeak !== null && effectiveVaultPeak > 0 && apyVaultRate !== null && apyVaultRate > 0
      ? roundNum(Math.max(0, (effectiveVaultPeak - apyVaultRate) / effectiveVaultPeak) * 10_000, 2)
      : null;
    const apyVaultRateDrawdownPct = apyVaultRateDrawdownBps !== null
      ? roundNum(apyVaultRateDrawdownBps / 100, 4)
      : null;

    const apxTotalSupply = onchain?.apxTotalSupply ?? null;
    const baselinePoint = apxSupplyHistory[0] ?? (apxTotalSupply !== null && apxTotalSupply > 0 ? { at: pollRefAt, supply: apxTotalSupply } : null);
    const apxSupplyBaseline = baselinePoint ? baselinePoint.supply : null;
    const apxSupplyBaselineAt = baselinePoint ? baselinePoint.at : null;
    const apxSupplyChangePct = apxTotalSupply !== null && apxSupplyBaseline !== null && apxSupplyBaseline > 0
      ? roundNum(((apxTotalSupply - apxSupplyBaseline) / apxSupplyBaseline) * 100, 3)
      : null;

    // P1-1：STRC 与 Morpho 严格校验新鲜度，超期不再复用过期报价计算休市估算锚与比率
    const strcExpired = strcHealth.at === null
      || t - strcHealth.at > staleAfterMs
      || (!strcHealth.ok && t - strcHealth.at > Math.max(180_000, activePollMs * 3));
    const strcComparison: StrcComparisonMetrics = strcExpired
      ? emptyStrc(strcOracleUsd)
      : {
        ...lastStrc,
        oraclePrice: strcOracleUsd,
        perpVsOraclePct: lastStrc.markPrice !== null && strcOracleUsd !== null && strcOracleUsd > 0
          ? roundNum(((lastStrc.markPrice - strcOracleUsd) / strcOracleUsd) * 100, 2)
          : null,
      };

    const morphoExpired = morphoHealth.at === null
      || t - morphoHealth.at > staleAfterMs
      || (!morphoHealth.ok && t - morphoHealth.at > Math.max(180_000, activePollMs * 3));
    const visibleMorphoMarkets = morphoExpired ? [] : lastMorphoMarkets.map(m => {
      // REST 刷新数量不能替 Curve 报价续期，包括发现市场期间刚好跨过有效期的情况。
      if (m.rpcPriceAt === undefined || (rpcFresh && m.rpcPriceAt <= t && t - m.rpcPriceAt <= staleAfterMs)) return m;
      return { ...m, supplyUsd: null, borrowUsd: null, liquidityUsd: null, rpcPriceAt: undefined };
    });

    const strcRef = currentStrcRef(onchain);
    // F17：K 线来源（binance_kline / hyperliquid_kline）只与同一场所的新鲜现价配对，避免跨所基差按 β 进入估算 CR
    const matchedStrcMarkPrice = (() => {
      if (strcRef === null || strcRef.source === 'chainlink') return strcComparison.markPrice;
      const expectedVenue = strcRef.source === 'binance_kline' ? 'binance' : 'hyperliquid';
      if (strcComparison.primaryVenue === expectedVenue && strcComparison.markPrice !== null) {
        return strcComparison.markPrice;
      }
      const sameVenueQuote = strcComparison.venues.find(
        v => v.venue === expectedVenue && v.markPrice !== null && Number.isFinite(v.markPrice) && v.markPrice > 0,
      );
      return sameVenueQuote?.markPrice ?? null;
    })();
    const strcVsRefPct = strcRef !== null && matchedStrcMarkPrice !== null
      ? roundNum(((matchedStrcMarkPrice - strcRef.price) / strcRef.price) * 100, 2)
      : null;
    const estimatedLiveCr = computeOffHoursAnchor(
      cappedCr,
      matchedStrcMarkPrice !== null ? (strcRef?.price ?? null) : null,
      matchedStrcMarkPrice,
      true,
      APYX_REFERENCE.offHoursBeta,
    );
    const cappedCrAtCap = cappedCr !== null && cappedCr >= APYX_REFERENCE.peg - 0.0001;

    const ratios = computeApyxRatios({
      apxSpotMid: apxUsdc.spotMidPrice,
      apyInApxMid: apyApx.spotMidPrice,
      cappedCr,
      estimatedLiveCr,
      apyVaultRate,
      strcPerpUsd: strcComparison.markPrice,
    });

    const flashCaps = onchain?.flashLoanCaps ?? { apyUsd: null, apxUsd: null, usdc: null };
    const apyUsdValueUsd = flashCaps.apyUsd !== null && ratios.apyImpliedUsd !== null
      ? roundNum(flashCaps.apyUsd * ratios.apyImpliedUsd, 2)
      : null;

    return {
      generatedAt: lastPollAt || t,
      blockNumber: onchain?.blockNumber ?? null,
      blockTimestamp: onchain?.blockTimestamp ?? null,
      staleAfterMs,
      stale,
      pollIntervalMs,
      activeViewer,
      sources: {
        rpc: { ...rpcHealth },
        morpho: { ...morphoHealth },
        strc: { ...strcHealth },
      },
      storage: store.status(backfillState),
      protocol: {
        apxTotalSupply,
        apyTotalSupply: onchain?.apyTotalSupply ?? null,
        apyTotalAssetsInApx: onchain?.apyTotalAssetsInApx ?? null,
        apyVaultRate,
        stakedSharePct: onchain?.stakedSharePct ?? null,
        cappedCr,
        cappedCrRoundId: onchain?.cappedCrRoundId ?? null,
        cappedCrUpdatedAt,
        cappedCrOffHours,
        cappedCrSampleFresh,
        cappedCrSampleAt,
        cappedCrState,
        strcOracleUsd,
        strcOracleUpdatedAt,
        strcRefUsd: strcRef?.price ?? null,
        strcRefAt: strcRef?.at ?? null,
        strcRefSource: strcRef?.source ?? null,
        strcVsRefPct,
        apyOfficialNavUsd,
        cappedCrAtCap,
        estimatedLiveCr,
        estimatedLiveBeta: APYX_REFERENCE.offHoursBeta,
        apyVaultRatePeak: effectiveVaultPeak,
        apyVaultRateDrawdownBps,
        apyVaultRateDrawdownPct,
        apxSupplyBaseline,
        apxSupplyBaselineAt,
        apxSupplyChangePct,
        oracleTimeSkewSec,
        cappedCrAgeMs,
      },
      ratios,
      reference: APYX_REFERENCE,
      curves: { apxUsdc, apyApx },
      morpho: {
        flashLoanCaps: {
          apyUsd: flashCaps.apyUsd,
          apxUsd: flashCaps.apxUsd,
          usdc: flashCaps.usdc,
          apyUsdValueUsd,
        },
        markets: visibleMorphoMarkets,
      },
      strc: strcComparison,
      alertsSummary: alerts.summary(),
    };
  }

  async function runPoll(signal?: AbortSignal, bypassEmptyCache = false): Promise<ApyxSnapshotView> {
    const mergedSignal = anySignal([stopController.signal, signal]);
    const rpcPriceAt = now();
    const [rpcRes, strcRes] = await Promise.allSettled([
      rpc.fetchOnchainSnapshot(mergedSignal),
      strc.fetchComparison(lastOnchain?.strcOracleUsd ?? null, mergedSignal),
    ]);

    // 先取好新轮次的基准价再切换链上快照，避免两者之间的读取看到缺基准的新轮次。
    // 健康时间戳取两路采集完成的时刻，不被基准价读取的耗时放宽。
    const tRpc = now();
    if (rpcRes.status === 'fulfilled') await refreshStrcRef(rpcRes.value, mergedSignal);

    let rpcSucceeded = false;
    if (rpcRes.status === 'fulfilled') {
      lastOnchain = rpcRes.value;
      observeVaultRatePeak(rpcRes.value.apyVaultRate, tRpc);
      recordSupplyObservation(rpcRes.value.apxTotalSupply, tRpc);
      if (backfillState === 'done' && backfilledHeadRoundId !== lastOnchain.cappedCrRoundId) backfillState = 'partial';
      rpcHealth = { ok: true, at: tRpc, error: null, detail: rpcRes.value.endpointLabel };
      rpcSucceeded = true;
      if (rpcRes.value.cappedCrRoundId && rpcRes.value.cappedCrUpdatedAt && rpcRes.value.cappedCr !== null) {
        store.upsertOracleRounds([{
          roundId: rpcRes.value.cappedCrRoundId,
          at: rpcRes.value.cappedCrUpdatedAt,
          cr: rpcRes.value.cappedCr,
        }]);
      }
    } else if (!mergedSignal.aborted) {
      const msg = rpcRes.reason instanceof Error ? rpcRes.reason.message : '以太坊 RPC 采集失败';
      rpcHealth = { ok: false, at: rpcHealth.at, error: msg, detail: rpcHealth.detail };
    }

    let strcSucceeded = false;
    if (strcRes.status === 'fulfilled') {
      const outcome = strcRes.value;
      if (outcome.ok) {
        lastStrc = outcome.comparison;
        strcHealth = { ok: true, at: tRpc, error: null, detail: outcome.detail };
        strcSucceeded = true;
      } else {
        strcHealth = { ok: false, at: strcHealth.at, error: outcome.error, detail: outcome.detail };
      }
    } else if (!mergedSignal.aborted) {
      strcHealth = { ok: false, at: strcHealth.at, error: 'STRC 永续行情采集失败', detail: strcHealth.detail };
    }

    const curves = rpcRes.status === 'fulfilled' ? rpcRes.value.curves : null;
    const apxSpotMid = curves?.apxUsdc.spotMidPrice ?? null;
    const apyInApxMid = curves?.apyApx.spotMidPrice ?? null;
    const spots = {
      rpcPriceAt: curves ? rpcPriceAt : undefined,
      apxSpotMid,
      apyInApxMid,
      apyImpliedUsd: apxSpotMid && apyInApxMid ? apxSpotMid * apyInApxMid : null,
    };
    const coreMap = rpcSucceeded ? (lastOnchain?.morphoCoreMarkets ?? new Map()) : new Map();
    const coreDetails = rpcSucceeded ? lastOnchain?.morphoCoreDetails : undefined;
    let morphoSucceeded = false;
    if (!mergedSignal.aborted) {
      try {
        const mOutcome = await morpho.fetchMarkets(
          coreMap,
          spots,
          mergedSignal,
          coreDetails,
          bypassEmptyCache ? { bypassEmptyCache: true } : undefined,
        );
        if (mOutcome.ok) {
          lastMorphoMarkets = mOutcome.markets;
          morphoSucceeded = true;
        }
        morphoHealth = {
          ok: mOutcome.ok,
          discoveryComplete: mOutcome.ok && mOutcome.discoveryComplete,
          at: mOutcome.ok ? now() : morphoHealth.at,
          error: mOutcome.error,
          detail: mOutcome.detail,
        };
      } catch (error) {
        if (!mergedSignal.aborted) {
          const fallbackMarkets = buildOnchainMorphoFallback(coreMap, spots, coreDetails);
          const hasOnchainIrm = fallbackMarkets.some(m => m.source === 'onchain_irm');
          const msg = error instanceof Error ? error.message : 'Morpho 采集失败';
          if (fallbackMarkets.length > 0) {
            lastMorphoMarkets = fallbackMarkets;
            morphoSucceeded = true;
            morphoHealth = {
              ok: true,
              discoveryComplete: false,
              at: now(),
              error: hasOnchainIrm ? null : `${msg}，已降级为链上核心市场`,
              detail: `${describeMorphoOnchainSources(fallbackMarkets)} ${fallbackMarkets.length} 池，市场发现不完整（${msg}）`,
            };
          } else {
            morphoHealth = { ok: false, discoveryComplete: false, at: morphoHealth.at, error: msg, detail: null };
          }
        }
      }
    }

    lastPollAt = now();
    lastScheduledIntervalMs = currentPollIntervalMs(lastPollAt);
    const snapshot = buildSnapshotView(lastPollAt);

    if (rpcSucceeded && (snapshot.protocol.cappedCr !== null || snapshot.curves.apxUsdc.spotMidPrice !== null)) {
      const usdcMarketId = MORPHO_CORE_MARKETS[0].marketId.toLowerCase();
      const apxMarketId = MORPHO_CORE_MARKETS[1].marketId.toLowerCase();
      const usdcMarket = morphoSucceeded ? snapshot.morpho.markets.find(m => m.marketId === usdcMarketId) : undefined;
      const apxMarket = morphoSucceeded ? snapshot.morpho.markets.find(m => m.marketId === apxMarketId) : undefined;
      store.recordSample({
        cappedCr: snapshot.protocol.cappedCr,
        apxUsd: snapshot.curves.apxUsdc.spotMidPrice,
        apyInApx: snapshot.curves.apyApx.spotMidPrice,
        apyVaultRate: snapshot.protocol.apyVaultRate,
        apyImpliedUsd: snapshot.ratios.apyImpliedUsd,
        // P1-1：仅本轮成功获取的新鲜 STRC / Morpho 指标才落盘，绝不把过期缓存写入新采样桶
        strcUsd: strcSucceeded ? snapshot.strc.markPrice : null,
        apxToCr: snapshot.ratios.apxToCr,
        apyToVault: snapshot.ratios.apyToVault,
        apyToNav: snapshot.ratios.apyToOfficialNav,
        curveUsdcBal: snapshot.curves.apxUsdc.quoteBalance,
        morphoUsdcUtil: usdcMarket?.utilization ?? null,
        morphoUsdcBorrowApy: usdcMarket?.borrowApy ?? null,
        morphoApxUtil: apxMarket?.utilization ?? null,
        morphoApxBorrowApy: apxMarket?.borrowApy ?? null,
      }, lastPollAt);
    }

    if (!mergedSignal.aborted) {
      // 1) Curve apxUSD/USDC 链上砸盘事件增量扫描（先完成异步 RPC，再与快照规则同步合批成单卡）
      let swapScanOutcome: { scan: CurveSwapScanResult; epoch: number } | null = null;
      if (
        rpcSucceeded
        && rpc.fetchCurveApxUsdcSwaps
        && snapshot.curves.apxUsdc.coinsVerified
        && snapshot.blockNumber !== null
        && alerts.needsSwapScan()
      ) {
        const range = alerts.nextSwapScanRange(snapshot.blockNumber, lastPollAt);
        if (range) {
          try {
            const scan = await rpc.fetchCurveApxUsdcSwaps(range.fromBlock, range.toBlock, mergedSignal);
            if (!mergedSignal.aborted) {
              swapScanOutcome = { scan, epoch: range.epoch };
            }
          } catch (error) {
            if (!mergedSignal.aborted) {
              const msg = error instanceof Error ? error.message : 'Curve 砸盘日志扫描失败';
              alerts.recordSwapScanFailure(msg, now(), range.epoch);
              log(`apyx-alerts: Curve 砸盘日志扫描失败：${msg.slice(0, 160)}`);
            }
          }
        }
      }

      // 2) 同步合批评估本轮砸盘事件与全量快照规则，同轮告警合并单卡、恢复独立绿卡（零 await 重入风险）
      if (!mergedSignal.aborted) {
        const evalAt = now();
        alerts.beginPollBatch?.();
        try {
          if (swapScanOutcome) {
            try {
              alerts.recordSwapScanResult(swapScanOutcome.scan, snapshot, evalAt, swapScanOutcome.epoch);
            } catch (error) {
              log(`apyx-alerts: 砸盘告警评估异常：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
            }
          }
          try {
            alerts.evaluateSnapshot(snapshot, evalAt);
          } catch (error) {
            log(`apyx-alerts: 告警评估异常：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
          }
        } finally {
          try {
            alerts.flushPollBatch?.(snapshot, evalAt);
          } catch (error) {
            log(`apyx-alerts: 告警卡片发送异常：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
          }
        }
      }
    }

    snapshot.alertsSummary = alerts.summary();
    return snapshot;
  }

  function triggerPoll(signal?: AbortSignal, bypassEmptyCache = false): Promise<ApyxSnapshotView> {
    if (!inflightPoll) {
      inflightBypassEmptyCache = bypassEmptyCache;
      const work = runPoll(undefined, bypassEmptyCache).finally(() => {
        if (inflightPoll === work) {
          inflightPoll = null;
          inflightBypassEmptyCache = false;
        }
      });
      inflightPoll = work;
    } else if (bypassEmptyCache && !inflightBypassEmptyCache) {
      inflightBypassEmptyCache = true;
      const work = inflightPoll.then(
        () => runPoll(undefined, true),
        () => runPoll(undefined, true),
      ).finally(() => {
        if (inflightPoll === work) {
          inflightPoll = null;
          inflightBypassEmptyCache = false;
        }
      });
      inflightPoll = work;
    }
    return untilAborted(inflightPoll, signal);
  }

  function pollOnce(signal?: AbortSignal): Promise<ApyxSnapshotView> {
    return triggerPoll(signal, false);
  }

  async function sleepAbortable(ms: number, context: ApyxLoopContext): Promise<void> {
    if (ms <= 0 || stopController.signal.aborted || context.stopped()) return;
    await new Promise<void>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        stopController.signal.removeEventListener('abort', done);
        if (wakeWaiter === done) {
          wakeWaiter = null;
          rescheduleWaiter = null;
          sleepUntil = null;
        }
        resolve();
      };
      const arm = (delay: number): void => {
        if (settled) return;
        if (timer) clearTimeout(timer);
        if (delay <= 0) { done(); return; }
        sleepUntil = now() + delay;
        timer = setTimeout(done, delay);
        timer.unref?.();
      };
      wakeWaiter = done;
      rescheduleWaiter = arm;
      stopController.signal.addEventListener('abort', done, { once: true });
      arm(ms);
    });
  }

  function startBackfill(context: ApyxLoopContext): void {
    const head = lastOnchain?.cappedCrRoundId;
    if (!enableBackfill || backfillWork || !head || head === backfilledHeadRoundId && backfillState === 'done') return;
    backfillState = 'running';
    backfillWork = (async () => {
      try {
        let remainingBatches = maxBackfillBatches;
        const deferredRounds = new Set<bigint>();
        while (!context.stopped() && !stopController.signal.aborted && head === lastOnchain?.cappedCrRoundId) {
          const result = await advanceOracleBackfill({
            head: BigInt(head), rpc, store, signal: stopController.signal, stopped: () => context.stopped(),
            batchSize: backfillBatchSize, maxBatches: remainingBatches, pauseMs: backfillPauseMs, deferredRounds,
            scanBudget: options.backfillScanBudget ?? APYX_BACKFILL_SCAN_BUDGET,
          });
          if (result.complete && head === lastOnchain?.cappedCrRoundId) {
            backfilledHeadRoundId = head;
            backfillState = 'done';
            return;
          }
          if (!result.scanLimitReached) break;
          remainingBatches -= result.requests;
          await nextTurn(); // 已知历史继续分段核对，所有分段共用本轮 RPC 配额。
        }
        backfillState = 'partial';
      } catch (error) {
        backfillState = 'partial';
        if (!stopController.signal.aborted) log(`apyx: 预言机历史回填中断：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
      }
    })().finally(() => { backfillWork = null; });
  }

  const maybeWakeForActivePoll = (t: number): void => {
    const targetWakeAt = lastPollAt + activePollMs;
    if (lastPollAt > 0 && sleepUntil !== null && sleepUntil > targetWakeAt) {
      const remaining = targetWakeAt - t;
      if (remaining <= 0) wakeWaiter?.();
      else rescheduleWaiter?.(Math.max(50, remaining));
    }
  };

  return {
    view(opts = {}): ApyxSnapshotView {
      const t = now();
      if (opts.touch !== false) {
        lastViewedAt = t;
        maybeWakeForActivePoll(t);
      } else if (fastPollActive?.()) {
        maybeWakeForActivePoll(t);
      }
      return buildSnapshotView(t);
    },

    wake(): void {
      maybeWakeForActivePoll(now());
    },

    history(range: ApyxHistoryRange): ApyxHistoryView {
      const storage = store.status(backfillState);
      const latestDataAt = Math.max(lastPollAt, storage.latestSampleAt ?? 0, storage.latestOracleAt ?? 0);
      let anchor: number;
      if (latestDataAt > 0) {
        coldHistoryAnchorAt = null;
        anchor = latestDataAt;
      } else {
        anchor = coldHistoryAnchorAt ??= now();
      }
      return store.history(range, anchor, backfillState);
    },

    async refreshNow(signal?: AbortSignal): Promise<ApyxRefreshResult> {
      const t = now();
      lastViewedAt = t;
      const elapsed = t - lastManualRefreshAt;
      if (lastManualRefreshAt > 0 && elapsed < 0) {
        lastManualRefreshAt = 0;
      } else if (lastManualRefreshAt > 0 && elapsed < refreshCooldownMs) {
        return {
          refreshed: false,
          cooldownRemainingMs: refreshCooldownMs - elapsed,
          snapshot: buildSnapshotView(t),
        };
      }
      lastManualRefreshAt = t;
      const snapshot = await triggerPoll(signal, true);
      return { refreshed: true, cooldownRemainingMs: 0, snapshot };
    },

    pollOnce,

    resetVaultShareRatePeak(): ApyxResetVaultPeakResult {
      const t = now();
      const previousPeak = apyVaultRatePeak;
      const effectiveIntervalMs = Math.max(currentPollIntervalMs(t), lastScheduledIntervalMs);
      const staleAfterMs = Math.max(180_000, effectiveIntervalMs * 2 + 60_000);
      const rpcFresh = rpcHealth.ok && rpcHealth.at !== null && t - rpcHealth.at <= staleAfterMs;
      const currentRate = rpcFresh ? (lastOnchain?.apyVaultRate ?? null) : null;
      const nextPeak = currentRate !== null
        && Number.isFinite(currentRate)
        && currentRate > 0
        && currentRate <= MAX_SANE_VAULT_RATE
        ? currentRate
        : null;
      apyVaultRatePeak = nextPeak;
      pendingVaultRatePeak = null;
      alerts.resetVaultRatePeak?.(nextPeak, t);
      log(`apyx: 人工重置 apyVaultRatePeak 基线（${previousPeak ?? 'null'} -> ${nextPeak ?? 'null'}）`);
      return {
        previousPeak,
        peak: nextPeak,
        resetAt: t,
        snapshot: buildSnapshotView(t),
      };
    },

    resetApxSupplyBaseline(): ApyxResetSupplyBaselineResult {
      const t = now();
      const effectiveIntervalMs = Math.max(currentPollIntervalMs(t), lastScheduledIntervalMs);
      const staleAfterMs = Math.max(180_000, effectiveIntervalMs * 2 + 60_000);
      const stale = rpcHealth.at === null || t - rpcHealth.at > staleAfterMs;
      const rpcFresh = rpcHealth.ok && !stale;
      const supply = lastOnchain?.apxTotalSupply ?? null;
      if (!rpcFresh || supply === null || !Number.isFinite(supply) || supply <= 0) {
        throw new ContractError(
          409,
          'rpc_stale',
          '当前主网 RPC 快照异常、已过期或缺少有效 apxUSD 总供应量，请先刷新确认链上数据新鲜后再重置供应量基线',
        );
      }
      const prev = apxSupplyHistory[0] ?? null;
      const previousSupply = prev ? prev.supply : null;
      const previousAt = prev ? prev.at : null;
      apxSupplyHistory.length = 0;
      apxSupplyHistory.push({ at: t, supply });
      alerts.resetSupplyBaseline?.(supply, t);
      log(`apyx: 人工重置 apxUSD 供应量基线（${previousSupply ?? 'null'} -> ${supply}）`);
      return {
        previousSupply,
        previousAt,
        baselineSupply: supply,
        baselineAt: t,
      };
    },

    alertsEnabled(): boolean {
      return alerts.isEnabled();
    },

    alertsView(): ApyxAlertsView {
      return alerts.view();
    },

    saveAlerts(body: unknown): ApyxAlertsView {
      return alerts.save(body);
    },

    testAlert(): Promise<{ ok: true; robot: string; sentAt: number }> {
      return alerts.testAlert(lastPollAt > 0 ? buildSnapshotView(now()) : null);
    },

    async loop(context: ApyxLoopContext): Promise<void> {
      while (!context.stopped() && !stopController.signal.aborted) {
        const started = now();
        try {
          await pollOnce();
        } catch (error) {
          if (!stopController.signal.aborted) {
            log(`apyx: 采集轮次异常：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
          }
        }
        if (context.stopped() || stopController.signal.aborted) break;
        startBackfill(context);
        if (context.stopped() || stopController.signal.aborted) break;
        const interval = currentPollIntervalMs(now());
        lastScheduledIntervalMs = interval;
        const elapsed = Math.max(0, now() - started);
        const delay = Math.max(1_000, interval - elapsed);
        await sleepAbortable(delay, context);
      }
      await backfillWork;
    },

    shutdown(): void {
      if (!stopController.signal.aborted) stopController.abort(new DOMException('Apyx 服务正在停止', 'AbortError'));
      wakeWaiter?.();
    },

    close(): void {
      if (!stopController.signal.aborted) stopController.abort(new DOMException('Apyx 服务已关闭', 'AbortError'));
      wakeWaiter?.();
      if (ownsStore) store.close();
    },
  };
}
