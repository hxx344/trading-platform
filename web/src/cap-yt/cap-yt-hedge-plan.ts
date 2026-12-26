// Cap YT「建议对冲」的纯计算：临到期渐进全对冲（日期节奏表）与暴涨容错模型、所需保证金及压力表（无 DOM 依赖，供单元测试直引）。
// 口径与假设见 docs/cap-yt.md《建议对冲》。只做测算展示，不下单。
import {
  CAP_YT_DILUTION_SCENARIOS,
  capYtSourcesAt,
  capYtTotalTvlAt,
  type CapYtDilutionPresetId,
  type CapYtSnapshotView,
} from '../../../src/cap-yt/model.ts';
import { capPoolAtTvl } from '../../../src/cap-yt/rewards.ts';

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
/** 暴涨容错模式的收缩下限：CAP 有过单日 +33%、7 日 +77%，临近到期也至少按 2 倍扛（填的倍数更小时取填的值）。 */
export const CAP_YT_TOLERANCE_FLOOR = 2;
/** 临到期渐进模式的收缩下限：尾盘放宽到 1.5 倍（保留防短线轧空余量，不卡死临近到期全对冲）。 */
export const CAP_YT_EXPIRY_TOLERANCE_FLOOR = 1.5;
export type CapYtHedgeMode = 'expiry' | 'pump';
export const CAP_YT_HEDGE_MODE_DEFAULT: CapYtHedgeMode = 'expiry';
export type CapYtExpiryGamma = 0 | 0.5 | 1;
export const CAP_YT_EXPIRY_GAMMA_DEFAULT: CapYtExpiryGamma = 1;
export const CAP_YT_EXPIRY_GAMMAS: readonly CapYtExpiryGamma[] = [1, 0.5, 0] as const;
export type CapYtDilutionScenarioId = 'current' | CapYtDilutionPresetId | 'custom';
export const CAP_YT_DILUTION_SCENARIO_DEFAULT: CapYtDilutionScenarioId = 'current';
export const CAP_YT_CUSTOM_YT_M_MIN = 0.01;
export const CAP_YT_CUSTOM_YT_M_MAX = 1_000;
export { CAP_YT_DILUTION_SCENARIOS };
export type { CapYtDilutionPresetId };
export const CAP_YT_SCHEDULE_DAYS = [75, 60, 45, 30, 21, 14, 7, 3, 1] as const;
const DAY_MS = 86_400_000;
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
  currentPoolCap: number | null;
  basePoolCap: number;
  expandedPoolCap: number;
  expansionThresholdUsd: number;
  totalTvlUsd: number | null;
  daysLeft: number;
  capPriceUsd: number | null;
  hedgedCap: number | null;
}

export interface CapYtHedgePlanParams {
  pumpMultiple: number;
  marginBudgetUsd: number | null;
  /** 默认按原暴涨容错口径计算，保持历史调用方与单测语义不变；页面默认传 'expiry'。 */
  mode?: CapYtHedgeMode;
  gamma?: CapYtExpiryGamma;
  /** 固定目标全网 YT 稀释情景（枚）；未传或 null 时按当前实时全网规模。 */
  targetYtTotal?: number | null;
  targetTvlUsd?: number | null;
}

export interface CapYtHedgeStressRow {
  multiple: number;
  capPriceUsd: number;
  ytTotal: number;
  expanded: boolean;
  tvlUsd: number | null;
  futureCap: number;
  rewardValueUsd: number;
  /** 相对币价不变时的净变动 = 奖励估值变动 + 空单盈亏（不含资金费）。 */
  recommendedNetUsd: number;
  currentNetUsd: number;
  unhedgedNetUsd: number;
  isTolerance: boolean;
}

export interface CapYtHedgePlan {
  mode: CapYtHedgeMode;
  gamma: CapYtExpiryGamma;
  pumpMultiple: number;
  /** 当前实时全网合格 YT（已按本组实时持仓对齐）。 */
  currentYtTotal: number;
  /** 本次测算采用的全网 YT 基准（当前规模或固定稀释目标）。 */
  effectiveYtTotal: number;
  /** 本次测算基准对应的奖励池（基础池或 25M 扩容池）。 */
  effectivePoolCap: number;
  expanded: boolean;
  /** 是否启用了固定目标全网 YT 稀释情景（非「当前规模」）。 */
  isDilutedBaseline: boolean;
  accruedCap: number;
  /** 当前所选规模下的预期未来奖励（未打折）。 */
  futureCapNow: number;
  /** 当前所选规模下的预期总奖励（已累计 + 预期未来）。 */
  totalExpectedCap: number;
  /** 个人累计进度 s = 已累计 / 预期总奖励（0–1；总奖励为 0 时为 0）。 */
  accrualProgress: number;
  /** 临到期渐进模式下对已累计的目标对冲比例 s^γ（0–1）；暴涨容错模式下为目标量 / 已累计（已累计为 0 时为 0）。 */
  accruedTargetRatio: number;
  /** 目标空单占预期总奖励的比例；预期总奖励为 0 时为 null。 */
  totalTargetRatio: number | null;
  /** 建议空单占已累计的比例；已累计为 0 时为 null。 */
  recommendedAccruedRatio: number | null;
  /** 建议空单占预期总奖励的比例；预期总奖励为 0 时为 null。 */
  recommendedTotalRatio: number | null;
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
  /** 建议空单所需保证金相对当前预期总奖励 USD 市值的倍数；预期总奖励为 0 时为 null。 */
  requiredMarginToRewardRatio: number | null;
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
    expansionThresholdUsd: snap.campaign.expansionThresholdUsd,
    totalTvlUsd: capYtTotalTvlAt(snap, now),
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

export interface CapYtParsedHedgePlanParams extends CapYtToleranceParams {
  mode: CapYtHedgeMode;
  gamma: CapYtExpiryGamma;
  dilution: CapYtDilutionScenarioId;
  /** 固定目标全网 YT（枚）；选择「当前规模」时为 null。 */
  targetYtTotal: number | null;
  targetTvlUsd: number | null;
}

export interface CapYtHedgePlanDrafts {
  mode?: CapYtHedgeMode;
  gamma?: CapYtExpiryGamma;
  dilution?: CapYtDilutionScenarioId;
  customYtM?: string;
  multiple: string;
  budget: string;
  anchor: CapYtToleranceAnchor;
  anchorPrice: string;
}

export type StoredHedgePlanDrafts = Required<CapYtHedgePlanDrafts>;

export const CAP_YT_HEDGE_DRAFT_STORAGE_KEY = 'tp-capyt-hedge-plan';

export const DEFAULT_HEDGE_PLAN_DRAFTS: StoredHedgePlanDrafts = {
  mode: CAP_YT_HEDGE_MODE_DEFAULT,
  gamma: CAP_YT_EXPIRY_GAMMA_DEFAULT,
  dilution: CAP_YT_DILUTION_SCENARIO_DEFAULT,
  customYtM: '',
  multiple: String(CAP_YT_PUMP_MULTIPLE_DEFAULT),
  budget: '',
  anchor: 'relative',
  anchorPrice: '',
};

export function decodeHedgePlanDrafts(raw: string | null): StoredHedgePlanDrafts {
  if (!raw) return DEFAULT_HEDGE_PLAN_DRAFTS;
  try {
    const rec = JSON.parse(raw) as Record<string, unknown>;
    if (!rec || typeof rec !== 'object') return DEFAULT_HEDGE_PLAN_DRAFTS;
    const str = (v: unknown, max: number, dflt: string) => (typeof v === 'string' && v.length <= max ? v : dflt);
    return {
      mode: normalizeHedgeMode(rec.mode),
      gamma: normalizeExpiryGamma(rec.gamma),
      dilution: normalizeDilutionScenario(rec.dilution),
      customYtM: str(rec.customYtM, 16, ''),
      multiple: str(rec.multiple, 12, DEFAULT_HEDGE_PLAN_DRAFTS.multiple),
      budget: str(rec.budget, 16, ''),
      anchor: rec.anchor === 'absolute' ? 'absolute' : 'relative',
      anchorPrice: str(rec.anchorPrice, 16, ''),
    };
  } catch {
    return DEFAULT_HEDGE_PLAN_DRAFTS;
  }
}

export interface CapYtHedgeActionSummary {
  kind: 'add' | 'reduce' | 'balanced';
  qty: number;
  tone: 'warn' | 'info' | 'ok';
}

/** 仅在有效方案存在时生成 KPI #4 与页签的调整建议摘要；方案不可用时严格返回 null。 */
export function summarizeCapYtHedgeAction(plan: Pick<CapYtHedgePlan, 'adjustCap'> | null): CapYtHedgeActionSummary | null {
  if (!plan || !Number.isFinite(plan.adjustCap)) return null;
  if (Math.abs(plan.adjustCap) < 1) return { kind: 'balanced', qty: 0, tone: 'ok' };
  return plan.adjustCap > 0
    ? { kind: 'add', qty: plan.adjustCap, tone: 'warn' }
    : { kind: 'reduce', qty: Math.abs(plan.adjustCap), tone: 'info' };
}

export function normalizeHedgeMode(raw: unknown): CapYtHedgeMode {
  return raw === 'pump' ? 'pump' : CAP_YT_HEDGE_MODE_DEFAULT;
}

export function normalizeExpiryGamma(raw: unknown): CapYtExpiryGamma {
  return raw === 0 || raw === 0.5 || raw === 1 ? raw : CAP_YT_EXPIRY_GAMMA_DEFAULT;
}

export function normalizeDilutionScenario(raw: unknown): CapYtDilutionScenarioId {
  if (raw === 'current' || raw === 'custom') return raw;
  if (typeof raw === 'string') {
    for (const item of CAP_YT_DILUTION_SCENARIOS) {
      if (item.id === raw) return item.id;
    }
  }
  return CAP_YT_DILUTION_SCENARIO_DEFAULT;
}

export function capYtPresetTargetYt(scenario: CapYtDilutionScenarioId): number | null {
  for (const item of CAP_YT_DILUTION_SCENARIOS) {
    if (item.id === scenario) return item.yt;
  }
  return null;
}

export function formatCapYtScaleM(yt: number): string {
  const m = yt / 1_000_000;
  if (!Number.isFinite(m) || m < 0) return '—';
  if (m >= 0.5 && Math.abs(m - Math.round(m)) < 0.005) return `${Math.round(m)}M`;
  if (m >= 0.01 || m === 0) return `${Number(m.toFixed(2))}M`;
  return `${Number(m.toFixed(4))}M`;
}

export function formatCapYtDilutionTag(effectiveYtTotal: number, expanded: boolean): string {
  const scale = formatCapYtScaleM(effectiveYtTotal);
  return expanded ? `${scale} 扩容` : scale;
}

/** 校验显式稀释目标是否小于本组持仓（禁止静默抬高目标规模导致失真）。 */
export function validateCapYtDilutionTarget(targetYtTotal: number | null, myYt: number): string | null {
  if (targetYtTotal === null) return null;
  if (!finitePos(targetYtTotal)) return '目标全网 YT 须为大于 0 的数值';
  if (Number.isFinite(myYt) && targetYtTotal < myYt) {
    let targetText = formatCapYtScaleM(targetYtTotal);
    let myText = formatCapYtScaleM(myYt);
    if (targetText === myText) {
      targetText = `${Number((targetYtTotal / 1_000_000).toFixed(4))}M`;
      myText = `${Number((myYt / 1_000_000).toFixed(4))}M`;
    }
    if (targetText === myText) {
      targetText = `${Number((targetYtTotal / 1_000_000).toFixed(6))}M`;
      myText = `${Number((myYt / 1_000_000).toFixed(6))}M`;
    }
    return `目标全网 YT（${targetText}）小于当前本组持仓（${myText}），请上调目标规模或切回「当前规模」`;
  }
  return null;
}

export function capYtToleranceFloor(mode: CapYtHedgeMode): number {
  return mode === 'expiry' ? CAP_YT_EXPIRY_TOLERANCE_FLOOR : CAP_YT_TOLERANCE_FLOOR;
}

/** 临到期渐进模式下对已累计 CAP 的目标对冲比例 s^γ（显式拦截 s ≤ 0，避免 JS 中 0^0 === 1）。 */
export function capYtExpiryTargetRatio(progress: number, gamma: CapYtExpiryGamma): number {
  if (!Number.isFinite(progress) || progress <= 0) return 0;
  const clamped = Math.min(1, progress);
  if (gamma === 0) return 1;
  return Math.pow(clamped, gamma);
}

export function parseHedgePlanDrafts(
  drafts: CapYtHedgePlanDrafts,
): { ok: true; params: CapYtParsedHedgePlanParams } | { ok: false; error: string } {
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
  const dilution = normalizeDilutionScenario(drafts.dilution);
  let targetYtTotal: number | null = capYtPresetTargetYt(dilution);
  if (dilution === 'custom') {
    const rawYtM = (drafts.customYtM ?? '').trim();
    const ytM = Number(rawYtM);
    if (!rawYtM || !Number.isFinite(ytM) || ytM < CAP_YT_CUSTOM_YT_M_MIN || ytM > CAP_YT_CUSTOM_YT_M_MAX) {
      return {
        ok: false,
        error: `自定义目标全网 YT 须在 ${CAP_YT_CUSTOM_YT_M_MIN} 至 ${CAP_YT_CUSTOM_YT_M_MAX.toLocaleString('en-US')} 之间（单位：百万 YT，如 50 表示 5,000 万 YT）`,
      };
    }
    targetYtTotal = ytM * 1_000_000;
  }
  return {
    ok: true,
    params: {
      mode: normalizeHedgeMode(drafts.mode),
      gamma: normalizeExpiryGamma(drafts.gamma),
      dilution,
      targetYtTotal,
      targetTvlUsd: CAP_YT_DILUTION_SCENARIOS.find(item => item.id === dilution)?.tvlUsd ?? null,
      baseMultiple: multiple,
      anchor: drafts.anchor === 'absolute' ? 'absolute' : 'relative',
      anchorPriceUsd,
      marginBudgetUsd,
    },
  };
}

/** 时间维度：容错倍数按剩余天数开方收缩，k(τ) = k0^√(τ / 90)，不低于下限。 */
export function capYtTimeScaledMultiple(baseMultiple: number, daysLeft: number, floorLimit = CAP_YT_TOLERANCE_FLOOR): number {
  const floor = Math.min(floorLimit, baseMultiple);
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
export function capYtEffectiveTolerance(
  params: CapYtToleranceParams,
  daysLeft: number,
  priceUsd: number,
  floorLimit = CAP_YT_TOLERANCE_FLOOR,
): CapYtEffectiveTolerance {
  const timeMultiple = capYtTimeScaledMultiple(params.baseMultiple, daysLeft, floorLimit);
  if (params.anchor !== 'absolute' || params.anchorPriceUsd === null || !(priceUsd > 0)) {
    return { multiple: timeMultiple, timeMultiple, ceilingPriceUsd: null, ceilingExceeded: false };
  }
  const floor = Math.min(floorLimit, params.baseMultiple);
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
 * 已累计按所选全网规模（当前规模或固定稀释目标）的日增速线性外推（不含价格变动带来的额外稀释），到期时 = 已累计 + 所选规模预期未来奖励。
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

export interface CapYtExpiryScheduleRow {
  id: string;
  dateAt: number;
  /** UTC YYYY-MM-DD，与活动到期日同口径，避免跨时区测试与浏览漂移。 */
  dateUtc: string;
  daysLeft: number;
  isNow: boolean;
  isMaturity: boolean;
  accruedCap: number;
  /** 个人累计进度 s = 该日预计已累计 / 预期总奖励（0–1）。 */
  progress: number;
  /** 对已累计目标对冲比例 s^γ（0–1）。 */
  accruedTargetRatio: number;
  /** 目标空单占预期总奖励的比例；预期总奖励为 0 时为 null。 */
  totalTargetRatio: number | null;
  /** 建议空单占预期总奖励的比例；预期总奖励为 0 时为 null。 */
  recommendedTotalRatio: number | null;
  targetHedgeCap: number;
  marginCapHedgeCap: number | null;
  marginBinding: boolean;
  recommendedHedgeCap: number;
  toleranceMultiple: number;
  ceilingPriceUsd: number | null;
  ceilingExceeded: boolean;
  marginPerCapUsd: number;
  /** 按建议空单（受预算约束时即预算上限）扛到当日容错倍数所需保证金。 */
  requiredMarginUsd: number;
  /** 按目标空单（不受预算约束）扛到当日容错倍数所需保证金。 */
  targetRequiredMarginUsd: number;
  /** 建议空单所需保证金相对预期总奖励 USD 市值的倍数；预期总奖励为 0 时为 null。 */
  requiredMarginToRewardRatio: number | null;
  /** 目标空单所需保证金相对预期总奖励 USD 市值的倍数；预期总奖励为 0 时为 null。 */
  targetMarginToRewardRatio: number | null;
}

export interface CapYtExpirySchedule {
  gamma: CapYtExpiryGamma;
  totalExpectedCap: number;
  totalRewardUsd: number;
  rows: CapYtExpiryScheduleRow[];
}

function fmtUtcDateYmd(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * 临到期渐进日期对冲表：基于当前个人已累计与所选全网规模（当前规模或固定稀释目标）的预期未来奖励线性外推各关键日期节点，
 * 以个人进度 s(d) = 已累计(d) / (已累计 + 所选规模预期未来) 驱动 s^γ × 已累计(d)，
 * 绝不超空未发放的未来奖励，并叠加当日容错倍数下的保证金上限（底线 1.5×）。
 */
export function buildCapYtExpirySchedule(
  state: { accruedCap: number; futureCapNow: number; daysLeft: number; maturityAt: number; capPriceUsd: number },
  params: CapYtToleranceParams & { gamma?: CapYtExpiryGamma },
): CapYtExpirySchedule | null {
  const { accruedCap, futureCapNow, daysLeft, maturityAt, capPriceUsd } = state;
  if (!finiteNonNeg(accruedCap) || !finiteNonNeg(futureCapNow) || !Number.isFinite(daysLeft)) return null;
  if (!finitePos(capPriceUsd) || !Number.isFinite(maturityAt)) return null;
  if (!Number.isFinite(params.baseMultiple) || params.baseMultiple <= 1) return null;

  const gamma = normalizeExpiryGamma(params.gamma);
  const effectiveFuture = daysLeft > 0 ? futureCapNow : 0;
  const totalExpectedCap = accruedCap + effectiveFuture;
  const totalRewardUsd = totalExpectedCap * capPriceUsd;

  const nodes: { id: string; daysLeft: number; isNow: boolean; isMaturity: boolean }[] = daysLeft <= 0
    ? [{ id: 'maturity', daysLeft: 0, isNow: true, isMaturity: true }]
    : [
      { id: 'now', daysLeft, isNow: true, isMaturity: false },
      ...CAP_YT_SCHEDULE_DAYS.filter(d => d < daysLeft - 0.5).map(d => ({
        id: `d-${d}`,
        daysLeft: d,
        isNow: false,
        isMaturity: false,
      })),
      { id: 'maturity', daysLeft: 0, isNow: false, isMaturity: true },
    ];

  const rows: CapYtExpiryScheduleRow[] = nodes.map(node => {
    const dateAt = maturityAt - node.daysLeft * DAY_MS;
    const accruedAtNode = node.isMaturity
      ? totalExpectedCap
      : node.isNow
        ? accruedCap
        : accruedCap + effectiveFuture * (daysLeft - node.daysLeft) / daysLeft;
    const progress = totalExpectedCap > 0 ? Math.min(1, accruedAtNode / totalExpectedCap) : 0;
    const accruedTargetRatio = capYtExpiryTargetRatio(progress, gamma);
    const targetHedgeCap = accruedTargetRatio * accruedAtNode;

    const tol = capYtEffectiveTolerance(params, node.daysLeft, capPriceUsd, CAP_YT_EXPIRY_TOLERANCE_FLOOR);
    const marginPerCapUsd = capPriceUsd * (tol.multiple * (1 + CAP_YT_MAINTENANCE_MARGIN_RATE) - 1);
    const marginCapHedgeCap = params.marginBudgetUsd !== null && marginPerCapUsd > 0
      ? params.marginBudgetUsd / marginPerCapUsd
      : null;
    const marginBinding = marginCapHedgeCap !== null && marginCapHedgeCap < targetHedgeCap;
    const recommendedHedgeCap = marginBinding ? marginCapHedgeCap! : targetHedgeCap;

    const requiredMarginUsd = recommendedHedgeCap * marginPerCapUsd;
    const targetRequiredMarginUsd = targetHedgeCap * marginPerCapUsd;

    return {
      id: node.id,
      dateAt,
      dateUtc: fmtUtcDateYmd(dateAt),
      daysLeft: node.daysLeft,
      isNow: node.isNow,
      isMaturity: node.isMaturity,
      accruedCap: accruedAtNode,
      progress,
      accruedTargetRatio,
      totalTargetRatio: totalExpectedCap > 0 ? targetHedgeCap / totalExpectedCap : null,
      recommendedTotalRatio: totalExpectedCap > 0 ? recommendedHedgeCap / totalExpectedCap : null,
      targetHedgeCap,
      marginCapHedgeCap,
      marginBinding,
      recommendedHedgeCap,
      toleranceMultiple: tol.multiple,
      ceilingPriceUsd: tol.ceilingPriceUsd,
      ceilingExceeded: tol.ceilingExceeded,
      marginPerCapUsd,
      requiredMarginUsd,
      targetRequiredMarginUsd,
      requiredMarginToRewardRatio: totalRewardUsd > 0 ? requiredMarginUsd / totalRewardUsd : null,
      targetMarginToRewardRatio: totalRewardUsd > 0 ? targetRequiredMarginUsd / totalRewardUsd : null,
    };
  });

  return { gamma, totalExpectedCap, totalRewardUsd, rows };
}

interface StressPoint {
  ytTotal: number;
  expanded: boolean;
  tvlUsd: number | null;
  poolCap: number;
  futureCap: number;
}

/**
 * 币价变为 multiple 倍并维持到到期时的静态情景：全网合格 YT 按弹性迁移到新均衡，
 * 越过扩容门槛或已扩容则剩余奖励池按扩容池计算，剩余池按新规模均摊给本组 YT。
 */
function stressPoint(input: CapYtHedgePlanInput, ytTotal: number, tvl: number | null, currentPool: number, multiple: number): StressPoint {
  // 价格压力假设两者按同一弹性变化，各自从独立的基准起算。单改合格 YT 不动 TVL。
  const scale = Math.pow(multiple, multiple > 1 ? CAP_YT_TVL_ELASTICITY_UP : CAP_YT_TVL_ELASTICITY_DOWN);
  const scaled = Math.max(input.myYt, ytTotal * scale);
  const tvlUsd = tvl === null ? null : tvl * scale;
  const allocated = input.cumulativeCapAllocated!;
  const poolCap = input.daysLeft > 0
    ? capPoolAtTvl(currentPool, tvl === null ? null : Math.max(tvl, tvl * scale), input.expansionThresholdUsd, input.expandedPoolCap)
    : currentPool;
  const expanded = poolCap >= input.expandedPoolCap;
  const remaining = input.daysLeft > 0 ? Math.max(0, poolCap - allocated) : 0;
  const futureCap = scaled > 0 ? remaining * input.myYt / scaled : 0;
  return { ytTotal: scaled, tvlUsd, expanded, poolCap, futureCap };
}

/** 输入缺失（无全网规模、无价格或活动数据异常）或显式稀释目标小于本组持仓时返回 null，页面显示等待或校验提示。 */
export function buildCapYtHedgePlan(input: CapYtHedgePlanInput, params: CapYtHedgePlanParams): CapYtHedgePlan | null {
  const { pumpMultiple: k, marginBudgetUsd } = params;
  const mode: CapYtHedgeMode = params.mode === 'expiry' ? 'expiry' : 'pump';
  const gamma = normalizeExpiryGamma(params.gamma);
  if (!finitePos(input.ytTotal) || !finitePos(input.capPriceUsd) || !finiteNonNeg(input.cumulativeCapAllocated)) return null;
  if (!finiteNonNeg(input.accruedCap) || !finiteNonNeg(input.myYt) || !finiteNonNeg(input.hedgedCap)) return null;
  if (!finitePos(input.currentPoolCap) || !finitePos(input.basePoolCap) || !finitePos(input.expandedPoolCap) || !finitePos(input.expansionThresholdUsd)) return null;
  if (!Number.isFinite(input.daysLeft) || !Number.isFinite(k) || k <= 1) return null;

  const hasExplicitTarget = params.targetYtTotal !== null && params.targetYtTotal !== undefined;
  if (hasExplicitTarget && (!finitePos(params.targetYtTotal) || params.targetYtTotal < input.myYt)) {
    return null;
  }

  const price = input.capPriceUsd;
  const currentYtTotal = Math.max(input.ytTotal, input.myYt);
  const ytTotal = hasExplicitTarget ? params.targetYtTotal! : currentYtTotal;
  const allocated = input.cumulativeCapAllocated;
  const A = input.accruedCap;
  const tvl = params.targetTvlUsd ?? input.totalTvlUsd;
  if (tvl !== null && !finiteNonNeg(tvl)) return null;
  const thresholdMultiple = tvl && tvl > 0 ? input.expansionThresholdUsd / tvl : null;
  const currentPool = Math.max(input.basePoolCap, input.currentPoolCap);
  const at = (m: number) => stressPoint(input, ytTotal, tvl, currentPool, m);

  const base = at(1);
  const pumped = at(k);
  const totalExpectedCap = A + base.futureCap;
  const accrualProgress = totalExpectedCap > 0 ? Math.min(1, A / totalExpectedCap) : 0;

  // 容错倍数处「奖励估值涨幅 ≥ 空单亏损」：(A + f_k)·k − h·(k − 1) ≥ (A + f_1)，解得 h ≤ A + (k·f_k − f_1) / (k − 1)。
  const pumpSafeFutureCap = Math.max(0, (k * pumped.futureCap - base.futureCap) / (k - 1));
  let balancedFutureCap: number;
  if (base.expanded) {
    balancedFutureCap = base.futureCap * BALANCED_SHARE_AFTER_EXPANSION;
  } else {
    // 最差静态情景：规模停在扩容门槛下方、始终不触发扩容。
    const remainingBase = input.daysLeft > 0 ? Math.max(0, currentPool - allocated) : 0;
    balancedFutureCap = thresholdMultiple !== null ? remainingBase * input.myYt / (ytTotal * thresholdMultiple) : 0;
  }

  let recommendedFutureCap: number;
  let accruedTargetRatio: number;
  let targetHedgeCap: number;
  if (mode === 'expiry') {
    // 临到期渐进：绝不超空未发放的未来奖励，对已累计 CAP 按个人累计进度 s^γ 平滑爬坡至 100%。
    recommendedFutureCap = 0;
    accruedTargetRatio = capYtExpiryTargetRatio(accrualProgress, gamma);
    targetHedgeCap = accruedTargetRatio * A;
  } else {
    recommendedFutureCap = Math.min(balancedFutureCap, pumpSafeFutureCap, base.futureCap);
    targetHedgeCap = A + recommendedFutureCap;
    accruedTargetRatio = A > 0 ? targetHedgeCap / A : 0;
  }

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
  if (!base.expanded && thresholdMultiple !== null) {
    // 扩容前一刻是分段函数的低点，单独取一次。
    const edge = Math.pow(thresholdMultiple, 1 / CAP_YT_TVL_ELASTICITY_UP) * (1 - 1e-9);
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
      tvlUsd: rec.point.tvlUsd,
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

  const requiredMarginRecommendedUsd = recommendedHedgeCap * marginPerCapUsd;
  return {
    mode,
    gamma,
    pumpMultiple: k,
    currentYtTotal,
    effectiveYtTotal: ytTotal,
    effectivePoolCap: base.poolCap,
    expanded: base.expanded,
    isDilutedBaseline: hasExplicitTarget,
    accruedCap: A,
    futureCapNow: base.futureCap,
    totalExpectedCap,
    accrualProgress,
    accruedTargetRatio,
    totalTargetRatio: totalExpectedCap > 0 ? targetHedgeCap / totalExpectedCap : null,
    recommendedAccruedRatio: A > 0 ? recommendedHedgeCap / A : null,
    recommendedTotalRatio: totalExpectedCap > 0 ? recommendedHedgeCap / totalExpectedCap : null,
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
    requiredMarginRecommendedUsd,
    requiredMarginCurrentUsd: H * marginPerCapUsd,
    requiredMarginToRewardRatio: baseValue > 0 ? requiredMarginRecommendedUsd / baseValue : null,
    currentLiquidationMultiple,
    worstPumpNetUsd,
    worstPumpMultiple,
    stress,
  };
}
