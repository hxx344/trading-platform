// Gate CrossEx 规则支持 9 家永续所全仓合约；原生 Gate / OKX 深度按张数乘数换算。
import { createTradingRuleHistory, createSpecHistory, needsBookSpec } from './book-spec.ts';
import Decimal from '../vendor/decimal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { koreaPair, isHyperliquidTag, isTradingPair, READ_ONLY_MARKET, supportsQuote, type ParsedSymbol, legacyKoruPair, legacyKoruSymbol, parseSymbolInfo } from './pair.ts';
import { isTradingVenue, REST_FUNDING_MAX_AGE_MS, type LegacyVenue, type LegSide, type PairConfig, type Plan, type ShortVenue, type Venue } from './types.ts';
import { asterRule, type asterLimits } from './aster-rules.ts';
import { aster, ASTER_INFO, asterInstrument, deribit } from './linear-books.ts';
import { kraken } from './kraken.ts';
import { hyperliquidRule } from './limit-orders.ts';
import { lighterRule, type LighterLimits } from './lighter-rules.ts';
import { lighter } from './lighter.ts';
import { bookDepth, decimal, requireData, row, timestamp, unique, type Load, type PublicAdapter, type Row, type Result } from './public-adapter.ts';
export { bookDepth, marketDecimal } from './public-adapter.ts';

export interface Tier {
  min: string; max: string; leverage: string; maintenance: string; deduction: string;
}
export interface Rule {
  step: string; min: string; minNotional: string | null; tick: string;
  maxLimit: string; maxMarket: string; defaultLeverage: string; tiers: Tier[];
  hlMaxNotional?: string;
  supportRpi?: boolean;
  supportCross?: boolean;
}
type Level = [price: string, shares: string];
export interface BookChange { id: string; at: number; empty: boolean }
export interface Book {
  // 仅对 REST 和 WS 共用原生序号的全量流传递，序号可能超过安全整数范围。
  change?: BookChange;
  // 动态映射的页面推送附上原生代码，以便识别两次规格刷新之间的错配。
  native?: string;
  at: number;
  bids: Level[]; asks: Level[];
}
export interface BookFrame {
  now: number; short: ShortVenue;
  legASymbol?: string; legBSymbol?: string;
  // 合并推送或背压可能跳过空盘帧，后续每帧仍须携带撤销证据。
  withdrawn: { gate: number; rpi: number; hedge: number };
  specs?: { gate?: BookSpec; hedge?: BookSpec };
  changes?: { gate?: BookChange; hedge?: BookChange };
  // null 表示断源。双侧为空的快照表示该源时刻已撤销之前的深度。
  gate: Book | null; rpi: Book | null; hedge: Book | null;
}
export interface BookSpec {
  lighter?: LighterLimits;
  aster?: ReturnType<typeof asterLimits>;
  at: number; value: string; decimalSize?: boolean; native?: string; validAfter?: number; step?: string; tick?: string;
}
export interface Quote extends Book {
  bookUnavailable?: true;
  capacityUnavailable?: true;
  bookTimeSource?: 'request';
  markTimeSource?: 'request';
  halted?: boolean;
  fundingAt?: number;
  indexPrice?: string;
  intervalHours?: number;
  intervalUntil?: number;
  bookSpec?: BookSpec;
  withdrawnAt?: number;
  venue: Venue;
  symbol?: string;
  quoteCoin?: string;
  bid: string | null; ask: string | null;
  mark: string | null; markAt: number;
  funding: string | null; nextFunding: number | null;
  rule: Rule | null; ruleAt: number;
  // null + 无错误只表示未列入低容量清单，并非无限可开。
  capacity: string | null; capacityAt: number; capacityError: string | null;
  error: string | null;
}
export interface Market { gate: Quote; short: Quote }
export interface QuoteReadOptions { fresh?: boolean; capacity?: boolean; funding?: boolean; dividend?: boolean }
// Special plans retain their full market inputs. Omitting capacity requires an
// explicit reduce-only intent, never just a close or repair in the job history.
export function executionRead(plan: Plan, reduceOnly = false) {
  if (plan.exit || plan.dividendMandate || plan.korea || (plan.action !== 'open' && plan.action !== 'close')) return;
  return reduceOnly ? 'reduceOnly' as const : 'withCapacity' as const;
}

export interface MarketFeed {
  isBookCurrent?(quote: Quote): boolean;
  isMarkCurrent?(quote: Quote): boolean;
  /** 临发校验失败后只用于判因，不能据此发单。 */
  isQuoteExpired?(quote: Quote, markOnly: boolean): boolean;
  read(short: ShortVenue, fresh: boolean): Promise<Market>;
  readPair?(pair: PairConfig, fresh: boolean, fundingIntervals?: boolean, execution?: 'withCapacity' | 'reduceOnly'): Promise<Market>;
  readAdlPair?(pair: PairConfig, targetLeg: 'legA' | 'legB', needBothMarks: boolean): Promise<Market>;
  protection?(short: ShortVenue, opening: boolean): Promise<Market>;
  protectionPair?(pair: PairConfig, opening: boolean): Promise<Market>;
  readQuote?(venue: Venue, opts?: QuoteReadOptions): Promise<Quote>;
  readQuoteBySymbol?(symbol: string, side: LegSide, opts?: QuoteReadOptions): Promise<Quote>;
  readRule?(venue: Venue, fresh: boolean): Promise<{ rule: Rule | null; ruleAt: number }>;
  readRuleBySymbol?(symbol: string, fresh: boolean): Promise<{ rule: Rule | null; ruleAt: number }>;
}

const D = Decimal.clone({ precision: 96 });
const GATE = 'https://api.gateio.ws/api/v4';
// 未协商时 Gate 会截去小数张，低于一张的档位变成零。REST 和两个原生 WS 使用相同协议。
export const GATE_SIZE_HEADERS = { 'X-Gate-Size-Decimal': '1' } as const;
const BN = 'https://fapi.binance.com/fapi/v1';
const OKX = 'https://www.okx.com/api/v5';
const BYBIT = 'https://api.bybit.com/v5/market';
const HL = 'https://api.hyperliquid.xyz/info';
const symbol = (venue: LegacyVenue) => legacyKoruSymbol(venue);
const symbols = [symbol('GATE'), symbol('BINANCE'), symbol('OKX')].join(',');
export function parseTiers(raw: unknown): Tier[] {
  requireData(Array.isArray(raw) && raw.length > 0 && raw.length <= 256);
  let edge = '0';
  return raw.map((item, index) => {
    const tier = row(item);
    const min = decimal(tier.min_risk_limit_value, 'nonnegative'), max = decimal(tier.max_risk_limit_value);
    const maintenance = decimal(tier.maintenance_rate), deduction = decimal(tier.quick_cal_amount, 'nonnegative');
    const leverage = decimal(tier.leverage_max);
    requireData(String(tier.tier) === String(index + 1) && min === edge && new D(max).gt(min)
      && new D(maintenance).lte(1) && new D(leverage).gte(1) && new D(min).times(maintenance).gte(deduction));
    edge = max;
    return { min, max, maintenance, deduction, leverage };
  });
}
function liveContract(targetSymbol: string, contracts: unknown) {
  const parsed = parseSymbolInfo(targetSymbol);
  requireData(parsed && supportsQuote(parsed));
  const match = (r: Row) => r.symbol === targetSymbol;
  const info = unique(contracts, match);
  requireData(info.exchange_type === parsed.venue && info.business_type === 'FUTURE' && info.state === 'live'
    && String(info.delist_time) === '0');
  if (parsed.venue === 'HYPERLIQUID') requireData(isHyperliquidTag(info.tag));
  return info;
}
function ruleOfSymbol(targetSymbol: string, contracts: unknown, risks: unknown, spec?: BookSpec, meta?: unknown): Rule {
  requireData(isTradingVenue(parseSymbolInfo(targetSymbol)?.venue));
  const info = liveContract(targetSymbol, contracts);
  const match = (r: Row) => r.symbol === targetSymbol;
  return {
    supportCross: info.support_cross === 'true' || info.support_cross === true,
    step: decimal(info.lot_size), tick: decimal(info.tick_size), min: decimal(info.min_size),
    ...(info.exchange_type === 'LIGHTER' ? lighterRule(info, spec)
      : info.exchange_type === 'ASTER' ? asterRule(info, spec)
      : info.exchange_type === 'HYPERLIQUID' && info.tag === '' ? hyperliquidRule(info, spec, meta) : {
      supportRpi: info.support_rpi === 'true' || info.support_rpi === true,
      minNotional: info.min_notional === null ? null : decimal(info.min_notional, 'nonnegative'),
      maxLimit: decimal(info.max_limit_size), maxMarket: decimal(info.max_market_size),
    }),
    defaultLeverage: decimal(info.default_leverage), tiers: parseTiers(unique(risks, match).tiers),
  };
}
function capacityOfSymbol(targetSymbol: string, side: LegSide, data: unknown): string | null {
  requireData(Array.isArray(data));
  const matches = data.map(row).filter(item => {
    requireData(typeof item.symbol === 'string' && (item.position_side === 'LONG' || item.position_side === 'SHORT'));
    return item.symbol === targetSymbol && item.position_side === side;
  });
  requireData(matches.length <= 1);
  return matches.length === 0 ? null : decimal(matches[0].available_to_open_notional, 'nonnegative');
}
function okxRow(raw: unknown, book: boolean, instId: string): Row {
  const data = row(raw);
  requireData(data.code === '0');
  if (!book) return unique(data.data, item => item.instId === instId);
  const depth = unique(data.data, () => true);
  requireData(depth.instId === undefined || depth.instId === instId);
  return depth;
}
const unavailable: Result = { data: undefined, at: 0 };
export class InvalidOpenProtection extends Error {}
async function get(fetchImpl: typeof fetch, url: string, body?: unknown, classify = false): Promise<Result | null> {
  const start = Date.now();
  const signal = AbortSignal.timeout(4000);
  let received = false;
  try {
    const headers = { Accept: 'application/json', ...(url.startsWith(`${GATE}/futures/`) ? GATE_SIZE_HEADERS : {}) };
    const res = await fetchImpl(url, {
      redirect: 'error', cache: 'no-store', signal, headers,
      ...(body === undefined ? {} : {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
    });
    received = true;
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      if (classify && [408, 429, 500, 502, 503, 504].includes(res.status)) return unavailable;
      return null;
    }
    const data = await readJsonResponse(res, {
      maxBytes: (body === undefined && url.startsWith(GATE) ? 1 : 2) * 1024 * 1024, signal,
      // 保留数值型深度与容量原始十进制文本，不经二进制浮点数。
      reviver: (_key, value, context) => typeof value === 'number' ? context?.source ?? value : value,
    });
    const date = Date.parse(res.headers.get('date') ?? '');
    const rawAge = res.headers.get('age')?.trim() ?? '';
    const parsedAge = /^\d+$/.test(rawAge) ? Number(rawAge) : 0;
    const ageMs = parsedAge > 0 ? Math.min(parsedAge, 2_147_483_648) * 1000 : 0;
    const localAt = start - ageMs;
    return { data, at: Number.isFinite(date) ? Math.min(date + 999 - ageMs, localAt) : localAt };
  } catch {
    if (classify && (!received || signal.aborted)) return unavailable;
    return null;
  }
}

function okxUrl(base: string, quote: string) {
  return quote === 'USDC'
    ? `${OKX}/public/instruments?instType=FUTURES&instFamily=${base}-USD_UM_XPERP`
    : `${OKX}/public/instruments?instType=SWAP&instId=${base}-${quote}-SWAP`;
}

function bookSpecFor(targetSymbol: string, meta: Result | null, catalog: Result | null): BookSpec {
  const parsed = parseSymbolInfo(targetSymbol);
  requireData(parsed);
  const { base, quote, venue } = parsed;
  if (venue === 'HYPERLIQUID') {
    requireData(catalog && quote === 'USDC');
    const info = liveContract(targetSymbol, catalog.data);
    const spec: BookSpec = { at: catalog.at, value: '1', native: info.tag ? String(info.tag) + ':' + base : base };
    if (!info.tag) {
      try { Object.assign(spec, { step: decimal(info.lot_size), tick: decimal(info.tick_size) }); }
      catch { /* 缺少规格时仍保留已核对身份的只读盘口。 */ }
    }
    return spec;
  }
  requireData(meta);
  if (venue === 'GATE') {
    const info = row(meta.data);
    requireData(info.name === `${base}_${quote}` && info.type === 'direct' && info.status === 'trading' && info.in_delisting === false);
    return { at: meta.at, value: decimal(info.quanto_multiplier),
      decimalSize: typeof info.enable_decimal === 'boolean' ? info.enable_decimal : undefined };
  }
  requireData(venue === 'OKX');
  const xperp = quote === 'USDC';
  let info: Row;
  if (xperp) {
    const family = `${base}-USD_UM_XPERP`;
    const response = row(meta.data);
    requireData(response.code === '0' && catalog);
    info = unique(response.data, r => r.instFamily === family && r.state === 'live');
    requireData(info.instType === 'FUTURES' && info.ruleType === 'xperp' && info.settleCcy === 'USD'
      && typeof info.instId === 'string' && info.instId.startsWith(family + '-')
      && /^\d{6}$/.test(info.instId.slice(family.length + 1)) && timestamp(info.expTime) > Date.now() + 30_000);
    // 同族合约到期代码各不相同，必须再与 CrossEx 的股数和价格单位交叉核对。
    const rule = liveContract(targetSymbol, catalog.data);
    const value = new D(decimal(info.ctVal));
    requireData(value.times(decimal(info.lotSz)).eq(decimal(rule.lot_size))
      && value.times(decimal(info.minSz)).eq(decimal(rule.min_size)) && decimal(info.tickSz) === decimal(rule.tick_size));
  } else {
    info = okxRow(meta.data, false, `${base}-${quote}-SWAP`);
    requireData((info.instType === undefined || info.instType === 'SWAP') && (info.settleCcy === undefined || info.settleCcy === quote));
  }
  requireData(typeof info.instId === 'string' && info.ctType === 'linear' && info.ctValCcy === base && info.state === 'live'
    && (info.ctMult === undefined || info.ctMult === '' || decimal(info.ctMult) === '1'));
  return { native: info.instId, at: Math.min(meta.at, xperp ? catalog!.at : Infinity), value: decimal(info.ctVal) };
}

export function publicAdapter(venue: Venue): PublicAdapter | undefined {
  switch (venue) {
    case 'DERIBIT': return deribit;
    case 'LIGHTER': return lighter;
    case 'ASTER': return aster;
    case 'KRAKEN': return kraken;
  }
}

async function publicSpec(info: ParsedSymbol, catalog: Result | null, load: Load) {
  const adapter = publicAdapter(info.venue);
  requireData(adapter && catalog && supportsQuote(info));
  const rule = liveContract(info.symbol, catalog.data);
  const spec = await adapter.spec(info, rule, load);
  requireData(spec.native);
  return { ...spec, at: Math.min(catalog.at, spec.at) };
}

// 页面 WS 单独读取规格，执行行情从自己的规则请求和原生规格核对同一标的。
export async function loadBookMultiplier(venue: Venue, fetchImpl: typeof fetch, sym: string, load = marketLoader(fetchImpl)): Promise<BookSpec> {
  const parsed = parseSymbolInfo(sym);
  requireData(parsed && parsed.venue === venue && supportsQuote(parsed));
  if (publicAdapter(venue)) {
    return publicSpec(parsed, await load(`${GATE}/crossex/rule/symbols?symbols=${sym}`, 0), load);
  }
  const [meta, catalog] = await Promise.all([
    venue === 'GATE' ? get(fetchImpl, `${GATE}/futures/${parsed.quote.toLowerCase()}/contracts/${parsed.base}_${parsed.quote}`)
      : venue === 'OKX' ? get(fetchImpl, okxUrl(parsed.base, parsed.quote)) : null,
    venue === 'HYPERLIQUID' || (venue === 'OKX' && parsed.quote === 'USDC')
      ? get(fetchImpl, `${GATE}/crossex/rule/symbols?symbols=${sym}`) : null,
  ]);
  const spec = bookSpecFor(sym, meta, catalog);
  if (venue === 'GATE') requireData(typeof spec.decimalSize === 'boolean');
  return spec;
}

// USDC 线性永续在 Bybit 的 REST 与 WS 都使用 BASEPERP。
export const bybitNative = (base: string, quote: string) => base + (quote === 'USDC' ? 'PERP' : quote);

function bybitResult(wrapper: Row) {
  // get 的无损 JSON 解析会把数值型 retCode 也保留为原始文本。
  requireData(wrapper.retCode === '0' || wrapper.retCode === 0);
  return row(wrapper.result);
}

function recordEmptySide(q: Quote, at: number, bids: unknown, asks: unknown): void {
  if (at > 0 && at <= Date.now() + 1000 && Date.now() - at < 6000 &&
      Array.isArray(bids) && Array.isArray(asks) && (!bids.length || !asks.length)) {
    q.withdrawnAt = at;
  }
}

function readBook(q: Quote, targetSymbol: string, raw: unknown): void {
  const parsed = parseSymbolInfo(targetSymbol);
  requireData(parsed);
  if (parsed.venue === 'BYBIT') {
    const data = bybitResult(row(raw));
    requireData(data.s === bybitNative(parsed.base, parsed.quote));
    const at = timestamp(data.ts);
    recordEmptySide(q, at, data.b, data.a);
    const { bids, asks } = bookDepth(data.b, data.a, '1');
    Object.assign(q, { at, bids, asks, bid: bids[0][0], ask: asks[0][0] });
    return;
  }
  if (parsed.venue === 'HYPERLIQUID') {
    const data = row(raw);
    requireData(q.bookSpec?.native && data.coin === q.bookSpec.native);
    const bookLevels = data.levels;
    requireData(Array.isArray(bookLevels) && bookLevels.length === 2);
    const toPair = (side: unknown) => {
      requireData(Array.isArray(side));
      return side.map(lvl => {
        const entry = row(lvl);
        return [entry.px, entry.sz];
      });
    };
    const at = timestamp(data.time);
    recordEmptySide(q, at, bookLevels[0], bookLevels[1]);
    const { bids, asks } = bookDepth(toPair(bookLevels[0]), toPair(bookLevels[1]), '1');
    Object.assign(q, { at, bids, asks, bid: bids[0][0], ask: asks[0][0] });
    return;
  }
  if (parsed.venue === 'OKX') requireData(q.bookSpec?.native);
  const book = parsed.venue === 'OKX' ? okxRow(raw, true, q.bookSpec!.native!) : row(raw);
  if (parsed.venue === 'BINANCE') {
    const native = parsed.base + parsed.quote;
    requireData([book.s, book.symbol, book.ps].every(id => id === undefined || id === native));
  } else requireData(q.bookSpec);
  const multiplier = q.bookSpec?.value ?? '1';
  // update 与 T 才是行情源时刻，current / E 或收到 HTTP 响应的时刻都不能给旧深度续期。
  const at = parsed.venue === 'GATE' ? timestamp(book.update, true) : timestamp(parsed.venue === 'BINANCE' ? book.T : book.ts);
  recordEmptySide(q, at, book.bids, book.asks);
  const { bids, asks } = bookDepth(book.bids, book.asks, multiplier);
  Object.assign(q, { at, bids, asks, bid: bids[0][0], ask: asks[0][0] });
}
function readMark(q: Quote, targetSymbol: string, res: Result | null, funding: Result | null): void {
  const parsed = parseSymbolInfo(targetSymbol);
  requireData(parsed && res);
  if (parsed.venue === 'BYBIT') {
    const wrapper = row(res.data);
    const data = bybitResult(wrapper);
    requireData(data.category === 'linear');
    const info = unique(data.list, item => item.symbol === bybitNative(parsed.base, parsed.quote));
    Object.assign(q, { markAt: timestamp(wrapper.time), mark: decimal(info.markPrice) });
    try { q.indexPrice = decimal(info.indexPrice); } catch { /* optional */ }
    const interval = info.fundingIntervalHour;
    const hours = typeof interval === 'number' || (typeof interval === 'string' && /^\d{1,2}$/.test(interval))
      ? Number(interval) : NaN;
    if (Number.isInteger(hours) && hours >= 1 && hours <= 24) q.intervalHours = hours;
    try {
      const next = timestamp(info.nextFundingTime);
      const rate = decimal(info.fundingRate, 'signed');
      const now = Date.now();
      if (q.markAt <= now + 1000 && now - q.markAt < 120_000 && next > now) {
        q.nextFunding = next;
        q.fundingAt = q.markAt;
        q.funding = rate;
      }
    } catch { /* missing */ }
    return;
  }
  if (parsed.venue === 'HYPERLIQUID') {
    const pair = res.data;
    requireData(Array.isArray(pair) && pair.length === 2);
    const meta = row(pair[0]);
    const ctxs = pair[1];
    requireData(q.bookSpec?.native && Array.isArray(meta.universe) && Array.isArray(ctxs) && meta.universe.length === ctxs.length);
    const asset = unique(meta.universe, item => item.name === q.bookSpec!.native);
    requireData(asset.isDelisted === undefined || asset.isDelisted === false);
    const idx = meta.universe.indexOf(asset);
    const ctx = row(ctxs[idx]);
    q.markAt = res.at;
    q.mark = decimal(ctx.markPx);
    try { q.indexPrice = decimal(ctx.oraclePx); } catch { /* optional */ }
    q.intervalHours = 1;
    q.fundingAt = res.at;
    try {
      const rate = decimal(ctx.funding, 'signed');
      const nextHour = (Math.floor(res.at / 3_600_000) + 1) * 3_600_000;
      requireData(nextHour > Date.now() && Date.now() - res.at < 120_000);
      q.funding = rate;
      q.nextFunding = nextHour;
    } catch { /* missing */ }
    return;
  }
  if (parsed.venue === 'OKX' && parsed.quote === 'USDC') requireData(q.bookSpec?.native);
  const instId = q.bookSpec?.native ?? `${parsed.base}-${parsed.quote}-SWAP`;
  const info = parsed.venue === 'OKX' ? okxRow(res.data, false, instId) : row(res.data);
  if (parsed.venue === 'GATE') requireData(info.name === `${parsed.base}_${parsed.quote}`);
  if (parsed.venue === 'BINANCE') requireData(info.symbol === `${parsed.base}${parsed.quote}`);
  q.markAt = parsed.venue === 'GATE' ? res.at : timestamp(parsed.venue === 'BINANCE' ? info.time : info.ts);
  q.mark = decimal(parsed.venue === 'GATE' ? info.mark_price : parsed.venue === 'BINANCE' ? info.markPrice : info.markPx);
  if (parsed.venue === 'GATE' || parsed.venue === 'BINANCE') {
    try { q.indexPrice = decimal(parsed.venue === 'GATE' ? info.index_price : info.indexPrice); } catch { /* 独立缺失 */ }
    const integer = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && /^[0-9]{1,5}$/.test(v)) ? Number(v) : NaN;
    const sec = integer(info.funding_interval);
    if (parsed.venue === 'GATE' && Number.isSafeInteger(sec) && sec >= 60 && sec <= 86400) q.intervalHours = sec / 3600;
    const now = Date.now();
    const hourEnd = (Math.floor(now / 3600000) + 1) * 3600000;
    if (parsed.venue === 'BINANCE' && funding && Array.isArray(funding.data) && funding.data.length &&
        funding.at >= hourEnd - 3600000 && funding.at <= now + 1000 && funding.at + 60000 > now &&
        funding.data.every(r => {
          const h = integer(r?.fundingIntervalHours);
          return typeof r?.symbol === 'string' && /^[\p{L}\p{N}_.-]+$/u.test(r.symbol) &&
            r.symbol.toUpperCase() === r.symbol && Number.isInteger(h) && h >= 1 && h <= 24;
        })) {
      const matches = funding.data.filter(r => r.symbol === info.symbol);
      if (matches.length <= 1) {
        q.intervalHours = matches.length ? integer(matches[0].fundingIntervalHours) : 8;
        q.intervalUntil = Math.min(funding.at + 60000, hourEnd);
      }
    }
  }
  // 结算切换期不可把空字符串或上一期费率显示成下一期的 0；此项不参与保护价。
  if (parsed.venue !== 'OKX' || funding) {
    try {
      const f = parsed.venue === 'OKX' ? okxRow(funding!.data, false, instId) : info;
      const next = parsed.venue === 'GATE' ? timestamp(f.funding_next_apply, true)
        : timestamp(parsed.venue === 'BINANCE' ? f.nextFundingTime : f.fundingTime);
      const rate = decimal(parsed.venue === 'GATE' ? f.funding_rate : parsed.venue === 'BINANCE' ? f.lastFundingRate : f.fundingRate, 'signed');
      const at = parsed.venue === 'OKX' ? timestamp(f.ts) : q.markAt;
      const now = Date.now();
      if (at <= now + 1000 && now - at < REST_FUNDING_MAX_AGE_MS && next > now) {
        if (parsed.venue === 'OKX') {
          const hours = (Number(f.nextFundingTime) - next) / 3_600_000;
          if (Number.isInteger(hours) && hours >= 1 && hours <= 24) q.intervalHours = hours;
        }
        q.fundingAt = at;
        q.nextFunding = next;
        q.funding = rate;
      }
    } catch { /* 未取得费率时显示缺失 */ }
  }
}

function parseRule(targetSymbol: string, catalog: Result | null, tiers: Result | null, meta?: Result | null, spec?: BookSpec): { rule: Rule | null; ruleAt: number } {
  try {
    requireData(catalog && tiers);
    return {
      rule: ruleOfSymbol(targetSymbol, catalog.data, tiers.data, spec, meta?.data),
      ruleAt: Math.min(catalog.at, tiers.at, meta?.at ?? Infinity, spec?.at ?? Infinity),
    };
  } catch {
    return { rule: null, ruleAt: 0 };
  }
}

export function marketLoader(fetchImpl: typeof fetch, request: ReturnType<typeof createTradingRuleHistory>['request'] = start => start()) {
  const cache = new Map<string, { until: number; result: Promise<Result | null>; failed?: boolean }>();

  function load(url: string, ttl: number, body?: unknown, cacheFailure = true): Promise<Result | null> {
    const start = () => get(fetchImpl, url, body);
    if (ttl <= 0) return request(start);
    const key = body ? url + JSON.stringify(body) : url;
    // 大型原生目录和整盘响应及时释放。并发请求保留在途合并。
    const now = Date.now();
    for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
    const hit = cache.get(key);
    if (hit && (cacheFailure || !hit.failed)) return hit.result;
    const entry: { until: number; result: Promise<Result | null>; failed?: boolean } = {
      until: Infinity, result: request(start),
    };
    cache.set(key, entry);
    void entry.result.then(res => {
      const now = Date.now();
      const floor = Math.min(ttl, 500);
      if (res) {
        entry.until = Math.max(now + floor, Math.min(now + ttl, res.at + ttl));
      } else {
        entry.failed = true;
        entry.until = cacheFailure ? now + floor : 0;
        if (!cacheFailure && cache.get(key) === entry) cache.delete(key);
      }
    });
    return entry.result;
  }

  return load;
}

export function createMarket(fetchImpl: typeof fetch = fetch): MarketFeed {
  const tradingRules = createTradingRuleHistory();
  const load = marketLoader(fetchImpl, tradingRules.request);
  // 普通配对只为展示读取 Binance 的周期例外表。慢响应留给下次快照，不能拖慢盘口和实盘检查。
  const displayLoad = marketLoader(fetchImpl);
  let displayIntervals: Result | null = null;
  const depthOrCapacity = (url: string, ttl: number) => ttl ? load(url, ttl) : get(fetchImpl, url, undefined, true);
  const specs = createSpecHistory();
  // 规则先于盘口、容量和另一腿独立生效。三条读取路径共享同一撤销边界。
  function observedRule(symbol: string, venue: Venue | undefined, contracts: Promise<Result | null>, risks: Promise<Result | null>) {
    const record = venue === 'HYPERLIQUID' || venue === 'ASTER' ? tradingRules.begin(symbol) : null;
    const contract = record ? record.watch('contract', contracts, data => {
      const info = liveContract(symbol, data);
      requireData(info.tag === '');
      return JSON.stringify(info, ['contract_size', 'support_cross', 'lot_size', 'tick_size', 'min_size',
        'min_notional', 'max_limit_size', 'default_leverage']);
    }) : contracts;
    const limits = record ? record.watch('tiers', risks, data =>
      JSON.stringify(parseTiers(unique(data, item => item.symbol === symbol).tiers))) : risks;
    return async (native: Promise<Result | null> | null, spec: Promise<BookSpec | undefined> | BookSpec | undefined) => {
      const asset = record ? record.watch('native', native, data => {
        const coin = parseSymbolInfo(symbol)?.base;
        if (venue === 'ASTER') {
          requireData(coin);
          const instrument = asterInstrument(coin, data);
          requireData(instrument.limits);
          return JSON.stringify(instrument);
        }
        const item = unique(row(data).universe, entry => entry.name === coin);
        return JSON.stringify(item, ['name', 'isDelisted', 'onlyIsolated', 'szDecimals', 'maxLeverage']);
      }) : native;
      const [catalog, tiers, meta, bookSpec] = await Promise.all([contract, limits, asset, spec]);
      const parsed = parseRule(symbol, catalog, tiers, meta, bookSpec);
      return { ...(record ? record.verify(parsed) : parsed), bookSpec };
    };
  }
  function checkedRule(symbol: string, result: ReturnType<typeof parseRule>) {
    return tradingRules.current({ symbol, rule: result.rule }) ? result : { rule: null, ruleAt: 0 };
  }
  async function observeSpec(symbol: string, meta: Promise<Result | null> | null, contracts: Promise<Result | null>, specLoad: Load = load) {
    const parsed = parseSymbolInfo(symbol);
    if (!parsed || !needsBookSpec(parsed.venue)) return;
    const record = specs.begin(symbol);
    if (publicAdapter(parsed.venue)) {
      const publicLoad: Load = (url, age) => meta && url === ASTER_INFO ? meta : specLoad(url, age);
      try { return record(await publicSpec(parsed, await contracts, publicLoad)); }
      catch { return record(); }
    }
    const needsCatalog = parsed.venue === 'HYPERLIQUID' || (parsed.venue === 'OKX' && parsed.quote === 'USDC');
    const [info, catalog] = await Promise.all([meta, needsCatalog ? contracts : null]);
    try { return record(bookSpecFor(symbol, info, catalog)); }
    catch { return record(); }
  }

  function readCapacity(q: Quote, symbol: string, side: LegSide, cap: Result | null) {
    q.capacityAt = cap?.at ?? 0;
    try { q.capacity = capacityOfSymbol(symbol, side, cap?.data); }
    catch {
      q.capacityError = '开仓容量不可用';
      if (cap === unavailable) q.capacityUnavailable = true;
    }
  }

  async function quoteSymbol(
    targetSymbol: string,
    side: LegSide,
    contracts: Promise<Result | null>,
    risks: Promise<Result | null>,
    capacity: Promise<Result | null> | null,
    ttl: number,
    ruleTtl: number,
    wantFunding: boolean,
    korea = false,
    wantBook = true,
  ): Promise<Quote> {
    const parsed = parseSymbolInfo(targetSymbol);
    const venue: Venue = parsed?.venue ?? 'GATE';
    const quoteCoin = parsed?.quote ?? 'USDT';
    const base = parsed?.base ?? 'KORU';
    const settle = quoteCoin.toLowerCase();

    const q: Quote = {
      venue, symbol: targetSymbol, quoteCoin, at: 0, bids: [], asks: [], bid: null, ask: null,
      mark: null, markAt: 0, funding: null, nextFunding: null,
      rule: null, ruleAt: 0, capacity: null, capacityAt: 0, capacityError: null, error: null,
    };
    const errors: string[] = [];

    const adapter = publicAdapter(venue);
    if (adapter) {
      // 同一次读取中规格与报价共用一份 Lighter 目录，实盘新读不复用前一次缓存。
      let details: Promise<Result | null> | undefined;
      const adapterLoad: Load = (url, age) => venue === 'LIGHTER' && url.endsWith('/orderBookDetails')
        ? details ??= load(url, ttl ? age : 0)
        : load(url, ttl ? age : 0);
      const native = venue === 'ASTER' ? adapterLoad(ASTER_INFO, ruleTtl) : null;
      const spec = observeSpec(targetSymbol, native, contracts, adapterLoad);
      const checked = isTradingVenue(venue) ? observedRule(targetSymbol, venue, contracts, risks)(native, spec) : null;
      q.bookSpec = await spec;
      if (!q.bookSpec) {
        q.withdrawnAt = Date.now() + 1000;
        errors.push('原生合约或数量规格不可用');
      }
      else {
        try {
          await adapter.quote(q, q.bookSpec, adapterLoad);
        } catch { /* 深度、标记及费率可分别缺失 */ }
        const now = Date.now();
        const recent = (at: number) => at > 0 && at <= now + 1000 && now - at < 6000;
        if (!q.withdrawnAt || !recent(q.withdrawnAt)) delete q.withdrawnAt;
        if (!specs.current(q, true)) {
          Object.assign(q, { mark: null, markAt: 0, funding: null, nextFunding: null });
          errors.push('标记价不可用');
        }
        if (!recent(q.at) || !q.bids.length || !q.asks.length || !specs.current(q)) {
          Object.assign(q, { at: 0, bids: [], asks: [], bid: null, ask: null });
          errors.push('盘口不可用或已过期');
        }
        if (!wantFunding || (q.nextFunding !== null && q.nextFunding <= now)) {
          q.funding = q.nextFunding = null;
          delete q.fundingAt;
        }
      }
      if (checked) {
        const [parsedRule, cap] = await Promise.all([checked, capacity]);
        Object.assign(q, checkedRule(targetSymbol, parsedRule));
        if (venue === 'ASTER' && !q.bookSpec?.aster) errors.push('Aster 交易规格不可用，仅供查看行情');
        else if (venue === 'LIGHTER' && !q.bookSpec?.lighter) errors.push('Lighter 单笔限额不可用，仅供查看行情');
        else if (!q.rule) errors.push('全仓合约规则或风险档位不可用');
        if (capacity !== null) readCapacity(q, targetSymbol, side, cap);
        q.error = errors.join('、') || null;
      } else q.error = [...errors, READ_ONLY_MARKET].join('、');
      return q;
    }

    let book: Result | null = null;
    let mark: Result | null = null;
    let meta: Result | null = null;
    let funding: Result | null = null;
    let catalog: Result | null = null;
    let tiers: Result | null = null;
    let cap: Result | null = null;
    let mainRule: ReturnType<typeof parseRule> | undefined;

    if (venue === 'GATE') {
      const native = `${base}_${quoteCoin}`;
      const instrument = load(`${GATE}/futures/${settle}/contracts/${native}`, ttl);
      [catalog, tiers, cap, book, mark, q.bookSpec] = await Promise.all([
        contracts, risks, capacity,
        wantBook ? depthOrCapacity(`${GATE}/futures/${settle}/order_book?contract=${native}&limit=100`, ttl) : null,
        instrument, observeSpec(targetSymbol, instrument, contracts),
      ]);
    } else if (venue === 'BINANCE') {
      const native = `${base}${quoteCoin}`;
      // 包括 KORU/EWY 在内，页面不预热交易缓存。整点前的在途响应由 readMark 再核对。
      const display = ttl > 0 && wantFunding;
      const intervals = () => (display ? displayLoad : load)(`${BN}/fundingInfo`, Math.min(60_000, 3600000 - Date.now() % 3600000));
      if (display && !korea) void intervals().then(result => { displayIntervals = result; });
      [catalog, tiers, cap, book, mark, funding] = await Promise.all([
        contracts, risks, capacity,
        wantBook ? depthOrCapacity(`${BN}/depth?symbol=${native}&limit=100`, ttl) : null,
        load(`${BN}/premiumIndex?symbol=${native}`, ttl),
        korea && wantFunding ? intervals() : null,
      ]);
      if (display && !korea) funding = displayIntervals;
    } else if (venue === 'OKX') {
      const xperp = quoteCoin === 'USDC';
      const instruments = load(okxUrl(base, quoteCoin), ruleTtl);
      const observed = observeSpec(targetSymbol, instruments, contracts);
      const instId = xperp ? (await observed)?.native : `${base}-${quoteCoin}-SWAP`;
      [catalog, tiers, cap, book, mark, meta, funding, q.bookSpec] = await Promise.all([
        contracts, risks, capacity,
        wantBook && instId ? depthOrCapacity(`${OKX}/market/books?instId=${instId}&sz=100`, ttl) : null,
        instId ? load(`${OKX}/public/mark-price?instType=${xperp ? 'FUTURES' : 'SWAP'}&instId=${instId}`, ttl) : null,
        instruments,
        wantFunding && instId ? load(`${OKX}/public/funding-rate?instId=${instId}`, ttl) : null,
        observed,
      ]);
    } else if (venue === 'BYBIT') {
      const native = bybitNative(base, quoteCoin);
      [catalog, tiers, cap, [book, mark]] = await Promise.all([
        contracts, risks, capacity,
        Promise.all([
          wantBook ? load(`${BYBIT}/orderbook?category=linear&symbol=${native}&limit=50`, ttl) : null,
          load(`${BYBIT}/tickers?category=linear&symbol=${native}`, ttl),
        ]),
      ]);
    } else if (venue === 'HYPERLIQUID') {
      const observe = observedRule(targetSymbol, venue, contracts, risks);
      q.bookSpec = await observeSpec(targetSymbol, null, contracts);
      catalog = await contracts;
      const coin = q.bookSpec?.native;
      const dex = coin?.includes(':') ? coin.split(':')[0] : undefined;
      const marks = coin ? load(HL, ttl, { type: 'metaAndAssetCtxs', dex }) : Promise.resolve(null);
      const native = tradingRules.project(marks, res => res && Array.isArray(res.data) ? { at: res.at, data: res.data[0] } : null);
      [mainRule, cap, book, mark] = await Promise.all([
        observe(native, q.bookSpec), capacity,
        wantBook && coin ? load(HL, ttl, { type: 'l2Book', coin }) : null, marks,
      ]);
      if (q.bookSpec && Date.now() - q.bookSpec.at >= 30_000) q.bookSpec = undefined;
    } else {
      [catalog, tiers, cap] = await Promise.all([contracts, risks, capacity]);
    }

    const parsedRule = mainRule ? checkedRule(targetSymbol, mainRule)
      : parseRule(targetSymbol, catalog, tiers, venue === 'GATE' ? mark : meta);
    if (parsedRule.rule) {
      q.rule = parsedRule.rule;
      q.ruleAt = parsedRule.ruleAt;
    } else {
      const hlContract = venue === 'HYPERLIQUID' && q.bookSpec && liveContract(targetSymbol, catalog?.data);
      errors.push(hlContract && hlContract.tag === '' ? 'Hyperliquid 主盘交易规格不可用'
        : hlContract && (hlContract.max_limit_size == null || hlContract.max_market_size == null)
        ? '缺少单笔上限，仅供查看行情' : '全仓合约规则或风险档位不可用');
    }
    if (capacity !== null) readCapacity(q, targetSymbol, side, cap);
    if (isTradingVenue(venue)) {
      let missingMark = false;
      try { readMark(q, targetSymbol, mark, funding); }
      catch { missingMark = true; }
      if (wantBook) {
        try {
          readBook(q, targetSymbol, book?.data);
          requireData(specs.current(q));
        } catch {
          Object.assign(q, { at: 0, bids: [], asks: [], bid: null, ask: null });
          if (book === unavailable && !missingMark && !errors.length && specs.current(q, true)) q.bookUnavailable = true;
          errors.push('盘口或合约乘数不可用');
        }
      }
      if (missingMark) errors.push('标记价不可用');
    } else {
      errors.push(`${venue} 暂未接入公开盘口行情，暂不支持预览与下单`);
    }
    q.error = errors.join('、') || null;
    return q;
  }

  function ruleQuery(list: readonly string[]): string {
    const uniqueSyms = [...new Set(list)].sort();
    return uniqueSyms.join(',');
  }

  // 保护快照独立读取原生合约面值。不能把 CrossEx 深度中的张数直接作为股数。
  async function protection(pair: PairConfig, opening: boolean, syms = ruleQuery([pair.legA.symbol, pair.legB.symbol])) {
    requireData(isTradingPair(pair));
    function instrument(leg: PairConfig['legA']) {
      const parsed = parseSymbolInfo(leg.symbol);
      requireData(parsed && parsed.venue === leg.venue);
      if (leg.venue === 'GATE') return get(fetchImpl, `${GATE}/futures/${parsed.quote.toLowerCase()}/contracts/${parsed.base}_${parsed.quote}`);
      if (leg.venue === 'OKX') return get(fetchImpl, okxUrl(parsed.base, parsed.quote));
      return null;
    }
    const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${syms}`, 0);
    const risks = load(`${GATE}/crossex/rule/risk_limits?symbols=${syms}`, 0);
    function legRule(leg: PairConfig['legA']) {
      const native = leg.venue === 'ASTER' ? load(ASTER_INFO, 0) : null;
      return observedRule(leg.symbol, leg.venue, contracts, risks)(
        leg.venue === 'HYPERLIQUID' ? load(HL, 0, { type: 'meta' }) : native,
        observeSpec(leg.symbol, native ?? instrument(leg), contracts, url => get(fetchImpl, url)));
    }
    const [first, second, cap] = await Promise.all([
      legRule(pair.legA), legRule(pair.legB),
      opening ? depthOrCapacity(`${GATE}/crossex/rule/open_capacity`, 0) : null,
    ]);
    const gateRule = checkedRule(pair.legA.symbol, first);
    const shortRule = checkedRule(pair.legB.symbol, second);
    if (!gateRule.rule || !shortRule.rule) throw new InvalidOpenProtection('全仓合约规则或风险档位不可用');
    function base(leg: PairConfig['legA'], rule: ReturnType<typeof parseRule>, bookSpec?: BookSpec): Quote {
      let capacity: string | null = null;
      if (opening && cap !== unavailable) {
        try { capacity = capacityOfSymbol(leg.symbol, leg.side, cap?.data); }
        catch {
          throw new InvalidOpenProtection('开仓容量响应无效，请核对');
        }
      }
      if (bookSpec) rule.ruleAt = Math.min(rule.ruleAt, bookSpec.at);
      return {
        ...rule, bookSpec, venue: leg.venue, symbol: leg.symbol, quoteCoin: parseSymbolInfo(leg.symbol)!.quote,
        at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0, funding: null, nextFunding: null,
        capacity,
        capacityAt: cap?.at ?? 0, capacityError: cap === unavailable ? '开仓容量不可用' : null,
        ...(cap === unavailable ? { capacityUnavailable: true } : {}),
        error: needsBookSpec(leg.venue) && !bookSpec ? '盘口或合约乘数不可用' : null,
      };
    }
    return { gate: base(pair.legA, gateRule, first.bookSpec), short: base(pair.legB, shortRule, second.bookSpec) };
  }

  const quoteStatus = (q: Quote, markOnly: boolean) =>
    isTradingVenue(q.venue) && (markOnly || q.venue !== 'ASTER' || !!q.rule) && tradingRules.current(q)
      ? specs.status(q, markOnly) : 'revoked';
  return {
    isBookCurrent: q => quoteStatus(q, false) === 'current',
    isMarkCurrent: q => quoteStatus(q, true) === 'current',
    isQuoteExpired: (q, markOnly) => quoteStatus(q, markOnly) === 'expired',
    protection: (short, opening) => protection(legacyKoruPair(short), opening, symbols),
    protectionPair: protection,
    async read(short, fresh) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${symbols}`, ruleTtl);
      const risks = load(`${GATE}/crossex/rule/risk_limits?symbols=${symbols}`, ruleTtl);
      const capacity = depthOrCapacity(`${GATE}/crossex/rule/open_capacity`, ttl);
      const [gate, other] = await Promise.all([
        quoteSymbol(symbol('GATE'), 'LONG', contracts, risks, capacity, ttl, ruleTtl, true),
        quoteSymbol(symbol(short), 'SHORT', contracts, risks, capacity, ttl, ruleTtl, true),
      ]);
      return { gate, short: other };
    },
    async readPair(pair, fresh, fundingIntervals = false, execution) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const syms = ruleQuery([pair.legA.symbol, pair.legB.symbol]);
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${syms}`, ruleTtl);
      const trading = isTradingVenue(pair.legA.venue) || isTradingVenue(pair.legB.venue);
      const risks = trading ? load(`${GATE}/crossex/rule/risk_limits?symbols=${syms}`, ruleTtl) : Promise.resolve(null);
      // Only fresh quantity executions may omit independent, unused REST calls.
      // Default reads (including preview and display) still return both fields.
      const direct = fresh && !fundingIntervals && pair.ratioMode === 'qty' && !koreaPair(pair) &&
        pair.id !== 'exdiv' && (execution === 'withCapacity' || execution === 'reduceOnly');
      const capacity = trading && !(direct && execution === 'reduceOnly')
        ? depthOrCapacity(`${GATE}/crossex/rule/open_capacity`, ttl) : null;
      const [legA, legB] = await Promise.all([
        quoteSymbol(pair.legA.symbol, pair.legA.side, contracts, risks, capacity, ttl, ruleTtl,
          !direct || pair.legA.venue !== 'OKX', fundingIntervals || koreaPair(pair) || pair.id === 'exdiv'),
        quoteSymbol(pair.legB.symbol, pair.legB.side, contracts, risks, capacity, ttl, ruleTtl,
          !direct || pair.legB.venue !== 'OKX', fundingIntervals || pair.id === 'exdiv'),
      ]);
      return { gate: legA, short: legB };
    },
    async readAdlPair(pair, targetLeg, needBothMarks) {
      const ttl = 0;
      const ruleTtl = 15_000;
      const target = targetLeg === 'legA' ? pair.legA : pair.legB;
      const other = targetLeg === 'legA' ? pair.legB : pair.legA;
      // 与 readPair 共用双腿排序 key，提高 15 秒规则缓存命中率，且对失败响应不缓存 500ms。
      const syms = ruleQuery([pair.legA.symbol, pair.legB.symbol]);
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${syms}`, ruleTtl, undefined, false);
      const trading = isTradingVenue(target.venue) || (needBothMarks && isTradingVenue(other.venue));
      const risks = trading ? load(`${GATE}/crossex/rule/risk_limits?symbols=${syms}`, ruleTtl, undefined, false) : Promise.resolve(null);
      // 单腿只减也收到了双腿目录和风险档，立即观察对侧的撤销证据，不请求对侧盘口或签发规则。
      if (!needBothMarks && trading && (other.venue === 'ASTER' || other.venue === 'HYPERLIQUID')) {
        observedRule(other.symbol, other.venue, contracts, risks);
      }
      const isKorea = koreaPair(pair) || pair.id === 'exdiv';
      const emptyOther = (): Quote => ({
        venue: other.venue, symbol: other.symbol, quoteCoin: parseSymbolInfo(other.symbol)?.quote ?? 'USDT',
        at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0,
        funding: null, nextFunding: null, rule: null, ruleAt: 0,
        capacity: null, capacityAt: 0, capacityError: null, error: null,
      });
      const [targetQ, otherQ] = await Promise.all([
        quoteSymbol(target.symbol, target.side, contracts, risks, null, ttl, ruleTtl, false, targetLeg === 'legA' && isKorea, true),
        needBothMarks
          ? quoteSymbol(other.symbol, other.side, contracts, risks, null, ttl, ruleTtl, false, targetLeg === 'legB' && isKorea, false)
          : Promise.resolve(emptyOther()),
      ]);
      return targetLeg === 'legA' ? { gate: targetQ, short: otherQ } : { gate: otherQ, short: targetQ };
    },
    async readQuote(venue, { fresh = false, capacity: wantCapacity = true, funding = true } = {}) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const target = legacyKoruSymbol(venue as LegacyVenue);
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${symbols}`, ruleTtl);
      const risks = load(`${GATE}/crossex/rule/risk_limits?symbols=${symbols}`, ruleTtl);
      const cap = wantCapacity ? load(`${GATE}/crossex/rule/open_capacity`, ttl) : null;
      return quoteSymbol(target, venue === 'GATE' ? 'LONG' : 'SHORT', contracts, risks, cap, ttl, ruleTtl, funding);
    },
    async readQuoteBySymbol(targetSymbol, side, { fresh = false, capacity: wantCapacity = true, funding = true, dividend = false } = {}) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${targetSymbol}`, ruleTtl);
      const trading = isTradingVenue(parseSymbolInfo(targetSymbol)?.venue);
      const risks = trading ? load(`${GATE}/crossex/rule/risk_limits?symbols=${targetSymbol}`, ruleTtl) : Promise.resolve(null);
      const cap = trading && wantCapacity ? load(`${GATE}/crossex/rule/open_capacity`, ttl) : null;
      return quoteSymbol(targetSymbol, side, contracts, risks, cap, ttl, ruleTtl, funding, dividend);
    },
    async readRule(venue, fresh) {
      const ruleTtl = fresh ? 0 : 15_000;
      const target = legacyKoruSymbol(venue as LegacyVenue);
      const [catalog, tiers] = await Promise.all([
        load(`${GATE}/crossex/rule/symbols?symbols=${symbols}`, ruleTtl),
        load(`${GATE}/crossex/rule/risk_limits?symbols=${symbols}`, ruleTtl),
      ]);
      return parseRule(target, catalog, tiers);
    },
    async readRuleBySymbol(targetSymbol, fresh) {
      if (!isTradingVenue(parseSymbolInfo(targetSymbol)?.venue)) return { rule: null, ruleAt: 0 };
      const ruleTtl = fresh ? 0 : 15_000;
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${targetSymbol}`, ruleTtl);
      const venue = parseSymbolInfo(targetSymbol)?.venue;
      const native = venue === 'ASTER' ? load(ASTER_INFO, ruleTtl) : null;
      const result = await observedRule(targetSymbol, venue, contracts,
        load(`${GATE}/crossex/rule/risk_limits?symbols=${targetSymbol}`, ruleTtl))(
        venue === 'HYPERLIQUID' ? load(HL, ruleTtl, { type: 'meta' }) : native,
        venue === 'LIGHTER' || venue === 'ASTER' || venue === 'HYPERLIQUID'
          ? observeSpec(targetSymbol, native, contracts, fresh ? url => get(fetchImpl, url) : load) : undefined);
      const { rule, ruleAt } = checkedRule(targetSymbol, result);
      return { rule, ruleAt };
    },
  };
}
