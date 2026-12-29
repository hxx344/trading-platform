// Deribit USDC 和 Aster USDT 线性永续直接以标的数量报盘。两者都只订前 20 档全量频道。
import Decimal from '../vendor/decimal.mjs';
import { asterLimits } from './aster-rules.ts';
import type { BookSpec, Quote } from './market.ts';
import { bookDepth, decimal, requireData, row, timestamp, unique, type PublicAdapter, type Row } from './public-adapter.ts';

const DERIBIT = 'https://www.deribit.com/api/v2/public';
const ASTER = 'https://fapi.asterdex.com/fapi/v3';
export const ASTER_INFO = ASTER + '/exchangeInfo';
const channel = (native: string) => `book.${native}.none.20.100ms`;
const stream = (native: string) => `${native.toLowerCase()}@depth20@100ms`;

// Deribit 对小价格和资金费使用科学计数法。只展开有界指数，仍保留原十进制精度。
function expand(raw: unknown) {
  return typeof raw === 'string' && /^-?\d{1,18}(?:\.\d{1,24})?[eE][+-]?\d{1,2}$/.test(raw)
    ? new Decimal(raw).toFixed() : raw;
}

function parse(raw: unknown) {
  requireData(typeof raw === 'string' && raw.length <= 65_536);
  return row(JSON.parse(raw, (_k, v, ctx?: { source?: string }) => typeof v === 'number' ? ctx?.source : v));
}

function specOf(rule: Row, native: string, at: number, lot: unknown, price: unknown, min: unknown) {
  const step = decimal(expand(lot)), tick = decimal(expand(price));
  requireData(step === decimal(rule.lot_size) && tick === decimal(rule.tick_size)
    && decimal(expand(min)) === decimal(rule.min_size));
  return { native, value: '1', step, tick, at };
}

function snapshot(spec: BookSpec, time: unknown, seq: unknown, bids: unknown, asks: unknown) {
  const at = timestamp(time);
  requireData(typeof seq === 'string' && /^\d{1,20}$/.test(seq));
  const sequence = BigInt(seq);
  function side(levels: unknown) {
    requireData(Array.isArray(levels) && levels.length <= 20);
    return levels.map(pair => {
      requireData(Array.isArray(pair) && pair.length === 2);
      const price = decimal(expand(pair[0])), size = decimal(expand(pair[1]));
      requireData(spec.step && spec.tick && new Decimal(size).mod(spec.step).isZero()
        && new Decimal(price).mod(spec.tick).isZero());
      return [price, size];
    });
  }
  try {
    return { book: { at, change: { id: seq, at, empty: false }, ...bookDepth(side(bids), side(asks), '1') }, sequence };
  } catch {
    return { book: { at, change: { id: seq, at, empty: true }, bids: [], asks: [] }, sequence };
  }
}

function setBook(q: Quote, { book }: ReturnType<typeof snapshot>) {
  q.change = book.change;
  if (!book.bids.length) q.withdrawnAt = book.at;
  else Object.assign(q, book, { bid: book.bids[0][0], ask: book.asks[0][0] });
}

function result(raw: unknown) {
  const response = row(raw);
  requireData(response.jsonrpc === '2.0' && response.testnet !== true && !response.error);
  return row(response.result);
}

export const deribit: PublicAdapter = {
  async spec(info, rule, load) {
    const native = info.base + '_USDC-PERPETUAL';
    const meta = await load(`${DERIBIT}/get_instrument?instrument_name=${native}`, 15_000);
    requireData(meta);
    const d = result(meta.data);
    requireData(d.instrument_name === native && d.base_currency === info.base && info.quote === 'USDC'
      && d.quote_currency === info.quote && d.settlement_currency === info.quote && d.kind === 'future'
      && d.instrument_type === 'linear' && d.settlement_period === 'perpetual' && d.state === 'open'
      && d.is_active === true);
    return specOf(rule, native, meta.at, d.contract_size, d.tick_size, d.min_trade_amount);
  },
  async quote(q, spec, load) {
    const res = await load(`${DERIBIT}/get_order_book?instrument_name=${spec.native}&depth=20`, 1000);
    const d = result(res?.data);
    requireData(d.instrument_name === spec.native);
    if (d.state !== 'open') {
      if (typeof d.state === 'string' && d.state) {
        q.withdrawnAt = timestamp(d.timestamp);
        q.halted = true;
      }
      return;
    }
    setBook(q, snapshot(spec, d.timestamp, d.change_id, d.bids, d.asks));
    q.mark = decimal(expand(d.mark_price));
    q.markAt = timestamp(d.timestamp);
    // 连续结算的当前 8 小时费率。funding_8h 是过去 8 小时的累计费率。
    q.funding = decimal(expand(d.current_funding), 'signed');
  },
  url: () => 'wss://www.deribit.com/ws/api/v2',
  open(ws, native) {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'public/subscribe', params: { channels: [channel(native)] } }));
  },
  stream: spec => raw => {
    const msg = parse(raw);
    requireData(!msg.error && msg.testnet !== true);
    if (msg.jsonrpc !== '2.0' || msg.method !== 'subscription') return null;
    const params = row(msg.params);
    if (params.channel !== channel(spec.native!)) return null;
    const d = row(params.data);
    requireData(d.instrument_name === spec.native);
    return snapshot(spec, d.timestamp, d.change_id, d.bids, d.asks);
  },
};

// 原生目录单独撤销交易授权，不能等 Gate 目录或以另一请求复用的旧缓存覆盖停牌证据。
export function asterInstrument(base: string, data: unknown) {
  const native = base + 'USDT';
  const d = unique(row(data).symbols, s => s.symbol === native);
  requireData(d.status === 'TRADING' && d.contractType === 'PERPETUAL' && d.pair === native
    && d.baseAsset === base && d.marginAsset === 'USDT' && d.quoteAsset === 'USDT');
  const lot = unique(d.filters, f => f.filterType === 'LOT_SIZE');
  const price = unique(d.filters, f => f.filterType === 'PRICE_FILTER');
  return { native, step: lot.stepSize, tick: price.tickSize, min: lot.minQty, limits: asterLimits(d, lot, price) };
}

export const aster: PublicAdapter = {
  async spec(info, rule, load) {
    const meta = await load(ASTER_INFO, 15_000);
    requireData(meta && info.quote === 'USDT');
    const { native, step, tick, min, limits } = asterInstrument(info.base, meta.data);
    return { ...specOf(rule, native, meta.at, step, tick, min), aster: limits };
  },
  async quote(q, spec, load) {
    const query = '?symbol=' + encodeURIComponent(spec.native!);
    const [book, mark] = await Promise.all([
      load(`${ASTER}/depth${query}&limit=20`, 1000), load(`${ASTER}/premiumIndex${query}`, 1000),
    ]);
    try {
      const d = row(book?.data);
      requireData([d.s, d.symbol, d.ps].every(id => id === undefined || id === spec.native));
      setBook(q, snapshot(spec, d.T, d.lastUpdateId, d.bids, d.asks));
    } catch { /* 标记价与深度独立 */ }
    const m = row(mark?.data);
    requireData(m.symbol === spec.native);
    q.mark = decimal(m.markPrice);
    q.markAt = timestamp(m.time);
    const next = timestamp(m.nextFundingTime);
    if (next > Date.now()) {
      q.funding = decimal(m.lastFundingRate, 'signed');
      q.nextFunding = next;
    }
  },
  url: native => 'wss://fstream.asterdex.com/stream?streams=' + encodeURIComponent(native.toLowerCase()) + '@depth20@100ms',
  open() { /* URL 订阅 */ },
  stream: spec => raw => {
    const msg = parse(raw);
    if (msg.stream !== stream(spec.native!)) return null;
    const d = row(msg.data);
    requireData(d.e === 'depthUpdate' && d.s === spec.native && (d.ps === undefined || d.ps === spec.native));
    return snapshot(spec, d.T, d.u, d.b, d.a);
  },
};
