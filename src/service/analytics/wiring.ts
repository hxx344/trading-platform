// 策略级归因分析、组合绩效与执行质量接线层（docs/analytics.md）：
// - 集中封装本地各模块只读句柄，使 src/service/main.ts 仅需极简接线（<= 10 行）
// - 遵守四进程隔离：DEX 价差数据仅经 DexForward IPC（noFetch: true）读取，严禁导入 src/varlighter/**
// - 0 阻塞外网请求，不修改任何交易主库表结构
import type { DatabaseSync } from 'node:sqlite';
import type { PageCursor } from '../../contracts.ts';
import type { ExecutorModule } from '../../executor-module.ts';
import type { DexForward } from '../dex.ts';
import { collectExecutionQuality, type DexExecutionReader, type ExecutionQualityCollectors } from './execution-quality.ts';
import { analyticsHttp, type AnalyticsHttpViews } from './http.ts';
import {
  collectPnlAttribution,
  type DexAttributionReader,
  type PnlAttributionCollectors,
} from './pnl-attribution.ts';
import { computePortfolioMetrics } from './portfolio-metrics.ts';
import {
  errorSummary,
  type AnalyticsOverviewReport,
  type AnalyticsRange,
} from './types.ts';

export interface AnalyticsWiringInput {
  now?: () => number;
  ipcTimeoutMs?: number;
  asset?: {
    history(): unknown;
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

function buildDexReaders(dexForward: DexForward): {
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

  const readLive = (signal: AbortSignal) => getJson('live', [], signal);
  const readMaker = (signal: AbortSignal) => getJson('maker', [], signal);
  const readScalpProfit = (hours: number, signal: AbortSignal) =>
    getJson('scalp/profit', [['hours', String(hours)], ['points', '0']], signal);
  const readScalpTelemetry = (hours: number, signal: AbortSignal) =>
    getJson('scalp/telemetry', [['hours', String(hours)], ['limit', '200']], signal);

  return {
    attribution: { readLive, readScalpProfit, readMaker },
    execution: { readLive, readScalpTelemetry, readMaker },
  };
}

export function openAnalytics(input: AnalyticsWiringInput): AnalyticsRuntime {
  let closed = false;
  const now = input.now ?? Date.now;
  const dexReaders = input.dexForward ? buildDexReaders(input.dexForward) : null;

  const attributionCollectors: PnlAttributionCollectors = {
    now,
    ipcTimeoutMs: input.ipcTimeoutMs,
    storeDb: input.storeDb ?? null,
    oilEnabled: Boolean(input.oilEnabled),
    oilPnl: input.oilPnl ? range => input.oilPnl!.read({ range, page: 0 }) : null,
    hynixEnabled: Boolean(input.hynixEnabled),
    goldoilEnabled: Boolean(input.goldoilEnabled),
    nativeEnabled: () => Boolean(input.executor?.nativeConfigured()),
    crossExState: input.crossEx ? () => input.crossEx!()?.readonlyState() ?? null : null,
    cexWick: input.cexWick ? {
      state: () => input.cexWick!.views.state(),
      history: q => input.cexWick!.views.history(q),
    } : null,
    exdivArb: input.exdivArb ? {
      degradedReason: () => input.exdivArb!.degradedReason,
      state: () => input.exdivArb!.engine?.stateView({ readonly: true }) ?? null,
    } : null,
    apyxExec: input.apyx && (input.apyx.views.exec || input.apyx.views.execError) ? {
      state: () => input.apyx!.views.exec?.stateView({ touch: false }) ?? null,
      history: q => input.apyx!.views.exec?.historyView(q) ?? { items: [], next: null },
      error: () => input.apyx!.views.execError ?? null,
    } : null,
    apyxFlashLoop: input.apyx && (input.apyx.views.flashLoop || input.apyx.views.flashLoopError) ? {
      state: () => input.apyx!.views.flashLoop?.stateView() ?? null,
      history: q => input.apyx!.views.flashLoop?.historyView(q) ?? { items: [], next: null },
      error: () => input.apyx!.views.flashLoopError ?? null,
    } : null,
    options: input.options ? {
      running: () => Boolean(input.options!.running()),
      performance: () => input.options!.views.performance(),
    } : null,
    fundingbookState: input.fundingbook ? () => input.fundingbook!.views.state() : null,
    mevState: input.mev ? () => input.mev!.views.state() : null,
    dex: dexReaders?.attribution ?? null,
  };

  const executionCollectors: ExecutionQualityCollectors = {
    now,
    ipcTimeoutMs: input.ipcTimeoutMs,
    storeDb: input.storeDb ?? null,
    oilEnabled: Boolean(input.oilEnabled),
    hynixEnabled: Boolean(input.hynixEnabled),
    goldoilEnabled: Boolean(input.goldoilEnabled),
    nativeEnabled: () => Boolean(input.executor?.nativeConfigured()),
    crossExState: input.crossEx ? () => input.crossEx!()?.readonlyState() ?? null : null,
    cexWick: input.cexWick ? {
      state: () => input.cexWick!.views.state(),
      telemetry: (hours, mode) => input.cexWick!.views.telemetry(hours, mode),
      history: q => input.cexWick!.views.history(q),
    } : null,
    exdivArb: input.exdivArb ? {
      degradedReason: () => input.exdivArb!.degradedReason,
      state: () => input.exdivArb!.engine?.stateView({ readonly: true }) ?? null,
    } : null,
    apyxExec: input.apyx && (input.apyx.views.exec || input.apyx.views.execError) ? {
      state: () => input.apyx!.views.exec?.stateView({ touch: false }) ?? null,
      error: () => input.apyx!.views.execError ?? null,
    } : null,
    apyxFlashLoop: input.apyx && (input.apyx.views.flashLoop || input.apyx.views.flashLoopError) ? {
      state: () => input.apyx!.views.flashLoop?.stateView() ?? null,
      error: () => input.apyx!.views.flashLoopError ?? null,
    } : null,
    options: input.options ? {
      running: () => Boolean(input.options!.running()),
      state: () => input.options!.views.state(),
    } : null,
    mevState: input.mev ? () => input.mev!.views.state() : null,
    dex: dexReaders?.execution ?? null,
  };

  const views: AnalyticsHttpViews = {
    attribution: (range, signal) => collectPnlAttribution(attributionCollectors, range, signal),
    execution: (range, signal) => collectExecutionQuality(executionCollectors, range, signal),
    async overview(range: AnalyticsRange, signal: AbortSignal): Promise<AnalyticsOverviewReport> {
      const generatedAt = now();
      const [attribution, execution] = await Promise.all([
        collectPnlAttribution(attributionCollectors, range, signal),
        collectExecutionQuality(executionCollectors, range, signal),
      ]);

      let historyRaw: unknown = null;
      let historyError: string | null = null;
      if (input.asset && !closed) {
        try {
          historyRaw = input.asset.history();
        } catch (error) {
          historyError = errorSummary(error);
        }
      }

      const portfolio = computePortfolioMetrics({
        history: historyRaw,
        historyError,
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
