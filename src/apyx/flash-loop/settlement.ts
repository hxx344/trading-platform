// Apyx 闪电循环贷链上守恒核对、确认回执入账、卖押平空追踪与启动恢复子模块。
import { randomUUID } from 'node:crypto';
import { add, cmp, isZero, sub } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import type { RpcClient } from '../../mev/rpc.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_DECIMALS, APYX_HEDGE_SYMBOL } from '../contracts.ts';
import { hedgeAccountKey } from '../exec-types.ts';
import { decodeLoopSettlement, matchesLoopReceipt } from '../flash-loop-receipt.ts';
import type { FlashLoopReceipt as RpcTxReceipt, LoopSettlement } from '../flash-loop-receipt.ts';
import type { FlashLoopPositionInsert, FlashLoopPositionRecord, FlashLoopTxFinalityState, FlashLoopTxRecord } from '../flash-loop-store.ts';
import { findFlashLoopMarketById, getFlashLoopMarket, sanitizeFlashLoopError } from '../flash-loop-types.ts';
import { flashLoopOperatorAddress, flashLoopVaultAddress } from '../flash-loop-wallet.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { collateralSaleIssue, completeSettlement, cumulativeUnwindForCollateral, manualShortCloseReason, needsLoopSettlement, partialSaleRemainder, pendingLoopEvidence, rawAmount, repaymentAllocations, saleReceiptContext, saleUnwindTarget, unverifiedTip, verifiedReceiptContext } from './receipt-events.ts';
import type { SaleAllocation } from './receipt-events.ts';
import { COLLATERAL_RECONCILE_DUST_RAW, UNSETTLED_HEDGE_RECHECK_MS } from './types.ts';
import type { DeLoopTxContext, OpenTxContext, OperatorRepayTxContext, ReorgPositionSnapshot } from './types.ts';

// ---- Boot Recovery & Onchain Sync ----

export async function recoverOnBoot(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  if (eng.rotatingOperator) return;
  if (eng.bootRecoveryPromise) return eng.bootRecoveryPromise;
  const p = runBootRecovery(eng, signal).finally(() => {
    if (eng.bootRecoveryPromise === p) eng.bootRecoveryPromise = null;
  });
  eng.bootRecoveryPromise = p;
  return p;
}

export async function resumePositionUnwind(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord, signal: AbortSignal): Promise<void> {
  if (eng.store.getMeta(`late_open_sale:${pos.id}`) !== null || eng.store.getMeta(`manual_sale_unwind:${saleUnwindTarget(pos)}`)) return;
  const posCol = BigInt(pos.collateralApyRaw);
  const closedCol = BigInt(pos.closedCollateralApyRaw);
  const remCol = posCol > closedCol ? posCol - closedCol : 0n;
  if (eng.store.getMeta(`manual_short_close:${pos.id}`) !== null && (remCol > 0n || BigInt(pos.borrowSharesRaw) > 0n)) {
    eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: manualShortCloseReason(pos), updatedAt: eng.now() });
    return;
  }
  const target = cumulativeUnwindForCollateral(pos, closedCol);
  let unwindOk = true;
  if (cmp(target, pos.unwoundHedgeQty) > 0) {
    const issue = eng.hedger.accountIssue(pos);
    if (issue) {
      eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: issue, updatedAt: eng.now() });
      eng.scheduleHalt(`恢复平空账户校验失败：${issue}`, 'security');
      unwindOk = false;
    } else {
      const unwindRes = await eng.hedger.unwindTo(pos.id, target, eng.configState.config, signal);
      unwindOk = unwindRes.ok;
    }
  }
  if (unwindOk && !signal.aborted) {
    eng.finishSaleUnwind(pos);
  }
}

export function provedSale(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord, hash = pos.closeTxHash, closed = pos.closedCollateralApyRaw, marketIdOverride?: string) {
  if (!eng.wallet || !hash || pos.status === 'closed' || eng.hedger.pendingOpenEvidence(pos)
    || eng.store.getMeta(`reorg_ledger_hold:${pos.id}`) || eng.store.getMeta(`collateral_sale_hold:${pos.id}`)) return null;
  const tx = eng.store.getTxByHash(hash);
  if (tx?.kind !== 'deloop' || tx.mode !== 'live' || tx.status !== 'confirmed'
    || (tx.finalityState !== 'tip_confirmed' && tx.finalityState !== 'finalized') || unverifiedTip(tx)
    || eng.tipOrphanedTxIds.has(tx.id) || eng.tipProbeFailedTxIds.has(tx.id)) return null;
  const ctx = JSON.parse(tx.contextJson!) as Partial<DeLoopTxContext> & {
    withdrawnCollateralRaw?: string; collateralSpentRaw?: string; swapProceedsRaw?: string; repaidAssetsRaw?: string; allocations?: SaleAllocation[]; saleAllocationBlock?: string;
  };
  const vault = eng.vaultAddress(), market = marketIdOverride ? lower(marketIdOverride) : eng.activeMarketMeta('live').marketIdLower;
  if (!vault || tx.walletAddress?.toLowerCase() !== vault || !eng.positionBelongsToMarket(pos, vault, market)
    || typeof ctx.marketId !== 'string' || ctx.marketId.toLowerCase() !== market || !rawAmount(ctx.withdrawnCollateralRaw)
    || ctx.collateralSpentRaw !== ctx.withdrawnCollateralRaw || BigInt(ctx.withdrawnCollateralRaw) <= 0n
    || !rawAmount(closed) || !rawAmount(pos.collateralApyRaw) || BigInt(closed) > BigInt(pos.collateralApyRaw)) return null;
  const key = JSON.stringify([tx.txHash.toLowerCase(), closed, pos.collateralApyRaw]);
  let allocation: SaleAllocation | undefined;
  if (ctx.saleAllocationBlock === tx.blockHash && Array.isArray(ctx.allocations)) {
    allocation = ctx.allocations.find(a => a?.positionId === pos.id);
  } else {
    // 旧库 tip 保留逐仓前置快照。按原顺序、原抵押分母和末仓余数重放同一笔回执的分摊。
    const saved = eng.store.getMeta(`deloop_applied:${tx.id}`);
    let snapshots: ReorgPositionSnapshot[] | null = null;
    try { if (saved) snapshots = JSON.parse(saved); } catch { return null; }
    if (Array.isArray(snapshots) && snapshots.length) {
      const remaining: bigint[] = [];
      const ids = new Set<string>();
      for (const s of snapshots) {
        const owner = s && typeof s.positionId === 'string' && eng.store.getPosition(s.positionId);
        if (!owner || !eng.positionBelongsToMarket(owner, vault, market) || !rawAmount(owner.collateralApyRaw)
          || ids.has(owner.id) || !rawAmount(s.prevClosedCollateralApyRaw) || BigInt(s.prevClosedCollateralApyRaw) > BigInt(owner.collateralApyRaw)) return null;
        ids.add(owner.id);
        remaining.push(BigInt(owner.collateralApyRaw) - BigInt(s.prevClosedCollateralApyRaw));
      }
      const denominator = remaining.reduce((sum, amount) => sum + amount, 0n), withdrawn = BigInt(ctx.withdrawnCollateralRaw);
      if (withdrawn > denominator) return null;
      let allocated = 0n;
      for (const [i, s] of snapshots.entries()) {
        const part = i === snapshots.length - 1 ? withdrawn - allocated : withdrawn * remaining[i]! / denominator;
        allocated += part;
        if (s.positionId === pos.id) allocation = { positionId: pos.id, previousHash: s.prevCloseTxHash, previousClosed: s.prevClosedCollateralApyRaw,
          withdrawn: part.toString(), proceeds: s.appliedSwapUsdcRaw!, repaid: s.appliedRepaidUsdcRaw! };
      }
    } else if ((tx.positionId === pos.id && !ctx.closeAll || Array.isArray(ctx.targetPositionIds)
      && ctx.targetPositionIds.length === 1 && ctx.targetPositionIds[0] === pos.id) && ctx.withdrawnCollateralRaw === closed) {
      allocation = { positionId: pos.id, previousHash: null, previousClosed: '0', withdrawn: closed, proceeds: ctx.swapProceedsRaw!, repaid: ctx.repaidAssetsRaw! };
    } else if (!saved && !ctx.saleAllocationBlock && Array.isArray(ctx.targetPositionIds) && ctx.targetPositionIds.includes(pos.id)
      && eng.store.getMeta(`late_open_sale:${pos.id}`) === key) {
      // 旧版已逐仓保存的目标仍能证明应平比例，缺失的分仓现金流不能据此补算。
      return { key, allocation: null };
    }
  }
  if (!allocation || !rawAmount(allocation.previousClosed) || !rawAmount(allocation.withdrawn)
    || BigInt(allocation.withdrawn) > BigInt(ctx.withdrawnCollateralRaw)
    || BigInt(allocation.previousClosed) + BigInt(allocation.withdrawn) !== BigInt(closed)
    || BigInt(allocation.previousClosed) > 0n && typeof allocation.previousHash !== 'string') return null;
  return { key, allocation };
}

export function rememberSaleUnwinds(eng: FlashLoopEngineHost): void {
  const pendingOpens = new Set(eng.store.listUnsettledHedges().filter(h => h.mode === 'live' && h.role === 'hedge').map(h => h.positionId));
  for (const pos of eng.store.listActivePositions('live')) {
    const key = `late_open_sale:${pos.id}`;
    if (!pos.closeTxHash || eng.store.getMeta(key) !== null || !rawAmount(pos.closedCollateralApyRaw) || !rawAmount(pos.collateralApyRaw)) continue;
    const remaining = sub(cumulativeUnwindForCollateral(pos, BigInt(pos.closedCollateralApyRaw)), pos.unwoundHedgeQty);
    if (!pendingOpens.has(pos.id) && (cmp(remaining, '0') <= 0 || partialSaleRemainder(pos, remaining, eng.hedger.lastRules()))) continue;
    const sale = eng.provedSale(pos);
    if (sale) {
      if (!eng.store.getMeta(`manual_sale_unwind:${saleUnwindTarget(pos)}`)) eng.store.setMeta(key, sale.key);
    }
    else if (pos.status === 'unwinding' && eng.wallet && eng.positionBelongsToMarket(pos, eng.vaultAddress()!, eng.activeMarketMeta('live').marketIdLower)) {
      const tx = eng.store.getTxByHash(pos.closeTxHash);
      if (tx?.kind === 'deloop' && tx.status === 'confirmed' && tx.finalityState === 'finalized' && !unverifiedTip(tx)) {
        eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: '规范售出回执缺少本仓可核对的抵押分摊，请人工核对', updatedAt: eng.now() });
      }
    }
  }
}

export async function retrySaleUnwinds(eng: FlashLoopEngineHost, signal: AbortSignal, positionIds?: string[], urgent = true): Promise<void> {
  for (const id of positionIds ?? eng.store.listActivePositions('live').map(p => p.id)) {
    if (signal.aborted || eng.closed) return;
    const pos = eng.store.getPosition(id);
    if (!pos || pos.status === 'closed') continue;
    const key = `late_open_sale:${pos.id}`, saved = eng.store.getMeta(key);
    const targetKey = saleUnwindTarget(pos), manualKey = `manual_sale_unwind:${targetKey}`, attemptsKey = `sale_unwind_attempts:${targetKey}`;
    if (eng.store.getMeta(manualKey)) {
      if (saved) eng.store.setMeta(key, null);
      continue;
    }
    if (!saved) {
      if (positionIds && pos.status === 'unwinding') eng.finishSaleUnwind(pos);
      continue;
    }
    if (eng.provedSale(pos)?.key !== saved || eng.store.listUnsettledHedges().some(h => h.positionId === pos.id)) continue;
    const verified = () => {
      const fresh = eng.store.getPosition(pos.id);
      return !!fresh && !eng.store.getMeta(manualKey) && eng.store.getMeta(key) === saved && eng.provedSale(fresh)?.key === saved;
    };
    const target = cumulativeUnwindForCollateral(pos, BigInt(pos.closedCollateralApyRaw));
    const keepForManual = (reason: string) => eng.store.tx(() => {
      if (!verified()) return;
      const fresh = eng.store.getPosition(id)!;
      const prior = pos.status === 'attention' ? pos.attentionReason : null;
      eng.store.setMeta(manualKey, JSON.stringify({ txHash: fresh.closeTxHash, target, unwound: fresh.unwoundHedgeQty, reason, at: eng.now() }));
      eng.store.setMeta(key, null);
      eng.store.updatePosition({ ...fresh, status: 'attention', attentionReason: prior && !prior.includes(reason) ? `${prior}；${reason}` : prior ?? reason, updatedAt: eng.now() });
    });
    if (cmp(target, pos.unwoundHedgeQty) > 0) {
      const bindingIssue = eng.hedger.accountIssue(pos);
      if (bindingIssue) {
        const reason = `平仓后平空账户校验失败：${bindingIssue}`;
        keepForManual(reason);
        eng.scheduleHalt(reason, 'security');
        continue;
      }
      const outcome = await eng.hedger.unwindTo(pos.id, target, eng.configState.config, signal, undefined, urgent, false, { attemptsKey, verified });
      if (!outcome.ok) {
        if (!signal.aborted && !outcome.retryable && !eng.store.listUnsettledHedges().some(h => h.positionId === pos.id)) {
          keepForManual(outcome.attentionReason ?? '该笔规范撤押的 STRC 平空未完成，须人工核对');
          continue;
        }
        const after = eng.store.getPosition(pos.id);
        if (pos.status === 'attention' && pos.attentionReason && after?.attentionReason === outcome.attentionReason
          && after.attentionReason && !pos.attentionReason.includes(after.attentionReason)) {
          eng.store.updatePosition({ ...after, attentionReason: `${pos.attentionReason}；${after.attentionReason}`, updatedAt: eng.now() });
        }
        continue;
      }
    }
    if (!verified()) continue;
    const fresh = eng.store.getPosition(pos.id)!;
    if (eng.store.listUnsettledHedges().some(h => h.positionId === pos.id)) continue;
    const currentTarget = cumulativeUnwindForCollateral(fresh, BigInt(fresh.closedCollateralApyRaw));
    if (cmp(currentTarget, target) > 0) continue;
    const gap = sub(currentTarget, fresh.unwoundHedgeQty);
    if (cmp(gap, '0') > 0 && !partialSaleRemainder(fresh, gap, eng.hedger.lastRules())) {
      keepForManual(`规范撤押仍应平 ${gap} STRC，受原账户可平量或 Binance 数量规则限制，须人工核对`);
      continue;
    }
    eng.store.setMeta(key, null);
    eng.store.setMeta(attemptsKey, null);
    if (fresh.status === 'unwinding') eng.finishSaleUnwind(fresh);
  }
}

export function finishSaleUnwind(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord): void {
  eng.tryFinalizePosition(pos.id, false);
  const latest = eng.store.getPosition(pos.id);
  if (!latest || latest.status !== 'unwinding') return;
  if (BigInt(latest.closedCollateralApyRaw) !== BigInt(pos.closedCollateralApyRaw)) return;
  if (eng.store.listUnsettledHedges().some(h => h.positionId === pos.id)) return;
  const concurrentDeloop = [
    ...eng.store.listPendingExecTxs(latest.mode),
    ...eng.store.listTipConfirmedTxs(latest.mode).filter(tx => (
      unverifiedTip(tx) || eng.tipProbeFailedTxIds.has(tx.id) || eng.tipOrphanedTxIds.has(tx.id)
    )),
  ].some(tx => tx.kind === 'deloop' && eng.deloopTxTargetsPosition(tx, pos.id));
  if (concurrentDeloop) return;
  if (BigInt(latest.closedCollateralApyRaw) < BigInt(latest.collateralApyRaw)) {
    eng.store.updatePosition({ ...latest, status: 'hedged', updatedAt: eng.now() });
  }
}

async function runBootRecovery(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  const epoch = eng.walletEpoch;
  try {
    if (eng.wallet) {
      await eng.refreshWalletOnchainState(signal, true);
      if (epoch !== eng.walletEpoch) return;
    }
    await eng.reconcilePendingTxs(signal);
    if (epoch !== eng.walletEpoch) return;

    eng.rememberSaleUnwinds();
    const hedgeRecov = await eng.hedger.recoverUnsettledHedges(signal);
    eng.nextHedgeRecheckAt = eng.now() + UNSETTLED_HEDGE_RECHECK_MS;
    if (epoch !== eng.walletEpoch) return;
    if (hedgeRecov.attentionIds.length > 0) {
      eng.log(`冷启动恢复发现 ${hedgeRecov.attentionIds.length} 笔需人工核对的 STRC 对冲仓`);
    }
    await eng.retrySaleUnwinds(signal);

    // 恢复在途对冲/平仓持仓（实盘已确认开仓但崩溃前未完成对冲时立即补对冲；崩溃遗留 unwinding 且无在途 deloop 时补平剩余空单，P0-3 / P1-6 / P2-6）
    const activeLive = eng.store.listActivePositions('live');
    const pendingDeloops = eng.store.listPendingExecTxs('live').filter(tx => tx.kind === 'deloop');
    const unverified = eng.store.listTipConfirmedTxs('live').filter(unverifiedTip);
    for (const pos of activeLive) {
      if (signal.aborted || eng.closed) break;
      if (unverified.some(t => (t.kind === 'open' && t.txHash === pos.openTxHash) || (t.kind === 'deloop' && eng.deloopTxTargetsPosition(t, pos.id)))) continue;
      if (eng.store.getMeta(`late_open_sale:${pos.id}`) !== null) continue;
      if (pos.status === 'hedging') {
        if (eng.configState.config.enableBinanceHedge) {
          const outcome = await eng.hedger.hedgePosition(pos.id, eng.configState.config, signal);
          if (outcome.ok) {
            const fresh = eng.store.getPosition(pos.id);
            if (fresh && fresh.status === 'hedging') {
              eng.store.updatePosition({ ...fresh, status: 'hedged', updatedAt: eng.now() });
            }
          }
        } else {
          // P2-6：崩溃重启前对冲未完成但当前已关闭 enableBinanceHedge，绝不永久搁置在 hedging 状态
          const marketSpec = (pos.marketId ? findFlashLoopMarketById(pos.marketId) : null)
            ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc');
          const needsHedge = marketSpec.requiresStrcHedge && pos.hedgeRatio > 0;
          if (!needsHedge) {
            eng.store.updatePosition({ ...pos, status: 'hedged', updatedAt: eng.now() });
          } else {
            const reason = '冷启动恢复发现持仓在 STRC 对冲完成前已关闭对冲开关（enableBinanceHedge=false），存在未对冲裸露风险，请人工核对';
            eng.store.updatePosition({
              ...pos,
              status: 'attention',
              attentionReason: reason,
              updatedAt: eng.now(),
            });
            eng.scheduleHalt(reason, 'ops');
          }
        }
      } else if (pos.status === 'attention' && pos.attentionReason?.startsWith('已请求仅平空单，')) {
        const reason = manualShortCloseReason(pos);
        if (pos.attentionReason !== reason) eng.store.updatePosition({ ...pos, attentionReason: reason, updatedAt: eng.now() });
      } else if (pos.status === 'unwinding') {
        const hasPendingDeloop = pendingDeloops.some(tx => eng.deloopTxTargetsPosition(tx, pos.id));
        if (!hasPendingDeloop) {
          await eng.resumePositionUnwind(pos, signal);
        }
      }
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
    eng.bootRecovered = false;
    eng.bootRecoveryError = sanitizeFlashLoopError(error);
  }
}

/**
 * P0-2 + P1-4 + P2：链上-本地抵押/债务守恒对账器（自动发现 Morpho 外部强平——含首次或二次级联强平——立即自动平清对应 Binance STRCUSDT 裸空并告警）。
 * 将在途链上减仓（pending deloop）与未终局短重组开仓核算与异常抵押减少精确分离，绝不因存在未终局交易或未结 Binance 对冲单而盲目跳过外部强平检测！
 */
export async function reconcileOnchainPositionConservation(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  if (!eng.wallet || eng.closed || eng.draining || signal.aborted) return;
  const oc = eng.onchainStatus;
  const ps = oc?.positionState ?? null;
  if (!oc || !ps || !oc.codeVerified || oc.error || eng.onchainError) return;
  const vaultAddr = flashLoopVaultAddress(eng.wallet);
  const opAddr = flashLoopOperatorAddress(eng.wallet);

  // 识别两类应暂排除的 open 交易：
  // 1) L054：链上读节点滞后于 open 交易确认块号（tx.blockNumber > oc.blockNumber，覆盖 tip_confirmed 与刚晋升 finalized），绝不能用旧块 B-1 的零抵押误判块 B 新仓被强平；
  // 2) 处于链尖重组孤立或探测失败的 tip_confirmed open 交易，其抵押消失由 runReconcileTipConfirmedFinality 专项处置。
  const tipTxs = eng.store.listTipConfirmedTxs('live', vaultAddr, opAddr);
  const activeMarket = eng.activeMarketMeta('live').marketIdLower;
  // 同一市场只提供聚合抵押量。变更中的撤押回执到齐前，余额下降不能归为外部强平。
  if (tipTxs.some(tx => {
    if (tx.kind !== 'deloop' || !(unverifiedTip(tx) || eng.tipProbeFailedTxIds.has(tx.id) || eng.tipOrphanedTxIds.has(tx.id))) return false;
    const market = eng.recordedTxMarket(tx);
    return !market || market === activeMarket;
  })) return;
  const newerConfirmedOpens = eng.store.listConfirmedOpenTxsAfterBlock('live', vaultAddr, opAddr, oc.blockNumber);
  const excludedTipOpenHashes = new Set<string>();
  const excludedTipOpenPosIds = new Set<string>();
  for (const tx of tipTxs) {
    const staleSnapshotForOpen = tx.blockNumber !== null && oc.blockNumber < tx.blockNumber;
    if (tx.kind === 'open' && (staleSnapshotForOpen || eng.tipOrphanedTxIds.has(tx.id) || eng.tipProbeFailedTxIds.has(tx.id))) {
      excludedTipOpenHashes.add(tx.txHash.toLowerCase());
      if (tx.positionId) excludedTipOpenPosIds.add(tx.positionId);
    }
  }
  for (const tx of newerConfirmedOpens) {
    excludedTipOpenHashes.add(tx.txHash.toLowerCase());
    if (tx.positionId) excludedTipOpenPosIds.add(tx.positionId);
  }

  // P1-4 + P2-3：纳入已确认且非滞后/孤立的 hedging 仓位以及仍有剩余抵押的 attention 活跃仓位，
  // 防止在途对冲阶段被强平漏检或首次部分强平转 attention 后遗漏二次级联强平；
  // 开仓重组孤立的 attention 仓位已由 handleReorgedTx 置齐 closedCollateralApyRaw=collateralApyRaw，不会触发假阳性
  const active = eng.store.listActivePositions('live').filter(
    p => p.vaultAddress
      && eng.positionBelongsToMarket(p, vaultAddr, activeMarket)
      && (p.status === 'hedging' || p.status === 'hedged' || p.status === 'unwinding' || p.status === 'attention')
      && BigInt(p.collateralApyRaw) > BigInt(p.closedCollateralApyRaw)
      && !excludedTipOpenPosIds.has(p.id)
      && (!p.openTxHash || !excludedTipOpenHashes.has(p.openTxHash.toLowerCase())),
  );
  if (active.length === 0) return;

  const remCols = active.map(p => {
    const col = BigInt(p.collateralApyRaw);
    const closed = BigInt(p.closedCollateralApyRaw);
    return col > closed ? col - closed : 0n;
  });
  const localTotalRemCol = remCols.reduce((a, b) => a + b, 0n);
  if (localTotalRemCol <= COLLATERAL_RECONCILE_DUST_RAW) return;

  // 仅扣除「尚未记账但在途、可能已在最新块撤押」的 pending deloop 最大撤押量；
  // pending open / operator_repay / emergency_pause、规范 tip_confirmed 交易及 Binance 未结对冲单均不会减少 Morpho 链上抵押，绝不屏蔽强平检测！
  const pendingExecTxs = eng.store.listPendingExecTxs('live', vaultAddr, opAddr);
  // 同一 nonce 的多笔在途 deloop（截止块过期后的同 nonce 接手）最多只有一笔上链：按 nonce 只取撤押量最大的一笔。
  const perNonceDeloopCol = new Map<number, bigint>();
  let inFlightDeloopCol = 0n;
  for (const ptx of pendingExecTxs) {
    if (ptx.kind !== 'deloop') continue;
    let parsedCol: bigint | null = null;
    let isCloseAll = false;
    if (ptx.contextJson) {
      try {
        const ctx = JSON.parse(ptx.contextJson) as Partial<DeLoopTxContext>;
        if (ctx.closeAll) isCloseAll = true;
        if (typeof ctx.withdrawApyRaw === 'string' && /^\d+$/.test(ctx.withdrawApyRaw)) {
          parsedCol = BigInt(ctx.withdrawApyRaw);
        }
      } catch {
        parsedCol = null;
      }
    }
    if (isCloseAll) {
      inFlightDeloopCol = localTotalRemCol;
      perNonceDeloopCol.clear();
      break;
    }
    let txCol = 0n;
    if (parsedCol !== null && parsedCol > 0n) {
      txCol = parsedCol;
    } else {
      // 缺少精确 withdrawApyRaw 时仅对目标持仓做保守扣减
      for (let i = 0; i < active.length; i++) {
        if (eng.deloopTxTargetsPosition(ptx, active[i]!.id)) {
          txCol += remCols[i]!;
        }
      }
    }
    const prevCol = perNonceDeloopCol.get(ptx.nonce) ?? 0n;
    if (txCol > prevCol) perNonceDeloopCol.set(ptx.nonce, txCol);
  }
  for (const col of perNonceDeloopCol.values()) inFlightDeloopCol += col;
  const expectedMinOnchainCol = localTotalRemCol > inFlightDeloopCol ? localTotalRemCol - inFlightDeloopCol : 0n;
  if (expectedMinOnchainCol <= COLLATERAL_RECONCILE_DUST_RAW) return;
  if (ps.collateral + COLLATERAL_RECONCILE_DUST_RAW >= expectedMinOnchainCol) return;

  // 检测到 Morpho 链上抵押突降/归零（超过任何在途 deloop 可解释范围的外部强平或冷钱包链上抽押）！
  const missingCol = expectedMinOnchainCol - ps.collateral;
  const missingNum = scaleBigInt(missingCol, APYX_DECIMALS.apyUsd, 4);
  const onchainNum = scaleBigInt(ps.collateral, APYX_DECIMALS.apyUsd, 4);
  const localNum = scaleBigInt(expectedMinOnchainCol, APYX_DECIMALS.apyUsd, 4);
  const reason = `检测到 Morpho 链上抵押异常减少 ${missingNum} apyUSD（本地应剩 ${localNum}，链上实剩 ${onchainNum}，疑似 Morpho 外部强平），已触发安全熔断并自动平清对应 STRC 裸空`;

  const plannedUnwinds: Array<{ positionId: string; target: string }> = [];
  const nowMs = eng.now();
  let allocated = 0n;
  const localTotalShares = active.reduce((sum, p) => sum + BigInt(p.borrowSharesRaw), 0n);
  const shouldAlignSharesToOnchain = inFlightDeloopCol === 0n && localTotalShares > ps.borrowShares;
  eng.store.tx(() => {
    const nextClosedList: bigint[] = [];
    const remAfterList: bigint[] = [];
    for (let i = 0; i < active.length; i++) {
      const p = active[i]!;
      const rem = remCols[i]!;
      const isLast = i === active.length - 1;
      const deltaMissing = rem <= 0n
        ? 0n
        : (isLast
          ? (missingCol - allocated > rem ? rem : missingCol - allocated)
          : (missingCol * rem) / localTotalRemCol);
      allocated += deltaMissing;
      const posCol = BigInt(p.collateralApyRaw);
      const prevClosed = BigInt(p.closedCollateralApyRaw);
      const nextClosed = (ps.collateral === 0n && inFlightDeloopCol === 0n)
        ? posCol
        : (prevClosed + deltaMissing > posCol ? posCol : prevClosed + deltaMissing);
      nextClosedList.push(nextClosed);
      remAfterList.push(posCol > nextClosed ? posCol - nextClosed : 0n);
    }
    const totalRemAfter = remAfterList.reduce((a, b) => a + b, 0n);
    let allocatedRemainingShares = 0n;
    const survivingIndices = active
      .map((_, idx) => idx)
      .filter(idx => remAfterList[idx]! > 0n && BigInt(active[idx]!.borrowSharesRaw) > 0n);
    const lastSurvivingIdx = survivingIndices.length > 0 ? survivingIndices[survivingIndices.length - 1]! : -1;

    for (let i = 0; i < active.length; i++) {
      const p = active[i]!;
      const rem = remCols[i]!;
      if (rem <= 0n) continue;
      const nextClosed = nextClosedList[i]!;
      const remAfter = remAfterList[i]!;
      const prevShares = BigInt(p.borrowSharesRaw);

      // P2-3：部分外部强平时同步按链上剩余 borrowShares / 剩余抵押比例校正本地 borrowSharesRaw，防止后续平仓/对账债务份额虚高
      let nextBorrowShares: bigint;
      if (remAfter === 0n || (inFlightDeloopCol === 0n && ps.borrowShares === 0n)) {
        nextBorrowShares = 0n;
      } else if (shouldAlignSharesToOnchain) {
        if (i === lastSurvivingIdx) {
          const remTarget = ps.borrowShares > allocatedRemainingShares ? ps.borrowShares - allocatedRemainingShares : 0n;
          nextBorrowShares = remTarget > prevShares ? prevShares : remTarget;
        } else {
          const prop = totalRemAfter > 0n
            ? (ps.borrowShares * remAfter) / totalRemAfter
            : (localTotalShares > 0n ? (ps.borrowShares * prevShares) / localTotalShares : 0n);
          nextBorrowShares = prop > prevShares ? prevShares : prop;
        }
        allocatedRemainingShares += nextBorrowShares;
      } else {
        nextBorrowShares = rem > 0n ? (prevShares * remAfter) / rem : 0n;
      }

      const target = cumulativeUnwindForCollateral(p, nextClosed);
      eng.store.updatePosition({
        ...p,
        status: 'attention',
        closedCollateralApyRaw: nextClosed.toString(),
        borrowSharesRaw: nextBorrowShares.toString(),
        attentionReason: reason,
        updatedAt: nowMs,
      });
      if (cmp(target, p.unwoundHedgeQty) > 0) {
        plannedUnwinds.push({ positionId: p.id, target });
      }
    }
  });

  await eng.triggerHalt(reason, 'security');

  for (const item of plannedUnwinds) {
    if (signal.aborted) break;
    const pos = eng.store.getPosition(item.positionId);
    if (!pos) continue;
    const issue = eng.hedger.accountIssue(pos);
    if (issue) {
      eng.log(`外部强平自动平空因账户校验失败跳过（持仓 ${pos.id.slice(0, 8)}）：${issue}`);
      continue;
    }
    await eng.hedger.unwindTo(pos.id, item.target, eng.configState.config, signal, undefined, true);
  }
}

export function recordedTxMarket(eng: FlashLoopEngineHost, tx: FlashLoopTxRecord): string | undefined {
  try {
    const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as { marketId?: string } : null;
    const pos = !ctx?.marketId && tx.positionId ? eng.store.getPosition(tx.positionId) : null;
    return (ctx?.marketId ?? pos?.marketId)?.toLowerCase();
  } catch { return undefined; }
}

export function positionBelongsToMarket(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord, vault: string, marketId: string): boolean {
  const origin = !pos.vaultAddress && pos.openTxHash ? eng.store.getTxByHash(pos.openTxHash) : null;
  const address = pos.vaultAddress ?? origin?.walletAddress;
  const market = pos.marketId ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc').marketId;
  return !!address && lower(address) === lower(vault) && lower(market) === lower(marketId);
}

export function archivedRepayPositions(eng: FlashLoopEngineHost, vault: string, marketId: string): { owned: FlashLoopPositionRecord[]; unbound: FlashLoopPositionRecord[] } {
  const owned: FlashLoopPositionRecord[] = [], unbound: FlashLoopPositionRecord[] = [];
  for (const pos of eng.store.listArchivedLiveDebt()) {
    const market = pos.marketId ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc').marketId;
    if (lower(market) !== lower(marketId)) continue;
    const origin = !pos.vaultAddress && pos.openTxHash ? eng.store.getTxByHash(pos.openTxHash) : null;
    const address = pos.vaultAddress ?? origin?.walletAddress;
    if (!address) unbound.push(pos);
    else if (lower(address) === lower(vault)) owned.push(pos);
  }
  return { owned, unbound };
}

export function repaymentAllocationIssue(eng: FlashLoopEngineHost,
  ctx: Partial<OperatorRepayTxContext> | null, snapshots: ReorgPositionSnapshot[] | null,
  archived: { owned: FlashLoopPositionRecord[]; unbound: FlashLoopPositionRecord[] }, paid: bigint, burned: bigint,
): string | null {
  const legacy = snapshots?.filter(s => s.prevStatus === 'closed' && BigInt(s.prevBorrowSharesRaw) > 0n) ?? [];
  const total = snapshots?.reduce((sum, s) => sum + BigInt(s.prevBorrowSharesRaw), 0n) ?? 0n;
  if (total === 0n && (paid > 0n || burned > 0n)) return '本次规范还款有到账金额或已烧份额，找不到对应仓位的借款份额；保留原账与回执，请人工核对';
  if (burned > total) return '本次规范回执已烧份额超过仓位合计份额；保留原账与还款回执，请人工核对';
  const sharesMatch = typeof ctx?.preBorrowSharesRaw === 'string' && /^\d+$/.test(ctx.preBorrowSharesRaw)
    && BigInt(ctx.preBorrowSharesRaw) === total;
  if (ctx?.preBorrowSharesRaw != null && !sharesMatch) return '交易前链上总份额与本市场仓位账不一致，保留原账与规范还款回执，请人工核对';
  if (archived.unbound.length && !sharesMatch) return '历史归档残债的原金库和本次还款份额未核齐，保留原账与规范回执，请人工核对';
  if (!legacy.length && !archived.owned.length) return null;
  if (archived.owned.some(pos => !legacy.some(s => s.positionId === pos.id)) || !sharesMatch || burned === 0n) {
    return '历史已归档仓仍有债务份额，交易前链上总份额、存量仓分摊或本次还款未能核齐；原账及规范还款回执已保留，请人工核对';
  }
  for (const s of legacy) {
    const pos = eng.store.getPosition(s.positionId);
    if (!pos || !Number.isFinite(s.prevRealizedPnlUsdc) || s.prevClosedAt == null || s.prevAttentionReason
      || BigInt(s.prevClosedCollateralApyRaw) !== BigInt(pos.collateralApyRaw)
      || !isZero(sub(pos.hedgeQty, pos.unwoundHedgeQty))
      || (!isZero(pos.unwoundHedgeQty) && ![pos.hedgeAvgPrice, pos.unwindAvgPrice].every(p => p && Number(p) > 0 && Number.isFinite(Number(p))))) {
      return '历史已归档仓的净盈亏、撤押或已平对冲无法核实；原账及规范还款回执已保留，请人工核对';
    }
  }
  return null;
}

export function applyArchivedDebtRepay(eng: FlashLoopEngineHost,
  pos: FlashLoopPositionRecord, before: ReorgPositionSnapshot, paid: bigint, burned: bigint, decimals: number, now: number,
): void {
  const remaining = BigInt(before.prevBorrowSharesRaw) - burned;
  const netPnl = Math.round((before.prevRealizedPnlUsdc! - scaleBigInt(paid, decimals, 2)) * 100) / 100;
  const otherAttention = pos.status === 'attention' && !!pos.attentionReason;
  const complete = remaining === 0n && !otherAttention;
  // An archived row stores final net PnL. Restore the open-row basis once if debt remains.
  const pnl = complete ? netPnl : Math.round((netPnl + pos.equityUsdc - eng.computeHedgePnlUsdc(pos) + pos.hedgeFeeUsdc) * 100) / 100;
  eng.store.updatePosition({ ...pos, borrowSharesRaw: remaining.toString(),
    repaidDebtUsdcRaw: (BigInt(before.prevRepaidDebtUsdcRaw) + paid).toString(), realizedPnlUsdc: pnl,
    status: otherAttention ? 'attention' : complete ? 'closed' : 'unwinding',
    closedAt: complete ? now : null, updatedAt: now });
}

export function deferLoopEvidence(eng: FlashLoopEngineHost, tx: FlashLoopTxRecord, proof: LoopSettlement | null, blockNumber: number, blockHash: string): void {
  const current = eng.store.getTx(tx.id);
  if (!current || current.finalityState === 'finalized' || current.finalityState === 'reorged') return;
  const ctx = current.contextJson ? JSON.parse(current.contextJson) : {};
  const partial = proof?.kind === 'deloop' ? {
    withdrawnCollateralRaw: proof.withdrawn.toString(), repaidAssetsRaw: proof.assets.toString(),
    repaidSharesRaw: proof.shares.toString(), proceedsRaw: proof.proceeds.toString(),
  } : {};
  const candidate = ctx.pendingReceipt?.blockHash === blockHash ? ctx.pendingReceipt : {};
  const pos = current.kind === 'open' && current.finalityState === 'tip_confirmed'
    ? (current.positionId ? eng.store.getPosition(current.positionId) : eng.store.getPositionByOpenTxHash(current.txHash)) : null;
  const suspendHedge = pos?.status === 'hedged' && !pos.attentionReason;
  const openHedgeHoldPositionId = ctx.pendingReceipt?.openHedgeHoldPositionId ?? (suspendHedge ? pos.id : undefined);
  const openHedgeQty = ctx.pendingReceipt?.openHedgeQty ?? (suspendHedge ? pos.hedgeQty : undefined);
  const openUnwoundHedgeQty = ctx.pendingReceipt?.openUnwoundHedgeQty ?? (suspendHedge ? pos.unwoundHedgeQty : undefined);
  const contextJson = JSON.stringify({ ...ctx, pendingReceipt: { ...candidate, blockNumber, blockHash, ...partial,
    openHedgeHoldPositionId, openHedgeQty, openUnwoundHedgeQty } });
  if (current.error === pendingLoopEvidence && current.contextJson === contextJson) return;
  eng.store.tx(() => {
    eng.store.updateTx({ ...current, contextJson, error: pendingLoopEvidence, updatedAt: eng.now() });
    if (suspendHedge) eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: pendingLoopEvidence, updatedAt: eng.now() });
  });
  if (current.error !== pendingLoopEvidence) eng.onAlert?.('apyx-fault', pendingLoopEvidence);
}

export function settlementFor(eng: FlashLoopEngineHost, tx: FlashLoopTxRecord, receipt: RpcTxReceipt): LoopSettlement | null {
  if (tx.kind !== 'open' && tx.kind !== 'operator_repay' && tx.kind !== 'deloop') return null;
  const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as Partial<OpenTxContext> : null;
  return decodeLoopSettlement(receipt, tx.kind, tx.walletAddress ?? eng.vaultAddress() ?? '',
    tx.operatorAddress ?? eng.operatorAddress() ?? '', ctx?.marketId ?? eng.activeMarketMeta('live').marketIdLower, ctx?.routerAddress, ctx?.flashAmountUsdcRaw);
}

export async function handleConfirmedTx(eng: FlashLoopEngineHost,
  tx: FlashLoopTxRecord,
  receipt: RpcTxReceipt,
  blockNumber: number,
  blockHash: string,
  gasUsed: bigint | null,
  effectiveGasPrice: bigint | null,
  feeEth: number | null,
  rpc: RpcClient,
  signal: AbortSignal,
  initialFinality: FlashLoopTxFinalityState = 'tip_confirmed',
  finalizedBlockHash: string | null = null,
): Promise<void> {
  const nowMs = eng.now();
  const sender = tx.operatorAddress ?? eng.operatorAddress() ?? '';
  if (!matchesLoopReceipt(receipt, tx.txHash, sender)) return;
  const isPositionTx = needsLoopSettlement(tx);
  let settlement = eng.settlementFor(tx, receipt);
  if (isPositionTx && !completeSettlement(settlement)) {
    // Some providers index the transaction receipt and the block's full receipts at different times.
    const canonical = await eng.fetchCanonicalConfirmedReceipt(rpc, tx.txHash, sender, { blockNumber, blockHash },
      r => completeSettlement(eng.settlementFor(tx, r)));
    if (canonical.fromRpc) settlement = eng.settlementFor(tx, canonical.receipt);
    if (!completeSettlement(settlement)) {
      eng.deferLoopEvidence(tx, settlement, blockNumber, blockHash);
      return;
    }
  }
  await eng.refreshWalletOnchainState(signal, true, blockNumber);
  const vaultAddr = tx.walletAddress ?? eng.vaultAddress() ?? '';

  if (tx.kind === 'open') {
    const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as OpenTxContext : null;
    const marketMeta = eng.activeMarketMeta('live');
    const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
    const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
    if (settlement?.kind !== 'open') return;
    const { equity: equityRaw, collateral: colDelta, debt: debtDelta, shares: sharesDelta } = settlement;
    const equityNum = scaleBigInt(equityRaw, loanDec, 2);
    const debtNum = scaleBigInt(debtDelta, loanDec, 2);
    const colNum = scaleBigInt(colDelta, APYX_DECIMALS.apyUsd, 6);
    const entryPriceUsdc = colNum > 0 ? Math.round(((equityNum + debtNum) / colNum) * 1e6) / 1e6 : 0;
    const enableHedge = ctx ? ctx.enableBinanceHedge : eng.hedgeActiveForCurrentConfig('live');
    const posBinanceAccountKey = ctx?.binanceAccountKey ?? (enableHedge ? hedgeAccountKey(eng.binanceBinding) : null);
    const onchainVaultRate18 = eng.onchainStatus?.vaultRate18 && BigInt(eng.onchainStatus.vaultRate18) > 0n
      ? eng.onchainStatus.vaultRate18
      : null;
    const entryVaultRate18 = ctx?.entryVaultRate18 ?? onchainVaultRate18 ?? '1000000000000000000';
    const fallbackCr = eng.onchainStatus?.cappedCr1e8 && BigInt(eng.onchainStatus.cappedCr1e8) > 0n
      ? scaleBigInt(BigInt(eng.onchainStatus.cappedCr1e8), 8, 6)
      : 1;
    const fallbackVaultRate = onchainVaultRate18 ? scaleBigInt(BigInt(onchainVaultRate18), 18, 6) : 1;

    let pos: FlashLoopPositionRecord | null = null;
    let settledNow = false;
    eng.store.tx(() => {
      const freshTx = eng.store.getTx(tx.id);
      if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) {
        return;
      }
      const existingPos = eng.store.getPositionByOpenTxHash(freshTx.txHash);
      if (existingPos) {
        pos = existingPos;
      } else {
        const newPos: FlashLoopPositionInsert = {
          id: randomUUID(),
          mode: 'live',
          status: enableHedge ? 'hedging' : 'hedged',
          vaultAddress: vaultAddr || null,
          binanceAccountKey: posBinanceAccountKey,
          marketKey: ctx?.marketKey ?? marketMeta.marketKey,
          marketId: marketIdLower,
          equityUsdc: equityNum,
          debtUsdc: debtNum,
          collateralApy: colNum,
          equityUsdcRaw: equityRaw.toString(),
          debtUsdcRaw: debtDelta.toString(),
          collateralApyRaw: colDelta.toString(),
          borrowSharesRaw: sharesDelta.toString(),
          closedCollateralApyRaw: '0',
          repaidDebtUsdcRaw: '0',
          entryPriceUsdc,
          entryAnchorCr: ctx?.entryAnchorCr ?? fallbackCr,
          entryVaultRate: ctx?.entryVaultRate ?? fallbackVaultRate,
          entryVaultRate18,
          routerUsed: ctx?.routerMode ?? freshTx.routerMode ?? 'paraswap',
          openTxHash: freshTx.txHash.toLowerCase(),
          closeTxHash: null,
          hedgeSymbol: APYX_HEDGE_SYMBOL,
          hedgeRatio: ctx?.hedgeRatio ?? eng.configState.config.hedgeRatio,
          targetHedgeQty: '0',
          hedgeQty: '0',
          unwoundHedgeQty: '0',
          hedgeAvgPrice: null,
          unwindAvgPrice: null,
          hedgeFeeUsdc: 0,
          realizedPnlUsdc: null,
          attentionReason: null,
          createdAt: nowMs,
          updatedAt: nowMs,
          closedAt: null,
        };
        eng.store.insertPosition(newPos);
        pos = eng.store.getPosition(newPos.id);
      }
      eng.store.updateTx({
        ...freshTx,
        positionId: pos!.id,
        status: 'confirmed',
        finalityState: initialFinality,
        finalizedBlockHash,
        blockNumber,
        blockHash,
        gasUsed: gasUsed?.toString() ?? null,
        effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
        feeEth,
        equityUsdc: equityNum,
        contextJson: verifiedReceiptContext(ctx, settlement),
        debtDeltaUsdc: debtNum,
        apyDelta: colNum,
        error: null,
        updatedAt: nowMs,
      });
      if (freshTx.walletAddress && freshTx.operatorAddress) {
        eng.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
      }
      if (initialFinality === 'finalized') {
        eng.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
      }
      settledNow = true;
    });

    if (!settledNow) return;
    const createdPos = pos as FlashLoopPositionRecord | null;
    if (createdPos && createdPos.status === 'hedging' && enableHedge) {
      const hedgeRes = await eng.hedger.hedgePosition(createdPos.id, eng.configState.config, signal);
      if (hedgeRes.ok) {
        const fresh = eng.store.getPosition(createdPos.id);
        if (fresh && fresh.status === 'hedging') {
          eng.store.updatePosition({ ...fresh, status: 'hedged', updatedAt: eng.now() });
        }
        eng.onAlert?.(
          'apyx-progress',
          `【Apyx 循环贷开仓与对冲完成】块 #${blockNumber}，抵押 +${colNum.toFixed(2)} apyUSD / 借入 ${debtNum.toFixed(2)} ${marketMeta.loanSymbol}，已空 STRCUSDT ${hedgeRes.filledQty} @ ${hedgeRes.avgPrice ?? '-'}`,
        );
      }
    }
    return;
  }

  if (tx.kind === 'operator_repay') {
    const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as OperatorRepayTxContext : null;
    if (ctx?.isSelfCancel) {
      // P1-12：0-ETH 自转取消 RBF 交易确认时不扣减仓位债务，仅推进自身确认并清理 stuck_rbf 计数（原交易将在后续 finalized 核对中收敛为 replaced）
      eng.store.tx(() => {
        const freshTx = eng.store.getTx(tx.id);
        if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
        eng.store.updateTx({
          ...freshTx,
          status: 'confirmed',
          finalityState: initialFinality,
          finalizedBlockHash,
          blockNumber,
          blockHash,
          gasUsed: gasUsed?.toString() ?? null,
          effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
          feeEth,
          debtDeltaUsdc: 0,
          error: null,
          updatedAt: nowMs,
        });
        if (freshTx.walletAddress && freshTx.operatorAddress) {
          eng.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
        }
        if (initialFinality === 'finalized') {
          eng.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
        }
      });
      return;
    }
    const marketMeta = eng.activeMarketMeta('live');
    const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
    const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
    if (settlement?.kind !== 'operator_repay') return;
    const { assets: repaidAssets, shares: repaidShares } = settlement;
    let allocationIssue: string | null = null;

    eng.store.tx(() => {
      const freshTx = eng.store.getTx(tx.id);
      if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
      eng.store.updateTx({
        ...freshTx,
        status: 'confirmed',
        finalityState: initialFinality,
        finalizedBlockHash,
        blockNumber,
        blockHash,
        gasUsed: gasUsed?.toString() ?? null,
        effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
        feeEth,
        debtDeltaUsdc: -scaleBigInt(repaidAssets, loanDec, 2),
        contextJson: verifiedReceiptContext(ctx, settlement),
        error: null,
        updatedAt: nowMs,
      });
      const archived = eng.archivedRepayPositions(vaultAddr, marketIdLower);
      const targets = eng.store.listActivePositions('live').filter(p => eng.positionBelongsToMarket(p, vaultAddr, marketIdLower)).concat(archived.owned);
      const repaySnapshots: ReorgPositionSnapshot[] = targets.map(pos => ({
        positionId: pos.id, prevStatus: pos.status, prevClosedCollateralApyRaw: pos.closedCollateralApyRaw,
        prevRepaidDebtUsdcRaw: pos.repaidDebtUsdcRaw, prevBorrowSharesRaw: pos.borrowSharesRaw, prevCloseTxHash: pos.closeTxHash,
        prevRealizedPnlUsdc: pos.realizedPnlUsdc, prevClosedAt: pos.closedAt, prevAttentionReason: pos.attentionReason,
      }));
      const targetIds = new Set(targets.map(p => p.id));
      allocationIssue = eng.repaymentAllocationIssue(ctx, repaySnapshots, archived, repaidAssets, repaidShares)
        ?? (eng.hasReorgLedgerHold(targetIds, vaultAddr, marketIdLower) ? '本市场尚有待核的仓位账目，保留原账及本次规范还款回执，请人工核对' : null);
      if (allocationIssue) {
        if (archived.unbound.length) eng.store.setMeta(`repay_archived_review:${freshTx.id}`, JSON.stringify(archived.unbound));
        eng.retainReorgConflict(freshTx, vaultAddr, marketIdLower, targetIds, [], allocationIssue);
        eng.store.updateTx({ ...eng.store.getTx(freshTx.id)!, error: allocationIssue });
      }
      const allocations = allocationIssue ? [] : repaymentAllocations(repaySnapshots, repaidAssets, repaidShares);
      for (let i = 0; i < allocations.length; i++) {
        const pos = targets[i]!;
        const prevShares = BigInt(pos.borrowSharesRaw);
        const { assets: allocRepaid, shares: allocShares } = allocations[i]!;
        if (pos.status === 'closed') {
          eng.applyArchivedDebtRepay(pos, repaySnapshots[i]!, allocRepaid, allocShares, loanDec, nowMs);
          continue;
        }
        eng.store.updatePosition({
          ...pos,
          borrowSharesRaw: (prevShares > allocShares ? prevShares - allocShares : 0n).toString(),
          repaidDebtUsdcRaw: (BigInt(pos.repaidDebtUsdcRaw) + allocRepaid).toString(),
          realizedPnlUsdc: allocRepaid === 0n ? pos.realizedPnlUsdc
            : Math.round(((pos.realizedPnlUsdc ?? 0) - scaleBigInt(allocRepaid, loanDec, 2)) * 100) / 100,
          updatedAt: nowMs,
        });
        if (pos.status === 'unwinding' && prevShares > 0n && allocShares >= prevShares) eng.tryFinalizePosition(pos.id, false);
      }
      if (initialFinality === 'tip_confirmed' || allocationIssue) {
        eng.store.setMeta(`repay_applied:${freshTx.id}`, JSON.stringify(repaySnapshots));
      }
      if (freshTx.walletAddress && freshTx.operatorAddress) {
        eng.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
      }
      if (initialFinality === 'finalized') {
        eng.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
      }
      eng.keeperLocalFailStreak = 0;
      eng.keeperLocalBackoffUntil = 0;
    });
    if (allocationIssue) eng.onAlert?.('apyx-fault', allocationIssue);
    return;
  }

  if (tx.kind === 'deloop') {
    const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as DeLoopTxContext : null;
    const marketMeta = eng.activeMarketMeta('live');
    const marketIdLower = ctx?.marketId ?? marketMeta.marketIdLower;
    const loanDec = ctx?.loanDecimals ?? marketMeta.loanDecimals;
    if (settlement?.kind !== 'deloop') return;
    const { withdrawn: withdrawnApy, assets: repaidUsdc, shares: repaidShares, proceeds: usdcFromSwap } = settlement;
    let saleIssue = collateralSaleIssue(settlement);
    const salePositions: string[] = [];
    let settledNow = false;

    // P0-2 + P0-3 + P1-2 + P2-1：单事务原子确认 fl_txs 并按纯 BigInt 比例守恒分摊撤押/还债/份额/兑换 USDC，严禁覆写 attention 态
    eng.store.tx(() => {
      const freshTx = eng.store.getTx(tx.id);
      if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) {
        return;
      }
      const confirmation: FlashLoopTxRecord = {
        ...freshTx,
        status: 'confirmed',
        finalityState: initialFinality,
        finalizedBlockHash,
        blockNumber,
        blockHash,
        gasUsed: gasUsed?.toString() ?? null,
        effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
        feeEth,
        debtDeltaUsdc: -scaleBigInt(repaidUsdc, loanDec, 2),
        apyDelta: -scaleBigInt(withdrawnApy, APYX_DECIMALS.apyUsd, 6),
        contextJson: verifiedReceiptContext({ ...ctx, marketId: marketIdLower }, settlement),
        error: saleIssue,
        updatedAt: nowMs,
      };
      settledNow = true;

      const targetIdSet = new Set<string>();
      if (freshTx.positionId && !ctx?.closeAll) {
        targetIdSet.add(freshTx.positionId);
      } else if (Array.isArray(ctx?.targetPositionIds) && ctx.targetPositionIds.length > 0) {
        for (const pid of ctx.targetPositionIds) targetIdSet.add(pid);
      } else {
        for (const p of eng.store.listActivePositions('live')) targetIdSet.add(p.id);
      }

      const targets: FlashLoopPositionRecord[] = [];
      for (const pid of targetIdSet) {
        const p = eng.store.getPosition(pid);
        if (p && p.status !== 'closed' && eng.positionBelongsToMarket(p, vaultAddr, marketIdLower)) targets.push(p);
      }
      if (targets.length === 0) {
        eng.store.updateTx(confirmation);
        if (freshTx.walletAddress && freshTx.operatorAddress) {
          eng.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
        }
        if (initialFinality === 'finalized') {
          eng.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
        }
        eng.keeperLocalFailStreak = 0;
        eng.keeperLocalBackoffUntil = 0;
        return;
      }

      const remCols = targets.map(p => {
        const posCol = BigInt(p.collateralApyRaw);
        const prevClosed = BigInt(p.closedCollateralApyRaw);
        return posCol > prevClosed ? posCol - prevClosed : 0n;
      });
      const totalRemCol = remCols.reduce((a, b) => a + b, 0n);
      if (withdrawnApy > totalRemCol && !saleIssue) {
        saleIssue = '规范回执撤押量超过本次目标仓的剩余抵押总量，须人工核对逐仓售出分摊';
        confirmation.error = saleIssue;
      }

      const posSharesList = targets.map(p => {
        const s = BigInt(p.borrowSharesRaw);
        return s > 0n ? s : 0n;
      });
      const totalPosShares = posSharesList.reduce((a, b) => a + b, 0n);

      let usedWithdrawn = 0n;
      let usedRepaid = 0n;
      let usedShares = 0n;
      let usedSwap = 0n;
      const countBig = BigInt(targets.length);
      const deloopSnapshots: ReorgPositionSnapshot[] = [];

      for (let i = 0; i < targets.length; i++) {
        const pos = targets[i]!;
        const isLast = i === targets.length - 1;
        const remCol = remCols[i]!;
        const prevShares = posSharesList[i]!;
        const allocWithdrawn = isLast
          ? withdrawnApy - usedWithdrawn
          : (totalRemCol > 0n ? (withdrawnApy * remCol) / totalRemCol : withdrawnApy / countBig);
        const allocRepaid = isLast
          ? repaidUsdc - usedRepaid
          : (totalRemCol > 0n ? (repaidUsdc * remCol) / totalRemCol : repaidUsdc / countBig);
        const allocShares = isLast
          ? repaidShares - usedShares
          : (totalPosShares > 0n
            ? (repaidShares * prevShares) / totalPosShares
            : (totalRemCol > 0n ? (repaidShares * remCol) / totalRemCol : repaidShares / countBig));
        const allocSwap = isLast
          ? usdcFromSwap - usedSwap
          : (totalRemCol > 0n ? (usdcFromSwap * remCol) / totalRemCol : usdcFromSwap / countBig);
        usedWithdrawn += allocWithdrawn;
        usedRepaid += allocRepaid;
        usedShares += allocShares;
        usedSwap += allocSwap;
        deloopSnapshots.push({
          positionId: pos.id,
          prevStatus: pos.status,
          prevClosedCollateralApyRaw: pos.closedCollateralApyRaw,
          prevRepaidDebtUsdcRaw: pos.repaidDebtUsdcRaw,
          prevBorrowSharesRaw: pos.borrowSharesRaw,
          prevCloseTxHash: pos.closeTxHash,
          prevRealizedPnlUsdc: pos.realizedPnlUsdc,
          prevClosedAt: pos.closedAt,
          prevAttentionReason: pos.attentionReason,
          prevCollateralSaleHold: eng.store.getMeta(`collateral_sale_hold:${pos.id}`),
          appliedWithdrawnApyRaw: allocWithdrawn.toString(),
          appliedSwapUsdcRaw: allocSwap.toString(),
          appliedRepaidUsdcRaw: allocRepaid.toString(),
        });

        const posCol = BigInt(pos.collateralApyRaw);
        const prevClosed = BigInt(pos.closedCollateralApyRaw);
        const nextClosed = prevClosed + allocWithdrawn > posCol ? posCol : prevClosed + allocWithdrawn;
        const nextRepaid = BigInt(pos.repaidDebtUsdcRaw) + allocRepaid;
        const nextBorrowShares = prevShares > allocShares ? prevShares - allocShares : 0n;

        const target = cumulativeUnwindForCollateral(pos, nextClosed);

        const swapUsdcNum = scaleBigInt(allocSwap, loanDec, 2);
        const repaidNum = scaleBigInt(allocRepaid, loanDec, 2);

        // P1-2：绝不覆写 attention 仓位状态，确保人工核实归档前不可被 deloop 洗白
        const existingHold = eng.store.getMeta(`collateral_sale_hold:${pos.id}`);
        const hold = existingHold ?? saleIssue;
        if (saleIssue && !existingHold) eng.store.setMeta(`collateral_sale_hold:${pos.id}`, saleIssue);
        const nextStatus = hold || pos.status === 'attention' ? 'attention' : 'unwinding';
        eng.store.updatePosition({
          ...pos,
          status: nextStatus,
          attentionReason: pos.status === 'attention' && pos.attentionReason ? pos.attentionReason : hold ?? pos.attentionReason,
          borrowSharesRaw: nextBorrowShares.toString(),
          closedCollateralApyRaw: nextClosed.toString(),
          repaidDebtUsdcRaw: nextRepaid.toString(),
          closeTxHash: freshTx.txHash.toLowerCase(),
          realizedPnlUsdc: Math.round(((pos.realizedPnlUsdc ?? 0) + (swapUsdcNum - repaidNum)) * 100) / 100,
          updatedAt: nowMs,
        });
        const saleKey = `late_open_sale:${pos.id}`;
        const pendingOpen = eng.store.listUnsettledHedges().some(h => h.positionId === pos.id && h.role === 'hedge' && h.mode === 'live');
        if (pendingOpen || cmp(target, pos.unwoundHedgeQty) > 0 || eng.store.getMeta(saleKey) !== null) {
          eng.store.setMeta(saleKey, JSON.stringify([freshTx.txHash.toLowerCase(), nextClosed.toString(), pos.collateralApyRaw]));
        }
        if (!hold) salePositions.push(pos.id);
      }
      eng.store.updateTx({ ...confirmation, contextJson: saleReceiptContext({ ...ctx, marketId: marketIdLower }, settlement, blockHash, deloopSnapshots) });
      if (initialFinality === 'tip_confirmed' && deloopSnapshots.length > 0) {
        eng.store.setMeta(`deloop_applied:${freshTx.id}`, JSON.stringify(deloopSnapshots));
      }
      if (freshTx.walletAddress && freshTx.operatorAddress) {
        eng.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
      }
      if (initialFinality === 'finalized') {
        eng.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
      }
      eng.keeperLocalFailStreak = 0;
      eng.keeperLocalBackoffUntil = 0;
    });

    if (!settledNow) return;
    if (saleIssue) {
      eng.scheduleHalt(saleIssue, 'security');
      eng.onAlert?.('apyx-fault', saleIssue);
    }
    await eng.retrySaleUnwinds(signal, salePositions, ctx?.urgent !== false);
    return;
  }

  // emergency_pause or deploy
  eng.store.tx(() => {
    const freshTx = eng.store.getTx(tx.id);
    if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
    eng.store.updateTx({
      ...freshTx,
      status: 'confirmed',
      finalityState: initialFinality,
      finalizedBlockHash,
      blockNumber,
      blockHash,
      gasUsed: gasUsed?.toString() ?? null,
      effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
      feeEth,
      error: null,
      updatedAt: nowMs,
    });
    if (freshTx.walletAddress && freshTx.operatorAddress) {
      eng.store.setMeta(`stuck_rbf:${lower(freshTx.walletAddress)}:${lower(freshTx.operatorAddress)}:${freshTx.nonce}`, null);
    }
    if (initialFinality === 'finalized') {
      eng.convergeSiblingNonceInflight(freshTx, finalizedBlockHash, nowMs);
    }
  });
}

export function computeHedgePnlUsdc(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord): number {
  if (!pos.hedgeAvgPrice || !pos.unwindAvgPrice || isZero(pos.unwoundHedgeQty)) return 0;
  const entry = Number(pos.hedgeAvgPrice);
  const exit = Number(pos.unwindAvgPrice);
  const qty = Number(pos.unwoundHedgeQty);
  if (!Number.isFinite(entry) || !Number.isFinite(exit) || !Number.isFinite(qty)) return 0;
  // 空单盈亏 = (开空均价 - 平空均价) * 数量
  return (entry - exit) * qty;
}

/** 从本仓每次规范售出的分摊回溯总回款。归档过再转待核的旧仓可能已扣过本金。 */
export function provedSaleCash(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord): number | null {
  let hash = pos.closeTxHash, closed = pos.closedCollateralApyRaw, proceeds = 0n, repaidBySales = 0n;
  const seen = new Set<string>();
  if (!rawAmount(closed) || BigInt(closed) <= 0n || !rawAmount(pos.repaidDebtUsdcRaw)) return null;
  const posMarketIdLower = eng.resolvePositionMarketIdLower(pos);
  while (BigInt(closed) > 0n) {
    if (!hash || seen.has(hash)) return null;
    seen.add(hash);
    const allocation = eng.provedSale(pos, hash, closed, posMarketIdLower)?.allocation;
    if (!allocation || !rawAmount(allocation.proceeds) || !rawAmount(allocation.repaid)) return null;
    proceeds += BigInt(allocation.proceeds);
    repaidBySales += BigInt(allocation.repaid);
    hash = allocation.previousHash;
    closed = allocation.previousClosed;
  }
  const repaid = BigInt(pos.repaidDebtUsdcRaw);
  const posMarketSpec = (pos.marketId ? findFlashLoopMarketById(pos.marketId) : null)
    ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc');
  return repaidBySales > repaid ? null : scaleBigInt(proceeds - repaid, posMarketSpec.loanDecimals, 8);
}

export function hasCompleteHedgeFills(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord): boolean {
  let opened = '0', unwound = '0', fees = 0;
  for (const h of eng.store.listHedgesByPosition(pos.id)) {
    if (isZero(h.filledQty)) continue;
    if (h.mode !== 'live' || !pos.binanceAccountKey || h.binanceAccountKey !== pos.binanceAccountKey
      || !Number.isFinite(Number(h.avgPrice)) || !(Number(h.avgPrice) > 0) || h.feeUsd === null || !Number.isFinite(h.feeUsd) || h.feeUsd < 0) return false;
    if (h.role === 'hedge') opened = add(opened, h.filledQty);
    else unwound = add(unwound, h.filledQty);
    fees += h.feeUsd;
  }
  return cmp(opened, pos.hedgeQty) === 0 && cmp(unwound, pos.unwoundHedgeQty) === 0 && Math.abs(fees - pos.hedgeFeeUsdc) < 0.0001;
}

export function settledPnl(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord, cash: number | null): number | null {
  if (cash === null || eng.store.getMeta(`external_short_archive:${pos.id}`) || !Number.isFinite(cash) || !Number.isFinite(pos.equityUsdc)
    || !Number.isFinite(pos.hedgeFeeUsdc) || !isZero(pos.unwoundHedgeQty)
    && ![pos.hedgeAvgPrice, pos.unwindAvgPrice].every(p => Number.isFinite(Number(p)) && Number(p) > 0)) return null;
  return Math.round((cash - pos.equityUsdc + eng.computeHedgePnlUsdc(pos) - pos.hedgeFeeUsdc) * 100) / 100;
}

function isSelfCancelOperatorRepay(tx: FlashLoopTxRecord): boolean {
  if (tx.kind !== 'operator_repay' || !tx.contextJson) return false;
  try {
    const ctx = JSON.parse(tx.contextJson) as Partial<OperatorRepayTxContext>;
    return ctx.isSelfCancel === true;
  } catch {
    return false;
  }
}

function txSnapshotsReferencePosition(eng: FlashLoopEngineHost, tx: FlashLoopTxRecord, positionId: string): boolean {
  const key = tx.kind === 'deloop' ? `deloop_applied:${tx.id}` : tx.kind === 'operator_repay' ? `repay_applied:${tx.id}` : null;
  if (!key) return false;
  const raw = eng.store.getMeta(key);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.some(item => item && typeof item === 'object' && (item as { positionId?: unknown }).positionId === positionId);
  } catch {
    return true;
  }
}

function hasUnfinalizedLiveTxForPosition(eng: FlashLoopEngineHost, pos: FlashLoopPositionRecord): boolean {
  const posOpenHash = pos.openTxHash ? lower(pos.openTxHash) : null;
  const posCloseHash = pos.closeTxHash ? lower(pos.closeTxHash) : null;
  if (posOpenHash) {
    const openTx = eng.store.getTxByHash(posOpenHash);
    if (openTx && openTx.mode === 'live' && (openTx.status !== 'confirmed' || openTx.finalityState !== 'finalized')) {
      return true;
    }
  }
  if (posCloseHash) {
    const closeTx = eng.store.getTxByHash(posCloseHash);
    if (closeTx && closeTx.mode === 'live' && (closeTx.status !== 'confirmed' || closeTx.finalityState !== 'finalized')) {
      return true;
    }
  }
  const posVault = pos.vaultAddress ? lower(pos.vaultAddress) : null;
  const posMarket = eng.resolvePositionMarketIdLower(pos);
  const unfinalized = [
    ...eng.store.listPendingTxs('live'),
    ...eng.store.listTipConfirmedTxs('live'),
  ];
  for (const tx of unfinalized) {
    const txHashLower = lower(tx.txHash);
    if (
      tx.positionId === pos.id
      || (posOpenHash !== null && txHashLower === posOpenHash)
      || (posCloseHash !== null && txHashLower === posCloseHash)
    ) {
      return true;
    }
    if (tx.kind === 'deloop' && (eng.deloopTxTargetsPosition(tx, pos.id) || txSnapshotsReferencePosition(eng, tx, pos.id))) {
      return true;
    }
    if (tx.kind === 'operator_repay' && !isSelfCancelOperatorRepay(tx)) {
      if (txSnapshotsReferencePosition(eng, tx, pos.id)) return true;
      const txVault = tx.walletAddress ? lower(tx.walletAddress) : null;
      const txMarket = eng.recordedTxMarket(tx);
      const vaultMatch = !posVault || !txVault || posVault === txVault;
      const marketMatch = !txMarket || txMarket === posMarket;
      if (vaultMatch && marketMatch) return true;
    }
  }
  return false;
}

export function tryFinalizePosition(eng: FlashLoopEngineHost, positionId: string, forceShortOnly: boolean): void {
  const pos = eng.store.getPosition(positionId);
  if (!pos || pos.status === 'closed' || pos.status === 'attention') return;
  if (pos.mode === 'live' && BigInt(pos.borrowSharesRaw) > 0n) return;
  // P1-9：仍有未结清（inflight/unknown）对冲单时严禁过早归档持仓
  if (eng.store.listUnsettledHedges().some(h => h.positionId === positionId)) return;
  // P0-2（L213）：实盘仓位须等待关联链上交易全部到达 finalized 终局后再结仓，防止 deloop 重组回滚后脱管
  if (pos.mode === 'live' && hasUnfinalizedLiveTxForPosition(eng, pos)) return;
  const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
  const minQty = eng.hedger.lastRules()?.minQty ?? '0.01';
  const shortClosed = isZero(netShort) || (pos.mode === 'observe' && cmp(netShort, minQty) < 0);
  const onchainClosed = (forceShortOnly && pos.mode === 'observe') || BigInt(pos.closedCollateralApyRaw) >= BigInt(pos.collateralApyRaw);
  if (pos.mode === 'live' && onchainClosed && !shortClosed && cmp(netShort, minQty) < 0) {
    eng.store.updatePosition({ ...pos, status: 'attention', attentionReason: `账面剩余 ${netShort} STRC，须核对后归档`, updatedAt: eng.now() });
    return;
  }
  if (shortClosed && onchainClosed) {
    const finalPnl = forceShortOnly && pos.mode === 'observe'
      ? Math.round((eng.computeHedgePnlUsdc(pos) - pos.hedgeFeeUsdc) * 100) / 100
      : eng.settledPnl(pos, pos.mode === 'observe' ? pos.realizedPnlUsdc ?? 0 : eng.provedSaleCash(pos) ?? pos.realizedPnlUsdc);
    const at = eng.now();
    eng.store.updatePosition({
      ...pos,
      status: 'closed',
      realizedPnlUsdc: finalPnl,
      closedAt: at,
      updatedAt: at,
    });
  }
}

/** P2：下一拍巡检重试此前因单次瞬时 Binance 只读故障暂缓对冲的 hedging 实盘持仓。 */
export async function retryPendingHedgingPositions(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  if (eng.closed || eng.draining || signal.aborted) return;
  if (!eng.configState.config.enableBinanceHedge) return;
  const activeLive = eng.store.listActivePositions('live').filter(p => p.status === 'hedging');
  if (activeLive.length === 0) return;
  const unsettled = eng.store.listUnsettledHedges().filter(h => h.mode === 'live');
  for (const pos of activeLive) {
    if (eng.closed || eng.draining || signal.aborted) break;
    if (unsettled.some(h => h.positionId === pos.id) || eng.hedger.pendingOpenEvidence(pos)) continue;
    const marketSpec = (pos.marketId ? findFlashLoopMarketById(pos.marketId) : null)
      ?? getFlashLoopMarket(pos.marketKey === 'apyusd-apxusd' ? 'apyusd-apxusd' : 'apyusd-usdc');
    if (!marketSpec.requiresStrcHedge || pos.hedgeRatio <= 0) {
      eng.store.updatePosition({ ...pos, status: 'hedged', updatedAt: eng.now() });
      continue;
    }
    const outcome = await eng.hedger.hedgePosition(pos.id, eng.configState.config, signal);
    if (outcome.ok) {
      const fresh = eng.store.getPosition(pos.id);
      if (fresh && fresh.status === 'hedging') {
        eng.store.updatePosition({ ...fresh, status: 'hedged', updatedAt: eng.now() });
        eng.onAlert?.(
          'apyx-progress',
          `【Apyx 循环贷延迟补对冲完成】持仓 ${pos.id.slice(0, 8)} 已空 STRCUSDT ${outcome.filledQty} @ ${outcome.avgPrice ?? '-'}`,
        );
      }
    }
  }
}
