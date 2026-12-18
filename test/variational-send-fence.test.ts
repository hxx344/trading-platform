import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { OrderRequest } from '../src/connector.ts';
import type { AccountBinding } from '../src/contracts.ts';
import { createVariationalConnector } from '../src/live/variational.ts';
import { createVariationalSession, VARIATIONAL_SAVE_INTERVAL_MS } from '../src/monitor/variational-session.ts';
import type { VariationalFetcher } from '../src/vendor/variational-market.mjs';
import { fakeVariationalToken } from './monitor-fake.ts';

const wallet = '0x000000000000000000000000000000000000aBcD';
const request: OrderRequest = {
  clientOrderId: 'local-order', symbol: 'BTCUSDT', side: 'buy', positionSide: 'long',
  quantity: '2', type: 'limit', limitPrice: '100.5', timeInForce: 'ioc', reduceOnly: false,
};

async function fixture(t: TestContext, replies?: {
  quoteFailure?: Response; refusal?: Response; receipt?: Record<string, unknown>; history?: Record<string, unknown>;
  quantityStep?: string; minQty?: string; maxQty?: string;
  statsLookup?: Parameters<typeof createVariationalConnector>[0]['statsLookup'];
  statsFetch?: Parameters<typeof createVariationalConnector>[0]['statsFetch'];
}) {
  const dir = await mkdtemp(join(tmpdir(), 'tp-var-send-'));
  let now = Date.UTC(2026, 11, 4);
  const token = fakeVariationalToken(now + 3_600_000, 'initial', wallet);
  const renewed = fakeVariationalToken(now + 7_200_000, 'renewed', wallet);
  const quotes: Array<{ id: string; cookie: string | null; quantity: string }> = [];
  const orders: Array<{ cookie: string | null; wallet: string | null; body: unknown }> = [];
  let onQuote: (() => Promise<unknown>) | undefined;
  const fetcher: VariationalFetcher = async (url, init) => {
    const path = new URL(url).pathname;
    const headers = new Headers(init.headers);
    const cookie = headers.get('cookie');
    if (path === '/api/me') {
      assert.ok(cookie === `vr-token=${token}` || cookie === `vr-token=${renewed}`);
      return Response.json({ token: cookie.slice('vr-token='.length), address: wallet });
    }
    if (path === '/api/quotes/indicative') {
      if (replies?.quoteFailure) return replies.quoteFailure;
      const body = JSON.parse(String(init.body)) as { instrument: unknown; qty: string };
      const quoteId = `quote-${quotes.length + 1}`;
      quotes.push({ id: quoteId, cookie, quantity: body.qty });
      const afterQuote = onQuote;
      onQuote = undefined;
      await afterQuote?.();
      const sideLimits = {
        ...(replies?.quantityStep ? { min_qty_tick: replies.quantityStep } : {}),
        ...(replies?.minQty ? { min_qty: replies.minQty } : {}),
        ...(replies?.maxQty ? { max_qty: replies.maxQty } : {}),
      };
      const limits = Object.keys(sideLimits).length ? { bid: sideLimits, ask: sideLimits } : undefined;
      return Response.json({ quote_id: quoteId, instrument: body.instrument, qty: body.qty, bid: '99.95', ask: '100', mark_price: '99.97', timestamp: now, qty_limits: limits });
    }
    if (path === '/api/orders/new/market') {
      orders.push({ cookie, wallet: headers.get('vr-connected-address'), body: JSON.parse(String(init.body)) });
      return replies?.refusal ?? Response.json(replies?.receipt ?? { rfq_id: 'venue-order' });
    }
    if (path === '/api/orders/v2' && replies?.history) return Response.json({ result: [replies.history], total: 1 });
    throw new Error(`意外的替身接口 ${path}`);
  };
  const session = createVariationalSession({ dir, fetcher, now: () => now, log() {} });
  t.after(async () => {
    session.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await session.update({ token, revision: 0 });
  const initial = session.tradingCredentials()!;
  const binding: AccountBinding = {
    venue: 'variational', environment: 'mainnet', accountMode: 'one-way', accountId: wallet.toLowerCase(),
    credentialVersion: initial.credentialVersion,
  };
  const connector = createVariationalConnector({
    session, fetcher, now: () => now,
    statsLookup: replies?.statsLookup ?? (symbol => ({ symbol, contractType: 'perpetual', category: 'crypto', fundingIntervalS: 3600 })),
    ...(replies?.statsFetch ? { statsFetch: replies.statsFetch } : {}),
  });
  return {
    session, binding, token, renewed, quotes, orders,
    onNextQuote(change: () => Promise<unknown>) { onQuote = change; },
    save(newToken: string, llToken?: string) {
      now += VARIATIONAL_SAVE_INTERVAL_MS;
      return session.update({ token: newToken, llToken, revision: session.tradingView().revision });
    },
    place({ account = binding, beforeSend = () => {}, quantity = request.quantity, reduceOnly = request.reduceOnly }: { account?: AccountBinding; beforeSend?: () => void; quantity?: string; reduceOnly?: boolean } = {}) {
      return connector.place(account, { ...request, quantity, reduceOnly }, { signal: new AbortController().signal, beforeSend });
    },
    queryOrderId(remoteId: string) {
      return connector.query(binding, request, { signal: new AbortController().signal, remoteId, varOrderIdentity: { source: 'order_id', order_id: remoteId }, expectedAssetClass: 'crypto' });
    },
  };
}

test('Variational 账户与询价身份有效，按原报价和保护价发送一次', async t => {
  const h = await fixture(t);
  const report = await h.place();

  assert.equal(report.clientOrderId, request.clientOrderId);
  assert.equal(report.remoteId, 'venue-order');
  assert.deepEqual(h.quotes, [{ id: 'quote-1', cookie: `vr-token=${h.token}`, quantity: '2' }]);
  assert.deepEqual(h.orders, [{
    cookie: `vr-token=${h.token}`, wallet,
    body: { quote_id: 'quote-1', side: 'buy', max_slippage: 0.005, is_reduce_only: false },
  }]);
});

test('Variational 仅明确滑点拒单带价格标记，其他拒单和网关故障不推断为价格问题', async t => {
  for (const [status, message, kind, reason] of [
    [400, 'Max slippage exceeded', 'rejected', 'price_moved'],
    [422, 'Insufficient margin', 'rejected', undefined],
    [422, 'Max slippage exceeded or invalid account', 'rejected', undefined],
    [502, 'Max slippage exceeded', 'uncertain', undefined],
  ] as const) {
    const h = await fixture(t, { refusal: Response.json({ message }, { status }) });
    await assert.rejects(h.place(), (error: { kind?: string; reasonCode?: string }) =>
      error.kind === kind && error.reasonCode === reason);
    assert.equal(h.orders.length, 1);
  }
  for (const fields of [{ rfq_id: 'abc', filled_qty: '1' }, { status_code: 200 }]) {
    const conflict = await fixture(t, { refusal: Response.json({ message: 'Max slippage exceeded', ...fields }, { status: 422 }) });
    await assert.rejects(conflict.place(), { kind: 'uncertain' });
  }
});

test('Variational 临发询价 502 确认未发，鉴权错误不可按断流继续', async t => {
  for (const status of [502, 401]) {
    const h = await fixture(t, { quoteFailure: Response.json({}, { status, headers: { 'x-omni-auth': 'r' } }) });
    await assert.rejects(h.place(), (error: { kind?: string; reasonCode?: string }) =>
      error.kind === 'not-sent' && error.reasonCode === (status === 502 ? 'quote_unavailable' : undefined));
    assert.equal(h.orders.length, 0);
  }
});

test('Variational 会话移除后，保留的账户绑定无法发送已询价委托', async t => {
  const h = await fixture(t);
  h.onNextQuote(() => h.session.remove({ revision: h.session.tradingView().revision }));

  await assert.rejects(h.place(), { kind: 'not-sent', message: /当前会话/ });
  assert.equal(h.session.tradingCredentials(), null);
  assert.equal(h.quotes.length, 1);
  assert.equal(h.orders.length, 0);
});

test('Variational 的 RFQ 传输精度不能改变实际下单量', async t => {
  const h = await fixture(t, { quantityStep: '0.000000001' });
  for (const quantity of ['1.000000001', '1000000000000']) {
    await assert.rejects(h.place({ quantity }), { kind: 'not-sent', message: /询价数量/ });
  }
  assert.deepEqual([h.quotes.length, h.orders.length], [0, 0]);
  const accepted = await h.place({ quantity: '1.0000000100' });
  assert.equal(h.quotes[0]?.quantity, '1.00000001');
  assert.equal(accepted.remoteId, 'venue-order');
  assert.equal(h.orders.length, 1);
});

test('Variational 保留仅有的受理编号，冲突的即时成交证据等待原号确认', async t => {
  const valid = { order_id: 'original-order', underlying: 'BTC', settlement_asset: 'USDC',
    side: 'buy', qty: '2', filled_qty: '2', execution_price: '100', status: 'filled' };
  for (const receipt of [{ order_id: 'original-order' }, { ...valid, settlement_asset: 'USDT', instrument: { settlement_asset: 'USDC' } }]) {
    const h = await fixture(t, { receipt, history: { ...valid, rfq_id: 'separate-rfq' } });
    const ack = await h.place();
    assert.deepEqual([ack.remoteId, ack.status, ack.terminal, ack.filledQuantity], ['original-order', 'acknowledged', false, '0']);
    const result = await h.queryOrderId(ack.remoteId);
    assert.deepEqual([result?.remoteId, result?.status, result?.filledQuantity], ['original-order', 'filled', '2']);
    assert.equal(h.orders.length, 1);
  }
});

test('Variational 账户绑定版本不一致时拒绝发送', async t => {
  const h = await fixture(t);
  const account = { ...h.binding, credentialVersion: h.binding.credentialVersion + 1 };

  await assert.rejects(h.place({ account }), { kind: 'not-sent', message: /当前会话/ });
  assert.equal(h.orders.length, 0);
});

test('Variational 即时回执和原号查单以一致的累计数量证明成交', async t => {
  const base = { order_id: 'quantity-evidence', underlying: 'BTC', side: 'buy', qty: '2' };
  const replies = { receipt: { ...base } as Record<string, unknown>, history: { ...base } as Record<string, unknown> };
  const h = await fixture(t, replies);
  const bad: Record<string, unknown>[] = [];
  for (const status of ['cancelled', 'canceled', 'expired', 'partially_filled', 'new', 'failed']) {
    for (const fields of [{}, { filled_qty: null }, { filled_qty: '' }, { filled_qty: 'bad' }, { filled_qty: '-1' }, { filled_qty: -1 }]) bad.push({ status, ...fields });
  }
  bad.push(
    { status: 'partially-filled', filled_qty: '0' }, { status: 'partially_filled', filled_qty: '2', execution_price: '100' },
    { status: 'expired', filled_qty: '0', executed_qty: '1' }, { status: 'cancelled', filled_qty: '1' },
    { status: 'filled', qty: undefined, execution_price: '100' }, { status: 'filled', filled_qty: '', execution_price: '100' },
    { status: 'filled', quantity: '1', execution_price: '100' }, { status: 'canceled', filled_qty: '0', execution_price: '100' },
    { status: 'rejected', filled_qty: '1', execution_price: '100' },
    // Only a raw `rejected` with no amount field at all is zero; damaged amounts and fill prices stay fail-closed.
    { status: 'rejected', filled_qty: null }, { status: 'rejected', filled_qty: '' }, { status: 'rejected', executed_qty: 'bad' },
    { status: 'rejected', execution_price: '100' }, { status: 'rejected', avg_price: '100', price: '100' },
    { status: 'cleared' }, { status: 'cleared', price: '' }, { status: 'cleared', price: null },
    { status: 'cleared', price: '0' }, { status: 'cleared', price: 0 }, { status: 'cleared', price: '-1' },
    { status: 'cleared', price: 'bad' }, { status: 'cleared', qty: undefined, price: '100' },
    { status: 'cleared', execution_price: '', price: '100' }, { status: 'cleared', execution_price: '0', price: '100' },
    { status: 'cleared', execution_price: 'bad', price: '100' }, { status: 'cleared', avg_price: '', price: '100' },
    { status: 'cleared', fill_price: 'bad', price: '100' },
  );
  for (const evidence of bad) {
    replies.receipt = replies.history = { ...base, ...evidence };
    const ack = await h.place();
    assert.deepEqual([ack.remoteId, ack.status, ack.terminal], [base.order_id, 'acknowledged', false], JSON.stringify(evidence));
    await assert.rejects(h.queryOrderId(base.order_id), { kind: 'read-failed' });
  }
  for (const [row, filled, avgPrice, terminal] of [
    [{ status: 'canceled', filled_qty: '0' }, '0', null, true],
    [{ status: 'canceled', filled_qty: '0', price: '100' }, '0', null, true],
    [{ status: 'expired', filledQty: 0 }, '0', null, true],
    [{ status: 'rejected', filled_qty: '0' }, '0', null, true],
    [{ status: 'cancelled', filled_qty: '0.5', filledQty: 0.5, execution_price: '100' }, '0.5', '100', true],
    [{ status: 'partially_filled', executed_qty: '0.5', avg_price: '100' }, '0.5', '100', false],
    [{ status: 'cleared', execution_price: '100' }, '2', '100', true],
    [{ status: 'cleared', price: '100' }, '2', '100', true],
    [{ status: 'filled', price: '100' }, '2', '100', true],
    [{ status: 'settled', price: '100' }, '2', '100', true],
    [{ status: 'cleared', execution_price: null, price: '100' }, '2', '100', true],
    [{ status: 'cleared', execution_price: '101', price: '100' }, '2', '101', true],
  ] as const) {
    replies.receipt = replies.history = { ...base, ...row };
    for (const result of [await h.place(), await h.queryOrderId(base.order_id)]) {
      assert.deepEqual([result?.remoteId, result?.filledQuantity, result?.averagePrice, result?.terminal], [base.order_id, filled, avgPrice, terminal]);
    }
  }
  // Omni rows never carry a cumulative amount. A "Max slippage exceeded" rejection read from history is zero;
  // the same shape in a send receipt has no real sample and only keeps the order id for the history lookup.
  for (const row of [{ status: 'rejected' }, { status: 'rejected', reject_reason: 'Insufficient margin' },
    { status: 'REJECTED', price: '100', reject_reason: 'Max slippage exceeded' }]) {
    replies.receipt = replies.history = { ...base, ...row };
    const ack = await h.place();
    assert.deepEqual([ack.remoteId, ack.status, ack.terminal, ack.filledQuantity], [base.order_id, 'acknowledged', false, '0'], JSON.stringify(row));
    const result = await h.queryOrderId(base.order_id);
    assert.deepEqual([result?.status, result?.filledQuantity, result?.averagePrice, result?.terminal], ['rejected', '0', null, true], JSON.stringify(row));
    assert.equal(result?.reasonCode, row.reject_reason === 'Max slippage exceeded' ? 'price_moved' : undefined);
  }
});

test('Variational 在现有发送守卫之后核对会话可用性', async t => {
  const h = await fixture(t);
  await assert.rejects(h.place({ beforeSend() {
    h.session.report(h.session.tradingView().revision, 'rejected');
  } }), { kind: 'not-sent', message: /当前会话/ });
  assert.equal(h.quotes.length, 1);
  assert.equal(h.orders.length, 0);
});

test('Variational 同钱包续期换发交易 token 后，原绑定可用新报价发送', async t => {
  const h = await fixture(t);
  h.onNextQuote(() => h.save(h.renewed));

  await assert.rejects(h.place(), { kind: 'not-sent', message: /当前会话/ });
  assert.equal(h.session.tradingCredentials()?.credentialVersion, h.binding.credentialVersion);
  assert.equal(h.quotes.length, 1);
  assert.equal(h.orders.length, 0);

  await h.place();
  assert.deepEqual(h.quotes[1], { id: 'quote-2', cookie: `vr-token=${h.renewed}`, quantity: '2' });
  assert.deepEqual(h.orders, [{
    cookie: `vr-token=${h.renewed}`, wallet,
    body: { quote_id: 'quote-2', side: 'buy', max_slippage: 0.005, is_reduce_only: false },
  }]);
});

test('Variational 只修改自动续期凭据时，原交易 token 的询价仍可用', async t => {
  const h = await fixture(t);
  h.onNextQuote(() => h.save(h.token, 'synthetic-long-lived-token'));

  await h.place();
  assert.equal(h.session.tradingView().revision, 2);
  assert.equal(h.quotes.length, 1);
  assert.equal(h.orders.length, 1);
});

test('Variational 临发动态数量上下限与开仓统计临时失败带可重试标记，步长和明确不可交易合约保持严格', async t => {
  for (const opts of [{ minQty: '3', maxQty: '10' }, { minQty: '0.1', maxQty: '1' }]) {
    const h = await fixture(t, opts);
    await assert.rejects(h.place({ quantity: '2' }), (error: { kind?: string; reasonCode?: string }) =>
      error.kind === 'not-sent' && error.reasonCode === 'pre_send_transient');
    assert.equal(h.orders.length, 0);
  }
  const statsDown = await fixture(t, {
    statsLookup: () => null,
    statsFetch: async () => new Response('upstream error', { status: 503 }),
  });
  await assert.rejects(statsDown.place({ reduceOnly: false }), (error: { kind?: string; reasonCode?: string }) =>
    error.kind === 'not-sent' && error.reasonCode === 'pre_send_transient');
  assert.equal(statsDown.orders.length, 0);

  const stepChanged = await fixture(t, { quantityStep: '0.5' });
  await assert.rejects(stepChanged.place({ quantity: '2.1' }), (error: { kind?: string; reasonCode?: string }) =>
    error.kind === 'not-sent' && error.reasonCode === undefined);
  assert.equal(stepChanged.orders.length, 0);

  for (const reduceOnly of [false, true]) {
    const nonPerp = await fixture(t, {
      statsLookup: symbol => ({ symbol, contractType: 'spot', category: 'crypto', fundingIntervalS: 3600 }),
    });
    await assert.rejects(nonPerp.place({ reduceOnly }), (error: { kind?: string; reasonCode?: string }) =>
      error.kind === 'not-sent' && error.reasonCode === undefined);
    assert.equal(nonPerp.orders.length, 0);
  }
});
