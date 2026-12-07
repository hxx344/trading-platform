import { createMarketClient, type MarketClient } from '../market/ipc.ts';
import { readFundingRankingSnapshot } from '../market/funding-ranking-client.ts';
// The ASTER service entry: margin-balance transfers and ADL emergency handling of the configured pairs on mainnet.
// It owns a dedicated data directory, listens on loopback (and on the one address config.host names) and takes no pair over by itself: a configured pair is
// registered switched off, and only switching it on in the page (after the takeover checks) hands its accounts to this
// service. Pairs dropped from the config are switched off at start.
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { openStore } from '../store.ts';
import { createExecutor, type Executor } from '../executor.ts';
import type { PairRecord } from '../transfer.ts';
import { DATABASE_FILES, assertDedicatedDataDir, claimDataDirEnvironment } from '../data-dir.ts';
import { openSessionStore, sessionEpoch } from '../sessions.ts';
import { holdAccountLocks } from '../live/setup.ts';
import { AsterClient, RequestBudget, type AsterCredentials } from '../aster/client.ts';
import { AsterTransferConnector } from '../aster/transfer.ts';
import { AsterTradingConnector } from '../aster/trading.ts';
import { createAsterDepthStream } from '../aster/depth-stream.ts';
import { createAsterUnwind } from '../aster/unwind.ts';
import type { WebApp } from '../web-assets.ts';
import { readComponentBuild } from '../component-build.ts';
import { checkSocketOptions, runExecutor } from '../runtime.ts';
import { moduleStates, SWITCH_LABELS, type Json, type ModuleState } from './module-switch.ts';
import { guardModuleSwitch } from './module-guard.ts';
import { declareExecutorModule } from '../executor-module.ts';
import { assembleExecutorModules, SERVICE_MODULE_KEYS, type ServiceModuleManifest } from './executor-modules.ts';
import { prepareObserverModules } from './observer-modules.ts';
import { asterPageState } from './aster-page.ts';
import { asterLedgerExecution, nativeSpreadExecution, verifyAsterLedgerExecution, verifyNativeSpreadExecution } from './executor-capabilities.ts';
import { activeConfig, assertDistinctSigners, checkIntervalBudget, enableBudget, idleWeight, loadServiceConfig, loadServiceSecrets, urlHost, type FeishuSecret, type ServiceConfig, type ServiceSecrets } from './config.ts';
import { configFingerprint, fingerprintReader } from './config-fingerprint.ts';
import { accountKey, ContractError, TRANSFER_CONFIG_KEYS, VENUE_NAMES, parseTransferConfig, type AccountBinding, type TransferConfig, type Venue } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import { createVariationalConnector } from '../live/variational.ts';
import { createHyperliquidConnector } from '../live/hyperliquid.ts';
import { createHyperliquidAccount, verifyHyperliquidAgent, type HyperliquidAccountTarget } from '../live/hyperliquid-account.ts';
import { createHyperliquidMarket } from '../live/hyperliquid-market.ts';
import { createAsterConnector } from '../live/aster.ts';
import { createAsterAccount, verifyAsterAccount } from '../live/aster-account.ts';
import { createAsterMarket } from '../live/aster-market.ts';
import { createBitgetConnector, createBitgetSignedGet } from '../live/bitget.ts';
import { createBitgetAccount, verifyBitgetAccount } from '../live/bitget-account.ts';
import { createBitgetMarket } from '../live/bitget-market.ts';
import { createVariationalSession, type VariationalAccountTarget } from '../monitor/variational-session.ts';
import { createVariationalFetch } from '../monitor/variational-transport.ts';
import type { VariationalFetcher } from '../vendor/variational-market.mjs';
import { createNativeSpreadDetails, type NativeVenueMarket } from '../native-spread/details.ts';
import { createNativeSpreadFunding } from '../native-spread/funding.ts';
import { createNativeRules } from '../native-spread/rules.ts';
import { PASSWORD_FILE, hashPassword, loadPasswordHash, type PasswordHash } from '../login-password.ts';
import { createTakeoverGuard } from './takeover.ts';
import { MONITOR_OUTBOX_FILE, createNotifier, sendFeishu, type EventRow, type Notifier } from './feishu.ts';
import { buildDirectAlertPayload, buildTextAlertPayload, type FeishuCard } from './feishu-card.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { healthCategory, mevCategory, openAlertSettings, optionsCategory, unwindCategory, type AlertGroup } from './feishu-alerts.ts';
import type { AlertHooks, AlertRobot } from '../monitor/alerts.ts';
import { createStreamStatus, runUserStream, type SocketLike } from './stream.ts';
import { balanceWindow, createBalanceSamples, type BalanceSamples } from './balance-samples.ts';
import { submitImportRequest } from './import-channel.ts';
import { readImportResult } from './import-handoff.ts';
import { legacyUpdateJob } from './update-legacy.ts';
import { createRollbackPreviewView } from './rollback-preview.ts';
import type { UpdateFetch } from './update.ts';
import { goldoilViews, hynixBalanceCheck, hynixBusy, hynixViews, oilViews, openHynixBalance, openOilPnl, openOilRules, oilSwitchBlockers, prepareOil, registerOilAccounts, strandedOilJobs, type OilRulesRuntime, type OilRuntime } from './oil.ts';
import { oilSummary } from './oil-config.ts';
import { closeMonitor, monitorStatus, openMonitor, settleMonitor, type MonitorRuntime } from './monitor.ts';
import type { PerpetualMonitor } from '../monitor/perpetual.ts';
import { pushedBooks } from '../dual-leg/pushed-books.ts';
import { monitorSummary } from './monitor-config.ts';
import { assetSummary } from './asset-config.ts';
import { ASSET_DB_FILE } from '../asset/db.ts';
import { assetModule } from '../asset/module.ts';
import { monitorModules } from '../monitor/module.ts';
import { fundingBookModule } from '../fundingbook/module.ts';
import { APYX_HEDGE_SYMBOL } from '../apyx/contracts.ts';
import { apyxModule } from '../apyx/module.ts';
import { mevModule } from '../mev/module.ts';
import { dexModule } from '../dex/executor-module.ts';
import { dexTradeRequestReader } from '../dex/http.ts';
import { independentTradeRequestReaders } from './independent-trade-requests.ts';
import { asterLedgerModule, asterUnwindModule } from '../aster/module.ts';
import { asterWickModule } from '../aster-wick/module.ts';
import { readLocalBinanceL205 } from '../aster-wick/scanner.ts';
import { openAsterWick, type AsterWickManager, type AsterWickOptions } from './aster-wick.ts';
import { asterWickSummary } from './aster-wick-config.ts';
import { oilModule } from '../oil/module.ts';
import { hynixModule } from '../hynix/module.ts';
import { goldoilModule } from '../goldoil/module.ts';
import { nativeSpreadModule, variationalSessionModule } from '../native-spread/module.ts';
import { OPTIONS_HTTP_CONTRACT } from '../options/module-http.ts';
import { optionsModule } from '../options/module.ts';
import { OPTIONS_IV_HTTP_CONTRACT } from '../options/iv-http.ts';
import { optionsIvModule } from '../options/iv-module.ts';
import { crossexModule } from '../crossex/module.ts';
import { ondoModule } from '../ondo/module.ts';
import { createAssetStore, type AssetVariationalSession } from '../asset/store.ts';
import { createOptionsSupervisor, optionsSwitchBlockers, type OptionsSupervisor } from './options.ts';
import { createOptionsIvService, type OptionsIvServiceOptions } from './options-iv.ts';
import { optionsSummary } from './options-config.ts';
import { createCrossexSupervisor, crossexSwitchBlockers, type CrossexOptions, type CrossexSupervisor } from './crossex.ts';
import { crossexSummary } from './crossex-config.ts';
import { createOndoModule, type OndoModule } from './ondo.ts';
import { ondoSummary } from './ondo-config.ts';
import { createServiceLog, teeStream, type ServiceLog } from './service-log.ts';
import { createReadTokens } from '../read-token.ts';
import { createSummary, type Summary, type SummaryInput, type SummaryModule } from './summary.ts';
import { oilJobCounts, oilSection, optionsSection, readSection } from './summary-modules.ts';
import { createWatch, watchLoop, watchSummary, type Watch } from './watch.ts';
import { clearCrashRecord, crashReportKey, installCrashGuard, readCrashRecord } from '../crash-guard.ts';
import { createHostStatus, processLoopHistogram } from '../host-status.ts';
import { HEALTH_TICK_MS, createHealthWatch, type HealthWatch } from './health-watch.ts';
import { DEPENDENCY_HISTORY_FILE, historyOpenError, openDependencyHistory, unavailableHistory, type DependencyHistory } from './dependency-history.ts';
import { openMev, type MevOptions } from './mev.ts';
import { openFundingBook, perpetualSource } from './fundingbook.ts';
import { openApyx, resolveLiveEthPriceUsd, type ApyxServiceOptions } from './apyx.ts';
import { mevSummary } from './mev-config.ts';
import { createDexLink } from './dex.ts';
import { createAgyCliRunner, createAiExecutionGate, withAiExecutionGate, type AiRunner } from '../ai/agy-runner.ts';
import { createDailyReportService } from '../daily-report/service.ts';
import { DAILY_REPORT_DATABASE, openDailyReportStore } from '../daily-report/store.ts';
import { dailyReportModule } from '../daily-report/module.ts';
import { buildDailyReportCollectors } from './daily-report-wiring.ts';
import type { FlashView, NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';

const NOTIFY_MS = 2_000;
const SUMMARY_TICK_MS = 5_000;
/** How often the stored balances are looked at for the trend chart; a pair gets at most one sample a minute. */
const SAMPLE_MS = 30_000;
/** How often the update loop looks whether a version check is due (update.ts decides). */
const UPDATE_TICK_MS = 15_000;
const FINAL_FLUSH_MS = 5_000;
const CONFIG_SESSION = 'service-config';
/** Under systemd's TimeoutStopSec (30 s), leaving time for the final alert flush. */
const DRAIN_MS = 20_000;
/** Longer than the lease a crashed instance leaves behind (60 s). */
const LEASE_WAIT_MS = 65_000;

export interface ServiceWiring {
  executor: Executor;
  trading: AsterTradingConnector;
  client: AsterClient;
  /** Address → credentials of every configured account. */
  byAddress: Map<string, AsterCredentials>;
  /** Sub-account addresses with a user stream. */
  streamed: string[];
  /** Accounts of the configured pairs and of left-over pairs that may still write (enabled or ADL open); all locked. */
  writable: string[];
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

type NativeAccountVenue = 'aster' | 'bitget';
type NativeVenueAccountTarget = { action: 'unregister' } | { action: 'register'; accountId: string; credentialVersion: number };

export function syncNativeVenueAccount(executor: Pick<Executor, 'registerAccount' | 'unregisterAccount'>, venue: NativeAccountVenue, target: NativeVenueAccountTarget, onRemovalBlocked: () => void): void {
  if (target.action === 'unregister') {
    if (!executor.unregisterAccount(venue)) onRemovalBlocked();
  } else {
    executor.registerAccount({ venue, environment: 'mainnet', accountId: target.accountId, accountMode: 'one-way', credentialVersion: target.credentialVersion });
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

/** Builds the connectors and the executor on an open store and brings the registered pairs in line with the config. */
export async function wireService(config: ServiceConfig, secrets: ServiceSecrets, store: ReturnType<typeof openStore>, { fetchImpl, now = Date.now, log = (line: string) => process.stderr.write(`${line}\n`), leaseWaitMs = LEASE_WAIT_MS, oil, getOilRules, variationalConnector, hyperliquidConnector, venueConnectors = [], enableNativeSpreads, syncVariationalAccount, syncHyperliquidAccount, syncVenueAccounts, checkExternalNativeConflict }: { fetchImpl?: (url: string, init: RequestInit) => Promise<Response>; now?: () => number; log?: (line: string) => void; leaseWaitMs?: number; oil?: OilRuntime; getOilRules?: () => OilRulesRuntime | undefined; variationalConnector?: VenueConnector; hyperliquidConnector?: VenueConnector; venueConnectors?: readonly VenueConnector[]; enableNativeSpreads?: boolean; syncVariationalAccount?: (executor: Executor) => void; syncHyperliquidAccount?: (executor: Executor) => void; syncVenueAccounts?: (executor: Executor) => void; checkExternalNativeConflict?: (symbol: string, venues: readonly Venue[]) => void } = {}): Promise<ServiceWiring> {
  assertDistinctSigners(config, secrets);
  const address = (name: string): string => secrets.accounts.get(name)!.user;
  const byAddress = new Map([...secrets.accounts.values()].map(item => [item.user, item]));
  const credentials = (accountId: string): AsterCredentials => {
    const found = byAddress.get(accountId);
    if (!found) throw new Error(`账户 ***${accountId.slice(-4)} 没有配置密钥`);
    return found;
  };
  const budget = new RequestBudget({ ...config.budget, now });
  const client = new AsterClient({ budget, ...(fetchImpl ? { fetchImpl } : {}) });
  const subAccounts = [...new Set(config.pairs.flatMap(pair => [address(pair.long), address(pair.short)]))];
  const transfers = new AsterTransferConnector({ client, credentials, knownAccounts: () => subAccounts, now });
  const trading = new AsterTradingConnector({ client, credentials, now });
  const takeoverGuard = createTakeoverGuard({ transfers, trading, now });
  const configured = new Set(config.pairs.map(pair => pair.id));
  // A pair left in the database but no longer in config.json can still be switched on from the page; the budget was
  // sized without it, so it must fit on top before the takeover checks spend any weight.
  const enableGuard = async (pair: Readonly<PairRecord>): Promise<void> => {
    if (!configured.has(pair.id)) enableBudget(config, executor.transferPairSettings(), pair.id);
    await takeoverGuard(pair);
  };
  // A new check interval from the page must fit the request budget, like the config's do at start.
  const transferConfigGuard = (pairId: string, next: Readonly<TransferConfig>, pairs: readonly { id: string; enabled: boolean; config: TransferConfig }[]): void => checkIntervalBudget(config, pairs, pairId, next.checkIntervalMs);
  // With oil or Variational / screener, enable native spreads and register available connectors.
  const nativeSpreads = !!oil || !!enableNativeSpreads || !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'").get();
  const connectors = [...(oil?.connectors ?? []), ...(variationalConnector ? [variationalConnector] : []), ...(hyperliquidConnector ? [hyperliquidConnector] : []), ...venueConnectors];
  const executor: Executor = createExecutor({ store, connectors, environment: 'mainnet', now, transfers, adl: trading, positions: trading, enableGuard, transferConfigGuard, adlOnlyEnabledPairs: true,
    ...(nativeSpreads ? { nativeRules: createNativeRules } : {}),
    ...(checkExternalNativeConflict ? { checkExternalNativeConflict } : {}),
    checkHynixRebalance(venue, key) {
      const rules = getOilRules?.();
      if (!rules) throw new ContractError(503, 'rules_unavailable', '无法核对海力士规则持仓，暂不能手动调平');
      rules.checkHynixRebalance(venue, key);
    },
  });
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
    for (const pair of executor.transferPairs()) {
      if (configured.has(pair.id) || !pair.enabled) continue;
      await executor.setTransferEnabled({ pairId: pair.id, enabled: false, requestId: randomUUID() }, CONFIG_SESSION);
      log(`配对 ${pair.id} 已不在配置中，已停用`);
    }
    const known = new Map(executor.transferPairSettings().map(pair => [pair.id, pair.config]));
    for (const pair of config.pairs) {
      // A new pair starts switched off; changing its accounts switches it off.
      // Its transfer and ADL settings from the config are only a starting value: after the first registration the page
      // owns them, so a known pair is registered with what is stored (a pair dropped and added back keeps them too).
      // Stored settings the current rules no longer accept would fail the registration and with it an account change;
      // the config's take their place, and the operator is told.
      const saved = ((stored: TransferConfig | undefined): TransferConfig | undefined => {
        if (!stored) return undefined;
        try { parseTransferConfig(stored, { strict: true }); return stored; }
        catch (error) {
          // Sent to Feishu at startup with the other warnings, so the operator sees what the page values were replaced with.
          const changed = TRANSFER_CONFIG_KEYS.filter(key => String(stored[key]) !== String(pair.transfer[key])).map(key => `${key} ${String(stored[key]).slice(0, 40)} → ${pair.transfer[key]}`);
          const text = `配对 ${pair.id} 库里的划转参数不符合当前规则（${error instanceof Error ? error.message : String(error)}），已改用 config.json 的 transfer${changed.length ? `（${changed.join('、')}）` : ''}；请在设置页核对`;
          log(text); warnings.push(text);
          return undefined;
        }
      })(known.get(pair.id));
      try {
        executor.registerTransferPair({ id: pair.id, mainAccountId: address(pair.main), long: address(pair.long), short: address(pair.short), config: saved ?? pair.transfer });
      } catch (error) {
        const text = `配对 ${pair.id} 登记失败，保持原记录：${error instanceof Error ? error.message : String(error)}`;
        log(text); warnings.push(text);
        continue;
      }
      // Logged only, like the ADL line below: it holds at every start until the config matches the page.
      const differs = saved ? TRANSFER_CONFIG_KEYS.filter(key => saved[key] !== pair.transfer[key]) : [];
      if (saved && differs.length) log(`配对 ${pair.id} 配置里的 transfer 只在首次登记时作为初始值，页面当前为 ${differs.map(key => `${key}=${saved[key]}`).join('、')}，以页面为准`);
      // The workbench's settings may have turned automatic reduction off; a pair already known keeps the page's.
      if (pair.adl && !known.has(pair.id)) {
        try { executor.setAdlConfig({ pairId: pair.id, requestId: randomUUID(), ...pair.adl }, CONFIG_SESSION); }
        catch (error) {
          // Not retried at the next start (the pair is known by then), so the operator sets it in the page.
          const text = `配对 ${pair.id} 已登记，但配置里的 ADL 初始值未写入（${error instanceof Error ? error.message : String(error)}），当前为自动减仓开、单批 1000；请在页面设置`;
          log(text); warnings.push(text);
        }
      } else if (pair.adl) {
        // Logged only (not an alert): it holds at every start until the config line is removed or matches the page.
        // Only a hint: an unreadable record is the ADL pass's to report, never a reason not to start.
        let saved: { autoReduce?: boolean; batchNotional?: string } | undefined;
        try {
          const row = store.db.prepare('SELECT json FROM adl_pairs WHERE pair_id = ?').get(pair.id) as { json: string } | undefined;
          saved = row ? (JSON.parse(row.json) as { config?: typeof saved }).config : undefined;
        } catch { saved = undefined; }
        if (saved && (saved.autoReduce !== pair.adl.autoReduce || saved.batchNotional !== pair.adl.batchNotional)) {
          log(`配对 ${pair.id} 配置里的 adl 只在首次登记时作为初始值，页面当前为自动减仓${saved.autoReduce ? '开' : '关'}、单批 ${saved.batchNotional}，以页面为准`);
        }
      }
    }
    // The stored intervals may need more than the config's did; the limiter still refuses the excess, so the service starts.
    const weight = idleWeight(config, executor.transferPairSettings());
    if (weight.needed > weight.available) log(`按页面上的检查间隔，配对空闲时每分钟约需请求权重 ${weight.needed}，超过每分钟上限 ${weight.limitPerMinute} 减去 ADL 预留 ${weight.adlReserve} 后的 ${weight.available}；超出部分的请求会被限速器拒绝，请在设置页调大检查间隔或调大 budget.limitPerMinute`);
  } catch (error) { executor.close(); throw error; }
  // transferPairs() masks the accounts; the locks need the real addresses.
  const writable = [...new Set([
    ...config.pairs.flatMap(pair => [address(pair.main), address(pair.long), address(pair.short)]),
    ...executor.writableAccounts(),
  ])];
  return { executor, trading, client, byAddress, streamed: subAccounts, writable, warnings };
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

/** 独立行情告警出站队列（notify-monitor.sqlite）的开启条件：覆盖行情监控、期权 IV 监控与 Apyx 监控。 */
export function shouldOpenMonitorOutbox(input: {
  hasMonitor: boolean;
  hasOptionsIv: boolean;
  hasApyx: boolean;
  hasFeishuMonitor: boolean;
  outboxExists: boolean;
}): boolean {
  return (input.hasMonitor || input.hasOptionsIv || input.hasApyx) && (input.hasFeishuMonitor || input.outboxExists);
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
  /** Tests stand in for ASTER, the user streams and the robot; production uses the network. */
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
  password?: PasswordHash;
  /** The combined TCP service serves the built page. The private executor leaves it to the control service. */
  app?: WebApp;
  /** Tests stand in for Binance/Bybit/OKX (only with config.oil). */
  oilFetch?: (url: string, init: RequestInit) => Promise<Response>;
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
  /** Tests stand in for Gate and the CrossEx public readers and shorten the start check (only with config.crossex). */
  crossexOptions?: CrossexOptions;
  /** Tests stand in for the Ondo venue (only with config.ondo). */
  ondoOptions?: Parameters<typeof createOndoModule>[3];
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
  /** DEX 价差服务的套接字（docs/dexspread.md 第 11 节）；不给就不开。命令行入口在 config.json 没写 `"varLighter": false` 且给了 --dex-socket 时给出。 */
  dexSocketPath?: string;
  /** 测试替换 Variational 会话与执行传输。 */
  variationalFetch?: VariationalFetcher;
  /** 测试替换 Hyperliquid 的行情、核对与下单传输。 */
  hyperliquidFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 测试替换 Bitget 的行情、核对与下单传输。原生跨所的 Aster 场所沿用 fetchImpl。 */
  bitgetFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** 测试替换 MEV 套利模块的节点传输（只在 config.mev 存在时有用）。 */
  mevOptions?: MevOptions;
  /** Deribit 期权 IV 监控（docs/options.md）；不给就不启。命令行入口默认开启。 */
  optionsIv?: OptionsIvServiceOptions;
  /** 测试替换 Aster 接针模块的连接器、锁与时钟。 */
  asterWickOptions?: AsterWickOptions;
}

/** Opens the data directory, wires the executor and runs it with the alerts and the user streams until shutdown. */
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

async function startWired({ config, configPath, secrets, dir, fetchImpl, connect, notifyFetch, port = config.port, socketPath, executionBuild, configBuild, marketClient, marketSocketPath, leaseWaitMs, importDir, modules, password, app, oilFetch, monitorFetch, variationalFetch, hyperliquidFetch, bitgetFetch, optionsFetch, optionsPreflightMs, optionsRetryMs, optionsAiRunner, dailyReportAiRunner, optionsIv: optionsIvOptions, crossexOptions, ondoOptions, watchOptions, updateFetch, news: newsOptions, varScreener: varScreenerOptions, apyx: apyxOptions, dexSocketPath, mevOptions, asterWickOptions }: StartOptions & { marketClient?: MarketClient }, logs: ServiceLog | null, closeLogs: () => void): Promise<ReturnType<typeof runExecutor>> {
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
  // CrossEx is locked and checked too, but a failed start only disables CrossEx: it is retried in the background and the
  // rest of the service runs (crossex.ts createCrossexSupervisor). Its runtime closes asynchronously, once.
  let crossex: CrossexSupervisor | undefined;
  const stopCrossex = (): Promise<void> => crossex ? crossex.stop() : Promise.resolve();
  // Ondo starts nothing on the venue by itself: a live session only starts from the page (docs/ondo.md §4).
  let ondo: OndoModule | undefined;
  const releaseOil = () => {
    oil?.locks.release();
    return Promise.allSettled([stopOptions(), stopCrossex(), ondo?.close()]);
  };
  try {
    crossex = config.crossex ? createCrossexSupervisor(config.crossex, secrets.gate, dir, {
      opportunityFeed: () => collector?.opportunities(2), fundingTransferFilter: () => collector?.fundingTransferFilter() ?? null,
      ...crossexOptions, marketClient,
    }) : undefined;
    await crossex?.start();
  } catch (error) { releaseOil(); throw error; }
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
  const notifyVarRemovalBlocked = () => notifyJobFault('【原生跨所】已移除 Variational 会话，但该钱包仍有未结束任务，相关任务将转为人工处理');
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
  // Hyperliquid 下单账户（docs/native-spread.md《Hyperliquid 场所》）：私钥只在执行进程的数据目录与内存里。
  const hyperliquidMarket = createHyperliquidMarket(hyperliquidFetch ? { fetchImpl: hyperliquidFetch } : {});
  const hyperliquidRow = () => store.db.prepare('SELECT account_key, credential_version FROM accounts WHERE venue = ? AND environment = ?').get('hyperliquid', 'mainnet') as { account_key: string; credential_version: number } | undefined;
  const hyperliquidAccount = createHyperliquidAccount({
    dir,
    verify: (key, signal) => verifyHyperliquidAgent(hyperliquidMarket.info, key, signal),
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
  let wiring: ServiceWiring;
  let oilRules: OilRulesRuntime | undefined;
  let asterWick: AsterWickManager | undefined;
  let apyxRef: ReturnType<typeof openApyx> | undefined;
  // Aster 与 Bitget 下单账户（docs/native-spread.md《Aster 与 Bitget 场所》）：凭据只在执行进程的数据目录与内存里。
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
  // 原生跨所的 Aster 请求用自己的权重预算，不占 ASTER 配对的预算；账户与 API 钱包须与配对、接针、拆单分开，nonce 互不相干。
  const asterMarket = createAsterMarket(fetchImpl ? { fetchImpl } : {});
  const asterAccount = createAsterAccount({
    ...venueAccountHooks('aster'),
    verify: (credentials, signal) => verifyAsterAccount(asterMarket.client, credentials, signal),
    onChange: target => venueAccountChanged('aster', target.action === 'register' ? { action: 'register', accountId: target.address, credentialVersion: target.credentialVersion } : target),
    reserved: () => [
      ...[...secrets.accounts.values()].map(account => ({ user: account.user, signer: account.signer })),
      ...(asterWick?.asterWalletAddresses() ?? []).map(address => ({ user: address, signer: address })),
    ],
  });
  const asterConnector = createAsterConnector({ credentials: asterAccount.credentials, market: asterMarket, ...(fetchImpl ? { fetchImpl } : {}) });
  // 接针必须看到原生账户的活动与保存中地址；不能用会被 conflicts 过滤成 null 的 credentials()。
  const nativeAsterWallets = (): string[] => asterAccount.walletAddresses();
  const bitgetMarket = createBitgetMarket(bitgetFetch ? { fetchImpl: bitgetFetch } : {});
  const bitgetSignedGet = createBitgetSignedGet({ market: bitgetMarket, ...(bitgetFetch ? { fetchImpl: bitgetFetch } : {}) });
  const bitgetAccount = createBitgetAccount({
    ...venueAccountHooks('bitget'),
    verify: (key, signal) => verifyBitgetAccount(bitgetSignedGet, key, signal),
    onChange: target => venueAccountChanged('bitget', target),
  });
  const bitgetConnector = createBitgetConnector({ credentials: bitgetAccount.credentials, market: bitgetMarket, ...(bitgetFetch ? { fetchImpl: bitgetFetch } : {}) });
  const venueMarkets = { aster: nativeVenueMarket(asterMarket), bitget: nativeVenueMarket(bitgetMarket) };
  try {
    wiring = await wireService(config, secrets, store, {
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(leaseWaitMs === undefined ? {} : { leaseWaitMs }),
      ...(oil ? { oil, getOilRules: () => oilRules } : {}),
      variationalConnector: varConnector,
      hyperliquidConnector: hlConnector,
      venueConnectors: [asterConnector, bitgetConnector],
      enableNativeSpreads: Boolean(varDirectory || variationalSession.view().configured || hyperliquidAccount.view().configured || asterAccount.view().configured || bitgetAccount.view().configured),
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
        asterAccount.syncTradingAccount();
        bitgetAccount.syncTradingAccount();
      },
      checkExternalNativeConflict: (symbol: string, venues: readonly Venue[]) => {
        if (!venues.includes('binance')) return;
        const sym = symbol.trim().toUpperCase();
        const normalized = sym.endsWith('USDT') ? sym : `${sym}USDT`;
        if (asterWick?.usesOilBinance()) {
          if (asterWick.isStarting()) {
            throw new ContractError(409, 'aster_wick_starting', 'Aster 接针正在初始化核对同账户实盘状态（L205 隔离），请几秒后重试');
          }
          const busy = asterWick.busySymbols();
          if (busy.has(sym) || busy.has(normalized)) {
            throw new ContractError(409, 'aster_wick_busy', `${normalized} 正在「Aster 接针」中使用同一 Binance 账户挂单或持仓（L205 隔离），请先在 Aster 接针页暂停或平仓`);
          }
        }
        if (apyxRef) {
          const apyxBusy = apyxRef.busySymbols();
          if (apyxBusy.has(sym) || apyxBusy.has(normalized)) {
            throw new ContractError(409, 'apyx_busy', `${normalized} 正在「Apyx 脱锚执行」中使用同一 Binance 账户对冲或挂单（L205 隔离），请先在 Apyx 页面停止实盘并平仓`);
          }
        }
      },
    });
  }
  catch (error) { store.close(); releaseOil(); throw error; }
  const { executor, trading, client, byAddress, streamed, writable, warnings } = wiring;
  executorRef = executor;
  // One process per account on this host, covering pairs left in the database as well as configured ones; the kernel
  // drops the locks on exit.
  let locks: { release(): void };
  try {
    locks = await holdAccountLocks(writable.map(accountId => ({ venue: 'aster' as const, accountId })));
  }
  catch (error) { executor.close(); store.close(); releaseOil(); throw error; }

  const chainArbNotificationExpiry = (key: string, text: string): number | null => {
    let deadline: number | null = null;
    const current = monitor?.chainArbBackground?.notificationsCurrent(key, text, expires => { deadline = expires; });
    return current ? deadline : null;
  };
  // The page's switches of the alerts without a setting of their own (docs/feishu-alerts.md). The groups follow the
  // modules this service runs; they are read on each request, once the modules below exist.
  const alertGroups = (): ReadonlySet<AlertGroup> => new Set<AlertGroup>(['system', 'aster', 'aster-wick', 'mev', ...(oil || executor.nativeConfigured() ? ['trading' as const] : []),
    ...(apyxRef ? ['apyx' as const] : []),
    ...(options ? ['options' as const] : []), ...(crossex ? ['crossex' as const] : []), ...(ondo ? ['ondo' as const] : []), ...(dex ? ['dex' as const] : [])]);
  const alertSettings = openAlertSettings(join(dir, 'notify.sqlite'), { robot: secrets.feishu !== null, groups: alertGroups,
    onChange: text => { if (notifierRef) notifierRef.notify(text); else process.stderr.write(`${text}\n`); } });
  let notifier: Notifier;
  try {
    notifier = createNotifier({
      file: join(dir, 'notify.sqlite'), feishu: secrets.feishu, alertEnabled: category => alertSettings.enabled(category), ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
      chainArbNotificationExpiry: secrets.feishuMonitor ? undefined : chainArbNotificationExpiry,
      events: (after, limit) => store.db.prepare('SELECT seq, type, at, json, job_id AS jobId FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(after, limit) as unknown as EventRow[],
      latestSeq: () => (store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq,
      pairs: () => executor.transferPairs().map(pair => ({ id: pair.id, enabled: pair.enabled, blocked: pair.blocked, note: pair.note, noteIdle: pair.noteIdle, balances: pair.balances, balancesFresh: pair.balancesFresh, threshold: pair.config.threshold })),
      incidentPair: id => { try { return executor.adlIncident(id).pairId; } catch { return null; } },
      ...(oil ? { job: (id: string) => executor.jobView(id) } : {}),
    });
  } catch (error) { alertSettings.close(); executor.close(); store.close(); locks.release(); releaseOil(); throw error; }
  try {
    ondo = config.ondo ? await createOndoModule(config.ondo, secrets.ondo, dir, {
      notifyRisk: (key, text) => notifier.notifyOnce(key, text, 'ondo-risk'), ...ondoOptions, marketClient,
    }) : undefined;
  } catch (error) { notifier.close(); alertSettings.close(); executor.close(); store.close(); locks.release(); releaseOil(); throw error; }
  const streams = createStreamStatus(streamed);
  // The scheduled summary card: the workbench's 定时 robot when imported, else the alert robot.
  const names = new Map(config.pairs.map(pair => [pair.id, { long: pair.long, short: pair.short }]));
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
  const collect = (): SummaryInput => {
    const positions = new Map(executor.asterPositions().pairs.map(pair => [pair.pairId, pair]));
    const adl = new Map(executor.adlPairs().map(pair => [pair.pairId, pair]));
    const budget = client.requestBudget.state();
    return {
      intervalMinutes, streams: streams.view(), budget: { usedLastMinute: budget.usedLastMinute, limitPerMinute: budget.limitPerMinute, coolingUntil: budget.coolingUntil, reason: budget.reason },
      pairs: executor.transferPairs().map(pair => ({
        id: pair.id, enabled: pair.enabled, blocked: pair.blocked, note: pair.note, noteIdle: pair.noteIdle, cooldownUntil: pair.cooldownUntil, checkIntervalMs: pair.config.checkIntervalMs,
        names: names.get(pair.id) ?? { long: pair.long, short: pair.short }, balances: pair.balances, balancesFresh: pair.balancesFresh, current: pair.current,
        positions: positions.get(pair.id) ?? null, adl: adl.get(pair.id) ?? null,
      })),
      ...(crossex ? { extraLines: [crossex.summaryLine()] } : {}),
      modules: summaryModules(),
    };
  };
  let summary: Summary;
  try {
    const robot = secrets.feishuScheduled ? { secret: secrets.feishuScheduled, kind: 'scheduled' as const } : secrets.feishu ? { secret: secrets.feishu, kind: 'event' as const } : null;
    summary = createSummary({ file: join(dir, 'notify.sqlite'), intervalMinutes, robot, collect, ...(notifyFetch ? { fetchImpl: notifyFetch } : {}) });
  } catch (error) { notifier.close(); alertSettings.close(); executor.close(); store.close(); locks.release(); releaseOil(); throw error; }
  // Only the trend chart depends on it: a file that cannot be opened is reported on the status page, the service runs on.
  let samples: BalanceSamples | null = null, samplesError: string | null = null;
  try { samples = createBalanceSamples({ file: join(dir, 'samples.sqlite') }); }
  catch (error) { samplesError = error instanceof Error ? error.message.slice(0, 200) : String(error); process.stderr.write(`余额采样库无法打开，走势图不可用：${samplesError}\n`); }
  // The same for the monitor: without its file the monitor page is left out, nothing else.
  // M-3b: with secrets.json `feishuMonitor` the market alerts have a robot and an outbox of their own (notify-monitor.sqlite,
  // no event log behind it); without it they queue with the ASTER messages in notify.sqlite (M-3a). The file is opened while
  // it exists even after the robot is removed, so the panel still reads the delivery of what was queued there.
  let monitorOutbox: Notifier | null = null, monitorOutboxError: string | null = null;
  if (shouldOpenMonitorOutbox({
    hasMonitor: Boolean(config.monitor),
    hasOptionsIv: Boolean(optionsIvOptions),
    hasApyx: Boolean(apyxOptions),
    hasFeishuMonitor: Boolean(secrets.feishuMonitor),
    outboxExists: existsSync(join(dir, MONITOR_OUTBOX_FILE)),
  })) {
    try {
      monitorOutbox = createNotifier({ file: join(dir, MONITOR_OUTBOX_FILE), feishu: secrets.feishuMonitor ?? null, ...(notifyFetch ? { fetchImpl: notifyFetch } : {}),
        chainArbNotificationExpiry,
        events: () => [], latestSeq: () => 0, pairs: () => [], incidentPair: () => null });
    } catch (error) { monitorOutboxError = error instanceof Error ? error.message.slice(0, 200) : String(error); process.stderr.write(`行情告警的出站队列（${MONITOR_OUTBOX_FILE}）无法打开，行情告警暂停入队：${monitorOutboxError}\n`); }
  }
  // DEX 价差在自己的服务里（docs/dexspread.md 第 11 节）：这里只转发页面请求、推送 Var token 与只读场所账户标识。
  const dex = dexSocketPath ? createDexLink({ socketPath: dexSocketPath, dir, notifyOnce: (key, text) => { notifier.notifyOnce(key, text, 'dex-live'); }, log: line => process.stderr.write(`${line}\n`) }) : null;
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
    ...(dex ? { dexAccounts: () => dex.client.accounts() } : {}),
    variationalSession: assetVarSession,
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
      variationalSession, variationalFetch: varFetch,
      okxLedger: asset ?? undefined, gateLedger: asset ?? undefined, binanceLedger: asset ?? undefined, bitgetLedger: asset ?? undefined, alertHooks, marketClient }); collector = monitor.perpetual; }
    catch (error) { monitorError = error instanceof Error ? error.message.slice(0, 200) : String(error); process.stderr.write(`行情监控库无法打开，行情监控页不可用：${monitorError}\n`); }
  }
  const closeMonitorStore = () => { if (monitor) closeMonitor(monitor); };
  const enabled = executor.transferPairs().filter(pair => pair.enabled).length;
  // The options engine's task messages (and any it sent while starting) go out through the notifier from here on.
  optionsNotify = text => notifier.notify(`【期权】${text}`, optionsCategory(text));
  for (const text of optionsEarly.splice(0)) optionsNotify(text);
  // The rule owner is ready before the executor accepts manual confirmations.
  oilRules = oil ? openOilRules(oil, dir, { executor }) : undefined;
  // PnL and ledgers (read only) in their own file; one that cannot open is shown on the oil page, nothing else stops.
  const oilPnl = oil ? openOilPnl(oil, dir) : undefined;
  // Hynix balance settings in their own file; one that cannot open keeps the default thresholds and refuses saves.
  const hynixBalance = oil ? openHynixBalance(dir) : undefined;
  const hynixCheck = oil && hynixBalance ? hynixBalanceCheck(oil, hynixBalance, { notify: text => notifier.notify(text, 'hynix-balance'), busy: hynixBusy(executor), log: line => process.stderr.write(`${line}\n`) }) : undefined;
  const oilText = `${oil ? `；原油执行账户 ${oil.config.accounts.length} 个` : ''}${options ? `；期权账户 1 个${options.running() ? '' : '（未启动，后台重试）'}` : ''}${crossex ? `；CrossEx 账户 1 个${crossex.runtime() ? '' : '（未启动，后台重试）'}` : ''}`;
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
      () => samples?.close(),
      () => summary.close(),
      () => notifier.close(),
      () => alertSettings.close(),
      () => executor.close(),
      () => store.close(),
      () => locks.release(),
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
    if (crash) notifier.notifyOnce(crashReportKey(crash), `【服务上次异常退出】北京时间 ${new Date(crash.at + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')}，${crash.kind === 'unhandledRejection' ? '未处理的 Promise 拒绝' : '未捕获的异常'}：${crash.message}${crash.stack ? `（${crash.stack.split('\n').slice(0, 3).join(' ← ')}）` : ''}。已由 systemd 重启，进行中的委托与划转按启动核对处理`, 'service-fault');
    if (crash) clearCrashRecord(dir);
    notifier.notify(`【服务启动】ASTER 保证金平衡与 ADL：配置 ${config.pairs.length} 个配对，已启用 ${enabled} 个${oilText}`, 'service-lifecycle');
    for (const text of warnings) notifier.notify(`【配置未生效】${text}`, 'service-fault');
  } catch (error) { await closeBeforeRuntime(); throw error; }
  notifierRef = notifier;
  for (const text of earlyFaults.splice(0)) { try { notifier.notify(text, 'job-fault'); } catch { /* 已写过日志，补发失败不影响启动 */ } }
  // The host status reporter, health check, read-only tokens, feeds and modules follow below.

  // The heartbeat for the second server's main-watch; made once the run loop can say whether it is ready.
  let watch: Watch | null = null;
  // The market and control processes, the user streams and the perpetual venues (health-watch.ts).
  const host = createHostStatus({ dataDir: dir, loop: processLoopHistogram() });
  // The incidents' timeline across restarts (docs/observability.md 2.1): a file that cannot be opened leaves the watch as it was.
  let dependencyHistory: DependencyHistory | null = null, dependencyHistoryError: string | null = null;
  const dependencyHistoryFile = join(dir, DEPENDENCY_HISTORY_FILE);
  try { dependencyHistory = openDependencyHistory({ file: dependencyHistoryFile, delivery: ids => notifier.delivery(ids) }); }
  catch (error) { dependencyHistoryError = historyOpenError(error, dependencyHistoryFile); process.stderr.write(`依赖故障历史库无法打开，时间线不可用（巡检与告警照常）：${dependencyHistoryError}\n`); }
  const health: HealthWatch = createHealthWatch({
    ...(marketSocketPath ? { marketSocketPath } : {}), ...(dexSocketPath ? { dexSocketPath } : {}), ...(socketPath !== undefined ? { controlPort: port } : {}),
    streams: () => streams.view(), perpetual: () => monitor?.perpetual?.status() ?? null, notify: text => notifier.notify(text, healthCategory(text)),
    ...(dependencyHistory ? { history: dependencyHistory.recorder } : {}),
  });
  // The read-only API token (docs/mcp.md); without read-token.json no token is accepted.
  const readTokens = createReadTokens({ dir });
  // MEV 套利（docs/mev.md）：启动后只观察；实盘从页面开始。打不开库只停用本模块。热钱包与 ASTER / Aster 接针 / Apyx 三向动态互斥。
  const asterWallets = [...secrets.accounts.values()].flatMap(account => [account.user, account.signer]);
  const mev = openMev({
    config: config.mev,
    secrets: secrets.mev,
    others: () => [
      ...asterWallets,
      ...(apyxRef?.walletAddresses() ?? []),
      ...(asterWick?.asterWalletAddresses() ?? []),
    ],
  }, dir, mevOptions ?? {}, { log: line => process.stderr.write(`${line}\n`), notify: (key, text) => notifier.notifyOnce(key, text, mevCategory(text)) });
  // 资金费组合（docs/fundingbook.md）：默认不启用；启用后只读公开行情、记模拟盘。打不开库只停用本模块。
  const fundingbook = openFundingBook(dir, perpetualSource(() => monitor?.perpetual), {}, { log: line => process.stderr.write(`${line}\n`) });
  // Deribit 期权 IV 监控（docs/options.md）与 Apyx 监控飞书告警共用行情告警机器人（feishuMonitor 优先，回落主告警机器人 feishu）。
  const monitorRobot = secrets.feishuMonitor && monitorOutbox
    ? {
        name: '行情告警机器人',
        secret: secrets.feishuMonitor,
        queue: (text: string, card?: FeishuCard) => (card ? monitorOutbox!.notifyCard(text, card) : monitorOutbox!.notify(text)) !== null,
      }
    : secrets.feishu
      ? {
          name: '主告警机器人',
          secret: secrets.feishu,
          queue: (text: string, card?: FeishuCard) => (card ? notifier.notifyCard(text, card) : notifier.notify(text)) !== null,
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
        otherWallets: () => [...asterWallets, ...(mev.operatorAddress() ? [mev.operatorAddress()!] : []), ...(asterWick?.asterWalletAddresses() ?? [])],
        ...(oilBinanceKey ? { readLocalL205: () => readLocalBinanceL205(store.db, oilBinanceKey) } : {}),
        peerBusySymbols: () => {
          if (!asterWick?.usesOilBinance()) return new Set();
          if (asterWick.isStartingOrDegraded()) {
            const busy = new Set(asterWick.busySymbols());
            busy.add(APYX_HEDGE_SYMBOL);
            return busy;
          }
          return asterWick.busySymbols();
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
  // ASTER 配对双边错价挂单拆单平仓（docs/aster-unwind.md）：独立状态库 aster-unwind.sqlite + 按需盘口 WS。
  const asterDepthStream = createAsterDepthStream({
    ...(connect ? { connect } : {}),
    log: line => process.stderr.write(`${line}\n`),
  });
  const asterUnwind = createAsterUnwind({
    dir,
    trading,
    depthStream: asterDepthStream,
    pairs: () => executor.transferPairAccounts(),
    positionsView: () => executor.asterPositions(),
    hasOpenAdl: pairId => executor.adlPairs().some(pair => pair.pairId === pairId && pair.incident !== null),
    isWriterActive: () => !executor.retired,
    assertWriter: executor.assertWriter,
    notify: text => notifier.notify(text, unwindCategory(text)),
    log: line => process.stderr.write(`${line}\n`),
  });
  // Aster 接针 + Binance 同步对冲（docs/aster-wick.md）：常驻管理器，支持 config.json 托管与页面直接录入。
  const wickManagedAster = config.asterWick ? secrets.accounts.get(config.asterWick.asterAccount) : undefined;
  const oilBinanceCredentials = oilBinanceBinding ? secrets.exchanges?.get('binance') : undefined;
  asterWick = openAsterWick({
    ...(config.asterWick ? { config: config.asterWick } : {}),
    ...(wickManagedAster ? { asterCredentials: wickManagedAster } : {}),
    ...(secrets.asterWickBinance ? { dedicatedBinanceCredentials: secrets.asterWickBinance } : {}),
    ...(oilBinanceBinding && oilBinanceCredentials ? { oilBinanceBinding, oilBinanceCredentials } : {}),
    otherAddresses: () => [
      ...asterWallets,
      ...nativeAsterWallets(),
      ...(mev.operatorAddress() ? [mev.operatorAddress()!] : []),
      ...(apyxRef?.walletAddresses() ?? []),
    ],
    // 只用于拒绝文案：指出撞上的是哪个已登记账户，方便分清主钱包与子账号（docs/aster-wick.md 第 10 节）。
    describeAddress: address => {
      for (const [name, account] of secrets.accounts) {
        if (account.user.toLowerCase() === address) return ` ASTER 账户「${name}」的账户地址`;
        if (account.signer.toLowerCase() === address) return ` ASTER 账户「${name}」的 API 钱包`;
      }
      if (nativeAsterWallets().some(wallet => wallet.toLowerCase() === address)) return '原生跨所的 Aster 账户或其 API 钱包';
      if (mev.operatorAddress()?.toLowerCase() === address) return ' MEV 热钱包';
      if (apyxRef?.walletAddresses().some(a => a.toLowerCase() === address)) return ' Apyx 钱包';
      return null;
    },
    peerBusySymbols: () => (apyx ? apyx.busySymbols() : new Set()),
    asterClient: client,
    executorDb: store.db,
  }, dir, {
    ...(oilFetch ?? fetchImpl ? { fetchImpl: oilFetch ?? fetchImpl } : {}),
    ...(connect ? { connect } : {}),
    ...asterWickOptions,
  }, {
    log: line => process.stderr.write(`${line}\n`),
    notify: (category, text) => notifier.notify(text, category),
  });
  const nativeDetails = createNativeSpreadDetails({
    ...(oilFetch ?? monitorFetch ? { fetchImpl: oilFetch ?? monitorFetch } : {}),
    variationalFetch: varFetch,
    variationalSession,
    hyperliquidMarket,
    venueMarkets,
    connectors: [...(oil?.connectors ?? []), varConnector, hlConnector, asterConnector, bitgetConnector],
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
  const balanceHistory = (pairId: string, range: string) => {
    if (samples) return samples.history(pairId, range);
    const window = balanceWindow(range, Date.now());
    return window && { pairId, range, ...window, points: [], unavailable: `余额采样库无法打开，走势图不可用：${samplesError ?? '未知原因'}（不影响划转与 ADL）` };
  };
  const moduleLog = (line: string) => { process.stderr.write(`${line}\n`); };
  const moduleNotifier = { notify: notifier.notify, notifyOnce: notifier.notifyOnce };
  const assetSession = asset?.variationalSession;
  const hostView = async () => ({ ...await host.read(), connections: health.connections(watch?.status() ?? null) });
  const statusView = () => ({ dependencies: health.view(), budget: client.requestBudget.state(), idleWeight: idleWeight(config, executor.transferPairSettings()), streams: streams.view(), feishu: notifier.status(), summary: summary.status(), samples: { available: samples !== null, error: samplesError },
    ...(watch ? { watch: watch.status() } : {}), ...(modules && importDir ? { modules } : {}),
    ...(config.monitor ? { monitor: { available: monitor !== null, error: monitorError, ...(monitor ? monitorStatus(monitor) : { anthropic: null, oil: null, goldoil: null, hynix: null, perpetual: null }) } } : {}) });
  const oilViewSet = oil ? oilViews(oil, executor, oilRules, oilPnl) : undefined;
  const hynixViewSet = oil ? hynixViews(oil, executor, hynixBalance!) : undefined;
  const goldoilViewSet = oil ? goldoilViews(oil, executor) : undefined;
  const dailyReportStore = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE), { log: moduleLog });
  let runtimeStatusReader: () => Record<string, unknown> = statusView;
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
      aster: () => {
        const pairs = executor.transferPairs();
        if (!pairs.length) return null;
        return {
          pairs: pairs.map(pair => ({
            id: pair.id,
            enabled: pair.enabled,
            blocked: pair.blocked,
            current: pair.current,
            unwind: (() => { try { return asterUnwind.views.state(pair.id); } catch { return null; } })(),
          })),
          adl: executor.adlPairs(),
          recentTransfers: executor.recentTransfers(15),
        };
      },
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
      crossex: crossex ? {
        running: () => Boolean(crossex!.runtime()),
        state: () => crossex!.views.state(false, false, false),
      } : null,
      ondo: ondo ? { state: () => ondo.views.state() } : null,
      asterWick: { state: () => asterWick.views.state() },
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
          perpetualOpportunities: () => monitor!.perpetual!.opportunities(2),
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
    const newsLifecycle = when(config.news !== false && newsOptions);
    const varScreenerLifecycle = when(config.varScreener !== false && varScreenerOptions);
    const apyxLifecycle = when(apyx);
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
              ...asterWick.oilSwitchBlockers(),
              ...(apyx ? apyx.busy() : []),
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
            aster: { view: asterAccount.view, update: asterAccount.update, remove: asterAccount.remove },
            bitget: { view: bitgetAccount.view, update: bitgetAccount.update, remove: bitgetAccount.remove },
          },
          nativeBases: () => varDirectory?.nativeBases(), details: nativeDetails, funding: nativeFunding,
          markSessionDisconnected: async () => asset?.markSharedVariationalDisconnected?.(),
        }),
      ),
      variationalSession: declareExecutorModule('executor', { run: 'required', beginStop: 'required' },
        variationalSessionModule({ loop: variationalSession.loop, stop: () => { variationalSession.stop(); hyperliquidAccount.stop(); asterAccount.stop(); bitgetAccount.stop(); } }, moduleLog)),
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
      crossex: declareExecutorModule('executor', {
        http: 'crossex', configKey: 'crossex', switchKey: 'crossex', shell: 'crossex',
        run: when(config.crossex), beginStop: when(config.crossex), busy: when(config.crossex),
      }, crossexModule(crossex && {
        views: crossex.views, loop: crossex.loop, abort: crossex.abort, busy: () => crossexSwitchBlockers(crossex),
      }, moduleNotifier, moduleLog)),
      ondo: declareExecutorModule('executor', {
        http: 'ondo', configKey: 'ondo', switchKey: 'ondo', shell: 'ondo', run: when(config.ondo), busy: when(config.ondo),
      }, ondoModule(ondo && { views: ondo.views, loop: ondo.loop, switchBlockers: ondo.switchBlockers })),
      news: declareExecutorModule('executor', {
        http: 'news', configKey: 'news', switchKey: 'news', shell: 'news',
        run: newsLifecycle, beginStop: newsLifecycle,
      }, observers.news),
      varScreener: declareExecutorModule('executor', {
        http: 'varScreener', configKey: 'varScreener', switchKey: 'varScreener', shell: 'varScreener',
        run: varScreenerLifecycle, beginStop: varScreenerLifecycle,
      }, observers.varScreener),
      dex: declareExecutorModule('executor', { http: 'varlighter', configKey: 'varLighter', shell: 'varlighter', run: when(dexSocketPath) },
        dexModule(dex && { forward: dex.forward, tick: dex.tick, close: dex.close })),
      mev: declareExecutorModule('executor', { http: 'mev', configKey: 'mev', shell: 'mev', run: 'required', beginStop: 'required' },
        mevModule({ views: mev.views, loop: mev.loop, shutdown: mev.shutdown })),
      fundingbook: declareExecutorModule('executor', { http: 'fundingbook', shell: 'fundingbook', run: 'required', beginStop: 'required' },
        fundingBookModule({ views: fundingbook.views, loop: fundingbook.loop, shutdown: fundingbook.shutdown }, asset ? { positions: options => asset.positions(options) } : {})),
      apyx: declareExecutorModule('executor', { http: 'apyx', shell: 'apyx', run: apyxLifecycle, beginStop: apyxLifecycle },
        apyxModule(apyx && { views: apyx.views, loop: apyx.loop, shutdown: apyx.shutdown })),
      asterLedger: declareExecutorModule('executor', { http: 'asterLedger' }, asterLedgerModule(verifyAsterLedgerExecution(asterLedgerExecution(executor)), balanceHistory)),
      asterUnwind: declareExecutorModule('executor', { http: 'asterUnwind', run: 'required', beginStop: 'required' },
        asterUnwindModule({ views: asterUnwind.views, loop: asterUnwind.loop, beginStop: asterUnwind.beginStop })),
      asterWick: declareExecutorModule('executor', {
        http: 'asterWick', configKey: 'asterWick', shell: 'asterWick', run: 'required', beginStop: 'required',
      }, asterWickModule(asterWick)),
      dailyReport: declareExecutorModule('executor', {
        http: 'dailyReport', run: 'required', beginStop: 'required',
      }, dailyReportModule(dailyReport, moduleLog)),
    } satisfies ServiceModuleManifest;
    boundModules = assembleExecutorModules(moduleManifest, SERVICE_MODULE_KEYS);
  }
  catch (error) {
    for (const close of [() => dailyReport.close(), () => dependencyHistory?.close(), () => optionsIv?.close(), () => mev.shutdown(), () => fundingbook.close(), () => apyx?.drain(), () => asterUnwind.close(), () => asterWick?.drain(), closeBeforeRuntime]) {
      try { await close(); }
      catch (cause) { moduleLog(`执行模块装配失败后清理出错：${cause instanceof Error ? cause.message : String(cause)}`); }
    }
    throw error;
  }
  return runExecutor({
    executor, store, dir, port, socketPath, executionBuild, configBuild, app, sessions, readTokens,
    moduleHttp: boundModules.http,
    onStatusSource: read => { runtimeStatusReader = read; },
    tradeRequests: {
      ...independentTradeRequestReaders({ unwind: asterUnwind.views, asterWick: asterWick.views, apyx: apyx?.views.exec, apyxFlashLoop: apyx?.views.flashLoop, options: options?.views, crossex: crossex?.views,
        ondo: ondo?.views, mev: mev.views }),
      dex: dexTradeRequestReader(dex?.forward),
      'oil-rules': oilRules?.tradeRequests,
    },
    shell: boundModules.shell,
    ...(config.host ? { listen: { address: config.host, urlHost: urlHost(config.host) } } : {}), ...(password ? { password } : {}), passes: oil || executor.nativeConfigured() ? ['jobs', 'transfers', 'adl'] : ['transfers', 'adl'], drainMs: DRAIN_MS,
    views: {
      host: hostView,
      status: statusView,
      stateFields: asterPageState(executor),
      summary: { setInterval: (minutes: number) => summary.setInterval(minutes), sendNow: () => summary.sendNow() },
      feishuAlerts: { view: () => alertSettings.view(), save: (body: unknown) => alertSettings.save(body) },
      ...(logs ? { logs: (filter: 'all' | 'problems', before: number | null, limit: number) => logs.page({ filter, before, limit }) } : {}),
      dependencyHistory: query => dependencyHistory ? dependencyHistory.query(query) : unavailableHistory(dependencyHistoryError ?? '未打开', Date.now()),
      rollbackPreview: createRollbackPreviewView({ configPath, dataDir: dir, nativeConfigured: () => executor.nativeConfigured(), hyperliquidRegistered: () => hyperliquidRow() !== undefined,
        asterRegistered: () => venueRow('aster') !== undefined, bitgetRegistered: () => venueRow('bitget') !== undefined,
        // The DEX service's private live-keys.json is intentionally not read here; that check reports unknown.
        ...(dex ? { scalpView: async (signal?: AbortSignal) => {
          const answer = await dex.forward.page({ method: 'GET', path: 'scalp', query: [], noFetch: true }, signal);
          return answer.status === 200 ? answer.body : null;
        } } : {}) }),
      ...(updates ? { update: updates } : {}),
    },
    ...(importDir ? { imports: { submit: (body: unknown) => { guardModuleSwitch(body, modules ?? [], boundModules.probes); return submitImportRequest(importDir, body); }, latest: () => readImportResult(importDir),
      ...(socketPath !== undefined ? { legacyUpdate: () => legacyUpdateJob(importDir) } : {}) } } : {}),
    startedMessage: `ASTER 服务已启动（${config.pairs.length} 个配对，已启用 ${enabled} 个${oilText}）`,
    background: context => [
      (async () => {
        while (!context.stopped()) {
          try { readTokens.dueReminders(text => notifier.notify(text, 'read-token')); }
          catch (error) { process.stderr.write(`只读接口令牌到期提醒失败：${error instanceof Error ? error.message : String(error)}\n`); }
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
      (async () => {
        while (!context.stopped() && samples) {
          try { samples.record(executor.transferPairs()); samples.prune(); }
          catch (error) { process.stderr.write(`余额采样失败：${error instanceof Error ? error.message : String(error)}\n`); }
          await context.pause(SAMPLE_MS);
        }
      })(),
      ...streamed.map(accountId => runUserStream({
        client, credentials: byAddress.get(accountId)!, accountId, stopped: context.stopped, pause: context.pause, ...(connect ? { connect } : {}),
        push: (id, event) => { streams.onMessage(id); trading.push(id, event); }, onState: (connected, reason) => streams.onState(accountId, connected, reason),
      })),
      ...boundModules.run(context),
      ...(config.watch && secrets.watch ? [watchLoop(watch = createWatch({ config: config.watch, secret: secrets.watch, problem: context.notReady, ...(watchOptions?.fetchImpl ? { fetchImpl: watchOptions.fetchImpl } : {}), log: line => process.stderr.write(`${line}\n`) }), context, watchOptions)] : []),
    ],
    onStopping: (reason, detail) => {
      const text = reason === 'signal' ? '【服务停止】收到停止信号，正常退出' : `【服务异常停止】${detail || reason}。请查看服务日志和运行状态`;
      try { notifier.poll(); } catch { /* A failed event read must not suppress the stop alert. */ }
      try { notifier.notify(text, reason === 'signal' ? 'service-lifecycle' : 'service-fault'); } catch { /* best effort */ }
      // A beat or a version check in flight must not hold the stop for its timeout.
      watch?.abort();
      updates?.abort();
      boundModules.beginStop();
    },
    onStopped: async lateLeaseLoss => {
      // Events from the drain (an unknown transfer, an ADL batch) go out now rather than at the next start.
      try { notifier.poll(); } catch { /* best effort */ }
      if (lateLeaseLoss) {
        try { notifier.notify(`【停止期间写入租约失效】${lateLeaseLoss}`, 'service-fault'); } catch { /* best effort */ }
      }
      // 先排空 Apyx 买单与在途 STRC 对冲，确保停机撤单/故障告警赶在 notifier.flush() 前发出且数据库仍打开；
      // 全部停机清理步骤独立异常隔离，防止任一模块抛错跳过后续模块关闭与锁释放。
      await runIsolatedShutdownSteps([
        { label: 'apyx.drain', run: () => apyx?.drain() },
        { label: 'dailyReport.close', run: () => dailyReport.close() },
        {
          label: 'notifier.flush',
          run: () => Promise.race([
            Promise.allSettled([notifier.flush(), monitorOutbox?.flush()]),
            new Promise(resolve => setTimeout(resolve, FINAL_FLUSH_MS).unref()),
          ]),
        },
        ...(monitor ? [{ label: 'settleMonitor', run: () => settleMonitor(monitor) }] : []),
        { label: 'readTokens.flush', run: () => readTokens.flush() },
        { label: 'notifier.close', run: () => notifier.close() },
        { label: 'alertSettings.close', run: () => alertSettings.close() },
        { label: 'monitorOutbox.close', run: () => monitorOutbox?.close() },
        { label: 'summary.close', run: () => summary.close() },
        { label: 'samples.close', run: () => samples?.close() },
        { label: 'dependencyHistory.close', run: () => dependencyHistory?.close() },
        { label: 'closeMonitorStore', run: () => closeMonitorStore() },
        { label: 'asset.close', run: () => asset?.close() },
        { label: 'oilRules.close', run: () => oilRules?.close() },
        { label: 'oilPnl.close', run: () => oilPnl?.close() },
        { label: 'hynixBalance.close', run: () => hynixBalance?.close() },
        { label: 'optionsIv.close', run: () => optionsIv?.close() },
        { label: 'asterUnwind.close', run: () => asterUnwind.close() },
        { label: 'asterWick.drain', run: () => asterWick?.drain() },
        { label: 'locks.release', run: () => locks.release() },
        { label: 'stopCrossex', run: () => stopCrossex() },
        { label: 'stopOptions', run: () => stopOptions() },
        { label: 'releaseOil', run: () => releaseOil() },
        { label: 'closeLogs', run: () => closeLogs() },
      ]);
    },
  });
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
    process.stdout.write(`配置有效：${config.pairs.length} 个配对（${config.pairs.map(pair => pair.id).join('、') || '尚未导入'}），${secrets.accounts.size} 个账户，端口 ${config.port}，飞书${secrets.feishu ? '已配置' : '未配置'}，监听 127.0.0.1${config.host ? ` 与 ${urlHost(config.host)}` : ''}，登录密码${password ? '已设置' : '未设置'}，页面 ${app.assets.size} 个文件${oilSummary(config.oil)}${optionsSummary(config.options)}${monitorSummary(config.monitor)}${assetSummary(config.asset)}${crossexSummary(config.crossex)}${ondoSummary(config.ondo, secrets.ondo)}${asterWickSummary(config.asterWick)}${mevSummary(config.mev, secrets.mev)}${watchSummary(config.watch)}${config.disabledModules?.length ? `，已关闭的模块：${config.disabledModules.map(key => SWITCH_LABELS[key]).join('、')}（配置保留，不启动）` : ''}\n`);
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
  await startService({ config: activeConfig(config), configPath: values.config, modules: moduleStates(config as unknown as Json), secrets, dir, socketPath: values.socket, marketSocketPath, configBuild, app, ...(importDir ? { importDir } : {}), ...(password ? { password } : {}), news: {}, varScreener: {}, optionsIv: {}, apyx: {}, ...(config.varLighter === false || dexSocketPath === undefined ? {} : { dexSocketPath }) });
}

if (import.meta.main) main().catch(error => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
