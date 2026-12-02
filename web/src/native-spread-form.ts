import { CEX_VENUES, VENUES, type CexVenue, type Venue } from '../../src/contracts.ts';
import { parseNativeTicket, type NativePair } from '../../src/native-spread/model.ts';
import { isNativeBase, isNativeSymbol, nativeVenueSymbol } from '../../src/native-spread/symbols.ts';
import { canonicalBase } from '../../src/vendor/asset-identity.mjs';
import { normalizedFunding8h, quoteIsFresh, quotePrice, type PerpetualSpread } from '../../src/vendor/perpetual-spreads.ts';
import type { PerpetualPriceMode, PerpetualQuote } from '../../src/vendor/perpetual-types.ts';
import type { ExternalVenueFunding, VarStatsListing } from '../../src/var-screener/model.ts';

export const VENUE_SETTLE: Record<Venue, 'USDT' | 'USDC'> = {
  binance: 'USDT',
  bybit: 'USDT',
  okx: 'USDT',
  variational: 'USDC',
};

export interface NativeSpreadImportOptions {
  connected: boolean;
  now: number;
  staleAfterMs: number;
  priceMode: PerpetualPriceMode;
  opportunityKind: 'spread' | 'funding';
}
export type NativeSpreadImportResult = { pair: NativePair; href: string; reason: null } | { pair: null; href: null; reason: string };

const venue = (value: string): value is Venue => VENUES.includes(value as Venue);
export function nativePair(symbol: string, longVenue: string, shortVenue: string): NativePair | null {
  return isNativeSymbol(symbol) && venue(longVenue) && venue(shortVenue) && longVenue !== shortVenue ? { symbol, longVenue, shortVenue } : null;
}
export function nativeSpreadHref(pair: NativePair): string {
  return `#/native-spread/${pair.symbol}/${pair.longVenue}/${pair.shortVenue}`;
}
export function nativeOpportunity(row: Pick<PerpetualSpread, 'base' | 'long' | 'short'>): string | null {
  const pair = isNativeBase(row.base) ? nativePair(row.base + 'USDT', row.long.exchange, row.short.exchange) : null;
  if (!pair || [row.long, row.short].some(leg => leg.base !== row.base || leg.quoteCurrency !== 'USDT' || leg.symbol !== nativeVenueSymbol(leg.exchange, row.base)
    || leg.delisting || leg.comparable === false || (leg.multiplier ?? 1) !== 1 || leg.contractKind === 'quanto' || (leg.assetClass && leg.assetClass !== 'crypto'))) return null;
  return nativeSpreadHref(pair);
}

function checkNativeLeg(quote: PerpetualQuote): string | null {
  if (!venue(quote.exchange)) return '交易所不支持原生';
  if (quote.multiplier !== 1) return '倍率合约暂不支持';
  if (quote.assetClass !== 'crypto' || quote.comparable === false) return '仅支持可比加密合约';
  if (typeof quote.identitySource !== 'string' || !quote.identitySource.trim()) return '合约身份资料不足';
  if (quote.delisting === true || (typeof quote.delistingAt === 'number' && Number.isFinite(quote.delistingAt) && quote.delistingAt > 0)) return '合约已公告下架';
  if (quote.quoteCurrency !== 'USDT' || quote.contractKind === 'quanto') return '仅支持 USDT 线性永续';
  if ((quote.counterCurrency !== undefined && quote.counterCurrency !== 'USDT')
    || (quote.settlementCurrency !== undefined && quote.settlementCurrency !== 'USDT')
    || (quote.collateralCurrency !== undefined && quote.collateralCurrency !== 'USDT')) return '结算或计价币非 USDT';
  if (!isNativeBase(quote.base)) return '不在原生永续范围';
  if (quote.symbol !== nativeVenueSymbol(quote.exchange, quote.base)) return '原生合约代码不匹配';
  if (canonicalBase(quote.exchange, quote.base) !== quote.base) return '别名合约暂不支持';
  if (quote.rawBase !== undefined && (typeof quote.rawBase !== 'string' || quote.rawBase !== quote.base)) return '原生币名不匹配';
  return null;
}

export function prepareNativeSpreadImport(row: Pick<PerpetualSpread, 'base' | 'long' | 'short'>, options: NativeSpreadImportOptions): NativeSpreadImportResult {
  const unavailable = (reason: string): NativeSpreadImportResult => ({ pair: null, href: null, reason });
  if (!options.connected) return unavailable('未配置原生执行账户');
  const longProblem = checkNativeLeg(row.long);
  if (longProblem) return unavailable(`多腿：${longProblem}`);
  const shortProblem = checkNativeLeg(row.short);
  if (shortProblem) return unavailable(`空腿：${shortProblem}`);
  if (row.long.exchange === row.short.exchange || row.long.base !== row.short.base || row.base !== row.long.base) return unavailable('双腿非同标的跨所组合');
  const pair = nativePair(row.long.base + 'USDT', row.long.exchange, row.short.exchange);
  if (!pair) return unavailable('组合暂不支持原生跨所');
  for (const [side, quote] of [['多腿', row.long], ['空腿', row.short]] as const) {
    const sourceAt = options.priceMode === 'book' ? quote.bidAskAt : quote.markAt;
    if ((typeof sourceAt === 'number' && sourceAt > options.now + 5_000)
      || !quoteIsFresh(quote, options.priceMode, options.now, options.staleAfterMs)) return unavailable(`${side}报价已过期，请刷新`);
    if (quotePrice(quote, options.priceMode, side === '多腿' ? 'buy' : 'sell') === null) return unavailable(`${side}报价暂不可用`);
    if (options.opportunityKind === 'funding' && normalizedFunding8h(quote, options.now) === null) return unavailable(`${side}资金费资料不完整`);
  }
  return { pair, href: nativeSpreadHref(pair), reason: null };
}

export function varScreenerNativeHref(
  item: Pick<VarStatsListing, 'symbol' | 'category' | 'contractType' | 'fundingIntervalS' | 'fundingAnnualized'> & { externalFunding: readonly ExternalVenueFunding[] },
  preferredExtVenue?: string,
): string | null {
  if (item.category !== 'crypto' || item.contractType !== 'perpetual') return null;
  const symbol = `${item.symbol}USDT`;
  if (!isNativeSymbol(symbol)) return null;
  if (item.fundingIntervalS !== null && item.fundingIntervalS !== 3600) return null;

  const eligibleExt = item.externalFunding.filter((ext): ext is ExternalVenueFunding & { venue: CexVenue } =>
    (CEX_VENUES as readonly string[]).includes(ext.venue) && ext.symbol === nativeVenueSymbol(ext.venue, item.symbol));

  let matched: (ExternalVenueFunding & { venue: CexVenue }) | null = null;
  if (preferredExtVenue !== undefined) {
    matched = eligibleExt.find(ext => ext.venue === preferredExtVenue) ?? null;
    if (!matched) return null;
  } else if (eligibleExt.length > 0) {
    if (item.fundingAnnualized !== null && Number.isFinite(item.fundingAnnualized)) {
      let bestGap = -1;
      for (const ext of eligibleExt) {
        const gap = Math.abs(ext.annualized - item.fundingAnnualized);
        if (gap > bestGap) { bestGap = gap; matched = ext; }
      }
    } else {
      matched = eligibleExt[0]!;
    }
  }

  const cexVenue: CexVenue = matched?.venue ?? 'binance';
  let longVenue: Venue = cexVenue;
  let shortVenue: Venue = 'variational';
  if (matched && item.fundingAnnualized !== null && Number.isFinite(item.fundingAnnualized) && Number.isFinite(matched.annualized) && item.fundingAnnualized !== matched.annualized) {
    if (matched.annualized > item.fundingAnnualized) {
      longVenue = 'variational';
      shortVenue = cexVenue;
    } else {
      longVenue = cexVenue;
      shortVenue = 'variational';
    }
  }
  return `#/native-spread/${symbol}/${longVenue}/${shortVenue}`;
}

export interface NativeForm extends NativePair { mode: 'open' | 'close' | 'auto'; quantity: string; slippage: string; open: string; close: string; budget: string; rounds: string }
export function makeNativeTicket(form: NativeForm) {
  return parseNativeTicket({ symbol: form.symbol.trim().toUpperCase(), longVenue: form.longVenue, shortVenue: form.shortVenue, action: form.mode === 'close' ? 'close' : 'open',
    quantity: form.quantity.trim(), slippageBps: Number(form.slippage), ...(form.mode === 'auto' ? { automation: {
      openPercent: form.open.trim(), closePercent: form.close.trim(), maxLegUsdt: form.budget.trim(), rounds: Number(form.rounds),
    } } : {}) });
}
