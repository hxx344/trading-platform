// DEX 价差各页签共享的纯表单工具：数值规范化与范围校验、分位数、L089 脏草稿合并（不依赖 DOM / React）。

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** 去除首尾空白并把 Unicode 减号（−）规范为 ASCII '-'。 */
export const normalizeNumberText = (raw: string): string => raw.trim().replace(/\u2212/g, '-');

/** 解析表单中的有限数字（支持 Unicode 减号）；非法或空串返回 null。 */
export function parseFiniteNumber(raw: string): number | null {
  const trimmed = normalizeNumberText(raw);
  const value = Number(trimmed);
  return trimmed && Number.isFinite(value) ? value : null;
}

/** 表单值归一化用于脏检测：「100」与「100.0」视为相同，非法输入保留规范化文本。 */
export function normalizeFormValue(raw: string): number | string {
  const trimmed = normalizeNumberText(raw);
  const value = Number(trimmed);
  return trimmed && Number.isFinite(value) ? value : trimmed;
}

export interface NumericFieldSpec<K extends string = string> {
  key: K;
  label: string;
  min: number;
  max: number;
  integer?: boolean;
  optional?: boolean;
}

export interface ParseNumberOptions {
  normalizeMinus?: boolean;
  checkOrder?: 'int-first' | 'range-first';
  rangeIntegerSuffix?: boolean;
  prefix?: string;
}

export function parseNumericField(
  spec: Omit<NumericFieldSpec, 'key'>,
  raw: string,
  options: ParseNumberOptions = {},
): Parsed<number | null> {
  const trimmed = options.normalizeMinus ? normalizeNumberText(raw) : raw.trim();
  if (spec.optional && trimmed === '') return { ok: true, value: null };
  const label = `${options.prefix ?? ''}${spec.label}`;
  const value = trimmed === '' ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(value)) return { ok: false, error: `${label}须填数字` };
  const rangeErr = () => `${label}须在 ${spec.min} 到 ${spec.max} 之间${options.rangeIntegerSuffix && spec.integer ? '（整数）' : ''}`;
  const intErr = () => `${label}须为整数`;
  if (options.checkOrder === 'range-first') {
    if (value < spec.min || value > spec.max) return { ok: false, error: rangeErr() };
    if (spec.integer && !Number.isInteger(value)) return { ok: false, error: intErr() };
  } else {
    if (spec.integer && !Number.isInteger(value)) return { ok: false, error: intErr() };
    if (value < spec.min || value > spec.max) return { ok: false, error: rangeErr() };
  }
  return { ok: true, value };
}

export const parseRequiredNumber = (
  spec: Omit<NumericFieldSpec, 'key' | 'optional'>,
  raw: string,
  options?: ParseNumberOptions,
): Parsed<number> => parseNumericField(spec, raw, options) as Parsed<number>;

export function parseRangeTuple(
  raw: string,
  [min, max, integer, label]: readonly [number, number, boolean, string],
  prefix = '',
): Parsed<number> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${prefix}${label}不能为空` };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    return { ok: false, error: `${prefix}${label}须在 ${min} 到 ${max} 之间${integer ? '（整数）' : ''}` };
  }
  return { ok: true, value };
}

/** 分位数：linear 为线性插值（默认），nearest 为最近邻取整；空数组返回 null。 */
export function quantile(values: readonly number[], q: number, mode: 'linear' | 'nearest' = 'linear'): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((x, y) => x - y);
  const at = (sorted.length - 1) * q;
  if (mode === 'nearest') return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(at)))]!;
  const low = Math.floor(at), high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}

export interface DraftState<T> {
  serverText: string;
  base: T;
  form: T;
  diverged: boolean;
}

/** L089：表单未改动或已与服务端新值一致时跟随服务端，否则保留未保存编辑。 */
export const shouldFollowServerForm = <T,>(
  current: T,
  base: T,
  next: T,
  same: (a: T, b: T) => boolean,
): boolean => same(current, base) || same(current, next);

/** L089：将服务端最新快照合并到草稿状态，保护未保存编辑不被轮询刷新覆盖。 */
export function mergeServerDraft<T>(
  prev: DraftState<T> | null,
  serverText: string,
  nextBase: T,
  same: (a: T, b: T) => boolean,
  options?: {
    onSameServer?: (prev: DraftState<T>, nextBase: T) => DraftState<T>;
    patchDirtyForm?: (prevForm: T, nextBase: T) => T;
    convergeOnEqual?: boolean;
  },
): DraftState<T> {
  if (!prev) return { serverText, base: nextBase, form: nextBase, diverged: false };
  if (prev.serverText === serverText) return options?.onSameServer ? options.onSameServer(prev, nextBase) : prev;
  const follow = (options?.convergeOnEqual ?? true)
    ? shouldFollowServerForm(prev.form, prev.base, nextBase, same)
    : same(prev.form, prev.base);
  const nextForm = follow ? nextBase : (options?.patchDirtyForm ? options.patchDirtyForm(prev.form, nextBase) : prev.form);
  return { serverText, base: nextBase, form: nextForm, diverged: !follow };
}
