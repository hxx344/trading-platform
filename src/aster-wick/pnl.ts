import { add, cmp, isZero, mul, sub } from '../decimal.ts';
import type { WickStore } from './store.ts';
import { diffBps, type WickPositionRecord } from './types.ts';

const ASTER_TAKER_FEE_RATE = '0.0004';
const BINANCE_TAKER_FEE_RATE = '0.0004';

export function computePositionPnl(pos: WickPositionRecord, asterTakerNotional: string): {
  exitSpreadBps: number | null;
  realizedPnlUsd: string;
  feesUsd: string;
  netPnlUsd: string;
} {
  const astClose = pos.asterCloseAvgPrice;
  const binClose = pos.binanceCloseAvgPrice;
  if (!astClose || !binClose || !pos.binanceAvgPrice) throw new Error('两腿成交均价缺证');
  const astOpenAmount = pos.asterNotional != null && cmp(pos.asterQty, pos.asterClosedQty) === 0
    ? pos.asterNotional : mul(pos.asterAvgPrice, pos.asterClosedQty);
  const astCloseAmount = pos.asterCloseNotional ?? mul(astClose, pos.asterClosedQty);
  const binOpenAmount = pos.binanceNotional != null && cmp(pos.binanceQty, pos.binanceClosedQty) === 0
    ? pos.binanceNotional : mul(pos.binanceAvgPrice, pos.binanceClosedQty);
  const binCloseAmount = pos.binanceCloseNotional ?? mul(binClose, pos.binanceClosedQty);
  const longPnl = add(sub(astCloseAmount, astOpenAmount), sub(binOpenAmount, binCloseAmount));
  const grossPnl = pos.direction === 'long_aster' ? longPnl : sub('0', longPnl);
  const fees = add(mul(add(binOpenAmount, binCloseAmount), BINANCE_TAKER_FEE_RATE), mul(asterTakerNotional, ASTER_TAKER_FEE_RATE));
  const exitSpreadBps = Number((pos.direction === 'long_aster' ? diffBps(binClose, astClose) : diffBps(astClose, binClose)).toFixed(2));

  return {
    exitSpreadBps,
    realizedPnlUsd: Number(grossPnl).toFixed(4),
    feesUsd: Number(fees).toFixed(4),
    netPnlUsd: Number(sub(grossPnl, fees)).toFixed(4),
  };
}

export function pnlForPosition(store: Pick<WickStore, 'listOrdersForPosition'>, pos: WickPositionRecord) {
  const missing = { exitSpreadBps: null, realizedPnlUsd: null, feesUsd: null, netPnlUsd: null, attentionReason: '平仓成交均价、逐单金额或手续费来源缺证，请核对原单' };
  let totalQty = '0';
  let takerNotional = '0';
  for (const order of store.listOrdersForPosition(pos.id)) {
    if (order.role !== 'unwind' || isZero(order.accountedQty)) continue;
    if (!order.orderType || order.accountedNotional == null) return missing;
    totalQty = add(totalQty, order.accountedQty);
    if (order.orderType !== 'GTX') takerNotional = add(takerNotional, order.accountedNotional);
  }
  if (cmp(totalQty, pos.asterClosedQty) !== 0 || !pos.asterCloseAvgPrice || !pos.binanceCloseAvgPrice || !pos.binanceAvgPrice) {
    return missing;
  }
  return computePositionPnl(pos, takerNotional);
}
