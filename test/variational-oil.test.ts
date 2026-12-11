// Variational 原油四腿（docs/oil.md 14.2）：仅放行 BZUSDT / CLUSDT 的 commodity 规格、询价（无回退）、
// 委托/活动委托/持仓核对与 reduceOnly 退出，同时保证原生加密/股票路径及非 BZ/CL commodity 跳过语义不变。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { VenueError, type OrderRequest, type VenueConnector } from '../src/connector.ts';
import { ContractError, isBookSymbol, isOrderSymbol, parseFourLegIntent, parsePairIntent, type AccountBinding } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { createVariationalConnector, type VariationalStatsEntry } from '../src/live/variational.ts';
import { createVariationalSession } from '../src/monitor/variational-session.ts';
import { SIM_BINDINGS, createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import type { VariationalFetcher } from '../src/vendor/variational-market.mjs';
import { fakeVariationalToken } from './monitor-fake.ts';

const wallet = '0x000000000000000000000000000000000000aBcD';
const code = (expected: string) => (error: unknown) => error instanceof ContractError && error.code === expected;

async function setupVarOil(t: TestContext, opts?: {
  statsStatus?: number;
  statsEntries?: Map<string, VariationalStatsEntry>;
  useStatsFetch?: boolean;
  onIndicative?: (body: { instrument: unknown; qty: string }, count: number) => Response | void;
  onOrder?: (body: Record<string, unknown>) => Response | void;
  historyRows?: Record<string, unknown>[];
  positions?: unknown[];
}) {
  const dir = await mkdtemp(join(tmpdir(), 'tp-var-oil-'));
  const now = Date.UTC(2026, 11, 11, 8, 0, 0);
  const token = fakeVariationalToken(now + 3_600_000, 'oil-test', wallet);
  const indicativeBodies: Array<{ instrument: unknown; qty: string }> = [];
  const orderBodies: Array<Record<string, unknown>> = [];

  const fetcher: VariationalFetcher = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/api/me') return Response.json({ token, address: wallet });
    if (path === '/api/quotes/indicative') {
      const body = JSON.parse(String(init.body)) as { instrument: unknown; qty: string };
      indicativeBodies.push(body);
      const custom = opts?.onIndicative?.(body, indicativeBodies.length);
      if (custom) return custom;
      return Response.json({
        quote_id: `q-${indicativeBodies.length}`,
        instrument: body.instrument,
        qty: body.qty,
        bid: '74.10',
        ask: '74.16',
        mark_price: '74.13',
        timestamp: now,
        qty_limits: {
          bid: { min_qty: '0.1', max_qty: '500', min_qty_tick: '0.1' },
          ask: { min_qty: '0.1', max_qty: '500', min_qty_tick: '0.1' },
        },
      });
    }
    if (path === '/api/orders/new/market') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      orderBodies.push(body);
      const custom = opts?.onOrder?.(body);
      if (custom) return custom;
      return Response.json({ rfq_id: 'oil-rfq-1' });
    }
    if (path === '/api/orders/v2') {
      const rows = opts?.historyRows ?? [];
      return Response.json({ result: rows, total: rows.length });
    }
    if (path === '/api/positions') {
      return Response.json(opts?.positions ?? []);
    }
    throw new Error(`意外的 Variational 接口 ${path}`);
  };

  const statsFetch: VariationalFetcher = async () => {
    if (opts?.statsStatus && opts.statsStatus !== 200) return new Response('{}', { status: opts.statsStatus });
    return Response.json({
      listings: [
        { ticker: 'BZ', contract_type: 'perpetual', mark_price: '74.13', funding: { interval_seconds: 3600 } },
        { ticker: 'CL', contract_type: 'perpetual', mark_price: '70.05', funding: { interval_seconds: 3600 } },
        { ticker: 'XAU', contract_type: 'perpetual', mark_price: '2650', funding: { interval_seconds: 3600 } },
        { ticker: 'BTC', contract_type: 'perpetual', mark_price: '100000', funding: { interval_seconds: 3600 } },
        { ticker: 'INTC', contract_type: 'perpetual', mark_price: '25', funding: { interval_seconds: 3600 } },
      ],
    });
  };

  const session = createVariationalSession({ dir, fetcher, now: () => now, log() {} });
  t.after(async () => {
    session.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await session.update({ token, revision: 0 });
  const creds = session.tradingCredentials()!;
  const binding: AccountBinding = {
    venue: 'variational',
    environment: 'mainnet',
    accountMode: 'one-way',
    accountId: wallet.toLowerCase(),
    credentialVersion: creds.credentialVersion,
  };
  const connector = createVariationalConnector({
    session,
    fetcher,
    statsFetch,
    now: () => now,
    statsLookup: opts?.useStatsFetch ? undefined : base => opts?.statsEntries?.get(base) ?? ({
      BZ: { symbol: 'BZ', contractType: 'perpetual', category: 'commodity', fundingIntervalS: 3600, markPrice: 74.13 },
      CL: { symbol: 'CL', contractType: 'perpetual', category: 'commodity', fundingIntervalS: 3600, markPrice: 70.05 },
      XAU: { symbol: 'XAU', contractType: 'perpetual', category: 'commodity', fundingIntervalS: 3600, markPrice: 2650 },
      BTC: { symbol: 'BTC', contractType: 'perpetual', category: 'crypto', fundingIntervalS: 3600, markPrice: 100000 },
      INTC: { symbol: 'INTC', contractType: 'perpetual', category: 'equity', fundingIntervalS: 3600, markPrice: 25, confirmedRwaKind: 'equity' },
    } as Record<string, VariationalStatsEntry>)[base],
  });
  return { connector, binding, indicativeBodies, orderBodies, now };
}

test('contracts：Variational 仅在原油四腿市价放行；两腿、跨所、非市价、海力士、金油均拒绝', () => {
  assert.equal(isOrderSymbol('variational', 'BZUSDT', false), true);
  assert.equal(isOrderSymbol('variational', 'CLUSDT', false), true);
  assert.equal(isBookSymbol('variational', 'BZUSDT', false), true);
  assert.equal(isBookSymbol('variational', 'CLUSDT', false), true);
  assert.equal(isOrderSymbol('variational', 'SKHYUSDT', false), false);
  assert.equal(isOrderSymbol('variational', 'XAUUSDT', false), false);

  const fourOk = parseFourLegIntent({
    market: 'oil', preset: 'four-leg', action: 'open', timeoutMs: 60_000,
    legs: [
      { venue: 'binance', symbol: 'BZUSDT', side: 'long', orderType: 'local-chase', barrels: '5' },
      { venue: 'binance', symbol: 'CLUSDT', side: 'short', orderType: 'market', barrels: '5' },
      { venue: 'variational', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels: '5' },
      { venue: 'variational', symbol: 'CLUSDT', side: 'long', orderType: 'market', barrels: '5' },
    ],
  });
  assert.equal(fourOk.parts[1].legs[0].venue, 'variational');

  // Variational 非市价（首腿 / 对冲腿）必须拒绝
  for (const orderType of ['limit', 'chase', 'local-chase'] as const) {
    assert.throws(() => parseFourLegIntent({
      market: 'oil', preset: 'four-leg', action: 'open', timeoutMs: 60_000,
      legs: [
        { venue: 'binance', symbol: 'BZUSDT', side: 'long', orderType: 'market', barrels: '5' },
        { venue: 'binance', symbol: 'CLUSDT', side: 'short', orderType: 'market', barrels: '5' },
        { venue: 'variational', symbol: 'BZUSDT', side: 'short', orderType, ...(orderType === 'limit' ? { limitPrice: '74' } : {}), barrels: '5' },
        { venue: 'variational', symbol: 'CLUSDT', side: 'long', orderType: 'market', barrels: '5' },
      ],
    }), code('order_type_unsupported'));
    assert.throws(() => parseFourLegIntent({
      market: 'oil', preset: 'four-leg', action: 'open', timeoutMs: 60_000,
      legs: [
        { venue: 'variational', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels: '5' },
        { venue: 'variational', symbol: 'CLUSDT', side: 'long', orderType, ...(orderType === 'limit' ? { limitPrice: '70' } : {}), barrels: '5' },
        { venue: 'bybit', symbol: 'BZUSDT', side: 'long', orderType: 'market', barrels: '5' },
        { venue: 'bybit', symbol: 'CLUSDT', side: 'short', orderType: 'market', barrels: '5' },
      ],
    }), code('order_type_unsupported'));
  }

  // 原油两腿与跨所、海力士两腿与四腿、金油均拒绝 Variational
  assert.throws(() => parsePairIntent({
    market: 'oil', preset: 'same-exchange', action: 'open', timeoutMs: 60_000,
    legs: [
      { venue: 'variational', symbol: 'BZUSDT', side: 'long', orderType: 'market', barrels: '5' },
      { venue: 'variational', symbol: 'CLUSDT', side: 'short', orderType: 'market', barrels: '5' },
    ],
  }), code('invalid_value'));
  assert.throws(() => parsePairIntent({
    market: 'oil', preset: 'cross-exchange', symbol: 'BZUSDT', action: 'open', timeoutMs: 60_000,
    legs: [
      { venue: 'binance', side: 'long', orderType: 'market', barrels: '5' },
      { venue: 'variational', side: 'short', orderType: 'market', barrels: '5' },
    ],
  }), code('invalid_value'));
  assert.throws(() => parseFourLegIntent({
    market: 'hynix', preset: 'four-leg', action: 'open', timeoutMs: 60_000,
    legs: [
      { venue: 'binance', symbol: 'SKHYUSDT', side: 'long', orderType: 'market', notional: '100' },
      { venue: 'binance', symbol: 'SKHYNIXUSDT', side: 'short', orderType: 'market', notional: '100' },
      { venue: 'variational', symbol: 'SKHYUSDT', side: 'short', orderType: 'market', notional: '100' },
      { venue: 'variational', symbol: 'SKHYNIXUSDT', side: 'long', orderType: 'market', notional: '100' },
    ],
  }), code('invalid_value'));
  assert.throws(() => parsePairIntent({
    market: 'goldoil', preset: 'same-exchange', action: 'open', timeoutMs: 60_000,
    legs: [
      { venue: 'variational', symbol: 'XAUUSDT', side: 'long', orderType: 'market', notional: '100' },
      { venue: 'variational', symbol: 'CLUSDT', side: 'short', orderType: 'market', notional: '100' },
    ],
  }), code('invalid_value'));
});

test('Variational 原油规格、询价（无 equity/etf/crypto 回退）与 qty_limits 步长限制', async t => {
  const signal = new AbortController().signal;
  const { connector, indicativeBodies } = await setupVarOil(t, { useStatsFetch: true });

  const bz = await connector.instrument('BZUSDT', { signal });
  const cl = await connector.instrument('CLUSDT', { signal });
  assert.deepEqual(
    { symbol: bz.symbol, settle: bz.settleAsset, size: bz.contractSize, step: bz.quantityStep, min: bz.minQuantity, max: bz.maxQuantity, assetClass: bz.assetClass },
    { symbol: 'BZUSDT', settle: 'USDC', size: '1', step: '0.1', min: '0.1', max: '500', assetClass: 'commodity' },
  );
  assert.equal(cl.assetClass, 'commodity');
  assert.deepEqual(indicativeBodies[0]!.instrument, {
    underlying: 'BZ',
    instrument_type: 'perpetual_rwa_future',
    settlement_asset: 'USDC',
    kind: 'commodity',
  });
  assert.deepEqual(indicativeBodies[1]!.instrument, {
    underlying: 'CL',
    instrument_type: 'perpetual_rwa_future',
    settlement_asset: 'USDC',
    kind: 'commodity',
  });

  // commodity 询价 400/422 时绝不做 equity / etf / crypto 回退
  const noFallback = await setupVarOil(t, {
    onIndicative: () => new Response('{"error":"bad commodity"}', { status: 400 }),
  });
  await assert.rejects(
    () => noFallback.connector.instrument('BZUSDT', { signal }),
    error => error instanceof VenueError && error.kind === 'read-failed',
  );
  assert.equal(noFallback.indicativeBodies.length, 1, '只发一次 commodity 询价，不回退');

  // 非 BZ/CL 的 commodity（例如 XAU）仍拒绝交易
  await assert.rejects(
    () => connector.instrument('XAUUSDT', { signal }),
    error => error instanceof VenueError && error.kind === 'read-failed',
  );

  // 非 perpetual / 非 commodity 目录状态对 BZ 拒绝，即便 reduceOnly 也不跳过目录身份拒单
  const badListing = await setupVarOil(t, {
    statsEntries: new Map([['BZ', { symbol: 'BZ', contractType: 'swap', category: 'commodity', fundingIntervalS: 3600 }]]),
  });
  await assert.rejects(
    () => badListing.connector.place(badListing.binding, {
      clientOrderId: 'c1', symbol: 'BZUSDT', side: 'sell', positionSide: 'short',
      quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true,
    }, { signal, beforeSend() {}, expectedAssetClass: 'commodity' }),
    error => error instanceof VenueError && error.kind === 'not-sent',
  );
});

test('Variational 原油下单、回报核对、L084 reduceOnly 降级与非 commodity 合约身份拒绝', async t => {
  const signal = new AbortController().signal;
  const historyRow: Record<string, unknown> = {
    rfq_id: 'oil-rfq-1',
    status: 'cleared',
    side: 'buy',
    qty: '2.5',
    price: '74.15',
    instrument: { underlying: 'BZ', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity' },
  };
  const h = await setupVarOil(t, { historyRows: [historyRow] });
  const req: OrderRequest = {
    clientOrderId: 'oil-c1', symbol: 'BZUSDT', side: 'buy', positionSide: 'long',
    quantity: '2.5', type: 'limit', limitPrice: '74.50', timeInForce: 'ioc', reduceOnly: false,
  };
  const placed = await h.connector.place(h.binding, req, { signal, beforeSend() {}, expectedAssetClass: 'commodity' });
  assert.equal(placed.remoteId, 'oil-rfq-1');
  assert.equal(h.indicativeBodies[0]!.qty, '2.5');
  assert.deepEqual(h.indicativeBodies[0]!.instrument, {
    underlying: 'BZ', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity',
  });
  assert.equal(h.orderBodies[0]!.quote_id, 'q-1');

  const queried = await h.connector.query(h.binding, req, {
    signal, remoteId: 'oil-rfq-1', varOrderIdentity: { source: 'rfq_id', rfq_id: 'oil-rfq-1' }, expectedAssetClass: 'commodity',
  });
  assert.ok(queried);
  assert.equal(queried.status, 'filled');
  assert.equal(queried.filledQuantity, '2.5');
  assert.equal(queried.averagePrice, '74.15');

  // 非步长倍数拒单
  await assert.rejects(
    () => h.connector.place(h.binding, { ...req, quantity: '2.55' }, { signal, beforeSend() {}, expectedAssetClass: 'commodity' }),
    error => error instanceof VenueError && error.kind === 'not-sent' && /步长/.test(error.message),
  );

  // L084：目录接口 500 时，reduceOnly 平仓回落至 commodity 规格照常下单
  const fallbackExit = await setupVarOil(t, { statsStatus: 500, useStatsFetch: true });
  const exited = await fallbackExit.connector.place(fallbackExit.binding, {
    ...req, side: 'sell', positionSide: 'short', limitPrice: null, type: 'market', reduceOnly: true, quantity: '1.5',
  }, { signal, beforeSend() {}, expectedAssetClass: 'commodity' });
  assert.equal(exited.remoteId, 'oil-rfq-1');
  assert.deepEqual(fallbackExit.indicativeBodies[0]!.instrument, {
    underlying: 'BZ', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity',
  });

  // 回报若把 BZ 错标成 crypto 或 equity，必须拒收
  const wrongClass = await setupVarOil(t, {
    historyRows: [{ ...historyRow, instrument: { underlying: 'BZ', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'equity' } }],
  });
  await assert.rejects(
    () => wrongClass.connector.query(wrongClass.binding, req, {
      signal, remoteId: 'oil-rfq-1', varOrderIdentity: { source: 'rfq_id', rfq_id: 'oil-rfq-1' }, expectedAssetClass: 'commodity',
    }),
    error => error instanceof VenueError && error.kind === 'read-failed' && /不一致/.test(error.message),
  );
});

test('Variational 账户核对与原生持仓隔离：看见原油 commodity 挂单/持仓，不破坏加密与股票原生路径', async t => {
  const signal = new AbortController().signal;
  const h = await setupVarOil(t, {
    useStatsFetch: true,
    historyRows: [
      {
        rfq_id: 'open-bz', status: 'pending',
        instrument: { underlying: 'BZ', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity' },
      },
      {
        rfq_id: 'open-bz-swap', status: 'pending',
        instrument: { underlying: 'BZ', instrument_type: 'swap', settlement_asset: 'USDC', kind: 'commodity' },
      },
      {
        rfq_id: 'open-btc-commodity', status: 'pending',
        instrument: { underlying: 'BTC', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity' },
      },
    ],
    positions: [
      { qty: '3', instrument: { underlying: 'BZ', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity' } },
      { qty: '-3', instrument: { underlying: 'CL', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity' } },
      { qty: '1', instrument: { underlying: 'BTC', instrument_type: 'perpetual_future', settlement_asset: 'USDC', kind: 'crypto' }, price_info: { price: '100000' } },
      { qty: '2', instrument: { underlying: 'INTC', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'equity' }, price_info: { price: '25' } },
      { qty: '5', instrument: { underlying: 'XAU', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'commodity' }, price_info: { price: '2650' } },
    ],
  });

  // 1. 原油 account() 看见 BZ/CL 持仓与 BZ commodity 活动挂单（跳过 swap），positionMode 为 one-way
  const oilAcc = await h.connector.account(h.binding, ['BZUSDT', 'CLUSDT'], { signal });
  assert.deepEqual(oilAcc.positionModes, { BZUSDT: 'one-way', CLUSDT: 'one-way' });
  assert.deepEqual(oilAcc.positions, [
    { symbol: 'BZUSDT', side: 'long', quantity: '3' },
    { symbol: 'CLUSDT', side: 'short', quantity: '3' },
  ]);
  assert.deepEqual(oilAcc.openOrders.map(order => [order.symbol, order.remoteId]), [['BZUSDT', 'open-bz']]);

  // 2. 原生 account(['BTCUSDT', 'INTCUSDT']) 仍跳过 BTC 的 commodity 委托并读回原生持仓
  const nativeAcc = await h.connector.account(h.binding, ['BTCUSDT', 'INTCUSDT'], { signal });
  assert.deepEqual(nativeAcc.positions, [
    { symbol: 'BTCUSDT', side: 'long', quantity: '1' },
    { symbol: 'INTCUSDT', side: 'long', quantity: '2' },
  ]);
  assert.deepEqual(nativeAcc.openOrders, []);

  // 3. 未传 symbols 的 nativePositions() 仍排除 BZ/CL/XAU，保留 BTC/INTC；传 BZUSDT 时继续拒收
  const portfolio = await h.connector.nativePositions!(h.binding, { signal });
  assert.deepEqual(portfolio.positions.map(row => [row.symbol, row.assetClass]), [
    ['BTCUSDT', 'crypto'],
    ['INTCUSDT', 'equity'],
  ]);
  await assert.rejects(
    () => h.connector.nativePositions!(h.binding, { signal, symbols: ['BZUSDT'] }),
    error => error instanceof VenueError && error.kind === 'read-failed' && /原生持仓的合约无效/.test(error.message),
  );
});

test('Variational 询价按请求数量传递（含预览经 oilPairPolicy.quoteQuantity）、以及 expectedAssetClass 冲突拒单/降级边界', async t => {
  const signal = new AbortController().signal;
  const h = await setupVarOil(t, { useStatsFetch: true });

  // 1. 直接 quote(symbol, { quantity }) 传给 /api/quotes/indicative
  const quoted = await h.connector.quote('BZUSDT', { signal, quantity: '7.5' });
  assert.deepEqual([quoted.symbol, quoted.bid, quoted.ask], ['BZUSDT', '74.1', '74.16']);
  assert.equal(h.indicativeBodies.at(-1)!.qty, '7.5');

  // 2. 通过 executor.previewFourLeg -> oilPairPolicy.quoteQuantity 把请求桶数 7.5 传到 connector.quote -> indicative
  const countBeforePreview = h.indicativeBodies.length;
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-policy-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  try {
    const now = () => h.now;
    const { binance } = createSimulatedVenues(now);
    const binanceLive: VenueConnector = {
      ...binance,
      capabilities: { ...binance.capabilities, transport: 'live' },
      available: () => true,
      matchesBinding: () => true,
      instrument: (symbol, options) => binance.instrument(symbol, options),
      quote: (symbol, options) => binance.quote(symbol, options),
      account: (binding, symbols, options) => binance.account(binding, symbols, options),
      place: (binding, req, options) => binance.place(binding, req, options),
      query: (binding, req, options) => binance.query(binding, req, options),
      cancel: (binding, req, options) => binance.cancel(binding, req, options),
    };
    const ex = createExecutor({ store, environment: 'mainnet', connectors: [binanceLive, h.connector], now });
    assert.equal(ex.acquire(), true);
    ex.registerAccount({ ...SIM_BINDINGS[0], environment: 'mainnet' });
    ex.registerAccount(h.binding);
    const preview = await ex.previewFourLeg({
      market: 'oil', preset: 'four-leg', action: 'open', timeoutMs: 60_000,
      legs: [
        { venue: 'binance', symbol: 'BZUSDT', side: 'long', orderType: 'market', barrels: '7.5' },
        { venue: 'binance', symbol: 'CLUSDT', side: 'short', orderType: 'market', barrels: '7.5' },
        { venue: 'variational', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels: '7.5' },
        { venue: 'variational', symbol: 'CLUSDT', side: 'long', orderType: 'market', barrels: '7.5' },
      ],
    }, 'test-session-quote');
    assert.equal(preview.barrels, '7.5');
    assert.ok(h.indicativeBodies.slice(countBeforePreview).some(item => item.qty === '7.5'), '预览经 oilPairPolicy.quoteQuantity 传递 7.5 桶给 Var 询价');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. expectedAssetClass 与目录 assetClass 冲突时的非 reduceOnly 与 reduceOnly 分支
  const req: OrderRequest = {
    clientOrderId: 'c-conflict', symbol: 'BZUSDT', side: 'sell', positionSide: 'short',
    quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false,
  };
  await assert.rejects(
    () => h.connector.place(h.binding, req, { signal, beforeSend() {}, expectedAssetClass: 'equity' }),
    error => error instanceof VenueError && error.kind === 'not-sent' && /与预期 equity 不符/.test(error.message),
  );
  await assert.rejects(
    () => h.connector.place(h.binding, { ...req, reduceOnly: true }, { signal, beforeSend() {}, expectedAssetClass: 'equity' }),
    error => error instanceof VenueError && error.kind === 'not-sent' && /股票\/ETF/.test(error.message),
  );

  // 若 stats 目录把 BZ 错标成 equity：StatsRejectionError 对 reduceOnly: true 仍拒绝，不发送也不回退
  const badCategory = await setupVarOil(t, {
    statsEntries: new Map([['BZ', { symbol: 'BZ', contractType: 'perpetual', category: 'equity', fundingIntervalS: 3600 }]]),
  });
  await assert.rejects(
    () => badCategory.connector.place(badCategory.binding, { ...req, reduceOnly: true }, { signal, beforeSend() {}, expectedAssetClass: 'commodity' }),
    error => error instanceof VenueError && error.kind === 'not-sent' && /原油永续/.test(error.message),
  );
  assert.equal(badCategory.orderBodies.length, 0);
});
