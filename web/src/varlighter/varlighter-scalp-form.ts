// 单边剥头皮实盘页（docs/dexspread.md 第 45、49 节）不依赖 DOM 的表单与统计工具。
// 与 src/varlighter/scalp.ts 镜像相同的预设与参数范围（页面只 import type，数值一致性由 web/test/varlighter-scalp-form.test.mjs 断言）。
import type { ScalpExit, ScalpLiveConfig, ScalpLiveLimits, ScalpLivePairParams, ScalpPreset, ScalpPresetId } from '../../../src/varlighter/scalp.ts';
import type { ScalpCandidateView, ScalpFeeModelView, ScalpLiveOrder, ScalpLivePosition, ScalpLiveView, ScalpProfitPoint, ScalpProfitReasonStat, ScalpProfitSummary, ScalpProfitView, ScalpTelemetryLinkView, ScalpTelemetryView } from '../../../src/varlighter/views.ts';
import { niceAxis } from '../svg-plot-geometry.ts';

export const SCALP_PATH = '/api/varlighter/scalp';
export const SCALP_TELEMETRY_PATH = '/api/varlighter/scalp/telemetry';
export const SCALP_PROFIT_PATH = '/api/varlighter/scalp/profit';
export const SCALP_PROFIT_POINTS = 300;
export const SCALP_PROFIT_RANGES = [
  { hours: 24, label: '1 天' },
  { hours: 72, label: '3 天' },
  { hours: 168, label: '7 天' },
  { hours: 336, label: '14 天' },
  { hours: 720, label: '30 天' },
  { hours: 0, label: '全部' },
] as const;
export type ScalpProfitHours = typeof SCALP_PROFIT_RANGES[number]['hours'];
export const DEFAULT_SCALP_PROFIT_HOURS: ScalpProfitHours = 168;

export function scalpProfitRangeLabel(hours: number): string {
  if (hours === 0) return '全部';
  const hit = SCALP_PROFIT_RANGES.find(item => item.hours === hours);
  if (hit) return hit.label;
  return hours >= 24 && hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
}

export function scalpProfitUrl(hours: number, symbol: string | null = null, points = SCALP_PROFIT_POINTS): string {
  const base = `${SCALP_PROFIT_PATH}?hours=${encodeURIComponent(String(hours))}&points=${encodeURIComponent(String(points))}`;
  return symbol ? `${base}&symbol=${encodeURIComponent(symbol)}` : base;
}

const isFiniteNum = (val: unknown): val is number => typeof val === 'number' && Number.isFinite(val);

export function parseScalpProfitView(raw: unknown): ScalpProfitView {
  const value = raw as ScalpProfitView | null;
  if (
    !value || typeof value !== 'object'
    || !isFiniteNum(value.hours) || !isFiniteNum(value.from) || !isFiniteNum(value.to)
    || !isFiniteNum(value.retentionDays) || !isFiniteNum(value.tradesTotal) || !isFiniteNum(value.pointsShown)
    || typeof value.downsampled !== 'boolean'
    || !Array.isArray(value.availablePairs)
    || !Array.isArray(value.points)
    || !value.summary || typeof value.summary !== 'object'
    || !isFiniteNum(value.summary.trades) || !isFiniteNum(value.summary.wins)
    || !isFiniteNum(value.summary.netUsd) || !isFiniteNum(value.summary.netBeforeRebateUsd)
    || !isFiniteNum(value.summary.grossUsd) || !isFiniteNum(value.summary.rebateUsd)
    || !isFiniteNum(value.summary.maxDrawdownUsd) || !isFiniteNum(value.summary.maxDrawdownBeforeRebateUsd)
  ) {
    throw new Error('剥头皮盈利曲线应答格式不对');
  }
  return value;
}

export const SCALP_TELEMETRY_TABLE_LIMIT = 40;
export const SCALP_TELEMETRY_RANGES = [
  { hours: 1, label: '1 小时' },
  { hours: 6, label: '6 小时' },
  { hours: 24, label: '1 天' },
  { hours: 72, label: '3 天' },
  { hours: 168, label: '7 天' },
  { hours: 336, label: '14 天' },
] as const;
export type ScalpTelemetryHours = typeof SCALP_TELEMETRY_RANGES[number]['hours'];
export const DEFAULT_SCALP_TELEMETRY_HOURS: ScalpTelemetryHours = 24;

export function scalpTelemetryRangeLabel(hours: number): string {
  const hit = SCALP_TELEMETRY_RANGES.find(item => item.hours === hours);
  if (hit) return hit.label;
  return hours >= 24 && hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`;
}

export function scalpTelemetryUrl(hours: number, limit = SCALP_TELEMETRY_TABLE_LIMIT): string {
  return `${SCALP_TELEMETRY_PATH}?hours=${encodeURIComponent(String(hours))}&limit=${encodeURIComponent(String(limit))}`;
}

const isDistLike = (val: unknown): boolean => Boolean(val && typeof val === 'object' && typeof (val as { n?: unknown }).n === 'number' && Number.isFinite((val as { n: number }).n));

export function parseScalpTelemetryView(raw: unknown): ScalpTelemetryView {
  const value = raw as ScalpTelemetryView | null;
  if (
    !value || typeof value !== 'object'
    || typeof value.hours !== 'number' || !Number.isFinite(value.hours)
    || !value.summary || typeof value.summary !== 'object'
    || !isDistLike(value.summary.totalMs) || !isDistLike(value.summary.slippageBps)
    || !value.link || typeof value.link !== 'object'
    || !isDistLike(value.link.feedAdjustedMs) || !isDistLike(value.link.feedRawMs)
    || !isDistLike(value.link.exchangeQueueMs) || !isDistLike(value.link.wireAdjustedMs)
    || !isDistLike(value.link.wireRawMs) || !isDistLike(value.link.execPingRttMs)
    || !Array.isArray(value.orders)
  ) {
    throw new Error('剥头皮遥测视图应答格式不对');
  }
  return value;
}

export const SCALP_PRESETS: readonly ScalpPreset[] = [
  {
    id: 'sndk_balanced',
    name: '高波稳健反手',
    tagline: '高波美股 · 1000ms / 8bp / 反手 / 限价2bp',
    recommendedFor: ['binance:SNDKUSDT|entropy:SNDK'],
    note: '72h 实测 700ms 延迟下 188 笔 +$240.9（均笔 +12.8±3.2 bps，去 Top5 +$161.8），实盘名义 $500 控制穿档。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 2, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'sndk_impulse',
    name: '短窗强脉冲',
    tagline: '高波短窗强脉冲 · 500ms / 10bp / 反手 / 限价1.5bp',
    recommendedFor: ['binance:SNDKUSDT|entropy:SNDK'],
    note: '500ms 短窗过滤慢跟随噪音，700ms 实测均笔 18–23 bps，在 650–800ms 延迟区间均稳健盈利。',
    params: { triggerBps: 10, exitBps: 10, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'rh_strict',
    name: '严跟价过滤',
    tagline: '严过滤假信号 · 1000ms / 8bp / 反手 / 跟价比例0.2',
    recommendedFor: [],
    note: '将 followShare 收紧至 0.2 过滤领先腿假信号，降低 Entropy 已提前跟随时的追单滑点。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 1000, limitBps: 1.5, followShare: 0.2, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'nvda_short_flip',
    name: '低点差急动',
    tagline: '低点差急动 · 500ms / 8bp / 反手 / 限价1.5bp',
    recommendedFor: [],
    note: '适配低点差龙头美股与短时急动，700ms 实测均笔 +16.7 bps（t=2.5，最大回撤 $8）。',
    params: { triggerBps: 8, exitBps: 8, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'flip', maxHoldSec: 300, notionalUsd: 500, closeSlippageBps: 30, cooldownSec: 5 },
  },
  {
    id: 'nvda_conservative_rev',
    name: '保守反向试跑',
    tagline: '推荐 Binance 美股 · 500ms / 6bp / 只平不反手',
    recommendedFor: ['binance:NVDAUSDT|entropy:NVDA'],
    note: '采用 reverse 反向平仓与 $300 小名义起步，避免 flip 双倍下单穿档，适合 Binance 美股永续领先新标的小额试跑。',
    params: { triggerBps: 6, exitBps: 6, windowMs: 500, limitBps: 1.5, followShare: 0.5, exit: 'reverse', maxHoldSec: 180, notionalUsd: 300, closeSlippageBps: 30, cooldownSec: 10 },
  },
  {
    id: 'nvda_trail',
    name: '领先峰值追踪',
    tagline: 'Binance 美股 · 500ms / 6bp / 峰值回撤6bp / 限价2bp',
    recommendedFor: [],
    note: '持仓期间单向追踪 Binance 领先价最有利极值，自极值逆向回撤 ≥ 6bp 时平仓并配 30s 超时兜底。',
    params: { triggerBps: 6, exitBps: 6, trailBps: 6, windowMs: 500, limitBps: 2, followShare: 0.5, exit: 'trail', maxHoldSec: 30, notionalUsd: 300, closeSlippageBps: 30, cooldownSec: 5 },
  },
];

export const SCALP_PRESET_MAP: ReadonlyMap<ScalpPresetId, ScalpPreset> = new Map(SCALP_PRESETS.map(p => [p.id, p]));

export const DEFAULT_SCALP_LIVE_LIMITS: ScalpLiveLimits = {
  maxOpen: 1,
  maxNotionalUsd: 1_000,
  dailyLossUsd: 20,
  maxQuoteAgeSec: 10,
  maxConsecutiveErrors: 3,
  requireGrowthMode: true,
};

export const SCALP_LIVE_LIMIT_RANGES: Record<Exclude<keyof ScalpLiveLimits, 'requireGrowthMode'>, readonly [min: number, max: number, integer: boolean, label: string]> = {
  maxOpen: [1, 20, true, '同时持有上限（笔）'],
  maxNotionalUsd: [10, 500_000, false, '剥头皮总名义上限（美元）'],
  dailyLossUsd: [1, 100_000, false, '当日亏损上限（美元）'],
  maxQuoteAgeSec: [1, 60, false, '盘口有效期（秒）'],
  maxConsecutiveErrors: [1, 20, true, '连续异常暂停阈值（次）'],
};

export type ScalpPairNumericKey = Exclude<keyof ScalpLivePairParams, 'enabled' | 'presetId' | 'exit'>;
export const SCALP_LIVE_PAIR_RANGES: Record<ScalpPairNumericKey, readonly [min: number, max: number, integer: boolean, label: string]> = {
  triggerBps: [0.5, 200, false, '开仓阈值（基点）'],
  exitBps: [0.5, 200, false, '平仓阈值（基点）'],
  trailBps: [0.5, 200, false, '回撤止盈阈值（基点）'],
  windowMs: [100, 10_000, true, '判断窗口（毫秒）'],
  limitBps: [0, 100, false, '限价余量（基点）'],
  followShare: [0, 1, false, '已跟上比例'],
  maxHoldSec: [1, 86_400, true, '最长持有（秒）'],
  notionalUsd: [10, 100_000, false, '单笔名义金额（美元）'],
  closeSlippageBps: [1, 300, false, '平仓保护滑点（基点）'],
  cooldownSec: [0, 3_600, true, '冷却时长（秒）'],
};

export const SCALP_EXIT_SHORT: Record<ScalpExit, string> = {
  flip: '反手',
  trail: '峰值追踪',
  mirror: '条件平',
  reverse: '反向平',
  hold: '持有到期',
};

export const SCALP_LIVE_REASON_LABELS: Record<string, string> = {
  reverse: '反向触发平仓',
  flip: '反手换边',
  trail: '峰值回撤止盈/止损',
  timeout: '最长持有到时',
  manual: '人工平仓',
  dismissed: '人工结清',
  not_filled: '未成交',
};

export const scalpReasonLabel = (reason: string): string => SCALP_LIVE_REASON_LABELS[reason] ?? reason;

export const SCALP_LIVE_STATE_LABELS: Record<'opening' | 'open' | 'closing' | 'stuck', string> = {
  opening: '开仓中',
  open: '持仓中',
  closing: '平仓中',
  stuck: '需人工处理',
};

export type ScalpLimitsForm = Record<Exclude<keyof ScalpLiveLimits, 'requireGrowthMode'>, string> & { requireGrowthMode: boolean };
export type ScalpPairForm = Record<ScalpPairNumericKey, string> & {
  enabled: boolean;
  presetId: ScalpPresetId | 'custom' | null;
  exit: ScalpExit;
};
export interface ScalpConfigForm {
  on: boolean;
  limits: ScalpLimitsForm;
  pairs: Record<string, ScalpPairForm>;
}

const LEG_RE = /^binance:([A-Za-z0-9._-]{1,24})\|entropy:([A-Za-z0-9._-]{1,24})$/;
export function parseScalpClientPair(key: string): { leadVenue: 'binance'; leadSymbol: string; entropySymbol: string } | null {
  const match = LEG_RE.exec(key);
  if (!match) return null;
  return { leadVenue: 'binance', leadSymbol: match[1]!, entropySymbol: match[2]! };
}

export function recommendedScalpPresetId(key: string): ScalpPresetId {
  const exact = SCALP_PRESETS.find(p => p.recommendedFor.includes(key));
  if (exact) return exact.id;
  const parsed = parseScalpClientPair(key);
  if (parsed) {
    if (parsed.entropySymbol === 'SNDK') return 'sndk_balanced';
    if (parsed.entropySymbol === 'NVDA') return 'nvda_conservative_rev';
  }
  return 'nvda_conservative_rev';
}

export function defaultScalpPairForm(key: string, enabled = false): ScalpPairForm {
  const preset = SCALP_PRESET_MAP.get(recommendedScalpPresetId(key))!;
  return pairParamsToForm({ enabled, presetId: preset.id, ...preset.params });
}

export function pairParamsToForm(params: ScalpLivePairParams): ScalpPairForm {
  return {
    enabled: params.enabled,
    presetId: params.presetId,
    exit: params.exit,
    triggerBps: String(params.triggerBps),
    exitBps: String(params.exitBps),
    trailBps: String(params.trailBps ?? 6),
    windowMs: String(params.windowMs),
    limitBps: String(params.limitBps),
    followShare: String(params.followShare),
    maxHoldSec: String(params.maxHoldSec),
    notionalUsd: String(params.notionalUsd),
    closeSlippageBps: String(params.closeSlippageBps),
    cooldownSec: String(params.cooldownSec),
  };
}

export function applyPresetToPairForm(current: ScalpPairForm, presetId: ScalpPresetId): ScalpPairForm {
  const preset = SCALP_PRESET_MAP.get(presetId);
  if (!preset) return current;
  return pairParamsToForm({ enabled: current.enabled, presetId, ...preset.params });
}

export function detectMatchingPresetId(form: ScalpPairForm): ScalpPresetId | 'custom' {
  const needExitBps = form.exit !== 'hold' && form.exit !== 'trail';
  for (const preset of SCALP_PRESETS) {
    const p = preset.params;
    if (
      form.exit === p.exit
      && Number(form.triggerBps) === p.triggerBps
      && (!needExitBps || Number(form.exitBps) === p.exitBps)
      && (form.exit !== 'trail' || Number(form.trailBps) === (p.trailBps ?? 6))
      && Number(form.windowMs) === p.windowMs
      && Number(form.limitBps) === p.limitBps
      && Number(form.followShare) === p.followShare
      && Number(form.maxHoldSec) === p.maxHoldSec
      && Number(form.notionalUsd) === p.notionalUsd
      && Number(form.closeSlippageBps) === p.closeSlippageBps
      && Number(form.cooldownSec) === p.cooldownSec
    ) {
      return preset.id;
    }
  }
  return 'custom';
}

export function limitsToForm(limits: ScalpLiveLimits): ScalpLimitsForm {
  return {
    maxOpen: String(limits.maxOpen),
    maxNotionalUsd: String(limits.maxNotionalUsd),
    dailyLossUsd: String(limits.dailyLossUsd),
    maxQuoteAgeSec: String(limits.maxQuoteAgeSec),
    maxConsecutiveErrors: String(limits.maxConsecutiveErrors),
    requireGrowthMode: limits.requireGrowthMode,
  };
}

export function scalpConfigToForm(cfg: ScalpLiveConfig, candidates: readonly ScalpCandidateView[]): ScalpConfigForm {
  const pairs: Record<string, ScalpPairForm> = {};
  for (const cand of candidates) {
    pairs[cand.pairKey] = pairParamsToForm(cfg.pairs[cand.pairKey] ?? cand.config);
  }
  for (const [key, val] of Object.entries(cfg.pairs)) {
    if (!(key in pairs)) pairs[key] = pairParamsToForm(val);
  }
  return { on: cfg.on, limits: limitsToForm(cfg.limits), pairs };
}

function readNum(raw: string, [min, max, integer, label]: readonly [number, number, boolean, string], prefix = ''): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${prefix}${label}不能为空` };
  const val = Number(trimmed);
  if (!Number.isFinite(val) || (integer && !Number.isInteger(val)) || val < min || val > max) {
    return { ok: false, error: `${prefix}${label}须在 ${min} 到 ${max} 之间${integer ? '（整数）' : ''}` };
  }
  return { ok: true, value: val };
}

export function findDuplicateEntropyContracts(form: ScalpConfigForm, candidates: readonly ScalpCandidateView[]): Map<string, string> {
  const seen = new Map<string, string>();
  const duplicates = new Map<string, string>();
  for (const [pairKey, pairForm] of Object.entries(form.pairs)) {
    if (!pairForm.enabled) continue;
    const cand = candidates.find(c => c.pairKey === pairKey);
    const parsed = parseScalpClientPair(pairKey);
    const contract = (cand?.entropy.symbol ?? parsed?.entropySymbol ?? pairKey).toUpperCase();
    const first = seen.get(contract);
    if (first) {
      duplicates.set(pairKey, first);
      if (!duplicates.has(first)) duplicates.set(first, pairKey);
    } else {
      seen.set(contract, pairKey);
    }
  }
  return duplicates;
}

export function orphanScalpPairs(form: ScalpConfigForm, candidates: readonly ScalpCandidateView[]): { pairKey: string; form: ScalpPairForm }[] {
  const known = new Set(candidates.map(c => c.pairKey));
  return Object.entries(form.pairs)
    .filter(([key]) => !known.has(key))
    .map(([pairKey, pf]) => ({ pairKey, form: pf }));
}

export function parseScalpConfigForm(form: ScalpConfigForm, candidates: readonly ScalpCandidateView[]): { ok: true; value: ScalpLiveConfig } | { ok: false; error: string } {
  const limOut = { requireGrowthMode: form.limits.requireGrowthMode } as Record<string, unknown>;
  for (const [field, range] of Object.entries(SCALP_LIVE_LIMIT_RANGES) as [Exclude<keyof ScalpLiveLimits, 'requireGrowthMode'>, readonly [number, number, boolean, string]][]) {
    const res = readNum(form.limits[field], range);
    if (!res.ok) return res;
    limOut[field] = res.value;
  }

  const dups = findDuplicateEntropyContracts(form, candidates);
  if (dups.size > 0) {
    const [pairA, pairB] = dups.entries().next().value!;
    return { ok: false, error: `同一 Entropy 合约最多启用一个领先源，当前冲突：${pairA} 与 ${pairB}` };
  }

  const candByKey = new Map(candidates.map(c => [c.pairKey, c]));
  const pairsOut: Record<string, ScalpLivePairParams> = {};
  for (const [key, pairForm] of Object.entries(form.pairs)) {
    const cand = candByKey.get(key);
    if (pairForm.enabled) {
      if (!cand) return { ok: false, error: `${key} 不在当前可用目录中，请先停用或移除后再保存` };
      if (cand.conflict && (form.on || cand.conflict.includes('还有持仓'))) {
        return { ok: false, error: `${key} 存在冲突：${cand.conflict}` };
      }
    }
    const nums = {} as Partial<Record<ScalpPairNumericKey, number>>;
    for (const [field, range] of Object.entries(SCALP_LIVE_PAIR_RANGES) as [ScalpPairNumericKey, readonly [number, number, boolean, string]][]) {
      if (field === 'trailBps' && pairForm.exit !== 'trail') continue;
      if (field === 'exitBps' && (pairForm.exit === 'hold' || pairForm.exit === 'trail')) continue;
      const res = readNum(pairForm[field], range, `${key} `);
      if (!res.ok) return res;
      nums[field] = res.value;
    }
    const exitBps = nums.exitBps ?? nums.triggerBps!;
    pairsOut[key] = {
      enabled: pairForm.enabled,
      presetId: detectMatchingPresetId(pairForm),
      exit: pairForm.exit,
      triggerBps: nums.triggerBps!,
      exitBps,
      ...(pairForm.exit === 'trail' ? { trailBps: nums.trailBps! } : {}),
      windowMs: nums.windowMs!,
      limitBps: nums.limitBps!,
      followShare: nums.followShare!,
      maxHoldSec: nums.maxHoldSec!,
      notionalUsd: nums.notionalUsd!,
      closeSlippageBps: nums.closeSlippageBps!,
      cooldownSec: nums.cooldownSec!,
    };
  }

  return {
    ok: true,
    value: {
      on: form.on,
      limits: limOut as unknown as ScalpLiveLimits,
      pairs: pairsOut,
    },
  };
}

const canonicalPairForm = (pair: ScalpPairForm): ScalpPairForm => ({
  ...pair,
  exitBps: pair.exit === 'hold' || pair.exit === 'trail' ? '' : pair.exitBps,
  trailBps: pair.exit === 'trail' ? pair.trailBps : '',
});

const canonicalConfigForm = (form: ScalpConfigForm): ScalpConfigForm => ({
  ...form,
  pairs: Object.fromEntries(Object.entries(form.pairs).map(([key, pair]) => [key, canonicalPairForm(pair)])),
});

export function sameScalpConfigForm(a: ScalpConfigForm, b: ScalpConfigForm): boolean {
  return JSON.stringify(canonicalConfigForm(a)) === JSON.stringify(canonicalConfigForm(b));
}

export interface ScalpDraftState {
  serverText: string;
  base: ScalpConfigForm;
  form: ScalpConfigForm;
  diverged: boolean;
}

export function mergeServerIntoDraft(prev: ScalpDraftState | null, serverCfg: ScalpLiveConfig, candidates: readonly ScalpCandidateView[]): ScalpDraftState {
  const serverText = JSON.stringify(serverCfg);
  const nextBase = scalpConfigToForm(serverCfg, candidates);
  if (!prev) return { serverText, base: nextBase, form: nextBase, diverged: false };
  if (prev.serverText === serverText) {
    const missingInForm = candidates.some(c => !(c.pairKey in prev.form.pairs));
    const missingInBase = candidates.some(c => !(c.pairKey in prev.base.pairs));
    if (!missingInForm && !missingInBase) return prev;
    const basePairs = { ...prev.base.pairs };
    const formPairs = { ...prev.form.pairs };
    for (const cand of candidates) {
      if (!(cand.pairKey in basePairs)) basePairs[cand.pairKey] = nextBase.pairs[cand.pairKey]!;
      if (!(cand.pairKey in formPairs)) formPairs[cand.pairKey] = nextBase.pairs[cand.pairKey]!;
    }
    return {
      serverText,
      base: { ...prev.base, pairs: basePairs },
      form: { ...prev.form, pairs: formPairs },
      diverged: prev.diverged,
    };
  }
  const dirty = !sameScalpConfigForm(prev.form, prev.base);
  const formPairs = { ...prev.form.pairs };
  for (const cand of candidates) {
    if (!(cand.pairKey in formPairs)) formPairs[cand.pairKey] = nextBase.pairs[cand.pairKey]!;
  }
  return {
    serverText,
    base: nextBase,
    form: dirty ? { ...prev.form, pairs: formPairs } : nextBase,
    diverged: dirty,
  };
}

export function scalpEnableConfirmText(next: ScalpLiveConfig): string | null {
  if (!next.on) return null;
  const enabled = Object.entries(next.pairs).filter(([, cfg]) => cfg.enabled);
  if (!enabled.length) return null;
  const summary = enabled.map(([key, cfg]) => `${key}（${SCALP_EXIT_SHORT[cfg.exit]} · $${cfg.notionalUsd}）`).join('、');
  return `确认开启 Entropy 单边剥头皮实盘？将在 Binance 美股永续领先推价时按设置自动在独立非统一 Entropy 账户（entropy_scalp）发真实订单：\n已启用配对：${summary}\n总名义上限：$${next.limits.maxNotionalUsd}，日亏上限：$${next.limits.dailyLossUsd}`;
}

export function summarizeOrderLatency(view: ScalpLiveView): {
  sent: number;
  filled: number;
  p50TotalMs: number | null;
  p90TotalMs: number | null;
  avgSlippageBps: number | null;
  recentOrders: { pairKey: string; order: ScalpLiveOrder }[];
} {
  const byKey = new Map<string, { pairKey: string; order: ScalpLiveOrder }>();
  const addOrder = (pairKey: string, order: ScalpLiveOrder) => {
    const k = `${pairKey}:${order.clientId}`;
    const existing = byKey.get(k);
    if (!existing) {
      byKey.set(k, { pairKey, order: { ...order } });
      return;
    }
    // 同一 clientId 的 flip 单会同时挂在前一笔平仓与后一笔新仓下，遥测按交易所实单去重并累加数量。
    existing.order = {
      ...existing.order,
      qty: existing.order.qty + order.qty,
      filledQty: existing.order.filledQty + order.filledQty,
    };
  };
  for (const pos of view.positions) {
    for (const order of pos.orders) addOrder(pos.pairKey, order);
  }
  for (const trade of view.trades) {
    for (const order of trade.orders) addOrder(trade.pairKey, order);
  }
  const orders = [...byKey.values()].sort((a, b) => b.order.sentAt - a.order.sentAt);
  const totals = orders.map(item => item.order.totalMs ?? (item.order.confirmAt - item.order.sentAt)).filter(ms => Number.isFinite(ms) && ms >= 0).sort((a, b) => a - b);
  const quantile = (q: number) => totals.length ? totals[Math.min(totals.length - 1, Math.round((totals.length - 1) * q))]! : null;
  const slips = orders.map(item => item.order.slippageBps).filter((v): v is number => v !== null && Number.isFinite(v));
  const filled = orders.filter(item => item.order.filledQty > 0).length;
  return {
    sent: orders.length,
    filled,
    p50TotalMs: quantile(0.5),
    p90TotalMs: quantile(0.9),
    avgSlippageBps: slips.length ? slips.reduce((s, v) => s + v, 0) / slips.length : null,
    recentOrders: orders.slice(0, 40),
  };
}

export const activePositionRemaining = (pos: Pick<ScalpLivePosition, 'qty' | 'exitQty'>): number => Math.max(0, pos.qty - pos.exitQty);

const linkMs = (value: number | null | undefined): string => value === null || value === undefined || !Number.isFinite(value) ? '—' : `${Math.abs(value) < 10 ? value.toFixed(1) : Math.round(value)}ms`;

/** 发单链路上两段的观测（docs/dexspread.md 第 55、56 节）：Binance 行情到本机（含内部排队与网络本机拆分）、本机到 Hyperliquid 下单连接的往返。旧版服务没有这些字段时返回 null，页面不显示这一行。 */
export function scalpLinkLatency(view: Pick<ScalpLiveView, 'leadFeed' | 'entropyExec'>): { feed: string; exec: string } | null {
  const lag = view.leadFeed.lag;
  const ping = view.entropyExec?.pingRttMs;
  if (!lag && !ping) return null;
  let feed = '—';
  if (lag && lag.rawMs.n > 0) {
    // 没有时钟差估计时只能给原始差值，它含两边时钟的偏差，要标出来。
    const dist = lag.adjustedMs ?? lag.rawMs;
    const parts: string[] = [];
    if (lag.exchangeQueueMs && lag.exchangeQueueMs.n > 0) {
      parts.push(`币安内部 P50 ${linkMs(lag.exchangeQueueMs.p50)} / P90 ${linkMs(lag.exchangeQueueMs.p90)}`);
    }
    if (lag.wireRawMs && lag.wireRawMs.n > 0) {
      const wireDist = lag.adjustedMs ? lag.wireAdjustedMs : lag.wireRawMs;
      if (wireDist) {
        parts.push(`网络与本机 P50 ${linkMs(wireDist.p50)} / P90 ${linkMs(wireDist.p90)}`);
      }
    }
    const detail = parts.length ? `（${parts.join(' · ')}）` : '';
    feed = `P50 ${linkMs(dist.p50)} / P90 ${linkMs(dist.p90)}${lag.adjustedMs ? '' : '（未校正时钟差）'}${detail} · ${lag.rawMs.n} 条`;
  }
  const exec = ping && ping.n > 0 ? `P50 ${linkMs(ping.p50)} / P90 ${linkMs(ping.p90)} · ${ping.n} 次` : '—';
  return { feed, exec };
}

/** 顶部指标卡里的 Binance WS 连接摘要：区分待机（无实盘标的 0 连接）、多路直连、与旧版服务。 */
export function scalpLeadFeedFoot(leadFeed: Pick<ScalpLiveView['leadFeed'], 'connected' | 'subscribedCount' | 'targetCount' | 'connections' | 'targetConnections' | 'transport'>): string {
  if (leadFeed.targetConnections === 0 && leadFeed.subscribedCount === 0 && !leadFeed.connected) {
    return `Binance WS 待机（0/${leadFeed.targetCount}）`;
  }
  if (leadFeed.connected) {
    const multi = typeof leadFeed.connections === 'number' && typeof leadFeed.targetConnections === 'number' && leadFeed.targetConnections > 1;
    const route = multi ? ` · ${leadFeed.connections}/${leadFeed.targetConnections} 路` : '';
    const mode = leadFeed.transport === 'direct' ? ' · 无压缩' : '';
    return `Binance WS 已连（${leadFeed.subscribedCount}/${leadFeed.targetCount}${route}${mode}）`;
  }
  return `Binance WS 未连（${leadFeed.subscribedCount}/${leadFeed.targetCount}）`;
}

/** 格式化时间范围遥测的面板头部摘要。 */
export function formatScalpTelemetrySummary(view: Pick<ScalpTelemetryView, 'summary' | 'ordersShown' | 'ordersTotal'>): string {
  const { summary, ordersShown, ordersTotal } = view;
  const p50 = summary.totalMs.p50 === null ? '—' : `${Math.round(summary.totalMs.p50)}ms`;
  const p90 = summary.totalMs.p90 === null ? '—' : `${Math.round(summary.totalMs.p90)}ms`;
  const slip = summary.slippageBps.mean === null ? '—' : `${summary.slippageBps.mean.toFixed(2)} bps`;
  const head = summary.truncated
    ? `共 ${ordersTotal} 笔（汇总取最新 ${summary.sent} 笔）`
    : `共 ${summary.sent} 笔`;
  const tail = ordersTotal > ordersShown && ordersShown > 0 ? ` · 表列最新 ${ordersShown} 笔` : '';
  return `${head} · 成交 ${summary.filled} 笔 · P50 ${p50} / P90 ${p90} · 均滑点 ${slip}${tail}`;
}

/** 格式化时间范围遥测的链路延时（Binance 到达与拆解 + Hyperliquid ping 往返）。 */
export function formatScalpTelemetryLink(link: ScalpTelemetryLinkView): { feed: string; exec: string } {
  let feed = '—';
  if (link.feedAdjustedMs.n > 0) {
    const parts: string[] = [];
    if (link.exchangeQueueMs.n > 0) {
      parts.push(`币安内部 P50 ${linkMs(link.exchangeQueueMs.p50)} / P90 ${linkMs(link.exchangeQueueMs.p90)}`);
    }
    if (link.wireAdjustedMs.n > 0) {
      parts.push(`网络与本机 P50 ${linkMs(link.wireAdjustedMs.p50)} / P90 ${linkMs(link.wireAdjustedMs.p90)}`);
    }
    const detail = parts.length ? `（${parts.join(' · ')}）` : '';
    const count = link.feedRawMs.n > link.feedAdjustedMs.n
      ? `已校正 ${link.feedAdjustedMs.n} / ${link.feedRawMs.n} 条`
      : `${link.feedAdjustedMs.n} 条`;
    feed = `P50 ${linkMs(link.feedAdjustedMs.p50)} / P90 ${linkMs(link.feedAdjustedMs.p90)}${detail} · ${count}`;
  } else if (link.feedRawMs.n > 0) {
    const parts: string[] = [];
    if (link.exchangeQueueMs.n > 0) {
      parts.push(`币安内部 P50 ${linkMs(link.exchangeQueueMs.p50)} / P90 ${linkMs(link.exchangeQueueMs.p90)}`);
    }
    if (link.wireRawMs.n > 0) {
      parts.push(`网络与本机 P50 ${linkMs(link.wireRawMs.p50)} / P90 ${linkMs(link.wireRawMs.p90)}`);
    }
    const detail = parts.length ? `（${parts.join(' · ')}）` : '';
    feed = `P50 ${linkMs(link.feedRawMs.p50)} / P90 ${linkMs(link.feedRawMs.p90)}（未校正时钟差）${detail} · ${link.feedRawMs.n} 条`;
  }
  const exec = link.execPingRttMs.n > 0
    ? `P50 ${linkMs(link.execPingRttMs.p50)} / P90 ${linkMs(link.execPingRttMs.p90)} · ${link.execPingRttMs.n} 次`
    : '—';
  return { feed, exec };
}

const COVERAGE_SLACK_MS = 5 * 60_000;

/** 窗口起点早于持久化遥测启用时刻时返回诚实的覆盖范围提示，避免误判为完整窗口。 */
export function scalpTelemetryCoverageNote(
  view: Pick<ScalpTelemetryView, 'from' | 'telemetrySince' | 'earliestOrderAt'>,
  formatTime: (ms: number) => string,
): string | null {
  if (view.telemetrySince === null || view.telemetrySince <= view.from + COVERAGE_SLACK_MS) return null;
  if (view.earliestOrderAt !== null && view.earliestOrderAt < view.telemetrySince) {
    return `全量记录始于 ${formatTime(view.telemetrySince)}（更早仅含升级前保留样本）`;
  }
  return `记录始于 ${formatTime(view.telemetrySince)}`;
}

/** 格式化剥头皮费率基点（最多保留 4 位有效小数并去掉尾零，如 -0.2592 / 0.864 / 0.9）。 */
export function formatScalpFeeBps(value: number | null | undefined, maxDecimals = 4): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const fixed = value.toFixed(maxDecimals).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
}

/** 候选配对行里的费率文案：有返佣拆分时展示返后净费率与实扣费率，旧版服务回退单边费率。 */
export function formatScalpCandidateFee(
  cand: Pick<ScalpCandidateView, 'feeBps' | 'grossFeeBps' | 'rebateBps' | 'feeSource'>,
): string {
  if (typeof cand.feeBps !== 'number' || !Number.isFinite(cand.feeBps)) return '费率未知';
  if (typeof cand.grossFeeBps === 'number' && Number.isFinite(cand.grossFeeBps) && typeof cand.rebateBps === 'number' && cand.rebateBps > 0) {
    return `返后净 ${formatScalpFeeBps(cand.feeBps)} bps（实扣 ${formatScalpFeeBps(cand.grossFeeBps)}）`;
  }
  return `单边 ${formatScalpFeeBps(cand.feeBps)} bps`;
}

/** 顶部风控限额面板下的返佣口径说明；旧版服务无 feeModel 时返回 null。 */
export function formatScalpFeeModelNote(
  feeModel: ScalpFeeModelView | null | undefined,
  formatTime: (ms: number) => string,
): string | null {
  if (!feeModel) return null;
  const source = feeModel.source === 'snapshot'
    ? (feeModel.snapshotAt ? `HL 费率快照 ${formatTime(feeModel.snapshotAt)}` : 'HL 费率快照')
    : '目录费率回退（尚无 HL 费率快照）';
  const discounts: string[] = [];
  if (typeof feeModel.referralDiscount === 'number' && feeModel.referralDiscount > 0) {
    discounts.push(`推荐折扣 ${(feeModel.referralDiscount * 100).toFixed(1).replace(/\.0$/, '')}%`);
  }
  if (typeof feeModel.stakingDiscount === 'number' && feeModel.stakingDiscount > 0) {
    discounts.push(`质押折扣 ${(feeModel.stakingDiscount * 100).toFixed(1).replace(/\.0$/, '')}%`);
  }
  const discText = discounts.length ? `，含 ${discounts.join('、')}` : '';
  const hasSplit = typeof feeModel.selfRebateBps === 'number' && Number.isFinite(feeModel.selfRebateBps)
    && typeof feeModel.referrerRebateBps === 'number' && Number.isFinite(feeModel.referrerRebateBps);
  const rebatePart = hasSplit
    ? `返佣 ${formatScalpFeeBps(feeModel.rebateBps)} bps（自返 ${formatScalpFeeBps(feeModel.selfRebateBps)} + 推荐全返 ${formatScalpFeeBps(feeModel.referrerRebateBps)}）`
    : `返佣 ${formatScalpFeeBps(feeModel.rebateBps)} bps`;
  return `当前返佣口径：${feeModel.label} · 实扣 ${formatScalpFeeBps(feeModel.grossFeeBps)} bps − ${rebatePart} = 单边净 ${formatScalpFeeBps(feeModel.netFeeBps)} bps（往返 ${formatScalpFeeBps(feeModel.roundTripNetFeeBps)} bps · ${source}${discText}）`;
}

/** 顶部当日盈亏指标卡脚注：有当日预期返佣时展开返佣前净盈亏与预期返佣。 */
export function formatScalpTodayFoot(
  view: Pick<ScalpLiveView, 'todayNetBeforeRebateUsd' | 'todayRebateUsd' | 'config' | 'skipStats'>,
  fmtUsd: (value: number, digits?: number) => string,
  fmtSignedUsd: (value: number, digits?: number) => string,
): string {
  const base = `日亏上限 ${fmtUsd(view.config.limits.dailyLossUsd, 0)} · 今日跳过 ${view.skipStats.total} 次`;
  if (typeof view.todayRebateUsd === 'number' && view.todayRebateUsd > 0 && typeof view.todayNetBeforeRebateUsd === 'number' && Number.isFinite(view.todayNetBeforeRebateUsd)) {
    return `返前 ${fmtSignedUsd(view.todayNetBeforeRebateUsd, 2)} · 预期返 +${fmtUsd(view.todayRebateUsd, 2)} · ${base}`;
  }
  return base;
}

export interface ScalpProfitPlotRow {
  time: number;
  isAnchor: boolean;
  isCompressedStep: boolean;
  stepTrades: number;
  stepDeltaNetUsd: number;
  stepDeltaBeforeUsd: number;
  cumTrades: number;
  count: number;
  cumNetUsd: number;
  cumNetBeforeRebateUsd: number;
  cumGrossUsd: number;
  cumRebateUsd: number;
  drawdownNetUsd: number;
  drawdownBeforeRebateUsd: number;
  deltaNetUsd: number;
  deltaNetBeforeRebateUsd: number;
  pairKey?: string;
  side?: 'buy' | 'sell';
  reason?: string;
  netBps?: number;
  estimated?: boolean;
}

export interface ScalpProfitPlotModel {
  rows: ScalpProfitPlotRow[];
  xDomain: [number, number];
  yDomain: [number, number];
  yTicks: number[];
  yStep: number;
  ddDomain: [number, number];
  ddTicks: number[];
  ddStep: number;
}

/** 根据后端返回的真实成交曲线点生成主图与回撤副图的坐标轴与起点 $0 锚点（确保单笔成交也能绘制阶梯跳变）。 */
export function buildScalpProfitPlotModel(
  points: readonly ScalpProfitPoint[],
  from: number,
  showGross = false,
): ScalpProfitPlotModel | null {
  if (!points.length) return null;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const span = Math.max(0, last.t - first.t);
  const pad = span > 0 ? Math.max(60_000, Math.round(span * 0.03)) : 60_000;
  let anchorTime = first.t > 0 ? Math.max(0, first.t - pad) : 0;
  if (from > 0 && from < first.t) anchorTime = Math.max(from, anchorTime);
  if (anchorTime >= first.t && first.t > 0) anchorTime = first.t - 1;

  const rows: ScalpProfitPlotRow[] = [];
  if (anchorTime < first.t) {
    rows.push({
      time: anchorTime,
      isAnchor: true,
      isCompressedStep: false,
      stepTrades: 0,
      stepDeltaNetUsd: 0,
      stepDeltaBeforeUsd: 0,
      cumTrades: 0,
      count: 0,
      cumNetUsd: 0,
      cumNetBeforeRebateUsd: 0,
      cumGrossUsd: 0,
      cumRebateUsd: 0,
      drawdownNetUsd: 0,
      drawdownBeforeRebateUsd: 0,
      deltaNetUsd: 0,
      deltaNetBeforeRebateUsd: 0,
    });
  }

  let yMin = 0;
  let yMax = 0;
  let ddMin = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const prev = i > 0 ? points[i - 1]! : null;
    const stepTrades = p.cumTrades - (prev?.cumTrades ?? 0);
    const stepDeltaNetUsd = p.cumNetUsd - (prev?.cumNetUsd ?? 0);
    const stepDeltaBeforeUsd = p.cumNetBeforeRebateUsd - (prev?.cumNetBeforeRebateUsd ?? 0);
    rows.push({
      time: p.t,
      isAnchor: false,
      isCompressedStep: stepTrades > p.count,
      stepTrades,
      stepDeltaNetUsd,
      stepDeltaBeforeUsd,
      cumTrades: p.cumTrades,
      count: p.count,
      cumNetUsd: p.cumNetUsd,
      cumNetBeforeRebateUsd: p.cumNetBeforeRebateUsd,
      cumGrossUsd: p.cumGrossUsd,
      cumRebateUsd: p.cumRebateUsd,
      drawdownNetUsd: p.drawdownNetUsd,
      drawdownBeforeRebateUsd: p.drawdownBeforeRebateUsd,
      deltaNetUsd: p.deltaNetUsd,
      deltaNetBeforeRebateUsd: p.deltaNetBeforeRebateUsd,
      ...(p.pairKey !== undefined ? { pairKey: p.pairKey } : {}),
      ...(p.side !== undefined ? { side: p.side } : {}),
      ...(p.reason !== undefined ? { reason: p.reason } : {}),
      ...(p.netBps !== undefined ? { netBps: p.netBps } : {}),
      ...(p.estimated !== undefined ? { estimated: p.estimated } : {}),
    });
    yMin = Math.min(yMin, p.cumNetUsd, p.cumNetBeforeRebateUsd, ...(showGross ? [p.cumGrossUsd] : []));
    yMax = Math.max(yMax, p.cumNetUsd, p.cumNetBeforeRebateUsd, ...(showGross ? [p.cumGrossUsd] : []));
    ddMin = Math.min(ddMin, p.drawdownNetUsd, p.drawdownBeforeRebateUsd);
  }

  const yAxis = yMin === 0 && yMax === 0 ? niceAxis(-0.5, 0.5, 5) : niceAxis(yMin, yMax, 5);
  const yStep = yAxis.ticks.length > 1 ? Math.abs(yAxis.ticks[1]! - yAxis.ticks[0]!) : 1;
  const ddAxis = niceAxis(ddMin < 0 ? ddMin : -0.1, 0, 3);
  const ddStep = ddAxis.ticks.length > 1 ? Math.abs(ddAxis.ticks[1]! - ddAxis.ticks[0]!) : 1;
  const xStart = rows[0]!.time;
  const xEnd = rows[rows.length - 1]!.time;
  return {
    rows,
    xDomain: [xStart, xEnd > xStart ? xEnd : xStart + 60_000],
    yDomain: yAxis.domain,
    yTicks: yAxis.ticks,
    yStep,
    ddDomain: ddAxis.domain,
    ddTicks: ddAxis.ticks,
    ddStep,
  };
}

/** 404 旧版服务降级：基于 GET /api/varlighter/scalp 返回的最近 50 笔内存成交按所选窗口和标的就地计算退化曲线。 */
export function buildLegacyScalpProfitView(
  view: Pick<ScalpLiveView, 'now' | 'trades' | 'byPair'>,
  hours: number,
  symbol: string | null,
): ScalpProfitView {
  const queryFrom = hours === 0 ? 0 : Math.max(0, view.now - hours * 3_600_000);
  const availablePairs = [...new Set([...view.byPair.map(r => r.pairKey), ...view.trades.map(t => t.pairKey)])];
  const filtered = view.trades
    .filter(t => t.closedAt >= queryFrom && t.closedAt <= view.now && (!symbol || t.pairKey === symbol))
    .slice()
    .sort((a, b) => a.closedAt - b.closedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const n = filtered.length;
  let wins = 0;
  let losses = 0;
  let flat = 0;
  let grossUsd = 0;
  let feesUsd = 0;
  let grossFeesUsd = 0;
  let rebateUsd = 0;
  let netBeforeRebateUsd = 0;
  let netUsd = 0;
  let sumNetBps = 0;
  let sumNetBeforeBps = 0;
  let grossProfitUsd = 0;
  let grossLossUsd = 0;
  let notionalUsd = 0;
  let peakNet = 0;
  let peakBefore = 0;
  let maxDrawdownUsd = 0;
  let maxDrawdownBeforeRebateUsd = 0;
  let bestTradeUsd: number | null = null;
  let worstTradeUsd: number | null = null;
  let bestTradeBps: number | null = null;
  let worstTradeBps: number | null = null;
  const byReasonMap = new Map<string, ScalpProfitReasonStat>();
  const holds: number[] = [];
  const netList: number[] = [];
  const points: ScalpProfitPoint[] = [];

  for (let i = 0; i < n; i++) {
    const trade = filtered[i]!;
    const hasGrossFees = isFiniteNum(trade.grossFeesUsd);
    const hasRebate = isFiniteNum(trade.rebateUsd);
    let tGrossFees: number;
    let tRebate: number;
    if (hasGrossFees && hasRebate) {
      tGrossFees = trade.grossFeesUsd!;
      tRebate = trade.rebateUsd!;
    } else if (hasRebate) {
      tRebate = trade.rebateUsd!;
      tGrossFees = trade.feesUsd + tRebate;
    } else if (hasGrossFees) {
      tGrossFees = trade.grossFeesUsd!;
      tRebate = tGrossFees - trade.feesUsd;
    } else {
      tGrossFees = trade.feesUsd;
      tRebate = 0;
    }
    const tNetBefore = isFiniteNum(trade.netBeforeRebateUsd) ? trade.netBeforeRebateUsd : (trade.netUsd - tRebate);
    const tNetBeforeBps = isFiniteNum(trade.netBeforeRebateBps)
      ? trade.netBeforeRebateBps
      : (trade.notionalUsd > 0 ? (tNetBefore / trade.notionalUsd) * 10_000 : trade.netBps);

    if (trade.netUsd > 0) { wins++; grossProfitUsd += trade.netUsd; }
    else if (trade.netUsd < 0) { losses++; grossLossUsd += -trade.netUsd; }
    else flat++;

    grossUsd += trade.grossUsd;
    feesUsd += trade.feesUsd;
    grossFeesUsd += tGrossFees;
    rebateUsd += tRebate;
    netBeforeRebateUsd += tNetBefore;
    netUsd += trade.netUsd;
    sumNetBps += trade.netBps;
    sumNetBeforeBps += tNetBeforeBps;
    notionalUsd += trade.notionalUsd;
    holds.push(Math.max(0, trade.closedAt - trade.openedAt));
    netList.push(trade.netUsd);

    if (bestTradeUsd === null || trade.netUsd > bestTradeUsd) bestTradeUsd = trade.netUsd;
    if (worstTradeUsd === null || trade.netUsd < worstTradeUsd) worstTradeUsd = trade.netUsd;
    if (bestTradeBps === null || trade.netBps > bestTradeBps) bestTradeBps = trade.netBps;
    if (worstTradeBps === null || trade.netBps < worstTradeBps) worstTradeBps = trade.netBps;

    if (netUsd > peakNet) peakNet = netUsd;
    if (netBeforeRebateUsd > peakBefore) peakBefore = netBeforeRebateUsd;
    const ddNet = netUsd - peakNet;
    const ddBefore = netBeforeRebateUsd - peakBefore;
    if (-ddNet > maxDrawdownUsd) maxDrawdownUsd = -ddNet;
    if (-ddBefore > maxDrawdownBeforeRebateUsd) maxDrawdownBeforeRebateUsd = -ddBefore;

    const rKey = trade.reason || 'unknown';
    const rRow = byReasonMap.get(rKey) ?? { trades: 0, wins: 0, netUsd: 0, netBeforeRebateUsd: 0 };
    rRow.trades++;
    if (trade.netUsd > 0) rRow.wins++;
    rRow.netUsd += trade.netUsd;
    rRow.netBeforeRebateUsd += tNetBefore;
    byReasonMap.set(rKey, rRow);

    const prev = points.length > 0 ? points[points.length - 1]! : null;
    if (prev && prev.t === trade.closedAt) {
      prev.cumTrades = i + 1;
      prev.count += 1;
      prev.cumNetUsd = netUsd;
      prev.cumNetBeforeRebateUsd = netBeforeRebateUsd;
      prev.cumGrossUsd = grossUsd;
      prev.cumRebateUsd = rebateUsd;
      prev.drawdownNetUsd = Math.min(prev.drawdownNetUsd, ddNet);
      prev.drawdownBeforeRebateUsd = Math.min(prev.drawdownBeforeRebateUsd, ddBefore);
      prev.deltaNetUsd += trade.netUsd;
      prev.deltaNetBeforeRebateUsd += tNetBefore;
      delete prev.pairKey;
      delete prev.side;
      delete prev.reason;
      delete prev.netBps;
      delete prev.estimated;
    } else {
      points.push({
        t: trade.closedAt,
        cumTrades: i + 1,
        count: 1,
        cumNetUsd: netUsd,
        cumNetBeforeRebateUsd: netBeforeRebateUsd,
        cumGrossUsd: grossUsd,
        cumRebateUsd: rebateUsd,
        drawdownNetUsd: ddNet,
        drawdownBeforeRebateUsd: ddBefore,
        deltaNetUsd: trade.netUsd,
        deltaNetBeforeRebateUsd: tNetBefore,
        pairKey: trade.pairKey,
        side: trade.side,
        reason: rKey,
        netBps: trade.netBps,
        estimated: trade.estimated,
      });
    }
  }

  holds.sort((a, b) => a - b);
  netList.sort((a, b) => b - a);
  const top5Sum = netList.slice(0, 5).reduce((sum, v) => sum + v, 0);
  const earliestTradeAt = view.trades.reduce<number | null>((min, t) => {
    if (symbol && t.pairKey !== symbol) return min;
    return min === null ? t.closedAt : Math.min(min, t.closedAt);
  }, null);

  const byReason: Record<string, ScalpProfitReasonStat> = Object.create(null);
  for (const [k, v] of byReasonMap) byReason[k] = v;

  const summary: ScalpProfitSummary = {
    trades: n,
    wins,
    losses,
    flat,
    winRate: n > 0 ? wins / n : null,
    grossUsd,
    feesUsd,
    grossFeesUsd,
    rebateUsd,
    netBeforeRebateUsd,
    netUsd,
    avgNetUsd: n > 0 ? netUsd / n : null,
    avgNetBps: n > 0 ? sumNetBps / n : null,
    avgNetBeforeRebateBps: n > 0 ? sumNetBeforeBps / n : null,
    grossProfitUsd,
    grossLossUsd,
    profitFactor: grossLossUsd > 0 ? grossProfitUsd / grossLossUsd : null,
    maxDrawdownUsd,
    maxDrawdownBeforeRebateUsd,
    bestTradeUsd,
    worstTradeUsd,
    bestTradeBps,
    worstTradeBps,
    withoutTop5Usd: n > 0 ? netUsd - top5Sum : 0,
    medianHoldMs: n > 0 ? holds[n >> 1]! : null,
    notionalUsd,
    truncated: false,
    byReason,
  };

  return {
    now: view.now,
    hours,
    from: hours === 0 ? (earliestTradeAt ?? view.now) : queryFrom,
    to: view.now,
    retentionDays: 0,
    symbol,
    tradesSince: null,
    earliestTradeAt,
    tradesTotal: n,
    pointsShown: points.length,
    downsampled: false,
    availablePairs,
    summary,
    points,
  };
}

/** 盈利曲线数据覆盖诚实提示：窗口起点早于持久化启用时刻或「全部」少于全生命周期笔数时明确标注。 */
export function scalpProfitCoverageNote(
  view: Pick<ScalpProfitView, 'hours' | 'from' | 'tradesSince' | 'earliestTradeAt' | 'tradesTotal' | 'symbol'>,
  lifetimeTrades: number,
  formatTime: (ms: number) => string,
): string | null {
  if (view.tradesSince === null) return null;
  if (view.hours === 0) {
    const hasBackfilledEarlier = view.earliestTradeAt !== null && view.earliestTradeAt < view.tradesSince;
    const missingLifetime = view.symbol === null && lifetimeTrades > view.tradesTotal;
    if (hasBackfilledEarlier || missingLifetime) {
      return `全量逐笔记录始于 ${formatTime(view.tradesSince)}（更早仅含升级前保留样本）`;
    }
    return null;
  }
  if (view.tradesSince <= view.from + COVERAGE_SLACK_MS) return null;
  if (view.earliestTradeAt !== null && view.earliestTradeAt < view.tradesSince) {
    return `全量逐笔记录始于 ${formatTime(view.tradesSince)}（更早仅含升级前保留样本）`;
  }
  return `记录始于 ${formatTime(view.tradesSince)}`;
}

/** 格式化盈亏比（总盈利 / 总亏损）：无亏损且有盈利时返回 ∞，无成交返回 —。 */
export function formatScalpProfitFactor(summary: Pick<ScalpProfitSummary, 'trades' | 'profitFactor' | 'grossProfitUsd' | 'grossLossUsd'>): string {
  if (summary.trades <= 0) return '—';
  if (summary.profitFactor !== null && Number.isFinite(summary.profitFactor)) return summary.profitFactor.toFixed(2);
  if (summary.grossProfitUsd > 0 && summary.grossLossUsd === 0) return '∞';
  return '0.00';
}

/** 根据纵轴刻度步长选择美元小数位，避免小额剥头皮盈亏显示成一排 $0。 */
export function scalpProfitTickDigits(step: number): number {
  return step >= 10 ? 0 : step >= 1 ? 1 : 2;
}

/** 合并可供盈利曲线筛选的配对列表（去重并过滤非法旧领先源键，保留历史成交配对优先顺序）。 */
export function mergeScalpProfitPairs(
  availablePairs: readonly string[],
  byPair: readonly { pairKey: string }[],
  candidates: readonly Pick<ScalpCandidateView, 'pairKey' | 'config'>[],
  selectedSymbol: string,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (key: string) => {
    if (!key || seen.has(key) || parseScalpClientPair(key) === null) return;
    seen.add(key);
    out.push(key);
  };
  for (const key of availablePairs) push(key);
  for (const row of byPair) push(row.pairKey);
  for (const cand of candidates) if (cand.config.enabled) push(cand.pairKey);
  if (selectedSymbol) push(selectedSymbol);
  return out;
}
