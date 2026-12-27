import { canRoundScaled, groupPositiveInt } from '../shared/fast-format.ts';
// The options page's conversions, kept free of the DOM so they have unit tests (test/options-form.test.ts): the plan and
// start bodies, the net limit typed in the confirmation, the expiry payoff curve, the chain rows around the index and the
// per-task progress and amounts. Rules and wording follow the workbench Greeks page (modules/greeks/app/static/app.js,
// 2f0593d).
import { add, cmp, decimal } from '../../../src/decimal.ts';
import { CUSTOM_MAX_LEGS, OPTION_SYMBOL_RE } from '../../../src/options/strategy.ts';
import type { ChainRow, CustomHedgeInput, CustomLegInput, DeskStrategyMode, Execution, Hedge, M50View, OptionType, OptionsState, OrderRow, PerformanceGroup, PerformancePoint, PerformanceSeries, PerformanceView, Plan, PlanHedge, Preview, PreviewLeg, RfqQuote, RfqRecord, RfqView, ScheduleView, Side, StrategyMode, Task, TaskStatus, TaskStrategyMode, TrackedGroupView } from './options-types.ts';

export const ACTIVE_STATUSES: readonly TaskStatus[] = ['accepted', 'running', 'stopping', 'recovering', 'recovery_needed'];
export const isActive = (task: Pick<Task, 'status'>): boolean => ACTIVE_STATUSES.includes(task.status);
export const STATUS_TEXT: Record<TaskStatus, string> = {
  accepted: '已受理', running: '执行中', stopping: '请求停止 · 正在核对', recovering: '恢复中 · 正在核对', recovery_needed: '状态待核对',
  completed: '全部成交', stopped: '已停止', partial: '部分成交 · 已结束', failed: '执行失败',
};
export const strategyName = (mode: TaskStrategyMode | null | undefined): string =>
  mode === 'short_strangle' ? '双腿卖出' : mode === 'trend_m50' ? 'M50 均线择边' : mode === 'ai_custom' ? 'AI 提案组合' : mode === 'manual_custom' ? '自定义组合' : '四腿铁鹰';
/** Legs of a mode, for the open button and the risk checkbox. */
export const legWord = (mode: DeskStrategyMode): string =>
  mode === 'trend_m50' ? '单腿' : mode === 'short_strangle' ? '两腿' : mode === 'manual_custom' ? '自定义组合' : '四腿';
const sideText = (side: 'Put' | 'Call'): string => `卖 ${side}`;
/** M50: the day's signal and what it asks of the tracked strategy, as the desk shows it. */
export function m50Summary(view: M50View | null | undefined): { signal: string; action: string } {
  if (!view) return { signal: '读取中', action: '' };
  const signal = view.signal ? `${view.signal.day} · 指数 ${Math.round(view.signal.index).toLocaleString('en-US')} ${view.signal.side === 'Put' ? '>' : '≤'} MA50 ${Math.round(view.signal.ma).toLocaleString('en-US')}` : view.error ? `${view.day} 信号读取失败：${view.error}` : `${view.day} 信号计算中（08:15 UTC 后）`;
  const action = view.action === 'open' ? `建议开仓：${sideText(view.signal!.side)}`
    : view.action === 'hold' ? `持有：${sideText(view.trackedSide ?? view.signal!.side)}，方向与信号一致`
    : view.action === 'switch' ? `建议换边：先平仓${view.trackedSide ? sideText(view.trackedSide) : ''}，再开${sideText(view.signal!.side)}`
    : view.action === 'settling' ? '跟踪腿已到期，等待交割退役后再开仓'
    : view.action === 'other_strategy' ? '跟踪中的是其他策略，平掉后才能开 M50'
    : `没有当天信号，暂不能开仓${view.trackedSide ? `（持有${sideText(view.trackedSide)}）` : ''}`;
  return { signal, action };
}
export const QUANTITY_PRESETS = ['0.01', '0.05', '0.1', '0.25', '0.5', '1'] as const;

const QUANTITY = /^\d{1,4}(\.\d{1,8})?$/;
/** The per-leg quantity typed or picked: a positive decimal of at most 8 places, or null. */
export function parseQuantity(text: string): string | null {
  const value = text.trim();
  return QUANTITY.test(value) && Number(value) > 0 ? value.replace(/^0+(?=\d)/, '') : null;
}

/** hedgeRatioPct: M50 opening only, the BTC perpetual as a percentage of the option quantity; null leaves it out. */
export function planBody(
  operation: 'open' | 'close',
  quantity: string,
  mode: DeskStrategyMode,
  hedgeRatioPct: number | null = null,
  closeGroupId: string | null = null,
  customLegs: readonly CustomLegInput[] = [],
  customHedge: CustomHedgeInput | null = null,
): Record<string, unknown> {
  if (operation === 'open') {
    if (mode === 'manual_custom') {
      return { operation, mode, legs: customLegs, ...(customHedge ? { hedge: customHedge } : {}) };
    }
    return { operation, quantity, mode, ...(mode === 'trend_m50' && hedgeRatioPct !== null ? { hedgeRatioPct } : {}) };
  }
  return closeGroupId ? { operation, groupId: closeGroupId } : { operation };
}

const MONTH_INDEX: Readonly<Record<string, number>> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};
const SYMBOL_PARTS_RE = /^BTC-(\d{1,2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{2})-(\d+(?:\.\d+)?)-(C|P)(?:-USDT|-USDC)?$/;

export interface OptionSymbolMeta {
  expiryTag: string;
  expiryMs: number | null;
  strike: number;
  optionType: OptionType;
}

/** Parses strike, option type and UTC 08:00 expiry from a Bybit BTC option symbol. */
export function parseOptionSymbolMeta(symbol: string): OptionSymbolMeta | null {
  const match = SYMBOL_PARTS_RE.exec(symbol.trim().toUpperCase());
  if (!match) return null;
  const day = Number(match[1]);
  const month = MONTH_INDEX[match[2]!];
  const year = 2000 + Number(match[3]);
  const strike = Number(match[4]);
  if (!Number.isInteger(day) || day < 1 || day > 31 || month === undefined || !Number.isFinite(strike) || strike <= 0) return null;
  const expiryMs = Date.UTC(year, month, day, 8, 0, 0);
  const check = new Date(expiryMs);
  const validDate = check.getUTCFullYear() === year && check.getUTCMonth() === month && check.getUTCDate() === day;
  return {
    expiryTag: `${match[1]}${match[2]}${match[3]}`,
    expiryMs: validDate ? expiryMs : null,
    strike,
    optionType: match[5] === 'C' ? 'Call' : 'Put',
  };
}

/** Sum of positive option leg quantities as exact decimal string; null when any leg quantity is missing/invalid. */
export function sumCustomOptionQty(legs: readonly Pick<CustomLegInput, 'qty'>[]): string | null {
  if (!legs.length) return null;
  let total = '0';
  for (const leg of legs) {
    const qty = parseQuantity(leg.qty);
    if (qty === null) return null;
    total = add(total, decimal(qty, 'positive'));
  }
  return total;
}

function normalizeJsonSide(value: unknown): Side | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'buy') return 'Buy';
  if (trimmed === 'sell') return 'Sell';
  return null;
}

function normalizeJsonQty(value: unknown): { ok: true; qty: string } | { ok: false; negative: boolean } {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false, negative: false };
    if (value < 0) return { ok: false, negative: true };
    const text = String(value);
    const parsed = parseQuantity(text);
    return parsed ? { ok: true, qty: decimal(parsed, 'positive') } : { ok: false, negative: false };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('-')) return { ok: false, negative: true };
    const parsed = parseQuantity(trimmed);
    return parsed ? { ok: true, qty: decimal(parsed, 'positive') } : { ok: false, negative: false };
  }
  return { ok: false, negative: false };
}

/** Validates custom fixed-target perpetual input against the sum of option leg quantities. */
export function parseCustomHedge(
  side: 'off' | Side,
  qtyText: string,
  plannedOptionQty: string | null,
): { hedge: CustomHedgeInput | null; error: string | null } {
  if (side === 'off') return { hedge: null, error: null };
  const trimmed = qtyText.trim();
  if (trimmed.startsWith('-')) return { hedge: null, error: 'BTC 永续目标数量须为正数（方向由「买入开多 / 卖出开空」选择）' };
  const parsed = parseQuantity(trimmed);
  if (parsed === null) return { hedge: null, error: 'BTC 永续目标数量须为正数（最多 8 位小数）' };
  const normalized = decimal(parsed, 'positive');
  if (plannedOptionQty !== null && cmp(normalized, plannedOptionQty) > 0) {
    return { hedge: null, error: `BTC 永续目标数量 ${normalized} 不能超过期权各腿计划数量之和 ${plannedOptionQty}` };
  }
  return { hedge: { side, qty: normalized }, error: null };
}

/** Validates and parses pasted strategy JSON into 1–4 option legs and an optional fixed-target BTC perpetual hedge. */
export function parseCustomStrategyJson(
  raw: string,
): { ok: true; legs: CustomLegInput[]; hedge: CustomHedgeInput | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '请先粘贴策略 JSON' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return { ok: false, error: `JSON 格式无效：${error instanceof Error ? error.message : String(error)}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: '策略 JSON 须为对象（例如 {"legs":[...],"hedge":{...}}）' };
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.legs)) {
    return { ok: false, error: '策略 JSON 缺少 legs 数组' };
  }
  if (obj.legs.length < 1 || obj.legs.length > CUSTOM_MAX_LEGS) {
    return { ok: false, error: `自定义组合须包含 1 到 ${CUSTOM_MAX_LEGS} 条合约腿（当前 ${obj.legs.length} 条）` };
  }
  const legs: CustomLegInput[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < obj.legs.length; i++) {
    const rawLeg = obj.legs[i];
    if (typeof rawLeg !== 'object' || rawLeg === null || Array.isArray(rawLeg)) {
      return { ok: false, error: `第 ${i + 1} 条腿格式无效，须为包含 symbol、side、qty 的对象` };
    }
    const entry = rawLeg as Record<string, unknown>;
    const symbol = typeof entry.symbol === 'string' ? entry.symbol.trim().toUpperCase() : '';
    if (!OPTION_SYMBOL_RE.test(symbol)) {
      return { ok: false, error: `第 ${i + 1} 条腿合约格式无效：${symbol || '(空)'}（示例：BTC-25DEC26-47000-P-USDT）` };
    }
    if (seen.has(symbol)) {
      return { ok: false, error: `组合包含重复合约：${symbol}` };
    }
    seen.add(symbol);
    const side = normalizeJsonSide(entry.side);
    if (!side) {
      return { ok: false, error: `第 ${i + 1} 条腿（${symbol}）方向无效，须为 Buy 或 Sell` };
    }
    const qtyRes = normalizeJsonQty(entry.qty);
    if (!qtyRes.ok) {
      return { ok: false, error: `第 ${i + 1} 条腿（${symbol}）数量无效，须为正数（最多 8 位小数）` };
    }
    legs.push({ symbol, side, qty: qtyRes.qty });
  }

  let hedge: CustomHedgeInput | null = null;
  if (obj.hedge !== undefined && obj.hedge !== null) {
    if (typeof obj.hedge !== 'object' || Array.isArray(obj.hedge)) {
      return { ok: false, error: 'hedge 字段须为包含 side、qty 的对象，或省略/设为 null' };
    }
    const h = obj.hedge as Record<string, unknown>;
    const side = normalizeJsonSide(h.side);
    if (!side) {
      return { ok: false, error: '永续对冲方向（hedge.side）无效，须为 Buy 或 Sell' };
    }
    const qtyRes = normalizeJsonQty(h.qty);
    if (!qtyRes.ok) {
      return {
        ok: false,
        error: qtyRes.negative
          ? '永续对冲数量（hedge.qty）须为正数（用 side: "Sell" 表示卖出开空），不能填负数'
          : '永续对冲数量（hedge.qty）无效，须为正数（最多 8 位小数）',
      };
    }
    const totalOptionQty = sumCustomOptionQty(legs)!;
    if (cmp(qtyRes.qty, totalOptionQty) > 0) {
      return { ok: false, error: `永续目标数量 ${qtyRes.qty} 超过期权各腿计划数量之和 ${totalOptionQty}` };
    }
    hedge = { side, qty: qtyRes.qty };
  }
  return { ok: true, legs, hedge };
}

/** Validates edited custom legs and optional perpetual hedge before calling preview or plan APIs. */
export function validateCustomDraft(
  legs: readonly CustomLegInput[],
  hedgeSide: 'off' | Side,
  hedgeQtyText: string,
): { legs: CustomLegInput[]; hedge: CustomHedgeInput | null; plannedOptionQty: string; error: string | null } {
  if (legs.length < 1 || legs.length > CUSTOM_MAX_LEGS) {
    return { legs: [], hedge: null, plannedOptionQty: '0', error: `请添加 1 到 ${CUSTOM_MAX_LEGS} 条合约腿` };
  }
  const normalized: CustomLegInput[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i]!;
    const symbol = leg.symbol.trim().toUpperCase();
    if (!OPTION_SYMBOL_RE.test(symbol)) {
      return { legs: [], hedge: null, plannedOptionQty: '0', error: `第 ${i + 1} 条腿尚未选择有效合约` };
    }
    if (seen.has(symbol)) {
      return { legs: [], hedge: null, plannedOptionQty: '0', error: `包含重复合约：${symbol}` };
    }
    seen.add(symbol);
    const qty = parseQuantity(leg.qty);
    if (qty === null) {
      return { legs: [], hedge: null, plannedOptionQty: '0', error: `${symbol} 数量须为正数（最多 8 位小数）` };
    }
    normalized.push({ symbol, side: leg.side, qty: decimal(qty, 'positive') });
  }
  const plannedOptionQty = sumCustomOptionQty(normalized)!;
  const hedgeParsed = parseCustomHedge(hedgeSide, hedgeQtyText, plannedOptionQty);
  return {
    legs: normalized,
    hedge: hedgeParsed.hedge,
    plannedOptionQty,
    error: hedgeParsed.error,
  };
}

export const customPreviewBody = (legs: readonly CustomLegInput[], hedge: CustomHedgeInput | null): Record<string, unknown> =>
  ({ legs, ...(hedge ? { hedge } : {}) });

/** Normalizes tracked groups from new multi-group state or legacy single-group `state.tracked`. */
export function normalizeTrackedGroups(
  state: Pick<OptionsState, 'tracked' | 'trackedGroups'> | null | undefined,
): TrackedGroupView[] {
  if (!state) return [];
  if (Array.isArray(state.trackedGroups)) return state.trackedGroups;
  if (state.tracked.groupId && state.tracked.legs.length) {
    return [{
      groupId: state.tracked.groupId,
      mode: state.tracked.mode,
      acceptedAt: null,
      aiProposalId: null,
      riskType: null,
      reservedMarginUsd: null,
      reservedLossUsd: null,
      legs: state.tracked.legs.map(leg => ({ symbol: leg.symbol, side: leg.side, size: leg.size, expiry: null })),
    }];
  }
  return [];
}

export const HEDGE_PRESETS = ['25', '50', '75', '100'] as const;
/** The perpetual's share of the option quantity: a whole percentage from 1 to 100, or null. */
export function parseHedgeRatio(text: string): number | null {
  const value = text.trim();
  return /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 100 ? Number(value) : null;
}
const hedgeSideWord = (side: 'Buy' | 'Sell'): string => side === 'Buy' ? '买入开多' : '卖出开空';
const heldWord = (held: string | null): string => held === null ? '未读取' : Number(held) === 0 ? '无' : `${Number(held) > 0 ? '多' : '空'} ${held.replace(/^-/, '')}`;
/** The confirmation's lines for the perpetual: what will be sent if the option leg fills in full. */
export function hedgePlanLines(hedge: PlanHedge): { order: string; detail: string; note: string } {
  const sends = Number(hedge.orderQty) > 0;
  const basis = hedge.fixedTargetQty !== undefined
    ? `固定目标 ${hedge.fixedTargetQty} BTC，按期权实际成交比例缩放`
    : `期权数量的 ${hedge.ratioPct}%`;
  return {
    order: sends ? `${hedgeSideWord(hedge.side)} ${hedge.orderQty} BTC` : '不下单',
    detail: `目标 ${hedge.targetQty} BTC（${basis}）· 现有持仓 ${heldWord(hedge.heldQty)}${sends && hedge.referencePrice ? ` · IOC 限价约 ${hedge.referencePrice}${hedge.notionalUsd === null ? '' : `，名义 ${money(hedge.notionalUsd)}`}` : ''}`,
    note: hedge.note ?? '',
  };
}
/** The task card's line for the perpetual. */
export function hedgeTaskLine(hedge: Hedge): { label: string; tone: 'profit' | 'loss' | 'muted'; detail: string } {
  const label = hedge.status === 'filled' ? '已成交' : hedge.status === 'partial' ? '部分成交，其余已撤' : hedge.status === 'unfilled' ? '未成交，已撤' : hedge.status === 'not_sent' ? '未下单'
    : hedge.status === 'skipped' ? '未下单' : hedge.status === 'pending' ? '等待期权腿结束' : hedge.status === 'sending' ? '正在下单' : '状态未确认，请到交易所核对';
  const tone = hedge.status === 'filled' ? 'profit' : hedge.status === 'pending' || hedge.status === 'skipped' || hedge.status === 'sending' ? 'muted' : 'loss';
  const parts = [
    hedge.fixedTargetQty !== undefined
      ? `固定目标 ${hedge.fixedTargetQty} BTC${hedge.optionQty !== null && hedge.plannedOptionQty !== undefined ? `（期权成交 ${hedge.optionQty}/${hedge.plannedOptionQty}）` : ''}`
      : `期权数量的 ${hedge.ratioPct}%`,
  ];
  if (hedge.targetQty !== null) parts.push(`目标 ${hedge.targetQty}`);
  if (hedge.heldQty !== null) parts.push(`下单前持仓 ${heldWord(hedge.heldQty)}`);
  if (hedge.orderQty !== null) parts.push(`委托 ${hedge.orderQty} @ ${hedge.price ?? '--'}`, `成交 ${hedge.filledQty}${hedge.avgPrice ? ` @ ${hedge.avgPrice}` : ''}`);
  return { label, tone, detail: parts.join(' · ') };
}

export type AllowanceUnit = 'usd' | 'pct';
export const PCT_ALLOWANCE_PRESETS = ['0', '1', '2', '5', '10'] as const;
const MAX_NET_LIMIT_USD = 10_000_000;
const PCT_BASE_MIN_USD = 1e-4;

const normalizeZero = (value: number): number => Object.is(value, -0) || value === 0 ? 0 : value;

/**
 * Floors toward the looser net side (lower net income / higher net cost) to 4 decimals.
 * The +1e-6 scaled offset absorbs IEEE-754 decimal arithmetic noise (1e-10 USD < engine EPSILON 1e-9)
 * without making the resulting limit stricter than the plan's own estimate.
 */
const floorNet4 = (value: number): number => normalizeZero(Math.floor(value * 10_000 + 1e-6) / 10_000);

/** 「对手价立即成交」 is offered whenever a manual opening or closing plan carries the far-side estimate. */
export const takerAvailable = (plan: Plan): boolean => plan.taker !== undefined;
export const planLimit = (plan: Plan, taker = false): number | null => {
  const far = takerAvailable(plan) && taker ? plan.taker! : null;
  if (plan.operation === 'open') return far ? (far.minNetIncomeUsd ?? far.estimatedNetUsd) : plan.minNetIncomeUsd;
  return far ? (far.maxNetCostUsd ?? normalizeZero(-far.estimatedNetUsd)) : plan.maxNetCostUsd;
};
export interface PlanFigures {
  price: (symbol: string, passive: number) => number;
  grossUsd: number;
  feeUsd: number;
  netUsd: number;
  marginUsd: number;
  riskFallbackPassive: boolean;
  maxLossUsd: number | null;
  unboundedLoss: boolean;
  riskRefusal: string | null;
}
/** The prices, amounts and opening risk figures the confirmation shows: passive, or far-side when taker is chosen. */
export function planFigures(plan: Plan, taker: boolean): PlanFigures {
  const far = takerAvailable(plan) && taker ? plan.taker! : null;
  if (!far) {
    return {
      price: (_symbol, passive) => passive,
      grossUsd: plan.estimatedGrossUsd,
      feeUsd: plan.estimatedFeeUsd,
      netUsd: plan.estimatedNetUsd,
      marginUsd: plan.estimatedMarginUsd,
      riskFallbackPassive: false,
      maxLossUsd: plan.unboundedLoss ? null : (plan.maxLossUsd ?? null),
      unboundedLoss: plan.unboundedLoss,
      riskRefusal: null,
    };
  }
  const hasTakerRisk = plan.operation === 'open' && typeof far.estimatedMarginUsd === 'number' && Number.isFinite(far.estimatedMarginUsd);
  const unboundedLoss = hasTakerRisk ? (far.unboundedLoss ?? plan.unboundedLoss) : plan.unboundedLoss;
  const maxLossUsd = unboundedLoss
    ? null
    : hasTakerRisk
      ? (far.maxLossUsd !== undefined ? far.maxLossUsd : (plan.maxLossUsd ?? null))
      : (plan.maxLossUsd ?? null);
  return {
    price: (symbol, passive) => far.prices[symbol] ?? passive,
    grossUsd: far.estimatedGrossUsd,
    feeUsd: far.estimatedFeeUsd,
    netUsd: far.estimatedNetUsd,
    marginUsd: hasTakerRisk ? far.estimatedMarginUsd! : plan.estimatedMarginUsd,
    riskFallbackPassive: plan.operation === 'open' && !hasTakerRisk,
    maxLossUsd,
    unboundedLoss,
    riskRefusal: plan.operation === 'open' ? (far.riskRefusal ?? null) : null,
  };
}

/** Sign-aware wording for how much worse taker net USD is compared to the passive estimate (used for both open & close). */
export function takerNetDiffText(passiveNetUsd: number, takerNetUsd: number): string {
  const delta = passiveNetUsd - takerNetUsd;
  if (!(delta > 0)) return '没有更差';
  if (passiveNetUsd >= 0 && takerNetUsd >= 0) return `少收 ${money(delta)}`;
  if (passiveNetUsd <= 0) return `多支出 ${money(delta)}`;
  return `净额变差 ${money(delta)}（由净收入转为净支出）`;
}

/**
 * Signed estimated net USD (positive = net income, negative = net cost) shared by opening and closing plans.
 * Anchors to the plan's own numeric limit when present (negated for close) so UI floor and backend reserveNet stay aligned.
 */
export function planBaseNet(plan: Plan, taker = false): number {
  const limit = planLimit(plan, taker);
  if (limit !== null && Number.isFinite(limit)) return normalizeZero(plan.operation === 'open' ? limit : -limit);
  return normalizeZero(planFigures(plan, taker).netUsd);
}

export const planPctBase = (plan: Plan, taker = false): number => {
  const base = planBaseNet(plan, taker);
  return Number.isFinite(base) ? Math.abs(base) : 0;
};

export const planPctAvailable = (plan: Plan, taker = false): boolean => {
  const base = planPctBase(plan, taker);
  return Number.isFinite(base) && base >= PCT_BASE_MIN_USD;
};

export interface PlanAllowanceOk {
  ok: true;
  unit: AllowanceUnit;
  inputValue: number;
  baseNetUsd: number;
  pctBaseUsd: number;
  allowanceUsd: number;
  resultingNetUsd: number;
  limitField: 'minNetIncomeUsd' | 'maxNetCostUsd';
  limitValue: number;
}

export type PlanAllowanceResult = PlanAllowanceOk | { ok: false; error: string };

/**
 * Converts a non-negative slippage/concession allowance (USD or % of |baseNetUsd|) into the signed resulting net floor
 * and the exact backend wire limit (`minNetIncomeUsd` for open, `maxNetCostUsd` for close). Single source of truth for
 * both the dialog preview and submission body.
 */
export function resolvePlanAllowance(
  plan: Plan,
  allowanceText: string,
  unit: AllowanceUnit = 'usd',
  taker = false,
): PlanAllowanceResult {
  const baseNetUsd = planBaseNet(plan, taker);
  if (!Number.isFinite(baseNetUsd)) return { ok: false, error: '当前方案缺少有效预估净额，请重新核对' };
  const pctBaseUsd = Math.abs(baseNetUsd);
  const pctOk = pctBaseUsd >= PCT_BASE_MIN_USD;
  if (unit === 'pct' && !pctOk) return { ok: false, error: '预估净额为 0，请改用 USD 输入允许让步' };

  const text = allowanceText.trim();
  let inputValue = 0;
  if (text !== '') {
    if (/^[-−]/.test(text)) return { ok: false, error: '允许让步不能为负数' };
    if (!/^\d+(\.\d+)?$/.test(text)) return { ok: false, error: unit === 'pct' ? '允许让步比例须为非负数字（%）' : '允许让步须为非负数字（USD）' };
    inputValue = Number(text);
    if (!Number.isFinite(inputValue)) return { ok: false, error: unit === 'pct' ? '允许让步比例无效' : '允许让步无效' };
    if (unit === 'pct' && inputValue > 100) return { ok: false, error: '允许让步比例不能超过 100%，更大让步请改用 USD 输入' };
    if (unit === 'usd' && inputValue > MAX_NET_LIMIT_USD) return { ok: false, error: '允许让步不能超过 10,000,000 USD' };
  }

  const allowanceUsd = normalizeZero(unit === 'pct' ? pctBaseUsd * (inputValue / 100) : inputValue);
  if (!Number.isFinite(allowanceUsd)) return { ok: false, error: '允许让步换算超出有效范围' };

  const rawNetUsd = baseNetUsd - allowanceUsd;
  const resultingNetUsd = floorNet4(rawNetUsd);
  if (!Number.isFinite(resultingNetUsd) || Math.abs(resultingNetUsd) > MAX_NET_LIMIT_USD) {
    return { ok: false, error: '允许让步过大，换算后的成交底线超出上限（10,000,000 USD）' };
  }

  const limitField = plan.operation === 'open' ? 'minNetIncomeUsd' : 'maxNetCostUsd';
  const limitValue = normalizeZero(plan.operation === 'open' ? resultingNetUsd : -resultingNetUsd);
  return { ok: true, unit, inputValue, baseNetUsd, pctBaseUsd, allowanceUsd, resultingNetUsd, limitField, limitValue };
}

export const formatAllowanceNumber = (value: number): string => normalizeZero(value).toLocaleString('en-US', { maximumFractionDigits: 4 });
const formatPositiveMagnitude = (value: number): string => value > 0 && value < 0.0001 ? '< 0.0001' : formatAllowanceNumber(value);

export function formatPlanFloor(resolved: PlanAllowanceOk, taker = false): { headline: string; detail: string; tone: 'profit' | 'loss' | 'neutral' } {
  const { resultingNetUsd, baseNetUsd, pctBaseUsd, allowanceUsd, unit, inputValue } = resolved;
  const absText = formatAllowanceNumber(Math.abs(resultingNetUsd));
  const headline = resultingNetUsd > 0
    ? `最低净收入 +${absText} USD`
    : resultingNetUsd < 0
      ? `最多净支出 ${absText} USD`
      : '不低于 0 USD（不接受净支出）';
  const tone = resultingNetUsd > 0 ? 'profit' : resultingNetUsd < 0 ? 'loss' : 'neutral';
  const basisLabel = taker ? '对手价预估' : '当前预估';
  const detail = unit === 'pct'
    ? inputValue === 0
      ? `含预估手续费 · 按${basisLabel}净额基数 ${formatAllowanceNumber(pctBaseUsd)} USD，当前不让步`
      : `含预估手续费 · 按${basisLabel}净额基数 ${formatAllowanceNumber(pctBaseUsd)} USD × ${formatPositiveMagnitude(inputValue)}% = 让步 ${formatPositiveMagnitude(allowanceUsd)} USD`
    : allowanceUsd === 0
      ? `含预估手续费 · 按${basisLabel}净额不让步`
      : `含预估手续费 · ${basisLabel} ${signedMoney(baseNetUsd)} 最多让步 ${formatPositiveMagnitude(allowanceUsd)} USD`;
  return { headline, detail, tone };
}

/**
 * Builds the task-start request body from the confirmation dialog's non-negative allowance (USD or %).
 * Empty input is treated as 0 allowance; the wire field stays `minNetIncomeUsd` (open) / `maxNetCostUsd` (close).
 */
export function startBody(
  plan: Plan,
  requestId: string,
  allowanceText: string,
  unit: AllowanceUnit = 'usd',
  taker = false,
): { body: Record<string, unknown> } | { error: string } {
  const takerOn = takerAvailable(plan) && taker;
  const resolved = resolvePlanAllowance(plan, allowanceText, unit, takerOn);
  if (!resolved.ok) return { error: resolved.error };
  const body: Record<string, unknown> = {
    planId: plan.planId,
    requestId,
    confirmLive: true,
    ...(takerOn ? { execution: 'taker' } : {}),
    [resolved.limitField]: resolved.limitValue,
  };
  return { body };
}

type PayoffInputLeg = Pick<PreviewLeg, 'side' | 'optionType' | 'strike' | 'qty'> & Partial<Omit<PreviewLeg, 'delta'>> & { delta?: number | null };

/** The expiry P&L of the previewed strategy at one index price, as the workbench draws it (USD, net credit included). */
export function payoffAt(price: number, preview: { netCreditUsd: number; legs: readonly PayoffInputLeg[] }): number {
  let value = preview.netCreditUsd;
  for (const leg of preview.legs) {
    const intrinsic = leg.optionType === 'Call' ? Math.max(price - leg.strike, 0) : Math.max(leg.strike - price, 0);
    value += (leg.side === 'Buy' ? 1 : -1) * intrinsic * Number(leg.qty);
  }
  return value;
}
export interface PayoffCurve { low: number; high: number; samples: { price: number; pnl: number }[]; breakevens: number[]; min: number; max: number }

/** Solve on the non-negative price axis independently of the chart. A zero plateau contributes its boundaries
 * adjoining non-flat segments. A touch at a shared strike is a single root. */
function payoffRoots(preview: { netCreditUsd: number; legs: readonly PayoffInputLeg[] }, strikes: readonly number[]): number[] {
  const roots = new Set<number>();
  const valueAt = (price: number) => {
    const pnl = payoffAt(price, preview);
    return Math.abs(pnl) < 1e-9 ? 0 : pnl;
  };
  let left = 0, start = valueAt(0);
  for (const right of strikes) {
    const end = valueAt(right);
    if (start !== end) {
      if (start === 0) roots.add(left);
      else if (end === 0) roots.add(right);
      else if ((start < 0) !== (end < 0)) roots.add(left + start * (right - left) / (start - end));
    }
    left = right;
    start = end;
  }
  // Above the last strike only calls contribute to the slope. Sum decimal quantities before converting to
  // avoid e.g. 0.1 + 0.2 - 0.3 producing a fictitious root far beyond the strikes.
  const slope = Number(add(...preview.legs.filter(leg => leg.optionType === 'Call').map(leg => leg.side === 'Buy' ? leg.qty : `-${leg.qty}`)));
  if (slope !== 0) {
    const root = left - start / slope;
    if (Number.isFinite(root) && root >= left) roots.add(root);
  }
  return [...roots];
}

/** Keep 121 chart points, with all kinks and breakevens represented even for a very narrow spread. */
export function payoffCurve(preview: { netCreditUsd: number; legs: readonly PayoffInputLeg[]; index?: number | null }): PayoffCurve | null {
  if (!preview.legs.length) return null;
  const strikes = [...new Set(preview.legs.map(leg => leg.strike))].sort((a, b) => a - b);
  const breakevens = payoffRoots(preview, strikes);
  // A single strike (M50 single leg, or a same-strike straddle/synthetic) has no spread width: span 25% of strike
  // (~±8% after 0.32 margins) and include spot so the spot line stays visible.
  const single = strikes.length === 1, index = preview.index;
  const bounds = [...strikes, ...breakevens, ...(single && typeof index === 'number' && index > 0 ? [index] : [])];
  const first = Math.min(...bounds), last = Math.max(...bounds), span = Math.max(1_000, last - first, single ? strikes[0]! * 0.25 : 0);
  const low = Math.max(0, first - span * 0.32), high = last + span * 0.32;
  const knots = [...new Set([low, ...strikes, ...breakevens, high])].sort((a, b) => a - b);
  const samples = [{ price: low, pnl: payoffAt(low, preview) }];
  for (let i = 1; i < knots.length; i++) {
    const a = knots[i - 1]!, b = knots[i]!;
    const count = Math.ceil((121 - samples.length) / (knots.length - i));
    for (let j = 1; j <= count; j++) {
      const price = j === count ? b : a + (b - a) * j / count;
      samples.push({ price, pnl: payoffAt(price, preview) });
    }
  }
  const values = samples.map(point => point.pnl);
  return { low, high, samples, breakevens, min: Math.min(...values, 0), max: Math.max(...values, 0) };
}

const DAY_MS = 86_400_000;
const M50_MIN_MS = 2 * DAY_MS;
const M50_TARGET_MS = 14 * DAY_MS;
const EXPIRY_MS_MIN = 1_000_000_000_000;
const EXPIRY_MS_MAX = 9_999_999_999_999;
const UTC_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const isUtcSunday = (ms: number): boolean => new Date(ms).getUTCDay() === 0;

/** Path for GET /api/options/market, keeping valid 13-digit ms timestamps only. */
export const marketPath = (expiry: number | null): string =>
  expiry !== null && Number.isSafeInteger(expiry) && expiry >= EXPIRY_MS_MIN && expiry <= EXPIRY_MS_MAX
    ? `/api/options/market?expiry=${expiry}`
    : '/api/options/market';

/** Mirrors engine.ts marketView(null): earliest Sunday expiry in `expiries`, else first expiry. */
export function defaultMarketExpiry(expiries: readonly number[]): number | null {
  if (!expiries.length) return null;
  const sorted = [...new Set(expiries)].sort((a, b) => a - b);
  return sorted.find(isUtcSunday) ?? sorted[0] ?? null;
}

/** Fallback strategy expiry when preview is temporarily unavailable (e.g. M50 pre-08:15 no_signal or risk refusal). */
export function fallbackStrategyExpiry(mode: DeskStrategyMode, expiries: readonly number[], now: number | null): number | null {
  const sorted = [...new Set(expiries)].sort((a, b) => a - b);
  if (!sorted.length) return null;
  if (mode !== 'trend_m50') {
    const future = now !== null && Number.isFinite(now) ? sorted.filter(expiry => expiry > now) : sorted;
    return future.find(isUtcSunday) ?? future[0] ?? sorted[0] ?? null;
  }
  if (now === null || !Number.isFinite(now)) return null;
  const eligible = sorted.filter(expiry => expiry - now >= M50_MIN_MS);
  if (!eligible.length) return null;
  return eligible.reduce((best, expiry) => Math.abs(expiry - now - M50_TARGET_MS) < Math.abs(best - now - M50_TARGET_MS) ? expiry : best);
}

/**
 * Resolves the `expiry` query param for `GET /api/options/market`:
 * - When the user picked an expiry (`selectedExpiry !== null`), request that expiry;
 * - Otherwise follow `recommendedExpiry`, omitting `?expiry=` whenever it already matches the backend's default.
 */
export function resolveChainRequestExpiry(
  selectedExpiry: number | null,
  recommendedExpiry: number | null,
  strategy: DeskStrategyMode,
  knownExpiries: readonly number[],
): number | null {
  if (selectedExpiry !== null) return selectedExpiry;
  if (recommendedExpiry === null) return null;
  if (!knownExpiries.length) return strategy === 'trend_m50' ? recommendedExpiry : null;
  return recommendedExpiry === defaultMarketExpiry(knownExpiries) ? null : recommendedExpiry;
}

/** Resolves the expiry shown in the chain header & selector without flashing on loading transitions. */
export function resolveViewingExpiry(
  marketExpiry: number | null | undefined,
  requestExpiry: number | null,
  recommendedExpiry: number | null,
  knownExpiries: readonly number[],
): number | null {
  if (marketExpiry !== null && marketExpiry !== undefined) return marketExpiry;
  if (requestExpiry !== null) return requestExpiry;
  if (!knownExpiries.length) return null;
  return recommendedExpiry ?? defaultMarketExpiry(knownExpiries);
}

/** Keeps the last confirmed strategy expiry while preview is pending (`loading`/`paused`/`offline`) without errors. */
export function stickyStrategyExpiry(
  lastRecommended: { key: string; expiry: number } | null,
  strategyKey: string,
  hasPreview: boolean,
  hasError: boolean,
): number | null {
  if (hasPreview || hasError || !lastRecommended || lastRecommended.key !== strategyKey) return null;
  return lastRecommended.expiry;
}

/** Formats remaining time to `expiry` from `referenceAt` (both ms). */
export function formatDte(expiry: number, referenceAt: number | null): string | null {
  if (referenceAt === null || !Number.isFinite(referenceAt)) return null;
  const diff = expiry - referenceAt;
  if (diff <= 0) return '已到期';
  if (diff < 3_600_000) return '<1h';
  if (diff < DAY_MS) return `${Math.round(diff / 3_600_000)}h`;
  return `${(diff / DAY_MS).toFixed(1)}d`;
}

/** Formats an option expiry `<option>` label in UTC with weekday, DTE and strategy marker. */
export function formatExpiryOption(expiry: number, referenceAt: number | null, recommendedExpiry: number | null): string {
  const date = new Date(expiry);
  const iso = date.toISOString().slice(0, 10);
  const weekday = UTC_WEEKDAYS[date.getUTCDay()] ?? '';
  const dte = formatDte(expiry, referenceAt);
  const parts = [`${iso} ${weekday}`];
  if (dte !== null) parts.push(dte);
  if (recommendedExpiry !== null && expiry === recommendedExpiry) parts.push('策略推荐');
  return parts.join(' · ');
}

export interface ChainLine { strike: number; call: ChainRow | null; put: ChainRow | null; atm: boolean; selected: boolean; reference: boolean }
/**
 * The 12 strikes nearest the index plus the strategy's own leg strikes (and, when browsing another expiry, any
 * matching strikes from `referenceStrikes`), ascending, with the call and the put of each.
 */
export function chainLines(
  rows: readonly ChainRow[],
  index: number | null,
  legSymbols: readonly string[],
  referenceStrikes: readonly number[] = [],
): ChainLine[] {
  const strikes = [...new Set(rows.map(row => row.strike))].sort((a, b) => a - b);
  if (!strikes.length) return [];
  const mid = index ?? strikes.reduce((a, b) => a + b, 0) / strikes.length;
  const atm = strikes.reduce((nearest, strike) => Math.abs(strike - mid) < Math.abs(nearest - mid) ? strike : nearest, strikes[0]!);
  const chosen = new Set(legSymbols);
  const strikeSet = new Set(strikes);
  const refSet = new Set(referenceStrikes.filter(strike => strikeSet.has(strike)));
  const legStrikes = rows.filter(row => chosen.has(row.symbol)).map(row => row.strike);
  const nearby = [...strikes].sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid)).slice(0, 12);
  return [...new Set([...nearby, ...legStrikes, ...refSet])].sort((a, b) => a - b).map(strike => {
    const call = rows.find(row => row.optionType === 'Call' && row.strike === strike) ?? null;
    const put = rows.find(row => row.optionType === 'Put' && row.strike === strike) ?? null;
    const selected = [call, put].some(row => row !== null && chosen.has(row.symbol));
    return { strike, call, put, atm: strike === atm, selected, reference: !selected && refSet.has(strike) };
  });
}

const legShortLabel = (leg: Pick<PreviewLeg, 'side' | 'optionType'>): string =>
  `${leg.side === 'Buy' ? '买' : '卖'}${leg.optionType[0]}`;

/** Compact strike -> label map (e.g. 98000 -> "卖P") for annotating matching strikes on other expiries. */
export function chainStrikeRefs(legs: readonly Pick<PreviewLeg, 'side' | 'optionType' | 'strike'>[]): Map<number, string> {
  const grouped = new Map<number, string[]>();
  for (const leg of legs) {
    const list = grouped.get(leg.strike) ?? [];
    list.push(legShortLabel(leg));
    grouped.set(leg.strike, list);
  }
  return new Map([...grouped.entries()].map(([strike, labels]) => [strike, labels.join('/')]));
}

export interface ChainLegSummary { text: string; sameExpiry: boolean; otherExpiry: boolean }
/** Toolbar leg summary distinguishing the strategy's own expiry from browsing another expiry. */
export function chainLegSummary(
  legs: readonly Pick<PreviewLeg, 'side'>[],
  previewExpiry: number | null,
  viewingExpiry: number | null,
): ChainLegSummary {
  if (!legs.length || previewExpiry === null) return { text: '暂无策略腿', sameExpiry: false, otherExpiry: false };
  const buys = legs.filter(leg => leg.side === 'Buy').length;
  const sells = legs.length - buys;
  if (viewingExpiry !== null && previewExpiry !== viewingExpiry) {
    return { text: `策略(${utcDate(previewExpiry)}) BUY ${buys} · SELL ${sells}`, sameExpiry: false, otherExpiry: true };
  }
  return { text: `BUY ${buys} · SELL ${sells}`, sameExpiry: true, otherExpiry: false };
}

/** Compact summary of the active strategy's legs and strikes for the chain footer when browsing another expiry. */
export function strategyLegsText(legs: readonly Pick<PreviewLeg, 'side' | 'optionType' | 'strike'>[]): string {
  return [...legs]
    .sort((a, b) => a.strike - b.strike || a.optionType.localeCompare(b.optionType))
    .map(leg => `${legShortLabel(leg)} ${leg.strike.toLocaleString('en-US')}`)
    .join(' / ');
}

export interface TaskLeg { symbol: string; side: 'Buy' | 'Sell'; target: number; filled: number; remaining: number; complete: boolean; unknown: boolean; orders: OrderRow[] }
export interface TaskSummary { legs: TaskLeg[]; completedLegs: number; totalLegs: number; ratio: number | null; amountsComplete: boolean; gross: number; fee: number; net: number; currency: string | null }
const EPSILON = 1e-9;
/**
 * Progress comes from the task's complete journal. Only older servers need the recent-fill fallback.
 */
export function taskSummary(task: Task, orders: readonly OrderRow[], executions: readonly Execution[]): TaskSummary {
  const mine = orders.filter(order => order.taskId === task.id);
  const legs: TaskLeg[] = Object.values(task.legs).map(leg => {
    const legOrders = mine.filter(order => order.symbol === leg.symbol).sort((a, b) => a.createdAt - b.createdAt);
    const target = Number(leg.qty), filled = legOrders.reduce((sum, order) => sum + Number(order.filledQty), 0);
    // Open orders of a running task are working; once the task has ended or needs checking they are unconfirmed.
    const unknown = (task.status === 'completed' && Math.abs(filled - target) > EPSILON)
      || (legOrders.some(order => !order.terminal) && (task.status === 'recovery_needed' || !isActive(task)));
    return { symbol: leg.symbol, side: leg.side, target, filled, remaining: Math.max(0, target - filled), complete: filled + EPSILON >= target, unknown, orders: legOrders };
  });
  const completedLegs = legs.filter(leg => leg.complete).length;
  const targetTotal = legs.reduce((sum, leg) => sum + leg.target, 0);
  const ratio = targetTotal > 0 ? Math.min(1, legs.reduce((sum, leg) => sum + Math.min(leg.filled, leg.target), 0) / targetTotal) : null;
  const progress = { legs, completedLegs, totalLegs: legs.length, ratio: legs.some(leg => leg.unknown) ? null : ratio };
  const incomplete = { ...progress, amountsComplete: false, gross: 0, fee: 0, net: 0, currency: null };
  if (progress.ratio === null || (task.status === 'partial' && ratio === 0)) return incomplete;
  if (task.amounts !== undefined) return task.amounts ? { ...progress, amountsComplete: true, ...task.amounts } : incomplete;
  const fills = executions.filter(item => item.taskId === task.id);
  const currencies = new Set(fills.map(item => item.feeCurrency));
  const covered = legs.every(leg => Math.abs(fills.filter(item => item.symbol === leg.symbol).reduce((sum, item) => sum + item.execQty, 0) - leg.filled) <= EPSILON);
  const gross = fills.reduce((sum, item) => sum + (item.side === 'Sell' ? 1 : -1) * item.execPrice * item.execQty, 0);
  const fee = fills.reduce((sum, item) => sum + item.execFee, 0);
  return { ...progress, amountsComplete: covered && currencies.size <= 1, gross, fee, net: gross - fee, currency: [...currencies][0] ?? null };
}

const ORDER_STATE: Record<string, { label: string; tone: string }> = {
  filled: { label: '已全部成交', tone: 'filled' }, partial: { label: '部分成交 · 已结束', tone: 'warning' },
  timeout_cancelled: { label: '已撤单', tone: 'ended' }, not_submitted: { label: '未提交', tone: 'ended' },
};
/** The phase shown for one order, in the workbench's words. */
export function orderState(order: OrderRow, task: Pick<Task, 'status'> | undefined): { label: string; tone: string } {
  if (order.terminal) {
    if (order.status === 'timeout_cancelled' && Number(order.filledQty) > 0) return ORDER_STATE.partial!;
    if (order.status === 'timeout_cancelled' && order.kind !== 'ioc' && order.kind !== 'rfq' && order.message?.includes('跟价超时')) {
      return { label: '超时已撤单', tone: 'warning' };
    }
    return ORDER_STATE[order.status] ?? { label: '已结束', tone: 'ended' };
  }
  return task && isActive(task) && task.status !== 'recovery_needed' ? { label: '挂单中', tone: 'working' } : { label: '状态未知 · 待核对', tone: 'warning' };
}

/**
 * A refusal of the start itself (bad body, plan gone or used, limits, a reused id; or options not started, 503
 * options_unavailable, answered before anything is sent): the request id was never accepted.
 */
export const startRefused = (error: unknown): boolean => {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  if (status === 503 && code === 'options_unavailable') return true;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 401 && status !== 403;
};

const OPT_MONEY_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const OPT_SIGNED_MONEY_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const OPT_QTY_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 8 });
const OPT_UTC_DATE_FMT = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const validEpochMs = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15;

function formatMaxFractionFast(value: number, maxDigits: 2 | 4, fallbackFmt: Intl.NumberFormat): string {
  const abs = Math.abs(value);
  if (abs < 1e12) {
    const scale = maxDigits === 2 ? 100 : 10_000;
    const scaled = abs * scale;
    if (canRoundScaled(scaled)) {
      const rounded = Math.round(scaled);
      const sign = value < 0 && rounded > 0 ? '-' : '';
      const whole = Math.trunc(rounded / scale);
      const frac = rounded - whole * scale;
      if (frac === 0) return `${sign}${groupPositiveInt(whole)}`;
      let fracStr = maxDigits === 2
        ? (frac < 10 ? `0${frac}` : String(frac))
        : String(frac).padStart(4, '0');
      while (fracStr.charCodeAt(fracStr.length - 1) === 48) {
        fracStr = fracStr.slice(0, -1);
      }
      return `${sign}${groupPositiveInt(whole)}.${fracStr}`;
    }
  }
  return fallbackFmt.format(value);
}

export const money = (value: number | null | undefined): string =>
  value === null || value === undefined || !Number.isFinite(value)
    ? '—'
    : `$${formatMaxFractionFast(value, 2, OPT_MONEY_FMT)}`;
export const signedMoney = (value: number | null | undefined, currency = 'USD'): string =>
  value === null || value === undefined || !Number.isFinite(value)
    ? '待核对'
    : `${value >= 0 ? '+' : '−'}${formatMaxFractionFast(Math.abs(value), 4, OPT_SIGNED_MONEY_FMT)} ${currency}`;
export const quantityText = (value: number | string): string => { const number = Number(value); return Number.isFinite(number) && number >= 0 ? OPT_QTY_FMT.format(number) : '--'; };
export const utcTime = (value: number | null | undefined): string => !validEpochMs(value) ? '--' : new Date(value).toISOString().slice(5, 19).replace('T', ' ');
export const utcDate = (value: number | null | undefined): string => !validEpochMs(value) ? '--' : OPT_UTC_DATE_FMT.format(new Date(value));

const pad2 = (value: number): string => String(value).padStart(2, '0');
/** "周五 21:00 UTC" for the configured auto-open window. */
export const scheduleTime = (schedule: Pick<ScheduleView, 'hourUtc' | 'minuteUtc'>): string => `周五 ${pad2(schedule.hourUtc)}:${pad2(schedule.minuteUtc)} UTC`;

/** What turning auto-open on commits to, for the confirm() before the switch is sent. */
export function autoOpenConfirm(settings: OptionsState['settings'], schedule: ScheduleView): string {
  return [
    ...(schedule.waiting ? ['现在正处于本周的开仓窗口，本周还没开过：确认后约 5 秒内就会实盘开仓。'] : []),
    `打开后，每周${scheduleTime(schedule).slice(1)} 起 ${schedule.windowSeconds} 秒内，本服务每周最多自动实盘开仓一次：`,
    `${strategyName(settings.strategyMode)}，每腿 ${settings.legQty} BTC，最大亏损上限 ${money(settings.maxRiskUsd)}，保证金上限 ${money(settings.maxMarginUsd)}；最低净收入按当时方案的估算。`,
    schedule.marketFallback ? '超时未成交的开仓腿会按对手价补发一次 IOC，但价格仍受最低净收入限制，按估算的限制通常会把 IOC 拦下。' : '超时未成交的腿撤单后不补单（IOC 兜底未打开）。',
    '有未结束的任务、跟踪中的策略或超出上限时，窗口内每 5 秒重试；整个窗口都不满足则本周不开仓，窗口结束后发一次飞书提醒。关闭定时不会停止已受理的定时任务。确定打开定时开仓？',
  ].join('\n');
}

// ---- 收益 (G2b): wording and selection follow the workbench performance.js (renderPerformance, performanceChart), 0c5a219.
export const PERFORMANCE_PATH = '/api/options/performance';
/** "YYYY-MM-DD HH:MM" in UTC, as the workbench's per-group dates. */
export const utcMinute = (value: number | null | undefined): string => !validEpochMs(value) ? '--' : new Date(value).toISOString().slice(0, 16).replace('T', ' ');

/** The settlement currencies on the page; the curve and the list show one at a time. */
export function performanceCurrencies(view: Pick<PerformanceView, 'series' | 'groups'>): string[] {
  return [...new Set([...view.series.map(item => item.currency), ...view.groups.map(item => item.currency)])];
}

/** The curve of one currency, only when every point belongs to an eligible group (as the workbench checks). */
export function selectedSeries(view: Pick<PerformanceView, 'series' | 'groups'>, currency: string): PerformanceSeries {
  const eligible = new Set(view.groups.filter(group => group.eligible).map(group => group.id));
  return view.series.find(item => item.currency === currency && item.points.every(point => eligible.has(point.groupId)))
    ?? { currency, points: [], totalPnl: 0, closedCount: 0, wins: 0, maxDrawdown: 0, sampleSeconds: 60, sampledCount: 0, unsampledCount: 0 };
}

export function groupLabel(group: Pick<PerformanceGroup, 'status' | 'closureKind'>): string {
  if (group.status === 'pending') return '待核对';
  if (group.status === 'open') return group.closureKind === 'early' ? '提前减仓 · 持仓中' : '持仓中';
  return group.closureKind === 'expiry' ? '到期结束' : group.closureKind === 'early' ? '提前平仓' : '结束待验证';
}

export function coverageLine(groups: readonly Pick<PerformanceGroup, 'eligible' | 'closureKind' | 'status'>[], unassignedCloses: number): string {
  const pending = groups.filter(group => group.status === 'pending').length;
  return `${groups.length} 次组合开仓 · ${groups.filter(group => group.eligible).length} 组到期纳入 · ${groups.filter(group => group.closureKind === 'early').length} 组提前平仓排除 · ${pending} 组待核对${unassignedCloses ? ` · ${unassignedCloses} 笔平仓尚未可靠归属` : ''}`;
}

/** One side of the P&L at expiry: '--' when it cannot be computed, 无上限 when that side has no bound. */
export function expiryBound(range: { max: number | null; min: number | null } | null | undefined, side: 'max' | 'min'): { text: string; tone: '' | 'profit' | 'loss' } {
  if (!range) return { text: '--', tone: '' };
  const value = range[side];
  if (value === null) return { text: '无上限', tone: side === 'max' ? 'profit' : 'loss' };
  return { text: money(value), tone: value >= 0 ? 'profit' : 'loss' };
}

/** The toolbar line: the service's error, else the ledger's reach (the workbench shows its sync cursor instead). */
export function performanceStatus(view: Pick<PerformanceView, 'error' | 'ledger'> | null, readError: string | null): { text: string; warning: boolean } {
  if (!view) return { text: readError ? `收益台账读取失败：${readError}` : '正在同步收益台账…', warning: readError !== null };
  if (readError) return { text: '收益台账同步失败，等待重试；下方为上次快照。', warning: true };
  if (view.error) return { text: view.error, warning: true };
  const from = view.ledger.firstAt === null ? '--' : new Date(view.ledger.firstAt).toISOString().slice(0, 10);
  return { text: `台账起始 ${from} UTC · ${view.ledger.count} 笔成交 · 按订单同步成交与手续费`, warning: false };
}

export interface PlotRow { time: number; value: number | null; point: PerformancePoint | null }
/**
 * The rows the chart draws: a break row (no value) before each point the service marks as after a gap, so the line
 * stops there instead of bridging hours without samples. Also counts the gaps and the real (non-terminal) samples.
 */
export function plotRows<T extends PerformancePoint>(points: readonly T[], value: (point: T) => number): { rows: PlotRow[]; hover: PlotRow[]; gaps: number; sampled: number } {
  const rows: PlotRow[] = [], hover: PlotRow[] = [];
  let gaps = 0, sampled = 0;
  for (const point of points) {
    if (point.gapBefore && rows.length) { rows.push({ time: point.time, value: null, point: null }); gaps += 1; }
    const row = { time: point.time, value: value(point), point };
    rows.push(row); hover.push(row);
    if (!point.terminal) sampled += 1;
  }
  return { rows, hover, gaps, sampled };
}

/** The points that get a marker, as the workbench chart: every ceil(n / 80)-th, the last and each final result. */
export function markedRows(rows: readonly PlotRow[]): PlotRow[] {
  const step = Math.max(1, Math.ceil(rows.length / 80));
  return rows.filter((row, index) => index % step === 0 || index === rows.length - 1 || row.point?.terminal === true);
}

/** Axis labels: hours and minutes within a day, else month and day (UTC), as the workbench chart. */
export const plotTick = (span: number) => (time: number): string => new Date(time).toISOString().slice(span < 86_400_000 ? 11 : 5, span < 86_400_000 ? 16 : 10);

// ---- 组合询价 (G2c; GET/POST /api/options/rfq, server side src/options/rfq.ts) ----
export const RFQ_PATH = '/api/options/rfq';
/** The create body; the page adds the request id it keeps until an answer arrives. */
export const rfqCreateBody = (quantity: string, mode: StrategyMode): Record<string, unknown> => ({ confirmLive: true, quantity, mode });
export const rfqExecuteBody = (rfqId: string, quoteId: string): Record<string, unknown> => ({ rfqId, quoteId, confirmLive: true });
export const rfqStrategyLabel = (mode: DeskStrategyMode): string =>
  mode === 'short_strangle' ? '双腿卖出 · 无保护腿，亏损无上限' : mode === 'trend_m50' ? 'M50 均线择边 · 单腿，不走询价' : mode === 'manual_custom' ? '自定义组合 · 请在执行台下单' : '四腿铁鹰';
/** Why the page cannot send a new RFQ now; null when it can (the server checks again). */
export function rfqCreateProblem(view: Pick<RfqView, 'finished' | 'blocked' | 'market'> | null, quantity: string | null, strategy?: DeskStrategyMode): string | null {
  if (strategy === 'trend_m50') return 'M50 是单腿策略，不走组合询价';
  if (strategy === 'manual_custom') return '自定义组合不走组合询价，请在执行台下单';
  if (!view) return '等待询价状态同步';
  if (!view.finished) return '上一笔询价尚未结束';
  if (view.blocked) return view.blocked;
  if (quantity === null) return '每腿数量须为正数（最多 8 位小数）';
  if (view.market.stale) return '行情已过期，等行情恢复后再询价';
  return null;
}
/** The RFQ can still execute a quote or be canceled: open on the venue with nothing sent. */
export const rfqOpen = (rfq: Pick<RfqRecord, 'status' | 'selectedQuoteId' | 'rfqId'> | null): boolean => rfq !== null && rfq.rfqId !== null && rfq.status === 'Active' && rfq.selectedQuoteId === null;
/** What the confirmation is bound to: a change of any of these (a re-quote) asks for the confirmation again, as the workbench. */
export const quoteFingerprint = (rfqId: string, quote: Pick<RfqQuote, 'quoteId' | 'expiresAt' | 'legs'>): string =>
  JSON.stringify([rfqId, quote.quoteId, quote.expiresAt, quote.legs.map(leg => [leg.symbol, leg.side, leg.qty, leg.price])]);
/** Seconds a quote has left on the server clock, from the view's own `now`. */
export const quoteSecondsLeft = (quote: Pick<RfqQuote, 'expiresAt'>, viewNow: number): number => Math.max(0, Math.floor((quote.expiresAt - viewNow) / 1000));

/** Local quote freshness limit (ms), aligned with backend `QUOTE_STALE_MS` (30 s). */
export const OPTIONS_QUOTE_STALE_MS = 30_000;

export type OptionsLiveReadStatus = 'loading' | 'ready' | 'error' | 'offline' | 'paused';
export interface OptionsLiveReadState {
  status: OptionsLiveReadStatus;
  error: Error | null;
  startedMonoMs: number | null;
}

/** Monotonic clock in milliseconds (falls back to Date.now when performance.now is unavailable). */
export const monotonicNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

/**
 * Conservative server clock estimate (ms) using the monotonic time elapsed since the request was initiated.
 * Deducts full RTT and is immune to browser wall-clock backward jumps.
 */
export function rfqEstimatedServerNow(serverNowMs: number, requestStartedMonoMs: number, currentMonoMs: number): number {
  const elapsed = Number.isFinite(requestStartedMonoMs) && Number.isFinite(currentMonoMs)
    ? Math.max(0, currentMonoMs - requestStartedMonoMs)
    : 0;
  return serverNowMs + elapsed;
}

/** Whether a live read is offline, errored, not ready, or older than `staleMs` on the local monotonic clock. */
export function isOptionsReadStale(
  read: OptionsLiveReadState,
  nowMonoMs: number,
  staleMs = OPTIONS_QUOTE_STALE_MS,
): boolean {
  if (read.status !== 'ready' || read.error !== null) return true;
  if (read.startedMonoMs === null || !Number.isFinite(read.startedMonoMs)) return true;
  const age = nowMonoMs - read.startedMonoMs;
  return !Number.isFinite(age) || age < 0 || age > staleMs;
}

/** Human-readable blocker when a live read cannot safely back live options actions; null when ready and fresh. */
export function optionsReadProblem(
  read: OptionsLiveReadState,
  label: string,
  nowMonoMs: number,
  staleMs = OPTIONS_QUOTE_STALE_MS,
): string | null {
  if (read.status === 'offline') return `当前离线，${label}已暂停同步，恢复连接并刷新后再操作`;
  if (read.error) return `${label}读取失败：${read.error.message}`;
  if (read.status === 'error') return `${label}读取失败，请刷新后再试`;
  if (read.status === 'loading') return `${label}同步中`;
  if (read.status === 'paused') return `${label}已暂停同步`;
  if (read.startedMonoMs === null || !Number.isFinite(read.startedMonoMs)) return `等待${label}同步`;
  const age = nowMonoMs - read.startedMonoMs;
  if (!Number.isFinite(age) || age < 0 || age > staleMs) {
    return `${label}快照已超过 ${Math.round(staleMs / 1000)} 秒未刷新，请等待行情恢复`;
  }
  return null;
}

/**
 * Unified market staleness verdict combining backend `stale`/error with frontend `useLiveResource` status, error and local monotonic age.
 */
export function isOptionsMarketStale(input: {
  activeTabDesk: boolean;
  market: OptionsLiveReadState & { stale?: boolean | null; errorText?: string | null };
  state: OptionsLiveReadState & { marketStale?: boolean | null; marketError?: string | null };
  nowMonoMs: number;
  staleMs?: number;
}): boolean {
  const limit = input.staleMs ?? OPTIONS_QUOTE_STALE_MS;
  if (isOptionsReadStale(input.state, input.nowMonoMs, limit)) return true;
  if (input.state.marketError) return true;
  if (input.activeTabDesk) {
    if (isOptionsReadStale(input.market, input.nowMonoMs, limit)) return true;
    if (input.market.errorText) return true;
    return input.market.stale !== false;
  }
  return input.state.marketStale !== false;
}

/** Validates that a fetched `/api/options/market?expiry=...` payload actually matches the requested expiry before caching. */
export function validateFetchedExpiryRows(
  requestedExpiry: number,
  fetched: { expiry: number | null; rows: readonly ChainRow[]; error: string | null },
): { ok: true; rows: readonly ChainRow[] } | { ok: false; error: string } {
  if (fetched.expiry !== requestedExpiry) {
    return { ok: false, error: fetched.error || '目标到期日已下线或不可用，后端未返回所选到期日合约' };
  }
  if (!fetched.rows.length) {
    return { ok: false, error: fetched.error || '该到期日暂无合约盘口' };
  }
  if (fetched.rows.some(row => row.expiry !== requestedExpiry)) {
    return { ok: false, error: '返回合约到期日与所选到期日不一致，已拒绝写入缓存' };
  }
  return { ok: true, rows: fetched.rows };
}

/** Whether the RFQ execute confirmation dialog must stay open because the execution outcome is pending/unknown (L204). */
export function isRfqExecutionPending(
  selectedRfqId: string | null,
  selectedQuoteId: string | null,
  unanswered: { rfqId: string; quoteId: string } | null,
  hasPendingRequest: boolean,
  rfq: Pick<RfqRecord, 'rfqId' | 'status' | 'selectedQuoteId'> | null,
): boolean {
  if (!selectedRfqId || !selectedQuoteId) return false;
  if (hasPendingRequest && unanswered && unanswered.rfqId === selectedRfqId && unanswered.quoteId === selectedQuoteId) {
    return true;
  }
  if (
    rfq
    && rfq.rfqId === selectedRfqId
    && rfq.status === 'ExecutionUnknown'
    && (rfq.selectedQuoteId === null || rfq.selectedQuoteId === selectedQuoteId)
  ) {
    return true;
  }
  return false;
}

export interface DeskOpenBlockerInput {
  preparing: 'open' | 'close' | null;
  busy: boolean;
  marketStale: boolean;
  stateProblem: string | null;
  marketReadProblem: string | null;
  riskChecked: boolean;
  isManualCustom: boolean;
  customSyncProblem: string | null;
  customDraftError: string | null;
  customMarketIssue: string | null;
  customPreviewLoading: boolean;
  customPreviewError: string | null;
  customRiskProblem: string | null;
  hasCustomPreview: boolean;
  hasPreview: boolean;
  previewReadIssue: string | null;
  riskProblem: string | null;
  hasValidQuantity: boolean;
  trackedGroupCount: number;
  hedgeWanted: boolean;
  hasValidHedgeRatio: boolean;
}

/** Dynamic blocking reason for the Options desk primary live-open button; null when live opening is enabled. */
export function deskOpenBlocker(input: DeskOpenBlockerInput): string | null {
  const reasons: string[] = [];
  if (input.preparing !== null) reasons.push(input.preparing === 'open' ? '正在生成开仓方案' : '正在生成平仓方案');
  if (input.busy) reasons.push('有任务或订单未结束');
  if (input.stateProblem) reasons.push(input.stateProblem);
  if (input.isManualCustom) {
    if (input.customSyncProblem) reasons.push(input.customSyncProblem);
    if (input.customDraftError) reasons.push(input.customDraftError);
    if (input.customMarketIssue) reasons.push(input.customMarketIssue);
    else if (input.marketStale) reasons.push(input.marketReadProblem ?? '行情已过期或同步中断，等待恢复后再开仓');
    if (input.customPreviewError) reasons.push(input.customPreviewError);
    else if (input.customPreviewLoading) reasons.push('正在计算自定义组合预览');
    else if (input.customRiskProblem) reasons.push(input.customRiskProblem);
    else if (!input.hasCustomPreview) reasons.push('等待自定义组合预览就绪');
  } else {
    if (input.trackedGroupCount > 0) reasons.push('已有跟踪持仓，传统策略须先平仓后再开仓');
    if (!input.hasValidQuantity) reasons.push('每腿数量须为正数（最多 8 位小数）');
    if (input.hedgeWanted && !input.hasValidHedgeRatio) reasons.push('BTC 永续对冲比例须为 1 到 100 的整数');
    if (input.riskProblem) reasons.push(input.riskProblem);
    if (input.previewReadIssue) reasons.push(input.previewReadIssue);
    if (input.marketStale && !input.riskProblem) reasons.push(input.marketReadProblem ?? '行情已过期或同步中断，等待恢复后再开仓');
    if (!input.hasPreview && !input.riskProblem && !input.previewReadIssue && input.hasValidQuantity) {
      reasons.push('等待策略预览同步');
    }
  }
  if (!input.riskChecked) reasons.push('请先勾选风险核对确认');
  return reasons.length ? [...new Set(reasons)].join('；') : null;
}

export interface DeskCloseBlockerInput {
  preparing: 'open' | 'close' | null;
  busy: boolean;
  trackedGroupCount: number;
  stateProblem: string | null;
  marketStale: boolean;
  marketReadProblem: string | null;
}

/** Dynamic blocking reason for the Options desk live-close button; null when closing is enabled. */
export function deskCloseBlocker(input: DeskCloseBlockerInput): string | null {
  const reasons: string[] = [];
  if (input.preparing !== null) reasons.push(input.preparing === 'close' ? '正在生成平仓方案' : '正在生成开仓方案');
  if (input.busy) reasons.push('有任务或订单未结束');
  if (input.trackedGroupCount <= 0) reasons.push('当前没有已跟踪的持仓组合');
  if (input.stateProblem) reasons.push(input.stateProblem);
  else if (input.marketStale) reasons.push(input.marketReadProblem ?? '行情已过期或同步中断，请先等待行情恢复');
  return reasons.length ? [...new Set(reasons)].join('；') : null;
}

/** Dynamic blocking reason for the RFQ cancel button; null when an active RFQ can be canceled. */
export function rfqCancelProblem(input: {
  rfq: Pick<RfqRecord, 'status' | 'selectedQuoteId' | 'rfqId'> | null;
  canceling: boolean;
  sending: boolean;
  offline: boolean;
}): string | null {
  if (input.offline) return '当前离线，恢复连接后再取消询价';
  if (input.canceling) return '正在取消询价';
  if (input.sending) return '报价执行提交中，暂不能取消询价';
  if (!input.rfq || input.rfq.rfqId === null) return '当前没有可取消的活动询价';
  if (input.rfq.selectedQuoteId !== null) return '已提交报价执行，不能撤回';
  if (input.rfq.status !== 'Active') return `当前询价状态为 ${input.rfq.status}，无需取消`;
  return null;
}
