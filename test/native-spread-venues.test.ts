// 原生跨所里的 Aster 与 Bitget 腿（docs/native-spread.md《Aster 与 Bitget 场所》）：合约名、双边详情、资金费、账户卡片路由、账户登记与执行器闭环。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ContractError, VENUE_NAMES, VENUE_SETTLE_ASSET, type AccountBinding } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createHyperliquidConnector } from '../src/live/hyperliquid.ts';
import { createHyperliquidMarket } from '../src/live/hyperliquid-market.ts';
import { nativeVenueSymbol } from '../src/live/native-symbols.ts';
import { createVariationalSession } from '../src/monitor/variational-session.ts';
import { createNativeSpreadDetails, type NativeVenueMarket } from '../src/native-spread/details.ts';
import { createNativeSpreadFunding } from '../src/native-spread/funding.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { syncNativeVenueAccount } from '../src/service/main.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness, SESSION, settle } from './harness.ts';
import * as bn from './live-fake-binance.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const HOUR = 3_600_000;
const close = (actual: number | null, expected: number) => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-12, `${actual} ≠ ${expected}`);
const VENUES = ['aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz'] as const;
type Venue = typeof VENUES[number];

/** 内存里的 Aster / Bitget 公开行情：记录调用，可按需让盘口或合约读取失败。 */
function venueMarket(now: () => number, contract: Partial<Awaited<ReturnType<NativeVenueMarket['contract']>>> = {}, fail: { book?: boolean; contract?: boolean } = {}) {
  const calls: string[] = [];
  const market: NativeVenueMarket = {
    async contract(symbol) {
      calls.push(`contract:${symbol}`);
      if (fail.contract) throw new Error('合约接口 503');
      return { markPrice: '60000.5', indexPrice: '60001', fundingRate: '0.0001', fundingIntervalHours: 4, nextFundingAt: now() + HOUR, ...contract };
    },
    async book(symbol) {
      calls.push(`book:${symbol}`);
      if (fail.book) throw new Error('盘口接口 503');
      return {
        sourceTime: now() - 250,
        bids: [{ price: '59990', quantity: '0.5' }, { price: '59980', quantity: '1.5' }, { price: '59900', quantity: '20' }],
        asks: [{ price: '59991', quantity: '0.5' }, { price: '60001', quantity: '1.5' }, { price: '60100', quantity: '20' }],
      };
    },
  };
  return { calls, market };
}

function hyperliquidFetch(now: () => number) {
  return async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.hyperliquid.xyz/info');
    const body = JSON.parse(init.body as string) as Record<string, unknown>, dex = typeof body.dex === 'string' ? body.dex : '';
    if (body.type === 'perpDexs') return json([null]);
    if (body.type === 'metaAndAssetCtxs') {
      const universe = dex === '' ? [{ name: 'BTC', szDecimals: 5 }] : [];
      return json([{ universe, collateralToken: 0 }, universe.map(() => ({ markPx: '60010', oraclePx: '60005', funding: '0.0000125', openInterest: '5' }))]);
    }
    if (body.type === 'l2Book') return json({ coin: body.coin, time: now() - 400, levels: [[{ px: '60000', sz: '5', n: 1 }], [{ px: '60001', sz: '5', n: 1 }]] });
    return json(null, 500);
  };
}

function simulatedVenue(venue: Venue, now: () => number, book: { bid: string; ask: string }, symbol = 'BTCUSDT') {
  const sim = new SimulatedVenue(venue, now);
  sim.listInstrument({ kind: 'linear-perpetual', symbol, settleAsset: VENUE_SETTLE_ASSET[venue], contractSize: '1', tickSize: '0.1', quantityStep: '0.001', minQuantity: '0.001', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: `sim-${venue}-1` }, book);
  return sim;
}

test('原生合约名：各新场所加密与已核对股票合约映射准确', () => {
  assert.equal(nativeVenueSymbol('aster', 'BTC'), 'BTCUSDT');
  assert.equal(nativeVenueSymbol('aster', 'BTCUSDT'), 'BTCUSDT');
  assert.equal(nativeVenueSymbol('aster', 'AAPL'), 'AAPLUSDT', 'Aster 已核对的股票合约也是 <代码>USDT');
  assert.equal(nativeVenueSymbol('bitget', 'BTC'), 'BTCUSDT');
  assert.equal(nativeVenueSymbol('bitget', 'ACN'), 'ACNSTOCKUSDT');
  assert.equal(nativeVenueSymbol('bitget', 'ACNUSDT'), 'ACNSTOCKUSDT');
  // 没有核对过的代码不套用 STOCK 后缀。
  assert.equal(nativeVenueSymbol('bitget', 'KAITO'), 'KAITOUSDT');
  assert.equal(nativeVenueSymbol('gate', 'BTC'), 'BTC_USDT');
  assert.equal(nativeVenueSymbol('gate', 'BTCUSDT'), 'BTC_USDT');
  assert.equal(nativeVenueSymbol('lighter', 'BTCUSDT'), 'BTC');
  assert.equal(nativeVenueSymbol('rh-lighter', 'NVDAUSDT'), 'NVDA');
  assert.equal(nativeVenueSymbol('hl-xyz', 'NVDAUSDT'), 'xyz:NVDA');
});

for (const venue of VENUES) {
  const name = VENUE_NAMES[venue];

  const settleAsset = VENUE_SETTLE_ASSET[venue];

  test(`跨所详情：${name} 腿按替身盘口算深度与滑点，标记价与资金费取自合约读取，按 ${settleAsset} 结算`, async t => {
    const now = Date.UTC(2026, 11, 7, 3, 20);
    const publicFetch = async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/fapi/v1/depth') return json({ E: now - 500, bids: [['59995', '5'], ['59990', '10']], asks: [['59996', '5'], ['60000', '10']] });
      if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol: u.searchParams.get('symbol'), markPrice: '59995.5', indexPrice: '59995', lastFundingRate: '0.0001', nextFundingTime: now + 2 * HOUR, time: now });
      if (u.pathname === '/fapi/v1/fundingInfo') return json([]);
      return json({}, 404);
    };
    const fakeBn = new bn.FakeBinance();
    fakeBn.info = [bn.symbolInfo({ symbol: 'BTCUSDT', baseAsset: 'BTC', contractType: 'PERPETUAL' })];
    const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
    const hlFetch = hyperliquidFetch(() => now);
    const hlMarket = createHyperliquidMarket({ fetchImpl: hlFetch, now: () => now });
    const hlConn = createHyperliquidConnector({ credentials: () => null, market: hlMarket, fetchImpl: hlFetch, now: () => now });
    const sim = simulatedVenue(venue, () => now, { bid: '59990', ask: '59991' });
    const dir = mkdtempSync(join(tmpdir(), `tp-ns-${venue}-details-`));
    const varFetch = (async () => json({}, 404)) as never;
    const session = createVariationalSession({ dir, fetcher: varFetch, now: () => now, log: () => {} });
    t.after(() => { session.stop(); rmSync(dir, { recursive: true, force: true }); });
    const build = (markets: Partial<Record<Venue, NativeVenueMarket>> | undefined) => createNativeSpreadDetails({
      fetchImpl: publicFetch as never, variationalFetch: varFetch, variationalSession: session, hyperliquidMarket: hlMarket,
      ...(markets ? { venueMarkets: markets } : {}),
      connectors: [bnConn, hlConn, sim],
      accounts: () => [{ venue: 'binance', environment: 'mainnet', accountId: bn.binding().accountId, accountMode: 'standard', credentialVersion: 1 }],
      now: () => now,
    });

    const good = venueMarket(() => now);
    const view = await build({ [venue]: good.market })({ symbol: 'btc', longVenue: 'binance', shortVenue: venue, quantity: '1' });
    assert.equal(view.symbol, 'BTCUSDT');
    const leg = view.short;
    assert.deepEqual([leg.venue, leg.bid, leg.ask, leg.markPrice, leg.indexPrice, leg.quoteTime], [venue, '59990', '59991', '60000.5', '60001', now - 250]);
    assert.equal(leg.quoteSource, `${name} REST L2`);
    // 卖出 1：0.5@59990 + 0.5@59980 → 均价 59985，盘口来自替身而不是模拟连接器的一档报价。
    assert.equal(leg.impacts.at(-1)!.label, '目标数量');
    assert.equal(leg.impacts.at(-1)!.sellVwap, '59985');
    assert.deepEqual([leg.funding.intervalHours, leg.funding.source, leg.funding.nextAt], [4, 'rest', now + HOUR]);
    close(leg.funding.rate8h, 0.0002);
    close(leg.funding.annualized, 0.0001 * 2190);
    assert.equal(leg.settleAsset, settleAsset);
    assert.equal(leg.bound, false, '没有登记该所账户时不读私有数据');
    assert.equal(view.pair.crossSettlement, settleAsset !== 'USDT');
    if (settleAsset === 'USDT') assert.match(view.pair.settlementNote, /两腿均以 USDT 结算/);
    else assert.ok(view.pair.settlementNote.includes(settleAsset), view.pair.settlementNote);
    assert.ok(good.calls.includes('book:BTCUSDT') && good.calls.includes('contract:BTCUSDT'));

    // 与 USDC 结算的 Hyperliquid 对手腿：USDT/USDG 算跨币结算，USDC 同币结算。
    const cross = await build({ [venue]: venueMarket(() => now).market })({ symbol: 'BTCUSDT', longVenue: venue, shortVenue: 'hyperliquid' });
    assert.equal(cross.long.settleAsset, settleAsset);
    assert.equal(cross.short.settleAsset, 'USDC');
    assert.equal(cross.pair.crossSettlement, settleAsset !== 'USDC');
    assert.match(cross.pair.settlementNote, /USDC/);

    // 资金费周期读不到：费率留空，不按 8 小时猜。
    const noInterval = await build({ [venue]: venueMarket(() => now, { fundingIntervalHours: null }).market })({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: venue });
    assert.equal(noInterval.short.markPrice, '60000.5');
    assert.notEqual(noInterval.short.funding.intervalHours, 8);
    assert.deepEqual([noInterval.short.funding.rate8h, noInterval.short.funding.annualized], [null, null]);
    assert.equal(noInterval.pair.funding.net8h, null);

    // 盘口与合约读取都失败：该腿降级并提示，另一腿照常。
    const broken = await build({ [venue]: venueMarket(() => now, {}, { book: true, contract: true }).market })({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: venue });
    assert.equal(broken.long.ask, '59996');
    assert.deepEqual([broken.short.bid, broken.short.ask, broken.short.markPrice, broken.short.funding.rate8h], [null, null, null, null]);
    assert.ok(broken.short.warnings.some(text => text.includes(`${name} 盘口读取失败`)), broken.short.warnings.join('；'));
    assert.ok(broken.short.warnings.some(text => text.includes(`${name} 标记价与资金费读取失败`)));
    assert.equal(broken.short.settleAsset, settleAsset);

    // 没有接该所行情：同样降级，不让整个详情失败。
    const absent = await build(undefined)({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: venue });
    assert.equal(absent.long.ask, '59996');
    assert.equal(absent.short.bid, null);
    assert.ok(absent.short.warnings.some(text => /行情读取未启用/.test(text)));
  });

  test(`资金费差：${name} 腿 4 小时周期折成 8 小时与年化；读不到时该腿为空`, async () => {
    const now = Date.UTC(2026, 11, 7, 3, 20);
    const publicFetch = async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol: u.searchParams.get('symbol'), lastFundingRate: '0.00005', nextFundingTime: now + HOUR });
      if (u.pathname === '/fapi/v1/fundingInfo') return json([]);
      return json({}, 404);
    };
    const read = (market: NativeVenueMarket | undefined) => createNativeSpreadFunding({
      fetchImpl: publicFetch as never, variationalFetch: (async () => json({}, 500)) as never,
      ...(market ? { venueMarkets: { [venue]: market } } : {}), now: () => now,
    });
    const [pair] = (await read(venueMarket(() => now, { fundingRate: '0.0003' }).market)({ pairs: `BTCUSDT:binance:${venue}` })).pairs;
    assert.deepEqual([pair!.short.intervalHours, pair!.short.source, pair!.short.nextAt], [4, 'rest', now + HOUR]);
    close(pair!.short.rate8h, 0.0006);
    close(pair!.short.annualized, 0.0003 * 2190);
    close(pair!.long.rate8h, 0.00005);
    close(pair!.net8h, 0.00055);
    assert.equal(pair!.direction, 'earn');

    const thrown = (await read(venueMarket(() => now, {}, { contract: true }).market)({ pairs: `BTCUSDT:binance:${venue}` })).pairs[0]!;
    assert.equal(thrown.short.rate8h, null);
    assert.equal(thrown.net8h, null);
    close(thrown.long.rate8h, 0.00005);
    const nullRate = (await read(venueMarket(() => now, { fundingRate: null }).market)({ pairs: `BTCUSDT:${venue}:binance` })).pairs[0]!;
    assert.equal(nullRate.long.rate8h, null);
    assert.equal(nullRate.net8h, null);
    const nullInterval = (await read(venueMarket(() => now, { fundingIntervalHours: null }).market)({ pairs: `BTCUSDT:${venue}:binance` })).pairs[0]!;
    assert.equal(nullInterval.long.rate8h, null, '周期读不到时不猜 8 小时');
    assert.equal((await read(undefined)({ pairs: `BTCUSDT:binance:${venue}` })).pairs[0]!.short.rate8h, null);
  });

  test(`HTTP ${name} 账户：登录保护、写请求须带会话头，保存与移除只回视图，账户正忙回 409`, async () => {
    const h = createHarness({ nativeSpread: true });
    const SECRET = 'S'.repeat(48);
    let configured = false, busy = false;
    const bodies: unknown[] = [];
    const view = () => ({ available: true, configured, status: configured ? 'ready' : 'missing', keyMasked: configured ? 'abcd…wxyz' : null, credentialVersion: configured ? 1 : 0, error: '' });
    const account = {
      view,
      update: async (body: unknown) => { bodies.push(body); if (busy) throw new ContractError(409, 'account_busy', `${name} 账户有未结束的任务`); configured = true; return view(); },
      remove: async (body: unknown) => { bodies.push(body); if (busy) throw new ContractError(409, 'account_busy', `${name} 账户有未结束的任务`); configured = false; return view(); },
    };
    const other = VENUES.find(item => item !== venue)!;
    const server = createExecutorServer({ executor: h.ex, accessToken: `ns-${venue}-token-1`, views: { nativeSpread: { venueAccounts: { [venue]: account } } } });
    try {
      assert.equal(h.ex.nativeConfigured(), true);
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const path = `/api/native-spread/${venue}-account`;
      assert.equal((await fetch(base + path)).status, 401);
      assert.equal((await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);
      assert.equal((await fetch(`${base}${path}/remove`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);
      const cookie = ((await fetch(`${base}/login?token=ns-${venue}-token-1`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
      assert.ok(cookie);
      const post = (target: string, body: unknown, headers: Record<string, string> = { 'x-pa-executor': '1', 'content-type': 'application/json' }) =>
        fetch(base + target, { method: 'POST', headers: { cookie, ...headers }, body: JSON.stringify(body) });

      assert.equal((await post(path, {}, { 'content-type': 'application/json' })).status, 403);
      assert.equal((await post(`${path}/remove`, {}, { 'content-type': 'application/json' })).status, 403);
      assert.equal(bodies.length, 0, '被拦下的请求没有到达处理函数');

      const before = await fetch(base + path, { headers: { cookie } });
      assert.equal(before.status, 200);
      assert.equal(before.headers.get('cache-control')?.includes('no-store'), true);
      assert.equal((await before.json() as { status: string }).status, 'missing');

      const saved = await post(path, { apiKey: 'abcd-key-wxyz', apiSecret: SECRET });
      assert.equal(saved.status, 200);
      const savedText = await saved.text();
      assert.equal(JSON.parse(savedText).status, 'ready');
      assert.equal(savedText.includes(SECRET), false, '应答不回显密钥');
      assert.deepEqual(bodies.at(-1), { apiKey: 'abcd-key-wxyz', apiSecret: SECRET });

      busy = true;
      const blocked = await post(`${path}/remove`, {});
      assert.equal(blocked.status, 409);
      const blockedBody = await blocked.json() as { error?: { code?: string }; code?: string };
      assert.equal(blockedBody.error?.code ?? blockedBody.code, 'account_busy');
      assert.equal((await post(path, { apiKey: 'abcd-key-wxyz', apiSecret: SECRET })).status, 409);
      busy = false;
      const removed = await post(`${path}/remove`, {});
      assert.equal(removed.status, 200);
      assert.equal((await removed.json() as { status: string }).status, 'missing');

      // 没有接入的另一所账户卡片：已登录也回 404，不落到别的处理函数。
      const count = bodies.length;
      const missingPath = `/api/native-spread/${other}-account`;
      const missingGet = await fetch(base + missingPath, { headers: { cookie } });
      assert.equal(missingGet.status, 404);
      assert.equal((await missingGet.json() as { code?: string; error?: { code?: string } }).code ?? 'not_found', 'not_found');
      assert.equal((await post(missingPath, {})).status, 404);
      assert.equal((await post(`${missingPath}/remove`, {})).status, 404);
      assert.equal(bodies.length, count);
      // 只读令牌读不到这个路由。
      assert.notEqual((await fetch(base + path, { headers: { authorization: 'Bearer tp-read-unknown' } })).status, 200);
    } finally {
      await new Promise(resolve => server.close(resolve));
      h.ex.close();
      h.dispose();
    }
  });

  test(`账户同步：${name} 账户按主网单向持仓登记，移除被拒时通知`, () => {
    const registered: AccountBinding[] = [];
    let unregisterResult = true, blocked = 0;
    const unregistered: string[] = [];
    const executor = {
      registerAccount: (binding: AccountBinding) => { registered.push(binding); },
      unregisterAccount: (target: string) => { unregistered.push(target); return unregisterResult; },
    } as never;
    syncNativeVenueAccount(executor, venue, { action: 'register', accountId: `${venue}-acct-1`, credentialVersion: 3 }, () => blocked++);
    assert.deepEqual(registered, [{ venue, environment: 'mainnet', accountId: `${venue}-acct-1`, accountMode: 'one-way', credentialVersion: 3 }]);
    syncNativeVenueAccount(executor, venue, { action: 'unregister' }, () => blocked++);
    assert.deepEqual([unregistered, blocked], [[venue], 0]);
    unregisterResult = false;
    syncNativeVenueAccount(executor, venue, { action: 'unregister' }, () => blocked++);
    assert.deepEqual([unregistered, blocked], [[venue, venue], 1]);
    assert.equal(registered.length, 1, '移除不会顺带重新登记');
  });
}

test('执行器：Aster 多 / Bitget 空 BTCUSDT 手动开平到终态，含 Aster 或 Bitget 的自动规则被受理', async () => {
  const h = createHarness({ nativeSpread: true });
  try {
    const now = () => h.clock.now;
    const aster = simulatedVenue('aster', now, { bid: '99010', ask: '99011' });
    const bitget = simulatedVenue('bitget', now, { bid: '99030', ask: '99031' });
    aster.openAccount('ASTER-SIM-1', { BTCUSDT: 'one-way' });
    bitget.openAccount('BITGET-SIM-1', { BTCUSDT: 'one-way' });
    h.ex.close();
    h.ex = createExecutor({ store: h.store, connectors: [h.binance, h.bybit, aster, bitget], now, nativeRules: createNativeRules });
    assert.equal(h.ex.acquire(), true);
    bindAccounts(h.ex);
    const ticket = { symbol: 'BTCUSDT', longVenue: 'aster', shortVenue: 'bitget', action: 'open', quantity: '0.01', slippageBps: 10 } as const;
    // 没登记账户时拒绝预览。
    await assert.rejects(h.ex.nativePreview(ticket, SESSION));
    h.ex.registerAccount({ venue: 'aster', environment: 'simulated', accountId: 'ASTER-SIM-1', accountMode: 'one-way', credentialVersion: 1 });
    h.ex.registerAccount({ venue: 'bitget', environment: 'simulated', accountId: 'BITGET-SIM-1', accountMode: 'one-way', credentialVersion: 1 });

    const plan = await h.ex.nativePreview(ticket, SESSION);
    assert.deepEqual(plan.legs.map(leg => [leg.venue, leg.orderSide, leg.quantity]), [['aster', 'buy', '0.01'], ['bitget', 'sell', '0.01']]);
    const job = await settle(h, h.ex.confirm({ previewId: plan.id, requestId: randomUUID(), confirmLive: true }, SESSION).job.id);
    assert.equal(job.status, 'completed', job.reason ?? '');
    assert.equal(job.market, 'native');
    assert.equal(aster.position('ASTER-SIM-1', 'BTCUSDT', 'long'), '0.01');
    assert.equal(bitget.position('BITGET-SIM-1', 'BTCUSDT', 'short'), '0.01');

    const closing = await h.ex.nativePreview({ ...ticket, action: 'close' }, SESSION);
    assert.deepEqual(closing.legs.map(leg => [leg.venue, leg.orderSide, leg.reduceOnly]), [['aster', 'sell', true], ['bitget', 'buy', true]]);
    assert.equal((await settle(h, h.ex.confirm({ previewId: closing.id, requestId: randomUUID(), confirmLive: true }, SESSION).job.id)).status, 'completed');
    assert.equal(aster.position('ASTER-SIM-1', 'BTCUSDT', 'long'), '0');
    assert.equal(bitget.position('BITGET-SIM-1', 'BTCUSDT', 'short'), '0');

    // 自动规则：Binance 多 / Bitget 空，价差未达阈值时不开仓。
    const setup = await h.ex.nativePreview({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bitget', action: 'open', quantity: '0.01', slippageBps: 10, automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' } }, SESSION);
    const start = { previewId: setup.id, requestId: randomUUID(), confirmLive: true as const };
    assert.equal(h.ex.startNative(start, SESSION).duplicate, false);
    assert.equal(h.ex.startNative(start, SESSION).duplicate, true);
    const rules = h.ex.nativeState().rules;
    assert.equal(rules.length, 1);
    await h.ex.tickNative();
    assert.equal(h.ex.nativeState().jobs.filter(item => item.action === 'open' && item.id !== job.id).length, 0, '价差不足时不开仓');
    // Bitget 买一高出 Binance 卖一 2%：规则触发开仓并完成，两所各持一腿。
    const binanceAsk = Number(h.binance.books.get('BTCUSDT')!.ask);
    bitget.setBook('BTCUSDT', { bid: String(Math.round(binanceAsk * 1.02)), ask: String(Math.round(binanceAsk * 1.02) + 1) });
    // 非 CEX 场所的 REST 盘口按节流间隔重读，变价要等下一次读取才进规则判断。
    for (let i = 0; i < 5 && !h.ex.nativeState().jobs.some(item => item.action === 'open' && item.id !== job.id); i++) { h.advance(2_000); await h.ex.tickNative(); }
    const ruleJob = h.ex.nativeState().jobs.find(item => item.action === 'open' && item.id !== job.id);
    assert.ok(ruleJob, '价差达到阈值后规则受理开仓');
    assert.equal((await settle(h, ruleJob.id)).status, 'completed');
    assert.equal(bitget.position('BITGET-SIM-1', 'BTCUSDT', 'short'), '0.01');
  } finally {
    h.ex.close();
    h.dispose();
  }
});

test('执行器：Gate(USDT) / Lighter RH(USDG) 与 Hyperliquid XYZ(USDC) 手动开平到终态', async () => {
  const h = createHarness({ nativeSpread: true });
  try {
    const now = () => h.clock.now;
    const gate = simulatedVenue('gate', now, { bid: '99010', ask: '99011' });
    const rh = simulatedVenue('rh-lighter', now, { bid: '99030', ask: '99031' });
    const hlXyz = simulatedVenue('hl-xyz', now, { bid: '140.1', ask: '140.2' }, 'NVDAUSDT');
    gate.listInstrument({ kind: 'linear-perpetual', symbol: 'NVDAUSDT', settleAsset: 'USDT', contractSize: '1', tickSize: '0.1', quantityStep: '0.01', minQuantity: '0.01', maxQuantity: '10000', maxMarketQuantity: '1000', minNotional: '5', catalogVersion: 'sim-gate-eq' }, { bid: '140.0', ask: '140.1' });
    gate.openAccount('GATE-SIM-1', { BTCUSDT: 'one-way', NVDAUSDT: 'one-way' });
    rh.openAccount('RH-SIM-1', { BTCUSDT: 'one-way' });
    hlXyz.openAccount('HLXYZ-SIM-1', { NVDAUSDT: 'one-way' });
    h.ex.close();
    h.ex = createExecutor({ store: h.store, connectors: [h.binance, h.bybit, gate, rh, hlXyz], now, nativeRules: createNativeRules });
    assert.equal(h.ex.acquire(), true);
    bindAccounts(h.ex);
    h.ex.registerAccount({ venue: 'gate', environment: 'simulated', accountId: 'GATE-SIM-1', accountMode: 'one-way', credentialVersion: 1 });
    h.ex.registerAccount({ venue: 'rh-lighter', environment: 'simulated', accountId: 'RH-SIM-1', accountMode: 'one-way', credentialVersion: 1 });
    h.ex.registerAccount({ venue: 'hl-xyz', environment: 'simulated', accountId: 'HLXYZ-SIM-1', accountMode: 'one-way', credentialVersion: 1 });

    // Gate(USDT) 多 / Lighter RH(USDG) 空 BTCUSDT
    const openBtc = await h.ex.nativePreview({ symbol: 'BTCUSDT', longVenue: 'gate', shortVenue: 'rh-lighter', action: 'open', quantity: '0.01', slippageBps: 10 }, SESSION);
    assert.equal((await settle(h, h.ex.confirm({ previewId: openBtc.id, requestId: randomUUID(), confirmLive: true }, SESSION).job.id)).status, 'completed');
    assert.equal(gate.position('GATE-SIM-1', 'BTCUSDT', 'long'), '0.01');
    assert.equal(rh.position('RH-SIM-1', 'BTCUSDT', 'short'), '0.01');
    const closeBtc = await h.ex.nativePreview({ symbol: 'BTCUSDT', longVenue: 'gate', shortVenue: 'rh-lighter', action: 'close', quantity: '0.01', slippageBps: 10 }, SESSION);
    assert.equal((await settle(h, h.ex.confirm({ previewId: closeBtc.id, requestId: randomUUID(), confirmLive: true }, SESSION).job.id)).status, 'completed');
    assert.equal(gate.position('GATE-SIM-1', 'BTCUSDT', 'long'), '0');
    assert.equal(rh.position('RH-SIM-1', 'BTCUSDT', 'short'), '0');

    // Gate(USDT) 多 / Hyperliquid XYZ(USDC) 空 NVDAUSDT
    const openEq = await h.ex.nativePreview({ symbol: 'NVDAUSDT', longVenue: 'gate', shortVenue: 'hl-xyz', action: 'open', quantity: '0.1', slippageBps: 10 }, SESSION);
    assert.equal((await settle(h, h.ex.confirm({ previewId: openEq.id, requestId: randomUUID(), confirmLive: true }, SESSION).job.id)).status, 'completed');
    assert.equal(gate.position('GATE-SIM-1', 'NVDAUSDT', 'long'), '0.1');
    assert.equal(hlXyz.position('HLXYZ-SIM-1', 'NVDAUSDT', 'short'), '0.1');
  } finally {
    h.ex.close();
    h.dispose();
  }
});

test('HTTP OKX 页面账户与主 CEX 托管视图：登录保护、托管态 409 拒绝覆盖', async () => {
  const h = createHarness({ nativeSpread: true });
  let configured = false;
  let managed = false;
  const okxView = () => ({
    available: true, configured: managed ? true : configured, status: (managed || configured) ? 'ready' : 'missing',
    managed, ...(managed ? { managedBy: 'oil' as const, oilDisabled: false } : {}),
    apiKeyMasked: !managed && configured ? 'okx1…9999' : null,
    userIdMasked: (managed || configured) ? '2026…8888' : null,
    accountMode: (managed || configured) ? 'cross' : null,
    savedAt: !managed && configured ? '2026-12-12T00:00:00.000Z' : null,
    credentialVersion: !managed && configured ? 1 : 0, warnings: [], versionUnsaved: false, error: '',
  });
  const okxAccount = {
    view: okxView,
    update: async () => {
      if (managed) throw new ContractError(409, 'okx_managed_by_oil', 'OKX 账户已由执行账户配置托管');
      configured = true;
      return okxView();
    },
    remove: async () => {
      if (managed) throw new ContractError(409, 'okx_managed_by_oil', 'OKX 账户已由执行账户配置托管');
      configured = false;
      return okxView();
    },
  };
  const cexAccounts = () => ({
    binance: { venue: 'binance', managedByOil: true, oilDisabled: false, active: true, accountIdMasked: 'bn12…7890', accountMode: 'standard' },
    bybit: { venue: 'bybit', managedByOil: false, oilDisabled: false, active: false, accountIdMasked: null, accountMode: null },
    okx: { venue: 'okx', managedByOil: managed, oilDisabled: false, active: managed, accountIdMasked: managed ? '2026…8888' : null, accountMode: managed ? 'cross' : null },
  });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'ns-okx-token-1',
    views: { nativeSpread: { venueAccounts: { okx: okxAccount }, cexAccounts } },
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    assert.equal((await fetch(`${base}/api/native-spread/okx-account`)).status, 401);
    assert.equal((await fetch(`${base}/api/native-spread/cex-accounts`)).status, 401);

    const cookie = ((await fetch(`${base}/login?token=ns-okx-token-1`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    const cexRes = await fetch(`${base}/api/native-spread/cex-accounts`, { headers: { cookie } });
    assert.equal(cexRes.status, 200);
    const cexBody = await cexRes.json() as { binance: { managedByOil: boolean }; bybit: { managedByOil: boolean } };
    assert.equal(cexBody.binance.managedByOil, true);
    assert.equal(cexBody.bybit.managedByOil, false);

    const saveRes = await fetch(`${base}/api/native-spread/okx-account`, {
      method: 'POST',
      headers: { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'okx123456789', apiSecret: 'secret123456', passphrase: 'My Pass 1234', accountMode: 'cross' }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal((await saveRes.json() as { configured: boolean }).configured, true);

    managed = true;
    const blocked = await fetch(`${base}/api/native-spread/okx-account`, {
      method: 'POST',
      headers: { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'okx123456789', apiSecret: 'secret123456', passphrase: 'My Pass 1234', accountMode: 'isolated' }),
    });
    assert.equal(blocked.status, 409);
    const blockedBody = await blocked.json() as { error?: { code?: string }; code?: string };
    assert.equal(blockedBody.error?.code ?? blockedBody.code, 'okx_managed_by_oil');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    h.ex.close();
    h.dispose();
  }
});
