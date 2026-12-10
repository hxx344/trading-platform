// Stand-in for WickEngine behind the cex-wick worker protocol (test/cex-wick-thread.test.ts + worker fixture).
import { ContractError } from '../../src/contracts.ts';
import type { WickStateView } from '../../src/cex-wick/engine.ts';
import type { CatchVenueId, VenueSymbolKey } from '../../src/cex-wick/types.ts';
import type { WickWorkerBuild, WickWorkerHooks, WorkerEngine } from '../../src/cex-wick/worker-main.ts';

export interface FakeEngineOptions {
  mode?: 'live' | 'shadow';
  observeOnly?: boolean;
  quoteSymbols?: Partial<Record<CatchVenueId, string[]>>;
  ledgerSymbols?: Partial<Record<CatchVenueId, string[]>>;
  initialize?: (signal: AbortSignal) => Promise<void>;
  hangDrain?: boolean;
  crashOnUniverse?: boolean;
  forcedClaims?: VenueSymbolKey[];
  failRunLoop?: Promise<void>;
}

export interface FakeEngineHandle {
  engine: WorkerEngine;
  calls: string[];
  drains(): number;
  status(): string;
  releaseDrain(): void;
  hooks: WickWorkerHooks | null;
}

export function fakeEngine(options: FakeEngineOptions = {}): FakeEngineHandle {
  let status = 'stopped';
  let stopping = false;
  let drains = 0;
  let releaseDrain = () => undefined as void;
  const calls: string[] = [];
  const mode = options.mode ?? 'shadow';
  const gateSyms = options.quoteSymbols?.gate ?? [];
  const bitgetSyms = options.quoteSymbols?.bitget ?? [];
  const state = (): WickStateView => ({
    observeOnly: Boolean(options.observeOnly),
    status,
    mode,
    sessionId: 'cw-s-1',
    configRevision: 1,
    activeQuotes: [
      ...gateSyms.map(symbol => ({ venue: 'gate' as const, symbol, side: 'buy', tier: 1, clientOrderId: null, price: null })),
      ...bitgetSyms.map(symbol => ({ venue: 'bitget' as const, symbol, side: 'buy', tier: 1, clientOrderId: null, price: null })),
    ],
    positions: [],
    updatedAt: Date.now(),
  }) as unknown as WickStateView;
  const engine = {
    initialize: options.initialize ?? (async () => undefined),
    async runLoop(ctx: { stopped(): boolean; pause(ms: number): Promise<void> }) {
      let failed = false;
      void options.failRunLoop?.then(() => { failed = true; });
      while (!ctx.stopped() && !stopping && !failed) await ctx.pause(20);
      if (failed) throw new Error('fixture run failure');
    },
    beginStop() { stopping = true; status = 'draining'; },
    drain() {
      drains++;
      stopping = true;
      status = 'stopped';
      return options.hangDrain ? new Promise<void>(resolve => { releaseDrain = resolve; }) : Promise.resolve();
    },
    stateView: state,
    busy: () => (status === 'stopped' ? [] : ['CEX 接针正在运行']),
    busySymbols: () => ({
      binance: new Set([...gateSyms, ...bitgetSyms]),
      gate: new Set(gateSyms),
      bitget: new Set(bitgetSyms),
    }),
    isHalted: () => false,
    deactivationBlockers: () => (stopping ? ['CEX 接针正在停止'] : status === 'stopped' ? [] : ['CEX 接针正在运行']),
    tryBeginDeactivate() {
      if (stopping || status !== 'stopped') return false;
      stopping = true;
      return true;
    },
    universeView() {
      calls.push('universe');
      if (options.crashOnUniverse) setTimeout(() => { throw new Error('fixture crash'); }, 0);
      return { active: [], activeQuotes: [], at: 1 };
    },
    historyView(opts: unknown) { calls.push('history'); return { items: [], opts }; },
    telemetryView: () => ({}),
    recordingSummaryView: () => ({}),
    recordingSessionsView: () => [],
    recordingExportView: () => ({}),
    positionOrdersView: () => ({ items: [] }),
    async saveConfig() { throw new ContractError(409, 'revision_conflict', '配置版本已变化，请刷新后重试'); },
    async start(input: { requestId: string; mode: string }, sessionId: string) {
      calls.push(`start:${input.requestId}:${sessionId}`);
      if (options.observeOnly && input.mode === 'live') {
        throw new ContractError(409, 'live_credentials_required', '当前为免 API 观察模式，不可启动实盘');
      }
      status = input.mode === 'live' ? 'running' : 'shadow';
      return state();
    },
    async pause() { status = 'paused'; return state(); },
    async stop() { status = 'stopped'; return state(); },
    async emergencyCancel() { status = 'halted'; return state(); },
    async forceUnwindPosition() { throw new Error('未实现'); },
    async dismissPosition() { throw new Error('未实现'); },
    adoptForcedClaims: () => [...(options.forcedClaims ?? [])],
  };
  return {
    engine: engine as unknown as WorkerEngine,
    calls,
    drains: () => drains,
    status: () => status,
    releaseDrain: () => releaseDrain(),
    hooks: null,
  };
}

export function fakeBuild(options: FakeEngineOptions = {}, onBuilt?: (handle: FakeEngineHandle) => void): WickWorkerBuild {
  return (data, hooks) => {
    const handle = fakeEngine({ ...options, observeOnly: options.observeOnly ?? Boolean(data.observeOnly) });
    handle.hooks = hooks;
    onBuilt?.(handle);
    const g = options.ledgerSymbols?.gate ?? [];
    const b = options.ledgerSymbols?.bitget ?? [];
    return {
      engine: handle.engine,
      background: [],
      ledgerOrderSymbols: () => ({
        all: [...new Set([...g, ...b])].sort(),
        byVenue: { gate: [...g].sort(), bitget: [...b].sort() },
      }),
    };
  };
}
