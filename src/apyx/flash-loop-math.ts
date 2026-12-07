// Apyx apyUSD 循环贷 0ms 纯 BigInt StableSwap-NG 数学预筛、报价后 LTV 校核、Net EV 全局最优 (E*, F*) 求解器与动态小费模型（R3，L208）。
// 全程零外部运行时依赖；所有链上数量、曲线求根、LTV 不等式与利用率拐点护栏均采用 BigInt 精确整数运算。
import {
  computeRealAnchorLtvCapBps,
  DEFAULT_FLASH_LOOP_MAX_LEVERAGE,
  DEFAULT_MAX_POST_UTILIZATION_BPS,
  getFlashLoopMarket,
  type FlashLoopMarketKey,
} from './flash-loop-types.ts';

export const CURVE_NG_A_PRECISION = 100n;
export const CURVE_NG_FEE_DENOMINATOR = 10_000_000_000n; // 1e10
export const CURVE_NG_PRECISION = 10n ** 18n;
export const MORPHO_ORACLE_PRICE_SCALE = 10n ** 36n;
export const MORPHO_IRM_TARGET_UTILIZATION = 0.90;
export const MORPHO_IRM_CURVE_STEEPNESS = 4.0;
const SECONDS_PER_YEAR = 31_536_000;
const WAD = 10n ** 18n;
const CR_SCALE_1E8 = 100_000_000n;

// ============================================================================
// 1. 纯 BigInt Curve StableSwap-NG（2-coin）精确求解器（0ms 零 RPC）
// ============================================================================

export interface CurveNgPoolState {
  /** Curve 池 A() 放大系数（如 200n / 500n）；若已知 A_precise() 可传 ampPrecise。 */
  amp: bigint;
  /** 可选：Curve 池 A_precise() = A * 100；传入时优先使用。 */
  ampPrecise?: bigint;
  /** 池子基础费率（1e10 标度，如 4_000_000n = 4 bps）。 */
  fee: bigint;
  /** 动态偏锚费率乘数（1e10 标度，如 20_000_000_000n = 2x；<= 1e10 表示关闭动态费）。 */
  offpegFeeMultiplier?: bigint;
  /** 两币原生余额 [balance0, balance1]。 */
  balances: readonly [bigint, bigint];
  /** 两币 stored_rates（1e18 标度，含精度缩放与 ERC-4626 汇率；如 apxUSD/USDC 为 [1e18, 1e30]）。 */
  rates: readonly [bigint, bigint];
}

function resolveAmpPrecise(pool: CurveNgPoolState): bigint {
  if (pool.ampPrecise !== undefined) return pool.ampPrecise;
  return pool.amp * CURVE_NG_A_PRECISION;
}

/**
 * Curve StableSwap-NG 2-coin 不变量 D 的纯 BigInt Newton-Raphson 求根（与 CurveStableSwapNG.vy 逐行对齐）。
 */
export function curveStableSwapGetD(xp: readonly [bigint, bigint], ampPrecise: bigint): bigint {
  const x0 = xp[0];
  const x1 = xp[1];
  if (x0 <= 0n || x1 <= 0n || ampPrecise <= 0n) return 0n;
  const S = x0 + x1;
  if (S === 0n) return 0n;

  // CurveStableSwapNG.vy: N_COINS = 2, Ann = amp * N_COINS
  const Ann = ampPrecise * 2n;
  let D = S;
  for (let iter = 0; iter < 255; iter++) {
    let D_P = D;
    D_P = (D_P * D) / (x0 * 2n);
    D_P = (D_P * D) / (x1 * 2n);
    const Dprev = D;
    const num = ((Ann * S) / CURVE_NG_A_PRECISION + D_P * 2n) * D;
    const den = ((Ann - CURVE_NG_A_PRECISION) * D) / CURVE_NG_A_PRECISION + 3n * D_P;
    if (den <= 0n) return 0n;
    D = num / den;
    if (D > Dprev ? D - Dprev <= 1n : Dprev - D <= 1n) {
      return D;
    }
  }
  return D;
}

/**
 * Curve StableSwap-NG 2-coin get_y(i, j, x, xp, ampPrecise, D) 纯 BigInt Newton-Raphson 求根。
 */
export function curveStableSwapGetY(
  x: bigint,
  ampPrecise: bigint,
  D: bigint,
): bigint {
  if (x <= 0n || D <= 0n || ampPrecise <= 0n) return 0n;
  const Ann = ampPrecise * 2n;
  let c = (D * D) / (x * 2n);
  c = (c * D * CURVE_NG_A_PRECISION) / (Ann * 2n);
  const b = x + (D * CURVE_NG_A_PRECISION) / Ann;

  let y = D;
  for (let iter = 0; iter < 255; iter++) {
    const yPrev = y;
    const den = 2n * y + b - D;
    if (den <= 0n) return 0n;
    y = (y * y + c) / den;
    if (y > yPrev ? y - yPrev <= 1n : yPrev - y <= 1n) {
      return y;
    }
  }
  return y;
}

/**
 * Curve StableSwap-NG 动态偏锚手续费（_dynamic_fee，1e10 标度）。
 */
export function curveNgDynamicFee(
  xpi: bigint,
  xpj: bigint,
  baseFee: bigint,
  offpegFeeMultiplier: bigint = CURVE_NG_FEE_DENOMINATOR,
): bigint {
  if (baseFee <= 0n) return 0n;
  if (offpegFeeMultiplier <= CURVE_NG_FEE_DENOMINATOR) return baseFee;
  const sum = xpi + xpj;
  if (sum <= 0n) return baseFee;
  const xps2 = sum * sum;
  const denom = ((offpegFeeMultiplier - CURVE_NG_FEE_DENOMINATOR) * 4n * xpi * xpj) / xps2 + CURVE_NG_FEE_DENOMINATOR;
  if (denom <= 0n) return baseFee;
  return (offpegFeeMultiplier * baseFee) / denom;
}

/**
 * 纯 BigInt 0ms 计算 Curve StableSwap-NG 2-coin 池 get_dy(i, j, dx)。
 * 严格遵循 Vyper 实现：dy = xp[j] - y - 1，再扣动态费并按 rates[j] 折回目标币原生小数位。
 */
export function curveStableSwapGetDy(
  pool: CurveNgPoolState,
  i: 0 | 1,
  j: 0 | 1,
  dx: bigint,
): bigint {
  if (i === j || dx <= 0n) return 0n;
  const ampPrecise = resolveAmpPrecise(pool);
  if (ampPrecise <= 0n || pool.fee < 0n || pool.fee >= CURVE_NG_FEE_DENOMINATOR) return 0n;
  const r0 = pool.rates[0];
  const r1 = pool.rates[1];
  const b0 = pool.balances[0];
  const b1 = pool.balances[1];
  if (r0 <= 0n || r1 <= 0n || b0 <= 0n || b1 <= 0n) return 0n;

  const xp: [bigint, bigint] = [
    (b0 * r0) / CURVE_NG_PRECISION,
    (b1 * r1) / CURVE_NG_PRECISION,
  ];
  if (xp[0] <= 0n || xp[1] <= 0n) return 0n;

  const D = curveStableSwapGetD(xp, ampPrecise);
  if (D <= 0n) return 0n;

  const dxScaled = (dx * pool.rates[i]) / CURVE_NG_PRECISION;
  if (dxScaled <= 0n) return 0n;
  const x = xp[i] + dxScaled;
  const y = curveStableSwapGetY(x, ampPrecise, D);
  if (y <= 0n || xp[j] <= y + 1n) return 0n;

  const dyScaled = xp[j] - y - 1n;
  const fee = curveNgDynamicFee(
    (xp[i] + x) / 2n,
    (xp[j] + y) / 2n,
    pool.fee,
    pool.offpegFeeMultiplier ?? CURVE_NG_FEE_DENOMINATOR,
  );
  if (fee >= CURVE_NG_FEE_DENOMINATOR) return 0n;
  const dyFee = (fee * dyScaled) / CURVE_NG_FEE_DENOMINATOR;
  const netDyScaled = dyScaled - dyFee;
  if (netDyScaled <= 0n) return 0n;
  return (netDyScaled * CURVE_NG_PRECISION) / pool.rates[j];
}

/**
 * 纯 BigInt ERC-4626 previewDeposit(assets) 估算（支持精确 totalSupply/totalAssets 或 vaultRate18 回落）。
 */
export function previewErc4626DepositLocal(
  assetsIn18: bigint,
  vaultRate18: bigint,
  totalAssets18?: bigint,
  totalSupply18?: bigint,
): bigint {
  if (assetsIn18 <= 0n) return 0n;
  if (totalAssets18 !== undefined && totalSupply18 !== undefined && totalAssets18 > 0n && totalSupply18 > 0n) {
    return (assetsIn18 * (totalSupply18 + 1n)) / (totalAssets18 + 1n);
  }
  if (vaultRate18 <= 0n) return 0n;
  return (assetsIn18 * WAD) / vaultRate18;
}

export type LocalCurveApySubpath = 'curve_2hop' | 'curve_plus_deposit' | 'curve_1hop' | 'erc4626_deposit';

export interface LocalCurveApyPoolBundle {
  /** Curve apxUSD/USDC 池（coins(0)=apxUSD, coins(1)=USDC）；apyusd-usdc 市场必填。 */
  apxUsdcPool?: CurveNgPoolState;
  /** Curve apyUSD/apxUSD 池（coins(0)=apyUSD, coins(1)=apxUSD）。 */
  apyApxPool: CurveNgPoolState;
  /** apyUSD.convertToAssets(1e18)（18d）。 */
  vaultRate18: bigint;
  /** 可选：apyUSD.totalAssets() 与 totalSupply() 用于精确 ERC-4626 舍入。 */
  vaultTotalAssets18?: bigint;
  vaultTotalSupply18?: bigint;
}

export interface LocalApyPathQuote {
  ok: boolean;
  marketKey: FlashLoopMarketKey;
  direction: 'open' | 'close';
  amountInRaw: bigint;
  expectedOutRaw: bigint;
  intermediateApxRaw: bigint;
  subpath: LocalCurveApySubpath | null;
  /** 成交均价（loanToken / apyUSD，1e8 标度）。 */
  execPrice1e8: bigint;
  reason: string | null;
}

/**
 * 0ms 本地纯 BigInt 计算 Apyx 循环贷全路径产出（自动在 Curve 二级市场与 ERC-4626 deposit 间择优）。
 */
export function quoteLocalApyPath(params: {
  marketKey: FlashLoopMarketKey;
  direction: 'open' | 'close';
  amountInRaw: bigint;
  pools: LocalCurveApyPoolBundle;
}): LocalApyPathQuote {
  const { marketKey, direction, amountInRaw, pools } = params;
  const fail = (reason: string): LocalApyPathQuote => ({
    ok: false,
    marketKey,
    direction,
    amountInRaw,
    expectedOutRaw: 0n,
    intermediateApxRaw: 0n,
    subpath: null,
    execPrice1e8: 0n,
    reason,
  });
  if (amountInRaw <= 0n) return fail('输入数量须大于零');
  if (pools.vaultRate18 <= 0n) return fail('vaultRate18 无效');

  if (marketKey === 'apyusd-apxusd') {
    if (direction === 'open') {
      const curveOut = curveStableSwapGetDy(pools.apyApxPool, 1, 0, amountInRaw);
      const depositOut = previewErc4626DepositLocal(
        amountInRaw,
        pools.vaultRate18,
        pools.vaultTotalAssets18,
        pools.vaultTotalSupply18,
      );
      if (curveOut <= 0n && depositOut <= 0n) return fail('apyUSD/apxUSD 本地数学估算产出为零');
      const useCurve = curveOut >= depositOut;
      const out = useCurve ? curveOut : depositOut;
      // 18d loan / 18d col -> price1e8 = amountInRaw * 1e8 / out
      const execPrice1e8 = (amountInRaw * CR_SCALE_1E8) / out;
      return {
        ok: true,
        marketKey,
        direction,
        amountInRaw,
        expectedOutRaw: out,
        intermediateApxRaw: amountInRaw,
        subpath: useCurve ? 'curve_1hop' : 'erc4626_deposit',
        execPrice1e8,
        reason: null,
      };
    }
    const apxOut = curveStableSwapGetDy(pools.apyApxPool, 0, 1, amountInRaw);
    if (apxOut <= 0n) return fail('apyUSD/apxUSD 平仓本地数学估算产出为零');
    const execPrice1e8 = (apxOut * CR_SCALE_1E8) / amountInRaw;
    return {
      ok: true,
      marketKey,
      direction,
      amountInRaw,
      expectedOutRaw: apxOut,
      intermediateApxRaw: apxOut,
      subpath: 'curve_1hop',
      execPrice1e8,
      reason: null,
    };
  }

  // apyusd-usdc 市场
  if (!pools.apxUsdcPool) return fail('缺少 Curve apxUSD/USDC 池状态');
  if (direction === 'open') {
    const apxOut = curveStableSwapGetDy(pools.apxUsdcPool, 1, 0, amountInRaw);
    if (apxOut <= 0n) return fail('Curve apxUSD/USDC 开仓第一跳产出为零');
    const curveOut = curveStableSwapGetDy(pools.apyApxPool, 1, 0, apxOut);
    const depositOut = previewErc4626DepositLocal(
      apxOut,
      pools.vaultRate18,
      pools.vaultTotalAssets18,
      pools.vaultTotalSupply18,
    );
    if (curveOut <= 0n && depositOut <= 0n) return fail('第二跳 Curve 与 ERC-4626 产出均为零');
    const useCurve = curveOut >= depositOut;
    const apyOut = useCurve ? curveOut : depositOut;
    // amountInRaw(6d) / apyOut(18d) in 1e8 = amountInRaw * 1e20 / apyOut
    const execPrice1e8 = (amountInRaw * (10n ** 20n)) / apyOut;
    return {
      ok: true,
      marketKey,
      direction,
      amountInRaw,
      expectedOutRaw: apyOut,
      intermediateApxRaw: apxOut,
      subpath: useCurve ? 'curve_2hop' : 'curve_plus_deposit',
      execPrice1e8,
      reason: null,
    };
  }

  // apyusd-usdc 平仓：apyUSD -> apxUSD -> USDC
  const apxOut = curveStableSwapGetDy(pools.apyApxPool, 0, 1, amountInRaw);
  if (apxOut <= 0n) return fail('Curve apyUSD/apxUSD 平仓第一跳产出为零');
  const usdcOut = curveStableSwapGetDy(pools.apxUsdcPool, 0, 1, apxOut);
  if (usdcOut <= 0n) return fail('Curve apxUSD/USDC 平仓第二跳产出为零');
  const execPrice1e8 = (usdcOut * (10n ** 20n)) / amountInRaw;
  return {
    ok: true,
    marketKey,
    direction,
    amountInRaw,
    expectedOutRaw: usdcOut,
    intermediateApxRaw: apxOut,
    subpath: 'curve_2hop',
    execPrice1e8,
    reason: null,
  };
}

// ============================================================================
// 2. apyUSD 真实全净值开平仓口径 & 周末投影 LTV & Morpho IRM 拐点模型
// ============================================================================

export interface ApyFullNavMetrics {
  ok: boolean;
  marketKey: FlashLoopMarketKey;
  /** 真实执行单价（loanToken / apyUSD，1e8 标度）。 */
  execPrice1e8: bigint;
  /** apyUSD 理论锚净值（USDC 市场 = effectiveAnchorCr * vaultRate；apxUSD 市场 = vaultRate，1e8 标度）。 */
  navPrice1e8: bigint;
  /** 真实执行单价 / 理论锚净值（如 0.915 表示折价 8.5%）。 */
  navRatio: number;
  /** 等价比率百分比（navRatio * 100，可直接对照 targetExitCrRatioPct）。 */
  crRatioPct: number;
  /** 相对理论锚净值的折价率（%，正数表示折价，负数表示溢价）。 */
  discountPct: number;
  /** 纯 BigInt 整数折价 bps（正数折价，负数溢价）。 */
  discountBps: number;
}

function toPositive1e8(value: number): bigint {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0n;
  const scaled = BigInt(Math.round(value * 1e8));
  return scaled > 0n ? scaled : 0n;
}

/**
 * 统一计算 apyUSD 真实全净值开平仓口径：
 * - apyusd-usdc：apyExecPriceUsd / (effectiveAnchorCr * vaultRate)
 * - apyusd-apxusd：apyExecPriceInApx / vaultRate（零 STRC 风险纯汇率折价！）
 */
export function computeApyFullNavMetrics(params: {
  marketKey?: FlashLoopMarketKey;
  /** 直接传入 apyExecPrice（loanToken/apyUSD，如 1.18），或传 loanAmountRaw + apyAmountRaw18 由纯 BigInt 反推。 */
  apyExecPrice?: number;
  execPrice1e8?: bigint;
  loanAmountRaw?: bigint;
  apyAmountRaw18?: bigint;
  effectiveAnchorCr: number;
  vaultRate18: bigint;
}): ApyFullNavMetrics {
  const marketKey = params.marketKey ?? 'apyusd-usdc';
  const spec = getFlashLoopMarket(marketKey);
  const empty: ApyFullNavMetrics = {
    ok: false,
    marketKey,
    execPrice1e8: 0n,
    navPrice1e8: 0n,
    navRatio: 0,
    crRatioPct: 0,
    discountPct: 0,
    discountBps: 0,
  };
  if (params.vaultRate18 <= 0n) return empty;

  let execPrice1e8 = 0n;
  if (params.execPrice1e8 !== undefined && params.execPrice1e8 > 0n) {
    execPrice1e8 = params.execPrice1e8;
  } else if (
    params.loanAmountRaw !== undefined && params.loanAmountRaw > 0n
    && params.apyAmountRaw18 !== undefined && params.apyAmountRaw18 > 0n
  ) {
    // loanDecimals=6 -> * 1e20; loanDecimals=18 -> * 1e8
    const scale = 10n ** BigInt(26 - spec.loanDecimals);
    execPrice1e8 = (params.loanAmountRaw * scale) / params.apyAmountRaw18;
  } else if (params.apyExecPrice !== undefined) {
    execPrice1e8 = toPositive1e8(params.apyExecPrice);
  }
  if (execPrice1e8 <= 0n) return empty;

  const anchorCr1e8 = marketKey === 'apyusd-apxusd'
    ? CR_SCALE_1E8
    : toPositive1e8(params.effectiveAnchorCr);
  if (anchorCr1e8 <= 0n) return empty;

  const navPrice1e8 = (anchorCr1e8 * params.vaultRate18) / WAD;
  if (navPrice1e8 <= 0n) return empty;

  // navRatio1e8 = execPrice1e8 * 1e8 / navPrice1e8
  const navRatio1e8 = (execPrice1e8 * CR_SCALE_1E8) / navPrice1e8;
  const navRatio = Number(navRatio1e8) / 1e8;
  const crRatioPct = navRatio * 100;
  const discountBpsBig = ((navPrice1e8 - execPrice1e8) * 10_000n) / navPrice1e8;
  const discountBps = Number(discountBpsBig);
  const discountPct = (1 - navRatio) * 100;

  return {
    ok: true,
    marketKey,
    execPrice1e8,
    navPrice1e8,
    navRatio,
    crRatioPct,
    discountPct,
    discountBps,
  };
}

/**
 * 周末/休市实时锚投影 LTV（P0-3）：
 *   projectedLtvPct = currentLtvPct * (cappedCr / min(cappedCr, effectiveAnchorCr))
 * 仅在 effectiveAnchorCr < cappedCr 时向上投影 LTV 提前降杠杆；STRC 上涨时不低估存量 LTV。
 */
export function computeProjectedLtvPct(
  currentLtvPct: number,
  cappedCr: number,
  effectiveAnchorCr: number,
): number {
  if (!Number.isFinite(currentLtvPct) || currentLtvPct <= 0) return 0;
  if (!Number.isFinite(cappedCr) || cappedCr <= 0 || !Number.isFinite(effectiveAnchorCr) || effectiveAnchorCr <= 0) {
    return currentLtvPct;
  }
  const conservative = Math.min(cappedCr, effectiveAnchorCr);
  return currentLtvPct * (cappedCr / conservative);
}

/** 纯 BigInt 向上取整投影 LTV（bps），避免 1 bps 舍入漏触发周末减仓。 */
export function computeProjectedLtvBps(
  currentLtvBps: bigint | number,
  cappedCr: number,
  effectiveAnchorCr: number,
): number {
  const cur = typeof currentLtvBps === 'bigint' ? currentLtvBps : BigInt(Math.max(0, Math.floor(currentLtvBps)));
  if (cur <= 0n) return 0;
  const capped1e8 = toPositive1e8(cappedCr);
  const eff1e8 = toPositive1e8(effectiveAnchorCr);
  if (capped1e8 <= 0n || eff1e8 <= 0n) return Number(cur);
  const conservative = eff1e8 < capped1e8 ? eff1e8 : capped1e8;
  if (conservative === capped1e8) return Number(cur);
  // ceil(cur * capped1e8 / conservative)
  return Number((cur * capped1e8 + conservative - 1n) / conservative);
}

/**
 * 将 Morpho AdaptiveCurveIrm.borrowRateView 返回的每秒利率（WAD = 1e18）换算为年化借款 APY（%）。
 */
export function borrowRatePerSecondToApyPct(ratePerSecondWad: bigint): number {
  if (ratePerSecondWad <= 0n) return 0;
  const ratePerSec = Number(ratePerSecondWad) / 1e18;
  const apr = ratePerSec * SECONDS_PER_YEAR;
  if (!Number.isFinite(apr) || apr <= 0) return 0;
  // 防止极端利率下 exp 溢出
  if (apr >= 20) return (Math.exp(20) - 1) * 100;
  return (Math.exp(apr) - 1) * 100;
}

/** 纯 BigInt 向上取整交易后 Morpho 市场利用率（bps）。 */
export function computePostTradeUtilizationBps(
  totalSupplyRaw: bigint,
  totalBorrowRaw: bigint,
  borrowDeltaRaw: bigint,
): number {
  if (totalSupplyRaw <= 0n) return 10_000;
  const postBorrow = totalBorrowRaw + borrowDeltaRaw;
  if (postBorrow <= 0n) return 0;
  if (postBorrow >= totalSupplyRaw) return 10_000;
  return Number((postBorrow * 10_000n + totalSupplyRaw - 1n) / totalSupplyRaw);
}

/** 纯 BigInt 向下取整计算不突破 maxUtilBps（默认 9200 = 92%）的最大可借增量。 */
export function maxBorrowForUtilizationBps(
  totalSupplyRaw: bigint,
  totalBorrowRaw: bigint,
  maxUtilBps = DEFAULT_MAX_POST_UTILIZATION_BPS,
): bigint {
  if (totalSupplyRaw <= 0n || totalBorrowRaw < 0n || !Number.isSafeInteger(maxUtilBps) || maxUtilBps <= 0) {
    return 0n;
  }
  const capBps = BigInt(Math.min(maxUtilBps, 10_000));
  const maxTotalBorrow = (totalSupplyRaw * capBps) / 10_000n;
  return maxTotalBorrow > totalBorrowRaw ? maxTotalBorrow - totalBorrowRaw : 0n;
}

function morphoIrmCurveMultiplier(utilization: number): number {
  const u = Math.max(0, Math.min(1, utilization));
  if (u <= MORPHO_IRM_TARGET_UTILIZATION) {
    const err = (u - MORPHO_IRM_TARGET_UTILIZATION) / MORPHO_IRM_TARGET_UTILIZATION;
    return (1 - 1 / MORPHO_IRM_CURVE_STEEPNESS) * err + 1;
  }
  const err = (u - MORPHO_IRM_TARGET_UTILIZATION) / (1 - MORPHO_IRM_TARGET_UTILIZATION);
  return (MORPHO_IRM_CURVE_STEEPNESS - 1) * err + 1;
}

/**
 * 按 Morpho AdaptiveCurveIRM 90% 拐点 4x 陡峭曲线估算交易后瞬时借款 APY（%）。
 */
export function estimatePostTradeBorrowApyPct(
  currentBorrowApyPct: number,
  totalSupplyRaw: bigint,
  totalBorrowRaw: bigint,
  borrowDeltaRaw: bigint,
): number {
  if (!Number.isFinite(currentBorrowApyPct) || currentBorrowApyPct <= 0) return 0;
  if (totalSupplyRaw <= 0n) return currentBorrowApyPct * MORPHO_IRM_CURVE_STEEPNESS;
  const u0 = Math.max(0, Math.min(1, Number((totalBorrowRaw * 1_000_000n) / totalSupplyRaw) / 1_000_000));
  const postBorrow = totalBorrowRaw + borrowDeltaRaw;
  const uPost = Math.max(0, Math.min(1, Number((postBorrow * 1_000_000n) / totalSupplyRaw) / 1_000_000));
  const c0 = morphoIrmCurveMultiplier(u0);
  const cPost = morphoIrmCurveMultiplier(uPost);
  if (c0 <= 0) return currentBorrowApyPct;
  return currentBorrowApyPct * (cPost / c0);
}

// ============================================================================
// 3. 报价后 LTV 与折价二次校核（S3：防大单 MarginalLtvExceeded 模拟回滚）
// ============================================================================

export interface PostQuoteVerificationInput {
  marketKey?: FlashLoopMarketKey;
  equityLoanRaw: bigint;
  flashAmountLoanRaw: bigint;
  expectedColOut18: bigint;
  minColOut18: bigint;
  morphoOraclePrice: bigint;
  targetOracleLtvCapBps: number;
  vaultMaxLtvBps: number;
  effectiveAnchorCr: number;
  vaultRate18: bigint;
  minDiscountPct: number;
  maxDiscountPct: number;
}

export interface PostQuoteVerificationResult {
  ok: boolean;
  ltvOkAtExpected: boolean;
  ltvOkAtMinOut: boolean;
  discountOk: boolean;
  effectiveLtvBpsAtExpected: number;
  effectiveLtvBpsAtMinOut: number;
  maxFlashAtExpectedLoanRaw: bigint;
  maxFlashAtMinOutLoanRaw: bigint;
  /** 若当前 flash 超出 minOut 对应 LTV 上限，返回收敛后的安全建议闪电贷额。 */
  recommendedFlashLoanRaw: bigint;
  navMetrics: ApyFullNavMetrics;
  reason: string | null;
}

function maxBorrowFromCol(col18: bigint, oraclePrice: bigint, ltvBps: number): bigint {
  if (col18 <= 0n || oraclePrice <= 0n || ltvBps <= 0) return 0n;
  return (col18 * oraclePrice * BigInt(ltvBps)) / (MORPHO_ORACLE_PRICE_SCALE * 10_000n);
}

function ltvBpsOf(debtRaw: bigint, col18: bigint, oraclePrice: bigint): number {
  if (debtRaw <= 0n) return 0;
  const den = col18 * oraclePrice;
  if (den <= 0n) return 10_000;
  // 向上取整（与链上严格不等式一致，不低估 LTV）
  const num = debtRaw * MORPHO_ORACLE_PRICE_SCALE * 10_000n;
  return Number((num + den - 1n) / den);
}

/**
 * 拿到真实路由报价后，按真实 expectedOutRaw 与 minOutRaw 二次校核：
 * 1) 真实成交折价率须落在 [minDiscountPct, maxDiscountPct] 区间内（防滑点吞没盈利与防接飞刀）；
 * 2) 真实产出须严格满足链上边际 LTV 不等式，防大单触发 MarginalLtvExceeded 模拟回滚。
 */
export function verifyQuotePostLtvAndDiscount(input: PostQuoteVerificationInput): PostQuoteVerificationResult {
  const marketKey = input.marketKey ?? 'apyusd-usdc';
  const totalLoanRaw = input.equityLoanRaw + input.flashAmountLoanRaw;
  const ltvCapBps = Math.min(input.targetOracleLtvCapBps, input.vaultMaxLtvBps);

  const navMetrics = computeApyFullNavMetrics({
    marketKey,
    loanAmountRaw: totalLoanRaw,
    apyAmountRaw18: input.expectedColOut18,
    effectiveAnchorCr: input.effectiveAnchorCr,
    vaultRate18: input.vaultRate18,
  });

  const maxFlashAtExpectedLoanRaw = maxBorrowFromCol(input.expectedColOut18, input.morphoOraclePrice, ltvCapBps);
  const maxFlashAtMinOutLoanRaw = maxBorrowFromCol(input.minColOut18, input.morphoOraclePrice, ltvCapBps);
  const effectiveLtvBpsAtExpected = ltvBpsOf(input.flashAmountLoanRaw, input.expectedColOut18, input.morphoOraclePrice);
  const effectiveLtvBpsAtMinOut = ltvBpsOf(input.flashAmountLoanRaw, input.minColOut18, input.morphoOraclePrice);

  const ltvOkAtExpected = input.flashAmountLoanRaw <= maxFlashAtExpectedLoanRaw;
  const ltvOkAtMinOut = input.flashAmountLoanRaw <= maxFlashAtMinOutLoanRaw;
  const recommendedFlashLoanRaw = input.flashAmountLoanRaw <= maxFlashAtMinOutLoanRaw
    ? input.flashAmountLoanRaw
    : maxFlashAtMinOutLoanRaw;

  const discountOk = navMetrics.ok
    && navMetrics.discountPct >= input.minDiscountPct
    && navMetrics.discountPct <= input.maxDiscountPct;

  let reason: string | null = null;
  if (!navMetrics.ok) {
    reason = '真实路由报价净值口径计算无效';
  } else if (navMetrics.discountPct > input.maxDiscountPct) {
    reason = `真实成交折价 ${navMetrics.discountPct.toFixed(2)}% 超过防接飞刀上限 ${input.maxDiscountPct}%`;
  } else if (navMetrics.discountPct < input.minDiscountPct) {
    reason = `大单滑点后真实成交折价 ${navMetrics.discountPct.toFixed(2)}% 低于最低触发线 ${input.minDiscountPct}%`;
  } else if (!ltvOkAtExpected) {
    reason = `报价产出对应边际 LTV ${(effectiveLtvBpsAtExpected / 100).toFixed(2)}% 超出上限 ${(ltvCapBps / 100).toFixed(2)}%（防 MarginalLtvExceeded）`;
  } else if (!ltvOkAtMinOut) {
    reason = `最坏滑点 minOut 对应边际 LTV ${(effectiveLtvBpsAtMinOut / 100).toFixed(2)}% 超出上限 ${(ltvCapBps / 100).toFixed(2)}%，建议缩减闪电贷至 ${recommendedFlashLoanRaw.toString()}`;
  }

  return {
    ok: discountOk && ltvOkAtExpected && ltvOkAtMinOut,
    ltvOkAtExpected,
    ltvOkAtMinOut,
    discountOk,
    effectiveLtvBpsAtExpected,
    effectiveLtvBpsAtMinOut,
    maxFlashAtExpectedLoanRaw,
    maxFlashAtMinOutLoanRaw,
    recommendedFlashLoanRaw,
    navMetrics,
    reason,
  };
}

/**
 * 利润感知动态滑点 minOut 计算：
 * 取 max(expectedOut * (1 - dynamicSlipBps), breakEvenMinOut, guardMinOut)，且严禁超过 expectedOut。
 */
export function computeDynamicMinOutRaw(params: {
  expectedOutRaw: bigint;
  maxSlippageBps: number;
  /** 可选：根据当前交易规模与盈利动态收窄后的滑点（bps，<= maxSlippageBps）。 */
  targetSlippageBps?: number;
  /** 可选：盈亏平衡最低产出（低于此无正 EV）。 */
  breakEvenMinOutRaw?: bigint;
  /** 可选：合约静态护栏（maxBuyPrice / minSellPrice）或边际 LTV 要求的最低产出。 */
  guardMinOutRaw?: bigint;
}): { ok: boolean; minOutRaw: bigint; effectiveSlippageBps: number; reason: string | null } {
  const { expectedOutRaw, maxSlippageBps } = params;
  if (expectedOutRaw <= 0n || !Number.isSafeInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps >= 10_000) {
    return { ok: false, minOutRaw: 0n, effectiveSlippageBps: 0, reason: 'expectedOutRaw 或 maxSlippageBps 无效' };
  }
  const slipBps = params.targetSlippageBps !== undefined
    ? Math.max(0, Math.min(maxSlippageBps, Math.floor(params.targetSlippageBps)))
    : maxSlippageBps;
  let minOut = (expectedOutRaw * BigInt(10_000 - slipBps)) / 10_000n;
  if (params.breakEvenMinOutRaw !== undefined && params.breakEvenMinOutRaw > minOut) {
    minOut = params.breakEvenMinOutRaw;
  }
  if (params.guardMinOutRaw !== undefined && params.guardMinOutRaw > minOut) {
    minOut = params.guardMinOutRaw;
  }
  if (minOut > expectedOutRaw) {
    return {
      ok: false,
      minOutRaw: minOut,
      effectiveSlippageBps: 0,
      reason: '盈亏平衡或链上护栏要求的最低产出高于当前路由预期产出',
    };
  }
  const effBps = Number(((expectedOutRaw - minOut) * 10_000n) / expectedOutRaw);
  return { ok: minOut > 0n, minOutRaw: minOut, effectiveSlippageBps: effBps, reason: minOut > 0n ? null : 'minOutRaw 为零' };
}

// ============================================================================
// 4. Net EV 全局最优 (E*, F*) 仓位与杠杆求解器（S3 + A1，u_post <= 92%）
// ============================================================================

export interface OptimalFlashLoopSizeInput {
  marketKey?: FlashLoopMarketKey;
  pools: LocalCurveApyPoolBundle;
  /** 实时保守锚 min(cappedCr, liveEstimatedCr)（apyusd-apxusd 池为 1）。 */
  effectiveAnchorCr: number;
  /** 链上 Capped CR（apyusd-apxusd 池为 1）。 */
  cappedCr: number;
  /** Morpho oracle.price()（USDC 池 1e24，apxUSD 池 1e36）。 */
  morphoOraclePrice: bigint;
  /** 策略配置的目标安全 LTV（bps）。 */
  targetSafeLtvBps: number;
  /** 金库链上硬上限 LTV（bps）。 */
  vaultMaxLtvBps: number;
  /** 常态单笔推荐投入自有本金（loanToken 最小单位）。 */
  preferredEquityLoanRaw: bigint;
  /** 单笔最大可用自有本金硬顶（min(vaultLoanBalance, maxEquityPerTx, remainingEquityBudget)）。 */
  maxEquityLoanRaw: bigint;
  /** 金库当前负债（loanToken 最小单位）。 */
  vaultCurrentDebtLoanRaw: bigint;
  /** 金库总负债硬上限（loanToken 最小单位）。 */
  vaultMaxTotalDebtLoanRaw: bigint;
  /** 可选：v2 单笔新增债务上限（loanToken 最小单位）。 */
  maxDebtIncreasePerTxLoanRaw?: bigint;
  /** Morpho 市场当前可用流动性 / 总供给 / 总借款（loanToken 最小单位）。 */
  morphoAvailableLoanRaw: bigint;
  morphoTotalSupplyLoanRaw: bigint;
  morphoTotalBorrowLoanRaw: bigint;
  morphoLiquidityBufferPct: number;
  minMorphoAvailableLoanRaw: bigint;
  /** 交易后利用率硬顶（bps，默认 9200 = 92%）。 */
  maxPostUtilizationBps?: number;
  /** 当前 Morpho 借款 APY（%）。 */
  currentBorrowApyPct: number;
  /** 预期持有天数（默认 3 天）。 */
  expectedHoldDays?: number;
  /** 目标退出比率（%，如 96.5，用于计算预期退出价值 V_exit）。 */
  targetExitCrRatioPct: number;
  /** 防接飞刀折价上下限（%）。 */
  minDiscountPct: number;
  maxDiscountPct: number;
  /** 滑点容忍度（bps，用于校核最坏 LTV 与动态成本）。 */
  maxSlippageBps: number;
  /** 最大总杠杆倍数硬顶（默认 5x）。 */
  maxLeverage?: number;
  /** 是否计入 Binance STRC 对冲成本（apyusd-apxusd 池自动为 false）。 */
  hedgeEnabled?: boolean;
  hedgeRatio?: number;
  /** 对冲往返总损耗（bps，含双边手续费+滑点，默认 18 bps）。 */
  hedgeRoundTripCostBps?: number;
  /** STRC 永续年化资金费率（%，负数表示空头付费，默认 0）。 */
  strcFundingAnnualizedPct?: number;
  /** apyUSD 原生年化生息率（%，默认 8%）。 */
  apyNativeYieldPct?: number;
  /** 单笔估算链上 Gas 折算美元（含 priorityFee）。 */
  gasCostUsd: number;
  /** 竞争贿赂占毛利润比例（0–0.5，默认 0.2）。 */
  bribeSharePct?: number;
  /** 单笔贿赂美元硬上限（默认 0）。 */
  maxBribeUsd?: number;
  /** 最低净期望收益门槛（USD，默认 5）。 */
  minNetEvUsd?: number;
  /** loanToken 美元价格（USDC 为 1，apxUSD 约为 spotApxUsd）。 */
  loanTokenPriceUsd?: number;
}

export interface OptimalFlashLoopSizeResult {
  ok: boolean;
  marketKey: FlashLoopMarketKey;
  equityLoanRaw: bigint;
  flashAmountLoanRaw: bigint;
  totalLoanRaw: bigint;
  estimatedColOut18: bigint;
  subpath: LocalCurveApySubpath | null;
  effectiveOracleLtvBps: number;
  targetOracleLtvCapBps: number;
  postUtilizationBps: number;
  postBorrowApyPct: number;
  realDiscountPct: number;
  navRatio: number;
  grossEdgeUsd: number;
  hedgeCostUsd: number;
  borrowInterestUsd: number;
  fundingCostUsd: number;
  yieldOffsetUsd: number;
  gasCostUsd: number;
  bribeUsd: number;
  netEvUsd: number;
  reason: string | null;
}

interface CandidateEval {
  feasible: boolean;
  equityLoanRaw: bigint;
  flashAmountLoanRaw: bigint;
  totalLoanRaw: bigint;
  estimatedColOut18: bigint;
  subpath: LocalCurveApySubpath;
  effectiveOracleLtvBps: number;
  postUtilizationBps: number;
  postBorrowApyPct: number;
  realDiscountPct: number;
  navRatio: number;
  grossEdgeUsd: number;
  hedgeCostUsd: number;
  borrowInterestUsd: number;
  fundingCostUsd: number;
  yieldOffsetUsd: number;
  gasCostUsd: number;
  bribeUsd: number;
  netEvUsd: number;
}

/**
 * 0ms 本地 Net EV 全局最优 (E*, F*) 仓位与杠杆求解器（S3 + A1）：
 * 在 <1ms 内沿 Curve StableSwap-NG 精确冲击曲线执行三分搜索，求解最大化净期望收益的 (E*, F*)，
 * 联合遵守真实锚 LTV、u_post <= 92% 拐点护栏、maxLeverage、maxDiscountPct 与 Morpho/金库硬顶。
 */
export function solveOptimalFlashLoopSize(input: OptimalFlashLoopSizeInput): OptimalFlashLoopSizeResult {
  const marketKey = input.marketKey ?? 'apyusd-usdc';
  const spec = getFlashLoopMarket(marketKey);
  const loanUnit = 10n ** BigInt(spec.loanDecimals);
  const loanTokenPriceUsd = input.loanTokenPriceUsd ?? 1;
  const maxLeverage = input.maxLeverage ?? DEFAULT_FLASH_LOOP_MAX_LEVERAGE;
  const maxPostUtilBps = input.maxPostUtilizationBps ?? DEFAULT_MAX_POST_UTILIZATION_BPS;
  const holdDays = input.expectedHoldDays ?? 3;
  const hedgeEnabled = spec.requiresStrcHedge && (input.hedgeEnabled ?? true);
  const hedgeRatio = hedgeEnabled ? (input.hedgeRatio ?? 0.8) : 0;
  const hedgeRoundTripCostBps = hedgeEnabled ? (input.hedgeRoundTripCostBps ?? 18) : 0;
  const strcFundingAnnualizedPct = hedgeEnabled ? (input.strcFundingAnnualizedPct ?? 0) : 0;
  const apyNativeYieldPct = input.apyNativeYieldPct ?? 8;
  const bribeSharePct = Math.max(0, Math.min(0.5, input.bribeSharePct ?? 0.2));
  const maxBribeUsd = Math.max(0, input.maxBribeUsd ?? 0);
  const minNetEvUsd = input.minNetEvUsd ?? 5;

  const empty = (reason: string, targetLtv = 0): OptimalFlashLoopSizeResult => ({
    ok: false,
    marketKey,
    equityLoanRaw: 0n,
    flashAmountLoanRaw: 0n,
    totalLoanRaw: 0n,
    estimatedColOut18: 0n,
    subpath: null,
    effectiveOracleLtvBps: 0,
    targetOracleLtvCapBps: targetLtv,
    postUtilizationBps: computePostTradeUtilizationBps(input.morphoTotalSupplyLoanRaw, input.morphoTotalBorrowLoanRaw, 0n),
    postBorrowApyPct: input.currentBorrowApyPct,
    realDiscountPct: 0,
    navRatio: 0,
    grossEdgeUsd: 0,
    hedgeCostUsd: 0,
    borrowInterestUsd: 0,
    fundingCostUsd: 0,
    yieldOffsetUsd: 0,
    gasCostUsd: input.gasCostUsd,
    bribeUsd: 0,
    netEvUsd: -input.gasCostUsd,
    reason,
  });

  if (
    input.maxEquityLoanRaw <= 0n
    || input.preferredEquityLoanRaw <= 0n
    || input.morphoOraclePrice <= 0n
    || input.pools.vaultRate18 <= 0n
    || !Number.isFinite(loanTokenPriceUsd) || loanTokenPriceUsd <= 0
    || !Number.isFinite(maxLeverage) || maxLeverage <= 1 || maxLeverage > 10
    || !Number.isFinite(holdDays) || holdDays < 0 || holdDays > 365
    || !Number.isFinite(input.gasCostUsd) || input.gasCostUsd < 0
  ) {
    return empty('最优仓位求解参数无效');
  }

  const targetOracleLtvCapBps = marketKey === 'apyusd-apxusd'
    ? Math.min(Math.floor(input.targetSafeLtvBps), Math.floor(input.vaultMaxLtvBps))
    : computeRealAnchorLtvCapBps(
      input.targetSafeLtvBps,
      input.cappedCr,
      input.effectiveAnchorCr,
      input.vaultMaxLtvBps,
    );
  if (targetOracleLtvCapBps <= 0) {
    return empty('安全 LTV 上限为零', 0);
  }

  if (input.morphoAvailableLoanRaw < input.minMorphoAvailableLoanRaw) {
    return empty('Morpho 市场可用流动性低于最低准入门槛', targetOracleLtvCapBps);
  }
  if (input.vaultCurrentDebtLoanRaw >= input.vaultMaxTotalDebtLoanRaw) {
    return empty('金库当前负债已达总债务上限', targetOracleLtvCapBps);
  }

  // 计算单笔允许的最大闪电贷额 F_hardCap（联合缓冲、总债、单笔债顶与 92% 利用率拐点护栏）
  const remainingDebt = input.vaultMaxTotalDebtLoanRaw - input.vaultCurrentDebtLoanRaw;
  const bufferBps = BigInt(Math.round(input.morphoLiquidityBufferPct * 100));
  const morphoSafeCap = (input.morphoAvailableLoanRaw * bufferBps) / 10_000n;
  const utilCap = maxBorrowForUtilizationBps(input.morphoTotalSupplyLoanRaw, input.morphoTotalBorrowLoanRaw, maxPostUtilBps);
  if (utilCap <= 0n) {
    return empty(`Morpho 市场利用率已达 ${(maxPostUtilBps / 100).toFixed(1)}% 拐点护栏`, targetOracleLtvCapBps);
  }

  let flashHardCap = remainingDebt < morphoSafeCap ? remainingDebt : morphoSafeCap;
  if (utilCap < flashHardCap) flashHardCap = utilCap;
  if (input.maxDebtIncreasePerTxLoanRaw !== undefined && input.maxDebtIncreasePerTxLoanRaw < flashHardCap) {
    flashHardCap = input.maxDebtIncreasePerTxLoanRaw;
  }
  const maxBorrowByLeverage = (input.maxEquityLoanRaw * BigInt(Math.floor((maxLeverage - 1) * 10_000))) / 10_000n;
  if (maxBorrowByLeverage < flashHardCap) flashHardCap = maxBorrowByLeverage;
  if (flashHardCap <= 0n) {
    return empty('受利用率/总债/杠杆硬顶约束，当前可用闪电贷额度为零', targetOracleLtvCapBps);
  }

  // 0ms 探针预筛（1000 loanToken 单位，或更小值）
  const probeSize = loanUnit * 1_000n < input.maxEquityLoanRaw ? loanUnit * 1_000n : input.maxEquityLoanRaw;
  const probeQuote = quoteLocalApyPath({
    marketKey,
    direction: 'open',
    amountInRaw: probeSize,
    pools: input.pools,
  });
  if (!probeQuote.ok || probeQuote.expectedOutRaw <= 0n) {
    return empty(probeQuote.reason ?? '本地 0ms 数学预筛产出为零', targetOracleLtvCapBps);
  }
  const probeNav = computeApyFullNavMetrics({
    marketKey,
    execPrice1e8: probeQuote.execPrice1e8,
    effectiveAnchorCr: input.effectiveAnchorCr,
    vaultRate18: input.pools.vaultRate18,
  });
  if (!probeNav.ok) return empty('本地 0ms 数学预筛净值计算失败', targetOracleLtvCapBps);
  if (probeNav.discountPct > input.maxDiscountPct) {
    return empty(`0ms 数学预筛折价 ${probeNav.discountPct.toFixed(2)}% 超过防接飞刀上限 ${input.maxDiscountPct}%`, targetOracleLtvCapBps);
  }
  if (probeNav.discountPct < input.minDiscountPct) {
    return empty(`0ms 数学预筛折价 ${probeNav.discountPct.toFixed(2)}% 低于最低触发线 ${input.minDiscountPct}%`, targetOracleLtvCapBps);
  }

  const maxLeverageBps = BigInt(Math.floor(maxLeverage * 10_000));
  const slipFactorBps = BigInt(Math.max(1, 10_000 - Math.max(0, Math.min(9_999, Math.floor(input.maxSlippageBps)))));
  const loanUnitNum = Number(loanUnit);
  const exitRatio = input.targetExitCrRatioPct / 100;
  const vaultRateFloat = Number(input.pools.vaultRate18) / 1e18;
  const anchorForExit = marketKey === 'apyusd-apxusd' ? 1 : input.effectiveAnchorCr;
  // 每 1 apyUSD 预期退出价值（以 USD 计）
  const exitValuePerApyUsd = anchorForExit * vaultRateFloat * exitRatio * loanTokenPriceUsd;

  const evaluateTotal = (totalLoanRaw: bigint): CandidateEval | null => {
    if (totalLoanRaw <= 0n) return null;
    const localQuote = quoteLocalApyPath({
      marketKey,
      direction: 'open',
      amountInRaw: totalLoanRaw,
      pools: input.pools,
    });
    if (!localQuote.ok || localQuote.expectedOutRaw <= 0n || !localQuote.subpath) return null;

    const nav = computeApyFullNavMetrics({
      marketKey,
      execPrice1e8: localQuote.execPrice1e8,
      effectiveAnchorCr: input.effectiveAnchorCr,
      vaultRate18: input.pools.vaultRate18,
    });
    if (!nav.ok || nav.discountPct < input.minDiscountPct || nav.discountPct > input.maxDiscountPct) {
      return null;
    }

    // 校验最坏滑点 minOut 下的链上边际 LTV 硬上限
    const minColOut18 = (localQuote.expectedOutRaw * slipFactorBps) / 10_000n;
    const maxFlashAtMinOut = maxBorrowFromCol(minColOut18, input.morphoOraclePrice, targetOracleLtvCapBps);
    const maxFlashAllowed = maxFlashAtMinOut < flashHardCap ? maxFlashAtMinOut : flashHardCap;
    if (maxFlashAllowed <= 0n) return null;

    // 满足 (E + F) <= E * maxLeverage => E >= ceil(X * 10000 / maxLeverageBps)
    const minEquityByLev = (totalLoanRaw * 10_000n + maxLeverageBps - 1n) / maxLeverageBps;
    const minEquityByFlash = totalLoanRaw > maxFlashAllowed ? totalLoanRaw - maxFlashAllowed : 0n;
    const minEquityRequired = minEquityByLev > minEquityByFlash ? minEquityByLev : minEquityByFlash;
    if (minEquityRequired > input.maxEquityLoanRaw || minEquityRequired <= 0n) {
      return null;
    }

    // 在 [minEquityRequired, min(maxEquityLoanRaw, totalLoanRaw - 1)] 内选取本金：
    // 优先保持不低于 preferredEquityLoanRaw（但不超过 totalLoanRaw 的安全比例），大砸盘时自动放大至 E* <= maxEquityLoanRaw
    let equityLoanRaw = minEquityRequired;
    const prefCap = input.preferredEquityLoanRaw < input.maxEquityLoanRaw ? input.preferredEquityLoanRaw : input.maxEquityLoanRaw;
    if (equityLoanRaw < prefCap && totalLoanRaw > prefCap) {
      equityLoanRaw = prefCap;
    }
    const flashAmountLoanRaw = totalLoanRaw - equityLoanRaw;
    if (flashAmountLoanRaw <= 0n || flashAmountLoanRaw > maxFlashAllowed) {
      return null;
    }

    const postUtilizationBps = computePostTradeUtilizationBps(
      input.morphoTotalSupplyLoanRaw,
      input.morphoTotalBorrowLoanRaw,
      flashAmountLoanRaw,
    );
    if (postUtilizationBps > maxPostUtilBps) return null;

    const postBorrowApyPct = estimatePostTradeBorrowApyPct(
      input.currentBorrowApyPct,
      input.morphoTotalSupplyLoanRaw,
      input.morphoTotalBorrowLoanRaw,
      flashAmountLoanRaw,
    );

    const totalUsd = (Number(totalLoanRaw) / loanUnitNum) * loanTokenPriceUsd;
    const flashUsd = (Number(flashAmountLoanRaw) / loanUnitNum) * loanTokenPriceUsd;
    const apyUnits = Number(localQuote.expectedOutRaw / 10n ** 10n) / 1e8;
    const expectedExitUsd = apyUnits * exitValuePerApyUsd;
    const grossEdgeUsd = expectedExitUsd - totalUsd;

    // 对冲双边成本 + 负资金费成本
    const hedgeNotionalUsd = hedgeEnabled ? apyUnits * vaultRateFloat * input.effectiveAnchorCr * hedgeRatio : 0;
    const hedgeCostUsd = hedgeNotionalUsd * (hedgeRoundTripCostBps / 10_000);
    // 仅当资金费率为负（空头支付多头）时计为净成本，正资费不夸大预期
    const negFundingAnnual = Math.max(0, -strcFundingAnnualizedPct) / 100;
    const fundingCostUsd = hedgeNotionalUsd * negFundingAnnual * (holdDays / 365);

    // 交易后 Morpho 借款利息（含 90% 拐点 4x 陡峭惩罚）与 apyUSD 原生生息抵扣
    const borrowInterestUsd = flashUsd * (postBorrowApyPct / 100) * (holdDays / 365);
    const yieldOffsetUsd = (apyUnits * vaultRateFloat * anchorForExit * loanTokenPriceUsd) * (apyNativeYieldPct / 100) * (holdDays / 365);

    const preBribeEv = grossEdgeUsd - hedgeCostUsd - borrowInterestUsd - fundingCostUsd + yieldOffsetUsd - input.gasCostUsd;
    const bribeUsd = preBribeEv > 0 && maxBribeUsd > 0
      ? Math.min(maxBribeUsd, preBribeEv * bribeSharePct)
      : 0;
    const netEvUsd = preBribeEv - bribeUsd;

    return {
      feasible: true,
      equityLoanRaw,
      flashAmountLoanRaw,
      totalLoanRaw,
      estimatedColOut18: localQuote.expectedOutRaw,
      subpath: localQuote.subpath,
      effectiveOracleLtvBps: ltvBpsOf(flashAmountLoanRaw, localQuote.expectedOutRaw, input.morphoOraclePrice),
      postUtilizationBps,
      postBorrowApyPct,
      realDiscountPct: nav.discountPct,
      navRatio: nav.navRatio,
      grossEdgeUsd,
      hedgeCostUsd,
      borrowInterestUsd,
      fundingCostUsd,
      yieldOffsetUsd,
      gasCostUsd: input.gasCostUsd,
      bribeUsd,
      netEvUsd,
    };
  };

  const minTotal = input.preferredEquityLoanRaw < input.maxEquityLoanRaw
    ? input.preferredEquityLoanRaw + (input.preferredEquityLoanRaw / 4n > 0n ? input.preferredEquityLoanRaw / 4n : 1n)
    : input.maxEquityLoanRaw + (input.maxEquityLoanRaw / 4n > 0n ? input.maxEquityLoanRaw / 4n : 1n);
  const maxTotal = input.maxEquityLoanRaw + flashHardCap;
  const searchLow = minTotal < maxTotal ? minTotal : (maxTotal / 2n > 0n ? maxTotal / 2n : 1n);

  // 先粗扫 16 个对数/均匀分位点锁定可行最高 EV 区间（避免高滑点右侧不可行区导致三分误判），再做 36 轮精细三分搜索
  let best: CandidateEval | null = null;
  let bestX = searchLow;
  const consider = (x: bigint): CandidateEval | null => {
    const ev = evaluateTotal(x);
    if (ev && (!best || ev.netEvUsd > best.netEvUsd)) {
      best = ev;
      bestX = x;
    }
    return ev;
  };

  const gridCount = 24n;
  const span = maxTotal > searchLow ? maxTotal - searchLow : 0n;
  for (let k = 0n; k <= gridCount; k++) {
    const x = searchLow + (span * k) / gridCount;
    consider(x);
  }
  // 补充最小粒度点（小额低本金场景）
  if (input.preferredEquityLoanRaw > 0n) {
    consider((input.preferredEquityLoanRaw * 3n) / 2n);
    consider(input.preferredEquityLoanRaw * 2n);
    consider(input.preferredEquityLoanRaw * 3n);
  }

  if (!best) {
    return empty('在全部可行仓位区间内均无法同时满足折价、LTV 与 92% 利用率护栏', targetOracleLtvCapBps);
  }

  // 在最佳网格邻域内执行三分搜索（纯单峰凹函数收敛，总耗时 <0.5ms）
  const stepWidth = span > 0n ? span / gridCount : 0n;
  let lo = bestX > stepWidth ? bestX - stepWidth : searchLow;
  if (lo < searchLow) lo = searchLow;
  let hi = bestX + stepWidth < maxTotal ? bestX + stepWidth : maxTotal;

  for (let iter = 0; iter < 36 && hi - lo > loanUnit / 10n && hi - lo > 3n; iter++) {
    const m1 = lo + (hi - lo) / 3n;
    const m2 = hi - (hi - lo) / 3n;
    const e1 = consider(m1);
    const e2 = consider(m2);
    const v1 = e1 ? e1.netEvUsd : Number.NEGATIVE_INFINITY;
    const v2 = e2 ? e2.netEvUsd : Number.NEGATIVE_INFINITY;
    if (v1 < v2) {
      lo = m1;
    } else {
      hi = m2;
    }
  }

  const winner: CandidateEval = best;
  if (winner.netEvUsd < minNetEvUsd) {
    return {
      ok: false,
      marketKey,
      equityLoanRaw: winner.equityLoanRaw,
      flashAmountLoanRaw: winner.flashAmountLoanRaw,
      totalLoanRaw: winner.totalLoanRaw,
      estimatedColOut18: winner.estimatedColOut18,
      subpath: winner.subpath,
      effectiveOracleLtvBps: winner.effectiveOracleLtvBps,
      targetOracleLtvCapBps,
      postUtilizationBps: winner.postUtilizationBps,
      postBorrowApyPct: winner.postBorrowApyPct,
      realDiscountPct: winner.realDiscountPct,
      navRatio: winner.navRatio,
      grossEdgeUsd: winner.grossEdgeUsd,
      hedgeCostUsd: winner.hedgeCostUsd,
      borrowInterestUsd: winner.borrowInterestUsd,
      fundingCostUsd: winner.fundingCostUsd,
      yieldOffsetUsd: winner.yieldOffsetUsd,
      gasCostUsd: winner.gasCostUsd,
      bribeUsd: winner.bribeUsd,
      netEvUsd: winner.netEvUsd,
      reason: `最优规模净期望收益 $${winner.netEvUsd.toFixed(2)} 低于门槛 $${minNetEvUsd.toFixed(2)}`,
    };
  }

  return {
    ok: true,
    marketKey,
    equityLoanRaw: winner.equityLoanRaw,
    flashAmountLoanRaw: winner.flashAmountLoanRaw,
    totalLoanRaw: winner.totalLoanRaw,
    estimatedColOut18: winner.estimatedColOut18,
    subpath: winner.subpath,
    effectiveOracleLtvBps: winner.effectiveOracleLtvBps,
    targetOracleLtvCapBps,
    postUtilizationBps: winner.postUtilizationBps,
    postBorrowApyPct: winner.postBorrowApyPct,
    realDiscountPct: winner.realDiscountPct,
    navRatio: winner.navRatio,
    grossEdgeUsd: winner.grossEdgeUsd,
    hedgeCostUsd: winner.hedgeCostUsd,
    borrowInterestUsd: winner.borrowInterestUsd,
    fundingCostUsd: winner.fundingCostUsd,
    yieldOffsetUsd: winner.yieldOffsetUsd,
    gasCostUsd: winner.gasCostUsd,
    bribeUsd: winner.bribeUsd,
    netEvUsd: winner.netEvUsd,
    reason: null,
  };
}

// ============================================================================
// 5. 盈利驱动动态 PriorityFee 与条件 Coinbase Bribe 规划（S4 + 红线 #5 + L084）
// ============================================================================

export type DynamicFeeUrgency = 'open_competitive' | 'close_calm' | 'emergency';

export interface DynamicFeePlanInput {
  urgency: DynamicFeeUrgency;
  dynamicEnabled: boolean;
  /** 静态兜底优先费（wei）。 */
  staticPriorityFeeWei: bigint;
  /** 当前区块 baseFeePerGas（wei）。 */
  baseFeePerGasWei: bigint;
  /** 链上参考优先费（如 eth_maxPriorityFeePerGas 或 feeHistory P50/P75，wei）。 */
  networkPriorityFeeWei?: bigint;
  /** 本笔估算 Gas（用于将美元利润预算折算为每 Gas 小费）。 */
  estimatedGas: bigint;
  /** 当前 ETH 实时美元价。 */
  ethPriceUsd: number;
  /** 允许的 maxFeePerGas 顶（wei）。 */
  maxGasWeiCap: bigint;
  /** 本笔毛利润或净期望收益（USD，仅 open_competitive 生效）。 */
  grossEdgeUsd?: number;
  /** 当前折价率（%，用于 15%–35% 分档贿赂比例）。 */
  discountPct?: number;
  /** 可选：允许通过 Operator 自身 ETH msg.value 发送的 coinbase 贿赂上限（wei，受红线 #5 硬约束）。 */
  maxBribeWeiCap?: bigint;
  /** 是否将部分竞争预算拆分给 v2 金库 msg.value 条件贿赂（需 v2 金库已开 maxBribeWei）。 */
  useCoinbaseBribe?: boolean;
}

export interface DynamicFeePlanResult {
  priorityFeeWei: bigint;
  maxFeePerGasWei: bigint;
  /** 仅 Operator 自身 ETH msg.value，严格 <= maxBribeWeiCap（红线 #5）。 */
  coinbaseBribeWei: bigint;
  estimatedTotalFeeUsd: number;
  strategy: string;
}

const GWEI = 1_000_000_000n;

/**
 * 盈利驱动动态 PriorityFee 与可选条件贿赂计算器：
 * - open_competitive：按毛利 15%–35%（随折价递增）动态换算 priorityFee / coinbaseBribe，高竞争 N+1 块抢单；
 * - close_calm：常规回归平仓使用 feeHistory P50–P75 低小费（0.2–1.5 gwei），常态省 50%–80%；
 * - emergency：紧急降杠杆/急停按 L084 拉升至 P95+（>= max(networkTip * 2, 5 gwei)）。
 */
export function computeDynamicFeePlan(input: DynamicFeePlanInput): DynamicFeePlanResult {
  const estGas = input.estimatedGas > 0n ? input.estimatedGas : 500_000n;
  const ethPriceUsd = Number.isFinite(input.ethPriceUsd) && input.ethPriceUsd > 0 ? input.ethPriceUsd : 2_500;
  const netTip = input.networkPriorityFeeWei && input.networkPriorityFeeWei > 0n
    ? input.networkPriorityFeeWei
    : 500_000_000n; // 0.5 gwei
  const maxBribeCap = input.maxBribeWeiCap && input.maxBribeWeiCap > 0n ? input.maxBribeWeiCap : 0n;

  let priorityFeeWei = input.staticPriorityFeeWei > 0n ? input.staticPriorityFeeWei : 2n * GWEI;
  let coinbaseBribeWei = 0n;
  let strategy = 'static';

  if (input.dynamicEnabled) {
    if (input.urgency === 'close_calm') {
      // 常规回归平仓：取 0.25 gwei ~ 1.5 gwei 区间（不超过网络建议小费的 1.25x，且不超过静态上限）
      const targetTip = (netTip * 125n) / 100n;
      const minCalm = 250_000_000n; // 0.25 gwei
      const maxCalm = 1_500_000_000n; // 1.5 gwei
      priorityFeeWei = targetTip < minCalm ? minCalm : (targetTip > maxCalm ? maxCalm : targetTip);
      strategy = 'dynamic_close_calm';
    } else if (input.urgency === 'emergency') {
      // L084 紧急减险/急停：优先打包，取 max(networkTip * 2, staticPriorityFee, 5 gwei)
      const doubleNet = netTip * 2n;
      const floorEmergency = 5n * GWEI;
      priorityFeeWei = doubleNet > floorEmergency ? doubleNet : floorEmergency;
      if (input.staticPriorityFeeWei > priorityFeeWei) priorityFeeWei = input.staticPriorityFeeWei;
      strategy = 'dynamic_emergency_p95';
    } else {
      // open_competitive：盈利驱动动态小费（折价 8% -> 15%，折价 >= 20% -> 35%）
      const grossEdgeUsd = Math.max(0, input.grossEdgeUsd ?? 0);
      const disc = Math.max(0, input.discountPct ?? 8);
      const share = Math.max(0.15, Math.min(0.35, 0.15 + ((disc - 8) / 12) * 0.20));
      const baseGasCostUsd = (Number(estGas * input.baseFeePerGasWei) / 1e18) * ethPriceUsd;
      const netEdgeForBid = Math.max(0, grossEdgeUsd - baseGasCostUsd);
      const bidUsd = netEdgeForBid * share;
      const bidWei = bidUsd > 0 ? BigInt(Math.floor((bidUsd / ethPriceUsd) * 1e18)) : 0n;

      if (input.useCoinbaseBribe && maxBribeCap > 0n && bidWei > 0n) {
        // v2 条件贿赂：保持精简 priorityFee（1 gwei 或 netTip），余下竞争预算精确走 msg.value（失败零花费，严守红线 #5）
        priorityFeeWei = netTip > GWEI ? netTip : GWEI;
        const gasTipBudget = priorityFeeWei * estGas;
        const extraBribe = bidWei > gasTipBudget ? bidWei - gasTipBudget : 0n;
        coinbaseBribeWei = extraBribe < maxBribeCap ? extraBribe : maxBribeCap;
        strategy = 'dynamic_open_coinbase_bribe';
      } else {
        const dynamicTip = bidWei > 0n ? bidWei / estGas : netTip;
        const minOpenTip = netTip > GWEI ? netTip : GWEI;
        priorityFeeWei = dynamicTip > minOpenTip ? dynamicTip : minOpenTip;
        strategy = 'dynamic_open_priority_fee';
      }
    }
  }

  // 严守 maxGasWeiCap 硬顶：优先费不得超出 (maxGasWeiCap - baseFeePerGasWei) 净空间，防止下游 baseFee + priorityFee > maxGasWeiCap 误拒高收益开仓
  if (input.maxGasWeiCap > 0n) {
    const maxTipHeadroom = input.maxGasWeiCap > input.baseFeePerGasWei
      ? input.maxGasWeiCap - input.baseFeePerGasWei
      : 0n;
    if (priorityFeeWei > maxTipHeadroom) {
      priorityFeeWei = maxTipHeadroom;
    }
  }
  let maxFeePerGasWei = input.baseFeePerGasWei * 2n + priorityFeeWei;
  if (input.maxGasWeiCap > 0n && maxFeePerGasWei > input.maxGasWeiCap) {
    maxFeePerGasWei = input.maxGasWeiCap;
  }
  if (priorityFeeWei > maxFeePerGasWei) {
    priorityFeeWei = maxFeePerGasWei;
  }
  // 红线 #5 终态二次硬钳制
  if (coinbaseBribeWei > maxBribeCap) {
    coinbaseBribeWei = maxBribeCap;
  }

  const effectiveGasPrice = input.baseFeePerGasWei + priorityFeeWei;
  const totalCostWei = estGas * effectiveGasPrice + coinbaseBribeWei;
  const estimatedTotalFeeUsd = (Number(totalCostWei) / 1e18) * ethPriceUsd;

  return {
    priorityFeeWei,
    maxFeePerGasWei,
    coinbaseBribeWei,
    estimatedTotalFeeUsd,
    strategy,
  };
}
