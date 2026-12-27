// 除息套利服务生命周期管理器（docs/exdiv-arb.md）。
// 常驻挂载，不依赖 config.json 配置；独立 SQLite（exdiv-arb.sqlite 与 exdiv-bitget-koru.sqlite）与 600 权限凭据文件，
// 暴露 L205 隔离接口（engineUsesOilBinance / usesOilBinance / usesOilOkx / busySymbols / oilSwitchBlockers / hlSignerAddresses / bitgetKoruL205Claims）供主服务双向互锁。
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
import { createBitgetKoruEngine } from '../exdiv-arb/bitget-koru/engine.ts';
import { legacyOkxBlocker } from '../exdiv-arb/bitget-koru/legacy.ts';
import { openBitgetKoruStore, type BitgetKoruStore } from '../exdiv-arb/bitget-koru/store.ts';
import type {
  BitgetKoruEngine,
  BitgetKoruEngineOptions,
  BitgetKoruL205Claim,
} from '../exdiv-arb/bitget-koru/types.ts';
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
  bitgetKoruIntervalMs?: number;
  otherWallets?: () => readonly string[];
  externalOilConflicts?: (symbols: readonly string[], action?: 'open' | 'close') => string[];
  /** 平台级 L205 跨策略名义配额仲裁（仅拦截实盘开仓，平仓豁免）。 */
  checkL205Quota?: (input: ExDivL205QuotaCheck) => (() => void) | void;
  /** 是否在复用 oil Binance 实盘开仓前执行远端 Binance 持仓与挂单 L205 检查（默认 true；离线预览可设 false）。 */
  checkRemoteBinanceL205?: boolean;
  /** Bitget 50× 四腿 + 海力士护盾子引擎接线（全部可选，旧单测零改动兼容）。 */
  bitgetKoruFetchImpl?: FetchLike;
  assertWriter?: () => void;
  nativeBitget?: BitgetKoruEngineOptions['nativeBitget'];
  nativeBinance?: BitgetKoruEngineOptions['nativeBinance'];
  oilBinance?: BitgetKoruEngineOptions['oilBinance'];
  nativeOkx?: BitgetKoruEngineOptions['nativeOkx'];
  oilOkx?: BitgetKoruEngineOptions['oilOkx'];
  oilOkxBinding?: AccountBinding;
  oilOkxCredentials?: LiveCredentials;
  readAssetReadOnlyKeys?: BitgetKoruEngineOptions['readAssetReadOnlyKeys'];
  checkBitgetKoruL205Conflict?: BitgetKoruEngineOptions['checkL205Conflict'];
  checkBitgetKoruL205Quota?: BitgetKoruEngineOptions['checkL205Quota'];
  reserveBitgetKoruL205Quota?: BitgetKoruEngineOptions['reserveL205Quota'];
  reserveBitgetKoruL205QuotaGroup?: BitgetKoruEngineOptions['reserveL205QuotaGroup'];
  openGate?: () => { message: string } | null;
  openBitgetKoruGate?: BitgetKoruEngineOptions['openGate'];
  renewBitgetKoruL205Quota?: BitgetKoruEngineOptions['renewL205Quota'];
  releaseBitgetKoruL205Quota?: BitgetKoruEngineOptions['releaseL205Quota'];
  notify?: (category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => void;
  /** 可选按稳定 deliveryKey 幂等入队（对接 Feishu notifier.notifyOnce，用于跨库两阶段可靠告警交接）。 */
  notifyOnce?: (deliveryKey: string, category: 'exdiv-arb-fault' | 'exdiv-arb-progress', text: string) => boolean | void;
  log?: (line: string) => void;
}

export interface ExDivArbManager {
  readonly engine: ExDivEngine | undefined;
  readonly degradedReason: string | null;
  readonly bitgetKoru: BitgetKoruEngine | undefined;
  readonly bitgetKoruDegradedReason: string | null;
  loop(ctx: RunContext): Promise<void>;
  beginStop(): void;
  drain(): Promise<void>;
  engineUsesOilBinance(): boolean;
  usesOilBinance(): boolean;
  usesOilOkx(): boolean;
  busySymbols(): ReadonlySet<string>;
  oilSwitchBlockers(): string[];
  hlSignerAddresses(): string[];
  bitgetKoruL205Claims(): (BitgetKoruL205Claim & { legacyOkxBlocker?: string })[];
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
      ...(options.openGate ? { openGate: options.openGate } : {}),
      ...(remoteOilConflicts ? { remoteOilConflicts } : {}),
      ...(options.notify ? { notify: options.notify } : {}),
      ...(options.notifyOnce ? { notifyOnce: options.notifyOnce } : {}),
      log,
    });
    engineRef = engine;
  }

  // 独立打开 Bitget 50× 四腿 + 海力士保证金护盾状态库与子引擎：异常时仅降级子模块，绝不拖垮主除息套利或主服务
  const oilBinanceLoader: BitgetKoruEngineOptions['oilBinance'] = options.oilBinance !== undefined
    ? options.oilBinance
    : (options.oilBinanceBinding && options.oilBinanceCredentials
      ? {
          load: () => ({
            apiKey: options.oilBinanceCredentials!.apiKey,
            apiSecret: options.oilBinanceCredentials!.apiSecret,
            uid: options.oilBinanceBinding!.accountId,
            accountType: options.oilBinanceBinding!.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard',
            label: '主服务托管 Binance',
          }),
        }
      : null);
  const oilOkxLoader: BitgetKoruEngineOptions['oilOkx'] = options.oilOkx !== undefined
    ? options.oilOkx
    : (options.oilOkxBinding && options.oilOkxCredentials?.passphrase
      ? {
          load: () => ({
            apiKey: options.oilOkxCredentials!.apiKey,
            apiSecret: options.oilOkxCredentials!.apiSecret,
            passphrase: options.oilOkxCredentials!.passphrase!,
            uid: options.oilOkxBinding!.accountId,
            label: '主服务托管 OKX',
          }),
        }
      : null);

  const legacyBlocker = legacyOkxBlocker(options.dataDir);
  if (legacyBlocker) {
    log(legacyBlocker);
    safeNotify('exdiv-arb-fault', legacyBlocker);
  }
  let bitgetKoruStore: BitgetKoruStore | null = null;
  let bitgetKoru: BitgetKoruEngine | undefined;
  let bitgetKoruDegradedReason: string | null = null;
  try {
    bitgetKoruStore = openBitgetKoruStore(options.dataDir, now, options.assertWriter);
    const bitgetKoruFetch = options.bitgetKoruFetchImpl ?? options.fetchImpl;
    bitgetKoru = createBitgetKoruEngine({
      dataDir: options.dataDir,
      store: bitgetKoruStore,
      now,
      ...(bitgetKoruFetch ? { fetch: bitgetKoruFetch as typeof fetch } : {}),
      ...(options.assertWriter ? { assertWriter: options.assertWriter } : {}),
      notify: (category, text) => safeNotify(category, text),
      notifyOnce: options.notifyOnce,
      readKoruDiscountPct: () => {
        try {
          const mon = engine?.stateView({ readonly: true }).koruMonitor;
          if (!mon || mon.holdingsStale || !mon.market.quoteFresh) return null;
          return mon.market.discountRealizedPct ?? null;
        } catch {
          return null;
        }
      },
      nativeBitget: options.nativeBitget ?? null,
      nativeBinance: options.nativeBinance ?? null,
      oilBinance: oilBinanceLoader,
      nativeOkx: options.nativeOkx ?? null,
      oilOkx: oilOkxLoader,
      legacyOkxBlocker: legacyBlocker,
      ...(options.readAssetReadOnlyKeys ? { readAssetReadOnlyKeys: options.readAssetReadOnlyKeys } : {}),
      ...(options.checkBitgetKoruL205Conflict ? { checkL205Conflict: options.checkBitgetKoruL205Conflict } : {}),
      ...(options.checkBitgetKoruL205Quota ? { checkL205Quota: options.checkBitgetKoruL205Quota } : {}),
      ...(options.reserveBitgetKoruL205Quota ? { reserveL205Quota: options.reserveBitgetKoruL205Quota } : {}),
      ...(options.reserveBitgetKoruL205QuotaGroup ? { reserveL205QuotaGroup: options.reserveBitgetKoruL205QuotaGroup } : {}),
      ...(options.openBitgetKoruGate ? { openGate: options.openBitgetKoruGate } : {}),
      ...(options.renewBitgetKoruL205Quota ? { renewL205Quota: options.renewBitgetKoruL205Quota } : {}),
      ...(options.releaseBitgetKoruL205Quota ? { releaseL205Quota: options.releaseBitgetKoruL205Quota } : {}),
    });
  } catch (err) {
    if (bitgetKoruStore) {
      try { bitgetKoruStore.close(); } catch { /* already closed */ }
      bitgetKoruStore = null;
    }
    const reason = sanitizeErrorText(err);
    bitgetKoruDegradedReason = reason;
    bitgetKoru = undefined;
    log(`除息套利 Bitget 50× 四腿状态库打开失败，子模块以降级模式运行（不影响主除息套利与其他模块）：${reason}`);
    safeNotify('exdiv-arb-fault', `【除息套利 Bitget 四腿降级】状态库 exdiv-bitget-koru.sqlite 无法打开，子模块已停用写入：${reason}`);
  }

  const scheduler = engine || bitgetKoru
    ? createExDivScheduler({
        engine,
        bitgetKoru,
        ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
        ...(options.bitgetKoruIntervalMs !== undefined ? { bitgetKoruIntervalMs: options.bitgetKoruIntervalMs } : {}),
        log,
      })
    : null;

  let stopCtrl: AbortController | null = null;
  let loopDone: Promise<void> | null = null;
  let closed = false;

  const hasConfiguredOilBinance = () => Boolean(oilBinanceLoader?.load() || options.oilBinanceBinding);
  const hasConfiguredOilOkx = () => Boolean(oilOkxLoader?.load() || options.oilOkxBinding);

  const currentClaims = (): BitgetKoruL205Claim[] => {
    if (bitgetKoru) return bitgetKoru.l205Claims();
    if (bitgetKoruDegradedReason !== null) {
      const degradedClaims: BitgetKoruL205Claim[] = [];
      const oilBinUid = oilBinanceLoader?.load()?.uid ?? options.oilBinanceBinding?.accountId ?? null;
      const nativeBin = options.nativeBinance?.load() ?? null;
      const oilOkxUid = oilOkxLoader?.load()?.uid ?? options.oilOkxBinding?.accountId ?? null;
      const nativeOkxSnap = options.nativeOkx?.load() ?? null;
      const nativeBgSnap = options.nativeBitget?.load() ?? null;
      if (nativeBgSnap) degradedClaims.push({ venue: 'bitget', uid: nativeBgSnap.uid ?? '*', accountSource: 'native', symbols: ['*'], inFlight: false, attention: true, owning: true, qtyBySymbol: {} });
      if (oilBinUid) degradedClaims.push({ venue: 'binance', uid: oilBinUid, accountSource: 'oil', symbols: ['*'], inFlight: false, attention: true, owning: true, qtyBySymbol: {} });
      if (nativeBin) degradedClaims.push({ venue: 'binance', uid: nativeBin.uid ?? '*', accountSource: 'native', symbols: ['*'], inFlight: false, attention: true, owning: true, qtyBySymbol: {} });
      if (oilOkxUid) degradedClaims.push({ venue: 'okx', uid: oilOkxUid, accountSource: 'oil', symbols: ['*'], inFlight: false, attention: true, owning: true, qtyBySymbol: {} });
      if (nativeOkxSnap) degradedClaims.push({ venue: 'okx', uid: nativeOkxSnap.uid ?? '*', accountSource: 'native', symbols: ['*'], inFlight: false, attention: true, owning: true, qtyBySymbol: {} });
      return degradedClaims;
    }
    return [];
  };

  return {
    engine,
    degradedReason,
    bitgetKoru,
    bitgetKoruDegradedReason,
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
      bitgetKoru?.beginStop();
    },
    async drain() {
      stopCtrl?.abort();
      bitgetKoru?.beginStop();
      if (loopDone) {
        await Promise.race([
          loopDone.catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 3_000).unref()),
        ]);
      }
      // 首腿已发出的执行不跟随停机信号：并行等两个引擎收敛再关库，否则对冲腿的回报落不了盘。等不到就交给下次启动的恢复转人工，时限留在 systemd 的 30 秒之内。
      const pendingSettles: Promise<void>[] = [];
      if (engine) pendingSettles.push(engine.settled().catch(() => {}));
      if (bitgetKoru) pendingSettles.push(bitgetKoru.settled().catch(() => {}));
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
        if (bitgetKoru) {
          try { bitgetKoru.close(); } catch { /* already closed */ }
        }
        if (bitgetKoruStore) {
          try { bitgetKoruStore.close(); } catch { /* already closed */ }
        }
      }
    },
    engineUsesOilBinance: () => (engine ? engine.usesOilBinance() : Boolean(options.oilBinanceBinding)),
    usesOilBinance: () => (engine ? engine.usesOilBinance() : Boolean(options.oilBinanceBinding))
      || (bitgetKoru ? bitgetKoru.usesOilBinance() : (bitgetKoruDegradedReason !== null && hasConfiguredOilBinance())),
    usesOilOkx: () => (legacyBlocker !== null && hasConfiguredOilOkx())
      || (bitgetKoru ? bitgetKoru.usesOilOkx() : (bitgetKoruDegradedReason !== null && hasConfiguredOilOkx())),
    busySymbols: () => (engine ? engine.busyBinanceSymbols() : new Set<string>()),
    oilSwitchBlockers(): string[] {
      const blockers: string[] = [];
      if (legacyBlocker && hasConfiguredOilOkx()) blockers.push(legacyBlocker);
      if (engine) {
        blockers.push(...engine.oilSwitchBlockers());
      } else if (degradedReason !== null && options.oilBinanceBinding) {
        blockers.push(`除息套利状态库不可用（${degradedReason}），暂无法确认是否占用主服务 Binance`);
      }
      if (bitgetKoru) {
        const claims = bitgetKoru.l205Claims();
        const oilBinanceBusy = claims.some(claim => claim.venue === 'binance' && claim.accountSource === 'oil' && (claim.inFlight || claim.attention || claim.owning));
        const oilOkxBusy = claims.some(claim => claim.venue === 'okx' && claim.accountSource === 'oil' && (claim.inFlight || claim.attention || claim.owning));
        if (oilBinanceBusy) {
          blockers.push('除息套利（Bitget 50× 四腿）正在使用主服务托管 Binance 账户且存在持仓或未结束任务，请先平仓或核清');
        }
        if (oilOkxBusy) {
          blockers.push('除息套利（Bitget 50× 四腿）正在使用主服务托管 OKX 账户且存在持仓或未结束任务，请先平仓或核清');
        }
      } else if (bitgetKoruDegradedReason !== null) {
        if (hasConfiguredOilBinance()) {
          blockers.push(`除息套利 Bitget 四腿状态库不可用（${bitgetKoruDegradedReason}），暂无法确认是否占用主服务 Binance`);
        }
        if (hasConfiguredOilOkx()) {
          blockers.push(`除息套利 Bitget 四腿状态库不可用（${bitgetKoruDegradedReason}），暂无法确认是否占用主服务 OKX`);
        }
      }
      return blockers;
    },
    hlSignerAddresses: () => (accounts ? accounts.hlSignerAddresses() : []),
    bitgetKoruL205Claims() {
      const claims = currentClaims();
      if (!legacyBlocker) return claims;
      // 旧库可能涉及多个已移除的 UID，不能按当前凭据猜测归属。只隔离旧模块的两个 OKX 合约。
      return [{
        venue: 'okx', uid: '*', accountSource: 'native', symbols: ['EWYUSDT', 'KORUUSDT'],
        inFlight: false, attention: true, owning: true, qtyBySymbol: {}, legacyOkxBlocker: legacyBlocker,
      }, ...claims];
    },
  };
}
