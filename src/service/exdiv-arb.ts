// 除息套利服务生命周期管理器（docs/exdiv-arb.md）。
// 常驻挂载，不依赖 config.json 配置；独立 SQLite（exdiv-arb.sqlite）与 600 权限凭据文件，
// 暴露 L205 隔离接口（usesOilBinance / busySymbols / oilSwitchBlockers / hlSignerAddresses）供主服务双向互锁。
import type { AccountBinding } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { createBinanceConnector } from '../live/binance.ts';
import type { FetchLike } from '../live/http.ts';
import type { LiveCredentials } from '../live/values.ts';
import { createExDivAccounts } from '../exdiv-arb/accounts.ts';
import { createExDivEngine, type ExDivBinanceAdapter, type ExDivEngine } from '../exdiv-arb/executor.ts';
import { createHlXyzClient } from '../exdiv-arb/hl-xyz-client.ts';
import { createExDivMarketFeed } from '../exdiv-arb/market-feed.ts';
import { createExDivScheduler } from '../exdiv-arb/scheduler.ts';
import { openExDivStore, type ExDivStore } from '../exdiv-arb/store.ts';
import { sanitizeErrorText } from '../exdiv-arb/types.ts';

export interface ExDivArbServiceOptions {
  dataDir: string;
  oilBinanceBinding?: AccountBinding;
  oilBinanceCredentials?: LiveCredentials;
  fetchImpl?: FetchLike;
  binanceAdapter?: ExDivBinanceAdapter;
  now?: () => number;
  intervalMs?: number;
  otherWallets?: () => readonly string[];
  externalOilConflicts?: (symbols: readonly string[]) => string[];
  notify?: (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => void;
  log?: (line: string) => void;
}

export interface ExDivArbManager {
  readonly engine: ExDivEngine;
  loop(ctx: RunContext): Promise<void>;
  beginStop(): void;
  drain(): Promise<void>;
  usesOilBinance(): boolean;
  busySymbols(): ReadonlySet<string>;
  oilSwitchBlockers(): string[];
  hlSignerAddresses(): string[];
}

export function openExDivArb(options: ExDivArbServiceOptions): ExDivArbManager {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const store: ExDivStore = openExDivStore(options.dataDir, now);
  const feed = createExDivMarketFeed({ ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), now });
  const hlClient = createHlXyzClient({ ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), now });

  const verifyBinance = async (creds: LiveCredentials, accountMode: 'standard' | 'portfolio-margin', signal: AbortSignal): Promise<void> => {
    const connector = createBinanceConnector({
      nativeSpreads: true,
      allowTradfiPerpetual: true,
      credentials: () => creds,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      now,
    });
    const binding: AccountBinding = {
      venue: 'binance',
      environment: 'mainnet',
      accountId: 'exdiv-verify',
      accountMode,
      credentialVersion: 1,
    };
    if (connector.accountBalance) {
      await connector.accountBalance(binding, { signal });
    } else {
      await connector.account(binding, [], { signal });
    }
  };

  const accounts = createExDivAccounts({
    dataDir: options.dataDir,
    ...(options.oilBinanceBinding ? { oilBinanceBinding: options.oilBinanceBinding } : {}),
    ...(options.oilBinanceCredentials ? { oilBinanceCredentials: options.oilBinanceCredentials } : {}),
    hlClient,
    verifyBinance,
    ...(options.otherWallets ? { otherWallets: options.otherWallets } : {}),
    now,
  });

  const engine = createExDivEngine({
    store,
    feed,
    accounts,
    hlClient,
    ...(options.binanceAdapter ? { binanceAdapter: options.binanceAdapter } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    now,
    ...(options.externalOilConflicts ? { externalOilConflicts: options.externalOilConflicts } : {}),
    ...(options.notify ? { notify: options.notify } : {}),
    log,
  });

  const scheduler = createExDivScheduler({
    engine,
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    log,
  });

  let stopCtrl: AbortController | null = null;
  let loopDone: Promise<void> | null = null;
  let closed = false;

  return {
    engine,
    loop(ctx: RunContext): Promise<void> {
      const ctrl = new AbortController();
      stopCtrl = ctrl;
      if (ctx.stopped()) ctrl.abort();
      const run = scheduler.run(ctx, ctrl.signal).catch(err => {
        if (!ctx.stopped() && !ctrl.signal.aborted) log(`除息套利后台循环异常退出：${sanitizeErrorText(err)}`);
      });
      loopDone = run;
      return run;
    },
    beginStop() {
      stopCtrl?.abort();
    },
    async drain() {
      stopCtrl?.abort();
      if (loopDone) {
        await Promise.race([
          loopDone.catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 3_000).unref()),
        ]);
      }
      if (!closed) {
        closed = true;
        try { store.close(); } catch { /* already closed */ }
      }
    },
    usesOilBinance: () => engine.usesOilBinance(),
    busySymbols: () => engine.busyBinanceSymbols(),
    oilSwitchBlockers: () => engine.oilSwitchBlockers(),
    hlSignerAddresses: () => accounts.hlSignerAddresses(),
  };
}
