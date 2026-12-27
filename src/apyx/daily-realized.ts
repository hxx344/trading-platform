// CoW/Kyber 与循环贷共用的当日已实现净额口径，供平台亏损熔断读取。区间由调用方给出，与引擎自身的 UTC 日亏限额无关。
import { sanitizeExecError } from './exec-types.ts';

export interface ApyxDailyRealized {
  /** 美元净额，已含对冲盈亏并扣除对冲手续费，未扣链上 Gas。 */
  netUsd: number | null;
  coverage: 'complete' | 'partial' | 'missing';
  note: string | null;
}

export interface DailyRealizedRow {
  settled: number;
  /** 区间内已结清但没有净额的仓位数。 */
  unpriced: number;
  /** 区间内的结清时刻不是首次结清、首次结清时刻无法核实，或区间内结清后又被重开的仓位数。 */
  reclosed: number;
  net: number;
  /** 还没结清但已有退出成交的实盘仓位数，不限区间。 */
  exiting: number;
}

/** 查询结果缺列时给 NaN，由口径函数判为缺失。 */
export function dailyRealizedRow(raw: Record<string, unknown> | undefined): DailyRealizedRow {
  const value = (key: string): number => typeof raw?.[key] === 'number' ? raw[key] : NaN;
  return { settled: value('settled'), unpriced: value('unpriced'), reclosed: value('reclosed'), net: value('net'), exiting: value('exiting') };
}

export function dailyRealizedView(from: number, until: number, read: (from: number, until: number) => DailyRealizedRow): ApyxDailyRealized {
  const missing = (note: string): ApyxDailyRealized => ({ netUsd: null, coverage: 'missing', note });
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from >= until) return missing('当日净额的统计区间无效');
  let row: DailyRealizedRow;
  try { row = read(from, until); } catch (error) {
    return missing(`当日净额读取失败：${sanitizeExecError(error, 160)}`);
  }
  if (![row.settled, row.unpriced, row.reclosed, row.exiting].every(Number.isFinite)) return missing('当日净额查询结果不完整');
  if (row.unpriced > 0) return missing(`当日有 ${row.unpriced} 笔已结清仓位缺少净额`);
  if (row.reclosed > 0) return missing(`当日有 ${row.reclosed} 笔仓位曾在更早日期结清、结清后被重开或首次结清时间不明，净额无法归到当日`);
  if (!Number.isFinite(row.net)) return missing('当日净额不是有效数值');
  const net = Math.round(row.net * 100) / 100;
  if (row.exiting > 0) {
    return { netUsd: row.settled > 0 ? net : null, coverage: 'partial', note: `另有 ${row.exiting} 笔仓位已部分退出但未结清，盈亏未计入` };
  }
  return { netUsd: net, coverage: 'complete', note: null };
}
