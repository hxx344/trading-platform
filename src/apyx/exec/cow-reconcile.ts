// Apyx CoW 挂单跟踪、预对冲与重组回滚、终局证明与 Binance 对冲协调子模块。
import { randomUUID } from 'node:crypto';
import { cmp, isZero, sub } from '../../decimal.ts';
import { lower, quantity } from '../../mev/codec.ts';
import type { RpcClient } from '../../mev/rpc.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_DECIMALS, ETH_MAINNET_CHAIN_ID } from '../contracts.ts';
import { verifyApyxCowExecution, verifyApyxCowOrder } from '../cow-client.ts';
import type { CowRemoteOrder } from '../cow-client.ts';
import { COW_INVALIDATED_FILLED_AMOUNT, encodeCowFilledAmountCall, unpackCowOrderUid } from '../cow-eip712.ts';
import { restoreCowProof } from '../cow-finality.ts';
import type { CowProofProgress } from '../cow-finality.ts';
import { COW_EXPIRE_CHAIN_GRACE_SEC, cowProofKey, cowRealizedPnlUsd, verifyStoredCowUid } from '../exec-store.ts';
import type { CowBlockProof } from '../exec-store.ts';
import { computeEffectiveHedgeRatio, isPositionApxCleared, isTrackingCowStatus, sanitizeExecError } from '../exec-types.ts';
import type { ApyxBaseAsset, ApyxCowOrderRecord, ApyxExecConfig, ApyxPositionRecord } from '../exec-types.ts';
import type { ApyxSnapshotView } from '../model.ts';
import { matchesFinalizedCowTrade, parseApyxBlockHeader, readFinalizedCowTrade, readOnchainCowFilledAmount, readOnchainCowProvisionalFill, toQuantity } from '../wallet.ts';
import type { ApyxOnchainWalletState, CowFinalizedFill } from '../wallet.ts';
import type { ExecEngineHost } from './context.ts';
import { APY_LOWER, COW_GET_ORDER_CONCURRENCY, FINALIZING_TAIL_POLL_INTERVAL_MS, HASH_HEX_RE, MAX_CONSECUTIVE_COW_ERRORS, MAX_EXPIRED_COW_LOOKUP_RETRIES, NO_COW_FILL, SETTLEMENT_LOWER, curveSpotPriceForAsset, hasReportedCowFill, isActiveProvisionalFill, isFinalizingRolloverTail } from './types.ts';
import type { CowFillResult, CowOrderEvidence, UnverifiedLiveBuyFill } from './types.ts';

export function currentUnverifiedBuyFills(eng: ExecEngineHost, epoch: number = eng.walletEpoch): readonly UnverifiedLiveBuyFill[] {
  if (!eng.unverifiedLiveBuyFills || eng.unverifiedLiveBuyFills.walletEpoch !== epoch) {
    return [];
  }
  return eng.unverifiedLiveBuyFills.fills;
}

export function recordUnverifiedLiveBuyFill(eng: ExecEngineHost, epoch: number, tierIndex: number | null, fillInfo: CowFillResult): void {
  if (fillInfo.buyUsdcRaw <= 0n || epoch !== eng.walletEpoch) return;
  if (!eng.unverifiedLiveBuyFills || eng.unverifiedLiveBuyFills.walletEpoch !== epoch) {
    eng.unverifiedLiveBuyFills = { walletEpoch: epoch, fills: [] };
  }
  eng.unverifiedLiveBuyFills.fills.push({
    tierIndex,
    usdcRaw: fillInfo.buyUsdcRaw,
    blockNumber: fillInfo.blockNumber,
    observedAtPollSeq: eng.walletPollAppliedSeq,
  });
}

export function pruneVerifiedLiveBuyFills(eng: ExecEngineHost,
  epoch: number,
  onchain: ApyxOnchainWalletState | null,
  refreshSucceeded: boolean,
): void {
  if (!eng.unverifiedLiveBuyFills || eng.unverifiedLiveBuyFills.walletEpoch !== epoch) {
    if (eng.unverifiedLiveBuyFills && eng.unverifiedLiveBuyFills.walletEpoch !== epoch) {
      eng.unverifiedLiveBuyFills = null;
    }
    return;
  }
  if (!onchain) return;
  const kept = eng.unverifiedLiveBuyFills.fills.filter(f => {
    if (f.blockNumber === null) {
      return !(refreshSucceeded && eng.walletPollAppliedSeq > f.observedAtPollSeq);
    }
    return refreshSucceeded
      ? onchain.blockNumber < f.blockNumber
      : onchain.blockNumber <= f.blockNumber;
  });
  eng.unverifiedLiveBuyFills = kept.length > 0 ? { walletEpoch: epoch, fills: kept } : null;
}

/** CoW API 连续 5xx/超时仅冻结新买单，绝不阻塞退出卖单与残余平空。 */
export function freezeCowBuyLadder(eng: ExecEngineHost, reason: string): void {
  const t = eng.now();
  const alreadyFrozen = eng.cowApiFrozenUntil > t;
  eng.cowApiFrozenUntil = t + eng.cowApiFreezeMs;
  eng.cowApiFreezeReason = reason;
  eng.blockReason = reason;
  if (!alreadyFrozen) {
    eng.onAlert?.('apyx-fault', `【Apyx CoW 买单暂冻结】${reason}（仅冻结新买单，退出卖单与残余 STRC 平空继续运行）`);
  }
}

async function prefetchRemoteCowOrders(eng: ExecEngineHost,
  orders: readonly ApyxCowOrderRecord[],
  signal: AbortSignal,
  epoch: number,
): Promise<Map<string, { ok: true; remote: CowRemoteOrder | null } | { ok: false; error: unknown }>> {
  const results = new Map<string, { ok: true; remote: CowRemoteOrder | null } | { ok: false; error: unknown }>();
  if (orders.length === 0) return results;
  let cursor = 0;
  const workerCount = Math.min(COW_GET_ORDER_CONCURRENCY, orders.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < orders.length) {
      if (signal.aborted || epoch !== eng.walletEpoch) return;
      const idx = cursor++;
      const order = orders[idx]!;
      try {
        const remote = await eng.cow.getOrder(order.orderUid, signal);
        results.set(order.orderUid, { ok: true, remote });
      } catch (error) {
        results.set(order.orderUid, { ok: false, error });
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/** 持续跟踪所有未终态 CoW 订单，核对实盘订单簿回报和最终链状态（S5：有界并发拉取远端订单，串行落账）。 */
export async function reconcileTrackingCowOrders(eng: ExecEngineHost,
  snap: ApyxSnapshotView,
  signal: AbortSignal,
): Promise<{ hadAnyLiveFill: boolean; filledBuyTiers: Set<number>; erroredBuyTiers: Set<number> }> {
  const owner = eng.tradingAddress();
  const tracking = eng.store.listTrackingCowOrders();
  if (owner) tracking.push(...eng.store.attentionExitOrders(owner));
  const epoch = eng.walletEpoch;
  if (eng.lastFinalizingPollEpoch !== epoch) {
    eng.lastFinalizingPollEpoch = epoch;
    eng.lastFinalizingPollAt.clear();
  }
  const nowMs = eng.now();
  const nowSec = Math.floor(nowMs / 1000);
  // 优先高频跟踪未过期/刚过期在途单，再处理已过宽限、仅待 finalized 确认的常规接力尾巴
  const orderedTracking = [...tracking].sort((a, b) => {
    const aTail = a.mode === 'live' && isFinalizingRolloverTail(a, nowSec) && nowSec >= a.validTo + COW_EXPIRE_CHAIN_GRACE_SEC ? 1 : 0;
    const bTail = b.mode === 'live' && isFinalizingRolloverTail(b, nowSec) && nowSec >= b.validTo + COW_EXPIRE_CHAIN_GRACE_SEC ? 1 : 0;
    return aTail - bTail;
  });
  const trackingUids = new Set(tracking.map(o => o.orderUid));
  for (const uid of eng.lastFinalizingPollAt.keys()) {
    if (!trackingUids.has(uid)) eng.lastFinalizingPollAt.delete(uid);
  }

  // 预筛本拍需查单的实盘订单并以有界并发 4 预取，缩短多单轮询尾延迟
  const liveToFetch: ApyxCowOrderRecord[] = [];
  const throttledUids = new Set<string>();
  for (const order of orderedTracking) {
    if (order.mode !== 'live') continue;
    const isThrottledFinalizingTail = order.status === 'attention' || (isFinalizingRolloverTail(order, nowSec)
      && nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC);
    if (isThrottledFinalizingTail) {
      const lastPoll = eng.lastFinalizingPollAt.get(order.orderUid);
      if (lastPoll !== undefined && nowMs >= lastPoll && nowMs - lastPoll < FINALIZING_TAIL_POLL_INTERVAL_MS) {
        throttledUids.add(order.orderUid);
        continue;
      }
      eng.lastFinalizingPollAt.set(order.orderUid, nowMs);
    }
    if (order.status !== 'attention') liveToFetch.push(order);
  }
  const prefetched = liveToFetch.length > 1
    ? await prefetchRemoteCowOrders(eng, liveToFetch, signal, epoch)
    : null;
  if (signal.aborted || epoch !== eng.walletEpoch) {
    return { hadAnyLiveFill: false, filledBuyTiers: new Set(), erroredBuyTiers: new Set() };
  }

  let hadAnyLiveFill = false;
  const filledBuyTiers = new Set<number>();
  const erroredBuyTiers = new Set<number>();

  for (const order of orderedTracking) {
    if (signal.aborted) break;

    if (order.mode === 'observe') {
      const obsFilled = await reconcileObserveCowOrder(eng, order, snap, nowMs, nowSec, signal);
      if (obsFilled > 0n && order.side === 'buy_apx' && order.tierIndex !== null) {
        filledBuyTiers.add(order.tierIndex);
      }
      continue;
    }

    if (throttledUids.has(order.orderUid)) continue;

    // 实盘 CoW 订单查单
    const lookupFailKey = `${epoch}:${order.orderUid}`;
    const recordFill = (fillInfo: CowFillResult) => {
      if (!fillInfo.isLiveFill) return;
      hadAnyLiveFill = true;
      if (fillInfo.buyUsdcRaw > 0n) {
        if (order.tierIndex !== null) filledBuyTiers.add(order.tierIndex);
        eng.recordUnverifiedLiveBuyFill(epoch, order.tierIndex, fillInfo);
      }
    };
    try {
      if (order.status === 'attention') {
        recordFill(await eng.reconcileCowWithoutDetails(order, signal, '重新核对原卖单的最终收付'));
        continue;
      }
      const cached = prefetched?.get(order.orderUid);
      let remote: CowRemoteOrder | null;
      if (cached) {
        if (!cached.ok) throw cached.error;
        remote = cached.remote;
      } else {
        remote = await eng.cow.getOrder(order.orderUid, signal);
      }
      if (signal.aborted || epoch !== eng.walletEpoch) {
        return { hadAnyLiveFill, filledBuyTiers, erroredBuyTiers };
      }
      eng.expiredCowLookupFailures.delete(lookupFailKey);
      eng.consecutiveCowErrors = 0;
      if (eng.cowApiFrozenUntil > 0) {
        eng.cowApiFrozenUntil = 0;
        eng.cowApiFreezeReason = null;
      }
      if (remote) {
        recordFill(await eng.applyRemoteCowOrderState(order, remote, signal));
      } else {
        // 404 查无：若曾做过 2 确认预对冲且预确认块已被重组否定，立即自动减险平清并停机（红线 #2 d）
        await eng.checkProvisionalOrderReorg(order, 'CoW API 查无先前预确认成交订单', signal);
        // 仅在已过 validTo + 60s 宽限且链上 GPv2Settlement.filledAmount === 0 或 INVALIDATED 才判过期
        if (nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
          if (order.status === 'open' && order.cancelRequestedAt === null) {
            eng.store.markCowNaturalExpired(order.orderUid);
          }
          recordFill(await eng.reconcileCowWithoutDetails(order, signal));
        } else if (order.status === 'canceling' && order.cancelRequestedAt === null) {
          if (order.walletMode !== 'vault' || !eng.hasPendingVaultCancelFor(order)) {
            // 先前撤单请求未成功送达，继续尝试发送撤单
            await eng.cancelOrderBatch([order], order.error ?? '重试撤销 CoW 挂单', signal);
          }
        } else if (order.status === 'canceling' && order.cancelRequestedAt !== null && nowMs - order.cancelRequestedAt >= eng.cancelGraceMs) {
          // 未查到且已过撤单宽限，但尚未过 validTo，保持 unknown 等待到期后链上确认
          eng.notePendingCowOrder(order, 'CoW API 查无此单，等待过期后链上复核');
        }
      }
    } catch (error) {
      if (signal.aborted || epoch !== eng.walletEpoch) break;
      const reason = sanitizeExecError(error);
      eng.consecutiveCowErrors++;
      if (order.side === 'buy_apx' && order.tierIndex !== null) erroredBuyTiers.add(order.tierIndex);
      // 单次查单 503/429 抖动不将已确认 open 订单降级为 unknown（防破坏槽位核算、误撤无辜档位或丢失 natural_expired）
      noteTransientOpenCowError(eng, order, reason);
      eng.log(`查询 CoW 订单 ${order.orderUid.slice(0, 12)} 失败：${reason}`);
      if (eng.consecutiveCowErrors >= MAX_CONSECUTIVE_COW_ERRORS && eng.status === 'running' && eng.mode === 'live') {
        eng.freezeCowBuyLadder(`CoW OrderBook API 连续异常 ${eng.consecutiveCowErrors} 次：${reason}`);
      }
      // P1 #3：过期后单次 CoW API 查询失败绝不直接落入无明细异常熔断；
      // 对已落盘预对冲数量的订单可直接凭主网 finalized Trade 证据完成晋升；其余订单保留待核对态按有界次数重试，仅耗尽后才转链上无明细核查。
      if (nowSec >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) {
        const hasPersistedProvisional = isActiveProvisionalFill(order)
          && order.provisionalSellRaw != null
          && order.provisionalBuyRaw != null;
        if (hasPersistedProvisional || isExitForAttention(eng, order)) {
          const promo = await eng.reconcileCowWithoutDetails(
            order,
            signal,
            `CoW API 查询失败（改用已落盘预对冲数量核验主网终局）：${reason}`,
          );
          recordFill(promo);
          const afterPromo = eng.store.getCowOrder(order.orderUid);
          if (!afterPromo || !isTrackingCowStatus(afterPromo.status)) {
            eng.expiredCowLookupFailures.delete(lookupFailKey);
          }
        } else {
          const failCount = (eng.expiredCowLookupFailures.get(lookupFailKey) ?? 0) + 1;
          eng.expiredCowLookupFailures.set(lookupFailKey, failCount);
          if (failCount < MAX_EXPIRED_COW_LOOKUP_RETRIES) {
            noteTransientOpenCowError(eng,
              order,
              `CoW API 查单失败（${failCount}/${MAX_EXPIRED_COW_LOOKUP_RETRIES}），暂保留待核对并在下一拍重试：${reason}`,
            );
          } else {
            if (order.status === 'open' && order.cancelRequestedAt === null) {
              eng.store.markCowNaturalExpired(order.orderUid);
            }
            recordFill(await eng.reconcileCowWithoutDetails(
              order,
              signal,
              `${reason}（过期后连续 ${failCount} 次查单失败，转链上终局核对）`,
            ));
            const afterFallback = eng.store.getCowOrder(order.orderUid);
            if (!afterFallback || !isTrackingCowStatus(afterFallback.status)) {
              eng.expiredCowLookupFailures.delete(lookupFailKey);
            }
          }
        }
      }
    }
  }
  return { hadAnyLiveFill, filledBuyTiers, erroredBuyTiers };
}

async function reconcileObserveCowOrder(eng: ExecEngineHost,
  order: ApyxCowOrderRecord,
  snap: ApyxSnapshotView,
  nowMs: number,
  nowSec: number,
  signal: AbortSignal,
): Promise<bigint> {
  if (order.status === 'canceling') {
    eng.store.updateCowOrder({ ...order, status: 'canceled', updatedAt: nowMs });
    return 0n;
  }
  if (nowSec >= order.validTo) {
    eng.store.updateCowOrder({ ...order, status: 'expired', updatedAt: nowMs });
    return 0n;
  }
  const orderAsset: ApyxBaseAsset = order.baseAsset ?? (order.buyToken === APY_LOWER || order.sellToken === APY_LOWER ? 'apyUSD' : 'apxUSD');
  const curveSell = curveSpotPriceForAsset(snap, orderAsset, 'sell');
  const curveBuy = curveSpotPriceForAsset(snap, orderAsset, 'buy');
  if ((order.side === 'buy_apx' && curveSell !== null && curveSell <= order.limitPriceUsd)
      || (order.side === 'sell_apx' && curveBuy !== null && curveBuy >= order.limitPriceUsd)) {
    const res = await accountCowFill(eng, order, order.sellAmountRaw, order.buyAmountRaw, signal);
    return res.buyUsdcRaw;
  }
  return 0n;
}

export function effectiveHedgeRatioForSnapshot(eng: ExecEngineHost, snap: ApyxSnapshotView, cfg: ApyxExecConfig, liveEstimatedCr: number | null): number {
  return computeEffectiveHedgeRatio({
    baseHedgeRatio: cfg.hedgeRatio,
    cappedCrAtCap: snap.protocol.cappedCrAtCap,
    cappedCr: snap.protocol.cappedCr,
    liveEstimatedCr,
  });
}

/** 返回成交摘要：isLiveFill 驱动外层统一强刷钱包，buyUsdcRaw 驱动买单成交后 L054 余额证明与超额回撤。 */
async function accountCowFill(eng: ExecEngineHost, order: ApyxCowOrderRecord, sold: string, bought: string, signal: AbortSignal, finalized?: CowBlockProof & { number?: number }): Promise<CowFillResult> {
  const params = { orderUid: order.orderUid, executedSellRaw: sold, executedBuyRaw: bought, updatedAt: eng.now(), finalized };
  const snap = eng.getMonitorSnapshot();
  const cfg = eng.configState.config;
  const bookNow = eng.hedger.lastBook();
  const strcMid = bookNow ? (Number(bookNow.bid) + Number(bookNow.ask)) / 2 : snap.strc.markPrice;
  const anchorNow = eng.computeAnchorForSnapshot(snap, strcMid, cfg.minCappedCr, eng.now(), bookNow !== null);
  const effectiveRatio = eng.effectiveHedgeRatioForSnapshot(snap, cfg, anchorNow.liveEstimatedCr);
  let claim;
  try {
    // P1-D15（L089/L212）：卖单认领写入 apxSoldRaw/exitUsdcRaw 必须走 positionId 互斥，防止与 unwindPosition(forceCloseShortOnly) 并发覆写清空
    claim = order.side === 'buy_apx'
      ? eng.store.claimBuyFillAndOpenPosition({ ...params, positionId: randomUUID(), hedgeRatio: effectiveRatio })
      : (order.positionId
        ? await eng.enqueuePositionWork(order.positionId, async () => eng.store.claimSellFillAndRecordExit(params))
        : eng.store.claimSellFillAndRecordExit(params));
  } catch (error) {
    await eng.markCowAttention(order, `认领 CoW 成交失败：${sanitizeExecError(error)}（卖出 ${sold}，买入 ${bought}）`);
    return NO_COW_FILL;
  }
  if (!claim) return NO_COW_FILL;
  if (order.side === 'buy_apx') {
    await hedgeOpenedPosition(eng, claim.order, claim.position, claim.deltaApxRaw, claim.deltaUsdcRaw, signal);
  } else {
    await eng.unwindAfterSellFill(claim.position, signal);
  }
  const buyUsdcRaw = order.side === 'buy_apx' ? claim.deltaUsdcRaw : 0n;
  return {
    isLiveFill: order.mode === 'live',
    buyUsdcRaw,
    blockNumber: finalized?.number ?? null,
  };
}

/** 红线 #2 (d)：当 >2 块重组否定先前 2 确认预对冲成交时，先单事务原子落盘状态，再异步 reduceOnly 平清预对冲空单并停机告警。 */
export async function handleProvisionalReorgNegation(eng: ExecEngineHost,
  order: ApyxCowOrderRecord,
  detail: string,
  signal: AbortSignal,
): Promise<void> {
  const reverted = eng.store.markProvisionalReorgReverted(order.orderUid, detail, eng.now());
  if (!reverted) return;
  await eng.finishProvisionalReorgNegation(reverted.order, reverted.position, reverted.fullReason, signal);
}

/** R3 P1：执行预对冲重组否定后的异步闭环（买单 reduceOnly 平清孤儿空单、确认 attention 标记、熔断停机与告警）。 */
export async function finishProvisionalReorgNegation(eng: ExecEngineHost,
  order: ApyxCowOrderRecord,
  position: ApyxPositionRecord | null,
  fullReason: string,
  signal: AbortSignal,
): Promise<void> {
  eng.log(fullReason);
  eng.onAlert?.('apyx-fault', `【Apyx 深重组否定预对冲】${fullReason}`);
  if (order.side === 'buy_apx' && position) {
    const posId = position.id;
    await eng.enqueuePositionWork(posId, async () => {
      const latest = eng.store.getPosition(posId);
      if (!latest || latest.status === 'closed') return;
      const netShort = sub(latest.hedgedStrcQty, latest.unwoundStrcQty);
      if (cmp(netShort, '0') > 0) {
        await eng.hedger.unwindShort(latest.id, eng.configState.config, signal, {
          manualClose: true,
          reorgUnwind: true,
        });
      }
      const afterUnwind = eng.store.getPosition(posId);
      if (afterUnwind && afterUnwind.status !== 'closed' && afterUnwind.status !== 'attention') {
        eng.store.updatePosition({
          ...afterUnwind,
          status: 'attention',
          attentionReason: fullReason,
          updatedAt: eng.now(),
        });
      }
    });
  } else if (order.side === 'sell_apx' && position) {
    // P0-2（红线 #2 d）：退出卖单 2 确认预平空遭深重组否定时，链上仍持有 apxUSD 而 STRC 空单可能已平清（裸多风险），必须转 attention 阻断静默复启
    const posId = position.id;
    const sellReorgReason = fullReason.includes('退出卖单预平空遭重组否定')
      ? fullReason
      : `${fullReason}；退出卖单预平空遭重组否定，链上仍持有 apxUSD 而 STRC 空单已平清（裸多风险），请立即人工核对并重补对冲或卖出`;
    await eng.enqueuePositionWork(posId, async () => {
      const latest = eng.store.getPosition(posId);
      if (!latest || latest.status === 'closed') return;
      if (latest.status !== 'attention' || latest.attentionReason !== sellReorgReason) {
        eng.store.updatePosition({
          ...latest,
          status: 'attention',
          attentionReason: sellReorgReason,
          updatedAt: eng.now(),
        });
      }
    });
  }
  await eng.triggerHalt(fullReason);
}

export async function checkProvisionalOrderReorg(eng: ExecEngineHost,
  order: ApyxCowOrderRecord,
  contextReason: string,
  signal: AbortSignal,
): Promise<'canonical' | 're_included_pending' | 'negated' | 'unknown'> {
  if (order.provisionalState !== 'provisional_hedging' && order.provisionalState !== 'provisional_hedged') return 'canonical';
  if (order.provisionalBlockNumber == null || !order.provisionalBlockHash || !eng.wallet) return 'unknown';
  const expectedHash = lower(order.provisionalBlockHash);
  if (!HASH_HEX_RE.test(expectedHash)) return 'unknown';
  const rpc = eng.rpcForWallet(eng.wallet, signal);

  // P2 #2：在成对链上读取间锁定同一规范 latest blockHash（requireCanonical=true）并核验高度与哈希连续性，
  // 绝不因两次未锁块 RPC 读到滞后节点或裂脑分叉而误平空单与熔断。
  let pinnedLatest: { number: number; hash: string };
  let observedProvHash: string;
  let latestFilled: bigint;
  try {
    const [chainReply, latestReply, provBlockReply] = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_getBlockByNumber', params: ['latest', false] },
      { method: 'eth_getBlockByNumber', params: [toQuantity(order.provisionalBlockNumber), false] },
    ]);
    if (!chainReply?.ok || quantity(chainReply.result) !== ETH_MAINNET_CHAIN_ID) return 'unknown';
    if (!latestReply?.ok || latestReply.result == null || !provBlockReply?.ok || provBlockReply.result == null) return 'unknown';
    const latest = parseApyxBlockHeader(latestReply.result);
    const provBlock = parseApyxBlockHeader(provBlockReply.result);
    if (latest.number < order.provisionalBlockNumber || provBlock.number !== order.provisionalBlockNumber) return 'unknown';
    if (provBlock.hash === expectedHash) return 'canonical';
    if (latest.number === order.provisionalBlockNumber && provBlock.hash !== latest.hash) return 'unknown';
    pinnedLatest = { number: latest.number, hash: latest.hash };
    observedProvHash = provBlock.hash;

    const fillCall = { to: SETTLEMENT_LOWER, data: encodeCowFilledAmountCall(order.orderUid) };
    const [chain2, latestCheckReply, provCheckReply, fillReply] = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_getBlockByNumber', params: [toQuantity(pinnedLatest.number), false] },
      { method: 'eth_getBlockByNumber', params: [toQuantity(order.provisionalBlockNumber), false] },
      { method: 'eth_call', params: [fillCall, { blockHash: pinnedLatest.hash, requireCanonical: true }] },
    ]);
    if (!chain2?.ok || quantity(chain2.result) !== ETH_MAINNET_CHAIN_ID) return 'unknown';
    if (!latestCheckReply?.ok || latestCheckReply.result == null || !provCheckReply?.ok || provCheckReply.result == null) return 'unknown';
    const latestCheck = parseApyxBlockHeader(latestCheckReply.result);
    const provCheck = parseApyxBlockHeader(provCheckReply.result);
    if (latestCheck.number !== pinnedLatest.number || latestCheck.hash !== pinnedLatest.hash) return 'unknown';
    if (provCheck.number !== order.provisionalBlockNumber || provCheck.hash !== observedProvHash || provCheck.hash === expectedHash) {
      return 'unknown';
    }
    if (!fillReply?.ok || typeof fillReply.result !== 'string' || !HASH_HEX_RE.test(fillReply.result)) return 'unknown';
    latestFilled = BigInt(fillReply.result);
  } catch {
    return 'unknown';
  }

  // P1-3：原预确认区块哈希被替换时，按已锁定规范 blockHash 核查 GPv2Settlement.filledAmount(orderUid)，区分「兄弟块重入规范链」与「真正否定成交」
  const expectedSell = order.provisionalSellRaw != null ? BigInt(order.provisionalSellRaw) : BigInt(order.sellAmountRaw);
  const expectedBuy = order.provisionalBuyRaw != null ? BigInt(order.provisionalBuyRaw) : BigInt(order.buyAmountRaw);
  if (expectedSell > 0n && latestFilled === expectedSell) {
    let refreshed = null;
    try {
      refreshed = await readOnchainCowProvisionalFill(rpc, order, expectedSell, expectedBuy, eng.provisionalConfirmations);
    } catch {
      refreshed = null;
    }
    if (refreshed) {
      eng.store.updateProvisionalOrderBlock(order.orderUid, refreshed.blockNumber, refreshed.blockHash, eng.now());
      eng.log(
        `CoW 单 ${order.orderUid.slice(0, 12)} 原块 #${order.provisionalBlockNumber} 遭兄弟块重组但交易已重入规范块 #${refreshed.blockNumber}（${refreshed.confirmations} 确认），已刷新预确认块并保留对冲`,
      );
      return 'canonical';
    }
    return 're_included_pending';
  }
  if (latestFilled === 0n || latestFilled === COW_INVALIDATED_FILLED_AMOUNT) {
    await eng.handleProvisionalReorgNegation(
      order,
      `${contextReason}，原预确认区块 #${order.provisionalBlockNumber}（${order.provisionalBlockHash.slice(0, 10)}…）已在规范块 #${pinnedLatest.number}（${pinnedLatest.hash.slice(0, 10)}…）下被替换为 ${observedProvHash.slice(0, 10)}… 且锁块 filledAmount=${latestFilled === 0n ? '0' : 'INVALIDATED'}`,
      signal,
    );
    return 'negated';
  }
  return 'unknown';
}

/** 红线 #2 (a)(b)：在 finalized 尚未追上时，经 >=2 确认规范 Trade 日志 + filledAmount 核验后先落盘再执行快轨预对冲，绝不释放买单槽位。 */
async function maybeExecuteProvisionalPreHedge(eng: ExecEngineHost,
  local: ApyxCowOrderRecord,
  sold: bigint,
  bought: bigint,
  signal: AbortSignal,
): Promise<CowFillResult> {
  if (local.mode !== 'live' || local.provisionalState !== null || !eng.wallet) return NO_COW_FILL;
  const orphan = local.side === 'buy_apx' ? local.tierIndex === null : local.positionId === null;
  if (orphan || eng.store.wasArchivedCowOrder(local.orderUid)) return NO_COW_FILL;
  if (eng.tradingAddress() !== local.owner.toLowerCase() || eng.walletMode() !== local.walletMode) return NO_COW_FILL;
  if (!isTrackingCowStatus(local.status)) return NO_COW_FILL;

  const epoch = eng.walletEpoch;
  let prov;
  try {
    const rpc = eng.rpcForWallet(eng.wallet, signal);
    prov = await readOnchainCowProvisionalFill(rpc, local, sold, bought, eng.provisionalConfirmations);
  } catch {
    return NO_COW_FILL;
  }
  if (!prov || epoch !== eng.walletEpoch || signal.aborted) return NO_COW_FILL;

  const cfg = eng.configState.config;
  if (local.side === 'buy_apx') {
    const snap = eng.getMonitorSnapshot();
    const bookNow = eng.hedger.lastBook();
    const strcMid = bookNow ? (Number(bookNow.bid) + Number(bookNow.ask)) / 2 : snap.strc.markPrice;
    const anchorNow = eng.computeAnchorForSnapshot(snap, strcMid, cfg.minCappedCr, eng.now(), bookNow !== null);
    const effectiveRatio = eng.effectiveHedgeRatioForSnapshot(snap, cfg, anchorNow.liveEstimatedCr);
    // 红线 #2 (a)：发 Binance 空单前原子落盘 provisional_hedging（L212），买单仍保持 tracking 不释放预算槽位（红线 #2 b）
    const claim = eng.store.claimProvisionalBuyFill({
      orderUid: local.orderUid,
      positionId: randomUUID(),
      hedgeRatio: effectiveRatio,
      executedSellRaw: prov.sold,
      executedBuyRaw: prov.bought,
      blockNumber: prov.blockNumber,
      blockHash: prov.blockHash,
      updatedAt: eng.now(),
    });
    if (!claim) return NO_COW_FILL;
    // P0-3：买单预对冲状态推进纳入 positionId 串行互斥
    await eng.enqueuePositionWork(claim.position.id, async () => {
      const latestPos = eng.store.getPosition(claim.position.id);
      if (!latestPos || latestPos.status !== 'provisional_hedging') return;
      const res = await eng.hedger.hedgePosition(latestPos.id, cfg, signal, { provisional: true });
      if (res.ok) {
        eng.store.markProvisionalHedged(local.orderUid, latestPos.id, eng.now());
        eng.onAlert?.(
          'apyx-progress',
          `【Apyx 2 确认快轨预对冲完成】CoW 买单 ${local.orderUid.slice(0, 12)} 已在区块 #${prov.blockNumber}（${prov.confirmations} 确认）预做空 STRCUSDT ${res.filledQty}（均价 $${res.avgPrice ?? '-'}），槽位将待 finalized 终局后再释放`,
        );
      }
    });
    // P1-8：买单 2-conf 预对冲落盘后返回实盘成交摘要，驱动统一 needsPostFillRefresh 与 unverifiedLiveBuyFills 扣减
    return { isLiveFill: true, buyUsdcRaw: BigInt(prov.sold), blockNumber: prov.blockNumber };
  }

  const targetPosId = local.positionId!;
  // P0-3 + P2-5：卖单 2-conf 预平空纳入 positionId 串行互斥，并在检测到 ADL 漂移时立即告警熔断
  const sellOutcome = await eng.enqueuePositionWork(targetPosId, async (): Promise<{ claimed: boolean; adlHaltReason: string | null }> => {
    // 人工平空/异常仓仍可在 finalized 时认领真实卖出，等待期间不触发新的预平空。
    if (eng.store.getPosition(targetPosId)?.status === 'attention') return { claimed: false, adlHaltReason: null };
    const claim = eng.store.claimProvisionalSellFill({
      orderUid: local.orderUid,
      executedSellRaw: prov.sold,
      executedBuyRaw: prov.bought,
      blockNumber: prov.blockNumber,
      blockHash: prov.blockHash,
      updatedAt: eng.now(),
    });
    if (!claim) return { claimed: false, adlHaltReason: null };
    const netShort = sub(claim.position.hedgedStrcQty, claim.position.unwoundStrcQty);
    if (cmp(netShort, '0') > 0) {
      const res = await eng.hedger.unwindShort(claim.position.id, cfg, signal, {
        provisionalSoldApxRaw: sold,
        preferMaker: true,
      });
      if (res.ok) {
        eng.store.markProvisionalHedged(local.orderUid, null, eng.now());
        eng.onAlert?.(
          'apyx-progress',
          `【Apyx 2 确认快轨预平空完成】CoW 卖单 ${local.orderUid.slice(0, 12)} 已在区块 #${prov.blockNumber}（${prov.confirmations} 确认）预平空 STRCUSDT ${res.filledQty}，等待 finalized 终局结清`,
        );
      }
      if (res.adlDetected) {
        const reason = `卖单 2 确认快轨预平空过程中检测到 Binance ADL 漂移（缺口 ${res.adlDeficit ?? '0'} STRC），已平清远端可平空仓，须人工核对`;
        const after = eng.store.getPosition(claim.position.id);
        if (after && after.status !== 'closed' && after.status !== 'attention') {
          eng.store.updatePosition({ ...after, status: 'attention', attentionReason: reason, updatedAt: eng.now() });
        }
        eng.onAlert?.('apyx-fault', `【Apyx 预平空 ADL 漂移熔断】持仓 ${claim.position.id.slice(0, 8)} ${reason}`);
        return { claimed: true, adlHaltReason: reason };
      }
    } else {
      eng.store.markProvisionalHedged(local.orderUid, null, eng.now());
    }
    return { claimed: true, adlHaltReason: null };
  });
  if (sellOutcome.adlHaltReason) {
    await eng.triggerHalt(sellOutcome.adlHaltReason);
  }
  if (!sellOutcome.claimed) return NO_COW_FILL;
  return { isLiveFill: true, buyUsdcRaw: 0n, blockNumber: prov.blockNumber };
}

export async function markCowAttention(eng: ExecEngineHost, order: ApyxCowOrderRecord, detail: string, fill?: { sold: bigint; bought: bigint }): Promise<void> {
  const reason = `CoW 单 ${order.orderUid.slice(0, 12)} 待人工核对：${detail}。请核对钱包收付与 STRC 对冲`;
  if (eng.store.recordCowFillAttention({
    orderUid: order.orderUid, previousStatus: order.status, fill, reason, positionId: randomUUID(),
    hedgeRatio: eng.configState.config.hedgeRatio, now: eng.now(),
  })) await eng.triggerHalt(reason);
}

async function withCowProof<T>(eng: ExecEngineHost, uid: string, stage: 'expiry' | 'trade', read: (progress: CowProofProgress) => Promise<T>): Promise<T> {
  const epoch = eng.walletEpoch;
  const key = cowProofKey(uid, stage);
  const before = eng.store.getMeta(key);
  const progress = restoreCowProof(before);
  try {
    return await read(progress);
  } finally {
    const next = progress.work ? JSON.stringify(progress.work) : null;
    if (!eng.closed && epoch === eng.walletEpoch && next !== before) {
      eng.store.tx(() => {
        if (eng.store.getMeta(key) === before) eng.store.setMeta(key, next);
      });
    }
  }
}

export function readCowFillAt(eng: ExecEngineHost, rpc: RpcClient, uid: string): Promise<CowFinalizedFill> {
  return withCowProof(eng, uid, 'expiry', progress => readOnchainCowFilledAmount(rpc, uid, progress));
}

export async function tryReadCowFill(eng: ExecEngineHost, order: ApyxCowOrderRecord, signal: AbortSignal): Promise<CowOrderEvidence | null> {
  const epoch = eng.walletEpoch;
  try {
    const uid = unpackCowOrderUid(order.orderUid);
    if (uid.owner !== order.owner.toLowerCase() || uid.validTo !== order.validTo) throw new Error('本地交易主体或有效期与 UID 不一致');
  } catch (error) {
    await eng.markCowAttention(order, sanitizeExecError(error));
    return null;
  }
  try {
    if (!eng.wallet) throw new Error('未配置主网 RPC');
    const fill = await eng.readCowFillAt(eng.rpcForWallet(eng.wallet, signal), order.orderUid);
    return epoch === eng.walletEpoch && !signal.aborted ? { ...fill, walletEpoch: epoch } : null;
  } catch (error) {
    if (!signal.aborted && epoch === eng.walletEpoch) eng.notePendingCowOrder(order, `等待主网 finalized 规范区块核验：${sanitizeExecError(error)}`);
    return null;
  }
}

export async function verifyCowAmounts(eng: ExecEngineHost, order: ApyxCowOrderRecord, fill: CowOrderEvidence, sold: bigint, bought: bigint, signal: AbortSignal): Promise<boolean> {
  if (fill.walletEpoch !== eng.walletEpoch || signal.aborted) return false;
  const finalExpiry = fill.coversExpiry && eng.now() >= (order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) * 1000;
  let reason: string;
  if (fill.amount !== sold) {
    reason = `CoW 报全额成交，主网 finalized 的 filledAmount=${fill.amount} 与签名卖量 ${sold} 不一致`;
  } else {
    try {
      if (!eng.wallet) throw new Error('未配置主网 RPC');
      const rpc = eng.rpcForWallet(eng.wallet, signal);
      const matches = await withCowProof(eng, order.orderUid, 'trade', progress => matchesFinalizedCowTrade(rpc, fill, order, sold, bought, progress));
      if (fill.walletEpoch !== eng.walletEpoch || signal.aborted) return false;
      if (matches) return true;
    } catch (error) {
      if (!signal.aborted && fill.walletEpoch === eng.walletEpoch) eng.notePendingCowOrder(order, `等待主网最终 Trade 日志核验：${sanitizeExecError(error)}`);
      return false;
    }
    reason = `主网 finalized 的 filledAmount=${fill.amount}，同一 UID 的最终 GPv2 Trade 与订单簿收付不一致`;
  }
  if (finalExpiry || (fill.amount > 0n && fill.amount !== sold)) {
    await eng.markCowAttention(order, reason);
  } else {
    eng.notePendingCowOrder(order, `${reason}，等待最终链覆盖有效期及结算宽限`);
  }
  return false;
}

/** 返回成交摘要：isLiveFill 驱动外层统一强刷钱包，buyUsdcRaw/blockNumber 驱动买单成交后 L054 余额证明。 */
export async function applyRemoteCowOrderState(eng: ExecEngineHost,
  observed: ApyxCowOrderRecord,
  remote: CowRemoteOrder,
  signal: AbortSignal,
  chainFill?: CowOrderEvidence,
): Promise<CowFillResult> {
  if (signal.aborted || (chainFill && chainFill.walletEpoch !== eng.walletEpoch)) return NO_COW_FILL;
  const local = eng.store.getCowOrder(observed.orderUid);
  if (!local) return NO_COW_FILL;
  const nowMs = eng.now();
  const nowSec = Math.floor(nowMs / 1000);
  const afterGrace = nowSec >= local.validTo + COW_EXPIRE_CHAIN_GRACE_SEC;
  const tracking = isTrackingCowStatus(local.status);
  if (local.status === 'attention') return isExitForAttention(eng, local)
    ? await eng.reconcileCowWithoutDetails(local, signal, '重新核对原卖单的最终收付', chainFill) : NO_COW_FILL;
  if (!tracking && !hasReportedCowFill(remote)) return NO_COW_FILL;
  const sold = BigInt(remote.executedSellAmount);
  const bought = BigInt(remote.executedBuyAmount);
  // 重启时订单簿可能仍返回重组前的盈余。已经认领的最终 Trade 不能被迟到的回报覆盖。
  if (local.status === 'filled' && BigInt(local.accountedApxRaw) === BigInt(local.side === 'buy_apx' ? local.executedBuyRaw : local.executedSellRaw)
      && ((sold === BigInt(local.executedSellRaw) && bought === BigInt(local.executedBuyRaw)) || eng.store.hasFinalizedCowFill(local.orderUid))) return NO_COW_FILL;
  try {
    verifyApyxCowOrder(remote, local.owner, local.walletMode === 'vault' ? 'eip1271' : 'eip712', local);
    verifyApyxCowExecution(remote);
  } catch (error) {
    const reason = sanitizeExecError(error);
    if (chainFill || afterGrace || !tracking) {
      return await eng.reconcileCowWithoutDetails(local, signal, reason, chainFill);
    } else {
      eng.notePendingCowOrder(local, reason);
    }
    return NO_COW_FILL;
  }

  if (remote.status === 'fulfilled') {
    const fill = chainFill ?? await eng.tryReadCowFill(local, signal);
    // 红线 #2：当主网 finalized 尚未覆盖该成交时，先走 >=2 确认快轨预对冲（绝不释放槽位）；若先前已预对冲则持续检测深重组。
    if (!fill || (fill.amount === 0n && !fill.coversExpiry)) {
      let provFill: CowFillResult = NO_COW_FILL;
      if (local.provisionalState === null) {
        provFill = await maybeExecuteProvisionalPreHedge(eng, local, sold, bought, signal);
      } else {
        await eng.checkProvisionalOrderReorg(local, '等待 finalized 期间检测预确认区块规范性', signal);
      }
      if (!fill) return provFill;
      if (!provFill.isLiveFill) {
        eng.notePendingCowOrder(local, `CoW 报全额成交，主网 finalized 的 filledAmount=${fill.amount}，等待最终链覆盖有效期及结算宽限`);
      }
      return provFill;
    }
    // R3 P1：finalized 已覆盖有效期且宽限已过但链上仍为 0 成交，且曾做过预对冲 -> 单事务原子归档并转 reorg_reverted / 标仓 / 写停机，再异步平空与停机
    if (fill.amount === 0n && fill.coversExpiry && afterGrace
        && (local.provisionalState === 'provisional_hedging' || local.provisionalState === 'provisional_hedged')) {
      const archived = eng.store.archiveFinalizedProvisionalNegation(
        local,
        'expired',
        fill,
        '主网 finalized 已覆盖订单有效期与结算宽限且 filledAmount=0，确认先前 2 确认预对冲成交未进入最终链',
        eng.now(),
      );
      if (archived) {
        await eng.finishProvisionalReorgNegation(archived.order, archived.position, archived.fullReason, signal);
      }
      return NO_COW_FILL;
    }
    if (fill.amount > 0n && fill.amount !== COW_INVALIDATED_FILLED_AMOUNT
        && (isActiveProvisionalFill(local) || isExitForAttention(eng, local))) {
      return await eng.reconcileCowWithoutDetails(local, signal, '核对原单的最终收付', fill);
    }
    if (!await eng.verifyCowAmounts(local, fill, sold, bought, signal) || fill.walletEpoch !== eng.walletEpoch || signal.aborted) return NO_COW_FILL;
    // RPC 在途时，另一条恢复路径可能已经记账、撤单或改变钱包。
    const current = eng.store.getCowOrder(local.orderUid);
    if (!current || current.status === 'attention') return NO_COW_FILL;
    if (current.status === 'filled' && sold === BigInt(current.executedSellRaw) && bought === BigInt(current.executedBuyRaw)) return NO_COW_FILL;
    const orphan = current.side === 'buy_apx' ? current.tierIndex === null : current.positionId === null;
    if (!isTrackingCowStatus(current.status) || orphan || eng.store.wasArchivedCowOrder(current.orderUid)
        || eng.tradingAddress() !== current.owner.toLowerCase() || eng.walletMode() !== current.walletMode) {
      await eng.markCowAttention(current, `最终链确认卖出 ${sold}、买入 ${bought}，需核对历史归档、订单归属和既有对冲`, { sold, bought });
      return NO_COW_FILL;
    }
    // 红线 #2 (c)：若该 orderUid 已完成 2 确认预对冲，finalized 到达按 UID 精确去重终结，绝不双倍对冲或双倍平空！
    if (current.provisionalState === 'provisional_hedging' || current.provisionalState === 'provisional_hedged') {
      return await promoteFinalizedProvisionalOrder(eng, current, remote.executedSellAmount, remote.executedBuyAmount, fill, signal);
    }
    return await accountCowFill(eng, current, remote.executedSellAmount, remote.executedBuyAmount, signal, fill);
  }
  if (chainFill) {
    return await eng.reconcileCowWithoutDetails(local, signal, `订单簿报告 ${remote.status} 未成交`, chainFill);
  }

  // 非 fulfilled 状态下若先前曾做过 2 确认预对冲，立即检测是否发生深重组
  if (isActiveProvisionalFill(local)) {
    const reorgOutcome = await eng.checkProvisionalOrderReorg(local, `订单簿回报状态变为 ${remote.status}`, signal);
    if (reorgOutcome === 'negated') {
      // #68 P1：handleProvisionalReorgNegation 已标 reorg_reverted 并经 triggerHalt -> cancelAllActiveBuyOrders 撤销活买单，绝不用旧 local 快照覆写回 open
      return NO_COW_FILL;
    }
  }

  if (remote.status === 'expired' || nowSec >= local.validTo) {
    // 仅对正常 open 且未发起过撤单的买单落盘 natural_expired 接力标记，严防 prepared/unknown/canceling 被漂白
    if (local.side === 'buy_apx' && local.status === 'open' && local.cancelRequestedAt === null) {
      eng.store.markCowNaturalExpired(local.orderUid);
    }
    if (afterGrace) {
      return await eng.reconcileCowWithoutDetails(local, signal);
    } else {
      eng.notePendingCowOrder(local, '订单到期，等待结算宽限和主网最终区块核验');
    }
    return NO_COW_FILL;
  }

  if (remote.status === 'cancelled') {
    const canceling = { ...local, status: 'canceling' as const, updatedAt: nowMs,
      cancelRequestedAt: local.cancelRequestedAt,
      error: '等待主网最终确认作废或到期零成交' };
    eng.store.updateCowOrder(canceling);
    return await eng.reconcileCowWithoutDetails(canceling, signal, '订单簿报告 cancelled');
  }

  if (remote.status === 'open') {
    const orphan = local.side === 'buy_apx' ? local.tierIndex === null : local.positionId === null;
    if (local.status === 'canceling' || local.cancelRequestedAt !== null || orphan || (local.provisionalState === 'reorg_reverted' && nowSec < local.validTo)) {
      if (local.walletMode === 'vault') {
        // Vault 模式下若链上作废/递增代次/emergencyPause 已发出（cancelRequestedAt !== null）或在途，绝不因 CoW API 索引延迟重复打链上交易
        if (local.cancelRequestedAt === null && !eng.hasPendingVaultCancelFor(local)) {
          await eng.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 Vault 链上撤单', signal);
        }
      } else {
        // EOA 模式下先前撤单失败或未生效，远端仍处于 open 时立即持续重发链下撤单
        await eng.cancelOrderBatch([local], local.error ?? '远端仍挂单，自动重发 CoW 撤单', signal);
      }
    } else if (local.provisionalState === null && (local.status !== 'open' || local.error !== null)) {
      eng.store.updateCowOrder({ ...local, status: 'open', updatedAt: nowMs, error: null });
    }
  }
  return NO_COW_FILL;
}

function noteTransientOpenCowError(eng: ExecEngineHost, order: ApyxCowOrderRecord, reason: string): void {
  const current = eng.store.getCowOrder(order.orderUid);
  if (!current) return;
  if (current.status === 'open') {
    eng.store.updateCowOrder({ ...current, updatedAt: eng.now(), error: reason });
    return;
  }
  eng.notePendingCowOrder(order, reason);
}

export function notePendingCowOrder(eng: ExecEngineHost, order: ApyxCowOrderRecord, reason: string): void {
  const current = eng.store.getCowOrder(order.orderUid);
  if (!current) return;
  if (!isTrackingCowStatus(current.status)) {
    // 冷启动发现旧终态有新的成交回报，缺最终证据时留给下一轮账户历史核对。
    if (current.status === order.status && current.status !== 'attention'
        && !eng.store.deferArchivedCowOrder(current, eng.now(), reason)) throw new Error(reason);
    return;
  }
  eng.store.updateCowOrder({ ...current, status: current.status === 'canceling' ? 'canceling' : 'unknown',
    updatedAt: eng.now(), error: reason });
}

async function promoteFinalizedProvisionalOrder(eng: ExecEngineHost,
  current: ApyxCowOrderRecord,
  executedSellRaw: string,
  executedBuyRaw: string,
  fill: CowOrderEvidence,
  signal: AbortSignal,
): Promise<CowFillResult> {
  try {
    const claimParams = { orderUid: current.orderUid, executedSellRaw, executedBuyRaw, updatedAt: eng.now(), finalized: fill };
    if (current.side === 'buy_apx') {
      if (!current.positionId) throw new Error('预对冲买单缺少关联持仓');
      const finalizedBuy = await eng.enqueuePositionWork(current.positionId, async () =>
        fill.walletEpoch === eng.walletEpoch && !signal.aborted ? eng.store.finalizeProvisionalBuyFill(claimParams) : null);
      if (!finalizedBuy) return NO_COW_FILL;
      if (finalizedBuy.haltReason) {
        await eng.triggerHalt(finalizedBuy.haltReason, {
          ...finalizedBuy.order, binanceAccountKey: finalizedBuy.order.binanceAccountKey ?? finalizedBuy.position.binanceAccountKey,
        });
      } else if (finalizedBuy.position.status === 'hedging') {
        await hedgeOpenedPosition(eng, finalizedBuy.order, finalizedBuy.position, finalizedBuy.deltaApxRaw, finalizedBuy.deltaUsdcRaw, signal);
      }
      return { isLiveFill: current.mode === 'live', buyUsdcRaw: finalizedBuy.deltaUsdcRaw, blockNumber: fill.number };
    }
    const finalizedSell = current.positionId
      ? await eng.enqueuePositionWork(current.positionId, async () =>
        fill.walletEpoch === eng.walletEpoch && !signal.aborted ? eng.store.finalizeProvisionalSellFill(claimParams) : null)
      : eng.store.finalizeProvisionalSellFill(claimParams);
    if (!finalizedSell) return NO_COW_FILL;
    await eng.unwindAfterSellFill(finalizedSell.position, signal);
    return { isLiveFill: current.mode === 'live', buyUsdcRaw: 0n, blockNumber: fill.number };
  } catch (error) {
    await eng.markCowAttention(current, `预对冲订单终局核对失败：${sanitizeExecError(error)}`);
    return NO_COW_FILL;
  }
}

function isExitForAttention(eng: ExecEngineHost, order: ApyxCowOrderRecord): boolean {
  return order.side === 'sell_apx' && order.positionId !== null && order.provisionalState === null
    && eng.tradingAddress() === order.owner.toLowerCase() && eng.walletMode() === order.walletMode
    && eng.store.getPosition(order.positionId)?.status === 'attention';
}

export async function reconcileCowWithoutDetails(eng: ExecEngineHost,
  order: ApyxCowOrderRecord, signal: AbortSignal, reason = '订单簿未提供可核实的成交明细', chainFill?: CowOrderEvidence,
): Promise<CowFillResult> {
  const fill = chainFill ?? await eng.tryReadCowFill(order, signal);
  if (!fill || fill.walletEpoch !== eng.walletEpoch || signal.aborted) return NO_COW_FILL;
  const current = eng.store.getCowOrder(order.orderUid);
  if (!current || (current.status !== order.status && !isTrackingCowStatus(current.status))) return NO_COW_FILL;
  const afterGrace = Math.floor(eng.now() / 1000) >= order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC;
  const detail = `${reason}，主网 finalized 的 filledAmount=${fill.amount}`;
  const invalidated = fill.amount === COW_INVALIDATED_FILLED_AMOUNT;
  // 同一 FOK 可在重组后以不同盈余结算。最终收付由规范 Trade 决定，预确认数量仅用于核对原仓与已有对冲。
  const provisional = isActiveProvisionalFill(current) && current.provisionalSellRaw != null && current.provisionalBuyRaw != null;
  const zeroOrInvalidated = invalidated || fill.amount === 0n;
  const exitFromAttention = current.side === 'sell_apx' && current.positionId !== null && current.provisionalState === null
    && eng.store.getPosition(current.positionId)?.status === 'attention';
  if (current.status === 'attention' || (zeroOrInvalidated && exitFromAttention)) {
    if (!isExitForAttention(eng, current) || fill.orderUid !== current.orderUid) return NO_COW_FILL;
    if (zeroOrInvalidated) {
      await eng.enqueuePositionWork(current.positionId!, async () => {
        const id = eng.store.archiveUnfilledExitForAttention(current.orderUid, fill, eng.now());
        if (id) eng.tryFinalizePosition(id, true);
      });
      return NO_COW_FILL;
    }
  }
  if (!invalidated && fill.amount > 0n && (provisional || isExitForAttention(eng, current))) {
    let trade;
    try {
      if (!provisional) verifyStoredCowUid(current);
      if (!eng.wallet) throw new Error('未配置主网 RPC');
      const rpc = eng.rpcForWallet(eng.wallet, signal);
      trade = await withCowProof(eng, current.orderUid, 'trade', progress => readFinalizedCowTrade(rpc, fill, current, progress));
    } catch (error) {
      if (fill.walletEpoch === eng.walletEpoch && !signal.aborted) eng.notePendingCowOrder(current, `等待主网最终 Trade 日志核验：${sanitizeExecError(error)}`);
      return NO_COW_FILL;
    }
    if (fill.walletEpoch !== eng.walletEpoch || signal.aborted) return NO_COW_FILL;
    const { sold, bought } = trade;
    if (sold !== fill.amount || sold !== BigInt(current.sellAmountRaw) || bought <= 0n || bought < BigInt(current.buyAmountRaw)) {
      await eng.markCowAttention(current, `最终 Trade 卖出 ${sold}、买入 ${bought}，与 filledAmount=${fill.amount} 或签名 FOK 条款不一致`);
      return NO_COW_FILL;
    }
    const latest = eng.store.getCowOrder(current.orderUid);
    if (!latest) return NO_COW_FILL;
    if (latest.status === 'filled' && sold === BigInt(latest.executedSellRaw) && bought === BigInt(latest.executedBuyRaw)) {
      return NO_COW_FILL;
    }
    if (isExitForAttention(eng, latest)) {
      const pos = await eng.enqueuePositionWork(latest.positionId!, async () => {
        const claimed = eng.store.claimExitForAttention({
          orderUid: latest.orderUid,
          executedSellRaw: sold.toString(),
          executedBuyRaw: bought.toString(),
          updatedAt: eng.now(),
          finalized: fill,
        });
        if (claimed) eng.tryFinalizePosition(claimed.id, true);
        return claimed;
      });
      if (pos) {
        return { isLiveFill: true, buyUsdcRaw: 0n, blockNumber: fill.number };
      }
      await eng.markCowAttention(latest, '最终 Trade 与原仓累计或账户不一致，保留原账');
      return NO_COW_FILL;
    }
    const orphan = latest.side === 'buy_apx' ? latest.tierIndex === null : latest.positionId === null;
    if (!isTrackingCowStatus(latest.status) || orphan || eng.store.wasArchivedCowOrder(latest.orderUid)
        || eng.tradingAddress() !== latest.owner.toLowerCase() || eng.walletMode() !== latest.walletMode) {
      await eng.markCowAttention(latest, `最终链确认卖出 ${sold}、买入 ${bought}，需核对历史归档、订单归属和既有对冲`, { sold, bought });
      return NO_COW_FILL;
    }
    return await promoteFinalizedProvisionalOrder(eng, latest, sold.toString(), bought.toString(), fill, signal);
  }
  if (!invalidated && !(fill.coversExpiry && afterGrace)) {
    eng.notePendingCowOrder(current, `${detail}，等待完整成交明细或最终链覆盖有效期及结算宽限`);
  } else if ((invalidated && current.walletMode !== 'vault') || (!invalidated && fill.amount > 0n) || current.status === 'filled') {
    // Vault 的 invalidateOrders 只会把零写成 max；EOA 自行调用 GPv2 则可能覆盖先前成交。
    await eng.markCowAttention(current, `${detail}，实际收付待核`);
  } else {
    const hadActiveProvisional = current.provisionalState === 'provisional_hedging' || current.provisionalState === 'provisional_hedged';
    const finalStatus = invalidated ? 'canceled' : 'expired';
    if (hadActiveProvisional) {
      // R3 P1：单事务原子归档 + reorg_reverted + 仓位异常 + 持久 halt_reason，消除归档与重组否定间的崩溃半状态
      const archived = eng.store.archiveFinalizedProvisionalNegation(
        current,
        finalStatus,
        fill,
        `${detail}，最终链确认该预对冲订单已${invalidated ? '链上作废' : '过期零成交'}`,
        eng.now(),
      );
      if (archived) {
        await eng.finishProvisionalReorgNegation(archived.order, archived.position, archived.fullReason, signal);
      }
    } else {
      eng.store.confirmCowArchive(current, finalStatus, fill, eng.now());
    }
  }
  return NO_COW_FILL;
}

async function hedgeOpenedPosition(eng: ExecEngineHost,
  order: ApyxCowOrderRecord,
  pos: ApyxPositionRecord,
  deltaApxRaw: bigint,
  deltaUsdcRaw: bigint,
  signal: AbortSignal,
): Promise<void> {
  await eng.enqueuePositionWork(pos.id, async () => {
    const latest = eng.store.getPosition(pos.id);
    if (!latest || latest.status !== 'hedging') return;
    const cfg = eng.configState.config;
    const apxNum = scaleBigInt(deltaApxRaw, APYX_DECIMALS.apxUsd, 6);
    const usdcNum = scaleBigInt(deltaUsdcRaw, APYX_DECIMALS.usdc, 6);
    const avgPrice = latest.entryAvgPriceUsd;

    const hedgeRes = await eng.hedger.hedgePosition(latest.id, cfg, signal);
    const updated = eng.store.getPosition(latest.id);
    if (hedgeRes.ok && updated?.status === 'hedging') {
      eng.store.updatePosition({ ...updated, status: 'hedged', updatedAt: eng.now() });
      eng.onAlert?.(
        'apyx-progress',
        `【Apyx 接针成交并完成对冲】${order.mode === 'live' ? '实盘' : '观察'}买入 ${apxNum.toFixed(2)} apxUSD（均价 $${avgPrice.toFixed(4)}，花 $${usdcNum.toFixed(2)} USDC），同步做空 STRCUSDT ${hedgeRes.filledQty}（均价 $${hedgeRes.avgPrice ?? '-'}）`,
      );
    }
  });
}

export async function unwindAfterSellFill(eng: ExecEngineHost,
  pos: ApyxPositionRecord,
  signal: AbortSignal,
): Promise<void> {
  const adlHaltReason = await eng.enqueuePositionWork(pos.id, async (): Promise<string | null> => {
    const latest = eng.store.getPosition(pos.id);
    if (latest?.status === 'attention' && eng.store.hasManualShortClose(latest)) eng.tryFinalizePosition(pos.id, true);
    if (!latest || latest.status === 'closed' || latest.status === 'attention') return null;
    let adlDetected = false;
    let adlDeficit = '0';
    if (cmp(latest.hedgedStrcQty, latest.unwoundStrcQty) > 0) {
      const unwind = await eng.hedger.unwindShort(latest.id, eng.configState.config, signal, { preferMaker: true });
      if (!unwind.ok) return null;
      if (unwind.adlDetected) {
        adlDetected = true;
        adlDeficit = unwind.adlDeficit ?? '0';
      }
    }
    eng.tryFinalizePosition(latest.id, false);
    // P3-1：若卖出后平空检测到 ADL 漂移截断且账本仍剩残余空单未能结仓，立即转 attention 并停机告警（不依赖下一拍 running/paused 轮询）
    if (adlDetected) {
      const after = eng.store.getPosition(latest.id);
      if (after && after.status !== 'closed' && after.status !== 'attention') {
        const netShort = sub(after.hedgedStrcQty, after.unwoundStrcQty);
        const minStep = eng.hedger.lastRules()?.minQty ?? '0.01';
        if (!isZero(netShort) && cmp(netShort, minStep) >= 0) {
          const reason = `平空过程中检测到 Binance ADL 漂移（缺口 ${adlDeficit} STRC），已平清远端可平空仓但账本仍剩 ${netShort} STRC，须人工核对`;
          eng.store.updatePosition({ ...after, status: 'attention', attentionReason: reason, updatedAt: eng.now() });
          eng.onAlert?.('apyx-fault', `【Apyx ADL 漂移待核对】持仓 ${after.id.slice(0, 8)} ${reason}`);
          return reason;
        }
      }
    }
    return null;
  });
  if (adlHaltReason) {
    await eng.triggerHalt(adlHaltReason);
  }
}

export function tryFinalizePosition(eng: ExecEngineHost, positionId: string, forceClose: boolean): void {
  const pos = eng.store.getPosition(positionId);
  if (!pos || pos.status === 'closed' || (pos.status === 'attention' && (!forceClose || !eng.store.hasManualShortClose(pos)))) return;
  if (eng.store.listUnsettledHedges().some(h => h.positionId === positionId)) return;
  if (eng.store.hasUnsettledExitOrder(pos)) return;
  // P0-3：无论是否 forceClose，只要该仓仍存在未终局 provisional_hedging/provisional_hedged 买单或卖单，禁止提前标为 closed
  if (eng.store.hasActiveProvisionalOrderForPosition(positionId)) return;
  const netShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
  const minStep = eng.hedger.lastRules()?.minQty ?? '0.01';
  const apxCleared = forceClose || isPositionApxCleared(pos);
  if (!apxCleared || cmp(netShort, minStep) >= 0) return;
  if (pos.mode === 'live' && !isZero(netShort)) {
    if (pos.status !== 'attention') {
      const reason = `Binance 原仓位仍有 ${netShort} STRC 的账本差额，低于可下单量，须人工核对后归档`;
      eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: eng.now() });
      eng.onAlert?.('apyx-fault', reason);
    }
    return;
  }
  if (eng.store.positionFillState(pos) !== 'verified' || (pos.mode === 'live' && pos.status === 'attention' && (eng.store.hasRevertedFillForPosition(pos.id) || eng.hedger.positionExecutionIssue(pos)
      || (eng.tradingAddress() !== null && (eng.tradingAddress() !== pos.tradingAddress?.toLowerCase() || eng.walletMode() !== pos.walletMode))))) return;
  const realizedPnl = cowRealizedPnlUsd(pos);
  if (realizedPnl === null || (pos.mode === 'live' && !eng.store.hasConfirmedSellTotal(pos))) {
    const reason = '累计已卖数量、实收 USDC 或成本与原仓位的已认领卖单不一致，须人工核对';
    eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: reason, updatedAt: eng.now() });
    eng.scheduleHalt(reason);
    return;
  }

  const at = eng.now();
  if (pos.status === 'attention' && !eng.store.canArchiveManualShortClose(pos)) {
    if (pos.realizedPnlUsd !== realizedPnl || pos.closedAt === null) eng.store.updatePosition({
      ...pos, realizedPnlUsd: realizedPnl, closedAt: pos.closedAt ?? at, updatedAt: at,
    });
    return;
  }
  eng.store.updatePosition({
    ...pos,
    status: 'closed',
    attentionReason: null,
    realizedPnlUsd: realizedPnl,
    closedAt: pos.closedAt ?? at,
    updatedAt: at,
  });
  eng.onAlert?.(
    'apyx-progress',
    `【Apyx 回归平仓完成】持仓 ${pos.id.slice(0, 8)}（${pos.mode === 'live' ? '实盘' : '观察'}）已结清，实现净盈亏 ${realizedPnl >= 0 ? '+' : ''}$${realizedPnl.toFixed(2)}`,
  );
}
