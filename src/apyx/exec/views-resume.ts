// Apyx CoW/Kyber 重启安全自动恢复、实盘阻塞检查与状态/历史视图装配子模块。
import { anySignal } from '../../any-signal.mjs';
import { frozenStrcOrders } from '../strc-review.ts';
import type { PageCursor } from '../../contracts.ts';
import { add, cmp, sub } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, APYX_HEDGE_SYMBOL } from '../contracts.ts';
import { dailyRealizedView } from '../daily-realized.ts';
import type { ApyxDailyRealized } from '../daily-realized.ts';
import { computeApyFullNavUsd, computeBuyOrderAmounts, computeStrcHedgeQtyForAsset, hedgeAccountKey, idleAutoResumeView, parseApyxExecRuntimeIntent, sanitizeExecError, vaultBuyOrderSatisfiesGuard } from '../exec-types.ts';
import type { ApyxBaseAsset, ApyxExecConfig, ApyxExecMode, ApyxExecRuntimeIntent, ApyxHedgeRecord, ApyxPositionRecord, ApyxWalletMode } from '../exec-types.ts';
import { computeKyberCommittedUsdc, splitTierAmounts } from '../kyber-engine.ts';
import { hasApyxWalletFile, walletExpectedCodeHash, walletExpectedOwner, walletOperatorAddress, walletRpcHost, walletVaultDomain } from '../wallet.ts';
import type { ApyxOnchainWalletState } from '../wallet.ts';
import type { ExecEngineHost } from './context.ts';
import { APY_COW_TIER_INDEX_OFFSET, AUTO_RESUME_ATTEMPT_TIMEOUT_MS, computeBuyLadderBudget, isActiveProvisionalFill, utcDayStart, validSaneVaultRate, vaultIdentityError } from './types.ts';
import type { ApyxExecStateView, ApyxTierPreview } from './types.ts';

function buildRuntimeIntent(eng: ExecEngineHost, desiredStatus: 'running' | 'paused', drainedAt?: number | null): ApyxExecRuntimeIntent {
  const isLive = eng.mode === 'live';
  const at = eng.now();
  return {
    version: 1,
    desiredStatus,
    mode: eng.mode,
    configRevision: eng.configState.revision,
    walletFingerprint: isLive ? eng.currentWalletFingerprint() : null,
    binanceAccountKey: isLive ? hedgeAccountKey(eng.binanceBinding) : null,
    updatedAt: at,
    ...(drainedAt !== undefined ? { drainedAt } : {}),
  };
}

export function persistRuntimeIntent(eng: ExecEngineHost, desiredStatus: 'running' | 'paused', drainedAt?: number | null): void {
  const intent = buildRuntimeIntent(eng, desiredStatus, drainedAt);
  if (intent.mode === 'live' && (!intent.walletFingerprint || !intent.binanceAccountKey)) return;
  eng.store.saveRuntimeIntent(intent);
  eng.lastRuntimeIntentHeartbeatAt = intent.updatedAt;
}

function readAutoResumeCrashHistory(eng: ExecEngineHost, nowMs: number): number[] {
  const raw = eng.store.getMeta('auto_resume_crash_history');
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const cutoff = nowMs - eng.crashResumeWindowMs;
    return arr
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= cutoff && v <= nowMs + 60_000)
      .slice(-Math.max(10, eng.crashResumeMaxCount * 2));
  } catch {
    return [];
  }
}

function saveAutoResumeCrashHistory(eng: ExecEngineHost, timestamps: readonly number[]): void {
  try {
    eng.store.setMeta('auto_resume_crash_history', timestamps.length > 0 ? JSON.stringify(timestamps) : null);
  } catch (err) {
    eng.log(`落盘自动恢复重启计数失败：${sanitizeExecError(err)}`);
  }
}

export function clearPendingAutoResumeAndIntent(eng: ExecEngineHost, resetView = true): void {
  eng.pendingAutoResume = null;
  eng.store.clearRuntimeIntent();
  if (resetView) eng.autoResumeView = idleAutoResumeView();
}

export function clearLiveAutoResumeIfAny(eng: ExecEngineHost): void {
  if (eng.pendingAutoResume?.intent.mode === 'live') {
    eng.pendingAutoResume = null;
    eng.autoResumeView = idleAutoResumeView();
  }
  const raw = eng.store.getRuntimeIntentRaw();
  if (raw) {
    const parsed = parseApyxExecRuntimeIntent(raw);
    if (!parsed.ok || parsed.intent.mode === 'live') {
      eng.store.clearRuntimeIntent();
    }
  }
}

export function blockAutoResume(eng: ExecEngineHost, intent: ApyxExecRuntimeIntent | null, reason: string, attempts = 0): void {
  eng.pendingAutoResume = null;
  try {
    eng.store.clearRuntimeIntent();
  } catch (err) {
    eng.log(`清除 runtime_intent 失败：${sanitizeExecError(err)}`);
  }
  eng.autoResumeView = {
    state: 'blocked',
    targetStatus: intent?.desiredStatus ?? null,
    targetMode: intent?.mode ?? null,
    message: reason,
    at: eng.now(),
    attempts,
    lastError: reason,
  };
  eng.log(`自动恢复已阻止：${reason}`);
  eng.onAlert?.('apyx-fault', `【Apyx 脱锚执行自动恢复已阻止】${reason}`);
}

export function initAutoResumeFromDisk(eng: ExecEngineHost): void {
  const raw = eng.store.getRuntimeIntentRaw();
  if (!raw) return;
  const parsed = parseApyxExecRuntimeIntent(raw);
  if (!parsed.ok) {
    eng.blockAutoResume(null, `持久化运行意图损坏（${parsed.error}），已清空并保持停止`);
    return;
  }
  const intent = parsed.intent;
  if (eng.haltReason !== null) {
    eng.blockAutoResume(intent, `存在未清除的熔断停机原因，已拒绝自动恢复：${eng.haltReason}`);
    return;
  }
  if (intent.configRevision !== eng.configState.revision) {
    eng.blockAutoResume(intent, `参数版本已变更（重启前 v${intent.configRevision}，当前 v${eng.configState.revision}），请核对后手动启动`);
    return;
  }
  if (intent.mode === 'live') {
    if (eng.walletError || !eng.wallet) {
      eng.blockAutoResume(intent, `磁盘热钱包不可用或已移除（${eng.walletError ?? '未录入'}），已拒绝自动恢复实盘`);
      return;
    }
    if (!eng.walletFingerprintMatches(intent.walletFingerprint)) {
      eng.blockAutoResume(intent, '热钱包或 Vault 金库身份已变更，已拒绝自动恢复实盘');
      return;
    }
    if (
      eng.wallet.mode === 'vault'
      && (!walletExpectedOwner(eng.wallet) || !walletExpectedCodeHash(eng.wallet) || !walletVaultDomain(eng.wallet))
    ) {
      eng.blockAutoResume(intent, '通用代理金库缺少冷钱包 Owner、代码指纹或自定义 EIP-712 域配置，无法自动恢复实盘');
      return;
    }
    if (!eng.hedger.configured() || !eng.binanceBinding || hedgeAccountKey(eng.binanceBinding) !== intent.binanceAccountKey) {
      eng.blockAutoResume(intent, 'Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
      return;
    }
  }
  const at = eng.now();
  // #14 P2-3：停机/断线超期 TTL 门禁（drainedAt 优先，异常崩溃回退心跳 updatedAt），防长时间离线后盲目挂旧策略实盘
  const refAt = intent.drainedAt ?? intent.updatedAt;
  const downtimeMs = Math.max(0, at - refAt);
  if (downtimeMs > eng.runtimeIntentMaxDowntimeMs) {
    eng.blockAutoResume(
      intent,
      `停机距今已超 ${Math.round(downtimeMs / 60_000)} 分钟（上限 ${Math.round(eng.runtimeIntentMaxDowntimeMs / 60_000)} 分钟），已拒绝自动恢复，请核对市场后手动启动`,
    );
    return;
  }
  // #14 P2-3：持久化跨进程滑动窗口重启/崩溃计数上限，防 OOM/异常崩溃无限循环自动拉起
  const recentRestarts = readAutoResumeCrashHistory(eng, at);
  if (recentRestarts.length >= eng.crashResumeMaxCount) {
    saveAutoResumeCrashHistory(eng, recentRestarts);
    eng.blockAutoResume(
      intent,
      `最近 ${Math.round(eng.crashResumeWindowMs / 60_000)} 分钟内已连续触发 ${recentRestarts.length} 次重启自动恢复（达上限 ${eng.crashResumeMaxCount} 次），疑似崩溃循环，已阻断自动恢复`,
    );
    return;
  }
  saveAutoResumeCrashHistory(eng, [...recentRestarts, at]);

  eng.pendingAutoResume = {
    intent,
    createdAt: at,
    attempts: 0,
    nextAttemptAt: 0,
    lastError: null,
  };
  eng.autoResumeView = {
    state: 'pending',
    targetStatus: intent.desiredStatus,
    targetMode: intent.mode,
    message: `服务重启后正在核验并自动恢复${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}`,
    at,
    attempts: 0,
    lastError: null,
  };
}

export async function tryAutoResume(eng: ExecEngineHost, parentSignal: AbortSignal): Promise<void> {
  const initial = eng.pendingAutoResume;
  if (!initial || initial.canceled || eng.closed || eng.draining || eng.loopStopCtrl.signal.aborted || parentSignal.aborted) return;
  if (eng.now() < initial.nextAttemptAt) return;

  await eng.enqueueLifecycle(async () => {
    const pending = eng.pendingAutoResume;
    if (!pending || pending.canceled || eng.closed || eng.draining || eng.loopStopCtrl.signal.aborted || parentSignal.aborted) return;
    if (eng.now() < pending.nextAttemptAt) return;
    if (eng.status !== 'stopped') {
      eng.pendingAutoResume = null;
      return;
    }

    const attemptEpoch = eng.controlEpoch;
    const attemptWalletEpoch = eng.walletEpoch;
    const intent = pending.intent;
    const stillValid = (): boolean => !eng.closed
      && !eng.draining
      && !eng.loopStopCtrl.signal.aborted
      && !parentSignal.aborted
      && eng.pendingAutoResume === pending
      && !pending.canceled
      && eng.status === 'stopped'
      && eng.controlEpoch === attemptEpoch
      && eng.walletEpoch === attemptWalletEpoch;

    const failDeterministic = (reason: string): void => {
      if (!stillValid()) return;
      eng.blockAutoResume(intent, reason, pending.attempts + 1);
    };

    const deferTransient = (reason: string): void => {
      if (!stillValid()) return;
      pending.attempts += 1;
      pending.lastError = reason;
      const nowMs = eng.now();
      if (pending.attempts >= eng.autoResumeMaxAttempts || nowMs - pending.createdAt >= eng.autoResumeMaxWaitMs) {
        eng.blockAutoResume(intent, `重启自动恢复重试超限（已重试 ${pending.attempts} 次）：${reason}`, pending.attempts);
        return;
      }
      const delay = eng.autoResumeBackoffMs[Math.min(pending.attempts - 1, eng.autoResumeBackoffMs.length - 1)]!;
      pending.nextAttemptAt = nowMs + delay;
      eng.autoResumeView = {
        state: 'pending',
        targetStatus: intent.desiredStatus,
        targetMode: intent.mode,
        message: `等待重启自动恢复${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}（第 ${pending.attempts} 次核验未就绪，稍后自动重试）`,
        at: nowMs,
        attempts: pending.attempts,
        lastError: reason,
      };
    };

    if (eng.haltReason !== null) {
      failDeterministic(`存在未清除的熔断停机原因：${eng.haltReason}`);
      return;
    }
    if (intent.configRevision !== eng.configState.revision) {
      failDeterministic(`等待恢复期间参数版本已变更（原 v${intent.configRevision}，当前 v${eng.configState.revision}），请核对后手动启动`);
      return;
    }

    let resumeClaimToken: symbol | null = null;
    let resumeClaimAccountKey: string | null = null;
    let resumeClaimCommitted = false;
    try {
      if (intent.mode === 'live') {
        const attemptCtrl = new AbortController();
        eng.autoResumeAttemptCtrl = attemptCtrl;
        try {
          // #14 P3-3：bootSignal 与 preflightSignal 解耦，避免 recoverOnBoot 耗时耗尽后续钱包/Binance/L205 预检超时预算
          const bootSignal = anySignal([parentSignal, eng.ioStopCtrl.signal, eng.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);
          if (!eng.bootRecovered) {
            await eng.recoverOnBoot(bootSignal);
            if (eng.haltReason !== null) return;
            if (!stillValid()) return;
            if (!eng.bootRecovered) {
              deferTransient(eng.bootRecoveryError ?? '冷启动核对尚未完成');
              return;
            }
          }
          const preflightSignal = anySignal([parentSignal, eng.ioStopCtrl.signal, eng.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);

          if (!eng.wallet || eng.walletError) {
            failDeterministic(`热钱包不可用或已移除：${eng.walletError ?? '未录入'}`);
            return;
          }
          try {
            eng.verifyDiskWalletForLive();
          } catch (err) {
            if (eng.autoResumeView.state !== 'blocked') {
              eng.blockAutoResume(intent, err instanceof Error ? err.message : '磁盘热钱包校验失败（L207）', pending.attempts + 1);
            }
            return;
          }
          if (!eng.walletFingerprintMatches(intent.walletFingerprint)) {
            failDeterministic('热钱包或 Vault 金库身份已变更，已拒绝自动恢复实盘');
            return;
          }
          if (!eng.hedger.configured() || !eng.binanceBinding || hedgeAccountKey(eng.binanceBinding) !== intent.binanceAccountKey) {
            failDeterministic('Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
            return;
          }

          // P1-7：自动恢复异步预检前同步登记进程级 L205 占号锁，消除并发 tryAutoResume/start TOCTOU
          const resumeKey = hedgeAccountKey(eng.binanceBinding);
          const resumeQuotaUsd = eng.configState.config.maxTotalUsdc * eng.configState.config.hedgeRatio;
          if (eng.l205Coordinator && resumeKey) {
            const claim = eng.l205Coordinator.beginActivation(
              'cow',
              resumeKey,
              eng.l205ExternalChecks(),
              Number.isFinite(resumeQuotaUsd) && resumeQuotaUsd > 0 ? resumeQuotaUsd : null,
            );
            if (!claim.ok) {
              eng.l205BlockedReason = claim.reason;
              failDeterministic(claim.reason);
              return;
            }
            resumeClaimToken = claim.token;
            resumeClaimAccountKey = resumeKey;
          }

          const activeLivePos = eng.store.listActivePositions('live');
          const hasActiveLivePos = activeLivePos.length > 0;
          const attention = activeLivePos.filter(p => p.status === 'attention');
          if (attention.length > 0) {
            failDeterministic(`存在 ${attention.length} 笔待人工核对的异常持仓，已拒绝自动恢复实盘`);
            return;
          }
          if (eng.store.hasAttentionKyberOrder('live')) {
            failDeterministic('存在待人工核对的异常 KyberSwap 挂单，已拒绝自动恢复实盘');
            return;
          }
          const activeLiveKyber = eng.store.listActiveKyberOrders('live');
          const modeNow = eng.walletMode();
          const tradeAddr = eng.tradingAddress();
          if (modeNow && tradeAddr) {
            const foreignPos = activeLivePos.filter(p => p.walletMode !== modeNow || p.tradingAddress?.toLowerCase() !== tradeAddr);
            if (foreignPos.length > 0) {
              failDeterministic(`存在 ${foreignPos.length} 笔属于其他交易钱包的未平仓实盘持仓`);
              return;
            }
            const foreignOrders = eng.store.listTrackingCowOrders('live').filter(o => o.walletMode !== modeNow || lower(o.owner) !== tradeAddr);
            if (foreignOrders.length > 0) {
              failDeterministic(`存在 ${foreignOrders.length} 笔属于其他交易钱包的未结实盘 CoW 挂单`);
              return;
            }
            const foreignKyberOrders = activeLiveKyber.filter(
              o => o.walletMode !== modeNow
                || lower(o.owner) !== tradeAddr
                || (o.vaultAddress !== null && lower(o.vaultAddress) !== tradeAddr),
            );
            if (foreignKyberOrders.length > 0) {
              failDeterministic(`存在 ${foreignKyberOrders.length} 笔属于其他交易钱包的未结实盘 Kyber 挂单`);
              return;
            }
          }
          const key = hedgeAccountKey(eng.binanceBinding);
          if (activeLivePos.some(pos => !key || pos.binanceAccountKey !== key)) {
            failDeterministic('未结持仓的原 Binance 账户缺失或与当前配置不符');
            return;
          }
          if (eng.store.listTrackingCowOrders('live').some(o => o.side === 'buy_apx' && (!key || o.binanceAccountKey !== key))) {
            failDeterministic('未结 CoW 买单的原 Binance 对冲账户缺失或与当前配置不符');
            return;
          }
          if (activeLiveKyber.some(o => o.side === 'buy' && (!key || o.binanceAccountKey !== key))) {
            failDeterministic('未结 KyberSwap 买单的原 Binance 对冲账户缺失或与当前配置不符');
            return;
          }
          if (eng.store.listUnsettledHedges().some(h => h.mode === 'live')) {
            deferTransient('仍有在途 STRC 对冲委托尚未结清');
            return;
          }

          const beforeAppliedSeq = eng.walletPollAppliedSeq;
          const walletState = await eng.refreshWalletOnchainState(preflightSignal, true);
          if (eng.haltReason !== null) return;
          if (!stillValid()) return;
          if ((!walletState && eng.walletPollAppliedSeq <= beforeAppliedSeq) || !eng.onchainWallet || eng.onchainWalletError) {
            deferTransient(`无法核对以太坊主网钱包状态：${eng.onchainWalletError ?? '节点不可用'}`);
            return;
          }

          if (eng.wallet.mode === 'vault') {
            const pendingUnlocated = eng.store.unlocatedDeploys(walletOperatorAddress(eng.wallet), 1)[0];
            if (pendingUnlocated) {
              failDeterministic(`旧金库部署 ${pendingUnlocated.txHash} 的原发送者或 nonce 尚待核实，请核验后再手动启动实盘`);
              return;
            }
            const v = eng.onchainVault;
            if (!v) {
              deferTransient('尚未读到通用金库合约链上状态');
              return;
            }
            if (!v.codeVerified && !v.codeHashMismatch && !v.codeMissing && !v.stateReadUnauthorized && Boolean(v.error)) {
              deferTransient(v.error!);
              return;
            }
            const vIssue = vaultIdentityError(v, walletExpectedOwner(eng.wallet));
            if (vIssue) {
              if (vIssue.status === 502) {
                deferTransient(vIssue.message);
                return;
              }
              failDeterministic(vIssue.message);
              return;
            }
            if (v.error) {
              deferTransient(`读取通用金库状态失败：${v.error}`);
              return;
            }
            if (v.paused !== false) {
              failDeterministic('金库当前处于链上暂停状态（paused=true），需冷钱包 Owner 执行 unpause');
              return;
            }
            if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) {
              failDeterministic('金库 orderEpoch 无效（须 > 0）');
              return;
            }
            if (v.maxBuyPriceRaw === null || BigInt(v.maxBuyPriceRaw) <= 0n) {
              failDeterministic('金库静态买价上限 maxBuyPrice 为 0，当前禁止挂买单');
              return;
            }
            if (v.maxOrderDuration === null || v.maxOrderDuration < 60) {
              failDeterministic(`金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration ?? '未知'}s）低于 60s 最低要求`);
              return;
            }
            if (eng.configState.config.orderTtlSec > v.maxOrderDuration) {
              failDeterministic(`配置 orderTtlSec（${eng.configState.config.orderTtlSec}s）超出金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`);
              return;
            }
            if (eng.configState.config.kyberEnabled && eng.configState.config.kyberSharePct > 0) {
              if (!eng.isVaultKyberGuardValid(v)) {
                failDeterministic('已启用 KyberSwap DSLO 通道，但当前绑定的金库不是支持 DSLO 的 v3 金库或协议护栏不匹配');
                return;
              }
            }
            if (eng.configState.config.apyUsdEnabled) {
              if (v.vaultVersion !== 3 || !v.secondaryBaseMatches || lower(v.secondaryBaseToken ?? '') !== lower(APYX_CONTRACTS.apyUsd)) {
                failDeterministic('已启用 apyUSD/USDC 接针，但当前金库未配置 apyUSD 次标的（需升级至 v3 金库）');
                return;
              }
              if (!v.secondaryMaxBuyPriceRaw || BigInt(v.secondaryMaxBuyPriceRaw) <= 0n) {
                failDeterministic('已启用 apyUSD/USDC 接针，但金库 secondaryMaxBuyPrice 为 0（需由冷钱包 Owner 配置）');
                return;
              }
            }
          } else if (eng.configState.config.kyberEnabled && eng.configState.config.kyberSharePct > 0) {
            failDeterministic('已启用 KyberSwap DSLO 通道，但当前未绑定支持 DSLO 的 v3 通用金库');
            return;
          }

          try {
            await eng.hedger.readRules(preflightSignal, true);
            await eng.hedger.readBook(preflightSignal, eng.configState.config.maxStrcStaleSec * 1000);
          } catch (error) {
            if (!stillValid()) return;
            deferTransient(`Binance STRCUSDT 预检失败：${sanitizeExecError(error)}`);
            return;
          }
          if (!stillValid()) return;

          await eng.refreshL205Status(preflightSignal, true);
          if (!stillValid()) return;
          if (eng.l205BlockedReason) {
            if (eng.l205BlockedReason.startsWith('L205 隔离核验读取失败')) {
              deferTransient(eng.l205BlockedReason);
            } else {
              failDeterministic(eng.l205BlockedReason);
            }
            return;
          }

          // P0-1：显式按 intent.mode 查当日已实现亏损，禁止误读重启默认 observe 账本
          const dailyLoss = eng.dailyLossReason(eng.now(), eng.configState.config, intent.mode);
          if (dailyLoss) {
            failDeterministic(dailyLoss);
            return;
          }

          // P1-1 + #14 P3-3：存在活跃实盘持仓时允许恢复 running（保障自动退出与平空保护）；
          // 无活跃持仓时额外预检 cappedCr / 保守锚（CR 跌破安全下限确定性阻断，预言机暂不可用瞬态退避）以及确定性资金/授权/Gas 缺口。
          if (intent.desiredStatus === 'running' && !hasActiveLivePos) {
            const cfg = eng.configState.config;
            const snap = eng.getMonitorSnapshot();
            if (snap.protocol.cappedCr !== null && snap.protocol.cappedCr < cfg.minCappedCr) {
              failDeterministic(`链上 Capped CR（${snap.protocol.cappedCr.toFixed(4)}）跌破安全下限 ${cfg.minCappedCr.toFixed(4)}，拒绝自动恢复实盘`);
              return;
            }
            const snapAttempted = snap.sources.rpc.at !== null
              || snap.protocol.cappedCr !== null
              || (snap.sources.rpc.error !== null && snap.sources.rpc.error !== '尚未采集');
            if (snapAttempted) {
              if (!snap.sources.rpc.ok || snap.protocol.cappedCr === null) {
                deferTransient('以太坊主网监控快照或 Capped CR 预言机尚未就绪');
                return;
              }
              const bookNow = eng.hedger.lastBook();
              const strcMid = bookNow ? (Number(bookNow.bid) + Number(bookNow.ask)) / 2 : null;
              const anchorPre = eng.computeAnchorForSnapshot(snap, strcMid, cfg.minCappedCr, eng.now(), bookNow !== null);
              if (!anchorPre.ok || anchorPre.anchorCr === null) {
                deferTransient(anchorPre.reason ?? 'Capped CR 保守锚预检未就绪');
                return;
              }
            }
            const gasIssues = eng.buyGasBlockers(eng.onchainWallet, modeNow, cfg.minEthGas);
            if (gasIssues.length > 0) {
              failDeterministic(gasIssues[0]!);
              return;
            }
            const usdcRaw = BigInt(eng.onchainWallet.usdcBalanceRaw);
            const cowAllowRaw = BigInt(eng.onchainWallet.usdcAllowanceRaw);
            const kyberAllowRaw = BigInt(eng.onchainWallet.kyberUsdcAllowanceRaw ?? '0');
            const usdc = scaleBigInt(usdcRaw, APYX_DECIMALS.usdc, 2);
            const allowUsdc = scaleBigInt(cowAllowRaw, APYX_DECIMALS.usdc, 2);
            const kyberAllowUsdc = scaleBigInt(kyberAllowRaw, APYX_DECIMALS.usdc, 2);
            const tierReq = eng.computeMinBuyTierRequirements(cfg);
            const fundPrefix = modeNow === 'vault' ? 'Vault 金库' : '热钱包';
            if (tierReq.hasEnabledTier && usdcRaw < tierReq.minCombinedRaw) {
              failDeterministic(`${fundPrefix} USDC 余额（$${usdc.toFixed(2)}）低于最小单档金额 $${tierReq.minCombinedUsdc}`);
              return;
            }
            if (tierReq.minCowUsdc > 0 && cowAllowRaw < tierReq.minCowRaw) {
              failDeterministic(`${fundPrefix} USDC 对 CoW VaultRelayer 授权（$${allowUsdc.toFixed(2)}）低于最小单档金额 $${tierReq.minCowUsdc.toFixed(2)}`);
              return;
            }
            if (tierReq.minKyberUsdc > 0) {
              if (modeNow !== 'vault') {
                failDeterministic('已启用 KyberSwap DSLO 通道，但当前未绑定支持 DSLO 的 v3 通用金库');
                return;
              }
              if (kyberAllowRaw < tierReq.minKyberRaw) {
                failDeterministic(`Vault 金库 USDC 对 KyberSwap DSLO 授权（$${kyberAllowUsdc.toFixed(2)}）低于单档 Kyber 份额 $${tierReq.minKyberUsdc.toFixed(2)}`);
                return;
              }
            }
          }

          // P2-2（L091/L207）：全部网络 await 结束、切态落盘前同步复核磁盘钱包未被吊销并晋升同步占号锁
          try {
            eng.verifyDiskWalletForLive();
          } catch (err) {
            if (eng.autoResumeView.state !== 'blocked') {
              eng.blockAutoResume(intent, err instanceof Error ? err.message : '磁盘热钱包校验失败（L207）', pending.attempts + 1);
            }
            return;
          }
          if (eng.l205Coordinator && resumeClaimToken && resumeClaimAccountKey) {
            const commitResumeUsd = eng.configState.config.maxTotalUsdc * eng.configState.config.hedgeRatio;
            const committed = eng.l205Coordinator.commitActivation(
              'cow',
              resumeClaimAccountKey,
              resumeClaimToken,
              eng.l205ExternalChecks(),
              Number.isFinite(commitResumeUsd) && commitResumeUsd > 0 ? commitResumeUsd : null,
            );
            if (!committed.ok) {
              eng.l205BlockedReason = committed.reason;
              failDeterministic(committed.reason);
              return;
            }
            eng.l205ActiveToken = resumeClaimToken;
            resumeClaimCommitted = true;
          }
        } finally {
          attemptCtrl.abort();
          if (eng.autoResumeAttemptCtrl === attemptCtrl) eng.autoResumeAttemptCtrl = null;
        }
      }

      if (!stillValid()) {
        if (resumeClaimCommitted) eng.releaseL205ActiveClaim();
        return;
      }
      eng.mode = intent.mode;
      eng.status = intent.desiredStatus;
      eng.sessionSeq++;
      eng.sessionId = `apx-s-${eng.now()}-${eng.sessionSeq}`;
      eng.controlEpoch++;
      eng.haltReason = null;
      eng.blockReason = null;
      eng.consecutiveCowErrors = 0;
      eng.cowApiFrozenUntil = 0;
      eng.cowApiFreezeReason = null;
      eng.pendingAutoResume = null;
      const msg = `服务更新/重启核验通过，已自动恢复${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态（继续跟踪既有持仓退出）' : '运行'}`;
      eng.autoResumeView = {
        state: 'resumed',
        targetStatus: intent.desiredStatus,
        targetMode: intent.mode,
        message: msg,
        at: eng.now(),
        attempts: pending.attempts + 1,
        lastError: null,
      };
      eng.persistRuntimeIntent(intent.desiredStatus);
      eng.onWakeFeed?.();
      eng.onAlert?.('apyx-progress', `【Apyx 脱锚执行已自动恢复】${msg}`);
    } finally {
      if (!resumeClaimCommitted && eng.l205Coordinator && resumeClaimToken) {
        eng.l205Coordinator.releaseActivation('cow', resumeClaimToken);
      }
    }
  });
}

// ---- 状态视图与历史查询 ----

export function binanceExposureIssue(eng: ExecEngineHost, positions: ApyxPositionRecord[]): string | null {
  const key = hedgeAccountKey(eng.binanceBinding);
  if (positions.some(pos => !key || pos.binanceAccountKey !== key)) return '未结持仓的原 Binance 账户缺失或与当前配置不符';
  if (eng.store.listTrackingCowOrders('live').some(o => o.side === 'buy_apx' && (!key || o.binanceAccountKey !== key))) {
    return '未结 CoW 买单的原 Binance 对冲账户缺失或与当前配置不符';
  }
  if (eng.store.listActiveKyberOrders('live').some(o => o.side === 'buy' && (!key || o.binanceAccountKey !== key))) {
    return '未结 KyberSwap 买单的原 Binance 对冲账户缺失或与当前配置不符';
  }
  if (eng.store.listUnsettledHedges().some(h => h.mode === 'live')) {
    return '仍有在途 STRC 委托，须按原 Binance 账户核清后再开新单';
  }
  return null;
}

export function buyGasBlockers(eng: ExecEngineHost, wallet: ApyxOnchainWalletState, mode: ApyxWalletMode | null, minEthGas: number): string[] {
  const wei = BigInt(wallet.ethWei);
  const eth = scaleBigInt(wei, 18, 6);
  const blockers: string[] = [];
  if (eth < minEthGas) {
    blockers.push(`${mode === 'vault' ? 'Vault Operator' : '热钱包'} ETH 余额（${eth.toFixed(4)}）低于警戒线 ${minEthGas} ETH`);
  }
  if (mode === 'vault' && eng.lastVaultCancelFailEthWei !== null && wei <= BigInt(eng.lastVaultCancelFailEthWei)) {
    blockers.push('Vault 上次链上撤单因 Operator ETH Gas 不足或费用超限失败，已冻结新买单直至补充 ETH');
  }
  return blockers;
}

export function computeLiveBlockers(eng: ExecEngineHost): string[] {
  const blockers: string[] = [];
  if (!eng.bootRecovered) blockers.push(eng.bootRecoveryError ?? '冷启动恢复尚未完成');
  const mode = eng.walletMode();
  const opAddr = eng.operatorAddress();
  const tradeAddr = eng.tradingAddress();
  if (!mode || !opAddr || !tradeAddr || !eng.wallet) blockers.push('尚未录入以太坊主网专用热钱包');
  if (eng.walletError) blockers.push(eng.walletError);
  if (!eng.hedger.configured()) blockers.push('未配置 oil 的 Binance 执行账户（需先在配置启用 Binance 执行账户）');
  if (eng.l205BlockedReason) blockers.push(eng.l205BlockedReason);

  const activeLivePos = eng.store.listActivePositions('live');
  const bindingIssue = eng.binanceExposureIssue(activeLivePos);
  if (bindingIssue && bindingIssue !== eng.l205BlockedReason) blockers.push(bindingIssue);
  const attention = activeLivePos.filter(p => p.status === 'attention');
  if (attention.length > 0) blockers.push(`存在 ${attention.length} 笔待人工核对的异常持仓`);
  if (eng.store.hasAttentionKyberOrder('live')) {
    blockers.push('存在待人工核对的异常 KyberSwap 挂单');
  }
  if (opAddr) {
    // P1-D23（L213）：对齐 tryAutoResume，未定位历史部署同样阻断手动启动实盘（防止急停/撤单链路 409 瘫痪）
    const pendingUnlocated = eng.store.unlocatedDeploys(opAddr, 1)[0];
    if (pendingUnlocated) {
      blockers.push(`旧金库部署 ${pendingUnlocated.txHash} 的原发送者或 nonce 尚待核实，请更换可读取原交易的主网 RPC 后重试`);
    }
  }
  if (mode && tradeAddr) {
    const foreignPos = activeLivePos.filter(p => p.walletMode !== mode || p.tradingAddress?.toLowerCase() !== tradeAddr);
    if (foreignPos.length > 0) blockers.push(`存在 ${foreignPos.length} 笔属于其他交易钱包的未平仓实盘持仓，请先结清或切回原钱包`);
    const foreignOrders = eng.store.listTrackingCowOrders('live').filter(o => o.walletMode !== mode || lower(o.owner) !== tradeAddr);
    if (foreignOrders.length > 0) blockers.push(`存在 ${foreignOrders.length} 笔属于其他交易钱包的未结实盘 CoW 挂单，请等其到期结清后再启动`);
    const foreignKyberOrders = eng.store.listActiveKyberOrders('live').filter(
      o => o.walletMode !== mode
        || lower(o.owner) !== tradeAddr
        || (o.vaultAddress !== null && lower(o.vaultAddress) !== tradeAddr),
    );
    if (foreignKyberOrders.length > 0) blockers.push(`存在 ${foreignKyberOrders.length} 笔属于其他交易钱包的未结实盘 Kyber 挂单，请等其硬撤或到期结清后再启动`);
  }

  const cfg = eng.configState.config;
  if ((eng.onchainWallet || opAddr) && eng.onchainWalletError) {
    blockers.push(`执行钱包主网 RPC 读取失败：${eng.onchainWalletError}`);
  }
  if (eng.onchainWallet) {
    const usdcRaw = BigInt(eng.onchainWallet.usdcBalanceRaw);
    const cowAllowRaw = BigInt(eng.onchainWallet.usdcAllowanceRaw);
    const kyberAllowRaw = BigInt(eng.onchainWallet.kyberUsdcAllowanceRaw ?? '0');
    const usdc = scaleBigInt(usdcRaw, APYX_DECIMALS.usdc, 2);
    const allowUsdc = scaleBigInt(cowAllowRaw, APYX_DECIMALS.usdc, 2);
    const kyberAllowUsdc = scaleBigInt(kyberAllowRaw, APYX_DECIMALS.usdc, 2);
    const tierReq = eng.computeMinBuyTierRequirements(cfg);
    const fundPrefix = mode === 'vault' ? 'Vault 金库' : '热钱包';
    blockers.push(...eng.buyGasBlockers(eng.onchainWallet, mode, cfg.minEthGas));
    if (tierReq.hasEnabledTier && usdcRaw < tierReq.minCombinedRaw) {
      blockers.push(`${fundPrefix} USDC 余额（$${usdc.toFixed(2)}）低于最小单档金额 $${tierReq.minCombinedUsdc}`);
    }
    if (tierReq.minCowUsdc > 0 && cowAllowRaw < tierReq.minCowRaw) {
      blockers.push(`${fundPrefix} USDC 对 CoW VaultRelayer 授权（$${allowUsdc.toFixed(2)}）低于最小 CoW 单档份额 $${tierReq.minCowUsdc.toFixed(2)}${mode === 'vault' ? '（请由冷钱包 Owner 在链上授权）' : ''}`);
    }
    if ((tierReq.minKyberUsdc > 0 || (cfg.kyberEnabled && cfg.kyberSharePct > 0)) && mode !== 'vault') {
      blockers.push('已启用 KyberSwap DSLO 通道，但当前绑定的不是支持 DSLO 的 v3 通用金库');
    }
    if (mode === 'vault') {
      const v = eng.onchainVault;
      if (!v) {
        blockers.push('尚未读到通用金库合约链上状态');
      } else {
        const issue = vaultIdentityError(v, eng.wallet ? walletExpectedOwner(eng.wallet) : null);
        if (issue) {
          blockers.push(issue.message);
        } else if (v.error) {
          blockers.push(`读取通用金库状态失败：${v.error}`);
        }
        if (!v.error) {
          if (v.paused !== false) blockers.push('金库当前处于链上暂停状态（paused=true），需冷钱包 Owner 执行 unpause');
          if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) blockers.push('金库 orderEpoch 无效（须 > 0）');
          if (v.maxBuyPriceRaw === null || BigInt(v.maxBuyPriceRaw) <= 0n) blockers.push('金库静态买价上限 maxBuyPrice 为 0，当前禁止挂买单');
          if (v.maxOrderDuration === null || v.maxOrderDuration < 60) {
            blockers.push(`金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration ?? '未知'}s）低于 60s 最低要求`);
          }
          if (v.maxOrderDuration !== null && cfg.orderTtlSec > v.maxOrderDuration) {
            blockers.push(`配置 orderTtlSec（${cfg.orderTtlSec}s）超出金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`);
          }
          if (cfg.kyberEnabled && cfg.kyberSharePct > 0) {
            if (!eng.isVaultKyberGuardValid(v)) {
              blockers.push('已启用 KyberSwap DSLO 通道，但当前绑定的金库不是支持 DSLO 的 v3 金库（可关闭 Kyber 通道或升级金库）');
            } else if (tierReq.minKyberUsdc > 0 && kyberAllowRaw < tierReq.minKyberRaw) {
              blockers.push(`Vault 金库 USDC 对 KyberSwap DSLO 授权（$${kyberAllowUsdc.toFixed(2)}）低于单档 Kyber 份额 $${tierReq.minKyberUsdc.toFixed(2)}（请由冷钱包 Owner 通过 approveSpender 授权）`);
            }
          }
          if (cfg.apyUsdEnabled) {
            if (v.vaultVersion !== 3 || !v.secondaryBaseMatches || lower(v.secondaryBaseToken ?? '') !== lower(APYX_CONTRACTS.apyUsd)) {
              blockers.push('已启用 apyUSD/USDC 接针，但当前金库未配置 apyUSD 次标的（需升级至 v3 金库）');
            } else if (!v.secondaryMaxBuyPriceRaw || BigInt(v.secondaryMaxBuyPriceRaw) <= 0n) {
              blockers.push('已启用 apyUSD/USDC 接针，但金库 secondaryMaxBuyPrice 为 0（需由冷钱包 Owner 配置）');
            }
          }
        }
      }
    }
  } else if (opAddr && !eng.onchainWalletError) {
    blockers.push('尚未读到热钱包主网链上状态');
  }
  return blockers;
}

export function overviewState(eng: ExecEngineHost) {
  return {
    status: eng.status,
    mode: eng.mode,
    wallet: {
      pendingApproves: eng.store.listPendingApproveTxs(),
      pendingVaultTxs: eng.store.listPendingVaultTxs(),
    },
    activePositions: eng.store.listActivePositions(),
    activeOrders: eng.store.listTrackingCowOrders(),
    activeKyberOrders: eng.store.listActiveKyberOrders(),
  };
}

export function stateView(eng: ExecEngineHost, options: { touch?: boolean } = {}): ApyxExecStateView {
  const snap = eng.getMonitorSnapshot();
  const cfg = eng.configState.config;
  const t = eng.now();
  if (options.touch) eng.lastViewedAt = t;
  const rawBook = eng.hedger.lastBook();
  // L049：禁止在 stateView() 静默展示已超期的 Binance 盘口与陈旧锚价；实盘运行/暂停态禁止回退监控公开报价
  const book = rawBook && t - rawBook.receivedAt <= cfg.maxStrcStaleSec * 1000 ? rawBook : null;
  const isLiveActive = eng.mode === 'live' && (eng.status === 'running' || eng.status === 'paused');
  const strcRefPrice = book
    ? (Number(book.bid) + Number(book.ask)) / 2
    : (isLiveActive ? null : (snap.sources.strc.ok ? snap.strc.markPrice : null));
  const strcSource = book
    ? 'binance_connector'
    : (isLiveActive ? (rawBook ? 'stale' : 'none') : (snap.sources.strc.ok ? snap.strc.source : 'none'));
  const anchor = eng.computeAnchorForSnapshot(snap, strcRefPrice, cfg.minCappedCr, t, book !== null);
  const effectiveHedgeRatio = eng.effectiveHedgeRatioForSnapshot(snap, cfg, anchor.liveEstimatedCr);
  const drops = eng.computeStrcDrops();
  const activeOrders = eng.store.listTrackingCowOrders();
  const activeKyberOrders = eng.store.listActiveKyberOrders();
  const kyberDust = eng.store.listKyberDust(eng.kyberDustWalletAddress());
  const activePositions = eng.store.listActivePositions();
  const rules = eng.hedger.lastRules();

  const walletMode = eng.walletMode();
  const opAddr = eng.operatorAddress();
  const tradeAddr = eng.tradingAddress();
  const vaultAddr = eng.vaultAddress();
  const effectiveMaxBuy1e8 = walletMode === 'vault'
    && eng.onchainVault
    && !eng.onchainVault.error
    && eng.onchainVault.maxBuyPriceRaw !== null
    ? BigInt(eng.onchainVault.maxBuyPriceRaw)
    : null;
  const effectiveSecondaryMaxBuy1e8 = walletMode === 'vault'
    && eng.onchainVault
    && !eng.onchainVault.error
    && eng.onchainVault.vaultVersion === 3
    && eng.onchainVault.secondaryBaseMatches
    && eng.onchainVault.secondaryMaxBuyPriceRaw
    ? BigInt(eng.onchainVault.secondaryMaxBuyPriceRaw)
    : null;

  const buildTierPreview = (
    baseAsset: ApyxBaseAsset,
    tier: ApyxExecConfig['tiers'][number],
    idx: number,
  ): ApyxTierPreview => {
    const isApy = baseAsset === 'apyUSD';
    const apyRate = isApy ? validSaneVaultRate(snap.protocol.apyVaultRate) : null;
    const navUsd = anchor.ok && anchor.anchorCr !== null
      ? (isApy ? (apyRate !== null ? computeApyFullNavUsd(anchor.anchorCr, apyRate) : null) : anchor.anchorCr)
      : null;
    const rawLimit = navUsd !== null ? navUsd * (1 - tier.discountPct / 100) : null;
    const limitPriceUsd = rawLimit !== null
      ? (walletMode === 'vault' ? Math.floor(rawLimit * 1e8) / 1e8 : Math.round(rawLimit * 1e6) / 1e6)
      : null;
    const estApxQty = limitPriceUsd && limitPriceUsd > 0 ? Math.round((tier.amountUsdc / limitPriceUsd) * 100) / 100 : null;
    const split = splitTierAmounts(tier.amountUsdc, cfg);
    let estStrcQty: string | null = null;
    let estStrcNotionalUsd: number | null = null;
    let hedgeable = true;
    let hedgeBlockReason: string | null = null;
    if (limitPriceUsd && anchor.anchorCr && strcRefPrice && strcRefPrice > 0) {
      if (rules) {
        const chk = eng.hedger.checkTierHedgeable({
          amountUsdc: tier.amountUsdc,
          limitPriceUsd,
          anchorCr: anchor.anchorCr,
          hedgeRatio: effectiveHedgeRatio,
          strcRefPrice: strcRefPrice.toFixed(4),
          rules,
          baseAsset,
          apyVaultRate: apyRate,
        });
        estStrcQty = chk.qty;
        estStrcNotionalUsd = Math.round(chk.notionalUsd * 100) / 100;
        hedgeable = chk.ok;
        hedgeBlockReason = chk.reason;
      } else if (!isApy || apyRate) {
        const estBaseRaw = BigInt(Math.round((tier.amountUsdc / limitPriceUsd) * 1e6)) * 10n ** 12n;
        const comp = computeStrcHedgeQtyForAsset({
          baseAsset,
          filledQtyRaw: estBaseRaw,
          anchorCr: anchor.anchorCr,
          apyVaultRate: apyRate,
          hedgeRatio: effectiveHedgeRatio,
          strcRefPrice: strcRefPrice.toFixed(4),
          qtyStep: '0.01',
        });
        estStrcQty = comp.qty;
        estStrcNotionalUsd = Math.round(comp.targetNotionalUsd * 100) / 100;
      }
    }
    const maxBuy1e8 = isApy ? effectiveSecondaryMaxBuy1e8 : effectiveMaxBuy1e8;
    let vaultAllowed = true;
    let vaultBlockReason: string | null = null;
    if (walletMode === 'vault') {
      const v = eng.onchainVault;
      if (!v) {
        vaultAllowed = false;
        vaultBlockReason = '尚未读到金库链上状态';
      } else if (vaultIdentityError(v, eng.wallet ? walletExpectedOwner(eng.wallet) : null)) {
        vaultAllowed = false;
        vaultBlockReason = '金库合约或冷热分权校验未通过';
      } else if (v.error) {
        vaultAllowed = false;
        vaultBlockReason = `读取金库状态失败：${v.error}`;
      } else if (v.paused !== false) {
        vaultAllowed = false;
        vaultBlockReason = '金库当前处于链上暂停状态';
      } else if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) {
        vaultAllowed = false;
        vaultBlockReason = '金库 orderEpoch 无效';
      } else if (isApy && (v.vaultVersion !== 3 || !v.secondaryBaseMatches)) {
        vaultAllowed = false;
        vaultBlockReason = '当前金库不是支持 apyUSD 的 v3 金库';
      } else if (maxBuy1e8 === null || maxBuy1e8 <= 0n) {
        vaultAllowed = false;
        vaultBlockReason = `金库 ${baseAsset} 静态买价上限为 0 或未就绪`;
      } else if (limitPriceUsd && limitPriceUsd > 0) {
        const amounts = computeBuyOrderAmounts(tier.amountUsdc, limitPriceUsd);
        let ok = vaultBuyOrderSatisfiesGuard(amounts.sellAmountRaw, amounts.buyAmountRaw, maxBuy1e8);
        if (!ok) {
          const minBuy = (amounts.sellAmountRaw * 10n ** 20n + maxBuy1e8 - 1n) / maxBuy1e8;
          ok = minBuy > amounts.buyAmountRaw && minBuy - amounts.buyAmountRaw <= (amounts.buyAmountRaw / 100_000n) + 1n;
        }
        if (!ok) {
          vaultAllowed = false;
          vaultBlockReason = `买单限价 $${limitPriceUsd.toFixed(4)} 高于金库链上静态上限 $${(Number(maxBuy1e8) / 1e8).toFixed(4)}`;
        }
      }
    }
    const cowSlotIdx = isApy ? APY_COW_TIER_INDEX_OFFSET + idx : idx;
    const tierOrders = activeOrders
      .filter(o => o.side === 'buy_apx' && o.tierIndex === cowSlotIdx)
      .sort((a, b) => (b.validTo - a.validTo) || (b.createdAt - a.createdAt));
    const matchedOrder = tierOrders[0] ?? null;
    const rolloverOrder = tierOrders[1] ?? null;
    const kOrders = activeKyberOrders
      .filter(o => o.side === 'buy' && o.baseAsset === baseAsset && o.tierIndex === idx)
      .sort((a, b) => (b.expiredAt - a.expiredAt) || (b.createdAt - a.createdAt));
    const matchedKyber = kOrders[0] ?? null;
    return {
      tierIndex: idx,
      baseAsset,
      discountPct: tier.discountPct,
      amountUsdc: tier.amountUsdc,
      cowAmountUsdc: split.cowUsdc,
      kyberAmountUsdc: split.kyberUsdc,
      enabled: tier.enabled,
      limitPriceUsd,
      estApxQty,
      estStrcQty,
      estStrcNotionalUsd,
      hedgeable,
      hedgeBlockReason,
      vaultAllowed,
      vaultBlockReason,
      activeOrderUid: matchedOrder?.orderUid ?? null,
      activeOrderStatus: matchedOrder?.status ?? null,
      rolloverOrderUid: rolloverOrder?.orderUid ?? null,
      rolloverOrderStatus: rolloverOrder?.status ?? null,
      kyberActiveOrderHash: matchedKyber?.orderHash ?? null,
      kyberActiveOrderStatus: matchedKyber?.status ?? null,
    };
  };

  const tierPreviews: ApyxTierPreview[] = cfg.tiers.map((tier, idx) => buildTierPreview('apxUSD', tier, idx));
  const apyTierPreviews: ApyxTierPreview[] = cfg.apyUsdTiers.map((tier, idx) => buildTierPreview('apyUSD', tier, idx));

  const nowSecForView = Math.floor(t / 1000);
  const buyBudget = computeBuyLadderBudget(
    activeOrders.filter(o => o.side === 'buy_apx'),
    cfg,
    nowSecForView,
    { mode: eng.mode, walletMode, tradingAddress: tradeAddr },
  );
  const kyberCommittedView = computeKyberCommittedUsdc(
    activeKyberOrders,
    kyberDust,
    nowSecForView,
    { scope: eng.kyberBuyScope(), refreshLeadSec: cfg.refreshLeadSec },
  );
  const activeBuyNotionalUsdc = Math.round((buyBudget.effectiveUsdc + kyberCommittedView.effectiveUsdc) * 100) / 100;
  const grossBuyNotionalUsdc = Math.round((buyBudget.grossUsdc + kyberCommittedView.liveGrossUsdc) * 100) / 100;
  const rolloverOrderCount = buyBudget.rolloverOrderCount;
  // P2-48（D1）：汇总面板严格按当前 eng.mode 隔离，避免 observe 残留仓污染实盘 summary；apyUSD 按 apyVaultRate 折算 apxUSD 等效数量
  const summaryPositions = activePositions.filter(p => p.mode === eng.mode);
  const summaryOrders = activeOrders.filter(o => o.mode === eng.mode);
  const summaryKyberOrders = activeKyberOrders.filter(o => o.mode === eng.mode);
  const heldApxRaw = summaryPositions.reduce((s, p) => {
    const rem = BigInt(p.apxQtyRaw) - BigInt(p.apxSoldRaw);
    if (rem <= 0n) return s;
    if (p.baseAsset === 'apyUSD') {
      const rate = validSaneVaultRate(snap.protocol.apyVaultRate ?? p.entryVaultRate ?? null);
      if (rate !== null) {
        return s + (rem * BigInt(Math.round(rate * 1e8))) / 100_000_000n;
      }
    }
    return s + rem;
  }, 0n);
  const heldCostUsdc = Math.round(
    summaryPositions.reduce((s, p) => s + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0) * 100,
  ) / 100;
  const activePosIdsForSummary = new Set(summaryPositions.map(p => p.id));
  const provOrderByPosSummary = new Map<string, bigint>();
  for (const o of summaryOrders) {
    if (o.side === 'buy_apx' && isActiveProvisionalFill(o) && o.positionId !== null && activePosIdsForSummary.has(o.positionId)) {
      provOrderByPosSummary.set(o.positionId, (provOrderByPosSummary.get(o.positionId) ?? 0n) + BigInt(o.sellAmountRaw));
    }
  }
  let provisionalOverlapRaw = 0n;
  for (const p of summaryPositions) {
    const overlap = provOrderByPosSummary.get(p.id) ?? 0n;
    const entryRaw = BigInt(p.entryUsdcRaw);
    if (overlap > 0n) provisionalOverlapRaw += overlap < entryRaw ? overlap : entryRaw;
  }
  const provisionalOverlapUsdc = scaleBigInt(provisionalOverlapRaw, APYX_DECIMALS.usdc, 4);
  let netShortStrcQty = '0';
  for (const p of summaryPositions) {
    const net = sub(p.hedgedStrcQty, p.unwoundStrcQty);
    if (cmp(net, '0') > 0) netShortStrcQty = add(netShortStrcQty, net);
  }
  const todayRealizedPnlUsd = Math.round(eng.store.sumTodayRealizedPnl(utcDayStart(t), eng.mode) * 100) / 100;
  const liveBlockers = eng.computeLiveBlockers();

  return {
    frozenStrc: frozenStrcOrders(eng.store),
    available: !eng.closed,
    mode: eng.mode,
    status: eng.status,
    sessionId: eng.sessionId,
    bootRecovered: eng.bootRecovered,
    bootRecoveryError: eng.bootRecoveryError,
    haltReason: eng.haltReason,
    // STRC 急跌冷却已取消，字段保留供页面与只读接口兼容，恒为 null
    cooldownUntil: null,
    cooldownReason: null,
    blockReason: eng.blockReason,
    config: cfg,
    configRevision: eng.configState.revision,
    configUpdatedAt: eng.configState.updatedAt,
    anchor: {
      ...anchor,
      strcRefPrice,
      strcSource,
      strcDrop1mPct: drops.drop1mPct,
      strcDrop5mPct: drops.drop5mPct,
      curveApxSpotSell: snap.curves.apxUsdc.spotSellPrice,
    },
    tierPreviews,
    apyTierPreviews,
    kyber: {
      enabled: cfg.kyberEnabled,
      sharePct: cfg.kyberSharePct,
      vaultReady: Boolean(eng.onchainVault && eng.onchainVault.vaultVersion === 3 && eng.onchainVault.kyberProtocolMatches && !eng.onchainVault.error),
      protocolNonce: eng.onchainVault?.protocolNonce ?? null,
      provisionalHedgeEnabled: cfg.kyberProvisionalHedgeEnabled,
      maxUnhedgedDustUsd: cfg.maxUnhedgedDustUsd,
      apiFreeze: eng.kyberChannel.apiFreezeInfo(t),
      activeOrders: activeKyberOrders,
      recentOrders: eng.store.listRecentKyberOrders(30),
      dust: kyberDust,
      activeBuyNotionalUsdc: Math.round(kyberCommittedView.effectiveUsdc * 100) / 100,
      dustUsdc: Math.round(kyberCommittedView.dustUsdc * 100) / 100,
    },
    wallet: {
      configured: Boolean(eng.wallet),
      filePresent: hasApyxWalletFile(eng.dataDir),
      invalidFilePresent: !eng.wallet && eng.walletFileInvalid && hasApyxWalletFile(eng.dataDir),
      mode: walletMode,
      address: tradeAddr,
      tradingAddress: tradeAddr,
      operatorAddress: opAddr,
      vaultAddress: vaultAddr,
      expectedCodeHash: eng.wallet ? walletExpectedCodeHash(eng.wallet) : null,
      domainName: eng.wallet ? (walletVaultDomain(eng.wallet)?.domainName ?? null) : null,
      domainVersion: eng.wallet ? (walletVaultDomain(eng.wallet)?.domainVersion ?? null) : null,
      expectedOwner: eng.wallet ? walletExpectedOwner(eng.wallet) : null,
      approveSupported: walletMode === 'eoa',
      rpcHost: walletRpcHost(eng.wallet?.rpcUrl),
      customRpc: Boolean(eng.wallet?.rpcUrl),
      error: eng.walletError,
      onchain: eng.onchainWallet,
      vault: eng.onchainVault,
      onchainError: eng.onchainWalletError,
      pendingApproves: eng.store.listPendingApproveTxs(),
      recentApproves: eng.store.listRecentApproveTxs(10),
      pendingVaultTxs: eng.store.listPendingVaultTxs(),
      recentVaultTxs: eng.store.listRecentVaultTxs(10, vaultAddr ?? undefined),
    },
    binance: {
      configured: eng.hedger.configured(),
      accountId: eng.hedger.accountId(),
      accountMode: eng.hedger.accountMode(),
      symbol: APYX_HEDGE_SYMBOL,
      rules,
      book,
      l205BlockedReason: eng.l205BlockedReason,
    },
    summary: {
      activeOrderCount: summaryOrders.length + summaryKyberOrders.length,
      activeBuyNotionalUsdc,
      grossBuyNotionalUsdc,
      rolloverOrderCount,
      openPositionCount: summaryPositions.length,
      attentionPositionCount: summaryPositions.filter(p => p.status === 'attention').length,
      heldApxUsd: Math.round(scaleBigInt(heldApxRaw, APYX_DECIMALS.apxUsd, 4) * 100) / 100,
      heldCostUsdc,
      netShortStrcQty,
      todayRealizedPnlUsd,
      remainingBudgetUsdc: Math.max(0, Math.round((cfg.maxTotalUsdc - heldCostUsdc - activeBuyNotionalUsdc + provisionalOverlapUsdc) * 100) / 100),
    },
    liveReady: liveBlockers.length === 0,
    liveBlockers,
    activeOrders,
    recentOrders: eng.store.listRecentCowOrders(30),
    activePositions,
    recentHedges: eng.store.listRecentHedges(30),
    autoResume: { ...eng.autoResumeView },
    updatedAt: eng.lastTickAt || t,
  };
}

export function dailyRealized(eng: ExecEngineHost, from: number, until: number): ApyxDailyRealized {
  return dailyRealizedView(from, until, (start, end) => eng.store.liveRealizedBetween(start, end));
}

export function historyView(eng: ExecEngineHost, options: { before: PageCursor | null; limit: number; mode: ApyxExecMode | 'all' }): {
  items: (ApyxPositionRecord & { hedges: ApyxHedgeRecord[] })[];
  nextCursor: PageCursor | null;
} {
  const page = eng.store.listClosedPositions(options);
  return {
    items: page.items.map(pos => ({
      ...pos,
      hedges: eng.store.listHedgesByPosition(pos.id),
    })),
    nextCursor: page.nextCursor,
  };
}
