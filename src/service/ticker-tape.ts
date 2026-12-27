// 工作台底部行情滚动条纯内存聚合器：同步读取已有采集器、目录缓存、持仓公开代码与持久化展示配置，
// 零外网请求、零阻塞、零私有账户字段。
import { VAR_DIRECTORY_TTL_MS } from '../market/observer-protocol.ts';
import type { IvWindow } from '../options/iv-math.ts';
import type { IvMonitorView } from '../options/iv-monitor.ts';
import { markImmutableView } from '../read-view-server.ts';
import {
  DEFAULT_TICKER_SYMBOLS,
  MAX_AUTO_POSITION_SYMBOLS,
  MAX_AVAILABLE_TICKER_SYMBOLS,
  MAX_CUSTOM_TICKER_SYMBOLS,
  MAX_TICKER_ITEMS,
  TICKER_MAX_FUTURE_MS,
  normalizeTickerSymbolInput,
  type TickerAvailableSymbol,
  type TickerDirection,
  type TickerSectionId,
  type TickerSourceId,
  type TickerTapeConfigView,
  type TickerTapeItem,
  type TickerTapeView,
} from '../ticker-tape.ts';
import { normalizeCryptoBase } from '../var-screener/external-funding.ts';
import type { VarListingDetail } from '../var-screener/feed.ts';
import { anthropicPremium } from '../vendor/anthropic-market.mjs';
import { normalizeUnderlying } from '../vendor/perpetual-contracts.mjs';
import { PERPETUAL_STALE_MS, type PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { EXCHANGES } from '../vendor/perpetual-venues.mjs';
import type { MonitorRuntime } from './monitor.ts';
import { createTickerTapeConfigStore, type TickerTapeConfigStore } from './ticker-tape-config.ts';
import { collectHeldTickerSymbols, type TickerHeldPositionSources } from './ticker-tape-positions.ts';

export const CORE_PERP_SYMBOLS = DEFAULT_TICKER_SYMBOLS;
export const TICKER_TAPE_CACHE_TTL_MS = 1_000;
const CORE_SYMBOL_RANK = new Map<string, number>(CORE_PERP_SYMBOLS.map((sym, idx) => [sym, idx]));
const PERP_VENUE_PRIORITY = [
  'binance', 'okx', 'bybit', 'hyperliquid', 'bitget', 'gate', 'aster',
  'lighter', 'rh-lighter', 'hl-xyz', 'entropy', 'kraken',
] as const;
const PERP_VENUE_RANK = new Map<string, number>(PERP_VENUE_PRIORITY.map((venue, index) => [venue, index]));
const EXCHANGE_NAMES = new Map<string, string>(EXCHANGES.map(item => [item.id, item.name]));
const QUOTE_PRIORITY = new Map<string, number>([['USDT', 0], ['USDC', 1], ['USD', 2], ['USDG', 3]]);
const VAR_LIVE_STALE_MS = 120_000;
const FLAT_EPSILON = 0.005;

const OIL_HELD_ALIASES = new Set(['CL', 'BZ', 'BRENT', 'BRENTOIL', 'WTI']);
const GOLDOIL_HELD_ALIASES = new Set(['XAU', 'GOLD']);
const HYNIX_HELD_ALIASES = new Set(['SKH', 'SKHY', 'SKHX', 'SKHYNIX']);
const ANTHROPIC_HELD_ALIASES = new Set(['ANT', 'ANTH', 'ANTHROPIC']);

export interface TickerTapeSources {
  dir?: string;
  configStore?: TickerTapeConfigStore;
  monitor?: () => MonitorRuntime | null | undefined;
  optionsIv?: () => { view(currency: 'BTC' | 'ETH', window: IvWindow): IvMonitorView } | null | undefined;
  varDirectory?: () => { fetchedAt: number; rows: readonly VarListingDetail[] } | null | undefined;
  heldPositions?: TickerHeldPositionSources;
  now?: () => number;
}

export interface TickerTapeService {
  view(): TickerTapeView;
  configView(): TickerTapeConfigView;
  saveConfig(rawBody: unknown): { conflict: boolean; view: TickerTapeConfigView };
}

const isPositive = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

const validEpoch = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

const round2 = (value: number): number => Math.round(value * 100) / 100;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

function signedDirection(value: number | null): TickerDirection {
  if (value === null || !Number.isFinite(value) || Math.abs(value) < FLAT_EPSILON) return 'flat';
  return value > 0 ? 'up' : 'down';
}

function isStaleAt(updatedAt: number, staleAfterMs: number, now: number, extraStale = false): boolean {
  return extraStale || !validEpoch(updatedAt) || now - updatedAt > staleAfterMs || updatedAt > now + TICKER_MAX_FUTURE_MS;
}

function venueDisplayName(id: string): string {
  return EXCHANGE_NAMES.get(id) ?? id.toUpperCase();
}

function normalizeQuoteTarget(quote: PerpetualQuote): { symbol: string; category: 'perp' | 'equity' } | null {
  if (quote.delisting || quote.comparable === false) return null;
  const rawBase = quote.base.trim();
  if (!rawBase) return null;
  if (rawBase.startsWith('EQUITY:')) {
    const sym = normalizeTickerSymbolInput(rawBase.slice('EQUITY:'.length));
    return sym ? { symbol: sym, category: 'equity' } : null;
  }
  if (rawBase.includes(':')) return null;
  const canonical = normalizeCryptoBase(rawBase, quote.exchange) || rawBase;
  const sym = normalizeTickerSymbolInput(canonical);
  return sym ? { symbol: sym, category: 'perp' } : null;
}

function normalizeVarTarget(row: VarListingDetail): { symbol: string; category: 'perp' | 'equity'; multiplier: number } | null {
  if (row.listing.contractType !== 'perpetual') return null;
  if (row.marketStatus === 'closed') return null;
  if (!isPositive(row.listing.markPrice)) return null;
  const isEquity = row.listing.category === 'equity' || row.listing.category === 'etf';
  const raw = row.listing.symbol.trim();
  if (!raw) return null;
  if (isEquity) {
    const sym = normalizeTickerSymbolInput(raw);
    return sym ? { symbol: sym, category: 'equity', multiplier: 1 } : null;
  }
  const { base, multiplier } = normalizeUnderlying(raw);
  const canonical = multiplier > 1 ? base : (normalizeCryptoBase(base) || base);
  const sym = normalizeTickerSymbolInput(canonical);
  return sym ? { symbol: sym, category: 'perp', multiplier } : null;
}

function perpPriceAndTime(quote: PerpetualQuote): { price: number; updatedAt: number; hasMark: boolean } | null {
  if (isPositive(quote.mark)) {
    const updatedAt = validEpoch(quote.markAt)
      ? quote.markAt
      : (validEpoch(quote.sourceTime) ? quote.sourceTime : quote.receivedAt);
    if (!validEpoch(updatedAt)) return null;
    return { price: quote.mark, updatedAt, hasMark: true };
  }
  if (isPositive(quote.bid) && isPositive(quote.ask) && quote.ask >= quote.bid) {
    const updatedAt = validEpoch(quote.bidAskAt)
      ? quote.bidAskAt
      : (validEpoch(quote.sourceTime) ? quote.sourceTime : quote.receivedAt);
    if (!validEpoch(updatedAt)) return null;
    return { price: (quote.bid + quote.ask) / 2, updatedAt, hasMark: false };
  }
  return null;
}

function perpAnnualizedPct(quote: PerpetualQuote): number | null {
  if (
    typeof quote.fundingRate !== 'number' || !Number.isFinite(quote.fundingRate)
    || typeof quote.fundingIntervalHours !== 'number' || !Number.isFinite(quote.fundingIntervalHours)
    || quote.fundingIntervalHours <= 0 || quote.fundingIntervalHours > 24
  ) {
    return null;
  }
  const annual = quote.fundingRate * (24 / quote.fundingIntervalHours) * 365 * 100;
  return Number.isFinite(annual) && Math.abs(annual) < 10_000 ? round2(annual) : null;
}

function readPerpetualQuotes(monitor: MonitorRuntime | null): PerpetualQuote[] {
  if (!monitor?.perpetual || !monitor.control.enabled('perpetual')) return [];
  try {
    return monitor.perpetual.liveQuotes();
  } catch {
    return [];
  }
}

function collectPerpetualItems(
  quotes: readonly PerpetualQuote[],
  targetSymbols: readonly string[],
  now: number,
): Map<string, TickerTapeItem> {
  const result = new Map<string, TickerTapeItem>();
  if (quotes.length === 0 || targetSymbols.length === 0) return result;
  const allowed = new Set<string>(targetSymbols);
  const best = new Map<string, {
    quote: PerpetualQuote;
    category: 'perp' | 'equity';
    price: number;
    updatedAt: number;
    hasMark: boolean;
    rank: number;
    quoteRank: number;
  }>();

  for (const quote of quotes) {
    const target = normalizeQuoteTarget(quote);
    if (!target || !allowed.has(target.symbol)) continue;
    const quoteRank = QUOTE_PRIORITY.get(quote.quoteCurrency.trim().toUpperCase());
    if (quoteRank === undefined) continue;
    const picked = perpPriceAndTime(quote);
    if (!picked) continue;
    const rank = PERP_VENUE_RANK.get(quote.exchange) ?? 999;
    const prev = best.get(target.symbol);
    const better = !prev
      || rank < prev.rank
      || (rank === prev.rank && picked.hasMark !== prev.hasMark && picked.hasMark)
      || (rank === prev.rank && picked.hasMark === prev.hasMark && quoteRank < prev.quoteRank)
      || (rank === prev.rank && picked.hasMark === prev.hasMark && quoteRank === prev.quoteRank && picked.updatedAt > prev.updatedAt)
      || (rank === prev.rank && picked.hasMark === prev.hasMark && quoteRank === prev.quoteRank && picked.updatedAt === prev.updatedAt && quote.symbol < prev.quote.symbol);
    if (better) best.set(target.symbol, { quote, category: target.category, ...picked, rank, quoteRank });
  }

  for (const symbol of targetSymbols) {
    const entry = best.get(symbol);
    if (!entry) continue;
    const annualPct = perpAnnualizedPct(entry.quote);
    result.set(symbol, {
      id: `perp:${symbol}`,
      symbol,
      category: entry.category,
      venue: venueDisplayName(entry.quote.exchange),
      source: 'perpetual',
      value: entry.price,
      valueUnit: 'usd',
      secondary: annualPct === null ? null : { label: '年化', value: annualPct, unit: 'pct_annual', signed: true },
      direction: signedDirection(annualPct),
      updatedAt: entry.updatedAt,
      staleAfterMs: PERPETUAL_STALE_MS,
      stale: isStaleAt(entry.updatedAt, PERPETUAL_STALE_MS, now),
      targetPage: 'monitor',
      href: '#/monitor',
    });
  }
  return result;
}

function collectVarFallbackItems(
  directory: { fetchedAt: number; rows: readonly VarListingDetail[] } | null | undefined,
  targetSymbols: readonly string[],
  existingSymbols: ReadonlySet<string>,
  now: number,
): Map<string, TickerTapeItem> {
  const result = new Map<string, TickerTapeItem>();
  if (!directory || !Array.isArray(directory.rows) || directory.rows.length === 0) return result;
  const wanted = new Set<string>(targetSymbols.filter(symbol => !existingSymbols.has(symbol)));
  if (wanted.size === 0) return result;

  const bySymbol = new Map<string, { row: VarListingDetail; category: 'perp' | 'equity'; multiplier: number }>();
  for (const row of directory.rows) {
    const target = normalizeVarTarget(row);
    if (!target || !wanted.has(target.symbol)) continue;
    if (!bySymbol.has(target.symbol)) {
      bySymbol.set(target.symbol, { row, category: target.category, multiplier: target.multiplier });
    }
  }

  for (const symbol of targetSymbols) {
    const found = bySymbol.get(symbol);
    if (!found) continue;
    const { row, category, multiplier } = found;
    const liveValid = row.livePrice.state === 'live'
      && isPositive(row.livePrice.markPrice)
      && validEpoch(row.livePrice.at);
    const rawPrice = liveValid ? row.livePrice.markPrice! : row.listing.markPrice;
    const price = multiplier > 1 ? rawPrice / multiplier : rawPrice;
    const updatedAt = liveValid
      ? row.livePrice.at!
      : (validEpoch(row.listing.quoteUpdatedAt) ? row.listing.quoteUpdatedAt : directory.fetchedAt);
    if (!validEpoch(updatedAt)) continue;
    const staleAfterMs = liveValid ? VAR_LIVE_STALE_MS : VAR_DIRECTORY_TTL_MS;
    const annualPct = typeof row.listing.fundingAnnualized === 'number' && Number.isFinite(row.listing.fundingAnnualized)
      ? round2(row.listing.fundingAnnualized * 100)
      : null;
    result.set(symbol, {
      id: `var:${symbol}`,
      symbol,
      category,
      venue: 'Variational',
      source: 'varDirectory',
      value: price,
      valueUnit: 'usd',
      secondary: annualPct === null ? null : { label: '年化', value: annualPct, unit: 'pct_annual', signed: true },
      direction: signedDirection(annualPct),
      updatedAt,
      staleAfterMs,
      stale: isStaleAt(updatedAt, staleAfterMs, now),
      targetPage: 'var-screener',
      href: '#/var-screener',
    });
  }
  return result;
}

function collectOilItem(monitor: MonitorRuntime, now: number): TickerTapeItem | null {
  if (!monitor.oil || !monitor.control.enabled('oil')) return null;
  let quote;
  try {
    quote = monitor.oil.quote();
  } catch {
    return null;
  }
  if (!quote || !isPositive(quote.brent.markPx) || !isPositive(quote.wti.markPx)) return null;
  const updatedAt = Date.parse(quote.fetchedAt);
  if (!validEpoch(updatedAt)) return null;
  const spread = round2(quote.brent.markPx - quote.wti.markPx);
  return {
    id: 'oil:brent',
    symbol: '原油 BZ',
    category: 'commodity',
    venue: quote.source || 'Binance',
    source: 'oil',
    value: quote.brent.markPx,
    valueUnit: 'usdt_bbl',
    secondary: { label: 'BZ-CL', value: spread, unit: 'usdt_bbl', signed: true },
    direction: signedDirection(spread),
    updatedAt,
    staleAfterMs: quote.staleAfterMs,
    stale: isStaleAt(updatedAt, quote.staleAfterMs, now, quote.status !== 'live'),
    targetPage: 'oil',
    href: '#/oil',
  };
}

function collectGoldOilItem(monitor: MonitorRuntime, now: number): TickerTapeItem | null {
  if (!monitor.goldoil || !monitor.control.enabled('goldoil')) return null;
  let quote;
  try {
    quote = monitor.goldoil.quote();
  } catch {
    return null;
  }
  if (!quote || !isPositive(quote.xau.price) || !isPositive(quote.ratio.cl)) return null;
  const updatedAt = Date.parse(quote.fetchedAt);
  if (!validEpoch(updatedAt)) return null;
  return {
    id: 'goldoil:xau',
    symbol: '黄金 XAU',
    category: 'commodity',
    venue: quote.source || 'Binance',
    source: 'goldoil',
    value: quote.xau.price,
    valueUnit: 'usdt_oz',
    secondary: { label: '金油比', value: round2(quote.ratio.cl), unit: 'bbl_per_oz', signed: false },
    direction: 'flat',
    updatedAt,
    staleAfterMs: quote.staleAfterMs,
    stale: isStaleAt(updatedAt, quote.staleAfterMs, now, quote.status !== 'live'),
    targetPage: 'goldoil',
    href: '#/goldoil',
  };
}

function collectHynixItem(monitor: MonitorRuntime, now: number): TickerTapeItem | null {
  if (!monitor.hynix || !monitor.control.enabled('hynix')) return null;
  let quote;
  try {
    quote = monitor.hynix.quote();
  } catch {
    return null;
  }
  if (!quote || !isPositive(quote.adr)) return null;
  const updatedAt = Date.parse(quote.fetchedAt);
  if (!validEpoch(updatedAt)) return null;
  const premium = Number.isFinite(quote.premium) ? round2(quote.premium) : null;
  return {
    id: 'hynix:skh',
    symbol: '海力士 SKH',
    category: 'equity',
    venue: quote.source || 'Binance',
    source: 'hynix',
    value: quote.adr,
    valueUnit: 'usd',
    secondary: premium === null ? null : { label: '溢价', value: premium, unit: 'pct', signed: true },
    direction: signedDirection(premium),
    updatedAt,
    staleAfterMs: quote.staleAfterMs,
    stale: isStaleAt(updatedAt, quote.staleAfterMs, now, quote.status !== 'live'),
    targetPage: 'hynix',
    href: '#/hynix',
  };
}

function collectAnthropicItem(monitor: MonitorRuntime, now: number): TickerTapeItem | null {
  if (!monitor.anthropic || !monitor.control.enabled('anthropic')) return null;
  let quote;
  try {
    quote = monitor.anthropic.quote();
  } catch {
    return null;
  }
  if (!quote || !quote.binance || !isPositive(quote.binance.markPx)) return null;
  const updatedAt = Date.parse(quote.fetchedAt);
  if (!validEpoch(updatedAt)) return null;
  const premiumRaw = quote.xyz && isPositive(quote.xyz.markPx)
    ? anthropicPremium(quote.binance.markPx, quote.xyz.markPx, 'xyz', monitor.config.anthropic?.shares)
    : null;
  const premium = premiumRaw !== null && Number.isFinite(premiumRaw) ? round2(premiumRaw) : null;
  return {
    id: 'anthropic:ant',
    symbol: 'ANT',
    category: 'equity',
    venue: 'Binance',
    source: 'anthropic',
    value: quote.binance.markPx,
    valueUnit: 'usd',
    secondary: premium === null ? null : { label: '溢价', value: premium, unit: 'pct', signed: true },
    direction: signedDirection(premium),
    updatedAt,
    staleAfterMs: quote.staleAfterMs,
    stale: isStaleAt(updatedAt, quote.staleAfterMs, now, quote.status !== 'live'),
    targetPage: 'monitor',
    href: '#/monitor',
  };
}

function collectOptionsIvItems(
  ivView: IvMonitorView | null,
  existingSymbols: ReadonlySet<string>,
  now: number,
  includeDvol: boolean,
): { spotFallback: Map<string, TickerTapeItem>; ivItems: TickerTapeItem[] } {
  const spotFallback = new Map<string, TickerTapeItem>();
  const ivItems: TickerTapeItem[] = [];
  if (!ivView) return { spotFallback, ivItems };
  const staleAfterMs = isPositive(ivView.staleSeconds) ? ivView.staleSeconds * 1_000 : 180_000;

  for (const currency of ['BTC', 'ETH'] as const) {
    const ov = ivView.overview[currency];
    if (!ov) continue;
    const updatedAt = validEpoch(ov.sourceAt) ? ov.sourceAt : (validEpoch(ov.receivedAt) ? ov.receivedAt : null);
    if (updatedAt === null) continue;
    const stale = isStaleAt(updatedAt, staleAfterMs, now, ov.stale);

    if (!existingSymbols.has(currency) && isPositive(ov.spot)) {
      spotFallback.set(currency, {
        id: `spot:${currency}`,
        symbol: currency,
        category: 'spot',
        venue: ivView.venue || 'Deribit',
        source: 'optionsIv',
        value: round4(ov.spot),
        valueUnit: 'usd',
        secondary: null,
        direction: 'flat',
        updatedAt,
        staleAfterMs,
        stale,
        targetPage: 'options',
        href: '#/options/iv',
      });
    }

    if (includeDvol && isPositive(ov.dvol)) {
      const change = typeof ov.dvolChange24h === 'number' && Number.isFinite(ov.dvolChange24h)
        ? round2(ov.dvolChange24h)
        : null;
      ivItems.push({
        id: `iv:${currency}`,
        symbol: `${currency} DVOL`,
        category: 'iv',
        venue: ivView.venue || 'Deribit',
        source: 'optionsIv',
        value: round2(ov.dvol),
        valueUnit: 'vol_pts',
        secondary: change === null ? null : { label: '24h', value: change, unit: 'pts', signed: true },
        direction: signedDirection(change),
        updatedAt,
        staleAfterMs,
        stale,
        targetPage: 'options',
        href: '#/options/iv',
      });
    }
  }
  return { spotFallback, ivItems };
}

function buildAvailableCatalog(
  quotes: readonly PerpetualQuote[],
  directory: { fetchedAt: number; rows: readonly VarListingDetail[] } | null,
): { catalog: TickerAvailableSymbol[]; symbolSet: Set<string> } {
  const map = new Map<string, { category: 'perp' | 'equity'; venues: Set<string> }>();
  const record = (symbol: string, category: 'perp' | 'equity', venue: string) => {
    const existing = map.get(symbol);
    if (!existing) {
      map.set(symbol, { category, venues: new Set([venue]) });
    } else {
      if (category === 'equity') existing.category = 'equity';
      existing.venues.add(venue);
    }
  };

  for (const quote of quotes) {
    const target = normalizeQuoteTarget(quote);
    if (!target) continue;
    if (!QUOTE_PRIORITY.has(quote.quoteCurrency.trim().toUpperCase())) continue;
    if (!perpPriceAndTime(quote)) continue;
    record(target.symbol, target.category, quote.exchange);
  }
  if (directory && Array.isArray(directory.rows)) {
    for (const row of directory.rows) {
      const target = normalizeVarTarget(row);
      if (!target) continue;
      record(target.symbol, target.category, 'variational');
    }
  }

  const catalog: TickerAvailableSymbol[] = [...map.entries()]
    .map(([symbol, entry]) => ({ symbol, category: entry.category, venueCount: entry.venues.size }))
    .sort((a, b) => {
      if (b.venueCount !== a.venueCount) return b.venueCount - a.venueCount;
      const rankA = CORE_SYMBOL_RANK.get(a.symbol) ?? 999;
      const rankB = CORE_SYMBOL_RANK.get(b.symbol) ?? 999;
      if (rankA !== rankB) return rankA - rankB;
      return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
    })
    .slice(0, MAX_AVAILABLE_TICKER_SYMBOLS);

  return { catalog, symbolSet: new Set(map.keys()) };
}

function hasAnyAlias(held: ReadonlySet<string>, aliases: ReadonlySet<string>): boolean {
  for (const sym of held) {
    if (aliases.has(sym)) return true;
  }
  return false;
}

function perpSourceStamp(monitor: MonitorRuntime | null, quotes: readonly PerpetualQuote[]): string {
  const perp = monitor?.perpetual as { quotesVersion?: () => number } | undefined;
  if (perp && typeof perp.quotesVersion === 'function') {
    return `ver:${perp.quotesVersion()}:${quotes.length}`;
  }
  if (quotes.length === 0) return 'empty';
  let out = `len:${quotes.length}`;
  const cap = Math.min(quotes.length, 64);
  for (let i = 0; i < cap; i++) {
    const q = quotes[i]!;
    out += `|${q.exchange}:${q.symbol}:${q.quoteCurrency}:${q.mark}:${q.markAt}:${q.bid}:${q.ask}:${q.bidAskAt}:${q.fundingRate}:${q.fundingIntervalHours}:${q.sourceTime}:${q.receivedAt}:${q.delisting}:${q.comparable}`;
  }
  return out;
}

function specialistStamp(monitor: MonitorRuntime | null, sections: TickerTapeConfigView['config']['sections']): string {
  if (!monitor) return 'none';
  const parts: string[] = [];
  if (sections.oil && monitor.oil && monitor.control.enabled('oil')) {
    try {
      const q = monitor.oil.quote();
      parts.push(q ? `o:${q.status}:${q.fetchedAt}:${q.brent?.markPx}:${q.wti?.markPx}:${q.staleAfterMs}` : 'o:null');
    } catch { parts.push('o:err'); }
  }
  if (sections.goldoil && monitor.goldoil && monitor.control.enabled('goldoil')) {
    try {
      const q = monitor.goldoil.quote();
      parts.push(q ? `g:${q.status}:${q.fetchedAt}:${q.xau?.price}:${q.ratio?.cl}:${q.staleAfterMs}` : 'g:null');
    } catch { parts.push('g:err'); }
  }
  if (sections.hynix && monitor.hynix && monitor.control.enabled('hynix')) {
    try {
      const q = monitor.hynix.quote();
      parts.push(q ? `h:${q.status}:${q.fetchedAt}:${q.adr}:${q.premium}:${q.staleAfterMs}` : 'h:null');
    } catch { parts.push('h:err'); }
  }
  if (sections.anthropic && monitor.anthropic && monitor.control.enabled('anthropic')) {
    try {
      const q = monitor.anthropic.quote();
      parts.push(q ? `a:${q.status}:${q.fetchedAt}:${q.binance?.markPx}:${q.xyz?.markPx}:${monitor.config.anthropic?.shares}:${q.staleAfterMs}` : 'a:null');
    } catch { parts.push('a:err'); }
  }
  return parts.join(';');
}

function ivSourceStamp(ivView: IvMonitorView | null): string {
  if (!ivView) return 'none';
  const b = ivView.overview.BTC;
  const e = ivView.overview.ETH;
  return `${ivView.venue}:${ivView.staleSeconds}|${b?.spot}:${b?.dvol}:${b?.dvolChange24h}:${b?.sourceAt}:${b?.receivedAt}:${b?.stale}|${e?.spot}:${e?.dvol}:${e?.dvolChange24h}:${e?.sourceAt}:${e?.receivedAt}:${e?.stale}`;
}

function varDirStamp(varDir: { fetchedAt: number; rows: readonly VarListingDetail[] } | null): string {
  if (!varDir || !Array.isArray(varDir.rows)) return 'none';
  let out = `${varDir.fetchedAt}:${varDir.rows.length}`;
  const cap = Math.min(varDir.rows.length, 32);
  for (let i = 0; i < cap; i++) {
    const r = varDir.rows[i]!;
    out += `|${r.listing.symbol}:${r.listing.markPrice}:${r.listing.fundingAnnualized}:${r.listing.quoteUpdatedAt}:${r.marketStatus}:${r.livePrice.state}:${r.livePrice.markPrice}:${r.livePrice.at}`;
  }
  return out;
}

function computeStaleBoundaryAt(items: readonly TickerTapeItem[], now: number): number {
  let boundary = Infinity;
  for (const item of items) {
    if (!item.stale && validEpoch(item.updatedAt)) {
      const flipAt = item.updatedAt + item.staleAfterMs + 1;
      if (flipAt > now && flipAt < boundary) boundary = flipAt;
    } else if (item.stale && validEpoch(item.updatedAt) && item.updatedAt > now + TICKER_MAX_FUTURE_MS) {
      const flipAt = item.updatedAt - TICKER_MAX_FUTURE_MS;
      if (flipAt > now && flipAt < boundary) boundary = flipAt;
    }
  }
  return boundary;
}

export function createTickerTapeService(sources: TickerTapeSources): TickerTapeService {
  const clock = sources.now ?? Date.now;
  const configStore = sources.configStore ?? createTickerTapeConfigStore({ dir: sources.dir, now: clock });
  let cachedView: {
    builtAt: number;
    staleBoundaryAt: number;
    configRevision: number;
    sourceStamp: string;
    perpQuotesRef: readonly PerpetualQuote[] | null;
    varDirRef: { fetchedAt: number; rows: readonly VarListingDetail[] } | null;
    view: TickerTapeView;
  } | null = null;

  function readRuntimeSources() {
    const monitor = sources.monitor?.() ?? null;
    const perpEnabled = Boolean(monitor?.perpetual && monitor.control.enabled('perpetual'));
    const oilAvailable = Boolean(monitor?.oil && monitor.control.enabled('oil'));
    const goldoilAvailable = Boolean(monitor?.goldoil && monitor.control.enabled('goldoil'));
    const hynixAvailable = Boolean(monitor?.hynix && monitor.control.enabled('hynix'));
    const anthropicAvailable = Boolean(monitor?.anthropic && monitor.control.enabled('anthropic'));

    let ivView: IvMonitorView | null = null;
    const ivSource = sources.optionsIv?.() ?? null;
    if (ivSource) {
      try { ivView = ivSource.view('BTC', '7d'); } catch { ivView = null; }
    }

    let varDir: { fetchedAt: number; rows: readonly VarListingDetail[] } | null = null;
    if (sources.varDirectory) {
      try { varDir = sources.varDirectory() ?? null; } catch { varDir = null; }
    }

    const sectionsAvailable: Record<TickerSectionId, boolean> = {
      perpetual: perpEnabled || Boolean(varDir),
      oil: oilAvailable,
      goldoil: goldoilAvailable,
      hynix: hynixAvailable,
      anthropic: anthropicAvailable,
      optionsIv: Boolean(ivSource),
    };

    return {
      monitor,
      perpEnabled,
      oilAvailable,
      goldoilAvailable,
      hynixAvailable,
      anthropicAvailable,
      ivSource,
      ivView,
      varDir,
      sectionsAvailable,
    };
  }

  function view(): TickerTapeView {
    const now = clock();
    const config = configStore.getConfig();
    const rt = readRuntimeSources();
    const perpQuotes = config.sections.perpetual ? readPerpetualQuotes(rt.monitor) : [];
    const hasPerpVersion = typeof (rt.monitor?.perpetual as { quotesVersion?: unknown } | undefined)?.quotesVersion === 'function';
    const held = config.autoImportPositions
      ? collectHeldTickerSymbols(sources.heldPositions, now)
      : { symbols: [], ready: false };
    const currentStamp = [
      `${rt.perpEnabled}:${rt.oilAvailable}:${rt.goldoilAvailable}:${rt.hynixAvailable}:${rt.anthropicAvailable}:${Boolean(rt.ivSource)}:${Boolean(rt.varDir)}`,
      `${config.autoImportPositions}:${config.markPositions}:${held.ready}:${held.symbols.join(',')}`,
      config.sections.perpetual ? perpSourceStamp(rt.monitor, perpQuotes) : 'perp:off',
      specialistStamp(rt.monitor, config.sections),
      (config.sections.optionsIv || config.sections.perpetual) ? ivSourceStamp(rt.ivView) : 'iv:off',
      config.sections.perpetual ? varDirStamp(rt.varDir) : 'var:off',
    ].join('#');

    if (
      cachedView
      && now >= cachedView.builtAt
      && now - cachedView.builtAt < TICKER_TAPE_CACHE_TTL_MS
      && now < cachedView.staleBoundaryAt
      && cachedView.configRevision === config.revision
      && cachedView.sourceStamp === currentStamp
      && (hasPerpVersion ? perpQuotes === cachedView.perpQuotesRef : (perpQuotes === cachedView.perpQuotesRef || perpQuotes.length <= 64))
      && (rt.varDir === cachedView.varDirRef || (rt.varDir !== null && rt.varDir.rows.length <= 32))
    ) {
      return cachedView.view;
    }

    const activeSources: TickerSourceId[] = [];

    if (config.sections.perpetual && rt.perpEnabled) activeSources.push('perpetual');
    if (config.sections.oil && rt.oilAvailable) activeSources.push('oil');
    if (config.sections.goldoil && rt.goldoilAvailable) activeSources.push('goldoil');
    if (config.sections.hynix && rt.hynixAvailable) activeSources.push('hynix');
    if (config.sections.anthropic && rt.anthropicAvailable) activeSources.push('anthropic');
    if ((config.sections.optionsIv || config.sections.perpetual) && rt.ivSource) activeSources.push('optionsIv');
    if (config.sections.perpetual && rt.varDir) activeSources.push('varDirectory');

    const heldSet = new Set<string>(held.symbols);
    const shouldMark = config.autoImportPositions && config.markPositions;

    // 专项卡片优先于同名永续，避免原油/金油/海力士/ANT 出现双份重复条目；板块开关始终优先。
    const oilItem = config.sections.oil && rt.monitor ? collectOilItem(rt.monitor, now) : null;
    const goldoilItem = config.sections.goldoil && rt.monitor ? collectGoldOilItem(rt.monitor, now) : null;
    const hynixItem = config.sections.hynix && rt.monitor ? collectHynixItem(rt.monitor, now) : null;
    const anthropicItem = config.sections.anthropic && rt.monitor ? collectAnthropicItem(rt.monitor, now) : null;

    const oilHeld = config.autoImportPositions && hasAnyAlias(heldSet, OIL_HELD_ALIASES);
    const goldoilHeld = config.autoImportPositions && hasAnyAlias(heldSet, GOLDOIL_HELD_ALIASES);
    const hynixHeld = config.autoImportPositions && hasAnyAlias(heldSet, HYNIX_HELD_ALIASES);
    const anthropicHeld = config.autoImportPositions && hasAnyAlias(heldSet, ANTHROPIC_HELD_ALIASES);

    const customSet = new Set<string>();
    const perpOrder: string[] = [];
    const perpOrderSet = new Set<string>();
    if (config.sections.perpetual) {
      for (const sym of config.symbols) {
        if (!perpOrderSet.has(sym)) {
          perpOrderSet.add(sym);
          customSet.add(sym);
          perpOrder.push(sym);
        }
      }
      if (config.autoImportPositions) {
        for (const sym of held.symbols) {
          if (perpOrderSet.has(sym)) continue;
          // 专项板块已覆盖或已被用户手动关闭时，不借持仓导入绕过板块开关或制造重复。
          if (OIL_HELD_ALIASES.has(sym) && (oilItem || !config.sections.oil)) continue;
          if (HYNIX_HELD_ALIASES.has(sym) && (hynixItem || !config.sections.hynix)) continue;
          if (GOLDOIL_HELD_ALIASES.has(sym) && (goldoilItem || !config.sections.goldoil)) continue;
          if (ANTHROPIC_HELD_ALIASES.has(sym) && (anthropicItem || !config.sections.anthropic)) continue;
          perpOrderSet.add(sym);
          perpOrder.push(sym);
        }
      }
    }

    const perpItems = config.sections.perpetual ? collectPerpetualItems(perpQuotes, perpOrder, now) : new Map<string, TickerTapeItem>();
    const coveredSymbols = new Set<string>(perpItems.keys());
    const varItems = config.sections.perpetual
      ? collectVarFallbackItems(rt.varDir, perpOrder, coveredSymbols, now)
      : new Map<string, TickerTapeItem>();
    for (const symbol of varItems.keys()) coveredSymbols.add(symbol);
    const { spotFallback, ivItems } = collectOptionsIvItems(rt.ivView, coveredSymbols, now, config.sections.optionsIv);

    const entries: { item: TickerTapeItem; isHeld: boolean }[] = [];
    if (config.sections.perpetual) {
      let extraHeldEmitted = 0;
      for (const symbol of perpOrder) {
        const baseItem = perpItems.get(symbol) ?? varItems.get(symbol) ?? spotFallback.get(symbol);
        if (!baseItem) continue;
        const isCustom = customSet.has(symbol);
        if (!isCustom) {
          if (extraHeldEmitted >= MAX_AUTO_POSITION_SYMBOLS) continue;
          extraHeldEmitted += 1;
        }
        const isHeld = config.autoImportPositions && heldSet.has(symbol);
        entries.push({
          item: isHeld && shouldMark ? { ...baseItem, fromPosition: true } : baseItem,
          isHeld,
        });
      }
    }
    if (oilItem) entries.push({ item: oilHeld && shouldMark ? { ...oilItem, fromPosition: true } : oilItem, isHeld: oilHeld });
    if (goldoilItem) entries.push({ item: goldoilHeld && shouldMark ? { ...goldoilItem, fromPosition: true } : goldoilItem, isHeld: goldoilHeld });
    if (hynixItem) entries.push({ item: hynixHeld && shouldMark ? { ...hynixItem, fromPosition: true } : hynixItem, isHeld: hynixHeld });
    if (anthropicItem) entries.push({ item: anthropicHeld && shouldMark ? { ...anthropicItem, fromPosition: true } : anthropicItem, isHeld: anthropicHeld });
    if (config.sections.optionsIv) {
      for (const ivItem of ivItems) entries.push({ item: ivItem, isHeld: false });
    }

    const ordered = config.autoImportPositions && config.pinPositionsFirst
      ? [...entries.filter(e => e.isHeld), ...entries.filter(e => !e.isHeld)]
      : entries;
    const items = ordered.slice(0, MAX_TICKER_ITEMS).map(e => e.item);

    let liveCount = 0;
    let staleCount = 0;
    let latestUpdatedAt: number | null = null;
    for (const item of items) {
      if (item.stale) staleCount++;
      else liveCount++;
      if (latestUpdatedAt === null || item.updatedAt > latestUpdatedAt) latestUpdatedAt = item.updatedAt;
    }

    const built = markImmutableView<TickerTapeView>({
      schemaVersion: 1,
      latestUpdatedAt,
      activeSources,
      liveCount,
      staleCount,
      items,
      speed: config.speed,
      configRevision: config.revision,
    });
    cachedView = {
      builtAt: now,
      staleBoundaryAt: computeStaleBoundaryAt(items, now),
      configRevision: config.revision,
      sourceStamp: currentStamp,
      perpQuotesRef: perpQuotes,
      varDirRef: rt.varDir,
      view: built,
    };
    return built;
  }

  function configView(): TickerTapeConfigView {
    const now = clock();
    const config = configStore.getConfig();
    const rt = readRuntimeSources();
    const perpQuotes = readPerpetualQuotes(rt.monitor);
    const { catalog, symbolSet } = buildAvailableCatalog(perpQuotes, rt.varDir);

    const spotAvailable = new Set<string>();
    if (rt.ivView) {
      for (const cur of ['BTC', 'ETH'] as const) {
        if (isPositive(rt.ivView.overview[cur]?.spot)) spotAvailable.add(cur);
      }
    }

    const held = collectHeldTickerSymbols(sources.heldPositions, now);
    const matchedSymbols: string[] = [];
    let unmappedCount = 0;
    for (const sym of held.symbols) {
      const specialistMatched = (OIL_HELD_ALIASES.has(sym) && rt.oilAvailable)
        || (GOLDOIL_HELD_ALIASES.has(sym) && rt.goldoilAvailable)
        || (HYNIX_HELD_ALIASES.has(sym) && rt.hynixAvailable)
        || (ANTHROPIC_HELD_ALIASES.has(sym) && rt.anthropicAvailable);
      const quoteMatched = symbolSet.has(sym) || spotAvailable.has(sym);
      if (specialistMatched || quoteMatched) {
        matchedSymbols.push(sym);
      } else {
        unmappedCount += 1;
      }
    }

    return {
      schemaVersion: 1,
      config,
      defaults: configStore.defaults(),
      sectionsAvailable: rt.sectionsAvailable,
      detectedPositions: {
        symbols: matchedSymbols.slice(0, MAX_CUSTOM_TICKER_SYMBOLS),
        unmappedCount,
        sourcesReady: held.ready,
      },
      availableSymbols: catalog,
      storageError: configStore.storageError(),
    };
  }

  function saveConfig(rawBody: unknown): { conflict: boolean; view: TickerTapeConfigView } {
    const res = configStore.save(rawBody);
    if (res.ok) cachedView = null;
    return { conflict: !res.ok, view: configView() };
  }

  return { view, configView, saveConfig };
}

export function createTickerTapeReader(sources: TickerTapeSources): () => TickerTapeView {
  return createTickerTapeService(sources).view;
}
