// 使用正式 Lighter 交易器、私有流、签名前数量核对与终态解析。目录、签名、传输皆在内存。
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { LighterPrivateStream } from '../src/varlighter/lighter-private.ts';
import { createLighterTrader } from '../src/varlighter/orders.ts';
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
