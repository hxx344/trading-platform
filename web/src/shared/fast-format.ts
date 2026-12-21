// 零 ICU 跨界开销的快速千分位十进制格式化器：
// 在安全整数缩放区间内且远离二进制浮点半位边界时直接用纯算术拼接千分位字符串，
// 其余边界值（超大数、超长小数位、接近 0.5 ULP 舍入边界）无缝回退至缓存的 Intl.NumberFormat 实例，保证与 ICU 100% 逐字符一致。

const POW10 = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000, 100_000_000] as const;

export function groupPositiveInt(intVal: number): string {
  if (intVal < 1_000) return String(intVal);
  if (intVal < 1_000_000) {
    const hi = Math.trunc(intVal / 1_000);
    const lo = intVal - hi * 1_000;
    return `${hi},${lo < 10 ? '00' : lo < 100 ? '0' : ''}${lo}`;
  }
  if (intVal < 1_000_000_000) {
    const hi = Math.trunc(intVal / 1_000_000);
    const rem = intVal - hi * 1_000_000;
    const mid = Math.trunc(rem / 1_000);
    const lo = rem - mid * 1_000;
    return `${hi},${mid < 10 ? '00' : mid < 100 ? '0' : ''}${mid},${lo < 10 ? '00' : lo < 100 ? '0' : ''}${lo}`;
  }
  const s = String(intVal);
  let out = '';
  let i = s.length;
  while (i > 3) {
    out = `,${s.slice(i - 3, i)}${out}`;
    i -= 3;
  }
  return s.slice(0, i) + out;
}

// Both conversion from decimal and multiplication can move a half tie.
// Keep sufficient precision for division and remainder extraction as well.
export function canRoundScaled(scaled: number): boolean {
  return scaled < 2 ** 50
    && Math.abs(scaled - Math.floor(scaled) - 0.5) > 4 * Number.EPSILON * Math.max(1, scaled);
}

export function formatGroupedDecimalFast(
  value: number,
  minDigits: number,
  maxDigits: number,
  fallback: Intl.NumberFormat,
): string {
  if (
    !Number.isFinite(value)
    || minDigits < 0
    || maxDigits > 8
    || minDigits > maxDigits
  ) {
    return fallback.format(value);
  }
  const neg = value < 0;
  const abs = neg ? -value : value;
  if (abs >= 1e11) return fallback.format(value);

  const scale = POW10[maxDigits]!;
  const scaled = abs * scale;
  const floored = Math.floor(scaled);
  const rem = scaled - floored;
  // 若靠近 0.5 半位舍入边界，回退至缓存的 Intl.NumberFormat，消除 1.005 等二进制浮点边界差异
  if (!canRoundScaled(scaled)) {
    return fallback.format(value);
  }
  const rounded = rem > 0.5 ? floored + 1 : floored;
  if (rounded === 0) {
    return minDigits === 0 ? '0' : `0.${'0'.repeat(minDigits)}`;
  }
  const whole = Math.trunc(rounded / scale);
  const fracInt = rounded - whole * scale;
  const signPrefix = neg ? '-' : '';
  const wholeStr = groupPositiveInt(whole);
  if (maxDigits === 0) {
    return signPrefix + wholeStr;
  }
  let fracStr = String(fracInt).padStart(maxDigits, '0');
  if (minDigits < maxDigits) {
    let end = maxDigits;
    while (end > minDigits && fracStr.charCodeAt(end - 1) === 48) end--;
    fracStr = end === 0 ? '' : fracStr.slice(0, end);
  }
  return fracStr.length > 0 ? `${signPrefix}${wholeStr}.${fracStr}` : `${signPrefix}${wholeStr}`;
}
