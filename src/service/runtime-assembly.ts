// Runtime shell wiring, background loops, and install-restart probe for src/service/main.ts.
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AiRunner } from '../ai/agy-runner.ts';
import type { AsterClient } from '../aster/client.ts';
import type { AccountBinding } from '../contracts.ts';
import type { PasswordHash } from '../login-password.ts';
import type { NewsOptions } from '../news/feed.ts';
import type { runExecutor } from '../runtime.ts';
import type { VarScreenerOptions } from '../var-screener/feed.ts';
import type { VariationalFetcher } from '../vendor/variational-market.mjs';
import type { WebApp } from '../web-assets.ts';
import type { createAlertInfra } from './alerts-assembly.ts';
import type { ApyxServiceOptions } from './apyx.ts';
import type { CapYtServiceOptions } from './cap-yt.ts';
import type { ServiceConfig, ServiceSecrets } from './config.ts';
import type { DomainRuntimes } from './domain-assembly.ts';
import type { ExDivArbServiceOptions } from './exdiv-arb.ts';
import type { FundingArbServiceOptions } from './funding-arb.ts';
import { HEALTH_TICK_MS } from './health-watch.ts';
import type { MevOptions } from './mev.ts';
import type { ModuleState } from './module-switch.ts';
import { monitorStatus } from './monitor.ts';
import type { OptionsIvServiceOptions } from './options-iv.ts';
import type { SocketLike } from './stream.ts';
import type { TokenRegimeServiceOptions } from './token-regime.ts';
import type { OnchainDiscountServiceOptions } from './onchain-discount.ts';
import type { createServiceUpdates, UpdateFetch } from './update.ts';
import { createWatch, watchLoop, type Watch } from './watch.ts';

const NOTIFY_MS = 2_000;
export const KEY_ROTATION_CHECK_MS = 60_000;
const SUMMARY_TICK_MS = 5_000;
/** How often the update loop looks whether a version check is due (update.ts decides). */
const UPDATE_TICK_MS = 15_000;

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
  /** Top 100 链上折价与「砸盘 vs 超发」监控（docs/onchain-discount.md）；不给就不连。命令行入口默认开启。 */
  onchainDiscount?: OnchainDiscountServiceOptions;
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
}

type BackgroundContext = Parameters<NonNullable<Parameters<typeof runExecutor>[0]['background']>>[0];

export function buildServiceStatusView(deps: {
  config: ServiceConfig;
  domains: DomainRuntimes;
  client: AsterClient;
  alerts: ReturnType<typeof createAlertInfra>;
  getWatch: () => Watch | null;
  modules?: ModuleState[];
  importDir?: string;
}): () => Record<string, unknown> {
  const { config, domains, client, alerts, getWatch, modules, importDir } = deps;
  return () => {
    const watch = getWatch();
    return {
      dependencies: domains.health.view(),
      budget: client.requestBudget.state(),
      feishu: alerts.notifier.status(),
      summary: alerts.summary.status(),
      ...(watch ? { watch: watch.status() } : {}),
      ...(modules && importDir ? { modules } : {}),
      ...(config.monitor ? {
        monitor: {
          available: domains.monitor !== null,
          error: domains.monitorError,
          ...(domains.monitor ? monitorStatus(domains.monitor) : { anthropic: null, oil: null, goldoil: null, hynix: null, perpetual: null }),
        },
      } : {}),
    };
  };
}

export function buildServiceBackgroundTasks(deps: {
  config: ServiceConfig;
  secrets: ServiceSecrets;
  domains: DomainRuntimes;
  alerts: ReturnType<typeof createAlertInfra>;
  updates?: ReturnType<typeof createServiceUpdates>;
  runBoundModules: (context: BackgroundContext) => Promise<void>[];
  watchOptions?: StartOptions['watchOptions'];
  setWatch: (watch: Watch) => void;
  log: (line: string) => void;
}): (context: BackgroundContext) => Promise<void>[] {
  const { config, secrets, domains, alerts, updates, runBoundModules, watchOptions, setWatch, log } = deps;
  return context => [
    (async () => {
      let lastKeyRotationCheckAt = -Infinity;
      while (!context.stopped()) {
        try { domains.readTokens.dueReminders(text => alerts.notifier.notify(text, 'read-token')); }
        catch (error) { log(`只读接口令牌到期提醒失败：${error instanceof Error ? error.message : String(error)}`); }
        const checkNow = Date.now();
        if (checkNow - lastKeyRotationCheckAt >= KEY_ROTATION_CHECK_MS || checkNow < lastKeyRotationCheckAt) {
          lastKeyRotationCheckAt = checkNow;
          try { domains.security.keyRotation.dueReminders(text => alerts.notifier.notify(text, 'key-rotation')); }
          catch (error) { log(`密钥轮换提醒失败：${error instanceof Error ? error.message : String(error)}`); }
        }
        try { alerts.notifier.poll(); }
        catch (error) { log(`告警巡检失败：${error instanceof Error ? error.message : String(error)}`); }
        try { await alerts.notifier.flush(); }
        catch (error) { log(`告警队列发送失败：${error instanceof Error ? error.message : String(error)}`); }
        try { await alerts.monitorOutbox?.flush(); }
        catch (error) { log(`行情告警发送失败：${error instanceof Error ? error.message : String(error)}`); }
        await context.pause(NOTIFY_MS);
      }
    })(),
    ...(updates ? [(async () => {
      while (!context.stopped()) {
        try { await updates.tick(); }
        catch (error) { log(`检查新版本出错：${error instanceof Error ? error.message : String(error)}`); }
        await context.pause(UPDATE_TICK_MS);
      }
    })()] : []),
    (async () => {
      while (!context.stopped()) {
        try { await domains.health.tick(); }
        catch (error) { log(`依赖健康检查出错：${error instanceof Error ? error.message : String(error)}`); }
        await context.pause(HEALTH_TICK_MS);
      }
    })(),
    (async () => {
      while (!context.stopped()) {
        try { await alerts.summary.tick(); }
        catch (error) { log(`定时运行摘要出错：${error instanceof Error ? error.message : String(error)}`); }
        await context.pause(SUMMARY_TICK_MS);
      }
    })(),
    ...domains.obs.background(context),
    ...runBoundModules(context),
    ...(config.watch && secrets.watch ? [(() => {
      const created = createWatch({
        config: config.watch,
        secret: secrets.watch,
        problem: context.notReady,
        ...(watchOptions?.fetchImpl ? { fetchImpl: watchOptions.fetchImpl } : {}),
        log,
      });
      setWatch(created);
      return watchLoop(created, context, watchOptions);
    })()] : []),
  ];
}

/** 只读探测是否处于单进程在线更新或分进程 install.sh 切版重启中（不写盘、异常时保守返回 false）。 */
export function detectInstallRestartSignal(updates: { status(): { pending: { stale?: boolean } | null; job: { phase?: string } | null } } | undefined): boolean {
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
