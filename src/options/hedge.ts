// The BTCUSDT perpetual opened beside an M50 opening (docs/options.md, M50 同时开 BTC 永续): a sold Call is covered by a
// long, a sold Put by a short, sized as a percentage of the option quantity that filled. Only the shortfall against the
// account's same-direction position is bought or sold, by one IOC limit a few basis points through the far side of the
// book; a position in the opposite direction, or one already large enough, sends nothing. Closing is left to the user.
import { bandEdge, cmp, decimal, floorToStep, fromUnits, isZero, units } from '../decimal.ts';
import { isRecord } from '../live/http.ts';
import type { Row } from './client.ts';
import type { OptionType } from './market.ts';
import type { Side } from './strategy.ts';

export const HEDGE_SYMBOL = 'BTCUSDT';
/** How far through ask 1 (a buy) or bid 1 (a sell) the IOC limit may reach. */
export const HEDGE_SLIPPAGE_BPS = 10;
export const HEDGE_MIN_PCT = 1;
export const HEDGE_MAX_PCT = 100;

/**
 * pending: the option leg has not finished; skipped: nothing was sent (the reason is in message); sending / unknown: an
 * order may exist and is only read back, never sent again; filled / partial / unfilled: the IOC's end; not_sent: the
 * venue refused it or it provably never left.
 */
export type HedgeStatus = 'pending' | 'skipped' | 'sending' | 'unknown' | 'filled' | 'partial' | 'unfilled' | 'not_sent';
/** unquantified: a fill was reported but its quantity could not be checked against individual executions. */
export type HedgeEvidence = 'order' | 'execution' | 'unquantified' | 'conflict';
export interface Hedge {
  ratioPct: number; symbol: string; side: Side; link: string; status: HedgeStatus;
  /** The option quantity that filled, the perpetual quantity it asks for and the signed position read before ordering. */
  optionQty: string | null; targetQty: string | null; heldQty: string | null;
  orderQty: string | null; price: string | null; orderId: string; filledQty: string; avgPrice: string | null;
  evidence?: HedgeEvidence;
  message: string | null;
  /** The sizing remark (只补差额), kept apart so it survives the wording shown while the order is unconfirmed. */
  note?: string | null;
  createdAt: number | null; lastPossibleSendAt: number | null; updatedAt: number;
}
export interface PlanHedge {
  ratioPct: number; symbol: string; side: Side; targetQty: string; heldQty: string; orderQty: string;
  referencePrice: string | null; notionalUsd: number | null; note: string | null;
}
export interface PerpInstrument { qtyStep: string; minQty: string; maxQty: string; tick: string }
export interface HedgeSizing { targetQty: string; orderQty: string; note: string | null }

export const hedgeSide = (optionType: OptionType): Side => optionType === 'Call' ? 'Buy' : 'Sell';
export const hedgeOpen = (hedge: Pick<Hedge, 'status'>): boolean => hedge.status === 'sending' || hedge.status === 'unknown';
export const validHedgeRatio = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= HEDGE_MIN_PCT && value <= HEDGE_MAX_PCT;

export function parsePerpInstrument(row: Row): PerpInstrument {
  const lot = row.lotSizeFilter, price = row.priceFilter;
  if (row.symbol !== HEDGE_SYMBOL || !isRecord(lot) || !isRecord(price)) throw new Error('BTCUSDT 永续合约信息格式无效');
  if (row.status !== 'Trading') throw new Error('BTCUSDT 永续当前不在交易状态');
  try {
    return { qtyStep: decimal(lot.qtyStep, 'positive'), minQty: decimal(lot.minOrderQty, 'positive'), maxQty: decimal(lot.maxOrderQty, 'positive'), tick: decimal(price.tickSize, 'positive') };
  } catch { throw new Error('BTCUSDT 永续合约的数量或价格步长无效'); }
}

/** The account's BTCUSDT position as one signed quantity (long positive); only one-way mode can be netted like this. */
export function perpHeld(rows: readonly Row[]): string {
  let net: string | null = null;
  for (const row of rows) {
    if (row.symbol !== HEDGE_SYMBOL) throw new Error('永续持仓返回了其他合约');
    if (row.positionIdx !== 0) throw new Error('BTCUSDT 为双向持仓模式，不支持同时开永续，请手动处理');
    let size: string;
    try { size = decimal(row.size, 'nonnegative'); } catch { throw new Error('永续持仓数量无效'); }
    if (isZero(size)) continue;
    if ((row.side !== 'Buy' && row.side !== 'Sell') || net !== null) throw new Error('永续持仓方向无效或重复');
    net = row.side === 'Buy' ? size : `-${size}`;
  }
  return net ?? '0';
}

/** What to send for `optionQty` filled: the target floored to the lot step, less what is already held in that direction. */
export function sizeHedge(optionQty: string, ratioPct: number, side: Side, held: string, instrument: PerpInstrument): HedgeSizing {
  if (!validHedgeRatio(ratioPct)) throw new Error('永续比例无效');
  const target = floorToStep(fromUnits(units(decimal(optionQty, 'positive')) * BigInt(ratioPct) / 100n), instrument.qtyStep);
  const heldUnits = units(held), long = side === 'Buy', word = long ? '多' : '空';
  const none = (note: string): HedgeSizing => ({ targetQty: target, orderQty: '0', note });
  if (isZero(target)) return none(`目标数量不足 BTCUSDT 的数量步长 ${instrument.qtyStep}，不下单`);
  if (long ? heldUnits < 0n : heldUnits > 0n) return none(`账户已有反向的 BTC 永续持仓（${long ? '空' : '多'} ${fromUnits(heldUnits < 0n ? -heldUnits : heldUnits)}），不下单，请手动处理`);
  const same = fromUnits(heldUnits < 0n ? -heldUnits : heldUnits);
  if (cmp(same, target) >= 0) return none(`已有 BTC 永续${word}单 ${same}，已满足目标 ${target}，不下单`);
  const gap = fromUnits(units(target) - units(same)), order = floorToStep(gap, instrument.qtyStep);
  if (cmp(order, instrument.minQty) < 0) return none(`与目标的差额 ${gap} 低于最小下单量 ${instrument.minQty}，不下单`);
  if (cmp(order, instrument.maxQty) > 0) return none(`与目标的差额 ${gap} 超过单笔上限 ${instrument.maxQty}，不下单，请手动处理`);
  return { targetQty: target, orderQty: order, note: isZero(same) ? null : `已有 BTC 永续${word}单 ${same}，只补差额` };
}

/** The IOC limit: ask 1 widened up for a buy, bid 1 widened down for a sell, kept inside the band on the tick grid. */
export function hedgePrice(ticker: Row, side: Side, tick: string): string | null {
  try { return bandEdge(decimal(side === 'Buy' ? ticker.ask1Price : ticker.bid1Price, 'positive'), HEDGE_SLIPPAGE_BPS, side === 'Buy' ? 'up' : 'down', tick); }
  catch { return null; }
}

const TERMINAL = new Set(['Filled', 'Cancelled', 'Rejected', 'PartiallyFilledCanceled', 'Deactivated']);
type SentHedge = Pick<Hedge, 'link' | 'side' | 'orderQty' | 'orderId'>;
interface PerpOrderEvidence { kind: 'order' | 'unquantified' | 'conflict'; orderId: string; filledQty?: string }

/** Empty when omitted, null when present in an unusable format. */
function venueOrderId(row: Row): string | null {
  if (row.orderId == null) return '';
  if (typeof row.orderId !== 'string') return null;
  return row.orderId.trim() ? row.orderId : '';
}

/** A linked order can prove a cumulative lower bound before its status or the rest of the page can be trusted. */
export function perpOrderEvidence(order: Row, hedge: SentHedge): PerpOrderEvidence | null {
  if (order.orderLinkId !== hedge.link) return null;
  const conflict: PerpOrderEvidence = { kind: 'conflict', orderId: '' };
  if ((order.symbol && order.symbol !== HEDGE_SYMBOL) || (order.side && order.side !== hedge.side)) return conflict;
  const reportedId = venueOrderId(order);
  if (reportedId === null || (reportedId && hedge.orderId && reportedId !== hedge.orderId)) return conflict;
  const orderId = order.symbol === HEDGE_SYMBOL ? reportedId : '';
  try {
    const requested = order.qty == null || order.qty === '' ? null : decimal(order.qty, 'positive');
    const filledQty = order.cumExecQty == null || order.cumExecQty === '' ? null : decimal(order.cumExecQty, 'nonnegative');
    if (requested && hedge.orderQty && cmp(requested, hedge.orderQty) !== 0) return conflict;
    const reportsFill = order.orderStatus === 'Filled' || order.orderStatus === 'PartiallyFilled' || order.orderStatus === 'PartiallyFilledCanceled';
    if (order.symbol !== HEDGE_SYMBOL || order.side !== hedge.side || !requested || !hedge.orderQty || filledQty === null) {
      return { kind: reportsFill || (filledQty !== null && !isZero(filledQty)) ? 'unquantified' : 'order', orderId };
    }
    if (cmp(filledQty, requested) > 0) return { kind: 'conflict', orderId };
    if (reportsFill && isZero(filledQty)) return { kind: 'unquantified', orderId };
    return { kind: 'order', orderId, filledQty };
  } catch { return conflict; }
}

/** The order read back, checked against what was sent. */
export function perpOutcome(order: Row, hedge: SentHedge & Pick<Hedge, 'filledQty' | 'evidence'>): { terminal: boolean; status: HedgeStatus; filledQty: string; orderId: string; avgPrice: string | null } {
  const report = perpOrderEvidence(order, hedge);
  if (report?.kind !== 'order' || !report.orderId || report.filledQty === undefined || hedge.orderQty === null) throw new Error('永续订单核对返回的编号、数量或方向与下单不一致');
  const { orderId, filledQty: filled } = report;
  const terminal = TERMINAL.has(String(order.orderStatus)), full = cmp(filled, hedge.orderQty) === 0;
  const unquantified = hedge.evidence === 'unquantified' || (hedge.evidence === 'execution' && isZero(hedge.filledQty));
  if (hedge.evidence === 'conflict' || cmp(filled, hedge.filledQty) < 0 || (unquantified && !full)) throw new Error('永续订单与已见委托或成交证据冲突');
  if (order.orderStatus === 'Filled' && !full) throw new Error('已成交永续订单的累计成交数量不完整');
  let avgPrice: string | null = null;
  try { avgPrice = isZero(filled) ? null : decimal(order.avgPrice, 'positive'); } catch { avgPrice = null; }
  return { terminal, status: !terminal ? 'unknown' : full ? 'filled' : isZero(filled) ? 'unfilled' : 'partial', filledQty: filled, orderId, avgPrice };
}

/** Each completed page supplies a lower bound before fetching the next cursor. Overlapping pages count a fill once. */
export function hedgeExecutionPages(hedge: Hedge, observe: (kind: HedgeEvidence, id: string, filled: string) => void) {
  const quantities = new Map<string, bigint>();
  const requested = hedge.orderQty === null ? 0n : units(hedge.orderQty);
  let total = 0n, largestWithoutId = 0n;
  return (rows: Row[]) => {
    let kind: HedgeEvidence | undefined, id = hedge.orderId;
    for (const row of rows) {
      if (row.orderLinkId !== hedge.link) continue;
      kind ??= 'order';
      if ((row.symbol && row.symbol !== HEDGE_SYMBOL) || (row.side && row.side !== hedge.side)) continue;
      const trade = row.execType === 'Trade' || row.execType === 'BlockTrade';
      if (row.symbol !== HEDGE_SYMBOL || row.side !== hedge.side) {
        if (trade && kind !== 'conflict') kind = 'unquantified';
        continue;
      }
      const orderId = venueOrderId(row);
      if (orderId === null || (id && orderId && id !== orderId)) { kind = 'conflict'; continue; }
      id ||= orderId;
      if (!trade) continue;
      if (kind === 'order') kind = 'execution';
      // The link, contract, side and execution id identify this fill even if the venue omits its order id.
      let qty: bigint;
      try { qty = units(decimal(row.execQty, 'positive')); } catch {
        if (kind !== 'conflict') kind = 'unquantified';
        continue;
      }
      if (qty > requested) { kind = 'conflict'; continue; }
      if (typeof row.execId !== 'string' || !row.execId.trim()) {
        // This fill may overlap the identified ones. Its own size is a floor, but adding it could count it twice.
        if (qty > largestWithoutId) largestWithoutId = qty;
        if (kind !== 'conflict') kind = 'unquantified';
        continue;
      }
      const prior = quantities.get(row.execId);
      if (prior === undefined) { quantities.set(row.execId, qty); total += qty; }
      else if (qty !== prior) kind = 'conflict';
    }
    if (kind) {
      if (total > requested) observe('conflict', id, hedge.filledQty);
      else observe(kind, id, fromUnits(total > largestWithoutId ? total : largestWithoutId));
    }
  };
}

const SIDE_WORD: Record<Side, string> = { Buy: '买入开多', Sell: '卖出开空' };
/** One line for Feishu and the log. */
export function hedgeText(hedge: Hedge): string {
  const order = `${SIDE_WORD[hedge.side]} ${hedge.orderQty ?? '-'} ${hedge.symbol}`;
  const detail = hedge.status === 'filled' ? `${order} 已成交${hedge.avgPrice ? `，均价 ${hedge.avgPrice}` : ''}`
    : hedge.status === 'partial' ? `${order} 只成交 ${hedge.filledQty}，其余已撤，请手动补齐`
    : hedge.status === 'unfilled' ? `${order} 没有成交（IOC 已撤），请手动处理`
    : hedge.status === 'not_sent' ? `${order} 未下单`
    : hedge.status === 'skipped' ? '未下单'
    : hedge.status === 'pending' ? '尚未执行' : `${order} 状态未确认，请到交易所核对`;
  return `BTC 永续（期权数量的 ${hedge.ratioPct}%）：${detail}${hedge.message ? `（${hedge.message}）` : ''}`;
}
