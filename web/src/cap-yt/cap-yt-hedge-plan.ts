// Cap YT「建议对冲」的纯计算：容错倍数约束下的 CAP 空单量、扛住暴涨所需保证金与压力表（无 DOM 依赖，供单元测试直引）。
// 口径与假设见 docs/cap-yt.md《建议对冲》。只做测算展示，不下单。
import { capYtSourcesAt, type CapYtSnapshotView } from '../../../src/cap-yt/model.ts';

/** CAP 上涨时全网合格 YT 对币价的弹性：2026-12-08 至 12-11 CAP +53%、全网 YT 三天 +74%，按 1 取整。 */
export const CAP_YT_TVL_ELASTICITY_UP = 1;
/** CAP 下跌时的弹性：同期下跌段全网 YT 未见流出，取 0.3 作保守折中。 */
export const CAP_YT_TVL_ELASTICITY_DOWN = 0.3;
/** 估算爆仓线用的维持保证金率，各所 CAP 永续在 2%–5% 之间，取上沿。 */
export const CAP_YT_MAINTENANCE_MARGIN_RATE = 0.05;
export const CAP_YT_PUMP_MULTIPLE_DEFAULT = 10;
export const CAP_YT_PUMP_MULTIPLE_MIN = 1.5;
export const CAP_YT_PUMP_MULTIPLE_MAX = 50;
/** 容错倍数的口径窗口：填的倍数指「90 天内涨到几倍」，剩余时间更短时按波动率随时间开方收缩。 */
export const CAP_YT_TOLERANCE_REF_DAYS = 90;
/** 收缩后的倍数下限：CAP 有过单日 +33%、7 日 +77%，临近到期也至少按 2 倍扛（填的倍数更小时取填的值）。 */
export const CAP_YT_TOLERANCE_FLOOR = 2;
const GRID_DAYS = [60, 30, 14, 7] as const;
const GRID_PRICE_MULTIPLES = [0.5, 1, 2, 3] as const;
/** 已扩容或已越过门槛后没有「停在门槛下方」的下限情景，均衡参考量按当前规模预期的一半。 */
const BALANCED_SHARE_AFTER_EXPANSION = 0.5;
const STRESS_MULTIPLES = [0.25, 0.5, 1, 2, 3, 5, 8, 10] as const;
const DRAWDOWN_GRID_STEPS = 240;

export interface CapYtHedgePlanInput {
  accruedCap: number;
  myYt: number;
  ytTotal: number | null;
  cumulativeCapAllocated: number | null;
  currentPoolCap: number;
  basePoolCap: number;
  expandedPoolCap: number;
  expansionThresholdYt: number;
  daysLeft: number;
  capPriceUsd: number | null;
  hedgedCap: number | null;
}

export interface CapYtHedgePlanParams {
  pumpMultiple: number;
  marginBudgetUsd: number | null;
}

export interface CapYtHedgeStressRow {
  multiple: number;
  capPriceUsd: number;
  ytTotal: number;
  expanded: boolean;
  futureCap: number;
  rewardValueUsd: number;
  /** 相对币价不变时的净变动 = 奖励估值变动 + 空单盈亏（不含资金费）。 */
  recommendedNetUsd: number;
  currentNetUsd: number;
  unhedgedNetUsd: number;
  isTolerance: boolean;
}

export interface CapYtHedgePlan {
  pumpMultiple: number;
  accruedCap: number;
  /** 当前规模下的预期未来奖励（未打折）。 */
  futureCapNow: number;
  /** 不设容错时的均衡参考量（未来层）。 */
  balancedFutureCap: number;
  /** 容错倍数下不反亏的未来层上限。 */
  pumpSafeFutureCap: number;
  recommendedFutureCap: number;
  /** 未受保证金预算约束的建议空单。 */
  targetHedgeCap: number;
  /** 保证金预算能扛到容错倍数的最大空单；未填预算时为 null。 */
  marginCapHedgeCap: number | null;
  recommendedHedgeCap: number;
  marginBinding: boolean;
  currentHedgeCap: number;
  /** 正数加空，负数减空。 */
  adjustCap: number;
  marginPerCapUsd: number;
  requiredMarginRecommendedUsd: number;
  requiredMarginCurrentUsd: number;
  /** 按保证金预算，当前空单在币价涨到多少倍时触及维持保证金；未填预算或无空单时为 null。 */
  currentLiquidationMultiple: number | null;
  /** 建议空单在 1 倍到容错倍数之间相对币价不变的最大回撤（≤0）及其出现的倍数。 */
  worstPumpNetUsd: number;
  worstPumpMultiple: number;
  stress: CapYtHedgeStressRow[];
}

export function capYtHedgePlanInputFromSnapshot(snap: CapYtSnapshotView, now = snap.generatedAt): CapYtHedgePlanInput {
  // 分子用本组链上实时 YT，分母同口径：官方整点全网量减去本组整点资格、加上本组实时持仓（与快照的当前规模预测一致），
  // 否则刚买入尚未进快照的 YT 只进分子，会高估未来奖励。
  // 快照自己判定当前规模预测不可用（余额过期、资格不一致等，expectedRemainingCap 为 null）时不出方案，不退回官方口径混算。
  const official = snap.campaign.ytTotal;
  const sources = capYtSourcesAt(snap.sources, now, snap.staleAfterMs);
  const walletsReady = snap.assetStatus.enabled && snap.assetStatus.imported && snap.wallets.length > 0
    && snap.assetStatus.evmWalletCount === snap.wallets.length && sources.asset.ok && sources.cap.ok && sources.rpc.ok;
  const adjusted = !walletsReady || official === null || !finiteNonNeg(snap.position.expectedRemainingCap)
    ? null
    : official - snap.position.totalEligibleYt + snap.position.totalEffectiveYt;
  return {
    accruedCap: snap.position.accruedCap,
    myYt: snap.position.totalEffectiveYt,
    ytTotal: adjusted !== null && Number.isFinite(adjusted) && adjusted > 0 ? adjusted : null,
    cumulativeCapAllocated: snap.campaign.cumulativeCapAllocated,
    currentPoolCap: snap.campaign.currentPoolCap,
    basePoolCap: snap.campaign.basePoolCap,
    expandedPoolCap: snap.campaign.expandedPoolCap,
    expansionThresholdYt: snap.campaign.expansionThresholdYt,
    daysLeft: snap.campaign.daysLeft,
    capPriceUsd: sources.price.ok ? snap.market.capPriceUsd : null,
    hedgedCap: !snap.storage.degraded && sources.positions.ok && !snap.assetStatus.positionsError
      && (snap.assetStatus.positionsStatus === 'ok' || snap.assetStatus.positionsStatus === 'unconfigured')
      ? snap.hedge.totalHedgedCap : null,
  };
}

function finitePos(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function finiteNonNeg(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export type CapYtToleranceAnchor = 'relative' | 'absolute';

export interface CapYtToleranceParams {
  /** 90 天口径的容错倍数。 */
  baseMultiple: number;
  /** relative：永远按现价的若干倍扛；absolute：按「锚定价 × 时间收缩后的倍数」这个固定价格上限扛。 */
  anchor: CapYtToleranceAnchor;
  anchorPriceUsd: number | null;
  marginBudgetUsd: number | null;
}

export interface CapYtHedgePlanDrafts {
  multiple: string;
  budget: string;
  anchor: CapYtToleranceAnchor;
  anchorPrice: string;
}

export function parseHedgePlanDrafts(
  drafts: CapYtHedgePlanDrafts,
): { ok: true; params: CapYtToleranceParams } | { ok: false; error: string } {
  const mTrim = drafts.multiple.trim();
  const multiple = mTrim ? Number(mTrim) : CAP_YT_PUMP_MULTIPLE_DEFAULT;
  if (!Number.isFinite(multiple) || multiple < CAP_YT_PUMP_MULTIPLE_MIN || multiple > CAP_YT_PUMP_MULTIPLE_MAX) {
    return { ok: false, error: `容错倍数须在 ${CAP_YT_PUMP_MULTIPLE_MIN} 至 ${CAP_YT_PUMP_MULTIPLE_MAX} 之间` };
  }
  const bTrim = drafts.budget.trim();
  let marginBudgetUsd: number | null = null;
  if (bTrim) {
    const b = Number(bTrim);
    if (!Number.isFinite(b) || b <= 0 || b > 1e10) {
      return { ok: false, error: '保证金预算须为大于 0 的美元金额（留空表示不限）' };
    }
    marginBudgetUsd = b;
  }
  let anchorPriceUsd: number | null = null;
  if (drafts.anchor === 'absolute') {
    const p = Number(drafts.anchorPrice.trim());
    if (!drafts.anchorPrice.trim() || !Number.isFinite(p) || p <= 0 || p > 1e6) {
      return { ok: false, error: '绝对上限须填写大于 0 的锚定价（USD）' };
    }
    anchorPriceUsd = p;
  }
  return { ok: true, params: { baseMultiple: multiple, anchor: drafts.anchor === 'absolute' ? 'absolute' : 'relative', anchorPriceUsd, marginBudgetUsd } };
}

/** 时间维度：容错倍数按剩余天数开方收缩，k(τ) = k0^√(τ / 90)，不低于下限。 */
export function capYtTimeScaledMultiple(baseMultiple: number, daysLeft: number): number {
  const floor = Math.min(CAP_YT_TOLERANCE_FLOOR, baseMultiple);
  if (!Number.isFinite(daysLeft) || daysLeft <= 0) return floor;
  return Math.max(floor, Math.pow(baseMultiple, Math.sqrt(daysLeft / CAP_YT_TOLERANCE_REF_DAYS)));
}

export interface CapYtEffectiveTolerance {
  /** 相对现价需要扛的倍数，建议空单、保证金与压力表都按它算。 */
  multiple: number;
  /** 只按时间收缩后的倍数（相对锚时与 multiple 相同）。 */
  timeMultiple: number;
  /** 绝对锚的价格上限 = 锚定价 × timeMultiple；相对锚为 null。 */
  ceilingPriceUsd: number | null;
  /** 绝对锚下现价已到或超过价格上限，倍数退回下限，需要上调锚定价。 */
  ceilingExceeded: boolean;
}

/**
 * 价格维度：相对锚的倍数与现价无关；绝对锚的倍数 = 价格上限 / 现价，
 * 币价越接近上限，每枚空单要备的保证金（1.05 × 上限 − 现价）越少，同一预算能开的空单越多。
 */
export function capYtEffectiveTolerance(params: CapYtToleranceParams, daysLeft: number, priceUsd: number): CapYtEffectiveTolerance {
  const timeMultiple = capYtTimeScaledMultiple(params.baseMultiple, daysLeft);
  if (params.anchor !== 'absolute' || params.anchorPriceUsd === null || !(priceUsd > 0)) {
    return { multiple: timeMultiple, timeMultiple, ceilingPriceUsd: null, ceilingExceeded: false };
  }
  const floor = Math.min(CAP_YT_TOLERANCE_FLOOR, params.baseMultiple);
  const ceilingPriceUsd = params.anchorPriceUsd * timeMultiple;
  return {
    multiple: Math.max(floor, ceilingPriceUsd / priceUsd),
    timeMultiple,
    ceilingPriceUsd,
    ceilingExceeded: ceilingPriceUsd <= priceUsd,
  };
}

export interface CapYtHedgeGridCell {
  priceMultiple: number;
  toleranceMultiple: number;
  ceilingExceeded: boolean;
  marginPerCapUsd: number;
  /** 把该时点的已累计奖励全额对冲并扛到容错倍数所需的保证金。 */
  requiredMarginUsd: number;
  /** 保证金预算能覆盖的已累计对冲比例（0–100）；未填预算时为 null。 */
  hedgeRatioPct: number | null;
}

export interface CapYtHedgeGridRow {
  daysLeft: number;
  isNow: boolean;
  accruedCap: number;
  cells: CapYtHedgeGridCell[];
}

export interface CapYtHedgeGrid {
  priceMultiples: number[];
  rows: CapYtHedgeGridRow[];
}

/**
 * 时间 × 价格表：各剩余天数、各价格倍数（相对现价）下，已累计奖励按容错规则能对冲的比例或所需保证金。
 * 已累计按当前规模的日增速线性外推（不含价格变动带来的稀释），到期时 = 已累计 + 当前规模预期未来奖励。
 */
export function buildCapYtHedgeGrid(
  state: { accruedCap: number; futureCapNow: number; daysLeft: number; capPriceUsd: number },
  params: CapYtToleranceParams,
): CapYtHedgeGrid | null {
  const { accruedCap, futureCapNow, daysLeft, capPriceUsd } = state;
  if (!(daysLeft > 0) || !(capPriceUsd > 0) || !Number.isFinite(accruedCap) || !Number.isFinite(futureCapNow)) return null;
  const days = [daysLeft, ...GRID_DAYS.filter(d => d < daysLeft - 0.5)];
  const rows = days.map((d, index): CapYtHedgeGridRow => {
    const accrued = accruedCap + futureCapNow * (daysLeft - d) / daysLeft;
    const cells = GRID_PRICE_MULTIPLES.map((m): CapYtHedgeGridCell => {
      const price = capPriceUsd * m;
      const tol = capYtEffectiveTolerance(params, d, price);
      const marginPerCapUsd = price * (tol.multiple * (1 + CAP_YT_MAINTENANCE_MARGIN_RATE) - 1);
      const requiredMarginUsd = accrued * marginPerCapUsd;
      let hedgeRatioPct: number | null = null;
      if (params.marginBudgetUsd !== null) {
        hedgeRatioPct = requiredMarginUsd > 0 ? Math.min(100, params.marginBudgetUsd / requiredMarginUsd * 100) : 100;
      }
      return { priceMultiple: m, toleranceMultiple: tol.multiple, ceilingExceeded: tol.ceilingExceeded, marginPerCapUsd, requiredMarginUsd, hedgeRatioPct };
    });
    return { daysLeft: d, isNow: index === 0, accruedCap: accrued, cells };
  });
  return { priceMultiples: [...GRID_PRICE_MULTIPLES], rows };
}

interface StressPoint {
  ytTotal: number;
  expanded: boolean;
  futureCap: number;
}

/**
 * 币价变为 multiple 倍并维持到到期时的静态情景：全网合格 YT 按弹性迁移到新均衡，
 * 越过扩容门槛则剩余奖励池按扩容池计算，剩余池按新规模均摊给本组 YT。
 */
function stressPoint(input: CapYtHedgePlanInput, ytTotal: number, allocated: number, multiple: number): StressPoint {
  const alreadyExpanded = input.currentPoolCap >= input.expandedPoolCap || ytTotal >= input.expansionThresholdYt;
  const elasticity = multiple > 1 ? CAP_YT_TVL_ELASTICITY_UP : CAP_YT_TVL_ELASTICITY_DOWN;
  // 本组不随行情进出，其余参与者按弹性迁移；规模不会小于本组持仓。
  const scaled = Math.max(input.myYt, ytTotal * Math.pow(multiple, elasticity));
  const expanded = alreadyExpanded || scaled >= input.expansionThresholdYt;
  const pool = expanded ? input.expandedPoolCap : input.basePoolCap;
  const remaining = input.daysLeft > 0 ? Math.max(0, pool - allocated) : 0;
  const futureCap = scaled > 0 ? remaining * input.myYt / scaled : 0;
  return { ytTotal: scaled, expanded, futureCap };
}

/** 输入缺失（无全网规模、无价格或活动数据异常）时返回 null，页面显示等待数据。 */
export function buildCapYtHedgePlan(input: CapYtHedgePlanInput, params: CapYtHedgePlanParams): CapYtHedgePlan | null {
  const { pumpMultiple: k, marginBudgetUsd } = params;
  if (!finitePos(input.ytTotal) || !finitePos(input.capPriceUsd) || !finiteNonNeg(input.cumulativeCapAllocated)) return null;
  if (!finiteNonNeg(input.accruedCap) || !finiteNonNeg(input.myYt) || !finiteNonNeg(input.hedgedCap)) return null;
  if (!finitePos(input.basePoolCap) || !finitePos(input.expandedPoolCap) || !finitePos(input.expansionThresholdYt)) return null;
  if (!Number.isFinite(input.daysLeft) || !Number.isFinite(k) || k <= 1) return null;

  const price = input.capPriceUsd;
  const ytTotal = Math.max(input.ytTotal, input.myYt);
  const allocated = input.cumulativeCapAllocated;
  const A = input.accruedCap;
  const at = (m: number) => stressPoint(input, ytTotal, allocated, m);

  const base = at(1);
  const pumped = at(k);
  // 容错倍数处「奖励估值涨幅 ≥ 空单亏损」：(A + f_k)·k − h·(k − 1) ≥ (A + f_1)，解得 h ≤ A + (k·f_k − f_1) / (k − 1)。
  const pumpSafeFutureCap = Math.max(0, (k * pumped.futureCap - base.futureCap) / (k - 1));
  let balancedFutureCap: number;
  if (base.expanded) {
    balancedFutureCap = base.futureCap * BALANCED_SHARE_AFTER_EXPANSION;
  } else {
    // 最差静态情景：规模停在扩容门槛下方、始终不触发扩容。
    const remainingBase = input.daysLeft > 0 ? Math.max(0, input.basePoolCap - allocated) : 0;
    balancedFutureCap = remainingBase * input.myYt / Math.max(ytTotal, input.expansionThresholdYt);
  }
  const recommendedFutureCap = Math.min(balancedFutureCap, pumpSafeFutureCap, base.futureCap);
  const targetHedgeCap = A + recommendedFutureCap;

  // 空单在币价涨到 k 倍时仍高于维持保证金：保证金 − h·(k − 1)·P ≥ mmr·h·k·P。
  const marginPerCapUsd = price * (k * (1 + CAP_YT_MAINTENANCE_MARGIN_RATE) - 1);
  const marginCapHedgeCap = marginBudgetUsd !== null ? marginBudgetUsd / marginPerCapUsd : null;
  const marginBinding = marginCapHedgeCap !== null && marginCapHedgeCap < targetHedgeCap;
  const recommendedHedgeCap = marginBinding ? marginCapHedgeCap! : targetHedgeCap;
  const H = input.hedgedCap;

  const baseValue = (A + base.futureCap) * price;
  const netAt = (m: number, hedge: number): { point: StressPoint; rewardValueUsd: number; net: number } => {
    const point = at(m);
    const rewardValueUsd = (A + point.futureCap) * price * m;
    return { point, rewardValueUsd, net: rewardValueUsd - baseValue - hedge * (m - 1) * price };
  };

  let worstPumpNetUsd = 0;
  let worstPumpMultiple = 1;
  const probe = (m: number) => {
    const { net } = netAt(m, recommendedHedgeCap);
    if (net < worstPumpNetUsd) { worstPumpNetUsd = net; worstPumpMultiple = m; }
  };
  for (let i = 1; i <= DRAWDOWN_GRID_STEPS; i += 1) probe(Math.pow(k, i / DRAWDOWN_GRID_STEPS));
  if (!base.expanded) {
    // 扩容前一刻是分段函数的低点，单独取一次。
    const edge = Math.pow(input.expansionThresholdYt / ytTotal, 1 / CAP_YT_TVL_ELASTICITY_UP) * (1 - 1e-9);
    if (edge > 1 && edge < k) probe(edge);
  }

  const multiples = [...new Set<number>([...STRESS_MULTIPLES.filter(m => m <= Math.max(k, 1) && Math.abs(m - k) > 0.005), k])].sort((a, b) => a - b);
  const stress: CapYtHedgeStressRow[] = multiples.map(m => {
    const rec = netAt(m, recommendedHedgeCap);
    return {
      multiple: m,
      capPriceUsd: price * m,
      ytTotal: rec.point.ytTotal,
      expanded: rec.point.expanded,
      futureCap: rec.point.futureCap,
      rewardValueUsd: rec.rewardValueUsd,
      recommendedNetUsd: rec.net,
      currentNetUsd: netAt(m, H).net,
      unhedgedNetUsd: netAt(m, 0).net,
      isTolerance: m === k,
    };
  });

  let currentLiquidationMultiple: number | null = null;
  if (marginBudgetUsd !== null && H > 0) {
    currentLiquidationMultiple = (marginBudgetUsd / (H * price) + 1) / (1 + CAP_YT_MAINTENANCE_MARGIN_RATE);
  }

  return {
    pumpMultiple: k,
    accruedCap: A,
    futureCapNow: base.futureCap,
    balancedFutureCap,
    pumpSafeFutureCap,
    recommendedFutureCap,
    targetHedgeCap,
    marginCapHedgeCap,
    recommendedHedgeCap,
    marginBinding,
    currentHedgeCap: H,
    adjustCap: recommendedHedgeCap - H,
    marginPerCapUsd,
    requiredMarginRecommendedUsd: recommendedHedgeCap * marginPerCapUsd,
    requiredMarginCurrentUsd: H * marginPerCapUsd,
    currentLiquidationMultiple,
    worstPumpNetUsd,
    worstPumpMultiple,
    stress,
  };
}
