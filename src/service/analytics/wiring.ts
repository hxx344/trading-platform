// 策略级归因分析、组合绩效与执行质量接线层（docs/analytics.md）：
// - 集中封装本地各模块只读句柄，使 src/service/main.ts 仅需极简接线（<= 10 行）
// - 遵守四进程隔离：DEX 价差数据仅经 DexForward IPC（noFetch: true）读取，严禁导入 src/varlighter/**
// - 0 阻塞外网请求，不修改任何交易主库表结构；overview() 内对共享本地源与 DEX IPC 做单次请求级去重
import type { DatabaseSync } from 'node:sqlite';
import type { PageCursor } from '../../contracts.ts';
import type { ExecutorModule } from '../../executor-module.ts';
import type { DexForward } from '../dex.ts';
import { collectExecutionQuality, type DexExecutionReader, type ExecutionQualityCollectors } from './execution-quality.ts';
import { analyticsHttp, type AnalyticsHttpViews } from './http.ts';
import { readLegsWindow, type LegsWindowSnapshot } from './legs-reader.ts';
import {
  collectPnlAttribution,
  type DexAttributionReader,
  type PnlAttributionCollectors,
} from './pnl-attribution.ts';
import { computePortfolioMetrics } from './portfolio-metrics.ts';
import {
  boundedLocalRead,
  errorSummary,
  type AnalyticsOverviewReport,
  type AnalyticsRange,
} from './types.ts';

export interface AnalyticsWiringInput {
  now?: () => number;
  ipcTimeoutMs?: number;
  asset?: {
    history(): unknown | Promise<unknown>;
  } | null;
  storeDb?: DatabaseSync | null;
  executor?: {
    nativeConfigured(): boolean;
  } | null;
  oilPnl?: {
    read(options: { range?: '7d' | '30d' | '90d'; page?: number }): unknown;
  } | null;
  oilEnabled?: boolean;
  hynixEnabled?: boolean;
  goldoilEnabled?: boolean;
  cexWick?: {
    views: {
      state(): unknown;
      history(options: { before?: PageCursor | null; limit: number; mode?: 'all'; venue?: 'all' }): unknown;
      telemetry(hours: number, mode?: 'all'): unknown;
    };
  } | null;
  exdivArb?: {
    degradedReason: string | null;
    engine?: {
      stateView(options?: { readonly?: boolean }): unknown;
    };
  } | null;
  apyx?: {
    views: {
      exec?: {
        stateView(options?: { touch?: boolean }): unknown;
        historyView(options: { before: PageCursor | null; limit: number; mode: 'all' }): unknown;
      };
      execError?: string | null;
      flashLoop?: {
        stateView(): unknown;
        historyView(options: { before: PageCursor | null; limit: number; mode: 'all' }): unknown;
      };
      flashLoopError?: string | null;
    };
  } | null;
  crossEx?: () => {
    readonlyState(): unknown;
  } | undefined;
  options?: {
    running(): unknown;
    views: {
      state(): unknown;
      performance(): unknown;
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
  close(): void;
}

const DEFAULT_READ_TIMEOUT_MS = 1_500;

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
  ): Promise<unknown> => {
    const reply = await dexForward.page({ method: 'GET', path, query, noFetch: true }, signal);
    return reply.status === 200 ? reply.body : null;
  };

  const baseLive = (signal: AbortSignal) => getJson('live', [], signal);
  const baseMaker = (signal: AbortSignal) => getJson('maker', [], signal);
  const readLive = shared ? memoAsync(baseLive) : baseLive;
  const readMaker = shared ? memoAsync(baseMaker) : baseMaker;
  const readScalpProfit = (hours: number, signal: AbortSignal) =>
    getJson('scalp/profit', [['hours', String(hours)], ['points', '0']], signal);
  const readScalpTelemetry = (hours: number, signal: AbortSignal) =>
    getJson('scalp/telemetry', [['hours', String(hours)], ['limit', '200']], signal);

  return {
    attribution: { readLive, readScalpProfit, readMaker },
    execution: { readLive, readScalpTelemetry, readMaker },
  };
}

function buildCollectorPair(
  input: AnalyticsWiringInput,
  fixedNow: () => number,
  dedupe: boolean,
): { attribution: PnlAttributionCollectors; execution: ExecutionQualityCollectors } {
  const dexReaders = input.dexForward ? buildDexReaders(input.dexForward, dedupe) : null;

  let legsCache: { key: number | null; snap: LegsWindowSnapshot } | null = null;
  const readLegs = input.storeDb
    ? (windowStartMs: number | null): LegsWindowSnapshot => {
      if (dedupe && legsCache && legsCache.key === windowStartMs) return legsCache.snap;
      const snap = readLegsWindow(input.storeDb!, windowStartMs);
      if (dedupe) legsCache = { key: windowStartMs, snap };
      return snap;
    }
    : null;

  const crossExState = input.crossEx
    ? (dedupe ? memoSync(() => input.crossEx!()?.readonlyState() ?? null) : () => input.crossEx!()?.readonlyState() ?? null)
    : null;
  const cexWickState = input.cexWick
    ? (dedupe ? memoSync(() => input.cexWick!.views.state()) : () => input.cexWick!.views.state())
    : null;
  let cexWickFirstPage: Promise<unknown> | null = null;
  const cexWickHistory = input.cexWick
    ? (q: { before?: PageCursor | null; limit: number; mode?: 'all'; venue?: 'all' }) => {
      if (dedupe && !q.before && q.limit === 100 && q.mode === 'all' && q.venue === 'all') {
        if (!cexWickFirstPage) cexWickFirstPage = Promise.resolve().then(() => input.cexWick!.views.history(q));
        return cexWickFirstPage;
      }
      return input.cexWick!.views.history(q);
    }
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
    oilEnabled: Boolean(input.oilEnabled),
    oilPnl: input.oilPnl ? range => input.oilPnl!.read({ range, page: 0 }) : null,
    hynixEnabled: Boolean(input.hynixEnabled),
    goldoilEnabled: Boolean(input.goldoilEnabled),
    nativeEnabled: () => Boolean(input.executor?.nativeConfigured()),
    crossExState,
    cexWick: input.cexWick && cexWickState && cexWickHistory ? {
      state: cexWickState,
      history: cexWickHistory,
    } : null,
    exdivArb: input.exdivArb && exdivState ? {
      degradedReason: () => input.exdivArb!.degradedReason,
      state: exdivState,
    } : null,
    apyxExec: input.apyx && apyxExecState ? {
      state: apyxExecState,
      history: q => input.apyx!.views.exec?.historyView(q) ?? { items: [], nextCursor: null },
      error: () => input.apyx!.views.execError ?? null,
    } : null,
    apyxFlashLoop: input.apyx && apyxFlState ? {
      state: apyxFlState,
      history: q => input.apyx!.views.flashLoop?.historyView(q) ?? { items: [], txs: [], nextCursor: null },
      error: () => input.apyx!.views.flashLoopError ?? null,
    } : null,
    options: input.options ? {
      running: () => Boolean(input.options!.running()),
      performance: () => input.options!.views.performance(),
    } : null,
    fundingbookState: input.fundingbook ? () => input.fundingbook!.views.state() : null,
    mevState,
    dex: dexReaders?.attribution ?? null,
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
    cexWick: input.cexWick && cexWickState && cexWickHistory ? {
      state: cexWickState,
      telemetry: (hours, mode) => input.cexWick!.views.telemetry(hours, mode),
      history: cexWickHistory,
    } : null,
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

export function openAnalytics(input: AnalyticsWiringInput): AnalyticsRuntime {
  let closed = false;
  const now = input.now ?? Date.now;
  const timeoutMs = input.ipcTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const standalone = buildCollectorPair(input, now, false);

  const views: AnalyticsHttpViews = {
    attribution: (range, signal) => collectPnlAttribution(standalone.attribution, range, signal),
    execution: (range, signal) => collectExecutionQuality(standalone.execution, range, signal),
    async overview(range: AnalyticsRange, signal: AbortSignal): Promise<AnalyticsOverviewReport> {
      const generatedAt = now();
      const fixedNow = () => generatedAt;
      // 单次 overview 请求内共享本地 SQLite / 内存视图与 DEX live/maker IPC 读取（避免归因与执行质量重复读取两次）
      const shared = buildCollectorPair(input, fixedNow, true);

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

      return {
        generatedAt,
        range,
        windowStartMs: portfolio.windowStartMs ?? attribution.windowStartMs,
        windowEndMs: generatedAt,
        portfolio,
        attribution,
        execution,
        dataQuality: {
          partial: portfolio.dataQuality.partial || attribution.dataQuality.partial || execution.dataQuality.partial,
          missingSources,
          notes,
        },
      };
    },
  };

  return {
    views,
    module: { http: analyticsHttp(views) },
    close() {
      closed = true;
    },
  };
}
