// Gate CrossEx 规则以 KORU 计量；只有原生 Gate / OKX 深度要从张数换算。
import Decimal from '../vendor/decimal.mjs';
import { readJsonResponse } from '../vendor/response.mjs';
import type { ShortVenue, Venue } from './types.ts';

export interface Tier {
  min: string; max: string; leverage: string; maintenance: string; deduction: string;
}
export interface Rule {
  step: string; min: string; minNotional: string | null; tick: string;
  maxLimit: string; maxMarket: string; defaultLeverage: string; tiers: Tier[];
  supportRpi?: boolean;
}
type Level = [price: string, shares: string];
export interface Book {
  at: number;
  bids: Level[]; asks: Level[];
}
export interface BookFrame {
  now: number; short: ShortVenue;
  // 合并推送或背压可能跳过空盘帧，后续每帧仍须携带撤销证据。
  withdrawn: { gate: number; rpi: number; hedge: number };
  // null 表示断源。双侧为空的快照表示该源时刻已撤销之前的深度。
  gate: Book | null; rpi: Book | null; hedge: Book | null;
}
export interface Quote extends Book {
  venue: Venue;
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
  protection?(short: ShortVenue, opening: boolean): Promise<Market>;
  readQuote?(venue: Venue, opts?: QuoteReadOptions): Promise<Quote>;
  readRule?(venue: Venue, fresh: boolean): Promise<{ rule: Rule | null; ruleAt: number }>;
}

const D = Decimal.clone({ precision: 96 });
const GATE = 'https://api.gateio.ws/api/v4';
const BN = 'https://fapi.binance.com/fapi/v1';
const OKX = 'https://www.okx.com/api/v5';
const symbol = (venue: Venue) => `${venue}_FUTURE_KORU_USDT`;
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
function ruleOf(venue: Venue, contracts: unknown, risks: unknown): Rule {
  const match = (r: Row) => r.symbol === symbol(venue);
  const info = unique(contracts, match);
  requireData(info.exchange_type === venue && info.business_type === 'FUTURE' && info.state === 'live'
    && (info.support_cross === 'true' || info.support_cross === true) && String(info.delist_time) === '0');
  return {
    supportRpi: info.support_rpi === 'true' || info.support_rpi === true,
    step: decimal(info.lot_size), tick: decimal(info.tick_size), min: decimal(info.min_size),
    minNotional: info.min_notional === null ? null : decimal(info.min_notional, 'nonnegative'),
    maxLimit: decimal(info.max_limit_size), maxMarket: decimal(info.max_market_size),
    defaultLeverage: decimal(info.default_leverage), tiers: parseTiers(unique(risks, match).tiers),
  };
}
function capacityOf(venue: Venue, data: unknown): string | null {
  requireData(Array.isArray(data));
  const side = venue === 'GATE' ? 'LONG' : 'SHORT';
  const matches = data.map(row).filter(item => {
    requireData(typeof item.symbol === 'string' && (item.position_side === 'LONG' || item.position_side === 'SHORT'));
    return item.symbol === symbol(venue) && item.position_side === side;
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
function okxRow(raw: unknown, book = false): Row {
  const data = row(raw);
  requireData(data.code === '0');
  return unique(data.data, item => book || item.instId === 'KORU-USDT-SWAP');
}
type Result = { data: unknown; at: number };
async function get(fetchImpl: typeof fetch, url: string): Promise<Result | null> {
  const start = Date.now();
  const signal = AbortSignal.timeout(4000);
  try {
    const res = await fetchImpl(url, { redirect: 'error', cache: 'no-store', signal, headers: { Accept: 'application/json' } });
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

function contractMultiplier(venue: Venue, meta: unknown): string {
  if (venue === 'GATE') {
    const info = row(meta);
    requireData(info.name === 'KORU_USDT' && info.type === 'direct' && info.status === 'trading' && info.in_delisting === false);
    return decimal(info.quanto_multiplier);
  } else if (venue === 'OKX') {
    const info = okxRow(meta);
    requireData(info.ctType === 'linear' && info.ctValCcy === 'KORU' && info.state === 'live'
      && (!info.ctMult || decimal(info.ctMult) === '1'));
    return decimal(info.ctVal);
  }
  return '1';
}

// 页面行情独立读取公开合约规格，不占用执行器的缓存或在途请求。
export async function loadBookMultiplier(venue: 'GATE' | 'OKX', fetchImpl: typeof fetch) {
  const meta = await get(fetchImpl, venue === 'GATE' ? `${GATE}/futures/usdt/contracts/KORU_USDT`
    : `${OKX}/public/instruments?instType=SWAP&instId=KORU-USDT-SWAP`);
  requireData(meta);
  // 原生 WebSocket 未协商 Gate 小数张协议，若合约切换规格不可继续按整数张展示。
  if (venue === 'GATE') requireData(row(meta.data).enable_decimal === false);
  return { value: contractMultiplier(venue, meta.data), at: meta.at };
}

export function bookDepth(rawBids: unknown, rawAsks: unknown, multiplier: string) {
  const bids = levels(rawBids, multiplier, true), asks = levels(rawAsks, multiplier, false);
  requireData(new D(bids[0][0]).lt(asks[0][0]));
  return { bids, asks };
}

function readBook(q: Quote, raw: unknown, meta: unknown): void {
  const book = q.venue === 'OKX' ? okxRow(raw, true) : row(raw);
  const multiplier = contractMultiplier(q.venue, meta);
  // update 与 T 才是行情源时刻，current / E 或收到 HTTP 响应的时刻都不能给旧深度续期。
  const at = q.venue === 'GATE' ? timestamp(book.update, true) : timestamp(q.venue === 'BINANCE' ? book.T : book.ts);
  const { bids, asks } = bookDepth(book.bids, book.asks, multiplier);
  Object.assign(q, { at, bids, asks, bid: bids[0][0], ask: asks[0][0] });
}
function readMark(q: Quote, res: Result | null, funding: Result | null): void {
  requireData(res);
  const info = q.venue === 'OKX' ? okxRow(res.data) : row(res.data);
  if (q.venue === 'GATE') requireData(info.name === 'KORU_USDT');
  if (q.venue === 'BINANCE') requireData(info.symbol === 'KORUUSDT');
  q.markAt = q.venue === 'GATE' ? res.at : timestamp(q.venue === 'BINANCE' ? info.time : info.ts);
  q.mark = decimal(q.venue === 'GATE' ? info.mark_price : q.venue === 'BINANCE' ? info.markPrice : info.markPx);
  // 结算切换期不可把空字符串或上一期费率显示成下一期的 0；此项不参与保护价。
  if (q.venue !== 'OKX' || funding) {
    try {
      const f = q.venue === 'OKX' ? okxRow(funding!.data) : info;
      const next = q.venue === 'GATE' ? timestamp(f.funding_next_apply, true)
        : timestamp(q.venue === 'BINANCE' ? f.nextFundingTime : f.fundingTime);
      const rate = decimal(q.venue === 'GATE' ? f.funding_rate : q.venue === 'BINANCE' ? f.lastFundingRate : f.fundingRate, 'signed');
      const at = q.venue === 'OKX' ? timestamp(f.ts) : q.markAt;
      const now = Date.now();
      if (at <= now + 1000 && now - at < 120_000 && next > now) {
        q.nextFunding = next;
        q.funding = rate;
      }
    } catch { /* 未取得费率时显示缺失 */ }
  }
}

function parseRule(venue: Venue, catalog: Result | null, tiers: Result | null, meta?: Result | null): { rule: Rule | null; ruleAt: number } {
  try {
    requireData(catalog && tiers);
    return {
      rule: ruleOf(venue, catalog.data, tiers.data),
      ruleAt: Math.min(catalog.at, tiers.at, meta?.at ?? Infinity),
    };
  } catch {
    return { rule: null, ruleAt: 0 };
  }
}

export function createMarket(fetchImpl: typeof fetch = fetch): MarketFeed {
  // 只有两个固定组合。页面并发读取合并；临发复核不复用页面规则、行情、容量或其在途请求。
  const cache = new Map<string, { until: number; result: Promise<Result | null> }>();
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
  async function quote(
    venue: Venue,
    contracts: Promise<Result | null>,
    risks: Promise<Result | null>,
    capacity: Promise<Result | null> | null,
    ttl: number,
    ruleTtl: number,
    wantFunding: boolean,
  ): Promise<Quote> {
    const gate = venue === 'GATE', okx = venue === 'OKX';
    const [catalog, tiers, cap, book, mark, meta, funding] = await Promise.all([
      contracts, risks, capacity,
      load(gate ? `${GATE}/futures/usdt/order_book?contract=KORU_USDT&limit=100`
        : okx ? `${OKX}/market/books?instId=KORU-USDT-SWAP&sz=100` : `${BN}/depth?symbol=KORUUSDT&limit=100`, ttl),
      load(gate ? `${GATE}/futures/usdt/contracts/KORU_USDT`
        : okx ? `${OKX}/public/mark-price?instType=SWAP&instId=KORU-USDT-SWAP` : `${BN}/premiumIndex?symbol=KORUUSDT`, ttl),
      okx ? load(`${OKX}/public/instruments?instType=SWAP&instId=KORU-USDT-SWAP`, ruleTtl) : null,
      okx && wantFunding ? load(`${OKX}/public/funding-rate?instId=KORU-USDT-SWAP`, ttl) : null,
    ]);
    const q: Quote = {
      venue, at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0, funding: null, nextFunding: null,
      rule: null, ruleAt: 0, capacity: null, capacityAt: cap?.at ?? 0, capacityError: null, error: null,
    };
    const errors: string[] = [];
    const parsed = parseRule(venue, catalog, tiers, meta);
    if (parsed.rule) {
      q.rule = parsed.rule;
      q.ruleAt = parsed.ruleAt;
    } else {
      errors.push('全仓合约规则或风险档位不可用');
    }
    if (capacity !== null) {
      try { q.capacity = capacityOf(venue, cap?.data); }
      catch { q.capacityError = '开仓容量不可用'; }
    }
    try { readBook(q, book?.data, gate ? mark?.data : meta?.data); }
    catch { errors.push('盘口或合约乘数不可用'); }
    try { readMark(q, mark, funding); }
    catch { errors.push('标记价不可用'); }
    q.error = errors.join('、') || null;
    return q;
  }
  return {
    async protection(short, opening) {
      const [catalog, tiers, cap] = await Promise.all([
        get(fetchImpl, `${GATE}/crossex/rule/symbols?symbols=${symbols}`),
        get(fetchImpl, `${GATE}/crossex/rule/risk_limits?symbols=${symbols}`),
        opening ? get(fetchImpl, `${GATE}/crossex/rule/open_capacity`) : null,
      ]);
      function base(venue: Venue): Quote {
        const rule = parseRule(venue, catalog, tiers);
        requireData(rule.rule);
        return {
          ...rule, venue, at: 0, bids: [], asks: [], bid: null, ask: null, mark: null, markAt: 0,
          funding: null, nextFunding: null, capacity: opening ? capacityOf(venue, cap?.data) : null,
          capacityAt: cap?.at ?? 0, capacityError: null, error: null,
        };
      }
      return { gate: base('GATE'), short: base(short) };
    },
    async read(short, fresh) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${symbols}`, ruleTtl);
      const risks = load(`${GATE}/crossex/rule/risk_limits?symbols=${symbols}`, ruleTtl);
      const capacity = load(`${GATE}/crossex/rule/open_capacity`, ttl);
      const [gate, other] = await Promise.all([
        quote('GATE', contracts, risks, capacity, ttl, ruleTtl, true),
        quote(short, contracts, risks, capacity, ttl, ruleTtl, true),
      ]);
      return { gate, short: other };
    },
    async readQuote(venue, { fresh = false, capacity: wantCapacity = true, funding = true } = {}) {
      const ttl = fresh ? 0 : 1000;
      const ruleTtl = fresh ? 0 : 15_000;
      const contracts = load(`${GATE}/crossex/rule/symbols?symbols=${symbols}`, ruleTtl);
      const risks = load(`${GATE}/crossex/rule/risk_limits?symbols=${symbols}`, ruleTtl);
      const cap = wantCapacity ? load(`${GATE}/crossex/rule/open_capacity`, ttl) : null;
      return quote(venue, contracts, risks, cap, ttl, ruleTtl, funding);
    },
    async readRule(venue, fresh) {
      const ruleTtl = fresh ? 0 : 15_000;
      const [catalog, tiers] = await Promise.all([
        load(`${GATE}/crossex/rule/symbols?symbols=${symbols}`, ruleTtl),
        load(`${GATE}/crossex/rule/risk_limits?symbols=${symbols}`, ruleTtl),
      ]);
      return parseRule(venue, catalog, tiers);
    },
  };
}
