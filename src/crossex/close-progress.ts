import { Exact, progressVerdict, settledReport, shortCloseAverage, tradeAmountConflict } from './evidence-facts.ts';
import type { Ledger } from './ledger.ts';
import type { StopFailure } from './stop-trace.ts';
import type { Order } from './types.ts';

type Fragment = { qty: string; price: string; at: number };
type Veto = NonNullable<Ledger['hedgeVeto']>;

// 仅供人工只减停止。用完整毫秒分组独立确定分段，既不互换同价成交也不在组内挑选。
// 本地预筛和两轮全量原号读取各算一次。原来的累计额、数量及所有逐笔仍须逐项相符。
export function closeSegment(order: Order, rows: Fragment[], veto: Veto) {
  const { text, id, filled } = order;
  const prices = veto.progressAverages?.[text], amounts = veto.progressAmounts?.[text];
  const checks = veto.averageChecks?.[text], proofs = veto.progressProofs?.[text];
  if (!id || !order.terminal || order.status !== 'FILLED' || order.qty !== filled || !order.executedAmount ||
      !prices || !amounts || Object.keys(prices).length !== 1 || Object.keys(amounts).length !== 1 ||
      Object.keys(checks ?? {}).length) return;
  const [size] = Object.keys(prices), average = prices[size], amount = amounts[size];
  if (!amount || !average) return;
  const exact = shortCloseAverage(order, size, average, amount);
  if (!exact) return;
  const source = proofs?.[size];
  if (proofs && (!source || Object.keys(proofs).length !== 1 || source.id !== id ||
      source.average !== average || source.amount !== amount)) return;
  const report = settledReport(order, veto);
  let qty = new Exact(0), cost = new Exact(0), boundary = false;
  const sorted = [...rows].sort((a, b) => a.at - b.at);
  for (const [i, t] of sorted.entries()) {
    if (!Number.isSafeInteger(t.at) || t.at <= 0 || !new Exact(t.qty).gt(0) || !new Exact(t.price).gt(0) ||
        !new Exact(t.price).mod(order.fillTick!).isZero()) return;
    qty = qty.plus(t.qty);
    cost = cost.plus(new Exact(t.qty).times(t.price));
    if (qty.eq(size) && cost.eq(amount) && sorted[i + 1]?.at > t.at) boundary = true;
  }
  if (!boundary || !qty.eq(filled) || !cost.eq(order.executedAmount) || tradeAmountConflict(report, {}) ||
      progressVerdict(report, rows, prices, amounts, checks) !== 'conflict' ||
      progressVerdict(report, rows, { [size]: exact }, amounts, checks)) return;
  return { text, id, size, amount, average, exact, source: !!source };
}

export type CloseSegment = NonNullable<ReturnType<typeof closeSegment>>;

// 旧版能在本批首轮对冲分段处拒绝，说明当时已通过原号、逐笔、终额和首腿检查。
// 只用来排除其他硬冲突。缺记录、别批或其他环节的拒绝，均不能用新一轮干净回报覆盖。
export function priorSegmentFailure(failure: StopFailure | undefined, order: Order, count: number) {
  const f = failure?.priorProgress ?? failure;
  if (f?.round === 1 && f.leg === 'hedge' && f.check === 'progress' && !f.readFailure &&
      Number.isSafeInteger(f.at) && f.at >= order.at && f.matched === count &&
      f.matchedQty === order.filled && f.matchedAmount === order.executedAmount) return f;
}
