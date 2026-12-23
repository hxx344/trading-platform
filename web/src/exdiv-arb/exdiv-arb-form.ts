// 除息套利页纯函数表单校验、格式化与排序逻辑（无 DOM 依赖，便于 web/test 离线单测）。
import { formatGroupedDecimalFast } from '../shared/fast-format.ts';
import type {
  ExDivAutoRule, ExDivBinanceSource, ExDivEventInput, ExDivEventRowView, ExDivJob, ExDivMode, ExDivPath,
  ExDivSettings, ExDivSide, ExDivWarningCode, KoruMarketMetrics, KoruMonitorView, KoruRebalanceAdvice,
  KoruRebalanceConfig, KoruRebalanceOutcome,
} from '../../../src/exdiv-arb/types.ts';

export type ExDivTab = 'opportunities' | 'desk' | 'positions' | 'settings' | 'bitget-koru';
export const EXDIV_TABS: readonly { id: ExDivTab; label: string; href: string }[] = [
  { id: 'opportunities', label: '机会榜与日历', href: '#/exdiv-arb' },
  { id: 'desk', label: '双腿预览与自动规则', href: '#/exdiv-arb/desk' },
  { id: 'positions', label: '持仓、任务与核对', href: '#/exdiv-arb/positions' },
  { id: 'settings', label: '账户与风控设置', href: '#/exdiv-arb/settings' },
  { id: 'bitget-koru', label: 'Bitget 50× 四腿', href: '#/exdiv-arb/bitget-koru' },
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
  funding_interval_unknown: '资金费周期未知',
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

export function jobActionLabel(action: ExDivJob['action']): string {
  if (action === 'open') return '开仓';
  if (action === 'close') return '平仓';
  return 'EWY 调仓';
}

const KORU_REBALANCE_OUTCOME_LABELS: Record<KoruRebalanceOutcome, string> = {
  completed: '已完成',
  partial_capped: '已成交（触顶截断）',
  partial_stopped: '部分成交已停',
  blocked_cap: '拦截：触及名义上限',
  blocked_margin: '拦截：保证金不足',
  blocked_discount: '拦截：贴水已充分兑现',
  blocked_funding: '拦截：资金费超限',
  blocked_mismatch: '拦截：实仓核对不一致',
  blocked_l205: '拦截：L205 合约冲突',
  blocked_multi_pos: '拦截：存在多笔持仓',
  attention: '需人工核对',
  failed: '零成交未完成',
  skipped_hold: '死区内跳过',
  skipped_index: '缺少指数价',
};

export function koruRebalanceOutcomeLabel(outcome: KoruRebalanceOutcome | null | undefined): string {
  return outcome ? (KORU_REBALANCE_OUTCOME_LABELS[outcome] ?? outcome) : '暂无记录';
}

export function formatCountdown(msToCutoff: number): string {
  const abs = Math.abs(msToCutoff);
  const totalMin = Math.floor(abs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const body = days > 0 ? `${days}天 ${hours}时` : hours > 0 ? `${hours}时 ${mins}分` : `${mins}分`;
  return msToCutoff >= 0 ? `距切价 ${body}` : `已过切价 ${body}`;
}

const EN_INT_SHARES_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export function formatBp(bp: number): string {
  const fixed = Math.abs(bp).toFixed(1);
  if (Number(fixed) === 0) return `${fixed} bp`;
  return `${bp > 0 ? '+' : '-'}${fixed} bp`;
}

export function formatUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const fixed = Math.abs(v).toFixed(2);
  if (Number(fixed) === 0) return `$${fixed}`;
  const sign = v > 0 ? '+' : '-';
  return `${sign}$${fixed}`;
}

export function formatUsd4(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const fixed = Math.abs(v).toFixed(4);
  const sign = v < 0 && Number(fixed) !== 0 ? '-' : '';
  return `${sign}$${fixed}`;
}

export function formatBpOptional(bp: number | null | undefined): string {
  if (bp === null || bp === undefined || !Number.isFinite(bp)) return '—';
  return formatBp(bp);
}

export function formatSignedPct(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return '—';
  const fixed = Math.abs(pct).toFixed(2);
  if (Number(fixed) === 0) return `${fixed}%`;
  return `${pct > 0 ? '+' : '-'}${fixed}%`;
}

export function formatBpAsPct(bp: number | null | undefined): string {
  if (bp === null || bp === undefined || !Number.isFinite(bp)) return '—';
  const fixed = (bp / 100).toFixed(2);
  return `${Number(fixed) === 0 ? '0.00' : fixed}%`;
}

export function formatIntegerShares(shares: number | null | undefined): string {
  if (shares === null || shares === undefined || !Number.isFinite(shares)) return '—';
  const rounded = Math.round(shares);
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return formatGroupedDecimalFast(normalized, 0, 0, EN_INT_SHARES_FMT);
}

export function formatKoruFreshness(monitor: KoruMonitorView): { tone: 'ok' | 'warn' | 'muted-pill'; label: string } {
  if (!monitor.holdings) {
    return monitor.lastError
      ? { tone: 'warn', label: '拉取异常' }
      : { tone: 'muted-pill', label: '等待拉取' };
  }
  if (monitor.holdingsStale) {
    return { tone: 'warn', label: '数据陈旧' };
  }
  return { tone: 'ok', label: '正常' };
}

export function formatKoruFundingSummary(market: KoruMarketMetrics): {
  periodText: string;
  dailyText: string;
  tone: 'ok' | 'warn' | 'danger' | 'muted';
} {
  const p = market.syntheticFundingCostBp;
  const d = market.dailySyntheticFundingCostBp;
  if (p === null || !Number.isFinite(p)) {
    return { periodText: '单期 —', dailyText: '日化 —', tone: 'muted' };
  }
  const dir = (v: number) => (Math.abs(v) < 0.05 ? '0.0 bp' : `${v > 0 ? '净付' : '净收'} ${Math.abs(v).toFixed(1)} bp`);
  if (d === null || !Number.isFinite(d)) {
    return { periodText: `单期 ${dir(p)}`, dailyText: '日化未知（周期待核）', tone: p >= 25 ? 'danger' : 'warn' };
  }
  const tone = p >= 25 || d >= 75 ? 'danger' : p > 0 || d > 0 ? 'warn' : 'ok';
  return {
    periodText: `单期 ${dir(p)}`,
    dailyText: `日化 ${dir(d)}`,
    tone,
  };
}

export function formatKoruCloseStatus(rebalance: KoruRebalanceAdvice): string {
  if (rebalance.isTradingDay && rebalance.closeUtcMs !== null) {
    const label = rebalance.isEarlyClose ? '今日提前收盘 13:00 ET' : '今日收盘 16:00 ET';
    const base = `${label}（${formatCutoffUtc8(rebalance.closeUtcMs)}）`;
    return rebalance.inCloseWindow ? `${base} · 调仓窗口内` : base;
  }
  return `今日美股休市 · 下次收盘 ${formatCutoffUtc8(rebalance.nextCloseUtcMs)}`;
}

export function formatKoruRebalanceSummary(rebalance: KoruRebalanceAdvice): {
  tone: 'ok' | 'warn' | 'muted';
  headline: string;
  detail: string;
} {
  if (rebalance.action === 'no_position') {
    return {
      tone: 'muted',
      headline: '暂无活跃 KORU/EWY 仓位',
      detail: '建立「空 KORU + 多 EWY」仓位后按双腿指数价核算收盘调仓建议',
    };
  }
  if (rebalance.action === 'index_unavailable') {
    return {
      tone: 'warn',
      headline: '指数价不可用',
      detail: '缺少双腿新鲜币安指数价，拒绝使用永续合约价替代计算',
    };
  }
  const modeTag = rebalance.positionMode === 'live' ? '实盘' : 'Shadow';
  const target = rebalance.targetEwyIndexNotionalUsd !== null ? `$${rebalance.targetEwyIndexNotionalUsd.toFixed(0)}` : '—';
  const current = rebalance.currentEwyIndexNotionalUsd !== null ? `$${rebalance.currentEwyIndexNotionalUsd.toFixed(0)}` : '—';
  const detail = `${modeTag} ${rebalance.positionCount} 笔 · 目标 ${target} / 当前 ${current}（偏离 ${formatSignedPct(rebalance.driftPct)}）`;
  if (rebalance.action === 'hold') {
    return { tone: 'ok', headline: '敞口平衡，无需调仓', detail };
  }
  const absUsd = rebalance.deltaEwyUsd !== null ? `$${Math.abs(rebalance.deltaEwyUsd).toFixed(2)}` : '—';
  const absShares = rebalance.deltaEwyShares !== null ? Math.abs(rebalance.deltaEwyShares).toFixed(2) : '—';
  if (rebalance.action === 'add_long_ewy') {
    return { tone: 'warn', headline: `建议加多 EWY ${absUsd}（+${absShares} 股）`, detail };
  }
  return { tone: 'warn', headline: `建议减多 EWY ${absUsd}（-${absShares} 股）`, detail };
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
export function formatFundingFlow(side: ExDivSide, fundingRate: number, intervalHours: number | null): string {
  const bp = fundingRate * 10_000;
  const sideLabel = side === 'short' ? '空单' : '多单';
  const interval = intervalHours === null ? '期，周期未知' : `${intervalHours}h`;
  if (!Number.isFinite(bp) || Math.abs(bp) < 0.05) return `${sideLabel}不收不付（费率 0.0 bp/${interval}）`;
  const receive = side === 'short' ? bp > 0 : bp < 0;
  return `${sideLabel}${receive ? '收' : '付'} ${Math.abs(bp).toFixed(1)} bp/${interval}（费率 ${bp > 0 ? '+' : ''}${bp.toFixed(1)}）`;
}

/** 持仓期资金费净额：正值为支出（付），负值为净收入（收）。 */
export function formatFundingNet(costBp: number): string {
  if (!Number.isFinite(costBp) || Math.abs(costBp) < 0.05) return '资金费 0';
  return `资金费${costBp > 0 ? '付' : '收'} ${Math.abs(costBp).toFixed(1)}`;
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
  confirmed?: boolean;
  bybitExempt?: boolean;
  gateS?: string;
  gateT?: string;
  id?: string;
  path: ExDivPath;
  name: string;
  issuer: string;
  exDate: string;
  leg1Symbol: string;
  leg1DividendUsd: string;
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
  const ratio = parseStrictFinite(draft.hedgeRatio, 0.1, 5, '对冲名义比例');
  if (!ratio.ok) return ratio;
  if (Number(ratio.value.toFixed(8)) !== ratio.value) return { ok: false, error: 'CrossEx 配比最多支持 8 位小数' };
  if (draft.path === 'C' && Math.abs(ratio.value - 1) > 0.25) {
    return { ok: false, error: '路径 C 跨所同标的套利对冲比例须在 0.75–1.25 之间' };
  }
  const gateS = draft.gateS?.trim() ? Number(draft.gateS) : undefined;
  const gateT = draft.gateT?.trim() ? Number(draft.gateT) : undefined;
  if ([gateS, gateT].some(v => v !== undefined && !(v > 0 && v <= 1000)))
    return { ok: false, error: 'Gate 每股净入账须为正数，未核实请留空' };
  const leg2OpenSide: ExDivSide = draft.path === 'B' ? 'short' : draft.path === 'C' ? 'long' : draft.leg2OpenSide;
  return {
    ok: true,
    payload: {
      ...(draft.id ? { id: draft.id } : {}),
      path: draft.path,
      name,
      issuer: draft.issuer.trim(),
      exDate,
      ...(draft.path !== 'C' && (draft.confirmed || draft.bybitExempt || gateS || gateT) ? {
        crossTerms: { confirmed: !!draft.confirmed, bybitExempt: !!draft.bybitExempt, gateS, gateT },
      } : {}),
      leg1Symbol: leg1Norm,
      leg1DividendUsd: d1.value,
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
  sliceCooldownSeconds: string;
  exitAfterCutoffMinutes: string;
  confirmUnverifiedExemption: boolean;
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
  sliceCooldownSeconds: number;
  exitAfterCutoffMinutes: number;
  confirmUnverifiedExemption: boolean;
}

export function validateAutoRuleDraft(
  draft: Omit<AutoRuleDraft, 'sliceCooldownSeconds'> & { sliceCooldownSeconds?: string },
  opts: { maxSingleNotionalUsd: number; unverifiedExemption: boolean; minLeadMs?: number },
): { ok: true; payload: ValidatedAutoRulePayload } | { ok: false; error: string } {
  if (!draft.eventId.trim()) return { ok: false, error: '请先选择除息事件' };
  if (draft.enabled && !draft.expectedEntryTerms) return { ok: false, error: '请重新加载并核对事件条件' };
  const lead = parseStrictFinite(draft.entryLeadMinutes, 10, 4320, '提前建仓窗口（分钟）');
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
  const maxSliceLimit = draft.enabled ? opts.maxSingleNotionalUsd : 200_000;
  const maxTotalLimit = draft.enabled ? opts.maxSingleNotionalUsd * 10 : 2_000_000;
  const slice = parseStrictFinite(draft.sliceNotionalUsd, 10, maxSliceLimit, '单批名义金额（USD）');
  if (!slice.ok) return slice;
  const maxTotal = parseStrictFinite(draft.maxTotalNotionalUsd, slice.value, maxTotalLimit, '总目标名义金额（USD）');
  if (!maxTotal.ok) return maxTotal;
  const rawCooldown = draft.sliceCooldownSeconds === undefined ? '0' : draft.sliceCooldownSeconds;
  const cooldown = rawCooldown.trim() === ''
    ? { ok: true as const, value: 0 }
    : parseStrictFinite(rawCooldown, 0, 86_400, '分批冷却（秒）');
  if (!cooldown.ok) return cooldown;
  if (!Number.isInteger(cooldown.value)) return { ok: false, error: '分批冷却（秒）须为整数' };
  const exitMin = parseStrictFinite(draft.exitAfterCutoffMinutes, 1, 1440, '除息后平仓延迟（分钟）');
  if (!exitMin.ok) return exitMin;
  if (draft.enabled && draft.mode === 'live' && opts.unverifiedExemption && !draft.confirmUnverifiedExemption) {
    return { ok: false, error: '该标的不在当前 Binance 豁免名单中，启用实盘自动规则前必须勾选人工核实风险确认' };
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
      sliceCooldownSeconds: cooldown.value,
      exitAfterCutoffMinutes: exitMin.value,
      confirmUnverifiedExemption: draft.confirmUnverifiedExemption,
    },
  };
}

export interface SettingsDraft {
  crossFeeBp: string;
  stressBp: string;
  minRewardRisk: string;
  rebalanceBudgetBp: string;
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
  /** 豁免名单文本（逗号/空白分隔）。 */
  exemptSymbols: string;
}

export function settingsToDraft(settings: ExDivSettings): SettingsDraft {
  return {
    crossFeeBp: String(settings.crossFeeBp ?? 7.5),
    stressBp: String(settings.stressBp ?? 30),
    minRewardRisk: String(settings.minRewardRisk ?? 1),
    rebalanceBudgetBp: String(settings.rebalanceBudgetBp ?? 5),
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
    exemptSymbols: (settings.exemptSymbols ?? []).join(', '),
  };
}

export function validateSettingsDraft(draft: SettingsDraft): {
  ok: true;
  payload: Omit<ExDivSettings, 'revision' | 'updatedAt'>;
} | { ok: false; error: string } {
  const crossFeeBp = parseStrictFinite(draft.crossFeeBp, 0, 100, 'CrossEx 单边费率（bp）');
  if (!crossFeeBp.ok) return crossFeeBp;
  const stressBp = parseStrictFinite(draft.stressBp, 1, 5000, '失败额外损失（bp）');
  if (!stressBp.ok) return stressBp;
  const minRewardRisk = parseStrictFinite(draft.minRewardRisk, 0, 100, '最低净盈亏比');
  if (!minRewardRisk.ok) return minRewardRisk;
  const rebalanceBudgetBp = parseStrictFinite(draft.rebalanceBudgetBp, 0, 500, '双空调仓预算（bp）');
  if (!rebalanceBudgetBp.ok) return rebalanceBudgetBp;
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
  const exemptSymbols = parseExemptSymbols(draft.exemptSymbols);
  if (!exemptSymbols.ok) return exemptSymbols;
  return {
    ok: true,
    payload: {
      mode: draft.mode,
      crossFeeBp: crossFeeBp.value,
      stressBp: stressBp.value,
      minRewardRisk: minRewardRisk.value,
      rebalanceBudgetBp: rebalanceBudgetBp.value,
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
      sliceCooldownSeconds: String(rule.sliceCooldownSeconds ?? 0),
      exitAfterCutoffMinutes: String(rule.exitAfterCutoffMinutes),
      confirmUnverifiedExemption: rule.enabled && rule.mode === 'live'
        && !!expectedEntryTerms && rule.entryTerms === expectedEntryTerms && rule.confirmUnverifiedExemption,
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
    sliceCooldownSeconds: '0',
    exitAfterCutoffMinutes: String(settings?.defaultExitHoldMinutes ?? 15),
    confirmUnverifiedExemption: false,
  };
}

export interface KoruRebalanceConfigDraft {
  revision: number;
  enabled: boolean;
  windowStartBeforeCloseMin: string;
  windowEndBeforeCloseMin: string;
  minDriftPct: string;
  minDeltaUsd: string;
  forceDeltaUsd: string;
  maxOrderNotionalUsd: string;
  maxSlicesPerRound: string;
  maxEwyNotionalUsd: string;
  maxEwyMultiplierOfBase: string;
  minAvailableMarginUsd: string;
  pauseAddAboveDiscountRealizedPct: string;
  pauseAddAboveDailyFundingBp: string;
  positionMismatchTolerancePct: string;
}

export function koruRebalanceConfigToDraft(config: KoruRebalanceConfig): KoruRebalanceConfigDraft {
  return {
    revision: config.revision,
    enabled: config.enabled,
    windowStartBeforeCloseMin: String(config.windowStartBeforeCloseMin),
    windowEndBeforeCloseMin: String(config.windowEndBeforeCloseMin),
    minDriftPct: String(config.minDriftPct),
    minDeltaUsd: String(config.minDeltaUsd),
    forceDeltaUsd: String(config.forceDeltaUsd),
    maxOrderNotionalUsd: String(config.maxOrderNotionalUsd),
    maxSlicesPerRound: String(config.maxSlicesPerRound),
    maxEwyNotionalUsd: String(config.maxEwyNotionalUsd),
    maxEwyMultiplierOfBase: String(config.maxEwyMultiplierOfBase),
    minAvailableMarginUsd: String(config.minAvailableMarginUsd),
    pauseAddAboveDiscountRealizedPct: String(config.pauseAddAboveDiscountRealizedPct),
    pauseAddAboveDailyFundingBp: String(config.pauseAddAboveDailyFundingBp),
    positionMismatchTolerancePct: String(config.positionMismatchTolerancePct),
  };
}

export function validateKoruRebalanceConfigDraft(draft: KoruRebalanceConfigDraft): {
  ok: true;
  payload: Omit<KoruRebalanceConfig, 'revision' | 'updatedAt'>;
} | { ok: false; error: string } {
  const windowStart = parseStrictFinite(draft.windowStartBeforeCloseMin, 5, 60, '收盘前窗口开始（分钟）');
  if (!windowStart.ok) return windowStart;
  if (!Number.isInteger(windowStart.value)) return { ok: false, error: '收盘前窗口开始（分钟）须为整数' };
  const windowEnd = parseStrictFinite(draft.windowEndBeforeCloseMin, 1, 30, '收盘前窗口结束（分钟）');
  if (!windowEnd.ok) return windowEnd;
  if (!Number.isInteger(windowEnd.value)) return { ok: false, error: '收盘前窗口结束（分钟）须为整数' };
  if (windowStart.value <= windowEnd.value) {
    return { ok: false, error: '收盘前窗口开始分钟必须严格大于结束分钟' };
  }
  const minDriftPct = parseStrictFinite(draft.minDriftPct, 0.5, 20, '最小偏离比例（%）');
  if (!minDriftPct.ok) return minDriftPct;
  const minDeltaUsd = parseStrictFinite(draft.minDeltaUsd, 10, 10_000, '最小调仓金额（USD）');
  if (!minDeltaUsd.ok) return minDeltaUsd;
  const forceDeltaUsd = parseStrictFinite(draft.forceDeltaUsd, 50, 100_000, '强制调仓金额（USD）');
  if (!forceDeltaUsd.ok) return forceDeltaUsd;
  const maxOrderNotionalUsd = parseStrictFinite(draft.maxOrderNotionalUsd, 20, 50_000, '单笔拆单上限（USD）');
  if (!maxOrderNotionalUsd.ok) return maxOrderNotionalUsd;
  const maxSlices = parseStrictFinite(draft.maxSlicesPerRound, 1, 20, '单轮最大拆单数');
  if (!maxSlices.ok) return maxSlices;
  if (!Number.isInteger(maxSlices.value)) return { ok: false, error: '单轮最大拆单数须为整数' };
  const maxEwyNotionalUsd = parseStrictFinite(draft.maxEwyNotionalUsd, 0, 2_000_000, 'EWY 绝对名义上限（USD）');
  if (!maxEwyNotionalUsd.ok) return maxEwyNotionalUsd;
  const maxEwyMultiplierOfBase = parseStrictFinite(draft.maxEwyMultiplierOfBase, 1.0, 3.0, 'EWY 初始基准倍数上限');
  if (!maxEwyMultiplierOfBase.ok) return maxEwyMultiplierOfBase;
  const minAvailableMarginUsd = parseStrictFinite(draft.minAvailableMarginUsd, 0, 1_000_000, '可用保证金底线（USD）');
  if (!minAvailableMarginUsd.ok) return minAvailableMarginUsd;
  const pauseAddAboveDiscountRealizedPct = parseStrictFinite(draft.pauseAddAboveDiscountRealizedPct, 0, 100, '贴水兑现暂停加多阈值（%）');
  if (!pauseAddAboveDiscountRealizedPct.ok) return pauseAddAboveDiscountRealizedPct;
  const pauseAddAboveDailyFundingBp = parseStrictFinite(draft.pauseAddAboveDailyFundingBp, 0, 500, '日化合成资金费暂停加多阈值（bp）');
  if (!pauseAddAboveDailyFundingBp.ok) return pauseAddAboveDailyFundingBp;
  const positionMismatchTolerancePct = parseStrictFinite(draft.positionMismatchTolerancePct, 0.1, 10, '实仓核对容差（%）');
  if (!positionMismatchTolerancePct.ok) return positionMismatchTolerancePct;
  return {
    ok: true,
    payload: {
      enabled: draft.enabled,
      windowStartBeforeCloseMin: windowStart.value,
      windowEndBeforeCloseMin: windowEnd.value,
      minDriftPct: minDriftPct.value,
      minDeltaUsd: minDeltaUsd.value,
      forceDeltaUsd: forceDeltaUsd.value,
      maxOrderNotionalUsd: maxOrderNotionalUsd.value,
      maxSlicesPerRound: maxSlices.value,
      maxEwyNotionalUsd: maxEwyNotionalUsd.value,
      maxEwyMultiplierOfBase: maxEwyMultiplierOfBase.value,
      minAvailableMarginUsd: minAvailableMarginUsd.value,
      pauseAddAboveDiscountRealizedPct: pauseAddAboveDiscountRealizedPct.value,
      pauseAddAboveDailyFundingBp: pauseAddAboveDailyFundingBp.value,
      positionMismatchTolerancePct: positionMismatchTolerancePct.value,
    },
  };
}
