// #195 Apyx 循环贷确定性金额不变量回归（离线纯数学，零 RPC/私库/账户访问）。
// 说明：docs/reviews/2026-12-11-apyx-vault-math.md 记载的一次性 10,000 组探针未在仓库留存生成器与种子；
// 本文件另建可追溯版本与固定种子的确定性样本集（不冒充原未归档输入），并用独立 BigInt 不等式核验所有可行解，
// 任一断言失败均输出可直接重放的最小 JSON 向量。
// CI 默认每个市场（6d USDC / 18d apxUSD）各跑 500 组（总耗时 <1s）；可通过 APYX_MATH_INVARIANT_SAMPLES=5000 扩展至每市场 5,000 组。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  computeSafeRepaySharesFromMinOut,
  solveOptimalFlashLoopSize,
  verifyDeLoopPostLtvInvariant,
  verifyQuotePostLtvAndDiscount,
  type CurveNgPoolState,
  type LocalCurveApyPoolBundle,
  type OptimalFlashLoopSizeInput,
  type OptimalFlashLoopSizeResult,
  type PostQuoteVerificationInput,
} from '../src/apyx/flash-loop-math.ts';
import {
  computeBuyPrice1e8,
  DEFAULT_FLASH_LOOP_MAX_LEVERAGE,
  DEFAULT_MAX_POST_UTILIZATION_BPS,
  FLASH_LOOP_CONFIG_BOUNDS,
  MORPHO_APY_USDC_LLTV_BPS,
  planFlashLoopSizing,
  type FlashLoopMarketKey,
  type FlashLoopSizingInput,
  type FlashLoopSizingPlan,
} from '../src/apyx/flash-loop-types.ts';

const SAMPLE_SUITE_VERSION = 'v1-2026-12-25';
const SEED_PLAN_6D = 0x1950_0106;
const SEED_PLAN_18D = 0x1950_0118;
const SEED_OPT_6D = 0x1950_0206;
const SEED_OPT_18D = 0x1950_0218;
const SEED_REQUOTE_6D = 0x1950_0306;
const SEED_REQUOTE_18D = 0x1950_0318;

const WAD = 10n ** 18n;
const ORACLE_SCALE = 10n ** 36n;
const BPS = 10_000n;
const CR_SCALE = 100_000_000n;

function parseSampleCount(): number {
  const raw = process.env.APYX_MATH_INVARIANT_SAMPLES;
  if (!raw) return 500;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 50_000) {
    throw new RangeError(`APYX_MATH_INVARIANT_SAMPLES 须为 1..50000 整数，收到 ${raw}`);
  }
  return n;
}

const SAMPLES_PER_MARKET = parseSampleCount();

/** 轻量确定性 PRNG（mulberry32），同一版本与种子在任意平台产生完全一致序列。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function randBigInt(rng: () => number, min: bigint, max: bigint): bigint {
  if (max <= min) return min;
  const span = max - min + 1n;
  // 构造 64-bit 均匀随机数（跨 2 次 32-bit 采样），避免 Number 53-bit 截断
  const hi = BigInt(Math.floor(rng() * 0x1_0000_0000));
  const lo = BigInt(Math.floor(rng() * 0x1_0000_0000));
  const r64 = (hi << 32n) | lo;
  return min + (r64 % span);
}

function toReplayJson(payload: unknown): string {
  return JSON.stringify(payload, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

function failWithReplay(meta: Record<string, unknown>, input: unknown, output: unknown, detail: string): never {
  assert.fail(`${detail}\n最小复现向量: ${toReplayJson({ version: SAMPLE_SUITE_VERSION, ...meta, input, output })}`);
}

// ============================================================================
// 独立 BigInt 整数不变量复算（严禁调用被测生产函数计算期望边界）
// ============================================================================

function indColValueRaw(col18: bigint, oraclePrice: bigint): bigint {
  return (col18 * oraclePrice) / ORACLE_SCALE;
}

function indMaxBorrowRaw(col18: bigint, oraclePrice: bigint, capBps: number): bigint {
  return (indColValueRaw(col18, oraclePrice) * BigInt(capBps)) / BPS;
}

function indRealAnchorLtvCapBps(
  marketKey: FlashLoopMarketKey,
  targetSafeLtvBps: number,
  cappedCr: number,
  effectiveAnchorCr: number,
  vaultMaxLtvBps: number,
): number {
  if (marketKey === 'apyusd-apxusd') {
    return Math.min(Math.floor(targetSafeLtvBps), Math.floor(vaultMaxLtvBps));
  }
  const capped1e8 = BigInt(Math.round(cappedCr * 1e8));
  const eff1e8 = BigInt(Math.round(effectiveAnchorCr * 1e8));
  const conservative1e8 = eff1e8 < capped1e8 ? eff1e8 : capped1e8;
  const adjusted = (BigInt(Math.floor(targetSafeLtvBps)) * conservative1e8) / capped1e8;
  const vaultMax = BigInt(Math.floor(vaultMaxLtvBps));
  return Number(adjusted < vaultMax ? adjusted : vaultMax);
}

function indDiscountCheck(params: {
  marketKey: FlashLoopMarketKey;
  loanDecimals: number;
  totalLoanRaw: bigint;
  col18: bigint;
  effectiveAnchorCr: number;
  vaultRate18: bigint;
  minDiscountPct: number;
  maxDiscountPct: number;
}): { meetsMin: boolean; withinMax: boolean } {
  const scale = 10n ** BigInt(26 - params.loanDecimals);
  const anchor1e8 = params.marketKey === 'apyusd-apxusd'
    ? CR_SCALE
    : BigInt(Math.round(params.effectiveAnchorCr * 1e8));
  const execVal = params.totalLoanRaw * scale * WAD;
  const navVal = params.col18 * anchor1e8 * params.vaultRate18;
  const minBps = BigInt(Math.round(params.minDiscountPct * 100));
  const maxBps = BigInt(Math.round(params.maxDiscountPct * 100));
  return {
    meetsMin: (navVal - execVal) * BPS >= minBps * navVal,
    withinMax: (navVal - execVal) * BPS <= maxBps * navVal,
  };
}

function indVerifyBuyPriceCeil(loanRaw: bigint, col18: bigint, loanDecimals: number, price1e8: bigint | null): string | null {
  if (loanRaw < 0n || col18 <= 0n || !Number.isInteger(loanDecimals) || loanDecimals < 0 || loanDecimals > 26) {
    return price1e8 === null ? null : `非法入参应返回 null，实得 ${String(price1e8)}`;
  }
  if (price1e8 === null) return '合法入参返回了 null';
  if (loanRaw === 0n) return price1e8 === 0n ? null : `零输入应返回 0n，实得 ${price1e8}`;
  const scale = 10n ** BigInt(26 - loanDecimals);
  const lhs = loanRaw * scale;
  if (price1e8 * col18 < lhs) return `向上取整买价低估：${price1e8} * ${col18} < ${lhs}`;
  if ((price1e8 - 1n) * col18 >= lhs) return `向上取整买价偏松超过 1 单位：(${price1e8} - 1) * ${col18} >= ${lhs}`;
  return null;
}

function indVerifyPlanInvariants(
  marketKey: FlashLoopMarketKey,
  input: FlashLoopSizingInput,
  plan: FlashLoopSizingPlan,
): string | null {
  if (!plan.ok) return null;
  const loanDecimals = input.loanDecimals ?? 6;
  const reserve = input.debtRoundingReserveRaw ?? 0n;
  const slipBps = BigInt(Math.floor(input.slippageMarginBps ?? 0));
  const maxLev = input.maxLeverage ?? DEFAULT_FLASH_LOOP_MAX_LEVERAGE;
  const maxPostUtilBps = input.maxPostUtilizationBps ?? DEFAULT_MAX_POST_UTILIZATION_BPS;
  const lltvBps = input.lltvBps ?? MORPHO_APY_USDC_LLTV_BPS;

  if (plan.equityUsdc6 !== input.equityUsdc6) return 'equityUsdc6 与输入不一致';
  if (plan.flashAmountUsdc6 <= 0n) return '成功方案 flashAmountUsdc6 须大于 0';
  if (plan.totalUsdc6 !== plan.equityUsdc6 + plan.flashAmountUsdc6) return 'totalUsdc6 !== equity + flash';

  const spot1e8 = BigInt(Math.round(input.spotApyPriceUsdc * 1e8));
  const colScale = 10n ** BigInt(26 - loanDecimals);
  const indEstOut = (plan.totalUsdc6 * colScale) / spot1e8;
  if (plan.estimatedApyOut18 !== indEstOut || indEstOut <= 0n) {
    return `estimatedApyOut18 不符独立整除：实得 ${plan.estimatedApyOut18}，预期 ${indEstOut}`;
  }

  const indCapBps = indRealAnchorLtvCapBps(
    marketKey,
    input.targetSafeLtvBps,
    input.cappedCr,
    input.effectiveAnchorCr,
    input.vaultMaxLtvBps,
  );
  if (plan.targetOracleLtvCapBps !== indCapBps) {
    return `targetOracleLtvCapBps 不符：实得 ${plan.targetOracleLtvCapBps}，预期 ${indCapBps}`;
  }

  const indMinOut = (plan.estimatedApyOut18 * (BPS - slipBps)) / BPS;
  const marginalCapAtMinOut = indMaxBorrowRaw(indMinOut, input.morphoOraclePrice24, indCapBps);
  if (plan.flashAmountUsdc6 + reserve > marginalCapAtMinOut) {
    return `最坏滑点边际债务越界：flash(${plan.flashAmountUsdc6}) + reserve(${reserve}) > ${marginalCapAtMinOut}`;
  }
  const vaultMarginalCapAtMinOut = indMaxBorrowRaw(indMinOut, input.morphoOraclePrice24, Math.floor(input.vaultMaxLtvBps));
  if (plan.flashAmountUsdc6 + reserve > vaultMarginalCapAtMinOut) {
    return `最坏滑点突破金库边际 LTV 硬顶：${plan.flashAmountUsdc6 + reserve} > ${vaultMarginalCapAtMinOut}`;
  }

  if (input.vaultCurrentCollateralApy18 !== undefined && input.vaultCurrentDebtUsdc6 > 0n) {
    const combinedCapAtMinOut = indMaxBorrowRaw(
      input.vaultCurrentCollateralApy18 + indMinOut,
      input.morphoOraclePrice24,
      Math.floor(input.vaultMaxLtvBps),
    );
    if (input.vaultCurrentDebtUsdc6 + plan.flashAmountUsdc6 + reserve > combinedCapAtMinOut) {
      return `合仓最坏滑点突破金库总 LTV 硬顶：${input.vaultCurrentDebtUsdc6 + plan.flashAmountUsdc6 + reserve} > ${combinedCapAtMinOut}`;
    }
  }

  if (plan.projectedDebtUsdc6 !== input.vaultCurrentDebtUsdc6 + plan.flashAmountUsdc6) {
    return 'projectedDebtUsdc6 与 currentDebt + flash 不符';
  }
  if (plan.projectedDebtUsdc6 + reserve > input.vaultMaxTotalDebtUsdc6) {
    return `总债务超上限：${plan.projectedDebtUsdc6 + reserve} > ${input.vaultMaxTotalDebtUsdc6}`;
  }
  if (input.maxDebtIncreasePerTxUsdc6 !== undefined && plan.flashAmountUsdc6 > input.maxDebtIncreasePerTxUsdc6) {
    return `单笔新增债务超上限：${plan.flashAmountUsdc6} > ${input.maxDebtIncreasePerTxUsdc6}`;
  }
  const bufCap = (input.morphoAvailableUsdc6 * BigInt(Math.round(input.morphoLiquidityBufferPct * 100))) / BPS;
  if (plan.flashAmountUsdc6 > bufCap) {
    return `突破 Morpho 流动性缓冲上限：${plan.flashAmountUsdc6} > ${bufCap}`;
  }
  if (input.morphoSingletonLoanBalanceRaw !== undefined && plan.flashAmountUsdc6 > input.morphoSingletonLoanBalanceRaw / 2n) {
    return `突破 Morpho 单例余额一半上限：${plan.flashAmountUsdc6} > ${input.morphoSingletonLoanBalanceRaw / 2n}`;
  }
  if (input.morphoTotalSupplyUsdc6 !== undefined && input.morphoTotalBorrowUsdc6 !== undefined) {
    const postBorrow = input.morphoTotalBorrowUsdc6 + plan.flashAmountUsdc6;
    if (postBorrow * BPS > input.morphoTotalSupplyUsdc6 * BigInt(maxPostUtilBps)) {
      return `交易后利用率突破 ${maxPostUtilBps} bps`;
    }
  }
  const maxFlashLev = (input.equityUsdc6 * BigInt(Math.floor((maxLev - 1) * 10_000))) / BPS;
  if (plan.flashAmountUsdc6 > maxFlashLev) {
    return `突破最大杠杆上限：${plan.flashAmountUsdc6} > ${maxFlashLev}`;
  }
  if (plan.effectiveOracleLtvBps > indCapBps) {
    return `effectiveOracleLtvBps(${plan.effectiveOracleLtvBps}) > cap(${indCapBps})`;
  }

  // 健康因子按清算额度向下取整与金库 getPositionState 保持一致
  const hfCol = input.vaultCurrentCollateralApy18 !== undefined
    ? input.vaultCurrentCollateralApy18 + plan.estimatedApyOut18
    : plan.estimatedApyOut18;
  const hfDebt = input.vaultCurrentCollateralApy18 !== undefined
    ? plan.projectedDebtUsdc6
    : plan.flashAmountUsdc6;
  const indMaxLltv = indMaxBorrowRaw(hfCol, input.morphoOraclePrice24, lltvBps);
  const indHf = Number((indMaxLltv * BPS) / hfDebt) / 10_000;
  if (plan.projectedHf !== indHf || !Number.isFinite(plan.projectedHf)) {
    return `projectedHf 不符：实得 ${String(plan.projectedHf)}，预期 ${indHf}`;
  }

  if (input.maxDiscountPct !== undefined) {
    const anchorCr1e8 = BigInt(Math.round(input.effectiveAnchorCr * 1e8));
    const anchorNav = anchorCr1e8 * input.vaultRate18;
    const spotVal = spot1e8 * WAD;
    if (anchorNav > 0n && spotVal < anchorNav) {
      const maxDiscBps = BigInt(Math.round(input.maxDiscountPct * 100));
      if ((anchorNav - spotVal) * BPS > maxDiscBps * anchorNav) {
        return `超过防接飞刀 maxDiscountPct(${input.maxDiscountPct}%) 却返回 ok=true`;
      }
    }
  }

  return null;
}

function indVerifyOptimalInvariants(
  input: OptimalFlashLoopSizeInput,
  res: OptimalFlashLoopSizeResult,
): string | null {
  if (!res.ok) return null;
  const marketKey = input.marketKey ?? 'apyusd-usdc';
  const loanDecimals = marketKey === 'apyusd-apxusd' ? 18 : 6;
  const loanUnit = 10n ** BigInt(loanDecimals);
  const reserve = input.debtRoundingReserveRaw ?? 0n;
  const maxLev = input.maxLeverage ?? DEFAULT_FLASH_LOOP_MAX_LEVERAGE;
  const maxPostUtilBps = input.maxPostUtilizationBps ?? DEFAULT_MAX_POST_UTILIZATION_BPS;
  const minNetEvUsd = input.minNetEvUsd ?? 5;
  const minEquity = input.minEquityLoanRaw ?? (BigInt(FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc.min) * loanUnit);

  if (res.equityLoanRaw < minEquity || res.equityLoanRaw > input.maxEquityLoanRaw) {
    return `equityLoanRaw(${res.equityLoanRaw}) 超出 [${minEquity}, ${input.maxEquityLoanRaw}]`;
  }
  if (res.flashAmountLoanRaw <= 0n || res.totalLoanRaw !== res.equityLoanRaw + res.flashAmountLoanRaw) {
    return 'flashAmountLoanRaw <= 0 或 totalLoanRaw !== equity + flash';
  }
  if (res.totalLoanRaw * BPS > res.equityLoanRaw * BigInt(Math.floor(maxLev * 10_000))) {
    return `总杠杆突破 ${maxLev}x`;
  }
  if (input.vaultCurrentDebtLoanRaw + res.flashAmountLoanRaw + reserve > input.vaultMaxTotalDebtLoanRaw) {
    return `总债务超上限：${input.vaultCurrentDebtLoanRaw + res.flashAmountLoanRaw + reserve} > ${input.vaultMaxTotalDebtLoanRaw}`;
  }
  if (input.maxDebtIncreasePerTxLoanRaw !== undefined && res.flashAmountLoanRaw > input.maxDebtIncreasePerTxLoanRaw) {
    return `单笔债增超上限：${res.flashAmountLoanRaw} > ${input.maxDebtIncreasePerTxLoanRaw}`;
  }
  const bufCap = (input.morphoAvailableLoanRaw * BigInt(Math.round(input.morphoLiquidityBufferPct * 100))) / BPS;
  if (res.flashAmountLoanRaw > bufCap) {
    return `突破流动性缓冲上限：${res.flashAmountLoanRaw} > ${bufCap}`;
  }
  if (input.morphoSingletonLoanBalanceRaw !== undefined && res.flashAmountLoanRaw > input.morphoSingletonLoanBalanceRaw / 2n) {
    return `突破单例余额一半上限：${res.flashAmountLoanRaw} > ${input.morphoSingletonLoanBalanceRaw / 2n}`;
  }
  if ((input.morphoTotalBorrowLoanRaw + res.flashAmountLoanRaw) * BPS > input.morphoTotalSupplyLoanRaw * BigInt(maxPostUtilBps)) {
    return `交易后利用率突破 ${maxPostUtilBps} bps`;
  }

  const indCapBps = indRealAnchorLtvCapBps(
    marketKey,
    input.targetSafeLtvBps,
    input.cappedCr,
    input.effectiveAnchorCr,
    input.vaultMaxLtvBps,
  );
  const slipBps = BigInt(Math.max(0, Math.min(9_999, Math.floor(input.maxSlippageBps))));
  const indMinOut = (res.estimatedColOut18 * (BPS - slipBps)) / BPS;
  const margCap = indMaxBorrowRaw(indMinOut, input.morphoOraclePrice, indCapBps);
  if (res.flashAmountLoanRaw + reserve > margCap) {
    return `最优解最坏滑点边际 LTV 越界：${res.flashAmountLoanRaw + reserve} > ${margCap}`;
  }
  if (input.vaultCurrentCollateralApy18 !== undefined && input.vaultCurrentDebtLoanRaw > 0n) {
    const combCap = indMaxBorrowRaw(
      input.vaultCurrentCollateralApy18 + indMinOut,
      input.morphoOraclePrice,
      Math.floor(input.vaultMaxLtvBps),
    );
    if (input.vaultCurrentDebtLoanRaw + res.flashAmountLoanRaw + reserve > combCap) {
      return `最优解合仓最坏滑点 LTV 越界：${input.vaultCurrentDebtLoanRaw + res.flashAmountLoanRaw + reserve} > ${combCap}`;
    }
  }

  const disc = indDiscountCheck({
    marketKey,
    loanDecimals,
    totalLoanRaw: res.totalLoanRaw,
    col18: res.estimatedColOut18,
    effectiveAnchorCr: input.effectiveAnchorCr,
    vaultRate18: input.pools.vaultRate18,
    minDiscountPct: input.minDiscountPct,
    maxDiscountPct: input.maxDiscountPct,
  });
  if (!disc.meetsMin) return `最优解折价低于 minDiscountPct(${input.minDiscountPct}%)`;
  if (!disc.withinMax) return `最优解折价高于 maxDiscountPct(${input.maxDiscountPct}%)`;

  if (!Number.isFinite(res.netEvUsd) || res.netEvUsd < minNetEvUsd) {
    return `netEvUsd(${res.netEvUsd}) < minNetEvUsd(${minNetEvUsd})`;
  }

  const buyPriceErr = indVerifyBuyPriceCeil(
    res.totalLoanRaw,
    indMinOut,
    loanDecimals,
    computeBuyPrice1e8(res.totalLoanRaw, indMinOut, loanDecimals),
  );
  if (buyPriceErr) return `computeBuyPrice1e8 校核失败：${buyPriceErr}`;

  return null;
}

function indExpectedPostQuote(input: PostQuoteVerificationInput): {
  ltvOkAtExpected: boolean;
  ltvOkAtMinOut: boolean;
  discountOk: boolean;
  ok: boolean;
  recommendedFlashLoanRaw: bigint;
} {
  const marketKey = input.marketKey ?? 'apyusd-usdc';
  const loanDecimals = marketKey === 'apyusd-apxusd' ? 18 : 6;
  const totalLoanRaw = input.equityLoanRaw + input.flashAmountLoanRaw;
  const capBps = Math.min(Math.floor(input.targetOracleLtvCapBps), Math.floor(input.vaultMaxLtvBps));
  const vaultCapBps = Math.floor(input.vaultMaxLtvBps);
  const reserve = input.debtRoundingReserveRaw ?? 0n;

  const limitAt = (col18: bigint): bigint => {
    let lim = indMaxBorrowRaw(col18, input.morphoOraclePrice, capBps);
    if (input.existing && input.existing.debtRaw > 0n) {
      const comb = indMaxBorrowRaw(input.existing.collateral18 + col18, input.morphoOraclePrice, vaultCapBps);
      const rem = comb - input.existing.debtRaw;
      if (rem < lim) lim = rem;
    }
    return lim > reserve && reserve >= 0n ? lim - reserve : 0n;
  };
  const maxExp = limitAt(input.expectedColOut18);
  const maxMin = limitAt(input.minColOut18);
  const ltvOkAtExpected = input.flashAmountLoanRaw <= maxExp;
  const ltvOkAtMinOut = input.flashAmountLoanRaw <= maxMin;
  const recommendedFlashLoanRaw = input.flashAmountLoanRaw <= maxMin ? input.flashAmountLoanRaw : maxMin;

  const worstCol = input.minColOut18 < input.expectedColOut18 ? input.minColOut18 : input.expectedColOut18;
  const minChk = indDiscountCheck({
    marketKey,
    loanDecimals,
    totalLoanRaw,
    col18: worstCol,
    effectiveAnchorCr: input.effectiveAnchorCr,
    vaultRate18: input.vaultRate18,
    minDiscountPct: input.minDiscountPct,
    maxDiscountPct: input.maxDiscountPct,
  });
  const maxChk = indDiscountCheck({
    marketKey,
    loanDecimals,
    totalLoanRaw,
    col18: input.expectedColOut18,
    effectiveAnchorCr: input.effectiveAnchorCr,
    vaultRate18: input.vaultRate18,
    minDiscountPct: input.minDiscountPct,
    maxDiscountPct: input.maxDiscountPct,
  });
  const discountOk = minChk.meetsMin && maxChk.withinMax;
  return {
    ltvOkAtExpected,
    ltvOkAtMinOut,
    discountOk,
    ok: discountOk && ltvOkAtExpected && ltvOkAtMinOut,
    recommendedFlashLoanRaw,
  };
}

// ============================================================================
// 确定性样本生成器（6d USDC 与 18d apxUSD）
// ============================================================================

function generatePlanSample(rng: () => number, marketKey: FlashLoopMarketKey, index: number): {
  input: FlashLoopSizingInput;
  existingOverCap: boolean;
  smallEquity: boolean;
} {
  const loanDecimals = marketKey === 'apyusd-apxusd' ? 18 : 6;
  const unit = 10n ** BigInt(loanDecimals);

  // 非整数 18 位净值汇率（例如 1.031284... ~ 1.689412...）
  const vaultRate18 = WAD + randBigInt(rng, 31_284_911_000_000_000n, 689_412_345_678_901_234n);
  const cappedCr = marketKey === 'apyusd-apxusd' ? 1 : randInt(rng, 75_000_000, 100_000_000) / 1e8;
  // 含盘中正常、休市 STRC 下跌压缩锚与上涨（effective > capped）场景
  const crDeltaBps = randInt(rng, -1_200, 300);
  const effectiveAnchorCr = marketKey === 'apyusd-apxusd'
    ? 1
    : Math.max(0.2, Math.min(1.0, Math.round(cappedCr * (10_000 + crDeltaBps) * 1e4) / 1e8));

  // Morpho oracle.price() = anchorNav * 10^(36 + loanDecimals - 18)（附带 ±1.5% 喂价微小偏移）
  const oracleNavFloat = (marketKey === 'apyusd-apxusd' ? 1 : cappedCr) * (Number(vaultRate18) / 1e18);
  const oracleJitterBps = randInt(rng, -150, 150);
  const oracleScaled1e8 = BigInt(Math.max(10_000_000, Math.round(oracleNavFloat * (10_000 + oracleJitterBps) * 1e4)));
  const morphoOraclePrice24 = oracleScaled1e8 * (10n ** BigInt(10 + loanDecimals));

  // 现货买入折价：覆盖正常 4%..18% 以及偶发 >25% 防接飞刀拒单样本
  const spotDiscountBps = index % 17 === 0 ? randInt(rng, 2_600, 4_500) : randInt(rng, 250, 1_900);
  const effNavFloat = (marketKey === 'apyusd-apxusd' ? 1 : effectiveAnchorCr) * (Number(vaultRate18) / 1e18);
  const spotApyPriceUsdc = Math.max(0.05, Math.round(effNavFloat * (10_000 - spotDiscountBps) * 1e4) / 1e8);

  const smallEquity = index % 5 === 0;
  const equityWhole = smallEquity ? randBigInt(rng, 5n, 250n) : randBigInt(rng, 250n, 25_000n);
  const equityFrac = randBigInt(rng, 0n, unit - 1n);
  const equityUsdc6 = equityWhole * unit + equityFrac;

  const vaultMaxLtvBps = randInt(rng, 5_500, 7_800);
  const targetSafeLtvBps = randInt(rng, 4_500, 7_800);
  const slippageMarginBps = randInt(rng, 0, 500);
  const maxLeverage = randInt(rng, 20, 60) / 10;
  const debtRoundingReserveRaw = BigInt(randInt(rng, 0, 5));

  // 存量仓位：25% 故意构造存量超线（含可小额修复与重度超线拒单），25% 正常存量，50% 空仓
  let vaultCurrentCollateralApy18: bigint | undefined;
  let vaultCurrentDebtUsdc6 = 0n;
  let existingOverCap = false;
  if (index % 4 === 1) {
    vaultCurrentCollateralApy18 = randBigInt(rng, 2_000n, 30_000n) * WAD + randBigInt(rng, 0n, WAD - 1n);
    const maxAtVault = indMaxBorrowRaw(vaultCurrentCollateralApy18, morphoOraclePrice24, vaultMaxLtvBps);
    // 半数轻微超线（可由本笔新增抵押补平回到上限内），半数大幅超线（须拒绝）
    const overBps = index % 8 === 1 ? randInt(rng, 5, 180) : randInt(rng, 600, 1_500);
    vaultCurrentDebtUsdc6 = maxAtVault + (maxAtVault * BigInt(overBps)) / BPS + 1n;
    existingOverCap = true;
  } else if (index % 4 === 2) {
    vaultCurrentCollateralApy18 = randBigInt(rng, 1_000n, 20_000n) * WAD;
    const maxAtVault = indMaxBorrowRaw(vaultCurrentCollateralApy18, morphoOraclePrice24, vaultMaxLtvBps);
    vaultCurrentDebtUsdc6 = (maxAtVault * BigInt(randInt(rng, 3_000, 9_500))) / BPS;
  }

  // 约束上限：交替制造总债/单笔债增/利用率/单例/缓冲紧边界与宽松边界
  const debtHeadroom = index % 11 === 0
    ? randBigInt(rng, 0n, 50n * unit)
    : randBigInt(rng, 200n * unit, 120_000n * unit);
  const vaultMaxTotalDebtUsdc6 = vaultCurrentDebtUsdc6 + debtHeadroom;
  const morphoTotalSupplyUsdc6 = randBigInt(rng, 50_000n, 800_000n) * unit;
  const utilBps = index % 13 === 0 ? randInt(rng, 9_150, 9_400) : randInt(rng, 4_000, 9_100);
  const morphoTotalBorrowUsdc6 = (morphoTotalSupplyUsdc6 * BigInt(utilBps)) / BPS;
  const morphoAvailableUsdc6 = morphoTotalSupplyUsdc6 > morphoTotalBorrowUsdc6
    ? morphoTotalSupplyUsdc6 - morphoTotalBorrowUsdc6
    : 0n;
  const morphoLiquidityBufferPct = randInt(rng, 50, 95);
  const maxDebtIncreasePerTxUsdc6 = index % 3 === 0 ? randBigInt(rng, 100n, 40_000n) * unit : undefined;
  const morphoSingletonLoanBalanceRaw = index % 3 === 1 ? randBigInt(rng, 500n, 150_000n) * unit : undefined;

  return {
    existingOverCap,
    smallEquity,
    input: {
      equityUsdc6,
      effectiveAnchorCr,
      cappedCr,
      vaultRate18,
      morphoOraclePrice24,
      spotApyPriceUsdc,
      targetSafeLtvBps,
      vaultMaxLtvBps,
      vaultCurrentDebtUsdc6,
      vaultMaxTotalDebtUsdc6,
      morphoAvailableUsdc6,
      morphoLiquidityBufferPct,
      ...(vaultCurrentCollateralApy18 !== undefined ? { vaultCurrentCollateralApy18 } : {}),
      debtRoundingReserveRaw,
      lltvBps: MORPHO_APY_USDC_LLTV_BPS,
      maxLeverage,
      maxDiscountPct: 25,
      loanDecimals,
      morphoTotalSupplyUsdc6,
      morphoTotalBorrowUsdc6,
      maxPostUtilizationBps: DEFAULT_MAX_POST_UTILIZATION_BPS,
      ...(maxDebtIncreasePerTxUsdc6 !== undefined ? { maxDebtIncreasePerTxUsdc6 } : {}),
      ...(morphoSingletonLoanBalanceRaw !== undefined ? { morphoSingletonLoanBalanceRaw } : {}),
      slippageMarginBps,
    },
  };
}

function generateOptimalSample(rng: () => number, marketKey: FlashLoopMarketKey, index: number): {
  input: OptimalFlashLoopSizeInput;
  existingOverCap: boolean;
} {
  const loanDecimals = marketKey === 'apyusd-apxusd' ? 18 : 6;
  const unit = 10n ** BigInt(loanDecimals);
  const vaultRate18 = WAD + randBigInt(rng, 45_123_456_789_012_345n, 585_987_654_321_098_765n);
  const cappedCr = marketKey === 'apyusd-apxusd' ? 0.91234567 : randInt(rng, 82_000_000, 100_000_000) / 1e8;
  const effectiveAnchorCr = marketKey === 'apyusd-apxusd'
    ? 0.87654321
    : Math.max(0.5, Math.min(cappedCr, cappedCr * (10_000 - randInt(rng, 0, 800)) / 10_000));

  // 构造失衡 Curve StableSwap-NG 池（保证有足够折价区间与偶发无解/飞刀样本）
  const scale = BigInt(randInt(rng, 4, 25));
  const fallingKnife = index % 19 === 0;
  const noDiscount = index % 17 === 0;
  const apxUsdcPool: CurveNgPoolState = noDiscount
    ? {
        amp: 200n,
        fee: 4_000_000n,
        offpegFeeMultiplier: 20_000_000_000n,
        balances: [500_000n * scale * WAD, 500_000n * scale * 1_000_000n],
        rates: [WAD, 10n ** 30n],
      }
    : fallingKnife
      ? {
          amp: 15n,
          fee: 4_000_000n,
          offpegFeeMultiplier: 20_000_000_000n,
          balances: [2_200_000n * scale * WAD, 110_000n * scale * 1_000_000n],
          rates: [WAD, 10n ** 30n],
        }
      : {
          amp: BigInt(randInt(rng, 16, 35)),
          fee: 4_000_000n,
          offpegFeeMultiplier: 20_000_000_000n,
          balances: [BigInt(randInt(rng, 1_300_000, 1_850_000)) * scale * WAD, BigInt(randInt(rng, 260_000, 420_000)) * scale * 1_000_000n],
          rates: [WAD, 10n ** 30n],
        };

  const apyApxImbalanced = marketKey === 'apyusd-apxusd' && !noDiscount;
  const apyApxPool: CurveNgPoolState = apyApxImbalanced
    ? {
        amp: BigInt(randInt(rng, 18, 40)),
        fee: 4_000_000n,
        offpegFeeMultiplier: 20_000_000_000n,
        balances: [
          BigInt(randInt(rng, 1_100_000, 1_750_000)) * scale * WAD,
          BigInt(randInt(rng, 320_000, 560_000)) * scale * WAD,
        ],
        rates: [vaultRate18, WAD],
      }
    : {
        amp: 100n,
        fee: 4_000_000n,
        offpegFeeMultiplier: 20_000_000_000n,
        balances: [450_000n * scale * WAD, 450_000n * scale * WAD],
        rates: [vaultRate18, WAD],
      };

  const pools: LocalCurveApyPoolBundle = {
    ...(marketKey === 'apyusd-usdc' ? { apxUsdcPool } : {}),
    apyApxPool,
    vaultRate18,
  };

  const oracleNavFloat = (marketKey === 'apyusd-apxusd' ? 1 : cappedCr) * (Number(vaultRate18) / 1e18);
  const morphoOraclePrice = BigInt(Math.round(oracleNavFloat * 1e8)) * (10n ** BigInt(10 + loanDecimals));
  const vaultMaxLtvBps = randInt(rng, 6_000, 7_600);
  const targetSafeLtvBps = randInt(rng, 5_000, 7_500);
  const preferredEquityLoanRaw = randBigInt(rng, 500n, 4_000n) * unit;
  const maxEquityLoanRaw = preferredEquityLoanRaw + randBigInt(rng, 0n, 6_000n) * unit;
  const debtRoundingReserveRaw = BigInt(randInt(rng, 0, 3));

  let vaultCurrentCollateralApy18: bigint | undefined;
  let vaultCurrentDebtLoanRaw = 0n;
  let existingOverCap = false;
  if (index % 5 === 1) {
    vaultCurrentCollateralApy18 = randBigInt(rng, 2_000n, 15_000n) * WAD;
    const maxAtVault = indMaxBorrowRaw(vaultCurrentCollateralApy18, morphoOraclePrice, vaultMaxLtvBps);
    const overBps = randInt(rng, 5, 140);
    vaultCurrentDebtLoanRaw = maxAtVault + (maxAtVault * BigInt(overBps)) / BPS + 1n;
    existingOverCap = true;
  }

  const vaultMaxTotalDebtLoanRaw = vaultCurrentDebtLoanRaw + randBigInt(rng, 1_500n, 60_000n) * unit;
  const morphoTotalSupplyLoanRaw = randBigInt(rng, 100_000n, 800_000n) * unit;
  const utilBps = index % 13 === 0 ? randInt(rng, 9_190, 9_350) : randInt(rng, 5_000, 9_000);
  const morphoTotalBorrowLoanRaw = (morphoTotalSupplyLoanRaw * BigInt(utilBps)) / BPS;
  const morphoAvailableLoanRaw = morphoTotalSupplyLoanRaw > morphoTotalBorrowLoanRaw
    ? morphoTotalSupplyLoanRaw - morphoTotalBorrowLoanRaw
    : 0n;

  const minDiscountPct = marketKey === 'apyusd-apxusd' ? 3.5 : 8.0;
  return {
    existingOverCap,
    input: {
      marketKey,
      pools,
      effectiveAnchorCr,
      cappedCr,
      morphoOraclePrice,
      targetSafeLtvBps,
      vaultMaxLtvBps,
      preferredEquityLoanRaw,
      maxEquityLoanRaw,
      vaultCurrentDebtLoanRaw,
      ...(vaultCurrentCollateralApy18 !== undefined ? { vaultCurrentCollateralApy18 } : {}),
      debtRoundingReserveRaw,
      vaultMaxTotalDebtLoanRaw,
      maxDebtIncreasePerTxLoanRaw: index % 3 === 0 ? randBigInt(rng, 1_000n, 30_000n) * unit : undefined,
      morphoSingletonLoanBalanceRaw: index % 3 === 1 ? randBigInt(rng, 2_000n, 100_000n) * unit : undefined,
      morphoAvailableLoanRaw,
      morphoTotalSupplyLoanRaw,
      morphoTotalBorrowLoanRaw,
      morphoLiquidityBufferPct: randInt(rng, 60, 95),
      maxPostUtilizationBps: DEFAULT_MAX_POST_UTILIZATION_BPS,
      currentBorrowApyPct: randInt(rng, 3, 28),
      targetExitCrRatioPct: marketKey === 'apyusd-apxusd' ? 98.5 : 97.5,
      minDiscountPct,
      maxDiscountPct: 30,
      maxSlippageBps: randInt(rng, 10, 250),
      maxLeverage: randInt(rng, 25, 50) / 10,
      hedgeEnabled: marketKey === 'apyusd-usdc',
      hedgeRatio: 0.8,
      strcFundingAnnualizedPct: randInt(rng, -25, 15),
      gasCostUsd: randInt(rng, 5, 30),
      minNetEvUsd: 5,
    },
  };
}

// ============================================================================
// 测试用例
// ============================================================================

test('#195 确定性生成器：同一版本与种子输出完全一致的输入摘要，不同种子摘要不同', () => {
  const digest = (seed: number, marketKey: FlashLoopMarketKey, count: number): string => {
    const rng = mulberry32(seed);
    const h = createHash('sha256').update(`${SAMPLE_SUITE_VERSION}:${marketKey}:${seed}:${count}:`);
    for (let i = 0; i < count; i++) {
      h.update(toReplayJson(generatePlanSample(rng, marketKey, i).input));
    }
    return h.digest('hex');
  };
  const d6a = digest(SEED_PLAN_6D, 'apyusd-usdc', 50);
  const d6b = digest(SEED_PLAN_6D, 'apyusd-usdc', 50);
  const d6Other = digest(SEED_PLAN_6D + 1, 'apyusd-usdc', 50);
  const d18a = digest(SEED_PLAN_18D, 'apyusd-apxusd', 50);
  const d18b = digest(SEED_PLAN_18D, 'apyusd-apxusd', 50);
  assert.equal(d6a, d6b);
  assert.equal(d18a, d18b);
  assert.notEqual(d6a, d6Other);
  assert.notEqual(d6a, d18a);
});

test(`#195 planFlashLoopSizing 确定性不变量（6d USDC & 18d apxUSD 各 ${SAMPLES_PER_MARKET} 组）`, () => {
  for (const [marketKey, seed] of [['apyusd-usdc', SEED_PLAN_6D], ['apyusd-apxusd', SEED_PLAN_18D]] as const) {
    const rng = mulberry32(seed);
    let succeeded = 0;
    let rejected = 0;
    let overCapRepaired = 0;
    let smallEquityOk = 0;

    for (let i = 0; i < SAMPLES_PER_MARKET; i++) {
      const sample = generatePlanSample(rng, marketKey, i);
      const plan = planFlashLoopSizing(sample.input);
      if (plan.ok) {
        succeeded++;
        if (sample.existingOverCap) overCapRepaired++;
        if (sample.smallEquity) smallEquityOk++;
        const err = indVerifyPlanInvariants(marketKey, sample.input, plan);
        if (err) failWithReplay({ kind: 'planFlashLoopSizing', marketKey, seed, sampleIndex: i }, sample.input, plan, err);

        // 与 verifyQuotePostLtvAndDiscount 及 computeBuyPrice1e8 交叉核对
        const loanDecimals = sample.input.loanDecimals ?? 6;
        const slipBps = BigInt(Math.floor(sample.input.slippageMarginBps ?? 0));
        const minOut = (plan.estimatedApyOut18 * (BPS - slipBps)) / BPS;
        const post = verifyQuotePostLtvAndDiscount({
          marketKey,
          ...(sample.input.vaultCurrentCollateralApy18 !== undefined
            ? { existing: { collateral18: sample.input.vaultCurrentCollateralApy18, debtRaw: sample.input.vaultCurrentDebtUsdc6 } }
            : {}),
          debtRoundingReserveRaw: sample.input.debtRoundingReserveRaw,
          equityLoanRaw: plan.equityUsdc6,
          flashAmountLoanRaw: plan.flashAmountUsdc6,
          expectedColOut18: plan.estimatedApyOut18,
          minColOut18: minOut,
          morphoOraclePrice: sample.input.morphoOraclePrice24,
          targetOracleLtvCapBps: plan.targetOracleLtvCapBps,
          vaultMaxLtvBps: sample.input.vaultMaxLtvBps,
          effectiveAnchorCr: sample.input.effectiveAnchorCr,
          vaultRate18: sample.input.vaultRate18,
          minDiscountPct: 0,
          maxDiscountPct: 94,
        });
        if (!post.ltvOkAtExpected || !post.ltvOkAtMinOut) {
          failWithReplay(
            { kind: 'plan-vs-postCheck', marketKey, seed, sampleIndex: i },
            sample.input,
            { plan, post },
            'planFlashLoopSizing 成功方案未通过 verifyQuotePostLtvAndDiscount LTV 复核',
          );
        }
        const priceErr = indVerifyBuyPriceCeil(
          plan.totalUsdc6,
          minOut,
          loanDecimals,
          computeBuyPrice1e8(plan.totalUsdc6, minOut, loanDecimals),
        );
        if (priceErr) {
          failWithReplay({ kind: 'plan-buyPrice', marketKey, seed, sampleIndex: i }, sample.input, plan, priceErr);
        }
      } else {
        rejected++;
      }
    }

    assert.ok(succeeded > 0, `${marketKey} 应覆盖成功样本，实得 ${succeeded}`);
    assert.ok(rejected > 0, `${marketKey} 应覆盖拒绝样本，实得 ${rejected}`);
    assert.ok(overCapRepaired > 0, `${marketKey} 应覆盖存量超线小额修复样本，实得 ${overCapRepaired}`);
    assert.ok(smallEquityOk > 0, `${marketKey} 应覆盖小额本金样本，实得 ${smallEquityOk}`);
  }
});

test(`#195 solveOptimalFlashLoopSize 确定性不变量（6d USDC & 18d apxUSD 各 ${SAMPLES_PER_MARKET} 组）`, () => {
  for (const [marketKey, seed] of [['apyusd-usdc', SEED_OPT_6D], ['apyusd-apxusd', SEED_OPT_18D]] as const) {
    const rng = mulberry32(seed);
    let succeeded = 0;
    let rejected = 0;
    let overCapRepaired = 0;

    for (let i = 0; i < SAMPLES_PER_MARKET; i++) {
      const sample = generateOptimalSample(rng, marketKey, i);
      const res = solveOptimalFlashLoopSize(sample.input);
      if (res.ok) {
        succeeded++;
        if (sample.existingOverCap) overCapRepaired++;
        const err = indVerifyOptimalInvariants(sample.input, res);
        if (err) failWithReplay({ kind: 'solveOptimalFlashLoopSize', marketKey, seed, sampleIndex: i }, sample.input, res, err);
      } else {
        rejected++;
      }
    }

    assert.ok(succeeded > 0, `${marketKey} solveOptimal 应覆盖成功样本，实得 ${succeeded}`);
    assert.ok(rejected > 0, `${marketKey} solveOptimal 应覆盖拒绝样本，实得 ${rejected}`);
    assert.ok(overCapRepaired > 0, `${marketKey} solveOptimal 应覆盖存量超线小额修复样本，实得 ${overCapRepaired}`);
  }
});

test(`#195 报价重算（对齐 pricing-gates）与相邻 1 wei / verifyQuotePostLtvAndDiscount / computeBuyPrice1e8 / 减仓边界（各 ${SAMPLES_PER_MARKET} 组）`, () => {
  for (const [marketKey, seed] of [['apyusd-usdc', SEED_REQUOTE_6D], ['apyusd-apxusd', SEED_REQUOTE_18D]] as const) {
    const loanDecimals = marketKey === 'apyusd-apxusd' ? 18 : 6;
    const rng = mulberry32(seed);
    let requoted = 0;
    let converged = 0;

    for (let i = 0; i < SAMPLES_PER_MARKET; i++) {
      const sample = generatePlanSample(rng, marketKey, i);
      const basePlan = planFlashLoopSizing(sample.input);
      if (!basePlan.ok) continue;

      // 模拟外部路由返回略差报价（0.2%..3.5% 更少产出），走与 src/apyx/flash-loop/pricing-gates.ts:1255-1285 一致的二次核验与缩量重算
      const worseBps = BigInt(randInt(rng, 20, 350));
      const slipBps = BigInt(Math.max(10, Math.floor(sample.input.slippageMarginBps ?? 50)));
      const quotedExpectedCol = (basePlan.estimatedApyOut18 * (BPS - worseBps)) / BPS;
      const quotedMinCol = (quotedExpectedCol * (BPS - slipBps)) / BPS;
      if (quotedMinCol <= 0n) continue;

      const postInput: PostQuoteVerificationInput = {
        marketKey,
        ...(sample.input.vaultCurrentCollateralApy18 !== undefined
          ? { existing: { collateral18: sample.input.vaultCurrentCollateralApy18, debtRaw: sample.input.vaultCurrentDebtUsdc6 } }
          : {}),
        debtRoundingReserveRaw: sample.input.debtRoundingReserveRaw,
        equityLoanRaw: basePlan.equityUsdc6,
        flashAmountLoanRaw: basePlan.flashAmountUsdc6,
        expectedColOut18: quotedExpectedCol,
        minColOut18: quotedMinCol,
        morphoOraclePrice: sample.input.morphoOraclePrice24,
        targetOracleLtvCapBps: basePlan.targetOracleLtvCapBps,
        vaultMaxLtvBps: sample.input.vaultMaxLtvBps,
        effectiveAnchorCr: sample.input.effectiveAnchorCr,
        vaultRate18: sample.input.vaultRate18,
        minDiscountPct: marketKey === 'apyusd-apxusd' ? 3.5 : 8.0,
        maxDiscountPct: 25,
      };
      const post = verifyQuotePostLtvAndDiscount(postInput);
      const expectedOracle = indExpectedPostQuote(postInput);
      if (
        post.ltvOkAtExpected !== expectedOracle.ltvOkAtExpected
        || post.ltvOkAtMinOut !== expectedOracle.ltvOkAtMinOut
        || post.discountOk !== expectedOracle.discountOk
        || post.ok !== expectedOracle.ok
        || post.recommendedFlashLoanRaw !== expectedOracle.recommendedFlashLoanRaw
      ) {
        failWithReplay(
          { kind: 'verifyQuotePostLtvAndDiscount', marketKey, seed, sampleIndex: i },
          postInput,
          { post, expectedOracle },
          'verifyQuotePostLtvAndDiscount 与独立 BigInt 复算不一致',
        );
      }

      // 若报价导致 LTV 越线，按报价执行价重算 planFlashLoopSizing 并复核全部不变量与 buyPrice1e8
      if (!post.ltvOkAtMinOut) {
        requoted++;
        const quotedLoanHuman = Number(basePlan.totalUsdc6) / (10 ** loanDecimals);
        const quotedColHuman = Number(quotedExpectedCol / (10n ** 10n)) / 1e8;
        if (quotedLoanHuman > 0 && quotedColHuman > 0) {
          const quotedPrice = quotedLoanHuman / quotedColHuman;
          const retryInput: FlashLoopSizingInput = { ...sample.input, spotApyPriceUsdc: quotedPrice };
          const retryPlan = planFlashLoopSizing(retryInput);
          if (retryPlan.ok) {
            converged++;
            const retryErr = indVerifyPlanInvariants(marketKey, retryInput, retryPlan);
            if (retryErr) {
              failWithReplay(
                { kind: 'requote-plan', marketKey, seed, sampleIndex: i },
                retryInput,
                retryPlan,
                retryErr,
              );
            }
          }
        }
      }

      // 相邻 1 wei 买价护栏精度：computeBuyPrice1e8 与跨乘不等式逐比特等价
      const worstBuy = computeBuyPrice1e8(basePlan.totalUsdc6, quotedMinCol, loanDecimals);
      const buyErr = indVerifyBuyPriceCeil(basePlan.totalUsdc6, quotedMinCol, loanDecimals, worstBuy);
      if (buyErr) {
        failWithReplay({ kind: 'buyPrice1e8', marketKey, seed, sampleIndex: i }, { loan: basePlan.totalUsdc6, col: quotedMinCol }, worstBuy, buyErr);
      }
      if (worstBuy !== null && worstBuy > 0n) {
        const scale = 10n ** BigInt(26 - loanDecimals);
        assert.equal(basePlan.totalUsdc6 * scale <= worstBuy * quotedMinCol, true);
        assert.equal(basePlan.totalUsdc6 * scale <= (worstBuy - 1n) * quotedMinCol, false);
      }
    }

    assert.ok(requoted > 0, `${marketKey} 应覆盖更差报价触发二次重算样本，实得 ${requoted}`);
    assert.ok(converged > 0, `${marketKey} 应覆盖二次重算成功收敛样本，实得 ${converged}`);
  }

  // 相邻 ±1 wei 精确边界（6d / 18d 折价、总债、合仓 LTV、部分撤押 top-up）
  for (const [marketKey, loanDecimals] of [['apyusd-usdc', 6], ['apyusd-apxusd', 18]] as const) {
    const unit = 10n ** BigInt(loanDecimals);
    const rate = 1_451_234_567_890_123_456n;
    const oracle = (rate * unit) / 1n; // 1e(18 + loanDecimals) = 1e(36 + loanDecimals - 18)
    const col18 = 1_000n * WAD;
    const maxFlash = indMaxBorrowRaw(col18, oracle, 6_500);
    // 恰好命中边际上限 vs +1 wei 越界
    const atCap = verifyQuotePostLtvAndDiscount({
      marketKey, equityLoanRaw: 400n * unit, flashAmountLoanRaw: maxFlash,
      expectedColOut18: col18, minColOut18: col18, morphoOraclePrice: oracle,
      targetOracleLtvCapBps: 6_500, vaultMaxLtvBps: 6_800, effectiveAnchorCr: 1,
      vaultRate18: rate, minDiscountPct: 0, maxDiscountPct: 90,
    });
    const overCap = verifyQuotePostLtvAndDiscount({
      marketKey, equityLoanRaw: 400n * unit, flashAmountLoanRaw: maxFlash + 1n,
      expectedColOut18: col18, minColOut18: col18, morphoOraclePrice: oracle,
      targetOracleLtvCapBps: 6_500, vaultMaxLtvBps: 6_800, effectiveAnchorCr: 1,
      vaultRate18: rate, minDiscountPct: 0, maxDiscountPct: 90,
    });
    assert.equal(atCap.ltvOkAtMinOut, true, `${marketKey} 恰好等于上限应放行`);
    assert.equal(overCap.ltvOkAtMinOut, false, `${marketKey} 超出 1 wei 必须拒绝`);
    assert.equal(overCap.recommendedFlashLoanRaw, maxFlash);

    // 部分撤押 + topUpBudget 相邻 1 wei 满债清零阈值测试
    const debt = 10_000n * unit;
    const shares = 10_000n * 10n ** 12n;
    const fullThreshold = (debt * 10_030n + 9_999n) / 10_000n;
    const atFull = computeSafeRepaySharesFromMinOut({
      minLoanOutRaw: fullThreshold - 10n,
      topUpBudgetRaw: 10n,
      debtRaw: debt,
      borrowSharesRaw: shares,
      interestBufferBps: 30,
    });
    const belowFull = computeSafeRepaySharesFromMinOut({
      minLoanOutRaw: fullThreshold - 10n,
      topUpBudgetRaw: 9n,
      debtRaw: debt,
      borrowSharesRaw: shares,
      interestBufferBps: 30,
    });
    assert.equal(atFull.fullDebtRepay, true);
    assert.equal(atFull.repaySharesRaw, shares);
    assert.equal(belowFull.fullDebtRepay, false);
    assert.ok(belowFull.repaySharesRaw < shares);

    // 严格降 LTV 不变量：等比例撤押/还债必须拒绝，多还 1 share 后才允许
    const eqCheck = verifyDeLoopPostLtvInvariant({
      beforeCollateralRaw: 2_000n * WAD,
      beforeDebtRaw: debt,
      beforeBorrowSharesRaw: shares,
      withdrawCollateralRaw: 1_000n * WAD,
      repaySharesRaw: shares / 2n,
    });
    assert.equal(eqCheck.strictlyReducedLtv, false);
    assert.equal(eqCheck.ok, false);
    const strictCheck = verifyDeLoopPostLtvInvariant({
      beforeCollateralRaw: 2_000n * WAD,
      beforeDebtRaw: debt,
      beforeBorrowSharesRaw: shares,
      withdrawCollateralRaw: 1_000n * WAD,
      repaySharesRaw: shares / 2n + (shares / debt > 0n ? shares / debt : 1n) + 1n,
    });
    assert.equal(strictCheck.strictlyReducedLtv, true);
    assert.equal(strictCheck.ok, true);
  }
});

test('#195 受控反例验证：独立整数复算必须检出取整方向、单位错位与 +1 wei 越界变异', () => {
  // 1) 取整方向反例：买价向下取整而非向上取整（余数非零时低估 1 单位）
  const loan6 = 1_000_000_001n;
  const col18 = 1_000n * WAD;
  const exactCeil = computeBuyPrice1e8(loan6, col18, 6)!;
  assert.equal(indVerifyBuyPriceCeil(loan6, col18, 6, exactCeil), null);
  assert.match(indVerifyBuyPriceCeil(loan6, col18, 6, exactCeil - 1n) ?? '', /低估/);
  assert.match(indVerifyBuyPriceCeil(loan6, col18, 6, exactCeil + 1n) ?? '', /偏松/);

  // 2) 精度单位反例：18d 资产误按 6d 算买价（偏差 10^12）
  const wrongDecimalsPrice = computeBuyPrice1e8(1_000n * WAD, 1_000n * WAD, 6);
  assert.ok(indVerifyBuyPriceCeil(1_000n * WAD, 1_000n * WAD, 18, wrongDecimalsPrice) !== null);

  // 3) 计划输出 +1 wei 越界变异（边际 LTV / 合仓 LTV / 总债上限）
  const baseInput: FlashLoopSizingInput = {
    equityUsdc6: 500_000_000n,
    effectiveAnchorCr: 1,
    cappedCr: 1,
    vaultRate18: WAD,
    morphoOraclePrice24: 10n ** 24n,
    spotApyPriceUsdc: 0.9,
    targetSafeLtvBps: 6_500,
    vaultMaxLtvBps: 6_800,
    vaultCurrentDebtUsdc6: 7_000_000_000n,
    vaultCurrentCollateralApy18: 10_000n * WAD,
    vaultMaxTotalDebtUsdc6: 7_500_000_000n,
    morphoAvailableUsdc6: 100_000_000_000n,
    morphoLiquidityBufferPct: 85,
    loanDecimals: 6,
    slippageMarginBps: 50,
  };
  const okPlan = planFlashLoopSizing(baseInput);
  assert.equal(okPlan.ok, true);
  assert.equal(indVerifyPlanInvariants('apyusd-usdc', baseInput, okPlan), null);

  // 变异：将 flashAmountUsdc6 强行推高到超出合仓上限与总债上限
  const overFlash = 500_000_001n;
  const mutatedOverDebt: FlashLoopSizingPlan = {
    ...okPlan,
    flashAmountUsdc6: overFlash,
    totalUsdc6: okPlan.equityUsdc6 + overFlash,
    estimatedApyOut18: ((okPlan.equityUsdc6 + overFlash) * (10n ** 20n)) / 90_000_000n,
    projectedDebtUsdc6: baseInput.vaultCurrentDebtUsdc6 + overFlash,
  };
  assert.ok(indVerifyPlanInvariants('apyusd-usdc', baseInput, mutatedOverDebt) !== null, '总债或合仓 LTV 越界变异须被检出');

  // 4) 折价 1 wei 跌破 minDiscountPct 的受控反例
  const belowMinDisc = indDiscountCheck({
    marketKey: 'apyusd-usdc',
    loanDecimals: 6,
    totalLoanRaw: 900_000_001n,
    col18: 1_000n * WAD,
    effectiveAnchorCr: 1,
    vaultRate18: WAD,
    minDiscountPct: 10,
    maxDiscountPct: 20,
  });
  assert.equal(belowMinDisc.meetsMin, false, '多付 1 wei 应被独立折价不等式判定为低于 10%');
});
