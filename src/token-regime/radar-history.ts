// 最远查询 4h 前，容差 30min。24h 涨跌来自批量行情，不在进程内重建。
const MINUTE = 60_000;
const MAX_AGE = (4 * 60 + 30) * MINUTE;
const CAPACITY = MAX_AGE / MINUTE + 1;

// 每个币一条时间轴。按列存双精度值，只为实际出现过的交易所分配 OI 列。
export class RadarHistory {
  private readonly times = new Float64Array(CAPACITY);
  private readonly prices = new Float64Array(CAPACITY);
  private readonly oi = new Map<string, Float64Array>();
  private head = 0;
  private size = 0;

  get length(): number { return this.size; }
  get byteLength(): number { return (2 + this.oi.size) * this.times.byteLength; }

  private slot(i: number): number { return (this.head + i) % CAPACITY; }

  // 每次发布先裁掉过期及回拨后的未来点，包括本轮缺报的币。
  trim(bucket: number): void {
    while (this.size && this.times[this.slot(this.size - 1)]! > bucket) this.size--;
    while (this.size && this.times[this.head]! < bucket - MAX_AGE) {
      this.head = this.slot(1);
      this.size--;
    }
  }

  publish(bucket: number, price: number | null, oiByVenue: Record<string, number>): void {
    this.trim(bucket);
    const same = this.size > 0 && this.times[this.slot(this.size - 1)] === bucket;
    const i = this.slot(same ? this.size - 1 : this.size);
    if (!same) this.size++;
    this.times[i] = bucket;
    if (!same || price !== null) this.prices[i] = price ?? NaN;
    // 新桶及同桶覆盖均以本次 OI 为准，缺报不能沿用旧值或填成零。
    for (const column of this.oi.values()) column[i] = NaN;
    for (const venue of Object.keys(oiByVenue)) {
      let column = this.oi.get(venue);
      if (!column) {
        column = new Float64Array(CAPACITY).fill(NaN);
        this.oi.set(venue, column);
      }
      column[i] = oiByVenue[venue]!;
    }
  }

  near(targetAt: number, toleranceMs: number) {
    if (!this.size) return null;
    let lo = 0, hi = this.size;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.times[this.slot(mid)]! < targetAt) lo = mid + 1;
      else hi = mid;
    }
    // 等距取早桶。预筛和发布的容差都小于回看时长，预筛不会采信未来点。
    const right = this.slot(lo);
    const left = lo > 0 ? this.slot(lo - 1) : right;
    const i = lo === this.size || targetAt - this.times[left]! <= this.times[right]! - targetAt ? left : right;
    if (Math.abs(this.times[i]! - targetAt) > toleranceMs) return null;
    const price = this.prices[i]!;
    const oiByVenue: Record<string, number> = {};
    for (const [venue, column] of this.oi) {
      const value = column[i]!;
      if (Number.isFinite(value)) oiByVenue[venue] = value;
    }
    return { price: Number.isFinite(price) ? price : null, oiByVenue };
  }
}
