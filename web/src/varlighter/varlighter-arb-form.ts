// 自适应套利页签（#/varlighter/arb，docs/dexspread.md 第 37 节）不依赖 DOM 的表单转换、脏草稿保护、候选排序与格式化。
import type { ArbConfig, ArbOpenMode } from '../../../src/varlighter/arb-adaptive.ts';
import type { ArbCandidateView } from '../../../src/varlighter/views.ts';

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
  | 'refreshSec';

export interface ArbNumberField {
  key: ArbNumberKey;
  label: string;
  min: number;
  max: number;
  integer?: boolean;
  unit: string;
  hint: string;
}

export const ARB_NUMBER_FIELDS: readonly ArbNumberField[] = [
  { key: 'clipUsd', label: '单笔目标切片', min: 10, max: 50_000, unit: '美元', hint: '随 1k 盘口冲击与单腿率自动向下缩量' },
  { key: 'maxPairNotionalUsd', label: '单配对总上限', min: 10, max: 500_000, unit: '美元', hint: '同配对全部并行切片的名义总额上限' },
  { key: 'maxClipsPerPair', label: '单配对最大切片数', min: 1, max: 5, integer: true, unit: '笔', hint: '同方向阶梯叠仓切片上限，需先等在途切片成交' },
  { key: 'clipCooldownSec', label: '切片/回归冷却', min: 1, max: 120, integer: true, unit: '秒', hint: '同向叠仓间隔与回归平仓后的短冷却' },
  { key: 'clipStepBps', label: '阶梯递进阈值', min: 0, max: 20, unit: '基点', hint: '第 k 笔切片在基线阈值上额外加 k × 步长' },
  { key: 'minIocSlippageBps', label: '最小保护 IOC 滑点', min: 2, max: 100, unit: '基点', hint: '保护 IOC 限价吃单的滑点下限' },
  { key: 'maxIocSlippageBps', label: '最大保护 IOC 滑点', min: 2, max: 150, unit: '基点', hint: '成交率下滑时自适应放宽的上限，仍受全局限额约束' },
  { key: 'minEntryBps', label: '最小入场偏离', min: 2, max: 200, unit: '基点', hint: '仍与实时成本底线取较大值（保本+最低净利）' },
  { key: 'maxEntryBps', label: '最大入场偏离', min: 5, max: 500, unit: '基点', hint: '自适应上调的上限（低于成本底线时按底线拦截）' },
  { key: 'minExitBps', label: '最小出场偏离', min: -20, max: 10, unit: '基点', hint: '负值为跨过基线继续吃到反向价差的过冲平仓' },
  { key: 'maxExitBps', label: '最大出场偏离', min: -20, max: 20, unit: '基点', hint: '保守回归时的平仓偏离上限' },
  { key: 'fundingWeight', label: '资金费倾斜权重', min: 0, max: 1.5, unit: '倍', hint: '按半衰期换算预计持有期间资金费对多空方向的非对称倾斜' },
  { key: 'maxFundingTiltBps', label: '资金费倾斜上限', min: 0, max: 8, unit: '基点', hint: '顺/逆资金费方向入场阈值的最大偏移' },
  { key: 'refreshSec', label: '自适应重算周期', min: 60, max: 1_800, integer: true, unit: '秒', hint: '结合 EMA 平滑滞后防抖动（默认 300 秒）' },
];

export const ARB_OPEN_MODE_OPTIONS: readonly { value: ArbOpenMode; label: string }[] = [
  { value: 'parallel_ioc', label: '双腿并发保护 IOC（0 挂单，推荐）' },
  { value: 'sequential', label: '顺序先发腿后对冲（旧模式）' },
];

export type ArbConfigForm = {
  enabled: boolean;
  pairs: string[];
  openMode: ArbOpenMode;
  requireGrowthMode: boolean;
} & Record<ArbNumberKey, string>;

export type ArbCandidateFilter = 'all' | 'selected' | 'xyz';

export function arbConfigForm(config: ArbConfig): ArbConfigForm {
  const form = {
    enabled: config.enabled,
    pairs: [...config.pairs].sort(),
    openMode: config.openMode,
    requireGrowthMode: config.requireGrowthMode,
  } as ArbConfigForm;
  for (const field of ARB_NUMBER_FIELDS) form[field.key] = String(config[field.key]);
  return form;
}

const numberText = (raw: string): string => raw.trim().replace(/\u2212/g, '-');

const normValue = (raw: string): number | string => {
  const trimmed = numberText(raw);
  const num = Number(trimmed);
  return trimmed && Number.isFinite(num) ? num : trimmed;
};

const arbFormKey = (form: ArbConfigForm): string => JSON.stringify([
  form.enabled,
  [...new Set(form.pairs)].sort(),
  form.openMode,
  form.requireGrowthMode,
  ARB_NUMBER_FIELDS.map(field => normValue(form[field.key])),
]);

export const sameArbForm = (a: ArbConfigForm, b: ArbConfigForm): boolean => arbFormKey(a) === arbFormKey(b);

export const followServerArbForm = (current: ArbConfigForm, base: ArbConfigForm, next: ArbConfigForm): boolean =>
  sameArbForm(current, base) || sameArbForm(current, next);

function fieldError(field: ArbNumberField, raw: string): string | null {
  const trimmed = numberText(raw);
  const value = Number(trimmed);
  if (!trimmed || !Number.isFinite(value)) return `${field.label}须填数字`;
  if (field.integer && !Number.isInteger(value)) return `${field.label}须为整数`;
  if (value < field.min || value > field.max) return `${field.label}须在 ${field.min} 到 ${field.max} 之间${field.integer ? '（整数）' : ''}`;
  return null;
}

export function arbFieldErrors(form: ArbConfigForm): Partial<Record<ArbNumberKey, string>> {
  const out: Partial<Record<ArbNumberKey, string>> = {};
  for (const field of ARB_NUMBER_FIELDS) {
    const err = fieldError(field, form[field.key]);
    if (err) out[field.key] = err;
  }
  return out;
}

export const ARB_MAX_PAIRS = 50;

export function parseArbConfigForm(form: ArbConfigForm): { ok: true; value: ArbConfig } | { ok: false; error: string } {
  const next = {
    enabled: form.enabled,
    pairs: [...new Set(form.pairs)].sort(),
    openMode: form.openMode,
    requireGrowthMode: form.requireGrowthMode,
  } as ArbConfig;
  if (next.pairs.length > ARB_MAX_PAIRS) return { ok: false, error: `自适应套利配对最多 ${ARB_MAX_PAIRS} 个` };
  for (const field of ARB_NUMBER_FIELDS) {
    const err = fieldError(field, form[field.key]);
    if (err) return { ok: false, error: err };
    next[field.key] = Number(numberText(form[field.key]));
  }
  if (next.minIocSlippageBps > next.maxIocSlippageBps) return { ok: false, error: '最小保护滑点不能大于最大保护滑点' };
  if (next.minEntryBps >= next.maxEntryBps) return { ok: false, error: '最小入场偏离须小于最大入场偏离' };
  if (next.minExitBps > next.maxExitBps) return { ok: false, error: '最小出场偏离不能大于最大出场偏离' };
  return { ok: true, value: next };
}

export const toggleArbPair = (pairs: readonly string[], key: string, on: boolean): string[] =>
  on ? [...new Set([...pairs, key])].sort() : pairs.filter(item => item !== key);

export function sortArbCandidates(
  rows: readonly ArbCandidateView[],
  query: string,
  filter: ArbCandidateFilter,
): ArbCandidateView[] {
  const needle = query.trim().toLowerCase();
  const filtered = rows.filter(row => {
    if (filter === 'selected' && !row.arbSelected) return false;
    if (filter === 'xyz' && row.a.venue !== 'xyz' && row.b.venue !== 'xyz') return false;
    if (!needle) return true;
    return [row.key, row.symbol, row.name, row.a.name, row.b.name].some(item => item.toLowerCase().includes(needle));
  });
  const rank = (row: ArbCandidateView) => {
    if (row.arbSelected) return 0;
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
