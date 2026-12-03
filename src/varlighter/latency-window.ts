// 有界滚动样本窗：行情到达延迟、连接往返时间这类只用于观测的延时样本（docs/dexspread.md 第 55 节）。
// 写入是热路径上的两次数组赋值；分位数只在读状态时现算，取法与 scalp-stats.ts 一致（排序后第 floor(p × n) 个）。
export interface LatencyDist { n: number; min: number | null; p50: number | null; p90: number | null; max: number | null }

const round1 = (value: number): number => Math.round(value * 10) / 10;

export function createLatencyWindow(windowMs: number, capacity: number) {
  const times = new Float64Array(capacity), values = new Float64Array(capacity);
  let next = 0, size = 0;
  return {
    /** time 与 view 的 time 用同一个时钟（单调时钟优先）。 */
    add(time: number, sample: number): void {
      if (!Number.isFinite(time) || !Number.isFinite(sample)) return;
      times[next] = time; values[next] = sample;
      next = (next + 1) % capacity;
      if (size < capacity) size++;
    },
    clear(): void { next = 0; size = 0; },
    view(time: number): LatencyDist {
      const picked: number[] = [];
      for (let i = 0; i < size; i++) if (time - times[i]! <= windowMs) picked.push(values[i]!);
      if (!picked.length) return { n: 0, min: null, p50: null, p90: null, max: null };
      picked.sort((a, b) => a - b);
      const at = (p: number) => round1(picked[Math.min(picked.length - 1, Math.floor(p * picked.length))]!);
      return { n: picked.length, min: round1(picked[0]!), p50: at(0.5), p90: at(0.9), max: round1(picked[picked.length - 1]!) };
    },
  };
}

export type LatencyWindow = ReturnType<typeof createLatencyWindow>;
