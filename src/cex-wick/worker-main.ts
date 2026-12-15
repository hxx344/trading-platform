// cex-wick engine worker thread: owns its own event loop, Gate/Bitget adapters & streams,
// Binance hedge connector & edge feed, and the sole write connection to cex-wick.sqlite.
// Spawned by src/service/cex-wick-thread.ts with only proxy env vars & execArgv: [] (L207/L211).
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';
import { ContractError } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { BITGET_ACCOUNT_FILE } from '../live/bitget-account.ts';
import { createBinanceConnector } from '../live/binance.ts';
import { WorkerClaimsClient, type WickL205Claims } from './claims.ts';
import { WickEngine } from './engine.ts';
import { readCatchVenueRemoteL205, readVenueBinanceL205, type L205ExclusionResult } from './scanner.ts';
import { credentialsFingerprintMatches, fileFingerprintMatches } from './setup.ts';
import { sanitizeErrorText, type CatchVenueId, type VenueSymbolKey } from './types.ts';
import { createBitgetVenueAdapter } from './venues/bitget-adapter.ts';
import { createGateVenueAdapter } from './venues/gate-adapter.ts';
import type { CatchVenueAdapter } from './venues/types.ts';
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

export type WorkerEngine = Pick<WickEngine,
  | 'initialize' | 'runLoop' | 'beginStop' | 'drain' | 'stateView' | 'busy' | 'busySymbols' | 'isHalted'
  | 'deactivationBlockers' | 'tryBeginDeactivate' | 'universeView' | 'historyView' | 'telemetryView'
  | 'recordingSummaryView' | 'recordingSessionsView' | 'recordingExportView' | 'positionOrdersView'
  | 'saveConfig' | 'start' | 'pause' | 'stop' | 'emergencyCancel' | 'forceUnwindPosition' | 'dismissPosition'
  | 'adoptForcedClaims'>;

export interface WickWorkerHooks {
  log(line: string): void;
  notify(category: 'cex-wick-fault' | 'cex-wick-progress', text: string): void;
  onStateChange(): void;
  stopped(): boolean;
  pause(ms: number): Promise<void>;
  claims: WickL205Claims;
}

export interface WickWorkerParts {
  engine: WorkerEngine;
  ledgerOrderSymbols(): { all: string[]; byVenue: Record<CatchVenueId, string[]> };
  background: Promise<unknown>[];
}

export type WickWorkerBuild = (data: WickWorkerData, hooks: WickWorkerHooks) => WickWorkerParts;

export interface WickWorkerPort {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
}

const MIRROR_INTERVAL_MS = 250;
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

export async function runWickWorker(port: WickWorkerPort, data: WickWorkerData, build: WickWorkerBuild): Promise<number> {
  const post = (message: WickWorkerMessage): void => {
    try { port.postMessage(message); } catch { /* main thread is gone */ }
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
      const ledger = parts.ledgerOrderSymbols();
      const allSyms = new Set(ledger.all);
      const byVenue: Record<CatchVenueId, Set<string>> = {
        gate: new Set(ledger.byVenue.gate),
        bitget: new Set(ledger.byVenue.bitget),
      };
      if (state.mode === 'live') {
        for (const quote of state.activeQuotes) {
          allSyms.add(quote.symbol);
          byVenue[quote.venue].add(quote.symbol);
        }
      }
      for (const position of state.positions) {
        if (position.mode === 'live') {
          allSyms.add(position.symbol);
          byVenue[position.venue].add(position.symbol);
        }
      }
      const busySyms = engine.busySymbols();
      return {
        state,
        busy: engine.busy(),
        busySymbols: {
          binance: [...busySyms.binance],
          gate: [...busySyms.gate],
          bitget: [...busySyms.bitget],
        },
        halted: engine.isHalted(),
        deactivationBlockers: engine.deactivationBlockers(),
        orderSymbols: {
          all: [...allSyms].sort(),
          byVenue: {
            gate: [...byVenue.gate].sort(),
            bitget: [...byVenue.bitget].sort(),
          },
        },
        loopDelayMs: loopDelay(),
        at: Date.now(),
      };
    } catch (cause) {
      post({ type: 'log', line: `cex-wick: 工作线程状态镜像生成失败：${sanitizeErrorText(cause, 160)}` });
      return null;
    }
  };

  let lastPushedAt = 0;
  let pushScheduled = false;
  const pushMirror = (): void => {
    lastPushedAt = Date.now();
    const value = mirror();
    if (value) post({ type: 'mirror', mirror: value });
  };
  const queuePush = (): void => {
    if (pushScheduled) return;
    const elapsed = Date.now() - lastPushedAt;
    if (elapsed >= MIRROR_INTERVAL_MS) {
      pushScheduled = true;
      setImmediate(() => { pushScheduled = false; pushMirror(); });
    } else {
      pushScheduled = true;
      const t = setTimeout(() => { pushScheduled = false; pushMirror(); }, MIRROR_INTERVAL_MS - elapsed);
      t.unref?.();
    }
  };
  const timer = setInterval(pushMirror, 1_000);

  const handleCall = async (msg: Extract<WickWorkerRequest, { type: 'call' }>): Promise<void> => {
    try {
      if (!parts || !ready) throw new ContractError(503, 'unavailable', 'CEX 接针正在初始化核对或正在停止，请稍候几秒');
      const value = await dispatch(parts.engine, msg.op, msg.args);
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
      claims,
    });
    await parts.engine.initialize(abort.signal);
    if (!stopped()) {
      ready = true;
      const forcedClaims: VenueSymbolKey[] = parts.engine.adoptForcedClaims();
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

export const buildWickWorkerEngine: WickWorkerBuild = (data, hooks) => {
  if (data.observeOnly === true) {
    const adapters: Partial<Record<CatchVenueId, CatchVenueAdapter>> = {
      gate: createGateVenueAdapter({ accountId: '', credentials: () => null }),
      bitget: createBitgetVenueAdapter({ accountId: '', credentials: () => null }),
    };
    const binance = createBinanceConnector({
      nativeSpreads: true,
      allowMultiplierCrypto: true,
      credentials: () => {
        throw new ContractError(409, 'live_credentials_required', '当前为免 API 观察模式，禁止访问 Binance 私有接口');
      },
    });
    const engine = new WickEngine({
      observeOnly: true,
      dataDir: data.dataDir,
      binanceSource: 'none',
      binanceBinding: null,
      adapters,
      binance,
      allowAutoResume: data.allowAutoResume,
      onAlert: hooks.notify,
      log: line => hooks.log(`[cex-wick] ${line}`),
      onStateChange: hooks.onStateChange,
    });
    return {
      engine,
      background: [],
      ledgerOrderSymbols: () => ({ all: [], byVenue: { gate: [], bitget: [] } }),
    };
  }

  const fingerprint = data.credentialsFingerprint;
  const platformBitgetFp = data.platformBitgetFingerprint ?? null;
  const hasPlatformBitgetDiskWatch = data.bitget?.source === 'platform' && platformBitgetFp !== null;
  const hasDiskWatch = !data.managed || hasPlatformBitgetDiskWatch;
  // The adapters call this again for each signed request and WS login, after any async preparation.
  const intact = (): boolean => {
    if (!data.managed && (fingerprint === null || !credentialsFingerprintMatches(data.dataDir, fingerprint))) return false;
    if (hasPlatformBitgetDiskWatch && !fileFingerprintMatches(join(data.dataDir, BITGET_ACCOUNT_FILE), platformBitgetFp!)) return false;
    return true;
  };
  const requireIntact = (): void => {
    if (!intact()) {
      throw new ContractError(409, 'credentials_missing', '磁盘上的 CEX 接针凭据或平台 Bitget 账户文件已被移除、改写或权限异常，请重新录入或核对后再启动');
    }
  };
  const adapters: Partial<Record<CatchVenueId, CatchVenueAdapter>> = {};
  if (data.gate) {
    const gateCreds = data.gate.credentials;
    adapters.gate = createGateVenueAdapter({
      accountId: data.gate.accountId,
      credentials: () => intact() ? gateCreds : null,
    });
  }
  if (data.bitget) {
    const bitgetCreds = data.bitget.credentials;
    adapters.bitget = createBitgetVenueAdapter({
      accountId: data.bitget.accountId,
      credentials: () => intact() ? bitgetCreds : null,
    });
  }
  const binance = createBinanceConnector({
    nativeSpreads: true,
    allowMultiplierCrypto: true,
    credentials: () => {
      requireIntact();
      return data.binanceCredentials;
    },
  });

  const needsClaimsArbiter = data.binanceSource === 'oil'
    || data.gate?.source === 'platform'
    || data.bitget?.source === 'platform';

  let engineRef: WickEngine | null = null;
  const engine = new WickEngine({
    dataDir: data.dataDir,
    gateAccountName: data.gate?.accountName ?? null,
    gateAccountId: data.gate?.accountId ?? null,
    gateSource: data.gate?.source,
    bitgetAccountName: data.bitget?.accountName ?? null,
    bitgetAccountId: data.bitget?.accountId ?? null,
    bitgetSource: data.bitget?.source,
    binanceSource: data.binanceSource,
    binanceBinding: data.binanceBinding,
    ...(needsClaimsArbiter ? { l205Claims: hooks.claims } : {}),
    adapters,
    binance,
    beforeStartCheck: hasDiskWatch ? requireIntact : undefined,
    isCredentialsValid: !hasDiskWatch ? undefined : intact,
    allowAutoResume: data.allowAutoResume,
    onAlert: hooks.notify,
    log: line => hooks.log(`[cex-wick] ${line}`),
    onStateChange: hooks.onStateChange,
    l205Check: async (signal): Promise<L205ExclusionResult> => {
      const ownLivePositions = engineRef?.store.listActivePositions('live') ?? [];
      const ownAllSyms = new Set(ownLivePositions.map(p => p.symbol));
      const binBlocked = await readVenueBinanceL205(binance, data.binanceBinding, ownAllSyms, signal);

      const gateBlocked = new Map<string, string>();
      const bitgetBlocked = new Map<string, string>();
      if (data.gate?.source === 'platform' && adapters.gate) {
        const ownGate = new Set(ownLivePositions.filter(p => p.venue === 'gate').map(p => p.symbol));
        const remote = await readCatchVenueRemoteL205('gate', adapters.gate, ownGate, signal);
        for (const [s, reason] of remote) gateBlocked.set(s, reason);
      }
      if (data.bitget?.source === 'platform' && adapters.bitget) {
        const ownBitget = new Set(ownLivePositions.filter(p => p.venue === 'bitget').map(p => p.symbol));
        const remote = await readCatchVenueRemoteL205('bitget', adapters.bitget, ownBitget, signal);
        for (const [s, reason] of remote) bitgetBlocked.set(s, reason);
      }

      if (needsClaimsArbiter) {
        const snap = hooks.claims.localBlocked();
        if (data.binanceSource === 'oil') {
          for (const [sym, reason] of snap.byVenue.binance) if (!binBlocked.has(sym)) binBlocked.set(sym, reason);
        }
        if (data.gate?.source === 'platform' || data.binanceSource === 'oil') {
          for (const [sym, reason] of snap.byVenue.gate) if (!gateBlocked.has(sym)) gateBlocked.set(sym, reason);
        }
        if (data.bitget?.source === 'platform' || data.binanceSource === 'oil') {
          for (const [sym, reason] of snap.byVenue.bitget) if (!bitgetBlocked.has(sym)) bitgetBlocked.set(sym, reason);
        }
      }

      return {
        blockedFor(venue, symbol) {
          return binBlocked.get(symbol)
            ?? (venue === 'gate' ? gateBlocked.get(symbol) : bitgetBlocked.get(symbol))
            ?? null;
        },
        blockedSymbols: [...new Set([...binBlocked.keys(), ...gateBlocked.keys(), ...bitgetBlocked.keys()])].sort(),
      };
    },
  });
  engineRef = engine;

  return {
    engine,
    background: [],
    ledgerOrderSymbols: () => {
      try {
        const active = engine.store.listActiveOrders('live');
        const all = new Set<string>();
        const byVenue: Record<CatchVenueId, Set<string>> = { gate: new Set(), bitget: new Set() };
        for (const order of active) {
          all.add(order.symbol);
          byVenue[order.venue].add(order.symbol);
        }
        return {
          all: [...all].sort(),
          byVenue: { gate: [...byVenue.gate].sort(), bitget: [...byVenue.bitget].sort() },
        };
      } catch {
        return { all: [], byVenue: { gate: [], bitget: [] } };
      }
    },
  };
};

const startedAsEngine = !isMainThread && import.meta.main && parentPort !== null && workerData !== null && typeof workerData === 'object'
  && (workerData as { kind?: unknown }).kind === WICK_WORKER_KIND;
if (startedAsEngine && !isWickWorkerData(workerData)) {
  process.exit(WICK_WORKER_EXIT_INVALID);
} else if (startedAsEngine && parentPort && isWickWorkerData(workerData)) {
  const port = parentPort;
  runWickWorker(port, workerData, buildWickWorkerEngine).then(
    code => process.exit(code),
    () => process.exit(1),
  );
}
