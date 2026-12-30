import { cmp, decimal } from '../../../src/decimal.ts';
import type { NativeLegDetail, NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { recent } from './native-amount.ts';

// details 已将面值、1000PEPE 价格和数量归一到基础币。盘口失效不能用一档推测其余档。
export function bookIssue(leg: NativeLegDetail, now: number) {
  if (leg.depthKind !== 'clob') return '询价合约';
  if (leg.quoteStale || !recent(leg.quoteTime, now)) return '盘口已过期';
  if (!leg.topAsks?.length || !leg.topBids?.length) return '缺少双侧深度';
  try {
    if (!leg.ask || !leg.bid || cmp(leg.bid, leg.ask) >= 0
      || cmp(leg.topAsks[0].price, leg.ask) || cmp(leg.topBids[0].price, leg.bid)) return '盘口与报价不符';
    for (const rows of [leg.topAsks, leg.topBids]) {
      for (const [i, row] of rows.entries()) {
        decimal(row.quantity, 'positive');
        decimal(row.price, 'positive');
        if (i && cmp(row.price, rows[i - 1].price) !== (rows === leg.topAsks ? 1 : -1)) return '盘口档位失序';
      }
    }
  } catch { return '盘口数据无效'; }
  return '';
}

// 目标数量不足时服务仍会返回部分成交均价。仅显示已证实双腿足量的本次数量。
export function completeOpenDepth(data: NativeSpreadDetails, quantity: string, now: number) {
  const { long, short } = data;
  if (!data.quantity || !long.quoteTime || !short.quoteTime || Math.abs(long.quoteTime - short.quoteTime) > 5_000
    || !recent(data.fetchedAt, now) || !data.pair.execOpenSpreadPct || long.assetClass && short.assetClass && long.assetClass !== short.assetClass) return false;
  try {
    const target = decimal(quantity.trim(), 'positive');
    return data.quantity === target && [long, short].every(leg => {
      if (leg.depthKind === 'olp_tiers') {
        const quote = leg.indicative;
        return leg.venue === 'variational' && !leg.authRequired && quote && quote.qty === target
          && !leg.quoteStale && recent(leg.quoteTime, now) && recent(quote.receivedAt, now)
          && quote.bid === leg.bid && quote.ask === leg.ask;
      }
      const row = leg.impacts.find(item => item.label === '目标数量' && item.targetQuantity === target);
      return !bookIssue(leg, now) && row && (leg.side === 'long' ? row.buySufficient : row.sellSufficient);
    });
  } catch { return false; }
}
