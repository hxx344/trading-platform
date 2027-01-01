// 停服后用原 Binance 账户的历史终态回执结清已人工归档仓位的在途台账。无网络入口。
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { exactKeys, integer, isObject, oneOf, text } from '../contracts.ts';
import { parseOrderReport } from '../connector.ts';
import { cmp, fromUnits, isZero, units } from '../decimal.ts';
import { APYX_HEDGE_SYMBOL } from './contracts.ts';
import { ApyxExecStore } from './exec-store.ts';
import { estimatedStrcFeeUsd, hedgeAccountKey } from './exec-types.ts';
import { strcFrozenReason } from './strc-order-evidence.ts';

function matchesReportedAverage(notional: bigint, quantity: bigint, rawAverage: string): boolean {
  const difference = notional - quantity * units(rawAverage);
  const precision = 10n ** BigInt(18 - (rawAverage.split('.')[1]?.length ?? 0));
  return (difference < 0n ? -difference : difference) < quantity * precision;
}

/** 原始回执和归属取自同一账户的历史材料。保留原文件指纹、未结委托及已归档仓位的原貌。 */
export function settleArchivedHedge(store: ApyxExecStore, source: Buffer): void {
  const receipt = exactKeys(JSON.parse(source.toString('utf8')), ['environment', 'accountMode', 'uid', 'order'], ['previousFill']);
  const environment = oneOf(receipt.environment, ['mainnet'] as const, 'Binance 环境');
  const accountMode = oneOf(receipt.accountMode, ['standard', 'portfolio-margin'] as const, '原 Binance 账户模式');
  const uid = text(receipt.uid, '原 Binance UID', /^[1-9]\d{0,39}$/);
  const key = hedgeAccountKey({ venue: 'binance', environment, accountId: uid, accountMode })!;
  if (!isObject(receipt.order)) throw new Error('缺少原账户的终态订单回执');
  const order = receipt.order;
  const clientId = text(order.clientOrderId, '原客户端单号');
  const sourceHash = createHash('sha256').update(source).digest('hex');
  store.tx(() => {
    const hedge = store.getHedge(clientId);
    const pos = hedge && store.getPosition(hedge.positionId);
    if (!hedge || hedge.mode !== 'live' || !pos || pos.mode !== 'live' || pos.status !== 'closed'
      || !pos.attentionReason?.startsWith('人工核实归档')) throw new Error('只可处理已人工核实归档的实盘仓位');
    const auditKey = 'archived_strc_receipt:' + clientId;
    const previous = store.getMeta(auditKey);
    if (previous) {
      if (JSON.parse(previous).sourceHash === sourceHash) return;
      throw new Error('该委托已有不同的人工结案凭据');
    }
    if (hedge.status !== 'unknown' && hedge.status !== 'inflight') throw new Error('该委托已结清');
    if (strcFrozenReason(store, hedge)?.startsWith('STRC 原单冻结')) {
      throw new Error('归档仓位仍有冻结 STRC 原单，请在 CoW 页按原账户复核');
    }
    if ((pos.binanceAccountKey && pos.binanceAccountKey !== key)
      || store.listHedgesByPosition(pos.id).some(h => h.binanceAccountKey && h.binanceAccountKey !== key)
      || store.db.prepare('SELECT 1 FROM apyx_cow_orders WHERE position_id = ? AND binance_account_key <> ? LIMIT 1').get(pos.id, key)) {
      throw new Error('历史回执的 Binance 账户与原账冲突');
    }
    const unwind = hedge.role === 'unwind';
    if (hedge.symbol !== APYX_HEDGE_SYMBOL || hedge.side !== (unwind ? 'buy' : 'sell') || hedge.reduceOnly !== unwind
      || order.symbol !== hedge.symbol || order.side !== (unwind ? 'BUY' : 'SELL')
      || !(order.positionSide === 'SHORT' || (order.positionSide === 'BOTH' && order.reduceOnly === unwind))) {
      throw new Error('合约、买卖或开平方向与原账冲突');
    }
    const expectedOrderTypeOk = hedge.orderType === 'MARKET'
      ? order.type === 'MARKET'
      : (hedge.orderType === 'LIMIT_IOC' || hedge.orderType === 'LIMIT_GTX')
        && order.type === 'LIMIT'
        && order.timeInForce === (hedge.orderType === 'LIMIT_GTX' ? 'GTX' : 'IOC')
        && Boolean(hedge.limitPrice)
        && cmp(text(order.price, '原限价'), hedge.limitPrice!) === 0;
    if (!expectedOrderTypeOk) {
      throw new Error('原始委托类型、限价或有效方式与本地发送记录不符');
    }
    const status = oneOf(order.status, ['FILLED', 'CANCELED', 'EXPIRED', 'EXPIRED_IN_MATCH', 'REJECTED'] as const, '原委托终态');
    const created = integer(order.time, 0, Number.MAX_SAFE_INTEGER, '交易所委托创建时间');
    // 实盘连接器允许校时最多 300s，加 Binance 签名请求的 5s 接收窗口。
    if (Math.abs(created - hedge.sentAt) > 305_000) throw new Error('原始委托创建时间与该次发送不符');
    const filled = text(order.executedQty, '成交数量');
    const report = parseOrderReport({
      clientOrderId: clientId, remoteId: text(order.orderId, '原交易所单号', /^[1-9]\d*$/), symbol: order.symbol, side: hedge.side,
      quantity: order.origQty, filledQuantity: filled, averagePrice: isZero(filled) ? null : order.avgPrice,
      status: status === 'FILLED' ? 'filled' : status === 'REJECTED' ? 'rejected' : status === 'CANCELED' ? 'canceled' : 'expired',
      terminal: true, updatedAt: order.updateTime,
    }, { ...hedge, quantity: hedge.qty }, hedge.remoteId);
    const reviewedAt = Date.now();
    const filledUnits = units(filled);
    const rawAvg = text(order.avgPrice, '原始均价');
    const quote = text(order.cumQuote, '交易所累计成交额');
    const notional = units(quote) * units('1');
    const limit = hedge.limitPrice ? units(hedge.limitPrice) : null;
    const previousQty = units(hedge.filledQty);
    let previousValue = 0n;
    if (previousQty > 0n || receipt.previousFill !== undefined) {
      const previous = exactKeys(receipt.previousFill, ['executedQty', 'cumQuote']);
      previousValue = units(text(previous.cumQuote, '前次累计成交额')) * units('1');
      if (units(text(previous.executedQty, '前次累计成交量')) !== previousQty || (previousQty === 0n ? previousValue !== 0n
        : !hedge.avgPrice || previousValue <= 0n || !matchesReportedAverage(previousValue, previousQty, hedge.avgPrice))) {
        throw new Error('前次原始成交额与已记成交数量或均价冲突');
      }
    }
    const addedQty = filledUnits - previousQty, addedValue = notional - previousValue;
    if (report.updatedAt < created || report.updatedAt > reviewedAt + 300_000 || (report.status === 'filled' && cmp(filled, hedge.qty) !== 0)
      || (report.status === 'rejected' && !isZero(filled)) || addedQty < 0n || (addedQty === 0n ? addedValue !== 0n : addedValue <= 0n)
      || (filledUnits === 0n ? notional !== 0n || !isZero(rawAvg) : notional <= 0n || !matchesReportedAverage(notional, filledUnits, rawAvg))
      || (limit !== null && (unwind ? previousValue > previousQty * limit || addedValue > addedQty * limit
        : previousValue < previousQty * limit || addedValue < addedQty * limit))) {
      throw new Error('终态成交量与原委托或持仓账冲突');
    }
    // 旧仓位的均价可能多次加权了同一单的累计价。用各委托最后一笔累计回报重建方向合计。
    let totalQty = filledUnits, totalValue = notional;
    for (const other of store.listHedgesByPosition(pos.id)) {
      if (other.role !== hedge.role || other.clientOrderId === clientId || isZero(other.filledQty)) continue;
      if (other.mode !== 'live' || !other.avgPrice) throw new Error('其他 STRC 委托缺少可核实的成交账');
      const otherQty = units(other.filledQty);
      const audit = store.getMeta('archived_strc_receipt:' + other.clientOrderId);
      totalQty += otherQty;
      totalValue += audit ? units(JSON.parse(audit).cumQuote) * units('1') : otherQty * units(other.avgPrice);
    }
    const expected = units(unwind ? pos.unwoundStrcQty : pos.hedgedStrcQty) + filledUnits - units(hedge.filledQty);
    if (totalQty !== expected || (unwind && totalQty > units(pos.hedgedStrcQty))) throw new Error('逐单成交量无法核清仓位累计，保留原账');
    const avg = totalQty > 0n ? fromUnits((totalValue + totalQty / 2n) / totalQty) : null;
    const fee = Math.max(hedge.feeUsd ?? 0, estimatedStrcFeeUsd(quote));
    store.setMeta(auditKey, JSON.stringify({ sourceHash, reviewedAt, accountKey: key, report, cumQuote: quote,
      previousCumQuote: fromUnits(previousValue / units('1')), hedge, position: pos }));
    store.db.prepare('UPDATE apyx_hedges SET binance_account_key = ? WHERE client_order_id = ?').run(key, clientId);
    store.updateHedge({ ...hedge, remoteId: report.remoteId, filledQty: report.filledQuantity,
      avgPrice: report.averagePrice, feeUsd: fee, ackAt: report.updatedAt,
      status: report.status === 'filled' ? 'filled' : !isZero(filled) ? 'partial' : report.status === 'rejected' ? 'rejected' : 'canceled',
      error: '已凭原账户历史终态回执人工结案' });
    store.updatePosition({ ...pos, ...(unwind ? { unwoundStrcQty: fromUnits(totalQty), unwindAvgPrice: avg }
      : { hedgedStrcQty: fromUnits(totalQty), hedgeAvgPrice: avg }),
      hedgeFeeUsd: Number((pos.hedgeFeeUsd + fee - (hedge.feeUsd ?? 0)).toFixed(4)), updatedAt: Math.max(pos.updatedAt, reviewedAt) });
  });
}

if (import.meta.main) {
  const [database, receiptFile] = process.argv.slice(2);
  if (!database || !receiptFile || !statSync(database).isFile()) throw new Error('需要已有执行库及原账户回执文件路径');
  const source = readFileSync(receiptFile);
  const store = new ApyxExecStore(database);
  try { settleArchivedHedge(store, source); } finally { store.close(); }
}
