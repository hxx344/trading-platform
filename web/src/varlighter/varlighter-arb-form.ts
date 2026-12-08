// 自适应套利页签（#/varlighter/arb，docs/dexspread.md 第 37 节）不依赖 DOM 的表单转换、脏草稿保护、候选排序与格式化。
import { DEFAULT_ARB_CONFIG, type ArbConfig, type ArbInventoryMode, type ArbOpenMode, type ArbProfile } from '../../../src/varlighter/arb-adaptive.ts';
import type { ArbCandidateView } from '../../../src/varlighter/views.ts';
import {
  normalizeFormValue,
  parseFiniteNumber,
  parseRequiredNumber,
  shouldFollowServerForm,
  type NumericFieldSpec,
  type Parsed,
} from './form-shared.ts';

export type ArbNumberKey =
  | 'clipUsd'
  | 'maxPairNotionalUsd'
  | 'maxClipsPerPair'
  | 'clipCooldownSec'
  | 'clipStepBps'
  | 'minIocSlippageBps'
  | 'maxIocSlippageBps'
  | 'minEntryBps'
  | 'maxEntryBps'
  | 'minExitBps'
  | 'maxExitBps'
  | 'fundingWeight'
  | 'maxFundingTiltBps'
  | 'refreshSec'
  | 'guardianTriggerPct'
  | 'guardianRecoverPct'
  | 'guardianIntervalSec';

export interface ArbNumberField extends Omit<NumericFieldSpec<ArbNumberKey>, 'optional'> {
  unit: string;
  hint: string;
}

export const ARB_NUMBER_FIELDS: readonly ArbNumberField[] = [
  { key: 'clipUsd', label: '单笔目标切片', min: 10, max: 50_000, unit: '美元', hint: '单笔目标上限，开仓时按两腿 3 bps 实时盘口深度（80% 折算）与 1k 冲击自动向下缩量' },
  { key: 'maxPairNotionalUsd', label: '单配对总上限', min: 10, max: 500_000, unit: '美元', hint: '同配对全部并行切片的名义总额上限' },
  { key: 'maxClipsPerPair', label: '单配对最大切片数', min: 1, max: 30, integer: true, unit: '笔', hint: '同方向阶梯叠仓或连续滚动最大切片数，1–30 笔' },
  { key: 'clipCooldownSec', label: '切片/回归冷却', min: 1, max: 120, integer: true, unit: '秒', hint: '同向叠仓间隔、滚动反向逐片减仓及回归分拍平仓节拍' },
  { key: 'clipStepBps', label: '阶梯递进阈值', min: 0, max: 20, unit: '基点', hint: '第 k 笔切片在基线阈值上额外加 k × 步长' },
  { key: 'minIocSlippageBps', label: '最小保护 IOC 滑点', min: 2, max: 100, unit: '基点', hint: '保护 IOC 限价吃单的滑点下限' },
  { key: 'maxIocSlippageBps', label: '最大保护 IOC 滑点', min: 2, max: 150, unit: '基点', hint: '并发 IOC 抗在途同向漂移的保护上限（默认 50 bps），仍受实盘限额滑点保护约束' },
  { key: 'minEntryBps', label: '最小入场偏离', min: 2, max: 200, unit: '基点', hint: '仍与实时成本底线取较大值（保本+最低净利）' },
  { key: 'maxEntryBps', label: '最大入场偏离', min: 5, max: 500, unit: '基点', hint: '自适应上调的上限（低于成本底线时按底线拦截）' },
  { key: 'minExitBps', label: '最小出场偏离', min: -20, max: 10, unit: '基点', hint: '负值为跨过基线继续吃到反向价差的过冲平仓' },
  { key: 'maxExitBps', label: '最大出场偏离', min: -20, max: 20, unit: '基点', hint: '保守回归时的平仓偏离上限' },
  { key: 'fundingWeight', label: '资金费倾斜权重', min: 0, max: 1.5, unit: '倍', hint: '按半衰期换算预计持有期间资金费对多空方向的非对称倾斜' },
  { key: 'maxFundingTiltBps', label: '资金费倾斜上限', min: 0, max: 8, unit: '基点', hint: '顺/逆资金费方向入场阈值的最大偏移' },
  { key: 'refreshSec', label: '自适应重算周期', min: 60, max: 1_800, integer: true, unit: '秒', hint: '结合 EMA 平滑滞后防抖动（默认 300 秒）' },
  { key: 'guardianTriggerPct', label: '保证金触发减仓阈值', min: 40, max: 95, unit: '%', hint: '任一实盘场所保证金使用率 ≥ 此阈值时拦新开仓并逐片平仓（默认 75%）' },
  { key: 'guardianRecoverPct', label: '保证金恢复阈值', min: 20, max: 90, unit: '%', hint: '回落 ≤ 此阈值时解除拦截，须严格小于触发阈值（默认 65%）' },
  { key: 'guardianIntervalSec', label: '保证金巡检间隔', min: 10, max: 300, integer: true, unit: '秒', hint: 'Guardian 强制刷新账户快照并巡检的间隔（默认 30 秒）' },
];

export const ARB_OPEN_MODE_OPTIONS: readonly { value: ArbOpenMode; label: string }[] = [
  { value: 'parallel_ioc', label: '双腿并发保护 IOC（0 挂单，推荐）' },
  { value: 'sequential', label: '顺序先发腿后对冲（旧模式）' },
];

export const ARB_PROFILE_OPTIONS: readonly { value: ArbProfile; label: string }[] = [
  { value: 'standard', label: '标准档位（P90/95 混权，最长 12h）' },
  { value: 'thin_edge', label: '薄边际档位（thin_edge，P90/σ 温和目标，最长 48h）' },
];

export const ARB_INVENTORY_MODE_OPTIONS: readonly { value: ArbInventoryMode; label: string }[] = [
  { value: 'discrete', label: '离散切片（同向叠仓，全清再反手）' },
  { value: 'rolling', label: '连续净库存滚动（rolling，反向逐片减仓跨零翻边）' },
];

export const ARB_CORE_KEYS: readonly ArbNumberKey[] = ['clipUsd', 'maxPairNotionalUsd', 'maxClipsPerPair', 'clipCooldownSec', 'clipStepBps', 'minIocSlippageBps', 'maxIocSlippageBps'];
export const ARB_IOC_ONLY_KEYS: readonly ArbNumberKey[] = ['minIocSlippageBps', 'maxIocSlippageBps'];
export const ARB_ADVANCED_KEYS: readonly ArbNumberKey[] = ['minEntryBps', 'maxEntryBps', 'minExitBps', 'maxExitBps', 'fundingWeight', 'maxFundingTiltBps', 'refreshSec'];
export const ARB_GUARDIAN_KEYS: readonly ArbNumberKey[] = ['guardianTriggerPct', 'guardianRecoverPct', 'guardianIntervalSec'];

export function arbVisibleFields(
  openMode: ArbOpenMode,
  errors?: Partial<Record<ArbNumberKey, string>>,
): { core: ArbNumberField[]; advanced: ArbNumberField[]; guardian: ArbNumberField[] } {
  const hideIoc = openMode === 'sequential' && !hasArbErrorsIn(errors ?? {}, ARB_IOC_ONLY_KEYS);
  return {
    core: ARB_NUMBER_FIELDS.filter(field => ARB_CORE_KEYS.includes(field.key) && (!hideIoc || !ARB_IOC_ONLY_KEYS.includes(field.key))),
    advanced: ARB_NUMBER_FIELDS.filter(field => ARB_ADVANCED_KEYS.includes(field.key)),
    guardian: ARB_NUMBER_FIELDS.filter(field => ARB_GUARDIAN_KEYS.includes(field.key)),
  };
}

export function arbLimitConflicts(
  form: Pick<ArbConfigForm, 'openMode' | 'clipUsd' | 'maxClipsPerPair' | 'maxIocSlippageBps'>,
  limits: { perTradeUsd: number; maxOpen?: number; slippageBps: number },
): Partial<Record<ArbNumberKey, string>> {
  const out: Partial<Record<ArbNumberKey, string>> = {};
  const clipUsd = parseFiniteNumber(form.clipUsd);
  if (clipUsd !== null && clipUsd > limits.perTradeUsd) {
    out.clipUsd = `受实盘单笔硬上限 ${limits.perTradeUsd} 美元截断，实际按 ${limits.perTradeUsd} 美元开仓`;
  }
  const maxClips = parseFiniteNumber(form.maxClipsPerPair);
  if (limits.maxOpen !== undefined && maxClips !== null && maxClips > limits.maxOpen) {
    out.maxClipsPerPair = `受实盘同时持仓上限 ${limits.maxOpen} 笔截断，实际最多同时持 ${limits.maxOpen} 笔`;
  }
  const maxSlip = parseFiniteNumber(form.maxIocSlippageBps);
  if (form.openMode === 'parallel_ioc' && maxSlip !== null && maxSlip > limits.slippageBps) {
    out.maxIocSlippageBps = `受实盘限价保护 ${limits.slippageBps} bps 截断，实际最高 ${limits.slippageBps} bps`;
  }
  return out;
}

export const hasArbErrorsIn = (errors: Partial<Record<ArbNumberKey, string>>, keys: readonly ArbNumberKey[]): boolean =>
  keys.some(key => Boolean(errors[key]));

export type ArbConfigForm = {
  openMode: ArbOpenMode;
  profile: ArbProfile;
  inventoryMode: ArbInventoryMode;
  requireGrowthMode: boolean;
  guardianEnabled: boolean;
} & Record<ArbNumberKey, string>;

export type ArbTuningPayload = Omit<ArbConfig, 'enabled' | 'pairs'>;

export type ArbCandidateFilter = 'all' | 'selected' | 'xyz';

export function arbConfigForm(config: ArbConfig): ArbConfigForm {
  const form = {
    openMode: config.openMode,
    profile: config.profile ?? 'standard',
    inventoryMode: config.inventoryMode ?? 'discrete',
    requireGrowthMode: config.requireGrowthMode,
    guardianEnabled: config.guardianEnabled === true,
  } as ArbConfigForm;
  for (const field of ARB_NUMBER_FIELDS) {
    const val = config[field.key] ?? DEFAULT_ARB_CONFIG[field.key];
    form[field.key] = String(val);
  }
  return form;
}

const arbFormKey = (form: ArbConfigForm): string => JSON.stringify([
  form.openMode,
  form.profile,
  form.inventoryMode,
  form.requireGrowthMode,
  form.guardianEnabled,
  ARB_NUMBER_FIELDS.map(field => normalizeFormValue(form[field.key])),
]);

export const sameArbForm = (a: ArbConfigForm, b: ArbConfigForm): boolean => arbFormKey(a) === arbFormKey(b);

export const followServerArbForm = (current: ArbConfigForm, base: ArbConfigForm, next: ArbConfigForm): boolean =>
  shouldFollowServerForm(current, base, next, sameArbForm);

const parseArbField = (field: ArbNumberField, raw: string): Parsed<number> =>
  parseRequiredNumber(field, raw, { normalizeMinus: true, rangeIntegerSuffix: true });

const ARB_RANGE_PAIRS: readonly { minKey: ArbNumberKey; maxKey: ArbNumberKey; strictLt?: boolean; error: string }[] = [
  { minKey: 'minIocSlippageBps', maxKey: 'maxIocSlippageBps', error: '最小保护滑点不能大于最大保护滑点' },
  { minKey: 'minEntryBps', maxKey: 'maxEntryBps', strictLt: true, error: '最小入场偏离须小于最大入场偏离' },
  { minKey: 'minExitBps', maxKey: 'maxExitBps', error: '最小出场偏离不能大于最大出场偏离' },
  { minKey: 'guardianRecoverPct', maxKey: 'guardianTriggerPct', strictLt: true, error: '保证金恢复阈值须小于触发阈值' },
];

export function arbFieldErrors(form: ArbConfigForm): Partial<Record<ArbNumberKey, string>> {
  const out: Partial<Record<ArbNumberKey, string>> = {};
  const nums: Partial<Record<ArbNumberKey, number>> = {};
  for (const field of ARB_NUMBER_FIELDS) {
    const parsed = parseArbField(field, form[field.key]);
    if (!parsed.ok) out[field.key] = parsed.error;
    else nums[field.key] = parsed.value;
  }
  for (const rule of ARB_RANGE_PAIRS) {
    if (out[rule.minKey] || out[rule.maxKey]) continue;
    const minVal = nums[rule.minKey]!;
    const maxVal = nums[rule.maxKey]!;
    if (rule.strictLt ? minVal >= maxVal : minVal > maxVal) {
      out[rule.minKey] = rule.error;
      out[rule.maxKey] = rule.error;
    }
  }
  return out;
}

export function parseArbConfigForm(form: ArbConfigForm): Parsed<ArbTuningPayload> {
  const next = {
    openMode: form.openMode,
    profile: form.profile,
    inventoryMode: form.inventoryMode,
    requireGrowthMode: form.requireGrowthMode,
    guardianEnabled: form.guardianEnabled,
  } as ArbTuningPayload;
  for (const field of ARB_NUMBER_FIELDS) {
    const parsed = parseArbField(field, form[field.key]);
    if (!parsed.ok) return parsed;
    next[field.key] = parsed.value;
  }
  for (const rule of ARB_RANGE_PAIRS) {
    const minVal = next[rule.minKey]!, maxVal = next[rule.maxKey]!;
    if (rule.strictLt ? minVal >= maxVal : minVal > maxVal) return { ok: false, error: rule.error };
  }
  return { ok: true, value: next };
}

export function sortArbCandidates(
  rows: readonly ArbCandidateView[],
  query: string,
  filter: ArbCandidateFilter,
  arbEnabled = true,
): ArbCandidateView[] {
  const needle = query.trim().toLowerCase();
  const isSelected = (row: ArbCandidateView) => arbEnabled && row.arbSelected;
  const filtered = rows.filter(row => {
    if (filter === 'selected' && !isSelected(row)) return false;
    if (filter === 'xyz' && row.a.venue !== 'xyz' && row.b.venue !== 'xyz') return false;
    if (!needle) return true;
    return [row.key, row.symbol, row.name, row.a.name, row.b.name].some(item => item.toLowerCase().includes(needle));
  });
  const rank = (row: ArbCandidateView) => {
    if (isSelected(row)) return 0;
    if (row.a.venue === 'xyz' || row.b.venue === 'xyz') return 1;
    return 2;
  };
  return [...filtered].sort((x, y) => {
    const r = rank(x) - rank(y);
    if (r !== 0) return r;
    const readyDiff = Number(Boolean(y.adaptive?.ready)) - Number(Boolean(x.adaptive?.ready));
    if (readyDiff !== 0) return readyDiff;
    return x.key < y.key ? -1 : x.key > y.key ? 1 : 0;
  });
}

export const arbFundingCarryBpsPerHour = (aHourly: number | null, bHourly: number | null): number | null =>
  aHourly !== null && bHourly !== null && Number.isFinite(aHourly) && Number.isFinite(bHourly)
    ? (aHourly - bHourly) * 1e4
    : null;

export function growthModeLabel(mode: 'enabled' | 'disabled' | null): { text: string; tone: 'ok' | 'bad' | '' } {
  if (mode === 'disabled') return { text: '10× 费率拦截', tone: 'bad' };
  if (mode === 'enabled') return { text: 'growth', tone: 'ok' };
  return { text: '标准', tone: '' };
}
