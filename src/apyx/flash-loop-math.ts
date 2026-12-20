// Apyx apyUSD 循环贷 0ms 纯 BigInt StableSwap-NG 数学预筛、报价后 LTV 校核、Net EV 全局最优 (E*, F*) 求解器与动态小费模型（R3，L208）。
// 全程零外部运行时依赖；所有链上数量、曲线求根、LTV 不等式与利用率拐点护栏均采用 BigInt 精确整数运算。
import {
  computeRealAnchorLtvCapBps,
  DEFAULT_FLASH_LOOP_MAX_LEVERAGE,
  DEFAULT_MAX_POST_UTILIZATION_BPS,
  FLASH_LOOP_CONFIG_BOUNDS,
  getFlashLoopMarket,
  maxBorrowForCollateral,
  maxFlashForCollateral,
  morphoLtvBps,
  MORPHO_ORACLE_PRICE_SCALE,
  type FlashLoopExistingPosition,
  type FlashLoopMarketKey,
} from './flash-loop-types.ts';

export const CURVE_NG_A_PRECISION = 100n;
export const CURVE_NG_FEE_DENOMINATOR = 10_000_000_000n; // 1e10
export const CURVE_NG_PRECISION = 10n ** 18n;
export { MORPHO_ORACLE_PRICE_SCALE };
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
    // NG 的 get_D 在遍历完所有余额后才除以 N_COINS ** N_COINS。
    const D_P = ((D * D / x0) * D / x1) / 4n;
    const Dprev = D;
    const num = ((Ann * S) / CURVE_NG_A_PRECISION + D_P * 2n) * D;
    const den = ((Ann - CURVE_NG_A_PRECISION) * D) / CURVE_NG_A_PRECISION + 3n * D_P;
    if (den <= 0n) return 0n;
    D = num / den;
    if (D > Dprev ? D - Dprev <= 1n : Dprev - D <= 1n) {
      return D;
    }
  }
  return 0n;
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
  return 0n;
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

/** 一次同步报价或规模求解内，池余额、汇率和放大系数固定，D 与报价数量无关。 */
function prepareCurvePool(pool: CurveNgPoolState) {
  const ampPrecise = resolveAmpPrecise(pool);
  if (ampPrecise <= 0n || pool.fee < 0n || pool.fee >= CURVE_NG_FEE_DENOMINATOR) return null;
  const r0 = pool.rates[0];
  const r1 = pool.rates[1];
  const b0 = pool.balances[0];
  const b1 = pool.balances[1];
  if (r0 <= 0n || r1 <= 0n || b0 <= 0n || b1 <= 0n) return null;

  const xp: [bigint, bigint] = [
    (b0 * r0) / CURVE_NG_PRECISION,
    (b1 * r1) / CURVE_NG_PRECISION,
  ];
  const D = curveStableSwapGetD(xp, ampPrecise);
  return D > 0n ? { xp, ampPrecise, D, pool } : null;
}

/** get_dy 仍需按每笔输入重新求 y、扣动态费并转换到目标币最小单位。 */
function quotePreparedCurve(
  prepared: ReturnType<typeof prepareCurvePool>,
  i: 0 | 1,
  j: 0 | 1,
  dx: bigint,
): bigint {
  if (!prepared || i === j || dx <= 0n) return 0n;
  const { xp, ampPrecise, D, pool } = prepared;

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

export function curveStableSwapGetDy(pool: CurveNgPoolState, i: 0 | 1, j: 0 | 1, dx: bigint): bigint {
  if (i === j || dx <= 0n) return 0n;
  return quotePreparedCurve(prepareCurvePool(pool), i, j, dx);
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

interface LocalApyPathInput {
  marketKey: FlashLoopMarketKey;
  direction: 'open' | 'close';
  amountInRaw: bigint;
  pools: LocalCurveApyPoolBundle;
}

/** 本地报价在 Curve 与 ERC-4626 deposit 之间择优。 */
export function quoteLocalApyPath(params: LocalApyPathInput): LocalApyPathQuote {
  return quoteApyPath(params, curveStableSwapGetDy);
}

function quoteApyPath(params: LocalApyPathInput, getDy: typeof curveStableSwapGetDy): LocalApyPathQuote {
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
      const curveOut = getDy(pools.apyApxPool, 1, 0, amountInRaw);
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
    const apxOut = getDy(pools.apyApxPool, 0, 1, amountInRaw);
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
    const apxOut = getDy(pools.apxUsdcPool, 1, 0, amountInRaw);
    if (apxOut <= 0n) return fail('Curve apxUSD/USDC 开仓第一跳产出为零');
    const curveOut = getDy(pools.apyApxPool, 1, 0, apxOut);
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
  const apxOut = getDy(pools.apyApxPool, 0, 1, amountInRaw);
  if (apxOut <= 0n) return fail('Curve apyUSD/apxUSD 平仓第一跳产出为零');
  const usdcOut = getDy(pools.apxUsdcPool, 0, 1, apxOut);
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
  /** 同一整数标度的成交成本和全净值，用于比较档位。展示单价已取整，不能用于准入。 */
  execValue: bigint;
  navValue: bigint;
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

/** 档位配置精确到 1 bps。比较时保留原始成交量和 18 位汇率，避免把相邻最小单位归到同一档。 */
export function compareApyDiscountPct(nav: ApyFullNavMetrics, thresholdPct: number): number {
  const bps = Math.round(thresholdPct * 100);
  if (!nav.ok || !Number.isSafeInteger(bps)) return Number.NaN;
  const diff = (nav.navValue - nav.execValue) * 10_000n - BigInt(bps) * nav.navValue;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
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
    execValue: 0n,
    navValue: 0n,
    navRatio: 0,
    crRatioPct: 0,
    discountPct: 0,
    discountBps: 0,
  };
  if (params.vaultRate18 <= 0n) return empty;

  let priceNumerator = 0n;
  let priceDenominator = 1n;
  if (params.execPrice1e8 !== undefined && params.execPrice1e8 > 0n) {
    priceNumerator = params.execPrice1e8;
  } else if (
    params.loanAmountRaw !== undefined && params.loanAmountRaw > 0n
    && params.apyAmountRaw18 !== undefined && params.apyAmountRaw18 > 0n
  ) {
    // loanDecimals=6 -> * 1e20; loanDecimals=18 -> * 1e8
    const scale = 10n ** BigInt(26 - spec.loanDecimals);
    priceNumerator = params.loanAmountRaw * scale;
    priceDenominator = params.apyAmountRaw18;
  } else if (params.apyExecPrice !== undefined) {
    priceNumerator = toPositive1e8(params.apyExecPrice);
  }
  const execPrice1e8 = priceNumerator / priceDenominator;
  if (execPrice1e8 <= 0n) return empty;

  const anchorCr1e8 = marketKey === 'apyusd-apxusd'
    ? CR_SCALE_1E8
    : toPositive1e8(params.effectiveAnchorCr);
  if (anchorCr1e8 <= 0n) return empty;

  const navPrice1e8 = (anchorCr1e8 * params.vaultRate18) / WAD;
  if (navPrice1e8 <= 0n) return empty;

  const execValue = priceNumerator * WAD;
  const navValue = priceDenominator * anchorCr1e8 * params.vaultRate18;
  const navRatio = Number(execValue) / Number(navValue);
  const crRatioPct = navRatio * 100;
  const discountBps = Number((navValue - execValue) * 10_000n / navValue);
  const discountPct = Number((navValue - execValue) * 10n ** 16n / navValue) / 1e14;

  return {
    ok: true,
    marketKey,
    execPrice1e8,
    navPrice1e8,
    execValue,
    navValue,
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

export interface SafeRepaySharesFromMinOutInput {
  minLoanOutRaw: bigint;
  debtRaw: bigint;
  borrowSharesRaw: bigint;
  /** 计息安全缓冲（bps，默认 30 = 0.30%），保证链上 repayAssets <= minLoanOut + topUpBudget。 */
  interestBufferBps?: number;
  /** 可选：金库可用补足预算 min(loanBalance, maxEquityTopUpPerTx)（默认 0n）。 */
  topUpBudgetRaw?: bigint;
}

export interface SafeRepaySharesFromMinOutResult {
  repaySharesRaw: bigint;
  fullDebtRepay: boolean;
  targetRepayAssetsRaw: bigint;
}

/**
 * 依据真实路由报价的 minLoanOutRaw（及可选金库安全补足预算 topUpBudgetRaw）计算 executeDeLoop 安全还债份额（MorphoLoopVault._runDeLoop 不变量）：
 * - 若可用资金足以覆盖全部债务 + 计息缓冲，返回全部 borrowSharesRaw 一次清零债务（LTV -> 0）；
 * - 否则将 (1 - interestBufferBps) 的可用资金全部用于还债，保证 repayAssets <= minLoanOut + topUpBudget，
 *   避免 topUp > maxEquityTopUpPerTx 回滚，同时确保减仓真正压低 LTV（严禁等比例撤押/还债留闲置资金）。
 */
export function computeSafeRepaySharesFromMinOut(
  input: SafeRepaySharesFromMinOutInput,
): SafeRepaySharesFromMinOutResult {
  const { minLoanOutRaw, debtRaw, borrowSharesRaw } = input;
  const topUpBudget = input.topUpBudgetRaw && input.topUpBudgetRaw > 0n ? input.topUpBudgetRaw : 0n;
  const effectiveAvailable = (minLoanOutRaw > 0n ? minLoanOutRaw : 0n) + topUpBudget;
  if (effectiveAvailable <= 0n || debtRaw <= 0n || borrowSharesRaw <= 0n) {
    return { repaySharesRaw: 0n, fullDebtRepay: false, targetRepayAssetsRaw: 0n };
  }
  const bufBps = BigInt(Math.max(0, Math.min(2_000, Math.floor(input.interestBufferBps ?? 30))));
  const fullDebtThreshold = (debtRaw * (10_000n + bufBps) + 9_999n) / 10_000n;
  if (effectiveAvailable >= fullDebtThreshold) {
    return {
      repaySharesRaw: borrowSharesRaw,
      fullDebtRepay: true,
      targetRepayAssetsRaw: debtRaw,
    };
  }
  const safeRepayBudget = (effectiveAvailable * (10_000n - bufBps)) / 10_000n;
  if (safeRepayBudget <= 0n) {
    return { repaySharesRaw: 0n, fullDebtRepay: false, targetRepayAssetsRaw: 0n };
  }
  const targetRepayAssetsRaw = safeRepayBudget < debtRaw ? safeRepayBudget : debtRaw;
  let repaySharesRaw = (borrowSharesRaw * targetRepayAssetsRaw) / debtRaw;
  if (repaySharesRaw > borrowSharesRaw) repaySharesRaw = borrowSharesRaw;
  // 若预算尚未覆盖 fullDebtThreshold，避免恰好取满 borrowSharesRaw 导致 1 块计息触发 topUp
  if (repaySharesRaw === borrowSharesRaw && borrowSharesRaw > 1n) {
    repaySharesRaw = borrowSharesRaw - 1n;
  }
  return {
    repaySharesRaw,
    fullDebtRepay: false,
    targetRepayAssetsRaw,
  };
}

export interface DeLoopPostLtvCheckInput {
  beforeCollateralRaw: bigint;
  beforeDebtRaw: bigint;
  beforeBorrowSharesRaw: bigint;
  withdrawCollateralRaw: bigint;
  repaySharesRaw: bigint;
  /** 可选：用于核算平仓后投影 LTV 是否低于目标上限（如休市安全线）。 */
  morphoOraclePrice?: bigint | null;
  cappedCr?: number | null;
  projectionAnchorCr?: number | null;
  /** 可选：要求平仓后投影 LTV <= 此上限（bps，如 offHoursSafeLtvBps - 1）。 */
  maxPostProjectedLtvBps?: number | null;
}

export interface DeLoopPostLtvCheckResult {
  fullDebtRepay: boolean;
  strictlyReducedLtv: boolean;
  afterCollateralRaw: bigint;
  afterDebtRaw: bigint;
  afterProjectedLtvBps: number | null;
  meetsMaxPostProjectedLtv: boolean;
  ok: boolean;
  reason: string | null;
}

/**
 * 纯 BigInt 校验单笔 executeDeLoop 交易是否满足 MorphoLoopVault._runDeLoop 严格降杠杆不变量（P0 #1）：
 * 1) 必须满足 fullDebtRepay（repayShares >= beforeBorrowShares）或严格降 LTV：
 *      repayShares * beforeCollateral > beforeBorrowShares * withdrawCollateral
 *    （与 MorphoLoopVault.sol:1085-1091 strictlyReducedDebtAndLtv 完全等价，禁止发出推高 LTV 或触发 TotalLtvExceeded() 回滚的交易）；
 * 2) 若传入 maxPostProjectedLtvBps（休市降杠杆路径），额外校验平仓后投影 LTV 严格 <= 目标上限。
 */
export function verifyDeLoopPostLtvInvariant(input: DeLoopPostLtvCheckInput): DeLoopPostLtvCheckResult {
  const {
    beforeCollateralRaw,
    beforeDebtRaw,
    beforeBorrowSharesRaw,
    withdrawCollateralRaw,
    repaySharesRaw,
  } = input;
  if (beforeCollateralRaw <= 0n || beforeDebtRaw <= 0n || beforeBorrowSharesRaw <= 0n) {
    return {
      fullDebtRepay: true,
      strictlyReducedLtv: true,
      afterCollateralRaw: 0n,
      afterDebtRaw: 0n,
      afterProjectedLtvBps: 0,
      meetsMaxPostProjectedLtv: true,
      ok: true,
      reason: null,
    };
  }
  const fullDebtRepay = repaySharesRaw >= beforeBorrowSharesRaw;
  const afterCollateralRaw = beforeCollateralRaw > withdrawCollateralRaw
    ? beforeCollateralRaw - withdrawCollateralRaw
    : 0n;
  const repaidAssetsFloor = fullDebtRepay
    ? beforeDebtRaw
    : (beforeDebtRaw * (repaySharesRaw > 0n ? repaySharesRaw : 0n)) / beforeBorrowSharesRaw;
  const afterDebtRaw = fullDebtRepay
    ? 0n
    : (beforeDebtRaw > repaidAssetsFloor ? beforeDebtRaw - repaidAssetsFloor : 0n);

  // 对齐 MorphoLoopVault.sol:951, 1077-1086：同时校核份额不等式与向上取整资产不等式
  // afterSnap.debt < beforeSnap.debt && afterSnap.debt * beforeSnap.collateral < beforeSnap.debt * afterSnap.collateral
  // （afterDebtRaw = beforeDebtRaw - floor(beforeDebtRaw * repaySharesRaw / beforeBorrowSharesRaw) = ceil(beforeDebtRaw * afterShares / beforeBorrowSharesRaw)）
  const strictlyReducedLtv = fullDebtRepay || (
    repaySharesRaw > 0n
    && afterCollateralRaw > 0n
    && afterDebtRaw < beforeDebtRaw
    && repaySharesRaw * beforeCollateralRaw > beforeBorrowSharesRaw * withdrawCollateralRaw
    && afterDebtRaw * beforeCollateralRaw < beforeDebtRaw * afterCollateralRaw
  );

  let afterProjectedLtvBps: number | null = null;
  if (fullDebtRepay || afterDebtRaw === 0n) {
    afterProjectedLtvBps = 0;
  } else if (input.morphoOraclePrice && input.morphoOraclePrice > 0n) {
    if (afterCollateralRaw <= 0n) {
      afterProjectedLtvBps = 10_000;
    } else {
      const afterColValLoan = (afterCollateralRaw * input.morphoOraclePrice) / MORPHO_ORACLE_PRICE_SCALE;
      const capped1e8 = input.cappedCr ? toPositive1e8(input.cappedCr) : 0n;
      const proj1e8 = input.projectionAnchorCr ? toPositive1e8(input.projectionAnchorCr) : 0n;
      const conservative1e8 = capped1e8 > 0n && proj1e8 > 0n && proj1e8 < capped1e8 ? proj1e8 : capped1e8;
      const afterColValProj = capped1e8 > 0n && conservative1e8 > 0n
        ? (afterColValLoan * conservative1e8) / capped1e8
        : afterColValLoan;
      afterProjectedLtvBps = afterColValProj > 0n
        ? Number((afterDebtRaw * 10_000n + afterColValProj - 1n) / afterColValProj)
        : 10_000;
    }
  }

  const maxBps = input.maxPostProjectedLtvBps ?? null;
  const meetsMaxPostProjectedLtv = maxBps === null
    || afterProjectedLtvBps === null
    || afterProjectedLtvBps <= maxBps;

  if (!strictlyReducedLtv) {
    const repayPct = Number((repaySharesRaw * 10_000n) / beforeBorrowSharesRaw) / 100;
    const withdrawPct = Number((withdrawCollateralRaw * 10_000n) / beforeCollateralRaw) / 100;
    return {
      fullDebtRepay,
      strictlyReducedLtv: false,
      afterCollateralRaw,
      afterDebtRaw,
      afterProjectedLtvBps,
      meetsMaxPostProjectedLtv,
      ok: false,
      reason: `减杠杆路由产出不足：还债比例 ${repayPct.toFixed(2)}% <= 撤押比例 ${withdrawPct.toFixed(2)}%，将推高 LTV 或触发合约 TotalLtvExceeded()`,
    };
  }
  if (!meetsMaxPostProjectedLtv) {
    return {
      fullDebtRepay,
      strictlyReducedLtv: true,
      afterCollateralRaw,
      afterDebtRaw,
      afterProjectedLtvBps,
      meetsMaxPostProjectedLtv: false,
      ok: false,
      reason: `减杠杆后投影 LTV（${((afterProjectedLtvBps ?? 0) / 100).toFixed(2)}%）仍高于目标安全上限 ${((maxBps ?? 0) / 100).toFixed(2)}%`,
    };
  }
  return {
    fullDebtRepay,
    strictlyReducedLtv: true,
    afterCollateralRaw,
    afterDebtRaw,
    afterProjectedLtvBps,
    meetsMaxPostProjectedLtv: true,
    ok: true,
    reason: null,
  };
}

export interface EmergencyStrictRepaySharesInput {
  beforeCollateralRaw: bigint;
  beforeDebtRaw: bigint;
  beforeBorrowSharesRaw: bigint;
  withdrawCollateralRaw: bigint;
  expectedLoanOutRaw: bigint;
  /** 可用金库安全补足预算 min(loanBalance, maxEquityTopUpPerTx)（默认 0n）。 */
  topUpBudgetRaw?: bigint;
  /** 仅靠 expectedLoanOut 跨过严格降 LTV 下界时附加的适度降杠杆余量（bps，默认 75 = +0.75%）。 */
  marginAboveStrictBps?: number;
  /** 需借用 topUpBudget 才跨过严格降 LTV 下界时附加的最小利息安全余量（bps，默认 25 = +0.25%）。 */
  topUpMinimalMarginBps?: number;
  /** 可行性门槛计息缓冲（bps，默认 50）。 */
  interestBufferBps?: number;
  /** 可选：额外投影 LTV 约束。 */
  postLtvGuard?: {
    morphoOraclePrice?: bigint | null;
    cappedCr?: number | null;
    projectionAnchorCr?: number | null;
    maxPostProjectedLtvBps?: number | null;
  };
}

export interface EmergencyStrictRepaySharesResult {
  ok: boolean;
  repaySharesRaw: bigint;
  estimatedRepayAssetsRaw: bigint;
  minStrictSharesRaw: bigint;
  usesTopUpAtExpected: boolean;
  check: DeLoopPostLtvCheckResult;
  reason: string | null;
}

/**
 * 紧急二分缩量在高滑点（500–1000 bps）导致 safeFromMin 未通过严格降 LTV 校验时，计算既满足 MorphoLoopVault._runDeLoop
 * strictlyReducedDebtAndLtv（含份额与向上取整资产双不等式）、又为链上真实滑点保留最大安全缓冲的 repayShares（P0）：
 * 1) 先以 expectedLoanOutRaw + topUpBudgetRaw 验证可行性门槛（拦截极端崩盘 Scenario A3）；
 * 2) 精确求解同时满足份额不等式与向上取整资产不等式（MorphoLoopVault.sol:951, 1084）的最小还债份额 minStrictSharesRaw；
 * 3) 若单靠 expectedLoanOutRaw（topUpBudgetRaw = 0）即可跨过 minStrictSharesRaw，仅在 minStrictSharesRaw 上加适度余量
 *    （默认 +75 bps，并截顶于不含 topUpBudgetRaw 的 expectedLoanOutRaw 净额），把其余 swap 空间与 100% topUpBudgetRaw
 *    全部保留为链上真实滑点缓冲（成交盈余留存金库 loanBalance，下块由 Priority 1 零滑点 operatorRepay 立即清债）；
 * 4) 仅当单靠 expectedLoanOutRaw 无法跨过 minStrictSharesRaw 时，才动用最小必要份量的 topUpBudgetRaw（minStrictShares + 25 bps，
 *    截顶于可行上限），绝不预先吃满 99.5% 的 expectedOut + topUpBudget 而在 >50 bps 滑点下触发 EquityLimitExceeded() 回滚！
 */
export function computeEmergencyStrictRepayShares(
  input: EmergencyStrictRepaySharesInput,
): EmergencyStrictRepaySharesResult {
  const {
    beforeCollateralRaw,
    beforeDebtRaw,
    beforeBorrowSharesRaw,
    withdrawCollateralRaw,
    expectedLoanOutRaw,
  } = input;
  const topUpBudgetRaw = input.topUpBudgetRaw && input.topUpBudgetRaw > 0n ? input.topUpBudgetRaw : 0n;
  const interestBuf = Math.max(0, Math.min(2_000, Math.floor(input.interestBufferBps ?? 50)));

  // 1) 可行性门槛（拦截即使按预期价 + 全部可用 topUpBudget 也无法严格降 LTV 的极端崩盘场景）
  const maxFeasible = computeSafeRepaySharesFromMinOut({
    minLoanOutRaw: expectedLoanOutRaw,
    topUpBudgetRaw,
    debtRaw: beforeDebtRaw,
    borrowSharesRaw: beforeBorrowSharesRaw,
    interestBufferBps: interestBuf,
  });
  const checkFeasible = verifyDeLoopPostLtvInvariant({
    beforeCollateralRaw,
    beforeDebtRaw,
    beforeBorrowSharesRaw,
    withdrawCollateralRaw,
    repaySharesRaw: maxFeasible.repaySharesRaw,
    ...input.postLtvGuard,
  });
  if (!checkFeasible.ok) {
    return {
      ok: false,
      repaySharesRaw: 0n,
      estimatedRepayAssetsRaw: 0n,
      minStrictSharesRaw: 0n,
      usesTopUpAtExpected: false,
      check: checkFeasible,
      reason: checkFeasible.reason ?? '紧急缩量路由报价不足以严格降低 LTV，已拒绝提交',
    };
  }

  if (beforeCollateralRaw <= 0n || beforeDebtRaw <= 0n || beforeBorrowSharesRaw <= 0n) {
    return {
      ok: true,
      repaySharesRaw: 0n,
      estimatedRepayAssetsRaw: 0n,
      minStrictSharesRaw: 0n,
      usesTopUpAtExpected: false,
      check: checkFeasible,
      reason: null,
    };
  }

  // 2) 精确求解满足份额不等式 + 向上取整资产不等式（MorphoLoopVault.sol:951, 1084）的最小还债份额
  let minStrictShares: bigint;
  if (withdrawCollateralRaw >= beforeCollateralRaw) {
    minStrictShares = beforeBorrowSharesRaw;
  } else {
    const minShareForShareIneq = (beforeBorrowSharesRaw * withdrawCollateralRaw) / beforeCollateralRaw + 1n;
    const minRepaidAssetsForAssetIneq = (beforeDebtRaw * withdrawCollateralRaw) / beforeCollateralRaw + 1n;
    const minShareForAssetIneq = minRepaidAssetsForAssetIneq >= beforeDebtRaw
      ? beforeBorrowSharesRaw
      : (minRepaidAssetsForAssetIneq * beforeBorrowSharesRaw + beforeDebtRaw - 1n) / beforeDebtRaw;
    minStrictShares = minShareForShareIneq > minShareForAssetIneq ? minShareForShareIneq : minShareForAssetIneq;
    if (minStrictShares > beforeBorrowSharesRaw) minStrictShares = beforeBorrowSharesRaw;
  }

  // 3) 优先在不预占 topUpBudgetRaw 的前提下在 minStrictShares 上方加适度降杠杆余量，把其余空间全部留作链上真实滑点缓冲
  const noTopUpCap = computeSafeRepaySharesFromMinOut({
    minLoanOutRaw: expectedLoanOutRaw,
    topUpBudgetRaw: 0n,
    debtRaw: beforeDebtRaw,
    borrowSharesRaw: beforeBorrowSharesRaw,
    interestBufferBps: interestBuf,
  });
  const marginBps = BigInt(Math.max(0, Math.min(500, Math.floor(input.marginAboveStrictBps ?? 75))));
  const topUpMinMarginBps = BigInt(Math.max(0, Math.min(200, Math.floor(input.topUpMinimalMarginBps ?? 25))));

  let chosenShares: bigint;
  let usesTopUpAtExpected = false;
  if (noTopUpCap.repaySharesRaw >= minStrictShares) {
    let desired = (minStrictShares * (10_000n + marginBps) + 9_999n) / 10_000n;
    if (desired > beforeBorrowSharesRaw) desired = beforeBorrowSharesRaw;
    chosenShares = desired <= noTopUpCap.repaySharesRaw ? desired : noTopUpCap.repaySharesRaw;
    if (chosenShares < minStrictShares) chosenShares = minStrictShares;
  } else {
    // 单靠 expectedLoanOutRaw 无法跨过 minStrictShares，仅动用最小必要份量的 topUpBudgetRaw
    usesTopUpAtExpected = true;
    let desired = (minStrictShares * (10_000n + topUpMinMarginBps) + 9_999n) / 10_000n;
    if (desired > beforeBorrowSharesRaw) desired = beforeBorrowSharesRaw;
    chosenShares = desired <= maxFeasible.repaySharesRaw ? desired : maxFeasible.repaySharesRaw;
    if (chosenShares < minStrictShares) chosenShares = minStrictShares;
    if (chosenShares > maxFeasible.repaySharesRaw) chosenShares = maxFeasible.repaySharesRaw;
  }

  // 4) 终态复验不变量（若传入了更严格的 postLtvGuard，必要时在可行范围内回退至 maxFeasible）
  let finalCheck = verifyDeLoopPostLtvInvariant({
    beforeCollateralRaw,
    beforeDebtRaw,
    beforeBorrowSharesRaw,
    withdrawCollateralRaw,
    repaySharesRaw: chosenShares,
    ...input.postLtvGuard,
  });
  if (!finalCheck.ok && chosenShares < maxFeasible.repaySharesRaw) {
    chosenShares = maxFeasible.repaySharesRaw;
    usesTopUpAtExpected = chosenShares > noTopUpCap.repaySharesRaw;
    finalCheck = checkFeasible;
  }

  const estimatedRepayAssetsRaw = chosenShares >= beforeBorrowSharesRaw
    ? beforeDebtRaw
    : (beforeDebtRaw * chosenShares + beforeBorrowSharesRaw - 1n) / beforeBorrowSharesRaw;

  return {
    ok: finalCheck.ok,
    repaySharesRaw: finalCheck.ok ? chosenShares : 0n,
    estimatedRepayAssetsRaw: finalCheck.ok ? estimatedRepayAssetsRaw : 0n,
    minStrictSharesRaw: minStrictShares,
    usesTopUpAtExpected,
    check: finalCheck,
    reason: finalCheck.ok ? null : (finalCheck.reason ?? '紧急缩量路由报价不足以严格降低 LTV，已拒绝提交'),
  };
}

export interface DeLeverageToTargetLtvInput {
  collateralRaw: bigint;
  debtRaw: bigint;
  borrowSharesRaw: bigint;
  /** Morpho oracle.price()（标度 1e36 * 10^(loanDecimals - 18)）。 */
  morphoOraclePrice: bigint;
  /** 链上 Capped CR（apyusd-apxusd 池传 1）。 */
  cappedCr: number;
  /** 实时保守投影锚（<= cappedCr 时放大投影 LTV；apyusd-apxusd 池传 1）。 */
  projectionAnchorCr: number;
  /** 目标投影 LTV（bps，须严格低于触发阈值，如 offHoursMaxSafeLtvPct - 3）。 */
  targetLtvBps: number;
  /** 预估卖出执行价（loanToken / apyUSD，1e8 标度）。 */
  estimatedSellPrice1e8: bigint;
  /** loanToken 小数位（USDC=6, apxUSD=18）。 */
  loanDecimals: number;
  /** 滑点容忍度（bps）。 */
  maxSlippageBps: number;
  /** 计息安全缓冲（bps，默认 30 = 0.30%）。 */
  interestBufferBps?: number;
  /** 可选：金库当前闲置 loanToken 余额（可优先零滑点 operatorRepay 降债）。 */
  idleLoanBalanceRaw?: bigint;
}

export interface DeLeverageToTargetLtvPlan {
  alreadySafe: boolean;
  currentOracleLtvBps: number;
  currentProjectedLtvBps: number;
  targetLtvBps: number;
  /** 不卖抵押品时将投影 LTV 压至 targetLtvBps 以下所需的纯降债额。 */
  debtExcessRaw: bigint;
  /** 可优先通过零滑点 operatorRepay 偿还的金库闲置余额。 */
  idleRepayAssetsRaw: bigint;
  /** 仅靠闲置 loanToken 零滑点还债即可压至 targetLtvBps 以下。 */
  idleRepaySufficient: boolean;
  /** 是否需要全平仓（卖盘折价过深或所需撤押 >= 100% 抵押品）。 */
  closeAll: boolean;
  /** 需撤回并卖出的 apyUSD 抵押品数量（18d）。 */
  withdrawCollateralRaw: bigint;
  /** 本笔对应偿还的债务资产估算（loanDec，<= 保守净卖出产出）。 */
  repayDebtAssetsTargetRaw: bigint;
  /** 本笔传入 executeDeLoop 的 borrowShares（与撤押量非等比例，确保 LTV 严格下降）。 */
  repaySharesRaw: bigint;
  /** 预期交易完成后的投影 LTV（bps，严格 <= targetLtvBps 或 0）。 */
  expectedPostProjectedLtvBps: number;
}

/**
 * 纯 BigInt 计算将仓位投影 LTV 真正压至 targetLtvBps 以下所需的降杠杆方案（P0 #2，严格对齐 MorphoLoopVault.sol）：
 * 1) 优先核算金库闲置 loanToken 通过零滑点 operatorRepay 可直接削减的债务；
 * 2) 若须调用 executeDeLoop，按目标 LTV 求解撤押量 ΔC 与还债量 ΔD = ΔC * P_net，使：
 *      (D - ΔD) / ((C - ΔC) * P_proj) <= targetLtv
 *    确保 ΔD / ΔC = P_net > D / C，交易后 on-chain LTV 与 projected LTV 均严格下降至 targetLtvBps 以下，
 *    绝不出现等比例减仓导致 LTV 不变并在后续区块反复触发清仓的缺陷。
 */
export function planDeLeverageToTargetLtv(input: DeLeverageToTargetLtvInput): DeLeverageToTargetLtvPlan {
  const {
    collateralRaw,
    debtRaw,
    borrowSharesRaw,
    morphoOraclePrice,
    cappedCr,
    projectionAnchorCr,
    estimatedSellPrice1e8,
    loanDecimals,
  } = input;
  const targetLtvBps = Math.max(100, Math.min(9_500, Math.floor(input.targetLtvBps)));
  const slipBps = Math.max(0, Math.min(5_000, Math.floor(input.maxSlippageBps)));
  const interestBufBps = Math.max(0, Math.min(2_000, Math.floor(input.interestBufferBps ?? 30)));
  const idleBal = input.idleLoanBalanceRaw && input.idleLoanBalanceRaw > 0n ? input.idleLoanBalanceRaw : 0n;

  if (collateralRaw <= 0n || debtRaw <= 0n || borrowSharesRaw <= 0n || morphoOraclePrice <= 0n) {
    return {
      alreadySafe: true,
      currentOracleLtvBps: 0,
      currentProjectedLtvBps: 0,
      targetLtvBps,
      debtExcessRaw: 0n,
      idleRepayAssetsRaw: 0n,
      idleRepaySufficient: false,
      closeAll: false,
      withdrawCollateralRaw: 0n,
      repayDebtAssetsTargetRaw: 0n,
      repaySharesRaw: 0n,
      expectedPostProjectedLtvBps: 0,
    };
  }

  const colValLoan = (collateralRaw * morphoOraclePrice) / MORPHO_ORACLE_PRICE_SCALE;
  const currentOracleLtvBps = morphoLtvBps(debtRaw, collateralRaw, morphoOraclePrice);
  const capped1e8 = toPositive1e8(cappedCr);
  const proj1e8 = toPositive1e8(projectionAnchorCr);
  const conservative1e8 = capped1e8 > 0n && proj1e8 > 0n && proj1e8 < capped1e8 ? proj1e8 : capped1e8;
  const colValProj = capped1e8 > 0n && conservative1e8 > 0n
    ? (colValLoan * conservative1e8) / capped1e8
    : colValLoan;
  const currentProjectedLtvBps = colValProj > 0n
    ? Number((debtRaw * 10_000n + colValProj - 1n) / colValProj)
    : 10_000;

  const targetBpsBig = BigInt(targetLtvBps);
  const maxDebtAtTarget = (colValProj * targetBpsBig) / 10_000n;
  const debtExcessRaw = debtRaw > maxDebtAtTarget ? debtRaw - maxDebtAtTarget : 0n;

  if (debtExcessRaw === 0n) {
    return {
      alreadySafe: true,
      currentOracleLtvBps,
      currentProjectedLtvBps,
      targetLtvBps,
      debtExcessRaw: 0n,
      idleRepayAssetsRaw: 0n,
      idleRepaySufficient: false,
      closeAll: false,
      withdrawCollateralRaw: 0n,
      repayDebtAssetsTargetRaw: 0n,
      repaySharesRaw: 0n,
      expectedPostProjectedLtvBps: currentProjectedLtvBps,
    };
  }

  const cappedIdleForDebt = idleBal < debtRaw ? idleBal : debtRaw;
  const idleRepayAssetsRaw = cappedIdleForDebt < debtExcessRaw ? cappedIdleForDebt : debtExcessRaw;
  const idleRepaySufficient = idleBal >= debtExcessRaw;

  const fullClosePlan = (): DeLeverageToTargetLtvPlan => ({
    alreadySafe: false,
    currentOracleLtvBps,
    currentProjectedLtvBps,
    targetLtvBps,
    debtExcessRaw,
    idleRepayAssetsRaw,
    idleRepaySufficient,
    closeAll: true,
    withdrawCollateralRaw: collateralRaw,
    repayDebtAssetsTargetRaw: debtRaw,
    repaySharesRaw: borrowSharesRaw,
    expectedPostProjectedLtvBps: 0,
  });

  if (estimatedSellPrice1e8 <= 0n || loanDecimals < 0 || loanDecimals > 18) {
    return fullClosePlan();
  }

  const priceDiv = 10n ** BigInt(26 - loanDecimals);
  const netFactor = BigInt(10_000 - slipBps) * BigInt(10_000 - interestBufBps);
  const totalNetSwapProceeds = (collateralRaw * estimatedSellPrice1e8 * netFactor) / (priceDiv * 100_000_000n);
  if (totalNetSwapProceeds <= maxDebtAtTarget) {
    // 卖价过低：部分卖押不足以压低至目标 LTV，须整仓平清
    return fullClosePlan();
  }

  const rhs = totalNetSwapProceeds - maxDebtAtTarget;
  if (debtExcessRaw >= rhs) {
    return fullClosePlan();
  }

  const proceedsNumFactor = estimatedSellPrice1e8 * netFactor;
  const proceedsDenFactor = priceDiv * 100_000_000n;
  const computeNetProceeds = (col: bigint): bigint =>
    (col * proceedsNumFactor) / proceedsDenFactor;

  const evalPostProjectedLtvFromAfterDebt = (colWithdraw: bigint, afterDebt: bigint): number => {
    const afterCol = collateralRaw > colWithdraw ? collateralRaw - colWithdraw : 0n;
    if (afterDebt <= 0n) return 0;
    if (afterCol <= 0n) return 10_000;
    const afterColValLoan = (afterCol * morphoOraclePrice) / MORPHO_ORACLE_PRICE_SCALE;
    const afterColValProj = capped1e8 > 0n && conservative1e8 > 0n
      ? (afterColValLoan * conservative1e8) / capped1e8
      : afterColValLoan;
    if (afterColValProj <= 0n) return 10_000;
    return Number((afterDebt * 10_000n + afterColValProj - 1n) / afterColValProj);
  };

  /**
   * 评估给定撤押量 col 在 Morpho 真实 borrowShares 离散化下的减杠杆方案：
   * - 若净产出 >= debtRaw，可直接归还全部 borrowSharesRaw（零剩余债务）；
   * - 否则 repaySharesRaw = (borrowSharesRaw * proceeds) / debtRaw，必须同时满足：
   *   1) MorphoLoopVault._runDeLoop 链上不变量 repaySharesRaw * collateralRaw > borrowSharesRaw * col（strictlyReducedLtv）；
   *   2) 按离散化后真实剩余债务 ceil(debtRaw * (borrowSharesRaw - repaySharesRaw) / borrowSharesRaw) 计算的投影 LTV <= targetLtvBps。
   */
  const evaluatePartialCandidate = (col: bigint): {
    ok: boolean;
    withdrawCol: bigint;
    repayAssets: bigint;
    repayShares: bigint;
    postLtvBps: number;
  } => {
    if (col <= 0n || col >= collateralRaw) {
      return { ok: false, withdrawCol: col, repayAssets: 0n, repayShares: 0n, postLtvBps: 10_000 };
    }
    const proceeds = computeNetProceeds(col);
    if (proceeds >= debtRaw) {
      return {
        ok: true,
        withdrawCol: col,
        repayAssets: debtRaw,
        repayShares: borrowSharesRaw,
        postLtvBps: 0,
      };
    }
    const shares = (borrowSharesRaw * proceeds) / debtRaw;
    if (shares <= 0n || shares >= borrowSharesRaw) {
      return { ok: false, withdrawCol: col, repayAssets: proceeds, repayShares: 0n, postLtvBps: 10_000 };
    }
    if (shares * collateralRaw <= borrowSharesRaw * col) {
      const afterSharesBad = borrowSharesRaw - shares;
      const afterDebtBad = (debtRaw * afterSharesBad + borrowSharesRaw - 1n) / borrowSharesRaw;
      return {
        ok: false,
        withdrawCol: col,
        repayAssets: proceeds,
        repayShares: shares,
        postLtvBps: evalPostProjectedLtvFromAfterDebt(col, afterDebtBad),
      };
    }
    const afterShares = borrowSharesRaw - shares;
    const afterDebt = (debtRaw * afterShares + borrowSharesRaw - 1n) / borrowSharesRaw;
    const postLtv = evalPostProjectedLtvFromAfterDebt(col, afterDebt);
    return {
      ok: postLtv <= targetLtvBps,
      withdrawCol: col,
      repayAssets: proceeds,
      repayShares: shares,
      postLtvBps: postLtv,
    };
  };

  /** 达成至少 targetShares 份额偿还所需的最小撤押抵押品数量（最大化剩余抵押品）。 */
  const minColForShares = (targetShares: bigint): bigint => {
    if (targetShares <= 0n) return 1n;
    const reqProceeds = targetShares >= borrowSharesRaw
      ? debtRaw
      : (targetShares * debtRaw + borrowSharesRaw - 1n) / borrowSharesRaw;
    if (reqProceeds <= 0n) return 1n;
    return (reqProceeds * proceedsDenFactor + proceedsNumFactor - 1n) / proceedsNumFactor;
  };

  let withdrawCol = (collateralRaw * debtExcessRaw + rhs - 1n) / rhs;
  if (withdrawCol <= 0n) withdrawCol = 1n;
  if (withdrawCol >= collateralRaw) return fullClosePlan();

  // 若按初始撤押量即可覆盖 100% 债务，收缩至刚好覆盖全债的最小撤押量（留存其余无债抵押品）
  if (computeNetProceeds(withdrawCol) >= debtRaw) {
    const fullDebtCol = minColForShares(borrowSharesRaw);
    const adjCol = fullDebtCol < withdrawCol && computeNetProceeds(fullDebtCol) >= debtRaw ? fullDebtCol : withdrawCol;
    if (adjCol >= collateralRaw) return fullClosePlan();
    return {
      alreadySafe: false,
      currentOracleLtvBps,
      currentProjectedLtvBps,
      targetLtvBps,
      debtExcessRaw,
      idleRepayAssetsRaw,
      idleRepaySufficient,
      closeAll: false,
      withdrawCollateralRaw: adjCol,
      repayDebtAssetsTargetRaw: debtRaw,
      repaySharesRaw: borrowSharesRaw,
      expectedPostProjectedLtvBps: 0,
    };
  }

  let chosen = evaluatePartialCandidate(withdrawCol);
  for (let bump = 0; bump < 4 && !chosen.ok; bump++) {
    const step = withdrawCol / 100n > 0n ? withdrawCol / 100n : 1n;
    if (withdrawCol + step >= collateralRaw) break;
    withdrawCol = withdrawCol + step;
    chosen = evaluatePartialCandidate(withdrawCol);
    if (chosen.ok && chosen.repayShares === borrowSharesRaw) {
      const tightFull = minColForShares(borrowSharesRaw);
      if (tightFull < chosen.withdrawCol && computeNetProceeds(tightFull) >= debtRaw) {
        chosen = evaluatePartialCandidate(tightFull);
      }
      break;
    }
  }

  // 若微调后仍因份额离散化未满足 targetLtvBps 或 strictlyReducedLtv，按目标偿还份额 s 二分求解精确最小撤押量 minColForShares(s)
  if (!chosen.ok) {
    const baseShares = (borrowSharesRaw * computeNetProceeds(withdrawCol)) / debtRaw;
    let loS = baseShares > 0n ? baseShares : 1n;
    let hiS = borrowSharesRaw;
    let bestValid: ReturnType<typeof evaluatePartialCandidate> | null = null;
    const hiCand = evaluatePartialCandidate(minColForShares(hiS));
    if (hiCand.ok) {
      bestValid = hiCand;
      while (loS < hiS) {
        const midS = loS + (hiS - loS) / 2n;
        const midCol = minColForShares(midS);
        if (midCol >= collateralRaw) {
          hiS = midS;
          continue;
        }
        const midCand = evaluatePartialCandidate(midCol);
        if (midCand.ok) {
          bestValid = midCand;
          hiS = midS;
        } else {
          loS = midS + 1n;
        }
      }
    } else {
      // 全清债所需撤押 >= collateralRaw 时，在 [loS, borrowSharesRaw - 1n] 搜索最大仍 < collateralRaw 的份额上界
      let maxFeasibleS = borrowSharesRaw - 1n;
      if (maxFeasibleS < loS) return fullClosePlan();
      // 若上界 minColForShares(maxFeasibleS) >= collateralRaw，二分收敛到最大 col < collateralRaw 的份额
      if (minColForShares(maxFeasibleS) >= collateralRaw) {
        let a = loS;
        let b = maxFeasibleS;
        let foundS = 0n;
        while (a <= b) {
          const m = a + (b - a) / 2n;
          if (minColForShares(m) < collateralRaw) {
            foundS = m;
            a = m + 1n;
          } else {
            if (m === 0n) break;
            b = m - 1n;
          }
        }
        if (foundS < loS) return fullClosePlan();
        maxFeasibleS = foundS;
      }
      const maxCand = evaluatePartialCandidate(minColForShares(maxFeasibleS));
      if (!maxCand.ok) return fullClosePlan();
      bestValid = maxCand;
      hiS = maxFeasibleS;
      while (loS < hiS) {
        const midS = loS + (hiS - loS) / 2n;
        const midCand = evaluatePartialCandidate(minColForShares(midS));
        if (midCand.ok) {
          bestValid = midCand;
          hiS = midS;
        } else {
          loS = midS + 1n;
        }
      }
    }
    if (!bestValid || !bestValid.ok) return fullClosePlan();
    chosen = bestValid;
  }

  return {
    alreadySafe: false,
    currentOracleLtvBps,
    currentProjectedLtvBps,
    targetLtvBps,
    debtExcessRaw,
    idleRepayAssetsRaw,
    idleRepaySufficient,
    closeAll: false,
    withdrawCollateralRaw: chosen.withdrawCol,
    repayDebtAssetsTargetRaw: chosen.repayAssets,
    repaySharesRaw: chosen.repayShares,
    expectedPostProjectedLtvBps: chosen.postLtvBps,
  };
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

const MAX_ACCRUAL_WINDOW_SEC = 365n * 86_400n;
const MIN_ACCRUAL_ELAPSED_SEC = 60n;

/**
 * P2-C1：基于 Morpho market().lastUpdate 与链上 borrowRateView / borrowApy 向上估算未结应计利息后的真实债务，
 * 防止低频池长时间无交互导致 LTV 被低估或还款预算不足，不改变链上事件对账基准。
 */
export function estimateAccruedMorphoDebt(params: {
  debtRaw: bigint;
  lastUpdateSec: bigint | number | null | undefined;
  nowSec: bigint | number;
  borrowRatePerSecondWad?: bigint | null;
  borrowApyPct?: number | null;
  /** 开仓不能忽略一分钟内刚好跨过档位的应计利息。 */
  includeShortAccrual?: boolean;
}): bigint {
  const { debtRaw, lastUpdateSec, nowSec } = params;
  if (debtRaw <= 0n || lastUpdateSec === null || lastUpdateSec === undefined) return debtRaw;
  const lastSecBig = typeof lastUpdateSec === 'bigint'
    ? lastUpdateSec
    : (Number.isFinite(lastUpdateSec) && lastUpdateSec > 0 ? BigInt(Math.floor(lastUpdateSec)) : 0n);
  const nowSecBig = typeof nowSec === 'bigint'
    ? nowSec
    : (Number.isFinite(nowSec) && nowSec > 0 ? BigInt(Math.floor(nowSec)) : 0n);
  if (lastSecBig <= 0n || nowSecBig <= lastSecBig) return debtRaw;
  const rawElapsed = nowSecBig - lastSecBig;
  if (!params.includeShortAccrual && rawElapsed <= MIN_ACCRUAL_ELAPSED_SEC) return debtRaw;
  const elapsed = rawElapsed > MAX_ACCRUAL_WINDOW_SEC ? MAX_ACCRUAL_WINDOW_SEC : rawElapsed;

  let ratePerSecWad = params.borrowRatePerSecondWad && params.borrowRatePerSecondWad > 0n
    ? params.borrowRatePerSecondWad
    : 0n;
  if (ratePerSecWad <= 0n && params.borrowApyPct !== null && params.borrowApyPct !== undefined && Number.isFinite(params.borrowApyPct) && params.borrowApyPct > 0) {
    const cappedApy = Math.min(100_000, params.borrowApyPct);
    const apr = Math.log(1 + cappedApy / 100);
    if (Number.isFinite(apr) && apr > 0) {
      ratePerSecWad = BigInt(Math.max(1, Math.ceil((apr / SECONDS_PER_YEAR) * 1e18)));
    }
  }
  if (ratePerSecWad <= 0n) return debtRaw;

  // 对齐 Morpho MathLib.wTaylorCompounded，并向上取整保证保守不低估
  const WAD = 10n ** 18n;
  const firstTerm = ratePerSecWad * elapsed;
  const secondTerm = (firstTerm * firstTerm + (2n * WAD) - 1n) / (2n * WAD);
  const thirdTerm = (secondTerm * firstTerm + (3n * WAD) - 1n) / (3n * WAD);
  const compoundedFactorWad = firstTerm + secondTerm + thirdTerm;
  if (compoundedFactorWad <= 0n) return debtRaw;
  const interest = (debtRaw * compoundedFactorWad + WAD - 1n) / WAD;
  return debtRaw + interest;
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
  // IRM 曲线缩放每秒利率。先还原连续年利率，应用倍数后再转回 APY。
  const annualRate = Math.log1p(currentBorrowApyPct / 100);
  if (totalSupplyRaw <= 0n) return Math.expm1(annualRate * MORPHO_IRM_CURVE_STEEPNESS) * 100;
  const u0 = Math.max(0, Math.min(1, Number((totalBorrowRaw * 1_000_000n) / totalSupplyRaw) / 1_000_000));
  const postBorrow = totalBorrowRaw + borrowDeltaRaw;
  const uPost = Math.max(0, Math.min(1, Number((postBorrow * 1_000_000n) / totalSupplyRaw) / 1_000_000));
  const c0 = morphoIrmCurveMultiplier(u0);
  const cPost = morphoIrmCurveMultiplier(uPost);
  if (c0 <= 0 || c0 === cPost) return currentBorrowApyPct;
  return Math.expm1(annualRate * (cPost / c0)) * 100;
}

// ============================================================================
// 3. 报价后 LTV 与折价二次校核（S3：防大单 MarginalLtvExceeded 模拟回滚）
// ============================================================================

export interface PostQuoteVerificationInput {
  marketKey?: FlashLoopMarketKey;
  existing?: FlashLoopExistingPosition;
  debtRoundingReserveRaw?: bigint;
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

  const limitAt = (out: bigint) => maxFlashForCollateral(
    out, input.morphoOraclePrice, ltvCapBps, input.vaultMaxLtvBps, input.existing, input.debtRoundingReserveRaw,
  );
  const maxFlashAtExpectedLoanRaw = limitAt(input.expectedColOut18);
  const maxFlashAtMinOutLoanRaw = limitAt(input.minColOut18);
  const effectiveLtvBpsAtExpected = morphoLtvBps(input.flashAmountLoanRaw, input.expectedColOut18, input.morphoOraclePrice);
  const effectiveLtvBpsAtMinOut = morphoLtvBps(input.flashAmountLoanRaw, input.minColOut18, input.morphoOraclePrice);

  const ltvOkAtExpected = input.flashAmountLoanRaw <= maxFlashAtExpectedLoanRaw;
  const ltvOkAtMinOut = input.flashAmountLoanRaw <= maxFlashAtMinOutLoanRaw;
  const recommendedFlashLoanRaw = input.flashAmountLoanRaw <= maxFlashAtMinOutLoanRaw
    ? input.flashAmountLoanRaw
    : maxFlashAtMinOutLoanRaw;

  // 报价和金库最少实收量都须保档。MEV 预瞄允许预期产出低于链上底线，由引擎单独处理。
  const worst = input.minColOut18 < input.expectedColOut18
    ? computeApyFullNavMetrics({
      marketKey, loanAmountRaw: totalLoanRaw, apyAmountRaw18: input.minColOut18,
      effectiveAnchorCr: input.effectiveAnchorCr, vaultRate18: input.vaultRate18,
    })
    : navMetrics;
  const minimum = compareApyDiscountPct(worst, input.minDiscountPct);
  const maximum = compareApyDiscountPct(navMetrics, input.maxDiscountPct);
  const discountOk = minimum >= 0 && maximum <= 0;

  let reason: string | null = null;
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum)) {
    reason = '真实路由报价净值口径计算无效';
  } else if (maximum > 0) {
    reason = `按原始成交金额计算，真实折价超过防接飞刀上限 ${input.maxDiscountPct}%`;
  } else if (minimum < 0) {
    reason = `按原始成交金额计算，真实折价低于最低触发线 ${input.minDiscountPct}%`;
  } else if ((!ltvOkAtExpected && effectiveLtvBpsAtExpected <= ltvCapBps)
    || (!ltvOkAtMinOut && effectiveLtvBpsAtMinOut <= ltvCapBps)) {
    reason = `计入合仓额度与份额取整后，可借额不足，建议缩减闪电贷至 ${recommendedFlashLoanRaw.toString()}`;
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
  /** 可选：单笔最小自有本金下限（loanToken 最小单位；默认按 FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min）。 */
  minEquityLoanRaw?: bigint;
  /** 金库当前负债（loanToken 最小单位）。 */
  vaultCurrentDebtLoanRaw: bigint;
  vaultCurrentCollateralApy18?: bigint;
  debtRoundingReserveRaw?: bigint;
  /** 金库总负债硬上限（loanToken 最小单位）。 */
  vaultMaxTotalDebtLoanRaw: bigint;
  /** 可选：v2 单笔新增债务上限（loanToken 最小单位）。 */
  maxDebtIncreasePerTxLoanRaw?: bigint;
  /** 可选：Morpho Blue 单例合约当前持有的 loanToken 余额（最小单位）；单笔闪电贷受 floor(balance / 2) 硬封顶（P1-C1）。 */
  morphoSingletonLoanBalanceRaw?: bigint;
  /** Morpho 市场当前可用流动性 / 总供给 / 总借款（loanToken 最小单位）。 */
  morphoAvailableLoanRaw: bigint;
  morphoTotalSupplyLoanRaw: bigint;
  morphoTotalBorrowLoanRaw: bigint;
  morphoLiquidityBufferPct: number;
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

interface OpenNetEvParams {
  loanUnitNum: number;
  loanTokenPriceUsd: number;
  exitValuePerApyUsd: number;
  vaultRateFloat: number;
  effectiveAnchorCr: number;
  anchorForExit: number;
  hedgeEnabled: boolean;
  hedgeRatio: number;
  hedgeRoundTripCostBps: number;
  strcFundingAnnualizedPct: number;
  apyNativeYieldPct: number;
  holdDays: number;
  bribeSharePct: number;
  maxBribeUsd: number;
  gasCostUsd: number;
}

interface OpenNetEvBreakdown {
  grossEdgeUsd: number;
  hedgeCostUsd: number;
  fundingCostUsd: number;
  borrowInterestUsd: number;
  yieldOffsetUsd: number;
  bribeUsd: number;
  netEvUsd: number;
}

function computeOpenNetEvBreakdown(
  p: OpenNetEvParams,
  trade: { totalLoanRaw: bigint; flashAmountLoanRaw: bigint; colOut18: bigint; postBorrowApyPct: number },
): OpenNetEvBreakdown {
  const totalUsd = (Number(trade.totalLoanRaw) / p.loanUnitNum) * p.loanTokenPriceUsd;
  const flashUsd = (Number(trade.flashAmountLoanRaw) / p.loanUnitNum) * p.loanTokenPriceUsd;
  const apyUnits = Number(trade.colOut18 / 10n ** 10n) / 1e8;
  const expectedExitUsd = apyUnits * p.exitValuePerApyUsd;
  const grossEdgeUsd = expectedExitUsd - totalUsd;

  // 对冲双边成本 + 负资金费成本
  const hedgeNotionalUsd = p.hedgeEnabled ? apyUnits * p.vaultRateFloat * p.effectiveAnchorCr * p.hedgeRatio : 0;
  const hedgeCostUsd = hedgeNotionalUsd * (p.hedgeRoundTripCostBps / 10_000);
  // 仅当资金费率为负（空头支付多头）时计为净成本，正资费不夸大预期
  const negFundingAnnual = Math.max(0, -p.strcFundingAnnualizedPct) / 100;
  const fundingCostUsd = hedgeNotionalUsd * negFundingAnnual * (p.holdDays / 365);

  // 开仓预算沿用 APY 按天线性分摊的保守上界，避免放宽极端高利率下的开仓条件。实际债务另按每秒利率计息。
  const borrowInterestUsd = flashUsd * (trade.postBorrowApyPct / 100) * (p.holdDays / 365);
  const yieldOffsetUsd = (apyUnits * p.vaultRateFloat * p.anchorForExit * p.loanTokenPriceUsd) * (p.apyNativeYieldPct / 100) * (p.holdDays / 365);

  const preBribeEv = grossEdgeUsd - hedgeCostUsd - borrowInterestUsd - fundingCostUsd + yieldOffsetUsd - p.gasCostUsd;
  const bribeUsd = preBribeEv > 0 && p.maxBribeUsd > 0
    ? Math.min(p.maxBribeUsd, preBribeEv * p.bribeSharePct)
    : 0;
  return { grossEdgeUsd, hedgeCostUsd, fundingCostUsd, borrowInterestUsd, yieldOffsetUsd, bribeUsd, netEvUsd: preBribeEv - bribeUsd };
}

export interface FlashLoopOpenNetEvInput {
  marketKey: FlashLoopMarketKey;
  totalLoanRaw: bigint;
  flashAmountLoanRaw: bigint;
  estimatedColOut18: bigint;
  vaultRate18: bigint;
  effectiveAnchorCr: number;
  targetExitCrRatioPct: number;
  currentBorrowApyPct: number;
  /** 供给或借款总额读不到时传 null：交易后利率按拐点陡峭倍数保守估算。 */
  morphoTotalSupplyLoanRaw: bigint | null;
  morphoTotalBorrowLoanRaw: bigint | null;
  gasCostUsd: number;
  loanTokenPriceUsd: number;
  hedgeEnabled: boolean;
  hedgeRatio: number;
  strcFundingAnnualizedPct: number;
  maxBribeUsd: number;
}

export const FLASH_LOOP_MIN_NET_EV_USD = 5;

/**
 * 不经 solveOptimalFlashLoopSize 定规模的自动开仓（外部报价重算、本地池数据缺失）用同一口径复核净期望收益，
 * 否则这些路径在高借款利率下没有任何利息约束。
 */
export function estimateFlashLoopOpenNetEv(input: FlashLoopOpenNetEvInput): { netEvUsd: number; postBorrowApyPct: number; minNetEvUsd: number } {
  const spec = getFlashLoopMarket(input.marketKey);
  const hedgeEnabled = spec.requiresStrcHedge && input.hedgeEnabled;
  const vaultRateFloat = Number(input.vaultRate18) / 1e18;
  const anchorForExit = input.marketKey === 'apyusd-apxusd' ? 1 : input.effectiveAnchorCr;
  const hasPoolTotals = input.morphoTotalSupplyLoanRaw !== null && input.morphoTotalBorrowLoanRaw !== null;
  const postBorrowApyPct = estimatePostTradeBorrowApyPct(
    input.currentBorrowApyPct,
    hasPoolTotals ? input.morphoTotalSupplyLoanRaw! : 0n,
    hasPoolTotals ? input.morphoTotalBorrowLoanRaw! : 0n,
    input.flashAmountLoanRaw,
  );
  const { netEvUsd } = computeOpenNetEvBreakdown(
    {
      loanUnitNum: Number(10n ** BigInt(spec.loanDecimals)),
      loanTokenPriceUsd: input.loanTokenPriceUsd,
      exitValuePerApyUsd: anchorForExit * vaultRateFloat * (input.targetExitCrRatioPct / 100) * input.loanTokenPriceUsd,
      vaultRateFloat,
      effectiveAnchorCr: input.effectiveAnchorCr,
      anchorForExit,
      hedgeEnabled,
      hedgeRatio: hedgeEnabled ? input.hedgeRatio : 0,
      hedgeRoundTripCostBps: hedgeEnabled ? 18 : 0,
      strcFundingAnnualizedPct: hedgeEnabled ? input.strcFundingAnnualizedPct : 0,
      apyNativeYieldPct: 8,
      holdDays: 3,
      bribeSharePct: 0.2,
      maxBribeUsd: Math.max(0, input.maxBribeUsd),
      gasCostUsd: input.gasCostUsd,
    },
    {
      totalLoanRaw: input.totalLoanRaw,
      flashAmountLoanRaw: input.flashAmountLoanRaw,
      colOut18: input.estimatedColOut18,
      postBorrowApyPct,
    },
  );
  return { netEvUsd, postBorrowApyPct, minNetEvUsd: FLASH_LOOP_MIN_NET_EV_USD };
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
  const minNetEvUsd = input.minNetEvUsd ?? FLASH_LOOP_MIN_NET_EV_USD;
  const minEquityLoanRaw = input.minEquityLoanRaw ?? (BigInt(FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min) * loanUnit);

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
    || minEquityLoanRaw < 0n
    || input.maxEquityLoanRaw < minEquityLoanRaw
    || input.morphoOraclePrice <= 0n
    || input.pools.vaultRate18 <= 0n
    || !Number.isFinite(loanTokenPriceUsd) || loanTokenPriceUsd <= 0
    || !Number.isFinite(maxLeverage) || maxLeverage <= 1 || maxLeverage > 10
    || !Number.isFinite(holdDays) || holdDays < 0 || holdDays > 365
    || !Number.isFinite(input.gasCostUsd) || input.gasCostUsd < 0
    || !Number.isFinite(input.minDiscountPct) || !Number.isFinite(input.maxDiscountPct)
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

  const reserve = input.debtRoundingReserveRaw ?? 0n;
  const existing = input.vaultCurrentCollateralApy18 === undefined ? undefined
    : { debtRaw: input.vaultCurrentDebtLoanRaw, collateral18: input.vaultCurrentCollateralApy18 };
  if (input.vaultCurrentDebtLoanRaw + reserve >= input.vaultMaxTotalDebtLoanRaw) {
    return empty('金库当前负债已达总债务上限', targetOracleLtvCapBps);
  }

  // 计算单笔允许的最大闪电贷额 F_hardCap（联合缓冲、总债、单笔债顶与 92% 利用率拐点护栏）
  const remainingDebt = input.vaultMaxTotalDebtLoanRaw - input.vaultCurrentDebtLoanRaw - reserve;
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
  if (input.morphoSingletonLoanBalanceRaw !== undefined) {
    if (input.morphoSingletonLoanBalanceRaw < 0n) {
      return empty('Morpho 单例合约代币余额参数无效', targetOracleLtvCapBps);
    }
    const singletonHalfCap = input.morphoSingletonLoanBalanceRaw / 2n;
    if (singletonHalfCap < flashHardCap) flashHardCap = singletonHalfCap;
  }
  const maxBorrowByLeverage = (input.maxEquityLoanRaw * BigInt(Math.floor((maxLeverage - 1) * 10_000))) / 10_000n;
  if (maxBorrowByLeverage < flashHardCap) flashHardCap = maxBorrowByLeverage;
  if (flashHardCap <= 0n) {
    return empty('受利用率/总债/杠杆硬顶约束，当前可用闪电贷额度为零', targetOracleLtvCapBps);
  }

  // 仅在本次求解内复用，同一个池对象在下一轮可能已更新余额或汇率。
  const prepared = new Map<CurveNgPoolState, ReturnType<typeof prepareCurvePool>>();
  const getDy: typeof curveStableSwapGetDy = (pool, i, j, dx) => {
    let state = prepared.get(pool);
    if (state === undefined) {
      state = prepareCurvePool(pool);
      prepared.set(pool, state);
    }
    return quotePreparedCurve(state, i, j, dx);
  };
  const quoteOpen = (amountInRaw: bigint) =>
    quoteApyPath({ marketKey, direction: 'open', amountInRaw, pools: input.pools }, getDy);

  // 探针预筛（1000 loanToken 单位，或更小值）
  const probeSize = loanUnit * 1_000n < input.maxEquityLoanRaw ? loanUnit * 1_000n : input.maxEquityLoanRaw;
  const probeQuote = quoteOpen(probeSize);
  if (!probeQuote.ok || probeQuote.expectedOutRaw <= 0n) {
    return empty(probeQuote.reason ?? '本地 0ms 数学预筛产出为零', targetOracleLtvCapBps);
  }
  const probeNav = computeApyFullNavMetrics({
    marketKey,
    loanAmountRaw: probeSize,
    apyAmountRaw18: probeQuote.expectedOutRaw,
    effectiveAnchorCr: input.effectiveAnchorCr,
    vaultRate18: input.pools.vaultRate18,
  });
  if (!probeNav.ok) return empty('本地 0ms 数学预筛净值计算失败', targetOracleLtvCapBps);
  if (compareApyDiscountPct(probeNav, input.maxDiscountPct) > 0) {
    return empty(`0ms 数学预筛折价 ${probeNav.discountPct.toFixed(2)}% 超过防接飞刀上限 ${input.maxDiscountPct}%`, targetOracleLtvCapBps);
  }
  if (compareApyDiscountPct(probeNav, input.minDiscountPct) < 0) {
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
  const evParams: OpenNetEvParams = {
    loanUnitNum,
    loanTokenPriceUsd,
    exitValuePerApyUsd,
    vaultRateFloat,
    effectiveAnchorCr: input.effectiveAnchorCr,
    anchorForExit,
    hedgeEnabled,
    hedgeRatio,
    hedgeRoundTripCostBps,
    strcFundingAnnualizedPct,
    apyNativeYieldPct,
    holdDays,
    bribeSharePct,
    maxBribeUsd,
    gasCostUsd: input.gasCostUsd,
  };

  const evaluateTotal = (totalLoanRaw: bigint): CandidateEval | null => {
    if (totalLoanRaw <= 0n) return null;
    const localQuote = quoteOpen(totalLoanRaw);
    if (!localQuote.ok || localQuote.expectedOutRaw <= 0n || !localQuote.subpath) return null;

    const nav = computeApyFullNavMetrics({
      marketKey,
      loanAmountRaw: totalLoanRaw,
      apyAmountRaw18: localQuote.expectedOutRaw,
      effectiveAnchorCr: input.effectiveAnchorCr,
      vaultRate18: input.pools.vaultRate18,
    });
    if (!nav.ok || compareApyDiscountPct(nav, input.minDiscountPct) < 0 || compareApyDiscountPct(nav, input.maxDiscountPct) > 0) {
      return null;
    }

    // 校验最坏滑点 minOut 下的链上边际 LTV 硬上限
    const minColOut18 = (localQuote.expectedOutRaw * slipFactorBps) / 10_000n;
    const maxFlashAtMinOut = maxFlashForCollateral(
      minColOut18, input.morphoOraclePrice, targetOracleLtvCapBps, input.vaultMaxLtvBps, existing, reserve,
    );
    const maxFlashAllowed = maxFlashAtMinOut < flashHardCap ? maxFlashAtMinOut : flashHardCap;
    if (maxFlashAllowed <= 0n) return null;

    // 满足 (E + F) <= E * maxLeverage => E >= ceil(X * 10000 / maxLeverageBps)
    const minEquityByLev = (totalLoanRaw * 10_000n + maxLeverageBps - 1n) / maxLeverageBps;
    const minEquityByFlash = totalLoanRaw > maxFlashAllowed ? totalLoanRaw - maxFlashAllowed : 0n;
    let minEquityRequired = minEquityByLev > minEquityByFlash ? minEquityByLev : minEquityByFlash;
    if (minEquityRequired < minEquityLoanRaw) minEquityRequired = minEquityLoanRaw;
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
    if (equityLoanRaw < minEquityLoanRaw) {
      return null;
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

    const { grossEdgeUsd, hedgeCostUsd, fundingCostUsd, borrowInterestUsd, yieldOffsetUsd, bribeUsd, netEvUsd } = computeOpenNetEvBreakdown(evParams, {
      totalLoanRaw,
      flashAmountLoanRaw,
      colOut18: localQuote.expectedOutRaw,
      postBorrowApyPct,
    });

    return {
      feasible: true,
      equityLoanRaw,
      flashAmountLoanRaw,
      totalLoanRaw,
      estimatedColOut18: localQuote.expectedOutRaw,
      subpath: localQuote.subpath,
      effectiveOracleLtvBps: morphoLtvBps(flashAmountLoanRaw, localQuote.expectedOutRaw, input.morphoOraclePrice),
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

  const minEquityFloor = minEquityLoanRaw > 0n ? minEquityLoanRaw : 1n;
  const preferred = input.preferredEquityLoanRaw < input.maxEquityLoanRaw
    ? input.preferredEquityLoanRaw : input.maxEquityLoanRaw;
  const minBaseEquity = preferred >= minEquityFloor ? preferred : minEquityFloor;
  // 存量抵押不足、LTV 上限较低（如美股休市 / 低 targetOracleLtvCapBps）或闪电贷硬顶低于本金 25% 时，
  // 可行窗口可能落在 [minBaseEquity + 1, 1.25 * minBaseEquity)，必须从最小正借款开始搜索，且下界严守 minEquityFloor + 1。
  const aboveVaultCap = existing && existing.debtRaw > maxBorrowForCollateral(
    existing.collateral18, input.morphoOraclePrice, input.vaultMaxLtvBps,
  );
  const lowLtvOrTightCap = targetOracleLtvCapBps < 2_500 || flashHardCap < (minBaseEquity / 4n);
  const minTotal = minBaseEquity + (aboveVaultCap || lowLtvOrTightCap || minBaseEquity < 4n ? 1n : minBaseEquity / 4n);
  const maxTotal = input.maxEquityLoanRaw + flashHardCap;
  const minFeasibleTotal = minEquityFloor + 1n;
  if (maxTotal < minFeasibleTotal) {
    return empty('可用本金与闪电贷额度不足以满足单笔最小自有本金下限', targetOracleLtvCapBps);
  }
  const searchLow = minTotal <= maxTotal ? minTotal : minFeasibleTotal;

  // 先粗扫 24 个区间锁定可行最高 EV 区间，再做 36 轮精细三分搜索。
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
  // 补充低杠杆 / 紧上限与小额区间探测点（避免大 span 粗网格跳过 [minBaseEquity+1, 1.25*minBaseEquity) 窗口）
  if (minBaseEquity > 0n) {
    for (const bps of [10_200n, 10_500n, 11_000n, 11_500n, 12_000n, 12_500n, 15_000n, 20_000n, 30_000n]) {
      const probe = (minBaseEquity * bps) / 10_000n;
      if (probe >= searchLow && probe <= maxTotal) consider(probe);
    }
    if (targetOracleLtvCapBps < 9_900) {
      const approxMaxTotalAtLowLtv = (input.maxEquityLoanRaw * 10_000n) / BigInt(Math.max(100, 10_000 - targetOracleLtvCapBps));
      const flashEst = approxMaxTotalAtLowLtv > input.maxEquityLoanRaw ? approxMaxTotalAtLowLtv - input.maxEquityLoanRaw : 0n;
      for (const frac of [50n, 75n, 90n, 95n, 99n]) {
        const probe = input.maxEquityLoanRaw + (flashEst * frac) / 100n;
        if (probe >= searchLow && probe <= maxTotal) consider(probe);
      }
    }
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
