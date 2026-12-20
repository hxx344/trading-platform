// Gate CrossEx 规则支持 9 家永续所全仓合约；原生 Gate / OKX 深度按张数乘数换算。
import Decimal from '../vendor/decimal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import { isMarketSupportedVenue, legacyKoruSymbol, parseSymbolInfo } from './pair.ts';
import type { LegacyVenue, LegSide, PairConfig, ShortVenue, Venue } from './types.ts';

export interface Tier {
  min: string; max: string; leverage: string; maintenance: string; deduction: string;
}
export interface Rule {
  step: string; min: string; minNotional: string | null; tick: string;
  maxLimit: string; maxMarket: string; defaultLeverage: string; tiers: Tier[];
  supportRpi?: boolean;
  supportCross?: boolean;
}
type Level = [price: string, shares: string];
export interface Book {
  at: number;
  bids: Level[]; asks: Level[];
}
export interface BookFrame {
  now: number; short: ShortVenue;
  legASymbol?: string; legBSymbol?: string;
  // 合并推送或背压可能跳过空盘帧，后续每帧仍须携带撤销证据。
  withdrawn: { gate: number; rpi: number; hedge: number };
  // null 表示断源。双侧为空的快照表示该源时刻已撤销之前的深度。
  gate: Book | null; rpi: Book | null; hedge: Book | null;
}
export interface Quote extends Book {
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
export interface QuoteReadOptions { fresh?: boolean; capacity?: boolean; funding?: boolean }
export interface MarketFeed {
  read(short: ShortVenue, fresh: boolean): Promise<Market>;
  readPair?(pair: PairConfig, fresh: boolean): Promise<Market>;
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
type Row = Record<string, unknown>;

function requireData(test: unknown): asserts test {
  if (!test) throw new Error('CrossEx 公开数据不完整');
}
function row(raw: unknown): Row {
  requireData(raw !== null && typeof raw === 'object' && !Array.isArray(raw));
  return raw as Row;
}
function unique(raw: unknown, match: (item: Row) => boolean): Row {
  requireData(Array.isArray(raw));
  const rows = raw.map(row).filter(match);
  requireData(rows.length === 1);
  return rows[0];
}
function decimal(value: unknown, kind: 'positive' | 'nonnegative' | 'signed' = 'positive'): string {
  requireData((typeof value === 'string' || typeof value === 'number') && /^-?\d{1,18}(?:\.\d{1,24})?$/.test(String(value)));
  const x = new D(value);
  requireData(kind === 'signed' || (kind === 'positive' ? x.gt(0) : x.gte(0)));
  return x.toFixed();
}
export { decimal as marketDecimal };
function timestamp(value: unknown, seconds = false): number {
  const ms = Math.floor(Number(decimal(value)) * (seconds ? 1000 : 1));
  requireData(Number.isSafeInteger(ms));
  return ms;
}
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
function ruleOfSymbol(targetSymbol: string, contracts: unknown, risks: unknown): Rule {
  const parsed = parseSymbolInfo(targetSymbol);
  requireData(parsed);
  const match = (r: Row) => r.symbol === targetSymbol;
  const info = unique(contracts, match);
  requireData(info.exchange_type === parsed.venue && info.business_type === 'FUTURE' && info.state === 'live'
    && String(info.delist_time) === '0');
  return {
    supportRpi: info.support_rpi === 'true' || info.support_rpi === true,
    supportCross: info.support_cross === 'true' || info.support_cross === true,
    step: decimal(info.lot_size), tick: decimal(info.tick_size), min: decimal(info.min_size),
    minNotional: info.min_notional === null ? null : decimal(info.min_notional, 'nonnegative'),
    maxLimit: decimal(info.max_limit_size), maxMarket: decimal(info.max_market_size),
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
function levels(raw: unknown, multiplier: string, bids: boolean): Level[] {
  requireData(Array.isArray(raw) && raw.length > 0 && raw.length <= 1000);
  let previous: Decimal | null = null;
  return raw.map(item => {
    const [price, size] = Array.isArray(item) ? item : [row(item).p, row(item).s];
    const px = decimal(price);
    requireData(!previous || (bids ? previous.gt(px) : previous.lt(px)));
    previous = new D(px);
    return [px, new D(decimal(size)).times(multiplier).toFixed()];
  });
}
function okxRow(raw: unknown, book = false, instId = 'KORU-USDT-SWAP'): Row {
  const data = row(raw);
  requireData(data.code === '0');
  return unique(data.data, item => book || item.instId === instId);
}
type Result = { data: unknown; at: number };
async function postJson(fetchImpl: typeof fetch, url: string, body: unknown): Promise<Result | null> {
  const start = Date.now();
  const signal = AbortSignal.timeout(4000);
  try {
    const res = await fetchImpl(url, {
      method: 'POST', redirect: 'error', cache: 'no-store', signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) { void res.body?.cancel().catch(() => {}); return null; }
    const data = await readJsonResponse(res, {
      maxBytes: 2 * 1024 * 1024, signal,
      reviver: (_key, value, context) => typeof value === 'number' ? context?.source ?? value : value,
    });
    return { data, at: start };
  } catch {
    return null;
  }
}
async function get(fetchImpl: typeof fetch, url: string): Promise<Result | null> {
  const start = Date.now();
  const signal = AbortSignal.timeout(4000);
  try {
    const headers = { Accept: 'application/json', ...(url.startsWith(`${GATE}/futures/`) ? GATE_SIZE_HEADERS : {}) };
    const res = await fetchImpl(url, { redirect: 'error', cache: 'no-store', signal, headers });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const data = await readJsonResponse(res, {
      maxBytes: 1024 * 1024, signal,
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
    return null;
  }
}

function contractMultiplierFor(targetSymbol: string, meta: unknown): string {
  const parsed = parseSymbolInfo(targetSymbol);
  requireData(parsed);
  if (parsed.venue === 'GATE') {
    const info = row(meta);
    const native = `${parsed.base}_${parsed.quote}`;
    requireData(info.name === native && info.type === 'direct' && info.status === 'trading' && info.in_delisting === false);
    return decimal(info.quanto_multiplier);
  } else if (parsed.venue === 'OKX') {
    const instId = `${parsed.base}-${parsed.quote}-SWAP`;
    const info = okxRow(meta, false, instId);
    requireData(info.ctType === 'linear' && info.ctValCcy === parsed.base && info.state === 'live'
      && (!info.ctMult || decimal(info.ctMult) === '1'));
    return decimal(info.ctVal);
  }
  return '1';
}

// 页面行情独立读取公开合约规格，不占用执行器的缓存或在途请求。
export async function loadBookMultiplier(venue: 'GATE' | 'OKX', fetchImpl: typeof fetch, targetSymbol?: string) {
  const sym = targetSymbol ?? legacyKoruSymbol(venue);
  const parsed = parseSymbolInfo(sym);
  requireData(parsed && parsed.venue === venue);
  const meta = await get(fetchImpl, venue === 'GATE'
    ? `${GATE}/futures/${parsed.quote.toLowerCase()}/contracts/${parsed.base}_${parsed.quote}`
    : `${OKX}/public/instruments?instType=SWAP&instId=${parsed.base}-${parsed.quote}-SWAP`);
  requireData(meta);
  const decimalSize = venue === 'GATE' && row(meta.data).enable_decimal;
  requireData(typeof decimalSize === 'boolean');
  return { value: contractMultiplierFor(sym, meta.data), at: meta.at, decimalSize };
}

export function bookDepth(rawBids: unknown, rawAsks: unknown, multiplier: string) {
  const bids = levels(rawBids, multiplier, true), asks = levels(rawAsks, multiplier, false);
  requireData(new D(bids[0][0]).lt(asks[0][0]));
  return { bids, asks };
}

function bybitResult(wrapper: Row) {
  // get 的无损 JSON 解析会把数值型 retCode 也保留为原始文本。
  requireData(wrapper.retCode === '0' || wrapper.retCode === 0);
  return row(wrapper.result);
}

function readBook(q: Quote, targetSymbol: string, raw: unknown, meta: unknown): void {
  const parsed = parseSymbolInfo(targetSymbol);
  requireData(parsed);
  if (parsed.venue === 'BYBIT') {
    const data = bybitResult(row(raw));
    requireData(data.s === `${parsed.base}${parsed.quote}`);
    const at = timestamp(data.ts);
    const { bids, asks } = bookDepth(data.b, data.a, '1');
    Object.assign(q, { at, bids, asks, bid: bids[0][0], ask: asks[0][0] });
    return;
  }
  if (parsed.venue === 'HYPERLIQUID') {
    const data = row(raw);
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
    const { bids, asks } = bookDepth(toPair(bookLevels[0]), toPair(bookLevels[1]), '1');
    Object.assign(q, { at, bids, asks, bid: bids[0][0], ask: asks[0][0] });
    return;
  }
  const instId = `${parsed.base}-${parsed.quote}-SWAP`;
  const book = parsed.venue === 'OKX' ? okxRow(raw, true, instId) : row(raw);
  const multiplier = contractMultiplierFor(targetSymbol, meta);
  // update 与 T 才是行情源时刻，current / E 或收到 HTTP 响应的时刻都不能给旧深度续期。
  const at = parsed.venue === 'GATE' ? timestamp(book.update, true) : timestamp(parsed.venue === 'BINANCE' ? book.T : book.ts);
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
    const info = unique(data.list, item => item.symbol === `${parsed.base}${parsed.quote}`);
    Object.assign(q, { markAt: timestamp(wrapper.time), mark: decimal(info.markPrice) });
    try {
      const next = timestamp(info.nextFundingTime);
      const rate = decimal(info.fundingRate, 'signed');
      const now = Date.now();
      if (q.markAt <= now + 1000 && now - q.markAt < 120_000 && next > now) {
        q.nextFunding = next;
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
    requireData(Array.isArray(meta.universe) && Array.isArray(ctxs));
    const idx = meta.universe.findIndex(item => {
      if (!item || typeof item !== 'object') return false;
      const name = String((item as Row).name ?? '');
      return name === parsed.base || name === `xyz:${parsed.base}`;
    });
    requireData(idx >= 0 && idx < ctxs.length);
    const ctx = row(ctxs[idx]);
    q.markAt = res.at;
    q.mark = decimal(ctx.markPx);
    try {
      const rate = decimal(ctx.funding, 'signed');
      const nextHour = (Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000;
      q.funding = rate;
      q.nextFunding = nextHour;
    } catch { /* missing */ }
    return;
  }
  const instId = `${parsed.base}-${parsed.quote}-SWAP`;
  const info = parsed.venue === 'OKX' ? okxRow(res.data, false, instId) : row(res.data);
  if (parsed.venue === 'GATE') requireData(info.name === `${parsed.base}_${parsed.quote}`);
  if (parsed.venue === 'BINANCE') requireData(info.symbol === `${parsed.base}${parsed.quote}`);
  q.markAt = parsed.venue === 'GATE' ? res.at : timestamp(parsed.venue === 'BINANCE' ? info.time : info.ts);
  q.mark = decimal(parsed.venue === 'GATE' ? info.mark_price : parsed.venue === 'BINANCE' ? info.markPrice : info.markPx);
  // 结算切换期不可把空字符串或上一期费率显示成下一期的 0；此项不参与保护价。
  if (parsed.venue !== 'OKX' || funding) {
    try {
      const f = parsed.venue === 'OKX' ? okxRow(funding!.data, false, instId) : info;
      const next = parsed.venue === 'GATE' ? timestamp(f.funding_next_apply, true)
        : timestamp(parsed.venue === 'BINANCE' ? f.nextFundingTime : f.fundingTime);
      const rate = decimal(parsed.venue === 'GATE' ? f.funding_rate : parsed.venue === 'BINANCE' ? f.lastFundingRate : f.fundingRate, 'signed');
      const at = parsed.venue === 'OKX' ? timestamp(f.ts) : q.markAt;
      const now = Date.now();
      if (at <= now + 1000 && now - at < 120_000 && next > now) {
        q.nextFunding = next;
        q.funding = rate;
      }
    } catch { /* 未取得费率时显示缺失 */ }
  }
}

function parseRule(targetSymbol: string, catalog: Result | null, tiers: Result | null, meta?: Result | null): { rule: Rule | null; ruleAt: number } {
  try {
    requireData(catalog && tiers);
    return {
      rule: ruleOfSymbol(targetSymbol, catalog.data, tiers.data),
      ruleAt: Math.min(catalog.at, tiers.at, meta?.at ?? Infinity),
    };
  } catch {
    return { rule: null, ruleAt: 0 };
  }
}

export function createMarket(fetchImpl: typeof fetch = fetch): MarketFeed {
  const cache = new Map<string, { until: number; result: Promise<Result | null> }>();
  const hlDexCache = new Map<string, '' | 'xyz'>();

  function load(url: string, ttl: number): Promise<Result | null> {
    if (ttl <= 0) return get(fetchImpl, url);
    const hit = cache.get(url);
    if (hit && hit.until > Date.now()) return hit.result;
    const entry = { until: Infinity, result: get(fetchImpl, url) };
    cache.set(url, entry);
    void entry.result.then(res => {
      const now = Date.now();
      const floor = Math.min(ttl, 500);
      entry.until = res ? Math.max(now + floor, Math.min(now + ttl, res.at + ttl)) : now + floor;
    });
    return entry.result;
  }

  function loadPost(key: string, url: string, body: unknown, ttl: number): Promise<Result | null> {
    if (ttl <= 0) return postJson(fetchImpl, url, body);
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.result;
    const entry = { until: Infinity, result: postJson(fetchImpl, url, body) };
    cache.set(key, entry);
    void entry.result.then(res => {
      const now = Date.now();
      const floor = Math.min(ttl, 500);
      entry.until = res ? Math.max(now + floor, Math.min(now + ttl, res.at + ttl)) : now + floor;
    });
    return entry.result;
  }

  async function fetchHyperliquid(base: string, ttl: number, ruleTtl: number): Promise<[Result | null, Result | null]> {
    const known = hlDexCache.get(base);
    const tryOrder: ('' | 'xyz')[] = known !== undefined
      ? [known, known === 'xyz' ? '' : 'xyz']
      : ['xyz', ''];
    const markTtl = ttl <= 0 ? 0 : Math.min(ruleTtl, ttl);
    for (const dex of tryOrder) {
      const coin = dex ? `${dex}:${base}` : base;
      const metaBody = dex ? { type: 'metaAndAssetCtxs', dex } : { type: 'metaAndAssetCtxs' };
      const [book, mark] = await Promise.all([
        loadPost(`hl:book:${coin}`, HL, { type: 'l2Book', coin }, ttl),
        loadPost(`hl:mark:${dex || 'main'}`, HL, metaBody, markTtl),
      ]);
      const rawLevels = book && book.data && typeof book.data === 'object' ? (book.data as Row).levels : undefined;
      const validBook = Array.isArray(rawLevels) && rawLevels.length === 2
        && Array.isArray(rawLevels[0]) && rawLevels[0].length > 0
        && Array.isArray(rawLevels[1]) && rawLevels[1].length > 0;
      const universe = Array.isArray(mark?.data) && mark.data.length === 2 && mark.data[0] && typeof mark.data[0] === 'object'
        ? (mark.data[0] as Row).universe : undefined;
      const hasCoinInMeta = Array.isArray(universe) && universe.some(item =>
        item && typeof item === 'object' && String((item as Row).name ?? '') === coin,
      );
      if (validBook && mark && hasCoinInMeta) {
        hlDexCache.set(base, dex);
        return [book, mark];
      }
    }
    hlDexCache.delete(base);
    return [null, null];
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

    let book: Result | null = null;
    let mark: Result | null = null;
    let meta: Result | null = null;
    let funding: Result | null = null;
    let catalog: Result | null = null;
    let tiers: Result | null = null;
    let cap: Result | null = null;

    if (venue === 'GATE') {
      const native = `${base}_${quoteCoin}`;
      [catalog, tiers, cap, book, mark] = await Promise.all([
        contracts, risks, capacity,
        load(`${GATE}/futures/${settle}/order_book?contract=${native}&limit=100`, ttl),
        load(`${GATE}/futures/${settle}/contracts/${native}`, ttl),
      ]);
    } else if (venue === 'BINANCE') {
      const native = `${base}${quoteCoin}`;
      [catalog, tiers, cap, book, mark] = await Promise.all([
        contracts, risks, capacity,
        load(`${BN}/depth?symbol=${native}&limit=100`, ttl),
        load(`${BN}/premiumIndex?symbol=${native}`, ttl),
      ]);
    } else if (venue === 'OKX') {
      const instId = `${base}-${quoteCoin}-SWAP`;
      [catalog, tiers, cap, book, mark, meta, funding] = await Promise.all([
        contracts, risks, capacity,
        load(`${OKX}/market/books?instId=${instId}&sz=100`, ttl),
        load(`${OKX}/public/mark-price?instType=SWAP&instId=${instId}`, ttl),
        load(`${OKX}/public/instruments?instType=SWAP&instId=${instId}`, ruleTtl),
        wantFunding ? load(`${OKX}/public/funding-rate?instId=${instId}`, ttl) : null,
      ]);
    } else if (venue === 'BYBIT') {
      const native = `${base}${quoteCoin}`;
      [catalog, tiers, cap, [book, mark]] = await Promise.all([
        contracts, risks, capacity,
        Promise.all([
          load(`${BYBIT}/orderbook?category=linear&symbol=${native}&limit=50`, ttl),
          load(`${BYBIT}/tickers?category=linear&symbol=${native}`, ttl),
        ]),
      ]);
    } else if (venue === 'HYPERLIQUID') {
      [catalog, tiers, cap, [book, mark]] = await Promise.all([
        contracts, risks, capacity,
        fetchHyperliquid(base, ttl, ruleTtl),
      ]);
    } else {
      [catalog, tiers, cap] = await Promise.all([contracts, risks, capacity]);
    }

    q.capacityAt = cap?.at ?? 0;
    const parsedRule = parseRule(targetSymbol, catalog, tiers, meta);
    if (parsedRule.rule) {
      q.rule = parsedRule.rule;
      q.ruleAt = parsedRule.ruleAt;
    } else {
      errors.push('全仓合约规则或风险档位不可用');
    }
    if (capacity !== null) {
      try { q.capacity = capacityOfSymbol(targetSymbol, side, cap?.data); }
      catch { q.capacityError = '开仓容量不可用'; }
    }
    if (isMarketSupportedVenue(venue)) {
      try { readBook(q, targetSymbol, book?.data, venue === 'GATE' ? mark?.data : meta?.data); }
      catch { errors.push('盘口或合约乘数不可用'); }
      try { readMark(q, targetSymbol, mark, funding); }
      catch { errors.push('标记价不可用'); }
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

  return {
    async protection(short, opening) {
      const [catalog, tiers, cap] = await Promise.all([
        get(fetchImpl, `${GATE}/crossex/rule/symbols?symbols=${symbols}`),
        get(fetchImpl, `${GATE}/crossex/rule/risk_limits?symbols=${symbols}`),
        opening ? get(fetchImpl, `${GATE}/crossex/rule/open_capacity`) : null,
      ]);
      function base(venue: LegacyVenue): Quote {
        const target = symbol(venue);
        const rule = parseRule(target, catalog, tiers);
        requireData(rule.rule);
        return {
          ...rule, venue, symbol: target, quoteCoin: 'USDT', at: 0, bids: [], asks: [], bid: null, ask: null,
          mark: null, markAt: 0, funding: null, nextFunding: null,
          capacity: opening ? capacityOfSymbol(target, venue === 'GATE' ? 'LONG' : 'SHORT', cap?.data) : null,
          capacityAt: cap?.at ?? 0, capacityError: null, error: null,
        };
      }
      return { gate: base('GATE'), short: base(short) };
    },
    async protectionPair(pair, opening) {
      const syms = ruleQuery([pair.legA.symbol, pair.legB.symbol]);
      const [catalog, tiers, cap] = await Promise.all([
        get(fetchImpl, `${GATE}/crossex/rule/symbols?symbols=${syms}`),
        get(fetchImpl, `${GATE}/crossex/rule/risk_limits?symbols=${syms}`),
        opening ? get(fetchImpl, `${GATE}/crossex/rule/open_capacity`) : null,
      ]);
      function base(leg: PairConfig['legA']): Quote {
        const rule = parseRule(leg.symbol, catalog, tiers);
        requireData(rule.rule);
        return {
          ...rule, venue: leg.venue, symbol: leg.symbol, quoteCoin: parseSymbolInfo(leg.symbol)?.quote ?? 'USDT',
          at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0,
          funding: null, nextFunding: null,
          capacity: opening ? capacityOfSymbol(leg.symbol, leg.side, cap?.data) : null,
          capacityAt: cap?.at ?? 0, capacityError: null, error: null,
        };
      }
      return { gate: base(pair.legA), short: base(pair.legB) };
    },
    async read(short, fresh) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${symbols}`, ruleTtl);
      const risks = load(`${GATE}/crossex/rule/risk_limits?symbols=${symbols}`, ruleTtl);
      const capacity = load(`${GATE}/crossex/rule/open_capacity`, ttl);
      const [gate, other] = await Promise.all([
        quoteSymbol(symbol('GATE'), 'LONG', contracts, risks, capacity, ttl, ruleTtl, true),
        quoteSymbol(symbol(short), 'SHORT', contracts, risks, capacity, ttl, ruleTtl, true),
      ]);
      return { gate, short: other };
    },
    async readPair(pair, fresh) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const syms = ruleQuery([pair.legA.symbol, pair.legB.symbol]);
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${syms}`, ruleTtl);
      const risks = load(`${GATE}/crossex/rule/risk_limits?symbols=${syms}`, ruleTtl);
      const capacity = load(`${GATE}/crossex/rule/open_capacity`, ttl);
      const [legA, legB] = await Promise.all([
        quoteSymbol(pair.legA.symbol, pair.legA.side, contracts, risks, capacity, ttl, ruleTtl, true),
        quoteSymbol(pair.legB.symbol, pair.legB.side, contracts, risks, capacity, ttl, ruleTtl, true),
      ]);
      return { gate: legA, short: legB };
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
    async readQuoteBySymbol(targetSymbol, side, { fresh = false, capacity: wantCapacity = true, funding = true } = {}) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${targetSymbol}`, ruleTtl);
      const risks = load(`${GATE}/crossex/rule/risk_limits?symbols=${targetSymbol}`, ruleTtl);
      const cap = wantCapacity ? load(`${GATE}/crossex/rule/open_capacity`, ttl) : null;
      return quoteSymbol(targetSymbol, side, contracts, risks, cap, ttl, ruleTtl, funding);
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
      const ruleTtl = fresh ? 0 : 15_000;
      const [catalog, tiers] = await Promise.all([
        load(`${GATE}/crossex/rule/symbols?symbols=${targetSymbol}`, ruleTtl),
        load(`${GATE}/crossex/rule/risk_limits?symbols=${targetSymbol}`, ruleTtl),
      ]);
      return parseRule(targetSymbol, catalog, tiers);
    },
  };
}
