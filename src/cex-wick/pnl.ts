import { add, cmp, decimal, isZero, mul, sub } from '../decimal.ts';
import type { WickStore } from './store.ts';
import {
  BINANCE_TAKER_FEE_RATE,
  DEFAULT_VENUE_FEE_RATES,
  diffBps,
  type WickHedgeRecord,
  type WickOrderRecord,
  type WickPositionRecord,
} from './types.ts';

export interface ComputePositionPnlOptions {
  catchOpenFeeUsd?: string | null;
  catchCloseFeeUsd?: string | null;
  catchTakerNotional?: string;
  binanceOpenFeeUsd?: string | null;
  binanceCloseFeeUsd?: string | null;
}

function resolveFeeFromOrders(
  orders: readonly WickOrderRecord[],
  expectedQty: string,
  makerRate: string,
  takerRate: string,
  isUnwind: boolean,
): { fee: string | null; takerNotional: string } {
  let accountedQty = '0';
  let takerNotional = '0';
  let reportedFeeSum = '0';
  let allHaveReportedFee = true;
  let count = 0;

  for (const order of orders) {
    if (isZero(order.accountedQty)) continue;
    if (order.accountedNotional == null) return { fee: null, takerNotional: '0' };
    if (isUnwind && !order.orderType) return { fee: null, takerNotional: '0' };
    count += 1;
    accountedQty = add(accountedQty, order.accountedQty);
    if (!isUnwind || order.orderType !== 'GTX') {
      takerNotional = add(takerNotional, order.accountedNotional);
    }
    if (order.feeUsd != null) {
      reportedFeeSum = add(reportedFeeSum, decimal(order.feeUsd, 'any'));
    } else {
      allHaveReportedFee = false;
    }
  }

  if (cmp(accountedQty, expectedQty) !== 0) return { fee: null, takerNotional: '0' };
  if (count > 0 && allHaveReportedFee) return { fee: reportedFeeSum, takerNotional };

  // Fallback per-order based on orderType when reported feeUsd is absent (e.g. shadow or missing exchange fee).
  let estimated = '0';
  for (const order of orders) {
    if (isZero(order.accountedQty) || order.accountedNotional == null) continue;
    if (order.feeUsd != null) {
      estimated = add(estimated, decimal(order.feeUsd, 'any'));
    } else if (!isUnwind || order.orderType === 'GTX') {
      estimated = add(estimated, mul(order.accountedNotional, makerRate));
    } else {
      estimated = add(estimated, mul(order.accountedNotional, takerRate));
    }
  }
  return { fee: estimated, takerNotional };
}

function resolveFeeFromHedges(
  hedges: readonly WickHedgeRecord[],
  expectedQty: string,
  fallbackAmount: string,
  takerRate: string,
): string | null {
  let filledQty = '0';
  let reportedFeeSum = '0';
  let allHaveFee = true;
  let count = 0;

  for (const hedge of hedges) {
    if (isZero(hedge.filledQty)) continue;
    count += 1;
    filledQty = add(filledQty, hedge.filledQty);
    if (hedge.feeUsd != null) {
      reportedFeeSum = add(reportedFeeSum, decimal(hedge.feeUsd, 'any'));
    } else {
      allHaveFee = false;
    }
  }

  if (count > 0 && allHaveFee && cmp(filledQty, expectedQty) === 0) {
    return reportedFeeSum;
  }
  return mul(fallbackAmount, takerRate);
}

/**
 * 4-leg PnL & fee accounting for cex-wick:
 * `totalFees = catchOpenFee + catchCloseFee + binanceOpenFee + binanceCloseFee`.
 */
export function computePositionPnl(pos: WickPositionRecord, options: ComputePositionPnlOptions = {}): {
  exitSpreadBps: number | null;
  realizedPnlUsd: string;
  feesUsd: string;
  netPnlUsd: string;
} {
  const catchClose = pos.catchCloseAvgPrice;
  const binClose = pos.binanceCloseAvgPrice;
  if (!catchClose || !binClose || !pos.binanceAvgPrice) throw new Error('两腿成交均价缺证');

  const catchOpenAmount = pos.catchNotional != null && cmp(pos.catchQty, pos.catchClosedQty) === 0
    ? pos.catchNotional
    : mul(pos.catchAvgPrice, pos.catchClosedQty);
  const catchCloseAmount = pos.catchCloseNotional ?? mul(catchClose, pos.catchClosedQty);
  const binOpenAmount = pos.binanceNotional != null && cmp(pos.binanceQty, pos.binanceClosedQty) === 0
    ? pos.binanceNotional
    : mul(pos.binanceAvgPrice, pos.binanceClosedQty);
  const binCloseAmount = pos.binanceCloseNotional ?? mul(binClose, pos.binanceClosedQty);

  const longPnl = add(sub(catchCloseAmount, catchOpenAmount), sub(binOpenAmount, binCloseAmount));
  const grossPnl = pos.direction === 'long_catch' ? longPnl : sub('0', longPnl);

  const venueDefaults = DEFAULT_VENUE_FEE_RATES[pos.venue];
  const catchMakerRate = pos.catchMakerFeeRate ?? String(venueDefaults.makerFeeRate);
  const catchTakerRate = pos.catchTakerFeeRate ?? String(venueDefaults.takerFeeRate);
  const binTakerRate = pos.binanceTakerFeeRate ?? String(BINANCE_TAKER_FEE_RATE);

  const catchOpenFee = options.catchOpenFeeUsd != null
    ? decimal(options.catchOpenFeeUsd, 'any')
    : mul(catchOpenAmount, catchMakerRate);
  const catchCloseFee = options.catchCloseFeeUsd != null
    ? decimal(options.catchCloseFeeUsd, 'any')
    : (() => {
      const takerAmt = options.catchTakerNotional ? decimal(options.catchTakerNotional, 'nonnegative') : '0';
      const makerAmt = sub(catchCloseAmount, takerAmt);
      return add(mul(makerAmt, catchMakerRate), mul(takerAmt, catchTakerRate));
    })();
  const binOpenFee = options.binanceOpenFeeUsd != null
    ? decimal(options.binanceOpenFeeUsd, 'any')
    : mul(binOpenAmount, binTakerRate);
  const binCloseFee = options.binanceCloseFeeUsd != null
    ? decimal(options.binanceCloseFeeUsd, 'any')
    : mul(binCloseAmount, binTakerRate);

  const fees = add(add(catchOpenFee, catchCloseFee), add(binOpenFee, binCloseFee));
  const exitSpreadBps = Number(
    (pos.direction === 'long_catch' ? diffBps(binClose, catchClose) : diffBps(catchClose, binClose)).toFixed(2),
  );

  return {
    exitSpreadBps,
    realizedPnlUsd: Number(grossPnl).toFixed(4),
    feesUsd: Number(fees).toFixed(4),
    netPnlUsd: Number(sub(grossPnl, fees)).toFixed(4),
  };
}

export function pnlForPosition(
  store: Pick<WickStore, 'listOrdersForPosition' | 'listHedgesForPosition'>,
  pos: WickPositionRecord,
) {
  const missing = {
    exitSpreadBps: null,
    realizedPnlUsd: null,
    feesUsd: null,
    netPnlUsd: null,
    attentionReason: '平仓成交均价、逐单金额或手续费来源缺证，请核对原单',
  };
  if (!pos.catchCloseAvgPrice || !pos.binanceCloseAvgPrice || !pos.binanceAvgPrice) return missing;

  const orders = store.listOrdersForPosition(pos.id);
  const hedges = store.listHedgesForPosition(pos.id);
  const venueDefaults = DEFAULT_VENUE_FEE_RATES[pos.venue];
  const catchMakerRate = pos.catchMakerFeeRate ?? String(venueDefaults.makerFeeRate);
  const catchTakerRate = pos.catchTakerFeeRate ?? String(venueDefaults.takerFeeRate);
  const binTakerRate = pos.binanceTakerFeeRate ?? String(BINANCE_TAKER_FEE_RATE);

  const unwindOrders = orders.filter(order => order.role === 'unwind');
  const unwindRes = resolveFeeFromOrders(unwindOrders, pos.catchClosedQty, catchMakerRate, catchTakerRate, true);
  if (unwindRes.fee === null) return missing;

  const catchOrders = orders.filter(order => order.role === 'catch');
  let catchOpenFeeUsd: string | null = null;
  if (catchOrders.length > 0 && cmp(pos.catchQty, pos.catchClosedQty) === 0) {
    const catchRes = resolveFeeFromOrders(catchOrders, pos.catchQty, catchMakerRate, catchTakerRate, false);
    if (catchRes.fee !== null) catchOpenFeeUsd = catchRes.fee;
  }

  const binOpenAmount = pos.binanceNotional != null && cmp(pos.binanceQty, pos.binanceClosedQty) === 0
    ? pos.binanceNotional : mul(pos.binanceAvgPrice, pos.binanceClosedQty);
  const binCloseAmount = pos.binanceCloseNotional ?? mul(pos.binanceCloseAvgPrice, pos.binanceClosedQty);

  const openHedges = hedges.filter(hedge => hedge.role === 'hedge');
  const closeHedges = hedges.filter(hedge => hedge.role === 'unwind');
  const binanceOpenFeeUsd = openHedges.length > 0
    ? resolveFeeFromHedges(openHedges, pos.binanceClosedQty, binOpenAmount, binTakerRate)
    : mul(binOpenAmount, binTakerRate);
  const binanceCloseFeeUsd = closeHedges.length > 0
    ? resolveFeeFromHedges(closeHedges, pos.binanceClosedQty, binCloseAmount, binTakerRate)
    : mul(binCloseAmount, binTakerRate);

  return computePositionPnl(pos, {
    catchOpenFeeUsd,
    catchCloseFeeUsd: unwindRes.fee,
    catchTakerNotional: unwindRes.takerNotional,
    binanceOpenFeeUsd,
    binanceCloseFeeUsd,
  });
}
