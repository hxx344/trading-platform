// 资金费组合的求解器（docs/fundingbook.md 第 4 节）。变量是每个账户每个标的的带符号名义金额 w[账户][标的]
// （多为正），每个标的各账户合计为零（对冲）。目标是持有期内的资金费收入减去新开仓位的往返成本，约束是各账户
// 所需资金之和不超过可用本金、总名义金额不超过上限。一个账户所需资金 = max(安全倍数 × 1 日波动金额 + 维持保证金,
// 名义金额 ÷ 最大杠杆)，是 w 的凸函数，所以整个问题是凸的。
//
// 解法：给「所需资金」一个价格 λ（每一美元本金在持有期内值多少），在所需资金不超过预算的硬约束下，沿「同一标的
// 在两个账户之间挪 δ」的方向对「净收入 − λ × 所需资金」做坐标上升（步长逐级减半）。收益接近零但能降低账户波动的
// 仓位（相关性对冲）就是这样进来的：它自己的 Δ收入 ≤ 0，但 −λ × Δ所需资金 > 0，腾出的预算再被息差仓位用掉。
// 单一标的时目标对 w 是线性的，λ 稍高就一点不做、稍低就做满，没法靠二分 λ 收敛到预算上；所以对 λ 取一组值各解
// 一遍（每个解都满足预算），留下净收入最高的那个。
import { balanced, belowThreshold } from './plan.ts';

/** 主规划遇到此错误须保留原账本，边际贡献的假设情形则仅缺少该项对照。 */
export class InfeasibleBudgetError extends Error {}

export interface SolveAccount { id: string; mmr: number; maxLeverage: number; /** 单边成交成本（手续费加滑点，小数）。 */ costRate: number }
export interface SolveInput {
  accounts: readonly SolveAccount[];
  /** 日收益协方差，下标与 apr、current 的标的一致。 */
  cov: readonly (readonly number[])[];
  /** apr[账户][标的]：这条腿的调整后资金费年化（多头付为正）；null 表示这个账户做不了这个标的。 */
  apr: readonly (readonly (number | null)[])[];
  current: readonly (readonly number[])[];
  capital: number;
  /** 不参与分配的本金比例（小数）。 */
  reserve: number;
  sigmas: number;
  horizonDays: number;
  maxGross: number;
  minLeg: number;
  /** 解释用：不许持有这个标的（它的仓位全部平掉）。 */
  excludeBase?: number;
  /** hold[标的]：这个标的保持当前仓位不动（有持仓的腿这一轮拿不到数据，既不能加也不该因此平掉）。 */
  hold?: readonly boolean[];
  /** 不交易带（小数）：一个标的各腿的调整都小于它单边名义金额的这个比例时保持原样。 */
  band?: number;
  /** 模拟成交时，在求解内按标的处理小额门槛，并用各腿实际成交价与参考价之比复核扣费后预算。 */
  execution?: { minOrder: number; priceRatios: readonly (readonly number[])[] };
}
export interface AccountRisk { gross: number; sigma: number; mm: number; required: number }
export interface Solution {
  w: number[][];
  risk: AccountRisk[];
  /** 持有期内的资金费收入（美元）。 */
  income: number;
  /** 相对当前仓位新增敞口的往返成本（美元）。 */
  cost: number;
  /** 本轮各账户实际调整（含减仓、平仓）的单边成交费用。 */
  fees: number[];
  required: number;
  lambda: number;
}

export function accountRisk(row: readonly number[], account: SolveAccount, cov: readonly (readonly number[])[], sigmas: number): AccountRisk {
  let gross = 0, variance = 0;
  for (let i = 0; i < row.length; i++) {
    const wi = row[i];
    if (wi === 0) continue;
    gross += Math.abs(wi);
    for (let j = 0; j < row.length; j++) variance += wi * row[j] * cov[i][j];
  }
  const sigma = Math.sqrt(Math.max(0, variance)), mm = gross * account.mmr;
  return { gross, sigma, mm, required: Math.max(sigmas * sigma + mm, gross / account.maxLeverage) };
}

/** 新增敞口：同方向只算超出原仓位的部分，反方向整笔都算。减仓不计成本（它的成本在开仓时已按往返计入）。 */
const increase = (value: number, base: number): number => value * base > 0 ? Math.max(0, Math.abs(value) - Math.abs(base)) : Math.abs(value);

export async function solve(input: SolveInput, pause: () => Promise<void> = async () => {}): Promise<Solution> {
  const { accounts, cov, apr, current, capital, sigmas, minLeg, excludeBase } = input;
  const A = accounts.length, B = cov.length, hz = input.horizonDays / 365;
  const budget = capital * (1 - input.reserve), grossCap = capital * input.maxGross;
  const kept = (b: number): boolean => input.hold?.[b] === true && b !== excludeBase;
  const tradable = (a: number, b: number): boolean => apr[a][b] !== null && b !== excludeBase && !kept(b);

  // 起点是当前仓位；某个标的有做不了的腿、或各账户合计不为零时，这个标的从全部平掉开始。保持不动的标的不清零，
  // 下面按比例缩回预算时也不缩。
  const w = new Float64Array(A * B);
  const curFlat = new Float64Array(A * B);
  const aprHz = new Float64Array(A * B);
  const symCov = new Float64Array(B * B);
  const diagCov = new Float64Array(B);
  for (let p = 0; p < B; p++) {
    diagCov[p] = cov[p][p];
    for (let q = 0; q < B; q++) symCov[p * B + q] = 0.5 * (cov[p][q] + cov[q][p]);
  }
  const mmrArr = new Float64Array(A);
  const invMaxLev = new Float64Array(A);
  const costRate2 = new Float64Array(A);
  for (let a = 0; a < A; a++) {
    mmrArr[a] = accounts[a].mmr;
    invMaxLev[a] = 1 / accounts[a].maxLeverage;
    costRate2[a] = accounts[a].costRate * 2;
    const base = a * B;
    for (let b = 0; b < B; b++) {
      w[base + b] = current[a][b];
      curFlat[base + b] = current[a][b];
      aprHz[base + b] = (apr[a][b] ?? 0) * hz;
    }
  }
  for (let b = 0; b < B; b++) {
    let net = 0, gross = 0, blocked = false;
    for (let a = 0; a < A; a++) {
      const val = w[a * B + b];
      net += val; gross += Math.abs(val);
      if (val !== 0 && !tradable(a, b) && !kept(b)) blocked = true;
    }
    if (!kept(b) && (blocked || Math.abs(net) > 0.01 * gross)) {
      for (let a = 0; a < A; a++) w[a * B + b] = 0;
    }
  }

  // 仅保留至少有两个可交易账户的标的，跳过 excludeBase、hold 及不可交易腿。
  const activeBaseIds: number[] = [];
  const activeBaseAccounts: Int32Array[] = [];
  for (let b = 0; b < B; b++) {
    const list: number[] = [];
    for (let a = 0; a < A; a++) if (tradable(a, b)) list.push(a);
    if (list.length >= 2) {
      activeBaseIds.push(b);
      activeBaseAccounts.push(Int32Array.from(list));
    }
  }

  // 维护每个账户的协方差乘积 u[a * B + k] = Σ_m w[a, m] * symCov[k, m]，使单次坐标试探的方差与收益更新均为 O(1)。
  const u = new Float64Array(A * B);
  const varArr = new Float64Array(A);
  const grossArr = new Float64Array(A);
  const reqArr = new Float64Array(A);
  const carried = new Float64Array(A);
  let totalGross = 0, totalRequired = 0;

  const carryTerm = (a: number, b: number, val: number): number => {
    if (val === 0) return 0;
    const idx = a * B + b;
    return -val * aprHz[idx] - costRate2[a] * increase(val, curFlat[idx]);
  };

  const syncAccount = (a: number): void => {
    const base = a * B;
    let gross = 0, variance = 0, c = 0;
    for (let k = 0; k < B; k++) u[base + k] = 0;
    for (let m = 0; m < B; m++) {
      const wm = w[base + m];
      if (wm === 0) continue;
      gross += Math.abs(wm);
      c += -wm * aprHz[base + m] - costRate2[a] * increase(wm, curFlat[base + m]);
      const covRow = m * B;
      for (let k = 0; k < B; k++) u[base + k] += wm * symCov[covRow + k];
    }
    for (let m = 0; m < B; m++) {
      const wm = w[base + m];
      if (wm !== 0) variance += wm * u[base + m];
    }
    const sigma = Math.sqrt(Math.max(0, variance));
    const mm = gross * mmrArr[a];
    varArr[a] = variance;
    grossArr[a] = gross;
    reqArr[a] = Math.max(sigmas * sigma + mm, gross * invMaxLev[a]);
    carried[a] = c;
  };

  const syncAll = (): void => {
    totalGross = 0; totalRequired = 0;
    for (let a = 0; a < A; a++) {
      syncAccount(a);
      totalGross += grossArr[a];
      totalRequired += reqArr[a];
    }
  };

  syncAll();
  // 已有仓位的所需资金超过预算时（手续费、亏损或波动率上升吃掉了余量）：超得不多（还在预留的一半以内）就留着不动，
  // 只是不许再加；超得多就先按比例缩到预算以内。所需资金对仓位是一次齐次的，按比例缩正好落在预算上。固定 λ 的
  // 坐标上升做不了这件事：单一息差时目标是线性的，λ 小了一点不减，大了全部减光。
  const before = totalRequired;
  if (before > capital * (1 - input.reserve / 2)) {
    const scale = budget / before * 0.999;
    for (let a = 0; a < A; a++) {
      const base = a * B;
      for (let b = 0; b < B; b++) if (!kept(b)) w[base + b] *= scale;
    }
    syncAll();
  }
  const limit = Math.max(budget, totalRequired);

  const floor = Math.max(minLeg, capital / 1000), top = Math.max(floor, grossCap / 8), epsilon = 1e-7 * capital;
  /** 固定 λ 的坐标上升；`bounded` 时所需资金不许超过预算（已经超了的只许往下走）。 */
  async function run(lambda: number, bounded: boolean): Promise<void> {
    const activeCount = activeBaseIds.length;
    for (let step = top; step >= floor; step /= 2) {
      let stepMoved = false;
      for (let sweep = 0; sweep < 60; sweep++) {
        let moved = false;
        for (let bi = 0; bi < activeCount; bi++) {
          const b = activeBaseIds[bi];
          const accs = activeBaseAccounts[bi];
          const accLen = accs.length;
          const diagB = diagCov[b];
          const covRow = b * B;
          for (let ii = 0; ii < accLen; ii++) {
            const i = accs[ii];
            const baseI = i * B;
            const mmrI = mmrArr[i], invLevI = invMaxLev[i];
            for (let jj = 0; jj < accLen; jj++) {
              if (jj === ii) continue;
              const j = accs[jj];
              const baseJ = j * B;
              const wi = w[baseI + b], wj = w[baseJ + b];
              const ni = Math.abs(wi + step) < 1e-9 ? 0 : wi + step;
              const nj = Math.abs(wj - step) < 1e-9 ? 0 : wj - step;
              const di = ni - wi, dj = nj - wj;

              const varI = varArr[i] + di * (2 * u[baseI + b] + di * diagB);
              const grossI = grossArr[i] - Math.abs(wi) + Math.abs(ni);
              const reqI = Math.max(sigmas * Math.sqrt(Math.max(0, varI)) + grossI * mmrI, grossI * invLevI);

              const varJ = varArr[j] + dj * (2 * u[baseJ + b] + dj * diagB);
              const grossJ = grossArr[j] - Math.abs(wj) + Math.abs(nj);
              const reqJ = Math.max(sigmas * Math.sqrt(Math.max(0, varJ)) + grossJ * mmrArr[j], grossJ * invMaxLev[j]);

              const gross = totalGross - grossArr[i] - grossArr[j] + grossI + grossJ;
              const required = totalRequired - reqArr[i] - reqArr[j] + reqI + reqJ;
              const deltaCarry = (carryTerm(i, b, ni) - carryTerm(i, b, wi)) + (carryTerm(j, b, nj) - carryTerm(j, b, wj));
              const gain = deltaCarry - lambda * (required - totalRequired);

              if (gain > epsilon && (gross <= grossCap || gross <= totalGross) && (!bounded || required <= budget || required <= totalRequired)) {
                w[baseI + b] = ni;
                w[baseJ + b] = nj;
                for (let k = 0; k < B; k++) {
                  const ck = symCov[covRow + k];
                  u[baseI + k] += di * ck;
                  u[baseJ + k] += dj * ck;
                }
                varArr[i] = varI; varArr[j] = varJ;
                grossArr[i] = grossI; grossArr[j] = grossJ;
                reqArr[i] = reqI; reqArr[j] = reqJ;
                carried[i] += carryTerm(i, b, ni) - carryTerm(i, b, wi);
                carried[j] += carryTerm(j, b, nj) - carryTerm(j, b, wj);
                totalGross = gross; totalRequired = required;
                moved = true; stepMoved = true;
              }
            }
          }
        }
        await pause();
        if (!moved) break;
      }
      // 每档步长收束后全量重算一次协方差乘积与风险，消除长时间增量更新的浮点漂移。
      if (stepMoved) syncAll();
    }
  }

  interface SavedState {
    w: Float64Array; u: Float64Array; varArr: Float64Array; grossArr: Float64Array; reqArr: Float64Array; carried: Float64Array;
    totalGross: number; totalRequired: number;
  }
  const makeBuffer = (): SavedState => ({
    w: new Float64Array(A * B), u: new Float64Array(A * B), varArr: new Float64Array(A),
    grossArr: new Float64Array(A), reqArr: new Float64Array(A), carried: new Float64Array(A),
    totalGross: 0, totalRequired: 0,
  });
  const saveInto = (target: SavedState): void => {
    target.w.set(w); target.u.set(u); target.varArr.set(varArr);
    target.grossArr.set(grossArr); target.reqArr.set(reqArr); target.carried.set(carried);
    target.totalGross = totalGross; target.totalRequired = totalRequired;
  };
  const restore = (saved: SavedState): void => {
    w.set(saved.w); u.set(saved.u); varArr.set(saved.varArr);
    grossArr.set(saved.grossArr); reqArr.set(saved.reqArr); carried.set(saved.carried);
    totalGross = saved.totalGross; totalRequired = saved.totalRequired;
  };

  const initial = makeBuffer();
  saveInto(initial);
  const bestBuf = makeBuffer();
  let hasBest = false, bestNet = -Infinity, bestLambda = 0;

  /** 从起点按这个 λ 解一遍；满足预算且净收入更高就留下。返回解出来的总名义金额。 */
  async function attempt(lambda: number): Promise<number> {
    restore(initial);
    await run(lambda, true);
    let net = 0;
    for (let a = 0; a < A; a++) net += carried[a];
    if (totalRequired <= limit + 1e-6 && (!hasBest || net > bestNet + epsilon)) {
      saveInto(bestBuf);
      hasBest = true; bestNet = net; bestLambda = lambda;
    }
    return totalGross;
  }
  await attempt(0);
  // λ 的上界：加倍到一点仓位都不留为止（减仓不计成本，λ 够大时所有仓位都会被减掉）。
  let high = 0.02;
  while (high < 64 && await attempt(high) > 0) high *= 2;
  const grid = 16;
  for (let index = 1; index < grid; index++) await attempt(high * index / grid);
  const center = hasBest ? bestLambda : 0, width = high / grid;
  for (let index = -4; index <= 4; index++) if (index !== 0 && center + width * index / 5 > 0) await attempt(center + width * index / 5);
  let lambda = 0;
  const wOut: number[][] = Array.from({ length: A }, () => new Array<number>(B).fill(0));
  if (hasBest) {
    lambda = bestLambda;
    for (let a = 0; a < A; a++) {
      const base = a * B;
      for (let b = 0; b < B; b++) wOut[a][b] = bestBuf.w[base + b];
    }
  }

  // 小于最小单腿金额的腿去掉；由此多出的净敞口从同方向最大的那条腿上减掉，减不掉就整个标的不做。
  function trimLegs(): void {
    for (let b = 0; b < B; b++) {
      if (kept(b)) continue;
      let net = 0, gross = 0;
      for (let a = 0; a < A; a++) {
        if (Math.abs(wOut[a][b]) < minLeg) wOut[a][b] = 0;
        net += wOut[a][b]; gross += Math.abs(wOut[a][b]);
      }
      if (balanced(net, gross)) continue;
      let target = -1;
      for (let a = 0; a < A; a++) if (wOut[a][b] * net > 0 && (target < 0 || Math.abs(wOut[a][b]) > Math.abs(wOut[target][b]))) target = a;
      if (target >= 0 && Math.abs(wOut[target][b]) - Math.abs(net) >= minLeg) wOut[target][b] -= net;
      else for (let a = 0; a < A; a++) wOut[a][b] = 0;
    }
  }
  trimLegs();
  const requiredOf = (rows: readonly (readonly number[])[]): number => rows.reduce((sum, row, a) => sum + accountRisk(row, accounts[a], cov, sigmas).required, 0);
  const grossOf = (rows: readonly (readonly number[])[]): number => rows.reduce((sum, row) => sum + row.reduce((part, value) => part + Math.abs(value), 0), 0);
  // 不交易带：一个标的各腿的调整都小于它单边名义金额的 band（且小于最小单腿金额的也算）时保持原样。没有它，
  // 价格每跌一点、所需资金每降一点就会加一点仓，涨回来又按比例缩，手续费来回付。保持原样后超出预算就不用它。
  const band = input.band ?? 0, minOrder = input.execution?.minOrder ?? 0;
  if (band > 0 || minOrder > 0) {
    const banded = wOut.map(row => row.slice());
    let reverted = false;
    for (let b = 0; b < B; b++) {
      if (kept(b) || b === excludeBase) continue;
      const side = current.reduce((sum, row) => sum + Math.abs(row[b]) / 2, 0);
      const threshold = band > 0 && side > 0 ? Math.max(minOrder, minLeg, band * side) : minOrder;
      if (!belowThreshold(current, wOut, b, threshold)) continue;
      for (let a = 0; a < A; a++) banded[a][b] = current[a][b];
      reverted = true;
    }
    if (reverted && requiredOf(banded) <= limit + 1e-6 && grossOf(banded) <= Math.max(grossCap, grossOf(wOut)) + 1e-6) for (let a = 0; a < A; a++) wOut[a] = banded[a];
  }
  // 去掉小腿可能去掉了对冲。模拟成交还会扣费（含平旧仓），按扣费后的权益复核两条上限。
  const fees = new Array<number>(A);
  function fitsBudget(): boolean {
    for (let a = 0; a < A; a++) fees[a] = wOut[a].reduce((sum, value, b) =>
      sum + Math.abs(value - current[a][b]) * (input.execution?.priceRatios[a][b] ?? 1) * accounts[a].costRate, 0);
    const remaining = capital - (input.execution ? fees.reduce((sum, fee) => sum + fee, 0) : 0);
    const prior = before > budget && before <= remaining * (1 - input.reserve / 2) ? before : 0;
    const riskLimit = input.execution ? Math.max(remaining * (1 - input.reserve), prior) : limit;
    const grossLimit = input.execution ? remaining * input.maxGross : Infinity;
    return remaining > 0 && requiredOf(wOut) <= riskLimit + 1e-6 && grossOf(wOut) <= grossLimit + 1e-6;
  }
  if (!fitsBudget()) {
    // 冻结仓占用不随比例变化，不能用组合总额之比缩仓。每次从原目标重算，只缩可交易仓。
    const target = wOut.map(row => row.slice());
    const fitsScale = (scale: number): boolean => {
      for (let a = 0; a < A; a++) for (let b = 0; b < B; b++) if (!kept(b)) wOut[a][b] = target[a][b] * scale;
      trimLegs();
      return fitsBudget();
    };
    // 反手全量可能付不起费用，缩到零也可能失去冻结仓的对冲。先找可行比例，再向上二分。
    let low = 0, high = 1;
    if (!fitsScale(0)) {
      for (let i = 31; i > 0; i--) {
        if (fitsScale(i / 32)) { low = i / 32; break; }
        high = i / 32;
      }
      if (low === 0) throw new InfeasibleBudgetError('模拟成交扣费后无法满足风险预算或总名义上限，本轮保留原账本');
    }
    for (let i = 0; i < 40; i++) {
      const mid = (low + high) / 2;
      if (fitsScale(mid)) low = mid;
      else high = mid;
    }
    fitsScale(low); // 最后一次试探可能不可行，恢复已复核的仓位及其费用。
  }
  const finalRisk = wOut.map((row, a) => accountRisk(row, accounts[a], cov, sigmas));
  let income = 0, cost = 0;
  for (let a = 0; a < A; a++) for (let b = 0; b < B; b++) {
    if (wOut[a][b] === 0) continue;
    income += -wOut[a][b] * (apr[a][b] ?? 0) * hz;
    cost += accounts[a].costRate * 2 * increase(wOut[a][b], current[a][b]);
  }
  return { w: wOut, risk: finalRisk, income, cost, fees, required: finalRisk.reduce((sum, item) => sum + item.required, 0), lambda };
}

/** 把本金分给各账户：先给够所需资金，余下的按所需资金的比例分；没有仓位时全部放在第一个账户。 */
export function allocate(risk: readonly AccountRisk[], capital: number): number[] {
  const required = risk.reduce((sum, item) => sum + item.required, 0);
  if (required <= 0) return risk.map((_, index) => index === 0 ? capital : 0);
  return risk.map(item => item.required * capital / required);
}
