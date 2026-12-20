// Display helpers of the positions page and the monitor's related positions, copied from project_aggregation
// src/trading-format.ts at 7745181 (beijingTime, amount, polarity), unchanged. Kept free of the DOM.

const shortTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const fullTime = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

const SHANGHAI_MIN_MS = Date.UTC(1992, 0, 1);
const SHANGHAI_MAX_MS = Date.UTC(2100, 0, 1);
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function parseIsoFast(s: string): number {
  const len = s.length;
  if (
    len < 20 || len > 30
    || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45
    || s.charCodeAt(10) !== 84 || s.charCodeAt(13) !== 58
    || s.charCodeAt(16) !== 58 || s.charCodeAt(len - 1) !== 90
  ) {
    return Date.parse(s);
  }
  const y0 = s.charCodeAt(0) - 48, y1 = s.charCodeAt(1) - 48, y2 = s.charCodeAt(2) - 48, y3 = s.charCodeAt(3) - 48;
  const m0 = s.charCodeAt(5) - 48, m1 = s.charCodeAt(6) - 48;
  const d0 = s.charCodeAt(8) - 48, d1 = s.charCodeAt(9) - 48;
  const h0 = s.charCodeAt(11) - 48, h1 = s.charCodeAt(12) - 48;
  const n0 = s.charCodeAt(14) - 48, n1 = s.charCodeAt(15) - 48;
  const s0 = s.charCodeAt(17) - 48, s1 = s.charCodeAt(18) - 48;
  if (
    (y0 | y1 | y2 | y3 | m0 | m1 | d0 | d1 | h0 | h1 | n0 | n1 | s0 | s1) < 0
    || y0 > 9 || y1 > 9 || y2 > 9 || y3 > 9 || m0 > 9 || m1 > 9
    || d0 > 9 || d1 > 9 || h0 > 9 || h1 > 9 || n0 > 9 || n1 > 9 || s0 > 9 || s1 > 9
  ) {
    return Date.parse(s);
  }
  const year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
  const month = m0 * 10 + m1;
  const day = d0 * 10 + d1;
  const hour = h0 * 10 + h1;
  const minute = n0 * 10 + n1;
  const second = s0 * 10 + s1;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return Date.parse(s);
  if (day > 28) {
    const maxDay = month === 2
      ? ((year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28)
      : (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
    if (day > maxDay) return Date.parse(s);
  }
  let msFrac = 0;
  if (len > 20) {
    if (s.charCodeAt(19) !== 46) return Date.parse(s);
    const fracLen = len - 21;
    if (fracLen < 1 || fracLen > 9) return Date.parse(s);
    for (let i = 20; i < len - 1; i++) {
      const fd = s.charCodeAt(i) - 48;
      if (fd < 0 || fd > 9) return Date.parse(s);
      if (i < 23) msFrac = msFrac * 10 + fd;
    }
    if (fracLen === 1) msFrac *= 100;
    else if (fracLen === 2) msFrac *= 10;
  }
  const yAdj = month <= 2 ? year - 1 : year;
  const era = Math.floor(yAdj / 400);
  const yoe = yAdj - era * 400;
  const doy = Math.trunc((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  const days = era * 146_097 + doe - 719_468;
  return days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1_000 + msFrac;
}

/** Beijing time; `withYear` for ranges that can span a year boundary. */
export function beijingTime(value: string | null, fallback = '尚未读取', withYear = false) {
  if (!value) return fallback;
  const ms = parseIsoFast(value);
  if (!Number.isFinite(ms)) return fallback;
  if (ms >= SHANGHAI_MIN_MS && ms < SHANGHAI_MAX_MS) {
    const totalSeconds = Math.floor((ms + SHANGHAI_OFFSET_MS) / 1_000);
    const days = Math.floor(totalSeconds / 86_400);
    const secOfDay = totalSeconds - days * 86_400;
    const hour = Math.trunc(secOfDay / 3_600);
    const remSec = secOfDay - hour * 3_600;
    const minute = Math.trunc(remSec / 60);
    const second = remSec - minute * 60;
    const z = days + 719_468;
    const era = Math.floor(z / 146_097);
    const doe = z - era * 146_097;
    const yoe = Math.trunc((doe - Math.trunc(doe / 1_460) + Math.trunc(doe / 36_524) - Math.trunc(doe / 146_096)) / 365);
    const y = yoe + era * 400;
    const doy = doe - (365 * yoe + Math.trunc(yoe / 4) - Math.trunc(yoe / 100));
    const mp = Math.trunc((5 * doy + 2) / 153);
    const day = doy - Math.trunc((153 * mp + 2) / 5) + 1;
    const month = mp + (mp < 10 ? 3 : -9);
    const year = y + (month <= 2 ? 1 : 0);
    const mdTime = `${pad2(month)}/${pad2(day)} ${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
    return withYear ? `${year}/${mdTime}` : mdTime;
  }
  return (withYear ? fullTime : shortTime).format(new Date(ms));
}

function groupDecimalInteger(digits: string): string {
  const len = digits.length;
  if (len <= 3) return digits;
  let head = len % 3;
  if (head === 0) head = 3;
  let out = digits.slice(0, head);
  for (let i = head; i < len; i += 3) {
    out += `,${digits.slice(i, i + 3)}`;
  }
  return out;
}

// Exchange decimal strings are shown as sent: positions and receipts can exceed Number precision.
export function amount(value: string | null, signed = false) {
  if (value === null || value.length === 0) return '—';
  const negative = value.charCodeAt(0) === 45;
  const start = negative ? 1 : 0;
  if (start >= value.length) return '—';
  let dot = -1;
  let nonzero = false;
  for (let i = start; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 46) {
      if (dot !== -1 || i === start || i === value.length - 1) return '—';
      dot = i;
    } else if (ch >= 48 && ch <= 57) {
      if (ch !== 48) nonzero = true;
    } else {
      return '—';
    }
  }
  const integer = dot === -1 ? value.slice(start) : value.slice(start, dot);
  let fracEnd = dot === -1 ? 0 : value.length;
  if (dot !== -1) {
    while (fracEnd > dot + 1 && value.charCodeAt(fracEnd - 1) === 48) fracEnd--;
  }
  const decimals = dot !== -1 && fracEnd > dot + 1 ? value.slice(dot + 1, fracEnd) : '';
  const signPrefix = negative && nonzero ? '−' : signed && nonzero ? '+' : '';
  return `${signPrefix}${groupDecimalInteger(integer)}${decimals ? `.${decimals}` : ''}`;
}

export const polarity = (value: string | null) => value === null || !/[1-9]/.test(value) ? '' : value.startsWith('-') ? 'trading-negative' : 'trading-positive';
