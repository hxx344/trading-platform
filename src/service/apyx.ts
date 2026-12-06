// Apyx 独立监控、CoW Swap 实盘执行与 apyUSD 单块循环贷模块接入执行服务（docs/apyx.md）。
// - 只读监控写 apyx.sqlite；CoW 执行写 apyx-exec.sqlite 与 apyx-wallet.json；循环贷写 apyx-flash-loop.sqlite 与 apyx-flash-loop-wallet.json；
// - 任一执行库打开失败仅独立 fail-closed 降级该执行面并告警，绝不影响只读监控、另一执行引擎与主服务启动；
// - CoW 执行引擎与循环贷执行引擎双向共享 peerBusySymbols（L205 STRCUSDT 互斥）与 otherWallets（热钱包互斥）。
import type { AccountBinding } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import { APYX_HEDGE_SYMBOL } from '../apyx/contracts.ts';
import { ApyxExecEngine, type ApyxExecEngineDeps } from '../apyx/exec-engine.ts';
import { sanitizeExecError } from '../apyx/exec-types.ts';
import { createApyxFeed, type ApyxFeedOptions, type ApyxLoopContext } from '../apyx/feed.ts';
import { ApyxFlashLoopEngine, type ApyxFlashLoopEngineDeps } from '../apyx/flash-loop-engine.ts';
import { sanitizeFlashLoopError } from '../apyx/flash-loop-types.ts';
import type { ApyxViews } from '../apyx/http.ts';

export interface ApyxServiceOptions extends Omit<ApyxFeedOptions, 'dir' | 'log' | 'fastPollActive'> {
  enableExec?: boolean;
  enableFlashLoop?: boolean;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  otherWallets?: () => readonly string[];
  readLocalL205?: () => ReadonlyMap<string, string>;
  peerBusySymbols?: () => ReadonlySet<string>;
  execOverrides?: Partial<Pick<
    ApyxExecEngineDeps,
    'cowClient' | 'createRpcClient' | 'fetchImpl' | 'sleep' | 'cancelGraceMs' | 'autoResumeMaxAttempts' | 'autoResumeMaxWaitMs' | 'autoResumeBackoffMs'
  >>;
  flashLoopOverrides?: Partial<Pick<
    ApyxFlashLoopEngineDeps,
    'createRpcClient' | 'fetchImpl' | 'sleep' | 'WebSocketImpl' | 'directQuote' | 'paraswapBaseUrl' | 'pendleBaseUrl' | 'getEthPriceUsd' | 'autoResumeMaxAttempts' | 'autoResumeMaxWaitMs' | 'autoResumeBackoffMs'
  >>;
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
  flashLoop?: ApyxFlashLoopEngine;
  busy(): string[];
  busySymbols(): ReadonlySet<string>;
  walletAddress(): string | null;
  tradingAddress(): string | null;
  walletAddresses(): string[];
  loop(context: ApyxLoopContext): Promise<void>;
  shutdown(): void;
  drain(): Promise<void>;
  close(): void;
}

function mergeSymbolSets(...sets: Array<ReadonlySet<string> | undefined>): ReadonlySet<string> {
  const out = new Set<string>();
  for (const s of sets) {
    if (!s) continue;
    for (const sym of s) out.add(sym);
  }
  return out;
}

export function openApyx(dir: string, options: ApyxServiceOptions, hooks: Hooks): ApyxManager {
  const {
    enableExec = true,
    enableFlashLoop = enableExec,
    binance,
    binanceBinding,
    otherWallets,
    readLocalL205,
    peerBusySymbols,
    execOverrides,
    flashLoopOverrides,
    ...feedOpts
  } = options;

  let exec: ApyxExecEngine | undefined;
  let execError: string | null = null;
  let flashLoop: ApyxFlashLoopEngine | undefined;
  let flashLoopError: string | null = null;

  const execBusySymbols = (): ReadonlySet<string> => (
    exec ? exec.busySymbols() : (execError ? new Set([APYX_HEDGE_SYMBOL]) : new Set())
  );
  const flashLoopBusySymbols = (): ReadonlySet<string> => (
    flashLoop ? flashLoop.busySymbols() : (flashLoopError ? new Set([APYX_HEDGE_SYMBOL]) : new Set())
  );
  const execWalletList = (): string[] => {
    const out: string[] = [];
    const w = exec?.walletAddress();
    const t = exec?.tradingAddress();
    if (w) out.push(w);
    if (t && t !== w) out.push(t);
    return out;
  };
  const flashLoopWalletList = (): string[] => (flashLoop ? flashLoop.walletAddresses() : []);

  const feed = createApyxFeed({
    dir,
    ...feedOpts,
    fastPollActive: () => Boolean(exec?.isHighFreqNeeded() || flashLoop?.isHighFreqNeeded()),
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
        otherWallets: () => [...(otherWallets?.() ?? []), ...flashLoopWalletList()],
        readLocalL205,
        peerBusySymbols: () => mergeSymbolSets(peerBusySymbols?.(), flashLoopBusySymbols()),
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

  if (enableFlashLoop) {
    try {
      flashLoop = new ApyxFlashLoopEngine({
        dataDir: dir,
        getMonitorSnapshot: () => feed.view({ touch: false }),
        binance,
        binanceBinding,
        otherWallets: () => [...(otherWallets?.() ?? []), ...execWalletList()],
        readLocalL205,
        peerBusySymbols: () => mergeSymbolSets(peerBusySymbols?.(), execBusySymbols()),
        now: feedOpts.now,
        onWakeFeed: () => feed.wake(),
        onAlert: hooks.notify,
        log: line => hooks.log(`[apyx-flash-loop] ${line}`),
        ...flashLoopOverrides,
      });
    } catch (error) {
      flashLoopError = `Apyx 循环贷状态库初始化失败（仅降级循环贷执行面，监控与 CoW 照常运行）：${sanitizeFlashLoopError(error)}`;
      hooks.log(flashLoopError);
      hooks.notify?.('apyx-fault', `【Apyx 循环贷不可用】${flashLoopError}`);
      flashLoop = undefined;
    }
  }

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    feed.close();
    exec?.close();
    flashLoop?.close();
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
      flashLoop,
      flashLoopError,
    },
    exec,
    flashLoop,
    // fail-closed：任一执行库初始化失败时仍阻断 oil 停用与同账户 STRCUSDT L205 冲突
    busy: () => [
      ...(exec ? exec.busy() : (execError ? [execError] : [])),
      ...(flashLoop ? flashLoop.busy() : (flashLoopError ? [flashLoopError] : [])),
    ],
    busySymbols: () => mergeSymbolSets(execBusySymbols(), flashLoopBusySymbols()),
    walletAddress: () => exec ? exec.walletAddress() : null,
    tradingAddress: () => exec ? exec.tradingAddress() : null,
    walletAddresses: () => [...new Set([...execWalletList(), ...flashLoopWalletList()])],
    shutdown(): void {
      feed.shutdown();
      exec?.shutdown();
      flashLoop?.shutdown();
    },
    async drain(): Promise<void> {
      feed.shutdown();
      await Promise.all([
        exec ? exec.drain() : Promise.resolve(),
        flashLoop ? flashLoop.drain() : Promise.resolve(),
      ]);
      close();
    },
    async loop(context: ApyxLoopContext): Promise<void> {
      // 不在 loop 退出时提前关闭 SQLite，留给 onStopped -> drain() 在撤单与对冲排空完成后统一 close()
      await Promise.all([
        feed.loop(context),
        exec ? exec.loop(context) : Promise.resolve(),
        flashLoop ? flashLoop.loop(context) : Promise.resolve(),
      ]);
    },
    close,
  };
}
