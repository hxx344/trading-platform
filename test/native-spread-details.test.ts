import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createOkxConnector } from '../src/live/okx.ts';
import { createVariationalConnector } from '../src/live/variational.ts';
import { createVariationalSession } from '../src/monitor/variational-session.ts';
import { createNativeSpreadDetails } from '../src/native-spread/details.ts';
import { createExecutorServer } from '../src/http.ts';
import { createExecutor } from '../src/executor.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import * as bn from './live-fake-binance.ts';
import * as ok from './live-fake-okx.ts';
import { fakeVariationalToken } from './monitor-fake.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('跨所详情：计算 Binance L2 深度与滑点、Var OLP 三档、公开 /funding/v2 不带 cookie 与跨币结算提示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-details-'));
  const now = Date.UTC(2026, 11, 2, 6, 0, 0);
  const addr = '0x1234567890abcdef1234567890abcdef12345678';
  const token = fakeVariationalToken(now + 3_600_000, 'd1', addr);
  const seenVarCookies: { path: string; cookie: string | null }[] = [];
  let lastIndicativeReqQty: string | null = null;

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const headers = new Headers(init.headers);
    seenVarCookies.push({ path: u.pathname, cookie: headers.get('cookie') });
    if (u.pathname === '/api/me') return json({ token, address: addr });
    if (u.pathname === '/api/funding/v2') {
      assert.equal(headers.get('cookie'), null, '公开 /funding/v2 绝对禁止携带 Cookie (L207)');
      return json({ underlying: 'KAITO', predicted_funding_rate: '0.1752', funding_interval_s: 3600, next_funding_time: now + 1800_000 });
    }
    if (u.pathname === '/api/quotes/indicative') {
      const body = JSON.parse(String(init.body ?? '{}')) as { qty: string };
      lastIndicativeReqQty = body.qty;
      return json({
        quote_id: 'q-ind-1',
        instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: 3600 },
        qty: body.qty,
        bid: '2.05',
        ask: '2.052',
        mark_price: '2.051',
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: '1', max_qty: '50000', min_qty_tick: '1' }, ask: { min_qty: '1', max_qty: '50000', min_qty_tick: '1' } },
      });
    }
    if (u.pathname === '/api/positions') {
      return json([{ position_info: { instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: '-25' } }]);
    }
    if (u.pathname === '/api/orders/v2') return json([]);
    return json({}, 404);
  };

  const publicFetch = async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') {
      // 1000 KAITO @ 2.000 ($2k), 5000 KAITO @ 2.002 ($10k), 50000 KAITO @ 2.010 ($100.5k)
      return json({
        E: now - 500,
        bids: [['1.999', '1000'], ['1.997', '5000'], ['1.990', '60000']],
        asks: [['2.000', '1000'], ['2.002', '5000'], ['2.010', '60000']],
      });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') {
      return json({ symbol: 'KAITOUSDT', markPrice: '2.000', indexPrice: '1.9995', lastFundingRate: '0.00004', nextFundingTime: now + 7200_000, time: now });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') {
      return json([{ symbol: 'KAITOUSDT', fundingIntervalHours: 4 }]);
    }
    if (u.hostname.includes('variational.io') && u.pathname === '/metadata/v2/stats') {
      return json({
        listings: [{
          ticker: 'KAITO-PERP', contract_type: 'perpetual', name: 'Kaito', mark_price: '2.051',
          volume_24h: '1250000', open_interest: { long_open_interest: '150000', short_open_interest: '140000' },
          funding: { interval_seconds: 3600, next: { annualized_rate: '0.1752' } },
          quotes: { updated_at: new Date(now).toISOString(), base: { bid: '2.049', ask: '2.053' }, size_1k: { bid: '2.048', ask: '2.054' }, size_100k: { bid: '2.040', ask: '2.062' } },
        }],
      });
    }
    return json({}, 404);
  };

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  const fakeBn = new bn.FakeBinance();
  fakeBn.info = [bn.symbolInfo({ symbol: 'KAITOUSDT', baseAsset: 'KAITO', contractType: 'PERPETUAL' })];
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch: publicFetch as never, now: () => now });
  const readDetails = createNativeSpreadDetails({
    fetchImpl: publicFetch as never,
    variationalFetch: varFetch as never,
    variationalSession: session,
    connectors: [bnConn, varConn],
    accounts: () => [
      { venue: 'binance', environment: 'mainnet', accountId: bn.binding().accountId, accountMode: 'standard', credentialVersion: 1 },
      ...(session.tradingCredentials()?.address ? [{ venue: 'variational' as const, environment: 'mainnet' as const, accountId: session.tradingCredentials()!.address!, accountMode: 'one-way' as const, credentialVersion: 1 }] : []),
    ],
    now: () => now,
  });

  try {
    // Unauthenticated Variational: still loads public OLP 3 tiers + cookie-free funding/v2 (predicted_funding_rate) + CEX L2 depth
    const unauth = await readDetails({ symbol: 'kaito', longVenue: 'binance', shortVenue: 'variational', quantity: '2000' });
    assert.equal(unauth.symbol, 'KAITOUSDT');
    assert.equal(unauth.short.funding.source, 'rest');
    assert.equal(unauth.short.funding.annualized, 0.1752);
    assert.equal(unauth.short.funding.nextAt, now + 1800_000);
    assert.equal(unauth.long.depthKind, 'clob');
    assert.equal(unauth.long.ask, '2');
    assert.equal(unauth.long.funding.intervalHours, 4);
    assert.equal(unauth.long.impacts.length, 4);
    assert.equal(unauth.long.impacts[3]!.label, '目标数量');
    // Buying 2000 KAITO: 1000@2.000 + 1000@2.002 => vwap = 2.001, impact = 5 bp
    assert.equal(unauth.long.impacts[3]!.buyVwap, '2.001');
    assert.equal(unauth.long.impacts[3]!.buyImpactBps, 5);
    assert.equal(unauth.short.depthKind, 'olp_tiers');
    assert.equal(unauth.short.olpTiers?.length, 3);
    assert.equal(unauth.short.authRequired, true);
    assert.equal(unauth.short.indicative, null);
    assert.equal(unauth.pair.crossSettlement, true);
    assert.match(unauth.pair.settlementNote, /USDC/);

    // Authenticated Variational: includes indicative bid/ask + short position -25 => short 25 + execOpenSpread
    await session.update({ token, revision: 0 });
    const auth = await readDetails({ symbol: 'KAITOUSDT', longVenue: 'binance', shortVenue: 'variational', quantity: '2000' });
    assert.equal(auth.short.bound, true);
    assert.equal(auth.short.indicative?.bid, '2.05');
    assert.deepEqual(auth.short.position, { side: 'short', quantity: '25' });
    // Exec long buy VWAP 2.001 vs short Var indicative bid 2.05 => (2.05 - 2.001) / 2.001 * 100
    assert.ok(Number(auth.pair.execOpenSpreadPct) > 2.4 && Number(auth.pair.execOpenSpreadPct) < 2.5);
    assert.equal(auth.pair.funding.direction, 'earn');
    assert.equal(seenVarCookies.filter(x => x.path === '/api/funding/v2').every(x => x.cookie === null), true);

    // Without explicit targetQty, indicative.qty must match probeQty passed to /api/quotes/indicative (P2-4)
    const defaultSize = await readDetails({ symbol: 'KAITOUSDT', longVenue: 'binance', shortVenue: 'variational' });
    assert.equal(defaultSize.short.indicative?.qty, lastIndicativeReqQty);
    assert.equal(defaultSize.short.indicative?.qty, '100');
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('跨所详情：OKX 盘口按 ctVal 精确换算基础币深度，缺少合约面值时降级不误算 (L208)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-okx-'));
  const now = Date.UTC(2026, 11, 2, 6, 0, 0);
  let hideMeta = false;
  let badOkxState = false;
  let failOkxDepth = false;
  const publicFetch = async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/instruments') {
      if (hideMeta) return json({ code: '51001', data: [] });
      return json({ code: '0', data: [{ instId: 'BTC-USDT-SWAP', instType: 'SWAP', ctType: 'linear', settleCcy: badOkxState ? 'USDC' : 'USDT', state: badOkxState ? 'suspend' : 'live', expTime: '', ctValCcy: 'BTC', ctVal: '0.01', ctMult: '1', lotSz: '1', minSz: '1', tickSz: '0.1', maxMktSz: '10000' }] });
    }
    if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/market/books') {
      if (failOkxDepth) return json({}, 503);
      return json({ code: '0', data: [{ ts: String(now), bids: [['99000', '50']], asks: [['99010', '100']] }] });
    }
    if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/funding-rate') {
      return json({ code: '0', data: [{ instId: 'BTC-USDT-SWAP', fundingRate: '0.0001', fundingTime: String(now + 3600_000), nextFundingTime: String(now + 32400_000) }] });
    }
    if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/mark-price') {
      return json({ code: '0', data: [{ instId: 'BTC-USDT-SWAP', markPx: '99005', ts: String(now) }] });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') {
      return json({ E: now, bids: [['99005', '2']], asks: [['99015', '2']] });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') {
      return json({ symbol: 'BTCUSDT', markPrice: '99010', lastFundingRate: '0.0001', nextFundingTime: now + 3600_000, time: now });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') return json([]);
    return json({}, 404);
  };

  const session = createVariationalSession({ dir, fetcher: (async () => json({}, 404)) as never, now: () => now, log: () => {} });
  const fakeOkx = new ok.FakeOkx();
  fakeOkx.instruments = [ok.instrumentRow('BTC-USDT-SWAP', { ctValCcy: 'BTC', ctVal: '0.01' })];
  const okxConn = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: fakeOkx.fetch, now: () => now });
  const readDetails = createNativeSpreadDetails({
    fetchImpl: publicFetch as never,
    variationalFetch: (async () => json({}, 404)) as never,
    variationalSession: session,
    connectors: [okxConn],
    accounts: () => [],
    now: () => now,
  });

  try {
    const res = await readDetails({ symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    // 50 contracts * 0.01 BTC/contract = 0.5 BTC, 0.5 * 99000 = 49500 USDT; nextAt uses fundingTime (P2-5)
    assert.equal(res.long.spec.contractSize, '0.01');
    assert.equal(res.long.funding.nextAt, now + 3_600_000);
    assert.equal(res.long.topBids[0]?.quantity, '0.5');
    assert.equal(res.long.topBids[0]?.notionalUsd, '49500');
    assert.equal(res.long.topAsks[0]?.quantity, '1');

    // Non-live / non-USDT OKX metadata rejected by okxInstrumentMeta (P2-6) & L2 failure degrades gracefully
    badOkxState = true;
    const noConnDetails = createNativeSpreadDetails({
      fetchImpl: publicFetch as never,
      variationalFetch: (async () => json({}, 404)) as never,
      variationalSession: session,
      connectors: [],
      accounts: () => [],
      now: () => now,
    });
    const suspended = await noConnDetails({ symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    assert.equal(suspended.long.topBids.length, 0);
    assert.ok(suspended.long.warnings.some(w => /面值未确认/.test(w)));

    badOkxState = false;
    hideMeta = true;
    const degraded = await noConnDetails({ symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    assert.equal(degraded.long.topBids.length, 0);
    assert.ok(degraded.long.warnings.some(w => /面值未确认/.test(w)));
    assert.equal(degraded.short.topBids.length, 1);

    hideMeta = false;
    failOkxDepth = true;
    const depthFailed = await readDetails({ symbol: 'BTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    assert.equal(depthFailed.long.topBids.length, 0);
    assert.ok(depthFailed.long.warnings.some(w => /深度读取失败/.test(w)));
    for (const blocked of ['1000PEPEUSDT', 'LUNAUSDT', 'USDTUSDT']) {
      await assert.rejects(noConnDetails({ symbol: blocked, longVenue: 'okx', shortVenue: 'binance' }), /1:1 加密线性永续/);
    }
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 原生 Var 会话管理：未登录 401、缺请求头 403、锁定账户切换 409、移除立即注销与详情接口', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-http-'));
  let now = Date.UTC(2026, 11, 2, 7, 0, 0);
  const addrA = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const addrB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const tokenA = fakeVariationalToken(now + 3_600_000, 'a', addrA);
  const tokenB = fakeVariationalToken(now + 3_600_000, 'b', addrB);
  let activeAddr = addrA;

  const varFetch = async (url: string) => {
    const p = new URL(url).pathname;
    if (p === '/api/me') return json({ token: activeAddr === addrA ? tokenA : tokenB, address: activeAddr });
    if (p === '/api/funding/v2') return json({ underlying: 'BTC', funding_rate: '0.00001', funding_interval_s: 3600 });
    return json({}, 404);
  };
  const publicFetch = async (url: string) => {
    const p = new URL(url).pathname;
    if (p.includes('stats')) return json({ listings: [{ ticker: 'BTC-PERP', contract_type: 'perpetual', name: 'Bitcoin', mark_price: '99000', funding: { interval_seconds: 3600, next: { annualized_rate: '0.08' } }, quotes: { updated_at: new Date(now).toISOString(), base: { bid: '98995', ask: '99005' } } }] });
    if (p.includes('depth')) return json({ E: now, bids: [['98990', '1']], asks: [['99000', '1']] });
    if (p.includes('premiumIndex')) return json({ symbol: 'BTCUSDT', markPrice: '98995', lastFundingRate: '0.0001', nextFundingTime: now + 3600_000, time: now });
    if (p.includes('fundingInfo')) return json([]);
    return json({}, 404);
  };

  const store = openStore(join(dir, 'executor.sqlite'));
  let exRef: ReturnType<typeof createExecutor> | null = null;
  const session = createVariationalSession({
    dir,
    fetcher: varFetch as never,
    now: () => now,
    log: () => {},
    beforeSave: next => {
      if (!exRef) return;
      const row = store.db.prepare('SELECT account_key, account_id FROM accounts WHERE venue = ? AND environment = ?').get('variational', 'mainnet') as { account_key: string; account_id: string } | undefined;
      if (row && (!next || row.account_id !== next)) {
        const busy = !!store.db.prepare('SELECT 1 FROM locks WHERE substr(resource, 1, ?) = ? LIMIT 1').get(row.account_key.length + 1, `${row.account_key}:`);
        if (busy) throw new ContractError(409, 'account_busy', '账户占用');
      }
    },
    onChange: () => {
      const creds = session.tradingCredentials();
      if (!exRef) return;
      if (!creds) { exRef.unregisterAccount('variational'); return; }
      if (creds.address) exRef.registerAccount({ venue: 'variational', environment: 'mainnet', accountId: creds.address, accountMode: 'one-way', credentialVersion: creds.credentialVersion });
    },
  });
  const { binance, aster, asterTrading } = createSimulatedVenues(() => now);
  const liveAster = <T extends { capabilities: { transport: string } }>(c: T): T => Object.assign(Object.create(Object.getPrototypeOf(c)), c, { capabilities: { ...c.capabilities, transport: 'live' as const } });
  const asterLive = liveAster(aster), asterTradingLive = liveAster(asterTrading);
  const fakeBn = new bn.FakeBinance();
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch: publicFetch as never, now: () => now });
  const ex = createExecutor({ store, environment: 'mainnet', nativeSpreads: true, connectors: [bnConn, varConn], transfers: asterLive, adl: asterTradingLive, positions: asterTradingLive, now: () => now });
  exRef = ex;
  ex.acquire();
  ex.registerAccount(bn.binding());

  const detailsFn = createNativeSpreadDetails({
    fetchImpl: publicFetch as never,
    variationalFetch: varFetch as never,
    variationalSession: session,
    connectors: [binance, varConn],
    accounts: () => [],
    now: () => now,
  });

  const server = createExecutorServer({
    executor: ex,
    accessToken: 'ns-http-token-1',
    views: {
      nativeSpread: {
        varSession: {
          view: () => session.tradingView(),
          update: async body => { await session.update(body); return session.tradingView(); },
          refreshNow: async body => {
            const r = await session.refreshNow(body);
            return { ...session.tradingView(), rotated: r.rotated };
          },
          remove: body => session.remove(body),
        },
        symbols: () => ({ symbols: ['BTCUSDT', 'KAITOUSDT'], core: ['BTCUSDT'], source: 'var-screener' }),
        details: (input, sig) => detailsFn(input, sig),
      },
    },
  });

  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    assert.equal((await fetch(`${base}/api/native-spread/var-session`)).status, 401);
    assert.equal((await fetch(`${base}/api/native-spread/details?symbol=BTCUSDT&longVenue=binance&shortVenue=variational`)).status, 401);

    const loginRes = await fetch(`${base}/login?token=ns-http-token-1`, { redirect: 'manual' });
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const post = (path: string, body: unknown, hdrs: Record<string, string> = { 'x-pa-executor': '1', 'content-type': 'application/json' }) =>
      fetch(`${base}${path}`, { method: 'POST', headers: { cookie, ...hdrs }, body: JSON.stringify(body) });

    assert.equal((await post('/api/native-spread/var-session', {}, { 'content-type': 'application/json' })).status, 403);
    assert.equal((await post('/api/native-spread/var-session/remove', {}, { 'content-type': 'application/json' })).status, 403);

    const saved = await (await post('/api/native-spread/var-session', { token: tokenA, revision: 0 })).json() as { configured: boolean; revision: number; addressMasked: string };
    assert.equal(saved.configured, true);
    assert.match(saved.addressMasked, /^0xaaaa.*aaaa$/i);

    const syms = await (await fetch(`${base}/api/native-spread/symbols`, { headers: { cookie } })).json() as { symbols: string[] };
    assert.deepEqual(syms.symbols, ['BTCUSDT', 'KAITOUSDT']);

    const detailsRes = await fetch(`${base}/api/native-spread/details?symbol=BTCUSDT&longVenue=binance&shortVenue=variational`, { headers: { cookie } });
    assert.equal(detailsRes.status, 200);
    const detailJson = await detailsRes.json() as { pair: { crossSettlement: boolean }; short: { venue: string; authRequired: boolean; indicative: unknown; olpTiers: unknown[]; warnings: string[] } };
    assert.equal(detailJson.short.venue, 'variational');
    assert.equal(detailJson.pair.crossSettlement, true);
    // Var indicative fails cleanly -> still renders 3 public OLP tiers + warning
    assert.equal(detailJson.short.indicative, null);
    assert.equal(detailJson.short.olpTiers.length, 1);
    assert.ok(detailJson.short.warnings.some(w => /实时询价失败/.test(w)));

    // Negative HTTP validation for /api/native-spread/details
    for (const badQuery of [
      '',
      'symbol=BTCUSDT&longVenue=binance',
      'symbol=BTCUSDT&longVenue=binance&shortVenue=binance',
      'symbol=LUNAUSDT&longVenue=binance&shortVenue=bybit',
      'symbol=USDTUSDT&longVenue=binance&shortVenue=bybit',
      'symbol=CLUSDT&longVenue=binance&shortVenue=bybit',
      'symbol=BTCUSDT&longVenue=binance&shortVenue=bybit&quantity=0',
      'symbol=BTCUSDT&longVenue=binance&shortVenue=bybit&quantity=-1',
      'symbol=BTCUSDT&longVenue=binance&shortVenue=bybit&quantity=abc',
      'symbol=BTCUSDT&symbol=ETHUSDT&longVenue=binance&shortVenue=bybit',
    ]) {
      const badRes = await fetch(`${base}/api/native-spread/details${badQuery ? `?${badQuery}` : ''}`, { headers: { cookie } });
      assert.equal(badRes.status, 400, badQuery || '<empty>');
    }

    // Negative /remove cases: invalid revision shape (400) & version conflict (409)
    assert.equal((await post('/api/native-spread/var-session/remove', { revision: -1 })).status, 400);
    assert.equal((await post('/api/native-spread/var-session/remove', { revision: 99 })).status, 409);

    // Simulate active lock on addrA -> switching to addrB blocked before file overwrite
    const lockJobId = randomUUID();
    store.db.prepare("INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, 'running', 0, 1, ?, ?, '{}')").run(lockJobId, now, now);
    store.db.prepare('INSERT INTO locks(resource, job_id) VALUES (?, ?)').run(`variational:mainnet:${addrA}:BTCUSDT`, lockJobId);
    now += 4_000;
    activeAddr = addrB;
    const blocked = await post('/api/native-spread/var-session', { token: tokenB, revision: saved.revision });
    assert.equal(blocked.status, 409);
    assert.equal(session.tradingCredentials()?.address, addrA);

    // Clear lock -> remove succeeds and clears credentials immediately (L207)
    store.db.prepare('DELETE FROM locks').run();
    const removed = await (await post('/api/native-spread/var-session/remove', { revision: saved.revision })).json() as { configured: boolean; status: string };
    assert.equal(removed.configured, false);
    assert.equal(removed.status, 'missing');
    assert.equal(session.tradingCredentials(), null);
  } finally {
    await new Promise(resolve => server.close(resolve));
    session.stop();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 原生跨所未启用时 /api/native-spread/details 与 /symbols 返回 404', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-off-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  const ex = createExecutor({ store, environment: 'simulated', nativeSpreads: false, connectors: [] });
  const server = createExecutorServer({ executor: ex, accessToken: 'ns-off-token-1' });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = ((await fetch(`${base}/login?token=ns-off-token-1`, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]!;
    assert.equal((await fetch(`${base}/api/native-spread/details?symbol=BTCUSDT&longVenue=binance&shortVenue=bybit`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${base}/api/native-spread/symbols`, { headers: { cookie } })).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('跨所详情：Variational 28800s/14400s 资金费换算与 stats 回退、认证询价与非加密拦截', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-details-btc-8h-'));
  let now = Date.UTC(2026, 11, 2, 11, 0, 0);
  const addr = '0x33334444555566667777888899990000aaaabbbb';
  const token = fakeVariationalToken(now + 3_600_000, 'd8h', addr);
  let failFunding = false;
  let meCalls = 0;
  let fundingCalls = 0;
  let indicativeCalls = 0;

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/me') { meCalls++; return json({ token, address: addr }); }
    if (u.pathname === '/api/funding/v2') {
      fundingCalls++;
      if (failFunding) return new Response('funding down', { status: 500 });
      const base = u.searchParams.get('underlying');
      const intervalS = base === 'WIF' ? 14_400 : 28_800;
      return json({ underlying: base, predicted_funding_rate: '0.1095', funding_interval_s: intervalS, next_funding_time: now + 3_600_000 });
    }
    if (u.pathname === '/api/quotes/indicative') {
      indicativeCalls++;
      const body = JSON.parse(String(init.body ?? '{}')) as { instrument: Record<string, unknown>; qty: string };
      assert.equal(body.instrument.funding_interval_s, 3600);
      const isWif = body.instrument.underlying === 'WIF';
      return json({
        quote_id: `q-${indicativeCalls}`,
        instrument: body.instrument,
        qty: body.qty,
        bid: isWif ? '0.139' : '59990',
        ask: isWif ? '0.141' : '60010',
        mark_price: isWif ? '0.14' : '60000',
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: '0.001', max_qty: '50', min_qty_tick: '0.001' }, ask: { min_qty: '0.001', max_qty: '50', min_qty_tick: '0.001' } },
      });
    }
    if (u.pathname === '/api/positions' || u.pathname === '/api/orders/v2') return json([]);
    return json({}, 404);
  };

  const publicFetch = async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') {
      return json({ E: now - 200, bids: [['59985', '2']], asks: [['59995', '2']] });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') {
      const sym = u.searchParams.get('symbol') ?? 'BTCUSDT';
      return json({ symbol: sym, markPrice: '59990', indexPrice: '59988', lastFundingRate: '0.0001', nextFundingTime: now + 3_600_000, time: now });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') return json([]);
    if (u.hostname.includes('variational.io') && u.pathname === '/metadata/v2/stats') {
      return json({
        listings: [
          {
            ticker: 'BTC-PERP', contract_type: 'perpetual', name: 'Bitcoin', mark_price: '60000',
            volume_24h: '420000000', open_interest: { long_open_interest: '80000000', short_open_interest: '40000000' },
            funding: { interval_seconds: 28_800, next: { annualized_rate: '0.1095' } },
            quotes: { updated_at: new Date(now).toISOString(), base: { bid: '59988', ask: '60012' }, size_1k: { bid: '59988', ask: '60012' }, size_100k: { bid: '59985', ask: '60015' } },
          },
          {
            ticker: 'WIF-PERP', contract_type: 'perpetual', name: 'dogwifhat', mark_price: '0.14',
            volume_24h: '5000000', open_interest: { long_open_interest: '100000', short_open_interest: '100000' },
            funding: { interval_seconds: 14_400, next: { annualized_rate: '0.1095' } },
            quotes: { updated_at: new Date(now).toISOString(), base: { bid: '0.139', ask: '0.141' } },
          },
          {
            ticker: 'AAPL-PERP', contract_type: 'perpetual', name: 'Apple Inc.', mark_price: '230',
            volume_24h: '41000', open_interest: { long_open_interest: '18000', short_open_interest: '16000' },
            funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } },
            quotes: { updated_at: new Date(now).toISOString(), base: { bid: '229.9', ask: '230.1' } },
          },
          {
            ticker: 'FOOSWAP-SWAP', contract_type: 'swap', name: 'Foo Crypto Swap', mark_price: '12',
            volume_24h: '12000', open_interest: { long_open_interest: '5000', short_open_interest: '5000' },
            funding: { interval_seconds: 86_400, next: { annualized_rate: '0.02' } },
            quotes: { updated_at: new Date(now).toISOString(), base: { bid: '11.9', ask: '12.1' } },
          },
        ],
      });
    }
    return json({}, 404);
  };

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  const fakeBn = new bn.FakeBinance();
  fakeBn.info = [
    bn.symbolInfo({ symbol: 'BTCUSDT', baseAsset: 'BTC', contractType: 'PERPETUAL' }),
    bn.symbolInfo({ symbol: 'WIFUSDT', baseAsset: 'WIF', contractType: 'PERPETUAL' }),
    bn.symbolInfo({ symbol: 'AAPLUSDT', baseAsset: 'AAPL', contractType: 'PERPETUAL' }),
    bn.symbolInfo({ symbol: 'FOOSWAPUSDT', baseAsset: 'FOOSWAP', contractType: 'PERPETUAL' }),
    bn.symbolInfo({ symbol: 'NOTLISTEDUSDT', baseAsset: 'NOTLISTED', contractType: 'PERPETUAL' }),
  ];
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch: publicFetch as never, now: () => now });
  const readDetails = createNativeSpreadDetails({
    fetchImpl: publicFetch as never,
    variationalFetch: varFetch as never,
    variationalSession: session,
    connectors: [bnConn, varConn],
    accounts: () => [],
    now: () => now,
  });

  try {
    await session.update({ token, revision: 0 });
    // 1. BTC 28800s (8h) via REST + indicative
    const detail = await readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'variational', quantity: '0.1' });
    assert.equal(detail.short.funding.intervalHours, 8);
    assert.ok(Math.abs((detail.short.funding.rate ?? 0) - 0.0001) < 1e-10);
    assert.ok(Math.abs((detail.short.funding.annualized ?? 0) - 0.1095) < 1e-12);
    assert.equal(detail.short.indicative?.bid, '59990');
    assert.deepEqual(detail.short.indicative?.qtyLimits, { minQuantity: '0.001', maxQuantity: '50', quantityStep: '0.001' });
    assert.equal(detail.short.spec.quantityStep, '0.001');

    // 2. WIF 14400s (4h) via REST + indicative
    const wifDetail = await readDetails({ symbol: 'WIFUSDT', longVenue: 'binance', shortVenue: 'variational', quantity: '100' });
    assert.equal(wifDetail.short.funding.intervalHours, 4);
    assert.ok(Math.abs((wifDetail.short.funding.rate ?? 0) - (0.1095 * 4) / 8760) < 1e-12);
    assert.equal(wifDetail.short.indicative?.bid, '0.139');

    // 3. /api/funding/v2 fails -> fallback to stats snapshot preserves 28800s (8h) and 14400s (4h) even without varScreenerDetail
    now += 20_000;
    failFunding = true;
    const btcStatsFallback = await readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'variational', quantity: '0.1' });
    assert.equal(btcStatsFallback.short.funding.source, 'stats');
    assert.equal(btcStatsFallback.short.funding.intervalHours, 8);
    assert.ok(Math.abs((btcStatsFallback.short.funding.rate ?? 0) - 0.0001) < 1e-10);
    const wifStatsFallback = await readDetails({ symbol: 'WIFUSDT', longVenue: 'binance', shortVenue: 'variational', quantity: '100' });
    assert.equal(wifStatsFallback.short.funding.source, 'stats');
    assert.equal(wifStatsFallback.short.funding.intervalHours, 4);
    assert.ok(Math.abs((wifStatsFallback.short.funding.rate ?? 0) - (0.1095 * 4) / 8760) < 1e-12);

    // 4. Non-crypto RWA (AAPL), crypto-named swap (FOOSWAP), and unlisted (NOTLISTED) must skip /api/funding/v2, /api/quotes/indicative, and /api/me
    failFunding = false;
    const meBefore = meCalls;
    const fundingBefore = fundingCalls;
    const indicativeBefore = indicativeCalls;
    const aaplDetail = await readDetails({ symbol: 'AAPLUSDT', longVenue: 'binance', shortVenue: 'variational' });
    const swapDetail = await readDetails({ symbol: 'FOOSWAPUSDT', longVenue: 'binance', shortVenue: 'variational' });
    const unlistedDetail = await readDetails({ symbol: 'NOTLISTEDUSDT', longVenue: 'binance', shortVenue: 'variational' });
    assert.equal(meCalls, meBefore, '非加密/swap/未上架不得调用 /api/me');
    assert.equal(fundingCalls, fundingBefore, '非加密/swap/未上架不得调用 /api/funding/v2');
    assert.equal(indicativeCalls, indicativeBefore, '非加密/swap/未上架不得调用 /api/quotes/indicative');
    assert.equal(aaplDetail.short.indicative, null);
    assert.equal(swapDetail.short.indicative, null);
    assert.equal(unlistedDetail.short.indicative, null);
    assert.ok(aaplDetail.short.warnings.some(w => /不是 Variational 加密永续合约/.test(w)));
    assert.ok(swapDetail.short.warnings.some(w => /不是 Variational 加密永续合约/.test(w)));
    assert.ok(unlistedDetail.short.warnings.some(w => /未上架 NOTLISTED 永续合约/.test(w)));
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
