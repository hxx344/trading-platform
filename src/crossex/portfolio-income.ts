import type { ExecutionRecord, Ledger } from './ledger.ts';
import { accountDetailFor, accountPosFor, fxRateForCoin, intentSymbol, openOrderSide, ownedQtyFor,
  pairKey, parseSymbolInfo, quoteCoinOf, signedFactor } from './pair.ts';
import { D } from './pair-pricing.ts';
import { FEE_SAMPLE_TTL, type Account, type FeeSample, type Order, type PairConfig, type PortfolioRow } from './types.ts';

type Executions = Map<string, ExecutionRecord[]>;
type Fill = ExecutionRecord & { scope: string };
type Positions = Record<string, [string, string]>;
const decimal = (v?: string | null) => typeof v === 'string' && /^-?\d{1,40}(?:\.\d{1,60})?$/.test(v) ? new D(v) : null;

// recentExecutions 的缓存随入账、换绑或裁剪整体替换。每份快照只按合约索引一次。
const indexes = new WeakMap<Executions, { symbols: Map<string, Fill[]>; first?: ExecutionRecord }>();
function indexOf(groups: Executions) {
  const cached = indexes.get(groups);
  if (cached) return cached;
  const symbols = new Map<string, Fill[]>();
  const all: ExecutionRecord[] = [];
  for (const [scope, rows] of groups) {
    for (const rec of rows) {
      all.push(rec);
      if (rec.order.filled === '0') continue;
      const symbol = intentSymbol(rec.order);
      const list = symbols.get(symbol) ?? [];
      list.push({ scope, ...rec });
      symbols.set(symbol, list);
    }
  }
  for (const list of symbols.values()) list.sort((a, b) => a.rowid - b.rowid);
  // 裁剪会保留部分旧任务，找出从末尾反查最后一段连续入账的起点。
  all.sort((a, b) => a.rowid - b.rowid);
  let start = all.length - 1;
  while (start > 0 && all[start]!.rowid === all[start - 1]!.rowid + 1) start--;
  const index = { symbols, first: all[start] };
  indexes.set(groups, index);
  return index;
}

function fillValue(o: Order) {
  const qty = decimal(o.filled), price = decimal(o.average);
  if (!o.id || !o.text || !o.terminal || !qty?.gt(0) || !price?.gt(0) || !decimal(o.qty)?.gte(qty) ||
      !(o.status === 'CANCELLED' || (o.status === 'FILLED' && qty.eq(o.qty))) ||
      !Number.isSafeInteger(o.at) || o.at <= 0 || parseSymbolInfo(intentSymbol(o))?.venue !== o.venue) return null;
  const value = qty.mul(price), reported = decimal(o.executedAmount);
  if (o.executedAmount == null) return value;
  return reported?.gt(0) && reported.minus(value).abs().lte(value.mul('0.001')) ? reported : null;
}

// 常规调仓在 rebalance.ts 核对原单后独立入账，没有任务号。只认它的完整原号和限价 IOC，
// 排除 cx-adl-* 合成记录、cx-reb-adl-* 保护单及带分摊后缀的交易所号。
function eligibleFill(rec: ExecutionRecord) {
  const o = rec.order;
  if (rec.jobId) return !/^cx-(?:adl|reb)-/.test(o.text);
  if (rec.jobId !== null || !/^cx-reb-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(o.text) ||
      !/^[1-9]\d{0,39}$/.test(o.id) || o.tif !== 'IOC' || (o.orderType ?? 'LIMIT') !== 'LIMIT' ||
      o.rejection || o.rejectionCode || o.confirmedFokMiss) return false;
  const limit = decimal(o.price), average = decimal(o.average);
  return !!limit?.gt(0) && !!average?.gt(0) &&
    (o.side === 'BUY' ? average.lte(limit) : o.side === 'SELL' && average.gte(limit));
}

// 只用本绑定下的本地原单终态。普通挂单与 RPI 分开，主动腿含 FOK、IOC 和市价单。
export function recentFeeSamples(groups: Executions, floor: number | undefined, pair: PairConfig, now: number) {
  const samples: FeeSample[] = [];
  if (floor === undefined) return samples;
  for (const { symbol } of [pair.legA, pair.legB]) {
    const latest = new Map<FeeSample['role'], FeeSample>();
    const list = indexOf(groups).symbols.get(symbol) ?? [];
    for (let i = list.length - 1; i >= 0; --i) {
      const rec = list[i]!, o = rec.order;
      if (rec.rowid <= floor || o.at > now || now - o.at >= FEE_SAMPLE_TTL) continue;
      const role = o.tif === 'POC' ? 'maker' : o.tif === 'RPI' ? 'rpi' : 'taker';
      if ((latest.get(role)?.at ?? 0) >= o.at || !eligibleFill(rec)) continue;
      const fee = decimal(o.fee), value = fillValue(o);
      if (!fee || !value || !o.feeCoin || o.feeCoin !== quoteCoinOf(symbol) || fee.abs().gt(value)) continue;
      latest.set(role, { role, symbol, coin: o.feeCoin, bps: fee.mul(10000).div(value).toFixed(8), at: o.at });
    }
    samples.push(...latest.values());
  }
  return samples;
}

// 每腿从交易所本轮创建时点复核到当前。卖出回款 − 买入支出 + 带符号余仓市值
// 已经包含部分平仓的已实现毛利，不能再叠加累计账本或交易所 closed_pnl。
function legCycle(list: Fill[], floor: number, scope: string, leg: PairConfig['legA'], account: Account,
  identity?: [string, string], exitValue?: string) {
  if (!identity?.[0] || !/^[1-9]\d{12}$/.test(identity[1])) return;
  const from = Number(identity[1]), { symbol } = leg;
  const mark = decimal(accountDetailFor(account, symbol)?.markPrice);
  const fx = fxRateForCoin(quoteCoinOf(symbol), account.assetPrices);
  if ((!exitValue && !mark?.gt(0)) || !fx) return;
  const ids = new Set<string>();
  let opening: Fill | undefined;
  let rebalanceRow = Infinity, rebalanceAt = Infinity;
  let qty = new D(0), cash = new D(0), fees = new D(0);
  for (const rec of list) {
    const o = rec.order;
    if (rec.rowid <= floor || o.at < from) continue;
    if (rec.scope !== scope || !eligibleFill(rec) || o.at > account.at || ids.has(o.id) ||
        o.reduceOnly !== (o.side !== openOrderSide(leg.side))) return;
    ids.add(o.id);
    if (rec.jobId) opening ??= rec;
    else {
      if (!opening) return;
      rebalanceRow = Math.min(rebalanceRow, rec.rowid);
      rebalanceAt = Math.min(rebalanceAt, o.at);
    }
    const value = fillValue(o), fee = decimal(o.fee);
    const feeFx = fee?.isZero() ? '1' : fxRateForCoin(o.feeCoin ?? null, account.assetPrices);
    if (!value || !fee || !feeFx) return;
    const sign = o.side === 'BUY' ? 1 : -1;
    qty = qty.plus(new D(o.filled).times(sign));
    if (qty.times(signedFactor(leg.side)).lte(0)) return;
    cash = cash.minus(value.times(sign));
    fees = fees.plus(fee.times(feeFx));
  }
  if (!opening || !qty.eq(accountPosFor(account, symbol))) return;
  const valuation = exitValue ? new D(exitValue).times(signedFactor(leg.side)) : mark!.times(qty);
  return { opening, rebalanceRow, rebalanceAt, from, gross: cash.plus(valuation).times(fx), fees };
}

type HoldingRow = Pick<PortfolioRow, 'pair' | 'key' | 'pending' | 'pendingLeverage' | 'residual' | 'job' | 'ownedA' | 'ownedB'>;
export function holdingIncome(row: HoldingRow, s: Ledger, scope: string, account: Account,
  groups: Executions, positions?: Positions, exitValues?: Record<string, string>): PortfolioRow['holding'] {
  const { pair } = row;
  if (s.binding?.uid !== account.uid || row.key !== pairKey(pair) || row.pending || row.pendingLeverage ||
      row.residual || row.job?.status === 'review' || s.costs?.maker) return;
  let funding = new D(0);
  for (const [i, leg] of [pair.legA, pair.legB].entries()) {
    const { symbol } = leg, qty = decimal(i ? row.ownedB : row.ownedA);
    const detail = accountDetailFor(account, symbol), paid = decimal(detail?.fundingFee);
    const fx = fxRateForCoin(quoteCoinOf(symbol), account.assetPrices);
    if (!detail || !qty || !qty.times(signedFactor(leg.side)).gt(0) || !qty.eq(detail.qty) ||
        !qty.eq(ownedQtyFor(s, symbol)) || !qty.eq(accountPosFor(account, symbol)) ||
        account.peerPositionsBySymbol?.[symbol] || s.sharedSymbols?.includes(symbol) ||
        (s.costs?.legs[symbol]?.at ?? 0) > account.at || !paid || !fx) return;
    funding = funding.plus(paid.times(fx));
  }
  const view: NonNullable<PortfolioRow['holding']> = { at: account.at, fundingUsd: funding.toFixed() };
  const floor = s.bindingExecFloor;
  if (floor === undefined || !positions) return view;
  const { symbols, first } = indexOf(groups);
  const [a, b] = [pair.legA, pair.legB].map(leg =>
    legCycle(symbols.get(leg.symbol) ?? [], floor, scope, leg, account, positions[leg.symbol], exitValues?.[leg.symbol]));
  if (!first || !a || !b || a.opening.jobId !== b.opening.jobId ||
      Math.min(a.rebalanceRow, b.rebalanceRow) <= Math.max(a.opening.rowid, b.opening.rowid) ||
      Math.min(a.rebalanceAt, b.rebalanceAt) < Math.max(a.opening.order.at, b.opening.order.at)) return view;
  const from = Math.min(a.from, b.from);
  if (first.rowid > floor + 1 && first.order.at >= from) return view;
  view.cycle = { from, grossUsd: a.gross.plus(b.gross).toFixed(), feesUsd: a.fees.plus(b.fees).toFixed() };
  return view;
}
