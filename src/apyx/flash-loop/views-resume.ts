// Apyx 闪电循环贷状态/历史视图装配、阻塞诊断与重启安全自动恢复子模块。
import { anySignal } from '../../any-signal.mjs';
import { frozenStrcOrders } from '../strc-review.ts';
import { addressOf } from '../../aster/eip712.ts';
import type { PageCursor } from '../../contracts.ts';
import { isZero, sub } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_HEDGE_SYMBOL } from '../contracts.ts';
import { dailyRealizedView } from '../daily-realized.ts';
import type { ApyxDailyRealized } from '../daily-realized.ts';
import { hedgeAccountKey, idleAutoResumeView } from '../exec-types.ts';
import { DEFAULT_FLASH_LOOP_CONFIG, FLASH_LOOP_CONFIG_BOUNDS, parseFlashLoopRuntimeIntent, sanitizeEndpointLabel, sanitizeFlashLoopError } from '../flash-loop-types.ts';
import type { FlashLoopMode, FlashLoopRuntimeIntent } from '../flash-loop-types.ts';
import { flashLoopExpectedCodeHash, flashLoopExpectedOwner, flashLoopIdentityPrivateKey, flashLoopMarketId, flashLoopRpcHost, flashLoopVaultAddress } from '../flash-loop-wallet.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { AUTO_RESUME_ATTEMPT_TIMEOUT_MS, STRC_MAX_STALE_MS, ZERO_ADDR_LOWER, minFlashLoopEquityRaw, serializeOnchainStatus, serializeWatcherStatus } from './types.ts';
import type { FlashLoopEmergencyPauseState, FlashLoopHistoryView, FlashLoopStateView } from './types.ts';

export function persistRuntimeIntent(eng: FlashLoopEngineHost, desiredStatus: 'running' | 'paused'): void {
  const isLive = eng.mode === 'live';
  const fp = isLive ? eng.currentWalletFingerprint() : null;
  if (isLive && !fp) return;
  const hedgeEnabledAndConfirmed = isLive
    && eng.configState.config.enableBinanceHedge
    && eng.confirmedBinanceAccountKey !== null;
  const intent: FlashLoopRuntimeIntent = {
    version: 1,
    desiredStatus,
    mode: eng.mode,
    configRevision: eng.configState.revision,
    walletFingerprint: fp,
    enableBinanceHedge: isLive ? hedgeEnabledAndConfirmed : eng.configState.config.enableBinanceHedge,
    binanceAccountKey: hedgeEnabledAndConfirmed ? eng.confirmedBinanceAccountKey : null,
    updatedAt: eng.now(),
  };
  eng.store.saveRuntimeIntent(intent);
}

export function clearPendingAutoResumeAndIntent(eng: FlashLoopEngineHost, resetView = true): void {
  eng.pendingAutoResume = null;
  eng.store.clearRuntimeIntent();
  if (resetView) eng.autoResumeView = idleAutoResumeView();
}

export function clearLiveAutoResumeIfAny(eng: FlashLoopEngineHost): void {
  if (eng.pendingAutoResume?.intent.mode === 'live') {
    eng.pendingAutoResume = null;
    eng.autoResumeView = idleAutoResumeView();
  }
  const raw = eng.store.getRuntimeIntentRaw();
  if (raw) {
    const parsed = parseFlashLoopRuntimeIntent(raw);
    if (!parsed.ok || parsed.intent.mode === 'live') {
      eng.store.clearRuntimeIntent();
    }
  }
}

export function blockAutoResume(eng: FlashLoopEngineHost, intent: FlashLoopRuntimeIntent | null, reason: string, attempts = 0): void {
  eng.pendingAutoResume = null;
  try {
    eng.store.clearRuntimeIntent();
  } catch (err) {
    eng.log(`清除循环贷 runtime_intent 失败：${sanitizeFlashLoopError(err)}`);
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
  eng.log(`循环贷自动恢复已阻止：${reason}`);
  eng.onAlert?.('apyx-fault', `【Apyx 循环贷自动恢复已阻止】${reason}`);
}

export function initAutoResumeFromDisk(eng: FlashLoopEngineHost): void {
  const raw = eng.store.getRuntimeIntentRaw();
  if (!raw) return;
  const parsed = parseFlashLoopRuntimeIntent(raw);
  if (!parsed.ok) {
    eng.blockAutoResume(null, `循环贷持久化运行意图损坏（${parsed.error}），已清空并保持停止`);
    return;
  }
  const intent = parsed.intent;
  const at = eng.now();

  // P2-3：停机超时 TTL 检查（优先取 last_drained_at / last_alive_at / intent.updatedAt 中最新值）
  const parseMetaTs = (key: string): number | null => {
    const v = eng.store.getMeta(key);
    if (!v) return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const lastDrainedAt = parseMetaTs('last_drained_at');
  const lastAliveAt = parseMetaTs('last_alive_at');
  const lastKnownActiveAt = Math.max(
    lastDrainedAt ?? 0,
    lastAliveAt ?? 0,
    intent.updatedAt,
  );
  if (eng.autoResumeMaxDowntimeMs > 0 && at - lastKnownActiveAt > eng.autoResumeMaxDowntimeMs) {
    const mins = Math.round((at - lastKnownActiveAt) / 60_000);
    eng.blockAutoResume(
      intent,
      `服务停机时长已达 ${mins} 分钟（超过自动恢复 TTL 上限 ${Math.round(eng.autoResumeMaxDowntimeMs / 60_000)} 分钟），已拒绝自动恢复并保持停止`,
    );
    return;
  }

  // P2-3：持久化滑窗崩溃重启上限（防止崩溃-自动恢复无限循环）
  let recentRestarts: number[] = [];
  try {
    const rawArr = eng.store.getMeta('auto_resume_restarts');
    if (rawArr) {
      const arr = JSON.parse(rawArr) as unknown;
      if (Array.isArray(arr)) {
        recentRestarts = arr.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && at - n <= eng.autoResumeCrashWindowMs);
      }
    }
  } catch {
    recentRestarts = [];
  }
  if (recentRestarts.length >= eng.autoResumeMaxCrashesInWindow) {
    eng.store.setMeta('auto_resume_restarts', JSON.stringify(recentRestarts));
    eng.blockAutoResume(
      intent,
      `近 ${Math.round(eng.autoResumeCrashWindowMs / 60_000)} 分钟内已累计自动恢复重启 ${recentRestarts.length} 次（达上限 ${eng.autoResumeMaxCrashesInWindow} 次），已熔断自动恢复`,
    );
    return;
  }

  if (eng.haltReason !== null) {
    eng.blockAutoResume(intent, `存在未清除的循环贷熔断停机原因，已拒绝自动恢复：${eng.haltReason}`);
    return;
  }
  if (intent.configRevision !== eng.configState.revision) {
    eng.blockAutoResume(intent, `循环贷参数版本已变更（重启前 v${intent.configRevision}，当前 v${eng.configState.revision}），请核对后手动启动`);
    return;
  }
  if (intent.mode === 'live') {
    if (eng.walletError || !eng.wallet) {
      eng.blockAutoResume(intent, `磁盘循环贷热钱包不可用或已移除（${eng.walletError ?? '未配置'}），已拒绝自动恢复实盘`);
      return;
    }
    if (!eng.walletFingerprintMatches(intent.walletFingerprint)) {
      eng.blockAutoResume(intent, '循环贷金库或 Operator 身份已变更，已拒绝自动恢复实盘');
      return;
    }
    const marketMismatch = eng.checkLiveMarketConfigMismatch();
    if (marketMismatch) {
      eng.blockAutoResume(intent, marketMismatch);
      return;
    }
    const needHedgeBindingCheck = eng.hedgeActiveForCurrentConfig('live')
      || eng.store.listActivePositions('live').some(p => !isZero(sub(p.hedgeQty, p.unwoundHedgeQty)) || p.status === 'hedging')
      || eng.store.listUnsettledHedges().some(h => h.mode === 'live');
    if (needHedgeBindingCheck) {
      const expectedAccKey = intent.binanceAccountKey
        ?? eng.store.listActivePositions('live').find(p => p.binanceAccountKey)?.binanceAccountKey
        ?? eng.store.listUnsettledHedges().find(h => h.mode === 'live' && h.binanceAccountKey)?.binanceAccountKey
        ?? null;
      if (eng.hedgeActiveForCurrentConfig('live') && (!intent.enableBinanceHedge || !intent.binanceAccountKey)) {
        eng.blockAutoResume(intent, '当前已开启 Binance 对冲但重启前未完成对冲账户二次确认，已拒绝自动恢复实盘');
        return;
      }
      if (expectedAccKey && (!eng.hedger.configured() || !eng.binanceBinding || hedgeAccountKey(eng.binanceBinding) !== expectedAccKey)) {
        eng.blockAutoResume(intent, 'Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
        return;
      }
    }
  }
  recentRestarts.push(at);
  try {
    eng.store.setMeta('auto_resume_restarts', JSON.stringify(recentRestarts));
  } catch {
    // ignore meta write error
  }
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
    message: `服务重启后正在核验并自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}`,
    at,
    attempts: 0,
    lastError: null,
  };
}

// ---- Views & Blockers ----

function computeEmergencyPauseState(eng: FlashLoopEngineHost, vaultAddr: string | null, opAddr: string | null): FlashLoopEmergencyPauseState {
  // P1-D12：只有 !oc.error && oc.codeVerified 的受信任链上快照才可判定 paused / unpaused 及用于覆盖历史 emergency_pause 块高
  const oc = eng.onchainStatus;
  const ocTrusted = Boolean(oc && !oc.error && oc.codeVerified);
  if (ocTrusted && oc!.vaultState?.paused === true) return 'paused';
  const onchainUnpaused = ocTrusted && oc!.vaultState?.paused === false;
  const onchainBlock = ocTrusted ? oc!.blockNumber : 0;
  const recent = eng.store.listRecentTxs(30, 'live').filter(tx => {
    if (tx.kind !== 'emergency_pause') return false;
    if (vaultAddr && tx.walletAddress && lower(tx.walletAddress) !== vaultAddr) return false;
    if (opAddr && tx.operatorAddress && lower(tx.operatorAddress) !== opAddr) return false;
    return true;
  });
  // P1-12：双轨 RBF 同 Nonce 下若已有一笔 confirmed，另一笔尚未收敛 replaced 的伴生 inflight 行不再视为 pending
  const confirmedNonces = new Set<number>();
  for (const tx of recent) {
    if (tx.status === 'confirmed' && tx.finalityState !== 'reorged') {
      confirmedNonces.add(tx.nonce);
    }
  }
  for (const tx of recent) {
    if ((tx.status === 'inflight' || tx.status === 'prepared') && !confirmedNonces.has(tx.nonce)) {
      return 'pause_pending_confirmation';
    }
    if (tx.status === 'confirmed' && tx.finalityState !== 'reorged') {
      // P2-2：冷钱包链上执行 unpause() 且读到更新块 paused === false 后，历史已确认 emergency_pause 不应继续覆盖为 paused
      if (onchainUnpaused && (tx.blockNumber === null || onchainBlock >= tx.blockNumber)) {
        continue;
      }
      return 'paused';
    }
  }
  return 'none';
}

export function computeLiveBlockers(eng: FlashLoopEngineHost): string[] {
  const blockers: string[] = [];
  const cfg = eng.configState.config;
  const marketMeta = eng.activeMarketMeta('live');
  const loanDec = marketMeta.loanDecimals;
  if (!eng.bootRecovered) blockers.push(eng.bootRecoveryError ?? '冷启动恢复尚未完成');
  if (!eng.wallet) blockers.push('尚未绑定通用循环贷金库（可在下方一键部署，或导入 profile.json 绑定）');
  if (eng.walletError) blockers.push(eng.walletError);
  const marketMismatch = eng.checkLiveMarketConfigMismatch();
  if (marketMismatch) blockers.push(marketMismatch);

  if (eng.hedgeActiveForCurrentConfig('live')) {
    if (!eng.hedger.configured()) blockers.push('已启用 Binance 对冲，但未配置 oil 的 Binance 执行账户');
    if (eng.l205BlockedReason) blockers.push(eng.l205BlockedReason);
    else if (!eng.l205Coordinator && eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
      blockers.push(`L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 Apyx CoW 或其他模块占用`);
    }
  }

  const activeLive = eng.store.listActivePositions('live');
  const attention = activeLive.filter(p => p.status === 'attention');
  if (attention.length > 0) blockers.push(`存在 ${attention.length} 笔待人工核对的循环贷异常持仓`);

  const boundVaultLower = eng.wallet ? flashLoopVaultAddress(eng.wallet) : null;
  if (boundVaultLower) {
    const foreign = eng.findForeignLiveState(boundVaultLower);
    if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
      blockers.push(`存在归属其他循环贷金库的未结实盘持仓（${foreign.foreignPosCount}）、在途交易（${foreign.foreignTxCount}）或未结清对冲单（${foreign.foreignHedgeCount}），禁止以当前金库启动实盘`);
    }
  }

  const canonicalReverts = eng.store.countCanonicalConsecutiveReverts(eng.vaultAddress(), eng.operatorAddress());
  if (canonicalReverts >= cfg.maxConsecutiveReverts) {
    blockers.push(`链上连续回滚已达 ${canonicalReverts} 次（上限 ${cfg.maxConsecutiveReverts} 次）`);
  }

  // P1-D13：在途 emergency_pause（pause_pending_confirmation）或尚未刷新链上 unpause 的已确认暂停必须阻止 start('live') / 恢复实盘
  const pauseState = computeEmergencyPauseState(eng, boundVaultLower, eng.operatorAddress());
  if (pauseState === 'pause_pending_confirmation') {
    blockers.push('存在尚未确认的紧急暂停交易（emergency_pause），禁止启动或恢复实盘');
  } else if (
    pauseState === 'paused'
    && !(eng.onchainStatus && !eng.onchainStatus.error && eng.onchainStatus.codeVerified && eng.onchainStatus.vaultState?.paused)
  ) {
    blockers.push('循环贷金库存在已确认的紧急暂停记录（paused），请确认链上已由冷钱包 unpause 并刷新状态');
  }

  const snap = eng.getMonitorSnapshot();
  const ctx = eng.deriveMarketContext(snap, undefined, 'live');

  if (eng.wallet) {
    const oc = eng.onchainStatus;
    if (!oc) {
      blockers.push(eng.onchainError ?? '尚未读到循环贷金库链上状态');
    } else {
      if (eng.onchainError && eng.onchainError !== oc.error) blockers.push(eng.onchainError);
      if (oc.codeMissing) blockers.push('循环贷金库地址未检测到已部署合约代码（eth_getCode 为空）');
      else if (oc.codeHashMismatch) blockers.push('循环贷金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致');
      else if (!oc.codeVerified) blockers.push(oc.error ?? '循环贷金库字节码指纹未通过核验');
      else if (oc.stateReadUnauthorized) blockers.push('循环贷金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换权限）');
      else {
        if (oc.error) blockers.push(oc.error);
        if (!oc.marketMatches) blockers.push(`循环贷金库链上 Morpho 市场参数与 ${marketMeta.marketKey} 预期不一致`);
        if (!oc.operatorMatches) blockers.push('链上金库 operator 与当前热钱包不一致');
        if (!oc.ownerSeparationOk) blockers.push('链上金库 owner 与 operator/vault 重合（违反冷热分权）');
        const expOwner = flashLoopExpectedOwner(eng.wallet);
        if (oc.vaultState && lower(oc.vaultState.owner) !== expOwner) {
          blockers.push(`链上 Owner（${oc.vaultState.owner}）与期望冷钱包（${expOwner}）不一致`);
        }
        if (oc.vaultState && lower(oc.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
          blockers.push('金库待接管地址 pendingOwner 未清零');
        }
        if (oc.vaultState?.paused) blockers.push('循环贷金库处于链上暂停状态（paused=true），需冷钱包 unpause');
        const anyRouter = oc.paraswapAllowed === true || oc.pendleAllowed === true || oc.curveNgAllowed === true || oc.adapterAllowed === true;
        if (!anyRouter) {
          blockers.push('金库链上尚未启用 ParaSwap V6.2 / Pendle V4 / Curve Router NG / Adapter 白名单路由器，请由冷钱包调用 setRouter(router, true)');
        } else if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
          blockers.push('策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单');
        } else if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
          blockers.push('策略路由偏好为 Pendle V4，但金库链上未将其加入白名单');
        } else if (cfg.routerPreference === 'curve_ng' && oc.curveNgAllowed !== true) {
          blockers.push('策略路由偏好为 Curve Router NG，但金库链上未将其加入白名单');
        } else if (cfg.routerPreference === 'adapter' && oc.adapterAllowed !== true) {
          blockers.push('策略路由偏好为 PoolSwapAdapter，但金库链上未将其加入白名单');
        }
        if (oc.vaultState && oc.vaultState.maxBuyPrice <= 0n) {
          blockers.push('金库静态买价上限 maxBuyPrice 为 0');
        }
      }
      const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
      if (marketMeta.requiresStrcHedge && (ctx.cappedCr === null || ctx.cappedCr < minCappedCr || ctx.cappedCr > 1.05)) {
        blockers.push(`Chainlink Capped CR 当前无效或低于下限 ${minCappedCr}`);
      }
      const eth = scaleBigInt(BigInt(oc.operatorEthWei), 18, 6);
      if (eth < cfg.minEthGas) blockers.push(`Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`);
      if (oc.positionState && oc.positionState.loanBalance < minFlashLoopEquityRaw(loanDec)) {
        const loanBal = scaleBigInt(oc.positionState.loanBalance, loanDec, 2);
        blockers.push(`金库可用 ${marketMeta.loanSymbol} 余额（${loanBal.toFixed(2)}）低于单笔自有本金下限 ${FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min}`);
      }
    }
  }

  return blockers;
}

const operatorAddrCache = new WeakMap<object, { key: string; addr: string }>();

function cachedOperatorAddress(eng: FlashLoopEngineHost): string | null {
  const wallet = eng.wallet;
  if (!wallet) return null;
  const cached = operatorAddrCache.get(wallet);
  if (cached && cached.key === wallet.operatorPrivateKey) return cached.addr;
  const addr = eng.operatorAddress();
  if (addr !== null) operatorAddrCache.set(wallet, { key: wallet.operatorPrivateKey, addr });
  return addr;
}

export function overviewState(eng: FlashLoopEngineHost) {
  const snap = eng.getMonitorSnapshot();
  const cfg = eng.configState.config;
  const ctx = eng.deriveMarketContext(snap);
  const opAddr = cachedOperatorAddress(eng);
  const vaultAddr = eng.vaultAddress();
  const pendingFinalityTxCount = eng.store.listTipConfirmedTxs('live', vaultAddr, opAddr).length;
  return {
    status: eng.status,
    mode: eng.mode,
    config: cfg,
    wallet: {
      onchain: serializeOnchainStatus(eng.onchainStatus),
      pendingFinalityTxCount,
      lastError: eng.walletError ?? eng.onchainError,
    },
    anchor: {
      projectedLtvPct: ctx.projectedLtvPct,
      oracleSkewDetected: ctx.oracleSkewDetected,
    },
    activePositions: eng.store.listActivePositions(),
    recentTxs: eng.store.listPendingTxs('live'),
  };
}

export function stateView(eng: FlashLoopEngineHost): FlashLoopStateView {
  const snap = eng.getMonitorSnapshot();
  const cfg = eng.configState.config;
  const t = eng.now();
  const ctx = eng.deriveMarketContext(snap);
  const wsUrl = eng.resolveEffectiveWsUrl();
  const opAddr = eng.operatorAddress();
  const vaultAddr = eng.vaultAddress();
  const identityAddr = eng.wallet ? lower(addressOf(flashLoopIdentityPrivateKey(eng.wallet))) : null;
  const pendingFinalityTxCount = eng.store.listTipConfirmedTxs('live', vaultAddr, opAddr).length;

  return {
    frozenStrc: frozenStrcOrders(eng.store),
    status: eng.status,
    mode: eng.mode,
    sessionId: eng.sessionId,
    revision: eng.configState.revision,
    haltReason: eng.haltReason,
    haltKind: eng.haltKind,
    emergencyPauseState: computeEmergencyPauseState(eng, vaultAddr, opAddr),
    lastError: eng.lastError,
    lastBlockNumber: eng.lastBlockNumber ?? snap.blockNumber,
    lastTickAt: eng.lastTickAt,
    updatedAt: eng.lastTickAt ?? t,
    config: cfg,
    watcher: serializeWatcherStatus(eng.watcher ? eng.watcher.getStatus() : eng.watcherStatus),
    mevShare: eng.mevShareStream ? eng.mevShareStream.getStatus() : eng.mevShareStatus,
    wallet: {
      configured: Boolean(eng.wallet),
      vaultAddress: vaultAddr,
      operatorAddress: opAddr,
      expectedOwner: eng.wallet ? flashLoopExpectedOwner(eng.wallet) : null,
      expectedCodeHash: eng.wallet ? flashLoopExpectedCodeHash(eng.wallet) : null,
      marketId: eng.wallet ? flashLoopMarketId(eng.wallet) : null,
      rpcHost: flashLoopRpcHost(eng.wallet?.rpcUrl),
      wsRpcHost: wsUrl ? sanitizeEndpointLabel(wsUrl) : null,
      flashbotsIdentityAddress: identityAddr,
      onchain: serializeOnchainStatus(eng.onchainStatus),
      pendingFinalityTxCount,
      lastError: eng.walletError ?? eng.onchainError,
    },
    binance: {
      configured: eng.hedger.configured(),
      account: eng.hedger.accountId(),
      symbol: APYX_HEDGE_SYMBOL,
      externalConflict: eng.l205BlockedReason,
    },
    morpho: {
      marketKey: ctx.marketMeta.marketKey,
      loanSymbol: ctx.marketMeta.loanSymbol,
      requiresStrcHedge: ctx.marketMeta.requiresStrcHedge,
      availableUsdc: ctx.availableUsdc,
      utilization: ctx.utilization,
      borrowApy: ctx.borrowApy,
      oraclePrice: ctx.oraclePrice,
      vaultRate: ctx.vaultRate,
    },
    anchor: {
      cappedCr: ctx.cappedCr,
      liveEstimatedCr: ctx.liveEstimatedCr,
      effectiveAnchorCr: ctx.effectiveAnchorCr,
      offHours: ctx.offHours,
      apxSpotPrice: ctx.apxSpotBuyPrice,
      apySpotPrice: ctx.apySpotBuyPrice,
      discountPct: ctx.discountPct,
      apyNavDiscountPct: ctx.apyNavDiscountPct,
      realAnchorLtvCapBps: ctx.realAnchorLtvCapBps,
      projectedLtvPct: ctx.projectedLtvPct,
      oracleSkewDetected: ctx.oracleSkewDetected,
      vaultMaxLtvClamped: ctx.vaultMaxLtvClamped,
      activeLadderRungIndex: ctx.activeLadderRungIndex,
      activeLadderMinDiscountPct: ctx.activeLadderMinDiscountPct,
      activeLadderMaxDebtSharePct: ctx.activeLadderMaxDebtSharePct,
      activeLadderTargetSafeLtvPct: ctx.activeLadderTargetSafeLtvPct,
      offHoursHoldMaxSafeLtvPct: ctx.offHoursHoldMaxSafeLtvPct,
    },
    latestQuote: eng.latestQuote,
    activePositions: eng.store.listActivePositions(),
    recentTxs: eng.store.listRecentTxs(30),
    unlocks: eng.store.listUnlocks(),
    stats: eng.store.stats(vaultAddr, opAddr),
    blockers: eng.computeLiveBlockers(),
    autoResume: { ...eng.autoResumeView },
  };
}

export function dailyRealized(eng: FlashLoopEngineHost, from: number, until: number): ApyxDailyRealized {
  return dailyRealizedView(from, until, (start, end) => eng.store.liveRealizedBetween(start, end));
}

export function historyView(eng: FlashLoopEngineHost, options: { before: PageCursor | null; limit: number; mode: FlashLoopMode | 'all' }): FlashLoopHistoryView {
  const page = eng.store.listClosedPositions(options);
  const txs = eng.store.listRecentTxs(options.limit, options.mode);
  return {
    items: page.items,
    txs,
    nextCursor: page.nextCursor,
  };
}

export async function tryAutoResume(eng: FlashLoopEngineHost, parentSignal: AbortSignal): Promise<void> {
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
        eng.blockAutoResume(intent, `循环贷自动恢复重试超限（已重试 ${pending.attempts} 次）：${reason}`, pending.attempts);
        return;
      }
      const delay = eng.autoResumeBackoffMs[Math.min(pending.attempts - 1, eng.autoResumeBackoffMs.length - 1)]!;
      pending.nextAttemptAt = nowMs + delay;
      eng.autoResumeView = {
        state: 'pending',
        targetStatus: intent.desiredStatus,
        targetMode: intent.mode,
        message: `等待重启自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}（第 ${pending.attempts} 次核验未就绪，稍后自动重试）`,
        at: nowMs,
        attempts: pending.attempts,
        lastError: reason,
      };
    };

    if (eng.haltReason !== null) {
      failDeterministic(`存在未清除的循环贷熔断停机原因：${eng.haltReason}`);
      return;
    }
    if (intent.configRevision !== eng.configState.revision) {
      failDeterministic(`等待恢复期间循环贷参数版本已变更（原 v${intent.configRevision}，当前 v${eng.configState.revision}），请核对后手动启动`);
      return;
    }

    const cfg = eng.configState.config;
    const useHedge = eng.hedgeActiveForCurrentConfig(intent.mode);
    const l205AccKey = intent.mode === 'live' && useHedge && eng.binanceBinding
      ? hedgeAccountKey(eng.binanceBinding)
      : null;
    const l205Extra = { readLocalL205: eng.readLocalL205, peerBusySymbols: eng.peerBusySymbols };
    let claimedToken: symbol | null = null;
    let activationCommitted = false;

    try {
      if (intent.mode === 'live') {
        const attemptCtrl = new AbortController();
        eng.autoResumeAttemptCtrl = attemptCtrl;
        try {
          // P1-7：同步登记占号锁，消除并发 tryAutoResume/start TOCTOU
          if (useHedge && eng.l205Coordinator && l205AccKey) {
            const claim = eng.l205Coordinator.beginActivation('flash_loop', l205AccKey, l205Extra);
            if (!claim.ok) {
              failDeterministic(claim.reason);
              return;
            }
            claimedToken = claim.token;
          }

          // P3-3：解耦 bootSignal 与 preflightSignal（boot 恢复完成后再创建 preflightSignal，互不挤压超时预算）
          if (!eng.bootRecovered) {
            const bootSignal = anySignal([parentSignal, eng.ioStopCtrl.signal, eng.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);
            await eng.recoverOnBoot(bootSignal);
            if (eng.haltReason !== null) return;
            if (!stillValid()) return;
            if (!eng.bootRecovered) {
              deferTransient(eng.bootRecoveryError ?? '循环贷冷启动核对尚未完成');
              return;
            }
          }
          const preflightSignal = anySignal([parentSignal, eng.ioStopCtrl.signal, eng.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);

          if (!eng.wallet || eng.walletError) {
            failDeterministic(`循环贷热钱包不可用或已移除：${eng.walletError ?? '未配置'}`);
            return;
          }
          const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
          if (!liveWallet) {
            if (eng.autoResumeView.state !== 'blocked') {
              eng.blockAutoResume(intent, '磁盘循环贷热钱包已被移除或变更（L207）', pending.attempts + 1);
            }
            return;
          }
          if (!eng.walletFingerprintMatches(intent.walletFingerprint)) {
            failDeterministic('循环贷金库或 Operator 身份已变更，已拒绝自动恢复实盘');
            return;
          }
          const liveMarketMismatch = eng.checkLiveMarketConfigMismatch();
          if (liveMarketMismatch) {
            failDeterministic(liveMarketMismatch);
            return;
          }

          const boundVaultLower = flashLoopVaultAddress(liveWallet);
          const activeLivePos = eng.store.listActivePositions('live');
          const foreign = eng.findForeignLiveState(boundVaultLower);
          if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
            failDeterministic(`存在归属其他循环贷金库的未结实盘持仓（${foreign.foreignPosCount}）、在途交易（${foreign.foreignTxCount}）或未结清对冲单（${foreign.foreignHedgeCount}），已拒绝自动恢复实盘`);
            return;
          }
          const hasActiveLivePos = activeLivePos.length > 0;
          const attention = activeLivePos.filter(p => p.status === 'attention');
          if (attention.length > 0) {
            failDeterministic(`存在 ${attention.length} 笔待人工核对的循环贷异常持仓，已拒绝自动恢复实盘`);
            return;
          }
          const canonicalReverts = eng.store.countCanonicalConsecutiveReverts(eng.vaultAddress(), eng.operatorAddress());
          if (canonicalReverts >= cfg.maxConsecutiveReverts) {
            failDeterministic(`链上连续回滚已达 ${canonicalReverts} 次（上限 ${cfg.maxConsecutiveReverts} 次），已拒绝自动恢复实盘`);
            return;
          }

          if (useHedge) {
            if (!intent.enableBinanceHedge || !intent.binanceAccountKey) {
              failDeterministic('当前已开启 Binance 对冲但重启前未完成对冲账户二次确认，已拒绝自动恢复实盘');
              return;
            }
            if (!eng.hedger.configured() || !eng.binanceBinding || hedgeAccountKey(eng.binanceBinding) !== intent.binanceAccountKey) {
              failDeterministic('Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
              return;
            }
            try {
              await eng.hedger.readRules(preflightSignal, true);
              await eng.hedger.readBook(preflightSignal, STRC_MAX_STALE_MS);
            } catch (error) {
              if (!stillValid()) return;
              deferTransient(`Binance STRCUSDT 预检失败：${sanitizeFlashLoopError(error)}`);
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
          }

          const prevOnchainStatus = eng.onchainStatus;
          await eng.refreshWalletOnchainState(preflightSignal, true);
          if (eng.haltReason !== null) return;
          if (!stillValid()) return;
          const oc = eng.onchainStatus;
          if (!oc || oc === prevOnchainStatus) {
            deferTransient(`无法核对循环贷金库链上状态：${eng.onchainError ?? '节点不可用'}`);
            return;
          }
          if (!oc.codeVerified) {
            if (oc.codeMissing || oc.codeHashMismatch || !oc.error) {
              failDeterministic(
                oc.codeHashMismatch
                  ? '循环贷金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致'
                  : '循环贷金库地址未检测到已部署合约代码',
              );
            } else {
              deferTransient(oc.error);
            }
            return;
          }
          if (oc.stateReadUnauthorized) {
            failDeterministic('循环贷金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换权限）');
            return;
          }
          if (oc.vaultState) {
            if (!oc.marketMatches) {
              failDeterministic(`循环贷金库链上 Morpho 市场参数与 ${eng.activeMarketMeta('live').marketKey} 预期不一致`);
              return;
            }
            if (!oc.operatorMatches) {
              failDeterministic('链上金库 operator 与当前热钱包不一致');
              return;
            }
            if (!oc.ownerSeparationOk) {
              failDeterministic('链上金库 owner 与 operator/vault 重合（违反冷热分权）');
              return;
            }
            const expOwner = flashLoopExpectedOwner(liveWallet);
            if (lower(oc.vaultState.owner) !== expOwner) {
              failDeterministic(`链上 Owner（${oc.vaultState.owner}）与期望冷钱包（${expOwner}）不一致`);
              return;
            }
            if (lower(oc.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
              failDeterministic('金库待接管地址 pendingOwner 未清零，已拒绝自动恢复实盘');
              return;
            }
            if (oc.vaultState.paused) {
              failDeterministic('循环贷金库处于链上暂停状态（paused=true），需冷钱包 unpause');
              return;
            }
          }
          if (oc.error) {
            deferTransient(oc.error);
            return;
          }
          if (!oc.vaultState) {
            deferTransient('未能完整读取循环贷金库链上状态');
            return;
          }
          const anyRouter = oc.paraswapAllowed === true || oc.pendleAllowed === true || oc.curveNgAllowed === true || oc.adapterAllowed === true;
          if (!anyRouter) {
            failDeterministic('金库链上尚未启用白名单路由器，请由冷钱包调用 setRouter');
            return;
          }
          if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
            failDeterministic('策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单');
            return;
          }
          if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
            failDeterministic('策略路由偏好为 Pendle V4，但金库链上未将其加入白名单');
            return;
          }
          if (cfg.routerPreference === 'curve_ng' && oc.curveNgAllowed !== true) {
            failDeterministic('策略路由偏好为 Curve Router NG，但金库链上未将其加入白名单');
            return;
          }
          if (cfg.routerPreference === 'adapter' && oc.adapterAllowed !== true) {
            failDeterministic('策略路由偏好为 PoolSwapAdapter，但金库链上未将其加入白名单');
            return;
          }

          const marketMeta = eng.activeMarketMeta('live');
          const loanDec = marketMeta.loanDecimals;
          if (intent.desiredStatus === 'running' && !hasActiveLivePos) {
            const eth = scaleBigInt(BigInt(oc.operatorEthWei), 18, 6);
            if (eth < cfg.minEthGas) {
              failDeterministic(`Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`);
              return;
            }
            if (oc.positionState && oc.positionState.loanBalance < minFlashLoopEquityRaw(loanDec)) {
              const loanBal = scaleBigInt(oc.positionState.loanBalance, loanDec, 2);
              failDeterministic(`金库可用 ${marketMeta.loanSymbol} 余额（${loanBal.toFixed(2)}）低于单笔自有本金下限 ${FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min}`);
              return;
            }
            const snap = eng.getMonitorSnapshot();
            const ctx = eng.deriveMarketContext(snap, undefined, 'live');
            const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
            if (marketMeta.requiresStrcHedge && (ctx.cappedCr === null || ctx.cappedCr < minCappedCr || ctx.cappedCr > 1.05)) {
              deferTransient('Chainlink Capped CR 当前无效或超界，稍后重试恢复');
              return;
            }
          }

          // P2-2（L091/L207）：全部网络 await 结束、切态落盘前同步复核磁盘热钱包未被吊销
          if (!eng.wallet || !eng.ensureWalletOnDisk(eng.wallet)) {
            if (eng.autoResumeView.state !== 'blocked') {
              eng.blockAutoResume(intent, '磁盘循环贷热钱包已被移除或变更（L207）', pending.attempts + 1);
            }
            return;
          }
        } finally {
          attemptCtrl.abort();
          if (eng.autoResumeAttemptCtrl === attemptCtrl) eng.autoResumeAttemptCtrl = null;
        }
      }

      if (!stillValid()) return;
      if (claimedToken !== null && eng.l205Coordinator && l205AccKey) {
        const committed = eng.l205Coordinator.commitActivation('flash_loop', l205AccKey, claimedToken, l205Extra);
        if (!committed.ok) {
          failDeterministic(committed.reason);
          return;
        }
        eng.l205ActivationToken = claimedToken;
        activationCommitted = true;
      }

      eng.mode = intent.mode;
      eng.status = intent.desiredStatus;
      eng.sessionSeq++;
      eng.sessionId = `fl-s-${eng.now()}-${eng.sessionSeq}`;
      eng.controlEpoch++;
      eng.haltReason = null;
      eng.haltKind = null;
      eng.lastError = null;
      eng.cooldownUntil = null;
      eng.simConsecutiveReverts = 0;
      eng.pendingAutoResume = null;
      eng.confirmedBinanceAccountKey = intent.mode === 'live' && useHedge && intent.enableBinanceHedge
        ? intent.binanceAccountKey
        : null;
      const msg = `服务更新/重启核验通过，已自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}`;
      eng.autoResumeView = {
        state: 'resumed',
        targetStatus: intent.desiredStatus,
        targetMode: intent.mode,
        message: msg,
        at: eng.now(),
        attempts: pending.attempts + 1,
        lastError: null,
      };
      eng.store.tx(() => {
        eng.store.setMeta('last_drained_at', null);
        eng.persistRuntimeIntent(intent.desiredStatus);
      });
      eng.persistAliveHeartbeat(true);
      if (intent.desiredStatus === 'running') {
        eng.startBlockWatcher();
      }
      eng.onWakeFeed?.();
      eng.onAlert?.('apyx-progress', `【Apyx 循环贷已自动恢复】${msg}`);
    } finally {
      if (claimedToken !== null && !activationCommitted && eng.l205Coordinator) {
        eng.l205Coordinator.releaseActivation('flash_loop', claimedToken);
      }
    }
  });
}
