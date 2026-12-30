import { VENUE_SETTLE_ASSET } from '../../../src/core/venues.ts';
import { D } from '../../../src/crossex/pair-pricing.ts';
import { nativeBaseOf, nativeVenueSymbol, verifiedEquityBase } from '../../../src/live/native-symbols.ts';
import type { NativePortfolioView } from '../../../src/dual-leg/native-portfolio.ts';
import type { NativeLegDetail, NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import type { NativePair } from '../../../src/native-contracts.ts';
import { quantityGrid } from '../../../src/native-spread/ladder.ts';
import { entrySymbols } from '../crossex/crossex-entry.ts';
import { feeValue } from '../native-spread/native-cost.ts';
import { instrument, recent } from '../native-spread/native-amount.ts';
import { nativeLegLive, nativeReadState } from '../native-spread/native-spread-form.ts';
import { amount, available, evaluate, sweep, type Leg } from './comparison-depth.ts';
import { comparisonIssue, mapSelection } from './comparison-mapping.ts';

function levels(detail: NativeLegDetail, side: 'long' | 'short', pair: NativePair, now: number): Leg['levels'] {
  const venue = side === 'long' ? pair.longVenue : pair.shortVenue;
  const raw = nativeVenueSymbol(venue, pair.symbol);
  if (detail.venue !== venue || detail.side !== side || detail.venueSymbol !== raw ||
    detail.settleAsset !== VENUE_SETTLE_ASSET[venue] ||
    (detail.assetClass && detail.assetClass !== (verifiedEquityBase(venue, raw) ? 'equity' : 'crypto'))) {
    throw new Error('原生合约、资产类别或结算币不符');
  }
  if (detail.depthKind !== 'clob') throw new Error('询价合约没有普通订单簿');
  if (detail.quoteStale !== false || !recent(detail.quoteTime, now, 5999) || detail.quoteTime > now + 1000) {
    throw new Error('原生盘口缺失或已过期');
  }
  if (!detail.spec?.catalogVersion) throw new Error('原生执行目录或合约面值待核');
  const { topBids, topAsks } = detail;
  if (!topAsks?.length || !topBids?.length || !amount(detail.ask).gt(amount(detail.bid)) ||
    !amount(topAsks[0].price).eq(detail.ask!) || !amount(topBids[0].price).eq(detail.bid!)) {
    throw new Error('原生深度缺失、交叉或与一档不符');
  }
  for (const book of [topBids, topAsks]) {
    for (const [index, level] of book.entries()) {
      amount(level.quantity);
      const px = amount(level.price);
      if (index && (book === topBids ? px.gte(book[index - 1].price) : px.lte(book[index - 1].price))) {
        throw new Error('原生盘口档位失序');
      }
    }
  }
  // details has already converted OKX lots and 1000PEPE packs to base quantity and unit price.
  return (side === 'long' ? topAsks : topBids).map(({ price, quantity }) => [price, quantity]);
}

function funds(leg: NativeLegDetail, symbol: string, portfolio: NativePortfolioView | null) {
  const assumed = { leverage: new D(1), source: '假设 1×', available: null };
  if (!leg.bound || !portfolio) return assumed;
  const account = portfolio.accounts.find(a => a.venue === leg.venue);
  if (!account || !nativeLegLive(portfolio, account, false)) return assumed;
  const positions = portfolio.legs.filter(p => p.venue === leg.venue && p.venueSymbol === leg.venueSymbol &&
    p.symbol === symbol && p.side === leg.side && nativeLegLive(portfolio, p, false));
  const leverage = positions.length === 1 && positions[0].leverage ? amount(positions[0].leverage) : null;
  const { balance } = account;
  const live = nativeReadState(balance, false, portfolio.now, 2 * portfolio.readEveryMs + portfolio.timeoutMs) === 'live';
  const cash = live && balance.data?.currency === leg.settleAsset ? balance.data.available
    : live && leg.settleAsset === 'USDT' ? balance.data?.usdt?.available : null;
  return {
    leverage: leverage ?? assumed.leverage, source: leverage ? '持仓 ' + leverage.toFixed() + '×' : assumed.source,
    available: cash == null ? null : amount(cash, true),
  };
}

export function nativeEstimate(pair: NativePair, data: NativeSpreadDetails, portfolio: NativePortfolioView | null,
  quantity: string, now: number) {
  return evaluate(() => {
    const { long, short } = data;
    if (pair.symbol !== data.symbol || nativeBaseOf(pair.symbol) !== data.base || pair.longVenue !== data.longVenue ||
      pair.shortVenue !== data.shortVenue || pair.longVenue === pair.shortVenue || !recent(data.fetchedAt, now)) {
      return { error: '原生双腿与当前组合不符或详情已过期' };
    }
    const mapped = mapSelection({ channel: 'native-spread', pair });
    if ('error' in mapped) return mapped;
    const error = comparisonIssue(entrySymbols(mapped.contracts)!);
    if (error) return { error };
    const asks = levels(long, 'long', pair, now), bids = levels(short, 'short', pair, now);
    if (Math.abs(long.quoteTime! - short.quoteTime!) > 2000) return { error: '原生两腿行情相差超过 2 秒' };
    if (long.settleAsset !== short.settleAsset || data.pair.crossSettlement) return { error: '原生两腿跨币结算，缺少同步汇率' };
    const grid = quantityGrid([instrument(long, pair.symbol), instrument(short, pair.symbol)]);
    const limits = { step: amount(grid.step), min: amount(grid.minQuantity), max: amount(grid.maxQuantity) };
    const { row, fill, max } = sweep(
      { ...limits, levels: asks, at: long.quoteTime!, minValue: amount(grid.longMinimum, true) },
      { ...limits, levels: bids, at: short.quoteTime!, minValue: amount(grid.shortMinimum, true) },
      quantity, long.settleAsset);
    if (!max) return row;
    const a = funds(long, pair.symbol, portfolio), b = funds(short, pair.symbol, portfolio);
    const feeA = feeValue(long, now), feeB = feeValue(short, now);
    row.feeSource = feeA && feeB ? '公开 ' + feeA + ' / ' + feeB + ' bp' : '缺有效公开吃单费率';
    row.marginSource = '成交均价 · ' + a.source + ' / ' + b.source;
    if (fill) {
      if (feeA && feeB) row.fees = fill.buy.times(feeA).plus(fill.sell.times(feeB)).div(10_000).toFixed();
      const margin = fill.buy.div(a.leverage).plus(fill.sell.div(b.leverage));
      row.margin = margin.toFixed();
      row.utilization = fill.buy.div(margin).toFixed();
    }
    if (a.available && b.available) {
      // Highest observed price on each consumed side gives an upper bound for per-unit initial margin.
      const limit = D.min(max, a.available.times(a.leverage).div(asks[asks.length - 1][0]),
        b.available.times(b.leverage).div(bids[0][0]));
      available(row, '分账户 · 多' + a.source + ' / 空' + b.source, limit);
    } else row.capacitySource = !long.bound || !short.bound ? '交易账户未绑定' : '缺同币可用余额或新鲜持仓';
    return row;
  });
}
