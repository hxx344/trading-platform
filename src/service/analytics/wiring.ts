// 策略级归因分析、组合绩效与执行质量接线层（docs/analytics.md）：
// - 集中封装本地各模块只读句柄，使 src/service/main.ts 仅需极简接线（<= 10 行）
// - 遵守四进程隔离：DEX 价差数据仅经 DexForward IPC（noFetch: true）读取，严禁导入 src/varlighter/**
// - 0 阻塞外网请求，不修改任何交易主库表结构；overview() 内对共享本地源与 DEX IPC 做单次请求级去重
import type { DatabaseSync } from 'node:sqlite';
import type { PageCursor } from '../../contracts.ts';
import type { ExecutorModule } from '../../executor-module.ts';
import { markImmutableView } from '../../read-view-server.ts';
import type { DexForward } from '../dex.ts';
import { collectExecutionQuality, type DexExecutionReader, type ExecutionQualityCollectors } from './execution-quality.ts';
import {
  createExternalArbCoordinator,
  type ExternalArbCoordinator,
  type TriggerSyncRequest,
} from './external-arb/sync.ts';
import type { AssetExternalArbSources, ExternalArbDedupKeys, ExternalArbRange, ExternalArbReport } from './external-arb/types.ts';
import { analyticsHttp, type AnalyticsHttpViews } from './http.ts';
import { createLegsReader, type LegsReader, type LegsWindowSnapshot } from './legs-reader.ts';
import {
  collectPnlAttribution,
  type DailyRealized,
  type DexAttributionReader,
  type PnlAttributionCollectors,
} from './pnl-attribution.ts';
import { collectDailyLoss, type DailyLossReport } from './daily-loss.ts';
import { computePortfolioMetrics } from './portfolio-metrics.ts';
import {
  boundedLocalRead,
  errorSummary,
  type AnalyticsOverviewReport,
  type AnalyticsRange,
  type AttributionReport,
  type ExecutionQualityReport,
} from './types.ts';

export interface AnalyticsWiringInput {
  now?: () => number;
  ipcTimeoutMs?: number;
  dataDir?: string;
  externalArbDbPath?: string;
  externalArbFetcher?: typeof fetch;
  externalArbSpacingMs?: number;
  etherscanApiKey?: string;
  getEthPriceUsd?: (() => number | null) | null;
  configHyperliquidAddresses?: readonly string[] | (() => readonly string[]);
  onBinancePermissionDenied?: (rev: string, error: unknown) => void;
  asset?: {
    history(): unknown | Promise<unknown>;
    readExternalArbSources?(): Promise<AssetExternalArbSources>;
  } | null;
  storeDb?: DatabaseSync | null;
  executor?: {
    nativeConfigured(): boolean;
  } | null;
  oilPnl?: {
    analytics?(range: '7d' | '30d' | '90d', since: number | null, at: number): { body: unknown; keys: string[] };
    read(options: { range?: '7d' | '30d' | '90d'; page?: number }): unknown;
  } | null;
  oilEnabled?: boolean;
  hynixEnabled?: boolean;
  goldoilEnabled?: boolean;
  exdivArb?: {
    bitgetKoru?: Pick<import('../../exdiv-arb/bitget-koru/types.ts').BitgetKoruEngine, 'performanceOrders'> | null;
    bitgetKoruDegradedReason?: string | null;
    degradedReason: string | null;
    engine?: {
      stateView(options?: { readonly?: boolean }): unknown;
      dailyRealized?(from: number, until: number): DailyRealized;
    };
  } | null;
  apyx?: {
    views: {
      exec?: {
        stateView(options?: { touch?: boolean }): unknown;
        historyView(options: { before: PageCursor | null; limit: number; mode: 'all' }): unknown;
        dailyRealized?(from: number, until: number): DailyRealized;
      };
      execError?: string | null;
      flashLoop?: {
        stateView(): unknown;
        historyView(options: { before: PageCursor | null; limit: number; mode: 'all' }): unknown;
        dailyRealized?(from: number, until: number): DailyRealized;
      };
      flashLoopError?: string | null;
    };
    automatedArbDedupKeys?(): ExternalArbDedupKeys;
  } | null;
  crossEx?: () => {
    readonlyState(): unknown;
    performanceOrders?: import('../../crossex/service.ts').CrossExService['performanceOrders'];
  } | undefined;
  options?: {
    running(): unknown;
    views: {
      state(): unknown;
      performance(): unknown;
      dailyRealized?(from: number, until: number): DailyRealized;
    };
  } | null;
  mev?: {
    views: {
      state(): unknown;
    };
  } | null;
  fundingbook?: {
    views: {
      state(): unknown;
    };
  } | null;
  dexForward?: DexForward | null;
}

export interface AnalyticsRuntime {
  views: AnalyticsHttpViews;
  module: ExecutorModule;
  externalArb?: ExternalArbCoordinator;
  busy(): string[];
  drainClose(): Promise<void>;
  close(): void;
}

const DEFAULT_READ_TIMEOUT_MS = 1_500;
export const ANALYTICS_VIEW_CACHE_TTL_MS = 2_000;

interface SingleflightCache<T> {
  get(key: string, signal: AbortSignal | undefined, compute: (sharedSignal: AbortSignal) => Promise<T>): Promise<T>;
  clear(): void;
}

function createSingleflightTtlCache<T>(now: () => number, ttlMs: number): SingleflightCache<T> {
  const ready = new Map<string, { value: T; cachedAt: number }>();
  const inflight = new Map<string, {
    promise: Promise<T>;
    controller: AbortController;
    waiters: number;
  }>();

  return {
    clear() {
      ready.clear();
    },
    get(key, signal, compute) {
      if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
      }
      const at = now();
      const hit = ready.get(key);
      if (hit && at >= hit.cachedAt && at - hit.cachedAt < ttlMs) {
        return Promise.resolve(hit.value);
      }
      let entry = inflight.get(key);
      if (!entry) {
        const controller = new AbortController();
        const startedAt = at;
        const promise = compute(controller.signal).then(
          value => {
            inflight.delete(key);
            ready.set(key, { value, cachedAt: startedAt });
            if (ready.size > 32) ready.delete(ready.keys().next().value!);
            return value;
          },
          error => {
            inflight.delete(key);
            throw error;
          },
        );
        entry = { promise, controller, waiters: 0 };
        inflight.set(key, entry);
      }
      const active = entry;
      active.waiters += 1;
      if (!signal) {
        return active.promise;
      }
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          active.waiters = Math.max(0, active.waiters - 1);
          if (active.waiters === 0 && inflight.get(key) === active) {
            inflight.delete(key);
            active.controller.abort(signal.reason);
          }
          reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        active.promise.then(
          val => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          err => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
    },
  };
}

function memoSync<T>(fn: () => T): () => T {
  let computed = false;
  let value: T;
  let err: unknown;
  let hasErr = false;
  return () => {
    if (!computed) {
      computed = true;
      try { value = fn(); } catch (e) { hasErr = true; err = e; }
    }
    if (hasErr) throw err;
    return value;
  };
}

function memoAsync<T>(fn: (signal: AbortSignal) => Promise<T>): (signal: AbortSignal) => Promise<T> {
  let pending: Promise<T> | null = null;
  return signal => {
    if (!pending) pending = fn(signal);
    return pending;
  };
}

function buildDexReaders(dexForward: DexForward, shared = false): {
  attribution: DexAttributionReader;
  execution: DexExecutionReader;
} {
  const getJson = async (
    path: string,
    query: [string, string][],
    signal: AbortSignal,
    reportAt?: number,
  ): Promise<unknown> => {
    const reply = await dexForward.page({ method: 'GET', path, query, noFetch: true, ...(reportAt ? { reportAt } : {}) }, signal);
    return reply.status === 200 ? reply.body : null;
  };

  const baseLive = (signal: AbortSignal) => getJson('live', [], signal);
  const baseMaker = (signal: AbortSignal) => getJson('maker', [], signal);
  const readLive = shared ? memoAsync(baseLive) : baseLive;
  const readMaker = shared ? memoAsync(baseMaker) : baseMaker;
  const readScalpProfit = (hours: number, signal: AbortSignal, asOf: number) =>
    getJson('scalp/profit', [['hours', String(hours)], ['points', '0']], signal, asOf);
  const readScalpTelemetry = (hours: number, signal: AbortSignal, asOf: number) =>
    getJson('scalp/telemetry', [['hours', String(hours)], ['limit', '200']], signal, asOf);

  return {
    attribution: { readLive, readScalpProfit, readMaker },
    execution: { readLive, readScalpTelemetry, readMaker },
  };
}

function buildCollectorPair(
  input: AnalyticsWiringInput,
  fixedNow: () => number,
  dedupe: boolean,
  legsReader: LegsReader | null,
  readExternalArb?: ((range: AnalyticsRange, asOf: number) => ReturnType<ExternalArbCoordinator['readReport']>) | null,
): { attribution: PnlAttributionCollectors; execution: ExecutionQualityCollectors } {
  const dexReaders = input.dexForward ? buildDexReaders(input.dexForward, dedupe) : null;

  // 实例级 legsReader 已按 (data_version, total_changes()) 缓存单份全量解析结果并在内存按 windowStartMs 切片；
  // 请求内再按 windowStartMs 做 Map 记忆化，彻底消除 readLegs(windowStartMs) 与 fullLegs()=readLegs(null) 单槽互踩。
  const legsMemo = dedupe ? new Map<number | null, LegsWindowSnapshot>() : null;
  const readLegs = legsReader
    ? (windowStartMs: number | null): LegsWindowSnapshot => {
      if (legsMemo?.has(windowStartMs)) return legsMemo.get(windowStartMs)!;
      const snap = legsReader.readWindow(windowStartMs);
      legsMemo?.set(windowStartMs, snap);
      return snap;
    }
    : null;

  const crossExState = input.crossEx
    ? (dedupe ? memoSync(() => input.crossEx!()?.readonlyState() ?? null) : () => input.crossEx!()?.readonlyState() ?? null)
    : null;
  const exdivState = input.exdivArb
    ? (dedupe
      ? memoSync(() => input.exdivArb!.engine?.stateView({ readonly: true }) ?? null)
      : () => input.exdivArb!.engine?.stateView({ readonly: true }) ?? null)
    : null;
  const apyxExecState = input.apyx && (input.apyx.views.exec || input.apyx.views.execError)
    ? (dedupe
      ? memoSync(() => input.apyx!.views.exec?.stateView({ touch: false }) ?? null)
      : () => input.apyx!.views.exec?.stateView({ touch: false }) ?? null)
    : null;
  const apyxFlState = input.apyx && (input.apyx.views.flashLoop || input.apyx.views.flashLoopError)
    ? (dedupe
      ? memoSync(() => input.apyx!.views.flashLoop?.stateView() ?? null)
      : () => input.apyx!.views.flashLoop?.stateView() ?? null)
    : null;
  const mevState = input.mev
    ? (dedupe ? memoSync(() => input.mev!.views.state()) : () => input.mev!.views.state())
    : null;

  const attribution: PnlAttributionCollectors = {
    now: fixedNow,
    ipcTimeoutMs: input.ipcTimeoutMs,
    storeDb: input.storeDb ?? null,
    readLegs,
    oilSnapshot: input.oilPnl?.analytics,
    fullLegs: legsReader ? () => readLegs!(null) : undefined,
    oilEnabled: Boolean(input.oilEnabled),
    oilPnl: input.oilPnl ? range => input.oilPnl!.read({ range, page: 0 }) : null,
    hynixEnabled: Boolean(input.hynixEnabled),
    goldoilEnabled: Boolean(input.goldoilEnabled),
    nativeEnabled: () => Boolean(input.executor?.nativeConfigured()),
    crossExState,
    crossOrders: () => input.crossEx?.()?.performanceOrders?.(),
    bitgetOrders: input.exdivArb?.bitgetKoru?.performanceOrders,
    bitgetUnavailable: !!input.exdivArb?.bitgetKoruDegradedReason,
    exdivArb: input.exdivArb && exdivState ? {
      degradedReason: () => input.exdivArb!.degradedReason,
      state: exdivState,
      dailyRealized: input.exdivArb.engine?.dailyRealized
        ? (from, until) => input.exdivArb!.engine!.dailyRealized!(from, until) : undefined,
    } : null,
    apyxExec: input.apyx && apyxExecState ? {
      state: apyxExecState,
      history: q => input.apyx!.views.exec?.historyView(q) ?? { items: [], nextCursor: null },
      dailyRealized: input.apyx.views.exec?.dailyRealized
        ? (from, until) => input.apyx!.views.exec!.dailyRealized!(from, until) : undefined,
      error: () => input.apyx!.views.execError ?? null,
    } : null,
    apyxFlashLoop: input.apyx && apyxFlState ? {
      state: apyxFlState,
      history: q => input.apyx!.views.flashLoop?.historyView(q) ?? { items: [], txs: [], nextCursor: null },
      dailyRealized: input.apyx.views.flashLoop?.dailyRealized
        ? (from, until) => input.apyx!.views.flashLoop!.dailyRealized!(from, until) : undefined,
      error: () => input.apyx!.views.flashLoopError ?? null,
    } : null,
    options: input.options ? {
      running: () => Boolean(input.options!.running()),
      performance: () => input.options!.views.performance(),
      dailyRealized: input.options.views.dailyRealized
        ? (from, until) => input.options!.views.dailyRealized!(from, until) : undefined,
    } : null,
    fundingbookState: input.fundingbook ? () => input.fundingbook!.views.state() : null,
    mevState,
    dex: dexReaders?.attribution ?? null,
    externalArb: readExternalArb
      ? async (range, asOf) => {
        const res = await readExternalArb(range, asOf);
        return { antRow: res.antRow, apyxOnchainRow: res.apyxOnchainRow };
      }
      : null,
  };

  const execution: ExecutionQualityCollectors = {
    now: fixedNow,
    ipcTimeoutMs: input.ipcTimeoutMs,
    storeDb: input.storeDb ?? null,
    readLegs,
    oilEnabled: Boolean(input.oilEnabled),
    hynixEnabled: Boolean(input.hynixEnabled),
    goldoilEnabled: Boolean(input.goldoilEnabled),
    nativeEnabled: () => Boolean(input.executor?.nativeConfigured()),
    crossExState,
    exdivArb: input.exdivArb && exdivState ? {
      degradedReason: () => input.exdivArb!.degradedReason,
      state: exdivState,
    } : null,
    apyxExec: input.apyx && apyxExecState ? {
      state: apyxExecState,
      error: () => input.apyx!.views.execError ?? null,
    } : null,
    apyxFlashLoop: input.apyx && apyxFlState ? {
      state: apyxFlState,
      error: () => input.apyx!.views.flashLoopError ?? null,
    } : null,
    options: input.options ? {
      running: () => Boolean(input.options!.running()),
      state: () => input.options!.views.state(),
    } : null,
    mevState,
    dex: dexReaders?.execution ?? null,
  };

  return { attribution, execution };
}

/** 平台熔断用的当日净额读取，与绩效页面的启停无关。 */
export function createDailyLossReader(input: AnalyticsWiringInput) {
  const { attribution } = buildCollectorPair(input, input.now ?? Date.now, false, null);
  return (dayStartMs: number, now: number, signal: AbortSignal): Promise<DailyLossReport> =>
    collectDailyLoss(attribution, dayStartMs, now, signal);
}

export function openAnalytics(input: AnalyticsWiringInput): AnalyticsRuntime {
  let closed = false;
  const now = input.now ?? Date.now;
  const timeoutMs = input.ipcTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const externalArb: ExternalArbCoordinator | undefined = (input.dataDir || input.externalArbDbPath)
    ? createExternalArbCoordinator({
      dataDir: input.dataDir,
      dbPath: input.externalArbDbPath,
      now,
      fetcher: input.externalArbFetcher,
      spacingMs: input.externalArbSpacingMs,
      etherscanApiKey: input.etherscanApiKey,
      readAssetSources: input.asset?.readExternalArbSources
        ? () => input.asset!.readExternalArbSources!()
        : null,
      readAutomatedDedupKeys: input.apyx?.automatedArbDedupKeys
        ? () => input.apyx!.automatedArbDedupKeys!()
        : null,
      getEthPriceUsd: input.getEthPriceUsd ?? null,
      configHyperliquidAddresses: input.configHyperliquidAddresses,
      onBinancePermissionDenied: input.onBinancePermissionDenied,
    })
    : undefined;

  const legsReader = input.storeDb ? createLegsReader(input.storeDb) : null;
  const overviewCache = createSingleflightTtlCache<AnalyticsOverviewReport>(now, ANALYTICS_VIEW_CACHE_TTL_MS);
  const attributionCache = createSingleflightTtlCache<AttributionReport>(now, ANALYTICS_VIEW_CACHE_TTL_MS);
  const executionCache = createSingleflightTtlCache<ExecutionQualityReport>(now, ANALYTICS_VIEW_CACHE_TTL_MS);
  const externalArbCache = createSingleflightTtlCache<ExternalArbReport>(now, ANALYTICS_VIEW_CACHE_TTL_MS);

  let mutationEpoch = 0;
  const invalidateViews = () => {
    mutationEpoch += 1;
    overviewCache.clear();
    attributionCache.clear();
    executionCache.clear();
    externalArbCache.clear();
  };

  if (externalArb) {
    const origTrigger = externalArb.triggerSync.bind(externalArb);
    externalArb.triggerSync = async req => {
      const res = await origTrigger(req);
      invalidateViews();
      return res;
    };
    const origAdd = externalArb.addWatchWallet.bind(externalArb);
    externalArb.addWatchWallet = body => {
      const res = origAdd(body);
      invalidateViews();
      return res;
    };
    const origUpdate = externalArb.updateWatchWallet.bind(externalArb);
    externalArb.updateWatchWallet = body => {
      const res = origUpdate(body);
      invalidateViews();
      return res;
    };
    const origDelete = externalArb.deleteWatchWallet.bind(externalArb);
    externalArb.deleteWatchWallet = async body => {
      const res = await origDelete(body);
      invalidateViews();
      return res;
    };
  }

  const cacheKeyFor = (range: string, includeExtState: boolean): string => {
    const dbFp = legsReader ? legsReader.fingerprint() : 'nodb';
    const extFp = includeExtState && externalArb ? `${externalArb.isRunning() ? 1 : 0}:${mutationEpoch}` : 'noext';
    return `${range}|${dbFp}|${extFp}`;
  };

  const standaloneReadExt = externalArb ? (range: AnalyticsRange, asOf: number) => externalArb.readReport(range, asOf) : null;
  const standalone = buildCollectorPair(input, now, false, legsReader, standaloneReadExt);

  const computeOverview = async (range: AnalyticsRange, signal: AbortSignal): Promise<AnalyticsOverviewReport> => {
    const generatedAt = now();
    const fixedNow = () => generatedAt;
    const extSlot: { pending: ReturnType<ExternalArbCoordinator['readReport']> | null } = { pending: null };
    const sharedReadExt = externalArb
      ? (r: AnalyticsRange) => {
        if (!extSlot.pending) extSlot.pending = externalArb.readReport(r, generatedAt);
        return extSlot.pending;
      }
      : null;
    // 单次 overview 请求内共享本地 SQLite / 内存视图与 DEX live/maker IPC 读取（避免归因与执行质量重复读取两次）
    const shared = buildCollectorPair(input, fixedNow, true, legsReader, sharedReadExt);

    const readAssetHistory = async (): Promise<{ raw: unknown; error: string | null }> => {
      if (!input.asset || closed) return { raw: null, error: null };
      try {
        const raw = await boundedLocalRead(
          () => Promise.resolve(input.asset!.history()),
          timeoutMs,
          signal,
        );
        return { raw, error: null };
      } catch (error) {
        return { raw: null, error: errorSummary(error) };
      }
    };

    const [attribution, execution, assetHistory] = await Promise.all([
      collectPnlAttribution(shared.attribution, range, signal),
      collectExecutionQuality(shared.execution, range, signal),
      readAssetHistory(),
    ]);

    const extSnap = extSlot.pending ? await extSlot.pending.catch(() => null) : null;

    const portfolio = computePortfolioMetrics({
      history: assetHistory.raw,
      historyError: assetHistory.error,
      strategyRealizedNetPnlUsd: attribution.totals.netPnlUsd,
      strategyRealizedPartial: attribution.totals.partial,
      range,
      nowMs: generatedAt,
    });

    const missingSources = [
      ...new Set([
        ...portfolio.dataQuality.missingSources,
        ...attribution.dataQuality.missingSources,
        ...execution.dataQuality.missingSources,
      ]),
    ];
    const notes = [
      ...new Set([
        ...portfolio.dataQuality.notes,
        ...attribution.dataQuality.notes,
        ...execution.dataQuality.notes,
      ]),
    ];

    return markImmutableView({
      generatedAt,
      range,
      windowStartMs: portfolio.windowStartMs ?? attribution.windowStartMs,
      windowEndMs: generatedAt,
      portfolio,
      attribution,
      execution,
      ...(extSnap ? { externalArbSummary: extSnap.badge } : {}),
      dataQuality: {
        partial: portfolio.dataQuality.partial || attribution.dataQuality.partial || execution.dataQuality.partial,
        missingSources,
        notes,
      },
    });
  };

  const views: AnalyticsHttpViews = {
    attribution: (range, signal) => attributionCache.get(
      cacheKeyFor(range, true),
      signal,
      async sharedSignal => markImmutableView(await collectPnlAttribution(standalone.attribution, range, sharedSignal)),
    ),
    execution: (range, signal) => executionCache.get(
      cacheKeyFor(range, false),
      signal,
      async sharedSignal => markImmutableView(await collectExecutionQuality(standalone.execution, range, sharedSignal)),
    ),
    // external-arb 含观察钱包列表，仅做服务端 2,000 ms singleflight 缓存，严禁调用 markImmutableView（遵守 read-view.ts 红线）
    externalArb: externalArb
      ? (range: ExternalArbRange, signal: AbortSignal) => externalArbCache.get(
        cacheKeyFor(range, true),
        signal,
        async sharedSignal => {
          const res = await boundedLocalRead(() => externalArb.readReport(range), timeoutMs, sharedSignal);
          return res.report;
        },
      )
      : undefined,
    triggerExternalArbSync: externalArb
      ? async body => externalArb.triggerSync(body as TriggerSyncRequest)
      : undefined,
    addExternalArbWatchWallet: externalArb
      ? async body => externalArb.addWatchWallet(body)
      : undefined,
    updateExternalArbWatchWallet: externalArb
      ? async body => externalArb.updateWatchWallet(body)
      : undefined,
    deleteExternalArbWatchWallet: externalArb
      ? async body => externalArb.deleteWatchWallet(body)
      : undefined,
    overview(range: AnalyticsRange, signal: AbortSignal): Promise<AnalyticsOverviewReport> {
      return overviewCache.get(
        cacheKeyFor(range, true),
        signal,
        sharedSignal => computeOverview(range, sharedSignal),
      );
    },
  };

  return {
    views,
    module: {
      http: analyticsHttp(views),
      run: context => externalArb?.run(context) ?? [],
      beginStop: () => externalArb?.beginStop(),
    },
    externalArb,
    busy: () => (externalArb?.isRunning() ? ['外部与链上套利同步任务正在运行，请等待同步完成后再停用绩效归因模块'] : []),
    async drainClose() {
      closed = true;
      invalidateViews();
      if (externalArb) await externalArb.drainClose();
    },
    close() {
      closed = true;
      invalidateViews();
      externalArb?.close();
    },
  };
}
