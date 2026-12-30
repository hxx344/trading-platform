import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { ASSET_DB_FILE, openAssetDb } from '../src/asset/db.ts';
import { importLedger } from '../src/asset/import.ts';
import { COINGECKO_QUOTES } from '../src/asset/sources/quotes.ts';
import { createAssetStore, type AssetCredentialFallback, type AssetReusedBitgetCredential } from '../src/asset/store.ts';
import { connectionExchange, parseConnection } from '../src/asset/validation.ts';
import { BITGET_ACCOUNT_FILE, createBitgetAccount } from '../src/live/bitget-account.ts';
import { createCredentialReuseManager, hashGateUid } from '../src/service/credential-reuse.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';

const initial = Date.parse('2026-11-15T12:00:00Z');
const token = '0x' + 'c1'.repeat(20), recipient = '0x' + 'f2'.repeat(20), other = '0x' + 'a3'.repeat(20);
const key = { exchange: 'bitget', apiKey: 'example-key', apiSecret: 'example-secret', passphrase: 'example-phrase' };
const userId = '123456789', signal = () => new AbortController().signal;
const net = { chain: 'ArbitrumOne', contractAddress: token, minDepositAmount: '0.000000000000000003', needTag: 'false', rechargeable: 'true',
  withdrawable: 'false', congestion: 'normal', withdrawFee: '15', extraWithdrawFee: '0.02' };
const coin = { coin: 'ARB', transfer: 'true', chains: [net, { ...net, chain: 'BEP20', contractAddress: other }] };
const rights = { userId, permType: 'read-only', permissions: ['uta_mgt', 'uta_trade'] };
const tradeRights = { userId, permType: 'read-and-write', permissions: ['uta_mgt', 'uta_trade'] };
const classic = { userId, authorities: ['stor', 'wtor', 'p2pr'] };
const settings = { uid: userId, accountMode: 'unified' };
const utaAssets = { accountEquity: '10011.74', usdtEquity: '10011.74', assets: [{ coin: 'USDT', equity: '10011.74', usdValue: '10011.74' }] };
const classicBalances = [
  { accountType: 'spot', usdtBalance: '2500.00' },
  { accountType: 'futures', usdtBalance: '7500.00' },
];
const info3 = '/api/v3/account/info', mode = '/api/v3/account/settings', addr3 = '/api/v3/account/deposit-address', coins3 = '/api/v3/market/coins';
const assets3 = '/api/v3/account/assets', funding3 = '/api/v3/account/funding-assets', tickers3 = '/api/v3/market/tickers';
const info2 = '/api/v2/spot/account/info', addr2 = '/api/v2/spot/wallet/deposit-address', coins2 = '/api/v2/spot/public/coins';
const allBal2 = '/api/v2/account/all-account-balance';
const address = { coin: 'ARB', chain: 'arbitrumone', address: recipient, tag: null };
const fixtures = new Map<string, unknown>([
  [info3, rights], [mode, settings], [assets3, utaAssets], [funding3, []],
  [info2, classic], [allBal2, classicBalances],
  [coins2, [coin]], [coins3, [coin]], [addr2, address], [addr3, address],
]);
const success = (data: unknown, at: number, headers: Record<string, string> = {}) => Response.json({ code: '00000', requestTime: at, data },
  { headers: { date: new Date(at).toUTCString(), ...headers } });
type Handler = (url: URL, at: number, abort: AbortSignal) => Response | Promise<Response>;
async function setup(t: TestContext, options: {
  credentialFallback?: AssetCredentialFallback;
  expectedKey?: { apiKey: string; apiSecret: string; passphrase: string };
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tp-bitget-proof-')), from = join(root, 'ledger.sqlite'), dataDir = join(root, 'data');
  writeWorkbenchLedger(from, { now: initial }); importLedger({ from, owner: OWNER, dataDir, now: () => initial });
  writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64), { flag: 'wx', mode: 0o600 });
  const file = join(dataDir, ASSET_DB_FILE), w = { at: initial, calls: [] as string[], handle: null as Handler | null };
  const credRef = { current: options.expectedKey ?? key };
  const store = createAssetStore(file, {
    now: () => w.at,
    ...(options.credentialFallback ? { credentialFallback: options.credentialFallback } : {}),
    fetch: async (raw, init = {}) => {
      const url = new URL(String(raw)), path = url.pathname, headers = new Headers(init.headers);
      if (String(raw) === COINGECKO_QUOTES) {
        assert.equal(init.method, 'GET');
        w.calls.push('coingecko');
        if (w.handle) return w.handle(url, w.at, init.signal!);
        const sec = Math.floor(w.at / 1000);
        return Response.json({
          'virtual-protocol': { usd: 1, last_updated_at: sec },
          tether: { usd: 1.001, last_updated_at: sec },
          'usd-coin': { usd: 1, last_updated_at: sec },
        });
      }
      if (url.hostname === 'api.frankfurter.dev') {
        return Response.json({ base: 'USD', quote: 'CNY', rate: 7.2, date: '2026-11-15' });
      }
      assert.equal(url.origin, 'https://api.bitget.com'); assert.ok(fixtures.has(path) || path === tickers3, `unexpected path ${path}`);
      assert.equal(init.method, 'GET'); assert.equal(init.body, undefined); assert.equal(init.redirect, 'manual'); assert.equal(init.cache, 'no-store');
      if (path === addr2 || path === addr3) {
        assert.deepEqual([...url.searchParams.keys()], ['coin', 'chain']); assert.equal(url.searchParams.get('coin'), coin.coin);
        assert.ok(['ArbitrumOne', 'BEP20'].includes(url.searchParams.get('chain')!));
      } else if (path === tickers3) {
        assert.equal(url.searchParams.get('category'), 'SPOT');
      } else assert.equal(url.search, '');
      if (path === coins2 || path === coins3 || path === tickers3) assert.deepEqual([...headers.keys()], ['accept']);
      else {
        assert.equal(headers.get('ACCESS-KEY'), credRef.current.apiKey);
        assert.equal(headers.get('ACCESS-PASSPHRASE'), credRef.current.passphrase);
        assert.equal(headers.get('ACCESS-TIMESTAMP'), String(w.at));
        assert.equal(headers.get('ACCESS-SIGN'), createHmac('sha256', credRef.current.apiSecret).update(w.at + 'GET' + path + url.search).digest('base64'));
      }
      w.calls.push(path);
      return w.handle ? w.handle(url, w.at, init.signal!) : success(fixtures.get(path), w.at);
    },
  });
  const db = openAssetDb(file, { mode: 'service' });
  t.after(() => { db.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const read = (abort = signal()) => store.bitgetDepositProof('ARB', 'arbitrum', token, abort);
  const saved = () => db.prepare("SELECT encrypted FROM connections WHERE exchange='bitget'").get<{ encrypted: string }>()?.encrypted;
  return { store, db, w, read, saved, dataDir, credRef };
}

test('Bitget 验证并同步总资产估值入明细与快照，同一凭据重连保留代际，断开保留旧估值', async t => {
  const { store, db, read, w, saved } = await setup(t);
  const before = await store.ledger();
  const snapshots = () => db.prepare('SELECT date,data FROM snapshots ORDER BY date').rows();
  const beforeTotal = before.summary!.valuation.total;
  assert.equal(before.ledger?.connections.bitget.configured, false);
  await assert.rejects(read(), /Bitget/); assert.deepEqual(w.calls, []);
  assert.equal(connectionExchange('bitget'), null);
  assert.throws(() => parseConnection({ ...key, accountMode: 'auto' }), /accountMode/);
  const connected = await store.connect(key);
  assert.deepEqual(w.calls, [info3, mode, assets3, funding3]);
  const bgRow = connected.ledger?.assets.find(a => a.mode === 'bitget');
  assert.ok(bgRow);
  assert.equal(bgRow.value, 10011.74);
  assert.equal(bgRow.status, '只读同步 · 估值时间');
  assert.equal(Number((connected.summary!.valuation.total - beforeTotal).toFixed(2)), 10011.74);
  assert.ok(snapshots().length >= 1);
  assert.deepEqual(connected.ledger?.connections.bitget, {
    configured: true,
    lastSync: new Date(w.at).toISOString(),
    scope: '统一账户净权益 + 资金账户（USD）与充值核验',
    accountMode: 'uta',
    label: key.apiKey.slice(-4),
    error: null,
  });
  const encrypted = saved()!;
  assert.ok(encrypted.length > 64);
  for (const privateValue of [key.apiKey, key.apiSecret, key.passphrase, userId, recipient]) {
    assert.ok(!JSON.stringify(connected).includes(privateValue)); assert.ok(!encrypted.includes(privateValue));
  }
  w.at += 2000;
  const [proof, same] = await Promise.all([read(), read()]);
  assert.equal(proof, same);
  assert.deepEqual(proof, { symbol: 'ARB', chain: 'arbitrum', contract: token, minDeposit: net.minDepositAmount, at: w.at, expiresAt: w.at + 60_000 });
  assert.deepEqual(w.calls, [info3, mode, assets3, funding3, info3, mode, coins3, addr3]);
  assert.equal(store.bitgetDepositRecipient(proof), recipient); assert.equal(store.bitgetDepositCurrent({ ...proof }), false);
  w.at += 2000; await store.connect(key); assert.equal(saved(), encrypted); assert.ok(store.bitgetDepositCurrent(proof));
  const disconnected = await store.disconnect({ exchange: 'bitget' });
  assert.equal(disconnected.ledger?.connections.bitget.configured, false);
  assert.equal(disconnected.ledger?.connections.bitget.accountMode, undefined);
  assert.equal(disconnected.ledger?.assets.find(a => a.mode === 'bitget')?.value, 10011.74);
  assert.equal(disconnected.ledger?.assets.find(a => a.mode === 'bitget')?.status, '已断开 · 保留旧值');
  assert.equal(store.bitgetDepositCurrent(proof), false); assert.equal(saved(), undefined);
});

test('Bitget Classic 只接受明确的只读权限，UTA 严格验证账户模式、UID 与管理读权，不跨版本回退', async t => {
  const { store, w, read, saved } = await setup(t);
  for (const [path, value, accountMode, expected] of [
    [info3, { ...rights, permType: 'read-and-write' }, 'uta', [info3]],
    [info3, { ...rights, permType: 'readonly' }, 'uta', [info3]],
    [info3, { ...rights, permissions: ['uta_mgt', 'withdraw'] }, 'uta', [info3]],
    [info3, { ...rights, permissions: [] }, 'uta', [info3]],
    [mode, { ...settings, uid: '999' }, 'uta', [info3, mode]],
    ...['upgrading', 'switching', 'hybrid'].map(accountMode => [mode, { ...settings, accountMode }, 'uta', [info3, mode]] as const),
    ...[[], ['stor', 'p2p'], ['future_read'], ['stor', 'wwow']].map(authorities => [info2, { ...classic, authorities }, 'classic', [info2]] as const),
  ] as const) {
    w.calls.length = 0;
    w.handle = (url, at) => success(url.pathname === path ? value : fixtures.get(url.pathname), at);
    await assert.rejects(store.connect({ ...key, accountMode }), /Bitget/);
    assert.deepEqual(w.calls, expected); assert.equal(saved(), undefined);
    w.at += 2000;
  }
  w.calls.length = 0; w.handle = null;
  const classicConnected = await store.connect({ ...key, accountMode: 'classic' }); w.at += 2000;
  assert.equal(Number(classicConnected.ledger?.assets.find(a => a.mode === 'bitget')?.value?.toFixed(2)), 10010);
  assert.equal(store.bitgetDepositRecipient(await read()), recipient);
  assert.deepEqual(w.calls, [info2, allBal2, 'coingecko', info2, coins2, addr2]);
});

test('Bitget 充值逐链核对，拒绝重复身份、费用、最低额缺失、附言、停充和默认链，提现费用不影响证明', async t => {
  const { store, w, read } = await setup(t); await store.connect(key);
  const network = (fields: Record<string, unknown>) => [{ ...coin, chains: [{ ...net, ...fields }] }];
  for (const data of [
    [coin, coin], [{ ...coin, transfer: 'false' }], [{ ...coin, chains: [net, { ...net, chain: 'arbitrumone' }] }],
    [coin, { coin: 'OTHER', chains: [{ ...net, rechargeable: 'false' }] }],
    ...[{ minDepositAmount: null }, { minDepositAmount: '1e-3' }, { needTag: 'true' }, { rechargeable: 'false' },
      { contractAddress: other }, { chain: 'ARBITRUM' }, { congestion: 'congested' }, { depositFee: '0.25' }, { extraDepositFee: '' }].map(network),
  ]) {
    w.at += 65_000; w.calls.length = 0;
    w.handle = (url, at) => success(url.pathname === coins3 ? data : fixtures.get(url.pathname), at);
    await assert.rejects(read(), /Bitget/); assert.ok(!w.calls.includes(addr3));
  }
  for (const fields of [{ coin: 'OTHER' }, { coin: undefined }, { chain: 'Arbitrum' }, { chain: undefined }, { address: token },
    { address: '0x' + '00'.repeat(20) }, { address: '0xf' }, { tag: '0' }, { memo: 'memo' }, { tag: undefined }]) {
    w.at += 65_000; w.handle = (url, at) => success(url.pathname === addr3 ? { ...address, ...fields } : fixtures.get(url.pathname), at);
    await assert.rejects(read(), /Bitget/);
  }
  w.at += 65_000;
  w.handle = (url, at) => success(fixtures.get(url.pathname), at, url.pathname === mode ? { age: '2' } : {});
  const proof = await read();
  assert.equal(w.at - proof.at, 2999); assert.equal(store.bitgetDepositRecipient(proof), recipient);
  w.at = proof.expiresAt; assert.equal(store.bitgetDepositCurrent(proof), false);
  w.at -= 1000; assert.equal(store.bitgetDepositCurrent(proof), false);
});

test('Bitget 明确拒权撤销已发证明，拒绝前的权限缓存无法恢复连接或地址', async t => {
  const { store, w, read } = await setup(t); await store.connect(key); w.at += 2000;
  const original = await read();
  w.handle = (url, at) => success(url.pathname === info3 ? { ...rights, permType: 'read-and-write' } : fixtures.get(url.pathname), at);
  await assert.rejects(store.connect(key), /只读/);
  assert.equal(store.bitgetDepositRecipient(original), undefined);
  const deniedAt = w.at; w.at += 4000;
  w.handle = (url, at) => success(fixtures.get(url.pathname), url.pathname === info3 ? deniedAt : at);
  await assert.rejects(store.connect(key), /Bitget/); await assert.rejects(read(), /Bitget/);
  w.at += 4000; w.handle = null;
  const renewed = await read();
  assert.ok(store.bitgetDepositCurrent(renewed));
  w.handle = () => Response.json({ code: '40037', msg: key.apiSecret }, { status: 400 });
  const failure = await store.bitgetDepositProof('ARB', 'bsc', other, signal()).then(() => '', error => String(error.stack));
  assert.ok(failure.includes('Bitget') && !failure.includes(key.apiSecret)); assert.equal(store.bitgetDepositCurrent(renewed), false);
  for (const rejection of [new Response(null, { status: 401 }), new Response(null, { status: 403 }),
    ...['25620', '40024', '40026', '40031'].map(code => Response.json({ code }, { status: 400 }))]) {
    w.at += 4000; w.handle = null;
    const active = await read();
    w.handle = () => rejection;
    await assert.rejects(store.bitgetDepositProof('ARB', 'bsc', other, signal()), /Bitget/);
    assert.equal(store.bitgetDepositRecipient(active), undefined);
  }
  w.at += 4000; w.handle = null;
  const active = await read();
  w.handle = (url, at) => success(url.pathname === mode ? { ...settings, uid: '999' } : fixtures.get(url.pathname), at);
  await assert.rejects(store.connect(key), /Bitget/);
  assert.equal(store.bitgetDepositCurrent(active), false);
});

test('Bitget 连接验证和币链扫描共用限流退避，重试期限到达才再发请求', async t => {
  const { store, w, read } = await setup(t);
  await store.connect(key); w.at += 2000;
  const limited = () => new Response(key.passphrase, { status: 429, headers: { 'retry-after': '90' } });
  const safe = (e: unknown) => e instanceof Error && e.message.includes('Bitget') &&
    ![key.passphrase, key.apiSecret, key.apiKey].some(secret => String(e.stack).includes(secret));
  w.handle = limited;
  await assert.rejects(store.connect(key), safe);
  const afterConnect = w.calls.length;
  w.at += 89_999;
  await assert.rejects(read(), safe); await assert.rejects(store.connect(key), safe);
  assert.equal(w.calls.length, afterConnect);
  w.at++; w.handle = null;
  const first = await read();
  assert.equal(store.bitgetDepositRecipient(first), recipient);
  w.handle = limited;
  await assert.rejects(store.bitgetDepositProof('ARB', 'bsc', other, signal()), safe);
  const afterScan = w.calls.length;
  w.at += 89_999;
  await assert.rejects(store.connect(key), safe); await assert.rejects(read(), safe);
  assert.equal(w.calls.length, afterScan);
  w.at++; w.handle = null;
  await store.connect(key); assert.deepEqual(w.calls.slice(afterScan), [info3, mode, assets3, funding3]);
});

test('Bitget 配置状态只读本地库和密钥，损坏、断开和关闭后均不可用', async t => {
  const { store, w, db, saved } = await setup(t);
  assert.equal(store.bitgetDepositConnected(), false); assert.deepEqual(w.calls, []);
  await store.connect(key); w.calls.length = 0;
  assert.ok(store.bitgetDepositConnected());
  const ciphertext = saved()!;
  const replace = (encrypted: string) => db.prepare("UPDATE connections SET encrypted=? WHERE exchange='bitget'").bind(encrypted).run();
  replace('malformed'); assert.equal(store.bitgetDepositConnected(), false);
  replace(ciphertext); assert.ok(store.bitgetDepositConnected());
  await store.disconnect({ exchange: 'bitget' }); assert.equal(store.bitgetDepositConnected(), false);
  store.close(); assert.equal(store.bitgetDepositConnected(), false);
  assert.deepEqual(w.calls, []);
});

test('Bitget 估值解析：UTA 叠加资金账户币种折算，Classic 拒绝汇总行与重复账户类型', async t => {
  const { store, w } = await setup(t);
  w.handle = (url, at) => {
    if (url.pathname === funding3) {
      return success([
        { coin: 'USDT', balance: '500' },
        { coin: 'BGB', balance: '100' },
      ], at);
    }
    if (url.pathname === tickers3) {
      return success([{ symbol: 'BGBUSDT', lastPrice: '5', ts: String(at) }], at);
    }
    if (String(url) === COINGECKO_QUOTES) {
      const sec = Math.floor(at / 1000);
      return Response.json({
        'virtual-protocol': { usd: 1, last_updated_at: sec },
        tether: { usd: 1, last_updated_at: sec },
        'usd-coin': { usd: 1, last_updated_at: sec },
      });
    }
    return success(fixtures.get(url.pathname), at);
  };
  const utaRes = await store.connect(key);
  const bgAsset = utaRes.ledger?.assets.find(a => a.mode === 'bitget')!;
  // 10011.74 (UTA equity) + 500 (USDT funding) + 100 * 5 (BGB funding) = 11011.74
  assert.equal(Number(bgAsset.value?.toFixed(2)), 11011.74);
  assert.equal(bgAsset.details?.some(d => d.account === '资金账户' && d.coin === 'BGB'), true);

  await store.disconnect({ exchange: 'bitget' });
  w.at += 2000;
  for (const badClassic of [
    [{ accountType: 'spot', usdtBalance: '100' }, { accountType: 'total', usdtBalance: '100' }],
    [{ accountType: 'spot', usdtBalance: '100' }, { accountType: 'SPOT', usdtBalance: '200' }],
  ]) {
    w.handle = (url, at) => success(url.pathname === allBal2 ? badClassic : fixtures.get(url.pathname), at);
    await assert.rejects(store.connect({ ...key, accountMode: 'classic' }), /Bitget/);
    w.at += 2000;
  }
});

test('Bitget 跨模块只读复用：支持交易密钥估值与充值核验、原位升级手动行、独立连接优先与 L207/L209 即时撤销', async t => {
  let reused: AssetReusedBitgetCredential | null = {
    apiKey: 'native-bg-key-9988',
    apiSecret: 'native-bg-sec-7766',
    passphrase: 'native-bg-pass-5544',
    accountMode: 'uta',
    uid: userId,
    sourceId: 'native-spread:bitget',
    sourceLabel: '原生跨所 · Bitget 交易 API',
    revision: 'native-spread:bitget:uta:123456789:1',
  };
  const fallback: AssetCredentialFallback = {
    gate: () => null,
    hyperliquid: () => null,
    bitget: () => reused,
    revision: () => reused?.revision ?? 'off',
  };
  const { store, db, w, read, saved, dataDir, credRef } = await setup(t, {
    credentialFallback: fallback,
    expectedKey: { apiKey: reused.apiKey, apiSecret: reused.apiSecret, passphrase: reused.passphrase },
  });

  // 预插一条手动 Bitget 行，验证首次复用同步原位升级而不重复新增行
  db.prepare('INSERT INTO assets(id,data) VALUES(?,?)').bind(
    'row-99',
    JSON.stringify({ id: 'row-99', project: 'Bitget', kind: '资产', quantity: 100, price: 1, value: 100, cell: 'B99', mode: 'manual', updatedAt: '2026-11-01T00:00:00+08:00', status: '手动估值' }),
  ).run();

  w.handle = (url, at) => {
    if (url.pathname === info3) return success(tradeRights, at);
    return success(fixtures.get(url.pathname), at);
  };

  // 1. 复用态：ledger 标注已互通，connections 表为空，充值证明与资产估值同步均生效
  const initialView = (await store.ledger()).ledger!;
  assert.equal(initialView.connections.bitget.configured, true);
  assert.equal(initialView.connections.bitget.reusedFrom, 'native-spread:bitget');
  assert.equal(initialView.connections.bitget.accountMode, 'uta');
  assert.equal(store.bitgetDepositConnected(), true);
  assert.equal(saved(), undefined);

  const proof1 = await read();
  assert.equal(store.bitgetDepositRecipient(proof1), recipient);

  w.at += 35_000;
  const synced = (await store.sync({})).ledger!;
  const bgRows = synced.assets.filter(a => a.mode === 'bitget' || a.project.toLowerCase() === 'bitget');
  assert.equal(bgRows.length, 1, '已有手动 Bitget 行须原位升级，不得重复生成两行');
  assert.equal(bgRows[0]!.id, 'row-99');
  assert.equal(bgRows[0]!.mode, 'bitget');
  assert.equal(bgRows[0]!.value, 10011.74);
  assert.equal(saved(), undefined, '跨模块复用绝不向 asset.sqlite connections 表写入密钥');

  // 2. 仍严格校对 expectedUid 与 uta_mgt：UID 错配或缺少 uta_mgt 即刻触发 L209 拒权并撤销已发证明
  w.at += 2_000;
  const proof2 = await read();
  assert.equal(store.bitgetDepositCurrent(proof2), true);

  w.at += 35_000;
  w.handle = (url, at) => {
    if (url.pathname === info3) return success({ ...tradeRights, userId: '999999' }, at);
    return success(fixtures.get(url.pathname), at);
  };
  const deniedSync = (await store.sync({})).ledger!;
  assert.equal(store.bitgetDepositCurrent(proof2), false, 'L209：估值同步收到拒权须立即撤销已发充值证明');
  assert.match(deniedSync.connections.bitget.error ?? '', /Bitget/);

  // 拒权前的旧缓存响应（at <= deniedAt）不得恢复证明
  const deniedAt = w.at;
  w.at += 4_000;
  w.handle = (url, at) => success(url.pathname === info3 ? tradeRights : fixtures.get(url.pathname), url.pathname === info3 ? deniedAt : at);
  await assert.rejects(read(), /Bitget/);

  // 晚于 deniedAt 的新鲜响应恢复正常
  w.at += 4_000;
  w.handle = (url, at) => success(url.pathname === info3 ? tradeRights : fixtures.get(url.pathname), at);
  const proof3 = await read();
  assert.equal(store.bitgetDepositCurrent(proof3), true);

  // 3. L207：切换复用版本 / onCredentialReuseChange / 关闭复用立即撤销已发证明，且下次同步收敛断开状态
  reused = { ...reused, revision: 'native-spread:bitget:uta:123456789:2' };
  store.onCredentialReuseChange?.();
  assert.equal(store.bitgetDepositCurrent(proof3), false);

  // L209：切换重置后，新响应时间须严格晚于重置时刻
  w.at += 1_000;
  const proof4 = await read();
  assert.equal(store.bitgetDepositCurrent(proof4), true);
  reused = null;
  assert.equal(store.bitgetDepositConnected(), false);
  assert.equal(store.bitgetDepositCurrent(proof4), false);

  w.at += 35_000;
  const afterOff = (await store.sync({})).ledger!;
  assert.equal(afterOff.connections.bitget.configured, false);
  assert.equal(afterOff.connections.bitget.error, null);
  assert.equal(afterOff.assets.find(a => a.mode === 'bitget')?.status, '已断开 · 保留旧值');

  // 4. 独立连接优先：独立密文损坏或主密钥文件缺失时，绝不静默降级回退到复用源
  reused = {
    apiKey: 'native-bg-key-9988',
    apiSecret: 'native-bg-sec-7766',
    passphrase: 'native-bg-pass-5544',
    accountMode: 'uta',
    uid: userId,
    sourceId: 'native-spread:bitget',
    sourceLabel: '原生跨所 · Bitget 交易 API',
    revision: 'native-spread:bitget:uta:123456789:3',
  };
  credRef.current = key;
  w.handle = null;
  await store.connect(key);
  assert.equal(store.ownConnectionFlags?.().bitget, true);
  const savedCipher = saved()!;
  db.prepare("UPDATE connections SET encrypted='corrupted' WHERE exchange='bitget'").run();
  assert.equal(store.bitgetDepositConnected(), false, '独立密文损坏时绝不回退到复用源');
  db.prepare("UPDATE connections SET encrypted=? WHERE exchange='bitget'").bind(savedCipher).run();
  assert.equal(store.bitgetDepositConnected(), true);
  unlinkSync(join(dataDir, CREDENTIAL_KEY_FILE));
  assert.equal(store.bitgetDepositConnected(), false, '主密钥缺失时绝不回退到复用源');
});

test('Bitget 存量库升级兼容：已有独立连接但无 mode=bitget 行或仅有手动 Bitget 行时，sync 自动建行/原位升级并刷新口径', async t => {
  const { store, db, w } = await setup(t);
  await store.connect(key);
  // 模拟 v0.433.1 存量库状态：connections 有 bitget，bitget-status 保留旧 scope，但 assets 无 mode='bitget' 行，仅有一条手动 Bitget 行
  db.prepare("DELETE FROM assets WHERE json_extract(data, '$.mode') = 'bitget'").run();
  db.prepare("UPDATE settings SET value=? WHERE key='bitget-status'").bind(
    JSON.stringify({ configured: true, accountMode: 'uta', lastSync: new Date(w.at).toISOString(), error: null, scope: '统一账户充值核验' }),
  ).run();
  db.prepare('INSERT INTO assets(id,data) VALUES(?,?)').bind(
    'row-legacy-bg',
    JSON.stringify({ id: 'row-legacy-bg', project: 'Bitget', kind: '资产', quantity: 50, price: 1, value: 50, cell: 'B50', mode: 'manual', updatedAt: '2026-11-01T00:00:00+08:00', status: '手动估值' }),
  ).run();

  w.at += 35_000;
  const upgraded = (await store.sync({})).ledger!;
  assert.equal(upgraded.connections.bitget.error, null);
  assert.equal(upgraded.connections.bitget.scope, '统一账户净权益 + 资金账户（USD）与充值核验');
  const upgradedRow = upgraded.assets.find(a => a.id === 'row-legacy-bg');
  assert.ok(upgradedRow);
  assert.equal(upgradedRow.mode, 'bitget');
  assert.equal(upgradedRow.value, 10011.74);

  // 无任何 Bitget 行时，sync 自动新建 mode='bitget' 行
  db.prepare("DELETE FROM assets WHERE id='row-legacy-bg'").run();
  w.at += 35_000;
  const recreated = (await store.sync({})).ledger!;
  assert.equal(recreated.connections.bitget.error, null);
  assert.equal(recreated.assets.find(a => a.mode === 'bitget')?.value, 10011.74);
});

test('Bitget 独立连接同步失败路径：重复行拒覆、密文损坏不回退复用源、拒权即时撤销充值证明并拒收旧缓存', async t => {
  const reused: AssetReusedBitgetCredential = {
    apiKey: 'native-bg-fallback-1111',
    apiSecret: 'native-bg-fallback-2222',
    passphrase: 'native-bg-fallback-3333',
    accountMode: 'uta',
    uid: userId,
    sourceId: 'native-spread:bitget',
    sourceLabel: '原生跨所 · Bitget 交易 API',
    revision: 'native-spread:bitget:uta:hash002:1',
  };
  const fallback: AssetCredentialFallback = {
    gate: () => null,
    hyperliquid: () => null,
    bitget: () => reused,
    revision: () => reused.revision,
  };
  const { store, db, w, read } = await setup(t, { credentialFallback: fallback });
  await store.connect(key);
  w.at += 1_000;
  const proof1 = await read();
  assert.equal(store.bitgetDepositCurrent(proof1), true);

  // 1. 存在重复 Bitget 行时拒绝覆盖并保留旧估值
  db.prepare('INSERT INTO assets(id,data) VALUES(?,?)').bind(
    'row-dup-bg',
    JSON.stringify({ id: 'row-dup-bg', project: 'Bitget', kind: '资产', quantity: 10, price: 1, value: 10, cell: 'B88', mode: 'manual', updatedAt: '2026-11-01T00:00:00+08:00', status: '手动估值' }),
  ).run();
  w.at += 35_000;
  const dupRes = (await store.sync({})).ledger!;
  assert.equal(dupRes.connections.bitget.error, '已有多条交易所资产，请先合并重复记录');
  assert.equal(dupRes.assets.find(a => a.mode === 'bitget')?.value, 10011.74);
  assert.equal(dupRes.assets.find(a => a.mode === 'bitget')?.status, '同步失败 · 保留旧值');
  db.prepare("DELETE FROM assets WHERE id='row-dup-bg'").run();

  // 2. 独立连接同步收到 PositionsPermissionError（变为 read-and-write）时立即撤销已发充值证明，且拒收 <= deniedAt 旧缓存
  w.at += 35_000;
  w.handle = (url, at) => success(url.pathname === info3 ? tradeRights : fixtures.get(url.pathname), at);
  const deniedRes = (await store.sync({})).ledger!;
  assert.equal(store.bitgetDepositCurrent(proof1), false, '独立连接同步拒权须联动撤销已发充值证明');
  assert.match(deniedRes.connections.bitget.error ?? '', /只读|Bitget/);
  const deniedAt = w.at;

  w.at += 35_000;
  w.handle = (url, at) => success(fixtures.get(url.pathname), url.pathname === info3 ? deniedAt : at);
  const staleRes = (await store.sync({})).ledger!;
  assert.match(staleRes.connections.bitget.error ?? '', /Bitget/, '独立连接同步不得接受早于或等于 deniedAt 的旧缓存');

  w.at += 35_000;
  w.handle = null;
  const recoveredRes = (await store.sync({})).ledger!;
  assert.equal(recoveredRes.connections.bitget.error, null);
  assert.equal(recoveredRes.assets.find(a => a.mode === 'bitget')?.value, 10011.74);

  // 3. 独立密文损坏时只报 Bitget 错误并保留旧值，绝不降级回退到可用复用源
  db.prepare("UPDATE connections SET encrypted='corrupted-cipher' WHERE exchange='bitget'").run();
  w.at += 35_000;
  const corruptRes = (await store.sync({})).ledger!;
  assert.equal(corruptRes.connections.bitget.reusedFrom, undefined);
  assert.match(corruptRes.connections.bitget.error ?? '', /Bitget/);
  assert.equal(corruptRes.assets.find(a => a.mode === 'bitget')?.value, 10011.74);
  assert.equal(corruptRes.assets.find(a => a.mode === 'bitget')?.status, '同步失败 · 保留旧值');
});

test('Bitget L207/L209 并发交错：onCredentialReuseChange 立即中止在途复用同步且拒绝 off->on 回写与重置前旧缓存', async t => {
  const baseReused: AssetReusedBitgetCredential = {
    apiKey: 'native-bg-race-1111',
    apiSecret: 'native-bg-race-2222',
    passphrase: 'native-bg-race-3333',
    accountMode: 'uta',
    uid: userId,
    sourceId: 'native-spread:bitget',
    sourceLabel: '原生跨所 · Bitget 交易 API',
    revision: 'native-spread:bitget:uta:hash001:1',
  };
  let reused: AssetReusedBitgetCredential | null = baseReused;
  const fallback: AssetCredentialFallback = {
    gate: () => null,
    hyperliquid: () => null,
    bitget: () => reused,
    revision: () => reused?.revision ?? 'off',
  };
  const { store, w } = await setup(t, {
    credentialFallback: fallback,
    expectedKey: { apiKey: baseReused.apiKey, apiSecret: baseReused.apiSecret, passphrase: baseReused.passphrase },
  });

  let assetsStarted!: () => void;
  const assetsGate = new Promise<void>(resolve => { assetsStarted = resolve; });
  let releaseAssets!: () => void;
  const waitRelease = new Promise<void>(resolve => { releaseAssets = resolve; });
  let abortedInFlight = false;

  w.handle = async (url, at, abort) => {
    if (url.pathname === info3) return success(tradeRights, at);
    if (url.pathname === assets3) {
      assetsStarted();
      abort.addEventListener('abort', () => { abortedInFlight = true; }, { once: true });
      await waitRelease;
      return success({ ...utaAssets, accountEquity: '99999.00' }, at);
    }
    return success(fixtures.get(url.pathname), at);
  };

  w.at += 35_000;
  const inFlightSync = store.sync({});
  await assetsGate;

  // 在途期间执行 off -> on（同一 revision），onCredentialReuseChange 须立即中止在途请求并禁止旧值回写
  w.at += 1_000;
  const resetAt = w.at;
  reused = null;
  store.onCredentialReuseChange?.();
  assert.equal(abortedInFlight, true, 'onCredentialReuseChange 须立即中止在途复用估值同步');
  reused = baseReused;
  releaseAssets();
  const afterRace = (await inFlightSync).ledger!;
  assert.equal(afterRace.assets.find(a => a.mode === 'bitget'), undefined, '被中止的撤销前在途请求不得在 off->on 后写回旧数据');
  assert.equal(afterRace.connections.bitget.error, null, '被抢占中止的在途请求不得向新复用代次写入旧错误');

  // L209：重置后的新一轮同步仍不得接纳 at <= resetAt 的旧缓存响应（且 bypassThrottleOnce 跳过 30s 节流）
  w.at += 1_000;
  w.handle = (url, at) => {
    if (url.pathname === info3) return success(tradeRights, resetAt);
    return success(fixtures.get(url.pathname), at);
  };
  const staleRes = (await store.sync({})).ledger!;
  assert.equal(staleRes.assets.find(a => a.mode === 'bitget'), undefined, '早于或等于重置时刻的旧缓存不得落盘');
  assert.match(staleRes.connections.bitget.error ?? '', /Bitget/);

  // 晚于 resetAt 的新鲜响应恢复正常
  w.at += 35_000;
  w.handle = (url, at) => success(url.pathname === info3 ? tradeRights : fixtures.get(url.pathname), at);
  const freshRes = (await store.sync({})).ledger!;
  assert.equal(freshRes.assets.find(a => a.mode === 'bitget')?.value, 10011.74);
  assert.equal(freshRes.connections.bitget.error, null);
});

test('Bitget 端到端 L207 与零明文 UID 落盘：真实 createBitgetAccount + createCredentialReuseManager + createAssetStore', async t => {
  const nativeKey = { apiKey: 'live-bg-key-9900', apiSecret: 'live-bg-sec-8800', passphrase: 'live-bg-pass-7700' };
  const root = mkdtempSync(join(tmpdir(), 'tp-bitget-e2e-'));
  const from = join(root, 'ledger.sqlite'), dataDir = join(root, 'data');
  writeWorkbenchLedger(from, { now: initial });
  importLedger({ from, owner: OWNER, dataDir, now: () => initial });
  writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64), { flag: 'wx', mode: 0o600 });

  let clock = initial;
  let assetRef: ReturnType<typeof createAssetStore> | null = null;
  const bgAccount = createBitgetAccount({
    dir: dataDir,
    now: () => clock,
    verify: async () => ({ userId, uta: true, warnings: [] }),
    onChange: () => { assetRef?.onCredentialReuseChange?.(); },
  });
  await bgAccount.update(nativeKey);

  const reuse = createCredentialReuseManager({
    dir: dataDir,
    now: () => clock,
    providers: {
      nativeBitget: () => {
        const cred = bgAccount.credentials();
        if (!cred) return null;
        const accountMode = cred.uta ? 'uta' : 'classic';
        return {
          apiKey: cred.apiKey,
          apiSecret: cred.apiSecret,
          passphrase: cred.passphrase,
          accountMode,
          uid: cred.userId,
          revision: `${hashGateUid(cred.userId)?.slice(0, 16) ?? 'anon'}:${cred.credentialVersion}`,
          accountModeHint: '统一账户（UTA）',
        };
      },
      assetOwnConfigured: () => assetRef?.ownConnectionFlags?.() ?? { gate: false, hyperliquid: false, bitget: false },
    },
    onChange: () => { assetRef?.onCredentialReuseChange?.(); },
  });
  reuse.update({ bindings: { 'asset:bitget': 'native-spread:bitget' }, confirmTradeKeyRead: true });

  const file = join(dataDir, ASSET_DB_FILE);
  const store = createAssetStore(file, {
    now: () => clock,
    credentialFallback: reuse.assetFallback(),
    fetch: async (raw) => {
      const url = new URL(String(raw));
      if (url.hostname === 'api.frankfurter.dev') return Response.json({ base: 'USD', quote: 'CNY', rate: 7.2, date: '2026-11-15' });
      if (String(raw) === COINGECKO_QUOTES) {
        const sec = Math.floor(clock / 1000);
        return Response.json({ 'virtual-protocol': { usd: 1, last_updated_at: sec }, tether: { usd: 1, last_updated_at: sec }, 'usd-coin': { usd: 1, last_updated_at: sec } });
      }
      return success(url.pathname === info3 ? tradeRights : fixtures.get(url.pathname), clock);
    },
  });
  assetRef = store;
  const db = openAssetDb(file, { mode: 'service' });
  t.after(() => { bgAccount.stop(); db.close(); store.close(); rmSync(root, { recursive: true, force: true }); });

  clock += 1_000;
  const proof = await store.bitgetDepositProof('ARB', 'arbitrum', token, signal());
  assert.equal(store.bitgetDepositCurrent(proof), true);

  // bypassThrottleOnce 允许首轮立即同步（不需等 30 秒）
  const synced = (await store.sync({})).ledger!;
  assert.equal(synced.assets.find(a => a.mode === 'bitget')?.value, 10011.74);
  const rawStatus = db.prepare("SELECT value FROM settings WHERE key='bitget-status'").get<{ value: string }>()?.value ?? '';
  assert.equal(rawStatus.includes(userId), false, 'asset.sqlite settings 不得落盘明文 Bitget UID');

  // 直接从磁盘删除 bitget-account.json -> L207 即刻失效
  unlinkSync(join(dataDir, BITGET_ACCOUNT_FILE));
  assert.equal(reuse.assetFallback().bitget?.(), null);
  assert.equal(store.bitgetDepositConnected(), false);
  assert.equal(store.bitgetDepositCurrent(proof), false);
});

test('Bitget 估值失败路径：CoinGecko 回退 Coinbase、UTA 负余额/重复币种/畸形时间戳、并发优先拒权与 Classic 40014 保留旧值', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tp-bitget-fallback-'));
  const from = join(root, 'ledger.sqlite'), dataDir = join(root, 'data');
  writeWorkbenchLedger(from, { now: initial });
  importLedger({ from, owner: OWNER, dataDir, now: () => initial });
  writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64), { flag: 'wx', mode: 0o600 });
  let clock = initial;
  let handler: (url: URL, at: number) => Response = (url, at) => {
    if (String(url) === COINGECKO_QUOTES) return new Response(null, { status: 503 });
    if (url.hostname === 'api.coinbase.com') return Response.json({ data: { currency: 'USDT', rates: { USD: '1.002' } } });
    if (url.hostname === 'api.frankfurter.dev') return Response.json({ base: 'USD', quote: 'CNY', rate: 7.2, date: '2026-11-15' });
    return success(fixtures.get(url.pathname), at);
  };
  const fbStore = createAssetStore(join(dataDir, ASSET_DB_FILE), {
    now: () => clock,
    fetch: async raw => handler(new URL(String(raw)), clock),
  });
  t.after(() => { fbStore.close(); rmSync(root, { recursive: true, force: true }); });

  // 1. Classic 模式下 CoinGecko 失败回退 Coinbase 成功
  const classicOk = await fbStore.connect({ ...key, accountMode: 'classic' });
  assert.equal(Number(classicOk.ledger?.assets.find(a => a.mode === 'bitget')?.value?.toFixed(2)), 10020);

  // 2. Classic 后续同步遇 40014 权限不足：保留旧估值 10020，绝不写假 0
  clock += 35_000;
  handler = (url, at) => {
    if (url.pathname === allBal2) return Response.json({ code: '40014', msg: 'no permission' }, { status: 400 });
    if (url.hostname === 'api.frankfurter.dev') return Response.json({ base: 'USD', quote: 'CNY', rate: 7.2, date: '2026-11-15' });
    return success(fixtures.get(url.pathname), at);
  };
  const after40014 = (await fbStore.sync({})).ledger!;
  assert.equal(Number(after40014.assets.find(a => a.mode === 'bitget')?.value?.toFixed(2)), 10020);
  assert.equal(after40014.assets.find(a => a.mode === 'bitget')?.status, '同步失败 · 保留旧值');
  assert.match(after40014.connections.bitget.error ?? '', /Bitget/);

  // 3. UTA 资金账户负余额、重复币种、畸形 ticker 时间戳与并发拒权优先于 500
  await fbStore.disconnect({ exchange: 'bitget' });
  for (const [desc, override] of [
    ['负余额', (url: URL, at: number) => url.pathname === funding3 ? success([{ coin: 'USDT', balance: '-10' }], at) : success(fixtures.get(url.pathname), at)],
    ['重复币种', (url: URL, at: number) => url.pathname === funding3 ? success([{ coin: 'USDT', balance: '1' }, { coin: 'usdt', balance: '2' }], at) : success(fixtures.get(url.pathname), at)],
    ['畸形 ticker ts', (url: URL, at: number) => {
      if (url.pathname === funding3) return success([{ coin: 'BGB', balance: '10' }], at);
      if (url.pathname === tickers3) return success([{ symbol: 'BGBUSDT', lastPrice: '5', ts: 'bad-ts' }], at);
      if (String(url) === COINGECKO_QUOTES) return Response.json({ tether: { usd: 1, last_updated_at: Math.floor(at / 1000) } });
      return success(fixtures.get(url.pathname), at);
    }],
  ] as const) {
    clock += 2_000;
    handler = override;
    await assert.rejects(fbStore.connect(key), /Bitget/, desc);
  }

  // 并发：assets 返回 500，funding 返回 403 -> 优先抛出 PositionsPermissionError（含只读提示）
  clock += 2_000;
  handler = (url, at) => {
    if (url.pathname === assets3) return new Response(null, { status: 500 });
    if (url.pathname === funding3) return new Response(null, { status: 403 });
    return success(fixtures.get(url.pathname), at);
  };
  await assert.rejects(fbStore.connect(key), /只读/);
});
