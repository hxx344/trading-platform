// Apyx 闪电循环贷 STRC 采样、实时锚定上下文、基本面与开仓安全门禁子模块。
import { anySignal } from '../../any-signal.mjs';
import { ContractError } from '../../contracts.ts';
import { add, cmp, isZero, min as decMin, sub } from '../../decimal.ts';
import { lower } from '../../mev/codec.ts';
import { scaleBigInt } from '../abi.ts';
import { APYX_DECIMALS, APYX_HEDGE_SYMBOL, APYX_REFERENCE } from '../contracts.ts';
import { APYX_MAX_SUPPLY_SPIKE_PCT, APYX_MIN_APY_TO_VAULT_RATIO, anchorStrcRef, computeConservativeAnchor, evaluateStrcFundingGate, hedgeAccountKey } from '../exec-types.ts';
import { computeApyFullNavMetrics, computeProjectedLtvPct, computeSafeRepaySharesFromMinOut, estimateAccruedMorphoDebt, verifyDeLoopPostLtvInvariant, verifyQuotePostLtvAndDiscount } from '../flash-loop-math.ts';
import { quoteBestFlashLoopRoute } from '../flash-loop-router.ts';
import { DEFAULT_FLASH_LOOP_CONFIG, FLASH_LOOP_CONFIG_BOUNDS, FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS, computeBuyPrice1e8, computeRealAnchorLtvCapBps, computeSellPrice1e8, maxBorrowForCollateral, morphoLtvBps, planFlashLoopSizing, resolveFlashLoopEntryPolicy, sanitizeFlashLoopError } from '../flash-loop-types.ts';
import type { FlashLoopMode, FlashLoopRouterPreference, FlashLoopSizingPlan } from '../flash-loop-types.ts';
import { flashLoopExpectedOwner, flashLoopMarketId } from '../flash-loop-wallet.ts';
import type { FlashLoopOnchainStatus } from '../flash-loop-wallet.ts';
import type { ApyxSnapshotView } from '../model.ts';
import { closePreviewContext, closePreviewSnapshot } from './close-preview.ts';
import type { FlashLoopEngineHost } from './context.ts';
import { reduceRiskBlockingTxs } from './exit-keeper.ts';
import { cumulativeUnwindForCollateral, partialSaleRemainder } from './receipt-events.ts';
import { APY_VAULT_RATE_MAX_DRAWDOWN_BPS, CAPPED_CR_MAX_STALE_MS, DEFAULT_MAX_DISCOUNT_PCT, ETH_SLOT_SECONDS, LIVE_DEBT_ROUNDING_RESERVE_RAW, MAX_SANE_VAULT_RATE, OPEN_LOOP_COOLDOWN_SEC, ORACLE_ASYNC_SKEW_MS, PREVIEW_DUMMY_OPERATOR, PREVIEW_DUMMY_VAULT, RPC_SNAP_MAX_STALE_MS, STRC_HISTORY_WINDOW_MS, STRC_MAX_STALE_MS, ZERO_ADDR_LOWER, buildLocalCurvePoolBundle, isSecurityAttentionReason, minFlashLoopLiveTestEquityRaw, openingBasis, parseOptionalApyHumanAmount, parseOptionalRawUint, serializeCandidate, serializeSizing } from './types.ts';
import type { ActiveFlashLoopMarketMeta, FlashLoopHaltKind, FlashLoopLiveTestCloseLtvCheck, FlashLoopLiveTestCloseTopUpCheck, FlashLoopLiveTestCloseUnwindCheck, FlashLoopLiveTestGuardCheck, FlashLoopLiveTestOpenHedgeCheck, FlashLoopLiveTestPreview, FlashLoopQuoteSnapshot, FlashLoopStrcRules } from './types.ts';

export async function sampleStrcPrice(eng: FlashLoopEngineHost,
  snap: ApyxSnapshotView,
  signal: AbortSignal,
  forMode: FlashLoopMode = eng.mode,
  readOnly = false,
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
      if (forMode === 'observe' && snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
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

  const fresh = price !== null && Number.isFinite(price) && price > 0
    && updatedAt !== null && Number.isFinite(updatedAt)
    && updatedAt <= t + 10_000 && t - updatedAt <= STRC_MAX_STALE_MS;
  if (!readOnly && fresh && price !== null) {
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
  onchainOverride?: FlashLoopOnchainStatus | null,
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
  const oc = onchainOverride !== undefined ? onchainOverride : eng.onchainStatus;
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
    // P0 #2 / P2-35：钱包自读 CR 仅在快照新鲜且无报错时参与锚价计算，避免钱包 RPC 陈旧时混用旧 CR 与新行情快照（导致误判换轮/置空 liveEstimatedCr 或触发假 oracleSkewDetected）
    const nowMs = eng.now();
    const walletFresh = Boolean(oc && !oc.error && nowMs - oc.checkedAt <= RPC_SNAP_MAX_STALE_MS);
    const walletCrFresh = walletFresh
      && Boolean(oc!.cappedCr1e8 && BigInt(oc!.cappedCr1e8) > 0n && oc!.cappedCrUpdatedAtMs !== null);
    const walletCrUsed = walletCrFresh;
    cappedCr = walletCrUsed
      ? scaleBigInt(BigInt(oc!.cappedCr1e8!), 8, 6)
      : snap.protocol.cappedCr;
    // P0 #2：区分「行情 RPC 断源/陈旧」与「RPC 新鲜但链上 CR >2h 未更新（真实美股休市）」；行情陈旧时绝不误标 offHours！
    const feedRpcFresh = snap.sources.rpc.ok
      && !snap.stale
      && snap.protocol.cappedCrSampleFresh !== false
      && snap.protocol.cappedCrState !== 'stale_feed'
      && snap.sources.rpc.at !== null
      && nowMs - snap.sources.rpc.at <= Math.max(RPC_SNAP_MAX_STALE_MS, snap.staleAfterMs);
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
    const strcOracleUpdatedAt = (walletCrUsed ? oc!.inlineStrcOracleUpdatedAtMs : null) ?? snap.protocol.strcOracleUpdatedAt;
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
  readOnly = false,
): { ok: true } | { ok: false; code: string; message: string; halt: boolean; haltKind: FlashLoopHaltKind } {
  const cfg = eng.configState.config;

  // 1) apyVaultRate 回撤 > 1 bps -> 安全级熔断（P1 #3：仅从 feed.ts 经连续确认且 <=100 的 apyVaultRatePeak 推进本地峰值，禁止拿单拍原始 vaultRate 污染峰值！）
  let drawdownBps = snap.protocol.apyVaultRateDrawdownBps ?? null;
  const confirmedPeak = snap.protocol.apyVaultRatePeak;
  let effectivePeak = eng.apyVaultRatePeak;
  if (
    typeof confirmedPeak === 'number'
    && Number.isFinite(confirmedPeak)
    && confirmedPeak > 0
    && confirmedPeak <= MAX_SANE_VAULT_RATE
    && (effectivePeak === null || confirmedPeak > effectivePeak)
  ) {
    effectivePeak = confirmedPeak;
    if (!readOnly) {
      eng.apyVaultRatePeak = confirmedPeak;
    }
  }
  if (
    drawdownBps === null
    && effectivePeak !== null
    && effectivePeak > 0
    && ctx.vaultRate !== null
    && Number.isFinite(ctx.vaultRate)
    && ctx.vaultRate > 0
    && ctx.vaultRate < effectivePeak
  ) {
    drawdownBps = ((effectivePeak - ctx.vaultRate) / effectivePeak) * 10_000;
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
      if (!readOnly) {
        eng.apxSupplyBaseline = snap.protocol.apxTotalSupply;
      }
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
    if (!readOnly && eng.lastKnownCappedCr !== ctx.cappedCr) {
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
  options: {
    checkOpportunity: boolean;
    forMevShare?: boolean;
    forMode?: FlashLoopMode;
    routerPreferenceOverride?: FlashLoopRouterPreference;
    binanceAccountConfirmed?: boolean;
    readOnly?: boolean;
    onchainStatusOverride?: FlashLoopOnchainStatus | null;
    onchainErrorOverride?: string | null;
    l205BlockedReasonOverride?: string | null;
  },
): { ok: true } | { ok: false; code: string; message: string; halt?: boolean; haltKind?: FlashLoopHaltKind; silent?: boolean } {
  const effectiveMode: FlashLoopMode = options.forMode ?? eng.mode;
  const cfg = eng.configState.config;
  const effectiveRouterPref: FlashLoopRouterPreference = options.routerPreferenceOverride ?? cfg.routerPreference;
  const oc = options.onchainStatusOverride !== undefined ? options.onchainStatusOverride : eng.onchainStatus;
  const ocErr = options.onchainErrorOverride !== undefined ? options.onchainErrorOverride : eng.onchainError;
  const l205Blocked = options.l205BlockedReasonOverride !== undefined ? options.l205BlockedReasonOverride : eng.l205BlockedReason;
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

  if (effectiveMode === 'live') {
    const marketMismatch = eng.checkLiveMarketConfigMismatch();
    if (marketMismatch) {
      return { ok: false, code: 'market_mismatch', message: marketMismatch };
    }
  }
  if (eng.store.listPendingExecTxs(effectiveMode, eng.vaultAddress(), eng.operatorAddress()).length > 0) {
    return { ok: false, code: 'tx_pending', message: '已有在途循环贷链上交易尚未结清', silent: true };
  }
  const attentionPositions = eng.store.listActivePositions(effectiveMode).filter(p => p.status === 'attention');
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

  const fundamental = eng.checkFundamentalAnomalies(snap, ctx, options.readOnly === true);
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
    if (!strcFresh || (!options.readOnly && eng.strcSamples.length === 0)) {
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
  if (effectiveMode === 'live' && ctx.borrowApy === null) {
    return { ok: false, code: 'morpho_apy_missing', message: '实盘缺少 Morpho 实时借款 APY 数据（fail-closed）' };
  }

  // P2：STRC 资金费率门禁（min(|f_binance|, |f_hyperliquid|) <= 200% 放行，双所皆缺失 fail-closed，绝不影响平仓与紧急减险）
  if (eng.hedgeActiveForCurrentConfig(effectiveMode)) {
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

  if (effectiveMode === 'live') {
    if (!eng.wallet || !oc || ocErr) {
      return { ok: false, code: 'onchain_missing', message: ocErr ?? '未读到循环贷金库链上状态' };
    }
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
    if (effectiveRouterPref === 'paraswap' && oc.paraswapAllowed !== true) {
      return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单' };
    }
    if (effectiveRouterPref === 'pendle' && oc.pendleAllowed !== true) {
      return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 Pendle V4，但金库链上未将其加入白名单' };
    }
    if (effectiveRouterPref === 'curve_ng' && oc.curveNgAllowed !== true) {
      return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 Curve Router NG，但金库链上未将其加入白名单' };
    }
    if (effectiveRouterPref === 'adapter' && oc.adapterAllowed !== true) {
      return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 PoolSwapAdapter，但金库链上未将其加入白名单' };
    }
    const minCappedCr = cfg.minCappedCr ?? DEFAULT_FLASH_LOOP_CONFIG.minCappedCr;
    if (ctx.marketMeta.requiresStrcHedge && (ctx.cappedCr === null || ctx.cappedCr < minCappedCr || ctx.cappedCr > 1.05)) {
      return { ok: false, code: 'cr_invalid', message: `Chainlink Capped CR 当前无效或低于下限 ${minCappedCr}` };
    }
    const eth = scaleBigInt(BigInt(oc.operatorEthWei), 18, 6);
    if (eth < cfg.minEthGas) {
      return { ok: false, code: 'low_eth_gas', message: `Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH` };
    }
    if (eng.hedgeActiveForCurrentConfig(effectiveMode)) {
      const binanceConfirmed = (options.binanceAccountConfirmed === true && Boolean(eng.binanceBinding))
        || (Boolean(eng.confirmedBinanceAccountKey) && Boolean(eng.binanceBinding) && eng.confirmedBinanceAccountKey === hedgeAccountKey(eng.binanceBinding));
      if (!binanceConfirmed) {
        return { ok: false, code: 'binance_unconfirmed', message: '运行中新开启了 Binance 对冲或账户已变更，请先停机并通过账户二次确认重启实盘' };
      }
      if (!strcFresh) {
        return { ok: false, code: 'strc_stale', message: 'Binance STRCUSDT 盘口陈旧，暂停实盘开仓' };
      }
      if (l205Blocked) {
        return { ok: false, code: 'l205_blocked', message: l205Blocked };
      }
      if (!eng.l205Coordinator && eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        return { ok: false, code: 'l205_blocked', message: `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被兄弟模块占用` };
      }
    }
  }

  if (policy.rungMaxTotalDebtRaw !== null) {
    const vaultCurrentDebtRaw = eng.debtForOpening(ps?.debt, ctx.openingAccrual, undefined, effectiveMode);
    if (vaultCurrentDebtRaw + eng.openingDebtReserve(effectiveMode) >= policy.rungMaxTotalDebtRaw) {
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
  forMode: FlashLoopMode = eng.mode,
): bigint {
  if (forMode !== 'live') return sumObserveDebt6(eng);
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

export function openingDebtReserve(eng: FlashLoopEngineHost, forMode: FlashLoopMode = eng.mode): bigint {
  return forMode === 'live' ? LIVE_DEBT_ROUNDING_RESERVE_RAW : 0n;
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

// ---- Mainnet Live Test Open & Close Read-Only Preflight + Quote Preview ----

function parsePreviewRouterPreference(rawValue: unknown, fallback: FlashLoopRouterPreference): FlashLoopRouterPreference {
  if (rawValue === undefined || rawValue === null) return fallback;
  if (
    rawValue === 'auto'
    || rawValue === 'paraswap'
    || rawValue === 'pendle'
    || rawValue === 'curve_ng'
    || rawValue === 'adapter'
  ) {
    return rawValue;
  }
  throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle / curve_ng / adapter');
}

function pushUniqueMsg(list: string[], msg: string | null | undefined): void {
  if (!msg) return;
  const trimmed = msg.trim();
  if (!trimmed || list.includes(trimmed)) return;
  list.push(trimmed);
}

/**
 * 统一主网小额实盘试单只读预检与报价（支持 direction='open' 与 direction='close'）：
 * - 零签名、零状态改写、零落盘、绝不覆盖 eng.latestQuote、绝不触发 halt 或递增 simConsecutiveReverts；
 * - 严格按 forMode='live' 校验链上金库护栏、路由白名单、杠杆/LTV、补足预算、Binance 对冲门槛与 L205 状态。
 */
export async function liveTestPreview(
  eng: FlashLoopEngineHost,
  body: unknown,
  signal?: AbortSignal,
): Promise<FlashLoopLiveTestPreview> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const direction = raw.direction;
  if (direction !== 'open' && direction !== 'close') {
    throw new ContractError(400, 'invalid_direction', 'direction 须为 open 或 close');
  }

  const cfg = eng.configState.config;
  const routerPreference = parsePreviewRouterPreference(
    raw.routerPreference,
    direction === 'open' ? cfg.routerPreference : 'auto',
  );
  const reqSignal = anySignal([signal, eng.ioStopCtrl.signal], 18_000);
  const throwIfAborted = (): void => {
    if (!reqSignal.aborted) return;
    if (!signal?.aborted && !eng.ioStopCtrl.signal.aborted) {
      throw new ContractError(504, 'preview_timeout', '只读预检超时（>18s），请检查主网 RPC 或路由节点状态后重试');
    }
    throw Object.assign(new Error('live_test_preview_aborted'), { name: 'AbortError' });
  };
  const blockers: string[] = [];
  const warnings: string[] = [];

  const ratioContext = direction === 'close' && raw.closeRatioPct != null ? closePreviewContext(eng) : null;
  // P1-1：纯只读采集最新链上快照，严禁改写 eng.onchainStatus / eng.onchainError / eng.lastWalletPollAt / eng.vaultSeenHeight
  let oc: FlashLoopOnchainStatus | null = null;
  let ocErr: string | null = null;
  if (eng.wallet) {
    const snapRes = await eng.readWalletOnchainSnapshotReadOnly(reqSignal);
    throwIfAborted();
    oc = snapRes.status;
    ocErr = snapRes.error;
  }

  const marketMeta = eng.activeMarketMeta('live');
  const loanDec = marketMeta.loanDecimals;
  const toLoanRaw = (amount: number): bigint => {
    const u6 = BigInt(Math.max(0, Math.round(amount * 1e6)));
    return loanDec >= 6 ? u6 * (10n ** BigInt(loanDec - 6)) : u6 / (10n ** BigInt(6 - loanDec));
  };

  const vaultAddr = eng.vaultAddress();
  const opAddr = eng.operatorAddress();
  const marketOc = oc && eng.wallet && lower(flashLoopMarketId(eng.wallet)) === marketMeta.marketIdLower ? oc : null;
  const vs = marketOc?.vaultState ?? null;
  const ps = marketOc?.positionState ?? null;
  const snap = eng.getMonitorSnapshot();

  const baseFields = {
    marketKey: marketMeta.marketKey,
    loanSymbol: marketMeta.loanSymbol,
    loanDecimals: loanDec,
    routerPreference,
    vaultAddress: vaultAddr,
    vaultLoanBalanceRaw: ps ? ps.loanBalance.toString() : null,
    remainingEquityBudgetRaw: vs ? vs.remainingEquityBudget.toString() : null,
    maxEquityPerTxRaw: vs ? vs.maxEquityPerTx.toString() : null,
    vaultCollateralRaw: ps ? ps.collateral.toString() : null,
    vaultDebtRaw: ps ? ps.debt.toString() : null,
    vaultBorrowSharesRaw: ps ? ps.borrowShares.toString() : null,
    allowOperatorDeLoop: vs ? vs.allowOperatorDeLoop : null,
    vaultPaused: vs ? vs.paused : null,
  };

  if (direction === 'open') {
    const B = FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS;
    let equityUsdc = 25;
    if (raw.equityUsdc !== undefined) {
      if (typeof raw.equityUsdc !== 'number' || !Number.isFinite(raw.equityUsdc) || raw.equityUsdc < B.min || raw.equityUsdc > B.max) {
        throw new ContractError(400, 'invalid_amount', `试单自有本金 equityUsdc 须介于 ${B.min} 与 ${B.max} 之间`);
      }
      equityUsdc = raw.equityUsdc;
    }

    if (eng.closed || eng.draining || eng.loopStopCtrl.signal.aborted) {
      pushUniqueMsg(blockers, '服务正在停机，当前不可执行实盘试单');
    }
    if (eng.status === 'halted') {
      pushUniqueMsg(blockers, `循环贷处于熔断停机态（${eng.haltReason ?? '未知原因'}），请先排查原因`);
    }
    if (eng.pendingAutoResume !== null) {
      pushUniqueMsg(blockers, '循环贷正在等待重启自动恢复，请等待恢复完成或先取消自动恢复');
    }
    if (eng.status === 'running' && eng.mode === 'observe') {
      pushUniqueMsg(blockers, '当前正以观察模式自动运行，请先暂停或停止观察会话再执行主网实盘试单');
    }
    if (!eng.wallet || !vaultAddr) {
      pushUniqueMsg(blockers, '请先绑定通用循环贷金库（MorphoLoopVault）');
    } else if (!eng.ensureWalletOnDisk(eng.wallet)) {
      pushUniqueMsg(blockers, '磁盘循环贷热钱包已移除或变更（L207）');
    } else {
      const foreign = eng.findForeignLiveState(vaultAddr);
      if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
        pushUniqueMsg(blockers, `检测到旧金库存在未结清实盘状态（持仓 ${foreign.foreignPosCount} / 在途交易 ${foreign.foreignTxCount} / 未结对冲 ${foreign.foreignHedgeCount}），请先处理旧金库账本`);
      }
    }
    if (!eng.bootRecovered && eng.bootRecoveryError) {
      pushUniqueMsg(blockers, `冷启动恢复尚未完成：${eng.bootRecoveryError}`);
    }

    const useHedge = eng.hedgeActiveForCurrentConfig('live');
    let rules: FlashLoopStrcRules | null = null;
    let book: { bid: string; ask: string; spreadBps: number; receivedAt: number } | null = null;
    let l205Blocked: string | null = null;
    if (useHedge) {
      if (!eng.hedger.configured() || !eng.binanceBinding) {
        pushUniqueMsg(blockers, '已启用 Binance 对冲但未配置 Binance 执行账户');
      } else {
        try {
          rules = await eng.hedger.readRules(reqSignal);
          book = await eng.hedger.readBook(reqSignal, STRC_MAX_STALE_MS);
        } catch (err) {
          throwIfAborted();
          pushUniqueMsg(blockers, `Binance STRCUSDT 预检失败：${sanitizeFlashLoopError(err)}`);
        }
        l205Blocked = await eng.checkL205StatusReadOnly(reqSignal);
        throwIfAborted();
        if (l205Blocked) {
          pushUniqueMsg(blockers, l205Blocked);
        }
      }
    }

    const strc = marketMeta.requiresStrcHedge
      ? await eng.sampleStrcPrice(snap, reqSignal, 'live', true)
      : { price: null, fresh: true, fromBinanceConnector: false };
    throwIfAborted();
    const ctx = eng.deriveMarketContext(snap, strc.price, 'live', strc.fromBinanceConnector, oc);
    const gate = eng.checkOpenSafetyGates(snap, strc.fresh, ctx, eng.now(), {
      checkOpportunity: false,
      forMode: 'live',
      routerPreferenceOverride: routerPreference,
      binanceAccountConfirmed: useHedge && Boolean(eng.binanceBinding),
      readOnly: true,
      onchainStatusOverride: oc,
      onchainErrorOverride: ocErr,
      l205BlockedReasonOverride: l205Blocked,
    });
    if (!gate.ok) {
      pushUniqueMsg(blockers, gate.message);
    }

    const requestedEquityRaw = toLoanRaw(equityUsdc);
    const minEquityRaw = minFlashLoopLiveTestEquityRaw(loanDec);
    const minEquityLabel = `${B.min} ${marketMeta.loanSymbol}`;
    let effectiveEquityRaw = requestedEquityRaw;
    if (ps && ps.loanBalance < effectiveEquityRaw) effectiveEquityRaw = ps.loanBalance;
    if (vs && vs.remainingEquityBudget < effectiveEquityRaw) effectiveEquityRaw = vs.remainingEquityBudget;
    if (vs && vs.maxEquityPerTx < effectiveEquityRaw) effectiveEquityRaw = vs.maxEquityPerTx;

    if (ps && ps.loanBalance < minEquityRaw) {
      pushUniqueMsg(blockers, `金库可用 ${marketMeta.loanSymbol} 余额（${scaleBigInt(ps.loanBalance, loanDec, 2)}）低于试单本金下限 ${minEquityLabel}`);
    }
    if (vs && vs.remainingEquityBudget < minEquityRaw) {
      pushUniqueMsg(blockers, `金库链上剩余本金预算（${scaleBigInt(vs.remainingEquityBudget, loanDec, 2)}）低于试单本金下限 ${minEquityLabel}，请由冷钱包充值`);
    }
    if (vs && vs.maxEquityPerTx < minEquityRaw) {
      pushUniqueMsg(
        blockers,
        vs.maxEquityPerTx === 0n
          ? '金库链上护栏 maxEquityPerTx 为 0，已禁止开新仓，请由冷钱包调整 GuardConfig'
          : `金库链上护栏 maxEquityPerTx（${scaleBigInt(vs.maxEquityPerTx, loanDec, 2)}）低于试单本金下限 ${minEquityLabel}`,
      );
    }
    if (effectiveEquityRaw < requestedEquityRaw && effectiveEquityRaw >= minEquityRaw) {
      pushUniqueMsg(warnings, `金库余额/剩余预算/单笔护栏低于输入金额，已按链上可用上限自动缩量至 ${scaleBigInt(effectiveEquityRaw, loanDec, 2)} ${marketMeta.loanSymbol}`);
    }

    let sizing: FlashLoopSizingPlan | null = null;
    let quote: FlashLoopQuoteSnapshot | null = null;
    let guardCheck: FlashLoopLiveTestGuardCheck | null = null;
    let hedgeCheck: FlashLoopLiveTestOpenHedgeCheck | null = null;
    let finalEquityRaw = effectiveEquityRaw;
    let finalFlashRaw = 0n;
    let totalLoanRaw = finalEquityRaw;

    if (
      effectiveEquityRaw >= minEquityRaw
      && ctx.effectiveAnchorCr !== null
      && ctx.cappedCr !== null
      && ctx.oraclePrice24 !== null
      && ctx.vaultRate18 !== null
      && ctx.apySpotBuyPrice !== null
      && ctx.availableUsdc6 !== null
    ) {
      const cfgMaxDebt6 = toLoanRaw(cfg.maxTotalDebtUsdc);
      const vaultMaxDebt6 = vs && vs.maxTotalDebt < cfgMaxDebt6 ? vs.maxTotalDebt : cfgMaxDebt6;
      const vaultMaxLtvBps = vs ? vs.maxLtvBps : marketMeta.lltvBps - 400;
      const previewPolicy = resolveFlashLoopEntryPolicy(cfg, ctx.discountPct, {
        requiresStrcHedge: marketMeta.requiresStrcHedge,
        offHours: ctx.offHours,
        baseMaxDebtRaw: vaultMaxDebt6,
        vaultMaxLtvBps,
        hasOnchainVaultState: Boolean(vs),
      });
      const existingOpeningDebtRaw = eng.debtForOpening(ps?.debt, ctx.openingAccrual, undefined, 'live');
      const debtReserveRaw = eng.openingDebtReserve('live');
      const rpc = marketOc ? eng.createExecutionRpc(eng.wallet, reqSignal) : null;
      const baseFeeWei = oc ? BigInt(oc.baseFeePerGasWei) : (eng.lastBlockHead?.baseFeePerGasWei ?? 0n);
      const priorityFeeWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
      const localPools = marketOc
        ? (marketOc.inlineLocalPools ?? (ctx.vaultRate18 ? buildLocalCurvePoolBundle(snap, ctx.vaultRate18, marketMeta.marketKey) : null))
        : null;

      // P1-2：与 open-loop.ts:767-771 对齐，若实盘报价产出略逊于现货基准致边际 LTV 越线且自有本金不足补齐，
      // 按实际报价执行价二次缩量并重报价，避免预检假阻断。
      let observedSpotApyPriceUsdc = ctx.apySpotBuyPrice;
      let sameRungSlippageRetried = false;
      let selectedRouteCandidate: NonNullable<Awaited<ReturnType<typeof quoteBestFlashLoopRoute>>['selected']> | null = null;

      for (let attempt = 0; attempt < 2; attempt++) {
        sizing = planFlashLoopSizing({
          equityUsdc6: effectiveEquityRaw,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          cappedCr: ctx.cappedCr,
          vaultRate18: ctx.vaultRate18,
          morphoOraclePrice24: ctx.oraclePrice24,
          spotApyPriceUsdc: observedSpotApyPriceUsdc,
          targetSafeLtvBps: previewPolicy.effectiveTargetSafeLtvBps,
          vaultMaxLtvBps,
          slippageMarginBps: cfg.maxSlippageBps,
          vaultCurrentDebtUsdc6: existingOpeningDebtRaw,
          debtRoundingReserveRaw: debtReserveRaw,
          vaultMaxTotalDebtUsdc6: previewPolicy.rungMaxTotalDebtRaw ?? vaultMaxDebt6,
          morphoAvailableUsdc6: ctx.availableUsdc6,
          morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
          vaultCurrentCollateralApy18: ps ? ps.collateral : 0n,
          lltvBps: marketMeta.lltvBps,
          loanDecimals: loanDec,
          ...(ctx.totalSupplyRaw !== null && ctx.totalBorrowRaw !== null && ctx.totalSupplyRaw > 0n
            ? { morphoTotalSupplyUsdc6: ctx.totalSupplyRaw, morphoTotalBorrowUsdc6: ctx.totalBorrowRaw }
            : {}),
          ...(vs?.maxDebtIncreasePerTx !== undefined ? { maxDebtIncreasePerTxUsdc6: vs.maxDebtIncreasePerTx } : {}),
          ...(ctx.morphoSingletonLoanBalanceRaw !== null ? { morphoSingletonLoanBalanceRaw: ctx.morphoSingletonLoanBalanceRaw } : {}),
        });
        if (!sizing.ok) {
          pushUniqueMsg(blockers, sizing.reason ?? '循环贷缩量规划未通过');
          finalEquityRaw = effectiveEquityRaw;
          finalFlashRaw = 0n;
          totalLoanRaw = finalEquityRaw;
          break;
        }
        finalEquityRaw = sizing.equityUsdc6;
        finalFlashRaw = sizing.flashAmountUsdc6;
        totalLoanRaw = finalEquityRaw + finalFlashRaw;
        if (!marketOc || !rpc || totalLoanRaw <= 0n) break;

        const route = await quoteBestFlashLoopRoute({
          direction: 'open',
          marketKey: marketMeta.marketKey,
          amountInRaw: totalLoanRaw,
          vaultAddress: vaultAddr ?? PREVIEW_DUMMY_VAULT,
          operatorAddress: opAddr ?? PREVIEW_DUMMY_OPERATOR,
          maxSlippageBps: cfg.maxSlippageBps,
          routerPreference,
          allowParaswap: marketOc.paraswapAllowed === true,
          allowPendle: marketOc.pendleAllowed === true,
          allowCurveNg: marketOc.curveNgAllowed === true,
          allowAdapter: marketOc.adapterAllowed === true,
          adapterAddress: eng.wallet?.adapterAddress ?? null,
          localPools: localPools ?? undefined,
          includeDirectBenchmark: true,
          directQuote: eng.directQuote,
          rpcClient: rpc,
          baseFeePerGasWei: baseFeeWei > 0n ? baseFeeWei : undefined,
          priorityFeeWei,
          ethPriceUsd: eng.resolveEthPriceUsd(),
          apyPriceUsd: observedSpotApyPriceUsdc,
          loanTokenPriceUsd: marketMeta.requiresStrcHedge ? 1 : (ctx.apxSpotBuyPrice ?? 1),
          fetchImpl: eng.fetchImpl,
          paraswapBaseUrl: eng.paraswapBaseUrl,
          pendleBaseUrl: eng.pendleBaseUrl,
          timeoutMs: 6_000,
          signal: reqSignal,
          now: eng.now,
        });
        throwIfAborted();
        quote = {
          ok: route.ok,
          direction: 'open',
          inputAmountRaw: totalLoanRaw.toString(),
          selected: route.selected ? serializeCandidate(route.selected) : null,
          candidates: route.candidates.map(serializeCandidate),
          sizing: serializeSizing(sizing),
          reason: route.reason,
          quotedAt: eng.now(),
        };
        if (!route.ok || !route.selected || !route.selected.executable || !route.selected.routerAddress) {
          pushUniqueMsg(blockers, `白名单路由比价全部失败：${route.reason ?? '无可用白名单路由'}`);
          break;
        }
        const selected = route.selected;
        const postCheck = verifyQuotePostLtvAndDiscount({
          marketKey: marketMeta.marketKey,
          existing: { collateral18: ps?.collateral ?? 0n, debtRaw: existingOpeningDebtRaw },
          debtRoundingReserveRaw: debtReserveRaw,
          equityLoanRaw: finalEquityRaw,
          flashAmountLoanRaw: finalFlashRaw,
          expectedColOut18: selected.expectedOutRaw,
          minColOut18: selected.minOutRaw,
          morphoOraclePrice: ctx.oraclePrice24,
          targetOracleLtvCapBps: sizing.targetOracleLtvCapBps,
          vaultMaxLtvBps: vs ? vs.maxLtvBps : marketMeta.lltvBps - 400,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          vaultRate18: ctx.vaultRate18,
          minDiscountPct: 0,
          maxDiscountPct: 94,
        });
        if (!postCheck.ltvOkAtMinOut) {
          const quotedLoanHuman = Number(totalLoanRaw) / (10 ** loanDec);
          const plannedColHuman = Number(sizing.estimatedApyOut18 / 10n ** 10n) / 1e8;
          const plannedExecPriceUsdc = quotedLoanHuman > 0 && plannedColHuman > 0
            ? quotedLoanHuman / plannedColHuman
            : observedSpotApyPriceUsdc;
          const priceBaselineForAttempt = Number.isFinite(plannedExecPriceUsdc)
            ? plannedExecPriceUsdc
            : observedSpotApyPriceUsdc;
          const quotedColHuman = Number(selected.expectedOutRaw / 10n ** 10n) / 1e8;
          const quotedExecPriceUsdc = quotedLoanHuman > 0 && quotedColHuman > 0
            ? quotedLoanHuman / quotedColHuman
            : null;
          const hasWorseQuotedPrice = quotedExecPriceUsdc !== null
            && Number.isFinite(quotedExecPriceUsdc)
            && quotedExecPriceUsdc > priceBaselineForAttempt;

          if (postCheck.recommendedFlashLoanRaw > 0n && postCheck.recommendedFlashLoanRaw < finalFlashRaw) {
            const adjEquity = totalLoanRaw - postCheck.recommendedFlashLoanRaw;
            const canCover = adjEquity <= effectiveEquityRaw
              && (!ps || ps.loanBalance >= adjEquity)
              && (!vs || (adjEquity <= vs.maxEquityPerTx && adjEquity <= vs.remainingEquityBudget));
            if (canCover) {
              finalFlashRaw = postCheck.recommendedFlashLoanRaw;
              finalEquityRaw = adjEquity;
              totalLoanRaw = finalEquityRaw + finalFlashRaw;
            } else if (!sameRungSlippageRetried && hasWorseQuotedPrice) {
              observedSpotApyPriceUsdc = quotedExecPriceUsdc;
              sameRungSlippageRetried = true;
              continue;
            } else {
              pushUniqueMsg(blockers, postCheck.reason ?? '报价后真实产出不满足链上边际 LTV 硬约束且自有本金不足以收敛');
            }
          } else {
            pushUniqueMsg(blockers, postCheck.reason ?? '报价后真实产出不满足链上边际 LTV 硬约束');
          }
        }
        selectedRouteCandidate = selected;
        break;
      }

      if (selectedRouteCandidate) {
        const selected = selectedRouteCandidate;
        const worstBuy1e8 = computeBuyPrice1e8(totalLoanRaw, selected.minOutRaw, loanDec);
        const expectedBuy1e8 = computeBuyPrice1e8(totalLoanRaw, selected.expectedOutRaw, loanDec);
        if (vs) {
          if (vs.maxBuyPrice <= 0n) {
            const msg = '金库链上护栏 maxBuyPrice 为 0（已禁用 Operator 开仓），请先由冷钱包调整 GuardConfig';
            guardCheck = {
              ok: false,
              worstPrice1e8: worstBuy1e8 !== null ? worstBuy1e8.toString() : null,
              expectedPrice1e8: expectedBuy1e8 !== null ? expectedBuy1e8.toString() : null,
              limitPrice1e8: '0',
              limitKind: 'maxBuyPrice',
              code: 'price_exceeds_vault_max_buy',
              message: msg,
            };
            pushUniqueMsg(blockers, msg);
          } else {
            const okGuard = worstBuy1e8 !== null && worstBuy1e8 <= vs.maxBuyPrice;
            const worstStr = worstBuy1e8 !== null ? (Number(worstBuy1e8) / 1e8).toFixed(6) : '-';
            const maxStr = (Number(vs.maxBuyPrice) / 1e8).toFixed(6);
            const msg = okGuard
              ? `最坏买价 ${worstStr} <= 金库 maxBuyPrice ${maxStr}`
              : `开仓最坏买价 ${worstStr} ${marketMeta.loanSymbol}/apyUSD 高于金库链上 maxBuyPrice 护栏 ${maxStr}（常态市价试单须先由冷钱包临时上调 GuardConfig）`;
            guardCheck = {
              ok: okGuard,
              worstPrice1e8: worstBuy1e8 !== null ? worstBuy1e8.toString() : null,
              expectedPrice1e8: expectedBuy1e8 !== null ? expectedBuy1e8.toString() : null,
              limitPrice1e8: vs.maxBuyPrice.toString(),
              limitKind: 'maxBuyPrice',
              code: okGuard ? null : 'price_exceeds_vault_max_buy',
              message: msg,
            };
            if (!okGuard) pushUniqueMsg(blockers, msg);
          }
        } else {
          guardCheck = {
            ok: true,
            worstPrice1e8: worstBuy1e8 !== null ? worstBuy1e8.toString() : null,
            expectedPrice1e8: expectedBuy1e8 !== null ? expectedBuy1e8.toString() : null,
            limitPrice1e8: null,
            limitKind: 'none',
            code: null,
            message: null,
          };
        }

        let expectedQty: string | null = null;
        let expectedNotionalUsd: number | null = null;
        let minRequiredEquityUsdc: number | null = null;
        let hedgeViable = !useHedge;
        let hedgeReason: string | null = null;
        let marginOk: boolean | null = null;
        let marginReason: string | null = null;
        let l205Reason: string | null = useHedge
          ? (l205Blocked
            ?? (!eng.l205Coordinator && eng.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)
              ? `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被兄弟模块占用`
              : null))
          : null;

        if (useHedge) {
          if (eng.hedger.configured() && rules && book && ctx.vaultRate18 !== null && ctx.effectiveAnchorCr !== null) {
            const chk = eng.hedger.checkApyHedgeable({
              apyQty18: selected.minOutRaw,
              vaultRate18: ctx.vaultRate18,
              effectiveAnchorCr: ctx.effectiveAnchorCr,
              hedgeRatio: cfg.hedgeRatio,
              strcRefPrice: book.bid,
              rules,
            });
            expectedQty = chk.qty;
            expectedNotionalUsd = Math.round(chk.notionalUsd * 100) / 100;
            const reqNotionalUsd = Math.max(Number(rules.minQty) * Number(book.bid), Number(rules.minNotional) * 1.25);
            const equityHuman = Number(finalEquityRaw) / (10 ** loanDec);
            if (equityHuman > 0 && chk.notionalUsd > 0 && Number.isFinite(reqNotionalUsd) && reqNotionalUsd > 0) {
              const notionalPerEquity = chk.notionalUsd / equityHuman;
              if (notionalPerEquity > 0) {
                minRequiredEquityUsdc = Math.max(B.min, Math.ceil((reqNotionalUsd * 1.03) / notionalPerEquity));
              }
            }
            hedgeViable = chk.ok;
            hedgeReason = chk.reason;
            if (!chk.ok) {
              const hint = minRequiredEquityUsdc !== null
                ? `${chk.reason ?? '预计对冲量不足'}（当前杠杆与对冲比例下建议试单本金 >= ${minRequiredEquityUsdc} ${marketMeta.loanSymbol}）`
                : (chk.reason ?? '预计对冲量不满足 Binance 最小下单约束');
              hedgeReason = hint;
              pushUniqueMsg(blockers, hint);
            } else {
              try {
                const mc = await eng.hedger.checkOpenMarginPreflight(chk.notionalUsd, reqSignal);
                throwIfAborted();
                marginOk = mc.ok;
                marginReason = mc.reason;
                if (!mc.ok) pushUniqueMsg(blockers, mc.reason ?? 'Binance 账户保证金或强平距离不足');
              } catch (err) {
                throwIfAborted();
                marginOk = false;
                marginReason = sanitizeFlashLoopError(err);
                pushUniqueMsg(blockers, `Binance 保证金预检失败：${marginReason}`);
              }
            }
          } else {
            hedgeReason = !eng.hedger.configured() ? '未配置 Binance 执行账户' : '缺少 STRC 规则或盘口数据';
          }
        }

        // P2-2：无论是否启用对冲，统一校验平台级 L205 开仓配额（与 open-loop.ts:977-986 一致）
        if (eng.l205Coordinator) {
          const loanTokenPriceUsd = marketMeta.requiresStrcHedge ? 1 : (ctx.apxSpotBuyPrice ?? 1);
          const openQuotaUsd = Math.max(
            (Number(totalLoanRaw) / (10 ** loanDec)) * loanTokenPriceUsd,
            expectedNotionalUsd ?? 0,
          );
          const preQuota = eng.l205Coordinator.checkOpenQuota({
            accountKey: useHedge ? hedgeAccountKey(eng.binanceBinding) : null,
            notionalUsd: Number.isFinite(openQuotaUsd) && openQuotaUsd > 0 ? openQuotaUsd : null,
          });
          if (!preQuota.ok) {
            l205Reason = l205Reason ?? preQuota.reason;
            pushUniqueMsg(blockers, preQuota.reason);
          }
        }

        hedgeCheck = {
          enabled: useHedge,
          configured: eng.hedger.configured(),
          accountId: eng.binanceBinding?.accountId ?? null,
          ok: useHedge ? (hedgeViable && marginOk !== false && !l205Reason) : !l205Reason,
          expectedQty,
          expectedNotionalUsd,
          minQty: useHedge ? (rules?.minQty ?? null) : null,
          minNotionalUsd: useHedge && rules ? Number(rules.minNotional) * 1.25 : null,
          minRequiredEquityUsdc,
          marginOk,
          marginReason,
          l205Ok: !l205Reason,
          l205Reason,
          reason: hedgeReason ?? marginReason ?? l205Reason,
        };
      }
    } else if (effectiveEquityRaw >= minEquityRaw) {
      pushUniqueMsg(blockers, '缺少计算单块循环贷规模所需的预言机、汇率或 Morpho 流动性数据');
    }

    if (eng.status !== 'running') {
      pushUniqueMsg(warnings, '当前未处于实盘运行态：测试开仓成交后仍会按 5 秒轮询完成建仓对账与 STRC 对冲，但停止态下健康因子 Keeper 仅发送告警不自动平仓，建议验证后及时通过平仓试单结清。');
    } else if (eng.mode === 'live') {
      pushUniqueMsg(warnings, '当前正处于实盘自动运行态，自动折价开仓与自动退出策略均生效中。');
    }

    return {
      ok: blockers.length === 0,
      direction: 'open',
      ...baseFields,
      equityUsdc,
      effectiveEquityRaw: finalEquityRaw.toString(),
      sizing: serializeSizing(sizing),
      hedgeCheck,
      quote,
      guardCheck,
      blockers,
      warnings,
      quotedAt: eng.now(),
    };
  }

  // ---- Close Live Test Preview ----
  if (raw.forceCloseShortOnly !== undefined && typeof raw.forceCloseShortOnly !== 'boolean') {
    throw new ContractError(400, 'invalid_field', 'forceCloseShortOnly 须为布尔值');
  }
  if (raw.closeAll !== undefined && typeof raw.closeAll !== 'boolean') {
    throw new ContractError(400, 'invalid_field', 'closeAll 须为布尔值');
  }
  const forceCloseShortOnly = raw.forceCloseShortOnly === true;
  const closeAllReq = raw.closeAll === true;
  const posId = typeof raw.positionId === 'string' && raw.positionId.trim() ? raw.positionId.trim() : null;
  if (raw.positionId !== undefined && raw.positionId !== null && !posId) {
    throw new ContractError(400, 'invalid_position', 'positionId 须为非空字符串');
  }
  let closeRatioPct: number | null = null;
  if (raw.closeRatioPct !== undefined && raw.closeRatioPct !== null) {
    if (typeof raw.closeRatioPct !== 'number' || !Number.isFinite(raw.closeRatioPct) || raw.closeRatioPct <= 0 || raw.closeRatioPct > 100) {
      throw new ContractError(400, 'invalid_amount', 'closeRatioPct 须介于 (0, 100] 之间');
    }
    closeRatioPct = raw.closeRatioPct;
  }
  if (raw.withdrawApy !== undefined && raw.withdrawApyRaw !== undefined) {
    throw new ContractError(400, 'invalid_amount', 'withdrawApy 与 withdrawApyRaw 为互斥字段，不能同时传入（L208）');
  }
  const customRepayShares = parseOptionalRawUint(raw.repayShares, 'repayShares', true);
  const customWithdrawApy = raw.withdrawApyRaw !== undefined
    ? parseOptionalRawUint(raw.withdrawApyRaw, 'withdrawApyRaw', false)
    : parseOptionalApyHumanAmount(raw.withdrawApy);
  if ((customRepayShares !== undefined) !== (customWithdrawApy !== undefined)) {
    throw new ContractError(400, 'invalid_amount', '自定义平仓预检须同时传入有效 repayShares 与 withdrawApy / withdrawApyRaw');
  }
  if (closeAllReq && (customRepayShares !== undefined || customWithdrawApy !== undefined)) {
    throw new ContractError(400, 'invalid_amount', 'closeAll 与自定义撤押/还债份额为互斥字段');
  }
  if (closeAllReq && closeRatioPct !== null && closeRatioPct < 100) {
    throw new ContractError(400, 'invalid_amount', 'closeAll 与部分比例平仓 closeRatioPct 为互斥字段');
  }
  if (closeRatioPct !== null && (customRepayShares !== undefined || customWithdrawApy !== undefined)) {
    throw new ContractError(400, 'invalid_amount', 'closeRatioPct 与自定义撤押/还债份额为互斥字段');
  }

  if (!eng.wallet || !vaultAddr) {
    pushUniqueMsg(blockers, '请先绑定通用循环贷金库（MorphoLoopVault）');
  } else if (!eng.ensureWalletOnDisk(eng.wallet)) {
    pushUniqueMsg(blockers, '磁盘循环贷热钱包已移除或变更（L207）');
  }
  if (!eng.bootRecovered && eng.bootRecoveryError) {
    pushUniqueMsg(blockers, `冷启动恢复尚未完成：${eng.bootRecoveryError}`);
  }

  const activeLive = eng.store.listActivePositions('live').filter(p => (
    vaultAddr ? eng.positionBelongsToMarket(p, vaultAddr, marketMeta.marketIdLower) : true
  ));
  const targetPos = posId ? eng.store.getPosition(posId) : null;
  if (posId && !targetPos) {
    pushUniqueMsg(blockers, '指定持仓记录不存在');
  } else if (targetPos && targetPos.status === 'closed') {
    pushUniqueMsg(blockers, '该持仓已平仓结清');
  } else if (targetPos && targetPos.mode !== 'live') {
    pushUniqueMsg(blockers, '指定持仓属于观察模式，请使用对应模式操作');
  } else if (targetPos && !activeLive.some(p => p.id === targetPos.id)) {
    pushUniqueMsg(blockers, '指定持仓不属于当前金库与 Morpho 市场');
  }

  if (forceCloseShortOnly) {
    const candidates = targetPos
      ? [targetPos]
      : activeLive.filter(p => p.status !== 'hedging' && cmp(p.hedgeQty, p.unwoundHedgeQty) > 0
        && p.binanceAccountKey && p.binanceAccountKey === eng.hedger.accountKey());
    if (!targetPos && candidates.length > 1) {
      pushUniqueMsg(blockers, '有多个活跃实盘持仓可平空单，请指定 positionId');
    }
    const chosen = candidates[0] ?? null;
    if (!chosen) {
      pushUniqueMsg(blockers, '当前无活跃实盘循环贷持仓可执行仅平空单');
    }
    let currentNetShort = '0';
    let accountIssue: string | null = null;
    if (chosen) {
      const net = sub(chosen.hedgeQty, chosen.unwoundHedgeQty);
      currentNetShort = cmp(net, '0') > 0 ? net : '0';
      if (chosen.status === 'hedging') {
        pushUniqueMsg(blockers, '该持仓正在执行开空对冲，请待对冲落定或核查后再执行仅平空单');
      }
      const unsettled = eng.store.listUnsettledHedges().filter(h => h.positionId === chosen.id);
      if (unsettled.some(h => h.role === 'hedge')) {
        pushUniqueMsg(blockers, '该持仓仍有未结清的 STRC 开空委托，请先核清原单');
      }
      const pendingDeloops = eng.store.listPendingExecTxs('live').filter(tx => tx.kind === 'deloop');
      if (pendingDeloops.some(tx => eng.deloopTxTargetsPosition(tx, chosen.id))) {
        pushUniqueMsg(blockers, '该持仓存在在途链上平仓交易尚未结清，禁止提前仅平空单防并发双平');
      }
      if (cmp(currentNetShort, '0') > 0 || unsettled.length > 0) {
        if (!eng.hedger.configured()) {
          accountIssue = '未配置 Binance 执行账户，无法平清 STRC 空单';
          pushUniqueMsg(blockers, accountIssue);
        } else {
          accountIssue = eng.hedger.accountIssue(chosen);
          if (accountIssue) pushUniqueMsg(blockers, accountIssue);
        }
      }
      if (BigInt(chosen.borrowSharesRaw) > 0n || BigInt(chosen.collateralApyRaw) > BigInt(chosen.closedCollateralApyRaw)) {
        pushUniqueMsg(warnings, '仅平空单不会归还链上 Morpho 借款；若仍有未结抵押或债务，持仓将转入「待人工核对」等待后续处理。');
      }
    }
    const unwindCheck: FlashLoopLiveTestCloseUnwindCheck = {
      applicable: true,
      forceCloseShortOnly: true,
      binanceConfigured: eng.hedger.configured(),
      accountId: eng.binanceBinding?.accountId ?? null,
      accountIssue,
      currentNetShort,
      estimatedUnwindQty: currentNetShort,
      remainingShortAfterClose: '0',
      partialRemainderBelowMinQty: false,
      warning: null,
    };
    return {
      ok: blockers.length === 0,
      direction: 'close',
      ...baseFields,
      closeAll: false,
      positionId: chosen?.id ?? posId,
      closeRatioPct: null,
      forceCloseShortOnly: true,
      targetPositionIds: chosen ? [chosen.id] : [],
      resolvedWithdrawApyRaw: null,
      resolvedRepayShares: null,
      ltvCheck: null,
      topUpCheck: null,
      unwindCheck,
      quote: null,
      guardCheck: null,
      blockers,
      warnings,
      quotedAt: eng.now(),
    };
  }

  if (eng.wallet && (!marketOc || !vs || !ps || ocErr || oc?.error)) {
    pushUniqueMsg(blockers, ocErr ?? oc?.error ?? '未读到循环贷金库最新链上仓位状态');
  }
  if (vs?.paused) {
    pushUniqueMsg(blockers, '金库链上处于暂停状态，Operator 无法平仓，请改用冷钱包 ownerDeLoop');
  }
  if (vs && !vs.allowOperatorDeLoop) {
    pushUniqueMsg(blockers, '金库链上已关闭 allowOperatorDeLoop，请改用冷钱包 ownerDeLoop');
  }
  if (reduceRiskBlockingTxs(eng, 'live', vaultAddr, opAddr, oc).length > 0) {
    pushUniqueMsg(blockers, '已有在途循环贷链上交易尚未结清');
  }

  const activeWithCol = activeLive.filter(p => BigInt(p.collateralApyRaw) > BigInt(p.closedCollateralApyRaw));
  const effectiveCloseAll = closeAllReq
    || closeRatioPct === 100
    || (!targetPos && closeRatioPct === null && customRepayShares === undefined && customWithdrawApy === undefined);
  const targetPositions = effectiveCloseAll
    ? activeLive
    : (targetPos ? [targetPos] : (activeWithCol.length > 0 ? activeWithCol : activeLive));

  if (targetPositions.some(tp => tp.status === 'hedging') || eng.hedger.activeInFlightCount() > 0) {
    pushUniqueMsg(blockers, '目标持仓正在执行 STRC 开空对冲，请待对冲落定后再执行手动平仓');
  }
  if (eng.store.listUnsettledHedges().some(h => h.mode === 'live' && h.role === 'hedge'
    && (targetPositions.length === 0 || targetPositions.some(tp => tp.id === h.positionId)))) {
    pushUniqueMsg(blockers, '目标持仓仍有未结清的 STRC 开空委托，请先核清原单后再执行手动平仓');
  }

  const snapMkt = snap.morpho.markets.find(m => lower(m.marketId) === marketMeta.marketIdLower) ?? null;
  const lastUpdateSec: bigint | number | null = oc?.inlineMorphoMarket?.lastUpdate !== undefined && oc.inlineMorphoMarket.lastUpdate > 0n
    ? oc.inlineMorphoMarket.lastUpdate
    : (snapMkt?.lastUpdate ? Math.floor(snapMkt.lastUpdate / 1000) : null);
  const nowSec = Math.max(Math.floor(eng.now() / 1000), oc?.blockTimestamp ? Math.floor(oc.blockTimestamp / 1000) : 0);
  const rateStr = oc?.inlineBorrowRatePerSecondWad ?? snapMkt?.borrowRatePerSecondRaw ?? null;
  const rateWad = rateStr && /^\d+$/.test(rateStr) ? BigInt(rateStr) : null;
  const apyPct = oc?.inlineBorrowApyPct ?? (snapMkt?.borrowApy !== null && snapMkt?.borrowApy !== undefined ? snapMkt.borrowApy * 100 : null);
  const effectiveDebt = ps
    ? estimateAccruedMorphoDebt({
      debtRaw: ps.debt,
      lastUpdateSec,
      nowSec,
      borrowRatePerSecondWad: rateWad,
      borrowApyPct: apyPct,
    })
    : 0n;
  const topUpBudgetRaw = vs && ps && ps.loanBalance > 0n && vs.maxEquityTopUpPerTx > 0n
    ? (ps.loanBalance < vs.maxEquityTopUpPerTx ? ps.loanBalance : vs.maxEquityTopUpPerTx)
    : 0n;

  let resolvedWithdrawApy: bigint | null = null;
  let resolvedRepayShares: bigint | null = null;
  let needPostQuoteRepaySolve = false;

  if (customWithdrawApy !== undefined && customRepayShares !== undefined) {
    resolvedWithdrawApy = customWithdrawApy;
    resolvedRepayShares = customRepayShares;
  } else if (closeRatioPct !== null && closeRatioPct < 100) {
    const baseCol = targetPos
      ? (() => {
        const rem = BigInt(targetPos.collateralApyRaw) - BigInt(targetPos.closedCollateralApyRaw);
        const safeRem = rem > 0n ? rem : 0n;
        return ps ? (safeRem > ps.collateral ? ps.collateral : safeRem) : safeRem;
      })()
      : (ps?.collateral ?? 0n);
    if (baseCol <= 0n) {
      pushUniqueMsg(blockers, '当前无可平仓的实盘 apyUSD 抵押品');
    } else {
      resolvedWithdrawApy = (baseCol * BigInt(Math.round(closeRatioPct * 100))) / 10_000n;
      if (resolvedWithdrawApy <= 0n) resolvedWithdrawApy = 1n;
      if (ps && resolvedWithdrawApy >= ps.collateral) {
        resolvedWithdrawApy = ps.collateral;
        resolvedRepayShares = ps.borrowShares;
      } else {
        needPostQuoteRepaySolve = true;
      }
    }
  } else if (effectiveCloseAll && ps && ps.collateral > 0n) {
    resolvedWithdrawApy = ps.collateral;
    resolvedRepayShares = ps.borrowShares;
  } else if (targetPos) {
    const remCol = BigInt(targetPos.collateralApyRaw) - BigInt(targetPos.closedCollateralApyRaw);
    const posShares = BigInt(targetPos.borrowSharesRaw);
    if (ps && activeLive.length <= 1) {
      resolvedWithdrawApy = ps.collateral;
      resolvedRepayShares = ps.borrowShares;
    } else {
      resolvedWithdrawApy = ps ? (remCol > ps.collateral ? ps.collateral : remCol) : remCol;
      resolvedRepayShares = ps ? (posShares > ps.borrowShares ? ps.borrowShares : posShares) : posShares;
    }
  } else if (ps && ps.collateral > 0n) {
    resolvedWithdrawApy = ps.collateral;
    resolvedRepayShares = ps.borrowShares;
  } else {
    pushUniqueMsg(blockers, '当前无可平仓的实盘循环贷抵押仓位');
  }

  if (resolvedWithdrawApy !== null && resolvedWithdrawApy <= 0n) {
    pushUniqueMsg(blockers, '可撤回的 apyUSD 抵押品数量为零');
  }
  if (ps && resolvedWithdrawApy !== null && resolvedWithdrawApy > ps.collateral) {
    pushUniqueMsg(blockers, '撤押数量超过金库当前链上 apyUSD 抵押总量');
  }
  if (ps && resolvedRepayShares !== null && resolvedRepayShares > ps.borrowShares) {
    pushUniqueMsg(blockers, '还债份额超过金库当前链上 borrowShares 总量');
  }
  if (targetPos && customWithdrawApy !== undefined && activeLive.length > 1 && resolvedWithdrawApy !== null) {
    const posRemCol = BigInt(targetPos.collateralApyRaw) > BigInt(targetPos.closedCollateralApyRaw)
      ? BigInt(targetPos.collateralApyRaw) - BigInt(targetPos.closedCollateralApyRaw)
      : 0n;
    if (resolvedWithdrawApy > posRemCol) {
      pushUniqueMsg(blockers, '撤押数量超过指定持仓剩余 apyUSD 抵押量；如需跨仓平仓请取消指定 positionId 或改用全部平仓');
    }
  }

  let quote: FlashLoopQuoteSnapshot | null = null;
  let guardCheck: FlashLoopLiveTestGuardCheck | null = null;
  let ltvCheck: FlashLoopLiveTestCloseLtvCheck | null = null;
  let topUpCheck: FlashLoopLiveTestCloseTopUpCheck | null = null;

  if (resolvedWithdrawApy !== null && resolvedWithdrawApy > 0n && marketOc) {
    const rpc = eng.createExecutionRpc(eng.wallet, reqSignal);
    const baseFeeWei = oc ? BigInt(oc.baseFeePerGasWei) : (eng.lastBlockHead?.baseFeePerGasWei ?? 0n);
    const priorityFeeWei = BigInt(Math.round(cfg.priorityFeeGwei * 1e9));
    const vr18 = oc?.vaultRate18 && BigInt(oc.vaultRate18) > 0n
      ? BigInt(oc.vaultRate18)
      : (snap.protocol.apyVaultRate ? BigInt(Math.round(snap.protocol.apyVaultRate * 1e8)) * 10n ** 10n : 0n);
    const localPools = marketOc.inlineLocalPools ?? (vr18 > 0n ? buildLocalCurvePoolBundle(snap, vr18, marketMeta.marketKey) : null);

    const route = await quoteBestFlashLoopRoute({
      direction: 'close',
      marketKey: marketMeta.marketKey,
      amountInRaw: resolvedWithdrawApy,
      vaultAddress: vaultAddr ?? PREVIEW_DUMMY_VAULT,
      operatorAddress: opAddr ?? PREVIEW_DUMMY_OPERATOR,
      maxSlippageBps: cfg.maxSlippageBps,
      routerPreference,
      allowParaswap: marketOc.paraswapAllowed === true,
      allowPendle: marketOc.pendleAllowed === true,
      allowCurveNg: marketOc.curveNgAllowed === true,
      allowAdapter: marketOc.adapterAllowed === true,
      adapterAddress: eng.wallet?.adapterAddress ?? null,
      localPools: localPools ?? undefined,
      includeDirectBenchmark: true,
      directQuote: eng.directQuote,
      rpcClient: rpc,
      baseFeePerGasWei: baseFeeWei > 0n ? baseFeeWei : undefined,
      priorityFeeWei,
      ethPriceUsd: eng.resolveEthPriceUsd(),
      loanTokenPriceUsd: marketMeta.requiresStrcHedge ? 1 : (snap.curves.apxUsdc.spotMidPrice ?? 1),
      fetchImpl: eng.fetchImpl,
      paraswapBaseUrl: eng.paraswapBaseUrl,
      pendleBaseUrl: eng.pendleBaseUrl,
      timeoutMs: 6_000,
      signal: reqSignal,
      now: eng.now,
    });
    throwIfAborted();
    quote = {
      ok: route.ok,
      direction: 'close',
      inputAmountRaw: resolvedWithdrawApy.toString(),
      selected: route.selected ? serializeCandidate(route.selected) : null,
      candidates: route.candidates.map(serializeCandidate),
      sizing: null,
      reason: route.reason,
      quotedAt: eng.now(),
    };

    if (needPostQuoteRepaySolve && ps) {
      if (ps.borrowShares === 0n || effectiveDebt === 0n) {
        resolvedRepayShares = 0n;
      } else if (route.ok && route.selected) {
        const beforeLtv = morphoLtvBps(effectiveDebt, ps.collateral, ps.oraclePrice);
        const safeNoTopUp = computeSafeRepaySharesFromMinOut({
          minLoanOutRaw: route.selected.minOutRaw,
          topUpBudgetRaw: 0n,
          debtRaw: effectiveDebt,
          borrowSharesRaw: ps.borrowShares,
        });
        const checkSafeCandidate = (shares: bigint): boolean => {
          if (shares > ps.borrowShares) return false;
          const remCol = ps.collateral - resolvedWithdrawApy!;
          if (remCol <= 0n) return shares >= ps.borrowShares;
          const inv = verifyDeLoopPostLtvInvariant({
            beforeCollateralRaw: ps.collateral,
            beforeDebtRaw: effectiveDebt,
            beforeBorrowSharesRaw: ps.borrowShares,
            withdrawCollateralRaw: resolvedWithdrawApy!,
            repaySharesRaw: shares,
          });
          const afterLtv = morphoLtvBps(inv.afterDebtRaw, remCol, ps.oraclePrice);
          if (vs && beforeLtv <= vs.maxLtvBps) return afterLtv <= vs.maxLtvBps;
          return inv.ok;
        };
        if (checkSafeCandidate(safeNoTopUp.repaySharesRaw)) {
          resolvedRepayShares = safeNoTopUp.repaySharesRaw;
        } else if (topUpBudgetRaw > 0n) {
          const safeWithTopUp = computeSafeRepaySharesFromMinOut({
            minLoanOutRaw: route.selected.minOutRaw,
            topUpBudgetRaw,
            debtRaw: effectiveDebt,
            borrowSharesRaw: ps.borrowShares,
          });
          if (safeWithTopUp.repaySharesRaw > safeNoTopUp.repaySharesRaw && checkSafeCandidate(safeWithTopUp.repaySharesRaw)) {
            // P3-1：在补足预算范围内二分求解满足链上 LTV 护栏的最小还债份额，避免无谓吃满 topUpBudgetRaw
            let lo = safeNoTopUp.repaySharesRaw + 1n;
            let hi = safeWithTopUp.repaySharesRaw;
            while (lo < hi) {
              const mid = lo + ((hi - lo) >> 1n);
              if (checkSafeCandidate(mid)) hi = mid;
              else lo = mid + 1n;
            }
            resolvedRepayShares = lo;
          } else {
            resolvedRepayShares = safeWithTopUp.repaySharesRaw;
          }
        } else {
          resolvedRepayShares = safeNoTopUp.repaySharesRaw;
        }
      } else {
        const proportional = ps.collateral > 0n
          ? (ps.borrowShares * resolvedWithdrawApy + ps.collateral - 1n) / ps.collateral
          : 0n;
        resolvedRepayShares = proportional > ps.borrowShares ? ps.borrowShares : proportional;
      }
    }

    if (!route.ok || !route.selected || !route.selected.executable || !route.selected.routerAddress) {
      pushUniqueMsg(blockers, `平仓白名单路由比价全部失败：${route.reason ?? '无可用白名单路由'}`);
    } else {
      const selected = route.selected;
      const worstSell1e8 = computeSellPrice1e8(selected.minOutRaw, resolvedWithdrawApy, loanDec);
      const expectedSell1e8 = computeSellPrice1e8(selected.expectedOutRaw, resolvedWithdrawApy, loanDec);
      const sharesForCheck = resolvedRepayShares ?? 0n;
      const remCol = ps && ps.collateral > resolvedWithdrawApy ? ps.collateral - resolvedWithdrawApy : 0n;
      const isFullClear = Boolean(ps && remCol === 0n && sharesForCheck >= ps.borrowShares);
      const isPartial = Boolean(ps && !isFullClear);

      if (ps && effectiveDebt > 0n && ps.borrowShares > 0n) {
        const repayAssetsEst = (effectiveDebt * sharesForCheck + ps.borrowShares - 1n) / ps.borrowShares;
        const topUpAtExpected = repayAssetsEst > selected.expectedOutRaw ? repayAssetsEst - selected.expectedOutRaw : 0n;
        const topUpAtMin = repayAssetsEst > selected.minOutRaw ? repayAssetsEst - selected.minOutRaw : 0n;
        const topUpOk = repayAssetsEst <= selected.expectedOutRaw + topUpBudgetRaw;
        const topUpMsg = topUpOk
          ? (topUpAtExpected > 0n
            ? `预计需金库补足约 ${scaleBigInt(topUpAtExpected, loanDec, 2)} ${marketMeta.loanSymbol}（上限 ${scaleBigInt(topUpBudgetRaw, loanDec, 2)}）`
            : '卖出所得足以覆盖全部还债，无需额外补足')
          : `预计还债 ${scaleBigInt(repayAssetsEst, loanDec, 2)} ${marketMeta.loanSymbol} 超过卖出预计所得 + 金库可用补足上限（${scaleBigInt(selected.expectedOutRaw + topUpBudgetRaw, loanDec, 2)}）`;
        topUpCheck = {
          ok: topUpOk,
          estimatedRepayAssetsRaw: repayAssetsEst.toString(),
          expectedSwapOutRaw: selected.expectedOutRaw.toString(),
          minSwapOutRaw: selected.minOutRaw.toString(),
          topUpNeededAtExpectedRaw: topUpAtExpected.toString(),
          topUpNeededAtMinRaw: topUpAtMin.toString(),
          topUpBudgetRaw: topUpBudgetRaw.toString(),
          code: topUpOk ? null : 'deloop_topup_insufficient',
          message: topUpMsg,
        };
        if (!topUpOk) {
          pushUniqueMsg(blockers, topUpMsg);
        } else if (topUpAtMin > topUpBudgetRaw) {
          pushUniqueMsg(warnings, `若发生最大滑点，最坏补足需求 ${scaleBigInt(topUpAtMin, loanDec, 2)} 超过补足上限 ${scaleBigInt(topUpBudgetRaw, loanDec, 2)} ${marketMeta.loanSymbol}，建议留意成交滑点。`);
        }

        const beforeLtv = morphoLtvBps(effectiveDebt, ps.collateral, ps.oraclePrice);
        if (isPartial) {
          const inv = verifyDeLoopPostLtvInvariant({
            beforeCollateralRaw: ps.collateral,
            beforeDebtRaw: effectiveDebt,
            beforeBorrowSharesRaw: ps.borrowShares,
            withdrawCollateralRaw: resolvedWithdrawApy,
            repaySharesRaw: sharesForCheck,
          });
          if (remCol === 0n && sharesForCheck < ps.borrowShares) {
            const ltvMsg = '全额撤押必须同时归还全部借债份额（零抵押不可遗留债务），请将还债份额设为全部 borrowShares 或改用全部平仓';
            ltvCheck = {
              ok: false,
              isPartialClose: true,
              beforeLtvBps: beforeLtv,
              afterLtvBps: 10_000,
              vaultMaxLtvBps: vs?.maxLtvBps ?? null,
              strictlyReduced: false,
              code: 'deloop_post_ltv_exceeded',
              message: ltvMsg,
            };
            pushUniqueMsg(blockers, ltvMsg);
          } else {
            const remDebt = inv.afterDebtRaw;
            const afterLtv = morphoLtvBps(remDebt, remCol, ps.oraclePrice);
            let ltvOk = true;
            let ltvCode: string | null = null;
            let ltvMsg: string | null = `平仓后预计 LTV ${(afterLtv / 100).toFixed(2)}%（上限 ${vs ? (vs.maxLtvBps / 100).toFixed(2) : '-'}%）`;
            if (vs && beforeLtv <= vs.maxLtvBps && afterLtv > vs.maxLtvBps) {
              ltvOk = false;
              ltvCode = 'deloop_post_ltv_exceeded';
              ltvMsg = `部分平仓后预计 LTV ${(afterLtv / 100).toFixed(2)}% 超过金库上限 ${(vs.maxLtvBps / 100).toFixed(2)}%（链上将回滚 TotalLtvExceeded），请提高还债份额或改用全部平仓`;
            } else if (vs && beforeLtv > vs.maxLtvBps && !inv.ok) {
              ltvOk = false;
              ltvCode = 'deloop_ltv_not_reduced';
              ltvMsg = inv.reason ?? '当前 LTV 已超金库上限，部分平仓必须严格降低债务与 LTV';
            }
            ltvCheck = {
              ok: ltvOk,
              isPartialClose: true,
              beforeLtvBps: beforeLtv,
              afterLtvBps: afterLtv,
              vaultMaxLtvBps: vs?.maxLtvBps ?? null,
              strictlyReduced: inv.ok,
              code: ltvCode,
              message: ltvMsg,
            };
            if (!ltvOk) pushUniqueMsg(blockers, ltvMsg);
          }
        } else {
          ltvCheck = {
            ok: true,
            isPartialClose: false,
            beforeLtvBps: beforeLtv,
            afterLtvBps: 0,
            vaultMaxLtvBps: vs?.maxLtvBps ?? null,
            strictlyReduced: true,
            code: null,
            message: '全部撤押并清零债务',
          };
        }
      }

      if (vs && vs.minSellPrice > 0n) {
        const emergencyFloorActive = Boolean(
          ps && vs.emergencyLtvBps > 0
          && effectiveDebt > maxBorrowForCollateral(ps.collateral, ps.oraclePrice, vs.emergencyLtvBps)
          && sharesForCheck > 0n
          && verifyDeLoopPostLtvInvariant({
            beforeCollateralRaw: ps.collateral,
            beforeDebtRaw: effectiveDebt,
            beforeBorrowSharesRaw: ps.borrowShares,
            withdrawCollateralRaw: resolvedWithdrawApy,
            repaySharesRaw: sharesForCheck,
          }).ok,
        );
        const limitPrice = emergencyFloorActive && vs.emergencyMinSellPrice > 0n ? vs.emergencyMinSellPrice : vs.minSellPrice;
        const limitKind = emergencyFloorActive && vs.emergencyMinSellPrice > 0n ? 'emergencyMinSellPrice' : 'minSellPrice';
        const okGuard = worstSell1e8 !== null && worstSell1e8 >= limitPrice;
        const worstStr = worstSell1e8 !== null ? (Number(worstSell1e8) / 1e8).toFixed(6) : '-';
        const minStr = (Number(limitPrice) / 1e8).toFixed(6);
        const msg = okGuard
          ? `最坏卖价 ${worstStr} >= 金库 ${limitKind} ${minStr}`
          : `平仓最坏卖价 ${worstStr} ${marketMeta.loanSymbol}/apyUSD 低于金库链上 ${limitKind} 护栏 ${minStr}（Operator 平仓将被链上护栏拦截；若确认按市价平仓试单，请先由冷钱包调整 GuardConfig 或改用冷钱包 ownerDeLoop）`;
        guardCheck = {
          ok: okGuard,
          worstPrice1e8: worstSell1e8 !== null ? worstSell1e8.toString() : null,
          expectedPrice1e8: expectedSell1e8 !== null ? expectedSell1e8.toString() : null,
          limitPrice1e8: limitPrice.toString(),
          limitKind,
          code: okGuard ? null : 'price_below_vault_min_sell',
          message: msg,
        };
        if (!okGuard) pushUniqueMsg(blockers, msg);
      } else {
        guardCheck = {
          ok: true,
          worstPrice1e8: worstSell1e8 !== null ? worstSell1e8.toString() : null,
          expectedPrice1e8: expectedSell1e8 !== null ? expectedSell1e8.toString() : null,
          limitPrice1e8: null,
          limitKind: 'none',
          code: null,
          message: null,
        };
      }
    }
  }

  let currentNetShort = '0';
  let estimatedUnwindQty = '0';
  let accountIssue: string | null = null;
  let partialRemainderBelowMinQty = false;
  let rulesForUnwind = eng.hedger.lastRules();
  const hasAnyHedgeShort = targetPositions.some(tp => cmp(sub(tp.hedgeQty, tp.unwoundHedgeQty), '0') > 0);
  if (hasAnyHedgeShort && !rulesForUnwind && eng.hedger.configured()) {
    try {
      rulesForUnwind = await eng.hedger.readRules(reqSignal);
    } catch {
      throwIfAborted();
      // best effort in preview
    }
  }
  const remCols = targetPositions.map(tp => {
    const r = BigInt(tp.collateralApyRaw) - BigInt(tp.closedCollateralApyRaw);
    return r > 0n ? r : 0n;
  });
  const totalTargetRemCol = remCols.reduce((a, b) => a + b, 0n);
  let remainingWithdrawAlloc = resolvedWithdrawApy ?? 0n;
  for (let i = 0; i < targetPositions.length; i++) {
    const tp = targetPositions[i]!;
    const net = sub(tp.hedgeQty, tp.unwoundHedgeQty);
    const posNetShort = cmp(net, '0') > 0 ? net : '0';
    currentNetShort = add(currentNetShort, posNetShort);
    if (!accountIssue && cmp(posNetShort, '0') > 0) {
      accountIssue = eng.hedger.accountIssue(tp);
    }
    if (cmp(posNetShort, '0') <= 0) continue;
    if (effectiveCloseAll || (ps && resolvedWithdrawApy !== null && resolvedWithdrawApy >= ps.collateral)) {
      estimatedUnwindQty = add(estimatedUnwindQty, posNetShort);
      continue;
    }
    const allocCol = totalTargetRemCol > 0n
      ? (i === targetPositions.length - 1
        ? (remainingWithdrawAlloc > remCols[i]! ? remCols[i]! : remainingWithdrawAlloc)
        : (remainingWithdrawAlloc * remCols[i]!) / totalTargetRemCol)
      : 0n;
    remainingWithdrawAlloc = remainingWithdrawAlloc > allocCol ? remainingWithdrawAlloc - allocCol : 0n;
    const nextClosed = BigInt(tp.closedCollateralApyRaw) + allocCol;
    const targetCum = cumulativeUnwindForCollateral(tp, nextClosed);
    const delta = cmp(targetCum, tp.unwoundHedgeQty) > 0 ? decMin(sub(targetCum, tp.unwoundHedgeQty), posNetShort) : '0';
    estimatedUnwindQty = add(estimatedUnwindQty, delta);
    if (nextClosed < BigInt(tp.collateralApyRaw) && partialSaleRemainder({ ...tp, closedCollateralApyRaw: nextClosed.toString() }, delta, rulesForUnwind)) {
      partialRemainderBelowMinQty = true;
    }
  }
  const remainingShortAfterClose = cmp(currentNetShort, estimatedUnwindQty) > 0
    ? sub(currentNetShort, estimatedUnwindQty)
    : '0';
  let unwindWarning: string | null = null;
  if (accountIssue) {
    unwindWarning = `链上平仓可执行，但 Binance 空单联动存在账户问题（${accountIssue}），平仓后需人工核对 STRC 空单。`;
    pushUniqueMsg(warnings, unwindWarning);
  } else if (partialRemainderBelowMinQty) {
    unwindWarning = '按本次部分撤押比例折算的 STRC 平空量低于 Binance 最小下单量，链上平仓成交后将暂留少量空单零头待后续补平或全部平仓时结清。';
    pushUniqueMsg(warnings, unwindWarning);
  }
  const unwindCheck: FlashLoopLiveTestCloseUnwindCheck = {
    applicable: hasAnyHedgeShort || eng.hedgeActiveForCurrentConfig('live'),
    forceCloseShortOnly: false,
    binanceConfigured: eng.hedger.configured(),
    accountId: eng.binanceBinding?.accountId ?? null,
    accountIssue,
    currentNetShort,
    estimatedUnwindQty,
    remainingShortAfterClose,
    partialRemainderBelowMinQty,
    warning: unwindWarning,
  };

  let closeSnapshot: string | null = null;
  if (ratioContext && closeRatioPct !== null && closeRatioPct < 100 && blockers.length === 0) {
    if (ratioContext === closePreviewContext(eng) && resolvedWithdrawApy !== null && resolvedRepayShares !== null) {
      closeSnapshot = closePreviewSnapshot(ratioContext, marketOc, {
        closeRatioPct, positionId: posId, routerPreference, withdrawApy: resolvedWithdrawApy, repayShares: resolvedRepayShares,
      });
    }
    if (!closeSnapshot) pushUniqueMsg(blockers, '平仓预检期间金库、会话或持仓已变化，请刷新后重新预检');
  }
  return {
    ok: blockers.length === 0,
    direction: 'close',
    ...baseFields,
    ...(closeSnapshot ? { closeSnapshot } : {}),
    closeAll: effectiveCloseAll,
    positionId: targetPos?.id ?? posId,
    closeRatioPct,
    forceCloseShortOnly: false,
    targetPositionIds: targetPositions.map(p => p.id),
    resolvedWithdrawApyRaw: resolvedWithdrawApy !== null ? resolvedWithdrawApy.toString() : null,
    resolvedRepayShares: resolvedRepayShares !== null ? resolvedRepayShares.toString() : null,
    ltvCheck,
    topUpCheck,
    unwindCheck,
    quote,
    guardCheck,
    blockers,
    warnings,
    quotedAt: eng.now(),
  };
}
