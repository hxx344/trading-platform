// 普通历史与自适应历史按实例共用并发门和失效代次。缓存只覆盖重放，实时快照按请求读取。
import type { Worker } from 'node:worker_threads';
import type { AdaptiveSnapshot, ArbConfig, ArbTelemetry, ArbTelemetryPosition } from './arb-adaptive.ts';
import type { ArbHistoryJob, ArbHistoryWorkerResult } from './arb-history-worker.ts';
import { minOrderFloorUsd, replayArbHistory, toArbReplayPair } from './arb-history.ts';
import { AUTO_WINDOW_MAX_HOURS, LIVE_IDLE_MS, VAR_POLL_MS, reject } from './engine-shared.ts';
import { VarLighterError } from './errors.ts';
import type { HistoryJob, HistoryWorkerResult } from './history-worker.ts';
import type { LiveLimits, LivePosition } from './live.ts';
import { bothLive, bucketOf, isLive, midBasis, spreadOf, upgradeKey, type PairInfo, type Sample, type SizeBucket } from './model.ts';
import { HistoryWindowCache, createConcurrencyGate, runManagedWorker } from './query-worker.ts';
import { BaselineTracker, L2_BASELINE_WINDOW_HOURS, L2_BASELINE_WINDOW_MS, LIVE_BASELINE_GAP_MS, downsample, suggestedEntryBps, symbolStats } from './stats.ts';
import type { VarLighterStore } from './store.ts';
import type { GlobalParams, LegFees, SymbolParams } from './strategy.ts';
import type { ArbConfigBounds, ArbHistoryView, Settings, SymbolPoint, SymbolView } from './views.ts';

const HISTORY_WORKER_TIMEOUT_MS = 7_500;
export type SymbolHistory = Pick<SymbolView, 'stats' | 'samples' | 'points'>;
type ArbHistoryCached = Pick<ArbHistoryView, 'points' | 'summary' | 'sampleCount' | 'evalStepMs'>;

interface HistorySource {
  store: Pick<VarLighterStore, 'file' | 'samples' | 'samplesAfter' | 'liveArbClosedForSymbolSince'>;
  readonly settings: Pick<Settings, 'revision' | 'global'>;
  readonly arbConfig: ArbConfig;
  readonly arbConfigRev: number;
  readonly liveSettingsRevision: number;
  readonly running: boolean;
  readonly looping: boolean;
  usesL2Baseline(key: string): boolean;
  historyWorkers: Set<Worker>;
  historyWorker(job: HistoryJob): Worker;
  arbHistoryWorker(job: ArbHistoryJob): Worker;
}

interface HistoryViewSource {
  now(): number;
  pairOf(key: string): PairInfo | undefined;
  paramsOf(key: string): SymbolParams;
  buildSymbolView(pair: PairInfo, hours: number, pointsLimit: number, time: number, history: SymbolHistory): SymbolView;
  feesFor(pair: PairInfo, global: GlobalParams, l2Band: boolean): LegFees | null;
  liveLimits(): Pick<LiveLimits, 'slippageBps' | 'perTradeUsd'> | undefined;
  storedOf(key: string): SymbolParams;
  closedArbOf(key: string): readonly LivePosition[];
  viewArbTelemetry(key: string, time: number, closed: readonly LivePosition[]): Pick<ArbTelemetry, 'trades'>;
  arbSnapshotFor(pair: PairInfo, time: number): AdaptiveSnapshot;
}

export function createEngineHistory(source: HistorySource) {
  const { store, usesL2Baseline, historyWorkers, historyWorker, arbHistoryWorker } = source;
  const historyCache = new HistoryWindowCache<SymbolHistory>(16, VAR_POLL_MS);
  function historyOf(pair: PairInfo, hours: number, time: number, bucket: SizeBucket, entryBps: number): SymbolHistory {
    const l2Baseline = usesL2Baseline(pair.key);
    const baseWindowMs = source.settings.global.windowHours * 3_600_000;
    const span = hours * 3_600_000, from = time - span, windowMs = l2Baseline ? Math.max(baseWindowMs, L2_BASELINE_WINDOW_MS) : baseWindowMs;
    const id = JSON.stringify([pair.key, hours, pair.kind, source.settings.revision, bucket, entryBps, l2Baseline]);
    const hit = historyCache.get(id, from, time);
    if (hit) return hit;
    const all = store.samples(pair.key, from - windowMs, time);
    const livePair = bothLive(pair.key);
    const local = new BaselineTracker(pair.kind, baseWindowMs, source.settings.global.minSamples, livePair ? LIVE_BASELINE_GAP_MS : 0);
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

  const historyGate = createConcurrencyGate(2);
  const historyEpochByPair = new Map<string, number>();
  let historyEpochAll = 0;
  function historyAsync(pair: PairInfo, hours: number, time: number, bucket: SizeBucket, entryBps: number): Promise<SymbolHistory> {
    const l2Baseline = usesL2Baseline(pair.key);
    const baseWindowMs = source.settings.global.windowHours * 3_600_000;
    const span = hours * 3_600_000, from = time - span, windowMs = l2Baseline ? Math.max(baseWindowMs, L2_BASELINE_WINDOW_MS) : baseWindowMs;
    const id = JSON.stringify([pair.key, hours, pair.kind, source.settings.revision, bucket, entryBps, l2Baseline]);
    const hit = historyCache.get(id, from, time);
    if (hit) return Promise.resolve(hit);
    if (!source.looping || store.file === ':memory:') return Promise.resolve(historyOf(pair, hours, time, bucket, entryBps));
    return historyCache.runInflight(id, pair.key, from, time, () => {
      const startAllEpoch = historyEpochAll;
      const startPairEpoch = historyEpochByPair.get(pair.key) ?? 0;
      const startRevision = source.settings.revision;
      const livePair = bothLive(pair.key), gapMs = livePair ? LIVE_BASELINE_GAP_MS : 0, gapBeforeMs = 3 * (livePair ? LIVE_IDLE_MS : VAR_POLL_MS);
      const job: HistoryJob = {
        file: store.file, symbol: pair.key, kind: pair.kind, from, to: time, windowMs,
        minSamples: source.settings.global.minSamples, gapMs, livePair, bucket, entryBps, gapBeforeMs,
        ...(l2Baseline && { l2Baseline: true }),
      };
      return historyGate(async () => {
        if (!source.running || !source.looping) throw new Error('历史走势加载未完成');
        // 等待工作线程名额期间，其他窗口可能已算出覆盖本次请求的有效边界。
        const cached = historyCache.get(id, from, time);
        if (cached) return cached;
        const result = await runManagedWorker<HistoryWorkerResult>(
          historyWorker(job),
          {
            timeoutMs: HISTORY_WORKER_TIMEOUT_MS,
            unref: true,
            track: historyWorkers,
            onTimeout: () => new VarLighterError(504, 'history_timeout', '历史走势加载超时，请缩短窗口重试'),
            onIncomplete: () => new Error('历史走势加载未完成'),
          },
        );
        const value: SymbolHistory = { points: result.points, samples: result.samples, stats: result.stats };
        const fresh = startAllEpoch === historyEpochAll
          && startPairEpoch === (historyEpochByPair.get(pair.key) ?? 0)
          && startRevision === source.settings.revision;
        return fresh ? historyCache.set(id, pair.key, from, span, windowMs, time, result, value) : value;
      });
    });
  }

  const arbHistoryCache = new HistoryWindowCache<ArbHistoryCached>(16, VAR_POLL_MS);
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
      source.arbConfigRev, source.settings.revision, liveLimitsSlippageBps, livePerTradeUsd, refEntryBps, closedSig,
    ]);
  }
  function arbHistorySync(
    pair: PairInfo, hours: number, pointsLimit: number, time: number,
    closedPositions: readonly LivePosition[], fees: LegFees | null,
    liveLimitsSlippageBps: number, livePerTradeUsd: number, refEntryBps: number,
  ): ArbHistoryCached {
    const span = hours * 3_600_000, from = time - span;
    const l2Mode = source.arbConfig.profile === 'l2_band';
    const baseWindowMs = source.settings.global.windowHours * 3_600_000;
    const baselineWindowMs = l2Mode ? Math.max(baseWindowMs, L2_BASELINE_WINDOW_MS) : baseWindowMs;
    const autoWindowMs = (l2Mode ? L2_BASELINE_WINDOW_HOURS : Math.min(source.settings.global.windowHours, AUTO_WINDOW_MAX_HOURS)) * 3_600_000;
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
      minSamples: source.settings.global.minSamples,
      gapMs,
      gapBeforeMs,
      maxPoints: pointsLimit,
      config: source.arbConfig,
      globalCosts: { slippageBps: source.settings.global.slippageBps, minNetBps: source.settings.global.minNetBps },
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
    const l2Mode = source.arbConfig.profile === 'l2_band';
    const baseWindowMs = source.settings.global.windowHours * 3_600_000;
    const baselineWindowMs = l2Mode ? Math.max(baseWindowMs, L2_BASELINE_WINDOW_MS) : baseWindowMs;
    const autoWindowMs = (l2Mode ? L2_BASELINE_WINDOW_HOURS : Math.min(source.settings.global.windowHours, AUTO_WINDOW_MAX_HOURS)) * 3_600_000;
    const loadWindowMs = Math.max(baselineWindowMs, autoWindowMs);
    const { closed, sig } = serializeArbClosed(pair.key, closedPositions);
    const id = arbHistoryCacheId(pair, hours, pointsLimit, fees, liveLimitsSlippageBps, livePerTradeUsd, refEntryBps, sig);
    const hit = arbHistoryCache.get(id, from, time);
    if (hit) return hit;
    if (!source.looping || store.file === ':memory:') {
      return arbHistorySync(pair, hours, pointsLimit, time, closedPositions, fees, liveLimitsSlippageBps, livePerTradeUsd, refEntryBps);
    }
    return arbHistoryCache.runInflight(id, pair.key, from, time, () => {
      const startAllEpoch = historyEpochAll;
      const startPairEpoch = historyEpochByPair.get(pair.key) ?? 0;
      const startConfigRev = source.arbConfigRev;
      const startSettingsRev = source.settings.revision;
      const startLiveRev = source.liveSettingsRevision;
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
        minSamples: source.settings.global.minSamples,
        gapMs,
        gapBeforeMs,
        maxPoints: pointsLimit,
        config: source.arbConfig,
        globalCosts: { slippageBps: source.settings.global.slippageBps, minNetBps: source.settings.global.minNetBps },
        liveLimitsSlippageBps,
        livePerTradeUsd,
        fees,
        refEntryBps,
        closedPositions: closed,
      };
      return historyGate(async () => {
        if (!source.running || !source.looping) throw new Error('自适应参数演化加载未完成');
        const cached = arbHistoryCache.get(id, from, time);
        if (cached) return cached;
        const result = await runManagedWorker<ArbHistoryWorkerResult>(
          arbHistoryWorker(job),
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
          && startConfigRev === source.arbConfigRev
          && startSettingsRev === source.settings.revision
          && startLiveRev === source.liveSettingsRevision;
        return fresh ? arbHistoryCache.set(id, pair.key, from, span, loadWindowMs, time, result, value) : value;
      });
    });
  }

  function views({ now, pairOf, paramsOf, buildSymbolView, feesFor, liveLimits, storedOf, closedArbOf, viewArbTelemetry, arbSnapshotFor }: HistoryViewSource) {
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

    async function arbHistoryViewAsync(keyRaw: unknown, hoursRaw: unknown, pointsRaw?: unknown): Promise<ArbHistoryView> {
      const { pair, hours, pointsLimit } = parseArbHistoryArgs(keyRaw, hoursRaw, pointsRaw);
      const time = now();
      const from = time - hours * 3_600_000;
      const fees = feesFor(pair, source.settings.global, source.arbConfig.profile === 'l2_band');
      const limits = liveLimits();
      const liveLimitsSlippageBps = limits?.slippageBps ?? source.settings.global.slippageBps;
      const livePerTradeUsd = limits?.perTradeUsd ?? source.arbConfig.clipUsd;
      const refEntryBps = storedOf(pair.key).entryBps;
      // 24 小时成交窗口与样本边界各自推进。即使复用历史点，也用本次读取时刻的平仓快照统计。
      const arbClosed = (store.liveArbClosedForSymbolSince
        ? store.liveArbClosedForSymbolSince(pair.key, Math.max(0, from - 86_400_000))
        : closedArbOf(pair.key))
        .filter(pos => (pos.closedAt ?? pos.updatedAt) <= time);
      const telemetryTrades24h = viewArbTelemetry(pair.key, time, arbClosed).trades;
      // await worker 前先同步固定此刻完整快照与配置边界，避免 await 返回后用过期 pair/arbClosed 覆写 live arbSnapshots（P1 修复）。
      const current = arbSnapshotFor(pair, time);
      const configBounds: ArbConfigBounds = {
        minEntryBps: source.arbConfig.minEntryBps,
        maxEntryBps: source.arbConfig.maxEntryBps,
        minExitBps: source.arbConfig.minExitBps,
        maxExitBps: source.arbConfig.maxExitBps,
        minIocSlippageBps: source.arbConfig.minIocSlippageBps,
        maxIocSlippageBps: source.arbConfig.maxIocSlippageBps,
        clipUsd: source.arbConfig.clipUsd,
        livePerTradeUsd,
        liveSlippageBps: liveLimitsSlippageBps,
        maxPairNotionalUsd: source.arbConfig.maxPairNotionalUsd,
        maxClipsPerPair: source.arbConfig.maxClipsPerPair,
        clipStepBps: source.arbConfig.clipStepBps,
        maxFundingTiltBps: source.arbConfig.maxFundingTiltBps,
        minFloorUsd: minOrderFloorUsd(pair, source.arbConfig),
        openMode: source.arbConfig.openMode,
        profile: source.arbConfig.profile ?? 'standard',
        inventoryMode: source.arbConfig.profile === 'l2_band' ? 'rolling' : (source.arbConfig.inventoryMode ?? 'discrete'),
      };
      const refreshSec = source.arbConfig.refreshSec;
      const openMode = source.arbConfig.openMode;
      const windowHours = Math.min(source.settings.global.windowHours, AUTO_WINDOW_MAX_HOURS);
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

    return { symbolView, symbolViewAsync, arbHistoryViewAsync };
  }

  return {
    views,
    invalidateSamples(changed: ReadonlySet<string>): void {
      for (const sym of changed) historyEpochByPair.set(sym, (historyEpochByPair.get(sym) ?? 0) + 1);
      historyCache.deleteByKeys(changed);
      arbHistoryCache.deleteByKeys(changed);
    },
    clearSamples(): void {
      historyCache.clear();
      arbHistoryCache.clear();
      historyEpochAll++;
    },
    invalidateArbPair(key: string): void {
      historyEpochByPair.set(key, (historyEpochByPair.get(key) ?? 0) + 1);
      arbHistoryCache.deleteByKey(key);
    },
    clearArb(): void {
      arbHistoryCache.clear();
      historyEpochAll++;
    },
  };
}
