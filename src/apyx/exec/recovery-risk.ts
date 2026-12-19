// Apyx CoW/Kyber 冷启动恢复、孤儿单/归档复核、STRC 采样、风控熔断与 L205 子模块。
import { anySignal } from '../../any-signal.mjs';
import { ContractError } from '../../contracts.ts';
import { cmp, isZero, sub, units } from '../../decimal.ts';
import { lower, quantity } from '../../mev/codec.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_DECIMALS, APYX_HEDGE_SYMBOL, ETH_MAINNET_CHAIN_ID, KYBER_DSLO_CONTRACTS, KYBER_DSLO_DEFAULT_FEE_UNITS } from '../contracts.ts';
import { apyxCowApproval, verifyApyxCowOrder } from '../cow-client.ts';
import type { CowRemoteOrder } from '../cow-client.ts';
import { COW_INVALIDATED_FILLED_AMOUNT, COW_MAX_BATCH_CANCEL, isKnownCowAppDataHash, signCowCancellations } from '../cow-eip712.ts';
import { COW_EXPIRE_CHAIN_GRACE_SEC, verifyStoredCowUid } from '../exec-store.ts';
import { APYX_SUPPLY_BASELINE_TTL_MS, anchorStrcRef, computeConservativeAnchor, evaluateProtocolFundamentals, hedgeAccountKey, isPositionApxCleared, isTrackingKyberStatus, sanitizeExecError } from '../exec-types.ts';
import type { ApyxCowOrderRecord, ApyxExecConfig, ApyxExecMode, ApyxPositionRecord, ConservativeAnchorResult } from '../exec-types.ts';
import { UNSETTLED_HEDGE_RECHECK_MS } from '../hedger.ts';
import { computeKyberCommittedUsdc, hasPendingVaultKyberCancelFor, isLiveKyberOrderInVault, kyberHedgeBindingMatches, splitTierAmounts } from '../kyber-engine.ts';
import type { ApyxSnapshotView } from '../model.ts';
import { VAULT_MAX_INVALIDATE_BATCH } from '../vault-codec.ts';
import { parseApyxBlockHeader, toQuantity, verifyCowOrphanApproval, walletExpectedOwner, walletModeOf, walletOperatorAddress, walletOperatorPrivateKey, walletTradingAddress, walletVaultAddress, walletVaultDomain } from '../wallet.ts';
import type { ApyxOnchainVaultState, ApyxOnchainWalletState, ApyxWalletFile, VaultOperatorTxAction } from '../wallet.ts';
import type { ExecEngineHost } from './context.ts';
import { APX_LOWER, APY_COW_TIER_INDEX_OFFSET, APY_LOWER, COW_BOOT_PAGE_SIZE, COW_ORPHAN_CHECK_BATCH, L205_REFRESH_MS, MARGIN_PREFLIGHT_CACHE_MS, MAX_COW_BOOT_PAGES, STRC_HISTORY_WINDOW_MS, USDC_LOWER, WALLET_POLL_RUNNING_MS, canCancelProvisionalState, computeBuyLadderBudget, hasReportedCowFill, hashPayload, isNearExpiryOpenTail, utcDayStart, validSaneVaultRate, vaultIdentityError } from './types.ts';
import type { BuyLadderScope } from './types.ts';

export function scheduleHalt(eng: ExecEngineHost, reason: string): void {
  const p = eng.triggerHalt(reason).catch(err => {
    eng.log(`异步触发停机异常：${sanitizeExecError(err)}`);
  }).finally(() => {
    eng.pendingHalts.delete(p);
  });
  eng.pendingHalts.add(p);
}

export function computeAnchorForSnapshot(eng: ExecEngineHost,
  snap: ApyxSnapshotView,
  strcLiveUsd: number | null,
  minCappedCr: number,
  nowMs: number,
  liveFromBinanceConnector: boolean,
): ConservativeAnchorResult {
  const refUsd = anchorStrcRef(snap.protocol, liveFromBinanceConnector, snap.strc.primaryVenue);
  const sameCrRound = Boolean(
    snap.protocol.cappedCrRoundId
    && eng.lastSeenCrRoundId === snap.protocol.cappedCrRoundId,
  );
  return computeConservativeAnchor({
    cappedCr: snap.protocol.cappedCr,
    cappedCrOffHours: snap.protocol.cappedCrOffHours,
    cappedCrUpdatedAt: snap.protocol.cappedCrUpdatedAt,
    strcRefUsd: refUsd,
    strcRefSource: refUsd !== null ? snap.protocol.strcRefSource : null,
    strcOracleUpdatedAt: snap.protocol.strcOracleUpdatedAt,
    strcLiveUsd,
    minCappedCr,
    nowMs,
    strcPriceAtCrUpdate: sameCrRound ? eng.lastCrStrcPrice : null,
  });
}

/** 冷启动核对（单飞互斥）：恢复未结 approve、Binance STRC 委托、中断中的 hedging/unwinding 持仓与远端孤儿 CoW 单。 */
export function recoverOnBoot(eng: ExecEngineHost, signal: AbortSignal): Promise<void> {
  if (signal.aborted || eng.closed || eng.rotatingOperator) return Promise.resolve();
  if (eng.bootRecoveryPromise) return eng.bootRecoveryPromise;
  let p!: Promise<void>;
  p = (async () => {
    try {
      while (!signal.aborted && !eng.closed) {
        const other = eng.bootRecoveryPromise;
        if (other && other !== p) {
          const awaitedEpoch = eng.walletEpoch;
          await other;
          if (eng.bootRecovered || eng.walletEpoch === awaitedEpoch || eng.lastAttemptedRecoveryEpoch === eng.walletEpoch) break;
          continue;
        }
        const epoch = eng.walletEpoch;
        eng.bootRecoveryPromise = p;
        await eng.runRecoverOnBoot(signal, epoch);
        if (eng.walletEpoch === epoch || eng.bootRecovered || eng.lastAttemptedRecoveryEpoch === eng.walletEpoch) break;
      }
    } finally {
      if (eng.bootRecoveryPromise === p) eng.bootRecoveryPromise = null;
    }
  })();
  eng.bootRecoveryPromise = p;
  return p;
}

export async function runRecoverOnBoot(eng: ExecEngineHost, signal: AbortSignal, entryEpoch: number = eng.walletEpoch): Promise<void> {
  const epoch = entryEpoch;
  try {
    eng.scheduleUidOnlyCowCancelWake(signal);
    await eng.reconcilePendingApproves(signal);
    if (epoch !== eng.walletEpoch) return;
    await eng.reconcilePendingVaultTxs(signal);
    if (epoch !== eng.walletEpoch) return;
    await eng.retryUidOnlyCowCancels(signal);
    if (epoch !== eng.walletEpoch || signal.aborted) return;
    // 旧版只在仓位说明或已受理命令的哈希中保留人工决定。只接受能重建原请求的凭据。
    for (const pos of eng.store.listActivePositions('live')) {
      if (pos.status !== 'attention' || eng.store.hasManualShortClose(pos) || eng.store.getMeta('manual_short_close:' + pos.id)) continue;
      const proven = eng.store.acceptedPositionUnwinds(pos.id).some(rec => [undefined, null, rec.session_id].some(expectedSessionId =>
        hashPayload('unwind', { requestId: rec.request_id, positionId: pos.id, expectedSessionId, forceCloseShortOnly: true }) === rec.payload_hash));
      if (!proven || eng.hedger.positionExecutionIssue(pos)) continue;
      eng.store.rememberManualShortClose(pos);
      const pending = eng.store.listUnsettledHedges().some(h => h.positionId === pos.id && h.binanceAccountKey === pos.binanceAccountKey
        && h.role === 'unwind' && h.side === 'buy' && h.reduceOnly && h.symbol === APYX_HEDGE_SYMBOL
        && ['', '（曾观测到活动挂单）'].some(detail => pos.attentionReason === `Binance 委托 ${h.clientOrderId} 有界核查未达终态${detail}，请人工核对`));
      if (pending) eng.store.setMeta('manual_close_pending_reason:' + pos.id, pos.attentionReason);
    }
    const hedgeRec = await eng.hedger.recoverUnsettledHedges(signal);
    eng.nextHedgeRecheckAt = eng.now() + UNSETTLED_HEDGE_RECHECK_MS;
    if (epoch !== eng.walletEpoch) return;
    if (hedgeRec.attentionIds.length > 0) {
      await eng.triggerHalt(`重启恢复发现 ${hedgeRec.attentionIds.length} 笔未结实盘 STRC 对冲异常，已转人工`);
      if (epoch !== eng.walletEpoch) return;
    }

    if (eng.store.hasAttentionKyberOrder('live') || eng.store.hasAttentionKyberOrder('observe')) {
      eng.store.ensureOrphanAttentionKyberPositions(eng.now());
    }
    if (eng.store.hasAttentionKyberOrder('live') && eng.haltReason === null && eng.pendingAutoResume?.intent.mode === 'live') {
      await eng.triggerHalt('冷启动恢复发现待人工核对的异常 KyberSwap 挂单');
      if (epoch !== eng.walletEpoch) return;
    }

    // 先抢救已落盘的 hedging / unwinding 实盘持仓，即使 CoW API 暂时不可达也不让裸仓滞留
    for (const pos of eng.store.listActivePositions('live')) {
      if (pos.status === 'attention') continue;
      const conflict = eng.store.conflictingCowFill(pos);
      if (conflict) await eng.markCowAttention(conflict, '历史成交与签名 FOK 或仓位累计不一致，保留原账');
      if (epoch !== eng.walletEpoch) return;
    }
    if (eng.wallet) await reconcileArchivedCowOrders(eng, signal);
    if (epoch !== eng.walletEpoch) return;
    await recoverInterruptedPositions(eng, signal);
    if (epoch !== eng.walletEpoch) return;

    const walletSnap = eng.wallet;
    const mode = walletSnap ? walletModeOf(walletSnap) : null;
    const opAddr = walletSnap ? walletOperatorAddress(walletSnap) : null;
    const tradeAddr = walletSnap ? walletTradingAddress(walletSnap) : null;
    if (tradeAddr && opAddr && mode && walletSnap) {
      const lastTrading = eng.store.getMeta('last_trading_address') ?? eng.store.getMeta('last_wallet_address');
      const lastOperator = eng.store.getMeta('last_operator_address');
      const lastMode = eng.store.getMeta('last_wallet_mode');
      if ((lastTrading && lastTrading !== tradeAddr) || (lastOperator && lastOperator !== opAddr) || (lastMode && lastMode !== mode)) {
        eng.log(`检测到钱包配置变更（mode=${lastMode ?? '-'}->${mode}, trade=${lastTrading?.slice(0, 8) ?? '-'}->${tradeAddr.slice(0, 8)}, op=${lastOperator?.slice(0, 8) ?? '-'}->${opAddr.slice(0, 8)}），保留旧钱包历史记录`);
      }
      // 分页拉取当前交易钱包（EOA 或 Vault）在 CoW 上的全部历史订单，核对本地未结/终态冲突并撤清远端孤儿单；不可达、截尾未尽或 Vault 孤儿作废失败一律 fail-closed 阻断 live 启动
      try {
        if (mode === 'vault') {
          await eng.refreshWalletOnchainState(signal, true).catch(() => undefined);
          if (epoch !== eng.walletEpoch) return;
        }
        const remoteOrders: CowRemoteOrder[] = [];
        const seenRemoteUids = new Set<string>();
        let sawPaginationEnd = false;
        let historyError: string | null = null;
        try {
          for (let page = 0; page < MAX_COW_BOOT_PAGES; page++) {
            const batch = await eng.cow.listAccountOrders(
              tradeAddr,
              { limit: COW_BOOT_PAGE_SIZE, offset: page * COW_BOOT_PAGE_SIZE },
              signal,
            );
            if (epoch !== eng.walletEpoch) return;
            for (const item of batch) {
              if (!seenRemoteUids.has(item.uid)) {
                seenRemoteUids.add(item.uid);
                remoteOrders.push(item);
              }
            }
            if (batch.length < COW_BOOT_PAGE_SIZE) {
              sawPaginationEnd = true;
              break;
            }
          }
        } catch (error) {
          historyError = sanitizeExecError(error);
        }
        if (epoch !== eng.walletEpoch || signal.aborted) return;
        if (!sawPaginationEnd) {
          historyError ??= `冷启动翻页拉取 CoW 账户订单超过 ${MAX_COW_BOOT_PAGES * COW_BOOT_PAGE_SIZE} 条仍未见尾（L093）`;
          // 截尾的列表不接纳新单。此前独立落盘的 UID 仍可用单查和最终链继续核对。
          remoteOrders.length = 0;
        }

        const orphanReports = new Map<string, CowRemoteOrder>();
        const knownReports: [ApyxCowOrderRecord, CowRemoteOrder][] = [];
        const remoteStatusByUid = new Map<string, CowRemoteOrder['status']>();
        for (const remote of remoteOrders) {
          remoteStatusByUid.set(remote.uid.toLowerCase(), remote.status);
          const local = eng.store.getCowOrder(remote.uid);
          if (!local && remote.owner !== tradeAddr && remote.onchainUser === tradeAddr) continue;
          if (remote.owner !== tradeAddr) throw new Error('CoW 历史订单 owner 与所查交易主体不一致');
          if (local) {
            knownReports.push([local, remote]);
          } else {
            const pair = (remote.sellToken === USDC_LOWER && (remote.buyToken === APX_LOWER || remote.buyToken === APY_LOWER))
              || ((remote.sellToken === APX_LOWER || remote.sellToken === APY_LOWER) && remote.buyToken === USDC_LOWER);
            if (pair && isKnownCowAppDataHash(remote.appDataHash)) orphanReports.set(remote.uid, remote);
          }
        }
        if (orphanReports.size) eng.store.enqueueCowOrphans(tradeAddr, mode, orphanReports.keys());
        let hadLiveFill = false;
        for (const [local, remote] of knownReports) {
          if (epoch !== eng.walletEpoch || signal.aborted) return;
          if (local.status === 'rejected') eng.store.flagReportedRejectedCowOrder(local.orderUid);
          const fillInfo = await eng.applyRemoteCowOrderState(local, remote, signal);
          if (fillInfo.isLiveFill) {
            hadLiveFill = true;
            eng.recordUnverifiedLiveBuyFill(epoch, local.tierIndex, fillInfo);
          }
        }
        if (hadLiveFill && eng.wallet && !signal.aborted && !eng.draining) {
          await eng.refreshWalletOnchainState(signal, true).catch(() => undefined);
          if (epoch !== eng.walletEpoch || signal.aborted) return;
        }

        const orphanUids: string[] = [];
        for (const { uid } of eng.store.pendingCowOrphans(tradeAddr, mode, COW_ORPHAN_CHECK_BATCH)) {
          if (epoch !== eng.walletEpoch || signal.aborted) return;
          eng.store.rotateCowOrphan(tradeAddr, mode, uid);
          try {
            if (!eng.store.getCowOrder(uid)) {
              const remote = orphanReports.get(uid) ?? await eng.cow.getOrder(uid, signal);
              if (epoch !== eng.walletEpoch || signal.aborted) return;
              if (!remote || remote.uid !== uid || !isKnownCowAppDataHash(remote.appDataHash)) throw new Error('缺少原 UID 的本模块签名订单');
              if (await recoverCowOrphan(eng, walletSnap, remote, epoch, signal)) orphanUids.push(uid);
            }
          } catch (error) {
            if (epoch !== eng.walletEpoch || signal.aborted) return;
            eng.store.finishCowOrphanCheck(tradeAddr, mode, uid, sanitizeExecError(error));
            continue;
          }
          if (epoch !== eng.walletEpoch || signal.aborted) return;
          eng.store.finishCowOrphanCheck(tradeAddr, mode, uid, null);
        }
        if (orphanUids.length > 0) {
          if (mode === 'vault') {
            const batch = orphanUids.slice(0, VAULT_MAX_INVALIDATE_BATCH);
            const action: VaultOperatorTxAction = { kind: 'invalidate_orders', orderUids: batch };
            const res = await eng.executeVaultOperatorTx(action, {
              reason: `冷启动自动作废 ${batch.length} 笔 Vault 远端孤儿 CoW 挂单`,
              signal,
              throwOnError: false,
            });
            if (epoch !== eng.walletEpoch) return;
            if (!res.tx || res.tx.status === 'rejected') {
              const msg = `冷启动作废 Vault 远端孤儿挂单失败，已阻止启动实盘：${res.error ?? '未知错误'}`;
              eng.log(msg);
              eng.bootRecoveryError = msg;
              eng.bootRecovered = false;
              return;
            }
            if (res.tx.status === 'sent' && res.broadcastOutcome !== 'unknown') {
              const ackMs = eng.now();
              for (const uid of batch) {
                const cur = eng.store.getCowOrder(uid.toLowerCase());
                if (cur && cur.status === 'canceling') {
                  eng.store.updateCowOrder({ ...cur, cancelRequestedAt: ackMs, updatedAt: ackMs });
                }
              }
            } else if (res.broadcastOutcome === 'unknown') {
              eng.onAlert?.(
                'apyx-fault',
                `【Apyx Vault 冷启动作废广播待核对】交易 ${res.tx.txHash.slice(0, 12)}… 状态不确定（${res.error ?? 'unknown'}），继续按原哈希跟踪`,
              );
            }
            eng.log(`冷启动已发出 Vault 链上作废交易（${action.kind}），覆盖 ${batch.length} 笔远端孤儿挂单`);
          } else {
            for (let i = 0; i < orphanUids.length; i += COW_MAX_BATCH_CANCEL) {
              const batch = orphanUids.slice(i, i + COW_MAX_BATCH_CANCEL);
              const signed = signCowCancellations(batch, walletOperatorPrivateKey(eng.requireActiveWalletOnDisk()));
              await eng.cow.cancelOrders(signed.payload, signal);
              if (epoch !== eng.walletEpoch) return;
              for (const uid of batch) {
                const cur = eng.store.getCowOrder(uid);
                if (cur?.status === 'canceling') eng.store.updateCowOrder({ ...cur, cancelRequestedAt: eng.now(), updatedAt: eng.now() });
              }
            }
            if (epoch !== eng.walletEpoch) return;
            eng.log(`冷启动自动撤销 ${orphanUids.length} 笔远端孤儿 CoW 挂单`);
          }
        }
        if (epoch !== eng.walletEpoch) return;
        // P1-5：仅对未过期且远端非 cancelled/expired 的未送达撤单主动补撤并参与 bootRecovered 门禁，避免已过期/终态单永久卡死冷启动
        const findUnsubmittedLiveCancels = () => {
          const checkSec = Math.floor(eng.now() / 1000);
          return eng.store.listTrackingCowOrders('live').filter(o => {
            if (o.walletMode !== mode || lower(o.owner) !== tradeAddr) return false;
            if (o.status !== 'canceling' || o.cancelRequestedAt !== null) return false;
            if (checkSec >= o.validTo || !canCancelProvisionalState(o, checkSec)) return false;
            const remSt = remoteStatusByUid.get(o.orderUid.toLowerCase());
            if (remSt === 'cancelled' || remSt === 'expired') return false;
            return mode === 'eoa' || !eng.hasPendingVaultCancelFor(o);
          });
        };
        const toResubmit = findUnsubmittedLiveCancels();
        if (toResubmit.length > 0) {
          await eng.cancelOrderBatch(toResubmit, '冷启动主动补撤未送达活单', signal, { allowAfterTipReceipt: true });
          if (epoch !== eng.walletEpoch) return;
        }
        // 本地已持久化的撤单不依赖历史列表可用；缺页仍会阻止本轮启动实盘。
        if (historyError) throw new Error(historyError);
        const unsubmitted = findUnsubmittedLiveCancels();
        if (unsubmitted.length > 0) {
          const action = mode === 'vault' ? 'Vault 待撤挂单尚未送达链上作废' : 'EOA 待撤挂单尚未送达订单簿';
          const msg = `冷启动仍有 ${unsubmitted.length} 笔 ${action}，已阻止启动实盘`;
          eng.log(msg);
          eng.bootRecoveryError = msg;
          eng.bootRecovered = false;
          return;
        }
        // P1-D22（L095/L212/L224）：冷启动补撤未送达实盘 Kyber 硬撤单并纳入 bootRecovered 门禁；启用或曾使用 Kyber 的 v3 金库分页探测远端孤儿单
        if (mode === 'vault') {
          const findUnsubmittedLiveKyberCancels = () => {
            const checkSec = Math.floor(eng.now() / 1000);
            return eng.store.listActiveKyberOrders('live').filter(o => {
              if (!isLiveKyberOrderInVault(o, tradeAddr)) return false;
              if (o.status !== 'canceling' || o.cancelRequestedAt !== null) return false;
              if (checkSec >= o.expiredAt) return false;
              if (eng.hasProvenKyberCancel(o)) return false;
              return !hasPendingVaultKyberCancelFor(eng.store, o);
            });
          };
          const kyberToResubmit = findUnsubmittedLiveKyberCancels();
          if (kyberToResubmit.length > 0) {
            const activeVaultKyber = eng.store.listActiveKyberOrders('live').filter(o => isLiveKyberOrderInVault(o, tradeAddr));
            const resubmitHashes = new Set(kyberToResubmit.map(o => o.orderHash.toLowerCase()));
            const resubmitAccounts = new Set(kyberToResubmit.map(o => o.binanceAccountKey ?? null));
            const hasOtherAccountKyber = activeVaultKyber.some(
              o => !resubmitHashes.has(o.orderHash.toLowerCase()) && !resubmitAccounts.has(o.binanceAccountKey ?? null),
            );
            await eng.kyberChannel.cancelOrderBatch(
              { ...eng.kyberHost(), getMode: () => 'live' },
              kyberToResubmit,
              '冷启动主动补撤未送达 Kyber 活单',
              signal,
              {
                urgentGas: true,
                forceAdvanceNonce: false,
                allowAdvanceNonceFallback: !hasOtherAccountKyber,
                keepCancelingOnFailure: true,
                allowAfterTipReceipt: true,
              },
            );
            if (epoch !== eng.walletEpoch) return;
          }
          const unsubmittedKyber = findUnsubmittedLiveKyberCancels();
          if (unsubmittedKyber.length > 0) {
            const msg = `冷启动仍有 ${unsubmittedKyber.length} 笔 Vault Kyber 待撤挂单尚未送达链上硬撤，已阻止启动实盘`;
            eng.log(msg);
            eng.bootRecoveryError = msg;
            eng.bootRecovered = false;
            return;
          }
          const shouldProbeRemoteKyber = Boolean(
            eng.onchainVault?.vaultVersion === 3
            && eng.onchainVault.kyberProtocolMatches
            && (eng.configState.config.kyberEnabled || eng.store.getMeta('kyber_channel_used') === '1'),
          );
          if (shouldProbeRemoteKyber) {
            const maxKyberPages = 10;
            const pageSize = 50;
            const seenKyberHashes = new Set<string>();
            let sawKyberEnd = false;
            const remoteKyberOrphans: Array<{
              orderHash: string;
              makerAsset: string;
              takerAsset: string;
              makingAmount: string;
              takingAmount: string;
              filledMakingAmount: string;
              filledTakingAmount: string;
              expiredAt: number;
              status: string;
            }> = [];
            try {
              for (let page = 1; page <= maxKyberPages; page++) {
                const batch = await eng.kyber.listAccountOrders(tradeAddr, { page, pageSize }, signal);
                if (epoch !== eng.walletEpoch) return;
                for (const item of batch) {
                  const h = item.orderHash.toLowerCase();
                  if (seenKyberHashes.has(h)) continue;
                  seenKyberHashes.add(h);
                  if (lower(item.maker) !== tradeAddr) continue;
                  const isSupportedBuy = lower(item.makerAsset) === USDC_LOWER
                    && (lower(item.takerAsset) === APX_LOWER || lower(item.takerAsset) === APY_LOWER);
                  if (!isSupportedBuy) continue;
                  if (eng.store.getKyberOrder(h)) continue;
                  remoteKyberOrphans.push({
                    orderHash: h,
                    makerAsset: lower(item.makerAsset),
                    takerAsset: lower(item.takerAsset),
                    makingAmount: item.makingAmount,
                    takingAmount: item.takingAmount,
                    filledMakingAmount: item.filledMakingAmount,
                    filledTakingAmount: item.filledTakingAmount,
                    expiredAt: item.expiredAt,
                    status: item.status,
                  });
                }
                if (batch.length < pageSize) {
                  sawKyberEnd = true;
                  break;
                }
              }
            } catch (error) {
              if (epoch !== eng.walletEpoch) return;
              const msg = `冷启动拉取 Kyber 账户挂单失败，暂禁启动实盘：${sanitizeExecError(error)}`;
              eng.log(msg);
              eng.bootRecoveryError = msg;
              eng.bootRecovered = false;
              return;
            }
            if (!sawKyberEnd) {
              const msg = `冷启动翻页拉取 Kyber 账户挂单超过 ${maxKyberPages * pageSize} 条仍未见尾（L093），已阻止启动实盘`;
              eng.log(msg);
              eng.bootRecoveryError = msg;
              eng.bootRecovered = false;
              return;
            }
            const checkSec = Math.floor(eng.now() / 1000);
            const activeOrphanHashes: string[] = [];
            let filledOrphanDetected = false;
            for (const orph of remoteKyberOrphans) {
              const filledMaking = BigInt(orph.filledMakingAmount || '0');
              const isOpenRemote = orph.status !== 'cancelled' && orph.status !== 'canceled'
                && orph.status !== 'expired' && orph.status !== 'filled'
                && checkSec < orph.expiredAt;
              if (filledMaking === 0n && !isOpenRemote) continue;
              const nowMs = eng.now();
              const baseAsset = orph.takerAsset === APY_LOWER ? 'apyUSD' : 'apxUSD';
              const makeNum = scaleBigInt(BigInt(orph.makingAmount || '0'), APYX_DECIMALS.usdc, 6);
              const takeNum = scaleBigInt(BigInt(orph.takingAmount || '0'), baseAsset === 'apyUSD' ? APYX_DECIMALS.apyUsd : APYX_DECIMALS.apxUsd, 6);
              const inserted = eng.store.insertKyberOrder({
                orderHash: orph.orderHash,
                binanceAccountKey: hedgeAccountKey(eng.binanceBinding),
                mode: 'live',
                walletMode: 'vault',
                vaultAddress: tradeAddr,
                operatorAddress: opAddr,
                baseAsset,
                side: 'buy',
                tierIndex: null,
                positionId: null,
                owner: tradeAddr,
                makerAsset: orph.makerAsset,
                takerAsset: orph.takerAsset,
                makingAmountRaw: orph.makingAmount || '0',
                takingAmountRaw: orph.takingAmount || '0',
                filledMakingRaw: '0',
                filledTakingRaw: '0',
                accountedTakingRaw: '0',
                feeBps: 10,
                feeConfig: '0',
                salt: '0',
                predicateHex: '0x',
                orderJson: '{}',
                limitPriceUsd: takeNum > 0 ? makeNum / takeNum : 0,
                anchorCrAtCreate: 0,
                entryVaultRate: null,
                discountPct: null,
                expiredAt: orph.expiredAt,
                protocolNonce: eng.onchainVault?.protocolNonce ?? '0',
                status: filledMaking > 0n ? 'attention' : 'canceling',
                createdAt: nowMs,
                updatedAt: nowMs,
                cancelRequestedAt: null,
                error: filledMaking > 0n ? '冷启动发现已部分/全部成交的远端 Kyber 孤儿单，须人工核对' : '冷启动发现本地无记录的远端活跃 Kyber 孤儿单',
              });
              if (filledMaking > 0n) {
                filledOrphanDetected = true;
                if (inserted) {
                  eng.store.markKyberConservationMismatch({
                    orderHash: orph.orderHash,
                    positionId: null,
                    reason: `冷启动发现远端已成交 Kyber 孤儿单 ${orph.orderHash.slice(0, 12)}…（filledMaking=${filledMaking}），请人工核对敞口`,
                    updatedAt: nowMs,
                  });
                }
              }
              if (isOpenRemote) activeOrphanHashes.push(orph.orderHash);
            }
            if (activeOrphanHashes.length > 0) {
              const advRes = await eng.executeVaultOperatorTx({ kind: 'advance_kyber_nonce' }, {
                reason: `冷启动发现 ${activeOrphanHashes.length} 笔远端 Kyber 孤儿活单，执行 advanceProtocolNonce 硬撤`,
                signal,
                throwOnError: false,
                urgentGas: true,
                allowAfterTipReceipt: true,
              });
              if (epoch !== eng.walletEpoch) return;
              if (!advRes.tx || advRes.tx.status === 'rejected') {
                const msg = `冷启动硬撤远端 Kyber 孤儿活单失败，已阻止启动实盘：${advRes.error ?? '未知错误'}`;
                eng.log(msg);
                eng.bootRecoveryError = msg;
                eng.bootRecovered = false;
                return;
              }
              if (advRes.tx.status === 'sent' && advRes.broadcastOutcome !== 'unknown') {
                const ackMs = eng.now();
                for (const h of activeOrphanHashes) {
                  const cur = eng.store.getKyberOrder(h);
                  if (cur && cur.status === 'canceling') {
                    eng.store.updateKyberOrder({
                      orderHash: cur.orderHash,
                      status: 'canceling',
                      cancelRequestedAt: ackMs,
                      updatedAt: ackMs,
                      error: cur.error,
                    });
                  }
                }
              }
            }
            if (filledOrphanDetected) {
              const msg = '冷启动发现已成交的远端 Kyber 孤儿单，已转待人工核对并阻止启动实盘';
              eng.log(msg);
              await eng.triggerHalt(msg);
              eng.bootRecoveryError = msg;
              eng.bootRecovered = false;
              return;
            }
          }
        }
      } catch (error) {
        if (epoch !== eng.walletEpoch) return;
        const msg = `冷启动拉取 CoW 账户挂单失败，暂禁启动实盘（监控与观察模式不受影响）：${sanitizeExecError(error)}`;
        eng.log(msg);
        eng.bootRecoveryError = msg;
        eng.bootRecovered = false;
        return;
      }
    }

    // 再次扫描，收尾由 CoW 核单新推进的持仓
    await recoverInterruptedPositions(eng, signal);
    if (epoch !== eng.walletEpoch) return;

    const pendingOrphan = tradeAddr && mode ? eng.store.pendingCowOrphans(tradeAddr, mode, 1)[0] : null;
    if (pendingOrphan) {
      eng.bootRecovered = false;
      eng.bootRecoveryError = `CoW 孤儿单 ${pendingOrphan.uid.slice(0, 12)} 等待核对：${pendingOrphan.error ?? '分批核验中'}`;
      return;
    }
    const [pendingArchive] = eng.wallet ? eng.store.unverifiedArchivedCowOrders(1) : [];
    if (pendingArchive) {
      eng.bootRecovered = false;
      eng.bootRecoveryError = `旧 CoW 订单等待最终链核对（${pendingArchive.orderUid.slice(0, 12)}）：${pendingArchive.error ?? '分批核验中'}`;
      return;
    }
    if (signal.aborted || eng.closed) {
      eng.bootRecovered = false;
      eng.bootRecoveryError = '冷启动核对被中止';
      return;
    }
    eng.bootRecovered = true;
    eng.bootRecoveryError = null;
  } catch (error) {
    if (epoch !== eng.walletEpoch) return;
    eng.bootRecoveryError = sanitizeExecError(error);
    eng.bootRecovered = false;
  } finally {
    if (epoch === eng.walletEpoch) {
      eng.lastAttemptedRecoveryEpoch = epoch;
    }
  }
}

/** 只有已核实归属、尚未成交且在有效期内的 open 单需要加入本轮撤单批次。 */
async function recoverCowOrphan(eng: ExecEngineHost, wallet: ApyxWalletFile, remote: CowRemoteOrder, epoch: number, signal: AbortSignal): Promise<boolean> {
  const tradeAddr = walletTradingAddress(wallet), opAddr = walletOperatorAddress(wallet);
  const mode = walletModeOf(wallet), vaultAddr = walletVaultAddress(wallet);
  const isBuy = remote.sellToken === USDC_LOWER;
  const scheme = mode === 'vault' ? 'eip1271' : 'eip712';
  verifyApyxCowOrder(remote, tradeAddr, scheme);
  const nowMs = eng.now();
  const sell = scaleBigInt(BigInt(remote.sellAmount), isBuy ? APYX_DECIMALS.usdc : APYX_DECIMALS.apxUsd, 6);
  const buy = scaleBigInt(BigInt(remote.buyAmount), isBuy ? APYX_DECIMALS.apxUsd : APYX_DECIMALS.usdc, 6);
  const rpc = eng.rpcForWallet(wallet, signal);
  const fill = await eng.readCowFillAt(rpc, remote.uid);
  if (epoch !== eng.walletEpoch || signal.aborted) return false;
  const closedWindow = fill.coversExpiry && nowMs >= (remote.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) * 1000;
  const reportedFill = hasReportedCowFill(remote);
  const zeroAtExpiry = !reportedFill && closedWindow && fill.amount === 0n;
  let vaultEpoch: string | null = null;
  let approvalError: string | null = null;
  if (!zeroAtExpiry) {
    let approval;
    try { approval = apyxCowApproval(remote, walletVaultDomain(wallet) ?? undefined); }
    catch (error) { approvalError = sanitizeExecError(error); }
    if (approval) {
      const proof = await verifyCowOrphanApproval(
        rpc,
        fill.hash,
        approval,
        tradeAddr,
        opAddr,
        wallet.mode === 'vault' ? wallet.expectedOwner : undefined,
      );
      if (!proof.recognized || (!closedWindow && !proof.current && fill.amount === 0n)) approvalError = '孤儿单签名人或 Vault epoch 未获最终链确认';
      vaultEpoch = approval.epoch?.toString() ?? null;
    }
    if (approvalError && !closedWindow) throw new Error(approvalError);
  }
  if (epoch !== eng.walletEpoch || signal.aborted) return false;
  const open = !approvalError && remote.status === 'open' && !reportedFill && fill.amount === 0n
    && nowMs < remote.validTo * 1000;
  const orphan: ApyxCowOrderRecord = {
    orderUid: remote.uid, mode: 'live', side: isBuy ? 'buy_apx' : 'sell_apx', tierIndex: null, positionId: null,
    baseAsset: (remote.buyToken === APY_LOWER || remote.sellToken === APY_LOWER) ? 'apyUSD' : 'apxUSD',
    owner: tradeAddr, sellToken: remote.sellToken, buyToken: remote.buyToken,
    sellAmountRaw: remote.sellAmount, buyAmountRaw: remote.buyAmount, executedSellRaw: '0', executedBuyRaw: '0', accountedApxRaw: '0',
    limitPriceUsd: isBuy ? (buy > 0 ? sell / buy : 0) : (sell > 0 ? buy / sell : 0), anchorCrAtCreate: 0,
    discountPct: null, validTo: remote.validTo, status: open ? 'canceling' : 'unknown',
    createdAt: nowMs, updatedAt: nowMs, cancelRequestedAt: null, error: '冷启动发现本地无下单意图的 CoW 孤儿单',
    walletMode: mode, vaultAddress: vaultAddr, signingScheme: scheme, operatorAddress: opAddr, vaultEpoch,
  };
  if (zeroAtExpiry) {
    eng.store.tx(() => {
      if (eng.store.insertCowOrder(orphan)) eng.store.confirmCowArchive(orphan, 'expired', fill, nowMs);
    });
    return false;
  }
  if (!eng.store.insertCowOrder(orphan)) return false;
  if (approvalError) {
    await eng.markCowAttention(orphan, `最终链 filledAmount=${fill.amount}，本模块孤儿单归属待核：${approvalError}`);
  } else if (open) {
    return true;
  } else {
    await eng.applyRemoteCowOrderState(orphan, remote, signal, { ...fill, walletEpoch: epoch });
  }
  return false;
}

async function reconcileArchivedCowOrders(eng: ExecEngineHost, signal: AbortSignal): Promise<void> {
  const epoch = eng.walletEpoch;
  for (const order of eng.store.unverifiedArchivedCowOrders(8)) {
    if (signal.aborted || epoch !== eng.walletEpoch) return;
    try {
      verifyStoredCowUid(order);
    } catch (error) {
      await eng.markCowAttention(order, sanitizeExecError(error));
      continue;
    }
    if (order.status !== 'filled') {
      if (BigInt(order.executedSellRaw) || BigInt(order.executedBuyRaw) || BigInt(order.accountedApxRaw)) {
        await eng.markCowAttention(order, '历史零成交归档已有成交或记账数量，保留原账');
        continue;
      }
      if (eng.now() < (order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) * 1000) {
        eng.store.resumeArchivedCowOrder(order, eng.now());
        continue;
      }
    }
    const fill = await eng.tryReadCowFill(order, signal);
    if (!fill || signal.aborted || epoch !== eng.walletEpoch) continue;
    if (order.status === 'filled') {
      const sold = BigInt(order.executedSellRaw);
      const bought = BigInt(order.executedBuyRaw);
      if (await eng.verifyCowAmounts(order, fill, sold, bought, signal) && epoch === eng.walletEpoch && !signal.aborted) {
        eng.store.confirmCowArchive(order, 'filled', fill, eng.now());
      }
    } else {
      const remote = fill.amount > 0n && fill.amount !== COW_INVALIDATED_FILLED_AMOUNT
        ? await eng.cow.getOrder(order.orderUid, signal).catch(() => null) : null;
      if (remote && hasReportedCowFill(remote)) {
        const fillInfo = await eng.applyRemoteCowOrderState(order, remote, signal, fill);
        if (fillInfo.isLiveFill) eng.recordUnverifiedLiveBuyFill(epoch, order.tierIndex, fillInfo);
      } else {
        await eng.reconcileCowWithoutDetails(order, signal, '旧库已归档，重核 GPv2 成交状态', fill);
      }
    }
  }
}

export async function checkPositionForExecution(eng: ExecEngineHost,
  pos: ApyxPositionRecord,
  manual = false,
  options: { allowReorgUnwind?: boolean } = {},
): Promise<boolean> {
  const issue = eng.hedger.positionExecutionIssue(pos, {
    allowReorgUnwind: options.allowReorgUnwind === true,
  });
  if (!issue) return true;
  if (issue.code !== 'position_fill_pending') {
    eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: issue.reason, updatedAt: eng.now() });
    await eng.triggerHalt(issue.reason);
  }
  if (manual) throw new ContractError(409, issue.code, issue.reason);
  return false;
}

async function recoverInterruptedPositions(eng: ExecEngineHost, signal: AbortSignal): Promise<void> {
  // P1-3（Kyber）+ P1-D22：先补完已标 reorg_reverted 但孤儿空单/异常标记/停机未闭环的 Kyber 成交事件（含未合仓碎单 !fill.positionId）
  for (const fill of eng.store.listKyberFillEventsByState('reorg_reverted')) {
    if (signal.aborted) break;
    if (!fill.positionId) {
      const parentOrder = eng.store.getKyberOrder(fill.orderHash);
      const curAccount = hedgeAccountKey(eng.binanceBinding);
      // #90 P1-1：仅对尚未人工结案（原单仍处于 attention 或仍有未关闭关联仓位）且归属当前金库/账户的碎单重组补完停机，
      // 防止人工 dismissPosition 结案并重开实盘后，重启恢复或 recoverConfirmedExposure 永久反复 triggerHalt。
      if (
        parentOrder
        && isLiveKyberOrderInVault(parentOrder, eng.vaultAddress())
        && (parentOrder.binanceAccountKey === null || (curAccount !== null && parentOrder.binanceAccountKey === curAccount))
        && (parentOrder.status === 'attention' || eng.store.countOpenPositionsByKyberOrder(parentOrder.orderHash) > 0)
        && (eng.haltReason === null || eng.status !== 'halted')
      ) {
        const dustReason = `Kyber 碎单成交 ${fill.txHash.slice(0, 12)}…#${fill.logIndex} 遭深重组否定：重启恢复补完停机与撤单`;
        await eng.triggerHalt(dustReason);
      }
      continue;
    }
    const pos = eng.store.getPosition(fill.positionId);
    if (!pos || pos.status === 'closed' || !kyberHedgeBindingMatches(pos, eng.vaultAddress(), hedgeAccountKey(eng.binanceBinding))) continue;
    const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
    if (cmp(netShort, '0') > 0 && eng.store.hasProvisionalReorgUnwind(pos)) {
      await eng.enqueuePositionWork(pos.id, async () => {
        const latestPos = eng.store.positionForExecution(pos.id);
        if (!latestPos || latestPos.status === 'closed' || !eng.store.hasProvisionalReorgUnwind(latestPos)) return;
        if (cmp(sub(latestPos.hedgedStrcQty, latestPos.unwoundStrcQty), '0') > 0) {
          await eng.hedger.unwindShort(latestPos.id, eng.configState.config, signal, { preferMaker: false, reorgUnwind: true });
        }
      });
    }
    const afterPos = eng.store.getPosition(pos.id);
    const fullReason = afterPos?.attentionReason
      ?? `Kyber 成交 ${fill.txHash.slice(0, 12)}…#${fill.logIndex} 遭深重组否定：重启恢复补完孤儿空单平清与停机`;
    if (afterPos && afterPos.status !== 'attention' && afterPos.status !== 'closed') {
      eng.store.updatePosition({ ...afterPos, status: 'attention', attentionReason: fullReason, updatedAt: eng.now() });
    }
    if (eng.haltReason === null || eng.status !== 'halted') {
      await eng.triggerHalt(fullReason);
    }
  }
  // R3 P1：先兜底扫描已归档（expired/canceled）仍残留活跃预对冲态的订单，以及已转 reorg_reverted 但关联活跃仓尚未闭环的记录
  for (const order of eng.store.listProvisionalReorgRecoveryOrders()) {
    if (signal.aborted) break;
    if (order.provisionalState === 'provisional_hedging' || order.provisionalState === 'provisional_hedged') {
      await eng.handleProvisionalReorgNegation(
        order,
        `重启恢复检测到已归档（${order.status}）订单残留未终结预对冲态（${order.provisionalState}）`,
        signal,
      );
      continue;
    }
    if (order.provisionalState === 'reorg_reverted' && order.positionId) {
      const pos = eng.store.getPosition(order.positionId);
      if (!pos || pos.status === 'closed') continue;
      // P1-D22：覆盖全部未证实撤单的 CoW（open/prepared/unknown/未送达 canceling）与 Kyber 买单
      const checkSec = Math.floor(eng.now() / 1000);
      const hasUncanceledLiveBuys = eng.store.listTrackingCowOrders('live').some(
        o => o.side === 'buy_apx' && checkSec < o.validTo && canCancelProvisionalState(o, checkSec)
          && (o.status === 'open' || o.status === 'prepared' || o.status === 'unknown'
            || (o.status === 'canceling' && o.cancelRequestedAt === null && !(o.walletMode === 'vault' && eng.hasPendingVaultCancelFor(o)))),
      ) || eng.store.listActiveKyberOrders('live').some(
        o => o.side === 'buy' && checkSec < o.expiredAt && !eng.hasProvenKyberCancel(o)
          && (o.status === 'open' || o.status === 'partial' || o.status === 'prepared' || o.status === 'unknown'
            || (o.status === 'canceling' && o.cancelRequestedAt === null && !hasPendingVaultKyberCancelFor(eng.store, o))),
      );
      const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
      const needsBuyUnwind = order.side === 'buy_apx' && cmp(netShort, '0') > 0;
      const needsCloseout = needsBuyUnwind
        || pos.status !== 'attention'
        || eng.haltReason === null
        || hasUncanceledLiveBuys;
      if (!needsCloseout) continue;
      const fullReason = pos.attentionReason
        ?? `CoW 单 ${order.orderUid.slice(0, 12)} 预确认成交遭链上深重组否定：重启恢复补完${order.side === 'buy_apx' ? '孤儿空单平清、异常标记与停机' : '卖单重组异常标记与停机'}`;
      await eng.finishProvisionalReorgNegation(order, pos, fullReason, signal);
    }
  }
  const activeLive = eng.store.listActivePositions('live');
  for (const snapshot of activeLive) {
    if (signal.aborted) break;
    const pos = eng.store.positionForExecution(snapshot.id);
    if (pos?.status === 'attention' && eng.store.hasManualShortClose(pos)) eng.tryFinalizePosition(pos.id, true);
    if (!pos || pos.status === 'attention' || pos.status === 'closed') continue;
    if (pos.venue === 'kyber' && !kyberHedgeBindingMatches(pos, eng.vaultAddress(), hedgeAccountKey(eng.binanceBinding))) continue;
    // 旧版人工仅平空没有写下意图。实平已超出终局卖出比例且没有预平空时，剩余现货和空仓须交由人工核实。
    if ((pos.status === 'hedged' || pos.status === 'unwinding') && !isPositionApxCleared(pos)
      && units(pos.unwoundStrcQty) * BigInt(pos.apxQtyRaw) > units(pos.hedgedStrcQty) * BigInt(pos.apxSoldRaw)
      && !eng.store.hasActiveProvisionalOrderForPosition(pos.id) && eng.store.positionFillState(pos) === 'verified'
      && eng.store.hasConfirmedSellTotal(pos)) {
      const reason = '已平 STRC 超过原仓位终局卖出比例，请核对是否有旧版人工平空中断及两侧剩余数量';
      eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: eng.now() });
      eng.onAlert?.('apyx-fault', reason);
      continue;
    }
    if (pos.status === 'provisional_hedging' || pos.status === 'provisional_hedged') {
      const provIssue = eng.hedger.positionExecutionIssue(pos, { allowProvisionalHedge: true });
      if (provIssue) {
        if (provIssue.code !== 'position_fill_pending') {
          eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: provIssue.reason, updatedAt: eng.now() });
          await eng.triggerHalt(provIssue.reason);
        }
        continue;
      }
      // P1-3（Kyber）+ P1-D18（L224）：冷启动恢复 Kyber 预对冲仓位，校验关联全部非终局成员块哈希均位于规范链且无 reorg_reverted
      if (pos.venue === 'kyber') {
        const memberFills = eng.store.listKyberFillEventsByPosition(pos.id);
        const fallbackFill = memberFills.length === 0
          ? ((pos.sourceFillTxHash && pos.sourceFillLogIndex != null)
            ? eng.store.getKyberFillEvent(pos.sourceFillTxHash, pos.sourceFillLogIndex)
            : (eng.store.listProvisionalKyberFillEvents().find(f => f.positionId === pos.id) ?? null))
          : null;
        const fills = memberFills.length > 0 ? memberFills : (fallbackFill ? [fallbackFill] : []);
        if (fills.length === 0 || !eng.wallet) continue;
        if (fills.some(f => f.state === 'reorg_reverted')) continue;
        const nonFinalFills = fills.filter(f => f.state !== 'finalized');
        if (!eng.configState.config.kyberProvisionalHedgeEnabled) continue;
        if (nonFinalFills.length > 0) {
          const rpc = eng.rpcForWallet(eng.wallet, signal);
          const uniqueHeights = [...new Set(nonFinalFills.map(f => f.blockNumber))];
          try {
            const replies = await rpc.batch([
              { method: 'eth_chainId', params: [] },
              ...uniqueHeights.map(h => ({ method: 'eth_getBlockByNumber', params: [toQuantity(h), false] })),
            ]);
            const chainReply = replies[0];
            if (!chainReply?.ok || quantity(chainReply.result) !== ETH_MAINNET_CHAIN_ID) continue;
            const canonByHeight = new Map<number, string>();
            let allBlocksRead = true;
            for (let idx = 0; idx < uniqueHeights.length; idx++) {
              const rep = replies[idx + 1];
              if (!rep?.ok) { allBlocksRead = false; break; }
              const blk = parseApyxBlockHeader(rep.result);
              if (blk.number !== uniqueHeights[idx]!) { allBlocksRead = false; break; }
              canonByHeight.set(blk.number, blk.hash);
            }
            if (!allBlocksRead) continue;
            // 全部非终局成员均须位于当前规范链，任一成员离链即拒绝续做整仓预对冲（L224）
            if (!nonFinalFills.every(f => canonByHeight.get(f.blockNumber) === lower(f.blockHash))) continue;
          } catch {
            continue;
          }
        }
        if (pos.status === 'provisional_hedging') {
          await eng.enqueuePositionWork(pos.id, async () => {
            const latestBefore = eng.store.positionForExecution(pos.id);
            if (!latestBefore || latestBefore.status !== 'provisional_hedging') return;
            const res = await eng.hedger.hedgePosition(latestBefore.id, eng.configState.config, signal, { provisional: true });
            const latest = eng.store.getPosition(pos.id);
            if (res.ok && latest && latest.status === 'provisional_hedging') {
              const t = eng.now();
              eng.store.tx(() => {
                for (const f of fills) {
                  eng.store.markKyberFillProvisionalHedged(f.txHash, f.logIndex, t);
                }
                eng.store.updatePosition({ ...latest, status: 'provisional_hedged', updatedAt: t });
              });
            }
          });
        }
        continue;
      }
      const buyOrder = eng.store.listTrackingCowOrders('live').find(
        o => o.side === 'buy_apx' && o.positionId === pos.id
          && (o.provisionalState === 'provisional_hedging' || o.provisionalState === 'provisional_hedged'),
      );
      if (buyOrder) {
        // 硬红线 #2(d) + P1-3：重启续跑预对冲前必须先核验原预确认块/主网规范链成交，已遭深重组否定立即平清停机，绝不盲开新裸空
        const canonStatus = await eng.checkProvisionalOrderReorg(buyOrder, '冷启动恢复核验预对冲买单规范链状态', signal);
        if (canonStatus !== 'canonical') continue;
      } else if (pos.status === 'provisional_hedging') {
        continue;
      }
      if (pos.status === 'provisional_hedging') {
        await eng.enqueuePositionWork(pos.id, async () => {
          const latestBefore = eng.store.positionForExecution(pos.id);
          if (!latestBefore || latestBefore.status !== 'provisional_hedging') return;
          const res = await eng.hedger.hedgePosition(latestBefore.id, eng.configState.config, signal, { provisional: true });
          const latest = eng.store.getPosition(pos.id);
          if (res.ok && latest && latest.status === 'provisional_hedging') {
            const latestOrder = eng.store.listTrackingCowOrders('live').find(
              o => o.side === 'buy_apx' && o.positionId === latest.id && o.provisionalState === 'provisional_hedging',
            );
            if (latestOrder) {
              eng.store.markProvisionalHedged(latestOrder.orderUid, latest.id, eng.now());
            } else {
              eng.store.updatePosition({ ...latest, status: 'provisional_hedged', updatedAt: eng.now() });
            }
          }
        });
      }
      continue;
    }
    // P1-2：扫描关联卖单 provisional_hedging 的活跃仓位，先核验规范链再续平空并 markProvisionalHedged（纳入 positionId 互斥）
    const pendingProvSell = eng.store.listTrackingCowOrders('live').find(
      o => o.side === 'sell_apx' && o.positionId === pos.id && o.provisionalState === 'provisional_hedging',
    );
    if (pendingProvSell && pendingProvSell.provisionalSellRaw != null) {
      const sellProvIssue = eng.hedger.positionExecutionIssue(pos, { allowProvisionalSellUnwind: true });
      if (sellProvIssue) {
        if (sellProvIssue.code !== 'position_fill_pending') {
          eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: sellProvIssue.reason, updatedAt: eng.now() });
          await eng.triggerHalt(sellProvIssue.reason);
        }
        continue;
      }
      const canonStatus = await eng.checkProvisionalOrderReorg(pendingProvSell, '冷启动恢复核验预平空卖单规范链状态', signal);
      if (canonStatus !== 'canonical') continue;
      const adlHaltReason = await eng.enqueuePositionWork(pos.id, async (): Promise<string | null> => {
        const latestPos = eng.store.positionForExecution(pos.id);
        const latestOrder = eng.store.getCowOrder(pendingProvSell.orderUid);
        if (
          !latestPos || latestPos.status === 'closed' || latestPos.status === 'attention'
          || !latestOrder || latestOrder.provisionalState !== 'provisional_hedging' || latestOrder.provisionalSellRaw == null
        ) {
          return null;
        }
        const netShort = sub(latestPos.hedgedStrcQty, latestPos.unwoundStrcQty);
        if (cmp(netShort, '0') > 0) {
          const res = await eng.hedger.unwindShort(latestPos.id, eng.configState.config, signal, {
            provisionalSoldApxRaw: BigInt(latestOrder.provisionalSellRaw),
            preferMaker: true,
          });
          if (res.ok) {
            eng.store.markProvisionalHedged(latestOrder.orderUid, null, eng.now());
          }
          if (res.adlDetected) {
            const reason = `重启恢复卖单 2 确认预平空检测到 Binance ADL 漂移（缺口 ${res.adlDeficit ?? '0'} STRC），须人工核对`;
            const after = eng.store.getPosition(pos.id);
            if (after && after.status !== 'closed' && after.status !== 'attention') {
              eng.store.updatePosition({ ...after, status: 'attention', attentionReason: reason, updatedAt: eng.now() });
            }
            eng.onAlert?.('apyx-fault', `【Apyx 预平空 ADL 漂移熔断】持仓 ${pos.id.slice(0, 8)} ${reason}`);
            return reason;
          }
        } else {
          eng.store.markProvisionalHedged(latestOrder.orderUid, null, eng.now());
        }
        return null;
      });
      if (adlHaltReason) await eng.triggerHalt(adlHaltReason);
      continue;
    }
    await eng.recoverConfirmedExposure(pos, signal);
  }
}

export async function recoverConfirmedExposure(eng: ExecEngineHost, pos: ApyxPositionRecord, signal: AbortSignal): Promise<void> {
  if (eng.store.hasManualShortClose(pos) || (pos.venue === 'kyber' && !kyberHedgeBindingMatches(pos, eng.vaultAddress(), hedgeAccountKey(eng.binanceBinding)))
      || (eng.tradingAddress() !== null && pos.tradingAddress && eng.tradingAddress() !== pos.tradingAddress.toLowerCase())) return;
  // P2-32（L205）：允许因兄弟引擎短暂占用而延期重试的预对冲/预平空持仓在下一拍续跑
  if (pos.status === 'provisional_hedging') {
    await recoverInterruptedPositions(eng, signal);
    return;
  }
  const pendingProvSell = eng.store.listTrackingCowOrders('live').find(
    o => o.side === 'sell_apx' && o.positionId === pos.id && o.provisionalState === 'provisional_hedging',
  );
  if (pendingProvSell && pendingProvSell.provisionalSellRaw != null) {
    await recoverInterruptedPositions(eng, signal);
    return;
  }
  if (!await eng.checkPositionForExecution(pos)) return;
  if (pos.status === 'hedging') {
    await eng.enqueuePositionWork(pos.id, async () => {
      const latestBefore = eng.store.positionForExecution(pos.id);
      if (!latestBefore || latestBefore.status !== 'hedging') return;
      const res = await eng.hedger.hedgePosition(latestBefore.id, eng.configState.config, signal);
      const latest = eng.store.getPosition(pos.id);
      if (res.ok && latest && latest.status === 'hedging') {
        eng.store.updatePosition({ ...latest, status: 'hedged', updatedAt: eng.now() });
        eng.onAlert?.(
          'apyx-progress',
          `【Apyx 重启续对冲完成】持仓 ${pos.id.slice(0, 8)} 已补齐 STRCUSDT 对冲（累计空单 ${latest.hedgedStrcQty}）`,
        );
      }
    });
  } else if ((pos.status === 'unwinding' || pos.status === 'hedged') && BigInt(pos.apxSoldRaw) > 0n) {
    await eng.unwindAfterSellFill(pos, signal);
  }
}

/**
 * 读取 Binance 执行连接器新鲜 STRCUSDT 盘口（不写入急跌历史样本，供单轮采样与退出定价复用）：
 * - 支持为 urgent 减险通道绑定短超时（使用 anySignal 遵守 L206，结束后同步清理定时器与转发链接，零泄漏）；
 * - 仅在 fallbackLastBook=true（urgent 审计回退）时允许超时/失败回落 hedger.lastBook()，
 *   仍由 resolveFreshStrcPrice 统一核验新鲜度；非紧急路径严禁使用缓存旧盘口。
 */
export async function readFreshStrcBook(eng: ExecEngineHost,
  maxAgeMs: number,
  signal: AbortSignal,
  options?: { timeoutMs?: number; fallbackLastBook?: boolean },
): Promise<{ bid: string; ask: string; receivedAt: number } | null> {
  if (!eng.hedger.configured()) return null;
  const timeoutMs = options?.timeoutMs;
  const fallback = () => (options?.fallbackLastBook ? eng.hedger.lastBook() : null);
  if (timeoutMs === undefined) {
    try {
      return await eng.hedger.readBook(signal, maxAgeMs);
    } catch {
      return fallback();
    }
  }
  if (signal.aborted) return fallback();
  const localCtrl = new AbortController();
  const bookSignal = anySignal([signal, localCtrl.signal]);
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    const readPromise = eng.hedger.readBook(bookSignal, maxAgeMs);
    readPromise.catch(() => undefined);
    const raceAbort = new Promise<null>(resolve => {
      if (bookSignal.aborted) {
        resolve(null);
        return;
      }
      onAbort = () => resolve(null);
      bookSignal.addEventListener('abort', onAbort, { once: true });
      timeoutTimer = setTimeout(() => {
        localCtrl.abort(new DOMException('urgent strc quote timeout', 'TimeoutError'));
        resolve(null);
      }, Math.max(0, timeoutMs));
      timeoutTimer.unref?.();
    });
    const book = await Promise.race([readPromise, raceAbort]);
    return book ?? fallback();
  } catch {
    return fallback();
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (onAbort) bookSignal.removeEventListener('abort', onAbort);
    if (!localCtrl.signal.aborted) localCtrl.abort();
  }
}

/**
 * 在给定时刻 nowMs 按运行模式解析同时间窗新鲜 STRC 现价（L100）：
 * - live 模式严守实盘铁律：仅采信 Binance 执行连接器新鲜盘口，绝不回落至监控公开报价（含 Hyperliquid）；
 * - observe 模式优先采信新鲜 Binance 连接器盘口，缺失/过期时可回落至新鲜监控对照报价。
 */
export function resolveFreshStrcPrice(eng: ExecEngineHost,
  mode: ApyxExecMode,
  snap: ApyxSnapshotView,
  binanceBook: { bid: string; ask: string; receivedAt: number } | null,
  nowMs: number,
  maxAgeMs: number,
): { price: number | null; source: string; venue: string; fresh: boolean; ageMs: number | null } {
  let price: number | null = null;
  let source = 'none';
  let venue = 'none';
  let updatedAt: number | null = null;

  if (binanceBook) {
    const mid = (Number(binanceBook.bid) + Number(binanceBook.ask)) / 2;
    const bookAge = Math.max(0, nowMs - binanceBook.receivedAt);
    if (Number.isFinite(mid) && mid > 0 && bookAge <= maxAgeMs) {
      price = mid;
      source = 'binance_connector';
      venue = 'binance';
      updatedAt = binanceBook.receivedAt;
    }
  }
  if (
    price === null
    && mode === 'observe'
    && snap.strc.markPrice !== null
    && Number.isFinite(snap.strc.markPrice)
    && snap.strc.markPrice > 0
    && snap.sources.strc.ok
    && snap.sources.strc.at !== null
  ) {
    price = snap.strc.markPrice;
    source = snap.strc.source;
    venue = (snap.strc.primaryVenue ?? snap.strc.source ?? 'monitor').toLowerCase();
    updatedAt = snap.sources.strc.at;
  }

  const ageMs = updatedAt !== null ? Math.max(0, nowMs - updatedAt) : null;
  const fresh = price !== null && ageMs !== null && ageMs <= maxAgeMs;
  return { price: fresh ? price : null, source, venue, fresh, ageMs };
}

export async function sampleStrcPrice(eng: ExecEngineHost,
  snap: ApyxSnapshotView,
  signal: AbortSignal,
): Promise<{
  price: number | null;
  source: string;
  fresh: boolean;
  ageMs: number | null;
  binanceBook: { bid: string; ask: string; receivedAt: number } | null;
}> {
  const maxAgeMs = eng.configState.config.maxStrcStaleSec * 1000;
  const binanceBook = await eng.readFreshStrcBook(maxAgeMs, signal);
  const t = eng.now();
  const resolved = eng.resolveFreshStrcPrice(eng.mode, snap, binanceBook, t, maxAgeMs);
  if (resolved.fresh && resolved.price !== null) {
    eng.strcSamples.push({ at: t, price: resolved.price, venue: resolved.venue });
    const cutoff = t - STRC_HISTORY_WINDOW_MS;
    while (eng.strcSamples.length > 0 && eng.strcSamples[0]!.at < cutoff) {
      eng.strcSamples.shift();
    }
  }
  return { ...resolved, binanceBook };
}

export function computeStrcDrops(eng: ExecEngineHost): { drop1mPct: number | null; drop5mPct: number | null } {
  if (eng.strcSamples.length < 2) return { drop1mPct: null, drop5mPct: null };
  const latest = eng.strcSamples[eng.strcSamples.length - 1]!;
  let count1m = 0;
  let count5m = 0;
  let high1m = latest.price;
  let high5m = latest.price;
  for (const s of eng.strcSamples) {
    if (s.venue !== latest.venue) continue;
    const dt = latest.at - s.at;
    if (dt <= 60_000) {
      count1m += 1;
      if (s.price > high1m) high1m = s.price;
    }
    if (dt <= 300_000) {
      count5m += 1;
      if (s.price > high5m) high5m = s.price;
    }
  }
  const drop1mPct = count1m >= 2 && high1m > 0 ? Math.round(((high1m - latest.price) / high1m) * 10000) / 100 : null;
  const drop5mPct = count5m >= 2 && high5m > 0 ? Math.round(((high5m - latest.price) / high5m) * 10000) / 100 : null;
  return { drop1mPct, drop5mPct };
}

export async function checkRiskAndMaybeHalt(eng: ExecEngineHost,
  snap: ApyxSnapshotView,
  strcLive: { price: number | null; fresh: boolean; ageMs: number | null; source: string },
  cfg: ApyxExecConfig,
  signal: AbortSignal,
  budgetOnlyWallet?: ApyxOnchainWalletState,
): Promise<boolean> {
  const t = eng.now();

  // 1) 检查链上 Capped CR 绝对下限与单轮骤降（触发 halted），并同步记录 CR 更新时刻的 STRC 基线价（P0-5）
  const cr = snap.protocol.cappedCr;
  const crRound = snap.protocol.cappedCrRoundId;
  if (cr !== null) {
    if (cr < cfg.minCappedCr) {
      await eng.triggerHalt(`链上 Capped CR（${cr.toFixed(4)}）跌破安全下限 ${cfg.minCappedCr.toFixed(4)}`);
      return true;
    }
    if (crRound && crRound !== eng.lastSeenCrRoundId) {
      const crTs = snap.protocol.cappedCrUpdatedAt;
      const strcTs = snap.protocol.strcOracleUpdatedAt;
      const oracleTwoWayAligned = crTs !== null && strcTs !== null && Math.abs(strcTs - crTs) <= 5 * 60_000;
      const crIsRecent = crTs !== null && Math.abs(t - crTs) <= 5 * 60_000;
      const canFallbackBinanceLive = crIsRecent
        && (strcTs === null || strcTs <= crTs + 5 * 60_000)
        && strcLive.fresh
        && strcLive.source === 'binance_connector'
        && strcLive.price !== null
        && strcLive.price > 0;
      // v0.203.1 + P0-5：优先使用 Binance 1m K 线精确对齐到 CR 更新时刻的基准价；
      // 否则仅当 Chainlink STRC 与 CR 预言机双向对齐（|strcTs - crTs| <= 5m）才写入 Chainlink 基价，
      // 或在 CR 更新 5m 内且 STRC 未超前 CR > 5m 且 Binance 连接器盘口新鲜时写入实时 Binance 盘口价；
      // 盘前/夜盘 STRC 停在旧收盘（strcTs < crTs - 5m）或 STRC 先于 CR 更新（strcTs > crTs + 5m）且无 Binance K 线时，绝不写入旧价或暴跌价，必须清空基线确保 fail-closed。
      let nextCrStrc: number | null = null;
      if (snap.protocol.strcRefSource === 'binance_kline' && snap.protocol.strcRefUsd !== null && snap.protocol.strcRefUsd > 0) {
        nextCrStrc = snap.protocol.strcRefUsd;
      } else if (oracleTwoWayAligned) {
        if (snap.protocol.strcRefSource === 'chainlink' && snap.protocol.strcRefUsd !== null && snap.protocol.strcRefUsd > 0) {
          nextCrStrc = snap.protocol.strcRefUsd;
        } else if (snap.protocol.strcOracleUsd !== null && snap.protocol.strcOracleUsd > 0) {
          nextCrStrc = snap.protocol.strcOracleUsd;
        } else if (canFallbackBinanceLive) {
          nextCrStrc = strcLive.price!;
        }
      } else if (canFallbackBinanceLive) {
        nextCrStrc = strcLive.price!;
      }
      // P2-47（L217）：多键 CR 基线写入纳入单 SQLite 事务，防止崩溃导致新 CR 轮次继承旧 last_cr_strc_price
      const persistCrBaseline = () => {
        eng.store.tx(() => {
          eng.store.setMeta('last_cr_round_id', crRound);
          eng.store.setMeta('last_cr_value', String(cr));
          eng.store.setMeta('last_cr_strc_price', nextCrStrc !== null ? String(nextCrStrc) : null);
        });
        eng.lastSeenCrRoundId = crRound;
        eng.lastSeenCrValue = cr;
        eng.lastCrStrcPrice = nextCrStrc;
      };
      if (eng.lastSeenCrValue !== null && eng.lastSeenCrValue > 0) {
        const dropPct = ((eng.lastSeenCrValue - cr) / eng.lastSeenCrValue) * 100;
        if (dropPct >= cfg.crDropStepPct) {
          persistCrBaseline();
          await eng.triggerHalt(`链上 Capped CR 单轮骤降 ${dropPct.toFixed(2)}%（触发 >= ${cfg.crDropStepPct}% 熔断）`);
          return true;
        }
      }
      persistCrBaseline();
    }
  }

  // 1.5) P0-5 + P1 #6：协议基本面防接飞刀检查（apyVaultRate 净值回撤、apxTotalSupply 异常增发、apyUSD/金库折价失锚）
  // 过期（>=24h）或缺失的供应量基线先在检查前刷新（优先采信未超期滚动快照基线，否则重置为当前供应量），避免长停机自然增长后复启死锁。
  // 净值回撤与 apyToVault 两条只在开启 apyUSD 交易时拦截；未开启时峰值与供应量基线照常推进，开启当拍即按连续维护的基线判定。
  const curVaultRate = snap.protocol.apyVaultRate;
  const snapPeakRate = validSaneVaultRate(snap.protocol.apyVaultRatePeak);
  const localPeakRate = validSaneVaultRate(eng.peakApyVaultRate);
  const effectivePeakRate = Math.max(localPeakRate ?? 0, snapPeakRate ?? 0) || null;
  const curSupply = snap.protocol.apxTotalSupply;
  const snapSupplyBase = typeof snap.protocol.apxSupplyBaseline === 'number'
    && Number.isFinite(snap.protocol.apxSupplyBaseline)
    && snap.protocol.apxSupplyBaseline > 0
    ? snap.protocol.apxSupplyBaseline
    : null;
  const snapSupplyBaseAt = typeof snap.protocol.apxSupplyBaselineAt === 'number'
    && Number.isFinite(snap.protocol.apxSupplyBaselineAt)
    && snap.protocol.apxSupplyBaselineAt > 0
    ? snap.protocol.apxSupplyBaselineAt
    : null;
  const snapSupplyBaseFresh = snapSupplyBase !== null
    && (snapSupplyBaseAt === null || (t >= snapSupplyBaseAt && t - snapSupplyBaseAt < APYX_SUPPLY_BASELINE_TTL_MS));
  const localSupplyBaseStale = eng.baselineApxSupply === null
    || eng.baselineApxSupplyAt === null
    || t - eng.baselineApxSupplyAt >= APYX_SUPPLY_BASELINE_TTL_MS
    || t < eng.baselineApxSupplyAt;
  if (localSupplyBaseStale) {
    if (snapSupplyBaseFresh && snapSupplyBase !== null) {
      const nextAt = snapSupplyBaseAt ?? t;
      eng.store.tx(() => {
        eng.store.setMeta('baseline_apx_supply', String(snapSupplyBase));
        eng.store.setMeta('baseline_apx_supply_at', String(nextAt));
      });
      eng.baselineApxSupply = snapSupplyBase;
      eng.baselineApxSupplyAt = nextAt;
    } else if (curSupply !== null && Number.isFinite(curSupply) && curSupply > 0) {
      eng.store.tx(() => {
        eng.store.setMeta('baseline_apx_supply', String(curSupply));
        eng.store.setMeta('baseline_apx_supply_at', String(t));
      });
      eng.baselineApxSupply = curSupply;
      eng.baselineApxSupplyAt = t;
    }
  }
  const effectiveSupplyBase = eng.baselineApxSupply ?? (snapSupplyBaseFresh ? snapSupplyBase : null);
  const fundamentals = evaluateProtocolFundamentals({
    apyVaultRate: curVaultRate,
    peakApyVaultRate: effectivePeakRate,
    apxTotalSupply: curSupply,
    baselineApxTotalSupply: effectiveSupplyBase,
    apyToVault: snap.ratios.apyToVault,
    apyUsdGuards: cfg.apyUsdEnabled === true,
  });
  if (fundamentals.haltReason) {
    await eng.triggerHalt(fundamentals.haltReason);
    return true;
  }
  // P1 #3：仅从 feed.ts 经连续确认与 <=100 合理边界守卫后的 apyVaultRatePeak 推进持久化峰值，绝不用单拍原始 curVaultRate 污染 SQLite
  if (snapPeakRate !== null && (eng.peakApyVaultRate === null || snapPeakRate > eng.peakApyVaultRate)) {
    eng.peakApyVaultRate = snapPeakRate;
    eng.store.setMeta('peak_apy_vault_rate', String(snapPeakRate));
  }
  if (fundamentals.blockReason) {
    eng.blockReason = fundamentals.blockReason;
    return true;
  }

  // 2) 检查当日已实现亏损硬熔断
  const lossReason = eng.dailyLossReason(t, cfg);
  if (lossReason) {
    await eng.triggerHalt(lossReason);
    return true;
  }

  // 3) 检查待人工核对异常仓位与 L207 磁盘热私钥吊销（每次风控轮次实时复核磁盘文件）
  const attention = eng.store.listActivePositions(eng.mode).filter(p => p.status === 'attention');
  if (attention.length > 0) {
    await eng.triggerHalt(`存在 ${attention.length} 笔待人工核对的异常持仓`);
    return true;
  }
  if (eng.store.hasAttentionKyberOrder(eng.mode)) {
    await eng.triggerHalt('存在待人工核对的异常 KyberSwap 挂单');
    return true;
  }
  if (eng.mode === 'live') {
    if (eng.wallet) {
      try {
        eng.requireActiveWalletOnDisk();
      } catch (err) {
        await eng.triggerHalt(sanitizeExecError(err));
        return true;
      }
    }
    if (!eng.wallet) {
      await eng.triggerHalt('热钱包或通用金库配置已从磁盘移除（L207 吊销），实盘自动熔断停机');
      return true;
    }
  }

  // 3.5) CoW OrderBook API 连续 5xx/超时仅冻结新买单，绝不阻塞退出卖单与残余平空
  if (eng.mode === 'live' && eng.cowApiFrozenUntil > 0) {
    if (t < eng.cowApiFrozenUntil) {
      eng.blockReason = eng.cowApiFreezeReason ?? 'CoW OrderBook API 连续异常，暂冻结新买单（退出卖单与残余平空不受影响）';
      return true;
    }
    eng.cowApiFrozenUntil = 0;
    eng.cowApiFreezeReason = null;
    eng.consecutiveCowErrors = 0;
  }

  // 3.6) P1-13：STRC 资金费率门禁（min(|f_binance|, |f_hyperliquid|) <= 200%，仅阻断新买单，不影响平仓与减险）
  if (eng.mode === 'live') {
    const fundingGate = eng.hedger.checkFundingGate();
    if (!fundingGate.ok) {
      eng.blockReason = fundingGate.reason ?? 'STRC 永续年化资金费率门禁未通过，暂停新挂买单';
      return true;
    }
  }

  // 4) STRC 下跌不再整体撤单冷却：由定价锚 min(cappedCr, liveEstimatedCr) 下移与改价作废阈值逐单处理

  // 5) 检查主网 RPC 与 STRC 行情新鲜度
  const rpcAgeMs = snap.sources.rpc.at !== null ? t - snap.sources.rpc.at : Infinity;
  if (!snap.sources.rpc.ok || rpcAgeMs > cfg.maxRpcStaleSec * 1000) {
    eng.blockReason = `以太坊主网监控快照陈旧或不可用（${Number.isFinite(rpcAgeMs) ? `${Math.round(rpcAgeMs / 1000)}s` : '未采集'}）`;
    return true;
  }
  if (eng.mode === 'live' && !strcLive.fresh) {
    eng.blockReason = 'Binance STRCUSDT 实时盘口过期或不可用，暂停挂新买单';
    return true;
  }
  const walletStaleLimitMs = Math.max(cfg.maxRpcStaleSec * 1000, WALLET_POLL_RUNNING_MS * 3);
  const riskWallet = eng.onchainWallet ?? budgetOnlyWallet;
  if (eng.mode === 'live' && riskWallet) {
    const walletAgeMs = Math.max(0, t - riskWallet.checkedAt);
    if (walletAgeMs > walletStaleLimitMs) {
      eng.blockReason = `执行钱包主网 RPC 快照已过期（${Math.round(walletAgeMs / 1000)}s${eng.onchainWalletError ? `：${eng.onchainWalletError}` : ''}），暂停挂新买单`;
      return true;
    }
    const mode = eng.walletMode();
    // P1-1 / P2-2：确定性金库篡改/撤权/暂停违例须先于低 Gas 与瞬态报错触发熔断停机，防止低 ETH 掩盖高危安全告警
    if (mode === 'vault' && eng.onchainVault) {
      const v = eng.onchainVault;
      if (v.codeHashMismatch) {
        await eng.triggerHalt('金库地址合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致');
        return true;
      }
      if (v.codeMissing) {
        await eng.triggerHalt('金库地址未检测到已部署合约代码（eth_getCode 为空）');
        return true;
      }
      if (v.stateReadUnauthorized) {
        await eng.triggerHalt('金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换 Operator 权限）');
        return true;
      }
      if (!v.error) {
        const identityError = vaultIdentityError(v, eng.wallet ? walletExpectedOwner(eng.wallet) : null);
        if (identityError) {
          await eng.triggerHalt(identityError.message);
          return true;
        }
        if (v.paused !== false) {
          await eng.triggerHalt('金库当前处于链上暂停状态（paused=true）');
          return true;
        }
      }
    }
    const gasBlocker = eng.buyGasBlockers(riskWallet, mode, cfg.minEthGas)[0];
    if (gasBlocker) {
      eng.blockReason = gasBlocker;
      return true;
    }
    // 成交后的二次读取失败时，只用已核实金额判断哪些旧单应回撤；本拍新单由 postFill 强制阻断。
    if (mode === 'vault' && !eng.onchainWallet && budgetOnlyWallet) return false;
    if (mode === 'vault') {
      const v = eng.onchainVault;
      if (!v) {
        eng.blockReason = eng.onchainWalletError ?? '尚未读到通用金库链上状态，暂停挂新买单';
        return true;
      }
      if (v.error) {
        eng.blockReason = `读取通用金库状态失败：${v.error}`;
        return true;
      }
      if (v.orderEpoch === null || BigInt(v.orderEpoch) <= 0n) {
        eng.blockReason = '金库 orderEpoch 无效（<= 0），暂停挂新买单';
        return true;
      }
      if (v.maxBuyPriceRaw === null || BigInt(v.maxBuyPriceRaw) <= 0n) {
        eng.blockReason = '金库静态买价上限 maxBuyPrice 为 0，当前禁止挂买单';
        return true;
      }
      if (v.maxOrderDuration === null || v.maxOrderDuration < 60) {
        eng.blockReason = `金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration ?? '未知'}s）低于 60s 最低要求`;
        return true;
      }
      if (cfg.orderTtlSec > v.maxOrderDuration) {
        eng.blockReason = `配置 orderTtlSec（${cfg.orderTtlSec}s）超出金库 GuardConfig.maxOrderDuration（${v.maxOrderDuration}s）`;
        return true;
      }
    }
  } else if (eng.mode === 'live' && eng.walletMode() === 'vault') {
    eng.blockReason = eng.onchainWalletError ?? '尚未读到通用金库链上状态，暂停挂新买单';
    return true;
  }

  // 6) P1-13 / P0-2：开空前按实际可同时在链上成交的总毛买单敞口校验 Binance 可用保证金 / 维持保证金率 / 强平距离
  if (eng.mode === 'live' && eng.hedger.configured()) {
    const nowSec = Math.floor(t / 1000);
    const concurrentBuyUsdc = eng.computeMaxConcurrentBuyExposureUsdc(cfg, nowSec, 0, eng.onchainWallet);
    const targetNotional = concurrentBuyUsdc * cfg.hedgeRatio;
    const notionalIncreased = targetNotional > eng.lastMarginPreflightNotional + 1e-6;
    if (t - eng.lastMarginPreflightAt >= MARGIN_PREFLIGHT_CACHE_MS || !eng.lastMarginPreflightResult.ok || notionalIncreased) {
      eng.lastMarginPreflightAt = t;
      eng.lastMarginPreflightNotional = targetNotional;
      try {
        eng.lastMarginPreflightResult = await eng.hedger.checkOpenMarginPreflight(targetNotional, signal);
      } catch (err) {
        eng.lastMarginPreflightResult = { ok: false, reason: `Binance 保证金预检失败：${sanitizeExecError(err)}` };
      }
    }
    if (!eng.lastMarginPreflightResult.ok) {
      eng.blockReason = eng.lastMarginPreflightResult.reason ?? 'Binance 账户可用保证金或强平距离不足，暂停挂新买单';
      return true;
    }
    if (eng.l205Coordinator) {
      const quota = eng.l205Coordinator.checkOpenQuota({
        accountKey: hedgeAccountKey(eng.binanceBinding),
        notionalUsd: Number.isFinite(targetNotional) && targetNotional > 0 ? targetNotional : null,
      });
      if (!quota.ok) {
        eng.blockReason = quota.reason;
        return true;
      }
    }
  }
  return false;
}

export function kyberDustWalletAddress(eng: ExecEngineHost): string | undefined {
  if (eng.mode === 'observe') {
    return eng.vaultAddress() ?? '0x0000000000000000000000000000000000000000';
  }
  return eng.tradingAddress() ?? undefined;
}

export function kyberBuyScope(eng: ExecEngineHost): BuyLadderScope {
  const addr = eng.kyberDustWalletAddress() ?? null;
  return {
    mode: eng.mode,
    walletMode: eng.mode === 'observe' ? 'vault' : eng.walletMode(),
    tradingAddress: addr,
  };
}

export function isVaultKyberGuardValid(eng: ExecEngineHost, v: ApyxOnchainVaultState): boolean {
  return v.vaultVersion === 3
    && Boolean(v.kyberProtocolMatches)
    && lower(v.limitOrderProtocol ?? '') === lower(KYBER_DSLO_CONTRACTS.protocol)
    && lower(v.protocolFeeRecipient ?? '') === lower(KYBER_DSLO_CONTRACTS.feeRecipient)
    && typeof v.maxProtocolFeeUnits === 'number'
    && v.maxProtocolFeeUnits >= Number(KYBER_DSLO_DEFAULT_FEE_UNITS);
}

export function computeMinBuyTierRequirements(eng: ExecEngineHost, cfg: ApyxExecConfig): {
  hasEnabledTier: boolean;
  minCombinedUsdc: number;
  minCowUsdc: number;
  minKyberUsdc: number;
  minCombinedRaw: bigint;
  minCowRaw: bigint;
  minKyberRaw: bigint;
} {
  const enabledAllTiers = [
    ...cfg.tiers.filter(t => t.enabled),
    ...(cfg.apyUsdEnabled ? cfg.apyUsdTiers.filter(t => t.enabled) : []),
  ];
  const hasEnabledTier = enabledAllTiers.length > 0;
  const minCombinedUsdc = hasEnabledTier ? Math.min(...enabledAllTiers.map(t => t.amountUsdc)) : 0;
  const cowSlices = enabledAllTiers.map(t => splitTierAmounts(t.amountUsdc, cfg).cowUsdc).filter(v => v > 0);
  const kyberSlices = enabledAllTiers.map(t => splitTierAmounts(t.amountUsdc, cfg).kyberUsdc).filter(v => v > 0);
  const minCowUsdc = cowSlices.length > 0 ? Math.min(...cowSlices) : 0;
  const minKyberUsdc = kyberSlices.length > 0 ? Math.min(...kyberSlices) : 0;
  return {
    hasEnabledTier,
    minCombinedUsdc,
    minCowUsdc,
    minKyberUsdc,
    minCombinedRaw: BigInt(Math.round(minCombinedUsdc * 1e6)),
    minCowRaw: BigInt(Math.round(minCowUsdc * 1e6)),
    minKyberRaw: BigInt(Math.round(minKyberUsdc * 1e6)),
  };
}

/** P0-2：计算当前实盘可同时在链上成交的最大毛买单敞口（有余额/授权物理封顶时按 min(毛敞口, min(余额, 授权)) 封顶）。 */
export function computeMaxConcurrentBuyExposureUsdc(eng: ExecEngineHost,
  cfg: ApyxExecConfig,
  nowSec: number,
  extraTierUsdc = 0,
  walletOverride: ApyxOnchainWalletState | null = eng.onchainWallet,
): number {
  const enabledTiersSum = cfg.tiers.filter(tier => tier.enabled).reduce((sum, tier) => sum + tier.amountUsdc, 0)
    + (cfg.apyUsdEnabled ? cfg.apyUsdTiers.filter(tier => tier.enabled).reduce((sum, tier) => sum + tier.amountUsdc, 0) : 0);
  const activePositions = eng.store.listActivePositions(eng.mode);
  const heldUsdc = activePositions.reduce((sum, p) => sum + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0);
  const remainingBudget = Math.max(0, cfg.maxTotalUsdc - heldUsdc);
  const singleGenTarget = Math.min(enabledTiersSum, remainingBudget);
  const scope: BuyLadderScope = {
    mode: eng.mode,
    walletMode: eng.walletMode(),
    tradingAddress: eng.tradingAddress(),
  };
  const kyberScope = eng.kyberBuyScope();
  const trackingBuys = eng.store.listTrackingCowOrders(eng.mode).filter(o => o.side === 'buy_apx');
  const budget = computeBuyLadderBudget(trackingBuys, cfg, nowSec, scope);
  const activeKyberOrders = eng.store.listActiveKyberOrders(eng.mode);
  const kyberCommitted = computeKyberCommittedUsdc(
    activeKyberOrders,
    eng.store.listKyberDust(eng.kyberDustWalletAddress()),
    nowSec,
    { scope: kyberScope, refreshLeadSec: cfg.refreshLeadSec },
  );

  let imminentRelayUsdc = 0;
  let kyberRelayPeakTarget = 0;
  if (cfg.kyberEnabled && cfg.kyberSharePct > 0) {
    const enabledKyberSum = cfg.tiers.filter(tier => tier.enabled).reduce((sum, tier) => sum + splitTierAmounts(tier.amountUsdc, cfg).kyberUsdc, 0)
      + (cfg.apyUsdEnabled ? cfg.apyUsdTiers.filter(tier => tier.enabled).reduce((sum, tier) => sum + splitTierAmounts(tier.amountUsdc, cfg).kyberUsdc, 0) : 0);
    // Kyber 短 TTL 0-Gas 自然到期接力窗口内新旧两代买单并存，峰值在途毛敞口可达该分片的 2 倍
    kyberRelayPeakTarget = singleGenTarget + Math.min(enabledKyberSum, remainingBudget);
  }
  if (extraTierUsdc === 0) {
    for (let idx = 0; idx < cfg.tiers.length; idx++) {
      const tier = cfg.tiers[idx]!;
      if (!tier.enabled) continue;
      const split = splitTierAmounts(tier.amountUsdc, cfg);
      const bucket = budget.buckets.get(idx);
      const live = bucket?.live ?? [];
      if (live.length === 1 && live[0]!.validTo > nowSec && isNearExpiryOpenTail(live[0]!, cfg, nowSec)) {
        imminentRelayUsdc += split.cowUsdc;
      }
      if (cfg.kyberEnabled && cfg.kyberSharePct > 0 && split.kyberUsdc >= 50) {
        const kyberLive = activeKyberOrders.filter(
          o => o.side === 'buy'
            && o.baseAsset === 'apxUSD'
            && o.tierIndex === idx
            && nowSec < o.expiredAt
            && isTrackingKyberStatus(o.status)
            && (!kyberScope.tradingAddress || lower(o.vaultAddress ?? o.owner) === lower(kyberScope.tradingAddress)),
        );
        if (kyberLive.length === 1 && kyberLive[0]!.status === 'open' && kyberLive[0]!.expiredAt - nowSec <= cfg.refreshLeadSec) {
          imminentRelayUsdc += split.kyberUsdc;
        }
      }
    }
    if (cfg.apyUsdEnabled) {
      for (let idx = 0; idx < cfg.apyUsdTiers.length; idx++) {
        const tier = cfg.apyUsdTiers[idx]!;
        if (!tier.enabled) continue;
        const split = splitTierAmounts(tier.amountUsdc, cfg);
        const bucket = budget.buckets.get(APY_COW_TIER_INDEX_OFFSET + idx);
        const live = bucket?.live ?? [];
        if (live.length === 1 && live[0]!.validTo > nowSec && isNearExpiryOpenTail(live[0]!, cfg, nowSec)) {
          imminentRelayUsdc += split.cowUsdc;
        }
        if (cfg.kyberEnabled && cfg.kyberSharePct > 0 && split.kyberUsdc >= 50) {
          const kyberLive = activeKyberOrders.filter(
            o => o.side === 'buy'
              && o.baseAsset === 'apyUSD'
              && o.tierIndex === idx
              && nowSec < o.expiredAt
              && isTrackingKyberStatus(o.status)
              && (!kyberScope.tradingAddress || lower(o.vaultAddress ?? o.owner) === lower(kyberScope.tradingAddress)),
          );
          if (kyberLive.length === 1 && kyberLive[0]!.status === 'open' && kyberLive[0]!.expiredAt - nowSec <= cfg.refreshLeadSec) {
            imminentRelayUsdc += split.kyberUsdc;
          }
        }
      }
    }
  }

  const rawGrossExposure = Math.max(
    singleGenTarget,
    kyberRelayPeakTarget,
    budget.liveGrossUsdc + kyberCommitted.liveGrossUsdc + (extraTierUsdc > 0 ? extraTierUsdc : imminentRelayUsdc),
  );
  const hardGrossCap = Math.max(0, 2 * cfg.maxTotalUsdc - heldUsdc);
  const cappedByHardMax = Math.min(hardGrossCap, rawGrossExposure);

  if (walletOverride) {
    const walletBal = scaleBigInt(BigInt(walletOverride.usdcBalanceRaw), APYX_DECIMALS.usdc, 4);
    const cowAllow = scaleBigInt(BigInt(walletOverride.usdcAllowanceRaw), APYX_DECIMALS.usdc, 4);
    const kyberAllow = cfg.kyberEnabled && cfg.kyberSharePct > 0 && walletOverride.kyberUsdcAllowanceRaw
      ? scaleBigInt(BigInt(walletOverride.kyberUsdcAllowanceRaw), APYX_DECIMALS.usdc, 4)
      : 0;
    const totalAllow = cowAllow + kyberAllow;
    const physicalCap = Math.max(0, Math.min(walletBal, totalAllow));
    return Math.min(cappedByHardMax, physicalCap);
  }
  return cappedByHardMax;
}

export function dailyLossReason(eng: ExecEngineHost, at: number, cfg: ApyxExecConfig, mode: ApyxExecMode = eng.mode): string | null {
  const pnl = eng.store.sumTodayRealizedPnl(utcDayStart(at), mode);
  return pnl <= -cfg.maxDailyLossUsd ? `当日已实现亏损 $${Math.abs(pnl).toFixed(2)} 达到上限 $${cfg.maxDailyLossUsd}` : null;
}

export async function refreshL205Status(eng: ExecEngineHost, signal: AbortSignal, force: boolean): Promise<void> {
  if (!eng.binance || !eng.binanceBinding) {
    eng.l205CheckAppliedSeq = ++eng.l205CheckSeq;
    eng.l205BlockedReason = '未配置 Binance 执行账户';
    return;
  }
  const t = eng.now();
  const acctKey = hedgeAccountKey(eng.binanceBinding);
  const hedgeVersion = eng.l205Coordinator && acctKey
    ? eng.l205Coordinator.accountVersion(acctKey)
    : eng.hedger.executionVersion();
  const inFlight = eng.l205Coordinator && acctKey
    ? eng.l205Coordinator.accountInFlightCount(acctKey)
    : eng.hedger.activeInFlightCount();
  if (!force && inFlight === 0 && eng.lastL205HedgeVersion === hedgeVersion && t - eng.lastL205CheckAt < L205_REFRESH_MS) return;
  // P2-46（L089）：以单调序号屏蔽慢拍乱序覆写，防止后台旧快照清空随后 start(live) 写入的真实 l205BlockedReason
  const seq = ++eng.l205CheckSeq;
  const applyReason = (reason: string | null) => {
    if (seq < eng.l205CheckAppliedSeq || eng.closed) return;
    eng.l205CheckAppliedSeq = seq;
    eng.l205BlockedReason = reason;
  };
  eng.lastL205CheckAt = t;
  eng.lastL205HedgeVersion = hedgeVersion;

  if (eng.l205Coordinator) {
    try {
      const activeLive = eng.store.listActivePositions('live');
      const issue = eng.binanceExposureIssue(activeLive);
      if (issue) {
        applyReason(issue);
        return;
      }
      const check = await eng.l205Coordinator.verifyAccount({
        engineId: 'cow',
        binance: eng.binance,
        binding: eng.binanceBinding,
        signal,
        queued: force,
        extraExternal: eng.l205ExternalChecks(),
      });
      if (seq < eng.l205CheckAppliedSeq || eng.closed) return;
      if (check.status === 'busy_inflight') {
        // 严禁在同账户存在在途对冲时 fail-open 清空既有 l205BlockedReason！
        return;
      }
      if (check.status === 'blocked') {
        applyReason(check.reason ?? 'L205 共享账本校验未通过');
        return;
      }
      applyReason(null);
    } catch (error) {
      applyReason(`L205 隔离核验读取失败（fail-closed）：${sanitizeExecError(error)}`);
    }
    return;
  }

  try {
    // 1) 同进程本地锁与原生跨所规则（fail-closed）
    if (eng.readLocalL205) {
      const local = eng.readLocalL205();
      const hit = local.get(APYX_HEDGE_SYMBOL);
      if (hit) {
        applyReason(`L205 本地冲突：${hit}`);
        return;
      }
    }
    // 2) 兄弟模块忙碌校验
    if (eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
      applyReason(`L205 冲突：${APYX_HEDGE_SYMBOL} 正在被其他模块使用`);
      return;
    }
    // 3) 先核对原绑定，再以该 UID 的 STRCUSDT 快照检查外部多头、挂单和实际净仓。
    const activeLive = eng.store.listActivePositions('live');
    const issue = eng.binanceExposureIssue(activeLive);
    if (issue) {
      applyReason(issue);
      return;
    }
    const account = await eng.hedger.readBoundAccount(signal);
    if (seq < eng.l205CheckAppliedSeq || eng.closed) return;
    // 即使在途对冲中，外部多头也零容忍立即阻断
    const extLong = account.positions.find(p => p.symbol === APYX_HEDGE_SYMBOL && p.side === 'long' && !isZero(p.quantity));
    if (extLong) {
      applyReason(`L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${extLong.quantity}`);
      return;
    }
    if (!force && (inFlight > 0 || eng.hedger.activeInFlightCount() > 0)) {
      // 在途对冲期间不做空仓净额差误判，也绝不清空既有 l205BlockedReason
      return;
    }
    const netIssue = eng.hedger.netPositionIssue(account);
    if (netIssue) {
      applyReason(`L205 冲突：${netIssue}`);
      return;
    }
    if (account.openOrders.some(o => o.symbol === APYX_HEDGE_SYMBOL)) {
      applyReason(`L205 冲突：Binance 账户存在未成交的 ${APYX_HEDGE_SYMBOL} 挂单或条件单`);
      return;
    }
    applyReason(null);
  } catch (error) {
    // fail-closed：读取 L205 状态失败时拒绝开新单
    applyReason(`L205 隔离核验读取失败（fail-closed）：${sanitizeExecError(error)}`);
  }
}

export async function triggerHalt(eng: ExecEngineHost, reason: string, cowOrder?: ApyxCowOrderRecord): Promise<void> {
  eng.controlEpoch++;
  const hadPending = eng.pendingAutoResume;
  eng.pendingAutoResume = null;
  if (hadPending || eng.autoResumeView.state === 'pending') {
    eng.autoResumeView = {
      state: 'blocked',
      targetStatus: hadPending?.intent.desiredStatus ?? eng.autoResumeView.targetStatus,
      targetMode: hadPending?.intent.mode ?? eng.autoResumeView.targetMode,
      message: `触发熔断停机，已终止自动恢复：${reason}`,
      at: eng.now(),
      attempts: (hadPending?.attempts ?? eng.autoResumeView.attempts) + 1,
      lastError: reason,
    };
  }
  if (eng.status === 'halted' && eng.haltReason === reason) return;
  eng.status = 'halted';
  eng.haltReason = reason;
  eng.releaseL205ActiveClaim();
  try {
    eng.store.tx(() => {
      eng.store.setMeta('halt_reason', reason);
      eng.store.clearRuntimeIntent();
    });
  } catch (err) {
    eng.log(`落盘 halt_reason 失败：${sanitizeExecError(err)}`);
  }
  await eng.cancelAllActiveBuyOrders(`熔断停机：${reason}`, eng.ioStopCtrl.signal, 2_000, { urgentGas: true, cowOrder }).catch(() => undefined);
  eng.onAlert?.('apyx-fault', `【Apyx 脱锚执行熔断停机】${reason}`);
}
