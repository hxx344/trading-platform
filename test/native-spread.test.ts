import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createExecutor, DEFAULT_BUDGETS, type PairPreview } from '../src/executor.ts';
import { ContractError } from '../src/contracts.ts';
import { VarTerminalConflict, VenueError, verifyZeroFillCancellation, type OrderReport, type QuoteOptions, type VenueConnector } from '../src/connector.ts';
import { createVariationalConnector } from '../src/live/variational.ts';
import { VARIATIONAL_SESSION_FILE, createVariationalSession } from '../src/monitor/variational-session.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { meetsThreshold, parseNativeTicket, spreadPercent, type NativeTicket } from '../src/native-contracts.ts';
import { manualBaseQuantity, manualStoredQuantity } from '../src/live/pepe-units.ts';
import { consumeLevels, depthFrame } from '../src/native-spread/execution-depth.ts';
import { fundingSignal, type FundingQuoteRow } from '../src/native-spread/funding-guard.ts';
import { normalizeL205Symbol } from '../src/service/l205-arbiter.ts';
import { NATIVE_MANUAL_REFRESH_MIN_MS, createNativePortfolio, summarizeNativePortfolio, type NativeAccountPortfolioView } from '../src/dual-leg/native-portfolio.ts';
import { isDedicatedCommodityBase, isDynamicNativeSymbol, isKnownEquityTicker, knownEquityTickerOf, normalizeNativeSymbol, verifiedEquityBase } from '../src/live/native-symbols.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createBybitConnector } from '../src/live/bybit.ts';
import { createOkxConnector } from '../src/live/okx.ts';
import { ShapeError, cacheBounded, optionalCash, optionalMillis, optionalPositiveCash } from '../src/live/values.ts';
import { createBookOperations, readPublicBook } from '../src/market/books.ts';
import { isNativeSymbol } from '../src/live/native-symbols.ts';
import * as bn from './live-fake-binance.ts';
import * as by from './live-fake-bybit.ts';
import * as ok from './live-fake-okx.ts';
import { fakeVariationalToken } from './monitor-fake.ts';
import type { NativeRuleHooks } from '../src/native-spread/execution.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { collectGlobalRiskOverview } from '../src/service/global-risk.ts';

const manual: NativeTicket = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10 };
const auto = { ...manual, automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' } };
const confirm = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });
async function fixture(run: (h: Harness) => Promise<void>) {
  const h = createHarness({ nativeSpread: true });
  try { bindAccounts(h.ex); await run(h); } finally { h.ex.close(); h.dispose(); }
}

async function executionFixture(run: (h: Harness, hooks: NativeRuleHooks) => Promise<void>) {
  await fixture(async h => {
    h.ex.close();
    let hooks!: NativeRuleHooks;
    h.ex = createExecutor({ store: h.store, connectors: [h.binance, h.bybit], now: () => h.clock.now, nativeRules(db, execution) {
      hooks = execution;
      return createNativeRules(db, execution);
    } });
    assert.equal(h.ex.acquire(), true);
    await run(h, hooks);
  });
}

async function variationalPairFixture(run: (h: Harness, variational: SimulatedVenue) => Promise<void>) {
  await fixture(async h => {
    const now = () => h.clock.now;
    const variational = new SimulatedVenue('variational', now);
    const { symbol } = manual;
    const accountId = 'VAR1003';
    variational.listInstrument({ ...h.binance.instruments.get(symbol)!, settleAsset: 'USDC' }, { bid: '99010', ask: '99011' });
    variational.openAccount(accountId, { [symbol]: 'one-way' });
    h.ex.close();
    h.ex = createExecutor({ store: h.store, connectors: [h.binance, h.bybit, variational], now,
      nativeRules: (db, hooks) => createNativeRules(db, { ...hooks, monotonicNow: now }) });
    assert.equal(h.ex.acquire(), true);
    h.ex.registerAccount({ venue: 'variational', environment: 'simulated', accountId, accountMode: 'one-way', credentialVersion: 1 });
    await run(h, variational);
  });
}

test('原生仓位保留缺失连接器的旧账户并报告读失败，明确下线的连接器除外', () => fixture(async h => {
  const restart = (connectors: VenueConnector[]) => {
    h.ex.close();
    h.ex = createExecutor({ store: h.store, connectors, now: () => h.clock.now, nativeRules: createNativeRules });
    assert.equal(h.ex.acquire(), true);
  };

  restart([h.binance]);
  const missing = await h.ex.refreshNativePortfolio();
  assert.deepEqual(missing.venues, ['binance']);
  assert.deepEqual(missing.portfolio.accounts.map(account => account.venue), ['binance', 'bybit']);
  assert.match(missing.portfolio.accounts[1]!.positions.error ?? '', /Bybit.*持仓/);
  assert.match(missing.portfolio.accounts[1]!.balance.error ?? '', /Bybit.*余额/);
  assert.deepEqual([missing.portfolio.summary.complete, missing.portfolio.summary.balanceComplete], [false, false]);
  await assert.rejects(h.ex.nativePreview(manual, SESSION), { code: 'account_missing' });

  (h.bybit as VenueConnector).available = () => false;
  restart([h.binance, h.bybit]);
  const unavailable = await h.ex.refreshNativePortfolio();
  assert.deepEqual(unavailable.venues, ['binance']);
  assert.deepEqual(unavailable.portfolio.accounts.map(account => account.venue), ['binance']);
  assert.deepEqual([unavailable.portfolio.summary.complete, unavailable.portfolio.summary.balanceComplete], [true, true]);
  await assert.rejects(h.ex.nativePreview(manual, SESSION), { code: 'account_missing' });
}));

test('原生规则二次预览传递实际用到的两腿报价，落盘与公开回查使用原预览字段', t => executionFixture(async (h, hooks) => {
  h.binance.setBook(manual.symbol, { bid: '98999', ask: '99000' });
  h.bybit.setBook(manual.symbol, { bid: '99990', ask: '99991' });
  const [long, short] = await hooks.books(manual, manual.quantity);
  const quoteEvidence = [
    { ...long, bid: '98998', ask: '98999', sourceTime: h.clock.now - 240, receivedAt: h.clock.now - 120, sequence: 17, connectionGeneration: 3 },
    { ...short, bid: '99991', ask: '99992', sourceTime: h.clock.now - 210, receivedAt: h.clock.now - 90, sequence: 28, connectionGeneration: 5 },
  ] as const;
  t.mock.method(h.binance, 'quote', async () => quoteEvidence[0]);
  t.mock.method(h.bybit, 'quote', async () => quoteEvidence[1]);

  const plan = await hooks.preview(manual, SESSION, [long.ask, short.bid]);
  assert.ok('quoteEvidence' in plan);
  assert.deepEqual(plan.quoteEvidence, quoteEvidence);
  const previewQuotes = quoteEvidence.map(({ bid, ask, receivedAt, connectionGeneration, sequence }) => ({ bid, ask, receivedAt, connectionGeneration, sequence }));

  const row = h.store.db.prepare('SELECT json FROM previews WHERE id = ?').get(plan.id);
  assert.ok(row);
  const stored: PairPreview = JSON.parse(String(row.json));
  assert.equal(Object.hasOwn(stored, 'quoteEvidence'), false);
  assert.deepEqual(stored.legs.map(leg => leg.quote), previewQuotes);
  const publicPlan = await h.ex.nativePreview(manual, SESSION);
  const status = h.ex.nativeRequestStatus({ kind: 'manual', previewId: plan.id, requestId: randomUUID() }, SESSION);
  assert.ok(status.state === 'available' && 'preview' in status && status.preview);
  for (const preview of [publicPlan, status.preview]) {
    assert.equal(Object.hasOwn(preview, 'quoteEvidence'), false);
    assert.deepEqual(preview.legs.map(leg => leg.quote), previewQuotes);
  }
}));

test('原生规则报价有效期包含报价年龄上限的最后一毫秒', () => executionFixture(async (h, hooks) => {
  const [long, short] = await hooks.books(manual, manual.quantity);
  const oldest = h.clock.now - 350;
  const books = [{ ...long, sourceTime: oldest }, { ...short, sourceTime: null, receivedAt: h.clock.now - 100 }] as const;
  assert.ok(hooks.checkBooks);
  const latest = oldest + DEFAULT_BUDGETS.sendQuoteMaxAgeMs;
  h.advance(latest - h.clock.now);
  assert.deepEqual(hooks.checkBooks(books), { at: latest, validUntil: latest + 1 });
  h.advance(1);
  assert.throws(() => hooks.checkBooks!(books), { code: 'quote_stale' });
}));

const mixedPairTicket: NativeTicket = { ...manual, shortVenue: 'variational' };

test('Variational 账户快照和原号查单要求完整数组，后续页的外部委托阻止开仓', t => variationalPairFixture(async (h, simulated) => {
  const wallet = '0x111122223333444455556666777788889999aaaa';
  const expiresAt = h.clock.now + 3_600_000, token = fakeVariationalToken(expiresAt, 'account-read', wallet);
  const binding = { venue: 'variational', accountId: wallet, accountMode: 'one-way', credentialVersion: 1, environment: 'mainnet' } as const;
  let positions: unknown = { positions: [] };
  let orders: (query: URLSearchParams) => unknown = () => ({ orders: [] });
  const reads: string[] = [];
  const fetcher: Parameters<typeof createVariationalSession>[0]['fetcher'] = async url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/api/positions') { reads.push('positions'); return Response.json(positions); }
    assert.equal(pathname, '/api/orders/v2');
    if (!searchParams.has('rfq_id') && !searchParams.has('order_id')) assert.equal(searchParams.get('underlying'), 'BTC');
    reads.push(searchParams.get('rfq_id') ?? searchParams.get('order_id') ?? searchParams.get('offset')!);
    return Response.json(await orders(searchParams));
  };
  const session = createVariationalSession({ dir: h.dir, now: () => h.clock.now, fetcher, log() {} });
  t.after(() => session.stop());
  t.mock.method(session, 'tradingCredentials', () => ({ token, address: wallet, rawAddress: wallet, revision: 1, credentialVersion: 1, expiresAt }));
  const connector = createVariationalConnector({ session, now: () => h.clock.now, fetcher });
  const options = { signal: new AbortController().signal }, symbol = mixedPairTicket.symbol;
  const readFailed = { kind: 'read-failed' };
  simulated.openAccount(wallet, { [symbol]: 'one-way' });
  h.ex.registerAccount({ ...binding, environment: 'simulated' });
  t.mock.method(simulated, 'account', (...[, symbols, options]: Parameters<typeof simulated.account>) => connector.account(binding, symbols, options));

  const preview = await h.ex.nativePreview(mixedPairTicket, SESSION);
  assert.deepEqual((await connector.nativePositions!(binding, options)).positions, []);
  positions = { error: 'incomplete' };
  await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'venue_read_failed' });
  await assert.rejects(connector.nativePositions!(binding, options), readFailed);
  positions = [];
  orders = () => ({ result: null });
  await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'venue_read_failed' });

  const request = { clientOrderId: 'local', symbol, side: 'sell', positionSide: 'short', quantity: '0.01', type: 'market', limitPrice: null, reduceOnly: false } as const;
  const lookup = (remoteId = 'external', source: 'rfq_id' | 'order_id' = 'rfq_id') => connector.query(binding, request, {
    ...options, expectedAssetClass: 'crypto', remoteId, varOrderIdentity: { source, [source]: remoteId },
  });
  const legacy = (remoteId = 'external') => connector.query(binding, request, {
    ...options, expectedAssetClass: 'crypto', remoteId, varCreateWindow: { from: h.clock.now - 5_000, to: h.clock.now + 5_000 },
  });
  await assert.rejects(lookup(), readFailed);
  orders = q => q.has('rfq_id') ? { result: [] } : { error: 'incomplete' };
  await assert.rejects(lookup(), readFailed);
  orders = () => ({ result: [] });
  assert.equal(await lookup(), null);

  const closed = Array.from({ length: 50 }, (_, index) => ({ rfq_id: `closed-${index}`, underlying: 'BTC', status: 'cleared' }));
  const external = { rfq_id: 'external', underlying: 'BTC', status: 'pending', side: 'sell', qty: '0.01', filled_qty: '0' };
  orders = q => {
    if (q.has('rfq_id')) return [];
    switch (q.get('offset')) {
      case '0': return { result: closed };
      case '50': return { orders: [external] };
      default: return [];
    }
  };
  reads.length = 0;
  await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'external_orders' });
  assert.deepEqual(reads, ['0', '50', '51', '0', '50', '51', 'positions']);
  assert.equal((await lookup())?.remoteId, 'external');

  orders = () => ({ result: closed });
  await assert.rejects(connector.account(binding, [symbol], options), readFailed);
  orders = () => ({ result: [], pagination: { has_more: true } });
  await assert.rejects(connector.account(binding, [symbol], options), readFailed);
  orders = q => q.get('offset') === '0' ? { result: closed, pagination: { total: 51 } } : [];
  await assert.rejects(connector.account(binding, [symbol], options), readFailed);

  await t.test('数字和字符串原号一致，同页冲突拒绝，已确定的成交无需后续页', async () => {
    const filled = { ...external, rfq_id: 42, status: 'filled', filled_qty: '0.01', execution_price: '99000' };
    for (const direct of [true, false]) {
      orders = q => q.has('rfq_id') ? (direct ? [filled] : []) : q.get('offset') === '0' ? { orders: [filled], has_more: true } : {};
      reads.length = 0;
      const report = await lookup('42');
      assert.deepEqual([report?.remoteId, report?.status, report?.filledQuantity], ['42', 'filled', '0.01']);
      assert.deepEqual(reads, direct ? ['42'] : ['42', '0']);
      orders = q => q.has('rfq_id') && !direct ? [] : [filled, { ...filled, rfq_id: '42' }];
      await assert.rejects(lookup('42'), readFailed);
    }
    for (const row of [{ ...filled, rfq_id: Number.MAX_SAFE_INTEGER + 1 }, { ...filled, side: 'invalid' }, { ...filled, status: 'constructor' }, {}]) {
      orders = () => [row];
      await assert.rejects(lookup('42'), readFailed);
    }
  });

  await t.test('原号过滤的第二页、可选空编号与显式双编号均可结算，同页歧义拒绝', async () => {
    const filled = { ...external, rfq_id: 'other-rfq', order_id: 'external', status: 'filled', filled_qty: '0.01', execution_price: '99000',
      instrument_type: 'perpetual_future', settlement_asset: 'USDC', created_at: h.clock.now };
    for (const wrapped of [true, false]) {
      const offsets: number[] = [];
      orders = q => {
        if (!q.has('order_id')) return [];
        const offset = Number(q.get('offset'));
        offsets.push(offset);
        const page = offset === 0 ? closed : [filled, { ...closed[0], rfq_id: 'unrelated', order_id: '' }];
        return wrapped ? { orders: page, total: 52, offset } : page;
      };
      const found = await lookup('external', 'order_id');
      assert.deepEqual([found?.remoteId, found?.status, found?.filledQuantity], ['external', 'filled', '0.01']);
      assert.deepEqual(offsets, [0, 50]);
    }
    orders = q => q.has('order_id') ? [] : [filled, { ...closed[0], order_id: '' }];
    assert.equal((await lookup('external', 'order_id'))?.remoteId, 'external');
    orders = () => ({ orders: [{ status: 'cleared', order_id: '' }, filled], total: 2 });
    assert.equal((await lookup('external', 'order_id'))?.remoteId, 'external');
    await assert.rejects(legacy(), readFailed);
    orders = q => q.has('order_id') ? (q.get('offset') === '0' ? { orders: closed, has_more: true } : {}) : [filled];
    assert.equal((await lookup('external', 'order_id'))?.remoteId, 'external');
    const foreign = { ...filled, rfq_id: 'external', order_id: 'different-order', execution_price: '98000' };
    orders = q => {
      if (q.has('rfq_id')) return { orders: [foreign], total: 1 };
      if (q.has('order_id')) return { orders: [filled], total: 1 };
      return Number(q.get('offset')) === 0 ? { orders: [foreign], total: 2 } : { orders: [filled], total: 2 };
    };
    assert.equal((await lookup('external', 'order_id'))?.averagePrice, '99000');
    assert.equal((await lookup('external', 'rfq_id'))?.averagePrice, '98000');
    await assert.rejects(legacy(), readFailed);
    orders = q => q.has('rfq_id') || q.has('order_id') ? [] : (q.get('offset') === '0' ? { result: [filled], total: 2 } : { result: [foreign], total: 2 });
    await assert.rejects(legacy(), readFailed);
    orders = q => q.has('rfq_id') ? [] : { orders: [filled], total: 1 };
    await assert.rejects(legacy(), /编号字段仍有归属待核对/);
    const archived = { ...foreign, id: 'external', created_at: new Date(h.clock.now - 86_400_000).toISOString() };
    orders = q => {
      const rows = q.has('rfq_id') ? [archived] : q.has('order_id') ? [filled] : [archived, filled];
      return { orders: rows, total: rows.length };
    };
    assert.deepEqual((await legacy())?.varOrderIdentity, { source: 'order_id', order_id: 'external', rfq_id: 'other-rfq' });
    for (const invalidTime of [Math.floor(h.clock.now / 1_000), h.clock.now * 1_000, '4Z', '2026-02-30T00:00:00Z']) {
      orders = () => ({ orders: [{ ...archived, created_at: invalidTime }, filled], total: 2 });
      await assert.rejects(legacy(), /创建时间或单位无法核对/);
    }
    const allFields = { ...filled, rfq_id: 'external', id: 'external' };
    orders = () => ({ orders: [allFields], total: 1 });
    assert.deepEqual((await legacy())?.varOrderIdentity, { source: 'rfq_id', order_id: 'external', rfq_id: 'external', id: 'external' });
    for (const partial of [{ created_at: undefined, updated_at: h.clock.now }, { created_at: Math.floor(h.clock.now / 1_000) },
      { created_at: h.clock.now * 1_000 }, { side: undefined }, { qty: undefined }, { settlement_asset: undefined }]) {
      orders = () => ({ orders: [{ ...allFields, ...partial }], total: 1 });
      await assert.rejects(legacy(), readFailed);
    }
    orders = () => ({ orders: [allFields], total: 1 });
    await assert.rejects(connector.query(binding, request, { ...options, remoteId: 'external', expectedAssetClass: 'crypto' }), /原操作的发送与受理时间/);
    const linked = { source: 'order_id' as const, order_id: 'external', rfq_id: 'other-rfq' };
    const byLink = () => connector.query(binding, request, { ...options, remoteId: 'external', varOrderIdentity: linked, expectedAssetClass: 'crypto' });
    orders = q => q.has('order_id') ? [] : q.has('rfq_id') ? [{ ...filled, order_id: undefined }] : {};
    assert.deepEqual((await byLink())?.varOrderIdentity, linked);
    orders = () => [{ ...filled, rfq_id: 'conflicting-link' }];
    await assert.rejects(byLink(), readFailed);
    orders = () => ({ orders: [{ ...external, order_id: 'shared' }, { ...external, rfq_id: 'another-rfq', order_id: 'shared' }], total: 2 });
    await assert.rejects(connector.account(binding, [symbol], options), readFailed);
  });

  await t.test('同页无关的坏编号不抹去已归属的成交；终态冲突必抛 VarTerminalConflict，非终态可由标的历史确认或增加', async () => {
    const observed = { ...external, rfq_id: undefined, order_id: 'external', status: 'canceled', filled_qty: '0.003', execution_price: '99000' };
    const pendingObserved = { ...observed, status: 'pending' };
    const unrelated = { order_id: Number.MAX_SAFE_INTEGER + 1, status: 'cleared' };
    // P0-2：坏页上本单自身已校验通过且为终态（canceled 0.003@99000）时，跨滤镜出现任何矛盾终态必抛 VarTerminalConflict
    for (const exact of [[observed, unrelated], [unrelated, observed]]) {
      for (const contradictory of [
        [{ ...observed, filled_qty: '0', execution_price: undefined }],
        [{ ...observed, execution_price: '98500' }],
        [{ ...observed, filled_qty: '0.006' }],
      ]) {
        orders = q => q.has('order_id') ? { orders: exact, total: 2 } : { orders: contradictory, total: contradictory.length };
        reads.length = 0;
        await assert.rejects(lookup('external', 'order_id'), VarTerminalConflict);
        assert.deepEqual(reads, ['external', '0']);
      }
      for (const [fallback, status, quantity] of [
        [[], 'fill-observed', '0.003'],
        [[{ ...observed, filled_qty: -1 }], 'fill-observed', '0.003'],
        [[observed], 'canceled', '0.003'],
      ] as const) {
        orders = q => q.has('order_id') ? { orders: exact, total: 2 } : { orders: fallback, total: fallback.length };
        reads.length = 0;
        const found = await lookup('external', 'order_id');
        assert.deepEqual([found?.status, found?.terminal, found?.filledQuantity, found?.averagePrice], [status, status === 'canceled', quantity, '99000']);
        assert.deepEqual(reads, ['external', '0']);
      }
      // 坏页上本单为非终态（pending 0.003）时，保留 fill-observed 下界且标的历史可确认或增加累计量
      for (const [fallback, status, quantity] of [
        [[], 'fill-observed', '0.003'],
        [[observed], 'canceled', '0.003'],
        [[{ ...observed, filled_qty: '0.006' }], 'canceled', '0.006'],
      ] as const) {
        orders = q => q.has('order_id') ? { orders: exact.map(r => r === observed ? pendingObserved : r), total: 2 } : { orders: fallback, total: fallback.length };
        reads.length = 0;
        const found = await lookup('external', 'order_id');
        assert.deepEqual([found?.status, found?.terminal, found?.filledQuantity, found?.averagePrice], [status, status === 'canceled', quantity, '99000']);
        assert.deepEqual(reads, ['external', '0']);
      }
    }
    orders = () => [observed, { ...observed, id: Number.MAX_SAFE_INTEGER + 1 }];
    await assert.rejects(lookup('external', 'order_id'), readFailed);
    orders = q => q.has('order_id') ? [unrelated] : [];
    await assert.rejects(lookup('external', 'order_id'), readFailed);
  });

  await t.test('终态复核保留后页读失败、限制请求，也读取较早历史行后的已声明候选页', async () => {
    const id = 'verify-budget', at = h.clock.now;
    const row = { ...external, order_id: id, rfq_id: undefined, status: 'canceled', filled_qty: '0.003', execution_price: '99000', created_at: at };
    const query = () => connector.query(binding, request, { ...options, remoteId: id, varOrderIdentity: { source: 'order_id', order_id: id },
      varPersistedFill: { filledQuantity: '0.003', averagePrice: '99000' }, expectedAssetClass: 'crypto' });
    orders = q => q.has('order_id') ? (q.get('offset') === '0' ? { orders: [row], total: 2 } : {}) : { orders: [row], total: 1 };
    await assert.rejects(query(), readFailed);
    orders = q => q.has('order_id') ? {} : { orders: [row], total: 1 };
    await assert.rejects(query(), readFailed);
    const bad = { order_id: Number.MAX_SAFE_INTEGER + 1, status: 'cleared' };
    orders = q => q.has('order_id') ? { orders: [row, bad], has_more: true } : { orders: [row], total: 1 };
    assert.equal((await query())?.status, 'fill-observed');
    orders = q => q.has('order_id') ? { orders: [{ ...row, filled_qty: '0.006' }, bad], total: 2 } : { orders: [row], total: 1 };
    await assert.rejects(query(), /原单终态冲突/);
    let calls = 0;
    orders = q => {
      calls++;
      const offset = Number(q.get('offset'));
      return { orders: [offset === 0 ? row : { order_id: `unrelated-${offset}`, status: 'cleared' }], total: 100_000, offset };
    };
    await assert.rejects(query(), /分页上限/);
    assert.equal(calls, 65, '发现候选后至多再读 64 页');
    calls = 0;
    orders = q => {
      calls++;
      if (q.has('order_id')) return { orders: [row], total: 1 };
      assert.equal(q.get('order'), 'desc');
      return Number(q.get('offset')) === 0
        ? { orders: [row, { ...row, order_id: 'older', created_at: at - 1 }], total: 3 }
        : { orders: [{ ...row, filled_qty: '0.006' }], total: 3 };
    };
    await assert.rejects(query(), /原单终态冲突/);
    assert.equal(calls, 3);
  });

  await t.test('两份委托列表的 JSON 键顺序无关，行或值矛盾拒绝', async () => {
    const row = { ...external, instrument: { underlying: 'BTC', settlement_asset: 'USDC' } };
    const mirror = { instrument: { settlement_asset: 'USDC', underlying: 'BTC' }, ...Object.fromEntries(Object.entries(external).reverse()) };
    orders = () => ({ orders: [row], result: [mirror], total: 1 });
    assert.equal((await connector.account(binding, [symbol], options)).openOrders[0]?.remoteId, 'external');
    orders = () => ({ orders: [row], result: [{ ...mirror, status: 'cleared' }], total: 1 });
    await assert.rejects(connector.account(binding, [symbol], options), readFailed);
  });

  await t.test('顶层与嵌套分页反证、类型和偏移均须核对，原号查无同样要求完整', async () => {
    for (const reply of [
      { result: [], total: 1, pagination: {} }, { result: [], has_more: true, pagination: { total: 0 } },
      { result: [], total: '0' }, { result: [], has_more: 0 }, { result: [], next_offset: -1 }, { result: [], pagination: { offset: 10 } },
      { result: [closed[0]], next_offset: 2 }, { result: [closed[0]], total: 1, pagination: { total: 2 } },
      { result: [], orders: [external] },
      { result: [closed[0]], pagination: { next_page: { limit: '50', offset: '2' } } }, { result: [], pagination: { next_page: 2 } },
      { result: [closed[0]], total: 1, pagination: { object_count: 2 } }, { result: [closed[0]], pagination: { object_count: 1, next_page: { offset: '1' } } },
      { result: [closed[0]], pagination: { object_count: '1.5' } }, { result: [closed[0]], pagination: { object_count: 2, next_page: null } },
      { result: [], pagination: { next_page: { offset: '0' } } }, { result: [closed[0]], pagination: { next_page: {} } },
    ]) {
      orders = () => reply;
      await assert.rejects(connector.account(binding, [symbol], options), readFailed);
      await assert.rejects(lookup(), readFailed);
    }
    orders = q => q.has('rfq_id') ? { result: [closed[0]], has_more: true } : [];
    await assert.rejects(lookup(), readFailed);
    for (const metadata of [{ total: 50 }, { has_more: false }, { next_offset: null }, { object_count: 50, next_page: null, last_page: { limit: '100', offset: '0' } }]) {
      orders = () => ({ orders: closed, pagination: metadata });
      reads.length = 0;
      await connector.account(binding, [symbol], options);
      assert.deepEqual(reads, ['0', 'positions']);
    }
    // Omni web format once the account history exceeds one page.
    orders = q => q.has('rfq_id') ? [] : q.get('offset') === '0'
      ? { result: closed, pagination: { next_page: { limit: '50', offset: '50' }, last_page: { limit: '50', offset: '50' }, object_count: 51 } }
      : { result: [external], pagination: { next_page: null, last_page: { limit: '50', offset: '50' }, object_count: '51' } };
    reads.length = 0;
    assert.equal((await connector.account(binding, [symbol], options)).openOrders[0]?.remoteId, 'external');
    assert.deepEqual(reads, ['0', '50', '0', '50', 'positions']);
    assert.equal((await lookup())?.remoteId, 'external');
  });

  await t.test('相关持仓缺少底层标识、结算币或类型时拦截开仓和持仓展示', async () => {
    orders = () => [];
    for (const instrument of [
      { instrument_type: 'perpetual_future', settlement_asset: 'USDC' },
      { underlying: 'BTC', instrument_type: 'perpetual_future' },
      { underlying: 'BTC', settlement_asset: 'USDC' },
    ]) {
      positions = [{ position_info: { instrument, qty: '3' } }];
      await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'venue_read_failed' });
      await assert.rejects(connector.nativePositions!(binding, options), readFailed);
      await assert.rejects(connector.nativePositions!(binding, { ...options, symbols: [symbol] }), readFailed);
    }
    positions = [{ position_info: { instrument: { underlying: 'ETH' }, qty: '3' } }];
    assert.deepEqual((await connector.account(binding, [symbol], options)).positions, []);
    positions = [];
  });

  await t.test('5,001 笔历史中断后从头复核，识别深页委托出现、结束和历史替换', async () => {
    const data: { rfq_id: string; underlying: string; status: string }[] = Array.from({ length: 5_001 }, (_, index) => ({
      rfq_id: `history-${index}`, underlying: 'BTC', status: 'cleared',
    }));
    let interruption: number | undefined = 2_500;
    orders = q => {
      const offset = Number(q.get('offset')), limit = Number(q.get('limit'));
      assert.deepEqual([q.get('order_by'), q.get('order')], ['created_at', 'asc']);
      if (offset === interruption) return { error: 'read interrupted' };
      return { result: data.slice(offset, offset + limit), total: data.length };
    };
    await assert.rejects(connector.account(binding, [symbol], options), readFailed);
    interruption = undefined;
    reads.length = 0;
    assert.deepEqual((await connector.account(binding, [symbol], options)).openOrders, []);
    const sweep = Array.from({ length: 51 }, (_, i) => String(i * 100));
    assert.deepEqual(reads, [...sweep, ...sweep, 'positions']);
    data.push(external);
    reads.length = 0;
    assert.deepEqual((await connector.account(binding, [symbol], options)).openOrders, [{ symbol, remoteId: 'external', clientOrderId: null, varOrderIdentity: { source: 'rfq_id', rfq_id: 'external' } }]);
    assert.deepEqual(reads, [...sweep, ...sweep, 'positions']);
    data[data.length - 1] = { ...external, status: 'cleared' };
    assert.deepEqual((await connector.account(binding, [symbol], options)).openOrders, []);
    data.splice(0, data.length, { ...external, rfq_id: 'new-history' });
    assert.equal((await connector.account(binding, [symbol], options)).openOrders[0]?.remoteId, 'new-history');
  });

  await t.test('180 笔限页历史每页能及时返回，整轮超过单请求预算仍能完成', async sub => {
    sub.mock.timers.enable({ apis: ['setTimeout'] });
    const slow = createVariationalConnector({ session, now: () => h.clock.now, fetcher, timeoutMs: 20 });
    const data = Array.from({ length: 180 }, (_, i) => ({ ...external, rfq_id: 'slow-' + i, status: 'cleared' }));
    orders = q => {
      sub.mock.timers.tick(8);
      const offset = Number(q.get('offset'));
      return data.slice(offset, offset + 50);
    };
    reads.length = 0;
    assert.deepEqual((await slow.account(binding, [symbol], options)).openOrders, []);
    const sweep = ['0', '50', '100', '150', '180'];
    assert.deepEqual(reads, [...sweep, ...sweep, 'positions']);
  });

  await t.test('同一创建时刻的中间新增活动单不能被首尾历史遮蔽，两轮均可见', async () => {
    const data = Array.from({ length: 201 }, (_, i) => ({ ...external, rfq_id: 'tied-' + i, status: 'cleared', created_at: 1000 }));
    orders = q => {
      const offset = Number(q.get('offset')), limit = Number(q.get('limit'));
      return { result: data.slice(offset, offset + limit), total: data.length, offset };
    };
    assert.deepEqual((await connector.account(binding, [symbol], options)).openOrders, []);
    data.push(data[72]!);
    data[72] = { ...data[72]!, rfq_id: 'middle-working', status: 'pending' };
    const observed = [];
    for (let i = 0; i < 2; i++) observed.push((await connector.account(binding, [symbol], options)).openOrders.map(o => o.remoteId));
    assert.deepEqual(observed, [['middle-working'], ['middle-working']]);
  });

  await t.test('偏移分页复核比较整组编号与状态，有界并发时拒绝总数变化、重号、断页', async () => {
    const stable = Array.from({ length: 601 }, (_, i) => ({ ...external, rfq_id: 'stable-' + i, status: 'cleared', created_at: 1000 }));
    for (const scenario of ['reorder', 'replace', 'activity', 'total', 'duplicate', 'short']) {
      let pass = 0, pending = 0, peak = 0;
      orders = async q => {
        const offset = Number(q.get('offset')), limit = Number(q.get('limit'));
        if (offset === 0) pass++;
        peak = Math.max(peak, ++pending);
        await new Promise<void>(resolve => setImmediate(resolve));
        pending--;
        let rows = stable.slice(offset, offset + limit);
        if (pass === 2 && scenario === 'reorder') rows.reverse();
        if (pass === 2 && offset === 100 && scenario === 'replace') rows[24] = { ...rows[24]!, rfq_id: 'replaced' };
        if (pass === 2 && offset === 100 && scenario === 'activity') rows[24] = { ...rows[24]!, status: 'pending' };
        if (offset === 200 && scenario === 'duplicate') rows[0] = stable[30]!;
        if (offset === 100 && scenario === 'short') rows = rows.slice(0, 25);
        return { result: rows, total: stable.length + Number(offset === 100 && scenario === 'total'), offset };
      };
      if (scenario === 'reorder') assert.deepEqual((await connector.account(binding, [symbol], options)).openOrders, []);
      else await assert.rejects(connector.account(binding, [symbol], options), readFailed);
      assert.equal(peak, 4);
    }
  });

  await t.test('晚到旧读取失效，不能倒灌后续账户守卫', async () => {
    let started!: () => void, unblock!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const release = new Promise<void>(resolve => { unblock = resolve; });
    orders = async () => {
      started();
      await release;
      return { orders: [], total: 0 };
    };
    const stale = connector.account(binding, [symbol], options);
    await waiting;
    orders = () => ({ orders: [external], total: 1 });
    try {
      assert.equal((await connector.account(binding, [symbol], options)).openOrders[0]?.remoteId, 'external');
    } finally {
      unblock();
    }
    await assert.rejects(stale, { kind: 'read-failed', message: /更新的账户/ });
    await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'external_orders' });
  });

  await t.test('持仓下一页、双层反证和未支持的游标不能作为空仓或完整持仓', async () => {
    orders = () => [];
    for (const pagination of [{ has_more: true }, { total: 1 }, { next_offset: 10 }, { offset: 1 }, { next_cursor: 'later' }, { next_page: 2 }, { total_pages: 2 }]) {
      for (const envelope of [{ positions: [], ...pagination }, { positions: [], has_more: false, pagination }]) {
        positions = envelope;
        await assert.rejects(connector.account(binding, [symbol], options), readFailed);
        await assert.rejects(connector.nativePositions!(binding, options), readFailed);
        await assert.rejects(connector.nativePositions!(binding, { ...options, symbols: [symbol] }), readFailed);
        await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'venue_read_failed' });
      }
    }
    positions = { positions: [], pagination: { has_more: false, offset: 0, total: 0, next_offset: null } };
    assert.deepEqual((await connector.account(binding, [symbol], options)).positions, []);
    positions = [];
  });

  await t.test('原号的顶层结算币及双层冲突不能确认成交，原号可重新核对', async () => {
    const filled = { ...external, status: 'filled', filled_qty: '0.01', execution_price: '99000' };
    for (const flat of [true, false]) {
      for (const identity of [{ settlement_asset: 'USDT' }, { settlement_asset: 'USDT', instrument: { settlement_asset: 'USDC' } },
        { settlement_asset: 'USDC', instrument: { settlement_asset: 'USDT' } }, { underlying: 'BTC', instrument: { underlying: 'ETH' } }]) {
        orders = q => q.has('rfq_id') && !flat ? [] : [{ ...filled, ...identity }];
        await assert.rejects(lookup(), readFailed);
      }
      orders = q => q.has('rfq_id') && !flat ? [] : [{ ...filled, settlement_asset: 'USDC' }];
      assert.equal((await lookup())?.status, 'filled');
    }
    orders = () => ({ orders: [{ ...external, settlement_asset: 'USDT', instrument: { settlement_asset: 'USDC' } }], total: 1 });
    await assert.rejects(connector.account(binding, [symbol], options), readFailed);
  });

  await t.test('全量持仓跳过专用 CL、XAU 的畸形类别，仍显示正常持仓', async () => {
    orders = () => [];
    const holding = (underlying: string, kind: unknown) => ({ position_info: { instrument: {
      underlying, kind, settlement_asset: 'USDC', instrument_type: 'perpetual_future',
    }, qty: '1' } });
    const display = createVariationalConnector({ session, fetcher, statsLookup: base => ({ symbol: base, category: 'crypto', contractType: 'perpetual', fundingIntervalS: 3600 }) });
    positions = [holding('CL', 7), holding('XAU', {}), holding('BTC', 'crypto')];
    assert.deepEqual((await display.nativePositions!(binding, options)).positions.map(p => p.symbol), [symbol]);
    positions = [holding('BTC', 7)];
    await assert.rejects(display.nativePositions!(binding, options), readFailed);
    await assert.rejects(display.nativePositions!(binding, { ...options, symbols: [symbol] }), readFailed);
    for (const kind of ['unexpected', 'commodity', 'index']) {
      positions = [holding('BTC', kind)];
      if (kind === 'unexpected') {
        await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'venue_read_failed' });
        await assert.rejects(display.nativePositions!(binding, { ...options, symbols: [symbol] }), readFailed);
      } else {
        assert.deepEqual((await connector.account(binding, [symbol], options)).positions, []);
        assert.deepEqual((await display.nativePositions!(binding, { ...options, symbols: [symbol] })).positions, []);
      }
    }
    positions = [];
  });

  await t.test('相关活动委托的损坏类别阻止开仓，原生模块外的商品可以排除', async () => {
    const instrument = { underlying: 'BTC', settlement_asset: 'USDC', instrument_type: 'perpetual_future' };
    for (const kind of [7, null, '', 'unexpected']) {
      orders = () => ({ orders: [{ ...external, status: 'open', instrument: { ...instrument, kind } }], total: 1 });
      await assert.rejects(connector.account(binding, [symbol], options), readFailed);
      await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'venue_read_failed' });
    }
    orders = () => ({ orders: [{ ...external, instrument: { ...instrument, kind: 'commodity' } }], total: 1 });
    assert.deepEqual((await connector.account(binding, [symbol], options)).openOrders, []);
  });

  orders = () => ({ message: 'temporarily unavailable' });
  const id = h.ex.confirm(confirm(preview.id), SESSION).job.id;
  await h.ex.tickJobs();
  assert.match(h.ex.jobView(id).reason ?? '', /委托列表/);
  assert.deepEqual([h.binance.arrived.place, simulated.arrived.place], [0, 0]);
  h.ex.requestStop(id, randomUUID(), SESSION);
  const stopped = await settle(h, id);
  if (stopped.status === 'attention') h.ex.acknowledge(id, randomUUID(), SESSION);
  orders = () => [];
  const next = await h.ex.nativePreview(mixedPairTicket, SESSION);
  positions = { positions: [], total: 1, has_more: true };
  const blocked = h.ex.confirm(confirm(next.id), SESSION).job.id;
  await h.ex.tickJobs();
  assert.match(h.ex.jobView(blocked).reason ?? '', /持仓列表/);
  assert.deepEqual([h.binance.arrived.place, simulated.arrived.place], [0, 0]);
  positions = [{ position_info: { instrument: { underlying: 'BTC', instrument_type: 'perpetual_future', settlement_asset: 'USDC', kind: 'unexpected' }, qty: '5' } }];
  h.advance(1_000);
  await h.ex.tickJobs();
  assert.match(h.ex.jobView(blocked).reason ?? '', /持仓合约类别无效/);
  assert.deepEqual([h.binance.arrived.place, simulated.arrived.place], [0, 0]);
}));
const quoteWindowMs = DEFAULT_BUDGETS.pairQuoteWindowMs;

for (const [longVenue, shortVenue] of [['variational', 'binance'], ['binance', 'variational']] as const) {
  for (const [slowVenue, slowRead] of [
    ['binance', 'account'], ['binance', 'instrument'], ['variational', 'account'], ['variational', 'instrument'],
  ] as const) {
    test(`Var 双腿报价在 ${longVenue} 首腿、${slowVenue} ${slowRead} 慢时仍可预览并发送`, t => variationalPairFixture(async (h, variational) => {
      const slow = slowVenue === 'variational' ? variational : h.binance;
      const delayMs = quoteWindowMs + 1;
      const delayPrerequisite = async () => {
        // An RFQ started with the prerequisites finishes before this read is released.
        await new Promise<void>(resolve => setImmediate(resolve));
        h.advance(delayMs);
      };
      if (slowRead === 'account') {
        const account = slow.account.bind(slow);
        t.mock.method(slow, 'account', async (...args: Parameters<typeof account>) => {
          await delayPrerequisite();
          return account(...args);
        });
      } else {
        const instrument = slow.instrument.bind(slow);
        t.mock.method(slow, 'instrument', async (...args: Parameters<typeof instrument>) => {
          await delayPrerequisite();
          return instrument(...args);
        });
      }

      const quote = variational.quote.bind(variational);
      const rfq = t.mock.method(variational as VenueConnector, 'quote', async (symbol: string, options: QuoteOptions) => {
        // A CEX quote started alongside this RFQ would also fall outside the window.
        await Promise.resolve();
        h.advance(delayMs);
        return quote(symbol, options);
      });
      const ticket = { ...manual, longVenue, shortVenue };
      const start = h.clock.now;
      const plan = await h.ex.nativePreview(ticket, SESSION);
      assert.deepEqual(plan.legs.map(leg => [leg.venue, leg.quote.receivedAt]), [[longVenue, start + 3 * delayMs], [shortVenue, start + 3 * delayMs]]);
      h.ex.confirm(confirm(plan.id), SESSION);
      await h.ex.tickJobs();

      const [lead, hedge] = longVenue === 'variational' ? [variational, h.binance] : [h.binance, variational];
      assert.deepEqual([lead.arrived.place, hedge.calls.place], [1, 0]);
      assert.equal(slow.calls[slowRead], 2);
      assert.deepEqual(rfq.mock.calls.map(call => call.arguments[1].quantity), Array(4).fill(ticket.quantity));
      assert.equal(h.binance.calls.quote, 2);
    }));
  }
}

test('分时尾批按余量向 Var 询价，价差未达标保留任务，等尾批报价恢复', t => variationalPairFixture(async (h, variational) => {
  const quantities: (string | undefined)[] = [];
  let tailReady = false;
  const quote = variational.quote.bind(variational);
  t.mock.method(variational as VenueConnector, 'quote', async (symbol: string, options: QuoteOptions) => {
    quantities.push(options.quantity);
    variational.setBook(symbol, options.quantity === '0.002' && !tailReady
      ? { bid: '99700', ask: '99701' } : { bid: '99992', ask: '99993' });
    return quote(symbol, options);
  });
  const preview = await h.ex.nativePreview({ ...manual, shortVenue: 'variational', quantity: '0',
    automation: { timed: { totalQuantity: '0.006', maxQuantity: '0.004', intervalSec: 5, spreadPercent: '1', maxLegUsdt: '700' } } }, SESSION);
  h.ex.startNative(confirm(preview.id), SESSION);
  await h.ex.tickNative();
  assert.equal((await settle(h, h.ex.nativeState().jobs[0]!.id)).status, 'completed');
  await h.ex.tickNative();
  assert.deepEqual([...new Set(quantities)], ['0.004']);
  quantities.length = 0;
  h.advance(5_000);
  await h.ex.tickNative();
  assert.deepEqual(quantities, ['0.002']);
  assert.equal(h.ex.nativeState().jobs.length, 1);
  tailReady = true;
  h.advance(5_000);
  await h.ex.tickNative();
  const next = h.ex.nativeState().jobs.find(job => job.status === 'accepted')!;
  assert.equal((await settle(h, next.id)).status, 'completed');
  await h.ex.tickNative();
  assert.deepEqual([...new Set(quantities)], ['0.002']);
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'ended');
}));

test('Var 梯度以实际补仓量的报价判定开仓，整笔与余量报价达标方向互换', t => variationalPairFixture(async (h, variational) => {
  const level = { openPercent: '1', closePercent: '0.2', targetUsdt: '1000' };
  const ladder = { levels: [level], minOrderUsdt: '10', maxOrderUsdt: '600', repeat: false };
  const quantities: (string | undefined)[] = [];
  let worseQuantity = '0.004';
  let observedAt = 0;
  const quote = variational.quote.bind(variational);
  t.mock.method(variational as VenueConnector, 'quote', async (symbol: string, options: QuoteOptions) => {
    quantities.push(options.quantity);
    if (options.quantity === '0.006') observedAt = h.clock.now;
    if (options.quantity === '0.004') h.advance(200);
    variational.setBook(symbol, options.quantity !== worseQuantity ? { bid: '99992', ask: '99993' }
      : worseQuantity === '0.006' ? { bid: '99980', ask: '100001' } : { bid: '99700', ask: '99701' });
    return quote(symbol, options);
  });
  const preview = await h.ex.nativePreview({ ...manual, shortVenue: 'variational', quantity: '0',
    automation: { ...auto.automation, maxLegUsdt: level.targetUsdt, ladder } }, SESSION);
  h.ex.startNative(confirm(preview.id), SESSION);
  await h.ex.tickNative();
  const first = h.ex.nativeState().jobs[0]!;
  assert.equal(first.legs[0]!.plannedQuantity, '0.006');
  assert.equal((await settle(h, first.id)).status, 'completed');
  await h.ex.tickNative();
  h.advance(5000);
  await h.ex.tickNative();
  assert.deepEqual(quantities.slice(-2), ['0.006', '0.004']);
  assert.equal(h.ex.nativeState().jobs.length, 1);
  const current = h.ex.nativeState().rules[0]!.observation!;
  assert.equal(current.action, 'close');
  assert.equal(current.percent, spreadPercent('close', [{ bid: '99000', ask: '99001' }, { bid: '99992', ask: '99993' }]));
  assert.equal(current.at, observedAt);
  worseQuantity = '0.006';
  h.advance(5000);
  await h.ex.tickNative();
  const next = h.ex.nativeState().jobs.find(job => job.status === 'accepted');
  assert.equal(next?.legs[0]?.plannedQuantity, '0.004');
  assert.equal((await settle(h, next!.id)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.held, '0.01');
}));

test('Var 询价跨数量步长时有界重询，数量循环时等待，稳定后只接受同量报价', t => variationalPairFixture(async (h, variational) => {
  h.binance.setBook(manual.symbol, { bid: '97999', ask: '98000' });
  variational.setBook(manual.symbol, { bid: '99992', ask: '99993' });
  const ladder = { levels: [{ openPercent: '1', closePercent: '0.2', targetUsdt: '1000' }],
    minOrderUsdt: '10', maxOrderUsdt: '600', repeat: false };
  const { id } = await h.ex.nativePreview({ ...manual, shortVenue: 'variational', quantity: '0',
    automation: { ...auto.automation, maxLegUsdt: '1000', ladder } }, SESSION);
  h.ex.startNative(confirm(id), SESSION);
  await h.ex.tickNative();
  assert.equal((await settle(h, h.ex.nativeState().rules[0]!.jobId!)).status, 'completed');
  await h.ex.tickNative();
  const quote = variational.quote.bind(variational);
  const quantities: (string | undefined)[] = [];
  let oscillates = true;
  t.mock.method(variational as VenueConnector, 'quote', async (symbol: string, options: QuoteOptions) => {
    quantities.push(options.quantity);
    variational.setBook(symbol, oscillates && options.quantity === '0.003'
      ? { bid: '99992', ask: '99993' } : { bid: '100004', ask: '100005' });
    return quote(symbol, options);
  });
  h.advance(5000);
  await h.ex.tickNative();
  assert.deepEqual(quantities, ['0.006', '0.004', '0.003']);
  assert.equal(h.ex.nativeState().jobs.length, 1);
  oscillates = false;
  h.advance(5000);
  await h.ex.tickNative();
  const job = h.ex.nativeState().jobs.find(item => item.status === 'accepted')!;
  assert.equal(job.legs[0]!.plannedQuantity, '0.003');
  assert.equal((await settle(h, job.id)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.held, '0.009');
}));

test('Var 只平不开时大单价差未达标也检查实际降档小单的报价', t => variationalPairFixture(async (h, variational) => {
  h.binance.setBook(manual.symbol, { bid: '97999', ask: '98000' });
  variational.setBook(manual.symbol, { bid: '99992', ask: '99993' });
  const ladder = { minOrderUsdt: '10', maxOrderUsdt: '600', repeat: false, levels: [
    { openPercent: '1', closePercent: '0.2', targetUsdt: '1000' },
    { openPercent: '2', closePercent: '1', targetUsdt: '2000' },
  ] };
  const { id } = await h.ex.nativePreview({ ...manual, shortVenue: 'variational', quantity: '0',
    automation: { ...auto.automation, maxLegUsdt: '2000', ladder } }, SESSION);
  h.ex.startNative(confirm(id), SESSION);
  for (let i = 0; i < 2; i++) {
    await h.ex.tickNative();
    const job = h.ex.nativeState().rules[0]!.jobId!;
    assert.equal((await settle(h, job)).status, 'completed');
    await h.ex.tickNative();
    h.advance(5000);
  }
  assert.equal(h.ex.nativeState().rules[0]!.held, '0.012');
  h.ex.stopNative(id, { session: SESSION, requestId: randomUUID(), closeOnly: true });
  h.binance.setBook(manual.symbol, { bid: '100000', ask: '100001' });
  const quote = variational.quote.bind(variational);
  const rfq = t.mock.method(variational as VenueConnector, 'quote', async (symbol: string, options: QuoteOptions) => {
    variational.setBook(symbol, options.quantity === '0.002'
      ? { bid: '100899', ask: '100900' } : { bid: '101099', ask: '101100' });
    return quote(symbol, options);
  });
  await h.ex.tickNative();
  assert.deepEqual(rfq.mock.calls.slice(0, 2).map(call => call.arguments[1].quantity), ['0.006', '0.002']);
  const job = h.ex.nativeState().jobs.find(job => job.status === 'accepted')!;
  assert.deepEqual([job.action, job.legs[0]!.plannedQuantity], ['close', '0.002']);
  assert.equal((await settle(h, job.id)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.held, '0.01');
}));

test('Var 冷合约目录与按量询价并发，同窗首份询价可直接用于页面预览', t => variationalPairFixture(async (h, variational) => {
  let finishDirectory!: () => void;
  const directory = new Promise<void>(resolve => { finishDirectory = resolve; });
  const blockingMs = 23_500;
  const quote = variational.quote.bind(variational);
  const rfq = t.mock.method(variational, 'quote', async (...args: Parameters<typeof quote>) => {
    await directory;
    return quote(...args);
  });
  const instrument = variational.instrument.bind(variational);
  t.mock.method(variational, 'instrument', async (...args: Parameters<typeof instrument>) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(rfq.mock.callCount(), 1);
    h.advance(blockingMs);
    finishDirectory();
    return instrument(...args);
  });
  const startedAt = h.clock.now;
  const preview = await h.ex.nativePreview(mixedPairTicket, SESSION);
  assert.equal(rfq.mock.callCount(), 1);
  assert.deepEqual(preview.legs.map(leg => leg.quote.receivedAt), Array(2).fill(startedAt + blockingMs));
}));

test('Var 首份询价超过半个同窗时先补询再读 CEX，给 CEX 读取留出余量', t => variationalPairFixture(async (h, variational) => {
  const waitedMs = 1_000, cexReadMs = 600;
  assert.ok(waitedMs <= quoteWindowMs && waitedMs + cexReadMs > quoteWindowMs);
  const rfq = t.mock.method(variational, 'quote');
  const instrument = variational.instrument.bind(variational);
  t.mock.method(variational, 'instrument', async (...args: Parameters<typeof instrument>) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(rfq.mock.callCount(), 1);
    h.advance(waitedMs);
    return instrument(...args);
  });
  const quote = h.binance.quote.bind(h.binance);
  t.mock.method(h.binance, 'quote', async (...args: Parameters<typeof quote>) => {
    h.advance(cexReadMs);
    return quote(...args);
  });
  const startedAt = h.clock.now;
  const preview = await h.ex.nativePreview(mixedPairTicket, SESSION);
  assert.equal(rfq.mock.callCount(), 2);
  assert.deepEqual(preview.legs.map(leg => leg.quote.receivedAt).sort((a, b) => a - b), [startedAt + waitedMs, startedAt + waitedMs + cexReadMs]);
}));

test('Var 询价来源时间滞后超过半个同窗时也补询，跨窗拒绝附带时间差', t => variationalPairFixture(async (h, variational) => {
  let lagMs = quoteWindowMs / 2 + 1;
  const quote = variational.quote.bind(variational);
  const rfq = t.mock.method(variational, 'quote', async (...args: Parameters<typeof quote>) => {
    const book = await quote(...args);
    return { ...book, sourceTime: book.receivedAt - lagMs };
  });
  await h.ex.nativePreview(mixedPairTicket, SESSION);
  assert.equal(rfq.mock.callCount(), 2);

  lagMs = quoteWindowMs / 2;
  await h.ex.nativePreview(mixedPairTicket, SESSION);
  assert.equal(rfq.mock.callCount(), 3, '恰好半个同窗时沿用首份询价');

  lagMs = quoteWindowMs + 1;
  await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code: 'quote_window', message: new RegExp(`接收相差 0 毫秒，来源相差 ${lagMs} 毫秒`) });
}));

test('Var 冷目录和两轮 RFQ 合计超过 30 秒仍可预览，活动委托先于持仓读取', t => fixture(async h => {
  const now = () => h.clock.now;
  const wallet = '0x111122223333444455556666777788889999aaaa';
  const token = fakeVariationalToken(now() + 3_600_000, 'cold-preview', wallet);
  let verified = { token, address: wallet };
  const ticket = { ...mixedPairTicket, quantity: '0.02' };
  const accountRequests: string[] = [];
  let sizedQuotes = 0, hasPosition = false, confirmFill = false;
  const fetcher: Parameters<typeof createVariationalSession>[0]['fetcher'] = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/api/me') return Response.json(verified);
    if (path === '/api/orders/v2') {
      accountRequests.push('orders');
      if (confirmFill) hasPosition = true;
      return Response.json([]);
    }
    if (path === '/api/positions') {
      accountRequests.push('positions');
      return Response.json(hasPosition ? [{
        position_info: { qty: '0.02', instrument: { underlying: 'BTC', instrument_type: 'perpetual_future', settlement_asset: 'USDC' } },
      }] : []);
    }
    if (path === '/api/quotes/indicative') {
      const { qty, instrument } = JSON.parse(String(init.body));
      const delay = qty === ticket.quantity ? (++sizedQuotes === 1 ? 0 : 9_700) : 9_800;
      if (delay) {
        await new Promise<void>(resolve => setImmediate(resolve));
        h.advance(delay);
      }
      return Response.json({
        qty, instrument, quote_id: 'preview-rfq', timestamp: new Date(now()).toISOString(), bid: '99010', ask: '99011', mark_price: '99010',
        qty_limits: { bid: { min_qty: '0.001', max_qty: '100', min_qty_tick: '0.001' }, ask: { min_qty: '0.001', max_qty: '100', min_qty_tick: '0.001' } },
      });
    }
    assert.fail(`请求了意外的 Var 端点 ${path}`);
  };
  const session = createVariationalSession({ dir: h.dir, now, fetcher, log: () => {} });
  try {
    await session.update({ token, revision: 0 });
    const connector = createVariationalConnector({
      session, now, fetcher,
      statsFetch: async () => {
        await new Promise<void>(resolve => setImmediate(resolve));
        h.advance(11_500);
        return Response.json({
          listings: [{ ticker: 'BTC-PERP', contract_type: 'perpetual', name: 'Bitcoin', mark_price: '99010', funding: { interval_seconds: 3600 } }],
        });
      },
    });
    h.ex.close();
    const offlineConnector: VenueConnector = {
      ...connector,
      capabilities: { ...connector.capabilities, transport: 'simulated' },
      account: (binding, symbols, options) => connector.account({ ...binding, environment: 'mainnet' }, symbols, options),
    };
    h.ex = createExecutor({ store: h.store, connectors: [h.binance, offlineConnector], now, nativeRules: createNativeRules });
    assert.equal(h.ex.acquire(), true);
    const binding = { venue: 'variational', environment: 'simulated', accountId: wallet, accountMode: 'one-way', credentialVersion: 1 } as const;
    h.ex.registerAccount(binding);
    const startedAt = now();
    const preview = await h.ex.nativePreview(ticket, SESSION);
    assert.equal(now() - startedAt, 31_000);
    assert.equal(sizedQuotes, 2);
    assert.deepEqual(preview.legs.map(leg => leg.quote.receivedAt), [now(), now()]);
    assert.deepEqual(accountRequests, ['orders', 'positions', 'orders', 'positions'], '长时间等待后两家账户重新核对');

    confirmFill = true;
    const account = await offlineConnector.account(binding, [ticket.symbol], { signal: new AbortController().signal });
    assert.deepEqual(account.positions, [{ symbol: ticket.symbol, side: 'long', quantity: '0.02' }]);
    assert.deepEqual(accountRequests.slice(-2), ['orders', 'positions']);

    await t.test('会话改绑时旧预览无法确认或建立任务锁', async st => {
      const { rename } = fsPromises;
      const path = join(h.dir, VARIATIONAL_SESSION_FILE);
      const blocked = st.mock.fn(() => {
        assert.throws(() => h.ex.confirm(confirm(preview.id), SESSION), { code: 'binding_changed' });
      });
      const swap = st.mock.method(fsPromises, 'rename', async (from: string, to: string) => {
        if (to === path) blocked();
        return rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        const address = '0x222233334444555566667777888899990000aaaa';
        verified = { address, token: fakeVariationalToken(now() + 3_600_000, 'next-wallet', address) };
        await session.update({ token: verified.token, revision: session.current().revision });
      } finally {
        swap.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(blocked.mock.callCount(), 1);
      assert.throws(() => h.ex.confirm(confirm(preview.id), SESSION), { code: 'binding_changed' });
      assert.equal(h.store.db.prepare('SELECT count(*) AS count FROM locks').get()?.count, 0);
    });
  } finally { session.stop(); }
}));

test('Var 交互预览用总时限中止第二次询价且不保存预览', t => variationalPairFixture(async (h, variational) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let releaseRules!: () => void;
  const pausedRules = new Promise<void>(resolve => { releaseRules = resolve; });
  const instrument = variational.instrument.bind(variational);
  t.mock.method(variational, 'instrument', async (...args: Parameters<typeof instrument>) => {
    await pausedRules;
    return instrument(...args);
  });
  let startRetry!: (signal: AbortSignal) => void;
  const retry = new Promise<AbortSignal>(resolve => { startRetry = resolve; });
  const quote = variational.quote.bind(variational);
  let quotes = 0;
  t.mock.method(variational, 'quote', async (...args: Parameters<typeof quote>) => {
    if (++quotes === 1) return quote(...args);
    startRetry(args[1].signal);
    return new Promise<never>(() => {});
  });
  const preview = h.ex.nativePreview(mixedPairTicket, SESSION);
  const failed = assert.rejects(preview, { status: 504, code: 'native_preview_timeout' });
  await new Promise<void>(resolve => setImmediate(resolve));
  h.advance(30_000);
  t.mock.timers.tick(30_000);
  releaseRules();
  const transportSignal = await retry;
  t.mock.timers.tick(25_000);
  await failed;
  assert.equal(transportSignal.aborted, true);
  assert.equal(h.store.db.prepare('SELECT count(*) AS count FROM previews').get()?.count, 0);
}));

for (const positionChanged of [false, true]) {
  test(`Var 等待合约规则后刷新过期账户快照（${positionChanged ? '反向仓位拒发' : '账户状态有效可发'}）`, t => variationalPairFixture(async (h, variational) => {
    h.binance.setPositionMode(SIM_ACCOUNTS.binance, manual.symbol, 'one-way');
    const preview = await h.ex.nativePreview(mixedPairTicket, SESSION);
    const { job } = h.ex.confirm(confirm(preview.id), SESSION);
    const instrument = variational.instrument.bind(variational);
    t.mock.method(variational, 'instrument', async (...args: Parameters<typeof instrument>) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      h.advance(DEFAULT_BUDGETS.sendQuoteMaxAgeMs + 1);
      if (positionChanged) h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'short', '0.01');
      return instrument(...args);
    });
    await h.ex.tickJobs();
    assert.equal(h.binance.calls.account, 3);
    assert.deepEqual([h.binance.arrived.place, variational.arrived.place], [positionChanged ? 0 : 1, 0]);
    if (positionChanged) assert.match(h.ex.jobView(job.id).reason ?? '', /单向模式已有反向仓位/);
  }));
}

test('Var 配对的最终发送在两腿行情仍有效时也会拒绝过期的账户快照', t => variationalPairFixture(async (h, variational) => {
  const plan = await h.ex.nativePreview(mixedPairTicket, SESSION);
  const { job } = h.ex.confirm(confirm(plan.id), SESSION);
  const quoteDelayMs = 1_000;
  const quote = variational.quote.bind(variational);
  t.mock.method(variational, 'quote', async (...args: Parameters<typeof quote>) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    h.advance(quoteDelayMs);
    return quote(...args);
  });
  const place = h.binance.place.bind(h.binance);
  t.mock.method(h.binance, 'place', async (...args: Parameters<typeof place>) => {
    h.advance(DEFAULT_BUDGETS.sendQuoteMaxAgeMs - quoteDelayMs + 1);
    return place(...args);
  });
  await h.ex.tickJobs();
  const view = h.ex.jobView(job.id);
  assert.match(view.legs[0].operation?.note ?? '', /账户快照已过期/);
  await h.ex.tickJobs();
  assert.match(h.ex.jobView(job.id).reason ?? '', /账户快照已过期/);
  assert.deepEqual([h.binance.arrived.place, variational.arrived.place], [0, 0]);
}));

test('CEX 首腿最终发送时拒绝 Var 对冲账户刚失效的配对', t => variationalPairFixture(async (h, variational) => {
  let bound = true;
  (variational as VenueConnector).matchesBinding = () => bound;
  const { id } = await h.ex.nativePreview(mixedPairTicket, SESSION);
  const { job } = h.ex.confirm(confirm(id), SESSION);
  const place = h.binance.place.bind(h.binance);
  t.mock.method(h.binance, 'place', (...args: Parameters<typeof place>) => {
    bound = false;
    return place(...args);
  });
  await h.ex.tickJobs();
  assert.match(h.ex.jobView(job.id).legs[0].operation?.note ?? '', /Variational 账户绑定暂不可用/);
  assert.deepEqual([h.binance.arrived.place, variational.arrived.place], [0, 0]);
}));

for (const [field, lag, code, reason] of [
  ['sourceTime', Math.max(DEFAULT_BUDGETS.previewQuoteMaxAgeMs, DEFAULT_BUDGETS.sendQuoteMaxAgeMs) + 1, 'quote_stale', /盘口已过期/],
  ['sourceTime', quoteWindowMs + 1, 'quote_window', /两腿盘口时间相差超过/],
  ['receivedAt', quoteWindowMs + 1, 'quote_window', /两腿盘口时间相差超过/],
  ['connectionGeneration', 1, 'quote_incomplete', /行情连接已切换/],
] as const) {
  test(`Var 双腿报价遇到 ${field} 的 ${code} 时不发送也不调用下单`, t => variationalPairFixture(async (h, variational) => {
    const plan = await h.ex.nativePreview(mixedPairTicket, SESSION);
    const cex: VenueConnector = h.binance;
    cex.quoteCurrent = book => book.connectionGeneration === h.binance.connectionGeneration;
    const quote = h.binance.quote.bind(h.binance);
    t.mock.method(h.binance, 'quote', async (...args: Parameters<typeof quote>) => {
      const book = await quote(...args);
      return { ...book, [field]: book[field]! - lag };
    });

    await assert.rejects(h.ex.nativePreview(mixedPairTicket, SESSION), { code });
    const { job } = h.ex.confirm(confirm(plan.id), SESSION);
    await h.ex.tickJobs();
    assert.match(h.ex.jobView(job.id).reason ?? '', reason);
    assert.deepEqual([h.binance.calls.place, variational.calls.place], [0, 0]);
    assert.deepEqual([h.binance.calls.quote, variational.calls.quote], [3, 3]);
  }));
}

for (const lagging of ['binance', 'variational'] as const) test(`Var 双腿报价（${lagging} 滞后）过期时不发送、期限内重新取价，恢复后照常发送，到期仍过期才结束`, t => variationalPairFixture(async (h, variational) => {
  const venue = lagging === 'binance' ? h.binance : variational;
  const quote = venue.quote.bind(venue);
  let lag = DEFAULT_BUDGETS.sendQuoteMaxAgeMs + 1_681;
  t.mock.method(venue, 'quote', async (...args: Parameters<typeof quote>) => {
    const book = await quote(...args);
    return { ...book, sourceTime: (book.sourceTime ?? book.receivedAt) - lag };
  });
  for (const recover of [true, false]) {
    lag = 0;
    const plan = await h.ex.nativePreview(mixedPairTicket, SESSION);
    lag = DEFAULT_BUDGETS.sendQuoteMaxAgeMs + 1_681;
    const { job } = h.ex.confirm(confirm(plan.id), SESSION);
    const places = variational.calls.place, cexPlaces = h.binance.calls.place;
    await h.ex.tickJobs();
    const waiting = h.ex.jobView(job.id);
    assert.notEqual(waiting.status, 'failed');
    assert.match(waiting.reason ?? '', /盘口已过期/);
    assert.deepEqual([h.binance.calls.place - cexPlaces, variational.calls.place - places], [0, 0]);
    if (recover) {
      lag = 0;
      for (let i = 0; i < 5 && variational.calls.place === places; i++) await h.ex.tickJobs();
      assert.equal(variational.calls.place - places, 1);
      for (let i = 0; i < 10 && h.ex.jobView(job.id).status !== 'completed'; i++) await h.ex.tickJobs();
      assert.equal(h.ex.jobView(job.id).status, 'completed');
    } else {
      h.advance(job.deadlineAt - h.clock.now);
      await h.ex.tickJobs();
      const ended = h.ex.jobView(job.id);
      assert.equal(ended.status, 'failed');
      assert.equal(ended.endCode, 'native_pre_send');
      assert.match(ended.reason ?? '', /任务已超过最长执行时间，未发送/);
      assert.deepEqual([h.binance.calls.place - cexPlaces, variational.calls.place - places], [0, 0]);
    }
  }
}));

test('Var 双腿报价等待账户时到达任务期限则结束且不再询价或下单', t => variationalPairFixture(async (h, variational) => {
  const plan = await h.ex.nativePreview(mixedPairTicket, SESSION);
  const { job } = h.ex.confirm(confirm(plan.id), SESSION);
  const account = h.binance.account.bind(h.binance);
  t.mock.method(h.binance, 'account', async (...args: Parameters<typeof account>) => {
    h.advance(job.deadlineAt - h.clock.now);
    return account(...args);
  });

  await h.ex.tickJobs();
  const ended = h.ex.jobView(job.id);
  assert.equal(ended.status, 'failed');
  assert.match(ended.reason ?? '', /任务已超过最长执行时间/);
  assert.deepEqual([h.binance.calls.quote, variational.calls.quote], [1, 1]);
  assert.deepEqual([h.binance.calls.place, variational.calls.place], [0, 0]);
}));

for (const openStrategy of ['immediate', 'sustained-30s'] as const) {
  const sustained = openStrategy === 'sustained-30s';
  test(`生产原生轮询串行处理 12 条${sustained ? '持续规则并在断档后重新计时' : '即时规则，保持 5 秒等待'}`, { timeout: 10_000 }, t => executionFixture(async (h, hooks) => {
    const symbols = Array.from({ length: 12 }, (_, index) => `POLL${index + 1}USDT`);
    const bn = h.binance.instruments.get(manual.symbol)!, by = h.bybit.instruments.get(manual.symbol)!;
    for (const symbol of symbols) {
      h.binance.listInstrument({ ...bn, symbol }, { bid: '98999', ask: '99000' });
      h.bybit.listInstrument({ ...by, symbol }, { bid: '99990', ask: '99991' });
      h.binance.setPositionMode(SIM_ACCOUNTS.binance, symbol, 'one-way');
      h.bybit.setPositionMode(SIM_ACCOUNTS.bybit, symbol, 'one-way');
      const ticket = { ...auto, symbol, automation: { ...auto.automation, ...(sustained ? { openStrategy } : {}) } };
      h.ex.startNative(confirm((await h.ex.nativePreview(ticket, SESSION)).id), SESSION);
    }

    let monotonic = 0;
    t.mock.method(performance, 'now', () => monotonic);
    const readBooks = hooks.books;
    let reading = false;
    t.mock.method(hooks, 'books', async (...args: Parameters<typeof readBooks>) => {
      assert.equal(reading, false, '规则盘口按顺序读取');
      reading = true;
      try {
        // Simulate a slow round with a slower wall clock. Scheduling must follow elapsed time.
        monotonic += 500;
        h.advance(250);
        return await readBooks(...args);
      } finally { reading = false; }
    });

    let stopped = false, wakePortfolio!: () => void;
    const portfolioWait = new Promise<void>(resolve => { wakePortfolio = resolve; });
    const rounds: { wait: number; accepted: number; monotonic: number }[] = [];
    await h.ex.nativeLoop({
      stopped: () => stopped,
      async pause(ms) {
        if (ms === 500 || ms === 30_000) return portfolioWait;
        rounds.push({ wait: ms, accepted: h.ex.nativeState().jobs.length, monotonic });
        if (rounds.length === (sustained ? 8 : 1)) {
          stopped = true;
          wakePortfolio();
          return;
        }
        const gap = rounds.length === 2 ? DEFAULT_BUDGETS.sendQuoteMaxAgeMs : 0;
        monotonic += ms + gap;
        // Restore the lagged clock after each pass so subsequent simulated source stamps stay fresh.
        h.advance(ms + gap + symbols.length * 250);
      },
    });

    assert.equal(rounds[0]!.monotonic, 6_000);
    assert.deepEqual(rounds.map(round => round.wait), sustained ? [1, 1, 1, 1, 1, 1, 1, 5_000] : [5_000]);
    assert.deepEqual(rounds.map(round => round.accepted), sustained ? [0, 0, 0, 0, 0, 0, 0, 12] : [12]);
    assert.deepEqual(h.ex.nativeState().jobs.map(job => job.legs[0].symbol).reverse(), symbols);
  }));
}

test('原生手动开平仓按实际币量配平，幂等确认与旧市场隔离', () => fixture(async h => {
  const hedge = h.bybit.instruments.get(manual.symbol)!;
  hedge.contractSize = '0.01'; hedge.quantityStep = '1'; hedge.minQuantity = '1';
  await assert.rejects(h.ex.nativePreview({ ...manual, quantity: '0.001' }, SESSION), /数量步长/);
  await assert.rejects(h.ex.nativePreview({ ...manual, shortVenue: 'binance' }, SESSION), /不同/);
  await assert.rejects(h.ex.preview({ market: 'native', preset: 'cross-exchange', legs: [], action: 'open', timeoutMs: 60000 }, SESSION));
  const plan = await h.ex.nativePreview(manual, SESSION);
  assert.deepEqual(plan.legs.map(leg => leg.quantity), ['0.01', '1']);
  assert.ok(plan.legs.every(leg => !('accountKey' in leg) && leg.accountId.startsWith('***')));
  const cmd = confirm(plan.id), id = h.ex.confirm(cmd, SESSION).job.id;
  assert.equal(h.ex.confirm(cmd, SESSION).job.id, id);
  assert.equal((await settle(h, id)).status, 'completed');
  assert.equal(h.ex.recentJobs(20, 'oil').length, 0);
  const closing = await h.ex.nativePreview({ ...manual, action: 'close' }, SESSION);
  assert.deepEqual(closing.legs.map(leg => [leg.orderSide, leg.reduceOnly]), [['sell', true], ['buy', true]]);
  assert.equal((await settle(h, h.ex.confirm(confirm(closing.id), SESSION).job.id)).market, 'native');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, manual.symbol, 'short'), '0');
}));

test('原生首腿部分成交小于对冲步长时保留合约锁并报告基础币残差', () => fixture(async h => {
  h.bybit.instruments.get(manual.symbol)!.quantityStep = '0.01';
  const plan = await h.ex.nativePreview(manual, SESSION);
  assert.equal(plan.legs[0]!.nativeLead?.tif, 'fok');
  // Inject an anomalous venue fill even though the executor requested all-or-none.
  const place = h.binance.place.bind(h.binance);
  h.binance.place = (binding, order, opts) => {
    assert.equal(order.timeInForce, 'fok');
    return place(binding, { ...order, timeInForce: 'ioc' }, opts);
  };
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.001' });
  const job = await settle(h, h.ex.confirm(confirm(plan.id), SESSION).job.id);
  assert.equal(job.status, 'attention'); assert.equal(job.locked, true);
  assert.match(job.reason!, /0\.001 BTC/); assert.equal(h.bybit.arrived.place, 0);
}));

test('自动规则在可成交边界触发；持仓重启仍归同一规则，只平实际成交的数量', () => fixture(async h => {
  const oldManual = await h.ex.nativePreview(manual, SESSION);
  const setup = await h.ex.nativePreview(auto, SESSION);
  assert.throws(() => h.ex.confirm(confirm(setup.id), SESSION), /自动规则/);
  const start = confirm(setup.id);
  assert.throws(() => h.ex.startNative(start, 'unrelated-session'), /不属于/);
  assert.equal(h.ex.startNative(start, SESSION).duplicate, false);
  assert.equal(h.ex.startNative(start, SESSION).duplicate, true);
  assert.throws(() => h.ex.confirm(confirm(oldManual.id), SESSION), /占用/);
  h.bybit.setBook(manual.symbol, { bid: '99990', ask: '99993' }); // just below the 1% opening threshold
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 0);
  h.bybit.setBook(manual.symbol, { bid: '99992', ask: '99993' });
  await Promise.all([h.ex.tickNative(), h.ex.tickNative()]);
  const opening = h.ex.nativeState().jobs[0]!;
  assert.equal(opening.action, 'open');
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.006' });
  assert.equal((await settle(h, opening.id)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.held, '0.006');
  h.ex.close(); h.restart(); assert.ok(h.ex.acquire());
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'holding');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 1);
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await h.ex.tickNative();
  const close = h.ex.nativeState().jobs.find(job => job.action === 'close')!;
  assert.equal(close.legs[0]?.plannedQuantity, '0.006');
  assert.equal((await settle(h, close.id)).status, 'completed');
  await h.ex.tickNative(); await h.ex.tickNative();
  const state = h.ex.nativeState();
  assert.equal(state.rules[0]?.phase, 'ended'); assert.equal(state.rules[0]?.completed, 1);
  assert.equal(state.rules[0]?.held, '0'); assert.equal(state.jobs.length, 2);
}));

test('即时开仓要求两腿盘口新鲜、同窗且属于各自当前连接代次', () => fixture(async h => {
  h.binance.setBook(manual.symbol, { bid: '98999', ask: '99000' });
  h.bybit.setBook(manual.symbol, { bid: '99990', ask: '99991' }); // exactly 1% above the long ask
  h.bybit.connectionGeneration = 5;
  const id = (await h.ex.nativePreview(auto, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION);

  const staysWaiting = async (note: RegExp) => {
    await h.ex.tickNative();
    const { jobs, rules: [rule] } = h.ex.nativeState();
    assert.deepEqual(jobs, []);
    assert.equal(rule!.phase, 'waiting');
    assert.equal(rule!.observation, null);
    assert.match(rule!.note, note);
  };
  const { sendQuoteMaxAgeMs, pairQuoteWindowMs } = DEFAULT_BUDGETS;
  const bybitQuote = h.bybit.quote.bind(h.bybit);
  for (const timestamp of ['sourceTime', 'receivedAt'] as const) {
    for (const [age, note] of [
      [sendQuoteMaxAgeMs + 1, /盘口已过期/],
      [pairQuoteWindowMs + 1, /不在同一时间窗/],
    ] as const) {
      h.bybit.quote = async (...args) => ({ ...await bybitQuote(...args), [timestamp]: h.clock.now - age });
      await staysWaiting(note);
    }
  }
  h.bybit.quote = bybitQuote;

  for (const venue of [h.binance, h.bybit]) {
    const connector: VenueConnector = venue;
    connector.quoteCurrent = quote => quote.connectionGeneration === venue.connectionGeneration;
    const quote = venue.quote.bind(venue);
    venue.quote = async (...args) => {
      const previous = await quote(...args);
      venue.connectionGeneration++;
      return previous;
    };
    await staysWaiting(/行情连接已切换/);
    venue.quote = quote;
  }

  for (const venue of [h.binance, h.bybit]) venue.setBook(manual.symbol, { ageMs: sendQuoteMaxAgeMs });
  await h.ex.tickNative();
  const { jobs, rules: [rule] } = h.ex.nativeState();
  assert.equal(jobs.length, 1);
  assert.equal(rule!.jobId, jobs[0]!.id);
  assert.deepEqual(rule!.observation, { action: 'open', at: h.clock.now, percent: '1' });
  assert.deepEqual(jobs[0]!.legs.map(leg => [leg.venue, leg.orderSide, leg.priceBound]), [
    ['binance', 'buy', '99099'], ['bybit', 'sell', '99890.01'],
  ]);
}));

test('同账户同合约的两条规则争用时，只有胜出规则可受理任务和持有仓位', () => fixture(async h => {
  const otherSession = 'test-session-0002';
  const reversed = { ...auto, longVenue: auto.shortVenue, shortVenue: auto.longVenue };
  const [first, second] = await Promise.all([
    h.ex.nativePreview(auto, SESSION), h.ex.nativePreview(reversed, otherSession),
  ]);
  const winner = confirm(first.id), contender = confirm(second.id);
  const [accepted, rejected] = await Promise.allSettled([
    Promise.resolve().then(() => h.ex.startNative(winner, SESSION)),
    Promise.resolve().then(() => h.ex.startNative(contender, otherSession)),
  ]);
  assert.equal(accepted.status, 'fulfilled');
  assert.equal(accepted.value.duplicate, false);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason.code, 'native_owned');
  assert.equal(h.ex.startNative(winner, SESSION).duplicate, true);

  await h.ex.tickNative();
  const { jobs, rules } = h.ex.nativeState();
  assert.equal(jobs.length, 1);
  assert.deepEqual(rules.map(rule => [rule.id, rule.jobId]), [[first.id, jobs[0]!.id]]);
  const opening = await settle(h, jobs[0]!.id);
  assert.equal(opening.status, 'completed');
  assert.equal(opening.locked, false);
  await h.ex.tickNative();
  const [holding] = h.ex.nativeState().rules;
  assert.equal(holding!.id, first.id);
  assert.equal(holding!.phase, 'holding');
  assert.equal(holding!.held, '0.01');
  assert.throws(() => h.ex.startNative(contender, otherSession), { code: 'native_owned' });
}));

test('自动触发核对行情、持仓与持久化受理编号，重启后不重复开仓', () => fixture(async h => {
  await assert.rejects(h.ex.nativePreview({ ...auto, automation: { ...auto.automation, maxLegUsdt: '5' } }, SESSION), /名义额/);
  const start = confirm((await h.ex.nativePreview(auto, SESSION)).id);
  h.ex.startNative(start, SESSION);
  h.bybit.setBook(manual.symbol, { ageMs: 30_000 });
  await h.ex.tickNative(); assert.equal(h.ex.nativeState().jobs.length, 0);
  h.bybit.setBook(manual.symbol, { ageMs: 0 });
  await h.ex.tickNative();
  const open = h.ex.nativeState().jobs[0]!;
  await settle(h, open.id);
  // The exchange has settled but the rule has not seen the fill yet. Its job ID was committed with the job.
  assert.equal(h.ex.nativeState().rules[0]!.jobId, open.id);
  h.ex.close(); h.restart(); assert.ok(h.ex.acquire()); await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.held, '0.01');
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', '0.02');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'review');
  assert.match(h.ex.nativeState().rules[0]!.note, /规则持有/);
  assert.equal(h.ex.nativeState().jobs.length, 1); assert.equal(h.bybit.arrived.place, 1);
  assert.equal(h.ex.stopNative(start.previewId).phase, 'ended');
  assert.equal(h.ex.stopNative(start.previewId).phase, 'ended');
}));

test('确认结果查询只返回本会话的原生预览、规则和任务，查询本身不下单', () => fixture(async h => {
  const cmd = confirm((await h.ex.nativePreview(manual, SESSION)).id);
  const query = { kind: 'manual', requestId: cmd.requestId, previewId: cmd.previewId };
  assert.equal(h.ex.nativeRequestStatus(query, SESSION).state, 'available');
  assert.equal(h.ex.nativeRequestStatus(query, 'another-session').state, 'unknown');
  assert.equal(h.ex.nativeRequestStatus({ ...query, kind: 'auto' }, SESSION).state, 'unknown');
  assert.equal(h.ex.nativeState().jobs.length, 0);
  const job = h.ex.confirm(cmd, SESSION).job;
  assert.deepEqual(h.ex.nativeRequestStatus(query, SESSION), { state: 'accepted', id: job.id });
  assert.equal(h.ex.nativeRequestStatus(query, 'another-session').state, 'unknown');
  await settle(h, job.id);
  const close = confirm((await h.ex.nativePreview({ ...manual, action: 'close' }, SESSION)).id);
  const closing = h.ex.confirm(close, SESSION); await settle(h, closing.job.id);
  const setup = confirm((await h.ex.nativePreview(auto, SESSION)).id);
  const setupQuery = { kind: 'auto', previewId: setup.previewId, requestId: setup.requestId };
  h.ex.startNative(setup, SESSION); h.ex.stopNative(setup.previewId);
  assert.deepEqual(h.ex.nativeRequestStatus(setupQuery, SESSION), { state: 'accepted', id: setup.previewId });
  assert.equal(h.ex.nativeRequestStatus(setupQuery, 'another-session').state, 'unknown');
  const pending = await h.ex.nativePreview(manual, SESSION);
  h.advance(Math.max(1, pending.expiresAt - h.clock.now + 1));
  assert.equal(h.ex.nativeRequestStatus({ ...query, requestId: randomUUID(), previewId: pending.id }, SESSION).state, 'expired');
}));

test('规则与任务同库受理，规则进度写入失败回滚任务、锁、事件、命令和预览消费', () => fixture(async h => {
  const id = (await h.ex.nativePreview(auto, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION);
  h.store.db.exec(`CREATE TEMP TRIGGER reject_progress BEFORE UPDATE ON native_spread_rules
    WHEN json_extract(NEW.json,'$.phase')='working' BEGIN
      SELECT CASE WHEN EXISTS (SELECT 1 FROM jobs WHERE id=json_extract(NEW.json,'$.pending.jobId'))
        THEN RAISE(ABORT,'模拟进度写入失败') ELSE RAISE(ABORT,'任务尚未写入') END;
    END;`);
  await h.ex.tickNative();
  const [rule] = h.ex.nativeState().rules;
  assert.equal(rule!.phase, 'review');
  assert.match(rule!.note, /模拟进度写入失败/);
  assert.equal(rule!.jobId, null);
  assert.deepEqual(h.ex.nativeState().jobs, []);
  for (const table of ['jobs', 'locks', 'commands', 'operations']) {
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()!.n, 0);
  }
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='job-accepted'").get()!.n, 0);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM previews WHERE consumed_job IS NOT NULL').get()!.n, 0);
  h.ex.close(); h.restart(); assert.ok(h.ex.acquire());
  await h.ex.tickNative();
  const state = h.ex.nativeState();
  assert.deepEqual(state.rules.map(rule => [rule.id, rule.phase, rule.jobId, rule.held, rule.completed]), [[id, 'review', null, '0', 0]]);
  assert.deepEqual(state.jobs, []);
  assert.equal(h.binance.arrived.place + h.bybit.arrived.place, 0);
}));

test('只还原过时的独立规则文件不恢复轮数，主账本保留原启动结果和完整开平', () => fixture(async h => {
  const cmd = confirm((await h.ex.nativePreview(auto, SESSION)).id);
  h.ex.startNative(cmd, SESSION);
  const waiting = h.store.db.prepare('SELECT * FROM native_spread_rules WHERE id=?').get(cmd.previewId)!;
  await h.ex.tickNative(); await settle(h, h.ex.nativeState().jobs[0]!.id); await h.ex.tickNative();
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await h.ex.tickNative(); await settle(h, h.ex.nativeState().jobs.find(j => j.action === 'close')!.id); await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.completed, 1);
  h.ex.close();
  const stale = new DatabaseSync(join(h.dir, 'native-spread.sqlite'));
  stale.exec('CREATE TABLE rules(id TEXT, request TEXT, session TEXT, ended INTEGER, json TEXT)');
  stale.prepare('INSERT INTO rules VALUES(?,?,?,?,?)').run(waiting.id!, waiting.request!, waiting.session!, waiting.ended!, waiting.json!);
  stale.close();
  h.restart(); assert.ok(h.ex.acquire());
  h.bybit.setBook(manual.symbol, { bid: '99992', ask: '99993' }); await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 2);
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'ended');
  assert.deepEqual(h.ex.nativeRequestStatus({ kind: 'auto', previewId: cmd.previewId, requestId: cmd.requestId }, SESSION), { state: 'accepted', id: cmd.previewId });
}));

test('首腿发送前按最新盘口拒绝超预算，零成交仍等下一次机会，平仓未成交时可安全停止', () => fixture(async h => {
  const spec = { ...auto, automation: { ...auto.automation, maxLegUsdt: '1000' } };
  const id = (await h.ex.nativePreview(spec, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION); await h.ex.tickNative();
  const first = h.ex.nativeState().jobs[0]!;
  h.bybit.setBook(manual.symbol, { bid: '101000', ask: '101001' });
  assert.equal((await settle(h, first.id)).endCode, 'native_budget');
  assert.equal(h.binance.arrived.place, 0); assert.equal(h.bybit.arrived.place, 0);
  await h.ex.tickNative(); assert.equal(h.ex.nativeState().rules[0]?.phase, 'waiting');
  h.bybit.setBook(manual.symbol, { bid: '99992', ask: '99993' });
  await h.ex.tickNative(); const open = h.ex.nativeState().jobs.find(job => job.status === 'accepted')!;
  await settle(h, open.id); await h.ex.tickNative();
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await h.ex.tickNative(); const close = h.ex.nativeState().jobs.find(job => job.action === 'close')!;
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99112' });
  assert.equal((await settle(h, close.id)).endCode, 'price_moved');
  await h.ex.tickNative(); assert.equal(h.ex.nativeState().rules[0]?.phase, 'holding');
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await h.ex.tickNative(); const again = h.ex.nativeState().jobs.find(job => job.status === 'accepted')!;
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0' });
  assert.equal(h.ex.stopNative(id).stopping, true);
  assert.equal((await settle(h, again.id)).endCode, 'lead_unfilled');
  await h.ex.tickNative(); const rule = h.ex.nativeState().rules[0]!;
  assert.equal(rule.phase, 'ended'); assert.equal(rule.positionVerified, false); assert.equal(rule.held, '0.01'); assert.equal(rule.completed, 0);
}));

test('对冲未成交、账本缺失均保留人工核对原因与任务编号，允许停止后的手动交接', async () => {
  for (const missing of [false, true]) await fixture(async h => {
    const id = (await h.ex.nativePreview(auto, SESSION)).id;
    h.ex.startNative(confirm(id), SESSION); await h.ex.tickNative();
    const job = h.ex.nativeState().jobs[0]!;
    let expected = job.id;
    if (missing) {
      expected = randomUUID();
      h.store.db.prepare("UPDATE native_spread_rules SET json=json_set(json,'$.pending.jobId',?,'$.lastJob',?)").run(expected, expected);
    } else {
      h.bybit.inject({ operation: 'place', mode: 'reject', times: 10 });
      assert.equal((await settle(h, job.id)).status, 'attention');
      assert.equal(h.binance.position(SIM_ACCOUNTS.binance, manual.symbol, 'long'), '0.01');
      assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, manual.symbol, 'short'), '0');
    }
    await h.ex.tickNative(); const reviewing = h.ex.nativeState().rules[0]!;
    assert.equal(reviewing.phase, 'review'); assert.equal(reviewing.positionVerified, false);
    assert.equal(reviewing.jobId, expected);
    const stopped = h.ex.stopNative(id);
    assert.equal(stopped.phase, 'ended'); assert.equal(stopped.positionVerified, false);
    assert.ok(stopped.note.includes(reviewing.note)); assert.equal(stopped.jobId, expected);
  });
});

test('停止持仓中规则时把账面数量与两所现场区分', () => fixture(async h => {
  const id = (await h.ex.nativePreview(auto, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION); await h.ex.tickNative();
  await settle(h, h.ex.nativeState().jobs[0]!.id); await h.ex.tickNative();
  h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', '0');
  const stopped = h.ex.stopNative(id);
  assert.equal(stopped.phase, 'ended'); assert.equal(stopped.held, '0.01');
  assert.equal(stopped.positionVerified, false); assert.match(stopped.note, /两家交易所核对/);
}));

test('首腿成交后的对冲允许兼容目录更新，合约面值变化则保留敞口待核对', async () => {
  for (const sizeChanged of [false, true]) await fixture(async h => {
    const id = h.ex.confirm(confirm((await h.ex.nativePreview(manual, SESSION)).id), SESSION).job.id;
    await h.ex.tickJobs();
    assert.equal(h.binance.arrived.place, 1); assert.equal(h.bybit.arrived.place, 0);
    const instrument = h.bybit.instruments.get(manual.symbol)!;
    instrument.catalogVersion = 'v2'; instrument.tickSize = '0.001';
    h.bybit.setBook(manual.symbol, { ageMs: 30_000 }); // A tick-only revision does not require a taker quote for risk reduction.
    if (sizeChanged) instrument.contractSize = '10';
    const job = await settle(h, id);
    assert.equal(job.status, sizeChanged ? 'attention' : 'completed');
    assert.equal(h.bybit.arrived.place, sizeChanged ? 0 : 1);
  });
});

for (const rulesFail of [false, true]) {
  test(`原生规则${rulesFail ? '库无法打开' : '未启用'}时接管旧任务仍验证合约面值并保锁`, () => fixture(async h => {
    const command = confirm((await h.ex.nativePreview(manual, SESSION)).id);
    const id = h.ex.confirm(command, SESSION).job.id;
    await h.ex.tickJobs();
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 0]);
    h.ex.close();
    h.ex = createExecutor({ store: h.store, connectors: [h.binance, h.bybit], now: () => h.clock.now,
      nativeRules: rulesFail ? () => { throw new Error('模拟原生规则库无法打开'); } : undefined,
    });
    assert.equal(h.ex.acquire(), true);
    assert.equal(h.ex.nativeConfigured(), rulesFail);
    assert.equal(h.ex.confirmedJob(command.requestId, command.previewId, SESSION), id);
    await assert.rejects(h.ex.nativePreview(manual, SESSION), { code: 'native_unavailable' });
    assert.deepEqual(await h.ex.tradeRequestReaders.execution.read({ domain: 'execution', operation: 'native-start', requestId: randomUUID() },
      { subject: SESSION, signal: new AbortController().signal }), { state: rulesFail ? 'unavailable' : 'unknown' });

    h.bybit.instruments.get(manual.symbol)!.contractSize = '10';
    const job = await settle(h, id);
    assert.deepEqual([job.status, job.locked, job.market], ['attention', true, 'native']);
    assert.match(job.reason ?? '', /原生合约目录规则已变化/);
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 0]);
  }));
}

test('规则达到指定轮数即结束，停止与规则二次预览交错时不接受新任务', () => fixture(async h => {
  const spec = { ...auto, automation: { ...auto.automation, rounds: 2 } };
  const id = (await h.ex.nativePreview(spec, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION);
  for (let i = 0; i < 2; i++) {
    for (const action of ['open', 'close'] as const) {
      h.bybit.setBook(manual.symbol, action === 'open' ? { bid: '99992', ask: '99993' } : { bid: '99010', ask: '99012' });
      await h.ex.tickNative();
      const job = h.ex.nativeState().jobs.find(job => job.status === 'accepted')!;
      assert.equal(job.action, action);
      await settle(h, job.id); await h.ex.tickNative();
    }
  }
  const done = h.ex.nativeState().rules[0]!;
  assert.equal(done.completed, 2); assert.equal(done.phase, 'ended'); assert.equal(done.held, '0');
  h.bybit.setBook(manual.symbol, { bid: '99992', ask: '99993' });
  const next = (await h.ex.nativePreview(spec, SESSION)).id;
  h.ex.startNative(confirm(next), SESSION);
  const original = h.binance.quote.bind(h.binance);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  h.binance.quote = async (...args) => {
    if (++calls === 2) { entered(); await resume; }
    return original(...args);
  };
  const tick = h.ex.tickNative();
  await started;
  assert.equal(h.ex.stopNative(next).phase, 'ended'); release();
  await tick;
  assert.equal(h.ex.nativeState().jobs.length, 4);
}));

test('开平阈值用盘口两侧和精确十进制，等号触发', () => {
  const books = [{ bid: '100', ask: '101' }, { bid: '102.01', ask: '102.02' }] as const;
  assert.equal(meetsThreshold('open', books, '1'), true);
  assert.equal(meetsThreshold('open', books, '1.000000000000000001'), false);
  assert.equal(meetsThreshold('close', books, '2.02'), true);
  assert.equal(meetsThreshold('close', books, '2.019999999999999999'), false);
});

test('PEPE 深度按每币价和原生份数扫单，资金费与账户锁使用确切的两腿身份', () => {
  const symbol = 'PEPEUSDT', now = Date.now();
  const bids = [['0.0099999', '2000']], asks = [['0.01', '2000']];
  const ws = { s: '1000PEPEUSDT', e: 'depthUpdate', E: now, u: 201, b: bids, a: asks };
  for (const frame of [depthFrame('binance', symbol, ws, true),
    depthFrame('binance', symbol, { lastUpdateId: 202, E: now, bids, asks }, false)]) {
    assert.ok(frame);
    assert.deepEqual(consumeLevels(frame.asks, '2000'), { worst: '0.00001', vwap: '0.00001' });
    assert.equal(consumeLevels(frame.bids, '1').worst, '0.0000099999');
    assert.throws(() => consumeLevels(frame.asks, '2001'));
  }
  assert.throws(() => depthFrame('binance', symbol, { ...ws, s: symbol }, true));
  const pair = { symbol, longVenue: 'binance', shortVenue: 'okx' } as const;
  const read = (exchange: string, raw: string): FundingQuoteRow => {
    const bn = exchange === 'binance';
    assert.equal(raw, bn ? '1000PEPEUSDT' : 'PEPE-USDT-SWAP');
    return { exchange, symbol: raw, base: 'PEPE', rawBase: bn ? '1000PEPE' : 'PEPE', multiplier: bn ? 1000 : 1,
      assetClass: 'crypto', quoteCurrency: 'USDT', identitySource: 'catalog', identityVerified: true, historyIdentity: raw, fundingAt: now, bidAskAt: now,
      fundingRate: bn ? 0.0001 : 0.0002, nextFundingAt: now + 3_000, fundingIntervalHours: 8 };
  };
  assert.ok(Math.abs(fundingSignal(pair, read, now)!.gapPct - 10.95) < 1e-8);
  assert.equal(fundingSignal(pair, (v, s) => ({ ...read(v, s), multiplier: 1 }), now), null);
  for (const v of ['binance', 'okx']) {
    for (const patch of [{ rawBase: undefined }, { multiplier: undefined }, { reduceOnly: true }, { counterCurrency: 'USDC' },
      { identityVerified: false }, { identitySource: '' }, { identityVerified: undefined }]) {
      assert.equal(fundingSignal(pair, (ex, s) => ex === v ? { ...read(ex, s), ...patch } : read(ex, s), now), null);
    }
  }
  assert.equal(fundingSignal(pair, read, now + 121_000), null);
  assert.equal(normalizeL205Symbol('1000PEPEUSDT', 'binance'), symbol);
  assert.equal(normalizeL205Symbol('BINANCE_FUTURE_1000PEPE_USDT'), symbol);
  assert.notEqual(normalizeL205Symbol('1000PEPEUSDT', 'bybit'), symbol);
});

test('PEPE 旧手动仓仍以 1000PEPE 落库，汇总只配对手动底仓之外的 PEPE', () => {
  const accounts = (['binance', 'okx'] as const).map((venue): NativeAccountPortfolioView => {
    const bn = venue === 'binance';
    return {
      venue, accountId: '***1001', accountMode: 'standard',
      balance: { data: null, receivedAt: null, failedAt: null, error: null },
      positions: { data: [{
        symbol: 'PEPEUSDT', venueSymbol: bn ? '1000PEPEUSDT' : 'PEPE-USDT-SWAP', side: bn ? 'long' : 'short',
        quantity: '2000000', contracts: bn ? '2000' : '0.2', contractSize: bn ? '1000' : '10000000',
        entryPrice: '0.00001', markPrice: '0.00001', notional: '20', unrealizedPnl: '0', quoteCurrency: 'USDT', marginMode: null,
      }], receivedAt: 1, failedAt: null, error: null },
    };
  });
  const key = 'binance:***1001:1000PEPEUSDT:long:';
  const view = (old: string) => summarizeNativePortfolio(accounts, [], ['binance', 'okx'], 1, undefined, 1,
    new Map([[key, old]]));
  assert.equal(manualBaseQuantity('binance', '1000PEPEUSDT', '2000'), '2000000');
  assert.equal(view('2000').pairs.length, 0);
  assert.equal(view('2000').summary.manualCount, 1);
  assert.equal(view('1000').pairs[0]!.matchedQuantity, '1000000');
  assert.equal(manualStoredQuantity('binance', '1000PEPEUSDT', '1500000'), '1500');
  assert.equal(manualStoredQuantity('okx', 'PEPE-USDT-SWAP', '1500000'), '1500000');
});

test('PEPE 两腿按面值开平，禁止不符合共同步长的数量和错配场所', () => fixture(async h => {
  h.ex.close();
  const now = () => h.clock.now;
  const okx = new SimulatedVenue('okx', now);
  const symbol = 'PEPEUSDT';
  const rules = { symbol, kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, tickSize: '0.0000000001',
    maxQuantity: '10000000', maxMarketQuantity: '10000000', minNotional: '5', catalogVersion: 'v1', assetClass: 'crypto' as const };
  h.binance.listInstrument({ ...rules, supportsFok: true, contractSize: '1000', quantityStep: '1', minQuantity: '1' }, { bid: '0.0000099999', ask: '0.00001' });
  okx.listInstrument({ ...rules, contractSize: '10000000', quantityStep: '0.1', minQuantity: '0.1' }, { bid: '0.0000101', ask: '0.0000101001' });
  h.binance.setPositionMode(SIM_ACCOUNTS.binance, symbol, 'one-way');
  okx.openAccount('OK123', { [symbol]: 'one-way' });
  h.ex = createExecutor({ store: h.store, connectors: [h.binance, h.bybit, okx], now, nativeRules: createNativeRules });
  assert.equal(h.ex.acquire(), true);
  h.ex.registerAccount({ ...ok.binding({ accountId: 'OK123' }), environment: 'simulated' });
  const ticket: NativeTicket = { ...manual, symbol, shortVenue: 'okx', quantity: '2000000' };
  const read = h.binance.nativePositions.bind(h.binance);
  let suspended = false;
  h.binance.nativePositions = async (...args) => {
    const result = await read(...args);
    return { ...result, positions: result.positions.map(p => p.symbol !== symbol ? p : {
      ...p, venueSymbol: '1000PEPEUSDT', ...(suspended ? { tradableNative: false, assetClass: 'other' as const,
        canonicalBase: '1000PEPE', contractSize: '1', quantity: p.contracts } : {}),
    }) };
  };
  const timed = { ...ticket, quantity: '0', automation: { timed: {
    totalQuantity: '2000000', maxQuantity: '1000000', intervalSec: 15, spreadPercent: '5', maxLegUsdt: '30',
  } } };
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '2000', '0.000008');
  const pre = await h.ex.nativePreview(timed, SESSION);
  const leg = (await h.ex.refreshNativePortfolio()).portfolio.unmatched.find(p => p.venueSymbol === '1000PEPEUSDT')!;
  const mark = { venue: leg.venue, accountId: leg.accountId, venueSymbol: leg.venueSymbol, side: leg.side, marginMode: leg.marginMode, manual: true };
  h.ex.markNativeManual(mark, SESSION);
  const stored = () => h.store.db.prepare("SELECT quantity FROM native_manual_positions WHERE venue_symbol='1000PEPEUSDT'").get()?.quantity;
  assert.equal(stored(), '2000');
  okx.setPosition('OK123', symbol, 'short', '0.2', '0.000012');
  assert.throws(() => h.ex.startNative(confirm(pre.id), SESSION), { code: 'native_manual' });
  await assert.rejects(h.ex.nativePreview(timed, SESSION), { code: 'native_manual' });
  const state = await h.ex.refreshNativePortfolio();
  assert.equal(state.rules.length, 0);
  assert.equal(state.portfolio.pairs.length, 0);
  assert.equal(state.portfolio.summary.manualCount, 1);
  okx.setPosition('OK123', symbol, 'short', '0');
  h.clock.now += 100;
  await h.ex.refreshNativePortfolio();
  assert.equal(stored(), '2000');
  assert.equal(h.binance.arrived.place + okx.arrived.place, 0);
  suspended = true;
  const paused = (await h.ex.refreshNativePortfolio()).portfolio.unmatched[0]!;
  assert.deepEqual([paused.quantity, paused.tradableNative, paused.manual, stored()], ['2000', false, true, '2000']);
  suspended = false;
  h.ex.markNativeManual({ ...mark, manual: false }, SESSION);
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0');
  await assert.rejects(h.ex.nativePreview({ ...ticket, quantity: '2001000' }, SESSION));
  await assert.rejects(h.ex.nativePreview({ ...ticket, shortVenue: 'bybit' }, SESSION));
  assert.equal(h.binance.arrived.place + okx.arrived.place, 0);
  for (const action of ['open', 'close'] as const) {
    const preview = await h.ex.nativePreview({ ...ticket, action }, SESSION);
    const jobId = h.ex.confirm(confirm(preview.id), SESSION).job.id;
    const result = await settle(h, jobId);
    assert.equal(result.status, 'completed', result.reason ?? '');
    assert.deepEqual([h.binance.position(SIM_ACCOUNTS.binance, symbol, 'long'), okx.position('OK123', symbol, 'short')],
      action === 'open' ? ['2000', '0.2'] : ['0', '0']);
  }
  const pending = await h.ex.nativePreview(timed, SESSION);
  const ruleId = h.ex.startNative(confirm(pending.id), SESSION).rule.id;
  h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '1000', '0.000008');
  for (suspended of [true, false]) {
    const view = (await h.ex.refreshNativePortfolio()).portfolio;
    const residual = view.unmatched.find(p => p.venueSymbol === '1000PEPEUSDT')!;
    assert.deepEqual([residual.ruleId, residual.tradableNative, residual.quantity, residual.manual],
      [ruleId, !suspended, suspended ? '1000' : '1000000', false]);
    assert.throws(() => h.ex.markNativeManual(mark, SESSION), { code: 'native_manual', status: 409 });
    assert.equal(stored(), undefined);
  }
}));

test('三所原生签名适配器核对 BTC 合约身份、OKX 面值和原生委托代码', async () => {
  const a = new bn.FakeBinance(), b = new by.FakeBybit(), c = new ok.FakeOkx(), symbol = 'BTCUSDT';
  const common = { nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }) };
  const binance = createBinanceConnector({ ...common, fetchImpl: a.fetch, now: () => a.clock });
  const bybit = createBybitConnector({ ...common, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: () => b.clock });
  const okx = createOkxConnector({ ...common, credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock });
  const signal = new AbortController().signal, send = { signal, beforeSend() {}, ackOnly: true };
  a.info = [bn.symbolInfo({ symbol, baseAsset: 'WBTC', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoW'], deliveryDate: 4_133_404_800_000 })];
  b.instruments = [by.instrumentRow({ symbol, baseCoin: 'WBTC', symbolType: '', isPreListing: false, deliveryTime: '0' })];
  c.instruments = [ok.instrumentRow('BTC-USDT-SWAP', { ctValCcy: 'WBTC', instCategory: '1', ruleType: 'normal', expTime: '' })];
  for (const venue of [binance, bybit, okx]) await assert.rejects(venue.instrument(symbol, { signal }));
  a.info[0]!.baseAsset = 'BTC'; b.instruments[0]!.baseCoin = 'BTC'; c.instruments[0]!.ctValCcy = 'BTC';
  const sizes = await Promise.all([binance, bybit, okx].map(async venue => (await venue.instrument(symbol, { signal })).contractSize));
  assert.deepEqual(sizes, ['1', '1', '0.1']);
  const binding = ok.binding(), order = ok.order({ symbol });
  await okx.place(binding, order, send);
  assert.equal(c.calls.find(call => call.path === '/api/v5/trade/order' && call.method === 'POST')?.body?.instId, 'BTC-USDT-SWAP');
});

test('动态支持任意共有 USDT 永续合约并拒绝专用保留合约及跨类型合约', () => fixture(async h => {
  const arbRules = { symbol: 'ARBUSDT', kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.0001', quantityStep: '1', minQuantity: '1', maxQuantity: '100000', maxMarketQuantity: '10000', minNotional: '5', catalogVersion: 'v1' };
  h.binance.listInstrument({ ...arbRules, supportsFok: true }, { bid: '0.7080', ask: '0.7090' });
  h.bybit.listInstrument(arbRules, { bid: '0.7170', ask: '0.7180' });
  h.binance.setPositionMode(SIM_ACCOUNTS.binance, 'ARBUSDT', 'one-way');
  h.bybit.setPositionMode(SIM_ACCOUNTS.bybit, 'ARBUSDT', 'one-way');
  const ticket: NativeTicket = { symbol: 'ARBUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '10', slippageBps: 10 };
  const plan = await h.ex.nativePreview(ticket, SESSION);
  const jobId = h.ex.confirm(confirm(plan.id), SESSION).job.id;
  assert.equal((await settle(h, jobId)).status, 'completed');
  assert.equal(h.ex.recentJobs(20, 'native')[0]?.id, jobId);
  const closeManualId = h.ex.confirm(confirm((await h.ex.nativePreview({ ...ticket, action: 'close' }, SESSION)).id), SESSION).job.id;
  assert.equal((await settle(h, closeManualId)).status, 'completed');
  const autoArb: NativeTicket = { ...ticket, automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '20', rounds: 1 } };
  h.ex.startNative(confirm((await h.ex.nativePreview(autoArb, SESSION)).id), SESSION);
  await h.ex.tickNative();
  const openJob = h.ex.nativeState().jobs.find(item => item.legs[0]?.symbol === 'ARBUSDT' && item.id !== jobId && item.id !== closeManualId)!;
  await settle(h, openJob.id); await h.ex.tickNative();
  h.bybit.setBook('ARBUSDT', { bid: '0.7085', ask: '0.7092' });
  await h.ex.tickNative();
  const closeJob = h.ex.nativeState().jobs.find(item => item.legs[0]?.symbol === 'ARBUSDT' && item.action === 'close')!;
  assert.ok(closeJob);
  await settle(h, closeJob.id); await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'ended');
  for (const blocked of ['CLUSDT', 'BZUSDT', 'SKHYUSDT', 'SKHYNIXUSDT', 'XAUUSDT', 'ANTUSDT', 'BTCUSDC', 'USDT', 'ARB-USDT-SWAP', 'LUNAUSDT', '1000PEPEUSDT', '1000000MOGUSDT', '1MBABYDOGEUSDT']) {
    await assert.rejects(h.ex.nativePreview({ ...ticket, symbol: blocked }, SESSION), /原生 USDT 永续合约无效/);
  }
  assert.deepEqual(['LUNAUSDT', '1000PEPEUSDT', '1000000MOGUSDT', '1MBABYDOGEUSDT', '1INCHUSDT', 'LUNA2USDT', 'ARBUSDT'].map(isNativeSymbol), [false, false, false, false, true, true, true]);
}));

test('三所适配器动态解析与并发共享非白名单原生合约并拒绝 TRADIFI 或未开启 nativeSpreads', async () => {
  const a = new bn.FakeBinance(), b = new by.FakeBybit(), c = new ok.FakeOkx();
  const signal = new AbortController().signal, send = { signal, beforeSend() {}, ackOnly: true };
  const arbBn = bn.symbolInfo({ symbol: 'ARBUSDT', baseAsset: 'ARB', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['Layer-2'], deliveryDate: 4_133_404_800_000 });
  const ethBn = bn.symbolInfo({ symbol: 'ETHUSDT', baseAsset: 'ETH', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['Layer-1'], deliveryDate: 4_133_404_800_000 });
  const tradifiArb = bn.symbolInfo({ symbol: 'ARBUSDT', baseAsset: 'ARB', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['Stock'], deliveryDate: 4_133_404_800_000 });
  a.info = [tradifiArb, ethBn];
  b.instruments = [by.instrumentRow({ symbol: 'ARBUSDT', baseCoin: 'ARB', symbolType: '', isPreListing: false, deliveryTime: '0' })];
  c.instruments = [ok.instrumentRow('ARB-USDT-SWAP', { ctValCcy: 'ARB', instCategory: '1', ruleType: 'normal', expTime: '' })];

  const plainBn = createBinanceConnector({ credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: a.fetch, now: () => a.clock });
  const plainBy = createBybitConnector({ credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: () => b.clock });
  const plainOk = createOkxConnector({ credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock });
  for (const [venue, sym] of [[plainBn, 'ARBUSDT'], [plainBn, 'BTCUSDT'], [plainBy, 'ARBUSDT'], [plainOk, 'ARBUSDT']] as const) {
    await assert.rejects(venue.instrument(sym, { signal }));
  }

  const binance = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: a.fetch, now: () => a.clock });
  const bybit = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: () => b.clock });
  const okx = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock });

  await assert.rejects(binance.instrument('ARBUSDT', { signal }), /永续合约身份不符/);
  a.info = [arbBn, ethBn];
  const before = a.count('GET /fapi/v1/exchangeInfo');
  const [arbInst, ethInst] = await Promise.all([binance.instrument('ARBUSDT', { signal }), binance.instrument('ETHUSDT', { signal })]);
  assert.equal(arbInst.symbol, 'ARBUSDT'); assert.equal(ethInst.symbol, 'ETHUSDT');
  assert.equal(a.count('GET /fapi/v1/exchangeInfo'), before + 1);
  assert.equal((await bybit.instrument('ARBUSDT', { signal })).symbol, 'ARBUSDT');
  assert.equal((await okx.instrument('ARBUSDT', { signal })).symbol, 'ARBUSDT');
  await okx.place(ok.binding(), ok.order({ symbol: 'ARBUSDT', quantity: '10' }), send);
  assert.equal(c.calls.filter(call => call.path === '/api/v5/trade/order' && call.method === 'POST').at(-1)?.body?.instId, 'ARB-USDT-SWAP');

  const ops = createBookOperations(async (url, init) => {
    const host = new URL(url).hostname;
    return host === 'fapi.binance.com' ? a.fetch(url, init) : host === 'api.bybit.com' ? b.fetch(url, init) : c.fetch(url, init);
  });
  for (const venue of ['binance', 'bybit', 'okx'] as const) {
    const q = await ops.call('books.quote', { venue, symbol: 'ARBUSDT' }, signal) as { symbol: string };
    assert.equal(q.symbol, 'ARBUSDT');
  }
  assert.equal(c.calls.filter(call => call.path === '/api/v5/market/books').at(-1)?.params.get('instId'), 'ARB-USDT-SWAP');
  await assert.rejects(ops.call('books.quote', { venue: 'binance', symbol: 'BTCUSDC' }, signal), /合约无效/);
  await assert.rejects(readPublicBook('okx', 'USDT', signal, c.fetch), /不在可读合约内/);
});

test('三所连接器拒绝非加密/盘前/下架动态合约、保留专用合约与 OKX ledger 隔离并支持 Binance/Bybit 动态委托闭环', async () => {
  const signal = new AbortController().signal, nowFn = (clock: () => number) => clock;
  const bnValid = (symbol = 'NVDAUSDT', extra: bn.Row = {}) => bn.symbolInfo({
    symbol, baseAsset: symbol.slice(0, -4), contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoW'], deliveryDate: 4_133_404_800_000, ...extra,
  });
  for (const badBn of [
    bn.symbolInfo({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', contractType: 'PERPETUAL' }),
    bnValid('NVDAUSDT', { underlyingType: 'EQUITY' }),
    bnValid('NVDAUSDT', { underlyingSubType: ['Pre-Market'] }),
    bnValid('NVDAUSDT', { underlyingSubType: ['Stock'] }),
    bnValid('NVDAUSDT', { underlyingSubType: undefined }),
    bnValid('NVDAUSDT', { deliveryDate: 1_800_100_000_000 }),
    bnValid('NVDAUSDT', { deliveryDate: undefined }),
    bn.symbolInfo({ symbol: 'ARBUSDT', baseAsset: 'ARB', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'COMMODITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['Pre-Market'], deliveryDate: 4_133_404_800_000 }),
  ]) {
    const a = new bn.FakeBinance();
    a.info = [badBn, bn.symbolInfo({ symbol: 'CLUSDT', contractType: 'TRADIFI_PERPETUAL' })];
    const conn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: a.fetch, now: nowFn(() => a.clock) });
    await assert.rejects(conn.instrument(String((badBn as { symbol: string }).symbol), { signal }));
    assert.equal((await conn.instrument('CLUSDT', { signal })).symbol, 'CLUSDT');
    const readsBefore = a.count('GET /fapi/v1/exchangeInfo');
    a.clock += 60_000;
    await conn.instrument('CLUSDT', { signal });
    assert.equal(a.count('GET /fapi/v1/exchangeInfo'), readsBefore + 1);
  }
  const bnEqFake = new bn.FakeBinance();
  bnEqFake.info = [
    bn.symbolInfo({ symbol: 'INTCUSDT', baseAsset: 'INTC', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'XIAOMIUSDT', baseAsset: 'XIAOMI', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'HK_EQUITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
  ];
  const bnEqConn = createBinanceConnector({
    nativeSpreads: true,
    credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }),
    fetchImpl: bnEqFake.fetch,
    now: () => bn.NOW,
  });
  assert.equal((await bnEqConn.instrument('INTCUSDT', { signal })).assetClass, 'equity');
  assert.equal((await bnEqConn.instrument('XIAOMIUSDT', { signal })).assetClass, 'equity');

  for (const badBy of [
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'WRONG', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: 'xstocks', marketRegion: 'US', underlyingTicker: 'NVDA', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'AMDSTOCKUSDT', baseCoin: 'AMD', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'AMD', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: '', isPreListing: true, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: '', isPreListing: false, deliveryTime: '1800100000000' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: '', isPreListing: false, deliveryTime: '0', marketRegion: 'US' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: '', isPreListing: false, deliveryTime: '0', underlyingTicker: 'NVDA' }),
  ]) {
    const b = new by.FakeBybit();
    b.instruments = [badBy, by.instrumentRow()];
    const conn = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: nowFn(() => b.clock) });
    await assert.rejects(conn.instrument(String((badBy as { symbol: string }).symbol), { signal }));
    assert.equal((await conn.instrument('CLUSDT', { signal })).symbol, 'CLUSDT');
  }
  const bInno = new by.FakeBybit();
  bInno.instruments = [
    by.instrumentRow({ symbol: 'ARBUSDT', baseCoin: 'ARB', symbolType: 'innovation', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'INTCUSDT', baseCoin: 'INTC', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'INTC', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'QQQUSDT', baseCoin: 'QQQ', symbolType: 'ETF', marketRegion: 'US', underlyingTicker: 'QQQ', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'XIAOMIUSDT', baseCoin: 'XIAOMI', symbolType: 'stock', marketRegion: 'HK', underlyingTicker: '01810', isPreListing: false, deliveryTime: '0' }),
  ];
  const byInnoConn = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: bInno.fetch, now: () => bInno.clock });
  assert.equal((await byInnoConn.instrument('ARBUSDT', { signal })).assetClass, 'crypto');
  assert.equal((await byInnoConn.instrument('INTCUSDT', { signal })).assetClass, 'equity');
  assert.equal((await byInnoConn.instrument('QQQUSDT', { signal })).assetClass, 'equity');
  assert.equal((await byInnoConn.instrument('XIAOMIUSDT', { signal })).assetClass, 'equity');

  for (const [reqSym, badOk] of [
    ['NVDAUSDT', ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA' })],
    ['FAKEEQUSDT', ok.instrumentRow('FAKEEQ-USDT-SWAP', { ctValCcy: 'FAKEEQ', instCategory: '3', ruleType: 'normal', expTime: '' })],
    ['NVDAUSDT', ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', instCategory: '3', ctMult: '2', ruleType: 'normal', expTime: '' })],
    ['BRKBUSDT', ok.instrumentRow('BRKB-USDT-SWAP', { ctValCcy: 'BRKB', instCategory: '3', ruleType: 'normal', expTime: '' })],
    ['NVDAUSDT', ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', instCategory: '4', ruleType: 'normal', expTime: '' })],
    ['NVDAUSDT', ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', instCategory: '3', ruleType: 'pre_market', expTime: '' })],
    ['NVDAUSDT', ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', instCategory: '1', ruleType: 'normal', expTime: '1800100000000' })],
  ] as const) {
    const c = new ok.FakeOkx();
    c.instruments = [badOk, ok.instrumentRow('CL-USDT-SWAP')];
    const conn = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock, billSpacingMs: 0 });
    await assert.rejects(conn.instrument(reqSym, { signal }));
    assert.equal((await conn.instrument('CLUSDT', { signal })).symbol, 'CLUSDT');
  }
  const cCat2 = new ok.FakeOkx();
  cCat2.instruments = [
    ok.instrumentRow('ARB-USDT-SWAP', { ctValCcy: 'ARB', instCategory: '2', ruleType: 'normal', expTime: '' }),
    ok.instrumentRow('INTC-USDT-SWAP', { ctValCcy: 'INTC', instCategory: '3', ruleType: 'normal', ctMult: '1', expTime: '' }),
    ok.instrumentRow('CLUSDT'.replace('USDT', '-USDT-SWAP')),
  ];
  const okxConn = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: cCat2.fetch, now: () => cCat2.clock, billSpacingMs: 0 });
  assert.equal((await okxConn.instrument('ARBUSDT', { signal })).assetClass, 'crypto');
  assert.equal((await okxConn.instrument('INTCUSDT', { signal })).assetClass, 'equity');
  await assert.rejects(okxConn.ledger!(ok.binding(), 'ARBUSDT', { from: ok.NOW - 60_000, to: ok.NOW }, { signal }), /合约或时间窗无效/);
  assert.deepEqual(await okxConn.ledger!(ok.binding(), 'CLUSDT', { from: ok.NOW - 60_000, to: ok.NOW }, { signal }), []);

  const aExec = new bn.FakeBinance(), bExec = new by.FakeBybit();
  aExec.info = [bnValid('ARBUSDT')];
  bExec.instruments = [by.instrumentRow({ symbol: 'ARBUSDT', baseCoin: 'ARB', symbolType: '', isPreListing: false, deliveryTime: '0' })];
  const plainBn = createBinanceConnector({ credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: aExec.fetch, now: () => aExec.clock });
  const plainBy = createBybitConnector({ credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: bExec.fetch, now: () => bExec.clock });
  await assert.rejects(plainBn.place(bn.binding(), bn.order({ symbol: 'ARBUSDT', quantity: '10', limitPrice: '0.7' }), { signal, beforeSend() {} }), bn.kind('not-sent'));
  await assert.rejects(plainBy.account(by.binding(), ['ARBUSDT'], { signal }), by.kind('read-failed'));

  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: aExec.fetch, now: () => aExec.clock });
  const byConn = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: bExec.fetch, now: () => bExec.clock });
  const bnSnap = await bnConn.account(bn.binding(), ['ARBUSDT'], { signal });
  assert.equal(bnSnap.positionModes.ARBUSDT, 'one-way');
  const bnReq = bn.order({ clientOrderId: 'pa1-111111111111111111111111-0', symbol: 'ARBUSDT', quantity: '10', limitPrice: '0.7', timeInForce: 'gtc' });
  const bnAck = await bnConn.place(bn.binding(), bnReq, { signal, beforeSend() {}, ackOnly: true });
  assert.equal(bnAck.status, 'expired');
  aExec.orders.get(bnReq.clientOrderId)!.status = 'NEW';
  assert.equal((await bnConn.query(bn.binding(), bnReq, { signal, remoteId: bnAck.remoteId }))?.status, 'new');
  assert.equal((await bnConn.cancel(bn.binding(), bnReq, { signal, beforeSend() {}, remoteId: bnAck.remoteId })).status, 'canceled');

  const bySnap = await byConn.account(by.binding(), ['ARBUSDT'], { signal });
  assert.equal(bySnap.positionModes.ARBUSDT, 'one-way');
  const byReq = by.order({ clientOrderId: 'pa1-222222222222222222222222-0', symbol: 'ARBUSDT', quantity: '10', limitPrice: '0.7', timeInForce: 'gtc' });
  const byAck = await byConn.place(by.binding(), byReq, { signal, beforeSend() {}, ackOnly: true });
  assert.equal(byAck.status, 'acknowledged');
  bExec.orders.at(-1)!.orderStatus = 'New'; bExec.orders.at(-1)!.cumExecQty = '0';
  assert.equal((await byConn.query(by.binding(), byReq, { signal, remoteId: byAck.remoteId }))?.status, 'new');
  assert.equal((await byConn.cancel(by.binding(), byReq, { signal, beforeSend() {}, remoteId: byAck.remoteId })).status, 'canceled');
});

test('cacheBounded 优先清理过期条目并按 LRU 淘汰非 pin 键且永不淘汰 pinned 键', () => {
  const pinned = new Set(['PIN1', 'PIN_EXPIRED']);
  const cache = new Map<string, { value: string; expiresAt: number }>();
  cacheBounded(cache, 'PIN1', { value: 'p1', expiresAt: 200 }, 100, pinned, 3);
  cacheBounded(cache, 'PIN_EXPIRED', { value: 'pe', expiresAt: 50 }, 100, pinned, 3);
  cacheBounded(cache, 'OLD_LIVE', { value: 'old', expiresAt: 300 }, 100, pinned, 3);
  cacheBounded(cache, 'EXP', { value: 'exp', expiresAt: 80 }, 100, pinned, 4);
  // Adding a 5th entry with max=4 evicts expired non-pinned 'EXP' before 'OLD_LIVE' or pinned keys.
  cacheBounded(cache, 'NEW_LIVE', { value: 'new', expiresAt: 300 }, 100, pinned, 4);
  assert.deepEqual([...cache.keys()], ['PIN1', 'PIN_EXPIRED', 'OLD_LIVE', 'NEW_LIVE']);
  // Refreshing 'OLD_LIVE' makes 'NEW_LIVE' the oldest live non-pinned key.
  cacheBounded(cache, 'OLD_LIVE', { value: 'old2', expiresAt: 350 }, 100, pinned, 4);
  cacheBounded(cache, 'LATEST', { value: 'latest', expiresAt: 350 }, 100, pinned, 4);
  assert.deepEqual([...cache.keys()], ['PIN1', 'PIN_EXPIRED', 'OLD_LIVE', 'LATEST']);
});

test('动态 1:1 加密合约筛选与拒绝倍数合约/大宗/海力士/ANT/LUNA/USDT', () => {
  for (const okSym of ['BTCUSDT', 'ETHUSDT', 'KAITOUSDT', 'SUIUSDT', 'SOLUSDT']) {
    assert.equal(isDynamicNativeSymbol(okSym), true, okSym);
  }
  assert.equal(normalizeNativeSymbol('kaito'), 'KAITOUSDT');
  assert.equal(normalizeNativeSymbol('KAITO-USDT-SWAP'), 'KAITOUSDT');
  assert.equal(normalizeNativeSymbol('KAITO-USD-PERP'), 'KAITOUSDT');
  for (const bad of ['1000PEPEUSDT', '1MBABYDOGEUSDT', '1000000MOGUSDT', 'CLUSDT', 'BZUSDT', 'SKHYUSDT', 'SKHYNIXUSDT', 'XAUUSDT', 'ANTUSDT', 'LUNAUSDT', 'USDT']) {
    assert.equal(isDynamicNativeSymbol(bad), false, bad);
    assert.throws(() => parseNativeTicket({ ...manual, symbol: bad }));
  }
});

test('Variational 原生连接器：首腿与对冲开平、动态币种、未知单转 attention 不查无重发、移除立即撤销凭据', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-native-'));
  let now = Date.UTC(2026, 11, 1, 8, 0, 0);
  const addr = '0x111122223333444455556666777788889999aaaa';
  const token1 = fakeVariationalToken(now + 3_600_000, 'v1', addr);
  const token2 = fakeVariationalToken(now + 7_200_000, 'v2', addr);
  const llToken = 'll-refresh-token-1234567890abcdefghijklm';
  let marketCalls = 0;
  let forceUncertain = false;
  let lastOrderId = 0;
  const positions: { underlying: string; qty: string }[] = [];
  const quoteSizes = new Map<string, string>();
  let receipt: ((side: 'buy' | 'sell', quantity: string) => unknown) | undefined;
  let history: (query: URLSearchParams) => unknown = () => [];

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/me') {
      return new Response(JSON.stringify({ token: token1, address: addr }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/auth/refresh') {
      return new Response(JSON.stringify({ token: token2 }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': `vr-token=${token2}; Path=/; HttpOnly` },
      });
    }
    if (parsed.pathname === '/api/quotes/indicative') {
      const body = JSON.parse(String(init.body ?? '{}')) as { instrument: { underlying: string }; qty: string };
      const quoteId = `q-${++lastOrderId}`;
      quoteSizes.set(quoteId, body.qty);
      return new Response(JSON.stringify({
        quote_id: quoteId,
        instrument: { underlying: body.instrument.underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: 3600 },
        qty: body.qty,
        bid: '70.10',
        ask: '70.12',
        mark_price: '70.11',
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: '1', max_qty: '100000', min_qty_tick: '1' }, ask: { min_qty: '1', max_qty: '100000', min_qty_tick: '1' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/orders/new/market') {
      marketCalls++;
      if (forceUncertain) return new Response('gateway error', { status: 502 });
      const body = JSON.parse(String(init.body ?? '{}')) as { quote_id: string; side: 'buy' | 'sell' };
      if (receipt) return Response.json(receipt(body.side, quoteSizes.get(body.quote_id)!));
      const existing = positions.find(p => p.underlying === 'KAITO');
      const delta = body.side === 'buy' ? 10 : -10;
      if (existing) existing.qty = String(Number(existing.qty) + delta);
      else positions.push({ underlying: 'KAITO', qty: String(delta) });
      return new Response(JSON.stringify({
        rfq_id: `rfq-${marketCalls}`,
        side: body.side,
        qty: '10',
        filled_qty: '10',
        execution_price: body.side === 'buy' ? '70.12' : '70.10',
        status: 'cleared',
        updated_at: new Date(now).toISOString(),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/positions') {
      return new Response(JSON.stringify(positions.filter(p => Number(p.qty) !== 0).map(p => ({
        position_info: {
          instrument: { underlying: p.underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC' },
          qty: p.qty,
        },
      }))), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/orders/v2') {
      return Response.json(history(parsed.searchParams));
    }
    return new Response('{}', { status: 404 });
  };

  const statsFetch = async () => new Response(JSON.stringify({
    listings: [{ ticker: 'KAITO-PERP', contract_type: 'perpetual', name: 'Kaito', mark_price: '2.0015', funding: { interval_seconds: 3600, next: { annualized_rate: '0.1' } } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  let store = openStore(join(dir, 'executor.sqlite'));
  const fakeBn = new bn.FakeBinance();
  fakeBn.clock = now;
  fakeBn.fillAll = true;
  fakeBn.info = [bn.symbolInfo({ symbol: 'KAITOUSDT', baseAsset: 'KAITO', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 })];
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const connect = () => createVariationalConnector({ session, fetcher: varFetch as never, statsFetch, now: () => now });
  let varConn = connect();
  const start = () => createExecutor({ store, environment: 'mainnet', nativeRules: (db, hooks) => createNativeRules(db, { ...hooks, monotonicNow: () => now }), connectors: [bnConn, varConn], now: () => now, budgets: { callTimeoutMs: 500 } });
  let ex = start();
  const advance = (ms: number) => { now += ms; fakeBn.clock = now; ex.acquire(); };

  try {
    ex.acquire();
    ex.registerAccount(bn.binding());
    assert.equal(ex.nativeState().venues.includes('variational'), false, '未配置会话时不应暴露 variational 执行');
    await session.update({ token: token1, llToken, revision: 0 });
    const creds = session.tradingCredentials()!;
    ex.registerAccount({ venue: 'variational', environment: 'mainnet', accountId: creds.address!, accountMode: 'one-way', credentialVersion: creds.credentialVersion });
    assert.ok(ex.nativeState().venues.includes('variational'));

    // 1. Var as lead leg (long Var / short Binance) + manual close (Var hedge or lead)
    const leadTicket: NativeTicket = { symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'open', quantity: '10', slippageBps: 50 };
    const leadPlan = await ex.nativePreview(leadTicket, SESSION);
    const openJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(leadPlan.id), SESSION).job.id);
    assert.equal(openJob.status, 'completed');
    assert.equal(marketCalls, 1);

    // Refresh vr-token in background: credentialVersion preserved, hedge execution succeeds
    now += 4_000; fakeBn.clock = now;
    const ref = await session.refreshNow({ revision: 1 });
    assert.equal(ref.rotated, true);
    const closeTicket: NativeTicket = { symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'close', quantity: '10', slippageBps: 50 };
    const closePlan = await ex.nativePreview(closeTicket, SESSION);
    const closeJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(closePlan.id), SESSION).job.id);
    assert.equal(closeJob.status, 'completed');

    // 2. Uncertain POST with remoteId=null must NEVER transition to not-created or resend (L039/L093/L212)
    forceUncertain = true;
    const beforeCalls = marketCalls;
    const uPlan = await ex.nativePreview(leadTicket, SESSION);
    const uId = ex.confirm(confirm(uPlan.id), SESSION).job.id;
    const uJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, uId);
    assert.equal(uJob.status, 'attention');
    assert.equal(uJob.locked, true);
    assert.equal(marketCalls, beforeCalls + 1, '未知状态绝不重发');
    assert.match(uJob.reason ?? '', /无法按客户订单号反查|人工/);
    assert.ok(uJob.nativeReview);
    assert.throws(() => ex.acknowledge(uId, randomUUID(), SESSION), { code: 'native_review_changed' });
    assert.equal(ex.jobView(uId).locked, true);
    const handled = ex.acknowledge(uId, randomUUID(), SESSION, uJob.nativeReview);
    assert.deepEqual([handled.locked, handled.nativeReview, marketCalls], [false, undefined, beforeCalls + 1]);

    forceUncertain = false;
    function reopenExecutor(afterMs: number) {
      ex.close(); store.close();
      now += afterMs; fakeBn.clock = now;
      store = openStore(join(dir, 'executor.sqlite')); varConn = connect(); ex = start();
      assert.equal(ex.acquire(), true);
    }
    async function acceptedLead(id: string, answer: Record<string, unknown>, legacy: boolean) {
      positions.splice(0); fakeBn.net.set('KAITOUSDT', 0); history = () => [];
      receipt = () => answer;
      const plan = await ex.nativePreview(leadTicket, SESSION);
      const jobId = ex.confirm(confirm(plan.id), SESSION).job.id;
      await ex.tickJobs();
      const op = ex.jobView(jobId).legs[0].operation;
      assert.deepEqual([op?.remoteId, op?.venueStatus, op?.filledQuantity], [id, 'acknowledged', '0']);
      if (legacy) {
        store.db.prepare("UPDATE operations SET state='unknown', settled=0, json=json_remove(json_set(json,'$.state','unknown'),'$.varOrderIdentity') WHERE job_id=? AND leg=0").run(jobId);
      }
      reopenExecutor(121_000);
      return jobId;
    }
    await t.test('旧 unknown 首腿重启后经两次查空及缺量取消，按原号补证 3，只对冲 3', async () => {
      const id = 'legacy-order', before = marketCalls, hedgeBefore = fakeBn.orders.size;
      const original = { order_id: id, underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC',
        created_at: now, side: 'buy', qty: '10', status: 'cancelled' };
      const jobId = await acceptedLead(id, original, true);
      for (const response of [[], [], [original]]) {
        history = () => ({ orders: response, total: response.length });
        advance(6_000);
        await ex.tickJobs();
        const job = ex.jobView(jobId);
        assert.deepEqual([job.locked, job.legs[0].operation?.state, job.legs[0].operation?.remoteId, marketCalls, fakeBn.orders.size],
          [true, 'unknown', id, before + 1, hedgeBefore]);
      }
      positions.splice(0, positions.length, { underlying: 'KAITO', qty: '3' });
      const resolved = { ...original, rfq_id: 'legacy-rfq', filled_qty: '3', execution_price: '70.12' };
      const archived = { ...original, order_id: 'older-order', rfq_id: id, id, created_at: original.created_at - 86_400_000, filled_qty: '0' };
      history = q => {
        const rows = q.has('rfq_id') ? [archived] : q.has('order_id') ? [resolved] : [archived, resolved];
        return { orders: rows, total: rows.length };
      };
      const job = await settle({ ex, advance } as Harness, jobId);
      assert.deepEqual([job.legs[0].operation?.remoteId, job.legs[0].filledQuantity, job.legs[1].filledQuantity], [id, '3', '3']);
      assert.deepEqual([marketCalls, fakeBn.orders.size, [...fakeBn.orders.values()].at(-1)?.origQty], [before + 1, hedgeBefore + 1, '3.000']);
    });

    await t.test('旧裸号不认领昨日或同窗的同名 RFQ，原订单证实取消零后解锁且零对冲', async () => {
      const id = 'legacy-collision', at = now, before = marketCalls, hedgeBefore = fakeBn.orders.size;
      const jobId = await acceptedLead(id, { order_id: id }, true);
      const common = { underlying: 'KAITO', settlement_asset: 'USDC', instrument_type: 'perpetual_future', side: 'buy', qty: '10' };
      const foreign = { ...common, rfq_id: id, status: 'cleared', filled_qty: '10', execution_price: '70.12', created_at: at - 86_400_000, updated_at: at };
      for (const created_at of [foreign.created_at, at]) {
        history = q => q.has('order_id') ? [] : { orders: [{ ...foreign, created_at }], total: 1 };
        await ex.tickJobs();
        const job = ex.jobView(jobId);
        assert.deepEqual([job.locked, job.legs[0].operation?.state, job.legs[0].filledQuantity, job.legs[1].filledQuantity, fakeBn.orders.size],
          [true, 'unknown', '0', '0', hedgeBefore]);
      }
      const original = { ...common, order_id: id, id, status: 'cancelled', filled_qty: '0', created_at: at };
      history = q => {
        const rows = q.has('rfq_id') ? [foreign] : q.has('order_id') ? [original] : [foreign, original];
        return { orders: rows, total: rows.length };
      };
      const send = store.db.prepare("SELECT seq FROM events WHERE job_id=? AND type='operation-sent'").get(jobId)!;
      store.db.prepare("UPDATE events SET type='old-event-without-receipt' WHERE seq=?").run(send.seq);
      await ex.tickJobs();
      assert.equal(ex.jobView(jobId).legs[0].operation?.state, 'unknown');
      assert.equal(ex.jobView(jobId).locked, true);
      store.db.prepare("UPDATE events SET type='operation-sent' WHERE seq=?").run(send.seq);
      const job = await settle({ ex, advance } as Harness, jobId);
      assert.deepEqual([job.locked, job.legs[0].operation?.state, job.legs[0].filledQuantity, job.legs[1].filledQuantity, marketCalls, fakeBn.orders.size],
        [false, 'canceled', '0', '0', before + 1, hedgeBefore]);
    });

    await t.test('缺成交量的即时过期保号，坏页已知 3 落库后重启，干净标的历史结案且仅对冲一次', async () => {
      const id = 'negative-receipt', before = marketCalls, hedgeBefore = fakeBn.orders.size;
      const original = { order_id: id, underlying: 'KAITO', side: 'buy', qty: '10', status: 'expired' };
      const jobId = await acceptedLead(id, original, false);
      const settledRow = { ...original, filled_qty: '3', execution_price: '70.12' };
      const badRow = { order_id: Number.MAX_SAFE_INTEGER + 1, status: 'cancelled' };
      let fallback: Record<string, unknown>[] = [], exact: Record<string, unknown>[] = [settledRow, badRow];
      const fillsAtSymbolRead: string[] = [];
      history = q => {
        if (q.has('order_id')) return { orders: exact, total: exact.length };
        // Delayed hedges read active orders via the same endpoint, after persisting the proven fill.
        fillsAtSymbolRead.push(ex.jobView(jobId).legs[0].filledQuantity);
        return { orders: fallback, total: fallback.length };
      };
      positions.push({ underlying: 'KAITO', qty: '3' });
      await ex.tickJobs();
      const open = ex.jobView(jobId);
      assert.deepEqual([open.locked, open.legs[0].operation?.remoteId, open.legs[0].operation?.venueStatus,
        open.legs[0].operation?.verifiedWorking, open.legs[0].filledQuantity], [true, id, 'fill-observed', false, '3']);
      assert.deepEqual(fillsAtSymbolRead, ['3'], '坏页已证实的成交须先落库，再复核首腿活动委托');
      assert.equal(fakeBn.orders.size, hedgeBefore + 1);
      reopenExecutor(1_000);
      // A stale zero after a restart cannot undo or finalize the confirmed three.
      fallback = [{ ...original, filled_qty: '0' }];
      await ex.tickJobs();
      assert.equal(ex.jobView(jobId).legs[0].filledQuantity, '3');
      assert.equal(ex.jobView(jobId).locked, true);
      assert.deepEqual(fillsAtSymbolRead, ['3', '3'], '重启后仍按已记成交核对标的历史');
      // P0-2: 精确查询返回同量异价终态（69.00 vs 70.12）时触发 VarTerminalConflict 冻结，不得静默结案
      exact = [{ ...settledRow, execution_price: '69.00' }];
      fallback = [settledRow];
      await ex.tickJobs();
      assert.equal(ex.jobView(jobId).locked, true);
      assert.equal(ex.jobView(jobId).legs[0].operation?.state, 'open');
      // 两源终态一致后按 3 结案并仅对冲一次
      exact = [settledRow];
      fallback = [settledRow];
      const job = await settle({ ex, advance } as Harness, jobId);
      assert.deepEqual([job.locked, job.legs[0].operation?.state, job.legs[0].filledQuantity, job.legs[1].filledQuantity,
        marketCalls, fakeBn.orders.size, [...fakeBn.orders.values()].at(-1)?.origQty], [false, 'canceled', '3', '3', before + 1, hedgeBefore + 1, '3.000']);
    });

    for (const path of ['精确查询第二页', '已核实 RFQ 编号', '标的历史', '一致终态'] as const) {
      await t.test(`原单终态复核：${path}，SQLite 重启后只对冲已确认的差额`, async () => {
        const id = 'terminal-order', rfq = 'terminal-rfq', before = marketCalls, hedgeBefore = fakeBn.orders.size;
        const jobId = await acceptedLead(id, { order_id: id }, false);
        const partial = { order_id: id, ...(path === '标的历史' ? {} : { rfq_id: rfq }), underlying: 'KAITO', side: 'buy', qty: '10', filled_qty: '3',
          execution_price: '70.12', status: 'partially_filled', updated_at: new Date(now).toISOString() };
        positions.push({ underlying: 'KAITO', qty: '3' });
        history = () => ({ orders: [partial], total: 1 });
        await ex.tickJobs();
        assert.deepEqual([ex.jobView(jobId).legs[1].filledQuantity, fakeBn.orders.size], ['3', hedgeBefore + 1]);
        reopenExecutor(1_000);
        const three = { ...partial, status: 'cancelled', updated_at: new Date(now).toISOString() };
        const six = { ...three, filled_qty: '6' };
        positions[0].qty = '6';
        const calls: string[] = [];
        history = q => {
          const source = q.has('order_id') ? 'order' : q.has('rfq_id') ? 'rfq' : q.get('order') === 'desc' ? 'symbol' : 'account';
          const offset = Number(q.get('offset'));
          calls.push(`${source}:${offset}`);
          if (path === '精确查询第二页' && source === 'order') return { orders: [offset === 0 ? three : six], offset, total: 2 };
          const row = path === '一致终态' || (path === '已核实 RFQ 编号' && source === 'order') || (path === '标的历史' && source === 'symbol') ? six : three;
          return { orders: [row], total: 1 };
        };
        if (path !== '一致终态') {
          const assertHeld = () => {
            const job = ex.jobView(jobId);
            assert.deepEqual([job.locked, job.legs[0].operation?.state, job.legs[0].filledQuantity, job.legs[1].filledQuantity, fakeBn.orders.size],
              [true, 'open', '3', '3', hedgeBefore + 1]);
          };
          await ex.tickJobs();
          assertHeld();
          assert.ok(calls.includes(path === '精确查询第二页' ? 'order:1' : path === '已核实 RFQ 编号' ? 'rfq:0' : 'symbol:0'));
          assert.ok(calls.length <= 4);
          reopenExecutor(1_000);
          history = () => ({ orders: [three], total: 1 });
          await ex.tickJobs();
          assertHeld();
          history = q => q.has('order_id') ? { orders: [six], total: 1 } : { orders: [], total: 0 };
          await ex.tickJobs();
          assertHeld();
          history = () => ({ orders: [six], total: 1 });
        }
        const job = await settle({ ex, advance } as Harness, jobId);
        const hedges = [...fakeBn.orders.values()].slice(hedgeBefore).map(order => order.origQty);
        assert.deepEqual([job.status, job.locked, job.legs[0].filledQuantity, job.legs[1].filledQuantity, marketCalls, hedges],
          ['completed', false, '6', '6', before + 1, ['3.000', '3.000']]);
        if (path === '一致终态') assert.deepEqual(calls, ['order:0', 'rfq:0', 'symbol:0', 'account:0']);
      });
    }

    await t.test('Var 对冲腿仅返回 rfq_id，查单以无 filled_qty 且仅带 price 的 cleared 回报结案', async () => {
      positions.splice(0); fakeBn.net.set('KAITOUSDT', 0); history = () => [];
      const rfqId = 'hedge-cleared-price-rfq';
      let sent = 0;
      receipt = () => {
        sent++;
        positions.splice(0, positions.length, { underlying: 'KAITO', qty: '-10' });
        return { rfq_id: rfqId };
      };
      history = q => {
        if (q.get('rfq_id') !== rfqId) return { result: [], total: 0 };
        return {
          result: [{
            rfq_id: rfqId,
            instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC' },
            side: 'sell',
            qty: '10',
            price: '70.10',
            status: 'cleared',
            updated_at: new Date(now).toISOString(),
          }],
          total: 1,
        };
      };
      const plan = await ex.nativePreview({ ...leadTicket, longVenue: 'binance', shortVenue: 'variational' }, SESSION);
      const jobId = ex.confirm(confirm(plan.id), SESSION).job.id;
      const job = await settle({ ex, advance } as Harness, jobId);
      assert.equal(sent, 1);
      assert.equal(job.status, 'completed');
      assert.equal(job.locked, false);
      assert.equal(job.legs[1].filledQuantity, '10');
      assert.equal(job.legs[1].averagePrice, '70.1');
      assert.equal(job.legs[1].operation?.note, null);
    });

    await t.test('Var 首腿先 pending 无成交量保号，转为无 filled_qty 的 rejected 后按零成交结案、零对冲并解锁', async () => {
      positions.splice(0); fakeBn.net.set('KAITOUSDT', 0); history = () => [];
      const rfqId = 'lead-rejected-slippage-rfq', before = marketCalls, hedgeBefore = fakeBn.orders.size;
      receipt = () => ({ rfq_id: rfqId });
      // Real pending and cleared rows carry status + qty + price only; the rejected row shape is inferred from them.
      const row = {
        rfq_id: rfqId,
        instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC' },
        side: 'buy', qty: '10', price: '70.12', status: 'pending', updated_at: new Date(now).toISOString(),
      };
      history = q => q.get('rfq_id') === rfqId ? { result: [row], total: 1 } : { result: [], total: 0 };
      const plan = await ex.nativePreview(leadTicket, SESSION);
      const jobId = ex.confirm(confirm(plan.id), SESSION).job.id;
      for (let i = 0; i < 10 && ex.jobView(jobId).legs[0].operation?.note == null; i++) { await ex.tick(); advance(1_000); }
      const pending = ex.jobView(jobId);
      assert.deepEqual([pending.locked, pending.legs[0].operation?.state, pending.legs[0].filledQuantity, fakeBn.orders.size],
        [true, 'open', '0', hedgeBefore]);
      assert.match(pending.legs[0].operation?.note ?? '', /缺少可核对的累计成交数量/);
      Object.assign(row, { status: 'rejected', reject_reason: 'Max slippage exceeded', updated_at: new Date(now).toISOString() });
      const job = await settle({ ex, advance } as Harness, jobId);
      assert.deepEqual([job.locked, job.legs[0].operation?.state, job.legs[0].filledQuantity, job.legs[0].averagePrice,
        job.legs[1].filledQuantity, job.legs[1].operation, marketCalls, fakeBn.orders.size],
      [false, 'rejected', '0', null, '0', null, before + 1, hedgeBefore]);
      assert.equal(job.legs[0].operation?.note, null);
      // Only one-direction timed plans consume this reason to wait for another opportunity.
      assert.deepEqual([job.status, job.endCode], ['failed', 'native_price_rejected']);
      assert.match(job.reason ?? '', /首腿未成交.*未发送对冲腿/);
    });

    await t.test('分时 Var 首腿滑点拒单保留余量，在原报价不变时也能按阈值内保护价继续', async () => {
      positions.splice(0); fakeBn.net.set('KAITOUSDT', 0);
      const before = marketCalls, hedgeBefore = fakeBn.orders.size;
      const rfqId = 'timed-rejected-slippage';
      receipt = () => ({ rfq_id: rfqId });
      history = q => q.get('rfq_id') === rfqId ? { result: [{
        rfq_id: rfqId, status: 'rejected', reject_reason: 'Max slippage exceeded', qty: '10', side: 'buy',
        instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC' },
        updated_at: new Date(now).toISOString(),
      }], total: 1 } : { result: [], total: 0 };
      const plan = await ex.nativePreview({ ...leadTicket, quantity: '0', automation: { timed: {
        totalQuantity: '10', maxQuantity: '10', maxLegUsdt: '800', intervalSec: 10, spreadPercent: '-0.1',
      } } }, SESSION);
      ex.startNative(confirm(plan.id), SESSION);
      await ex.tickNative();
      const first = ex.nativeState().rules.find(r => r.id === plan.id)!;
      const miss = await settle({ ex, advance } as Harness, first.jobId!);
      assert.equal(miss.endCode, 'native_price_rejected');
      assert.equal(miss.legs[0].priceBound, '70.17017017');
      await ex.tickNative();
      const waiting = ex.nativeState().rules.find(r => r.id === plan.id)!;
      assert.deepEqual([waiting.phase, waiting.held, marketCalls, fakeBn.orders.size], ['waiting', '0', before + 1, hedgeBefore]);
      advance(10_000);
      receipt = undefined; history = () => [];
      await ex.tickNative();
      const next = ex.nativeState().rules.find(r => r.id === plan.id)!;
      assert.notEqual(next.jobId, first.jobId);
      const done = await settle({ ex, advance } as Harness, next.jobId!);
      assert.equal(done.status, 'completed', done.reason ?? '');
      await ex.tickNative();
      const ended = ex.nativeState().rules.find(r => r.id === plan.id)!;
      assert.deepEqual([ended.phase, ended.held, marketCalls, fakeBn.orders.size], ['ended', '10', before + 2, hedgeBefore + 1]);
    });

    await t.test('Var 首腿 pending 超过收尾等待转人工后才拒单：委托按零成交结清，任务保持 attention 与锁，零对冲', async () => {
      positions.splice(0); fakeBn.net.set('KAITOUSDT', 0); history = () => [];
      const rfqId = 'lead-late-rejected-rfq', before = marketCalls, hedgeBefore = fakeBn.orders.size;
      receipt = () => ({ rfq_id: rfqId });
      const row = {
        rfq_id: rfqId,
        instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC' },
        side: 'buy', qty: '10', price: '70.12', status: 'pending', updated_at: new Date(now).toISOString(),
      };
      history = q => q.get('rfq_id') === rfqId ? { result: [row], total: 1 } : { result: [], total: 0 };
      const plan = await ex.nativePreview(leadTicket, SESSION);
      const jobId = ex.confirm(confirm(plan.id), SESSION).job.id;
      const held = await settle({ ex, advance } as Harness, jobId, { ticks: 120, stepMs: 1_000 });
      assert.deepEqual([held.status, held.locked, held.legs[0].operation?.state, fakeBn.orders.size], ['attention', true, 'open', hedgeBefore]);
      assert.match(held.reason ?? '', /不支持撤单/);
      Object.assign(row, { status: 'rejected', reject_reason: 'Max slippage exceeded', updated_at: new Date(now).toISOString() });
      for (let i = 0; i < 10 && ex.jobView(jobId).legs[0].operation?.state === 'open'; i++) { await ex.tick(); advance(1_000); }
      const job = ex.jobView(jobId);
      assert.match(job.reason ?? '', /已核实为价格保护拒单，首腿零成交/);
      assert.deepEqual([job.status, job.locked, job.legs[0].operation?.state, job.legs[0].filledQuantity, job.legs[1].operation, marketCalls, fakeBn.orders.size],
        ['attention', true, 'rejected', '0', null, before + 1, hedgeBefore]);
      await ex.acknowledge(jobId, randomUUID(), SESSION);
      assert.equal(ex.jobView(jobId).locked, false);
    });

    for (const foreign of [false, true]) {
      await t.test(foreign ? '对冲账户截然不同的同名字段保留外部委托拦截' : 'Var 对冲首单已补出双编号，活动视图短时只回 RFQ 编号仍能补余量', async () => {
        // Start each independent venue scenario flat after the preceding matched exposure.
        positions.splice(0); fakeBn.net.set('KAITOUSDT', 0); history = () => [];
        const sizes: string[] = [], orderId = 'hedge-order', rfq = 'hedge-rfq';
        receipt = (side, qty) => {
          sizes.push(qty);
          if (sizes.length === 1) return { order_id: orderId };
          positions[0].qty = '-10';
          return { order_id: 'remainder', side, qty, status: 'filled', filled_qty: qty, execution_price: '70.10' };
        };
        history = q => {
          if (sizes.length !== 1) return [];
          if (q.has('order_id')) {
            positions.splice(0, positions.length, { underlying: 'KAITO', qty: '-3' });
            return { orders: [{ underlying: 'KAITO', side: 'sell', qty: '10', status: 'canceled', filled_qty: '3', execution_price: '70.10', rfq_id: rfq, order_id: orderId }], total: 1 };
          }
          const ids = foreign ? { order_id: rfq } : { rfq_id: rfq };
          return { orders: [{ ...ids, underlying: 'KAITO', status: 'open' }], total: 1 };
        };
        const plan = await ex.nativePreview({ ...leadTicket, longVenue: 'binance', shortVenue: 'variational' }, SESSION);
        const jobId = ex.confirm(confirm(plan.id), SESSION).job.id;
        const job = await settle({ ex, advance } as Harness, jobId);
        assert.deepEqual(sizes, foreign ? ['10'] : ['10', '7']);
        assert.equal(job.legs[1].filledQuantity, foreign ? '3' : '10');
        if (foreign) {
          assert.equal(job.status, 'attention');
          assert.match(job.reason ?? '', /外部|活动委托/);
        } else assert.equal(job.status, 'completed');
      });
    }

    // Removing Var token immediately revokes tradingCredentials (L207) and prevents placement.
    await session.remove({ revision: 2 });
    assert.equal(session.tradingCredentials(), null);
    assert.equal(varConn.available?.(), false);
    ex.unregisterAccount('variational');
    assert.equal(ex.nativeState().venues.includes('variational'), false);
    await assert.rejects(ex.nativePreview(leadTicket, SESSION), /variational|未连接|账户/i);
  } finally {
    session.stop();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Variational 保护价下截断不越界，余量不足拒发置 price_moved 且自动规则保持 waiting；/me 预读失败走 not-sent，无撤单能力超时收敛', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-guard-'));
  let now = Date.UTC(2026, 11, 2, 9, 0, 0);
  const addr = '0x9999888877776666555544443333222211110000';
  const tok = fakeVariationalToken(now + 3_600_000, 'guard', addr);
  let failMe = false;
  let ackNoStatus = false;
  let marketCalls = 0;
  let indicativeCalls = 0;
  let flipOnPlaceCall = 0;
  let askQuote = '100.00';

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const p = new URL(url).pathname;
    if (p === '/api/me') {
      if (failMe) return new Response('gateway down', { status: 502 });
      return new Response(JSON.stringify({ token: tok, address: addr }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/quotes/indicative') {
      indicativeCalls++;
      if (flipOnPlaceCall > 0 && indicativeCalls >= flipOnPlaceCall) askQuote = '100.25';
      const body = JSON.parse(String(init.body ?? '{}')) as { qty: string };
      return new Response(JSON.stringify({
        quote_id: `q-g-${now}-${indicativeCalls}`,
        instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: 3600 },
        qty: body.qty,
        bid: '99.95',
        ask: askQuote,
        mark_price: '100.00',
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: '1', max_qty: '1000', min_qty_tick: '1' }, ask: { min_qty: '1', max_qty: '1000', min_qty_tick: '1' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/orders/new/market') {
      marketCalls++;
      if (ackNoStatus) {
        return new Response(JSON.stringify({ rfq_id: `ack-only-${marketCalls}` }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ rfq_id: `m-${marketCalls}`, side: 'buy', qty: '1', filled_qty: '1', execution_price: askQuote, status: 'cleared', updated_at: new Date(now).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/positions' || p === '/api/orders/v2') return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  };

  const statsFetch = async () => new Response(JSON.stringify({
    listings: [{ ticker: 'KAITO-PERP', contract_type: 'perpetual', name: 'Kaito', mark_price: '100', funding: { interval_seconds: 3600, next: { annualized_rate: '0.05' } } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  const store = openStore(join(dir, 'executor.sqlite'));
  const fakeBn = new bn.FakeBinance();
  fakeBn.clock = now; fakeBn.fillAll = true;
  fakeBn.info = [bn.symbolInfo({ symbol: 'KAITOUSDT', baseAsset: 'KAITO', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 })];
  const bnFetch: typeof fetch = async (url, init) => new URL(String(url)).pathname === '/fapi/v1/depth'
    ? bn.json({ lastUpdateId: 1027024, E: now - 250, T: now - 250, bids: [['102.00', '31.0']], asks: [['102.10', '12.5']] })
    : fakeBn.fetch(String(url), init ?? {});
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: bnFetch as never, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch, now: () => now });
  const ex = createExecutor({ store, environment: 'mainnet', nativeRules: createNativeRules, connectors: [bnConn, varConn], now: () => now, budgets: { callTimeoutMs: 500, unresolvedGraceMs: 200 } });

  try {
    ex.acquire();
    ex.registerAccount(bn.binding());
    await session.update({ token: tok, revision: 0 });
    const creds = session.tradingCredentials()!;
    const binding = { venue: 'variational' as const, environment: 'mainnet' as const, accountId: creds.address!, accountMode: 'one-way' as const, credentialVersion: creds.credentialVersion };
    ex.registerAccount(binding);

    // P0: limitPrice === ask (0 bp headroom) and 0.5 bp (< 1 bp MIN_LEAD_SLIPPAGE) must refuse before send without calling /orders/new/market
    const ac = new AbortController();
    for (const tightLimit of ['100.00', '100.005']) {
      await assert.rejects(
        varConn.place(binding, { clientOrderId: 'c1', symbol: 'KAITOUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'limit', limitPrice: tightLimit, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
        (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string; reasonCode?: string }).kind === 'not-sent' && (err as { reasonCode?: string }).reasonCode === 'price_moved',
      );
    }
    assert.equal(marketCalls, 0);

    // P2-1: Auto rule with tight ask moving between preview/guard and place() yields price_moved and stays in 'waiting'
    const autoTicket: NativeTicket = {
      symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'open', quantity: '1', slippageBps: 10,
      automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '200', rounds: 1 },
    };
    const plan = await ex.nativePreview(autoTicket, SESSION);
    ex.startNative(confirm(plan.id), SESSION);
    const rule = ex.nativeState().rules[0]!;
    askQuote = '100.00';
    await ex.tickNative();
    const ruleJobId = ex.nativeState().jobs[0]?.id;
    assert.ok(ruleJobId);
    // Next indicative (+1) is guardLead (keeps 100.00); call after (+2) is place() pre-send quote -> flips to 100.25 -> price_moved
    flipOnPlaceCall = indicativeCalls + 2;
    const priceJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ruleJobId);
    assert.equal(priceJob.status, 'failed');
    assert.equal(priceJob.endCode, 'price_moved');
    assert.equal(marketCalls, 0);
    await ex.tickNative();
    assert.equal(ex.nativeState().rules.find(r => r.id === rule.id)?.phase, 'waiting');
    ex.stopNative(rule.id);
    await ex.tickNative();

    // P2-3: cancelable: false + acknowledged (no status) enters withdraw and bounds cleanly to attention without calling cancel()
    flipOnPlaceCall = 0;
    askQuote = '100.00';
    ackNoStatus = true;
    const ackPlan = await ex.nativePreview({ symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'open', quantity: '1', slippageBps: 20 }, SESSION);
    const ackId = ex.confirm(confirm(ackPlan.id), SESSION).job.id;
    await ex.tick();
    ex.requestStop(ackId, randomUUID(), SESSION);
    await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ackId, { stepMs: 250 });
    const ackJob = ex.recentJobs(10, 'native').find(j => j.id === ackId)!;
    assert.equal(ackJob.status, 'attention');
    assert.match(ackJob.reason ?? '', /不支持撤单/);
    await ex.acknowledge(ackId, randomUUID(), SESSION);
    assert.equal(varConn.capabilities.cancelable, false);

    // P2-2: requireCreds(true) with missing address & failing /api/me throws 'not-sent' (never 'read-failed')
    const meDir = mkdtempSync(join(tmpdir(), 'tp-var-me-fail-'));
    try {
      const tokNoAddr = fakeVariationalToken(now + 3_600_000, 'noaddr');
      writeFileSync(join(meDir, VARIATIONAL_SESSION_FILE), JSON.stringify({ version: 1, revision: 1, token: tokNoAddr, updatedAt: new Date(now).toISOString() }), { mode: 0o600 });
      failMe = true;
      const meSession = createVariationalSession({ dir: meDir, fetcher: varFetch as never, now: () => now, log: () => {} });
      const meVarConn = createVariationalConnector({ session: meSession, fetcher: varFetch as never, statsFetch, now: () => now });
      try {
        await assert.rejects(
          meVarConn.place({ ...binding, accountId: creds.address! }, { clientOrderId: 'c2', symbol: 'KAITOUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
          (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
        );
      } finally {
        meSession.stop();
      }
    } finally {
      rmSync(meDir, { recursive: true, force: true });
    }
  } finally {
    session.stop();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Variational 放开 28800s 与 14400s 加密永续且发送固定 funding_interval_s=3600；途中切换周期仍可平仓，非加密/swap/超长及 quote/place 均拦截', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-intervals-'));
  let now = Date.UTC(2026, 11, 2, 10, 0, 0);
  const addr = '0x22223333444455556666777788889999aaaabbbb';
  const tok = fakeVariationalToken(now + 3_600_000, 'iv', addr);
  const seenInstruments: unknown[] = [];
  let statsFetchCalls = 0;
  let marketCalls = 0;
  let btcIntervalS = 28_800;
  let statsMode: 'ok' | '500' | 'malformed' = 'ok';
  const positions: { underlying: string; instrumentType: 'perpetual_future' | 'perpetual_rwa_future'; kind?: unknown; qty: string }[] = [];
  const ordersById = new Map<string, Record<string, unknown>>();
  let spcxIndicativeRetries = 0;
  let alternateKind: 'echo' | 'commodity' | '' | null = 'commodity';
  let alternateQty: 'echo' | 'missing' | 'null' = 'echo';

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const parsed = new URL(url);
    const p = parsed.pathname;
    if (p === '/api/me') {
      return new Response(JSON.stringify({ token: tok, address: addr }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/quotes/indicative') {
      const body = JSON.parse(String(init.body ?? '{}')) as { instrument: Record<string, unknown>; qty: string };
      seenInstruments.push(body.instrument);
      const underlying = String(body.instrument.underlying);
      if (underlying === 'SPCX' && body.instrument.kind === 'etf') {
        spcxIndicativeRetries++;
        return new Response(JSON.stringify({ error: 'unsupported kind etf' }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      if (underlying === 'QNT' && body.instrument.instrument_type === 'perpetual_rwa_future') {
        return new Response(JSON.stringify({ error: 'not an rwa contract' }), { status: 404, headers: { 'content-type': 'application/json' } });
      }
      const [price, bid, ask] = underlying === 'BTC'
        ? ['60000', '59990', '60010']
        : underlying === 'INTC'
          ? ['59.12', '59.10', '59.14']
          : underlying === 'QQQ'
            ? ['520.2', '520.1', '520.3']
            : underlying === 'SPCX'
              ? ['26.0', '25.9', '26.1']
              : underlying === 'QNT'
                ? ['100', '99.9', '100.1']
                : ['0.14', '0.139', '0.141'];
      const step = ['INTC', 'QQQ', 'SPCX'].includes(underlying) ? '0.1' : '0.001';
      return new Response(JSON.stringify({
        quote_id: `q-iv-${seenInstruments.length}:${underlying}`,
        instrument: underlying === 'SPCX' && alternateKind !== 'echo' ? { ...body.instrument, kind: alternateKind } : body.instrument,
        qty: underlying !== 'SPCX' || alternateQty === 'echo' ? body.qty : alternateQty === 'null' ? null : undefined,
        bid,
        ask,
        mark_price: price,
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: step, max_qty: '100', min_qty_tick: step }, ask: { min_qty: step, max_qty: '100', min_qty_tick: step } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/orders/new/market') {
      marketCalls++;
      const body = JSON.parse(String(init.body ?? '{}')) as { quote_id: string; side: 'buy' | 'sell'; is_reduce_only: boolean };
      const underlying = body.quote_id.split(':')[1] ?? 'BTC';
      const isRwa = ['INTC', 'QQQ', 'SPCX'].includes(underlying);
      const qtyDelta = underlying === 'INTC' ? (body.side === 'buy' ? 20 : -20) : (body.side === 'buy' ? 0.1 : -0.1);
      const qtyStr = underlying === 'INTC' ? '20' : '0.1';
      const instrument = isRwa
        ? { underlying, instrument_type: 'perpetual_rwa_future' as const, settlement_asset: 'USDC', kind: (underlying === 'QQQ' ? 'etf' : 'equity') as 'equity' | 'etf' }
        : { underlying, instrument_type: 'perpetual_future' as const, settlement_asset: 'USDC', funding_interval_s: 3600 };
      const existing = positions.find(item => item.underlying === underlying);
      if (existing) existing.qty = String(Number(existing.qty) + qtyDelta);
      else positions.push({ underlying, instrumentType: instrument.instrument_type, kind: 'kind' in instrument ? instrument.kind : undefined, qty: String(qtyDelta) });
      const rfqId = `rfq-iv-${marketCalls}`;
      const row = {
        rfq_id: rfqId,
        instrument,
        side: body.side,
        qty: qtyStr,
        filled_qty: qtyStr,
        execution_price: underlying === 'INTC' ? (body.side === 'buy' ? '59.14' : '59.10') : (body.side === 'buy' ? '60010' : '59990'),
        status: 'cleared',
        updated_at: new Date(now).toISOString(),
      };
      ordersById.set(rfqId, row);
      return new Response(JSON.stringify(row), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/positions') {
      return new Response(JSON.stringify(positions.filter(item => Math.abs(Number(item.qty)) > 1e-12).map(item => ({
        position_info: {
          instrument: {
            underlying: item.underlying,
            instrument_type: item.instrumentType,
            kind: item.kind,
            settlement_asset: 'USDC',
          },
          qty: item.qty,
        },
      }))), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/orders/v2') {
      const rfqId = parsed.searchParams.get('rfq_id');
      if (rfqId) {
        const hit = ordersById.get(rfqId);
        return Response.json({ orders: hit ? [hit] : [], total: hit ? 1 : 0 });
      }
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const statsFetch = async () => {
    statsFetchCalls++;
    if (statsMode === '500') return new Response('unavailable', { status: 500 });
    if (statsMode === 'malformed') return new Response(JSON.stringify({ error: 'rate limited' }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({
      listings: [
        { ticker: 'BTC-PERP', contract_type: 'perpetual', name: 'Bitcoin', mark_price: '60000', funding: { interval_seconds: btcIntervalS, next: { annualized_rate: '0.1095' } } },
        { ticker: 'WIF-PERP', contract_type: 'perpetual', name: 'dogwifhat', mark_price: '0.14', funding: { interval_seconds: 14_400, next: { annualized_rate: '0.1095' } } },
        { ticker: 'QNT-PERP', contract_type: 'perpetual', name: 'Quant', mark_price: '100', funding: { interval_seconds: 28_800, next: { annualized_rate: '0.05' } } },
        { ticker: 'INTC-PERP', contract_type: 'perpetual', name: 'Intel Corporation', mark_price: '59.12', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'AAPL-PERP', contract_type: 'perpetual', name: 'Apple Inc.', mark_price: '230', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'EIDO-PERP', contract_type: 'perpetual', name: 'iShares MSCI Indonesia ETF', mark_price: '11', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'QQQ-PERP', contract_type: 'perpetual', name: 'Invesco QQQ Trust', mark_price: '520.2', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'SPCX-PERP', contract_type: 'perpetual', name: 'SPAC and New Issue ETF', mark_price: '26', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'FAKEEQ-PERP', contract_type: 'perpetual', name: 'Fake Equity Inc.', mark_price: '45', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'US500-PERP', contract_type: 'perpetual', name: 'US 500 Index', mark_price: '6000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'GOLD-SWAP', contract_type: 'swap', name: 'Gold Swap', mark_price: '3600', funding: { interval_seconds: 86_400, next: { annualized_rate: '0.02' } } },
        { ticker: 'FOOSWAP-SWAP', contract_type: 'swap', name: 'Foo Crypto Swap', mark_price: '12', funding: { interval_seconds: 86_400, next: { annualized_rate: '0.02' } } },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  const store = openStore(join(dir, 'executor.sqlite'));
  const fakeBn = new bn.FakeBinance();
  fakeBn.clock = now;
  fakeBn.fillAll = true;
  fakeBn.info = [
    bn.symbolInfo({ symbol: 'BTCUSDT', baseAsset: 'BTC', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'WIFUSDT', baseAsset: 'WIF', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'INTCUSDT', baseAsset: 'INTC', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
  ];
  const bnFetch: typeof fetch = async (url, init) => new URL(String(url)).pathname === '/fapi/v1/depth'
    ? (() => {
        const sym = new URL(String(url)).searchParams.get('symbol') ?? 'BTCUSDT';
        const isIntc = sym === 'INTCUSDT';
        return bn.json({ lastUpdateId: 1027024, E: now - 200, T: now - 200, bids: [[isIntc ? '59.13' : '60020', '100']], asks: [[isIntc ? '59.15' : '60030', '100']] });
      })()
    : fakeBn.fetch(String(url), init ?? {});
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: bnFetch as never, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch, now: () => now });
  const ex = createExecutor({ store, environment: 'mainnet', nativeRules: createNativeRules, connectors: [bnConn, varConn], now: () => now });

  try {
    ex.acquire();
    ex.registerAccount(bn.binding());
    await session.update({ token: tok, revision: 0 });
    const creds = session.tradingCredentials()!;
    const varBinding = { venue: 'variational' as const, environment: 'mainnet' as const, accountId: creds.address!, accountMode: 'one-way' as const, credentialVersion: creds.credentialVersion };
    ex.registerAccount(varBinding);

    const ac = new AbortController();
    // 1. BTC (28800s) fresh statsFetch & WIF (14400s) statsCache hit
    const btcInst = await varConn.instrument('BTCUSDT', { signal: ac.signal });
    assert.equal(btcInst.symbol, 'BTCUSDT');
    assert.equal(btcInst.settleAsset, 'USDC');
    const wifInst = await varConn.instrument('WIFUSDT', { signal: ac.signal });
    assert.equal(wifInst.symbol, 'WIFUSDT');
    assert.equal(statsFetchCalls, 1, '第 2 次查询应命中 statsCache');

    // 2. Full open + mid-position funding interval change (28800 -> 14400 -> 3600) + manual close completed
    const openPlan = await ex.nativePreview({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'variational', action: 'open', quantity: '0.1', slippageBps: 20 }, SESSION);
    assert.ok(openPlan.id);
    assert.equal(openPlan.legs.length, 2);
    assert.equal(openPlan.legs[0]!.symbol, 'BTCUSDT');
    const openJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(openPlan.id), SESSION).job.id);
    assert.equal(openJob.status, 'completed');

    for (let step = 0; step < 5; step++) {
      now += 13_000; fakeBn.clock = now;
      assert.equal(ex.acquire(), true);
    }
    btcIntervalS = 14_400;
    const closePlan = await ex.nativePreview({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'variational', action: 'close', quantity: '0.1', slippageBps: 20 }, SESSION);
    assert.equal(closePlan.legs[1]!.reduceOnly, true);
    btcIntervalS = 3_600;
    const closeJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(closePlan.id), SESSION).job.id);
    assert.equal(closeJob.status, 'completed');

    // 3. Sent crypto indicative instruments keep funding_interval_s = 3600
    const cryptoInsts = seenInstruments.filter(inst => (inst as { underlying?: string }).underlying === 'BTC');
    assert.ok(cryptoInsts.length >= 2);
    for (const inst of cryptoInsts) {
      assert.deepEqual(Object.keys(inst as object).sort(), ['funding_interval_s', 'instrument_type', 'settlement_asset', 'underlying']);
      assert.equal((inst as { funding_interval_s: number }).funding_interval_s, 3600);
      assert.equal((inst as { instrument_type: string }).instrument_type, 'perpetual_future');
      assert.equal((inst as { settlement_asset: string }).settlement_asset, 'USDC');
    }

    // 3b. Verified 1:1 equity (INTC) & ETF (QQQ) E2E open/close + query; SPCX 400 retry once (etf -> equity) and cache
    const intcInst = await varConn.instrument('INTCUSDT', { signal: ac.signal });
    assert.equal(intcInst.assetClass, 'equity');
    const qqqQuote = await varConn.quote('QQQUSDT', { signal: ac.signal });
    assert.equal(qqqQuote.bid, '520.1');
    await assert.rejects(varConn.quote('SPCXUSDT', { signal: ac.signal }), /询价合约与请求不一致/);
    const alternateOrder = { clientOrderId: 'incomplete-rfq', symbol: 'SPCXUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, reduceOnly: false } as const;
    for (const kind of [null, ''] as const) {
      alternateKind = kind;
      const before = marketCalls;
      await assert.rejects(varConn.place(varBinding, alternateOrder, { signal: ac.signal, beforeSend() {} }), { kind: 'not-sent', message: /询价合约/ });
      assert.equal(marketCalls, before);
    }
    alternateKind = 'echo';
    for (const mode of ['missing', 'null'] as const) {
      alternateQty = mode;
      const before = marketCalls;
      await assert.rejects(varConn.place(varBinding, alternateOrder, { signal: ac.signal, beforeSend() {} }), { kind: 'not-sent', message: /询价数量/ });
      assert.equal(marketCalls, before);
    }
    alternateQty = 'echo';
    const spcxQ1 = await varConn.quote('SPCXUSDT', { signal: ac.signal });
    const spcxQ2 = await varConn.quote('SPCXUSDT', { signal: ac.signal });
    assert.equal(spcxQ1.bid, '25.9');
    assert.equal(spcxQ2.bid, '25.9');
    assert.equal(spcxIndicativeRetries, 6, '错类、空类别和缺数量均不能缓存备用合约，核验通过后才缓存');

    const intcOpenPlan = await ex.nativePreview({ symbol: 'INTCUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'open', quantity: '20', slippageBps: 20 }, SESSION);
    assert.equal(intcOpenPlan.legs[0]!.symbol, 'INTCUSDT');
    const intcOpenJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(intcOpenPlan.id), SESSION).job.id);
    assert.equal(intcOpenJob.status, 'completed');
    const intcAcc = await varConn.account(varBinding, ['INTCUSDT'], { signal: ac.signal });
    assert.equal(intcAcc.positions.some(p => p.symbol === 'INTCUSDT' && p.side === 'long' && p.quantity === '20'), true);
    const intcClosePlan = await ex.nativePreview({ symbol: 'INTCUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'close', quantity: '20', slippageBps: 20 }, SESSION);
    assert.equal(intcClosePlan.legs[0]!.reduceOnly, true);
    const intcCloseJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(intcClosePlan.id), SESSION).job.id);
    assert.equal(intcCloseJob.status, 'completed');

    // Cross-asset mismatch (crypto BTC vs simulated equity MISMATCH) must fail with HTTP 409 asset_class_mismatch
    fakeBn.info.push(bn.symbolInfo({ symbol: 'QQQUSDT', baseAsset: 'QQQ', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 }));
    await assert.rejects(
      ex.nativePreview({ symbol: 'QQQUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'open', quantity: '1', slippageBps: 20 }, SESSION),
      (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'asset_class_mismatch',
    );

    // 4. Verified 1:1 equity/ETF AAPL/EIDO accepted; reject index, swap, unverified equity, >16-char base, and unlisted across instrument/quote/place
    assert.equal((await varConn.instrument('AAPLUSDT', { signal: ac.signal })).assetClass, 'equity');
    assert.equal((await varConn.instrument('EIDOUSDT', { signal: ac.signal })).assetClass, 'equity');
    const rejectedNonTradable = [
      ['US500USDT', /不是 Variational 可交易的加密或股票\/ETF 永续合约/],
      ['GOLDUSDT', /不是 Variational 可交易的加密或股票\/ETF 永续合约/],
      ['FOOSWAPUSDT', /不是 Variational 可交易的加密或股票\/ETF 永续合约/],
      ['FAKEEQUSDT', /未通过 1:1 股票\/ETF 永续核对/],
    ] as const;
    for (const [sym, pattern] of rejectedNonTradable) {
      await assert.rejects(varConn.instrument(sym, { signal: ac.signal }), pattern);
      await assert.rejects(varConn.quote(sym, { signal: ac.signal }), pattern);
      for (const reduceOnly of [false, true]) {
        await assert.rejects(
          varConn.place(varBinding, { clientOrderId: `bad-${reduceOnly}`, symbol: sym, side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
          (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
        );
      }
    }
    await assert.rejects(varConn.instrument('NOTLISTEDUSDT', { signal: ac.signal }), /未上架 NOTLISTED 永续合约/);
    await assert.rejects(varConn.quote('NOTLISTEDUSDT', { signal: ac.signal }), /未上架 NOTLISTED 永续合约/);
    for (const reduceOnly of [false, true]) {
      await assert.rejects(
        varConn.place(varBinding, { clientOrderId: `unlisted-${reduceOnly}`, symbol: 'NOTLISTEDUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
        (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
      );
    }
    await assert.rejects(varConn.instrument('ABCDEFGHIJKLMNOPQUSDT', { signal: ac.signal }), /不在 Variational 原生可交易合约内/);
    await assert.rejects(varConn.quote('ABCDEFGHIJKLMNOPQUSDT', { signal: ac.signal }), /不在 Variational 可读合约内/);
    await assert.rejects(
      varConn.place(varBinding, { clientOrderId: 'bad-len', symbol: 'ABCDEFGHIJKLMNOPQUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
      (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
    );

    // 5. L084: reduceOnly place succeeds on both HTTP 500 and HTTP 200 malformed stats (crypto BTC, equity INTC & cold-start colliding QNT), while non-reduceOnly refuses
    for (const mode of ['500', 'malformed'] as const) {
      for (let step = 0; step < 5; step++) {
        now += 13_000; fakeBn.clock = now;
        assert.equal(ex.acquire(), true);
      }
      statsMode = mode;
      const reduceReport = await varConn.place(
        varBinding,
        { clientOrderId: `red-${mode}`, symbol: 'BTCUSDT', side: 'buy', positionSide: 'long', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
        { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' },
      );
      assert.equal(reduceReport.status, 'filled');
      const intcReduce = await varConn.place(
        varBinding,
        { clientOrderId: `red-intc-${mode}`, symbol: 'INTCUSDT', side: 'sell', positionSide: 'short', quantity: '20', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
        { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' },
      );
      assert.equal(intcReduce.status, 'filled');
      await assert.rejects(
        varConn.place(varBinding, { clientOrderId: `open-${mode}`, symbol: 'BTCUSDT', side: 'buy', positionSide: 'long', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
        (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
      );
    }
    // Cold-start restart (stats 500 from start): account() retains omitted-kind perpetual_rwa_future (INTC) positions, reduceOnly QNT (crypto colliding with equity table) falls back cleanly and honors expectedAssetClass, and query() recovers RWA order
    statsMode = '500';
    for (let i = positions.length - 1; i >= 0; i--) {
      if (positions[i]!.underlying === 'INTC') positions.splice(i, 1);
    }
    positions.push({ underlying: 'INTC', instrumentType: 'perpetual_rwa_future', qty: '20' });
    const coldConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch, now: () => now });
    const coldAcc = await coldConn.account(varBinding, ['BTCUSDT', 'INTCUSDT'], { signal: ac.signal });
    assert.equal(coldAcc.venue, 'variational');
    assert.equal(coldAcc.positions.some(p => p.symbol === 'INTCUSDT' && p.side === 'long' && p.quantity === '20'), true);
    const coldIntcReduce = await coldConn.place(
      varBinding,
      { clientOrderId: 'cold-intc-reduce', symbol: 'INTCUSDT', side: 'sell', positionSide: 'short', quantity: '20', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
      { signal: ac.signal, beforeSend() {}, positionMode: 'one-way', expectedAssetClass: 'equity' },
    );
    assert.equal(coldIntcReduce.status, 'filled');
    const rejectQntEquityExit = async (connector: typeof coldConn) => {
      const calls = marketCalls, quotes = seenInstruments.length;
      await assert.rejects(connector.place(varBinding,
        { clientOrderId: 'wrong-class-exit', symbol: 'QNTUSDT', side: 'sell', positionSide: 'short', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
        { signal: ac.signal, beforeSend: () => assert.fail('错类减仓不应准备成交'), expectedAssetClass: 'equity' }), bn.kind('not-sent'));
      assert.equal(marketCalls, calls);
      assert.deepEqual(seenInstruments.slice(quotes).map(item => (item as { kind: string }).kind).sort(), ['equity', 'etf']);
    };
    await rejectQntEquityExit(coldConn);
    const qntCallsBefore = seenInstruments.length;
    const coldQntReduce = await coldConn.place(
      varBinding,
      { clientOrderId: 'cold-qnt-reduce', symbol: 'QNTUSDT', side: 'sell', positionSide: 'short', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
      { signal: ac.signal, beforeSend() {}, positionMode: 'one-way', expectedAssetClass: 'crypto' },
    );
    assert.equal(coldQntReduce.status, 'filled');
    assert.equal((seenInstruments[qntCallsBefore] as { instrument_type?: string }).instrument_type, 'perpetual_future');
    const coldQntAutoReduce = await coldConn.place(
      varBinding,
      { clientOrderId: 'cold-qnt-auto-reduce', symbol: 'QNTUSDT', side: 'sell', positionSide: 'short', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
      { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' },
    );
    assert.equal(coldQntAutoReduce.status, 'filled');
    const receivedRfq = (remoteId: string) => ({ signal: ac.signal, remoteId, varOrderIdentity: { source: 'rfq_id' as const, rfq_id: remoteId } });
    const coldQueried = await coldConn.query(
      varBinding,
      { clientOrderId: 'pa1-intc-open-query-0', symbol: 'INTCUSDT', side: 'buy', positionSide: 'long', quantity: '20', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false },
      { ...receivedRfq([...ordersById.entries()].find(([, row]) => (row.instrument as { underlying?: string })?.underlying === 'INTC')?.[0] ?? 'rfq-iv-3'), expectedAssetClass: 'equity' },
    );
    assert.equal(coldQueried?.status, 'filled');
    statsMode = 'ok';

    // Round-2 regressions: expectedAssetClass vs stats mismatch (non-poisoning resolvedSpecs), expired statsCache account() fallback, uppercase kind / rejected perpetual_future kind, query override & delisted recovery
    await varConn.instrument('QNTUSDT', { signal: ac.signal });
    await varConn.instrument('INTCUSDT', { signal: ac.signal });
    await assert.rejects(
      varConn.place(varBinding, { clientOrderId: 'r2-qnt-mismatch', symbol: 'QNTUSDT', side: 'buy', positionSide: 'long', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way', expectedAssetClass: 'equity' }),
      (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent' && /与预期 equity 不符/.test(err.message),
    );
    await assert.rejects(
      varConn.place(varBinding, { clientOrderId: 'r2-intc-mismatch', symbol: 'INTCUSDT', side: 'buy', positionSide: 'long', quantity: '20', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way', expectedAssetClass: 'crypto' }),
      (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent' && /与预期 crypto 不符/.test(err.message),
    );
    const mismatchReduceIdx = seenInstruments.length;
    await assert.rejects(
      varConn.place(
        varBinding,
        { clientOrderId: 'r2-intc-reduce-crypto', symbol: 'INTCUSDT', side: 'sell', positionSide: 'short', quantity: '20', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
        { signal: ac.signal, beforeSend() {}, positionMode: 'one-way', expectedAssetClass: 'crypto' },
      ),
      (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'uncertain',
    );
    assert.equal((seenInstruments[mismatchReduceIdx] as { instrument_type?: string }).instrument_type, 'perpetual_future');

    now += 61_000;
    fakeBn.clock = now;
    statsMode = '500';
    await rejectQntEquityExit(varConn);
    const afterMismatchIdx = seenInstruments.length;
    const r2IntcCachedReduce = await varConn.place(
      varBinding,
      { clientOrderId: 'r2-intc-reduce-cached', symbol: 'INTCUSDT', side: 'sell', positionSide: 'short', quantity: '20', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
      { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' },
    );
    assert.equal(r2IntcCachedReduce.status, 'filled');
    assert.equal((seenInstruments[afterMismatchIdx] as { instrument_type?: string }).instrument_type, 'perpetual_rwa_future');

    ordersById.set('rfq-upper-eq', {
      rfq_id: 'rfq-upper-eq',
      instrument: { underlying: 'INTC', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'EQUITY' },
      side: 'buy',
      qty: '20',
      filled_qty: '20',
      execution_price: '59.14',
      status: 'cleared',
      updated_at: new Date(now).toISOString(),
    });
    assert.equal((await varConn.query(varBinding, { clientOrderId: 'r2-q-upper', symbol: 'INTCUSDT', side: 'buy', positionSide: 'long', quantity: '20', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { ...receivedRfq('rfq-upper-eq'), expectedAssetClass: 'equity' }))?.status, 'filled');
    ordersById.set('rfq-bad-crypto-kind', {
      rfq_id: 'rfq-bad-crypto-kind',
      instrument: { underlying: 'BTC', instrument_type: 'perpetual_future', settlement_asset: 'USDC', kind: 'equity' },
      side: 'buy',
      qty: '0.1',
      filled_qty: '0.1',
      execution_price: '60010',
      status: 'cleared',
      updated_at: new Date(now).toISOString(),
    });
    await assert.rejects(
      varConn.query(varBinding, { clientOrderId: 'r2-q-bad-crypto', symbol: 'BTCUSDT', side: 'buy', positionSide: 'long', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { ...receivedRfq('rfq-bad-crypto-kind'), expectedAssetClass: 'crypto' }),
      (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'read-failed' && /合约类型与请求不一致/.test(err.message),
    );
    ordersById.set('rfq-qnt-rwa', {
      rfq_id: 'rfq-qnt-rwa',
      instrument: { underlying: 'QNT', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: 'equity' },
      side: 'buy',
      qty: '0.1',
      filled_qty: '0.1',
      execution_price: '100',
      status: 'cleared',
      updated_at: new Date(now).toISOString(),
    });
    await assert.rejects(
      varConn.query(varBinding, { clientOrderId: 'r2-q-qnt-cached', symbol: 'QNTUSDT', side: 'buy', positionSide: 'long', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, receivedRfq('rfq-qnt-rwa')),
      (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'read-failed' && /合约类型与请求不一致/.test(err.message),
    );
    assert.equal((await varConn.query(varBinding, { clientOrderId: 'r2-q-qnt-override', symbol: 'QNTUSDT', side: 'buy', positionSide: 'long', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { ...receivedRfq('rfq-qnt-rwa'), expectedAssetClass: 'equity' }))?.status, 'filled');

    const delistConn = createVariationalConnector({
      session,
      fetcher: varFetch as never,
      statsFetch: async () => new Response(JSON.stringify({ listings: [] }), { status: 200, headers: { 'content-type': 'application/json' } }),
      now: () => now,
    });
    assert.equal((await delistConn.query(varBinding, { clientOrderId: 'r2-q-delist', symbol: 'INTCUSDT', side: 'buy', positionSide: 'long', quantity: '20', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, receivedRfq('rfq-upper-eq')))?.status, 'filled');

    for (let i = positions.length - 1; i >= 0; i--) {
      if (positions[i]!.underlying === 'QNT') positions.splice(i, 1);
    }
    const qntRequest = { ...bn.order(), symbol: 'QNTUSDT', quantity: '0.1' };
    const qntRow = ordersById.get('rfq-qnt-rwa')!;
    for (const invalid of ['commodity', 7, null, '', 'unexpected']) {
      qntRow.instrument = { underlying: 'QNT', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC', kind: invalid };
      await assert.rejects(varConn.query(varBinding, qntRequest, { ...receivedRfq('rfq-qnt-rwa'), expectedAssetClass: 'equity' }), /合约类型与请求不一致/);
      positions.push({ underlying: 'QNT', instrumentType: 'perpetual_rwa_future', kind: invalid, qty: '5' });
      if (invalid === 'commodity') {
        assert.deepEqual((await varConn.account(varBinding, ['QNTUSDT'], { signal: ac.signal })).positions, []);
      } else {
        await assert.rejects(varConn.account(varBinding, ['QNTUSDT'], { signal: ac.signal }), /持仓合约类别无效/);
      }
      positions.pop();
    }
    for (const partial of [{ kind: 'crypto' }, { settlement_asset: 'USDT' }]) {
      qntRow.instrument = { underlying: 'QNT', ...partial };
      await assert.rejects(varConn.query(varBinding, qntRequest, { ...receivedRfq('rfq-qnt-rwa'), expectedAssetClass: 'equity' }), /合约类型与请求不一致/);
    }
    qntRow.instrument = { underlying: 'QNT' };
    assert.equal((await varConn.query(varBinding, qntRequest, { ...receivedRfq('rfq-qnt-rwa'), expectedAssetClass: 'equity' }))?.status, 'filled');
    qntRow.instrument = { underlying: 'QNT', instrument_type: 'perpetual_future', settlement_asset: 'USDC', kind: 'CRYPTO' };
    assert.equal((await varConn.query(varBinding, qntRequest, receivedRfq('rfq-qnt-rwa')))?.status, 'filled');
    positions.push({ underlying: 'QNT', instrumentType: 'perpetual_future', kind: 'CRYPTO', qty: '4' });
    assert.equal((await varConn.account(varBinding, ['QNTUSDT'], { signal: ac.signal })).positions[0]?.quantity, '4');
    positions.pop();
    positions.push({ underlying: 'QNT', instrumentType: 'perpetual_rwa_future', kind: 'equity', qty: '5' });
    const expiredAcc = await varConn.account(varBinding, ['QNTUSDT'], { signal: ac.signal });
    assert.equal(expiredAcc.positions.some(p => p.symbol === 'QNTUSDT' && p.quantity === '5'), true);
    positions.pop();
    statsMode = 'ok';

    const sharedMap = new Map([
      ['BTC', { symbol: 'BTC', contractType: 'perpetual', category: 'crypto', fundingIntervalS: 28_800, markPrice: 60_000 }],
      ['AAPL', { symbol: 'AAPL', contractType: 'perpetual', category: 'equity', fundingIntervalS: 28_800, markPrice: 230, confirmedRwaKind: 'equity' as const }],
      ['GOLD', { symbol: 'GOLD', contractType: 'swap', category: 'commodity', fundingIntervalS: 86_400, markPrice: 3_600 }],
    ]);
    const sharedConn = createVariationalConnector({
      session,
      fetcher: varFetch as never,
      statsLookup: base => sharedMap.get(base) ?? null,
      statsFetch: async () => { throw new Error('不应走回退 statsFetch'); },
      now: () => now,
    });
    assert.equal((await sharedConn.instrument('BTCUSDT', { signal: ac.signal })).symbol, 'BTCUSDT');
    assert.equal((await sharedConn.instrument('AAPLUSDT', { signal: ac.signal })).assetClass, 'equity');
    await assert.rejects(sharedConn.instrument('GOLDUSDT', { signal: ac.signal }), /不是 Variational 可交易的加密或股票\/ETF 永续合约/);
    assert.equal((await sharedConn.quote('AAPLUSDT', { signal: ac.signal })).bid, '0.139');
  } finally {
    session.stop();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('跨所聚合配对、三币种与跨币结算隔离、OKX 面值与模式校验、可空盈亏与单边敞口', () => {
  const accounts: NativeAccountPortfolioView[] = [
    {
      venue: 'binance', accountId: '***1001', accountMode: 'standard',
      balance: { data: { currency: 'USDT', equity: '25000', available: '20000', walletBalance: '24900', unrealizedPnl: '100', initialMargin: '5000', maintMargin: '250', usdt: null }, receivedAt: 1000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'BTCUSDT', side: 'long', quantity: '1', contracts: '1', contractSize: '1', entryPrice: '98000', markPrice: '99000', notional: '99000', unrealizedPnl: '1000', quoteCurrency: 'USDT', marginMode: 'cross' },
          { symbol: 'ETHUSDT', side: 'long', quantity: '2', contracts: '2', contractSize: '1', entryPrice: '3000', markPrice: '3100', notional: '6200', unrealizedPnl: '200', quoteCurrency: 'USDT', marginMode: 'cross' },
          { symbol: 'KAITOUSDT', side: 'short', quantity: '100', contracts: '100', contractSize: '1', entryPrice: '2.05', markPrice: '2.00', notional: '200', unrealizedPnl: '5', quoteCurrency: 'USDT', marginMode: 'cross' },
        ],
        receivedAt: 1000, failedAt: null, error: null,
      },
    },
    {
      venue: 'bybit', accountId: '***2002', accountMode: 'unified',
      balance: { data: { currency: 'USD', equity: '20000', available: '15000', walletBalance: '20100', unrealizedPnl: '-100', initialMargin: '5000', maintMargin: '250', usdt: { equity: '20000', walletBalance: '20100', available: null, unrealizedPnl: '-100' } }, receivedAt: 1000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'BTCUSDT', side: 'short', quantity: '0.6', contracts: '0.6', contractSize: '1', entryPrice: '99000', markPrice: '99500', notional: '59700', unrealizedPnl: '-300', quoteCurrency: 'USDT', marginMode: 'cross' },
        ],
        receivedAt: 1000, failedAt: null, error: null,
      },
    },
    {
      venue: 'okx', accountId: '***3003', accountMode: 'cross',
      balance: { data: { currency: 'USD', equity: '18000', available: null, walletBalance: null, unrealizedPnl: null, initialMargin: '3000', maintMargin: '150', usdt: { equity: '18000', walletBalance: '18050', available: '15000', unrealizedPnl: '-50' } }, receivedAt: 1000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'BTCUSDT', side: 'short', quantity: '0.3', contracts: '30', contractSize: '0.01', entryPrice: '99960', markPrice: '99990', notional: '29997', unrealizedPnl: '-9', quoteCurrency: 'USDT', marginMode: 'isolated' },
        ],
        receivedAt: 1000, failedAt: null, error: null,
      },
    },
    {
      venue: 'variational', accountId: '***aaaa', accountMode: 'one-way',
      balance: { data: { currency: 'USDC', equity: '15000', available: null, walletBalance: null, unrealizedPnl: '120', initialMargin: '500', maintMargin: '100', usdt: null }, receivedAt: 1000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'KAITOUSDT', side: 'long', quantity: '200', contracts: '200', contractSize: '1', entryPrice: '1.95', markPrice: '2.00', notional: '400', unrealizedPnl: '10', quoteCurrency: 'USDC', marginMode: null },
        ],
        receivedAt: 1000, failedAt: null, error: null,
      },
    },
  ];
  const activeRule = { id: 'rule-1', phase: 'holding', ticket: { symbol: 'BTCUSDT', longVenue: 'binance' as const, shortVenue: 'bybit' as const } };
  const view = summarizeNativePortfolio(accounts, [activeRule], ['binance', 'bybit', 'okx', 'variational'], 1000, undefined, 1500);
  assert.equal(view.now, 1500);
  assert.equal(view.summary.complete, true);
  assert.equal(view.summary.balanceComplete, true);
  // 严格分离 USDT / USD / USDC 账户资产与 USDT / USDC 持仓汇总，多配对不重复累计总名义额
  assert.deepEqual(view.summary.byCurrency.map(c => [c.currency, c.equity, c.available]), [
    ['USDT', '25000', '20000'],
    ['USD', '38000', null],
    ['USDC', '15000', null],
  ]);
  assert.deepEqual(view.summary.byPositionCurrency.map(c => [c.currency, c.notional, c.unrealizedPnl, c.legCount]), [
    ['USDT', '195097', '896', 5],
    ['USDC', '400', '10', 1],
  ]);
  assert.equal(view.pairs.length, 3);
  const [rulePair, okxPair, kaitoPair] = view.pairs;
  assert.deepEqual([rulePair!.shortVenue, rulePair!.matchedQuantity, rulePair!.ruleId, rulePair!.canCloseManually, rulePair!.netQuantity], ['bybit', '0.6', 'rule-1', false, '0.1']);
  assert.deepEqual([okxPair!.shortVenue, okxPair!.matchedQuantity, okxPair!.ruleId, okxPair!.canCloseManually, okxPair!.netQuantity], ['okx', '0.3', null, false, '0.1']);
  const split = summarizeNativePortfolio([accounts[0]!, accounts[1]!, { ...accounts[2]!, accountMode: 'isolated' }], [activeRule], ['binance', 'bybit', 'okx'], 1000);
  assert.equal(split.pairs[1]!.matchedQuantity, '0.3');
  assert.equal(split.pairs[1]!.canCloseManually, false, '共享自动规则腿的拆分展示不能带入手动平仓');
  assert.equal(split.unmatched[0]!.ruleId, activeRule.id);
  assert.equal(okxPair!.entrySpreadPercent, spreadPercent('open', [{ bid: '98000', ask: '98000' }, { bid: '99960', ask: '99960' }]));
  assert.equal(okxPair!.markSpreadPercent, spreadPercent('open', [{ bid: '99000', ask: '99000' }, { bid: '99990', ask: '99990' }]));
  // 跨币结算组合（Variational USDC 多 + Binance USDT 空）禁止合并总额，保留分腿匹配口径
  assert.equal(kaitoPair!.symbol, 'KAITOUSDT');
  assert.equal(kaitoPair!.crossSettlement, true);
  assert.equal(kaitoPair!.quoteCurrency, null);
  assert.equal(kaitoPair!.notional, null);
  assert.equal(kaitoPair!.unrealizedPnl, null);
  assert.equal(kaitoPair!.matchedQuantity, '100');
  assert.deepEqual([kaitoPair!.long.quoteCurrency, kaitoPair!.long.matchedNotional, kaitoPair!.long.matchedUnrealizedPnl], ['USDC', '200', '5']);
  assert.deepEqual([kaitoPair!.short.quoteCurrency, kaitoPair!.short.matchedNotional, kaitoPair!.short.matchedUnrealizedPnl], ['USDT', '200', '5']);
  assert.equal(kaitoPair!.canCloseManually, true);
  // 剩余未配平敞口：BTC 多 0.1 + ETH 多 2 + KAITO 多 100
  assert.deepEqual(view.unmatched.map(u => [u.symbol, u.side, u.quantity]), [
    ['BTCUSDT', 'long', '0.1'],
    ['ETHUSDT', 'long', '2'],
    ['KAITOUSDT', 'long', '100'],
  ]);

  // 缺失未实现盈亏时保留 null（不伪造 '0'），并阻断合计虚报；OKX 模式匹配且无规则时允许一键平仓
  const okxEthAccount: NativeAccountPortfolioView = {
    ...accounts[2]!,
    positions: {
      data: [{ symbol: 'ETHUSDT', side: 'short', quantity: '2', contracts: '20', contractSize: '0.1', entryPrice: '3050', markPrice: '3100', notional: '6200', unrealizedPnl: null, quoteCurrency: 'USDT', marginMode: 'isolated' }],
      receivedAt: 1000, failedAt: null, error: null,
    },
  };
  const mismatchView = summarizeNativePortfolio([accounts[0]!, okxEthAccount], [], ['binance', 'okx'], 1000);
  assert.equal(mismatchView.pairs[0]!.canCloseManually, false);
  assert.equal(mismatchView.pairs[0]!.unrealizedPnl, null);
  assert.equal(mismatchView.summary.byPositionCurrency[0]!.unrealizedPnl, null);
  okxEthAccount.positions.data![0]!.marginMode = 'cross';
  const alignedView = summarizeNativePortfolio([accounts[0]!, okxEthAccount], [], ['binance', 'okx'], 1000);
  assert.equal(alignedView.pairs[0]!.canCloseManually, true);

  // 股票/ETF 永续跨所配对（AMDUSDT + AMDSTOCKUSDT、NVDAUSDT + Variational NVDA）、跨资产类别隔离（equity:USDE vs crypto:USDE）及明细透传
  const equityAccounts: NativeAccountPortfolioView[] = [
    {
      venue: 'binance', accountId: '***1001', accountMode: 'portfolio-margin',
      balance: { data: { currency: 'USD', equity: '30000', available: '22000', walletBalance: null, unrealizedPnl: null, initialMargin: '3000', maintMargin: '150', usdt: { equity: '30000', walletBalance: '29900', available: null, unrealizedPnl: '100' } }, receivedAt: 2000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'AMDUSDT', venueSymbol: 'AMDUSDT', canonicalBase: 'AMD', assetClass: 'equity', tradableNative: false, side: 'long', quantity: '10', contracts: '10', contractSize: '1', entryPrice: '150', markPrice: '152', notional: '1520', unrealizedPnl: '20', leverage: '5', liquidationPrice: '110', updatedAt: 1700000001000, quoteCurrency: 'USDT', marginMode: 'cross' },
          { symbol: 'NVDAUSDT', venueSymbol: 'NVDAUSDT', canonicalBase: 'NVDA', assetClass: 'equity', tradableNative: false, side: 'long', quantity: '5', contracts: '5', contractSize: '1', entryPrice: '140', markPrice: '144', notional: '720', unrealizedPnl: '20', leverage: '3', liquidationPrice: '90', updatedAt: 1700000002000, quoteCurrency: 'USDT', marginMode: 'cross' },
          { symbol: 'USDEUSDT', venueSymbol: 'USDEUSDT', canonicalBase: 'USDE', assetClass: 'equity', tradableNative: false, side: 'long', quantity: '3', contracts: '3', contractSize: '1', entryPrice: '10', markPrice: '10', notional: '30', unrealizedPnl: '0', quoteCurrency: 'USDT', marginMode: 'cross' },
        ],
        receivedAt: 2000, failedAt: null, error: null,
      },
    },
    {
      venue: 'bybit', accountId: '***2002', accountMode: 'unified',
      balance: { data: { currency: 'USD', equity: '20000', available: '15000', walletBalance: '20000', unrealizedPnl: '0', initialMargin: '2000', maintMargin: '100', usdt: null }, receivedAt: 2000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'AMDUSDT', venueSymbol: 'AMDSTOCKUSDT', canonicalBase: 'AMD', assetClass: 'equity', tradableNative: false, side: 'short', quantity: '10', contracts: '10', contractSize: '1', entryPrice: '153', markPrice: '152.5', notional: '1525', unrealizedPnl: '5', leverage: '5', liquidationPrice: '190', updatedAt: 1700000003000, quoteCurrency: 'USDT', marginMode: 'cross' },
          { symbol: 'USDEUSDT', venueSymbol: 'USDEUSDT', canonicalBase: 'USDE', assetClass: 'crypto', tradableNative: true, side: 'short', quantity: '3', contracts: '3', contractSize: '1', entryPrice: '1.01', markPrice: '1', notional: '3', unrealizedPnl: '0.03', quoteCurrency: 'USDT', marginMode: 'cross' },
        ],
        receivedAt: 2000, failedAt: null, error: null,
      },
    },
    {
      venue: 'variational', accountId: '***aaaa', accountMode: 'one-way',
      balance: { data: { currency: 'USDC', equity: '10000', available: null, walletBalance: null, unrealizedPnl: '-5', initialMargin: '300', maintMargin: '50', usdt: null }, receivedAt: 2000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'NVDAUSDT', venueSymbol: 'NVDA', canonicalBase: 'NVDA', assetClass: 'equity', tradableNative: false, side: 'short', quantity: '5', contracts: '5', contractSize: '1', entryPrice: '145', markPrice: '145', notional: '725', unrealizedPnl: '0', leverage: null, liquidationPrice: '185', updatedAt: 1700000004000, quoteCurrency: 'USDC', marginMode: null },
        ],
        receivedAt: 2000, failedAt: null, error: null,
      },
    },
  ];
  const equityView = summarizeNativePortfolio(equityAccounts, [], ['binance', 'bybit', 'variational'], 2000);
  assert.equal(equityView.pairs.length, 2);
  const amdPair = equityView.pairs.find(p => p.base === 'AMD')!;
  const nvdaPair = equityView.pairs.find(p => p.base === 'NVDA')!;
  assert.deepEqual([amdPair.assetClass, amdPair.tradableNative, amdPair.canCloseManually, amdPair.short.venueSymbol, amdPair.long.leverage, amdPair.short.liquidationPrice], ['equity', false, false, 'AMDSTOCKUSDT', '5', '190']);
  assert.deepEqual([nvdaPair.assetClass, nvdaPair.crossSettlement, nvdaPair.quoteCurrency, nvdaPair.notional, nvdaPair.canCloseManually, nvdaPair.short.venueSymbol, nvdaPair.short.liquidationPrice, nvdaPair.short.updatedAt], ['equity', true, null, null, false, 'NVDA', '185', 1700000004000]);
  // equity:USDE 与 crypto:USDE 同名跨类别绝不误配，留在未配平单腿敞口
  assert.deepEqual(equityView.unmatched.map(u => [u.assetClass, u.base, u.venue, u.side]), [
    ['crypto', 'USDE', 'bybit', 'short'],
    ['equity', 'USDE', 'binance', 'long'],
  ]);

  // 已核对 1:1 股票/ETF 永续配对（INTCUSDT Variational + Binance）允许手动带入平仓且受同标的规则锁保护
  const tradableEquityAccounts: NativeAccountPortfolioView[] = [
    {
      venue: 'variational', accountId: '***aaaa', accountMode: 'one-way',
      balance: { data: { currency: 'USDC', equity: '10000', available: null, walletBalance: null, unrealizedPnl: '0', initialMargin: '300', maintMargin: '50', usdt: null }, receivedAt: 2000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'INTCUSDT', venueSymbol: 'INTC', canonicalBase: 'INTC', assetClass: 'equity', tradableNative: true, side: 'long', quantity: '20', contracts: '20', contractSize: '1', entryPrice: '59.1', markPrice: '59.2', notional: '1184', unrealizedPnl: '2', leverage: null, liquidationPrice: '45', updatedAt: 1700000005000, quoteCurrency: 'USDC', marginMode: null },
        ],
        receivedAt: 2000, failedAt: null, error: null,
      },
    },
    {
      venue: 'binance', accountId: '***1001', accountMode: 'portfolio-margin',
      balance: { data: { currency: 'USD', equity: '30000', available: '22000', walletBalance: null, unrealizedPnl: null, initialMargin: '3000', maintMargin: '150', usdt: { equity: '30000', walletBalance: '29900', available: null, unrealizedPnl: '100' } }, receivedAt: 2000, failedAt: null, error: null },
      positions: {
        data: [
          { symbol: 'INTCUSDT', venueSymbol: 'INTCUSDT', canonicalBase: 'INTC', assetClass: 'equity', tradableNative: true, side: 'short', quantity: '20', contracts: '20', contractSize: '1', entryPrice: '59.3', markPrice: '59.2', notional: '1184', unrealizedPnl: '2', leverage: '5', liquidationPrice: '75', updatedAt: 1700000005000, quoteCurrency: 'USDT', marginMode: 'cross' },
        ],
        receivedAt: 2000, failedAt: null, error: null,
      },
    },
  ];
  const eqNoRule = summarizeNativePortfolio(tradableEquityAccounts, [], ['variational', 'binance'], 2000);
  assert.equal(eqNoRule.pairs.length, 1);
  assert.deepEqual([eqNoRule.pairs[0]!.assetClass, eqNoRule.pairs[0]!.tradableNative, eqNoRule.pairs[0]!.canCloseManually], ['equity', true, true]);
  const eqWithRule = summarizeNativePortfolio(tradableEquityAccounts, [{ id: 'r-eq', phase: 'holding', ticket: { symbol: 'INTCUSDT', longVenue: 'variational', shortVenue: 'binance' } }], ['variational', 'binance'], 2000);
  assert.deepEqual([eqWithRule.pairs[0]!.ruleId, eqWithRule.pairs[0]!.canCloseManually], ['r-eq', false]);
});

test('原生账户资产与持仓独立容错、身份校验、凭据旋转与下线清槽、节流合流及平仓刷新', () => fixture(async h => {
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.02', '98000');
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, 'BTCUSDT', 'short', '0.02', '99100');

  // 1) Bybit 余额故障不影响自身持仓与其他所数据
  h.bybit.inject({ operation: 'account-balance', mode: 'read-fail' });
  const first = await h.ex.refreshNativePortfolio({ minIntervalMs: NATIVE_MANUAL_REFRESH_MIN_MS });
  assert.equal(first.portfolio.summary.complete, true);
  assert.equal(first.portfolio.summary.balanceComplete, false);
  assert.equal(first.portfolio.pairs.length, 1);
  assert.equal(first.portfolio.accounts[0]!.balance.data?.currency, 'USDT');
  assert.match(first.portfolio.accounts[1]!.balance.error!, /读取失败/);
  assert.equal(first.portfolio.accounts[1]!.balance.data, null);
  assert.equal(first.portfolio.accounts[1]!.positions.data?.length, 1);

  // 2) 恢复余额后注入持仓故障：保留上一版持仓缓存，但 complete 置为 false
  h.bybit.inject({ operation: 'native-positions', mode: 'read-fail' });
  h.advance(3000);
  const partial = await h.ex.refreshNativePortfolio({ minIntervalMs: NATIVE_MANUAL_REFRESH_MIN_MS });
  assert.equal(partial.portfolio.summary.balanceComplete, true);
  assert.equal(partial.portfolio.summary.complete, false);
  assert.match(partial.portfolio.accounts[1]!.positions.error!, /读取失败/);
  assert.equal(partial.portfolio.accounts[1]!.positions.data?.length, 1);

  // 3) 2 秒手动刷新节流、并发合流与新接入账户未读槽位旁路
  const prevCalls = h.binance.calls['account-balance'];
  await h.ex.refreshNativePortfolio({ minIntervalMs: NATIVE_MANUAL_REFRESH_MIN_MS });
  assert.equal(h.binance.calls['account-balance'], prevCalls);
  h.advance(3000);
  await Promise.all([
    h.ex.refreshNativePortfolio({ minIntervalMs: NATIVE_MANUAL_REFRESH_MIN_MS }),
    h.ex.refreshNativePortfolio({ minIntervalMs: NATIVE_MANUAL_REFRESH_MIN_MS }),
  ]);
  assert.equal(h.binance.calls['account-balance'], prevCalls + 1);

  // 4) 账户凭据版本旋转立即清空旧槽位
  h.ex.registerAccount({ venue: 'binance', environment: 'simulated', accountId: SIM_ACCOUNTS.binance, accountMode: 'standard', credentialVersion: 2 });
  const rotated = h.ex.nativeState();
  assert.equal(rotated.portfolio.accounts[0]!.balance.data, null);
  assert.equal(rotated.portfolio.accounts[0]!.positions.data, null);
  assert.equal(rotated.portfolio.summary.complete, false);
  // 新版未读槽位不受 2s 节流拦截，可立即手动刷新补全
  await h.ex.refreshNativePortfolio({ minIntervalMs: NATIVE_MANUAL_REFRESH_MIN_MS });
  assert.equal(h.ex.nativeState().portfolio.summary.complete, true);

  // 5) 身份不匹配拒绝 + inFlight 并发期间新加入未读槽位自动补读 + Variational 不可用/下线立即清槽（L207）
  let varAvailable = true;
  let releasePendingBalance!: () => void;
  let releaseFirstWait!: () => void;
  let blockFirstBalance = true;
  const firstBalanceStarted = new Promise<void>(resolve => { releaseFirstWait = resolve; });
  const firstBalanceGate = new Promise<void>(resolve => { releasePendingBalance = resolve; });
  const customPortfolio = createNativePortfolio({
    connectors: [
      {
        venue: 'binance',
        capabilities: h.binance.capabilities,
        instrument: h.binance.instrument.bind(h.binance),
        quote: h.binance.quote.bind(h.binance),
        account: h.binance.account.bind(h.binance),
        place: h.binance.place.bind(h.binance),
        query: h.binance.query.bind(h.binance),
        cancel: h.binance.cancel.bind(h.binance),
        nativePositions: async () => ({ venue: 'binance', accountId: 'WRONG_UID', positions: [], receivedAt: h.clock.now }),
        accountBalance: async () => {
          if (blockFirstBalance) {
            blockFirstBalance = false;
            releaseFirstWait();
            await firstBalanceGate;
          }
          return { venue: 'binance', accountId: 'WRONG_UID', currency: 'USDT', equity: '1', available: '1', walletBalance: '1', unrealizedPnl: '0', initialMargin: '0', maintMargin: '0', usdt: null, receivedAt: h.clock.now };
        },
      },
      {
        venue: 'variational',
        available: () => varAvailable,
        capabilities: { ...h.bybit.capabilities },
        instrument: h.bybit.instrument.bind(h.bybit),
        quote: h.bybit.quote.bind(h.bybit),
        account: h.bybit.account.bind(h.bybit),
        place: h.bybit.place.bind(h.bybit),
        query: h.bybit.query.bind(h.bybit),
        cancel: h.bybit.cancel.bind(h.bybit),
        nativePositions: async () => ({ venue: 'variational', accountId: '0x111122223333444455556666777788889999aaaa', positions: [{ symbol: 'KAITOUSDT', side: 'long', quantity: '10', contracts: '10', contractSize: '1', entryPrice: '2', markPrice: '2', notional: '20', unrealizedPnl: '0', quoteCurrency: 'USDC', marginMode: null }], receivedAt: h.clock.now }),
        accountBalance: async () => ({ venue: 'variational', accountId: '0x111122223333444455556666777788889999aaaa', currency: 'USDC', equity: '100', available: null, walletBalance: null, unrealizedPnl: '0', initialMargin: null, maintMargin: null, usdt: null, receivedAt: h.clock.now }),
      },
    ],
    accounts: () => [
      { venue: 'binance', environment: 'simulated', accountId: SIM_ACCOUNTS.binance, accountMode: 'standard', credentialVersion: 2 },
      ...(includeVarInFlight && varAvailable ? [{ venue: 'variational' as const, environment: 'simulated' as const, accountId: '0x111122223333444455556666777788889999aaaa', accountMode: 'one-way' as const, credentialVersion: 1 }] : []),
    ],
    now: () => h.clock.now,
  });
  let includeVarInFlight = false;
  const firstRefresh = customPortfolio.refresh();
  await firstBalanceStarted;
  includeVarInFlight = true;
  const throttledWithUnread = customPortfolio.refresh({ minIntervalMs: NATIVE_MANUAL_REFRESH_MIN_MS });
  releasePendingBalance();
  await Promise.all([firstRefresh, throttledWithUnread]);
  const badView = customPortfolio.view([], ['binance', 'variational']);
  assert.equal(badView.now, h.clock.now);
  assert.match(badView.accounts[0]!.balance.error!, /身份与配置不一致/);
  assert.match(badView.accounts[0]!.positions.error!, /身份与配置不一致/);
  assert.equal(badView.accounts[1]!.balance.data?.currency, 'USDC');
  varAvailable = false;
  const revokedView = customPortfolio.view([], ['binance']);
  assert.equal(revokedView.accounts.length, 1);
  assert.deepEqual(revokedView.legs, []);
  customPortfolio.close();

  // 6) nativeLoop 与手动平仓终态触发及时刷新
  let stopped = false;
  const loop = h.ex.nativeLoop({ stopped: () => stopped, pause: async () => { await new Promise(r => setTimeout(r, 15)); } });
  const closePreview = await h.ex.nativePreview({ ...manual, quantity: '0.02', action: 'close' }, SESSION);
  const jobId = h.ex.confirm(confirm(closePreview.id), SESSION).job.id;
  await settle(h, jobId);
  for (let i = 0; i < 40 && h.ex.nativeState().portfolio.pairs.length > 0; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(h.ex.nativeState().portfolio.pairs.length, 0);
  stopped = true;
  await loop;
}));

test('四所实盘适配器原生与股票/ETF 持仓、单合约降级不拖垮整账户、Bybit 缺 symbolType 容错、OKX 与 Variational 资产持仓', async () => {
  const a = new bn.FakeBinance(), b = new by.FakeBybit(), c = new ok.FakeOkx();
  const signal = new AbortController().signal;
  const binance = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: a.fetch, now: () => a.clock });
  const bybit = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: () => b.clock });
  const okx = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock });

  // Binance: 包含 1:1 加密原生、股票/ETF (TRADIFI_PERPETUAL / verified)、市价限价步长不同降级为 other 不拖垮整账户、仍过滤 CLUSDT 与 BTCUSDT_260626，且保留 500 错
  a.info = [
    bn.symbolInfo({ symbol: 'ARBUSDT', baseAsset: 'ARB', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['Layer-2'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'BTCUSDT', baseAsset: 'BTC', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoW'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'CATUSDT', baseAsset: 'CAT', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['Meme'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'TSLAUSDT', baseAsset: 'TSLA', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['Stock'], deliveryDate: 4_133_404_800_000 }),
    {
      ...bn.symbolInfo({ symbol: 'BADSTEPUSDT', baseAsset: 'BADSTEP', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 }),
      filters: [
        { filterType: 'PRICE_FILTER', tickSize: '0.01', minPrice: '0.01', maxPrice: '1000' },
        { filterType: 'LOT_SIZE', stepSize: '0.1', minQty: '0.1', maxQty: '10000' },
        { filterType: 'MARKET_LOT_SIZE', stepSize: '1', minQty: '1', maxQty: '500' },
        { filterType: 'MIN_NOTIONAL', notional: '5' },
      ],
    },
  ];
  a.positions = [
    { symbol: 'BTCUSDT_260626', marginAsset: 'USDC', positionSide: 'BOTH', positionAmt: '1' },
    { symbol: 'CLUSDT', marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '5' },
    { symbol: 'TSLAUSDT', marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '3', entryPrice: '250', markPrice: '255', unRealizedProfit: '15', leverage: '5', liquidationPrice: '180', updateTime: 1_700_000_001_000 },
    { symbol: 'BADSTEPUSDT', marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '2', entryPrice: '10', markPrice: '11', unRealizedProfit: '2', marginType: 'cross' },
    { symbol: 'ARBUSDT', marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '-100', entryPrice: '0.70', markPrice: '0.72', notional: '-72', unRealizedProfit: '-2', marginType: 'crossed' },
    { symbol: 'CATUSDT', marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '1000', entryPrice: '0.01', markPrice: '0.01', unRealizedProfit: '0', marginType: 'cross' },
    { symbol: 'BTCUSDT', marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '0.25', entryPrice: '98000', markPrice: '99000', unRealizedProfit: '250', marginType: 'cross' },
    { symbol: 'ETHUSDT', marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '0', entryPrice: '0', markPrice: '3000', unRealizedProfit: '0' },
  ];
  const bnPos = await binance.nativePositions!(bn.binding(), { signal });
  assert.equal(bnPos.positions.length, 5);
  assert.deepEqual(bnPos.positions.map(p => [p.symbol, p.assetClass, p.tradableNative, p.side, p.quantity, p.notional, p.leverage, p.liquidationPrice, p.updatedAt, p.marginMode]), [
    ['TSLAUSDT', 'equity', true, 'long', '3', '765', '5', '180', 1_700_000_001_000, null],
    ['BADSTEPUSDT', 'other', false, 'long', '2', '22', null, null, null, 'cross'],
    ['ARBUSDT', 'crypto', true, 'short', '100', '72', null, null, null, 'cross'],
    ['CATUSDT', 'crypto', true, 'long', '1000', '10', null, null, null, 'cross'],
    ['BTCUSDT', 'crypto', true, 'long', '0.25', '24750', null, null, null, 'cross'],
  ]);
  a.positions.push({ symbol: 'SOLUSDT', marginAsset: 'USDT', positionSide: 'BOTH', positionAmt: '1', entryPrice: '200', markPrice: '200', unRealizedProfit: '0' });
  a.script('GET /fapi/v1/exchangeInfo', () => bn.json({ code: -1000, msg: 'exchangeInfo down' }, 500));
  await assert.rejects(binance.nativePositions!(bn.binding(), { signal, symbols: ['SOLUSDT'] }), /500|exchangeInfo down/);

  const bnStd = await binance.accountBalance!(bn.binding(), { signal });
  assert.deepEqual([bnStd.currency, bnStd.equity, bnStd.usdt], ['USDT', '10000', null]);

  a.accountInfo = {
    totalMarginBalance: '25123.12345678901234567899', totalWalletBalance: '24873.12', totalUnrealizedProfit: '250.0034',
    availableBalance: '19000', totalInitialMargin: '2500', totalMaintMargin: '125', multiAssetsMargin: true,
    assets: [{ asset: 'USDT', marginBalance: '25123.12', walletBalance: '24873.12', availableBalance: '19000', unrealizedProfit: '250' }],
  };
  const bnMulti = await binance.accountBalance!(bn.binding(), { signal });
  assert.equal(bnMulti.currency, 'USD');
  assert.equal(bnMulti.equity, '25123.123456789012345678');
  assert.equal(bnMulti.usdt?.equity, '25123.12');

  a.restrictions.enableFutures = false; a.restrictions.enablePortfolioMarginTrading = true;
  a.pmAccount = { accountEquity: '30000', actualEquity: '29900.12345678901234567891', totalAvailableBalance: '22000', accountInitialMargin: '3000', accountMaintMargin: '150' };
  a.pmBalance = [{ asset: 'USDT', totalWalletBalance: '29500', umUnrealizedPNL: '400.12' }];
  const bnPm = await binance.accountBalance!(bn.binding({ accountMode: 'portfolio-margin' }), { signal });
  assert.deepEqual([bnPm.currency, bnPm.equity, bnPm.available, bnPm.usdt?.equity], ['USD', '29900.123456789012345678', '22000', '29900.12']);

  // Bybit: limit=50 多页翻页 + 保留股票 (AMDSTOCKUSDT -> AMD, BRKBUSDT -> BRK.B, 港股 XIAOMIUSDT/01810 -> XIAOMI) + 省略 symbolType 降级为 other 不丢弃且与 instrument() 一致 + 排除 CLUSDT 且不吞 500 错
  b.instruments = [
    by.instrumentRow({ symbol: 'BTCUSDT', baseCoin: 'BTC', symbolType: '', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'COINUSDT', baseCoin: 'COIN', symbolType: 'crypto', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'OMITTEDUSDT', baseCoin: 'OMITTED', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'AMDSTOCKUSDT', baseCoin: 'AMD', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'AMD', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'BRKBUSDT', baseCoin: 'BRKB', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'BRK.B', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'XIAOMIUSDT', baseCoin: 'XIAOMI', symbolType: 'stock', marketRegion: 'HK', underlyingTicker: '01810', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: 'stock', marketRegion: 'US', underlyingTicker: 'NVDA', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: '1000PEPEUSDT', baseCoin: '1000PEPE', symbolType: 'crypto', isPreListing: false, deliveryTime: '0' }),
  ];
  b.script('GET /v5/position/list',
    () => by.ok({ category: 'linear', list: [
      { symbol: 'CLUSDT', positionIdx: 0, side: 'Buy', size: '5' },
      { symbol: '1000PEPEUSDT', positionIdx: 0, side: 'Buy', size: '1000', avgPrice: '0.01', markPrice: '0.01' },
      { symbol: 'COINUSDT', positionIdx: 0, side: 'Buy', size: '1', avgPrice: '200', markPrice: '205' },
      { symbol: 'AMDSTOCKUSDT', positionIdx: 0, side: 'Sell', size: '10', avgPrice: '153', markPrice: '152.5', leverage: '5', liqPrice: '190', updatedTime: '1700000002000' },
      { symbol: 'BRKBUSDT', positionIdx: 0, side: 'Buy', size: '2', avgPrice: '450', markPrice: '455' },
      { symbol: 'XIAOMIUSDT', positionIdx: 0, side: 'Buy', size: '100', avgPrice: '28', markPrice: '29' },
      { symbol: 'NVDAUSDT', positionIdx: 0, side: 'Buy', size: '5', avgPrice: '120', markPrice: '121' },
      { symbol: 'OMITTEDUSDT', positionIdx: 0, side: 'Buy', size: '3', avgPrice: '1', markPrice: '1.1' },
    ], nextPageCursor: 'page-2' }),
    () => by.ok({ category: 'linear', list: [{ symbol: 'BTCUSDT', positionIdx: 0, side: 'Sell', size: '0.5', avgPrice: '99500', markPrice: '99000', unrealisedPnl: '250', isIsolated: false }], nextPageCursor: '' }),
  );
  const byPos = await bybit.nativePositions!(by.binding(), { signal });
  const byListCall = b.calls.filter(call => call.path === '/v5/position/list' && !call.params.has('symbol')).at(-1)!;
  assert.deepEqual([byListCall.params.get('limit'), byListCall.params.get('settleCoin')], ['50', 'USDT']);
  assert.equal(byPos.positions.length, 8);
  assert.deepEqual(byPos.positions.map(p => [p.symbol, p.venueSymbol, p.canonicalBase, p.assetClass, p.tradableNative, p.side, p.quantity, p.leverage, p.liquidationPrice, p.updatedAt]), [
    ['1000PEPEUSDT', '1000PEPEUSDT', '1000PEPE', 'other', false, 'long', '1000', null, null, null],
    ['COINUSDT', 'COINUSDT', 'COIN', 'crypto', true, 'long', '1', null, null, null],
    ['AMDUSDT', 'AMDSTOCKUSDT', 'AMD', 'equity', false, 'short', '10', '5', '190', 1_700_000_002_000],
    ['BRK.BUSDT', 'BRKBUSDT', 'BRK.B', 'equity', false, 'long', '2', null, null, null],
    ['XIAOMIUSDT', 'XIAOMIUSDT', 'XIAOMI', 'equity', true, 'long', '100', null, null, null],
    ['NVDAUSDT', 'NVDAUSDT', 'NVDA', 'equity', true, 'long', '5', null, null, null],
    ['OMITTEDUSDT', 'OMITTEDUSDT', 'OMITTED', 'other', false, 'long', '3', null, null, null],
    ['BTCUSDT', 'BTCUSDT', 'BTC', 'crypto', true, 'short', '0.5', null, null, null],
  ]);
  b.script('GET /v5/position/list', () => by.ok({ category: 'linear', list: [{ symbol: 'ETHUSDT', positionIdx: 0, side: 'Buy', size: '1', markPrice: '3000' }], nextPageCursor: '' }));
  b.script('GET /v5/market/instruments-info', () => by.json({ retCode: 10001, retMsg: 'instruments error', result: {} }, 500));
  await assert.rejects(bybit.nativePositions!(by.binding(), { signal, symbols: ['ETHUSDT'] }), /500|instruments error/);
  b.wallet = { accountType: 'UNIFIED', totalEquity: '20500.99', totalAvailableBalance: '15000', totalWalletBalance: '20250.99', totalPerpUPL: '250', totalInitialMargin: '4950', totalMaintenanceMargin: '247.5', coin: [] };
  const byBal = await bybit.accountBalance!(by.binding(), { signal });
  assert.deepEqual([byBal.currency, byBal.equity, byBal.available, byBal.usdt], ['USD', '20500.99', '15000', null]);
  b.script('GET /v5/account/wallet-balance', () => by.fail(10005, 'Permission denied'));
  await assert.rejects(bybit.accountBalance!(by.binding(), { signal }), /10005/);

  // OKX: 跳过保留 CL 但保留 TradFi 股票 (instCategory: '3') 并避免 BB instCategory='1' 被股票表误覆盖，按 ctVal 换算与附带杠杆/强平/更新时间，且不吞 500 错
  c.instruments.push(
    ok.instrumentRow('BTC-USDT-SWAP', { ctVal: '0.01', ctMult: '1', instCategory: '1', ruleType: 'normal' }),
    ok.instrumentRow('BB-USDT-SWAP', { ctVal: '1', ctMult: '1', instCategory: '1', ruleType: 'normal' }),
    ok.instrumentRow('NVDA-USDT-SWAP', { ctVal: '0.1', ctMult: '1', instCategory: '3', ruleType: 'normal' }),
  );
  c.positions = [
    { instType: 'SWAP', instId: 'CL-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '99', avgPx: '70', markPx: '71', upl: '99', ccy: 'USDT' },
    { instType: 'SWAP', instId: 'NVDA-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '10', avgPx: '120', markPx: '121', upl: '10', lever: '3', liqPx: '95', uTime: '1700000003000', ccy: 'USDT' },
    { instType: 'SWAP', instId: 'BB-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '50', avgPx: '0.4', markPx: '0.41', upl: '0.5', ccy: 'USDT' },
    { instType: 'SWAP', instId: 'BTC-USDT-SWAP', mgnMode: 'isolated', posSide: 'net', pos: '-50', avgPx: '99800', markPx: '99000', notionalUsd: '999999', upl: '400', ccy: 'USDT' },
  ];
  const okPos = await okx.nativePositions!(ok.binding({ accountMode: 'cross' }), { signal });
  assert.equal(okPos.positions.length, 3);
  assert.deepEqual(okPos.positions.map(p => [p.symbol, p.venueSymbol, p.assetClass, p.tradableNative, p.side, p.contracts, p.contractSize, p.quantity, p.notional, p.leverage, p.liquidationPrice, p.updatedAt, p.marginMode]), [
    ['NVDAUSDT', 'NVDA-USDT-SWAP', 'equity', true, 'long', '10', '0.1', '1', '121', '3', '95', 1_700_000_003_000, 'cross'],
    ['BBUSDT', 'BB-USDT-SWAP', 'crypto', true, 'long', '50', '1', '50', '20.5', null, null, null, 'cross'],
    ['BTCUSDT', 'BTC-USDT-SWAP', 'crypto', true, 'short', '50', '0.01', '0.5', '49500', null, null, null, 'isolated'],
  ]);

  c.positions.push({ instType: 'SWAP', instId: 'SOL-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '1', avgPx: '200', markPx: '200', upl: '0', ccy: 'USDT' });
  c.script('GET /api/v5/public/instruments', () => ok.json({ code: '50000', msg: 'internal error', data: [] }, 500));
  await assert.rejects(okx.nativePositions!(ok.binding(), { signal, symbols: ['SOLUSDT'] }), /500|internal error/);

  c.balance = {
    totalEq: '18888.12345678901234567899', imr: '3000', mmr: '150',
    details: [{ ccy: 'USDT', eq: '18888.12', cashBal: '18488.12', availEq: '', availBal: '15488.12', upl: '400' }],
  };
  const okBal = await okx.accountBalance!(ok.binding(), { signal });
  assert.deepEqual([okBal.currency, okBal.equity, okBal.available, okBal.usdt], [
    'USD', '18888.123456789012345678', null,
    { equity: '18888.12', walletBalance: '18488.12', available: '15488.12', unrealizedPnl: '400' },
  ]);

  // Variational: 冷启动单飞预热 stats、同名加密永续 (STX/USDE/CAT) 不被误判为股票、perpetual_future 无 kind 走 stats 识别为 equity (MCD)、RWA BRKB->BRK.B、同标的不同 instType 区分 venueSymbol，且 stats 异常降级 tradableNative 不丢仓
  const varDir = mkdtempSync(join(tmpdir(), 'tp-var-port-'));
  const varNow = Date.UTC(2026, 11, 2, 10, 0, 0);
  const varAddr = '0x111122223333444455556666777788889999aaaa';
  const varTok = fakeVariationalToken(varNow + 3_600_000, 'portfolio', varAddr);
  let portfolio401 = false;
  let stats500 = false;
  let statsCalls = 0;
  let varPositionsPayload = [
    { position_info: { instrument: { underlying: 'CL', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC' }, qty: '5', avg_entry_price: '70' }, price_info: { price: '71' }, value: '355', upnl: '5' },
    { position_info: { instrument: { underlying: 'NVDA', instrument_type: 'perpetual_rwa_future', kind: 'equity', settlement_asset: 'USDC' }, qty: '-5', avg_entry_price: '145', updated_at: '2026-12-02T10:00:00Z' }, price_info: { price: '144' }, value: '-720', upnl: '5', estimated_liquidation_price: '185' },
    { position_info: { instrument: { underlying: 'NVDA', instrument_type: 'swap', settlement_asset: 'USDC' }, qty: '3', avg_entry_price: '144' }, price_info: { price: '144' }, value: '432', upnl: '0' },
    { position_info: { instrument: { underlying: 'BRKB', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC' }, qty: '1', avg_entry_price: '450' }, price_info: { price: '455' }, value: '455', upnl: '5' },
    { position_info: { instrument: { underlying: 'SPY', instrument_type: 'perpetual_rwa_future', settlement_asset: 'USDC' }, qty: '2', avg_entry_price: '600' }, price_info: { price: '602' }, value: '1204', upnl: '4' },
    { position_info: { instrument: { underlying: 'MCD', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '4', avg_entry_price: '290' }, price_info: { price: '292' }, value: '1168', upnl: '8' },
    { position_info: { instrument: { underlying: 'STX', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '100', avg_entry_price: '1.5' }, price_info: { price: '1.55' }, value: '155', upnl: '5' },
    { position_info: { instrument: { underlying: 'USDE', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '200', avg_entry_price: '1' }, price_info: { price: '1' }, value: '200', upnl: '0' },
    { position_info: { instrument: { underlying: '1000PEPE', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '100', avg_entry_price: '0.01' }, price_info: { price: '0.01' }, value: '1', upnl: '0' },
    { position_info: { instrument: { underlying: 'UNLISTED', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '5', avg_entry_price: '2' }, price_info: { price: '2' }, value: '10', upnl: '0' },
    { position_info: { instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '-200', avg_entry_price: '2.05' }, price_info: { price: '2.00' }, value: '-400', upnl: '10' },
  ];
  const varFetch = async (url: string) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/me') {
      return new Response(JSON.stringify({ token: varTok, address: varAddr }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (`${parsed.pathname}${parsed.search}` === '/api/portfolio?compute_margin=true') {
      if (portfolio401) return new Response('{}', { status: 401, headers: { 'x-omni-auth': 'r', 'content-type': 'application/json' } });
      return new Response(JSON.stringify({
        balance: '15250.5',
        upnl: '250.5',
        margin_usage: { initial_margin: '420.25', maintenance_margin: '210.1' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/positions') {
      return new Response(JSON.stringify(varPositionsPayload), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };
  const varStatsFetch = async () => {
    statsCalls += 1;
    if (stats500) return new Response('{}', { status: 500 });
    return new Response(JSON.stringify({
      listings: [
        { ticker: 'KAITO-PERP', name: 'Kaito', contract_type: 'perpetual', mark_price: 2.0 },
        { ticker: 'STX-PERP', name: 'Stacks', contract_type: 'perpetual', mark_price: 1.55 },
        { ticker: 'USDE-PERP', name: 'Ethena USDe', contract_type: 'perpetual', mark_price: 1.0 },
        { ticker: '1000PEPE-PERP', name: '1000PEPE', contract_type: 'perpetual', mark_price: 0.01 },
        { ticker: 'NVDA-PERP', name: 'NVIDIA Corporation', contract_type: 'perpetual', mark_price: 144 },
        { ticker: 'MCD-PERP', name: "McDonald's Corporation", contract_type: 'perpetual', mark_price: 292 },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let varTime = varNow;
  const varSession = createVariationalSession({ dir: varDir, fetcher: varFetch as never, now: () => varTime, log: () => {} });
  const varConn = createVariationalConnector({ session: varSession, fetcher: varFetch as never, statsFetch: varStatsFetch as never, now: () => varTime });
  try {
    await varSession.update({ token: varTok, revision: 0 });
    const varBinding = { venue: 'variational' as const, environment: 'mainnet' as const, accountId: varAddr, accountMode: 'one-way' as const, credentialVersion: 1 };
    const varPos = await varConn.nativePositions!(varBinding, { signal });
    assert.equal(statsCalls, 1);
    assert.equal(varPos.positions.length, 10);
    assert.deepEqual(varPos.positions.map(p => [p.symbol, p.venueSymbol, p.canonicalBase, p.assetClass, p.tradableNative, p.side, p.quantity, p.liquidationPrice, p.updatedAt]), [
      ['NVDAUSDT', 'NVDA', 'NVDA', 'equity', true, 'short', '5', '185', Date.parse('2026-12-02T10:00:00Z')],
      ['NVDAUSDT', 'NVDA-SWAP', 'NVDA', 'equity', false, 'long', '3', null, null],
      ['BRK.BUSDT', 'BRKB', 'BRK.B', 'equity', false, 'long', '1', null, null],
      ['SPYUSDT', 'SPY', 'SPY', 'equity', false, 'long', '2', null, null],
      ['MCDUSDT', 'MCD', 'MCD', 'equity', false, 'long', '4', null, null],
      ['STXUSDT', 'STX', 'STX', 'crypto', true, 'long', '100', null, null],
      ['USDEUSDT', 'USDE', 'USDE', 'crypto', true, 'long', '200', null, null],
      ['1000PEPEUSDT', '1000PEPE', '1000PEPE', 'other', false, 'long', '100', null, null],
      ['UNLISTEDUSDT', 'UNLISTED', 'UNLISTED', 'crypto', false, 'long', '5', null, null],
      ['KAITOUSDT', 'KAITO', 'KAITO', 'crypto', true, 'short', '200', null, null],
    ]);
    // 同账户并存 NVDA (perpetual_rwa_future) 与 NVDA-SWAP (swap) 时，summarizeNativePortfolio 保留两条腿不互相覆盖
    const varDualSummary = summarizeNativePortfolio([{
      venue: 'variational', accountId: varAddr, accountMode: 'one-way',
      balance: { data: null, receivedAt: varNow, failedAt: null, error: null },
      positions: { data: varPos.positions, receivedAt: varNow, failedAt: null, error: null },
    }], [], ['variational'], varNow);
    assert.equal(varDualSummary.legs.filter(l => l.base === 'NVDA').length, 2);
    assert.equal(varDualSummary.unmatched.filter(u => u.base === 'NVDA').length, 2);

    // 指定 symbols 读取时放行 1:1 加密与已核对 1:1 RWA 股票永续，仍过滤 perpetual_future 股票 MCD 与未上架 UNLISTED
    const kaitoNvdaStx = await varConn.nativePositions!(varBinding, { signal, symbols: ['KAITOUSDT', 'NVDAUSDT', 'MCDUSDT', 'STXUSDT', 'UNLISTEDUSDT'] });
    assert.deepEqual(kaitoNvdaStx.positions.map(p => [p.symbol, p.assetClass, p.tradableNative]), [
      ['NVDAUSDT', 'equity', true],
      ['STXUSDT', 'crypto', true],
      ['KAITOUSDT', 'crypto', true],
    ]);

    // stats 缓存过期后若目录接口 500：无过滤读仓降级 perpetual_future.tradableNative=false 但保留持仓且 STX/CAT 不误归类为股票
    varTime += 120_000;
    stats500 = true;
    varPositionsPayload = [
      { position_info: { instrument: { underlying: 'CAT', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '10', avg_entry_price: '0.5' }, price_info: { price: '0.5' }, value: '5', upnl: '0' },
      { position_info: { instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '-20', avg_entry_price: '2' }, price_info: { price: '2' }, value: '-40', upnl: '0' },
    ];
    const degradedVar = await varConn.nativePositions!(varBinding, { signal });
    assert.deepEqual(degradedVar.positions.map(p => [p.symbol, p.assetClass, p.tradableNative]), [
      ['CATUSDT', 'crypto', false],
      ['KAITOUSDT', 'crypto', false],
    ]);
    // 指定 symbols (strict=true) 在 stats 目录 500 时严格拒绝
    await assert.rejects(varConn.nativePositions!(varBinding, { signal, symbols: ['KAITOUSDT'] }), /HTTP 500|目录读取失败/);

    // 并发 statsFlight 隔离首个调用方中止：Caller A 中止不影响未中止的 Caller B 正常拿到加密类别；Follower 自身中止不被静默吞掉
    varTime += 120_000;
    let firstStatsStarted!: () => void;
    const firstStatsReady = new Promise<void>(resolve => { firstStatsStarted = resolve; });
    let statsAttempt = 0;
    const raceConn = createVariationalConnector({
      session: varSession,
      fetcher: varFetch as never,
      statsFetch: async (_url, init) => {
        statsAttempt += 1;
        if (statsAttempt === 1) {
          firstStatsStarted();
          await new Promise<void>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
          });
        }
        return new Response(JSON.stringify({
          listings: [{ ticker: 'KAITO-PERP', name: 'Kaito', contract_type: 'perpetual', mark_price: 2.0 }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      now: () => varTime,
    });
    const acLead = new AbortController();
    const acFollow = new AbortController();
    const acCanceled = new AbortController();
    const leadRead = raceConn.nativePositions!(varBinding, { signal: acLead.signal, symbols: ['KAITOUSDT'] });
    await firstStatsReady;
    const followRead = raceConn.nativePositions!(varBinding, { signal: acFollow.signal });
    const acCanceledRead = raceConn.instrument('KAITOUSDT', { signal: acCanceled.signal });
    await new Promise(resolve => setTimeout(resolve, 0));
    acCanceled.abort();
    await assert.rejects(acCanceledRead, /已取消/);
    acLead.abort();
    await assert.rejects(leadRead, /取消|AbortError|read-failed/);
    const followPos = await followRead;
    assert.deepEqual(followPos.positions.map(p => [p.symbol, p.assetClass, p.tradableNative]), [
      ['CATUSDT', 'crypto', false],
      ['KAITOUSDT', 'crypto', true],
    ]);

    const varBal = await varConn.accountBalance!(varBinding, { signal });
    assert.deepEqual([varBal.currency, varBal.equity, varBal.available, varBal.unrealizedPnl, varBal.initialMargin, varBal.maintMargin, varBal.usdt, varBal.receivedAt], [
      'USDC', '15250.5', null, '250.5', '420.25', '210.1', null, varTime,
    ]);
    await assert.rejects(varConn.nativePositions!(varBinding, { signal, symbols: ['ABCDEFGHIJKLMNOPQUSDT'] }), /合约无效/);
    portfolio401 = true;
    await assert.rejects(varConn.accountBalance!(varBinding, { signal }), /未通过会话认证|认证/);
    assert.equal(varSession.tradingCredentials(), null);
  } finally {
    varSession.stop();
    rmSync(varDir, { recursive: true, force: true });
  }
});

test('股票/ETF 符号识别、专用大宗排除与 optionalMillis 解析边界', () => {
  assert.equal(isDedicatedCommodityBase('cl'), true);
  assert.equal(isDedicatedCommodityBase('BZ'), true);
  assert.equal(isDedicatedCommodityBase('XAU'), true);
  assert.equal(isDedicatedCommodityBase('NVDA'), false);
  assert.equal(verifiedEquityBase('bybit', 'AMDSTOCKUSDT'), 'AMD');
  assert.equal(verifiedEquityBase('binance', 'BRKBUSDT'), 'BRK.B');
  assert.equal(knownEquityTickerOf('BRKB'), 'BRK.B');
  assert.equal(isKnownEquityTicker('NVDA'), true);
  assert.equal(isKnownEquityTicker('BTC'), false);
  assert.equal(optionalMillis(undefined, 't'), null);
  assert.equal(optionalMillis('0', 't'), null);
  assert.equal(optionalMillis(1_700_000_000_000, 't'), 1_700_000_000_000);
  assert.equal(optionalMillis('1700000000000', 't'), 1_700_000_000_000);
  assert.equal(optionalMillis('2026-12-02T10:00:00Z', 't'), Date.parse('2026-12-02T10:00:00Z'));
  assert.throws(() => optionalMillis('not-a-date', 't'), ShapeError);
});

test('optionalCash 与 optionalPositiveCash 科学计数法、60位整型、18位截断与边界校验', () => {
  assert.equal(optionalCash(undefined, 'c'), null);
  assert.equal(optionalCash(null, 'c'), null);
  assert.equal(optionalCash('', 'c'), null);
  assert.equal(optionalCash('   ', 'c'), null);
  assert.equal(optionalCash(-0, 'c'), '0');
  assert.equal(optionalCash('-0', 'c'), '0');
  assert.equal(optionalCash('-0.0000000000000000009', 'c'), '0');
  assert.equal(optionalCash('1e59', 'c'), `1${'0'.repeat(59)}`);
  assert.equal(optionalCash('1e-18', 'c'), '0.000000000000000001');
  assert.equal(optionalCash('1.9e-18', 'c'), '0.000000000000000001');
  assert.equal(optionalCash('1e-19', 'c'), '0');
  assert.equal(optionalCash('-1.2345678901234567899', 'c'), '-1.234567890123456789');

  for (const bad of ['1e60', 1e60, 'abc', '1e', '1.2.3', '+Infinity', Number.NaN, Number.POSITIVE_INFINITY, {}]) {
    assert.throws(() => optionalCash(bad, 'c'), ShapeError, String(bad));
  }

  assert.equal(optionalPositiveCash('0', 'p'), null);
  assert.equal(optionalPositiveCash('-1', 'p'), null);
  assert.equal(optionalPositiveCash('0.0000000000000000001', 'p'), null);
  assert.equal(optionalPositiveCash('1.2500', 'p'), '1.25');
  assert.throws(() => optionalPositiveCash('1e60', 'p'), ShapeError);
  assert.throws(() => optionalPositiveCash('bad', 'p'), ShapeError);
});

test('OKX 股票永续 (ctVal=0.1) 与 Binance 跨所执行器手动开平及自动规则全流程', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-okx-eq-exec-'));
  let now = Date.UTC(2026, 11, 2, 12, 0, 0);
  const store = openStore(join(dir, 'executor.sqlite'));
  const a = new bn.FakeBinance();
  const c = new ok.FakeOkx();
  a.clock = c.clock = now;
  a.fillAll = true;
  a.info = [
    bn.symbolInfo({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
  ];
  c.instruments = [
    ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', ctVal: '0.1', ctMult: '1', instCategory: '3', ruleType: 'normal', expTime: '', lotSz: '1', minSz: '1' }),
  ];
  let bnBid = '142.00', bnAsk = '142.10';
  c.book = { bid: '140.00', ask: '140.10' };
  const bnFetch: typeof fetch = async (url, init) => new URL(String(url)).pathname === '/fapi/v1/depth'
    ? bn.json({ lastUpdateId: 1027024, E: now - 200, T: now - 200, bids: [[bnBid, '100']], asks: [[bnAsk, '100']] })
    : a.fetch(String(url), init ?? {});
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: bnFetch as never, now: () => now });
  const okxConn = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => now, billSpacingMs: 0 });
  const ex = createExecutor({ store, environment: 'mainnet', nativeRules: createNativeRules, connectors: [bnConn, okxConn], now: () => now });
  const advance = (ms: number) => { now += ms; a.clock = c.clock = now; ex.acquire(); };
  try {
    ex.acquire();
    ex.registerAccount(bn.binding());
    ex.registerAccount(ok.binding({ accountMode: 'cross' }));

    // 1. Manual open + close: 5 shares NVDA => 50 contracts on OKX (ctVal=0.1), 5 on Binance
    const openPlan = await ex.nativePreview({ symbol: 'NVDAUSDT', longVenue: 'okx', shortVenue: 'binance', action: 'open', quantity: '5', slippageBps: 20 }, SESSION);
    assert.equal(openPlan.legs[0]!.instrument.assetClass, 'equity');
    const openJob = await settle({ ex, advance } as Harness, ex.confirm(confirm(openPlan.id), SESSION).job.id);
    assert.equal(openJob.status, 'completed');
    assert.equal(c.net.get('NVDA-USDT-SWAP'), 50);

    const closePlan = await ex.nativePreview({ symbol: 'NVDAUSDT', longVenue: 'okx', shortVenue: 'binance', action: 'close', quantity: '5', slippageBps: 20 }, SESSION);
    assert.equal(closePlan.legs[0]!.reduceOnly, true);
    const closeJob = await settle({ ex, advance } as Harness, ex.confirm(confirm(closePlan.id), SESSION).job.id);
    assert.equal(closeJob.status, 'completed');
    assert.equal(c.net.get('NVDA-USDT-SWAP'), 0);

    // 2. Auto rule (1 round): opens at spread > 1%, closes when spread turns negative <= 0.2%
    const rulePlan = await ex.nativePreview({
      symbol: 'NVDAUSDT', longVenue: 'okx', shortVenue: 'binance', action: 'open', quantity: '2', slippageBps: 20,
      automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '1000', rounds: 1 },
    }, SESSION);
    ex.startNative(confirm(rulePlan.id), SESSION);
    await ex.tickNative();
    const ruleOpenJob = ex.nativeState().jobs.find(item => item.action === 'open' && item.id !== openJob.id)!;
    assert.ok(ruleOpenJob);
    assert.equal((await settle({ ex, advance } as Harness, ruleOpenJob.id)).status, 'completed');
    assert.equal(c.net.get('NVDA-USDT-SWAP'), 20);
    await ex.tickNative();

    bnBid = '139.00'; bnAsk = '139.10';
    await ex.tickNative();
    const ruleCloseJob = ex.nativeState().jobs.find(item => item.action === 'close' && item.id !== closeJob.id)!;
    assert.ok(ruleCloseJob);
    assert.equal((await settle({ ex, advance } as Harness, ruleCloseJob.id)).status, 'completed');
    assert.equal(c.net.get('NVDA-USDT-SWAP'), 0);
    await ex.tickNative();
    assert.equal(ex.nativeState().rules[0]?.phase, 'ended');
  } finally {
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('原生规则按原会话查询启停回执，接管后不重新启停', () => fixture(async h => {
  const { id } = await h.ex.nativePreview(auto, SESSION);
  const start = confirm(id), stopId = randomUUID();
  h.ex.startNative(start, SESSION);
  const get = (operation: string, requestId: string, subject = SESSION) =>
    h.ex.tradeRequestReaders.execution.read({ domain: 'execution', operation, requestId }, { subject, signal: new AbortController().signal });
  assert.equal((await get('native-start', start.requestId)).state, 'accepted');
  assert.equal(h.ex.stopNative(id, { requestId: stopId, session: SESSION }).phase, 'ended');

  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  const status = await get('native-stop', stopId);
  assert.equal(status.state, 'accepted');
  if (status.state === 'accepted') assert.deepEqual(status.receipt.reference, { kind: 'native-rule', id });
  assert.equal(h.ex.stopNative(id, { requestId: stopId, session: SESSION }).phase, 'ended');
  assert.throws(() => h.ex.stopNative(id, { requestId: start.requestId, session: SESSION }), { code: 'request_reused' });
  assert.deepEqual(await get('native-stop', start.requestId), { state: 'unknown' });
  assert.deepEqual(await get('native-stop', stopId, 'other-session'), { state: 'unknown' });
}));

test('原生规则的可选回执投影会回滚时，已获准的规则依然停止', () => fixture(async h => {
  const { id } = await h.ex.nativePreview(auto, SESSION), stopId = randomUUID();
  h.ex.startNative(confirm(id), SESSION);
  h.store.db.exec("CREATE TRIGGER test_native_stop_receipt_error BEFORE INSERT ON trade_request_receipts BEGIN SELECT RAISE(ROLLBACK,'receipt error'); END");
  assert.equal(h.ex.stopNative(id, { requestId: stopId, session: SESSION }).phase, 'ended');
  assert.equal(h.ex.nativeState().rules.find(rule => rule.id === id)?.phase, 'ended');
  const status = await h.ex.tradeRequestReaders.execution.read({ domain: 'execution', operation: 'native-stop', requestId: stopId },
    { subject: SESSION, signal: new AbortController().signal });
  assert.equal(status.state, 'accepted');
}));

test('原生规则的回执投影列不可读时仍停止原规则并拒绝已知冲突', () => fixture(async h => {
  const { id } = await h.ex.nativePreview(auto, SESSION), start = confirm(id);
  h.ex.startNative(start, SESSION);
  h.store.db.exec('ALTER TABLE trade_request_receipts RENAME COLUMN pair_identity TO missing_projection');
  assert.throws(() => h.ex.stopNative(id, { requestId: start.requestId, session: SESSION }), { code: 'request_reused' });
  assert.equal(h.ex.nativeState().rules.find(rule => rule.id === id)?.phase, 'waiting');
  const stop = { requestId: randomUUID(), session: SESSION };
  assert.equal(h.ex.stopNative(id, stop).phase, 'ended');
  assert.equal(h.ex.nativeState().rules.find(rule => rule.id === id)?.phase, 'ended');
}));

test('原生首腿与对冲腿无害目录刷新按实际数量放行，开仓最小额与价格步长归类为可恢复，结构变化仍拦停', () => fixture(async h => {
  // 1. 无害 catalogVersion + 动态限额刷新：开仓和平仓（含平仓提高 minNotional）均放行
  const openPlan = await h.ex.nativePreview(manual, SESSION);
  const openConfirm = h.ex.confirm(confirm(openPlan.id), SESSION);
  for (const venue of [h.binance, h.bybit]) {
    const inst = venue.instruments.get(manual.symbol)!;
    inst.catalogVersion = 'v-harmless-open';
    inst.maxQuantity = '50';
    // Raising the hedge minimum past one lead step now needs FOK, covered separately.
    if (venue === h.binance) inst.minQuantity = '0.002';
  }
  const openJob = await settle(h, openConfirm.job.id);
  assert.equal(openJob.status, 'completed', JSON.stringify(openJob.reason));

  const closePlan = await h.ex.nativePreview({ ...manual, action: 'close' }, SESSION);
  const closeConfirm = h.ex.confirm(confirm(closePlan.id), SESSION);
  for (const venue of [h.binance, h.bybit]) {
    const inst = venue.instruments.get(manual.symbol)!;
    inst.catalogVersion = 'v-harmless-close';
    inst.minNotional = '999999';
  }
  const closeJob = await settle(h, closeConfirm.job.id);
  assert.equal(closeJob.status, 'completed', JSON.stringify(closeJob.reason));

  // 2. 开仓遇到 minNotional 提高超额 -> native_pre_send，未发单
  for (const venue of [h.binance, h.bybit]) venue.instruments.get(manual.symbol)!.minNotional = '5';
  const openMinPlan = await h.ex.nativePreview(manual, SESSION);
  const openMinConfirm = h.ex.confirm(confirm(openMinPlan.id), SESSION);
  const bnInst = h.binance.instruments.get(manual.symbol)!;
  bnInst.catalogVersion = 'v-open-min-notional';
  bnInst.minNotional = '999999';
  const openMinJob = await settle(h, openMinConfirm.job.id);
  assert.deepEqual([openMinJob.status, openMinJob.endCode], ['failed', 'native_pre_send']);

  // 3. 首腿 tickSize 变粗导致 priceBound 非整步 -> price_step -> native_pre_send，未发单
  bnInst.minNotional = '5';
  h.binance.setBook(manual.symbol, { bid: '99999', ask: '100000' });
  const tickPlan = await h.ex.nativePreview(manual, SESSION);
  const tickConfirm = h.ex.confirm(confirm(tickPlan.id), SESSION);
  bnInst.catalogVersion = 'v-tick-coarse';
  bnInst.tickSize = '1000';
  const tickJob = await settle(h, tickConfirm.job.id);
  assert.deepEqual([tickJob.status, tickJob.endCode], ['failed', 'native_pre_send']);
  bnInst.tickSize = '0.1';

  // 4. 结构字段变化（contractSize / lead quantityStep / assetClass）仍以 native_instrument 拒绝（endCode === null）
  for (const mutate of [
    () => { bnInst.contractSize = '2'; bnInst.catalogVersion = 'v-cs'; },
    () => { bnInst.quantityStep = '0.002'; bnInst.catalogVersion = 'v-step'; },
    () => { bnInst.assetClass = 'equity'; bnInst.catalogVersion = 'v-ac'; },
  ]) {
    bnInst.contractSize = '1'; bnInst.quantityStep = '0.001'; bnInst.assetClass = 'crypto';
    const plan = await h.ex.nativePreview(manual, SESSION);
    const created = h.ex.confirm(confirm(plan.id), SESSION);
    mutate();
    const job = await settle(h, created.job.id);
    assert.deepEqual([job.status, job.endCode], ['failed', null]);
    assert.match(job.reason ?? '', /目录规则/);
  }

  // 5. 对冲腿 assetClass 变化在首腿成交后仍拦停为 attention
  bnInst.contractSize = '1'; bnInst.quantityStep = '0.001'; bnInst.assetClass = 'crypto';
  const hedgeAcPlan = await h.ex.nativePreview(manual, SESSION);
  const hedgeAcConfirm = h.ex.confirm(confirm(hedgeAcPlan.id), SESSION);
  await h.ex.tickJobs();
  const byInst = h.bybit.instruments.get(manual.symbol)!;
  byInst.assetClass = 'equity';
  byInst.catalogVersion = 'v-hedge-ac';
  const hedgeAcJob = await settle(h, hedgeAcConfirm.job.id);
  assert.equal(hedgeAcJob.status, 'attention');
  assert.match(hedgeAcJob.reason ?? '', /目录规则/);
}));

test('Gate 延迟补对冲仅核验首腿乘数基数：无害目录刷新不拦对冲，乘数变化仍拦停', () => fixture(async h => {
  const now = () => h.clock.now;
  const setupGate = (step: string) => {
    const gate = new SimulatedVenue('gate', now);
    const base = h.binance.instruments.get(manual.symbol)!;
    gate.listInstrument({ ...base, contractSize: '1', quantityStep: step, tickSize: '0.1', maxQuantity: '100', catalogVersion: 'gate-v1' }, { bid: '99999', ask: '100000' });
    gate.openAccount('GATE1001', { [manual.symbol]: 'one-way' });
    h.ex.close();
    h.ex = createExecutor({ store: h.store, connectors: [gate, h.bybit], now, nativeRules: createNativeRules });
    assert.equal(h.ex.acquire(), true);
    h.ex.registerAccount({ venue: 'gate', environment: 'simulated', accountId: 'GATE1001', accountMode: 'one-way', credentialVersion: 1 });
    return gate;
  };

  // Case 1: 延迟对冲期间 Gate 无害目录变化（maxQuantity/tickSize/catalogVersion）放行完成对冲
  const gate1 = setupGate('0.001');
  const plan1 = await h.ex.nativePreview({ ...manual, longVenue: 'gate', shortVenue: 'bybit' }, SESSION);
  const job1 = h.ex.confirm(confirm(plan1.id), SESSION).job.id;
  await h.ex.tickJobs();
  assert.deepEqual([gate1.arrived.place, h.bybit.arrived.place], [1, 0]);
  h.advance(11_000);
  const gInst1 = gate1.instruments.get(manual.symbol)!;
  gInst1.catalogVersion = 'gate-v2-harmless';
  gInst1.maxQuantity = '50';
  gInst1.tickSize = '1';
  const res1 = await settle(h, job1);
  assert.equal(res1.status, 'completed', JSON.stringify(res1.reason));
  assert.equal(h.bybit.arrived.place, 1);

  // Case 2: 延迟对冲期间 Gate 乘数（quantityStep）变化仍拦停为 attention
  const gate2 = setupGate('0.001');
  const plan2 = await h.ex.nativePreview({ ...manual, longVenue: 'gate', shortVenue: 'bybit' }, SESSION);
  const job2 = h.ex.confirm(confirm(plan2.id), SESSION).job.id;
  await h.ex.tickJobs();
  assert.deepEqual([gate2.arrived.place, h.bybit.arrived.place], [1, 1]);
  h.advance(11_000);
  const gInst2 = gate2.instruments.get(manual.symbol)!;
  gInst2.catalogVersion = 'gate-v3-multiplier';
  gInst2.quantityStep = '0.002';
  const res2 = await settle(h, job2);
  assert.equal(res2.status, 'attention');
  assert.match(res2.reason ?? '', /目录规则/);
  assert.equal(h.bybit.arrived.place, 1);
}));

test('常规 Variational 首腿自动规则按价差与保护基点留出滑点空间，且瞬时未发不锁人工', () => variationalPairFixture(async (h, variational) => {
  variational.setBook(manual.symbol, { bid: '98999', ask: '99000' });
  h.binance.setBook(manual.symbol, { bid: '100500', ask: '100501' });
  const ticket = { ...manual, longVenue: 'variational' as const, shortVenue: 'binance' as const,
    automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1500' } };
  const preview = await h.ex.nativePreview(ticket, SESSION);
  h.ex.startNative(confirm(preview.id), SESSION);

  // 1. 瞬时 pre_send_transient、quote_unavailable 及临发 accountsValidUntil 过期均恢复 waiting，不锁 review
  for (const [reasonCode, expectedEndCode] of [['pre_send_transient', 'native_pre_send'], ['quote_unavailable', 'native_quote']] as const) {
    h.advance(5_000);
    await h.ex.tickNative();
    const jobId = h.ex.nativeState().rules[0]!.jobId!;
    const jobView = h.ex.jobView(jobId);
    assert.ok(Number(jobView.legs[0]!.priceBound) > 99000, `expected Var open priceBound > 99000, got ${jobView.legs[0]!.priceBound}`);
    const origPlace = variational.place.bind(variational);
    variational.place = async () => {
      variational.place = origPlace;
      throw new VenueError('not-sent', `模拟 ${reasonCode}`, { reasonCode });
    };
    const res = await settle(h, jobId);
    assert.deepEqual([res.status, res.endCode], ['failed', expectedEndCode]);
    await h.ex.tickNative();
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'waiting');
  }
  h.advance(5_000);
  await h.ex.tickNative();
  const staleAccJob = h.ex.nativeState().rules[0]!.jobId!;
  const origVarPlace = variational.place.bind(variational);
  variational.place = async (account, req, opts) => {
    variational.place = origVarPlace;
    h.advance(11_000);
    return origVarPlace(account, req, opts);
  };
  const staleAccRes = await settle(h, staleAccJob);
  assert.deepEqual([staleAccRes.status, staleAccRes.endCode], ['failed', 'native_pre_send']);
  assert.equal(variational.arrived.place, 0);
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'waiting');

  // 2. 正常开仓与平仓均留出正滑点空间并完成一轮
  h.advance(5_000);
  await h.ex.tickNative();
  const openJobId = h.ex.nativeState().rules[0]!.jobId!;
  assert.equal(h.ex.jobView(openJobId).legs[0]!.priceBound, '99099');
  assert.equal((await settle(h, openJobId)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'holding');

  variational.setBook(manual.symbol, { bid: '100000', ask: '100001' });
  h.binance.setBook(manual.symbol, { bid: '100099', ask: '100100' });
  h.advance(5_000);
  await h.ex.tickNative();
  const closeJobId = h.ex.nativeState().rules[0]!.jobId!;
  assert.ok(Number(h.ex.jobView(closeJobId).legs[0]!.priceBound) < 100000,
    `expected Var close priceBound < 100000, got ${h.ex.jobView(closeJobId).legs[0]!.priceBound}`);
  assert.equal((await settle(h, closeJobId)).status, 'completed');
  await h.ex.tickNative();
  assert.deepEqual([h.ex.nativeState().rules[0]!.phase, h.ex.nativeState().rules[0]!.completed], ['ended', 1]);
}));

test('规则轮询遇到预览失效、写者代际切换或停服信号保持等待不锁人工', () => fixture(async h => {
  const transientCodes = ['preview_invalid', 'preview_generation', 'shutting_down'] as const;
  let injected = 0;
  h.ex.close();
  h.ex = createExecutor({
    store: h.store,
    connectors: [h.binance, h.bybit],
    now: () => h.clock.now,
    nativeRules(db, execution) {
      return createNativeRules(db, {
        ...execution,
        async preview(...args) {
          if (injected < transientCodes.length) {
            const code = transientCodes[injected++]!;
            throw new ContractError(409, code, `模拟 ${code}`);
          }
          return execution.preview(...args);
        },
      });
    },
  });
  assert.equal(h.ex.acquire(), true);
  h.binance.setBook(manual.symbol, { bid: '98999', ask: '99000' });
  h.bybit.setBook(manual.symbol, { bid: '100500', ask: '100501' });
  const plan = await h.ex.nativePreview(auto, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);

  for (const code of transientCodes) {
    await h.ex.tickNative();
    const current = h.ex.nativeState().rules[0]!;
    assert.equal(current.phase, 'waiting', `expected waiting on ${code}, got ${current.phase}: ${current.note}`);
    assert.match(current.note, new RegExp(code));
  }
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'working');
}));

test('原生未配平单腿的手动标记：数量内为手动，加仓后待重新确认，规则占用不算手动', () => {
  const position = (quantity: string) => ({
    symbol: 'BTCUSDT', side: 'long' as const, quantity, contracts: quantity, contractSize: '1', entryPrice: '100', markPrice: '100',
    notional: quantity, unrealizedPnl: '0', quoteCurrency: 'USDT' as const, marginMode: null,
  });
  const account = (quantity: string): NativeAccountPortfolioView => ({
    venue: 'binance', accountId: '***1001', accountMode: 'standard',
    balance: { data: null, receivedAt: null, failedAt: null, error: null },
    positions: { data: [position(quantity)], receivedAt: 1, failedAt: null, error: null },
  });
  const marks = new Map([['binance:***1001:BTCUSDT:long:', '0.03']]);
  const within = summarizeNativePortfolio([account('0.02')], [], ['binance'], 1, undefined, 1, marks);
  assert.deepEqual([within.unmatched[0]!.manual, within.unmatched[0]!.manualStale], [true, false]);
  assert.deepEqual([within.summary.unmatchedCount, within.summary.manualCount], [0, 1]);
  const grown = summarizeNativePortfolio([account('0.05')], [], ['binance'], 1, undefined, 1, marks);
  assert.deepEqual([grown.unmatched[0]!.manual, grown.unmatched[0]!.manualStale], [false, true]);
  assert.deepEqual([grown.summary.unmatchedCount, grown.summary.manualCount], [1, 0]);
  const plain = summarizeNativePortfolio([account('0.02')], [], ['binance'], 1);
  assert.deepEqual([plain.unmatched[0]!.manual, plain.unmatched[0]!.manualStale, plain.summary.unmatchedCount, plain.summary.manualCount], [false, false, 1, 0]);

  const short: NativeAccountPortfolioView = { ...account('0'), venue: 'bybit', accountId: '***2002', accountMode: 'unified',
    positions: { data: [{ ...position('0.01'), side: 'short' }], receivedAt: 1, failedAt: null, error: null } };
  const rule = { id: 'rule-1', phase: 'holding', ticket: { symbol: 'BTCUSDT', longVenue: 'binance' as const, shortVenue: 'bybit' as const } };
  const occupied = summarizeNativePortfolio([account('0.03'), short], [rule], ['binance', 'bybit'], 1, undefined, 1, marks);
  assert.equal(occupied.unmatched[0]!.ruleId, 'rule-1');
  assert.deepEqual([occupied.unmatched[0]!.manual, occupied.summary.unmatchedCount, occupied.summary.manualCount], [false, 1, 0]);

  // Active rule with 0 position on the opposite venue (single-leg residual) still owns this leg and must never be hidden as manual.
  const singleLegRule = summarizeNativePortfolio([account('0.03')], [rule], ['binance', 'bybit'], 1, undefined, 1, marks);
  assert.equal(singleLegRule.unmatched[0]!.ruleId, 'rule-1');
  assert.deepEqual([singleLegRule.unmatched[0]!.manual, singleLegRule.unmatched[0]!.manualStale, singleLegRule.summary.unmatchedCount, singleLegRule.summary.manualCount], [false, false, 1, 0]);

  // Equity symbol rule (NVDAUSDT) matches hl-xyz xyz:NVDA even when opposite venue has 0 position.
  const eqAccount: NativeAccountPortfolioView = {
    venue: 'hl-xyz', accountId: '***1001', accountMode: 'standard',
    balance: { data: null, receivedAt: null, failedAt: null, error: null },
    positions: {
      data: [{ ...position('2'), symbol: 'xyz:NVDA', venueSymbol: 'xyz:NVDA', canonicalBase: 'NVDA', assetClass: 'equity', tradableNative: true }],
      receivedAt: 1, failedAt: null, error: null,
    },
  };
  const eqMarks = new Map([['hl-xyz:***1001:xyz:NVDA:long:', '5']]);
  const eqRule = { id: 'rule-eq', phase: 'holding', ticket: { symbol: 'NVDAUSDT', longVenue: 'hl-xyz' as const, shortVenue: 'binance' as const } };
  const eqOccupied = summarizeNativePortfolio([eqAccount], [eqRule], ['hl-xyz', 'binance'], 1, undefined, 1, eqMarks);
  assert.equal(eqOccupied.unmatched[0]!.ruleId, 'rule-eq');
  assert.deepEqual([eqOccupied.unmatched[0]!.manual, eqOccupied.unmatched[0]!.manualStale], [false, false]);
});

test('原生手动持仓标记按当前账户落盘，减仓保留，加仓待重新确认，平仓后自动失效', () => fixture(async h => {
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.03', '98000');
  let state = await h.ex.refreshNativePortfolio();
  const leg = state.portfolio.unmatched[0]!;
  assert.deepEqual([leg.manual, leg.manualStale, state.portfolio.summary.unmatchedCount, state.portfolio.summary.manualCount], [false, false, 1, 0]);
  const body = { venue: 'binance', accountId: leg.accountId, venueSymbol: leg.venueSymbol, side: 'long', marginMode: leg.marginMode, manual: true };
  assert.throws(() => h.ex.markNativeManual({ ...body, accountId: '***9999' }, SESSION), { code: 'native_account_changed', status: 409 });
  assert.throws(() => h.ex.markNativeManual({ ...body, side: 'short' }, SESSION), { code: 'native_manual', status: 409 });
  assert.throws(() => h.ex.markNativeManual({ ...body, extra: 1 }, SESSION), { status: 400 });

  state = h.ex.markNativeManual(body, SESSION);
  assert.deepEqual([state.portfolio.unmatched[0]!.manual, state.portfolio.summary.unmatchedCount, state.portfolio.summary.manualCount], [true, 0, 1]);
  const rows = () => h.store.db.prepare('SELECT account_key,venue_symbol,side,margin_mode,quantity FROM native_manual_positions').all().map(row => ({ ...row }));
  assert.deepEqual(rows(), [{ account_key: `binance:simulated:${SIM_ACCOUNTS.binance}`, venue_symbol: 'BTCUSDT', side: 'long', margin_mode: leg.marginMode ?? '', quantity: leg.quantity }]);

  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.02');
  state = await h.ex.refreshNativePortfolio();
  assert.deepEqual([state.portfolio.unmatched[0]!.manual, rows().length, rows()[0]!.quantity], [true, 1, '0.02'], '减仓时同步收紧已确认数量');

  // Re-growing above the tightened cap (0.025 < original 0.03) must still require re-confirmation.
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.025');
  state = await h.ex.refreshNativePortfolio();
  assert.deepEqual([state.portfolio.unmatched[0]!.manual, state.portfolio.unmatched[0]!.manualStale], [false, true]);

  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.05');
  state = await h.ex.refreshNativePortfolio();
  const grown = state.portfolio.unmatched[0]!;
  assert.deepEqual([grown.manual, grown.manualStale, state.portfolio.summary.unmatchedCount, state.portfolio.summary.manualCount], [false, true, 1, 0]);
  state = h.ex.markNativeManual(body, SESSION);
  assert.deepEqual([state.portfolio.unmatched[0]!.manual, rows()[0]!.quantity], [true, grown.quantity]);

  state = h.ex.markNativeManual({ ...body, manual: false }, SESSION);
  assert.deepEqual([state.portfolio.unmatched[0]!.manual, rows().length], [false, 0]);
  h.ex.markNativeManual(body, SESSION);

  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0');
  // A failed read never proves the leg was closed.
  const venue = h.binance as VenueConnector, read = venue.nativePositions;
  venue.nativePositions = async () => { throw new Error('读取失败'); };
  await h.ex.refreshNativePortfolio();
  assert.equal(rows().length, 1);
  venue.nativePositions = read;
  state = await h.ex.refreshNativePortfolio();
  assert.equal(state.portfolio.unmatched.length, 0);
  assert.deepEqual(rows(), []);
}));

test('原生手动持仓边界：不完整快照禁止新标但可取消、余量归零清理、活跃单腿规则拒标、失锁不越权、建表失败不拖垮规则', () => fixture(async h => {
  const rows = () => h.store.db.prepare('SELECT account_key,venue_symbol,side,margin_mode,quantity FROM native_manual_positions').all().map(row => ({ ...row }));
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.03', '98000');
  let state = await h.ex.refreshNativePortfolio();
  const leg = state.portfolio.unmatched[0]!;
  const body = { venue: 'binance', accountId: leg.accountId, venueSymbol: leg.venueSymbol, side: 'long', marginMode: leg.marginMode, manual: true };
  h.ex.markNativeManual(body, SESSION);

  // 1) Incomplete snapshot (bybit failed) blocks manual=true (409 native_portfolio_incomplete), allows manual=false.
  const bybitVenue = h.bybit as VenueConnector, readBybit = bybitVenue.nativePositions;
  bybitVenue.nativePositions = async () => { throw new Error('Bybit 暂时超时'); };
  state = await h.ex.refreshNativePortfolio();
  assert.equal(state.portfolio.summary.complete, false);
  assert.throws(() => h.ex.markNativeManual(body, SESSION), { code: 'native_portfolio_incomplete', status: 409 });
  state = h.ex.markNativeManual({ ...body, manual: false }, SESSION);
  assert.deepEqual(rows(), []);
  bybitVenue.nativePositions = readBybit;

  // 2) Paired (0.5 long + 0.5 short) + manual (0.5 long): closing the manual 0.5 leaves unmatched=0 (gross still 0.5) -> mark deleted.
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '1.0', '98000');
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, 'BTCUSDT', 'short', '0.5', '98500');
  state = await h.ex.refreshNativePortfolio();
  assert.equal(state.portfolio.unmatched.length, 1);
  assert.equal(state.portfolio.unmatched[0]!.quantity, '0.5');
  h.ex.markNativeManual(body, SESSION);
  assert.equal(rows()[0]!.quantity, '0.5');
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.5', '98000');
  state = await h.ex.refreshNativePortfolio();
  assert.equal(state.portfolio.unmatched.length, 0);
  assert.deepEqual(rows(), [], '未配对余量归零后即使总持仓仍大于零也必须清掉手动标记');
  // Later short leg closes: remaining 0.5 long is a residual, NOT hidden as manual.
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, 'BTCUSDT', 'short', '0');
  state = await h.ex.refreshNativePortfolio();
  assert.deepEqual([state.portfolio.unmatched[0]!.manual, state.portfolio.unmatched[0]!.manualStale], [false, false]);

  // 3) Active rule with 0 opposite position owns the single-leg residual and blocks manual mark;
  //    if a rule later takes over a leg with a pre-existing manual mark (e.g. manual leg closed on exchange between
  //    portfolio ticks before rule start), pruneManualMarks deletes the old mark so stopping the rule cannot resurrect it.
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.5', '98000');
  state = await h.ex.refreshNativePortfolio();
  h.ex.markNativeManual(body, SESSION);
  assert.equal(rows().length, 1);
  // Manual leg closes on exchange before next portfolio refresh, then an open rule starts and leaves a 0.5 single-leg residual.
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0');
  h.binance.setBook('BTCUSDT', { bid: '98999', ask: '99000' });
  h.bybit.setBook('BTCUSDT', { bid: '99010', ask: '99011' });
  const plan = await h.ex.nativePreview(auto, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.5', '98000');
  state = await h.ex.refreshNativePortfolio();
  assert.ok(state.portfolio.unmatched[0]!.ruleId);
  assert.equal(rows().length, 0, '规则接管该单腿后应同步清除历史手动标记，防止停规则后复活');
  assert.throws(() => h.ex.markNativeManual(body, SESSION), { code: 'native_manual', status: 409 });
  h.ex.stopNative(state.rules[0]!.id);
  state = await h.ex.refreshNativePortfolio();
  assert.equal(state.portfolio.unmatched[0]!.ruleId, null);
  assert.deepEqual([state.portfolio.unmatched[0]!.manual, state.portfolio.unmatched[0]!.manualStale], [false, false]);
  h.ex.markNativeManual(body, SESSION);
  assert.equal(rows().length, 1);

  // 4) Writer lease lost mid-refresh skips pruning cleanly; subsequent markNativeManual fails with 503 writer_lost.
  const bnVenue = h.binance as VenueConnector, readBn = bnVenue.nativePositions!;
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0');
  bnVenue.nativePositions = async (...args) => {
    const out = await readBn.apply(bnVenue, args);
    h.store.db.prepare("UPDATE writer SET owner = 'other-writer', generation = generation + 1 WHERE id = 1").run();
    return out;
  };
  const afterLoss = await h.ex.refreshNativePortfolio();
  bnVenue.nativePositions = readBn;
  assert.equal(afterLoss.portfolio.unmatched.length, 0, '失锁后只能展示刷新读到的实际持仓');
  assert.equal(rows().length, 1, '刷新途中失锁时不得越权修改 native_manual_positions');
  assert.throws(() => h.ex.markNativeManual({ ...body, manual: false }, SESSION), { code: 'writer_lost', status: 503 });

  // 5) Manual table init failure must not disable nativeRules.
  h.ex.close();
  h.store.db.prepare('DELETE FROM writer').run();
  const origExec = h.store.db.exec.bind(h.store.db);
  h.store.db.exec = (sql: string) => {
    if (sql.includes('native_manual_positions')) throw new Error('injected table init failure');
    return origExec(sql);
  };
  try {
    h.ex = createExecutor({ store: h.store, connectors: [h.binance, h.bybit], now: () => h.clock.now, nativeRules: createNativeRules });
    assert.equal(h.ex.acquire(), true);
    assert.equal(h.ex.nativeState().error, null, '手动标记表初始化失败不影响自动规则加载');
    assert.throws(() => h.ex.markNativeManual(body, SESSION), { code: 'native_unavailable', status: 503 });
  } finally {
    h.store.db.exec = origExec;
  }
}));

test('原生撤单查单超时接管后保留自成交保护，不再自动重下', () => fixture(async h => {
  h.binance.setBook('BTCUSDT', { bid: '99990', ask: '100000' });
  h.bybit.setBook('BTCUSDT', { bid: '101100', ask: '101110' });
  const plan = await h.ex.nativePreview(auto, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  let working!: OrderReport, canceled = false, orders = 0;
  h.binance.place = async (_binding, req, options) => {
    options.beforeSend();
    orders++;
    working = { clientOrderId: req.clientOrderId, remoteId: '123', symbol: req.symbol, side: req.side,
      quantity: req.quantity, status: 'new', terminal: false, averagePrice: null, filledQuantity: '0', updatedAt: h.clock.now };
    return working;
  };
  h.binance.query = async () => canceled ? { ...working, status: 'canceled', terminal: true, updatedAt: h.clock.now } : working;
  h.binance.cancel = async (_binding, _request, options) => {
    options.beforeSend();
    canceled = true;
    return verifyZeroFillCancellation({ ...working, updatedAt: h.clock.now, status: 'expired', reasonCode: 'non_ioc', terminal: true },
      () => new Promise(resolve => options.signal.addEventListener('abort', () => resolve(null), { once: true })), options.onCancelEvidence);
  };
  await h.ex.tickNative();
  const id = h.ex.nativeState().rules.find(r => r.id === plan.id)!.jobId!;
  await h.ex.tickJobs();
  h.advance(610_000);
  const keepAlive = setTimeout(() => {}, 5_000);
  try { await h.ex.tickJobs(); } finally { clearTimeout(keepAlive); }
  assert.equal(canceled, true);
  h.ex.close();
  assert.equal(h.restart().acquire(), true);
  const result = await settle(h, id);
  assert.equal(result.endCode, 'native_non_ioc');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules.find(r => r.id === plan.id)!.phase, 'review');
  assert.equal(orders, 1);
}));

test('P1-2 原生非分时规则首腿遇 native_non_ioc 撤单必须转人工复核 review（删除原豁免）', () => fixture(async h => {
  h.binance.setBook('BTCUSDT', { bid: '99990', ask: '100000' });
  h.bybit.setBook('BTCUSDT', { bid: '101100', ask: '101110' });
  const plan = await h.ex.nativePreview(auto, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);

  const origPlace = h.binance.place.bind(h.binance);
  h.binance.place = async (binding, request, options) => {
    const rep = await origPlace(binding, request, options);
    return { ...rep, status: 'canceled', terminal: true, filledQuantity: '0', averagePrice: null, reasonCode: 'non_ioc' };
  };
  await h.ex.tickNative();
  const working = h.ex.nativeState().rules.find(r => r.id === plan.id)!;
  assert.equal(working.phase, 'working');
  const job = await settle(h, working.jobId!);
  assert.deepEqual([job.status, job.endCode], ['failed', 'native_non_ioc']);
  await h.ex.tickNative();
  const after = h.ex.nativeState().rules.find(r => r.id === plan.id)!;
  assert.equal(after.phase, 'review', '非分时规则遇到 native_non_ioc 必须转 review，不能静默回 waiting 重发');
}));

test('P1-17 非 CEX 规则持仓等待平仓时遭遇 NTP 墙钟回拨不得冻结轮询与平仓退出', () => fixture(async h => {
  let mono = 10_000;
  const now = () => h.clock.now;
  const variational = new SimulatedVenue('variational', now);
  const { symbol } = manual;
  const accountId = 'VAR1003';
  variational.listInstrument({ ...h.binance.instruments.get(symbol)!, settleAsset: 'USDC' }, { bid: '101100', ask: '101110' });
  variational.openAccount(accountId, { [symbol]: 'one-way' });
  h.binance.setBook(symbol, { bid: '99990', ask: '100000' });
  h.ex.close();
  h.ex = createExecutor({
    store: h.store,
    connectors: [h.binance, h.bybit, variational],
    now,
    nativeRules: (db, hooks) => createNativeRules(db, { ...hooks, monotonicNow: () => mono }),
  });
  assert.equal(h.ex.acquire(), true);
  h.ex.registerAccount({ venue: 'variational', environment: 'simulated', accountId, accountMode: 'one-way', credentialVersion: 1 });

  const varAuto = { ...auto, shortVenue: 'variational' as const };
  const plan = await h.ex.nativePreview(varAuto, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  // 首轮开仓成交，进入 holding 等待平仓
  await h.ex.tickNative();
  const openedJobId = h.ex.nativeState().rules.find(r => r.id === plan.id)!.jobId!;
  assert.equal((await settle(h, openedJobId)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules.find(r => r.id === plan.id)!.phase, 'holding');

  // 在 holding 下先触发一次未达平仓阈值的轮询，记录 lastVarPollAt
  mono += 5_000;
  h.clock.now += 5_000;
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules.find(r => r.id === plan.id)!.phase, 'holding');

  // 模拟 NTP 墙钟大幅回拨 60 秒（单调钟仅前进 5 秒），同时盘口满足平仓阈值（closePercent <= 0.2%）
  h.clock.now -= 60_000;
  mono += 5_000;
  h.binance.setBook(symbol, { bid: '100000', ask: '100010' });
  variational.setBook(symbol, { bid: '100000', ask: '100010' });
  await h.ex.tickNative();
  const closingRule = h.ex.nativeState().rules.find(r => r.id === plan.id)!;
  assert.equal(closingRule.phase, 'working', '墙钟回拨后不得被节流冻结，应立即评估并触发平仓');
}));

test('P1-3 持仓原生规则遇 L205 瞬时拒单/symbol_locked 保持 holding 不转 review；遇 writer_lost 中止本轮不改态不转 review', () => fixture(async h => {
  const { symbol } = manual;
  h.binance.setBook(symbol, { bid: '99990', ask: '100000' });
  h.bybit.setBook(symbol, { bid: '101100', ask: '101110' });
  let injectedError: ContractError | null = null;
  h.ex.close();
  h.ex = createExecutor({
    store: h.store,
    connectors: [h.binance, h.bybit],
    now: () => h.clock.now,
    nativeRules: createNativeRules,
    checkExternalNativeConflict() {
      if (injectedError) throw injectedError;
    },
  });
  assert.equal(h.ex.acquire(), true);

  const plan = await h.ex.nativePreview(auto, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  await h.ex.tickNative();
  const openedJobId = h.ex.nativeState().rules.find(r => r.id === plan.id)!.jobId!;
  assert.equal((await settle(h, openedJobId)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules.find(r => r.id === plan.id)!.phase, 'holding');

  // 触发平仓条件（closePercent <= 0.2%）
  h.binance.setBook(symbol, { bid: '100000', ask: '100010' });
  h.bybit.setBook(symbol, { bid: '100000', ask: '100010' });

  for (const transientCode of ['l205_quota_exceeded', 'l205_store_unavailable', 'l205_conflict', 'apyx_busy', 'exdiv_arb_busy', 'symbol_locked'] as const) {
    injectedError = new ContractError(409, transientCode, `瞬时阻塞 ${transientCode}`);
    h.clock.now += 5_000;
    h.binance.setBook(symbol, { bid: '100000', ask: '100010' });
    h.bybit.setBook(symbol, { bid: '100000', ask: '100010' });
    await h.ex.tickNative();
    const state = h.ex.nativeState().rules.find(r => r.id === plan.id)!;
    assert.equal(state.phase, 'holding', `${transientCode} 应归为瞬态，持仓规则不得转 review 丧失平仓保护`);
  }

  // writer_lost 直接中止 pass()，既不转 review 也不覆写 note
  const noteBeforeWriterLost = h.ex.nativeState().rules.find(r => r.id === plan.id)!.note;
  injectedError = new ContractError(503, 'writer_lost', '写入租约已失去');
  h.clock.now += 5_000;
  h.binance.setBook(symbol, { bid: '100000', ask: '100010' });
  h.bybit.setBook(symbol, { bid: '100000', ask: '100010' });
  await h.ex.tickNative();
  const afterWriterLost = h.ex.nativeState().rules.find(r => r.id === plan.id)!;
  assert.equal(afterWriterLost.phase, 'holding', 'writer_lost 不得转 review');
  assert.equal(afterWriterLost.note, noteBeforeWriterLost, 'writer_lost 不得写入规则状态');

  // 瞬态冲突解除后，持仓规则照常触发平仓
  injectedError = null;
  h.clock.now += 5_000;
  h.binance.setBook(symbol, { bid: '100000', ask: '100010' });
  h.bybit.setBook(symbol, { bid: '100000', ask: '100010' });
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules.find(r => r.id === plan.id)!.phase, 'working', '瞬态解除后自动平仓保护恢复生效');
}));

test('原生跨所总览快照：未确认 attention 任务计入待核，确认释放后清零', () => fixture(async h => {
  h.bybit.inject({ operation: 'place', mode: 'reject' });
  const plan = await h.ex.nativePreview(manual, SESSION);
  const { job } = h.ex.confirm(confirm(plan.id), SESSION);
  const finished = await settle(h, job.id);
  assert.equal(finished.status, 'attention');
  assert.equal(finished.locked, true);
  assert.equal(finished.acknowledgedAt, null);

  const beforeView = h.ex.nativeOverviewState();
  assert.equal(beforeView.jobs.length, 1);
  assert.deepEqual(beforeView.jobs[0], { status: 'attention', acknowledgedAt: null, locked: true, strategyPending: false });
  const beforeOverview = await collectGlobalRiskOverview({
    now: () => h.clock.now,
    nativeState: () => h.ex.nativeOverviewState(),
  });
  const beforeCard = beforeOverview.strategies.find(s => s.key === 'native-spread')!;
  assert.equal(beforeCard.attentionCount, 1);
  assert.equal(beforeCard.state, 'attention');
  assert.match(beforeCard.summary, /未配对\/待核 1（任务 1）/);

  const acked = h.ex.acknowledge(job.id, randomUUID(), SESSION);
  assert.equal(acked.locked, false);
  assert.ok(typeof acked.acknowledgedAt === 'number' && acked.acknowledgedAt > 0);

  const afterView = h.ex.nativeOverviewState();
  assert.equal(afterView.jobs.length, 1);
  assert.deepEqual(afterView.jobs[0], { status: 'attention', acknowledgedAt: acked.acknowledgedAt, locked: false, strategyPending: false });
  const afterOverview = await collectGlobalRiskOverview({
    now: () => h.clock.now,
    nativeState: () => h.ex.nativeOverviewState(),
  });
  const afterCard = afterOverview.strategies.find(s => s.key === 'native-spread')!;
  assert.equal(afterCard.attentionCount, 0, '人工确认释放后总览待人工应清零');
  assert.equal(afterCard.state, 'idle');
  assert.equal(afterCard.level, 'normal');
}));

test('配对加仓只增本次数量，按面值核对原仓、受理幂等，重启后重新核仓', () => fixture(async h => {
  const hedge = h.bybit.instruments.get(manual.symbol)!;
  hedge.contractSize = '0.01'; hedge.quantityStep = '1'; hedge.minQuantity = '1';
  h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', '0.03');
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, manual.symbol, 'short', '3');
  const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
  assert.equal(pair.adlStatus, 'monitoring');
  assert.ok(pair.increaseBaselineId);
  const increase = { baselineId: pair.increaseBaselineId, held: '0.03' };
  assert.equal((await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!.increaseBaselineId, increase.baselineId);
  const preview = await h.ex.nativePreview({ ...manual, increase }, SESSION);
  assert.deepEqual(preview.legs.map(leg => [leg.baseline, leg.quantity, leg.orderSide]), [['0.03', '0.01', 'buy'], ['3', '1', 'sell']]);
  const command = confirm(preview.id), id = h.ex.confirm(command, SESSION).job.id;
  assert.equal(h.ex.confirm(command, SESSION).job.id, id);
  assert.equal(h.ex.nativeState().portfolio.pairs[0]?.increaseBaselineId, undefined);
  assert.match(h.ex.nativeState().portfolio.pairs[0]?.adlWaitReason!, /未结束的交易任务/);
  assert.equal((await settle(h, id)).status, 'completed');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, manual.symbol, 'long'), '0.04');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, manual.symbol, 'short'), '4');
  h.ex.close(); h.restart(); assert.ok(h.ex.acquire());
  const after = await h.ex.refreshNativePortfolio();
  assert.equal(after.portfolio.pairs[0]?.matchedQuantity, '0.04');
  assert.notEqual(after.portfolio.pairs[0]?.increaseBaselineId, increase.baselineId);
  assert.equal(after.adl.incidents.length, 0);
  assert.equal(h.ex.confirm(command, SESSION).job.id, id);
  await assert.rejects(h.ex.nativePreview({ ...manual, increase }, SESSION), { code: 'native_increase_changed' });
}));

test('配对加仓不接受伪造、过期、非等量或已变化的原仓，预览后再次守卫', () => fixture(async h => {
  h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', '0.03');
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, manual.symbol, 'short', '0.03');
  const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
  const increase = { baselineId: pair.increaseBaselineId!, held: '0.03' };
  assert.throws(() => parseNativeTicket({ ...auto, increase }), { code: 'native_increase' });
  assert.throws(() => parseNativeTicket({ ...manual, action: 'close', increase }), { code: 'native_increase' });
  await assert.rejects(h.ex.nativePreview({ ...manual, increase: { ...increase, held: '0.02' } }, SESSION), { code: 'native_increase_changed' });
  const plan = await h.ex.nativePreview({ ...manual, increase }, SESSION);
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, manual.symbol, 'short', '0.02');
  await assert.rejects(h.ex.nativePreview({ ...manual, increase }, SESSION), { code: 'native_increase_changed' });
  const changed = await h.ex.refreshNativePortfolio();
  assert.equal(changed.portfolio.pairs[0]?.increaseBaselineId, undefined);
  assert.throws(() => h.ex.confirm(confirm(plan.id), SESSION), { code: 'native_increase_changed' });
  assert.equal(h.ex.nativeState().jobs.length, 0);
  assert.equal(h.binance.arrived.place, 0);
  h.advance(80_000);
  assert.equal(h.ex.nativeState().portfolio.pairs[0]?.adlStatus, 'waiting');
}));

test('双向 ADL 默认监控，多腿被减只买回空腿，打标底仓受保护，随后反向事件独立处理', () => fixture(async h => {
  const setLong = (qty: string) => h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', qty, '80000');
  const setShort = (qty: string) => h.bybit.setPosition(SIM_ACCOUNTS.bybit, manual.symbol, 'short', qty, '120000');
  setLong('0.03'); setShort('0.04');
  const base = await h.ex.refreshNativePortfolio();
  const extra = base.portfolio.unmatched[0]!;
  h.ex.markNativeManual({ venue: extra.venue, accountId: extra.accountId, venueSymbol: extra.venueSymbol,
    side: extra.side, marginMode: extra.marginMode, manual: true }, SESSION);
  h.advance(100);
  setLong('0.02');
  const first = await h.ex.refreshNativePortfolio();
  const item = first.adl.incidents[0]!;
  assert.deepEqual([item.triggerSide, item.status, item.confirmedLongQuantity, item.reducedQuantity], ['long', 'completed', '0.02', '0.01']);
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, manual.symbol, 'short'), '0.03');
  assert.equal(h.binance.arrived.place, 0);
  assert.ok(!JSON.stringify(first.adl).includes(SIM_ACCOUNTS.bybit));
  h.advance(100);
  await h.ex.refreshNativePortfolio();
  assert.equal(h.bybit.arrived.place, 1);
  setShort('0.01');
  h.advance(100);
  const second = await h.ex.refreshNativePortfolio();
  assert.equal(second.adl.incidents.length, 2);
  assert.equal(second.adl.incidents[0]!.triggerSide, 'short');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, manual.symbol, 'long'), '0.01');
  assert.equal(h.bybit.arrived.place, 1);
}));

test('无盈利证据、同步减仓及任务自身平仓均不触发反向 ADL', () => fixture(async h => {
  const setLong = (qty: string) => h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', qty, '105000');
  const setShort = (qty: string) => h.bybit.setPosition(SIM_ACCOUNTS.bybit, manual.symbol, 'short', qty, '120000');
  setLong('0.04'); setShort('0.04');
  await h.ex.refreshNativePortfolio();
  setLong('0.03'); setShort('0.03');
  await h.ex.refreshNativePortfolio();
  setLong('0.02');
  assert.equal((await h.ex.refreshNativePortfolio()).adl.incidents.length, 0);
  setShort('0.02');
  await h.ex.refreshNativePortfolio();
  const close = await h.ex.nativePreview({ ...manual, action: 'close' }, SESSION);
  assert.equal((await settle(h, h.ex.confirm(confirm(close.id), SESSION).job.id)).status, 'completed');
  assert.equal((await h.ex.refreshNativePortfolio()).adl.incidents.length, 0);
}));

test('双向仓出现反向持仓时，加仓在预览、首腿以及 ADL 二读均拒绝', () => fixture(async h => {
  h.bybit.setPositionMode(SIM_ACCOUNTS.bybit, manual.symbol, 'hedge');
  h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', '0.03', '80000');
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, manual.symbol, 'short', '0.03');
  const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
  const ticket = { ...manual, increase: { baselineId: pair.increaseBaselineId!, held: '0.03' } };
  const opposite = (qty: string) => h.bybit.setPosition(SIM_ACCOUNTS.bybit, manual.symbol, 'long', qty);
  opposite('0.01');
  await assert.rejects(h.ex.nativePreview(ticket, SESSION), { code: 'native_increase_changed' });
  opposite('0');
  const preview = await h.ex.nativePreview(ticket, SESSION);
  const id = h.ex.confirm(confirm(preview.id), SESSION).job.id;
  opposite('0.01');
  assert.equal((await settle(h, id)).status, 'failed');
  h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', '0.02', '80000');
  const result = await h.ex.evaluateNativeAdl({ symbol: manual.symbol, longVenue: 'binance', shortVenue: 'bybit',
    triggerSide: 'long', previousLongQuantity: '0.03', longProfitable: true });
  assert.equal(result.excludedBy, 'read_failed');
  assert.equal(h.bybit.arrived.place + h.binance.arrived.place, 0);
}));
