// 除息套利服务生命周期管理器（docs/exdiv-arb.md）。
// 常驻挂载，不依赖 config.json 配置；独立 SQLite（exdiv-arb.sqlite 与 exdiv-okx-koru.sqlite）与 600 权限凭据文件，
// 暴露 L205 隔离接口（usesOilBinance / busySymbols / oilSwitchBlockers / hlSignerAddresses / okxL205Claims）供主服务双向互锁。
import { ContractError, type AccountBinding } from '../contracts.ts';
import { isZero } from '../decimal.ts';
import type { RunContext } from '../executor-module.ts';
import { createBinanceConnector } from '../live/binance.ts';
import type { FetchLike } from '../live/http.ts';
import type { LiveCredentials } from '../live/values.ts';
import { createExDivAccounts } from '../exdiv-arb/accounts.ts';
import { createExDivEngine, type ExDivBinanceAdapter, type ExDivEngine, type ExDivL205QuotaCheck } from '../exdiv-arb/executor.ts';
import { createHlXyzClient } from '../exdiv-arb/hl-xyz-client.ts';
import { createExDivMarketFeed } from '../exdiv-arb/market-feed.ts';
import { createOkxKoruEngine } from '../exdiv-arb/okx-koru/engine.ts';
import { openOkxKoruStore, type OkxKoruStore } from '../exdiv-arb/okx-koru/store.ts';
import type {
  OkxKoruEngine,
  OkxKoruEngineOptions,
  OkxKoruL205ClaimSnapshot,
  OkxKoruNativeAccountSnapshot,
} from '../exdiv-arb/okx-koru/types.ts';
import { createExDivScheduler } from '../exdiv-arb/scheduler.ts';
import { openExDivStore, type ExDivStore } from '../exdiv-arb/store.ts';
import { sanitizeErrorText } from '../exdiv-arb/types.ts';

/** 停机时等进行中的双腿执行收敛的上限。 */
const EXECUTION_DRAIN_MS = 15_000;

export interface ExDivArbServiceOptions {
  crossEx?: import('../exdiv-arb/cross-desk.ts').CrossBridge;
  dataDir: string;
  oilBinanceBinding?: AccountBinding;
  oilBinanceCredentials?: LiveCredentials;
  fetchImpl?: FetchLike;
  binanceAdapter?: ExDivBinanceAdapter;
  now?: () => number;
  intervalMs?: number;
  okxKoruIntervalMs?: number;
  otherWallets?: () => readonly string[];
  externalOilConflicts?: (symbols: readonly string[], action?: 'open' | 'close') => string[];
  /** 平台级 L205 跨策略名义配额仲裁（仅拦截实盘开仓，平仓豁免）。 */
  checkL205Quota?: (input: ExDivL205QuotaCheck) => (() => void) | void;
  /** 是否在复用 oil Binance 实盘开仓前执行远端 Binance 持仓与挂单 L205 检查（默认 true；离线预览可设 false）。 */
  checkRemoteBinanceL205?: boolean;
  /** OKX 原生 1:3 Maker-Taker 子引擎接线（全部可选，旧单测零改动兼容）。 */
  okxBaseUrl?: string;
  okxFetchImpl?: FetchLike;
  assertWriter?: () => void;
  nativeOkxAccount?: () => OkxKoruNativeAccountSnapshot | null;
  oilOkxBinding?: AccountBinding;
  oilOkxCredentials?: LiveCredentials;
  checkOkxL205Conflict?: OkxKoruEngineOptions['checkOkxL205Conflict'];
  checkOkxL205Quota?: OkxKoruEngineOptions['checkL205Quota'];
  acquireOkxUidLock?: OkxKoruEngineOptions['acquireUidLock'];
  acquireOkxUidLocks?: OkxKoruEngineOptions['acquireUidLocks'];
  notify?: (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => void;
  /** 可选按稳定 deliveryKey 幂等入队（对接 Feishu notifier.notifyOnce，用于跨库两阶段可靠告警交接）。 */
  notifyOnce?: (deliveryKey: string, category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => boolean | void;
  log?: (line: string) => void;
}

export interface ExDivArbManager {
  readonly engine: ExDivEngine | undefined;
  readonly degradedReason: string | null;
  readonly okxKoru: OkxKoruEngine | undefined;
  readonly okxKoruDegradedReason: string | null;
  loop(ctx: RunContext): Promise<void>;
  beginStop(): void;
  drain(): Promise<void>;
  usesOilBinance(): boolean;
  busySymbols(): ReadonlySet<string>;
  oilSwitchBlockers(): string[];
  hlSignerAddresses(): string[];
  okxL205Claims(): OkxKoruL205ClaimSnapshot;
}

export function openExDivArb(options: ExDivArbServiceOptions): ExDivArbManager {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const rawNotify = options.notify ?? (() => {});
  const safeNotify = (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string): void => {
    try {
      rawNotify(category, text);
    } catch (err) {
      log(`除息套利通知发送失败（已隔离）：${sanitizeErrorText(err)}`);
    }
  };

  // BP1-4: 建库异常严格 fail-closed 降级对应引擎，绝不拖垮主服务或对方子引擎
  let store: ExDivStore | null = null;
  let degradedReason: string | null = null;
  let engine: ExDivEngine | undefined;
  let accounts: ReturnType<typeof createExDivAccounts> | null = null;
  try {
    store = openExDivStore(options.dataDir, now);
  } catch (err) {
    const reason = sanitizeErrorText(err);
    degradedReason = reason;
    log(`除息套利状态库打开失败，模块以降级模式运行（不影响其他模块）：${reason}`);
    safeNotify('exdiv-arb-fault', `【除息套利降级】状态库 exdiv-arb.sqlite 无法打开，本模块已停用写入：${reason}`);
  }

  if (store) {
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

    let engineRef: ExDivEngine | null = null;
    accounts = createExDivAccounts({
      dataDir: options.dataDir,
      ...(options.oilBinanceBinding ? { oilBinanceBinding: options.oilBinanceBinding } : {}),
      ...(options.oilBinanceCredentials ? { oilBinanceCredentials: options.oilBinanceCredentials } : {}),
      hlClient,
      verifyBinance,
      ...(options.otherWallets ? { otherWallets: options.otherWallets } : {}),
      activeLiveGuard: target => engineRef?.activeLiveAccountGuard(target) ?? null,
      matchesActiveHlAccount: candidate => engineRef?.matchesActiveHlAccount(candidate) ?? false,
      now,
    });

    // 远端 Binance L205 检查：查目标合约在共享 oil Binance 账户的远端持仓与挂单，读取失败按 fail-closed 阻断实盘开仓（BP1-3）
    const oilL205Connector = options.checkRemoteBinanceL205 !== false && options.oilBinanceBinding && options.oilBinanceCredentials
      ? createBinanceConnector({
          nativeSpreads: true,
          allowTradfiPerpetual: true,
          credentials: () => options.oilBinanceCredentials!,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          now,
        })
      : null;

    const remoteOilConflicts = oilL205Connector && options.oilBinanceBinding
      ? async (symbols: readonly string[], ownLiveSymbols: ReadonlySet<string>, signal: AbortSignal): Promise<string[]> => {
          const targetSet = new Set(symbols.filter(s => !ownLiveSymbols.has(s)));
          if (targetSet.size === 0) return [];
          const conflicts: string[] = [];
          try {
            // P1-6: 使用未过滤的 account() 读取目标合约全部实盘持仓与活动/条件挂单，防止跳过非 TRADING 或白名单外实盘仓（fail-open）
            const snap = await oilL205Connector.account(options.oilBinanceBinding!, [...targetSet], { signal });
            for (const pos of snap.positions) {
              if (targetSet.has(pos.symbol) && !isZero(pos.quantity)) {
                conflicts.push(`${pos.symbol} 在共享 Binance 账户已有远端持仓（${pos.side} ${pos.quantity}）`);
              }
            }
            const openSyms = new Set<string>();
            for (const ord of snap.openOrders) {
              if (targetSet.has(ord.symbol)) openSyms.add(ord.symbol);
            }
            for (const sym of openSyms) {
              conflicts.push(`${sym} 在共享 Binance 账户已有未结远端挂单`);
            }
          } catch (err) {
            // P1-6: 瞬态读错/超时/5xx 返回 503 l205_store_unavailable，严禁压成 409 l205_conflict 永久毒化 trade_requests
            throw new ContractError(503, 'l205_store_unavailable', `无法核查共享 Binance 远端持仓/挂单（fail-closed）：${sanitizeErrorText(err)}`);
          }
          return conflicts;
        }
      : undefined;

    engine = createExDivEngine({
      crossEx: options.crossEx ?? (() => undefined),
      store,
      feed,
      accounts,
      hlClient,
      ...(options.binanceAdapter ? { binanceAdapter: options.binanceAdapter } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      now,
      ...(options.externalOilConflicts ? { externalOilConflicts: options.externalOilConflicts } : {}),
      ...(options.checkL205Quota ? { checkL205Quota: options.checkL205Quota } : {}),
      ...(remoteOilConflicts ? { remoteOilConflicts } : {}),
      ...(options.notify ? { notify: options.notify } : {}),
      ...(options.notifyOnce ? { notifyOnce: options.notifyOnce } : {}),
      log,
    });
    engineRef = engine;
  }

  // 独立打开 OKX 原生 1:3 Maker-Taker 状态库与子引擎：异常时仅降级 OKX 子模块，绝不拖垮主除息套利或主服务
  let okxKoruStore: OkxKoruStore | null = null;
  let okxKoru: OkxKoruEngine | undefined;
  let okxKoruDegradedReason: string | null = null;
  try {
    okxKoruStore = openOkxKoruStore(options.dataDir, now, options.assertWriter);
    const okxFetch = options.okxFetchImpl ?? options.fetchImpl;
    okxKoru = createOkxKoruEngine({
      dataDir: options.dataDir,
      store: okxKoruStore,
      ...(options.okxBaseUrl ? { okxBaseUrl: options.okxBaseUrl } : {}),
      ...(okxFetch ? { fetchImpl: okxFetch } : {}),
      now,
      ...(options.assertWriter ? { assertWriter: options.assertWriter } : {}),
      ...(options.nativeOkxAccount ? { nativeOkxAccount: options.nativeOkxAccount } : {}),
      ...(options.oilOkxBinding ? { oilOkxBinding: options.oilOkxBinding } : {}),
      ...(options.oilOkxCredentials ? { oilOkxCredentials: options.oilOkxCredentials } : {}),
      ...(options.acquireOkxUidLock ? { acquireUidLock: options.acquireOkxUidLock } : {}),
      ...(options.acquireOkxUidLocks ? { acquireUidLocks: options.acquireOkxUidLocks } : {}),
      ...(options.checkOkxL205Conflict ? { checkOkxL205Conflict: options.checkOkxL205Conflict } : {}),
      ...(options.checkOkxL205Quota ? { checkL205Quota: options.checkOkxL205Quota } : {}),
      getDiscountRealizedPct: () => {
        try {
          const mon = engine?.stateView({ readonly: true }).koruMonitor;
          if (!mon || mon.holdingsStale || !mon.market.quoteFresh) return null;
          return mon.market.discountRealizedPct ?? null;
        } catch {
          return null;
        }
      },
      ...(options.notify ? { notify: options.notify } : {}),
      ...(options.notifyOnce ? { notifyOnce: options.notifyOnce } : {}),
      log,
    });
  } catch (err) {
    if (okxKoruStore) {
      try { okxKoruStore.close(); } catch { /* already closed */ }
      okxKoruStore = null;
    }
    const reason = sanitizeErrorText(err);
    okxKoruDegradedReason = reason;
    okxKoru = undefined;
    log(`除息套利 OKX 原生状态库打开失败，子模块以降级模式运行（不影响主除息套利与其他模块）：${reason}`);
    safeNotify('exdiv-arb-fault', `【除息套利 OKX 原生降级】状态库 exdiv-okx-koru.sqlite 无法打开，OKX 原生子模块已停用写入：${reason}`);
  }

  const scheduler = engine || okxKoru
    ? createExDivScheduler({
        engine,
        okxKoru,
        ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
        ...(options.okxKoruIntervalMs !== undefined ? { okxKoruIntervalMs: options.okxKoruIntervalMs } : {}),
        log,
      })
    : null;

  let stopCtrl: AbortController | null = null;
  let loopDone: Promise<void> | null = null;
  let closed = false;

  const okxL205Claims = (): OkxKoruL205ClaimSnapshot => {
    if (okxKoru) return okxKoru.l205Claims();
    const nativeSnap = options.nativeOkxAccount?.() ?? null;
    const usesNative = Boolean(nativeSnap);
    const usesOil = Boolean(options.oilOkxBinding);
    return {
      degradedReason: okxKoruDegradedReason ?? '除息套利 OKX 原生子模块未就绪',
      uid: options.oilOkxBinding?.accountId ?? nativeSnap?.uid ?? null,
      accountSource: usesOil ? 'oil' : usesNative ? 'native' : null,
      busySymbols: [],
      hasActivePositionOrJob: false,
      usesNativeOkxAccount: usesNative,
      usesOilOkxAccount: usesOil,
      accountClaims: [],
    };
  };

  return {
    engine,
    degradedReason,
    okxKoru,
    okxKoruDegradedReason,
    loop(ctx: RunContext): Promise<void> {
      if (!scheduler) return Promise.resolve();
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
      okxKoru?.beginStop();
    },
    async drain() {
      stopCtrl?.abort();
      okxKoru?.beginStop();
      if (loopDone) {
        await Promise.race([
          loopDone.catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 3_000).unref()),
        ]);
      }
      // 首腿已发出的双腿执行不跟随停机信号（executor.ts / okx-koru/engine.ts 的 SETTLE_TIMEOUT_MS）：
      // 并行等两个引擎收敛再关库，否则对冲腿的回报落不了盘。等不到就交给下次启动的恢复转人工，时限留在 systemd 的 30 秒之内。
      const pendingSettles: Promise<void>[] = [];
      if (engine) pendingSettles.push(engine.settled().catch(() => {}));
      if (okxKoru) pendingSettles.push(okxKoru.settled().catch(() => {}));
      if (pendingSettles.length > 0) {
        await Promise.race([
          Promise.all(pendingSettles),
          new Promise(resolve => setTimeout(resolve, EXECUTION_DRAIN_MS).unref()),
        ]);
      }
      if (!closed) {
        closed = true;
        if (store) {
          try { store.close(); } catch { /* already closed */ }
        }
        if (okxKoru) {
          try { okxKoru.close(); } catch { /* already closed */ }
        }
        if (okxKoruStore) {
          try { okxKoruStore.close(); } catch { /* already closed */ }
        }
      }
    },
    usesOilBinance: () => (engine ? engine.usesOilBinance() : Boolean(options.oilBinanceBinding)),
    busySymbols: () => (engine ? engine.busyBinanceSymbols() : new Set<string>()),
    oilSwitchBlockers(): string[] {
      const blockers: string[] = [];
      if (engine) {
        blockers.push(...engine.oilSwitchBlockers());
      } else if (degradedReason !== null && options.oilBinanceBinding) {
        blockers.push(`除息套利状态库不可用（${degradedReason}），暂无法确认是否占用主服务 Binance`);
      }
      if (okxKoru) {
        const claims = okxKoru.l205Claims();
        const accountClaims = claims.accountClaims;
        const oilBusy = accountClaims && accountClaims.length > 0
          ? accountClaims.some(claim => claim.accountSource === 'oil' && (claim.hasActivePositionOrJob || claim.attention))
          : (claims.usesOilOkxAccount && claims.hasActivePositionOrJob);
        if (oilBusy) {
          blockers.push('除息套利（OKX 原生）正在使用主服务托管 OKX 账户且存在持仓或未结束任务，请先平仓或核清');
        } else if (claims.degradedReason !== null && claims.usesOilOkxAccount) {
          blockers.push(`除息套利 OKX 原生状态库不可用（${claims.degradedReason}），暂无法确认是否占用主服务 OKX`);
        }
      } else if (okxKoruDegradedReason !== null && options.oilOkxBinding) {
        blockers.push(`除息套利 OKX 原生状态库不可用（${okxKoruDegradedReason}），暂无法确认是否占用主服务 OKX`);
      }
      return blockers;
    },
    hlSignerAddresses: () => (accounts ? accounts.hlSignerAddresses() : []),
    okxL205Claims,
  };
}
