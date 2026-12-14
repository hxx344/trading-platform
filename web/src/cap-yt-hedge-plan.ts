// Cap YT「建议对冲」的纯计算：容错倍数约束下的 CAP 空单量、扛住暴涨所需保证金与压力表（无 DOM 依赖，供单元测试直引）。
// 口径与假设见 docs/cap-yt.md《建议对冲》。只做测算展示，不下单。
import type { CapYtSnapshotView } from '../../src/cap-yt/model.ts';

/** CAP 上涨时全网合格 YT 对币价的弹性：2026-12-08 至 12-11 CAP +53%、全网 YT 三天 +74%，按 1 取整。 */
export const CAP_YT_TVL_ELASTICITY_UP = 1;
/** CAP 下跌时的弹性：同期下跌段全网 YT 未见流出，取 0.3 作保守折中。 */
export const CAP_YT_TVL_ELASTICITY_DOWN = 0.3;
/** 估算爆仓线用的维持保证金率，各所 CAP 永续在 2%–5% 之间，取上沿。 */
export const CAP_YT_MAINTENANCE_MARGIN_RATE = 0.05;
export const CAP_YT_PUMP_MULTIPLE_DEFAULT = 10;
export const CAP_YT_PUMP_MULTIPLE_MIN = 1.5;
export const CAP_YT_PUMP_MULTIPLE_MAX = 50;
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
  hedgedCap: number;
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

export function capYtHedgePlanInputFromSnapshot(snap: CapYtSnapshotView): CapYtHedgePlanInput {
  // 分子用本组链上实时 YT，分母同口径：官方整点全网量减去本组整点资格、加上本组实时持仓（与快照的当前规模预测一致），
  // 否则刚买入尚未进快照的 YT 只进分子，会高估未来奖励。
  // 快照自己判定当前规模预测不可用（余额过期、资格不一致等，expectedRemainingCap 为 null）时不出方案，不退回官方口径混算。
  const official = snap.campaign.ytTotal;
  const adjusted = official === null || snap.position.expectedRemainingCap === null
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
    capPriceUsd: snap.market.capPriceUsd,
    hedgedCap: snap.hedge.totalHedgedCap,
  };
}

function finitePos(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function finiteNonNeg(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export function parseHedgePlanDrafts(
  multipleRaw: string,
  budgetRaw: string,
): { ok: true; params: CapYtHedgePlanParams } | { ok: false; error: string } {
  const mTrim = multipleRaw.trim();
  const multiple = mTrim ? Number(mTrim) : CAP_YT_PUMP_MULTIPLE_DEFAULT;
  if (!Number.isFinite(multiple) || multiple < CAP_YT_PUMP_MULTIPLE_MIN || multiple > CAP_YT_PUMP_MULTIPLE_MAX) {
    return { ok: false, error: `容错倍数须在 ${CAP_YT_PUMP_MULTIPLE_MIN} 至 ${CAP_YT_PUMP_MULTIPLE_MAX} 之间` };
  }
  const bTrim = budgetRaw.trim();
  let marginBudgetUsd: number | null = null;
  if (bTrim) {
    const b = Number(bTrim);
    if (!Number.isFinite(b) || b <= 0 || b > 1e10) {
      return { ok: false, error: '保证金预算须为大于 0 的美元金额（留空表示不限）' };
    }
    marginBudgetUsd = b;
  }
  return { ok: true, params: { pumpMultiple: multiple, marginBudgetUsd } };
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

  const multiples = [...new Set<number>([...STRESS_MULTIPLES.filter(m => m <= Math.max(k, 1)), k])].sort((a, b) => a - b);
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
