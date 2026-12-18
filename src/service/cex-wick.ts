// Always-mounted lifecycle manager for cex-wick (Gate + Bitget -> Binance, docs/cex-wick.md).
// Supports optional config.json `cexWick` block (precedence) and page-saved `cex-wick-credentials.json`
// with hot-enable/reconfigure/remove, Bitget platform reuse + L205 bidir arbiter + beforeChange guard,
// host account locks for dedicated credentials, worker-thread isolation, and post-crash multi-venue cleanup.
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { VenueConnector } from '../connector.ts';
import { accountKey, ContractError, exactSecretKeys, type AccountBinding } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import type { BitgetKey, BitgetSignedGet } from '../live/bitget-account.ts';
import { BITGET_ACCOUNT_FILE, verifyBitgetAccount as defaultVerifyBitgetAccount, BitgetAccountDenied } from '../live/bitget-account.ts';
import type { BitgetMarket } from '../live/bitget-market.ts';
import type { BitgetCredentials } from '../live/bitget-signing.ts';
import { createBinanceConnector } from '../live/binance.ts';
import { holdAccountLocks } from '../live/setup.ts';
import type { LiveCredentials } from '../live/values.ts';
import type { TradeRequestResolution } from '../trade-request.ts';
import { readLocalVenueL205, readCatchVenueRemoteL205, readVenueBinanceL205, type L205ExclusionResult } from '../cex-wick/scanner.ts';
import { venueSymbolKey, type CatchVenueId, type VenueSymbolKey } from '../cex-wick/venues/types.ts';
import { createBitgetVenueAdapter } from '../cex-wick/venues/bitget-adapter.ts';
import { createGateVenueAdapter } from '../cex-wick/venues/gate-adapter.ts';
import { GateAccountDenied, verifyGateAccount as defaultVerifyGateAccount, type GateCredentials } from '../cex-wick/venues/gate-rest.ts';
import type { CatchVenueAdapter } from '../cex-wick/venues/types.ts';
import type { WebSocketFactory } from '../cex-wick/binance-feed.ts';
import type { WickL205Claims } from '../cex-wick/claims.ts';
import { WickEngine, wickSessionHash, type WickStateView } from '../cex-wick/engine.ts';
import { verifySharedBinanceMode } from '../cex-wick/hedger.ts';
import type { CexWickThreadView, CexWickViews } from '../cex-wick/http.ts';
import type { WickRecordingSinkFactory } from '../cex-wick/recorder.ts';
import { WickRecordingReader } from '../cex-wick/recording-reader.ts';
import { recordingDbPath } from '../cex-wick/recording-store.ts';
import {
  checkStoredCredentialsConflicts,
  cleanCredentialsTemps,
  credentialsFingerprintMatches,
  credentialsToWickAccount,
  fileFingerprintMatches,
  finalizeCexWickSetup,
  hasRawCredentialsFile,
  inspectLegacyAsterWickDb,
  inspectUnsettledWickDb,
  maskAccountId,
  parseCexWickSetupDraft,
  readCredentialsWithFingerprint,
  readFileFingerprint,
  readLastAccount,
  removeCredentials,
  setupConfirmToken,
  setupPublicConfirmToken,
  writeCredentials,
  writeLastAccount,
  type CexWickBinanceMode,
  type CexWickSetupConflicts,
  type CexWickSetupStage,
  type CexWickSetupView,
  type CexWickStoredCredentials,
  type CredentialsFileFingerprint,
  type UnsettledDbReport,
} from '../cex-wick/setup.ts';
import { clearWickRuntimeState, openWickLedgerReader, openWickStore } from '../cex-wick/store.ts';
import { sanitizeErrorText, type VenueSourceKind, type WickCommandRecord, type WickMode } from '../cex-wick/types.ts';
import { WICK_WORKER_KIND, type LoopDelayMs, type WickWorkerRead, type WickWorkerWrite } from '../cex-wick/worker-protocol.ts';
import { WickClaimArbiter, type WickHeldSymbolsByVenue, type WickPlatformL205Arbiter, type WickQuotaBudgetSpec } from './cex-wick-claims.ts';
import type { CexWickServiceConfig } from './cex-wick-config.ts';
import { WickEngineThread, spawnWickWorker, type SpawnWickWorker, type WickWorkerExit } from './cex-wick-thread.ts';

export interface CexWickSource {
  config?: CexWickServiceConfig;
  managedGateCredentials?: GateCredentials;
  managedBitgetCredentials?: BitgetCredentials;
  managedBinanceCredentials?: LiveCredentials;
  oilBinanceBinding?: AccountBinding;
  oilBinanceCredentials?: LiveCredentials;
  /** Platform Bitget (`bitget-account.json`) credentials when native-spread Bitget account is configured. */
  platformBitgetCredentials?: () => BitgetKey | null;
  bitgetSignedGet?: BitgetSignedGet;
  bitgetMarket?: BitgetMarket;
  /** Dynamic other Binance API keys (e.g. oil Binance) for duplicate-key guard. */
  otherBinanceApiKeys?: () => readonly string[];
  /** Dynamic other Gate identities (e.g. native-spread Gate account) for strict mutual exclusion. */
  otherGateIdentities?: () => readonly { apiKey?: string; userId?: string }[];
  /** Peer modules sharing the oil Binance account (e.g. Apyx STRCUSDT hedger). */
  peerBusySymbols?: () => ReadonlySet<string>;
  /** Platform-wide L205 arbiter unifying all 8 execution domains. */
  platformL205Arbiter?: WickPlatformL205Arbiter;
  executorDb: DatabaseSync;
}

const WORKER_EXIT_WAIT_MS = 30_000;
const CRASH_CANCEL_RETRY_DELAYS_MS = [1_000, 3_000] as const;
const CRASH_CANCEL_DEADLINE_MS = 45_000;
const CRASH_CALL_TIMEOUT_MS = 8_000;
const SHUTDOWN_WORKER_EXIT_WAIT_MS = 10_000;
const SHUTDOWN_TOTAL_MS = 15_000;
const CRASH_CALL_MIN_MS = 500;
const EXIT_POLL_MS = 250;
const VERIFY_TIMEOUT_MS = 20_000;

export interface CexWickOptions {
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  wsFactory?: WebSocketFactory;
  locks?: typeof holdAccountLocks;
  now?: () => number;
  verifyGateAccount?: (creds: GateCredentials, signal: AbortSignal) => Promise<{ userId: string }>;
  verifyBitgetAccount?: (creds: BitgetCredentials, signal: AbortSignal) => Promise<{ userId: string; warnings?: string[] }>;
  createAdapters?: (id: ResolvedIdentity | null) => Partial<Record<CatchVenueId, CatchVenueAdapter>>;
  createBinance?: (creds: LiveCredentials | null) => VenueConnector;
  recordingSinkFactory?: (retentionMs: number) => WickRecordingSinkFactory;
  engineThread?: 'auto' | 'main';
  spawnEngineWorker?: SpawnWickWorker;
  workerExitWaitMs?: number;
  shutdownWorkerExitWaitMs?: number;
  shutdownTotalMs?: number;
  crashCancelRetryDelaysMs?: readonly number[];
  crashCancelDeadlineMs?: number;
  l205PushMs?: number;
}

export interface CexWickHooks {
  log: (line: string) => void;
  notify: (category: 'cex-wick-fault' | 'cex-wick-progress', text: string) => void;
}

export interface ResolvedVenueIdentity<Cred> {
  accountName: string;
  source: VenueSourceKind;
  accountId: string;
  credentials: Cred;
}

export interface ResolvedIdentity {
  managed: boolean;
  gate?: ResolvedVenueIdentity<GateCredentials>;
  bitget?: ResolvedVenueIdentity<BitgetCredentials>;
  binanceSource: 'oil' | 'dedicated';
  binanceBinding: AccountBinding;
  binanceCredentials: LiveCredentials;
  updatedAt: number | null;
  publicConfirmToken: string;
  confirmTokens: string[];
}

export interface CexWickManager {
  views: CexWickViews;
  loop(ctx: RunContext): Promise<void>;
  beginStop(): void;
  drain(): Promise<void>;
  engine(): WickEngine | null;
  busy(): string[];
  busySymbols(): { binance: Set<string>; gate: Set<string>; bitget: Set<string> };
  usesOilBinance(): boolean;
  usesPlatformBitget(): boolean;
  usesPlatformGate(): boolean;
  isStarting(): boolean;
  isStartingOrDegraded(): boolean;
  isStartingOrUnverified(): boolean;
  oilSwitchBlockers(): string[];
  platformBitgetChangeBlockers(): string[];
  notifyPlatformBitgetChanged(): void;
  /** Read-only Gate identities currently held or being saved by cex-wick (for strict mutual exclusion with native-spread). */
  gateIdentities(): readonly { apiKey?: string; userId?: string }[];
  /** Current normalized account keys held or targeted by cex-wick (for platform L205 arbiter). */
  accountKeys(): { binance?: string; gate?: string; bitget?: string };
}

function pauseWithSignal(ms: number, signal: AbortSignal, ctx?: Pick<RunContext, 'pause'>): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => done();
    signal.addEventListener('abort', onAbort, { once: true });
    const waiter = ctx ? ctx.pause(ms) : new Promise<void>(r => { const t = setTimeout(r, ms); t.unref?.(); });
    void waiter.then(done);
  });
}

function lockSpecs(id: ResolvedIdentity): { venue: string; accountId: string }[] {
  const specs: { venue: string; accountId: string }[] = [];
  if (id.gate?.source === 'dedicated') {
    specs.push({ venue: 'gate', accountId: id.gate.accountId });
  }
  if (id.bitget?.source === 'dedicated') {
    specs.push({ venue: 'bitget', accountId: id.bitget.accountId });
  }
  if (id.binanceSource === 'dedicated') {
    specs.push({ venue: 'binance', accountId: id.binanceBinding.accountId });
  }
  return specs;
}

function confirmTokensForStored(creds: CexWickStoredCredentials): string[] {
  const tokens = new Set<string>([setupPublicConfirmToken(creds), setupConfirmToken(creds)]);
  if (creds.gate) tokens.add(creds.gate.accountId);
  if (creds.bitget) tokens.add(creds.bitget.accountId);
  return [...tokens];
}

function venueAccountLabel(id: ResolvedIdentity): string {
  const parts: string[] = [];
  if (id.gate) parts.push(`Gate(${id.gate.source === 'platform' ? '复用平台' : maskAccountId(id.gate.accountId)})`);
  if (id.bitget) parts.push(`Bitget(${id.bitget.source === 'platform' ? '复用平台' : maskAccountId(id.bitget.accountId)})`);
  return parts.join(' + ');
}

export function openCexWick(
  source: CexWickSource,
  dir: string,
  options: CexWickOptions,
  hooks: CexWickHooks,
): CexWickManager {
  const now = options.now ?? Date.now;
  const recordingReader = new WickRecordingReader(recordingDbPath(dir), now);
  const acquireLocks = options.locks ?? holdAccountLocks;
  const managed = source.config !== undefined;

  let activeIdentity: ResolvedIdentity | null = null;
  let observeMode = false;
  let activeFingerprint: CredentialsFileFingerprint | null = null;
  let activePlatformBitgetFingerprint: CredentialsFileFingerprint | null = null;
  let needsIdentitySync = false;
  let stage: CexWickSetupStage = 'none';
  let error: string | null = null;
  let storedFileOnDisk = false;
  let engine: WickEngine | null = null;
  let threadHandle: WickEngineThread | null = null;
  let currentThread: WickEngineThread | null = null;
  let crashCleanup: string | null = null;
  let crashLedgerCheck = false;
  let claimsVerified = false;

  let generation = 0;
  let genAbort: AbortController | null = null;
  let generationDone: Promise<void> = Promise.resolve();
  let pendingLock: { release(): void } | null = null;
  let pendingUsesOil = false;
  let pendingUsesPlatformBitget = false;
  let pendingUsesPlatformGate = false;
  let pendingGateIdentity: { apiKey?: string; userId?: string } | null = null;
  let nextGenAllowAutoResume = true;
  let shut = false;
  let stopAt: number | null = null;
  const markStopping = (): void => {
    recordingReader.close();
    shut = true;
    if (stopAt === null) stopAt = Date.now();
  };
  const shutdownBy = (ms: number): number => (stopAt === null ? Infinity : stopAt + ms);
  let mutating = false;
  let wakeLoop: (() => void) | null = null;
  let drainPromise: Promise<void> | null = null;

  let legacyAsterNotice: UnsettledDbReport = { exists: false, unsettled: false, unreadable: false, reasons: [] };
  try {
    legacyAsterNotice = inspectLegacyAsterWickDb(dir);
  } catch { /* ignore startup inspection failure */ }

  const activeUsesOil = (): boolean => activeIdentity?.binanceSource === 'oil' || pendingUsesOil;
  const activeUsesPlatformBitget = (): boolean => activeIdentity?.bitget?.source === 'platform' || pendingUsesPlatformBitget;
  const activeUsesPlatformGate = (): boolean => activeIdentity?.gate?.source === 'platform' || pendingUsesPlatformGate;

  const platformBitgetBinding = (): AccountBinding | undefined => {
    const key = source.platformBitgetCredentials?.();
    if (!key) return undefined;
    return {
      venue: 'bitget',
      environment: 'mainnet',
      accountId: key.userId,
      accountMode: 'one-way',
      credentialVersion: key.credentialVersion,
    };
  };

  const activeAccountKeys = (): { binance?: string; gate?: string; bitget?: string } => {
    const out: { binance?: string; gate?: string; bitget?: string } = {};
    if (activeIdentity) {
      out.binance = accountKey(activeIdentity.binanceBinding);
      if (activeIdentity.gate) out.gate = `gate:mainnet:${activeIdentity.gate.accountId}`;
      if (activeIdentity.bitget) out.bitget = `bitget:mainnet:${activeIdentity.bitget.accountId}`;
    } else {
      if (activeUsesOil() && source.oilBinanceBinding) {
        out.binance = accountKey(source.oilBinanceBinding);
      }
      if (activeUsesPlatformBitget()) {
        const bgBinding = platformBitgetBinding();
        if (bgBinding) out.bitget = accountKey(bgBinding);
      }
      if (pendingGateIdentity?.userId) {
        out.gate = `gate:mainnet:${pendingGateIdentity.userId}`;
      }
    }
    return out;
  };

  let liveQuotaReservationId: string | null = null;
  const LIVE_QUOTA_TTL_MS = 120_000;

  const releaseLiveQuotaReservation = (): void => {
    const id = liveQuotaReservationId;
    if (!id) return;
    liveQuotaReservationId = null;
    try { source.platformL205Arbiter?.releaseQuota?.(id); } catch { /* best effort */ }
  };

  const currentWickRuntimeState = (): Pick<WickStateView, 'mode' | 'status' | 'config'> | null => {
    if (engine) return engine.stateView();
    if (threadHandle?.mirror) return threadHandle.mirror.state;
    return null;
  };

  const buildLiveQuotaSpec = (overrideConfig?: unknown): WickQuotaBudgetSpec | null => {
    const state = currentWickRuntimeState();
    const baseCfg = state?.config;
    const rawObj = overrideConfig && typeof overrideConfig === 'object' && !Array.isArray(overrideConfig)
      ? (overrideConfig as Record<string, unknown>)
      : null;
    const rawTotal = rawObj && typeof rawObj.maxTotalNotionalUsd === 'number' && Number.isFinite(rawObj.maxTotalNotionalUsd) && rawObj.maxTotalNotionalUsd > 0
      ? rawObj.maxTotalNotionalUsd
      : (baseCfg?.maxTotalNotionalUsd ?? 40_000);
    const moduleNotionalUsd = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : 40_000;
    const rawVenues = rawObj && rawObj.venues && typeof rawObj.venues === 'object' && !Array.isArray(rawObj.venues)
      ? (rawObj.venues as Record<string, Record<string, unknown>>)
      : null;
    const venueBudget = (venue: 'gate' | 'bitget'): { enabled: boolean; notionalUsd: number } => {
      const ov = rawVenues?.[venue];
      const baseVenue = baseCfg?.venues[venue];
      const enabled = typeof ov?.enabled === 'boolean' ? ov.enabled : (baseVenue?.enabled ?? true);
      const maxV = typeof ov?.maxTotalNotionalUsd === 'number' && Number.isFinite(ov.maxTotalNotionalUsd) && ov.maxTotalNotionalUsd > 0
        ? ov.maxTotalNotionalUsd
        : (baseVenue?.maxTotalNotionalUsd ?? moduleNotionalUsd);
      return { enabled, notionalUsd: Math.min(moduleNotionalUsd, maxV) };
    };
    const keys = activeAccountKeys();
    const legs: { venue: string; accountKey: string; symbol: string; notionalUsd: number }[] = [];
    if (keys.binance || activeUsesOil()) {
      legs.push({ venue: 'binance', accountKey: keys.binance ?? '*', symbol: '*', notionalUsd: moduleNotionalUsd });
    }
    const gateCfg = venueBudget('gate');
    if (keys.gate && gateCfg.enabled) {
      legs.push({ venue: 'gate', accountKey: keys.gate, symbol: '*', notionalUsd: gateCfg.notionalUsd });
    }
    const bitgetCfg = venueBudget('bitget');
    if (keys.bitget && bitgetCfg.enabled) {
      legs.push({ venue: 'bitget', accountKey: keys.bitget, symbol: '*', notionalUsd: bitgetCfg.notionalUsd });
    }
    if (legs.length === 0) {
      legs.push({ venue: 'binance', accountKey: '*', symbol: '*', notionalUsd: moduleNotionalUsd });
    }
    return {
      moduleNotionalUsd,
      legs,
      ...(liveQuotaReservationId ? { excludeReservationId: liveQuotaReservationId } : {}),
    };
  };

  const reserveOrUpdateLiveQuota = (overrideConfig?: unknown): string | null => {
    const platform = source.platformL205Arbiter;
    if (!platform?.reserveOrderQuota) return null;
    const spec = buildLiveQuotaSpec(overrideConfig);
    if (!spec) return null;
    const res = platform.reserveOrderQuota({
      module: 'cex-wick',
      moduleNotionalUsd: spec.moduleNotionalUsd,
      legs: spec.legs,
      ttlMs: LIVE_QUOTA_TTL_MS,
      reason: 'CEX 接针实盘名义预算',
      ...(liveQuotaReservationId ? { replaceReservationId: liveQuotaReservationId } : {}),
    });
    if (!res.ok) {
      throw new ContractError(res.code === 'l205_store_unavailable' ? 503 : 409, res.code, res.reason);
    }
    liveQuotaReservationId = res.reservationId;
    return res.reservationId;
  };

  const syncLiveQuotaHeartbeat = (): void => {
    const platform = source.platformL205Arbiter;
    if (!platform) return;
    const st = currentWickRuntimeState();
    const liveRunning = Boolean(activeIdentity && st && st.mode === 'live' && st.status === 'running');
    if (!liveRunning) {
      releaseLiveQuotaReservation();
      return;
    }
    if (liveQuotaReservationId) {
      const extended = platform.extendQuota?.(liveQuotaReservationId, LIVE_QUOTA_TTL_MS);
      if (extended === false) {
        try { reserveOrUpdateLiveQuota(); } catch { /* 过期重续失败时由新 claim 校验 fail-closed 拦截 */ }
      }
      return;
    }
    try { reserveOrUpdateLiveQuota(); } catch { /* auto-resume 超限时由新 claim 校验拦截 */ }
  };

  const arbiter = new WickClaimArbiter({
    readLocal: () => {
      const oilKey = source.oilBinanceBinding ? accountKey(source.oilBinanceBinding) : '';
      const bgBinding = platformBitgetBinding();
      const bgKey = bgBinding ? accountKey(bgBinding) : '';
      const binance = oilKey ? readLocalVenueL205(source.executorDb, oilKey, 'binance') : new Map<string, string>();
      if (activeUsesOil()) {
        for (const symbol of source.peerBusySymbols?.() ?? []) {
          const key = symbol.trim().toUpperCase();
          if (!binance.has(key)) {
            binance.set(key, '同 Binance 账户的其他实盘模块正在对冲或挂单（L205 隔离）');
          }
        }
      }
      const gate = new Map<string, string>();
      const bitget = bgKey ? readLocalVenueL205(source.executorDb, bgKey, 'bitget') : new Map<string, string>();
      return { binance, gate, bitget };
    },
    scope: () => ({
      oilBinance: activeUsesOil(),
      platformGate: activeUsesPlatformGate(),
      platformBitget: activeUsesPlatformBitget(),
    }),
    ...(source.platformL205Arbiter ? { platformArbiter: source.platformL205Arbiter, accountKeys: activeAccountKeys, quotaBudget: () => buildLiveQuotaSpec() } : {}),
    log: hooks.log,
    alert: text => hooks.notify('cex-wick-fault', text),
  });

  const needsArbiter = (id: ResolvedIdentity): boolean =>
    id.binanceSource === 'oil' || id.gate?.source === 'platform' || id.bitget?.source === 'platform' || Boolean(source.platformL205Arbiter);

  const shrinkClaimsToLedger = (preserveVenues?: ReadonlySet<CatchVenueId>): boolean => {
    try {
      const reader = openWickLedgerReader(dir);
      if (!reader) {
        arbiter.shrinkTo([], preserveVenues);
        claimsVerified = !preserveVenues || preserveVenues.size === 0;
        return true;
      }
      try {
        const unsettled = reader.unsettledLiveSymbols();
        const keptKeys: VenueSymbolKey[] = [
          ...unsettled.byVenue.gate.map(s => venueSymbolKey('gate', s)),
          ...unsettled.byVenue.bitget.map(s => venueSymbolKey('bitget', s)),
        ];
        arbiter.shrinkTo(keptKeys, preserveVenues);
      } finally {
        reader.close();
      }
      claimsVerified = !preserveVenues || preserveVenues.size === 0;
      return true;
    } catch (cause) {
      hooks.log(`cex-wick: 读取本地账本失败，L205 占用保持冻结：${sanitizeErrorText(cause, 140)}`);
      return false;
    }
  };

  const resolvePlatformBitgetFingerprint = (id: ResolvedIdentity | null): CredentialsFileFingerprint | null =>
    id?.bitget?.source === 'platform' ? readFileFingerprint(join(dir, BITGET_ACCOUNT_FILE)) : null;

  const platformBitgetIntact = (id: ResolvedIdentity, fp: CredentialsFileFingerprint | null): boolean => {
    if (id.bitget?.source !== 'platform') return true;
    if (!fp || !fileFingerprintMatches(join(dir, BITGET_ACCOUNT_FILE), fp)) return false;
    const cur = source.platformBitgetCredentials?.();
    return !!cur && cur.userId === id.bitget.accountId
      && cur.apiKey === id.bitget.credentials.apiKey
      && cur.apiSecret === id.bitget.credentials.apiSecret
      && cur.passphrase === id.bitget.credentials.passphrase;
  };
  const isCredentialsIntact = (): boolean => !!activeIdentity
    && (activeIdentity.managed || (activeFingerprint !== null && credentialsFingerprintMatches(dir, activeFingerprint)))
    && platformBitgetIntact(activeIdentity, activePlatformBitgetFingerprint);

  function assertActiveCredentials(id: ResolvedIdentity): void {
    if (activeIdentity !== id || !isCredentialsIntact()) {
      throw new ContractError(409, 'credentials_missing', 'CEX 接针凭据已失效或变更，请核对挂单和持仓，重新保存配置后再启动');
    }
  }

  const notifyWake = () => {
    const fn = wakeLoop;
    wakeLoop = null;
    fn?.();
  };

  const currentConflicts = (): CexWickSetupConflicts => {
    const bgCreds = source.platformBitgetCredentials?.();
    const bgBinding = platformBitgetBinding();
    const otherGates = source.otherGateIdentities?.() ?? [];
    const otherGateApiKeys = otherGates.flatMap(item => (item.apiKey ? [item.apiKey] : []));
    const otherGateAccountIds = otherGates.flatMap(item => (item.userId ? [item.userId] : []));
    return {
      ...(bgBinding ? { platformBitgetBinding: bgBinding } : {}),
      ...(bgCreds ? { platformBitgetApiKey: bgCreds.apiKey } : {}),
      ...(source.oilBinanceBinding ? { oilBinanceBinding: source.oilBinanceBinding } : {}),
      ...(source.oilBinanceCredentials ? { oilBinanceApiKey: source.oilBinanceCredentials.apiKey } : {}),
      ...(source.otherBinanceApiKeys ? { otherBinanceApiKeys: source.otherBinanceApiKeys() } : {}),
      ...(otherGateApiKeys.length ? { otherGateApiKeys } : {}),
      ...(otherGateAccountIds.length ? { otherGateAccountIds } : {}),
    };
  };

  const resolvePageIdentity = (stored: CexWickStoredCredentials): ResolvedIdentity => {
    let gate: ResolvedVenueIdentity<GateCredentials> | undefined;
    if (stored.gate) {
      if (stored.gate.source === 'platform') {
        throw new ContractError(409, 'platform_gate_unavailable', '当前平台暂未提供全平台 Gate 执行账户，请选择「独立 Gate 密钥」');
      }
      gate = {
        accountName: stored.gate.accountName,
        source: 'dedicated',
        accountId: stored.gate.accountId,
        credentials: { apiKey: stored.gate.apiKey!, apiSecret: stored.gate.apiSecret! },
      };
    }

    let bitget: ResolvedVenueIdentity<BitgetCredentials> | undefined;
    if (stored.bitget) {
      if (stored.bitget.source === 'platform') {
        const plat = source.platformBitgetCredentials?.();
        if (!plat) {
          throw new ContractError(409, 'platform_bitget_unavailable', '当前尚未配置平台 Bitget 账户（bitget-account.json），请先配置或改选「独立 Bitget 密钥」');
        }
        if (plat.userId !== stored.bitget.accountId) {
          throw new ContractError(409, 'platform_bitget_mismatch', '平台 Bitget 账户已变更，请在「CEX 接针」页重新确认复用绑定');
        }
        bitget = {
          accountName: stored.bitget.accountName,
          source: 'platform',
          accountId: plat.userId,
          credentials: { apiKey: plat.apiKey, apiSecret: plat.apiSecret, passphrase: plat.passphrase },
        };
      } else {
        bitget = {
          accountName: stored.bitget.accountName,
          source: 'dedicated',
          accountId: stored.bitget.accountId,
          credentials: {
            apiKey: stored.bitget.apiKey!,
            apiSecret: stored.bitget.apiSecret!,
            passphrase: stored.bitget.passphrase!,
          },
        };
      }
    }

    if (stored.binanceSource === 'oil') {
      if (!source.oilBinanceBinding || !source.oilBinanceCredentials) {
        throw new ContractError(409, 'oil_binance_unavailable', '当前服务未启用包含 Binance 的执行账户（oil）');
      }
      return {
        managed: false,
        ...(gate ? { gate } : {}),
        ...(bitget ? { bitget } : {}),
        binanceSource: 'oil',
        binanceBinding: source.oilBinanceBinding,
        binanceCredentials: source.oilBinanceCredentials,
        updatedAt: stored.updatedAt,
        publicConfirmToken: setupPublicConfirmToken(stored),
        confirmTokens: confirmTokensForStored(stored),
      };
    }

    const bn = stored.binance!;
    return {
      managed: false,
      ...(gate ? { gate } : {}),
      ...(bitget ? { bitget } : {}),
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
      publicConfirmToken: setupPublicConfirmToken(stored),
      confirmTokens: confirmTokensForStored(stored),
    };
  };

  const resolveManagedIdentity = (): ResolvedIdentity => {
    const cfg = source.config!;
    const platBitget = source.platformBitgetCredentials?.();
    const binanceBinding = cfg.binanceSource === 'dedicated' ? cfg.binanceAccount : source.oilBinanceBinding;
    const binanceCredentials = cfg.binanceSource === 'dedicated' ? source.managedBinanceCredentials : source.oilBinanceCredentials;
    const gateOk = !cfg.gate || (cfg.gate.source === 'dedicated' && Boolean(source.managedGateCredentials && cfg.gate.accountId));
    const bitgetCreds = cfg.bitget
      ? (cfg.bitget.source === 'platform'
          ? (platBitget ? { apiKey: platBitget.apiKey, apiSecret: platBitget.apiSecret, passphrase: platBitget.passphrase } : undefined)
          : source.managedBitgetCredentials)
      : undefined;
    const bitgetId = cfg.bitget
      ? (cfg.bitget.source === 'platform' ? platBitget?.userId : cfg.bitget.accountId)
      : undefined;
    const bitgetOk = !cfg.bitget || Boolean(bitgetCreds && bitgetId);
    if (!gateOk || !bitgetOk || !binanceBinding || !binanceCredentials) {
      throw new ContractError(409, 'missing_managed_credentials', 'config.json 中的 cexWick 配置缺少对应的 Gate / Bitget / Binance 凭据');
    }
    const synthetic: CexWickStoredCredentials = {
      version: 1,
      ...(cfg.gate && source.managedGateCredentials && cfg.gate.accountId ? {
        gate: {
          source: cfg.gate.source,
          accountName: cfg.gate.accountName ?? 'gate-wick',
          accountId: cfg.gate.accountId,
          apiKey: source.managedGateCredentials.apiKey,
          apiSecret: source.managedGateCredentials.apiSecret,
        },
      } : {}),
      ...(cfg.bitget && bitgetCreds && bitgetId ? {
        bitget: {
          source: cfg.bitget.source,
          accountName: cfg.bitget.accountName ?? 'bitget-wick',
          accountId: bitgetId,
          ...(cfg.bitget.source === 'dedicated' ? {
            apiKey: bitgetCreds.apiKey,
            apiSecret: bitgetCreds.apiSecret,
            passphrase: bitgetCreds.passphrase,
          } : {}),
        },
      } : {}),
      binanceSource: cfg.binanceSource,
      ...(cfg.binanceSource === 'dedicated' ? {
        binance: {
          accountId: binanceBinding.accountId,
          accountMode: (binanceBinding.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard') as CexWickBinanceMode,
          apiKey: binanceCredentials.apiKey,
          apiSecret: binanceCredentials.apiSecret,
        },
      } : {}),
      updatedAt: 0,
    };
    checkStoredCredentialsConflicts(synthetic, currentConflicts());
    return {
      managed: true,
      ...(cfg.gate && source.managedGateCredentials && cfg.gate.accountId ? {
        gate: {
          accountName: cfg.gate.accountName ?? 'gate-wick',
          source: cfg.gate.source,
          accountId: cfg.gate.accountId,
          credentials: source.managedGateCredentials,
        },
      } : {}),
      ...(cfg.bitget && bitgetCreds && bitgetId ? {
        bitget: {
          accountName: cfg.bitget.accountName ?? 'bitget-wick',
          source: cfg.bitget.source,
          accountId: bitgetId,
          credentials: bitgetCreds,
        },
      } : {}),
      binanceSource: cfg.binanceSource,
      binanceBinding,
      binanceCredentials,
      updatedAt: null,
      publicConfirmToken: '',
      confirmTokens: [],
    };
  };

  function tryEnterObserveMode(): boolean {
    if (managed || activeIdentity !== null || hasRawCredentialsFile(dir)) return false;
    let ledger: UnsettledDbReport;
    try {
      ledger = inspectUnsettledWickDb(dir);
    } catch (cause) {
      observeMode = false;
      stage = 'error';
      error = `读取本地账本失败，暂不可进入免 API 观察模式：${sanitizeErrorText(cause, 160)}`;
      hooks.log(`cex-wick: ${error}`);
      return false;
    }
    if (ledger.unsettled || ledger.unreadable) {
      observeMode = false;
      stage = 'error';
      error = ledger.reasons.length > 0
        ? `${ledger.reasons.join('；')}，请先接入原实盘账户核对结清`
        : '本地账本存在未结清实盘记录或无法读取，请先接入原实盘账户核对结清';
      hooks.log(`cex-wick: ${error}`);
      return false;
    }
    observeMode = true;
    storedFileOnDisk = false;
    error = null;
    stage = 'starting';
    return true;
  }

  // ---- Initial credential load (never throws / never blocks executor startup) ------------------------
  cleanCredentialsTemps(dir);
  if (managed) {
    try {
      activeIdentity = resolveManagedIdentity();
      activePlatformBitgetFingerprint = resolvePlatformBitgetFingerprint(activeIdentity);
      observeMode = false;
      stage = 'starting';
    } catch (cause) {
      activeIdentity = null;
      activePlatformBitgetFingerprint = null;
      observeMode = false;
      stage = 'error';
      error = sanitizeErrorText(cause, 200);
      hooks.log(`cex-wick: ${error}`);
    }
  } else {
    try {
      const loaded = readCredentialsWithFingerprint(dir);
      if (loaded) {
        storedFileOnDisk = true;
        checkStoredCredentialsConflicts(loaded.credentials, currentConflicts());
        activeIdentity = resolvePageIdentity(loaded.credentials);
        activeFingerprint = loaded.fingerprint;
        activePlatformBitgetFingerprint = resolvePlatformBitgetFingerprint(activeIdentity);
        observeMode = false;
        stage = 'starting';
      } else {
        tryEnterObserveMode();
      }
    } catch (cause) {
      storedFileOnDisk = hasRawCredentialsFile(dir);
      activeIdentity = null;
      activeFingerprint = null;
      activePlatformBitgetFingerprint = null;
      observeMode = false;
      stage = 'none';
      error = sanitizeErrorText(cause, 200);
      hooks.log(`cex-wick: ${error}，模块等待在页面重新录入或清除`);
    }
  }

  if (!activeIdentity && legacyAsterNotice.exists && legacyAsterNotice.unsettled) {
    hooks.log(`cex-wick: 检测到未结清遗留 aster-wick.sqlite：${legacyAsterNotice.reasons.join('；')}`);
    try {
      hooks.notify(
        'cex-wick-fault',
        `【遗留 Aster 接针提示】${legacyAsterNotice.reasons.join('；')}。旧文件保持只读不迁移，请手工到原账户核对结清（不阻塞 CEX 接针启动）`,
      );
    } catch { /* ignore startup alert failure */ }
  }

  function manageBlockedReasons(): string[] {
    if (managed) return ['由服务器 config.json 托管，不能在页面修改或移除'];
    if (shut) return ['服务正在停止'];
    if (mutating) return ['账户配置操作正在进行'];
    if (stage === 'starting') return ['模块正在初始化核对，请稍候'];
    if (crashCleanup) return [crashCleanup];
    if (engine) return engine.deactivationBlockers();
    if (threadHandle) return threadHandle.mirror?.deactivationBlockers ?? ['CEX 接针工作线程状态未知'];
    return [];
  }

  function crashLedgerBlockers(): string[] {
    try {
      return inspectUnsettledWickDb(dir).reasons;
    } catch (cause) {
      return [`工作线程异常退出后无法核对本地账本：${sanitizeErrorText(cause, 120)}`];
    }
  }

  function setupView(): CexWickSetupView {
    const blocked = manageBlockedReasons();
    const diskPresent = managed ? false : hasRawCredentialsFile(dir);
    if (!managed) storedFileOnDisk = diskPresent;
    const platBg = source.platformBitgetCredentials?.();
    const revokedOnDisk = activeIdentity !== null && !isCredentialsIntact();
    const effectiveError = error ?? (revokedOnDisk
      ? (activeIdentity?.bitget?.source === 'platform' && (!platBg || platBg.userId !== activeIdentity.bitget.accountId)
          ? '平台 Bitget 账户已移除或已变更，请在「CEX 接针」页或账户接入重新确认配置'
          : '磁盘上的 cex-wick-credentials.json 或复用凭据已被删除、改写或权限异常，请重新录入或移除账户')
      : null);
    const isObserveOnly = observeMode && activeIdentity === null && !managed && !diskPresent && stage !== 'error';
    const isLiveReady = activeIdentity !== null && stage === 'ready' && !revokedOnDisk;
    return {
      stage,
      managed,
      observeOnly: isObserveOnly,
      liveReady: isLiveReady,
      gate: {
        configured: Boolean(activeIdentity?.gate),
        source: activeIdentity?.gate?.source ?? null,
        accountName: activeIdentity?.gate?.accountName ?? null,
        accountId: activeIdentity?.gate ? maskAccountId(activeIdentity.gate.accountId) : null,
      },
      bitget: {
        configured: Boolean(activeIdentity?.bitget),
        source: activeIdentity?.bitget?.source ?? null,
        accountName: activeIdentity?.bitget?.accountName ?? null,
        accountId: activeIdentity?.bitget ? maskAccountId(activeIdentity.bitget.accountId) : null,
      },
      platformBitgetAvailable: Boolean(platBg),
      platformBitgetAccountId: platBg ? maskAccountId(platBg.userId) : null,
      binanceSource: activeIdentity?.binanceSource ?? null,
      binanceAccountId: activeIdentity ? maskAccountId(activeIdentity.binanceBinding.accountId) : null,
      binanceAccountMode: activeIdentity?.binanceBinding.accountMode ?? null,
      oilBinanceAvailable: Boolean(source.oilBinanceBinding && source.oilBinanceCredentials),
      oilBinanceAccountId: source.oilBinanceBinding ? maskAccountId(source.oilBinanceBinding.accountId) : null,
      oilBinanceAccountMode: source.oilBinanceBinding?.accountMode ?? null,
      storedFileOnDisk: diskPresent,
      confirmToken: managed ? null : activeIdentity ? activeIdentity.publicConfirmToken : diskPresent ? 'clear' : null,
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
    if (activeIdentity || observeMode) {
      throw new ContractError(503, 'unavailable', error ? `CEX 接针模块不可用：${error}` : 'CEX 接针正在初始化核对，请稍候几秒');
    }
    throw new ContractError(503, 'unavailable', '尚未配置 CEX 接针账户，请先在本页录入 Gate / Bitget 账户凭据');
  }

  function createAdaptersForIdentity(id: ResolvedIdentity | null): Partial<Record<CatchVenueId, CatchVenueAdapter>> {
    if (options.createAdapters) return options.createAdapters(id);
    const out: Partial<Record<CatchVenueId, CatchVenueAdapter>> = {};
    if (id === null) {
      out.gate = createGateVenueAdapter({
        accountId: '',
        credentials: () => null,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
        now,
      });
      out.bitget = createBitgetVenueAdapter({
        accountId: '',
        credentials: () => null,
        ...(source.bitgetMarket ? { market: source.bitgetMarket } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
        now,
      });
      return out;
    }
    if (id.gate) {
      const gateCreds = id.gate.credentials;
      out.gate = createGateVenueAdapter({
        accountId: id.gate.accountId,
        credentials: () => activeIdentity === id && isCredentialsIntact() ? gateCreds : null,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
        now,
      });
    }
    if (id.bitget) {
      const bgCreds = id.bitget.credentials;
      out.bitget = createBitgetVenueAdapter({
        accountId: id.bitget.accountId,
        credentials: () => activeIdentity === id && isCredentialsIntact() ? bgCreds : null,
        ...(source.bitgetMarket ? { market: source.bitgetMarket } : {}),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
        now,
      });
    }
    return out;
  }

  function liveBinanceConnector(id: ResolvedIdentity, usage: 'active' | 'verify-draft'): VenueConnector {
    return options.createBinance
      ? options.createBinance(id.binanceCredentials)
      : createBinanceConnector({
          nativeSpreads: true,
          allowMultiplierCrypto: true,
          credentials: () => {
            if (usage === 'active') assertActiveCredentials(id);
            return id.binanceCredentials;
          },
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
  }

  function buildEngineFor(id: ResolvedIdentity | null, allowAutoResume: boolean): WickEngine {
    const adapters = createAdaptersForIdentity(id);
    if (id === null) {
      const binanceConnector: VenueConnector = options.createBinance
        ? options.createBinance(null)
        : createBinanceConnector({
            nativeSpreads: true,
            allowMultiplierCrypto: true,
            credentials: () => {
              throw new ContractError(409, 'live_credentials_required', '当前为免 API 观察模式，禁止访问 Binance 私有接口');
            },
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          });
      return new WickEngine({
        observeOnly: true,
        dataDir: dir,
        binanceSource: 'none',
        binanceBinding: null,
        adapters,
        binance: binanceConnector,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
        ...(options.recordingSinkFactory ? { recordingSinkFactory: options.recordingSinkFactory } : {}),
        now,
        allowAutoResume,
        onAlert: (category, text) => {
          try { hooks.notify(category, text); } catch { /* ignore */ }
        },
        log: line => hooks.log(`[cex-wick] ${line}`),
      });
    }
    const binanceConnector = liveBinanceConnector(id, 'active');
    const useArbiter = needsArbiter(id);
    const claims: WickL205Claims | undefined = useArbiter
      ? {
          claim: async (keys, reason) => arbiter.decide(keys, reason),
          release: keys => arbiter.release(keys),
          localBlocked: () => arbiter.localBlocked(),
        }
      : undefined;

    let createdRef: WickEngine | null = null;
    const created = new WickEngine({
      dataDir: dir,
      gateAccountName: id.gate?.accountName ?? null,
      gateAccountId: id.gate?.accountId ?? null,
      ...(id.gate ? { gateSource: id.gate.source } : {}),
      bitgetAccountName: id.bitget?.accountName ?? null,
      bitgetAccountId: id.bitget?.accountId ?? null,
      ...(id.bitget ? { bitgetSource: id.bitget.source } : {}),
      binanceSource: id.binanceSource,
      binanceBinding: id.binanceBinding,
      adapters,
      binance: binanceConnector,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.wsFactory ? { wsFactory: options.wsFactory } : {}),
      ...(options.recordingSinkFactory ? { recordingSinkFactory: options.recordingSinkFactory } : {}),
      now,
      beforeStartCheck: () => assertActiveCredentials(id),
      isCredentialsValid: () => activeIdentity === id && isCredentialsIntact(),
      allowAutoResume,
      onAlert: (category, text) => {
        try { hooks.notify(category, text); } catch { /* ignore */ }
      },
      log: line => hooks.log(`[cex-wick] ${line}`),
      ...(claims ? { l205Claims: claims } : {}),
      l205Check: async (signal): Promise<L205ExclusionResult> => {
        const ownLivePositions = createdRef?.store.listActivePositions('live') ?? [];
        const ownAllSyms = new Set(ownLivePositions.map(p => p.symbol));
        const binBlocked = await readVenueBinanceL205(binanceConnector, id.binanceBinding, ownAllSyms, signal);

        const gateBlocked = new Map<string, string>();
        const bitgetBlocked = new Map<string, string>();
        if (id.gate?.source === 'platform' && adapters.gate) {
          const ownGate = new Set(ownLivePositions.filter(p => p.venue === 'gate').map(p => p.symbol));
          const remote = await readCatchVenueRemoteL205('gate', adapters.gate, ownGate, signal);
          for (const [s, reason] of remote) gateBlocked.set(s, reason);
        }
        if (id.bitget?.source === 'platform' && adapters.bitget) {
          const ownBitget = new Set(ownLivePositions.filter(p => p.venue === 'bitget').map(p => p.symbol));
          const remote = await readCatchVenueRemoteL205('bitget', adapters.bitget, ownBitget, signal);
          for (const [s, reason] of remote) bitgetBlocked.set(s, reason);
        }
        if (claims) {
          const snap = claims.localBlocked();
          if (id.binanceSource === 'oil') {
            for (const [sym, reason] of snap.byVenue.binance) if (!binBlocked.has(sym)) binBlocked.set(sym, reason);
          }
          if (id.gate?.source === 'platform' || id.binanceSource === 'oil') {
            for (const [sym, reason] of snap.byVenue.gate) if (!gateBlocked.has(sym)) gateBlocked.set(sym, reason);
          }
          if (id.bitget?.source === 'platform' || id.binanceSource === 'oil') {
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
    createdRef = created;
    return created;
  }

  async function verifyDraftCredentials(
    draft: ReturnType<typeof parseCexWickSetupDraft>,
    signal: AbortSignal,
  ): Promise<{ gateAccountId?: string | null; bitgetAccountId?: string | null }> {
    const results: { gateAccountId?: string | null; bitgetAccountId?: string | null } = {};
    const tasks: Promise<void>[] = [];

    if (draft.gate.present && draft.gate.source === 'dedicated' && draft.gate.credentials) {
      const gateCreds = draft.gate.credentials;
      tasks.push((async () => {
        try {
          const verified = options.verifyGateAccount
            ? await options.verifyGateAccount(gateCreds, signal)
            : await defaultVerifyGateAccount(options.fetchImpl ?? fetch, gateCreds, signal, { now, timeoutMs: VERIFY_TIMEOUT_MS });
          results.gateAccountId = verified.userId;
        } catch (cause) {
          if (cause instanceof GateAccountDenied) {
            throw new ContractError(400, 'gate_denied', cause.message);
          }
          throw new ContractError(503, 'gate_unavailable', `暂时无法向 Gate 核实凭据：${sanitizeErrorText(cause, 140)}`);
        }
      })());
    }

    if (draft.bitget.present && draft.bitget.source === 'dedicated' && draft.bitget.credentials) {
      const bitgetCreds = draft.bitget.credentials;
      tasks.push((async () => {
        if (!options.verifyBitgetAccount && !source.bitgetSignedGet) {
          throw new ContractError(503, 'bitget_unavailable', '当前服务未配置 Bitget 核验通道，请稍后重试');
        }
        try {
          const verified = options.verifyBitgetAccount
            ? await options.verifyBitgetAccount(bitgetCreds, signal)
            : await defaultVerifyBitgetAccount(source.bitgetSignedGet!, bitgetCreds, signal);
          results.bitgetAccountId = verified.userId;
        } catch (cause) {
          if (cause instanceof BitgetAccountDenied) {
            throw new ContractError(400, 'bitget_denied', cause.message);
          }
          throw new ContractError(503, 'bitget_unavailable', `暂时无法向 Bitget 核实凭据：${sanitizeErrorText(cause, 140)}`);
        }
      })());
    }

    await Promise.all(tasks);
    return results;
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
    if (managed) throw new ContractError(409, 'managed', 'CEX 接针由服务器 config.json 托管，不能在页面修改或移除');
    if (mutating) throw new ContractError(409, 'busy', '上一次账户配置操作尚未结束，请稍后重试');
    if (stage === 'starting') throw new ContractError(409, 'initializing', 'CEX 接针正在初始化核对，请稍候几秒再试');

    const prevIdentity = activeIdentity;
    const prevFingerprint = activeFingerprint;
    const prevPlatformFingerprint = activePlatformBitgetFingerprint;
    const draft = parseCexWickSetupDraft(body, currentConflicts(), {
      ...(prevIdentity?.confirmTokens.length ? { existingConfirmTokens: prevIdentity.confirmTokens } : {}),
      now,
    });

    if (engine) {
      const blockers = engine.deactivationBlockers();
      if (blockers.length > 0) {
        throw new ContractError(409, 'busy', blockers.join('；'));
      }
    }
    const workerToDeactivate = engine ? null : threadHandle;

    const restorePreviousIfIntact = () => {
      if (shut) return;
      if (prevIdentity && (prevIdentity.managed || (prevFingerprint !== null && credentialsFingerprintMatches(dir, prevFingerprint)))
        && platformBitgetIntact(prevIdentity, prevPlatformFingerprint)) {
        observeMode = false;
        activeIdentity = prevIdentity;
        activeFingerprint = prevFingerprint;
        activePlatformBitgetFingerprint = prevPlatformFingerprint;
        stage = 'starting';
        generation += 1;
      } else {
        activeIdentity = null;
        activeFingerprint = null;
        activePlatformBitgetFingerprint = null;
        storedFileOnDisk = hasRawCredentialsFile(dir);
        if (!storedFileOnDisk && tryEnterObserveMode()) {
          generation += 1;
        } else {
          observeMode = false;
          if (storedFileOnDisk || stage !== 'error') stage = 'none';
        }
      }
    };

    mutating = true;
    if (draft.gate.present && draft.gate.credentials) {
      pendingGateIdentity = { apiKey: draft.gate.credentials.apiKey };
    }
    let newLock: { release(): void } | null = null;
    try {
      const verifyController = new AbortController();
      let verifiedIds: { gateAccountId?: string | null; bitgetAccountId?: string | null };
      const verifyTimer = setTimeout(() => verifyController.abort(), VERIFY_TIMEOUT_MS);
      verifyTimer.unref?.();
      try {
        verifiedIds = await verifyDraftCredentials(draft, verifyController.signal);
      } finally {
        clearTimeout(verifyTimer);
      }
      if (shut) throw new ContractError(503, 'stopping', '服务正在停止');
      if (draft.gate.present && draft.gate.credentials) {
        pendingGateIdentity = {
          apiKey: draft.gate.credentials.apiKey,
          ...(verifiedIds.gateAccountId ? { userId: verifiedIds.gateAccountId } : {}),
        };
      }

      const storedCreds = finalizeCexWickSetup(draft, verifiedIds, currentConflicts());
      const nextIdentity = resolvePageIdentity(storedCreds);
      const nextPlatformFingerprint = resolvePlatformBitgetFingerprint(nextIdentity);
      const nextAccount = credentialsToWickAccount(storedCreds, nextIdentity.binanceBinding.accountId);
      const ledger = inspectUnsettledWickDb(dir, nextAccount);

      pendingUsesOil = nextIdentity.binanceSource === 'oil';
      pendingUsesPlatformBitget = nextIdentity.bitget?.source === 'platform';
      pendingUsesPlatformGate = nextIdentity.gate?.source === 'platform';

      // Restoring credentials to an unsettled ledger must still allow cancel/reconcile. Live start always rechecks.
      if (nextIdentity.gate && nextIdentity.bitget && !ledger.unsettled) {
        const config = engine?.stateView().config ?? threadHandle?.mirror?.state.config;
        if (!config || (config.venues.gate.enabled && config.venues.bitget.enabled)) {
          try {
            await verifySharedBinanceMode(liveBinanceConnector(nextIdentity, 'verify-draft'), nextIdentity.binanceBinding, AbortSignal.timeout(VERIFY_TIMEOUT_MS));
          } catch (cause) {
            if (cause instanceof ContractError) throw cause;
            throw new ContractError(503, 'binance_unavailable', `暂时无法核实 Binance 双向持仓模式：${sanitizeErrorText(cause, 140)}`);
          }
          if (shut) throw new ContractError(503, 'stopping', '服务正在停止');
        }
      }

      if (engine) {
        if (!engine.tryBeginDeactivate()) {
          throw new ContractError(409, 'busy', engine.deactivationBlockers().join('；'));
        }
      } else if (workerToDeactivate) {
        const check = await workerToDeactivate.tryBeginDeactivate();
        if (!check.ok) throw new ContractError(409, 'busy', check.reasons.join('；'));
      }
      await stopActiveGeneration();
      if (shut) throw new ContractError(503, 'stopping', '服务正在停止');

      const specs = lockSpecs(nextIdentity);
      if (specs.length > 0) {
        try {
          newLock = await acquireLocks(specs);
        } catch (cause) {
          restorePreviousIfIntact();
          throw new ContractError(409, 'account_locked', `账户锁获取失败：${sanitizeErrorText(cause, 160)}`);
        }
      }

      if (shut) {
        try { newLock?.release(); } catch { /* ignore */ }
        newLock = null;
        throw new ContractError(503, 'stopping', '服务正在停止');
      }

      try {
        if (!platformBitgetIntact(nextIdentity, nextPlatformFingerprint)) {
          throw new ContractError(409, 'credentials_missing', '复用平台 Bitget 账户已失效或变更，请重新核对后再保存');
        }
        checkStoredCredentialsConflicts(storedCreds, currentConflicts());
        const resolvedAgain = resolvePageIdentity(storedCreds);
        const ledger = inspectUnsettledWickDb(dir, nextAccount);
        if (ledger.unsettled && !ledger.unreadable) {
          openWickStore(dir, now, nextAccount, readLastAccount(dir)).close();
        }
        // Keep exact resolved binding (for platform Bitget)
        Object.assign(nextIdentity, resolvedAgain);
      } catch (cause) {
        try { newLock?.release(); } catch { /* ignore */ }
        newLock = null;
        restorePreviousIfIntact();
        throw cause;
      }

      let nextFingerprint: CredentialsFileFingerprint;
      try {
        nextFingerprint = writeCredentials(dir, storedCreds);
      } catch (cause) {
        try { newLock?.release(); } catch { /* ignore */ }
        newLock = null;
        restorePreviousIfIntact();
        throw new ContractError(500, 'storage', sanitizeErrorText(cause, 160));
      }

      writeLastAccount(dir, nextAccount);
      try {
        clearWickRuntimeState(dir);
      } catch (cause) {
        hooks.log(`cex-wick: 清理旧运行态失败：${sanitizeErrorText(cause, 140)}`);
      }
      nextGenAllowAutoResume = false;
      pendingLock = newLock;
      newLock = null;
      observeMode = false;
      activeIdentity = nextIdentity;
      activeFingerprint = nextFingerprint;
      activePlatformBitgetFingerprint = nextPlatformFingerprint;
      claimsVerified = false;
      storedFileOnDisk = true;
      error = null;
      stage = 'starting';
      generation += 1;
      notifyWake();

      const actionLabel = prevIdentity ? '更换' : '配置';
      const bnDesc = nextIdentity.binanceSource === 'oil'
        ? `复用 oil Binance (${maskAccountId(nextIdentity.binanceBinding.accountId)})`
        : `独立 Binance (${maskAccountId(nextIdentity.binanceBinding.accountId)}, ${nextIdentity.binanceBinding.accountMode})`;
      const catchDesc = venueAccountLabel(nextIdentity);
      hooks.log(`cex-wick: 页面已${actionLabel}账户 ${catchDesc}，对冲腿 ${bnDesc}`);
      try {
        hooks.notify(
          'cex-wick-progress',
          `【CEX 接针】页面已${actionLabel}账户 ${catchDesc}（对冲腿：${bnDesc}）。当前为停止状态，需在页面手动启动影子观测或实盘`,
        );
      } catch { /* ignore */ }

      return views.state();
    } finally {
      if (newLock) {
        try { newLock.release(); } catch { /* ignore */ }
      }
      pendingUsesOil = false;
      pendingUsesPlatformBitget = false;
      pendingUsesPlatformGate = false;
      pendingGateIdentity = null;
      mutating = false;
      notifyWake();
    }
  }

  async function reset(body: unknown): Promise<unknown> {
    if (shut) throw new ContractError(503, 'stopping', '服务正在停止');
    if (managed) throw new ContractError(409, 'managed', 'CEX 接针由服务器 config.json 托管，不能在页面修改或移除');
    if (mutating) throw new ContractError(409, 'busy', '上一次账户配置操作尚未结束，请稍后重试');
    if (stage === 'starting') throw new ContractError(409, 'initializing', 'CEX 接针正在初始化核对，请稍候几秒再试');

    const raw = exactSecretKeys(body, ['confirm']);
    const confirm = typeof raw.confirm === 'string' ? raw.confirm.trim() : '';
    const prevIdentity = activeIdentity;
    if (prevIdentity) {
      if (!confirm || !prevIdentity.confirmTokens.includes(confirm)) {
        throw new ContractError(400, 'confirm_required', '须带上当前账户确认标识才能移除账户');
      }
    } else if (storedFileOnDisk) {
      if (confirm.toLowerCase() !== 'clear') {
        throw new ContractError(400, 'confirm_required', '须带上确认标记 clear 以清除已失效的凭据文件');
      }
    } else {
      throw new ContractError(409, 'not_setup', '尚未在页面配置 CEX 接针账户');
    }

    const ensureResetSafe = () => {
      const report = inspectUnsettledWickDb(dir);
      if (report.unsettled) throw new ContractError(409, 'busy', report.reasons.join('；'));
    };
    if (!engine && !threadHandle) ensureResetSafe();
    if (engine) {
      if (!engine.tryBeginDeactivate()) {
        throw new ContractError(409, 'busy', engine.deactivationBlockers().join('；'));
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
        hooks.log(`cex-wick: 移除凭据后清理运行态失败：${sanitizeErrorText(cause, 140)}`);
      }
      activeIdentity = null;
      activeFingerprint = null;
      activePlatformBitgetFingerprint = null;
      storedFileOnDisk = false;
      error = null;
      crashLedgerCheck = false;
      arbiter.clear();
      nextGenAllowAutoResume = false;
      if (tryEnterObserveMode()) {
        generation += 1;
      } else {
        observeMode = false;
        if (stage !== 'error') stage = 'none';
      }
      const label = prevIdentity ? venueAccountLabel(prevIdentity) : '已失效凭据';
      hooks.log(`cex-wick: 页面已移除账户凭据（${label}），${observeMode ? '已切回免 API 观察模式' : '等待重新配置'}`);
      try {
        hooks.notify(
          'cex-wick-progress',
          `【CEX 接针】页面已移除账户凭据（${label}），凭据文件已从服务器删除${observeMode ? '，已切回免 API 观察模式' : ''}`,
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

  const workerCommandStatus = (operation: string, requestId: string, subject: string): TradeRequestResolution => {
    let reader: ReturnType<typeof openWickLedgerReader>;
    try { reader = openWickLedgerReader(dir); } catch { return { state: 'unavailable' }; }
    if (!reader) return { state: 'unavailable' };
    try {
      const cmd = reader.command(requestId);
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

  const threadView = (loopDelayMs: LoopDelayMs | null): CexWickThreadView => ({
    thread: {
      running: Boolean(engine || threadHandle || currentThread),
      ready: stage === 'ready',
      restarting: stage === 'starting' && Boolean(activeIdentity || observeMode),
      degradedReason: error,
      loopDelayMs,
    },
  });

  // Keep SQLite, decompression and export replies off the order worker's port.
  const recording = () => {
    const active = requireActive();
    return active.kind === 'main' ? active.engine.recordingReader : recordingReader;
  };
  const views: CexWickViews = {
    state: () => {
      if (engine) return { ...engine.stateView(), ...threadView(null), setup: setupView() };
      const mirror = threadHandle?.mirror;
      if (mirror) return { ...mirror.state, ...threadView(mirror.loopDelayMs), setup: setupView() };
      return {
        setup: setupView(),
        ...(legacyAsterNotice.exists ? { legacyAsterNotice } : {}),
      };
    },
    universe: () => read(e => e.universeView(), 'universe', []),
    history: opts => read(e => e.historyView(opts), 'history', [opts]),
    telemetry: (hours, mode) => read(e => e.telemetryView(hours, mode), 'telemetry', [hours, mode]),
    recordingSummary: (hours, signal) => recording().recordingSummary(hours, signal),
    recordingSessions: (limit, signal) => recording().recordingSessions(limit, signal),
    recordingExport: (query, signal) => recording().recordingExport(query, signal),
    positionOrders: (positionId, query) => read(e => e.positionOrdersView(positionId, query), 'positionOrders', [positionId, query]),
    saveConfig: async (input, sessionId) => {
      const st = currentWickRuntimeState();
      const isLiveRunning = Boolean(activeIdentity && st && st.mode === 'live' && st.status === 'running');
      if (isLiveRunning && source.platformL205Arbiter?.checkOrderQuota) {
        const spec = buildLiveQuotaSpec(input.config);
        if (spec) {
          const q = source.platformL205Arbiter.checkOrderQuota({
            module: 'cex-wick',
            moduleNotionalUsd: spec.moduleNotionalUsd,
            legs: spec.legs,
            ...(spec.excludeReservationId ? { excludeReservationId: spec.excludeReservationId } : {}),
          });
          if (!q.ok) {
            throw new ContractError(q.code === 'l205_store_unavailable' ? 503 : 409, q.code, q.reason);
          }
        }
      }
      const result = await write(e => e.saveConfig(input, sessionId), 'saveConfig', [input, sessionId]);
      if (isLiveRunning || liveQuotaReservationId !== null) {
        try { reserveOrUpdateLiveQuota(); } catch { /* 保存后同步预算失败将在后续 claim 校验阻断 */ }
      }
      return result;
    },
    start: async (input, sessionId) => {
      if (!activeIdentity) {
        if (input.mode === 'live') {
          throw new ContractError(409, 'live_credentials_required', '当前为免 API 观察模式，请先在本页接入 Gate / Bitget 与 Binance 实盘账户凭据后再启动实盘');
        }
        if (!observeMode) {
          throw new ContractError(503, 'unavailable', error ? `CEX 接针模块不可用：${error}` : 'CEX 接针未就绪，请先检查账户配置');
        }
      } else if (!isCredentialsIntact()) {
        throw new ContractError(409, 'credentials_missing', '磁盘上的 CEX 接针凭据文件或复用平台 Bitget 账户已失效或变更，请重新确认配置后再启动');
      }
      const hadPrev = liveQuotaReservationId !== null;
      if (input.mode === 'live' && activeIdentity && source.platformL205Arbiter) {
        reserveOrUpdateLiveQuota();
      }
      try {
        return await write(e => e.start(input, sessionId), 'start', [input, sessionId]);
      } catch (err) {
        if (!hadPrev) releaseLiveQuotaReservation();
        throw err;
      }
    },
    pause: async (input, sessionId) => {
      const res = await write(e => e.pause(input, sessionId), 'pause', [input, sessionId]);
      releaseLiveQuotaReservation();
      return res;
    },
    stop: async (input, sessionId) => {
      const res = await write(e => e.stop(input, sessionId), 'stop', [input, sessionId]);
      releaseLiveQuotaReservation();
      return res;
    },
    emergencyCancel: async (input, sessionId) => {
      const res = await write(e => e.emergencyCancel(input, sessionId), 'emergencyCancel', [input, sessionId]);
      releaseLiveQuotaReservation();
      return res;
    },
    forceUnwindPosition: (input, sessionId) => write(e => e.forceUnwindPosition(input, sessionId), 'forceUnwindPosition', [input, sessionId]),
    dismissPosition: (input, sessionId) => write(e => e.dismissPosition(input, sessionId), 'dismissPosition', [input, sessionId]),
    setup,
    reset,
    tradeRequestStatus(operation, requestId, subject) {
      if (shut) return { state: 'unavailable' };
      if (engine) return commandResolution(engine.getCommandReceipt(requestId, subject), operation);
      if ((activeIdentity || observeMode) && usesWorker()) return workerCommandStatus(operation, requestId, subject);
      return { state: 'unavailable' };
    },
  };

  function usesWorker(): boolean {
    if (options.engineThread === 'main') return false;
    if (options.spawnEngineWorker) return true;
    return !(options.createAdapters || options.createBinance || options.fetchImpl || options.wsFactory
      || options.recordingSinkFactory || options.now);
  }

  async function runOneGeneration(id: ResolvedIdentity | null, myGen: number, ctx: RunContext): Promise<void> {
    const abort = new AbortController();
    genAbort = abort;
    let lock: { release(): void } | null = pendingLock;
    pendingLock = null;
    let created: WickEngine | null = null;
    const genStopped = () => ctx.stopped() || shut || generation !== myGen || abort.signal.aborted;
    const useArbiter = id !== null && needsArbiter(id);

    try {
      stage = 'starting';
      error = null;
      crashLedgerCheck = false;
      const specs = id ? lockSpecs(id) : [];
      if (!lock && specs.length > 0) {
        lock = await acquireLocks(specs);
      }
      if (genStopped()) return;
      if (id) assertActiveCredentials(id);

      const allowAutoResume = nextGenAllowAutoResume;
      nextGenAllowAutoResume = true;
      if (useArbiter) arbiter.beginGeneration();
      else {
        arbiter.clear();
        claimsVerified = false;
      }

      created = buildEngineFor(id, allowAutoResume);
      await created.initialize(abort.signal);
      if (genStopped()) return;

      if (id) {
        writeLastAccount(dir, {
          gateAccountId: id.gate?.accountId ?? null,
          gateSource: id.gate?.source ?? 'dedicated',
          bitgetAccountId: id.bitget?.accountId ?? null,
          bitgetSource: id.bitget?.source ?? 'dedicated',
          binanceSource: id.binanceSource,
          binanceAccountId: id.binanceBinding.accountId,
        });
      }
      if (useArbiter) {
        arbiter.ready(created.adoptForcedClaims());
        claimsVerified = true;
      }
      engine = created;
      stage = 'ready';
      syncLiveQuotaHeartbeat();
      await created.runLoop({
        stopped: genStopped,
        pause: async ms => {
          syncLiveQuotaHeartbeat();
          await pauseWithSignal(ms, abort.signal, ctx);
        },
        notReady: ctx.notReady,
      });
    } catch (cause) {
      if (!genStopped()) {
        const msg = sanitizeErrorText(cause, 200);
        error = msg;
        stage = 'error';
        hooks.log(`cex-wick: 模块运行失败，已降级停用（不影响主服务）：${msg}`);
        try {
          hooks.notify('cex-wick-fault', `【CEX 接针不可用】初始化或数据库失败，仅本模块降级停用：${msg.slice(0, 160)}`);
        } catch { /* ignore */ }
      }
    } finally {
      releaseLiveQuotaReservation();
      abort.abort();
      if (genAbort === abort) genAbort = null;
      if (engine === created) engine = null;
      if (created) {
        try { await created.drain(); } catch { /* ignore */ }
      }
      if (useArbiter) shrinkClaimsToLedger();
      if (lock) {
        try { lock.release(); } catch { /* ignore */ }
      }
    }
  }

  async function runWorkerGeneration(id: ResolvedIdentity | null, myGen: number, ctx: RunContext): Promise<void> {
    const abort = new AbortController();
    genAbort = abort;
    let lock: { release(): void } | null = pendingLock;
    pendingLock = null;
    let thread: WickEngineThread | null = null;
    const genStopped = () => ctx.stopped() || shut || generation !== myGen || abort.signal.aborted;
    const useArbiter = id !== null && needsArbiter(id);

    try {
      stage = 'starting';
      error = null;
      crashLedgerCheck = false;
      const specs = id ? lockSpecs(id) : [];
      if (!lock && specs.length > 0) {
        lock = await acquireLocks(specs);
      }
      if (genStopped()) return;
      if (id) assertActiveCredentials(id);

      const allowAutoResume = nextGenAllowAutoResume;
      nextGenAllowAutoResume = true;
      if (useArbiter) arbiter.beginGeneration();
      else {
        arbiter.clear();
        claimsVerified = false;
      }

      const spawned = (options.spawnEngineWorker ?? spawnWickWorker)(
        id === null
          ? {
              kind: WICK_WORKER_KIND,
              observeOnly: true,
              dataDir: dir,
              managed: false,
              allowAutoResume,
              credentialsFingerprint: null,
              platformBitgetFingerprint: null,
              binanceSource: 'none',
            }
          : {
              kind: WICK_WORKER_KIND,
              dataDir: dir,
              managed: id.managed,
              allowAutoResume,
              credentialsFingerprint: id.managed ? null : activeFingerprint,
              platformBitgetFingerprint: activePlatformBitgetFingerprint,
              ...(id.gate ? { gate: id.gate } : {}),
              ...(id.bitget ? { bitget: id.bitget } : {}),
              binanceSource: id.binanceSource,
              binanceBinding: id.binanceBinding,
              binanceCredentials: id.binanceCredentials,
            },
      );
      const started = new WickEngineThread(spawned, {
        log: hooks.log,
        notify: (category, text) => {
          try { hooks.notify(category, text); } catch { /* ignore */ }
        },
        onReady: () => {
          if (genStopped() || currentThread !== started) return;
          if (id) {
            try {
              writeLastAccount(dir, {
                gateAccountId: id.gate?.accountId ?? null,
                gateSource: id.gate?.source ?? 'dedicated',
                bitgetAccountId: id.bitget?.accountId ?? null,
                bitgetSource: id.bitget?.source ?? 'dedicated',
                binanceSource: id.binanceSource,
                binanceAccountId: id.binanceBinding.accountId,
              });
            } catch (cause) {
              hooks.log(`cex-wick: 记录最近使用的账户失败：${sanitizeErrorText(cause, 140)}`);
            }
          }
          if (useArbiter) claimsVerified = true;
          threadHandle = started;
          stage = 'ready';
        },
      }, useArbiter ? { claims: arbiter, ...(options.l205PushMs ? { l205PushMs: options.l205PushMs } : {}) } : {});
      thread = started;
      currentThread = started;
      // 同一代只订阅一次退出。每秒 race 会让未决的 exited 一直持有历次心跳的回调。
      void started.exited.then(() => abort.abort());
      while (!started.hasExited && !genStopped()) {
        syncLiveQuotaHeartbeat();
        await pauseWithSignal(1_000, abort.signal, ctx);
      }
    } catch (cause) {
      if (!genStopped()) {
        const msg = sanitizeErrorText(cause, 200);
        error = msg;
        stage = 'error';
        hooks.log(`cex-wick: 模块运行失败，已降级停用（不影响主服务）：${msg}`);
        try {
          hooks.notify('cex-wick-fault', `【CEX 接针不可用】初始化或数据库失败，仅本模块降级停用：${msg.slice(0, 160)}`);
        } catch { /* ignore */ }
      }
    } finally {
      releaseLiveQuotaReservation();
      abort.abort();
      if (genAbort === abort) genAbort = null;
      if (thread) {
        thread.stop();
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
        if (exit.controlled && useArbiter) shrinkClaimsToLedger();
        if (!exit.controlled) {
          const { summary, dirtyVenues } = await cleanUpAfterCrash(id, thread, exit);
          if (useArbiter) shrinkClaimsToLedger(dirtyVenues);
          if (generation === myGen && !shut) {
            error = summary;
            stage = 'error';
          }
        } else if (exit.failedMessage !== null && generation === myGen && !shut && !ctx.stopped()) {
          const msg = exit.failedMessage;
          error = msg;
          stage = 'error';
          hooks.log(`cex-wick: 模块运行失败，已降级停用（不影响主服务）：${msg}`);
          try {
            hooks.notify('cex-wick-fault', `【CEX 接针不可用】初始化或数据库失败，仅本模块降级停用：${msg.slice(0, 160)}`);
          } catch { /* ignore */ }
        }
      }
      if (lock) {
        try { lock.release(); } catch { /* ignore */ }
      }
    }
  }

  async function cleanUpAfterCrash(
    id: ResolvedIdentity | null,
    thread: WickEngineThread,
    exit: WickWorkerExit,
  ): Promise<{ summary: string; dirtyVenues: Set<CatchVenueId> }> {
    const why = exit.terminated
      ? '停止时未在限时内退出，已强制结束'
      : exit.error ? sanitizeErrorText(exit.error, 120) : `退出码 ${exit.code}`;
    if (id === null) {
      const summary = `观察模式工作线程异常退出（${why}），未持有实盘账户与挂单`;
      hooks.log(`cex-wick: ${summary}`);
      try {
        hooks.notify('cex-wick-fault', `【CEX 接针观察模式异常】${summary}，模块已停用`);
      } catch { /* ignore */ }
      return { summary, dirtyVenues: new Set() };
    }
    crashCleanup = `CEX 接针工作线程异常退出（${why}），正在撤销接针挂单`;
    crashLedgerCheck = true;
    hooks.log(`cex-wick: ${crashCleanup}`);
    try {
      const { text: outcome, dirtyVenues } = await cancelConfiguredVenueOrders(id, thread.mirror?.orderSymbols.byVenue);
      const summary = `工作线程异常退出（${why}），${outcome}`;
      hooks.log(`cex-wick: ${summary}`);
      try {
        hooks.notify('cex-wick-fault', `【CEX 接针加急】${summary}。在途 Binance 对冲与两边持仓未自动处理，模块已停用，请立即核对持仓后在页面重新启用`);
      } catch { /* ignore */ }
      return { summary, dirtyVenues };
    } finally {
      crashCleanup = null;
    }
  }

  async function cancelConfiguredVenueOrders(
    id: ResolvedIdentity,
    mirrorByVenue: Record<CatchVenueId, string[]> | undefined,
  ): Promise<{ text: string; dirtyVenues: Set<CatchVenueId> }> {
    const ledgerByVenue: Record<CatchVenueId, Set<string>> = { gate: new Set(), bitget: new Set() };
    try {
      const reader = openWickLedgerReader(dir);
      if (reader) {
        try {
          const live = reader.liveOrderSymbols();
          for (const s of live.byVenue.gate) ledgerByVenue.gate.add(s.toUpperCase());
          for (const s of live.byVenue.bitget) ledgerByVenue.bitget.add(s.toUpperCase());
        } finally {
          reader.close();
        }
      }
    } catch (cause) {
      hooks.log(`cex-wick: 崩溃后读取本地挂单账本失败：${sanitizeErrorText(cause, 140)}`);
    }

    const adapters = createAdaptersForIdentity(id);
    const activeVenues = (['gate', 'bitget'] as const).filter(v => adapters[v] !== undefined);
    const dirtyVenues = new Set<CatchVenueId>();
    const startedAt = Date.now();
    const stopBy = () => shutdownBy(options.shutdownTotalMs ?? SHUTDOWN_TOTAL_MS);
    const deadline = () => Math.min(startedAt + (options.crashCancelDeadlineMs ?? CRASH_CANCEL_DEADLINE_MS), stopBy());
    const pastStop = () => Date.now() >= stopBy();
    const callTimeout = () => {
      const left = Math.min(CRASH_CALL_TIMEOUT_MS, deadline() - Date.now());
      return stopAt === null ? Math.max(CRASH_CALL_MIN_MS, left) : Math.max(1, Math.min(left, stopBy() - Date.now()));
    };
    const delays = options.crashCancelRetryDelaysMs ?? CRASH_CANCEL_RETRY_DELAYS_MS;

    const results = await Promise.all(activeVenues.map(async venue => {
      const adapter = adapters[venue]!;
      const label = venue === 'gate' ? 'Gate' : 'Bitget';
      const isPlatform = venue === 'gate' ? id.gate?.source === 'platform' : id.bitget?.source === 'platform';
      const symbols = new Set<string>(ledgerByVenue[venue]);
      for (const s of mirrorByVenue?.[venue] ?? []) symbols.add(s.toUpperCase());

      let listedOrders: Awaited<ReturnType<CatchVenueAdapter['allOpenOrdersDetailed']>> = [];
      let venueListed = true;
      try {
        if (pastStop()) throw new Error('服务停止时限已到');
        listedOrders = await adapter.allOpenOrdersDetailed({ signal: AbortSignal.timeout(callTimeout()) });
        for (const ord of listedOrders) {
          if (ord.clientOrderId.startsWith(adapter.orderPrefix)) {
            symbols.add(ord.symbol.toUpperCase());
          }
        }
      } catch (cause) {
        venueListed = false;
        hooks.log(`cex-wick: 崩溃后读取 ${label} 挂单失败，按镜像与本地账本撤单：${sanitizeErrorText(cause, 140)}`);
      }

      const failed: string[] = [];
      const beforeSend = () => assertActiveCredentials(id);
      const cancelSymbolOnce = async (symbol: string, stageLabel: string): Promise<boolean> => {
        try {
          // For shared platform Gate/Bitget, only cancel prefixed orders individually if Gate lacks prefix filtering.
          if (isPlatform && venue === 'gate') {
            const open = listedOrders.filter(o => o.symbol.toUpperCase() === symbol && o.clientOrderId.startsWith(adapter.orderPrefix));
            for (const ord of open) {
              await adapter.cancelOrder(symbol, ord.clientOrderId, {
                orderId: ord.orderId,
                signal: AbortSignal.timeout(callTimeout()),
                beforeSend,
              });
            }
            return true;
          }
            if (adapter.cancelAllOpenOrders) {
              await adapter.cancelAllOpenOrders(symbol, {
                signal: AbortSignal.timeout(callTimeout()),
                beforeSend,
              });
              return true;
            }
            const open = listedOrders.filter(o => o.symbol.toUpperCase() === symbol && o.clientOrderId.startsWith(adapter.orderPrefix));
            for (const ord of open) {
              await adapter.cancelOrder(symbol, ord.clientOrderId, {
                orderId: ord.orderId,
                signal: AbortSignal.timeout(callTimeout()),
                beforeSend,
              });
            }
            return true;
        } catch (cause) {
          hooks.log(`cex-wick: 崩溃后${stageLabel} ${label}:${symbol} 挂单失败：${sanitizeErrorText(cause, 140)}`);
          return false;
        }
      };

      const cancelSymbol = async (symbol: string): Promise<boolean> => {
        for (let attempt = 0; attempt <= delays.length; attempt++) {
          if (attempt > 0) {
            const wait = Math.min(delays[attempt - 1]!, deadline() - Date.now());
            if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
          }
          if (pastStop() || (attempt > 0 && deadline() - Date.now() <= 0)) return false;
          if (await cancelSymbolOnce(symbol, `撤销（第 ${attempt + 1} 次）`)) return true;
        }
        return false;
      };

      const queue = [...symbols];
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (let symbol = queue.shift(); symbol !== undefined; symbol = queue.shift()) {
          if (!(await cancelSymbol(symbol))) failed.push(symbol);
        }
      }));

      let remaining: string[] | null = null;
      let recheck = '复核挂单读取失败';
      const recancelled: string[] = [];
      const recancelFailed: string[] = [];
      if (pastStop()) {
        recheck = '服务停止时限已到，未复核挂单';
      } else {
        try {
          const rows = await adapter.allOpenOrdersDetailed({ signal: AbortSignal.timeout(callTimeout()) });
          listedOrders = rows;
          remaining = [...new Set(rows.filter(r => r.clientOrderId.startsWith(adapter.orderPrefix)).map(r => r.symbol.toUpperCase()))];
        } catch {
          remaining = null;
        }
        if (remaining?.length && deadline() - Date.now() > 0) {
          await Promise.all(remaining.map(async symbol => {
            if (pastStop()) { recancelFailed.push(symbol); return; }
            (await cancelSymbolOnce(symbol, '复核补撤') ? recancelled : recancelFailed).push(symbol);
          }));
        }
      }

      const clean = remaining !== null && remaining.length === 0;
      if (!clean) dirtyVenues.add(venue);
      const parts = [symbols.size ? `${label} 已撤销 ${symbols.size - failed.length}/${symbols.size} 个标的的挂单` : `${label} 未发现需要撤销的挂单`];
      if (!venueListed) parts.push(`撤单前未能读取 ${label} 挂单列表（按镜像与本地账本）`);
      if (failed.length) parts.push(`${failed.sort().join('、')} 撤单失败或未发出`);
      parts.push(remaining === null ? recheck : remaining.length ? `复核仍有挂单：${remaining.join('、')}` : '复核无剩余挂单');
      if (recancelled.length) parts.push(`已补撤 ${recancelled.sort().join('、')}，请到交易所确认`);
      if (recancelFailed.length) parts.push(`${recancelFailed.sort().join('、')} 补撤失败`);
      return parts.join('，');
    }));

    return { text: results.join('；'), dirtyVenues };
  }

  function syncIdentityForNextLoop(): void {
    if (!needsIdentitySync || mutating || shut) return;
    needsIdentitySync = false;
    if (managed) {
      try {
        activeIdentity = resolveManagedIdentity();
        activeFingerprint = null;
        activePlatformBitgetFingerprint = resolvePlatformBitgetFingerprint(activeIdentity);
        error = null;
        stage = 'starting';
      } catch (cause) {
        activeIdentity = null;
        activeFingerprint = null;
        activePlatformBitgetFingerprint = null;
        error = sanitizeErrorText(cause, 200);
        stage = 'error';
        hooks.log(`cex-wick: 平台账户变更后重新校验托管配置失败：${error}`);
      }
      return;
    }
    try {
      const loaded = readCredentialsWithFingerprint(dir);
      if (!loaded) {
        storedFileOnDisk = false;
        activeIdentity = null;
        activeFingerprint = null;
        activePlatformBitgetFingerprint = null;
        if (!tryEnterObserveMode() && stage !== 'error') {
          observeMode = false;
          stage = 'none';
        }
        return;
      }
      storedFileOnDisk = true;
      checkStoredCredentialsConflicts(loaded.credentials, currentConflicts());
      activeIdentity = resolvePageIdentity(loaded.credentials);
      activeFingerprint = loaded.fingerprint;
      activePlatformBitgetFingerprint = resolvePlatformBitgetFingerprint(activeIdentity);
      observeMode = false;
      error = null;
      stage = 'starting';
    } catch (cause) {
      storedFileOnDisk = hasRawCredentialsFile(dir);
      activeIdentity = null;
      activeFingerprint = null;
      activePlatformBitgetFingerprint = null;
      observeMode = false;
      error = sanitizeErrorText(cause, 200);
      stage = 'error';
      hooks.log(`cex-wick: 平台账户变更后重新校验账户配置失败：${error}`);
    }
  }

  async function loop(ctx: RunContext): Promise<void> {
    try {
      while (!ctx.stopped() && !shut) {
        syncIdentityForNextLoop();
        const myGen = generation;
        const id = activeIdentity;
        const runnable = Boolean(id) || observeMode;
        if (!runnable || stage === 'error' || mutating) {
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
          await (usesWorker() ? runWorkerGeneration(id, myGen, ctx) : runOneGeneration(id, myGen, ctx));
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
    releaseLiveQuotaReservation();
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
    if (threadHandle) return threadHandle.mirror?.busy ?? ['CEX 接针工作线程状态未知'];
    if (mutating) return ['CEX 接针正在变更账户配置'];
    if (crashLedgerCheck) return crashLedgerBlockers();
    return [];
  }

  function busySymbols(): { binance: Set<string>; gate: Set<string>; bitget: Set<string> } {
    const binance = new Set<string>();
    const gate = new Set<string>();
    const bitget = new Set<string>();
    if (engine) {
      const syms = engine.busySymbols();
      for (const s of syms.binance) binance.add(s);
      for (const s of syms.gate) gate.add(s);
      for (const s of syms.bitget) bitget.add(s);
    } else if (threadHandle?.mirror) {
      for (const s of threadHandle.mirror.busySymbols.binance) binance.add(s);
      for (const s of threadHandle.mirror.busySymbols.gate) gate.add(s);
      for (const s of threadHandle.mirror.busySymbols.bitget) bitget.add(s);
    }
    const held: WickHeldSymbolsByVenue = arbiter.heldSymbols();
    if (activeUsesOil()) {
      for (const s of held.binance) binance.add(s);
    }
    if (activeUsesPlatformGate()) {
      for (const s of held.gate) gate.add(s);
    }
    if (activeUsesPlatformBitget()) {
      for (const s of held.bitget) bitget.add(s);
    }
    return { binance, gate, bitget };
  }

  function isStartingOrUnverified(): boolean {
    return stage === 'starting' || mutating || (stage === 'error' && !claimsVerified);
  }

  return {
    views,
    loop,
    beginStop,
    drain,
    engine: () => engine,
    busy: busyReasons,
    busySymbols,
    usesOilBinance: activeUsesOil,
    usesPlatformBitget: activeUsesPlatformBitget,
    usesPlatformGate: activeUsesPlatformGate,
    isStarting: () => stage === 'starting' || mutating,
    isStartingOrDegraded: () => stage === 'starting' || mutating || stage === 'error',
    isStartingOrUnverified,
    oilSwitchBlockers: () => {
      if (mutating && pendingUsesOil) {
        return ['CEX 接针正在配置复用 oil 的 Binance 账户，请稍候再试'];
      }
      if (!activeIdentity || activeIdentity.binanceSource !== 'oil') return [];
      const lead = activeIdentity.managed
        ? 'CEX 接针（config.json 托管）正在复用 oil 的 Binance 账户，请先从配置中移除 cexWick 或改为独立 Binance 账户后再关闭执行账户'
        : 'CEX 接针正在复用 oil 的 Binance 账户，请先在「CEX 接针」页停止并移除账户（或切换为独立 Binance 账户）后再关闭执行账户';
      const details = busyReasons();
      return [lead, ...(details.length ? details : stage === 'starting' ? ['CEX 接针正在初始化核对'] : [])];
    },
    platformBitgetChangeBlockers: () => {
      if (!activeUsesPlatformBitget()) return [];
      const details = busyReasons();
      if (details.length > 0) return details;
      const bgBusy = busySymbols().bitget;
      if (bgBusy.size > 0) {
        return [`CEX 接针仍持有平台 Bitget L205 占用（${[...bgBusy].slice(0, 4).join('、')}）`];
      }
      if (isStartingOrUnverified()) {
        return ['CEX 接针正在初始化或异常降级后尚未核实平台 Bitget 账户占用（L205 隔离），请先在「CEX 接针」页确认停止或清除后再变更'];
      }
      return [];
    },
    notifyPlatformBitgetChanged: () => {
      const plat = source.platformBitgetCredentials?.();
      if (!activeIdentity) {
        // Recover if page/managed config waits on platform Bitget and it was added/fixed cleanly.
        const recoverable = !observeMode && !mutating && !shut && (managed || (storedFileOnDisk && !crashCleanup))
          && !isStartingOrUnverified() && busyReasons().length === 0;
        if (recoverable && plat) {
          needsIdentitySync = true;
          generation += 1;
          notifyWake();
        }
        return;
      }
      if (activeIdentity.bitget?.source !== 'platform') return;
      const cur = activeIdentity.bitget;
      const changed = !plat
        || plat.userId !== cur.accountId
        || plat.apiKey !== cur.credentials.apiKey
        || plat.apiSecret !== cur.credentials.apiSecret
        || plat.passphrase !== cur.credentials.passphrase
        || !isCredentialsIntact();
      if (changed && !isStartingOrUnverified() && busyReasons().length === 0) {
        needsIdentitySync = true;
        generation += 1;
        genAbort?.abort();
        notifyWake();
      }
    },
    gateIdentities: () => {
      const list: { apiKey?: string; userId?: string }[] = [];
      if (activeIdentity?.gate) {
        list.push({ apiKey: activeIdentity.gate.credentials.apiKey, userId: activeIdentity.gate.accountId });
      }
      if (pendingGateIdentity) {
        list.push({ ...pendingGateIdentity });
      }
      if (source.managedGateCredentials) {
        list.push({
          apiKey: source.managedGateCredentials.apiKey,
          ...(source.config?.gate?.accountId ? { userId: source.config.gate.accountId } : {}),
        });
      }
      try {
        const stored = readCredentialsWithFingerprint(dir);
        if (stored?.credentials.gate) {
          const gate = stored.credentials.gate;
          list.push({
            ...(gate.apiKey ? { apiKey: gate.apiKey } : {}),
            ...(gate.accountId ? { userId: gate.accountId } : {}),
          });
        }
      } catch { /* ignore unreadable disk credentials */ }
      return list;
    },
    accountKeys: activeAccountKeys,
  };
}
