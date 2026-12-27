// 北京时间当日已平仓净额的统一口径，经 IPC 视图给主进程的平台亏损熔断使用。与各引擎自己的 UTC 当日口径（todayNetUsd）无关。
import type { DailyNetView } from './views.ts';

const DAY_MS = 86_400_000, BEIJING_OFFSET_MS = 8 * 3_600_000;

/** 一段时间内已平仓记录的聚合：missing 是净额缺失的笔数，netUsd 只合计有净额的。 */
export interface ClosedNetRow { missing: number; netUsd: number }

export const beijingDayStart = (time: number): number => Math.floor((time + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS;

/** unsaved 返回当日已平仓但没写进库的笔数。记录不全或读取失败时净额给 null，不拿部分合计当完整值。 */
export function dailyNetView(time: number, read: ((from: number, to: number) => ClosedNetRow) | undefined, unsaved?: (from: number, to: number) => number): DailyNetView {
  const dayStartMs = beijingDayStart(time), end = dayStartMs + DAY_MS;
  const incomplete = (note: string): DailyNetView => ({ dayStartMs, netUsd: null, complete: false, note });
  if (!read) return incomplete('存储不支持当日净额聚合');
  let row: ClosedNetRow;
  try { row = read(dayStartMs, end); } catch (error) {
    return incomplete(`当日净额读取失败：${(error instanceof Error ? error.message : String(error)).slice(0, 160)}`);
  }
  const pending = unsaved?.(dayStartMs, end) ?? 0;
  if (row.missing > 0) return incomplete(`当日有 ${row.missing} 笔已平仓记录缺少净额`);
  if (pending > 0) return incomplete(`当日有 ${pending} 笔已平仓记录没有写入数据库`);
  if (!Number.isFinite(row.netUsd)) return incomplete('当日净额不是有效数值');
  return { dayStartMs, netUsd: row.netUsd, complete: true, note: null };
}
