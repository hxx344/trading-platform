// The BTCUSDT perpetual opened beside an M50 opening (docs/options.md, M50 同时开 BTC 永续): a sold Call is covered by a
// long, a sold Put by a short, sized as a percentage of the option quantity that filled. Only the shortfall against the
// account's same-direction position is bought or sold, by one IOC limit a few basis points through the far side of the
// book; a position in the opposite direction, or one already large enough, sends nothing. Closing is left to the user.
import { bandEdge, cmp, decimal, floorToStep, fromUnits, isZero, units } from '../decimal.ts';
import { isRecord } from '../live/http.ts';
import type { Row } from './client.ts';
import type { HedgeReconciliation } from './hedge-evidence.ts';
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
  ratioPct?: number; fixedTargetQty?: string; plannedOptionQty?: string; symbol: string; side: Side; link: string; status: HedgeStatus;
  /** The option quantity that filled, the perpetual quantity it asks for and the signed position read before ordering. */
  optionQty: string | null; targetQty: string | null; heldQty: string | null;
  orderQty: string | null; price: string | null; orderId: string; filledQty: string; avgPrice: string | null;
  evidence?: HedgeEvidence;
  reconciliation?: HedgeReconciliation;
  message: string | null;
  /** The sizing remark (只补差额), kept apart so it survives the wording shown while the order is unconfirmed. */
  note?: string | null;
  createdAt: number | null; lastPossibleSendAt: number | null; updatedAt: number;
}
export interface PlanHedge {
  ratioPct?: number; fixedTargetQty?: string; plannedOptionQty?: string; symbol: string; side: Side; targetQty: string; heldQty: string; orderQty: string;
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

/** What to send for a floored perpetual `target`, less what is already held in that direction. */
function sizeAgainstHeld(target: string, side: Side, held: string, instrument: PerpInstrument): HedgeSizing {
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

/** What to send for `optionQty` filled: the target floored to the lot step, less what is already held in that direction. */
export function sizeHedge(optionQty: string, ratioPct: number, side: Side, held: string, instrument: PerpInstrument): HedgeSizing {
  if (!validHedgeRatio(ratioPct)) throw new Error('永续比例无效');
  const target = floorToStep(fromUnits(units(decimal(optionQty, 'positive')) * BigInt(ratioPct) / 100n), instrument.qtyStep);
  return sizeAgainstHeld(target, side, held, instrument);
}

/** What to send for a custom combo's fixed target perpetual quantity, scaled down by actual option fill ratio. */
export function sizeFixedHedge(
  fixedTargetQty: string,
  actualOptionQty: string,
  plannedOptionQty: string,
  side: Side,
  held: string,
  instrument: PerpInstrument,
): HedgeSizing {
  const fixedUnits = units(decimal(fixedTargetQty, 'positive'));
  const actualUnits = units(decimal(actualOptionQty, 'positive'));
  const plannedUnits = units(decimal(plannedOptionQty, 'positive'));
  if (fixedUnits > plannedUnits) throw new Error('永续目标数量不能超过期权各腿计划数量之和');
  const effectiveActual = actualUnits > plannedUnits ? plannedUnits : actualUnits;
  const target = floorToStep(fromUnits(fixedUnits * effectiveActual / plannedUnits), instrument.qtyStep);
  return sizeAgainstHeld(target, side, held, instrument);
}

/** The IOC limit: ask 1 widened up for a buy, bid 1 widened down for a sell, kept inside the band on the tick grid. */
export function hedgePrice(ticker: Row, side: Side, tick: string): string | null {
  try { return bandEdge(decimal(side === 'Buy' ? ticker.ask1Price : ticker.bid1Price, 'positive'), HEDGE_SLIPPAGE_BPS, side === 'Buy' ? 'up' : 'down', tick); }
  catch { return null; }
}

const TERMINAL = new Set(['Filled', 'Cancelled', 'Rejected', 'PartiallyFilledCanceled', 'Deactivated']);
export const isHedgeTerminal = (order: Row): boolean => TERMINAL.has(String(order.orderStatus));
type SentHedge = Pick<Hedge, 'link' | 'side' | 'orderQty' | 'orderId'>;
interface PerpOrderEvidence { kind: 'order' | 'unquantified' | 'conflict'; orderId: string; filledQty?: string }

export function venueOrderId(row: Row): string {
  return typeof row.orderId === 'string' && row.orderId.trim() ? row.orderId : '';
}

/** A bound venue order id survives missing market columns. The link by itself also needs the contract and side. */
export const quantityAttributed = (linked: boolean, bound: boolean, dimensions: boolean): boolean => bound || (linked && dimensions);

export function reportedQuantity(value: unknown, sign: 'positive' | 'nonnegative'): string | null {
  try { return decimal(value, sign); } catch { return null; }
}

/** Check positive contradictions against the durable intent even when another column is missing or malformed. */
export function perpOrderEvidence(order: Row, hedge: SentHedge): PerpOrderEvidence | null {
  const id = venueOrderId(order);
  if (order.orderLinkId !== hedge.link) {
    if (!id || id !== hedge.orderId) return null;
    if (typeof order.orderLinkId === 'string' && order.orderLinkId.trim()) return { kind: 'conflict', orderId: '' };
  }
  if ((order.symbol && order.symbol !== HEDGE_SYMBOL) || (order.side && order.side !== hedge.side)
    || (id && hedge.orderId && id !== hedge.orderId)) return { kind: 'conflict', orderId: '' };
  const linked = order.orderLinkId === hedge.link, bound = !!id && id === hedge.orderId;
  const dimensions = order.symbol === HEDGE_SYMBOL && order.side === hedge.side;
  const orderId = bound || (linked && order.symbol === HEDGE_SYMBOL) ? id : '';
  const requested = reportedQuantity(order.qty, 'positive'), filledQty = reportedQuantity(order.cumExecQty, 'nonnegative');
  if (hedge.orderQty && ((requested && cmp(requested, hedge.orderQty) !== 0) || (filledQty && cmp(filledQty, hedge.orderQty) > 0))) return { kind: 'conflict', orderId };
  const reportsFill = ['Filled', 'PartiallyFilled', 'PartiallyFilledCanceled'].includes(String(order.orderStatus));
  if (order.symbol !== HEDGE_SYMBOL || order.side !== hedge.side || !requested || !hedge.orderQty || filledQty === null || (reportsFill && isZero(filledQty))) {
    const positive = filledQty !== null && !isZero(filledQty);
    return { kind: reportsFill || positive ? 'unquantified' : 'order', orderId,
      ...(positive && quantityAttributed(linked, bound || (!!orderId && linked), dimensions) && hedge.orderQty && { filledQty }) };
  }
  return { kind: 'order', orderId, filledQty };
}

/** The order read back, checked against what was sent. */
export function perpOutcome(order: Row, hedge: SentHedge & Pick<Hedge, 'filledQty' | 'evidence' | 'reconciliation'>): { terminal: boolean; status: HedgeStatus; filledQty: string; orderId: string; avgPrice: string | null } {
  if (hedge.reconciliation?.readGuard === 'interrupted') throw new Error('上次永续核对中断，无法确认已读证据全部落盘');
  const report = perpOrderEvidence(order, hedge);
  if (order.orderLinkId !== hedge.link || report?.kind !== 'order' || !report.orderId || report.filledQty === undefined || hedge.orderQty === null) throw new Error('永续订单核对返回的编号、数量或方向与下单不一致');
  const { orderId, filledQty: filled } = report;
  const terminal = isHedgeTerminal(order), full = cmp(filled, hedge.orderQty) === 0;
  const unquantified = hedge.evidence === 'unquantified' || (hedge.evidence === 'execution' && isZero(hedge.filledQty));
  if (hedge.evidence === 'conflict' || cmp(filled, hedge.filledQty) < 0 || (unquantified && !full)) throw new Error('永续订单与已见委托或成交证据冲突');
  if (order.orderStatus === 'Filled' && !full) throw new Error('已成交永续订单的累计成交数量不完整');
  let avgPrice: string | null = null;
  try { avgPrice = isZero(filled) ? null : decimal(order.avgPrice, 'positive'); } catch { avgPrice = null; }
  return { terminal, status: !terminal ? 'unknown' : full ? 'filled' : isZero(filled) ? 'unfilled' : 'partial', filledQty: filled, orderId, avgPrice };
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
  const label = hedge.fixedTargetQty !== undefined
    ? `BTC 永续（固定目标 ${hedge.fixedTargetQty} BTC）`
    : `BTC 永续（期权数量的 ${hedge.ratioPct}%）`;
  return `${label}：${detail}${hedge.message ? `（${hedge.message}）` : ''}`;
}
