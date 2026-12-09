// Always-mounted lifecycle manager for aster-wick (docs/aster-wick.md), modeled on src/service/mev.ts.
// Supports both config.json managed credentials (precedence) and page-saved aster-wick-credentials.json
// with dynamic hot-enable, hot-reconfigure, hot-remove, per-generation user stream, and host account locks.
import type { DatabaseSync } from 'node:sqlite';
import type { AsterClient, AsterCredentials } from '../aster/client.ts';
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
import { WickEngine, type EngineAsterApi, type WickStateView } from '../aster-wick/engine.ts';
import type { WickRecordingSinkFactory } from '../aster-wick/recorder.ts';
import type { WickRecordingExportQuery } from '../aster-wick/recording-store.ts';
import { clearWickRuntimeState, openWickStore } from '../aster-wick/store.ts';
import type { WebSocketFactory } from '../aster-wick/binance-feed.ts';
import { readLocalBinanceL205 } from '../aster-wick/scanner.ts';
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
import { sanitizeErrorText, type WickMode } from '../aster-wick/types.ts';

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
  /** Executor SQLite DB for readLocalBinanceL205 (read only when binanceSource === 'oil'). */
  executorDb: DatabaseSync;
}

const ASTER_WICK_SIGNER_CONCURRENCY = 4;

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

export interface AsterWickViews {
  state(): (WickStateView & { setup: AsterWickSetupView }) | { setup: AsterWickSetupView };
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

  let generation = 0;
  let genAbort: AbortController | null = null;
  let generationDone: Promise<void> = Promise.resolve();
  let pendingLock: { release(): void } | null = null;
  let pendingAddresses: readonly string[] = [];
  let pendingUsesOil = false;
  let nextGenAllowAutoResume = true;
  let shut = false;
  let mutating = false;
  let wakeLoop: (() => void) | null = null;
  let drainPromise: Promise<void> | null = null;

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
    if (engine) return engine.deactivationBlockers();
    return [];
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
      engineHalted: engine?.isHalted() ?? false,
      error: effectiveError,
      updatedAt: activeIdentity?.updatedAt ?? null,
    };
  }

  function requireEngine(): WickEngine {
    if (shut) throw new ContractError(503, 'stopping', '服务正在停止');
    if (engine) return engine;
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
    const binanceAccKey = accountKey(id.binanceBinding);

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
      ...(id.binanceSource === 'oil'
        ? {
            readLocalL205Blocked: () => new Set([
              ...readLocalBinanceL205(source.executorDb, binanceAccKey).keys(),
              ...(source.peerBusySymbols ? source.peerBusySymbols() : []),
            ]),
          }
        : {}),
      l205Check: async signal => {
        const blocked = new Map<string, string>();
        const ownLiveSyms = new Set(createdRef?.store.listActivePositions('live').map(p => p.symbol) ?? []);
        if (binanceConnector.nativePositions) {
          const snap = await binanceConnector.nativePositions(id.binanceBinding, { signal });
          for (const pos of snap.positions) {
            const sym = pos.symbol.toUpperCase();
            if (!ownLiveSyms.has(sym)) {
              blocked.set(sym, `Binance 账户已有外部持仓（${pos.side === 'long' ? '多' : '空'} ${pos.quantity}），按 L205 隔离跳过`);
            }
          }
        }
        if (binanceConnector.allOpenOrderSymbols) {
          const openSyms = await binanceConnector.allOpenOrderSymbols(id.binanceBinding, { signal });
          for (const symRaw of openSyms) {
            const sym = symRaw.toUpperCase();
            if (!ownLiveSyms.has(sym) && !blocked.has(sym)) {
              blocked.set(sym, 'Binance 账户已有外部未成交委托（含普通挂单或条件单），按 L205 隔离跳过');
            }
          }
        }
        if (id.binanceSource === 'oil') {
          const localBlocked = readLocalBinanceL205(source.executorDb, binanceAccKey);
          for (const [sym, reason] of localBlocked) {
            if (!blocked.has(sym)) blocked.set(sym, reason);
          }
          if (source.peerBusySymbols) {
            for (const sym of source.peerBusySymbols()) {
              if (!blocked.has(sym)) blocked.set(sym, '同 Binance 账户的其他实盘模块正在对冲或挂单（L205 隔离）');
            }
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
    if (!engine) ensureResetSafe();
    if (engine) {
      const check = engine.tryBeginDeactivate();
      if (!check.ok) {
        throw new ContractError(409, 'busy', check.reasons.join('；'));
      }
    }

    mutating = true;
    try {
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

  const views: AsterWickViews = {
    state: () => (engine ? { ...engine.stateView(), setup: setupView() } : { setup: setupView() }),
    universe: () => requireEngine().universeView(),
    history: opts => requireEngine().historyView(opts),
    telemetry: (hours, mode) => requireEngine().telemetryView(hours, mode),
    recordingSummary: hours => requireEngine().recordingSummaryView(hours),
    recordingSessions: limit => requireEngine().recordingSessionsView(limit),
    recordingExport: query => requireEngine().recordingExportView(query),
    positionOrders: (positionId, query) => requireEngine().positionOrdersView(positionId, query),
    saveConfig: (input, sessionId) => requireEngine().saveConfig(input, sessionId),
    start: (input, sessionId) => requireEngine().start(input, sessionId),
    pause: (input, sessionId) => requireEngine().pause(input, sessionId),
    stop: (input, sessionId) => requireEngine().stop(input, sessionId),
    emergencyCancel: (input, sessionId) => requireEngine().emergencyCancel(input, sessionId),
    forceUnwindPosition: (input, sessionId) => requireEngine().forceUnwindPosition(input, sessionId),
    dismissPosition: (input, sessionId) => requireEngine().dismissPosition(input, sessionId),
    setup,
    reset,
    tradeRequestStatus(operation, requestId, subject) {
      if (shut || !engine) return { state: 'unavailable' };
      const cmd = engine.command(requestId, subject);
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
    },
  };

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
      if (!lock) {
        lock = await acquireLocks(lockSpecs(id));
      }
      if (genStopped()) return;

      const allowAutoResume = nextGenAllowAutoResume;
      nextGenAllowAutoResume = true;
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
          await runOneGeneration(id, myGen, ctx);
        } finally {
          markDone();
        }
      }
    } finally {
      shut = true;
      genAbort?.abort();
      if (pendingLock) {
        try { pendingLock.release(); } catch { /* ignore */ }
        pendingLock = null;
      }
    }
  }

  function beginStop(): void {
    shut = true;
    genAbort?.abort();
    engine?.beginStop();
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

  return {
    views,
    loop,
    beginStop,
    drain,
    engine: () => engine,
    busy: () => {
      if (engine) return engine.busy();
      if (mutating) return ['Aster 接针正在变更账户配置'];
      return [];
    },
    busySymbols: () => (engine ? engine.busySymbols() : new Set()),
    usesOilBinance: () => activeIdentity?.binanceSource === 'oil' || pendingUsesOil,
    isStarting: () => stage === 'starting' || mutating,
    isStartingOrDegraded: () => stage === 'starting' || mutating || stage === 'error',
    oilSwitchBlockers: () => {
      if (mutating && pendingUsesOil) {
        return ['Aster 接针正在配置复用 oil 的 Binance 账户，请稍候再试'];
      }
      if (!activeIdentity || activeIdentity.binanceSource !== 'oil') return [];
      const lead = activeIdentity.managed
        ? 'Aster 接针（config.json 托管）正在复用 oil 的 Binance 账户，请先从配置中移除 asterWick 或改为独立 Binance 账户后再关闭执行账户'
        : 'Aster 接针正在复用 oil 的 Binance 账户，请先在「Aster 接针」页停止并移除账户（或切换为独立 Binance 账户）后再关闭执行账户';
      return [
        lead,
        ...(engine ? engine.busy() : stage === 'starting' ? ['Aster 接针正在初始化核对'] : []),
      ];
    },
    asterWalletAddresses: () => [...new Set([
      ...(activeIdentity ? [activeIdentity.aster.user, activeIdentity.aster.signer] : []),
      ...pendingAddresses,
    ])],
  };
}
