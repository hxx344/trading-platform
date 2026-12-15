// 除息套利页纯函数表单校验、格式化与排序逻辑（无 DOM 依赖，便于 web/test 离线单测）。
import type {
  ExDivAutoRule, ExDivBinanceSource, ExDivEventInput, ExDivEventRowView, ExDivMode, ExDivPath,
  ExDivPlanPhase, ExDivPlanPositionView, ExDivPlanPrices, ExDivSettings, ExDivSide, ExDivWarningCode,
} from '../../src/exdiv-arb/types.ts';

export type ExDivTab = 'opportunities' | 'desk' | 'positions' | 'settings';
export const EXDIV_TABS: readonly { id: ExDivTab; label: string; href: string }[] = [
  { id: 'opportunities', label: '机会榜与日历', href: '#/exdiv-arb' },
  { id: 'desk', label: '双腿预览与自动规则', href: '#/exdiv-arb/desk' },
  { id: 'positions', label: '持仓、任务与核对', href: '#/exdiv-arb/positions' },
  { id: 'settings', label: '账户与风控设置', href: '#/exdiv-arb/settings' },
];

export const PATH_LABELS: Record<ExDivPath, string> = {
  A: '路径 A · 杠杆 ETF + 正股',
  B: '路径 B · 站内多空双空',
  C: '路径 C · HL 空 + BN 多',
};

export const PATH_SHORT_LABELS: Record<ExDivPath, string> = {
  A: 'A · 杠杆/正股',
  B: 'B · 站内双空',
  C: 'C · 跨所 1:1',
};

export const WARNING_LABELS: Record<ExDivWarningCode, string> = {
  quote_missing: '行情缺失',
  quote_stale: '行情过期',
  exemption_unverified: '豁免未核实',
  winter_est_funding_trap: '冬令时08:00资金费风险',
  low_liquidity: '流动性偏薄',
  hl_basis_wide: '跨所基差偏宽',
  past_cutoff: '已过除息切价',
  cross_settlement_usdc_usdt: 'USDC/USDT 跨保证金',
  negative_net_yield: '净收益为负',
};

export function formatCountdown(msToCutoff: number): string {
  const abs = Math.abs(msToCutoff);
  const totalMin = Math.floor(abs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const body = days > 0 ? `${days}天 ${hours}时` : hours > 0 ? `${hours}时 ${mins}分` : `${mins}分`;
  return msToCutoff >= 0 ? `距切价 ${body}` : `已过切价 ${body}`;
}

export function formatBp(bp: number): string {
  const sign = bp > 0 ? '+' : '';
  return `${sign}${bp.toFixed(1)} bp`;
}

export function formatUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toFixed(2)}`;
}

export function formatCutoffUtc8(utcMs: number): string {
  const d = new Date(utcMs + 8 * 3_600_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm} UTC+8`;
}

/** 单腿资金费方向：多头付正费率、收负费率；空头收正费率、付负费率（与 pricing.ts 一致）。 */
export function formatFundingFlow(side: ExDivSide, fundingRate: number, intervalHours: number): string {
  const bp = fundingRate * 10_000;
  const sideLabel = side === 'short' ? '空单' : '多单';
  if (!Number.isFinite(bp) || Math.abs(bp) < 0.05) return `${sideLabel}不收不付（费率 0.0 bp/${intervalHours}h）`;
  const receive = side === 'short' ? bp > 0 : bp < 0;
  return `${sideLabel}${receive ? '收' : '付'} ${Math.abs(bp).toFixed(1)} bp/${intervalHours}h（费率 ${bp > 0 ? '+' : ''}${bp.toFixed(1)}）`;
}

/** 持仓期资金费净额：正值为支出（付），负值为净收入（收）。 */
export function formatFundingNet(costBp: number): string {
  if (!Number.isFinite(costBp) || Math.abs(costBp) < 0.05) return '资金费 0';
  return `资金费${costBp > 0 ? '付' : '收'} ${Math.abs(costBp).toFixed(1)}`;
}

// === 单次调仓计划（docs/exdiv-arb.md《KORU 12/29 事件与单次调仓计划》） ===

export const PLAN_PHASES: readonly { id: ExDivPlanPhase; label: string; hint: string }[] = [
  { id: 'pre_anchor', label: '锚定前', hint: '不开仓' },
  { id: 'entry', label: '建仓期', hint: '按锚定价配比' },
  { id: 'frozen', label: '冻结', hint: '等调仓价' },
  { id: 'rebalance', label: '调仓窗口', hint: '收盘后 2–30 分钟' },
  { id: 'post', label: '调仓后', hint: '比例锁定' },
];

const PLAN_NEXT_LABEL: Record<ExDivPlanPhase, string> = {
  pre_anchor: '距建仓期',
  entry: '距冻结',
  frozen: '距调仓窗口',
  rebalance: '距自动窗口结束',
  post: '',
};

function formatDuration(ms: number): string {
  const totalMin = Math.max(0, Math.ceil(ms / 60_000));
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  return days > 0 ? `${days}天 ${hours}时` : hours > 0 ? `${hours}时 ${mins}分` : `${mins}分`;
}

/** 阶段倒计时：锚定前的落定 2 分钟单独说明；调仓后改报距切价。 */
export function formatPlanCountdown(
  plan: { phase: ExDivPlanPhase; settling: boolean; nextPhaseAt: number | null; cutoffUtcMs: number },
  nowMs: number,
): string {
  if (plan.phase === 'post' || plan.nextPhaseAt === null) return formatCountdown(plan.cutoffUtcMs - nowMs);
  const rest = formatDuration(plan.nextPhaseAt - nowMs);
  if (plan.phase === 'pre_anchor' && plan.settling) return `锚定收盘价落定中，${rest}后进入建仓期`;
  return `${PLAN_NEXT_LABEL[plan.phase]} ${rest}`;
}

export function planPriceLabel(prices: ExDivPlanPrices | null, leg1Symbol: string, leg2Symbol: string): string {
  if (!prices) return '未采集';
  return `${leg1Symbol} ${prices.leg1} / ${leg2Symbol} ${prices.leg2}（${prices.source === 'index' ? '指数价自动采集' : '人工录入'}）`;
}

export const PLAN_HEDGE_STATUS_LABELS: Record<ExDivPlanPositionView['hedgeStatus'], string> = {
  pending: '待调仓',
  done: '已完成',
  not_needed: '无需调仓',
  untracked: '未跟踪',
};

/** 带符号数量：正数加仓、负数减仓，零显示「持平」。 */
export function formatSignedQty(qty: string | null): string {
  if (qty === null) return '—';
  const n = Number(qty);
  if (!Number.isFinite(n) || n === 0) return '持平';
  return n > 0 ? `+${qty}` : qty;
}

/** 目标数量是未按步长取整的 18 位小数，页面只显示 4 位并去掉尾零。 */
export function formatPlanQty(qty: string | null): string {
  if (qty === null) return '—';
  const n = Number(qty);
  return Number.isFinite(n) ? String(Number(n.toFixed(4))) : qty;
}

const PLAN_PRICE_RE = /^\d{1,7}(?:\.\d{1,8})?$/;

/** 与后端 normalizePlanPrice 同口径：正数、整数部分最多 7 位、小数最多 8 位。 */
export function validatePlanPrices(
  leg1: string, leg2: string,
): { ok: true; payload: { leg1: string; leg2: string } } | { ok: false; error: string } {
  const a = leg1.trim();
  const b = leg2.trim();
  if (!PLAN_PRICE_RE.test(a) || !(Number(a) > 0)) return { ok: false, error: '首腿收盘价须为正数（最多 8 位小数）' };
  if (!PLAN_PRICE_RE.test(b) || !(Number(b) > 0)) return { ok: false, error: '对冲腿收盘价须为正数（最多 8 位小数）' };
  return { ok: true, payload: { leg1: a, leg2: b } };
}

export type ExDivSortMode = 'yield' | 'time';

export function filterAndSortEvents(
  rows: readonly ExDivEventRowView[],
  pathFilter: 'ALL' | ExDivPath,
  onlyUpcoming: boolean,
  sortMode: ExDivSortMode = 'yield',
): ExDivEventRowView[] {
  return rows
    .filter(r => (pathFilter === 'ALL' || r.event.path === pathFilter))
    .filter(r => (!onlyUpcoming || r.pricing.msToCutoff > -24 * 3_600_000))
    .sort((a, b) => {
      if (a.event.enabled !== b.event.enabled) return a.event.enabled ? -1 : 1;
      const aPast = a.pricing.msToCutoff < 0;
      const bPast = b.pricing.msToCutoff < 0;
      if (aPast !== bPast) return aPast ? 1 : -1;
      if (sortMode === 'time') {
        // 按离切价时间由近到远：未来的越早越前，已过的越近越前
        const aDist = Math.abs(a.pricing.msToCutoff);
        const bDist = Math.abs(b.pricing.msToCutoff);
        if (aDist !== bDist) return aDist - bDist;
        return b.pricing.netYieldLeg1Bp - a.pricing.netYieldLeg1Bp;
      }
      // 情景测算和过期报价不排在可执行机会前面。
      if (a.pricing.executable !== b.pricing.executable) return a.pricing.executable ? -1 : 1;
      if (b.pricing.netYieldLeg1Bp !== a.pricing.netYieldLeg1Bp) {
        return b.pricing.netYieldLeg1Bp - a.pricing.netYieldLeg1Bp;
      }
      return a.event.cutoffUtcMs - b.event.cutoffUtcMs;
    });
}

export interface EventDraft {
  id?: string;
  path: ExDivPath;
  name: string;
  issuer: string;
  exDate: string;
  leg1Symbol: string;
  leg1DividendUsd: string;
  /** 路径 A/B：金额为推算时的高情景每股金额；公告后清空即去掉「推算」标记。 */
  dividendHighUsd: string;
  binanceDividendUsd: string;
  leg2Symbol: string;
  leg2OpenSide: ExDivSide;
  leg2DividendUsd: string;
  hedgeRatio: string;
  notes: string;
  enabled: boolean;
}

export function defaultEventDraft(path: ExDivPath = 'B'): EventDraft {
  return {
    path,
    name: '',
    issuer: '',
    exDate: '',
    leg1Symbol: path === 'C' ? 'xyz:' : '',
    leg1DividendUsd: '',
    dividendHighUsd: '',
    binanceDividendUsd: '',
    leg2Symbol: '',
    leg2OpenSide: path === 'B' ? 'short' : 'long',
    leg2DividendUsd: '0',
    hedgeRatio: path === 'A' ? '2' : '1',
    notes: '',
    enabled: true,
  };
}

const BN_SYMBOL_RE = /^[A-Z0-9]{2,16}USDT$/;
const HL_XYZ_SYMBOL_RE = /^xyz:[A-Z0-9]{1,16}$/;

function isValidYmd(ymd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function normalizeDraftSymbol(venue: 'binance' | 'hyperliquid-xyz', raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (venue === 'binance') {
    const upper = trimmed.toUpperCase();
    const sym = upper.endsWith('USDT') ? upper : `${upper}USDT`;
    return BN_SYMBOL_RE.test(sym) ? sym : null;
  }
  const bare = trimmed.replace(/^xyz:/i, '').toUpperCase();
  const sym = `xyz:${bare}`;
  return HL_XYZ_SYMBOL_RE.test(sym) ? sym : null;
}

function parseStrictFinite(raw: string, min: number, max: number, label: string): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${label}不能为空` };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) {
    return { ok: false, error: `${label}须在 ${min}–${max} 之间` };
  }
  return { ok: true, value: n };
}

export function validateEventDraft(draft: EventDraft): { ok: true; payload: ExDivEventInput } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name || name.length > 80) return { ok: false, error: '事件名称须为 1–80 字符' };
  const exDate = draft.exDate.trim();
  if (!isValidYmd(exDate)) {
    return { ok: false, error: '除息日须为有效日期（YYYY-MM-DD）' };
  }
  const leg1Venue = draft.path === 'C' ? 'hyperliquid-xyz' : 'binance';
  const leg1Norm = normalizeDraftSymbol(leg1Venue, draft.leg1Symbol);
  if (!leg1Norm) {
    return { ok: false, error: draft.path === 'C' ? 'Leg 1 Hyperliquid xyz 合约格式无效（如 xyz:URNM）' : 'Leg 1 Binance 合约代码格式无效' };
  }
  const leg2Norm = normalizeDraftSymbol('binance', draft.leg2Symbol);
  if (!leg2Norm) return { ok: false, error: 'Leg 2 Binance 合约代码格式无效' };
  if (leg1Venue === 'binance' && leg1Norm === leg2Norm) {
    return { ok: false, error: '同一交易所双腿合约不能相同' };
  }
  if (draft.path === 'C' && leg1Norm.slice(4) + 'USDT' !== leg2Norm) {
    return { ok: false, error: '路径 C 的 xyz 与币安合约须为同一标的' };
  }
  const bn = draft.path === 'C' && draft.binanceDividendUsd?.trim()
    ? parseStrictFinite(draft.binanceDividendUsd, 0, 1000, '币安公告每股金额')
    : { ok: true as const, value: undefined };
  if (!bn.ok) return bn;
  const d1 = parseStrictFinite(draft.leg1DividendUsd, 0, 1000, draft.path === 'C' ? '每股参考金额' : 'Leg 1 预计每股分红');
  if (!d1.ok) return d1;
  const d2 = draft.path === 'B'
    ? parseStrictFinite(draft.leg2DividendUsd || '0', 0, 1000, 'Leg 2 预计每股分红')
    : { ok: true as const, value: 0 };
  if (!d2.ok) return d2;
  if (draft.path === 'B' && d1.value === 0 && d2.value === 0) return { ok: false, error: '至少一条腿的预计分红金额须大于 0' };
  const high = draft.path !== 'C' && draft.dividendHighUsd?.trim()
    ? parseStrictFinite(draft.dividendHighUsd, 0, 1000, '高情景每股金额')
    : { ok: true as const, value: undefined };
  if (!high.ok) return high;
  if (high.value !== undefined && (high.value <= 0 || high.value < d1.value)) {
    return { ok: false, error: '高情景每股金额须大于 0 且不低于 Leg 1 预计每股分红（保守值）' };
  }
  const ratio = parseStrictFinite(draft.hedgeRatio, 0.1, 5, '对冲名义比例');
  if (!ratio.ok) return ratio;
  if (draft.path === 'C' && Math.abs(ratio.value - 1) > 0.25) {
    return { ok: false, error: '路径 C 跨所同标的套利对冲比例须在 0.75–1.25 之间' };
  }
  const leg2OpenSide: ExDivSide = draft.path === 'B' ? 'short' : draft.path === 'C' ? 'long' : draft.leg2OpenSide;
  return {
    ok: true,
    payload: {
      ...(draft.id ? { id: draft.id } : {}),
      path: draft.path,
      name,
      issuer: draft.issuer.trim(),
      exDate,
      leg1Symbol: leg1Norm,
      leg1DividendUsd: d1.value,
      ...(high.value !== undefined ? { dividendHighUsd: high.value } : {}),
      ...(bn.value !== undefined ? { binanceDividendUsd: bn.value } : {}),
      leg2Symbol: leg2Norm,
      ...(draft.path === 'A' ? { leg2OpenSide } : {}),
      leg2DividendUsd: d2.value,
      hedgeRatio: ratio.value,
      notes: draft.notes.trim(),
      enabled: draft.enabled,
    },
  };
}

export interface AutoRuleDraft {
  eventId: string;
  expectedEntryTerms: string;
  enabled: boolean;
  mode: 'shadow' | 'live';
  entryLeadMinutes: string;
  entryStopBeforeMinutes: string;
  minNetYieldBp: string;
  maxNegFundingBp: string;
  sliceNotionalUsd: string;
  maxTotalNotionalUsd: string;
  exitAfterCutoffMinutes: string;
  confirmUnverifiedExemption: boolean;
  confirmEstimatedDividend: boolean;
}

export interface ValidatedAutoRulePayload {
  eventId: string;
  expectedEntryTerms: string;
  enabled: boolean;
  mode: 'shadow' | 'live';
  entryLeadMinutes: number;
  entryStopBeforeMinutes: number;
  minNetYieldBp: number;
  maxNegFundingBp: number;
  sliceNotionalUsd: number;
  maxTotalNotionalUsd: number;
  exitAfterCutoffMinutes: number;
  confirmUnverifiedExemption: boolean;
  confirmEstimatedDividend: boolean;
}

export function validateAutoRuleDraft(
  draft: AutoRuleDraft,
  opts: {
    maxSingleNotionalUsd: number; unverifiedExemption: boolean; minLeadMs?: number;
    /** 事件金额为推算（带高情景金额）。 */
    estimatedDividend?: boolean;
    /** 带单次调仓计划的事件放宽到 7 天（10080 分钟），其余事件 3 天。 */
    maxLeadMinutes?: number;
  },
): { ok: true; payload: ValidatedAutoRulePayload } | { ok: false; error: string } {
  if (!draft.eventId.trim()) return { ok: false, error: '请先选择除息事件' };
  if (draft.enabled && !draft.expectedEntryTerms) return { ok: false, error: '请重新加载并核对事件条件' };
  const lead = parseStrictFinite(draft.entryLeadMinutes, 10, opts.maxLeadMinutes ?? 4320, '提前建仓窗口（分钟）');
  if (!lead.ok) return lead;
  if (draft.enabled && opts.minLeadMs !== undefined && lead.value * 60_000 <= opts.minLeadMs) {
    return { ok: false, error: '建仓窗口须在币安只减仓前至少 20 秒开始' };
  }
  const stop = parseStrictFinite(draft.entryStopBeforeMinutes, 1, Math.max(1, lead.value - 1), '停止新开仓缓冲（分钟）');
  if (!stop.ok) return stop;
  const minYield = parseStrictFinite(draft.minNetYieldBp, -500, 10_000, '最低净收益门槛（bp）');
  if (!minYield.ok) return minYield;
  const maxNegFund = parseStrictFinite(draft.maxNegFundingBp, 0, 1_000, '最大负资金费容忍（bp）');
  if (!maxNegFund.ok) return maxNegFund;
  const slice = parseStrictFinite(draft.sliceNotionalUsd, 10, opts.maxSingleNotionalUsd, '单批名义金额（USD）');
  if (!slice.ok) return slice;
  const maxTotal = parseStrictFinite(draft.maxTotalNotionalUsd, slice.value, opts.maxSingleNotionalUsd * 10, '总目标名义金额（USD）');
  if (!maxTotal.ok) return maxTotal;
  const exitMin = parseStrictFinite(draft.exitAfterCutoffMinutes, 1, 1440, '除息后平仓延迟（分钟）');
  if (!exitMin.ok) return exitMin;
  if (draft.enabled && draft.mode === 'live' && opts.unverifiedExemption && !draft.confirmUnverifiedExemption) {
    return { ok: false, error: '该标的不在当前 Binance 豁免名单中，启用实盘自动规则前必须勾选人工核实风险确认' };
  }
  if (draft.enabled && draft.mode === 'live' && opts.estimatedDividend && !draft.confirmEstimatedDividend) {
    return { ok: false, error: '该事件的金额为推算、未经发行方公告，启用实盘自动规则前必须勾选“金额未经发行方公告”确认' };
  }
  return {
    ok: true,
    payload: {
      eventId: draft.eventId,
      expectedEntryTerms: draft.expectedEntryTerms,
      enabled: draft.enabled,
      mode: draft.mode,
      entryLeadMinutes: lead.value,
      entryStopBeforeMinutes: stop.value,
      minNetYieldBp: minYield.value,
      maxNegFundingBp: maxNegFund.value,
      sliceNotionalUsd: slice.value,
      maxTotalNotionalUsd: maxTotal.value,
      exitAfterCutoffMinutes: exitMin.value,
      confirmUnverifiedExemption: draft.confirmUnverifiedExemption,
      confirmEstimatedDividend: draft.confirmEstimatedDividend,
    },
  };
}

export interface SettingsDraft {
  revision: number;
  mode: ExDivMode;
  binanceSource: ExDivBinanceSource;
  defaultNotionalUsd: string;
  maxSingleNotionalUsd: string;
  maxSlippageBp: string;
  maxQuoteAgeMs: string;
  binanceTakerFeeBp: string;
  hlTakerFeeBp: string;
  alertMinNetYieldBp: string;
  alertOpportunityEnabled: boolean;
  defaultExitHoldMinutes: string;
  /** 调仓计划事件的合约贴水提醒阈值（bp，0 为关闭）。 */
  planDiscountAlertBp: string;
  /** 豁免名单文本（逗号/空白分隔）。 */
  exemptSymbols: string;
}

export function settingsToDraft(settings: ExDivSettings): SettingsDraft {
  return {
    revision: settings.revision,
    mode: settings.mode,
    binanceSource: settings.binanceSource,
    defaultNotionalUsd: String(settings.defaultNotionalUsd),
    maxSingleNotionalUsd: String(settings.maxSingleNotionalUsd),
    maxSlippageBp: String(settings.maxSlippageBp),
    maxQuoteAgeMs: String(settings.maxQuoteAgeMs),
    binanceTakerFeeBp: String(settings.binanceTakerFeeBp),
    hlTakerFeeBp: String(settings.hlTakerFeeBp),
    alertMinNetYieldBp: String(settings.alertMinNetYieldBp),
    alertOpportunityEnabled: settings.alertOpportunityEnabled,
    defaultExitHoldMinutes: String(settings.defaultExitHoldMinutes),
    planDiscountAlertBp: String(settings.planDiscountAlertBp ?? 50),
    exemptSymbols: (settings.exemptSymbols ?? []).join(', '),
  };
}

export function validateSettingsDraft(draft: SettingsDraft): {
  ok: true;
  payload: Omit<ExDivSettings, 'revision' | 'updatedAt'>;
} | { ok: false; error: string } {
  const defaultNotionalUsd = parseStrictFinite(draft.defaultNotionalUsd, 10, 100_000, '默认参考名义金额');
  if (!defaultNotionalUsd.ok) return defaultNotionalUsd;
  const maxSingleNotionalUsd = parseStrictFinite(draft.maxSingleNotionalUsd, 10, 200_000, '单次最大名义金额');
  if (!maxSingleNotionalUsd.ok) return maxSingleNotionalUsd;
  const maxSlippageBp = parseStrictFinite(draft.maxSlippageBp, 5, 300, '实盘最大滑点保护');
  if (!maxSlippageBp.ok) return maxSlippageBp;
  const maxQuoteAgeMs = parseStrictFinite(draft.maxQuoteAgeMs, 3_000, 120_000, '盘口新鲜度上限');
  if (!maxQuoteAgeMs.ok) return maxQuoteAgeMs;
  const binanceTakerFeeBp = parseStrictFinite(draft.binanceTakerFeeBp, 0, 50, 'Binance 手续费');
  if (!binanceTakerFeeBp.ok) return binanceTakerFeeBp;
  const hlTakerFeeBp = parseStrictFinite(draft.hlTakerFeeBp, 0, 50, 'Hyperliquid 手续费');
  if (!hlTakerFeeBp.ok) return hlTakerFeeBp;
  const alertMinNetYieldBp = parseStrictFinite(draft.alertMinNetYieldBp, 0, 5_000, '飞书机会告警阈值');
  if (!alertMinNetYieldBp.ok) return alertMinNetYieldBp;
  const defaultExitHoldMinutes = parseStrictFinite(draft.defaultExitHoldMinutes, 0, 1440, '除息后默认持有分钟');
  if (!defaultExitHoldMinutes.ok) return defaultExitHoldMinutes;
  const planDiscountAlertBp = parseStrictFinite(draft.planDiscountAlertBp, 0, 2_000, '合约贴水提醒阈值');
  if (!planDiscountAlertBp.ok) return planDiscountAlertBp;
  const exemptSymbols = parseExemptSymbols(draft.exemptSymbols);
  if (!exemptSymbols.ok) return exemptSymbols;
  return {
    ok: true,
    payload: {
      mode: draft.mode,
      binanceSource: draft.binanceSource,
      defaultNotionalUsd: defaultNotionalUsd.value,
      maxSingleNotionalUsd: maxSingleNotionalUsd.value,
      maxSlippageBp: maxSlippageBp.value,
      maxQuoteAgeMs: maxQuoteAgeMs.value,
      binanceTakerFeeBp: binanceTakerFeeBp.value,
      hlTakerFeeBp: hlTakerFeeBp.value,
      alertMinNetYieldBp: alertMinNetYieldBp.value,
      alertOpportunityEnabled: draft.alertOpportunityEnabled,
      defaultExitHoldMinutes: defaultExitHoldMinutes.value,
      planDiscountAlertBp: planDiscountAlertBp.value,
      exemptSymbols: exemptSymbols.value,
    },
  };
}

/** 与后端 normalizeExemptSymbols 同口径：补全 USDT、去重、排序。 */
export function parseExemptSymbols(text: string): { ok: true; value: string[] } | { ok: false; error: string } {
  const out = new Set<string>();
  for (const raw of text.split(/[\s,，;；]+/)) {
    const item = raw.trim().toUpperCase();
    if (!item) continue;
    const sym = item.endsWith('USDT') ? item : `${item}USDT`;
    if (!/^[A-Z0-9]{2,16}USDT$/.test(sym)) return { ok: false, error: `豁免名单合约格式无效：${raw}` };
    out.add(sym);
  }
  if (out.size > 200) return { ok: false, error: '豁免名单最多 200 个合约' };
  return { ok: true, value: [...out].sort() };
}

export function autoRuleToDraft(rule: ExDivAutoRule | null, eventId: string, settings: ExDivSettings | undefined, expectedEntryTerms = ''): AutoRuleDraft {
  if (rule) {
    return {
      eventId,
      expectedEntryTerms,
      enabled: rule.enabled,
      mode: rule.mode,
      entryLeadMinutes: String(rule.entryLeadMinutes),
      entryStopBeforeMinutes: String(rule.entryStopBeforeMinutes),
      minNetYieldBp: String(rule.minNetYieldBp),
      maxNegFundingBp: String(rule.maxNegFundingBp),
      sliceNotionalUsd: String(rule.sliceNotionalUsd),
      maxTotalNotionalUsd: String(rule.maxTotalNotionalUsd),
      exitAfterCutoffMinutes: String(rule.exitAfterCutoffMinutes),
      confirmUnverifiedExemption: rule.enabled && rule.mode === 'live'
        && !!expectedEntryTerms && rule.entryTerms === expectedEntryTerms && rule.confirmUnverifiedExemption,
      confirmEstimatedDividend: rule.enabled && rule.mode === 'live'
        && !!expectedEntryTerms && rule.entryTerms === expectedEntryTerms && rule.confirmEstimatedDividend === true,
    };
  }
  const defUsd = settings?.defaultNotionalUsd ?? 500;
  return {
    eventId,
    expectedEntryTerms,
    enabled: false,
    mode: settings?.mode === 'live' ? 'live' : 'shadow',
    entryLeadMinutes: '180',
    entryStopBeforeMinutes: '5',
    minNetYieldBp: '40',
    maxNegFundingBp: '50',
    sliceNotionalUsd: String(defUsd),
    maxTotalNotionalUsd: String(defUsd * 3),
    exitAfterCutoffMinutes: String(settings?.defaultExitHoldMinutes ?? 15),
    confirmUnverifiedExemption: false,
    confirmEstimatedDividend: false,
  };
}
