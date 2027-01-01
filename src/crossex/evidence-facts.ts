import type Decimal from '../vendor/decimal.mjs';
import { D } from './guards.ts';
import type { Ledger, PendingEvidence } from './ledger.ts';
import { sameOrderContract } from './order-contract.ts';
import { iocBatch, isGenericBatchOrder, isGenericFirstText, isMarketOrder } from './order-identity.ts';
import { BN_PEPE_CONTRACT } from './pepe.ts';
import type { Intent, Job, Observation, Order } from './types.ts';

export const MAX_ALIASES = 2048; // Full open orders and two 100-row history pages, plus concurrent pushes.
export const FULL_FILL_TIME_SKEW_MS = 10_000;
export const Exact = D.clone({ precision: 144 });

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
  trades: PendingEvidence['pendingTrades']) {
  const report = { ...intent, ...terminal, filled: terminalQuantity(terminal, intent.qty),
    independentAmount: !!terminal.pepeOrderId };
  return tradeAmountConflict({ ...report, ...reportAverages(report, prices) }, trades);
}

function contradictsAverage({ filled, average }: Order, prices: AverageEvidence) {
  if (prices.invalid) return true;
  if (!average) return false;
  const prior = prices.pendingAverages?.[filled];
  return (prior && conflictingAverages(average, prior)) ||
    prices.pendingAverageChecks?.[filled]?.some(value => conflictingAverages(average, value));
}

type ExecutionReport = FillReport & { strictAmount?: boolean; independentAmount?: boolean } &
  Partial<Pick<Order, 'text' | 'status' | 'venue' | 'symbol' | 'qty' | 'orderType' | 'tif'>>;

// 仅这类满成原号有独立的精确累计金额可核截短均价。不能按回报的小数位数动态放宽其他合约。
export function fullPepePrice(report: ExecutionReport) {
  if (report.independentAmount === false || report.venue !== 'BINANCE' || report.symbol !== BN_PEPE_CONTRACT || report.orderType !== 'MARKET' ||
      report.tif !== 'IOC' || !report.text?.startsWith('cx-i-') || !iocBatch(report.text) ||
      report.status !== 'FILLED' || !report.filled || report.filled !== report.qty ||
      !report.average || !report.executedAmount) return;
  return new Exact(report.executedAmount).div(report.filled);
}

export function pepeTruncation(report: ExecutionReport) {
  const exact = fullPepePrice(report);
  if (!exact || !report.average || exact.eq(report.average)) return;
  // 七位截短的尾零被去掉时仍按原规则处理。六位仅用于第七位确实不同的回报。
  if (exact.toDecimalPlaces(7, Exact.ROUND_DOWN).eq(report.average)) return 7;
  if (exact.toDecimalPlaces(6, Exact.ROUND_DOWN).eq(report.average)) return 6;
}

// 两种精度各自带同一笔满成金额时，才可用其中一行的均价比较。绝不从一行给另一行补金额。
type AverageReport = FillReport & { status: string };
export function samePepeAverage(intent: Intent, a?: AverageReport, b?: AverageReport) {
  if (!a?.average || !b?.average || a.average === b.average || a.status !== 'FILLED' || b.status !== 'FILLED' ||
      a.filled !== intent.qty || b.filled !== intent.qty || !a.executedAmount || a.executedAmount !== b.executedAmount) return false;
  const left = pepeTruncation({ ...intent, ...a }), right = pepeTruncation({ ...intent, ...b });
  if (!left && !right) return false;
  const exact = new Exact(a.executedAmount).div(intent.qty);
  return !!(left || matchesReported(exact, a.average, false)) && !!(right || matchesReported(exact, b.average, false));
}

export function comparisonReport(order: Order, current: PendingEvidence): Order & { strictAmount?: true } {
  const prior = current.pendingHedgeTerminal;
  if (!prior || current.pendingId !== order.id) return order;
  if (prior.pepeOrderId === order.id && prior.average && samePepeAverage(order, prior, order)) {
    return { ...order, average: prior.average, strictAmount: true };
  }
  return prior.strictAmount ? { ...order, strictAmount: true } : order;
}

function truncatedPepeAverage(report: ExecutionReport, amount: Decimal, incomplete: boolean) {
  if (!pepeTruncation(report) || !report.executedAmount) return false;
  const total = new Exact(report.executedAmount);
  return incomplete ? amount.lt(total) : amount.eq(total);
}

// 已证实的金额只用于否决，无须让省略金额的查单也具备证明截短的资格。
function requiresExactAmount(report: ExecutionReport) {
  if (report.strictAmount) return true;
  const exact = fullPepePrice(report);
  return !!(exact && report.average && ((exact.dp() > 7 && exact.eq(report.average)) || pepeTruncation(report)));
}

// 输入已经按原单、成交号隔离去重。数量和价格都用本合约的交易单位，
// 不套配对乘数或计价币汇率。仅作否决，不从逐笔补写订单均价或新增成交。
export function tradeAmountConflict(report: ExecutionReport, trades: PendingEvidence['pendingTrades']) {
  if (!report.filled) return false;
  const qty = sumObservedTrades(trades);
  if (qty.gt(report.filled)) return true;
  if (qty.isZero()) return false;
  let incomplete = qty.lt(report.filled);
  let amount = new Exact(0);
  for (const trade of Object.values(trades)) {
    if (!trade.filled || trade.filled === '0') continue;
    if (!trade.tradePrice) { incomplete = true; continue; }
    amount = amount.plus(new Exact(trade.filled).times(trade.tradePrice));
  }
  // 缺量或缺价时，已知金额只是下限。即使余量按零价计仍超过回报的合法舍入区间才否决。
  const average = amount.div(report.filled);
  // 精确均价先到时也不放宽逐笔金额，避免按常规舍入吞掉与六、七位回声共享的金额差异。
  if (report.executedAmount && requiresExactAmount(report) &&
      (incomplete ? amount.gte(report.executedAmount) : !amount.eq(report.executedAmount))) return true;
  return (!incomplete && (report.average === null || report.executedAmount === null)) ||
    (report.average != null && !matchesReported(average, report.average, incomplete) &&
      !truncatedPepeAverage(report, amount, incomplete)) ||
    (report.preciseAverage !== undefined && !matchesReported(average, report.preciseAverage, incomplete)) ||
    !!report.averageChecks?.some(value => !matchesReported(average, value, incomplete)) ||
    (report.executedAmount != null && !matchesReported(amount, report.executedAmount, incomplete));
}

export function settledReport(order: Order, veto: Ledger['hedgeVeto']) {
  return { ...order, executedAmount: order.executedAmount ?? veto?.amounts?.[order.text],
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

export function retainProgress(veto: NonNullable<Ledger['hedgeVeto']>, order: Order,
  verdict: Exclude<ReturnType<typeof lateEvidence>, boolean>) {
  const { progress, progressAmount } = verdict;
  if (progress) ((veto.progressAverages ??= {})[order.text] ??= {})[progress.filled] = progress.average;
  if (progressAmount) ((veto.progressAmounts ??= {})[order.text] ??= {})[progressAmount.filled] = progressAmount.amount;
  const checks = progress?.checks ?? verdict.averageChecks;
  if (checks) ((veto.averageChecks ??= {})[order.text] ??= {})[progress?.filled ?? order.filled] = checks;
}

// 同批已结单的回声只能否决或补全去重记录，不重新记账。返回 true 代表冲突，
// false 代表无需动作，新的逐笔事实交给账本在原批次内保存。
export function lateEvidence(
  order: Order, fact: Observation, state: unknown, trade: boolean,
  batch: Job['genericRepair'], hedgeVeto: Ledger['hedgeVeto'],
) {
  const first = isGenericFirstText(order.text) || hedgeVeto?.koruGate?.text === order.text;
  const filled = new D(order.filled);
  const prior = hedgeVeto?.trades?.[order.text] ?? {};
  const batchId = batch?.batch ?? hedgeVeto?.batch;
  const report = settledReport(order, hedgeVeto);
  if ((fact.positive && filled.isZero()) || (fact.filled && filled.lt(fact.filled))) return true;
  if (!trade) {
    if (fact.routerOutcome === 'other' && batch?.routerRejects?.some(r => r.text === order.text)) return true;
    // 同号终态带相同的独立金额时，可直接从原金额证实更精确的均价。不得用缺项回声改写结算。
    const echo = fact.hedgeTerminal;
    if (fact.orderId === order.id && !fact.vetoId && echo && samePepeAverage(order, order, echo)) {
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
      if (tradeAmountConflict({ ...report, ...fact.hedgeTerminal, filled: order.filled, average: order.average, averageChecks }, prior)) return true;
    }
    if ((!first || state) && fact.at && fact.at > order.at && state !== order.status) return true;
    const progress = pair && filled.gt(pair.filled)
      ? averageUpdate(hedgeVeto?.progressAverages?.[order.text], pair.filled, pair.average,
        hedgeVeto?.averageChecks?.[order.text]?.[pair.filled]) : undefined;
    if (progress === 'conflict') return true;
    let progressAmount: Observation['pepeProgressAmount'];
    if (batchId && fact.pepeProgressAmount && pepeTruncation(order) === 6) {
      const p = fact.pepeProgressAmount, seen = hedgeVeto?.progressAmounts?.[order.text];
      const previous = seen?.[p.filled];
      if (p.amount === null || (previous !== undefined && previous !== p.amount) ||
          (previous === undefined && seen && Object.keys(seen).length >= MAX_ALIASES)) return true;
      if (previous === undefined) progressAmount = p;
    }
    const executedAmount = report.executedAmount === undefined ? fact.hedgeTerminal?.executedAmount : undefined;
    const preciseAverage = finerAverage(report.preciseAverage ?? order.average, avg);
    if (batchId && (executedAmount !== undefined || terminal || progress || progressAmount)) {
      return { batchId, executedAmount, preciseAverage, progress, progressAmount, averageChecks: terminal?.checks };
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
        (old.tradePrice || !fact.tradePrice)) return tradeAmountConflict(report, prior);
  } else if (Object.keys(prior).length >= MAX_ALIASES) return true;
  const next = { filled: old?.filled ?? fact.filled, at: old?.at ?? fact.at, tradePrice: old?.tradePrice ?? fact.tradePrice };
  if (tradeAmountConflict(report, { ...prior, [key]: next })) return true;
  return { batchId, key, next };
}

// 只处理订单时钟比末笔成交早 1 毫秒的交叉回报。逐笔全量重算，仅佐证原号，不产生第二份入账量。
export function partialCancelMatchesTrades(order: Order, current: PendingEvidence, pendingAt: number) {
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
    qty.eq(order.filled) && amount.eq(qty.times(order.average)) &&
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
    ...reportAverages(order, prices) }, current.pendingTrades);
}

// 先独立验证原号、字段和已知下限。时间异常的部分撤单还需要调用方核实
// 可信查单来源、UID 和在途读取，不能单靠逐笔推送放行。
export function reportVerdict(
  order: Order, intent: Intent | null | undefined, current: PendingEvidence | undefined,
  blocked: boolean, opts?: ReportOptions,
) {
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
  const checkAverage = intent && (isGenericBatchOrder(intent.text) || intent.text.startsWith('koru-'));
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
  if ((order.terminal && isGenericBatchOrder(intent.text)) ||
      (intent.text.startsWith('koru-') && order.filled !== '0' && !lagging)) {
    if (reportAmountConflict(order, current, prices)) return { detail: TRADE_AMOUNT_ERROR, amountConflict: true };
  }
}
