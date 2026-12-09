// Always-mounted lifecycle manager for aster-wick (docs/aster-wick.md), modeled on src/service/mev.ts.
// Supports both config.json managed credentials (precedence) and page-saved aster-wick-credentials.json
// with dynamic hot-enable, hot-reconfigure, hot-remove, per-generation user stream, and host account locks.
import type { DatabaseSync } from 'node:sqlite';
import type { AsterClient, AsterCredentials, RequestBudget } from '../aster/client.ts';
import { AsterTradingConnector } from '../aster/trading.ts';
import { accountKey, ContractError, exactSecretKeys, type AccountBinding, type PageCursor } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { createBinanceConnector } from '../live/binance.ts';
import { holdAccountLocks } from '../live/setup.ts';
import type { LiveCredentials } from '../live/values.ts';
import type { VenueConnector } from '../connector.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import { runUserStream, type SocketLike } from './stream.ts';
import type { AsterWickServiceConfig } from './aster-wick-config.ts';
import { WickEngine, wickSessionHash, type EngineAsterApi, type WickStateView } from '../aster-wick/engine.ts';
import type { WickRecordingSinkFactory } from '../aster-wick/recorder.ts';
import type { WickRecordingExportQuery } from '../aster-wick/recording-store.ts';
import { clearWickRuntimeState, openWickLedgerReader, openWickStore } from '../aster-wick/store.ts';
import { WICK_WORKER_KIND, type LoopDelayMs, type WickWorkerRead, type WickWorkerWrite } from '../aster-wick/worker-protocol.ts';
import { WickEngineThread, spawnWickWorker, type SpawnWickWorker, type WickWorkerExit } from './aster-wick-thread.ts';
import { WickClaimArbiter } from './aster-wick-claims.ts';
import type { WickL205Claims } from '../aster-wick/claims.ts';
import type { WebSocketFactory } from '../aster-wick/binance-feed.ts';
import { readLocalBinanceL205, readVenueBinanceL205 } from '../aster-wick/scanner.ts';
import {
  checkStoredCredentialsConflicts,
  cleanCredentialsTemps,
  credentialsFingerprintMatches,
  hasRawCredentialsFile,
  inspectUnsettledWickDb,
  maskAccountId,
  parseAsterWickSetup,
  readCredentialsWithFingerprint,
  readLastAccount,
  removeCredentials,
  shortWallet,
  writeCredentials,
  writeLastAccount,
  type AsterWickSetupConflicts,
  type AsterWickSetupStage,
  type AsterWickSetupView,
  type AsterWickStoredCredentials,
  type CredentialsFileFingerprint,
} from '../aster-wick/setup.ts';
import { sanitizeErrorText, type WickCommandRecord, type WickMode } from '../aster-wick/types.ts';

export interface AsterWickSource {
  /** Managed config.json `asterWick` block (takes precedence over page credentials). */
  config?: AsterWickServiceConfig;
  /** Managed Aster credentials from secrets.json `accounts[config.asterAccount]`. */
  asterCredentials?: AsterCredentials;
  /** Managed dedicated Binance credentials from secrets.json `asterWickBinance`. */
  dedicatedBinanceCredentials?: LiveCredentials;
  /** Active oil Binance account binding (when oil is enabled and has Binance). */
  oilBinanceBinding?: AccountBinding;
  /** Active oil Binance credentials (when oil is enabled and has Binance). */
  oilBinanceCredentials?: LiveCredentials;
  /** Dynamic list of other wallet/signer addresses (secrets.accounts + mev + apyx hot wallets). */
  otherAddresses: () => readonly string[];
  /** Names the owner of one of those addresses (lower-cased) for the rejection text; optional and never decides a conflict. */
  describeAddress?: (address: string) => string | null;
  /** Optional peer modules sharing the oil Binance account (e.g. Apyx STRCUSDT hedger) for L205 exclusion. */
  peerBusySymbols?: () => ReadonlySet<string>;
  /** Shared AsterClient (shares global RequestBudget and IP_CEILING). */
  asterClient: AsterClient;
  /** Executor SQLite DB for readLocalBinanceL205 (read only when binanceSource === 'oil'; the claim arbiter reads it). */
  executorDb: DatabaseSync;
}

const ASTER_WICK_SIGNER_CONCURRENCY = 4;
const WORKER_EXIT_WAIT_MS = 30_000;
const CRASH_CANCEL_RETRY_DELAYS_MS = [1_000, 3_000] as const;
const CRASH_CANCEL_DEADLINE_MS = 45_000;
const CRASH_CALL_TIMEOUT_MS = 8_000;
/**
 * During a service stop both waits end at fixed times after the stop began, well inside systemd's TimeoutStopSec=30
 * (deploy/trading-platform.service), or the crash cleanup and the final alert are cut off by SIGKILL: the worker gets
 * until 10 s after the stop to drain, and the whole cleanup (listing, cancels, re-check) ends 15 s after it, including
 * a cleanup or a wait that was already running when the stop came. Nothing is sent after that.
 */
const SHUTDOWN_WORKER_EXIT_WAIT_MS = 10_000;
const SHUTDOWN_TOTAL_MS = 15_000;
const CRASH_CALL_MIN_MS = 500;
const EXIT_POLL_MS = 250;

export interface AsterWickOptions {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  connect?: (url: string) => SocketLike;
  wsFactory?: WebSocketFactory;
  locks?: typeof holdAccountLocks;
  now?: () => number;
  /** Optional test/preview connector factories. */
  createAster?: (creds: AsterCredentials) => EngineAsterApi;
  createBinance?: (creds: LiveCredentials) => VenueConnector;
  recordingSinkFactory?: (retentionMs: number) => WickRecordingSinkFactory;
  /**
   * Where a generation runs (docs/aster-wick.md 18.2 and 22.2 item 12), for either Binance source. 'auto' (default) uses
   * the worker thread unless a test injects connectors, fetch, sockets or a clock above, which cannot cross the thread
   * boundary; 'main' never does. The main thread is for tests only; an oil identity there uses the same claim arbiter.
   */
  engineThread?: 'auto' | 'main';
  /** Spawns the engine worker; a test supplying one forces the worker path. */
  spawnEngineWorker?: SpawnWickWorker;
  /** Local L205 push interval to an oil-identity worker (default 250 ms); tests shorten it. */
  l205PushMs?: number;
  /**
   * How long a stopping worker may take to drain and exit before it is terminated and handled as a crash (default 30 s;
   * while the service stops, never past `shutdownWorkerExitWaitMs` after the stop began).
   */
  workerExitWaitMs?: number;
  /** Bounds of the crash cleanup (docs/aster-wick.md 18.5); tests shorten them. Default deadline 45 s. */
  crashCancelRetryDelaysMs?: readonly number[];
  crashCancelDeadlineMs?: number;
  /** Service-stop bounds, measured from the stop (defaults 10 s and 15 s); tests shorten them. */
  shutdownWorkerExitWaitMs?: number;
  shutdownTotalMs?: number;
}

export interface AsterWickHooks {
  log: (line: string) => void;
  notify: (category: 'aster-wick-fault' | 'aster-wick-progress', text: string) => void;
}

interface ResolvedIdentity {
  managed: boolean;
  asterAccountName: string;
  aster: AsterCredentials;
  binanceSource: 'oil' | 'dedicated';
  binanceBinding: AccountBinding;
  binanceCredentials: LiveCredentials;
  updatedAt: number | null;
}

/** Where the running engine lives, and the worker's own event-loop delay (docs/aster-wick.md 18.7). */
export interface WickThreadView {
  thread: 'worker' | 'main';
  workerLoopDelayMs: LoopDelayMs | null;
}

export interface AsterWickViews {
  state(): (WickStateView & WickThreadView & { setup: AsterWickSetupView }) | { setup: AsterWickSetupView };
  /** Read views answer synchronously on the main thread and as a promise from the worker thread. */
  universe(): unknown;
  history(options: { before?: PageCursor | null; limit: number; mode?: WickMode | 'all' }): unknown;
  telemetry(hours: number, mode?: WickMode | 'all'): unknown;
  recordingSummary(hours: number): unknown;
  recordingSessions(limit: number): unknown;
  recordingExport(query: WickRecordingExportQuery): unknown;
  positionOrders(positionId: string, query: Parameters<WickEngine['positionOrdersView']>[1]): unknown;
  saveConfig(input: { requestId: string; expectedRevision: number; config: unknown }, sessionId: string): Promise<unknown>;
  start(input: { requestId: string; mode: WickMode; confirmLive?: boolean; clearHalt?: boolean; expectedRevision?: number; expectedSessionId?: string }, sessionId: string): Promise<unknown>;
  pause(input: { requestId: string; expectedSessionId: string }, sessionId: string): Promise<unknown>;
  stop(input: { requestId: string; expectedSessionId: string }, sessionId: string): Promise<unknown>;
  emergencyCancel(input: { requestId: string; expectedSessionId: string; reason?: string }, sessionId: string): Promise<unknown>;
  forceUnwindPosition(input: { requestId: string; positionId: string; expectedSessionId: string }, sessionId: string): Promise<unknown>;
  dismissPosition(input: { requestId: string; positionId: string; note: string }, sessionId: string): Promise<unknown>;
  setup(body: unknown): Promise<unknown>;
  reset(body: unknown): Promise<unknown>;
  tradeRequestStatus(operation: string, requestId: string, subject: string): TradeRequestResolution;
}

export interface AsterWickManager {
  views: AsterWickViews;
  loop(ctx: RunContext): Promise<void>;
  beginStop(): void;
  drain(): Promise<void>;
  engine(): WickEngine | null;
  busy(): string[];
  busySymbols(): Set<string>;
  usesOilBinance(): boolean;
  isStarting(): boolean;
  isStartingOrDegraded(): boolean;
  isStartingOrUnverified(): boolean;
  oilSwitchBlockers(): string[];
  asterWalletAddresses(): readonly string[];
}

function pauseWithSignal(ms: number, signal: AbortSignal, ctx: RunContext): Promise<void> {
  if (signal.aborted || ctx.stopped()) return Promise.resolve();
  return new Promise<void>(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
    void ctx.pause(ms).then(done, done);
  });
}

function lockSpecs(id: ResolvedIdentity): { venue: 'aster' | 'binance'; accountId: string }[] {
  return [
    { venue: 'aster', accountId: id.aster.user },
    ...(id.binanceSource === 'dedicated'
      ? [{ venue: 'binance' as const, accountId: id.binanceBinding.accountId }]
      : []),
  ];
}

export function openAsterWick(
  source: AsterWickSource,
  dir: string,
  options: AsterWickOptions,
  hooks: AsterWickHooks,
): AsterWickManager {
  const now = options.now ?? Date.now;
  const acquireLocks = options.locks ?? holdAccountLocks;
  const managed = source.config !== undefined;

  let activeIdentity: ResolvedIdentity | null = null;
  let activeFingerprint: CredentialsFileFingerprint | null = null;
  let stage: AsterWickSetupStage = 'none';
  let error: string | null = null;
  let storedFileOnDisk = false;
  let engine: WickEngine | null = null;
  let streamConnected = false;
  /** Bridge of a worker-thread generation once its cold start is done (docs/aster-wick.md 18); null otherwise. */
  let threadHandle: WickEngineThread | null = null;
  /** The current worker generation's bridge from spawn to exit, so a stop reaches it before it is ready. */
  let currentThread: WickEngineThread | null = null;
  /** Set while the main thread cancels the account's orders after the worker crashed. */
  let crashCleanup: string | null = null;
  /** After a crash the ledger, not an engine, says whether the module is still busy; cleared by the next generation. */
  let crashLedgerCheck = false;
  /** True once the current oil-Binance identity either completed cold-start ready claims or shrank cleanly to the SQLite ledger. */
  let oilClaimsVerified = false;

  let generation = 0;
  let genAbort: AbortController | null = null;
  let generationDone: Promise<void> = Promise.resolve();
  let pendingLock: { release(): void } | null = null;
  let pendingAddresses: readonly string[] = [];
  let pendingUsesOil = false;
  let nextGenAllowAutoResume = true;
  let shut = false;
  /** When the service stop began; the shutdown bounds count from here. */
  let stopAt: number | null = null;
  const markStopping = (): void => {
    shut = true;
    if (stopAt === null) stopAt = Date.now();
  };
  const shutdownBy = (ms: number): number => (stopAt === null ? Infinity : stopAt + ms);
  let mutating = false;
  let wakeLoop: (() => void) | null = null;
  let drainPromise: Promise<void> | null = null;

  /**
   * The only arbiter of what an oil-identity engine may use on the oil Binance account (docs/aster-wick.md 22.2); the
   * native-spread and Apyx checks read its holdings through busySymbols(). Null when the service has no oil Binance.
   */
  const oilBinding = source.oilBinanceBinding;
  const oilArbiter: WickClaimArbiter | null = oilBinding
    ? (() => {
        const oilKey = accountKey(oilBinding);
        return new WickClaimArbiter({
          readLocal: () => {
            const blocked = readLocalBinanceL205(source.executorDb, oilKey);
            for (const symbol of source.peerBusySymbols?.() ?? []) {
              const key = symbol.trim().toUpperCase();
              if (!blocked.has(key)) blocked.set(key, '同 Binance 账户的其他实盘模块（Apyx）正在对冲或挂单（L205 隔离）');
            }
            return blocked;
          },
          log: hooks.log,
          alert: text => hooks.notify('aster-wick-fault', text),
        });
      })()
    : null;
  /** The arbiter for an identity on the oil Binance account; null for a dedicated one. */
  const arbiterFor = (id: ResolvedIdentity): WickClaimArbiter | null => (id.binanceSource === 'oil' ? oilArbiter : null);
  /** After a generation ended: hold only what its ledger still has open; keep everything when the ledger cannot be read. */
  const shrinkClaimsToLedger = (arbiter: WickClaimArbiter): boolean => {
    try {
      const reader = openWickLedgerReader(dir);
      if (!reader) {
        arbiter.shrinkTo([]);
        oilClaimsVerified = true;
        return true;
      }
      try { arbiter.shrinkTo(reader.unsettledLiveSymbols()); } finally { reader.close(); }
      oilClaimsVerified = true;
      return true;
    } catch (cause) {
      hooks.log(`aster-wick: 读取本地账本失败，接针占用保持冻结：${sanitizeErrorText(cause, 140)}`);
      return false;
    }
  };

  const isPageCredentialsIntact = (): boolean => {
    if (!activeIdentity) return false;
    if (activeIdentity.managed) return true;
    return activeFingerprint !== null && credentialsFingerprintMatches(dir, activeFingerprint);
  };

  const notifyWake = () => {
    const fn = wakeLoop;
    wakeLoop = null;
    fn?.();
  };

  const currentConflicts = (): AsterWickSetupConflicts => ({
    otherAddresses: source.otherAddresses(),
    ...(source.describeAddress ? { describeAddress: source.describeAddress } : {}),
    oilBinanceBinding: source.oilBinanceBinding,
    oilBinanceApiKey: source.oilBinanceCredentials?.apiKey,
  });

  const resolvePageIdentity = (stored: AsterWickStoredCredentials): ResolvedIdentity => {
    if (stored.binanceSource === 'oil') {
      if (!source.oilBinanceBinding || !source.oilBinanceCredentials) {
        throw new ContractError(409, 'oil_binance_unavailable', '当前服务未启用包含 Binance 的执行账户（oil）');
      }
      return {
        managed: false,
        asterAccountName: stored.asterAccountName,
        aster: stored.aster,
        binanceSource: 'oil',
        binanceBinding: source.oilBinanceBinding,
        binanceCredentials: source.oilBinanceCredentials,
        updatedAt: stored.updatedAt,
      };
    }
    const bn = stored.binance!;
    return {
      managed: false,
      asterAccountName: stored.asterAccountName,
      aster: stored.aster,
      binanceSource: 'dedicated',
      binanceBinding: {
        venue: 'binance',
        environment: 'mainnet',
        accountId: bn.accountId,
        accountMode: bn.accountMode,
        credentialVersion: 1,
      },
      binanceCredentials: { apiKey: bn.apiKey, apiSecret: bn.apiSecret },
      updatedAt: stored.updatedAt,
    };
  };

  // ---- Initial credential load (never throws / never blocks executor startup) ------------------------
  cleanCredentialsTemps(dir);
  if (managed) {
    const cfg = source.config!;
    const binanceBinding = cfg.binanceSource === 'dedicated' ? cfg.binanceAccount : source.oilBinanceBinding;
    const binanceCredentials = cfg.binanceSource === 'dedicated' ? source.dedicatedBinanceCredentials : source.oilBinanceCredentials;
    if (source.asterCredentials && binanceBinding && binanceCredentials) {
      activeIdentity = {
        managed: true,
        asterAccountName: cfg.asterAccount,
        aster: source.asterCredentials,
        binanceSource: cfg.binanceSource,
        binanceBinding,
        binanceCredentials,
        updatedAt: null,
      };
      stage = 'starting';
    } else {
      stage = 'error';
      error = 'config.json 中的 asterWick 配置缺少对应的 Aster 或 Binance 凭据';
      hooks.log(`aster-wick: ${error}`);
    }
  } else {
    try {
      const loaded = readCredentialsWithFingerprint(dir);
      if (loaded) {
        storedFileOnDisk = true;
        checkStoredCredentialsConflicts(loaded.credentials, currentConflicts());
        activeIdentity = resolvePageIdentity(loaded.credentials);
        activeFingerprint = loaded.fingerprint;
        stage = 'starting';
      }
    } catch (cause) {
      storedFileOnDisk = hasRawCredentialsFile(dir);
      activeIdentity = null;
      activeFingerprint = null;
      stage = 'none';
      error = sanitizeErrorText(cause, 200);
      hooks.log(`aster-wick: ${error}，模块等待在页面重新录入或清除`);
    }
  }

  function manageBlockedReasons(): string[] {
    if (managed) return ['由服务器 config.json 托管，不能在页面修改或移除'];
    if (shut) return ['服务正在停止'];
    if (mutating) return ['账户配置操作正在进行'];
    if (stage === 'starting') return ['模块正在初始化核对，请稍候'];
    if (crashCleanup) return [crashCleanup];
    if (engine) return engine.deactivationBlockers();
    if (threadHandle) return threadHandle.mirror?.deactivationBlockers ?? ['Aster 接针工作线程状态未知'];
    return [];
  }

  /** Unsettled ledger items after a worker crash (read only); fail closed when the ledger cannot be read. */
  function crashLedgerBlockers(): string[] {
    try {
      return inspectUnsettledWickDb(dir).reasons;
    } catch (cause) {
      return [`工作线程异常退出后无法核对本地账本：${sanitizeErrorText(cause, 120)}`];
    }
  }

  function setupView(): AsterWickSetupView {
    const blocked = manageBlockedReasons();
    const diskPresent = managed ? false : hasRawCredentialsFile(dir);
    if (!managed) storedFileOnDisk = diskPresent;
    const revokedOnDisk = !managed && activeIdentity !== null && !isPageCredentialsIntact();
    const effectiveError = error ?? (revokedOnDisk ? '磁盘上的 aster-wick-credentials.json 已被删除、改写或权限异常，请重新录入或移除账户' : null);
    return {
      stage,
      managed,
      asterAccountName: activeIdentity?.asterAccountName ?? null,
      asterUser: activeIdentity?.aster.user ?? null,
      asterSigner: activeIdentity?.aster.signer ?? null,
      binanceSource: activeIdentity?.binanceSource ?? null,
      binanceAccountId: activeIdentity ? maskAccountId(activeIdentity.binanceBinding.accountId) : null,
      binanceAccountMode: activeIdentity?.binanceBinding.accountMode ?? null,
      oilBinanceAvailable: Boolean(source.oilBinanceBinding && source.oilBinanceCredentials),
      oilBinanceAccountId: source.oilBinanceBinding ? maskAccountId(source.oilBinanceBinding.accountId) : null,
      oilBinanceAccountMode: source.oilBinanceBinding?.accountMode ?? null,
      storedFileOnDisk: diskPresent,
      canManage: !managed && !shut && blocked.length === 0,
      manageBlockedReasons: blocked,
      engineHalted: engine?.isHalted() ?? threadHandle?.mirror?.halted ?? false,
      error: effectiveError,
      updatedAt: activeIdentity?.updatedAt ?? null,
    };
  }

  type ActiveEngine = { kind: 'main'; engine: WickEngine } | { kind: 'worker'; thread: WickEngineThread };

  function requireActive(): ActiveEngine {
    if (shut) throw new ContractError(503, 'stopping', '服务正在停止');
    if (engine) return { kind: 'main', engine };
    if (threadHandle) return { kind: 'worker', thread: threadHandle };
    if (crashCleanup) throw new ContractError(503, 'unavailable', crashCleanup);
    if (activeIdentity) {
      throw new ContractError(503, 'unavailable', error ? `Aster 接针模块不可用：${error}` : 'Aster 接针正在初始化核对，请稍候几秒');
    }
    throw new ContractError(503, 'unavailable', '尚未配置 Aster 接针专用账户，请先在本页录入账户凭据');
  }

  function buildEngineFor(id: ResolvedIdentity, allowAutoResume: boolean): { engine: WickEngine; asterTrading: AsterTradingConnector | null } {
    const asterTrading = options.createAster
      ? null
      : new AsterTradingConnector({
          client: source.asterClient,
          credentials: accountId => {
            if (accountId.toLowerCase() !== id.aster.user.toLowerCase()) {
              throw new Error(`Aster 接针连接器拒绝访问非专用账户 ***${accountId.slice(-4)}`);
            }
            return id.aster;
          },
          now,
        });
    const asterApi: EngineAsterApi = options.createAster ? options.createAster(id.aster) : asterTrading!;
    const binanceConnector: VenueConnector = options.createBinance
      ? options.createBinance(id.binanceCredentials)
      : createBinanceConnector({
          nativeSpreads: true,
          allowMultiplierCrypto: true,
          credentials: () => id.binanceCredentials,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
    // Same arbiter as the worker path, answered synchronously (docs/aster-wick.md 22.2 item 12).
    const arbiter = arbiterFor(id);
    const claims: WickL205Claims | null = arbiter
      ? {
          claim: async symbols => arbiter.decide(symbols),
          release: symbols => arbiter.release(symbols),
          localBlocked: () => arbiter.localBlocked(),
        }
      : null;

    let createdRef: WickEngine | null = null;
    const created = new WickEngine({
      dataDir: dir,
      asterAccountName: id.asterAccountName,
      asterAccountId: id.aster.user,
      binanceSource: id.binanceSource,
      binanceBinding: id.binanceBinding,
      aster: asterApi,
      binance: binanceConnector,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
      ...(options.recordingSinkFactory ? { recordingSinkFactory: options.recordingSinkFactory } : {}),
      now,
      isAsterStreamHealthy: () => streamConnected,
      beforeStartCheck: id.managed
        ? undefined
        : () => {
            if (!isPageCredentialsIntact()) {
              throw new ContractError(409, 'credentials_missing', '磁盘上的 Aster 接针凭据文件已被移除、改写或权限异常，请重新录入账户凭据后再启动');
            }
          },
      isCredentialsValid: id.managed ? undefined : isPageCredentialsIntact,
      allowAutoResume,
      onAlert: (category, text) => {
        try { hooks.notify(category, text); } catch { /* notification failure never blocks engine */ }
      },
      log: line => hooks.log(`[aster-wick] ${line}`),
      ...(claims ? { l205Claims: claims } : {}),
      l205Check: async signal => {
        const ownLiveSyms = new Set(createdRef?.store.listActivePositions('live').map(p => p.symbol) ?? []);
        const blocked = await readVenueBinanceL205(binanceConnector, id.binanceBinding, ownLiveSyms, signal);
        if (claims) {
          for (const [sym, reason] of claims.localBlocked()) {
            if (!blocked.has(sym)) blocked.set(sym, reason);
          }
        }
        return { blocked };
      },
    });
    createdRef = created;
    return { engine: created, asterTrading };
  }

  async function stopActiveGeneration(): Promise<void> {
    generation += 1;
    genAbort?.abort();
    notifyWake();
    await generationDone.catch(() => undefined);
    if (pendingLock) {
      try { pendingLock.release(); } catch { /* ignore */ }
      pendingLock = null;
    }
  }

  async function setup(body: unknown): Promise<unknown> {
    if (shut) throw new ContractError(503, 'stopping', '服务正在停止');
    if (managed) throw new ContractError(409, 'managed', 'Aster 接针由服务器 config.json 托管，不能在页面修改或移除');
    if (mutating) throw new ContractError(409, 'busy', '上一次账户配置操作尚未结束，请稍后重试');
    if (stage === 'starting') throw new ContractError(409, 'initializing', 'Aster 接针正在初始化核对，请稍候几秒再试');

    const prevIdentity = activeIdentity;
    const prevFingerprint = activeFingerprint;
    const parsed = parseAsterWickSetup(body, currentConflicts(), {
      existingAsterUser: prevIdentity?.aster.user ?? null,
      now,
    });
    const nextIdentity = resolvePageIdentity(parsed);

    const nextAccount = { asterUser: nextIdentity.aster.user, binanceSource: nextIdentity.binanceSource, binanceAccountId: nextIdentity.binanceBinding.accountId };
    inspectUnsettledWickDb(dir, nextAccount);

    // Synchronous atomic deactivation guard (closes race with concurrent start/config/unwind)
    if (engine) {
      const check = engine.tryBeginDeactivate();
      if (!check.ok) {
        throw new ContractError(409, 'busy', check.reasons.join('；'));
      }
    }
    // A worker-thread engine checks and fences atomically on its own thread; `mutating` below holds off other
    // account operations while the answer is on its way.
    const workerToDeactivate = engine ? null : threadHandle;

    const restorePreviousIfIntact = () => {
      if (shut) return;
      if (prevIdentity && (prevIdentity.managed || (prevFingerprint !== null && credentialsFingerprintMatches(dir, prevFingerprint)))) {
        activeIdentity = prevIdentity;
        activeFingerprint = prevFingerprint;
        stage = 'starting';
        generation += 1;
      } else {
        activeIdentity = null;
        activeFingerprint = null;
        storedFileOnDisk = hasRawCredentialsFile(dir);
        stage = 'none';
      }
    };

    mutating = true;
    // Claim pending addresses & oil usage synchronously before any await (closes TOCTOU with MEV & oil switch)
    pendingAddresses = [nextIdentity.aster.user, nextIdentity.aster.signer];
    pendingUsesOil = nextIdentity.binanceSource === 'oil';
    let newLock: { release(): void } | null = null;
    try {
      if (workerToDeactivate) {
        const check = await workerToDeactivate.tryBeginDeactivate();
        if (!check.ok) throw new ContractError(409, 'busy', check.reasons.join('；'));
      }
      await stopActiveGeneration();
      if (shut) throw new ContractError(503, 'stopping', '服务正在停止');

      try {
        newLock = await acquireLocks(lockSpecs(nextIdentity));
      } catch (cause) {
        restorePreviousIfIntact();
        throw new ContractError(409, 'account_locked', `账户锁获取失败：${sanitizeErrorText(cause, 160)}`);
      }

      if (shut) {
        try { newLock.release(); } catch { /* ignore */ }
        newLock = null;
        throw new ContractError(503, 'stopping', '服务正在停止');
      }

      // Re-check cross-module conflicts synchronously after awaits (P1-2 TOCTOU defense)
      try {
        checkStoredCredentialsConflicts(parsed, currentConflicts());
        const ledger = inspectUnsettledWickDb(dir, nextAccount);
        // Save proven legacy ownership before a successful credential replacement clears the old runtime row.
        if (ledger.unsettled && !ledger.unreadable) openWickStore(dir, now, nextAccount, readLastAccount(dir)).close();
      } catch (cause) {
        try { newLock.release(); } catch { /* ignore */ }
        newLock = null;
        restorePreviousIfIntact();
        throw cause;
      }

      let nextFingerprint: CredentialsFileFingerprint;
      try {
        nextFingerprint = writeCredentials(dir, parsed);
      } catch (cause) {
        try { newLock.release(); } catch { /* ignore */ }
        newLock = null;
        restorePreviousIfIntact();
        throw new ContractError(500, 'storage', sanitizeErrorText(cause, 160));
      }

      writeLastAccount(dir, nextAccount);
      try {
        clearWickRuntimeState(dir);
      } catch (cause) {
        hooks.log(`aster-wick: 清理旧运行态失败：${sanitizeErrorText(cause, 140)}`);
      }
      // Fail-closed: generations spawned by page setup() NEVER auto-resume even if runtime state cleanup hit a transient lock
      nextGenAllowAutoResume = false;
      pendingLock = newLock;
      newLock = null;
      activeIdentity = nextIdentity;
      activeFingerprint = nextFingerprint;
      oilClaimsVerified = false;
      storedFileOnDisk = true;
      error = null;
      stage = 'starting';
      generation += 1;
      notifyWake();

      const actionLabel = prevIdentity ? '更换' : '配置';
      const bnDesc = nextIdentity.binanceSource === 'oil'
        ? `复用 oil Binance (${maskAccountId(nextIdentity.binanceBinding.accountId)})`
        : `独立 Binance (${maskAccountId(nextIdentity.binanceBinding.accountId)}, ${nextIdentity.binanceBinding.accountMode})`;
      hooks.log(`aster-wick: 页面已${actionLabel}专用账户 ${shortWallet(nextIdentity.aster.user)}，signer ${shortWallet(nextIdentity.aster.signer)}，对冲腿 ${bnDesc}`);
      try {
        hooks.notify(
          'aster-wick-progress',
          `【Aster 接针】页面已${actionLabel}专用账户 ${shortWallet(nextIdentity.aster.user)}（对冲腿：${bnDesc}）。当前为停止状态，需在页面手动启动影子观测或实盘`,
        );
      } catch { /* ignore */ }

      return views.state();
    } finally {
      if (newLock) {
        try { newLock.release(); } catch { /* ignore */ }
      }
      pendingAddresses = [];
      pendingUsesOil = false;
      mutating = false;
      notifyWake();
    }
  }

  async function reset(body: unknown): Promise<unknown> {
    if (shut) throw new ContractError(503, 'stopping', '服务正在停止');
    if (managed) throw new ContractError(409, 'managed', 'Aster 接针由服务器 config.json 托管，不能在页面修改或移除');
    if (mutating) throw new ContractError(409, 'busy', '上一次账户配置操作尚未结束，请稍后重试');
    if (stage === 'starting') throw new ContractError(409, 'initializing', 'Aster 接针正在初始化核对，请稍候几秒再试');

    const raw = exactSecretKeys(body, ['confirm']);
    const confirm = typeof raw.confirm === 'string' ? raw.confirm.trim().toLowerCase() : '';
    const prevIdentity = activeIdentity;
    if (prevIdentity) {
      if (confirm !== prevIdentity.aster.user.toLowerCase()) {
        throw new ContractError(400, 'confirm_required', '须带上当前 Aster 账户地址确认移除');
      }
    } else if (storedFileOnDisk) {
      if (confirm !== 'clear') {
        throw new ContractError(400, 'confirm_required', '须带上确认标记以清除已失效的凭据文件');
      }
    } else {
      throw new ContractError(409, 'not_setup', '尚未在页面配置 Aster 接针账户');
    }

    const ensureResetSafe = () => {
      const report = inspectUnsettledWickDb(dir);
      if (report.unsettled) throw new ContractError(409, 'busy', report.reasons.join('；'));
    };
    if (!engine && !threadHandle) ensureResetSafe();
    if (engine) {
      const check = engine.tryBeginDeactivate();
      if (!check.ok) {
        throw new ContractError(409, 'busy', check.reasons.join('；'));
      }
    }
    const workerToDeactivate = engine ? null : threadHandle;

    mutating = true;
    try {
      if (workerToDeactivate) {
        const check = await workerToDeactivate.tryBeginDeactivate();
        if (!check.ok) throw new ContractError(409, 'busy', check.reasons.join('；'));
      }
      await stopActiveGeneration();
      if (shut) throw new ContractError(503, 'stopping', '服务正在停止');
      ensureResetSafe();
      try {
        removeCredentials(dir);
      } catch (cause) {
        const msg = `删除凭据文件失败：${sanitizeErrorText(cause, 140)}`;
        error = msg;
        if (prevIdentity) stage = 'error';
        throw new ContractError(500, 'storage', msg);
      }
      try {
        clearWickRuntimeState(dir);
      } catch (cause) {
        hooks.log(`aster-wick: 移除凭据后清理运行态失败：${sanitizeErrorText(cause, 140)}`);
      }
      activeIdentity = null;
      activeFingerprint = null;
      storedFileOnDisk = false;
      error = null;
      crashLedgerCheck = false;
      // The ledger was proven settled above: nothing of the wick is left on the oil Binance account.
      oilArbiter?.clear();
      stage = 'none';
      const oldAddr = prevIdentity ? shortWallet(prevIdentity.aster.user) : '已失效凭据';
      hooks.log(`aster-wick: 页面已移除账户凭据（${oldAddr}）`);
      try {
        hooks.notify(
          'aster-wick-progress',
          `【Aster 接针】页面已移除专用账户凭据（${oldAddr}），凭据文件已从服务器删除`,
        );
      } catch { /* ignore */ }
      return views.state();
    } finally {
      mutating = false;
      notifyWake();
    }
  }

  const commandResolution = (cmd: WickCommandRecord | null, operation: string): TradeRequestResolution => {
    if (!cmd || cmd.operation !== operation) return { state: 'unknown' };
    if (cmd.state === 'rejected') {
      return { state: 'rejected', code: cmd.rejectionCode ?? 'precondition_failed' };
    }
    let value: unknown;
    try { value = JSON.parse(cmd.responseJson); } catch { value = undefined; }
    return {
      state: 'accepted',
      receipt: { acceptedAt: cmd.acceptedAt, reference: { kind: cmd.referenceKind, id: cmd.referenceId } },
      result: value !== undefined ? { state: 'available', value } : { state: 'unavailable' },
    };
  };

  /** Numbered-write lookup in the worker's ledger through a read-only connection (docs/aster-wick.md 18.3). */
  const workerCommandStatus = (operation: string, requestId: string, subject: string): TradeRequestResolution => {
    let reader: ReturnType<typeof openWickLedgerReader>;
    try { reader = openWickLedgerReader(dir); } catch { return { state: 'unavailable' }; }
    if (!reader) return { state: 'unavailable' };
    try {
      const cmd = reader.command(requestId);
      // Same caller check as WickEngine.command: a receipt bound to another session is not shown.
      const owned = cmd && (!cmd.sessionDigest || cmd.sessionDigest === wickSessionHash(subject)) ? cmd : null;
      return commandResolution(owned, operation);
    } catch {
      return { state: 'unavailable' };
    } finally {
      reader.close();
    }
  };

  const read = (onMain: (active: WickEngine) => unknown, op: WickWorkerRead, args: unknown[]): unknown => {
    const active = requireActive();
    return active.kind === 'main' ? onMain(active.engine) : active.thread.read(op, args);
  };
  const write = (onMain: (active: WickEngine) => Promise<unknown>, op: WickWorkerWrite, args: unknown[]): Promise<unknown> => {
    const active = requireActive();
    return active.kind === 'main' ? onMain(active.engine) : active.thread.write(op, args);
  };

  const views: AsterWickViews = {
    state: () => {
      if (engine) return { ...engine.stateView(), thread: 'main', workerLoopDelayMs: null, setup: setupView() };
      const mirror = threadHandle?.mirror;
      if (mirror) return { ...mirror.state, thread: 'worker', workerLoopDelayMs: mirror.loopDelayMs, setup: setupView() };
      return { setup: setupView() };
    },
    universe: () => read(e => e.universeView(), 'universe', []),
    history: opts => read(e => e.historyView(opts), 'history', [opts]),
    telemetry: (hours, mode) => read(e => e.telemetryView(hours, mode), 'telemetry', [hours, mode]),
    recordingSummary: hours => read(e => e.recordingSummaryView(hours), 'recordingSummary', [hours]),
    recordingSessions: limit => read(e => e.recordingSessionsView(limit), 'recordingSessions', [limit]),
    recordingExport: query => read(e => e.recordingExportView(query), 'recordingExport', [query]),
    positionOrders: (positionId, query) => read(e => e.positionOrdersView(positionId, query), 'positionOrders', [positionId, query]),
    saveConfig: (input, sessionId) => write(e => e.saveConfig(input, sessionId), 'saveConfig', [input, sessionId]),
    start: (input, sessionId) => write(e => e.start(input, sessionId), 'start', [input, sessionId]),
    pause: (input, sessionId) => write(e => e.pause(input, sessionId), 'pause', [input, sessionId]),
    stop: (input, sessionId) => write(e => e.stop(input, sessionId), 'stop', [input, sessionId]),
    emergencyCancel: (input, sessionId) => write(e => e.emergencyCancel(input, sessionId), 'emergencyCancel', [input, sessionId]),
    forceUnwindPosition: (input, sessionId) => write(e => e.forceUnwindPosition(input, sessionId), 'forceUnwindPosition', [input, sessionId]),
    dismissPosition: (input, sessionId) => write(e => e.dismissPosition(input, sessionId), 'dismissPosition', [input, sessionId]),
    setup,
    reset,
    tradeRequestStatus(operation, requestId, subject) {
      if (shut) return { state: 'unavailable' };
      if (engine) return commandResolution(engine.command(requestId, subject), operation);
      // The worker owns the ledger whenever a worker identity is active, also while it starts, drains or after a crash.
      if (activeIdentity && usesWorker(activeIdentity)) return workerCommandStatus(operation, requestId, subject);
      return { state: 'unavailable' };
    },
  };

  function usesWorker(_id: ResolvedIdentity): boolean {
    // Both Binance sources run on the worker (docs/aster-wick.md 22); there is no switch back to the main thread.
    if (options.engineThread === 'main') return false;
    if (options.spawnEngineWorker) return true;
    return !(options.createAster || options.createBinance || options.fetchImpl || options.connect || options.wsFactory
      || options.recordingSinkFactory || options.now);
  }

  async function runOneGeneration(id: ResolvedIdentity, myGen: number, ctx: RunContext): Promise<void> {
    const abort = new AbortController();
    genAbort = abort;
    let lock: { release(): void } | null = pendingLock;
    pendingLock = null;
    let created: WickEngine | null = null;
    let streamTask: Promise<void> | null = null;
    let bumpedSignerConcurrency = false;
    const genStopped = () => ctx.stopped() || shut || generation !== myGen || abort.signal.aborted;

    try {
      stage = 'starting';
      error = null;
      crashLedgerCheck = false;
      if (!lock) {
        lock = await acquireLocks(lockSpecs(id));
      }
      if (genStopped()) return;

      const allowAutoResume = nextGenAllowAutoResume;
      nextGenAllowAutoResume = true;
      if (id.binanceSource === 'oil') oilArbiter?.beginGeneration();
      else {
        oilArbiter?.clear();
        oilClaimsVerified = false;
      }
      if (!options.createAster && typeof source.asterClient.setSignerConcurrency === 'function') {
        source.asterClient.setSignerConcurrency(id.aster.signer, ASTER_WICK_SIGNER_CONCURRENCY);
        bumpedSignerConcurrency = true;
      }
      const built = buildEngineFor(id, allowAutoResume);
      created = built.engine;

      if (built.asterTrading) {
        const tradingRef = built.asterTrading;
        streamTask = runUserStream({
          client: source.asterClient,
          credentials: id.aster,
          accountId: id.aster.user,
          push: (acc, ev) => tradingRef.push(acc, ev),
          stopped: genStopped,
          pause: ms => pauseWithSignal(ms, abort.signal, ctx),
          ...(options.connect ? { connect: options.connect } : {}),
          now,
          log: line => hooks.log(`[aster-wick] ${line}`),
          onState: connected => {
            if (generation === myGen) streamConnected = connected;
          },
        }).catch(cause => {
          if (!genStopped()) hooks.log(`aster-wick: 用户流退出：${sanitizeErrorText(cause, 160)}`);
        });
      } else {
        streamConnected = true;
      }

      // Complete cold-start recovery BEFORE exposing engine to HTTP write routes
      await created.initialize(abort.signal);
      if (genStopped()) return;

      writeLastAccount(dir, {
        asterUser: id.aster.user,
        binanceSource: id.binanceSource,
        binanceAccountId: id.binanceBinding.accountId,
      });
      arbiterFor(id)?.ready(created.adoptForcedClaims());
      if (id.binanceSource === 'oil') oilClaimsVerified = true;
      engine = created;
      stage = 'ready';
      await created.runLoop({
        stopped: genStopped,
        pause: ms => pauseWithSignal(ms, abort.signal, ctx),
        notReady: ctx.notReady,
      });
    } catch (cause) {
      if (!genStopped()) {
        const msg = sanitizeErrorText(cause, 200);
        error = msg;
        stage = 'error';
        hooks.log(`aster-wick: 模块运行失败，已降级停用（不影响主服务）：${msg}`);
        try {
          hooks.notify('aster-wick-fault', `【Aster 接针不可用】初始化或数据库失败，仅本模块降级停用：${msg.slice(0, 160)}`);
        } catch { /* ignore */ }
      }
    } finally {
      abort.abort();
      if (genAbort === abort) genAbort = null;
      if (engine === created) engine = null;
      streamConnected = false;
      if (created) {
        try { await created.drain(); } catch { /* ignore */ }
      }
      const endedArbiter = arbiterFor(id);
      if (endedArbiter) shrinkClaimsToLedger(endedArbiter);
      if (streamTask) {
        await streamTask.catch(() => undefined);
      }
      if (bumpedSignerConcurrency) {
        if (typeof source.asterClient.resetSignerConcurrency === 'function') {
          source.asterClient.resetSignerConcurrency(id.aster.signer);
        } else if (typeof source.asterClient.setSignerConcurrency === 'function') {
          source.asterClient.setSignerConcurrency(id.aster.signer, 1);
        }
      }
      if (lock) {
        try { lock.release(); } catch { /* ignore */ }
      }
    }
  }

  /**
   * One generation on the engine worker thread (dedicated Binance identity, docs/aster-wick.md 18). The worker owns the
   * engine, the user stream and the ledger writer; this side holds the account locks, forwards calls once the worker
   * reports `ready`, and after the worker ends tells a drained exit from a crash, cancelling the account's orders itself
   * after a crash.
   */
  async function runWorkerGeneration(id: ResolvedIdentity, myGen: number, ctx: RunContext): Promise<void> {
    const abort = new AbortController();
    genAbort = abort;
    let lock: { release(): void } | null = pendingLock;
    pendingLock = null;
    let thread: WickEngineThread | null = null;
    const genStopped = () => ctx.stopped() || shut || generation !== myGen || abort.signal.aborted;

    try {
      stage = 'starting';
      error = null;
      crashLedgerCheck = false;
      if (!lock) {
        lock = await acquireLocks(lockSpecs(id));
      }
      if (genStopped()) return;

      const allowAutoResume = nextGenAllowAutoResume;
      nextGenAllowAutoResume = true;
      const arbiter = arbiterFor(id);
      if (arbiter) arbiter.beginGeneration();
      else {
        oilArbiter?.clear();
        oilClaimsVerified = false;
      }
      const spawned = (options.spawnEngineWorker ?? spawnWickWorker)({
        kind: WICK_WORKER_KIND,
        dataDir: dir,
        asterAccountName: id.asterAccountName,
        aster: id.aster,
        // The oil credentials, like the dedicated ones, cross only in workerData (L207/L211, 22.2 item 9).
        binanceSource: id.binanceSource,
        binanceBinding: id.binanceBinding,
        binanceCredentials: id.binanceCredentials,
        managed: id.managed,
        credentialsFingerprint: id.managed ? null : activeFingerprint,
        allowAutoResume,
        signerConcurrency: ASTER_WICK_SIGNER_CONCURRENCY,
      });
      // Rate-limit cooldowns cross in both directions (docs/aster-wick.md 18.4): each thread has its own budget.
      const mainBudget = source.asterClient.requestBudget as Partial<Pick<RequestBudget, 'cooldown' | 'state'>> | undefined;
      let cooldownSeen = 0;
      const started: WickEngineThread = new WickEngineThread(spawned, {
        log: hooks.log,
        notify: (category, text) => {
          try { hooks.notify(category, text); } catch { /* notification failure never blocks engine */ }
        },
        // Same synchronous step as the arbiter taking the generation's claims (22.2 item 6): no moment is `ready` with
        // empty claims. Write routes open only now, after the worker's cold-start reconciliation.
        onReady: () => {
          if (genStopped() || currentThread !== started) return;
          try {
            writeLastAccount(dir, {
              asterUser: id.aster.user,
              binanceSource: id.binanceSource,
              binanceAccountId: id.binanceBinding.accountId,
            });
          } catch (cause) {
            hooks.log(`aster-wick: 记录最近使用的账户失败：${sanitizeErrorText(cause, 140)}`);
          }
          if (id.binanceSource === 'oil') oilClaimsVerified = true;
          threadHandle = started;
          stage = 'ready';
        },
        cooldown: (until, reason) => {
          if (typeof mainBudget?.cooldown !== 'function') return;
          const left = until - Date.now();
          if (left <= 0) return;
          const tag = `Aster 接针工作线程限流：${reason}`;
          mainBudget.cooldown(left, tag);
          // Mark as known on the worker only what came from it: a longer main-thread cooldown not yet forwarded still
          // goes out on the next check.
          const after = mainBudget.state?.();
          cooldownSeen = Math.max(cooldownSeen, after && after.reason === tag && after.coolingUntil !== null ? after.coolingUntil : until);
        },
      }, arbiter ? { claims: arbiter, ...(options.l205PushMs ? { l205PushMs: options.l205PushMs } : {}) } : {});
      const forwardCooldown = (): void => {
        if (typeof mainBudget?.state !== 'function') return;
        const { coolingUntil, reason } = mainBudget.state();
        if (coolingUntil === null || coolingUntil <= cooldownSeen) return;
        cooldownSeen = coolingUntil;
        started.cooldown(coolingUntil, reason ?? '执行进程 Aster 请求限流');
      };
      thread = started;
      currentThread = started;
      while (!started.hasExited && !genStopped()) {
        forwardCooldown();
        await Promise.race([started.exited, pauseWithSignal(1_000, abort.signal, ctx)]);
      }
    } catch (cause) {
      if (!genStopped()) {
        const msg = sanitizeErrorText(cause, 200);
        error = msg;
        stage = 'error';
        hooks.log(`aster-wick: 模块运行失败，已降级停用（不影响主服务）：${msg}`);
        try {
          hooks.notify('aster-wick-fault', `【Aster 接针不可用】初始化或数据库失败，仅本模块降级停用：${msg.slice(0, 160)}`);
        } catch { /* ignore */ }
      }
    } finally {
      abort.abort();
      if (genAbort === abort) genAbort = null;
      if (thread) {
        thread.stop();
        // Re-read on every poll: a service stop that begins during a page stop or rebind shortens the wait.
        const waitFrom = Date.now();
        const exitBy = () => Math.min(
          waitFrom + (options.workerExitWaitMs ?? WORKER_EXIT_WAIT_MS),
          shutdownBy(options.shutdownWorkerExitWaitMs ?? SHUTDOWN_WORKER_EXIT_WAIT_MS),
        );
        while (!thread.hasExited && Date.now() < exitBy()) {
          const step = Math.max(1, Math.min(EXIT_POLL_MS, exitBy() - Date.now()));
          await Promise.race([thread.exited, new Promise(resolve => setTimeout(resolve, step))]);
        }
        const exit = await thread.waitExit(0);
        if (threadHandle === thread) threadHandle = null;
        if (currentThread === thread) currentThread = null;
        const endedArbiter = arbiterFor(id);
        // A drained exit cancelled its orders: the claims shrink to what the ledger still has open. After a crash they
        // stay frozen until the cleanup re-checked zero Aster orders (22.2 item 8).
        if (exit.controlled && endedArbiter) shrinkClaimsToLedger(endedArbiter);
        if (!exit.controlled) {
          // Whatever stopped the generation, a worker that died without draining may have left live orders behind.
          const { summary, clean } = await cleanUpAfterCrash(id, thread, exit);
          if (clean && endedArbiter) shrinkClaimsToLedger(endedArbiter);
          if (generation === myGen && !shut) {
            error = summary;
            stage = 'error';
          }
        } else if (exit.failedMessage !== null && generation === myGen && !shut && !ctx.stopped()) {
          const msg = exit.failedMessage;
          error = msg;
          stage = 'error';
          hooks.log(`aster-wick: 模块运行失败，已降级停用（不影响主服务）：${msg}`);
          try {
            hooks.notify('aster-wick-fault', `【Aster 接针不可用】初始化或数据库失败，仅本模块降级停用：${msg.slice(0, 160)}`);
          } catch { /* ignore */ }
        }
      }
      if (lock) {
        try { lock.release(); } catch { /* ignore */ }
      }
    }
  }

  /**
   * After a worker crash (docs/aster-wick.md 18.5): cancel every open order of the dedicated Aster account from the
   * main thread, alert, and leave the module stopped. Returns the outcome for the page's error line.
   */
  async function cleanUpAfterCrash(id: ResolvedIdentity, thread: WickEngineThread, exit: WickWorkerExit): Promise<{ summary: string; clean: boolean }> {
    const why = exit.terminated
      ? '停止时未在限时内退出，已强制结束'
      : exit.error ? sanitizeErrorText(exit.error, 120) : `退出码 ${exit.code}`;
    crashCleanup = `Aster 接针工作线程异常退出（${why}），正在撤销专用账户挂单`;
    crashLedgerCheck = true;
    hooks.log(`aster-wick: ${crashCleanup}`);
    try {
      const { text: outcome, clean } = await cancelAccountOrders(id, thread.mirror?.orderSymbols ?? []);
      const summary = `工作线程异常退出（${why}），${outcome}`;
      hooks.log(`aster-wick: ${summary}`);
      try {
        hooks.notify('aster-wick-fault', `【Aster 接针加急】${summary}。在途 Binance 对冲与两边持仓未自动处理，模块已停用，请立即核对持仓后在页面重新启用`);
      } catch { /* ignore */ }
      return { summary, clean };
    } finally {
      crashCleanup = null;
    }
  }

  /**
   * Cancels all open orders of the dedicated Aster account symbol by symbol, bounded in attempts and total time (L206).
   * `clean` is true only when the re-check listed no open order at all.
   */
  async function cancelAccountOrders(id: ResolvedIdentity, known: readonly string[]): Promise<{ text: string; clean: boolean }> {
    const user = id.aster.user;
    // One deadline covers listing, cancelling and the re-check. A service stop (now or later) cuts it to a fixed time
    // after the stop; past that nothing more is sent, so the stop ends inside systemd's stop timeout.
    const startedAt = Date.now();
    const stopBy = () => shutdownBy(options.shutdownTotalMs ?? SHUTDOWN_TOTAL_MS);
    const deadline = () => Math.min(startedAt + (options.crashCancelDeadlineMs ?? CRASH_CANCEL_DEADLINE_MS), stopBy());
    const pastStop = () => Date.now() >= stopBy();
    const callTimeout = () => {
      const left = Math.min(CRASH_CALL_TIMEOUT_MS, deadline() - Date.now());
      return stopAt === null ? Math.max(CRASH_CALL_MIN_MS, left) : Math.max(1, Math.min(left, stopBy() - Date.now()));
    };
    const symbols = new Set(known.map(symbol => symbol.toUpperCase()));
    try {
      const reader = openWickLedgerReader(dir);
      if (reader) {
        try { for (const symbol of reader.liveOrderSymbols()) symbols.add(symbol); } finally { reader.close(); }
      }
    } catch (cause) {
      hooks.log(`aster-wick: 崩溃后读取本地挂单账本失败：${sanitizeErrorText(cause, 140)}`);
    }
    const api: Pick<EngineAsterApi, 'allOpenOrdersDetailed' | 'cancelAllOpenOrders'> = options.createAster
      ? options.createAster(id.aster)
      : new AsterTradingConnector({
          client: source.asterClient,
          credentials: accountId => {
            if (accountId.toLowerCase() !== user.toLowerCase()) {
              throw new Error(`Aster 接针连接器拒绝访问非专用账户 ***${accountId.slice(-4)}`);
            }
            return id.aster;
          },
          now,
        });
    const openSymbols = async (): Promise<string[]> => {
      const rows = await api.allOpenOrdersDetailed(user, { signal: AbortSignal.timeout(callTimeout()) });
      return [...new Set(rows.map(row => row.symbol.toUpperCase()))];
    };
    let venueListed = true;
    try {
      if (pastStop()) throw new Error('服务停止时限已到');
      for (const symbol of await openSymbols()) symbols.add(symbol);
    } catch (cause) {
      venueListed = false;
      hooks.log(`aster-wick: 崩溃后读取 Aster 挂单失败，按镜像与本地账本撤单：${sanitizeErrorText(cause, 140)}`);
    }

    const bumped = !options.createAster && typeof source.asterClient.setSignerConcurrency === 'function';
    if (bumped) source.asterClient.setSignerConcurrency(id.aster.signer, ASTER_WICK_SIGNER_CONCURRENCY);
    const delays = options.crashCancelRetryDelaysMs ?? CRASH_CANCEL_RETRY_DELAYS_MS;
    const failed: string[] = [];
    const cancelOnce = async (symbol: string, label: string): Promise<boolean> => {
      try {
        if (!api.cancelAllOpenOrders) throw new Error('连接器不支持整币撤单');
        await api.cancelAllOpenOrders(user, symbol, { signal: AbortSignal.timeout(callTimeout()), beforeSend: () => undefined });
        return true;
      } catch (cause) {
        hooks.log(`aster-wick: 崩溃后${label} ${symbol} 挂单失败：${sanitizeErrorText(cause, 140)}`);
        return false;
      }
    };
    const cancelSymbol = async (symbol: string): Promise<boolean> => {
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        if (attempt > 0) {
          const wait = Math.min(delays[attempt - 1]!, deadline() - Date.now());
          if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
        }
        // Outside a service stop the first attempt always goes out, even past the deadline; retries are cut off.
        if (pastStop() || (attempt > 0 && deadline() - Date.now() <= 0)) return false;
        if (await cancelOnce(symbol, `撤销（第 ${attempt + 1} 次）`)) return true;
      }
      return false;
    };
    let remaining: string[] | null = null;
    let recheck = '复核挂单读取失败';
    const recancelled: string[] = [];
    const recancelFailed: string[] = [];
    try {
      const queue = [...symbols];
      await Promise.all(Array.from({ length: Math.min(ASTER_WICK_SIGNER_CONCURRENCY, queue.length) }, async () => {
        for (let symbol = queue.shift(); symbol !== undefined; symbol = queue.shift()) {
          if (!(await cancelSymbol(symbol))) failed.push(symbol);
        }
      }));
      if (pastStop()) {
        recheck = '服务停止时限已到，未复核挂单';
      } else {
        try { remaining = await openSymbols(); } catch { remaining = null; }
        // Orders the re-check still lists (placed while the first round ran, or a cancel that did not take): one more
        // cancel each while the deadline lasts, still at the raised signer concurrency.
        if (remaining?.length && deadline() - Date.now() > 0) {
          await Promise.all(remaining.map(async symbol => {
            if (pastStop()) { recancelFailed.push(symbol); return; }
            (await cancelOnce(symbol, '复核补撤') ? recancelled : recancelFailed).push(symbol);
          }));
        }
      }
    } finally {
      if (bumped) {
        if (typeof source.asterClient.resetSignerConcurrency === 'function') source.asterClient.resetSignerConcurrency(id.aster.signer);
        else source.asterClient.setSignerConcurrency(id.aster.signer, 1);
      }
    }
    const parts = [symbols.size ? `已撤销 ${symbols.size - failed.length}/${symbols.size} 个标的的挂单` : '未发现需要撤销的挂单'];
    if (!venueListed) parts.push('撤单前未能读取 Aster 挂单列表（按镜像与本地账本）');
    if (failed.length) parts.push(`${failed.sort().join('、')} 撤单失败或未发出`);
    parts.push(remaining === null ? recheck : remaining.length ? `复核仍有挂单：${remaining.join('、')}` : '复核无剩余挂单');
    if (recancelled.length) parts.push(`已补撤 ${recancelled.sort().join('、')}，请到交易所确认`);
    if (recancelFailed.length) parts.push(`${recancelFailed.sort().join('、')} 补撤失败`);
    return { text: parts.join('，'), clean: remaining !== null && remaining.length === 0 };
  }

  async function loop(ctx: RunContext): Promise<void> {
    try {
      while (!ctx.stopped() && !shut) {
        const myGen = generation;
        const id = activeIdentity;
        if (!id || stage === 'error' || mutating) {
          await new Promise<void>(resolve => {
            wakeLoop = resolve;
            void ctx.pause(5_000).then(() => {
              if (wakeLoop === resolve) wakeLoop = null;
              resolve();
            });
          });
          continue;
        }
        let markDone!: () => void;
        generationDone = new Promise<void>(resolve => { markDone = resolve; });
        try {
          await (usesWorker(id) ? runWorkerGeneration(id, myGen, ctx) : runOneGeneration(id, myGen, ctx));
        } finally {
          markDone();
        }
      }
    } finally {
      markStopping();
      genAbort?.abort();
      if (pendingLock) {
        try { pendingLock.release(); } catch { /* ignore */ }
        pendingLock = null;
      }
    }
  }

  function beginStop(): void {
    markStopping();
    genAbort?.abort();
    engine?.beginStop();
    currentThread?.stop();
    notifyWake();
  }

  function drain(): Promise<void> {
    if (drainPromise) return drainPromise;
    drainPromise = (async () => {
      beginStop();
      await generationDone.catch(() => undefined);
      if (engine) {
        await engine.drain().catch(() => undefined);
        engine = null;
      }
      if (pendingLock) {
        try { pendingLock.release(); } catch { /* ignore */ }
        pendingLock = null;
      }
    })();
    return drainPromise;
  }

  function busyReasons(): string[] {
    if (engine) return engine.busy();
    if (crashCleanup) return [crashCleanup];
    if (threadHandle) return threadHandle.mirror?.busy ?? ['Aster 接针工作线程状态未知'];
    if (mutating) return ['Aster 接针正在变更账户配置'];
    if (crashLedgerCheck) return crashLedgerBlockers();
    return [];
  }

  return {
    views,
    loop,
    beginStop,
    drain,
    engine: () => engine,
    busy: busyReasons,
    busySymbols: () => {
      const set = engine ? engine.busySymbols() : threadHandle?.mirror ? new Set(threadHandle.mirror.busySymbols) : new Set<string>();
      // On the oil Binance account the arbiter's holdings decide (docs/aster-wick.md 22.2 item 6); they stay frozen
      // after a crash or failure until the ledger says what is still open.
      if (oilArbiter && (activeIdentity?.binanceSource === 'oil' || pendingUsesOil)) {
        for (const symbol of oilArbiter.heldSymbols()) set.add(symbol);
      }
      return set;
    },
    usesOilBinance: () => activeIdentity?.binanceSource === 'oil' || pendingUsesOil,
    isStarting: () => stage === 'starting' || mutating,
    isStartingOrDegraded: () => stage === 'starting' || mutating || stage === 'error',
    isStartingOrUnverified: () => stage === 'starting' || mutating || (stage === 'error' && !oilClaimsVerified),
    oilSwitchBlockers: () => {
      if (mutating && pendingUsesOil) {
        return ['Aster 接针正在配置复用 oil 的 Binance 账户，请稍候再试'];
      }
      if (!activeIdentity || activeIdentity.binanceSource !== 'oil') return [];
      const lead = activeIdentity.managed
        ? 'Aster 接针（config.json 托管）正在复用 oil 的 Binance 账户，请先从配置中移除 asterWick 或改为独立 Binance 账户后再关闭执行账户'
        : 'Aster 接针正在复用 oil 的 Binance 账户，请先在「Aster 接针」页停止并移除账户（或切换为独立 Binance 账户）后再关闭执行账户';
      const details = busyReasons();
      return [lead, ...(details.length ? details : stage === 'starting' ? ['Aster 接针正在初始化核对'] : [])];
    },
    asterWalletAddresses: () => [...new Set([
      ...(activeIdentity ? [activeIdentity.aster.user, activeIdentity.aster.signer] : []),
      ...pendingAddresses,
    ])],
  };
}
