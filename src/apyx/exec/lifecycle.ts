// Apyx CoW/Kyber 生命周期控制、幂等指令、人工操作与主轮询循环子模块。
import { anySignal } from '../../any-signal.mjs';
import { ContractError } from '../../contracts.ts';
import { cmp, isZero, sub } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import { APYX_HEDGE_SYMBOL } from '../contracts.ts';
import { MANUAL_SHORT_CLOSE_REASON, cowRealizedPnlUsd } from '../exec-store.ts';
import { hedgeAccountKey, idleAutoResumeView, sanitizeExecError, validateApyxExecConfig } from '../exec-types.ts';
import type { ApyxCommandRecord } from '../exec-types.ts';
import { UNSETTLED_HEDGE_RECHECK_MS } from '../hedger.ts';
import { strcFrozenReason } from '../strc-order-evidence.ts';
import { isLiveKyberOrderInVault } from '../kyber-engine.ts';
import { verifiedKyberCancelKey } from '../kyber-finality.ts';
import type { ExecEngineHost } from './context.ts';
import { ACTIVE_TICK_MS, DRAIN_CANCEL_TIMEOUT_MS, DRAIN_WAIT_MS, IDLE_TICK_MS, RUNTIME_INTENT_HEARTBEAT_MS, VAULT_DRAIN_MIN_ETH_WEI, hashPayload, rejectionCodeOf, requireSessionIdToken, validSaneVaultRate } from './types.ts';
import type { ApyxExecLoopContext, ApyxExecStateView, PostFillWalletGuard } from './types.ts';

export function l205ExternalChecks(eng: ExecEngineHost) {
  return {
    readLocalL205: eng.readLocalL205,
    peerBusySymbols: eng.peerBusySymbols,
  };
}

export function releaseL205ActiveClaim(eng: ExecEngineHost): void {
  if (eng.l205Coordinator && eng.l205ActiveToken) {
    eng.l205Coordinator.releaseActivation('cow', eng.l205ActiveToken);
    eng.l205ActiveToken = null;
  }
}

export function isQuoteContextValid(eng: ExecEngineHost, tickEpoch: number, tickSessionId: string | null): boolean {
  return !eng.closed
    && !eng.draining
    && !eng.loopStopCtrl.signal.aborted
    && !eng.ioStopCtrl.signal.aborted
    && eng.status === 'running'
    && eng.sessionId !== null
    && eng.sessionId === tickSessionId
    && eng.controlEpoch === tickEpoch;
}

export function isHighFreqNeeded(eng: ExecEngineHost): boolean {
  if (eng.status === 'running') return true;
  if (eng.pendingAutoResume !== null) return true;
  if (eng.store.listTrackingCowOrders().length > 0) return true;
  if (eng.store.listActiveKyberOrders().length > 0) return true;
  if (eng.store.listProvisionalKyberFillEvents().length > 0) return true;
  if (eng.store.listActivePositions().length > 0) return true;
  if (eng.store.listPendingApproveTxs().length > 0) return true;
  if (eng.store.listPendingVaultTxs().length > 0) return true;
  return false;
}

/** 供 oilSwitchBlockers 使用：有实盘运行、未结持仓、未结 CoW 单、未结 STRC 对冲或未结授权时阻止关闭 oil。 */
export function busy(eng: ExecEngineHost): string[] {
  const reasons: string[] = [];
  if (eng.mode === 'live' && (eng.status === 'running' || eng.status === 'paused')) {
    reasons.push('Apyx CoW 执行处于实盘运行/暂停态，请先在 Apyx 页面停止实盘');
  } else if (eng.pendingAutoResume?.intent.mode === 'live') {
    reasons.push('Apyx CoW 执行正在等待重启自动恢复实盘，请等待恢复完成或取消自动恢复');
  }
  const livePositions = eng.store.listActivePositions('live');
  if (livePositions.length > 0) {
    reasons.push(`Apyx 仍有 ${livePositions.length} 笔未平仓实盘持仓（含 STRCUSDT 对冲仓）`);
  }
  const liveOrders = eng.store.listTrackingCowOrders('live');
  if (liveOrders.length > 0) {
    reasons.push(`Apyx 仍有 ${liveOrders.length} 笔未结清实盘 CoW 挂单`);
  }
  const liveKyberOrders = eng.store.listActiveKyberOrders('live');
  if (liveKyberOrders.length > 0) {
    reasons.push(`Apyx 仍有 ${liveKyberOrders.length} 笔未结清实盘 KyberSwap 挂单`);
  }
  // P1-D25（L205）：补齐待核异常 Kyber 挂单、未达 finalized 终局 Kyber 成交事件及非零碎单缓冲，防跨模块误判空闲
  if (eng.store.hasAttentionKyberOrder('live')) {
    reasons.push('Apyx 仍有待人工核对的异常实盘 KyberSwap 挂单');
  }
  const provisionalKyberFills = eng.store.listProvisionalKyberFillEvents();
  if (provisionalKyberFills.length > 0) {
    reasons.push(`Apyx 仍有 ${provisionalKyberFills.length} 笔等待主网 finalized 终局核验的 KyberSwap 成交事件`);
  }
  const nonZeroKyberDust = eng.store.listKyberDust().filter(
    d => BigInt(d.accumulatedUsdcRaw) > 0n || BigInt(d.accumulatedQtyRaw) > 0n,
  );
  if (nonZeroKyberDust.length > 0) {
    reasons.push(`Apyx 仍有 ${nonZeroKyberDust.length} 个未归并的实盘 KyberSwap 碎单缓冲余额`);
  }
  const unsettledHedges = eng.store.listUnsettledHedges().filter(h => h.mode === 'live');
  if (unsettledHedges.length > 0) {
    reasons.push(`Apyx 仍有 ${unsettledHedges.length} 笔未结清实盘 STRC 对冲单`);
  }
  return reasons;
}

/** 供 native-spread 与平台级 L205 双向隔离使用。 */
export function busySymbols(eng: ExecEngineHost): ReadonlySet<string> {
  if (eng.busy().length > 0) return new Set([APYX_HEDGE_SYMBOL]);
  return new Set();
}

export function command(eng: ExecEngineHost, requestId: string, subject: string): ApyxCommandRecord | null {
  return eng.store.getCommand(requestId, subject);
}

export function enqueueLifecycle<T>(eng: ExecEngineHost, fn: () => Promise<T>): Promise<T> {
  const next = eng.lifecycleQueue.then(fn, fn);
  eng.lifecycleQueue = next.catch(() => undefined);
  return next;
}

export function enqueueVaultTxWork<T>(eng: ExecEngineHost, fn: () => Promise<T>): Promise<T> {
  const next = eng.vaultTxQueue.then(fn, fn);
  eng.vaultTxQueue = next.catch(() => undefined);
  return next;
}

export async function runIdempotent<T>(eng: ExecEngineHost,
  operation: string,
  requestId: string,
  subject: string,
  payload: unknown,
  referenceKind: string,
  execute: (markDispatched: () => void) => Promise<{ referenceId: string; value: T }>,
): Promise<T> {
  const payloadHash = hashPayload(operation, payload);
  const existingAny = eng.store.getCommandAnySubject(requestId);
  if (existingAny) {
    if (existingAny.subject !== subject || existingAny.operation !== operation || existingAny.payloadHash !== payloadHash) {
      throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
    }
    if (existingAny.state === 'rejected') {
      const errBody = (() => { try { return JSON.parse(existingAny.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
      throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
    }
    return JSON.parse(existingAny.responseJson) as T;
  }

  const running = eng.inFlightCommands.get(requestId);
  if (running) {
    if (running.subject !== subject || running.operation !== operation || running.payloadHash !== payloadHash) {
      throw new ContractError(409, 'request_reused', '该 requestId 正在用于不同操作或不同参数');
    }
    return running.promise as Promise<T>;
  }

  const task = eng.enqueueLifecycle(async () => {
    const recheck = eng.store.getCommandAnySubject(requestId);
    if (recheck) {
      if (recheck.subject !== subject || recheck.operation !== operation || recheck.payloadHash !== payloadHash) {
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
      // L204：仅在任何外部委托/链上广播开始前被明确拒收时才落盘 rejected；一旦已发往场所，绝不落盘 rejected
      const isPreflightDefinitive = !dispatched
        && error instanceof ContractError
        && ((error.status >= 400 && error.status < 500) || error.status === 502 || error.status === 503);
      if (isPreflightDefinitive && !eng.closed) {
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
    eng.inFlightCommands.delete(requestId);
  });

  eng.inFlightCommands.set(requestId, { subject, operation, payloadHash, promise: task });
  return task;
}

// ---- 写入控制接口 ----

export function saveConfig(eng: ExecEngineHost, input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent(
    'config',
    input.requestId,
    subject,
    { expectedRevision: input.expectedRevision, config: input.config },
    'apyx-config',
    async () => {
      if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
      }
      const validated = validateApyxExecConfig(input.config);
      try {
        eng.configState = eng.store.saveConfig(validated, input.expectedRevision, eng.now());
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('revision_mismatch:')) {
          throw new ContractError(409, 'config_changed', '参数已被其他页面修改，请先载入最新参数后再保存');
        }
        throw error;
      }
      if (eng.status === 'running' || eng.status === 'paused') {
        eng.persistRuntimeIntent(eng.status);
      } else if (eng.pendingAutoResume !== null) {
        eng.blockAutoResume(
          eng.pendingAutoResume.intent,
          '等待重启自动恢复期间策略参数已修改，请核对最新参数后手动启动',
          eng.pendingAutoResume.attempts,
        );
      }
      return { referenceId: `rev-${eng.configState.revision}`, value: eng.stateView() };
    },
  );
}

export function start(eng: ExecEngineHost, input: {
  requestId: string;
  mode: unknown;
  expectedRevision: unknown;
  confirmWallet?: string | null;
  confirmBinanceAccount?: string | null;
}, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('start', input.requestId, subject, input, 'apyx-session', async () => {
    if (eng.closed || eng.draining || eng.loopStopCtrl.signal.aborted) {
      throw new ContractError(503, 'stopping', '服务正在停止，禁止启动');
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
    if ((eng.status === 'running' || eng.status === 'paused') && eng.mode !== input.mode) {
      throw new ContractError(409, 'mode_conflict', '请先停止当前运行或暂停会话再切换观察/实盘模式');
    }

    let liveClaimToken: symbol | null = null;
    let liveClaimAccountKey: string | null = null;
    let liveClaimCommitted = false;
    try {
      if (input.mode === 'live') {
        if (!eng.bootRecovered) {
          await eng.recoverOnBoot(eng.ioStopCtrl.signal);
        }
        if (!eng.bootRecovered) {
          throw new ContractError(409, 'recovery_incomplete', `冷启动核对尚未完成，禁止启动实盘：${eng.bootRecoveryError ?? '未知原因'}`);
        }
        const opAddr = eng.operatorAddress();
        const tradeAddr = eng.tradingAddress();
        if (!opAddr || !tradeAddr || !eng.wallet) {
          throw new ContractError(409, 'wallet_missing', '请先在「热钱包与授权」页签录入专用以太坊主网热钱包');
        }
        eng.verifyDiskWalletForLive();
        if (!input.confirmWallet || lower(input.confirmWallet) !== tradeAddr) {
          throw new ContractError(
            409,
            'wallet_mismatch',
            eng.walletMode() === 'vault'
              ? '二次确认的 Vault 金库地址与当前服务端地址不一致，请刷新页面核对'
              : '二次确认的热钱包地址与当前服务端地址不一致，请刷新页面核对',
          );
        }
        if (!eng.hedger.configured() || !eng.binanceBinding) {
          throw new ContractError(409, 'binance_missing', '未配置 oil 的 Binance 执行账户，无法启动实盘 STRCUSDT 对冲');
        }
        if (input.confirmBinanceAccount && input.confirmBinanceAccount !== eng.binanceBinding.accountId) {
          throw new ContractError(409, 'binance_mismatch', '二次确认的 Binance 账户编号与当前配置不一致');
        }
        const attention = eng.store.listActivePositions('live').filter(p => p.status === 'attention');
        if (attention.length > 0) {
          throw new ContractError(409, 'attention_pending', `仍有 ${attention.length} 笔待人工核对的异常持仓，请核实归档后再启动实盘`);
        }
        if (eng.store.hasAttentionKyberOrder('live')) {
          throw new ContractError(409, 'attention_pending', '仍有待人工核对的异常 KyberSwap 挂单，请核实归档后再启动实盘');
        }
        // P1-7：异步预检前同步登记进程级 L205 占号锁，消除 CoW 与循环贷并发启动 TOCTOU 竞态
        const acctKey = hedgeAccountKey(eng.binanceBinding);
        const activationQuotaUsd = eng.configState.config.maxTotalUsdc * eng.configState.config.hedgeRatio;
        if (eng.l205Coordinator && acctKey) {
          const claim = eng.l205Coordinator.beginActivation(
            'cow',
            acctKey,
            eng.l205ExternalChecks(),
            Number.isFinite(activationQuotaUsd) && activationQuotaUsd > 0 ? activationQuotaUsd : null,
          );
          if (!claim.ok) {
            eng.l205CheckAppliedSeq = ++eng.l205CheckSeq;
            eng.l205BlockedReason = claim.reason;
            throw new ContractError(409, 'l205_blocked', claim.reason);
          }
          liveClaimToken = claim.token;
          liveClaimAccountKey = acctKey;
        }
        // 启动前强制刷新一次主网钱包状态、Binance 规则/盘口与 L205 检查（fail-closed：刷新失败绝不沿用旧缓存启实盘）
        const beforeAppliedSeq = eng.walletPollAppliedSeq;
        const walletState = await eng.refreshWalletOnchainState(eng.ioStopCtrl.signal, true);
        if (eng.closed || eng.draining || eng.ioStopCtrl.signal.aborted) {
          throw new ContractError(503, 'stopping', '服务正在停止，无法启动实盘');
        }
        if (
          (!walletState && eng.walletPollAppliedSeq <= beforeAppliedSeq)
          || !eng.onchainWallet
          || eng.onchainWalletError
        ) {
          throw new ContractError(502, 'rpc_unavailable', `无法核对以太坊主网钱包状态：${eng.onchainWalletError ?? '节点不可用'}`);
        }
        try {
          await eng.hedger.readRules(eng.ioStopCtrl.signal, true);
          await eng.hedger.readBook(eng.ioStopCtrl.signal, eng.configState.config.maxStrcStaleSec * 1000);
        } catch (error) {
          throw new ContractError(502, 'binance_unavailable', `Binance STRCUSDT 预检失败：${sanitizeExecError(error)}`);
        }
        await eng.refreshL205Status(eng.ioStopCtrl.signal, true);
        if (eng.l205BlockedReason) {
          throw new ContractError(409, 'l205_blocked', eng.l205BlockedReason);
        }
        const blockers = eng.computeLiveBlockers();
        if (blockers.length > 0) {
          throw new ContractError(409, 'live_not_ready', blockers[0]!);
        }
        // L091/L207：全部异步预检完成后、提交切态前最后同步复核磁盘钱包未被吊销并晋升同步占号锁
        eng.verifyDiskWalletForLive();
        if (eng.l205Coordinator && liveClaimToken && liveClaimAccountKey) {
          const commitQuotaUsd = eng.configState.config.maxTotalUsdc * eng.configState.config.hedgeRatio;
          const committed = eng.l205Coordinator.commitActivation(
            'cow',
            liveClaimAccountKey,
            liveClaimToken,
            eng.l205ExternalChecks(),
            Number.isFinite(commitQuotaUsd) && commitQuotaUsd > 0 ? commitQuotaUsd : null,
          );
          if (!committed.ok) {
            eng.l205CheckAppliedSeq = ++eng.l205CheckSeq;
            eng.l205BlockedReason = committed.reason;
            throw new ContractError(409, 'l205_blocked', committed.reason);
          }
          eng.l205ActiveToken = liveClaimToken;
          liveClaimCommitted = true;
        }
      }

      if (input.mode === 'observe') {
        // P2-41（L205）：切入观察模式前释放可能遗留的实盘 L205 占号令牌
        eng.releaseL205ActiveClaim();
      }
      eng.mode = input.mode;
      eng.status = 'running';
      eng.sessionSeq++;
      eng.sessionId = `apx-s-${eng.now()}-${eng.sessionSeq}`;
      eng.controlEpoch++;
      eng.haltReason = null;
      eng.blockReason = null;
      eng.consecutiveCowErrors = 0;
      eng.cowApiFrozenUntil = 0;
      eng.cowApiFreezeReason = null;
      eng.pendingAutoResume = null;
      eng.autoResumeView = idleAutoResumeView();
      const walletMode = eng.walletMode();
      const opAddr = eng.operatorAddress();
      const tradeAddr = eng.tradingAddress();
      eng.store.tx(() => {
        eng.store.setMeta('halt_reason', null);
        eng.store.setMeta('auto_resume_crash_history', null);
        eng.persistRuntimeIntent('running');
        if (tradeAddr) {
          eng.store.setMeta('last_wallet_address', tradeAddr);
          eng.store.setMeta('last_trading_address', tradeAddr);
        }
        if (opAddr) {
          eng.store.setMeta('last_operator_address', opAddr);
        }
        if (walletMode) {
          eng.store.setMeta('last_wallet_mode', walletMode);
        }
      });
      eng.onWakeFeed?.();
      eng.onAlert?.(
        'apyx-progress',
        `【Apyx 脱锚执行已启动】模式：${input.mode === 'live' ? '实盘' : '观察'}，档位 ${eng.configState.config.tiers.filter(t => t.enabled).map(t => `-${t.discountPct}%/$${t.amountUsdc}`).join('、')}，总上限 $${eng.configState.config.maxTotalUsdc}，对冲率 ${(eng.configState.config.hedgeRatio * 100).toFixed(0)}%`,
      );
      return { referenceId: eng.sessionId, value: eng.stateView() };
    } finally {
      if (!liveClaimCommitted && eng.l205Coordinator && liveClaimToken) {
        eng.l205Coordinator.releaseActivation('cow', liveClaimToken);
      }
    }
  });
}

export function pause(eng: ExecEngineHost, input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('pause', input.requestId, subject, input, 'apyx-session', async markDispatched => {
    const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
    if (eng.status === 'halted') {
      throw new ContractError(409, 'halted', '当前处于熔断停机状态，请排查原因后重新启动');
    }
    if (!eng.sessionId || eng.sessionId !== expectedSessionId) {
      throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新页面核对当前状态');
    }
    if (eng.status === 'running') {
      eng.controlEpoch++;
      eng.status = 'paused';
      eng.pendingAutoResume = null;
      eng.autoResumeView = idleAutoResumeView();
      eng.persistRuntimeIntent('paused');
      markDispatched();
      await eng.cancelAllActiveBuyOrders('手动暂停接新单', eng.ioStopCtrl.signal);
    }
    return { referenceId: eng.sessionId, value: eng.stateView() };
  });
}

export function stop(eng: ExecEngineHost, input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('stop', input.requestId, subject, input, 'apyx-session', async markDispatched => {
    const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
    if (eng.sessionId !== expectedSessionId) {
      throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新页面核对当前状态');
    }
    eng.controlEpoch++;
    eng.clearPendingAutoResumeAndIntent(true);
    if (eng.status !== 'halted') {
      eng.status = 'stopped';
      eng.sessionId = null;
    }
    eng.releaseL205ActiveClaim();
    markDispatched();
    await eng.cancelAllActiveBuyOrders('手动停止会话', eng.ioStopCtrl.signal);
    return { referenceId: expectedSessionId, value: eng.stateView() };
  });
}

export function cancelAutoResume(eng: ExecEngineHost): Promise<ApyxExecStateView> {
  if (eng.pendingAutoResume !== null && eng.status === 'stopped') {
    eng.pendingAutoResume.canceled = true;
    eng.controlEpoch++;
    eng.autoResumeAttemptCtrl?.abort();
  }
  return eng.enqueueLifecycle(async () => {
    if (eng.pendingAutoResume !== null) {
      eng.controlEpoch++;
      eng.clearPendingAutoResumeAndIntent(true);
      return eng.stateView();
    }
    if (eng.status === 'running' || eng.status === 'paused') {
      throw new ContractError(409, 'already_resumed', '自动恢复已完成，引擎当前处于运行/暂停态，如需停机请点击停止会话');
    }
    if (eng.autoResumeView.state !== 'idle') {
      eng.autoResumeView = idleAutoResumeView();
    }
    return eng.stateView();
  });
}

export function isFreshCommandRequest(eng: ExecEngineHost, requestId: unknown): boolean {
  if (typeof requestId !== 'string' || !requestId.trim()) return false;
  return !eng.inFlightCommands.has(requestId) && !eng.store.getCommandAnySubject(requestId);
}

export function preemptAutoResumeForEmergency(eng: ExecEngineHost, reason: string): () => void {
  if (eng.pendingAutoResume === null || eng.status !== 'stopped') return () => undefined;
  const preempted = eng.pendingAutoResume;
  preempted.canceled = true;
  eng.controlEpoch++;
  eng.autoResumeAttemptCtrl?.abort();
  return () => {
    if (eng.pendingAutoResume === preempted) {
      eng.blockAutoResume(preempted.intent, reason, preempted.attempts);
    }
  };
}

export function emergencyCancel(eng: ExecEngineHost, input: { requestId: string; expectedSessionId?: unknown }, subject: string): Promise<ApyxExecStateView> {
  const validSessionPrecheck = input.expectedSessionId === undefined
    || input.expectedSessionId === null
    || (
      typeof input.expectedSessionId === 'string'
      && input.expectedSessionId.length <= 64
      && /^apx-s-[0-9-]+$/.test(input.expectedSessionId)
      && (!eng.sessionId || input.expectedSessionId === eng.sessionId)
    );
  const finalizePreempt = eng.isFreshCommandRequest(input.requestId) && validSessionPrecheck
    ? eng.preemptAutoResumeForEmergency('人工触发一键急停全撤已中止自动恢复，本次急停未能落定，请核对后手动处理')
    : () => undefined;
  try {
    return eng.runIdempotent('emergency-cancel', input.requestId, subject, input, 'apyx-emergency', async markDispatched => {
      const expectedSessionId = input.expectedSessionId === undefined || input.expectedSessionId === null
        ? null
        : requireSessionIdToken(input.expectedSessionId);
      if (expectedSessionId && eng.sessionId && expectedSessionId !== eng.sessionId) {
        throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新后重试');
      }
      eng.controlEpoch++;
      eng.status = 'halted';
      eng.haltReason = '人工触发一键急停全撤';
      eng.pendingAutoResume = null;
      eng.autoResumeView = idleAutoResumeView();
      eng.store.tx(() => {
        eng.store.setMeta('halt_reason', eng.haltReason);
        eng.store.clearRuntimeIntent();
      });
      eng.releaseL205ActiveClaim();
      markDispatched();
      await eng.cancelAllActiveBuyOrders('手动一键急停全撤', eng.ioStopCtrl.signal, 2_000, { urgentGas: true });
      eng.onAlert?.('apyx-fault', '【Apyx 一键急停全撤】已撤销全部在途 CoW 买单并冻结新开仓，后台将继续追踪未到期订单与既有持仓');
      return { referenceId: eng.sessionId ?? 'emergency', value: eng.stateView() };
    }).finally(finalizePreempt);
  } catch (error) {
    finalizePreempt();
    throw error;
  }
}

export function unwindPosition(eng: ExecEngineHost, input: {
  requestId: string;
  positionId: string;
  expectedSessionId?: unknown;
  forceCloseShortOnly?: unknown;
}, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('unwind', input.requestId, subject, input, 'apyx-position', async markDispatched => {
    if (input.expectedSessionId !== undefined && input.expectedSessionId !== null) {
      requireSessionIdToken(input.expectedSessionId);
    }
    if (input.forceCloseShortOnly !== undefined && typeof input.forceCloseShortOnly !== 'boolean') {
      throw new ContractError(400, 'invalid_field', 'forceCloseShortOnly 须为布尔值');
    }
    const pos = eng.store.getPosition(input.positionId);
    if (!pos) throw new ContractError(404, 'not_found', '持仓记录不存在');
    if (pos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
    if (pos.status === 'hedging') throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');

    if (input.forceCloseShortOnly === true) {
      // 仅平清 Binance STRC 空单（例如用户已在链上自行卖出 apxUSD，或红线 #2(d) 深重组后平清残余裸空），与 tick 退出平仓按 positionId 串行互斥
      await eng.enqueuePositionWork(pos.id, async () => {
        const initialReorgUnwind = eng.store.hasProvisionalReorgUnwind(pos);
        if (pos.mode === 'live' && eng.store.listUnsettledHedges().some(h => h.positionId === pos.id)
            && (eng.store.positionFillState(pos) === 'verified' || initialReorgUnwind)) {
          const checked = await eng.hedger.recoverUnsettledHedges(eng.ioStopCtrl.signal, pos.id);
          if (checked.settled !== checked.checked) throw new ContractError(409, 'position_hedge_pending', '原 Binance 委托尚待核清，已保留在途数量');
        }
        const latestPos = eng.store.positionForExecution(pos.id);
        if (!latestPos) throw new ContractError(404, 'not_found', '持仓记录不存在');
        if (latestPos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
        if (latestPos.status === 'hedging') throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');
        const isReorgUnwind = eng.store.hasProvisionalReorgUnwind(latestPos);
        if (!await eng.checkPositionForExecution(latestPos, true, { allowReorgUnwind: isReorgUnwind })) return;
        const netShort = sub(latestPos.hedgedStrcQty, latestPos.unwoundStrcQty);
        if (cmp(netShort, '0') > 0 && latestPos.mode === 'live' && !eng.hedger.configured()) {
          throw new ContractError(409, 'binance_missing', '未配置 Binance 执行账户，无法平清 STRC 空单');
        }
        // P1-D15（L089/L212）：在事务内重读最新持仓再更新状态，防止 await 期间卖单认领写入的 apxSoldRaw/exitUsdcRaw 被过期快照抹零
        let dispatchNetShort = netShort;
        eng.store.tx(() => {
          const freshPos = eng.store.positionForExecution(pos.id);
          if (!freshPos || freshPos.status === 'closed') {
            throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
          }
          if (freshPos.status === 'hedging') {
            throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲，请稍后再操作');
          }
          dispatchNetShort = sub(freshPos.hedgedStrcQty, freshPos.unwoundStrcQty);
          eng.store.rememberManualShortClose(freshPos);
          if (freshPos.status === 'hedged' || freshPos.status === 'unwinding') {
            eng.store.updatePosition({ ...freshPos, status: 'attention', attentionReason: MANUAL_SHORT_CLOSE_REASON, updatedAt: eng.now() });
          }
        });
        if (cmp(dispatchNetShort, '0') > 0) {
          // 一旦进入交易所下单阶段即标为已受理，即使减仓部分完成或转 attention 也绝不落盘 rejected（L204）
          markDispatched();
          await eng.hedger.unwindShort(latestPos.id, eng.configState.config, eng.ioStopCtrl.signal, {
            manualClose: true,
            reorgUnwind: isReorgUnwind,
          });
        }
        eng.tryFinalizePosition(latestPos.id, true);
      });
      return { referenceId: pos.id, value: eng.stateView() };
    }

    await eng.submitExitSellOrderForPosition(pos.id, true, eng.ioStopCtrl.signal, markDispatched);
    return { referenceId: pos.id, value: eng.stateView() };
  });
}

export function resetSupplyBaseline(eng: ExecEngineHost, overrideSupply?: number | null): Promise<{
  previousSupply: number | null;
  previousAt: number | null;
  baselineSupply: number | null;
  baselineAt: number | null;
  state: ApyxExecStateView;
}> {
  return eng.enqueueLifecycle(async () => {
    if (eng.closed) throw new ContractError(503, 'stopping', '服务已关闭');
    const previousSupply = eng.baselineApxSupply;
    const previousAt = eng.baselineApxSupplyAt;
    const t = eng.now();
    let nextSupply: number | null;
    if (overrideSupply !== undefined) {
      if (overrideSupply === null) {
        nextSupply = null;
      } else if (typeof overrideSupply === 'number' && Number.isFinite(overrideSupply) && overrideSupply > 0) {
        nextSupply = overrideSupply;
      } else {
        throw new ContractError(400, 'invalid_supply', '供应量基线须为正数或 null');
      }
    } else {
      const snap = eng.getMonitorSnapshot();
      const curSupply = snap.protocol.apxTotalSupply;
      if (!snap.sources.rpc.ok || snap.stale || curSupply === null || !Number.isFinite(curSupply) || curSupply <= 0) {
        throw new ContractError(409, 'rpc_stale', '当前主网 RPC 监控快照过期或缺少有效 apxUSD 供应量，拒绝重置供应量基线');
      }
      nextSupply = curSupply;
    }
    if (nextSupply !== null) {
      eng.baselineApxSupply = nextSupply;
      eng.baselineApxSupplyAt = t;
      eng.store.tx(() => {
        eng.store.setMeta('baseline_apx_supply', String(nextSupply));
        eng.store.setMeta('baseline_apx_supply_at', String(t));
      });
    } else {
      eng.baselineApxSupply = null;
      eng.baselineApxSupplyAt = null;
      eng.store.tx(() => {
        eng.store.setMeta('baseline_apx_supply', null);
        eng.store.setMeta('baseline_apx_supply_at', null);
      });
    }
    eng.log(`人工重置 apxUSD 供应量基线：${previousSupply ?? '无'} -> ${eng.baselineApxSupply ?? '已清空'}`);
    return {
      previousSupply,
      previousAt,
      baselineSupply: eng.baselineApxSupply,
      baselineAt: eng.baselineApxSupplyAt,
      state: eng.stateView(),
    };
  });
}

export function resetVaultRatePeak(eng: ExecEngineHost, overridePeak?: number | null): Promise<{
  previousPeak: number | null;
  peak: number | null;
  state: ApyxExecStateView;
}> {
  return eng.enqueueLifecycle(async () => {
    if (eng.closed) throw new ContractError(503, 'stopping', '服务已关闭');
    const previousPeak = eng.peakApyVaultRate;
    let nextPeak: number | null;
    if (overridePeak !== undefined) {
      nextPeak = overridePeak === null ? null : validSaneVaultRate(overridePeak);
    } else {
      const snap = eng.getMonitorSnapshot();
      const rpcFresh = snap.sources.rpc.ok && !snap.stale;
      nextPeak = rpcFresh ? validSaneVaultRate(snap.protocol.apyVaultRatePeak) : null;
    }
    eng.peakApyVaultRate = nextPeak;
    eng.store.setMeta('peak_apy_vault_rate', nextPeak !== null ? String(nextPeak) : null);
    eng.log(`人工重置 apyUSD 金库净值峰值：${previousPeak ?? '无'} -> ${eng.peakApyVaultRate ?? '已清空'}`);
    return {
      previousPeak,
      peak: eng.peakApyVaultRate,
      state: eng.stateView(),
    };
  });
}

export function dismissPosition(eng: ExecEngineHost, input: { requestId: string; positionId: string; note?: unknown; force?: unknown }, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('dismiss', input.requestId, subject, input, 'apyx-position', async () => {
    if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 200)) {
      throw new ContractError(400, 'invalid_note', '备注须为不超过 200 字的字符串');
    }
    if (input.force !== undefined && typeof input.force !== 'boolean') {
      throw new ContractError(400, 'invalid_field', 'force 须为布尔值');
    }
    if (eng.hedger.activeInFlightCount() > 0) {
      throw new ContractError(409, 'hedge_inflight', 'Binance STRC 对冲执行器仍有在途委托请求，请待当前委托落地后再核实归档');
    }
    const force = input.force === true;
    const note = typeof input.note === 'string' && input.note.trim() ? sanitizeExecError(input.note, 120) : null;
    return await eng.enqueuePositionWork(input.positionId, async () => {
      if (eng.hedger.activeInFlightCount() > 0) {
        throw new ContractError(409, 'hedge_inflight', 'Binance STRC 对冲执行器仍有在途委托请求，请待当前委托落地后再核实归档');
      }
      const pos = eng.store.getPosition(input.positionId);
      if (!pos) throw new ContractError(404, 'not_found', '持仓记录不存在');
      if (pos.status !== 'attention') throw new ContractError(409, 'not_attention', '仅处于「待人工核对」状态的持仓可执行核实归档');

      if (eng.store.hasActiveProvisionalOrderForPosition(pos.id)) {
        throw new ContractError(
          409,
          'provisional_fill_pending',
          '该持仓仍有未达最终区块确认的 Kyber 链上成交事件，请等待区块终局确认或重组收敛后再归档',
        );
      }

      const at = eng.now();
      const nowSec = Math.floor(at / 1000);
      // P2-42（L224）：核查多单合仓在 apyx_kyber_fill_events 的全部来源 Kyber 订单，而不仅限 pos.kyberOrderHash 单一订单
      const archiveKyberOrders: Array<{ orderHash: string; nextStatus: 'canceled' | 'expired' }> = [];
      const kyberHashes = eng.store.listKyberOrderHashesForPosition(pos.id);
      for (const kh of kyberHashes) {
        const kyberOrd = eng.store.getKyberOrder(kh);
        if (pos.mode === 'live' && (!kyberOrd || !isLiveKyberOrderInVault(kyberOrd, pos.tradingAddress)
          || (pos.vaultAddress !== null && !isLiveKyberOrderInVault(kyberOrd, pos.vaultAddress)))) {
          throw new ContractError(409, 'open_orders', '无法核对 Kyber 挂单与持仓的金库归属，禁止归档');
        }
        if (kyberOrd && kyberOrd.status === 'attention') {
          // 已推进协议 nonce 或撤单交易已上链只能阻止后续成交，不能证明撤前账目完整。
          const cancelConfirmed = kyberOrd.mode === 'observe' ? kyberOrd.cancelRequestedAt !== null
            : eng.store.getMeta(verifiedKyberCancelKey(kyberOrd.orderHash)) !== null;
          if (!cancelConfirmed && nowSec <= kyberOrd.expiredAt) {
            throw new ContractError(
              409,
              'open_orders',
              `关联异常 Kyber 挂单 ${kyberOrd.orderHash.slice(0, 12)}… 尚未到期（剩余 ${Math.max(1, kyberOrd.expiredAt - nowSec)}s）且未完成链上撤单确认，禁止归档唯一关联异常仓`,
            );
          }
          if (eng.store.hasProvisionalKyberFillForOrder(kyberOrd.orderHash)) {
            throw new ContractError(
              409,
              'provisional_fill_pending',
              `关联异常 Kyber 挂单 ${kyberOrd.orderHash.slice(0, 12)}… 仍有未达最终区块确认的链上成交事件，请等待终局确认或重组收敛后再归档`,
            );
          }
          if (kyberOrd.mode === 'live' && !cancelConfirmed) {
            throw new ContractError(409, 'open_orders', '异常 Kyber 挂单仍待连续扫描、最终区块及成交余量守恒核实，禁止归档');
          }
          if (eng.store.countOpenPositionsByKyberOrder(kh, pos.id) === 0) {
            archiveKyberOrders.push({
              orderHash: kyberOrd.orderHash,
              nextStatus: cancelConfirmed ? 'canceled' : 'expired',
            });
          }
        }
      }

      const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
      const hasResidualShort = !isZero(netShort);
      const openOrders = eng.store.listTrackingCowOrders(pos.mode).filter(o => o.positionId === pos.id);
      const unsettledExit = eng.store.hasUnsettledExitOrder(pos);
      const unsettledHedges = eng.store.listUnsettledHedges().filter(h => h.positionId === pos.id);
      if (unsettledHedges.some(h => h.mode === 'live' && strcFrozenReason(eng.store, h)?.startsWith('STRC 原单冻结'))) {
        throw new ContractError(409, 'strc_frozen', '该仓存在冻结 STRC 原单，须先按原号复核，不能归档');
      }
      const hasPendingRisk = hasResidualShort || openOrders.length > 0 || unsettledExit || unsettledHedges.length > 0;

      if (hasPendingRisk && !force) {
        if (hasResidualShort) {
          throw new ContractError(
            409,
            'residual_short',
            `持仓仍有未平清的 Binance STRC 空单敞口（净空 ${netShort} STRC），禁止直接归档；请先平清或确认现场后使用 force=true 并填写核对备注`,
          );
        }
        if (openOrders.length > 0 || unsettledExit) {
          throw new ContractError(
            409,
            'open_orders',
            `持仓跟踪中的 CoW 挂单 ${openOrders.length} 笔，退出卖单终局收付${unsettledExit ? '待核' : '已核'}。请核清后归档；若已人工核实请使用 force=true 并填写核对备注`,
          );
        }
        throw new ContractError(
          409,
          'unsettled_hedges',
          `持仓仍有 ${unsettledHedges.length} 笔未结清的 Binance STRC 对冲委托，请先核清原单；若需离线凭回执结案请使用 force=true 并填写核对备注`,
        );
      }
      if (hasPendingRisk && !note) {
        throw new ContractError(400, 'audit_note_required', '存在残余空单、未结挂单、卖单终局收付待核或未结对冲委托时，强制归档必须填写人工核对备注');
      }

      const attentionReason = hasPendingRisk
        ? `人工核实归档（强制覆盖：净空 ${netShort} STRC，关联挂单 ${openOrders.length}，退出卖单终局收付${unsettledExit ? '待核' : '已核'}，未结对冲 ${unsettledHedges.length}）：${note}`
        : (note ? `人工核实归档：${note}` : '人工核实归档');
      eng.store.tx(() => {
        eng.store.updatePosition({
          ...pos,
          status: 'closed',
          realizedPnlUsd: pos.realizedPnlUsd ?? (BigInt(pos.apxQtyRaw) > 0n && !hasPendingRisk && eng.store.positionFillState(pos) === 'verified'
            && (pos.mode !== 'live' || eng.store.hasConfirmedSellTotal(pos)) ? cowRealizedPnlUsd(pos) : null),
          closedAt: pos.closedAt ?? at,
          updatedAt: at,
          attentionReason,
        });
        for (const toArchive of archiveKyberOrders) {
          eng.store.archiveAttentionKyberOrder(toArchive.orderHash, toArchive.nextStatus, at);
        }
      });
      if (hasPendingRisk) {
        eng.log(`持仓 ${pos.id.slice(0, 8)} 执行审计强制归档：${attentionReason}`);
        eng.onAlert?.('apyx-fault', `【Apyx 人工强制归档】持仓 ${pos.id.slice(0, 8)} ${attentionReason}`);
      }
      return { referenceId: pos.id, value: eng.stateView() };
    });
  });
}

export function enqueuePositionWork<T>(eng: ExecEngineHost, positionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = eng.positionLocks.get(positionId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const cleanup = run.then(() => undefined, () => undefined).finally(() => {
    if (eng.positionLocks.get(positionId) === cleanup) {
      eng.positionLocks.delete(positionId);
    }
  });
  eng.positionLocks.set(positionId, cleanup);
  return run;
}

// ---- 后台循环与单步执行 ----

export async function loop(eng: ExecEngineHost, context: ApyxExecLoopContext): Promise<void> {
  while (!context.stopped() && !eng.loopStopCtrl.signal.aborted && !eng.closed) {
    const started = eng.now();
    try {
      await eng.tick(eng.ioStopCtrl.signal);
    } catch (error) {
      if (!eng.loopStopCtrl.signal.aborted && !eng.ioStopCtrl.signal.aborted) {
        eng.log(`执行轮次异常：${sanitizeExecError(error)}`);
      }
    }
    if (context.stopped() || eng.loopStopCtrl.signal.aborted || eng.closed) break;
    const interval = eng.isHighFreqNeeded() ? ACTIVE_TICK_MS : IDLE_TICK_MS;
    const elapsed = Math.max(0, eng.now() - started);
    const delay = Math.max(1_000, interval - elapsed);
    await eng.sleep(delay, eng.loopStopCtrl.signal);
  }
}

export function tick(eng: ExecEngineHost, signal: AbortSignal = eng.ioStopCtrl.signal): Promise<void> {
  if (eng.rotatingOperator) return Promise.resolve();
  if (eng.tickInflight) return eng.tickInflight;
  const work = runTick(eng, signal).finally(() => {
    if (eng.tickInflight === work) eng.tickInflight = null;
  });
  eng.tickInflight = work;
  return work;
}

async function runTick(eng: ExecEngineHost, signal: AbortSignal): Promise<void> {
  if (signal.aborted || eng.closed || eng.draining) return;
  const tickNow = eng.now();
  eng.lastTickAt = tickNow;
  eng.scheduleLegacyReceipts(signal);

  // 0. 周期刷新运行态 runtime_intent.updatedAt 心跳（防止长驻进程 OOM 崩溃后因初始 updatedAt 过久被误判停机超期）
  if ((eng.status === 'running' || eng.status === 'paused') && tickNow - eng.lastRuntimeIntentHeartbeatAt >= RUNTIME_INTENT_HEARTBEAT_MS) {
    try {
      eng.persistRuntimeIntent(eng.status);
    } catch (err) {
      eng.log(`刷新 runtime_intent 心跳失败：${sanitizeExecError(err)}`);
    }
  }

  // 1. 首次冷启动恢复
  const recovering = !eng.bootRecovered;
  if (recovering) {
    await eng.recoverOnBoot(signal);
    if (signal.aborted || eng.closed) return;
  } else if (eng.hedger.configured() && eng.hedger.activeInFlightCount() === 0 && tickNow >= eng.nextHedgeRecheckAt) {
    eng.nextHedgeRecheckAt = tickNow + UNSETTLED_HEDGE_RECHECK_MS;
    if (eng.store.listUnsettledHedges().some(h => h.mode === 'live')) await eng.hedger.recoverUnsettledHedges(signal);
    for (const pos of eng.store.listActivePositions('live')) {
      if (signal.aborted || eng.closed) return;
      if (pos.status === 'attention' && eng.store.hasManualShortClose(pos)) eng.tryFinalizePosition(pos.id, true);
      else if (eng.store.getMeta('strc_peer_wait:' + pos.id) && (pos.status === 'hedging' || pos.status === 'unwinding' || pos.status === 'hedged' || pos.status === 'provisional_hedging')) {
        await eng.recoverConfirmedExposure(pos, signal);
      }
    }
    if (signal.aborted || eng.closed) return;
  }

  // 2. 刷新热钱包/Vault 主网状态与在途链上交易回执
  let vaultFilledBuyTiers = new Set<number>();
  if (eng.wallet) {
    if (eng.store.listPendingApproveTxs().length > 0) {
      await eng.reconcilePendingApproves(signal);
    }
    if (eng.store.listPendingVaultTxs().length > 0) {
      vaultFilledBuyTiers = await eng.reconcilePendingVaultTxs(signal);
    }
    if (!recovering) await eng.retryUidOnlyCowCancels(signal);
    const pollIntervalMs = eng.walletPollIntervalMs();
    if (eng.lastWalletPollAt === 0 || eng.now() - eng.lastWalletPollAt >= pollIntervalMs) {
      await eng.refreshWalletOnchainState(signal, false);
    }
  }

  // 3. 记录 STRC 样本与检查 CR 跳变
  const snap = eng.getMonitorSnapshot();
  const strcLive = await eng.sampleStrcPrice(snap, signal);
  const cfg = eng.configState.config;

  // 4. 始终跟踪所有未终态 CoW 与 KyberSwap DSLO 订单（即使处于 paused / stopped / halted 也防漏晚成交与重组回滚！）
  const trackingRes = await eng.reconcileTrackingCowOrders(snap, signal);
  if (signal.aborted || eng.closed) return;
  const tickAnchorForPoll = eng.computeAnchorForSnapshot(
    snap,
    strcLive.price,
    cfg.minCappedCr,
    eng.now(),
    strcLive.source === 'binance_connector',
  );
  const kyberPollRes = await eng.kyberChannel.pollOrdersAndFills(eng.kyberHost(), {
    cfg,
    effectiveHedgeRatio: eng.effectiveHedgeRatioForSnapshot(snap, cfg, tickAnchorForPoll.liveEstimatedCr),
    strcLivePrice: strcLive.price,
    strcRules: eng.hedger.lastRules(),
    signal,
  });

  // L049 / L054 + P1-D21：将本拍新认领的实盘 Kyber 买单成交并入未验证买单队列，驱动块高证明与保守扣减
  const epochNow = eng.walletEpoch;
  if (kyberPollRes.liveBuyFills && kyberPollRes.liveBuyFills.length > 0) {
    for (const kf of kyberPollRes.liveBuyFills) {
      eng.recordUnverifiedLiveBuyFill(epochNow, null, {
        isLiveFill: true,
        buyUsdcRaw: kf.makingAmountRaw,
        blockNumber: kf.blockNumber,
      });
    }
  }
  const hadUnverifiedBeforeRefresh = eng.currentUnverifiedBuyFills(epochNow).length > 0;
  const needsPostFillRefresh = trackingRes.hadAnyLiveFill || kyberPollRes.filledCount > 0 || hadUnverifiedBeforeRefresh;
  let postFillRefreshFailed = false;
  if (needsPostFillRefresh && eng.wallet && !signal.aborted && !eng.closed && !eng.draining) {
    const refreshed = await eng.refreshWalletOnchainState(signal, true);
    postFillRefreshFailed = refreshed === null || eng.onchainWalletError !== null;
    if (postFillRefreshFailed) {
      const previous = eng.wallet?.mode === 'vault' ? eng.getVaultReadHistory(eng.wallet)?.budget : null;
      eng.pruneVerifiedLiveBuyFills(epochNow, eng.onchainWallet ?? previous ?? null, false);
    }
  }

  // 4.5 重启自动恢复：在 boot 与晚成交核对之后执行，串行过 lifecycleQueue 并受 controlEpoch / walletEpoch 保护
  if (eng.pendingAutoResume && !eng.draining && !eng.closed && !signal.aborted) {
    const prevStatus = eng.status;
    const prevMode = eng.mode;
    await eng.tryAutoResume(signal);
    // P0-2（L091/L100）：切入运行/暂停态后本拍立刻退出，交由下一高频拍按新模式重新采集 snap/cfg/Binance 盘口，杜绝恢复前 observe 公开价渗漏
    if (eng.status !== prevStatus || eng.mode !== prevMode) return;
  }
  if (eng.mode === 'live' && !eng.bootRecovered) return;

  const remainingUnverified = eng.currentUnverifiedBuyFills(eng.walletEpoch);
  const unverifiedUsdcRaw = remainingUnverified.reduce((acc, f) => acc + f.usdcRaw, 0n);
  const combinedFilledBuyTiers = new Set<number>(vaultFilledBuyTiers);
  for (const tierIdx of trackingRes.filledBuyTiers) combinedFilledBuyTiers.add(tierIdx);
  for (const fill of remainingUnverified) {
    if (fill.tierIndex !== null) combinedFilledBuyTiers.add(fill.tierIndex);
  }
  let postFill: PostFillWalletGuard = {
    filledBuyTiers: combinedFilledBuyTiers,
    erroredBuyTiers: trackingRes.erroredBuyTiers,
    conservativeUsdcBalRaw: null,
    conservativeUsdcAllowRaw: null,
    blockNewPlacements: false,
  };
  if (unverifiedUsdcRaw > 0n || (needsPostFillRefresh && (postFillRefreshFailed || eng.onchainWalletError !== null))) {
    const previous = postFillRefreshFailed && epochNow === eng.walletEpoch && eng.wallet?.mode === 'vault'
      ? eng.getVaultReadHistory(eng.wallet)?.budget : null;
    const latestOnchain = eng.onchainWallet ?? previous;
    const baseBalRaw = latestOnchain ? BigInt(latestOnchain.usdcBalanceRaw) : 0n;
    const baseAllowRaw = latestOnchain ? BigInt(latestOnchain.usdcAllowanceRaw) : 0n;
    const conservativeUsdcBalRaw = unverifiedUsdcRaw > 0n
      ? (baseBalRaw > unverifiedUsdcRaw ? baseBalRaw - unverifiedUsdcRaw : 0n)
      : null;
    const finiteAllow = baseAllowRaw < (1n << 200n);
    const conservativeUsdcAllowRaw = unverifiedUsdcRaw > 0n && finiteAllow
      ? (baseAllowRaw > unverifiedUsdcRaw ? baseAllowRaw - unverifiedUsdcRaw : 0n)
      : null;
    postFill = {
      filledBuyTiers: combinedFilledBuyTiers,
      erroredBuyTiers: trackingRes.erroredBuyTiers,
      conservativeUsdcBalRaw,
      conservativeUsdcAllowRaw,
      blockNewPlacements: true,
      budgetOnlyWallet: previous ?? undefined,
    };
  }

  // 5. running / paused 自动推进退出卖单与平空；halted 绝不发新卖单，但允许继续平清 apxUSD 已卖清仓位的残余裸空（L084 减险）
  if (!eng.draining) {
    if (eng.status === 'running' || eng.status === 'paused') {
      await eng.evaluateExitPositions(snap, strcLive.binanceBook, signal, false);
    } else if (eng.status === 'halted') {
      await eng.evaluateExitPositions(snap, strcLive.binanceBook, signal, true);
    }
  }

  // 6. 若未处于 running，不挂新单；记录控制代次与会话编号防止与 pause/stop/emergencyCancel 竞态
  if (eng.status !== 'running' || eng.draining || eng.loopStopCtrl.signal.aborted) return;
  const tickEpoch = eng.controlEpoch;
  const tickSessionId = eng.sessionId;
  const hedgeVersion = eng.hedger.executionVersion();

  // 7. 实盘风控检查与熔断
  if (await eng.checkRiskAndMaybeHalt(snap, strcLive, cfg, signal, postFill.budgetOnlyWallet)) {
    await eng.cancelAllActiveBuyOrders(eng.blockReason ?? eng.haltReason ?? '风控拦截', signal);
    return;
  }
  if (!eng.isQuoteContextValid(tickEpoch, tickSessionId)) return;

  // 8. 实盘 L205 同账户隔离实时核验
  if (eng.mode === 'live') {
    await eng.refreshL205Status(signal, false);
    if (!eng.isQuoteContextValid(tickEpoch, tickSessionId)) return;
    if (eng.l205BlockedReason) {
      eng.blockReason = eng.l205BlockedReason;
      await eng.cancelAllActiveBuyOrders(eng.l205BlockedReason, signal);
      return;
    }
  }

  // 9. 保守实时锚计算与梯度挂单同步（v0.203.1 CR 时刻基准 + P0-5 7天陈旧上限与异步错位校验）
  const anchor = eng.computeAnchorForSnapshot(
    snap,
    strcLive.price,
    cfg.minCappedCr,
    eng.now(),
    strcLive.source === 'binance_connector',
  );
  if (!anchor.ok || anchor.anchorCr === null) {
    eng.blockReason = anchor.reason ?? '定价锚不可用';
    await eng.cancelAllActiveBuyOrders(eng.blockReason, signal);
    return;
  }
  if (!eng.isQuoteContextValid(tickEpoch, tickSessionId)) return;
  eng.blockReason = null;
  await eng.syncBuyLadder(anchor, snap, strcLive.price, strcLive.source, signal, tickEpoch, tickSessionId, hedgeVersion, cfg, postFill);
}

export function shutdown(eng: ExecEngineHost): void {
  eng.draining = true;
  eng.clearUidCancelWake?.();
  eng.controlEpoch++;
  if (!eng.loopStopCtrl.signal.aborted) {
    eng.loopStopCtrl.abort(new DOMException('Apyx 执行循环正在停止', 'AbortError'));
  }
}

/** 优雅停机（幂等）：停接新单 -> 有界等待在途 tick/控制命令/Binance 对冲完成 -> 独立撤单时窗撤清全部活动 CoW 买单 -> 关闭数据库。 */
export function drain(eng: ExecEngineHost): Promise<void> {
  if (eng.drainPromise) return eng.drainPromise;
  eng.drainPromise = (async () => {
    if (eng.drained) return;
    eng.drained = true;
    eng.shutdown();
    const drainCtrl = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled([
          eng.tickInflight ?? Promise.resolve(),
          eng.legacyReceiptWork ?? Promise.resolve(),
          eng.uidCancelDispatch ?? Promise.resolve(),
          eng.uidCancelReceiptWork ?? Promise.resolve(),
          eng.lifecycleQueue,
          eng.vaultTxQueue,
          ...eng.positionLocks.values(),
          ...eng.pendingHalts,
          ...eng.inFlightOrderSubmits,
          eng.hedger.waitIdle(DRAIN_WAIT_MS),
        ]),
        eng.sleep(DRAIN_WAIT_MS),
      ]);
      if (!eng.closed) {
        // 撤单窗口独立在等待阶段之后创建，且 waitInFlightMs=0（上方已等满 DRAIN_WAIT_MS），确保单笔挂起绝不耗尽撤单超时
        const cancelSignal = anySignal([drainCtrl.signal], DRAIN_CANCEL_TIMEOUT_MS);
        const ethWei = eng.onchainWallet !== null ? BigInt(eng.onchainWallet.ethWei) : null;
        const skipLiveVaultZeroEthCancel = eng.walletMode() === 'vault'
          && eng.configState.config.minEthGas === 0
          && (
            ethWei === null
            || ethWei < VAULT_DRAIN_MIN_ETH_WEI
            || (eng.lastVaultCancelFailEthWei !== null && ethWei <= BigInt(eng.lastVaultCancelFailEthWei))
          );
        if (skipLiveVaultZeroEthCancel) {
          const obsActive = eng.store.listTrackingCowOrders('observe').filter(
            o => o.side === 'buy_apx' && (o.status === 'prepared' || o.status === 'open' || o.status === 'canceling' || o.status === 'unknown'),
          );
          if (obsActive.length > 0) {
            await eng.cancelOrderBatch(obsActive, '服务停止撤单', cancelSignal).catch(() => undefined);
          }
          const liveActive = eng.store.listTrackingCowOrders('live').filter(
            o => o.side === 'buy_apx' && (o.status === 'prepared' || o.status === 'open' || o.status === 'canceling' || o.status === 'unknown'),
          );
          if (liveActive.length > 0) {
            eng.log('Vault 零 ETH 模式停机跳过实盘买单链上作废，重启后将继续跟踪或按短 TTL 自然到期');
          }
        } else {
          await eng.cancelAllActiveBuyOrders('服务停止撤单', cancelSignal, 0).catch(() => undefined);
        }
        // #14 P2-3：优雅停机落盘 drainedAt 时间戳，供重启后计算真实停机时长 TTL
        if ((eng.status === 'running' || eng.status === 'paused') && eng.store.getRuntimeIntentRaw()) {
          try {
            eng.persistRuntimeIntent(eng.status, eng.now());
          } catch (err) {
            eng.log(`停机写入 drainedAt 失败：${sanitizeExecError(err)}`);
          }
        }
      }
    } finally {
      drainCtrl.abort();
      if (!eng.ioStopCtrl.signal.aborted) {
        eng.ioStopCtrl.abort(new DOMException('Apyx 执行服务已停机', 'AbortError'));
      }
      eng.close();
    }
  })();
  return eng.drainPromise;
}

export function close(eng: ExecEngineHost): void {
  if (eng.closed) return;
  eng.closed = true;
  eng.shutdown();
  eng.releaseL205ActiveClaim();
  eng.unregisterL205Participant?.();
  eng.unregisterL205Participant = null;
  if (!eng.ioStopCtrl.signal.aborted) {
    eng.ioStopCtrl.abort(new DOMException('Apyx 执行服务已关闭', 'AbortError'));
  }
  eng.store.close();
}
