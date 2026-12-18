// Apyx 闪电循环贷 STRC 采样、实时锚定上下文、基本面与开仓安全门禁子模块。
import { anySignal } from '../../any-signal.mjs';
import { ContractError } from '../../contracts.ts';
import { lower } from '../../mev/codec.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_HEDGE_SYMBOL, APYX_REFERENCE } from '../contracts.ts';
import { APYX_MAX_SUPPLY_SPIKE_PCT, APYX_MIN_APY_TO_VAULT_RATIO, anchorStrcRef, computeConservativeAnchor, evaluateStrcFundingGate, hedgeAccountKey } from '../exec-types.ts';
import { computeApyFullNavMetrics, computeProjectedLtvPct, estimateAccruedMorphoDebt } from '../flash-loop-math.ts';
import { quoteBestFlashLoopRoute } from '../flash-loop-router.ts';
import { DEFAULT_FLASH_LOOP_CONFIG, FLASH_LOOP_CONFIG_BOUNDS, computeRealAnchorLtvCapBps, morphoLtvBps, planFlashLoopSizing, resolveFlashLoopEntryPolicy } from '../flash-loop-types.ts';
import type { FlashLoopMode, FlashLoopRouterPreference, FlashLoopSizingPlan } from '../flash-loop-types.ts';
import { flashLoopExpectedOwner, flashLoopMarketId } from '../flash-loop-wallet.ts';
import type { ApyxSnapshotView } from '../model.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { APY_VAULT_RATE_MAX_DRAWDOWN_BPS, CAPPED_CR_MAX_STALE_MS, DEFAULT_MAX_DISCOUNT_PCT, ETH_SLOT_SECONDS, LIVE_DEBT_ROUNDING_RESERVE_RAW, MAX_SANE_VAULT_RATE, OPEN_LOOP_COOLDOWN_SEC, ORACLE_ASYNC_SKEW_MS, PREVIEW_DUMMY_OPERATOR, PREVIEW_DUMMY_VAULT, RPC_SNAP_MAX_STALE_MS, STRC_HISTORY_WINDOW_MS, STRC_MAX_STALE_MS, ZERO_ADDR_LOWER, buildLocalCurvePoolBundle, isSecurityAttentionReason, openingBasis, parseOptionalApyHumanAmount, parseOptionalRawUint, serializeCandidate, serializeSizing } from './types.ts';
import type { ActiveFlashLoopMarketMeta, FlashLoopHaltKind, FlashLoopQuoteSnapshot } from './types.ts';

export async function sampleStrcPrice(eng: FlashLoopEngineHost,
  snap: ApyxSnapshotView,
  signal: AbortSignal,
): Promise<{ price: number | null; fresh: boolean; fromBinanceConnector: boolean }> {
  const t = eng.now();
  let price: number | null = null;
  let updatedAt: number | null = null;
  let fromBinanceConnector = false;
  let venue = 'none';
  if (eng.hedger.configured()) {
    try {
      const book = await eng.hedger.readBook(signal, STRC_MAX_STALE_MS);
      price = (Number(book.bid) + Number(book.ask)) / 2;
      updatedAt = book.receivedAt;
      fromBinanceConnector = true;
      venue = 'binance';
    } catch {
      if (eng.mode === 'observe' && snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
        price = snap.strc.markPrice;
        updatedAt = snap.sources.strc.at;
        venue = (snap.strc.primaryVenue ?? snap.strc.source ?? 'monitor').toLowerCase();
      }
    }
  } else if (snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
    price = snap.strc.markPrice;
    updatedAt = snap.sources.strc.at;
    venue = (snap.strc.primaryVenue ?? snap.strc.source ?? 'monitor').toLowerCase();
  }

  const fresh = price !== null && updatedAt !== null && Math.max(0, t - updatedAt) <= STRC_MAX_STALE_MS;
  if (fresh && price !== null) {
    eng.strcSamples.push({ at: t, price, venue });
    const cutoff = t - STRC_HISTORY_WINDOW_MS;
    while (eng.strcSamples.length > 0 && eng.strcSamples[0]!.at < cutoff) {
      eng.strcSamples.shift();
    }
  }
  return { price: fresh ? price : null, fresh, fromBinanceConnector: fresh && fromBinanceConnector };
}

/** 签名前只取最新现场，不发起异步刷新。与实盘采样一致，已配置 Binance 时不能用监控价替代失效盘口。 */
export function openingStrcAtSign(eng: FlashLoopEngineHost, snap: ApyxSnapshotView): { price: number | null; fromBinance: boolean } {
  const fromBinance = eng.hedger.configured();
  const book = fromBinance ? eng.hedger.lastBook() : null;
  const at = fromBinance ? book?.receivedAt : snap.sources.strc.at;
  const price = book ? (Number(book.bid) + Number(book.ask)) / 2
    : !fromBinance && snap.sources.strc.ok ? snap.strc.markPrice : null;
  const now = eng.now();
  const fresh = at != null && Number.isFinite(at) && at <= now + 10_000 && now - at <= STRC_MAX_STALE_MS
    && price !== null && Number.isFinite(price) && price > 0;
  return { price: fresh ? price : null, fromBinance };
}

export function computeStrcDrop5mPct(eng: FlashLoopEngineHost): number | null {
  if (eng.strcSamples.length < 2) return null;
  const latest = eng.strcSamples[eng.strcSamples.length - 1]!;
  let sameVenueCount = 0;
  let high5m = latest.price;
  for (const s of eng.strcSamples) {
    if (s.venue !== latest.venue) continue;
    if (latest.at - s.at <= 300_000) {
      sameVenueCount += 1;
      if (s.price > high5m) high5m = s.price;
    }
  }
  if (sameVenueCount < 2) return null;
  return high5m > 0 ? Math.round(((high5m - latest.price) / high5m) * 10000) / 100 : null;
}

// ---- Market & Anchor Derivation ----

export function deriveMarketContext(eng: FlashLoopEngineHost,
  snap: ApyxSnapshotView,
  strcOverride?: number | null,
  forMode: FlashLoopMode = eng.mode,
  strcFromBinance?: boolean,
): {
  marketMeta: ActiveFlashLoopMarketMeta;
  morphoMarket: ApyxSnapshotView['morpho']['markets'][number] | null;
  availableUsdc6: bigint | null;
  availableUsdc: number | null;
  totalSupplyRaw: bigint | null;
  totalBorrowRaw: bigint | null;
  utilization: number | null;
  borrowApy: number | null;
  oraclePrice24: bigint | null;
  oraclePrice: number | null;
  vaultRate18: bigint | null;
  vaultRate: number | null;
  cappedCr: number | null;
  liveEstimatedCr: number | null;
  effectiveAnchorCr: number | null;
  anchorOk: boolean;
  anchorReason: string | null;
  oracleSkewDetected: boolean;
  offHours: boolean;
  apxSpotBuyPrice: number | null;
  apxSpotSellPrice: number | null;
  apyInApxBuy: number | null;
  apyInApxSell: number | null;
  apySpotBuyPrice: number | null;
  apySpotSellPrice: number | null;
  discountPct: number | null;
  apyNavDiscountPct: number | null;
  apyNavExitCrRatioPct: number | null;
  realAnchorLtvCapBps: number | null;
  vaultMaxLtvClamped: boolean;
  activeLadderRungIndex: number | null;
  activeLadderMinDiscountPct: number | null;
  activeLadderMaxDebtSharePct: number | null;
  activeLadderTargetSafeLtvPct: number | null;
  offHoursHoldMaxSafeLtvPct: number;
  currentLtvPct: number | null;
  projectedLtvPct: number | null;
  accruedDebtRaw: bigint | null;
  openingAccrual: Parameters<typeof estimateAccruedMorphoDebt>[0] | null;
  openingBasis: ReturnType<typeof openingBasis>;
  morphoSingletonLoanBalanceRaw: bigint | null;
} {
  const cfg = eng.configState.config;
  const marketMeta = eng.activeMarketMeta(forMode);
  const market = snap.morpho.markets.find(m => lower(m.marketId) === marketMeta.marketIdLower) ?? null;
  const oc = eng.onchainStatus;
  const marketOc = oc && eng.wallet && lower(flashLoopMarketId(eng.wallet)) === marketMeta.marketIdLower ? oc : null;
  const ps = marketOc?.positionState ?? null;
  const vs = marketOc?.vaultState ?? null;
  const loanDec = marketMeta.loanDecimals;
  const oracleDecimals = 36 + loanDec - marketMeta.collateralDecimals; // USDC=24, apxUSD=36

  const scaleToLoanRaw = (val: number | null | undefined): bigint | null => {
    if (val === null || val === undefined || !Number.isFinite(val) || val < 0) return null;
    const units6 = BigInt(Math.max(0, Math.round(val * 1e6)));
    return loanDec >= 6 ? units6 * (10n ** BigInt(loanDec - 6)) : units6 / (10n ** BigInt(6 - loanDec));
  };

  const availableUsdc6 = ps
    ? ps.morphoAvailableLoan
    : scaleToLoanRaw(market?.liquidityAssets);
  const availableUsdc = availableUsdc6 !== null ? scaleBigInt(availableUsdc6, loanDec, 2) : null;
  const totalSupplyRaw = scaleToLoanRaw(market?.supplyAssets);
  const totalBorrowRaw = scaleToLoanRaw(market?.borrowAssets);

  const oraclePrice24 = ps && ps.oraclePrice > 0n
    ? ps.oraclePrice
    : (market?.oraclePriceRaw && /^\d+$/.test(market.oraclePriceRaw) && BigInt(market.oraclePriceRaw) > 0n
      ? BigInt(market.oraclePriceRaw)
      : (market?.oraclePrice !== null && market?.oraclePrice !== undefined && Number.isFinite(market.oraclePrice) && market.oraclePrice > 0
        ? BigInt(Math.round(market.oraclePrice * 1e8)) * (10n ** BigInt(oracleDecimals - 8))
        : null));
  const oraclePrice = oraclePrice24 !== null ? scaleBigInt(oraclePrice24, oracleDecimals, 6) : null;

  const vaultRate18 = oc?.vaultRate18 && BigInt(oc.vaultRate18) > 0n
    ? BigInt(oc.vaultRate18)
    : (snap.protocol.apyVaultRate !== null && Number.isFinite(snap.protocol.apyVaultRate) && snap.protocol.apyVaultRate > 0
      ? BigInt(Math.round(snap.protocol.apyVaultRate * 1e8)) * 10n ** 10n
      : null);
  const vaultRate = vaultRate18 !== null ? scaleBigInt(vaultRate18, 18, 6) : null;

  const apxSpotBuyPrice = oc?.inlineCurveApxUsdc?.spotBuyPrice ?? snap.curves.apxUsdc.spotBuyPrice ?? snap.curves.apxUsdc.spotMidPrice;
  const apxSpotSellPrice = oc?.inlineCurveApxUsdc?.spotSellPrice ?? snap.curves.apxUsdc.spotSellPrice ?? snap.curves.apxUsdc.spotMidPrice;
  const apyInApxBuy = oc?.inlineCurveApyApx?.spotBuyPrice ?? snap.curves.apyApx.spotBuyPrice ?? snap.curves.apyApx.spotMidPrice ?? vaultRate;
  const apyInApxSell = oc?.inlineCurveApyApx?.spotSellPrice ?? snap.curves.apyApx.spotSellPrice ?? snap.curves.apyApx.spotMidPrice ?? vaultRate;

  let cappedCr: number | null;
  let liveEstimatedCr: number | null;
  let effectiveAnchorCr: number | null;
  let anchorOk: boolean;
  let anchorReason: string | null;
  let oracleSkewDetected = false;
  let offHours = false;
  let apySpotBuyPrice: number | null;
  let apySpotSellPrice: number | null;

  if (!marketMeta.requiresStrcHedge) {
    // Phase 1 A2：apyUSD / apxUSD 零 STRC 风险池，锚定 1 apxUSD * vaultRate
    cappedCr = 1;
    liveEstimatedCr = 1;
    effectiveAnchorCr = 1;
    anchorOk = vaultRate18 !== null && vaultRate18 > 0n;
    anchorReason = anchorOk ? null : '缺少 apyUSD/apxUSD 金库汇率 vaultRate';
    apySpotBuyPrice = apyInApxBuy;
    apySpotSellPrice = apyInApxSell;
  } else {
    const walletCrUsed = Boolean(oc?.cappedCr1e8 && BigInt(oc.cappedCr1e8) > 0n);
    cappedCr = walletCrUsed
      ? scaleBigInt(BigInt(oc!.cappedCr1e8!), 8, 6)
      : snap.protocol.cappedCr;
    // P0 #2：区分「行情 RPC 断源/陈旧」与「RPC 新鲜但链上 CR >2h 未更新（真实美股休市）」；行情陈旧时绝不误标 offHours！
    const nowMs = eng.now();
    const feedRpcFresh = snap.sources.rpc.ok
      && !snap.stale
      && snap.protocol.cappedCrSampleFresh !== false
      && snap.protocol.cappedCrState !== 'stale_feed'
      && snap.sources.rpc.at !== null
      && nowMs - snap.sources.rpc.at <= Math.max(RPC_SNAP_MAX_STALE_MS, snap.staleAfterMs);
    const walletCrFresh = walletCrUsed
      && Boolean(oc && !oc.error && oc.cappedCrUpdatedAtMs !== null && nowMs - oc.checkedAt <= RPC_SNAP_MAX_STALE_MS);
    if (walletCrFresh) {
      offHours = oc!.checkedAt - oc!.cappedCrUpdatedAtMs! > APYX_REFERENCE.oracleOffHoursMs;
    } else {
      offHours = feedRpcFresh && snap.protocol.cappedCrOffHours === true;
    }
    const book = strcOverride === undefined ? eng.hedger.lastBook() : null;
    const bookFresh = book && eng.now() - book.receivedAt <= STRC_MAX_STALE_MS ? book : null;
    const strcLiveUsd = strcOverride !== undefined
      ? strcOverride
      : (bookFresh
        ? (Number(bookFresh.bid) + Number(bookFresh.ask)) / 2
        : (forMode === 'live' && (eng.status === 'running' || eng.status === 'paused')
          ? null
          : (snap.sources.strc.ok ? snap.strc.markPrice : null)));
    const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
    // v0.203.1：基准价属于快照那一轮 CR；钱包自读的 CR 已换轮次时不能再配旧基准。
    // 按喂价更新时间比较：两边对 CR 的小数位处理不同，数值不能直接比。
    const sameCrRound = !walletCrUsed
      || (oc!.cappedCrUpdatedAtMs !== null && oc!.cappedCrUpdatedAtMs === snap.protocol.cappedCrUpdatedAt);
    const liveFromBinance = strcOverride !== undefined
      ? Boolean(strcFromBinance)
      : Boolean(bookFresh);
    const strcRefUsd = sameCrRound
      ? anchorStrcRef(snap.protocol, liveFromBinance, snap.strc.primaryVenue)
      : null;
    const strcRefSource = strcRefUsd !== null ? snap.protocol.strcRefSource : null;
    const effectiveCrUpdatedAt = walletCrUsed
      ? (oc!.cappedCrUpdatedAtMs ?? null)
      : snap.protocol.cappedCrUpdatedAt;
    const strcOracleUpdatedAt = oc?.inlineStrcOracleUpdatedAtMs ?? snap.protocol.strcOracleUpdatedAt;
    const anchor = computeConservativeAnchor({
      cappedCr,
      cappedCrOffHours: offHours,
      cappedCrUpdatedAt: effectiveCrUpdatedAt,
      strcRefUsd,
      strcRefSource,
      strcOracleUpdatedAt,
      strcLiveUsd,
      nowMs: eng.now(),
      minCappedCr,
      maxCappedCrStaleMs: CAPPED_CR_MAX_STALE_MS,
      maxOracleSkewMs: ORACLE_ASYNC_SKEW_MS,
    });
    liveEstimatedCr = anchor.liveEstimatedCr;
    effectiveAnchorCr = anchor.ok ? anchor.anchorCr : null;
    anchorOk = anchor.ok;
    anchorReason = anchor.reason;
    oracleSkewDetected = anchor.oracleSkewDetected === true;

    apySpotBuyPrice = apxSpotBuyPrice !== null && apyInApxBuy !== null
      ? Math.round(apxSpotBuyPrice * apyInApxBuy * 1e6) / 1e6
      : snap.ratios.apyImpliedUsd;
    apySpotSellPrice = apxSpotSellPrice !== null && apyInApxSell !== null
      ? Math.round(apxSpotSellPrice * apyInApxSell * 1e6) / 1e6
      : null;
  }

  // Phase 1 S3：统一 apyUSD 真实全净值开平仓口径（防 apyUSD/apxUSD 折价时盲目平仓）
  const navBuy = vaultRate18 !== null && effectiveAnchorCr !== null && apySpotBuyPrice !== null
    ? computeApyFullNavMetrics({
      marketKey: marketMeta.marketKey,
      apyExecPrice: apySpotBuyPrice,
      effectiveAnchorCr,
      vaultRate18,
    })
    : null;
  const navSell = vaultRate18 !== null && effectiveAnchorCr !== null && apySpotSellPrice !== null
    ? computeApyFullNavMetrics({
      marketKey: marketMeta.marketKey,
      apyExecPrice: apySpotSellPrice,
      effectiveAnchorCr,
      vaultRate18,
    })
    : null;

  const apyNavDiscountPct = navBuy?.ok ? Math.round(navBuy.discountPct * 100) / 100 : null;
  const apyNavExitCrRatioPct = navSell?.ok ? Math.round(navSell.crRatioPct * 100) / 100 : null;
  const legacyApxDiscountPct = marketMeta.requiresStrcHedge && effectiveAnchorCr !== null && effectiveAnchorCr > 0 && apxSpotBuyPrice !== null
    ? Math.round(((effectiveAnchorCr - apxSpotBuyPrice) / effectiveAnchorCr) * 10000) / 100
    : null;
  const discountPct = apyNavDiscountPct ?? legacyApxDiscountPct;

  const vaultMaxLtvBps = vs ? vs.maxLtvBps : marketMeta.lltvBps - 400;
  const cfgMaxDebtRaw = scaleToLoanRaw(cfg.maxTotalDebtUsdc) ?? 0n;
  const baseMaxDebtRaw = vs ? (vs.maxTotalDebt < cfgMaxDebtRaw ? vs.maxTotalDebt : cfgMaxDebtRaw) : cfgMaxDebtRaw;
  const entryPolicy = resolveFlashLoopEntryPolicy(
    cfg,
    discountPct,
    {
      requiresStrcHedge: marketMeta.requiresStrcHedge,
      offHours,
      baseMaxDebtRaw,
      vaultMaxLtvBps,
      hasOnchainVaultState: Boolean(vs),
    },
  );
  // P0 #2：休市期间开仓安全 LTV 上限同步收紧至 offHoursOpenMaxSafeLtvPct，防止降杠杆后立即重开回高 LTV 陷入死循环
  const realAnchorLtvCapBps = !marketMeta.requiresStrcHedge
    ? entryPolicy.clampedTargetSafeLtvBps
    : (cappedCr !== null && effectiveAnchorCr !== null
      ? computeRealAnchorLtvCapBps(entryPolicy.effectiveTargetSafeLtvBps, cappedCr, effectiveAnchorCr, vaultMaxLtvBps)
      : null);

  const inlineBorrowApy = marketOc?.inlineBorrowApyPct !== null && marketOc?.inlineBorrowApyPct !== undefined && Number.isFinite(marketOc.inlineBorrowApyPct)
    ? marketOc.inlineBorrowApyPct / 100
    : null;
  const effectiveBorrowApy = inlineBorrowApy ?? market?.borrowApy ?? null;
  const effectiveTotalSupplyRaw = marketOc?.inlineMorphoMarket?.totalSupplyAssets ?? totalSupplyRaw;
  const effectiveTotalBorrowRaw = marketOc?.inlineMorphoMarket?.totalBorrowAssets ?? totalBorrowRaw;
  const effectiveUtil = marketOc?.inlineMorphoMarket && marketOc.inlineMorphoMarket.totalSupplyAssets > 0n
    ? Number((marketOc.inlineMorphoMarket.totalBorrowAssets * 10_000n) / marketOc.inlineMorphoMarket.totalSupplyAssets) / 10_000
    : (market?.utilization ?? null);

  // 以同一市场的计息时间和利率核算未结利息，事件对账仍保留链上原值。
  const lastUpdateSec: bigint | number | null = marketOc?.inlineMorphoMarket?.lastUpdate !== undefined && marketOc.inlineMorphoMarket.lastUpdate > 0n
    ? marketOc.inlineMorphoMarket.lastUpdate
    : (market?.lastUpdate !== null && market?.lastUpdate !== undefined && Number.isFinite(market.lastUpdate) && market.lastUpdate > 0
      ? Math.floor(market.lastUpdate / 1000)
      : null);
  const nowSecForAccrual = Math.max(
    Math.floor(eng.now() / 1000),
    oc?.blockTimestamp ? Math.floor(oc.blockTimestamp / 1000) : 0,
  );
  const rateWadStr = marketOc?.inlineBorrowRatePerSecondWad ?? market?.borrowRatePerSecondRaw ?? null;
  const borrowRatePerSecondWad = rateWadStr && /^\d+$/.test(rateWadStr) ? BigInt(rateWadStr) : null;
  const accrual = ps && ps.debt > 0n ? {
    debtRaw: ps.debt,
    lastUpdateSec,
    nowSec: nowSecForAccrual,
    borrowRatePerSecondWad,
    borrowApyPct: effectiveBorrowApy !== null ? effectiveBorrowApy * 100 : null,
  } : null;
  const accruedDebtRaw = accrual ? estimateAccruedMorphoDebt(accrual) : (ps?.debt ?? null);

  let currentLtvPct: number | null = null;
  if (ps && accruedDebtRaw !== null && accruedDebtRaw > 0n) {
    let effLtvBps = Number(ps.ltvBps);
    if (accruedDebtRaw > ps.debt && ps.collateral > 0n && oraclePrice24 !== null && oraclePrice24 > 0n) {
      effLtvBps = Math.max(effLtvBps, morphoLtvBps(accruedDebtRaw, ps.collateral, oraclePrice24));
    }
    currentLtvPct = effLtvBps / 100;
  }
  // P0-3：即使周末 STRC 暴跌导致 liveEstimatedCr < minCappedCr 使开仓锚 fail-closed，减险投影 LTV 仍须使用 liveEstimatedCr 避免低估清算风险！
  const projectionAnchorCr = effectiveAnchorCr ?? liveEstimatedCr;
  const projectedLtvPct = currentLtvPct !== null
    ? (marketMeta.requiresStrcHedge && cappedCr !== null && projectionAnchorCr !== null && projectionAnchorCr > 0
      ? Math.round(computeProjectedLtvPct(currentLtvPct, cappedCr, projectionAnchorCr) * 100) / 100
      : currentLtvPct)
    : null;

  // P1-C1：Morpho 单例合约 loanToken 余额（优先同块 Multicall3 读取，缺失则回退 snap.morpho.flashLoanCaps）
  let morphoSingletonLoanBalanceRaw: bigint | null = null;
  if (marketOc?.morphoSingletonLoanBalance && /^\d+$/.test(marketOc.morphoSingletonLoanBalance)) {
    morphoSingletonLoanBalanceRaw = BigInt(marketOc.morphoSingletonLoanBalance);
  } else if (snap.morpho?.flashLoanCaps) {
    const capHuman = marketMeta.marketKey === 'apyusd-apxusd'
      ? snap.morpho.flashLoanCaps.apxUsd
      : snap.morpho.flashLoanCaps.usdc;
    morphoSingletonLoanBalanceRaw = scaleToLoanRaw(capHuman);
  }

  return {
    marketMeta,
    morphoMarket: market,
    availableUsdc6,
    availableUsdc,
    totalSupplyRaw: effectiveTotalSupplyRaw,
    totalBorrowRaw: effectiveTotalBorrowRaw,
    utilization: effectiveUtil,
    borrowApy: effectiveBorrowApy,
    oraclePrice24,
    oraclePrice,
    vaultRate18,
    vaultRate,
    cappedCr,
    liveEstimatedCr,
    effectiveAnchorCr,
    anchorOk,
    anchorReason,
    oracleSkewDetected,
    offHours,
    apxSpotBuyPrice,
    apxSpotSellPrice,
    apyInApxBuy,
    apyInApxSell,
    apySpotBuyPrice,
    apySpotSellPrice,
    discountPct,
    apyNavDiscountPct,
    apyNavExitCrRatioPct,
    realAnchorLtvCapBps,
    vaultMaxLtvClamped: entryPolicy.vaultMaxLtvClamped,
    activeLadderRungIndex: entryPolicy.matchedRungIndex,
    activeLadderMinDiscountPct: entryPolicy.matchedRung?.minDiscountPct ?? null,
    activeLadderMaxDebtSharePct: entryPolicy.matchedRung?.maxDebtSharePct ?? null,
    activeLadderTargetSafeLtvPct: entryPolicy.matchedRung?.targetSafeLtvPct ?? null,
    offHoursHoldMaxSafeLtvPct: entryPolicy.offHoursHoldMaxSafeLtvPct,
    currentLtvPct,
    projectedLtvPct,
    accruedDebtRaw,
    openingAccrual: accrual,
    openingBasis: openingBasis(marketOc),
    morphoSingletonLoanBalanceRaw,
  };
}

// ---- Block N+1 Evaluation & Execution ----

export function checkFundamentalAnomalies(eng: FlashLoopEngineHost,
  snap: ApyxSnapshotView,
  ctx: ReturnType<FlashLoopEngineHost['deriveMarketContext']>,
): { ok: true } | { ok: false; code: string; message: string; halt: boolean; haltKind: FlashLoopHaltKind } {
  const cfg = eng.configState.config;

  // 1) apyVaultRate 回撤 > 1 bps -> 安全级熔断（P1 #3：仅从 feed.ts 经连续确认且 <=100 的 apyVaultRatePeak 推进本地峰值，禁止拿单拍原始 vaultRate 污染峰值！）
  let drawdownBps = snap.protocol.apyVaultRateDrawdownBps ?? null;
  const confirmedPeak = snap.protocol.apyVaultRatePeak;
  if (
    typeof confirmedPeak === 'number'
    && Number.isFinite(confirmedPeak)
    && confirmedPeak > 0
    && confirmedPeak <= MAX_SANE_VAULT_RATE
    && (eng.apyVaultRatePeak === null || confirmedPeak > eng.apyVaultRatePeak)
  ) {
    eng.apyVaultRatePeak = confirmedPeak;
  }
  if (
    drawdownBps === null
    && eng.apyVaultRatePeak !== null
    && eng.apyVaultRatePeak > 0
    && ctx.vaultRate !== null
    && Number.isFinite(ctx.vaultRate)
    && ctx.vaultRate > 0
    && ctx.vaultRate < eng.apyVaultRatePeak
  ) {
    drawdownBps = ((eng.apyVaultRatePeak - ctx.vaultRate) / eng.apyVaultRatePeak) * 10_000;
  }
  if (drawdownBps !== null && Number.isFinite(drawdownBps) && drawdownBps > APY_VAULT_RATE_MAX_DRAWDOWN_BPS) {
    return {
      ok: false,
      code: 'apy_vault_rate_drawdown',
      message: `apyUSD 金库汇率 apyVaultRate 发生异常回撤 ${drawdownBps.toFixed(2)} bps（> ${APY_VAULT_RATE_MAX_DRAWDOWN_BPS} bps），疑似坏账风险，已触发安全熔断`,
      halt: true,
      haltKind: 'security',
    };
  }

  // 2) apxTotalSupply 异常增发 >= 25% -> 安全级熔断
  let supplyChangePct = snap.protocol.apxSupplyChangePct ?? null;
  if (snap.protocol.apxTotalSupply !== null && snap.protocol.apxTotalSupply > 0) {
    if (eng.apxSupplyBaseline === null) {
      eng.apxSupplyBaseline = snap.protocol.apxTotalSupply;
    } else if (supplyChangePct === null && eng.apxSupplyBaseline > 0) {
      supplyChangePct = ((snap.protocol.apxTotalSupply - eng.apxSupplyBaseline) / eng.apxSupplyBaseline) * 100;
    }
  }
  if (supplyChangePct !== null && Number.isFinite(supplyChangePct) && supplyChangePct >= APYX_MAX_SUPPLY_SPIKE_PCT) {
    return {
      ok: false,
      code: 'apx_supply_spike',
      message: `apxUSD 总供应量短时异常增发 +${supplyChangePct.toFixed(2)}%（>= ${APYX_MAX_SUPPLY_SPIKE_PCT}%），疑似铸币异常，已触发安全熔断`,
      halt: true,
      haltKind: 'security',
    };
  }

  // 3) 链上 Capped CR 单轮骤降 >= crDropStepPct -> 运维级熔断（立即停开新仓，但允许红线 #4 健康因子 Keeper 减险）
  if (ctx.marketMeta.requiresStrcHedge && ctx.cappedCr !== null && ctx.cappedCr > 0) {
    const prevCr = eng.lastKnownCappedCr;
    const stepPct = cfg.crDropStepPct ?? DEFAULT_FLASH_LOOP_CONFIG.crDropStepPct;
    if (prevCr !== null && prevCr > 0 && ctx.cappedCr < prevCr) {
      const dropPct = ((prevCr - ctx.cappedCr) / prevCr) * 100;
      if (dropPct >= stepPct) {
        // P1 #8：触发骤降熔断时严禁覆写 CR 基线，确保无论何种入口（含 MEV-Share hint）都不会吞掉熔断或污染基线
        return {
          ok: false,
          code: 'cr_step_drop',
          message: `链上 Capped CR 单次骤降 ${dropPct.toFixed(2)}%（${prevCr.toFixed(4)} → ${ctx.cappedCr.toFixed(4)}，>= ${stepPct}%），已触发防接飞刀熔断`,
          halt: true,
          haltKind: 'ops',
        };
      }
    }
    if (eng.lastKnownCappedCr !== ctx.cappedCr) {
      eng.setLastKnownCappedCr(ctx.cappedCr);
    }
  }

  return { ok: true };
}

/** P0-5 / P1-6 / P1-12：自动开仓与人工单块触发共享的实盘安全门禁；仅 manual 时豁免首档折价触发线与开仓冷却。 */
export function checkOpenSafetyGates(eng: FlashLoopEngineHost,
  snap: ApyxSnapshotView,
  strcFresh: boolean,
  ctx: ReturnType<FlashLoopEngineHost['deriveMarketContext']>,
  nowMs: number,
  options: { checkOpportunity: boolean; forMevShare?: boolean },
): { ok: true } | { ok: false; code: string; message: string; halt?: boolean; haltKind?: FlashLoopHaltKind; silent?: boolean } {
  const cfg = eng.configState.config;
  const oc = eng.onchainStatus;
  const ps = oc?.positionState ?? null;
  const vs = oc?.vaultState ?? null;
  const loanDec = ctx.marketMeta.loanDecimals;
  const toLoanRaw = (amount: number): bigint => {
    const u6 = BigInt(Math.max(0, Math.round(amount * 1e6)));
    return loanDec >= 6 ? u6 * (10n ** BigInt(loanDec - 6)) : u6 / (10n ** BigInt(6 - loanDec));
  };
  const cfgMaxDebtRaw = toLoanRaw(cfg.maxTotalDebtUsdc);
  const baseMaxDebtRaw = vs ? (vs.maxTotalDebt < cfgMaxDebtRaw ? vs.maxTotalDebt : cfgMaxDebtRaw) : cfgMaxDebtRaw;
  // 折价未到首档时（手动开仓、MEV-Share 预瞄）按首档的休市上限与累计负债上限执行
  const policy = resolveFlashLoopEntryPolicy(cfg, ctx.discountPct, {
    requiresStrcHedge: ctx.marketMeta.requiresStrcHedge,
    offHours: ctx.offHours,
    baseMaxDebtRaw,
    vaultMaxLtvBps: vs ? vs.maxLtvBps : ctx.marketMeta.lltvBps - 400,
    hasOnchainVaultState: Boolean(vs),
  });

  if (eng.mode === 'live') {
    const marketMismatch = eng.checkLiveMarketConfigMismatch();
    if (marketMismatch) {
      return { ok: false, code: 'market_mismatch', message: marketMismatch };
    }
  }
  if (eng.store.listPendingExecTxs(eng.mode, eng.vaultAddress(), eng.operatorAddress()).length > 0) {
    return { ok: false, code: 'tx_pending', message: '已有在途循环贷链上交易尚未结清', silent: true };
  }
  const attentionPositions = eng.store.listActivePositions(eng.mode).filter(p => p.status === 'attention');
  if (attentionPositions.length > 0) {
    const hasSecurityAttention = attentionPositions.some(p => isSecurityAttentionReason(p.attentionReason));
    return {
      ok: false,
      code: 'attention_position',
      message: '存在待人工核对的异常循环贷持仓',
      halt: true,
      haltKind: hasSecurityAttention ? 'security' : 'ops',
    };
  }

  const canonicalReverts = eng.store.countCanonicalConsecutiveReverts(eng.vaultAddress(), eng.operatorAddress());
  if (Math.max(canonicalReverts, eng.simConsecutiveReverts) >= cfg.maxConsecutiveReverts) {
    return {
      ok: false,
      code: 'consecutive_reverts_limit',
      message: `连续链上/模拟失败已达阈值（${cfg.maxConsecutiveReverts} 次），触发熔断停机`,
      halt: true,
      haltKind: 'ops',
    };
  }

  const fundamental = eng.checkFundamentalAnomalies(snap, ctx);
  if (!fundamental.ok) {
    return {
      ok: false,
      code: fundamental.code,
      message: fundamental.message,
      halt: fundamental.halt,
      haltKind: fundamental.haltKind,
    };
  }

  if (options.checkOpportunity) {
    if (eng.cooldownUntil !== null && nowMs < eng.cooldownUntil) {
      return { ok: false, code: 'cooldown', message: '冷却中', silent: true };
    }
    if (eng.lastExecAt > 0 && nowMs - eng.lastExecAt < OPEN_LOOP_COOLDOWN_SEC * 1000) {
      return { ok: false, code: 'cooldown', message: '冷却中', silent: true };
    }
  }

  const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
  if (!snap.sources.rpc.ok || rpcAgeMs > RPC_SNAP_MAX_STALE_MS) {
    return { ok: false, code: 'snapshot_stale', message: '主网监控快照陈旧或不可用，跳过新开仓' };
  }

  if (!ctx.anchorOk || ctx.effectiveAnchorCr === null || ctx.cappedCr === null) {
    return { ok: false, code: 'anchor_unavailable', message: ctx.anchorReason ?? '保守锚不可用（美股休市缺新鲜 STRC、预言机错位或 CR 超期）' };
  }
  // P2：缺实时 STRC 样本或实时折算理论 CR 锚时开仓门禁严格 fail-closed（不影响减险/平仓）
  if (ctx.marketMeta.requiresStrcHedge) {
    if (!strcFresh || eng.strcSamples.length === 0) {
      return { ok: false, code: 'strc_samples_missing', message: '缺少新鲜 STRC 价格样本（fail-closed），暂停新开仓' };
    }
    if (ctx.liveEstimatedCr === null || !Number.isFinite(ctx.liveEstimatedCr)) {
      return { ok: false, code: 'live_anchor_missing', message: '缺少 STRC 实时折算理论 CR 锚（liveEstimatedCr 缺失，fail-closed），暂停新开仓' };
    }
    // P0 #2：休市期间若当前投影 LTV 已触及或超出开仓口径休市安全上限，禁止继续开新杠杆仓
    const offHoursSafeLtvPct = policy.offHoursOpenMaxSafeLtvPct;
    if (ctx.offHours && ctx.projectedLtvPct !== null && ctx.projectedLtvPct >= offHoursSafeLtvPct) {
      return {
        ok: false,
        code: 'off_hours_ltv_exceeded',
        message: `美股休市期间当前投影 LTV（${ctx.projectedLtvPct.toFixed(2)}%）已达或超出休市安全上限 ${offHoursSafeLtvPct}%，暂停新开仓`,
      };
    }
  }
  if (ctx.apySpotBuyPrice === null || ctx.discountPct === null || (ctx.marketMeta.requiresStrcHedge && ctx.apxSpotBuyPrice === null)) {
    return { ok: false, code: 'price_unavailable', message: '缺少有效的现货买价，跳过新开仓' };
  }

  // P0-5：防接飞刀最高折价上限（疑似协议坏账/恶性脱锚时冻结自动开仓）
  const maxDiscountPct = cfg.maxDiscountPct ?? DEFAULT_MAX_DISCOUNT_PCT;
  if (ctx.discountPct > maxDiscountPct) {
    return {
      ok: false,
      code: 'max_discount_exceeded',
      message: `当前折价 ${ctx.discountPct.toFixed(2)}% 超过防接飞刀上限 ${maxDiscountPct}%，已冻结新开仓`,
    };
  }

  // P0-5 + P1-2：仅 apyUSD/USDC 市场检查 apyUSD/apxUSD 二级折价偏离金库汇率（< 0.75，避免与 -8% 折价档位冲突）；
  // apyUSD/apxUSD 市场本身以相对 vaultRate 折价开仓，已有 maxDiscountPct 作为防接飞刀上限
  if (ctx.marketMeta.requiresStrcHedge && ctx.apyInApxBuy !== null && ctx.vaultRate !== null && ctx.vaultRate > 0) {
    const apyToVaultRatio = ctx.apyInApxBuy / ctx.vaultRate;
    if (apyToVaultRatio < APYX_MIN_APY_TO_VAULT_RATIO) {
      return {
        ok: false,
        code: 'apy_rate_depeg',
        message: `apyUSD/apxUSD 相对金库汇率比率 ${(apyToVaultRatio * 100).toFixed(2)}% 低于安全线 ${(APYX_MIN_APY_TO_VAULT_RATIO * 100).toFixed(0)}%，暂停新开仓`,
      };
    }
  }

  if (options.checkOpportunity && ctx.discountPct < policy.entryMinDiscountPct) {
    return { ok: false, code: 'discount_below_min', message: '当前折价未达开仓阈值', silent: true };
  }

  // 可借流动性与借款利率不设门槛：规模由流动性缓冲、交易后利用率与单例余额约束，利息由求解器按交易后利率扣除
  if (ctx.availableUsdc6 === null) {
    return { ok: false, code: 'morpho_liquidity_low', message: `缺少 Morpho 可用 ${ctx.marketMeta.loanSymbol} 流动性数据` };
  }
  if (eng.mode === 'live' && ctx.borrowApy === null) {
    return { ok: false, code: 'morpho_apy_missing', message: '实盘缺少 Morpho 实时借款 APY 数据（fail-closed）' };
  }

  // P2：STRC 资金费率门禁（min(|f_binance|, |f_hyperliquid|) <= 200% 放行，双所皆缺失 fail-closed，绝不影响平仓与紧急减险）
  if (eng.hedgeActiveForCurrentConfig()) {
    const fundingGate = evaluateStrcFundingGate({
      venues: snap.strc.venues,
      fundingAnnualized: snap.strc.fundingAnnualized,
      primaryVenue: snap.strc.primaryVenue,
      fundingAtMs: snap.sources.strc.at,
      nowMs,
    });
    if (!fundingGate.ok) {
      return {
        ok: false,
        code: fundingGate.fundingAnnualized === null ? 'strc_funding_missing' : 'strc_funding_extreme',
        message: fundingGate.reason ?? 'STRC 永续实时资金费率门禁未通过（fail-closed），暂停新开仓',
      };
    }
  }

  if (eng.mode === 'live') {
    if (!eng.wallet || !eng.onchainStatus || eng.onchainError) {
      return { ok: false, code: 'onchain_missing', message: eng.onchainError ?? '未读到循环贷金库链上状态' };
    }
    const oc = eng.onchainStatus;
    if (oc.codeHashMismatch || oc.codeMissing || !oc.codeVerified || oc.stateReadUnauthorized || !oc.marketMatches || !oc.operatorMatches || !oc.ownerSeparationOk) {
      return { ok: false, code: 'vault_verification_failed', message: oc.error ?? '循环贷金库链上代码指纹、市场参数或冷热分权校验失败', halt: true, haltKind: 'security' };
    }
    if (oc.error) {
      return { ok: false, code: 'onchain_error', message: oc.error };
    }
    const vs = oc.vaultState;
    const ps = oc.positionState;
    if (!vs || !ps) {
      return { ok: false, code: 'onchain_incomplete', message: '循环贷金库链上状态读取不完整' };
    }
    const expOwner = flashLoopExpectedOwner(eng.wallet);
    if (lower(vs.owner) !== expOwner) {
      return {
        ok: false,
        code: 'owner_mismatch',
        message: `链上金库 Owner（${vs.owner}）与期望冷钱包（${expOwner}）不一致`,
        halt: true,
        haltKind: 'security',
      };
    }
    if (lower(vs.pendingOwner) !== ZERO_ADDR_LOWER) {
      return { ok: false, code: 'pending_owner', message: '金库存在未清零的待接管 pendingOwner，暂停自动执行', halt: true, haltKind: 'security' };
    }
    if (vs.paused) {
      return { ok: false, code: 'vault_paused', message: '循环贷金库处于链上暂停状态（paused=true）', halt: true, haltKind: 'security' };
    }
    const anyRouterAllowed = oc.paraswapAllowed === true || oc.pendleAllowed === true || oc.curveNgAllowed === true || oc.adapterAllowed === true;
    if (!anyRouterAllowed) {
      return { ok: false, code: 'no_router_allowed', message: '金库链上尚未启用白名单路由器，请由冷钱包调用 setRouter' };
    }
    if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
      return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单' };
    }
    if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
      return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 Pendle V4，但金库链上未将其加入白名单' };
    }
    if (cfg.routerPreference === 'curve_ng' && oc.curveNgAllowed !== true) {
      return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 Curve Router NG，但金库链上未将其加入白名单' };
    }
    if (cfg.routerPreference === 'adapter' && oc.adapterAllowed !== true) {
      return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 PoolSwapAdapter，但金库链上未将其加入白名单' };
    }
    const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
    if (ctx.marketMeta.requiresStrcHedge && (ctx.cappedCr === null || ctx.cappedCr < minCappedCr || ctx.cappedCr > 1.05)) {
      return { ok: false, code: 'cr_invalid', message: `Chainlink Capped CR 当前无效或低于下限 ${minCappedCr}` };
    }
    const eth = scaleBigInt(BigInt(eng.onchainStatus.operatorEthWei), 18, 6);
    if (eth < cfg.minEthGas) {
      return { ok: false, code: 'low_eth_gas', message: `Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH` };
    }
    if (eng.hedgeActiveForCurrentConfig()) {
      if (!eng.confirmedBinanceAccountKey || !eng.binanceBinding || eng.confirmedBinanceAccountKey !== hedgeAccountKey(eng.binanceBinding)) {
        return { ok: false, code: 'binance_unconfirmed', message: '运行中新开启了 Binance 对冲或账户已变更，请先停机并通过账户二次确认重启实盘' };
      }
      if (!strcFresh) {
        return { ok: false, code: 'strc_stale', message: 'Binance STRCUSDT 盘口陈旧，暂停实盘开仓' };
      }
      if (eng.l205BlockedReason) {
        return { ok: false, code: 'l205_blocked', message: eng.l205BlockedReason };
      }
      if (!eng.l205Coordinator && eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        return { ok: false, code: 'l205_blocked', message: `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被兄弟模块占用` };
      }
    }
  }

  if (policy.rungMaxTotalDebtRaw !== null) {
    const vaultCurrentDebtRaw = eng.debtForOpening(ps?.debt, ctx.openingAccrual);
    if (vaultCurrentDebtRaw + eng.openingDebtReserve() >= policy.rungMaxTotalDebtRaw) {
      return {
        ok: false,
        code: 'ladder_rung_cap_reached',
        message: `已达当前折价档位（#${policy.activeRungIndex + 1}，≥${policy.activeRung.minDiscountPct}%）累计负债上限 ${scaleBigInt(policy.rungMaxTotalDebtRaw, loanDec, 2)} ${ctx.marketMeta.loanSymbol}`,
        silent: true,
      };
    }
  }
  return { ok: true };
}

export function canOpenNewLoop(eng: FlashLoopEngineHost,
  snap: ApyxSnapshotView,
  strcFresh: boolean,
  ctx: ReturnType<FlashLoopEngineHost['deriveMarketContext']>,
  nowMs: number,
): boolean {
  const gate = eng.checkOpenSafetyGates(snap, strcFresh, ctx, nowMs, { checkOpportunity: true });
  if (gate.ok) return true;
  if (gate.halt) {
    eng.scheduleHalt(gate.message, gate.haltKind ?? 'security');
  } else if (!gate.silent) {
    eng.lastError = gate.message;
  }
  return false;
}

export function debtForOpening(eng: FlashLoopEngineHost,
  bookDebt: bigint | undefined,
  accrual: Parameters<typeof estimateAccruedMorphoDebt>[0] | null,
  // 预览和初次定规模多留一个时隙给询价与模拟，随后按实际截止块复核。
  blocksAhead = eng.configState.config.blockDeadlineOffset + 1,
): bigint {
  if (eng.mode !== 'live') return sumObserveDebt6(eng);
  const debt = bookDebt ?? 0n;
  if (!accrual) return debt;
  const nowSec = Math.max(Math.floor(eng.now() / 1000), Number(accrual.nowSec));
  const projected = estimateAccruedMorphoDebt({
    ...accrual,
    lastUpdateSec: accrual.lastUpdateSec ?? accrual.nowSec,
    nowSec: nowSec + ETH_SLOT_SECONDS * blocksAhead,
    includeShortAccrual: true,
  });
  return projected > debt ? projected : debt;
}

export function openingDebtReserve(eng: FlashLoopEngineHost): bigint {
  return eng.mode === 'live' ? LIVE_DEBT_ROUNDING_RESERVE_RAW : 0n;
}

function sumObserveDebt6(eng: FlashLoopEngineHost): bigint {
  const targetMarketId = eng.activeMarketMeta('observe').marketIdLower;
  let total = 0n;
  for (const p of eng.store.listActivePositions('observe')) {
    if (eng.resolvePositionMarketIdLower(p) !== targetMarketId) continue;
    const rem = BigInt(p.debtUsdcRaw) - BigInt(p.repaidDebtUsdcRaw);
    if (rem > 0n) total += rem;
  }
  return total;
}

export function sumObserveCol18(eng: FlashLoopEngineHost): bigint {
  const targetMarketId = eng.activeMarketMeta('observe').marketIdLower;
  let total = 0n;
  for (const p of eng.store.listActivePositions('observe')) {
    if (eng.resolvePositionMarketIdLower(p) !== targetMarketId) continue;
    const rem = BigInt(p.collateralApyRaw) - BigInt(p.closedCollateralApyRaw);
    if (rem > 0n) total += rem;
  }
  return total;
}

// ---- Real-Time Multi-Way Quote Preview ----

export async function quotePreview(eng: FlashLoopEngineHost, body: unknown, signal?: AbortSignal): Promise<FlashLoopQuoteSnapshot> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const direction = raw.direction;
  if (direction !== 'open' && direction !== 'close') {
    throw new ContractError(400, 'invalid_direction', 'direction 须为 open 或 close');
  }
  let routerPreference: FlashLoopRouterPreference = eng.configState.config.routerPreference;
  if (raw.routerPreference !== undefined) {
    if (
      raw.routerPreference !== 'auto'
      && raw.routerPreference !== 'paraswap'
      && raw.routerPreference !== 'pendle'
      && raw.routerPreference !== 'curve_ng'
      && raw.routerPreference !== 'adapter'
    ) {
      throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter');
    }
    routerPreference = raw.routerPreference;
  }

  const cfg = eng.configState.config;
  const snap = eng.getMonitorSnapshot();
  const ctx = eng.deriveMarketContext(snap);
  const marketMeta = ctx.marketMeta;
  const loanDec = marketMeta.loanDecimals;
  const oc = eng.onchainStatus;
  const marketOc = oc && eng.wallet && lower(flashLoopMarketId(eng.wallet)) === marketMeta.marketIdLower ? oc : null;
  const ps = marketOc?.positionState ?? null;
  const vs = marketOc?.vaultState ?? null;

  const toLoanRaw = (amount: number): bigint => {
    const u6 = BigInt(Math.max(0, Math.round(amount * 1e6)));
    return loanDec >= 6 ? u6 * (10n ** BigInt(loanDec - 6)) : u6 / (10n ** BigInt(6 - loanDec));
  };

  let inputAmountRaw: bigint;
  let sizing: FlashLoopSizingPlan | null = null;

  if (direction === 'open') {
    const explicitRaw = parseOptionalRawUint(raw.amountRaw, 'amountRaw', false);
    if (explicitRaw !== undefined) {
      inputAmountRaw = explicitRaw;
    } else {
      const equityUsdc = raw.equityUsdc !== undefined ? Number(raw.equityUsdc) : cfg.equityPerTradeUsdc;
      const B = FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc;
      if (!Number.isFinite(equityUsdc) || equityUsdc < B.min || equityUsdc > B.max) {
        throw new ContractError(400, 'invalid_amount', `equityUsdc 须介于 ${B.min} 与 ${B.max} 之间`);
      }
      const equityUsdc6 = toLoanRaw(equityUsdc);
      if (ctx.effectiveAnchorCr !== null && ctx.cappedCr !== null && ctx.oraclePrice24 !== null && ctx.vaultRate18 !== null && ctx.apySpotBuyPrice !== null && ctx.availableUsdc6 !== null) {
        const cfgMaxDebt6 = toLoanRaw(cfg.maxTotalDebtUsdc);
        const vaultMaxDebt6 = vs && vs.maxTotalDebt < cfgMaxDebt6 ? vs.maxTotalDebt : cfgMaxDebt6;
        const vaultMaxLtvBps = vs ? vs.maxLtvBps : marketMeta.lltvBps - 400;
        const previewPolicy = resolveFlashLoopEntryPolicy(
          cfg,
          ctx.discountPct,
          {
            requiresStrcHedge: marketMeta.requiresStrcHedge,
            offHours: ctx.offHours,
            baseMaxDebtRaw: vaultMaxDebt6,
            vaultMaxLtvBps,
            hasOnchainVaultState: Boolean(vs),
          },
        );
        sizing = planFlashLoopSizing({
          equityUsdc6,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          cappedCr: ctx.cappedCr,
          vaultRate18: ctx.vaultRate18,
          morphoOraclePrice24: ctx.oraclePrice24,
          spotApyPriceUsdc: ctx.apySpotBuyPrice,
          targetSafeLtvBps: previewPolicy.effectiveTargetSafeLtvBps,
          vaultMaxLtvBps,
          slippageMarginBps: cfg.maxSlippageBps,
          vaultCurrentDebtUsdc6: eng.debtForOpening(ps?.debt, ctx.openingAccrual),
          debtRoundingReserveRaw: eng.openingDebtReserve(),
          vaultMaxTotalDebtUsdc6: previewPolicy.rungMaxTotalDebtRaw ?? vaultMaxDebt6,
          morphoAvailableUsdc6: ctx.availableUsdc6,
          morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
          vaultCurrentCollateralApy18: eng.mode === 'live' && ps ? ps.collateral : eng.sumObserveCol18(),
          lltvBps: marketMeta.lltvBps,
          loanDecimals: loanDec,
          ...(ctx.totalSupplyRaw !== null && ctx.totalBorrowRaw !== null && ctx.totalSupplyRaw > 0n
            ? { morphoTotalSupplyUsdc6: ctx.totalSupplyRaw, morphoTotalBorrowUsdc6: ctx.totalBorrowRaw }
            : {}),
          ...(vs?.maxDebtIncreasePerTx !== undefined ? { maxDebtIncreasePerTxUsdc6: vs.maxDebtIncreasePerTx } : {}),
          ...(ctx.morphoSingletonLoanBalanceRaw !== null ? { morphoSingletonLoanBalanceRaw: ctx.morphoSingletonLoanBalanceRaw } : {}),
        });
      }
      inputAmountRaw = sizing?.ok ? sizing.totalUsdc6 : equityUsdc6;
    }
  } else {
    // P2-8 (L208)：彻底废除 1e12 猜单位启发式，显式拆分 withdrawApy（人类十进制枚数）与 withdrawApyRaw / amountRaw（18d 原始整数 wei）
    const explicitRaw = parseOptionalRawUint(raw.amountRaw, 'amountRaw', false);
    const explicitWithdrawRaw = parseOptionalRawUint(raw.withdrawApyRaw, 'withdrawApyRaw', false);
    const explicitWithdrawHuman = parseOptionalApyHumanAmount(raw.withdrawApy);
    const providedCount = Number(explicitRaw !== undefined) + Number(explicitWithdrawRaw !== undefined) + Number(explicitWithdrawHuman !== undefined);
    if (providedCount > 1) {
      throw new ContractError(400, 'invalid_amount', 'amountRaw、withdrawApyRaw 与 withdrawApy 为互斥字段，不能同时传入（L208）');
    }
    if (explicitRaw !== undefined) {
      inputAmountRaw = explicitRaw;
    } else if (explicitWithdrawRaw !== undefined) {
      inputAmountRaw = explicitWithdrawRaw;
    } else if (explicitWithdrawHuman !== undefined) {
      inputAmountRaw = explicitWithdrawHuman;
    } else if (ps && ps.collateral > 0n) {
      inputAmountRaw = ps.collateral;
    } else {
      inputAmountRaw = 10_000n * 10n ** 18n;
    }
  }

  const reqSignal = anySignal([signal, eng.ioStopCtrl.signal], 15_000);
  const quoteWalletEpoch = eng.walletEpoch;
  const rpc = eng.createExecutionRpc(eng.wallet, reqSignal);
  const baseFeeWei = oc ? BigInt(oc.baseFeePerGasWei) : (eng.lastBlockHead?.baseFeePerGasWei ?? 0n);
  const priorityFeeWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
  const localPools = marketOc?.inlineLocalPools ?? (ctx.vaultRate18 ? buildLocalCurvePoolBundle(snap, ctx.vaultRate18, marketMeta.marketKey) : null);

  const route = await quoteBestFlashLoopRoute({
    direction,
    marketKey: marketMeta.marketKey,
    amountInRaw: inputAmountRaw,
    vaultAddress: eng.vaultAddress() ?? PREVIEW_DUMMY_VAULT,
    operatorAddress: eng.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR,
    maxSlippageBps: cfg.maxSlippageBps,
    routerPreference,
    allowParaswap: marketOc?.paraswapAllowed ?? true,
    allowPendle: marketOc?.pendleAllowed ?? true,
    allowCurveNg: marketOc?.curveNgAllowed ?? false,
    allowAdapter: marketOc?.adapterAllowed ?? false,
    adapterAddress: eng.wallet?.adapterAddress ?? null,
    localPools: localPools ?? undefined,
    includeDirectBenchmark: true,
    directQuote: eng.directQuote,
    rpcClient: rpc,
    baseFeePerGasWei: baseFeeWei > 0n ? baseFeeWei : undefined,
    priorityFeeWei,
    ethPriceUsd: eng.resolveEthPriceUsd(),
    apyPriceUsd: ctx.apySpotBuyPrice ?? undefined,
    loanTokenPriceUsd: marketMeta.requiresStrcHedge ? 1 : (ctx.apxSpotBuyPrice ?? 1),
    fetchImpl: eng.fetchImpl,
    paraswapBaseUrl: eng.paraswapBaseUrl,
    pendleBaseUrl: eng.pendleBaseUrl,
    timeoutMs: 6_000,
    signal: reqSignal,
    now: eng.now,
  });

  const quoteSnapshot: FlashLoopQuoteSnapshot = {
    ok: route.ok,
    direction,
    inputAmountRaw: inputAmountRaw.toString(),
    selected: route.selected ? serializeCandidate(route.selected) : null,
    candidates: route.candidates.map(serializeCandidate),
    sizing: serializeSizing(sizing),
    reason: route.reason,
    quotedAt: eng.now(),
  };
  if (eng.walletEpoch === quoteWalletEpoch) {
    eng.latestQuote = quoteSnapshot;
  }
  return quoteSnapshot;
}
