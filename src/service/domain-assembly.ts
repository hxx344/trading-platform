// Domain runtime assembly extracted from src/service/main.ts.
// Instantiates data stores, observability, security, monitoring/strategy domains, cockpit, daily report, replay, and
// analytics while registering every opened resource onto ServiceLifecycle in deterministic registration order.
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AiRunner } from '../ai/agy-runner.ts';
import { ASSET_DB_FILE } from '../asset/db.ts';
import { createAssetStore, type AssetVariationalSession } from '../asset/store.ts';
import { accountKey, type AccountBinding } from '../contracts.ts';
import { openCrossEx } from '../crossex/service.ts';
import { createDailyReportService, type DailyReportService } from '../daily-report/service.ts';
import { DAILY_REPORT_DATABASE, openDailyReportStore } from '../daily-report/store.ts';
import type { Executor } from '../executor.ts';
import type { BitgetKoruEngineOptions } from '../exdiv-arb/bitget-koru/types.ts';
import { createHostStatus, processLoopHistogram } from '../host-status.ts';
import type { PasswordHash } from '../login-password.ts';
import type { MarketClient } from '../market/ipc.ts';
import type { PerpetualMonitor } from '../monitor/perpetual.ts';
import { createReadTokens } from '../read-token.ts';
import { openReplaySim, type ReplaySimRuntime } from '../replay/wiring.ts';
import type { AlertInfraRuntime } from './alerts-assembly.ts';
import { createDailyLossReader, openAnalytics, type AnalyticsRuntime } from './analytics/wiring.ts';
import { openApyx, resolveLiveEthPriceUsd, type ApyxServiceOptions } from './apyx.ts';
import { openCapYt, type CapYtServiceOptions } from './cap-yt.ts';
import { openCockpit } from './cockpit-wiring.ts';
import { isDefaultModuleDisabled, type ServiceConfig, type ServiceSecrets } from './config.ts';
import { createCredentialReuseManager, hashGateUid } from './credential-reuse.ts';
import { readCrowdSec } from './crowdsec.ts';
import { buildDailyReportCollectors } from './daily-report-wiring.ts';
import { DEPENDENCY_HISTORY_FILE, historyOpenError, openDependencyHistory, unavailableHistory, type DependencyHistory } from './dependency-history.ts';
import { createDeskRisk } from './desk-risk.ts';
import { createDexLink } from './dex.ts';
import { openExDivArb, type ExDivArbManager, type ExDivArbServiceOptions } from './exdiv-arb.ts';
import { capYtCategory, fundingArbCategory, healthCategory, mevCategory, onchainDiscountCategory, tokenRegimeCategory } from './feishu-alerts.ts';
import { openFundingArb, type FundingArbServiceOptions } from './funding-arb.ts';
import { openFundingBook, perpetualSource, type FundingBookManager } from './fundingbook.ts';
import { createGateMarginCache, type GateMarginCache } from './gate-margin-cache.ts';
import { createHealthWatch, type HealthWatch } from './health-watch.ts';
import type { L205Wiring } from './l205-wiring.ts';
import type { LossBreaker } from './loss-breaker.ts';
import type { ServiceLifecycle } from './lifecycle.ts';
import { readLocalVenueL205 } from './local-l205.ts';
import { openMev, type MevOptions } from './mev.ts';
import { closeMonitor, monitorOverviewStatus, monitorStatus, openMonitor, settleMonitor, type MonitorRuntime } from './monitor.ts';
import type { NativeVenuesRuntime } from './native-accounts-assembly.ts';
import { createObservabilityWiring } from './obs-wiring.ts';
import { executorHynixPeers, goldoilViews, hynixBalanceCheck, hynixBusy, hynixViews, oilViews, openHynixBalance, openOilPnl, openOilRules, type OilRulesRuntime, type OilRuntime } from './oil.ts';
import { createOptionsIvService, type OptionsIvService, type OptionsIvServiceOptions } from './options-iv.ts';
import type { OptionsSupervisor } from './options.ts';
import { createSecurityRuntime } from './security-wiring.ts';
import type { ServiceLog } from './service-log.ts';
import { openTokenRegime, type TokenRegimeServiceOptions } from './token-regime.ts';
import { openOnchainDiscount, type OnchainDiscountServiceOptions } from './onchain-discount.ts';
import type { prepareObserverModules } from './observer-modules.ts';

export interface LateDomainRefs {
  oilRules?: OilRulesRuntime;
  apyx?: ReturnType<typeof openApyx>;
  crossEx?: ReturnType<typeof openCrossEx>;
  exdivArb?: ExDivArbManager;
  fundingbook?: FundingBookManager;
  capYt?: ReturnType<typeof openCapYt>;
  tokenRegime?: ReturnType<typeof openTokenRegime>;
  onchainDiscount?: ReturnType<typeof openOnchainDiscount>;
  fundingArb?: ReturnType<typeof openFundingArb>;
  dex?: ReturnType<typeof createDexLink> | null;
  monitor?: MonitorRuntime | null;
}

export interface DomainAssemblyInput {
  readonly config: ServiceConfig;
  readonly secrets: ServiceSecrets;
  readonly dir: string;
  readonly port: number;
  readonly socketPath?: string;
  readonly marketSocketPath?: string;
  readonly effectiveDexSocketPath?: string;
  readonly password?: PasswordHash;
  readonly db: DatabaseSync;
  readonly executor: Executor;
  readonly oil?: OilRuntime;
  readonly configuredOilAccounts?: readonly AccountBinding[];
  readonly options?: OptionsSupervisor;
  readonly marketClient?: MarketClient;
  readonly logs: ServiceLog | null;
  readonly l205: L205Wiring;
  readonly lossBreaker: LossBreaker;
  readonly venues: NativeVenuesRuntime;
  readonly alerts: AlertInfraRuntime;
  readonly lifecycle: ServiceLifecycle;
  readonly refs: LateDomainRefs;
  readonly varDirectory?: ReturnType<typeof prepareObserverModules>['varDirectory'];
  readonly readNewsFlash?: ReturnType<typeof prepareObserverModules>['readNewsFlash'];
  readonly readVarScreener?: ReturnType<typeof prepareObserverModules>['readVarScreener'];
  readonly fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  readonly oilFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly okxFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly bitgetFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly monitorFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly notifyFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly gateFetch?: (url: string, init: RequestInit) => Promise<Response>;
  readonly optionsIv?: OptionsIvServiceOptions;
  readonly apyx?: ApyxServiceOptions;
  readonly capYt?: CapYtServiceOptions;
  readonly tokenRegime?: TokenRegimeServiceOptions;
  readonly onchainDiscount?: OnchainDiscountServiceOptions;
  readonly fundingArb?: FundingArbServiceOptions;
  readonly exdivArb?: Partial<Omit<ExDivArbServiceOptions, 'dataDir'>>;
  readonly mevOptions?: MevOptions;
  readonly dailyReportRunner: AiRunner;
  readonly setCollector: (collector: PerpetualMonitor | null) => void;
  readonly readRuntimeStatus: () => Record<string, unknown>;
  readonly readWatchStatus: () => ReturnType<import('./watch.ts').Watch['status']> | null;
  readonly log: (line: string) => void;
}

export function assembleDomainRuntimes(input: DomainAssemblyInput) {
  const {
    config, secrets, dir, port, socketPath, marketSocketPath, effectiveDexSocketPath, password,
    db, executor, oil, configuredOilAccounts, options, marketClient, logs, l205, lossBreaker, venues, alerts, lifecycle, refs,
    varDirectory, readNewsFlash, readVarScreener,
    fetchImpl, oilFetch, okxFetch, bitgetFetch, monitorFetch, notifyFetch, gateFetch,
    optionsIv: optionsIvOptions, apyx: apyxOptions, capYt: capYtOptions,
    tokenRegime: tokenRegimeOptions, onchainDiscount: onchainDiscountOptions, fundingArb: fundingArbOptions, exdivArb: exdivArbOptions,
    mevOptions, dailyReportRunner,
    setCollector, readRuntimeStatus, readWatchStatus, log,
  } = input;

  const { notifier, alertPolicy, monitorRobot } = alerts;

  // DEX 价差在自己的服务里（docs/dexspread.md 第 11 节）：仅当运行模式为 on 且提供了 --dex-socket 时连接。
  const dex = effectiveDexSocketPath
    ? createDexLink({
      socketPath: effectiveDexSocketPath,
      dir,
      notifyOnce: (key, text) => { notifier.notifyOnce(key, text, 'dex-live'); },
      log,
    })
    : null;
  refs.dex = dex;
  if (dex) lifecycle.register('dex.close', () => dex.close());

  const assetVarSession: AssetVariationalSession = {
    view: () => venues.variationalSession.tradingView(),
    current: () => venues.variationalSession.current(),
    report: (revision, next, reason) => venues.variationalSession.report(revision, next, reason),
    update: async body => { await venues.variationalSession.update(body); return venues.variationalSession.tradingView(); },
    refreshNow: async body => { const reply = await venues.variationalSession.refreshNow(body); return { ...venues.variationalSession.tradingView(), rotated: reply.rotated }; },
    remove: body => venues.variationalSession.remove(body),
  };

  let assetRef: ReturnType<typeof createAssetStore> | null = null;
  let gateMarginCacheRef: GateMarginCache | null = null;
  const credentialReuse = createCredentialReuseManager({
    dir,
    providers: {
      crossex: () => refs.crossEx?.readCredentialsForReuse() ?? null,
      assetGate: () => assetRef?.readGateCredentialForReuse?.() ?? null,
      nativeGate: () => {
        const cred = venues.gateAccount.credentials();
        return cred ? {
          apiKey: cred.apiKey,
          apiSecret: cred.apiSecret,
          uid: cred.userId,
          revision: String(cred.credentialVersion),
          accountModeHint: 'classic',
        } : null;
      },
      nativeHyperliquid: () => venues.hyperliquidAccount.publicAddress(),
      nativeHlXyz: () => venues.hlXyzAccount.publicAddress(),
      nativeBitget: () => {
        const cred = venues.bitgetAccount.credentials();
        if (!cred) return null;
        const accountMode = cred.uta ? 'uta' : 'classic';
        const uidTag = hashGateUid(cred.userId)?.slice(0, 16) ?? 'anon';
        return {
          apiKey: cred.apiKey,
          apiSecret: cred.apiSecret,
          passphrase: cred.passphrase,
          accountMode,
          uid: cred.userId,
          revision: `${uidTag}:${cred.credentialVersion}`,
          accountModeHint: cred.uta ? '统一账户（UTA）' : '经典账户',
        };
      },
      assetOwnConfigured: () => assetRef?.ownConnectionFlags?.() ?? { gate: false, hyperliquid: false, bitget: false },
    },
    onChange: () => {
      gateMarginCacheRef?.scheduleRefresh();
      assetRef?.onCredentialReuseChange?.();
    },
    log,
  });

  // The ledger opens its file on demand, including when it is first imported after startup.
  const asset = config.asset
    ? createAssetStore(join(dir, ASSET_DB_FILE), {
      ...(dex ? { dexAccounts: signal => dex.client.accounts(signal) } : { dexSpreadInactive: true }),
      variationalSession: assetVarSession,
      credentialFallback: credentialReuse.assetFallback(),
      capRewards: () => refs.capYt?.capRewards() ?? null,
    })
    : null;
  assetRef = asset;
  if (asset) lifecycle.register('asset.close', () => asset.close());
  const unsubVenueReuse = venues.onVenueAccountChange?.(venue => {
    if (venue === 'bitget') assetRef?.onCredentialReuseChange?.();
    if (venue === 'gate') gateMarginCacheRef?.scheduleRefresh();
  });
  if (unsubVenueReuse) lifecycle.register('venues.reuse.unsub', unsubVenueReuse);

  const fundingArbEnabled = Boolean(fundingArbOptions && !isDefaultModuleDisabled(config, 'fundingArb'));
  let monitor: MonitorRuntime | null = null;
  let monitorError: string | null = null;
  if (config.monitor) {
    const alertHooks = alerts.buildMarketAlertHooks();
    try {
      monitor = openMonitor(config.monitor, dir, {
        ...(monitorFetch ? { fetchImpl: monitorFetch } : {}),
        fundingArchive: fundingArbEnabled,
        perpetualOptions: {
          tokenRegimeMetrics: at => refs.tokenRegime?.peekMarketMetrics(at) ?? null,
        },
        variationalSession: venues.variationalSession,
        variationalFetch: venues.varFetch,
        okxLedger: asset ?? undefined,
        gateLedger: asset ?? undefined,
        binanceLedger: asset ?? undefined,
        bitgetLedger: asset ?? undefined,
        alertHooks,
        marketClient,
      });
      refs.monitor = monitor;
      setCollector(monitor.perpetual);
      const openedMonitor = monitor;
      lifecycle.register('closeMonitorStore', () => closeMonitor(openedMonitor));
      lifecycle.registerFlush('settleMonitor', () => settleMonitor(openedMonitor));
    } catch (error) {
      monitorError = error instanceof Error ? error.message.slice(0, 200) : String(error);
      log(`行情监控库无法打开，行情监控页不可用：${monitorError}`);
    }
  }

  // The rule owner is ready before the executor accepts manual confirmations.
  const oilRules = oil ? openOilRules(oil, dir, { executor }) : undefined;
  refs.oilRules = oilRules;
  if (oilRules) lifecycle.register('oilRules.close', () => oilRules.close());

  const oilPnl = oil ? openOilPnl(oil, dir) : undefined;
  if (oilPnl) lifecycle.register('oilPnl.close', () => oilPnl.close());

  const hynixBalance = oil ? openHynixBalance(dir) : undefined;
  if (hynixBalance) lifecycle.register('hynixBalance.close', () => hynixBalance.close());

  const readHynixPeers = oil ? executorHynixPeers(oil, executor, { configuredExternalVenues: venues.configuredExternalVenues }) : undefined;
  const hynixCheck = oil && hynixBalance
    ? hynixBalanceCheck(oil, hynixBalance, {
      notify: text => notifier.notify(text, 'hynix-balance'),
      busy: hynixBusy(executor),
      log,
      readPeers: readHynixPeers,
    })
    : undefined;

  const host = createHostStatus({ dataDir: dir, loop: processLoopHistogram() });
  // 启动后非阻塞预热首轮 CPU 采样（250ms unref 定时器），避免首个 /api/host 请求冷等。
  void host.read().catch(() => undefined);
  let dependencyHistory: DependencyHistory | null = null;
  let dependencyHistoryError: string | null = null;
  const dependencyHistoryFile = join(dir, DEPENDENCY_HISTORY_FILE);
  try {
    dependencyHistory = openDependencyHistory({
      file: dependencyHistoryFile,
      delivery: ids => notifier.delivery(ids),
      ...(!effectiveDexSocketPath ? { unwatchedKeys: ['dex'] } : {}),
    });
    const openedHistory = dependencyHistory;
    lifecycle.register('dependencyHistory.close', () => openedHistory.close());
  } catch (error) {
    dependencyHistoryError = historyOpenError(error, dependencyHistoryFile);
    log(`依赖故障历史库无法打开，时间线不可用（巡检与告警照常）：${dependencyHistoryError}`);
  }

  const health: HealthWatch = createHealthWatch({
    ...(marketSocketPath ? { marketSocketPath } : {}),
    ...(effectiveDexSocketPath ? { dexSocketPath: effectiveDexSocketPath } : {}),
    ...(socketPath !== undefined ? { controlPort: port } : {}),
    perpetual: () => monitor?.perpetual?.status() ?? null,
    notify: text => notifier.notify(text, healthCategory(text)),
    ...(dependencyHistory ? { history: dependencyHistory.recorder } : {}),
  });

  const obs = createObservabilityWiring({
    dataDir: dir,
    readHost: host.read,
    readCacheUsage: () => ({
      radar: refs.tokenRegime?.radarUsage(),
      funding: refs.fundingArb?.historyUsage(),
    }),
    health,
    perpetual: () => monitor?.perpetual?.status() ?? null,
    serviceLog: logs,
    ...(marketSocketPath ? { marketSocketPath } : {}),
    ...(effectiveDexSocketPath ? { dexSocketPath: effectiveDexSocketPath } : {}),
  });
  lifecycle.register('obs.close', () => obs.close());

  const readTokens = createReadTokens({ dir });
  lifecycle.registerFlush('readTokens.flush', () => readTokens.flush());

  const security = createSecurityRuntime({ dir, password, secrets, secretsFile: config.secretsFile, log });
  lifecycle.register('security.close', () => security.close());

  const asterWallets = [...secrets.accounts.values()].flatMap(account => [account.user, account.signer]);
  const mev = openMev({
    config: config.mev,
    secrets: secrets.mev,
    others: () => [
      ...asterWallets,
      ...(refs.apyx?.walletAddresses() ?? []),
      ...(refs.exdivArb?.hlSignerAddresses() ?? []),
    ],
  }, dir, mevOptions ?? {}, { log, notify: (key, text) => notifier.notifyOnce(key, text, mevCategory(text)) });
  lifecycle.register('mev.shutdown', () => mev.shutdown());

  const fundingbook = openFundingBook(
    dir,
    perpetualSource(() => monitor?.perpetual),
    { checkL205Order: l205.fundingBookCheck },
    { log },
  );
  refs.fundingbook = fundingbook;
  lifecycle.register('fundingbook.close', () => fundingbook.close());

  const optionsIv: OptionsIvService | undefined = optionsIvOptions && !isDefaultModuleDisabled(config, 'optionsIv')
    ? createOptionsIvService({
      dir,
      marketClient,
      options: optionsIvOptions,
      robotName: monitorRobot?.name ?? null,
      notify: monitorRobot ? text => monitorRobot.queue(text) : undefined,
      sendTest: monitorRobot ? text => monitorRobot.sendTextTest(text) : undefined,
      log,
    })
    : undefined;
  if (optionsIv) lifecycle.register('optionsIv.close', () => optionsIv.close());

  const oilAccountsSnapshot = oil?.config.accounts ?? configuredOilAccounts ?? config.oil?.accounts ?? [];
  const activeOilBinanceBinding = oil?.config.accounts.find(a => a.venue === 'binance');
  const configuredOilBinanceBinding = activeOilBinanceBinding ?? oilAccountsSnapshot.find(a => a.venue === 'binance');
  const oilBinanceConnector = oil?.connectors.find(c => c.venue === 'binance');
  const oilBinanceKey = configuredOilBinanceBinding ? accountKey(configuredOilBinanceBinding) : null;
  const apyx = apyxOptions
    ? openApyx(dir, {
      perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
      getEthPriceUsd: () => resolveLiveEthPriceUsd(monitor?.perpetual?.liveQuotes() ?? []),
      ...(oilBinanceConnector && activeOilBinanceBinding ? { binance: oilBinanceConnector, binanceBinding: activeOilBinanceBinding } : {}),
      otherWallets: () => [...asterWallets, ...(mev.operatorAddress() ? [mev.operatorAddress()!] : []), ...(refs.exdivArb?.hlSignerAddresses() ?? [])],
      ...(oilBinanceKey ? { readLocalL205: () => readLocalVenueL205(db, oilBinanceKey, 'binance') } : {}),
      peerBusySymbols: l205.apyxPeerBusySymbols,
      platformConflictCheck: l205.apyxPlatformConflictCheck,
      platformQuotaCheck: l205.apyxPlatformQuotaCheck,
      ...apyxOptions,
    }, {
      log,
      notify: (category, text) => notifier.notify(text, category),
      monitorRobotName: monitorRobot?.name ?? null,
      monitorNotify: monitorRobot ? (text, card) => monitorRobot.queue(text, card) : undefined,
      monitorSendTest: monitorRobot ? (text, card) => monitorRobot.sendDirectTest(text, card) : undefined,
    })
    : undefined;
  refs.apyx = apyx;
  // 即时登记至并发排空组（零启动回滚泄漏窗口），与 exdivArb 共享 live-drain 组在停服/回滚时并发排空，避免串行逼近 TimeoutStopSec=30。
  if (apyx) lifecycle.register('apyx.drain', () => apyx.drain(), { phase: 'drain', parallelGroup: 'live-drain' });

  const capYt = capYtOptions && !isDefaultModuleDisabled(config, 'capYt')
    ? openCapYt(dir, {
      ...(asset ? {
        readEvmWallets: () => asset.evmWalletAddresses(),
        readAssetPositions: () => asset.capYtPositions(),
      } : {}),
      perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
      ...capYtOptions,
    }, {
      log,
      monitorRobotName: monitorRobot?.name ?? null,
      monitorNotify: monitorRobot ? (text, card) => monitorRobot.queue(text, card, capYtCategory(text, card)) : undefined,
      monitorSendTest: monitorRobot ? (text, card) => monitorRobot.sendDirectTest(text, card) : undefined,
    })
    : undefined;
  refs.capYt = capYt;
  if (capYt) lifecycle.register('capYt.close', () => capYt.close(), { phase: 'drain' });

  const tokenRegime = tokenRegimeOptions && !isDefaultModuleDisabled(config, 'tokenRegime')
    ? openTokenRegime(dir, {
      perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
      ...tokenRegimeOptions,
    }, {
      log,
      ...alerts.monitorOutboxHooks(tokenRegimeCategory),
    })
    : undefined;
  refs.tokenRegime = tokenRegime;
  if (tokenRegime) lifecycle.register('tokenRegime.close', () => tokenRegime.close(), { phase: 'drain' });

  const onchainDiscount = onchainDiscountOptions && !isDefaultModuleDisabled(config, 'onchainDiscount')
    ? openOnchainDiscount(dir, {
      ...(fetchImpl ? { fetchImpl } : {}),
      ...onchainDiscountOptions,
    }, {
      log,
      ...alerts.monitorOutboxHooks(onchainDiscountCategory),
    })
    : undefined;
  refs.onchainDiscount = onchainDiscount;
  if (onchainDiscount) lifecycle.register('onchainDiscount.close', () => onchainDiscount.close(), { phase: 'drain' });

  const fundingArb = fundingArbEnabled && fundingArbOptions
    ? openFundingArb(dir, {
      perpetual: () => monitor?.perpetual ?? null,
      heldContracts: asset?.cachedFundingContracts,
      varDirectory: () => varDirectory?.allDetails() ?? null,
      readVarScreener,
      crossExCatalog: () => refs.crossEx?.peekCatalog() ?? null,
      warmCrossExCatalog: () => refs.crossEx ? refs.crossEx.catalog({ limit: 1 }) : Promise.resolve(null),
      tokenRegimeMetrics: at => refs.tokenRegime?.peekMarketMetrics(at) ?? null,
      ...fundingArbOptions,
    }, {
      log,
      ...alerts.monitorOutboxHooks(fundingArbCategory),
    })
    : undefined;
  refs.fundingArb = fundingArb;
  if (fundingArb) lifecycle.register('fundingArb.close', () => fundingArb.close(), { phase: 'drain' });

  // 当 oil 模块在 disabledModules 中停用（oil === undefined）时，仅透传只读身份绑定供 L205 / legacyOkxBlocker / 降级围栏生效，
  // 绝不向业务引擎注入已停用 oil 模块的实盘密钥（严禁以已停用模块凭据发起新开仓）。
  const oilBinanceCredentials = activeOilBinanceBinding ? secrets.exchanges?.get('binance') : undefined;
  const activeOilOkxBinding = oil?.config.accounts.find(a => a.venue === 'okx');
  const configuredOilOkxBinding = activeOilOkxBinding ?? oilAccountsSnapshot.find(a => a.venue === 'okx');
  const oilOkxCredentials = activeOilOkxBinding ? secrets.exchanges?.get('okx') : undefined;
  const nativeBitget: NonNullable<BitgetKoruEngineOptions['nativeBitget']> = {
    load: () => {
      const creds = venues.bitgetAccount.credentials();
      if (!creds) return null;
      return {
        apiKey: creds.apiKey,
        apiSecret: creds.apiSecret,
        passphrase: creds.passphrase,
        uid: creds.userId,
        uta: creds.uta,
        credentialVersion: creds.credentialVersion,
        label: '平台原生 Bitget',
      };
    },
  };
  const nativeOkx: NonNullable<BitgetKoruEngineOptions['nativeOkx']> = {
    load: () => {
      const creds = venues.okxAccount?.credentials();
      if (!creds) return null;
      return {
        apiKey: creds.apiKey,
        apiSecret: creds.apiSecret,
        passphrase: creds.passphrase,
        uid: creds.userId,
        credentialVersion: creds.credentialVersion,
        label: '平台原生 OKX',
      };
    },
  };
  const oilBinance: BitgetKoruEngineOptions['oilBinance'] = activeOilBinanceBinding && oilBinanceCredentials
    ? {
        load: () => ({
          apiKey: oilBinanceCredentials.apiKey,
          apiSecret: oilBinanceCredentials.apiSecret,
          uid: activeOilBinanceBinding.accountId,
          credentialVersion: activeOilBinanceBinding.credentialVersion,
          accountType: activeOilBinanceBinding.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard',
          label: '主服务托管 Binance',
        }),
      }
    : null;
  const oilOkx: BitgetKoruEngineOptions['oilOkx'] = activeOilOkxBinding && oilOkxCredentials?.passphrase
    ? {
        load: () => ({
          apiKey: oilOkxCredentials.apiKey,
          apiSecret: oilOkxCredentials.apiSecret,
          passphrase: oilOkxCredentials.passphrase!,
          uid: activeOilOkxBinding.accountId,
          credentialVersion: activeOilOkxBinding.credentialVersion,
          label: '主服务托管 OKX',
        }),
      }
    : null;
  const exdivFetch = exdivArbOptions?.fetchImpl ?? fetchImpl;
  const exdivBitgetKoruFetch = exdivArbOptions?.bitgetKoruFetchImpl ?? bitgetFetch ?? okxFetch ?? exdivFetch;
  const exdivArb = exdivArbOptions
    ? openExDivArb({
      dataDir: dir,
      ...(configuredOilBinanceBinding ? { oilBinanceBinding: configuredOilBinanceBinding } : {}),
      ...(activeOilBinanceBinding && oilBinanceCredentials ? { oilBinanceCredentials } : {}),
      ...(configuredOilOkxBinding ? { oilOkxBinding: configuredOilOkxBinding } : {}),
      ...(activeOilOkxBinding && oilOkxCredentials ? { oilOkxCredentials } : {}),
      nativeBitget,
      nativeBinance: null,
      oilBinance,
      nativeOkx,
      oilOkx,
      readAssetReadOnlyKeys: () => ({}),
      assertWriter: executor.assertWriter,
      ...(exdivFetch ? { fetchImpl: exdivFetch } : {}),
      ...(exdivBitgetKoruFetch ? { bitgetKoruFetchImpl: exdivBitgetKoruFetch } : {}),
      otherWallets: () => [
        ...asterWallets,
        ...venues.asterAccount.walletAddresses(),
        ...venues.hyperliquidAccount.addresses(),
        ...venues.hlXyzAccount.addresses(),
        ...(mev.operatorAddress() ? [mev.operatorAddress()!] : []),
        ...(refs.apyx?.walletAddresses() ?? []),
      ],
      externalOilConflicts: l205.exdivExternalOilConflicts,
      checkL205Quota: l205.exdivQuotaCheck,
      checkBitgetKoruL205Conflict: l205.exdivBitgetKoruConflictCheck,
      checkBitgetKoruL205Quota: l205.exdivBitgetKoruQuotaCheck,
      reserveBitgetKoruL205Quota: l205.exdivBitgetKoruReserveQuota,
      reserveBitgetKoruL205QuotaGroup: l205.exdivBitgetKoruReserveQuotaGroup,
      openGate: lossBreaker.openBlock,
      openBitgetKoruGate: lossBreaker.openBlock,
      renewBitgetKoruL205Quota: l205.exdivBitgetKoruRenewQuota,
      releaseBitgetKoruL205Quota: l205.exdivBitgetKoruReleaseQuota,
      log,
      notify: (category, text) => notifier.notify(text, category),
      notifyOnce: (deliveryKey, category, text) => notifier.notifyOnce(deliveryKey, text, category),
      ...exdivArbOptions,
      crossEx: () => refs.crossEx,
    })
    : undefined;
  refs.exdivArb = exdivArb;
  if (exdivArb) lifecycle.register('exdivArb.drain', () => exdivArb.drain(), { phase: 'drain', parallelGroup: 'live-drain' });

  const hostView = async () => ({ ...await host.read(), connections: health.connections(readWatchStatus()) });
  const oilViewSet = oil ? oilViews(oil, executor, oilRules, oilPnl) : undefined;
  const hynixViewSet = oil ? hynixViews(oil, executor, hynixBalance!, { readPeers: readHynixPeers }) : undefined;
  const goldoilViewSet = oil ? goldoilViews(oil, executor) : undefined;

  const crossEx = config.crossExKoru !== false
    ? openCrossEx({ dir, assertWriter: executor.assertWriter, checkL205: l205.crossExCheck,
      dividendDesk: () => refs.exdivArb?.engine?.cross,
      notifyOnce: (key, text, category) => { notifier.notifyOnce(key, text, category ?? 'crossex-fault'); },
      log,
    })
    : undefined;
  refs.crossEx = crossEx;
  if (crossEx) lifecycle.register('crossEx.close', () => crossEx.close(), { phase: 'drain' });

  const dailyReport: DailyReportService | undefined = !isDefaultModuleDisabled(config, 'dailyReport')
    ? (() => {
      const dailyReportStore = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE), { log });
      let service: DailyReportService;
      try {
        service = createDailyReportService({
          store: dailyReportStore,
          dir,
          runner: dailyReportRunner,
          ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
          notifyFault: text => notifier.notify(text, 'service-fault'),
          log,
          collectors: buildDailyReportCollectors({
            asset: asset ? {
              state: () => asset.state(),
              ledger: () => asset.ledger(),
              dailyChanges: () => asset.dailyChanges(),
              ...(asset.dailyReportSnapshot ? { dailyReportSnapshot: () => asset.dailyReportSnapshot!() } : {}),
              positions: opts => asset.positions(opts),
            } : null,
            host: hostView,
            status: () => readRuntimeStatus(),
            ...(logs ? { problemLogs: () => logs.page({ filter: 'problems', before: null, limit: 60 }) } : {}),
            ...(dependencyHistory ? { dependencyHistory: () => dependencyHistory!.query({ range: '24h', limit: 20 }) } : {}),
            ...(oilViewSet ? {
              oilState: () => oilViewSet.state(),
              ...(oilViewSet.pnl ? { oilPnl: () => oilViewSet.pnl!('7d', 0) } : {}),
              ...(oilViewSet.rules ? { oilRules: () => oilViewSet.rules!.view() } : {}),
            } : {}),
            ...(hynixViewSet ? { hynixState: () => hynixViewSet.state() } : {}),
            ...(goldoilViewSet ? { goldoilState: () => goldoilViewSet.state() } : {}),
            ...(executor.nativeConfigured() ? { nativeState: () => executor.nativeState() } : {}),
            options: options ? {
              running: () => Boolean(options.running()),
              state: () => options.views.state(),
              performance: () => options.views.performance(),
              ai: () => options.views.ai(),
            } : null,
            optionsIv: optionsIv ? { view: (currency, window) => optionsIv.views.view(currency, window) } : null,
            crossEx: { state: () => crossEx?.readonlyState() ?? null },
            exdivArb: exdivArb ? {
              state: () => exdivArb.engine?.stateView({ readonly: true }) ?? null,
              degradedReason: () => exdivArb.degradedReason,
            } : null,
            capYt: capYt ? { view: () => capYt.views.view({ touch: false }) } : null,
            fundingArb: fundingArb ? { state: () => fundingArb.views.state({ pageSize: 20 }, { touch: false }) } : null,
            tokenRegime: tokenRegime ? { state: () => tokenRegime.views.state({ touch: false }) } : null,
            crowdsec: () => readCrowdSec(),
            dexForward: dex ? (req, sig) => dex.forward.page(req, sig) : null,
            mev: { state: () => mev.views.state() },
            apyx: apyx ? {
              view: () => apyx.views.view({ touch: false }),
              ...(apyx.views.exec ? { execState: () => apyx.views.exec!.stateView({ touch: false }) } : {}),
              ...(apyx.views.flashLoop ? { flashLoopState: () => apyx.views.flashLoop!.stateView() } : {}),
            } : null,
            fundingbook: { state: () => fundingbook.views.state() },
            monitor: monitor ? {
              status: () => monitorStatus(monitor!),
              ...(monitor.perpetual ? { perpetualSummary: () => monitor!.perpetual!.summary() } : {}),
              ...(monitor.chainArbBackground ? { chainArbBackground: () => monitor!.chainArbBackground!.view() } : {}),
            } : null,
            varScreener: readVarScreener ?? null,
            newsFlash: readNewsFlash ?? null,
          }),
        });
      } catch (error) {
        try { dailyReportStore.close(); } catch { /* best effort */ }
        throw error;
      }
      lifecycle.register('dailyReport.close', () => service.close(), { phase: 'drain' });
      return service;
    })()
    : undefined;

  const gateMarginCache = createGateMarginCache({
    resolveCandidates: consumerId => credentialReuse.resolveGateCandidates(consumerId),
    crossExLiveAccount: () => refs.crossEx?.latestAccount() ?? null,
    ...(gateFetch ? { fetchImpl: gateFetch } : {}),
    log,
  });
  gateMarginCacheRef = gateMarginCache;

  const cockpit = openCockpit({
    dir,
    log,
    alert: { notify: text => notifier.notify(text, 'service-fault', { bypassPolicy: true }), flush: () => notifier.flush() },
    asset: asset ? {
      ledger: () => asset.ledger(),
      dailyChanges: () => asset.dailyChanges(),
      cachedPositions: () => asset.cachedPositions!(),
      overviewSnapshot: () => asset.overviewSnapshot!(),
      cachedOverviewPositions: () => asset.cachedOverviewPositions!(),
    } : null,
    executor,
    ...(oilViewSet ? { oilState: () => oilViewSet.overviewState() } : {}),
    oilRules: oilRules ?? null,
    ...(hynixViewSet ? { hynixState: () => hynixViewSet.overviewState() } : {}),
    ...(goldoilViewSet ? { goldoilState: () => goldoilViewSet.overviewState() } : {}),
    apyx: apyx ? { exec: apyx.views.exec, execError: () => apyx.views.execError ?? null, flashLoop: apyx.views.flashLoop, flashLoopError: () => apyx.views.flashLoopError ?? null } : null,
    crossEx: () => crossEx,
    perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
    exdivArb: exdivArb ? { degradedReason: () => exdivArb.degradedReason, engine: exdivArb.engine } : null,
    fourLeg: exdivArb ? {
      engine: exdivArb.bitgetKoru, degraded: () => exdivArb.bitgetKoruDegradedReason !== null,
    } : null,
    options: options ? { running: () => Boolean(options.running()), views: options.views } : null,
    mev: {
      state: () => mev.views.state(),
      overviewStatus: () => (mev.views.overviewStatus ? mev.views.overviewStatus() : mev.views.state()),
      stop: (body, sid) => mev.views.stop(body, sid),
    },
    fundingbookState: () => (fundingbook.views.overviewStatus ? fundingbook.views.overviewStatus() : fundingbook.views.state()),
    dexForward: dex?.forward ?? null,
    ...(monitor ? { monitorStatus: () => monitorOverviewStatus(monitor!) } : {}),
    ...(capYt ? { capYtView: () => (capYt.views.overviewStatus ? capYt.views.overviewStatus() : capYt.views.view({ touch: false })) } : {}),
    ...(fundingArb ? { fundingArbState: () => (fundingArb.views.overviewStatus ? fundingArb.views.overviewStatus() : fundingArb.views.state({}, { touch: false })) } : {}),
    ...(tokenRegime ? { tokenRegimeState: () => (tokenRegime.views.overviewStatus ? tokenRegime.views.overviewStatus() : tokenRegime.views.state({ touch: false })) } : {}),
    alerts: { unacked: limit => alertPolicy.listUnacked({ limit }), policyView: () => alertPolicy.view() },
    credentialReuse,
    deskRisk: createDeskRisk({
      native: () => executor.nativeRiskAccounts(),
      cross: crossEx, send: (text, category) => { notifier.notify(text, category); },
    }),
    gateMarginCache,
    nativeGateUidHash: () => hashGateUid(venues.gateAccount.credentials()?.userId),
    readL205: () => l205.httpViews.snapshot(),
    lossBreaker,
  });
  lifecycle.register('cockpit.close', () => cockpit.close(), { phase: 'drain' });

  const replaySim: ReplaySimRuntime | undefined = !isDefaultModuleDisabled(config, 'replay')
    ? (() => {
      const opened = openReplaySim({ dir, log });
      lifecycle.register('replaySim.close', () => opened.close(), { phase: 'drain' });
      return opened;
    })()
    : undefined;

  const pnlSources = {
    storeDb: db,
    executor,
    oilPnl,
    oilEnabled: Boolean(oil),
    hynixEnabled: Boolean(hynixViewSet),
    goldoilEnabled: Boolean(goldoilViewSet),
    exdivArb,
    apyx,
    crossEx: () => crossEx,
    options,
    mev,
    fundingbook,
    dexForward: dex?.forward ?? null,
  };
  lossBreaker.bindCollector(createDailyLossReader(pnlSources));
  lossBreaker.bindAlert((key, text) => { notifier.notifyOnce(key, text, 'service-fault'); });
  lossBreaker.start();

  const analytics: AnalyticsRuntime | undefined = !isDefaultModuleDisabled(config, 'analytics')
    ? (() => {
      const opened = openAnalytics({
        ...pnlSources,
        dataDir: dir,
        ...(fetchImpl ? { externalArbFetcher: fetchImpl as typeof fetch } : {}),
        getEthPriceUsd: () => resolveLiveEthPriceUsd(monitor?.perpetual?.liveQuotes() ?? []),
        configHyperliquidAddresses: () => [
          ...venues.hyperliquidAccount.addresses(),
          ...venues.hlXyzAccount.addresses(),
        ],
        onBinancePermissionDenied: (rev, err) => {
          const msg = err instanceof Error ? err.message : String(err);
          log(`[analytics.external-arb] Binance 读权拒绝 (${rev.slice(0, 8)}): ${msg}`);
        },
        asset,
      });
      lifecycle.register('analytics.close', () => opened.drainClose(), { phase: 'drain' });
      return opened;
    })()
    : undefined;

  return {
    dex,
    asset,
    monitor,
    monitorError,
    oilRules,
    oilPnl,
    hynixBalance,
    hynixCheck,
    oilViewSet,
    hynixViewSet,
    goldoilViewSet,
    hostView,
    dependencyHistory,
    dependencyHistoryError,
    dependencyHistoryView: (query: Parameters<DependencyHistory['query']>[0]) => dependencyHistory
      ? dependencyHistory.query(query)
      : unavailableHistory(dependencyHistoryError ?? '未打开', Date.now()),
    health,
    obs,
    readTokens,
    security,
    mev,
    fundingbook,
    optionsIv,
    apyx,
    capYt,
    tokenRegime,
    onchainDiscount,
    fundingArb,
    exdivArb,
    crossEx,
    credentialReuse,
    gateMarginCache,
    dailyReport,
    cockpit,
    replaySim,
    analytics,
  };
}

export type DomainRuntimes = ReturnType<typeof assembleDomainRuntimes>;
