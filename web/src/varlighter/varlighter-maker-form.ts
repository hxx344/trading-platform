// 预测型 Hyperliquid（Entropy io / XYZ / HL 主盘）ALO 挂单页（#/varlighter/maker & #/varlighter?tab=maker，docs/dexspread.md 第 66 节 M1/M2）不依赖 DOM 的表单与诊断格式化工具。
// 与 src/varlighter/maker-types.ts 镜像相同的参数范围（web/test/varlighter-maker-form.test.mjs 断言数值严格一致）。
import {
  MAKER_SETTLEMENT_SHIELD_POLICIES,
  MAKER_SLOW_VENUES,
  MAKER_SLOW_VENUE_NAMES,
  parseMakerPairKey,
  type CanonicalMakerSlowVenue,
  type MakerCandidateM2Ext,
  type MakerConfig,
  type MakerFunnelStats,
  type MakerHedgeSlipDist,
  type MakerLimits,
  type MakerMarkoutStats,
  type MakerMode,
  type MakerOrderStatus,
  type MakerPairParams,
  type MakerPaperParams,
  type MakerPaperStrictness,
  type MakerSettlementShieldPolicy,
  type MakerViewM2Ext,
} from '../../../src/varlighter/maker-types.ts';
import type {
  MakerTelemetryView,
  MakerView,
} from '../../../src/varlighter/views.ts';
import {
  isFiniteNumber as isFiniteNum,
  mergeServerDraft,
  parseRangeTuple,
  type DraftState,
  type Parsed,
} from './form-shared.ts';

export const MAKER_PATH = '/api/varlighter/maker';
export const MAKER_TELEMETRY_PATH = '/api/varlighter/maker/telemetry';
export const MAKER_TELEMETRY_TABLE_LIMIT = 40;

export const MAKER_TELEMETRY_RANGES = [
  { hours: 1, label: '1 小时' },
  { hours: 6, label: '6 小时' },
  { hours: 24, label: '1 天' },
  { hours: 72, label: '3 天' },
  { hours: 168, label: '7 天' },
  { hours: 336, label: '14 天' },
] as const;
export type MakerTelemetryHours = typeof MAKER_TELEMETRY_RANGES[number]['hours'];
export const DEFAULT_MAKER_TELEMETRY_HOURS: MakerTelemetryHours = 24;

export {
  MAKER_SETTLEMENT_SHIELD_POLICIES,
  MAKER_SLOW_VENUES,
  MAKER_SLOW_VENUE_NAMES,
  parseMakerPairKey,
  type CanonicalMakerSlowVenue,
  type MakerCandidateM2Ext,
  type MakerSettlementShieldPolicy,
  type MakerViewM2Ext,
};

export type MakerLimitNumericKey = Exclude<keyof MakerLimits, 'requireGrowthMode' | 'fundingShieldPolicy'>;
export type MakerPaperNumericKey = Exclude<keyof MakerPaperParams, 'strictness'>;
export type MakerPairNumericKey = Exclude<keyof MakerPairParams, 'enabled' | 'adaptive' | 'bboClip'>;

/** 与 src/varlighter/maker-types.ts 的 MAKER_ADAPTIVE_MANAGED_KEYS 保持一致。 */
export const MAKER_ADAPTIVE_MANAGED_KEYS = [
  'minEdgeBps',
  'exitEdgeBps',
  'safetySkewBps',
  'minQuoteOffsetBps',
  'maxQuoteOffsetBps',
  'requoteDriftBps',
  'minQuoteLifeMs',
  'toxicMoveBps',
  'toxicOfiThreshold',
  'toxicCooldownMs',
  'kOfiBps',
] as const;

export const MAKER_ADAPTIVE_MANAGED_SET = new Set<string>(MAKER_ADAPTIVE_MANAGED_KEYS);

/** 与 src/varlighter/maker-types.ts 的 MAKER_LIMIT_RANGES 保持一致。 */
export const MAKER_LIMIT_RANGES: Record<MakerLimitNumericKey, readonly [number, number, boolean, string]> = {
  maxOpen: [1, 20, true, '最大同时持仓（笔）'],
  maxNotionalUsd: [10, 500_000, false, '总持仓名义上限（美元）'],
  dailyLossUsd: [1, 100_000, false, '日亏熔断上限（美元）'],
  maxQuoteAgeSec: [0.5, 60, false, '盘口有效期（秒）'],
  maxEntropyLagMs: [100, 10_000, true, 'HL 慢腿最大允许滞后（毫秒）'],
  fundingShieldThresholdBps: [0.1, 100, false, '整点护盾资费阈值（bps/h）'],
};

/** 与 src/varlighter/maker-types.ts 的 MAKER_PAPER_RANGES 保持一致。 */
export const MAKER_PAPER_RANGES: Record<MakerPaperNumericKey, readonly [number, number, boolean, string]> = {
  simPlaceLatencyMs: [0, 5_000, true, '挂单生效延迟（毫秒）'],
  simCancelLatencyMs: [0, 5_000, true, '撤单在途延迟（毫秒）'],
  simFillNotifyMs: [0, 5_000, true, '成交通知延迟（毫秒）'],
  simHedgeLatencyMs: [0, 5_000, true, 'Lighter 对冲延迟（毫秒）'],
};

/** 与 src/varlighter/maker-types.ts 的 MAKER_PAIR_RANGES 保持一致。 */
export const MAKER_PAIR_RANGES: Record<MakerPairNumericKey, readonly [number, number, boolean, string]> = {
  notionalUsd: [10, 100_000, false, '单笔名义金额（美元）'],
  minEdgeBps: [-10, 100, false, '开仓最小净边际（基点）'],
  exitEdgeBps: [-20, 100, false, '减仓最小净边际（基点）'],
  safetySkewBps: [0, 50, false, '公允价安全偏移（基点）'],
  minQuoteOffsetBps: [0, 50, false, '距对手盘口最小偏移（基点）'],
  maxQuoteOffsetBps: [0.5, 200, false, '距同侧盘口最大偏移（基点）'],
  requoteDriftBps: [0.1, 50, false, '改价偏离阈值（基点）'],
  minQuoteLifeMs: [0, 30_000, true, '最小挂单留存（毫秒）'],
  toxicMoveBps: [0.5, 100, false, '毒流急动撤单阈值（基点）'],
  toxicOfiThreshold: [0.1, 1, false, '毒流 OFI 撤单阈值'],
  toxicCooldownMs: [0, 60_000, true, '毒流撤单冷却（毫秒）'],
  maxHoldSec: [5, 86_400, true, '最大持仓秒数'],
  stopLossBps: [1, 500, false, '紧急减险止损（基点）'],
  shortWindowMs: [50, 2_000, true, '短窗动量/OFI（毫秒）'],
  longWindowMs: [200, 10_000, true, '长窗趋势（毫秒）'],
  kOfiBps: [0, 50, false, 'OFI 预测权重（基点）'],
  kVel: [0, 2, false, '动量预测权重'],
};

export type MakerLimitsForm = Record<MakerLimitNumericKey, string> & {
  requireGrowthMode: boolean;
  fundingShieldPolicy: MakerSettlementShieldPolicy;
};
export type MakerPaperForm = Record<MakerPaperNumericKey, string> & { strictness: MakerPaperStrictness };
export type MakerPairForm = Record<MakerPairNumericKey, string> & {
  enabled: boolean;
  adaptive: boolean;
  bboClip: boolean;
};

export interface MakerConfigForm {
  on: boolean;
  mode: MakerMode;
  limits: MakerLimitsForm;
  paper: MakerPaperForm;
  pairs: Record<string, MakerPairForm>;
}

export type MakerDraftState = DraftState<MakerConfigForm>;

export const MAKER_ORDER_STATUS_LABELS: Record<MakerOrderStatus, { text: string; tone: 'ok' | 'warn' | 'bad' | 'info' | '' }> = {
  pending_place: { text: '挂单生效中', tone: 'info' },
  resting: { text: '挂单排队中', tone: 'ok' },
  pending_cancel: { text: '撤单在途', tone: 'warn' },
  pending_reconcile: { text: '原号待核挂起', tone: 'bad' },
  canceled: { text: '已撤单', tone: '' },
  alo_rejected: { text: 'ALO 拒单', tone: 'warn' },
  filled: { text: '正常成交', tone: 'ok' },
  filled_during_cancel: { text: '撤单在途被打穿', tone: 'bad' },
};

export const MAKER_TRADE_REASON_LABELS: Record<string, string> = {
  reduce_alo: '预测减仓成交',
  max_hold: '超时强平',
  stop_loss: '止损强平',
  adl_sync: 'ADL 对侧同步只减',
  margin_guardian: '保证金守护减仓',
  stop: '紧急停机平仓',
  manual: '人工强平',
};

export const makerTradeReasonLabel = (reason: string): string => MAKER_TRADE_REASON_LABELS[reason] ?? reason;

export function makerTelemetryUrl(hours: number, symbol: string | null = null, limit = MAKER_TELEMETRY_TABLE_LIMIT): string {
  const qs = new URLSearchParams({ hours: String(hours), limit: String(limit) });
  if (symbol) qs.set('symbol', symbol);
  return `${MAKER_TELEMETRY_PATH}?${qs.toString()}`;
}

export function makerTelemetryRangeLabel(hours: number): string {
  const hit = MAKER_TELEMETRY_RANGES.find(item => item.hours === hours);
  if (hit) return hit.label;
  return hours >= 24 && hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
}

export function parseMakerView(raw: unknown): MakerView {
  const value = raw as MakerView | null;
  if (
    !value || typeof value !== 'object'
    || !value.config || typeof value.config !== 'object'
    || !Array.isArray(value.candidates)
    || !Array.isArray(value.positions)
    || !Array.isArray(value.activeOrders)
    || !Array.isArray(value.trades)
    || !value.funnel || typeof value.funnel !== 'object'
  ) {
    throw new Error('预测挂单视图应答格式不对');
  }
  return value;
}

export function parseMakerTelemetryView(raw: unknown): MakerTelemetryView {
  const value = raw as MakerTelemetryView | null;
  if (
    !value || typeof value !== 'object'
    || !isFiniteNum(value.hours)
    || !value.funnel || typeof value.funnel !== 'object'
    || !value.markoutSummary || typeof value.markoutSummary !== 'object'
    || !value.hedgeSlipDist || typeof value.hedgeSlipDist !== 'object'
    || !Array.isArray(value.orders)
    || !Array.isArray(value.trades)
  ) {
    throw new Error('预测挂单遥测应答格式不对');
  }
  return value;
}

export function limitsToForm(limits: MakerLimits): MakerLimitsForm {
  return {
    maxOpen: String(limits.maxOpen),
    maxNotionalUsd: String(limits.maxNotionalUsd),
    dailyLossUsd: String(limits.dailyLossUsd),
    maxQuoteAgeSec: String(limits.maxQuoteAgeSec),
    maxEntropyLagMs: String(limits.maxEntropyLagMs),
    fundingShieldThresholdBps: String(limits.fundingShieldThresholdBps ?? 1.5),
    requireGrowthMode: limits.requireGrowthMode,
    fundingShieldPolicy: limits.fundingShieldPolicy ?? 'pull',
  };
}

export function paperToForm(paper: MakerPaperParams): MakerPaperForm {
  return {
    strictness: paper.strictness,
    simPlaceLatencyMs: String(paper.simPlaceLatencyMs),
    simCancelLatencyMs: String(paper.simCancelLatencyMs),
    simFillNotifyMs: String(paper.simFillNotifyMs),
    simHedgeLatencyMs: String(paper.simHedgeLatencyMs),
  };
}

export function pairParamsToForm(params: MakerPairParams): MakerPairForm {
  return {
    enabled: params.enabled,
    adaptive: Boolean(params.adaptive),
    bboClip: Boolean(params.bboClip),
    notionalUsd: String(params.notionalUsd),
    minEdgeBps: String(params.minEdgeBps),
    exitEdgeBps: String(params.exitEdgeBps),
    safetySkewBps: String(params.safetySkewBps),
    minQuoteOffsetBps: String(params.minQuoteOffsetBps),
    maxQuoteOffsetBps: String(params.maxQuoteOffsetBps),
    requoteDriftBps: String(params.requoteDriftBps),
    minQuoteLifeMs: String(params.minQuoteLifeMs),
    toxicMoveBps: String(params.toxicMoveBps),
    toxicOfiThreshold: String(params.toxicOfiThreshold),
    toxicCooldownMs: String(params.toxicCooldownMs),
    maxHoldSec: String(params.maxHoldSec),
    stopLossBps: String(params.stopLossBps),
    shortWindowMs: String(params.shortWindowMs),
    longWindowMs: String(params.longWindowMs),
    kOfiBps: String(params.kOfiBps),
    kVel: String(params.kVel),
  };
}

export function makerConfigToForm(cfg: MakerConfig, candidates: MakerView['candidates']): MakerConfigForm {
  const pairs: Record<string, MakerPairForm> = {};
  for (const cand of candidates) {
    pairs[cand.pairKey] = pairParamsToForm(cfg.pairs[cand.pairKey] ?? cand.config);
  }
  for (const [key, val] of Object.entries(cfg.pairs ?? {})) {
    if (!(key in pairs)) pairs[key] = pairParamsToForm(val);
  }
  return {
    on: cfg.on,
    mode: cfg.mode === 'live' ? 'live' : 'observe',
    limits: limitsToForm(cfg.limits),
    paper: paperToForm(cfg.paper),
    pairs,
  };
}

export function sameMakerConfigForm(a: MakerConfigForm, b: MakerConfigForm): boolean {
  if (a.on !== b.on || a.mode !== b.mode) return false;
  if (JSON.stringify(a.limits) !== JSON.stringify(b.limits)) return false;
  if (JSON.stringify(a.paper) !== JSON.stringify(b.paper)) return false;
  const keysA = Object.keys(a.pairs);
  const keysB = Object.keys(b.pairs);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!(key in b.pairs)) return false;
    if (JSON.stringify(a.pairs[key]) !== JSON.stringify(b.pairs[key])) return false;
  }
  return true;
}

function backfillMissingMakerPairs(
  target: MakerConfigForm,
  source: MakerConfigForm,
): MakerConfigForm {
  let pairs: Record<string, MakerPairForm> | null = null;
  for (const [key, value] of Object.entries(source.pairs)) {
    if (!(key in target.pairs)) {
      pairs ??= { ...target.pairs };
      pairs[key] = value;
    }
  }
  return pairs ? { ...target, pairs } : target;
}

export function mergeMakerServerIntoDraft(
  prev: MakerDraftState | null,
  cfg: MakerConfig,
  candidates: MakerView['candidates'],
): MakerDraftState {
  const nextServer = makerConfigToForm(cfg, candidates);
  return mergeServerDraft(prev, JSON.stringify(cfg), nextServer, sameMakerConfigForm, {
    onSameServer: (current, nextBase) => {
      const base = backfillMissingMakerPairs(current.base, nextBase);
      const form = backfillMissingMakerPairs(current.form, nextBase);
      if (base === current.base && form === current.form) return current;
      return { ...current, base, form };
    },
    patchDirtyForm: (prevForm, nextBase) => backfillMissingMakerPairs(prevForm, nextBase),
  });
}

export function parseMakerConfigForm(
  form: MakerConfigForm,
  options?: { allowLive?: boolean },
): Parsed<MakerConfig> {
  if (form.mode === 'live' && !options?.allowLive) {
    return { ok: false, error: 'M1 阶段仅开放观察模式模拟盘，实盘模式需实盘通道就绪后在 M2 开启' };
  }
  if (!(MAKER_SETTLEMENT_SHIELD_POLICIES as readonly string[]).includes(form.limits.fundingShieldPolicy)) {
    return { ok: false, error: '整点防毒护盾策略仅支持 pull、widen 或 off' };
  }
  const limOut = {
    requireGrowthMode: form.limits.requireGrowthMode,
    fundingShieldPolicy: form.limits.fundingShieldPolicy,
  } as Record<string, unknown>;
  for (const [field, range] of Object.entries(MAKER_LIMIT_RANGES) as [MakerLimitNumericKey, readonly [number, number, boolean, string]][]) {
    const res = parseRangeTuple(form.limits[field], range);
    if (!res.ok) return res;
    limOut[field] = res.value;
  }

  const paperOut = { strictness: form.paper.strictness } as Record<string, unknown>;
  for (const [field, range] of Object.entries(MAKER_PAPER_RANGES) as [MakerPaperNumericKey, readonly [number, number, boolean, string]][]) {
    const res = parseRangeTuple(form.paper[field], range);
    if (!res.ok) return res;
    paperOut[field] = res.value;
  }

  const pairsOut: Record<string, MakerPairParams> = {};
  for (const [pairKey, pairForm] of Object.entries(form.pairs)) {
    const pOut = {
      enabled: pairForm.enabled,
      adaptive: pairForm.adaptive,
      bboClip: Boolean(pairForm.bboClip),
    } as Record<string, unknown>;
    for (const [field, range] of Object.entries(MAKER_PAIR_RANGES) as [MakerPairNumericKey, readonly [number, number, boolean, string]][]) {
      const res = parseRangeTuple(pairForm[field], range, `${pairKey} `);
      if (!res.ok) return res;
      pOut[field] = res.value;
    }
    const typed = pOut as unknown as MakerPairParams;
    if (typed.minQuoteOffsetBps > typed.maxQuoteOffsetBps) {
      return { ok: false, error: `${pairKey} 距对手盘口最小偏移不能大于最大偏移` };
    }
    if (typed.shortWindowMs > typed.longWindowMs) {
      return { ok: false, error: `${pairKey} 短窗动量毫秒数不能大于长窗毫秒数` };
    }
    if (typed.exitEdgeBps > typed.minEdgeBps) {
      return { ok: false, error: `${pairKey} 减仓最小净边际不能高于开仓最小净边际` };
    }
    pairsOut[pairKey] = typed;
  }

  return {
    ok: true,
    value: {
      on: form.on,
      mode: form.mode === 'live' ? 'live' : 'observe',
      limits: limOut as unknown as MakerLimits,
      paper: paperOut as unknown as MakerPaperParams,
      pairs: pairsOut,
    },
  };
}

export type MakerConfigCommandPayload = MakerConfig & { sessionId?: string };

/**
 * 构造 maker-config 提交负载（#89 P1-1 / L202）：
 * 当服务端运行中（serverSession.on === true）且本次保存将总开关置为关闭（next.on === false）时，
 * 必须附带匹配的 sessionId 与 mode，满足后端 assertConfigStopSession 与 dexReductionInput('maker-config') 停机契约。
 */
export function buildMakerConfigPayload(
  next: MakerConfig,
  serverSession: { on: boolean; sessionId: string; mode: MakerConfig['mode'] },
): { ok: true; payload: MakerConfigCommandPayload; stopping: boolean } | { ok: false; error: string } {
  const stopping = serverSession.on && !next.on;
  if (!stopping) return { ok: true, payload: next, stopping: false };
  const sid = serverSession.sessionId.trim();
  if (!sid) return { ok: false, error: '当前运行会话编号缺失，请刷新页面后再关闭策略总开关' };
  if (next.mode !== serverSession.mode) {
    return { ok: false, error: '当前运行模式已变化，请刷新页面核对后再关闭策略总开关' };
  }
  return {
    ok: true,
    stopping: true,
    payload: { ...next, sessionId: sid },
  };
}

export function formatPct(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function formatSignedBps(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(digits)} bps`;
}

export function formatFunnelSummary(f: MakerFunnelStats): string {
  const esc = formatPct(f.cancelEscapeRate);
  return `提交 ${f.submitted} · ALO拒 ${f.aloRejected} · 上架 ${f.placed} · 成功撤 ${f.canceled} · 正常成 ${f.filledNormal} · 撤单穿 ${f.filledDuringCancel} · 触未成 ${f.touchWithoutFill} · 撤单逃逸 ${esc}`;
}

export function formatMarkoutRow(m: MakerMarkoutStats): string {
  return `+1s ${formatSignedBps(m.avg1sBps)} (${m.count1s}) · +3s ${formatSignedBps(m.avg3sBps)} (${m.count3s}) · +10s ${formatSignedBps(m.avg10sBps)} (${m.count10s})`;
}

export function formatHedgeSlipSummary(d: MakerHedgeSlipDist): string {
  if (d.n === 0) return '暂无对冲样本';
  return `${d.n} 笔 · 均值 ${formatSignedBps(d.avgBps)} · P50 ${formatSignedBps(d.p50Bps)} · P90 ${formatSignedBps(d.p90Bps)}`;
}
