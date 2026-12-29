import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createOkxConnector } from '../src/live/okx.ts';
import { createVariationalConnector } from '../src/live/variational.ts';
import { createVariationalSession, VARIATIONAL_SESSION_FILE, writeVariationalSessionFile, type VariationalAccountTarget } from '../src/monitor/variational-session.ts';
import { syncVariationalAccount } from '../src/service/main.ts';
import { createNativeSpreadDetails } from '../src/native-spread/details.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createExecutor } from '../src/executor.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import * as bn from './live-fake-binance.ts';
import * as ok from './live-fake-okx.ts';
import { fakeVariationalToken } from './monitor-fake.ts';
import { varStatsFixture, varStatsReceivedAt } from './fixtures/variational-stats.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';

function usePrivateFileModeOnWindows(t: TestContext, file: string): void {
  if (process.platform !== 'win32') return;
  // Windows lacks POSIX group/other bits. Use the writable attribute for the valid fixture mode.
  const { statSync: stat, fstatSync: fstat } = fs;
  const useOwnerMode = (info: fs.Stats | fs.BigIntStats | undefined) => {
    if (!info?.isFile()) return;
    if (typeof info.mode === 'bigint') {
      if (info.mode & 0o200n) (info as fs.BigIntStats).mode &= ~0o077n;
    } else if (info.mode & 0o200) (info as fs.Stats).mode &= ~0o077;
  };
  const mock = t.mock.method(fs, 'statSync', (path: fs.PathLike, options?: fs.StatOptions) => {
    const info = Reflect.apply(stat, fs, [path, options]) as fs.Stats | fs.BigIntStats | undefined;
    if (path === file) useOwnerMode(info);
    return info;
  });
  const descriptorMock = t.mock.method(fs, 'fstatSync', (descriptor: number, options?: fs.StatOptions) => {
    const info = Reflect.apply(fstat, fs, [descriptor, options]) as fs.Stats | fs.BigIntStats;
    const current = stat(file, { bigint: true, throwIfNoEntry: false });
    if (current && BigInt(info.ino) === current.ino && BigInt(info.dev) === current.dev) useOwnerMode(info);
    return info;
  });
  syncBuiltinESMExports();
  t.after(() => { descriptorMock.mock.restore(); mock.mock.restore(); syncBuiltinESMExports(); });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('Var 启动读盘遇到短时冲突后接回原文件，同钱包换证沿用已登记代次', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-start-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, VARIATIONAL_SESSION_FILE);
  const now = Date.UTC(2026, 11, 4, 8, 0);
  const address = '0x111122223333444455556666777788889999aaaa';
  const token = fakeVariationalToken(now + 3_600_000, 'old-start', address);
  await writeVariationalSessionFile(file, { version: 1, revision: 1, token, updatedAt: new Date(now).toISOString() });
  usePrivateFileModeOnWindows(t, file);
  const { readFileSync: read, statSync: stat } = fs;
  let vanished = false, interrupted = false;
  const stats = t.mock.method(fs, 'statSync', (path: fs.PathLike, options?: fs.StatOptions) => {
    if (path === file && vanished) throw Object.assign(new Error('synthetic path replacement'), { code: 'ENOENT' });
    return Reflect.apply(stat, fs, [path, options]);
  });
  const contents = t.mock.method(fs, 'readFileSync', (path: fs.PathOrFileDescriptor, options?: unknown) => {
    const result = Reflect.apply(read, fs, [path, options]);
    if (typeof path === 'number' && !interrupted) {
      vanished = true;
      interrupted = true;
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    const logs: string[] = [];
    const session = createVariationalSession({
      dir, now: () => now, initialBinding: { address, credentialVersion: 8 },
      fetcher: async () => assert.fail('本地读取无需请求交易所'), log: line => logs.push(line),
    });
    try {
      assert.equal(vanished, true);
      assert.ok(logs.some(line => line.includes('文件正在变更')));
      vanished = false;
      assert.equal(session.matchesTradingBinding(address, 8), false);
      assert.equal(session.tradingCredentials()?.token, token, '首次刷新接回身份完全相同的文件');
      assert.equal(session.matchesTradingBinding(address, 8), true);
      const replacement = fakeVariationalToken(now + 3_600_000, 'new-start', address);
      await writeVariationalSessionFile(file, { version: 1, revision: 2, token: replacement, updatedAt: new Date(now).toISOString() });
      assert.equal(session.tradingCredentials()?.token, replacement);
      assert.equal(session.matchesTradingBinding(address, 8), true);
    } finally { session.stop(); }
  } finally {
    contents.mock.restore();
    stats.mock.restore();
    syncBuiltinESMExports();
  }
});

test('Var 会话路径需要修复时只核对路径，恢复原钱包后沿用原代次', async t => {
  for (const fault of ['self', 'two-links', 'not-directory'] as const) {
    // Windows reports ENOENT for a regular file used as a parent directory.
    if (fault === 'not-directory' && process.platform === 'win32') continue;
    await t.test(fault, async t => {
      const root = mkdtempSync(join(tmpdir(), 'tp-var-path-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const links = join(root, 'paths'), dir = join(links, 'data'), peer = join(links, 'peer');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, VARIATIONAL_SESSION_FILE);
      const now = varStatsReceivedAt, address = '0x111122223333444455556666777788889999aaaa';
      const token = fakeVariationalToken(now + 3_600_000, 'path-fixture', address);
      await writeVariationalSessionFile(file, { version: 1, revision: 5, token, updatedAt: new Date(now).toISOString() });
      usePrivateFileModeOnWindows(t, file);
      const actions: VariationalAccountTarget[] = [], logs: string[] = [];
      const session = createVariationalSession({
        dir, now: () => now, initialBinding: { address, credentialVersion: 8 },
        fetcher: async () => assert.fail('读盘恢复不应发任何网络请求'),
        onChange: target => actions.push(target), log: line => logs.push(line),
      });
      t.after(() => session.stop());
      assert.equal(session.tradingCredentials()?.credentialVersion, 8);
      renameSync(dir, join(root, 'original'));
      // An actual cycle in the session path. Windows junctions produce ELOOP without symlink privileges.
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      try {
        if (fault === 'not-directory') writeFileSync(dir, '');
        else {
          symlinkSync(fault === 'self' ? dir : peer, dir, linkType);
          if (fault === 'two-links') symlinkSync(dir, peer, linkType);
        }
        const diagnostic = fault === 'not-directory' ? /目录.*修复路径/ : /循环符号链接.*修复路径/;
        for (let i = 0; i < 3; i++) {
          assert.equal(session.tradingCredentials(), null);
          assert.equal(session.matchesTradingBinding(address, 8), false);
          assert.match(session.tradingView().error, diagnostic);
          assert.match(session.view().error, diagnostic);
        }
        assert.deepEqual(actions, [{ action: 'unregister' }]);
        assert.equal(logs.filter(line => diagnostic.test(line)).length, 1);
        for (const secret of [token, root, address]) assert.equal([...logs, session.tradingView().error].join(' ').includes(secret), false);
      } finally {
        // Moving the enclosing directory breaks both absolute links before removing a Windows junction.
        renameSync(links, join(root, 'retired'));
        mkdirSync(links);
        renameSync(join(root, 'original'), dir);
        mkdirSync(peer);
        if (fault !== 'not-directory') fs.unlinkSync(join(root, 'retired', 'data'));
        if (fault === 'two-links') fs.unlinkSync(join(root, 'retired', 'peer'));
      }
      assert.deepEqual(session.accountTarget(), { action: 'register', address, credentialVersion: 8 });
      assert.equal(session.tradingCredentials()?.revision, 5);
      assert.equal(session.tradingView().error, '');
      assert.deepEqual(actions.map(target => target.action), ['unregister', 'register']);
    });
  }
});

for (const outcome of ['restored', 'invalid'] as const) {
  test(`Var 暂时读盘失败期间保留登记，随后确认 ${outcome}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-var-start-io-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, VARIATIONAL_SESSION_FILE);
    const now = Date.UTC(2026, 11, 4, 8, 0);
    const address = '0x111122223333444455556666777788889999aaaa';
    const token = fakeVariationalToken(now + 3_600_000, 'io-recovery', address);
    await writeVariationalSessionFile(file, { version: 1, revision: 1, token, updatedAt: new Date(now).toISOString() });
    usePrivateFileModeOnWindows(t, file);
    const { openSync: open } = fs;
    let interrupted = true;
    const fileIO = t.mock.method(fs, 'openSync', (path: fs.PathLike, ...args: unknown[]) => {
      if (path === file && interrupted) throw Object.assign(new Error('模拟短暂读盘失败'), { code: outcome === 'restored' ? 'EIO' : 'EMFILE' });
      return Reflect.apply(open, fs, [path, ...args]);
    });
    syncBuiltinESMExports();
    const session = createVariationalSession({
      dir, now: () => now, initialBinding: { address, credentialVersion: 8 },
      fetcher: async () => assert.fail('本地读取无需请求交易所'), log: () => {},
    });
    try {
      assert.deepEqual(session.accountTarget(), { action: 'wait' });
      assert.equal(session.tradingCredentials(), null);
      assert.match(session.view().error, /稍后会重试/);
      interrupted = false;
      if (outcome === 'restored') {
        assert.deepEqual(session.accountTarget(), { action: 'register', address, credentialVersion: 8 });
        assert.equal(session.tradingCredentials()?.token, token);
      } else {
        writeFileSync(file, 'invalid');
        assert.deepEqual(session.accountTarget(), { action: 'unregister' });
        assert.match(session.view().error, /内容无效/);
      }
    } finally {
      session.stop();
      fileIO.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test('Var 导回明确拒绝的同一交易凭据时，即使元数据不同仍保持拒绝', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-reimport-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, VARIATIONAL_SESSION_FILE);
  const now = Date.UTC(2026, 11, 4, 8, 0);
  const address = '0x111122223333444455556666777788889999aaaa';
  const token = fakeVariationalToken(now + 3_600_000, 'same-rejected', address);
  const saved = { version: 1 as const, revision: 1, token, updatedAt: new Date(now).toISOString() };
  await writeVariationalSessionFile(file, { ...saved, address, llToken: 'fixture-ll-token-1234567890' });
  usePrivateFileModeOnWindows(t, file);
  const session = createVariationalSession({ dir, now: () => now, fetcher: async () => assert.fail('导入不能当作新认证'), log: () => {} });
  try {
    assert.equal(session.current().status, 'ready');
    session.report(saved.revision, 'rejected');
    await writeVariationalSessionFile(file, saved);
    assert.equal(session.current().status, 'rejected');
    assert.equal(session.tradingCredentials(), null);
  } finally { session.stop(); }
});

test('跨所详情：计算 Binance L2 深度与滑点、Var OLP 三档、公开 /funding/v2 不带 cookie 与跨币结算提示', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-details-'));
  const now = varStatsReceivedAt;
  const addr = '0x1234567890abcdef1234567890abcdef12345678';
  const token = fakeVariationalToken(now + 3_600_000, 'd1', addr);
  const seenVarCookies: { path: string; cookie: string | null }[] = [];
  let lastIndicativeReqQty: string | null = null;
  let quoteClock: { sourceTime?: number | null; receivedAt?: number } = {};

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
      return json(varStatsFixture);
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
    connectors: [bnConn, { ...varConn, quote: async (symbol, options) => ({ ...await varConn.quote(symbol, options), ...quoteClock }) }],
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
    assert.deepEqual(unauth.short.olpTiers?.map(tier => [tier.tier, tier.bid, tier.ask]), [
      ['base', '2.0490', '2.0530'], ['1k', '2.048', '2.054'], ['100k', '2.040', '2.062'],
    ]);
    assert.equal(unauth.short.quoteTime, now - 10_000);
    assert.equal(unauth.short.varMarket?.totalOiUsd, 290_000.25);
    assert.equal(unauth.short.authRequired, true);
    assert.equal(unauth.short.indicative, null);
    assert.equal(unauth.pair.crossSettlement, true);
    assert.match(unauth.pair.settlementNote, /USDC/);

    const thin = await readDetails({ symbol: 'XNY', longVenue: 'binance', shortVenue: 'variational' });
    assert.deepEqual(thin.short.olpTiers?.map(tier => tier.tier), ['base']);
    assert.equal(thin.short.quoteTime, null);
    assert.equal(thin.short.quoteStale, true);
    assert.equal(thin.short.varMarket?.longOiUsd, 0);
    assert.equal(thin.short.varMarket?.totalOiUsd, null);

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
    assert.match(defaultSize.short.quoteSource!, /探测询价.*100 KAITO/);
    const readTimed = () => readDetails({ symbol: 'KAITOUSDT', longVenue: 'binance', shortVenue: 'variational', quantity: '2000' });
    quoteClock = { sourceTime: now - 20_000 };
    const delayed = await readTimed();
    assert.equal(delayed.short.quoteTime, now - 20_000);
    assert.equal(delayed.short.indicative?.receivedAt, now);
    assert.equal(delayed.short.quoteStale, false, '单腿仍在 30 秒内，双腿必须按实际源时间判断同步性');
    assert.ok(delayed.long.quoteTime! - delayed.short.quoteTime! > 5_000);
    for (quoteClock of [{ sourceTime: null }, { sourceTime: now - 30_001 },
      { sourceTime: now - 29_000, receivedAt: now - 30_001 }, { receivedAt: now + 5_001 }]) {
      const expired = await readTimed();
      assert.ok(expired.short.indicative);
      assert.equal(expired.short.quoteTime, 'sourceTime' in quoteClock ? quoteClock.sourceTime : now);
      assert.equal(expired.short.quoteStale, true);
    }
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PEPE 详情按每币价、基础币数量与真实名义金额显示两侧深度，面值未知时不展示份数', async () => {
  const now = bn.NOW;
  const fake = new bn.FakeBinance();
  const raw = '1000PEPEUSDT';
  fake.info = [bn.symbolInfo({ symbol: raw, contractType: 'PERPETUAL', underlyingType: 'COIN',
    underlyingSubType: ['Meme'], deliveryDate: 4_133_404_800_000 })];
  fake.positions = [{ symbol: raw, positionSide: 'BOTH', marginAsset: 'USDT', positionAmt: '2000', markPrice: '0.01' }];
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fake.fetch, now: () => now });
  const fakeOk = new ok.FakeOkx();
  fakeOk.instruments = [ok.instrumentRow('PEPE-USDT-SWAP', { ctValCcy: 'PEPE', instCategory: '1', ruleType: 'normal', expTime: '', ctVal: '10000000', lotSz: '0.1', minSz: '0.1', tickSz: '0.0000000001' })];
  const okConn = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: fakeOk.fetch, now: () => now });
  const read = (known: boolean) => createNativeSpreadDetails({
    fetchImpl: async url => {
      const u = new URL(String(url));
      if (u.searchParams.get('symbol') === raw) {
        if (u.pathname === '/fapi/v1/depth') return json({ E: now, bids: [['0.0099999', '3000']], asks: [['0.01', '2000']] });
        if (u.pathname === '/fapi/v1/premiumIndex') return json({ symbol: raw, markPrice: '0.01', indexPrice: '0.0099999', time: now });
      }
      if (u.pathname === '/api/v5/market/books' && u.searchParams.get('instId') === 'PEPE-USDT-SWAP') {
        return json({ code: '0', data: [{ ts: String(now), bids: [['0.0000101', '0.2']], asks: [['0.0000102', '0.3']] }] });
      }
      return json({}, 404);
    },
    variationalFetch: async () => { throw new Error('unexpected'); },
    variationalSession: { tradingCredentials: () => { throw new Error('unexpected'); } },
    connectors: known ? [bnConn, okConn] : [okConn], accounts: () => [bn.binding()], now: () => now,
  })({ symbol: 'PEPEUSDT', longVenue: 'binance', shortVenue: 'okx' });
  const { long, short } = await read(true);
  assert.deepEqual([long.ask, long.markPrice, long.indexPrice], ['0.00001', '0.00001', '0.0000099999']);
  assert.deepEqual([long.topAsks[0]?.quantity, long.topAsks[0]?.notionalUsd], ['2000000', '20']);
  assert.deepEqual([short.topBids[0]?.quantity, short.topBids[0]?.notionalUsd], ['2000000', '20.2'], short.warnings.join(' / '));
  assert.equal(long.position?.quantity, '2000000');
  assert.equal((await read(false)).long.topAsks.length, 0);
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
      await assert.rejects(noConnDetails({ symbol: blocked, longVenue: 'okx', shortVenue: 'binance' }), /1:1 加密或股票\/ETF 线性永续合约/);
    }
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP 原生 Var 会话管理：登录保护、钱包锁、保存和移除提交后的登记重试', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-http-'));
  const sessionFile = join(dir, VARIATIONAL_SESSION_FILE);
  usePrivateFileModeOnWindows(t, sessionFile);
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
  const logs: string[] = [];
  const fault = { register: true, unregister: false };
  let removalBlocked = 0;
  const session = createVariationalSession({
    dir,
    fetcher: varFetch as never,
    now: () => now,
    log: line => logs.push(line),
    beforeSave: next => {
      if (!exRef) return;
      const row = store.db.prepare('SELECT account_key, account_id FROM accounts WHERE venue = ? AND environment = ?').get('variational', 'mainnet') as { account_key: string; account_id: string } | undefined;
      if (row && (!next || row.account_id !== next)) {
        const busy = !!store.db.prepare('SELECT 1 FROM locks WHERE substr(resource, 1, ?) = ? LIMIT 1').get(row.account_key.length + 1, `${row.account_key}:`);
        if (busy) throw new ContractError(409, 'account_busy', '账户占用');
      }
    },
    onChange: target => {
      const executor = exRef;
      assert.ok(executor);
      syncVariationalAccount({
        registerAccount(binding) {
          if (fault.register) throw new Error(`synthetic database error ${tokenA} ${addrA}`);
          return executor.registerAccount(binding);
        },
        unregisterAccount(venue) {
          if (fault.unregister) throw new Error(`synthetic database error ${tokenA} ${addrA}`);
          return executor.unregisterAccount(venue);
        },
      }, target, () => { removalBlocked++; });
    },
  });
  const { binance } = createSimulatedVenues(() => now);
  const fakeBn = new bn.FakeBinance();
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch: publicFetch as never, now: () => now });
  const ex = createExecutor({ store, environment: 'mainnet', nativeRules: createNativeRules, connectors: [bnConn, varConn], now: () => now });
  exRef = ex;
  ex.acquire();
  ex.registerAccount(bn.binding());
  const varAccounts = () => ex.accounts().filter(account => account.venue === 'variational');
  const retry = async () => {
    let pauses = 0;
    await session.loop({ stopped: () => pauses === 2, pause: async ms => { now += ms; pauses++; } });
    assert.equal(session.tradingView().accountSync, undefined);
  };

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

    const saveResponse = await post('/api/native-spread/var-session', { token: tokenA, revision: 0 });
    assert.equal(saveResponse.status, 200);
    const saved = await saveResponse.json() as ReturnType<typeof session.tradingView>;
    assert.deepEqual([saved.configured, saved.status, saved.accountSync], [true, 'ready', 'retrying']);
    assert.match(saved.addressMasked ?? '', /^0xaaaa.*aaaa$/i);
    assert.match(saved.error, /执行账户尚待同步/);
    assert.equal(session.tradingCredentials()?.token, tokenA);
    const savedFile = readFileSync(sessionFile);
    assert.equal(JSON.parse(savedFile.toString()).token, tokenA);
    assert.equal(varAccounts().length, 0);
    fault.register = false;
    await retry();
    assert.equal(varAccounts()[0]?.credentialVersion, saved.credentialVersion);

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
    const stoppedJobId = randomUUID();
    const insertJob = store.db.prepare("INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, ?, 1, ?, ?, '{}')");
    insertJob.run(lockJobId, 'running', 0, now, now);
    insertJob.run(stoppedJobId, 'stopped', 1, now, now);
    store.db.prepare('INSERT INTO locks(resource, job_id) VALUES (?, ?)').run(`variational:mainnet:${addrA}:BTCUSDT`, lockJobId);
    now += 4_000;
    activeAddr = addrB;
    const blocked = await post('/api/native-spread/var-session', { token: tokenB, revision: saved.revision });
    assert.equal(blocked.status, 409);
    assert.equal(session.tradingCredentials()?.address, addrA);

    assert.deepEqual(readFileSync(sessionFile), savedFile, '锁在写盘前拒绝换钱包');
    rmSync(sessionFile);
    assert.equal(session.tradingCredentials(), null);
    assert.equal(varAccounts().length, 1, '未结束任务继续保留账户登记和锁');
    assert.equal(removalBlocked, 1);
    writeFileSync(sessionFile, savedFile, { mode: 0o600 });
    assert.equal(session.tradingCredentials()?.credentialVersion, saved.credentialVersion);
    assert.equal(store.db.prepare('SELECT job_id FROM locks').get()?.job_id, lockJobId);
    assert.equal(store.db.prepare('SELECT status FROM jobs WHERE id = ?').get(stoppedJobId)?.status, 'stopped');

    store.db.prepare('DELETE FROM locks').run();
    fault.unregister = true;
    const removeResponse = await post('/api/native-spread/var-session/remove', { revision: saved.revision });
    assert.equal(removeResponse.status, 200);
    const removed = await removeResponse.json() as ReturnType<typeof session.tradingView>;
    assert.deepEqual([removed.configured, removed.status, removed.accountSync], [false, 'missing', 'retrying']);
    assert.equal(session.tradingCredentials(), null);
    assert.equal(existsSync(sessionFile), false);
    assert.equal(varAccounts().length, 1);
    fault.unregister = false;
    await retry();
    assert.equal(varAccounts().length, 0);

    const diagnostics = [...logs, JSON.stringify(saved), JSON.stringify(removed)].join('\n');
    assert.equal(diagnostics.includes(tokenA), false);
    assert.equal(diagnostics.includes(addrA), false);
  } finally {
    await new Promise(resolve => server.close(resolve));
    session.stop();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Var 会话文件原样恢复后重新登记，无地址时等待核验，同值读取保持幂等', async t => {
  for (const hasLlToken of [false, true]) {
    for (const knownWallet of [false, true]) {
      await t.test(`续期凭据 ${hasLlToken}，钱包已知 ${knownWallet}`, async t => {
        const dir = mkdtempSync(join(tmpdir(), 'tp-var-restore-'));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        const file = join(dir, VARIATIONAL_SESSION_FILE);
        usePrivateFileModeOnWindows(t, file);
        const now = varStatsReceivedAt;
        const address = '0x1234567890abcdef1234567890abcdef12345678';
        const token = fakeVariationalToken(now + 3_600_000);
        await writeVariationalSessionFile(file, {
          version: 1, revision: 5, token, updatedAt: new Date(now).toISOString(),
          ...(hasLlToken ? { llToken: 'synthetic-refresh-token' } : {}),
          ...(knownWallet ? { address } : {}),
        });
        const original = readFileSync(file);
        let binding: AccountBinding | null = null;
        const executor = {
          registerAccount(input: unknown) {
            binding = input as AccountBinding;
            return { accountKey: 'var-fixture-key', credentialVersion: binding.credentialVersion };
          },
          unregisterAccount() { binding = null; return true; },
        };
        const applyTarget = (target: VariationalAccountTarget) => syncVariationalAccount(executor, target, () => assert.fail('unexpected lock'));
        const actions: string[] = [];
        const session = createVariationalSession({
          dir, now: () => now, initialBinding: { address, credentialVersion: 8 }, log: () => {},
          fetcher: async () => assert.fail('restoring the file must not call Variational'),
          onChange: target => { actions.push(target.action); applyTarget(target); },
        });
        t.after(() => session.stop());
        applyTarget(session.accountTarget());
        const expected = knownWallet ? { venue: 'variational', environment: 'mainnet', accountId: address, accountMode: 'one-way', credentialVersion: 8 } : null;
        assert.deepEqual(binding, expected);
        for (const fault of ['missing', 'invalid', 'mode'] as const) {
          if (fault === 'missing') rmSync(file);
          else if (fault === 'invalid') writeFileSync(file, '{invalid json');
          else chmodSync(file, process.platform === 'win32' ? 0o444 : 0o644);
          assert.equal(session.tradingCredentials(), null, fault);
          assert.equal(binding, null, fault);
          assert.equal(session.tradingView().configured, false, fault);

          if (fault === 'mode') chmodSync(file, 0o600);
          else writeFileSync(file, original, { mode: 0o600 });
          for (let read = 0; read < 3; read++) {
            const restored = session.tradingCredentials();
            assert.deepEqual(restored && [restored.token, restored.address, restored.revision, restored.credentialVersion], [token, knownWallet ? address : null, 5, 8]);
            assert.deepEqual(binding, expected, fault);
          }
          assert.deepEqual(actions.splice(0), ['unregister', knownWallet ? 'register' : 'wait']);
        }
      });
    }
  }
});

test('Var /me 分别保留本地登记失败、远端拒绝和核验期间移除的语义', async t => {
  for (const fault of ['register', 'rejected', 'removed'] as const) {
    await t.test(fault, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'tp-var-me-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, VARIATIONAL_SESSION_FILE);
      usePrivateFileModeOnWindows(t, file);
      const now = varStatsReceivedAt;
      const address = '0x1234567890abcdef1234567890abcdef12345678';
      const token = fakeVariationalToken(now + 3_600_000);
      await writeVariationalSessionFile(file, { version: 1, revision: 1, token, updatedAt: new Date(now).toISOString() });
      const requests: string[] = [];
      const fetcher = async (url: string): Promise<Response> => {
        const path = new URL(url).pathname;
        requests.push(path);
        if (path === '/api/me') {
          if (fault === 'rejected') return new Response('{}', { status: 401, headers: { 'x-omni-auth': 'r' } });
          if (fault === 'removed') await session.remove({ revision: 1 });
          return json({ address });
        }
        assert.equal(path, '/api/portfolio');
        assert.deepEqual([session.tradingView().status, session.tradingView().accountSync], ['ready', 'retrying']);
        return json({ balance: '101' });
      };
      let registrations = 0;
      const session = createVariationalSession({
        dir, now: () => now, fetcher, log: () => {},
        onChange: target => {
          if (target.action === 'register') {
            registrations++;
            throw new Error('synthetic registration failure');
          }
        },
      });
      t.after(() => session.stop());
      const connector = createVariationalConnector({ session, fetcher, now: () => now });
      const binding: AccountBinding = { venue: 'variational', environment: 'mainnet', accountId: address, accountMode: 'one-way', credentialVersion: 1 };
      const call = { signal: new AbortController().signal };
      if (fault === 'register') {
        const balance = await connector.accountBalance!(binding, call);
        assert.equal(balance.equity, '101');
        assert.equal(session.tradingCredentials()?.address, address);
        session.noteAddress(session.tradingCredentials()!, address);
        assert.equal(registrations, 1, '重复确认相同钱包不提前触发重试');
        assert.deepEqual(requests, ['/api/me', '/api/portfolio']);
      } else {
        await assert.rejects(connector.accountBalance!(binding, call), fault === 'removed' ? /本地会话.*不可用/ : /认证/);
        assert.equal(session.tradingView().status, fault === 'removed' ? 'missing' : 'rejected');
        assert.equal(session.tradingView().accountSync, undefined);
        assert.equal(registrations, 0);
        assert.deepEqual(requests, ['/api/me']);
      }
    });
  }
});

test('HTTP 原生跨所未启用时 /api/native-spread/details 与 /symbols 返回 404', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-off-'));
  const store = openStore(join(dir, 'executor.sqlite'));
  const ex = createExecutor({ store, environment: 'simulated', connectors: [] });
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

test('跨所详情：Variational 28800s/14400s 资金费换算、1:1 股票/ETF 询价与 RWA 资金费、非核对拦截及跨类冲突告警', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-details-btc-8h-'));
  let now = Date.UTC(2026, 11, 2, 11, 0, 0);
  const addr = '0x33334444555566667777888899990000aaaabbbb';
  const token = fakeVariationalToken(now + 3_600_000, 'd8h', addr);
  let failFunding = false;
  let failStats = false;
  let meCalls = 0;
  let fundingCalls = 0;
  let indicativeCalls = 0;
  const fundingQueries: string[] = [];

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    if (u.pathname === '/api/me') { meCalls++; return json({ token, address: addr }); }
    if (u.pathname === '/api/funding/v2') {
      fundingCalls++;
      fundingQueries.push(`${u.searchParams.get('underlying')}:${u.searchParams.get('instrument_type')}`);
      if (failFunding) return new Response('funding down', { status: 500 });
      const base = u.searchParams.get('underlying');
      const intervalS = base === 'WIF' ? 14_400 : 28_800;
      const rate = base === 'INTC' || base === 'QQQ' ? '0.02' : '0.1095';
      return json({ underlying: base, predicted_funding_rate: rate, funding_interval_s: intervalS, next_funding_time: now + 3_600_000 });
    }
    if (u.pathname === '/api/quotes/indicative') {
      indicativeCalls++;
      const body = JSON.parse(String(init.body ?? '{}')) as { instrument: Record<string, unknown>; qty: string };
      const uSym = String(body.instrument.underlying);
      if (uSym === 'INTC' || uSym === 'QQQ') {
        assert.equal(body.instrument.instrument_type, 'perpetual_rwa_future');
        assert.equal(body.instrument.kind, uSym === 'QQQ' ? 'etf' : 'equity');
      } else {
        assert.equal(body.instrument.funding_interval_s, 3600);
      }
      const isWif = uSym === 'WIF';
      const isIntc = uSym === 'INTC';
      const isQqq = uSym === 'QQQ';
      const [bid, ask, mark] = isWif
        ? ['0.139', '0.141', '0.14']
        : isIntc
          ? ['59.10', '59.14', '59.12']
          : isQqq
            ? ['520.1', '520.3', '520.2']
            : ['59990', '60010', '60000'];
      const step = isIntc || isQqq ? '0.1' : '0.001';
      return json({
        quote_id: `q-${indicativeCalls}`,
        instrument: body.instrument,
        qty: body.qty,
        bid,
        ask,
        mark_price: mark,
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: step, max_qty: '50', min_qty_tick: step }, ask: { min_qty: step, max_qty: '50', min_qty_tick: step } },
      });
    }
    if (u.pathname === '/api/positions' || u.pathname === '/api/orders/v2') return json([]);
    return json({}, 404);
  };

  const publicFetch = async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') {
      return json({ E: now - 200, bids: [['59.13', '100']], asks: [['59.15', '100']] });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') {
      const sym = u.searchParams.get('symbol') ?? 'BTCUSDT';
      return json({ symbol: sym, markPrice: '59.14', indexPrice: '59.14', lastFundingRate: '0.0001', nextFundingTime: now + 3_600_000, time: now });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') return json([]);
    if (u.hostname.includes('variational.io') && u.pathname === '/metadata/v2/stats') {
      if (failStats) return new Response('stats down', { status: 500 });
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
            ticker: 'INTC-PERP', contract_type: 'perpetual', name: 'Intel Corporation', mark_price: '59.12',
            volume_24h: '1200000', open_interest: { long_open_interest: '500000', short_open_interest: '450000' },
            funding: { interval_seconds: 28_800, next: { annualized_rate: '0.02' } },
            quotes: { updated_at: new Date(now).toISOString(), base: { bid: '59.09', ask: '59.15' } },
          },
          {
            ticker: 'QQQ-PERP', contract_type: 'perpetual', name: 'Invesco QQQ Trust', mark_price: '520.2',
            volume_24h: '3200000', open_interest: { long_open_interest: '900000', short_open_interest: '800000' },
            funding: { interval_seconds: 28_800, next: { annualized_rate: '0.02' } },
            quotes: { updated_at: new Date(now).toISOString(), base: { bid: '520.0', ask: '520.4' } },
          },
          {
            ticker: 'FAKEEQ-PERP', contract_type: 'perpetual', name: 'Fake Equity Inc.', mark_price: '230',
            volume_24h: '41000', open_interest: { long_open_interest: '18000', short_open_interest: '16000' },
            funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } },
            quotes: { updated_at: new Date(now).toISOString(), base: { bid: '229.9', ask: '230.1' } },
          },
          {
            ticker: 'MISMATCH-PERP', contract_type: 'perpetual', name: 'Mismatch Crypto Token', mark_price: '59.12',
            volume_24h: '41000', open_interest: { long_open_interest: '18000', short_open_interest: '16000' },
            funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } },
            quotes: { updated_at: new Date(now).toISOString(), base: { bid: '59.09', ask: '59.15' } },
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
    bn.symbolInfo({ symbol: 'BTCUSDT', baseAsset: 'BTC', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'WIFUSDT', baseAsset: 'WIF', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'INTCUSDT', baseAsset: 'INTC', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'QQQUSDT', baseAsset: 'QQQ', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'FAKEEQUSDT', baseAsset: 'FAKEEQ', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'FOOSWAPUSDT', baseAsset: 'FOOSWAP', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'NOTLISTEDUSDT', baseAsset: 'NOTLISTED', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'MISMATCHUSDT', baseAsset: 'MISMATCH', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: [], deliveryDate: 4_133_404_800_000 }),
  ];
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const originalBnInstrument = bnConn.instrument.bind(bnConn);
  const patchedBnConn = {
    ...bnConn,
    async instrument(symbol: string, opts: { signal: AbortSignal }) {
      const inst = await originalBnInstrument(symbol, opts);
      return symbol === 'MISMATCHUSDT' ? { ...inst, assetClass: 'equity' as const } : inst;
    },
  };
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch: publicFetch as never, now: () => now });
  const readDetails = createNativeSpreadDetails({
    fetchImpl: publicFetch as never,
    variationalFetch: varFetch as never,
    variationalSession: session,
    connectors: [patchedBnConn, varConn],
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

    // 4. Verified 1:1 equity (INTC) & ETF (QQQ) read perpetual_rwa_future funding + indicative + step size with zero non-crypto warning
    failFunding = false;
    const intcDetail = await readDetails({ symbol: 'INTCUSDT', longVenue: 'variational', shortVenue: 'binance', quantity: '20' });
    assert.equal(intcDetail.long.assetClass, 'equity');
    assert.equal(intcDetail.short.assetClass, 'equity');
    assert.equal(intcDetail.long.indicative?.bid, '59.1');
    assert.equal(intcDetail.long.spec.quantityStep, '0.1');
    assert.equal(intcDetail.short.spec.quantityStep, '0.1');
    assert.equal(intcDetail.long.funding.source, 'rest');
    assert.equal(intcDetail.long.warnings.length, 0);
    assert.equal(fundingQueries.includes('INTC:perpetual_rwa_future'), true);

    const qqqDetail = await readDetails({ symbol: 'QQQUSDT', longVenue: 'binance', shortVenue: 'variational', quantity: '5' });
    assert.equal(qqqDetail.short.assetClass, 'equity');
    assert.equal(qqqDetail.short.indicative?.bid, '520.1');
    assert.equal(qqqDetail.short.funding.source, 'rest');
    assert.equal(qqqDetail.short.warnings.length, 0);
    assert.equal(fundingQueries.includes('QQQ:perpetual_rwa_future'), true);

    // 5. Unverified equity (FAKEEQ), crypto-named swap (FOOSWAP), and unlisted (NOTLISTED) must skip /api/me, /api/funding/v2, and /api/quotes/indicative
    const meBefore = meCalls;
    const fundingBefore = fundingCalls;
    const indicativeBefore = indicativeCalls;
    const fakeEqDetail = await readDetails({ symbol: 'FAKEEQUSDT', longVenue: 'binance', shortVenue: 'variational' });
    const swapDetail = await readDetails({ symbol: 'FOOSWAPUSDT', longVenue: 'binance', shortVenue: 'variational' });
    const unlistedDetail = await readDetails({ symbol: 'NOTLISTEDUSDT', longVenue: 'binance', shortVenue: 'variational' });
    assert.equal(meCalls, meBefore, '未核对/swap/未上架不得调用 /api/me');
    assert.equal(fundingCalls, fundingBefore, '未核对/swap/未上架不得调用 /api/funding/v2');
    assert.equal(indicativeCalls, indicativeBefore, '未核对/swap/未上架不得调用 /api/quotes/indicative');
    assert.equal(fakeEqDetail.short.indicative, null);
    assert.equal(swapDetail.short.indicative, null);
    assert.equal(unlistedDetail.short.indicative, null);
    assert.ok(fakeEqDetail.short.warnings.some(w => /未通过 1:1 股票\/ETF 永续核对/.test(w)));
    assert.ok(swapDetail.short.warnings.some(w => /不是 Variational 可交易的加密或股票\/ETF 永续合约/.test(w)));
    assert.ok(unlistedDetail.short.warnings.some(w => /未上架 NOTLISTED 永续合约/.test(w)));

    // 6. Cross-asset mismatch emits warning; transient stats failure must NOT fabricate false crypto mismatch warning
    const mismatchDetail = await readDetails({ symbol: 'MISMATCHUSDT', longVenue: 'binance', shortVenue: 'variational' });
    assert.ok(mismatchDetail.long.warnings.some(w => /两腿合约资产类别不一致/.test(w)));
    assert.ok(mismatchDetail.short.warnings.some(w => /两腿合约资产类别不一致/.test(w)));

    now += 150_000;
    failStats = true;
    const bnDetailsOnly = createNativeSpreadDetails({
      fetchImpl: publicFetch as never,
      variationalFetch: varFetch as never,
      variationalSession: session,
      connectors: [patchedBnConn],
      accounts: () => [],
      now: () => now,
    });
    const noStatsDetail = await bnDetailsOnly({ symbol: 'INTCUSDT', longVenue: 'binance', shortVenue: 'variational' });
    assert.equal(noStatsDetail.short.assetClass, null);
    assert.equal(noStatsDetail.long.warnings.some(w => /两腿合约资产类别不一致/.test(w)), false);

    // 7. CEX+CEX 1:1 equity pair (OKX ctVal=0.1 + Binance) & explicit CEX rejection warning surfacing
    const okCex = new ok.FakeOkx();
    okCex.instruments = [
      ok.instrumentRow('INTC-USDT-SWAP', { ctValCcy: 'INTC', ctVal: '0.1', ctMult: '1', instCategory: '3', ruleType: 'normal', expTime: '' }),
    ];
    const okConnCex = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: okCex.fetch, now: () => now, billSpacingMs: 0 });
    const cexDetailsFetch = async (url: string) => {
      const u = new URL(url);
      if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/instruments') {
        return json({ code: '0', data: [{ instId: 'INTC-USDT-SWAP', instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', state: 'live', expTime: '', ctValCcy: 'INTC', ctVal: '0.1', ctMult: '1', lotSz: '1', minSz: '1', tickSz: '0.01', maxMktSz: '10000' }] });
      }
      if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/market/books') {
        return json({ code: '0', data: [{ ts: String(now), bids: [['59.11', '500']], asks: [['59.13', '500']] }] });
      }
      if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/funding-rate') {
        return json({ code: '0', data: [{ instId: 'INTC-USDT-SWAP', fundingRate: '0.00005', fundingTime: String(now + 3600_000), nextFundingTime: String(now + 32400_000) }] });
      }
      if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/mark-price') {
        return json({ code: '0', data: [{ instId: 'INTC-USDT-SWAP', markPx: '59.12', ts: String(now) }] });
      }
      return publicFetch(url);
    };
    const cexDetails = createNativeSpreadDetails({
      fetchImpl: cexDetailsFetch as never,
      variationalFetch: varFetch as never,
      variationalSession: session,
      connectors: [patchedBnConn, okConnCex],
      accounts: () => [],
      now: () => now,
    });
    const okBnIntc = await cexDetails({ symbol: 'INTCUSDT', longVenue: 'okx', shortVenue: 'binance', quantity: '20' });
    assert.equal(okBnIntc.long.assetClass, 'equity');
    assert.equal(okBnIntc.short.assetClass, 'equity');
    assert.equal(okBnIntc.long.topBids[0]?.quantity, '50');
    assert.equal(okBnIntc.long.warnings.length, 0);
    assert.equal(okBnIntc.short.warnings.length, 0);

    // Pre-Market contract rejected by Binance connector must emit visible CEX warning rather than failing silently
    fakeBn.info.push(bn.symbolInfo({ symbol: 'RIVNUSDT', baseAsset: 'RIVN', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['Pre-Market'], deliveryDate: 4_133_404_800_000 }));
    const rejectedCexDetail = await cexDetails({ symbol: 'RIVNUSDT', longVenue: 'binance', shortVenue: 'okx' });
    assert.equal(rejectedCexDetail.long.assetClass, null);
    assert.ok(rejectedCexDetail.long.warnings.some(w => /Binance 合约核验未通过/.test(w)));
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-21 & Web P1-5：OKX 持仓按 contractSize 换算为基础币量，面值未确认/读仓失败/连接器不可用与空仓通过 positionStatus 严格区分', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-det-p121-'));
  let now = Date.UTC(2026, 11, 15, 10, 0);
  const okVenue = new ok.FakeOkx();
  okVenue.clock = now;
  okVenue.instruments = [
    ok.instrumentRow('INTC-USDT-SWAP', { ctValCcy: 'INTC', ctVal: '0.1', ctMult: '1', instCategory: '3', ruleType: 'normal', expTime: '' }),
  ];
  // 50 张 × ctVal 0.1 = 5 INTC
  okVenue.positions = [
    { instType: 'SWAP', instId: 'INTC-USDT-SWAP', mgnMode: 'cross', posSide: 'net', pos: '50', avgPx: '59.1', markPx: '59.2', upl: '0.5', ccy: 'USDT' },
  ];
  const okConn = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: okVenue.fetch, now: () => now, billSpacingMs: 0 });
  const okBinding: AccountBinding = ok.binding();

  let bnAccountFail = false;
  let bnAvailable = true;
  const fakeBn = new bn.FakeBinance();
  fakeBn.clock = now;
  fakeBn.info = [
    bn.symbolInfo({ symbol: 'INTCUSDT', baseAsset: 'INTC', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['TradFi'], deliveryDate: 4_133_404_800_000 }),
  ];
  const baseBnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const bnConn = {
    ...baseBnConn,
    available: () => bnAvailable,
    async account(...args: Parameters<typeof baseBnConn.account>) {
      if (bnAccountFail) throw new Error('network timeout');
      return baseBnConn.account(...args);
    },
  };
  const bnBinding: AccountBinding = bn.binding();

  let failOkxMeta = false;
  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/instruments') {
      if (failOkxMeta) return json({ code: '50001', msg: 'down' }, 500);
      return json({ code: '0', data: [{ instId: 'INTC-USDT-SWAP', instType: 'SWAP', ctType: 'linear', settleCcy: 'USDT', state: 'live', expTime: '', ctValCcy: 'INTC', ctVal: '0.1', ctMult: '1', lotSz: '1', minSz: '1', tickSz: '0.01', maxMktSz: '10000' }] });
    }
    if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/market/books') return json({ code: '0', data: [{ ts: String(now), bids: [['59.11', '500']], asks: [['59.13', '500']] }] });
    if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/funding-rate') return json({ code: '0', data: [{ instId: 'INTC-USDT-SWAP', fundingRate: '0.00005', fundingTime: String(now + 3600_000), nextFundingTime: String(now + 32400_000) }] });
    if (u.hostname === 'www.okx.com' && u.pathname === '/api/v5/public/mark-price') return json({ code: '0', data: [{ instId: 'INTC-USDT-SWAP', markPx: '59.12', ts: String(now) }] });
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') return json({ E: now, T: now, bids: [['59.12', '50']], asks: [['59.14', '50']] });
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') return json({ symbol: 'INTCUSDT', markPrice: '59.13', indexPrice: '59.13', lastFundingRate: '0.0001', nextFundingTime: now + 3600_000 });
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') return json([]);
    return json({}, 404);
  };
  const session = createVariationalSession({ dir, fetcher: (async () => json({})) as never, now: () => now, log: () => {} });

  try {
    let activeAccounts: AccountBinding[] = [okBinding, bnBinding];
    const readDetails = createNativeSpreadDetails({
      fetchImpl: fetchImpl as never,
      variationalFetch: (async () => json({})) as never,
      variationalSession: session,
      connectors: [okConn, bnConn],
      accounts: () => activeAccounts,
      now: () => now,
    });

    // 1) 正常读取：OKX 50 张 × 0.1 = 5 INTC（绝非 50），Binance 空仓 -> positionStatus='ok'
    const d1 = await readDetails({ symbol: 'INTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    assert.deepEqual(d1.long.position, { side: 'long', quantity: '5' });
    assert.equal(d1.long.positionStatus, 'ok');
    assert.equal(d1.short.position, null);
    assert.equal(d1.short.positionStatus, 'ok');

    // 2) Binance 账户读取失败 -> position: null, positionStatus: 'error'
    now += 20_000;
    bnAccountFail = true;
    const d2 = await readDetails({ symbol: 'INTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    assert.equal(d2.short.position, null);
    assert.equal(d2.short.positionStatus, 'error');
    bnAccountFail = false;

    // 3) Binance 连接器不可用 -> position: null, positionStatus: 'unavailable'
    now += 20_000;
    bnAvailable = false;
    const d3 = await readDetails({ symbol: 'INTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    assert.equal(d3.short.position, null);
    assert.equal(d3.short.positionStatus, 'unavailable');
    bnAvailable = true;

    // 4) 未绑定账户 -> positionStatus: 'unbound'
    activeAccounts = [okBinding];
    const d4 = await readDetails({ symbol: 'INTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    assert.equal(d4.short.positionStatus, 'unbound');

    // 5) OKX contractSize 未确认（instrument 与 public/instruments 均失败）-> position: null, positionStatus: 'error' 并带告警
    failOkxMeta = true;
    const brokenOkConn = { ...okConn, async instrument() { throw new Error('inst down'); } };
    const readBroken = createNativeSpreadDetails({
      fetchImpl: fetchImpl as never,
      variationalFetch: (async () => json({})) as never,
      variationalSession: session,
      connectors: [brokenOkConn, bnConn],
      accounts: () => [okBinding],
      now: () => now,
    });
    const d5 = await readBroken({ symbol: 'INTCUSDT', longVenue: 'okx', shortVenue: 'binance' });
    assert.equal(d5.long.position, null);
    assert.equal(d5.long.positionStatus, 'error');
    assert.ok(d5.long.warnings.some(w => /合约面值未确认.*持仓/.test(w)));
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 / P2-5 / #60 契约：fundingInfo 失败不猜 8h 不缓存空表、Var 失联股票查 perpetual_rwa_future、双向等量多空不误显空仓、缺盘口时间戳与 Lighter rawSourceTime=null 不伪装新鲜', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ns-p1-4-p2-5-'));
  let now = Date.UTC(2026, 11, 10, 8, 0);
  let infoMode: 'non-array' | 'ok' = 'non-array';
  let infoCalls = 0;
  const varFundingQueries: string[] = [];

  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') {
      // 刻意省略 E / T 时间戳，验证不得伪造 now() 掩盖陈旧（P2-5）
      return json({ bids: [['100', '10']], asks: [['101', '10']] });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') {
      return json({ symbol: u.searchParams.get('symbol'), markPrice: '100.5', indexPrice: '100.5', lastFundingRate: '0.0001', nextFundingTime: now + 3_600_000 });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') {
      infoCalls++;
      if (infoMode === 'non-array') return json({ code: -1003, msg: 'too many requests' });
      return json([{ symbol: 'TSLAUSDT', fundingIntervalHours: 1 }]);
    }
    if (u.hostname.includes('variational.io')) return json({ error: 'stats down' }, 503);
    return json({}, 404);
  };
  const varFetch = async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/api/funding/v2') {
      varFundingQueries.push(u.searchParams.get('instrument_type') ?? '');
      return json({ predicted_funding_rate: '0.0876', funding_interval_s: 3600, next_funding_time: now + 3_600_000 });
    }
    return json({}, 404);
  };

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  const fakeBn = new bn.FakeBinance();
  const bnBinding: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: bn.binding().accountId, accountMode: 'standard', credentialVersion: 1 };
  const baseBnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  // 模拟双向持仓等量多空（多 10 + 空 10，净额 0），验证不得坍缩为 position: null
  const hedgedBnConn = {
    ...baseBnConn,
    async instrument() {
      return {
        venue: 'binance' as const, symbol: 'TSLAUSDT', kind: 'linear-perpetual' as const,
        contractSize: '1', quantityStep: '0.01', minQuantity: '0.01', maxQuantity: '1000',
        maxMarketQuantity: '1000', tickSize: '0.01', minNotional: '5',
        settleAsset: 'USDT' as const, assetClass: 'equity' as const, catalogVersion: '1',
      };
    },
    async account() {
      return {
        venue: 'binance' as const, accountId: bnBinding.accountId, accountMode: 'standard',
        positionModes: { TSLAUSDT: 'hedge' as const }, receivedAt: now, openOrders: [],
        positions: [
          { symbol: 'TSLAUSDT', side: 'long' as const, quantity: '10' },
          { symbol: 'TSLAUSDT', side: 'short' as const, quantity: '10' },
        ],
      };
    },
  };

  // Lighter 盘口 rawSourceTime=null 但兼容字段 sourceTime=now（#60 共享契约第 2 条）
  const lighterVenueMarket = {
    async contract() {
      return { markPrice: '100.5', indexPrice: '100.5', fundingRate: '0.0001', fundingIntervalHours: 1, nextFundingAt: now + 3_600_000 };
    },
    async book() {
      return {
        bids: [{ price: '100', quantity: '10' }],
        asks: [{ price: '101', quantity: '10' }],
        rawSourceTime: null,
        sourceTime: now,
      };
    },
  };

  try {
    const readDetails = createNativeSpreadDetails({
      fetchImpl: fetchImpl as never,
      variationalFetch: varFetch as never,
      variationalSession: session,
      venueMarkets: { lighter: lighterVenueMarket },
      connectors: [hedgedBnConn],
      accounts: () => [bnBinding],
      now: () => now,
    });

    // 1) fundingInfo 返回非数组 -> Binance funding 留空不猜 8h；Var stats 失败 -> TSLA 仍查 perpetual_rwa_future；缺 depth.E -> quoteTime=null/quoteStale=true；双向等量多空 -> position !== null + warning
    const d1 = await readDetails({ symbol: 'TSLAUSDT', longVenue: 'binance', shortVenue: 'variational' });
    assert.equal(d1.long.funding.rate, null, 'fundingInfo 异常时不得猜 8h 展示伪年化');
    assert.equal(d1.long.funding.intervalHours, null);
    assert.equal(d1.long.quoteTime, null, 'Binance 深度缺 E/T 时不得回退 now() 伪造新鲜时间');
    assert.equal(d1.long.quoteStale, true);
    assert.ok(d1.long.position !== null, '双向等量多空不得坍缩为空仓 null');
    assert.equal(d1.long.position?.longQuantity, '10');
    assert.equal(d1.long.position?.shortQuantity, '10');
    assert.ok(d1.long.warnings.some(w => /双向等量持仓/.test(w)));
    assert.deepEqual(varFundingQueries, ['perpetual_rwa_future'], 'Var stats 失联时已知股票标的必须按 perpetual_rwa_future 查资金费');

    // 2) fundingInfo 恢复后立即重拉（上次非数组未写入 10m 缓存），准确拿到 1h
    infoMode = 'ok';
    const d2 = await readDetails({ symbol: 'TSLAUSDT', longVenue: 'binance', shortVenue: 'lighter' });
    assert.equal(infoCalls, 2);
    assert.equal(d2.long.funding.intervalHours, 1);
    assert.equal(d2.short.quoteTime, null, 'Lighter rawSourceTime=null 时不得用 receivedAt 伪装成交易所源时间 (#60)');
    assert.equal(d2.short.quoteStale, true);
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('原生详情不为股票或未核实身份套用加密合约静态吃单费', async () => {
  const now = Date.UTC(2026, 11, 30);
  const read = (base: string, verified?: boolean) => createNativeSpreadDetails({
    fetchImpl: async () => json({}, 503), variationalFetch: async () => json({}, 503),
    variationalSession: { tradingCredentials: () => null }, connectors: [], accounts: () => [], now: () => now,
    perpetualQuotes: () => verified === undefined ? [] : ['binance', 'gate'].map(exchange => ({
      exchange, symbol: base + (exchange === 'gate' ? '_USDT' : 'USDT'), base, quoteCurrency: 'USDT',
      assetClass: 'crypto', identityVerified: verified, identitySource: 'official-instrument-metadata',
      bid: 99, ask: 100, mark: 100, fundingRate: null, fundingIntervalHours: null, nextFundingAt: null, receivedAt: now,
    })),
  })({ symbol: base + 'USDT', longVenue: 'binance', shortVenue: 'gate' });
  for (const market of [await read('INTC'), await read('INTC', true), await read('BTC'), await read('BTC', false)]) {
    for (const leg of [market.long, market.short]) {
      assert.equal(leg.takerFee?.basis, 'missing');
      assert.equal(leg.takerFee?.percent, null);
    }
  }
  const crypto = await read('BTC', true);
  assert.deepEqual([crypto.long.takerFee?.percent, crypto.short.takerFee?.percent], [0.05, 0.05]);
});

test('#89 P1-4：native-spread/details 过期或超前监控资金费不得击穿缺周期/REST失败的 fail-closed 保护', async () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  let premStatus = 200;
  let infoStatus = 500;
  let monitorFundingAt = now - 180_000; // 180s > MONITOR_FUNDING_MAX_AGE_MS (120s)

  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/depth') {
      return json({ E: now - 100, bids: [['100', '50']], asks: [['100.1', '50']] });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/premiumIndex') {
      if (premStatus !== 200) return new Response('prem down', { status: premStatus });
      return json({ symbol: 'BTCUSDT', markPrice: '100.05', indexPrice: '100.05', lastFundingRate: '0.0002', nextFundingTime: now + 3_600_000, time: now });
    }
    if (u.hostname === 'fapi.binance.com' && u.pathname === '/fapi/v1/fundingInfo') {
      if (infoStatus !== 200) return new Response('info down', { status: infoStatus });
      return json([{ symbol: 'BTCUSDT', fundingIntervalHours: 8 }]);
    }
    if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/instruments-info') {
      return json({ retCode: 0, result: { list: [{ symbol: 'BTCUSDT', lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', maxOrderQty: '100' }, priceFilter: { tickSize: '0.1' }, fundingInterval: 480 }] } });
    }
    if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/orderbook') {
      return json({ retCode: 0, result: { s: 'BTCUSDT', ts: now - 100, b: [['100', '50']], a: [['100.1', '50']] } });
    }
    if (u.hostname === 'api.bybit.com' && u.pathname === '/v5/market/tickers') {
      return new Response('bybit ticker down', { status: 500 });
    }
    return json({}, 404);
  };

  const dir = mkdtempSync(join(tmpdir(), 'tp-native-spread-p1-4-'));
  const session = createVariationalSession({
    dir,
    now: () => now,
    fetcher: async () => json({}, 404),
    log: () => {},
  });
  try {
    const readDetails = createNativeSpreadDetails({
      fetchImpl: fetchImpl as never,
      variationalFetch: fetchImpl as never,
      variationalSession: session,
      connectors: [],
      accounts: () => [],
      now: () => now,
      perpetualQuotes: () => [
        {
          exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT',
          bid: 100, ask: 100.1, mark: 100.05,
          fundingRate: 0.0009, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000,
          receivedAt: monitorFundingAt, fundingAt: monitorFundingAt,
        },
        {
          exchange: 'bybit', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT',
          bid: 100, ask: 100.1, mark: 100.05,
          fundingRate: 0.0007, fundingIntervalHours: 8, nextFundingAt: now + 3_600_000,
          receivedAt: monitorFundingAt, fundingAt: monitorFundingAt,
        },
      ],
    });

    // 1) 过期监控快照 (>120s) + Binance fundingInfo 500 -> L855 & L1018 均拒绝过期快照，funding.rate 必须保持 null
    //    Bybit ticker 500 -> L931 & L1018 同样拒绝过期快照，funding.rate 保持 null
    const stale = await readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit' });
    assert.equal(stale.long.funding.rate, null, '过期 monitor 不得通过 L1018 兜底击穿 Binance 缺周期 fail-closed');
    assert.equal(stale.long.funding.intervalHours, null);
    assert.equal(stale.long.funding.source, null);
    assert.ok(stale.long.warnings.some(w => /结算周期暂不可用/.test(w)));
    assert.equal(stale.short.funding.rate, null, '过期 monitor 不得通过 L931/L1018 回退为 Bybit 伪资金费');
    assert.equal(stale.short.funding.source, null);

    // 2) 超前未来监控快照 (age < -5s) 同样 fail-closed
    monitorFundingAt = now + 10_000;
    const future = await readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit' });
    assert.equal(future.long.funding.rate, null, '超前 >5s 的监控资金费不得被当作新鲜数据使用');
    assert.equal(future.short.funding.rate, null);

    // 3) Binance REST 彻底失败 + 过期监控快照 -> L868 & L1018 均拒绝
    premStatus = 500;
    monitorFundingAt = now - 150_000;
    const restFailStale = await readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit' });
    assert.equal(restFailStale.long.funding.rate, null);
    assert.equal(restFailStale.long.funding.source, null);

    // 4) 监控快照在新鲜窗口内（age = 10s <= 120s）且 REST 失败 -> 允许正常回退 source: 'monitor'
    monitorFundingAt = now - 10_000;
    const freshFallback = await readDetails({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit' });
    assert.equal(freshFallback.long.funding.source, 'monitor');
    assert.equal(freshFallback.long.funding.rate, 0.0009);
    assert.equal(freshFallback.short.funding.source, 'monitor');
    assert.equal(freshFallback.short.funding.rate, 0.0007);
  } finally {
    session.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
