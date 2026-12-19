// Apyx CoW 买单阶梯同步、退出卖单构建与批量撤单调度子模块。
import { anySignal } from '../../any-signal.mjs';
import { ContractError } from '../../contracts.ts';
import { cmp, isZero, sub } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS } from '../contracts.ts';
import { CowApiError, apyxCowApproval, verifyApyxCowOrder } from '../cow-client.ts';
import { COW_DEFAULT_APP_DATA, COW_DEFAULT_APP_DATA_HASH, COW_MAX_BATCH_CANCEL, COW_MIN_TTL_SEC, isKnownCowAppDataHash, signCowCancellations, signCowOrder, signVaultCowOrder } from '../cow-eip712.ts';
import { APYX_SHORT_TTL_SEC, APYX_VAULT_URGENT_REPRICE_BPS, computeApyFullNavUsd, computeBuyOrderAmounts, computeExitSellPricing, computeSellOrderAmounts, hedgeAccountKey, isPositionApxCleared, isTrackingCowStatus, sanitizeExecError, vaultBuyOrderSatisfiesGuard, vaultSellOrderSatisfiesGuard } from '../exec-types.ts';
import type { ApyxBaseAsset, ApyxCowOrderRecord, ApyxExecConfig, ApyxVaultTxRecord, ConservativeAnchorResult } from '../exec-types.ts';
import type { ApyxStrcRulesView } from '../hedger.ts';
import { computeKyberCommittedUsdc, isLiveKyberOrderInVault, splitTierAmounts } from '../kyber-engine.ts';
import type { ApyxSnapshotView } from '../model.ts';
import { VAULT_MAX_INVALIDATE_BATCH } from '../vault-codec.ts';
import { inspectOnchainVaultSignature, verifyCowOrphanApproval, walletExpectedOwner, walletOperatorPrivateKey, walletVaultDomain } from '../wallet.ts';
import type { ApyxOnchainVaultState, ApyxOnchainWalletState, ApyxWalletFile, VaultOperatorTxAction } from '../wallet.ts';
import type { ExecEngineHost } from './context.ts';
import { ACTIVE_TICK_MS, APX_LOWER, APY_COW_TIER_INDEX_OFFSET, APY_LOWER, COW_QUOTE_TIMEOUT_MS, COW_ROLLOVER_CANCEL_REASON, COW_UID_CANCEL_RETRY_MS, EMPTY_POST_FILL_GUARD, MAX_CONSECUTIVE_COW_ERRORS, MAX_VALID_TO_EXTRAPOLATE_SEC, USDC_LOWER, VAULT_BUMP_EPOCH_BATCH_THRESHOLD, VAULT_CANCEL_FAIL_ALERT_MS, VAULT_DRAIN_MIN_ETH_WEI, VAULT_SHORT_TTL_WINDOW_MS, automaticExitTargetRatio, canCancelProvisionalState, computeBuyLadderBudget, curveSpotPriceForAsset, isActiveProvisionalFill, isFinalizingRolloverTail, isOrderInBuyScope, orderNotionalUsdc, planBuyTier, validSaneVaultRate, vaultSigningError } from './types.ts';
import type { BuyLadderScope, PostFillWalletGuard } from './types.ts';

/** 评估已对冲持仓是否达到回归目标或最大持仓时长，自动挂出 CoW 卖单退出（halted 时仅续平 apxUSD 已清零仓位的残余裸空 L084）。 */
export async function evaluateExitPositions(eng: ExecEngineHost,
  snap: ApyxSnapshotView,
  strcBinanceBook: { bid: string; ask: string; receivedAt: number } | null,
  signal: AbortSignal,
  residualUnwindOnly = false,
): Promise<void> {
  const active = eng.store.listActivePositions().filter(p => p.status === 'hedged' || p.status === 'unwinding');
  if (active.length === 0) return;
  const cfg = eng.configState.config;
  const nowMs = eng.now();
  const maxStrcAgeMs = cfg.maxStrcStaleSec * 1000;
  const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
  const rpcFresh = snap.sources.rpc.ok && rpcAgeMs <= cfg.maxRpcStaleSec * 1000;

  for (const pos of active) {
    if (signal.aborted || eng.draining) break;
    if (isPositionApxCleared(pos)) {
      // apxUSD/apyUSD 已卖清（含 >=99.5% 残尘口径）但上次平空中断留有净空单时，按 positionId 串行互斥续平 STRC 空单
      const adlHaltReason = await eng.enqueuePositionWork(pos.id, async (): Promise<string | null> => {
        const latest = eng.store.getPosition(pos.id);
        if (!latest || latest.status === 'closed' || latest.status === 'hedging' || latest.status === 'provisional_hedging' || !isPositionApxCleared(latest)) return null;
        let adlDetected = false;
        let adlDeficit = '0';
        const netShort = sub(latest.hedgedStrcQty, latest.unwoundStrcQty);
        if (cmp(netShort, '0') > 0) {
          const unwind = await eng.hedger.unwindShort(latest.id, cfg, signal, { preferMaker: !residualUnwindOnly });
          if (unwind.adlDetected) {
            adlDetected = true;
            adlDeficit = unwind.adlDeficit ?? '0';
          }
        }
        eng.tryFinalizePosition(latest.id, false);
        // P2-31（L205）：检测到 Binance ADL 漂移截断且账本仍剩残余空单未能结仓时，立即转 attention 并停机告警
        if (adlDetected) {
          const after = eng.store.getPosition(latest.id);
          if (after && after.status !== 'closed' && after.status !== 'attention') {
            const remShort = sub(after.hedgedStrcQty, after.unwoundStrcQty);
            const minStep = eng.hedger.lastRules()?.minQty ?? '0.01';
            if (!isZero(remShort) && cmp(remShort, minStep) >= 0) {
              const reason = `残余平空过程中检测到 Binance ADL 漂移（缺口 ${adlDeficit} STRC），已平清远端可平空仓但账本仍剩 ${remShort} STRC，须人工核对`;
              eng.store.updatePosition({ ...after, status: 'attention', attentionReason: reason, updatedAt: eng.now() });
              eng.onAlert?.('apyx-fault', `【Apyx ADL 漂移待核对】持仓 ${after.id.slice(0, 8)} ${reason}`);
              return reason;
            }
          }
        }
        return null;
      });
      if (adlHaltReason) await eng.triggerHalt(adlHaltReason);
      continue;
    }
    if (residualUnwindOnly) continue;
    const posAsset: ApyxBaseAsset = pos.baseAsset ?? 'apxUSD';
    const curveSell = curveSpotPriceForAsset(snap, posAsset, 'sell');
    if (!rpcFresh || curveSell === null || curveSell <= 0) continue;

    const existingSell = eng.store.listTrackingCowOrders(pos.mode)
      .find(o => o.side === 'sell_apx' && o.positionId === pos.id);
    if (existingSell) continue;

    const strcLive = eng.resolveFreshStrcPrice(pos.mode, snap, strcBinanceBook, nowMs, maxStrcAgeMs);
    const anchor = eng.computeAnchorForSnapshot(
      snap,
      strcLive.price,
      cfg.minCappedCr,
      nowMs,
      strcLive.source === 'binance_connector',
    );

    const timedOut = nowMs - pos.openedAt >= cfg.maxHoldHours * 3_600_000;
    const anchorReady = anchor.ok && anchor.anchorCr !== null;
    const posApyRate = posAsset === 'apyUSD' ? validSaneVaultRate(snap.protocol.apyVaultRate ?? pos.entryVaultRate ?? null) : null;
    const targetAnchorNav = anchorReady
      ? (posAsset === 'apyUSD' ? (posApyRate !== null ? computeApyFullNavUsd(anchor.anchorCr!, posApyRate) : null) : anchor.anchorCr!)
      : null;
    // 实盘非紧急退场（无论美股盘中或休市）均须具备新鲜 Binance STRC 盘口，避免对冲端不可用时盲卖或盘中滞后退回高 cappedCr
    const liveStrcReady = pos.mode !== 'live' || strcLive.fresh;
    // S5 + P1-2：computeNetCarryDailyBps 返回「日净成本 bps」（正值=做空付资费/负 carry，负值=做空收资费/正 carry）；
    // 仅在负 carry（netCarryDailyBps > 0，持仓持续付资费失血）时随持有天数平滑下调退出目标，正 carry 时不提前折价卖出
    const effectiveExitTargetRatio = automaticExitTargetRatio(cfg, pos, snap, nowMs);
    const targetReached = anchorReady && targetAnchorNav !== null && targetAnchorNav > 0 && liveStrcReady
      && (curveSell / targetAnchorNav) >= effectiveExitTargetRatio;

    // 非紧急退场（含 unwinding 续挂）严格要求保守锚与实盘 Binance 盘口均就绪，否则 fail-closed 等待恢复；超时强平不受此限（L084）
    if (timedOut || (anchorReady && targetAnchorNav !== null && liveStrcReady && (pos.status === 'unwinding' || targetReached))) {
      try {
        await eng.submitExitSellOrderForPosition(pos.id, timedOut, signal, undefined, cfg);
      } catch (error) {
        eng.log(`持仓 ${pos.id.slice(0, 8)} 自动挂退出卖单失败：${sanitizeExecError(error)}`);
      }
    }
  }
}

async function fetchCowExitQuotePrice(eng: ExecEngineHost,
  actualSellRaw: bigint,
  tradeAddr: string,
  signingScheme: 'eip712' | 'eip1271',
  urgent: boolean,
  signal: AbortSignal,
  baseAsset: ApyxBaseAsset = 'apxUSD',
): Promise<number | null> {
  if (typeof eng.cow.getQuote !== 'function') return null;
  const quoteSignal = anySignal([signal], COW_QUOTE_TIMEOUT_MS);
  try {
    const quote = await eng.cow.getQuote({
      sellToken: baseAsset === 'apyUSD' ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.apxUsd,
      buyToken: APYX_CONTRACTS.usdc,
      from: tradeAddr,
      receiver: tradeAddr,
      sellAmountBeforeFee: actualSellRaw.toString(),
      signingScheme,
      priceQuality: urgent ? 'fast' : 'optimal',
      appData: COW_DEFAULT_APP_DATA,
      appDataHash: COW_DEFAULT_APP_DATA_HASH,
    }, quoteSignal);
    if (!quote) return null;
    const qSell = BigInt(quote.sellAmount);
    const qFee = quote.feeAmount ? BigInt(quote.feeAmount) : 0n;
    const qBuy = BigInt(quote.buyAmount);
    if (qSell <= 0n || qFee < 0n || qBuy <= 0n) return null;
    // P1-D26（L208）：CoW 退出卖单提交 feeAmount=0 限价单，净价须用纯 BigInt 除以 (qSell + qFee) 避免高 Gas 虚高定限
    const totalSell = qSell + qFee;
    const price1e8 = (qBuy * 10n ** 20n) / totalSell;
    const price = Number(price1e8) / 1e8;
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

export async function submitExitSellOrderForPosition(eng: ExecEngineHost,
  positionId: string,
  urgent: boolean,
  signal: AbortSignal,
  markDispatched?: () => void,
  automaticConfig?: ApyxExecConfig,
): Promise<void> {
  let adlHaltReason: string | null = null;
  await eng.enqueuePositionWork(positionId, async () => {
    const initialPos = eng.store.positionForExecution(positionId);
    if (!initialPos || initialPos.status === 'closed') {
      if (markDispatched && initialPos?.status === 'closed') {
        throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
      }
      return;
    }
    if (initialPos.status === 'hedging' || initialPos.status === 'provisional_hedging' || initialPos.status === 'provisional_hedged') {
      if (markDispatched) {
        throw new ContractError(409, 'hedging_in_progress', '该持仓正在执行 Binance 对冲或等待主网 finalized 终局，请稍后再操作');
      }
      return;
    }
    if (!await eng.checkPositionForExecution(initialPos, Boolean(markDispatched))) return;
    if (initialPos.status === 'attention') {
      if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${initialPos.status}）不可发退出卖单`);
      return;
    }
    const cfg = eng.configState.config;
    const remainingApx = BigInt(initialPos.apxQtyRaw) - BigInt(initialPos.apxSoldRaw);
    if (isPositionApxCleared(initialPos) || remainingApx <= 0n) {
      const netShort = sub(initialPos.hedgedStrcQty, initialPos.unwoundStrcQty);
      let adlDetected = false;
      let adlDeficit = '0';
      if (cmp(netShort, '0') > 0) {
        markDispatched?.();
        const unwind = await eng.hedger.unwindShort(initialPos.id, cfg, signal);
        if (unwind.adlDetected) {
          adlDetected = true;
          adlDeficit = unwind.adlDeficit ?? '0';
        }
      }
      eng.tryFinalizePosition(initialPos.id, false);
      if (adlDetected) {
        const after = eng.store.getPosition(initialPos.id);
        if (after && after.status !== 'closed' && after.status !== 'attention') {
          const remShort = sub(after.hedgedStrcQty, after.unwoundStrcQty);
          const minStep = eng.hedger.lastRules()?.minQty ?? '0.01';
          if (!isZero(remShort) && cmp(remShort, minStep) >= 0) {
            const reason = `退出平空过程中检测到 Binance ADL 漂移（缺口 ${adlDeficit} STRC），已平清远端可平空仓但账本仍剩 ${remShort} STRC，须人工核对`;
            eng.store.updatePosition({ ...after, status: 'attention', attentionReason: reason, updatedAt: eng.now() });
            eng.onAlert?.('apyx-fault', `【Apyx ADL 漂移待核对】持仓 ${after.id.slice(0, 8)} ${reason}`);
            adlHaltReason = reason;
          }
        }
      }
      return;
    }
    const existingSell = eng.store.listTrackingCowOrders(initialPos.mode)
      .find(o => o.side === 'sell_apx' && o.positionId === initialPos.id);
    if (existingSell) return;

    const maxStrcAgeMs = cfg.maxStrcStaleSec * 1000;

    if (initialPos.mode === 'observe') {
      // L100/L091：先读取最新 STRC 盘口，再同步获取监控快照与时间戳并在同一时间窗计算保守锚与底线；urgent 绑定短超时防阻塞减险（L084/L206）
      const binanceBook = await eng.readFreshStrcBook(
        maxStrcAgeMs,
        signal,
        urgent ? { timeoutMs: eng.urgentStrcTimeoutMs, fallbackLastBook: true } : undefined,
      );
      if (!markDispatched && (eng.draining || eng.closed || (eng.status !== 'running' && eng.status !== 'paused'))) {
        return;
      }
      const pos = eng.store.getPosition(positionId);
      if (!pos || pos.status === 'closed') {
        if (markDispatched && pos?.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓在挂单前已平仓结清');
        return;
      }
      if (pos.status === 'hedging' || pos.status === 'attention') {
        if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${pos.status}）不可发退出卖单`);
        return;
      }
      const remApx = BigInt(pos.apxQtyRaw) - BigInt(pos.apxSoldRaw);
      if (isPositionApxCleared(pos) || remApx <= 0n) return;
      if (eng.store.listTrackingCowOrders(pos.mode).some(o => o.side === 'sell_apx' && o.positionId === pos.id)) {
        return;
      }

      const latestCfg = eng.configState.config;
      const latestMaxStrcAgeMs = latestCfg.maxStrcStaleSec * 1000;
      const snap = eng.getMonitorSnapshot();
      const nowMs = eng.now();
      const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
      if (!snap.sources.rpc.ok || rpcAgeMs > latestCfg.maxRpcStaleSec * 1000) {
        throw new ContractError(502, 'rpc_stale', '以太坊主网监控行情未就绪或已过期，拒绝盲目挂出退出卖单');
      }
      const strcLive = eng.resolveFreshStrcPrice('observe', snap, binanceBook, nowMs, latestMaxStrcAgeMs);
      const anchor = eng.computeAnchorForSnapshot(
        snap,
        strcLive.price,
        latestCfg.minCappedCr,
        nowMs,
        strcLive.source === 'binance_connector',
      );
      const posAsset: ApyxBaseAsset = pos.baseAsset ?? 'apxUSD';
      const isApyPos = posAsset === 'apyUSD';
      const posCurveSell = curveSpotPriceForAsset(snap, posAsset, 'sell');
      if (automaticConfig && (automaticConfig !== latestCfg || (urgent && nowMs - pos.openedAt < latestCfg.maxHoldHours * 3_600_000))) return;
      const targetRatio = automaticConfig ? automaticExitTargetRatio(latestCfg, pos, snap, nowMs) : latestCfg.exitTargetRatio;
      const pricing = computeExitSellPricing({
        curveSellPrice: posCurveSell,
        urgent,
        exitTargetRatio: targetRatio,
        exitDiscountBps: latestCfg.exitDiscountBps,
        anchor,
        fallbackAnchorCr: pos.anchorCrAtEntry,
        baseAsset: posAsset,
        apyVaultRate: snap.protocol.apyVaultRate ?? pos.entryVaultRate ?? null,
      });
      if (!pricing.ok) {
        throw new ContractError(502, pricing.code, pricing.reason);
      }
      const obsApyRate = isApyPos ? validSaneVaultRate(snap.protocol.apyVaultRate ?? pos.entryVaultRate ?? null) : null;
      const navAnchor = isApyPos
        ? (obsApyRate !== null ? computeApyFullNavUsd(anchor.anchorCr!, obsApyRate) : null)
        : anchor.anchorCr!;
      if (!urgent && pos.status === 'hedged' && (!navAnchor || (posCurveSell! / navAnchor) < targetRatio)) {
        return;
      }

      const { sellAmountRaw, buyAmountRaw, effectiveLimitPrice } = computeSellOrderAmounts(remApx, pricing.sellLimitPrice);
      const nowSec = Math.floor(nowMs / 1000);
      const validTo = nowSec + latestCfg.orderTtlSec;
      markDispatched?.();
      const uid = `obs-sell-${pos.id.slice(0, 8)}-${nowMs}`;
      eng.store.tx(() => {
        eng.store.updatePosition({ ...pos, status: 'unwinding', updatedAt: nowMs });
        eng.store.insertCowOrder({
          orderUid: uid,
          mode: 'observe',
          side: 'sell_apx',
          baseAsset: posAsset,
          entryVaultRate: pos.entryVaultRate ?? snap.protocol.apyVaultRate ?? null,
          tierIndex: null,
          positionId: pos.id,
          owner: eng.tradingAddress() ?? '0x0000000000000000000000000000000000000000',
          sellToken: isApyPos ? APY_LOWER : APX_LOWER,
          buyToken: USDC_LOWER,
          sellAmountRaw: sellAmountRaw.toString(),
          buyAmountRaw: buyAmountRaw.toString(),
          executedSellRaw: '0',
          executedBuyRaw: '0',
          accountedApxRaw: '0',
          limitPriceUsd: effectiveLimitPrice,
          anchorCrAtCreate: pricing.anchorCrAtCreate,
          discountPct: null,
          validTo,
          status: 'open',
          createdAt: nowMs,
          updatedAt: nowMs,
          cancelRequestedAt: null,
          error: null,
          walletMode: 'eoa',
          vaultAddress: null,
          signingScheme: 'eip712',
          operatorAddress: null,
          vaultEpoch: null,
        });
      });
      return;
    }

    // 实盘退出卖单：核对钱包匹配、Vault 安全开关与最低卖价保护、apxUSD 余额与授权额度
    const curMode = eng.walletMode();
    const opAddr = eng.operatorAddress();
    const tradeAddr = eng.tradingAddress();
    const vaultAddr = eng.vaultAddress();
    if (!curMode || !opAddr || !tradeAddr || !eng.wallet) {
      throw new ContractError(409, 'wallet_missing', '未配置热钱包，无法挂出退出卖单');
    }
    if (initialPos.walletMode !== curMode || initialPos.tradingAddress?.toLowerCase() !== tradeAddr) {
      throw new ContractError(409, 'position_wallet_mismatch', '该持仓所属交易钱包与当前已配置钱包不一致，请切回原钱包或改用「仅平清 STRC 空单」');
    }
    const walletEpoch = eng.walletEpoch;
    // 并行刷新链上钱包/Vault 状态与 Binance STRC 盘口缩短观测时间差；urgent 绑定短超时并允许审计回落 lastBook（L084/L100/L206）
    const [walletState, binanceBook] = await Promise.all([
      eng.refreshWalletOnchainState(signal, true),
      eng.readFreshStrcBook(
        maxStrcAgeMs,
        signal,
        urgent ? { timeoutMs: eng.urgentStrcTimeoutMs, fallbackLastBook: true } : undefined,
      ),
    ]);
    await eng.hedger.readBoundAccount(signal);
    if (walletEpoch !== eng.walletEpoch) throw new ContractError(409, 'position_wallet_mismatch', '钱包配置已更新，请重新核对退出卖单');

    // L091：异步刷新链上状态与 Binance STRC 盘口后二次复核运行状态、持仓、钱包配置与在途卖单状态
    if (!markDispatched && (eng.draining || eng.closed || (eng.status !== 'running' && eng.status !== 'paused'))) {
      return;
    }
    const pos = eng.store.getPosition(positionId);
    if (!pos || pos.status === 'closed') {
      if (markDispatched) throw new ContractError(409, 'already_closed', '该持仓在挂单前已平仓结清');
      return;
    }
    if (pos.status === 'hedging' || pos.status === 'attention') {
      if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${pos.status}）不可发退出卖单`);
      return;
    }
    const issue = eng.hedger.positionExecutionIssue(pos);
    if (issue) throw new ContractError(409, issue.code, issue.reason);
    if (isPositionApxCleared(pos)) return;
    if (eng.store.listTrackingCowOrders(pos.mode).some(o => o.side === 'sell_apx' && o.positionId === pos.id)) {
      return;
    }
    if (
      !eng.wallet
      || eng.walletMode() !== curMode
      || eng.operatorAddress() !== opAddr
      || eng.tradingAddress() !== tradeAddr
      || eng.vaultAddress() !== vaultAddr
    ) {
      throw new ContractError(409, 'wallet_changed', '挂单前热钱包/金库配置已变更，已中止本次退出卖单');
    }

    if (!walletState) throw new ContractError(502, 'rpc_unavailable', '本次未能核实热钱包或金库的 apxUSD 余额与授权');
    if (eng.onchainWallet !== walletState.onchain) {
      throw new ContractError(409, 'wallet_changed', '核对账户期间钱包状态已刷新，请重新核对退出卖单');
    }

    const posAsset: ApyxBaseAsset = pos.baseAsset ?? 'apxUSD';
    const isApyPos = posAsset === 'apyUSD';
    const assetLabel = isApyPos ? 'apyUSD' : 'apxUSD';
    if (curMode === 'vault') {
      const v = walletState.vault;
      if (!v || v.error) throw new ContractError(409, 'vault_not_ready', v?.error ?? 'Vault 链上状态未就绪');
      const minHeight = eng.wallet.mode === 'vault' ? (eng.getVaultReadHistory(eng.wallet)?.height ?? 0) : 0;
      const issue = vaultSigningError(v, walletExpectedOwner(eng.wallet), walletState.onchain, eng.now(), minHeight);
      if (issue) throw issue;
      if (isApyPos) {
        if (v.vaultVersion !== 3 || !v.secondaryBaseMatches) {
          throw new ContractError(409, 'vault_v3_required', '当前金库不是支持 apyUSD 次标的的 v3 金库，请改用「仅平清 STRC 空单」');
        }
        if (!v.allowSecondarySellOrders) {
          throw new ContractError(409, 'vault_sell_disabled', 'Vault GuardConfig 当前禁止平仓卖出 apyUSD（allowSecondarySellOrders=false），请改用「仅平清 STRC 空单」或由冷钱包 Owner 开启允许卖出');
        }
        if (!v.secondaryMinSellPriceRaw || BigInt(v.secondaryMinSellPriceRaw) <= 0n) {
          throw new ContractError(409, 'vault_not_ready', 'Vault 链上 apyUSD 静态最低卖价保护参数未就绪，无法签发退出卖单');
        }
      } else {
        if (!v.allowSellOrders) {
          throw new ContractError(409, 'vault_sell_disabled', 'Vault GuardConfig 当前禁止平仓卖出 apxUSD（allowSellOrders=false），请改用「仅平清 STRC 空单」或由冷钱包 Owner 开启允许卖出');
        }
        if (v.minSellPriceRaw === null || BigInt(v.minSellPriceRaw) <= 0n) {
          throw new ContractError(409, 'vault_not_ready', 'Vault 链上静态最低卖价保护参数未就绪，无法签发退出卖单');
        }
      }
    }

    const apxBal = BigInt(isApyPos ? (walletState.onchain.apyBalanceRaw ?? '0') : walletState.onchain.apxBalanceRaw);
    const apxAllow = BigInt(isApyPos ? (walletState.onchain.apyAllowanceRaw ?? '0') : walletState.onchain.apxAllowanceRaw);
    const remainingAfterRecheck = BigInt(pos.apxQtyRaw) - BigInt(pos.apxSoldRaw);
    const actualSell = apxBal < remainingAfterRecheck ? apxBal : remainingAfterRecheck;
    if (actualSell <= 0n) {
      throw new ContractError(
        409,
        'no_apx_balance',
        curMode === 'vault'
          ? `Vault 金库 ${assetLabel} 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」`
          : `热钱包 ${assetLabel} 余额为 0，若已手动卖出请使用「仅平清 STRC 空单」`,
      );
    }
    if (actualSell < 1_000_000_000_000_000n) {
      throw new ContractError(409, 'apx_dust_too_small', `待卖出 ${assetLabel} 余额不足 0.001（微尘量），请改用「仅平清 STRC 空单」`);
    }
    if (apxAllow < actualSell) {
      throw new ContractError(
        409,
        'apx_allowance_low',
        curMode === 'vault'
          ? `Vault 金库 ${assetLabel} 对 CoW VaultRelayer 授权不足，请由冷钱包 Owner 在链上授权 ${assetLabel}`
          : `热钱包 ${assetLabel} 对 CoW VaultRelayer 授权不足，请先在「热钱包与授权」页签授权 ${assetLabel}`,
      );
    }

    // S5 + P2-3：退出卖单发单前先查 CoW quote 动态定价，回包后复核 closed/walletEpoch/仓位状态并对 quote 应用安全带
    const cowQuotePrice = await fetchCowExitQuotePrice(eng,
      actualSell,
      tradeAddr,
      curMode === 'vault' ? 'eip1271' : 'eip712',
      urgent,
      signal,
      posAsset,
    );
    if (signal.aborted || eng.closed) {
      if (markDispatched && eng.closed) throw new ContractError(503, 'stopping', '服务已关闭');
      return;
    }
    if (
      walletEpoch !== eng.walletEpoch
      || !eng.wallet
      || eng.walletMode() !== curMode
      || eng.operatorAddress() !== opAddr
      || eng.tradingAddress() !== tradeAddr
      || eng.vaultAddress() !== vaultAddr
    ) {
      throw new ContractError(409, 'wallet_changed', '获取 CoW 退出报价期间钱包或金库配置已变更，已中止本次退出卖单');
    }
    if (!markDispatched && (eng.draining || (eng.status !== 'running' && eng.status !== 'paused'))) {
      return;
    }
    const posAfterQuote = eng.store.getPosition(positionId);
    if (!posAfterQuote || posAfterQuote.status === 'closed') {
      if (markDispatched && posAfterQuote?.status === 'closed') throw new ContractError(409, 'already_closed', '获取 CoW 退出报价期间持仓已平仓结清');
      return;
    }
    if (
      posAfterQuote.status === 'hedging'
      || posAfterQuote.status === 'provisional_hedging'
      || posAfterQuote.status === 'provisional_hedged'
      || posAfterQuote.status === 'attention'
    ) {
      if (markDispatched) throw new ContractError(409, 'invalid_status', `持仓当前状态（${posAfterQuote.status}）不可发退出卖单`);
      return;
    }
    const issueAfterQuote = eng.hedger.positionExecutionIssue(posAfterQuote);
    if (issueAfterQuote) throw new ContractError(409, issueAfterQuote.code, issueAfterQuote.reason);
    if (isPositionApxCleared(posAfterQuote)) return;
    if (eng.store.listTrackingCowOrders(posAfterQuote.mode).some(o => o.side === 'sell_apx' && o.positionId === posAfterQuote.id)) {
      return;
    }
    const remAfterQuote = BigInt(posAfterQuote.apxQtyRaw) - BigInt(posAfterQuote.apxSoldRaw);
    if (remAfterQuote < actualSell) return;

    if (eng.onchainWallet !== walletState.onchain || eng.onchainVault !== walletState.vault || eng.onchainWalletError !== null) {
      throw new ContractError(409, 'wallet_changed', '获取 CoW 退出报价期间链上钱包或金库状态已更新，请按最新余额和授权重试');
    }
    if (walletState.vault && eng.wallet.mode === 'vault') {
      const issue = vaultSigningError(walletState.vault, walletExpectedOwner(eng.wallet), walletState.onchain,
        eng.now(), eng.getVaultReadHistory(eng.wallet)?.height ?? 0);
      if (issue) throw issue;
    }
    // L100：在同一时间窗校验主网监控快照与 Binance STRC 盘口，计算与触发判定同源的保守定价锚与卖单底线
    const latestCfg = eng.configState.config;
    const latestMaxStrcAgeMs = latestCfg.maxStrcStaleSec * 1000;
    const snap = eng.getMonitorSnapshot();
    const nowMs = eng.now();
    const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
    if (!snap.sources.rpc.ok || rpcAgeMs > latestCfg.maxRpcStaleSec * 1000) {
      throw new ContractError(502, 'rpc_stale', '以太坊主网监控行情未就绪或已过期，拒绝盲目挂出退出卖单');
    }
    const strcLive = eng.resolveFreshStrcPrice('live', snap, binanceBook, nowMs, latestMaxStrcAgeMs);
    // 实盘非紧急退场无论是否休市均强制要求 Binance STRC 盘口新鲜，与买单门禁一致（L100）；urgent 强平跳过此限（L084）
    if (!urgent && !strcLive.fresh) {
      throw new ContractError(
        502,
        'anchor_unavailable',
        'Binance STRCUSDT 实时盘口过期或不可用，按 fail-closed 暂停挂出非紧急退出卖单',
      );
    }
    const anchor = eng.computeAnchorForSnapshot(
      snap,
      strcLive.price,
      latestCfg.minCappedCr,
      nowMs,
      strcLive.source === 'binance_connector',
    );
    const posCurveSell = curveSpotPriceForAsset(snap, posAsset, 'sell');
    if (automaticConfig && (automaticConfig !== latestCfg || (urgent && nowMs - posAfterQuote.openedAt < latestCfg.maxHoldHours * 3_600_000))) return;
    const targetRatio = automaticConfig ? automaticExitTargetRatio(latestCfg, posAfterQuote, snap, nowMs) : latestCfg.exitTargetRatio;
    const pricing = computeExitSellPricing({
      curveSellPrice: posCurveSell,
      urgent,
      exitTargetRatio: targetRatio,
      exitDiscountBps: latestCfg.exitDiscountBps,
      anchor,
      fallbackAnchorCr: posAfterQuote.anchorCrAtEntry,
      baseAsset: posAsset,
      apyVaultRate: snap.protocol.apyVaultRate ?? posAfterQuote.entryVaultRate ?? null,
    });
    if (!pricing.ok) {
      throw new ContractError(502, pricing.code, pricing.reason);
    }
    const liveApyRate = isApyPos ? validSaneVaultRate(snap.protocol.apyVaultRate ?? posAfterQuote.entryVaultRate ?? null) : null;
    const navAnchor = isApyPos
      ? (liveApyRate !== null ? computeApyFullNavUsd(anchor.anchorCr!, liveApyRate) : null)
      : anchor.anchorCr!;
    if (!urgent && posAfterQuote.status === 'hedged' && (!navAnchor || (posCurveSell! / navAnchor) < targetRatio)) {
      return;
    }

    let finalSellLimitPrice = pricing.sellLimitPrice;
    const quoteMaxBound = isApyPos ? 3.5 : 1.05;
    const saneCowQuotePrice = cowQuotePrice !== null
      && Number.isFinite(cowQuotePrice)
      && cowQuotePrice >= 0.1
      && cowQuotePrice <= quoteMaxBound
      ? cowQuotePrice
      : null;
    if (cowQuotePrice !== null && saneCowQuotePrice === null) {
      eng.log(`忽略越界 CoW 退出报价（$${cowQuotePrice} 超出安全区间 [0.1, ${quoteMaxBound}]），回退本地定价 $${pricing.sellLimitPrice.toFixed(6)}`);
    }
    if (saneCowQuotePrice !== null) {
      // P1-D26（L084/L210）：紧急退出保留至少 60 bps 让利，非紧急退出复用 pricing.floorTarget（已含 exitDiscountBps 折让）
      const quoteDiscountBps = urgent ? Math.max(latestCfg.exitDiscountBps, 60) : latestCfg.exitDiscountBps;
      const quoteNetLimit = saneCowQuotePrice * (1 - quoteDiscountBps / 10_000);
      if (urgent) {
        // 紧急退出：若 CoW quote 优于 Curve 现货则取更高价；若略低（<=1.5%）则贴近真实成交价提高成交率
        finalSellLimitPrice = quoteNetLimit >= pricing.sellLimitPrice
          ? quoteNetLimit
          : Math.max(pricing.sellLimitPrice * 0.985, quoteNetLimit);
      } else if (anchor.ok && navAnchor !== null) {
        const floorTarget = pricing.floorTarget ?? (navAnchor * targetRatio * (1 - latestCfg.exitDiscountBps / 10_000));
        if (quoteNetLimit >= pricing.sellLimitPrice) {
          finalSellLimitPrice = quoteNetLimit;
        } else if (quoteNetLimit >= floorTarget) {
          finalSellLimitPrice = quoteNetLimit;
        } else {
          finalSellLimitPrice = Math.max(floorTarget, pricing.sellLimitPrice);
        }
      }
    }

    // 保持与 VAULT_MIN_PRICE_BOUND ($0.10) 对齐，避免 CR=$0.10 边界叠加 exitDiscountBps / 0.985 跌破 $0.10 护栏
    finalSellLimitPrice = Math.max(0.1, finalSellLimitPrice);

    let recomputed = computeSellOrderAmounts(actualSell, finalSellLimitPrice);
    if (recomputed.sellAmountRaw <= 0n || recomputed.buyAmountRaw <= 0n) {
      throw new ContractError(409, 'apx_dust_too_small', `待卖出 ${assetLabel} 金额过小无法构成有效 CoW 卖单，请改用「仅平清 STRC 空单」`);
    }
    if (curMode === 'vault') {
      const v = walletState.vault!;
      const effectiveMinSell1e8 = BigInt(isApyPos ? v.secondaryMinSellPriceRaw! : v.minSellPriceRaw!);
      if (effectiveMinSell1e8 > 0n && !vaultSellOrderSatisfiesGuard(recomputed.sellAmountRaw, recomputed.buyAmountRaw, effectiveMinSell1e8)) {
        const minBuy = (recomputed.sellAmountRaw * effectiveMinSell1e8 + 10n ** 20n - 1n) / (10n ** 20n);
        if (minBuy > recomputed.buyAmountRaw && minBuy - recomputed.buyAmountRaw <= (recomputed.buyAmountRaw / 10_000n) + 1n) {
          recomputed = {
            sellAmountRaw: recomputed.sellAmountRaw,
            buyAmountRaw: minBuy,
            effectiveLimitPrice: Number((minBuy * 10n ** 20n) / recomputed.sellAmountRaw) / 1e8,
          };
        } else {
          throw new ContractError(
            409,
            'vault_min_sell_blocked',
            `退出卖价 $${recomputed.effectiveLimitPrice.toFixed(6)} 低于 Vault 最低卖价保护线（${assetLabel}）$${(Number(effectiveMinSell1e8) / 1e8).toFixed(4)}，请等待价差修复或改用「仅平清 STRC 空单」`,
          );
        }
      }
    }

    const nowSec = Math.floor(nowMs / 1000);
    const sellWindow = eng.computeOrderWindowSec(
      nowSec,
      latestCfg,
      walletState.vault,
      walletState.onchain,
    );
    if (sellWindow.invalidReason) {
      throw new ContractError(409, 'order_window_invalid', sellWindow.invalidReason);
    }
    const liveValidTo = sellWindow.validTo;
    const diskWallet = eng.requireActiveWalletOnDisk();
    const opKey = walletOperatorPrivateKey(diskWallet);
    const sellVaultDomain = curMode === 'vault' ? walletVaultDomain(diskWallet)! : null;
    const sellTokenAddr = isApyPos ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.apxUsd;
    let signed: ReturnType<typeof signVaultCowOrder>;
    try {
      signed = curMode === 'vault'
        ? signVaultCowOrder({
          sellToken: sellTokenAddr,
          buyToken: APYX_CONTRACTS.usdc,
          receiver: tradeAddr,
          sellAmount: recomputed.sellAmountRaw,
          buyAmount: recomputed.buyAmountRaw,
          validTo: liveValidTo,
        }, {
          vaultAddress: vaultAddr!,
          operatorPrivateKey: opKey,
          orderEpoch: BigInt(walletState.vault!.orderEpoch!),
          validFrom: sellWindow.validFrom,
          domainName: sellVaultDomain!.domainName,
          domainVersion: sellVaultDomain!.domainVersion,
          nowSec,
          allowSecondaryBase: isApyPos
            && walletState.vault?.vaultVersion === 3
            && Boolean(walletState.vault.secondaryBaseMatches),
        })
        : signCowOrder({
          sellToken: sellTokenAddr,
          buyToken: APYX_CONTRACTS.usdc,
          receiver: tradeAddr,
          sellAmount: recomputed.sellAmountRaw,
          buyAmount: recomputed.buyAmountRaw,
          validTo: liveValidTo,
        }, opKey, nowSec);
    } catch (err) {
      throw new ContractError(409, 'cow_sign_rejected', `CoW 退出卖单签名被拒：${sanitizeExecError(err)}`);
    }

    const prevStatus = posAfterQuote.status;
    const rec: ApyxCowOrderRecord = {
      orderUid: signed.orderUid,
      mode: 'live',
      side: 'sell_apx',
      baseAsset: posAsset,
      entryVaultRate: pos.entryVaultRate ?? snap.protocol.apyVaultRate ?? null,
      tierIndex: null,
      positionId: pos.id,
      binanceAccountKey: pos.binanceAccountKey,
      owner: tradeAddr,
      sellToken: isApyPos ? APY_LOWER : APX_LOWER,
      buyToken: USDC_LOWER,
      sellAmountRaw: recomputed.sellAmountRaw.toString(),
      buyAmountRaw: recomputed.buyAmountRaw.toString(),
      executedSellRaw: '0',
      executedBuyRaw: '0',
      accountedApxRaw: '0',
      limitPriceUsd: recomputed.effectiveLimitPrice,
      anchorCrAtCreate: pricing.anchorCrAtCreate,
      discountPct: null,
      validTo: liveValidTo,
      status: 'prepared',
      createdAt: nowMs,
      updatedAt: nowMs,
      cancelRequestedAt: null,
      error: null,
      walletMode: curMode,
      vaultAddress: vaultAddr,
      signingScheme: signed.signingScheme,
      operatorAddress: opAddr,
      vaultEpoch: signed.vaultEpoch !== null ? signed.vaultEpoch.toString() : null,
    };
    const prepared = eng.store.tx(() => {
      if (!eng.store.insertCowOrder(rec)) return false;
      eng.store.updatePosition({ ...posAfterQuote, status: 'unwinding', updatedAt: nowMs });
      return true;
    });
    if (!prepared) {
      if (markDispatched) throw new ContractError(409, 'order_uid_exists', '本秒相同条款的 CoW 订单已有记录，请核对原单并在下一秒重试');
      return;
    }
    try {
      await eng.cow.postOrder(signed.payload, signed.orderUid, signal);
      markDispatched?.();
      const curOrder = eng.store.getCowOrder(rec.orderUid);
      if (curOrder && curOrder.status === 'prepared') {
        eng.store.updateCowOrder({ ...curOrder, status: 'open', updatedAt: eng.now() });
      }
    } catch (error) {
      let msg = sanitizeExecError(error);
      if (error instanceof CowApiError && error.kind === 'rejected') {
        if (curMode === 'vault' && vaultAddr && eng.wallet) {
          const rpc = eng.rpcForWallet(eng.wallet, signal);
          const diag = await inspectOnchainVaultSignature(rpc, vaultAddr, opAddr, signed.orderDigest, signed.signature);
          if (diag && !diag.valid) {
            msg = `${msg} [Vault=ERC1271_INVALID]`;
            await eng.maybeRefreshAfterVaultReject(signal);
          }
        }
        eng.store.tx(() => {
          const curOrder = eng.store.getCowOrder(rec.orderUid);
          if (curOrder && curOrder.status === 'prepared') {
            eng.store.updateCowOrder({ ...curOrder, status: 'rejected', updatedAt: eng.now(), error: msg });
            const cur = eng.store.getPosition(pos!.id);
            if (cur && cur.status === 'unwinding' && prevStatus === 'hedged') {
              eng.store.updatePosition({ ...cur, status: 'hedged', updatedAt: eng.now() });
            }
          }
        });
        throw new ContractError(502, 'cow_rejected', `CoW 拒绝退出卖单：${msg}`);
      }
      markDispatched?.();
      const curOrder = eng.store.getCowOrder(rec.orderUid);
      if (curOrder && curOrder.status === 'prepared') {
        eng.store.updateCowOrder({ ...curOrder, status: 'unknown', updatedAt: eng.now(), error: msg });
      }
    }
  });
  if (adlHaltReason) {
    await eng.triggerHalt(adlHaltReason);
  }
}

/** 按三档梯度与总上限同步 CoW 买单（含红线 #1 分级改价短 validTo=120s 0 Gas 接力、>80bps 急跌链上作废、L054 余额证明与超额回撤）。 */
export async function syncBuyLadder(eng: ExecEngineHost,
  anchor: ConservativeAnchorResult,
  snap: ApyxSnapshotView,
  strcLivePrice: number | null,
  strcLiveSource: string,
  signal: AbortSignal,
  tickEpoch: number,
  tickSessionId: string | null,
  hedgeVersion: number,
  cfg: ApyxExecConfig,
  postFill: PostFillWalletGuard = EMPTY_POST_FILL_GUARD,
): Promise<void> {
  const anchorCr = anchor.anchorCr!;
  const effectiveHedgeRatio = eng.effectiveHedgeRatioForSnapshot(snap, cfg, anchor.liveEstimatedCr);
  const nowMs = eng.now();
  const nowSec = Math.floor(nowMs / 1000);
  const trackingBuys = eng.store.listTrackingCowOrders(eng.mode).filter(o => o.side === 'buy_apx');

  // 1) 判断哪些现有买单因锚价偏移或改档需要撤销
  // 红线 #1（Vault 模式）：80–150 bps 温和下移走短 validTo=120s 自然到期 0 Gas 接力，严禁提前释放槽位；>= 150 bps 急跌或改档才链上作废
  const signingWallet = eng.wallet;
  const curMode = eng.walletMode();
  const tradeAddr = eng.tradingAddress();
  const opAddr = eng.operatorAddress();
  const vaultAddr = eng.vaultAddress();
  const isVaultLive = eng.mode === 'live' && curMode === 'vault';
  const vaultUrgentRepriceBps = Math.max(cfg.repriceThresholdBps, APYX_VAULT_URGENT_REPRICE_BPS);
  const scope: BuyLadderScope = { mode: eng.mode, walletMode: curMode, tradingAddress: tradeAddr };
  const apyRateForDrift = cfg.apyUsdEnabled ? validSaneVaultRate(snap.protocol.apyVaultRate) : null;
  const toCancel: ApyxCowOrderRecord[] = [];
  for (const order of trackingBuys) {
    if (order.status !== 'open' || !canCancelProvisionalState(order, nowSec)) continue;
    if (!isOrderInBuyScope(order, scope)) continue;
    const isApyOrder = order.baseAsset === 'apyUSD' || order.buyToken === APY_LOWER
      || (order.tierIndex !== null && order.tierIndex >= APY_COW_TIER_INDEX_OFFSET);
    const tier = isApyOrder
      ? (cfg.apyUsdEnabled && order.tierIndex !== null ? cfg.apyUsdTiers[order.tierIndex - APY_COW_TIER_INDEX_OFFSET] : undefined)
      : (order.tierIndex !== null ? cfg.tiers[order.tierIndex] : undefined);
    const expectedCowUsdc = tier && tier.enabled ? splitTierAmounts(tier.amountUsdc, cfg).cowUsdc : 0;
    const tierChanged = !tier || !tier.enabled
      || expectedCowUsdc < 50
      || tier.discountPct !== order.discountPct
      || Math.abs(orderNotionalUsdc(order) - expectedCowUsdc) > 0.01;
    // P2-4：apyUSD CoW 买单按含息全价（anchorCr * vaultRate）而非裸 apxUSD anchorCr 核算偏移
    const currentRef = isApyOrder
      ? (apyRateForDrift !== null ? computeApyFullNavUsd(anchorCr, apyRateForDrift) : null)
      : anchorCr;
    const createdRef = isApyOrder
      ? (order.entryVaultRate && order.entryVaultRate > 0 ? computeApyFullNavUsd(order.anchorCrAtCreate, order.entryVaultRate) : order.anchorCrAtCreate)
      : order.anchorCrAtCreate;
    if (isVaultLive) {
      const downwardDriftBps = currentRef === null || createdRef <= 0
        ? Infinity
        : (currentRef < createdRef ? ((createdRef - currentRef) / createdRef) * 10_000 : 0);
      if (downwardDriftBps >= vaultUrgentRepriceBps || tierChanged) {
        toCancel.push(order);
      } else if (downwardDriftBps >= cfg.repriceThresholdBps) {
        // 温和下移区间（80–150 bps）：不发链上作废，开启短 validTo=120s 0 Gas 自然到期接力窗口
        eng.vaultShortTtlUntil = Math.max(eng.vaultShortTtlUntil, nowMs + VAULT_SHORT_TTL_WINDOW_MS);
      }
    } else {
      const driftBps = currentRef === null || createdRef <= 0
        ? Infinity
        : Math.abs((currentRef - createdRef) / createdRef) * 10_000;
      if (driftBps >= cfg.repriceThresholdBps || tierChanged) {
        toCancel.push(order);
      }
    }
  }

  // 2) 重叠期某档成交、持仓上升或余额/授权收缩（含 L054 跨拍滞后/失败保守扣减）导致在途 open 买单超出上限时，与改价撤单合并单批回撤
  const toCancelUids = new Set(toCancel.map(o => o.orderUid));
  const repriceCancelCount = toCancel.length;
  const activePositions = eng.store.listActivePositions(eng.mode);
  const heldUsdc = activePositions.reduce((sum, p) => sum + scaleBigInt(BigInt(p.entryUsdcRaw), APYX_DECIMALS.usdc, 4), 0);
  const trimWallet = eng.onchainWallet ?? postFill.budgetOnlyWallet;
  const rawWalletUsdcBal = trimWallet ? scaleBigInt(BigInt(trimWallet.usdcBalanceRaw), APYX_DECIMALS.usdc, 4) : 0;
  const rawWalletUsdcAllow = trimWallet ? scaleBigInt(BigInt(trimWallet.usdcAllowanceRaw), APYX_DECIMALS.usdc, 4) : 0;
  const walletUsdcBal = postFill.conservativeUsdcBalRaw !== null
    ? Math.min(rawWalletUsdcBal, scaleBigInt(postFill.conservativeUsdcBalRaw, APYX_DECIMALS.usdc, 4))
    : rawWalletUsdcBal;
  const walletUsdcAllow = postFill.conservativeUsdcAllowRaw !== null
    ? Math.min(rawWalletUsdcAllow, scaleBigInt(postFill.conservativeUsdcAllowRaw, APYX_DECIMALS.usdc, 4))
    : rawWalletUsdcAllow;

  // P1-1：已进入 2 确认预对冲态且已建活跃仓位的买单，其 USDC 已计入 heldUsdc 与链上扣款余额，Step 2 预算回撤核验不再重复计入 nonCancelingBudget（避免误撤无辜档位）；
  // 同时 Step 3 fitsTotalBudget / planBuyTier 仍保留原买单占位直至 finalized（严守硬红线 #1 / #2(b)）。
  const isProvisionalAccountedBuy = (o: ApyxCowOrderRecord): boolean => (
    isActiveProvisionalFill(o) && o.positionId !== null
  );
  const remainingNonCanceling = () => trackingBuys.filter(
    o => !toCancelUids.has(o.orderUid)
      && o.status !== 'canceling'
      && !isFinalizingRolloverTail(o, nowSec)
      && !isProvisionalAccountedBuy(o),
  );
  const kyberScope = eng.kyberBuyScope();
  const kyberCommittedNow = computeKyberCommittedUsdc(
    eng.store.listActiveKyberOrders(eng.mode),
    eng.store.listKyberDust(eng.kyberDustWalletAddress()),
    nowSec,
    { scope: kyberScope, refreshLeadSec: cfg.refreshLeadSec },
  );
  const allowedOpenUsdc = Math.min(
    Math.max(0, cfg.maxTotalUsdc - heldUsdc - kyberCommittedNow.effectiveUsdc),
    eng.mode === 'live' && (trimWallet || postFill.conservativeUsdcBalRaw !== null)
      // P2-45（L208/L089）：CoW 核钱包共享 USDC 余额须先扣除 Kyber 在途未过期买单毛额
      ? Math.max(0, Math.min(walletUsdcBal - kyberCommittedNow.liveGrossUsdc, walletUsdcAllow))
      : Infinity,
  );
  let nonCancelingBudget = computeBuyLadderBudget(remainingNonCanceling(), cfg, nowSec, scope, { allowUnknownRolloverPair: true });
  if (nonCancelingBudget.effectiveUsdc > allowedOpenUsdc + 1e-6) {
    const activePool = remainingNonCanceling();
    const anomalousTiers = new Set<number>(postFill.erroredBuyTiers);
    for (const order of activePool) {
      if (order.tierIndex !== null && isOrderInBuyScope(order, scope) && (order.status === 'unknown' || order.status === 'prepared')) {
        anomalousTiers.add(order.tierIndex);
      }
    }
    const openByGroup = new Map<string, { priority: number; tierOrder: number; orders: ApyxCowOrderRecord[] }>();
    for (const order of activePool) {
      // P1-D16（L208/L212）：Step 2 超限回撤过滤已过期 open 买单，避免被跳过撤单的过期单抢先扣减预算导致未过期活单漏撤
      if (order.status !== 'open' || !isOrderInBuyScope(order, scope) || !canCancelProvisionalState(order, nowSec)) continue;
      const key = order.tierIndex !== null ? `tier:${order.tierIndex}` : `orphan:${order.orderUid}`;
      const existing = openByGroup.get(key);
      if (existing) {
        existing.orders.push(order);
      } else {
        const priority = order.tierIndex !== null && postFill.filledBuyTiers.has(order.tierIndex)
          ? 0
          : (order.tierIndex === null ? 1 : (anomalousTiers.has(order.tierIndex) ? 2 : 3));
        openByGroup.set(key, { priority, tierOrder: order.tierIndex ?? -1, orders: [order] });
      }
    }
    const trimGroups = [...openByGroup.values()].sort((a, b) => (a.priority - b.priority) || (a.tierOrder - b.tierOrder));
    for (const group of trimGroups) {
      if (nonCancelingBudget.effectiveUsdc <= allowedOpenUsdc + 1e-6) break;
      for (const order of group.orders) {
        if (!toCancelUids.has(order.orderUid)) {
          toCancelUids.add(order.orderUid);
          toCancel.push(order);
        }
      }
      nonCancelingBudget = computeBuyLadderBudget(remainingNonCanceling(), cfg, nowSec, scope, { allowUnknownRolloverPair: true });
    }
  }

  if (toCancel.length > 0) {
    const trimCancelCount = toCancel.length - repriceCancelCount;
    const cancelReason = repriceCancelCount > 0 && trimCancelCount > 0
      ? '滚动重挂/锚价更新与预算回撤'
      : (trimCancelCount > 0 ? '持仓或余额变动超限，自动回撤多余买单' : '滚动重挂/锚价更新');
    await eng.cancelOrderBatch(toCancel, cancelReason, signal);
  }
  if (!eng.isQuoteContextValid(tickEpoch, tickSessionId)) return;
  if (eng.mode === 'live' && !eng.wallet) {
    await eng.triggerHalt('热钱包或通用金库配置已从磁盘移除（L207 吊销），实盘自动熔断停机');
    return;
  }
  // D3/D4 fail-closed：本拍或先前拍次仍有未送达撤单、触发缺 Gas/风控冻结，或链上钱包/成交余额核验异常时，绝不继续新挂买单
  if (eng.blockReason !== null) return;
  if (
    isVaultLive
    && eng.lastVaultCancelFailEthWei !== null
    && (!eng.onchainWallet || BigInt(eng.onchainWallet.ethWei) <= BigInt(eng.lastVaultCancelFailEthWei))
  ) {
    return;
  }
  const hasUndeliveredBuyCancel = (checkNowSec: number) => {
    const isUndeliveredLiveCancel = (cur: ApyxCowOrderRecord): boolean => (
      isTrackingCowStatus(cur.status)
      && isOrderInBuyScope(cur, scope)
      && cur.cancelRequestedAt === null
      && !(cur.walletMode === 'vault' && eng.hasPendingVaultCancelFor(cur))
    );
    const hasCurrentBatchUndelivered = toCancel.some(orig => {
      const cur = eng.store.getCowOrder(orig.orderUid);
      return cur ? isUndeliveredLiveCancel(cur) : false;
    });
    const hasPriorUndelivered = eng.store.listTrackingCowOrders('live').some(
      cur => cur.side === 'buy_apx' && cur.status === 'canceling' && checkNowSec < cur.validTo && isUndeliveredLiveCancel(cur),
    );
    return hasCurrentBatchUndelivered || hasPriorUndelivered;
  };
  if (eng.mode === 'live' && (postFill.blockNewPlacements || eng.onchainWalletError !== null
    || hasUndeliveredBuyCancel(Math.floor(eng.now() / 1000)))) return;

  // 3) 计算当前槽位有效占用（含活跃仓位成本 + 全部未终态买单，仅合法接力对与待最终化常规尾巴按槽位 max 核算）
  // 实盘加载 Binance 规则用于每档最小对冲量硬预检
  let strcRules: ApyxStrcRulesView | null = eng.hedger.lastRules();
  if (eng.mode === 'live' && !strcRules) {
    try { strcRules = await eng.hedger.readRules(signal); } catch { strcRules = null; }
  }
  if (!eng.isQuoteContextValid(tickEpoch, tickSessionId)) return;

  const maxTotalRaw = BigInt(Math.round(cfg.maxTotalUsdc * 1e6));
  // P2 #1：2 确认预对冲态买单仍保留在 trackingOrders 中占住原档位槽（严守红线 #2b 绝不提前释放），
  // 同时其成交 USDC 已落盘到对应活跃持仓 entryUsdcRaw；核算总预算与钱包余额时去重该重叠额，避免双重计数误拒邻档接力重挂。
  const computeProvisionalBudgetOverlap = (trackingOrders: readonly ApyxCowOrderRecord[]) => {
    const currentActivePos = eng.store.listActivePositions(eng.mode);
    const activePosIds = new Set(currentActivePos.map(p => p.id));
    const provOrderByPos = new Map<string, bigint>();
    let provisionalAccountedOrderRaw = 0n;
    for (const o of trackingOrders) {
      if (o.side === 'buy_apx' && isActiveProvisionalFill(o) && o.positionId !== null && activePosIds.has(o.positionId)) {
        const amt = BigInt(o.sellAmountRaw);
        provOrderByPos.set(o.positionId, (provOrderByPos.get(o.positionId) ?? 0n) + amt);
        provisionalAccountedOrderRaw += amt;
      }
    }
    let nonOverlappingHeldRaw = 0n;
    for (const p of currentActivePos) {
      const entryRaw = BigInt(p.entryUsdcRaw);
      const alreadyInOrders = provOrderByPos.get(p.id) ?? 0n;
      if (entryRaw > alreadyInOrders) {
        nonOverlappingHeldRaw += entryRaw - alreadyInOrders;
      }
    }
    return { nonOverlappingHeldRaw, provisionalAccountedOrderRaw };
  };
  const fitsTotalBudget = (
    effectiveUsdc: number,
    liveGrossUsdc: number,
    newTierUsdc: number,
    trackingOrders: readonly ApyxCowOrderRecord[],
  ) => {
    const kyberNow = computeKyberCommittedUsdc(
      eng.store.listActiveKyberOrders(eng.mode),
      eng.store.listKyberDust(eng.kyberDustWalletAddress()),
      Math.floor(eng.now() / 1000),
      { scope: kyberScope, refreshLeadSec: cfg.refreshLeadSec },
    );
    const kyberEffectiveRaw = BigInt(Math.round(kyberNow.effectiveUsdc * 1e6));
    const kyberLiveGrossRaw = BigInt(Math.round(kyberNow.liveGrossUsdc * 1e6));
    const { nonOverlappingHeldRaw } = computeProvisionalBudgetOverlap(trackingOrders);
    if (nonOverlappingHeldRaw + kyberEffectiveRaw + BigInt(Math.round(effectiveUsdc * 1e6)) > maxTotalRaw) return false;
    // P0-2：未过期活单毛敞口硬顶 heldUsdc + liveGrossUsdc + kyberLiveGrossUsdc + newTierUsdc <= 2 * cfg.maxTotalUsdc
    const activeHeldRaw = eng.store.listActivePositions(eng.mode).reduce((s, p) => s + BigInt(p.entryUsdcRaw), 0n);
    const liveGrossRaw = BigInt(Math.round(liveGrossUsdc * 1e6));
    const newTierRaw = BigInt(Math.round(newTierUsdc * 1e6));
    return activeHeldRaw + liveGrossRaw + kyberLiveGrossRaw + newTierRaw <= maxTotalRaw * 2n;
  };
  const rolloverCancelTargets: ApyxCowOrderRecord[] = [];
  const cowTierJobs: Array<{
    baseAsset: ApyxBaseAsset;
    slotIdx: number;
    tier: ApyxExecConfig['tiers'][number];
    cowUsdc: number;
    apyVaultRate: number | null;
    navPriceUsd: number | null;
  }> = [];
  for (let idx = 0; idx < cfg.tiers.length; idx++) {
    const tier = cfg.tiers[idx]!;
    const cowUsdc = splitTierAmounts(tier.amountUsdc, cfg).cowUsdc;
    cowTierJobs.push({ baseAsset: 'apxUSD', slotIdx: idx, tier, cowUsdc, apyVaultRate: null, navPriceUsd: anchorCr });
  }
  if (cfg.apyUsdEnabled) {
    const apyRate = validSaneVaultRate(snap.protocol.apyVaultRate);
    if (apyRate !== null) {
      const apyNav = computeApyFullNavUsd(anchorCr, apyRate);
      for (let idx = 0; idx < cfg.apyUsdTiers.length; idx++) {
        const tier = cfg.apyUsdTiers[idx]!;
        const cowUsdc = splitTierAmounts(tier.amountUsdc, cfg).cowUsdc;
        cowTierJobs.push({
          baseAsset: 'apyUSD',
          slotIdx: APY_COW_TIER_INDEX_OFFSET + idx,
          tier,
          cowUsdc,
          apyVaultRate: apyRate,
          navPriceUsd: apyNav,
        });
      }
    }
  }
  const flushEoaRollover = async () => {
    if (rolloverCancelTargets.length > 0 && !isVaultLive && eng.isQuoteContextValid(tickEpoch, tickSessionId)) {
      await eng.cancelOrderBatch(rolloverCancelTargets, COW_ROLLOVER_CANCEL_REASON, signal, { rolloverCancel: true });
    }
  };
  for (const job of cowTierJobs) {
    if (!eng.isQuoteContextValid(tickEpoch, tickSessionId)) return;
    const { baseAsset, slotIdx: idx, tier, cowUsdc, apyVaultRate, navPriceUsd } = job;
    if (!tier.enabled || cowUsdc < 50 || !navPriceUsd || navPriceUsd <= 0) continue;
    if (eng.mode === 'live' && postFill.erroredBuyTiers.has(idx)) continue;

    const before = eng.now();
    const beforeTracking = eng.store.listTrackingCowOrders(eng.mode);
    const planned = planBuyTier(beforeTracking, cfg, scope, idx, Math.floor(before / 1000), cowUsdc);
    if (!planned || !fitsTotalBudget(planned.effectiveUsdc, planned.liveGrossUsdc, cowUsdc, beforeTracking)) continue;
    // 每笔实盘金库订单使用签名前的同一次角色、护栏和代次快照。
    const tierState = isVaultLive ? await eng.refreshWalletOnchainState(signal, true) : null;
    if (!eng.isQuoteContextValid(tickEpoch, tickSessionId) || eng.wallet !== signingWallet) { await flushEoaRollover(); return; }
    if (isVaultLive && (!tierState || eng.onchainWallet !== tierState.onchain)) return;
    let stepNowMs = eng.now();
    let stepNowSec = Math.floor(stepNowMs / 1000);
    if (eng.mode === 'live' && (eng.blockReason !== null || hasUndeliveredBuyCancel(stepNowSec)
      || eng.currentUnverifiedBuyFills().length > 0)) { await flushEoaRollover(); return; }
    const stepTracking = isVaultLive ? eng.store.listTrackingCowOrders(eng.mode) : beforeTracking;
    const plan = isVaultLive ? planBuyTier(stepTracking, cfg, scope, idx, stepNowSec, cowUsdc) : planned;
    if (!plan || plan.openRelayTail?.orderUid !== planned.openRelayTail?.orderUid
      || (isVaultLive && !fitsTotalBudget(plan.effectiveUsdc, plan.liveGrossUsdc, cowUsdc, stepTracking))) continue;
    const { openRelayTail } = plan;
    const tierVault = tierState?.vault ?? null;
    const tierWallet = isVaultLive ? tierState?.onchain ?? null : eng.onchainWallet;
    let hedgePrice = strcLivePrice;
    let effectiveMaxBuy1e8: bigint | null = null;
    if (isVaultLive) {
      const v = tierVault;
      const minHeight = signingWallet?.mode === 'vault' ? (eng.getVaultReadHistory(signingWallet)?.height ?? 0) : 0;
      if (!v || v.error || !signingWallet || !tierWallet || vaultSigningError(v, walletExpectedOwner(signingWallet), tierWallet, stepNowMs, minHeight) || v.maxBuyPriceRaw === null) {
        return;
      }
      const gasBlocker = eng.buyGasBlockers(tierWallet, 'vault', cfg.minEthGas)[0];
      if (gasBlocker) {
        eng.blockReason = gasBlocker;
        return;
      }
      if (v.maxOrderDuration === null || v.maxOrderDuration < COW_MIN_TTL_SEC || cfg.orderTtlSec > v.maxOrderDuration) return;
      if (baseAsset === 'apyUSD') {
        if (v.vaultVersion !== 3 || !v.secondaryBaseMatches || !v.secondaryMaxBuyPriceRaw) continue;
        effectiveMaxBuy1e8 = BigInt(v.secondaryMaxBuyPriceRaw);
      } else {
        effectiveMaxBuy1e8 = BigInt(v.maxBuyPriceRaw);
      }
      if (effectiveMaxBuy1e8 <= 0n) continue;
    } else if (eng.mode === 'live' && baseAsset === 'apyUSD') {
      // 传统 EOA 不开放 apyUSD 买单，仅限 v3 通用金库
      continue;
    }
    const validateStepMarketAndAnchor = (checkNowMs: number): { ok: true; hedgePrice: number | null } | { ok: false } => {
      const market = eng.getMonitorSnapshot();
      if (!market.sources.rpc.ok || market.sources.rpc.at === null
        || checkNowMs - market.sources.rpc.at > cfg.maxRpcStaleSec * 1000) return { ok: false };
      if (eng.mode === 'live') {
        const freshStrc = eng.resolveFreshStrcPrice('live', market, eng.hedger.lastBook(), checkNowMs, cfg.maxStrcStaleSec * 1000);
        if (!freshStrc.fresh || freshStrc.price === null) return { ok: false };
        const stepAnchor = eng.computeAnchorForSnapshot(market, freshStrc.price, cfg.minCappedCr, checkNowMs, true);
        if (!stepAnchor.ok || stepAnchor.anchorCr !== anchorCr) return { ok: false };
        return { ok: true, hedgePrice: freshStrc.price };
      }
      if (strcLiveSource === 'binance_connector') {
        const curBook = eng.hedger.lastBook();
        if (!curBook || Math.max(0, checkNowMs - curBook.receivedAt) > cfg.maxStrcStaleSec * 1000) return { ok: false };
      }
      const freshStrc = eng.resolveFreshStrcPrice('observe', market, eng.hedger.lastBook(), checkNowMs, cfg.maxStrcStaleSec * 1000);
      if (strcLivePrice !== null && (!freshStrc.fresh || freshStrc.price === null)) return { ok: false };
      const stepAnchor = eng.computeAnchorForSnapshot(
        market,
        freshStrc.price,
        cfg.minCappedCr,
        checkNowMs,
        freshStrc.source === 'binance_connector',
      );
      if (!stepAnchor.ok || stepAnchor.anchorCr !== anchorCr) return { ok: false };
      return { ok: true, hedgePrice: freshStrc.price };
    };
    // P2 #5（L100）+ P0-3：全局行情/锚价/金库异常一律 return 禁止穿透至 Kyber 通道
    const marketCheck = validateStepMarketAndAnchor(stepNowMs);
    if (!marketCheck.ok) { await flushEoaRollover(); return; }
    hedgePrice = marketCheck.hedgePrice;

    const rawLimit = navPriceUsd * (1 - tier.discountPct / 100);
    const limitPriceUsd = isVaultLive
      ? Math.floor(rawLimit * 1e8) / 1e8
      : Math.round(rawLimit * 1e6) / 1e6;
    if (limitPriceUsd <= 0) continue;

    if (eng.mode === 'live') {
      if (!tradeAddr || !opAddr || !eng.wallet) { await flushEoaRollover(); return; }
      const { provisionalAccountedOrderRaw } = computeProvisionalBudgetOverlap(stepTracking);
      const effectiveRaw = BigInt(Math.round(plan.effectiveUsdc * 1e6));
      const openRequiredRaw = effectiveRaw > provisionalAccountedOrderRaw ? effectiveRaw - provisionalAccountedOrderRaw : 0n;
      const tierRaw = BigInt(Math.round(cowUsdc * 1e6));
      const requiredRaw = openRequiredRaw > tierRaw ? openRequiredRaw : tierRaw;
      // P2-45（L208/L089）：钱包共享 USDC 余额校验须同时扣除 Kyber 在途活买单毛额
      const kyberLiveNow = computeKyberCommittedUsdc(
        eng.store.listActiveKyberOrders(eng.mode),
        eng.store.listKyberDust(eng.kyberDustWalletAddress()),
        stepNowSec,
        { scope: kyberScope, refreshLeadSec: cfg.refreshLeadSec },
      );
      const kyberLiveGrossRaw = BigInt(Math.round(kyberLiveNow.liveGrossUsdc * 1e6));
      const requiredBalRaw = requiredRaw + kyberLiveGrossRaw;
      if (!tierWallet || BigInt(tierWallet.usdcBalanceRaw) < requiredBalRaw || BigInt(tierWallet.usdcAllowanceRaw) < requiredRaw
        || (postFill.conservativeUsdcBalRaw !== null && postFill.conservativeUsdcBalRaw < requiredBalRaw)
        || (postFill.conservativeUsdcAllowRaw !== null && postFill.conservativeUsdcAllowRaw < requiredRaw)) continue;
      // P0-2：接力新单导致毛敞口超过已预检敞口或 1x maxTotalUsdc（且无链上余额/授权物理封顶）时，按实际可同时成交总毛敞口复核 Binance 保证金
      if (eng.hedger.configured()) {
        const stepExecutableGrossUsdc = eng.computeMaxConcurrentBuyExposureUsdc(cfg, stepNowSec, cowUsdc, tierWallet);
        const stepProjectedNotional = stepExecutableGrossUsdc * cfg.hedgeRatio;
        if (stepProjectedNotional > eng.lastMarginPreflightNotional + 1e-6 || !eng.lastMarginPreflightResult.ok) {
          eng.lastMarginPreflightAt = stepNowMs;
          eng.lastMarginPreflightNotional = stepProjectedNotional;
          try {
            eng.lastMarginPreflightResult = await eng.hedger.checkOpenMarginPreflight(stepProjectedNotional, signal);
          } catch (err) {
            eng.lastMarginPreflightResult = { ok: false, reason: `Binance 保证金预检失败：${sanitizeExecError(err)}` };
          }
          if (!eng.isQuoteContextValid(tickEpoch, tickSessionId) || eng.wallet !== signingWallet) { await flushEoaRollover(); return; }
          if (!eng.lastMarginPreflightResult.ok) {
            eng.blockReason = eng.lastMarginPreflightResult.reason ?? 'Binance 账户可用保证金不足以覆盖重叠接力并发买单敞口，暂停挂接力新单';
            await flushEoaRollover();
            return;
          }
          // P2-40（L091）：await checkOpenMarginPreflight 返回后重读时间、行情/锚价与链上金库态
          stepNowMs = eng.now();
          stepNowSec = Math.floor(stepNowMs / 1000);
          if (eng.blockReason !== null || hasUndeliveredBuyCancel(stepNowSec) || eng.currentUnverifiedBuyFills().length > 0) {
            await flushEoaRollover();
            return;
          }
          if (isVaultLive) {
            const minHeight = signingWallet?.mode === 'vault' ? (eng.getVaultReadHistory(signingWallet)?.height ?? 0) : 0;
            if (eng.onchainWallet !== tierWallet || eng.onchainVault !== tierVault || !tierVault || tierVault.error
              || vaultSigningError(tierVault, walletExpectedOwner(signingWallet!), tierWallet, stepNowMs, minHeight)) {
              return;
            }
          }
          const postPreflightMarket = validateStepMarketAndAnchor(stepNowMs);
          if (!postPreflightMarket.ok) { await flushEoaRollover(); return; }
          hedgePrice = postPreflightMarket.hedgePrice;
        }
      }
      if (!strcRules || hedgePrice === null) continue;
      const hedgeCheck = eng.hedger.checkTierHedgeable({
        amountUsdc: cowUsdc,
        limitPriceUsd,
        anchorCr,
        hedgeRatio: effectiveHedgeRatio,
        strcRefPrice: hedgePrice.toFixed(4),
        rules: strcRules,
        baseAsset,
        apyVaultRate,
      });
      if (!hedgeCheck.ok) continue;
    }

    const buyAmounts = computeBuyOrderAmounts(cowUsdc, limitPriceUsd);
    const sellAmountRaw = buyAmounts.sellAmountRaw;
    let buyAmountRaw = buyAmounts.buyAmountRaw;
    let effectiveLimitPrice = buyAmounts.effectiveLimitPrice;
    if (isVaultLive && effectiveMaxBuy1e8 !== null) {
      if (!vaultBuyOrderSatisfiesGuard(sellAmountRaw, buyAmountRaw, effectiveMaxBuy1e8)) {
        const minBuy = (sellAmountRaw * 10n ** 20n + effectiveMaxBuy1e8 - 1n) / effectiveMaxBuy1e8;
        if (minBuy > buyAmountRaw && minBuy - buyAmountRaw <= (buyAmountRaw / 100_000n) + 1n) {
          buyAmountRaw = minBuy;
          effectiveLimitPrice = (Number(sellAmountRaw) / 1e6) / (Number(buyAmountRaw) / 1e18);
        } else {
          continue;
        }
      }
    }
    const shortVaultTtl = isVaultLive && stepNowMs < eng.vaultShortTtlUntil
      ? Math.min(cfg.orderTtlSec, Math.max(APYX_SHORT_TTL_SEC, cfg.refreshLeadSec + 15, COW_MIN_TTL_SEC))
      : undefined;
    const buyWindow = eng.computeOrderWindowSec(
      stepNowSec,
      cfg,
      tierVault,
      tierWallet,
      shortVaultTtl,
    );
    if (buyWindow.invalidReason) {
      eng.log(`跳过第 ${idx} 档 CoW 买单（${baseAsset}）：${buyWindow.invalidReason}`);
      continue;
    }
    const validTo = buyWindow.validTo;
    // 硬护栏 3：严防 blockTimestamp 钳制导致新单 TTL < 60s、出生即临期或与既有单同 validTo/orderUid
    if (validTo - stepNowSec < COW_MIN_TTL_SEC || validTo - stepNowSec <= cfg.refreshLeadSec) continue;
    if (validTo <= plan.maxExistingValidTo) continue;
    if (tierVault?.maxOrderDuration != null && tierWallet
      && validTo > Math.floor(tierWallet.blockTimestamp / 1000) + tierVault.maxOrderDuration) continue;

    const buyTokenContract = baseAsset === 'apyUSD' ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.apxUsd;
    const buyTokenLower = baseAsset === 'apyUSD' ? APY_LOWER : APX_LOWER;

    if (eng.mode === 'observe') {
      if (!eng.isQuoteContextValid(tickEpoch, tickSessionId)) { await flushEoaRollover(); return; }
      const uid = `obs-buy-${baseAsset === 'apyUSD' ? 'apy-' : ''}t${idx}-${stepNowMs}-${Math.floor(Math.random() * 1000)}`;
      const obsRec: ApyxCowOrderRecord = {
        orderUid: uid,
        mode: 'observe',
        side: 'buy_apx',
        baseAsset,
        entryVaultRate: apyVaultRate,
        tierIndex: idx,
        positionId: null,
        owner: tradeAddr ?? '0x0000000000000000000000000000000000000000',
        sellToken: USDC_LOWER,
        buyToken: buyTokenLower,
        sellAmountRaw: sellAmountRaw.toString(),
        buyAmountRaw: buyAmountRaw.toString(),
        executedSellRaw: '0',
        executedBuyRaw: '0',
        accountedApxRaw: '0',
        limitPriceUsd: effectiveLimitPrice,
        anchorCrAtCreate: anchorCr,
        discountPct: tier.discountPct,
        validTo,
        status: 'open',
        createdAt: stepNowMs,
        updatedAt: stepNowMs,
        cancelRequestedAt: null,
        rolloverState: null,
        error: null,
        walletMode: 'eoa',
        vaultAddress: null,
        signingScheme: 'eip712',
        operatorAddress: null,
        vaultEpoch: null,
      };
      if (eng.store.insertCowOrder(obsRec) && openRelayTail) rolloverCancelTargets.push(openRelayTail);
      continue;
    }

    // 实盘：再次复核控制代次 -> 签名 -> L095/L212 先落库 prepared -> POST /api/v1/orders（登记至 inFlightOrderSubmits 供急停/撤单同步等待）
    if (!eng.isQuoteContextValid(tickEpoch, tickSessionId)) { await flushEoaRollover(); return; }
    const lossReason = eng.dailyLossReason(eng.now(), eng.configState.config);
    if (lossReason) {
      await eng.triggerHalt(lossReason);
      return;
    }
    if (eng.configState.config !== cfg || eng.hedger.activeInFlightCount() > 0 || eng.hedger.executionVersion() !== hedgeVersion) {
      await flushEoaRollover();
      return;
    }
    let releaseL205Quota: (() => void) | undefined;
    if (eng.l205Coordinator) {
      const orderNotionalUsd = cowUsdc * Math.max(effectiveHedgeRatio, 1);
      const quota = eng.l205Coordinator.reserveOpenQuota({
        accountKey: hedgeAccountKey(eng.binanceBinding),
        notionalUsd: Number.isFinite(orderNotionalUsd) && orderNotionalUsd > 0 ? orderNotionalUsd : cowUsdc,
        reason: `apyx cow buy tier ${idx}`,
      });
      if (!quota.ok) {
        eng.blockReason = quota.reason;
        await flushEoaRollover();
        return;
      }
      releaseL205Quota = quota.release;
    }
    let diskWallet: ApyxWalletFile;
    try {
      diskWallet = eng.requireActiveWalletOnDisk();
    } catch (err) {
      try { releaseL205Quota?.(); } catch { /* best effort */ }
      await eng.triggerHalt(sanitizeExecError(err));
      return;
    }
    const opKey = walletOperatorPrivateKey(diskWallet);
    const buyVaultDomain = isVaultLive ? walletVaultDomain(diskWallet)! : null;
    let signed: ReturnType<typeof signVaultCowOrder>;
    try {
      signed = isVaultLive
        ? signVaultCowOrder({
          sellToken: APYX_CONTRACTS.usdc,
          buyToken: buyTokenContract,
          receiver: tradeAddr!,
          sellAmount: sellAmountRaw,
          buyAmount: buyAmountRaw,
          validTo,
        }, {
          vaultAddress: vaultAddr!,
          operatorPrivateKey: opKey,
          orderEpoch: BigInt(tierVault!.orderEpoch!),
          validFrom: buyWindow.validFrom,
          domainName: buyVaultDomain!.domainName,
          domainVersion: buyVaultDomain!.domainVersion,
          nowSec: stepNowSec,
          allowSecondaryBase: baseAsset === 'apyUSD'
            && tierVault?.vaultVersion === 3
            && Boolean(tierVault.secondaryBaseMatches),
        })
        : signCowOrder({
          sellToken: APYX_CONTRACTS.usdc,
          buyToken: buyTokenContract,
          receiver: tradeAddr!,
          sellAmount: sellAmountRaw,
          buyAmount: buyAmountRaw,
          validTo,
        }, opKey, stepNowSec);
    } catch (err) {
      try { releaseL205Quota?.(); } catch { /* best effort */ }
      const msg = sanitizeExecError(err);
      const displayTier = baseAsset === 'apyUSD' ? idx - APY_COW_TIER_INDEX_OFFSET + 1 : idx + 1;
      eng.log(`CoW ${baseAsset} 第 ${displayTier} 档签名失败（已跳过本档，不影响其他档位与 Kyber 通道）：${msg}`);
      if (stepNowMs - eng.lastCowSignAlertAt >= 60_000) {
        eng.lastCowSignAlertAt = stepNowMs;
        eng.onAlert?.('apyx-fault', `【Apyx CoW 买单签名失败】${baseAsset} 第 ${displayTier} 档签名被拒（其余档位与 Kyber 照常）：${msg}`);
      }
      continue;
    }

    const rec: ApyxCowOrderRecord = {
      orderUid: signed.orderUid,
      mode: 'live',
      side: 'buy_apx',
      baseAsset,
      entryVaultRate: apyVaultRate,
      tierIndex: idx,
      positionId: null,
      owner: tradeAddr!,
      binanceAccountKey: hedgeAccountKey(eng.binanceBinding),
      sellToken: USDC_LOWER,
      buyToken: buyTokenLower,
      sellAmountRaw: sellAmountRaw.toString(),
      buyAmountRaw: buyAmountRaw.toString(),
      executedSellRaw: '0',
      executedBuyRaw: '0',
      accountedApxRaw: '0',
      limitPriceUsd: effectiveLimitPrice,
      anchorCrAtCreate: anchorCr,
      discountPct: tier.discountPct,
      validTo,
      status: 'prepared',
      createdAt: stepNowMs,
      updatedAt: stepNowMs,
      cancelRequestedAt: null,
      rolloverState: null,
      error: null,
      walletMode: curMode!,
      vaultAddress: vaultAddr,
      signingScheme: signed.signingScheme,
      operatorAddress: opAddr!,
      vaultEpoch: signed.vaultEpoch !== null ? signed.vaultEpoch.toString() : null,
    };
    // UID 取决于完整签名条款及秒级 validTo，重启或同秒重挂可能再次得到相同 UID；P2-40 异常时必释放 L205 配额
    let inserted = false;
    try {
      inserted = eng.store.insertCowOrder(rec);
    } catch (err) {
      try { releaseL205Quota?.(); } catch { /* best effort */ }
      throw err;
    }
    if (!inserted) {
      try { releaseL205Quota?.(); } catch { /* best effort */ }
      continue;
    }

    let cowFreezeReason: string | null = null;
    let vaultRejected = false;
    let postedOpen = false;
    const submitWork = (async () => {
      try {
        await eng.cow.postOrder(signed.payload, signed.orderUid, signal);
        if (eng.closed) return;
        eng.consecutiveCowErrors = 0;
        if (eng.cowApiFrozenUntil > 0) {
          eng.cowApiFrozenUntil = 0;
          eng.cowApiFreezeReason = null;
        }
        // 若发送期间已被急停/暂停/停止，保持 prepared/canceling 交由紧随其后的 cancelAllActiveBuyOrders 撤销
        const current = eng.store.getCowOrder(rec.orderUid);
        if (current && current.status === 'prepared') {
          eng.store.updateCowOrder({ ...current, status: 'open', updatedAt: eng.now() });
          postedOpen = true;
        }
      } catch (error) {
        if (eng.closed) return;
        let msg = sanitizeExecError(error);
        if (error instanceof CowApiError && error.kind === 'rejected') {
          if (isVaultLive && vaultAddr && eng.wallet) {
            const rpc = eng.rpcForWallet(eng.wallet, signal);
            const diag = await inspectOnchainVaultSignature(rpc, vaultAddr, opAddr!, signed.orderDigest, signed.signature);
            if (diag && !diag.valid) {
              msg = `${msg} [Vault=ERC1271_INVALID]`;
              vaultRejected = true;
              await eng.maybeRefreshAfterVaultReject(signal);
            }
          }
          const current = eng.store.getCowOrder(rec.orderUid);
          if (current && current.status === 'prepared') {
            eng.store.updateCowOrder({ ...current, status: 'rejected', updatedAt: eng.now(), error: msg });
          }
        } else {
          eng.consecutiveCowErrors++;
          const current = eng.store.getCowOrder(rec.orderUid);
          if (current && current.status === 'prepared') {
            eng.store.updateCowOrder({ ...current, status: 'unknown', updatedAt: eng.now(), error: msg });
          }
          if (eng.consecutiveCowErrors >= MAX_CONSECUTIVE_COW_ERRORS) {
            // 严禁在 submitWork 内部 await cancelAllActiveBuyOrders，否则等待 inFlightOrderSubmits 会造成自等待死锁；
            // 且 CoW 连续 5xx 仅冻结新买单，绝不 triggerHalt 阻断退出卖单与残余平空！
            cowFreezeReason = `CoW 挂单连续异常 ${eng.consecutiveCowErrors} 次：${msg}`;
          }
        }
      }
    })().finally(() => {
      eng.inFlightOrderSubmits.delete(submitWork);
      try { releaseL205Quota?.(); } catch { /* best effort */ }
    });
    eng.inFlightOrderSubmits.add(submitWork);
    await submitWork;
    if (cowFreezeReason) {
      eng.freezeCowBuyLadder(cowFreezeReason);
      await eng.cancelAllActiveBuyOrders(cowFreezeReason, signal, 0);
      return;
    }
    if (vaultRejected) {
      // 链上金库拒签说明 epoch/paused/护栏/owner 可能已变更，立即 return 禁止穿透至 Kyber 通道，交由下一拍重跑完整 checkRiskAndMaybeHalt 与余额预检
      return;
    }
    // EOA 模式仅在接力新单确认 open 且未发生并发暂停/切态时，将原临期旧单纳入统一批量免费撤单队列（新单拒收/超时失败则保留旧单护航）
    if (postedOpen && openRelayTail && !isVaultLive) {
      rolloverCancelTargets.push(openRelayTail);
    }
  }

  // 4) EOA / 观察模式：所有档位接力新单落盘 open 后，合并 1 次批量撤掉被替换的临期旧单并原子落盘 eoa_rollover_canceled（Vault 保持 0 Gas 自然到期）
  await flushEoaRollover();

  // 5) 同步并行 KyberSwap DSLO 买单梯队（与 CoW 共享 maxTotalUsdc 预算与 Binance 对冲额度，不阻塞 CoW）
  if (eng.isQuoteContextValid(tickEpoch, tickSessionId) && (eng.mode !== 'live' || eng.blockReason === null)) {
    await eng.kyberChannel.syncBuyLadder(eng.kyberHost(tickEpoch, tickSessionId), {
      anchor,
      snap,
      strcLivePrice,
      cfg,
      effectiveHedgeRatio,
      strcRules,
      signal,
    });
  }
}

export async function cancelAllActiveBuyOrders(eng: ExecEngineHost,
  reason: string,
  signal: AbortSignal,
  waitInFlightMs = 2_000,
  options: { urgentGas?: boolean; allowAfterTipReceipt?: boolean; cowOrder?: ApyxCowOrderRecord } = {},
): Promise<void> {
  // 有界等待已进入 postOrder 的在途发单落定（响应 signal 并在上限退出），防止单笔挂起拖垮急停或 drain 撤单
  if (waitInFlightMs > 0 && eng.inFlightOrderSubmits.size > 0 && !signal.aborted) {
    await new Promise<void>(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, waitInFlightMs);
      timer.unref?.();
      signal.addEventListener('abort', finish, { once: true });
      void Promise.allSettled([...eng.inFlightOrderSubmits]).then(finish);
    });
  }
  if (eng.closed) return;
  // 覆盖 prepared / open / canceling / unknown 全部未终态买单，防止先前的撤单失败被跳过；
  // #68 P1：仅跳过活跃 2 确认预对冲态（provisional_hedging/provisional_hedged），未过期的 reorg_reverted 活买单必须撤销，防 CoW Solver 在平空后二次撮合成交造成裸多！
  const nowSec = Math.floor(eng.now() / 1000);
  const scope = options.cowOrder;
  if (scope) {
    await eng.retryUidOnlyCowCancels(signal, scope);
    // P1-D14（L225/L212）：CoW 预对冲终局盈余停机后同步按同 (vault, binanceAccountKey) 逐单硬撤活跃实盘 Kyber 买单与观察单
    const vault = eng.vaultAddress();
    const scopeVault = lower(scope.vaultAddress ?? scope.owner);
    const scopeAccount = scope.binanceAccountKey ?? null;
    const activeKyber = eng.store.listActiveKyberOrders().filter(o => o.side === 'buy' && nowSec < o.expiredAt);
    const liveVaultAll = vault && scopeVault === vault
      ? activeKyber.filter(o => isLiveKyberOrderInVault(o, vault) && !eng.hasProvenKyberCancel(o))
      : [];
    const scopedLiveKyber = liveVaultAll.filter(o => (o.binanceAccountKey ?? null) === scopeAccount);
    const hasOtherAccountKyber = liveVaultAll.some(o => (o.binanceAccountKey ?? null) !== scopeAccount);
    const observedKyber = activeKyber.filter(o => o.mode === 'observe');
    for (const [mode, orders] of [['observe', observedKyber], ['live', scopedLiveKyber]] as const) {
      if (orders.length === 0) continue;
      await eng.kyberChannel.cancelOrderBatch({ ...eng.kyberHost(), getMode: () => mode }, orders, reason, signal, {
        urgentGas: options.urgentGas,
        forceAdvanceNonce: false,
        allowAdvanceNonceFallback: !hasOtherAccountKyber,
        keepCancelingOnFailure: true,
        allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
      });
    }
    return;
  }
  const active = eng.store.listTrackingCowOrders().filter(
    o => o.side === 'buy_apx'
      && nowSec < o.validTo
      && !isFinalizingRolloverTail(o, nowSec)
      && canCancelProvisionalState(o, nowSec)
      && (o.status === 'prepared' || o.status === 'open' || o.status === 'canceling' || o.status === 'unknown'),
  );
  const activeKyber = eng.store.listActiveKyberOrders().filter(o => o.side === 'buy' && nowSec < o.expiredAt);
  const vault = eng.vaultAddress();
  const liveVaultCow = active.filter(o => o.mode === 'live' && o.walletMode === 'vault' && lower(o.owner) === vault);
  const liveVaultKyber = activeKyber.filter(o => isLiveKyberOrderInVault(o, vault) && !eng.hasProvenKyberCancel(o));
  // 两个通道均有本仓活买单时只广播一笔暂停；旧金库的 DSLO nonce 是否推进由回执对账核实。
  let pauseInFlight = false;
  if (
    eng.walletMode() === 'vault'
    && eng.onchainVault?.vaultVersion === 3
    && Boolean(options.urgentGas)
    && liveVaultCow.length > 0
    && liveVaultKyber.length > 0
  ) {
    const pauseRes = await eng.executeVaultOperatorTx(
      { kind: 'emergency_pause' },
      {
        reason,
        signal,
        urgentGas: true,
        allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
      },
    );
    if (pauseRes.tx?.status === 'sent' || pauseRes.broadcastOutcome === 'unknown') {
      pauseInFlight = true;
      const t = eng.now();
      const broadcastUnknown = pauseRes.broadcastOutcome === 'unknown';
      const pauseNote = broadcastUnknown ? 'emergency_pause 广播结果未知，待链上对账' : '已发送 emergency_pause，待链上对账';
      for (const o of liveVaultCow) {
        eng.store.updateCowOrder({
          ...o,
          status: 'canceling',
          cancelRequestedAt: broadcastUnknown ? o.cancelRequestedAt : (o.cancelRequestedAt ?? t),
          updatedAt: t,
          error: `${reason}（${pauseNote}）`,
        });
      }
      for (const ko of liveVaultKyber) {
        eng.store.updateKyberOrder({
          ...ko,
          status: 'canceling',
          cancelRequestedAt: broadcastUnknown ? ko.cancelRequestedAt : (ko.cancelRequestedAt ?? t),
          updatedAt: t,
          error: `${reason}（${pauseNote}）`,
        });
      }
    }
  }
  const remainingCow = pauseInFlight
    ? active.filter(o => !(o.mode === 'live' && o.walletMode === 'vault' && lower(o.owner) === vault)) : active;
  if (remainingCow.length > 0) {
    await eng.cancelOrderBatch(remainingCow, reason, signal, {
      urgentGas: options.urgentGas,
      cancelScope: 'wallet',
      allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
    });
  }
  // 冷启动后的会话模式可能与历史挂单不同。观察单只在本地撤，当前金库的实盘单保留链上硬撤语义。
  const observedKyber = activeKyber.filter(o => o.mode === 'observe');
  const keepCancelingOnFailure = Boolean(options.urgentGas || eng.status === 'halted' || eng.haltReason !== null);
  for (const [mode, orders] of [['observe', observedKyber], ['live', pauseInFlight ? [] : liveVaultKyber]] as const) {
    if (orders.length === 0) continue;
    await eng.kyberChannel.cancelOrderBatch({ ...eng.kyberHost(), getMode: () => mode }, orders, reason, signal, {
      urgentGas: options.urgentGas,
      forceAdvanceNonce: Boolean(options.urgentGas),
      keepCancelingOnFailure,
      allowAfterTipReceipt: options.allowAfterTipReceipt ?? true,
    });
  }
}

export function pendingVaultCancelUids(eng: ExecEngineHost, owner: string): Set<string> | null {
  const uids = new Set<string>();
  for (const tx of eng.store.listPendingVaultTxs(owner)) {
    if (tx.kind === 'bump_epoch' || tx.kind === 'emergency_pause') return null;
    if (tx.kind === 'invalidate_orders') {
      for (const uid of tx.orderUids) uids.add(uid.toLowerCase());
    }
  }
  return uids;
}

export function hasPendingVaultCancelFor(eng: ExecEngineHost, order: ApyxCowOrderRecord): boolean {
  const pending = eng.pendingVaultCancelUids(lower(order.vaultAddress ?? order.owner));
  return pending === null || pending.has(order.orderUid.toLowerCase());
}

function uidOnlyCowCancelScope(eng: ExecEngineHost, scope?: ApyxCowOrderRecord) {
  const owner = eng.tradingAddress(), walletMode = eng.walletMode(), vaultAddress = eng.vaultAddress();
  if (!owner || !walletMode || eng.closed || eng.draining || eng.rotatingOperator) return null;
  if (scope && (scope.walletMode !== walletMode || lower(scope.owner) !== owner || (scope.vaultAddress?.toLowerCase() ?? null) !== vaultAddress)) return null;
  const pending = walletMode === 'vault' ? eng.pendingVaultCancelUids(owner) : new Set<string>();
  if (pending === null) return null;
  return { owner, walletMode, vaultAddress, accountKey: scope ? scope.binanceAccountKey ?? null : undefined, pendingUids: [...pending], now: eng.now() };
}

export function scheduleUidOnlyCowCancelWake(eng: ExecEngineHost, signal: AbortSignal): void {
  if (signal.aborted || eng.closed || eng.draining || eng.rotatingOperator || eng.uidCancelDispatch) return;
  eng.clearUidCancelWake?.();
  const owner = eng.tradingAddress();
  if (!owner) return;
  const now = eng.now();
  const scope = uidOnlyCowCancelScope(eng);
  const due = scope && eng.store.nextUidOnlyCowCancelAt(scope);
  const pending = eng.walletMode() === 'vault' ? eng.store.pendingUidOnlyCowCancelReceipts(owner, now) : [];
  const pendingHashes = new Set(pending.map(tx => tx.hash));
  for (const hash of eng.confirmedUidCancelBlocks.keys()) if (!pendingHashes.has(hash)) eng.confirmedUidCancelBlocks.delete(hash);
  const receipts = pending.filter(tx => !eng.confirmedUidCancelBlocks.has(tx.hash));
  const interval = receipts.reduce((ms, tx) => Math.min(ms, Math.max(1000, Math.floor((tx.expiresAt - now) / 2))), ACTIVE_TICK_MS);
  eng.nextUidReceiptPollAt = receipts.length ? Math.min(eng.nextUidReceiptPollAt || Infinity, now + interval) : 0;
  const receiptAt = receipts.length && !eng.uidCancelReceiptWork ? eng.nextUidReceiptPollAt : Infinity;
  const next = Math.min(due ?? Infinity, receiptAt);
  if (!Number.isFinite(next)) return;
  const clear = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', clear);
    eng.clearUidCancelWake = null;
  };
  const timer = setTimeout(() => {
    clear();
    if (eng.closed || eng.draining || signal.aborted) return;
    if (receiptAt <= eng.now() && !eng.uidCancelReceiptWork) {
      eng.nextUidReceiptPollAt = eng.now() + interval;
      const receiptSignal = anySignal([signal, eng.loopStopCtrl.signal]);
      eng.uidCancelReceiptWork = eng.reconcilePendingVaultTxs(receiptSignal, new Set(receipts.map(tx => tx.hash)));
      void eng.uidCancelReceiptWork.finally(() => {
        eng.uidCancelReceiptWork = null;
        eng.scheduleUidOnlyCowCancelWake(signal);
      }).catch(error => eng.log(`核对 CoW 作废回执失败：${sanitizeExecError(error)}`));
    }
    void eng.retryUidOnlyCowCancels(signal).catch(error => {
      if (!eng.closed && !eng.draining && !signal.aborted) eng.log(`补撤已登记的 CoW UID 失败：${sanitizeExecError(error)}`);
    });
  }, Math.max(1, next - now));
  timer.unref?.();
  eng.clearUidCancelWake = clear;
  signal.addEventListener('abort', clear, { once: true });
}

const kyberUidRetryState = new WeakMap<ExecEngineHost, { nextAt: number; pendingKey: string }>();

export async function retryUidOnlyCowCancels(eng: ExecEngineHost, signal: AbortSignal, orderScope?: ApyxCowOrderRecord): Promise<void> {
  if (signal.aborted) return;
  if (eng.uidCancelDispatch) return eng.uidCancelDispatch;
  const scope = uidOnlyCowCancelScope(eng, orderScope);
  const vaultAddr = eng.vaultAddress();
  const walletMode = eng.walletMode();
  const canTryKyber = walletMode === 'vault'
    && Boolean(vaultAddr)
    && !eng.closed
    && !eng.draining
    && !eng.rotatingOperator
    && (!orderScope || (orderScope.walletMode === 'vault' && (orderScope.vaultAddress?.toLowerCase() ?? null) === vaultAddr));
  if (!scope && !canTryKyber) { eng.scheduleUidOnlyCowCancelWake(signal); return; }
  const orders = scope
    ? eng.store.claimUidOnlyCowCancelBatch({
      ...scope, limit: scope.walletMode === 'vault' ? VAULT_MAX_INVALIDATE_BATCH : COW_MAX_BATCH_CANCEL, retryMs: COW_UID_CANCEL_RETRY_MS,
    })
    : [];
  try {
    if (orders.length > 0) {
      const dispatchSignal = anySignal([signal, eng.loopStopCtrl.signal]);
      eng.uidCancelDispatch = eng.cancelOrderBatch(orders, '终局到账与预对冲不同，按已登记的 CoW UID 撤单', dispatchSignal, {
        cancelScope: 'uids', urgentGas: true, allowAfterTipReceipt: true,
      });
      await eng.uidCancelDispatch;
    } else if (canTryKyber && vaultAddr) {
      // P1-D14 + #90 P1-3（L222）：移除 listPendingVaultTxs.length === 0 硬拦截，交由 executeVaultOperatorTx(allowAfterTipReceipt: true)
      // 在前序 Vault 交易获 >=2 链尖确认后直接放行 nonce N+1，并配短冷却防 0 确认期刷日志与告警。
      const nowMs = eng.now();
      const nowSec = Math.floor(nowMs / 1000);
      const vaultLower = vaultAddr.toLowerCase();
      const scopeAccountKey = orderScope ? (orderScope.binanceAccountKey ?? null) : undefined;
      const host = { ...eng.kyberHost(), getMode: () => 'live' as const };
      const allLiveVaultKyber = eng.store.listActiveKyberOrders('live')
        .filter(o => o.side === 'buy' && nowSec < o.expiredAt && isLiveKyberOrderInVault(o, vaultLower) && !eng.hasProvenKyberCancel(o));
      const pendingKyberCancels = allLiveVaultKyber.filter(o =>
        o.status === 'canceling'
        && o.cancelRequestedAt === null
        && (scopeAccountKey === undefined || (o.binanceAccountKey ?? null) === scopeAccountKey)
        && !eng.kyberChannel.hasPendingCancel(host, o),
      );
      if (pendingKyberCancels.length > 0) {
        const pendingVaultTxs = eng.store.listPendingVaultTxs(vaultAddr);
        const pendingKey = pendingVaultTxs.map(tx => tx.txHash.toLowerCase()).sort().join(',');
        const retryState = kyberUidRetryState.get(eng);
        const cooledDown = pendingVaultTxs.length === 0
          || !retryState
          || retryState.pendingKey !== pendingKey
          || nowMs >= retryState.nextAt
          || nowMs < retryState.nextAt - COW_UID_CANCEL_RETRY_MS * 2;
        if (cooledDown) {
          const cancelHashes = new Set(pendingKyberCancels.map(o => o.orderHash.toLowerCase()));
          const cancelAccounts = new Set(pendingKyberCancels.map(o => o.binanceAccountKey ?? null));
          const hasOtherAccountKyber = allLiveVaultKyber.some(
            o => !cancelHashes.has(o.orderHash.toLowerCase()) && !cancelAccounts.has(o.binanceAccountKey ?? null),
          );
          const dispatchSignal = anySignal([signal, eng.loopStopCtrl.signal]);
          eng.uidCancelDispatch = eng.kyberChannel.cancelOrderBatch(
            host,
            pendingKyberCancels,
            '终局到账与预对冲不同，补撤同作用域 Kyber 活买单',
            dispatchSignal,
            {
              urgentGas: true,
              forceAdvanceNonce: false,
              allowAdvanceNonceFallback: !hasOtherAccountKyber,
              keepCancelingOnFailure: true,
              allowAfterTipReceipt: true,
            },
          );
          await eng.uidCancelDispatch;
          const remaining = pendingKyberCancels.filter(o => {
            const latest = eng.store.getKyberOrder(o.orderHash);
            return latest && latest.status === 'canceling' && latest.cancelRequestedAt === null
              && !eng.kyberChannel.hasPendingCancel(host, latest) && !eng.hasProvenKyberCancel(latest);
          });
          const afterPending = eng.store.listPendingVaultTxs(vaultAddr);
          if (remaining.length > 0 && afterPending.length > 0) {
            const afterMs = eng.now();
            const minExpireMs = remaining.reduce((min, o) => Math.min(min, o.expiredAt * 1000), Infinity);
            const cooldownMs = Math.max(1_000, Math.min(COW_UID_CANCEL_RETRY_MS, Math.floor((minExpireMs - afterMs) / 2)));
            kyberUidRetryState.set(eng, {
              nextAt: afterMs + cooldownMs,
              pendingKey: afterPending.map(tx => tx.txHash.toLowerCase()).sort().join(','),
            });
          } else {
            kyberUidRetryState.delete(eng);
          }
        }
      } else {
        kyberUidRetryState.delete(eng);
      }
    }
  } finally {
    eng.uidCancelDispatch = null;
    eng.scheduleUidOnlyCowCancelWake(signal);
  }
}

export function computeValidToSec(eng: ExecEngineHost,
  nowSec: number,
  cfg: ApyxExecConfig,
  vault: ApyxOnchainVaultState | null,
  wallet: ApyxOnchainWalletState | null,
  overrideTtlSec?: number,
): number {
  return eng.computeOrderWindowSec(nowSec, cfg, vault, wallet, overrideTtlSec).validTo;
}

/**
 * 联合计算 CoW 订单 validTo 与 CowSignerVault v2 的 validFrom（uint32）：
 * - 有链上估计块时间时令 refSec = estBlockSec，绝不被较慢本机时间拖低 validFrom，也严禁将 validFrom 推到 estBlockSec 之后；
 * - 严格满足 validTo <= validFrom + maxOrderDuration；
 * - 若钳制后 validTo - nowSec < COW_MIN_TTL_SEC 或 hasEstBlock && validTo <= estBlockSec + 10，返回 invalidReason 交调用方拒签/跳过；
 * - 支持红线 #1 的短 validTo=120s 覆盖。
 */
export function computeOrderWindowSec(eng: ExecEngineHost,
  nowSec: number,
  cfg: ApyxExecConfig,
  vault: ApyxOnchainVaultState | null,
  wallet: ApyxOnchainWalletState | null,
  overrideTtlSec?: number,
): { validTo: number; validFrom: number; hasEstBlock: boolean; estBlockSec: number; invalidReason: string | null } {
  const ttlSec = overrideTtlSec ?? cfg.orderTtlSec;
  let validTo = nowSec + ttlSec;
  let estBlockSec = nowSec;
  let hasEstBlock = false;
  if (vault && vault.maxOrderDuration !== null && wallet !== null) {
    const blockSec = Math.floor(wallet.blockTimestamp / 1000);
    const checkedSec = Math.floor(wallet.checkedAt / 1000);
    const skewSec = checkedSec - blockSec;
    const elapsedSec = nowSec - checkedSec;
    if (
      Math.abs(skewSec) <= 60
      && elapsedSec >= -5
      && elapsedSec <= MAX_VALID_TO_EXTRAPOLATE_SEC
      && vault.maxOrderDuration > 10
    ) {
      estBlockSec = blockSec + Math.max(0, elapsedSec);
      hasEstBlock = true;
      const clamped = estBlockSec + vault.maxOrderDuration - 10;
      if (clamped > estBlockSec && clamped > nowSec) {
        const floorSec = nowSec + COW_MIN_TTL_SEC;
        validTo = Math.min(validTo, Math.max(clamped, floorSec));
      }
    }
  }
  const maxDur = vault?.maxOrderDuration ?? null;
  const refSec = hasEstBlock ? estBlockSec : nowSec;
  let validFrom = Math.max(1, refSec - 15);
  if (maxDur !== null && maxDur > 0 && validTo > validFrom + maxDur) {
    validFrom = Math.max(1, Math.min(refSec, validTo - maxDur));
    // 严禁将 validFrom 推到 estBlockSec 之后；若仍超出 validFrom + maxDur，同步钳制 validTo（与 CowSignerVault.sol:474 严格一致）
    if (validTo > validFrom + maxDur) {
      validTo = validFrom + maxDur;
    }
  }
  let invalidReason: string | null = null;
  if (validTo - nowSec < COW_MIN_TTL_SEC) {
    invalidReason = `订单有效窗口不足：钳制后剩余有效期 ${validTo - nowSec}s 低于最小要求 ${COW_MIN_TTL_SEC}s（now=${nowSec}${hasEstBlock ? `, estBlock=${estBlockSec}` : ''}, validFrom=${validFrom}, validTo=${validTo}）`;
  } else if (hasEstBlock && validTo <= estBlockSec + 10) {
    invalidReason = `订单链上剩余窗口不足：钳制后 validTo(${validTo}) 距估计区块时间 estBlock(${estBlockSec}) 仅 ${validTo - estBlockSec}s（需 > 10s）`;
  }
  return { validTo, validFrom, hasEstBlock, estBlockSec, invalidReason };
}

export async function cancelOrderBatch(eng: ExecEngineHost,
  orders: readonly ApyxCowOrderRecord[],
  reason: string,
  signal: AbortSignal,
  options: { rolloverCancel?: boolean; urgentGas?: boolean; allowAfterTipReceipt?: boolean; cancelScope?: 'uids' | 'wallet' } = {},
): Promise<void> {
  const nowMs = eng.now();
  const obs = orders.filter(o => o.mode === 'observe');
  for (const o of obs) {
    try {
      eng.store.updateCowOrder({ ...o, status: 'canceled', cancelRequestedAt: nowMs, updatedAt: nowMs, error: reason });
    } catch (err) {
      eng.log(`更新观察撤单状态失败：${sanitizeExecError(err)}`);
    }
  }
  // 已登记按 UID 的意图由独立队列限频重投。订单簿 open / 404 不能触发额外发送或覆盖已送达时间。
  const live = orders.filter(o => o.mode === 'live' && (options.cancelScope || !eng.store.isUidOnlyCowCancel(o.orderUid)));
  if (live.length === 0 || !eng.wallet) return;

  const curMode = eng.walletMode()!;
  const tradeAddr = eng.tradingAddress()!;
  const epoch = eng.walletEpoch;
  const nowSec = Math.floor(nowMs / 1000);
  const matched: ApyxCowOrderRecord[] = [];
  for (const order of live.filter(o => o.walletMode === curMode && lower(o.owner) === tradeAddr)) {
    // P0-1：非 rolloverCancel 场景严格跳过已过期活单与 finalizing 尾巴（rolloverCancel 允许落盘 EOA 标记，但发往 CoW 撤单仍严格过滤 nowSec < validTo）
    if (!options.rolloverCancel && (nowSec >= order.validTo || isFinalizingRolloverTail(order, nowSec))) {
      continue;
    }
    const orphan = order.side === 'buy_apx' ? order.tierIndex === null : order.positionId === null;
    if (orphan) {
      // 旧库也可能已有孤儿行。发起新的撤销前重新核实本模块签名与 Vault 当前代次（兼容新旧无特征 appDataHash）。
      try {
        const remote = await eng.cow.getOrder(order.orderUid, signal);
        if (!remote || !isKnownCowAppDataHash(remote.appDataHash)) throw new Error('孤儿单缺少本模块的签名订单');
        verifyApyxCowOrder(remote, tradeAddr, order.signingScheme, order);
        const rpc = eng.rpcForWallet(eng.wallet, signal);
        const fill = await eng.readCowFillAt(rpc, order.orderUid);
        if (fill.amount !== 0n || fill.coversExpiry || nowMs >= order.validTo * 1000) continue;
        const proof = await verifyCowOrphanApproval(
          rpc,
          fill.hash,
          apyxCowApproval(remote, walletVaultDomain(eng.wallet) ?? undefined),
          tradeAddr,
          eng.operatorAddress()!,
          eng.wallet.mode === 'vault' ? eng.wallet.expectedOwner : undefined,
        );
        if (!proof.current) throw new Error('孤儿单的签名或 Vault 代次无法确认');
      } catch (error) {
        if (!signal.aborted && epoch === eng.walletEpoch) eng.notePendingCowOrder(order, sanitizeExecError(error));
        continue;
      }
    }
    matched.push(order);
  }
  if (epoch !== eng.walletEpoch || signal.aborted) return;
  const mismatched = live.filter(o => o.walletMode !== curMode || lower(o.owner) !== tradeAddr);
  for (const o of mismatched) {
    eng.log(`跳过非当前钱包挂单 ${o.orderUid.slice(0, 12)}（owner=${o.owner.slice(0, 8)}, mode=${o.walletMode}），保持只读追踪至到期`);
  }
  if (matched.length === 0) return;

  if (curMode === 'eoa') {
    // EOA 模式先尽量落库为 canceling（暂不写入 cancelRequestedAt，待 CoW 撤单成功再刷新）；即便 SQLite 写失败也不阻断发出紧急链下撤单
    for (const o of matched) {
      try {
        if (options.rolloverCancel && eng.store.markCowEoaRolloverCanceling(o.orderUid, nowMs, reason)) {
          continue;
        }
        eng.store.updateCowOrder({
          ...o,
          status: 'canceling',
          cancelRequestedAt: o.cancelRequestedAt,
          updatedAt: nowMs,
          error: reason,
        });
      } catch (err) {
        eng.log(`落盘 canceling 失败（仍继续发送 CoW 链下撤单）：${sanitizeExecError(err)}`);
      }
    }
    // P0-1：EOA 发送撤单严格过滤 nowSec < o.validTo，按 validTo DESC 优先最新活单并按 COW_MAX_BATCH_CANCEL(50) 分批签名发送
    const sendNowSec = Math.floor(eng.now() / 1000);
    const toSendEoa = matched
      .filter(o => sendNowSec < o.validTo)
      .sort((a, b) => (b.validTo - a.validTo) || (b.createdAt - a.createdAt));
    for (let i = 0; i < toSendEoa.length; i += COW_MAX_BATCH_CANCEL) {
      if (signal.aborted || eng.closed || epoch !== eng.walletEpoch) break;
      const batch = toSendEoa.slice(i, i + COW_MAX_BATCH_CANCEL);
      try {
        const signed = signCowCancellations(batch.map(o => o.orderUid), walletOperatorPrivateKey(eng.requireActiveWalletOnDisk()));
        await eng.cow.cancelOrders(signed.payload, signal);
        eng.consecutiveCowErrors = 0;
        const ackMs = eng.now();
        for (const o of batch) {
          try {
            const cur = eng.store.getCowOrder(o.orderUid) ?? o;
            if (cur.status === 'canceling' || cur.status === 'open' || cur.status === 'prepared' || cur.status === 'unknown') {
              eng.store.updateCowOrder({
                ...cur,
                status: 'canceling',
                cancelRequestedAt: ackMs,
                updatedAt: ackMs,
                error: reason,
              });
            }
          } catch (err) {
            eng.log(`回写撤单确认时间失败：${sanitizeExecError(err)}`);
          }
        }
      } catch (error) {
        eng.log(`批量撤单 CoW 请求失败（第 ${Math.floor(i / COW_MAX_BATCH_CANCEL) + 1} 批 ${batch.length} 笔，保持 canceling 将在下一拍继续重撤）：${sanitizeExecError(error)}`);
      }
    }
    return;
  }

  // Vault 模式：走链上白名单 invalidateOrders / bumpOrderEpoch（大批量 >8 或高 Gas 失败时自动回退省 8x Gas 的 bumpOrderEpoch + L084 高 Gas 预算）
  for (const o of matched) {
    try {
      eng.store.updateCowOrder({
        ...o,
        status: 'canceling',
        cancelRequestedAt: o.cancelRequestedAt,
        updatedAt: nowMs,
        error: reason,
      });
    } catch (err) {
      eng.log(`落盘 Vault canceling 失败：${sanitizeExecError(err)}`);
    }
  }
  const vaultNowSec = Math.floor(eng.now() / 1000);
  // P0-1：严格过滤未过期活单并按 validTo DESC（最新活单优先）排序，杜绝截断最新活单
  const toCancelNow = matched
    .filter(o => vaultNowSec < o.validTo && o.cancelRequestedAt === null && !eng.hasPendingVaultCancelFor(o))
    .sort((a, b) => (b.validTo - a.validTo) || (b.createdAt - a.createdAt));
  if (toCancelNow.length === 0) return;
  const allowAfterTipReceipt = Boolean(options.allowAfterTipReceipt || options.urgentGas);
  const pendingVaultTxs = eng.store.listPendingVaultTxs(tradeAddr);
  if (pendingVaultTxs.length > 0 && !allowAfterTipReceipt) {
    eng.log(`Vault 存在 ${pendingVaultTxs.length} 笔在途链上交易等待确认，暂缓普通撤单（${toCancelNow.length} 笔，原因：${reason}）`);
    return;
  }
  if (
    !options.urgentGas
    && eng.onchainWallet
    && eng.lastVaultCancelFailEthWei !== null
    && BigInt(eng.onchainWallet.ethWei) <= BigInt(eng.lastVaultCancelFailEthWei)
    && nowMs - eng.lastVaultCancelFailAt < VAULT_CANCEL_FAIL_ALERT_MS
  ) {
    return;
  }

  const cancelAccounts = new Set(toCancelNow.map(o => o.binanceAccountKey ?? null));
  const cancelUids = new Set(toCancelNow.map(o => o.orderUid));
  // 预对冲终局差异只撤已落盘的 UID。逐笔重试和冷启动补撤都要保留同库的其他签名。
  const uidOnly = options.cancelScope === 'uids';
  const requiresUidInvalidation = uidOnly || eng.store.listTrackingCowOrders('live').some(
    o => o.walletMode === 'vault' && lower(o.owner) === tradeAddr && !cancelUids.has(o.orderUid)
      && (o.side === 'sell_apx' || (o.validTo > vaultNowSec && !cancelAccounts.has(o.binanceAccountKey ?? null))),
  );
  const preferBumpEpoch = toCancelNow.length > VAULT_BUMP_EPOCH_BATCH_THRESHOLD && !requiresUidInvalidation;
  let usedBumpEpoch = false;
  let coveredOrders: ApyxCowOrderRecord[] = toCancelNow.slice(0, VAULT_MAX_INVALIDATE_BATCH);
  const overflowCount = !preferBumpEpoch && toCancelNow.length > VAULT_MAX_INVALIDATE_BATCH
    ? toCancelNow.length - coveredOrders.length
    : 0;
  if (overflowCount > 0) {
    const overflowMsg = `Vault 待撤未过期活买单共 ${toCancelNow.length} 笔超过单批上限 ${VAULT_MAX_INVALIDATE_BATCH}，已按 UID 优先作废最新 ${coveredOrders.length} 笔，尚余 ${overflowCount} 笔保持 canceling 待后续批次继续作废`;
    eng.log(overflowMsg);
    eng.onAlert?.('apyx-fault', `【Apyx Vault 分批作废告警】${overflowMsg}`);
  }
  let res: { tx: ApyxVaultTxRecord | null; broadcastOutcome?: 'sent' | 'unknown' | 'rejected'; error?: string; errorCode?: string };

  if (preferBumpEpoch) {
    usedBumpEpoch = true;
    coveredOrders = toCancelNow;
    res = await eng.executeVaultOperatorTx({ kind: 'bump_epoch' }, {
      reason: `${reason}（待撤 ${toCancelNow.length} 笔，自动改用 O(1) bumpOrderEpoch 省 Gas 全撤）`,
      signal,
      throwOnError: false,
      urgentGas: options.urgentGas ?? true,
      allowAfterTipReceipt,
    });
  } else {
    const action: VaultOperatorTxAction = { kind: 'invalidate_orders', orderUids: coveredOrders.map(o => o.orderUid.toLowerCase()) };
    res = await eng.executeVaultOperatorTx(action, {
      reason,
      signal,
      throwOnError: false,
      urgentGas: options.urgentGas,
      allowAfterTipReceipt,
      // 本批排除了已有交易覆盖的 UID，不能用同 nonce 替换另一批尚未确认的作废。
      scopedCowCancel: uidOnly,
    });
    const ethWeiNow = eng.onchainWallet ? BigInt(eng.onchainWallet.ethWei) : 0n;
    const canTryBumpFallback = !res.tx && (
      res.errorCode === 'fee_too_high'
      || res.errorCode === 'gas_too_high'
      || (res.errorCode === 'low_eth_gas' && toCancelNow.length >= 2 && ethWeiNow >= VAULT_DRAIN_MIN_ETH_WEI)
    );
    // P0-4（L222）+ #90 P2-1：若因同 nonce 在途逐单撤单不相交被拒（vault_tx_pending），仅聚合当前 operator 最高 nonce 的同类在途撤单
    if (!res.tx && res.errorCode === 'vault_tx_pending' && options.urgentGas && !uidOnly) {
      const opAddr = eng.operatorAddress()?.toLowerCase() ?? null;
      const pendingForOp = opAddr
        ? eng.store.listPendingVaultTxs(tradeAddr).filter(tx => lower(tx.operatorAddress) === opAddr)
        : [];
      const maxPendingNonce = pendingForOp.reduce((max, tx) => Math.max(max, tx.nonce), -1);
      const pendingInvalidateUids = new Set<string>();
      for (const tx of pendingForOp) {
        if (tx.kind === 'invalidate_orders' && tx.nonce === maxPendingNonce) {
          for (const u of tx.orderUids) pendingInvalidateUids.add(u.toLowerCase());
        }
      }
      if (pendingInvalidateUids.size > 0) {
        const unionUids = [...new Set([...pendingInvalidateUids, ...action.orderUids])];
        if (unionUids.length <= VAULT_MAX_INVALIDATE_BATCH) {
          res = await eng.executeVaultOperatorTx({ kind: 'invalidate_orders', orderUids: unionUids }, {
            reason: `${reason}（同 nonce 并集覆盖在途撤单）`,
            signal,
            throwOnError: false,
            urgentGas: true,
            allowAfterTipReceipt,
            scopedCowCancel: false,
          });
        } else if (!requiresUidInvalidation) {
          usedBumpEpoch = true;
          coveredOrders = toCancelNow;
          res = await eng.executeVaultOperatorTx({ kind: 'bump_epoch' }, {
            reason: `${reason}（同 nonce 撤单并集超批限，自动升级 bumpOrderEpoch）`,
            signal,
            throwOnError: false,
            urgentGas: true,
            allowAfterTipReceipt,
          });
        }
      }
    }
    if (canTryBumpFallback && !requiresUidInvalidation && (allowAfterTipReceipt || eng.store.listPendingVaultTxs(tradeAddr).length === 0)) {
      // P1-10 + L084：高 Gas / 费用超限（且 Operator 仍有非零 ETH）时自动回退省 8x Gas 的 O(1) bumpOrderEpoch（启用减险独立高 Gas 预算）
      eng.log(`Vault invalidateOrders 因 ${res.errorCode} 受阻，自动回退 O(1) bumpOrderEpoch() 全撤`);
      usedBumpEpoch = true;
      coveredOrders = toCancelNow;
      res = await eng.executeVaultOperatorTx({ kind: 'bump_epoch' }, {
        reason: `${reason}（高 Gas 自动回退 bumpOrderEpoch 全撤）`,
        signal,
        throwOnError: false,
        urgentGas: true,
        allowAfterTipReceipt,
      });
    } else if (canTryBumpFallback && requiresUidInvalidation && !options.urgentGas && res.errorCode === 'fee_too_high' && (allowAfterTipReceipt || eng.store.listPendingVaultTxs(tradeAddr).length === 0)) {
      // 需要保留同金库其他订单时，启用减险 Gas 预算重试按 UID 作废（P2-49 透传 scopedCowCancel）。
      res = await eng.executeVaultOperatorTx(action, {
        reason: `${reason}（L084 高 Gas 减险通道）`,
        signal,
        throwOnError: false,
        urgentGas: true,
        allowAfterTipReceipt,
        scopedCowCancel: uidOnly,
      });
    }
  }

  if (!res.tx && res.error) {
    eng.log(`Vault 链上批量作废未发出：${res.error}`);
  }
  if (res.tx && res.tx.status === 'sent' && res.broadcastOutcome === 'unknown') {
    // P2-4：广播结果不确定时绝不清除失败冻结标志，也不写死 cancelRequestedAt，发明确告警等待后续链上核对/RBF 重播
    const unknownMsg = `Vault 链上作废交易（${res.tx.kind}，${res.tx.txHash.slice(0, 12)}…）广播结果待核对（${res.error ?? 'unknown'}），保留冻结标志与未确认标记持续对账`;
    eng.log(unknownMsg);
    eng.onAlert?.('apyx-fault', `【Apyx Vault 链上作废广播结果待核对】${unknownMsg}`);
    return;
  }
  if (res.tx && res.tx.status === 'sent') {
    // P2-3：回退 bump_epoch 或 L084 高 Gas 通道成功发出后，清除前次 invalidateOrders 失败写入的冻结标志
    eng.lastVaultCancelFailAt = 0;
    eng.lastVaultCancelFailEthWei = null;
    if (eng.blockReason?.startsWith('Vault 链上风控交易')) {
      eng.blockReason = null;
    }
    // P2-3：bumpOrderEpoch() 在链上作废该金库全部旧 epoch 挂单，需同步将同金库所有旧 epoch 活动挂单标记为 canceling
    const targetsToMark = new Map<string, ApyxCowOrderRecord>();
    for (const o of coveredOrders) targetsToMark.set(o.orderUid, o);
    const ackMs = eng.now();
    const ackSec = Math.floor(ackMs / 1000);
    if (usedBumpEpoch) {
      for (const o of eng.store.listTrackingCowOrders('live')) {
        if (
          o.walletMode === 'vault'
          && lower(o.owner) === tradeAddr
          && canCancelProvisionalState(o, ackSec)
          && !isFinalizingRolloverTail(o, ackSec)
          && (o.status === 'open' || o.status === 'prepared' || o.status === 'canceling' || o.status === 'unknown')
        ) {
          targetsToMark.set(o.orderUid, o);
        }
      }
    }
    for (const o of targetsToMark.values()) {
      try {
        const cur = eng.store.getCowOrder(o.orderUid) ?? o;
        if (cur.status === 'canceling' || cur.status === 'open' || cur.status === 'prepared' || cur.status === 'unknown') {
          eng.store.updateCowOrder({
            ...cur,
            status: 'canceling',
            cancelRequestedAt: ackMs,
            updatedAt: ackMs,
            error: reason,
          });
        }
      } catch (err) {
        eng.log(`回写 Vault 链上撤单时间失败：${sanitizeExecError(err)}`);
      }
    }
  }
}
