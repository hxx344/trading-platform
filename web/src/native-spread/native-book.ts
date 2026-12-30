import { cmp, decimal } from '../../../src/decimal.ts';
import type { NativeLegDetail, NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { recent } from './native-amount.ts';

// portfolio.now 已从状态快照推进至当前。详情与状态请求可能先后到达，不能因慢响应倒退判龄。
// 浏览器只提供经过时长；无账户快照时，从本次详情的服务时间起算。
export function nativeBookNow(serverNow: number | undefined, fetchedAt: number | undefined, receivedAt: number | null, localNow: number) {
  const server = serverNow && Number.isSafeInteger(serverNow) && serverNow > 0 ? serverNow : NaN;
  if (!fetchedAt || !Number.isSafeInteger(fetchedAt) || fetchedAt < 0 || !Number.isSafeInteger(receivedAt)
    || receivedAt == null || !Number.isFinite(localNow) || fetchedAt > server + 5_000) return server;
  const advanced = fetchedAt + Math.max(0, localNow - receivedAt);
  return Number.isFinite(server) ? Math.max(server, advanced) : advanced;
}

export function nativeQuoteStale(leg: NativeLegDetail, now: number) {
  const publicTier = leg.depthKind === 'olp_tiers' && !leg.indicative;
  return leg.quoteStale || !recent(leg.quoteTime, now, publicTier ? 600_000 : 30_000)
    || (!!leg.indicative && !recent(leg.indicative.receivedAt, now));
}

// details 已将面值、1000PEPE 价格和数量归一到基础币。盘口失效不能用一档推测其余档。
export function bookIssue(leg: NativeLegDetail, now: number) {
  if (leg.depthKind !== 'clob') return '询价合约';
  if (nativeQuoteStale(leg, now)) return '盘口已过期';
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
          && !nativeQuoteStale(leg, now)
          && quote.bid === leg.bid && quote.ask === leg.ask;
      }
      const row = leg.impacts.find(item => item.label === '目标数量' && item.targetQuantity === target);
      return !bookIssue(leg, now) && row && (leg.side === 'long' ? row.buySufficient : row.sellSufficient);
    });
  } catch { return false; }
}
