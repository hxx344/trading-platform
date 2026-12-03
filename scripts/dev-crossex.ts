// A local preview of the CrossEx page on canned data: a simulated executor, the built page and a stand-in for the
// CrossEx views (service/crossex.ts CrossexViews) in a throwaway data directory, removed on exit. Nothing goes to the
// network, no Gate key is read and no order can be sent: preview, confirm and cancel answer 400. It exists to look at
// the page (layout, charts, themes, widths) with realistic numbers; the runtime itself is covered by the tests.
//   pnpm build:web; node scripts/dev-crossex.ts [--port 4733]
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openStore } from '../src/store.ts';
import { createExecutor } from '../src/executor.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { runExecutor } from '../src/runtime.ts';
import { demoHttp } from './demo-http.ts';
import { crossexHttp } from '../src/crossex/module-http.ts';
import { loadWebApp } from '../src/web-assets.ts';
import type { CrossexViews } from '../src/service/crossex.ts';
import { INTERVALS, terminalBlockSpan } from '../src/vendor/crossex/terminal-intervals.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '4733' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');
const app = loadWebApp();
const dir = mkdtempSync(join(tmpdir(), 'tp-dev-crossex-'));

const day = 86_400_000, started = Date.now();
const PRICES: Record<string, number> = { BTC: 97_250, ETH: 3_642, SOL: 238.4, HYPE: 34.2, DOGE: 0.412, XRP: 2.31, SUI: 4.18, LINK: 23.7, AVAX: 44.1, BNB: 712, ADA: 1.02, TON: 6.3 };
const EXCHANGES = ['binance', 'okx', 'gate', 'bybit', 'kraken', 'hyperliquid', 'deribit', 'lighter'];
const symbol = (exchange: string, coin: string) => `${exchange.toUpperCase()}_FUTURE_${coin}_USDT`;
/** A repeatable pseudo-random stream per key, so a reload shows the same history. */
function stream(key: string) {
  let seed = createHash('sha256').update(key).digest().readUInt32LE(0) || 1;
  return () => { seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return seed / 0x1_0000_0000; };
}
const digits = (price: number) => price >= 1000 ? 1 : price >= 10 ? 2 : price >= 1 ? 3 : 5;
const fixed = (value: number, price: number) => value.toFixed(digits(price));

const limits = { notionalPerLeg: 2000, maxOpen: 6, maxTotalNotional: 20_000 };
const config = { entryPaused: false, notionalPerLeg: 1000, maxOpen: 4, maxTotalNotional: 10_000, feeBps: 5, feeSchedule: [], slippageBps: 5, minNetBps: 1, cooldownSeconds: 10 };
const connection = () => ({ configured: true, connected: true, status: 'connected', accountId: '100000001', keySuffix: 'DEMO', version: 1, positionMode: 'DUAL',
  permissions: { read: 'allowed', trade: 'allowed' }, lastVerifiedAt: Date.now() - 4_000, error: null });

function position(coin: string, exchange: string, side: 'LONG' | 'SHORT', size: number, entryOffset: number, openedAt: number | null, extra: Record<string, unknown> = {}) {
  const mark = PRICES[coin]! * (1 + (exchange.length % 3 - 1) * 0.0004), entry = mark * (1 + entryOffset);
  const pnl = (mark - entry) * size * (side === 'LONG' ? 1 : -1), notional = mark * size;
  return { id: `${coin}-${exchange}-${side}`, symbol: symbol(exchange, coin), exchange, side, quantity: String(side === 'SHORT' ? -size : size), signedQuantity: String(side === 'SHORT' ? -size : size),
    baseQuantity: String(size), baseCurrency: coin, quoteCurrency: 'USDT', pnlCurrency: 'USDT', marginCurrency: 'USDT', entryPrice: fixed(entry, mark), markPrice: fixed(mark, mark),
    notional: notional.toFixed(2), positionValue: notional.toFixed(2), unrealizedPnl: pnl.toFixed(2), margin: (notional / 5).toFixed(2), maintenanceMargin: (notional * 0.005).toFixed(2),
    liquidationPrice: fixed(mark * (side === 'LONG' ? 0.82 : 1.18), mark), realizedPnl: '0.42', fundingFee: (notional * 0.0006 * (side === 'SHORT' ? 1 : -0.4)).toFixed(2), fee: (-notional * 0.0005).toFixed(2),
    leverage: '5', maxLeverage: '20', riskLimit: '1000000', external: true, openedAt, updatedAt: Date.now() - 3_000, sourceAt: Date.now() - 3_000, directionSource: 'position_side',
    crossExAdlRank: '2', exchangeAdlRank: '1', ...extra };
}
const positions = () => [
  position('BTC', 'binance', 'LONG', 0.02, -0.004, started - 3 * day),
  position('BTC', 'bybit', 'SHORT', 0.02, 0.003, started - 3 * day),
  position('ETH', 'okx', 'LONG', 0.5, 0.006, started - 9 * day),
  position('ETH', 'gate', 'SHORT', 0.5, 0.002, started - 9 * day, { crossExAdlRank: '4', exchangeAdlRank: '4' }),
  position('HYPE', 'hyperliquid', 'SHORT', 40, 0.011, started - day),
  position('HYPE', 'binance', 'LONG', 38, -0.002, started - day),
  position('SOL', 'okx', 'LONG', 6, -0.012, started - 5 * 3_600_000),
];
const fundingLeg = (coin: string, exchange: string, rate: number, intervalHours: number) => ({ exchange, symbol: symbol(exchange, coin), quoteCurrency: 'USDT', rate, intervalHours,
  normalized8hBps: rate * 8 / intervalHours * 10_000, nextFundingAt: Math.ceil(Date.now() / 3_600_000) * 3_600_000, fundingAt: Date.now() - 20_000, expiresAt: Date.now() + 60_000 });
const fundingRates = () => [
  fundingLeg('BTC', 'binance', 0.0001, 8), fundingLeg('BTC', 'bybit', 0.00032, 8), fundingLeg('ETH', 'okx', 0.00021, 8), fundingLeg('ETH', 'gate', 0.00005, 8),
  fundingLeg('HYPE', 'hyperliquid', 0.00004, 1), fundingLeg('HYPE', 'binance', 0.0001, 4), fundingLeg('SOL', 'okx', -0.00012, 8),
];
const orders = () => [
  { id: 'local-1', orderId: '3300000000000000001', text: 't-demo-1', exchange: 'okx', symbol: symbol('okx', 'SOL'), side: 'SELL', quantity: '6', filledQuantity: '0', status: 'OPEN', reduceOnly: true, updatedAt: Date.now() - 40_000, canCancel: true },
  { id: 'local-2', orderId: '3300000000000000002', text: 't-demo-2', exchange: 'binance', symbol: symbol('binance', 'XRP'), side: 'BUY', quantity: '400', filledQuantity: '120', status: 'PARTIALLY_FILLED', reduceOnly: false, updatedAt: Date.now() - 12_000, canCancel: true },
];
const executions = () => [
  { id: 'exec-3', requestId: 'req-3', kind: 'open', state: 'COMPLETED', createdAt: started - day, updatedAt: started - day + 2_400, legs: [
    { exchange: 'binance', symbol: symbol('binance', 'HYPE'), side: 'BUY', state: 'FILLED', status: 'FILLED', orderId: '3300000000000000011', quantity: '38', filledQuantity: '38' },
    { exchange: 'hyperliquid', symbol: symbol('hyperliquid', 'HYPE'), side: 'SELL', state: 'FILLED', status: 'FILLED', orderId: '3300000000000000012', quantity: '40', filledQuantity: '40' }] },
  { id: 'exec-2', requestId: 'req-2', kind: 'close', state: 'PARTIAL', createdAt: started - 2 * day, updatedAt: started - 2 * day + 15_800, error: '第二腿未发送：第一腿只成交一部分', legs: [
    { exchange: 'okx', symbol: symbol('okx', 'SUI'), side: 'SELL', state: 'CANCELLED', status: 'CANCELLED', orderId: '3300000000000000021', quantity: '200', filledQuantity: '80' },
    { exchange: 'bybit', symbol: symbol('bybit', 'SUI'), side: 'BUY', state: 'UNSENT', status: 'UNSENT', quantity: '200', filledQuantity: '0' }] },
  { id: 'exec-1', requestId: 'req-1', kind: 'open', state: 'COMPLETED', createdAt: started - 3 * day, updatedAt: started - 3 * day + 1_900, legs: [
    { exchange: 'binance', symbol: symbol('binance', 'BTC'), side: 'BUY', state: 'FILLED', status: 'FILLED', orderId: '3300000000000000031', quantity: '0.02', filledQuantity: '0.02' },
    { exchange: 'bybit', symbol: symbol('bybit', 'BTC'), side: 'SELL', state: 'FILLED', status: 'FILLED', orderId: '3300000000000000032', quantity: '0.02', filledQuantity: '0.02' }] },
];
function history() {
  const random = stream('history'), trades = [], book = [];
  for (let i = 0; i < 60; i++) {
    const at = started - i * 5.5 * 3_600_000, coin = ['BTC', 'ETH', 'HYPE', 'SOL', 'SUI'][i % 5]!, exchange = EXCHANGES[i % 6]!, price = PRICES[coin]! * (1 + (random() - 0.5) * 0.02);
    const qty = Math.max(0.001, +(400 / price).toPrecision(3));
    trades.push({ id: String(9_000_000 - i), user_id: '100000001', order_id: String(3_300_000_000_000_000_100n + BigInt(i >> 1)), symbol: symbol(exchange, coin), exchange_type: exchange.toUpperCase(),
      side: i % 2 ? 'SELL' : 'BUY', position_side: i % 2 ? 'SHORT' : 'LONG', qty: String(qty), price: fixed(price, price), fee: (qty * price * 0.0005).toFixed(4), fee_coin: 'USDT', rpnl: i % 4 === 3 ? ((random() - 0.4) * 6).toFixed(3) : '0', create_time: at });
    const type = ['FUNDING_FEE', 'TRADING_FEE', 'REALIZED_PNL', 'FUNDING_FEE'][i % 4]!;
    book.push({ id: String(7_000_000 - i), user_id: '100000001', statement_type: type, coin: 'USDT', currency: 'USDT', business_id: String(9_000_000 - i), symbol: symbol(exchange, coin), exchange_type: exchange.toUpperCase(),
      change: (type === 'TRADING_FEE' ? -random() * 0.4 : (random() - 0.35) * 1.8).toFixed(4), balance: (10_000 + i * 0.7).toFixed(4), create_time: at });
  }
  return { trades, book };
}
const { trades: recentTrades, book: accountBook } = history();
const state = () => {
  const rows = positions(), upnl = rows.reduce((sum, row) => sum + Number(row.unrealizedPnl), 0), margin = rows.reduce((sum, row) => sum + Number(row.margin), 0), now = Date.now();
  return { now, mode: 'live', config, limits, venues: [], fx: [], opportunities: [], fundingOpportunities: [], positionFundingRates: fundingRates(),
    source: { state: 'live', error: null, updatedAt: now - 2_000, generatedAt: now - 2_000, checkedAt: now - 2_000, quoteCount: 96 },
    catalog: { state: 'ready', count: instruments.length, updatedAt: now - 60_000, error: null },
    live: { connection: connection(), status: 'live', freshnessState: 'fresh', stale: false, partial: false, asOf: now - 3_000, tradingAllowed: true, reasons: [],
      account: { user_id: '100000001', position_mode: 'DUAL', account_mode: 'CROSS_EXCHANGE', available_margin: (12_480 - margin).toFixed(2), margin_balance: (12_480 + upnl).toFixed(2), initial_margin: margin.toFixed(2),
        maintenance_margin: (margin * 0.025).toFixed(2), initial_margin_rate: (margin / 12_480).toFixed(4), maintenance_margin_rate: (margin * 0.025 / 12_480).toFixed(4) },
      balances: [{ coin: 'USDT', balance: '12480', equity: (12_480 + upnl).toFixed(2), available_balance: (12_480 - margin).toFixed(2), upnl: upnl.toFixed(2), liability: '0', futures_initial_margin: margin.toFixed(2), futures_maintenance_margin: (margin * 0.025).toFixed(2) },
        { coin: 'BTC', balance: '0.015', equity: '0.015', available_balance: '0.015', upnl: '0', liability: '0', futures_initial_margin: '0', futures_maintenance_margin: '0' }],
      positions: rows, orders: orders(), executions: executions(), alerts: [], recentTrades, accountBook, fees: [], recentTradesAsOf: now - 20_000, recentTradesError: null,
      accountBookAsOf: now - 20_000, accountBookError: null, feesAsOf: now - 20_000, feesError: null, adlAsOf: now - 20_000, adlError: null } };
};
const instruments = EXCHANGES.flatMap(exchange => Object.keys(PRICES).filter((_, i) => (i + exchange.length) % 5 !== 0 || i < 4).map(base => ({ symbol: symbol(exchange, base), exchange, base, quoteCurrency: 'USDT', settlementCurrency: 'USDT',
  lot_size: PRICES[base]! > 1000 ? '0.001' : PRICES[base]! > 10 ? '0.01' : '1', tick_size: String(10 ** -digits(PRICES[base]!)).slice(0, 8), min_size: PRICES[base]! > 1000 ? '0.001' : '0.01', min_notional: '5', state: 'live', candleListing: 'demo-1' })));

function market(name: string | null, interval: string) {
  const instrument = instruments.find(item => item.symbol === name);
  const step = INTERVALS[interval];
  if (!instrument || !step) throw Object.assign(new Error('合约或周期无效'), { status: 400 });
  const price = PRICES[instrument.base]!, random = stream(`${instrument.symbol}:${interval}`), now = Date.now(), open = Math.floor(now / step) * step, rows = [];
  let last = price * (0.97 + random() * 0.03);
  for (let i = 240; i >= 0; i--) {
    const time = open - i * step, drift = (price - last) / price * 0.06, start = last;
    const close = i ? start * (1 + drift + (random() - 0.5) * 0.006 * Math.sqrt(step / 300_000)) : price * (1 + Math.sin(now / 9_000) * 0.0006);
    const high = Math.max(start, close) * (1 + random() * 0.0015), low = Math.min(start, close) * (1 - random() * 0.0015);
    rows.push({ time, open: fixed(start, price), high: fixed(high, price), low: fixed(low, price), close: fixed(close, price), volume: (random() * 900 + 60).toFixed(2), closed: i > 0 });
    last = close;
  }
  const span = terminalBlockSpan(interval), blocks = new Map<number, typeof rows>();
  for (const row of rows) if (row.closed) { const at = Math.floor(row.time / span) * span; blocks.set(at, [...blocks.get(at) ?? [], row]); }
  const tick = 10 ** -digits(price), mid = last, level = (i: number, side: 1 | -1): [string, string] => [fixed(mid + side * tick * (i + 1) * 2, price), (random() * 2400 / price + 40 / price).toPrecision(4)];
  return { symbol: instrument.symbol, exchange: instrument.exchange, base: instrument.base, quoteCurrency: 'USDT', status: 'live', asOf: now, error: null, tradingAvailable: true, tradingReason: null, interval,
    ticker: { lastPrice: fixed(mid, price), bidPrice: fixed(mid - tick * 2, price), askPrice: fixed(mid + tick * 2, price), markPrice: fixed(mid, price), markPriceAt: now, change24h: '1.84', fundingRate: '0.0001', nextFundingAt: Math.ceil(now / 28_800_000) * 28_800_000, volume24h: '184200000' },
    book: { bids: Array.from({ length: 20 }, (_, i) => level(i, -1)), asks: Array.from({ length: 20 }, (_, i) => level(i, 1)), at: now, quantityUnit: 'base' },
    trades: Array.from({ length: 24 }, (_, i) => ({ id: `${open}-${i}`, price: fixed(mid * (1 + (random() - 0.5) * 0.0008), price), quantity: (random() * 900 / price + 20 / price).toPrecision(3), side: random() > 0.5 ? 'buy' : 'sell', at: now - i * 2_300, quantityUnit: 'base' })),
    candles: rows, candleError: null, candleAsOf: now, candlePartialAsOf: now, candleIdentity: `demo:${instrument.symbol}`, candleListing: 'demo-1',
    candleBlocks: { blocks: [...blocks].map(([at, list]) => ({ at, tag: createHash('sha256').update(JSON.stringify(list)).digest('base64url').slice(0, 22), rows: list })) } };
}
const refused = async (): Promise<never> => { throw Object.assign(new Error('本地预览不连接交易所，不能预览或下单'), { status: 400 }); };
const crossex: CrossexViews = {
  // Like the service: history=0 leaves the two history lists out and keeps their AsOf / Error fields.
  state: (_opportunities, _funding, history = true) => { const full = state(); if (history) return full; const { recentTrades: _trades, accountBook: _book, ...live } = full.live; return { ...full, live }; }, bootstrap: () => ({ now: Date.now(), config, connection: connection(), limits }),
  settings(body) { Object.assign(config, body as object); return { config, limits }; },
  refresh: async () => state(), instruments: async () => ({ items: instruments }), market: async (name, interval) => market(name, interval),
  preview: refused, confirm: refused, cancel: refused, openCapacity: refused, request: refused,
  failure: error => ({ status: (error as { status?: number }).status ?? 500, body: { code: 'crossex', message: error instanceof Error ? error.message : '操作未完成' }, internal: false }),
};

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!executor.acquire()) throw new Error('写入租约被占用');
const run = runExecutor({ executor, store, dir, port, app, passes: [], ...demoHttp(executor, { modules: [crossexHttp(crossex)], flags: { crossex: true } }), startedMessage: `CrossEx 页面预览（替身数据，不下单）已启动，数据目录 ${dir}` });
let link = '';
for (let i = 0; i < 100 && !link; i++) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/crossex\n按 Ctrl+C 停止（临时数据目录随之删除）\n` : '未能读到登录链接\n');
await run.done;
rmSync(dir, { recursive: true, force: true });
