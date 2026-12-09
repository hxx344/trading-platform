// aster-wick engine worker thread (docs/aster-wick.md sections 18 and 22): runs one engine generation on its own event
// loop: its own AsterClient on its own request budget, the Aster user stream, the Binance hedge connector, both public
// feeds, and the only write connection to aster-wick.sqlite. On the shared oil Binance account the engine asks the main
// thread's arbiter for every symbol before it uses it (WorkerClaimsClient).
// Spawned by src/service/aster-wick-thread.ts with only the proxy variables in `env` and `execArgv: []` (L207/L211).
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { AsterClient, RequestBudget } from '../aster/client.ts';
import { AsterTradingConnector } from '../aster/trading.ts';
import { ContractError } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { createBinanceConnector } from '../live/binance.ts';
import { runUserStream } from '../service/stream.ts';
import { WorkerClaimsClient, type WickL205Claims } from './claims.ts';
import { WickEngine } from './engine.ts';
import { readVenueBinanceL205 } from './scanner.ts';
import { WICK_WORKER_BUDGET } from './worker-protocol.ts';
import { credentialsFingerprintMatches } from './setup.ts';
import { sanitizeErrorText } from './types.ts';
import {
  WICK_WORKER_EXIT_DRAINED,
  WICK_WORKER_EXIT_FAILED,
  WICK_WORKER_EXIT_INVALID,
  WICK_WORKER_KIND,
  isWickWorkerData,
  isWickWorkerRequest,
  toWorkerError,
  type LoopDelayMs,
  type WickWorkerData,
  type WickWorkerMessage,
  type WickWorkerMirror,
  type WickWorkerOp,
  type WickWorkerRequest,
} from './worker-protocol.ts';

/** The part of WickEngine the worker loop drives; tests supply a stand-in. */
export type WorkerEngine = Pick<WickEngine,
  | 'initialize' | 'runLoop' | 'beginStop' | 'drain' | 'stateView' | 'busy' | 'busySymbols' | 'isHalted'
  | 'deactivationBlockers' | 'tryBeginDeactivate' | 'universeView' | 'historyView' | 'telemetryView'
  | 'recordingSummaryView' | 'recordingSessionsView' | 'recordingExportView' | 'positionOrdersView'
  | 'saveConfig' | 'start' | 'pause' | 'stop' | 'emergencyCancel' | 'forceUnwindPosition' | 'dismissPosition'
  | 'adoptForcedClaims'>;

export interface WickWorkerHooks {
  log(line: string): void;
  notify(category: 'aster-wick-fault' | 'aster-wick-progress', text: string): void;
  onStateChange(): void;
  stopped(): boolean;
  pause(ms: number): Promise<void>;
  /** The worker's Aster budget started a rate-limit cooldown; the main thread copies it (docs/aster-wick.md 18.4). */
  cooldown(until: number, reason: string): void;
  /** The main thread's L205 arbiter over the port; an oil-identity engine must use it (docs/aster-wick.md 22.2). */
  claims: WickL205Claims;
}

export interface WickWorkerParts {
  engine: WorkerEngine;
  /** Live symbols with orders in the engine's ledger (unclosed wick_orders rows); [] once the store is closed. */
  ledgerOrderSymbols(): string[];
  /** Background tasks (the user stream) awaited after the drain. */
  background: Promise<unknown>[];
  /** Applies the main thread's rate-limit cooldown to the worker's own Aster budget, without echoing it back. */
  applyCooldown?(until: number, reason: string): void;
}

export type WickWorkerBuild = (data: WickWorkerData, hooks: WickWorkerHooks) => WickWorkerParts;

export interface WickWorkerPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
}

const MIRROR_INTERVAL_MS = 1_000;
const LOOP_WINDOW_MS = 10 * 60_000;
const round = (ns: number): number => Math.round(ns / 1e5) / 10;

function dispatch(engine: WorkerEngine, op: WickWorkerOp, args: unknown[]): unknown {
  const a = args as never[];
  switch (op) {
    case 'universe': return engine.universeView();
    case 'history': return engine.historyView(a[0]!);
    case 'telemetry': return engine.telemetryView(a[0]!, a[1]);
    case 'recordingSummary': return engine.recordingSummaryView(a[0]!);
    case 'recordingSessions': return engine.recordingSessionsView(a[0]!);
    case 'recordingExport': return engine.recordingExportView(a[0]!);
    case 'positionOrders': return engine.positionOrdersView(a[0]!, a[1]!);
    case 'saveConfig': return engine.saveConfig(a[0]!, a[1]!);
    case 'start': return engine.start(a[0]!, a[1]!);
    case 'pause': return engine.pause(a[0]!, a[1]!);
    case 'stop': return engine.stop(a[0]!, a[1]!);
    case 'emergencyCancel': return engine.emergencyCancel(a[0]!, a[1]!);
    case 'forceUnwindPosition': return engine.forceUnwindPosition(a[0]!, a[1]!);
    case 'dismissPosition': return engine.dismissPosition(a[0]!, a[1]!);
    case 'tryBeginDeactivate': return engine.tryBeginDeactivate();
  }
}

/**
 * Runs one engine generation on this thread and serves the main thread's calls. Resolves with the exit code once the
 * engine has drained (its orders cancelled and the store closed).
 */
export async function runWickWorker(port: WickWorkerPort, data: WickWorkerData, build: WickWorkerBuild): Promise<number> {
  const post = (message: WickWorkerMessage): void => {
    try { port.postMessage(message); } catch { /* the main thread is gone */ }
  };
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  let loopSince = Date.now();
  const loopDelay = (): LoopDelayMs | null => {
    if (loop.count === 0) return null;
    const value = { mean: round(loop.mean), p99: round(loop.percentile(99)), max: round(loop.max) };
    if (Date.now() - loopSince >= LOOP_WINDOW_MS) { loop.reset(); loopSince = Date.now(); }
    return value;
  };

  const abort = new AbortController();
  let stopRequested = false;
  const stopped = (): boolean => stopRequested || abort.signal.aborted;
  const pause = (ms: number): Promise<void> => new Promise<void>(resolve => {
    if (abort.signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); abort.signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    abort.signal.addEventListener('abort', done, { once: true });
  });

  let parts: WickWorkerParts | null = null;
  let ready = false;
  const claims = new WorkerClaimsClient(message => port.postMessage(message));

  const mirror = (): WickWorkerMirror | null => {
    if (!parts) return null;
    try {
      const { engine } = parts;
      const state = engine.stateView();
      const orderSymbols = new Set(parts.ledgerOrderSymbols());
      if (state.mode === 'live') for (const quote of state.activeQuotes) orderSymbols.add(quote.symbol);
      for (const position of state.positions) if (position.mode === 'live') orderSymbols.add(position.symbol);
      return {
        state,
        busy: engine.busy(),
        busySymbols: [...engine.busySymbols()],
        halted: engine.isHalted(),
        deactivationBlockers: engine.deactivationBlockers(),
        orderSymbols: [...orderSymbols],
        loopDelayMs: loopDelay(),
        at: Date.now(),
      };
    } catch (cause) {
      post({ type: 'log', line: `aster-wick: 工作线程状态镜像生成失败：${sanitizeErrorText(cause, 160)}` });
      return null;
    }
  };
  const pushMirror = (): void => {
    const value = mirror();
    if (value) post({ type: 'mirror', mirror: value });
  };
  let pushQueued = false;
  const queuePush = (): void => {
    if (pushQueued) return;
    pushQueued = true;
    setImmediate(() => { pushQueued = false; pushMirror(); });
  };
  const timer = setInterval(pushMirror, MIRROR_INTERVAL_MS);

  const handleCall = async (msg: Extract<WickWorkerRequest, { type: 'call' }>): Promise<void> => {
    try {
      if (!parts || !ready) throw new ContractError(503, 'unavailable', 'Aster 接针正在初始化核对或正在停止，请稍候几秒');
      const value = await dispatch(parts.engine, msg.op, msg.args);
      // The main thread's mirror reflects the command before its HTTP answer goes out.
      pushMirror();
      try {
        port.postMessage({ type: 'reply', id: msg.id, ok: true, value } satisfies WickWorkerMessage);
      } catch (cause) {
        post({ type: 'reply', id: msg.id, ok: false, error: { status: null, code: null, message: `应答无法跨线程传递：${sanitizeErrorText(cause, 120)}` } });
      }
    } catch (cause) {
      pushMirror();
      post({ type: 'reply', id: msg.id, ok: false, error: toWorkerError(cause) });
    }
  };

  let remoteCooldown = null as { until: number; reason: string } | null;
  port.on('message', raw => {
    if (!isWickWorkerRequest(raw)) return;
    if (raw.type === 'claimReply') {
      claims.onReply(raw.id, { granted: raw.granted, denied: raw.denied });
      return;
    }
    if (raw.type === 'l205Local') {
      claims.onLocal(raw.seq, raw.blocked, raw.error);
      return;
    }
    if (raw.type === 'cooldown') {
      if (parts?.applyCooldown) parts.applyCooldown(raw.until, raw.reason);
      else if (!remoteCooldown || raw.until > remoteCooldown.until) remoteCooldown = { until: raw.until, reason: raw.reason };
      return;
    }
    if (raw.type === 'stop') {
      stopRequested = true;
      parts?.engine.beginStop();
      abort.abort();
      claims.close();
      return;
    }
    void handleCall(raw);
  });

  let exitCode = WICK_WORKER_EXIT_DRAINED;
  try {
    parts = build(data, {
      log: line => post({ type: 'log', line }),
      notify: (category, text) => post({ type: 'notify', category, text }),
      onStateChange: queuePush,
      stopped,
      pause,
      cooldown: (until, reason) => post({ type: 'cooldown', until, reason }),
      claims,
    });
    if (remoteCooldown) parts.applyCooldown?.(remoteCooldown.until, remoteCooldown.reason);
    await parts.engine.initialize(abort.signal);
    if (!stopped()) {
      ready = true;
      // Taken in the same synchronous step as the first mirror: the arbiter holds these before routes open.
      const forcedClaims = parts.engine.adoptForcedClaims();
      const first = mirror();
      if (!first) throw new Error('工作线程首个状态镜像生成失败');
      post({ type: 'ready', mirror: first, forcedClaims });
      const ctx: RunContext = { stopped, pause, notReady: () => null };
      await parts.engine.runLoop(ctx);
    }
  } catch (cause) {
    if (!stopped()) {
      exitCode = WICK_WORKER_EXIT_FAILED;
      post({ type: 'failed', message: sanitizeErrorText(cause, 200) });
    }
  } finally {
    ready = false;
    abort.abort();
    claims.close();
    if (parts) {
      try { await parts.engine.drain(); } catch { /* drain is best effort and bounded */ }
      await Promise.allSettled(parts.background);
      pushMirror();
    }
    clearInterval(timer);
    loop.disable();
  }
  return exitCode;
}

/**
 * The worker's own Aster budget (docs/aster-wick.md 18.4). A cooldown the client starts on a 429/418 is reported to the
 * main thread; one copied from the main thread is applied without being reported back.
 */
export class WorkerRequestBudget extends RequestBudget {
  private readonly report: (until: number, reason: string) => void;
  constructor(report: (until: number, reason: string) => void, now: () => number = Date.now) {
    super({ ...WICK_WORKER_BUDGET, now });
    this.report = report;
  }
  override cooldown(ms: number, reason: string): void {
    const before = this.state().coolingUntil;
    super.cooldown(ms, reason);
    const after = this.state().coolingUntil;
    if (after !== null && after !== before) {
      try { this.report(after, reason); } catch { /* the main thread is gone */ }
    }
  }
  applyRemote(until: number, reason: string, now: number = Date.now()): void {
    if (until > now) super.cooldown(until - now, reason);
  }
}

/** The production engine, for a dedicated Binance identity or the shared oil Binance account (docs/aster-wick.md 22). */
export const buildWickWorkerEngine: WickWorkerBuild = (data, hooks) => {
  const budget = new WorkerRequestBudget(hooks.cooldown);
  const client = new AsterClient({ budget });
  client.setSignerConcurrency(data.aster.signer, data.signerConcurrency);
  const user = data.aster.user.toLowerCase();
  const asterTrading = new AsterTradingConnector({
    client,
    credentials: accountId => {
      if (accountId.toLowerCase() !== user) throw new Error(`Aster 接针连接器拒绝访问非专用账户 ***${accountId.slice(-4)}`);
      return data.aster;
    },
  });
  const binance = createBinanceConnector({ nativeSpreads: true, allowMultiplierCrypto: true, credentials: () => data.binanceCredentials });
  const fingerprint = data.credentialsFingerprint;
  const intact = (): boolean => fingerprint !== null && credentialsFingerprintMatches(data.dataDir, fingerprint);
  let streamConnected = false;
  let engineRef: WickEngine | null = null;
  const engine = new WickEngine({
    dataDir: data.dataDir,
    asterAccountName: data.asterAccountName,
    asterAccountId: data.aster.user,
    binanceSource: data.binanceSource,
    binanceBinding: data.binanceBinding,
    ...(data.binanceSource === 'oil' ? { l205Claims: hooks.claims } : {}),
    aster: asterTrading,
    binance,
    isAsterStreamHealthy: () => streamConnected,
    beforeStartCheck: data.managed
      ? undefined
      : () => {
          if (!intact()) {
            throw new ContractError(409, 'credentials_missing', '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常，请重新录入账户凭据后再启动');
          }
        },
    isCredentialsValid: data.managed ? undefined : intact,
    allowAutoResume: data.allowAutoResume,
    onAlert: hooks.notify,
    log: line => hooks.log(`[aster-wick] ${line}`),
    onStateChange: hooks.onStateChange,
    l205Check: async signal => {
      const ownLiveSyms = new Set(engineRef?.store.listActivePositions('live').map(p => p.symbol) ?? []);
      const blocked = await readVenueBinanceL205(binance, data.binanceBinding, ownLiveSyms, signal);
      if (data.binanceSource === 'oil') {
        // The main thread's last local reading; stale or failed throws and fails the scan (22.2 item 5).
        for (const [symbol, reason] of hooks.claims.localBlocked()) if (!blocked.has(symbol)) blocked.set(symbol, reason);
      }
      return { blocked };
    },
  });
  engineRef = engine;
  const stream = runUserStream({
    client,
    credentials: data.aster,
    accountId: data.aster.user,
    push: (accountId, event) => asterTrading.push(accountId, event),
    stopped: hooks.stopped,
    pause: hooks.pause,
    log: line => hooks.log(`[aster-wick] ${line}`),
    onState: connected => { streamConnected = connected; },
  }).catch(cause => {
    if (!hooks.stopped()) hooks.log(`aster-wick: 用户流退出：${sanitizeErrorText(cause, 160)}`);
  });
  return {
    engine,
    background: [stream],
    applyCooldown: (until, reason) => budget.applyRemote(until, reason),
    ledgerOrderSymbols: () => {
      try {
        return [...new Set(engine.store.listActiveOrders('live').map(order => order.symbol))];
      } catch {
        return [];
      }
    },
  };
};

const startedAsEngine = !isMainThread && parentPort !== null && workerData !== null && typeof workerData === 'object'
  && (workerData as { kind?: unknown }).kind === WICK_WORKER_KIND;
if (startedAsEngine && !isWickWorkerData(workerData)) {
  // Spawned as the engine but with data it cannot use: not a drained exit, so the main thread does not restart it.
  process.exit(WICK_WORKER_EXIT_INVALID);
} else if (startedAsEngine && parentPort && isWickWorkerData(workerData)) {
  const port = parentPort;
  runWickWorker(port, workerData, buildWickWorkerEngine).then(
    code => process.exit(code),
    // Not a drained exit: the main thread treats it like a crash and cancels the account's orders itself.
    () => process.exit(1),
  );
}
