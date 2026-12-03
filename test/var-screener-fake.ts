// 替身 Variational 公开统计、双 WS 与多所资金费率（docs/var-screener.md）：用于本地预览与集成测试，不连真实网络。
import { VAR_WS_MARKET_STATUS_URL, VAR_WS_PRICES_URL, instrumentKeyOf } from '../src/var-screener/model.ts';
import {
  BINANCE_FUNDING_INFO_URL,
  BINANCE_PREMIUM_INDEX_URL,
  BYBIT_LINEAR_TICKERS_URL,
  GATE_USDT_CONTRACTS_URL,
  HYPERLIQUID_INFO_URL,
  type ExternalFundingQuote,
  type ExternalFundingSource,
} from '../src/var-screener/external-funding.ts';
import type { VarScreenerOptions, VarScreenerSocket } from '../src/var-screener/feed.ts';

function listing(
  ticker: string,
  name: string,
  opts: {
    type?: 'perpetual' | 'swap';
    mark: number;
    longOi: number;
    shortOi: number;
    spreadBaseBps: number;
    bid1k: number;
    ask1k: number;
    bid100k?: number;
    ask100k?: number;
    vol24h: number;
    funding?: string;
    interval?: number;
    updatedAgoMs?: number;
  },
) {
  const now = Date.now();
  const updatedAt = new Date(now - (opts.updatedAgoMs ?? 15_000)).toISOString();
  const halfBase = (opts.spreadBaseBps / 10_000) * opts.mark * 0.5;
  return {
    ticker,
    contract_type: opts.type ?? 'perpetual',
    name,
    mark_price: String(opts.mark),
    volume_24h: String(opts.vol24h),
    open_interest: {
      long_open_interest: String(opts.longOi),
      short_open_interest: String(opts.shortOi),
    },
    funding: {
      last: { annualized_rate: opts.funding ?? '0.05', interval_rate: '0.00001' },
      next: { annualized_rate: opts.funding ?? '0.05', interval_rate: '0.00001' },
      interval_seconds: opts.interval ?? 28800,
    },
    base_spread_bps: String(opts.spreadBaseBps),
    quotes: {
      updated_at: updatedAt,
      base: { bid: String(opts.mark - halfBase), ask: String(opts.mark + halfBase) },
      size_1k: { bid: String(opts.bid1k), ask: String(opts.ask1k) },
      size_100k: {
        bid: String(opts.bid100k ?? opts.bid1k * 0.996),
        ask: String(opts.ask100k ?? opts.ask1k * 1.004),
      },
    },
  };
}

export function fakeVarScreener(): VarScreenerOptions {
  const baseMarks: Record<string, number> = {
    MCD: 273.43,
    EIDO: 11.04,
    DIS: 112.18,
    KO: 64.52,
    ALT1: 1.85,
    XAU: 3612.9,
    US500: 6045.2,
    BTC: 59859,
    ETH: 2680,
    INTC: 59.12,
    XNY: 0.004625,
    AAPL: 229.4,
    OLD: 14.2,
    UNSUP: 3.14,
  };
  let tickSeq = 0;

  const fetchImpl = async () => {
    const jitter = Math.sin(tickSeq++) * 0.0004;
    const listings = [
      listing('MCD-PERP', "McDonald's Corporation", { mark: baseMarks.MCD! * (1 + jitter), longOi: 22000, shortOi: 26500, spreadBaseBps: 3.47, bid1k: 273.38, ask1k: 273.48, vol24h: 170945, funding: '0' }),
      listing('EIDO-PERP', 'iShares MSCI Indonesia ETF', { mark: baseMarks.EIDO! * (1 + jitter), longOi: 2100, shortOi: 2238, spreadBaseBps: 4.26, bid1k: 11.037, ask1k: 11.043, vol24h: 1894468, funding: '0.02' }),
      listing('DIS-PERP', 'The Walt Disney Company', { mark: baseMarks.DIS! * (1 + jitter), longOi: 24500, shortOi: 25612, spreadBaseBps: 4.87, bid1k: 112.15, ask1k: 112.21, vol24h: 333897, funding: '0' }),
      listing('KO-PERP', 'The Coca-Cola Company', { mark: baseMarks.KO! * (1 + jitter), longOi: 25000, shortOi: 26894, spreadBaseBps: 5.83, bid1k: 64.50, ask1k: 64.54, vol24h: 66973, funding: '0' }),
      listing('ALT1-PERP', 'Alpha Low Spread Token', { mark: baseMarks.ALT1! * (1 + jitter), longOi: 4500, shortOi: 5100, spreadBaseBps: 6.1, bid1k: 1.8492, ask1k: 1.8508, vol24h: 82500, funding: '-0.12', interval: 14400 }),
      listing('XAU-SWAP', 'Swap on Gold Spot', { type: 'swap', mark: baseMarks.XAU! * (1 + jitter), longOi: 39000, shortOi: 42000, spreadBaseBps: 2.8, bid1k: 3612.4, ask1k: 3613.4, vol24h: 940000, funding: '0.03', interval: 86400 }),
      listing('US500-SWAP', 'Swap on US 500', { type: 'swap', mark: baseMarks.US500! * (1 + jitter), longOi: 48000, shortOi: 44000, spreadBaseBps: 3.1, bid1k: 6044.1, ask1k: 6046.3, vol24h: 1250000, funding: '0.04', interval: 86400 }),
      listing('BTC-PERP', 'Bitcoin', { mark: baseMarks.BTC! * (1 + jitter), longOi: 12000000, shortOi: 11800000, spreadBaseBps: 0.9, bid1k: 59856, ask1k: 59862, vol24h: 980000000, funding: '0.1095', interval: 28800 }),
      listing('ETH-PERP', 'Ethereum', { mark: baseMarks.ETH! * (1 + jitter), longOi: 8500000, shortOi: 8100000, spreadBaseBps: 1.4, bid1k: 2679.8, ask1k: 2680.2, vol24h: 540000000, funding: '0.085', interval: 28800 }),
      listing('INTC-PERP', 'Intel Corporation', { mark: baseMarks.INTC! * (1 + jitter), longOi: 1180000, shortOi: 1120000, spreadBaseBps: 4.5, bid1k: 59.11, ask1k: 59.13, vol24h: 1370000, funding: '0', interval: 28800 }),
      listing('XNY-PERP', 'Codatta', { mark: baseMarks.XNY!, longOi: 33775, shortOi: 5415, spreadBaseBps: 101.6, bid1k: 0.004575, ask1k: 0.004782, bid100k: -0.002021, ask100k: 0.0121, vol24h: 12.57, funding: '0.1095', interval: 14400 }),
      listing('AAPL-PERP', 'Apple Inc.', { mark: baseMarks.AAPL!, longOi: 18000, shortOi: 16000, spreadBaseBps: 4.1, bid1k: 229.35, ask1k: 229.45, vol24h: 41000, funding: '0' }),
      listing('OLD-PERP', 'Stale Quote Asset', { mark: baseMarks.OLD!, longOi: 3000, shortOi: 3000, spreadBaseBps: 4.5, bid1k: 14.196, ask1k: 14.204, vol24h: 5000, updatedAgoMs: 25 * 60_000 }),
      listing('UNSUP-PERP', 'Unsupported WS Asset', { mark: baseMarks.UNSUP!, longOi: 9000, shortOi: 8500, spreadBaseBps: 4.9, bid1k: 3.139, ask1k: 3.141, vol24h: 34000 }),
    ];
    return new Response(JSON.stringify({
      total_volume_24h: '1650000000',
      cumulative_volume: '89000000000',
      tvl: '124000000',
      open_interest: '92500000',
      num_markets: listings.length,
      listings,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const connect = (url: string): VarScreenerSocket => {
    const listeners: Record<string, ((event: any) => void)[]> = {};
    let closed = false;
    const emit = (type: string, event: unknown = {}) => {
      if (closed && type !== 'close') return;
      for (const fn of listeners[type] ?? []) fn(event);
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const subscribed = new Map<string, string>();

    const opening = setTimeout(() => {
      emit('open');
      if (closed) return;
      if (url === VAR_WS_MARKET_STATUS_URL) {
        const statuses = Object.keys(baseMarks).map(sym => [sym, sym === 'AAPL' ? 'closed' : 'open']);
        emit('message', { data: JSON.stringify(statuses) });
        return;
      }
      if (url === VAR_WS_PRICES_URL) {
        timer = setInterval(() => {
          const ts = new Date().toISOString();
          emit('message', { data: JSON.stringify({ type: 'heartbeat', timestamp: ts }) });
          const factor = 1 + Math.sin(Date.now() / 3_000) * 0.0008;
          for (const [key, sym] of subscribed) {
            const base = baseMarks[sym];
            if (!base) continue;
            const mark = +(base * factor).toFixed(6);
            emit('message', {
              data: JSON.stringify({
                channel: `instrument_price:${key}`,
                pricing: { price: String(mark), underlying_price: String(base), timestamp: ts },
              }),
            });
          }
        }, 1_500);
        emit('message', { data: JSON.stringify({ type: 'heartbeat', timestamp: new Date().toISOString() }) });
      }
    }, 80);

    return {
      addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
      send(data: string) {
        if (closed || url !== VAR_WS_PRICES_URL) return;
        let frame: { action?: string; instruments?: Record<string, unknown>[] };
        try { frame = JSON.parse(data); } catch { return; }
        const list = Array.isArray(frame.instruments) ? frame.instruments : [];
        if (frame.action === 'subscribe') {
          for (const inst of list) {
            const sym = String(inst.underlying ?? '');
            const key = inst.instrument_type === 'perpetual_rwa_future'
              ? instrumentKeyOf({
                  underlying: sym,
                  instrument_type: 'perpetual_rwa_future',
                  settlement_asset: 'USDC',
                  kind: inst.kind as 'equity' | 'etf' | 'commodity' | 'index',
                })
              : instrumentKeyOf({
                  underlying: sym,
                  instrument_type: 'perpetual_future',
                  settlement_asset: 'USDC',
                  funding_interval_s: 3600,
                });
            if (sym === 'UNSUP') {
              setTimeout(() => emit('message', { data: `unsupported instrument: ${key}` }), 40);
              continue;
            }
            subscribed.set(key, sym);
          }
        } else if (frame.action === 'unsubscribe') {
          for (const inst of list) {
            const sym = String(inst.underlying ?? '');
            for (const [k, s] of subscribed) {
              if (s === sym) subscribed.delete(k);
            }
          }
        }
      },
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(opening);
        clearInterval(timer);
        setTimeout(() => emit('close', { code: 1000 }), 0);
      },
    };
  };

  // 按 15 秒步进量化时间戳，既保鲜又保证连续 3 秒轮询命中 ReadViewCache 204。
  const quantizedFundingAt = () => Math.floor(Date.now() / 15_000) * 15_000 - 2_000;
  const nextHourAt = () => (Math.floor(Date.now() / 3_600_000) + 1) * 3_600_000;

  const q = (
    exchange: string,
    symbol: string,
    base: string,
    rate: number,
    hours: number,
    extra: Partial<ExternalFundingQuote> = {},
  ): ExternalFundingQuote => ({
    exchange,
    symbol,
    base,
    quoteCurrency: symbol.endsWith('USDC') ? 'USDC' : 'USDT',
    fundingRate: rate,
    fundingIntervalHours: hours,
    nextFundingAt: nextHourAt(),
    fundingAt: quantizedFundingAt(),
    comparable: true,
    assetClass: base.startsWith('EQUITY:') ? 'equity' : 'crypto',
    delisting: false,
    ...extra,
  });

  const externalFunding = (): ExternalFundingSource => ({
    running: () => true,
    quotes: () => [
      // ALT1：5 所命中（触发 +1 与明细展开），且存在明显跨所费差（Var -12.0% vs Binance +21.9% -> 差 33.9%）。
      q('binance', 'ALT1USDT', 'ALT1', 0.0002, 8),
      q('bybit', 'ALT1USDT', 'ALT1', 0.00015, 8),
      q('okx', 'ALT1-USDT-SWAP', 'ALT1', 0.00012, 8),
      q('gate', 'ALT1_USDT', 'ALT1', 0.0001, 8),
      q('hyperliquid', 'ALT1', 'ALT1', 0.00002, 1),
      // BTC：6 所对比，包含同所 USDC 次优对与 1 条过期 Kraken 干扰项。
      q('binance', 'BTCUSDT', 'BTC', 0.0001, 8),
      q('binance', 'BTCUSDC', 'BTC', 0.00005, 8),
      q('bybit', 'BTCUSDT', 'BTC', 0.00011, 8),
      q('okx', 'BTC-USDT-SWAP', 'BTC', 0.00009, 8),
      q('bitget', 'BTCUSDT', 'BTC', 0.00008, 8),
      q('gate', 'BTC_USDT', 'BTC', 0.00007, 8),
      q('hyperliquid', 'BTC', 'BTC', 0.0000125, 1),
      q('kraken', 'PF_XBTUSD', 'BTC', 0.0002, 4, { fundingAt: Date.now() - 10 * 60_000 }),
      // ETH：4 所命中
      q('binance', 'ETHUSDT', 'ETH', 0.00009, 8),
      q('bybit', 'ETHUSDT', 'ETH', 0.00012, 8),
      q('okx', 'ETH-USDT-SWAP', 'ETH', 0.00007, 8),
      q('hyperliquid', 'ETH', 'ETH', 0.00001, 1),
      // 股票/ETF（EQUITY: 隔离前缀）+ 故意插入 comparable=false/delisting=true/非 crypto XAU 干扰项。
      q('bybit', 'MCDUSDT', 'EQUITY:MCD', 0.0001, 8),
      q('binance', 'MCDUSDT', 'EQUITY:MCD', 0.00009, 8, { comparable: false }),
      q('binance', 'EIDOUSDT', 'EQUITY:EIDO', 0.00008, 8),
      q('bybit', 'EIDOUSDT', 'EQUITY:EIDO', 0.00011, 8),
      q('okx', 'EIDO-USDT-SWAP', 'EQUITY:EIDO', 0.00006, 8),
      q('bitget', 'EIDOUSDT', 'EQUITY:EIDO', 0.0002, 8, { delisting: true }),
      q('binance', 'DISUSDT', 'EQUITY:DIS', 0.00005, 8),
      q('bybit', 'KOUSDT', 'EQUITY:KO', -0.00004, 8),
      q('binance', 'AAPLUSDT', 'EQUITY:AAPL', 0.00006, 8),
      q('binance', 'INTCUSDT', 'EQUITY:INTC', 0.00003, 8),
      q('bybit', 'INTCUSDT', 'EQUITY:INTC', 0.00004, 8),
      q('binance', 'XAUUSDT', 'XAU', 0.0003, 8, { assetClass: 'rwa' }),
    ],
  });

  return {
    fetchImpl,
    connect,
    externalFunding,
    externalFundingFallback: false,
    log: line => process.stdout.write(`[替身Var筛选] ${line}\n`),
  };
}

export function fakeExternalRestFetch(now: () => number = Date.now) {
  return async (url: string): Promise<Response> => {
    const t = now();
    const nextAt = (Math.floor(t / 3_600_000) + 1) * 3_600_000;
    if (url === BINANCE_FUNDING_INFO_URL) {
      return new Response(JSON.stringify([{ symbol: 'ALT1USDT', fundingIntervalHours: 4 }]), { status: 200 });
    }
    if (url === BINANCE_PREMIUM_INDEX_URL) {
      return new Response(JSON.stringify([
        { symbol: 'BTCUSDT', lastFundingRate: '0.0001', nextFundingTime: nextAt, time: t - 2_000 },
        { symbol: 'ALT1USDT', lastFundingRate: '0.0001', nextFundingTime: nextAt, time: t - 2_000 },
        { symbol: 'MCDUSDT', lastFundingRate: '0.00008', nextFundingTime: nextAt, time: t - 2_000 },
      ]), { status: 200 });
    }
    if (url === BYBIT_LINEAR_TICKERS_URL) {
      return new Response(JSON.stringify({
        retCode: 0,
        time: t - 1_000,
        result: {
          list: [
            { symbol: 'BTCUSDT', fundingRate: '0.00011', fundingIntervalHour: '8', nextFundingTime: String(nextAt) },
            { symbol: 'MCDUSDT', fundingRate: '0.0001', fundingIntervalHour: '8', nextFundingTime: String(nextAt) },
          ],
        },
      }), { status: 200 });
    }
    if (url === GATE_USDT_CONTRACTS_URL) {
      return new Response(JSON.stringify([
        {
          name: 'BTC_USDT',
          type: 'direct',
          in_delisting: false,
          is_pre_market: false,
          funding_rate: '0.00007',
          funding_interval: 28800,
          funding_next_apply: Math.floor(nextAt / 1000),
        },
      ]), { status: 200 });
    }
    if (url === HYPERLIQUID_INFO_URL) {
      return new Response(JSON.stringify([
        { collateralToken: 0, universe: [{ name: 'BTC' }, { name: 'kPEPE' }] },
        [{ funding: '0.0000125' }, { funding: '0.00002' }],
      ]), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 404 });
  };
}
