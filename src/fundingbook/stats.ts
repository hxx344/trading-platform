// 资金费组合的统计口径（docs/fundingbook.md 第 3 节）：每条腿的资金费年化均值，各标的的日波动率与相关性。
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export interface FundingRecord { time: number; rate: number }
export interface PricePoint { time: number; close: number }

export interface FundingStats {
  /** 短窗口内已结算费率之和折年化（小数，0.1 即 10%）。多头付、空头收为正。 */
  shortApr: number;
  /** 长窗口的年化；查询范围还没覆盖长窗口时为 null。 */
  longApr: number | null;
  /** 调整均值：短、长窗口按权重混合；没有长窗口时把短窗口按权重向零收缩。 */
  adjustedApr: number;
  count: number;
  coverageDays: number;
  lastAt: number | null;
}

/** 窗口起点容许晚这么久：回补按整段查询，段的边界不会正好落在窗口起点上。 */
const COVERAGE_SLACK = 2 * HOUR;

/**
 * `coveredFrom` 是已查询范围的起点（不是第一条记录的时间：新上市的合约窗口前段本来就没有结算）。
 * 查询范围没覆盖短窗口、或短窗口里一次结算都没有时返回 null，这条腿本轮不参与。
 */
export function fundingStats(records: readonly FundingRecord[], coveredFrom: number | null, now: number, options: { shortDays: number; longDays: number; shortWeight: number }, unverifiedThrough: number | null = null): FundingStats | null {
  if (coveredFrom === null) return null;
  const { shortDays, longDays, shortWeight } = options;
  const shortFrom = now - shortDays * DAY, longFrom = now - longDays * DAY;
  if (coveredFrom > shortFrom + COVERAGE_SLACK || (unverifiedThrough !== null && unverifiedThrough > shortFrom)) return null;
  let shortSum = 0, longSum = 0, count = 0, lastAt: number | null = null;
  for (const { time, rate } of records) {
    if (time > now || time <= longFrom) continue;
    longSum += rate;
    if (time > shortFrom) { shortSum += rate; count += 1; }
    if (lastAt === null || time > lastAt) lastAt = time;
  }
  if (!count) return null;
  const shortApr = shortSum / shortDays * 365;
  const longApr = coveredFrom <= longFrom + COVERAGE_SLACK && (unverifiedThrough === null || unverifiedThrough <= longFrom) ? longSum / longDays * 365 : null;
  const adjustedApr = longApr === null ? shortApr * shortWeight : shortApr * shortWeight + longApr * (1 - shortWeight);
  return { shortApr, longApr, adjustedApr, count, coverageDays: Math.min(longDays, (now - Math.max(coveredFrom, unverifiedThrough ?? 0)) / DAY), lastAt };
}

export interface RiskModel {
  bases: string[];
  /** 日波动率（小数）。 */
  vol: number[];
  corr: number[][];
  /** 日收益的协方差：cov[i][j] = vol[i] * vol[j] * corr[i][j]。 */
  cov: number[][];
  samples: number[];
}

/** 一个标的至少要有这么多个小时收益才进风险模型（7 天）。 */
export const MIN_RETURNS = 168;

/** 第一个窗口内收益所需的前一个整点收盘价。 */
export const riskAnchor = (now: number, volDays: number): number => Math.floor(now / HOUR) * HOUR - volDays * DAY;

function hourlyReturns(points: readonly PricePoint[], anchor: number, now: number): Map<number, number> {
  const closes = new Map<number, number>();
  for (const { time, close } of points) {
    if (time >= anchor && time <= now && time % HOUR === 0 && Number.isFinite(close) && close > 0) closes.set(time, Math.log(close));
  }
  const returns = new Map<number, number>();
  for (const [end, close] of closes) {
    const previous = closes.get(end - HOUR);
    if (previous !== undefined) returns.set(end, close - previous);
  }
  return returns;
}

/**
 * 小时对数收益的样本标准差乘 √24 作日波动率。相关性只用全部标的共同的时刻来算：同一组样本算出的相关矩阵一定
 * 半正定，任何组合的方差都不会算成负数（各对分别取样本拼出来的矩阵没有这个保证）。自己的样本不足、或让共同时刻
 * 不足 MIN_RETURNS 的标的不进模型。
 */
export function riskModel(series: ReadonlyMap<string, readonly PricePoint[]>, now: number, volDays: number): RiskModel {
  const anchor = riskAnchor(now, volDays);
  let entries = [...series].map(([base, points]) => ({ base, returns: hourlyReturns(points, anchor, now) })).filter(entry => entry.returns.size >= MIN_RETURNS);
  let common: number[] = [];
  for (;;) {
    common = entries.length ? [...entries[0].returns.keys()].filter(time => entries.every(entry => entry.returns.has(time))) : [];
    if (entries.length <= 1 || common.length >= MIN_RETURNS) break;
    // 去掉之后剩下的标的共同时刻最多的那个（它是让大家对不上的原因）；一样多时去掉自己样本最少的。
    const overlap = (without: typeof entries[number]): number => {
      const rest = entries.filter(entry => entry !== without);
      return [...rest[0].returns.keys()].filter(time => rest.every(entry => entry.returns.has(time))).length;
    };
    const scored = entries.map(entry => ({ entry, left: overlap(entry) }));
    const drop = scored.reduce((worst, item) => item.left > worst.left || (item.left === worst.left && item.entry.returns.size < worst.entry.returns.size) ? item : worst).entry;
    entries = entries.filter(entry => entry !== drop);
  }
  const vol = entries.map(entry => {
    const n = entry.returns.size;
    let sum = 0;
    for (const v of entry.returns.values()) sum += v;
    const mean = sum / n;
    let sq = 0;
    for (const v of entry.returns.values()) {
      const d = v - mean;
      sq += d * d;
    }
    return Math.sqrt(sq / (n - 1)) * Math.sqrt(24);
  });
  const m = entries.length;
  const tLen = common.length;
  const centered: Float64Array[] = new Array(m);
  const squares = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const rMap = entries[i].returns;
    const vec = new Float64Array(tLen);
    let sum = 0;
    for (let t = 0; t < tLen; t++) {
      const val = rMap.get(common[t])!;
      vec[t] = val;
      sum += val;
    }
    const mean = tLen > 0 ? sum / tLen : 0;
    let sq = 0;
    for (let t = 0; t < tLen; t++) {
      const c = vec[t] - mean;
      vec[t] = c;
      sq += c * c;
    }
    centered[i] = vec;
    squares[i] = sq;
  }
  const corr: number[][] = Array.from({ length: m }, () => new Array<number>(m));
  const cov: number[][] = Array.from({ length: m }, () => new Array<number>(m));
  for (let i = 0; i < m; i++) {
    corr[i][i] = 1;
    cov[i][i] = vol[i] * vol[i];
    const left = centered[i];
    const sqA = squares[i];
    for (let j = i + 1; j < m; j++) {
      const sqB = squares[j];
      let c = 0;
      if (sqA > 0 && sqB > 0) {
        const right = centered[j];
        let dot = 0;
        for (let t = 0; t < tLen; t++) dot += left[t] * right[t];
        c = Math.max(-1, Math.min(1, dot / Math.sqrt(sqA * sqB)));
      }
      corr[i][j] = c;
      corr[j][i] = c;
      const cv = c * vol[i] * vol[j];
      cov[i][j] = cv;
      cov[j][i] = cv;
    }
  }
  return { bases: entries.map(entry => entry.base), vol, corr, cov, samples: entries.map(entry => entry.returns.size) };
}
