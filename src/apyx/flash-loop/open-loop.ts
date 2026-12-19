// Apyx 闪电循环贷块头/日志/MEV-Share 触发评估与原子循环贷开仓执行子模块。
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ContractError } from '../../contracts.ts';
import { lower } from '../../mev/codec.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_DECIMALS, APYX_HEDGE_SYMBOL } from '../contracts.ts';
import { evaluateStrcFundingGate, hedgeAccountKey } from '../exec-types.ts';
import { submitFlashLoopTransaction } from '../flash-loop-builder.ts';
import type { SubmitFlashLoopTxResult } from '../flash-loop-builder.ts';
import { encodeExecuteFlashLoopCall } from '../flash-loop-codec.ts';
import { compareApyDiscountPct, computeApyFullNavMetrics, computeDynamicFeePlan, estimateFlashLoopOpenNetEv, solveOptimalFlashLoopSize, verifyQuotePostLtvAndDiscount } from '../flash-loop-math.ts';
import { quoteBestFlashLoopRoute } from '../flash-loop-router.ts';
import type { FlashLoopRouteCandidate } from '../flash-loop-router.ts';
import type { FlashLoopPositionInsert, FlashLoopPositionRecord, FlashLoopTxRecord } from '../flash-loop-store.ts';
import { FLASH_LOOP_CONFIG_BOUNDS, computeBuyPrice1e8, maxBorrowForCollateral, maxFlashForCollateral, planFlashLoopSizing, resolveFlashLoopEntryPolicy, sanitizeFlashLoopError } from '../flash-loop-types.ts';
import type { FlashLoopEntryPolicy, FlashLoopMode, FlashLoopRouterPreference, FlashLoopSizingPlan } from '../flash-loop-types.ts';
import { flashLoopExpectedCodeHash, flashLoopIdentityPrivateKey, flashLoopMarketId, flashLoopOperatorAddress, flashLoopVaultAddress, planFlashLoopOperatorTx, signFlashLoopOperatorTx } from '../flash-loop-wallet.ts';
import type { FlashLoopOnchainStatus } from '../flash-loop-wallet.ts';
import type { BlockHeadInfo, CurveSwapLogEvent } from '../flash-loop-watcher.ts';
import { submitMevShareBackrunBundle } from '../mev-share.ts';
import type { MevShareHintEvent } from '../mev-share.ts';
import type { ApyxSnapshotView } from '../model.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { DEFAULT_MAX_DISCOUNT_PCT, PREVIEW_DUMMY_OPERATOR, PREVIEW_DUMMY_VAULT, STRC_MAX_STALE_MS, buildLocalCurvePoolBundle, clampPriorityFeeForCap, minFlashLoopEquityRaw, openingBasis, serializeCandidate, serializeSizing } from './types.ts';
import type { OpenTxContext } from './types.ts';

export function onCurveSwapLog(eng: FlashLoopEngineHost, event: CurveSwapLogEvent): void {
  if (event.removed || eng.closed || eng.draining || eng.status !== 'running') return;
  const t = eng.now();
  if (t - eng.lastSwapTriggerAt < 1_500) return;
  eng.lastSwapTriggerAt = t;
  eng.onWakeFeed?.();
  const targetBlock = event.blockNumber ?? eng.lastBlockNumber ?? eng.getMonitorSnapshot().blockNumber;
  if (targetBlock !== null && targetBlock > 0) {
    eng.onBlockHead(targetBlock);
  }
}

export async function onMevShareHint(eng: FlashLoopEngineHost, hint: MevShareHintEvent): Promise<void> {
  if (
    eng.closed || eng.draining || eng.status !== 'running' || eng.mode !== 'live'
    || !eng.configState.config.mevShareEnabled || !eng.wallet
  ) {
    return;
  }
  // P1-13：单飞锁 + hint.hash LRU 去重（上限 256）+ 2s 节流，防止突发 SSE 提示并发撞锁/刷爆 RPC
  if (eng.mevShareInFlight) return;
  const hintHashLower = hint.hash.toLowerCase();
  if (eng.mevShareSeenHints.has(hintHashLower)) return;
  const t = eng.now();
  if (eng.lastMevShareAttemptAt > 0 && t - eng.lastMevShareAttemptAt < 2_000) return;
  eng.mevShareSeenHints.set(hintHashLower, t);
  while (eng.mevShareSeenHints.size > 256) {
    const oldestKey = eng.mevShareSeenHints.keys().next().value;
    if (oldestKey === undefined) break;
    eng.mevShareSeenHints.delete(oldestKey);
  }
  eng.lastMevShareAttemptAt = t;
  eng.mevShareInFlight = true;
  try {
    const tickEpoch = eng.controlEpoch;
    const tickSessionId = eng.sessionId;
    if (eng.store.listPendingExecTxs('live', eng.vaultAddress(), eng.operatorAddress()).length > 0) return;
    if (eng.cooldownUntil !== null && t < eng.cooldownUntil) return;
    const snap = eng.getMonitorSnapshot();
    const strc = await eng.sampleStrcPrice(snap, eng.ioStopCtrl.signal);
    if (eng.controlEpoch !== tickEpoch || eng.status !== 'running' || eng.ioStopCtrl.signal.aborted) return;
    const ctx = eng.deriveMarketContext(snap, strc.price, eng.mode, strc.fromBinanceConnector);
    const gate = eng.checkOpenSafetyGates(snap, strc.fresh, ctx, t, { checkOpportunity: false, forMevShare: true });
    if (!gate.ok) {
      // P1 #8：MEV-Share hint 路径必须尊重安全门禁的熔断结果（如 cr_step_drop / apy_vault_rate_drawdown / apx_supply_spike / vault_paused）
      if (gate.halt) {
        await eng.triggerHalt(gate.message, gate.haltKind ?? 'security');
      } else if (!gate.silent) {
        eng.lastError = gate.message;
      }
      return;
    }
    // 仅在折价已接近触发区或同块大额 swap hint 时尝试同块 Backrun（canRevert=false 零失败 Gas）
    const hintPolicy = resolveFlashLoopEntryPolicy(
      eng.configState.config,
      ctx.discountPct,
      { requiresStrcHedge: ctx.marketMeta.requiresStrcHedge, offHours: ctx.offHours },
    );
    if (ctx.discountPct !== null && ctx.discountPct < hintPolicy.entryMinDiscountPct - 2) return;
    const baseBlock = eng.lastBlockNumber ?? eng.onchainStatus?.blockNumber ?? snap.blockNumber ?? 0;
    if (baseBlock <= 0) return;
    await eng.executeOpenLoop({
      blockNumber: baseBlock,
      snap,
      ctx,
      routerPreference: eng.configState.config.routerPreference,
      equityUsdc: eng.configState.config.equityPerTradeUsdc,
      expectedEpoch: tickEpoch,
      expectedSessionId: tickSessionId,
      signal: eng.ioStopCtrl.signal,
      manual: false,
      mevShareHint: hint,
    }).catch(err => {
      eng.log(`MEV-Share Backrun 跳过（${hint.hash.slice(0, 12)}）：${sanitizeFlashLoopError(err)}`);
    });
  } finally {
    eng.mevShareInFlight = false;
  }
}

/** 单飞处理区块头推进：新块到达立即调度块 N+1 评估，并发到达时合并至最新块号绝不重叠。 */
export function onBlockHead(eng: FlashLoopEngineHost, blockNumber: number, head?: BlockHeadInfo): void {
  if (eng.closed || eng.draining) return;
  if (head && (eng.lastBlockHead === null || head.number >= eng.lastBlockHead.number)) {
    eng.lastBlockHead = head;
  }
  if (eng.lastBlockNumber === null || blockNumber > eng.lastBlockNumber) {
    eng.lastBlockNumber = blockNumber;
  }
  if (eng.blockEvalInFlight) {
    eng.pendingBlockNumber = Math.max(eng.pendingBlockNumber ?? 0, blockNumber);
    return;
  }
  const run = async (initialBlock: number): Promise<void> => {
    let currentBlock: number | null = initialBlock;
    while (currentBlock !== null && !eng.closed && !eng.draining && eng.status === 'running') {
      const blockToEval = currentBlock;
      eng.pendingBlockNumber = null;
      try {
        await eng.evaluateBlock(blockToEval, eng.ioStopCtrl.signal);
      } catch (error) {
        eng.lastError = sanitizeFlashLoopError(error);
        eng.log(`区块 #${blockToEval} 评估异常：${eng.lastError}`);
      }
      currentBlock = eng.pendingBlockNumber;
    }
  };
  const p = run(blockNumber).finally(() => {
    if (eng.blockEvalInFlight === p) eng.blockEvalInFlight = null;
  });
  eng.blockEvalInFlight = p;
}

export async function evaluateBlock(eng: FlashLoopEngineHost, blockNumber: number, signal: AbortSignal): Promise<void> {
  if (eng.closed || eng.draining || eng.status !== 'running' || signal.aborted) return;
  const tickEpoch = eng.controlEpoch;
  const tickSessionId = eng.sessionId;
  const cfg = eng.configState.config;
  const t = eng.now();
  eng.lastTickAt = t;

  // 1) 首要结清在途链上交易与未终局 tip_confirmed 交易（Stage 1 + Stage 2 统一经 reconcileQueue 串行执行）
  await eng.reconcilePendingTxs(signal);
  if (eng.controlEpoch !== tickEpoch || eng.status !== 'running' || signal.aborted) return;

  // 1.5) P2：恢复前拍因瞬时 Binance 只读故障暂缓对冲的 hedging 持仓
  await eng.retryPendingHedgingPositions(signal);
  if (eng.controlEpoch !== tickEpoch || eng.status !== 'running' || signal.aborted) return;

  // 2) Phase 1 S4：并行执行链上金库刷新、STRC 盘口采样与 L205 检查，压缩端到端延迟
  const snap = eng.getMonitorSnapshot();
  const needL205 = eng.mode === 'live' && eng.hedgeActiveForCurrentConfig();
  const [, strc] = await Promise.all([
    eng.wallet ? eng.refreshWalletOnchainState(signal, eng.mode === 'live', undefined, true) : Promise.resolve(false),
    eng.activeMarketMeta().requiresStrcHedge
      ? eng.sampleStrcPrice(snap, signal)
      : Promise.resolve({ price: null, fresh: true, fromBinanceConnector: false }),
    needL205 ? eng.refreshL205Status(signal, false) : Promise.resolve(),
  ]);
  if (eng.controlEpoch !== tickEpoch || eng.status !== 'running' || signal.aborted) return;

  // 3) 检查 STRC 急跌熔断（仅 USDC/STRC 市场）
  if (eng.activeMarketMeta().requiresStrcHedge && strc.fresh) {
    const drop5m = eng.computeStrcDrop5mPct();
    if (drop5m !== null && drop5m >= cfg.maxStrcDropPct) {
      eng.cooldownUntil = t + cfg.cooldownSec * 1000;
      eng.lastError = `STRC 5 分钟急跌 ${drop5m.toFixed(2)}%（>= ${cfg.maxStrcDropPct}%），暂停新开循环贷 ${cfg.cooldownSec}s`;
      eng.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 急跌熔断】${eng.lastError}`);
    }
  }

  const ctx = eng.deriveMarketContext(snap, strc.price, eng.mode, strc.fromBinanceConnector);

  // 4) 基本面异常前置核查（apyVaultRate 回撤 / apxTotalSupply 增发 / Capped CR 单轮骤降）
  const fundamental = eng.checkFundamentalAnomalies(snap, ctx);
  if (!fundamental.ok && fundamental.halt) {
    await eng.triggerHalt(fundamental.message, fundamental.haltKind);
    return;
  }

  // 5) 检查已对冲持仓的自动回归退出、周末投影 LTV 降杠杆与紧急 LTV 减仓（不受开仓冷却、借款利息或 100% 利用率阻塞！）
  await eng.evaluateActivePositionExits(blockNumber, ctx, signal, tickEpoch, tickSessionId);
  if (eng.controlEpoch !== tickEpoch || eng.status !== 'running' || signal.aborted) return;

  // 6) 开仓门禁检查
  if (!eng.canOpenNewLoop(snap, strc.fresh, ctx, t)) {
    eng.persistAliveHeartbeat();
    return;
  }

  // 7) 执行开仓规划、并行比价与（观察演练 / 实盘块 N+1 提交）
  await eng.executeOpenLoop({
    blockNumber,
    snap,
    ctx,
    routerPreference: cfg.routerPreference,
    equityUsdc: cfg.equityPerTradeUsdc,
    expectedEpoch: tickEpoch,
    expectedSessionId: tickSessionId,
    signal,
    manual: false,
  });
  eng.persistAliveHeartbeat();
}

export async function executeOpenLoop(eng: FlashLoopEngineHost, params: {
  blockNumber: number;
  snap: ApyxSnapshotView;
  ctx: ReturnType<FlashLoopEngineHost['deriveMarketContext']>;
  routerPreference: FlashLoopRouterPreference;
  equityUsdc: number;
  expectedEpoch: number;
  expectedSessionId: string | null;
  signal: AbortSignal;
  submitSignal?: AbortSignal;
  manual: boolean;
  targetMode?: FlashLoopMode;
  minEquityRawOverride?: bigint;
  minEquityLabelOverride?: string;
  standaloneLiveTest?: boolean;
  recheckL205BeforeSign?: () => void;
  mevShareHint?: MevShareHintEvent;
  markDispatched?: () => void;
}): Promise<{ tx: FlashLoopTxRecord; position: FlashLoopPositionRecord | null }> {
  return eng.enqueueTxWork(async () => {
    const { blockNumber, ctx, routerPreference, equityUsdc, signal, manual, mevShareHint, markDispatched } = params;
    const effectiveMode: FlashLoopMode = params.targetMode ?? eng.mode;
    const cfg = eng.configState.config;
    const configRevAtStart = eng.configState.revision;
    const walletEpochAtStart = eng.walletEpoch;
    const marketMeta = ctx.marketMeta;
    const loanDec = marketMeta.loanDecimals;
    const toLoanRaw = (amount: number): bigint => {
      const u6 = BigInt(Math.max(0, Math.round(amount * 1e6)));
      return loanDec >= 6 ? u6 * (10n ** BigInt(loanDec - 6)) : u6 / (10n ** BigInt(6 - loanDec));
    };
    const assertStandaloneStateValid = (stage: string): void => {
      if (
        eng.controlEpoch !== params.expectedEpoch
        || eng.status === 'halted'
        || eng.pendingAutoResume !== null
        || (eng.status === 'running' && eng.mode === 'observe')
        || (params.expectedSessionId !== null && eng.sessionId !== params.expectedSessionId)
      ) {
        throw new ContractError(409, 'session_changed', `${stage}期间引擎状态已变更、触发熔断或切换为观察运行态（L202），已取消本次实盘试单`);
      }
    };

    if (params.standaloneLiveTest) {
      assertStandaloneStateValid('试单排队');
    } else if (!manual && (eng.controlEpoch !== params.expectedEpoch || eng.sessionId !== params.expectedSessionId || eng.status !== 'running')) {
      throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次开仓');
    }
    if (effectiveMode === 'live') {
      const marketMismatch = eng.checkLiveMarketConfigMismatch();
      if (marketMismatch) {
        throw new ContractError(409, 'market_mismatch', marketMismatch);
      }
    }
    if (eng.store.listPendingExecTxs(effectiveMode, eng.vaultAddress(), eng.operatorAddress()).length > 0) {
      throw new ContractError(409, 'tx_pending', '已有在途循环贷链上交易尚未结清');
    }

    const equityUsdc6 = toLoanRaw(equityUsdc);
    if (ctx.effectiveAnchorCr === null || ctx.cappedCr === null || ctx.oraclePrice24 === null || ctx.vaultRate18 === null || ctx.apySpotBuyPrice === null || ctx.availableUsdc6 === null) {
      throw new ContractError(409, 'market_not_ready', '缺少计算单块循环贷规模所需的预言机、汇率或 Morpho 流动性数据');
    }

    const oc = eng.onchainStatus;
    const marketOc = oc && eng.wallet && lower(flashLoopMarketId(eng.wallet)) === marketMeta.marketIdLower ? oc : null;
    const requireOpeningBasis = (status: FlashLoopOnchainStatus | null): void => {
      if (!ctx.openingBasis || !isDeepStrictEqual(ctx.openingBasis, openingBasis(status))) {
        eng.lastError = '金库仓位或开仓限额已变化，取消本次开仓并等待重新报价';
        throw new ContractError(409, 'sizing_rejected', eng.lastError);
      }
    };
    if (effectiveMode === 'live') requireOpeningBasis(marketOc);
    const ps = marketOc?.positionState ?? null;
    const vs = marketOc?.vaultState ?? null;
    const vaultCurrentDebt6 = eng.debtForOpening(ps?.debt, ctx.openingAccrual, undefined, effectiveMode);
    const debtRoundingReserveRaw = eng.openingDebtReserve(effectiveMode);
    const vaultCurrentCol18 = effectiveMode === 'live' && ps ? ps.collateral : eng.sumObserveCol18();
    const cfgMaxDebt6 = toLoanRaw(cfg.maxTotalDebtUsdc);
    const vaultMaxDebt6 = vs && vs.maxTotalDebt < cfgMaxDebt6 ? vs.maxTotalDebt : cfgMaxDebt6;
    const vaultMaxLtvBps = vs ? vs.maxLtvBps : marketMeta.lltvBps - 400;
    const ethPriceUsd = eng.resolveEthPriceUsd();
    const loanTokenPriceUsd = marketMeta.requiresStrcHedge ? 1 : (ctx.apxSpotBuyPrice ?? 1);

    // 本金不足时缩量：实际本金取 min(单笔本金, 金库可用余额, 剩余本金预算, 链上 maxEquityPerTx)，
    // 缩量后低于单笔本金下限才拒绝；P2-5：在预估/模拟前拦截，避免无效 estimateGas 累计回滚计数
    const minEquityRaw = params.minEquityRawOverride ?? minFlashLoopEquityRaw(loanDec);
    const minEquityLabel = params.minEquityLabelOverride ?? `${FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min} ${marketMeta.loanSymbol}`;
    let maxEquityRaw = equityUsdc6;
    if (effectiveMode === 'live') {
      if (ps && ps.loanBalance < maxEquityRaw) maxEquityRaw = ps.loanBalance;
      if (vs && vs.remainingEquityBudget < maxEquityRaw) maxEquityRaw = vs.remainingEquityBudget;
      if (vs && vs.maxEquityPerTx < maxEquityRaw) maxEquityRaw = vs.maxEquityPerTx;
      if (ps && ps.loanBalance < minEquityRaw) {
        throw new ContractError(409, 'insufficient_vault_usdc', `金库可用 ${marketMeta.loanSymbol} 余额（${scaleBigInt(ps.loanBalance, loanDec, 2)}）低于单笔自有本金下限 ${minEquityLabel}`);
      }
      if (vs && vs.remainingEquityBudget < minEquityRaw) {
        throw new ContractError(409, 'insufficient_equity_budget', `金库链上剩余本金预算（remainingEquityBudget=${scaleBigInt(vs.remainingEquityBudget, loanDec, 2)}）低于单笔自有本金下限 ${minEquityLabel}，请由冷钱包充值`);
      }
      if (vs && vs.maxEquityPerTx < minEquityRaw) {
        throw new ContractError(
          409,
          'equity_exceeds_guard',
          vs.maxEquityPerTx === 0n
            ? '金库链上护栏单笔自有本金上限（maxEquityPerTx）为 0，已禁止开新仓，请由冷钱包调整 GuardConfig'
            : `金库链上护栏单笔上限（maxEquityPerTx=${scaleBigInt(vs.maxEquityPerTx, loanDec, 2)} ${marketMeta.loanSymbol}）低于单笔自有本金下限 ${minEquityLabel}`,
        );
      }
    }

    const localPools = marketOc?.inlineLocalPools ?? buildLocalCurvePoolBundle(params.snap, ctx.vaultRate18, marketMeta.marketKey);
    const baseFeeWei = oc ? BigInt(oc.baseFeePerGasWei) : (eng.lastBlockHead?.baseFeePerGasWei ?? 0n);
    const staticTipWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
    const maxGasWeiCap = BigInt(Math.round(cfg.maxGasGwei * 1e9));
    const maxBribeCapFromConfig = cfg.maxBribeEth > 0 ? BigInt(Math.floor(cfg.maxBribeEth * 1e18)) : 0n;
    const maxBribeWeiCap = vs
      ? (vs.maxBribeWei < maxBribeCapFromConfig ? vs.maxBribeWei : maxBribeCapFromConfig)
      : 0n;

    // Phase 1 S3：若具备同块 Curve 池数学参数与 Morpho 供给/借款总额且为自动开仓，优先调用 <1ms Net EV 全局最优 (E*, F*) 求解器
    // P0 #2：美股休市期间将开仓安全 LTV 上限同步收紧至 offHoursOpenMaxSafeLtvPct，防止降杠杆后立即重开回高 LTV
    const basePolicy = resolveFlashLoopEntryPolicy(cfg, ctx.discountPct, {
      requiresStrcHedge: marketMeta.requiresStrcHedge,
      offHours: ctx.offHours,
      baseMaxDebtRaw: vaultMaxDebt6,
      vaultMaxLtvBps,
      hasOnchainVaultState: Boolean(vs),
    });

    const attemptPolicies: FlashLoopEntryPolicy[] = [];
    if (manual || (mevShareHint && basePolicy.matchedRungIndex === null)) {
      // 手动开仓沿用命中档位，未到首档时按首档执行；MEV-Share Backrun 预瞄区按首档规划（链上 effectiveMinColOut 仍锁 >= 首档）
      attemptPolicies.push(basePolicy);
    } else if (basePolicy.matchedRungIndex !== null) {
      for (let idx = basePolicy.matchedRungIndex; idx >= 0; idx--) {
        attemptPolicies.push(
          resolveFlashLoopEntryPolicy(cfg, ctx.discountPct, {
            requiresStrcHedge: marketMeta.requiresStrcHedge,
            offHours: ctx.offHours,
            baseMaxDebtRaw: vaultMaxDebt6,
            vaultMaxLtvBps,
            hasOnchainVaultState: Boolean(vs),
            forceRungIndex: idx,
          }),
        );
      }
    } else {
      eng.lastError = `当前折价 ${ctx.discountPct?.toFixed(2) ?? '-'}% 未达到动态折价阶梯首档触发线 ${basePolicy.entryMinDiscountPct}%`;
      throw new ContractError(409, 'sizing_rejected', eng.lastError);
    }

    const vaultAddr = eng.vaultAddress() ?? PREVIEW_DUMMY_VAULT;
    const opAddr = eng.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR;
    const rpc = eng.createExecutionRpc(eng.wallet, signal);
    const effectiveMaxDiscountPct = manual ? 94 : (cfg.maxDiscountPct ?? DEFAULT_MAX_DISCOUNT_PCT);

    let chosenPolicy: FlashLoopEntryPolicy = attemptPolicies[0]!;
    let sizing!: FlashLoopSizingPlan;
    let evGrossEdgeUsd: number | undefined;
    let finalEquityRaw = 0n;
    let finalFlashRaw = 0n;
    let totalLoanRaw = 0n;
    let selected!: FlashLoopRouteCandidate;
    let selectedRouterAddress = '';
    let effectiveMinColOut = 0n;
    let lastStepDownReason: string | null = null;
    let observedSpotApyPriceUsdc = ctx.apySpotBuyPrice;
    let attemptIdx = 0;
    let sameRungSlippageRetried = false;
    let forceExternalRateSizing = false;
    const resolveStrcFundingAnnualizedPct = (snapshot = params.snap): number => {
      if (!eng.hedgeActiveForCurrentConfig(effectiveMode)) return 0;
      const { strc } = snapshot;
      const input = {
        venues: strc.venues,
        fundingAnnualized: strc.fundingAnnualized,
        primaryVenue: strc.primaryVenue,
        fundingAtMs: snapshot.sources.strc.at,
        nowMs: eng.now(),
      };
      const gate = evaluateStrcFundingGate(input);
      if (!gate.ok || gate.fundingAnnualized === null) {
        throw new ContractError(409, gate.fundingAnnualized === null ? 'strc_funding_missing' : 'strc_funding_extreme',
          gate.reason ?? '缺少有效的 STRC 资金费率，无法估算对冲成本');
      }
      // 准入取两所绝对值较小者，成本仍优先使用新鲜的主所费率。报价等待期间可能刚好跨过有效期。
      const primary = strc.primaryVenue?.toLowerCase();
      if (primary && primary !== gate.selectedVenue && gate.usedVenues.some(venue => venue === primary)) {
        const primaryQuotes = strc.venues.filter(quote => quote.venue.toLowerCase() === primary);
        const rate = evaluateStrcFundingGate({ ...input, venues: primaryQuotes }).fundingAnnualized;
        if (rate !== null) return rate * 100;
      }
      return gate.fundingAnnualized * 100;
    };
    const estGasUsd = (Number(550_000n * (baseFeeWei + staticTipWei)) / 1e18) * ethPriceUsd;
    const maxBribeUsd = maxBribeWeiCap > 0n ? (Number(maxBribeWeiCap) / 1e18) * ethPriceUsd : 0;
    const quoteBasis = { vaultRate18: ctx.vaultRate18, effectiveAnchorCr: ctx.effectiveAnchorCr };
    // 报价缩量和签名前使用同一组实际借款、总支出和预计产出。预模拟可能跨越费率有效期。
    const checkQuotedNetEv = (total: bigint, flash: bigint, expectedOut: bigint, minOut: bigint,
      snapshot: ApyxSnapshotView, rates: typeof ctx, basis: typeof quoteBasis) => {
      if (rates.borrowApy === null) {
        if (effectiveMode === 'live') throw new ContractError(409, 'morpho_apy_missing', '实盘缺少 Morpho 实时借款 APY 数据');
        return;
      }
      const ev = estimateFlashLoopOpenNetEv({
        marketKey: marketMeta.marketKey,
        totalLoanRaw: total,
        flashAmountLoanRaw: flash,
        estimatedColOut18: mevShareHint && minOut > expectedOut ? minOut : expectedOut,
        ...basis,
        targetExitCrRatioPct: cfg.targetExitCrRatioPct,
        currentBorrowApyPct: rates.borrowApy * 100,
        morphoTotalSupplyLoanRaw: rates.totalSupplyRaw !== null && rates.totalSupplyRaw > 0n ? rates.totalSupplyRaw : null,
        morphoTotalBorrowLoanRaw: rates.totalBorrowRaw,
        gasCostUsd: estGasUsd,
        loanTokenPriceUsd,
        hedgeEnabled: eng.hedgeActiveForCurrentConfig(effectiveMode),
        hedgeRatio: cfg.hedgeRatio,
        strcFundingAnnualizedPct: resolveStrcFundingAnnualizedPct(snapshot),
        maxBribeUsd,
      });
      if (!(ev.netEvUsd >= ev.minNetEvUsd)) {
        eng.lastError = `实盘路由报价与缩量落地后复核净期望收益 $${ev.netEvUsd.toFixed(2)} 低于门槛 $${ev.minNetEvUsd.toFixed(2)}（交易后借款利率 ${ev.postBorrowApyPct.toFixed(2)}%）`;
        throw new ContractError(409, 'sizing_rejected', eng.lastError);
      }
    };

    while (attemptIdx < attemptPolicies.length) {
      if (params.standaloneLiveTest) {
        assertStandaloneStateValid('试单报价');
      } else if (!manual && (eng.controlEpoch !== params.expectedEpoch || eng.sessionId !== params.expectedSessionId || eng.status !== 'running')) {
        throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次开仓');
      }
      if (signal.aborted) {
        throw new ContractError(409, 'aborted', '开仓执行已中止');
      }
      const attemptPolicy = attemptPolicies[attemptIdx]!;
      const isLastAttempt = attemptIdx === attemptPolicies.length - 1;
      const attemptMaxDebt6 = attemptPolicy.rungMaxTotalDebtRaw ?? vaultMaxDebt6;
      if (vaultCurrentDebt6 + debtRoundingReserveRaw >= attemptMaxDebt6) {
        const capMsg = lastStepDownReason
          ?? `金库当前负债已达第 ${attemptPolicy.activeRungIndex + 1} 档累计负债上限（${attemptPolicy.activeMaxDebtSharePct}%）`;
        eng.lastError = capMsg;
        throw new ContractError(409, 'sizing_rejected', capMsg);
      }
      if (
        !manual
        && ctx.marketMeta.requiresStrcHedge
        && ctx.offHours
        && ctx.projectedLtvPct !== null
        && ctx.projectedLtvPct >= attemptPolicy.offHoursOpenMaxSafeLtvPct
      ) {
        const offHoursMsg = `美股休市期间投影 LTV（${ctx.projectedLtvPct.toFixed(2)}%）已达或超过第 ${attemptPolicy.activeRungIndex + 1} 档休市开仓上限 ${attemptPolicy.offHoursOpenMaxSafeLtvPct}%`;
        eng.lastError = offHoursMsg;
        throw new ContractError(409, 'off_hours_ltv_exceeded', offHoursMsg);
      }

      const effectiveTargetSafeLtvBps = attemptPolicy.effectiveTargetSafeLtvBps;
      let attemptSizing: FlashLoopSizingPlan;
      let attemptEvGrossEdgeUsd: number | undefined;

      if (
        !manual
        && !forceExternalRateSizing
        && localPools
        && ctx.totalSupplyRaw !== null
        && ctx.totalBorrowRaw !== null
        && ctx.totalSupplyRaw > 0n
        && ctx.borrowApy !== null
      ) {
        const evPlan = solveOptimalFlashLoopSize({
          marketKey: marketMeta.marketKey,
          preferredEquityLoanRaw: maxEquityRaw,
          maxEquityLoanRaw: maxEquityRaw,
          minEquityLoanRaw: minEquityRaw,
          pools: localPools,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          cappedCr: ctx.cappedCr,
          morphoOraclePrice: ctx.oraclePrice24,
          targetSafeLtvBps: effectiveTargetSafeLtvBps,
          vaultMaxLtvBps,
          vaultCurrentDebtLoanRaw: vaultCurrentDebt6,
          vaultCurrentCollateralApy18: vaultCurrentCol18,
          debtRoundingReserveRaw,
          vaultMaxTotalDebtLoanRaw: attemptMaxDebt6,
          morphoAvailableLoanRaw: ctx.availableUsdc6,
          morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
          morphoTotalSupplyLoanRaw: ctx.totalSupplyRaw,
          morphoTotalBorrowLoanRaw: ctx.totalBorrowRaw,
          currentBorrowApyPct: ctx.borrowApy * 100,
          // P1-13：MEV-Share Backrun 模式下 pending 目标交易尚未上链，预规划折价门槛放宽至 max(0.5, activeMinDiscountPct - 2)，链上仍由抬高的 effectiveMinColOut 守底线
          minDiscountPct: mevShareHint ? Math.max(0.5, attemptPolicy.activeMinDiscountPct - 2) : attemptPolicy.activeMinDiscountPct,
          maxDiscountPct: cfg.maxDiscountPct ?? DEFAULT_MAX_DISCOUNT_PCT,
          targetExitCrRatioPct: cfg.targetExitCrRatioPct,
          maxSlippageBps: cfg.maxSlippageBps,
          maxDebtIncreasePerTxLoanRaw: vs?.maxDebtIncreasePerTx,
          ...(ctx.morphoSingletonLoanBalanceRaw !== null ? { morphoSingletonLoanBalanceRaw: ctx.morphoSingletonLoanBalanceRaw } : {}),
          gasCostUsd: estGasUsd,
          loanTokenPriceUsd,
          hedgeEnabled: eng.hedgeActiveForCurrentConfig(effectiveMode),
          hedgeRatio: cfg.hedgeRatio,
          strcFundingAnnualizedPct: resolveStrcFundingAnnualizedPct(),
          maxBribeUsd,
        });
        if (!evPlan.ok) {
          lastStepDownReason = evPlan.reason ?? 'Net EV 最优仓位求解未通过';
          if (!isLastAttempt) {
            attemptIdx++;
            sameRungSlippageRetried = false;
            forceExternalRateSizing = false;
            continue;
          }
          eng.lastError = lastStepDownReason;
          throw new ContractError(409, 'sizing_rejected', eng.lastError);
        }
        attemptEvGrossEdgeUsd = evPlan.grossEdgeUsd;
        const projDebt = vaultCurrentDebt6 + evPlan.flashAmountLoanRaw;
        const projCol = vaultCurrentCol18 + evPlan.estimatedColOut18;
        const maxAtLltv = maxBorrowForCollateral(projCol, ctx.oraclePrice24, marketMeta.lltvBps);
        const projHf = projDebt > 0n ? Number((maxAtLltv * 10_000n) / projDebt) / 10_000 : null;
        attemptSizing = {
          ok: true,
          equityUsdc6: evPlan.equityLoanRaw,
          flashAmountUsdc6: evPlan.flashAmountLoanRaw,
          totalUsdc6: evPlan.totalLoanRaw,
          estimatedApyOut18: evPlan.estimatedColOut18,
          effectiveOracleLtvBps: evPlan.effectiveOracleLtvBps,
          targetOracleLtvCapBps: evPlan.targetOracleLtvCapBps,
          projectedDebtUsdc6: projDebt,
          projectedHf: projHf,
          postUtilizationBps: evPlan.postUtilizationBps,
          cappedBy: 'none',
          reason: null,
        };
      } else {
        attemptSizing = planFlashLoopSizing({
          equityUsdc6: maxEquityRaw,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          cappedCr: ctx.cappedCr,
          vaultRate18: ctx.vaultRate18,
          morphoOraclePrice24: ctx.oraclePrice24,
          spotApyPriceUsdc: observedSpotApyPriceUsdc,
          targetSafeLtvBps: effectiveTargetSafeLtvBps,
          vaultMaxLtvBps,
          slippageMarginBps: cfg.maxSlippageBps,
          vaultCurrentDebtUsdc6: vaultCurrentDebt6,
          debtRoundingReserveRaw,
          vaultMaxTotalDebtUsdc6: attemptMaxDebt6,
          morphoAvailableUsdc6: ctx.availableUsdc6,
          morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
          vaultCurrentCollateralApy18: vaultCurrentCol18,
          lltvBps: marketMeta.lltvBps,
          maxDiscountPct: manual ? undefined : (cfg.maxDiscountPct ?? DEFAULT_MAX_DISCOUNT_PCT),
          loanDecimals: loanDec,
          ...(ctx.totalSupplyRaw !== null && ctx.totalBorrowRaw !== null && ctx.totalSupplyRaw > 0n
            ? { morphoTotalSupplyUsdc6: ctx.totalSupplyRaw, morphoTotalBorrowUsdc6: ctx.totalBorrowRaw }
            : {}),
          ...(vs?.maxDebtIncreasePerTx !== undefined ? { maxDebtIncreasePerTxUsdc6: vs.maxDebtIncreasePerTx } : {}),
          ...(ctx.morphoSingletonLoanBalanceRaw !== null ? { morphoSingletonLoanBalanceRaw: ctx.morphoSingletonLoanBalanceRaw } : {}),
        });
        // 借款利率上限门禁已取消，这条不经求解器的路径须自行按持有期利息复核净期望收益
        if (!manual && attemptSizing.ok && ctx.borrowApy !== null) {
          const fallbackEv = estimateFlashLoopOpenNetEv({
            marketKey: marketMeta.marketKey,
            totalLoanRaw: attemptSizing.totalUsdc6,
            flashAmountLoanRaw: attemptSizing.flashAmountUsdc6,
            estimatedColOut18: attemptSizing.estimatedApyOut18,
            vaultRate18: ctx.vaultRate18,
            effectiveAnchorCr: ctx.effectiveAnchorCr,
            targetExitCrRatioPct: cfg.targetExitCrRatioPct,
            currentBorrowApyPct: ctx.borrowApy * 100,
            morphoTotalSupplyLoanRaw: ctx.totalSupplyRaw !== null && ctx.totalSupplyRaw > 0n ? ctx.totalSupplyRaw : null,
            morphoTotalBorrowLoanRaw: ctx.totalBorrowRaw,
            gasCostUsd: estGasUsd,
            loanTokenPriceUsd,
            hedgeEnabled: eng.hedgeActiveForCurrentConfig(effectiveMode),
            hedgeRatio: cfg.hedgeRatio,
            strcFundingAnnualizedPct: resolveStrcFundingAnnualizedPct(),
            maxBribeUsd,
          });
          if (!(fallbackEv.netEvUsd >= fallbackEv.minNetEvUsd)) {
            attemptSizing = {
              ...attemptSizing,
              ok: false,
              reason: `按交易后借款利率 ${fallbackEv.postBorrowApyPct.toFixed(2)}% 估算的净期望收益 $${fallbackEv.netEvUsd.toFixed(2)} 低于门槛 $${fallbackEv.minNetEvUsd.toFixed(2)}`,
            };
          }
        }
      }

      if (!attemptSizing.ok) {
        lastStepDownReason = attemptSizing.reason ?? '循环贷动态缩量规划未通过';
        if (!isLastAttempt) {
          attemptIdx++;
          sameRungSlippageRetried = false;
          forceExternalRateSizing = false;
          continue;
        }
        eng.lastError = lastStepDownReason;
        throw new ContractError(409, 'sizing_rejected', eng.lastError);
      }

      let candEquityRaw = attemptSizing.equityUsdc6;
      let candFlashRaw = attemptSizing.flashAmountUsdc6;
      let candTotalLoanRaw = candEquityRaw + candFlashRaw;
      if (candEquityRaw < minEquityRaw) {
        lastStepDownReason = `规划单笔自有本金（${scaleBigInt(candEquityRaw, loanDec, 2)} ${marketMeta.loanSymbol}）低于单笔自有本金下限 ${minEquityLabel}`;
        if (!isLastAttempt) {
          attemptIdx++;
          sameRungSlippageRetried = false;
          forceExternalRateSizing = false;
          continue;
        }
        eng.lastError = lastStepDownReason;
        throw new ContractError(409, 'sizing_rejected', eng.lastError);
      }

      const feePreview = computeDynamicFeePlan({
        urgency: 'open_competitive',
        dynamicEnabled: cfg.dynamicPriorityFee === true,
        staticPriorityFeeWei: staticTipWei,
        baseFeePerGasWei: baseFeeWei,
        estimatedGas: 550_000n,
        ethPriceUsd,
        maxGasWeiCap,
        grossEdgeUsd: attemptEvGrossEdgeUsd ?? ((Number(candTotalLoanRaw) / (10 ** loanDec)) * loanTokenPriceUsd * Math.max(0, (ctx.discountPct ?? 0) / 100)),
        discountPct: ctx.discountPct ?? attemptPolicy.activeMinDiscountPct,
        maxBribeWeiCap,
        useCoinbaseBribe: maxBribeWeiCap > 0n,
      });
      const clampedOpenTipWei = clampPriorityFeeForCap(feePreview.priorityFeeWei, baseFeeWei, maxGasWeiCap);

      const route = await quoteBestFlashLoopRoute({
        direction: 'open',
        marketKey: marketMeta.marketKey,
        amountInRaw: candTotalLoanRaw,
        vaultAddress: vaultAddr,
        operatorAddress: opAddr,
        maxSlippageBps: cfg.maxSlippageBps,
        routerPreference,
        allowParaswap: effectiveMode === 'live' ? marketOc?.paraswapAllowed === true : (marketOc?.paraswapAllowed ?? true),
        allowPendle: effectiveMode === 'live' ? marketOc?.pendleAllowed === true : (marketOc?.pendleAllowed ?? true),
        allowCurveNg: effectiveMode === 'live' ? marketOc?.curveNgAllowed === true : (marketOc?.curveNgAllowed ?? false),
        allowAdapter: effectiveMode === 'live' ? marketOc?.adapterAllowed === true : (marketOc?.adapterAllowed ?? false),
        adapterAddress: eng.wallet?.adapterAddress ?? null,
        localPools: localPools ?? undefined,
        directQuote: eng.directQuote,
        rpcClient: rpc,
        baseFeePerGasWei: baseFeeWei > 0n ? baseFeeWei : undefined,
        priorityFeeWei: clampedOpenTipWei,
        ethPriceUsd,
        apyPriceUsd: ctx.apySpotBuyPrice,
        loanTokenPriceUsd,
        fetchImpl: eng.fetchImpl,
        paraswapBaseUrl: eng.paraswapBaseUrl,
        pendleBaseUrl: eng.pendleBaseUrl,
        signal,
        now: eng.now,
      });

      if (eng.walletEpoch === walletEpochAtStart) {
        eng.latestQuote = {
          ok: route.ok,
          direction: 'open',
          inputAmountRaw: candTotalLoanRaw.toString(),
          selected: route.selected ? serializeCandidate(route.selected) : null,
          candidates: route.candidates.map(serializeCandidate),
          sizing: serializeSizing(attemptSizing),
          reason: route.reason,
          quotedAt: eng.now(),
        };
      }

      if (!route.ok || !route.selected || !route.selected.executable || !route.selected.routerAddress) {
        eng.lastError = `白名单路由比价全部失败：${route.reason ?? '无可用白名单路由'}`;
        throw new ContractError(502, 'route_unavailable', eng.lastError);
      }
      const candSelected = route.selected;
      const candRouterAddress = candSelected.routerAddress!;

      // 自动单在金库最少实收量中锁定所选档位。路由自身的滑点限制保持不变。
      let candMinColOut = candSelected.minOutRaw;
      if (!manual) {
        const preNav = computeApyFullNavMetrics({
          marketKey: marketMeta.marketKey,
          loanAmountRaw: candTotalLoanRaw,
          apyAmountRaw18: candSelected.expectedOutRaw,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          vaultRate18: ctx.vaultRate18,
        });
        if (!preNav.ok || preNav.navPrice1e8 <= 0n) {
          eng.lastError = '自动开仓缺少有效净值锚定价格，拒绝放行';
          throw new ContractError(409, 'post_quote_discount_rejected', eng.lastError);
        }
        const minDiscBps = BigInt(Math.max(0, Math.min(9_999, Math.round(attemptPolicy.activeMinDiscountPct * 100))));
        const num = preNav.execValue * candSelected.expectedOutRaw * 10_000n;
        const den = preNav.navValue * (10_000n - minDiscBps);
        const minColForMinDiscount18 = den > 0n ? (num + den - 1n) / den : 0n;
        if (minColForMinDiscount18 > candMinColOut) {
          candMinColOut = minColForMinDiscount18;
        }
      }

      // S3：拿到真实路由报价后二次校核 LTV 与真实折价（防大单滑点导致 MarginalLtvExceeded 模拟回滚或折价被滑点吞没）
      const postCheck = verifyQuotePostLtvAndDiscount({
        marketKey: marketMeta.marketKey,
        existing: { collateral18: vaultCurrentCol18, debtRaw: vaultCurrentDebt6 },
        debtRoundingReserveRaw,
        equityLoanRaw: candEquityRaw,
        flashAmountLoanRaw: candFlashRaw,
        expectedColOut18: candSelected.expectedOutRaw,
        minColOut18: candMinColOut,
        morphoOraclePrice: ctx.oraclePrice24,
        targetOracleLtvCapBps: attemptSizing.targetOracleLtvCapBps,
        vaultMaxLtvBps,
        effectiveAnchorCr: ctx.effectiveAnchorCr,
        vaultRate18: ctx.vaultRate18,
        minDiscountPct: manual ? 0 : attemptPolicy.activeMinDiscountPct,
        maxDiscountPct: effectiveMaxDiscountPct,
      });

      // 记录本轮 Sizing 隐含均价与外部路由真实成交均价，供同档或顺延降档缩量重算时替代偏乐观价，防大单滑点触发边际 LTV 越界
      const quotedLoanHuman = Number(candTotalLoanRaw) / (10 ** loanDec);
      const plannedColHuman = Number(attemptSizing.estimatedApyOut18 / 10n ** 10n) / 1e8;
      const plannedExecPriceUsdc = quotedLoanHuman > 0 && plannedColHuman > 0
        ? quotedLoanHuman / plannedColHuman
        : observedSpotApyPriceUsdc;
      const priceBaselineForAttempt = plannedExecPriceUsdc !== null && Number.isFinite(plannedExecPriceUsdc)
        ? plannedExecPriceUsdc
        : observedSpotApyPriceUsdc;
      const quotedColHuman = Number(candSelected.expectedOutRaw / 10n ** 10n) / 1e8;
      const quotedExecPriceUsdc = quotedLoanHuman > 0 && quotedColHuman > 0
        ? quotedLoanHuman / quotedColHuman
        : null;
      const hasWorseQuotedPrice = quotedExecPriceUsdc !== null
        && Number.isFinite(quotedExecPriceUsdc)
        && (priceBaselineForAttempt === null || quotedExecPriceUsdc > priceBaselineForAttempt);

      // 若大单滑点导致最终报价折价掉出当前档位但仍高于最低入场档位且存在低一档可顺延，按低一档 LTV 与负债上限重算再报价，严禁以高档 LTV 吃低档折价
      if (
        !manual
        && !mevShareHint
        && !isLastAttempt
        && postCheck.navMetrics.ok
        && compareApyDiscountPct(postCheck.navMetrics, effectiveMaxDiscountPct) <= 0
        && compareApyDiscountPct(postCheck.navMetrics, attemptPolicy.activeMinDiscountPct) < 0
        && compareApyDiscountPct(postCheck.navMetrics, basePolicy.entryMinDiscountPct) >= 0
      ) {
        if (hasWorseQuotedPrice) {
          observedSpotApyPriceUsdc = quotedExecPriceUsdc;
          forceExternalRateSizing = true;
        }
        lastStepDownReason = postCheck.reason;
        attemptIdx++;
        sameRungSlippageRetried = false;
        continue;
      }

      if (!postCheck.ltvOkAtMinOut) {
        if (postCheck.recommendedFlashLoanRaw > 0n && postCheck.recommendedFlashLoanRaw < candFlashRaw) {
          const adjEquity = candTotalLoanRaw - postCheck.recommendedFlashLoanRaw;
          const canCoverEquity = adjEquity <= maxEquityRaw
            && (effectiveMode !== 'live'
              || (ps && ps.loanBalance >= adjEquity && (!vs || (adjEquity <= vs.maxEquityPerTx && adjEquity <= vs.remainingEquityBudget))));
          if (canCoverEquity) {
            candFlashRaw = postCheck.recommendedFlashLoanRaw;
            candEquityRaw = adjEquity;
            candTotalLoanRaw = candEquityRaw + candFlashRaw;
          } else if (!mevShareHint && !sameRungSlippageRetried && hasWorseQuotedPrice) {
            observedSpotApyPriceUsdc = quotedExecPriceUsdc;
            sameRungSlippageRetried = true;
            forceExternalRateSizing = true;
            continue;
          } else {
            eng.lastError = postCheck.discountOk ? (postCheck.reason ?? '报价后真实产出不满足链上边际 LTV 硬约束且自有本金不足以收敛') : '报价后真实产出不满足链上边际 LTV 硬约束且自有本金不足以收敛';
            throw new ContractError(409, 'post_quote_ltv_exceeded', eng.lastError);
          }
        } else {
          eng.lastError = postCheck.discountOk ? (postCheck.reason ?? '报价后真实产出不满足链上边际 LTV 硬约束') : '报价后真实产出不满足链上边际 LTV 硬约束';
          throw new ContractError(409, 'post_quote_ltv_exceeded', eng.lastError);
        }
      }
      if (!manual) {
        // P1-3：MEV-Share Backrun 绝不可绕过 maxDiscountPct 防接飞刀上限或无效净值口径
        if (!postCheck.navMetrics.ok || compareApyDiscountPct(postCheck.navMetrics, effectiveMaxDiscountPct) > 0) {
          eng.lastError = postCheck.reason ?? `真实成交折价超过防接飞刀上限 ${effectiveMaxDiscountPct}%`;
          throw new ContractError(409, 'post_quote_discount_rejected', eng.lastError);
        }
        if (!postCheck.discountOk && !mevShareHint) {
          eng.lastError = postCheck.reason ?? '报价后实际成交折价偏离安全区间';
          throw new ContractError(409, 'post_quote_discount_rejected', eng.lastError);
        }
        checkQuotedNetEv(candTotalLoanRaw, candFlashRaw, candSelected.expectedOutRaw, candMinColOut, eng.getMonitorSnapshot(), ctx, quoteBasis);
      }

      chosenPolicy = attemptPolicy;
      sizing = attemptSizing;
      evGrossEdgeUsd = attemptEvGrossEdgeUsd;
      finalEquityRaw = candEquityRaw;
      finalFlashRaw = candFlashRaw;
      totalLoanRaw = candTotalLoanRaw;
      selected = candSelected;
      selectedRouterAddress = candRouterAddress;
      effectiveMinColOut = candMinColOut;
      break;
    }

    const enableHedge = eng.hedgeActiveForCurrentConfig(effectiveMode);
    const boundBinanceAccountKey = enableHedge ? hedgeAccountKey(eng.binanceBinding) : null;

    // 观察模式：全流程链上读 + 真实并行比价 + 模拟落盘，绝不签发实盘交易或调用 Binance 下单
    if (effectiveMode === 'observe') {
      const nowMs = eng.now();
      const txId = randomUUID();
      const posId = randomUUID();
      const simTxHash = `0x${createHash('sha256').update(`obs-open-${txId}-${nowMs}`).digest('hex')}`;
      const apyOutNum = scaleBigInt(selected.expectedOutRaw, APYX_DECIMALS.apyUsd, 6);
      const equityNum = scaleBigInt(finalEquityRaw, loanDec, 2);
      const debtNum = scaleBigInt(finalFlashRaw, loanDec, 2);
      const entryPriceUsdc = apyOutNum > 0 ? Math.round(((equityNum + debtNum) / apyOutNum) * 1e6) / 1e6 : ctx.apySpotBuyPrice;

      const pos: FlashLoopPositionInsert = {
        id: posId,
        mode: 'observe',
        status: enableHedge ? 'hedging' : 'hedged',
        vaultAddress: eng.vaultAddress(),
        binanceAccountKey: boundBinanceAccountKey,
        marketKey: marketMeta.marketKey,
        marketId: marketMeta.marketIdLower,
        equityUsdc: equityNum,
        debtUsdc: debtNum,
        collateralApy: apyOutNum,
        equityUsdcRaw: finalEquityRaw.toString(),
        debtUsdcRaw: finalFlashRaw.toString(),
        collateralApyRaw: selected.expectedOutRaw.toString(),
        borrowSharesRaw: finalFlashRaw.toString(),
        closedCollateralApyRaw: '0',
        repaidDebtUsdcRaw: '0',
        entryPriceUsdc,
        entryAnchorCr: ctx.effectiveAnchorCr,
        entryVaultRate: ctx.vaultRate ?? 1,
        entryVaultRate18: ctx.vaultRate18.toString(),
        routerUsed: selected.routerMode,
        openTxHash: simTxHash,
        closeTxHash: null,
        hedgeSymbol: APYX_HEDGE_SYMBOL,
        hedgeRatio: enableHedge ? cfg.hedgeRatio : 0,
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
      const txRec: FlashLoopTxRecord = {
        id: txId,
        kind: 'open',
        mode: 'observe',
        positionId: posId,
        status: 'confirmed',
        finalityState: 'finalized',
        finalizedBlockHash: null,
        replacementTxHash: null,
        txHash: simTxHash,
        nonce: 0,
        targetBlock: blockNumber + 1,
        blockNumber: blockNumber + 1,
        blockHash: null,
        submitMode: cfg.submitMode,
        routerMode: selected.routerMode,
        builderSummaryJson: JSON.stringify([{ endpointLabel: 'observe-sim', accepted: true, route: selected.routerMode }]),
        gasUsed: selected.estimatedGas?.toString() ?? '650000',
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: equityNum,
        debtDeltaUsdc: debtNum,
        apyDelta: apyOutNum,
        walletAddress: eng.vaultAddress(),
        operatorAddress: eng.operatorAddress(),
        deadlineBlock: blockNumber + cfg.blockDeadlineOffset,
        contextJson: null,
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      eng.store.tx(() => {
        eng.store.insertPosition(pos);
        eng.store.insertTx(txRec);
      });
      if (enableHedge) {
        await eng.hedger.hedgePosition(posId, cfg, signal, params.snap.strc.markPrice);
      }
      const refreshed = eng.store.getPosition(posId);
      if (refreshed && refreshed.status === 'hedging') {
        eng.store.updatePosition({ ...refreshed, status: 'hedged', updatedAt: eng.now() });
      }
      eng.lastExecAt = eng.now();
      eng.lastError = null;
      return { tx: txRec, position: eng.store.getPosition(posId) };
    }

    // ---- 实盘执行路径 ----
    if (!eng.wallet) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库热钱包');
    const liveWallet = eng.ensureWalletOnDisk(eng.wallet);
    if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包文件已吊销（L207）');
    if (params.standaloneLiveTest) {
      assertStandaloneStateValid('试单执行');
    } else if (eng.controlEpoch !== params.expectedEpoch || eng.sessionId !== params.expectedSessionId || eng.status !== 'running') {
      throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次实盘开仓');
    }

    // 询价和预模拟都可能跨块。用当前时间重算剩余窗口，不把稍早规划时的余量带入签名。
    const checkOpeningWindow = (remainingBlocks: number, current: typeof ctx) => {
      const latest = eng.onchainStatus;
      const position = latest?.positionState;
      if (!position || !latest.vaultState || !latest.marketMatches || eng.activeMarketMeta(effectiveMode).marketKey !== marketMeta.marketKey) {
        throw new ContractError(409, 'onchain_missing', '无法核对打包窗口内的金库状态');
      }
      requireOpeningBasis(latest);
      const debt = eng.debtForOpening(position.debt, current.openingAccrual, remainingBlocks, effectiveMode);
      const limit = chosenPolicy.rungMaxTotalDebtRaw ?? vaultMaxDebt6;
      const capacity = maxFlashForCollateral(
        effectiveMinColOut, current.oraclePrice24 ?? 0n, sizing.targetOracleLtvCapBps, latest.vaultState.maxLtvBps,
        { collateral18: position.collateral, debtRaw: debt }, debtRoundingReserveRaw,
      );
      if (debt + finalFlashRaw + debtRoundingReserveRaw > limit || finalFlashRaw > capacity) {
        eng.lastError = '打包窗口内预计债务超过档位或合仓额度，取消本次开仓并等待重新报价';
        throw new ContractError(409, 'sizing_rejected', eng.lastError);
      }
    };
    checkOpeningWindow(cfg.blockDeadlineOffset, eng.deriveMarketContext(params.snap, undefined, effectiveMode));

    if (params.standaloneLiveTest && vs) {
      if (vs.maxBuyPrice <= 0n) {
        eng.lastError = '金库链上护栏 maxBuyPrice 为 0（已禁用 Operator 开仓），请先由冷钱包调整 GuardConfig';
        throw new ContractError(409, 'price_exceeds_vault_max_buy', eng.lastError);
      }
      const worstBuyPrice1e8 = computeBuyPrice1e8(totalLoanRaw, effectiveMinColOut, loanDec);
      if (worstBuyPrice1e8 === null || worstBuyPrice1e8 > vs.maxBuyPrice) {
        const worstStr = worstBuyPrice1e8 !== null ? (Number(worstBuyPrice1e8) / 1e8).toFixed(6) : '-';
        const maxStr = (Number(vs.maxBuyPrice) / 1e8).toFixed(6);
        eng.lastError = `开仓最坏买价 ${worstStr} ${marketMeta.loanSymbol}/apyUSD 高于金库链上 maxBuyPrice 护栏 ${maxStr}（当前非插针市价或滑点偏大；若确认做常态小额试单，请先由冷钱包调整 GuardConfig）`;
        throw new ContractError(409, 'price_exceeds_vault_max_buy', eng.lastError);
      }
    }

    let openQuotaNotionalUsd = (Number(finalEquityRaw + finalFlashRaw) / (10 ** loanDec)) * loanTokenPriceUsd;
    if (enableHedge) {
      if ((!eng.l205Coordinator && eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) || eng.l205BlockedReason) {
        throw new ContractError(409, 'l205_blocked', eng.l205BlockedReason ?? 'L205 隔离阻断');
      }
      const rules = await eng.hedger.readRules(signal);
      // S4：优先复用刚采样的同块新鲜 STRC 盘口，消除重复 Binance bookTicker RTT
      const cachedBook = eng.hedger.lastBook();
      const book = cachedBook && eng.now() - cachedBook.receivedAt <= STRC_MAX_STALE_MS
        ? cachedBook
        : await eng.hedger.readBook(signal, STRC_MAX_STALE_MS);
      const chk = eng.hedger.checkApyHedgeable({
        apyQty18: effectiveMinColOut,
        vaultRate18: ctx.vaultRate18,
        effectiveAnchorCr: ctx.effectiveAnchorCr,
        hedgeRatio: cfg.hedgeRatio,
        strcRefPrice: book.bid,
        rules,
      });
      if (!chk.ok) {
        throw new ContractError(409, 'hedge_not_viable', chk.reason ?? '预计对冲量不满足 Binance 最小下单约束');
      }
      // P2（docs/apyx.md:571）：实盘链上开仓前先校验 Binance 可用保证金、维持保证金率与 STRC 空仓强平距离
      const marginCheck = await eng.hedger.checkOpenMarginPreflight(chk.notionalUsd, signal);
      if (!marginCheck.ok) {
        throw new ContractError(409, 'insufficient_hedge_margin', marginCheck.reason ?? 'Binance 账户保证金或强平距离不足，暂停开仓');
      }
      if (Number.isFinite(chk.notionalUsd) && chk.notionalUsd > 0) {
        openQuotaNotionalUsd = Math.max(openQuotaNotionalUsd, chk.notionalUsd);
      }
    }
    if (eng.l205Coordinator) {
      const preQuota = eng.l205Coordinator.checkOpenQuota({
        accountKey: enableHedge ? boundBinanceAccountKey : null,
        notionalUsd: Number.isFinite(openQuotaNotionalUsd) && openQuotaNotionalUsd > 0 ? openQuotaNotionalUsd : null,
      });
      if (!preQuota.ok) {
        eng.lastError = preQuota.reason;
        throw new ContractError(409, 'l205_quota_exceeded', preQuota.reason);
      }
    }

    const liveRpc = eng.createExecutionRpc(liveWallet, signal);
    // S4：跳过多余的 eth_blockNumber RTT（planFlashLoopOperatorTx 批读最新块并强制校验 deadlineBlock 上下界）
    const knownLatest = Math.max(blockNumber, eng.lastBlockNumber ?? 0, oc?.blockNumber ?? 0);
    const freshLatest = knownLatest > 0 ? knownLatest : await eng.readFreshLatestBlockNumber(liveRpc, blockNumber);
    const initialTargetBlock = freshLatest + 1;
    const deadlineBlock = BigInt(initialTargetBlock + cfg.blockDeadlineOffset - 1);
    const openGrossEdgeUsd = evGrossEdgeUsd
      ?? ((Number(totalLoanRaw) / (10 ** loanDec)) * loanTokenPriceUsd * Math.max(0, (ctx.discountPct ?? 0) / 100));
    const openPlanOptions = {
      maxGasGwei: cfg.maxGasGwei,
      priorityFeeGwei: cfg.priorityFeeGwei,
      maxDeadlineOffset: Math.max(cfg.blockDeadlineOffset + 2, 10),
      // P0-5：开启 dynamicPriorityFee 时透传 options.dynamicFee 走实时 eth_maxPriorityFeePerGas 与真实 gasLimit 结算（红线 #5 在估算前锁定 bribeWei）
      ...(cfg.dynamicPriorityFee === true
        ? {
          dynamicFee: {
            urgency: 'open_competitive' as const,
            dynamicEnabled: true,
            staticPriorityFeeWei: staticTipWei,
            ethPriceUsd,
            grossEdgeUsd: openGrossEdgeUsd,
            discountPct: ctx.discountPct ?? chosenPolicy.activeMinDiscountPct,
            useCoinbaseBribe: maxBribeWeiCap > 0n,
          },
        }
        : {}),
      ...(maxBribeWeiCap > 0n ? { maxBribeWeiCap } : {}),
    };
    const buildOpenPlan = (minColOutForPlan: bigint) => planFlashLoopOperatorTx(
      liveRpc,
      flashLoopVaultAddress(liveWallet),
      flashLoopOperatorAddress(liveWallet),
      flashLoopExpectedCodeHash(liveWallet),
      {
        kind: 'execute_flash_loop',
        params: {
          equityLoan: finalEquityRaw,
          flashAmountLoan: finalFlashRaw,
          minColOut: minColOutForPlan,
          router: selectedRouterAddress,
          routerData: selected.routerData,
          deadlineBlock,
        },
      },
      openPlanOptions,
    );

    let plan;
    let usedFallbackSimMinColOut = false;
    try {
      plan = await buildOpenPlan(effectiveMinColOut);
    } catch (error) {
      // P1-13：MEV-Share Backrun 在 pending 目标交易尚未上链时，抬高后的 effectiveMinColOut (> selected.expectedOutRaw)
      // 在当前块估算可能回滚；绝不递增 simConsecutiveReverts 也不触发 halt，降级按 selected.minOutRaw 完成可行性/Gas 估算，
      // 随后签名交易仍严格写入抬高后的 effectiveMinColOut 保护链上 canRevert=false 底线！
      if (
        mevShareHint
        && error instanceof ContractError
        && error.code === 'simulation_reverted'
        && effectiveMinColOut > selected.expectedOutRaw
      ) {
        try {
          plan = await buildOpenPlan(selected.minOutRaw);
          usedFallbackSimMinColOut = true;
        } catch (fallbackErr) {
          eng.lastError = sanitizeFlashLoopError(fallbackErr);
          throw fallbackErr;
        }
      } else {
        if (error instanceof ContractError && error.code === 'deadline_block_too_far') {
          eng.lastBlockNumber = null;
          eng.lastBlockHead = null;
          eng.lastConsumedBlockHeadHash = null;
          eng.pendingBlockNumber = null;
          eng.watcher?.resetHighWatermark(eng.lastVerifiedHttpBlock?.blockNumber ?? null, eng.now());
          eng.onAlert?.('apyx-fault', `【Apyx 循环贷截止块异常】开仓规划已拦截并清理异常块高缓存：${error.message}`);
        } else if (error instanceof ContractError && error.code === 'simulation_reverted' && !mevShareHint) {
          eng.simConsecutiveReverts++;
          if (eng.simConsecutiveReverts >= cfg.maxConsecutiveReverts) {
            eng.scheduleHalt(`连续链上预模拟回滚达到 ${eng.simConsecutiveReverts} 次：${error.message}`, 'ops', effectiveMode);
          }
        }
        eng.lastError = sanitizeFlashLoopError(error);
        throw error;
      }
    }

    if (usedFallbackSimMinColOut && plan.action.kind === 'execute_flash_loop') {
      const finalExecParams = {
        ...plan.action.params,
        minColOut: effectiveMinColOut,
      };
      plan = {
        ...plan,
        action: {
          ...plan.action,
          params: finalExecParams,
        },
        tx: {
          ...plan.tx,
          data: encodeExecuteFlashLoopCall(finalExecParams),
        },
      };
    }

    if (plan.blockNumber >= Number(deadlineBlock)) {
      const msg = `开仓规划期间区块已推进至 #${plan.blockNumber}，已达截止块 #${deadlineBlock}，中止防无效打包`;
      eng.lastError = msg;
      throw new ContractError(409, 'block_advanced', msg);
    }

    // P0-1（L207 / L202 / L089）：跨多次网络 await 后、签名落盘广播前同步复核磁盘热钱包、会话控制态与参数修订
    if (eng.closed || eng.draining || signal.aborted) {
      throw new ContractError(409, 'engine_stopped', '服务正在停机或请求已中止，取消本次实盘开仓签名');
    }
    if (!eng.wallet || eng.walletEpoch !== walletEpochAtStart || !eng.ensureWalletOnDisk(eng.wallet)) {
      throw new ContractError(409, 'wallet_revoked', '开仓规划期间磁盘热钱包已吊销或更换（L207），已拦截签名');
    }
    if (eng.configState.revision !== configRevAtStart) {
      throw new ContractError(409, 'config_changed', '开仓规划期间风控参数已修订（L089），已取消本次签名');
    }
    if (params.standaloneLiveTest) {
      assertStandaloneStateValid('试单规划');
      params.recheckL205BeforeSign?.();
    } else if (eng.controlEpoch !== params.expectedEpoch || eng.sessionId !== params.expectedSessionId || eng.status !== 'running' || eng.mode !== 'live') {
      throw new ContractError(409, 'session_changed', '开仓规划期间会话状态已变更或已停机（L202），已取消本次签名');
    }

    const recheckBasis = !manual || marketMeta.requiresStrcHedge;
    const beforeSign = recheckBasis ? eng.getMonitorSnapshot() : params.snap;
    const strc = marketMeta.requiresStrcHedge ? eng.openingStrcAtSign(beforeSign) : undefined;
    const latestContext = eng.deriveMarketContext(beforeSign, strc?.price, 'live', strc?.fromBinance);
    checkOpeningWindow(Number(deadlineBlock) - plan.blockNumber, latestContext);
    if (strc?.price === null) {
      throw new ContractError(409, 'strc_stale', '签名前缺少新鲜 STRC 价格，等待重新报价');
    }
    const entry = recheckBasis ? latestContext : ctx;
    const { vaultRate18, effectiveAnchorCr } = entry;
    if (vaultRate18 === null || effectiveAnchorCr === null || !entry.anchorOk) {
      throw new ContractError(409, 'post_quote_discount_rejected', '签名前缺少有效的净值锚或金库汇率，等待重新报价');
    }
    // 日盘缺少同轮基准时保守锚仍可回退至 cappedCr，数值相等不能证明实时折算仍有效。
    if (marketMeta.requiresStrcHedge && !Number.isFinite(entry.liveEstimatedCr)) {
      throw new ContractError(409, 'live_anchor_missing', '签名前缺少有效的 STRC 实时理论 CR，等待重新报价');
    }
    const basis = { vaultRate18, effectiveAnchorCr };
    if (!manual) {
      // 已模拟的 calldata 无法原地抬高 minOut。锚价变化后必须仍满足实际采用的档位（包括降档和 MEV 预瞄）。
      const navAt = (apyAmountRaw18: bigint) => computeApyFullNavMetrics({
        marketKey: marketMeta.marketKey, loanAmountRaw: totalLoanRaw, apyAmountRaw18, ...basis,
      });
      const expectedOut = mevShareHint && effectiveMinColOut > selected.expectedOutRaw ? effectiveMinColOut : selected.expectedOutRaw;
      if (!(compareApyDiscountPct(navAt(effectiveMinColOut), chosenPolicy.activeMinDiscountPct) >= 0)
        || !(compareApyDiscountPct(navAt(expectedOut), effectiveMaxDiscountPct) <= 0)) {
        eng.lastError = '签名前复核折价已偏离所选档位或安全上限，等待重新报价';
        throw new ContractError(409, 'post_quote_discount_rejected', eng.lastError);
      }
    }
    // 手动可豁免折价触发线和净收益，但 USDC 的保证金、档位和休市 LTV 仍须与原预检一致。
    if (recheckBasis && (entry.cappedCr !== ctx.cappedCr || effectiveAnchorCr !== ctx.effectiveAnchorCr || vaultRate18 !== ctx.vaultRate18
      || entry.offHours !== ctx.offHours || entry.activeLadderRungIndex !== ctx.activeLadderRungIndex
      || entry.realAnchorLtvCapBps !== ctx.realAnchorLtvCapBps || entry.oraclePrice24 !== ctx.oraclePrice24
      || (entry.offHours && entry.projectedLtvPct !== null && entry.projectedLtvPct >= chosenPolicy.offHoursOpenMaxSafeLtvPct))) {
      eng.lastError = '签名前开仓预检基准已变化或已达休市开仓上限，等待重新报价并核对保证金';
      throw new ContractError(409, 'sizing_rejected', eng.lastError);
    }
    if (!manual) {
      checkQuotedNetEv(totalLoanRaw, finalFlashRaw, selected.expectedOutRaw, effectiveMinColOut, beforeSign, latestContext, basis);
    }
    const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
    const nowMs = eng.now();
    const txId = randomUUID();
    const targetBlock = Math.max(initialTargetBlock, plan.blockNumber + 1);
    const bundleSpan = cfg.submitMode === 'bundle'
      ? Math.max(1, Math.min(2, Number(deadlineBlock) - targetBlock + 1))
      : 1;
    const txContext: OpenTxContext = {
      kind: 'open',
      equityUsdcRaw: finalEquityRaw.toString(),
      flashAmountUsdcRaw: finalFlashRaw.toString(),
      minApyOutRaw: effectiveMinColOut.toString(),
      routerMode: selected.routerMode,
      routerAddress: selectedRouterAddress,
      entryAnchorCr: effectiveAnchorCr,
      entryVaultRate: entry.vaultRate ?? 1,
      entryVaultRate18: vaultRate18.toString(),
      hedgeRatio: enableHedge ? cfg.hedgeRatio : 0,
      enableBinanceHedge: enableHedge,
      binanceAccountKey: boundBinanceAccountKey,
      marketKey: marketMeta.marketKey,
      marketId: marketMeta.marketIdLower,
      loanDecimals: loanDec,
      preCollateralApyRaw: (ps?.collateral ?? 0n).toString(),
      preDebtUsdcRaw: (ps?.debt ?? 0n).toString(),
      preBorrowSharesRaw: (ps?.borrowShares ?? 0n).toString(),
      preLoanBalanceRaw: (ps?.loanBalance ?? 0n).toString(),
    };
    const txRec: FlashLoopTxRecord = {
      id: txId,
      kind: 'open',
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
      submitMode: mevShareHint ? 'bundle' : cfg.submitMode,
      routerMode: selected.routerMode,
      builderSummaryJson: null,
      gasUsed: null,
      effectiveGasPriceWei: null,
      feeEth: null,
      equityUsdc: scaleBigInt(finalEquityRaw, loanDec, 2),
      debtDeltaUsdc: scaleBigInt(finalFlashRaw, loanDec, 2),
      apyDelta: scaleBigInt(selected.expectedOutRaw, APYX_DECIMALS.apyUsd, 6),
      walletAddress: flashLoopVaultAddress(liveWallet),
      operatorAddress: flashLoopOperatorAddress(liveWallet),
      deadlineBlock: Number(deadlineBlock),
      contextJson: JSON.stringify(txContext),
      error: null,
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    // L095 / L212：先同步核对并预留平台级 L205 配额，再落库 inflight，落库失败绝不发往 Builder/RPC
    let releaseL205Quota: (() => void) | undefined;
    if (eng.l205Coordinator && Number.isFinite(openQuotaNotionalUsd) && openQuotaNotionalUsd > 0) {
      const quota = eng.l205Coordinator.reserveOpenQuota({
        accountKey: enableHedge ? boundBinanceAccountKey : null,
        notionalUsd: openQuotaNotionalUsd,
        reason: 'apyx flash-loop open',
      });
      if (!quota.ok) {
        eng.lastError = quota.reason;
        throw new ContractError(409, 'l205_quota_exceeded', quota.reason);
      }
      releaseL205Quota = quota.release;
    }
    try {
      eng.store.tx(() => {
        eng.store.insertTx(txRec);
      });
      markDispatched?.();
      eng.onWakeFeed?.();

      const submitSignal = params.submitSignal ?? signal;
      let submitRes: SubmitFlashLoopTxResult;
      if (mevShareHint) {
        const mevRes = await submitMevShareBackrunBundle({
          targetTxHash: mevShareHint.hash,
          backrunRawTx: signed.raw,
          backrunTxHash: signed.hash,
          targetBlockNumber: targetBlock,
          maxBlockNumber: Math.min(targetBlock + 5, Number(deadlineBlock)),
          identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
          fetchImpl: eng.fetchImpl,
          signal: submitSignal,
          now: eng.now,
        });
        submitRes = {
          ok: mevRes.ok,
          outcome: mevRes.ok ? 'accepted' : (mevRes.notSent || mevRes.disposition === 'rejected' ? 'rejected' : 'unknown'),
          submitMode: 'bundle',
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlockNumber: targetBlock,
          acceptedCount: mevRes.ok ? 1 : 0,
          attemptedCount: mevRes.notSent ? 0 : 1,
          notSent: mevRes.notSent,
          hasUnknownOutcome: mevRes.disposition === 'unknown',
          allDeterministicRejected: mevRes.notSent || mevRes.disposition === 'rejected',
          results: [{
            endpointLabel: `mev-share:${mevRes.endpointLabel}`,
            method: 'mev_sendBundle',
            targetBlockNumber: targetBlock,
            accepted: mevRes.ok,
            disposition: mevRes.disposition,
            httpStatus: mevRes.httpStatus,
            bundleHash: mevRes.bundleHash,
            txHash: signed.hash,
            latencyMs: mevRes.latencyMs,
            error: mevRes.error,
          }],
          error: mevRes.error,
        };
      } else {
        const submitRpc = cfg.submitMode === 'public_rpc'
          ? (params.submitSignal && params.submitSignal !== signal ? eng.createExecutionRpc(liveWallet, submitSignal) : liveRpc)
          : undefined;
        submitRes = await submitFlashLoopTransaction({
          rawTx: signed.raw,
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlockNumber: targetBlock,
          submitMode: cfg.submitMode,
          builderEndpoints: cfg.builderEndpoints,
          identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
          fallbackRpc: submitRpc,
          blockSpan: bundleSpan,
          fetchImpl: eng.fetchImpl,
          signal: submitSignal,
          now: eng.now,
        });
      }

      const outcome = eng.recordSubmitOutcome({
        txRec,
        submitRes,
        rejectedErrorFallback: '所有提交通道均确定性拒绝（未滑落公开内存池）',
        unknownErrorFallback: '部分提交通道超时或返回不确定状态，已保留在途状态等待链上权威对账',
        revertDeloopTargets: false,
      });
      if (outcome.rejected) {
        eng.lastError = outcome.finalTx.error;
        eng.log(`开仓交易 ${signed.hash.slice(0, 12)} 投递被全部通道拒绝（严守不滑落公开池）：${outcome.finalTx.error}`);
        throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '私有通道全部拒绝');
      }
      if (outcome.alreadySettled) {
        eng.lastExecAt = eng.now();
        eng.lastError = null;
        eng.log(`开仓交易 ${signed.hash.slice(0, 12)} 在投递返回前已由链上对账结清为 ${outcome.finalTx.status}，仅补记通道摘要（L089）`);
        return { tx: outcome.finalTx, position: outcome.finalTx.positionId ? eng.store.getPosition(outcome.finalTx.positionId) : null };
      }
      if (!submitRes.ok) {
        eng.lastExecAt = eng.now();
        eng.lastError = outcome.finalTx.error;
        eng.log(`开仓交易 ${signed.hash.slice(0, 12)} 投递结果不确定（保留 inflight 等链上权威对账）：${outcome.finalTx.error}`);
        eng.onAlert?.('apyx-fault', `【Apyx 循环贷开仓投递结果不确定】交易 ${signed.hash.slice(0, 12)} 已保留在途并等待链上回执/Nonce 结清：${outcome.finalTx.error}`);
        return { tx: outcome.finalTx, position: null };
      }

      eng.lastExecAt = eng.now();
      eng.lastError = null;
      eng.onAlert?.(
        'apyx-progress',
        `【Apyx 循环贷${mevShareHint ? 'MEV-Share Backrun ' : ''}开仓已投递】目标块 #${targetBlock}，路由 ${selected.routerMode}，自有 ${txRec.equityUsdc} / 借入 ${txRec.debtDeltaUsdc} ${marketMeta.loanSymbol}，已受理通道 ${submitRes.acceptedCount}/${submitRes.attemptedCount}`,
      );
      return { tx: outcome.finalTx, position: null };
    } finally {
      try { releaseL205Quota?.(); } catch { /* best effort */ }
    }
  });
}
