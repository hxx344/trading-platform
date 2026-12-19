// Apyx 代理金库 Operator 链上交易执行、Kyber 通道适配、应急放行与回执对账子模块。
import { ContractError } from '../../contracts.ts';
import { lower, quantity } from '../../mev/codec.ts';
import type { Hex } from '../../mev/codec.ts';
import type { RpcClient } from '../../mev/rpc.ts';
import { ETH_MAINNET_CHAIN_ID } from '../contracts.ts';
import type { CowRemoteOrder } from '../cow-client.ts';
import { COW_INVALIDATED_FILLED_AMOUNT, unpackCowOrderUid } from '../cow-eip712.ts';
import { hedgeAccountKey, idleAutoResumeView, isTrackingCowStatus, isTrackingKyberStatus, sanitizeExecError } from '../exec-types.ts';
import type { ApyxKyberOrderRecord, ApyxVaultTxRecord } from '../exec-types.ts';
import { KYBER_MAX_CANCEL_BATCH, deserializeKyberOrder, hasPendingVaultKyberCancelFor, isLiveKyberOrderInVault } from '../kyber-engine.ts';
import type { KyberEngineHost } from '../kyber-engine.ts';
import { computeKyberOrderDigest } from '../kyber-eip712.ts';
import { readKyberNonceAtBlock, verifiedKyberCancelKey } from '../kyber-finality.ts';
import { VAULT_MAX_INVALIDATE_BATCH } from '../vault-codec.ts';
import { broadcastSignedTransaction, checkApproveReceipt, parseApyxBlockHeader, planVaultOperatorTx, signVaultOperatorTx, toQuantity, walletExpectedCodeHash, walletExpectedOwner, walletOperatorAddress, walletOperatorPrivateKey, walletVaultAddress, walletVaultDomain } from '../wallet.ts';
import type { ApyxReceiptSearches, VaultOperatorTxAction } from '../wallet.ts';
import type { ExecEngineHost } from './context.ts';
import { HASH_HEX_RE, VAULT_CANCEL_FAIL_ALERT_MS, canCancelProvisionalState, computeBuyLadderBudget, isActiveProvisionalFill, vaultSigningError, verifiedKyberNonceKey } from './types.ts';
import type { ApyxExecStateView, BuyLadderScope } from './types.ts';

export function vaultEmergencyPause(eng: ExecEngineHost, input: { requestId: string; confirmWallet?: unknown }, subject: string): Promise<ApyxExecStateView> {
  const vaultAddrPre = eng.wallet && eng.walletMode() === 'vault' ? eng.vaultAddress() : null;
  const validPrecheck = Boolean(
    vaultAddrPre
    && typeof input.confirmWallet === 'string'
    && lower(input.confirmWallet.trim()) === vaultAddrPre,
  );
  const finalizePreempt = eng.isFreshCommandRequest(input.requestId) && validPrecheck
    ? eng.preemptAutoResumeForEmergency('人工触发 Vault 链上急停已中止自动恢复，本次链上提交未能落定，请核对后手动处理')
    : () => undefined;
  try {
    return eng.runIdempotent('vault-emergency-pause', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
      if (!eng.wallet || eng.walletMode() !== 'vault') {
        throw new ContractError(409, 'vault_mode_required', '仅 Vault 冷热分权模式支持触发 emergencyPause');
      }
      const vaultAddr = eng.vaultAddress()!;
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 Vault 金库确认地址');
      }
      if (lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
      }
      const res = await eng.executeVaultOperatorTx({ kind: 'emergency_pause' }, {
        reason: '人工触发 Vault emergencyPause() 链上急停',
        signal: eng.ioStopCtrl.signal,
        markDispatched,
        throwOnError: true,
        allowAfterTipReceipt: true,
      });
      if (!res.tx) {
        throw new ContractError(502, 'vault_tx_failed', res.error ?? '未能发出 Vault emergencyPause() 链上急停交易');
      }
      const tx = res.tx;
      const isUnknownBroadcast = res.broadcastOutcome === 'unknown';
      eng.controlEpoch++;
      eng.status = 'halted';
      eng.haltReason = isUnknownBroadcast
        ? '人工触发 Vault 链上 emergencyPause()（广播结果待核对）'
        : '人工触发 Vault 链上 emergencyPause()';
      eng.pendingAutoResume = null;
      eng.autoResumeView = idleAutoResumeView();
      eng.releaseL205ActiveClaim();
      eng.store.tx(() => {
        eng.store.setMeta('halt_reason', eng.haltReason);
        eng.store.clearRuntimeIntent();
      });
      const nowMs = eng.now();
      for (const order of eng.store.listTrackingCowOrders('live')) {
        if (order.walletMode === 'vault' && lower(order.owner) === vaultAddr && ['prepared', 'open', 'canceling', 'unknown'].includes(order.status)) {
          eng.store.updateCowOrder({
            ...order,
            status: 'canceling',
            // P2-4：广播结果不确定时不写死 cancelRequestedAt，以便后续核对或重播
            cancelRequestedAt: isUnknownBroadcast ? order.cancelRequestedAt : (order.cancelRequestedAt ?? nowMs),
            updatedAt: nowMs,
            error: isUnknownBroadcast
              ? 'Vault emergencyPause() 广播结果待核对，已本地熔断并保持跟踪'
              : 'Vault 已触发 emergencyPause()，等待链上确认与订单结清',
          });
        }
      }
      for (const kOrder of eng.store.listActiveKyberOrders('live')) {
        if (isLiveKyberOrderInVault(kOrder, vaultAddr) && kOrder.createdAt <= tx.createdAt && !eng.hasProvenKyberCancel(kOrder)) {
          eng.store.updateKyberOrder({
            orderHash: kOrder.orderHash,
            status: 'canceling',
            cancelRequestedAt: isUnknownBroadcast ? kOrder.cancelRequestedAt : (kOrder.cancelRequestedAt ?? nowMs),
            updatedAt: nowMs,
            error: isUnknownBroadcast
              ? 'Vault emergencyPause() 广播结果待核对，Kyber 挂单已本地熔断并保持跟踪'
              : 'Vault 已触发 emergencyPause()，等待链上确认与 Kyber 挂单结清',
          });
        }
      }
      if (isUnknownBroadcast) {
        eng.onAlert?.(
          'apyx-fault',
          `【Apyx Vault 急停广播结果待核对】emergencyPause() 交易 ${tx.txHash.slice(0, 12)}… 节点返回不确定结果（${res.error ?? 'unknown'}），已先本地熔断并持续按原哈希对账，必要时请由冷 Owner 执行 pause()`,
        );
      } else {
        eng.onAlert?.('apyx-fault', `【Apyx Vault 链上紧急熔断已发出】已调用 emergencyPause()，交易 ${tx.txHash.slice(0, 12)}…`);
      }
      return { referenceId: tx.txHash, value: eng.stateView() };
    }).finally(finalizePreempt);
  } catch (error) {
    finalizePreempt();
    throw error;
  }
}

export function vaultInvalidateOrders(eng: ExecEngineHost, input: {
  requestId: string;
  confirmWallet?: unknown;
  mode?: unknown;
  orderUids?: unknown;
}, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('vault-invalidate', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
    if (!eng.wallet || eng.walletMode() !== 'vault') {
      throw new ContractError(409, 'vault_mode_required', '仅 Vault 冷热分权模式支持手动触发链上作废');
    }
    const vaultAddr = eng.vaultAddress()!;
    if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
      throw new ContractError(400, 'invalid_confirm', '缺少 Vault 金库确认地址');
    }
    if (lower(input.confirmWallet.trim()) !== vaultAddr) {
      throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
    }
    const modeVal = input.mode === undefined ? 'orders' : input.mode;
    if (modeVal !== 'orders' && modeVal !== 'bump_epoch') {
      throw new ContractError(400, 'invalid_mode', 'mode 须为 orders 或 bump_epoch');
    }
    let action: VaultOperatorTxAction;
    if (modeVal === 'bump_epoch') {
      if (input.orderUids !== undefined) {
        throw new ContractError(400, 'unexpected_order_uids', 'bump_epoch 模式无需传 orderUids');
      }
      action = { kind: 'bump_epoch' };
    } else {
      if (!Array.isArray(input.orderUids) || input.orderUids.length === 0) {
        throw new ContractError(400, 'empty_order_uids', '请提供至少一笔待作废的 orderUid');
      }
      if (input.orderUids.length > VAULT_MAX_INVALIDATE_BATCH) {
        throw new ContractError(400, 'invalid_order_uids', `单批链上作废订单数不能超过 ${VAULT_MAX_INVALIDATE_BATCH}`);
      }
      const normalizedUids: string[] = [];
      const seenUids = new Set<string>();
      for (const rawUid of input.orderUids) {
        if (typeof rawUid !== 'string' || !rawUid.trim()) {
          throw new ContractError(400, 'invalid_order_uids', 'orderUids 须为非空字符串数组');
        }
        const clean = rawUid.trim().toLowerCase();
        let unpacked;
        try {
          unpacked = unpackCowOrderUid(clean);
        } catch {
          throw new ContractError(400, 'invalid_order_uids', 'orderUid 格式无效，须为 56 字节十六进制');
        }
        if (unpacked.owner !== vaultAddr) {
          throw new ContractError(403, 'vault_uid_mismatch', '白名单拦截：链上作废列表包含不属于当前金库的 orderUid');
        }
        if (!seenUids.has(clean)) {
          seenUids.add(clean);
          normalizedUids.push(clean);
        }
      }
      action = { kind: 'invalidate_orders', orderUids: normalizedUids };
    }
    if (eng.store.listPendingVaultTxs(vaultAddr).length > 0) {
      throw new ContractError(409, 'vault_tx_pending', '已有在途 Vault 链上交易正在等待确认，请稍后再试');
    }
    const res = await eng.executeVaultOperatorTx(action, {
      reason: modeVal === 'bump_epoch' ? '手动递增 Vault orderEpoch 全撤' : '手动链上作废指定 Vault CoW 挂单',
      signal: eng.ioStopCtrl.signal,
      markDispatched,
      throwOnError: true,
    });
    const tx = res.tx!;
    const isUnknownBroadcast = res.broadcastOutcome === 'unknown';
    const nowMs = eng.now();
    const targetSet = action.kind === 'invalidate_orders' ? new Set(action.orderUids.map(u => u.toLowerCase())) : null;
    for (const order of eng.store.listTrackingCowOrders('live')) {
      if (order.walletMode !== 'vault' || lower(order.owner) !== vaultAddr) continue;
      if (!['prepared', 'open', 'canceling', 'unknown'].includes(order.status)) continue;
      if (targetSet === null || targetSet.has(order.orderUid.toLowerCase())) {
        eng.store.updateCowOrder({
          ...order,
          status: 'canceling',
          cancelRequestedAt: isUnknownBroadcast ? order.cancelRequestedAt : (order.cancelRequestedAt ?? nowMs),
          updatedAt: nowMs,
          error: tx.error ?? '已发送链上作废交易',
        });
      }
    }
    if (isUnknownBroadcast) {
      eng.onAlert?.(
        'apyx-fault',
        `【Apyx Vault 链上作废广播结果待核对】动作 ${tx.kind} 交易 ${tx.txHash.slice(0, 12)}… 广播状态不确定（${res.error ?? 'unknown'}），已保留未确认标记等待链上对账`,
      );
    } else {
      eng.onAlert?.('apyx-progress', `【Apyx Vault 链上作废交易已发出】动作 ${tx.kind}，交易 ${tx.txHash.slice(0, 12)}…`);
    }
    return { referenceId: tx.txHash, value: eng.stateView() };
  });
}

export function kyberHost(eng: ExecEngineHost, tickEpoch?: number, tickSessionId?: string | null): KyberEngineHost {
  const initialHedgeVersion = eng.hedger.executionVersion();
  const initialWallet = eng.wallet;
  return {
    store: eng.store,
    hedger: eng.hedger,
    kyber: eng.kyber,
    now: eng.now,
    provisionalConfirmations: eng.provisionalConfirmations,
    log: eng.log,
    onAlert: eng.onAlert,
    getMode: () => eng.mode,
    getVaultAddress: () => eng.vaultAddress(),
    getOperatorAddress: () => eng.operatorAddress(),
    getOperatorPrivateKey: () => {
      if (!eng.wallet) return null;
      try {
        return walletOperatorPrivateKey(eng.requireActiveWalletOnDisk());
      } catch {
        return null;
      }
    },
    getVaultDomain: () => (eng.wallet?.mode === 'vault' ? walletVaultDomain(eng.wallet) : null),
    getBinanceAccountKey: () => hedgeAccountKey(eng.binanceBinding),
    getOnchainWallet: () => eng.onchainWallet,
    getOnchainVault: () => eng.onchainVault,
    createRpc: (signal: AbortSignal) => (eng.wallet ? eng.rpcForWallet(eng.wallet, signal) : null),
    executeVaultOperatorTx: (action, options) => eng.executeVaultOperatorTx(action, options),
    hasPendingVaultKyberCancelFor: order => hasPendingVaultKyberCancelFor(eng.store, order),
    triggerHalt: reason => eng.triggerHalt(reason),
    getCowActiveBuyUsdc: (cfg, nowSec) => {
      const scope: BuyLadderScope = {
        mode: eng.mode,
        walletMode: eng.walletMode(),
        tradingAddress: eng.tradingAddress(),
      };
      const trackingBuys = eng.store.listTrackingCowOrders(eng.mode).filter(o => o.side === 'buy_apx');
      return computeBuyLadderBudget(trackingBuys, cfg, nowSec, scope).effectiveUsdc;
    },
    getCowActiveBuyGrossUsdc: (cfg, nowSec) => {
      const scope: BuyLadderScope = {
        mode: eng.mode,
        walletMode: eng.walletMode(),
        tradingAddress: eng.tradingAddress(),
      };
      const trackingBuys = eng.store.listTrackingCowOrders(eng.mode).filter(o => o.side === 'buy_apx');
      return computeBuyLadderBudget(trackingBuys, cfg, nowSec, scope).grossUsdc;
    },
    refreshWalletOnchainState: (signal, force) => eng.refreshWalletOnchainState(signal, force),
    getVaultSigningError: (vault, wallet, nowMs) => {
      const w = eng.wallet;
      if (!w || w !== initialWallet || w.mode !== 'vault') return '金库配置已变化';
      const minHeight = eng.getVaultReadHistory(w)?.height ?? 0;
      return vaultSigningError(vault, walletExpectedOwner(w), wallet, nowMs, minHeight)?.message ?? null;
    },
    getBuyGasBlocker: (wallet, minEthGas) => eng.buyGasBlockers(wallet, 'vault', minEthGas)[0] ?? null,
    getBlockReason: () => eng.blockReason,
    setBlockReason: reason => { eng.blockReason = reason; },
    hasUnverifiedLiveBuyFills: () => eng.currentUnverifiedBuyFills().length > 0,
    getLivePlacementGate: ({ cfg, anchorCr, nowMs }) => {
      if (eng.configState.config !== cfg || eng.hedger.activeInFlightCount() > 0 || eng.hedger.executionVersion() !== initialHedgeVersion) {
        return { ok: false };
      }
      if (eng.blockReason !== null || eng.currentUnverifiedBuyFills().length > 0 || eng.onchainWalletError !== null) {
        return { ok: false };
      }
      const lossReason = eng.dailyLossReason(nowMs, cfg);
      if (lossReason) {
        return { ok: false, haltReason: lossReason };
      }
      const market = eng.getMonitorSnapshot();
      if (!market.sources.rpc.ok || market.sources.rpc.at === null || nowMs - market.sources.rpc.at > cfg.maxRpcStaleSec * 1000) {
        return { ok: false };
      }
      const freshStrc = eng.resolveFreshStrcPrice('live', market, eng.hedger.lastBook(), nowMs, cfg.maxStrcStaleSec * 1000);
      if (!freshStrc.fresh || freshStrc.price === null) {
        return { ok: false };
      }
      const stepAnchor = eng.computeAnchorForSnapshot(market, freshStrc.price, cfg.minCappedCr, nowMs, true);
      if (!stepAnchor.ok || stepAnchor.anchorCr !== anchorCr) {
        return { ok: false };
      }
      return { ok: true, strcLivePrice: freshStrc.price, snap: market };
    },
    checkMarginPreflight: async (cfg, nowSec, newTierUsdc, wallet, signal) => {
      if (!eng.hedger.configured()) return { ok: true, reason: null };
      const stepExecutableGrossUsdc = eng.computeMaxConcurrentBuyExposureUsdc(cfg, nowSec, newTierUsdc, wallet);
      const stepProjectedNotional = stepExecutableGrossUsdc * cfg.hedgeRatio;
      if (stepProjectedNotional > eng.lastMarginPreflightNotional + 1e-6 || !eng.lastMarginPreflightResult.ok) {
        eng.lastMarginPreflightAt = eng.now();
        eng.lastMarginPreflightNotional = stepProjectedNotional;
        try {
          eng.lastMarginPreflightResult = await eng.hedger.checkOpenMarginPreflight(stepProjectedNotional, signal);
        } catch (err) {
          eng.lastMarginPreflightResult = { ok: false, reason: `Binance 保证金预检失败：${sanitizeExecError(err)}` };
        }
      }
      return eng.lastMarginPreflightResult;
    },
    isQuoteContextValid: () => {
      if (eng.closed || eng.draining || eng.loopStopCtrl.signal.aborted) return false;
      if (tickEpoch !== undefined && tickSessionId !== undefined) {
        return eng.isQuoteContextValid(tickEpoch, tickSessionId);
      }
      return eng.status === 'running';
    },
    reserveOpenQuota: input => {
      if (!eng.l205Coordinator) return { ok: true, release: () => undefined };
      const quota = eng.l205Coordinator.reserveOpenQuota({
        accountKey: hedgeAccountKey(eng.binanceBinding),
        notionalUsd: input.notionalUsd,
        reason: input.reason,
      });
      if (!quota.ok) {
        eng.blockReason = quota.reason;
        return { ok: false, reason: quota.reason };
      }
      return { ok: true, release: quota.release ?? (() => undefined) };
    },
  };
}

export function cancelKyberOrders(eng: ExecEngineHost, input: {
  requestId: string;
  confirmWallet?: unknown;
  orderHashes?: unknown;
}, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('kyber-cancel-orders', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
    if (!eng.wallet || eng.walletMode() !== 'vault') {
      throw new ContractError(409, 'vault_mode_required', '仅 v3 通用金库支持链上硬撤 KyberSwap DSLO 订单');
    }
    const vaultAddr = eng.vaultAddress()!;
    if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
      throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
    }
    if (!eng.onchainVault || eng.onchainVault.vaultVersion !== 3 || !eng.onchainVault.kyberProtocolMatches) {
      throw new ContractError(409, 'vault_v3_required', '当前金库不是支持 KyberSwap DSLO 的 v3 金库');
    }
    if (!Array.isArray(input.orderHashes) || input.orderHashes.length === 0 || input.orderHashes.length > KYBER_MAX_CANCEL_BATCH) {
      throw new ContractError(400, 'invalid_order_hashes', `请提供 1..${KYBER_MAX_CANCEL_BATCH} 笔待撤 Kyber 订单哈希`);
    }
    const orders: ReturnType<typeof deserializeKyberOrder>[] = [];
    const normalizedHashes: string[] = [];
    for (const raw of input.orderHashes) {
      if (typeof raw !== 'string' || !HASH_HEX_RE.test(raw.trim())) {
        throw new ContractError(400, 'invalid_order_hashes', 'orderHashes 须为 32 字节 0x 十六进制哈希数组');
      }
      const h = raw.trim().toLowerCase();
      const rec = eng.store.getKyberOrder(h);
      if (!rec || !isLiveKyberOrderInVault(rec, vaultAddr)) {
        throw new ContractError(404, 'kyber_order_not_found', `未找到属于当前金库的 Kyber 订单 ${h.slice(0, 12)}…`);
      }
      const parsed = deserializeKyberOrder(rec.orderJson);
      if (!parsed) {
        throw new ContractError(409, 'kyber_order_corrupt', `Kyber 订单 ${h.slice(0, 12)}… 缺少链上撤单所需结构体`);
      }
      normalizedHashes.push(h);
      orders.push(parsed);
    }
    const res = await eng.executeVaultOperatorTx(
      {
        kind: 'cancel_kyber_orders',
        orders: orders.filter((x): x is NonNullable<typeof x> => x !== null),
      },
      {
        reason: '手动链上硬撤 KyberSwap DSLO 订单',
        signal: eng.ioStopCtrl.signal,
        markDispatched,
        throwOnError: true,
        urgentGas: true,
        allowAfterTipReceipt: true,
      },
    );
    const tx = res.tx!;
    const nowMs = eng.now();
    const isUnknown = res.broadcastOutcome === 'unknown';
    for (const h of normalizedHashes) {
      const rec = eng.store.getKyberOrder(h);
      if (rec && isTrackingKyberStatus(rec.status)) {
        eng.store.updateKyberOrder({
          orderHash: h,
          status: 'canceling',
          cancelRequestedAt: isUnknown ? rec.cancelRequestedAt : (rec.cancelRequestedAt ?? nowMs),
          updatedAt: nowMs,
          error: tx.error ?? '已发送链上 Kyber 硬撤单交易',
        });
      }
    }
    return { referenceId: tx.txHash, value: eng.stateView() };
  });
}

export function advanceKyberNonce(eng: ExecEngineHost, input: {
  requestId: string;
  confirmWallet?: unknown;
}, subject: string): Promise<ApyxExecStateView> {
  return eng.runIdempotent('kyber-advance-nonce', input.requestId, subject, input, 'apyx-vault-tx', async markDispatched => {
    if (!eng.wallet || eng.walletMode() !== 'vault') {
      throw new ContractError(409, 'vault_mode_required', '仅 v3 通用金库支持递增 DSLO nonce 一键全撤');
    }
    const vaultAddr = eng.vaultAddress()!;
    if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
      throw new ContractError(409, 'wallet_mismatch', '确认地址与当前 Vault 金库地址不一致');
    }
    if (!eng.onchainVault || eng.onchainVault.vaultVersion !== 3 || !eng.onchainVault.kyberProtocolMatches) {
      throw new ContractError(409, 'vault_v3_required', '当前金库不是支持 KyberSwap DSLO 的 v3 金库');
    }
    const res = await eng.executeVaultOperatorTx(
      { kind: 'advance_kyber_nonce' },
      {
        reason: '手动递增 KyberSwap DSLO Nonce（O(1) 全撤全部 Kyber 挂单）',
        signal: eng.ioStopCtrl.signal,
        markDispatched,
        throwOnError: true,
        urgentGas: true,
        allowAfterTipReceipt: true,
      },
    );
    const tx = res.tx!;
    const nowMs = eng.now();
    const isUnknown = res.broadcastOutcome === 'unknown';
    for (const rec of eng.store.listActiveKyberOrders('live')) {
      if (isLiveKyberOrderInVault(rec, vaultAddr) && rec.createdAt <= tx.createdAt && !eng.hasProvenKyberCancel(rec)) {
        eng.store.updateKyberOrder({
          orderHash: rec.orderHash,
          status: 'canceling',
          cancelRequestedAt: isUnknown ? rec.cancelRequestedAt : (rec.cancelRequestedAt ?? nowMs),
          updatedAt: nowMs,
          error: tx.error ?? '已发送 advanceProtocolNonce() 全撤交易',
        });
      }
    }
    return { referenceId: tx.txHash, value: eng.stateView() };
  });
}

export function handleVaultTxFailure(eng: ExecEngineHost, error: unknown, kind: ApyxVaultTxRecord['kind']): string {
  const msg = sanitizeExecError(error);
  const t = eng.now();
  const isGasOrFee = (error instanceof ContractError && (
    error.code === 'low_eth_gas'
    || error.code === 'low_eth'
    || error.code === 'fee_too_high'
    || error.code === 'gas_too_high'
  )) || /insufficient funds|max fee per gas/i.test(msg);
  if (isGasOrFee) {
    const minFloorWei = BigInt(Math.max(1, Math.round(eng.configState.config.minEthGas * 1e9))) * 10n ** 9n;
    const fallbackThreshold = minFloorWei > 1n ? minFloorWei - 1n : 1n;
    const observedWei = eng.onchainWallet ? BigInt(eng.onchainWallet.ethWei) : 0n;
    eng.lastVaultCancelFailEthWei = (observedWei > 0n ? observedWei : fallbackThreshold).toString();
    eng.blockReason = `Vault 链上风控交易（${kind}）因 Operator ETH Gas 不足或费用超限未能发出：${msg}`;
  }
  if (!eng.lastVaultCancelFailAt || t - eng.lastVaultCancelFailAt >= VAULT_CANCEL_FAIL_ALERT_MS) {
    eng.lastVaultCancelFailAt = t;
    eng.onAlert?.('apyx-fault', `【Apyx Vault 链上风控撤单失败】动作 ${kind} 失败（已按 fail-closed 冻结新开仓并保持跟踪在途订单）：${msg}`);
  } else {
    eng.lastVaultCancelFailAt = t;
    eng.log(`Vault 链上风控交易（${kind}）失败：${msg}`);
  }
  return msg;
}

function reportEmergencyVaultTxBlocked(eng: ExecEngineHost,
  kind: ApyxVaultTxRecord['kind'],
  reason: string,
  immediateAlert: boolean,
): void {
  const msg = `Vault 应急风控操作（${kind}）受在途交易阻塞未能发出：${reason}。需立即止损时请在钱包页由冷钱包 Owner 提交 pause()`;
  eng.log(msg);
  const nowMs = eng.now();
  if (immediateAlert || !eng.lastVaultPendingBlockAlertAt || nowMs - eng.lastVaultPendingBlockAlertAt >= VAULT_CANCEL_FAIL_ALERT_MS) {
    eng.lastVaultPendingBlockAlertAt = nowMs;
    eng.onAlert?.('apyx-fault', `【Apyx Vault 应急撤单/急停受阻】${msg}`);
  }
}

/**
 * P1 #2：核查所有在途 Vault Operator 交易是否均已获得规范链尖回执且链上最新 nonce 已越过它们。
 * 仅当全部在途交易均已落块（有链尖回执且位于当前规范链）且最新 nonce 严格前进时，允许应急撤单与 emergencyPause 继续使用新 nonce 发出，
 * 绝不等 ~15 分钟 finalized 拖延止损；否则返回明确原因供记录日志并发出告警。
 */
async function inspectPendingVaultTxsForEmergencyBypass(eng: ExecEngineHost,
  rpc: RpcClient,
  vaultAddr: string,
  opAddr: string,
  pending: readonly ApyxVaultTxRecord[],
): Promise<{
  canBypass: boolean;
  tipConfirmedHashes: string[];
  maxPendingNonce: number;
  latestNonce: bigint | null;
  reason: string | null;
  nonceGroups: Map<number, {
    txs: ApyxVaultTxRecord[];
    hasAnyTipReceipt: boolean;
    hasCandidateReceipt: boolean;
    tipConfirmedCount: number;
    canonicalReceiptCount: number;
    hasError: boolean;
  }>;
}> {
  const emptyGroups = new Map<number, {
    txs: ApyxVaultTxRecord[];
    hasAnyTipReceipt: boolean;
    hasCandidateReceipt: boolean;
    tipConfirmedCount: number;
    canonicalReceiptCount: number;
    hasError: boolean;
  }>();
  if (pending.length === 0) {
    return { canBypass: true, tipConfirmedHashes: [], maxPendingNonce: -1, latestNonce: null, reason: null, nonceGroups: emptyGroups };
  }
  const maxPendingNonce = Math.max(...pending.map(tx => tx.nonce));
  const groupsByNonce = new Map<number, ApyxVaultTxRecord[]>();
  for (const tx of pending) {
    if (tx.status !== 'sent') {
      return {
        canBypass: false,
        tipConfirmedHashes: [],
        maxPendingNonce,
        latestNonce: null,
        reason: `在途交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）尚处于 ${tx.status} 状态，未完成广播确认`,
        nonceGroups: emptyGroups,
      };
    }
    if (lower(tx.operatorAddress) !== opAddr || lower(tx.vaultAddress) !== vaultAddr) {
      return {
        canBypass: false,
        tipConfirmedHashes: [],
        maxPendingNonce,
        latestNonce: null,
        reason: `存在归属其他 Operator/Vault 的在途交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）`,
        nonceGroups: emptyGroups,
      };
    }
    const list = groupsByNonce.get(tx.nonce);
    if (list) list.push(tx);
    else groupsByNonce.set(tx.nonce, [tx]);
  }
  try {
    const replies = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_getBlockByNumber', params: ['latest', false] },
      { method: 'eth_getTransactionCount', params: [opAddr, 'latest'] },
      ...pending.map(tx => ({ method: 'eth_getTransactionReceipt', params: [tx.txHash] as readonly unknown[] })),
    ]);
    const [chainReply, latestReply, nonceReply, ...receiptReplies] = replies;
    if (!chainReply?.ok || quantity(chainReply.result) !== ETH_MAINNET_CHAIN_ID) {
      return { canBypass: false, tipConfirmedHashes: [], maxPendingNonce, latestNonce: null, reason: '核验在途 Vault 交易链尖回执时 RPC 链编号无效', nonceGroups: emptyGroups };
    }
    if (!latestReply?.ok || latestReply.result == null) {
      return { canBypass: false, tipConfirmedHashes: [], maxPendingNonce, latestNonce: null, reason: '无法读取主网最新区块头以核验在途 Vault 交易', nonceGroups: emptyGroups };
    }
    if (!nonceReply?.ok) {
      return { canBypass: false, tipConfirmedHashes: [], maxPendingNonce, latestNonce: null, reason: '无法读取 Operator 链上最新 nonce', nonceGroups: emptyGroups };
    }
    const latest = parseApyxBlockHeader(latestReply.result);
    const latestNonce = quantity(nonceReply.result);
    const candidateReceipts: { tx: ApyxVaultTxRecord; blockNumber: number; blockHash: string; confirmations: number }[] = [];
    const unprovenOrValidReceiptNonces = new Set<number>();
    const groupErrors = new Map<number, string>();
    const noteGroupError = (nonce: number, msg: string) => {
      if (!groupErrors.has(nonce)) groupErrors.set(nonce, msg);
    };
    for (let i = 0; i < pending.length; i++) {
      const tx = pending[i]!;
      const receiptReply = receiptReplies[i];
      if (!receiptReply?.ok) {
        noteGroupError(tx.nonce, `查询在途 Vault 交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）链尖回执失败`);
        continue;
      }
      if (receiptReply.result == null) {
        // 同 nonce 双轨 RBF 下落选交易无回执属正常情况，按 nonce 组统一判定
        continue;
      }
      if (typeof receiptReply.result !== 'object') {
        unprovenOrValidReceiptNonces.add(tx.nonce);
        noteGroupError(tx.nonce, `在途 Vault 交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）链尖回执字段无效或身份不符`);
        continue;
      }
      const row = receiptReply.result as Record<string, unknown>;
      if (
        typeof row.transactionHash !== 'string' || lower(row.transactionHash) !== lower(tx.txHash)
        || typeof row.from !== 'string' || lower(row.from) !== opAddr
        || (row.status !== '0x1' && row.status !== '0x0')
        || typeof row.blockHash !== 'string' || !HASH_HEX_RE.test(row.blockHash)
      ) {
        unprovenOrValidReceiptNonces.add(tx.nonce);
        noteGroupError(tx.nonce, `在途 Vault 交易 ${tx.txHash.slice(0, 12)}…（nonce ${tx.nonce}）链尖回执字段无效或身份不符`);
        continue;
      }
      const blockNumBig = quantity(row.blockNumber);
      const blockNumber = Number(blockNumBig);
      if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || blockNumber > latest.number) {
        unprovenOrValidReceiptNonces.add(tx.nonce);
        noteGroupError(tx.nonce, `在途 Vault 交易 ${tx.txHash.slice(0, 12)}… 回执块高（${blockNumber}）超前当前链尖（${latest.number}）`);
        continue;
      }
      const confirmations = latest.number - blockNumber + 1;
      candidateReceipts.push({ tx, blockNumber, blockHash: lower(row.blockHash), confirmations });
    }

    const canonicalByNonce = new Map<number, { tx: ApyxVaultTxRecord; blockNumber: number; blockHash: string; confirmations: number }[]>();
    if (candidateReceipts.length > 0) {
      const uniqueBlockNums = [...new Set(candidateReceipts.map(c => c.blockNumber))];
      const blockReplies = await rpc.batch(
        uniqueBlockNums.map(num => ({ method: 'eth_getBlockByNumber', params: [toQuantity(num), false] as readonly unknown[] })),
      );
      const canonHashByNum = new Map<number, string | null>();
      for (let i = 0; i < uniqueBlockNums.length; i++) {
        const num = uniqueBlockNums[i]!;
        const blockReply = blockReplies[i];
        if (!blockReply?.ok || blockReply.result == null) {
          canonHashByNum.set(num, null);
          continue;
        }
        const canon = parseApyxBlockHeader(blockReply.result);
        canonHashByNum.set(num, canon.number === num ? canon.hash : null);
      }
      for (const item of candidateReceipts) {
        const canonHash = canonHashByNum.get(item.blockNumber);
        if (canonHash === null || canonHash === undefined) {
          unprovenOrValidReceiptNonces.add(item.tx.nonce);
          noteGroupError(item.tx.nonce, `无法核验在途 Vault 交易 ${item.tx.txHash.slice(0, 12)}… 所在区块 #${item.blockNumber} 的规范哈希`);
          continue;
        }
        if (canonHash !== item.blockHash) {
          noteGroupError(item.tx.nonce, `在途 Vault 交易 ${item.tx.txHash.slice(0, 12)}… 所在区块 #${item.blockNumber} 哈希与规范链不一致，等待重组收敛`);
          continue;
        }
        unprovenOrValidReceiptNonces.add(item.tx.nonce);
        const list = canonicalByNonce.get(item.tx.nonce);
        if (list) list.push(item);
        else canonicalByNonce.set(item.tx.nonce, [item]);
      }
    }

    const nonceGroups = new Map<number, {
      txs: ApyxVaultTxRecord[];
      hasAnyTipReceipt: boolean;
      hasCandidateReceipt: boolean;
      tipConfirmedCount: number;
      canonicalReceiptCount: number;
      hasError: boolean;
    }>();
    const tipConfirmedHashes: string[] = [];
    let firstFailureReason: string | null = null;
    const sortedNonces = [...groupsByNonce.keys()].sort((a, b) => a - b);
    for (const nonce of sortedNonces) {
      const txs = groupsByNonce.get(nonce)!;
      const canonical = canonicalByNonce.get(nonce) ?? [];
      const canonicalReceiptCount = canonical.length;
      const hasAnyTipReceipt = canonicalReceiptCount > 0;
      const hasCandidateReceipt = unprovenOrValidReceiptNonces.has(nonce);
      const tipConfirmed = canonical.filter(c => c.confirmations >= 2);
      const tipConfirmedCount = tipConfirmed.length;
      const grpErr = groupErrors.get(nonce);
      nonceGroups.set(nonce, {
        txs,
        hasAnyTipReceipt,
        hasCandidateReceipt,
        tipConfirmedCount,
        canonicalReceiptCount,
        hasError: grpErr !== undefined,
      });
      if (canonicalReceiptCount >= 2) {
        firstFailureReason ??= `同一 nonce ${nonce} 检测到 ${canonicalReceiptCount} 笔规范回执，链上状态异常，禁止绕过`;
        continue;
      }
      if (grpErr) {
        firstFailureReason ??= grpErr;
        continue;
      }
      if (canonicalReceiptCount === 1 && tipConfirmedCount === 0) {
        const r = canonical[0]!;
        firstFailureReason ??= `在途 Vault 交易 ${r.tx.txHash.slice(0, 12)}…（${r.tx.kind}，nonce ${nonce}）仅 ${r.confirmations} 确认（需 >= 2 确认）`;
        continue;
      }
      if (tipConfirmedCount !== 1) {
        const sample = txs[0]!;
        firstFailureReason ??= `在途 Vault 交易 ${sample.txHash.slice(0, 12)}…（${sample.kind}，nonce ${nonce}）尚未获得链尖回执`;
        continue;
      }
      if (latestNonce <= BigInt(nonce)) {
        const r = tipConfirmed[0]!;
        firstFailureReason ??= `Operator 链上最新 nonce（${latestNonce}）尚未越过在途 Vault 交易 ${r.tx.txHash.slice(0, 12)}…（nonce ${nonce}）`;
        continue;
      }
      // R3 P0：同 nonce 组内恰好 1 笔获得 >= 2 确认规范回执且 latestNonce > nonce，将该 nonce 组全部 txHash（含伴生 RBF）纳入排除列表
      for (const tx of txs) {
        tipConfirmedHashes.push(lower(tx.txHash));
      }
    }

    if (firstFailureReason !== null) {
      return {
        canBypass: false,
        tipConfirmedHashes: [],
        maxPendingNonce,
        latestNonce,
        reason: firstFailureReason,
        nonceGroups,
      };
    }
    return {
      canBypass: true,
      tipConfirmedHashes,
      maxPendingNonce,
      latestNonce,
      reason: null,
      nonceGroups,
    };
  } catch (error) {
    return {
      canBypass: false,
      tipConfirmedHashes: [],
      maxPendingNonce,
      latestNonce: null,
      reason: `核验在途 Vault 交易链尖状态失败：${sanitizeExecError(error)}`,
      nonceGroups: emptyGroups,
    };
  }
}

export function executeVaultOperatorTx(eng: ExecEngineHost,
  action: VaultOperatorTxAction,
  options: {
    reason: string;
    signal: AbortSignal;
    markDispatched?: () => void;
    throwOnError?: boolean;
    urgentGas?: boolean;
    allowAfterTipReceipt?: boolean;
    scopedCowCancel?: boolean;
  },
): Promise<{ tx: ApyxVaultTxRecord | null; broadcastOutcome?: 'sent' | 'unknown' | 'rejected'; error?: string; errorCode?: string }> {
  return eng.enqueueVaultTxWork(async () => {
    if (!eng.wallet || eng.walletMode() !== 'vault') {
      const err = new ContractError(409, 'vault_mode_required', '当前非 Vault 模式，无法执行链上金库风控交易');
      if (options.throwOnError) throw err;
      return { tx: null, error: err.message, errorCode: err.code };
    }
    const vaultAddr = eng.vaultAddress()!;
    const opAddr = eng.operatorAddress()!;
    const expectedCodeHash = walletExpectedCodeHash(eng.wallet)!;
    const rpc = eng.rpcForWallet(eng.wallet, options.signal);
    const pendingForOp = eng.store.listPendingVaultTxs().filter(
      tx => lower(tx.vaultAddress) === vaultAddr || lower(tx.operatorAddress) === opAddr,
    );
    let excludeVaultTxHashes: string[] = [];
    let minAllowedNonce = -1;
    let rbfOverride: { nonce: number; minMaxFeePerGas: bigint; minPriorityFeePerGas: bigint } | null = null;
    if (pendingForOp.length > 0) {
      if (options.allowAfterTipReceipt) {
        const bypass = await inspectPendingVaultTxsForEmergencyBypass(eng, rpc, vaultAddr, opAddr, pendingForOp);
        if (bypass.canBypass) {
          excludeVaultTxHashes = bypass.tipConfirmedHashes;
          minAllowedNonce = bypass.maxPendingNonce;
          eng.log(
            `在途 Vault 交易（${excludeVaultTxHashes.length} 笔，最高 nonce=${minAllowedNonce}）已获 >=2 链尖确认且链上 nonce=${bypass.latestNonce} 已前进，放行应急 ${action.kind}`,
          );
        } else {
          // P1-6 & R3 Round-2 P2：在途 Vault 交易为普通撤单（或同级更低优先级）且 < 2 确认或尚无回执无法发 nonce+1 时，
          // 对紧急 emergency_pause / 紧急 invalidate_orders / bump_epoch 支持同 nonce 高 Gas RBF（>= 1.25x），原行保留 sent 双轨对账；
          // 跨多 nonce 待终局场景下，若所有严格更低的 nonce 组均满足 bypass 条件且最高 nonce 组尚未落块，同样放开对最高 nonce 组的同 nonce 高 Gas RBF。
          const rbfEligibleAction = action.kind === 'emergency_pause'
            || action.kind === 'bump_epoch'
            || action.kind === 'advance_kyber_nonce'
            || ((action.kind === 'invalidate_orders' || action.kind === 'cancel_kyber_orders') && Boolean(options.urgentGas));
          const allSameOpAndVault = pendingForOp.every(
            tx => tx.status === 'sent' && lower(tx.operatorAddress) === opAddr && lower(tx.vaultAddress) === vaultAddr,
          );
          const sortedUniqueNonces = [...new Set(pendingForOp.map(tx => tx.nonce))].sort((a, b) => a - b);
          const targetRbfNonce = sortedUniqueNonces.length > 0 ? sortedUniqueNonces[sortedUniqueNonces.length - 1]! : -1;
          const targetNonceGroup = targetRbfNonce >= 0 ? bypass.nonceGroups.get(targetRbfNonce) : undefined;
          const targetNonceTxs = targetNonceGroup?.txs ?? pendingForOp.filter(tx => tx.nonce === targetRbfNonce);
          const hasEmergencyPauseInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'emergency_pause');
          const hasCowInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'invalidate_orders' || tx.kind === 'bump_epoch');
          const hasBumpEpochInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'bump_epoch');
          const hasKyberInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'cancel_kyber_orders' || tx.kind === 'advance_kyber_nonce');
          const hasAdvanceKyberInTargetNonce = targetNonceTxs.some(tx => tx.kind === 'advance_kyber_nonce');
          // P0-3（L222）+ P0-4：跨协议同 nonce RBF 严禁互相吞噬——只有 emergency_pause 可覆盖任意通道，
          // CoW 动作（bump_epoch/invalidate_orders）与 Kyber 动作（advance_kyber_nonce/cancel_kyber_orders）互不替换，低级逐单撤单不得覆盖全量 epoch/nonce 推进，
          // 且同类逐单撤单同 nonce RBF 必须严格包含 targetNonceTxs 全部同类 orderUids 并集（严禁不相交/子集吞噬在途撤单）。
          const coversPendingInvalidateUnion = action.kind === 'invalidate_orders' && (() => {
            const nextUids = new Set(action.orderUids.map(u => u.toLowerCase()));
            for (const tx of targetNonceTxs) {
              if (tx.kind === 'invalidate_orders') {
                for (const u of tx.orderUids) {
                  if (!nextUids.has(u.toLowerCase())) return false;
                }
              }
            }
            return true;
          })();
          const coversPendingKyberCancelUnion = action.kind === 'cancel_kyber_orders' && (() => {
            const nextHashes = new Set(action.orders.map(o => computeKyberOrderDigest(o).toLowerCase()));
            for (const tx of targetNonceTxs) {
              if (tx.kind === 'cancel_kyber_orders') {
                for (const h of tx.orderUids) {
                  if (!nextHashes.has(h.toLowerCase())) return false;
                }
              }
            }
            return true;
          })();
          const rbfPriorityAllowed = action.kind === 'emergency_pause'
            || (action.kind === 'bump_epoch' && !hasEmergencyPauseInTargetNonce && !hasKyberInTargetNonce)
            || (action.kind === 'invalidate_orders' && !hasEmergencyPauseInTargetNonce && !hasKyberInTargetNonce && !hasBumpEpochInTargetNonce && coversPendingInvalidateUnion)
            || (action.kind === 'advance_kyber_nonce' && !hasEmergencyPauseInTargetNonce && !hasCowInTargetNonce)
            || (action.kind === 'cancel_kyber_orders' && !hasEmergencyPauseInTargetNonce && !hasCowInTargetNonce && !hasAdvanceKyberInTargetNonce && coversPendingKyberCancelUnion);
          const lowerNonces = sortedUniqueNonces.slice(0, -1);
          const allLowerNoncesBypassed = lowerNonces.length === 0 || (
            bypass.latestNonce !== null
            && lowerNonces.every(n => {
              const grp = bypass.nonceGroups.get(n);
              return grp !== undefined
                && !grp.hasError
                && grp.tipConfirmedCount === 1
                && grp.canonicalReceiptCount === 1
                && bypass.latestNonce! > BigInt(n);
            })
          );
          // R3 P0：进入同 nonce 高 Gas RBF 前强断言 latestNonce 未越过目标 nonce 且组内尚无 >=1 确认规范回执，严禁向已消耗死 nonce 广播 RBF
          const rbfNonceStillOpen = lowerNonces.length === 0
            ? (bypass.latestNonce === null || bypass.latestNonce <= BigInt(targetRbfNonce))
            : (bypass.latestNonce !== null && targetNonceGroup !== undefined && bypass.latestNonce <= BigInt(targetRbfNonce));
          const rbfNoTipReceipt = !(targetNonceGroup?.hasAnyTipReceipt) && !(targetNonceGroup?.hasCandidateReceipt);
          if (
            rbfEligibleAction && !options.scopedCowCancel
            && allSameOpAndVault
            && targetRbfNonce >= 0
            && allLowerNoncesBypassed
            && rbfPriorityAllowed
            && rbfNonceStillOpen
            && rbfNoTipReceipt
            && eng.store.canRbfVaultNonce(opAddr, targetRbfNonce)
          ) {
            let maxPrevFee = 0n;
            let maxPrevTip = 0n;
            for (const tx of targetNonceTxs) {
              const f = BigInt(tx.maxFeePerGas);
              const p = BigInt(tx.maxPriorityFeePerGas);
              if (f > maxPrevFee) maxPrevFee = f;
              if (p > maxPrevTip) maxPrevTip = p;
            }
            const bump125 = (v: bigint): bigint => (v * 125n + 99n) / 100n;
            rbfOverride = {
              nonce: targetRbfNonce,
              minMaxFeePerGas: bump125(maxPrevFee),
              minPriorityFeePerGas: bump125(maxPrevTip),
            };
            if (lowerNonces.length > 0) {
              const excluded: string[] = [];
              for (const n of lowerNonces) {
                for (const tx of bypass.nonceGroups.get(n)!.txs) excluded.push(lower(tx.txHash));
              }
              for (const tx of targetNonceTxs) excluded.push(lower(tx.txHash));
              excludeVaultTxHashes = excluded;
            } else {
              excludeVaultTxHashes = pendingForOp.map(tx => lower(tx.txHash));
            }
            eng.log(
              lowerNonces.length > 0
                ? `在途 Vault 交易（低 nonce [${lowerNonces.join(',')}] 均已 >=2 确认，最高 nonce=${targetRbfNonce} 尚未落块）不满足整体绕过条件（${bypass.reason ?? '未落块'}），改用同 nonce 高 Gas RBF 升级发出 ${action.kind}`
                : `在途 Vault 交易（nonce=${targetRbfNonce}）暂不满足 >=2 确认绕过条件（${bypass.reason ?? '未落块'}），改用同 nonce 高 Gas RBF 升级发出 ${action.kind}`,
            );
          } else {
            let detail = bypass.reason ?? '已有在途 Vault 交易尚无 >=2 链尖确认或 nonce 未前进';
            if (
              targetRbfNonce >= 0
              && bypass.latestNonce !== null
              && bypass.latestNonce > BigInt(targetRbfNonce)
              && !detail.includes('确认')
            ) {
              detail = `${detail}；Operator 链上最新 nonce（${bypass.latestNonce}）已消耗 nonce ${targetRbfNonce}，等待下一块达到 >=2 确认，禁止向已消耗 nonce 广播 RBF`;
            }
            reportEmergencyVaultTxBlocked(eng, action.kind, detail, action.kind === 'emergency_pause' || Boolean(options.urgentGas));
            const err = new ContractError(
              409,
              'vault_tx_pending',
              `${detail}。需立即急停时，请在钱包页生成 pause() 调用并由冷 Owner 的独立账户提交，在途原哈希继续核对`,
            );
            if (options.throwOnError) throw err;
            return { tx: null, error: err.message, errorCode: err.code };
          }
        }
      } else {
        const err = new ContractError(409, 'vault_tx_pending', '已有在途 Vault 链上交易等待确认');
        if (options.throwOnError) throw err;
        return { tx: null, error: err.message, errorCode: err.code };
      }
    }

    let plan;
    try {
      plan = await planVaultOperatorTx(rpc, vaultAddr, opAddr, expectedCodeHash, action, {
        urgentGas: rbfOverride ? true : options.urgentGas,
        overrideNonce: rbfOverride?.nonce,
        minMaxFeePerGas: rbfOverride?.minMaxFeePerGas,
        minPriorityFeePerGas: rbfOverride?.minPriorityFeePerGas,
      });
    } catch (error) {
      const errorCode = error instanceof ContractError ? error.code : undefined;
      if (options.throwOnError) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `估算 Vault 链上交易失败：${sanitizeExecError(error)}`);
      }
      await eng.refreshWalletOnchainState(options.signal, true).catch(() => undefined);
      return { tx: null, error: eng.handleVaultTxFailure(error, action.kind), errorCode };
    }

    if (!rbfOverride && minAllowedNonce >= 0 && plan.nonce <= minAllowedNonce) {
      const detail = `计划 nonce(${plan.nonce}) 未越过在途 Vault 交易最高 nonce(${minAllowedNonce})，疑似链尖回退，已拒绝重用 nonce`;
      reportEmergencyVaultTxBlocked(eng, action.kind, detail, true);
      const err = new ContractError(409, 'vault_tx_pending', detail);
      if (options.throwOnError) throw err;
      return { tx: null, error: err.message, errorCode: err.code };
    }

    let signed: ReturnType<typeof signVaultOperatorTx>;
    let rec: ApyxVaultTxRecord;
    try {
      await eng.checkWalletNonceBeforeSigning(
        rpc,
        opAddr,
        plan.nonce,
        undefined,
        excludeVaultTxHashes.length > 0 ? { excludeVaultTxHashes } : undefined,
      );
      if (eng.vaultAddress() !== vaultAddr || eng.operatorAddress() !== opAddr || options.signal.aborted) {
        throw new ContractError(409, 'wallet_changed', '原 Vault、Operator 或运行状态已变化');
      }
      if (options.scopedCowCancel && action.kind === 'invalidate_orders') {
        const nowSec = Math.floor(eng.now() / 1000);
        const pending = eng.pendingVaultCancelUids(vaultAddr);
        if (pending === null || action.orderUids.some(uid => {
          const row = eng.store.getCowOrder(uid);
          return !row || row.status !== 'canceling' || row.cancelRequestedAt !== null || !canCancelProvisionalState(row, nowSec) || pending.has(uid);
        })) return { tx: null, error: '等待 nonce 或估算 Gas 期间撤单目标状态已变化，下次只处理仍有效的 UID' };
      }
      signed = signVaultOperatorTx(plan, walletOperatorPrivateKey(eng.requireActiveWalletOnDisk()));
      const t = eng.now();
      rec = {
        txHash: signed.hash,
        vaultAddress: vaultAddr,
        operatorAddress: opAddr,
        kind: signed.kind,
        orderUids: signed.orderUids,
        kyberOrdersJson: signed.kyberOrdersJson ?? null,
        nonce: signed.nonce,
        gasLimit: signed.gasLimit,
        maxFeePerGas: signed.maxFeePerGas,
        maxPriorityFeePerGas: signed.maxPriorityFeePerGas,
        worstFeeWei: signed.worstFeeWei,
        status: 'prepared',
        blockNumber: null,
        blockHash: null,
        createdAt: t,
        updatedAt: t,
        error: options.reason,
      };
      // L095 / L212：链上广播前先落盘 prepared（包含 nonce 冲突保护，遵循 options.throwOnError）
      eng.store.tx(() => {
        eng.store.insertVaultTx(rec, true);
      });
      eng.store.beginWalletBroadcast('vault', rec.txHash);
    } catch (error) {
      if (options.throwOnError) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `签署 Vault 链上交易前校验失败：${sanitizeExecError(error)}`);
      }
      return { tx: null, error: sanitizeExecError(error) };
    }

    try {
      const res = await broadcastSignedTransaction(rpc, signed);
      if (res.outcome === 'rejected') {
        const cleanReason = sanitizeExecError(res.reason, 160);
        const rejectedRec: ApyxVaultTxRecord = { ...rec, status: 'rejected', updatedAt: eng.now(), error: cleanReason };
        eng.store.updateVaultTx(rejectedRec);
        if (options.throwOnError) {
          throw new ContractError(502, 'tx_rejected', `以太坊节点拒绝 Vault 链上交易：${cleanReason}`);
        }
        await eng.refreshWalletOnchainState(options.signal, true).catch(() => undefined);
        return {
          tx: rejectedRec,
          broadcastOutcome: 'rejected',
          error: eng.handleVaultTxFailure(new ContractError(502, 'tx_rejected', cleanReason), signed.kind),
        };
      }
      options.markDispatched?.();
      const isUnknown = res.outcome === 'unknown';
      const unknownReason = isUnknown ? sanitizeExecError(res.reason) : undefined;
      const sentRec: ApyxVaultTxRecord = {
        ...rec,
        status: 'sent',
        updatedAt: eng.now(),
        error: isUnknown ? `广播结果待核对：${unknownReason}` : options.reason,
      };
      eng.store.updateVaultTx(sentRec);
      return { tx: sentRec, broadcastOutcome: isUnknown ? 'unknown' : 'sent', ...(unknownReason ? { error: unknownReason } : {}) };
    } catch (error) {
      if (error instanceof ContractError) throw error;
      options.markDispatched?.();
      const unknownReason = sanitizeExecError(error);
      const sentRec: ApyxVaultTxRecord = {
        ...rec,
        status: 'sent',
        updatedAt: eng.now(),
        error: `广播结果待核对：${unknownReason}`,
      };
      eng.store.updateVaultTx(sentRec);
      return { tx: sentRec, broadcastOutcome: 'unknown', error: unknownReason };
    }
  });
}

export function scheduleLegacyReceipts(eng: ExecEngineHost, signal: AbortSignal): void {
  if (!eng.wallet || eng.legacyReceiptWork) return;
  const wallet = eng.wallet, epoch = eng.walletEpoch;
  const rows = eng.store.legacyReceipts(walletOperatorAddress(wallet), walletVaultAddress(wallet), eng.now());
  if (!rows.length) return;
  const rpc = eng.rpcForWallet(wallet, signal);
  const work = (async () => {
    for (const row of rows) {
      if (signal.aborted || eng.draining || eng.closed || eng.walletEpoch !== epoch) return;
      const searches: ApyxReceiptSearches = new Map();
      searches.set(row.hash, row.search);
      const result = await checkApproveReceipt(rpc, row.sender, row.hash, row.nonce, {
        now: eng.now, searches, submittedAt: row.createdAt,
        knownBlock: row.blockNumber !== null && row.blockHash ? { number: row.blockNumber, hash: row.blockHash } : undefined,
      }).catch(() => ({ state: 'pending' as const, blockNumber: null, blockHash: null, detail: '无法核实旧交易的主网身份或回执，请核对原地址、nonce 和节点' }));
      if (signal.aborted || eng.draining || eng.closed || eng.walletEpoch !== epoch) return;
      // 只校正交易表，保留原 UID。CoW 成交/作废由 UID 跟踪处理；旧结果禁止重放交易业务回调。
      eng.store.updateLegacyReceipt(row, result, searches.get(row.hash), eng.now());
    }
  })().catch(error => eng.log(`核对历史链上交易失败：${sanitizeExecError(error)}`)).finally(() => {
    if (eng.legacyReceiptWork === work) eng.legacyReceiptWork = null;
  });
  eng.legacyReceiptWork = work;
}

export async function reconcilePendingApproves(eng: ExecEngineHost, signal: AbortSignal): Promise<void> {
  if (!eng.wallet) return;
  const epoch = eng.walletEpoch;
  const pending = eng.store.listPendingApproveTxs(walletOperatorAddress(eng.wallet));
  if (pending.length === 0) return;
  const rpc = eng.rpcForWallet(eng.wallet, signal);
  for (const tx of pending) {
    if (signal.aborted || epoch !== eng.walletEpoch) break;
    if (eng.store.closeNeverBroadcast('approve', tx.txHash, eng.now())) continue;
    try {
      if (!eng.receiptSearches.has(tx.txHash)) eng.receiptSearches.set(tx.txHash, eng.store.loadPendingReceiptSearch('approve', tx.txHash));
      const res = await checkApproveReceipt(rpc, tx.owner, tx.txHash, tx.nonce, {
        submittedAt: tx.createdAt,
        searches: eng.receiptSearches,
        now: eng.now,
      });
      if (signal.aborted || eng.closed || epoch !== eng.walletEpoch) return;
      if (res.state === 'pending') eng.store.savePendingReceiptSearch('approve', tx.txHash, eng.receiptSearches.get(tx.txHash));
      if (res.state === 'pending' && res.detail && res.detail !== tx.error) {
        eng.store.notePendingTx('approve', tx.txHash, res.detail, eng.now());
      }
      if (res.state !== 'pending') {
        const changed = eng.store.updateApproveTx({
          ...tx,
          status: res.state,
          blockNumber: res.blockNumber,
          blockHash: res.blockHash,
          updatedAt: eng.now(),
          error: res.state === 'reverted' ? '授权交易链上回滚' : res.detail ?? null,
        }, true);
        if (changed && res.state === 'confirmed') {
          await eng.refreshWalletOnchainState(signal, true).catch(() => undefined);
        }
      }
    } catch (error) {
      eng.log(`核对授权回执失败：${sanitizeExecError(error)}`);
    }
  }
}

export function hasProvenKyberCancel(eng: ExecEngineHost, order: ApyxKyberOrderRecord): boolean {
  const maker = order.vaultAddress ?? order.owner;
  const nonce = eng.store.getMeta(verifiedKyberNonceKey(maker)) ?? eng.store.getMeta(verifiedKyberNonceKey(order.owner));
  return (nonce !== null && BigInt(nonce) > BigInt(order.protocolNonce))
    || eng.store.hasConfirmedKyberOrderCancel(maker, order.orderHash)
    || (maker.toLowerCase() !== order.owner.toLowerCase() && eng.store.hasConfirmedKyberOrderCancel(order.owner, order.orderHash))
    || eng.store.getMeta(verifiedKyberCancelKey(order.orderHash)) !== null;
}

async function recordVaultReceipt(eng: ExecEngineHost, receipt: ApyxVaultTxRecord, rpc: RpcClient, signal: AbortSignal, epoch: number): Promise<boolean> {
  const byNonce = receipt.kind === 'advance_kyber_nonce' || receipt.kind === 'emergency_pause';
  if (receipt.status !== 'confirmed' || (!byNonce && receipt.kind !== 'cancel_kyber_orders')) {
    return eng.store.updateVaultTx(receipt, true);
  }
  const vault = lower(receipt.vaultAddress);
  const hashes = new Set(receipt.orderUids.map(lower));
  const targets = eng.store.listActiveKyberOrders('live').filter(order => isLiveKyberOrderInVault(order, vault)
    && (byNonce || hashes.has(lower(order.orderHash))));
  if (targets.length === 0 && !(byNonce && eng.store.hasAttentionKyberOrder('live', vault))) {
    return eng.store.updateVaultTx(receipt, true);
  }

  let nonce: bigint | null = null;
  let waiting: string | null = null;
  if (byNonce) {
    try {
      if (!receipt.blockHash) throw new Error('缺少规范回执区块哈希');
      // 旧版 emergencyPause 允许协议 nonce 推进失败，重复暂停也可能成功返回。
      nonce = await readKyberNonceAtBlock(rpc, vault, receipt.blockHash as Hex);
    } catch (err) {
      waiting = `Vault ${receipt.kind} 回执已确认，暂无法核实该块的 Kyber 协议 nonce，继续对账：${sanitizeExecError(err)}`;
    }
  }
  if (signal.aborted || eng.closed || epoch !== eng.walletEpoch) return false;

  const nowMs = eng.now();
  let stillAtRisk = 0;
  const changed = eng.store.tx(() => {
    // nonce 暂时读不到时保留原哈希与已核实的块，重启后仍从在途队列继续核验。
    // 最终回执和关联订单一次落库，避免交易先终态、订单永久漏掉。
    if (!eng.store.updateVaultTx({ ...receipt, status: waiting ? 'sent' : receipt.status, error: waiting ?? receipt.error }, !waiting)) return false;
    if (nonce !== null) {
      const knownNonce = eng.store.getMeta(verifiedKyberNonceKey(vault));
      if (knownNonce === null || nonce > BigInt(knownNonce)) eng.store.setMeta(verifiedKyberNonceKey(vault), nonce.toString());
    }
    const keepKyberCanceling = eng.status === 'halted' || eng.haltReason !== null;
    for (const target of targets) {
      const order = eng.store.getKyberOrder(target.orderHash);
      if (!order || !isTrackingKyberStatus(order.status)) continue;
      if (waiting) {
        if (order.createdAt <= receipt.createdAt && order.error !== waiting && !eng.hasProvenKyberCancel(order)) {
          eng.store.updateKyberOrder({ ...order, updatedAt: nowMs, error: waiting });
        }
        continue;
      }
      const orderNonce = byNonce ? BigInt(order.protocolNonce) : null;
      if (nonce !== null && orderNonce !== null && nonce <= orderNonce) {
        // 更高代次的其他挂单未被这笔交易覆盖。只解开本轮实际进入撤单状态的订单。
        if (order.createdAt > receipt.createdAt || (nonce < orderNonce && order.status !== 'canceling')) continue;
        // 原回执重试可能晚于另一笔已经核实的全撤或逐单硬撤。历史相同 nonce 不能推翻较新的失效证据。
        if (eng.hasProvenKyberCancel(order)) continue;
        const detail = nonce === orderNonce
          ? `回执块的 Kyber 协议 nonce 仍为下单值 ${nonce}，本单仍可能成交`
          : `回执块的 Kyber 协议 nonce ${nonce} 低于本单的 ${orderNonce}，未证明本单失效`;
        const otherPending = hasPendingVaultKyberCancelFor(eng.store, order, receipt);
        const error = `${detail}，${otherPending
          ? '继续核对其他在途撤单'
          : (keepKyberCanceling && order.status === 'canceling'
            ? '停机态保持 canceling，可逐单硬撤或重新递增协议 nonce'
            : '可逐单硬撤或重新递增协议 nonce')}`;
        // #104 P1-1（对齐 L1313/L1438/L1484）：停机态保持 status='canceling' 仅清 cancelRequestedAt=null，避免脱离自动补撤与冷启动阻断。
        if (!otherPending && order.status === 'canceling' && !keepKyberCanceling) {
          eng.store.rollbackKyberCancelingOrder({
            orderHash: order.orderHash, updatedAt: nowMs, error,
          });
        } else {
          eng.store.updateKyberOrder({ ...order, cancelRequestedAt: otherPending ? order.cancelRequestedAt : null, updatedAt: nowMs, error });
        }
        stillAtRisk++;
        continue;
      }
      eng.store.updateKyberOrder({
        ...order, status: 'canceling', cancelRequestedAt: order.cancelRequestedAt ?? nowMs, updatedAt: nowMs,
        error: nonce === null
          ? 'Vault cancelProtocolOrders 已链上确认，等待成交与撤单终局结清'
          : `回执块的 Kyber 协议 nonce 已从下单值 ${orderNonce} 推进至 ${nonce}，本单已失效，等待成交结清`,
      });
    }
    return true;
  });
  if (changed && stillAtRisk > 0) {
    eng.onAlert?.('apyx-fault', `【Apyx Kyber 撤单待处理】Vault ${receipt.kind} 已确认，${stillAtRisk} 笔订单的协议 nonce 未证实失效，请核对在途撤单或继续硬撤`);
  }
  return changed && !waiting;
}

export async function reconcilePendingVaultTxs(eng: ExecEngineHost, signal: AbortSignal, cancelWakeHashes?: ReadonlySet<string>): Promise<Set<number>> {
  const filledBuyTiers = new Set<number>();
  if (!eng.wallet || !eng.vaultAddress()) return filledBuyTiers;
  const epoch = eng.walletEpoch, sender = walletOperatorAddress(eng.wallet);
  const pending = eng.store.listPendingVaultTxs(eng.vaultAddress()!).filter(tx => tx.operatorAddress.toLowerCase() === sender
    && (!cancelWakeHashes || cancelWakeHashes.has(tx.txHash)));
  if (pending.length === 0) return filledBuyTiers;
  const rpc = eng.rpcForWallet(eng.wallet, signal);
  const deferredReplaced: { tx: ApyxVaultTxRecord; res: Awaited<ReturnType<typeof checkApproveReceipt>> }[] = [];
  for (const tx of pending) {
    if (signal.aborted || epoch !== eng.walletEpoch) break;
    if (eng.store.closeNeverBroadcast('vault', tx.txHash, eng.now())) continue;
    try {
      if (!eng.receiptSearches.has(tx.txHash)) eng.receiptSearches.set(tx.txHash, eng.store.loadPendingReceiptSearch('vault', tx.txHash));
      const checkKey = `${epoch}:${tx.txHash}`;
      let check = eng.vaultReceiptChecks.get(checkKey);
      if (!check) {
        check = checkApproveReceipt(rpc, tx.operatorAddress, tx.txHash, tx.nonce, {
          submittedAt: tx.createdAt, searches: eng.receiptSearches, now: eng.now,
          knownBlock: tx.blockNumber !== null && tx.blockHash ? { number: tx.blockNumber, hash: tx.blockHash } : undefined,
        }).finally(() => eng.vaultReceiptChecks.delete(checkKey));
        eng.vaultReceiptChecks.set(checkKey, check);
      }
      const res = await check;
      if (signal.aborted || eng.closed || epoch !== eng.walletEpoch) return filledBuyTiers;
      if (cancelWakeHashes && res.state === 'confirmed' && res.blockNumber !== null && res.blockHash !== null) {
        // 只确认撤单已上链，保留完整回执给正常巡检结算可能的成交。后台唤醒不等待订单簿。
        eng.store.recordScopedCowCancelReceipt({ ...tx, status: 'confirmed', updatedAt: eng.now() });
        eng.confirmedUidCancelBlocks.set(lower(tx.txHash), { number: res.blockNumber, hash: lower(res.blockHash) });
        continue;
      }
      if (res.state === 'pending') {
        eng.store.savePendingReceiptSearch('vault', tx.txHash, eng.receiptSearches.get(tx.txHash));
        if (res.detail && res.detail !== tx.error) eng.store.notePendingTx('vault', tx.txHash, res.detail, eng.now());
        continue;
      }
      // R3 P0：同拍双轨 RBF（created_at 升序可能先检到被替换原交易）将 replaced 延至本轮 confirmed/reverted 落盘后统一处理，
      // 避免在伴生 RBF 尚未写入 confirmed 前误清 cancelRequestedAt 或误报 apyx-fault。
      if (res.state === 'replaced') {
        deferredReplaced.push({ tx, res });
        continue;
      }
      const nowMs = eng.now();
      const changed = await recordVaultReceipt(eng, {
        ...tx,
        status: res.state,
        blockNumber: res.blockNumber,
        blockHash: res.blockHash,
        updatedAt: nowMs,
        error: res.state === 'reverted' ? 'Vault 链上风控交易执行回滚' : res.detail ?? null,
      }, rpc, signal, epoch);
      if (!changed) continue;

      const uids = tx.orderUids.map(x => x.toLowerCase());

      if (res.state === 'confirmed') {
        eng.lastVaultCancelFailAt = 0;
        eng.lastVaultCancelFailEthWei = null;
        await eng.refreshWalletOnchainState(signal, true).catch(() => undefined);
        if (tx.kind === 'invalidate_orders') {
          let hadLiveFill = false;
          for (const uid of uids) {
            if (signal.aborted) break;
            const local = eng.store.getCowOrder(uid);
            if (!local || !isTrackingCowStatus(local.status)) continue;
            const fill = await eng.tryReadCowFill(local, signal);
            if (!fill) continue;
            if (fill.amount > 0n && fill.amount !== COW_INVALIDATED_FILLED_AMOUNT) {
              let remote: CowRemoteOrder | null;
              try {
                remote = await eng.cow.getOrder(uid, signal);
              } catch (err) {
                if (isActiveProvisionalFill(local) && local.provisionalSellRaw != null && local.provisionalBuyRaw != null) {
                  const promo = await eng.reconcileCowWithoutDetails(local, signal, `Vault 作废回执后 CoW 查单失败，改用已落盘预对冲明细核验：${sanitizeExecError(err)}`, fill);
                  if (promo.isLiveFill) {
                    hadLiveFill = true;
                    if (promo.buyUsdcRaw > 0n) {
                      if (local.tierIndex !== null) filledBuyTiers.add(local.tierIndex);
                      eng.recordUnverifiedLiveBuyFill(epoch, local.tierIndex, promo);
                    }
                  }
                } else if (!signal.aborted && epoch === eng.walletEpoch) {
                  eng.notePendingCowOrder(local, `Vault 作废回执发现链上已成交，但 CoW API 查单失败，待下一拍重试：${sanitizeExecError(err)}`);
                }
                continue;
              }
              if (remote) {
                const fillInfo = await eng.applyRemoteCowOrderState(local, remote, signal, fill);
                if (fillInfo.isLiveFill) {
                  hadLiveFill = true;
                  if (fillInfo.buyUsdcRaw > 0n) {
                    if (local.tierIndex !== null) filledBuyTiers.add(local.tierIndex);
                    eng.recordUnverifiedLiveBuyFill(epoch, local.tierIndex, fillInfo);
                  }
                }
                continue;
              }
            }
            const fallbackFill = await eng.reconcileCowWithoutDetails(local, signal, 'Vault 作废回执等待订单结算明细', fill);
            if (fallbackFill.isLiveFill) {
              hadLiveFill = true;
              if (fallbackFill.buyUsdcRaw > 0n) {
                if (local.tierIndex !== null) filledBuyTiers.add(local.tierIndex);
                eng.recordUnverifiedLiveBuyFill(epoch, local.tierIndex, fallbackFill);
              }
            }
          }
          if (hadLiveFill && eng.wallet && !signal.aborted && !eng.draining) {
            await eng.refreshWalletOnchainState(signal, true).catch(() => undefined);
          }
        } else if (tx.kind === 'emergency_pause' || tx.kind === 'bump_epoch') {
          const txVault = lower(tx.vaultAddress);
          for (const order of eng.store.listTrackingCowOrders('live')) {
            if (order.walletMode !== 'vault' || lower(order.owner) !== txVault) continue;
            if (order.status === 'canceling' || (tx.kind === 'emergency_pause' && ['prepared', 'open', 'unknown'].includes(order.status))) {
              eng.store.updateCowOrder({
                ...order,
                status: 'canceling',
                cancelRequestedAt: order.cancelRequestedAt ?? nowMs,
                updatedAt: nowMs,
                error: tx.kind === 'emergency_pause' ? 'Vault emergencyPause 已链上确认' : 'Vault orderEpoch 已递增，旧挂单已失效',
              });
            }
          }
        }
      } else {
        // reverted：解除已送达锁以便下拍重试或人工介入（含 emergency_pause 双通道恢复）；
        // #90 P1-2：停机态下保持 status='canceling' 仅清 cancelRequestedAt=null，避免脱离自动补撤与冷启动阻断。
        const resetUids = new Set(uids);
        const keepKyberCanceling = eng.status === 'halted' || eng.haltReason !== null;
        if (tx.kind === 'cancel_kyber_orders' || tx.kind === 'advance_kyber_nonce' || tx.kind === 'emergency_pause') {
          for (const kOrder of eng.store.listActiveKyberOrders('live')) {
            if (kOrder.status === 'canceling' && isLiveKyberOrderInVault(kOrder, lower(tx.vaultAddress)) && kOrder.createdAt <= tx.createdAt) {
              if (tx.kind !== 'cancel_kyber_orders' || resetUids.has(kOrder.orderHash.toLowerCase())) {
                if (hasPendingVaultKyberCancelFor(eng.store, kOrder) || eng.hasProvenKyberCancel(kOrder)) continue;
                if (keepKyberCanceling) {
                  eng.store.updateKyberOrder({
                    orderHash: kOrder.orderHash,
                    status: 'canceling',
                    cancelRequestedAt: null,
                    updatedAt: nowMs,
                    error: `Vault 链上 Kyber 撤单交易（${tx.kind}）回滚，停机态保持 canceling 待重发`,
                  });
                } else {
                  eng.store.rollbackKyberCancelingOrder({
                    orderHash: kOrder.orderHash,
                    updatedAt: nowMs,
                    error: `Vault 链上 Kyber 撤单交易（${tx.kind}）回滚，已回退原状态待重发`,
                  });
                }
              }
            }
          }
        }
        if (tx.kind !== 'cancel_kyber_orders' && tx.kind !== 'advance_kyber_nonce') {
          for (const order of eng.store.listTrackingCowOrders('live')) {
            if (order.status === 'canceling' && order.walletMode === 'vault' && lower(order.owner) === lower(tx.vaultAddress)) {
              if ((tx.kind !== 'invalidate_orders' || resetUids.has(order.orderUid.toLowerCase())) && !eng.hasPendingVaultCancelFor(order)
                  && !eng.store.isUidOnlyCowCancel(order.orderUid)) {
                eng.store.updateCowOrder({
                  ...order,
                  cancelRequestedAt: null,
                  updatedAt: nowMs,
                  error: `Vault 链上撤单交易（${tx.kind}）回滚，待重发`,
                });
              }
            }
          }
        }
        eng.onAlert?.('apyx-fault', `【Apyx Vault 链上风控交易异常】动作 ${tx.kind}（${tx.txHash.slice(0, 12)}…）链上回滚`);
      }
    } catch (error) {
      eng.log(`核对 Vault 链上交易回执失败：${sanitizeExecError(error)}`);
    }
  }

  if (!signal.aborted && !eng.closed && epoch === eng.walletEpoch) {
    for (const { tx, res } of deferredReplaced) {
      if (signal.aborted || eng.closed || epoch !== eng.walletEpoch) break;
      const nowMs = eng.now();
      const confirmedSiblings = eng.store.listConfirmedVaultTxsByNonce(tx.vaultAddress, tx.operatorAddress, tx.nonce)
        .filter(c => c.status === 'confirmed');
      const replHash = res.replacementTxHash ? lower(res.replacementTxHash) : null;
      let ownConfirmed = replHash
        ? confirmedSiblings.find(c => lower(c.txHash) === replHash) ?? null
        : confirmedSiblings[0] ?? null;
      // 同 (vault, operator, nonce) 伴生交易的最终回执决定实际作废范围。
      if (!ownConfirmed && replHash) {
        const ownPendingSibling = eng.store.listPendingVaultTxs(tx.vaultAddress).find(
          p => lower(p.vaultAddress) === lower(tx.vaultAddress)
            && lower(p.operatorAddress) === lower(tx.operatorAddress)
            && p.nonce === tx.nonce
            && lower(p.txHash) === replHash
            && lower(p.txHash) !== lower(tx.txHash),
        );
        if (ownPendingSibling) {
          const block = eng.confirmedUidCancelBlocks.get(replHash);
          if (block && block.number === res.blockNumber && block.hash === res.blockHash?.toLowerCase()) {
            // 独立唤醒已证实同一规范块中的胜者。胜者的成交、余额核对仍由正常巡检完成。
            ownConfirmed = ownPendingSibling;
          } else {
            if (block) eng.confirmedUidCancelBlocks.delete(replHash);
            eng.log(
              `Vault 交易 ${tx.kind}（${tx.txHash.slice(0, 12)}…，nonce ${tx.nonce}）命中的替代交易 ${ownPendingSibling.kind}（${ownPendingSibling.txHash.slice(0, 12)}…）仍在 pending，暂缓本拍结清直至核实最终回执`,
            );
            continue;
          }
        }
      }
      const changed = eng.store.updateVaultTx({
        ...tx,
        status: 'replaced',
        blockNumber: res.blockNumber,
        blockHash: res.blockHash,
        updatedAt: nowMs,
        error: ownConfirmed
          ? `已被己方同 nonce 交易 ${ownConfirmed.kind}（${ownConfirmed.txHash.slice(0, 12)}…）成功替换`
          : res.detail ?? null,
      }, true);
      if (!changed) continue;

      const resetUids = new Set(tx.orderUids.map(x => x.toLowerCase()));
      if (ownConfirmed) {
        eng.log(
          `Vault 交易 ${tx.kind}（${tx.txHash.slice(0, 12)}…，nonce ${tx.nonce}）已被己方同 nonce 伴生交易 ${ownConfirmed.kind}（${ownConfirmed.txHash.slice(0, 12)}…）成功替换，跳过异常误报`,
        );
        const coveredUids = new Set(ownConfirmed.orderUids.map(x => x.toLowerCase()));
        if (ownConfirmed.kind !== 'bump_epoch' && ownConfirmed.kind !== 'emergency_pause') {
          for (const order of eng.store.listTrackingCowOrders('live')) {
            if (order.status === 'canceling' && order.walletMode === 'vault' && lower(order.owner) === lower(tx.vaultAddress)) {
              const uidLower = order.orderUid.toLowerCase();
              if (
                (tx.kind === 'bump_epoch' || tx.kind === 'emergency_pause' || (tx.kind === 'invalidate_orders' && resetUids.has(uidLower)))
                && !coveredUids.has(uidLower)
                && !eng.hasPendingVaultCancelFor(order)
                && !eng.store.isUidOnlyCowCancel(order.orderUid)
              ) {
                eng.store.updateCowOrder({
                  ...order,
                  cancelRequestedAt: null,
                  updatedAt: nowMs,
                  error: `Vault 链上撤单交易（${tx.kind}）已被同 nonce 伴生交易替换且未覆盖本单，待重发`,
                });
              }
            }
          }
        }
        if (ownConfirmed.kind !== 'advance_kyber_nonce' && ownConfirmed.kind !== 'emergency_pause') {
          const keepKyberCanceling = eng.status === 'halted' || eng.haltReason !== null;
          for (const ko of eng.store.listActiveKyberOrders('live')) {
            if (ko.status === 'canceling' && isLiveKyberOrderInVault(ko, lower(tx.vaultAddress)) && ko.createdAt <= tx.createdAt) {
              const hashLower = ko.orderHash.toLowerCase();
              if (
                (tx.kind === 'advance_kyber_nonce' || tx.kind === 'emergency_pause' || (tx.kind === 'cancel_kyber_orders' && resetUids.has(hashLower)))
                && !coveredUids.has(hashLower)
                && !hasPendingVaultKyberCancelFor(eng.store, ko)
                && !eng.hasProvenKyberCancel(ko)
              ) {
                if (keepKyberCanceling) {
                  eng.store.updateKyberOrder({
                    orderHash: ko.orderHash,
                    status: 'canceling',
                    cancelRequestedAt: null,
                    updatedAt: nowMs,
                    error: `Vault 链上 Kyber 硬撤交易（${tx.kind}）已被同 nonce 伴生交易替换且未覆盖本单，停机态保持 canceling 待重发`,
                  });
                } else {
                  eng.store.rollbackKyberCancelingOrder({
                    orderHash: ko.orderHash,
                    updatedAt: nowMs,
                    error: `Vault 链上 Kyber 硬撤交易（${tx.kind}）已被同 nonce 伴生交易替换且未覆盖本单，已回退原状态待重发`,
                  });
                }
              }
            }
          }
        }
        continue;
      }

      for (const order of eng.store.listTrackingCowOrders('live')) {
        if (order.status === 'canceling' && order.walletMode === 'vault' && lower(order.owner) === lower(tx.vaultAddress)) {
          if (
            (tx.kind === 'bump_epoch' || tx.kind === 'emergency_pause' || (tx.kind === 'invalidate_orders' && resetUids.has(order.orderUid.toLowerCase())))
            && !eng.hasPendingVaultCancelFor(order)
            && !eng.store.isUidOnlyCowCancel(order.orderUid)
          ) {
            eng.store.updateCowOrder({
              ...order,
              cancelRequestedAt: null,
              updatedAt: nowMs,
              error: `Vault 链上撤单交易（${tx.kind}）被替换，待重发`,
            });
          }
        }
      }
      const keepKyberCanceling = eng.status === 'halted' || eng.haltReason !== null;
      for (const ko of eng.store.listActiveKyberOrders('live')) {
        if (ko.status === 'canceling' && isLiveKyberOrderInVault(ko, lower(tx.vaultAddress)) && ko.createdAt <= tx.createdAt) {
          if (
            (tx.kind === 'advance_kyber_nonce' || tx.kind === 'emergency_pause' || (tx.kind === 'cancel_kyber_orders' && resetUids.has(ko.orderHash.toLowerCase())))
            && !hasPendingVaultKyberCancelFor(eng.store, ko)
            && !eng.hasProvenKyberCancel(ko)
          ) {
            if (keepKyberCanceling) {
              eng.store.updateKyberOrder({
                orderHash: ko.orderHash,
                status: 'canceling',
                cancelRequestedAt: null,
                updatedAt: nowMs,
                error: `Vault 链上 Kyber 硬撤交易（${tx.kind}）被替换，停机态保持 canceling 待重发`,
              });
            } else {
              eng.store.rollbackKyberCancelingOrder({
                orderHash: ko.orderHash,
                updatedAt: nowMs,
                error: `Vault 链上 Kyber 硬撤交易（${tx.kind}）被替换，已回退原状态待重发`,
              });
            }
          }
        }
      }
      eng.onAlert?.('apyx-fault', `【Apyx Vault 链上风控交易异常】动作 ${tx.kind}（${tx.txHash.slice(0, 12)}…）同 nonce 被替换`);
    }
  }
  return filledBuyTiers;
}
