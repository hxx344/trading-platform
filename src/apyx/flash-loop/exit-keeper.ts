// Apyx 闪电循环贷仓位退出评估、健康因子 Keeper、紧急降杠杆与减仓/直还执行子模块。
import { createHash, randomUUID } from 'node:crypto';
import { ContractError } from '../../contracts.ts';
import { cmp, sub } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_DECIMALS, MAX_RPC_HEAD_JUMP_BLOCKS } from '../contracts.ts';
import { submitFlashLoopTransaction } from '../flash-loop-builder.ts';
import type { SubmitFlashLoopTxResult } from '../flash-loop-builder.ts';
import { computeDynamicFeePlan, computeEmergencyStrictRepayShares, computeSafeRepaySharesFromMinOut, estimateAccruedMorphoDebt, planDeLeverageToTargetLtv, verifyDeLoopPostLtvInvariant } from '../flash-loop-math.ts';
import { quoteBestFlashLoopRoute } from '../flash-loop-router.ts';
import type { FlashLoopPositionRecord, FlashLoopTxRecord } from '../flash-loop-store.ts';
import { computeSellPrice1e8, maxBorrowForCollateral, morphoLtvBps, resolveFlashLoopEntryPolicy, sanitizeFlashLoopError } from '../flash-loop-types.ts';
import type { FlashLoopMode, FlashLoopRouterPreference } from '../flash-loop-types.ts';
import { DEFAULT_EMERGENCY_MAX_GAS_GWEI, flashLoopExpectedCodeHash, flashLoopExpectedOwner, flashLoopIdentityPrivateKey, flashLoopMarketId, flashLoopOperatorAddress, flashLoopVaultAddress, planFlashLoopOperatorTx, signFlashLoopOperatorTx } from '../flash-loop-wallet.ts';
import type { FlashLoopWalletFile } from '../flash-loop-wallet.ts';
import { closePreviewContext, closePreviewSnapshot } from './close-preview.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { pendingLoopEvidence } from './receipt-events.ts';
import { EXPIRED_DEADLINE_BYPASS_MARGIN_BLOCKS, KEEPER_ALERT_COOLDOWN_MS, KEEPER_LOCAL_FAIL_BACKOFF_MS, MAX_KEEPER_CONSECUTIVE_REVERTS, PREVIEW_DUMMY_OPERATOR, PREVIEW_DUMMY_VAULT, ZERO_ADDR_LOWER, buildLocalCurvePoolBundle, clampPriorityFeeForCap, serializeCandidate } from './types.ts';
import type { DeLoopTxContext, OperatorRepayTxContext } from './types.ts';

export async function evaluateActivePositionExits(eng: FlashLoopEngineHost,
  blockNumber: number,
  ctx: ReturnType<FlashLoopEngineHost['deriveMarketContext']>,
  signal: AbortSignal,
  expectedEpoch: number,
  expectedSessionId: string | null,
): Promise<void> {
  if (eng.emergencyDeLoopInFlight) return;
  if (reduceRiskBlockingTxs(eng, eng.mode, eng.vaultAddress(), eng.operatorAddress()).length > 0) return;
  const cfg = eng.configState.config;
  const cfgRevAtStart = eng.configState.revision;
  const targetMarketId = eng.activeMarketMeta().marketIdLower;
  const activeVaultAddr = eng.vaultAddress();
  const activeMarketPositions = eng.store.listActivePositions(eng.mode).filter(
    p => eng.resolvePositionMarketIdLower(p) === targetMarketId
      && (eng.mode !== 'live' || !p.vaultAddress || !activeVaultAddr || lower(p.vaultAddress) === activeVaultAddr),
  );
  const hedgedPositions = activeMarketPositions.filter(p => p.status === 'hedged');
  if (hedgedPositions.length === 0) return;

  const remColOf = (p: FlashLoopPositionRecord): bigint => {
    const diff = BigInt(p.collateralApyRaw) - BigInt(p.closedCollateralApyRaw);
    return diff > 0n ? diff : 0n;
  };
  const sharesOf = (p: FlashLoopPositionRecord): bigint => BigInt(p.borrowSharesRaw);
  hedgedPositions.sort((a, b) => {
    const remColA = remColOf(a);
    const remColB = remColOf(b);
    const sharesA = sharesOf(a);
    const sharesB = sharesOf(b);
    const aZeroColWithDebt = remColA === 0n && sharesA > 0n;
    const bZeroColWithDebt = remColB === 0n && sharesB > 0n;
    if (aZeroColWithDebt !== bZeroColWithDebt) {
      return aZeroColWithDebt ? -1 : 1;
    }
    if ((remColA === 0n) !== (remColB === 0n)) {
      return remColA === 0n ? 1 : -1;
    }
    const lhs = sharesB * remColA;
    const rhs = sharesA * remColB;
    if (lhs !== rhs) {
      return lhs > rhs ? 1 : -1;
    }
    return a.createdAt - b.createdAt;
  });

  const currentLtvPct = ctx.currentLtvPct;
  const projectedLtvPct = ctx.projectedLtvPct;
  const holdPolicy = resolveFlashLoopEntryPolicy(
    cfg,
    ctx.discountPct,
    { requiresStrcHedge: ctx.marketMeta.requiresStrcHedge, offHours: ctx.offHours },
  );
  const offHoursSafeLtvPct = holdPolicy.offHoursHoldMaxSafeLtvPct;

  const emergencyByLtv = currentLtvPct !== null && currentLtvPct >= cfg.emergencyDeLoopLtvPct;
  // P0-3：周末/休市实时锚投影 LTV 触发提前降杠杆（避免周一开盘 Chainlink CR 补跌瞬间击穿 86% 清算线）
  const emergencyByProjectedLtv = projectedLtvPct !== null && projectedLtvPct >= cfg.emergencyDeLoopLtvPct;
  const offHoursPreDeLeverage = ctx.offHours && projectedLtvPct !== null && projectedLtvPct > offHoursSafeLtvPct;
  // S3：统一 apyUSD 全净值回归退出（防 apyUSD/apxUSD 二级折价时错误贱卖；不管借款利息高低）
  const crRatioPct = ctx.apyNavExitCrRatioPct;
  const exitByReversion = crRatioPct !== null && crRatioPct >= cfg.targetExitCrRatioPct;

  if (!emergencyByLtv && !emergencyByProjectedLtv && !offHoursPreDeLeverage && !exitByReversion) {
    return;
  }

  if (emergencyByLtv || emergencyByProjectedLtv) {
    const reason = emergencyByLtv
      ? `Morpho 实时 LTV（${currentLtvPct!.toFixed(2)}%）触及紧急减仓线 ${cfg.emergencyDeLoopLtvPct}%`
      : `休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%，当前预言机 LTV ${currentLtvPct?.toFixed(2) ?? '-'}%）触及紧急减仓线 ${cfg.emergencyDeLoopLtvPct}%`;
    eng.log(`触发紧急降杠杆自救（含闲置还债 + 二分缩量）：${reason}`);
    await eng.executeEmergencyDeLeverage({
      blockNumber,
      ctx,
      reason,
      signal,
      expectedEpoch,
      expectedSessionId,
      keeperMode: false,
    });
    return;
  }

  const targetPos = hedgedPositions[0]!;
  if (offHoursPreDeLeverage) {
    // P0 #2 + P0-3 + P2-7：基于目标 LTV 精确求解撤押与还债量（优先使用金库闲置 loanToken 零滑点 operatorRepay，
    // 再通过 executeDeLoop 将卖出所得全部用于还债），保证 targetLtvBps <= maxPostProjectedLtvBps，确保交易后投影 LTV 严格压低至 offHoursSafeLtvPct 以下！
    const ps = eng.onchainStatus?.positionState ?? null;
    const effectiveDebtForPlan = ctx.accruedDebtRaw ?? ps?.debt ?? 0n;
    const maxPostProjectedLtvBps = Math.max(100, Math.round(offHoursSafeLtvPct * 100) - 1);
    const rawTargetLtvBps = Math.round(Math.max(1, offHoursSafeLtvPct - 3) * 100);
    const targetLtvBps = Math.max(100, Math.min(rawTargetLtvBps, maxPostProjectedLtvBps));
    const targetLtvAfter = targetLtvBps / 100;
    const loanDec = ctx.marketMeta.loanDecimals;
    const minUsefulIdle = 100n * (10n ** BigInt(loanDec));
    const projectionAnchorCr = ctx.effectiveAnchorCr ?? ctx.liveEstimatedCr ?? ctx.cappedCr ?? 1;
    const fallbackSellPrice = ctx.oraclePrice !== null && ctx.oraclePrice > 0
      ? ctx.oraclePrice * (ctx.cappedCr && ctx.cappedCr > 0 ? Math.min(1, projectionAnchorCr / ctx.cappedCr) : 1) * 0.95
      : 0;
    const estSellPrice = ctx.apySpotSellPrice !== null && ctx.apySpotSellPrice > 0 ? ctx.apySpotSellPrice : fallbackSellPrice;
    const estSellPrice1e8 = Number.isFinite(estSellPrice) && estSellPrice > 0
      ? BigInt(Math.max(1, Math.round(estSellPrice * 1e8)))
      : 0n;

    if (eng.mode === 'live' && ps && ps.collateral > 0n && effectiveDebtForPlan > 0n && ps.borrowShares > 0n && ctx.oraclePrice24 !== null && ctx.oraclePrice24 > 0n) {
      const plan = planDeLeverageToTargetLtv({
        collateralRaw: ps.collateral,
        debtRaw: effectiveDebtForPlan,
        borrowSharesRaw: ps.borrowShares,
        morphoOraclePrice: ctx.oraclePrice24,
        cappedCr: ctx.cappedCr ?? 1,
        projectionAnchorCr,
        targetLtvBps,
        estimatedSellPrice1e8: estSellPrice1e8,
        loanDecimals: loanDec,
        maxSlippageBps: cfg.maxSlippageBps,
        idleLoanBalanceRaw: ps.loanBalance,
      });
      if (plan.alreadySafe) return;

      // 优先消耗金库闲置 loanToken 零滑点直还降债（不卖抵押品、不产生滑点与对冲损耗）
      if (eng.wallet && ps.loanBalance >= minUsefulIdle && plan.idleRepayAssetsRaw >= minUsefulIdle) {
        const fullRepayThreshold = (effectiveDebtForPlan * 1002n + 999n) / 1000n;
        const wantsFullDebt = plan.idleRepayAssetsRaw >= effectiveDebtForPlan;
        const canFullRepayByShares = wantsFullDebt && ps.loanBalance >= fullRepayThreshold;
        const safePartialCap = (effectiveDebtForPlan * 998n) / 1000n;
        const repayAssets = canFullRepayByShares
          ? 0n
          : (plan.idleRepayAssetsRaw > safePartialCap && safePartialCap > 0n ? safePartialCap : plan.idleRepayAssetsRaw);
        const repayShares = canFullRepayByShares ? ps.borrowShares : 0n;
        if (repayShares > 0n || repayAssets > 0n) {
          const repayReason = `美股休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%）超过休市安全线 ${offHoursSafeLtvPct}%，优先以闲置 ${ctx.marketMeta.loanSymbol} 零滑点降债至 <= ${targetLtvAfter.toFixed(1)}%`;
          eng.log(`自动触发休市前零滑点降债（活跃仓 ${hedgedPositions.length} 笔）：${repayReason}`);
          const repayTx = await eng.executeOperatorRepayInternal({
            blockNumber,
            repayAssets,
            repayShares,
            maxAssetsIn: ps.loanBalance,
            reason: repayReason,
            signal,
            keeperMode: false,
            expectedEpoch,
            expectedSessionId,
          });
          if (repayTx) return;
        }
      }

      const postLtvGuard = {
        morphoOraclePrice: ctx.oraclePrice24,
        cappedCr: ctx.cappedCr ?? 1,
        projectionAnchorCr,
        maxPostProjectedLtvBps,
      };
      const submitOffHoursPlan = async (
        targetPlan: typeof plan,
        labelPrefix: string,
      ): Promise<{ tx: FlashLoopTxRecord | null; errorCode: string | null }> => {
        const withdrawPct = Number((targetPlan.withdrawCollateralRaw * 10_000n) / ps.collateral) / 100;
        const repayPct = Number((targetPlan.repaySharesRaw * 10_000n) / ps.borrowShares) / 100;
        const reason = targetPlan.closeAll
          ? `美股休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%）超过休市安全线 ${offHoursSafeLtvPct}%，${labelPrefix}整仓平清（目标投影 LTV <= ${targetLtvAfter.toFixed(1)}%）`
          : `美股休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%）超过休市安全线 ${offHoursSafeLtvPct}%，${labelPrefix}降杠杆撤押 ${withdrawPct.toFixed(1)}% / 还债 ${repayPct.toFixed(1)}%（目标投影 LTV <= ${targetLtvAfter.toFixed(1)}%）`;
        eng.log(`自动触发休市前目标 LTV 降杠杆（活跃仓 ${hedgedPositions.length} 笔）：${reason}`);
        let errorCode: string | null = null;
        const tx = await eng.executeDeLoopInternal({
          blockNumber,
          positionId: null,
          closeAll: targetPlan.closeAll,
          ...(targetPlan.closeAll
            ? {}
            : {
              repaySharesOverride: targetPlan.repaySharesRaw,
              withdrawApyOverride: targetPlan.withdrawCollateralRaw,
              repayFromSwapProceeds: true,
              postLtvGuard,
            }),
          routerPreference: 'auto',
          signal,
          reason,
          throwOnError: false,
          manual: false,
          urgent: true,
          expectedEpoch,
          expectedSessionId,
          expectedConfigRevision: cfgRevAtStart,
          onErrorCode: code => {
            errorCode = code;
          },
        });
        return { tx, errorCode };
      };

      const firstRes = await submitOffHoursPlan(plan, '');
      // P1（L089）：仅当失败原因为真实路由报价不足降杠杆（deloop_ltv_not_reduced）且风控配置/会话未变更时，
      // 才按真实路由均价重算或升级 closeAll；config_changed / block_advanced / builder_rejected 等非报价失败绝不误升全仓平清！
      if (
        !firstRes.tx
        && !plan.closeAll
        && firstRes.errorCode === 'deloop_ltv_not_reduced'
        && eng.configState.revision === cfgRevAtStart
        && eng.controlEpoch === expectedEpoch
        && eng.sessionId === expectedSessionId
        && !signal.aborted
        && eng.status === 'running'
      ) {
        const q = eng.latestQuote;
        let actualSellPrice1e8 = 0n;
        let actualMinSellPrice1e8 = 0n;
        if (q && q.direction === 'close' && q.selected?.ok && /^\d+$/.test(q.inputAmountRaw) && /^\d+$/.test(q.selected.expectedOutRaw)) {
          const qIn = BigInt(q.inputAmountRaw);
          const qOut = BigInt(q.selected.expectedOutRaw);
          if (qIn > 0n && qOut > 0n) {
            actualSellPrice1e8 = (qOut * (10n ** BigInt(26 - loanDec))) / qIn;
          }
          if (qIn > 0n && /^\d+$/.test(q.selected.minOutRaw)) {
            const qMin = BigInt(q.selected.minOutRaw);
            if (qMin > 0n) {
              actualMinSellPrice1e8 = (qMin * (10n ** BigInt(26 - loanDec))) / qIn;
            }
          }
        }
        let escalated = false;
        let shouldFallbackCloseAll = true;
        // P2-7：无论 actualSellPrice1e8 与 estSellPrice1e8 大小关系，遇 deloop_ltv_not_reduced 均先以真实路由价做充分重算，确认确实不可行再升级 closeAll
        if (actualSellPrice1e8 > 0n) {
          const latestPsForRecalc = eng.onchainStatus?.positionState ?? ps;
          const latestDebtForRecalc = latestPsForRecalc.debt > effectiveDebtForPlan ? latestPsForRecalc.debt : effectiveDebtForPlan;
          const useConservativeBuffer = estSellPrice1e8 > 0n && actualSellPrice1e8 >= estSellPrice1e8;
          // 仅使用真实预期卖价 actualSellPrice1e8（不重复叠加 maxSlippageBps），在 actual >= est 仍不足降杠杆时加大目标 LTV 余量与缓冲
          const recalcPrice1e8 = actualSellPrice1e8;
          const recalcTargetLtvBps = useConservativeBuffer
            ? Math.max(100, Math.min(targetLtvBps, maxPostProjectedLtvBps) - 150)
            : targetLtvBps;
          const recalcSlipBps = Math.min(5_000, cfg.maxSlippageBps + (useConservativeBuffer ? 30 : 20));
          let rePlan = planDeLeverageToTargetLtv({
            collateralRaw: latestPsForRecalc.collateral,
            debtRaw: latestDebtForRecalc,
            borrowSharesRaw: latestPsForRecalc.borrowShares,
            morphoOraclePrice: ctx.oraclePrice24,
            cappedCr: ctx.cappedCr ?? 1,
            projectionAnchorCr,
            targetLtvBps: recalcTargetLtvBps,
            estimatedSellPrice1e8: recalcPrice1e8,
            loanDecimals: loanDec,
            maxSlippageBps: recalcSlipBps,
            idleLoanBalanceRaw: latestPsForRecalc.loanBalance,
          });
          // 若真实路由价 >= 原估价且重算撤押量未超过首轮，沿剩余抵押空间中点做一次更充分的步长放大，避免原样重发同一失败方案
          if (!rePlan.alreadySafe && !rePlan.closeAll && rePlan.withdrawCollateralRaw <= plan.withdrawCollateralRaw && plan.withdrawCollateralRaw < ps.collateral) {
            const bumpedCol = plan.withdrawCollateralRaw + (ps.collateral - plan.withdrawCollateralRaw + 1n) / 2n;
            if (bumpedCol < ps.collateral) {
              rePlan = {
                ...rePlan,
                withdrawCollateralRaw: bumpedCol,
              };
            } else {
              rePlan = {
                ...rePlan,
                closeAll: true,
                withdrawCollateralRaw: ps.collateral,
                repaySharesRaw: ps.borrowShares,
              };
            }
          }
          if (!rePlan.alreadySafe) {
            const secondRes = await submitOffHoursPlan(rePlan, '按真实路由均价重算后');
            if (secondRes.tx || rePlan.closeAll) {
              escalated = true;
            } else if (secondRes.errorCode !== 'deloop_ltv_not_reduced') {
              shouldFallbackCloseAll = false;
            }
          }
        }
        if (
          !escalated
          && shouldFallbackCloseAll
          && eng.configState.revision === cfgRevAtStart
          && eng.controlEpoch === expectedEpoch
          && eng.sessionId === expectedSessionId
          && !signal.aborted
          && eng.status === 'running'
        ) {
          await submitOffHoursPlan({
            ...plan,
            closeAll: true,
            withdrawCollateralRaw: ps.collateral,
            repaySharesRaw: ps.borrowShares,
          }, '部分减仓报价不足降杠杆，升级');
        }
      }
    } else {
      const reason = `美股休市实时锚投影 LTV（${projectedLtvPct!.toFixed(2)}%）超过休市安全线 ${offHoursSafeLtvPct}%，周一开盘前降杠杆至 <= ${targetLtvAfter.toFixed(1)}%`;
      eng.log(`自动触发休市前降杠杆（活跃仓 ${hedgedPositions.length} 笔）：${reason}`);
      await eng.executeDeLoopInternal({
        blockNumber,
        positionId: null,
        closeAll: true,
        routerPreference: 'auto',
        signal,
        reason,
        throwOnError: false,
        manual: false,
        urgent: true,
        allowedMode: eng.mode,
        expectedEpoch,
        expectedSessionId,
      });
    }
    return;
  }

  const reason = `apyUSD 真实全净值比率（${crRatioPct!.toFixed(2)}%）触及回归退出目标 ${cfg.targetExitCrRatioPct}%`;
  const ocForExit = eng.onchainStatus && eng.wallet && lower(flashLoopMarketId(eng.wallet)) === targetMarketId
    ? eng.onchainStatus
    : null;
  const psForExit = ocForExit?.positionState ?? null;
  const vsForExit = ocForExit?.vaultState ?? null;
  let upgradeCloseAll = false;
  if (
    eng.mode === 'live'
    && psForExit
    && vsForExit
    && ctx.oraclePrice24 !== null
    && ctx.oraclePrice24 > 0n
    && hedgedPositions.length > 1
    && activeMarketPositions.every(p => p.status === 'hedged')
  ) {
    const beforeCol = psForExit.collateral;
    const beforeShares = psForExit.borrowShares;
    const beforeDebt = ctx.accruedDebtRaw !== null && ctx.accruedDebtRaw > psForExit.debt
      ? ctx.accruedDebtRaw
      : psForExit.debt;
    const targetRemCol = remColOf(targetPos);
    const targetShares = sharesOf(targetPos);
    const withdrawCol = targetRemCol < beforeCol ? targetRemCol : beforeCol;
    const repayShares = targetShares < beforeShares ? targetShares : beforeShares;
    if (repayShares < beforeShares) {
      const afterCol = beforeCol > withdrawCol ? beforeCol - withdrawCol : 0n;
      const afterDebtUpper = beforeDebt - (beforeDebt * repayShares) / beforeShares;
      const maxBorrowAfter = maxBorrowForCollateral(afterCol, ctx.oraclePrice24, vsForExit.maxLtvBps);
      const exceedsMaxLtv = afterCol === 0n || afterDebtUpper > maxBorrowAfter;
      const strictlyReduced = repayShares > 0n
        && afterCol > 0n
        && afterDebtUpper < beforeDebt
        && repayShares * beforeCol > beforeShares * withdrawCol
        && afterDebtUpper * beforeCol < beforeDebt * afterCol;
      if (exceedsMaxLtv || !strictlyReduced) {
        upgradeCloseAll = true;
      }
    }
  }

  if (upgradeCloseAll) {
    eng.log(`自动触发单块合并清仓 executeDeLoop（closeAll=true，活跃对冲仓 ${hedgedPositions.length} 笔，单平首仓 ${targetPos.id.slice(0, 8)} 后剩余仓位将触碰链上 LTV/降杠杆约束）：${reason}`);
  } else {
    eng.log(`自动触发单块平仓 executeDeLoop（持仓 ${targetPos.id.slice(0, 8)}）：${reason}`);
  }
  await eng.executeDeLoopInternal({
    blockNumber,
    positionId: upgradeCloseAll ? null : targetPos.id,
    closeAll: upgradeCloseAll,
    routerPreference: 'auto',
    signal,
    reason,
    throwOnError: false,
    manual: false,
    urgent: false, // 常态回归退出启用低小费 + 非紧急 GTX Maker 降本
    allowedMode: eng.mode,
    expectedEpoch,
    expectedSessionId,
  });
}

/**
 * P0-4：破除紧急解杠杆死锁的梯度降险引擎：
 * 1) 优先消耗金库闲置 loanToken 调用 v2 operatorRepay（零滑点、零路由依赖直接降债提 HF）；
 * 2) 回落至二分缩量 executeDeLoop（100% -> 50% -> 25% -> 12.5%）+ L084 紧急滑点阶梯 + 高优 Gas；
 * 3) 极危（HF < 1.03）多块扇出加速上链。
 */
export async function executeEmergencyDeLeverage(eng: FlashLoopEngineHost, params: {
  blockNumber: number;
  ctx: ReturnType<FlashLoopEngineHost['deriveMarketContext']>;
  reason: string;
  signal: AbortSignal;
  expectedEpoch?: number;
  expectedSessionId?: string | null;
  keeperMode: boolean;
}): Promise<FlashLoopTxRecord | null> {
  if (eng.emergencyDeLoopInFlight) return null;
  const startMs = eng.now();
  if (startMs < eng.keeperLocalBackoffUntil) {
    return null;
  }
  eng.emergencyDeLoopInFlight = true;
  try {
    const cfg = eng.configState.config;
    const oc = eng.onchainStatus;
    const ps = oc?.positionState ?? null;
    const effectiveMode: FlashLoopMode = params.keeperMode ? 'live' : eng.mode;
    // L084 / P1-D10：独立的减险连续规范回滚持久化上限保护，达上限后立即停签并升级冷钱包告警防抽干 Operator ETH
    if (effectiveMode === 'live' && eng.wallet) {
      const reduceRiskReverts = eng.store.countCanonicalConsecutiveReduceRiskReverts(
        flashLoopVaultAddress(eng.wallet),
        flashLoopOperatorAddress(eng.wallet),
      );
      if (reduceRiskReverts >= MAX_KEEPER_CONSECUTIVE_REVERTS) {
        const nowMs = eng.now();
        if (nowMs - eng.lastKeeperAlertAt >= KEEPER_ALERT_COOLDOWN_MS) {
          eng.lastKeeperAlertAt = nowMs;
          eng.onAlert?.(
            'apyx-fault',
            `【Apyx 循环贷紧急降杠杆已达连续回滚封顶（${reduceRiskReverts}/${MAX_KEEPER_CONSECUTIVE_REVERTS}）】${params.reason}；已停止自动签名防耗尽 Operator ETH，请立即使用冷钱包执行 ownerRepay 或 ownerDeLoop！`,
          );
        }
        return null;
      }
    }
    const activePositions = eng.store.listActivePositions(effectiveMode).filter(p => p.status === 'hedged' || p.status === 'unwinding');

    // Priority 1：若金库内存在显著闲置 loanToken 且 v2 钱包可用，优先执行零滑点 operatorRepay 直接降债
    const effectiveDebtForEmergency = params.ctx.accruedDebtRaw ?? ps?.debt ?? 0n;
    if (effectiveMode === 'live' && ps && effectiveDebtForEmergency > 0n && ps.loanBalance > 0n && eng.wallet) {
      const minUsefulIdle = 100n * (10n ** BigInt(params.ctx.marketMeta.loanDecimals));
      if (ps.loanBalance >= minUsefulIdle) {
        // P2-4 + P2-C1：按含未结应计利息的债务估算全清门槛并预留 >= 0.2% 缓冲，避免 1 块应计利息超 maxAssetsIn 回滚
        const fullRepayThreshold = (effectiveDebtForEmergency * 1002n + 999n) / 1000n;
        const canFullRepayByShares = ps.borrowShares > 0n && ps.loanBalance >= fullRepayThreshold;
        const repayAssets = canFullRepayByShares ? 0n : (ps.loanBalance < effectiveDebtForEmergency ? ps.loanBalance : effectiveDebtForEmergency);
        const repayShares = canFullRepayByShares ? ps.borrowShares : 0n;
        const repayTx = await eng.executeOperatorRepayInternal({
          blockNumber: params.blockNumber,
          repayAssets,
          repayShares,
          maxAssetsIn: ps.loanBalance,
          reason: `${params.reason}（优先消耗金库闲置 ${params.ctx.marketMeta.loanSymbol} 零滑点降债）`,
          signal: params.signal,
          keeperMode: params.keeperMode,
          expectedEpoch: params.expectedEpoch,
          expectedSessionId: params.expectedSessionId,
        });
        if (repayTx) {
          eng.keeperLocalFailStreak = 0;
          eng.keeperLocalBackoffUntil = 0;
          return repayTx;
        }
      }
    }

    // Priority 2：二分缩量（100% -> 50% -> 25% -> 12.5%）+ L084 紧急滑点阶梯（P0-2：整库缩量统一传 positionId: null 按比例分摊多仓）
    // P2：若冷钱包关闭了 allowOperatorDeLoop，仅允许 Priority 1 的纯还债 operatorRepay，不再尝试必然回滚的 executeDeLoop
    if (effectiveMode === 'live' && oc?.vaultState && !oc.vaultState.allowOperatorDeLoop) {
      const nowMs = eng.now();
      if (nowMs - eng.lastKeeperAlertAt >= KEEPER_ALERT_COOLDOWN_MS) {
        eng.lastKeeperAlertAt = nowMs;
        eng.onAlert?.(
          'apyx-fault',
          `【Apyx 循环贷紧急降杠杆受限（allowOperatorDeLoop=false）】${params.reason}；已关闭 Operator 卖押平仓且闲置余额不足以清债，请立即使用冷钱包执行 ownerRepay 或 ownerDeLoop！`,
        );
      }
      if (!params.signal.aborted && !eng.closed) {
        const idx = Math.min(eng.keeperLocalFailStreak, KEEPER_LOCAL_FAIL_BACKOFF_MS.length - 1);
        eng.keeperLocalFailStreak += 1;
        eng.keeperLocalBackoffUntil = nowMs + KEEPER_LOCAL_FAIL_BACKOFF_MS[idx]!;
      }
      return null;
    }

    const hf = ps && ps.debt > 0n ? Number(ps.healthFactor1e4) / 10_000 : null;
    const critical = (hf !== null && hf < 1.03) || (params.ctx.currentLtvPct !== null && params.ctx.currentLtvPct >= 83);
    const emergencySlippageBps = critical
      ? Math.min(1_000, Math.max(cfg.maxSlippageBps * 3, 500))
      : Math.min(500, Math.max(cfg.maxSlippageBps * 2, 200));

    const fractions = [1000n, 500n, 250n, 125n] as const;
    const totalCol = effectiveMode === 'live' && ps && ps.collateral > 0n
      ? ps.collateral
      : activePositions.reduce((acc, p) => {
        const rem = BigInt(p.collateralApyRaw) - BigInt(p.closedCollateralApyRaw);
        return rem > 0n ? acc + rem : acc;
      }, 0n);
    const totalShares = effectiveMode === 'live' && ps && ps.borrowShares > 0n
      ? ps.borrowShares
      : activePositions.reduce((acc, p) => acc + BigInt(p.borrowSharesRaw), 0n);

    for (const frac of fractions) {
      if (params.signal.aborted || eng.closed) break;
      if (params.keeperMode && !checkKeeperSigningAllowed(eng, undefined, { requireDeLoop: true }).ok) break;
      const isFull = frac === 1000n;
      const withdrawPart = (totalCol * frac) / 1000n;
      const repayPart = (totalShares * frac) / 1000n;
      if (withdrawPart <= 0n) break;

      const tx = await eng.executeDeLoopInternal({
        blockNumber: params.blockNumber,
        positionId: null,
        closeAll: isFull,
        ...(isFull
          ? {}
          : {
            repaySharesOverride: repayPart,
            withdrawApyOverride: withdrawPart,
            repayFromSwapProceeds: true,
          }),
        routerPreference: 'auto',
        signal: params.signal,
        reason: `${params.reason}（紧急缩量 ${(Number(frac) / 10).toFixed(1)}%，滑点容忍 ${emergencySlippageBps}bps）`,
        throwOnError: false,
        manual: false,
        keeperMode: params.keeperMode,
        urgent: true,
        emergencyFee: true,
        maxSlippageBpsOverride: emergencySlippageBps,
        blockSpanOverride: critical ? 5 : 2,
        allowedMode: effectiveMode,
        expectedEpoch: params.expectedEpoch,
        expectedSessionId: params.expectedSessionId,
      });
      if (tx) {
        eng.keeperLocalFailStreak = 0;
        eng.keeperLocalBackoffUntil = 0;
        return tx;
      }
      eng.log(`紧急减杠杆 ${(Number(frac) / 10).toFixed(1)}% 档未成交，尝试半量缩减继续降险（P0-4）`);
    }

    const nowMs = eng.now();
    if (!params.signal.aborted && !eng.closed) {
      const idx = Math.min(eng.keeperLocalFailStreak, KEEPER_LOCAL_FAIL_BACKOFF_MS.length - 1);
      const backoffMs = KEEPER_LOCAL_FAIL_BACKOFF_MS[idx]!;
      eng.keeperLocalFailStreak += 1;
      eng.keeperLocalBackoffUntil = nowMs + backoffMs;
    }
    if (nowMs - eng.lastKeeperAlertAt >= KEEPER_ALERT_COOLDOWN_MS) {
      eng.lastKeeperAlertAt = nowMs;
      eng.onAlert?.(
        'apyx-fault',
        `【Apyx 循环贷紧急降杠杆全部档位受阻】${params.reason}，100%/50%/25%/12.5% 均未能成交，请立即使用冷钱包执行 ownerRepay 或 ownerDeLoop！`,
      );
    }
    return null;
  } finally {
    eng.emergencyDeLoopInFlight = false;
  }
}

/**
 * P0-3 + 硬红线 #4 + L202 + L207 + P2（allowOperatorDeLoop=false 仍放行零风险 operatorRepay）：独立健康因子 Keeper 签名前同步强校验。
 * 仅允许在实盘模式（mode === 'live'）的 running / paused / halted(ops) 态且全部安全完整性校验通过时自动签名；
 * observe 观察演练模式、stopped、security 熔断、钱包异常/吊销或任一链上安全核验故障一律严禁签名！
 * 当 options.requireDeLoop === false（纯还债 operatorRepay）时，对齐 MorphoLoopVault.sol:587-601，不受 allowOperatorDeLoop 限制。
 */
function checkKeeperSigningAllowed(eng: FlashLoopEngineHost,
  expectedWalletEpoch?: number,
  options?: { requireDeLoop?: boolean },
): { ok: true; wallet: FlashLoopWalletFile; allowDeLoop: boolean } | { ok: false; code: string; reason: string } {
  const requireDeLoop = options?.requireDeLoop !== false;
  if (eng.closed || eng.draining) {
    return { ok: false, code: 'engine_stopped', reason: '服务正在停机，禁止 Keeper 自动签名' };
  }
  if (eng.status === 'stopped') {
    return { ok: false, code: 'engine_stopped', reason: '引擎处于人工 stopped 态，严禁 Keeper 自动签名' };
  }
  if (eng.status === 'halted' && eng.haltKind !== 'ops') {
    return { ok: false, code: 'security_halted', reason: `引擎处于安全级熔断（${eng.haltReason ?? '未知'}），严守红线 #4 禁止自动签名` };
  }
  if (eng.mode !== 'live') {
    return { ok: false, code: 'observe_mode_isolated', reason: '当前处于观察演练模式（observe），严禁 Keeper 签发实盘链上交易' };
  }
  if (eng.walletError) {
    return { ok: false, code: 'wallet_error', reason: `钱包异常（${eng.walletError}），严禁自动签名` };
  }
  if (!eng.wallet) {
    return { ok: false, code: 'wallet_missing', reason: '未配置循环贷金库热钱包' };
  }
  if (expectedWalletEpoch !== undefined && eng.walletEpoch !== expectedWalletEpoch) {
    return { ok: false, code: 'wallet_changed', reason: '规划期间热钱包已更换，取消 Keeper 签名' };
  }
  const diskWallet = eng.ensureWalletOnDisk(eng.wallet);
  if (!diskWallet) {
    return { ok: false, code: 'wallet_revoked', reason: '磁盘热钱包缺失或变更（L207），严禁自动签名' };
  }
  const reduceRiskReverts = eng.store.countCanonicalConsecutiveReduceRiskReverts(
    flashLoopVaultAddress(diskWallet),
    flashLoopOperatorAddress(diskWallet),
  );
  if (reduceRiskReverts >= MAX_KEEPER_CONSECUTIVE_REVERTS) {
    return {
      ok: false,
      code: 'keeper_reverts_exceeded',
      reason: `减险交易连续规范回滚已达独立封顶（${reduceRiskReverts}/${MAX_KEEPER_CONSECUTIVE_REVERTS}），Keeper 已停签防抽干 Operator ETH，请改用冷钱包处置`,
    };
  }
  const oc = eng.onchainStatus;
  const vs = oc?.vaultState ?? null;
  const ps = oc?.positionState ?? null;
  const expOwner = flashLoopExpectedOwner(diskWallet);
  if (
    !oc
    || eng.onchainError
    || oc.error
    || oc.codeHashMismatch
    || oc.codeMissing
    || !oc.codeVerified
    || oc.stateReadUnauthorized
    || !oc.operatorMatches
    || !oc.marketMatches
    || !oc.ownerSeparationOk
    || !vs
    || !ps
    || lower(vs.owner) !== expOwner
    || lower(vs.pendingOwner) !== ZERO_ADDR_LOWER
    || vs.paused
    || (requireDeLoop && !vs.allowOperatorDeLoop)
  ) {
    const faultReason = oc?.codeHashMismatch ? 'codeHashMismatch'
      : oc?.codeMissing ? 'codeMissing'
      : oc?.stateReadUnauthorized || oc?.operatorMatches === false ? 'operator_mismatch'
      : oc?.marketMatches === false ? 'market_mismatch'
      : vs && lower(vs.owner) !== expOwner ? 'owner_mismatch'
      : vs && lower(vs.pendingOwner) !== ZERO_ADDR_LOWER ? 'pending_owner'
      : vs?.paused ? 'vault_paused'
      : requireDeLoop && vs && !vs.allowOperatorDeLoop ? 'operator_deloop_disabled'
      : (eng.onchainError ?? oc?.error ?? 'onchain_verification_failed');
    return { ok: false, code: faultReason, reason: faultReason };
  }
  return { ok: true, wallet: diskWallet, allowDeLoop: vs.allowOperatorDeLoop };
}

/**
 * P0-4 + 硬红线 #4：独立「只减不开」健康因子监测器（在 maintenanceTick 中独立运行，不依赖策略 running 态）：
 * - 遇到任何安全完整性故障（codeHashMismatch / wallet_revoked / operatorMatches=false / market_mismatch / owner_mismatch / pending_owner / security haltKind / vault.paused）
 *   或处于 observe 观察演练模式 / stopped 态时**严禁自动签名发单，只发加急告警**；
 * - 仅在实盘 paused / 非安全类运维熔断（haltKind === 'ops'）/ running 态下，且当场重新校验 L207 磁盘钱包 + expectedCodeHash + !vault.paused 全部通过后，
 *   才可执行纯减险 operatorRepay / executeDeLoop（永不开新仓）。
 */
export async function runHealthFactorKeeper(eng: FlashLoopEngineHost, signal: AbortSignal): Promise<void> {
  if (!eng.wallet || eng.closed || eng.draining || signal.aborted || eng.emergencyDeLoopInFlight) return;
  const sendThrottledAlert = (title: string, detail: string): void => {
    const t = eng.now();
    if (t - eng.lastKeeperAlertAt < KEEPER_ALERT_COOLDOWN_MS) return;
    eng.lastKeeperAlertAt = t;
    eng.onAlert?.('apyx-fault', `【${title}】${detail}`);
  };
  const oc0 = eng.onchainStatus;
  const ps0 = oc0?.positionState ?? null;
  if (!ps0) {
    // 硬红线 #4：若本地仍有实盘活跃循环贷仓位，但因代码指纹/Operator 失权/钱包吊销致盲无法读到仓位，严禁自动签名，必须发加急告警！
    const hasActiveLive = eng.store.listActivePositions('live').some(p => p.status !== 'closed');
    if (hasActiveLive && (eng.walletError || oc0?.codeHashMismatch || oc0?.codeMissing || oc0?.stateReadUnauthorized || !oc0?.operatorMatches)) {
      const cause = eng.walletError
        ? `walletError(${eng.walletError})`
        : oc0?.codeHashMismatch ? 'codeHashMismatch'
          : oc0?.codeMissing ? 'codeMissing'
            : oc0?.stateReadUnauthorized ? 'stateReadUnauthorized(operator)'
              : 'operatorMatches=false';
      sendThrottledAlert(
        'Apyx 循环贷健康因子紧急告警（安全完整性故障致盲，禁止自动签名）',
        `本地存在活跃实盘仓位但链上安全核验失败（${cause}），无法读取实时健康因子；严守红线 #4 仅告警不签名，请立即用冷钱包核查！`,
      );
    }
    return;
  }
  if (ps0.debt <= 0n) return;

  const cfg = eng.configState.config;
  const snap = eng.getMonitorSnapshot();
  const strc = eng.activeMarketMeta('live').requiresStrcHedge
    ? await eng.sampleStrcPrice(snap, signal)
    : { price: null, fresh: true, fromBinanceConnector: false };
  const ctx = eng.deriveMarketContext(snap, strc.price, 'live', strc.fromBinanceConnector);
  // 同一套口径既用于首次判定，也用于签名前强制重读链上之后的复核。
  const assess = (ps: NonNullable<typeof ps0>, mctx: typeof ctx) => {
    const ltv = mctx.currentLtvPct ?? (Number(ps.ltvBps) / 100);
    let health = Number(ps.healthFactor1e4) / 10_000;
    const accruedDebt = mctx.accruedDebtRaw ?? ps.debt;
    if (accruedDebt > ps.debt && ps.collateral > 0n && mctx.oraclePrice24 !== null && mctx.oraclePrice24 > 0n) {
      const maxAtLltv = maxBorrowForCollateral(ps.collateral, mctx.oraclePrice24, mctx.marketMeta.lltvBps);
      const accruedHf = Number((maxAtLltv * 10_000n) / accruedDebt) / 10_000;
      if (accruedHf < health) health = accruedHf;
    }
    const projected = mctx.projectedLtvPct;
    const act = ltv >= cfg.emergencyDeLoopLtvPct
      || health < 1.08
      || (projected !== null && projected >= cfg.emergencyDeLoopLtvPct);
    return { ltvPct: ltv, hf: health, projectedLtvPct: projected, needsAction: act };
  };
  const { ltvPct, hf, projectedLtvPct, needsAction } = assess(ps0, ctx);
  const holdPolicy = resolveFlashLoopEntryPolicy(
    cfg,
    ctx.discountPct,
    { requiresStrcHedge: ctx.marketMeta.requiresStrcHedge, offHours: ctx.offHours },
  );
  const offHoursSafe = holdPolicy.offHoursHoldMaxSafeLtvPct;

  const needsWarning = needsAction
    || hf < 1.15
    || ltvPct >= cfg.emergencyDeLoopLtvPct - 3
    || (ctx.offHours && projectedLtvPct !== null && projectedLtvPct > offHoursSafe);

  if (!needsWarning) return;

  const metricSummary = `当前 LTV=${ltvPct.toFixed(2)}%，投影 LTV=${projectedLtvPct?.toFixed(2) ?? '-'}%，HF=${hf.toFixed(3)}（引擎状态=${eng.status}${eng.haltKind ? `/${eng.haltKind}` : ''}，模式=${eng.mode}）`;

  if (!needsAction) {
    sendThrottledAlert('Apyx 循环贷健康因子预警', `${metricSummary}，请密切关注 Morpho 仓位与休市 STRC 走势`);
    return;
  }

  // ---- 硬红线 #4 + P0-3：安全完整性与观察模式强隔离（任一不满足仅发加急告警，严禁自动签名！） ----
  if (eng.status === 'stopped') {
    sendThrottledAlert('Apyx 循环贷健康因子紧急告警（已停机，未自动发单）', `${metricSummary}；引擎处于人工 stopped 态，请立即人工减仓或使用冷钱包 ownerRepay`);
    return;
  }
  if (eng.status === 'halted' && eng.haltKind !== 'ops') {
    sendThrottledAlert('Apyx 循环贷健康因子紧急告警（安全级熔断禁止自动签名）', `${metricSummary}；当前存在安全级熔断（${eng.haltReason ?? '未知'}），严守红线 #4 仅告警不签名，请立即用冷钱包处置！`);
    return;
  }
  // P1 #4（docs/apyx.md:563）：重启后若持久化为运维级熔断（haltKind='ops'）且非 observe 隔离态、且链上存在实盘负债，恢复 Keeper 实盘减险资格
  if (
    eng.status === 'halted'
    && eng.haltKind === 'ops'
    && eng.mode !== 'live'
    && eng.store.getMeta('halt_mode') !== 'observe'
    && (ps0.debt > 0n || eng.store.listActivePositions('live').length > 0)
  ) {
    eng.mode = 'live';
  }
  if (eng.mode !== 'live') {
    sendThrottledAlert('Apyx 循环贷健康因子紧急告警（观察模式禁止自动签名）', `${metricSummary}；当前处于 observe 观察演练模式，严禁签发实盘链上交易，仅告警提示！`);
    return;
  }
  if (eng.walletError) {
    sendThrottledAlert('Apyx 循环贷健康因子紧急告警（钱包异常禁止自动签名）', `${metricSummary}；钱包错误：${eng.walletError}，仅告警不签名！`);
    return;
  }
  const keeperWalletEpoch = eng.walletEpoch;
  // 当场复验 L207 磁盘热钱包仍在且未被篡改
  const diskWallet = eng.ensureWalletOnDisk(eng.wallet);
  if (!diskWallet) {
    sendThrottledAlert('Apyx 循环贷健康因子紧急告警（L207 钱包已吊销，禁止签名）', `${metricSummary}；磁盘热钱包缺失或变更，仅告警不签名，请用冷钱包处置！`);
    return;
  }
  // 当场强制重读链上状态复核 expectedCodeHash / operator / owner / market / !paused
  const refreshed = await eng.refreshWalletOnchainState(signal, true);
  if (signal.aborted || eng.closed || eng.draining) return;
  // P0-3 + P2：异步重读链上后、发单前同步复核运行态、熔断级别、观察模式隔离、L207 钱包及安全校验（允许 allowOperatorDeLoop=false 时走纯还债 operatorRepay）
  const guard = checkKeeperSigningAllowed(eng, keeperWalletEpoch, { requireDeLoop: false });
  const freshOc = eng.onchainStatus;
  const freshPs = freshOc?.positionState ?? null;
  if (!refreshed || !guard.ok || !freshOc || !freshPs) {
    const faultReason = !guard.ok ? guard.reason : 'onchain_verification_failed';
    sendThrottledAlert(
      'Apyx 循环贷健康因子紧急告警（安全校验未通过，严禁自动签名）',
      `${metricSummary}；现场安全复核失败（${faultReason}），严守红线 #4 绝不签名发单，请立即使用冷钱包执行 ownerRepay/ownerDeLoop！`,
    );
    return;
  }

  if (freshPs.debt <= 0n) return;
  const minUsefulIdle = 100n * (10n ** BigInt(eng.activeMarketMeta('live').loanDecimals));
  if (!guard.allowDeLoop && freshPs.loanBalance < minUsefulIdle) {
    sendThrottledAlert(
      'Apyx 循环贷健康因子紧急告警（安全校验未通过，严禁自动签名）',
      `${metricSummary}；现场安全复核失败（operator_deloop_disabled 且金库无足够闲置余额可供 operatorRepay），严守红线 #4 绝不签名发单，请立即使用冷钱包执行 ownerRepay/ownerDeLoop！`,
    );
    return;
  }
  const keeperBlockers = reduceRiskBlockingTxs(eng, 'live', flashLoopVaultAddress(guard.wallet), flashLoopOperatorAddress(guard.wallet));
  if (keeperBlockers.length > 0) {
    const first = keeperBlockers[0]!;
    sendThrottledAlert(
      'Apyx 循环贷健康因子告警（在途交易阻塞自动减险）',
      `${metricSummary}；在途 ${first.kind} 交易 ${first.txHash.slice(0, 12)}（Nonce #${first.nonce}${first.deadlineBlock !== null ? `，截止块 #${first.deadlineBlock}` : ''}）尚未结清，截止块过后自动减险会以同 Nonce 接手；如需立即降险请使用冷钱包执行 ownerRepay/ownerDeLoop。`,
    );
    return;
  }

  const freshCtx = eng.deriveMarketContext(snap, strc.price, 'live', strc.fromBinanceConnector);
  // 触发判断来自重读前的快照：其间冷钱包可能已手动还款或减仓，自己的上一笔减仓也可能刚确认。
  // 按刚读到的链上仓位重算一次，不再越线就不签名，避免对已回到安全区的仓位再卖押。
  const fresh = assess(freshPs, freshCtx);
  if (!fresh.needsAction) {
    eng.log(`独立健康因子 Keeper 重读链上后不再越线，本轮不减险（重读前：${metricSummary}；重读后 LTV=${fresh.ltvPct.toFixed(2)}%，投影 LTV=${fresh.projectedLtvPct?.toFixed(2) ?? '-'}%，HF=${fresh.hf.toFixed(3)}）`);
    return;
  }
  if (eng.now() < eng.keeperLocalBackoffUntil) {
    eng.log(`独立健康因子 Keeper 处于本地全档失败指数退避期（剩余 ${Math.ceil((eng.keeperLocalBackoffUntil - eng.now()) / 1000)}s），跳过本拍重复报价`);
    return;
  }
  const reason = `独立健康因子 Keeper 触发纯减险（重读后 LTV=${fresh.ltvPct.toFixed(2)}%，投影 LTV=${fresh.projectedLtvPct?.toFixed(2) ?? '-'}%，HF=${fresh.hf.toFixed(3)}；重读前 ${metricSummary}）`;
  eng.log(reason);
  await eng.executeEmergencyDeLeverage({
    blockNumber: freshOc.blockNumber,
    ctx: freshCtx,
    reason,
    signal,
    keeperMode: true,
  });
}

export async function executeDeLoopInternal(eng: FlashLoopEngineHost, params: {
  blockNumber: number;
  positionId: string | null;
  closeAll: boolean;
  repaySharesOverride?: bigint;
  withdrawApyOverride?: bigint;
  ratioPreview?: { closeRatioPct: number; snapshot: string };
  /** P0 #2：按真实路由报价计算还债份额，把卖出所得全部用于还债并严验严格降 LTV（严禁推高 LTV 或触发 TotalLtvExceeded）。 */
  repayFromSwapProceeds?: boolean;
  /** P0 #1：可选平仓后投影 LTV 硬约束（休市路径要求平后投影 LTV 严格低于 offHoursSafeLtvPct）。 */
  postLtvGuard?: {
    morphoOraclePrice?: bigint | null;
    cappedCr?: number | null;
    projectionAnchorCr?: number | null;
    maxPostProjectedLtvBps?: number | null;
  };
  routerPreference: FlashLoopRouterPreference;
  signal: AbortSignal;
  reason: string;
  throwOnError: boolean;
  allowedMode?: FlashLoopMode;
  manual?: boolean;
  keeperMode?: boolean;
  urgent?: boolean;
  emergencyFee?: boolean;
  maxSlippageBpsOverride?: number;
  blockSpanOverride?: number;
  expectedEpoch?: number;
  expectedSessionId?: string | null;
  expectedConfigRevision?: number;
  onErrorCode?: (code: string) => void;
  markDispatched?: () => void;
}): Promise<FlashLoopTxRecord | null> {
  return eng.enqueueTxWork(async () => {
    try {
      const cfg = eng.configState.config;
      const configRevAtStart = params.expectedConfigRevision ?? eng.configState.revision;
      const deLoopWalletEpoch = eng.walletEpoch;
      const isUrgent = params.urgent !== false;
      const isEmergency = params.emergencyFee === true;
      const isManual = params.manual === true;
      const allowUrgentGas = isEmergency || isManual;

      if (params.keeperMode) {
        const guard = checkKeeperSigningAllowed(eng, deLoopWalletEpoch);
        if (!guard.ok) {
          throw new ContractError(409, guard.code, guard.reason);
        }
      } else if (params.manual === false) {
        if (eng.configState.revision !== configRevAtStart) {
          throw new ContractError(409, 'config_changed', '自动平仓启动前风控参数已修订（L089），已取消本次平仓');
        }
        if (eng.controlEpoch !== params.expectedEpoch || eng.sessionId !== params.expectedSessionId || eng.status !== 'running') {
          throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次自动平仓');
        }
      }
      const pos = params.positionId ? eng.store.getPosition(params.positionId) : null;
      if (params.positionId && !pos) throw new ContractError(404, 'not_found', '指定持仓记录不存在');
      if (pos && pos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
      const oc = eng.onchainStatus;
      const ps = oc?.positionState ?? null;
      if (params.manual && !pos && eng.wallet && !ps && params.allowedMode === 'observe') {
        throw new ContractError(409, 'onchain_state_unknown', '尚未读到金库链上仓位，无法确认无链上抵押，拒绝以观察模式执行平仓');
      }
      const liveVaultAddr = eng.vaultAddress();
      const liveMarketIdLower = eng.activeMarketMeta('live').marketIdLower;
      const hasLivePosOrOnchain = eng.store.listActivePositions('live').some(p => (
        liveVaultAddr ? eng.positionBelongsToMarket(p, liveVaultAddr, liveMarketIdLower) : true
      )) || Boolean(eng.wallet && ps && ps.collateral > 0n);
      const effectiveMode: FlashLoopMode = pos
        ? pos.mode
        : (params.manual
          ? (eng.mode === 'live' || hasLivePosOrOnchain ? 'live' : 'observe')
          : (params.keeperMode ? 'live' : eng.mode));
      // P0 跨端硬锁：严禁 confirmWallet='observe' 在任何竞态下升级执行实盘平仓，亦严禁实盘请求降级平观察仓
      if (effectiveMode === 'live' && params.allowedMode === 'observe') {
        throw new ContractError(409, 'wallet_mismatch', '检测到实盘仓位或链上抵押，拒绝以观察模式执行平仓，请刷新页面按实盘二次确认');
      }
      if (effectiveMode === 'observe' && params.allowedMode === 'live') {
        throw new ContractError(409, 'wallet_mismatch', '已按实盘模式请求平仓，但目标持仓属于观察模式');
      }
      const marketMeta = eng.activeMarketMeta(effectiveMode);
      const loanDec = marketMeta.loanDecimals;
      const marketOc = oc && eng.wallet && lower(flashLoopMarketId(eng.wallet)) === marketMeta.marketIdLower ? oc : null;
      const vs = marketOc?.vaultState ?? null;
      const livePs = effectiveMode === 'live' ? (marketOc?.positionState ?? null) : null;
      if (reduceRiskBlockingTxs(eng, effectiveMode, eng.vaultAddress(), eng.operatorAddress()).length > 0) {
        throw new ContractError(409, 'tx_pending', '已有在途循环贷链上交易尚未结清');
      }

      const activeInMode = eng.store.listActivePositions(effectiveMode).filter(p => (
        effectiveMode === 'live'
          ? eng.positionBelongsToMarket(p, eng.vaultAddress() ?? '', marketMeta.marketIdLower)
          : eng.resolvePositionMarketIdLower(p) === marketMeta.marketIdLower
      ));
      if (pos && !activeInMode.some(p => p.id === pos.id)) {
        throw new ContractError(
          409,
          'wallet_mismatch',
          effectiveMode === 'live'
            ? '指定持仓不属于当前金库与 Morpho 市场'
            : `指定观察持仓不属于当前配置市场（${marketMeta.marketKey}）`,
        );
      }
      const activeWithCollateral = activeInMode.filter(p => BigInt(p.collateralApyRaw) > BigInt(p.closedCollateralApyRaw));
      const multiTargets = activeWithCollateral.length > 0 ? activeWithCollateral : activeInMode;
      const effectiveCloseAll = params.closeAll || (!pos && params.repaySharesOverride === undefined && params.withdrawApyOverride === undefined);
      const targetPositions: FlashLoopPositionRecord[] = effectiveCloseAll
        ? activeInMode
        : (pos ? [pos] : multiTargets);

      if (effectiveMode === 'live' && isManual && !params.keeperMode) {
        if (targetPositions.some(tp => tp.status === 'hedging') || eng.hedger.activeInFlightCount() > 0) {
          throw new ContractError(409, 'hedging_in_progress', '目标持仓正在执行 STRC 开空对冲，请待对冲落定后再执行手动平仓');
        }
        if (eng.store.listUnsettledHedges().some(h => h.mode === 'live' && h.role === 'hedge'
          && (targetPositions.length === 0 || targetPositions.some(tp => tp.id === h.positionId)))) {
          throw new ContractError(409, 'unsettled_hedges', '目标持仓仍有未结清的 STRC 开空委托，请先核清原单后再执行手动平仓');
        }
      }

      let repayShares: bigint;
      let withdrawApy: bigint;
      if (params.repaySharesOverride !== undefined && params.withdrawApyOverride !== undefined) {
        repayShares = params.repaySharesOverride;
        withdrawApy = params.withdrawApyOverride;
      } else if (effectiveCloseAll && livePs && livePs.collateral > 0n) {
        repayShares = livePs.borrowShares;
        withdrawApy = livePs.collateral;
      } else if (effectiveCloseAll && targetPositions.length > 0) {
        let sumCol = 0n;
        let sumShares = 0n;
        for (const tp of targetPositions) {
          const rem = BigInt(tp.collateralApyRaw) - BigInt(tp.closedCollateralApyRaw);
          if (rem > 0n) sumCol += rem;
          sumShares += BigInt(tp.borrowSharesRaw);
        }
        withdrawApy = sumCol;
        repayShares = sumShares;
      } else if (pos) {
        const remCol = BigInt(pos.collateralApyRaw) - BigInt(pos.closedCollateralApyRaw);
        const posShares = BigInt(pos.borrowSharesRaw);
        withdrawApy = livePs ? (remCol > livePs.collateral ? livePs.collateral : remCol) : remCol;
        repayShares = livePs ? (posShares > livePs.borrowShares ? livePs.borrowShares : posShares) : posShares;
        // 仅剩最后一笔活跃仓时按全额 borrowShares 结清，避免 1-2 wei 利息尘埃残留
        if (livePs && activeInMode.length <= 1) {
          repayShares = livePs.borrowShares;
          withdrawApy = livePs.collateral;
        }
      } else if (livePs && livePs.collateral > 0n) {
        repayShares = livePs.borrowShares;
        withdrawApy = livePs.collateral;
      } else {
        throw new ContractError(409, 'no_position', '当前无可平仓的循环贷抵押仓位');
      }

      const verifyRatioPreview = (current: typeof marketOc) => {
        if (!params.ratioPreview) return;
        const actual = closePreviewSnapshot(closePreviewContext(eng), current, {
          closeRatioPct: params.ratioPreview.closeRatioPct,
          positionId: params.positionId, routerPreference: params.routerPreference, withdrawApy, repayShares,
        });
        if (effectiveMode !== 'live' || actual !== params.ratioPreview.snapshot) {
          throw new ContractError(409, 'close_preview_changed', '比例平仓预检与当前金库、持仓或交易参数不一致，请重新预检');
        }
      };
      verifyRatioPreview(marketOc);
      if (withdrawApy <= 0n) {
        throw new ContractError(409, 'zero_collateral', '可撤回的 apyUSD 抵押品数量为零');
      }
      if (effectiveMode === 'live' && livePs) {
        if (withdrawApy > livePs.collateral) {
          throw new ContractError(409, 'invalid_deloop_amount', '撤押数量超过金库当前链上 apyUSD 抵押总量');
        }
        if (repayShares > livePs.borrowShares) {
          throw new ContractError(409, 'invalid_deloop_amount', '还债份额超过金库当前链上 borrowShares 总量');
        }
        if (pos && params.withdrawApyOverride !== undefined && activeInMode.length > 1) {
          const posRemCol = BigInt(pos.collateralApyRaw) > BigInt(pos.closedCollateralApyRaw)
            ? BigInt(pos.collateralApyRaw) - BigInt(pos.closedCollateralApyRaw)
            : 0n;
          if (withdrawApy > posRemCol) {
            throw new ContractError(409, 'invalid_deloop_amount', '撤押数量超过指定持仓剩余 apyUSD 抵押量；如需跨仓平仓请取消指定 positionId 或改用全部平仓');
          }
        }
      }

      const vaultAddr = eng.vaultAddress() ?? PREVIEW_DUMMY_VAULT;
      const opAddr = eng.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR;
      const rpc = eng.createExecutionRpc(eng.wallet, params.signal);
      const baseFeeWei = oc ? BigInt(oc.baseFeePerGasWei) : (eng.lastBlockHead?.baseFeePerGasWei ?? 0n);
      const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
      const maxGasWeiCap = BigInt(Math.round((allowUrgentGas ? Math.max(cfg.maxGasGwei, DEFAULT_EMERGENCY_MAX_GAS_GWEI) : cfg.maxGasGwei) * 1e9));
      const ethPriceUsd = eng.resolveEthPriceUsd();
      const feePlan = computeDynamicFeePlan({
        urgency: isEmergency ? 'emergency' : (isUrgent ? 'open_competitive' : 'close_calm'),
        dynamicEnabled: cfg.dynamicPriorityFee === true || isEmergency,
        staticPriorityFeeWei: staticTipWei,
        baseFeePerGasWei: baseFeeWei,
        estimatedGas: 600_000n,
        ethPriceUsd,
        maxGasWeiCap,
      });
      const clampedCloseTipWei = clampPriorityFeeForCap(feePlan.priorityFeeWei, baseFeeWei, maxGasWeiCap);
      const effectiveSlippageBps = params.maxSlippageBpsOverride ?? cfg.maxSlippageBps;
      const snapForPools = eng.getMonitorSnapshot();
      const vr18 = oc?.vaultRate18 && BigInt(oc.vaultRate18) > 0n
        ? BigInt(oc.vaultRate18)
        : (snapForPools.protocol.apyVaultRate ? BigInt(Math.round(snapForPools.protocol.apyVaultRate * 1e8)) * 10n ** 10n : 0n);
      const localPools = marketOc?.inlineLocalPools ?? (vr18 > 0n ? buildLocalCurvePoolBundle(snapForPools, vr18, marketMeta.marketKey) : null);

      const route = await quoteBestFlashLoopRoute({
        direction: 'close',
        marketKey: marketMeta.marketKey,
        amountInRaw: withdrawApy,
        vaultAddress: vaultAddr,
        operatorAddress: opAddr,
        maxSlippageBps: effectiveSlippageBps,
        routerPreference: params.routerPreference,
        allowParaswap: effectiveMode === 'live' ? marketOc?.paraswapAllowed === true : (marketOc?.paraswapAllowed ?? true),
        allowPendle: effectiveMode === 'live' ? marketOc?.pendleAllowed === true : (marketOc?.pendleAllowed ?? true),
        allowCurveNg: effectiveMode === 'live' ? marketOc?.curveNgAllowed === true : (marketOc?.curveNgAllowed ?? false),
        allowAdapter: effectiveMode === 'live' ? marketOc?.adapterAllowed === true : (marketOc?.adapterAllowed ?? false),
        adapterAddress: eng.wallet?.adapterAddress ?? null,
        localPools: localPools ?? undefined,
        directQuote: eng.directQuote,
        rpcClient: rpc,
        baseFeePerGasWei: baseFeeWei > 0n ? baseFeeWei : undefined,
        priorityFeeWei: clampedCloseTipWei,
        ethPriceUsd,
        loanTokenPriceUsd: marketMeta.requiresStrcHedge ? 1 : (snapForPools.curves.apxUsdc.spotMidPrice ?? 1),
        fetchImpl: eng.fetchImpl,
        paraswapBaseUrl: eng.paraswapBaseUrl,
        pendleBaseUrl: eng.pendleBaseUrl,
        signal: params.signal,
        now: eng.now,
      });

      if (eng.walletEpoch === deLoopWalletEpoch) {
        eng.latestQuote = {
          ok: route.ok,
          direction: 'close',
          inputAmountRaw: withdrawApy.toString(),
          selected: route.selected ? serializeCandidate(route.selected) : null,
          candidates: route.candidates.map(serializeCandidate),
          sizing: null,
          reason: route.reason,
          quotedAt: eng.now(),
        };
      }

      if (!route.ok || !route.selected || !route.selected.executable || !route.selected.routerAddress) {
        throw new ContractError(502, 'route_unavailable', `平仓白名单路由比价全部失败：${route.reason ?? '无可用白名单路由'}`);
      }
      const selected = route.selected;
      const selectedRouterAddress = selected.routerAddress!;

      const estimateLiveDeLoopDebt = (): bigint => {
        if (!livePs) return 0n;
        const snapMktForDeLoop = snapForPools.morpho.markets.find(m => lower(m.marketId) === marketMeta.marketIdLower) ?? null;
        const deLoopLastUpdateSec: bigint | number | null = oc?.inlineMorphoMarket?.lastUpdate !== undefined && oc.inlineMorphoMarket.lastUpdate > 0n
          ? oc.inlineMorphoMarket.lastUpdate
          : (snapMktForDeLoop?.lastUpdate ? Math.floor(snapMktForDeLoop.lastUpdate / 1000) : null);
        const deLoopNowSec = Math.max(Math.floor(eng.now() / 1000), oc?.blockTimestamp ? Math.floor(oc.blockTimestamp / 1000) : 0);
        const deLoopRateStr = oc?.inlineBorrowRatePerSecondWad ?? snapMktForDeLoop?.borrowRatePerSecondRaw ?? null;
        const deLoopRateWad = deLoopRateStr && /^\d+$/.test(deLoopRateStr) ? BigInt(deLoopRateStr) : null;
        const deLoopApyPct = oc?.inlineBorrowApyPct ?? (snapMktForDeLoop?.borrowApy !== null && snapMktForDeLoop?.borrowApy !== undefined ? snapMktForDeLoop.borrowApy * 100 : null);
        return estimateAccruedMorphoDebt({
          debtRaw: livePs.debt,
          lastUpdateSec: deLoopLastUpdateSec,
          nowSec: deLoopNowSec,
          borrowRatePerSecondWad: deLoopRateWad,
          borrowApyPct: deLoopApyPct,
        });
      };

      // P0 #1 / P0 #2：按真实路由产出重算还债份额，并强验 MorphoLoopVault strictlyReducedDebtAndLtv 与可选平后投影 LTV 上限，
      // 绝不发出推高 LTV 或触发 TotalLtvExceeded() 回滚的减杠杆交易！
      if (
        params.repayFromSwapProceeds
        && !effectiveCloseAll
        && livePs
        && livePs.collateral > 0n
        && livePs.debt > 0n
        && livePs.borrowShares > 0n
      ) {
        // P2-C1：用含未结应计利息的保守债务做还债份额与 LTV 校核，防止低频池长时间无交互低估债务
        const effectiveDeLoopDebt = estimateLiveDeLoopDebt();
        const topUpBudgetRaw = vs && livePs.loanBalance > 0n && vs.maxEquityTopUpPerTx > 0n
          ? (livePs.loanBalance < vs.maxEquityTopUpPerTx ? livePs.loanBalance : vs.maxEquityTopUpPerTx)
          : 0n;
        const safeFromMin = computeSafeRepaySharesFromMinOut({
          minLoanOutRaw: selected.minOutRaw,
          topUpBudgetRaw,
          debtRaw: effectiveDeLoopDebt,
          borrowSharesRaw: livePs.borrowShares,
        });
        const checkMin = verifyDeLoopPostLtvInvariant({
          beforeCollateralRaw: livePs.collateral,
          beforeDebtRaw: effectiveDeLoopDebt,
          beforeBorrowSharesRaw: livePs.borrowShares,
          withdrawCollateralRaw: withdrawApy,
          repaySharesRaw: safeFromMin.repaySharesRaw,
          ...params.postLtvGuard,
        });
        if (checkMin.ok) {
          repayShares = safeFromMin.repaySharesRaw;
        } else if (isEmergency) {
          // P0：紧急二分缩量场景（滑点容忍 200–1000 bps）：
          // 严禁直接取 0.995 * (expectedOutRaw + topUpBudgetRaw) 预先吃满补足预算导致 >50 bps 真实滑点即触发 EquityLimitExceeded()；
          // 先以 expectedOutRaw + topUpBudgetRaw 验证可行性门槛（仍拦截极端崩盘 Scenario A3），通过后按严格降 LTV 下界（份额 + 向上取整资产双不等式）
          // 叠加适度降杠杆余量（+75 bps，优先不预占 topUpBudgetRaw），把剩余 swap 空间与未动用 topUpBudgetRaw 全部留作链上真实滑点缓冲！
          const strictPlan = computeEmergencyStrictRepayShares({
            beforeCollateralRaw: livePs.collateral,
            beforeDebtRaw: effectiveDeLoopDebt,
            beforeBorrowSharesRaw: livePs.borrowShares,
            withdrawCollateralRaw: withdrawApy,
            expectedLoanOutRaw: selected.expectedOutRaw,
            topUpBudgetRaw,
            postLtvGuard: params.postLtvGuard,
          });
          if (!strictPlan.ok) {
            throw new ContractError(
              409,
              'deloop_ltv_not_reduced',
              strictPlan.reason ?? '紧急缩量路由报价不足以严格降低 LTV，已拒绝提交',
            );
          }
          repayShares = strictPlan.repaySharesRaw;
        } else {
          throw new ContractError(
            409,
            'deloop_ltv_not_reduced',
            checkMin.reason ?? '减杠杆路由报价不足以严格降低 LTV 至目标安全线以下，已拒绝提交',
          );
        }
      }

      if (effectiveMode === 'live' && isManual && !isEmergency && !params.keeperMode) {
        const effectiveDeLoopDebt = estimateLiveDeLoopDebt();
        const topUpBudgetRaw = vs && livePs && livePs.loanBalance > 0n && vs.maxEquityTopUpPerTx > 0n
          ? (livePs.loanBalance < vs.maxEquityTopUpPerTx ? livePs.loanBalance : vs.maxEquityTopUpPerTx)
          : 0n;
        if (vs && vs.minSellPrice > 0n) {
          const emergencyFloorActive = Boolean(
            livePs && vs.emergencyLtvBps > 0
            && effectiveDeLoopDebt > maxBorrowForCollateral(livePs.collateral, livePs.oraclePrice, vs.emergencyLtvBps)
            && repayShares > 0n
            && verifyDeLoopPostLtvInvariant({
              beforeCollateralRaw: livePs.collateral,
              beforeDebtRaw: effectiveDeLoopDebt,
              beforeBorrowSharesRaw: livePs.borrowShares,
              withdrawCollateralRaw: withdrawApy,
              repaySharesRaw: repayShares,
            }).ok,
          );
          const effectiveMinSell = emergencyFloorActive && vs.emergencyMinSellPrice > 0n ? vs.emergencyMinSellPrice : vs.minSellPrice;
          const worstSellPrice1e8 = computeSellPrice1e8(selected.minOutRaw, withdrawApy, loanDec);
          if (worstSellPrice1e8 === null || worstSellPrice1e8 < effectiveMinSell) {
            const worstStr = worstSellPrice1e8 !== null ? (Number(worstSellPrice1e8) / 1e8).toFixed(6) : '-';
            const minStr = (Number(effectiveMinSell) / 1e8).toFixed(6);
            throw new ContractError(
              409,
              'price_below_vault_min_sell',
              `平仓最坏卖价 ${worstStr} ${marketMeta.loanSymbol}/apyUSD 低于金库链上 ${emergencyFloorActive ? 'emergencyMinSellPrice' : 'minSellPrice'} 护栏 ${minStr}（若确认按市价平仓试单，请先由冷钱包调整 GuardConfig 或改用冷钱包 ownerDeLoop）`,
            );
          }
        }
        if (livePs && effectiveDeLoopDebt > 0n && livePs.borrowShares > 0n) {
          const repayAssetsEst = (effectiveDeLoopDebt * repayShares + livePs.borrowShares - 1n) / livePs.borrowShares;
          if (repayAssetsEst > selected.expectedOutRaw + topUpBudgetRaw) {
            throw new ContractError(
              409,
              'deloop_topup_insufficient',
              `预计还债 ${scaleBigInt(repayAssetsEst, loanDec, 2)} ${marketMeta.loanSymbol} 超过平仓卖出预计所得与金库补足上限（${scaleBigInt(selected.expectedOutRaw + topUpBudgetRaw, loanDec, 2)}）`,
            );
          }
          if (!effectiveCloseAll && !params.repayFromSwapProceeds) {
            const remCol = livePs.collateral > withdrawApy ? livePs.collateral - withdrawApy : 0n;
            const isFullClear = remCol === 0n && repayShares >= livePs.borrowShares;
            if (!isFullClear) {
              if (remCol === 0n && repayShares < livePs.borrowShares) {
                throw new ContractError(
                  409,
                  'deloop_post_ltv_exceeded',
                  '全额撤押必须同时归还全部借债份额（零抵押不可遗留债务），请将还债份额设为全部 borrowShares 或改用全部平仓',
                );
              }
              const inv = verifyDeLoopPostLtvInvariant({
                beforeCollateralRaw: livePs.collateral,
                beforeDebtRaw: effectiveDeLoopDebt,
                beforeBorrowSharesRaw: livePs.borrowShares,
                withdrawCollateralRaw: withdrawApy,
                repaySharesRaw: repayShares,
              });
              const remDebt = inv.afterDebtRaw;
              const beforeLtvBps = morphoLtvBps(effectiveDeLoopDebt, livePs.collateral, livePs.oraclePrice);
              const afterLtvBps = morphoLtvBps(remDebt, remCol, livePs.oraclePrice);
              if (vs && beforeLtvBps <= vs.maxLtvBps && afterLtvBps > vs.maxLtvBps) {
                throw new ContractError(
                  409,
                  'deloop_post_ltv_exceeded',
                  `部分平仓后预计 LTV ${(afterLtvBps / 100).toFixed(2)}% 超过金库上限 ${(vs.maxLtvBps / 100).toFixed(2)}%（链上将回滚 TotalLtvExceeded），请提高还债份额或改用全部平仓`,
                );
              }
              if (vs && beforeLtvBps > vs.maxLtvBps && !inv.ok) {
                throw new ContractError(409, 'deloop_ltv_not_reduced', inv.reason ?? '当前 LTV 已超金库上限，部分平仓必须严格降低债务与 LTV');
              }
            }
          }
        }
      }

      if (effectiveMode === 'observe') {
        const nowMs = eng.now();
        const txId = randomUUID();
        const simTxHash = `0x${createHash('sha256').update(`obs-deloop-${txId}-${nowMs}`).digest('hex')}`;
        const apyOutNum = scaleBigInt(withdrawApy, APYX_DECIMALS.apyUsd, 6);
        const totalTargetDebt = targetPositions.reduce((sum, tp) => sum + tp.debtUsdc, 0);
        const txRec: FlashLoopTxRecord = {
          id: txId,
          kind: 'deloop',
          mode: 'observe',
          positionId: effectiveCloseAll ? null : (pos?.id ?? null),
          status: 'confirmed',
          finalityState: 'finalized',
          finalizedBlockHash: null,
          replacementTxHash: null,
          txHash: simTxHash,
          nonce: 0,
          targetBlock: params.blockNumber + 1,
          blockNumber: params.blockNumber + 1,
          blockHash: null,
          submitMode: cfg.submitMode,
          routerMode: selected.routerMode,
          builderSummaryJson: JSON.stringify([{ endpointLabel: 'observe-sim', accepted: true, route: selected.routerMode }]),
          gasUsed: selected.estimatedGas?.toString() ?? '700000',
          effectiveGasPriceWei: null,
          feeEth: null,
          equityUsdc: null,
          debtDeltaUsdc: targetPositions.length > 0 ? -Math.round(totalTargetDebt * 100) / 100 : null,
          apyDelta: -apyOutNum,
          walletAddress: eng.vaultAddress(),
          operatorAddress: eng.operatorAddress(),
          deadlineBlock: params.blockNumber + cfg.blockDeadlineOffset,
          contextJson: null,
          error: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        eng.store.insertTx(txRec);
        const remCols = targetPositions.map(tp => {
          const rem = BigInt(tp.collateralApyRaw) - BigInt(tp.closedCollateralApyRaw);
          return rem > 0n ? rem : 0n;
        });
        const totalRemCol = remCols.reduce((a, b) => a + b, 0n);
        let usedSwap = 0n;
        for (let i = 0; i < targetPositions.length; i++) {
          const tp = targetPositions[i]!;
          const allocSwap = i === targetPositions.length - 1
            ? selected.expectedOutRaw - usedSwap
            : (totalRemCol > 0n ? (selected.expectedOutRaw * remCols[i]!) / totalRemCol : selected.expectedOutRaw / BigInt(targetPositions.length));
          usedSwap += allocSwap;
          const netShort = sub(tp.hedgeQty, tp.unwoundHedgeQty);
          if (cmp(netShort, '0') > 0) {
            await eng.hedger.unwindTo(tp.id, tp.hedgeQty, cfg, params.signal, eng.getMonitorSnapshot().strc.markPrice, isUrgent);
          }
          const latest = eng.store.getPosition(tp.id)!;
          const usdcOutNum = scaleBigInt(allocSwap, loanDec, 2);
          const onchainPnl = usdcOutNum - latest.debtUsdc - latest.equityUsdc;
          const hedgePnl = eng.computeHedgePnlUsdc(latest);
          eng.store.updatePosition({
            ...latest,
            status: 'closed',
            closedCollateralApyRaw: latest.collateralApyRaw,
            repaidDebtUsdcRaw: latest.debtUsdcRaw,
            closeTxHash: simTxHash,
            realizedPnlUsdc: Math.round((onchainPnl + hedgePnl - latest.hedgeFeeUsdc) * 100) / 100,
            closedAt: eng.now(),
            updatedAt: eng.now(),
          });
        }
        return txRec;
      }

      // 实盘单块 executeDeLoop（Morpho onMorphoRepay 零闪电贷，100% 利用率也可平仓）
      if (!eng.wallet) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库热钱包');
      const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
      if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包文件已吊销（L207）');
      if (vs && !vs.allowOperatorDeLoop) {
        throw new ContractError(409, 'operator_deloop_disabled', '金库链上已关闭 allowOperatorDeLoop，请改用冷钱包 ownerDeLoop');
      }
      if (vs?.paused) {
        throw new ContractError(409, 'vault_paused', '金库链上处于暂停状态，Operator 无法平仓，请改用冷钱包 ownerDeLoop');
      }

      const liveRpc = eng.createExecutionRpc(liveWallet, params.signal);
      // P1-D12：仅在 !oc.error && oc.codeVerified 时采信 oc.blockNumber，防异常越界快照把截止块推至不可达远未来
      const trustedOcBlock = oc && !oc.error && oc.codeVerified && oc.blockNumber > 0 ? oc.blockNumber : 0;
      const knownLatest = Math.max(params.blockNumber, eng.lastBlockNumber ?? 0, trustedOcBlock);
      const freshLatest = knownLatest > 0 ? knownLatest : await eng.readFreshLatestBlockNumber(liveRpc, params.blockNumber);
      let initialTargetBlock = freshLatest + 1;
      const deadlineOffset = allowUrgentGas ? Math.max(cfg.blockDeadlineOffset, 4) : cfg.blockDeadlineOffset;
      let deadlineBlock = BigInt(initialTargetBlock + deadlineOffset - 1);
      const deLoopPlanOptions = {
        maxGasGwei: allowUrgentGas ? Math.max(cfg.maxGasGwei, DEFAULT_EMERGENCY_MAX_GAS_GWEI) : cfg.maxGasGwei,
        ...(allowUrgentGas ? { urgentGas: true } : {}),
        priorityFeeGwei: cfg.priorityFeeGwei,
        maxDeadlineOffset: Math.max(deadlineOffset + 2, 12),
        // P0-5：透传 options.dynamicFee 走 planFlashLoopOperatorTx 实时 eth_maxPriorityFeePerGas（紧急路径恒启用 emergency 动态费）
        ...(isEmergency
          ? {
            dynamicFee: {
              urgency: 'emergency' as const,
              dynamicEnabled: true,
              staticPriorityFeeWei: staticTipWei,
              ethPriceUsd,
            },
          }
          : (cfg.dynamicPriorityFee === true
            ? {
              dynamicFee: {
                urgency: (isUrgent ? 'open_competitive' : 'close_calm') as 'open_competitive' | 'close_calm',
                dynamicEnabled: true,
                staticPriorityFeeWei: staticTipWei,
                ethPriceUsd,
              },
            }
            : {})),
      };
      const buildDeLoopPlan = (dlBlock: bigint) => planFlashLoopOperatorTx(
        liveRpc,
        flashLoopVaultAddress(liveWallet),
        flashLoopOperatorAddress(liveWallet),
        flashLoopExpectedCodeHash(liveWallet),
        {
          kind: 'execute_de_loop',
          params: {
            repayShares,
            withdrawCollateral: withdrawApy,
            minLoanOut: selected.minOutRaw,
            router: selectedRouterAddress,
            routerData: selected.routerData,
            deadlineBlock: dlBlock,
          },
          emergency: isEmergency,
        },
        deLoopPlanOptions,
      );
      let plan;
      try {
        plan = await buildDeLoopPlan(deadlineBlock);
      } catch (err) {
        if (err instanceof ContractError && err.code === 'deadline_block_too_far') {
          eng.onAlert?.('apyx-fault', `【Apyx 循环贷截止块异常】平仓规划已拦截：${err.message}`);
          eng.lastBlockNumber = null;
          eng.lastBlockHead = null;
          eng.lastConsumedBlockHeadHash = null;
          eng.pendingBlockNumber = null;
          eng.watcher?.resetHighWatermark(eng.lastVerifiedHttpBlock?.blockNumber ?? null, eng.now());
          if (isEmergency || isUrgent || params.manual === true) {
            // L084 / L219：紧急降杠杆、休市降杠杆与人工平仓绝不能被污染的缓存块高阻塞；立即清空缓存按 HTTP 实时块重算并重试一次
            eng.log(`平仓（${isEmergency ? '紧急降杠杆' : isUrgent ? '休市/急迫降杠杆' : '人工平仓'}）遭遇截止块过远，重置缓存块高并按 HTTP 最新块重试：${err.message}`);
            const healedLatest = await eng.readFreshLatestBlockNumber(liveRpc, 0, true);
            if (healedLatest > 0) {
              if (eng.lastVerifiedHttpBlock && eng.lastVerifiedHttpBlock.blockNumber - healedLatest > MAX_RPC_HEAD_JUMP_BLOCKS) {
                eng.syncHealedWatermark(healedLatest, eng.now());
              } else if (eng.onchainStatus && eng.onchainStatus.blockNumber - healedLatest > MAX_RPC_HEAD_JUMP_BLOCKS) {
                eng.syncHealedWatermark(healedLatest, eng.now());
              }
              initialTargetBlock = healedLatest + 1;
              deadlineBlock = BigInt(initialTargetBlock + deadlineOffset - 1);
              plan = await buildDeLoopPlan(deadlineBlock);
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
      if (plan.blockNumber >= Number(deadlineBlock)) {
        throw new ContractError(409, 'block_advanced', `平仓规划期间区块已推进至 #${plan.blockNumber}，已达截止块 #${deadlineBlock}，中止防无效打包`);
      }

      if (params.ratioPreview) {
        // /state 只展示缓存。报价和模拟也可能跨块，在最后一次网络等待后复核原比例意图。
        const fresh = await eng.readWalletOnchainSnapshotReadOnly(params.signal);
        if (!fresh.status || fresh.error || fresh.status.error || fresh.status.blockNumber < plan.blockNumber) {
          throw new ContractError(502, 'rpc_unavailable', '签名前无法核对最新比例平仓快照，请重新预检');
        }
        if (fresh.status.blockNumber >= Number(deadlineBlock)) {
          throw new ContractError(409, 'block_advanced', '复核期间已达截止块，取消比例平仓');
        }
        verifyRatioPreview(fresh.status);
      }
      // P0-1 / P0-3 / P1-B（L207 / L202 / L089 / 红线 #4）：平仓规划网络 await 完成后、签名前同步复核磁盘热钱包、运行态与安全校验
      if (eng.closed || eng.draining || params.signal.aborted) {
        throw new ContractError(409, 'engine_stopped', '服务正在停机或请求已中止，取消本次实盘平仓签名');
      }
      if (!eng.wallet || eng.walletEpoch !== deLoopWalletEpoch || !eng.ensureWalletOnDisk(eng.wallet)) {
        throw new ContractError(409, 'wallet_revoked', '平仓规划期间磁盘热钱包已吊销或更换（L207），已拦截签名');
      }
      if (params.keeperMode) {
        const guard = checkKeeperSigningAllowed(eng, deLoopWalletEpoch);
        if (!guard.ok) {
          throw new ContractError(409, guard.code, `Keeper 平仓规划期间安全态或运行态变更，已拦截签名（${guard.reason}）`);
        }
      } else if (params.manual === false) {
        if (eng.configState.revision !== configRevAtStart) {
          throw new ContractError(409, 'config_changed', '自动平仓规划期间风控参数已修订（L089），已取消本次签名');
        }
        if (eng.controlEpoch !== params.expectedEpoch || eng.sessionId !== params.expectedSessionId || eng.status !== 'running' || eng.mode !== 'live') {
          throw new ContractError(409, 'session_changed', '自动平仓规划期间会话状态已变更或已停机（L202），已取消本次签名');
        }
      }

      const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
      const nowMs = eng.now();
      const txId = randomUUID();
      const targetBlock = Math.max(initialTargetBlock, plan.blockNumber + 1);
      const desiredSpan = params.blockSpanOverride ?? 2;
      const bundleSpan = cfg.submitMode === 'bundle'
        ? Math.max(1, Math.min(desiredSpan, Number(deadlineBlock) - targetBlock + 1))
        : 1;
      const targetIds = targetPositions.map(p => p.id);
      const txCtx: DeLoopTxContext = {
        kind: 'deloop',
        positionId: effectiveCloseAll ? null : (pos?.id ?? null),
        targetPositionIds: targetIds,
        closeAll: effectiveCloseAll,
        urgent: isUrgent,
        repaySharesRaw: repayShares.toString(),
        withdrawApyRaw: withdrawApy.toString(),
        minUsdcOutRaw: selected.minOutRaw.toString(),
        routerMode: selected.routerMode,
        routerAddress: selectedRouterAddress,
        enableBinanceHedge: eng.hedgeActiveForCurrentConfig(effectiveMode),
        marketId: marketMeta.marketIdLower,
        loanDecimals: loanDec,
        ...(cfg.submitMode === 'bundle' ? { bundleEndBlock: targetBlock + bundleSpan - 1 } : {}),
        preCollateralApyRaw: (ps?.collateral ?? 0n).toString(),
        preDebtUsdcRaw: (ps?.debt ?? 0n).toString(),
        preBorrowSharesRaw: (ps?.borrowShares ?? 0n).toString(),
      };
      const txRec: FlashLoopTxRecord = {
        id: txId,
        kind: 'deloop',
        mode: 'live',
        positionId: effectiveCloseAll ? null : (pos?.id ?? null),
        status: 'inflight',
        finalityState: 'pending',
        finalizedBlockHash: null,
        replacementTxHash: null,
        txHash: signed.hash,
        nonce: signed.nonce,
        targetBlock,
        blockNumber: null,
        blockHash: null,
        submitMode: cfg.submitMode,
        routerMode: selected.routerMode,
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: null,
        debtDeltaUsdc: null,
        apyDelta: -scaleBigInt(withdrawApy, APYX_DECIMALS.apyUsd, 6),
        walletAddress: flashLoopVaultAddress(liveWallet),
        operatorAddress: flashLoopOperatorAddress(liveWallet),
        deadlineBlock: Number(deadlineBlock),
        contextJson: JSON.stringify(txCtx),
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      // L095 / L212 + P0-2：发单前同步落盘并将全部目标仓位原子切入 unwinding
      eng.store.tx(() => {
        const currentPositions = eng.store.listActivePositions('live').filter(p => eng.positionBelongsToMarket(p, vaultAddr, marketMeta.marketIdLower));
        const currentById = new Map(currentPositions.map(p => [p.id, p]));
        if (currentById.size !== activeInMode.length || activeInMode.some(p => !currentById.has(p.id))) {
          throw new ContractError(409, 'position_changed', '平仓报价期间金库持仓已变，请重新计算撤押和还债数量');
        }
        eng.store.insertTx(txRec);
        for (const tp of targetPositions) {
          const current = currentById.get(tp.id)!;
          if (current.collateralApyRaw !== tp.collateralApyRaw || current.closedCollateralApyRaw !== tp.closedCollateralApyRaw
            || current.borrowSharesRaw !== tp.borrowSharesRaw) {
            throw new ContractError(409, 'position_changed', '平仓报价期间抵押或债务份额已变，请重新计算平仓数量');
          }
          if (current.status === 'hedged') {
            eng.store.updatePosition({ ...current, status: 'unwinding', updatedAt: nowMs });
          }
        }
      });
      params.markDispatched?.();
      eng.onWakeFeed?.();

      const submitRes = await submitFlashLoopTransaction({
        rawTx: signed.raw,
        txHash: signed.hash,
        nonce: signed.nonce,
        targetBlockNumber: targetBlock,
        submitMode: cfg.submitMode,
        builderEndpoints: cfg.builderEndpoints,
        identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
        fallbackRpc: cfg.submitMode === 'public_rpc' ? liveRpc : undefined,
        blockSpan: bundleSpan,
        fetchImpl: eng.fetchImpl,
        signal: params.signal,
        now: eng.now,
      });

      const outcome = eng.recordSubmitOutcome({
        txRec,
        submitRes,
        rejectedErrorFallback: '所有提交通道均确定性拒绝平仓交易（未滑落公开内存池）',
        unknownErrorFallback: '平仓投递通道超时或结果不确定，已保留在途状态等待链上权威对账',
        revertDeloopTargets: true,
      });
      if (outcome.rejected) {
        eng.lastError = outcome.finalTx.error;
        throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '平仓通道全部拒绝');
      }
      if (outcome.alreadySettled) {
        eng.log(`平仓交易 ${signed.hash.slice(0, 12)} 在投递返回前已由链上对账结清为 ${outcome.finalTx.status}，仅补记通道摘要（L089）`);
        return outcome.finalTx;
      }
      if (!submitRes.ok) {
        eng.lastError = outcome.finalTx.error;
        eng.log(`平仓交易 ${signed.hash.slice(0, 12)} 投递结果不确定（保留 inflight 与 unwinding）：${outcome.finalTx.error}`);
        eng.onAlert?.('apyx-fault', `【Apyx 循环贷平仓投递结果不确定】交易 ${signed.hash.slice(0, 12)} 已保留在途等待链上核对：${outcome.finalTx.error}`);
        return outcome.finalTx;
      }

      eng.onAlert?.(
        'apyx-progress',
        `【Apyx 循环贷平仓已投递】${params.reason}，路由 ${selected.routerMode}，撤押 ${scaleBigInt(withdrawApy, 18, 4)} apyUSD，受理通道 ${submitRes.acceptedCount}/${submitRes.attemptedCount}`,
      );
      return outcome.finalTx;
    } catch (error) {
      const errorCode = error instanceof ContractError ? error.code : 'unknown_error';
      params.onErrorCode?.(errorCode);
      eng.lastError = sanitizeFlashLoopError(error);
      if (params.throwOnError) throw error;
      eng.log(`自动平仓失败：${eng.lastError}`);
      return null;
    }
  });
}

/** P0-4：使用金库闲置 loanToken 调用 MorphoLoopVault v2 operatorRepay（零滑点、零路由依赖直接降债）。 */
export async function executeOperatorRepayInternal(eng: FlashLoopEngineHost, params: {
  blockNumber: number;
  repayAssets: bigint;
  repayShares: bigint;
  maxAssetsIn: bigint;
  reason: string;
  signal: AbortSignal;
  keeperMode: boolean;
  expectedEpoch?: number;
  expectedSessionId?: string | null;
}): Promise<FlashLoopTxRecord | null> {
  return eng.enqueueTxWork(async () => {
    try {
      if (!eng.wallet || eng.closed || eng.draining || params.signal.aborted) return null;
      const walletEpochAtStart = eng.walletEpoch;
      if (params.keeperMode) {
        if (!checkKeeperSigningAllowed(eng, walletEpochAtStart, { requireDeLoop: false }).ok) return null;
      } else if (eng.controlEpoch !== params.expectedEpoch || eng.sessionId !== params.expectedSessionId || eng.status !== 'running' || eng.mode !== 'live') {
        return null;
      }
      const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
      if (!liveWallet) return null;
      const vaultAddr = flashLoopVaultAddress(liveWallet);
      const opAddr = flashLoopOperatorAddress(liveWallet);
      if (reduceRiskBlockingTxs(eng, 'live', vaultAddr, opAddr).length > 0) return null;

      const oc = eng.onchainStatus;
      const vs = oc?.vaultState ?? null;
      const ps = oc?.positionState ?? null;
      if (!vs || !ps || vs.paused || ps.debt <= 0n || ps.loanBalance <= 0n) return null;

      const cfg = eng.configState.config;
      const marketMeta = eng.activeMarketMeta('live');
      const liveRpc = eng.createExecutionRpc(liveWallet, params.signal);
      const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));

      const plan = await planFlashLoopOperatorTx(
        liveRpc,
        vaultAddr,
        opAddr,
        flashLoopExpectedCodeHash(liveWallet),
        {
          kind: 'operator_repay',
          params: {
            repayAssets: params.repayAssets,
            repayShares: params.repayShares,
            maxAssetsIn: params.maxAssetsIn,
          },
          emergency: true,
        },
        {
          maxGasGwei: cfg.maxGasGwei,
          urgentGas: true,
          priorityFeeGwei: cfg.priorityFeeGwei,
          // P0-5：紧急直还恒透传 options.dynamicFee 走实时 eth_maxPriorityFeePerGas
          dynamicFee: {
            urgency: 'emergency',
            dynamicEnabled: true,
            staticPriorityFeeWei: staticTipWei,
            ethPriceUsd: eng.resolveEthPriceUsd(),
          },
        },
      );
      if (eng.closed || eng.draining || params.signal.aborted) return null;
      if (!eng.wallet || eng.walletEpoch !== walletEpochAtStart || !eng.ensureWalletOnDisk(eng.wallet)) return null;
      // P0-3 / L202 / 红线 #4：planFlashLoopOperatorTx await 完成后签名前同步复核运行态、熔断级别与链上安全态
      if (params.keeperMode) {
        if (!checkKeeperSigningAllowed(eng, walletEpochAtStart, { requireDeLoop: false }).ok) return null;
      } else if (eng.controlEpoch !== params.expectedEpoch || eng.sessionId !== params.expectedSessionId || eng.status !== 'running' || eng.mode !== 'live') {
        return null;
      }

      const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
      const nowMs = eng.now();
      const targetBlock = plan.blockNumber + 1;
      const repayBundleSpan = cfg.submitMode === 'bundle' ? 5 : 1;
      const txCtx: OperatorRepayTxContext = {
        kind: 'operator_repay',
        repayAssetsRaw: params.repayAssets.toString(),
        repaySharesRaw: params.repayShares.toString(),
        maxAssetsInRaw: params.maxAssetsIn.toString(),
        marketId: marketMeta.marketIdLower,
        loanDecimals: marketMeta.loanDecimals,
        ...(cfg.submitMode === 'bundle' ? { bundleEndBlock: targetBlock + repayBundleSpan - 1 } : {}),
        preDebtUsdcRaw: ps.debt.toString(),
        preBorrowSharesRaw: ps.borrowShares.toString(),
        maxFeePerGasWei: plan.maxFeePerGas,
        maxPriorityFeePerGasWei: plan.maxPriorityFeePerGas,
      };
      const txRec: FlashLoopTxRecord = {
        id: randomUUID(),
        kind: 'operator_repay',
        mode: 'live',
        positionId: null,
        status: 'inflight',
        finalityState: 'pending',
        finalizedBlockHash: null,
        replacementTxHash: null,
        txHash: signed.hash,
        nonce: signed.nonce,
        targetBlock,
        blockNumber: null,
        blockHash: null,
        submitMode: cfg.submitMode,
        routerMode: null,
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: null,
        debtDeltaUsdc: params.repayAssets > 0n ? -scaleBigInt(params.repayAssets, marketMeta.loanDecimals, 2) : null,
        apyDelta: null,
        walletAddress: vaultAddr,
        operatorAddress: opAddr,
        deadlineBlock: null,
        contextJson: JSON.stringify(txCtx),
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      eng.store.tx(() => {
        eng.store.insertTx(txRec);
      });

      const submitRes = await submitFlashLoopTransaction({
        rawTx: signed.raw,
        txHash: signed.hash,
        nonce: signed.nonce,
        targetBlockNumber: targetBlock,
        submitMode: cfg.submitMode,
        builderEndpoints: cfg.builderEndpoints,
        identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
        fallbackRpc: cfg.submitMode === 'public_rpc' ? liveRpc : undefined,
        blockSpan: repayBundleSpan,
        fetchImpl: eng.fetchImpl,
        signal: params.signal,
        now: eng.now,
      });
      const outcome = eng.recordSubmitOutcome({
        txRec,
        submitRes,
        rejectedErrorFallback: 'operatorRepay 被全部通道确定性拒绝',
        unknownErrorFallback: 'operatorRepay 投递结果不确定，已保留在途等待链上核对',
        revertDeloopTargets: false,
      });
      if (outcome.rejected) return null;
      eng.onAlert?.(
        'apyx-progress',
        `【Apyx 循环贷零滑点直还已投递】${params.reason}，交易 ${signed.hash.slice(0, 12)}，受理通道 ${submitRes.acceptedCount}/${submitRes.attemptedCount}`,
      );
      return outcome.finalTx;
    } catch (error) {
      eng.log(`零滑点 operatorRepay 未执行，将回落二分缩量平仓：${sanitizeFlashLoopError(error)}`);
      return null;
    }
  });
}

// ---- Canonical Receipt Reconciliation (L054 / L089 / L095 / L212 / L213) ----

/**
 * P0-1 (L089)：发单后事务重读 fl_txs，绝不拿发单前旧快照覆写已被并发对账结清的交易状态或回执字段；
 * 仅当库内仍为 inflight/prepared 且全部通道确定性拒收（或零发送）时才回退 rejected 并回滚 unwinding 目标仓。
 */
export function recordSubmitOutcome(eng: FlashLoopEngineHost, params: {
  txRec: FlashLoopTxRecord;
  submitRes: SubmitFlashLoopTxResult;
  rejectedErrorFallback: string;
  unknownErrorFallback: string;
  revertDeloopTargets: boolean;
}): { finalTx: FlashLoopTxRecord; rejected: boolean; alreadySettled: boolean } {
  const { txRec, submitRes, rejectedErrorFallback, unknownErrorFallback, revertDeloopTargets } = params;
  const summaryJson = JSON.stringify(submitRes.results);
  const nowMs = eng.now();
  return eng.store.tx(() => {
    const fresh = eng.store.getTx(txRec.id);
    if (!fresh) {
      return { finalTx: txRec, rejected: false, alreadySettled: true };
    }
    if (fresh.status !== 'inflight' && fresh.status !== 'prepared') {
      const merged: FlashLoopTxRecord = {
        ...fresh,
        builderSummaryJson: summaryJson,
        updatedAt: nowMs,
      };
      eng.store.updateTx(merged);
      return { finalTx: merged, rejected: false, alreadySettled: true };
    }
    if (submitRes.ok) {
      const sent: FlashLoopTxRecord = {
        ...fresh,
        builderSummaryJson: summaryJson,
        updatedAt: nowMs,
      };
      eng.store.updateTx(sent);
      return { finalTx: sent, rejected: false, alreadySettled: false };
    }
    // P1 #1（wallet-infra 契约）：任一端点出现超时/断连/unknown 等不确定结果时，严禁按 rejected 丢弃交易，
    // 必须保留 inflight 并持续通过链上回执与 Nonce 对账收敛（仅当未发送或全部已尝试通道均确定性拒收且零不确定时才可标 rejected）
    const canSafelyReject = submitRes.notSent || (
      submitRes.outcome === 'rejected'
      && submitRes.allDeterministicRejected
      && !submitRes.hasUnknownOutcome
    );
    if (canSafelyReject) {
      const failed: FlashLoopTxRecord = {
        ...fresh,
        status: 'rejected',
        builderSummaryJson: summaryJson,
        error: submitRes.error ?? rejectedErrorFallback,
        updatedAt: nowMs,
      };
      eng.store.updateTx(failed);
      if (revertDeloopTargets) {
        eng.revertUnwindingTargets(failed, nowMs);
      }
      return { finalTx: failed, rejected: true, alreadySettled: false };
    }
    const uncertain: FlashLoopTxRecord = {
      ...fresh,
      status: 'inflight',
      builderSummaryJson: summaryJson,
      error: submitRes.error ?? unknownErrorFallback,
      updatedAt: nowMs,
    };
    eng.store.updateTx(uncertain);
    return { finalTx: uncertain, rejected: false, alreadySettled: false };
  });
}

export function deloopTxTargetsPosition(eng: FlashLoopEngineHost, tx: FlashLoopTxRecord, positionId: string): boolean {
  if (tx.kind !== 'deloop') return false;
  if (tx.positionId === positionId || tx.positionId === null) return true;
  if (tx.contextJson) {
    try {
      const ctx = JSON.parse(tx.contextJson) as Partial<DeLoopTxContext>;
      if (ctx.closeAll || ctx.targetPositionIds?.includes(positionId)) return true;
    } catch {
      // ignore malformed legacy contextJson
    }
  }
  return false;
}

export function revertUnwindingTargets(eng: FlashLoopEngineHost, tx: FlashLoopTxRecord, nowMs: number): void {
  if (tx.kind !== 'deloop') return;
  const ids = new Set<string>();
  if (tx.positionId) ids.add(tx.positionId);
  if (tx.contextJson) {
    try {
      const ctx = JSON.parse(tx.contextJson) as Partial<DeLoopTxContext>;
      if (Array.isArray(ctx.targetPositionIds)) {
        for (const pid of ctx.targetPositionIds) {
          if (typeof pid === 'string' && pid) ids.add(pid);
        }
      }
      if (ctx.closeAll && ids.size === 0) {
        for (const p of eng.store.listActivePositions('live')) {
          if (p.status === 'unwinding') ids.add(p.id);
        }
      }
    } catch {
      // ignore
    }
  }
  // P1-D7：先尝试按最新已终局状态结仓，仅在仍为 unwinding、未全平、late_open_sale 与未结对冲为空且无其他在途 deloop 时回退 'hedged'
  const otherDeloops = [...eng.store.listPendingExecTxs(), ...eng.store.listTipConfirmedTxs()]
    .filter(other => other.id !== tx.id && other.kind === 'deloop');
  for (const pid of ids) {
    eng.tryFinalizePosition(pid, false);
    const pos = eng.store.getPosition(pid);
    if (!pos || pos.status !== 'unwinding') continue;
    if (BigInt(pos.closedCollateralApyRaw) >= BigInt(pos.collateralApyRaw)) continue;
    if (eng.store.getMeta(`late_open_sale:${pid}`) !== null) continue;
    if (eng.store.listUnsettledHedges().some(h => h.positionId === pid)) continue;
    if (otherDeloops.some(other => other.mode === pos.mode && eng.deloopTxTargetsPosition(other, pid))) continue;
    eng.store.updatePosition({ ...pos, status: 'hedged', updatedAt: nowMs });
  }
}

/**
 * 减险路径的在途阻塞集合：链上截止块已过的在途交易（含 open，合约 DeadlineExpired 必然回滚）不再阻塞新的减险交易或急停。
 * 新交易按链上 latest nonce 签名，旧交易未上链时两者同 nonce 互斥，只会有一笔上链；旧记录由既有对账收敛为 dropped/replaced。
 * 高度只认已核实的 HTTP 区块，并多留 EXPIRED_DEADLINE_BYPASS_MARGIN_BLOCKS 块余量。开仓路径不使用本集合。
 */
export function reduceRiskBlockingTxs(
  eng: FlashLoopEngineHost,
  mode: FlashLoopMode,
  vaultAddress: string | null,
  operatorAddress: string | null,
  onchainOverride?: FlashLoopEngineHost['onchainStatus'],
): FlashLoopTxRecord[] {
  const pending = eng.store.listPendingExecTxs(mode, vaultAddress, operatorAddress);
  // 只认同一份已核实的链上快照：快照块已越过截止块，且快照里的 operator nonce 仍停在该交易的 nonce 上，
  // 说明它在截止块内没有上链，之后上链也必然回滚并占用同一 nonce；新交易取 latest nonce 时与它互斥。
  const oc = onchainOverride !== undefined ? onchainOverride : eng.onchainStatus;
  if (!oc || oc.error || !oc.codeVerified || oc.blockNumber <= 0) return pending;
  if (eng.lastVerifiedHttpBlock && oc.blockNumber > eng.lastVerifiedHttpBlock.blockNumber) return pending;
  return pending.filter(tx => !(
    tx.deadlineBlock !== null
    && oc.blockNumber > tx.deadlineBlock + EXPIRED_DEADLINE_BYPASS_MARGIN_BLOCKS
    && tx.operatorAddress !== null
    && lower(tx.operatorAddress) === lower(oc.operatorAddress)
    && oc.operatorNonce === tx.nonce
    && !txHasSeenReceipt(eng, tx)
  ));
}

/** 已见过回执、正在补全日志证据的在途交易，不论截止块都不得放行。 */
function txHasSeenReceipt(eng: FlashLoopEngineHost, tx: FlashLoopTxRecord): boolean {
  if (tx.error === pendingLoopEvidence) return true;
  if (!tx.contextJson) return false;
  try {
    return Boolean((JSON.parse(tx.contextJson) as { pendingReceipt?: unknown }).pendingReceipt);
  } catch {
    return true;
  }
}

export function clearBundleNullCounter(eng: FlashLoopEngineHost, txId: string): void {
  eng.lastFarDeadlineAlertAt.delete(txId);
  try {
    eng.store.setMeta(`bundle_null:${txId}`, null);
  } catch {
    // ignore
  }
}

export function parseBundleNullState(eng: FlashLoopEngineHost, txId: string): { count: number; lastBlock: number; lastAt: number } | null {
  const raw = eng.store.getMeta(`bundle_null:${txId}`);
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as unknown;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const rec = obj as Record<string, unknown>;
      if (typeof rec.count === 'number' && typeof rec.lastBlock === 'number' && typeof rec.lastAt === 'number') {
        return { count: rec.count, lastBlock: rec.lastBlock, lastAt: rec.lastAt };
      }
    }
  } catch {
    // legacy integer counter fallback
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return { count: n, lastBlock: 0, lastAt: 0 };
  }
  return null;
}
