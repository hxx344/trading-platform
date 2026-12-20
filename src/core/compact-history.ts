/** 只接受能逐值还原的定点数。强转后再比较可识别溢出、额外小数位及 -0。 */
export function exactInt32(value: number, scale: number): number {
  const encoded = Math.round(value * scale) | 0;
  return Object.is(encoded / scale, value) ? encoded : NaN;
}

const RATE_SCALE = 1_000_000;

/** 15 分钟历史索引。每行保存桶号与一项或三项费率，旧库的非标准值整条序列回退双精度。 */
export abstract class FundingSeries {
  private readonly stepMs: number;
  private readonly width: 2 | 4;
  private readonly capacityHint: number;
  private data: Int32Array | Float64Array;
  length = 0;

  protected constructor(width: 2 | 4, stepMs: number, retentionMs: number, pruneMs: number) {
    this.width = width;
    this.stepMs = stepMs;
    // 保留两端与清理间隔，避免正常窗口从 512 直接扩到 1024。超出预期仍能继续扩容。
    this.capacityHint = 2 + Math.ceil((retentionMs + pruneMs) / stepMs);
    this.data = new Int32Array(64);
  }

  protected get capacity(): number { return this.data.length / this.width; }

  protected append(at: number, first: number, second = 0, third = 0): void {
    const width = this.width;
    const off = this.length * width;
    let size = this.data.length;
    if (off === size) {
      size = this.length < this.capacityHint ? Math.min(size * 2, this.capacityHint * width) : size * 2;
    }
    if (this.data instanceof Int32Array) {
      const bucket = (at / this.stepMs) | 0;
      const a = exactInt32(first, RATE_SCALE);
      const b = width === 4 ? exactInt32(second, RATE_SCALE) : 0;
      const c = width === 4 ? exactInt32(third, RATE_SCALE) : 0;
      if (Object.is(bucket * this.stepMs, at) && Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) {
        at = bucket;
        first = a;
        second = b;
        third = c;
      } else {
        const wide = new Float64Array(size);
        for (let i = 0; i < off; i += width) {
          wide[i] = this.data[i]! * this.stepMs;
          for (let j = 1; j < width; j++) wide[i + j] = this.data[i + j]! / RATE_SCALE;
        }
        this.data = wide;
      }
    }
    if (size > this.data.length) {
      const next = this.data instanceof Int32Array ? new Int32Array(size) : new Float64Array(size);
      next.set(this.data);
      this.data = next;
    }
    this.data[off] = at;
    this.data[off + 1] = first;
    if (width === 4) {
      this.data[off + 2] = second;
      this.data[off + 3] = third;
    }
    this.length++;
  }

  at(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) {
      throw new RangeError(`FundingSeries 索引越界：${String(index)}（长度 ${this.length}）`);
    }
    const value = this.data[index * this.width]!;
    return this.data instanceof Int32Array ? value * this.stepMs : value;
  }

  rate(index: number, column: 1 | 2 | 3 = 1): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) {
      throw new RangeError(`FundingSeries 索引越界：${String(index)}（长度 ${this.length}）`);
    }
    if (!Number.isInteger(column) || column < 1 || column >= this.width) {
      throw new RangeError(`FundingSeries 列号越界：${String(column)}（宽度 ${this.width}）`);
    }
    const value = this.data[index * this.width + column]!;
    return this.data instanceof Int32Array ? value / RATE_SCALE : value;
  }

  lastAt(): number {
    return this.length > 0 ? this.at(this.length - 1) : -Infinity;
  }

  lowerBound(targetAt: number): number {
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.at(mid) < targetAt) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  upperBound(targetAt: number): number {
    let lo = 0;
    let hi = this.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.at(mid) <= targetAt) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  dropPrefix(drop: number): void {
    if (drop <= 0) return;
    if (drop >= this.length) {
      this.length = 0;
      return;
    }
    this.data.copyWithin(0, drop * this.width, this.length * this.width);
    this.length -= drop;
  }
}
