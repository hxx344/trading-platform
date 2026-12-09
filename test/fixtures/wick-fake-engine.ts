// A stand-in for WickEngine behind the worker protocol (test/aster-wick-thread.test.ts and its worker fixture).
import { ContractError } from '../../src/contracts.ts';
import type { WickStateView } from '../../src/aster-wick/engine.ts';
import type { WorkerEngine, WickWorkerBuild, WickWorkerHooks } from '../../src/aster-wick/worker-main.ts';

export interface FakeEngineOptions {
  mode?: 'live' | 'shadow';
  quoteSymbols?: string[];
  ledgerSymbols?: string[];
  initialize?: (signal: AbortSignal) => Promise<void>;
  /** Never resolves: the worker cannot finish its drain. */
  hangDrain?: boolean;
  /** Throws from a timer on the next universe read (an uncaught error on the worker's loop). */
  crashOnUniverse?: boolean;
  /** What adoptForcedClaims reports at ready (oil identity). */
  forcedClaims?: string[];
  /** The run loop throws once this settles: the worker reports `failed` and exits 3 (a controlled exit). */
  failRunLoop?: Promise<void>;
}

export interface FakeEngineHandle {
  engine: WorkerEngine;
  calls: string[];
  drains(): number;
  status(): string;
  /** Lets a `hangDrain` drain finish (an in-thread stand-in cannot be terminated like a real worker). */
  releaseDrain(): void;
  /** The worker hooks the build received (fakeBuild only). */
  hooks: WickWorkerHooks | null;
  /** Cooldowns the main thread copied to this worker's budget. */
  cooldowns: { until: number; reason: string }[];
}

export function fakeEngine(options: FakeEngineOptions = {}): FakeEngineHandle {
  let status = 'stopped';
  let stopping = false;
  let drains = 0;
  let releaseDrain = () => undefined as void;
  const calls: string[] = [];
  const mode = options.mode ?? 'shadow';
  const state = (): WickStateView => ({
    status, mode, sessionId: 'wk-s-1', configRevision: 1, busyReasons: status === 'stopped' ? [] : ['运行中'],
    activeQuotes: (options.quoteSymbols ?? []).map(symbol => ({ symbol, side: 'buy', tier: 1, clientOrderId: null, price: null })),
    positions: [], updatedAt: Date.now(),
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
    busy: () => (status === 'stopped' ? [] : ['Aster 接针正在影子模式运行']),
    busySymbols: () => new Set(options.quoteSymbols ?? []),
    isHalted: () => false,
    deactivationBlockers: () => (stopping ? ['Aster 接针正在停止'] : status === 'stopped' ? [] : ['Aster 接针正在影子模式运行']),
    tryBeginDeactivate() {
      if (stopping || status !== 'stopped') return { ok: false as const, reasons: ['Aster 接针正在影子模式运行'] };
      stopping = true;
      return { ok: true as const };
    },
    universeView() {
      calls.push('universe');
      if (options.crashOnUniverse) setTimeout(() => { throw new Error('fixture crash'); }, 0);
      return { active: [], activeQuotes: [], at: 1 };
    },
    historyView(opts: unknown) { calls.push('history'); return { items: [], opts }; },
    telemetryView: () => ({}), recordingSummaryView: () => ({}), recordingSessionsView: () => [], recordingExportView: () => ({}),
    positionOrdersView: () => ({ items: [] }),
    async saveConfig() { throw new ContractError(409, 'revision_conflict', '配置版本已变化，请刷新后重试'); },
    async start(input: { requestId: string; mode: string }, sessionId: string) {
      calls.push(`start:${input.requestId}:${sessionId}`);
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
    engine: engine as unknown as WorkerEngine, calls, drains: () => drains, status: () => status, releaseDrain: () => releaseDrain(),
    hooks: null, cooldowns: [],
  };
}

export function fakeBuild(options: FakeEngineOptions = {}, onBuilt?: (handle: FakeEngineHandle) => void): WickWorkerBuild {
  return (_data, hooks) => {
    const handle = fakeEngine(options);
    handle.hooks = hooks;
    onBuilt?.(handle);
    return {
      engine: handle.engine, ledgerOrderSymbols: () => options.ledgerSymbols ?? [], background: [],
      applyCooldown: (until, reason) => { handle.cooldowns.push({ until, reason }); },
    };
  };
}
