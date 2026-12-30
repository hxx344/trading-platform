// The trading service entry on mainnet: declarative modular assembly with deterministic LIFO lifecycle.
// Owns a dedicated data directory and listens on loopback (and on the one address config.host names).
// The ASTER pairs (margin-balance transfers, ADL, bilateral unwind) are retired (docs/pair-removal.md): their config,
// keys and tables are left as they are for a rollback, and nothing here reads or writes them.
import { mkdirSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createAgyCliRunner, createAiExecutionGate, withAiExecutionGate } from '../ai/agy-runner.ts';
import { assetModule } from '../asset/module.ts';
import { AsterClient, RequestBudget } from '../aster/client.ts';
import { readComponentBuild } from '../component-build.ts';
import type { VenueConnector } from '../connector.ts';
import { ContractError, type Venue } from '../contracts.ts';
import { installCrashGuard } from '../crash-guard.ts';
import { DATABASE_FILES, assertDedicatedDataDir, claimDataDirEnvironment } from '../data-dir.ts';
import { dexTradeRequestReader } from '../dex/http.ts';
import { pushedBooks } from '../dual-leg/pushed-books.ts';
import { createExecutor, type Executor, type ExternalConflictCheck } from '../executor.ts';
import { PASSWORD_FILE, hashPassword, loadPasswordHash } from '../login-password.ts';
import { createMarketClient, type MarketClient } from '../market/ipc.ts';
import type { PerpetualMonitor } from '../monitor/perpetual.ts';
import { detectFundingLegSwitch, fundingSignal, type FundingQuoteReader } from '../native-spread/funding-guard.ts';
import { createNativeDepth, type NativeDepth } from '../native-spread/execution-depth.ts';
import { createNativeRules } from '../native-spread/rules.ts';
import type { FlashView } from '../news/feed.ts';
import { checkSocketOptions, runExecutor } from '../runtime.ts';
import { openSessionStore, sessionEpoch } from '../sessions.ts';
import { openStore } from '../store.ts';
import { createAlertInfra, marketAlertHooks, shouldOpenMonitorOutbox } from './alerts-assembly.ts';
import type { BackupHealthOptions } from './backup-health.ts';
import { configFingerprint, fingerprintReader } from './config-fingerprint.ts';
import { activeConfig, formatConfigSummary, isDefaultModuleDisabled, loadServiceConfig, loadServiceSecrets, resolveDexRuntimeMode, urlHost, type ServiceConfig, type ServiceSecrets } from './config.ts';
import { readCrowdSec } from './crowdsec.ts';
import { assembleDomainRuntimes, type LateDomainRefs } from './domain-assembly.ts';
import { nativeSpreadExecution, verifyNativeSpreadExecution } from './executor-capabilities.ts';
import { assembleExecutorModules, SERVICE_MODULE_KEYS } from './executor-modules.ts';
import { healthCategory, optionsCategory, type AlertGroup } from './feishu-alerts.ts';
import { createNotifier, type Notifier } from './feishu.ts';
import { submitImportRequest } from './import-channel.ts';
import { readImportResult } from './import-handoff.ts';
import { independentTradeRequestReaders } from './independent-trade-requests.ts';
import { wireL205Arbiter } from './l205-wiring.ts';
import { createLossBreaker } from './loss-breaker.ts';
import { createServiceLifecycle, runIsolatedShutdownSteps } from './lifecycle.ts';
import { guardModuleSwitch } from './module-guard.ts';
import { buildServiceModuleManifest } from './module-registry.ts';
import { moduleStates } from './module-switch.ts';
import { assembleNativeVenues, syncHyperliquidAccount, syncNativeVenueAccount, syncVariationalAccount } from './native-accounts-assembly.ts';
import { prepareObserverModules } from './observer-modules.ts';
import { executorHynixPeers, prepareOil, registerOilAccounts, strandedOilJobs, type OilRulesRuntime, type OilRuntime } from './oil.ts';
import { createOptionsSupervisor, type OptionsSupervisor } from './options.ts';
import { createRollbackPreviewView } from './rollback-preview.ts';
import { buildServiceBackgroundTasks, buildServiceStatusView, detectInstallRestartSignal, type StartOptions } from './runtime-assembly.ts';
import { createServiceLog, teeStream, type ServiceLog } from './service-log.ts';
import { createSummary } from './summary.ts';
import { createTickerTapeService } from './ticker-tape.ts';
import { legacyUpdateJob } from './update-legacy.ts';
import type { Watch } from './watch.ts';

export type { StartOptions };
export { marketAlertHooks, runIsolatedShutdownSteps, shouldOpenMonitorOutbox, syncHyperliquidAccount, syncNativeVenueAccount, syncVariationalAccount };

/** Under systemd's TimeoutStopSec (30 s), leaving time for the final alert flush. */
const DRAIN_MS = 20_000;
/** Longer than the lease a crashed instance leaves behind (60 s). */
const LEASE_WAIT_MS = 65_000;

export interface ServiceWiring {
  executor: Executor;
  /** The main process's shared Aster client (budget limits from config.budget). */
  client: AsterClient;
  /** Config changes that did not apply, for the operator. */
  warnings: string[];
}

/** Builds the connectors and the executor on an open store and takes the writer lease. */
export async function wireService(
  config: ServiceConfig,
  _secrets: ServiceSecrets,
  store: ReturnType<typeof openStore>,
  {
    fetchImpl,
    now = Date.now,
    log = (line: string) => process.stderr.write(`${line}\n`),
    leaseWaitMs = LEASE_WAIT_MS,
    oil,
    getOilRules,
    variationalConnector,
    hyperliquidConnector,
    venueConnectors = [],
    enableNativeSpreads, nativeDepth,
    syncVariationalAccount: syncVar,
    syncHyperliquidAccount: syncHl,
    syncVenueAccounts,
    configuredExternalVenues,
    checkExternalNativeConflict,
    checkExternalConflict,
    fundingQuote,
  }: {
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
    now?: () => number;
    log?: (line: string) => void;
    leaseWaitMs?: number;
    oil?: OilRuntime;
    getOilRules?: () => OilRulesRuntime | undefined;
    variationalConnector?: VenueConnector;
    hyperliquidConnector?: VenueConnector;
    venueConnectors?: readonly VenueConnector[];
    enableNativeSpreads?: boolean;
    nativeDepth?: NativeDepth;
    syncVariationalAccount?: (executor: Executor) => void;
    syncHyperliquidAccount?: (executor: Executor) => void;
    syncVenueAccounts?: (executor: Executor) => void;
    configuredExternalVenues?: () => readonly Venue[];
    fundingQuote?: FundingQuoteReader;
    checkExternalNativeConflict?: (symbol: string, venues: readonly Venue[], action?: 'open' | 'close') => void;
    checkExternalConflict?: (request: ExternalConflictCheck) => (() => void) | void;
  } = {},
): Promise<ServiceWiring> {
  const budget = new RequestBudget({ ...config.budget, now });
  const client = new AsterClient({ budget, ...(fetchImpl ? { fetchImpl } : {}) });
  // With oil or Variational / screener, enable native spreads and register available connectors.
  const nativeSpreads = !!oil || !!enableNativeSpreads || !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'").get();
  const connectors = [...(oil?.connectors ?? []), ...(variationalConnector ? [variationalConnector] : []), ...(hyperliquidConnector ? [hyperliquidConnector] : []), ...venueConnectors];
  let readHynixPeers: ReturnType<typeof executorHynixPeers> | undefined;
  const executor: Executor = createExecutor({
    store,
    connectors,
    environment: 'mainnet',
    now,
    ...(nativeSpreads ? {
      nativeDepth,
      nativeRules: (db, hooks) => createNativeRules(db, {
        ...hooks,
        funding: pair => fundingQuote ? fundingSignal(pair, fundingQuote, now()) : null,
        fundingSwitch: (pair, currentGapPct) => {
          if (!fundingQuote) return null;
          const activeVenues = hooks.boundVenues
            ? [...hooks.boundVenues()]
            : executor.accounts().map(a => a.venue);
          const openAnnPct = 'automation' in pair && pair.automation && typeof pair.automation === 'object'
            && 'funding' in (pair.automation as Record<string, unknown>)
            && (pair.automation as { funding?: { openAnnPct?: number } }).funding?.openAnnPct !== undefined
            ? (pair.automation as { funding: { openAnnPct: number } }).funding.openAnnPct
            : currentGapPct;
          return detectFundingLegSwitch(pair, currentGapPct, { openAnnPct }, fundingQuote, now(), activeVenues);
        },
      }),
    } : {}),
    ...(checkExternalNativeConflict ? { checkExternalNativeConflict } : {}),
    ...(checkExternalConflict ? { checkExternalConflict } : {}),
    checkHynixRebalance(venue, key, held) {
      const rules = getOilRules?.();
      if (!rules) throw new ContractError(503, 'rules_unavailable', '无法核对海力士规则持仓，暂不能手动调平');
      rules.checkHynixRebalance(venue, key);
      if (oil) oil.hynix.checkCrossRebalance(venue, held, readHynixPeers?.() ?? []);
    },
  });
  readHynixPeers = oil ? executorHynixPeers(oil, executor, { now, ...(configuredExternalVenues ? { configuredExternalVenues } : {}) }) : undefined;
  const warnings: string[] = [];
  try {
    // A crashed instance leaves its lease for up to a minute; wait it out here rather than crash-looping under systemd.
    const deadline = Date.now() + leaseWaitMs;
    let waiting = false;
    while (!executor.acquire()) {
      if (Date.now() >= deadline) throw new Error('另一个实例持有写入租约，等待后仍未释放；请确认没有其他实例在运行');
      if (!waiting) { log('上一实例的写入租约尚未过期，等待中'); waiting = true; }
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
    if (oil) registerOilAccounts(oil, executor);
    syncVar?.(executor);
    syncHl?.(executor);
    syncVenueAccounts?.(executor);
    const extraVenues: Venue[] = [
      ...(variationalConnector && executor.accounts().some(account => account.venue === 'variational') ? ['variational' as const] : []),
      ...(hyperliquidConnector && executor.accounts().some(account => account.venue === 'hyperliquid') ? ['hyperliquid' as const] : []),
      ...venueConnectors.map(connector => connector.venue).filter(venue => executor.accounts().some(account => account.venue === venue)),
    ];
    for (const text of strandedOilJobs(executor, oil?.config, extraVenues)) { log(text); warnings.push(text); }
  } catch (error) { executor.close(); throw error; }
  return { executor, client, warnings };
}

/** Opens the data directory, wires the executor and runs it with the alerts until shutdown. */
export async function startService(options: StartOptions & { backupHealth?: BackupHealthOptions | false }): Promise<ReturnType<typeof runExecutor>> {
  if (options.socketPath !== undefined) checkSocketOptions(options.socketPath, options.port ?? options.config.port);
  // Pin the private executor's component before taking any account locks.
  const executionBuild = options.socketPath !== undefined ? options.executionBuild ?? readComponentBuild(fileURLToPath(new URL('../..', import.meta.url)), 'executor') : undefined;
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  claimDataDirEnvironment(options.dir, 'mainnet');
  // From here on, what the service writes to stdout and stderr (both go to the journal) also lands in the page's log tab.
  // A file that cannot be opened only costs the tab: the journal still has every line.
  let logs: ServiceLog | null = null;
  let untee: () => void = () => undefined;
  try {
    const opened = logs = createServiceLog({ file: join(options.dir, 'logs.sqlite') });
    const undo = [teeStream(process.stdout, opened), teeStream(process.stderr, opened)];
    untee = () => { for (const step of undo) step(); };
  } catch (error) {
    process.stderr.write(`页面日志库无法打开，日志页不可用：${error instanceof Error ? error.message.slice(0, 200) : String(error)}\n`);
  }
  const marketClient = options.marketSocketPath ? createMarketClient(options.marketSocketPath) : undefined;
  const closeLogs = () => { marketClient?.close(); untee(); try { logs?.close(); } catch { /* best effort */ } };
  try { return await startWired({ ...options, executionBuild, marketClient }, logs, closeLogs); }
  catch (error) { closeLogs(); throw error; }
}

async function startWired(
  options: StartOptions & { marketClient?: MarketClient; backupHealth?: BackupHealthOptions | false },
  logs: ServiceLog | null,
  closeLogs: () => void,
): Promise<ReturnType<typeof runExecutor>> {
  const {
    config, configPath, secrets, dir, fetchImpl, notifyFetch, port = config.port, socketPath, executionBuild,
    configBuild, marketClient, marketSocketPath, leaseWaitMs, importDir, modules, configuredOilAccounts, password,
    app, oilFetch, okxFetch, monitorFetch, variationalFetch, hyperliquidFetch, bitgetFetch, gateFetch, lighterFetch,
    rhLighterFetch, optionsFetch, optionsPreflightMs, optionsRetryMs, optionsAiRunner, dailyReportAiRunner,
    optionsIv: optionsIvOptions, watchOptions, updateFetch, news: newsOptions, varScreener: varScreenerOptions,
    apyx: apyxOptions, capYt: capYtOptions, tokenRegime: tokenRegimeOptions, onchainDiscount: onchainDiscountOptions, fundingArb: fundingArbOptions,
    exdivArb: exdivArbOptions, dexSocketPath, mevOptions,
  } = options;

  const moduleLog = (line: string): void => { process.stderr.write(`${line}\n`); };
  const lifecycle = createServiceLifecycle();

  try {
    const aiGate = createAiExecutionGate();
    const gatedOptionsAiRunner = withAiExecutionGate(
      optionsAiRunner ?? createAgyCliRunner({ workDir: join(dir, 'options-ai-work') }),
      aiGate,
    );
    const gatedDailyReportRunner = withAiExecutionGate(
      dailyReportAiRunner ?? createAgyCliRunner({ workDir: join(dir, 'daily-report-work') }),
      aiGate,
    );
    const updates = socketPath === undefined ? (await import('./update.ts')).createServiceUpdates(importDir, updateFetch) : undefined;
    // Bound to the password, so `install.sh --set-password` ends every session (sessions.ts).
    const sessions = openSessionStore({ file: join(dir, 'http-session'), epoch: sessionEpoch(password) });

    let collector: PerpetualMonitor | null = null;
    const pushed = pushedBooks(() => collector, Date.now);
    const oil = config.oil
      ? await prepareOil(config.oil, secrets.exchanges, { ...(oilFetch ? { fetchImpl: oilFetch } : {}), pushed, marketClient })
      : undefined;
    if (oil) lifecycle.register('oil.locks.release', () => oil.locks.release());

    let storeRef: ReturnType<typeof openStore> | undefined;
    let optionsSupervisor: OptionsSupervisor | undefined;
    let venuesRef: ReturnType<typeof assembleNativeVenues> | undefined;
    const refs: LateDomainRefs = {};
    const lossBreaker = createLossBreaker({ dir, log: moduleLog });
    lifecycle.register('lossBreaker.close', () => lossBreaker.close());
    const allConfiguredOilAccounts = () => oil?.config.accounts ?? configuredOilAccounts ?? config.oil?.accounts;
    const l205 = wireL205Arbiter({
      executorDb: () => storeRef?.db,
      oil: () => oil,
      configuredOilAccounts: allConfiguredOilAccounts,
      oilRules: () => refs.oilRules,
      oilBinanceBinding: () => allConfiguredOilAccounts()?.find(a => a.venue === 'binance'),
      platformOkxAccountKey: () => {
        const creds = venuesRef?.okxAccount?.credentials();
        if (creds) return `okx:mainnet:${creds.userId}`;
        const oilOkx = allConfiguredOilAccounts()?.find(a => a.venue === 'okx');
        return oilOkx ? `okx:${oilOkx.environment}:${oilOkx.accountId}` : undefined;
      },
      platformBitgetAccountKey: () => {
        const creds = venuesRef?.bitgetAccount.credentials();
        return creds ? `bitget:mainnet:${creds.userId}` : undefined;
      },
      platformGateAccountKey: () => {
        const uid = venuesRef?.gateAccount.activeIdentities()[0]?.userId;
        return uid ? `gate:mainnet:${uid}` : undefined;
      },
      apyx: () => refs.apyx,
      exdivArb: () => refs.exdivArb,
      crossEx: () => refs.crossEx,
      options: () => optionsSupervisor,
      fundingbook: () => refs.fundingbook,
    }, { dir, log: moduleLog, openGate: lossBreaker.openBlock });
    lifecycle.register('l205.close', () => l205.close());

    let optionsNotify: ((text: string) => void) | null = null;
    const optionsEarly: string[] = [];
    let readNewsFlash: (() => Promise<FlashView | null>) | null = null;
    const newsEnabled = config.news !== false && newsOptions !== undefined;
    if (config.options) {
      const created = createOptionsSupervisor(
        config.options,
        secrets.bybitOptions,
        dir,
        {
          marketClient,
          ...(optionsFetch ? { fetchImpl: optionsFetch } : {}),
          ...(optionsPreflightMs === undefined ? {} : { preflightTimeoutMs: optionsPreflightMs }),
          ...(optionsRetryMs === undefined ? {} : { retryMs: optionsRetryMs }),
          aiRunner: gatedOptionsAiRunner,
          checkL205Order: l205.optionsCheck,
          openGate: lossBreaker.openBlock,
          ...(newsEnabled ? { readNewsFlash: () => readNewsFlash ? readNewsFlash() : Promise.resolve(null) } : {}),
        },
        { notify: text => { if (optionsNotify) optionsNotify(text); else optionsEarly.push(text); }, log: moduleLog },
      );
      optionsSupervisor = created;
      await created.start();
      lifecycle.register('options.stop', () => created.stop());
    }

    const store = openStore(join(dir, DATABASE_FILES.mainnet));
    storeRef = store;
    lifecycle.register('store.close', () => store.close(), { runtimeOwned: true });

    const observation = prepareObserverModules({
      config,
      dir,
      marketClient,
      news: newsOptions,
      varScreener: varScreenerOptions,
      externalFunding: () => {
        const source = refs.monitor?.perpetual;
        return source ? { running: () => source.running(), quotes: () => source.liveQuotes() } : null;
      },
    });
    readNewsFlash = observation.readNewsFlash ?? null;

    let executorRef: Executor | null = null;
    let notifierRef: Notifier | null = null;
    const earlyFaults: string[] = [];
    const notifyJobFault = (text: string): void => {
      if (notifierRef) { notifierRef.notify(text, 'job-fault'); return; }
      moduleLog(text);
      earlyFaults.push(text);
    };

    const venues = assembleNativeVenues({
      config, secrets, dir, db: store.db, oil, configuredOilAccounts, marketClient,
      varDirectory: observation.varDirectory, fetchImpl, oilFetch, okxFetch, monitorFetch,
      variationalFetch, hyperliquidFetch, bitgetFetch, gateFetch, lighterFetch, rhLighterFetch,
      getExecutor: () => executorRef,
      getExdivArb: () => refs.exdivArb,
      getPerpetual: () => refs.monitor?.perpetual,
      notifyJobFault,
      log: moduleLog,
    });
    venuesRef = venues;

    const wiring = await wireService(config, secrets, store, {
      fundingQuote: (venue, symbol) => refs.monitor?.perpetual?.fundingQuote(venue, symbol),
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(leaseWaitMs === undefined ? {} : { leaseWaitMs }),
      ...(oil ? { oil, getOilRules: () => refs.oilRules } : {}),
      variationalConnector: venues.varConnector,
      hyperliquidConnector: venues.hlConnector,
      venueConnectors: venues.venueConnectors,
      enableNativeSpreads: venues.enableNativeSpreads,
      nativeDepth: oil && !oilFetch ? createNativeDepth() : undefined,
      configuredExternalVenues: venues.configuredExternalVenues,
      syncVariationalAccount: exec => { executorRef = exec; venues.variationalSession.syncTradingAccount(); },
      syncHyperliquidAccount: exec => { executorRef = exec; venues.hyperliquidAccount.syncTradingAccount(); },
      syncVenueAccounts: exec => { executorRef = exec; venues.syncVenueAccounts(); },
      checkExternalNativeConflict: l205.checkExternalNativeConflict,
      checkExternalConflict: l205.checkExternalExecutorConflict,
    });
    const { executor, client, warnings } = wiring;
    executorRef = executor;
    lifecycle.register('executor.close', () => executor.close(), { runtimeOwned: true });

    const alerts = createAlertInfra({
      config, secrets, dir, db: store.db, executor, oil, options: optionsSupervisor,
      hasOptionsIv: Boolean(optionsIvOptions && !isDefaultModuleDisabled(config, 'optionsIv')),
      hasApyx: Boolean(apyxOptions),
      hasTokenRegime: Boolean(tokenRegimeOptions && !isDefaultModuleDisabled(config, 'tokenRegime')),
      hasOnchainDiscount: Boolean(onchainDiscountOptions && !isDefaultModuleDisabled(config, 'onchainDiscount')),
      hasFundingArb: Boolean(fundingArbOptions && !isDefaultModuleDisabled(config, 'fundingArb')),
      notifyFetch,
      chainArbNotificationExpiry: (key, text) => {
        let deadline: number | null = null;
        const current = refs.monitor?.chainArbBackground?.notificationsCurrent(key, text, expires => { deadline = expires; });
        return current ? deadline : null;
      },
      alertGroups: () => new Set<AlertGroup>([
        'system', 'crowdsec', 'mev', 'fundingbook',
        ...(refs.crossEx ? ['crossex' as const] : []),
        ...(oil || executor.nativeConfigured() ? ['trading' as const] : []),
        ...(refs.apyx ? ['apyx' as const] : []),
        ...(refs.capYt ? ['cap-yt' as const] : []),
        ...(refs.exdivArb ? ['exdiv-arb' as const] : []),
        ...(refs.fundingArb ? ['funding-arb' as const] : []),
        ...(refs.tokenRegime ? ['token-regime' as const] : []),
        ...(refs.onchainDiscount ? ['onchain-discount' as const] : []),
        ...(optionsSupervisor ? ['options' as const] : []),
        ...(refs.dex ? ['dex' as const] : []),
      ]),
      lifecycle,
      createNotifier,
      createSummary,
      log: moduleLog,
    });

    optionsNotify = text => alerts.notifier.notify(`【期权】${text}`, optionsCategory(text));
    for (const text of optionsEarly.splice(0)) optionsNotify(text);

    const effectiveDexSocketPath = resolveDexRuntimeMode(config) === 'on' ? dexSocketPath : undefined;
    let watch: Watch | null = null;
    let runtimeStatusReader: () => Record<string, unknown> = () => ({});

    const domains = assembleDomainRuntimes({
      config, secrets, dir, port, socketPath, marketSocketPath, effectiveDexSocketPath, password,
      db: store.db, executor, oil, configuredOilAccounts, options: optionsSupervisor, marketClient, logs, l205, lossBreaker, venues, alerts,
      lifecycle, refs, varDirectory: observation.varDirectory, readNewsFlash: observation.readNewsFlash,
      readVarScreener: observation.readVarScreener, fetchImpl, oilFetch, okxFetch, bitgetFetch, monitorFetch, notifyFetch, gateFetch,
      optionsIv: optionsIvOptions, apyx: apyxOptions, capYt: capYtOptions, tokenRegime: tokenRegimeOptions,
      onchainDiscount: onchainDiscountOptions,
      fundingArb: fundingArbOptions, exdivArb: exdivArbOptions, mevOptions,
      dailyReportRunner: gatedDailyReportRunner,
      setCollector: next => { collector = next; },
      readRuntimeStatus: () => runtimeStatusReader(),
      readWatchStatus: () => watch?.status() ?? null,
      log: moduleLog,
    });

    domains.health.configureBackup({
      ...(options.backupHealth !== undefined ? { backup: options.backupHealth } : {}),
      notifyKeyed: (key, text) => {
        const category = healthCategory(text);
        if (secrets.feishu !== null) {
          const outcome = alerts.notifier.enqueue(text, { category, onceKey: key });
          return { outboxId: outcome.outboxId, deduplicated: Boolean(outcome.deduplicated) };
        }
        const queued = alerts.notifier.notifyOnce(key, text, category);
        return { outboxId: null, deduplicated: !queued };
      },
    });

    const oilText = `${oil ? `；原油执行账户 ${oil.config.accounts.length} 个` : ''}${optionsSupervisor ? `；期权账户 1 个${optionsSupervisor.running() ? '' : '（未启动，后台重试）'}` : ''}`;
    alerts.emitStartupNotices(oilText, warnings, earlyFaults);
    notifierRef = alerts.notifier;

    const statusView = buildServiceStatusView({ config, domains, client, alerts, getWatch: () => watch, modules, importDir });
    runtimeStatusReader = statusView;

    const moduleManifest = buildServiceModuleManifest({
      config, db: store.db, executor, oil, options: optionsSupervisor, marketClient, effectiveDexSocketPath,
      newsOptions, varScreenerOptions, observation, venues, domains, notifier: alerts.notifier, log: moduleLog,
      nativeSpreadExecution, verifyNativeSpreadExecution, assetModule,
    });
    const boundModules = assembleExecutorModules(moduleManifest, SERVICE_MODULE_KEYS);
    const tickerTapeService = createTickerTapeService({
      dir,
      monitor: () => domains.monitor,
      optionsIv: () => domains.optionsIv?.monitor ?? null,
      varDirectory: () => observation.varDirectory?.allDetails() ?? null,
      heldPositions: {
        asset: () => domains.asset?.cachedHeldPositions?.() ?? null,
        nativePortfolio: () => (executor.nativeConfigured() ? executor.nativePortfolioAccounts() : null),
        crossEx: () => domains.crossEx?.readonlyState() ?? null,
        exdivArb: () => domains.exdivArb?.engine?.heldPositionsSummary() ?? null,
        options: () => (optionsSupervisor
          ? { running: () => optionsSupervisor.running(), state: () => optionsSupervisor.views.state() }
          : null),
        oilPositions: () => oil?.market.positionsView() ?? null,
        hynixPositions: () => oil?.hynix.positionsView() ?? null,
        goldoilPositions: () => oil?.goldoil.positionsView() ?? null,
        apyxExec: () => domains.apyx?.views.exec?.heldPositionsSummary() ?? null,
        apyxFlashLoop: () => domains.apyx?.views.flashLoop?.heldPositionsSummary() ?? null,
      },
    });

    return runExecutor({
      executor, store, dir, port, socketPath, executionBuild, configBuild, app, sessions,
      readTokens: domains.readTokens, security: domains.security.bridge,
      moduleHttp: boundModules.http,
      onStatusSource: read => { runtimeStatusReader = read; },
      tradeRequests: {
        ...independentTradeRequestReaders({
          crossEx: domains.crossEx,
          apyx: domains.apyx?.views.exec, apyxFlashLoop: domains.apyx?.views.flashLoop,
          options: optionsSupervisor?.views, mev: domains.mev.views,
          exdivArb: domains.exdivArb?.engine, exdivArbBitgetKoru: domains.exdivArb?.bitgetKoru,
        }),
        dex: dexTradeRequestReader(domains.dex?.forward),
        'oil-rules': domains.oilRules?.tradeRequests,
      },
      shell: boundModules.shell,
      ...(config.host ? { listen: { address: config.host, urlHost: urlHost(config.host) } } : {}),
      ...(password ? { password } : {}),
      passes: oil || executor.nativeConfigured() ? ['jobs'] : [],
      drainMs: DRAIN_MS,
      views: {
        host: domains.hostView,
        status: statusView,
        crowdsec: readCrowdSec,
        summary: { setInterval: (minutes: number) => alerts.summary.setInterval(minutes), sendNow: () => alerts.summary.sendNow() },
        feishuAlerts: alerts.feishuAlertsView,
        ...(logs ? { logs: (filter: 'all' | 'problems', before: number | null, limit: number) => logs.page({ filter, before, limit }) } : {}),
        ...(domains.obs.logsQuery ? { logsQuery: domains.obs.logsQuery } : {}),
        metricsHistory: domains.obs.metricsHistory,
        runtimeMetrics: domains.obs.runtimeMetrics,
        observeControl: domains.obs.observeControl,
        dependencyHistory: domains.dependencyHistoryView,
        rollbackPreview: createRollbackPreviewView({
          configPath, dataDir: dir, nativeConfigured: () => executor.nativeConfigured(),
          ...venues.rollbackAccountProbes,
          ...(domains.dex ? {
            scalpView: async (signal?: AbortSignal) => {
              const answer = await domains.dex!.forward.page({ method: 'GET', path: 'scalp', query: [], noFetch: true }, signal);
              return answer.status === 200 ? answer.body : null;
            },
          } : {}),
        }),
        ...(updates ? { update: updates } : {}),
        l205: l205.httpViews,
        tickerTape: tickerTapeService.view,
        tickerTapeConfig: {
          view: tickerTapeService.configView,
          save: tickerTapeService.saveConfig,
        },
      },
      ...(importDir ? {
        imports: {
          submit: (body: unknown) => { guardModuleSwitch(body, modules ?? [], boundModules.probes); return submitImportRequest(importDir, body); },
          latest: () => readImportResult(importDir),
          ...(socketPath !== undefined ? { legacyUpdate: () => legacyUpdateJob(importDir) } : {}),
        },
      } : {}),
      startedMessage: `交易服务已启动${oilText ? `（${oilText.slice(1)}）` : ''}`,
      background: buildServiceBackgroundTasks({
        config, secrets, domains, alerts, updates,
        runBoundModules: boundModules.run,
        watchOptions,
        setWatch: created => { watch = created; },
        log: moduleLog,
      }),
      onStopping: (reason, detail) => {
        alerts.recordStoppingNotice(reason, detail, reason === 'signal' && detectInstallRestartSignal(updates));
        watch?.abort();
        updates?.abort();
        boundModules.beginStop();
      },
      onStopped: async lateLeaseLoss => {
        try { alerts.notifier.poll(); } catch { /* best effort */ }
        if (lateLeaseLoss) {
          try { alerts.notifier.notify(`【停止期间写入租约失效】${lateLeaseLoss}`, 'service-fault', { bypassPolicy: true }); } catch { /* best effort */ }
        }
        await lifecycle.closeAll({ mode: 'shutdown', log: moduleLog });
        closeLogs();
      },
    });
  } catch (error) {
    const cleanupErrors = await lifecycle.closeAll({ mode: 'rollback', log: () => undefined });
    if (cleanupErrors.length > 0) {
      moduleLog(`执行模块装配失败后清理出错：${cleanupErrors[0]!.error}`);
      for (const extra of cleanupErrors.slice(1)) {
        moduleLog(`执行模块装配失败后其余清理出错（${extra.label}）：${extra.error}`);
      }
    }
    throw error;
  }
}

async function runServiceCli(): Promise<void> {
  // Keep the --hash-password option and --check-config branch directly in src/service/main.ts:
  // production install.sh (including older releases) greps 'hash-password' here before --set-password,
  // and deploy/test-install.sh instruments the check-config branch in place.
  const { values } = parseArgs({ options: { config: { type: 'string' }, 'data-dir': { type: 'string' }, 'import-dir': { type: 'string' }, socket: { type: 'string' }, 'market-socket': { type: 'string' }, 'dex-socket': { type: 'string' }, 'backup-status-file': { type: 'string' }, 'check-config': { type: 'boolean' }, 'hash-password': { type: 'boolean' } } });
  if (values['hash-password']) {
    // install.sh --set-password: the password arrives on stdin (one line), only the digest leaves on stdout.
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    process.stdout.write(`${await hashPassword(Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, ''))}\n`);
    return;
  }
  if (!values.config) throw new Error('需要 --config <服务配置文件的绝对路径>');
  const files = values.socket !== undefined ? fingerprintReader() : undefined;
  const config = loadServiceConfig(values.config, files?.read);
  const secrets = loadServiceSecrets(config, files?.read);
  const password = loadPasswordHash(join(dirname(values.config), PASSWORD_FILE), files?.read);
  const configBuild = files?.digest();
  if (configBuild !== undefined && configFingerprint(values.config) !== configBuild) throw new Error('读取期间服务配置、密钥或登录密码发生变化，请重新启动');
  if (values['check-config']) {
    const app = (await import('../web-assets.ts')).loadWebApp();
    const local = config.host === null || Object.values(networkInterfaces()).flat().some(item => item?.address === config.host);
    process.stdout.write(`${formatConfigSummary(config, { accountCount: secrets.accounts.size, feishu: Boolean(secrets.feishu), password: Boolean(password), assetCount: app.assets.size })}\n`);
    if (!local) process.stdout.write(`注意：${config.host} 现在不在本机网卡上（地址写错，或 Tailscale 尚未连接）；服务会持续重试，在此之前页面只能经 127.0.0.1 打开\n`);
    return;
  }
  if (!values['data-dir']) throw new Error('需要 --data-dir <独立目录的绝对路径>');
  const dir = assertDedicatedDataDir(values['data-dir']);
  installCrashGuard('交易服务', { dir });
  const importDir = values['import-dir'];
  if (importDir !== undefined && !isAbsolute(importDir)) throw new Error('--import-dir 必须是绝对路径');
  const app = values.socket === undefined ? (await import('../web-assets.ts')).loadWebApp() : undefined;
  const marketSocketPath = values['market-socket'];
  if (marketSocketPath !== undefined && !isAbsolute(marketSocketPath)) throw new Error('--market-socket 必须是绝对路径');
  const dexSocketPath = values['dex-socket'];
  if (dexSocketPath !== undefined && !isAbsolute(dexSocketPath)) throw new Error('--dex-socket 必须是绝对路径');
  const backupStatusFile = values['backup-status-file'];
  if (backupStatusFile !== undefined && !isAbsolute(backupStatusFile)) throw new Error('--backup-status-file 必须是绝对路径');
  // The modules switched off stay in the file (and were checked above with their keys); the service starts without them.
  await startService({
    config: activeConfig(config),
    configPath: values.config,
    modules: moduleStates(config),
    ...(config.oil ? { configuredOilAccounts: config.oil.accounts } : {}),
    secrets, dir, socketPath: values.socket, marketSocketPath, configBuild, app,
    ...(importDir ? { importDir } : {}),
    ...(password ? { password } : {}),
    news: {}, varScreener: {}, optionsIv: {}, apyx: {}, capYt: {}, tokenRegime: {}, onchainDiscount: {}, fundingArb: {}, exdivArb: {},
    ...(dexSocketPath === undefined || resolveDexRuntimeMode(config) !== 'on' ? {} : { dexSocketPath }),
    ...(backupStatusFile ? { backupHealth: { statusFile: backupStatusFile } } : {}),
  });
}

if (import.meta.main) runServiceCli().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
