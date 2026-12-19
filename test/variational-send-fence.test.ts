import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { VarTerminalConflict, VenueError, type OrderRequest } from '../src/connector.ts';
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

test('Variational 仅缺少成交明细时降级为 acknowledged 保号，身份矛盾（含缺 status）直接 uncertain（P1-11）', async t => {
  const valid = { order_id: 'original-order', underlying: 'BTC', settlement_asset: 'USDC',
    side: 'buy', qty: '2', filled_qty: '2', execution_price: '100', status: 'filled' };
  const clean = await fixture(t, { receipt: { order_id: 'original-order' }, history: { ...valid, rfq_id: 'separate-rfq' } });
  const ack = await clean.place();
  assert.deepEqual([ack.remoteId, ack.status, ack.terminal, ack.filledQuantity], ['original-order', 'acknowledged', false, '0']);
  const result = await clean.queryOrderId(ack.remoteId);
  assert.deepEqual([result?.remoteId, result?.status, result?.filledQuantity], ['original-order', 'filled', '2']);
  assert.equal(clean.orders.length, 1);

  for (const badReceipt of [
    { ...valid, settlement_asset: 'USDT', instrument: { settlement_asset: 'USDC' } },
    { ...valid, side: 'sell' },
    { ...valid, underlying: 'ETH' },
    { ...valid, qty: '1' },
    { order_id: 'original-order', side: 'sell' },
    { order_id: 'original-order', underlying: 'ETH' },
    { order_id: 'original-order', settlement_asset: 'USDT' },
    { order_id: 'original-order', status: 123 },
  ]) {
    const h = await fixture(t, { receipt: badReceipt, history: { ...valid, rfq_id: 'separate-rfq' } });
    await assert.rejects(h.place(), { kind: 'uncertain' }, JSON.stringify(badReceipt));
  }
});

test('Variational 账户绑定版本不一致时拒绝发送', async t => {
  const h = await fixture(t);
  const account = { ...h.binding, credentialVersion: h.binding.credentialVersion + 1 };

  await assert.rejects(h.place({ account }), { kind: 'not-sent', message: /当前会话/ });
  assert.equal(h.orders.length, 0);
});

test('Variational 即时回执和原号查单以一致的累计数量证明成交（P1-11 仅缺成交明细降级，矛盾回执抛 uncertain）', async t => {
  const base = { order_id: 'quantity-evidence', underlying: 'BTC', side: 'buy', qty: '2' };
  const replies = { receipt: { ...base } as Record<string, unknown>, history: { ...base } as Record<string, unknown> };
  const h = await fixture(t, replies);
  const missingDetails: Record<string, unknown>[] = [
    ...['cancelled', 'canceled', 'expired', 'partially_filled', 'new', 'failed'].map(status => ({ status })),
    { status: 'cancelled', filled_qty: '1' },
    { status: 'filled', qty: undefined, execution_price: '100' },
    { status: 'cleared', qty: undefined, price: '100' },
    { status: 'cleared' },
    { status: 'cleared', price: null },
  ];
  for (const evidence of missingDetails) {
    replies.receipt = replies.history = { ...base, ...evidence };
    const ack = await h.place();
    assert.deepEqual([ack.remoteId, ack.status, ack.terminal], [base.order_id, 'acknowledged', false], JSON.stringify(evidence));
    await assert.rejects(h.queryOrderId(base.order_id), { kind: 'read-failed' });
  }
  const contradictions: Record<string, unknown>[] = [];
  for (const status of ['cancelled', 'canceled', 'expired', 'partially_filled', 'new', 'failed']) {
    for (const fields of [{ filled_qty: null }, { filled_qty: '' }, { filled_qty: 'bad' }, { filled_qty: '-1' }, { filled_qty: -1 }]) contradictions.push({ status, ...fields });
  }
  contradictions.push(
    { status: 'partially-filled', filled_qty: '0' }, { status: 'partially_filled', filled_qty: '2', execution_price: '100' },
    { status: 'expired', filled_qty: '0', executed_qty: '1' },
    { status: 'filled', filled_qty: '', execution_price: '100' },
    { status: 'filled', quantity: '1', execution_price: '100' }, { status: 'canceled', filled_qty: '0', execution_price: '100' },
    { status: 'rejected', filled_qty: '1', execution_price: '100' },
    // Only a raw `rejected` with no amount field at all is zero; damaged amounts and fill prices stay fail-closed.
    { status: 'rejected', filled_qty: null }, { status: 'rejected', filled_qty: '' }, { status: 'rejected', executed_qty: 'bad' },
    { status: 'rejected', execution_price: '100' }, { status: 'rejected', avg_price: '100', price: '100' },
    { status: 'cleared', price: '' },
    { status: 'cleared', price: '0' }, { status: 'cleared', price: 0 }, { status: 'cleared', price: '-1' },
    { status: 'cleared', price: 'bad' },
    { status: 'cleared', execution_price: '', price: '100' }, { status: 'cleared', execution_price: '0', price: '100' },
    { status: 'cleared', execution_price: 'bad', price: '100' }, { status: 'cleared', avg_price: '', price: '100' },
    { status: 'cleared', fill_price: 'bad', price: '100' },
  );
  for (const evidence of contradictions) {
    replies.receipt = replies.history = { ...base, ...evidence };
    await assert.rejects(h.place(), { kind: 'uncertain' }, JSON.stringify(evidence));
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

test('Variational P0-2：存在 varPersistedFill / disputed / increasedTerminal 时矛盾终态必抛 VarTerminalConflict', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tp-var-p0-2-'));
  const now = Date.UTC(2026, 11, 4);
  const token = fakeVariationalToken(now + 3_600_000, 'p0-2', wallet);
  let historyFn: (q: URLSearchParams) => unknown = () => ({ orders: [], total: 0 });
  const fetcher: VariationalFetcher = async url => {
    const u = new URL(url);
    if (u.pathname === '/api/me') return Response.json({ token, address: wallet });
    if (u.pathname === '/api/orders/v2') return Response.json(historyFn(u.searchParams));
    throw new Error(`unexpected ${u.pathname}`);
  };
  const session = createVariationalSession({ dir, fetcher, now: () => now, log() {} });
  t.after(async () => { session.stop(); await rm(dir, { recursive: true, force: true }); });
  await session.update({ token, revision: 0 });
  const creds = session.tradingCredentials()!;
  const binding: AccountBinding = {
    venue: 'variational', environment: 'mainnet', accountMode: 'one-way', accountId: wallet.toLowerCase(),
    credentialVersion: creds.credentialVersion,
  };
  const connector = createVariationalConnector({
    session, fetcher, now: () => now,
    statsLookup: symbol => ({ symbol, contractType: 'perpetual', category: 'crypto', fundingIntervalS: 3600 }),
  });

  const baseRow = {
    order_id: 'ord-p02', underlying: 'BTC', settlement_asset: 'USDC', instrument_type: 'perpetual_future',
    side: 'buy', qty: '2', status: 'canceled', filled_qty: '1', execution_price: '100', updated_at: now,
  };
  const bad = { order_id: Number.MAX_SAFE_INTEGER + 1, status: 'cleared' };

  // 1) varPersistedFill=1@100，首源返回 1@100 终态，次源返回低量终态 0.5@100 -> 必抛 VarTerminalConflict
  historyFn = q => q.has('order_id')
    ? { orders: [baseRow], total: 1 }
    : { orders: [{ ...baseRow, filled_qty: '0.5' }], total: 1 };
  await assert.rejects(
    connector.query(binding, request, {
      signal: new AbortController().signal, remoteId: 'ord-p02',
      varOrderIdentity: { source: 'order_id', order_id: 'ord-p02' },
      varPersistedFill: { filledQuantity: '1', averagePrice: '100' },
      expectedAssetClass: 'crypto',
    }),
    err => err instanceof VarTerminalConflict && err.highestFill === '1',
  );

  // 2) varPersistedFill=1@100，首源返回 1@100 终态，次源返回同量异价终态 1@99 -> 必抛 VarTerminalConflict
  historyFn = q => q.has('order_id')
    ? { orders: [baseRow], total: 1 }
    : { orders: [{ ...baseRow, execution_price: '99' }], total: 1 };
  await assert.rejects(
    connector.query(binding, request, {
      signal: new AbortController().signal, remoteId: 'ord-p02',
      varOrderIdentity: { source: 'order_id', order_id: 'ord-p02' },
      varPersistedFill: { filledQuantity: '1', averagePrice: '100' },
      expectedAssetClass: 'crypto',
    }),
    err => err instanceof VarTerminalConflict && err.highestFill === '1',
  );

  // 3) varDisputedFill='1.5'，前两源一致 1.5@100，第三源（underlying）返回低量 1@100 -> 必抛 VarTerminalConflict
  const disputedRow = { ...baseRow, rfq_id: 'rfq-p02', filled_qty: '1.5' };
  historyFn = q => (q.has('order_id') || q.has('rfq_id'))
    ? { orders: [disputedRow], total: 1 }
    : { orders: [{ ...disputedRow, filled_qty: '1' }], total: 1 };
  await assert.rejects(
    connector.query(binding, request, {
      signal: new AbortController().signal, remoteId: 'ord-p02',
      varOrderIdentity: { source: 'order_id', order_id: 'ord-p02', rfq_id: 'rfq-p02' },
      varPersistedFill: { filledQuantity: '1.5', averagePrice: '100' },
      varDisputedFill: '1.5',
      expectedAssetClass: 'crypto',
    }),
    err => err instanceof VarTerminalConflict && err.highestFill === '1.5',
  );

  // 4) increasedTerminal 同量异价：varPersistedFill=1@100，首源坏页 1.5@100，次源 1.5@98 -> 必抛 VarTerminalConflict
  historyFn = q => q.has('order_id')
    ? { orders: [{ ...baseRow, filled_qty: '1.5' }, bad], total: 2 }
    : { orders: [{ ...baseRow, filled_qty: '1.5', execution_price: '98' }], total: 1 };
  await assert.rejects(
    connector.query(binding, request, {
      signal: new AbortController().signal, remoteId: 'ord-p02',
      varOrderIdentity: { source: 'order_id', order_id: 'ord-p02' },
      varPersistedFill: { filledQuantity: '1', averagePrice: '100' },
      expectedAssetClass: 'crypto',
    }),
    err => err instanceof VarTerminalConflict && err.highestFill === '1.5',
  );
});

test('Variational P1-12/P1-13：发单前中止返 not-sent 不标 unavailable；account 取入口时间、返前复检 token、place 推进序号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tp-var-p1-12-13-'));
  let now = Date.UTC(2026, 11, 4);
  const token = fakeVariationalToken(now + 3_600_000, 'p1-12', wallet);
  const renewed = fakeVariationalToken(now + 7_200_000, 'p1-12-new', wallet);
  let onOrdersCall: (() => Promise<void> | void) | null = null;
  let holdPlace: Promise<void> | null = null;
  let orderPosts = 0;

  const fetcher: VariationalFetcher = async (url, init) => {
    const u = new URL(url);
    const cookie = new Headers(init.headers).get('cookie');
    if (u.pathname === '/api/me') return Response.json({ token: cookie!.slice('vr-token='.length), address: wallet });
    if (u.pathname === '/api/quotes/indicative') {
      const body = JSON.parse(String(init.body)) as { instrument: unknown; qty: string };
      return Response.json({ quote_id: 'q-p1', instrument: body.instrument, qty: body.qty, bid: '99.95', ask: '100', mark_price: '99.97', timestamp: now });
    }
    if (u.pathname === '/api/orders/new/market') {
      orderPosts++;
      if (holdPlace) await holdPlace;
      if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return Response.json({ rfq_id: 'rfq-p1' });
    }
    if (u.pathname === '/api/orders/v2') {
      await onOrdersCall?.();
      now += 15_000;
      return Response.json({ result: [], total: 0 });
    }
    if (u.pathname === '/api/positions') return Response.json([]);
    throw new Error(`unexpected ${u.pathname}`);
  };

  const session = createVariationalSession({ dir, fetcher, now: () => now, log() {} });
  t.after(async () => { session.stop(); await rm(dir, { recursive: true, force: true }); });
  await session.update({ token, revision: 0 });
  const initial = session.tradingCredentials()!;
  const binding: AccountBinding = {
    venue: 'variational', environment: 'mainnet', accountMode: 'one-way', accountId: wallet.toLowerCase(),
    credentialVersion: initial.credentialVersion,
  };
  const connector = createVariationalConnector({
    session, fetcher, now: () => now,
    statsLookup: symbol => ({ symbol, contractType: 'perpetual', category: 'crypto', fundingIntervalS: 3600 }),
  });

  // P1-12a: 已中止的 signal 在 beforeSend 前即返 not-sent，不调 beforeSend 且会话保持 ready
  let beforeSendCalls = 0;
  const abortedAc = new AbortController();
  abortedAc.abort();
  await assert.rejects(
    connector.place(binding, request, { signal: abortedAc.signal, beforeSend: () => { beforeSendCalls++; } }),
    err => err instanceof VenueError && err.kind === 'not-sent',
  );
  assert.equal(beforeSendCalls, 0);
  assert.equal(orderPosts, 0);
  assert.equal(session.tradingView().status, 'ready');

  // P1-12b: 写请求已发出后调用方主动中止 -> uncertain，但不得将共享会话标为 unavailable
  const inflightAc = new AbortController();
  let unblockPlace!: () => void;
  holdPlace = new Promise<void>(resolve => { unblockPlace = resolve; });
  const inflight = connector.place(binding, request, { signal: inflightAc.signal, beforeSend: () => {} });
  await new Promise(resolve => setTimeout(resolve, 20));
  inflightAc.abort();
  unblockPlace();
  await assert.rejects(inflight, err => err instanceof VenueError && err.kind === 'uncertain');
  assert.equal(session.tradingView().status, 'ready');
  holdPlace = null;

  // P1-13a: account() 以入口时刻作 receivedAt（分页耗时 15s 不得后推 receivedAt）
  const entryAt = now;
  const snap = await connector.account(binding, ['BTCUSDT'], { signal: new AbortController().signal });
  assert.equal(snap.receivedAt, entryAt);
  assert.ok(now > entryAt);

  // P1-13b: place() 推进 accountSequence，令更早开始的重叠 account() 读取失效
  let finishAcct!: () => void;
  let acctEntered!: () => void;
  const acctReady = new Promise<void>(resolve => { acctEntered = resolve; });
  onOrdersCall = async () => {
    acctEntered();
    await new Promise<void>(resolve => { finishAcct = resolve; });
  };
  const slowAcct = connector.account(binding, ['BTCUSDT'], { signal: new AbortController().signal });
  await acctReady;
  const placed = await connector.place(binding, request, { signal: new AbortController().signal, beforeSend: () => {} });
  assert.equal(placed.remoteId, 'rfq-p1');
  finishAcct();
  await assert.rejects(slowAcct, err => err instanceof VenueError && err.kind === 'read-failed' && /更新/.test(err.message));

  // P1-13c: account() 分页期间磁盘/会话 token 更换或移除 -> 返回前复检拒绝，不标 ready
  onOrdersCall = async () => {
    now += VARIATIONAL_SAVE_INTERVAL_MS;
    await session.update({ token: renewed, revision: session.tradingView().revision });
  };
  await assert.rejects(
    connector.account(binding, ['BTCUSDT'], { signal: new AbortController().signal }),
    err => err instanceof VenueError && err.kind === 'read-failed' && /已变更/.test(err.message),
  );
});

test('Variational P0-1/P0-2/P2-10：非滑点 400/422 夹带订单字段归 uncertain，坏页矛盾终态与 regressedTerminal 必抛 VarTerminalConflict，非法标的 query 抛 read-failed', async t => {
  // 1) P0-1: 400/422 非滑点拒单若夹带 order_id / rfq_id / filled_qty -> uncertain；纯 { error } -> rejected
  for (const payload of [
    { error: 'insufficient margin', order_id: 'ord-leak-1' },
    { error: 'insufficient margin', rfq_id: 'rfq-leak-1' },
    { message: 'bad request', filled_qty: '0.5' },
  ]) {
    const h = await fixture(t, { refusal: Response.json(payload, { status: 400 }) });
    await assert.rejects(h.place(), (err: unknown) => err instanceof VenueError && err.kind === 'uncertain', JSON.stringify(payload));
  }
  const cleanRefusal = await fixture(t, { refusal: Response.json({ error: 'insufficient margin' }, { status: 400 }) });
  await assert.rejects(cleanRefusal.place(), (err: unknown) => err instanceof VenueError && err.kind === 'rejected');

  // 2) P0-2 + P2-10: 情形 A/B/C（同页无关坏行 + 跨滤镜矛盾终态 / regressedTerminal / unfinished 不得静默返 lowerBound）
  const dir = await mkdtemp(join(tmpdir(), 'tp-var-p0-2-all-'));
  const now = Date.UTC(2026, 11, 4);
  const token = fakeVariationalToken(now + 3_600_000, 'p0-2-all', wallet);
  let historyFn: (q: URLSearchParams) => unknown = () => ({ orders: [], total: 0 });
  const fetcher: VariationalFetcher = async url => {
    const u = new URL(url);
    if (u.pathname === '/api/me') return Response.json({ token, address: wallet });
    if (u.pathname === '/api/orders/v2') return Response.json(historyFn(u.searchParams));
    throw new Error(`unexpected ${u.pathname}`);
  };
  const session = createVariationalSession({ dir, fetcher, now: () => now, log() {} });
  t.after(async () => { session.stop(); await rm(dir, { recursive: true, force: true }); });
  await session.update({ token, revision: 0 });
  const creds = session.tradingCredentials()!;
  const binding: AccountBinding = {
    venue: 'variational', environment: 'mainnet', accountMode: 'one-way', accountId: wallet.toLowerCase(),
    credentialVersion: creds.credentialVersion,
  };
  const connector = createVariationalConnector({
    session, fetcher, now: () => now,
    statsLookup: symbol => ({ symbol, contractType: 'perpetual', category: 'crypto', fundingIntervalS: 3600 }),
  });

  // P2-10: 非法标的名 query 必须抛 VenueError('read-failed')，不得静默返回 null
  await assert.rejects(
    connector.query(binding, { ...request, symbol: 'INVALID_SYM' }, { signal: new AbortController().signal, remoteId: 'ord-x' }),
    err => err instanceof VenueError && err.kind === 'read-failed',
  );

  const row = {
    order_id: 'ord-abc', rfq_id: 'rfq-abc', underlying: 'BTC', settlement_asset: 'USDC', instrument_type: 'perpetual_future',
    side: 'buy', qty: '2', status: 'canceled', filled_qty: '1', execution_price: '100', updated_at: now,
  };
  const bad = { order_id: Number.MAX_SAFE_INTEGER + 1, status: 'cleared' };

  // 情形 A: 无 varPersistedFill，order_id 坏页读到终态 1@100，rfq_id 读到 0.5@100 -> 必抛 VarTerminalConflict
  historyFn = q => q.has('order_id')
    ? { orders: [row, bad], total: 2 }
    : { orders: [{ ...row, filled_qty: '0.5' }], total: 1 };
  await assert.rejects(
    connector.query(binding, request, {
      signal: new AbortController().signal, remoteId: 'ord-abc',
      varOrderIdentity: { source: 'order_id', order_id: 'ord-abc', rfq_id: 'rfq-abc' },
      expectedAssetClass: 'crypto',
    }),
    err => err instanceof VarTerminalConflict && err.highestFill === '1',
  );

  // 情形 B: 无 varPersistedFill，order_id 坏页读到终态 1@100，underlying 读到终态 1.5@100 -> 必抛 VarTerminalConflict（不再静默按后源结案）
  historyFn = q => q.has('order_id')
    ? { orders: [row, bad], total: 2 }
    : { orders: [{ ...row, filled_qty: '1.5' }], total: 1 };
  await assert.rejects(
    connector.query(binding, request, {
      signal: new AbortController().signal, remoteId: 'ord-abc',
      varOrderIdentity: { source: 'order_id', order_id: 'ord-abc' },
      expectedAssetClass: 'crypto',
    }),
    err => err instanceof VarTerminalConflict && err.highestFill === '1.5',
  );

  // 情形 C: 存在 varPersistedFill=1@100，order_id 返回回退终态 0.5@100（regressedTerminal），次源坏页返回 1@100 -> 移除 && !damaged 后必抛 VarTerminalConflict
  historyFn = q => q.has('order_id')
    ? { orders: [{ ...row, filled_qty: '0.5' }], total: 1 }
    : { orders: [row, bad], total: 2 };
  await assert.rejects(
    connector.query(binding, request, {
      signal: new AbortController().signal, remoteId: 'ord-abc',
      varOrderIdentity: { source: 'order_id', order_id: 'ord-abc' },
      varPersistedFill: { filledQuantity: '1', averagePrice: '100' },
      expectedAssetClass: 'crypto',
    }),
    err => err instanceof VarTerminalConflict && err.highestFill === '1',
  );

  // 情形 D: 存在 varPersistedFill=1@100，order_id 坏页返回回退终态 0.5@100 且次源查空 -> 必报错绝不静默返回 lowerBound
  historyFn = q => q.has('order_id')
    ? { orders: [{ ...row, filled_qty: '0.5' }, bad], total: 2 }
    : { orders: [], total: 0 };
  await assert.rejects(
    connector.query(binding, request, {
      signal: new AbortController().signal, remoteId: 'ord-abc',
      varOrderIdentity: { source: 'order_id', order_id: 'ord-abc' },
      varPersistedFill: { filledQuantity: '1', averagePrice: '100' },
      expectedAssetClass: 'crypto',
    }),
    err => err instanceof VenueError && err.kind === 'read-failed' && /累计成交回退/.test(err.message),
  );
});
