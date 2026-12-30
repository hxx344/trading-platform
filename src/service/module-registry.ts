// Declarative service module manifest builder and fail-closed switch busy probes extracted from src/service/main.ts.
// Wraps optional default-on modules (optionsIv, fundingArb, tokenRegime, capYt, dailyReport, replay, analytics) with
// switch keys, shell visibility flags, and fail-closed busy probes without modifying strategy/collector directories.
import type { DatabaseSync } from 'node:sqlite';
import { apyxModule } from '../apyx/module.ts';
import type { assetModule as assetModuleFactory } from '../asset/module.ts';
import { capYtModule } from '../cap-yt/module.ts';
import { createAdlPools } from '../crossex/adl-pools.ts';
import { createPriceHistory, crossExModule } from '../crossex/module.ts';
import { dailyReportModule } from '../daily-report/module.ts';
import type { DailyReportService } from '../daily-report/service.ts';
import { dexModule } from '../dex/executor-module.ts';
import { exdivArbModule } from '../exdiv-arb/module.ts';
import { declareExecutorModule, type ExecutorModule } from '../executor-module.ts';
import type { Executor } from '../executor.ts';
import { fundingArbModule } from '../funding-arb/module.ts';
import { fundingBookModule } from '../fundingbook/module.ts';
import { goldoilModule } from '../goldoil/module.ts';
import { hynixModule } from '../hynix/module.ts';
import { readFundingRankingSnapshot } from '../market/funding-ranking-client.ts';
import type { MarketClient } from '../market/ipc.ts';
import { mevModule } from '../mev/module.ts';
import type { ModuleFallback, ModuleHttp, ModuleRoute } from '../module-routes.ts';
import { monitorModules } from '../monitor/module.ts';
import { nativeSpreadModule, variationalSessionModule } from '../native-spread/module.ts';
import { oilModule } from '../oil/module.ts';
import { OPTIONS_IV_HTTP_CONTRACT } from '../options/iv-http.ts';
import { optionsIvModule } from '../options/iv-module.ts';
import { OPTIONS_HTTP_CONTRACT } from '../options/module-http.ts';
import { optionsModule } from '../options/module.ts';
import type { NewsOptions } from '../news/feed.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';
import { tokenRegimeModule } from '../token-regime/module.ts';
import { onchainDiscountModule } from '../onchain-discount/module.ts';
import type { ServiceConfig } from './config.ts';
import type { DomainRuntimes } from './domain-assembly.ts';
import type { nativeSpreadExecution as nativeSpreadExecutionFn, verifyNativeSpreadExecution as verifyNativeSpreadExecutionFn } from './executor-capabilities.ts';
import type { ServiceModuleManifest } from './executor-modules.ts';
import type { NativeVenuesRuntime } from './native-accounts-assembly.ts';
import type { Notifier } from './feishu.ts';
import type { prepareObserverModules } from './observer-modules.ts';
import { oilSwitchBlockers, type OilRuntime } from './oil.ts';
import { optionsSwitchBlockers, type OptionsSupervisor } from './options.ts';

interface AlertStatusSnapshot {
  readonly storageAvailable: boolean;
  readonly storageError: string | null;
  readonly config: { readonly enabled: boolean };
}

/** Fail-closed busy probe for monitoring modules with configurable Feishu alerts. */
export function alertModuleSwitchBlockers(
  moduleLabel: string,
  pageHint: string,
  readAlerts: () => AlertStatusSnapshot | undefined,
): string[] {
  const view = readAlerts();
  if (!view) return [`${moduleLabel}告警状态不可读，无法确认是否有启用中的告警`];
  if (!view.storageAvailable) {
    return [`${moduleLabel}存储不可用（${view.storageError ?? '无法读取'}），无法确认是否有启用中的告警`];
  }
  if (view.config.enabled) {
    return [`${moduleLabel}飞书告警仍在启用中，请先在${pageHint}关闭告警后再停用`];
  }
  return [];
}

/** Fail-closed busy probe for AI daily report (running job, in-flight resend, or enabled daily schedule). */
export function dailyReportSwitchBlockers(
  service: Pick<DailyReportService, 'view'>,
  inFlightResends: () => number,
): string[] {
  const view = service.view();
  const reasons: string[] = [];
  if (!view.available) {
    reasons.push(`AI 每日汇报存储不可用（${view.storeError ?? '无法读取'}），无法确认是否有定时汇报或在途任务`);
    return reasons;
  }
  if (view.running) {
    const kind = view.running.trigger === 'scheduled' ? '定时' : '手动';
    reasons.push(`AI 每日汇报正在生成中（${kind}任务 ${view.running.reportDate}），请等待完成或先取消`);
  }
  const resends = inFlightResends();
  if (resends > 0) {
    reasons.push(`有 ${resends} 条日报正在重新推送飞书，请等待完成`);
  }
  if (view.settings.enabled) {
    reasons.push('AI 每日汇报定时任务仍在启用中，请先在「AI 每日汇报」页关闭定时汇报后再停用');
  }
  return reasons;
}

/** Fail-closed busy probe for offline replay simulation runs. */
export function replaySwitchBlockers(inFlightRuns: () => number): string[] {
  const active = inFlightRuns();
  return active > 0 ? [`有 ${active} 个离线回放模拟任务正在运行，请等待完成`] : [];
}

function wrapRouteInFlight(
  http: ModuleHttp,
  matches: (route: ModuleRoute) => boolean,
  onEnter: () => void,
  onLeave: () => void,
): ModuleHttp {
  return {
    ...http,
    routes: http.routes.map(route => matches(route) ? {
      ...route,
      async handle(request) {
        onEnter();
        try { return await route.handle(request); }
        finally { onLeave(); }
      },
    } : route),
  };
}

function disabledHttp(
  key: string,
  label: string,
  routes: ReadonlyArray<{ method: ModuleRoute['method']; path: ModuleRoute['path'] }>,
  fallbackPrefixes: readonly ModuleFallback['prefix'][] = [],
): ModuleHttp {
  const notFound = () => ({ status: 404, body: { code: 'not_found', message: `本服务已关闭${label}` } });
  return {
    key,
    enabled: () => false,
    routes: routes.map(route => ({ ...route, handle: notFound })),
    ...(fallbackPrefixes.length ? { fallbacks: fallbackPrefixes.map(prefix => ({ prefix, handle: notFound })) } : {}),
  };
}

const DAILY_REPORT_DISABLED_ROUTES: ReadonlyArray<{ method: ModuleRoute['method']; path: ModuleRoute['path'] }> = [
  { method: 'GET', path: '/api/daily-report' },
  { method: 'GET', path: /^\/api\/daily-report\/reports\/([0-9A-Za-z_-]{8,64})$/ },
  { method: 'POST', path: '/api/daily-report/run' },
  { method: 'POST', path: '/api/daily-report/cancel' },
  { method: 'POST', path: '/api/daily-report/settings' },
  { method: 'POST', path: '/api/daily-report/robot' },
  { method: 'POST', path: '/api/daily-report/robot/test' },
  { method: 'POST', path: '/api/daily-report/robot/remove' },
  { method: 'POST', path: /^\/api\/daily-report\/reports\/([0-9A-Za-z_-]{8,64})\/resend$/ },
];

const REPLAY_DISABLED_ROUTES: ReadonlyArray<{ method: ModuleRoute['method']; path: ModuleRoute['path'] }> = [
  { method: 'GET', path: '/api/replay/datasets' },
  { method: 'POST', path: '/api/replay/run' },
  { method: 'GET', path: '/api/replay/runs' },
  { method: 'GET', path: /^\/api\/replay\/runs\/([A-Za-z0-9_-]{4,64})$/ },
  { method: 'GET', path: /^\/api\/replay\/runs\/([A-Za-z0-9_-]{4,64})\/export$/ },
];

const ANALYTICS_DISABLED_ROUTES: ReadonlyArray<{ method: ModuleRoute['method']; path: ModuleRoute['path'] }> = [
  { method: 'GET', path: '/api/analytics/overview' },
  { method: 'GET', path: '/api/analytics/attribution' },
  { method: 'GET', path: '/api/analytics/execution' },
  { method: 'GET', path: '/api/analytics/export' },
  { method: 'GET', path: '/api/analytics/external-arb' },
  { method: 'POST', path: '/api/analytics/external-arb/sync' },
  { method: 'POST', path: '/api/analytics/external-arb/wallets' },
  { method: 'POST', path: '/api/analytics/external-arb/wallets/update' },
  { method: 'POST', path: '/api/analytics/external-arb/wallets/delete' },
];

export interface ModuleManifestInput {
  readonly config: ServiceConfig;
  readonly db: DatabaseSync;
  readonly executor: Executor;
  readonly oil?: OilRuntime;
  readonly options?: OptionsSupervisor;
  readonly marketClient?: MarketClient;
  readonly effectiveDexSocketPath?: string;
  readonly newsOptions?: NewsOptions;
  readonly varScreenerOptions?: VarScreenerOptions;
  readonly observation: ReturnType<typeof prepareObserverModules>;
  readonly venues: NativeVenuesRuntime;
  readonly domains: DomainRuntimes;
  readonly notifier: Pick<Notifier, 'notify' | 'notifyOnce'>;
  readonly log: (line: string) => void;
  /** Injected from src/service/main.ts so test/executor-modules.test.ts direct-import hooks remain active. */
  readonly nativeSpreadExecution: typeof nativeSpreadExecutionFn;
  readonly verifyNativeSpreadExecution: typeof verifyNativeSpreadExecutionFn;
  readonly assetModule: typeof assetModuleFactory;
}

export function buildServiceModuleManifest(input: ModuleManifestInput): ServiceModuleManifest {
  const {
    config, db, executor, oil, options, marketClient, effectiveDexSocketPath,
    newsOptions, varScreenerOptions, observation, venues, domains, notifier, log,
    nativeSpreadExecution, verifyNativeSpreadExecution, assetModule,
  } = input;

  const {
    dex, asset, monitor, oilRules, oilPnl, hynixCheck,
    oilViewSet, hynixViewSet, goldoilViewSet,
    mev, fundingbook, optionsIv, apyx, capYt, tokenRegime, onchainDiscount, fundingArb,
    exdivArb, crossEx, dailyReport, cockpit, replaySim, analytics,
  } = domains;

  const { modules: observers, varDirectory } = observation;
  const { monitor: monitorModule, fundingRanking } = monitorModules(
    monitor,
    marketClient ? signal => readFundingRankingSnapshot(marketClient, signal) : undefined,
  );
  const when = (active: unknown) => active ? 'required' : 'absent';
  const moduleNotifier = { notify: notifier.notify, notifyOnce: notifier.notifyOnce };
  const assetSession = asset?.variationalSession;

  let dailyReportResends = 0;
  const dailyReportBindings: ExecutorModule = dailyReport
    ? (() => {
      const base = dailyReportModule(dailyReport, log);
      return {
        ...base,
        http: base.http
          ? wrapRouteInFlight(
            base.http,
            route => route.method === 'POST' && route.path instanceof RegExp && route.path.source.includes('resend'),
            () => { dailyReportResends++; },
            () => { dailyReportResends = Math.max(0, dailyReportResends - 1); },
          )
          : undefined,
        switchKey: 'dailyReport',
        shell: { key: 'dailyReport', enabled: () => true },
        busy: () => dailyReportSwitchBlockers(dailyReport, () => dailyReportResends),
      };
    })()
    : {
      http: disabledHttp('dailyReport', 'AI 每日汇报', DAILY_REPORT_DISABLED_ROUTES, ['/api/daily-report/']),
      switchKey: 'dailyReport',
      shell: { key: 'dailyReport', enabled: () => false },
    };

  let inFlightReplayRuns = 0;
  const replayBindings: ExecutorModule = replaySim
    ? {
      ...replaySim.module,
      http: replaySim.module.http
        ? wrapRouteInFlight(
          replaySim.module.http,
          route => route.method === 'POST' && route.path === '/api/replay/run',
          () => { inFlightReplayRuns++; },
          () => { inFlightReplayRuns = Math.max(0, inFlightReplayRuns - 1); },
        )
        : undefined,
      switchKey: 'replay',
      shell: { key: 'replay', enabled: () => true },
      busy: () => replaySwitchBlockers(() => inFlightReplayRuns),
    }
    : {
      http: disabledHttp('replay', '历史回放', REPLAY_DISABLED_ROUTES),
      switchKey: 'replay',
      shell: { key: 'replay', enabled: () => false },
    };

  const analyticsBindings: ExecutorModule = analytics
    ? {
      ...analytics.module,
      switchKey: 'analytics',
      shell: { key: 'analytics', enabled: () => true },
      busy: () => analytics.busy(),
    }
    : {
      http: disabledHttp('analytics', '绩效归因', ANALYTICS_DISABLED_ROUTES),
      switchKey: 'analytics',
      shell: { key: 'analytics', enabled: () => false },
    };

  const optionsIvBase = optionsIvModule(optionsIv && {
    views: optionsIv.views, loop: optionsIv.loop, abort: optionsIv.abort,
  });
  const capYtBase = capYtModule(capYt && { views: capYt.views, loop: capYt.loop, shutdown: capYt.shutdown });
  const tokenRegimeBase = tokenRegimeModule(tokenRegime && { views: tokenRegime.views, loop: tokenRegime.loop, shutdown: tokenRegime.shutdown });
  const onchainDiscountBase = onchainDiscountModule(onchainDiscount && { views: onchainDiscount.views, loop: onchainDiscount.loop, shutdown: onchainDiscount.shutdown });
  const fundingArbBase = fundingArbModule(fundingArb && { views: fundingArb.views, loop: fundingArb.loop, shutdown: fundingArb.shutdown });

  const newsLifecycle = when(config.news !== false && newsOptions);
  const varScreenerLifecycle = when(config.varScreener !== false && varScreenerOptions);
  const crossExLifecycle = when(crossEx);
  const optionsIvLifecycle = when(optionsIv);
  const apyxLifecycle = when(apyx);
  const capYtLifecycle = when(capYt);
  const tokenRegimeLifecycle = when(tokenRegime);
  const onchainDiscountLifecycle = when(onchainDiscount);
  const fundingArbLifecycle = when(fundingArb);
  const exdivArbLifecycle = when(exdivArb);
  const dailyReportLifecycle = when(dailyReport);

  return {
    oil: declareExecutorModule('executor',
      { http: 'oil', configKey: 'oil', switchKey: 'oil', shell: 'oil', run: when(config.oil), busy: when(config.oil) },
      oilModule(oil && {
        markets: { market: oil.market, hynix: oil.hynix, goldoil: oil.goldoil },
        views: oilViewSet!,
        busy: () => oilSwitchBlockers(
          executor,
          db,
          oilRules,
          () => [
            ...(apyx ? apyx.busy() : []),
            ...(exdivArb ? exdivArb.oilSwitchBlockers() : []),
          ],
        ),
        rules: oilRules && { tick: oilRules.tick, notices: oilRules.notices, noticeSent: oilRules.noticeSent },
        pnl: oilPnl && { sample: oilPnl.sample, syncLedgers: oilPnl.syncLedgers },
        hynixCheck,
        log,
        notifyRuleBlocked: (key, text) => notifier.notifyOnce(key, text, 'rules-blocked'),
      }),
    ),
    hynix: declareExecutorModule('executor', { http: 'hynix' }, hynixModule(hynixViewSet)),
    goldoil: declareExecutorModule('executor', { http: 'goldoil' }, goldoilModule(goldoilViewSet)),
    native: declareExecutorModule('executor',
      { http: 'nativeSpread', shell: 'nativeSpread', run: 'required' },
      nativeSpreadModule(verifyNativeSpreadExecution(nativeSpreadExecution(executor)), {
        variational: {
          tradingView: venues.variationalSession.tradingView,
          update: venues.variationalSession.update,
          refreshNow: venues.variationalSession.refreshNow,
          remove: venues.variationalSession.remove,
        },
        hyperliquid: {
          view: venues.hyperliquidAccount.view,
          update: venues.hyperliquidAccount.update,
          remove: venues.hyperliquidAccount.remove,
        },
        venueAccounts: {
          okx: venues.okxAccountHandler,
          aster: { view: venues.asterAccount.view, update: venues.asterAccount.update, remove: venues.asterAccount.remove },
          bitget: { view: venues.bitgetAccount.view, update: venues.bitgetAccount.update, remove: venues.bitgetAccount.remove },
          gate: { view: venues.gateAccount.view, update: venues.gateAccount.update, remove: venues.gateAccount.remove },
          lighter: { view: venues.lighterAccount.view, update: venues.lighterAccount.update, remove: venues.lighterAccount.remove },
          'rh-lighter': { view: venues.rhLighterAccount.view, update: venues.rhLighterAccount.update, remove: venues.rhLighterAccount.remove },
          'hl-xyz': { view: venues.hlXyzAccount.view, update: venues.hlXyzAccount.update, remove: venues.hlXyzAccount.remove },
        },
        cexAccounts: venues.cexAccountsView,
        nativeBases: () => varDirectory?.nativeBases(),
        details: venues.nativeDetails,
        funding: venues.nativeFunding,
        markSessionDisconnected: async () => asset?.markSharedVariationalDisconnected?.(),
      }),
    ),
    variationalSession: declareExecutorModule('executor', { run: 'required', beginStop: 'required' },
      variationalSessionModule({ loop: venues.variationalSession.loop, stop: venues.stopAllAccounts }, log)),
    monitor: declareExecutorModule('executor', {
      http: { key: 'monitor', fallbackOnly: true }, configKey: 'monitor', switchKey: 'monitor', shell: 'monitor',
      run: when(monitor), beginStop: when(monitor),
    }, monitorModule),
    fundingRanking: declareExecutorModule('executor', monitor?.perpetual ? { http: 'fundingRanking' } : {}, fundingRanking),
    asset: declareExecutorModule('executor',
      { http: 'asset', configKey: 'asset', switchKey: 'asset', shell: 'asset', run: when(asset), beginStop: when(asset) },
      assetModule(asset && {
        state: asset.state, ledger: asset.ledger, history: asset.history, dailyChanges: asset.dailyChanges,
        withdrawals: asset.withdrawals, cashFlows: asset.cashFlows, period: asset.period, positions: asset.positions, fills: asset.fills,
        spotShield: asset.spotShield,
        editAsset: asset.editAsset, editFx: asset.editFx, saveWithdrawal: asset.saveWithdrawal, deleteWithdrawal: asset.deleteWithdrawal,
        saveCashFlow: asset.saveCashFlow, importSource: asset.importSource, sync: asset.sync, connect: asset.connect,
        disconnect: asset.disconnect, saveAsterAccount: asset.saveAsterAccount, deleteAsterAccount: asset.deleteAsterAccount,
        saveEvmKey: asset.saveEvmKey, deleteEvmKey: asset.deleteEvmKey, addEvmWallet: asset.addEvmWallet,
        editEvmWallet: asset.editEvmWallet, deleteEvmWallet: asset.deleteEvmWallet, refreshEvmWallets: asset.refreshEvmWallets,
        variationalSession: assetSession && {
          view: assetSession.view, update: assetSession.update, refreshNow: assetSession.refreshNow, remove: assetSession.remove,
        },
      }, log),
    ),
    options: declareExecutorModule('executor', {
      http: OPTIONS_HTTP_CONTRACT, configKey: 'options', switchKey: 'options', shell: 'options',
      run: when(config.options), beginStop: when(config.options), busy: when(config.options),
    }, optionsModule(options && {
      views: options.views, loop: options.loop, abort: options.abort, busy: () => optionsSwitchBlockers(options),
    }, moduleNotifier)),
    optionsIv: declareExecutorModule('executor', {
      http: OPTIONS_IV_HTTP_CONTRACT, switchKey: 'optionsIv', shell: 'optionsIv',
      run: optionsIvLifecycle, beginStop: optionsIvLifecycle, busy: optionsIvLifecycle,
    }, {
      ...optionsIvBase,
      switchKey: 'optionsIv',
      ...(optionsIv ? {
        busy: () => alertModuleSwitchBlockers('Deribit 期权 IV 监控', '「期权 → IV 监控」页', () => optionsIv.monitor.alertsView()),
      } : {}),
    }),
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
      fundingBookModule({ views: fundingbook.views, loop: fundingbook.loop, shutdown: fundingbook.shutdown }, asset ? { positions: opts => asset.positions(opts) } : {})),
    apyx: declareExecutorModule('executor', { http: 'apyx', shell: 'apyx', run: apyxLifecycle, beginStop: apyxLifecycle },
      apyxModule(apyx && { views: apyx.views, loop: apyx.loop, shutdown: apyx.shutdown })),
    capYt: declareExecutorModule('executor', {
      http: 'capYt', switchKey: 'capYt', shell: 'capYt',
      run: capYtLifecycle, beginStop: capYtLifecycle, busy: capYtLifecycle,
    }, {
      ...capYtBase,
      switchKey: 'capYt',
      ...(capYt ? {
        busy: () => alertModuleSwitchBlockers('Cap YT 监控', '「Cap YT」页', () => capYt.views.alertsView?.()),
      } : {}),
    }),
    tokenRegime: declareExecutorModule('executor', {
      http: 'tokenRegime', switchKey: 'tokenRegime', shell: 'tokenRegime',
      run: tokenRegimeLifecycle, beginStop: tokenRegimeLifecycle, busy: tokenRegimeLifecycle,
    }, {
      ...tokenRegimeBase,
      switchKey: 'tokenRegime',
      ...(tokenRegime ? {
        busy: () => alertModuleSwitchBlockers('币种阶段研判', '「币种阶段研判」页', () => tokenRegime.views.alertsView()),
      } : {}),
    }),
    onchainDiscount: declareExecutorModule('executor', {
      http: 'onchainDiscount', switchKey: 'onchainDiscount', shell: 'onchainDiscount',
      run: onchainDiscountLifecycle, beginStop: onchainDiscountLifecycle, busy: onchainDiscountLifecycle,
    }, {
      ...onchainDiscountBase,
      switchKey: 'onchainDiscount',
      ...(onchainDiscount ? {
        busy: () => alertModuleSwitchBlockers('链上折价与超发监控', '「链上折价与超发监控」页', () => onchainDiscount.views.alertsView()),
      } : {}),
    }),
    fundingArb: declareExecutorModule('executor', {
      http: 'fundingArb', switchKey: 'fundingArb', shell: 'fundingArb',
      run: fundingArbLifecycle, beginStop: fundingArbLifecycle, busy: fundingArbLifecycle,
    }, {
      ...fundingArbBase,
      switchKey: 'fundingArb',
      ...(fundingArb ? {
        busy: () => alertModuleSwitchBlockers('跨所资金费套利监控', '「资金费套利」页', () => fundingArb.views.alertsView()),
      } : {}),
    }),
    crossExKoru: declareExecutorModule('executor', {
      http: 'crossExKoru', configKey: 'crossExKoru', switchKey: 'crossExKoru', shell: 'crossExKoru',
      run: crossExLifecycle, beginStop: crossExLifecycle, busy: crossExLifecycle,
    }, crossExModule(crossEx, undefined, createAdlPools(), createPriceHistory())),
    exdivArb: declareExecutorModule('executor', {
      http: 'exdivArb', shell: 'exdivArb', run: exdivArbLifecycle, beginStop: exdivArbLifecycle,
    }, exdivArbModule(exdivArb)),
    dailyReport: declareExecutorModule('executor', {
      http: 'dailyReport', switchKey: 'dailyReport', shell: 'dailyReport',
      run: dailyReportLifecycle, beginStop: dailyReportLifecycle, busy: dailyReportLifecycle,
    }, dailyReportBindings),
    cockpit: declareExecutorModule('executor', { http: 'cockpit', run: 'required', beginStop: 'required' }, cockpit.module),
    replay: declareExecutorModule('executor', {
      http: 'replay', switchKey: 'replay', shell: 'replay', busy: when(replaySim),
    }, replayBindings),
    analytics: declareExecutorModule('executor', {
      http: 'analytics', switchKey: 'analytics', shell: 'analytics',
      run: when(analytics), beginStop: when(analytics), busy: when(analytics),
    }, analyticsBindings),
  } satisfies ServiceModuleManifest;
}
