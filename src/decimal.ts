// Exact decimals for quantities, prices and money. Values travel as canonical
// decimal strings and are computed as scaled bigints; binary floating point is
// never used, so a fill, a step or a fee cannot drift by rounding.
const SCALE_DIGITS = 18;
const SCALE = 10n ** BigInt(SCALE_DIGITS);
const HALF_SCALE = 1_000_000_000n;
const MAX_INTEGER_DIGITS = 60;
const MAX_INPUT_LEN = MAX_INTEGER_DIGITS + SCALE_DIGITS + 2;
const MAX_SCALED_MAGNITUDE = 10n ** BigInt(MAX_INTEGER_DIGITS + SCALE_DIGITS);
const POW10_NUM = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000, 100_000_000, 1_000_000_000] as const;

const CACHE_MAX = 4_096;
const CACHE_EVICT_BATCH = 1_024;
const CACHEABLE_MAX_LEN = 48;

interface CachedDecimal {
  readonly u: bigint;
  s: string | null;
}

const decimalCache = new Map<string, CachedDecimal>();
const fromUnitsCache = new Map<bigint, string>();
const floorStepByStep = new Map<string, Map<string, string>>();

function evictOldest<K, V>(map: Map<K, V>): void {
  let count = 0;
  for (const key of map.keys()) {
    map.delete(key);
    if (++count >= CACHE_EVICT_BATCH) break;
  }
}

function formatUnitsRaw(value: bigint): string {
  if (value === 0n) return '0';
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  if (magnitude >= MAX_SCALED_MAGNITUDE) throw new DecimalError('十进制数值超出支持范围');
  let integer: string;
  let rem: bigint;
  if (magnitude < SCALE) {
    integer = '0';
    rem = magnitude;
  } else {
    integer = String(magnitude / SCALE);
    rem = magnitude % SCALE;
  }
  if (rem === 0n) return (negative ? '-' : '') + integer;
  let digits = SCALE_DIGITS;
  while (rem % 1000n === 0n) {
    rem /= 1000n;
    digits -= 3;
  }
  while (rem % 10n === 0n) {
    rem /= 10n;
    digits -= 1;
  }
  return (negative ? '-' : '') + integer + '.' + String(rem).padStart(digits, '0');
}

function parseEntry(value: string): CachedDecimal {
  const len = value.length;
  if (len === 0 || len > MAX_INPUT_LEN) {
    throw new DecimalError(`不是有效的十进制数值：${value.slice(0, 40)}`);
  }
  const negative = value.charCodeAt(0) === 45; // '-'
  const intStart = negative ? 1 : 0;
  if (intStart === len) {
    throw new DecimalError(`不是有效的十进制数值：${value.slice(0, 40)}`);
  }
  let dotIndex = len;
  for (let i = intStart; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code === 46) { // '.'
      dotIndex = i;
      break;
    }
    if (code < 48 || code > 57) {
      throw new DecimalError(`不是有效的十进制数值：${value.slice(0, 40)}`);
    }
  }
  const intDigits = dotIndex - intStart;
  if (intDigits === 0) {
    throw new DecimalError(`不是有效的十进制数值：${value.slice(0, 40)}`);
  }
  let fracHi = 0;
  let fracLo = 0;
  if (dotIndex < len) {
    const fracStart = dotIndex + 1;
    const fracDigits = len - fracStart;
    if (fracDigits < 1 || fracDigits > SCALE_DIGITS) {
      throw new DecimalError(`不是有效的十进制数值：${value.slice(0, 40)}`);
    }
    const hiEnd = fracStart + 9 < len ? fracStart + 9 : len;
    for (let i = fracStart; i < hiEnd; i++) {
      const d = value.charCodeAt(i) - 48;
      if (d < 0 || d > 9) throw new DecimalError(`不是有效的十进制数值：${value.slice(0, 40)}`);
      fracHi = fracHi * 10 + d;
    }
    fracHi *= POW10_NUM[9 - (hiEnd - fracStart)]!;
    for (let i = hiEnd; i < len; i++) {
      const d = value.charCodeAt(i) - 48;
      if (d < 0 || d > 9) throw new DecimalError(`不是有效的十进制数值：${value.slice(0, 40)}`);
      fracLo = fracLo * 10 + d;
    }
    fracLo *= POW10_NUM[9 - (len - hiEnd)]!;
  }
  if (intDigits > MAX_INTEGER_DIGITS) {
    throw new DecimalError('十进制数值超出支持范围');
  }
  let intScaled: bigint;
  if (intDigits <= 15) {
    let intNum = 0;
    for (let i = intStart; i < dotIndex; i++) {
      intNum = intNum * 10 + (value.charCodeAt(i) - 48);
    }
    intScaled = intNum === 0 ? 0n : BigInt(intNum) * SCALE;
  } else {
    intScaled = BigInt(value.slice(intStart, dotIndex)) * SCALE;
  }
  const fracScaled = fracHi === 0 && fracLo === 0
    ? 0n
    : BigInt(fracHi) * HALF_SCALE + BigInt(fracLo);
  const magnitude = intScaled + fracScaled;
  const u = negative && magnitude !== 0n ? -magnitude : magnitude;
  const isCanonical =
    !(negative && magnitude === 0n)
    && !(intDigits > 1 && value.charCodeAt(intStart) === 48)
    && !(dotIndex < len && value.charCodeAt(len - 1) === 48);
  const entry: CachedDecimal = { u, s: isCanonical ? value : null };
  if (len <= CACHEABLE_MAX_LEN) {
    if (decimalCache.size >= CACHE_MAX) evictOldest(decimalCache);
    decimalCache.set(value, entry);
    if (isCanonical) {
      if (fromUnitsCache.size >= CACHE_MAX) evictOldest(fromUnitsCache);
      fromUnitsCache.set(u, value);
    }
  }
  return entry;
}

export class DecimalError extends TypeError {}

export function units(value: string): bigint {
  if (typeof value !== 'string') throw new DecimalError(`不是有效的十进制数值：${String(value).slice(0, 40)}`);
  const hit = decimalCache.get(value);
  return hit !== undefined ? hit.u : parseEntry(value).u;
}

export function fromUnits(value: bigint): string {
  const hit = fromUnitsCache.get(value);
  if (hit !== undefined) return hit;
  const formatted = formatUnitsRaw(value);
  if (formatted.length <= CACHEABLE_MAX_LEN) {
    if (fromUnitsCache.size >= CACHE_MAX) evictOldest(fromUnitsCache);
    fromUnitsCache.set(value, formatted);
  }
  return formatted;
}

export type Sign = 'any' | 'positive' | 'nonnegative';

/** Canonical form; also the runtime check for every decimal field at a boundary. */
export function decimal(value: unknown, sign: Sign = 'any'): string {
  if (typeof value !== 'string') throw new DecimalError('十进制数值必须以字符串传递');
  const entry = decimalCache.get(value) ?? parseEntry(value);
  if (sign === 'positive' && entry.u <= 0n) throw new DecimalError('数值必须为正');
  if (sign === 'nonnegative' && entry.u < 0n) throw new DecimalError('数值不能为负');
  if (entry.s !== null) return entry.s;
  const canonical = fromUnits(entry.u);
  entry.s = canonical;
  return canonical;
}

export const add = (...values: string[]): string => {
  let sum = 0n;
  for (let i = 0; i < values.length; i++) sum += units(values[i]!);
  return fromUnits(sum);
};
export const sub = (left: string, right: string): string => fromUnits(units(left) - units(right));
export const cmp = (left: string, right: string): -1 | 0 | 1 => { const a = units(left), b = units(right); return a < b ? -1 : a > b ? 1 : 0; };
export const isZero = (value: string): boolean => units(value) === 0n;
export const min = (left: string, right: string): string => {
  const a = decimal(left), b = decimal(right);
  return units(a) <= units(b) ? a : b;
};
/** Product truncated toward zero at 18 fractional digits. */
export const mul = (left: string, right: string): string => fromUnits(units(left) * units(right) / SCALE);
export function isMultiple(value: string, step: string): boolean {
  if (typeof value !== 'string' || typeof step !== 'string') {
    const unit = units(step), scaled = units(value);
    return unit > 0n && scaled % unit === 0n;
  }
  const stepEntry = decimalCache.get(step) ?? parseEntry(step);
  const valEntry = decimalCache.get(value) ?? parseEntry(value);
  return stepEntry.u > 0n && valEntry.u % stepEntry.u === 0n;
}
/** value × (10000 + bps) / 10000 rounded to a step toward the inside of the band: down when widening upward, up when widening downward. */
export function bandEdge(value: string, bps: number, direction: 'up' | 'down', step: string): string {
  if (!Number.isSafeInteger(bps) || bps < 0 || bps >= 10_000) throw new DecimalError('价格保护基点无效');
  const unit = units(step), base = units(value);
  if (unit <= 0n || base <= 0n) throw new DecimalError('价格保护只接受正价格和正步长');
  const scaled = base * BigInt(direction === 'up' ? 10_000 + bps : 10_000 - bps), tick = unit * 10_000n;
  const steps = direction === 'up' ? scaled / tick : (scaled + tick - 1n) / tick;
  return fromUnits(steps * unit);
}
/** Largest multiple of step not above a nonnegative value. */
export function floorToStep(value: string, step: string): string {
  if (typeof value === 'string' && typeof step === 'string' && value.length <= 32 && step.length <= 24) {
    let byValue = floorStepByStep.get(step);
    const hit = byValue?.get(value);
    if (hit !== undefined) return hit;
    const stepEntry = decimalCache.get(step) ?? parseEntry(step);
    const valEntry = decimalCache.get(value) ?? parseEntry(value);
    if (stepEntry.u <= 0n || valEntry.u < 0n) throw new DecimalError('步长取整只接受正步长和非负数值');
    const rem = valEntry.u % stepEntry.u;
    const out = rem === 0n
      ? (valEntry.s ?? (valEntry.s = fromUnits(valEntry.u)))
      : fromUnits(valEntry.u - rem);
    if (!byValue) {
      if (floorStepByStep.size >= 64) floorStepByStep.delete(floorStepByStep.keys().next().value!);
      byValue = new Map();
      floorStepByStep.set(step, byValue);
    } else if (byValue.size >= CACHE_MAX) {
      evictOldest(byValue);
    }
    byValue.set(value, out);
    return out;
  }
  const unit = units(step), scaled = units(value);
  if (unit <= 0n || scaled < 0n) throw new DecimalError('步长取整只接受正步长和非负数值');
  return fromUnits(scaled - scaled % unit);
}
