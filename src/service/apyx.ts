// Apyx 独立监控与 CoW Swap 实盘执行模块接入执行服务（docs/apyx.md）。
// - 只读监控写 apyx.sqlite；实盘执行写独立库 apyx-exec.sqlite 与 0o600 热钱包文件 apyx-wallet.json；
// - 若 apyx-exec.sqlite 打开失败，仅降级停用执行面并告警，绝不影响只读监控与主服务启动。
import type { AccountBinding } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import { APYX_HEDGE_SYMBOL } from '../apyx/contracts.ts';
import { ApyxExecEngine, type ApyxExecEngineDeps } from '../apyx/exec-engine.ts';
import { sanitizeExecError } from '../apyx/exec-types.ts';
import { createApyxFeed, type ApyxFeedOptions, type ApyxLoopContext } from '../apyx/feed.ts';
import type { ApyxViews } from '../apyx/http.ts';

export interface ApyxServiceOptions extends Omit<ApyxFeedOptions, 'dir' | 'log' | 'fastPollActive'> {
  enableExec?: boolean;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  otherWallets?: () => readonly string[];
  readLocalL205?: () => ReadonlyMap<string, string>;
  peerBusySymbols?: () => ReadonlySet<string>;
  execOverrides?: Partial<Pick<ApyxExecEngineDeps, 'cowClient' | 'createRpcClient' | 'fetchImpl' | 'sleep' | 'cancelGraceMs'>>;
}

interface Hooks {
  log: (line: string) => void;
  notify?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  monitorRobotName?: string | null;
  monitorNotify?: (text: string) => boolean;
  monitorSendTest?: (text: string) => Promise<void>;
}

export interface ApyxManager {
  views: ApyxViews;
  exec?: ApyxExecEngine;
  busy(): string[];
  busySymbols(): ReadonlySet<string>;
  walletAddress(): string | null;
  tradingAddress(): string | null;
  loop(context: ApyxLoopContext): Promise<void>;
  shutdown(): void;
  drain(): Promise<void>;
  close(): void;
}

export function openApyx(dir: string, options: ApyxServiceOptions, hooks: Hooks): ApyxManager {
  const {
    enableExec = true,
    binance,
    binanceBinding,
    otherWallets,
    readLocalL205,
    peerBusySymbols,
    execOverrides,
    ...feedOpts
  } = options;

  let exec: ApyxExecEngine | undefined;
  let execError: string | null = null;

  const feed = createApyxFeed({
    dir,
    ...feedOpts,
    fastPollActive: () => Boolean(exec?.isHighFreqNeeded()),
    alertRobotName: hooks.monitorRobotName ?? null,
    alertNotify: hooks.monitorNotify,
    alertSendTest: hooks.monitorSendTest,
    log: hooks.log,
  });

  if (enableExec) {
    try {
      exec = new ApyxExecEngine({
        dataDir: dir,
        getMonitorSnapshot: () => feed.view({ touch: false }),
        binance,
        binanceBinding,
        otherWallets,
        readLocalL205,
        peerBusySymbols,
        now: feedOpts.now,
        onWakeFeed: () => feed.wake(),
        onAlert: hooks.notify,
        log: line => hooks.log(`[apyx-exec] ${line}`),
        ...execOverrides,
      });
    } catch (error) {
      execError = `Apyx 执行状态库初始化失败（仅降级执行面，只读监控照常运行）：${sanitizeExecError(error)}`;
      hooks.log(execError);
      hooks.notify?.('apyx-fault', `【Apyx 执行不可用】${execError}`);
      exec = undefined;
    }
  }

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    feed.close();
    exec?.close();
  };

  return {
    views: {
      view: opts => feed.view(opts),
      history: range => feed.history(range),
      refresh: async signal => {
        const res = await feed.refreshNow(signal);
        if (res.refreshed && exec) {
          await exec.refreshOnchainNow(signal).catch(() => undefined);
        }
        return res;
      },
      alertsView: () => feed.alertsView(),
      saveAlerts: body => feed.saveAlerts(body),
      testAlert: () => feed.testAlert(),
      exec,
      execError,
    },
    exec,
    // fail-closed：执行库初始化失败时仍阻断 oil 停用与同账户 STRCUSDT L205 冲突
    busy: () => exec ? exec.busy() : (execError ? [execError] : []),
    busySymbols: () => exec ? exec.busySymbols() : (execError ? new Set([APYX_HEDGE_SYMBOL]) : new Set()),
    walletAddress: () => exec ? exec.walletAddress() : null,
    tradingAddress: () => exec ? exec.tradingAddress() : null,
    shutdown(): void {
      feed.shutdown();
      exec?.shutdown();
    },
    async drain(): Promise<void> {
      feed.shutdown();
      if (exec) await exec.drain();
      close();
    },
    async loop(context: ApyxLoopContext): Promise<void> {
      // 不在 loop 退出时提前关闭 SQLite，留给 onStopped -> drain() 在撤单与对冲排空完成后统一 close()
      await Promise.all([
        feed.loop(context),
        exec ? exec.loop(context) : Promise.resolve(),
      ]);
    },
    close,
  };
}
