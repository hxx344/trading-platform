// 美股 NYSE 交易日、半日市提前收盘与美东冬/夏令时（EST/EDT）换算纯函数。
// 抽离自 src/exdiv-arb/calendar.ts，供 CrossEx 自动调仓与 exdiv-arb 共用。

/** 2026–2027 年 NYSE 休市日（YYYY-MM-DD）。 */
export const NYSE_HOLIDAYS: ReadonlySet<string> = new Set([
  // 2026
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  // 2027
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);

/** 2026–2027 年 NYSE 提前收盘日（YYYY-MM-DD → 美东收盘小时，通常 13:00 ET）。 */
export const NYSE_EARLY_CLOSES: ReadonlyMap<string, number> = new Map([
  ['2026-11-27', 13],
  ['2026-12-24', 13],
  ['2027-11-26', 13],
]);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const nyPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function parseNyYmd(ymd: string): { year: number; month: number; day: number } {
  const m = DATE_RE.exec(ymd);
  if (!m) throw new Error(`日期须为 YYYY-MM-DD 格式：${ymd}`);
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error(`不是有效日期：${ymd}`);
  }
  return { year, month, day };
}

export function formatUtcYmd(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 由除息日 YYYY-MM-DD 反推前一美股交易日（跳过周末与 NYSE 节假日）。 */
export function previousNyseTradingDay(exDate: string): string {
  const { year, month, day } = parseNyYmd(exDate);
  let cursor = Date.UTC(year, month - 1, day) - 86_400_000;
  for (let i = 0; i < 10; i++) {
    const dow = new Date(cursor).getUTCDay();
    const ymd = formatUtcYmd(cursor);
    if (dow !== 0 && dow !== 6 && !NYSE_HOLIDAYS.has(ymd)) return ymd;
    cursor -= 86_400_000;
  }
  return formatUtcYmd(cursor);
}

/**
 * 将美东本地日期时间（America/New_York）精确换算为 UTC 毫秒。
 * 严格使用 Intl.DateTimeFormat 判定 EST (-05:00) / EDT (-04:00)，绝不硬编码偏移量。
 */
export function nyLocalToUtcMs(ymd: string, hour: number, minute = 0): number {
  const { year, month, day } = parseNyYmd(ymd);
  let guess = Date.UTC(year, month - 1, day, hour + 5, minute, 0, 0);
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  for (let i = 0; i < 3; i++) {
    const parts = nyPartsFormatter.formatToParts(new Date(guess));
    const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0');
    const nyAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    const diff = targetAsUtc - nyAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/** 计算除息事件对应的美股夜盘切价时刻（前一自然日 20:00 America/New_York）。 */
export function computeNyCutoffUtcMs(exDate: string): number {
  const { year, month, day } = parseNyYmd(exDate);
  const prevDay = formatUtcYmd(Date.UTC(year, month - 1, day - 1));
  return nyLocalToUtcMs(prevDay, 20, 0);
}

/** 将 UTC 毫秒换算为美东本地日期（YYYY-MM-DD）。 */
export function nyDateYmd(utcMs: number): string {
  const parts = nyPartsFormatter.formatToParts(new Date(utcMs));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** 判断美东日期 YYYY-MM-DD 是否为 NYSE 交易日（剔除周末与节假日）。 */
export function isNyseTradingDay(ymd: string): boolean {
  const { year, month, day } = parseNyYmd(ymd);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow !== 0 && dow !== 6 && !NYSE_HOLIDAYS.has(ymd);
}

export interface NyseMarketCloseInfo {
  nyDate: string;
  isTradingDay: boolean;
  isEarlyClose: boolean;
  closeUtcMs: number | null;
  nextCloseUtcMs: number;
}

/** 计算给定 UTC 毫秒对应的美股当日收盘与下一次收盘时刻（精确处理 EST/EDT 与 13:00 ET 提前收盘日）。 */
export function nyseMarketCloseInfo(utcMs: number): NyseMarketCloseInfo {
  const nyDate = nyDateYmd(utcMs);
  const isTradingDay = isNyseTradingDay(nyDate);
  const earlyHour = NYSE_EARLY_CLOSES.get(nyDate);
  const isEarlyClose = isTradingDay && earlyHour !== undefined;
  const closeUtcMs = isTradingDay ? nyLocalToUtcMs(nyDate, earlyHour ?? 16, 0) : null;
  if (isTradingDay && closeUtcMs !== null && utcMs < closeUtcMs) {
    return { nyDate, isTradingDay, isEarlyClose, closeUtcMs, nextCloseUtcMs: closeUtcMs };
  }
  const { year, month, day } = parseNyYmd(nyDate);
  let cursor = Date.UTC(year, month - 1, day) + 86_400_000;
  for (let i = 0; i < 14; i++) {
    const candidate = formatUtcYmd(cursor);
    if (isNyseTradingDay(candidate)) {
      const hour = NYSE_EARLY_CLOSES.get(candidate) ?? 16;
      return { nyDate, isTradingDay, isEarlyClose, closeUtcMs, nextCloseUtcMs: nyLocalToUtcMs(candidate, hour, 0) };
    }
    cursor += 86_400_000;
  }
  const fallback = formatUtcYmd(cursor);
  return { nyDate, isTradingDay, isEarlyClose, closeUtcMs, nextCloseUtcMs: nyLocalToUtcMs(fallback, 16, 0) };
}

/** 判断某 UTC 毫秒时刻美东是否处于冬令时（EST，UTC-5）。 */
export function isNyStandardTime(utcMs: number): boolean {
  const parts = nyPartsFormatter.formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? '0');
  const nyAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  const offsetHours = Math.round((utcMs - nyAsUtc) / 3_600_000);
  return offsetHours === 5;
}
