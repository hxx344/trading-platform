// Apyx 闪电循环贷生命周期控制、幂等指令、人工操作与主循环维护子模块。
import { randomUUID } from 'node:crypto';
import { ContractError } from '../../contracts.ts';
import type { AccountSnapshot } from '../../contracts.ts';
import { cmp, isZero, sub } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import { APYX_HEDGE_SYMBOL } from '../contracts.ts';
import { hedgeAccountKey, idleAutoResumeView } from '../exec-types.ts';
import { submitFlashLoopTransaction } from '../flash-loop-builder.ts';
import type { FlashLoopCommandRecord, FlashLoopPositionRecord, FlashLoopTxRecord } from '../flash-loop-store.ts';
import { FLASH_LOOP_CONFIG_BOUNDS, FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS, sanitizeFlashLoopError, validateFlashLoopConfig } from '../flash-loop-types.ts';
import type { FlashLoopMode, FlashLoopRouterPreference } from '../flash-loop-types.ts';
import { flashLoopExpectedCodeHash, flashLoopIdentityPrivateKey, flashLoopOperatorAddress, flashLoopVaultAddress, planFlashLoopOperatorTx, signFlashLoopOperatorTx } from '../flash-loop-wallet.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { reduceRiskBlockingTxs } from './exit-keeper.ts';
import { manualShortCloseReason } from './receipt-events.ts';
import { ACTIVE_TICK_MS, DRAIN_WAIT_MS, IDLE_TICK_MS, MAX_SANE_VAULT_RATE, STRC_MAX_STALE_MS, UNSETTLED_HEDGE_RECHECK_MS, hashPayload, minFlashLoopLiveTestEquityRaw, parseOptionalApyHumanAmount, parseOptionalRawUint, rejectionCodeOf, requireSessionIdToken } from './types.ts';
import type { EmergencyPauseTxContext, FlashLoopHaltKind, FlashLoopLoopContext, FlashLoopStateView, OpenTxContext } from './types.ts';
import { verifyRpcUrlsMainnetChainId } from './wallet-rpc.ts';

export function scheduleHalt(eng: FlashLoopEngineHost, reason: string, kind: FlashLoopHaltKind = 'security', modeOverride?: FlashLoopMode): void {
  const p = eng.triggerHalt(reason, kind, modeOverride).catch(err => {
    eng.log(`异步触发循环贷熔断异常：${sanitizeFlashLoopError(err)}`);
  }).finally(() => {
    eng.pendingHalts.delete(p);
  });
  eng.pendingHalts.add(p);
}

export async function triggerHalt(eng: FlashLoopEngineHost, reason: string, kind: FlashLoopHaltKind = 'security', modeOverride?: FlashLoopMode): Promise<void> {
  eng.controlEpoch++;
  for (const ctrl of eng.liveTestOpenAbortCtrls) {
    ctrl.abort();
  }
  eng.stopBlockWatcher();
  eng.stopMevShareStream();
  eng.releaseL205Activation();
  const hadPending = eng.pendingAutoResume;
  eng.pendingAutoResume = null;
  eng.confirmedBinanceAccountKey = null;
  if (hadPending || eng.autoResumeView.state === 'pending') {
    eng.autoResumeView = {
      state: 'blocked',
      targetStatus: hadPending?.intent.desiredStatus ?? eng.autoResumeView.targetStatus,
      targetMode: hadPending?.intent.mode ?? eng.autoResumeView.targetMode,
      message: `触发循环贷熔断停机，已终止自动恢复：${reason}`,
      at: eng.now(),
      attempts: (hadPending?.attempts ?? eng.autoResumeView.attempts) + 1,
      lastError: reason,
    };
  }
  // 红线 #4：安全类熔断优先级永远高于运维类熔断，绝不被后续 ops 降级覆写
  const effectiveKind: FlashLoopHaltKind = eng.haltKind === 'security' || kind === 'security' ? 'security' : 'ops';
  const prevSavedHaltMode = eng.store.getMeta('halt_mode');
  const hasLiveExposure = eng.mode === 'live'
    || modeOverride === 'live'
    || prevSavedHaltMode === 'live'
    || eng.inFlightLiveTestOpenCount > 0
    || eng.store.listActivePositions('live').length > 0
    || eng.store.listPendingExecTxs('live').length > 0
    || Boolean(eng.onchainStatus?.positionState && eng.onchainStatus.positionState.debt > 0n);
  const effectiveHaltMode: FlashLoopMode = hasLiveExposure ? 'live' : 'observe';
  if (eng.status === 'halted' && eng.haltReason === reason && eng.haltKind === effectiveKind && prevSavedHaltMode === effectiveHaltMode) return;
  eng.status = 'halted';
  eng.haltReason = reason;
  eng.haltKind = effectiveKind;
  eng.lastError = reason;
  try {
    eng.store.tx(() => {
      eng.store.setMeta('halt_reason', reason);
      eng.store.setMeta('halt_kind', effectiveKind);
      eng.store.setMeta('halt_mode', effectiveHaltMode);
      eng.store.clearRuntimeIntent();
    });
  } catch (err) {
    eng.log(`落盘 halt_reason 失败：${sanitizeFlashLoopError(err)}`);
  }
  eng.onAlert?.('apyx-fault', `【Apyx 循环贷熔断停机（${effectiveKind === 'security' ? '安全级' : '运维级'}）】${reason}`);
}

export function setLastKnownCappedCr(eng: FlashLoopEngineHost, cr: number | null): void {
  const next = cr !== null && Number.isFinite(cr) && cr > 0 ? cr : null;
  eng.lastKnownCappedCr = next;
  try {
    eng.store.setLastKnownCappedCr(next);
  } catch {
    // ignore transient meta write error
  }
}

/** P1 #3（feed-store #10/#35）：允许运维人工重置循环贷进程内缓存的 apyVaultRatePeak（接收 http.ts 透传的 feedRes.peak，缺参时仅采信新鲜且 <=100 的已确认峰值）。 */
export function resetVaultRatePeak(eng: FlashLoopEngineHost, overridePeak?: number | null): { previousPeak: number | null; peak: number | null } {
  const previousPeak = eng.apyVaultRatePeak;
  let nextPeak: number | null;
  if (overridePeak !== undefined) {
    nextPeak = overridePeak !== null && Number.isFinite(overridePeak) && overridePeak > 0 && overridePeak <= MAX_SANE_VAULT_RATE
      ? overridePeak
      : null;
  } else {
    const snap = eng.getMonitorSnapshot();
    const confirmed = snap.protocol.apyVaultRatePeak;
    const rpcFresh = snap.sources.rpc.ok && !snap.stale;
    nextPeak = rpcFresh
      && typeof confirmed === 'number'
      && Number.isFinite(confirmed)
      && confirmed > 0
      && confirmed <= MAX_SANE_VAULT_RATE
      ? confirmed
      : null;
  }
  eng.apyVaultRatePeak = nextPeak;
  return { previousPeak, peak: nextPeak };
}

/** 跨轨道契约（供 http.ts 调用）：允许运维人工重置循环贷进程内及持久化缓存的 apxSupplyBaseline，行为对齐 resetVaultRatePeak。 */
export async function resetSupplyBaseline(eng: FlashLoopEngineHost,
  overrideSupply?: number | null,
): Promise<{ previousSupply: number | null; baselineSupply: number | null }> {
  const previousSupply = eng.apxSupplyBaseline;
  let nextBaseline: number | null;
  if (overrideSupply !== undefined) {
    nextBaseline = overrideSupply !== null && Number.isFinite(overrideSupply) && overrideSupply > 0
      ? overrideSupply
      : null;
  } else {
    const snap = eng.getMonitorSnapshot();
    const confirmed = snap.protocol.apxTotalSupply;
    const rpcFresh = snap.sources.rpc.ok && !snap.stale;
    nextBaseline = rpcFresh && typeof confirmed === 'number' && Number.isFinite(confirmed) && confirmed > 0
      ? confirmed
      : null;
  }
  eng.apxSupplyBaseline = nextBaseline;
  try {
    eng.store.setMeta('apx_supply_baseline', nextBaseline !== null ? String(nextBaseline) : null);
  } catch {
    // ignore transient meta write error
  }
  return { previousSupply, baselineSupply: nextBaseline };
}

export function isHighFreqNeeded(eng: FlashLoopEngineHost): boolean {
  if (eng.status === 'running') return true;
  if (eng.pendingAutoResume !== null) return true;
  if (eng.store.listActivePositions().length > 0) return true;
  if (eng.store.listPendingTxs().length > 0) return true;
  if (eng.store.listTipConfirmedTxs('live').length > 0) return true;
  if (eng.onchainStatus?.positionState && eng.onchainStatus.positionState.debt > 0n) return true;
  return false;
}

/** 供 oil 开关及 L205 跨模块隔离使用。 */
export function busy(eng: FlashLoopEngineHost): string[] {
  const reasons: string[] = [];
  if (eng.mode === 'live' && (eng.status === 'running' || eng.status === 'paused')) {
    reasons.push('Apyx apyUSD 循环贷处于实盘运行/暂停态，请先在循环贷页签停止实盘');
  } else if (eng.pendingAutoResume?.intent.mode === 'live') {
    reasons.push('Apyx apyUSD 循环贷正在等待重启自动恢复实盘，请等待恢复完成或取消自动恢复');
  }
  const livePositions = eng.store.listActivePositions('live');
  if (livePositions.length > 0) {
    reasons.push(`Apyx 循环贷仍有 ${livePositions.length} 笔未平仓实盘持仓`);
  }
  const pendingTxs = eng.store.listPendingTxs('live');
  if (pendingTxs.length > 0) {
    reasons.push(`Apyx 循环贷仍有 ${pendingTxs.length} 笔在途链上交易`);
  }
  const tipConfirmedTxs = eng.store.listTipConfirmedTxs('live');
  if (tipConfirmedTxs.length > 0) {
    reasons.push(`Apyx 循环贷仍有 ${tipConfirmedTxs.length} 笔未到达 finalized 终局的实盘链上交易`);
  }
  const unsettledHedges = eng.store.listUnsettledHedges().filter(h => h.mode === 'live');
  if (unsettledHedges.length > 0) {
    reasons.push(`Apyx 循环贷仍有 ${unsettledHedges.length} 笔未结清实盘 STRC 对冲单`);
  }
  if (eng.hedger.activeInFlightCount() > 0) {
    reasons.push('Apyx 循环贷仍有在途 Binance STRC 对冲请求');
  }
  if (eng.inFlightLiveTestOpenCount > 0 || eng.liveTestOpenAbortCtrls.size > 0) {
    reasons.push('Apyx 循环贷正在执行实盘开仓/试单');
  }
  return reasons;
}

/** 同步抢占在途与已排队主网实盘试单（Kill-Switch / stop 前置调用）：先递增 controlEpoch 并中止签名前控制器，再回报当前在途链上交易与未结对冲计数。 */
export function preemptInFlightLiveTestOpens(eng: FlashLoopEngineHost): {
  preempted: boolean;
  inFlightLiveTestOpens: number;
  pendingLiveTxs: number;
  unsettledLiveHedges: number;
} {
  const inFlightLiveTestOpens = Math.max(eng.inFlightLiveTestOpenCount, eng.liveTestOpenAbortCtrls.size);
  const hadInFlight = inFlightLiveTestOpens > 0;
  if (hadInFlight) {
    eng.controlEpoch++;
    for (const ctrl of eng.liveTestOpenAbortCtrls) {
      ctrl.abort();
    }
  }
  return {
    preempted: hadInFlight,
    inFlightLiveTestOpens,
    pendingLiveTxs: eng.store.listPendingExecTxs('live').length,
    unsettledLiveHedges: eng.store.listUnsettledHedges().filter(h => h.mode === 'live').length,
  };
}

/** 供 CoW ApyxExecEngine 与 native-spread L205 双向防撞使用（P1-7 加固）。 */
export function busySymbols(eng: FlashLoopEngineHost): ReadonlySet<string> {
  if (eng.busy().length > 0 && eng.hedgeActiveForCurrentConfig('live')) {
    return new Set([APYX_HEDGE_SYMBOL]);
  }
  const activeLive = eng.store.listActivePositions('live');
  const hasHedgeExposureOrPending = activeLive.some(p =>
    cmp(sub(p.hedgeQty, p.unwoundHedgeQty), '0') > 0
    || p.status === 'hedging'
    || (p.status === 'attention' && (!isZero(p.hedgeQty) || !isZero(p.unwoundHedgeQty) || p.binanceAccountKey !== null)),
  );
  if (hasHedgeExposureOrPending) {
    return new Set([APYX_HEDGE_SYMBOL]);
  }
  if (eng.store.listUnsettledHedges().some(h => h.mode === 'live')) {
    return new Set([APYX_HEDGE_SYMBOL]);
  }
  const pendingOpensWithHedge = eng.store.listPendingExecTxs('live').some(tx => {
    if (tx.kind !== 'open' || !tx.contextJson) return false;
    try {
      const ctx = JSON.parse(tx.contextJson) as Partial<OpenTxContext>;
      return ctx.enableBinanceHedge === true;
    } catch {
      // P1-7：JSON 损坏时 fail-closed 视为占用 STRCUSDT
      return true;
    }
  });
  if (pendingOpensWithHedge) {
    return new Set([APYX_HEDGE_SYMBOL]);
  }
  return new Set();
}

export function command(eng: FlashLoopEngineHost, requestId: string, subject: string): FlashLoopCommandRecord | null {
  return eng.store.getCommand(requestId, subject);
}

export function enqueueLifecycle<T>(eng: FlashLoopEngineHost, fn: () => Promise<T>): Promise<T> {
  const next = eng.lifecycleQueue.then(fn, fn);
  eng.lifecycleQueue = next.catch(() => undefined);
  return next;
}

export function enqueueTxWork<T>(eng: FlashLoopEngineHost, fn: () => Promise<T>): Promise<T> {
  const next = eng.txExecQueue.then(fn, fn);
  eng.txExecQueue = next.catch(() => undefined);
  return next;
}

async function runIdempotent<T>(eng: FlashLoopEngineHost,
  operation: string,
  requestId: string,
  subject: string,
  payload: unknown,
  referenceKind: string,
  execute: (markDispatched: () => void) => Promise<{ referenceId: string; value: T }>,
): Promise<T> {
  const payloadHash = hashPayload(operation, payload);
  const existing = eng.store.getCommand(requestId, subject);
  if (existing) {
    if (existing.operation !== operation || existing.payloadHash !== payloadHash) {
      throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
    }
    if (existing.state === 'rejected') {
      const errBody = (() => { try { return JSON.parse(existing.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
      throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
    }
    return JSON.parse(existing.responseJson) as T;
  }

  const flightKey = `${subject}\0${requestId}`;
  const running = eng.inFlightCommands.get(flightKey);
  if (running) {
    if (running.operation !== operation || running.payloadHash !== payloadHash) {
      throw new ContractError(409, 'request_reused', '该 requestId 正在用于不同操作或不同参数');
    }
    return running.promise as Promise<T>;
  }

  const task = eng.enqueueLifecycle(async () => {
    const recheck = eng.store.getCommand(requestId, subject);
    if (recheck) {
      if (recheck.operation !== operation || recheck.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
      }
      if (recheck.state === 'rejected') {
        const errBody = (() => { try { return JSON.parse(recheck.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
        throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
      }
      return JSON.parse(recheck.responseJson) as T;
    }

    let dispatched = false;
    const markDispatched = () => { dispatched = true; };
    try {
      const { referenceId, value } = await execute(markDispatched);
      eng.store.saveCommand({
        requestId,
        subject,
        operation,
        state: 'accepted',
        rejectionCode: null,
        referenceKind,
        referenceId,
        payloadHash,
        responseJson: JSON.stringify(value),
        acceptedAt: eng.now(),
      });
      return value;
    } catch (error) {
      const isPreflightDefinitive = !dispatched
        && error instanceof ContractError
        && ((error.status >= 400 && error.status < 500) || error.status === 502 || error.status === 503);
      if (isPreflightDefinitive) {
        eng.store.saveCommand({
          requestId,
          subject,
          operation,
          state: 'rejected',
          rejectionCode: rejectionCodeOf(error),
          referenceKind,
          referenceId: 'rejected',
          payloadHash,
          responseJson: JSON.stringify({ status: error.status, code: error.code, message: error.message }),
          acceptedAt: eng.now(),
        });
      }
      throw error;
    }
  }).finally(() => {
    eng.inFlightCommands.delete(flightKey);
  });

  eng.inFlightCommands.set(flightKey, { subject, operation, payloadHash, promise: task });
  return task;
}

// ---- Write Control APIs (Numbered Idempotent Commands) ----

export function saveConfig(eng: FlashLoopEngineHost, input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string): Promise<FlashLoopStateView> {
  return runIdempotent(eng,
    'fl-config',
    input.requestId,
    subject,
    { expectedRevision: input.expectedRevision, config: input.config },
    'apyx-fl-config',
    async () => {
      if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
      }
      const validated = validateFlashLoopConfig(input.config);
      if (eng.mode === 'live' && (eng.status === 'running' || eng.status === 'paused') && eng.wallet) {
        const liveMarketMeta = eng.activeMarketMeta('live');
        const nextMarketKey = validated.marketKey ?? 'apyusd-usdc';
        if (liveMarketMeta.marketKey !== nextMarketKey) {
          throw new ContractError(
            409,
            'market_mismatch',
            `实盘运行/暂停期间禁止将策略市场切换为 ${nextMarketKey}（已绑定金库市场为 ${liveMarketMeta.marketKey}），请先停止会话后再切换`,
          );
        }
      }
      const prevRpcUrlsKey = eng.configState.config.rpcUrls.join('\0');
      const rpcUrlsChanged = validated.rpcUrls.join('\0') !== prevRpcUrlsKey;
      // P2-38：更新配置 rpcUrls 前强校验全部端点 eth_chainId === 1n（以太坊主网），防异链 RPC 污染配置池
      if (rpcUrlsChanged && validated.rpcUrls.length > 0) {
        await verifyRpcUrlsMainnetChainId(eng, validated.rpcUrls, eng.ioStopCtrl.signal);
        if (eng.closed || eng.draining || eng.ioStopCtrl.signal.aborted) {
          throw new ContractError(409, 'engine_stopped', '服务正在停机，已中止保存循环贷 RPC 配置');
        }
      }
      try {
        eng.configState = eng.store.saveConfig(validated, input.expectedRevision, eng.now());
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('revision_mismatch:')) {
          throw new ContractError(409, 'config_changed', '循环贷参数已被其他页面修改，请先刷新再保存');
        }
        throw error;
      }
      if (rpcUrlsChanged) {
        const wasRunning = eng.status === 'running';
        eng.stopBlockWatcher();
        eng.resetBlockHeightState(true);
        if (wasRunning) {
          eng.startBlockWatcher();
        }
      }
      if (eng.status === 'running' || eng.status === 'paused') {
        if (eng.mode === 'live' && !validated.enableBinanceHedge) {
          eng.confirmedBinanceAccountKey = null;
        }
        eng.persistRuntimeIntent(eng.status);
        if (eng.status === 'running' && eng.mode === 'live') {
          if (validated.mevShareEnabled && !eng.mevShareStream) {
            eng.startMevShareStream();
          } else if (!validated.mevShareEnabled && eng.mevShareStream) {
            eng.stopMevShareStream();
          }
        }
      } else if (eng.pendingAutoResume !== null) {
        eng.blockAutoResume(
          eng.pendingAutoResume.intent,
          '等待重启自动恢复期间循环贷参数已修改，请核对最新参数后手动启动',
          eng.pendingAutoResume.attempts,
        );
      }
      return { referenceId: `fl-rev-${eng.configState.revision}`, value: eng.stateView() };
    },
  );
}

export function start(eng: FlashLoopEngineHost, input: {
  requestId: string;
  mode: unknown;
  expectedRevision: unknown;
  confirmWallet?: string | null;
  confirmBinanceAccount?: string | null;
}, subject: string): Promise<FlashLoopStateView> {
  return runIdempotent(eng, 'fl-start', input.requestId, subject, input, 'apyx-fl-session', async () => {
    if (eng.closed || eng.draining || eng.loopStopCtrl.signal.aborted) {
      throw new ContractError(503, 'stopping', '服务正在停止，禁止启动循环贷');
    }
    if (input.mode !== 'observe' && input.mode !== 'live') {
      throw new ContractError(400, 'invalid_mode', 'mode 须为 observe 或 live');
    }
    if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
    }
    if (input.expectedRevision !== eng.configState.revision) {
      throw new ContractError(409, 'config_changed', '页面所见参数版本已过期，请刷新后重新确认');
    }
    if (eng.status === 'running' && eng.mode === input.mode) {
      return { referenceId: eng.sessionId ?? 'running', value: eng.stateView() };
    }
    if (eng.status === 'running' && eng.mode !== input.mode) {
      throw new ContractError(409, 'mode_conflict', '请先停止当前循环贷会话再切换观察/实盘模式');
    }

    const useHedge = eng.hedgeActiveForCurrentConfig(input.mode);
    const l205AccKey = input.mode === 'live' && useHedge && eng.binanceBinding
      ? hedgeAccountKey(eng.binanceBinding)
      : null;
    const l205Extra = { readLocalL205: eng.readLocalL205, peerBusySymbols: eng.peerBusySymbols };
    let claimedToken: symbol | null = null;
    let activationCommitted = false;

    try {
      if (input.mode === 'live') {
        // P1-7：在异步预检前立刻登记进程级同步占号锁，彻底消除 CoW 与循环贷并发 start() TOCTOU 竞态
        if (useHedge && eng.l205Coordinator && l205AccKey) {
          const claim = eng.l205Coordinator.beginActivation('flash_loop', l205AccKey, l205Extra);
          if (!claim.ok) {
            throw new ContractError(409, 'l205_blocked', claim.reason);
          }
          claimedToken = claim.token;
        }

        if (!eng.bootRecovered) {
          await eng.recoverOnBoot(eng.ioStopCtrl.signal);
        }
        if (!eng.bootRecovered) {
          throw new ContractError(409, 'recovery_incomplete', `冷启动恢复尚未完成：${eng.bootRecoveryError ?? '未知原因'}`);
        }
        if (!eng.wallet) {
          throw new ContractError(409, 'wallet_missing', '请先绑定通用循环贷金库（MorphoLoopVault）');
        }
        const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
        if (!liveWallet) {
          throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已移除（L207）');
        }
        const vaultAddr = flashLoopVaultAddress(liveWallet);
        if (!input.confirmWallet || lower(input.confirmWallet.trim()) !== vaultAddr) {
          throw new ContractError(409, 'wallet_mismatch', '二次确认的循环贷金库地址与当前服务端地址不一致');
        }
        const marketMismatch = eng.checkLiveMarketConfigMismatch();
        if (marketMismatch) {
          throw new ContractError(409, 'live_not_ready', marketMismatch);
        }
        if (useHedge) {
          if (!eng.hedger.configured() || !eng.binanceBinding) {
            throw new ContractError(409, 'binance_missing', '已启用 Binance 对冲但未配置 oil 的 Binance 执行账户');
          }
          const confirmedAcc = typeof input.confirmBinanceAccount === 'string' ? input.confirmBinanceAccount.trim() : '';
          if (!confirmedAcc || confirmedAcc !== eng.binanceBinding.accountId) {
            throw new ContractError(409, 'binance_mismatch', '启用 Binance 对冲启动实盘时，必须二次确认当前 Binance 执行账户编号');
          }
          try {
            await eng.hedger.readRules(eng.ioStopCtrl.signal, true);
            await eng.hedger.readBook(eng.ioStopCtrl.signal, STRC_MAX_STALE_MS);
          } catch (error) {
            throw new ContractError(502, 'binance_unavailable', `Binance STRCUSDT 预检失败：${sanitizeFlashLoopError(error)}`);
          }
          await eng.refreshL205Status(eng.ioStopCtrl.signal, true);
          if (eng.l205BlockedReason) {
            throw new ContractError(409, 'l205_blocked', eng.l205BlockedReason);
          }
        }
        const prevOnchain = eng.onchainStatus;
        await eng.refreshWalletOnchainState(eng.ioStopCtrl.signal, true);
        if (!eng.onchainStatus || eng.onchainStatus === prevOnchain || eng.onchainError) {
          throw new ContractError(502, 'rpc_unavailable', `无法核对循环贷金库链上状态：${eng.onchainError ?? '节点不可用'}`);
        }
        const blockers = eng.computeLiveBlockers();
        if (blockers.length > 0) {
          throw new ContractError(409, 'live_not_ready', blockers[0]!);
        }
        // L091/L207：全部异步预检完成后、提交切态前最后同步复核磁盘热钱包未被吊销
        if (!eng.wallet || !eng.ensureWalletOnDisk(eng.wallet)) {
          throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已被移除或变更（L207）');
        }
        // P1-7：同步提交激活锁（与其后 status='running' 之间绝无 await）
        if (claimedToken !== null && eng.l205Coordinator && l205AccKey) {
          const committed = eng.l205Coordinator.commitActivation('flash_loop', l205AccKey, claimedToken, l205Extra);
          if (!committed.ok) {
            throw new ContractError(409, 'l205_blocked', committed.reason);
          }
          eng.l205ActivationToken = claimedToken;
          activationCommitted = true;
        }
      }

      const wasHalted = eng.haltReason !== null;
      eng.mode = input.mode;
      eng.status = 'running';
      eng.sessionSeq++;
      eng.sessionId = `fl-s-${eng.now()}-${eng.sessionSeq}`;
      eng.controlEpoch++;
      eng.haltReason = null;
      eng.haltKind = null;
      eng.lastError = null;
      eng.cooldownUntil = null;
      eng.simConsecutiveReverts = 0;
      eng.pendingAutoResume = null;
      eng.autoResumeView = idleAutoResumeView();
      eng.confirmedBinanceAccountKey = input.mode === 'live' && useHedge
        ? hedgeAccountKey(eng.binanceBinding)
        : null;
      if (wasHalted) {
        // 人工排查熔断后重新手动启动，按当前新一轮基线重新跟踪 CR 骤降
        eng.lastKnownCappedCr = null;
      }
      eng.store.tx(() => {
        eng.store.setMeta('halt_reason', null);
        eng.store.setMeta('halt_kind', null);
        eng.store.setMeta('halt_mode', null);
        if (wasHalted) eng.store.setLastKnownCappedCr(null);
        eng.store.setMeta('last_drained_at', null);
        eng.persistRuntimeIntent('running');
      });
      eng.persistAliveHeartbeat(true);
      eng.startBlockWatcher();
      eng.onWakeFeed?.();
      const startedCfg = eng.configState.config;
      const startedLadderLabel = `折价阶梯 ${startedCfg.discountLadder.length} 档（>=${startedCfg.discountLadder[0]!.minDiscountPct}%，最高 LTV ${Math.max(...startedCfg.discountLadder.map(r => r.targetSafeLtvPct))}%）`;
      const startedMarketMeta = eng.activeMarketMeta(input.mode);
      eng.onAlert?.(
        'apyx-progress',
        `【Apyx 循环贷已启动】模式：${input.mode === 'live' ? '实盘' : '观察'}，市场 ${startedMarketMeta.marketKey}，${startedLadderLabel}，单笔自有 ${startedCfg.equityPerTradeUsdc} ${startedMarketMeta.loanSymbol}，提交通道 ${startedCfg.submitMode}`,
      );
      return { referenceId: eng.sessionId, value: eng.stateView() };
    } finally {
      if (claimedToken !== null && !activationCommitted && eng.l205Coordinator) {
        eng.l205Coordinator.releaseActivation('flash_loop', claimedToken);
      }
    }
  });
}

export function pause(eng: FlashLoopEngineHost, input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<FlashLoopStateView> {
  // P0-1：pause 入队前同步抢占在途实盘开仓/试单并递增 controlEpoch，防排队等待期间抢先签发实盘交易
  if (
    isFreshCommandRequest(eng, input.requestId, subject)
    && eng.status === 'running'
    && typeof input.expectedSessionId === 'string'
    && input.expectedSessionId.trim() !== ''
    && eng.sessionId === input.expectedSessionId.trim()
  ) {
    eng.preemptInFlightLiveTestOpens();
    eng.controlEpoch++;
  }
  return runIdempotent(eng, 'fl-pause', input.requestId, subject, input, 'apyx-fl-session', async () => {
    const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
    if (eng.status === 'halted') {
      throw new ContractError(409, 'halted', '当前处于熔断停机状态，请排查后重新启动');
    }
    if (!eng.sessionId || eng.sessionId !== expectedSessionId) {
      throw new ContractError(409, 'session_mismatch', '循环贷会话编号已变更，请刷新页面核对');
    }
    if (eng.status === 'running') {
      eng.controlEpoch++;
      eng.status = 'paused';
      eng.pendingAutoResume = null;
      eng.autoResumeView = idleAutoResumeView();
      eng.persistRuntimeIntent('paused');
      eng.stopBlockWatcher();
      eng.stopMevShareStream();
    }
    return { referenceId: eng.sessionId, value: eng.stateView() };
  });
}

export function stop(eng: FlashLoopEngineHost, input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<FlashLoopStateView> {
  // P0-1：stop 排队前即刻同步抢占匹配会话下的在途实盘试单，防止 liveTestOpen 在 stop 排队等待期间完成签名广播
  if (
    isFreshCommandRequest(eng, input.requestId, subject)
    && typeof input.expectedSessionId === 'string'
    && input.expectedSessionId.trim() !== ''
    && eng.sessionId === input.expectedSessionId.trim()
  ) {
    eng.controlEpoch++;
    for (const ctrl of eng.liveTestOpenAbortCtrls) {
      ctrl.abort();
    }
  }
  return runIdempotent(eng, 'fl-stop', input.requestId, subject, input, 'apyx-fl-session', async () => {
    const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
    if (eng.sessionId !== expectedSessionId) {
      throw new ContractError(409, 'session_mismatch', '循环贷会话编号已变更，请刷新页面核对');
    }
    eng.controlEpoch++;
    eng.stopBlockWatcher();
    eng.stopMevShareStream();
    eng.releaseL205Activation();
    eng.confirmedBinanceAccountKey = null;
    eng.clearPendingAutoResumeAndIntent(true);
    if (eng.status !== 'halted') {
      eng.status = 'stopped';
      eng.sessionId = null;
    }
    return { referenceId: expectedSessionId, value: eng.stateView() };
  });
}

export function cancelAutoResume(eng: FlashLoopEngineHost): Promise<FlashLoopStateView> {
  if (eng.pendingAutoResume !== null && eng.status === 'stopped') {
    eng.pendingAutoResume.canceled = true;
    eng.controlEpoch++;
    eng.autoResumeAttemptCtrl?.abort();
  }
  return eng.enqueueLifecycle(async () => {
    if (eng.pendingAutoResume !== null) {
      eng.controlEpoch++;
      eng.confirmedBinanceAccountKey = null;
      eng.clearPendingAutoResumeAndIntent(true);
      return eng.stateView();
    }
    if (eng.status === 'running' || eng.status === 'paused') {
      throw new ContractError(409, 'already_resumed', '循环贷自动恢复已完成，引擎当前处于运行/暂停态，如需停机请点击停止会话');
    }
    if (eng.autoResumeView.state !== 'idle') {
      eng.autoResumeView = idleAutoResumeView();
    }
    return eng.stateView();
  });
}

export async function manualTrigger(eng: FlashLoopEngineHost, input: {
  requestId: string;
  expectedSessionId: unknown;
  confirmWallet: unknown;
  routerPreference?: unknown;
  equityUsdc?: unknown;
}, subject: string): Promise<FlashLoopStateView> {
  // P0-1：入队前同步捕获 entryEpoch 并登记签名前抢占中止控制器，确保 stop/pause/vaultEmergencyPause/triggerHalt 可实时抢占
  const entryEpoch = eng.controlEpoch;
  const isFresh = isFreshCommandRequest(eng, input.requestId, subject);
  const triggerCtrl = new AbortController();
  const onIoAbort = () => triggerCtrl.abort();
  let registered = false;
  const ensureRegistered = (): void => {
    if (registered) return;
    registered = true;
    if (eng.ioStopCtrl.signal.aborted) {
      triggerCtrl.abort();
    } else {
      eng.ioStopCtrl.signal.addEventListener('abort', onIoAbort, { once: true });
    }
    eng.liveTestOpenAbortCtrls.add(triggerCtrl);
  };
  if (isFresh) ensureRegistered();

  try {
    return await runIdempotent(eng, 'fl-trigger', input.requestId, subject, input, 'apyx-fl-tx', async markDispatched => {
      ensureRegistered();
      if (triggerCtrl.signal.aborted || eng.controlEpoch !== entryEpoch) {
        throw new ContractError(409, 'session_changed', '手动开仓排队期间已被急停、停机或状态变更抢占中止（L202）');
      }
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (eng.status !== 'running' || eng.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '循环贷未在匹配会话中运行，请刷新核对');
      }
      const assertNotPreempted = (stage: string): void => {
        if (triggerCtrl.signal.aborted || eng.controlEpoch !== entryEpoch || eng.status !== 'running' || eng.sessionId !== expectedSessionId) {
          throw new ContractError(409, 'session_changed', `${stage}期间已被急停、停机或状态变更抢占中止（L202）`);
        }
      };
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 confirmWallet 确认地址');
      }
      const vaultAddr = eng.vaultAddress();
      if (eng.mode === 'live') {
        if (!vaultAddr) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库');
        if (lower(input.confirmWallet.trim()) !== vaultAddr) {
          throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
        }
      } else if (vaultAddr && lower(input.confirmWallet.trim()) !== vaultAddr && lower(input.confirmWallet.trim()) !== 'observe') {
        throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
      }

      let routerPreference = eng.configState.config.routerPreference;
      if (input.routerPreference !== undefined) {
        if (
          input.routerPreference !== 'auto'
          && input.routerPreference !== 'paraswap'
          && input.routerPreference !== 'pendle'
          && input.routerPreference !== 'curve_ng'
          && input.routerPreference !== 'adapter'
        ) {
          throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter（仅执行白名单路由器）');
        }
        routerPreference = input.routerPreference;
      }
      let equityUsdc = eng.configState.config.equityPerTradeUsdc;
      if (input.equityUsdc !== undefined) {
        const B = FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc;
        if (typeof input.equityUsdc !== 'number' || !Number.isFinite(input.equityUsdc) || input.equityUsdc < B.min || input.equityUsdc > B.max) {
          throw new ContractError(400, 'invalid_amount', `equityUsdc 须介于 ${B.min} 与 ${B.max} 之间`);
        }
        equityUsdc = input.equityUsdc;
      }

      if (eng.wallet) {
        const refreshed = await eng.refreshWalletOnchainState(triggerCtrl.signal, true);
        assertNotPreempted('手动开仓链上核对');
        if (eng.mode === 'live' && (!refreshed || eng.onchainError || !eng.onchainStatus || eng.onchainStatus.error)) {
          throw new ContractError(502, 'rpc_unavailable', `无法核对循环贷金库最新链上状态：${eng.onchainError ?? eng.onchainStatus?.error ?? '节点不可用'}`);
        }
      }
      if (eng.mode === 'live' && eng.hedgeActiveForCurrentConfig()) {
        await eng.refreshL205Status(triggerCtrl.signal, true);
        assertNotPreempted('手动开仓 L205 核验');
      }
      const snap = eng.getMonitorSnapshot();
      const strc = eng.activeMarketMeta().requiresStrcHedge
        ? await eng.sampleStrcPrice(snap, triggerCtrl.signal)
        : { price: null, fresh: true, fromBinanceConnector: false };
      assertNotPreempted('手动开仓采样');
      const ctx = eng.deriveMarketContext(snap, strc.price, eng.mode, strc.fromBinanceConnector);
      // P1-6：复用统一实盘安全门禁，仅豁免首档折价触发线与开仓冷却
      const gate = eng.checkOpenSafetyGates(snap, strc.fresh, ctx, eng.now(), { checkOpportunity: false });
      if (!gate.ok) {
        if (gate.halt) eng.scheduleHalt(gate.message, gate.haltKind ?? 'security');
        throw new ContractError(409, gate.code, gate.message);
      }

      const blockNum = eng.lastBlockNumber ?? eng.onchainStatus?.blockNumber ?? snap.blockNumber ?? 0;
      const res = await eng.executeOpenLoop({
        blockNumber: blockNum,
        snap,
        ctx,
        routerPreference,
        equityUsdc,
        expectedEpoch: entryEpoch,
        expectedSessionId,
        signal: triggerCtrl.signal,
        submitSignal: eng.ioStopCtrl.signal,
        manual: true,
        markDispatched,
      });
      return { referenceId: res.tx.txHash, value: eng.stateView() };
    });
  } finally {
    if (registered) {
      eng.liveTestOpenAbortCtrls.delete(triggerCtrl);
      eng.ioStopCtrl.signal.removeEventListener('abort', onIoAbort);
    }
  }
}

/**
 * 主网小额实盘开仓试单（不启动自动插针监控，不改写 status / mode / sessionId / runtime_intent）：
 * - 允许在 stopped / paused / running(live) 下执行；拒绝 halted / pendingAutoResume / running(observe)；
 * - 完整走 forMode='live' 实盘安全门禁、冷启动恢复、L207 磁盘钱包复验、L205 临时占号锁、跨金库账本核查、
 *   confirmWallet / confirmBinanceAccount 二次确认、白名单路由比价、maxBuyPrice 护栏前置校验与链上建仓/对冲闭环。
 */
async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw new ContractError(409, 'session_changed', '试单准备期间已被急停或状态变更抢占中止（L202）');
  }
  let onAbort: (() => void) | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new ContractError(409, 'session_changed', '试单准备期间已被急停或状态变更抢占中止（L202）'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function liveTestOpen(eng: FlashLoopEngineHost, input: {
  requestId: string;
  expectedRevision: unknown;
  confirmWallet: unknown;
  equityUsdc: unknown;
  routerPreference?: unknown;
  confirmBinanceAccount?: unknown;
  expectedSessionId?: unknown;
}, subject: string): Promise<FlashLoopStateView> {
  // P0-R2-1：在入队 lifecycleQueue 之前同步捕获 entryEpoch 并登记签名前中止控制器，
  // 确保任何已在队列中等待的 liveTestOpen 同样被 Kill-Switch / stop() / shutdown() 同步抢占，绝不漏网签发。
  const entryEpoch = eng.controlEpoch;
  const isFresh = isFreshCommandRequest(eng, input.requestId, subject);
  const liveTestCtrl = new AbortController();
  const onIoAbort = () => liveTestCtrl.abort();
  let registered = false;
  const ensureRegistered = (): void => {
    if (registered) return;
    registered = true;
    if (eng.ioStopCtrl.signal.aborted) {
      liveTestCtrl.abort();
    } else {
      eng.ioStopCtrl.signal.addEventListener('abort', onIoAbort, { once: true });
    }
    eng.liveTestOpenAbortCtrls.add(liveTestCtrl);
  };
  if (isFresh) ensureRegistered();

  try {
    return await runIdempotent(eng, 'fl-live-test-open', input.requestId, subject, input, 'apyx-fl-tx', async markDispatched => {
      ensureRegistered();
      if (liveTestCtrl.signal.aborted || eng.controlEpoch !== entryEpoch) {
        throw new ContractError(409, 'session_changed', '试单排队期间已被急停、停机或状态变更抢占中止（L202）');
      }
      if (eng.closed || eng.draining || eng.loopStopCtrl.signal.aborted) {
        throw new ContractError(503, 'stopping', '服务正在停止，禁止执行主网实盘试单');
      }
      if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
      }
      if (input.expectedRevision !== eng.configState.revision) {
        throw new ContractError(409, 'config_changed', '页面所见参数版本已过期，请刷新后重新确认');
      }
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== null) {
        const sid = requireSessionIdToken(input.expectedSessionId);
        if (eng.sessionId !== sid) {
          throw new ContractError(409, 'session_mismatch', '循环贷会话编号已变更，请刷新核对');
        }
      }
      if (eng.status === 'halted') {
        throw new ContractError(409, 'halted', `当前处于熔断停机状态（${eng.haltReason ?? '未知原因'}），请先排查`);
      }
      if (eng.pendingAutoResume !== null) {
        throw new ContractError(409, 'auto_resume_pending', '循环贷正在等待重启自动恢复，请等待恢复完成或先取消自动恢复');
      }
      if (eng.status === 'running' && eng.mode === 'observe') {
        throw new ContractError(409, 'observe_running', '当前正以观察模式自动运行，请先暂停或停止观察会话再执行主网实盘试单');
      }
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 confirmWallet 确认地址');
      }
      const B = FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS;
      if (typeof input.equityUsdc !== 'number' || !Number.isFinite(input.equityUsdc) || input.equityUsdc < B.min || input.equityUsdc > B.max) {
        throw new ContractError(400, 'invalid_amount', `主网实盘试单 equityUsdc 须介于 ${B.min} 与 ${B.max} 之间`);
      }
      const equityUsdc = input.equityUsdc;

      let routerPreference = eng.configState.config.routerPreference;
      if (input.routerPreference !== undefined) {
        if (
          input.routerPreference !== 'auto'
          && input.routerPreference !== 'paraswap'
          && input.routerPreference !== 'pendle'
          && input.routerPreference !== 'curve_ng'
          && input.routerPreference !== 'adapter'
        ) {
          throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter（仅执行白名单路由器）');
        }
        routerPreference = input.routerPreference;
      }

      const expectedEpoch = entryEpoch;
      const expectedSessionId = eng.sessionId;
      const useHedge = eng.hedgeActiveForCurrentConfig('live');
      const l205AccKey = useHedge && eng.binanceBinding ? hedgeAccountKey(eng.binanceBinding) : null;
      const l205Extra = { readLocalL205: eng.readLocalL205, peerBusySymbols: eng.peerBusySymbols };
      let tempL205Token: symbol | null = null;

      eng.inFlightLiveTestOpenCount++;
      try {
        // 同步占号锁：当未处于实盘会话持锁态时，在任何 await 之前先申请临时 L205 占号，防与 CoW 并发 TOCTOU
        if (useHedge && eng.l205Coordinator && l205AccKey && eng.l205ActivationToken === null) {
          const claim = eng.l205Coordinator.beginActivation('flash_loop', l205AccKey, l205Extra);
          if (!claim.ok) {
            throw new ContractError(409, 'l205_blocked', claim.reason);
          }
          tempL205Token = claim.token;
        }

        // P2-R2-2：不把单次试单的 liveTestCtrl.signal 传进共享 recoverOnBoot，仅在等待层竞速中止，避免误杀全局冷启动恢复
        if (!eng.bootRecovered) {
          const bootP = eng.recoverOnBoot(eng.ioStopCtrl.signal);
          void bootP.catch(() => undefined);
          await awaitWithAbort(bootP, liveTestCtrl.signal);
        }
        if (liveTestCtrl.signal.aborted || eng.controlEpoch !== expectedEpoch) {
          throw new ContractError(409, 'session_changed', '试单准备期间已被急停或状态变更抢占中止（L202）');
        }
        if (!eng.bootRecovered) {
          throw new ContractError(409, 'recovery_incomplete', `冷启动恢复尚未完成：${eng.bootRecoveryError ?? '未知原因'}`);
        }
        if (!eng.wallet) {
          throw new ContractError(409, 'wallet_missing', '请先绑定通用循环贷金库（MorphoLoopVault）');
        }
        const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
        if (!liveWallet) {
          throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已移除（L207）');
        }
        const vaultAddr = flashLoopVaultAddress(liveWallet);
        if (lower(input.confirmWallet.trim()) !== vaultAddr) {
          throw new ContractError(409, 'wallet_mismatch', '二次确认的循环贷金库地址与当前服务端地址不一致');
        }
        const marketMismatch = eng.checkLiveMarketConfigMismatch();
        if (marketMismatch) {
          throw new ContractError(409, 'market_mismatch', marketMismatch);
        }
        const foreign = eng.findForeignLiveState(vaultAddr);
        if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
          throw new ContractError(
            409,
            'foreign_live_state',
            `检测到旧金库存在未结清实盘状态（持仓 ${foreign.foreignPosCount} / 在途交易 ${foreign.foreignTxCount} / 未结对冲 ${foreign.foreignHedgeCount}），请先处理旧金库账本`,
          );
        }

        if (useHedge) {
          if (!eng.hedger.configured() || !eng.binanceBinding) {
            throw new ContractError(409, 'binance_missing', '已启用 Binance 对冲但未配置 Binance 执行账户');
          }
          const confirmedAcc = typeof input.confirmBinanceAccount === 'string' ? input.confirmBinanceAccount.trim() : '';
          if (!confirmedAcc || confirmedAcc !== eng.binanceBinding.accountId) {
            throw new ContractError(409, 'binance_mismatch', '启用 Binance 对冲执行主网实盘试单时，必须二次确认当前 Binance 执行账户编号');
          }
          try {
            await eng.hedger.readRules(liveTestCtrl.signal, true);
            await eng.hedger.readBook(liveTestCtrl.signal, STRC_MAX_STALE_MS);
          } catch (error) {
            if (liveTestCtrl.signal.aborted || eng.controlEpoch !== expectedEpoch) {
              throw new ContractError(409, 'session_changed', '试单预检期间已被急停或状态变更抢占中止（L202）');
            }
            throw new ContractError(502, 'binance_unavailable', `Binance STRCUSDT 预检失败：${sanitizeFlashLoopError(error)}`);
          }
          await eng.refreshL205Status(liveTestCtrl.signal, true);
          if (liveTestCtrl.signal.aborted || eng.controlEpoch !== expectedEpoch) {
            throw new ContractError(409, 'session_changed', '试单 L205 核验期间已被急停或状态变更抢占中止（L202）');
          }
          if (eng.l205BlockedReason) {
            throw new ContractError(409, 'l205_blocked', eng.l205BlockedReason);
          }
        }

        const refreshed = await eng.refreshWalletOnchainState(liveTestCtrl.signal, true);
        if (liveTestCtrl.signal.aborted || eng.controlEpoch !== expectedEpoch) {
          throw new ContractError(409, 'session_changed', '试单链上核对期间已被急停或状态变更抢占中止（L202）');
        }
        if (!refreshed || eng.onchainError || !eng.onchainStatus || eng.onchainStatus.error) {
          throw new ContractError(502, 'rpc_unavailable', `无法核对循环贷金库最新链上状态：${eng.onchainError ?? eng.onchainStatus?.error ?? '节点不可用'}`);
        }

        const snap = eng.getMonitorSnapshot();
        const marketMeta = eng.activeMarketMeta('live');
        const strc = marketMeta.requiresStrcHedge
          ? await eng.sampleStrcPrice(snap, liveTestCtrl.signal, 'live')
          : { price: null, fresh: true, fromBinanceConnector: false };
        if (liveTestCtrl.signal.aborted || eng.controlEpoch !== expectedEpoch) {
          throw new ContractError(409, 'session_changed', '试单采样期间已被急停或状态变更抢占中止（L202）');
        }
        const ctx = eng.deriveMarketContext(snap, strc.price, 'live', strc.fromBinanceConnector);
        const gate = eng.checkOpenSafetyGates(snap, strc.fresh, ctx, eng.now(), {
          checkOpportunity: false,
          forMode: 'live',
          routerPreferenceOverride: routerPreference,
          binanceAccountConfirmed: useHedge,
        });
        if (!gate.ok) {
          if (gate.halt) eng.scheduleHalt(gate.message, gate.haltKind ?? 'security', 'live');
          throw new ContractError(409, gate.code, gate.message);
        }

        const recheckL205BeforeSign = (): void => {
          if (!useHedge) return;
          if (eng.l205BlockedReason) {
            throw new ContractError(409, 'l205_blocked', eng.l205BlockedReason);
          }
          if (eng.l205Coordinator && l205AccKey) {
            const degraded = eng.l205Coordinator.degradedReason('flash_loop', l205AccKey);
            if (degraded) throw new ContractError(409, 'l205_blocked', degraded);
            const ext = eng.l205Coordinator.checkExternalConflict(l205Extra, l205AccKey);
            if (ext) throw new ContractError(409, 'l205_blocked', ext);
          } else if (eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
            throw new ContractError(409, 'l205_blocked', `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被兄弟模块占用`);
          }
        };

        const blockNum = eng.lastBlockNumber ?? eng.onchainStatus?.blockNumber ?? snap.blockNumber ?? 0;
        const res = await eng.executeOpenLoop({
          blockNumber: blockNum,
          snap,
          ctx,
          routerPreference,
          equityUsdc,
          expectedEpoch,
          expectedSessionId,
          signal: liveTestCtrl.signal,
          submitSignal: eng.ioStopCtrl.signal,
          manual: true,
          targetMode: 'live',
          minEquityRawOverride: minFlashLoopLiveTestEquityRaw(marketMeta.loanDecimals),
          minEquityLabelOverride: `${B.min} ${marketMeta.loanSymbol}`,
          standaloneLiveTest: true,
          recheckL205BeforeSign,
          markDispatched,
        });
        return { referenceId: res.tx.txHash, value: eng.stateView() };
      } finally {
        eng.inFlightLiveTestOpenCount = Math.max(0, eng.inFlightLiveTestOpenCount - 1);
        if (tempL205Token !== null && eng.l205Coordinator) {
          eng.l205Coordinator.releaseActivation('flash_loop', tempL205Token);
        }
      }
    });
  } finally {
    if (registered) {
      eng.liveTestOpenAbortCtrls.delete(liveTestCtrl);
      eng.ioStopCtrl.signal.removeEventListener('abort', onIoAbort);
    }
  }
}

export function manualDeLoop(eng: FlashLoopEngineHost, input: {
  requestId: string;
  confirmWallet: unknown;
  expectedSessionId?: unknown;
  positionId?: unknown;
  closeAll?: unknown;
  repayShares?: unknown;
  withdrawApy?: unknown;
  withdrawApyRaw?: unknown;
  closeRatioPct?: unknown;
  expectedCloseSnapshot?: unknown;
  routerPreference?: unknown;
  forceCloseShortOnly?: unknown;
}, subject: string): Promise<FlashLoopStateView> {
  return runIdempotent(eng, 'fl-deloop', input.requestId, subject, input, 'apyx-fl-deloop', async markDispatched => {
    if (input.expectedSessionId !== undefined && input.expectedSessionId !== null) {
      const sid = requireSessionIdToken(input.expectedSessionId);
      if (eng.sessionId && sid !== eng.sessionId) {
        throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新核对');
      }
    }
    if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
      throw new ContractError(400, 'invalid_confirm', '缺少 confirmWallet 确认地址');
    }
    if (input.forceCloseShortOnly !== undefined && typeof input.forceCloseShortOnly !== 'boolean') {
      throw new ContractError(400, 'invalid_field', 'forceCloseShortOnly 须为布尔值');
    }
    let ratioPreview: { closeRatioPct: number; snapshot: string } | undefined;
    if (input.closeRatioPct !== undefined || input.expectedCloseSnapshot !== undefined) {
      if (typeof input.closeRatioPct !== 'number' || !Number.isFinite(input.closeRatioPct) || input.closeRatioPct <= 0 || input.closeRatioPct >= 100
        || typeof input.expectedCloseSnapshot !== 'string' || !/^[0-9a-f]{64}$/.test(input.expectedCloseSnapshot)
        || input.withdrawApyRaw === undefined || input.repayShares === undefined
        || input.forceCloseShortOnly === true || input.closeAll === true) {
        throw new ContractError(400, 'invalid_close_preview', '比例平仓须携带预检比例、快照及精确撤押和还债份额');
      }
      ratioPreview = { closeRatioPct: input.closeRatioPct, snapshot: input.expectedCloseSnapshot };
    }
    const confirmNorm = lower(input.confirmWallet.trim());
    const posId = typeof input.positionId === 'string' && input.positionId.trim() ? input.positionId.trim() : null;
    const targetPos = posId ? eng.store.getPosition(posId) : null;
    if (posId && !targetPos) throw new ContractError(404, 'not_found', '持仓记录不存在');

    if (input.forceCloseShortOnly === true) {
      if (input.positionId !== undefined && input.positionId !== null && !posId) {
        throw new ContractError(400, 'invalid_position', 'positionId 须为非空字符串');
      }
      const requestKey = `manual_short_request:${JSON.stringify([subject, input.requestId])}`;
      const requestHash = hashPayload('fl-deloop', input);
      const saved = eng.store.getMeta(requestKey);
      const pin: { positionId: string; target: string; payloadHash: string } | null = saved ? JSON.parse(saved) : null;
      if (pin && pin.payloadHash !== requestHash) throw new ContractError(409, 'request_reused', '该 requestId 已用于其他平空参数');
      const selected = pin ? eng.store.getPosition(pin.positionId) : targetPos;
      if (pin && !selected) throw new ContractError(409, 'position_missing', '原请求绑定的持仓记录缺失');
      const vaultAddr = eng.vaultAddress();
      const confirmedMode = confirmNorm === 'observe' ? 'observe' : 'live';
      if (confirmedMode === 'live' && !eng.bootRecovered && (eng.bootRecoveryError || eng.bootRecoveryPromise)) {
        await eng.recoverOnBoot(eng.ioStopCtrl.signal);
        if (!eng.bootRecovered) {
          throw new ContractError(409, 'recovery_incomplete', `冷启动恢复尚未完成：${eng.bootRecoveryError ?? '未知原因'}`);
        }
      }
      if (confirmedMode === 'live' && (!vaultAddr || confirmNorm !== vaultAddr)) {
        throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
      }
      const targetMarketId = eng.activeMarketMeta(confirmedMode).marketIdLower;
      const matches = (p: FlashLoopPositionRecord): boolean => p.mode === confirmedMode && (
        p.mode === 'observe'
          ? eng.resolvePositionMarketIdLower(p) === targetMarketId
          : (!!vaultAddr && eng.positionBelongsToMarket(p, vaultAddr, targetMarketId))
      );
      if (selected && !matches(selected)) throw new ContractError(409, 'wallet_mismatch', '指定持仓与已确认的模式、金库或市场不一致');
      const candidates = selected ? [selected] : eng.store.listActivePositions(confirmedMode).filter(p => matches(p)
        && p.status !== 'hedging' && cmp(p.hedgeQty, p.unwoundHedgeQty) > 0
        && (p.mode === 'observe' || (p.binanceAccountKey && p.binanceAccountKey === eng.hedger.accountKey())));
      if (candidates.length > 1) throw new ContractError(409, 'position_required', '有多个循环贷持仓可平空单，请指定 positionId');
      const pos = candidates[0];
      if (!pos) throw new ContractError(404, 'not_found', '无活跃循环贷持仓可平空单');
      if (pos.status === 'closed') {
        if (pin) return { referenceId: pos.id, value: eng.stateView() };
        throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
      }
      const target = pin?.target ?? pos.hedgeQty;
      const requestRecord = JSON.stringify({ positionId: pos.id, target, payloadHash: requestHash });
      // P1-6：严禁在对冲进行中或仍有未结清对冲单时提前仅平空单，防止残留对冲成交造成裸空
      if (pos.status === 'hedging') {
        throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行开空对冲，请待对冲落定或核查后再执行仅平空单');
      }
      const unsettled = eng.store.listUnsettledHedges().filter(h => h.positionId === pos.id);
      if (unsettled.some(h => h.role === 'hedge')) {
        throw new ContractError(409, 'unsettled_hedges', '该持仓仍有未结清的 STRC 开空委托，请先核清原单');
      }
      if (pos.mode === 'live') {
        const pendingDeloops = eng.store.listPendingExecTxs('live').filter(tx => tx.kind === 'deloop');
        if (pendingDeloops.some(tx => eng.deloopTxTargetsPosition(tx, pos.id))) {
          throw new ContractError(409, 'deloop_tx_pending', '该持仓存在在途链上平仓交易尚未结清，禁止提前仅平空单防并发双平');
        }
        if (isZero(pos.hedgeQty) && isZero(pos.unwoundHedgeQty) && unsettled.length === 0) {
          eng.tryFinalizePosition(pos.id, true);
          return { referenceId: pos.id, value: eng.stateView() };
        }
        if (cmp(pos.hedgeQty, pos.unwoundHedgeQty) > 0 || unsettled.length > 0) {
          if (!eng.hedger.configured()) throw new ContractError(409, 'binance_missing', '未配置 Binance 执行账户，无法平清 STRC 空单');
          const issue = eng.hedger.accountIssue(pos);
          if (issue) throw new ContractError(409, 'binance_account_mismatch', issue);
        }
        eng.store.tx(() => {
          eng.store.setMeta(requestKey, requestRecord);
          eng.store.setMeta(`manual_short_close:${pos.id}`, target);
          if (pos.status !== 'attention' && (BigInt(pos.borrowSharesRaw) > 0n || BigInt(pos.collateralApyRaw) > BigInt(pos.closedCollateralApyRaw))) {
            eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: manualShortCloseReason(pos), updatedAt: eng.now() });
          } else if (pos.status === 'hedged') {
            eng.store.updatePosition({ ...pos, status: 'unwinding', updatedAt: eng.now() });
          }
        });
      } else eng.store.setMeta(requestKey, requestRecord);
      markDispatched();
      const outcome = await eng.hedger.unwindTo(pos.id, target, eng.configState.config, eng.ioStopCtrl.signal, eng.getMonitorSnapshot().strc.markPrice, true, true);
      const after = eng.store.getPosition(pos.id);
      if (outcome.ok && after?.status === 'attention' && after.attentionReason?.startsWith('已请求仅平空单，')) {
        eng.store.updatePosition({ ...after, attentionReason: manualShortCloseReason(after), updatedAt: eng.now() });
      }
      eng.tryFinalizePosition(pos.id, true);
      return { referenceId: pos.id, value: eng.stateView() };
    }

    let routerPreference: FlashLoopRouterPreference = 'auto';
    if (input.routerPreference !== undefined) {
      if (
        input.routerPreference !== 'auto'
        && input.routerPreference !== 'paraswap'
        && input.routerPreference !== 'pendle'
        && input.routerPreference !== 'curve_ng'
        && input.routerPreference !== 'adapter'
      ) {
        throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter（仅执行白名单路由器）');
      }
      routerPreference = input.routerPreference;
    }
    const closeAll = input.closeAll === true;
    let repaySharesOverride: bigint | undefined;
    let withdrawApyOverride: bigint | undefined;
    if (input.repayShares !== undefined || input.withdrawApy !== undefined || input.withdrawApyRaw !== undefined) {
      if (closeAll) {
        throw new ContractError(400, 'invalid_amount', 'closeAll 与自定义撤押/还债份额为互斥字段');
      }
      if (input.withdrawApy !== undefined && input.withdrawApyRaw !== undefined) {
        throw new ContractError(400, 'invalid_amount', 'withdrawApy 与 withdrawApyRaw 为互斥字段，不能同时传入（L208）');
      }
      repaySharesOverride = parseOptionalRawUint(input.repayShares, 'repayShares', true);
      withdrawApyOverride = input.withdrawApyRaw !== undefined
        ? parseOptionalRawUint(input.withdrawApyRaw, 'withdrawApyRaw', false)
        : parseOptionalApyHumanAmount(input.withdrawApy);
      if (repaySharesOverride === undefined || withdrawApyOverride === undefined) {
        throw new ContractError(400, 'invalid_amount', '自定义平仓须同时传入有效 repayShares 与 withdrawApy / withdrawApyRaw');
      }
    }

    // L091：先强制刷新链上仓位，再用最新现场计算 hasLiveToClose 与 confirmWallet 授权模式
    const freshOnchainOk = eng.wallet
      ? await eng.refreshWalletOnchainState(eng.ioStopCtrl.signal, true)
      : true;
    const vaultAddr = eng.vaultAddress();
    const confirmedLiveWallet = Boolean(vaultAddr && confirmNorm === vaultAddr);
    if (!targetPos && eng.wallet && (!freshOnchainOk || !eng.onchainStatus?.positionState) && !confirmedLiveWallet) {
      throw new ContractError(409, 'onchain_state_unknown', '尚未读到最新循环贷金库链上仓位，无法确认当前无链上抵押，拒绝以观察模式放行');
    }

    const liveMarketIdLower = eng.activeMarketMeta('live').marketIdLower;
    const hasLiveToClose = eng.store.listActivePositions('live').some(p => (
      vaultAddr ? eng.positionBelongsToMarket(p, vaultAddr, liveMarketIdLower) : true
    )) || Boolean(eng.wallet && eng.onchainStatus?.positionState && eng.onchainStatus.positionState.collateral > 0n);
    const isLiveOp = targetPos ? targetPos.mode === 'live' : (eng.mode === 'live' || hasLiveToClose || confirmedLiveWallet);
    if (isLiveOp) {
      let liveOnchainOk = freshOnchainOk;
      if (!eng.bootRecovered) {
        await eng.recoverOnBoot(eng.ioStopCtrl.signal);
        if (!eng.bootRecovered) {
          throw new ContractError(409, 'recovery_incomplete', `冷启动恢复尚未完成：${eng.bootRecoveryError ?? '未知原因'}`);
        }
        if (eng.wallet && !liveOnchainOk) {
          liveOnchainOk = await eng.refreshWalletOnchainState(eng.ioStopCtrl.signal, true);
        }
      }
      if (!vaultAddr) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库');
      if (!confirmedLiveWallet) {
        throw new ContractError(409, 'wallet_mismatch', '检测到实盘仓位或链上抵押，拒绝以观察模式执行平仓，请刷新页面按实盘二次确认');
      }
      if (!liveOnchainOk || eng.onchainError || !eng.onchainStatus || eng.onchainStatus.error || !eng.onchainStatus.positionState || !eng.onchainStatus.vaultState) {
        throw new ContractError(
          502,
          'rpc_unavailable',
          `无法核对循环贷金库最新链上状态：${eng.onchainError ?? eng.onchainStatus?.error ?? '节点不可用'}`,
        );
      }
    } else if (vaultAddr && !confirmedLiveWallet && confirmNorm !== 'observe') {
      throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
    }

    const allowedMode: FlashLoopMode = confirmedLiveWallet ? 'live' : 'observe';
    const blockNum = eng.lastBlockNumber ?? eng.onchainStatus?.blockNumber ?? eng.getMonitorSnapshot().blockNumber ?? 0;
    const tx = await eng.executeDeLoopInternal({
      blockNumber: blockNum,
      positionId: posId,
      closeAll,
      repaySharesOverride,
      withdrawApyOverride,
      ratioPreview,
      routerPreference,
      signal: eng.ioStopCtrl.signal,
      reason: '人工触发单块 executeDeLoop 平仓',
      throwOnError: true,
      manual: true,
      allowedMode,
      markDispatched,
    });
    return { referenceId: tx?.txHash ?? (posId ?? 'deloop'), value: eng.stateView() };
  });
}

export function dismissPosition(eng: FlashLoopEngineHost, input: { requestId: string; positionId: string; note?: unknown }, subject: string): Promise<FlashLoopStateView> {
  return runIdempotent(eng, 'fl-dismiss', input.requestId, subject, input, 'apyx-fl-position', async () => {
    if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 200)) {
      throw new ContractError(400, 'invalid_note', '备注须为不超过 200 字的字符串');
    }
    // P1-3：禁止在对冲执行器仍有在途网络请求时归档，防并发回写冲突
    if (eng.hedger.activeInFlightCount() > 0) {
      throw new ContractError(409, 'hedge_inflight', 'Binance STRC 对冲执行器仍有在途委托请求，请待当前委托落地后再核实归档');
    }
    const at = eng.now();
    const note = typeof input.note === 'string' && input.note.trim() ? sanitizeFlashLoopError(input.note, 120) : null;
    const before = eng.store.getPosition(input.positionId);
    const archive = (snapshot: AccountSnapshot | null) => eng.store.tx(() => {
      const pos = eng.store.getPosition(input.positionId);
      if (!pos) throw new ContractError(404, 'not_found', '循环贷持仓记录不存在');
      if (pos.status !== 'attention') throw new ContractError(409, 'not_attention', '仅处于「待人工核对」状态的持仓可执行核实归档');
      if (pos.mode === 'live') {
        if (eng.store.listUnsettledHedges().some(h => h.positionId === pos.id)) {
          throw new ContractError(409, 'unsettled_hedges', '该持仓仍有未确认终态的 STRC 委托，请先核清原单再归档');
        }
        const net = sub(pos.hedgeQty, pos.unwoundHedgeQty);
        if (BigInt(pos.borrowSharesRaw) > 0n || BigInt(pos.closedCollateralApyRaw) < BigInt(pos.collateralApyRaw)) {
          throw new ContractError(409, 'hedge_remaining', '该仓仍有链上抵押或借款份额，请先处理链上仓位再归档');
        }
        if (!isZero(net)) {
          if (!snapshot || !note || !eng.wallet || !eng.positionBelongsToMarket(pos, eng.vaultAddress()!, eng.activeMarketMeta('live').marketIdLower)
            || cmp(net, '0') < 0 || pos.hedgeQty !== before?.hedgeQty || pos.unwoundHedgeQty !== before.unwoundHedgeQty
            || pos.binanceAccountKey !== before.binanceAccountKey || eng.hedger.accountIssue(pos)) {
            throw new ContractError(409, 'hedge_remaining', `账面净空 ${net} STRC，须填写核对备注并核实原账户已全平`);
          }
          const pending = [...eng.store.listPendingExecTxs('live', pos.vaultAddress), ...eng.store.listTipConfirmedTxs('live', pos.vaultAddress)];
          if (eng.store.listUnsettledHedges().some(h => h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === pos.binanceAccountKey))
            || pending.some(tx => tx.positionId === pos.id || tx.txHash === pos.openTxHash || tx.txHash === pos.closeTxHash
              || tx.kind === 'deloop' && eng.deloopTxTargetsPosition(tx, pos.id) || tx.kind === 'operator_repay')
            || eng.store.getMeta(`reorg_ledger_hold:${pos.id}`) || eng.store.getMeta(`collateral_sale_hold:${pos.id}`)) {
            throw new ContractError(409, 'unsettled_hedges', '该仓还有尚未终局的交易或待核证据，保留原仓');
          }
          eng.store.setMeta(`external_short_archive:${pos.id}`, JSON.stringify({
            requestId: input.requestId, subject, note, accountKey: pos.binanceAccountKey, checkedAt: snapshot.receivedAt,
            opened: pos.hedgeQty, locallyUnwound: pos.unwoundHedgeQty, externalDifference: net,
            remoteLong: '0', remoteShort: '0', remoteOpenOrders: 0, priorRealizedPnlUsdc: pos.realizedPnlUsdc,
          }));
        }
      }
      eng.store.updatePosition({
        ...pos,
        status: 'closed',
        closedAt: at,
        updatedAt: at,
        ...(pos.mode === 'live' ? { realizedPnlUsdc: !snapshot && eng.hasCompleteHedgeFills(pos) ? eng.settledPnl(pos, eng.provedSaleCash(pos)) : null } : {}),
        attentionReason: snapshot ? `人工核实归档：原账户 STRC 已全平；账面差额 ${sub(pos.hedgeQty, pos.unwoundHedgeQty)}，外部成交价待核。${note}`
          : note ? `人工核实归档：${note}` : '人工核实归档',
      });
      eng.store.setMeta(`late_open_sale:${pos.id}`, null);
      for (const h of pos.mode === 'observe' ? eng.store.listHedgesByPosition(pos.id) : []) {
        if (h.status === 'inflight' || h.status === 'unknown') {
          eng.store.updateHedge({
            ...h,
            status: 'canceled',
            ackAt: h.ackAt ?? at,
            error: h.error ? `${h.error}（随持仓人工核实归档）` : '随持仓人工核实归档',
          });
        }
      }
      return pos.id;
    });
    const needsAccountProof = before?.mode === 'live' && before.status === 'attention' && note && cmp(before.hedgeQty, before.unwoundHedgeQty) > 0
      && BigInt(before.borrowSharesRaw) === 0n && BigInt(before.closedCollateralApyRaw) >= BigInt(before.collateralApyRaw);
    const dismissedId = needsAccountProof ? await eng.hedger.withFlatAccountForArchive(before, eng.ioStopCtrl.signal, archive) : archive(null);
    return { referenceId: dismissedId, value: eng.stateView() };
  });
}

function isFreshCommandRequest(eng: FlashLoopEngineHost, requestId: unknown, subject: string): boolean {
  if (typeof requestId !== 'string' || !requestId.trim()) return false;
  const flightKey = `${subject}\0${requestId}`;
  return !eng.inFlightCommands.has(flightKey) && !eng.store.getCommand(requestId, subject);
}

function preemptAutoResumeForEmergency(eng: FlashLoopEngineHost, reason: string): { preempted: boolean; finalize: (dispatched?: boolean) => void } {
  if (eng.pendingAutoResume === null || eng.status !== 'stopped') {
    return { preempted: false, finalize: () => undefined };
  }
  const preempted = eng.pendingAutoResume;
  preempted.canceled = true;
  eng.controlEpoch++;
  eng.autoResumeAttemptCtrl?.abort();
  return {
    preempted: true,
    finalize: (dispatched = false) => {
      if (dispatched) return;
      if (eng.pendingAutoResume === preempted || eng.pendingAutoResume === null) {
        eng.blockAutoResume(preempted.intent, reason, preempted.attempts);
      }
    },
  };
}

export function vaultEmergencyPause(eng: FlashLoopEngineHost, input: { requestId: string; confirmWallet: unknown }, subject: string): Promise<FlashLoopStateView> {
  const validPrecheck = Boolean(
    eng.wallet
    && typeof input.confirmWallet === 'string'
    && lower(input.confirmWallet.trim()) === flashLoopVaultAddress(eng.wallet),
  );
  const canPreempt = isFreshCommandRequest(eng, input.requestId, subject) && validPrecheck;
  if (canPreempt) {
    // P0-1：急停入队 lifecycleQueue 前同步抢占所有在途/排队开仓（liveTestOpen/manualTrigger/auto-open），防抢先广播占 Nonce 导致 409 tx_pending
    eng.preemptInFlightLiveTestOpens();
    eng.controlEpoch++;
  }
  const preempt = canPreempt
    ? preemptAutoResumeForEmergency(eng, '人工触发循环贷金库链上急停已中止自动恢复，本次链上提交未能落定，请核对后手动处理')
    : { preempted: false, finalize: () => undefined };
  let pauseDispatched = false;
  try {
    return runIdempotent(eng, 'fl-emergency-pause', input.requestId, subject, input, 'apyx-fl-tx', async markDispatched => {
      if (!eng.wallet) throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
      const pauseWalletEpoch = eng.walletEpoch;
      const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
      if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包已吊销（L207）');
      const vaultAddr = flashLoopVaultAddress(liveWallet);
      const opAddr = flashLoopOperatorAddress(liveWallet);
      if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前循环贷金库地址不一致');
      }

      // P1-5：先立即升 controlEpoch 落盘安全级熔断并停监听（确保即使 RPC 宕机或队列堵塞本地也零延迟停手）
      await eng.triggerHalt('人工触发循环贷金库链上 emergencyPause()（链上暂停交易待确认）', 'security', 'live');
      if (!preempt.preempted) {
        eng.autoResumeView = idleAutoResumeView();
      }

      // P1-5 / P1-D9：纳入 txExecQueue 串行执行，使用 reduceRiskBlockingTxs 使已过截止块的过期单不阻塞急停
      return eng.enqueueTxWork(async () => {
        if (reduceRiskBlockingTxs(eng, 'live', vaultAddr, opAddr).length > 0) {
          throw new ContractError(
            409,
            'tx_pending',
            '本地循环贷引擎已立即熔断停机，但当前存在未结清的在途链上交易占用 Operator Nonce；为避免 Nonce 碰撞，请使用冷钱包直接调用金库 pause()',
          );
        }

        const rpc = eng.createExecutionRpc(liveWallet, eng.ioStopCtrl.signal);
        const cfg = eng.configState.config;
        const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));

        const plan = await planFlashLoopOperatorTx(
          rpc,
          vaultAddr,
          opAddr,
          flashLoopExpectedCodeHash(liveWallet),
          { kind: 'emergency_pause' },
          {
            maxGasGwei: cfg.maxGasGwei,
            urgentGas: true,
            priorityFeeGwei: cfg.priorityFeeGwei,
            // P0-5：紧急暂停恒透传 options.dynamicFee 走实时 eth_maxPriorityFeePerGas
            dynamicFee: {
              urgency: 'emergency',
              dynamicEnabled: true,
              staticPriorityFeeWei: staticTipWei,
              ethPriceUsd: eng.resolveEthPriceUsd(),
            },
          },
        );
        if (eng.closed || eng.draining || eng.ioStopCtrl.signal.aborted) {
          throw new ContractError(409, 'engine_stopped', '服务正在停机，取消 emergencyPause 签名');
        }
        if (!eng.wallet || eng.walletEpoch !== pauseWalletEpoch || !eng.ensureWalletOnDisk(eng.wallet)) {
          throw new ContractError(409, 'wallet_revoked', 'emergencyPause 规划期间磁盘热钱包已吊销或更换（L207）');
        }
        const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
        const nowMs = eng.now();
        const pauseTargetBlock = plan.blockNumber + 1;
        const pauseBundleSpan = cfg.submitMode === 'bundle' ? 5 : 1;
        const pauseCtx: EmergencyPauseTxContext = {
          kind: 'emergency_pause',
          ...(cfg.submitMode === 'bundle' ? { bundleEndBlock: pauseTargetBlock + pauseBundleSpan - 1 } : {}),
          maxFeePerGasWei: plan.maxFeePerGas,
          maxPriorityFeePerGasWei: plan.maxPriorityFeePerGas,
        };
        let txRec: FlashLoopTxRecord = {
          id: randomUUID(),
          kind: 'emergency_pause',
          mode: 'live',
          positionId: null,
          status: 'inflight',
          finalityState: 'pending',
          finalizedBlockHash: null,
          replacementTxHash: null,
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlock: pauseTargetBlock,
          blockNumber: null,
          blockHash: null,
          submitMode: cfg.submitMode,
          routerMode: null,
          builderSummaryJson: null,
          gasUsed: null,
          effectiveGasPriceWei: null,
          feeEth: null,
          equityUsdc: null,
          debtDeltaUsdc: null,
          apyDelta: null,
          walletAddress: vaultAddr,
          operatorAddress: opAddr,
          deadlineBlock: null,
          contextJson: pauseCtx ? JSON.stringify(pauseCtx) : null,
          error: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        eng.store.tx(() => {
          eng.store.insertTx(txRec);
        });
        pauseDispatched = true;
        eng.autoResumeView = idleAutoResumeView();
        markDispatched();

        // P1-5 / P1 #1：走多块（blockSpan=5）高优可靠通道；仅当全部私有通道确定性拒绝（非 unknown）时兜底主 RPC 直发（急停无 MEV 风险）
        let submitRes = await submitFlashLoopTransaction({
          rawTx: signed.raw,
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlockNumber: pauseTargetBlock,
          submitMode: cfg.submitMode,
          builderEndpoints: cfg.builderEndpoints,
          identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
          fallbackRpc: cfg.submitMode === 'public_rpc' ? rpc : undefined,
          blockSpan: pauseBundleSpan,
          fetchImpl: eng.fetchImpl,
          signal: eng.ioStopCtrl.signal,
          now: eng.now,
        });
        if (
          cfg.submitMode !== 'public_rpc'
          && submitRes.outcome === 'rejected'
          && submitRes.allDeterministicRejected
          && !submitRes.hasUnknownOutcome
        ) {
          // P1-5：兜底发往公开内存池前先同步将 SQLite submitMode 改写为 'public_rpc'，防止后续被 bundle 超时逻辑误判 dropped
          const switchedAt = eng.now();
          eng.store.tx(() => {
            const cur = eng.store.getTx(txRec.id);
            if (cur && (cur.status === 'inflight' || cur.status === 'prepared')) {
              const updated: FlashLoopTxRecord = { ...cur, submitMode: 'public_rpc', updatedAt: switchedAt };
              eng.store.updateTx(updated);
              txRec = updated;
            }
          });
          const pubRes = await submitFlashLoopTransaction({
            rawTx: signed.raw,
            txHash: signed.hash,
            nonce: signed.nonce,
            targetBlockNumber: pauseTargetBlock,
            submitMode: 'public_rpc',
            fallbackRpc: rpc,
            fetchImpl: eng.fetchImpl,
            signal: eng.ioStopCtrl.signal,
            now: eng.now,
          });
          const mergedResults = [...submitRes.results, ...pubRes.results];
          const acceptedCount = mergedResults.filter(r => r.disposition === 'accepted').length;
          const hasUnknownOutcome = submitRes.hasUnknownOutcome || pubRes.hasUnknownOutcome || mergedResults.some(r => r.disposition === 'unknown');
          const allDeterministicRejected = acceptedCount === 0
            && !hasUnknownOutcome
            && mergedResults.length > 0
            && mergedResults.every(r => r.disposition === 'rejected');
          submitRes = {
            ...pubRes,
            ok: acceptedCount > 0,
            outcome: acceptedCount > 0 ? 'accepted' : (allDeterministicRejected ? 'rejected' : 'unknown'),
            nonce: signed.nonce,
            acceptedCount,
            attemptedCount: mergedResults.length,
            notSent: submitRes.notSent && pubRes.notSent,
            hasUnknownOutcome,
            allDeterministicRejected,
            results: mergedResults,
          };
        }

        const outcome = eng.recordSubmitOutcome({
          txRec,
          submitRes,
          rejectedErrorFallback: '应急暂停交易被所有通道确定性拒绝',
          unknownErrorFallback: '应急暂停交易投递结果不确定，已保留在途状态等待链上核对',
          revertDeloopTargets: false,
        });
        if (outcome.rejected) {
          throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '应急暂停交易被通道拒绝');
        }
        await eng.triggerHalt(
          !submitRes.ok && !outcome.alreadySettled
            ? '人工触发循环贷金库链上 emergencyPause()（投递结果待链上核对）'
            : '人工触发循环贷金库链上 emergencyPause()',
          'security',
          'live',
        );
        eng.autoResumeView = idleAutoResumeView();
        return { referenceId: signed.hash, value: eng.stateView() };
      });
    }).finally(() => preempt.finalize(pauseDispatched));
  } catch (error) {
    preempt.finalize(pauseDispatched);
    throw error;
  }
}

/** P1-2：人工确认排查链上连续回滚熔断后，按当前已结算最高 Nonce 写入水位以解除熔断阻塞（不删除历史审计记录）。 */
export function resetConsecutiveReverts(eng: FlashLoopEngineHost, input: { requestId: string; confirmWallet: unknown }, subject: string): Promise<FlashLoopStateView> {
  return runIdempotent(eng, 'fl-reset-reverts', input.requestId, subject, input, 'apyx-fl-reset-reverts', async () => {
    if (eng.closed || eng.draining) {
      throw new ContractError(503, 'stopping', '服务正在停止');
    }
    if (!eng.wallet) {
      throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
    }
    const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
    if (!liveWallet) {
      throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已吊销（L207）');
    }
    const vaultAddr = flashLoopVaultAddress(liveWallet);
    const opAddr = flashLoopOperatorAddress(liveWallet);
    if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
      throw new ContractError(409, 'wallet_mismatch', '确认地址与当前循环贷金库地址不一致');
    }
    // P1-2（红线 #4）：安全级熔断（emergencyPause/深重组/代码指纹/暂停/供应暴涨等）严禁通过 reset-reverts 抹除
    const persistedHaltKind = eng.store.getMeta('halt_kind');
    if (eng.haltKind === 'security' || persistedHaltKind === 'security' || (eng.status === 'halted' && eng.haltKind !== 'ops')) {
      throw new ContractError(
        409,
        'security_halt_active',
        `当前处于安全级熔断停机状态（${eng.haltReason ?? eng.store.getMeta('halt_reason') ?? '安全保护'}），禁止通过重置连续回滚解除；请排查根因后通过受二次确认的启动流程恢复`,
      );
    }
    const maxSettledNonce = eng.store.getMaxSettledNonce(vaultAddr, opAddr);
    const clearIntent = eng.status !== 'running' && eng.status !== 'paused';
    eng.store.tx(() => {
      if (maxSettledNonce !== null) {
        eng.store.setRevertResetNonce(vaultAddr, opAddr, maxSettledNonce);
      }
      eng.store.setMeta('halt_reason', null);
      eng.store.setMeta('halt_kind', null);
      eng.store.setMeta('halt_mode', null);
      if (clearIntent) {
        eng.store.clearRuntimeIntent();
      }
    });
    if (clearIntent) {
      eng.pendingAutoResume = null;
      eng.autoResumeView = idleAutoResumeView();
      eng.confirmedBinanceAccountKey = null;
    }
    eng.simConsecutiveReverts = 0;
    eng.keeperLocalFailStreak = 0;
    eng.keeperLocalBackoffUntil = 0;
    eng.haltReason = null;
    eng.haltKind = null;
    eng.lastError = null;
    if (eng.status === 'halted') {
      eng.controlEpoch++;
      eng.status = 'stopped';
      eng.sessionId = null;
    }
    const refId = maxSettledNonce !== null ? `revert-reset-${maxSettledNonce}` : 'revert-reset-sim';
    eng.onAlert?.('apyx-progress', `【Apyx 循环贷连续回滚已人工重置】${maxSettledNonce !== null ? `已记录重置水位 Nonce <= ${maxSettledNonce}` : '已清零模拟回滚计数'}，熔断已解除，请核实链路后再手动启动实盘`);
    return { referenceId: refId, value: eng.stateView() };
  });
}

// ---- Background Maintenance Loop & Graceful Shutdown ----

export async function loop(eng: FlashLoopEngineHost, context: FlashLoopLoopContext): Promise<void> {
  if (!eng.bootRecovered && !eng.closed && !context.stopped()) {
    await eng.recoverOnBoot(eng.ioStopCtrl.signal).catch(() => undefined);
  }
  while (!context.stopped() && !eng.closed && !eng.loopStopCtrl.signal.aborted) {
    const task = eng.maintenanceTick(eng.ioStopCtrl.signal).catch(err => {
      eng.log(`后台巡检异常：${sanitizeFlashLoopError(err)}`);
    });
    eng.tickInFlight = task;
    await task;
    if (eng.tickInFlight === task) eng.tickInFlight = null;
    if (context.stopped() || eng.closed || eng.loopStopCtrl.signal.aborted) break;
    await context.pause(eng.isHighFreqNeeded() ? ACTIVE_TICK_MS : IDLE_TICK_MS);
  }
}

/** 执行单次巡检（供后台循环与确定性测试复用）。 */
export function maintenanceTick(eng: FlashLoopEngineHost, signal: AbortSignal = eng.ioStopCtrl.signal): Promise<void> {
  if (eng.closed || signal.aborted || eng.rotatingOperator) return Promise.resolve();
  eng.maintenanceInFlight++;
  return runMaintenanceTick(eng, signal).finally(() => { eng.maintenanceInFlight--; });
}

async function runMaintenanceTick(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  let retrySales = false;
  if (!eng.bootRecovered) {
    await eng.recoverOnBoot(signal);
  } else if (eng.hedger.configured() && eng.hedger.activeInFlightCount() === 0 && eng.now() >= eng.nextHedgeRecheckAt) {
    eng.nextHedgeRecheckAt = eng.now() + UNSETTLED_HEDGE_RECHECK_MS;
    eng.rememberSaleUnwinds();
    retrySales = true;
    if (eng.store.listUnsettledHedges().some(h => h.mode === 'live')) await eng.hedger.recoverUnsettledHedges(signal);
  }
  if (eng.wallet) {
    await eng.refreshWalletOnchainState(signal, false);
    await eng.reconcilePendingTxs(signal);
    if (retrySales) await eng.retrySaleUnwinds(signal);
    await eng.retryPendingHedgingPositions(signal);
    await eng.reconcileOnchainPositionConservation(signal);
    await eng.runHealthFactorKeeper(signal);
  }
  if (eng.hedgeActiveForCurrentConfig('live')) {
    await eng.refreshL205Status(signal, false);
  }
  if (eng.pendingAutoResume && !eng.draining && !eng.closed && !signal.aborted) {
    await eng.tryAutoResume(signal);
  }
  if (eng.store.listUnlocks().length > 0) {
    await eng.refreshTrackedUnlocks(signal);
  }
  eng.persistAliveHeartbeat();
  eng.lastTickAt = eng.now();
}

/** 单次巡检便捷别名（兼容离线预览脚本与外部驱动）。 */
export function tick(eng: FlashLoopEngineHost, signal?: AbortSignal): Promise<void> {
  return eng.maintenanceTick(signal);
}

export function shutdown(eng: FlashLoopEngineHost): void {
  eng.draining = true;
  eng.controlEpoch++;
  for (const ctrl of eng.liveTestOpenAbortCtrls) {
    ctrl.abort();
  }
  eng.stopBlockWatcher();
  eng.stopMevShareStream();
  if (!eng.loopStopCtrl.signal.aborted) {
    eng.loopStopCtrl.abort(new DOMException('Apyx 循环贷执行循环正在停止', 'AbortError'));
  }
}

export function drain(eng: FlashLoopEngineHost): Promise<void> {
  if (eng.drainPromise) return eng.drainPromise;
  eng.drainPromise = (async () => {
    if (eng.drained) return;
    eng.drained = true;
    // P2-3：优雅停机前落盘 last_drained_at，供重启时计算停机时长 TTL
    if (!eng.closed) {
      try {
        eng.store.setMeta('last_drained_at', String(eng.now()));
      } catch {
        // ignore
      }
    }
    eng.shutdown();
    try {
      await Promise.race([
        Promise.allSettled([
          eng.tickInFlight ?? Promise.resolve(),
          eng.blockEvalInFlight ?? Promise.resolve(),
          eng.bootRecoveryPromise ?? Promise.resolve(),
          eng.lifecycleQueue,
          eng.txExecQueue,
          eng.reconcileQueue,
          ...eng.pendingHalts,
          eng.hedger.waitIdle(DRAIN_WAIT_MS),
        ]),
        eng.sleep(DRAIN_WAIT_MS),
      ]);
    } finally {
      if (!eng.ioStopCtrl.signal.aborted) {
        eng.ioStopCtrl.abort(new DOMException('Apyx 循环贷执行服务已停机', 'AbortError'));
      }
      eng.close();
    }
  })();
  return eng.drainPromise;
}

export function close(eng: FlashLoopEngineHost): void {
  if (eng.closed) return;
  eng.closed = true;
  eng.cachedFailoverRpc = null;
  eng.shutdown();
  eng.releaseL205Activation();
  eng.l205Unregister?.();
  eng.l205Unregister = null;
  if (!eng.ioStopCtrl.signal.aborted) {
    eng.ioStopCtrl.abort(new DOMException('Apyx 循环贷执行服务已关闭', 'AbortError'));
  }
  eng.store.close();
}
