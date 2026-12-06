// 使用正式 Lighter 交易器、私有流、签名前数量核对与终态解析。目录、签名、传输皆在内存。
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { LighterPrivateStream } from '../src/varlighter/lighter-private.ts';
import { cloidOf, createEntropyTrader, createLighterTrader } from '../src/varlighter/orders.ts';
import { agentResponse } from '../test/fixtures/dex-agent.ts';
import { Socket } from './dex-bench-market.ts';

export async function privateOrders(now) {
  const socket = new Socket(), signed = [], sent = [], waits = [], confirmed = [];
  const account = 1700;
  const signer = async () => ({
    createAuthToken: () => 'offline',
    signCreateOrder: input => {
      signed.push({ id: input.clientOrderIndex, size: input.baseAmount, reduce: input.reduceOnly });
      return { txType: 14, txInfo: JSON.stringify({ id: input.clientOrderIndex }), txHash: 'offline' };
    },
  });
  const stream = new LighterPrivateStream({ venue: 'lighter', accountIndex: account, signer, now, connect: () => socket });
  stream.start(); socket.open(); await nextTurn();
  const channel = 'account_all_orders:' + account;
  socket.push(JSON.stringify({ type: 'subscribed/account_all_orders', channel, orders: {} }));
  assert.ok(stream.isSubscribed());
  let waitBudgetMs = 0;
  const wsWaits = [], prepare = stream.prepareWait.bind(stream);
  stream.prepareWait = id => {
    const waiter = prepare(id), wait = waiter.wait;
    waiter.wait = async (ms, signal) => {
      waitBudgetMs = ms;
      const t = performance.now();
      try { return await wait(ms, signal); } finally { wsWaits.push(performance.now() - t); }
    };
    return waiter;
  };
  const lookups = [];
  const filled = id => ({ order_index: id, client_order_index: id, market_index: 7, status: 'filled', filled_base_amount: '0.5', filled_quote_amount: '50' });
  const trader = createLighterTrader({ venue: 'lighter', signer, privateStream: stream, now,
    key: { accountIndex: account, apiKeyIndex: 5, privateKey: 'aa'.repeat(40) },
    fetchImpl: async url => {
      if (url.includes('/nextNonce')) return Response.json({ code: 200, nonce: 7 });
      if (url.includes('/accountOrders')) {
        const id = Number(new URL(url).searchParams.get('client_order_indexes'));
        assert.ok(sent.includes(id)); lookups.push(id);
        return Response.json({ code: 200, orders: [filled(id)] });
      }
      assert.ok(url.includes('/sendTx'), '离线订单只应通过私有 WS 确认 ' + url);
      const { id } = signed.at(-1);
      sent.push(id);
      const delay = id % 2 ? 15 : 90, due = performance.now() + delay;
      setTimeout(() => {
        waits.push(performance.now() - due);
        socket.push(JSON.stringify({ type: 'update/account_all_orders', channel, orders: { 7: [filled(id)] } }));
      }, delay);
      return Response.json({ code: 200 });
    },
  });
  const market = { venue: 'lighter', symbol: 'NVDA', id: 7, name: '', mark: 100, minBase: .01, minQuote: 10, priceDecimals: 3, sizeDecimals: 2, takerFeeBps: 0 };
  return {
    async waitForSend(id) {
      const end = performance.now() + 5_000;
      while (!sent.includes(id) && performance.now() < end) await nextTurn();
      assert.ok(sent.includes(id));
    },
    async place(id) {
      const started = performance.now();
      const item = await trader.place({ market, side: 'sell', qty: .5, limit: 100, reduceOnly: true, clientId: id }, () => new AbortController().signal);
      assert.equal(item.kind, 'done', JSON.stringify(item));
      assert.equal(item.filledQty, .5); assert.equal(item.confirmSource, lookups.includes(id) ? 'rest' : 'ws');
      confirmed.push(performance.now() - started);
    },
    check(expected) {
      assert.deepEqual(sent, expected);
      assert.deepEqual(signed.map(s => s.id), expected);
      assert.ok(signed.every(s => s.size === 50 && s.reduce === true), JSON.stringify(signed));
      assert.equal(stream.status().wsHits + lookups.length, expected.length);
      return { sent, totalFilled: expected.length * .5, waits, confirmed, lookups: lookups.length, wsWaits, waitBudgetMs };
    },
    close: () => stream.close(),
  };
}

// 两条 HL 腿在同一主事件循环签名和处理 ACK，比较每次传输一笔与合成一份订单数组。
export async function compareTransports(now) {
  const address = '0x' + 'ab'.repeat(20), key = { address, privateKey: '0x' + '11'.repeat(32) };
  const packets = [], rows = [], control = () => new AbortController().signal;
  let seq = 30_000, nonce = now();
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/exchange')) {
      packets.push(body.action.orders);
      await new Promise(resolve => setTimeout(resolve, 25));
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: body.action.orders.map(o => ({ filled: { totalSz: o.s, avgPx: '100' } })) } } });
    }
    if (body.type === 'perpDexs') return Response.json([null, { name: 'xyz' }, { name: 'io' }]);
    return agentResponse(body.type, address) ?? Response.json({ role: 'missing' });
  };
  const opts = { key, nextNonce: () => ++nonce, fetchImpl, now };
  const io = createEntropyTrader({ ...opts, dex: 'io' }), xyz = createEntropyTrader({ ...opts, dex: 'xyz' });
  const market = (venue, dex) => ({ venue, symbol: 'NVDA', coin: dex + ':NVDA', id: 2, sizeDecimals: 2, priceDecimals: 2, minBase: .01, minQuote: 10 });
  for (let i = 0; i < 4; i++) for (const mode of ['batch', 'parallel', 'sequential']) {
    const a = { market: market('xyz', 'xyz'), dex: 'xyz', side: 'sell', qty: .5, limit: 100, reduceOnly: true, clientId: ++seq };
    const b = { ...a, market: market('entropy', 'io'), dex: 'io', side: 'buy', clientId: ++seq };
    const start = performance.now(), previous = packets.length;
    let results;
    if (mode === 'batch') results = await io.placeBatch([a, b], control);
    else if (mode === 'parallel') results = await Promise.all([xyz.place(a, control), io.place(b, control)]);
    else results = [await xyz.place(a, control), await io.place(b, control)];
    const elapsed = performance.now() - start, frames = packets.slice(previous);
    assert.equal(frames.length, mode === 'batch' ? 1 : 2);
    assert.deepEqual(frames.flat().map(o => [o.c, o.a, o.r, Number(o.s)]).sort(), [
      [cloidOf(a.clientId), 110002, true, .5], [cloidOf(b.clientId), 120002, true, .5],
    ].sort());
    assert.ok(results.every(r => r.kind === 'done' && r.filledQty === .5));
    rows.push({ mode, ms: elapsed });
  }
  return rows;
}
