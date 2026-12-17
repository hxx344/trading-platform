import { createMarketClient, type MarketClient } from '../market/ipc.ts';
import { readFundingRankingSnapshot } from '../market/funding-ranking-client.ts';
// The trading service entry on mainnet: the two-leg markets, native spreads and the other modules config.json and the
// page switch on. It owns a dedicated data directory and listens on loopback (and on the one address config.host names).
// The ASTER pairs (margin-balance transfers, ADL, bilateral unwind) are retired (docs/pair-removal.md): their config,
// keys and tables are left as they are for a rollback, and nothing here reads or writes them.
import { networkInterfaces } from 'node:os';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openStore } from '../store.ts';
import { createExecutor, type Executor } from '../executor.ts';
import { DATABASE_FILES, assertDedicatedDataDir, claimDataDirEnvironment } from '../data-dir.ts';
import { openSessionStore, sessionEpoch } from '../sessions.ts';
import { AsterClient, RequestBudget } from '../aster/client.ts';
import type { WebApp } from '../web-assets.ts';
import { readComponentBuild } from '../component-build.ts';
import { checkSocketOptions, runExecutor } from '../runtime.ts';
import { moduleStates, type Json, type ModuleState } from './module-switch.ts';
import { guardModuleSwitch } from './module-guard.ts';
import { declareExecutorModule } from '../executor-module.ts';
import { assembleExecutorModules, SERVICE_MODULE_KEYS, type ServiceModuleManifest } from './executor-modules.ts';
import { prepareObserverModules } from './observer-modules.ts';
import { nativeSpreadExecution, verifyNativeSpreadExecution } from './executor-capabilities.ts';
import { activeConfig, formatConfigSummary, loadServiceConfig, loadServiceSecrets, resolveDexRuntimeMode, urlHost, type FeishuSecret, type ServiceConfig, type ServiceSecrets } from './config.ts';
import { configFingerprint, fingerprintReader } from './config-fingerprint.ts';
import { accountKey, CEX_VENUES, ContractError, VENUE_NAMES, type AccountBinding, type CexVenue, type Venue } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import { createDynamicOkxConnector } from '../live/okx.ts';
import { createManagedOkxAccountHandler, createOkxAccount, maskOkx, OKX_ACCOUNT_FILE, verifyOkxAccount, type OkxAccountMode } from '../live/okx-account.ts';
import { createVariationalConnector } from '../live/variational.ts';
import { createHyperliquidConnector, createHlXyzConnector } from '../live/hyperliquid.ts';
import { createHyperliquidAccount, createHlXyzAccount, verifyHyperliquidAgent, type HyperliquidAccountTarget } from '../live/hyperliquid-account.ts';
import { createHyperliquidMarket, createHyperliquidXyzVenueMarket } from '../live/hyperliquid-market.ts';
import { createAsterConnector } from '../live/aster.ts';
import { createAsterAccount, verifyAsterAccount } from '../live/aster-account.ts';
import { createAsterMarket } from '../live/aster-market.ts';
import { createBitgetConnector, createBitgetSignedGet } from '../live/bitget.ts';
import { createBitgetAccount, verifyBitgetAccount } from '../live/bitget-account.ts';
import { createBitgetMarket } from '../live/bitget-market.ts';
import { createGateConnector } from '../live/gate.ts';
import { createGateAccount, verifyGateAccount } from '../live/gate-account.ts';
import { createGateMarket } from '../live/gate-market.ts';
import { createLighterConnector } from '../live/lighter.ts';
import { createLighterAccount } from '../live/lighter-account.ts';
import { createLighterMarket } from '../live/lighter-market.ts';
import { createVariationalSession, type VariationalAccountTarget } from '../monitor/variational-session.ts';
import { createVariationalFetch } from '../monitor/variational-transport.ts';
import type { VariationalFetcher } from '../vendor/variational-market.mjs';
import { createNativeSpreadDetails, type NativeVenueMarket } from '../native-spread/details.ts';
import { createNativeSpreadFunding } from '../native-spread/funding.ts';
import { createNativeRules } from '../native-spread/rules.ts';
import { fundingSignal, type FundingQuoteReader } from '../native-spread/funding-guard.ts';
import { PASSWORD_FILE, hashPassword, loadPasswordHash, type PasswordHash } from '../login-password.ts';
import { MONITOR_OUTBOX_FILE, createNotifier, sendFeishu, type EventRow, type Notifier } from './feishu.ts';
import { buildDirectAlertPayload, buildTextAlertPayload, type FeishuCard } from './feishu-card.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { openAlertFallback } from './alert-fallback.ts';
import { openAlertPolicy } from './alert-policy.ts';
import {
  capYtCategory,
  fundingArbCategory,
  healthCategory,
  mevCategory,
  openAlertSettings,
  optionsCategory,
  tokenRegimeCategory,
  type AlertCategory,
  type AlertGroup,
} from './feishu-alerts.ts';
import type { AlertHooks, AlertRobot } from '../monitor/alerts.ts';
import type { SocketLike } from './stream.ts';
import { submitImportRequest } from './import-channel.ts';
import { readImportResult } from './import-handoff.ts';
import { legacyUpdateJob } from './update-legacy.ts';
import { createRollbackPreviewView } from './rollback-preview.ts';
import type { UpdateFetch } from './update.ts';
import { executorHynixPeers, goldoilViews, hynixBalanceCheck, hynixBusy, hynixViews, oilViews, openHynixBalance, openOilPnl, openOilRules, oilSwitchBlockers, prepareOil, registerOilAccounts, strandedOilJobs, type OilRulesRuntime, type OilRuntime } from './oil.ts';
import { useMarketBooks } from './market-books.ts';
import { closeMonitor, monitorStatus, openMonitor, settleMonitor, type MonitorRuntime } from './monitor.ts';
import type { PerpetualMonitor } from '../monitor/perpetual.ts';
import { pushedBooks } from '../dual-leg/pushed-books.ts';
import { ASSET_DB_FILE } from '../asset/db.ts';
import { assetModule } from '../asset/module.ts';
import { monitorModules } from '../monitor/module.ts';
import { fundingBookModule } from '../fundingbook/module.ts';
import { APYX_HEDGE_SYMBOL } from '../apyx/contracts.ts';
import { apyxModule } from '../apyx/module.ts';
import { crossExModule } from '../crossex/module.ts';
import { openCrossEx } from '../crossex/service.ts';
import { capYtModule } from '../cap-yt/module.ts';
import { tokenRegimeModule } from '../token-regime/module.ts';
import { fundingArbModule } from '../funding-arb/module.ts';
import { mevModule } from '../mev/module.ts';
import { dexModule } from '../dex/executor-module.ts';
import { dexTradeRequestReader } from '../dex/http.ts';
import { independentTradeRequestReaders } from './independent-trade-requests.ts';
import { addressOf } from '../core/secp256k1.ts';
import { cexWickModule } from '../cex-wick/module.ts';
import { readLocalVenueL205 } from '../cex-wick/scanner.ts';
import { openCexWick, type CexWickManager, type CexWickOptions } from './cex-wick.ts';
import { exdivArbModule } from '../exdiv-arb/module.ts';
import { openExDivArb, type ExDivArbManager, type ExDivArbServiceOptions } from './exdiv-arb.ts';
import { oilModule } from '../oil/module.ts';
import { hynixModule } from '../hynix/module.ts';
import { goldoilModule } from '../goldoil/module.ts';
import { nativeSpreadModule, variationalSessionModule } from '../native-spread/module.ts';
import type { NativeAccountVenue } from '../native-spread/module-http.ts';
import { OPTIONS_HTTP_CONTRACT } from '../options/module-http.ts';
import { optionsModule } from '../options/module.ts';
import { OPTIONS_IV_HTTP_CONTRACT } from '../options/iv-http.ts';
import { optionsIvModule } from '../options/iv-module.ts';
import { createAssetStore, type AssetVariationalSession } from '../asset/store.ts';
import { createOptionsSupervisor, optionsSwitchBlockers, type OptionsSupervisor } from './options.ts';
import { createOptionsIvService, type OptionsIvServiceOptions } from './options-iv.ts';
import { createServiceLog, teeStream, type ServiceLog } from './service-log.ts';
import { createReadTokens } from '../read-token.ts';
import { createSecurityRuntime } from './security-wiring.ts';
import { createSummary, type Summary, type SummaryInput, type SummaryModule } from './summary.ts';
import { oilJobCounts, oilSection, optionsSection, readSection } from './summary-modules.ts';
import { createWatch, watchLoop, type Watch } from './watch.ts';
import { clearCrashRecord, crashReportKey, installCrashGuard, readCrashRecord } from '../crash-guard.ts';
import { createHostStatus, processLoopHistogram } from '../host-status.ts';
import { readCrowdSec } from './crowdsec.ts';
import { createXyzLabReader } from './xyz-lab.ts';
import { HEALTH_TICK_MS, createHealthWatch, type HealthWatch } from './health-watch.ts';
import { DEPENDENCY_HISTORY_FILE, historyOpenError, openDependencyHistory, unavailableHistory, type DependencyHistory } from './dependency-history.ts';
import { createObservabilityWiring } from './obs-wiring.ts';
import { openMev, type MevOptions } from './mev.ts';
import { openFundingBook, perpetualSource } from './fundingbook.ts';
import { openApyx, resolveLiveEthPriceUsd, type ApyxServiceOptions } from './apyx.ts';
import { openCapYt, type CapYtServiceOptions } from './cap-yt.ts';
import { openTokenRegime, type TokenRegimeServiceOptions } from './token-regime.ts';
import { openFundingArb, type FundingArbServiceOptions } from './funding-arb.ts';
import { createDexLink } from './dex.ts';
import { createAgyCliRunner, createAiExecutionGate, withAiExecutionGate, type AiRunner } from '../ai/agy-runner.ts';
import { createDailyReportService } from '../daily-report/service.ts';
import { DAILY_REPORT_DATABASE, openDailyReportStore } from '../daily-report/store.ts';
import { dailyReportModule } from '../daily-report/module.ts';
import { buildDailyReportCollectors } from './daily-report-wiring.ts';
import { openCockpit } from './cockpit-wiring.ts';
import type { FlashView, NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';

const NOTIFY_MS = 2_000;
const SUMMARY_TICK_MS = 5_000;
/** How often the update loop looks whether a version check is due (update.ts decides). */
const UPDATE_TICK_MS = 15_000;
const FINAL_FLUSH_MS = 5_000;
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

export function syncVariationalAccount(executor: Pick<Executor, 'registerAccount' | 'unregisterAccount'>, target: VariationalAccountTarget, onRemovalBlocked: () => void): void {
  if (target.action === 'unregister') {
    if (!executor.unregisterAccount('variational')) onRemovalBlocked();
  } else if (target.action === 'register') {
    executor.registerAccount({ venue: 'variational', environment: 'mainnet', accountId: target.address, accountMode: 'one-way', credentialVersion: target.credentialVersion });
  }
}

export function syncHyperliquidAccount(executor: Pick<Executor, 'registerAccount' | 'unregisterAccount'>, target: HyperliquidAccountTarget, onRemovalBlocked: () => void): void {
  if (target.action === 'unregister') {
    if (!executor.unregisterAccount('hyperliquid')) onRemovalBlocked();
  } else {
    executor.registerAccount({ venue: 'hyperliquid', environment: 'mainnet', accountId: target.address, accountMode: 'one-way', credentialVersion: target.credentialVersion });
  }
}

type NativeVenueAccountTarget = { action: 'unregister' } | { action: 'register'; accountId: string; accountMode?: string; credentialVersion: number };

export function syncNativeVenueAccount(executor: Pick<Executor, 'registerAccount' | 'unregisterAccount'>, venue: NativeAccountVenue, target: NativeVenueAccountTarget, onRemovalBlocked: () => void): void {
  if (target.action === 'unregister') {
    if (!executor.unregisterAccount(venue)) onRemovalBlocked();
  } else {
    executor.registerAccount({ venue, environment: 'mainnet', accountId: target.accountId, accountMode: target.accountMode ?? 'one-way', credentialVersion: target.credentialVersion });
  }
}

interface VenueMarketSource {
  contract(symbol: string, signal: AbortSignal, maxAgeMs?: number): Promise<{ markPrice: string | null; indexPrice: string | null; fundingRate: string | null; fundingIntervalHours: number | null; nextFundingTime: number | null }>;
  book(symbol: string, signal: AbortSignal): Promise<{ bids: readonly { price: string; quantity: string }[]; asks: readonly { price: string; quantity: string }[]; sourceTime: number }>;
}
function nativeVenueMarket(market: VenueMarketSource): NativeVenueMarket {
  return {
    async contract(symbol, signal, maxAgeMs) {
      const { markPrice, indexPrice, fundingRate, fundingIntervalHours, nextFundingTime } = await market.contract(symbol, signal, maxAgeMs);
      return { markPrice, indexPrice, fundingRate, fundingIntervalHours, nextFundingAt: nextFundingTime };
    },
    book: (symbol, signal) => market.book(symbol, signal),
  };
}

/** Builds the connectors and the executor on an open store and takes the writer lease. */
export async function wireService(config: ServiceConfig, secrets: ServiceSecrets, store: ReturnType<typeof openStore>, { fetchImpl, now = Date.now, log = (line: string) => process.stderr.write(`${line}\n`), leaseWaitMs = LEASE_WAIT_MS, oil, getOilRules, variationalConnector, hyperliquidConnector, venueConnectors = [], enableNativeSpreads, syncVariationalAccount, syncHyperliquidAccount, syncVenueAccounts, configuredExternalVenues, checkExternalNativeConflict, fundingQuote }: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; now?: () => number; log?: (line: string) => void; leaseWaitMs?: number; oil?: OilRuntime; getOilRules?: () => OilRulesRuntime | undefined; variationalConnector?: VenueConnector; hyperliquidConnector?: VenueConnector; venueConnectors?: readonly VenueConnector[]; enableNativeSpreads?: boolean; syncVariationalAccount?: (executor: Executor) => void; syncHyperliquidAccount?: (executor: Executor) => void; syncVenueAccounts?: (executor: Executor) => void; configuredExternalVenues?: () => readonly Venue[]; fundingQuote?: FundingQuoteReader; checkExternalNativeConflict?: (symbol: string, venues: readonly Venue[]) => void } = {}): Promise<ServiceWiring> {
  const budget = new RequestBudget({ ...config.budget, now });
  const client = new AsterClient({ budget, ...(fetchImpl ? { fetchImpl } : {}) });
  // With oil or Variational / screener, enable native spreads and register available connectors.
  const nativeSpreads = !!oil || !!enableNativeSpreads || !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'").get();
  const connectors = [...(oil?.connectors ?? []), ...(variationalConnector ? [variationalConnector] : []), ...(hyperliquidConnector ? [hyperliquidConnector] : []), ...venueConnectors];
  let readHynixPeers: ReturnType<typeof executorHynixPeers> | undefined;
  const executor: Executor = createExecutor({ store, connectors, environment: 'mainnet', now,
    ...(nativeSpreads ? { nativeRules: (db, hooks) => createNativeRules(db, {
      ...hooks, funding: pair => fundingQuote ? fundingSignal(pair, fundingQuote, now()) : null,
    }) } : {}),
    ...(checkExternalNativeConflict ? { checkExternalNativeConflict } : {}),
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
    syncVariationalAccount?.(executor);
    syncHyperliquidAccount?.(executor);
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

/**
 * Where the market alerts go (M-3b): secrets.json `feishuMonitor` with its own outbox when set, else the ASTER robot
 * `feishu` in notify.sqlite. Delivery is read from the outbox each alert was queued in, whatever the robot is now; an
 * outbox that could not be opened throws, which the alert service shows and retries.
 */
/** 顺序执行停机清理步骤并逐项隔离异常，确保单一模块排空或关闭抛错不会跳过后续模块的落盘、释放锁与停机清理。 */
export async function runIsolatedShutdownSteps(
  steps: ReadonlyArray<{ label: string; run: () => unknown }>,
  log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): Promise<Array<{ label: string; error: string }>> {
  const errors: Array<{ label: string; error: string }> = [];
  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      errors.push({ label: step.label, error: msg });
      log(`停机清理 ${step.label} 失败：${msg}`);
    }
  }
  return errors;
}

/** 独立行情告警出站队列（notify-monitor.sqlite）的开启条件：覆盖行情监控、期权 IV 监控、Apyx 监控、币种阶段研判与跨所资金费套利监控。 */
export function shouldOpenMonitorOutbox(input: {
  hasMonitor: boolean;
  hasOptionsIv: boolean;
  hasApyx: boolean;
  hasTokenRegime?: boolean;
  hasFundingArb?: boolean;
  hasFeishuMonitor: boolean;
  outboxExists: boolean;
}): boolean {
  return (input.hasMonitor || input.hasOptionsIv || input.hasApyx || Boolean(input.hasTokenRegime) || Boolean(input.hasFundingArb)) && (input.hasFeishuMonitor || input.outboxExists);
}

export function marketAlertHooks({ secrets, notifier, monitorOutbox, monitorOutboxError, send }: {
  secrets: Pick<ServiceSecrets, 'feishu' | 'feishuMonitor'>; notifier: Pick<Notifier, 'notify' | 'notifyRepeating' | 'delivery'>; monitorOutbox: Pick<Notifier, 'notify' | 'notifyRepeating' | 'delivery'> | null; monitorOutboxError: string | null;
  send: (secret: FeishuSecret, text: string, opportunityReceipt?: boolean) => Promise<unknown>;
}): AlertHooks {
  // The test message goes to the same robot directly.
  const robot = secrets.feishuMonitor ? { name: 'feishuMonitor' as const, secret: secrets.feishuMonitor } : secrets.feishu ? { name: 'feishu' as const, secret: secrets.feishu } : null;
  const outboxOf = (name: AlertRobot): Pick<Notifier, 'notify' | 'notifyRepeating' | 'delivery'> => {
    if (name === 'feishu') return notifier;
    if (!monitorOutbox) throw new Error(`${MONITOR_OUTBOX_FILE} 无法打开：${monitorOutboxError ?? '文件不存在'}`);
    return monitorOutbox;
  };
  return {
    notify: text => robot ? outboxOf(robot.name).notify(text) : null,
    notifyRepeating: (key, text) => { if (robot) outboxOf(robot.name).notifyRepeating(key, text); },
    delivery: (ids, name) => outboxOf(name).delivery(ids),
    robot: () => robot?.name ?? null,
    test: async text => { if (robot) await send(robot.secret, text); },
    sendOpportunity: async (text, beforeSend) => {
      if (!robot) throw new Error('未配置行情飞书机器人');
      beforeSend();
      await send(robot.secret, text, true);
    },
  };
}

export interface StartOptions {
  config: ServiceConfig;
  /** Original config.json path for the read-only rollback preview; tests may omit it and get unknown config facts. */
  configPath?: string;
  secrets: ServiceSecrets;
  dir: string;
  /** Tests stand in for ASTER native-spread requests and the robot; production uses the network. */
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  connect?: (url: string) => SocketLike;
  notifyFetch?: (url: string, init: RequestInit) => Promise<Response>;
  port?: number;
  socketPath?: string;
  marketSocketPath?: string;
  executionBuild?: string;
  configBuild?: string;
  leaseWaitMs?: number;
  /** The hand-off directory of the root import helper (install.sh sets it up); without it the page offers no import. */
  importDir?: string;
  /** Every switchable module's state in config.json, for the settings page; `config` itself is already without the ones switched off. */
  modules?: ModuleState[];
  /** Original config.oil accounts before disabledModules filtering, so static OKX hosting is respected even while oil is switched off. */
  configuredOilAccounts?: readonly AccountBinding[];
  password?: PasswordHash;
  /** The combined TCP service serves the built page. The private executor leaves it to the control service. */
  app?: WebApp;
  /** Tests stand in for Binance/Bybit/OKX (only with config.oil). */
  oilFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Tests stand in for page-configured OKX native-spread account verification and trading. */
  okxFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Tests stand in for the monitor's public venues (only with config.monitor). */
  monitorFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Tests stand in for Bybit's options API and shorten the start check. */
  optionsFetch?: (url: string, init: RequestInit) => Promise<Response>;
  optionsPreflightMs?: number;
  /** Tests shorten the retry after a failed options start (OPTIONS_RETRY_MS). */
  optionsRetryMs?: number;
  /** Tests replace the headless agy -p runner for options AI proposals. */
  optionsAiRunner?: AiRunner;
  /** Tests replace the headless agy runner for platform-wide daily AI reports. */
  dailyReportAiRunner?: AiRunner;
  /** Tests stand in for GitHub's latest-release answer (docs/update.md). */
  updateFetch?: UpdateFetch;
  /** Tests stand in for the second server's heartbeat receiver and shorten the cadence (only with config.watch). */
  watchOptions?: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; firstMs?: number; intervalMs?: number };
  /** EQN 快讯与异动行情（docs/news.md）；不给就不连。命令行入口提供默认选项，由模块读取配置开关。 */
  news?: NewsOptions;
  /** Var 标的筛选（docs/var-screener.md）；不给就不连。命令行入口提供默认选项，由模块读取配置开关。 */
  varScreener?: VarScreenerOptions;
  /** Apyx 独立监控（docs/apyx.md）；不给就不连。命令行入口默认开启只读公开链上与行情监控。 */
  apyx?: ApyxServiceOptions;
  /** Cap Pendle YT-stcUSD 独立监控（docs/cap-yt.md）；不给就不连。命令行入口默认开启。 */
  capYt?: CapYtServiceOptions;
  /** 币种阶段与见顶见底研判（docs/token-regime.md）；不给就不连。命令行入口默认开启。 */
  tokenRegime?: TokenRegimeServiceOptions;
  /** 跨所资金费套利监控（docs/funding-arb.md）；不给就不连。命令行入口默认开启。 */
  fundingArb?: FundingArbServiceOptions;
  /** 除息套利（路径 A/B/C，docs/exdiv-arb.md）；不给就不连。命令行入口默认开启。 */
  exdivArb?: Partial<Omit<ExDivArbServiceOptions, 'dataDir'>>;
  /** DEX 价差服务的套接字（docs/dexspread.md 第 11 节）；不给就不开。命令行入口在 config.json 没写 `"varLighter": false` 且给了 --dex-socket 时给出。 */
  dexSocketPath?: string;
  /** 测试替换 Variational 会话与执行传输。 */
  variationalFetch?: VariationalFetcher;
  /** 测试替换 Hyperliquid 的行情、核对与下单传输。 */
  hyperliquidFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 测试替换 Bitget 的行情、核对与下单传输。原生跨所的 Aster 场所沿用 fetchImpl。 */
  bitgetFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 测试替换 Gate 的行情、核对与下单传输。 */
  gateFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 测试替换 Lighter 主网的行情、核对与下单传输。 */
  lighterFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 测试替换 Lighter RH 的行情、核对与下单传输。 */
  rhLighterFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 测试替换 MEV 套利模块的节点传输（只在 config.mev 存在时有用）。 */
  mevOptions?: MevOptions;
  /** Deribit 期权 IV 监控（docs/options.md）；不给就不启。命令行入口默认开启。 */
  optionsIv?: OptionsIvServiceOptions;
  /** 测试替换 CEX 接针模块的连接器、锁与时钟。 */
  cexWickOptions?: CexWickOptions;
}

/** Opens the data directory, wires the executor and runs it with the alerts until shutdown. */
export async function startService(options: StartOptions): Promise<ReturnType<typeof runExecutor>> {
  if (options.socketPath !== undefined) checkSocketOptions(options.socketPath, options.port ?? options.config.port);
  // Pin the private executor's component before taking any account locks.
  const executionBuild = options.socketPath !== undefined ? options.executionBuild ?? readComponentBuild(fileURLToPath(new URL('../..', import.meta.url)), 'executor') : undefined;
  mkdirSync(options.dir, { recursive: true, mode: 0o700 });
  claimDataDirEnvironment(options.dir, 'mainnet');
  // From here on, what the service writes to stdout and stderr (both go to the journal) also lands in the page's log tab.
  // A file that cannot be opened only costs the tab: the journal still has every line.
  let logs: ServiceLog | null = null, untee: () => void = () => undefined;
  try {
    const opened = logs = createServiceLog({ file: join(options.dir, 'logs.sqlite') });
    const undo = [teeStream(process.stdout, opened), teeStream(process.stderr, opened)];
    untee = () => { for (const step of undo) step(); };
  }
  catch (error) { process.stderr.write(`页面日志库无法打开，日志页不可用：${error instanceof Error ? error.message.slice(0, 200) : String(error)}\n`); }
  const marketClient = options.marketSocketPath ? createMarketClient(options.marketSocketPath) : undefined;
  const closeLogs = () => { marketClient?.close(); untee(); try { logs?.close(); } catch { /* best effort */ } };
  try { return await startWired({ ...options, executionBuild, marketClient }, logs, closeLogs); }
  catch (error) { closeLogs(); throw error; }
}

async function startWired({ config, configPath, secrets, dir, fetchImpl, notifyFetch, port = config.port, socketPath, executionBuild, configBuild, marketClient, marketSocketPath, leaseWaitMs, importDir, modules, configuredOilAccounts, password, app, oilFetch, okxFetch, monitorFetch, variationalFetch, hyperliquidFetch, bitgetFetch, gateFetch, lighterFetch, rhLighterFetch, optionsFetch, optionsPreflightMs, optionsRetryMs, optionsAiRunner, dailyReportAiRunner, optionsIv: optionsIvOptions, watchOptions, updateFetch, news: newsOptions, varScreener: varScreenerOptions, apyx: apyxOptions, capYt: capYtOptions, tokenRegime: tokenRegimeOptions, fundingArb: fundingArbOptions, exdivArb: exdivArbOptions, dexSocketPath, mevOptions, cexWickOptions }: StartOptions & { marketClient?: MarketClient }, logs: ServiceLog | null, closeLogs: () => void): Promise<ReturnType<typeof runExecutor>> {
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
  // Each dual-leg market uses a recent book from the monitor's perpetual collector when available.
  // The monitor opens further down, so the source looks it up on each read.
  let collector: PerpetualMonitor | null = null;
  const pushed = pushedBooks(() => collector, Date.now);
  // Oil accounts are locked and checked before the store opens: a failed check refuses start (oil.ts).
  const oil = config.oil ? await prepareOil(config.oil, secrets.exchanges, { ...(oilFetch ? { fetchImpl: oilFetch } : {}), pushed, marketClient }) : undefined;
  // Options is locked and checked too, but a failed start only disables options: it is retried in the background and the
  // rest of the service runs (options.ts createOptionsSupervisor). Its task messages wait here until the notifier exists.
  let optionsNotify: ((text: string) => void) | null = null;
  const optionsEarly: string[] = [];
  let readNewsFlash: (() => Promise<FlashView | null>) | null = null;
  const newsEnabled = config.news !== false && newsOptions !== undefined;
  let options: OptionsSupervisor | undefined;
  try {
    options = config.options ? createOptionsSupervisor(config.options, secrets.bybitOptions, dir,
      {
        marketClient,
        ...(optionsFetch ? { fetchImpl: optionsFetch } : {}),
        ...(optionsPreflightMs === undefined ? {} : { preflightTimeoutMs: optionsPreflightMs }),
        ...(optionsRetryMs === undefined ? {} : { retryMs: optionsRetryMs }),
        aiRunner: gatedOptionsAiRunner,
        ...(newsEnabled ? { readNewsFlash: () => readNewsFlash ? readNewsFlash() : Promise.resolve(null) } : {}),
      },
      { notify: text => { if (optionsNotify) optionsNotify(text); else optionsEarly.push(text); }, log: line => process.stderr.write(`${line}\n`) }) : undefined;
    await options?.start();
  } catch (error) { oil?.locks.release(); throw error; }
  const stopOptions = (): Promise<void> => options ? options.stop() : Promise.resolve();
  const releaseOil = () => {
    oil?.locks.release();
    return Promise.allSettled([stopOptions()]);
  };
  let store: ReturnType<typeof openStore>;
  try { store = openStore(join(dir, DATABASE_FILES.mainnet)); } catch (error) { releaseOil(); throw error; }
  let monitor: MonitorRuntime | null = null, monitorError: string | null = null;
  let observation: ReturnType<typeof prepareObserverModules>;
  try {
    observation = prepareObserverModules({
      config, dir, marketClient, news: newsOptions, varScreener: varScreenerOptions,
      externalFunding: () => {
        const source = monitor?.perpetual;
        return source ? { running: () => source.running(), quotes: () => source.liveQuotes() } : null;
      },
    });
  } catch (error) {
    try { store.close(); } finally { await releaseOil(); }
    throw error;
  }
  const { modules: observers, varDirectory, readNewsFlash: newsFlashReader, readVarScreener: varScreenerReader } = observation;
  readNewsFlash = newsFlashReader ?? null;
  let executorRef: Executor | null = null;
  let notifierRef: Notifier | null = null;
  const varFetch = variationalFetch ?? createVariationalFetch();
  const storedVar = store.db.prepare('SELECT account_id, credential_version FROM accounts WHERE venue = ? AND environment = ?').get('variational', 'mainnet') as { account_id: string; credential_version: number } | undefined;
  // 启动早期（通知通道建好之前）产生的「移除被占用」提醒先记日志并暂存，通道就绪后补发一次。
  const earlyFaults: string[] = [];
  const notifyJobFault = (text: string): void => {
    if (notifierRef) { notifierRef.notify(text, 'job-fault'); return; }
    process.stderr.write(`${text}\n`);
    earlyFaults.push(text);
  };
  const notifyVarRemovalBlocked = () => notifyJobFault('【执行账户】已移除 Variational 会话，但该钱包仍有未结束任务，相关任务将转为人工处理');
  const variationalSession = createVariationalSession({
    dir,
    fetcher: varFetch,
    initialBinding: storedVar ? { address: storedVar.account_id, credentialVersion: storedVar.credential_version } : undefined,
    beforeSave: (nextAddress, willChangeBinding) => {
      if (!executorRef) return;
      const current = store.db.prepare('SELECT account_key, account_id FROM accounts WHERE venue = ? AND environment = ?').get('variational', 'mainnet') as { account_key: string; account_id: string } | undefined;
      if (current && (willChangeBinding || !nextAddress || current.account_id !== nextAddress)) {
        const busy = !!store.db.prepare('SELECT 1 FROM locks WHERE substr(resource, 1, ?) = ? LIMIT 1').get(current.account_key.length + 1, `${current.account_key}:`);
        if (busy) throw new ContractError(409, 'account_busy', '该 Variational 钱包有未结束任务，先完成核对再更换账号');
      }
    },
    onChange: target => {
      if (executorRef) syncVariationalAccount(executorRef, target, notifyVarRemovalBlocked);
    },
    log: line => process.stderr.write(`${line}\n`),
  });
  const varConnector = createVariationalConnector({
    session: variationalSession,
    fetcher: varFetch,
    statsLookup: base => {
      const detail = varDirectory?.listingDetail(base);
      return detail ? {
        symbol: detail.listing.symbol,
        contractType: detail.listing.contractType,
        category: detail.listing.category,
        fundingIntervalS: detail.listing.fundingIntervalS,
        markPrice: detail.livePrice.markPrice ?? detail.listing.markPrice,
        confirmedRwaKind: detail.confirmedRwaKind ?? null,
      } : null;
    },
  });
  let wiring: ServiceWiring;
  let oilRules: OilRulesRuntime | undefined;
  let cexWick: CexWickManager | undefined;
  let apyxRef: ReturnType<typeof openApyx> | undefined;
  // The asset ledger is opened before the Cap YT module; it reads the accrued $CAP through this once that module is up.
  let capYtRef: ReturnType<typeof openCapYt> | undefined;
  let tokenRegimeRef: ReturnType<typeof openTokenRegime> | undefined;
  let fundingArbRef: ReturnType<typeof openFundingArb> | undefined;
  let crossExRef: ReturnType<typeof openCrossEx> | undefined;
  let exdivArb: ExDivArbManager | undefined;
  let hlXyzAccountRef: ReturnType<typeof createHlXyzAccount> | undefined;
  // Hyperliquid 下单账户（docs/native-spread.md《Hyperliquid 场所》）：私钥只在执行进程的数据目录与内存里。
  const hyperliquidMarket = createHyperliquidMarket(hyperliquidFetch ? { fetchImpl: hyperliquidFetch } : {});
  const hyperliquidRow = () => store.db.prepare('SELECT account_key, credential_version FROM accounts WHERE venue = ? AND environment = ?').get('hyperliquid', 'mainnet') as { account_key: string; credential_version: number } | undefined;
  const hyperliquidAccount = createHyperliquidAccount({
    dir,
    verify: (key, signal) => {
      const signer = addressOf(key.privateKey).toLowerCase();
      const exdivSigners = new Set((exdivArb?.hlSignerAddresses() ?? []).map(a => a.toLowerCase()));
      if (exdivSigners.has(signer)) {
        throw new ContractError(409, 'hl_signer_conflict', '该 Hyperliquid API 钱包已被「除息套利」模块占用，请使用独立私钥以防 nonce 冲突');
      }
      return verifyHyperliquidAgent(hyperliquidMarket.info, key, signal);
    },
    reserved: candidate => {
      const xyzUsed = new Set(hlXyzAccountRef?.addresses() ?? []);
      if (xyzUsed.has(candidate.address.toLowerCase()) || xyzUsed.has(candidate.agent.toLowerCase())) {
        return '该 Hyperliquid 账户或 API 钱包已被「Hyperliquid XYZ」场所占用，请使用独立子账户与专用 API 钱包';
      }
      const exdivSigners = new Set((exdivArb?.hlSignerAddresses() ?? []).map(a => a.toLowerCase()));
      if (exdivSigners.has(candidate.agent.toLowerCase())) {
        return '该 Hyperliquid API 钱包已被「除息套利」模块占用，请使用独立私钥以防 nonce 冲突';
      }
      return null;
    },
    storedVersion: () => hyperliquidRow()?.credential_version ?? 0,
    beforeChange: () => {
      const current = executorRef ? hyperliquidRow() : undefined;
      if (!current) return;
      const busy = !!store.db.prepare('SELECT 1 FROM locks WHERE substr(resource, 1, ?) = ? LIMIT 1').get(current.account_key.length + 1, `${current.account_key}:`);
      if (busy) throw new ContractError(409, 'account_busy', '该 Hyperliquid 账户有未结束任务，先完成核对再更换或移除账户');
    },
    onChange: target => {
      if (executorRef) syncHyperliquidAccount(executorRef, target, () => notifyJobFault('【原生跨所】已移除 Hyperliquid 账户，但该账户仍有未结束任务，相关任务将转为人工处理'));
    },
    log: line => process.stderr.write(`${line}\n`),
  });
  const hlConnector = createHyperliquidConnector({ credentials: hyperliquidAccount.credentials, market: hyperliquidMarket, ...(hyperliquidFetch ? { fetchImpl: hyperliquidFetch } : {}) });
  // 页面录入的原生跨所场所账户（Aster / Bitget / Gate / Lighter / Lighter RH / Hyperliquid XYZ）：凭据只在执行进程的数据目录与内存里。
  const venueRow = (venue: NativeAccountVenue) => store.db.prepare('SELECT account_key, credential_version FROM accounts WHERE venue = ? AND environment = ?').get(venue, 'mainnet') as { account_key: string; credential_version: number } | undefined;
  const venueAccountHooks = (venue: NativeAccountVenue) => ({
    dir,
    storedVersion: () => venueRow(venue)?.credential_version ?? 0,
    beforeChange: () => {
      const current = executorRef ? venueRow(venue) : undefined;
      if (!current) return;
      const busy = !!store.db.prepare('SELECT 1 FROM locks WHERE substr(resource, 1, ?) = ? LIMIT 1').get(current.account_key.length + 1, `${current.account_key}:`);
      if (busy) throw new ContractError(409, 'account_busy', `该 ${VENUE_NAMES[venue]} 账户有未结束任务，先完成核对再更换或移除账户`);
    },
    log: (line: string) => process.stderr.write(`${line}\n`),
  });
  const venueAccountChanged = (venue: NativeAccountVenue, target: NativeVenueAccountTarget): void => {
    if (executorRef) syncNativeVenueAccount(executorRef, venue, target, () => notifyJobFault(`【原生跨所】已移除 ${VENUE_NAMES[venue]} 账户，但该账户仍有未结束任务，相关任务将转为人工处理`));
  };
  // OKX 页面账户：若 config.oil（含模块开关关闭态）已静态托管 OKX，则保持只读托管以防与原油/海力士/金油冲突；否则启用独立 okx-account.json。
  const allOilAccounts = configuredOilAccounts ?? config.oil?.accounts ?? [];
  const oilAccountsByVenue = new Map<CexVenue, AccountBinding>(
    allOilAccounts.filter((item): item is AccountBinding & { venue: CexVenue } => (CEX_VENUES as readonly string[]).includes(item.venue))
      .map(item => [item.venue, item]),
  );
  const oilOkxAccount = oilAccountsByVenue.get('okx');
  const okxManagedByOil = Boolean(oilOkxAccount);
  const oilDisabled = Boolean(allOilAccounts.length > 0 && !config.oil);
  if (okxManagedByOil && existsSync(join(dir, OKX_ACCOUNT_FILE))) {
    process.stderr.write(`原生跨所：检测到 config.oil 已托管 OKX 账户，忽略数据目录中的 ${OKX_ACCOUNT_FILE}\n`);
  }
  const okxAccount = okxManagedByOil ? null : createOkxAccount({
    ...venueAccountHooks('okx'),
    verify: (key, signal) => verifyOkxAccount(key, signal, okxFetch ? { fetchImpl: okxFetch } : {}),
    onChange: target => venueAccountChanged('okx', target),
  });
  const okxConnector = okxAccount ? createDynamicOkxConnector(okxAccount.credentials, okxFetch ? { fetchImpl: okxFetch } : {}) : null;
  if (okxConnector && marketClient) useMarketBooks(okxConnector, marketClient);
  const okxAccountHandler = okxAccount
    ? { view: okxAccount.view, update: okxAccount.update, remove: okxAccount.remove }
    : createManagedOkxAccountHandler({
      accountId: oilOkxAccount!.accountId,
      accountMode: oilOkxAccount!.accountMode as OkxAccountMode,
      active: Boolean(oil?.config.accounts.some(item => item.venue === 'okx')),
      oilDisabled,
    });
  const cexAccountsView = () => Object.fromEntries(CEX_VENUES.map(venue => {
    const oilEntry = oilAccountsByVenue.get(venue);
    const active = Boolean(oil?.config.accounts.some(item => item.venue === venue));
    return [venue, {
      venue,
      managedByOil: Boolean(oilEntry),
      oilDisabled: Boolean(oilEntry && !config.oil),
      active,
      accountIdMasked: maskOkx(oilEntry?.accountId),
      accountMode: oilEntry?.accountMode ?? null,
    }];
  }));
  // 原生跨所的 Aster 请求用自己的权重预算，不占主进程共享客户端的预算；账户与 API 钱包须与已下线配对保留的账户分开，nonce 互不相干。
  const asterMarket = createAsterMarket(fetchImpl ? { fetchImpl } : {});
  const asterAccount = createAsterAccount({
    ...venueAccountHooks('aster'),
    verify: (credentials, signal) => verifyAsterAccount(asterMarket.client, credentials, signal),
    onChange: target => venueAccountChanged('aster', target.action === 'register' ? { action: 'register', accountId: target.address, credentialVersion: target.credentialVersion } : target),
    reserved: () => [
      ...[...secrets.accounts.values()].map(account => ({ user: account.user, signer: account.signer })),
      ...(exdivArb?.hlSignerAddresses() ?? []).map(address => ({ user: address, signer: address })),
    ],
  });
  const asterConnector = createAsterConnector({ credentials: asterAccount.credentials, market: asterMarket, ...(fetchImpl ? { fetchImpl } : {}) });
  const bitgetMarket = createBitgetMarket(bitgetFetch ? { fetchImpl: bitgetFetch } : {});
  const bitgetSignedGet = createBitgetSignedGet({ market: bitgetMarket, ...(bitgetFetch ? { fetchImpl: bitgetFetch } : {}) });
  const bitgetHooks = venueAccountHooks('bitget');
  const bitgetAccount = createBitgetAccount({
    ...bitgetHooks,
    verify: (key, signal) => verifyBitgetAccount(bitgetSignedGet, key, signal),
    beforeChange: () => {
      bitgetHooks.beforeChange();
      if (cexWick?.usesPlatformBitget()) {
        const blockers = cexWick.platformBitgetChangeBlockers();
        if (blockers.length > 0) {
          throw new ContractError(409, 'account_busy', `该 Bitget 账户正在被「CEX 接针」复用：${blockers[0]}`);
        }
      }
    },
    onChange: target => {
      venueAccountChanged('bitget', target);
      cexWick?.notifyPlatformBitgetChanged();
    },
  });
  const bitgetConnector = createBitgetConnector({ credentials: bitgetAccount.credentials, market: bitgetMarket, ...(bitgetFetch ? { fetchImpl: bitgetFetch } : {}) });
  // Gate 经典 USDT 永续账户：与「CEX 接针」严格互斥（不共享同一 Gate UID 或 API Key）。
  const gateMarket = createGateMarket(gateFetch ? { fetchImpl: gateFetch } : {});
  const gateAccount = createGateAccount({
    ...venueAccountHooks('gate'),
    verify: (key, signal) => verifyGateAccount(key, signal, gateFetch ? { fetchImpl: gateFetch } : {}),
    onChange: target => venueAccountChanged('gate', target),
    reserved: candidate => {
      const wickGates = cexWick?.gateIdentities() ?? (secrets.cexWickGate ? [{
        apiKey: secrets.cexWickGate.apiKey,
        ...(config.cexWick?.gate?.accountId ? { userId: config.cexWick.gate.accountId } : {}),
      }] : []);
      for (const used of wickGates) {
        if (used.apiKey && used.apiKey === candidate.apiKey) {
          return '该 Gate API Key 已被「CEX 接针」模块占用，请使用独立 Gate 子账户与专用 API Key';
        }
        if (candidate.userId && used.userId && used.userId === candidate.userId) {
          return '该 Gate 账户 UID 已被「CEX 接针」模块占用，请使用独立 Gate 子账户';
        }
      }
      return null;
    },
  });
  const gateConnector = createGateConnector({ credentials: gateAccount.credentials, market: gateMarket, ...(gateFetch ? { fetchImpl: gateFetch } : {}) });
  // Lighter 主网（USDC）与 Lighter RH（USDG）独立账户与连接器（签名器下沉至 src/core/lighter-signer.ts）。
  const lighterMarket = createLighterMarket({ venue: 'lighter', ...(lighterFetch ? { fetchImpl: lighterFetch } : {}) });
  const lighterAccount = createLighterAccount({
    venue: 'lighter',
    ...venueAccountHooks('lighter'),
    ...(lighterFetch ? { fetchImpl: lighterFetch } : {}),
    onChange: target => venueAccountChanged('lighter', target),
  });
  const lighterConnector = createLighterConnector({ venue: 'lighter', credentials: lighterAccount.credentials, market: lighterMarket, ...(lighterFetch ? { fetchImpl: lighterFetch } : {}) });
  const rhLighterMarket = createLighterMarket({ venue: 'rh-lighter', ...(rhLighterFetch ? { fetchImpl: rhLighterFetch } : {}) });
  const rhLighterAccount = createLighterAccount({
    venue: 'rh-lighter',
    ...venueAccountHooks('rh-lighter'),
    ...(rhLighterFetch ? { fetchImpl: rhLighterFetch } : {}),
    onChange: target => venueAccountChanged('rh-lighter', target),
  });
  const rhLighterConnector = createLighterConnector({ venue: 'rh-lighter', credentials: rhLighterAccount.credentials, market: rhLighterMarket, ...(rhLighterFetch ? { fetchImpl: rhLighterFetch } : {}) });
  // Hyperliquid XYZ（trade.xyz HIP-3 股票/ETF 永续，USDC）：独立子账户与 API 钱包，与主盘及除息套利严格互斥。
  const hlXyzAccount = createHlXyzAccount({
    ...venueAccountHooks('hl-xyz'),
    verify: (key, signal) => {
      const signer = addressOf(key.privateKey).toLowerCase();
      const exdivSigners = new Set((exdivArb?.hlSignerAddresses() ?? []).map(a => a.toLowerCase()));
      if (exdivSigners.has(signer)) {
        throw new ContractError(409, 'hl_signer_conflict', '该 Hyperliquid API 钱包已被「除息套利」模块占用，请使用独立私钥以防 nonce 冲突');
      }
      return verifyHyperliquidAgent(hyperliquidMarket.info, key, signal);
    },
    reserved: candidate => {
      const mainUsed = new Set(hyperliquidAccount.addresses());
      if (mainUsed.has(candidate.address.toLowerCase()) || mainUsed.has(candidate.agent.toLowerCase())) {
        return '该 Hyperliquid 账户或 API 钱包已被「Hyperliquid」主盘场所占用，请使用独立子账户与专用 API 钱包';
      }
      const exdivSigners = new Set((exdivArb?.hlSignerAddresses() ?? []).map(a => a.toLowerCase()));
      if (exdivSigners.has(candidate.agent.toLowerCase())) {
        return '该 Hyperliquid API 钱包已被「除息套利」模块占用，请使用独立私钥以防 nonce 冲突';
      }
      return null;
    },
    onChange: target => venueAccountChanged('hl-xyz', target.action === 'register' ? { action: 'register', accountId: target.address, credentialVersion: target.credentialVersion } : target),
  });
  hlXyzAccountRef = hlXyzAccount;
  const hlXyzConnector = createHlXyzConnector({ credentials: hlXyzAccount.credentials, market: hyperliquidMarket, ...(hyperliquidFetch ? { fetchImpl: hyperliquidFetch } : {}) });
  const hlXyzVenueMarket = createHyperliquidXyzVenueMarket(hyperliquidMarket);
  const venueMarkets = {
    aster: nativeVenueMarket(asterMarket),
    bitget: nativeVenueMarket(bitgetMarket),
    gate: nativeVenueMarket(gateMarket),
    lighter: lighterMarket,
    'rh-lighter': rhLighterMarket,
    'hl-xyz': hlXyzVenueMarket,
  };
  const configuredExternalVenues = (): Venue[] => [
    ...(variationalSession.view().configured ? ['variational' as const] : []),
    ...(hyperliquidAccount.view().configured ? ['hyperliquid' as const] : []),
    ...(asterAccount.view().configured ? ['aster' as const] : []),
    ...(bitgetAccount.view().configured ? ['bitget' as const] : []),
    ...(gateAccount.view().configured ? ['gate' as const] : []),
    ...(lighterAccount.view().configured ? ['lighter' as const] : []),
    ...(rhLighterAccount.view().configured ? ['rh-lighter' as const] : []),
    ...(hlXyzAccount.view().configured ? ['hl-xyz' as const] : []),
  ];
  try {
    wiring = await wireService(config, secrets, store, {
      fundingQuote: (venue, symbol) => monitor?.perpetual?.fundingQuote(venue, symbol),
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(leaseWaitMs === undefined ? {} : { leaseWaitMs }),
      ...(oil ? { oil, getOilRules: () => oilRules } : {}),
      variationalConnector: varConnector,
      hyperliquidConnector: hlConnector,
      venueConnectors: [...(okxConnector ? [okxConnector] : []), asterConnector, bitgetConnector, gateConnector, lighterConnector, rhLighterConnector, hlXyzConnector],
      enableNativeSpreads: Boolean(varDirectory || okxAccount?.view().configured || configuredExternalVenues().length > 0),
      configuredExternalVenues,
      syncVariationalAccount: exec => {
        executorRef = exec;
        variationalSession.syncTradingAccount();
      },
      syncHyperliquidAccount: exec => {
        executorRef = exec;
        hyperliquidAccount.syncTradingAccount();
      },
      syncVenueAccounts: exec => {
        executorRef = exec;
        okxAccount?.syncTradingAccount();
        asterAccount.syncTradingAccount();
        bitgetAccount.syncTradingAccount();
        gateAccount.syncTradingAccount();
        lighterAccount.syncTradingAccount();
        rhLighterAccount.syncTradingAccount();
        hlXyzAccount.syncTradingAccount();
      },
      checkExternalNativeConflict: (symbol: string, venues: readonly Venue[]) => {
        const sym = symbol.trim().toUpperCase();
        const normalized = sym.endsWith('USDT') ? sym : `${sym}USDT`;
        if (venues.includes('binance')) {
          if (cexWick?.usesOilBinance()) {
            if (cexWick.isStartingOrUnverified()) {
              throw new ContractError(409, 'cex_wick_starting', 'CEX 接针正在初始化或异常降级后尚未核实同账户实盘占用（L205 隔离），请检查 CEX 接针状态后重试');
            }
            const busy = cexWick.busySymbols().binance;
            if (busy.has(sym) || busy.has(normalized)) {
              throw new ContractError(409, 'cex_wick_busy', `${normalized} 正在「CEX 接针」中使用同一 Binance 账户挂单或持仓（L205 隔离），请先在 CEX 接针页暂停或平仓`);
            }
          }
          if (apyxRef) {
            const apyxBusy = apyxRef.busySymbols();
            if (apyxBusy.has(sym) || apyxBusy.has(normalized)) {
              throw new ContractError(409, 'apyx_busy', `${normalized} 正在「Apyx 脱锚执行」中使用同一 Binance 账户对冲或挂单（L205 隔离），请先在 Apyx 页面停止实盘并平仓`);
            }
          }
        }
        if (venues.includes('bitget') && cexWick?.usesPlatformBitget()) {
          if (cexWick.isStartingOrUnverified()) {
            throw new ContractError(409, 'cex_wick_starting', 'CEX 接针正在初始化或异常降级后尚未核实复用 Bitget 账户占用（L205 隔离），请检查 CEX 接针状态后重试');
          }
          const busy = cexWick.busySymbols().bitget;
          if (busy.has(sym) || busy.has(normalized)) {
            throw new ContractError(409, 'cex_wick_busy', `${normalized} 正在「CEX 接针」中使用同一平台 Bitget 账户挂单或持仓（L205 隔离），请先在 CEX 接针页暂停或平仓`);
          }
        }
        if (exdivArb?.usesOilBinance()) {
          const exdivBusy = exdivArb.busySymbols();
          if (exdivBusy.has(sym) || exdivBusy.has(normalized)) {
            throw new ContractError(409, 'exdiv_arb_busy', `${normalized} 正在「除息套利」中使用同一 Binance 账户持仓或待核对异常（L205 隔离），请先在除息套利页平仓或解除异常`);
          }
        }
      },
    });
  }
  catch (error) { store.close(); releaseOil(); throw error; }
  const { executor, client, warnings } = wiring;
  executorRef = executor;

  const chainArbNotificationExpiry = (key: string, text: string): number | null => {
    let deadline: number | null = null;
    const current = monitor?.chainArbBackground?.notificationsCurrent(key, text, expires => { deadline = expires; });
    return current ? deadline : null;
  };
  // The page's switches of the alerts without a setting of their own (docs/feishu-alerts.md). The groups follow the
  // modules this service runs; they are read on each request, once the modules below exist.
  const alertGroups = (): ReadonlySet<AlertGroup> => new Set<AlertGroup>([
    'system',
    'crowdsec',
    'cex-wick',
    'mev',
    'fundingbook',
    ...(crossExRef ? ['crossex' as const] : []),
    ...(oil || executor.nativeConfigured() ? ['trading' as const] : []),
    ...(apyxRef ? ['apyx' as const] : []),
    ...(capYtRef ? ['cap-yt' as const] : []),
    ...(exdivArb ? ['exdiv-arb' as const] : []),
    ...(fundingArbRef ? ['funding-arb' as const] : []),
    ...(tokenRegimeRef ? ['token-regime' as const] : []),
    ...(options ? ['options' as const] : []),
    ...(dex ? ['dex' as const] : []),
  ]);
  const alertSettings = openAlertSettings(join(dir, 'notify.sqlite'), { robot: secrets.feishu !== null, groups: alertGroups,
    onChange: text => { if (notifierRef) notifierRef.notify(text, undefined, { bypassPolicy: true, internalNotice: true }); else process.stderr.write(`${text}\n`); } });
  const alertPolicy = openAlertPolicy(join(dir, 'notify.sqlite'), {
    onChange: text => { if (notifierRef) notifierRef.notify(text, undefined, { bypassPolicy: true, internalNotice: true }); else process.stderr.write(`${text}\n`); },
  });
  const alertFallback = openAlertFallback(dir, { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) });
  let notifier: Notifier;
  try {
    notifier = createNotifier({
      file: join(dir, 'notify.sqlite'), feishu: secrets.feishu, alertEnabled: category => alertSettings.enabled(category),
      policy: alertPolicy, fallback: alertFallback, minSendGapMs: notifyFetch ? 0 : 1_200,
      ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
      chainArbNotificationExpiry: secrets.feishuMonitor ? undefined : chainArbNotificationExpiry,
      events: (after, limit) => store.db.prepare('SELECT seq, type, at, json, job_id AS jobId FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(after, limit) as unknown as EventRow[],
      latestSeq: () => (store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq,
      ...(oil ? { job: (id: string) => executor.jobView(id) } : {}),
    });
  } catch (error) { alertFallback.close(); alertPolicy.close(); alertSettings.close(); executor.close(); store.close(); releaseOil(); throw error; }
  // The scheduled summary card: the workbench's 定时 robot when imported, else the alert robot.
  const intervalMinutes = config.summary?.intervalMinutes ?? 60;
  // A module switched off is not in this config (activeConfig), so it has no section.
  const summaryModules = (): SummaryModule[] => {
    const optionsNow = options;
    return [
      ...(oil ? [readSection('原油', () => oilSection({ accounts: oil.market.positionsView().accounts, jobs: oilJobCounts(store.db) }))] : []),
      ...(optionsNow ? [readSection('期权', () => optionsSection(optionsNow))] : []),
    ];
  };
  // The card's interval is replaced by the one in effect (the page's, once set) when the card is made.
  const collect = (): SummaryInput => ({ intervalMinutes, modules: summaryModules() });
  let summary: Summary;
  try {
    const robot = secrets.feishuScheduled ? { secret: secrets.feishuScheduled, kind: 'scheduled' as const } : secrets.feishu ? { secret: secrets.feishu, kind: 'event' as const } : null;
    summary = createSummary({ file: join(dir, 'notify.sqlite'), intervalMinutes, robot, collect, ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) });
  } catch (error) { notifier.close(); alertFallback.close(); alertPolicy.close(); alertSettings.close(); executor.close(); store.close(); releaseOil(); throw error; }
  // Without its file the monitor page is left out, nothing else.
  // M-3b: with secrets.json `feishuMonitor` the market alerts have a robot and an outbox of their own (notify-monitor.sqlite,
  // no event log behind it); without it they queue with the ASTER messages in notify.sqlite (M-3a). The file is opened while
  // it exists even after the robot is removed, so the panel still reads the delivery of what was queued there.
  let monitorOutbox: Notifier | null = null, monitorOutboxError: string | null = null;
  if (shouldOpenMonitorOutbox({
    hasMonitor: Boolean(config.monitor),
    hasOptionsIv: Boolean(optionsIvOptions),
    hasApyx: Boolean(apyxOptions),
    hasTokenRegime: Boolean(tokenRegimeOptions),
    hasFundingArb: Boolean(fundingArbOptions),
    hasFeishuMonitor: Boolean(secrets.feishuMonitor),
    outboxExists: existsSync(join(dir, MONITOR_OUTBOX_FILE)),
  })) {
    try {
      monitorOutbox = createNotifier({ file: join(dir, MONITOR_OUTBOX_FILE), feishu: secrets.feishuMonitor ?? null,
        alertEnabled: category => alertSettings.enabled(category),
        ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
        chainArbNotificationExpiry,
        events: () => [], latestSeq: () => 0 });
    } catch (error) { monitorOutboxError = error instanceof Error ? error.message.slice(0, 200) : String(error); process.stderr.write(`行情告警的出站队列（${MONITOR_OUTBOX_FILE}）无法打开，行情告警暂停入队：${monitorOutboxError}\n`); }
  }
  // DEX 价差在自己的服务里（docs/dexspread.md 第 11 节）：仅当运行模式为 on 且提供了 --dex-socket 时连接；关闭或外部原型接管时保持待机，收敛旧故障并跳过探活。
  const effectiveDexSocketPath = resolveDexRuntimeMode(config) === 'on' ? dexSocketPath : undefined;
  const dex = effectiveDexSocketPath ? createDexLink({ socketPath: effectiveDexSocketPath, dir, notifyOnce: (key, text) => { notifier.notifyOnce(key, text, 'dex-live'); }, log: line => process.stderr.write(`${line}\n`) }) : null;
  const assetVarSession: AssetVariationalSession = {
    view: () => variationalSession.tradingView(),
    current: () => variationalSession.current(),
    report: (revision, next, reason) => variationalSession.report(revision, next, reason),
    update: async body => { await variationalSession.update(body); return variationalSession.tradingView(); },
    refreshNow: async body => { const reply = await variationalSession.refreshNow(body); return { ...variationalSession.tradingView(), rotated: reply.rotated }; },
    remove: body => variationalSession.remove(body),
  };
  // The ledger opens its file on demand, including when it is first imported after startup.
  const asset = config.asset ? createAssetStore(join(dir, ASSET_DB_FILE), {
    ...(dex ? { dexAccounts: () => dex.client.accounts() } : { dexSpreadInactive: true }),
    variationalSession: assetVarSession,
    capRewards: () => capYtRef?.capRewards() ?? null,
  }) : null;
  if (config.monitor) {
    const alertHooks = marketAlertHooks({
      secrets,
      notifier,
      monitorOutbox,
      monitorOutboxError,
      send: (secret, text, opportunityReceipt) => sendFeishu(
        secret,
        buildTextAlertPayload(text, Date.now(), { redact: redactDiagnostic }),
        { fetchImpl: notifyFetch, opportunityReceipt },
      ),
    });
    try { monitor = openMonitor(config.monitor, dir, { ...(monitorFetch ? { fetchImpl: monitorFetch } : {}),
      fundingArchive: Boolean(fundingArbOptions),
      variationalSession, variationalFetch: varFetch,
      okxLedger: asset ?? undefined, gateLedger: asset ?? undefined, binanceLedger: asset ?? undefined, bitgetLedger: asset ?? undefined, alertHooks, marketClient }); collector = monitor.perpetual; }
    catch (error) { monitorError = error instanceof Error ? error.message.slice(0, 200) : String(error); process.stderr.write(`行情监控库无法打开，行情监控页不可用：${monitorError}\n`); }
  }
  const closeMonitorStore = () => { if (monitor) closeMonitor(monitor); };
  // The options engine's task messages (and any it sent while starting) go out through the notifier from here on.
  optionsNotify = text => notifier.notify(`【期权】${text}`, optionsCategory(text));
  for (const text of optionsEarly.splice(0)) optionsNotify(text);
  // The rule owner is ready before the executor accepts manual confirmations.
  oilRules = oil ? openOilRules(oil, dir, { executor }) : undefined;
  // PnL and ledgers (read only) in their own file; one that cannot open is shown on the oil page, nothing else stops.
  const oilPnl = oil ? openOilPnl(oil, dir) : undefined;
  // Hynix balance settings in their own file; one that cannot open keeps the default thresholds and refuses saves.
  const hynixBalance = oil ? openHynixBalance(dir) : undefined;
  const readHynixPeers = oil ? executorHynixPeers(oil, executor, { configuredExternalVenues }) : undefined;
  const hynixCheck = oil && hynixBalance ? hynixBalanceCheck(oil, hynixBalance, { notify: text => notifier.notify(text, 'hynix-balance'), busy: hynixBusy(executor), log: line => process.stderr.write(`${line}\n`), readPeers: readHynixPeers }) : undefined;
  const oilText = `${oil ? `；原油执行账户 ${oil.config.accounts.length} 个` : ''}${options ? `；期权账户 1 个${options.running() ? '' : '（未启动，后台重试）'}` : ''}`;
  const closeBeforeRuntime = async () => {
    const failures: unknown[] = [];
    for (const close of [
      () => dex?.close(),
      () => hynixBalance?.close(),
      () => oilPnl?.close(),
      () => oilRules?.close(),
      closeMonitorStore,
      () => monitorOutbox?.close(),
      () => asset?.close(),
      () => summary.close(),
      () => notifier.close(),
      () => alertFallback.close(),
      () => alertPolicy.close(),
      () => alertSettings.close(),
      () => executor.close(),
      () => store.close(),
    ]) {
      try { close(); } catch (error) { failures.push(error); }
    }
    try { await releaseOil(); } catch (error) { failures.push(error); }
    if (failures.length > 0) throw failures[0];
  };
  try {
    // A crash skips the stop alert (crash-guard.ts): its marker is reported here, before the start alert, and removed only
    // once the report is queued. Keyed, so a marker that could not be removed is not reported again next start.
    const crash = readCrashRecord(dir);
    alertPolicy.beginStartup({ hadCrash: Boolean(crash) });
    if (crash) notifier.notifyOnce(crashReportKey(crash), `【服务上次异常退出】北京时间 ${new Date(crash.at + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')}，${crash.kind === 'unhandledRejection' ? '未处理的 Promise 拒绝' : '未捕获的异常'}：${crash.message}${crash.stack ? `（${crash.stack.split('\n').slice(0, 3).join(' ← ')}）` : ''}。已由 systemd 重启，进行中的委托按启动核对处理`, 'service-fault');
    if (crash) clearCrashRecord(dir);
    notifier.notify(`【服务启动】交易服务已启动${oilText}`, 'service-lifecycle');
    for (const text of warnings) notifier.notify(`【配置未生效】${text}`, 'service-fault');
  } catch (error) { await closeBeforeRuntime(); throw error; }
  notifierRef = notifier;
  for (const text of earlyFaults.splice(0)) { try { notifier.notify(text, 'job-fault'); } catch { /* 已写过日志，补发失败不影响启动 */ } }
  // The host status reporter, health check, read-only tokens, feeds and modules follow below.

  // The heartbeat for the second server's main-watch; made once the run loop can say whether it is ready.
  let watch: Watch | null = null;
  // The market and control processes and the perpetual venues (health-watch.ts).
  const host = createHostStatus({ dataDir: dir, loop: processLoopHistogram() });
  // The incidents' timeline across restarts (docs/observability.md 2.1): a file that cannot be opened leaves the watch as it was.
  let dependencyHistory: DependencyHistory | null = null, dependencyHistoryError: string | null = null;
  const dependencyHistoryFile = join(dir, DEPENDENCY_HISTORY_FILE);
  try { dependencyHistory = openDependencyHistory({ file: dependencyHistoryFile, delivery: ids => notifier.delivery(ids), ...(!effectiveDexSocketPath ? { unwatchedKeys: ['dex'] } : {}) }); }
  catch (error) { dependencyHistoryError = historyOpenError(error, dependencyHistoryFile); process.stderr.write(`依赖故障历史库无法打开，时间线不可用（巡检与告警照常）：${dependencyHistoryError}\n`); }
  const health: HealthWatch = createHealthWatch({
    ...(marketSocketPath ? { marketSocketPath } : {}), ...(effectiveDexSocketPath ? { dexSocketPath: effectiveDexSocketPath } : {}), ...(socketPath !== undefined ? { controlPort: port } : {}),
    perpetual: () => monitor?.perpetual?.status() ?? null, notify: text => notifier.notify(text, healthCategory(text)),
    ...(dependencyHistory ? { history: dependencyHistory.recorder } : {}),
  });
  const obs = createObservabilityWiring({
    dataDir: dir, readHost: host.read, health, perpetual: () => monitor?.perpetual?.status() ?? null, serviceLog: logs,
    ...(marketSocketPath ? { marketSocketPath } : {}), ...(effectiveDexSocketPath ? { dexSocketPath: effectiveDexSocketPath } : {}),
  });
  // The read-only API token (docs/mcp.md); without read-token.json no token is accepted.
  const readTokens = createReadTokens({ dir });
  // 安全加固底座：2FA、持久化防爆破、高危二次校验、不可篡改审计与密钥轮换提醒（docs/security-audit.md）。
  const security = createSecurityRuntime({ dir, password, secrets, secretsFile: config.secretsFile, log: line => process.stderr.write(`${line}\n`) });
  // MEV 套利（docs/mev.md）：启动后只观察；实盘从页面开始。打不开库只停用本模块。热钱包与 secrets.json 的 Aster 账户
  // （含已下线配对保留的账户）/ Apyx 双向动态互斥。
  const asterWallets = [...secrets.accounts.values()].flatMap(account => [account.user, account.signer]);
  const mev = openMev({
    config: config.mev,
    secrets: secrets.mev,
    others: () => [
      ...asterWallets,
      ...(apyxRef?.walletAddresses() ?? []),
      ...(exdivArb?.hlSignerAddresses() ?? []),
    ],
  }, dir, mevOptions ?? {}, { log: line => process.stderr.write(`${line}\n`), notify: (key, text) => notifier.notifyOnce(key, text, mevCategory(text)) });
  // 资金费组合（docs/fundingbook.md）：默认不启用；启用后只读公开行情、记模拟盘。打不开库只停用本模块。
  const fundingbook = openFundingBook(dir, perpetualSource(() => monitor?.perpetual), {}, { log: line => process.stderr.write(`${line}\n`) });
  // Deribit 期权 IV 监控（docs/options.md）与 Apyx 监控飞书告警共用行情告警机器人（feishuMonitor 优先，回落主告警机器人 feishu）。
  const monitorRobot = secrets.feishuMonitor && monitorOutbox
    ? {
        name: '行情告警机器人',
        secret: secrets.feishuMonitor,
        queue: (text: string, card?: FeishuCard, category?: AlertCategory) => monitorOutbox!.enqueue(text, { card, category }).accepted,
      }
    : secrets.feishu
      ? {
          name: '主告警机器人',
          secret: secrets.feishu,
          queue: (text: string, card?: FeishuCard, category?: AlertCategory) => notifier.enqueue(text, { card, category }).accepted,
        }
      : null;
  const optionsIv = optionsIvOptions ? createOptionsIvService({
    dir,
    marketClient,
    options: optionsIvOptions,
    robotName: monitorRobot?.name ?? null,
    notify: monitorRobot ? text => monitorRobot.queue(text) : undefined,
    sendTest: monitorRobot
      ? text => sendFeishu(
          monitorRobot.secret,
          buildTextAlertPayload(text, Date.now(), { redact: redactDiagnostic }),
          { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) },
        ).then(() => undefined)
      : undefined,
    log: line => process.stderr.write(`${line}\n`),
  }) : undefined;
  // Apyx 独立监控 + 以太坊主网 CoW Swap 动态限价单与 Binance STRCUSDT 自动对冲（docs/apyx.md）。
  const oilBinanceConnector = oil?.connectors.find(c => c.venue === 'binance');
  const oilBinanceBinding = oil?.config.accounts.find(a => a.venue === 'binance');
  const oilBinanceKey = oilBinanceBinding ? accountKey(oilBinanceBinding) : null;
  const apyx = apyxOptions
    ? openApyx(dir, {
        perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
        getEthPriceUsd: () => resolveLiveEthPriceUsd(monitor?.perpetual?.liveQuotes() ?? []),
        ...(oilBinanceConnector && oilBinanceBinding ? { binance: oilBinanceConnector, binanceBinding: oilBinanceBinding } : {}),
        otherWallets: () => [...asterWallets, ...(mev.operatorAddress() ? [mev.operatorAddress()!] : []), ...(exdivArb?.hlSignerAddresses() ?? [])],
        ...(oilBinanceKey ? { readLocalL205: () => readLocalVenueL205(store.db, oilBinanceKey, 'binance') } : {}),
        peerBusySymbols: () => {
          const busy = new Set<string>();
          if (cexWick?.usesOilBinance()) {
            for (const s of cexWick.busySymbols().binance) busy.add(s);
            if (cexWick.isStartingOrDegraded()) busy.add(APYX_HEDGE_SYMBOL);
          }
          if (exdivArb?.usesOilBinance()) {
            for (const s of exdivArb.busySymbols()) busy.add(s);
          }
          return busy;
        },
        ...apyxOptions,
      }, {
        log: line => process.stderr.write(`${line}\n`),
        notify: (category, text) => notifier.notify(text, category),
        monitorRobotName: monitorRobot?.name ?? null,
        monitorNotify: monitorRobot ? (text, card) => monitorRobot.queue(text, card) : undefined,
        monitorSendTest: monitorRobot
          ? (text, card) => sendFeishu(
              monitorRobot.secret,
              buildDirectAlertPayload(text, card, Date.now(), { redact: redactDiagnostic }),
              { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) },
            ).then(() => undefined)
          : undefined,
      })
    : undefined;
  apyxRef = apyx;
  // Cap Pendle YT-stcUSD 独立监控（docs/cap-yt.md）：复用资产 EVM 钱包地址与交易所 CAP 空单持仓。
  const capYt = capYtOptions
    ? openCapYt(dir, {
        ...(asset ? {
          readEvmWallets: () => asset.evmWalletAddresses(),
          readAssetPositions: () => asset.positions({ wait: false }),
        } : {}),
        perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
        ...capYtOptions,
      }, {
        log: line => process.stderr.write(`${line}\n`),
        monitorRobotName: monitorRobot?.name ?? null,
        monitorNotify: monitorRobot ? (text, card) => monitorRobot.queue(text, card, capYtCategory(text, card)) : undefined,
        monitorSendTest: monitorRobot
          ? (text, card) => sendFeishu(
              monitorRobot.secret,
              buildDirectAlertPayload(text, card, Date.now(), { redact: redactDiagnostic }),
              { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) },
            ).then(() => undefined)
          : undefined,
      })
    : undefined;
  capYtRef = capYt;
  // 币种阶段与见顶见底研判（docs/token-regime.md）：复用 11 所永续实时行情与飞书监控机器人。
  const tokenRegime = tokenRegimeOptions
    ? openTokenRegime(dir, {
        perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
        ...tokenRegimeOptions,
      }, {
        log: line => process.stderr.write(`${line}\n`),
        monitorRobotName: monitorRobot?.name ?? null,
        monitorNotify: monitorRobot ? (text, card) => monitorRobot.queue(text, card, tokenRegimeCategory(text, card)) : undefined,
        monitorSendTest: monitorRobot
          ? (text, card) => sendFeishu(
              monitorRobot.secret,
              buildDirectAlertPayload(text, card, Date.now(), { redact: redactDiagnostic }),
              { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) },
            ).then(() => undefined)
          : undefined,
      })
    : undefined;
  tokenRegimeRef = tokenRegime;
  // 跨所资金费套利监控（docs/funding-arb.md）：零开销复用 11 所永续实时行情、Var 目录与飞书监控机器人。
  const fundingArb = fundingArbOptions
    ? openFundingArb(dir, {
        perpetual: () => monitor?.perpetual ?? null,
        heldContracts: asset?.cachedFundingContracts,
        varDirectory: () => varDirectory?.allDetails() ?? null,
        readVarScreener: varScreenerReader,
        ...fundingArbOptions,
      }, {
        log: line => process.stderr.write(`${line}\n`),
        monitorRobotName: monitorRobot?.name ?? null,
        monitorNotify: monitorRobot ? (text, card) => monitorRobot.queue(text, card, fundingArbCategory(text)) : undefined,
        monitorSendTest: monitorRobot
          ? (text, card) => sendFeishu(
              monitorRobot.secret,
              buildDirectAlertPayload(text, card, Date.now(), { redact: redactDiagnostic }),
              { ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) },
            ).then(() => undefined)
          : undefined,
      })
    : undefined;
  fundingArbRef = fundingArb;
  // CEX 接针（Gate + Bitget -> Binance，docs/cex-wick.md）：常驻管理器，支持可选 config.json 与页面直接录入。
  const oilBinanceCredentials = oilBinanceBinding ? secrets.exchanges?.get('binance') : undefined;
  cexWick = openCexWick({
    ...(config.cexWick ? { config: config.cexWick } : {}),
    ...(secrets.cexWickGate ? { managedGateCredentials: secrets.cexWickGate } : {}),
    ...(secrets.cexWickBitget ? { managedBitgetCredentials: secrets.cexWickBitget } : {}),
    ...(secrets.cexWickBinance ? { managedBinanceCredentials: secrets.cexWickBinance } : {}),
    ...(oilBinanceBinding && oilBinanceCredentials ? { oilBinanceBinding, oilBinanceCredentials } : {}),
    platformBitgetCredentials: () => bitgetAccount.credentials(),
    bitgetSignedGet,
    bitgetMarket,
    otherBinanceApiKeys: () => (oilBinanceCredentials ? [oilBinanceCredentials.apiKey] : []),
    otherGateIdentities: () => gateAccount.activeIdentities(),
    peerBusySymbols: () => {
      const busy = new Set<string>(apyx ? apyx.busySymbols() : []);
      if (exdivArb?.usesOilBinance()) {
        for (const s of exdivArb.busySymbols()) busy.add(s);
      }
      return busy;
    },
    executorDb: store.db,
  }, dir, {
    ...(oilFetch ?? fetchImpl ? { fetchImpl: oilFetch ?? fetchImpl } : {}),
    ...cexWickOptions,
  }, {
    log: line => process.stderr.write(`${line}\n`),
    notify: (category, text) => notifier.notify(text, category),
  });
  // 除息套利（路径 A/B/C，docs/exdiv-arb.md）：命令行入口默认开启，默认复用 oil Binance 并遵守双向 L205 隔离。
  const exdivFetch = exdivArbOptions?.fetchImpl ?? fetchImpl;
  exdivArb = exdivArbOptions ? openExDivArb({
    dataDir: dir,
    ...(oilBinanceBinding && oilBinanceCredentials ? { oilBinanceBinding, oilBinanceCredentials } : {}),
    ...(exdivFetch ? { fetchImpl: exdivFetch } : {}),
    otherWallets: () => [
      ...asterWallets,
      ...asterAccount.walletAddresses(),
      ...hyperliquidAccount.addresses(),
      ...hlXyzAccount.addresses(),
      ...(mev.operatorAddress() ? [mev.operatorAddress()!] : []),
      ...(apyxRef?.walletAddresses() ?? []),
    ],
    externalOilConflicts: symbols => {
      const conflicts: string[] = [];
      if (oilBinanceKey) {
        const local = readLocalVenueL205(store.db, oilBinanceKey, 'binance');
        for (const sym of symbols) {
          const reason = local.get(sym);
          if (reason) conflicts.push(`${sym} 正在被执行器/原生跨所占用（${reason}）`);
        }
      }
      if (cexWick?.usesOilBinance()) {
        if (cexWick.isStartingOrUnverified()) {
          conflicts.push('CEX 接针正在初始化或状态未核实');
        } else {
          const wickBusy = cexWick.busySymbols().binance;
          for (const sym of symbols) {
            if (wickBusy.has(sym)) conflicts.push(`${sym} 正在被 CEX 接针占用`);
          }
        }
      }
      if (apyxRef) {
        const apyxBusy = apyxRef.busySymbols();
        for (const sym of symbols) {
          if (apyxBusy.has(sym)) conflicts.push(`${sym} 正在被 Apyx 脱锚执行占用`);
        }
      }
      return conflicts;
    },
    log: line => process.stderr.write(`${line}\n`),
    notify: (category, text) => notifier.notify(text, category),
    ...exdivArbOptions,
  }) : undefined;
  const nativeDetails = createNativeSpreadDetails({
    ...(oilFetch ?? monitorFetch ? { fetchImpl: oilFetch ?? monitorFetch } : {}),
    variationalFetch: varFetch,
    variationalSession,
    hyperliquidMarket,
    venueMarkets,
    connectors: [...(oil?.connectors ?? []), ...(okxConnector ? [okxConnector] : []), varConnector, hlConnector, asterConnector, bitgetConnector, gateConnector, lighterConnector, rhLighterConnector, hlXyzConnector],
    accounts: () => (store.db.prepare('SELECT venue, environment, account_id, account_mode, credential_version FROM accounts WHERE environment = ?').all('mainnet') as unknown as {
      venue: Venue; environment: AccountBinding['environment']; account_id: string; account_mode: AccountBinding['accountMode']; credential_version: number;
    }[]).map(row => ({
      venue: row.venue,
      environment: row.environment,
      accountId: row.account_id,
      accountMode: row.account_mode,
      credentialVersion: row.credential_version,
    })),
    perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
    varScreenerDetail: base => varDirectory?.listingDetail(base) ?? null,
  });
  const nativeFunding = createNativeSpreadFunding({
    ...(oilFetch ?? monitorFetch ? { fetchImpl: oilFetch ?? monitorFetch } : {}),
    variationalFetch: varFetch,
    hyperliquidMarket,
    venueMarkets,
    perpetualQuotes: () => monitor?.perpetual?.liveQuotes() ?? [],
    varScreenerDetail: base => varDirectory?.listingDetail(base) ?? null,
  });
  const moduleLog = (line: string) => { process.stderr.write(`${line}\n`); };
  const moduleNotifier = { notify: notifier.notify, notifyOnce: notifier.notifyOnce };
  const assetSession = asset?.variationalSession;
  const hostView = async () => ({ ...await host.read(), connections: health.connections(watch?.status() ?? null) });
  const statusView = () => ({ dependencies: health.view(), budget: client.requestBudget.state(), feishu: notifier.status(), summary: summary.status(),
    ...(watch ? { watch: watch.status() } : {}), ...(modules && importDir ? { modules } : {}),
    ...(config.monitor ? { monitor: { available: monitor !== null, error: monitorError, ...(monitor ? monitorStatus(monitor) : { anthropic: null, oil: null, goldoil: null, hynix: null, perpetual: null }) } } : {}) });
  const oilViewSet = oil ? oilViews(oil, executor, oilRules, oilPnl) : undefined;
  const hynixViewSet = oil ? hynixViews(oil, executor, hynixBalance!, { readPeers: readHynixPeers }) : undefined;
  const goldoilViewSet = oil ? goldoilViews(oil, executor) : undefined;
  const dailyReportStore = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE), { log: moduleLog });
  let runtimeStatusReader: () => Record<string, unknown> = statusView;
  let crossEx: ReturnType<typeof openCrossEx> | undefined;
  const cockpit = openCockpit({
    dir,
    log: moduleLog,
    alert: { notify: text => notifier.notify(text, 'service-fault', { bypassPolicy: true }), flush: () => notifier.flush() },
    asset: asset ? { ledger: () => asset.ledger(), dailyChanges: () => asset.dailyChanges(), cachedPositions: () => asset.cachedPositions!() } : null,
    executor,
    ...(oilViewSet ? { oilState: () => oilViewSet.state() } : {}),
    oilRules: oilRules ?? null,
    ...(hynixViewSet ? { hynixState: () => hynixViewSet.state() } : {}),
    ...(goldoilViewSet ? { goldoilState: () => goldoilViewSet.state() } : {}),
    cexWick: { state: () => cexWick.views.state(), emergencyCancel: (body, sid) => cexWick.views.emergencyCancel(body, sid) },
    apyx: apyx ? { view: () => apyx.views.view({ touch: false }), exec: apyx.views.exec, execError: () => apyx.views.execError ?? null, flashLoop: apyx.views.flashLoop, flashLoopError: () => apyx.views.flashLoopError ?? null } : null,
    crossEx: () => crossEx,
    exdivArb: exdivArb ? { degradedReason: () => exdivArb.degradedReason, engine: exdivArb.engine } : null,
    options: options ? { running: () => Boolean(options.running()), views: options.views } : null,
    mev: { state: () => mev.views.state(), stop: (body, sid) => mev.views.stop(body, sid) },
    fundingbookState: () => fundingbook.views.state(),
    dexForward: dex?.forward ?? null,
    ...(monitor ? { monitorStatus: () => monitorStatus(monitor!) } : {}),
    ...(capYt ? { capYtView: () => capYt.views.view({ touch: false }) } : {}),
    ...(fundingArb ? { fundingArbState: () => fundingArb.views.state({ pageSize: 20 }, { touch: false }) } : {}),
    ...(tokenRegime ? { tokenRegimeState: () => tokenRegime.views.state({ touch: false }) } : {}),
    alerts: { unacked: limit => alertPolicy.listUnacked({ limit }), policyView: () => alertPolicy.view() },
  });
  const dailyReport = createDailyReportService({
    store: dailyReportStore,
    dir,
    runner: gatedDailyReportRunner,
    ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
    notifyFault: text => notifier.notify(text, 'service-fault'),
    log: moduleLog,
    collectors: buildDailyReportCollectors({
      asset: asset ? {
        state: () => asset.state(),
        ledger: () => asset.ledger(),
        dailyChanges: () => asset.dailyChanges(),
        positions: opts => asset.positions(opts),
      } : null,
      host: hostView,
      status: () => runtimeStatusReader(),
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
        running: () => Boolean(options!.running()),
        state: () => options!.views.state(),
        performance: () => options!.views.performance(),
        ai: () => options!.views.ai(),
      } : null,
      optionsIv: optionsIv ? { view: (currency, window) => optionsIv.views.view(currency, window) } : null,
      cexWick: {
        state: () => cexWick.views.state(),
        telemetry: () => cexWick.views.telemetry(24),
      },
      crossEx: { state: () => crossEx?.readonlyState() ?? null },
      exdivArb: exdivArb ? {
        state: () => exdivArb!.engine?.stateView({ readonly: true }) ?? null,
        degradedReason: () => exdivArb!.degradedReason,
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
        ...(monitor.perpetual ? {
          perpetualSummary: () => monitor!.perpetual!.summary(),
        } : {}),
        ...(monitor.chainArbBackground ? { chainArbBackground: () => monitor!.chainArbBackground!.view() } : {}),
      } : null,
      varScreener: varScreenerReader ?? null,
      newsFlash: newsFlashReader ?? null,
    }),
  });
  let boundModules: ReturnType<typeof assembleExecutorModules>;
  try {
    const { monitor: monitorModule, fundingRanking } = monitorModules(
      monitor, marketClient ? signal => readFundingRankingSnapshot(marketClient, signal) : undefined,
    );
    const when = (active: unknown) => active ? 'required' : 'absent';
    if (config.crossExKoru !== false) crossEx = openCrossEx({ dir, assertWriter: executor.assertWriter });
    crossExRef = crossEx;
    const crossExLifecycle = when(crossEx);
    const newsLifecycle = when(config.news !== false && newsOptions);
    const varScreenerLifecycle = when(config.varScreener !== false && varScreenerOptions);
    const apyxLifecycle = when(apyx);
    const capYtLifecycle = when(capYt);
    const tokenRegimeLifecycle = when(tokenRegime);
    const fundingArbLifecycle = when(fundingArb);
    const exdivArbLifecycle = when(exdivArb);
    const moduleManifest = {
      oil: declareExecutorModule('executor',
        { http: 'oil', configKey: 'oil', switchKey: 'oil', shell: 'oil', run: when(config.oil), busy: when(config.oil) },
        oilModule(oil && {
          markets: { market: oil.market, hynix: oil.hynix, goldoil: oil.goldoil },
          views: oilViewSet!,
          busy: () => oilSwitchBlockers(
            executor,
            store.db,
            oilRules,
            () => [
              ...cexWick.oilSwitchBlockers(),
              ...(apyx ? apyx.busy() : []),
              ...(exdivArb ? exdivArb.oilSwitchBlockers() : []),
            ],
          ),
          rules: oilRules && { tick: oilRules.tick, notices: oilRules.notices, noticeSent: oilRules.noticeSent },
          pnl: oilPnl && { sample: oilPnl.sample, syncLedgers: oilPnl.syncLedgers },
          hynixCheck, log: moduleLog,
          notifyRuleBlocked: (key, text) => notifier.notifyOnce(key, text, 'rules-blocked'),
        }),
      ),
      hynix: declareExecutorModule('executor', { http: 'hynix' }, hynixModule(hynixViewSet)),
      goldoil: declareExecutorModule('executor', { http: 'goldoil' }, goldoilModule(goldoilViewSet)),
      native: declareExecutorModule('executor',
        { http: 'nativeSpread', shell: 'nativeSpread', run: 'required' },
        nativeSpreadModule(verifyNativeSpreadExecution(nativeSpreadExecution(executor)), {
          variational: {
            tradingView: variationalSession.tradingView, update: variationalSession.update,
            refreshNow: variationalSession.refreshNow, remove: variationalSession.remove,
          },
          hyperliquid: { view: hyperliquidAccount.view, update: hyperliquidAccount.update, remove: hyperliquidAccount.remove },
          venueAccounts: {
            okx: okxAccountHandler,
            aster: { view: asterAccount.view, update: asterAccount.update, remove: asterAccount.remove },
            bitget: { view: bitgetAccount.view, update: bitgetAccount.update, remove: bitgetAccount.remove },
            gate: { view: gateAccount.view, update: gateAccount.update, remove: gateAccount.remove },
            lighter: { view: lighterAccount.view, update: lighterAccount.update, remove: lighterAccount.remove },
            'rh-lighter': { view: rhLighterAccount.view, update: rhLighterAccount.update, remove: rhLighterAccount.remove },
            'hl-xyz': { view: hlXyzAccount.view, update: hlXyzAccount.update, remove: hlXyzAccount.remove },
          },
          cexAccounts: cexAccountsView,
          nativeBases: () => varDirectory?.nativeBases(), details: nativeDetails, funding: nativeFunding,
          markSessionDisconnected: async () => asset?.markSharedVariationalDisconnected?.(),
        }),
      ),
      variationalSession: declareExecutorModule('executor', { run: 'required', beginStop: 'required' },
        variationalSessionModule({ loop: variationalSession.loop, stop: () => { variationalSession.stop(); hyperliquidAccount.stop(); okxAccount?.stop(); asterAccount.stop(); bitgetAccount.stop(); gateAccount.stop(); lighterAccount.stop(); rhLighterAccount.stop(); hlXyzAccount.stop(); } }, moduleLog)),
      monitor: declareExecutorModule('executor', {
        http: { key: 'monitor', fallbackOnly: true }, configKey: 'monitor', switchKey: 'monitor', shell: 'monitor',
        run: when(monitor), beginStop: when(monitor),
      }, monitorModule),
      fundingRanking: declareExecutorModule('executor', monitor?.perpetual ? { http: 'fundingRanking' } : {}, fundingRanking),
      asset: declareExecutorModule('executor',
        { http: 'asset', configKey: 'asset', switchKey: 'asset', shell: 'asset' },
        assetModule(asset && {
          state: asset.state, ledger: asset.ledger, history: asset.history, dailyChanges: asset.dailyChanges,
          withdrawals: asset.withdrawals, cashFlows: asset.cashFlows, period: asset.period, positions: asset.positions, fills: asset.fills,
          editAsset: asset.editAsset, editFx: asset.editFx, saveWithdrawal: asset.saveWithdrawal, deleteWithdrawal: asset.deleteWithdrawal,
          saveCashFlow: asset.saveCashFlow, importSource: asset.importSource, sync: asset.sync, connect: asset.connect,
          disconnect: asset.disconnect, saveAsterAccount: asset.saveAsterAccount, deleteAsterAccount: asset.deleteAsterAccount,
          saveEvmKey: asset.saveEvmKey, deleteEvmKey: asset.deleteEvmKey, addEvmWallet: asset.addEvmWallet,
          editEvmWallet: asset.editEvmWallet, deleteEvmWallet: asset.deleteEvmWallet, refreshEvmWallets: asset.refreshEvmWallets,
          variationalSession: assetSession && {
            view: assetSession.view, update: assetSession.update, refreshNow: assetSession.refreshNow, remove: assetSession.remove,
          },
        }),
      ),
      options: declareExecutorModule('executor', {
        http: OPTIONS_HTTP_CONTRACT, configKey: 'options', switchKey: 'options', shell: 'options',
        run: when(config.options), beginStop: when(config.options), busy: when(config.options),
      }, optionsModule(options && {
        views: options.views, loop: options.loop, abort: options.abort, busy: () => optionsSwitchBlockers(options),
      }, moduleNotifier)),
      optionsIv: declareExecutorModule('executor', {
        http: OPTIONS_IV_HTTP_CONTRACT, shell: 'optionsIv',
        run: when(optionsIv), beginStop: when(optionsIv),
      }, optionsIvModule(optionsIv && {
        views: optionsIv.views, loop: optionsIv.loop, abort: optionsIv.abort,
      })),
      news: declareExecutorModule('executor', {
        http: 'news', configKey: 'news', switchKey: 'news', shell: 'news',
        run: newsLifecycle, beginStop: newsLifecycle,
      }, observers.news),
      varScreener: declareExecutorModule('executor', {
        http: 'varScreener', configKey: 'varScreener', switchKey: 'varScreener', shell: 'varScreener',
        run: varScreenerLifecycle, beginStop: varScreenerLifecycle,
      }, observers.varScreener),
      dex: declareExecutorModule('executor', { http: 'varlighter', configKey: 'varLighter', shell: 'varlighter', run: when(effectiveDexSocketPath) },
        dexModule(dex && { forward: dex.forward, tick: dex.tick, close: dex.close })),
      mev: declareExecutorModule('executor', { http: 'mev', configKey: 'mev', shell: 'mev', run: 'required', beginStop: 'required' },
        mevModule({ views: mev.views, loop: mev.loop, shutdown: mev.shutdown })),
      fundingbook: declareExecutorModule('executor', { http: 'fundingbook', shell: 'fundingbook', run: 'required', beginStop: 'required' },
        fundingBookModule({ views: fundingbook.views, loop: fundingbook.loop, shutdown: fundingbook.shutdown }, asset ? { positions: options => asset.positions(options) } : {})),
      apyx: declareExecutorModule('executor', { http: 'apyx', shell: 'apyx', run: apyxLifecycle, beginStop: apyxLifecycle },
        apyxModule(apyx && { views: apyx.views, loop: apyx.loop, shutdown: apyx.shutdown })),
      capYt: declareExecutorModule('executor', { http: 'capYt', shell: 'capYt', run: capYtLifecycle, beginStop: capYtLifecycle },
        capYtModule(capYt && { views: capYt.views, loop: capYt.loop, shutdown: capYt.shutdown })),
      tokenRegime: declareExecutorModule('executor', { http: 'tokenRegime', shell: 'tokenRegime', run: tokenRegimeLifecycle, beginStop: tokenRegimeLifecycle },
        tokenRegimeModule(tokenRegime && { views: tokenRegime.views, loop: tokenRegime.loop, shutdown: tokenRegime.shutdown })),
      fundingArb: declareExecutorModule('executor', { http: 'fundingArb', shell: 'fundingArb', run: fundingArbLifecycle, beginStop: fundingArbLifecycle },
        fundingArbModule(fundingArb && { views: fundingArb.views, loop: fundingArb.loop, shutdown: fundingArb.shutdown })),
      crossExKoru: declareExecutorModule('executor', {
        http: 'crossExKoru', configKey: 'crossExKoru', switchKey: 'crossExKoru', shell: 'crossExKoru',
        run: crossExLifecycle, beginStop: crossExLifecycle, busy: crossExLifecycle,
      }, crossExModule(crossEx)),
      cexWick: declareExecutorModule('executor', {
        http: 'cexWick', configKey: 'cexWick', shell: 'cexWick', run: 'required', beginStop: 'required',
      }, cexWickModule(cexWick)),
      exdivArb: declareExecutorModule('executor', {
        http: 'exdivArb', shell: 'exdivArb', run: exdivArbLifecycle, beginStop: exdivArbLifecycle,
      }, exdivArbModule(exdivArb)),
      dailyReport: declareExecutorModule('executor', {
        http: 'dailyReport', run: 'required', beginStop: 'required',
      }, dailyReportModule(dailyReport, moduleLog)),
      cockpit: declareExecutorModule('executor', { http: 'cockpit' }, cockpit.module),
    } satisfies ServiceModuleManifest;
    boundModules = assembleExecutorModules(moduleManifest, SERVICE_MODULE_KEYS);
  }
  catch (error) {
    for (const close of [() => cockpit.close(), () => security.close(), () => crossEx?.close(), () => dailyReport.close(), () => obs.close(), () => dependencyHistory?.close(), () => optionsIv?.close(), () => mev.shutdown(), () => fundingbook.close(), () => apyx?.drain(), () => capYt?.close(), () => tokenRegime?.close(), () => fundingArb?.close(), () => cexWick?.drain(), () => exdivArb?.drain(), closeBeforeRuntime]) {
      try { await close(); }
      catch (cause) { moduleLog(`执行模块装配失败后清理出错：${cause instanceof Error ? cause.message : String(cause)}`); }
    }
    throw error;
  }
  return runExecutor({
    executor, store, dir, port, socketPath, executionBuild, configBuild, app, sessions, readTokens, security: security.bridge,
    moduleHttp: boundModules.http,
    onStatusSource: read => { runtimeStatusReader = read; },
    tradeRequests: {
      ...independentTradeRequestReaders({ crossEx, cexWick: cexWick.views, apyx: apyx?.views.exec, apyxFlashLoop: apyx?.views.flashLoop, options: options?.views, mev: mev.views, exdivArb: exdivArb?.engine }),
      dex: dexTradeRequestReader(dex?.forward),
      'oil-rules': oilRules?.tradeRequests,
    },
    shell: boundModules.shell,
    ...(config.host ? { listen: { address: config.host, urlHost: urlHost(config.host) } } : {}), ...(password ? { password } : {}), passes: oil || executor.nativeConfigured() ? ['jobs'] : [], drainMs: DRAIN_MS,
    views: {
      host: hostView,
      status: statusView,
      crowdsec: readCrowdSec,
      xyzLab: createXyzLabReader(),
      summary: { setInterval: (minutes: number) => summary.setInterval(minutes), sendNow: () => summary.sendNow() },
      feishuAlerts: {
        view: () => alertSettings.view(),
        save: (body: unknown) => alertSettings.save(body),
        console: () => {
          const unacked = alertPolicy.listUnacked({ limit: 50 });
          return {
            policy: alertPolicy.view(),
            unacked: unacked.items,
            unackedCounts: unacked.counts,
            recentHistory: alertPolicy.listRecentHistory(30),
            fallback: alertFallback.view(),
          };
        },
        policyView: () => alertPolicy.view(),
        savePolicy: (body: unknown) => alertPolicy.save(body),
        unacked: query => alertPolicy.listUnacked(query),
        ack: (body: unknown, sid: string) => alertPolicy.ack(body, sid),
        fallbackView: () => alertFallback.view(),
        saveFallback: (body: unknown) => alertFallback.save(body),
        testFallback: (body: unknown, signal: AbortSignal) => alertFallback.test(body, signal),
        removeFallback: (body: unknown) => alertFallback.remove(body),
      },
      ...(logs ? { logs: (filter: 'all' | 'problems', before: number | null, limit: number) => logs.page({ filter, before, limit }) } : {}),
      ...(obs.logsQuery ? { logsQuery: obs.logsQuery } : {}),
      metricsHistory: obs.metricsHistory,
      dependencyHistory: query => dependencyHistory ? dependencyHistory.query(query) : unavailableHistory(dependencyHistoryError ?? '未打开', Date.now()),
      rollbackPreview: createRollbackPreviewView({ configPath, dataDir: dir, nativeConfigured: () => executor.nativeConfigured(), hyperliquidRegistered: () => hyperliquidRow() !== undefined,
        okxPageRegistered: () => !okxManagedByOil && venueRow('okx') !== undefined,
        asterRegistered: () => venueRow('aster') !== undefined, bitgetRegistered: () => venueRow('bitget') !== undefined,
        gateRegistered: () => venueRow('gate') !== undefined, lighterRegistered: () => venueRow('lighter') !== undefined,
        rhLighterRegistered: () => venueRow('rh-lighter') !== undefined, hlXyzRegistered: () => venueRow('hl-xyz') !== undefined,
        // The DEX service's private live-keys.json is intentionally not read here; that check reports unknown.
        ...(dex ? { scalpView: async (signal?: AbortSignal) => {
          const answer = await dex.forward.page({ method: 'GET', path: 'scalp', query: [], noFetch: true }, signal);
          return answer.status === 200 ? answer.body : null;
        } } : {}) }),
      ...(updates ? { update: updates } : {}),
    },
    ...(importDir ? { imports: { submit: (body: unknown) => { guardModuleSwitch(body, modules ?? [], boundModules.probes); return submitImportRequest(importDir, body); }, latest: () => readImportResult(importDir),
      ...(socketPath !== undefined ? { legacyUpdate: () => legacyUpdateJob(importDir) } : {}) } } : {}),
    startedMessage: `交易服务已启动${oilText ? `（${oilText.slice(1)}）` : ''}`,
    background: context => [
      (async () => {
        while (!context.stopped()) {
          try { readTokens.dueReminders(text => notifier.notify(text, 'read-token')); }
          catch (error) { process.stderr.write(`只读接口令牌到期提醒失败：${error instanceof Error ? error.message : String(error)}\n`); }
          try { security.keyRotation.dueReminders(text => notifier.notify(text, 'key-rotation')); }
          catch (error) { process.stderr.write(`密钥轮换提醒失败：${error instanceof Error ? error.message : String(error)}\n`); }
          try { notifier.poll(); }
          catch (error) { process.stderr.write(`告警巡检失败：${error instanceof Error ? error.message : String(error)}\n`); }
          try { await notifier.flush(); }
          catch (error) { process.stderr.write(`告警队列发送失败：${error instanceof Error ? error.message : String(error)}\n`); }
          try { await monitorOutbox?.flush(); }
          catch (error) { process.stderr.write(`行情告警发送失败：${error instanceof Error ? error.message : String(error)}\n`); }
          await context.pause(NOTIFY_MS);
        }
      })(),
      ...(updates ? [(async () => {
        while (!context.stopped()) {
          try { await updates.tick(); }
          catch (error) { process.stderr.write(`检查新版本出错：${error instanceof Error ? error.message : String(error)}\n`); }
          await context.pause(UPDATE_TICK_MS);
        }
      })()] : []),
      (async () => {
        while (!context.stopped()) {
          try { await health.tick(); }
          catch (error) { process.stderr.write(`依赖健康检查出错：${error instanceof Error ? error.message : String(error)}\n`); }
          await context.pause(HEALTH_TICK_MS);
        }
      })(),
      (async () => {
        while (!context.stopped()) {
          try { await summary.tick(); }
          catch (error) { process.stderr.write(`定时运行摘要出错：${error instanceof Error ? error.message : String(error)}\n`); }
          await context.pause(SUMMARY_TICK_MS);
        }
      })(),
      ...obs.background(context),
      ...boundModules.run(context),
      ...(config.watch && secrets.watch ? [watchLoop(watch = createWatch({ config: config.watch, secret: secrets.watch, problem: context.notReady, ...(watchOptions?.fetchImpl ? { fetchImpl: watchOptions.fetchImpl } : {}), log: line => process.stderr.write(`${line}\n`) }), context, watchOptions)] : []),
    ],
    onStopping: (reason, detail) => {
      const text = reason === 'signal' ? '【服务停止】收到停止信号，正常退出' : `【服务异常停止】${detail || reason}。请查看服务日志和运行状态`;
      try { notifier.poll(); } catch { /* A failed event read must not suppress the stop alert. */ }
      if (reason === 'signal') {
        const isUpdateRestart = detectInstallRestartSignal(updates);
        const { sendStopAlert } = alertPolicy.recordGracefulStop({ isUpdateRestart });
        if (sendStopAlert) {
          try { notifier.notify(text, 'service-lifecycle', { bypassPolicy: true, internalNotice: true }); } catch { /* best effort */ }
        } else {
          process.stderr.write(`告警：${text}（重启合并窗口已抑制独立停服推送）\n`);
        }
      } else {
        try { notifier.notify(text, 'service-fault', { bypassPolicy: true }); } catch { /* best effort */ }
      }
      // A beat or a version check in flight must not hold the stop for its timeout.
      watch?.abort();
      updates?.abort();
      boundModules.beginStop();
    },
    onStopped: async lateLeaseLoss => {
      // Events from the drain (an order left unknown, say) go out now rather than at the next start.
      try { notifier.poll(); } catch { /* best effort */ }
      if (lateLeaseLoss) {
        try { notifier.notify(`【停止期间写入租约失效】${lateLeaseLoss}`, 'service-fault', { bypassPolicy: true }); } catch { /* best effort */ }
      }
      // 先并发排空 Apyx 与除息套利在途委托，避免双模块停机串行耗时逼近 TimeoutStopSec=30，
      // 确保停机撤单/故障告警赶在 notifier.flush() 前发出且数据库仍打开；全部停机清理步骤独立异常隔离。
      await runIsolatedShutdownSteps([
        {
          label: 'apyx.drain + exdivArb.drain',
          run: async () => {
            const drains: ReadonlyArray<{ label: string; run: () => unknown }> = [
              { label: 'apyx.drain', run: () => apyx?.drain() },
              { label: 'exdivArb.drain', run: () => exdivArb?.drain() },
            ];
            const settled = await Promise.allSettled(drains.map(d => Promise.resolve().then(() => d.run())));
            for (let i = 0; i < settled.length; i++) {
              const res = settled[i]!;
              if (res.status === 'rejected') {
                const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
                process.stderr.write(`停机清理 ${drains[i]!.label} 失败：${msg}\n`);
              }
            }
          },
        },
        { label: 'crossEx.close', run: () => crossEx?.close() },
        { label: 'capYt.close', run: () => capYt?.close() },
        { label: 'tokenRegime.close', run: () => tokenRegime?.close() },
        { label: 'fundingArb.close', run: () => fundingArb?.close() },
        { label: 'dailyReport.close', run: () => dailyReport.close() },
        { label: 'cockpit.close', run: () => cockpit.close() },
        {
          label: 'notifier.flush',
          run: () => Promise.race([
            Promise.allSettled([notifier.flush(), monitorOutbox?.flush()]),
            new Promise(resolve => setTimeout(resolve, FINAL_FLUSH_MS).unref()),
          ]),
        },
        ...(monitor ? [{ label: 'settleMonitor', run: () => settleMonitor(monitor) }] : []),
        { label: 'readTokens.flush', run: () => readTokens.flush() },
        { label: 'security.close', run: () => security.close() },
        { label: 'notifier.close', run: () => notifier.close() },
        { label: 'alertFallback.close', run: () => alertFallback.close() },
        { label: 'alertPolicy.close', run: () => alertPolicy.close() },
        { label: 'alertSettings.close', run: () => alertSettings.close() },
        { label: 'monitorOutbox.close', run: () => monitorOutbox?.close() },
        { label: 'summary.close', run: () => summary.close() },
        { label: 'obs.close', run: () => obs.close() },
        { label: 'dependencyHistory.close', run: () => dependencyHistory?.close() },
        { label: 'closeMonitorStore', run: () => closeMonitorStore() },
        { label: 'asset.close', run: () => asset?.close() },
        { label: 'oilRules.close', run: () => oilRules?.close() },
        { label: 'oilPnl.close', run: () => oilPnl?.close() },
        { label: 'hynixBalance.close', run: () => hynixBalance?.close() },
        { label: 'optionsIv.close', run: () => optionsIv?.close() },
        { label: 'cexWick.drain', run: () => cexWick?.drain() },
        { label: 'stopOptions', run: () => stopOptions() },
        { label: 'releaseOil', run: () => releaseOil() },
        { label: 'closeLogs', run: () => closeLogs() },
      ]);
    },
  });
}

/** 只读探测是否处于单进程在线更新或分进程 install.sh 切版重启中（不写盘、异常时保守返回 false）。 */
function detectInstallRestartSignal(updates: { status(): { pending: { stale?: boolean } | null; job: { phase?: string } | null } } | undefined): boolean {
  try {
    const updateState = updates?.status();
    const phase = updateState?.job?.phase;
    if ((updateState?.pending && !updateState.pending.stale) || (phase && !['done', 'failed'].includes(phase))) {
      return true;
    }
  } catch { /* best effort */ }
  try {
    const runningRoot = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '../..'));
    const parent = dirname(runningRoot);
    if (basename(parent) === 'releases') {
      const appDir = dirname(parent);
      if (existsSync(join(appDir, '.restarting-executor'))) return true;
      for (const linkName of ['executor', 'current']) {
        const linkPath = join(appDir, linkName);
        if (existsSync(linkPath) && realpathSync(linkPath) !== runningRoot) return true;
      }
    }
  } catch { /* best effort */ }
  return false;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { config: { type: 'string' }, 'data-dir': { type: 'string' }, 'import-dir': { type: 'string' }, socket: { type: 'string' }, 'market-socket': { type: 'string' }, 'dex-socket': { type: 'string' }, 'check-config': { type: 'boolean' }, 'hash-password': { type: 'boolean' } } });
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
  // Next to the config, written by install.sh --set-password; no file means no password.
  const password = loadPasswordHash(join(dirname(values.config), PASSWORD_FILE), files?.read);
  const configBuild = files?.digest();
  if (configBuild !== undefined && configFingerprint(values.config) !== configBuild) throw new Error('读取期间服务配置、密钥或登录密码发生变化，请重新启动');
  // Part of the check: a release whose page is missing or would break under the CSP is refused before it switches in.
  if (values['check-config']) {
    const app = (await import('../web-assets.ts')).loadWebApp();
    // Read and validated offline (keys must derive their signers); nothing is sent anywhere.
    // Only noted, not refused: at boot or with Tailscale logged out the address is missing, and 127.0.0.1 still serves.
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
  // The modules switched off stay in the file (and were checked above with their keys); the service starts without them.
  await startService({ config: activeConfig(config), configPath: values.config, modules: moduleStates(config as unknown as Json), ...(config.oil ? { configuredOilAccounts: config.oil.accounts } : {}), secrets, dir, socketPath: values.socket, marketSocketPath, configBuild, app, ...(importDir ? { importDir } : {}), ...(password ? { password } : {}), news: {}, varScreener: {}, optionsIv: {}, apyx: {}, capYt: {}, tokenRegime: {}, fundingArb: {}, exdivArb: {}, ...(dexSocketPath === undefined || resolveDexRuntimeMode(config) !== 'on' ? {} : { dexSocketPath }) });
}

if (import.meta.main) main().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
