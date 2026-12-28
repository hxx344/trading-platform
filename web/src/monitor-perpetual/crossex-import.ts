// 借鉴工作台 7745181 modules/monitor/lib/crossex-import.ts。只传两份合约代码，不传委托参数。
import { isPairSelectionVenue, isTradingVenue, UNSUPPORTED_HYPERLIQUID_PAIR } from '../../../src/crossex/types.ts';
import { verifiedPepePair } from '../../../src/live/pepe-units.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT } from '../../../src/crossex/pepe.ts';
import { crossExContract } from '../../../src/crossex/entry-identity.ts';
import { normalizedFunding8h, quoteIsFresh, quotePrice, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { NativeSpreadImportOptions } from '../native-spread/native-spread-form.ts';

type Options = Omit<NativeSpreadImportOptions, 'connected'>;
type Result = { href: string; reason: null; marketOnly: boolean } | { href: null; reason: string; marketOnly: false; hidden?: true };

export function prepareCrossExImport(row: Pick<PerpetualSpread, 'base' | 'long' | 'short'>, options: Options): Result {
  const unavailable = (reason: string): Result => ({ href: null, reason, marketOnly: false });
  const { long, short } = row;
  if (long.exchange === 'hyperliquid' || short.exchange === 'hyperliquid') {
    return { href: null, reason: UNSUPPORTED_HYPERLIQUID_PAIR, marketOnly: false, hidden: true };
  }
  const base = long.assetClass === 'equity' ? row.base.replace(/^EQUITY:/, '') : row.base;
  if (!/^[A-Z0-9]{1,30}$/.test(base) || long.assetClass !== short.assetClass || long.base !== row.base
    || short.base !== row.base || long.exchange === short.exchange) return unavailable('仅支持同标的跨所组合');

  const pepe = verifiedPepePair(long, short);
  if (!pepe && base === 'PEPE' && (long.exchange === 'binance' || short.exchange === 'binance')) return unavailable('未核对的 PEPE 合约组合');
  const symbols: string[] = [];
  let marketOnly = false;
  for (const [side, leg, action] of [['多腿', long, 'buy'], ['空腿', short, 'sell']] as const) {
    const venue = leg.exchange.toUpperCase();
    if (!isPairSelectionVenue(venue) || venue.toLowerCase() !== leg.exchange) return unavailable(side + '场所未接入');
    if ((!pepe && leg.multiplier !== 1) || leg.contractKind === 'quanto' || leg.comparable === false || !leg.identitySource?.trim()) return unavailable(side + '非已核对的等量合约');
    if (leg.delisting || (leg.delistingAt ?? 0) > 0) return unavailable(side + '已公告下架');
    const symbol = pepe ? (venue === 'BINANCE' ? BN_PEPE_CONTRACT : OK_PEPE_CONTRACT) : crossExContract(leg, base, venue);
    if (!symbol) return unavailable(side + '合约不匹配');
    const sourceAt = options.priceMode === 'book' ? leg.bidAskAt : leg.markAt;
    if ((sourceAt ?? 0) > options.now + 5000 || !quoteIsFresh(leg, options.priceMode, options.now, options.staleAfterMs)
      || quotePrice(leg, options.priceMode, action) === null) return unavailable(side + '报价无效或已过期');
    if (options.opportunityKind === 'funding' && normalizedFunding8h(leg, options.now) === null) return unavailable(side + '资金费资料不完整');
    symbols.push(symbol);
    marketOnly ||= !isTradingVenue(venue);
  }
  return { href: '#/crossex/' + symbols.join('/'), reason: null, marketOnly };
}
