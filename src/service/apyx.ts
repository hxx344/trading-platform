// Apyx 独立监控、CoW Swap 实盘执行与 apyUSD 单块循环贷模块接入执行服务（docs/apyx.md）。
// - 只读监控写 apyx.sqlite；CoW 执行写 apyx-exec.sqlite 与 apyx-wallet.json；循环贷写 apyx-flash-loop.sqlite 与 apyx-flash-loop-wallet.json；
// - 任一执行库打开失败仅独立 fail-closed 降级该执行面并告警，绝不影响只读监控、另一执行引擎与主服务启动；
// - CoW 执行引擎与循环贷执行引擎通过共享 ApyxL205Coordinator 协调同账户 STRCUSDT 子账本与串行对冲队列，并双向共享 otherWallets（热钱包互斥）。
import type { AccountBinding } from '../contracts.ts';
import type { VenueConnector } from '../connector.ts';
import type { FeishuCard } from './feishu-card.ts';
import { APYX_HEDGE_SYMBOL } from '../apyx/contracts.ts';
import { ApyxExecEngine, type ApyxExecEngineDeps } from '../apyx/exec-engine.ts';
import { sanitizeExecError } from '../apyx/exec-types.ts';
import { createApyxFeed, type ApyxFeedOptions, type ApyxLoopContext } from '../apyx/feed.ts';
import { ApyxFlashLoopEngine, type ApyxFlashLoopEngineDeps } from '../apyx/flash-loop-engine.ts';
import { sanitizeFlashLoopError } from '../apyx/flash-loop-types.ts';
import { flashLoopOperatorAddress, flashLoopVaultAddress, readFlashLoopWallet } from '../apyx/flash-loop-wallet.ts';
import { closeSharedKeepAlivePool } from '../apyx/http-pool.ts';
import type { ApyxViews } from '../apyx/http.ts';
import { createApyxL205Coordinator, type ApyxL205Coordinator, type ApyxL205QuotaCheckInput, type ApyxL205QuotaCheckResult } from '../apyx/l205-coordinator.ts';
import { readApyxWallet, walletOperatorAddress, walletTradingAddress } from '../apyx/wallet.ts';

const ETH_QUOTE_VENUE_PRIORITY = new Map<string, number>([
  ['binance', 0],
  ['okx', 1],
  ['bybit', 2],
  ['hyperliquid', 3],
  ['lighter', 4],
  ['gate', 5],
  ['bitget', 6],
]);

export interface LiveEthQuoteInput {
  exchange?: string;
  symbol?: string;
  base?: string;
  displayBase?: string | null;
  rawBase?: string | null;
  bid?: number | string | null;
  ask?: number | string | null;
  mark?: number | string | null;
  delisting?: boolean | null;
}

/** 从永续行情快照提取实时 ETH/USD 参考价（S4：消除循环贷路由比价硬编码 $2,500）。 */
export function resolveLiveEthPriceUsd(quotes: readonly LiveEthQuoteInput[]): number | null {
  let best: { priority: number; price: number } | null = null;
  const toPos = (v: unknown): number | null => {
    const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() ? Number(v.trim()) : NaN);
    return Number.isFinite(n) && n > 100 && n < 1_000_000 ? n : null;
  };
  for (const q of quotes) {
    if (q.delisting === true) continue;
    const bases = [q.base, q.displayBase, q.rawBase].map(s => (typeof s === 'string' ? s.trim().toUpperCase() : ''));
    const sym = typeof q.symbol === 'string' ? q.symbol.trim().toUpperCase() : '';
    const isEth = bases.some(b => b === 'ETH') || /^ETH(?:[-_/]?(?:USDT|USDC|USD|PERP))?$/.test(sym);
    if (!isEth) continue;
    const mark = toPos(q.mark);
    const bid = toPos(q.bid);
    const ask = toPos(q.ask);
    const price = mark ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null);
    if (price === null) continue;
    const venue = typeof q.exchange === 'string' ? q.exchange.toLowerCase() : '';
    const priority = ETH_QUOTE_VENUE_PRIORITY.get(venue) ?? 99;
    if (!best || priority < best.priority) {
      best = { priority, price: Math.round(price * 100) / 100 };
    }
  }
  return best?.price ?? null;
}

export interface ApyxServiceOptions extends Omit<ApyxFeedOptions, 'dir' | 'log' | 'fastPollActive'> {
  enableExec?: boolean;
  enableFlashLoop?: boolean;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  /** 可选循环贷独立 Binance 子账户（实现与 CoW 物理隔离）。 */
  flashLoopBinance?: VenueConnector;
  flashLoopBinanceBinding?: AccountBinding;
  /** 可选自定义/测试共享 L205 协调器；未传时默认启用共享 STRCUSDT 子账本协调器。 */
  l205Coordinator?: ApyxL205Coordinator;
  /** 是否允许 CoW 与循环贷在同 Binance 账户并发共享 STRCUSDT 子账本（默认 true，S5）。 */
  allowConcurrentSameAccount?: boolean;
  /** 实时 ETH/USD 报价读取函数（S4）。 */
  getEthPriceUsd?: () => number | null;
  otherWallets?: () => readonly string[];
  readLocalL205?: () => ReadonlyMap<string, string>;
  peerBusySymbols?: () => ReadonlySet<string>;
  /** 平台级 L205 仲裁器查询钩子（覆盖全 8 域与 fail-closed）。 */
  platformConflictCheck?: (accountKey: string, symbol: string) => string | null;
  /** 平台级 L205 名义配额仲裁钩子（开仓校验/预留与坏库 fail-closed；平仓豁免）。 */
  platformQuotaCheck?: (input: ApyxL205QuotaCheckInput) => ApyxL205QuotaCheckResult;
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
  monitorNotify?: (text: string, card?: FeishuCard) => boolean;
  monitorSendTest?: (text: string, card?: FeishuCard) => Promise<void>;
}

export interface ApyxL205Status {
  readonly degradedReason: string | null;
  readonly accountKeys: readonly string[];
  readonly busySymbols: ReadonlySet<string>;
}

export interface ApyxManager {
  views: ApyxViews;
  exec?: ApyxExecEngine;
  flashLoop?: ApyxFlashLoopEngine;
  busy(): string[];
  busySymbols(): ReadonlySet<string>;
  l205Status(): ApyxL205Status;
  walletAddress(): string | null;
  tradingAddress(): string | null;
  walletAddresses(): string[];
  automatedArbDedupKeys?(): {
    walletAddresses: ReadonlySet<string>;
    txHashes: ReadonlySet<string>;
    execTxHashes: ReadonlySet<string>;
    flashLoopTxHashes: ReadonlySet<string>;
    binanceOrderIds: ReadonlySet<string>;
    missingOrderEvidence?: boolean;
  };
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
    flashLoopBinance,
    flashLoopBinanceBinding,
    l205Coordinator,
    allowConcurrentSameAccount = true,
    getEthPriceUsd,
    otherWallets,
    readLocalL205,
    peerBusySymbols,
    platformConflictCheck,
    platformQuotaCheck,
    execOverrides,
    flashLoopOverrides,
    ...feedOpts
  } = options;

  let exec: ApyxExecEngine | undefined;
  let execError: string | null = null;
  let flashLoop: ApyxFlashLoopEngine | undefined;
  let flashLoopError: string | null = null;

  const coordinator = l205Coordinator ?? createApyxL205Coordinator({
    allowConcurrentSameAccount,
    readLocalL205,
    externalPeerBusySymbols: peerBusySymbols,
    platformConflictCheck,
    platformQuotaCheck,
  });

  const effectiveGetEthPriceUsd: (() => number | null) | undefined = flashLoopOverrides?.getEthPriceUsd
    ?? getEthPriceUsd
    ?? (feedOpts.perpetualQuotes ? () => resolveLiveEthPriceUsd(feedOpts.perpetualQuotes!()) : undefined);

  const execBusySymbols = (): ReadonlySet<string> => (
    exec ? exec.busySymbols() : (execError ? new Set([APYX_HEDGE_SYMBOL]) : new Set())
  );
  const flashLoopBusySymbols = (): ReadonlySet<string> => (
    flashLoop ? flashLoop.busySymbols() : (flashLoopError ? new Set([APYX_HEDGE_SYMBOL]) : new Set())
  );
  // P3-9：单引擎建库失败降级时仍只读扫描磁盘热钱包文件补入跨模块防重列表，避免退化为 []
  const execWalletList = (): string[] => {
    const out: string[] = [];
    if (exec) {
      const w = exec.walletAddress();
      const t = exec.tradingAddress();
      if (w) out.push(w);
      if (t && t !== w) out.push(t);
      return out;
    }
    if (enableExec || execError) {
      try {
        const disk = readApyxWallet(dir);
        if (disk) {
          const w = walletOperatorAddress(disk);
          const t = walletTradingAddress(disk);
          if (w) out.push(w);
          if (t && t !== w) out.push(t);
        }
      } catch {
        // 磁盘钱包缺失或损坏时忽略，已由 fail-closed 降级保护
      }
    }
    return out;
  };
  const flashLoopWalletList = (): string[] => {
    if (flashLoop) return flashLoop.walletAddresses();
    const out: string[] = [];
    if (enableFlashLoop || flashLoopError) {
      try {
        const disk = readFlashLoopWallet(dir);
        if (disk) {
          const op = flashLoopOperatorAddress(disk);
          const vault = flashLoopVaultAddress(disk);
          if (op) out.push(op);
          if (vault && vault !== op) out.push(vault);
        }
      } catch {
        // 磁盘钱包缺失或损坏时忽略
      }
    }
    return out;
  };

  const feed = createApyxFeed({
    dir,
    ...feedOpts,
    fastPollActive: () => Boolean(exec?.isHighFreqNeeded() || flashLoop?.isHighFreqNeeded()),
    alertRobotName: hooks.monitorRobotName ?? null,
    alertNotify: hooks.monitorNotify,
    alertSendTest: hooks.monitorSendTest,
    onSwapScanGap(info) {
      hooks.notify?.(
        'apyx-fault',
        `【Apyx 砸盘扫描截断】Curve 日志扫描跨度超 ${info.maxSpan} 块，已跳过 ${info.droppedBlocks} 个旧区块（#${info.requestedFromBlock}..#${info.effectiveFromBlock - 1}）`,
      );
      feedOpts.onSwapScanGap?.(info);
    },
    onStorageError(event) {
      if (event.degraded || event.consecutiveErrors === 1) {
        hooks.notify?.('apyx-fault', `【Apyx 历史库异常】${event.message}`);
      }
      feedOpts.onStorageError?.(event);
    },
    onStorageRecover(message) {
      hooks.notify?.('apyx-progress', `【Apyx 历史库恢复】${message}`);
      feedOpts.onStorageRecover?.(message);
    },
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
        peerBusySymbols,
        l205Coordinator: coordinator,
        now: feedOpts.now,
        onWakeFeed: () => feed.wake(),
        onAlert: hooks.notify,
        log: line => hooks.log(`[apyx-exec] ${line}`),
        ...execOverrides,
      });
    } catch (error) {
      execError = `Apyx 执行状态库初始化失败（仅降级执行面，只读监控照常运行）：${sanitizeExecError(error)}`;
      coordinator.markDegraded('cow', execError);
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
        binance: flashLoopBinance ?? binance,
        binanceBinding: flashLoopBinanceBinding ?? binanceBinding,
        otherWallets: () => [...(otherWallets?.() ?? []), ...execWalletList()],
        readLocalL205,
        peerBusySymbols,
        l205Coordinator: coordinator,
        now: feedOpts.now,
        onWakeFeed: () => feed.wake(),
        onAlert: hooks.notify,
        log: line => hooks.log(`[apyx-flash-loop] ${line}`),
        ...flashLoopOverrides,
        ...(effectiveGetEthPriceUsd ? { getEthPriceUsd: effectiveGetEthPriceUsd } : {}),
      });
    } catch (error) {
      flashLoopError = `Apyx 循环贷状态库初始化失败（仅降级循环贷执行面，监控与 CoW 照常运行）：${sanitizeFlashLoopError(error)}`;
      coordinator.markDegraded('flash_loop', flashLoopError);
      hooks.log(flashLoopError);
      hooks.notify?.('apyx-fault', `【Apyx 循环贷不可用】${flashLoopError}`);
      flashLoop = undefined;
    }
  }

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    const steps: Array<[string, () => void]> = [
      ['feed.close', () => feed.close()],
      ['exec.close', () => exec?.close()],
      ['flashLoop.close', () => flashLoop?.close()],
    ];
    for (const [label, fn] of steps) {
      try { fn(); } catch (error) { hooks.log(`apyx: ${label} 异常：${error instanceof Error ? error.message : String(error)}`); }
    }
    void closeSharedKeepAlivePool().catch(() => undefined);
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
      resetVaultShareRatePeak: () => feed.resetVaultShareRatePeak(),
      resetApxSupplyBaseline: () => feed.resetApxSupplyBaseline(),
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
    // fail-closed：任一执行库初始化失败或存在在途 L205 启动占号时仍阻断 oil 停用与同账户 STRCUSDT L205 冲突
    busy: () => {
      const reasons = [
        ...(exec ? exec.busy() : (execError ? [execError] : [])),
        ...(flashLoop ? flashLoop.busy() : (flashLoopError ? [flashLoopError] : [])),
      ];
      const coord = coordinator as ApyxL205Coordinator & { hasPendingActivation?: () => boolean };
      if (typeof coord.hasPendingActivation === 'function' && coord.hasPendingActivation()) {
        reasons.push('Apyx 执行引擎正在进行 L205 账户核对与启动');
      }
      return reasons;
    },
    busySymbols: () => mergeSymbolSets(coordinator.busySymbols(), execBusySymbols(), flashLoopBusySymbols()),
    l205Status: () => {
      const keys = new Set<string>();
      if (binanceBinding) keys.add(`${binanceBinding.venue}:${binanceBinding.environment}:${binanceBinding.accountId}`);
      if (flashLoopBinanceBinding) keys.add(`${flashLoopBinanceBinding.venue}:${flashLoopBinanceBinding.environment}:${flashLoopBinanceBinding.accountId}`);
      const degraded = coordinator.degradedReason() ?? execError ?? flashLoopError ?? null;
      return {
        degradedReason: degraded,
        accountKeys: [...keys],
        busySymbols: mergeSymbolSets(coordinator.busySymbols(), execBusySymbols(), flashLoopBusySymbols()),
      };
    },
    walletAddress: () => exec ? exec.walletAddress() : null,
    tradingAddress: () => exec ? exec.tradingAddress() : null,
    walletAddresses: () => [...new Set([...execWalletList(), ...flashLoopWalletList()])],
    automatedArbDedupKeys: () => {
      const walletAddresses = new Set<string>(
        [...execWalletList(), ...flashLoopWalletList()].map(a => a.toLowerCase()),
      );
      const txHashes = new Set<string>();
      const execTxHashes = new Set<string>();
      const flashLoopTxHashes = new Set<string>();
      const binanceOrderIds = new Set<string>();
      let missingOrderEvidence = Boolean(execError || flashLoopError);
      try {
        const k = exec?.automatedDedupKeys();
        if (k) {
          for (const h of k.txHashes) {
            txHashes.add(h);
            execTxHashes.add(h);
          }
          for (const id of k.binanceOrderIds) binanceOrderIds.add(id);
        }
      } catch { missingOrderEvidence = true; }
      try {
        const k = flashLoop?.automatedDedupKeys();
        if (k) {
          for (const h of k.txHashes) {
            txHashes.add(h);
            flashLoopTxHashes.add(h);
          }
          for (const id of k.binanceOrderIds) binanceOrderIds.add(id);
        }
      } catch { missingOrderEvidence = true; }
      return { walletAddresses, txHashes, execTxHashes, flashLoopTxHashes, binanceOrderIds, missingOrderEvidence };
    },
    shutdown(): void {
      const steps: Array<[string, () => void]> = [
        ['feed.shutdown', () => feed.shutdown()],
        ['exec.shutdown', () => exec?.shutdown()],
        ['flashLoop.shutdown', () => flashLoop?.shutdown()],
      ];
      for (const [label, fn] of steps) {
        try { fn(); } catch (error) { hooks.log(`apyx: ${label} 异常：${error instanceof Error ? error.message : String(error)}`); }
      }
    },
    async drain(): Promise<void> {
      try { feed.shutdown(); } catch (error) { hooks.log(`apyx: feed.shutdown 异常：${error instanceof Error ? error.message : String(error)}`); }
      try {
        const settled = await Promise.allSettled([
          exec ? exec.drain() : Promise.resolve(),
          flashLoop ? flashLoop.drain() : Promise.resolve(),
        ]);
        for (const [idx, res] of settled.entries()) {
          if (res.status === 'rejected') {
            const label = idx === 0 ? 'exec.drain' : 'flashLoop.drain';
            hooks.log(`apyx: ${label} 异常：${res.reason instanceof Error ? res.reason.message : String(res.reason)}`);
          }
        }
      } finally {
        close();
        // closeSharedKeepAlivePool() 追踪在途 closingPromise，此处确保 drain() 真正等待共享连接池关闭完成
        await closeSharedKeepAlivePool().catch(() => undefined);
      }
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
