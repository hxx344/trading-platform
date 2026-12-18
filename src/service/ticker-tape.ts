// 工作台底部行情滚动条纯内存聚合器：同步读取已有采集器与目录缓存，零外网请求、零阻塞、零私有账户字段。
import { VAR_DIRECTORY_TTL_MS } from '../market/observer-protocol.ts';
import type { IvWindow } from '../options/iv-math.ts';
import type { IvMonitorView } from '../options/iv-monitor.ts';
import {
  TICKER_MAX_FUTURE_MS,
  type TickerDirection,
  type TickerSourceId,
  type TickerTapeItem,
  type TickerTapeView,
} from '../ticker-tape.ts';
import type { VarListingDetail } from '../var-screener/feed.ts';
import { anthropicPremium } from '../vendor/anthropic-market.mjs';
import { PERPETUAL_STALE_MS, type PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { EXCHANGES } from '../vendor/perpetual-venues.mjs';
import type { MonitorRuntime } from './monitor.ts';

export const CORE_PERP_SYMBOLS = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'HYPE', 'SUI', 'AVAX', 'LINK'] as const;
const PERP_VENUE_PRIORITY = ['binance', 'okx', 'bybit', 'hyperliquid', 'bitget', 'gate', 'aster', 'lighter', 'kraken'] as const;
const PERP_VENUE_RANK = new Map<string, number>(PERP_VENUE_PRIORITY.map((venue, index) => [venue, index]));
const EXCHANGE_NAMES = new Map<string, string>(EXCHANGES.map(item => [item.id, item.name]));
const QUOTE_PRIORITY = new Map<string, number>([['USDT', 0], ['USDC', 1], ['USD', 2], ['USDG', 3]]);
const VAR_LIVE_STALE_MS = 120_000;
const FLAT_EPSILON = 0.005;

export interface TickerTapeSources {
  monitor?: () => MonitorRuntime | null | undefined;
  optionsIv?: () => { view(currency: 'BTC' | 'ETH', window: IvWindow): IvMonitorView } | null | undefined;
  varDirectory?: () => { fetchedAt: number; rows: readonly VarListingDetail[] } | null | undefined;
  now?: () => number;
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

function collectPerpetualItems(monitor: MonitorRuntime, now: number): Map<string, TickerTapeItem> {
  const result = new Map<string, TickerTapeItem>();
  if (!monitor.perpetual || !monitor.control.enabled('perpetual')) return result;
  let quotes: PerpetualQuote[];
  try {
    quotes = monitor.perpetual.liveQuotes();
  } catch {
    return result;
  }
  const allowed = new Set<string>(CORE_PERP_SYMBOLS);
  const best = new Map<string, { quote: PerpetualQuote; price: number; updatedAt: number; hasMark: boolean; rank: number; quoteRank: number }>();

  for (const quote of quotes) {
    if (quote.delisting || quote.comparable === false) continue;
    const base = quote.base.trim().toUpperCase();
    if (!allowed.has(base)) continue;
    const quoteRank = QUOTE_PRIORITY.get(quote.quoteCurrency.trim().toUpperCase());
    if (quoteRank === undefined) continue;
    const picked = perpPriceAndTime(quote);
    if (!picked) continue;
    const rank = PERP_VENUE_RANK.get(quote.exchange) ?? 999;
    const prev = best.get(base);
    const better = !prev
      || rank < prev.rank
      || (rank === prev.rank && picked.hasMark !== prev.hasMark && picked.hasMark)
      || (rank === prev.rank && picked.hasMark === prev.hasMark && quoteRank < prev.quoteRank)
      || (rank === prev.rank && picked.hasMark === prev.hasMark && quoteRank === prev.quoteRank && picked.updatedAt > prev.updatedAt)
      || (rank === prev.rank && picked.hasMark === prev.hasMark && quoteRank === prev.quoteRank && picked.updatedAt === prev.updatedAt && quote.symbol < prev.quote.symbol);
    if (better) best.set(base, { quote, ...picked, rank, quoteRank });
  }

  for (const symbol of CORE_PERP_SYMBOLS) {
    const entry = best.get(symbol);
    if (!entry) continue;
    const annualPct = perpAnnualizedPct(entry.quote);
    result.set(symbol, {
      id: `perp:${symbol}`,
      symbol,
      category: 'perp',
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
  existingSymbols: ReadonlySet<string>,
  now: number,
): Map<string, TickerTapeItem> {
  const result = new Map<string, TickerTapeItem>();
  if (!directory || !Array.isArray(directory.rows) || directory.rows.length === 0) return result;
  const wanted = new Set<string>(CORE_PERP_SYMBOLS.filter(symbol => !existingSymbols.has(symbol)));
  if (wanted.size === 0) return result;

  const bySymbol = new Map<string, VarListingDetail>();
  for (const row of directory.rows) {
    const symbol = row.listing.symbol.trim().toUpperCase();
    if (!wanted.has(symbol)) continue;
    if (row.listing.contractType !== 'perpetual') continue;
    if (row.marketStatus === 'closed') continue;
    if (!isPositive(row.listing.markPrice)) continue;
    if (!bySymbol.has(symbol)) bySymbol.set(symbol, row);
  }

  for (const symbol of CORE_PERP_SYMBOLS) {
    const row = bySymbol.get(symbol);
    if (!row) continue;
    const liveValid = row.livePrice.state === 'live'
      && isPositive(row.livePrice.markPrice)
      && validEpoch(row.livePrice.at);
    const price = liveValid ? row.livePrice.markPrice! : row.listing.markPrice;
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
      category: 'perp',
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

    if (isPositive(ov.dvol)) {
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

export function createTickerTapeReader(sources: TickerTapeSources): () => TickerTapeView {
  const clock = sources.now ?? Date.now;

  return (): TickerTapeView => {
    const now = clock();
    const monitor = sources.monitor?.() ?? null;
    const activeSources: TickerSourceId[] = [];

    if (monitor?.perpetual && monitor.control.enabled('perpetual')) activeSources.push('perpetual');
    if (monitor?.oil && monitor.control.enabled('oil')) activeSources.push('oil');
    if (monitor?.goldoil && monitor.control.enabled('goldoil')) activeSources.push('goldoil');
    if (monitor?.hynix && monitor.control.enabled('hynix')) activeSources.push('hynix');
    if (monitor?.anthropic && monitor.control.enabled('anthropic')) activeSources.push('anthropic');

    let ivView: IvMonitorView | null = null;
    const ivSource = sources.optionsIv?.() ?? null;
    if (ivSource) {
      activeSources.push('optionsIv');
      try { ivView = ivSource.view('BTC', '7d'); } catch { ivView = null; }
    }

    let varDir: { fetchedAt: number; rows: readonly VarListingDetail[] } | null = null;
    if (sources.varDirectory) {
      try { varDir = sources.varDirectory() ?? null; } catch { varDir = null; }
      if (varDir) activeSources.push('varDirectory');
    }

    const perpItems = monitor ? collectPerpetualItems(monitor, now) : new Map<string, TickerTapeItem>();
    const coveredSymbols = new Set<string>(perpItems.keys());
    const varItems = collectVarFallbackItems(varDir, coveredSymbols, now);
    for (const symbol of varItems.keys()) coveredSymbols.add(symbol);
    const { spotFallback, ivItems } = collectOptionsIvItems(ivView, coveredSymbols, now);

    const items: TickerTapeItem[] = [];
    for (const symbol of CORE_PERP_SYMBOLS) {
      const item = perpItems.get(symbol) ?? varItems.get(symbol) ?? spotFallback.get(symbol);
      if (item) items.push(item);
    }
    if (monitor) {
      const oil = collectOilItem(monitor, now);
      if (oil) items.push(oil);
      const goldoil = collectGoldOilItem(monitor, now);
      if (goldoil) items.push(goldoil);
      const hynix = collectHynixItem(monitor, now);
      if (hynix) items.push(hynix);
      const anthropic = collectAnthropicItem(monitor, now);
      if (anthropic) items.push(anthropic);
    }
    items.push(...ivItems);

    let liveCount = 0;
    let staleCount = 0;
    let latestUpdatedAt: number | null = null;
    for (const item of items) {
      if (item.stale) staleCount++;
      else liveCount++;
      if (latestUpdatedAt === null || item.updatedAt > latestUpdatedAt) latestUpdatedAt = item.updatedAt;
    }

    return {
      schemaVersion: 1,
      latestUpdatedAt,
      activeSources,
      liveCount,
      staleCount,
      items,
    };
  };
}
