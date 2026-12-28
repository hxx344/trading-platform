// 原生跨所里的 Hyperliquid 腿（docs/native-spread.md《Hyperliquid 场所》）：双边详情、资金费，以及账户卡片的三个路由。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createHyperliquidConnector } from '../src/live/hyperliquid.ts';
import { createHyperliquidMarket, createHyperliquidXyzVenueMarket } from '../src/live/hyperliquid-market.ts';
import { nativeVenueSymbol } from '../src/live/native-symbols.ts';
import { createVariationalSession } from '../src/monitor/variational-session.ts';
import { createNativeSpreadDetails } from '../src/native-spread/details.ts';
import { createNativeSpreadFunding } from '../src/native-spread/funding.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { openStore } from '../src/store.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import * as bn from './live-fake-binance.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const HOUR = 3_600_000;
const close = (actual: number | null, expected: number) => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-12, `${actual} ≠ ${expected}`);

function hyperliquid(now: () => number, overrides: { failBook?: boolean; failMeta?: boolean } = {}) {
  const calls: string[] = [];
  const universe: Record<string, { name: string; szDecimals: number; onlyIsolated?: boolean }[]> = {
    '': [{ name: 'BTC', szDecimals: 5 }, { name: 'KAITO', szDecimals: 0 }],
    io: [{ name: 'io:NVDA', szDecimals: 3, onlyIsolated: true }],
    xyz: [{ name: 'xyz:NVDA', szDecimals: 3, onlyIsolated: true }],
  };
  const fetchImpl = async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.hyperliquid.xyz/info');
    const body = JSON.parse(init.body as string) as Record<string, unknown>, dex = typeof body.dex === 'string' ? body.dex : '';
    calls.push(`${body.type}:${body.coin ?? dex}`);
    if (body.type === 'perpDexs') return json([null, { name: 'io' }, { name: 'xyz' }]);
    if (body.type === 'metaAndAssetCtxs') {
      if (overrides.failMeta) return json({}, 500);
      return json([{ universe: universe[dex], collateralToken: 0 }, universe[dex]!.map(row => ({ markPx: row.name === 'KAITO' ? '2.0505' : '130.15', oraclePx: row.name === 'KAITO' ? '2.05' : '130.1', funding: '0.0000125', openInterest: '5' }))]);
    }
    if (body.type === 'l2Book') {
      if (overrides.failBook) return json({}, 500);
      return json({ coin: body.coin, time: now() - 400, levels: [
        [{ px: '2.05', sz: '1000', n: 1 }, { px: '2.048', sz: '5000', n: 2 }, { px: '2.04', sz: '60000', n: 3 }],
        [{ px: '2.051', sz: '1000', n: 1 }, { px: '2.053', sz: '5000', n: 2 }, { px: '2.06', sz: '60000', n: 3 }],
      ] });
    }
    return json(null, 500);
  };
  return { calls, fetchImpl, market: createHyperliquidMarket({ fetchImpl, now }) };
}

test('原生合约名：Hyperliquid 的加密合约用标的本身，已核对的股票用 io 盘合约名', () => {
  assert.equal(nativeVenueSymbol('hyperliquid', 'KAITO'), 'KAITO');
  assert.equal(nativeVenueSymbol('hyperliquid', 'NVDA'), 'io:NVDA');
});

test('跨所详情：Hyperliquid 腿按 L2 盘口算深度与滑点，标记价、预言机价与每小时资金费取自合约上下文，按 USDC 结算', async t => {
  const now = Date.UTC(2026, 11, 7, 3, 20);
  const publicFetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/fapi/v1/depth') return json({ E: now - 500, bids: [['1.999', '1000'], ['1.997', '5000'], ['1.990', '60000']], asks: [['2.000', '1000'], ['2.002', '5000'], ['2.010', '60000']] });
    if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol: u.searchParams.get('symbol'), markPrice: '2.000', indexPrice: '1.9995', lastFundingRate: '0.00004', nextFundingTime: now + 2 * HOUR, time: now });
    if (u.pathname === '/fapi/v1/fundingInfo') return json([{ symbol: 'KAITOUSDT', fundingIntervalHours: 4 }]);
    return json({}, 404);
  };
  const fakeBn = new bn.FakeBinance();
  fakeBn.info = [bn.symbolInfo({ symbol: 'KAITOUSDT', baseAsset: 'KAITO', contractType: 'PERPETUAL' })];
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-hl-details-'));
  t.after(() => { session.stop(); rmSync(dir, { recursive: true, force: true }); });
  const varFetch = (async () => json({}, 404)) as never;
  const session = createVariationalSession({ dir, fetcher: varFetch, now: () => now, log: () => {} });
  const build = (hl: ReturnType<typeof hyperliquid>) => createNativeSpreadDetails({
    fetchImpl: publicFetch as never, variationalFetch: varFetch, variationalSession: session, hyperliquidMarket: hl.market,
    connectors: [bnConn, createHyperliquidConnector({ credentials: () => null, market: hl.market, fetchImpl: hl.fetchImpl, now: () => now })],
    accounts: () => [{ venue: 'binance', environment: 'mainnet', accountId: bn.binding().accountId, accountMode: 'standard', credentialVersion: 1 }],
    now: () => now,
  });

  const hl = hyperliquid(() => now);
  const view = await build(hl)({ symbol: 'kaito', longVenue: 'binance', shortVenue: 'hyperliquid', quantity: '2000' });
  assert.equal(view.symbol, 'KAITOUSDT');
  const short = view.short;
  assert.deepEqual([short.venue, short.depthKind, short.bid, short.ask, short.markPrice, short.indexPrice, short.quoteTime], ['hyperliquid', 'clob', '2.05', '2.051', '2.0505', '2.05', now - 400]);
  assert.equal(short.quoteSource, 'Hyperliquid REST L2');
  // 卖出 2000：1000@2.05 + 1000@2.048 → 均价 2.049。
  assert.equal(short.impacts.at(-1)!.label, '目标数量');
  assert.equal(short.impacts.at(-1)!.sellVwap, '2.049');
  assert.deepEqual([short.funding.intervalHours, short.funding.source, short.funding.nextAt], [1, 'rest', Date.UTC(2026, 11, 7, 4)]);
  close(short.funding.rate8h, 0.0001);
  close(short.funding.annualized, 0.0000125 * 24 * 365);
  assert.equal(short.bound, false, '没有配置账户时不读私有数据');
  assert.equal(view.pair.crossSettlement, true);
  assert.match(view.pair.settlementNote, /USDC/);
  assert.equal(view.pair.funding.direction, 'earn');
  assert.ok(hl.calls.includes('l2Book:KAITO'));

  // Hyperliquid 股票合约走 io 盘并提示只支持逐仓。
  const equity = await build(hyperliquid(() => now))({ symbol: 'NVDAUSDT', longVenue: 'hyperliquid', shortVenue: 'binance' });
  assert.deepEqual([equity.long.venue, equity.long.markPrice, equity.long.bid], ['hyperliquid', '130.15', '2.05']);
  assert.ok(equity.long.warnings.some(text => /只支持逐仓/.test(text)));
  assert.equal(equity.pair.crossSettlement, true);

  // 盘口或合约上下文读不到：该腿降级并给出提示，另一腿照常。
  const broken = await build(hyperliquid(() => now, { failBook: true, failMeta: true }))({ symbol: 'KAITOUSDT', longVenue: 'binance', shortVenue: 'hyperliquid' });
  assert.equal(broken.long.ask, '2');
  assert.deepEqual([broken.short.bid, broken.short.ask, broken.short.markPrice, broken.short.funding.rate8h], [null, null, null, null]);
  assert.ok(broken.short.warnings.some(text => /Hyperliquid 盘口读取失败/.test(text)));
  assert.ok(broken.short.warnings.some(text => /标记价与资金费读取失败/.test(text)));
});

test('资金费差：Hyperliquid 腿每小时结算，费率折成 8 小时与年化；读不到时该腿为空', async () => {
  const now = Date.UTC(2026, 11, 7, 3, 20);
  const publicFetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol: u.searchParams.get('symbol'), lastFundingRate: '0.0001', nextFundingTime: now + HOUR });
    if (u.pathname === '/fapi/v1/fundingInfo') return json([{ symbol: 'KAITOUSDT', fundingIntervalHours: 4 }]);
    return json({}, 404);
  };
  const hl = hyperliquid(() => now);
  const read = createNativeSpreadFunding({ fetchImpl: publicFetch as never, variationalFetch: (async () => json({}, 500)) as never, hyperliquidMarket: hl.market, now: () => now });
  const [pair] = (await read({ pairs: 'KAITOUSDT:binance:hyperliquid' })).pairs;
  assert.deepEqual([pair!.short.intervalHours, pair!.short.source, pair!.short.nextAt], [1, 'rest', Date.UTC(2026, 11, 7, 4)]);
  close(pair!.short.rate8h, 0.0001);
  close(pair!.long.rate8h, 0.0002);
  close(pair!.net8h, -0.0001);
  assert.equal(pair!.direction, 'pay');

  const failing = createNativeSpreadFunding({ fetchImpl: publicFetch as never, variationalFetch: (async () => json({}, 500)) as never, hyperliquidMarket: hyperliquid(() => now, { failMeta: true }).market, now: () => now });
  const [missing] = (await failing({ pairs: 'KAITOUSDT:binance:hyperliquid' })).pairs;
  assert.equal(missing!.short.rate8h, null);
  assert.equal(missing!.net8h, null);
  // 没有接 Hyperliquid 行情时同样为空，不报错。
  const absent = createNativeSpreadFunding({ fetchImpl: publicFetch as never, variationalFetch: (async () => json({}, 500)) as never, now: () => now });
  assert.equal((await absent({ pairs: 'KAITOUSDT:binance:hyperliquid' })).pairs[0]!.short.rate8h, null);
});

for (const venue of ['hyperliquid', 'hl-xyz'] as const) {
  test(venue + ' 资金费以共享快照时间为准，跨整点不复用上期费率', async () => {
    const hour = Date.UTC(2026, 11, 7, 8);
    let now = hour - 4_000;
    const { market } = hyperliquid(() => now);
    const xyz = createHyperliquidXyzVenueMarket(market, () => now);
    await (venue === 'hl-xyz' ? xyz : market).contract('NVDAUSDT', new AbortController().signal);
    const read = createNativeSpreadFunding({ fetchImpl: async () => json({}, 500),
      variationalFetch: async () => json({}, 500), hyperliquidMarket: market, venueMarkets: { 'hl-xyz': xyz }, now: () => now });
    const leg = async () => (await read({ pairs: 'NVDAUSDT:' + venue + ':binance' })).pairs[0]!.long;
    now = hour + 2_000;
    assert.equal((await leg()).rate, null);
    now = hour + 32_000;
    await (venue === 'hl-xyz' ? xyz : market).contract('NVDAUSDT', new AbortController().signal, 0);
    now += 10_000;
    const fresh = await leg();
    close(fresh.rate, 0.0000125);
    assert.equal(fresh.nextAt, hour + HOUR);
    assert.equal(fresh.validUntil, hour + 32_000 + 120_000);
  });
}

test('HTTP Hyperliquid 账户：登录保护、写请求须带会话头，保存与移除只回视图，账户正忙回 409', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-hl-http-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  const now = Date.UTC(2026, 11, 7, 3, 20);
  const fakeBn = new bn.FakeBinance();
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const hlConn = createHyperliquidConnector({ credentials: () => null, fetchImpl: hyperliquid(() => now).fetchImpl, now: () => now });
  const ex = createExecutor({ store, environment: 'mainnet', nativeRules: createNativeRules, connectors: [bnConn, hlConn], now: () => now });
  ex.acquire();
  ex.registerAccount(bn.binding());
  const SECRET = `0x${'11'.repeat(32)}`;
  let configured = false, busy = false;
  const bodies: unknown[] = [];
  const view = () => ({ available: true, configured, status: configured ? 'ready' : 'missing', addressMasked: configured ? '0xabab…abab' : null, masterMasked: null, agentMasked: null, validUntil: null, updatedAt: null, credentialVersion: configured ? 1 : 0, error: '' });
  const server = createExecutorServer({
    executor: ex, accessToken: 'ns-hl-token-1',
    views: { nativeSpread: { hlAccount: {
      view,
      update: async body => { bodies.push(body); if (busy) throw new ContractError(409, 'account_busy', 'Hyperliquid 账户有未结束的任务'); configured = true; return view(); },
      remove: async body => { bodies.push(body); if (busy) throw new ContractError(409, 'account_busy', 'Hyperliquid 账户有未结束的任务'); configured = false; return view(); },
    } } },
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const path = '/api/native-spread/hl-account';
    assert.equal((await fetch(base + path)).status, 401);
    assert.equal((await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);
    assert.equal((await fetch(`${base}${path}/remove`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}' })).status, 401);
    const cookie = ((await fetch(`${base}/login?token=ns-hl-token-1`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    const post = (target: string, body: unknown, headers: Record<string, string> = { 'x-pa-executor': '1', 'content-type': 'application/json' }) =>
      fetch(base + target, { method: 'POST', headers: { cookie, ...headers }, body: JSON.stringify(body) });

    assert.equal((await post(path, {}, { 'content-type': 'application/json' })).status, 403);
    assert.equal((await post(`${path}/remove`, {}, { 'content-type': 'application/json' })).status, 403);
    assert.equal(bodies.length, 0, '被拦下的请求没有到达处理函数');

    const before = await fetch(base + path, { headers: { cookie } });
    assert.equal(before.status, 200);
    assert.equal(before.headers.get('cache-control')?.includes('no-store'), true);
    assert.equal((await before.json() as { status: string }).status, 'missing');

    const saved = await post(path, { address: `0x${'ab'.repeat(20)}`, privateKey: SECRET });
    assert.equal(saved.status, 200);
    const savedText = await saved.text();
    assert.equal(JSON.parse(savedText).status, 'ready');
    assert.equal(savedText.includes(SECRET.slice(2)), false, '应答不回显私钥');

    busy = true;
    const blocked = await post(`${path}/remove`, {});
    assert.equal(blocked.status, 409);
    const blockedBody = await blocked.json() as { error?: { code?: string }; code?: string };
    assert.equal(blockedBody.error?.code ?? blockedBody.code, 'account_busy');
    assert.equal((await post(path, { address: `0x${'ab'.repeat(20)}`, privateKey: SECRET })).status, 409);
    busy = false;
    const removed = await post(`${path}/remove`, {});
    assert.equal(removed.status, 200);
    assert.equal((await removed.json() as { status: string }).status, 'missing');
    // 只读令牌读不到这个路由。
    assert.notEqual((await fetch(base + path, { headers: { authorization: 'Bearer tp-read-unknown' } })).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
