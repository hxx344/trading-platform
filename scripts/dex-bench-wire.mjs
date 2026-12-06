// 专项 Worker 的公开行情替身。正式线程只看到目录和协议帧，所有连接均止于本进程。
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const { startAt, symbols } = workerData;
let wall = startAt;
Date.now = () => wall;
// 固定源时钟用于事件窗口/节流。资源与延迟另用真实 hrtime、CPU 和 ELU。
Object.defineProperty(performance, 'now', { value: () => wall - startAt + 1_000 });
const sockets = new Set();
globalThis.WebSocket = class {
  readyState = 0;
  sent = '';
  constructor(url) {
    this.url = url;
    sockets.add(this);
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.({});
    });
  }
  send(data) { this.sent += ' ' + data.toUpperCase(); }
  close() { this.readyState = 3; sockets.delete(this); }
  push(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
};
globalThis.fetch = async input => {
  const url = String(input);
  if (url.includes('fapi.binance.com')) return Response.json({ symbols: symbols.map(s => ({
    symbol: s + 'USDT', baseAsset: s, quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', status: 'TRADING',
  })) });
  if (url.includes('arcus.xyz')) return Response.json({ markets: symbols.map(s => ({
    marketDisplayName: s + '-USD', baseAsset: s, quoteAsset: 'USD', type: 'PERPETUAL', status: 'ONLINE',
  })) });
  throw Error('未配置替身目录 ' + url);
};

const transactions = [], starts = new WeakMap(), exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (/^BEGIN( IMMEDIATE)?$/.test(sql)) starts.set(this, process.hrtime.bigint());
  const result = exec.call(this, sql);
  if (sql === 'COMMIT' && starts.has(this)) {
    transactions.push(Number(process.hrtime.bigint() - starts.get(this)) / 1e6);
    starts.delete(this);
  }
  return result;
};
function frames(step) {
  for (const socket of sockets) for (const [i, s] of symbols.entries()) {
    const url = socket.url, id = i + 1;
    const lighter = url.includes('lighter');
    if (lighter ? !socket.sent.includes('"ORDER_BOOK/' + id + '"') : !socket.sent.includes(s)) continue;
    // 每 300ms 改价，中间穿插同价量变；目标比七个参考源晚一个 100ms 网格。
    const phase = Math.floor(Math.max(0, step - Number(lighter)) / 3) % 2;
    const b = String(99.98 + phase * .16), a = String(100.02 + phase * .16), q = String(step % 2 ? 9 : 2);
    if (lighter) socket.push({ type: 'subscribed/order_book', channel: 'order_book:' + id, order_book: {
      nonce: step + 1, bids: [{ price: b, size: q }], asks: [{ price: a, size: q }] } });
    else if (url.includes('nbstream')) socket.push({ e: 'quote', s, bp: b, ap: a, T: wall });
    else if (url.includes('binance')) socket.push({ e: 'bookTicker', u: step + 1, s: s + 'USDT', b, a, B: q, A: '4', E: wall, T: wall });
    else if (url.includes('hyperliquid')) socket.push({ channel: 'bbo', data: { coin: 'xyz:' + s, time: wall, bbo: [{ px: b, sz: q }, { px: a, sz: q }] } });
    else if (url.includes('coinbase')) socket.push({ channel: 'ticker', events: [{ tickers: [{ product_id: s + '-USD', best_bid: b, best_ask: a }] }] });
    else if (url.includes('okx')) socket.push({ arg: { channel: 'bbo-tbt', instId: s + '-USDT-SWAP' }, data: [{ bids: [[b, q]], asks: [[a, q]], ts: String(wall) }] });
    else if (url.includes('bybit')) socket.push({ topic: 'orderbook.1.' + s + 'USDT', type: 'snapshot', ts: wall, data: { b: [[b, q]], a: [[a, q]], u: step + 1 } });
    else if (url.includes('arcus')) socket.push({ type: 'channel_data', channel: 'bbo', id: s + '-USD', contents: { bestBid: { price: b }, bestAsk: { price: a } } });
    else throw Error('未知行情连接 ' + url);
  }
}
await import(workerData.tickFile ? '../src/varlighter/tick-worker.ts' : '../src/varlighter/lead-runtime-worker.ts');
parentPort.on('message', msg => {
  if (msg.type !== 'pulse' && msg.type !== 'metrics') return;
  if (msg.type === 'pulse') {
    wall = msg.at;
    frames(msg.step);
  }
  parentPort.postMessage({ type: 'bench', id: msg.id, result: msg.type === 'metrics' ? transactions.splice(0) : sockets.size });
});
parentPort.postMessage({ type: 'ready' });
