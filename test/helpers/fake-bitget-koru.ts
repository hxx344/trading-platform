// 三所离线模拟 HTTP fetch（Bitget / Binance / OKX），供单元测试与失败路径验收复用。
// 绝不触网、绝不使用真实密钥。
import type { FetchLike } from '../../src/live/http.ts';
import { add, cmp, fromUnits, mul, sub, units } from '../../src/decimal.ts';
import { OKX_INST_ID_BY_SYMBOL, SYMBOL_BY_OKX_INST_ID, type BitgetKoruSymbol, type BitgetKoruVenue } from '../../src/exdiv-arb/bitget-koru/types.ts';

export interface FakeOrderState {
  venue: BitgetKoruVenue;
  symbol: BitgetKoruSymbol;
  ordId: string;
  clOrdId: string;
  side: 'buy' | 'sell';
  orderType: 'post_only' | 'ioc' | 'market';
  reduceOnly: boolean;
  positionSide: 'long' | 'short' | 'net';
  price: string;
  qty: string;
  filledQty: string;
  avgPx: string;
  fee: string;
  status: 'live' | 'partially_filled' | 'filled' | 'canceled';
  lingerInPendingChecks: number;
  createdAt: number;
}

export interface FakeVenueConfig {
  uid: string;
  mainUid?: string | null;
  equityUsd: number;
  availableUsd: number;
  readOnly?: boolean;
  posMode?: 'one-way' | 'hedge';
  marginMode?: 'cross' | 'isolated';
  utaLeverage?: string;
  classicLeverage?: number;
  maxNotionalValue?: number;
  utaTierLeverage?: string;
  utaTierMax?: string;
  utaMarketMaxQty?: string;
  utaNoConfigs?: boolean;
  uta?: boolean;
  ipRestricted?: boolean;
  positions?: { symbol: BitgetKoruSymbol; signedQty: string; markPx?: string; marginMode?: 'cross' | 'isolated' }[];
  pendingOrders?: { symbol: BitgetKoruSymbol; ordId: string; clOrdId: string; side: 'buy' | 'sell'; reduceOnly: boolean; qty: string; price: string; orderType?: string; tif?: string; isAlgo?: boolean }[];
}

export interface FakeBehavior {
  placeMode?: (venue: BitgetKoruVenue, body: Record<string, unknown>, count: number) =>
    | 'fill'
    | 'partial_cancel'
    | 'post_only_reject'
    | 'timeout_5xx'
    | 'linger_l234'
    | 'foreign_l234'
    | 'custom_reject'
    | { fillQty: string; stayLive?: boolean; linger?: number };
  queryMode?: (venue: BitgetKoruVenue, ordIdOrCl: string, count: number) => 'normal' | 'not_found' | 'error_500' | 'mismatch_fills';
  tiersUnavailable?: Partial<Record<BitgetKoruVenue, boolean>>;
  fundingRateOverride?: Partial<Record<string, { rate: number; intervalHours?: number; nextFundingTime?: number }>>;
  bookPrices?: Partial<Record<BitgetKoruSymbol, { bid: string; ask: string; mark?: string; index?: string }>>;
  bookTsOffsetMs?: number;
  legBookTsOffsetMs?: Partial<Record<string, number>>;
  fillsPageBreak?: boolean;
  fillsDuplicateBillId?: boolean;
  okxContractSpec?: Partial<Record<string, { ctVal?: string | null; ctMult?: string | null; lotSz?: string; minSz?: string }>>;
  binanceOpenAlgoError?: boolean;
  binanceAccountConfigError?: boolean;
  binanceCommissionOverride?: string;
  binanceCancelMalformed2011?: boolean;
  bitgetCrossedRiskRateWithMm?: string;
  bitgetBalanceOverride?: Record<string, unknown>;
  bitgetFeeDetailOverride?: unknown[];
  bitgetOrdersPendingFullPage?: boolean;
  bitgetPlanPendingFullPage?: boolean;
  okxOrdersPendingFullPage?: boolean;
  okxAlgoPendingFullPage?: boolean;
  missingBalanceEquity?: Partial<Record<BitgetKoruVenue, boolean>>;
  queryMismatchSymbol?: Partial<Record<BitgetKoruVenue, boolean>>;
  queryMismatchClOrdId?: Partial<Record<BitgetKoruVenue, boolean>>;
  fillsEmptyWhenFilled?: Partial<Record<BitgetKoruVenue, boolean>>;
  fillsRegressQty?: Partial<Record<BitgetKoruVenue, string>>;
  balanceMmOverride?: Partial<Record<BitgetKoruVenue, string>>;
  onPlaceHook?: (venue: BitgetKoruVenue, body: Record<string, unknown>, count: number) => void;
  fundingIntervalMissing?: Partial<Record<string, boolean>>;
}

export interface FakeBitgetKoruHarness {
  fetch: FetchLike;
  now: () => number;
  setNow: (ms: number) => void;
  advance: (ms: number) => void;
  venues: {
    bitget: FakeVenueConfig;
    binance: FakeVenueConfig;
    okxByApiKey: Map<string, FakeVenueConfig>;
  };
  behavior: FakeBehavior;
  orders: FakeOrderState[];
  appendFill: (order: FakeOrderState, qty: string, price: string) => void;
  placedRequests: { venue: BitgetKoruVenue; body: Record<string, unknown> }[];
  clearPending: (venue: BitgetKoruVenue, uid?: string) => void;
}

function jsonResp(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function createFakeBitgetKoruHarness(initialNow = Date.parse('2026-12-24T00:00:00Z')): FakeBitgetKoruHarness {
  let currentNow = initialNow;
  let seq = 1000;
  let placeCount = 0;
  const queryCounts = new Map<string, number>();

  const defaultBookPrices: Record<BitgetKoruSymbol, { bid: string; ask: string; mark: string; index: string }> = {
    KORUUSDT: { bid: '100.00', ask: '100.10', mark: '100.05', index: '100.05' },
    SKHYNIXUSDT: { bid: '150.00', ask: '150.10', mark: '150.05', index: '150.05' },
    SKHYUSDT: { bid: '50.00', ask: '50.05', mark: '50.02', index: '50.02' },
  };

  const venues: FakeBitgetKoruHarness['venues'] = {
    bitget: {
      uid: 'bg-uid-10001',
      equityUsd: 25_000,
      availableUsd: 25_000,
      posMode: 'one-way',
      marginMode: 'cross',
      ipRestricted: true,
      positions: [],
      pendingOrders: [],
    },
    binance: {
      uid: 'bn-uid-20002',
      equityUsd: 35_000,
      availableUsd: 35_000,
      posMode: 'one-way',
      marginMode: 'cross',
      ipRestricted: true,
      positions: [],
      pendingOrders: [],
    },
    okxByApiKey: new Map([
      [
        'okx-key-1',
        {
          uid: '100001',
          mainUid: '900000',
          equityUsd: 20_000,
          availableUsd: 20_000,
          posMode: 'one-way',
          marginMode: 'cross',
          ipRestricted: true,
          positions: [],
          pendingOrders: [],
        },
      ],
    ]),
  };

  const behavior: FakeBehavior = {};
  const orders: FakeOrderState[] = [];
  const placedRequests: { venue: BitgetKoruVenue; body: Record<string, unknown> }[] = [];

  function priceOf(sym: BitgetKoruSymbol): { bid: string; ask: string; mark: string; index: string } {
    const ov = behavior.bookPrices?.[sym];
    const base = defaultBookPrices[sym];
    return {
      bid: ov?.bid ?? base.bid,
      ask: ov?.ask ?? base.ask,
      mark: ov?.mark ?? base.mark,
      index: ov?.index ?? base.index,
    };
  }

  function applyOrderToVenuePosition(cfg: FakeVenueConfig, o: FakeOrderState, qty: string): void {
    const delta = o.side === 'buy' ? qty : sub('0', qty);
    cfg.positions = cfg.positions ?? [];
    const idx = cfg.positions.findIndex(p => p.symbol === o.symbol
      && (o.positionSide === 'net' || (Number(p.signedQty) > 0) === (o.positionSide === 'long')));
    if (idx < 0) {
      cfg.positions.push({ symbol: o.symbol, signedQty: delta, markPx: priceOf(o.symbol).mark });
    } else {
      const next = add(cfg.positions[idx]!.signedQty, delta);
      if (next === '0') cfg.positions.splice(idx, 1);
      else cfg.positions[idx]!.signedQty = next;
    }
  }

  type Trade = { qty: string; price: string; fee: string; ts: number };
  const trades = new WeakMap<FakeOrderState, Trade[]>();
  function appendFill(order: FakeOrderState, qty: string, price: string) {
    const rows = trades.get(order);
    if (!rows || order.venue === 'okx' || (order.status !== 'live' && order.status !== 'partially_filled')) {
      throw new Error('模拟追加成交仅限本次 Bitget 或 Binance 活单');
    }
    const total = add(order.filledQty, qty);
    if (cmp(qty, '0') <= 0 || cmp(price, '0') <= 0 || cmp(total, order.qty) > 0) throw new Error('模拟追加成交数量或价格异常');
    const fee = mul(mul(qty, price), '-0.0002');
    rows.push({ qty, price, fee, ts: currentNow });
    order.filledQty = total;
    order.fee = add(order.fee, fee);
    order.avgPx = fromUnits(rows.reduce((n, t) => n + units(t.qty) * units(t.price), 0n) / units(total));
    order.status = cmp(total, order.qty) === 0 ? 'filled' : 'partially_filled';
    applyOrderToVenuePosition(venues[order.venue], order, qty);
  }

  function resolveOkxConfig(headers: Headers): FakeVenueConfig {
    const apiKey = headers.get('ok-access-key') ?? headers.get('OK-ACCESS-KEY') ?? '';
    return venues.okxByApiKey.get(apiKey) ?? [...venues.okxByApiKey.values()][0]!;
  }

  function fundingFor(venue: BitgetKoruVenue, sym: BitgetKoruSymbol): { rate: number; intervalHours: number | null; nextFundingTime: number | null } {
    if (behavior.fundingIntervalMissing?.[`${venue}:${sym}`] || behavior.fundingIntervalMissing?.[sym]) {
      return { rate: 0.0001, intervalHours: null, nextFundingTime: currentNow + 4 * 3_600_000 };
    }
    const ov = behavior.fundingRateOverride?.[`${venue}:${sym}`] ?? behavior.fundingRateOverride?.[sym];
    return {
      rate: ov?.rate ?? 0.0001,
      intervalHours: ov?.intervalHours ?? 8,
      nextFundingTime: ov?.nextFundingTime ?? (currentNow + 4 * 3_600_000),
    };
  }

  function bookTsFor(venue: BitgetKoruVenue, sym: BitgetKoruSymbol): number {
    return currentNow + (behavior.legBookTsOffsetMs?.[`${venue}:${sym}`] ?? behavior.bookTsOffsetMs ?? 0);
  }

  function bitgetFields(o: FakeOrderState) {
    return {
      orderId: o.ordId, clientOid: o.clOrdId, symbol: o.symbol, side: o.side, posSide: o.positionSide,
      posMode: 'one_way_mode', marginMode: 'crossed', marginCoin: 'USDT', reduceOnly: o.reduceOnly ? 'YES' : 'NO',
      orderType: o.orderType === 'market' ? 'market' : 'limit', force: o.orderType === 'market' ? 'ioc' : o.orderType,
      size: o.qty, baseVolume: o.filledQty, price: o.price, priceAvg: o.avgPx, totalFee: o.fee, uTime: String(currentNow),
    };
  }

  function binanceFields(o: FakeOrderState) {
    return {
      orderId: o.ordId, clientOrderId: o.clOrdId, symbol: o.symbol, side: o.side.toUpperCase(),
      positionSide: o.positionSide === 'net' ? 'BOTH' : o.positionSide.toUpperCase(), reduceOnly: o.reduceOnly,
      type: o.orderType === 'market' ? 'MARKET' : 'LIMIT',
      timeInForce: o.orderType === 'market' ? 'GTC' : o.orderType === 'post_only' ? 'GTX' : 'IOC',
      origQty: o.qty, executedQty: o.filledQty, price: o.price, avgPrice: o.avgPx,
      status: o.status === 'live' ? 'NEW' : o.status.toUpperCase(), updateTime: currentNow,
    };
  }

  function binanceTrades(o: FakeOrderState) {
    return trades.get(o)!.map((t, index) => ({
      id: `900${o.ordId}${String(index).padStart(4, '0')}`, orderId: o.ordId, symbol: o.symbol,
      side: o.side.toUpperCase(), positionSide: binanceFields(o).positionSide, qty: t.qty, price: t.price,
      commission: behavior.binanceCommissionOverride ?? sub('0', t.fee), commissionAsset: 'USDT', time: t.ts,
    }));
  }

  function makeOrder(
    venue: BitgetKoruVenue,
    cfg: FakeVenueConfig,
    symbol: BitgetKoruSymbol,
    clOrdId: string,
    side: 'buy' | 'sell',
    orderType: FakeOrderState['orderType'],
    reduceOnly: boolean,
    price: string,
    qty: string,
    body: Record<string, unknown>,
  ): { resp: Response; error?: boolean } {
    placeCount += 1;
    placedRequests.push({ venue, body });
    behavior.onPlaceHook?.(venue, body, placeCount);
    const mode = behavior.placeMode?.(venue, body, placeCount) ?? 'fill';

    if (mode === 'post_only_reject') {
      if (venue === 'bitget') return { resp: jsonResp(400, { code: '40762', msg: 'post only reject', data: {} }) };
      if (venue === 'binance') return { resp: jsonResp(400, { code: -5022, msg: 'Due to the order could not be executed as maker' }) };
      return { resp: jsonResp(200, { code: '0', msg: '', data: [{ ordId: '', clOrdId, sCode: '51006', sMsg: 'post_only reject' }] }) };
    }
    if (mode === 'custom_reject') {
      if (venue === 'bitget') return { resp: jsonResp(400, { code: '43012', msg: 'rejected', data: {} }) };
      if (venue === 'binance') return { resp: jsonResp(400, { code: -2019, msg: 'Margin is insufficient.' }) };
      return { resp: jsonResp(200, { code: '0', msg: '', data: [{ ordId: '', clOrdId, sCode: '51008', sMsg: 'insufficient balance' }] }) };
    }
    if (mode === 'timeout_5xx') {
      return { resp: jsonResp(503, { code: venue === 'binance' ? -1001 : '50001', msg: 'service unavailable' }) };
    }

    const ordId = String(++seq);
    let filledQty = qty;
    let status: FakeOrderState['status'] = 'filled';
    let linger = 0;

    if (mode === 'partial_cancel') {
      filledQty = String(Math.floor(Number(qty) * 50) / 100);
      status = 'partially_filled';
    } else if (mode === 'linger_l234') {
      linger = 6; // exceeds 5 L234 checks!
    } else if (mode === 'foreign_l234') {
      cfg.pendingOrders = cfg.pendingOrders ?? [];
      cfg.pendingOrders.push({
        symbol,
        ordId: `foreign-${++seq}`,
        clOrdId: 'foreign-manual-order',
        side: 'buy',
        reduceOnly: false,
        qty: '1',
        price: '99',
        orderType: 'limit',
        tif: 'gtc',
      });
    } else if (typeof mode === 'object') {
      filledQty = mode.fillQty;
      status = mode.stayLive ? (Number(filledQty) > 0 ? 'partially_filled' : 'live') : (Number(filledQty) >= Number(qty) ? 'filled' : 'canceled');
      linger = mode.linger ?? 0;
    }

    const avgPx = orderType === 'market' ? priceOf(symbol)[side === 'buy' ? 'ask' : 'bid'] : price;
    const fee = mul(mul(filledQty, avgPx), '-0.0002');
    const state: FakeOrderState = {
      venue,
      symbol,
      positionSide: body.posSide === 'long' || body.positionSide === 'LONG' ? 'long'
        : body.posSide === 'short' || body.positionSide === 'SHORT' ? 'short' : 'net',
      ordId,
      clOrdId,
      side,
      orderType,
      reduceOnly,
      price,
      qty,
      filledQty,
      avgPx,
      fee,
      status,
      lingerInPendingChecks: linger,
      createdAt: currentNow,
    };
    orders.push(state);
    trades.set(state, Number(filledQty) > 0 ? [{ qty: filledQty, price: avgPx, fee, ts: currentNow }] : []);
    if (Number(filledQty) > 0) applyOrderToVenuePosition(cfg, state, filledQty);

    if (venue === 'bitget') return { resp: jsonResp(200, { code: '00000', msg: 'success', data: { orderId: ordId, clientOid: clOrdId } }) };
    if (venue === 'binance') return { resp: jsonResp(200, { ...binanceFields(state), orderId: Number(ordId) }) };
    return { resp: jsonResp(200, { code: '0', msg: '', data: [{ ordId, clOrdId, sCode: '0', sMsg: '', ts: String(currentNow) }] }) };
  }

  const fakeFetch: FetchLike = async (urlStr, init) => {
    const url = new URL(urlStr);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? {});
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    const ts = currentNow + (behavior.bookTsOffsetMs ?? 0);

    // ─── Bitget ───
    if (url.hostname === 'api.bitget.com') {
      const p = url.pathname;
      if (p === '/api/v2/public/time') return jsonResp(200, { code: '00000', data: { serverTime: String(currentNow) } });
      if (p === '/api/v3/market/instruments') {
        const category = url.searchParams.get('category');
        if (category !== 'USDT-FUTURES') return jsonResp(400, { code: '25200' });
        const selected = url.searchParams.get('symbol');
        const data = ['KORUUSDT', 'SKHYNIXUSDT', 'SKHYUSDT'].filter(s => !selected || selected === s).map(symbol => ({
          symbol, category, quoteCoin: 'USDT', baseCoin: symbol.slice(0, -4), type: 'perpetual', status: 'online',
          pricePrecision: '2', priceMultiplier: '0.01', quantityPrecision: '2', quantityMultiplier: '0.01',
          minOrderQty: '0.01', maxOrderQty: '100000', maxMarketOrderQty: venues.bitget.utaMarketMaxQty ?? '50000', minOrderAmount: '5',
        }));
        return jsonResp(200, { code: '00000', data });
      }
      if (p === '/api/v2/mix/market/contracts') {
        const list = (['KORUUSDT', 'SKHYNIXUSDT', 'SKHYUSDT'] as const).map(symbol => ({
          symbol,
          symbolType: 'perpetual',
          symbolStatus: 'normal',
          quoteCoin: 'USDT',
          pricePlace: '2',
          priceEndStep: '1',
          sizeMultiplier: '0.01',
          minTradeNum: '0.01',
          maxOrderQty: '100000',
          maxMarketOrderQty: '50000',
          minTradeUSDT: '5',
        }));
        return jsonResp(200, { code: '00000', msg: 'success', data: list });
      }
      if (p === '/api/v2/mix/market/merge-depth') {
        const sym = (url.searchParams.get('symbol') ?? 'KORUUSDT') as BitgetKoruSymbol;
        const px = priceOf(sym);
        return jsonResp(200, { code: '00000', data: { bids: [[px.bid, '500']], asks: [[px.ask, '500']], ts: String(bookTsFor('bitget', sym)) } });
      }
      if (p === '/api/v2/mix/market/ticker') {
        const sym = (url.searchParams.get('symbol') ?? 'KORUUSDT') as BitgetKoruSymbol;
        const px = priceOf(sym);
        const f = fundingFor('bitget', sym);
        return jsonResp(200, { code: '00000', data: [{ symbol: sym, markPrice: px.mark, indexPrice: px.index, lastPr: px.mark, fundingRate: String(f.rate), ts: String(ts) }] });
      }
      if (p === '/api/v2/mix/market/current-fund-rate') {
        const sym = (url.searchParams.get('symbol') ?? 'KORUUSDT') as BitgetKoruSymbol;
        const f = fundingFor('bitget', sym);
        return jsonResp(200, { code: '00000', data: [{ symbol: sym, fundingRate: String(f.rate), ...(f.intervalHours !== null ? { fundingRateInterval: String(f.intervalHours) } : {}), nextUpdate: String(f.nextFundingTime) }] });
      }
      if (p === '/api/v2/mix/market/query-position-lever') {
        if (behavior.tiersUnavailable?.bitget) return jsonResp(500, { code: '50001', msg: 'unavailable' });
        return jsonResp(200, { code: '00000', data: [
          { endUnit: '200000', leverage: '75', keepMarginRate: '0.00667' },
          { endUnit: '1000000', leverage: '50', keepMarginRate: '0.01' },
        ] });
      }
      if (venues.bitget.uta && p.startsWith('/api/v3/')) {
        const cfg = venues.bitget;
        const ok = (data: unknown) => jsonResp(200, { code: '00000', data, requestTime: currentNow });
        const category = 'USDT-FUTURES';
        if (p === '/api/v3/account/info') return ok({ userId: cfg.uid, ips: '1.2.3.4', permissions: ['uta_mgt', 'uta_trade'],
          permType: cfg.readOnly ? 'readonly' : 'read-and-write' });
        if (p === '/api/v3/account/settings') return ok({ uid: cfg.uid, holdMode: cfg.posMode === 'hedge' ? 'hedge_mode' : 'one_way_mode', accountMode: 'unified',
          symbolConfigList: cfg.utaNoConfigs ? [] : ['KORUUSDT', 'SKHYNIXUSDT', 'SKHYUSDT'].map(symbol => ({ category, symbol,
            marginMode: cfg.marginMode === 'isolated' ? 'isolated' : 'crossed', leverage: cfg.utaLeverage ?? '50' })) });
        if (p === '/api/v3/account/assets') return ok({ effEquity: String(cfg.equityUsd), imr: '1', mmr: '0', ...behavior.bitgetBalanceOverride });
        if (p === '/api/v3/position/current-position') return ok({ list: (cfg.positions ?? []).map(pos => ({
          category, symbol: pos.symbol, total: String(Math.abs(Number(pos.signedQty))), holdMode: 'one_way_mode', marginCoin: 'USDT',
          posSide: Number(pos.signedQty) >= 0 ? 'long' : 'short', marginMode: pos.marginMode === 'isolated' ? 'isolated' : 'crossed', avgPrice: priceOf(pos.symbol).mark,
          markPrice: priceOf(pos.symbol).mark, unrealisedPnl: '0',
        })) });
        if (p === '/api/v3/market/position-tier') return ok(behavior.tiersUnavailable?.bitget ? [] :
          [{ tier: '1', maxTierValue: cfg.utaTierMax ?? '200000', leverage: cfg.utaTierLeverage ?? '75', mmr: '0.005' }]);
        const utaFields = (o: FakeOrderState) => ({
          category, orderId: o.ordId, clientOid: o.clOrdId, symbol: o.symbol, side: o.side, qty: o.qty,
          orderType: o.orderType === 'market' ? 'market' : 'limit', timeInForce: o.orderType === 'market' ? 'gtc' : o.orderType,
          price: o.orderType === 'market' ? '0' : o.price, avgPrice: o.avgPx, cumExecQty: o.filledQty,
          holdMode: 'one_way_mode', posSide: 'net', marginMode: 'crossed', reduceOnly: o.reduceOnly ? 'yes' : 'no',
          orderStatus: o.status === 'canceled' ? 'cancelled' : o.status, createdTime: String(o.createdAt), updatedTime: String(currentNow),
          feeDetail: [{ fee: sub('0', o.fee), feeCoin: 'USDT' }],
        });
        if (p === '/api/v3/trade/unfilled-orders') {
          const foreign = (cfg.pendingOrders ?? []).filter(x => !x.isAlgo).map(x => ({
            category, orderId: x.ordId, clientOid: x.clOrdId, symbol: x.symbol, side: x.side, qty: x.qty, price: x.price,
            orderType: x.orderType ?? 'limit', timeInForce: x.tif ?? 'gtc', holdMode: 'one_way_mode', marginMode: 'crossed',
            reduceOnly: x.reduceOnly ? 'yes' : 'no', orderStatus: 'live', cumExecQty: '0',
          }));
          const active = orders.filter(x => x.venue === 'bitget' && (x.status === 'live' || x.status === 'partially_filled'));
          return ok({ list: [...foreign, ...active.map(utaFields)] });
        }
        if (p === '/api/v3/trade/unfilled-strategy-orders') {
          return ok((cfg.pendingOrders ?? []).filter(x => x.isAlgo).map(x => ({ ...x, category, orderId: x.ordId })));
        }
        if (p === '/api/v3/trade/place-order' && method === 'POST') {
          const body = JSON.parse(bodyText);
          const market = body.orderType === 'market';
          const validTerms = market ? !('price' in body) && !('timeInForce' in body)
            : body.orderType === 'limit' && Number(body.price) > 0 && ['post_only', 'ioc'].includes(body.timeInForce);
          if (body.category !== category || body.marginMode !== 'crossed' || !['yes', 'no'].includes(body.reduceOnly)
            || !validTerms || !['buy', 'sell'].includes(body.side) || !body.clientOid || !(Number(body.qty) > 0)
            || ['productType', 'size', 'force', 'marginCoin'].some(k => k in body)) return jsonResp(400, { code: '25200' });
          return makeOrder('bitget', cfg, body.symbol, body.clientOid, body.side, market ? 'market' : body.timeInForce,
            body.reduceOnly === 'yes', body.price ?? '0', body.qty, body).resp;
        }
        if ([ '/api/v3/trade/order-info', '/api/v3/trade/fills', '/api/v3/trade/cancel-order' ].includes(p)) {
          const params = bodyText ? JSON.parse(bodyText) : Object.fromEntries(url.searchParams);
          const o = orders.find(x => x.venue === 'bitget' && (x.ordId === params.orderId || x.clOrdId === params.clientOid));
          if (!o) return jsonResp(400, { code: '25204', msg: 'no order' });
          const ref = { orderId: o.ordId, clientOid: o.clOrdId };
          if (p.endsWith('/cancel-order')) {
            if (method !== 'POST' || params.category !== category) return jsonResp(400, { code: '25200' });
            if (o.status !== 'filled') o.status = 'canceled';
            return ok(ref);
          }
          if (p.endsWith('/fills')) return ok({ list: behavior.fillsEmptyWhenFilled?.bitget ? [] : trades.get(o)!.map((t, i) => ({
            ...ref, side: o.side, category, symbol: o.symbol, orderType: o.orderType === 'market' ? 'market' : 'limit',
            tradeSide: o.reduceOnly ? 'close' : 'open', execId: `t-${o.ordId}-${i}`, execQty: t.qty,
            execPrice: t.price, createdTime: String(t.ts), feeDetail: [{ fee: sub('0', t.fee), feeCoin: 'USDT' }],
          })) });
          const id = params.orderId ?? params.clientOid;
          const count = (queryCounts.get(id) ?? 0) + 1;
          queryCounts.set(id, count);
          const mode = behavior.queryMode?.('bitget', id, count);
          if (mode === 'error_500') return jsonResp(500, { code: '50000' });
          if (mode === 'not_found') return jsonResp(400, { code: '25204' });
          return ok({ ...utaFields(o), clientOid: behavior.queryMismatchClOrdId?.bitget ? 'manual-1' : o.clOrdId,
            symbol: behavior.queryMismatchSymbol?.bitget ? 'BTCUSDT' : o.symbol,
            cumExecQty: behavior.fillsRegressQty?.bitget ?? o.filledQty });
        }
      }
      if (venues.bitget.uta && p.startsWith('/api/v2/mix/') && !p.includes('/market/')) return jsonResp(400, { code: '40085' });
      if (p === '/api/v2/spot/account/info') {
        const cfg = venues.bitget;
        if (cfg.uta) return jsonResp(400, { code: '40085', msg: 'UTA account' });
        return jsonResp(200, { code: '00000', data: {
          userId: cfg.uid,
          authorities: cfg.readOnly ? ['cpor'] : ['coow', 'cpow'],
          ips: cfg.ipRestricted === false ? '' : '1.2.3.4',
        } });
      }
      if (p === '/api/v2/mix/account/account') {
        const cfg = venues.bitget;
        if (cfg.uta) return jsonResp(400, { code: '40085', msg: 'UTA account' });
        return jsonResp(200, { code: '00000', data: { marginCoin: 'USDT', crossedMarginLeverage: cfg.classicLeverage ?? 50,
          posMode: cfg.posMode === 'hedge' ? 'hedge_mode' : 'one_way_mode', marginMode: cfg.marginMode === 'isolated' ? 'isolated' : 'crossed' } });
      }
      if (p === '/api/v2/mix/account/accounts') {
        const cfg = venues.bitget;
        if (behavior.missingBalanceEquity?.bitget) {
          return jsonResp(200, { code: '00000', data: [{ marginCoin: 'USDT', crossedMaxAvailable: String(cfg.availableUsd) }] });
        }
        const mmVal = behavior.bitgetCrossedRiskRateWithMm ?? behavior.balanceMmOverride?.bitget;
        return jsonResp(200, { code: '00000', data: [{
          marginCoin: 'USDT',
          assetMode: 'single', isolatedMargin: '0', isolatedUnrealizedPL: '0',
          crossedRiskRate: behavior.bitgetCrossedRiskRateWithMm !== undefined ? '0.15' : '0',
          accountEquity: String(cfg.equityUsd),
          crossedMaxAvailable: String(cfg.availableUsd),
          ...(mmVal !== undefined ? { maintenanceMargin: mmVal } : {}),
          ...behavior.bitgetBalanceOverride,
        }] });
      }
      if (p === '/api/v2/mix/position/all-position') {
        const list = (venues.bitget.positions ?? []).map(pos => ({
          symbol: pos.symbol,
          total: String(Math.abs(Number(pos.signedQty))),
          holdSide: Number(pos.signedQty) >= 0 ? 'long' : 'short',
          marginMode: pos.marginMode === 'isolated' ? 'isolated' : 'crossed',
          markPrice: pos.markPx ?? priceOf(pos.symbol).mark,
          openPriceAvg: pos.markPx ?? priceOf(pos.symbol).mark,
          unrealizedPL: '0',
        }));
        return jsonResp(200, { code: '00000', data: list });
      }
      if (p === '/api/v2/mix/order/orders-pending') {
        const wanted = url.searchParams.get('status') ?? 'live';
        if (behavior.bitgetOrdersPendingFullPage) {
          const fake = Array.from({ length: 100 }, (_, i) => ({ orderId: `bg-${1000 - i}`, clientOid: '', symbol: 'KORUUSDT', side: 'buy', posSide: 'net', reduceOnly: 'NO', orderType: 'limit', force: 'gtc', size: '1', baseVolume: '0', price: '100' }));
          return jsonResp(200, { code: '00000', data: { entrustedList: fake, endId: 'bg-901' } });
        }
        const list: unknown[] = [];
        for (const ext of venues.bitget.pendingOrders ?? []) {
          if (ext.isAlgo || wanted !== 'live') continue;
          list.push({ orderId: ext.ordId, clientOid: ext.clOrdId, symbol: ext.symbol, side: ext.side, posSide: 'net', reduceOnly: ext.reduceOnly ? 'YES' : 'NO', orderType: ext.orderType ?? 'limit', force: ext.tif ?? 'gtc', size: ext.qty, baseVolume: '0', price: ext.price });
        }
        for (const o of orders.filter(x => x.venue === 'bitget')) {
          if (o.status === 'live' || o.status === 'partially_filled') {
            if (o.status !== wanted) continue;
          } else {
            if (o.lingerInPendingChecks <= 0 || wanted !== 'live') continue;
            o.lingerInPendingChecks -= 1;
          }
          list.push({ ...bitgetFields(o), status: o.status });
        }
        return jsonResp(200, { code: '00000', data: { entrustedList: list, endId: '' } });
      }
      if (p === '/api/v2/mix/order/orders-plan-pending') {
        if (behavior.bitgetPlanPendingFullPage) {
          const fake = Array.from({ length: 100 }, (_, i) => ({ orderId: `bgp-${1000 - i}`, clientOid: '', symbol: 'KORUUSDT', side: 'buy', size: '1', triggerPrice: '100' }));
          return jsonResp(200, { code: '00000', data: { entrustedList: fake, endId: 'bgp-901' } });
        }
        const list = (venues.bitget.pendingOrders ?? []).filter(e => e.isAlgo).map(e => ({ orderId: e.ordId, clientOid: e.clOrdId, symbol: e.symbol, side: e.side, size: e.qty, triggerPrice: e.price }));
        return jsonResp(200, { code: '00000', data: { entrustedList: list, endId: '' } });
      }
      if (p === '/api/v2/mix/order/place-order' && method === 'POST') {
        const body = JSON.parse(bodyText) as Record<string, unknown>;
        const orderType = body.orderType === 'market' ? 'market' : body.force === 'ioc' ? 'ioc' : 'post_only';
        return makeOrder('bitget', venues.bitget, body.symbol as BitgetKoruSymbol, String(body.clientOid), body.side as 'buy' | 'sell', orderType, body.reduceOnly === 'YES', String(body.price ?? '0'), String(body.size), body).resp;
      }
      if (p === '/api/v2/mix/order/cancel-order' && method === 'POST') {
        const body = JSON.parse(bodyText) as Record<string, unknown>;
        const found = orders.find(o => o.venue === 'bitget' && (o.ordId === String(body.orderId ?? '') || o.clOrdId === String(body.clientOid ?? '')));
        if (!found) return jsonResp(400, { code: '43004', msg: 'Order not found', data: null });
        if (found.status !== 'filled') found.status = 'canceled';
        return jsonResp(200, { code: '00000', data: { orderId: found.ordId, clientOid: found.clOrdId } });
      }
      if (p === '/api/v2/mix/order/detail') {
        const id = url.searchParams.get('orderId') ?? url.searchParams.get('clientOid') ?? '';
        const qCount = (queryCounts.get(id) ?? 0) + 1;
        queryCounts.set(id, qCount);
        const qm = behavior.queryMode?.('bitget', id, qCount) ?? 'normal';
        if (qm === 'error_500') return jsonResp(500, { code: '50001', msg: 'internal error' });
        if (qm === 'not_found') return jsonResp(400, { code: '40109', msg: 'not found', data: {} });
        const o = orders.find(x => x.venue === 'bitget' && (x.ordId === id || x.clOrdId === id));
        if (!o) return jsonResp(400, { code: '40109', msg: 'not found', data: {} });
        const retSym = behavior.queryMismatchSymbol?.bitget ? 'BTCUSDT' : o.symbol;
        const retCl = behavior.queryMismatchClOrdId?.bitget ? 'wrong-cl' : o.clOrdId;
        const retFill = behavior.fillsRegressQty?.bitget ?? o.filledQty;
        return jsonResp(200, { code: '00000', data: { ...bitgetFields(o), clientOid: retCl, symbol: retSym, baseVolume: retFill, state: o.status } });
      }
      if (p === '/api/v2/mix/order/fills') {
        const ordId = url.searchParams.get('orderId') ?? '';
        const o = orders.find(x => x.venue === 'bitget' && x.ordId === ordId);
        if (!o || Number(o.filledQty) <= 0 || behavior.fillsEmptyWhenFilled?.bitget) return jsonResp(200, { code: '00000', data: { fillList: [], endId: '' } });
        const qm = behavior.queryMode?.('bitget', ordId, 1);
        const fillList = trades.get(o)!.map((t, index) => ({
          orderId: o.ordId, tradeId: `t-${o.ordId}-${index}`, symbol: o.symbol, side: o.side,
          baseVolume: qm === 'mismatch_fills' ? '0.01' : t.qty, price: t.price,
          feeDetail: behavior.bitgetFeeDetailOverride ?? [{ feeCoin: 'USDT', totalFee: t.fee }], cTime: String(t.ts),
        }));
        return jsonResp(200, { code: '00000', data: { fillList, endId: '' } });
      }
    }

    // ─── Binance ───
    if (url.hostname === 'fapi.binance.com' || url.hostname === 'papi.binance.com' || url.hostname === 'api.binance.com') {
      const p = url.pathname;
      if (p === '/fapi/v1/exchangeInfo') {
        const symbols = (['KORUUSDT', 'SKHYNIXUSDT', 'SKHYUSDT'] as const).map(symbol => ({
          symbol,
          status: 'TRADING',
          filters: [
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '100000' },
            { filterType: 'MARKET_LOT_SIZE', stepSize: '0.01', minQty: '0.01', maxQty: '25000' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        }));
        return jsonResp(200, { symbols });
      }
      if (p === '/fapi/v1/depth') {
        const sym = (url.searchParams.get('symbol') ?? 'KORUUSDT') as BitgetKoruSymbol;
        const px = priceOf(sym);
        return jsonResp(200, { E: bookTsFor('binance', sym), bids: [[px.bid, '500']], asks: [[px.ask, '500']] });
      }
      if (p === '/fapi/v1/premiumIndex') {
        const sym = (url.searchParams.get('symbol') ?? 'KORUUSDT') as BitgetKoruSymbol;
        const px = priceOf(sym);
        const f = fundingFor('binance', sym);
        return jsonResp(200, { symbol: sym, markPrice: px.mark, indexPrice: px.index, lastFundingRate: String(f.rate), nextFundingTime: f.nextFundingTime });
      }
      if (p === '/fapi/v1/fundingInfo') {
        return jsonResp(200, (['KORUUSDT', 'SKHYNIXUSDT', 'SKHYUSDT'] as const).map(symbol => ({ symbol, fundingIntervalHours: fundingFor('binance', symbol).intervalHours })));
      }
      if (p === '/fapi/v1/symbolConfig') {
        const cfg = venues.binance;
        return jsonResp(200, ['KORUUSDT', 'SKHYNIXUSDT', 'SKHYUSDT'].map(symbol => ({
          symbol, leverage: cfg.classicLeverage ?? 20, marginType: cfg.marginMode === 'isolated' ? 'ISOLATED' : 'CROSSED',
          maxNotionalValue: String(cfg.maxNotionalValue ?? 250000),
        })));
      }
      if (p === '/fapi/v1/leverageBracket' || p === '/papi/v1/um/leverageBracket') {
        if (behavior.tiersUnavailable?.binance) return jsonResp(500, { code: -1001, msg: 'unavailable' });
        const sym = url.searchParams.get('symbol') ?? 'KORUUSDT';
        const cap = sym === 'KORUUSDT' ? 250000 : 200000;
        const lev = sym === 'KORUUSDT' ? 25 : 40;
        return jsonResp(200, [{ symbol: sym, brackets: [{ notionalCap: cap, initialLeverage: lev, maintMarginRatio: 1 / (lev * 2) }] }]);
      }
      if (p === '/api/v3/account') return jsonResp(200, { uid: venues.binance.uid });
      if (p === '/sapi/v1/account/apiRestrictions') {
        const cfg = venues.binance;
        return jsonResp(200, {
          ipRestrict: cfg.ipRestricted !== false,
          enableReading: true,
          enableFutures: !cfg.readOnly && !cfg.uta,
          enablePortfolioMarginTrading: !cfg.readOnly && !!cfg.uta,
          enableWithdrawals: false,
          enableInternalTransfer: false,
          permitsUniversalTransfer: false,
          enableMargin: false,
          enableVanillaOptions: false,
          enableSpotAndMarginTrading: false,
        });
      }
      if (p.endsWith('/accountConfig')) {
        if (behavior.binanceAccountConfigError) return jsonResp(500, { code: -1001, msg: 'config down' });
        return jsonResp(200, { dualSidePosition: venues.binance.posMode === 'hedge' });
      }
      if (p === '/fapi/v3/account' || p === '/papi/v1/account') {
        if (behavior.missingBalanceEquity?.binance) {
          return jsonResp(200, { totalCrossUnPnl: '123' });
        }
        const mmVal = behavior.balanceMmOverride?.binance;
        return jsonResp(200, {
          totalMarginBalance: String(venues.binance.equityUsd),
          availableBalance: String(venues.binance.availableUsd),
          actualEquity: String(venues.binance.equityUsd),
          accountEquity: String(venues.binance.equityUsd),
          totalAvailableBalance: String(venues.binance.availableUsd),
          ...(mmVal !== undefined ? { totalMaintMargin: mmVal, accountMaintMargin: mmVal } : {}),
        });
      }
      if (p === '/fapi/v3/positionRisk' || p === '/papi/v1/um/positionRisk') {
        const list = (venues.binance.positions ?? []).map(pos => ({
          symbol: pos.symbol,
          positionAmt: pos.signedQty,
          positionSide: venues.binance.posMode === 'hedge' ? (Number(pos.signedQty) < 0 ? 'SHORT' : 'LONG') : 'BOTH',
          marginType: pos.marginMode ?? 'cross',
          entryPrice: pos.markPx ?? priceOf(pos.symbol).mark,
          markPrice: pos.markPx ?? priceOf(pos.symbol).mark,
          unRealizedProfit: '0',
        }));
        return jsonResp(200, list);
      }
      if (p.endsWith('/openOrders')) {
        const list: unknown[] = [];
        for (const ext of venues.binance.pendingOrders ?? []) {
          if (ext.isAlgo) continue;
          list.push({ orderId: ext.ordId, clientOrderId: ext.clOrdId, symbol: ext.symbol, side: ext.side.toUpperCase(), positionSide: 'BOTH', reduceOnly: ext.reduceOnly, type: ext.orderType ?? 'LIMIT', timeInForce: ext.tif ?? 'GTC', origQty: ext.qty, executedQty: '0', price: ext.price });
        }
        for (const o of orders.filter(x => x.venue === 'binance')) {
          if (o.status !== 'live' && o.status !== 'partially_filled') {
            if (o.lingerInPendingChecks <= 0) continue;
            o.lingerInPendingChecks -= 1;
          }
          list.push(binanceFields(o));
        }
        return jsonResp(200, list);
      }
      if (p.endsWith('/openAlgoOrders')) {
        if (behavior.binanceOpenAlgoError) return jsonResp(500, { code: -1001, msg: 'algo down' });
        return jsonResp(200, (venues.binance.pendingOrders ?? []).filter(e => e.isAlgo).map(e => ({ algoId: e.ordId, clientAlgoId: e.clOrdId, symbol: e.symbol, side: e.side.toUpperCase(), quantity: e.qty, price: e.price })));
      }
      if (p.endsWith('/order') && method === 'POST') {
        const params = new URLSearchParams(bodyText);
        const body = Object.fromEntries(params.entries());
        const orderType = body.type === 'MARKET' ? 'market' : body.timeInForce === 'GTX' ? 'post_only' : 'ioc';
        return makeOrder('binance', venues.binance, body.symbol as BitgetKoruSymbol, body.newClientOrderId ?? '', body.side === 'SELL' ? 'sell' : 'buy', orderType, body.reduceOnly === 'true', body.price ?? '0', body.quantity ?? '0', body).resp;
      }
      if (p.endsWith('/order') && method === 'DELETE') {
        if (behavior.binanceCancelMalformed2011) {
          return jsonResp(400, { code: -2011, msg: 'Unknown order sent', executedQty: '5' });
        }
        const id = url.searchParams.get('orderId') ?? url.searchParams.get('origClientOrderId') ?? '';
        const found = orders.find(o => o.venue === 'binance' && (o.ordId === id || o.clOrdId === id));
        if (found && found.status !== 'filled') found.status = 'canceled';
        return jsonResp(200, { orderId: found?.ordId ?? id, clientOrderId: found?.clOrdId ?? '', symbol: found?.symbol, executedQty: found?.filledQty });
      }
      if (p.endsWith('/order') && method === 'GET') {
        const id = url.searchParams.get('orderId') ?? url.searchParams.get('origClientOrderId') ?? '';
        const qCount = (queryCounts.get(id) ?? 0) + 1;
        queryCounts.set(id, qCount);
        const qm = behavior.queryMode?.('binance', id, qCount) ?? 'normal';
        if (qm === 'error_500') return jsonResp(500, { code: -1001, msg: 'internal error' });
        if (qm === 'not_found') return jsonResp(400, { code: -2013, msg: 'Order does not exist.' });
        const o = orders.find(x => x.venue === 'binance' && (x.ordId === id || x.clOrdId === id));
        if (!o) return jsonResp(400, { code: -2013, msg: 'Order does not exist.' });
        const retSym = behavior.queryMismatchSymbol?.binance ? 'BTCUSDT' : o.symbol;
        const retCl = behavior.queryMismatchClOrdId?.binance ? 'wrong-cl' : o.clOrdId;
        const retFill = behavior.fillsRegressQty?.binance ?? o.filledQty;
        return jsonResp(200, { ...binanceFields(o), clientOrderId: retCl, symbol: retSym, executedQty: retFill });
      }
      if (p.endsWith('/userTrades')) {
        if (behavior.fillsEmptyWhenFilled?.binance) return jsonResp(200, []);
        if (p === '/papi/v1/um/userTrades') {
          if (url.searchParams.has('orderId')) return jsonResp(400, { code: -1104, msg: 'Not all sent parameters were read' });
          const rows = orders.filter(o => o.venue === 'binance' && o.symbol === url.searchParams.get('symbol') && Number(o.filledQty) > 0);
          return jsonResp(200, rows.flatMap(binanceTrades));
        }
        const ordId = url.searchParams.get('orderId') ?? '';
        const o = orders.find(x => x.venue === 'binance' && x.ordId === ordId);
        if (!o || Number(o.filledQty) <= 0) return jsonResp(200, []);
        if (behavior.fillsPageBreak) {
          // 返回满页 100 条且无前进游标测试 L093
          const fakeRows = Array.from({ length: 100 }, (_, i) => ({ id: '100', orderId: o.ordId, symbol: o.symbol, side: o.side.toUpperCase(), qty: '0.01', price: o.avgPx, commission: '0.001', commissionAsset: 'USDT', time: currentNow + i }));
          return jsonResp(200, fakeRows);
        }
        return jsonResp(200, binanceTrades(o));
      }
    }

    // ─── OKX ───
    if (url.hostname === 'www.okx.com') {
      const p = url.pathname;
      if (p === '/api/v5/public/instruments') {
        const instId = url.searchParams.get('instId') ?? 'KORU-USDT-SWAP';
        const ov = behavior.okxContractSpec?.[instId];
        const row: Record<string, unknown> = {
          instId,
          state: 'live',
          lotSz: ov?.lotSz ?? '0.01',
          minSz: ov?.minSz ?? '0.01',
          tickSz: '0.01',
          maxLmtSz: '100000',
        };
        if (ov?.ctVal !== null) row.ctVal = ov?.ctVal ?? '1';
        if (ov?.ctMult !== null) row.ctMult = ov?.ctMult ?? '1';
        return jsonResp(200, { code: '0', data: [row] });
      }
      if (p === '/api/v5/market/books') {
        const instId = url.searchParams.get('instId') ?? 'KORU-USDT-SWAP';
        const sym = SYMBOL_BY_OKX_INST_ID[instId] ?? 'KORUUSDT';
        const px = priceOf(sym);
        return jsonResp(200, { code: '0', data: [{ bids: [[px.bid, '500']], asks: [[px.ask, '500']], ts: String(bookTsFor('okx', sym)) }] });
      }
      if (p === '/api/v5/market/index-tickers') {
        const instId = url.searchParams.get('instId') ?? 'KORU-USDT';
        const sym = SYMBOL_BY_OKX_INST_ID[`${instId}-SWAP`] ?? 'KORUUSDT';
        return jsonResp(200, { code: '0', data: [{ idxPx: priceOf(sym).index }] });
      }
      if (p === '/api/v5/public/funding-rate') {
        const instId = url.searchParams.get('instId') ?? 'KORU-USDT-SWAP';
        const sym = SYMBOL_BY_OKX_INST_ID[instId] ?? 'KORUUSDT';
        const f = fundingFor('okx', sym);
        return jsonResp(200, { code: '0', data: [{ instId, fundingRate: String(f.rate), ...(f.intervalHours !== null && f.nextFundingTime !== null ? { fundingTime: String(f.nextFundingTime), nextFundingTime: String(f.nextFundingTime + f.intervalHours * 3_600_000) } : {}) }] });
      }
      if (p === '/api/v5/public/position-tiers') {
        if (behavior.tiersUnavailable?.okx) return jsonResp(500, { code: '50001', msg: 'unavailable', data: [] });
        const instFamily = url.searchParams.get('instFamily');
        if (!instFamily || !SYMBOL_BY_OKX_INST_ID[`${instFamily}-SWAP`]) return jsonResp(400, { code: '51000', msg: 'instFamily', data: [] });
        const data = instFamily === 'KORU-USDT'
          ? [{ maxSz: '50000', maxLever: '20', imr: '0.05', mmr: '0.025' }]
          : [{ maxSz: '2000', maxLever: '40', imr: '0.025', mmr: '0.0125' }];
        return jsonResp(200, { code: '0', data: data.map(row => ({ ...row, instFamily })) });
      }
      if (p === '/api/v5/account/config') {
        const cfg = resolveOkxConfig(headers);
        return jsonResp(200, { code: '0', data: [{
          uid: cfg.uid,
          mainUid: cfg.mainUid ?? cfg.uid,
          perm: cfg.readOnly ? 'read_only' : 'read_only,trade',
          ip: cfg.ipRestricted === false ? '' : '1.2.3.4',
          acctLv: '2',
          posMode: cfg.posMode === 'hedge' ? 'long_short_mode' : 'net_mode',
        }] });
      }
      if (p === '/api/v5/account/balance') {
        const cfg = resolveOkxConfig(headers);
        if (behavior.missingBalanceEquity?.okx) {
          return jsonResp(200, { code: '0', data: [{ details: [] }] });
        }
        const mmVal = behavior.balanceMmOverride?.okx;
        return jsonResp(200, { code: '0', data: [{ totalEq: String(cfg.equityUsd), ...(mmVal !== undefined ? { mmr: mmVal } : {}), details: [{ ccy: 'USDT', availEq: String(cfg.availableUsd), eq: String(cfg.equityUsd) }] }] });
      }
      if (p === '/api/v5/account/positions') {
        const cfg = resolveOkxConfig(headers);
        const data = (cfg.positions ?? []).map(pos => ({
          instId: OKX_INST_ID_BY_SYMBOL[pos.symbol],
          mgnMode: pos.marginMode ?? 'cross',
          posSide: cfg.posMode === 'hedge' ? (Number(pos.signedQty) >= 0 ? 'long' : 'short') : 'net',
          pos: cfg.posMode === 'hedge' ? String(Math.abs(Number(pos.signedQty))) : pos.signedQty,
          avgPx: pos.markPx ?? priceOf(pos.symbol).mark,
          markPx: pos.markPx ?? priceOf(pos.symbol).mark,
          upl: '0',
        }));
        return jsonResp(200, { code: '0', data });
      }
      if (p === '/api/v5/trade/orders-pending') {
        if (behavior.okxOrdersPendingFullPage) {
          const fake = Array.from({ length: 100 }, (_, i) => ({ ordId: `ox-${1000 - i}`, clOrdId: '', instId: 'KORU-USDT-SWAP', side: 'buy', reduceOnly: 'false', ordType: 'post_only', sz: '1', accFillSz: '0', px: '100' }));
          return jsonResp(200, { code: '0', data: fake });
        }
        const cfg = resolveOkxConfig(headers);
        const list: unknown[] = [];
        for (const ext of cfg.pendingOrders ?? []) {
          if (ext.isAlgo) continue;
          list.push({ ordId: ext.ordId, clOrdId: ext.clOrdId, instId: OKX_INST_ID_BY_SYMBOL[ext.symbol], side: ext.side, reduceOnly: String(ext.reduceOnly), ordType: ext.orderType ?? 'post_only', sz: ext.qty, accFillSz: '0', px: ext.price });
        }
        for (const o of orders.filter(x => x.venue === 'okx' && x.lingerInPendingChecks > 0)) {
          o.lingerInPendingChecks -= 1;
          list.push({ ordId: o.ordId, clOrdId: o.clOrdId, instId: OKX_INST_ID_BY_SYMBOL[o.symbol], side: o.side, reduceOnly: String(o.reduceOnly), ordType: o.orderType, sz: o.qty, accFillSz: o.filledQty, px: o.price });
        }
        return jsonResp(200, { code: '0', data: list });
      }
      if (p === '/api/v5/trade/orders-algo-pending') {
        if (behavior.okxAlgoPendingFullPage && url.searchParams.get('ordType') === 'conditional') {
          const fake = Array.from({ length: 100 }, (_, i) => ({ algoId: `oxa-${1000 - i}`, algoClOrdId: '', instId: 'KORU-USDT-SWAP', side: 'buy', sz: '1', triggerPx: '100' }));
          return jsonResp(200, { code: '0', data: fake });
        }
        const cfg = resolveOkxConfig(headers);
        const ordType = url.searchParams.get('ordType');
        const list = (cfg.pendingOrders ?? []).filter(e => e.isAlgo && ordType === 'conditional').map(e => ({ algoId: e.ordId, algoClOrdId: e.clOrdId, instId: OKX_INST_ID_BY_SYMBOL[e.symbol], side: e.side, sz: e.qty, triggerPx: e.price }));
        return jsonResp(200, { code: '0', data: list });
      }
      if (p === '/api/v5/trade/order' && method === 'POST') {
        const cfg = resolveOkxConfig(headers);
        const body = JSON.parse(bodyText) as Record<string, unknown>;
        const sym = SYMBOL_BY_OKX_INST_ID[String(body.instId)] ?? 'KORUUSDT';
        return makeOrder('okx', cfg, sym, String(body.clOrdId), body.side as 'buy' | 'sell', body.ordType === 'ioc' ? 'ioc' : 'post_only', body.reduceOnly === true, String(body.px), String(body.sz), body).resp;
      }
      if (p === '/api/v5/trade/cancel-order' && method === 'POST') {
        const body = JSON.parse(bodyText) as Record<string, unknown>;
        const id = String(body.ordId ?? body.clOrdId ?? '');
        const found = orders.find(o => o.venue === 'okx' && (o.ordId === id || o.clOrdId === id));
        if (found) found.status = 'canceled';
        return jsonResp(200, { code: '0', data: [{ ordId: found?.ordId ?? String(body.ordId ?? ''), clOrdId: found?.clOrdId ?? String(body.clOrdId ?? ''), sCode: '0', sMsg: '' }] });
      }
      if (p === '/api/v5/trade/order' && method === 'GET') {
        const id = url.searchParams.get('ordId') ?? url.searchParams.get('clOrdId') ?? '';
        const qCount = (queryCounts.get(id) ?? 0) + 1;
        queryCounts.set(id, qCount);
        const qm = behavior.queryMode?.('okx', id, qCount) ?? 'normal';
        if (qm === 'error_500') return jsonResp(500, { code: '50001', msg: 'internal', data: [] });
        if (qm === 'not_found') return jsonResp(200, { code: '51603', msg: 'Order does not exist', data: [] });
        const o = orders.find(x => x.venue === 'okx' && (x.ordId === id || x.clOrdId === id));
        if (!o) return jsonResp(200, { code: '51603', msg: 'Order does not exist', data: [] });
        const retInst = behavior.queryMismatchSymbol?.okx ? 'BTC-USDT-SWAP' : OKX_INST_ID_BY_SYMBOL[o.symbol];
        const retCl = behavior.queryMismatchClOrdId?.okx ? 'wrong-cl' : o.clOrdId;
        const retFill = behavior.fillsRegressQty?.okx ?? o.filledQty;
        return jsonResp(200, { code: '0', data: [{ ordId: o.ordId, clOrdId: retCl, instId: retInst, side: o.side, posSide: o.positionSide, reduceOnly: String(o.reduceOnly), ordType: o.orderType, sz: o.qty, accFillSz: retFill, avgPx: o.avgPx, fee: o.fee, feeCcy: 'USDT', state: o.status, uTime: String(currentNow), cTime: String(o.createdAt) }] });
      }
      if (p === '/api/v5/trade/fills') {
        const ordId = url.searchParams.get('ordId') ?? '';
        const o = orders.find(x => x.venue === 'okx' && x.ordId === ordId);
        if (!o || Number(o.filledQty) <= 0 || behavior.fillsEmptyWhenFilled?.okx) return jsonResp(200, { code: '0', data: [] });
        if (behavior.fillsDuplicateBillId) {
          return jsonResp(200, { code: '0', data: [
            { instId: OKX_INST_ID_BY_SYMBOL[o.symbol], ordId: o.ordId, tradeId: 'tr-1', billId: '500', side: o.side, fillSz: '0.5', fillPx: o.avgPx, fee: '-0.01', feeCcy: 'USDT', ts: String(currentNow) },
            { instId: OKX_INST_ID_BY_SYMBOL[o.symbol], ordId: o.ordId, tradeId: 'tr-2', billId: '500', side: o.side, fillSz: '0.5', fillPx: o.avgPx, fee: '-0.01', feeCcy: 'USDT', ts: String(currentNow) },
          ] });
        }
        return jsonResp(200, { code: '0', data: [{ instId: OKX_INST_ID_BY_SYMBOL[o.symbol], ordId: o.ordId, tradeId: `t-${o.ordId}`, billId: `9000${o.ordId}`, side: o.side, fillSz: o.filledQty, fillPx: o.avgPx, fee: o.fee, feeCcy: 'USDT', ts: String(currentNow) }] });
      }
    }

    return jsonResp(404, { error: `unhandled fake url: ${urlStr}` });
  };

  return {
    fetch: fakeFetch,
    now: () => currentNow,
    setNow: ms => { currentNow = ms; },
    advance: ms => { currentNow += ms; },
    venues,
    behavior,
    orders,
    appendFill,
    placedRequests,
    clearPending(venue) {
      if (venue === 'bitget') venues.bitget.pendingOrders = [];
      else if (venue === 'binance') venues.binance.pendingOrders = [];
      else for (const cfg of venues.okxByApiKey.values()) cfg.pendingOrders = [];
    },
  };
}
