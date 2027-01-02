import type Decimal from '../vendor/decimal.mjs';
import { D } from './guards.ts';
import { Exact, forcedPrefix } from './fill-progress.ts';
import type { Ledger, PendingEvidence } from './ledger.ts';
import { sameOrderContract } from './order-contract.ts';
import { iocBatch, isGenericBatchOrder, isGenericFirstText, isMarketOrder } from './order-identity.ts';
import { BN_PEPE_CONTRACT } from './pepe.ts';
import type { Intent, Job, Observation, Order } from './types.ts';

export const MAX_ALIASES = 2048; // Full open orders and two 100-row history pages, plus concurrent pushes.
export const FULL_FILL_TIME_SKEW_MS = 10_000;
export { Exact };

export type PartialReport = NonNullable<PendingEvidence['pendingPartialAmounts']>[string];
export function timedReport(value: PartialReport): value is Exclude<PartialReport, string> {
  return !!value && typeof value === 'object' && typeof value.amount === 'string' &&
    Number.isSafeInteger(value.firstAt) && Number.isSafeInteger(value.lastAt) && value.firstAt <= value.lastAt;
}

type HedgeTerminal = NonNullable<Observation['hedgeTerminal']>;
type FillReport = { filled?: string; average?: string | null; executedAmount?: string | null;
  preciseAverage?: string; averageChecks?: readonly string[] };
export function inconsistentTerminal(a: HedgeTerminal, b: FillReport & { status: string }) {
  return a.status !== b.status || (a.filled != null && b.filled != null && !new D(a.filled).eq(b.filled)) ||
    (a.average != null && b.average != null && conflictingAverages(a.average, b.average)) ||
    (a.executedAmount !== undefined && b.executedAmount !== undefined &&
      (a.executedAmount === null || b.executedAmount === null || !new Exact(a.executedAmount).eq(b.executedAmount)));
}

export function sumObservedTrades(trades: PendingEvidence['pendingTrades']) {
  return Object.values(trades).reduce((sum, trade) => sum.plus(trade.filled ?? '0'), new Exact(0));
}

// 只接受能由逐笔原值四舍五入或截断得到的回报。至少核对 8 位小数和 8 位有效数，
// 防止低价合约被固定绝对误差吞掉。回报带更多位时按实际精度核对。
function matchesReported(value: Decimal, reported: string, lowerBound: boolean) {
  const n = new Exact(reported);
  if (lowerBound && value.lt(n)) return true;
  const places = Math.max(8, 7 - n.e, n.dp());
  return n.eq(value) || n.eq(value.toDecimalPlaces(places, Exact.ROUND_HALF_UP)) ||
    n.eq(value.toDecimalPlaces(places, Exact.ROUND_DOWN));
}

// 同一累计量可由不同通道以不同精度回报。只接受一方能按已有规则直接舍入成另一方。
export function conflictingAverages(a: string, b: string) {
  return a !== b && !matchesReported(new Exact(a), b, false) && !matchesReported(new Exact(b), a, false);
}

export function finerAverage(base: string | null | undefined, other: string | null | undefined) {
  return base && other && other !== base && new Exact(other).dp() > new Exact(base).dp() ? other : undefined;
}

// 同量的每个不同精度都须直接相容。协议最多 36 位小数，同一精度的不同数值必定冲突。
export function averageUpdate(averages: PendingEvidence['pendingAverages'], filled?: string, average?: string,
  checks?: string[], size?: number) {
  if (!filled || filled === '0' || !average) return;
  const prior = averages?.[filled];
  if (prior) {
    if (prior === average || checks?.includes(average)) return;
    if (conflictingAverages(prior, average) || checks?.some(value => conflictingAverages(value, average)) ||
        (checks?.length ?? 0) >= 36) return 'conflict' as const;
    const finer = finerAverage(prior, average);
    return { filled, average: finer ?? prior, checks: [...(checks ?? []), finer ? prior : average] };
  } else if (averages && (size ?? Object.keys(averages).length) >= MAX_ALIASES) return 'conflict' as const;
  return { filled, average };
}

type AverageEvidence = Pick<PendingEvidence, 'pendingAverages' | 'pendingAverageChecks' |
  'pendingOrderFill' | 'pendingOrderAvg'> & { invalid?: boolean };

function terminalQuantity(terminal: HedgeTerminal | undefined, qty: string) {
  return terminal?.filled ?? (terminal?.status === 'FILLED' ? qty : undefined);
}

// orderAvg 已与本行显式累计量绑定。终态均价只能用终态自身的量或满成委托量，
// 不能与 observation.filled 中可能来自末笔的下限拼接。
function cumulativeAverage(row: Observation, qty: string) {
  const terminal = row.hedgeTerminal;
  const filled = terminalQuantity(terminal, qty);
  if (terminal?.average && filled && filled !== '0') return { filled, average: terminal.average };
  if (row.orderAvg && row.filled && row.filled !== '0') return { filled: row.filled, average: row.orderAvg };
}

// 原号核清、旧库恢复与直接结清使用同一组反证。按需复制，重复回声不新增写盘。
export function averageEvidence(current: PendingEvidence, qty: string) {
  const prices: AverageEvidence = { pendingAverages: current.pendingAverages, pendingAverageChecks: current.pendingAverageChecks };
  let count: number | undefined;
  function record(row: Observation) {
    const pair = cumulativeAverage(row, qty);
    if (!pair) return;
    const { filled, average } = pair;
    const update = averageUpdate(prices.pendingAverages, filled, average, prices.pendingAverageChecks?.[filled], count);
    if (update === 'conflict') return 'conflict';
    if (!update) return;
    if (prices.pendingAverages === current.pendingAverages) prices.pendingAverages = { ...current.pendingAverages };
    const averages = prices.pendingAverages!;
    if (!averages[filled]) count = (count ?? Object.keys(averages).length) + 1;
    averages[filled] = update.average;
    if (update.checks) {
      if (prices.pendingAverageChecks === current.pendingAverageChecks) prices.pendingAverageChecks = { ...current.pendingAverageChecks };
      prices.pendingAverageChecks![filled] = update.checks;
    }
  }
  // 旧版带时标的分段金额严格等于本行累计量乘均价。纯字符串也可能来自独立金额，
  // 不能倒推出均价。只恢复能在协议精度内精确还原的值，不补委托时标或跨时钟证明。
  if (!current.pendingAverages && current.pendingPartialAmounts) {
    for (const [size, report] of Object.entries(current.pendingPartialAmounts)) {
      if (!timedReport(report) || report.firstAt <= 0 || report.lastAt > current.pendingUpdate ||
          !/^\d{1,30}(?:\.\d{1,36})?$/.test(size) || !/^\d{1,60}(?:\.\d{1,72})?$/.test(report.amount)) continue;
      const filled = new Exact(size);
      if (!filled.gt(0) || filled.toFixed() !== size || filled.gt(current.pendingFill)) continue;
      const price = new Exact(report.amount).div(filled);
      if (!price.gt(0) || price.e >= 30 || price.dp() > 36 || !price.times(filled).eq(report.amount)) continue;
      if (record({ filled: size, orderAvg: price.toFixed() })) { prices.invalid = true; break; }
    }
  }
  // 已有明细表也不能略过旧终态。其均价可能独立留存在表外，补金额时还可能被覆盖。
  if (record({ filled: current.pendingOrderFill, orderAvg: current.pendingOrderAvg ?? undefined }) ||
      record({ hedgeTerminal: current.pendingHedgeTerminal })) prices.invalid = true;
  return { prices, record };
}

export function reportAverages(order: FillReport, evidence: AverageEvidence) {
  if (!order.filled) return {};
  const prior = evidence.pendingAverages?.[order.filled] ??
    (evidence.pendingOrderFill === order.filled ? evidence.pendingOrderAvg : undefined);
  const preciseAverage = finerAverage(order.average, prior);
  const checks = evidence.pendingAverageChecks?.[order.filled];
  // 直接结算时原号查单不一定已回放到观察表，也须保留比本次查单更粗的约束。
  const averageChecks = prior && !preciseAverage && prior !== order.average ? [...(checks ?? []), prior] : checks;
  return { preciseAverage, averageChecks };
}

export function terminalAmountConflict(terminal: NonNullable<PendingEvidence['pendingHedgeTerminal']>, intent: Intent, prices: AverageEvidence,
  trades: PendingEvidence['pendingTrades'], amounts?: PendingEvidence['pendingPepeAmounts'],
  progressProofs?: PendingEvidence['pendingProgressProofs']) {
  const report = { ...intent, ...terminal, filled: terminalQuantity(terminal, intent.qty),
    independentAmount: !!terminal.pepeOrderId, id: terminal.pepeOrderId, progressProofs };
  return tradeAmountConflict({ ...report, ...reportAverages(report, prices) }, trades) ||
    completeProgressConflict(report, trades, prices.pendingAverages, amounts, prices.pendingAverageChecks);
}

function contradictsAverage({ filled, average }: Order, prices: AverageEvidence) {
  if (prices.invalid) return true;
  if (!average) return false;
  const prior = prices.pendingAverages?.[filled];
  return (prior && conflictingAverages(average, prior)) ||
    prices.pendingAverageChecks?.[filled]?.some(value => conflictingAverages(average, value));
}

type ExecutionReport = FillReport & { strictAmount?: boolean; independentAmount?: boolean;
  id?: string; progressProofs?: PendingEvidence['pendingProgressProofs'] } &
  Partial<Pick<Order, 'text' | 'status' | 'venue' | 'symbol' | 'qty' | 'orderType' | 'tif' | 'fillTick' | 'side' | 'price' | 'reduceOnly'>>;

// CrossEx 的 executed_qty 是本合约基础量，executed_amount 是本合约计价额。
// 价格步长仅限定可验证的最低精度，不把均价当作委托价取整。旧 1000PEPE
// 市价原号另保留已证实的六、七位协议边界，不外推到同名币或其他委托。
function legacyScale(r: ExecutionReport) {
  return r.venue === 'BINANCE' && r.symbol === BN_PEPE_CONTRACT && r.orderType === 'MARKET' &&
    r.tif === 'IOC' && r.text?.startsWith('cx-i-') && !!iocBatch(r.text) &&
    r.status === 'FILLED' && !!r.filled && r.filled === r.qty;
}

export function tickPlaces(tick?: string) {
  if (!tick || !/^\d{1,30}(?:\.\d{1,36})?$/.test(tick)) return;
  const n = new Exact(tick);
  if (n.gt(0)) return n.dp();
}

export function independentPrice(report: ExecutionReport) {
  if (report.independentAmount === false || !report.average || !report.executedAmount || !report.filled ||
      !report.qty || !new Exact(report.filled).gt(0) || new Exact(report.filled).gt(report.qty) ||
      (report.status === 'FILLED' && report.filled !== report.qty) ||
      (!legacyScale(report) && tickPlaces(report.fillTick) === undefined)) return;
  return new Exact(report.executedAmount).div(report.filled);
}

// 解析器会去尾零。由原额直接计算各允许精度的截短值，不能从显示位数倒推精度。
// 常规的高精度回报仍由 matchesReported 核对。
export function truncation(report: ExecutionReport) {
  const exact = independentPrice(report);
  if (!exact || !report.average || exact.eq(report.average)) return;
  if (legacyScale(report)) {
    if (exact.toDecimalPlaces(7, Exact.ROUND_DOWN).eq(report.average)) return 7;
    if (exact.toDecimalPlaces(6, Exact.ROUND_DOWN).eq(report.average)) return 6;
    return;
  }
  const places = tickPlaces(report.fillTick);
  if (places === undefined) return;
  for (let p = Math.min(36, Math.max(places, 8, 7 - exact.e)); p >= places; p--) {
    if (exact.toDecimalPlaces(p, Exact.ROUND_DOWN).eq(report.average)) return p;
  }
}

// 两种精度各自带同一笔满成金额时，才可用其中一行的均价比较。绝不从一行给另一行补金额。
type AverageReport = FillReport & { status: string };
export function sameFillAverage(intent: Intent, a?: AverageReport, b?: AverageReport) {
  if (!a?.average || !b?.average || a.average === b.average ||
      !a.filled || a.filled !== b.filled || a.filled === '0' || !a.executedAmount || a.executedAmount !== b.executedAmount) return false;
  const cancel = (a.status === 'CANCELLED' && b.status === 'PARTIALLY_FILLED') ||
    (b.status === 'CANCELLED' && a.status === 'PARTIALLY_FILLED');
  if (a.status !== b.status && !(cancel && new Exact(a.filled).lt(intent.qty))) return false;
  const left = truncation({ ...intent, ...a, fillTick: intent.fillTick });
  const right = truncation({ ...intent, ...b, fillTick: intent.fillTick });
  if (left === undefined && right === undefined) return false;
  const exact = new Exact(a.executedAmount).div(a.filled);
  return (left !== undefined || matchesReported(exact, a.average, false)) && (right !== undefined || matchesReported(exact, b.average, false));
}

// 回报已分别按原意图核验。只沿用本单原规格，不能跨单借用累计额。
export function sameCumulative(a: Order, b: Order) {
  if (a.executedAmount && b.executedAmount && !new Exact(a.executedAmount).eq(b.executedAmount)) return false;
  const tick = a.fillTick ?? b.fillTick;
  if (tick && (tradeAmountConflict({ ...a, fillTick: tick }, {}) || tradeAmountConflict({ ...b, fillTick: tick }, {}))) return false;
  if (a.average === b.average || (a.average && b.average && new Exact(a.average).eq(b.average))) return true;
  return a.id === b.id && a.text === b.text && sameOrderContract(a, b) &&
    !(a.fillTick && b.fillTick && a.fillTick !== b.fillTick) && sameFillAverage(a.fillTick ? a : b, a, b);
}

export function comparisonReport(order: Order, current: PendingEvidence): Order & { strictAmount?: true } {
  const prior = current.pendingHedgeTerminal;
  if (current.pendingId !== order.id) return order;
  const proof = current.pendingProgressProofs?.[order.filled];
  if (proof?.id === order.id && sameFillAverage(order, order, {
    status: 'PARTIALLY_FILLED', filled: order.filled, average: proof.average, executedAmount: proof.amount,
  })) return { ...order, average: proof.average, strictAmount: true };
  if (!prior) return order;
  if (prior.pepeOrderId === order.id && prior.average && sameFillAverage(order, prior, order)) {
    return { ...order, average: prior.average, strictAmount: true };
  }
  return prior.strictAmount ? { ...order, strictAmount: true } : order;
}

function truncatedAverage(report: ExecutionReport, amount: Decimal, incomplete: boolean) {
  if (truncation(report) === undefined || !report.executedAmount) return false;
  const total = new Exact(report.executedAmount);
  return incomplete ? amount.lt(total) : amount.eq(total);
}

// 已证实的金额只用于否决，无须让省略金额的查单也具备证明截短的资格。
function requiresExactAmount(report: ExecutionReport) {
  if (report.strictAmount) return true;
  // 原始终额无论先后都精确否决。独立性只控制均价截短的证明资格。
  if (!legacyScale(report) && (report.independentAmount === false || tickPlaces(report.fillTick) !== undefined)) return true;
  const exact = independentPrice(report);
  return !!(exact && report.average && ((exact.dp() > 7 && exact.eq(report.average)) || truncation(report)));
}

// 输入已经按原单、成交号隔离去重。数量和价格都用本合约的交易单位，
// 不套配对乘数或计价币汇率。仅作否决，不从逐笔补写订单均价或新增成交。
export function tradeAmountConflict(report: ExecutionReport, trades: PendingEvidence['pendingTrades']) {
  if (!report.filled) return false;
  const proof = independentPrice(report);
  const scaled = proof && !legacyScale(report) && report.average;
  // 逐笔尚未到齐时，同一行内的量、价、额也不能互相否定。
  if (scaled && (!matchesReported(proof, scaled, false) && truncation(report) === undefined ||
      report.price && (report.side === 'BUY' ? proof.gt(report.price) : proof.lt(report.price)))) return true;
  const checkGrid = !legacyScale(report) && tickPlaces(report.fillTick) !== undefined;
  const qty = sumObservedTrades(trades);
  if (qty.gt(report.filled)) return true;
  if (qty.isZero()) return false;
  let incomplete = qty.lt(report.filled);
  let amount = new Exact(0);
  for (const trade of Object.values(trades)) {
    if (!trade.filled || trade.filled === '0') continue;
    if (!trade.tradePrice) { incomplete = true; continue; }
    if (checkGrid && report.fillTick) {
      const px = new Exact(trade.tradePrice);
      if (!px.gt(0) || !px.mod(report.fillTick).isZero() ||
          (report.price && (report.side === 'BUY' ? px.gt(report.price) : px.lt(report.price)))) return true;
    }
    amount = amount.plus(new Exact(trade.filled).times(trade.tradePrice));
  }
  // 缺量或缺价时，已知金额只是下限。即使余量按零价计仍超过回报的合法舍入区间才否决。
  const average = amount.div(report.filled);
  // 精确均价先到时也不放宽逐笔金额，避免按常规舍入吞掉与六、七位回声共享的金额差异。
  if (report.executedAmount && requiresExactAmount(report) &&
      (incomplete ? amount.gte(report.executedAmount) : !amount.eq(report.executedAmount))) return true;
  return (!incomplete && (report.average === null || report.executedAmount === null)) ||
    (report.average != null && !matchesReported(average, report.average, incomplete) &&
      !truncatedAverage(report, amount, incomplete)) ||
    (report.preciseAverage !== undefined && !matchesReported(average, report.preciseAverage, incomplete)) ||
    !!report.averageChecks?.some(value => !matchesReported(average, value, incomplete)) ||
    (report.executedAmount != null && !matchesReported(amount, report.executedAmount, incomplete));
}

type Fragment = { qty: string; price: string; at: number };
type Prices = Record<string, string>;
type Amounts = Record<string, string | null>;
type Checks = Record<string, string[]>;

function closeMarketProgress(report: ExecutionReport) {
  return report.reduceOnly && report.orderType === 'MARKET' && report.tif === 'IOC' &&
    report.text?.startsWith('cx-i-') && !!iocBatch(report.text) && tickPlaces(report.fillTick) !== undefined;
}

// 这类分段可能只给四位均价。只标记可复算的形状，绝不据此认定成交或跳过全量核验。
export function shortCloseAverage(intent: Intent, filled: string, average: string, amount: string) {
  if (!closeMarketProgress(intent) || intent.venue !== 'BINANCE' || intent.symbol !== 'BINANCE_FUTURE_MAGMA_USDT' ||
      intent.side !== 'BUY' || !new Exact(intent.fillTick!).eq('0.00001') || !new Exact(filled).gt(0) ||
      !new Exact(filled).lt(intent.qty) || !new Exact(average).gt(0)) return;
  const exact = new Exact(amount).div(filled);
  if (exact.toDecimalPlaces(4, Exact.ROUND_DOWN).eq(average) && !exact.toDecimalPlaces(5, Exact.ROUND_DOWN).eq(average)) {
    return exact.toFixed();
  }
}

// 金额去重和来源去重互相独立。只从本组同号的完整原始行取证明，不从累计表拼接字段。
export function progressSource(intent: Intent, id: string | null, row: Observation, duplicate: boolean) {
  const part = row.progressAmount;
  if (!id || row.orderId !== id || row.vetoId || row.conflict || row.identityConflict || row.partialUnsafe ||
      row.hedgeTerminal || row.tradeId || !row.at || !Number.isSafeInteger(row.at) || row.at < 0 ||
      !intent.fillTick || !part?.partial || !part.amount || !row.orderAvg || row.filled !== part.filled ||
      !new Exact(part.filled).gt(0) || !new Exact(part.filled).lt(intent.qty) ||
      (duplicate && !closeMarketProgress(intent))) return;
  return { id, average: row.orderAvg, amount: part.amount };
}

// 按原单时间和不可拆分的成交数量证明每个累计量。多个分段必须嵌套。
// 歧义不是错价。继续检查其余可核段，防止一处缺证掩盖另一处反证。
export function progressVerdict(report: ExecutionReport, rows: Fragment[],
  prices: Prices = {}, amounts: Amounts = {}, checks: Checks = {}) {
  const targets = [...new Set([...Object.keys(prices), ...Object.keys(amounts), ...Object.keys(checks)])];
  if (!targets.length) return;
  if (amountSequenceConflict(report, amounts)) return 'conflict';
  if (!report.filled || !report.executedAmount) return 'missing';
  if (targets.some(q => !/^\d{1,30}(?:\.\d{1,36})?$/.test(q) || new Exact(q).toFixed() !== q ||
      !new Exact(q).gt(0) || new Exact(q).gt(report.filled!))) return 'missing';
  const sorted = [...rows].sort((a, b) => a.at - b.at);
  const total = new Exact(report.executedAmount);
  let missing = false, previous: Set<Fragment> | undefined;
  for (const filled of targets.sort((a, b) => new Exact(a).cmp(b))) {
    const explicit = amounts[filled];
    if (explicit === null) return 'conflict';
    if (filled === report.filled) {
      if (explicit !== undefined && !total.eq(explicit)) return 'conflict';
      continue;
    }
    // 同户反证也会进入金额表。只有本组同一受理号的独立分段回报才允许互换。
    const proof = report.progressProofs?.[filled];
    const interchangeable = explicit && prices[filled] && report.id && proof?.id === report.id &&
      proof.amount === explicit && proof.average === prices[filled] &&
      report.status === 'FILLED' && report.qty === report.filled && closeMarketProgress(report);
    const selected = forcedPrefix(sorted, filled, interchangeable ? (a, b) => a.price === b.price : undefined);
    if (!selected) { missing = true; continue; }
    if (previous) for (const t of previous) if (!selected.has(t)) missing = true;
    previous = selected;
    let amount = new Exact(0), rest = new Exact(0);
    for (const t of sorted) {
      const value = new Exact(t.qty).mul(t.price);
      if (selected.has(t)) amount = amount.plus(value);
      else rest = rest.plus(value);
    }
    if (!total.minus(rest).eq(amount) || (explicit !== undefined && !amount.eq(explicit))) return 'conflict';
    const average = prices[filled], unit = amount.div(filled);
    if (checks[filled]?.some(value => !matchesReported(unit, value, false))) return 'conflict';
    if (!average) {
      if (checks[filled] || explicit === undefined) missing = true;
      continue;
    }
    if (matchesReported(unit, average, false)) continue;
    if (legacyScale(report) && truncation(report) === 6) {
      if (!unit.toDecimalPlaces(7, Exact.ROUND_DOWN).eq(average) &&
          !unit.toDecimalPlaces(6, Exact.ROUND_DOWN).eq(average)) return 'conflict';
    } else if (truncation({ ...report, status: 'PARTIALLY_FILLED', filled, average,
      executedAmount: amount.toFixed() }) === undefined) return 'conflict';
  }
  if (missing) return 'missing';
}

// 仅把同一原单各行显式报告的累计额作为反证。终额缺失时仍检查各段，
// 不按到达顺序比较，也不从均价、配对乘数、逐笔或别的订单补造金额。
export function amountSequenceConflict(report: ExecutionReport, amounts?: Amounts, next?: Observation['progressAmount']) {
  if (!amounts && !next) return false;
  const points = Object.entries(amounts ?? {});
  if (next) points.push([next.filled, next.amount]);
  if (report.filled && report.executedAmount !== undefined) points.push([report.filled, report.executedAmount]);
  const cap = report.filled ?? report.qty;
  if (points.some(([size, total]) => total == null || !/^\d{1,30}(?:\.\d{1,36})?$/.test(size) ||
      !/^\d{1,30}(?:\.\d{1,36})?$/.test(total))) return true;
  let qty = new Exact(0), amount = new Exact(0);
  for (const [size, total] of points.sort(([x], [y]) => new Exact(x).cmp(y))) {
    if (!total || (cap && new Exact(size).gt(cap))) return true;
    const delta = new Exact(size).minus(qty), cost = new Exact(total).minus(amount);
    if (delta.isZero() ? !cost.isZero() : !cost.gt(0)) return true;
    if (report.price && (report.side === 'BUY' ? cost.gt(delta.mul(report.price)) :
        report.side === 'SELL' && cost.lt(delta.mul(report.price)))) return true;
    if (report.fillTick && tickPlaces(report.fillTick) !== undefined && cost.lt(delta.mul(report.fillTick))) return true;
    qty = new Exact(size);
    amount = new Exact(total);
  }
  return false;
}

function completeProgressConflict(report: ExecutionReport, trades: PendingEvidence['pendingTrades'],
  prices?: Prices, amounts?: Amounts, checks?: Checks, onMissing?: () => void) {
  if (amountSequenceConflict(report, amounts)) return true;
  if (!report.fillTick || !report.filled || !report.executedAmount ||
      ![prices, amounts, checks].some(map => map && Object.keys(map).some(q => q !== report.filled)) ||
      !sumObservedTrades(trades).eq(report.filled)) return false;
  const rows: Fragment[] = [];
  for (const t of Object.values(trades)) {
    if (!t.at || !t.filled || !t.tradePrice) return false;
    rows.push({ qty: t.filled, price: t.tradePrice, at: t.at });
  }
  const result = progressVerdict(report, rows, prices, amounts, checks);
  if (result === 'missing' && onMissing) { onMissing(); return false; }
  return result !== undefined;
}

export function settledReport(order: Order, veto: Ledger['hedgeVeto']) {
  return { ...order, executedAmount: order.executedAmount ?? veto?.amounts?.[order.text],
    progressProofs: veto?.progressProofs?.[order.text],
    independentAmount: !!order.executedAmount,
    strictAmount: veto?.strictAmounts?.[order.text],
    preciseAverage: veto?.preciseAverages?.[order.text], averageChecks: veto?.averageChecks?.[order.text]?.[order.filled] };
}

// 别组的同账户回报只提供反证，不能绑定本单受理号或授予缩量、跨时钟结算资格。
export function peerVeto({ orderId, routerOutcome, verifiedTrade: _proof, ...fact }: Observation): Observation {
  return {
    ...fact, ...(orderId && { vetoId: orderId }),
    ...(routerOutcome === 'other' && { routerOutcome }),
  };
}

export function hasSubmissionEvidence(current: PendingEvidence): boolean {
  return !!(current.orderEvidence || current.pendingId || current.pendingPositive ||
    current.pendingIdentityConflict || current.pendingConflict);
}

// 已明确否决的原始行仍须随争议事务保留，不覆盖旧值，也不写入可授权的证明表。
export function retainRejectedSegment(veto: NonNullable<Ledger['hedgeVeto']>, order: Order, fact?: Observation) {
  const part = fact?.progressAmount;
  if (!part || !fact || fact.tradeId || fact.identityConflict || fact.vetoId || fact.orderId !== order.id ||
      part.filled !== fact.filled || !new Exact(part.filled).gt(0) || !new Exact(part.filled).lt(order.filled)) return;
  const amounts = (veto.progressAmounts ??= {})[order.text] ??= {};
  const prices = (veto.progressAverages ??= {})[order.text] ??= {};
  if (amounts[part.filled] === undefined && Object.keys(amounts).length < MAX_ALIASES) amounts[part.filled] = part.amount;
  if (fact.orderAvg && prices[part.filled] === undefined && Object.keys(prices).length < MAX_ALIASES) prices[part.filled] = fact.orderAvg;
}

export function retainProgress(veto: NonNullable<Ledger['hedgeVeto']>, order: Order,
  verdict: Exclude<ReturnType<typeof lateEvidence>, boolean>) {
  const { progress, progressAmount, progressProof } = verdict;
  if (progressProof && progressAmount) ((veto.progressProofs ??= {})[order.text] ??= {})[progressAmount.filled] = progressProof;
  if (progress) ((veto.progressAverages ??= {})[order.text] ??= {})[progress.filled] = progress.average;
  if (progressAmount) ((veto.progressAmounts ??= {})[order.text] ??= {})[progressAmount.filled] = progressAmount.amount;
  const checks = progress?.checks ?? verdict.averageChecks;
  if (checks) ((veto.averageChecks ??= {})[order.text] ??= {})[progress?.filled ?? order.filled] = checks;
}

type LateUpdate = {
  batchId: string; executedAmount?: string | null; preciseAverage?: string; averageChecks?: string[];
  strictAmount?: true; legacyAverages?: string[]; missingProgress?: true;
  progress?: Exclude<ReturnType<typeof averageUpdate>, 'conflict'>;
  progressAmount?: Observation['progressAmount'];
  progressProof?: NonNullable<PendingEvidence['pendingProgressProofs']>[string];
} & ({ key: string; next: PendingEvidence['pendingTrades'][string] } | { key?: undefined; next?: undefined });

// 同批已结单的回声只能否决或补全去重记录，不重新记账。返回 true 代表冲突，
// false 代表无需动作，新的逐笔事实交给账本在原批次内保存。
export function lateEvidence(
  order: Order, fact: Observation, state: unknown, trade: boolean,
  batch: Job['genericRepair'], hedgeVeto: Ledger['hedgeVeto'], deferLegacyPrice = false, manualReview = false,
): boolean | LateUpdate {
  const first = isGenericFirstText(order.text) || hedgeVeto?.koruGate?.text === order.text;
  const filled = new D(order.filled);
  const prior = hedgeVeto?.trades?.[order.text] ?? {};
  const batchId = batch?.batch ?? hedgeVeto?.batch;
  const report = settledReport(order, hedgeVeto);
  // 已争议的旧单没有当时的价格步长。附加证据只保留，不能由此解锁。
  let missingProgress: true | undefined;
  const missing = () => { missingProgress = true; };
  function contradicts(rows: PendingEvidence['pendingTrades']) {
    if (!deferLegacyPrice) return tradeAmountConflict(report, rows) ||
      !manualReview && completeProgressConflict(report, rows, hedgeVeto?.progressAverages?.[order.text],
        hedgeVeto?.progressAmounts?.[order.text], hedgeVeto?.averageChecks?.[order.text], missing);
    return tradeAmountConflict({ ...report, average: undefined, strictAmount: true }, rows);
  }
  if ((fact.positive && filled.isZero()) || (fact.filled && filled.lt(fact.filled))) return true;
  if (!trade) {
    if (fact.routerOutcome === 'other' && batch?.routerRejects?.some(r => r.text === order.text)) return true;
    // 同号终态带相同的独立金额时，可直接从原金额证实更精确的均价。不得用缺项回声改写结算。
    const echo = fact.hedgeTerminal;
    const segment = fact.progressAmount;
    const amounts = hedgeVeto?.progressAmounts?.[order.text];
    const updated = report.executedAmount === undefined && echo?.executedAmount !== undefined
      ? { ...report, executedAmount: echo.executedAmount } : report;
    if (amountSequenceConflict(updated, amounts, segment)) return true;
    if (echo && echo.executedAmount != null && echo.filled && echo.average && order.fillTick &&
        tradeAmountConflict({ ...order, ...echo, independentAmount: true }, {})) return true;
    if (updated !== report && (tradeAmountConflict({ ...updated, strictAmount: true }, prior) ||
        completeProgressConflict(updated, prior, hedgeVeto?.progressAverages?.[order.text], amounts,
          hedgeVeto?.averageChecks?.[order.text], missing))) return true;
    if (segment?.amount && order.fillTick && fact.orderAvg && segment.filled === fact.filled &&
        tradeAmountConflict({ ...order, status: 'PARTIALLY_FILLED', filled: segment.filled,
          average: fact.orderAvg, executedAmount: segment.amount }, {})) {
      // 人工读取可能再次收到原分段。只允许完全相同的同号原行继续交给本轮全量逐笔复算。
      if (!manualReview || amounts?.[segment.filled] !== segment.amount || !fact.at || fact.at > order.at ||
          hedgeVeto?.progressAverages?.[order.text]?.[segment.filled] !== fact.orderAvg ||
          !progressSource(order, order.id, fact, true) ||
          !shortCloseAverage(order, segment.filled, fact.orderAvg, segment.amount)) return true;
    }
    if (order.status === 'CANCELLED' && state === 'PARTIALLY_FILLED' && !echo && segment?.partial &&
        !fact.partialUnsafe && !fact.vetoId && fact.orderId === order.id && fact.at && fact.at <= order.at &&
        fact.filled === segment.filled && sameFillAverage(order, order, { status: state,
          filled: segment.filled, average: fact.orderAvg, executedAmount: segment.amount })) return contradicts(prior);
    if (deferLegacyPrice && batchId && fact.orderId === order.id && !fact.vetoId && echo?.status === 'FILLED' &&
        order.status === echo.status && echo.filled === order.filled && echo.average && echo.executedAmount &&
        order.executedAmount === echo.executedAmount) {
      if (contradicts(prior)) return true;
      const saved = hedgeVeto?.legacyAverages?.[order.text] ?? [];
      if (echo.average === order.average || saved.includes(echo.average)) return false;
      if (saved.length >= 36) return true;
      return { batchId, legacyAverages: [...saved, echo.average] };
    }
    if (fact.orderId === order.id && !fact.vetoId && echo && sameFillAverage(order, order, echo)) {
      if (tradeAmountConflict(report, prior) || tradeAmountConflict({ ...report, ...echo }, prior)) return true;
      if (batchId && !requiresExactAmount(report) &&
          (!sumObservedTrades(prior).eq(order.filled) || Object.values(prior).some(t => !t.tradePrice))) {
        return { batchId, strictAmount: true as const };
      }
      return false;
    }
    // 解析后的 KORU 回报不投影终态。相同正累计量的均价仍是独立反证，不要求附带累计金额。
    if (fact.hedgeTerminal && inconsistentTerminal(fact.hedgeTerminal, report)) return true;
    const pair = cumulativeAverage(fact, order.qty);
    const avg = pair && filled.eq(pair.filled) ? pair.average : undefined;
    if (avg && order.average && (conflictingAverages(avg, order.average) ||
        (report.preciseAverage && conflictingAverages(avg, report.preciseAverage)))) return true;
    const terminal = avg && order.average && avg !== order.average
      ? averageUpdate({ [order.filled]: report.preciseAverage ?? order.average }, order.filled, avg, report.averageChecks)
      : undefined;
    if (terminal === 'conflict') return true;
    if (avg || fact.hedgeTerminal) {
      const averageChecks = avg && avg !== order.average ? [...(report.averageChecks ?? []), avg] : report.averageChecks;
      if (tradeAmountConflict({ ...report, ...fact.hedgeTerminal, filled: order.filled, average: deferLegacyPrice ? undefined : order.average,
          averageChecks, strictAmount: deferLegacyPrice || report.strictAmount }, prior)) return true;
    }
    if ((!first || state) && fact.at && fact.at > order.at && state !== order.status) return true;
    const existing = pair && hedgeVeto?.progressProofs?.[order.text]?.[pair.filled];
    const ownSegment = pair && segment?.partial && !fact.partialUnsafe && !fact.vetoId && fact.orderId === order.id &&
      segment.amount && segment.filled === pair.filled && filled.gt(pair.filled);
    const sameSegment = ownSegment && existing && existing.id === order.id && sameFillAverage(order,
      { status: 'PARTIALLY_FILLED', filled: pair!.filled, average: existing.average, executedAmount: existing.amount },
      { status: 'PARTIALLY_FILLED', filled: pair!.filled, average: pair!.average, executedAmount: segment!.amount });
    const progress = pair && filled.gt(pair.filled) && !sameSegment
      ? averageUpdate(hedgeVeto?.progressAverages?.[order.text], pair.filled, pair.average,
        hedgeVeto?.averageChecks?.[order.text]?.[pair.filled]) : undefined;
    if (progress === 'conflict') return true;
    let progressAmount: Observation['progressAmount'];
    if (batchId && fact.progressAmount) {
      const p = fact.progressAmount, seen = hedgeVeto?.progressAmounts?.[order.text];
      const previous = seen?.[p.filled];
      if (p.amount === null || (previous !== undefined && previous !== p.amount) ||
          (previous === undefined && seen && Object.keys(seen).length >= MAX_ALIASES)) return true;
      if (previous === undefined) progressAmount = p;
    }
    // 逐笔先到齐时，也要带上本条独立分段的同号证明，不能等下一条回报才生效。
    const duplicate = !progress || !progressAmount;
    const progressProof = ownSegment && !existing && (!duplicate || (order.status === 'FILLED' && order.filled === order.qty)) &&
      Object.keys(hedgeVeto?.progressProofs?.[order.text] ?? {}).length < MAX_ALIASES
      ? progressSource(order, order.id, fact, duplicate) : undefined;
    // 数值未变时仍须交接新证明及对应的量。上面已验证同一分段的显式金额一致。
    if (progressProof) progressAmount ??= segment;
    const candidate = progressProof && progressAmount ? { ...report,
      progressProofs: { ...report.progressProofs, [progressAmount.filled]: progressProof } } : report;
    if ((progress || progressAmount) && !manualReview && !deferLegacyPrice &&
        completeProgressConflict(candidate, prior,
          { ...hedgeVeto?.progressAverages?.[order.text], ...(progress && { [progress.filled]: progress.average }) },
          { ...hedgeVeto?.progressAmounts?.[order.text], ...(progressAmount && { [progressAmount.filled]: progressAmount.amount }) },
          { ...hedgeVeto?.averageChecks?.[order.text], ...(progress?.checks && { [progress.filled]: progress.checks }) }, missing)) return true;
    const executedAmount = report.executedAmount === undefined ? fact.hedgeTerminal?.executedAmount : undefined;
    const preciseAverage = finerAverage(report.preciseAverage ?? order.average, avg);
    if (batchId && (executedAmount !== undefined || terminal || progress || progressAmount)) {
      return { batchId, executedAmount, preciseAverage, progress, progressAmount, progressProof, averageChecks: terminal?.checks, ...(missingProgress && { missingProgress }) };
    }
    return false;
  }
  // 部分撤单只能回放结清前已经核实的同一笔；新编号、缺项或改量改价仍须停发。
  if (order.status === 'CANCELLED' && fact.at === order.at + 1) {
    const old = fact.tradeId && prior['trade-' + fact.tradeId];
    return !old || !fact.verifiedTrade || fact.orderId !== order.id || old.at !== fact.at ||
      old.filled !== fact.filled || !old.tradePrice || old.tradePrice !== fact.tradePrice;
  }
  const skew = order.status === 'FILLED' && filled.eq(order.qty) ? FULL_FILL_TIME_SKEW_MS : 0;
  if (fact.at && fact.at > order.at + skew) return true;
  if (!batchId || !fact.tradeId || (!fact.filled && !fact.tradePrice)) return !first;
  const key = 'trade-' + fact.tradeId;
  const old = prior[key];
  if (old) {
    if ((old.filled && fact.filled && !new D(old.filled).eq(fact.filled)) || (old.at && fact.at && old.at !== fact.at) ||
        (old.tradePrice && fact.tradePrice && !new D(old.tradePrice).eq(fact.tradePrice))) return true;
    if ((old.filled || !fact.filled) && (old.at || !fact.at) &&
        (old.tradePrice || !fact.tradePrice)) return contradicts(prior);
  } else if (Object.keys(prior).length >= MAX_ALIASES) return true;
  const next = { filled: old?.filled ?? fact.filled, at: old?.at ?? fact.at, tradePrice: old?.tradePrice ?? fact.tradePrice };
  if (contradicts({ ...prior, [key]: next })) return true;
  return { batchId, key, next, ...(missingProgress && { missingProgress }) };
}

// 只处理订单时钟比末笔成交早 1 毫秒的交叉回报。逐笔全量重算，仅佐证原号，不产生第二份入账量。
export function partialCancelMatchesTrades(order: Order, current: PendingEvidence, pendingAt: number) {
  order = comparisonReport(order, current);
  if (!order.terminal || order.status !== 'CANCELLED' || !order.average || order.at < pendingAt - 1000 ||
      order.at + 1 !== current.pendingUpdate || current.pendingNonTradeUpdate !== order.at ||
      current.pendingOrderUpdate !== order.at || current.pendingOrderAvg !== order.average ||
      current.pendingOrderFill !== order.filled || current.pendingFill !== order.filled ||
      current.pendingConflict || current.pendingIdentityConflict || current.pendingPartialUnsafe ||
      current.pendingReads) return false;
  const reports = current.pendingPartialAmounts ?? {};
  if (!Object.hasOwn(reports, order.filled)) return false;
  const earliest = pendingAt - 1000;
  let latest = 0, qty = new Exact(0), amount = new Exact(0);
  let checked = 0, previousAt = 0;
  // 一组同毫秒逐笔没有可靠先后，只有整组之前和之后的累计量可验证。不可按到达顺序拆组。
  function checkPrefix(nextAt: number) {
    const key = qty.toFixed();
    if (!Object.hasOwn(reports, key)) return true;
    const report = reports[key];
    const earliestReport = key === order.filled ? latest - 1 : latest;
    if (!timedReport(report) || report.amount !== amount.toFixed() || report.firstAt < earliest ||
        report.firstAt < earliestReport || report.lastAt > nextAt || report.lastAt > order.at ||
        report.firstAt <= previousAt) return false;
    previousAt = report.lastAt;
    checked++;
    return true;
  }
  const trades = Object.entries(current.pendingTrades).sort(([, a], [, b]) => (a.at ?? 0) - (b.at ?? 0));
  for (const [id, trade] of trades) {
    if (trade.verifiedTrade !== true || typeof trade.tradeId !== 'string' || !/^[1-9]\d{0,39}$/.test(trade.tradeId) || id !== 'trade-' + trade.tradeId ||
        trade.orderId !== order.id || !trade.at || !Number.isSafeInteger(trade.at) || trade.at < earliest ||
        typeof trade.filled !== 'string' || typeof trade.tradePrice !== 'string' ||
        !/^\d{1,30}(?:\.\d{1,36})?$/.test(trade.filled) || !/^\d{1,30}(?:\.\d{1,36})?$/.test(trade.tradePrice) ||
        trade.partialUnsafe || trade.conflict || trade.identityConflict) return false;
    if (trade.at !== latest && !checkPrefix(trade.at)) return false;
    const size = new Exact(trade.filled), price = new Exact(trade.tradePrice);
    if (!size.gt(0) || !price.gt(0) || (order.side === 'BUY' ? price.gt(order.price) : price.lt(order.price))) return false;
    latest = trade.at;
    qty = qty.plus(size);
    amount = amount.plus(size.times(price));
  }
  return latest === current.pendingUpdate && checkPrefix(latest) && checked === Object.keys(reports).length &&
    qty.eq(order.filled) && !tradeAmountConflict(order, current.pendingTrades) &&
    (amount.eq(qty.times(order.average)) || truncation(order) !== undefined) &&
    (order.executedAmount === undefined || amount.eq(order.executedAmount));
}

export interface ReportOptions {
  allowConflict?: boolean;
  cancelLaggingOpen?: boolean;
  deferOlderOpen?: boolean;
}

export const REPORT_TIME_ERROR = '回执时间早于已见证据或时间无效';
const TRADE_AMOUNT_ERROR = '逐笔成交与委托数量、均价或累计金额不符';

function reportAmountConflict(order: Order, current: PendingEvidence, prices = averageEvidence(current, order.qty).prices) {
  const executedAmount = order.executedAmount ?? current.pendingHedgeTerminal?.executedAmount;
  return tradeAmountConflict({ ...order, executedAmount, independentAmount: !!order.executedAmount,
    ...reportAverages(order, prices) }, current.pendingTrades) ||
    completeProgressConflict({ ...order, executedAmount, progressProofs: current.pendingProgressProofs },
      current.pendingTrades, prices.pendingAverages, current.pendingPepeAmounts, prices.pendingAverageChecks);
}

// 先独立验证原号、字段和已知下限。时间异常的部分撤单还需要调用方核实
// 可信查单来源、UID 和在途读取，不能单靠逐笔推送放行。
export function reportVerdict(
  order: Order, intent: Intent | null | undefined, current: PendingEvidence | undefined,
  blocked: boolean, opts?: ReportOptions,
) {
  if (intent?.fillTick) order = { ...order, fillTick: intent.fillTick };
  if (current) order = comparisonReport(order, current);
  const allowConflict = Boolean(opts?.allowConflict);
  const market = isMarketOrder(intent);
  const priceOk = !intent ? false : market
    ? intent.price === '' && (order.price === '' || (/^\d{1,30}(?:\.\d{1,36})?$/.test(order.price) && new D(order.price).gte(0)))
    : order.price !== '' && intent.price !== '' && new D(order.price).eq(intent.price);
  const fullFilled = order.status === 'FILLED' && Boolean(intent) && new D(order.filled).eq(intent!.qty);
  const timeOk = Boolean(current) && Number.isSafeInteger(order.at) && (
    order.at >= current!.pendingUpdate ||
    (fullFilled && (allowConflict || current!.pendingUpdate - order.at <= FULL_FILL_TIME_SKEW_MS))
  );
  const checkAverage = intent && (isGenericBatchOrder(intent.text) || intent.text.startsWith('koru-') || !!intent.fillTick);
  const avgConflict = Boolean(current?.pendingOrderUpdate && new D(order.filled).eq(current.pendingOrderFill ?? '0') &&
    current.pendingOrderAvg != null && order.average !== null && (checkAverage
      ? order.filled !== '0' && conflictingAverages(order.average, current.pendingOrderAvg)
      : order.at === current.pendingOrderUpdate && !new D(order.average).eq(current.pendingOrderAvg)));
  const orderRegressed = Boolean(current?.pendingOrderRegressed || (current?.pendingOrderUpdate && Number.isSafeInteger(order.at) && (
    (order.at > current.pendingOrderUpdate && new D(order.filled).lt(current.pendingOrderFill ?? '0')) ||
    (order.at < current.pendingOrderUpdate && new D(order.filled).gt(current.pendingOrderFill ?? '0')) ||
    avgConflict
  )));
  // 只有正在撤余或轮询追赶的非终态可落后于逐笔下限。该回报不记账且不得与已见委托进度倒挂，终态仍做完整校验。
  const lagging = Boolean(opts?.cancelLaggingOpen && !order.terminal && current?.pendingPositive &&
    !orderRegressed && Number.isSafeInteger(order.at) && new D(order.filled).gte(0));
  const mismatch = (detail: string) => ({ detail });
  if (!intent || !current || blocked) return mismatch('缺少意图、证据或账本不可用');
  if (!allowConflict && current.pendingConflict) {
    if (!order.terminal && orderRegressed) return mismatch('已记录证据冲突，委托进度倒退或均价冲突');
    if (!timeOk && isGenericBatchOrder(intent.text)) return mismatch('已记录证据冲突，' + REPORT_TIME_ERROR);
    // 复读不能消除旧冲突。只有同一原号的现有逐笔仍能证明矛盾时才显示具体原因。
    if (checkAverage && order.terminal && !current.pendingIdentityConflict && current.pendingId === order.id &&
        order.text === intent.text && sameOrderContract(order, intent) && reportAmountConflict(order, current)) {
      return mismatch('已记录证据冲突，' + TRADE_AMOUNT_ERROR);
    }
    return mismatch('已记录证据冲突');
  }
  if (order.terminal && current.pendingHedgeTerminal && inconsistentTerminal(current.pendingHedgeTerminal, order)) {
    return mismatch('终态不一致');
  }
  if (!allowConflict && !order.terminal && orderRegressed) return mismatch('委托进度倒退或均价冲突');
  if (order.text !== intent.text || current.pendingId !== order.id) return mismatch('原号或委托编号不一致');
  if (!sameOrderContract(order, intent)) return mismatch('场所或合约不一致');
  if ((order.orderType ?? 'LIMIT') !== (intent.orderType ?? 'LIMIT') || (order.tif ?? 'FOK') !== (intent.tif ?? 'FOK')
    || order.side !== intent.side || order.reduceOnly !== intent.reduceOnly) return mismatch('委托类型、时效、方向或只减标记不一致');
  if (!new D(order.qty).eq(intent.qty) || !priceOk) return mismatch('委托量或限价不一致');
  if (new D(order.filled).gt(intent.qty)) return mismatch('成交超过委托量');
  const { prices } = averageEvidence(current, order.qty);
  if (checkAverage && (avgConflict || contradictsAverage(order, prices))) {
    return { detail: '同一累计成交量的均价冲突', amountConflict: true };
  }
  if (intent.fillTick && order.executedAmount && tradeAmountConflict(order, {})) {
    return { detail: TRADE_AMOUNT_ERROR, amountConflict: true };
  }
  if (!lagging && (!new D(order.filled).gte(current.pendingFill)
    || (current.pendingPositive && !new D(order.filled).gt(0)))) return mismatch('低于已知成交下限');
  if (!lagging && !timeOk) {
    if (!allowConflict && !orderRegressed && order.terminal && order.status === 'CANCELLED') return 'check-cancel' as const;
    // 仅允许轮询者丢弃一帧同号、字段一致的较旧零成活单，不能用于结算或授权重挂。
    if (opts?.deferOlderOpen && !order.terminal && (order.status === 'NEW' || order.status === 'OPEN')
      && !current.pendingPositive && order.filled === '0' && order.average === null && Number.isSafeInteger(order.at)
      && current.pendingUpdate > order.at && current.pendingUpdate - order.at <= 1000) return 'reread' as const;
    return mismatch(REPORT_TIME_ERROR);
  }
  // KORU 快速路径可在终态落盘前先按增量对冲。落后于逐笔、仅供追赶或撤余的活单不记账。
  if ((order.terminal && (isGenericBatchOrder(intent.text) || intent.fillTick)) ||
      (intent.text.startsWith('koru-') && order.filled !== '0' && !lagging)) {
    if (reportAmountConflict(order, current, prices)) return { detail: TRADE_AMOUNT_ERROR, amountConflict: true };
  }
}
