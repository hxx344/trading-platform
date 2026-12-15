// 资金费组合的路径规划（docs/fundingbook.md 第 5 节）：从当前仓位与资金分布走到目标的步骤。顺序是先减仓、
// 再划转、最后加仓：减仓放出保证金，划转把它送到要加仓的账户。第一期只生成步骤，不向任何交易所发单。
export interface PlanLeg { symbol: string; price: number; /** 把名义金额折成数量用的参考价（同一标的各账户相同，数量才配得平）；不给时用 price。 */ ref?: number }
export interface PlanStep {
  kind: 'order' | 'transfer';
  account: string;
  /** 划转的收款账户。 */
  to?: string;
  base?: string;
  symbol?: string;
  side?: 'buy' | 'sell';
  qty?: number;
  price?: number;
  /** 订单的成交金额或划转金额（美元）。 */
  notional: number;
  /** 订单属于减仓（含平仓）。 */
  reduce?: boolean;
  /** 订单把这条腿全部平掉：模拟盘按持仓数量整笔平，不留零头。 */
  close?: boolean;
}
export interface PlanInput {
  accounts: readonly string[];
  bases: readonly string[];
  /** legs[账户][标的]：调仓所需的合约与价格必须齐全。 */
  legs: readonly (readonly (PlanLeg | null)[])[];
  current: readonly (readonly number[])[];
  target: readonly (readonly number[])[];
  equity: readonly number[];
  targetEquity: readonly number[];
  /** 低于所需资金的账户须补足，不能按小额划转跳过。equity 与 targetEquity 均按扣费后口径。 */
  required?: readonly number[];
  minOrder: number;
  minTransfer: number;
}

/** 只容许参考名义金额相加时的浮点误差。 */
export const balanced = (net: number, gross: number): boolean => Math.abs(net) <= 1e-9 + 16 * Number.EPSILON * gross;

/** 小额门槛按整个标的判定。平仓或修正旧净敞口时不跳过。 */
export function belowThreshold(current: readonly (readonly number[])[], target: readonly (readonly number[])[], b: number, minOrder: number): boolean {
  let net = 0, gross = 0;
  for (let a = 0; a < current.length; a++) {
    const from = current[a][b], to = target[a][b];
    if ((to === 0 && from !== 0) || Math.abs(to - from) >= minOrder) return false;
    net += from; gross += Math.abs(from);
  }
  return balanced(net, gross);
}

export function buildPlan(input: PlanInput): PlanStep[] {
  const { accounts, bases, legs, current, target, equity, targetEquity, minOrder, minTransfer } = input;
  const reductions: PlanStep[] = [], increases: PlanStep[] = [];
  for (let b = 0; b < bases.length; b++) {
    if (belowThreshold(current, target, b, minOrder)) continue;
    for (let a = 0; a < accounts.length; a++) {
      const leg = legs[a][b], from = current[a][b], to = target[a][b], delta = to - from;
      if (delta === 0) continue;
      if (!leg || !(leg.price > 0) || !((leg.ref ?? leg.price) > 0)) throw new Error(`缺少 ${bases[b]} 调仓价格`);
      // 模拟盘没有交易所步长，逐腿保留五位有效数字会令一对多的对冲数量失衡。
      const append = (change: number, reduce: boolean, close: boolean) => {
        const qty = Math.abs(change) / (leg.ref ?? leg.price);
        (reduce ? reductions : increases).push({
          kind: 'order', account: accounts[a], base: bases[b], symbol: leg.symbol, side: change > 0 ? 'buy' : 'sell',
          qty, price: leg.price, notional: qty * leg.price, reduce, ...(close ? { close: true } : {}),
        });
      };
      if (from * to < 0) {
        // 反手先释放旧方向保证金，再划转、开新方向。
        append(-from, true, true);
        append(to, false, false);
      } else append(delta, Math.abs(to) < Math.abs(from), to === 0);
    }
  }
  const byNotional = (left: PlanStep, right: PlanStep) => right.notional - left.notional;
  reductions.sort(byNotional); increases.sort(byNotional);

  // 划转：多出资金最多的账户补给缺口最大的账户，直到剩下的差额都小于最小划转额。
  const surplus = accounts.map((_, a) => equity[a] - targetEquity[a]), transfers: PlanStep[] = [];
  for (let guard = 0; guard < accounts.length * accounts.length; guard++) {
    let giver = 0, taker = 0;
    for (let a = 1; a < accounts.length; a++) { if (surplus[a] > surplus[giver]) giver = a; if (surplus[a] < surplus[taker]) taker = a; }
    const amount = Math.min(surplus[giver], -surplus[taker]);
    if (!(amount > 0)) break;
    if (amount < minTransfer && !input.required?.some((need, a) => targetEquity[a] + surplus[a] < need - 1e-8)) break;
    transfers.push({ kind: 'transfer', account: accounts[giver], to: accounts[taker], notional: amount });
    surplus[giver] -= amount; surplus[taker] += amount;
  }
  return [...reductions, ...transfers, ...increases];
}
