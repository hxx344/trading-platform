import { CEX_VENUES, VENUES, VENUE_NAMES, VENUE_SETTLE_ASSET, type CexVenue, type SettleAsset, type Venue } from '../../../src/contracts.ts';
import { cmp, fromUnits, units } from '../../../src/decimal.ts';
import {
  DEX_FUNDING_RULE_VENUES, FIRST_LEG_MAKER_VENUES, FUNDING_RULE_VENUES, NATIVE_FUNDING_MAX_PAIRS,
  nativeMakerLeadIsShort, parseNativeTicket, supportsFirstLegMaker,
  type NativeLadder, type NativeLevel, type NativeOpenStrategyId, type NativePair, type NativeTicket,
} from '../../../src/native-contracts.ts';
import type { NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import type { NativePositionAssetClass } from '../../../src/connector.ts';
import type { BalanceCurrency, NativePortfolioView, NativeReadSlot, NativeSpreadPositionPair } from '../../../src/dual-leg/native-portfolio.ts';
import { isDynamicNativeSymbol, isNativeBase, isNativeSymbol, isVenueExcludedTicker, knownEquityTickerOf, nativeBaseOf, nativeVenueSymbol, normalizeNativeSymbol, verifiedEquityBase } from '../../../src/live/native-symbols.ts';
import { verifiedPepePair } from '../../../src/live/pepe-units.ts';
import { canonicalBase } from '../../../src/vendor/asset-identity.mjs';
import { isQuoteReduceOnly, normalizedFunding8h, quoteIsFresh, quotePrice, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualPriceMode, PerpetualQuote } from '../../../src/vendor/perpetual-types.ts';
import type { ExternalVenueFunding, VarScreenerItem, VarStatsListing } from '../../../src/var-screener/model.ts';

import { nativePair, nativeSpreadHref } from '../native-pair-route.ts';
import { formatGroupedDecimalFast } from '../shared/fast-format.ts';
import { nativeOpenAmount } from './native-amount.ts';

export {
  DEX_FUNDING_RULE_VENUES, FIRST_LEG_MAKER_VENUES, FUNDING_RULE_VENUES,
  nativeMakerLeadIsShort, nativePair, nativeSpreadHref, supportsFirstLegMaker,
};
export const VENUE_SETTLE: Record<Venue, SettleAsset> = VENUE_SETTLE_ASSET;

export interface NativeSpreadImportOptions {
  connected: boolean;
  now: number;
  staleAfterMs: number;
  priceMode: PerpetualPriceMode;
  opportunityKind: 'spread' | 'funding';
}
export type NativeSpreadImportResult = { pair: NativePair; href: string; reason: null } | { pair: null; href: null; reason: string };

const venue = (value: string): value is Venue => VENUES.includes(value as Venue);
function nativeSpreadTicker(base: string, assetClass?: string): string {
  return assetClass === 'equity' && base.startsWith('EQUITY:') ? base.slice(7) : base;
}
function nativeTargetVenue(exchange: string, assetClass?: string): Venue | null {
  if (exchange === 'entropy') return assetClass === 'equity' ? 'hyperliquid' : null;
  return venue(exchange) ? exchange : null;
}
/** 除三大主 CEX 与 Variational 外，其余场所遇到与股票目录重名的标的禁止退回加密合约（与后端市场解析一致）。 */
function isEquityCollidingCrypto(targetVenue: Venue, ticker: string): boolean {
  return !(CEX_VENUES as readonly string[]).includes(targetVenue)
    && targetVenue !== 'variational'
    && knownEquityTickerOf(ticker) !== null;
}
function matchesVenueCurrency(
  targetVenue: Venue,
  quote: Pick<PerpetualQuote, 'quoteCurrency' | 'counterCurrency' | 'settlementCurrency' | 'collateralCurrency'>,
): boolean {
  const settle = VENUE_SETTLE_ASSET[targetVenue];
  // Hyperliquid 主盘标的（除 HYPE/PURR 外）在行情目录中按 USDT 计价、以 USDC 结算；其余场所计价与结算币一致。
  const quoteOk = quote.quoteCurrency === settle
    || (targetVenue === 'hyperliquid' && quote.quoteCurrency === 'USDT' && (quote.settlementCurrency === undefined || quote.settlementCurrency === 'USDC'));
  if (!quoteOk) return false;
  if (quote.counterCurrency !== undefined && quote.counterCurrency !== settle && !(targetVenue === 'hyperliquid' && quote.counterCurrency === 'USDT')) return false;
  if (quote.settlementCurrency !== undefined && quote.settlementCurrency !== settle) return false;
  if (quote.collateralCurrency !== undefined && quote.collateralCurrency !== settle) return false;
  return true;
}

export function nativeOpportunity(row: Pick<PerpetualSpread, 'base' | 'long' | 'short'>): string | null {
  const longClass = row.long.assetClass ?? 'crypto';
  const shortClass = row.short.assetClass ?? 'crypto';
  if (longClass !== shortClass) return null;
  const ticker = nativeSpreadTicker(row.base, longClass);
  const longVenue = nativeTargetVenue(row.long.exchange, longClass);
  const shortVenue = nativeTargetVenue(row.short.exchange, shortClass);
  const pair = isNativeBase(ticker) && longVenue && shortVenue ? nativePair(ticker + 'USDT', longVenue, shortVenue) : null;
  if (!pair) return null;
  const verified = verifiedPepePair(row.long, row.short);
  if (ticker === 'PEPE' && [longVenue, shortVenue].includes('binance') && !verified) return null;
  const legs = [[row.long, longVenue!], [row.short, shortVenue!]] as const;
  if (legs.some(([leg, targetVenue]) => leg.base !== row.base
    || !matchesVenueCurrency(targetVenue, leg)
    || isVenueExcludedTicker(targetVenue, ticker)
    || ((leg.assetClass === undefined || leg.assetClass === 'crypto') && isEquityCollidingCrypto(targetVenue, ticker))
    || leg.symbol !== nativeVenueSymbol(targetVenue, ticker)
    || canonicalBase(leg.exchange, ticker) !== ticker
    || leg.delisting || (typeof leg.delistingAt === 'number' && Number.isFinite(leg.delistingAt) && leg.delistingAt > 0)
    || leg.reduceOnly === true || leg.identityVerified === false
    || leg.comparable === false || (!verified && (leg.multiplier ?? 1) !== 1) || leg.contractKind === 'quanto'
    || !(leg.assetClass === undefined || leg.assetClass === 'crypto' || (leg.assetClass === 'equity' && verifiedEquityBase(leg.exchange, leg.symbol) === ticker)))) return null;
  return nativeSpreadHref(pair);
}

function checkNativeLeg(quote: PerpetualQuote, scaled: boolean): string | null {
  const targetVenue = nativeTargetVenue(quote.exchange, quote.assetClass);
  if (!targetVenue) return '交易所不支持原生';
  if (!scaled && (quote.multiplier !== 1 || (targetVenue === 'binance' && quote.base === 'PEPE'))) return '未核对的倍率合约';
  const ticker = nativeSpreadTicker(quote.base, quote.assetClass);
  const isCrypto = quote.assetClass === 'crypto';
  const isVerifiedEquity = quote.assetClass === 'equity' && verifiedEquityBase(quote.exchange, quote.symbol) === ticker;
  if ((!isCrypto && !isVerifiedEquity) || quote.comparable === false || quote.identityVerified === false) return '仅支持可比加密或已核对 1:1 股票/ETF 合约';
  if (typeof quote.identitySource !== 'string' || !quote.identitySource.trim()) return '合约身份资料不足';
  if (quote.delisting === true || (typeof quote.delistingAt === 'number' && Number.isFinite(quote.delistingAt) && quote.delistingAt > 0)) return '合约已公告下架';
  if (quote.reduceOnly === true) return '合约当前仅限减仓';
  if (quote.contractKind === 'quanto') return '暂不支持双币/Quanto 合约';
  const settle = VENUE_SETTLE_ASSET[targetVenue];
  if (!matchesVenueCurrency(targetVenue, quote)) return `结算或计价币不符合该场所（须为 ${settle}）`;
  if (!isNativeBase(ticker) || isVenueExcludedTicker(targetVenue, ticker)) return '不在原生永续范围';
  if (isCrypto && isEquityCollidingCrypto(targetVenue, ticker)) return '该场所同名标的为已核对股票代码，不支持按加密合约导入';
  if (quote.symbol !== nativeVenueSymbol(targetVenue, ticker)) return '原生合约代码不匹配';
  if (canonicalBase(quote.exchange, ticker) !== ticker) return '别名合约暂不支持';
  if (quote.rawBase !== undefined && (typeof quote.rawBase !== 'string' || quote.rawBase !== (scaled ? '1000PEPE' : ticker))) return '原生币名不匹配';
  return null;
}

export function prepareNativeSpreadImport(row: Pick<PerpetualSpread, 'base' | 'long' | 'short'>, options: NativeSpreadImportOptions): NativeSpreadImportResult {
  const unavailable = (reason: string): NativeSpreadImportResult => ({ pair: null, href: null, reason });
  if (!options.connected) return unavailable('未配置原生执行账户');
  const verified = verifiedPepePair(row.long, row.short);
  const longProblem = checkNativeLeg(row.long, verified && row.long.exchange === 'binance');
  if (longProblem) return unavailable(`多腿：${longProblem}`);
  const shortProblem = checkNativeLeg(row.short, verified && row.short.exchange === 'binance');
  if (shortProblem) return unavailable(`空腿：${shortProblem}`);
  if (row.long.assetClass !== row.short.assetClass) return unavailable('双腿资产类别不一致，不可跨类配对');
  const longVenue = nativeTargetVenue(row.long.exchange, row.long.assetClass);
  const shortVenue = nativeTargetVenue(row.short.exchange, row.short.assetClass);
  if (!longVenue || !shortVenue || longVenue === shortVenue || row.long.exchange === row.short.exchange || row.long.base !== row.short.base || row.base !== row.long.base) return unavailable('双腿非同标的跨所组合');
  const ticker = nativeSpreadTicker(row.long.base, row.long.assetClass);
  const pair = nativePair(ticker + 'USDT', longVenue, shortVenue);
  if (!pair) return unavailable('组合暂不支持原生跨所');
  for (const [side, quote] of [['多腿', row.long], ['空腿', row.short]] as const) {
    if (isQuoteReduceOnly(quote, options.now)) return unavailable(`${side}：合约当前仅限减仓`);
    const sourceAt = options.priceMode === 'book' ? quote.bidAskAt : quote.markAt;
    if ((typeof sourceAt === 'number' && sourceAt > options.now + 5_000)
      || !quoteIsFresh(quote, options.priceMode, options.now, options.staleAfterMs)) return unavailable(`${side}报价已过期，请刷新`);
    if (quotePrice(quote, options.priceMode, side === '多腿' ? 'buy' : 'sell') === null) return unavailable(`${side}报价暂不可用`);
    if (options.opportunityKind === 'funding' && normalizedFunding8h(quote, options.now) === null) return unavailable(`${side}资金费资料不完整`);
  }
  return { pair, href: nativeSpreadHref(pair), reason: null };
}

/** Var 筛选「跨所」跳转可选的对手场所。 */
const SCREENER_PEER_VENUES = [...CEX_VENUES, 'hyperliquid', 'aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz'] as const;
type ScreenerPeerVenue = CexVenue | 'hyperliquid' | 'aster' | 'bitget' | 'gate' | 'lighter' | 'rh-lighter' | 'hl-xyz';

export function varScreenerNativeHref(
  item: Pick<VarStatsListing, 'symbol' | 'category' | 'contractType' | 'fundingAnnualized'> & { externalFunding: readonly ExternalVenueFunding[] },
  preferredExtVenue?: string,
): string | null {
  if (item.contractType !== 'perpetual') return null;
  const isCrypto = item.category === 'crypto';
  const isVerifiedEquity = (item.category === 'equity' || item.category === 'etf') && knownEquityTickerOf(item.symbol) === item.symbol;
  if (!isCrypto && !isVerifiedEquity) return null;
  if (item.symbol.length > 16) return null;
  const symbol = `${item.symbol}USDT`;
  if (!isNativeSymbol(symbol)) return null;

  // 对手场所：三家 CEX 与 Hyperliquid。合约名须与原生跨所要下单的那个一致（Hyperliquid 的 kPEPE 这类换算合约因此排除）。
  // Hyperliquid 的股票 / ETF 合约在 io 盘，筛选数据里记在 Entropy 场所下（合约名 io:<代码>），按 Entropy 的已核对清单认。
  const eligibleExt = item.externalFunding.flatMap(ext => {
    const peer = ext.venue === 'entropy' ? (isVerifiedEquity ? 'hyperliquid' : null) : ext.venue;
    if (peer === null || !(SCREENER_PEER_VENUES as readonly string[]).includes(peer)) return [];
    if (!nativePair(symbol, peer, 'variational')) return [];
    if (isVenueExcludedTicker(peer as ScreenerPeerVenue, item.symbol)) return [];
    if (isCrypto && isEquityCollidingCrypto(peer as ScreenerPeerVenue, item.symbol)) return [];
    if (ext.symbol !== nativeVenueSymbol(peer as ScreenerPeerVenue, item.symbol)) return [];
    if (isVerifiedEquity && verifiedEquityBase(ext.venue, ext.symbol) !== item.symbol) return [];
    return [{ ...ext, peer: peer as ScreenerPeerVenue }];
  });
  if (isVerifiedEquity && eligibleExt.length === 0) return null;

  let matched: (ExternalVenueFunding & { peer: ScreenerPeerVenue }) | null = null;
  if (preferredExtVenue !== undefined) {
    matched = eligibleExt.find(ext => ext.venue === preferredExtVenue || ext.peer === preferredExtVenue) ?? null;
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

  const cexVenue: ScreenerPeerVenue = matched?.peer ?? 'binance';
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
  const pair = nativePair(symbol, longVenue, shortVenue);
  return pair ? nativeSpreadHref(pair) : null;
}

export interface VarNativeSpreadImportMeta {
  varItem: Pick<VarScreenerItem, 'symbol' | 'category' | 'contractType' | 'marketStatus' | 'quoteStale'>;
  varSide: 'long' | 'short';
  extVenue: string;
  extSymbol: string;
  extQuote: PerpetualQuote;
  restAt: number | null;
  restStaleAfterMs: number;
}

/** 合约价差资金费模式中含 Variational 组合的「原生套利」跳转校验（保留行内既有做多/做空方向）。 */
export function prepareVarNativeSpreadImport(
  meta: VarNativeSpreadImportMeta,
  options: Pick<NativeSpreadImportOptions, 'connected' | 'now'>,
): NativeSpreadImportResult {
  const unavailable = (reason: string): NativeSpreadImportResult => ({ pair: null, href: null, reason });
  if (!options.connected) return unavailable('未配置原生执行账户');
  const { varItem, varSide, extVenue, extSymbol, extQuote, restAt, restStaleAfterMs } = meta;
  if (varItem.contractType !== 'perpetual') return unavailable('Var 非永续合约暂不支持');
  if (varItem.marketStatus === 'closed') return unavailable('Var 标的当前休市');
  if (varItem.quoteStale || restAt === null || !Number.isFinite(restAt) || restAt > options.now + 5_000 || options.now - restAt > restStaleAfterMs) {
    return unavailable('Var 统计已过期，请刷新');
  }
  const isCrypto = varItem.category === 'crypto';
  const isVerifiedEquity = (varItem.category === 'equity' || varItem.category === 'etf') && knownEquityTickerOf(varItem.symbol) === varItem.symbol;
  if (!isCrypto && !isVerifiedEquity) return unavailable('仅支持 1:1 加密或已核对股票/ETF');
  if (varItem.symbol.length > 16) return unavailable('不在原生永续范围');
  const symbol = `${varItem.symbol}USDT`;
  if (!isNativeSymbol(symbol)) return unavailable('不在原生永续范围');

  const peer = extVenue === 'entropy' ? (isVerifiedEquity ? 'hyperliquid' : null) : extVenue;
  if (peer === null || !(SCREENER_PEER_VENUES as readonly string[]).includes(peer)) {
    return unavailable('外所暂不支持 Var 原生跨所');
  }
  if (isVenueExcludedTicker(peer as ScreenerPeerVenue, varItem.symbol)) {
    return unavailable('该外所同名合约标的与通用永续不同');
  }
  if (isCrypto && isEquityCollidingCrypto(peer as ScreenerPeerVenue, varItem.symbol)) {
    return unavailable('该外所同名标的为已核对股票代码，不支持按加密合约导入');
  }
  if (extQuote.comparable === false || extQuote.identityVerified === false) {
    return unavailable('外所合约不可比');
  }
  if ((extQuote.multiplier ?? 1) !== 1) {
    return unavailable('外所倍率合约暂不支持');
  }
  if (extQuote.contractKind === 'quanto') {
    return unavailable('外所双币/Quanto 合约暂不支持');
  }
  if (!matchesVenueCurrency(peer as ScreenerPeerVenue, extQuote)) {
    return unavailable(`外所结算或计价币不符合该场所（须为 ${VENUE_SETTLE_ASSET[peer as ScreenerPeerVenue]}）`);
  }
  if (extQuote.delisting === true || (typeof extQuote.delistingAt === 'number' && Number.isFinite(extQuote.delistingAt) && extQuote.delistingAt > 0)) {
    return unavailable('外所合约已公告下架');
  }
  if (isQuoteReduceOnly(extQuote, options.now)) {
    return unavailable('外所合约当前仅限减仓');
  }
  if (extSymbol !== nativeVenueSymbol(peer as ScreenerPeerVenue, varItem.symbol)) {
    return unavailable('外所合约代码与原生不匹配');
  }
  if (isVerifiedEquity && verifiedEquityBase(extVenue, extSymbol) !== varItem.symbol) {
    return unavailable('股票/ETF 合约未通过 1:1 核对');
  }
  if (normalizedFunding8h(extQuote, options.now) === null) {
    return unavailable('外所资金费资料不完整');
  }

  const longVenue: Venue = varSide === 'long' ? 'variational' : (peer as ScreenerPeerVenue);
  const shortVenue: Venue = varSide === 'short' ? 'variational' : (peer as ScreenerPeerVenue);
  const pair = nativePair(symbol, longVenue, shortVenue);
  if (!pair) return unavailable('组合暂不支持原生跨所');
  return { pair, href: nativeSpreadHref(pair), reason: null };
}

export interface NativeLevelDraft extends NativeLevel {
  clientKey?: string;
}
export interface NativeLadderDraft {
  levels: NativeLevelDraft[];
  minOrderUsdt: string;
  maxOrderUsdt: string;
  repeat: boolean;
}
export interface NativeFundingDraft {
  openAnnPct: string;
  closeAnnPct: string;
  exitSpreadCapPercent: string;
  maxPaybackHours?: string;
  roundTripFeeBps?: string;
  negativeExitPeriods?: string;
  settlementFreeze?: boolean;
}
export interface NativeForm extends NativePair {
  openAmount?: string;
  closePortion?: { percent: number; matched: string };
  increase?: NativeTicket['increase'];
  mode: 'open' | 'close' | 'auto'; quantity: string; slippage: string; open: string; close: string; budget: string; rounds: string;
  firstLegMaker?: boolean;
  makerLeadSide?: NativeTicket['makerLeadSide'];
  emergencyClose?: boolean;
  timed?: { totalQuantity: string; maxQuantity: string; intervalSec: string; spreadPercent: string; maxLegUsdt: string };
  openStrategy?: NativeOpenStrategyId;
  sizingMode?: 'fixed' | 'ladder';
  ladder?: NativeLadderDraft;
  funding?: NativeFundingDraft;
}
export function nativeFundingSummary(rule: NonNullable<NativeTicket['automation']>): string {
  const trigger = rule.funding;
  const hold = rule.openStrategy === 'sustained-30s' ? '持续 30 秒' : '';
  if (!trigger) return `价差 ≥ ${rule.openPercent}%${hold}时开仓，≤ ${rule.closePercent}% 时平仓`;
  const payback = trigger.maxPaybackHours !== undefined
    ? `，最大回本周期 ≤ ${trigger.maxPaybackHours} 小时${trigger.roundTripFeeBps ? `（往返摩擦 ${trigger.roundTripFeeBps} bp）` : ''}`
    : '';
  const periods = trigger.negativeExitPeriods !== undefined ? `（连续 ${trigger.negativeExitPeriods} 次采样确认，每 60 秒一桶）` : '';
  const freeze = trigger.settlementFreeze ? '；每小时整点后前 4 分钟暂停主动 Taker 平仓（含第 4 分钟整，急停、强平及 ADL 豁免）' : '';
  return `开仓须价差 ≥ ${rule.openPercent}% 且实时净年化费差 ≥ ${trigger.openAnnPct}%${hold}${payback}。平仓条件为价差 ≤ ${rule.closePercent}%，或实时净年化费差 ≤ ${trigger.closeAnnPct}%${periods} 且价差 ≤ ${trigger.exitSpreadCapPercent}%${freeze}`;
}

let nextLevelKey = 1;
const makeLevelKey = (): string => `native-lvl-${nextLevelKey++}`;
export const blankLevel = (): NativeLevelDraft => ({ clientKey: makeLevelKey(), openPercent: '', closePercent: '', targetUsdt: '' });
export const emptyLadder = (): NativeLadderDraft => ({ levels: [blankLevel(), blankLevel()], minOrderUsdt: '', maxOrderUsdt: '', repeat: false });
export function resetNativeRepeat(form: NativeForm): NativeForm {
  return form.ladder?.repeat ? { ...form, ladder: { ...form.ladder, repeat: false }, rounds: '1' } : form;
}

/** A plan's total must never become the next single order quantity. */
export function setNativeTimed(form: NativeForm, enable: boolean): NativeForm {
  if (!enable || form.mode === 'auto') {
    if (!form.timed) return form;
    const next = { ...form };
    delete next.timed;
    if (!next.increase) {
      delete next.firstLegMaker;
      delete next.makerLeadSide;
    }
    return next;
  }
  const { openAmount: _amount, ...base } = form;
  if (!base.increase) {
    delete base.firstLegMaker;
    delete base.makerLeadSide;
  }
  return { ...base, quantity: '', timed: {
    totalQuantity: form.quantity, maxQuantity: '', intervalSec: '60', spreadPercent: '', maxLegUsdt: '',
  } };
}

export function makeNativeTicket(form: NativeForm, details: NativeSpreadDetails | null = null, now = NaN) {
  if (form.openAmount !== undefined) {
    const sized = nativeOpenAmount(form, details, now);
    if (!sized.quantity) throw new Error(sized.issue);
    const { openAmount: _amount, ...base } = form;
    form = { ...base, quantity: sized.quantity };
  }
  const draft = form.mode === 'auto' && form.sizingMode === 'ladder' ? form.ladder ?? emptyLadder() : undefined;
  if (form.funding && (draft || form.mode !== 'auto')) throw new Error('资金费条件仅适用于固定数量自动规则。');
  const trimmedSlippage = form.slippage.trim();
  const slippageBps = /^\d+(?:\.\d+)?$/.test(trimmedSlippage) ? Number(trimmedSlippage) : Number.NaN;
  const common = {
    symbol: form.symbol.trim().toUpperCase(),
    longVenue: form.longVenue,
    shortVenue: form.shortVenue,
    action: form.mode === 'close' ? 'close' : 'open',
    slippageBps,
    ...(form.increase ? { increase: form.increase } : {}),
    ...(form.firstLegMaker ? { firstLegMaker: true } : {}),
    ...(form.makerLeadSide ? { makerLeadSide: form.makerLeadSide } : {}),
    ...(form.emergencyClose && form.mode === 'close' && !form.timed ? { emergencyClose: true } : {}),
  };
  if (form.timed) {
    if (form.mode === 'auto') throw new Error('分时计划只能选择一个开平仓方向。');
    const { totalQuantity, maxQuantity, intervalSec, spreadPercent, maxLegUsdt } = form.timed;
    if (!/^\d+$/.test(intervalSec.trim())) throw new Error('最短间隔须为 1 至 86400 秒的整数。');
    return parseNativeTicket({ ...common, quantity: '0', automation: { timed: {
      totalQuantity: totalQuantity.trim(), maxQuantity: maxQuantity.trim(), intervalSec: Number(intervalSec),
      spreadPercent: spreadPercent.trim(), ...(form.mode === 'open' ? { maxLegUsdt: maxLegUsdt.trim() } : {}),
    } } });
  }
  if (form.firstLegMaker && draft) throw new Error('首腿 Alo / Post-Only 仅支持单次双腿委托与固定数量自动规则。');
  const percent = (value: string) => {
    if (!/^-?\d+(?:\.\d+)?$/.test(value.trim())) throw new Error('请完整填写开仓和平仓的年化费差百分数。');
    return Number(value);
  };
  const optionalNumber = (raw: string | undefined, pattern: RegExp, errorMessage: string): number | undefined => {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (!pattern.test(trimmed)) throw new Error(errorMessage);
    return Number(trimmed);
  };
  const funding = form.funding && (() => {
    const maxPaybackHours = optionalNumber(form.funding.maxPaybackHours, /^\d+(?:\.\d+)?$/, '最大回本周期须填写 0.01 至 720 小时。');
    const roundTripFeeBps = optionalNumber(form.funding.roundTripFeeBps, /^\d+(?:\.\d+)?$/, '往返摩擦费率须填写 0 至 500 bp。');
    const negativeExitPeriods = optionalNumber(form.funding.negativeExitPeriods, /^\d+$/, '连续退出采样次数须填写 2 至 6 的整数。');
    return {
      openAnnPct: percent(form.funding.openAnnPct),
      closeAnnPct: percent(form.funding.closeAnnPct),
      exitSpreadCapPercent: form.funding.exitSpreadCapPercent.trim(),
      ...(maxPaybackHours !== undefined ? { maxPaybackHours } : {}),
      ...(roundTripFeeBps !== undefined ? { roundTripFeeBps } : {}),
      ...(negativeExitPeriods !== undefined ? { negativeExitPeriods } : {}),
      ...(typeof form.funding.settlementFreeze === 'boolean' ? { settlementFreeze: form.funding.settlementFreeze } : {}),
    };
  })();
  const ladder = draft && {
    levels: draft.levels.map(level => ({
      openPercent: level.openPercent.trim(), closePercent: level.closePercent.trim(), targetUsdt: level.targetUsdt.trim(),
    })),
    minOrderUsdt: draft.minOrderUsdt.trim(), maxOrderUsdt: draft.maxOrderUsdt.trim(), repeat: draft.repeat,
  };
  const trimmedRounds = form.rounds.trim();
  const parsedRounds = /^\d+$/.test(trimmedRounds) ? Number(trimmedRounds) : Number.NaN;
  return parseNativeTicket({ ...common, quantity: ladder ? '0' : form.quantity.trim(), ...(form.mode === 'auto' ? { automation: {
      openPercent: ladder?.levels[0]?.openPercent ?? form.open.trim(), closePercent: ladder?.levels[0]?.closePercent ?? form.close.trim(),
      maxLegUsdt: ladder?.levels.at(-1)?.targetUsdt ?? form.budget.trim(), rounds: ladder?.repeat ? 1 : parsedRounds,
      openStrategy: form.openStrategy, ...(ladder ? { ladder } : {}), ...(funding ? { funding } : {}),
    } } : {}) });
}

/** The executor may size the first batch but must echo every user-supplied condition. */
export function checkNativePreview(sent: NativeTicket, received: NativeTicket) {
  const response = parseNativeTicket(received);
  const timed = sent.automation?.timed;
  if (timed) {
    if (!response.automation?.timed || cmp(response.quantity, '0') <= 0 ||
        cmp(response.quantity, timed.totalQuantity) > 0 || cmp(response.quantity, timed.maxQuantity) > 0) {
      throw new Error('分时首批数量无效或超过计划上限，请重新预览。');
    }
    response.quantity = '0';
  } else if (sent.automation?.ladder) {
    if (!response.automation?.ladder?.sizing) throw new Error('服务未确认梯度数量，请重新预览。');
    delete response.automation.ladder.sizing;
    response.quantity = '0';
  }
  if (JSON.stringify(response) !== JSON.stringify(parseNativeTicket(sent))) {
    throw new Error('服务返回的委托或自动规则与所选参数不一致，请重新预览。');
  }
}

export type NativeSlotState = 'live' | 'stale' | 'loading' | 'error';

export function nativeReadState(
  slot: Pick<NativeReadSlot<unknown>, 'data' | 'receivedAt' | 'failedAt' | 'error'> | null | undefined,
  stale: boolean,
  now: number,
  maxAgeMs: number,
): NativeSlotState {
  if (!slot) return 'loading';
  if (slot.error && (slot.receivedAt === null || slot.failedAt == null || slot.failedAt >= slot.receivedAt)) return 'error';
  if (slot.receivedAt === null || slot.data == null) return 'loading';
  if (stale || !Number.isFinite(now) || !Number.isFinite(slot.receivedAt) || !Number.isFinite(maxAgeMs)
    || slot.receivedAt <= 0 || slot.receivedAt > now + 5_000 || now - slot.receivedAt > maxAgeMs) return 'stale';
  return 'live';
}

export function isPortfolioStale(
  slot: Pick<NativeReadSlot<unknown>, 'data' | 'receivedAt' | 'failedAt' | 'error'> | null | undefined,
  stale: boolean,
  now: number,
  maxAgeMs: number,
): boolean {
  const state = nativeReadState(slot, stale, now, maxAgeMs);
  return state === 'stale' || state === 'error';
}

const NATIVE_MONEY_FMT_2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const NATIVE_MONEY_FMT_4 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
const NATIVE_PRICE_FMT_LARGE = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const NATIVE_PRICE_FMT_MID = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const NATIVE_PRICE_FMT_SMALL = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 6 });

export function formatNativeMoney(value: string | null | undefined, signed = false): string {
  if (value == null || value.trim() === '') return '—';
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  const abs = Math.abs(num);
  const digits = abs > 0 && abs < 1 ? 4 : 2;
  const normalized = abs < 0.5 * 10 ** -digits ? 0 : num;
  const fallback = digits === 4 ? NATIVE_MONEY_FMT_4 : NATIVE_MONEY_FMT_2;
  const formatted = formatGroupedDecimalFast(normalized, 2, digits, fallback);
  return signed && normalized > 0 && !formatted.startsWith('+') ? `+${formatted}` : formatted;
}

export function formatNativeQty(value: string | null | undefined): string {
  if (value == null) return '—';
  const trimmed = value.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return '—';
  const negative = trimmed.startsWith('-');
  const [intPart, rawFrac = ''] = (negative ? trimmed.slice(1) : trimmed).split('.');
  const frac = rawFrac.replace(/0+$/, '');
  const groupedInt = intPart!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative && (groupedInt !== '0' || frac !== '') ? '-' : ''}${groupedInt}${frac ? `.${frac}` : ''}`;
}

export function formatNativePercent(value: string | null | undefined, signed = false): string {
  if (value == null || value.trim() === '') return '—';
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  const normalized = Math.abs(num) < 0.00005 ? 0 : num;
  const formatted = formatGroupedDecimalFast(normalized, 2, 4, NATIVE_MONEY_FMT_4);
  return `${signed && normalized > 0 && !formatted.startsWith('+') ? `+${formatted}` : formatted}%`;
}

/** Prices keep enough digits to compare two venues without the raw feed's 12+ decimals. */
export function formatNativePrice(value: string | null | undefined): string {
  if (value == null || value.trim() === '') return '—';
  const num = Number(value);
  if (!Number.isFinite(num)) return '—';
  const normalized = Object.is(num, -0) ? 0 : num;
  const abs = Math.abs(normalized);
  if (abs >= 1000) return formatGroupedDecimalFast(normalized, 0, 2, NATIVE_PRICE_FMT_LARGE);
  if (abs >= 1) return formatGroupedDecimalFast(normalized, 0, 4, NATIVE_PRICE_FMT_MID);
  return NATIVE_PRICE_FMT_SMALL.format(normalized);
}

/** A funding rate given as a fraction (0.0001 = 0.01%), signed. */
export function formatFundingRate(rate: number | null | undefined, digits = 4): string {
  if (rate == null || !Number.isFinite(rate)) return '—';
  const text = (rate * 100).toFixed(digits);
  return `${rate > 0 && Number(text) !== 0 ? '+' : ''}${text}%`;
}

type FundingPair = Pick<NativeSpreadPositionPair, 'symbol' | 'longVenue' | 'shortVenue' | 'tradableNative'>;

/** The key a pair has in GET /api/native-spread/funding, or null for a pair that is not a verified 1:1 native perpetual. */
export function nativeFundingKey(pair: FundingPair): string | null {
  const symbol = normalizeNativeSymbol(pair.symbol);
  if (!pair.tradableNative || !symbol || !isDynamicNativeSymbol(symbol) || !nativeBaseOf(symbol) || pair.longVenue === pair.shortVenue) return null;
  return `${symbol}:${pair.longVenue}:${pair.shortVenue}`;
}

export function nativeFundingPath(pairs: readonly FundingPair[]): string | null {
  const keys = [...new Set(pairs.flatMap(pair => nativeFundingKey(pair) ?? []))].sort().slice(0, NATIVE_FUNDING_MAX_PAIRS);
  return keys.length ? `/api/native-spread/funding?pairs=${encodeURIComponent(keys.join(','))}` : null;
}

/** Candidates for the contract input: symbols starting with the typed text first, then those containing it. */
export function matchNativeSymbols(symbols: readonly string[], query: string, limit = 50): { items: string[]; total: number } {
  const text = query.toUpperCase().replace(/\s+/g, '');
  if (!text) return { items: symbols.slice(0, limit), total: symbols.length };
  const starts: string[] = [], contains: string[] = [];
  for (const symbol of symbols) {
    const at = symbol.indexOf(text);
    if (at === 0) starts.push(symbol);
    else if (at > 0) contains.push(symbol);
  }
  return { items: [...starts, ...contains].slice(0, limit), total: starts.length + contains.length };
}
export function prefillNativeIncrease(
  prev: NativeForm,
  pair: Pick<NativeSpreadPositionPair, 'symbol' | 'longVenue' | 'shortVenue' | 'matchedQuantity' | 'increaseBaselineId' | 'canCloseManually'>,
): NativeForm {
  if (!pair.increaseBaselineId || !pair.canCloseManually) throw new Error('配对尚未核实，暂不能加仓');
  return {
    mode: 'open', symbol: pair.symbol, longVenue: pair.longVenue, shortVenue: pair.shortVenue,
    increase: { baselineId: pair.increaseBaselineId, held: pair.matchedQuantity },
    quantity: '', slippage: prev.slippage, open: '', close: '', budget: '', rounds: '1',
  };
}

export function exitNativeIncrease(form: NativeForm): NativeForm {
  if (!form.increase) return form;
  const { increase: _increase, firstLegMaker: _maker, makerLeadSide: _side, timed: _timed, ...base } = form;
  return { ...base, quantity: '' };
}

// 交易所快照按服务端时间判龄，浏览器只提供自收到本次状态起的增量。
export function advanceServerNow(serverNow: number | undefined, anchorLocalAt: number | null, currentLocalAt: number): number {
  return typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0
    && typeof anchorLocalAt === 'number' && Number.isFinite(anchorLocalAt)
    ? serverNow + Math.max(0, currentLocalAt - anchorLocalAt)
    : currentLocalAt;
}

export function advanceNativePortfolio(portfolio: NativePortfolioView, receivedAt: number | null, localNow: number): NativePortfolioView {
  const elapsed = receivedAt === null ? NaN : Math.max(0, localNow - receivedAt);
  return { ...portfolio, now: portfolio.now + elapsed };
}

type LegAccount = { venue: Venue; accountId: string; accountMode: string };
function legReadState(portfolio: NativePortfolioView, leg: LegAccount, stale: boolean) {
  const accounts = portfolio.accounts.filter(account => account.venue === leg.venue);
  const account = accounts[0];
  if (!account) return 'missing';
  if (accounts.length !== 1 || account.accountId !== leg.accountId || account.accountMode !== leg.accountMode) return 'binding';
  return nativeReadState(account.positions, stale, portfolio.now, 2 * portfolio.readEveryMs + portfolio.timeoutMs);
}

export function nativeLegLive(portfolio: NativePortfolioView, leg: LegAccount, stale: boolean) {
  return legReadState(portfolio, leg, stale) === 'live';
}

const legWaitText = {
  missing: '未找到对应账户', binding: '无法确认账户或保证金模式与配对一致',
  error: '持仓读取失败', loading: '尚未同步持仓', stale: '持仓数据已过期或读取时间异常',
};

export function nativeAdlWaitReason(portfolio: NativePortfolioView, pair: NativeSpreadPositionPair, stale: boolean) {
  if (stale) return '页面执行状态已过期，需等连接恢复并更新持仓。';
  for (const side of ['long', 'short'] as const) {
    const leg = pair[side];
    const state = legReadState(portfolio, leg, stale);
    if (state !== 'live') return `${VENUE_NAMES[leg.venue]} ${side === 'long' ? '多腿' : '空腿'}${legWaitText[state]}，请刷新持仓与资产。`;
  }
  return pair.adlWaitReason || '尚未收到这组配对的核仓结果，请刷新持仓与资产。';
}

export function nativeCloseIssue(portfolio: NativePortfolioView, pair: NativeSpreadPositionPair, stale: boolean) {
  if (!pair.canCloseManually || pair.ruleId || pair.manualConflict || !pair.tradableNative) return '持仓归属或手动底仓待核';
  if (pair.adlStatus === 'pending') return 'ADL 自动平衡尚未结清，请先核对事件';
  if (!nativeLegLive(portfolio, pair.long, stale) || !nativeLegLive(portfolio, pair.short, stale)) return '两腿持仓尚未同步或已过期';
  try {
    const matched = units(pair.matchedQuantity);
    if (matched <= 0n || [pair.long, pair.short].some(leg => units(leg.totalQuantity) < matched)) return '配对数量无效';
  } catch { return '配对数量无效'; }
  return '';
}

/** 仅根据同方向、已核清的配对量计算。Gate 步长已是基础币，其余合约须乘面值。 */
export function nativeClosePortions(form: NativePair, portfolio: NativePortfolioView, details: NativeSpreadDetails | null, stale: boolean) {
  const symbol = normalizeNativeSymbol(form.symbol);
  const pairs = portfolio.pairs.filter(pair => pair.symbol === symbol && pair.longVenue === form.longVenue && pair.shortVenue === form.shortVenue);
  const pair = pairs[0];
  if (!pair || pairs.length !== 1) return { issue: '没有唯一可平配对' };
  const issue = nativeCloseIssue(portfolio, pair, stale);
  if (issue) return { issue };
  // 执行端仅在同一账户、唯一配对且无在途任务时建立手动配对的双向监控基线。
  if (pair.adlStatus !== 'monitoring') return { issue: '请等待持仓归属与在途委托核清' };
  if (!details || details.symbol !== symbol || details.longVenue !== form.longVenue || details.shortVenue !== form.shortVenue
    || !Number.isFinite(details.fetchedAt) || Math.abs(portfolio.now - details.fetchedAt) > 2 * portfolio.readEveryMs + portfolio.timeoutMs) {
    return { issue: '等待两腿合约规格更新' };
  }
  try {
    const scale = units('1');
    const limits = (side: 'long' | 'short') => {
      const leg = pair[side], detail = details[side], { quantityStep, contractSize, minQuantity } = detail.spec;
      if (!detail.bound || detail.side !== side || detail.venue !== leg.venue || detail.venue !== pair[`${side}Venue`]
        || detail.venueSymbol !== leg.venueSymbol || !quantityStep || !contractSize || cmp(contractSize, leg.contractSize) !== 0
        || units(quantityStep) <= 0n || units(contractSize) <= 0n) return null;
      if (leg.venue === 'gate' && cmp(quantityStep, contractSize) !== 0) return null;
      // Gate 的最小量、步长已换算成基础币。其余场所都按合约面值换算。
      const size = leg.venue === 'gate' ? scale : units(contractSize);
      const product = units(quantityStep) * size;
      const minimum = units(minQuantity ?? quantityStep) * size;
      if (product % scale || minimum < 0n) return null;
      return { step: product / scale, minimum: (minimum + scale - 1n) / scale, total: units(leg.totalQuantity) };
    };
    const long = limits('long'), short = limits('short');
    if (!long || !short) return { issue: '两腿合约或数量限制待核' };
    let a = long.step, b = short.step;
    while (b) [a, b] = [b, a % b];
    const grid = long.step / a * short.step;
    const rawMin = long.minimum > short.minimum ? long.minimum : short.minimum;
    const minimum = rawMin <= grid ? grid : (rawMin + grid - 1n) / grid * grid;
    const matched = units(pair.matchedQuantity);
    const options = [25, 50, 100].map(percent => {
      const quantity = matched * BigInt(percent) / 100n / grid * grid;
      const remainder = matched - quantity;
      const tooSmall = quantity < minimum || (remainder > 0n && remainder < minimum)
        || [long, short].some(leg => leg.total > quantity && leg.total - quantity < leg.minimum);
      return { percent, quantity: tooSmall ? null : fromUnits(quantity) };
    });
    return { issue: '', matched: pair.matchedQuantity, step: fromUnits(grid), minimum: fromUnits(minimum), options };
  } catch { return { issue: '两腿合约或数量限制无效' }; }
}

export function prefillNativeClose(
  prev: NativeForm,
  pair: Pick<NativeSpreadPositionPair, 'symbol' | 'longVenue' | 'shortVenue' | 'matchedQuantity'>,
): NativeForm {
  const { funding: _dropFunding, closePortion: _dropPortion, openAmount: _amount, ...base } = setNativeTimed(exitNativeIncrease(prev), false);
  return { ...base, mode: 'close', symbol: pair.symbol, longVenue: pair.longVenue, shortVenue: pair.shortVenue, quantity: pair.matchedQuantity };
}

export function hasOkxMarginMismatch(venue: Venue, accountMode: string, positionMarginMode: string | null): boolean {
  return venue === 'okx' && (positionMarginMode === 'cross' || positionMarginMode === 'isolated') && positionMarginMode !== accountMode;
}

const MODE_LABELS: Record<string, string> = {
  standard: '普通 U 本位',
  'portfolio-margin': '组合保证金',
  portfolio: '组合保证金',
  unified: '统一账户',
  'one-way': '单向全仓',
  cross: '全仓',
  isolated: '逐仓',
};

export function nativeMarginModeLabel(mode: string | null | undefined): string {
  return mode ? MODE_LABELS[mode] ?? mode : '—';
}

const CURRENCY_LABELS: Record<BalanceCurrency, string> = {
  USDT: 'USDT',
  USD: 'USD 联合估值',
  USDC: 'USDC',
  USDG: 'USDG',
};

export function balanceCurrencyLabel(currency: BalanceCurrency): string {
  return CURRENCY_LABELS[currency] ?? currency;
}

const ASSET_CLASS_LABELS: Record<NativePositionAssetClass, string> = {
  crypto: '加密永续',
  equity: '股票/ETF',
  other: '其他永续',
};

export function nativeAssetClassLabel(assetClass: NativePositionAssetClass | null | undefined): string {
  return assetClass ? ASSET_CLASS_LABELS[assetClass] ?? assetClass : '加密永续';
}

export type NativeLegPositionStatus = 'ok' | 'unbound' | 'unavailable' | 'error';

/** 区分正常空仓（0）、双向持仓、未绑定与读取失败/连接器不可用，避免把持仓读取异常或等量双向持仓误显示为 0（L228 / #89 P2-5）。 */
export function formatNativeLegPosition(
  leg: {
    bound: boolean;
    position: { side: 'long' | 'short'; quantity: string; longQuantity?: string; shortQuantity?: string } | null;
    positionStatus?: NativeLegPositionStatus;
  },
  base: string,
): string {
  if (leg.position) {
    const longQty = leg.position.longQuantity?.trim();
    const shortQty = leg.position.shortQuantity?.trim();
    if (longQty && shortQty) {
      const netLabel = leg.position.quantity === '0'
        ? '净 0'
        : `净${leg.position.side === 'long' ? '多' : '空'} ${leg.position.quantity}`;
      return `双向 多 ${longQty} / 空 ${shortQty} ${base}（${netLabel}）`;
    }
    return `${leg.position.side === 'long' ? '多' : '空'} ${leg.position.quantity} ${base}`;
  }
  if (leg.positionStatus === 'unbound') return '未绑定';
  if (leg.positionStatus === 'unavailable' || leg.positionStatus === 'error') return '读取失败';
  if (leg.positionStatus === 'ok') return '0';
  return leg.bound ? '0' : '未绑定';
}

const NATIVE_CONFIRMED_REFUSAL_DETAILS: Readonly<Record<string, string>> = {
  native_order_pending: '前次人工接管仍有待核对的原委托或持仓，请先刷新核实或确认人工处理后再发起新委托。',
  account_busy: '该账户仍有未结束任务、ADL 同步减仓或人工接管待核原单，请先完成核对后再操作。',
  symbol_locked: '该合约仍有未结束任务占用，请先完成或核对当前任务。',
};

/** 仅从已登记的 409 错误码映射本地固定拒绝说明，待原请求经 /status 确认为 rejected 后展示，严禁回显未核响应正文。 */
export function nativeConfirmedRefusalDetail(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const { status, code } = error as { status?: unknown; code?: unknown };
  if (status !== 409 || typeof code !== 'string') return undefined;
  return NATIVE_CONFIRMED_REFUSAL_DETAILS[code];
}
