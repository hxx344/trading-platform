import type { StateRow, SymbolView } from '../../../src/varlighter/views.ts';
import { VARLIGHTER_BASE } from './varlighter-form.ts';

export const OVERVIEW_RANGES = [
  { minutes: 15, label: '15m' }, { minutes: 60, label: '1h' },
  { minutes: 240, label: '4h' }, { minutes: 1440, label: '1d' },
] as const;

type Pair = Pick<StateRow, 'key' | 'ratio' | 'a' | 'b'>;
type History = Pick<SymbolView, 'from' | 'to' | 'points' | 'samples'>;
type ChartPoint = { time: number; mid: number; median: number | null };

// 接口的最短窗口为一小时。15 分钟和 1 小时共用一次读取。
export function historyPath(key: string, hours: number) {
  const query = new URLSearchParams({ symbol: key, hours: String(hours), points: '1500' });
  return `${VARLIGHTER_BASE}/symbol?${query}`;
}

// 只保留历史绘图所需字段。仓位、开仓条件和最新样本始终取自同一份总览快照。
export function parsePairHistory(raw: unknown, pair: Pair, hours: number): History {
  const data = raw as SymbolView | null;
  if (!data || data.key !== pair.key || data.ratio !== pair.ratio
    || data.a?.venue !== pair.a.venue || data.a?.symbol !== pair.a.symbol
    || data.b?.venue !== pair.b.venue || data.b?.symbol !== pair.b.symbol
    || data.hours !== hours || !Number.isSafeInteger(data.to) || !Number.isSafeInteger(data.from)
    || data.from <= 0 || data.to > 8_640_000_000_000_000
    || data.to - data.from !== hours * 3_600_000) throw new Error('历史配对或时间范围不匹配');
  const { points, samples, from, to } = data;
  if (!Array.isArray(points) || !Number.isSafeInteger(samples) || samples < points.length
    || points.some((point, index) => !point || !Number.isSafeInteger(point.t) || point.t < from || point.t > to
      || (index > 0 && point.t <= points[index - 1].t) || !Number.isFinite(point.mid)
      || (point.median !== null && !Number.isFinite(point.median))
      || (point.gapBefore !== undefined && point.gapBefore !== true))) throw new Error('历史样本格式异常');
  return { points, samples, from, to };
}

export function overviewSeries(history: History, minutes: number) {
  const from = history.to - minutes * 60_000;
  const rows: { time: number; mid: number | null; median: number | null }[] = [];
  const hoverRows: ChartPoint[] = [];
  let min = Infinity, max = -Infinity;
  for (const point of history.points) {
    if (point.t < from) continue;
    const previous = hoverRows.at(-1);
    if (previous && point.gapBefore) {
      // 断开面积和两条线；断点不参与悬停、键盘巡览及样本统计。
      rows.push({ time: (previous.time + point.t) / 2, mid: null, median: null });
    }
    const item = { time: point.t, mid: point.mid, median: point.median };
    rows.push(item);
    hoverRows.push(item);
    min = Math.min(min, item.mid, item.median ?? item.mid);
    max = Math.max(max, item.mid, item.median ?? item.mid);
  }
  return {
    rows, hoverRows, min, max, last: hoverRows.at(-1), domain: [from, history.to] as const,
    aggregated: history.samples > history.points.length, hasGap: rows.length > hoverRows.length,
  };
}
